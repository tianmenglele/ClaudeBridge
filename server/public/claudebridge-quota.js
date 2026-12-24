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
  function accountPillLabel(usage) {
    var acc = (usage && usage.account) || {};
    var sub = acc.subscription || acc.tier;
    if (sub) return String(sub);
    if (usage && usage.source === 'local-fallback') return tt('探测超时', 'Probe timeout');
    return (acc.loggedIn || acc.tokenValid) ? tt('已登录', 'Signed in') : tt('未登录', 'Signed out');
  }
  function staleSyncHm(iso) {
    var t = Date.parse(String(iso || ''));
    if (!isFinite(t)) return '';
    var d = new Date(t);
    var hh = String(d.getHours());
    var mm = String(d.getMinutes());
    if (hh.length < 2) hh = '0' + hh;
    if (mm.length < 2) mm = '0' + mm;
    return hh + ':' + mm;
  }
  function staleCacheLabel(usage) {
    if (!usage || usage.windowsStale !== true) return '';
    var hm = staleSyncHm(usage.windowsFetchedAt);
    if (!hm) return tt('限流缓存 · 上次同步时间未知', 'Rate-limited cache · sync time unknown');
    return tt('限流缓存 · 上次同步 ' + hm, 'Rate-limited cache · Synced ' + hm);
  }

  function $(sel, root) { return (root || document).querySelector(sel); }

  function isNonLoopbackHost() {
    var h = String(location.hostname || '').toLowerCase();
    if (!h) return false;
    if (h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]') return false;
    return true;
  }

  /** remPct from used%: clamp + round. */
  function remPctFromUsed(usedPct) {
    if (usedPct == null || usedPct === '' || typeof usedPct === 'boolean') return NaN;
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
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483646;top:8px;left:max(220px, calc(50% - 168px));transform:translateX(-50%);pointer-events:none;max-width:none;touch-action:none;user-select:none;-webkit-user-select:none;';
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
        hideCreditsOnly: st.hideCreditsOnly === true,
        primaryCount: Number(st.primaryCount) || 0,
        supportedCount: Number(st.supportedCount) || 0,
        legacyCount: Number(st.legacyCount) || 0,
        hiddenCreditsCount: Number(st.hiddenCreditsCount) || 0,
        hiddenCreditsModels: Array.isArray(st.hiddenCreditsModels) ? st.hiddenCreditsModels.slice() : [],
        modelEfforts: (st.modelEfforts && typeof st.modelEfforts === 'object')
          ? st.modelEfforts
          : ((lastModelsPrefs && lastModelsPrefs.modelEfforts) || {}),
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
      // 无拖拽记录时相对视口中线左移，避开 CloudCLI 顶栏右侧「聊天」「>_」。已保存坐标仍走上方像素分支。
      host.style.left = 'max(220px, calc(50% - 168px))';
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
    window.__TAKT_CLAUDE_USAGE__ = lastUsage;
    var acc = lastUsage.account || {};
    var w = lastUsage.windows || {};
    var sub = accountPillLabel(lastUsage);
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
    var staleTip = staleCacheLabel(lastUsage);
    if (staleTip) note = note ? (note + ' · ' + staleTip) : staleTip;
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
        window.__TAKT_CLAUDE_USAGE__ = j;
        if (j) render(j);
        try { window.dispatchEvent(new CustomEvent('takt:claude-usage', { detail: j })); } catch (_eCu) { /* ignore */ }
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
        hideCreditsOnly: ev.detail.hideCreditsOnly === true,
        primaryCount: Number(ev.detail.primaryCount) || lastModelsPrefs.primaryCount || 0,
        supportedCount: Number(ev.detail.supportedCount) || lastModelsPrefs.supportedCount || 0,
        legacyCount: Number(ev.detail.legacyCount) || lastModelsPrefs.legacyCount || 0,
        hiddenCreditsCount: Number(ev.detail.hiddenCreditsCount) || lastModelsPrefs.hiddenCreditsCount || 0,
        hiddenCreditsModels: Array.isArray(ev.detail.hiddenCreditsModels)
          ? ev.detail.hiddenCreditsModels.slice()
          : (lastModelsPrefs.hiddenCreditsModels || []),
        modelEfforts: (ev.detail.modelEfforts && typeof ev.detail.modelEfforts === 'object')
          ? ev.detail.modelEfforts
          : (lastModelsPrefs.modelEfforts || {}),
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


/* === TAKT Codex-style Unified Model & Reasoning Effort Slider Picker === */
(function () {
  'use strict';
  if (window.__TAKT_CODEX_PICKER_MOUNTED__) return;
  window.__TAKT_CODEX_PICKER_MOUNTED__ = true;

  var LOCALE_KEY = 'claudebridge.widget.locale';
  var ALT_LOCALE_KEY = 'claudebridge.locale';
  var MODEL_EFFORT_MAP_KEY = 'claudebridge.modelEffortMap';
  var CSS_ID = 'takt-codex-picker-css';
  var CREDITS_ONLY_MODEL_RE = /(^|[-_\s])(fable|mythos)($|[-_\s0-9.])/i;
  var EFFORT_LEVEL_SET = { default: 1, none: 1, low: 1, medium: 1, high: 1, xhigh: 1, max: 1, ultracode: 1, ultra: 1 };
  var EFFORT_RANK = { default: 0, none: 0.5, low: 1, medium: 2, high: 3, xhigh: 4, max: 5, ultracode: 6, ultra: 6 };

  function getLocale() {
    try {
      var v = localStorage.getItem(LOCALE_KEY) || localStorage.getItem(ALT_LOCALE_KEY) || '';
      if (v === 'en' || /^en([-_]|$)/i.test(v)) return 'en';
    } catch (_e) { /* ignore */ }
    return 'zh-CN';
  }
  function tt(zh, en) { return getLocale() === 'en' ? en : zh; }

  function loadModelEffortMap() {
    try {
      var raw = localStorage.getItem(MODEL_EFFORT_MAP_KEY);
      if (!raw) return {};
      var obj = JSON.parse(raw);
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch (_e) {
      return {};
    }
  }

  function saveModelEffort(modelVal, effortVal) {
    var m = String(modelVal || '').trim();
    if (!m) return;
    var map = loadModelEffortMap();
    var norm = normalizeEffort(effortVal);
    if (!norm || norm === 'default') delete map[m];
    else map[m] = String(effortVal).trim();
    try {
      localStorage.setItem(MODEL_EFFORT_MAP_KEY, JSON.stringify(map));
    } catch (_e) { /* ignore */ }
  }

  function isExtraUsageBlocked() {
    return false; // 用户要求：除旧版外，当前账号可用模型全部显示，不再按 Extra Usage 隐藏
    var u = window.__TAKT_CLAUDE_USAGE__;
    if (u && u.ok !== false && u.windows && u.windows.extraUsage) {
      var acc = u.account;
      var ex = u.windows.extraUsage;
      if (acc && acc.authType === 'api_key') return false;
      if (ex.isEnabled === true) return false;
      if (ex.isEnabled === false && (!acc || !acc.authType || acc.authType === 'oauth')) {
        return true;
      }
    }
    var prefs = window.__TAKT_MODELS_PREFS__;
    if (prefs && prefs.hideCreditsOnly === true) return true;
    return false;
  }

  function isCreditsOnlyModelOpt(opt) {
    if (!opt || typeof opt !== 'object') return false;
    if (opt.isCustom === true) return false;
    var raw = String((opt.value || '') + ' ' + (opt.label || ''));
    if (CREDITS_ONLY_MODEL_RE.test(raw)) return true;
    var prefs = window.__TAKT_MODELS_PREFS__;
    if (prefs && Array.isArray(prefs.hiddenCreditsModels)) {
      var vLow = String(opt.value || '').toLowerCase().trim();
      var lLow = String(opt.label || '').toLowerCase().trim();
      for (var i = 0; i < prefs.hiddenCreditsModels.length; i++) {
        var hm = String(prefs.hiddenCreditsModels[i] || '').toLowerCase().trim();
        if (!hm) continue;
        if ((vLow && vLow === hm) || (lLow && lLow === hm)) return true;
      }
    }
    return false;
  }

  function isBlockedModelValue(modelVal, modelOptions) {
    if (!isExtraUsageBlocked()) return false;
    var mv = String(modelVal || '').trim();
    if (!mv) return false;
    var opts = Array.isArray(modelOptions) ? modelOptions : [];
    var matchedLabel = '';
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      if (!o || typeof o !== 'object') continue;
      if (o.value === mv) {
        if (o.isCustom === true) return false;
        matchedLabel = o.label || '';
        break;
      }
    }
    return isCreditsOnlyModelOpt({ value: mv, label: matchedLabel });
  }

  function partitionModelOptions(p) {
    var opts = Array.isArray(p && p.modelOptions) ? p.modelOptions : [];
    if (!isExtraUsageBlocked()) return { visible: opts, hiddenCredits: [] };
    var visible = [];
    var hiddenCredits = [];
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      if (!o || typeof o !== 'object') continue;
      if (isCreditsOnlyModelOpt(o)) hiddenCredits.push(o);
      else visible.push(o);
    }
    if (visible.length === 0 && opts.length > 0) {
      return { visible: opts, hiddenCredits: [] };
    }
    return { visible: visible, hiddenCredits: hiddenCredits };
  }

  function pickFallbackUsableModel(visibleOpts) {
    var opts = Array.isArray(visibleOpts) ? visibleOpts : [];
    if (!opts.length) return null;
    var preferred = ['claude-opus-5-5', 'opus', 'claude-sonnet-5-5', 'sonnet'];
    for (var p = 0; p < preferred.length; p++) {
      for (var i = 0; i < opts.length; i++) {
        if (opts[i] && opts[i].value === preferred[p]) return opts[i];
      }
    }
    return opts[0];
  }

  function maybeAutoRecoverBlockedModel(nativeBtn, p) {
    if (!nativeBtn || !p || typeof p.onSelectModel !== 'function') return;
    if (!isBlockedModelValue(p.model, p.modelOptions)) return;
    if (activePop && activePop.nativeBtn === nativeBtn && activePop.isSwitching && activePop.isSwitching()) return;
    var curVal = String(p.model || '').trim();
    if (!curVal || nativeBtn.__taktAutoRecoveredModel === curVal) return;
    var part = partitionModelOptions(p);
    var fallback = pickFallbackUsableModel(part.visible);
    if (!fallback || !fallback.value || fallback.value === curVal || isBlockedModelValue(fallback.value, part.visible)) {
      return;
    }
    nativeBtn.__taktAutoRecoveredModel = curVal;
    Promise.resolve(p.onSelectModel(fallback.value))
      .then(scheduleAfterReactUpdate)
      .catch(function () { /* ignore */ });
  }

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
      '.takt-cx-btn>*{pointer-events:none}',
      '.takt-cx-btn:hover{background:rgba(15,23,42,.08);border-color:rgba(15,23,42,.2)}',
      '.takt-cx-btn[aria-expanded="true"]{background:rgba(59,130,246,.1);border-color:rgba(59,130,246,.38)}',
      '.takt-cx-btn.is-blocked{border-color:rgba(245,158,11,.5);background:rgba(245,158,11,.1)}',
      '.takt-cx-btn:active{transform:translateY(1px)}',
      'html.dark .takt-cx-btn{border-color:rgba(255,255,255,.1);background:rgba(255,255,255,.05);color:#e6edf7}',
      'html.dark .takt-cx-btn:hover{background:rgba(255,255,255,.09);border-color:rgba(255,255,255,.18)}',
      'html.dark .takt-cx-btn[aria-expanded="true"]{background:rgba(91,157,255,.14);border-color:rgba(91,157,255,.45)}',
      'html.dark .takt-cx-btn.is-blocked{border-color:rgba(251,191,36,.48);background:rgba(245,158,11,.12)}',
      '.takt-cx-model{max-width:248px}',
      '.takt-cx-model-dot{width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:#94a3b8;box-shadow:0 0 0 1px rgba(255,255,255,.14)}',
      '.takt-cx-model-dot[data-family="opus"]{background:#f46b78;box-shadow:0 0 8px rgba(244,107,120,.45)}',
      '.takt-cx-model-dot[data-family="sonnet"]{background:#818cf8;box-shadow:0 0 8px rgba(129,140,248,.45)}',
      '.takt-cx-model-dot[data-family="fable"]{background:#38bdf8;box-shadow:0 0 8px rgba(56,189,248,.45)}',
      '.takt-cx-model-dot[data-family="haiku"]{background:#34d399;box-shadow:0 0 8px rgba(52,211,153,.45)}',
      '.takt-cx-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.takt-cx-effort-pill{display:inline-flex;align-items:center;flex:0 0 auto;padding:2px 6px;border-radius:999px;font-size:10.5px;font-weight:650;line-height:1.2;',
      '  background:rgba(100,116,139,.14);color:#475569;border:1px solid rgba(100,116,139,.2)}',
      '.takt-cx-effort-pill[hidden]{display:none!important}',
      'html.dark .takt-cx-effort-pill{background:rgba(148,163,184,.14);color:#b7c2d6;border-color:rgba(148,163,184,.2)}',
      '.takt-cx-effort-pill.tier-low{color:#0284c7;background:rgba(56,189,248,.14);border-color:rgba(56,189,248,.3)}',
      'html.dark .takt-cx-effort-pill.tier-low{color:#7dd3fc;background:rgba(56,189,248,.14);border-color:rgba(56,189,248,.3)}',
      '.takt-cx-effort-pill.tier-med{color:#4f46e5;background:rgba(99,102,241,.14);border-color:rgba(99,102,241,.3)}',
      'html.dark .takt-cx-effort-pill.tier-med{color:#a5b4fc;background:rgba(129,140,248,.16);border-color:rgba(129,140,248,.32)}',
      '.takt-cx-effort-pill.tier-high{color:#b45309;background:rgba(245,158,11,.15);border-color:rgba(245,158,11,.34)}',
      'html.dark .takt-cx-effort-pill.tier-high{color:#fcd34d;background:rgba(245,158,11,.16);border-color:rgba(245,158,11,.34)}',
      '.takt-cx-effort-pill.tier-xhigh{color:#be123c;background:rgba(244,63,94,.15);border-color:rgba(244,63,94,.36)}',
      'html.dark .takt-cx-effort-pill.tier-xhigh{color:#fda4af;background:rgba(244,63,94,.2);border-color:rgba(251,113,133,.38)}',
      '.takt-cx-effort-pill.tier-max{color:#b91c1c;background:rgba(239,68,68,.16);border-color:rgba(239,68,68,.38)}',
      'html.dark .takt-cx-effort-pill.tier-max{color:#ff8fa3;background:rgba(244,63,94,.24);border-color:rgba(255,107,138,.45)}',
      '.takt-cx-effort-pill.tier-ultra{color:#a21caf;background:rgba(217,70,239,.16);border-color:rgba(217,70,239,.4)}',
      'html.dark .takt-cx-effort-pill.tier-ultra{color:#f5a3ff;background:linear-gradient(90deg,rgba(162,28,175,.34),rgba(244,63,94,.34));border-color:rgba(240,171,252,.45)}',
      '.takt-cx-effort-pill.tier-blocked{color:#b45309;background:rgba(245,158,11,.16);border-color:rgba(245,158,11,.38)}',
      'html.dark .takt-cx-effort-pill.tier-blocked{color:#fcd34d;background:rgba(245,158,11,.18);border-color:rgba(251,191,36,.4)}',
      '.takt-cx-chev-wrap{display:inline-flex;align-items:center;flex:0 0 auto}',
      '.takt-cx-chev{width:12px;height:12px;flex:0 0 auto;opacity:.6;transition:transform .14s ease}',
      '.takt-cx-btn[aria-expanded="true"] .takt-cx-chev{transform:rotate(180deg);opacity:.9}',
      '@keyframes taktCxPopIn{from{opacity:0;transform:translateY(4px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}',
      '.takt-cx-pop{position:fixed;z-index:2147483645;width:min(316px,calc(100vw - 20px));border-radius:16px;',
      '  border:1px solid rgba(15,23,42,.12);background:rgba(255,255,255,.98);color:#0f172a;',
      '  box-shadow:0 18px 46px rgba(15,23,42,.18);backdrop-filter:blur(16px);padding:7px;animation:taktCxPopIn .12s ease-out;user-select:none;-webkit-user-select:none}',
      'html.dark .takt-cx-pop{border-color:rgba(255,255,255,.12);background:rgba(18,20,27,.97);color:#edf2f7;',
      '  box-shadow:0 22px 56px rgba(0,0,0,.68)}',
      '.takt-cx-pop-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px 6px;',
      '  font-size:11px;font-weight:650;letter-spacing:.02em;color:#64748b}',
      'html.dark .takt-cx-pop-hd{color:#8a96ab}',
      '.takt-cx-pop-count{padding:1px 7px;border-radius:999px;font-size:10px;background:rgba(100,116,139,.12);color:#475569}',
      'html.dark .takt-cx-pop-count{background:rgba(255,255,255,.07);color:#a7b4c9}',
      '.takt-cx-list{display:flex;flex-direction:column;gap:2px;max-height:min(240px,40vh);overflow-y:auto;scrollbar-width:thin;scrollbar-color:rgba(148,163,184,.35) transparent}',
      '.takt-cx-list::-webkit-scrollbar{width:5px}',
      '.takt-cx-list::-webkit-scrollbar-track{background:transparent}',
      '.takt-cx-list::-webkit-scrollbar-thumb{border-radius:999px;background:rgba(100,116,139,.3)}',
      'html.dark .takt-cx-list::-webkit-scrollbar-thumb{background:rgba(148,163,184,.28)}',
      'html.dark .takt-cx-list::-webkit-scrollbar-thumb:hover{background:rgba(148,163,184,.45)}',
      '.takt-cx-item{appearance:none;width:100%;border:1px solid transparent;border-radius:10px;background:transparent;',
      '  color:inherit;padding:7px 9px;display:flex;align-items:center;gap:9px;cursor:pointer;text-align:left;transition:background .12s,border-color .12s}',
      '.takt-cx-item:hover{background:rgba(15,23,42,.05)}',
      'html.dark .takt-cx-item:hover{background:rgba(255,255,255,.06)}',
      '.takt-cx-item[aria-checked="true"]{background:rgba(37,99,235,.08);border-color:rgba(37,99,235,.22)}',
      'html.dark .takt-cx-item[aria-checked="true"]{background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.14)}',
      '.takt-cx-item-dot-wrap{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px}',
      '.takt-cx-item-dot{width:8px;height:8px;border-radius:50%;background:#94a3b8}',
      '.takt-cx-item-dot[data-family="opus"]{background:#f46b78;box-shadow:0 0 10px rgba(244,107,120,.55)}',
      '.takt-cx-item-dot[data-family="sonnet"]{background:#818cf8;box-shadow:0 0 10px rgba(129,140,248,.55)}',
      '.takt-cx-item-dot[data-family="fable"]{background:#38bdf8;box-shadow:0 0 10px rgba(56,189,248,.55)}',
      '.takt-cx-item-dot[data-family="haiku"]{background:#34d399;box-shadow:0 0 10px rgba(52,211,153,.55)}',
      '.takt-cx-item-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px}',
      '.takt-cx-item-top{display:flex;align-items:center;gap:6px;min-width:0}',
      '.takt-cx-item-title{font-size:12.5px;font-weight:600;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.takt-cx-item-effort{flex:0 0 auto;font-size:10.5px;font-weight:650;padding:1px 6px;border-radius:999px;',
      '  background:rgba(100,116,139,.14);color:#64748b}',
      'html.dark .takt-cx-item-effort{background:rgba(148,163,184,.14);color:#b7c2d6}',
      '.takt-cx-item-effort.is-saved{opacity:.7}',
      '.takt-cx-item-effort.tier-low{color:#38bdf8;background:rgba(56,189,248,.14)}',
      '.takt-cx-item-effort.tier-med{color:#818cf8;background:rgba(129,140,248,.16)}',
      '.takt-cx-item-effort.tier-high{color:#fbbf24;background:rgba(245,158,11,.16)}',
      '.takt-cx-item-effort.tier-xhigh{color:#fb7185;background:rgba(244,63,94,.2)}',
      '.takt-cx-item-effort.tier-max{color:#ff8fa3;background:rgba(244,63,94,.24)}',
      '.takt-cx-item-effort.tier-ultra{color:#f5a3ff;background:linear-gradient(90deg,rgba(162,28,175,.34),rgba(244,63,94,.34))}',
      '.takt-cx-item-desc{font-size:11px;line-height:1.3;color:#64748b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      'html.dark .takt-cx-item-desc{color:#8c98ad}',
      '.takt-cx-check{width:14px;height:14px;flex:0 0 auto;color:#2563eb;opacity:0}',
      'html.dark .takt-cx-check{color:#e2e8f0}',
      '.takt-cx-item[aria-checked="true"] .takt-cx-check{opacity:1}',
      '.takt-cx-effort-wrap{margin-top:6px}',
      '.takt-cx-effort-empty{padding:8px 10px;border-radius:11px;border:1px dashed rgba(100,116,139,.28);',
      '  font-size:11px;line-height:1.35;color:#64748b;display:flex;align-items:center;justify-content:space-between;gap:8px}',
      'html.dark .takt-cx-effort-empty{border-color:rgba(148,163,184,.2);color:#8a96ab;background:rgba(255,255,255,.02)}',
      '.takt-cx-effort-card{padding:10px 11px 9px;border-radius:12px;border:1px solid rgba(100,116,139,.26);',
      '  background:rgba(15,23,42,.03);transition:border-color .18s,background .18s,box-shadow .18s}',
      'html.dark .takt-cx-effort-card{border-color:rgba(148,163,184,.24);background:linear-gradient(180deg,rgba(255,255,255,.035),rgba(255,255,255,.015))}',
      '.takt-cx-effort-card[data-tier="low"]{border-color:rgba(56,189,248,.38);background:linear-gradient(180deg,rgba(56,189,248,.09),rgba(56,189,248,.02))}',
      '.takt-cx-effort-card[data-tier="med"]{border-color:rgba(129,140,248,.4);background:linear-gradient(180deg,rgba(129,140,248,.1),rgba(129,140,248,.025))}',
      '.takt-cx-effort-card[data-tier="high"]{border-color:rgba(245,158,11,.42);background:linear-gradient(180deg,rgba(245,158,11,.1),rgba(245,158,11,.025))}',
      '.takt-cx-effort-card[data-tier="xhigh"]{border-color:rgba(244,63,94,.46);background:linear-gradient(180deg,rgba(244,63,94,.12),rgba(244,63,94,.03));box-shadow:inset 0 0 18px rgba(244,63,94,.06)}',
      '.takt-cx-effort-card[data-tier="max"]{border-color:rgba(255,91,121,.52);background:linear-gradient(180deg,rgba(244,63,94,.15),rgba(244,63,94,.04));box-shadow:inset 0 0 22px rgba(244,63,94,.09)}',
      '.takt-cx-effort-card[data-tier="ultra"]{border-color:rgba(232,121,249,.56);background:linear-gradient(180deg,rgba(192,38,211,.16),rgba(244,63,94,.05));box-shadow:inset 0 0 24px rgba(217,70,239,.1)}',
      '.takt-cx-effort-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}',
      '.takt-cx-effort-title{font-size:12px;font-weight:600;color:#334155}',
      'html.dark .takt-cx-effort-title{color:#e2e8f0}',
      '.takt-cx-effort-val{font-size:12px;font-weight:700;color:#64748b;transition:color .16s}',
      'html.dark .takt-cx-effort-val{color:#94a3b8}',
      '.takt-cx-effort-card[data-tier="low"] .takt-cx-effort-val{color:#0284c7}',
      'html.dark .takt-cx-effort-card[data-tier="low"] .takt-cx-effort-val{color:#7dd3fc}',
      '.takt-cx-effort-card[data-tier="med"] .takt-cx-effort-val{color:#4f46e5}',
      'html.dark .takt-cx-effort-card[data-tier="med"] .takt-cx-effort-val{color:#a5b4fc}',
      '.takt-cx-effort-card[data-tier="high"] .takt-cx-effort-val{color:#d97706}',
      'html.dark .takt-cx-effort-card[data-tier="high"] .takt-cx-effort-val{color:#fcd34d}',
      '.takt-cx-effort-card[data-tier="xhigh"] .takt-cx-effort-val{color:#e11d48}',
      'html.dark .takt-cx-effort-card[data-tier="xhigh"] .takt-cx-effort-val{color:#fb7185}',
      '.takt-cx-effort-card[data-tier="max"] .takt-cx-effort-val{color:#dc2626}',
      'html.dark .takt-cx-effort-card[data-tier="max"] .takt-cx-effort-val{color:#ff8fa3}',
      '.takt-cx-effort-card[data-tier="ultra"] .takt-cx-effort-val{color:#a21caf}',
      'html.dark .takt-cx-effort-card[data-tier="ultra"] .takt-cx-effort-val{color:#f5a3ff}',
      '.takt-cx-slider{position:relative;height:32px;border-radius:999px;cursor:pointer;touch-action:none;overflow:hidden;',
      '  background:rgba(15,23,42,.1);border:1px solid rgba(15,23,42,.12);box-shadow:inset 0 2px 6px rgba(0,0,0,.18);outline:none}',
      'html.dark .takt-cx-slider{background:rgba(10,12,18,.82);border-color:rgba(255,255,255,.1);box-shadow:inset 0 2px 8px rgba(0,0,0,.55)}',
      '.takt-cx-slider:focus-visible{box-shadow:0 0 0 2px rgba(91,157,255,.55),inset 0 2px 8px rgba(0,0,0,.45)}',
      '.takt-cx-slider-fill{position:absolute;top:0;left:0;bottom:0;border-radius:999px;width:calc(32px + (100% - 32px) * var(--cx-ratio, 0));',
      '  background:linear-gradient(90deg,rgba(71,85,105,.55) 0%,rgba(148,163,184,.72) 100%);pointer-events:none;transition:width .16s ease,background .2s ease}',
      '.takt-cx-slider-fill::after{content:"";position:absolute;inset:1px 1px 50% 1px;border-radius:999px;background:linear-gradient(180deg,rgba(255,255,255,.22),rgba(255,255,255,0))}',
      '.takt-cx-effort-card[data-tier="low"] .takt-cx-slider-fill{background:linear-gradient(90deg,#164e63 0%,#0284c7 55%,#38bdf8 100%)}',
      '.takt-cx-effort-card[data-tier="med"] .takt-cx-slider-fill{background:linear-gradient(90deg,#312e81 0%,#4f46e5 55%,#818cf8 100%)}',
      '.takt-cx-effort-card[data-tier="high"] .takt-cx-slider-fill{background:linear-gradient(90deg,#78350f 0%,#d97706 55%,#fbbf24 100%)}',
      '.takt-cx-effort-card[data-tier="xhigh"] .takt-cx-slider-fill{background:linear-gradient(90deg,#3f1323 0%,#be123c 55%,#fb7185 100%)}',
      '.takt-cx-effort-card[data-tier="max"] .takt-cx-slider-fill{background:linear-gradient(90deg,#4c0519 0%,#e11d48 52%,#ff6b8a 100%)}',
      '.takt-cx-effort-card[data-tier="ultra"] .takt-cx-slider-fill{background:linear-gradient(90deg,#3b0764 0%,#a21caf 50%,#f43f5e 100%)}',
      '.takt-cx-slider-ticks{position:absolute;inset:0;pointer-events:none}',
      '.takt-cx-slider-tick{position:absolute;top:50%;width:4px;height:4px;border-radius:50%;transform:translate(-50%,-50%);background:rgba(255,255,255,.28)}',
      '.takt-cx-slider-thumb{position:absolute;top:2px;width:26px;height:26px;border-radius:50%;background:#ffffff;',
      '  left:calc(2px + (100% - 32px) * var(--cx-ratio, 0));pointer-events:none;',
      '  box-shadow:0 2px 8px rgba(0,0,0,.42),0 0 0 1px rgba(255,255,255,.8);transition:left .16s ease,transform .12s ease}',
      '.takt-cx-slider.is-dragging .takt-cx-slider-fill,.takt-cx-slider.is-dragging .takt-cx-slider-thumb{transition:none}',
      '.takt-cx-slider.is-dragging .takt-cx-slider-thumb{transform:scale(1.04)}',
      '.takt-cx-slider-scale{display:flex;align-items:center;justify-content:space-between;gap:2px;margin-top:6px}',
      '.takt-cx-scale-item{appearance:none;border:0;background:transparent;padding:2px 3px;border-radius:5px;font-size:10px;line-height:1.2;',
      '  color:#64748b;cursor:pointer;white-space:nowrap;transition:color .14s,background .14s}',
      '.takt-cx-slider-scale.is-dense .takt-cx-scale-item{font-size:9.5px;padding:2px 1px}',
      'html.dark .takt-cx-scale-item{color:#7a869c}',
      '.takt-cx-scale-item:hover{color:#0f172a;background:rgba(15,23,42,.06)}',
      'html.dark .takt-cx-scale-item:hover{color:#e2e8f0;background:rgba(255,255,255,.06)}',
      '.takt-cx-scale-item[data-active="true"]{font-weight:700;color:#0f172a}',
      'html.dark .takt-cx-scale-item[data-active="true"]{color:#f8fafc}',
      '.takt-cx-effort-desc{margin-top:4px;font-size:10.5px;line-height:1.35;color:#64748b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      'html.dark .takt-cx-effort-desc{color:#94a3b8}',
      '.takt-cx-pop-ft{margin-top:6px;padding:7px 8px 3px;border-top:1px solid rgba(15,23,42,.08);display:flex;flex-direction:column;gap:3px}',
      'html.dark .takt-cx-pop-ft{border-top-color:rgba(255,255,255,.08)}',
      '.takt-cx-ft-row{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;cursor:pointer;color:#475569}',
      'html.dark .takt-cx-ft-row{color:#b6c2d6}',
      '.takt-cx-ft-row input{margin:0;accent-color:#5b9dff;cursor:pointer}',
      '.takt-cx-ft-msg{font-size:10.5px;color:#64748b}',
      'html.dark .takt-cx-ft-msg{color:#8a96ab}',
      '.takt-cx-warn-banner{margin:2px 2px 6px;padding:7px 9px;border-radius:10px;border:1px solid rgba(245,158,11,.42);background:rgba(245,158,11,.1);color:#b45309;font-size:11px;line-height:1.4}',
      'html.dark .takt-cx-warn-banner{color:#fcd34d;background:rgba(245,158,11,.12);border-color:rgba(251,191,36,.36)}',
      '.takt-cx-ft-note{font-size:10.5px;line-height:1.35;color:#64748b}',
      'html.dark .takt-cx-ft-note{color:#8a96ab}',
      '.chat-composer-shell>.absolute.bottom-full.chat-content-width{max-width:calc((100% - 1rem) * 0.8)!important}',
      '@media (min-width:640px){.chat-composer-shell>.absolute.bottom-full.chat-content-width{max-width:calc((100% - 2rem) * 0.8)!important}}',
      '@media (max-width:640px){.takt-cx-group{gap:4px}.takt-cx-btn{padding:0 8px;height:30px;font-size:11.5px}.takt-cx-model{max-width:196px}}',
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

  function findHostRoot(fiber) {
    var cur = fiber;
    for (var step = 0; cur && step < 240; step++) {
      if (!cur.return) return cur;
      cur = cur.return;
    }
    return null;
  }

  function isModelMenuProps(p) {
    return Boolean(
      p && typeof p.onSelectModel === 'function'
      && typeof p.onSelectEffort === 'function'
      && Array.isArray(p.modelOptions)
      && Array.isArray(p.effortOptions)
    );
  }

  function findLivePropsFromRoot(btn) {
    var fk = findFiberKey(btn);
    if (!fk) return null;
    var top = findHostRoot(btn[fk]);
    var rootContainer = top && top.stateNode;
    var curRoot = rootContainer && rootContainer.current;
    if (!curRoot || !curRoot.child) return null;

    var stack = [curRoot.child];
    var menuStack = [null];
    var visited = 0;
    while (stack.length > 0 && visited < 50000) {
      visited += 1;
      var node = stack.pop();
      var parentMenuProps = menuStack.pop();
      if (!node) continue;
      var nextMenuProps = isModelMenuProps(node.memoizedProps) ? node.memoizedProps : parentMenuProps;
      if (node.stateNode === btn) {
        return nextMenuProps || null;
      }
      if (node.sibling) {
        stack.push(node.sibling);
        menuStack.push(parentMenuProps);
      }
      if (node.child) {
        stack.push(node.child);
        menuStack.push(nextMenuProps);
      }
    }
    return null;
  }

  function pickCurrentFiber(fiber) {
    if (!fiber) return null;
    var alternate = fiber.alternate;
    if (!alternate) {
      var onlyRoot = findHostRoot(fiber);
      if (onlyRoot && onlyRoot.stateNode && onlyRoot.stateNode.current) {
        return onlyRoot === onlyRoot.stateNode.current ? fiber : null;
      }
      return fiber;
    }
    var a = fiber;
    var b = alternate;
    for (var guard = 0; guard < 240; guard++) {
      var parentA = a.return;
      if (parentA == null) break;
      var parentB = parentA.alternate;
      if (parentB == null) {
        var nextParent = parentA.return;
        if (nextParent != null) {
          a = nextParent;
          b = nextParent;
          continue;
        }
        while (a.return != null) a = a.return;
        while (b.return != null) b = b.return;
        if (a.stateNode && a.stateNode.current) {
          if (a.stateNode.current === a) return fiber;
          if (a.stateNode.current === b) return alternate;
        }
        return null;
      }
      if (parentA.child === parentB.child) {
        var child = parentA.child;
        while (child) {
          if (child === a) return fiber;
          if (child === b) return alternate;
          child = child.sibling;
        }
        return null;
      }
      if (a.return !== b.return) {
        a = parentA;
        b = parentB;
      } else {
        var didFindChild = false;
        var ch = parentA.child;
        while (ch) {
          if (ch === a) {
            didFindChild = true;
            a = parentA;
            b = parentB;
            break;
          }
          if (ch === b) {
            didFindChild = true;
            a = parentB;
            b = parentA;
            break;
          }
          ch = ch.sibling;
        }
        if (!didFindChild) {
          var ch2 = parentB.child;
          while (ch2) {
            if (ch2 === a) {
              didFindChild = true;
              a = parentB;
              b = parentA;
              break;
            }
            if (ch2 === b) {
              didFindChild = true;
              a = parentA;
              b = parentB;
              break;
            }
            ch2 = ch2.sibling;
          }
          if (!didFindChild) {
            a = parentA;
            b = parentB;
          }
        }
      }
    }
    if (a && a.stateNode && a.stateNode.current) {
      if (a.stateNode.current === a) return fiber;
      if (a.stateNode.current === b) return alternate;
    }
    return fiber;
  }

  function readLiveProps(btn) {
    if (!btn || !btn.isConnected) return null;
    var rootProps = findLivePropsFromRoot(btn);
    if (rootProps) return rootProps;
    var fk = findFiberKey(btn);
    if (!fk) return null;
    var cur = pickCurrentFiber(btn[fk]);
    for (var hop = 0; cur && hop < 24; hop++) {
      var live = pickCurrentFiber(cur) || cur;
      var p = live && live.memoizedProps;
      if (isModelMenuProps(p)) {
        return p;
      }
      cur = live.return;
    }
    return null;
  }

  function normalizeEffort(val) {
    var s = String(val == null ? 'default' : val).toLowerCase().trim();
    if (!s || s === 'auto' || s === 'default') return 'default';
    if (EFFORT_LEVEL_SET[s]) return s;
    if (s === 'extrahigh' || s === 'extra-high' || s === 'extra_high') return 'xhigh';
    if (s === 'med') return 'medium';
    if (s === 'ultra-code' || s === 'ultra_code') return 'ultracode';
    return s;
  }

  function effortSpec(val) {
    var key = normalizeEffort(val);
    if (key === 'default') {
      return {
        tier: 'auto',
        pill: tt('默认', 'Default'),
        short: tt('默认', 'Default'),
        title: tt('默认 · Default', 'Default'),
        desc: tt('跟随模型与 Claude CLI 默认策略', 'Follow model & CLI default'),
      };
    }
    if (key === 'none') {
      return {
        tier: 'low',
        pill: tt('关闭', 'None'),
        short: tt('关闭', 'None'),
        title: tt('关闭 · None', 'None'),
        desc: tt('不启用额外思考步骤', 'Disable reasoning budget'),
      };
    }
    if (key === 'low') {
      return {
        tier: 'low',
        pill: tt('低', 'Low'),
        short: tt('低', 'Low'),
        title: tt('低 · Low', 'Low'),
        desc: tt('极速直答 · 省额度与延迟最低', 'Fast direct replies · lowest quota use'),
      };
    }
    if (key === 'medium') {
      return {
        tier: 'med',
        pill: tt('中', 'Medium'),
        short: tt('中', 'Med'),
        title: tt('中 · Medium', 'Medium'),
        desc: tt('日常编码与对话均衡档', 'Balanced for daily coding & chat'),
      };
    }
    if (key === 'high') {
      return {
        tier: 'high',
        pill: tt('高', 'High'),
        short: tt('高', 'High'),
        title: tt('高 · High', 'High'),
        desc: tt('复杂排障与多文件设计深度思考', 'Deep reasoning for debugging & architecture'),
      };
    }
    if (key === 'xhigh') {
      return {
        tier: 'xhigh',
        pill: tt('极高', 'XHigh'),
        short: tt('极高', 'XHigh'),
        title: tt('极高 · XHigh', 'XHigh'),
        desc: tt('疑难系统级长链路多步推演', 'Extra-high multi-step analysis'),
      };
    }
    if (key === 'max') {
      return {
        tier: 'max',
        pill: tt('极限', 'Max'),
        short: tt('极限', 'Max'),
        title: tt('极限 · Max', 'Max'),
        desc: tt('最高推理预算 · 适合最复杂难题', 'Maximum reasoning budget · slowest'),
      };
    }
    if (key === 'ultracode' || key === 'ultra') {
      return {
        tier: 'ultra',
        pill: 'Ultra',
        short: 'Ultra',
        title: tt('Ultra · 超强编排', 'Ultra · Ultracode'),
        desc: tt('极高推理 + 常驻动态工作流编排', 'Highest effort + standing workflow orchestration'),
      };
    }
    var rawText = String(val || key).trim() || key;
    return {
      tier: 'med',
      pill: rawText,
      short: rawText,
      title: rawText,
      desc: tt('模型支持档位 · ', 'Model tier · ') + rawText,
    };
  }

  function buildEffortSteps(rawOptions) {
    var steps = [{ value: 'default', key: 'default', description: '' }];
    var seen = { default: true };
    var arr = Array.isArray(rawOptions) ? rawOptions : [];
    var parsed = [];
    for (var i = 0; i < arr.length; i++) {
      var item = arr[i];
      var val = typeof item === 'string' ? item : (item && (item.value != null ? item.value : item.label));
      if (val == null) continue;
      val = String(val).trim();
      if (!val) continue;
      var key = normalizeEffort(val);
      if (seen[key]) continue;
      seen[key] = true;
      parsed.push({
        value: val,
        key: key,
        rank: EFFORT_RANK[key] != null ? EFFORT_RANK[key] : (3.5 + i * 0.01),
        description: (item && typeof item === 'object' && item.description) ? String(item.description) : '',
        order: i,
      });
    }
    parsed.sort(function (a, b) {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.order - b.order;
    });
    for (var j = 0; j < parsed.length; j++) {
      steps.push({ value: parsed[j].value, key: parsed[j].key, description: parsed[j].description });
    }
    return steps;
  }

  function makeValObjs(arr) {
    var out = [];
    for (var i = 0; i < arr.length; i++) out.push({ value: arr[i] });
    return out;
  }

  function lookupExactBuiltinEffort(modelVal) {
    var id = String(modelVal || '').toLowerCase().trim();
    if (!id) return null;
    if (/^claude-haiku-4-5\b/.test(id) || /^claude-3-/.test(id) || /^claude-(opus|sonnet)-4-(0|1|5)\b/.test(id)) {
      return { values: [], defaultEffort: '' };
    }
    if (/^claude-(opus|sonnet)-4-6\b/.test(id)) {
      return { values: makeValObjs(['low', 'medium', 'high', 'max']), defaultEffort: 'high' };
    }
    if (id === 'haiku' || /^claude-haiku-5\b/.test(id) || /^claude-haiku-5-5\b/.test(id)) {
      return { values: makeValObjs(['low', 'medium', 'high', 'xhigh', 'max']), defaultEffort: 'medium' };
    }
    if (/^claude-(opus|sonnet)-5-5\b/.test(id) || /^claude-fable-5-2\b/.test(id)) {
      return { values: makeValObjs(['low', 'medium', 'high', 'xhigh', 'max']), defaultEffort: 'medium' };
    }
    if (/^claude-opus-4-7\b/.test(id)) {
      return { values: makeValObjs(['low', 'medium', 'high', 'xhigh', 'max']), defaultEffort: 'xhigh' };
    }
    if (
      id === 'default' || id === 'opus' || id === 'sonnet' || id === 'fable' || id === 'best'
      || id === 'opus[1m]' || id === 'sonnet[1m]' || id === 'opusplan'
      || /^claude-(opus|sonnet|fable)-5(?:$|-1\b)/.test(id)
      || /^claude-opus-4-8\b/.test(id)
    ) {
      return { values: makeValObjs(['low', 'medium', 'high', 'xhigh', 'max']), defaultEffort: 'high' };
    }
    return null;
  }

  function applyLiveCliEffortConstraint(modelVal, rawValues) {
    var arr = Array.isArray(rawValues) ? rawValues : [];
    var mv = String(modelVal || '').trim();
    var prefs = window.__TAKT_MODELS_PREFS__;
    var cliMap = prefs && prefs.modelEfforts;
    var entry = (cliMap && typeof cliMap === 'object') ? (cliMap[mv] || cliMap[mv.toLowerCase()]) : null;

    var allowedSet = Object.create(null);
    var orderedSource = null;
    if (entry && typeof entry === 'object') {
      if (entry.supportsEffort === false || !Array.isArray(entry.levels) || entry.levels.length === 0) {
        return [];
      }
      orderedSource = entry.levels;
    } else {
      var exact = lookupExactBuiltinEffort(mv);
      if (exact) {
        if (!Array.isArray(exact.values) || exact.values.length === 0) return [];
        if (arr.length === 0) return [];
        orderedSource = exact.values;
      }
    }

    var rawByKey = Object.create(null);
    var rawKeys = [];
    for (var j = 0; j < arr.length; j++) {
      var item = arr[j];
      var val = typeof item === 'string' ? item : (item && (item.value != null ? item.value : item.label));
      if (val == null) continue;
      var key = normalizeEffort(val);
      if (!key || key === 'default') continue;
      if (!rawByKey[key]) {
        rawByKey[key] = item;
        rawKeys.push(key);
      }
    }

    if (!orderedSource) {
      var filtered = [];
      for (var f = 0; f < rawKeys.length; f++) {
        var fk = rawKeys[f];
        if (fk === 'ultracode' || fk === 'ultra') continue;
        filtered.push(rawByKey[fk]);
      }
      return filtered;
    }

    var extraLevels = [];
    for (var i = 0; i < orderedSource.length; i++) {
      var src = orderedSource[i];
      var sVal = typeof src === 'string' ? src : (src && src.value);
      var lv = normalizeEffort(sVal);
      if (!lv || lv === 'default' || allowedSet[lv]) continue;
      allowedSet[lv] = true;
      extraLevels.push(lv);
    }

    var out = [];
    var seenOut = Object.create(null);
    var canonical = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
    for (var c = 0; c < canonical.length; c++) {
      var ck = canonical[c];
      if (!allowedSet[ck] || seenOut[ck]) continue;
      seenOut[ck] = true;
      out.push(rawByKey[ck] || { value: ck });
    }
    for (var m = 0; m < extraLevels.length; m++) {
      var mk = extraLevels[m];
      if (seenOut[mk]) continue;
      seenOut[mk] = true;
      out.push(rawByKey[mk] || { value: mk });
    }
    return out;
  }

  function resolveModelEffortMeta(p, modelVal) {
    var opts = Array.isArray(p && p.modelOptions) ? p.modelOptions : [];
    var opt = null;
    var catalogHasPerModelEffort = false;
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      if (!o || typeof o !== 'object') continue;
      if (o.effort && Array.isArray(o.effort.values)) catalogHasPerModelEffort = true;
      if (o.value === modelVal) opt = o;
    }
    if (opt && opt.isCustom === true) {
      var customVals = (opt.effort && Array.isArray(opt.effort.values))
        ? opt.effort.values
        : ((modelVal === (p && p.model) && Array.isArray(p && p.effortOptions)) ? p.effortOptions : []);
      return {
        opt: opt,
        values: customVals,
        defaultEffort: (opt.effort && opt.effort.default) ? String(opt.effort.default) : '',
        catalogHasPerModelEffort: catalogHasPerModelEffort,
      };
    }
    var exact = lookupExactBuiltinEffort(modelVal);
    if (opt) {
      var rawVals = (opt.effort && Array.isArray(opt.effort.values)) ? opt.effort.values : [];
      var defEff = (opt.effort && opt.effort.default)
        ? String(opt.effort.default)
        : (exact && exact.defaultEffort ? exact.defaultEffort : '');
      return {
        opt: opt,
        values: applyLiveCliEffortConstraint(modelVal, rawVals),
        defaultEffort: defEff,
        catalogHasPerModelEffort: catalogHasPerModelEffort,
      };
    }
    if (exact) {
      return {
        opt: null,
        values: applyLiveCliEffortConstraint(modelVal, exact.values),
        defaultEffort: exact.defaultEffort,
        catalogHasPerModelEffort: catalogHasPerModelEffort,
      };
    }
    var prefs = window.__TAKT_MODELS_PREFS__;
    var cliMap = prefs && prefs.modelEfforts;
    var mv = String(modelVal || '').trim();
    var cliEntry = (cliMap && typeof cliMap === 'object') ? (cliMap[mv] || cliMap[mv.toLowerCase()]) : null;
    if (cliEntry && typeof cliEntry === 'object') {
      return {
        opt: null,
        values: cliEntry.supportsEffort ? makeValObjs(Array.isArray(cliEntry.levels) ? cliEntry.levels : []) : [],
        defaultEffort: '',
        catalogHasPerModelEffort: catalogHasPerModelEffort,
      };
    }
    var fallbackVals = (modelVal === (p && p.model) && Array.isArray(p && p.effortOptions)) ? p.effortOptions : [];
    return {
      opt: null,
      values: fallbackVals,
      defaultEffort: '',
      catalogHasPerModelEffort: catalogHasPerModelEffort,
    };
  }

  function isEffortSupportedInSteps(steps, rawEffort) {
    var key = normalizeEffort(rawEffort);
    if (key === 'default') return true;
    if (!Array.isArray(steps)) return false;
    for (var i = 0; i < steps.length; i++) {
      if (steps[i] && steps[i].key === key) return true;
    }
    return false;
  }

  function maybeSanitizeUnsupportedEffort(nativeBtn, p, steps) {
    if (!nativeBtn || !p || typeof p.onSelectEffort !== 'function') return;
    if (p.modelsLoading) return;
    if (activePop && activePop.nativeBtn === nativeBtn && activePop.isSwitching && activePop.isSwitching()) return;
    if (isBlockedModelValue(p.model, p.modelOptions)) return;
    var effKey = normalizeEffort(p.effort);
    if (effKey === 'default' || isEffortSupportedInSteps(steps, effKey)) return;
    var guardKey = String(p.model || '') + '\u0001' + effKey;
    if (nativeBtn.__taktSanitizedEffortKey === guardKey) return;
    nativeBtn.__taktSanitizedEffortKey = guardKey;
    Promise.resolve(p.onSelectEffort('default'))
      .then(scheduleAfterReactUpdate)
      .catch(function () { /* ignore */ });
  }

  function resolveSavedEffortForModel(modelVal, steps) {
    if (!Array.isArray(steps) || steps.length <= 1) return 'default';
    var map = loadModelEffortMap();
    var saved = map[String(modelVal || '').trim()];
    if (!saved) return 'default';
    var key = normalizeEffort(saved);
    for (var i = 0; i < steps.length; i++) {
      if (steps[i].key === key) return steps[i].value;
    }
    return 'default';
  }

  function modelFamily(opt) {
    if (!opt || typeof opt !== 'object') return 'custom';
    if (opt.isCustom === true) return 'custom';
    var raw = String((opt.label || '') + ' ' + (opt.value || '')).toLowerCase();
    if (/opus/.test(raw)) return 'opus';
    if (/sonnet/.test(raw)) return 'sonnet';
    if (/fable/.test(raw)) return 'fable';
    if (/haiku/.test(raw)) return 'haiku';
    return 'custom';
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

  function waitNextFrame() {
    return new Promise(function (resolve) {
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        resolve();
      }
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(function () { setTimeout(finish, 18); });
      }
      setTimeout(finish, 40);
    });
  }

  var activePop = null;

  function closePopover() {
    if (!activePop) return;
    if (activePop.cleanup) {
      try { activePop.cleanup(); } catch (_e) { /* ignore */ }
    }
    if (activePop.triggerBtn) activePop.triggerBtn.setAttribute('aria-expanded', 'false');
    if (activePop.el && activePop.el.parentNode) activePop.el.parentNode.removeChild(activePop.el);
    activePop = null;
  }

  function positionPopover(pop, trigger) {
    if (!pop || !trigger || !trigger.isConnected) return;
    var r = trigger.getBoundingClientRect();
    var vw = window.innerWidth || 800;
    var vh = window.innerHeight || 600;
    var pw = pop.offsetWidth || 316;
    var ph = pop.offsetHeight || 280;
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

  function findStepIndex(steps, rawEffort) {
    var key = normalizeEffort(rawEffort);
    for (var i = 0; i < steps.length; i++) {
      if (steps[i].key === key) return i;
    }
    return 0;
  }

  function updateTriggerVisual(triggerBtn, p, modelOverride, effortOverride, hasEffortOverride) {
    if (!triggerBtn || !triggerBtn.parentNode) return;
    var group = triggerBtn.parentNode;
    var refs = group.__taktRefs;
    if (!refs || !refs.modelBtn) return;

    var opts = Array.isArray(p && p.modelOptions) ? p.modelOptions : [];
    var modelVal = modelOverride != null ? String(modelOverride) : (p && p.model != null ? String(p.model) : '');
    var found = null;
    for (var i = 0; i < opts.length; i++) {
      if (opts[i] && opts[i].value === modelVal) {
        found = opts[i];
        break;
      }
    }
    var modelLabel = (found && found.label) || modelVal || ((p && p.modelsLoading) ? tt('加载模型中…', 'Loading…') : tt('模型', 'Model'));
    var fam = found ? modelFamily(found) : modelFamily({ label: modelLabel, value: modelVal });
    var effortVal = effortOverride != null ? effortOverride : (p && p.effort);
    var meta = resolveModelEffortMeta(p, modelVal);
    var steps = buildEffortSteps(meta.values);
    var hasEffort = typeof hasEffortOverride === 'boolean' ? hasEffortOverride : (steps.length > 1);
    var effIdx = findStepIndex(steps, effortVal);
    var displayEffort = (steps[effIdx] && steps[effIdx].value) || 'default';
    var spec = effortSpec(displayEffort);
    var blocked = isBlockedModelValue(modelVal, opts);
    var part = partitionModelOptions(p);
    var visibleCount = part.visible.length;
    var stepsSig = steps.map(function (s) { return s.key; }).join(',');

    refs.modelDot.setAttribute('data-family', fam);
    refs.modelLabel.textContent = modelLabel;
    refs.modelBtn.classList.toggle('is-blocked', !!blocked);
    if (blocked) {
      refs.effortPill.hidden = false;
      refs.effortPill.className = 'takt-cx-effort takt-cx-effort-pill tier-blocked';
      refs.effortPill.textContent = tt('需额外额度', 'Credits req.');
      refs.modelBtn.title = tt('当前模型需要开启 Extra Usage：', 'Model requires Extra Usage: ') + modelLabel;
    } else if (hasEffort) {
      refs.effortPill.hidden = false;
      refs.effortPill.className = 'takt-cx-effort takt-cx-effort-pill tier-' + spec.tier;
      refs.effortPill.textContent = spec.pill;
      refs.modelBtn.title = tt('切换模型与思考强度：', 'Model & effort: ') + modelLabel + ' · ' + spec.title;
    } else {
      refs.effortPill.hidden = true;
      refs.modelBtn.title = tt('切换 Claude 模型：', 'Select model: ') + modelLabel;
    }
    group.__taktRenderSig = [
      getLocale(),
      1,
      hasEffort ? 1 : 0,
      isExtraUsageBlocked() ? 1 : 0,
      blocked ? 1 : 0,
      visibleCount,
      stepsSig,
      modelVal,
      modelLabel,
      fam,
      normalizeEffort(displayEffort),
      spec.pill,
      spec.tier,
    ].join('\u0001');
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
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', tt('选择模型与思考强度', 'Select model & reasoning effort'));

    var opts0 = partitionModelOptions(p).visible;
    var hd = document.createElement('div');
    hd.className = 'takt-cx-pop-hd';
    hd.innerHTML = '<span>' + tt('选择模型', 'Select model') + '</span>'
      + '<span class="takt-cx-pop-count">' + opts0.length + tt(' 项', ' avail') + '</span>';
    pop.appendChild(hd);

    var warnBanner = document.createElement('div');
    warnBanner.className = 'takt-cx-warn-banner';
    warnBanner.hidden = true;
    pop.appendChild(warnBanner);

    var list = document.createElement('div');
    list.className = 'takt-cx-list';
    pop.appendChild(list);

    var effortWrap = document.createElement('div');
    effortWrap.className = 'takt-cx-effort-wrap';
    pop.appendChild(effortWrap);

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
    var ftNote = document.createElement('div');
    ftNote.className = 'takt-cx-ft-note';
    ftNote.hidden = true;
    var ftMsg = document.createElement('div');
    ftMsg.className = 'takt-cx-ft-msg';
    ftMsg.hidden = true;
    ftRow.appendChild(ftSpan);
    ftRow.appendChild(chk);
    ft.appendChild(ftRow);
    ft.appendChild(ftNote);
    ft.appendChild(ftMsg);
    pop.appendChild(ft);

    var viewModel = p.model;
    var viewEffort = p.effort;
    var switchSeq = 0;
    var isSwitching = false;
    var isDraggingSlider = false;
    var selectedInlineEffortEl = null;
    var sliderCleanup = null;
    var lastExtraBlocked = isExtraUsageBlocked();
    var lastStepsSig = '';

    if (normalizeEffort(viewEffort) !== 'default') {
      saveModelEffort(viewModel, viewEffort);
    }

    function renderModelRows(liveProps, curModel, curEffort) {
      list.innerHTML = '';
      selectedInlineEffortEl = null;
      var part = partitionModelOptions(liveProps);
      var opts = part.visible;
      var countEl = hd.querySelector('.takt-cx-pop-count');
      if (countEl) countEl.textContent = opts.length + tt(' 项', ' avail');

      if (isBlockedModelValue(curModel, liveProps && liveProps.modelOptions)) {
        warnBanner.hidden = false;
        warnBanner.textContent = tt(
          '当前会话所选模型需要 Extra Usage 按量额度，请选择下方可用模型',
          'Current session model requires Extra Usage credits. Pick an available model below.'
        );
      } else {
        warnBanner.hidden = true;
      }

      var prefsHiddenCount = (window.__TAKT_MODELS_PREFS__ && Number(window.__TAKT_MODELS_PREFS__.hiddenCreditsCount)) || 0;
      if (isExtraUsageBlocked() && (part.hiddenCredits.length > 0 || prefsHiddenCount > 0)) {
        ftNote.hidden = false;
        ftNote.textContent = tt(
          '已隐藏需 Extra Usage 额度的模型（如 Fable 5.2）',
          'Hidden Extra Usage models (e.g. Fable 5.2)'
        );
      } else {
        ftNote.hidden = true;
      }

      if (opts.length === 0 && liveProps && liveProps.modelsLoading) {
        var loading = document.createElement('div');
        loading.className = 'takt-cx-item-desc';
        loading.style.padding = '8px 10px';
        loading.textContent = tt('正在加载可用模型…', 'Loading models…');
        list.appendChild(loading);
        return;
      }

      for (var i = 0; i < opts.length; i++) {
        (function (opt) {
          var selected = opt.value === curModel;
          var fam = modelFamily(opt);
          var meta = resolveModelEffortMeta(liveProps, opt.value);
          var steps = buildEffortSteps(meta.values);
          var supportsEffort = steps.length > 1;

          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'takt-cx-item';
          btn.setAttribute('role', 'menuitemradio');
          btn.setAttribute('aria-checked', selected ? 'true' : 'false');

          var dotWrap = document.createElement('span');
          dotWrap.className = 'takt-cx-item-dot-wrap';
          var dot = document.createElement('span');
          dot.className = 'takt-cx-item-dot';
          dot.setAttribute('data-family', fam);
          dotWrap.appendChild(dot);

          var body = document.createElement('span');
          body.className = 'takt-cx-item-body';
          var top = document.createElement('span');
          top.className = 'takt-cx-item-top';
          var title = document.createElement('span');
          title.className = 'takt-cx-item-title';
          title.textContent = opt.label || opt.value || '';
          top.appendChild(title);

          if (selected && supportsEffort) {
            var eTag = document.createElement('span');
            var curSpec = effortSpec(curEffort);
            eTag.className = 'takt-cx-item-effort tier-' + curSpec.tier;
            eTag.textContent = curSpec.pill;
            selectedInlineEffortEl = eTag;
            top.appendChild(eTag);
          } else if (!selected && supportsEffort) {
            var savedVal = resolveSavedEffortForModel(opt.value, steps);
            if (normalizeEffort(savedVal) !== 'default') {
              var sTag = document.createElement('span');
              var sSpec = effortSpec(savedVal);
              sTag.className = 'takt-cx-item-effort is-saved tier-' + sSpec.tier;
              sTag.textContent = sSpec.pill;
              top.appendChild(sTag);
            }
          }

          body.appendChild(top);
          var descTxt = modelDesc(opt);
          if (descTxt) {
            var desc = document.createElement('span');
            desc.className = 'takt-cx-item-desc';
            desc.textContent = descTxt;
            body.appendChild(desc);
          }

          var chkEl = document.createElement('span');
          chkEl.innerHTML = checkSvg();
          btn.appendChild(dotWrap);
          btn.appendChild(body);
          btn.appendChild(chkEl.firstChild);
          btn.addEventListener('click', function (ev) {
            ev.stopPropagation();
            handleSelectModelInPlace(opt);
          });
          list.appendChild(btn);
        })(opts[i]);
      }
    }

    function renderEffortSection(liveProps, curModel, curEffort) {
      if (sliderCleanup) {
        try { sliderCleanup(); } catch (_e) { /* ignore */ }
        sliderCleanup = null;
      }
      effortWrap.innerHTML = '';

      var meta = resolveModelEffortMeta(liveProps, curModel);
      var effortSteps = buildEffortSteps(meta.values);
      var hasEffort = Array.isArray(meta.values) && meta.values.length > 0 && effortSteps.length > 1;
      if (!hasEffort) {
        var emptyBox = document.createElement('div');
        emptyBox.className = 'takt-cx-effort-empty';
        var emptyL = document.createElement('span');
        emptyL.textContent = tt('思考强度', 'Reasoning Effort');
        var emptyR = document.createElement('span');
        emptyR.textContent = tt('当前模型不支持调节', 'Not configurable for this model');
        emptyBox.appendChild(emptyL);
        emptyBox.appendChild(emptyR);
        effortWrap.appendChild(emptyBox);
        return false;
      }

      var currentEffortIdx = findStepIndex(effortSteps, curEffort);
      var card = document.createElement('div');
      card.className = 'takt-cx-effort-card';

      var cardHead = document.createElement('div');
      cardHead.className = 'takt-cx-effort-head';
      var cardTitle = document.createElement('span');
      cardTitle.className = 'takt-cx-effort-title';
      cardTitle.textContent = tt('思考强度', 'Reasoning Effort');
      var cardVal = document.createElement('span');
      cardVal.className = 'takt-cx-effort-val';
      cardHead.appendChild(cardTitle);
      cardHead.appendChild(cardVal);
      card.appendChild(cardHead);

      var slider = document.createElement('div');
      slider.className = 'takt-cx-slider';
      slider.setAttribute('role', 'slider');
      slider.setAttribute('tabindex', '0');
      slider.setAttribute('aria-valuemin', '0');
      slider.setAttribute('aria-valuemax', String(effortSteps.length - 1));
      slider.setAttribute('aria-label', tt('思考强度', 'Reasoning Effort'));

      var fill = document.createElement('div');
      fill.className = 'takt-cx-slider-fill';
      var ticks = document.createElement('div');
      ticks.className = 'takt-cx-slider-ticks';
      for (var t = 0; t < effortSteps.length; t++) {
        var tk = document.createElement('span');
        tk.className = 'takt-cx-slider-tick';
        var tRatio = effortSteps.length > 1 ? (t / (effortSteps.length - 1)) : 0;
        tk.style.left = 'calc(15px + (100% - 32px) * ' + tRatio.toFixed(4) + ')';
        ticks.appendChild(tk);
      }
      var thumb = document.createElement('div');
      thumb.className = 'takt-cx-slider-thumb';
      slider.appendChild(fill);
      slider.appendChild(ticks);
      slider.appendChild(thumb);
      card.appendChild(slider);

      var scale = document.createElement('div');
      scale.className = 'takt-cx-slider-scale' + (effortSteps.length >= 7 ? ' is-dense' : '');
      var scaleButtons = [];
      for (var s = 0; s < effortSteps.length; s++) {
        (function (idx, stepObj) {
          var sb = document.createElement('button');
          sb.type = 'button';
          sb.className = 'takt-cx-scale-item';
          sb.textContent = effortSpec(stepObj.value).short;
          sb.addEventListener('click', function (ev) {
            ev.stopPropagation();
            selectStep(idx, true);
          });
          scaleButtons.push(sb);
          scale.appendChild(sb);
        })(s, effortSteps[s]);
      }
      card.appendChild(scale);

      var cardDesc = document.createElement('div');
      cardDesc.className = 'takt-cx-effort-desc';
      card.appendChild(cardDesc);
      effortWrap.appendChild(card);

      var committedIdx = currentEffortIdx;
      function applyStepVisual(idx, continuousRatio) {
        var step = effortSteps[idx] || effortSteps[0];
        var spec = effortSpec(step.value);
        var maxIdx = Math.max(1, effortSteps.length - 1);
        var ratio = typeof continuousRatio === 'number'
          ? Math.max(0, Math.min(1, continuousRatio))
          : (idx / maxIdx);

        viewEffort = step.value;
        card.setAttribute('data-tier', spec.tier);
        slider.style.setProperty('--cx-ratio', ratio.toFixed(4));
        slider.setAttribute('aria-valuenow', String(idx));
        slider.setAttribute('aria-valuetext', spec.pill);
        cardVal.textContent = spec.pill;

        if (step.key === 'default' && meta.defaultEffort) {
          var defPill = effortSpec(meta.defaultEffort).pill;
          cardDesc.textContent = tt('跟随模型默认策略（当前模型默认：', 'Follow model default (')
            + defPill + tt('）', ')');
        } else if (getLocale() !== 'en' && EFFORT_LEVEL_SET[step.key]) {
          cardDesc.textContent = spec.desc;
        } else {
          cardDesc.textContent = step.description ? String(step.description) : spec.desc;
        }

        for (var k = 0; k < scaleButtons.length; k++) {
          scaleButtons[k].setAttribute('data-active', k === idx ? 'true' : 'false');
        }
        if (selectedInlineEffortEl) {
          selectedInlineEffortEl.className = 'takt-cx-item-effort tier-' + spec.tier;
          selectedInlineEffortEl.textContent = spec.pill;
        }
        var liveForBtn = readLiveProps(nativeBtn) || liveProps;
        updateTriggerVisual(triggerBtn, liveForBtn, viewModel, step.value, true);
      }

      function commitStep(idx) {
        if (idx === committedIdx) return;
        committedIdx = idx;
        var step = effortSteps[idx];
        saveModelEffort(viewModel, step.value);
        var live = readLiveProps(nativeBtn);
        if (live && typeof live.onSelectEffort === 'function') {
          Promise.resolve(live.onSelectEffort(step.value)).catch(function () { /* ignore */ });
        }
      }

      function selectStep(idx, refreshReact) {
        var clamped = Math.max(0, Math.min(effortSteps.length - 1, idx));
        applyStepVisual(clamped);
        commitStep(clamped);
        if (refreshReact) scheduleAfterReactUpdate();
      }

      function pointerToRatio(clientX) {
        var rect = slider.getBoundingClientRect();
        var usable = Math.max(1, rect.width - 32);
        var rel = (clientX - (rect.left + 16)) / usable;
        return Math.max(0, Math.min(1, rel));
      }

      var draggingSlider = false;
      var activePid = null;
      var lastPreviewIdx = currentEffortIdx;

      function onSliderMove(ev) {
        if (!draggingSlider || (activePid != null && ev.pointerId !== activePid)) return;
        var ratio = pointerToRatio(ev.clientX);
        var idx = Math.round(ratio * (effortSteps.length - 1));
        lastPreviewIdx = idx;
        applyStepVisual(idx, ratio);
      }

      function onSliderEnd(ev) {
        if (!draggingSlider || (activePid != null && ev.pointerId !== activePid)) return;
        draggingSlider = false;
        isDraggingSlider = false;
        activePid = null;
        slider.classList.remove('is-dragging');
        try { slider.releasePointerCapture(ev.pointerId); } catch (_e) { /* ignore */ }
        applyStepVisual(lastPreviewIdx);
        commitStep(lastPreviewIdx);
        scheduleAfterReactUpdate();
      }

      slider.addEventListener('pointerdown', function (ev) {
        if (ev.button != null && ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        draggingSlider = true;
        isDraggingSlider = true;
        activePid = ev.pointerId;
        slider.classList.add('is-dragging');
        try { slider.setPointerCapture(ev.pointerId); } catch (_e) { /* ignore */ }
        try { slider.focus({ preventScroll: true }); } catch (_e2) { /* ignore */ }
        var ratio = pointerToRatio(ev.clientX);
        var idx = Math.round(ratio * (effortSteps.length - 1));
        lastPreviewIdx = idx;
        applyStepVisual(idx, ratio);
      });
      slider.addEventListener('pointermove', onSliderMove);
      slider.addEventListener('pointerup', onSliderEnd);
      slider.addEventListener('pointercancel', onSliderEnd);

      slider.addEventListener('keydown', function (ev) {
        var cur = committedIdx;
        if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
          ev.preventDefault();
          selectStep(cur - 1, true);
        } else if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
          ev.preventDefault();
          selectStep(cur + 1, true);
        } else if (ev.key === 'Home') {
          ev.preventDefault();
          selectStep(0, true);
        } else if (ev.key === 'End') {
          ev.preventDefault();
          selectStep(effortSteps.length - 1, true);
        }
      });

      sliderCleanup = function () {
        draggingSlider = false;
        isDraggingSlider = false;
        activePid = null;
      };
      applyStepVisual(currentEffortIdx);
      return true;
    }

    function renderAll(liveProps, curModel, curEffort) {
      var curMeta = resolveModelEffortMeta(liveProps, curModel);
      var curSteps = buildEffortSteps(curMeta.values);
      lastStepsSig = curSteps.map(function (s) { return s.key; }).join(',');
      renderModelRows(liveProps, curModel, curEffort);
      var hasEff = renderEffortSection(liveProps, curModel, curEffort);
      updateTriggerVisual(triggerBtn, liveProps, curModel, curEffort, hasEff);
    }

    function waitForLiveModel(targetBtn, expectedModel, maxTries) {
      function nextTry(left) {
        return waitNextFrame().then(function () {
          var lp = readLiveProps(targetBtn);
          if ((lp && lp.model === expectedModel) || left <= 1) return lp;
          return nextTry(left - 1);
        });
      }
      return nextTry(maxTries || 4);
    }

    function handleSelectModelInPlace(opt) {
      var live = readLiveProps(nativeBtn);
      if (!live) return;
      if (opt.value === viewModel && opt.value === live.model && !isSwitching) return;

      var opId = ++switchSeq;
      isSwitching = true;

      var targetMeta = resolveModelEffortMeta(live, opt.value);
      var targetSteps = buildEffortSteps(targetMeta.values);
      var desiredEffort = resolveSavedEffortForModel(opt.value, targetSteps);

      viewModel = opt.value;
      viewEffort = desiredEffort;
      renderAll(live, viewModel, viewEffort);
      if (pop.isConnected) positionPopover(pop, triggerBtn);

      Promise.resolve()
        .then(function () {
          if (typeof live.onSelectModel === 'function') {
            return live.onSelectModel(opt.value);
          }
        })
        .then(function () {
          if (opId !== switchSeq) return null;
          return waitForLiveModel(nativeBtn, opt.value, 4);
        })
        .then(function (live2) {
          if (opId !== switchSeq) return;
          if (!live2 || live2.model !== opt.value) return;
          var meta2 = resolveModelEffortMeta(live2, opt.value);
          var steps2 = buildEffortSteps(meta2.values);
          if (steps2.length <= 1 || typeof live2.onSelectEffort !== 'function') return;

          var desiredKey = normalizeEffort(desiredEffort);
          var matchedStep = null;
          for (var j = 0; j < steps2.length; j++) {
            if (steps2[j].key === desiredKey) {
              matchedStep = steps2[j];
              break;
            }
          }
          var nextEff = matchedStep ? matchedStep.value : 'default';
          if (normalizeEffort(live2.effort) !== normalizeEffort(nextEff)) {
            return Promise.resolve(live2.onSelectEffort(nextEff)).then(waitNextFrame);
          }
        })
        .then(function () {
          if (opId !== switchSeq) return;
          isSwitching = false;
          scheduleAfterReactUpdate();
          if (activePop && activePop.el === pop && pop.isConnected) {
            var live3 = readLiveProps(nativeBtn);
            if (live3) {
              viewModel = live3.model;
              viewEffort = live3.effort;
              renderAll(live3, viewModel, viewEffort);
              positionPopover(pop, triggerBtn);
            }
          }
        }, function () {
          if (opId !== switchSeq) return;
          isSwitching = false;
          scheduleAfterReactUpdate();
        });
    }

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

    renderAll(p, viewModel, viewEffort);
    document.body.appendChild(pop);
    triggerBtn.setAttribute('aria-expanded', 'true');
    activePop = {
      el: pop,
      kind: 'model',
      triggerBtn: triggerBtn,
      nativeBtn: nativeBtn,
      cleanup: function () {
        if (sliderCleanup) sliderCleanup();
        sliderCleanup = null;
      },
      isSwitching: function () { return isSwitching || isDraggingSlider; },
      syncFromLive: function (liveProps) {
        if (!liveProps || !pop.isConnected || isSwitching || isDraggingSlider) return;
        var curExtraBlocked = isExtraUsageBlocked();
        var curStepsSig = buildEffortSteps(resolveModelEffortMeta(liveProps, viewModel).values)
          .map(function (s) { return s.key; })
          .join(',');
        if (
          liveProps.model === viewModel
          && normalizeEffort(liveProps.effort) === normalizeEffort(viewEffort)
          && curExtraBlocked === lastExtraBlocked
          && curStepsSig === lastStepsSig
        ) {
          return;
        }
        lastExtraBlocked = curExtraBlocked;
        lastStepsSig = curStepsSig;
        viewModel = liveProps.model;
        viewEffort = liveProps.effort;
        renderAll(liveProps, viewModel, viewEffort);
        positionPopover(pop, triggerBtn);
      },
    };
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
    var modelVal = p.model != null ? String(p.model) : '';
    var hasModels = (Array.isArray(p.modelOptions) && p.modelOptions.length > 0) || !!p.modelsLoading;
    var meta = resolveModelEffortMeta(p, modelVal);
    var steps = buildEffortSteps(meta.values);
    var hasEffort = steps.length > 1;
    if (!hasModels && !hasEffort) {
      if (group.__taktRenderSig !== 'hidden') {
        group.__taktRenderSig = 'hidden';
        group.style.display = 'none';
      }
      return true;
    }

    if (activePop && activePop.nativeBtn === nativeBtn && activePop.isSwitching && activePop.isSwitching()) {
      return true;
    }

    maybeAutoRecoverBlockedModel(nativeBtn, p);
    maybeSanitizeUnsupportedEffort(nativeBtn, p, steps);

    var found = null;
    var opts = Array.isArray(p.modelOptions) ? p.modelOptions : [];
    for (var i = 0; i < opts.length; i++) {
      if (opts[i] && opts[i].value === p.model) {
        found = opts[i];
        break;
      }
    }
    var modelLabel = (found && found.label) || modelVal || (p.modelsLoading ? tt('加载模型中…', 'Loading…') : tt('模型', 'Model'));
    var fam = found ? modelFamily(found) : modelFamily({ label: modelLabel, value: modelVal });
    var effIdx = findStepIndex(steps, p.effort);
    var displayEffort = (steps[effIdx] && steps[effIdx].value) || 'default';
    var effortKey = normalizeEffort(displayEffort);
    var spec = effortSpec(effortKey);
    var extraBlocked = isExtraUsageBlocked();
    var blocked = isBlockedModelValue(modelVal, opts);
    var visibleCount = partitionModelOptions(p).visible.length;
    var stepsSig = steps.map(function (s) { return s.key; }).join(',');

    var sig = [
      getLocale(),
      hasModels ? 1 : 0,
      hasEffort ? 1 : 0,
      extraBlocked ? 1 : 0,
      blocked ? 1 : 0,
      visibleCount,
      stepsSig,
      modelVal,
      modelLabel,
      fam,
      effortKey,
      spec.pill,
      spec.tier,
    ].join('\u0001');
    if (group.__taktRenderSig === sig) return true;

    group.style.display = '';
    updateTriggerVisual(group.__taktRefs && group.__taktRefs.modelBtn, p, modelVal, displayEffort, hasEffort);
    if (activePop && activePop.nativeBtn === nativeBtn && activePop.syncFromLive) {
      activePop.syncFromLive(p);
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
    modelBtn.setAttribute('aria-haspopup', 'dialog');
    modelBtn.setAttribute('aria-expanded', 'false');

    var modelDot = document.createElement('span');
    modelDot.className = 'takt-cx-model-dot';

    var modelLabel = document.createElement('span');
    modelLabel.className = 'takt-cx-label';

    var effortPill = document.createElement('span');
    effortPill.className = 'takt-cx-effort takt-cx-effort-pill';
    effortPill.hidden = true;

    var chevWrap = document.createElement('span');
    chevWrap.className = 'takt-cx-chev-wrap';
    chevWrap.innerHTML = chevSvg();

    modelBtn.appendChild(modelDot);
    modelBtn.appendChild(modelLabel);
    modelBtn.appendChild(effortPill);
    modelBtn.appendChild(chevWrap);

    modelBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      openModelPopover(nativeBtn, modelBtn);
    });

    group.__taktRefs = {
      modelBtn: modelBtn,
      modelDot: modelDot,
      modelLabel: modelLabel,
      effortPill: effortPill,
    };

    group.appendChild(modelBtn);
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

  function hasLiveMountedPicker() {
    var g = document.querySelector('[data-takt-codex-picker="1"]');
    if (!g || !g.isConnected) return false;
    var next = g.nextElementSibling;
    return !!(next && next.isConnected && next.getAttribute('data-takt-native-picker') === '1');
  }

  function isOwnPickerMutation(muts) {
    if (!muts || !muts.length) return false;
    for (var i = 0; i < muts.length; i++) {
      var t = muts[i] && muts[i].target;
      if (!t) return false;
      var el = t.nodeType === 1 ? t : t.parentElement;
      if (!el || !el.closest) return false;
      if (!el.closest('[data-takt-codex-picker="1"], .takt-cx-pop, #takt-cloudcli-quota-host')) {
        return false;
      }
    }
    return true;
  }

  var rafPending = false;
  var throttleTimer = null;
  function scheduleScan(immediate) {
    if (immediate || !hasLiveMountedPicker()) {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (rafPending) return;
      rafPending = true;
      var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
      raf(function () {
        rafPending = false;
        scanAndSync();
      });
      return;
    }
    if (throttleTimer || rafPending) return;
    throttleTimer = setTimeout(function () {
      throttleTimer = null;
      scanAndSync();
    }, 160);
  }

  function scheduleAfterReactUpdate() {
    scheduleScan(true);
    setTimeout(function () { scheduleScan(true); }, 80);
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
    scheduleScan(true);
  });

  function refreshAllPickersFromExternalState() {
    var mounted = document.querySelectorAll('[data-takt-codex-picker="1"]');
    for (var i = 0; i < mounted.length; i++) {
      mounted[i].__taktRenderSig = '';
    }
    scheduleScan(true);
  }
  window.addEventListener('takt:claude-usage', refreshAllPickersFromExternalState);
  window.addEventListener('takt:models-prefs', refreshAllPickersFromExternalState);

  if (typeof MutationObserver === 'function' && document.documentElement) {
    var rootObs = new MutationObserver(function (muts) {
      if (isOwnPickerMutation(muts)) return;
      scheduleScan(false);
    });
    rootObs.observe(document.documentElement, { childList: true, subtree: true });
  }
  ensureCss();
  scanAndSync();
})();


/* === TAKT VPS Clock-Skew Guard for CloudCLI Session Messages === */
(function () {
  'use strict';
  if (window.__TAKT_CLOCK_SKEW_GUARD__ || typeof window.fetch !== 'function') return;
  window.__TAKT_CLOCK_SKEW_GUARD__ = true;

  var SKEW_ACTIVATE_MS = 3000;
  var SKEW_HYSTERESIS_MS = 4000;
  var SKEW_MAX_MS = 24 * 3600 * 1000;
  var samples = [];
  var activeSkewMs = 0;
  window.__TAKT_VPS_CLOCK_SKEW_MS__ = 0;

  function extractUrlPath(input) {
    var raw = typeof input === 'string'
      ? input
      : (input && typeof input.url === 'string' ? input.url : String(input || ''));
    if (!raw) return null;
    try {
      var u = new URL(raw, window.location.href);
      if (u.origin !== window.location.origin) return null;
      return u.pathname + u.search;
    } catch (_e) {
      return null;
    }
  }

  function recordVpsDateSample(res, t0, t1) {
    try {
      var hdr = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('date') : null;
      var serverMs = hdr ? Date.parse(hdr) : NaN;
      if (!Number.isFinite(serverMs)) return;
      var midLocalMs = Math.round((t0 + t1) / 2);
      var skew = midLocalMs - serverMs;
      if (Math.abs(skew) >= SKEW_MAX_MS) return;

      samples.push(skew);
      if (samples.length > 7) samples.shift();
      var sorted = samples.slice().sort(function (a, b) { return a - b; });
      var median = sorted[Math.floor(sorted.length / 2)];

      if (Math.abs(median) < SKEW_ACTIVATE_MS) {
        if (activeSkewMs !== 0 && Math.abs(median) < 1500) {
          activeSkewMs = 0;
        }
      } else if (activeSkewMs === 0 || Math.abs(median - activeSkewMs) >= SKEW_HYSTERESIS_MS) {
        activeSkewMs = Math.round(median / 1000) * 1000;
      }
      window.__TAKT_VPS_CLOCK_SKEW_MS__ = activeSkewMs;
    } catch (_e) { /* ignore */ }
  }

  function shiftTimestampValue(val, deltaMs) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 1e11) {
      return val + deltaMs;
    }
    if (typeof val === 'string' && val.trim()) {
      var ms = Date.parse(val);
      if (Number.isFinite(ms)) {
        return new Date(ms + deltaMs).toISOString();
      }
    }
    return val;
  }

  function shiftMessagesPayload(parsed, deltaMs) {
    var container = (parsed && parsed.data && typeof parsed.data === 'object') ? parsed.data : parsed;
    if (!container || typeof container !== 'object') return false;
    var changed = false;
    if (Array.isArray(container.messages)) {
      for (var i = 0; i < container.messages.length; i++) {
        var m = container.messages[i];
        if (m && typeof m === 'object' && m.timestamp != null) {
          var nextTs = shiftTimestampValue(m.timestamp, deltaMs);
          if (nextTs !== m.timestamp) {
            m.timestamp = nextTs;
            changed = true;
          }
        }
      }
    }
    if (Array.isArray(container.sideQuestions)) {
      for (var j = 0; j < container.sideQuestions.length; j++) {
        var sq = container.sideQuestions[j];
        if (sq && typeof sq === 'object' && sq.createdAt != null) {
          var nextCa = shiftTimestampValue(sq.createdAt, deltaMs);
          if (nextCa !== sq.createdAt) {
            sq.createdAt = nextCa;
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  var origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var relPath = extractUrlPath(input);
    var isVpsApi = !!(relPath && /^\/api\//i.test(relPath));
    var isMessagesApi = !!(relPath && /^\/api\/(?:providers|projects)\/[^?]*\/messages(?:\?|$)/i.test(relPath));
    var t0 = Date.now();
    var p = origFetch(input, init);
    if (!isVpsApi) return p;

    return p.then(function (res) {
      recordVpsDateSample(res, t0, Date.now());
      if (!isMessagesApi || !res || !res.ok || Math.abs(activeSkewMs) < SKEW_ACTIVATE_MS) {
        return res;
      }
      var ct = '';
      try { ct = String((res.headers && res.headers.get('content-type')) || '').toLowerCase(); } catch (_e) { ct = ''; }
      if (ct.indexOf('application/json') === -1) return res;

      var delta = activeSkewMs;
      try {
        var clone = res.clone();
        return clone.text().then(function (txt) {
          var parsed = JSON.parse(txt);
          var changed = shiftMessagesPayload(parsed, delta);
          if (!changed) return res;
          var nextHeaders = new Headers(res.headers);
          nextHeaders.delete('content-length');
          return new Response(JSON.stringify(parsed), {
            status: res.status,
            statusText: res.statusText,
            headers: nextHeaders,
          });
        }).catch(function () {
          return res;
        });
      } catch (_e2) {
        return res;
      }
    });
  };
})();
