/**
 * ClaudeBridge AionUi Multi-AI Subscription & Quota Widget:
 * - Collapsed pill: circular LimitRing per tool (100% -> 0% remaining countdown)
 * - Expanded panel: clean horizontal bars (100% -> 0% remaining countdown), Friday Code style
 * Offline, zero CDN, zero external URLs.
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__CB_AIONUI_QUOTA_WIDGET__) return;
  window.__CB_AIONUI_QUOTA_WIDGET__ = true;

  var CFG = window.__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__ || {};
  var mediaBase = String(CFG.mediaBase || 'http://127.0.0.1:3080').replace(/\/+$/, '');
  var mediaToken = String(CFG.mediaToken || '');

  var POS_KEY = 'cb.aionui.quota.pos.v1';
  var POLL_MS = 180000;
  var HOST_ID = 'cb-aionui-quota-host';
  var TOOL_ORDER = ['claude', 'cursor', 'grok', 'antigravity', 'codex', 'gemini'];
  var RING_SINGLE_R = 27.5;
  var RING_OUTER_R = 28.5;
  var RING_INNER_R = 20.3;

  var lastData = null;
  var lastFetchAt = 0;
  var isOpen = false;
  var isLoading = false;
  var lastErr = '';

  function isLoopbackHost() {
    var h = String(location.hostname || '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  }

  function isHttpOrigin() {
    return location.protocol === 'http:' || location.protocol === 'https:';
  }

  function directBridgeUrl(force) {
    return mediaBase + '/__takt/ai-limits?tok=' + encodeURIComponent(mediaToken) + (force ? '&force=1' : '');
  }

  function buildEndpoints(force) {
    var qs = force ? '?force=1' : '';
    if (isHttpOrigin()) {
      var list = [{ url: '/api/__cb/ai-limits' + qs, creds: 'same-origin' }];
      if (isLoopbackHost()) {
        list.push({ url: directBridgeUrl(force), creds: 'omit' });
      }
      return list;
    }
    return [{ url: directBridgeUrl(force), creds: 'omit' }];
  }

  function currentTheme() {
    var attr = String((document.documentElement && document.documentElement.getAttribute('data-theme')) || '').toLowerCase();
    return attr === 'dark' ? 'dark' : 'light';
  }

  function displayToolName(tool) {
    var id = String((tool && tool.id) || '').toLowerCase();
    if (id === 'claude') return 'Claude Code';
    if (id === 'cursor') return 'Cursor';
    if (id === 'grok') return 'Grok Build';
    if (id === 'antigravity') return 'Antigravity';
    if (id === 'codex') return 'Codex';
    if (id === 'gemini') return 'Gemini CLI';
    return String((tool && tool.name) || id || 'AI');
  }

  function shortWinLabel(label) {
    var s = String(label || '');
    if (s === '5h 窗口' || s === '5h · Gemini') return '5h';
    if (s === '本周总额' || s === '本周 · Gemini') return '每周';
    return s;
  }

  function isThirdPartyWindow(w) {
    var k = String((w && w.kind) || '').toLowerCase();
    var l = String((w && w.label) || '');
    if (k === '3p-weekly' || k === 'api') return true;
    if (/Claude and GPT|第三方模型/i.test(l)) return true;
    return false;
  }

  function primaryWindowsOf(tool) {
    var raw = Array.isArray(tool && tool.windows) ? tool.windows : [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      if (raw[i] && !isThirdPartyWindow(raw[i])) out.push(raw[i]);
    }
    return out;
  }

  function pickConcentricWindows(tool) {
    var wins = primaryWindowsOf(tool);
    if (!wins.length) return { outerWin: null, innerWin: null, dual: false };
    var fiveWin = null;
    var weekWin = null;
    var minWin = wins[0];
    for (var i = 0; i < wins.length; i++) {
      var w = wins[i];
      var k = String(w.kind || '');
      var l = String(w.label || '');
      if (!fiveWin && (k === 'fiveHour' || k === 'gemini-5h' || /5h/i.test(l))) fiveWin = w;
      else if (!weekWin && (k === 'sevenDay' || k === 'gemini-weekly' || /周/.test(l))) weekWin = w;
      var rBest = Number(minWin && minWin.remainingPercent);
      var rCur = Number(w && w.remainingPercent);
      if (Number.isFinite(rCur) && (!Number.isFinite(rBest) || rCur < rBest)) minWin = w;
    }
    if (weekWin && fiveWin) {
      return { outerWin: weekWin, innerWin: fiveWin, dual: true };
    }
    return { outerWin: weekWin || fiveWin || minWin, innerWin: null, dual: false };
  }

  function iconOf(id, cls) {
    var key = String(id || '').toLowerCase();
    var c = cls || 't-ico';
    if (key === 'claude') {
      return '<svg class="' + c + '" viewBox="0 0 24 24" fill="#d97757" aria-hidden="true">'
        + '<path d="M12 1.5l1.55 6.35 4.9-4.35-2.7 5.95 6.45-1.15-5.35 3.7 5.65 3.15-6.5.55 3.4 5.55-5.5-3.45-.9 6.2-1.85-6.2-5.15 3.8 2.95-5.8-6.45-.5 5.45-3.25-5.2-3.55 6.4 1.05L5.2 3.6l5.15 4.25z"/>'
        + '</svg>';
    }
    if (key === 'cursor') {
      return '<svg class="' + c + '" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true">'
        + '<path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"/>'
        + '</svg>';
    }
    if (key === 'grok') {
      return '<svg class="' + c + '" viewBox="0 0 24 24" fill="currentColor" fill-rule="evenodd" aria-hidden="true">'
        + '<path d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/>'
        + '</svg>';
    }
    if (key === 'antigravity') {
      return '<svg class="' + c + '" viewBox="0 0 16 15" fill="#5b8def" aria-hidden="true">'
        + '<path d="M14.078 13.984c.867.65 2.168.217.975-.976C11.476 9.54 12.235 0 7.79 0S4.105 9.54.527 13.008c-1.3 1.3.109 1.627.976.976 3.36-2.276 3.144-6.287 6.287-6.287 3.144 0 2.927 4.01 6.288 6.287z"/>'
        + '</svg>';
    }
    if (key === 'codex') {
      return '<svg class="' + c + '" viewBox="0 0 256 260" fill="currentColor" aria-hidden="true">'
        + '<path d="M239.184 106.203a64.716 64.716 0 0 0-5.576-53.103C219.452 28.459 191 15.784 163.213 21.74A65.586 65.586 0 0 0 52.096 45.22a64.716 64.716 0 0 0-43.23 31.36c-14.31 24.602-11.061 55.634 8.033 76.74a64.665 64.665 0 0 0 5.525 53.102c14.174 24.65 42.644 37.324 70.446 31.36a64.72 64.72 0 0 0 48.754 21.744c28.481.025 53.714-18.361 62.414-45.481a64.767 64.767 0 0 0 43.229-31.36c14.137-24.558 10.875-55.423-8.083-76.483zm-97.56 136.338a48.397 48.397 0 0 1-31.105-11.255l1.535-.87 51.67-29.825a8.595 8.595 0 0 0 4.247-7.367v-72.85l21.845 12.636c.218.111.37.32.409.563v60.367c-.056 26.818-21.783 48.545-48.601 48.601zm-104.466-44.61a48.345 48.345 0 0 1-5.781-32.589l1.534.921 51.722 29.826a8.339 8.339 0 0 0 8.441 0l63.181-36.425v25.221a.87.87 0 0 1-.358.665l-52.335 30.184c-23.257 13.398-52.97 5.431-66.404-17.803zM23.549 85.38a48.499 48.499 0 0 1 25.58-21.333v61.39a8.288 8.288 0 0 0 4.195 7.316l62.874 36.272-21.845 12.636a.819.819 0 0 1-.767 0L41.353 151.53c-23.211-13.454-31.171-43.144-17.804-66.405zm179.466 41.695-63.08-36.63L161.73 77.86a.819.819 0 0 1 .768 0l52.233 30.184a48.6 48.6 0 0 1-7.316 87.635v-61.391a8.544 8.544 0 0 0-4.4-7.213zm21.742-32.69-1.535-.922-51.619-30.081a8.39 8.39 0 0 0-8.492 0L99.98 99.808V74.587a.716.716 0 0 1 .307-.665l52.233-30.133a48.652 48.652 0 0 1 72.236 50.391zm-136.697 45.019-21.845-12.585a.973.973 0 0 1-.46-.614V65.685a48.653 48.653 0 0 1 79.757-37.346l-1.535.87-51.67 29.825a8.595 8.595 0 0 0-4.246 7.367v72.952zm11.867-25.58 28.139-16.267 28.19 16.216v32.434l-28.14 16.216-28.189-16.216V113.82z"/>'
        + '</svg>';
    }
    return '<svg class="' + c + '" viewBox="0 0 24 24" fill="#60a5fa" aria-hidden="true">'
      + '<path d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4z"/>'
      + '</svg>';
  }

  /** Remaining % tier (100% -> 0% countdown): >=50% ok, 20-49% warm, <20% hot. */
  function remLevel(rem) {
    if (rem == null || !Number.isFinite(Number(rem))) return 'none';
    var r = Number(rem);
    if (r < 20) return 'hot';
    if (r < 50) return 'warm';
    return 'ok';
  }

  function ringLayerSvg(rem, radius, stroke) {
    var lv = remLevel(rem);
    var pct = rem == null ? 0 : Math.max(0, Math.min(100, Number(rem)));
    var c = 2 * Math.PI * radius;
    var dash = rem != null && pct > 0 ? Math.max(5, (c * pct) / 100) : 0;
    return '<g class="ring-layer ' + lv + '">'
      + '<circle cx="32" cy="32" r="' + radius + '" fill="none" stroke="currentColor" stroke-width="' + stroke + '" class="ring-track" />'
      + (rem != null && dash > 0
        ? '<circle cx="32" cy="32" r="' + radius + '" fill="none" stroke="currentColor" stroke-width="' + stroke + '" stroke-linecap="round" stroke-dasharray="' + dash.toFixed(2) + ' ' + c.toFixed(2) + '" transform="rotate(-90 32 32)" />'
        : '')
      + '</g>';
  }

  function renderRing(opts) {
    var size = opts.size || 32;
    var titleAttr = opts.title ? (' title="' + escapeHtml(opts.title) + '"') : '';
    var layers = opts.dual
      ? (ringLayerSvg(opts.outerRem, RING_OUTER_R, 6.2) + ringLayerSvg(opts.innerRem, RING_INNER_R, 6.2))
      : ringLayerSvg(opts.outerRem, RING_SINGLE_R, 7.0);
    var svg = '<svg class="ring-svg" viewBox="0 0 64 64" aria-hidden="true">' + layers + '</svg>';
    return '<span class="limit-ring" style="width:' + size + 'px;height:' + size + 'px"' + titleAttr + '>'
      + svg + (opts.centerHtml || '')
      + '</span>';
  }

  function formatResetSentence(resetsAt) {
    var sec = Number(resetsAt);
    if (!Number.isFinite(sec) || sec <= 0) return '';
    var diffSec = Math.floor(sec - Date.now() / 1000);
    if (diffSec <= 0) return '即将重置';
    var m = Math.max(1, Math.round(diffSec / 60));
    if (m < 60) return m + ' 分钟后重置';
    var h = Math.floor(m / 60);
    var rm = m % 60;
    if (h < 24) return h + ' 小时 ' + rm + ' 分后重置';
    var d = Math.floor(h / 24);
    var rh = h % 24;
    return d + ' 天 ' + rh + ' 小时后重置';
  }

  function formatAgo(ms) {
    var t = Number(ms);
    if (!Number.isFinite(t) || t <= 0) return '';
    var min = Math.floor((Date.now() - t) / 60000);
    if (min < 1) return '刚刚更新';
    if (min < 60) return min + ' 分钟前更新';
    var h = Math.floor(min / 60);
    return h + ' 小时前更新';
  }

  function formatPlanText(plan) {
    if (!plan) return '';
    var s = String(plan).trim();
    if (!s) return '';
    return s[0].toUpperCase() + s.slice(1);
  }

  function sortTools(tools) {
    return (Array.isArray(tools) ? tools.slice() : []).sort(function (a, b) {
      var ha = primaryWindowsOf(a).length > 0 ? 0 : 1;
      var hb = primaryWindowsOf(b).length > 0 ? 0 : 1;
      if (ha !== hb) return ha - hb;
      var ia = TOOL_ORDER.indexOf(String(a && a.id || ''));
      var ib = TOOL_ORDER.indexOf(String(b && b.id || ''));
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function loadPos() {
    try {
      var j = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (j && typeof j.left === 'number' && typeof j.top === 'number') return j;
    } catch (e) { /* */ }
    return null;
  }

  function savePos(left, top) {
    try { localStorage.setItem(POS_KEY, JSON.stringify({ left: left, top: top })); } catch (e) { /* */ }
  }

  function mountWidget() {
    if (!document.documentElement) return;
    if (document.getElementById(HOST_ID)) return;

    var host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-theme', currentTheme());
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483645;top:4px;left:50%;transform:translateX(-50%);pointer-events:none;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-app-region:no-drag;';
    document.documentElement.appendChild(host);

    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML = [
      '<style>',
      ':host{',
      '  --ease:cubic-bezier(.2,.8,.2,1);',
      '  --surface:#ffffff;--pill-bg:#f6f6f7;--hover:#ededf0;',
      '  --border:rgba(0,0,0,.09);--border-hover:rgba(0,0,0,.18);',
      '  --ink:#18181b;--ink-2:#3f3f46;--muted:#71717a;--faint:#8e8e93;--track:rgba(0,0,0,.10);',
      '  --ok:#10b981;--warn:#d97706;--bad:#ef4444;',
      '  --shadow:0 14px 36px rgba(15,23,42,.12);',
      '  font-family:"Inter","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;',
      '}',
      ':host([data-theme="dark"]){',
      '  --surface:#1a1a1a;--pill-bg:#1f1f1f;--hover:#262626;',
      '  --border:rgba(255,255,255,.09);--border-hover:rgba(255,255,255,.18);',
      '  --ink:#f3f3f3;--ink-2:#d4d4d8;--muted:#8e8e93;--faint:#6e6e73;--track:rgba(255,255,255,.15);',
      '  --ok:#3ecf8e;--warn:#f2b453;--bad:#f26d66;',
      '  --shadow:0 16px 40px rgba(0,0,0,.55);',
      '}',
      '*{box-sizing:border-box}',
      '.wrap{pointer-events:auto;color:var(--ink);font-size:12px;-webkit-app-region:no-drag}',
      '.pill{',
      '  display:inline-flex;align-items:center;gap:6px;height:38px;padding:0 9px;',
      '  border-radius:999px;background:var(--pill-bg);border:1px solid var(--border);',
      '  color:var(--ink-2);cursor:pointer;touch-action:none;-webkit-app-region:no-drag;',
      '  transition:border-color 120ms var(--ease),background 120ms var(--ease),transform 120ms var(--ease);',
      '}',
      '.pill:hover,.pill.open{border-color:var(--border-hover);background:var(--hover)}',
      '.pill:active{transform:scale(0.98)}',
      '.mini-rings{display:inline-flex;align-items:center;gap:6px}',
      '.pill-fallback{font-size:11.5px;color:var(--muted);padding:0 3px;white-space:nowrap}',
      '.chev{color:var(--muted);font-size:10px;line-height:1;padding-left:1px}',
      '.limit-ring{position:relative;display:inline-grid;place-items:center;flex:none}',
      '.ring-layer{color:var(--ok)}',
      '.ring-layer.warm{color:var(--warn)}',
      '.ring-layer.hot{color:var(--bad)}',
      '.ring-layer.none{color:var(--muted)}',
      '.limit-ring > svg.ring-svg{position:absolute;inset:0;z-index:2;width:100%;height:100%;pointer-events:none}',
      '.limit-ring > svg.mini-ico{position:relative;z-index:1;width:18px;height:18px;display:block;color:var(--ink)}',
      '.ring-track{stroke-opacity:.24}',
      '.panel{',
      '  display:none;position:fixed;width:min(336px,calc(100vw - 20px));max-height:min(76vh,560px);',
      '  overflow-y:auto;padding:13px 17px 14px;border-radius:14px;',
      '  background:var(--surface);border:1px solid var(--border);box-shadow:var(--shadow);',
      '  z-index:2147483647;touch-action:pan-y;-webkit-app-region:no-drag;',
      '  scrollbar-width:thin;scrollbar-color:var(--border-hover) transparent;',
      '}',
      '.panel.open{display:block;animation:cbPopIn 140ms var(--ease)}',
      '@keyframes cbPopIn{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}',
      '.panel::-webkit-scrollbar{width:4px}',
      '.panel::-webkit-scrollbar-thumb{background:var(--border-hover);border-radius:999px}',
      '.hd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px}',
      '.hd-title{font-size:12.5px;color:var(--muted)}',
      '.ghost-btn{',
      '  appearance:none;border:1px solid transparent;background:transparent;color:var(--muted);',
      '  border-radius:6px;padding:2px 6px;font-size:12px;line-height:1.2;cursor:pointer;',
      '  transition:border-color 120ms var(--ease),color 120ms var(--ease),background 120ms var(--ease);',
      '}',
      '.ghost-btn:hover:not(:disabled){border-color:var(--border);background:var(--hover);color:var(--ink)}',
      '.ghost-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.list{display:flex;flex-direction:column}',
      '.tool-sec{padding:13px 0;border-bottom:1px solid var(--border);display:flex;flex-direction:column}',
      '.tool-sec:first-child{padding-top:9px}',
      '.tool-sec:last-child{border-bottom:0;padding-bottom:4px}',
      '.tool-hd{display:flex;align-items:center;justify-content:space-between;gap:10px}',
      '.tool-id{display:flex;align-items:center;gap:8px;min-width:0}',
      '.t-ico{width:16px;height:16px;flex:0 0 auto;display:block}',
      '.tool-name{font-size:14px;font-weight:600;color:var(--ink);white-space:nowrap}',
      '.tool-plan{font-size:13px;color:var(--muted);white-space:nowrap}',
      '.tool-plan.free{color:var(--warn)}',
      '.win{margin-top:12px}',
      '.win-top{display:flex;align-items:baseline;justify-content:space-between;gap:10px}',
      '.win-name{font-size:13.5px;font-weight:600;color:var(--ink)}',
      '.win-rem{font-size:13px;font-variant-numeric:tabular-nums;color:var(--muted)}',
      '.win-rem.warm{color:var(--warn);font-weight:500}',
      '.win-rem.hot{color:var(--bad);font-weight:500}',
      '.win-bar{height:6px;border-radius:999px;background:var(--track);overflow:hidden;margin-top:7px}',
      '.win-bar>i{display:block;height:100%;border-radius:999px;background:var(--ok);transition:width 220ms var(--ease)}',
      '.win-bar.warm>i{background:var(--warn)}',
      '.win-bar.hot>i{background:var(--bad)}',
      '.win-reset{margin-top:6px;font-size:12px;color:var(--muted)}',
      '.tool-foot{margin-top:9px;font-size:11.5px;color:var(--faint);line-height:1.45}',
      '.empty{padding:16px 4px;text-align:center;color:var(--muted);font-size:12px}',
      '.note{margin:4px 0 2px;font-size:11.5px;color:var(--warn)}',
      '</style>',
      '<div class="wrap">',
      '  <div class="pill" id="cb-pill" role="button" tabindex="0" title="查看各 AI 工具订阅与剩余额度（可拖拽）">',
      '    <span class="mini-rings" id="cb-mini-rings"><span class="pill-fallback">额度…</span></span>',
      '    <span class="chev" id="cb-chev">▾</span>',
      '  </div>',
      '  <div class="panel" id="cb-panel">',
      '    <div class="hd">',
      '      <span class="hd-title">用量 · 各 AI 工具剩余额度</span>',
      '      <button type="button" class="ghost-btn" id="cb-refresh" title="实时刷新">↻</button>',
      '    </div>',
      '    <div id="cb-err" class="note" style="display:none"></div>',
      '    <div id="cb-cards" class="list"><div class="empty">正在查询各 AI 工具订阅…</div></div>',
      '  </div>',
      '</div>',
    ].join('');

    var pill = root.getElementById('cb-pill');
    var miniRings = root.getElementById('cb-mini-rings');
    var chev = root.getElementById('cb-chev');
    var panel = root.getElementById('cb-panel');
    var refreshBtn = root.getElementById('cb-refresh');
    var errBox = root.getElementById('cb-err');
    var cardsBox = root.getElementById('cb-cards');

    function applyPos(left, top) {
      var vw = window.innerWidth || 1280;
      var vh = window.innerHeight || 720;
      var rect = pill.getBoundingClientRect();
      var pw = Math.max(60, rect.width || 120);
      var ph = Math.max(28, rect.height || 32);
      var l = Math.max(8, Math.min(vw - pw - 8, left));
      var t = Math.max(4, Math.min(vh - ph - 8, top));
      host.style.transform = 'none';
      host.style.left = l + 'px';
      host.style.top = t + 'px';
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      return { left: l, top: t };
    }

    function initDefaultPosition() {
      var saved = loadPos();
      if (saved) {
        applyPos(saved.left, saved.top);
        return;
      }
      var vw = window.innerWidth || 1280;
      if (vw <= 640) {
        host.style.transform = 'none';
        host.style.top = '4px';
        host.style.right = '50px';
        host.style.left = 'auto';
      } else {
        host.style.top = '4px';
        host.style.left = '50%';
        host.style.right = 'auto';
        host.style.transform = 'translateX(-50%)';
      }
    }

    function dockPanel() {
      if (!isOpen) return;
      var vw = window.innerWidth || 1280;
      var vh = window.innerHeight || 720;
      var pr = pill.getBoundingClientRect();
      var panelW = Math.min(336, vw - 20);
      var centerLeft = pr.left + pr.width / 2 - panelW / 2;
      var left = Math.max(10, Math.min(vw - panelW - 10, centerLeft));
      var spaceBelow = vh - pr.bottom - 14;
      var top = spaceBelow >= 180 || spaceBelow >= pr.top
        ? Math.min(vh - 120, pr.bottom + 8)
        : Math.max(10, pr.top - Math.min(520, Math.floor(vh * 0.74)) - 8);
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
    }

    function render() {
      host.setAttribute('data-theme', currentTheme());
      var tools = sortTools((lastData && lastData.tools) || []).filter(function (t) {
        var hasWins = primaryWindowsOf(t).length > 0;
        if (!hasWins && /未登录|请先登录|需要执行.*login/i.test(String((t && t.why) || ''))) return false;
        return true;
      });

      if (!tools.length) {
        miniRings.innerHTML = '<span class="pill-fallback">' + (isLoading ? '额度…' : (lastErr ? '重试' : '额度')) + '</span>';
      } else {
        var miniHtml = '';
        for (var i = 0; i < tools.length; i++) {
          var t = tools[i];
          var cw = pickConcentricWindows(t);
          var outerRem = cw.outerWin && cw.outerWin.remainingPercent != null
            ? Math.max(0, Math.min(100, Math.round(Number(cw.outerWin.remainingPercent))))
            : null;
          var innerRem = cw.innerWin && cw.innerWin.remainingPercent != null
            ? Math.max(0, Math.min(100, Math.round(Number(cw.innerWin.remainingPercent))))
            : null;
          var tipParts = [displayToolName(t)];
          if (t.plan) tipParts.push(formatPlanText(t.plan));
          if (cw.dual) {
            tipParts.push('外圈(每周) 剩 ' + (outerRem !== null ? outerRem + '%' : '--'));
            tipParts.push('内圈(5h) 剩 ' + (innerRem !== null ? innerRem + '%' : '--'));
          } else if (cw.outerWin) {
            tipParts.push(shortWinLabel(cw.outerWin.label) + ' 剩 ' + (outerRem !== null ? outerRem + '%' : '--'));
          } else if (t.why) {
            tipParts.push(t.why);
          }
          miniHtml += renderRing({
            outerRem: outerRem,
            innerRem: innerRem,
            dual: cw.dual,
            size: 32,
            title: tipParts.join(' · '),
            centerHtml: iconOf(t.id, 'mini-ico'),
          });
        }
        miniRings.innerHTML = miniHtml;
      }

      pill.className = isOpen ? 'pill open' : 'pill';
      chev.textContent = isOpen ? '▴' : '▾';
      panel.className = isOpen ? 'panel open' : 'panel';
      refreshBtn.disabled = isLoading;
      refreshBtn.textContent = isLoading ? '…' : '↻';

      if (lastErr) {
        errBox.style.display = 'block';
        errBox.textContent = lastErr;
      } else {
        errBox.style.display = 'none';
      }

      if (!tools.length) {
        cardsBox.innerHTML = '<div class="empty">' + (isLoading ? '正在获取各 AI 工具订阅…' : '暂未检测到已登录的 AI 工具') + '</div>';
        dockPanel();
        return;
      }

      var html = '';
      for (var j = 0; j < tools.length; j++) {
        var tool = tools[j];
        var pParts = [];
        if (tool.balanceUsd != null && Number.isFinite(Number(tool.balanceUsd))) {
          pParts.push('$' + Number(tool.balanceUsd).toFixed(2));
        }
        if (tool.plan) pParts.push(formatPlanText(tool.plan));
        var planText = pParts.length ? pParts.join(' · ') : '已登录';
        var isFreePlan = /^free$/i.test(String(tool.plan || ''));

        html += '<div class="tool-sec">';
        html += '<div class="tool-hd">';
        html += '<div class="tool-id">' + iconOf(tool.id, 't-ico') + '<span class="tool-name">' + escapeHtml(displayToolName(tool)) + '</span></div>';
        html += '<span class="tool-plan' + (isFreePlan ? ' free' : '') + '">' + escapeHtml(planText) + '</span>';
        html += '</div>';

        var wins = primaryWindowsOf(tool);
        for (var k = 0; k < wins.length; k++) {
          var w = wins[k];
          var remPct = Math.max(0, Math.min(100, Math.round(Number(w.remainingPercent))));
          var lv = remLevel(remPct);
          var lvCls = lv === 'hot' ? 'hot' : (lv === 'warm' ? 'warm' : '');
          var rst = formatResetSentence(w.resetsAt);
          var subLine = [rst, w.detail].filter(Boolean).join(' · ');

          html += '<div class="win">';
          html += '<div class="win-top">';
          html += '<span class="win-name">' + escapeHtml(shortWinLabel(w.label || w.kind)) + '</span>';
          html += '<span class="win-rem ' + lvCls + '">剩 ' + remPct + '%</span>';
          html += '</div>';
          html += '<div class="win-bar ' + lvCls + '"><i style="width:' + remPct + '%"></i></div>';
          if (subLine) {
            html += '<div class="win-reset">' + escapeHtml(subLine) + '</div>';
          }
          html += '</div>';
        }

        var footParts = [];
        if (tool.why) footParts.push(tool.why);
        else {
          var ago = formatAgo(tool.at);
          if (ago) footParts.push(ago);
          if (tool.account) footParts.push(tool.account);
        }
        if (footParts.length) {
          html += '<div class="tool-foot">' + escapeHtml(footParts.join(' · ')) + '</div>';
        }
        html += '</div>';
      }
      cardsBox.innerHTML = html;
      dockPanel();
    }

    async function fetchLimits(force) {
      if (isLoading) return;
      isLoading = true;
      lastErr = '';
      render();
      var candidates = buildEndpoints(!!force);
      var got = null;
      var errMsg = '';
      for (var i = 0; i < candidates.length; i++) {
        var ep = candidates[i];
        try {
          var r = await fetch(ep.url, { credentials: ep.creds, cache: 'no-store' });
          if (!r.ok) {
            errMsg = 'HTTP ' + r.status;
            continue;
          }
          var j = await r.json();
          if (j && Array.isArray(j.tools)) {
            got = j;
            break;
          }
        } catch (e) {
          errMsg = (e && e.message) ? String(e.message) : '请求失败';
        }
      }
      isLoading = false;
      if (got) {
        lastData = got;
        lastFetchAt = Date.now();
        if (got.cooldownRemainingSec > 0 && force) {
          lastErr = '冷却中，' + got.cooldownRemainingSec + 's 后可再次刷新';
        }
      } else if (errMsg) {
        lastErr = '暂未连上桥接（' + errMsg + '）';
      }
      render();
    }

    var drag = null;
    pill.addEventListener('pointerdown', function (ev) {
      if (ev.button !== 0 && ev.pointerType === 'mouse') return;
      var r = pill.getBoundingClientRect();
      drag = {
        id: ev.pointerId,
        sx: ev.clientX,
        sy: ev.clientY,
        ol: r.left,
        ot: r.top,
        moved: false,
      };
      try { pill.setPointerCapture(ev.pointerId); } catch (e) { /* */ }
    });
    pill.addEventListener('pointermove', function (ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      var dx = ev.clientX - drag.sx;
      var dy = ev.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      drag.moved = true;
      applyPos(drag.ol + dx, drag.ot + dy);
      dockPanel();
    });
    function endDrag(ev) {
      if (!drag || ev.pointerId !== drag.id) return;
      var moved = drag.moved;
      drag = null;
      if (moved) {
        var r = pill.getBoundingClientRect();
        savePos(r.left, r.top);
      } else {
        isOpen = !isOpen;
        render();
        if (isOpen && (!lastData || Date.now() - lastFetchAt > 60000)) {
          fetchLimits(false);
        }
      }
    }
    pill.addEventListener('pointerup', endDrag);
    pill.addEventListener('pointercancel', function () { drag = null; });
    pill.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        isOpen = !isOpen;
        render();
      }
    });

    refreshBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      fetchLimits(true);
    });

    document.addEventListener('click', function (ev) {
      if (!isOpen) return;
      var path = ev.composedPath ? ev.composedPath() : [];
      if (path.indexOf(host) >= 0) return;
      isOpen = false;
      render();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && isOpen) {
        isOpen = false;
        render();
      }
    });

    window.addEventListener('resize', function () {
      var saved = loadPos();
      if (saved) applyPos(saved.left, saved.top);
      else initDefaultPosition();
      dockPanel();
      render();
    });

    try {
      new MutationObserver(function () {
        var t = currentTheme();
        if (host.getAttribute('data-theme') !== t) {
          host.setAttribute('data-theme', t);
        }
      }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    } catch (e) { /* */ }

    initDefaultPosition();
    render();
    fetchLimits(false);
    setInterval(function () {
      if (document.visibilityState === 'visible') fetchLimits(false);
    }, POLL_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountWidget);
  } else {
    mountWidget();
  }
})();
