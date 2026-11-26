/* TAKT CloudCLI quota overlay — Shadow DOM, zero CloudCLI DOM mutation beyond host node. */
(function () {
  'use strict';
  if (window.__TAKT_CLOUDCLI_QUOTA_MOUNTED__) return;
  window.__TAKT_CLOUDCLI_QUOTA_MOUNTED__ = true;

  var POS_KEY = 'takt.cloudcli.quota.pos';
  var COLLAPSE_KEY = 'takt.cloudcli.quota.collapsed';
  var BANNER_KEY = 'takt.cloudcli.remote.banner.ack';
  var POLL_MS = 180000;
  var API = '/__takt/claude-usage';
  var LOCALE_KEY = 'claudebridge.widget.locale';
  var locale = 'zh-CN';
  function normalizeLocale(raw) {
    var x = String(raw == null ? '' : raw).trim();
    if (x === 'en' || /^en([-_]|$)/i.test(x)) return 'en';
    return 'zh-CN';
  }
  function readStoredLocale() {
    try {
      var v = localStorage.getItem(LOCALE_KEY);
      if (v) return normalizeLocale(v);
    } catch (e) { /* ignore */ }
    return null;
  }
  function readLocale() {
    return readStoredLocale() || 'zh-CN';
  }
  function writeLocale(loc) {
    try { localStorage.setItem(LOCALE_KEY, loc); } catch (e) { /* ignore */ }
  }
  function tt(zh, en) { return locale === 'en' ? en : zh; }

  function $(sel, root) { return (root || document).querySelector(sel); }

  function isNonLoopbackHost() {
    var h = String(location.hostname || '').toLowerCase();
    if (!h) return false;
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]') return false;
    return true;
  }

  /** remPct from used%: clamp + round. */
  function remPctFromUsed(usedPct) {
    var n = Number(usedPct);
    if (!isFinite(n)) return NaN;
    return Math.max(0, Math.min(100, Math.round(100 - n)));
  }
  /** Green / amber / red tiers by remaining %. */
  function remainingColorTier(remPct) {
    var n = Number(remPct);
    if (!isFinite(n)) return '';
    if (n >= 50) return 'ok';
    if (n >= 20) return 'warn';
    return 'bad';
  }
  // Back-compat alias used by older call sites / selfcheck greps.
  function levelClassFromRemain(remainPct) { return remainingColorTier(remainPct); }

  function fmtPct(pct) {
    var n = Number(pct);
    if (!isFinite(n)) return '—';
    return Math.round(n) + '%';
  }

  function remainFromUsed(usedPct) {
    return remPctFromUsed(usedPct);
  }

  function applyRemainBar(barEl, fillEl, remPct) {
    var rem = Number(remPct);
    var ok = isFinite(rem);
    var tier = ok ? remainingColorTier(rem) : '';
    var width = ok ? Math.max(0, Math.min(100, rem)) : 0;
    if (barEl) {
      barEl.className = (barEl.getAttribute('data-bar') === 'pill' ? 'pill-batt' : 'bar')
        + (tier ? (' ' + tier) : '');
      barEl.setAttribute('data-tier', tier || 'none');
      barEl.setAttribute('data-rem', ok ? String(width) : '');
    }
    if (fillEl) {
      fillEl.style.width = width + '%';
      // Inline gradient so host/page CSS cannot override Shadow DOM fill color.
      if (!ok || width <= 0) {
        fillEl.style.background = 'transparent';
      } else if (tier === 'bad') {
        fillEl.style.background = 'linear-gradient(90deg,#ef4444,#f87171)';
      } else if (tier === 'warn') {
        fillEl.style.background = 'linear-gradient(90deg,#f59e0b,#fbbf24)';
      } else {
        fillEl.style.background = 'linear-gradient(90deg,#10b981,#34d399)';
      }
    }
    return tier;
  }

  function loadPos() {
    try {
      var j = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (j && typeof j.left === 'number' && typeof j.top === 'number') return j;
    } catch (e) { /* ignore */ }
    return null;
  }

  function savePos(left, top) {
    try { localStorage.setItem(POS_KEY, JSON.stringify({ left: left, top: top })); } catch (e) { /* ignore */ }
  }

  function isCollapsed() {
    try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch (e) { return false; }
  }

  function setCollapsed(v) {
    try { localStorage.setItem(COLLAPSE_KEY, v ? '1' : '0'); } catch (e) { /* ignore */ }
  }

  var host = document.createElement('div');
  host.id = 'takt-cloudcli-quota-host';
  host.setAttribute('data-takt', 'quota');
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;top:8px;left:50%;transform:translateX(-50%);pointer-events:none;max-width:none;touch-action:none;user-select:none;-webkit-user-select:none;';
  document.documentElement.appendChild(host);
  var root = host.attachShadow({ mode: 'open' });

  root.innerHTML = [
    '<style>',
    ':host, * { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif; }',
    '.wrap { pointer-events: auto; color: #e6e2d8; max-width: min(420px, calc(100vw - 16px)); touch-action: none; }',
    '.remote-banner {',
    '  display: none; margin: 0 0 8px; padding: 9px 11px; border-radius: 10px;',
    '  background: linear-gradient(180deg,#2a2418,#1e1e1e); border: 1px solid #5a4a2a;',
    '  box-shadow: 0 8px 24px rgba(0,0,0,.4); font-size: 11.5px; line-height: 1.45; color: #e6dcc4;',
    '}',
    '.remote-banner.show { display: block; }',
    '.remote-banner b { color: #f0d78c; display: block; margin-bottom: 3px; font-size: 12px; }',
    '.remote-banner .rb-actions { display: flex; justify-content: flex-end; margin-top: 7px; }',
    '.remote-banner button {',
    '  appearance: none; border: 1px solid #6a5a32; background: #332b18; color: #f0d78c;',
    '  border-radius: 7px; padding: 4px 10px; font-size: 11.5px; cursor: pointer;',
    '}',
    '.pill {',
    '  display: inline-flex; flex-direction: column; align-items: stretch; gap: 0; padding: 5px 12px 4px;',
    '  background: #1e1e1e; border: 1px solid #3a3a3a; border-radius: 14px;',
    '  box-shadow: 0 6px 22px rgba(0,0,0,.45); cursor: grab;',
    '  user-select: none; -webkit-user-select: none; touch-action: none;',
    '  font-size: 12px; line-height: 1.2; white-space: nowrap; max-width: 100%;',
    '}',
    '.pill:active { cursor: grabbing; }',
    '.pill-row { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }',
    '.pill .pill-seg { font-variant-numeric: tabular-nums; }',
    '.dot { width: 7px; height: 7px; border-radius: 50%; background: #34d399; flex: 0 0 auto; box-shadow: 0 0 0 1px rgba(52,211,153,.25); }',
    '.dot.ok { background: #34d399; } .dot.warn { background: #fbbf24; } .dot.bad { background: #f87171; }',
    '.muted { color: #9a958a; }',
    '.pct.ok { color: #34d399; } .pct.warn { color: #fbbf24; } .pct.bad { color: #f87171; }',
    '.pill-batt { height: 2.5px; border-radius: 999px; background: rgba(255,255,255,0.10); overflow: hidden; margin-top: 4px; width: 100%; }',
    '.pill-batt > i { display: block; height: 100%; width: 0%; border-radius: 999px; transition: width .25s ease, background .25s ease; background: linear-gradient(90deg,#10b981,#34d399); }',
    '.pill-batt.ok > i { background: linear-gradient(90deg,#10b981,#34d399) !important; }',
    '.pill-batt.warn > i { background: linear-gradient(90deg,#f59e0b,#fbbf24) !important; }',
    '.pill-batt.bad > i { background: linear-gradient(90deg,#ef4444,#f87171) !important; }',
    '.toggle { appearance: none; border: 0; background: transparent; color: #9a958a; cursor: pointer; padding: 0 2px; font-size: 11px; }',
    '.panel {',
    '  margin-top: 8px; width: min(392px, calc(100vw - 24px)); padding: 10px 13px;',
    '  background: #1e1e1e; border: 1px solid #3a3a3a; border-radius: 12px;',
    '  box-shadow: 0 14px 40px rgba(0,0,0,.55); display: none; max-height: calc(100vh - 150px); overflow-y: auto;',
    '  scrollbar-width: thin; scrollbar-color: #4a4a4a transparent; touch-action: pan-y;',
    '}',
    '.panel.docked { position: fixed; margin-top: 0; z-index: 2147483647; }',
    '.panel::-webkit-scrollbar { width: 5px; }',
    '.panel::-webkit-scrollbar-track { background: transparent; }',
    '.panel::-webkit-scrollbar-thumb { background: #454545; border-radius: 999px; }',
    '.panel.open { display: block; }',
    '.panel h3 { margin: 0 0 6px; font-size: 13px; font-weight: 650; color: #f0ece2; }',
    '.line { font-size: 11.5px; color: #9a958a; margin: 0 0 4px; word-break: break-all; }',
    '.shield { color: #7dcea0; font-size: 11px; margin: 4px 0 8px; }',
    '.row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 6px 0 2px; font-size: 12px; }',
    '.bar { height: 6px; border-radius: 999px; background: rgba(255,255,255,0.10); overflow: hidden; margin: 2px 0 4px; }',
    '.bar > i { display: block; height: 100%; width: 0%; border-radius: 999px; transition: width .25s ease, background .25s ease; background: linear-gradient(90deg,#10b981,#34d399); }',
    '.bar.ok > i { background: linear-gradient(90deg,#10b981,#34d399) !important; }',
    '.bar.warn > i { background: linear-gradient(90deg,#f59e0b,#fbbf24) !important; }',
    '.bar.bad > i { background: linear-gradient(90deg,#ef4444,#f87171) !important; }',
    '.meta { font-size: 11px; color: #7a756c; margin-bottom: 4px; line-height: 1.45; }',
    '.tier-legend { display:flex; flex-wrap:wrap; gap:8px 12px; align-items:center; margin: 8px 0 2px; padding: 6px 8px; border-radius: 8px; background: #1a1a1a; border: 1px solid #2e2e2e; font-size: 11px; color: #9a958a; }',
    '.tier-legend .tl { display:inline-flex; align-items:center; gap:4px; white-space:nowrap; }',
    '.tier-legend .tl.ok { color: #34d399; } .tier-legend .tl.warn { color: #fbbf24; } .tier-legend .tl.bad { color: #f87171; }',
    'table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 4px; }',
    'th, td { padding: 3px; border-bottom: 1px solid #2e2e2e; text-align: right; color: #d5d0c4; }',
    'th:first-child, td:first-child { text-align: left; color: #9a958a; }',
    'th { color: #7a756c; font-weight: 600; }',
    '.actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; flex-wrap: wrap; }',
    '.actions #btnRefresh, .actions #btnClose { flex: 0 0 auto; white-space: nowrap; }',
    '.panel-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin:0 0 6px; }',
    '.panel-head h3 { margin:0; font-size:13px; font-weight:650; color:#f0ece2; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '#btnWidgetLocale { appearance:none; border:1px solid #454545; background:#2a2a2a; color:#e6e2d8; border-radius:7px; padding:2px 8px; font-size:11px; cursor:pointer; line-height:16px; min-width:28px; flex:0 0 auto; }',
    'button.btn {',
    '  appearance: none; border: 1px solid #454545; background: #2a2a2a; color: #e6e2d8;',
    '  border-radius: 8px; padding: 5px 10px; font-size: 12px; cursor: pointer;',
    '}',
    'button.btn:disabled { opacity: .55; cursor: not-allowed; }',
    'button.btn:hover:not(:disabled) { background: #333; }',
    'button.btn.primary { border-color: #5a6a4a; background: #2a3328; color: #cfe8c0; }',
    '.collapsed-only .panel { display: none !important; }',
    '.extra { font-size: 11px; color: #9a958a; margin: 2px 0 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
    '.extra.on { color: #d5d0c4; }',
    '.win-block { margin: 8px 0 6px; padding: 8px 9px; border: 1px solid #333; border-radius: 10px; background: #222; }',
    '.win-block .row { margin-top: 0; }',
    '.reset-card { margin-top: 6px; padding: 7px 9px; border: 1px solid #3a3a3a; border-radius: 9px; background: #222; }',
    '.reset-card.warn { border-color: #e6c07b; background: rgba(230,192,123,.07); box-shadow: 0 0 0 1px rgba(230,192,123,.2) inset; }',
    '.reset-card b.rc-title { display: block; font-size: 12px; color: #f0ece2; margin-bottom: 6px; }',
    '.reset-card.warn b.rc-title { color: #f0d78c; }',
    '.reset-card .rc-badge { font-size: 11.5px; margin: 0 0 6px; padding: 5px 8px; border-radius: 7px; border: 1px solid #3a3a3a; background: #1c1c1c; color: #9a958a; }',
    '.reset-card .rc-badge[data-state="available"] { color: #7dcea0; border-color: rgba(125,206,160,.45); background: rgba(125,206,160,.08); }',
    '.reset-card .rc-badge[data-state="empty"] { color: #9aa3b2; }',
    '.reset-card .rc-badge[data-state="unchecked"] { color: #e6c07b; border-color: rgba(230,192,123,.4); background: rgba(230,192,123,.07); }',
    '.reset-card .rc-actions { display: flex; flex-wrap: wrap; gap: 6px; }',
    '.reset-card .rc-msg { font-size: 11px; color: #9a958a; margin: 6px 0 0; line-height: 1.45; word-break: break-all; }',
    '.reset-card .rc-msg:empty { display: none; }',
    '.reset-card .rc-msg.ok { color: #7dcea0; } .reset-card .rc-msg.err { color: #e06c75; }',
    '.remote-guide { display: none; margin-top: 6px; padding: 6px 8px; border-radius: 8px; border: 1px solid #6a5a32;',
    '  background: #2a2418; color: #e6dcc4; font-size: 11px; line-height: 1.5; }',
    '.remote-guide.show { display: block; }',
    '.remote-guide b { color: #f0d78c; display: block; margin-bottom: 2px; }',
    '@media (max-width: 640px) {',
    '  .wrap { max-width: min(calc(100vw - 24px), 360px); }',
    '  .pill { gap: 5px; padding: 7px 11px; font-size: 11.5px; flex-wrap: nowrap; white-space: nowrap;',
    '    max-width: min(calc(100vw - 24px), 360px); overflow: hidden; touch-action: none; }',
    '  .panel, .panel.docked {',
    '    position: fixed; left: 50%; bottom: max(12px, env(safe-area-inset-bottom, 0px)); top: auto;',
    '    transform: translateX(-50%); margin-top: 0; width: min(calc(100vw - 24px), 360px);',
    '    padding: 12px 14px; max-height: min(calc(100dvh - 96px), 72vh);',
    '    overflow-y: auto; -webkit-overflow-scrolling: touch; border-radius: 16px;',
    '    z-index: 2147483647;',
    '  }',
    '  .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 12px; }',
    '  .actions #btnRefresh, .actions #btnClose { flex: 1 1 auto; min-height: 44px; font-size: 14px; padding: 10px 12px; }',
    '  .reset-card .rc-actions button.btn { flex: 1 1 auto; min-height: 40px; }',
    '  .remote-banner { font-size: 11px; }',
    '  table { font-size: 10.5px; }',
    '  .bar { height: 8px; }',
    '  .pill { border-radius: 14px; }',
    '}',
    '</style>',
    '<div class="wrap" id="wrap">',
    '  <div class="remote-banner" id="remoteBanner" role="status">',
    '    <b>跨设备访问提示</b>',
    '    已通过主控机代理连接 CloudCLI。VPS 出口与隐私隔离仍然有效；请确认位于可信内网，主控机保持不休眠，用完建议关闭跨设备访问。',
    '    <div class="rb-actions"><button type="button" id="btnAckRemote">我知道了</button></div>',
    '  </div>',
    '  <div class="pill" id="pill" title="拖拽移动 · 点击展开">',
    '    <div class="pill-row">',
    '      <span class="dot" id="dot"></span>',
    '      <span id="pillSub">Claude</span>',
    '      <span class="muted">·</span>',
    '      <span class="pill-seg pct" id="pill5">5h —</span>',
    '      <span class="muted">·</span>',
    '      <span class="pill-seg pct" id="pill7">7d —</span>',
    '      <button type="button" class="toggle" id="btnToggle" aria-label="折叠">▾</button>',
    '    </div>',
    '    <div class="pill-batt" id="pillBatt" data-bar="pill"><i id="pillBattFill"></i></div>',
    '  </div>',
    '  <div class="panel" id="panel">',
    '    <div class="panel-head"><h3>Claude 账号额度</h3><button type="button" id="btnWidgetLocale" title="English">EN</button></div>',
    '    <div class="line" id="acctLine">读取中…</div>',
    '    <div class="shield" id="shield">防风控：出口在 VPS · 本机不直连 Anthropic</div>',
    '    <div class="win-block" id="win5">',
    '      <div class="row"><span>5 小时窗口</span><span class="pct" id="d5pct">—</span></div>',
    '      <div class="bar" id="d5bar"><i id="d5fill"></i></div>',
    '      <div class="meta" id="d5meta"></div>',
    '    </div>',
    '    <div class="win-block" id="win7">',
    '      <div class="row"><span>7 天窗口</span><span class="pct" id="d7pct">—</span></div>',
    '      <div class="bar" id="d7bar"><i id="d7fill"></i></div>',
    '      <div class="meta" id="d7meta"></div>',
    '    </div>',
    '    <div class="extra" id="extraLine" hidden></div>',
    '    <table><thead><tr><th>区间</th><th>输入</th><th>输出</th><th>缓存</th><th>合计</th><th>轮次</th></tr></thead>',
    '    <tbody id="tokBody"><tr><td colspan="6">—</td></tr></tbody></table>',
    '    <div class="reset-card" id="resetCardBox">',
    '      <b class="rc-title">🎟 使用重置卡</b>',
    '      <div class="rc-badge" id="widgetResetBadge" data-state="unchecked">未查到重置卡数量，请先点击查询</div>',
    '      <div class="rc-actions">',
    '        <button type="button" class="btn" id="btnWidgetCheckReset">查询重置卡</button>',
    '        <button type="button" class="btn" id="btnWidgetOpenReset" hidden disabled title="请先查询并确认有可用重置卡">使用重置卡</button>',
    '        <button type="button" class="btn" id="btnWidgetCopyReset">复制 /limit-reset</button>',
    '      </div>',
    '      <div class="remote-guide" id="remoteResetGuide" role="note">',
    '        <b>⚠ 跨设备防风控提醒</b>',
    '        请勿用当前设备的本地直连网络打开 claude.ai。建议回到主控电脑，在云桥台点击「VPS 隔离浏览器」打开重置页；',
    '        或先把本设备代理切到同一 VPS 出口节点，再打开 claude.ai/settings/usage 点击 Reset for free。完成后点下方「刷新额度」同步。',
    '      </div>',
        '      <p class="rc-msg" id="widgetResetMsg"></p>',
    '    </div>',
    '    <div class="win-block" id="modelFilterBox" style="margin:6px 0;padding:6px 9px">',
    '      <label style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;color:#e6e1d8;cursor:pointer">',
    '        <span style="display:inline-flex;align-items:center;gap:6px"><input type="checkbox" id="chkLegacyModels" style="margin:0;accent-color:#e6c07b"/> <span id="lblLegacyModels">显示旧版可用模型</span></span>',
    '        <span id="modelFilterBadge" style="font-size:10.5px;color:#9a958a">—</span>',
    '      </label>',
    '      <div id="modelFilterMsg" style="font-size:10.5px;color:#9a958a;margin-top:3px"></div>',
    '    </div>',
    '    <div class="tier-legend" id="tierLegend" role="note">',
    '      <span class="tl ok" id="tlOk">● ≥50% 充足</span>',
    '      <span class="tl warn" id="tlWarn">● 20–49% 注意</span>',
    '      <span class="tl bad" id="tlBad">● &lt;20% 告急</span>',
    '    </div>',
    '    <div class="actions">',
    '      <button type="button" class="btn primary" id="btnRefresh">立即刷新</button>',
    '      <button type="button" class="btn" id="btnClose">关闭 ×</button>',
    '    </div>',
    '  </div>',
    '</div>',
  ].join('');

  var wrap = $('#wrap', root);
  var pill = $('#pill', root);
  var panel = $('#panel', root);
  var btnToggle = $('#btnToggle', root);
  var btnRefresh = $('#btnRefresh', root);
  var btnClose = $('#btnClose', root);
  var remoteBanner = $('#remoteBanner', root);
  var btnAckRemote = $('#btnAckRemote', root);
  var resetCardBox = $('#resetCardBox', root);
  var widgetResetBadge = $('#widgetResetBadge', root);
  var btnWidgetCheckReset = $('#btnWidgetCheckReset', root);
  var btnWidgetOpenReset = $('#btnWidgetOpenReset', root);
  var btnWidgetCopyReset = $('#btnWidgetCopyReset', root);
  var remoteResetGuide = $('#remoteResetGuide', root);
  var widgetResetMsg = $('#widgetResetMsg', root);
  var chkLegacyModels = $('#chkLegacyModels', root);
  var lblLegacyModels = $('#lblLegacyModels', root);
  var modelFilterBadge = $('#modelFilterBadge', root);
  var modelFilterMsg = $('#modelFilterMsg', root);
  var lastModelsPrefs = { showLegacy: false, primaryCount: 0, supportedCount: 0, legacyCount: 0 };
  var lastResetCard = { checked: false, available: false, count: null, source: 'unknown', note: '' };
  var cooldownTimer = null;
  var btnWidgetLocale = $('#btnWidgetLocale', root);
  function isMobileLayout() {
    try { return window.matchMedia && window.matchMedia('(max-width: 640px)').matches; } catch (e) { return window.innerWidth <= 640; }
  }
  function safeInset(side) {
    try {
      var st = getComputedStyle(document.documentElement);
      var v = parseFloat(st.getPropertyValue('env(safe-area-inset-' + side + ')') || '0');
      return isFinite(v) ? v : 0;
    } catch (e2) { return 0; }
  }
  function fmtRemainPct(usedPct) {
    var rem = remainFromUsed(usedPct);
    if (!isFinite(rem)) return '—';
    return fmtPct(rem);
  }
  function pillRemainLabel(usedPct) {
    var rem = fmtRemainPct(usedPct);
    return locale === 'en' ? rem : ('剩' + rem);
  }
  function fmtClock(isoOrMs) {
    if (isoOrMs == null || isoOrMs === '') return null;
    var t;
    if (typeof isoOrMs === 'number') t = isoOrMs > 1e12 ? isoOrMs : isoOrMs * 1000;
    else t = Date.parse(String(isoOrMs));
    if (!Number.isFinite(t)) return null;
    try {
      return new Date(t).toLocaleString(locale === 'en' ? 'en-US' : 'zh-CN', {
        month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
      });
    } catch (e3) {
      try { return new Date(t).toLocaleString(); } catch (e4) { return null; }
    }
  }
  function defaultMobilePos() {
    var w = Math.min(window.innerWidth || 360, 360);
    var pillW = Math.min(w - 24, 280);
    var left = Math.max(12, (window.innerWidth || 360) - pillW - 12 - safeInset('right'));
    var top = Math.max(52, 12 + safeInset('top') + 44); // below typical title / hamburger
    return { left: left, top: top };
  }
  function applyModelsFilterUi(st) {
    if (st && typeof st === 'object') {
      lastModelsPrefs = {
        showLegacy: st.showLegacy === true,
        primaryCount: Number(st.primaryCount) || 0,
        supportedCount: Number(st.supportedCount) || 0,
        legacyCount: Number(st.legacyCount) || 0,
      };
      window.__TAKT_MODELS_PREFS__ = lastModelsPrefs;
      try { window.dispatchEvent(new CustomEvent('takt:models-prefs', { detail: lastModelsPrefs })); } catch (_eMp) { /* ignore */ }
    }
    if (lblLegacyModels) lblLegacyModels.textContent = tt('显示旧版可用模型', 'Show legacy models');
    if (chkLegacyModels) chkLegacyModels.checked = !!lastModelsPrefs.showLegacy;
    if (modelFilterBadge) {
      if (lastModelsPrefs.supportedCount > 0) {
        modelFilterBadge.textContent = lastModelsPrefs.showLegacy
          ? (lastModelsPrefs.supportedCount + tt(' 个可用', ' avail'))
          : (lastModelsPrefs.primaryCount + tt(' 个主力', ' core'));
      } else {
        modelFilterBadge.textContent = lastModelsPrefs.showLegacy ? tt('全部可用', 'All avail') : tt('精简主力', 'Core only');
      }
    }
    if (modelFilterMsg && !modelFilterMsg.dataset.sticky) {
      modelFilterMsg.textContent = lastModelsPrefs.showLegacy
        ? tt('已展开当前账号支持的全部可用旧版（仍过滤不支持项）', 'Showing all supported legacy models (unsupported hidden)')
        : tt('默认仅显示最新可用主力模型 · 开启后可展开全部可用旧版', 'Showing latest supported core models · toggle for legacy');
    }
  }
  function fetchModelsPrefs() {
    return fetch('/__takt/claude-models-prefs', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return null; }); })
      .then(function (j) {
        if (j && j.ok) applyModelsFilterUi(j);
        return j;
      })
      .catch(function () { return null; });
  }
  if (chkLegacyModels) {
    chkLegacyModels.addEventListener('change', function () {
      var want = !!chkLegacyModels.checked;
      chkLegacyModels.disabled = true;
      if (modelFilterMsg) {
        modelFilterMsg.dataset.sticky = '1';
        modelFilterMsg.textContent = tt('正在保存并刷新模型列表…', 'Saving & reloading model list…');
      }
      fetch('/__takt/claude-models-prefs', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ showLegacy: want }),
      })
        .then(function (r) { return r.json().catch(function () { return null; }); })
        .then(function (j) {
          if (j && j.ok) {
            applyModelsFilterUi(j);
            setTimeout(function () { window.location.reload(); }, 350);
          } else {
            chkLegacyModels.checked = !want;
            if (modelFilterMsg) {
              delete modelFilterMsg.dataset.sticky;
              modelFilterMsg.textContent = tt('保存失败，请重试', 'Save failed, retry');
            }
          }
        })
        .catch(function () {
          chkLegacyModels.checked = !want;
          if (modelFilterMsg) {
            delete modelFilterMsg.dataset.sticky;
            modelFilterMsg.textContent = tt('保存失败，请重试', 'Save failed, retry');
          }
        })
        .then(function () { chkLegacyModels.disabled = false; });
    });
  }
  locale = readLocale();
  function applyResetCardUi(rc) {
    lastResetCard = rc && typeof rc === 'object'
      ? rc
      : { checked: false, available: false, count: null, source: 'unknown', note: '' };
    var count = lastResetCard.count;
    var checked = lastResetCard.checked === true;
    var available = checked && count != null && Number(count) > 0;
    var state = 'unchecked';
    var label = tt('未查到重置卡数量，请先点击查询', 'Not checked yet — tap Check reset cards first');
    if (checked && count != null && Number(count) > 0) {
      state = 'available';
      label = tt('可用重置卡：', 'Reset cards: ') + Number(count) + tt(' 张', '');
    } else if (checked && Number(count) === 0) {
      state = 'empty';
      label = tt('无可用重置卡（0 张）', 'No reset cards (0)');
    }
    if (widgetResetBadge) {
      widgetResetBadge.setAttribute('data-state', state);
      widgetResetBadge.textContent = label + (lastResetCard.note ? (' · ' + lastResetCard.note) : '');
    }
    if (btnWidgetOpenReset) {
      btnWidgetOpenReset.disabled = !available;
      btnWidgetOpenReset.title = available
        ? tt('经 VPS 隔离浏览器使用重置卡', 'Use reset card via VPS isolated browser')
        : (checked && Number(count) === 0
          ? tt('当前无可用重置卡（0 张）', 'No reset cards available (0)')
          : tt('请先查询并确认有可用重置卡', 'Check reset cards first; use only when count > 0'));
    }
  }
  function applyStaticUi() {
    var rb = $('#remoteBanner', root);
    if (rb) {
      var actions = rb.querySelector('.rb-actions');
      rb.innerHTML = '';
      var nb = document.createElement('b');
      nb.textContent = tt('跨设备访问提示', 'Cross-device notice');
      rb.appendChild(nb);
      rb.appendChild(document.createTextNode(' ' + tt(
        '已通过主控机代理连接 CloudCLI。VPS 出口与隐私隔离仍然有效；请确认位于可信内网，主控机保持不休眠，用完建议关闭跨设备访问。',
        'Connected via host proxy to CloudCLI. VPS egress and privacy isolation still apply. Stay on a trusted LAN, keep the host awake, and disable cross-device when done.'
      ) + ' '));
      if (actions) rb.appendChild(actions);
      var ack = $('#btnAckRemote', root);
      if (ack) ack.textContent = tt('我知道了', 'Got it');
    }
    if (pill && !lastUsage) pill.title = tt('拖拽移动 · 点击展开', 'Drag to move · click to expand');
    if (btnToggle) btnToggle.setAttribute('aria-label', tt('折叠', 'Collapse'));
    var h3 = root.querySelector('.panel-head h3') || root.querySelector('.panel h3');
    if (h3) h3.textContent = tt('Claude 账号额度', 'Claude account quota');
    var shield = $('#shield', root);
    if (shield && (!lastUsage || !lastUsage.oauthNote)) {
      shield.textContent = tt('防风控：出口在 VPS · 本机不直连 Anthropic', 'Anti-ban: egress on VPS · no local Anthropic');
    }
    var rows = root.querySelectorAll('.panel .row > span:first-child');
    if (rows[0]) rows[0].textContent = tt('5 小时窗口', '5h window');
    if (rows[1]) rows[1].textContent = tt('7 天窗口', '7d window');
    var ths = root.querySelectorAll('.panel thead th');
    var thZh = ['区间','输入','输出','缓存','合计','轮次'];
    var thEn = ['Range','In','Out','Cache','Total','Turns'];
    for (var i = 0; i < ths.length && i < thZh.length; i++) ths[i].textContent = tt(thZh[i], thEn[i]);
    var rcTitle = root.querySelector('#resetCardBox .rc-title');
    if (rcTitle) rcTitle.textContent = tt('🎟 使用重置卡', '🎟 Limit reset card');
    if (btnWidgetCheckReset) btnWidgetCheckReset.textContent = tt('查询重置卡', 'Check reset cards');
    if (btnWidgetOpenReset) btnWidgetOpenReset.textContent = tt('使用重置卡', 'Use reset card');
    var tlOk = $('#tlOk', root);
    var tlWarn = $('#tlWarn', root);
    var tlBad = $('#tlBad', root);
    if (tlOk) tlOk.textContent = tt('● ≥50% 充足', '● ≥50% OK');
    if (tlWarn) tlWarn.textContent = tt('● 20–49% 注意', '● 20–49% Watch');
    if (tlBad) tlBad.textContent = tt('● <20% 告急', '● <20% Critical');
    applyModelsFilterUi(lastModelsPrefs);
    applyResetCardUi(lastResetCard);
    if (btnWidgetCopyReset) {
      var copyLabel = tt('复制 /limit-reset', 'Copy /limit-reset');
      var copiedZh = '已复制';
      var copiedEn = 'Copied';
      if (btnWidgetCopyReset.textContent.indexOf('/') >= 0 || btnWidgetCopyReset.textContent === copiedZh || btnWidgetCopyReset.textContent === copiedEn) {
        btnWidgetCopyReset.textContent = copyLabel;
      }
    }
    if (remoteResetGuide) {
      remoteResetGuide.innerHTML = '<b>' + tt('⚠ 跨设备防风控提醒', '⚠ Cross-device anti-ban notice') + '</b> '
        + tt(
          '请勿用当前设备的本地直连网络打开 claude.ai。建议回到主控电脑，在云桥台点击「VPS 隔离浏览器」打开重置页；或先把本设备代理切到同一 VPS 出口节点，再打开 claude.ai/settings/usage 点击 Reset for free。完成后点下方「立即刷新」同步。',
          'Do not open claude.ai over this device direct network. On the host PC use ClaudeBridge VPS isolated browser; or point this device proxy to the same VPS egress, then open claude.ai/settings/usage and click Reset for free. Then tap Refresh now below.'
        );
    }
    if (btnRefresh && !(lastUsage && Number(lastUsage.cooldownRemainingSec) > 0)) {
      btnRefresh.textContent = tt('立即刷新', 'Refresh now');
    }
    if (btnClose) btnClose.textContent = tt('关闭 ×', 'Close ×');
    if (btnWidgetLocale) {
      btnWidgetLocale.textContent = locale === 'en' ? '中' : 'EN';
      btnWidgetLocale.title = locale === 'en' ? '中文' : 'English';
    }
    var acctLoading = $('#acctLine', root);
    if (acctLoading && (!lastUsage || acctLoading.textContent === '读取中…' || acctLoading.textContent === 'Loading…')) {
      acctLoading.textContent = tt('读取中…', 'Loading…');
    }
    var ackBtn = $('#btnAckRemote', root);
    if (ackBtn && !ackBtn.__taktBound) {
      ackBtn.__taktBound = true;
      ackBtn.addEventListener('click', function () {
        try { sessionStorage.setItem(BANNER_KEY, '1'); } catch (e) { /* ignore */ }
        if (remoteBanner) remoteBanner.classList.remove('show');
      });
    }
  }
  var pollTimer = null;
  var lastUsage = null;
  var expanded = false;
  var dragging = false;
  var dragMoved = false;
  applyStaticUi();

  (function setupRemoteBanner() {
    if (!isNonLoopbackHost() || !remoteBanner) return;
    var acked = false;
    try { acked = sessionStorage.getItem(BANNER_KEY) === '1'; } catch (e) { acked = false; }
    if (acked) return;
    remoteBanner.classList.add('show');
  })();

  if (btnWidgetLocale) {
    btnWidgetLocale.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      locale = locale === 'en' ? 'zh-CN' : 'en';
      writeLocale(locale);
      applyStaticUi();
      if (lastUsage) render(lastUsage);
      try { window.dispatchEvent(new CustomEvent('takt:widget-locale', { detail: locale })); } catch (_eWl) { /* ignore */ }
    });
  }

  function pillSize() {
    var r = pill.getBoundingClientRect();
    return {
      w: Math.max(48, r.width || wrap.getBoundingClientRect().width || 160),
      h: Math.max(28, r.height || 36),
    };
  }
  function clampPos(left, top) {
    var sz = pillSize();
    var vw = window.innerWidth || 360;
    var vh = window.innerHeight || 640;
    var minL = 6;
    var minT = 6;
    var maxL = Math.max(minL, vw - sz.w - 6);
    var maxT = Math.max(minT, vh - sz.h - 6);
    return {
      left: Math.max(minL, Math.min(maxL, left)),
      top: Math.max(minT, Math.min(maxT, top)),
    };
  }
  function applyPos(pos) {
    host.style.right = 'auto';
    host.style.bottom = 'auto';
    host.style.transform = 'none';
    if (!pos) {
      if (isMobileLayout()) {
        var mp = clampPos(defaultMobilePos().left, defaultMobilePos().top);
        host.style.left = mp.left + 'px';
        host.style.top = mp.top + 'px';
        return;
      }
      host.style.left = '50%';
      host.style.top = '8px';
      host.style.transform = 'translateX(-50%)';
      return;
    }
    var c = clampPos(pos.left, pos.top);
    host.style.left = c.left + 'px';
    host.style.top = c.top + 'px';
  }
  function clampSavedPosToViewport() {
    var saved = loadPos();
    if (!saved) {
      if (isMobileLayout()) applyPos(null);
      return;
    }
    var c = clampPos(saved.left, saved.top);
    host.style.transform = 'none';
    host.style.left = c.left + 'px';
    host.style.top = c.top + 'px';
    if (c.left !== saved.left || c.top !== saved.top) savePos(c.left, c.top);
  }
  applyPos(loadPos());
  window.addEventListener('resize', function () {
    if (dragging) return;
    clampSavedPosToViewport();
    layoutPanel();
  });
  window.addEventListener('orientationchange', function () {
    setTimeout(function () {
      clampSavedPosToViewport();
      layoutPanel();
    }, 120);
  });

  if (isCollapsed()) {
    wrap.classList.add('collapsed-only');
    btnToggle.textContent = '▸';
  }

  function setBar(barEl, fillEl, pctEl, metaEl, win) {
    var usedRaw = win && win.utilization;
    var usedN = Number(usedRaw);
    var rem = remPctFromUsed(usedRaw);
    var ok = isFinite(rem);
    var usedRounded = ok && isFinite(usedN) ? Math.max(0, Math.min(100, Math.round(usedN))) : NaN;
    var lv = applyRemainBar(barEl, fillEl, rem);
    if (pctEl) {
      if (ok) {
        pctEl.textContent = tt('剩余 ', 'Left ') + fmtPct(rem)
          + tt('（已用 ', ' (used ') + fmtPct(usedRounded) + ')';
      } else {
        pctEl.textContent = '—';
      }
      pctEl.className = 'pct' + (lv ? (' ' + lv) : '');
    }
    if (metaEl) {
      var parts = [];
      var clock = fmtClock(win && (win.resets_at || win.resetsAt));
      if (clock) parts.push(tt('刷新时间 ', 'Resets at ') + clock);
      if (win && win.resetInText) parts.push(tt('倒计时 ', 'In ') + win.resetInText);
      if (ok && rem <= 0) parts.unshift(tt('剩余 0% · 告急', '0% left · critical'));
      metaEl.textContent = parts.join(' · ');
    }
  }

  function layoutPanel() {
    if (!panel || !expanded) return;
    if (isMobileLayout()) {
      panel.classList.add('docked');
      panel.style.left = '50%';
      panel.style.right = 'auto';
      panel.style.top = 'auto';
      panel.style.bottom = 'max(12px, env(safe-area-inset-bottom, 0px))';
      panel.style.transform = 'translateX(-50%)';
      panel.style.width = 'min(calc(100vw - 24px), 360px)';
      return;
    }
    // Desktop: dock near pill, clamp inside viewport so it is not clipped.
    panel.classList.add('docked');
    var hr = host.getBoundingClientRect();
    var pw = Math.min(392, Math.max(280, (window.innerWidth || 800) - 24));
    var ph = Math.min(panel.scrollHeight || 320, (window.innerHeight || 800) - 24);
    var left = hr.left;
    var top = hr.bottom + 8;
    if (left + pw > (window.innerWidth || 800) - 6) left = Math.max(6, (window.innerWidth || 800) - pw - 6);
    if (left < 6) left = 6;
    if (top + Math.min(ph, 280) > (window.innerHeight || 800) - 6) {
      top = Math.max(6, hr.top - 8 - Math.min(ph, (window.innerHeight || 800) * 0.7));
    }
    panel.style.transform = 'none';
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
    panel.style.bottom = 'auto';
    panel.style.right = 'auto';
    panel.style.width = pw + 'px';
  }

  function render(u) {
    lastUsage = u || lastUsage;
    if (!lastUsage) return;
    var acc = lastUsage.account || {};
    var w = lastUsage.windows || {};
    var sub = acc.subscription || acc.tier || (acc.loggedIn || acc.tokenValid ? tt('已登录','Signed in') : tt('未登录','Signed out'));
    $('#pillSub', root).textContent = sub;
    var u5 = w.fiveHour && w.fiveHour.utilization;
    var u7 = w.sevenDay && w.sevenDay.utilization;
    var r5 = remPctFromUsed(u5);
    var r7 = remPctFromUsed(u7);
    var t5 = remainingColorTier(r5);
    var t7 = remainingColorTier(r7);
    var pill5 = $('#pill5', root);
    var pill7 = $('#pill7', root);
    if (pill5) {
      pill5.textContent = '5h ' + pillRemainLabel(u5);
      pill5.className = 'pill-seg pct' + (t5 ? (' ' + t5) : '');
    }
    if (pill7) {
      pill7.textContent = '7d ' + pillRemainLabel(u7);
      pill7.className = 'pill-seg pct' + (t7 ? (' ' + t7) : '');
    }
    if (pill) {
      pill.title = tt(
        '5h 剩余 ' + fmtRemainPct(u5) + ' · 7d 剩余 ' + fmtRemainPct(u7) + '（拖拽移动 · 点击展开）',
        '5h ' + fmtRemainPct(u5) + ' · 7d ' + fmtRemainPct(u7) + ' left (drag · tap to expand)'
      );
    }
    var worstRemain = Math.min(
      isFinite(r5) ? r5 : 100,
      isFinite(r7) ? r7 : 100
    );
    var worstTier = remainingColorTier(worstRemain);
    var dot = $('#dot', root);
    if (dot) dot.className = 'dot' + (worstTier ? (' ' + worstTier) : '');
    applyRemainBar($('#pillBatt', root), $('#pillBattFill', root), r5);

    var line = [];
    if (sub) line.push(sub);
    if (acc.maskedEmail) line.push(acc.maskedEmail);
    line.push(acc.authType || 'oauth');
    line.push(acc.tokenValid ? tt('令牌有效','Token ok') : tt('令牌待刷新','Token refresh'));
    $('#acctLine', root).textContent = line.join(' · ');
    var note = lastUsage.oauthNote || '';
    $('#shield', root).textContent = note
      ? (tt('防风控：出口在 VPS · ', 'Anti-ban: egress on VPS · ') + note)
      : tt('防风控：出口在 VPS · 本机不直连 Anthropic', 'Anti-ban: egress on VPS · no local Anthropic');

    setBar($('#d5bar', root), $('#d5fill', root), $('#d5pct', root), $('#d5meta', root), w.fiveHour);
    setBar($('#d7bar', root), $('#d7fill', root), $('#d7pct', root), $('#d7meta', root), w.sevenDay);

    var t = lastUsage.tokens || {};
    function row(name, b) {
      b = b || {};
      var cache = (Number(b.cacheRead) || 0) + (Number(b.cacheCreate) || 0);
      return '<tr><td>' + name + '</td><td>' + (b.input || 0) + '</td><td>' + (b.output || 0)
        + '</td><td>' + cache + '</td><td>' + (b.total || 0) + '</td><td>' + (b.turns || 0) + '</td></tr>';
    }
    $('#tokBody', root).innerHTML = row(tt('近 5 小时','Last 5h'), t.fiveHour) + row(tt('今日 (UTC)','Today (UTC)'), t.today) + row(tt('近 7 天','Last 7d'), t.sevenDay);
    renderExtra(w.extraUsage);
    if (lastUsage.resetCard) applyResetCardUi(lastUsage.resetCard);
    if (resetCardBox) resetCardBox.classList.toggle('warn', worstRemain < 20);
    updateRefreshBtn(lastUsage.cooldownRemainingSec || 0);
    layoutPanel();
  }

  function renderExtra(ex) {
    var el = $('#extraLine', root);
    if (!el) return;
    if (!ex || typeof ex !== 'object') { el.hidden = true; return; }
    el.hidden = false;
    if (ex.isEnabled !== true) {
      el.className = 'extra';
      el.textContent = tt('Extra Usage：未启用按量后备额度','Extra Usage: not enabled');
      el.title = el.textContent;
      return;
    }
    var parts = [tt('Extra Usage：已启用','Extra Usage: enabled')];
    var used = Number(ex.usedCredits), limit = Number(ex.monthlyLimit), pct = Number(ex.utilization);
    if (ex.usedCredits != null && isFinite(used)) {
      parts.push(tt('已用 ','Used ') + used + (ex.monthlyLimit != null && isFinite(limit) ? ('/' + limit) : ''));
    } else if (ex.monthlyLimit != null && isFinite(limit)) {
      parts.push(tt('月上限 ','Monthly cap ') + limit);
    }
    if (ex.utilization != null && isFinite(pct)) parts.push(fmtPct(pct));
    el.className = 'extra on';
    el.textContent = parts.join(' · ');
    el.title = el.textContent;
  }

  function setResetMsg(msg, kind) {
    if (!widgetResetMsg) return;
    widgetResetMsg.textContent = msg || '';
    widgetResetMsg.className = 'rc-msg' + (kind ? (' ' + kind) : '');
  }

  (function setupResetCard() {
    var remote = isNonLoopbackHost();
    if (btnWidgetOpenReset) btnWidgetOpenReset.hidden = remote;
    if (remoteResetGuide) remoteResetGuide.classList.toggle('show', remote);
    applyResetCardUi(lastResetCard);

    if (btnWidgetCheckReset) {
      btnWidgetCheckReset.addEventListener('click', function () {
        btnWidgetCheckReset.disabled = true;
        setResetMsg(tt('正在经 VPS 查询重置卡数量…', 'Checking reset cards via VPS…'), '');
        fetch('/__takt/reset-cards?mode=api', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        })
          .then(function (r) {
            return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, j: j }; });
          })
          .then(function (res) {
            var j = res.j;
            var rc = (j && j.resetCard) || null;
            applyResetCardUi(rc);
            if (j && j.ok === false) {
              setResetMsg(tt('查询失败：', 'Check failed: ') + ((j && j.error) || ('HTTP ' + res.status)), 'err');
            } else if (rc && rc.checked && Number(rc.count) > 0) {
              setResetMsg(tt('已确认可用重置卡：', 'Confirmed reset cards: ') + Number(rc.count) + tt(' 张', '') + (rc.note ? (' · ' + rc.note) : ''), 'ok');
            } else if (rc && rc.checked && Number(rc.count) === 0) {
              setResetMsg(tt('当前无可用重置卡（0 张）', 'No reset cards available (0)') + (rc.note ? (' · ' + rc.note) : ''), '');
            } else {
              setResetMsg(tt('未查到重置卡数量，请先点击查询', 'Not checked yet — tap Check reset cards first') + (rc && rc.note ? (' · ' + rc.note) : ''), 'err');
            }
          })
          .catch(function (e) {
            applyResetCardUi({ checked: false, available: false, count: null, source: 'unknown', note: e && e.message ? e.message : String(e) });
            setResetMsg(tt('查询失败：', 'Check failed: ') + (e && e.message ? e.message : String(e)), 'err');
          })
          .then(function () { btnWidgetCheckReset.disabled = false; });
      });
    }

    if (btnWidgetCopyReset) {
      btnWidgetCopyReset.addEventListener('click', function () {
        var done = function () {
          btnWidgetCopyReset.textContent = tt('已复制', 'Copied');
          setResetMsg(tt('已复制 /limit-reset，粘贴到 Claude 对话或终端回车即可重置 5 小时窗口。', 'Copied /limit-reset — paste into Claude chat or terminal to reset the 5h window.'), 'ok');
          setTimeout(function () { btnWidgetCopyReset.textContent = tt('复制 /limit-reset', 'Copy /limit-reset'); }, 1400);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText('/limit-reset').then(done).catch(function () {
            setResetMsg(tt('复制失败，请手动输入：/limit-reset', 'Copy failed — type /limit-reset manually'), 'err');
          });
        } else {
          setResetMsg(tt('当前环境不支持剪贴板，请手动输入：/limit-reset', 'Clipboard unavailable — type /limit-reset manually'), 'err');
        }
      });
    }

    if (btnWidgetOpenReset && !remote) {
      btnWidgetOpenReset.addEventListener('click', function () {
        if (!(lastResetCard && lastResetCard.checked && Number(lastResetCard.count) > 0)) {
          setResetMsg(
            lastResetCard && lastResetCard.checked && Number(lastResetCard.count) === 0
              ? tt('当前无可用重置卡（0 张）', 'No reset cards available (0)')
              : tt('未查到重置卡数量，请先点击查询', 'Not checked yet — tap Check reset cards first'),
            'err'
          );
          applyResetCardUi(lastResetCard);
          return;
        }
        btnWidgetOpenReset.disabled = true;
        setResetMsg(tt('正在建立 VPS SOCKS5 隔离隧道并启动隔离浏览器…', 'Opening VPS SOCKS5 isolation tunnel and isolated browser…'), '');
        fetch('/__takt/open-reset-browser', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'use_card' }),
        })
          .then(function (r) {
            return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, j: j }; });
          })
          .then(function (res) {
            var j = res.j;
            if (j && j.resetCard) applyResetCardUi(j.resetCard);
            if (j && j.ok) {
              setResetMsg(tt('已打开', 'Opened') + ((j.browser && j.browser.name) ? (' ' + j.browser.name) : tt('隔离浏览器', 'isolated browser'))
                + ' · SOCKS5 127.0.0.1:' + j.socksPort + (j.tunnelReused ? tt('（复用隧道）', ' (reused tunnel)') : '')
                + tt('。在页面点 Reset for free 后，回来点「刷新额度」核对清零。', '. After Reset for free, tap Refresh quota here to verify.'), 'ok');
            } else if (j && j.gated) {
              setResetMsg(tt('已拒绝使用：', 'Use blocked: ') + (j.error || tt('当前无可用重置卡（0 张）', 'No reset cards available (0)')), 'err');
            } else if (j && j.remoteBlocked) {
              setResetMsg(tt('已拒绝：仅主控电脑本机可启动隔离浏览器。', 'Blocked: isolated browser only on the host PC.') + (j.error ? (' ' + j.error) : ''), 'err');
            } else if (j && j.failClosed) {
              setResetMsg(tt('已安全拒绝打开（failClosed）：', 'Safe reject (failClosed): ') + (j.error || tt('VPS 隧道不可用', 'VPS tunnel unavailable')) + tt('。未走本机直连。', '. No local direct path used.'), 'err');
            } else {
              setResetMsg(tt('打开失败：', 'Open failed: ') + ((j && j.error) || ('HTTP ' + res.status)), 'err');
            }
          })
          .catch(function (e) {
            setResetMsg(tt('打开失败：', 'Open failed: ') + (e && e.message ? e.message : String(e)), 'err');
          })
          .then(function () { applyResetCardUi(lastResetCard); });
      });
    }
  })();

  function updateRefreshBtn(remain) {
    if (cooldownTimer) { clearInterval(cooldownTimer); cooldownTimer = null; }
    var left = Number(remain) || 0;
    if (left <= 0) {
      btnRefresh.disabled = false;
      btnRefresh.textContent = tt('立即刷新','Refresh now');
      return;
    }
    btnRefresh.disabled = true;
    btnRefresh.textContent = tt('立即刷新（','Refresh (') + left + 's）';
    cooldownTimer = setInterval(function () {
      left -= 1;
      if (left <= 0) {
        clearInterval(cooldownTimer); cooldownTimer = null;
        btnRefresh.disabled = false; btnRefresh.textContent = tt('立即刷新','Refresh now');
      } else {
        btnRefresh.textContent = tt('立即刷新（','Refresh (') + left + 's）';
      }
    }, 1000);
  }

  function fetchUsage(force, attempt) {
    attempt = attempt || 0;
    var q = force ? '?refresh=1&force=1' : '';
    return fetch(API + q, { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) {
        if ((r.status === 401 || r.status === 403) && attempt < 1) {
          return new Promise(function (resolve) {
            setTimeout(function () { resolve(fetchUsage(force, attempt + 1)); }, 900);
          });
        }
        return r.json().catch(function () { return null; }).then(function (j) {
          if (!j && (r.status === 401 || r.status === 403)) {
            return { ok: false, oauthNote: tt('等待登录…', 'Waiting for login…'), account: null, windows: {}, tokens: null };
          }
          return j;
        });
      })
      .then(function (j) {
        if (!j) return null;
        var override = readStoredLocale();
        if (override) locale = override;
        else if (j && j.locale) locale = normalizeLocale(j.locale);
        else locale = 'zh-CN';
        applyStaticUi();
        if (j) render(j);
        try { window.dispatchEvent(new CustomEvent('takt:widget-locale', { detail: locale })); } catch (_eWl2) { /* ignore */ }
        return j;
      })
      .catch(function () { return null; });
  }

  function schedulePoll() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (document.visibilityState === 'visible') fetchUsage(false);
    }, POLL_MS);
  }

  // Full-viewport free drag (Pointer Events). <6px = tap; >=6px = drag.
  var startX = 0, startY = 0, origLeft = 0, origTop = 0, activePointerId = null;
  function onPillPointerDown(ev) {
    if (ev.button != null && ev.button !== 0) return;
    if (ev.target === btnToggle || (btnToggle && btnToggle.contains && btnToggle.contains(ev.target))) return;
    dragging = true;
    dragMoved = false;
    activePointerId = ev.pointerId;
    try { pill.setPointerCapture(ev.pointerId); } catch (e0) { /* ignore */ }
    try { ev.preventDefault(); } catch (e1) { /* ignore */ }
    var rect = host.getBoundingClientRect();
    host.style.transform = 'none';
    host.style.left = rect.left + 'px';
    host.style.top = rect.top + 'px';
    startX = ev.clientX; startY = ev.clientY;
    origLeft = rect.left; origTop = rect.top;
  }
  function onPillPointerMove(ev) {
    if (!dragging || (activePointerId != null && ev.pointerId !== activePointerId)) return;
    try { ev.preventDefault(); } catch (e2) { /* ignore */ }
    var dx = ev.clientX - startX;
    var dy = ev.clientY - startY;
    if (Math.abs(dx) >= 6 || Math.abs(dy) >= 6) dragMoved = true;
    if (!dragMoved) return;
    var c = clampPos(origLeft + dx, origTop + dy);
    host.style.left = c.left + 'px';
    host.style.top = c.top + 'px';
    if (expanded) layoutPanel();
  }
  function onPillPointerUp(ev) {
    if (!dragging || (activePointerId != null && ev.pointerId !== activePointerId)) return;
    dragging = false;
    activePointerId = null;
    try { pill.releasePointerCapture(ev.pointerId); } catch (e3) { /* ignore */ }
    var left = parseFloat(host.style.left) || 0;
    var top = parseFloat(host.style.top) || 0;
    var c = clampPos(left, top);
    host.style.left = c.left + 'px';
    host.style.top = c.top + 'px';
    savePos(c.left, c.top);
    if (expanded) layoutPanel();
  }
  pill.addEventListener('pointerdown', onPillPointerDown);
  pill.addEventListener('pointermove', onPillPointerMove);
  pill.addEventListener('pointerup', onPillPointerUp);
  pill.addEventListener('pointercancel', onPillPointerUp);

  function setExpanded(on) {
    expanded = !!on;
    panel.classList.toggle('open', expanded);
    if (!expanded) {
      panel.classList.remove('docked');
      panel.style.left = '';
      panel.style.top = '';
      panel.style.bottom = '';
      panel.style.right = '';
      panel.style.transform = '';
      panel.style.width = '';
      return;
    }
    layoutPanel();
  }

  pill.addEventListener('click', function (ev) {
    if (ev.target === btnToggle || (btnToggle && btnToggle.contains && btnToggle.contains(ev.target))) return;
    if (dragMoved) return;
    if (wrap.classList.contains('collapsed-only')) return;
    setExpanded(!expanded);
  });

  if (btnClose) {
    btnClose.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      setExpanded(false);
    });
  }

  btnToggle.addEventListener('click', function (ev) {
    ev.stopPropagation();
    if (wrap.classList.contains('collapsed-only')) {
      wrap.classList.remove('collapsed-only');
      setCollapsed(false);
      btnToggle.textContent = '▾';
    } else {
      wrap.classList.add('collapsed-only');
      setExpanded(false);
      setCollapsed(true);
      btnToggle.textContent = '▸';
    }
  });

  btnRefresh.addEventListener('click', function () {
    fetchUsage(true);
  });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') fetchUsage(false);
  });

  fetchUsage(false).then(schedulePoll);
  fetchModelsPrefs();
  window.addEventListener('takt:models-prefs', function (ev) {
    if (ev && ev.detail && typeof ev.detail === 'object') {
      lastModelsPrefs = {
        showLegacy: ev.detail.showLegacy === true,
        primaryCount: Number(ev.detail.primaryCount) || lastModelsPrefs.primaryCount || 0,
        supportedCount: Number(ev.detail.supportedCount) || lastModelsPrefs.supportedCount || 0,
        legacyCount: Number(ev.detail.legacyCount) || lastModelsPrefs.legacyCount || 0,
      };
      if (chkLegacyModels) chkLegacyModels.checked = !!lastModelsPrefs.showLegacy;
      if (modelFilterBadge && lastModelsPrefs.supportedCount > 0) {
        modelFilterBadge.textContent = lastModelsPrefs.showLegacy
          ? (lastModelsPrefs.supportedCount + tt(' 个可用', ' avail'))
          : (lastModelsPrefs.primaryCount + tt(' 个主力', ' core'));
      }
    }
  });
})();


/* === TAKT Codex-style Model & Reasoning Effort Picker === */
(function () {
  'use strict';
  if (window.__TAKT_CODEX_PICKER_MOUNTED__) return;
  window.__TAKT_CODEX_PICKER_MOUNTED__ = true;

  var LOCALE_KEY = 'claudebridge.widget.locale';
  var ALT_LOCALE_KEY = 'claudebridge.locale';
  var CSS_ID = 'takt-codex-picker-css';
  var EFFORT_LEVEL_SET = { default: 1, low: 1, medium: 1, high: 1, xhigh: 1, max: 1 };

  function getLocale() {
    try {
      var v = localStorage.getItem(LOCALE_KEY) || localStorage.getItem(ALT_LOCALE_KEY) || '';
      if (v === 'en' || /^en([-_]|$)/i.test(v)) return 'en';
    } catch (_e) { /* ignore */ }
    return 'zh-CN';
  }
  function tt(zh, en) { return getLocale() === 'en' ? en : zh; }

  function ensureCss() {
    if (document.getElementById(CSS_ID)) return;
    var st = document.createElement('style');
    st.id = CSS_ID;
    st.textContent = [
      '.takt-cx-native-hidden{display:none!important}',
      '.takt-cx-group{display:inline-flex;align-items:center;gap:6px;flex:0 1 auto;min-width:0;max-width:100%}',
      '.takt-cx-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px;border-radius:10px;',
      '  border:1px solid rgba(15,23,42,.12);background:rgba(15,23,42,.04);color:#1e293b;font-size:12px;font-weight:550;line-height:1;',
      '  cursor:pointer;white-space:nowrap;min-width:0;max-width:100%;transition:background .14s,border-color .14s,box-shadow .14s,transform .08s}',
      '.takt-cx-btn:hover{background:rgba(15,23,42,.08);border-color:rgba(15,23,42,.2)}',
      '.takt-cx-btn[aria-expanded="true"]{background:rgba(59,130,246,.1);border-color:rgba(59,130,246,.38)}',
      '.takt-cx-btn:active{transform:translateY(1px)}',
      'html.dark .takt-cx-btn{border-color:rgba(255,255,255,.1);background:rgba(255,255,255,.05);color:#e6edf7}',
      'html.dark .takt-cx-btn:hover{background:rgba(255,255,255,.09);border-color:rgba(255,255,255,.18)}',
      'html.dark .takt-cx-btn[aria-expanded="true"]{background:rgba(91,157,255,.14);border-color:rgba(91,157,255,.45)}',
      '.takt-cx-model{max-width:176px}',
      '.takt-cx-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.takt-cx-spark{width:13px;height:13px;flex:0 0 auto;color:#2563eb}',
      'html.dark .takt-cx-spark{color:#7cb2ff}',
      '.takt-cx-chev{width:12px;height:12px;flex:0 0 auto;opacity:.6;transition:transform .14s ease}',
      '.takt-cx-btn[aria-expanded="true"] .takt-cx-chev{transform:rotate(180deg);opacity:.9}',
      '.takt-cx-bars{display:inline-flex;align-items:flex-end;gap:2px;height:12px;width:15px;flex:0 0 auto}',
      '.takt-cx-bars i{display:block;width:2.5px;border-radius:1.5px;background:rgba(100,116,139,.32);transition:background .15s}',
      'html.dark .takt-cx-bars i{background:rgba(148,163,184,.25)}',
      '.takt-cx-bars i:nth-child(1){height:4px}',
      '.takt-cx-bars i:nth-child(2){height:6.5px}',
      '.takt-cx-bars i:nth-child(3){height:9px}',
      '.takt-cx-bars i:nth-child(4){height:12px}',
      '.takt-cx-bars.tier-auto i.on{background:#64748b}',
      'html.dark .takt-cx-bars.tier-auto i.on{background:#8fa4c4}',
      '.takt-cx-bars.tier-low i.on{background:#38bdf8}',
      '.takt-cx-bars.tier-med i.on{background:#6366f1}',
      'html.dark .takt-cx-bars.tier-med i.on{background:#818cf8}',
      '.takt-cx-bars.tier-high i.on{background:#f59e0b}',
      '.takt-cx-bars.tier-max i.on{background:#f97316}',
      '@keyframes taktCxPopIn{from{opacity:0;transform:translateY(4px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}',
      '.takt-cx-pop{position:fixed;z-index:2147483645;width:min(312px,calc(100vw - 20px));border-radius:14px;',
      '  border:1px solid rgba(15,23,42,.12);background:rgba(255,255,255,.97);color:#0f172a;',
      '  box-shadow:0 18px 46px rgba(15,23,42,.18);backdrop-filter:blur(16px);padding:6px;animation:taktCxPopIn .12s ease-out}',
      'html.dark .takt-cx-pop{border-color:rgba(255,255,255,.12);background:rgba(20,23,31,.96);color:#edf2f7;',
      '  box-shadow:0 20px 52px rgba(0,0,0,.62)}',
      '.takt-cx-pop-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 6px;',
      '  font-size:11px;font-weight:650;letter-spacing:.02em;color:#64748b}',
      'html.dark .takt-cx-pop-hd{color:#8a96ab}',
      '.takt-cx-pop-count{padding:1px 6px;border-radius:999px;font-size:10px;background:rgba(100,116,139,.12);color:#475569}',
      'html.dark .takt-cx-pop-count{background:rgba(255,255,255,.07);color:#a7b4c9}',
      '.takt-cx-list{display:flex;flex-direction:column;gap:2px;max-height:min(340px,56vh);overflow-y:auto;scrollbar-width:thin}',
      '.takt-cx-item{appearance:none;width:100%;border:1px solid transparent;border-radius:10px;background:transparent;',
      '  color:inherit;padding:7px 9px;display:flex;align-items:center;gap:9px;cursor:pointer;text-align:left;transition:background .12s,border-color .12s}',
      '.takt-cx-item:hover{background:rgba(15,23,42,.05)}',
      'html.dark .takt-cx-item:hover{background:rgba(255,255,255,.06)}',
      '.takt-cx-item[aria-checked="true"]{background:rgba(37,99,235,.09);border-color:rgba(37,99,235,.22)}',
      'html.dark .takt-cx-item[aria-checked="true"]{background:rgba(91,157,255,.12);border-color:rgba(91,157,255,.26)}',
      '.takt-cx-item-ico{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:7px;background:rgba(100,116,139,.1)}',
      'html.dark .takt-cx-item-ico{background:rgba(255,255,255,.05)}',
      '.takt-cx-item-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}',
      '.takt-cx-item-title{font-size:12.5px;font-weight:600;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.takt-cx-item-desc{font-size:11px;line-height:1.3;color:#64748b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      'html.dark .takt-cx-item-desc{color:#8c98ad}',
      '.takt-cx-check{width:14px;height:14px;flex:0 0 auto;color:#2563eb;opacity:0}',
      'html.dark .takt-cx-check{color:#7cb2ff}',
      '.takt-cx-item[aria-checked="true"] .takt-cx-check{opacity:1}',
      '.takt-cx-pop-ft{margin-top:5px;padding:7px 8px 4px;border-top:1px solid rgba(15,23,42,.08);display:flex;flex-direction:column;gap:3px}',
      'html.dark .takt-cx-pop-ft{border-top-color:rgba(255,255,255,.08)}',
      '.takt-cx-ft-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;cursor:pointer;color:#475569}',
      'html.dark .takt-cx-ft-row{color:#b6c2d6}',
      '.takt-cx-ft-row input{margin:0;accent-color:#5b9dff;cursor:pointer}',
      '.takt-cx-ft-msg{font-size:10.5px;color:#64748b}',
      'html.dark .takt-cx-ft-msg{color:#8a96ab}',
      '@media (max-width:640px){.takt-cx-group{gap:4px}.takt-cx-btn{padding:0 8px;height:30px;font-size:11.5px}.takt-cx-model{max-width:132px}}',
    ].join('');
    (document.head || document.documentElement).appendChild(st);
  }

  function findFiberKey(el) {
    if (!el) return null;
    var keys;
    try { keys = Object.keys(el); } catch (_e) { return null; }
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) return k;
    }
    return null;
  }

  function readLiveProps(btn) {
    if (!btn || !btn.isConnected) return null;
    var fk = findFiberKey(btn);
    if (!fk) return null;
    var cur = btn[fk];
    for (var hop = 0; cur && hop < 14; hop++) {
      var p = cur.memoizedProps;
      if (p && typeof p.onSelectModel === 'function' && typeof p.onSelectEffort === 'function'
          && Array.isArray(p.modelOptions) && Array.isArray(p.effortOptions)) {
        return p;
      }
      cur = cur.return;
    }
    return null;
  }

  function normalizeEffort(val) {
    var s = String(val || 'default').toLowerCase().trim();
    if (EFFORT_LEVEL_SET[s]) return s;
    if (s === 'extrahigh' || s === 'extra-high' || s === 'extra_high') return 'xhigh';
    return 'medium';
  }

  function effortSpec(val) {
    var key = normalizeEffort(val);
    if (key === 'default') {
      return {
        lit: 2,
        tier: 'auto',
        pill: tt('默认', 'Default'),
        title: tt('默认 · Default', 'Default'),
        desc: tt('跟随模型与 Claude CLI 默认策略', 'Follow model & CLI default'),
      };
    }
    if (key === 'low') {
      return {
        lit: 1,
        tier: 'low',
        pill: tt('低', 'Low'),
        title: tt('低 · Low', 'Low'),
        desc: tt('极速直答 · 省额度与延迟最低', 'Fast direct replies · lowest quota use'),
      };
    }
    if (key === 'high') {
      return {
        lit: 3,
        tier: 'high',
        pill: tt('高', 'High'),
        title: tt('高 · High', 'High'),
        desc: tt('复杂排障与多文件设计深度思考', 'Deep reasoning for debugging & architecture'),
      };
    }
    if (key === 'xhigh') {
      return {
        lit: 4,
        tier: 'max',
        pill: tt('极高', 'XHigh'),
        title: tt('极高 · XHigh', 'XHigh'),
        desc: tt('疑难系统级长链路多步推演', 'Extra-high multi-step analysis'),
      };
    }
    if (key === 'max') {
      return {
        lit: 4,
        tier: 'max',
        pill: tt('极限', 'Max'),
        title: tt('极限 · Max', 'Max'),
        desc: tt('最高推理预算 · 适合最复杂难题', 'Maximum reasoning budget · slowest'),
      };
    }
    return {
      lit: 2,
      tier: 'med',
      pill: tt('中', 'Medium'),
      title: tt('中 · Medium', 'Medium'),
      desc: tt('日常编码与对话均衡档', 'Balanced for daily coding & chat'),
    };
  }

  function makeBarsHtml(val) {
    var spec = effortSpec(val);
    var html = '<span class="takt-cx-bars tier-' + spec.tier + '" aria-hidden="true">';
    for (var i = 1; i <= 4; i++) {
      html += '<i' + (i <= spec.lit ? ' class="on"' : '') + '></i>';
    }
    return html + '</span>';
  }

  function modelDesc(opt) {
    if (!opt || typeof opt !== 'object') return '';
    if (opt.isCustom === true) return tt('自定义接入模型', 'Custom model') + (opt.value ? (' · ' + opt.value) : '');
    var raw = String((opt.label || '') + ' ' + (opt.value || ''));
    if (/opus/i.test(raw)) return tt('旗舰深度推理与架构设计', 'Flagship reasoning & architecture');
    if (/sonnet/i.test(raw)) return tt('日常开发主力 · 速度与质量均衡', 'Daily coding workhorse · balanced');
    if (/fable/i.test(raw)) return tt('长文理解与创意写作', 'Long-context & writing');
    if (/haiku/i.test(raw)) return tt('极速轻量响应 · 低额度消耗', 'Ultra-fast lightweight replies');
    return opt.value && opt.label && opt.value !== opt.label ? String(opt.value) : '';
  }

  function sparkSvg() {
    return '<svg class="takt-cx-spark" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
      + '<path d="M8 1.4l1.55 4.05L13.6 7 9.55 8.55 8 12.6 6.45 8.55 2.4 7l4.05-1.55L8 1.4z" fill="currentColor" opacity="0.92"/>'
      + '<circle cx="12.8" cy="12.4" r="1.15" fill="currentColor" opacity="0.55"/>'
      + '</svg>';
  }
  function chevSvg() {
    return '<svg class="takt-cx-chev" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
      + '<path d="M4.2 6.2L8 10l3.8-3.8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
      + '</svg>';
  }
  function checkSvg() {
    return '<svg class="takt-cx-check" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
      + '<path d="M3.2 8.4l3.1 3.1 6.5-6.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>'
      + '</svg>';
  }

  var activePop = null;

  function closePopover() {
    if (!activePop) return;
    if (activePop.triggerBtn) activePop.triggerBtn.setAttribute('aria-expanded', 'false');
    if (activePop.el && activePop.el.parentNode) activePop.el.parentNode.removeChild(activePop.el);
    activePop = null;
  }

  function positionPopover(pop, trigger) {
    if (!pop || !trigger || !trigger.isConnected) return;
    var r = trigger.getBoundingClientRect();
    var vw = window.innerWidth || 800;
    var vh = window.innerHeight || 600;
    var pw = pop.offsetWidth || 290;
    var ph = pop.offsetHeight || 220;
    var left = Math.max(10, Math.min(vw - pw - 10, r.left));
    if (left + pw > vw - 10) left = Math.max(10, vw - pw - 10);
    var spaceAbove = r.top - 12;
    var top;
    if (spaceAbove >= ph || spaceAbove >= vh - r.bottom) {
      top = Math.max(10, r.top - ph - 8);
    } else {
      top = Math.min(vh - ph - 10, r.bottom + 8);
    }
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function getPrefsCached() {
    if (window.__TAKT_MODELS_PREFS__) return Promise.resolve(window.__TAKT_MODELS_PREFS__);
    return fetch('/__takt/claude-models-prefs', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return null; }); })
      .then(function (j) {
        if (j && j.ok) {
          window.__TAKT_MODELS_PREFS__ = j;
          try { window.dispatchEvent(new CustomEvent('takt:models-prefs', { detail: j })); } catch (_e) { /* */ }
        }
        return j;
      })
      .catch(function () { return null; });
  }

  function openModelPopover(nativeBtn, triggerBtn) {
    if (activePop && activePop.kind === 'model' && activePop.triggerBtn === triggerBtn) {
      closePopover();
      return;
    }
    closePopover();
    var p = readLiveProps(nativeBtn);
    if (!p) return;

    ensureCss();
    var pop = document.createElement('div');
    pop.className = 'takt-cx-pop';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', tt('选择模型', 'Select model'));

    var opts = Array.isArray(p.modelOptions) ? p.modelOptions : [];
    var hd = document.createElement('div');
    hd.className = 'takt-cx-pop-hd';
    hd.innerHTML = '<span>' + tt('选择模型', 'Select model') + '</span>'
      + '<span class="takt-cx-pop-count">' + opts.length + tt(' 项', ' avail') + '</span>';
    pop.appendChild(hd);

    var list = document.createElement('div');
    list.className = 'takt-cx-list';
    if (opts.length === 0 && p.modelsLoading) {
      var loading = document.createElement('div');
      loading.className = 'takt-cx-item-desc';
      loading.style.padding = '8px 10px';
      loading.textContent = tt('正在加载可用模型…', 'Loading models…');
      list.appendChild(loading);
    } else {
      for (var i = 0; i < opts.length; i++) {
        (function (opt) {
          var selected = opt.value === p.model;
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'takt-cx-item';
          btn.setAttribute('role', 'menuitemradio');
          btn.setAttribute('aria-checked', selected ? 'true' : 'false');
          var title = document.createElement('span');
          title.className = 'takt-cx-item-title';
          title.textContent = opt.label || opt.value || '';
          var descTxt = modelDesc(opt);
          var body = document.createElement('span');
          body.className = 'takt-cx-item-body';
          body.appendChild(title);
          if (descTxt) {
            var desc = document.createElement('span');
            desc.className = 'takt-cx-item-desc';
            desc.textContent = descTxt;
            body.appendChild(desc);
          }
          var ico = document.createElement('span');
          ico.className = 'takt-cx-item-ico';
          ico.innerHTML = sparkSvg();
          var chk = document.createElement('span');
          chk.innerHTML = checkSvg();
          btn.appendChild(ico);
          btn.appendChild(body);
          btn.appendChild(chk.firstChild);
          btn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            var live = readLiveProps(nativeBtn);
            closePopover();
            if (live && typeof live.onSelectModel === 'function') {
              live.onSelectModel(opt.value);
              scheduleAfterReactUpdate();
            }
          });
          list.appendChild(btn);
        })(opts[i]);
      }
    }
    pop.appendChild(list);

    var ft = document.createElement('div');
    ft.className = 'takt-cx-pop-ft';
    var ftRow = document.createElement('label');
    ftRow.className = 'takt-cx-ft-row';
    var ftSpan = document.createElement('span');
    ftSpan.textContent = tt('显示旧版可用模型', 'Show legacy models');
    var chk = document.createElement('input');
    chk.type = 'checkbox';
    var curPrefs = window.__TAKT_MODELS_PREFS__;
    chk.checked = !!(curPrefs && curPrefs.showLegacy);
    var ftMsg = document.createElement('div');
    ftMsg.className = 'takt-cx-ft-msg';
    ftMsg.hidden = true;
    ftRow.appendChild(ftSpan);
    ftRow.appendChild(chk);
    ft.appendChild(ftRow);
    ft.appendChild(ftMsg);
    pop.appendChild(ft);

    chk.addEventListener('change', function () {
      var want = !!chk.checked;
      chk.disabled = true;
      ftMsg.hidden = false;
      ftMsg.textContent = tt('保存并刷新模型列表…', 'Saving & reloading models…');
      fetch('/__takt/claude-models-prefs', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ showLegacy: want }),
      })
        .then(function (r) { return r.json().catch(function () { return null; }); })
        .then(function (j) {
          if (j && j.ok) {
            window.__TAKT_MODELS_PREFS__ = j;
            try { window.dispatchEvent(new CustomEvent('takt:models-prefs', { detail: j })); } catch (_e) { /* */ }
            setTimeout(function () { window.location.reload(); }, 300);
          } else {
            chk.checked = !want;
            chk.disabled = false;
            ftMsg.textContent = tt('保存失败，请重试', 'Save failed, retry');
          }
        })
        .catch(function () {
          chk.checked = !want;
          chk.disabled = false;
          ftMsg.textContent = tt('保存失败，请重试', 'Save failed, retry');
        });
    });
    if (!curPrefs) {
      getPrefsCached().then(function (j) {
        if (j && typeof j.showLegacy === 'boolean' && pop.isConnected) chk.checked = !!j.showLegacy;
      });
    }

    document.body.appendChild(pop);
    triggerBtn.setAttribute('aria-expanded', 'true');
    activePop = { el: pop, kind: 'model', triggerBtn: triggerBtn, nativeBtn: nativeBtn };
    positionPopover(pop, triggerBtn);
  }

  function openEffortPopover(nativeBtn, triggerBtn) {
    if (activePop && activePop.kind === 'effort' && activePop.triggerBtn === triggerBtn) {
      closePopover();
      return;
    }
    closePopover();
    var p = readLiveProps(nativeBtn);
    if (!p) return;

    ensureCss();
    var pop = document.createElement('div');
    pop.className = 'takt-cx-pop';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', tt('思考强度', 'Reasoning effort'));

    var hd = document.createElement('div');
    hd.className = 'takt-cx-pop-hd';
    hd.innerHTML = '<span>' + tt('思考强度', 'Reasoning effort') + '</span>';
    pop.appendChild(hd);

    var opts = [{ value: 'default', description: '' }].concat(Array.isArray(p.effortOptions) ? p.effortOptions : []);
    var list = document.createElement('div');
    list.className = 'takt-cx-list';
    for (var i = 0; i < opts.length; i++) {
      (function (opt) {
        var val = opt && opt.value ? opt.value : 'default';
        var selected = val === p.effort;
        var spec = effortSpec(val);
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'takt-cx-item';
        btn.setAttribute('role', 'menuitemradio');
        btn.setAttribute('aria-checked', selected ? 'true' : 'false');

        var ico = document.createElement('span');
        ico.className = 'takt-cx-item-ico';
        ico.innerHTML = makeBarsHtml(val);

        var body = document.createElement('span');
        body.className = 'takt-cx-item-body';
        var title = document.createElement('span');
        title.className = 'takt-cx-item-title';
        title.textContent = spec.title;
        var desc = document.createElement('span');
        desc.className = 'takt-cx-item-desc';
        desc.textContent = (opt && opt.description) ? String(opt.description) : spec.desc;
        body.appendChild(title);
        body.appendChild(desc);

        var chk = document.createElement('span');
        chk.innerHTML = checkSvg();
        btn.appendChild(ico);
        btn.appendChild(body);
        btn.appendChild(chk.firstChild);
        btn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          var live = readLiveProps(nativeBtn);
          closePopover();
          if (live && typeof live.onSelectEffort === 'function') {
            live.onSelectEffort(val);
            scheduleAfterReactUpdate();
          }
        });
        list.appendChild(btn);
      })(opts[i]);
    }
    pop.appendChild(list);

    document.body.appendChild(pop);
    triggerBtn.setAttribute('aria-expanded', 'true');
    activePop = { el: pop, kind: 'effort', triggerBtn: triggerBtn, nativeBtn: nativeBtn };
    positionPopover(pop, triggerBtn);
  }

  function syncGroup(nativeBtn, group) {
    var p = readLiveProps(nativeBtn);
    if (!p) {
      nativeBtn.classList.remove('takt-cx-native-hidden');
      nativeBtn.removeAttribute('data-takt-native-picker');
      if (group && group.parentNode) group.parentNode.removeChild(group);
      if (activePop && activePop.nativeBtn === nativeBtn) closePopover();
      return false;
    }
    var hasModels = (Array.isArray(p.modelOptions) && p.modelOptions.length > 0) || !!p.modelsLoading;
    var hasEffort = Array.isArray(p.effortOptions) && p.effortOptions.length > 0;
    if (!hasModels && !hasEffort) {
      group.style.display = 'none';
      return true;
    }
    group.style.display = '';
    var modelBtn = group.querySelector('.takt-cx-model');
    var effortBtn = group.querySelector('.takt-cx-effort');

    if (modelBtn) {
      modelBtn.style.display = hasModels ? '' : 'none';
      if (hasModels) {
        var found = null;
        for (var i = 0; i < p.modelOptions.length; i++) {
          if (p.modelOptions[i] && p.modelOptions[i].value === p.model) {
            found = p.modelOptions[i];
            break;
          }
        }
        var modelLabel = (found && found.label) || p.model || (p.modelsLoading ? tt('加载模型中…', 'Loading…') : tt('模型', 'Model'));
        modelBtn.innerHTML = sparkSvg()
          + '<span class="takt-cx-label"></span>'
          + chevSvg();
        modelBtn.querySelector('.takt-cx-label').textContent = modelLabel;
        modelBtn.title = tt('切换 Claude 模型：', 'Select model: ') + modelLabel;
      }
    }

    if (effortBtn) {
      effortBtn.style.display = hasEffort ? '' : 'none';
      if (hasEffort) {
        var spec = effortSpec(p.effort);
        effortBtn.innerHTML = makeBarsHtml(p.effort)
          + '<span class="takt-cx-label"></span>'
          + chevSvg();
        effortBtn.querySelector('.takt-cx-label').textContent = spec.pill;
        effortBtn.title = tt('思考强度：', 'Reasoning effort: ') + spec.title;
      }
    }
    return true;
  }

  function mountForNative(nativeBtn) {
    if (!nativeBtn || !nativeBtn.parentNode) return;
    var prev = nativeBtn.previousElementSibling;
    if (prev && prev.getAttribute('data-takt-codex-picker') === '1') {
      syncGroup(nativeBtn, prev);
      return;
    }
    ensureCss();
    nativeBtn.setAttribute('data-takt-native-picker', '1');
    nativeBtn.classList.add('takt-cx-native-hidden');

    var group = document.createElement('div');
    group.className = 'takt-cx-group';
    group.setAttribute('data-takt-codex-picker', '1');

    var modelBtn = document.createElement('button');
    modelBtn.type = 'button';
    modelBtn.className = 'takt-cx-btn takt-cx-model';
    modelBtn.setAttribute('aria-haspopup', 'menu');
    modelBtn.setAttribute('aria-expanded', 'false');
    modelBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      openModelPopover(nativeBtn, modelBtn);
    });

    var effortBtn = document.createElement('button');
    effortBtn.type = 'button';
    effortBtn.className = 'takt-cx-btn takt-cx-effort';
    effortBtn.setAttribute('aria-haspopup', 'menu');
    effortBtn.setAttribute('aria-expanded', 'false');
    effortBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      openEffortPopover(nativeBtn, effortBtn);
    });

    group.appendChild(modelBtn);
    group.appendChild(effortBtn);
    nativeBtn.parentNode.insertBefore(group, nativeBtn);
    syncGroup(nativeBtn, group);

    if (!nativeBtn.__taktCxObserved && typeof MutationObserver === 'function') {
      nativeBtn.__taktCxObserved = true;
      var obs = new MutationObserver(function () { syncGroup(nativeBtn, group); });
      obs.observe(nativeBtn, { childList: true, characterData: true, subtree: true, attributes: true });
    }
  }

  function scanAndSync() {
    var mounted = document.querySelectorAll('[data-takt-codex-picker="1"]');
    for (var m = 0; m < mounted.length; m++) {
      var g = mounted[m];
      var next = g.nextElementSibling;
      if (!next || next.getAttribute('data-takt-native-picker') !== '1') {
        if (g.parentNode) g.parentNode.removeChild(g);
      } else {
        syncGroup(next, g);
      }
    }
    var footerBtns = document.querySelectorAll('[data-slot="prompt-input-footer"] button[aria-haspopup="menu"]');
    var cands = footerBtns.length ? footerBtns : document.querySelectorAll('button[aria-haspopup="menu"]');
    for (var i = 0; i < cands.length; i++) {
      var b = cands[i];
      if (!b || b.getAttribute('data-takt-codex-picker')) continue;
      if (b.closest && b.closest('[data-takt-codex-picker="1"]')) continue;
      if (readLiveProps(b)) mountForNative(b);
    }
  }

  var rafPending = false;
  function scheduleScan() {
    if (rafPending) return;
    rafPending = true;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    raf(function () {
      rafPending = false;
      scanAndSync();
    });
  }

  function scheduleAfterReactUpdate() {
    scheduleScan();
    setTimeout(scheduleScan, 80);
  }

  document.addEventListener('pointerdown', function (ev) {
    if (!activePop) return;
    var t = ev.target;
    if (activePop.el && activePop.el.contains(t)) return;
    if (t && t.closest && t.closest('[data-takt-codex-picker="1"]')) return;
    closePopover();
  }, true);

  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && activePop) closePopover();
  });

  window.addEventListener('resize', function () {
    if (activePop) positionPopover(activePop.el, activePop.triggerBtn);
  });

  window.addEventListener('takt:widget-locale', function () {
    closePopover();
    scheduleScan();
  });

  if (typeof MutationObserver === 'function' && document.documentElement) {
    var rootObs = new MutationObserver(scheduleScan);
    rootObs.observe(document.documentElement, { childList: true, subtree: true });
  }
  scanAndSync();
})();
