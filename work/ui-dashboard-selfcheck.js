'use strict';
/** Self-check: multi-project multi-dir prefs, manual startup flow, isolated /updates.html, and dashboard APIs. */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const port = String(19090 + Math.floor(Math.random() * 200));
const failed = [];

function check(name, ok, detail) {
  console.log(ok ? `OK  ${name}` : `FAIL ${name}${detail ? ' · ' + detail : ''}`);
  if (!ok) failed.push(name);
}

// 彻底隔离自检环境：临时目录同时覆盖 TAKT_HOME 与 CLAUDEBRIDGE_HOME（后者优先），
// 绝不读写或污染用户真实的 ~/.takt-ai 配置与工程 work/ 目录。
const selfcheckHome = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-selfcheck-home-'));
process.env.TAKT_HOME = selfcheckHome;
process.env.CLAUDEBRIDGE_HOME = selfcheckHome;
process.env.PORT = port;
process.env.TAKT_PORT = port;
process.env.CLAUDEBRIDGE_PORT = port;
const mcpPort = String(21000 + Math.floor(Math.random() * 2000));
delete process.env.MAC_MCP_PORT;
process.env.TAKT_MCP_PORT = mcpPort;
process.env.CLAUDEBRIDGE_MCP_PORT = mcpPort;

function cleanupTemp() {
  try { fs.rmSync(selfcheckHome, { recursive: true, force: true }); } catch {}
}

const bridge = fs.readFileSync(path.join(root, 'integrations/cloudcli/cloudcli-bridge.js'), 'utf8');
check('bridgeEnsure', /function ensureReady/.test(bridge) && /probeAuth/.test(bridge));
check('bridgeNoVendor', /does NOT vendor|不内嵌其源码|AGPL/.test(bridge));
const quotaProxyJs = fs.readFileSync(path.join(root, 'integrations/cloudcli/cloudcli-quota-proxy.js'), 'utf8');
check(
  'cloudcliQuotaProxy',
  /function createCloudCliQuotaProxy/.test(quotaProxyJs) &&
    /__takt\/claude-usage/.test(quotaProxyJs) &&
    /__takt\/quota-widget\.js/.test(quotaProxyJs) &&
    /accept-encoding['"]?\s*:\s*['"]identity['"]|accept-encoding.*=.*identity/i.test(quotaProxyJs) &&
    /server\.on\(\s*['"]upgrade['"]/.test(quotaProxyJs) &&
    /127\.0\.0\.1/.test(quotaProxyJs) &&
    /bindHost/.test(quotaProxyJs) &&
    /0\.0\.0\.0/.test(quotaProxyJs) &&
    /createCloudCliQuotaProxy/.test(bridge) &&
    /startQuotaProxy|quotaProxyHandle/.test(bridge)
);
const localMediaUi = fs.readFileSync(path.join(root, 'server/public/claudebridge-local-media.js'), 'utf8');
const localMediaServe = fs.readFileSync(path.join(root, 'server/local-media-serve.js'), 'utf8');
check(
  'cloudcliLocalMediaProxy',
  /__takt_local_media__/.test(quotaProxyJs) &&
    /__takt\/local-media\.js/.test(quotaProxyJs) &&
    /isLoopbackPeer|LOOPBACK_ADDRS/.test(quotaProxyJs) &&
    /local-media-serve/.test(quotaProxyJs) &&
    /claudebridge-local-media\.js/.test(quotaProxyJs)
);
check(
  'cloudcliLocalMediaServeSecurity',
  /resolveLocalMediaPath/.test(localMediaServe) &&
    /buildAuthorizedRoots|parseVirtualInput/.test(localMediaServe) &&
    /\.ssh/.test(localMediaServe) &&
    /206/.test(localMediaServe) &&
    /Partial Content|Content-Range|bytes=/.test(localMediaServe) &&
    /Cache-Control:\s*['"]no-store['"]|no-store/.test(localMediaServe) &&
    /X-Content-Type-Options/.test(localMediaServe) &&
    /Content-Security-Policy/.test(localMediaServe) &&
    !/allow-same-origin/.test(localMediaUi) &&
    (/sandbox=['"]allow-scripts['"]/.test(localMediaUi) ||
      /setAttribute\(\s*['"]sandbox['"]\s*,\s*['"]allow-scripts['"]\s*\)/.test(localMediaUi)) &&
    /MutationObserver/.test(localMediaUi) &&
    /__takt_local_media__/.test(localMediaUi)
);
check(
  'mcpGuideLocalMediaPreview',
  /CloudCLI 网页内联预览|loopback 代理自动渲染|绝不上传 VPS/.test(
    fs.readFileSync(path.join(root, 'server/server.js'), 'utf8')
  )
);
(function checkLocalMediaResolveRuntime() {
  const os = require('os');
  const media = require(path.join(root, 'server/local-media-serve.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-media-sc-'));
  try {
    const img = path.join(tmp, 'frame.png');
    // minimal 1x1 PNG
    fs.writeFileSync(img, Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    ));
    const ssh = path.join(tmp, '.ssh', 'id');
    fs.mkdirSync(path.dirname(ssh), { recursive: true });
    fs.writeFileSync(ssh, 'secret');
    check('localMediaForbidSsh', media.hasForbiddenSegment(ssh) === true);
    check('localMediaForbidDotDot', media.hasForbiddenSegment('../etc/passwd') === true);
    const range = media.parseRange('bytes=0-3', 10);
    check('localMediaRangeParse', !!(range && range.start === 0 && range.end === 3));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  }
})();
check(
  'cloudcliRemoteAccessBind',
  /function setRemoteAccessBind/.test(bridge) &&
    /function getProxyBindInfo/.test(bridge) &&
    /resolveBindHostFromPrefs/.test(bridge) &&
    /cloudcliRemoteAccess/.test(bridge)
);
const taktCloudcliQuota = fs.readFileSync(path.join(root, 'server/public/claudebridge-quota.js'), 'utf8');
check(
  'taktCloudcliQuotaWidget',
  /__TAKT_CLOUDCLI_QUOTA_MOUNTED__/.test(taktCloudcliQuota) &&
    /attachShadow/.test(taktCloudcliQuota) &&
    /__takt\/claude-usage/.test(taktCloudcliQuota) &&
    /180000|POLL_MS\s*=\s*180000/.test(taktCloudcliQuota) &&
    /localStorage/.test(taktCloudcliQuota)
);
check(
  'taktCloudcliQuotaRemoteBanner',
  /isNonLoopbackHost/.test(taktCloudcliQuota) &&
    /remoteBanner|remote-banner/.test(taktCloudcliQuota) &&
    /sessionStorage/.test(taktCloudcliQuota) &&
    /我知道了/.test(taktCloudcliQuota) &&
    /@media\s*\(max-width:\s*640px\)/.test(taktCloudcliQuota)
);
check(
  'taktCloudcliQuotaMobileAdapt',
  /max-width:\s*640px/.test(taktCloudcliQuota) &&
    /min\(calc\(100vw\s*-\s*24px\),\s*360px\)/.test(taktCloudcliQuota) &&
    /还剩|剩余|fmtRemainPct|Left /.test(taktCloudcliQuota) &&
    /刷新时间|Resets at/.test(taktCloudcliQuota) &&
    /倒计时|resetInText/.test(taktCloudcliQuota) &&
    /btnClose|关闭 ×/.test(taktCloudcliQuota) &&
    /立即刷新|Refresh now/.test(taktCloudcliQuota) &&
    /defaultMobilePos|safe-area-inset/.test(taktCloudcliQuota) &&
    /touch-action:\s*none/.test(taktCloudcliQuota) &&
    /clampPos|setPointerCapture/.test(taktCloudcliQuota) &&
    /levelClassFromRemain|remainingColorTier/.test(taktCloudcliQuota) &&
    /r\.status === 401/.test(taktCloudcliQuota) &&
    /r\.status === 403/.test(taktCloudcliQuota) &&
    /attempt < 1/.test(taktCloudcliQuota) &&
    /\?refresh=1/.test(taktCloudcliQuota)
);
(function checkQuotaRemainBatteryVisual() {
  const homeQuota = fs.readFileSync(path.join(root, 'server/public/home.html'), 'utf8');
  check(
    'quotaRemainBatteryVisual',
    /function remainingColorTier/.test(taktCloudcliQuota) &&
      /function remPctFromUsed/.test(taktCloudcliQuota) &&
      /n >= 50/.test(taktCloudcliQuota) &&
      /n >= 20/.test(taktCloudcliQuota) &&
      /#34d399/.test(taktCloudcliQuota) &&
      /#fbbf24/.test(taktCloudcliQuota) &&
      /#f87171/.test(taktCloudcliQuota) &&
      /linear-gradient\(90deg,#10b981,#34d399\)/.test(taktCloudcliQuota) &&
      /linear-gradient\(90deg,#f59e0b,#fbbf24\)/.test(taktCloudcliQuota) &&
      /linear-gradient\(90deg,#ef4444,#f87171\)/.test(taktCloudcliQuota) &&
      /pill-batt/.test(taktCloudcliQuota) &&
      /height:\s*2\.5px/.test(taktCloudcliQuota) &&
      /id="pillBatt"/.test(taktCloudcliQuota) &&
      /tier-legend/.test(taktCloudcliQuota) &&
      /≥50%/.test(taktCloudcliQuota) &&
      /20–49%/.test(taktCloudcliQuota) &&
      /<20%|告急/.test(taktCloudcliQuota) &&
      /rgba\(255,255,255,0\.10\)/.test(taktCloudcliQuota) &&
      /function remainingColorTier/.test(homeQuota) &&
      /function remPctFromUsed/.test(homeQuota) &&
      /quotaTierLegend|tier-legend/.test(homeQuota) &&
      /data-rem/.test(homeQuota) &&
      /linear-gradient\(90deg,#10b981,#34d399\)/.test(homeQuota) &&
      /\.quota-mini\s+\.qm-pct\{[^}]*font-variant-numeric:tabular-nums[^}]*(?:min-width:10ch|flex:0 0 56px)/.test(homeQuota) &&
      /html\[lang="en"\][^}]*\.quota-mini\s+\.qm-pct[^}]*(?:min-width:13ch|flex-basis:72px)/.test(homeQuota)
  );
})();

const openJs = fs.readFileSync(path.join(root, 'server/public/claudebridge-open-workbench.js'), 'utf8');
check('openUsesEnsure', /\/api\/cloudcli\/ensure/.test(openJs));
check('openCloudcliPrimary', /CloudCLI/.test(openJs) && /data-open-workbench/.test(openJs) && /65000/.test(openJs));
check('openNoDocktermFallback', !/allowDocktermFallback|forceDockterm|dockterm-fallback/i.test(openJs));

const html = fs.readFileSync(path.join(root, 'server/public/index.html'), 'utf8');
check('indexCloudcliDiag', /CloudCLI 不可用/.test(html) && /errorCode/.test(html) && /fixSteps/.test(html));
check('indexNoDocktermUi', !/dockterm=1|takt_force_dockterm|DockTerm|xterm|tmux/i.test(html));
check('indexRetryEnsure', /\/api\/cloudcli\/ensure/.test(html) && /重试/.test(html));

const prefsJs = fs.readFileSync(path.join(root, 'server/ui-prefs.js'), 'utf8');
check(
  'prefsExtraDirs',
  /extraDirs/.test(prefsJs) &&
    /normalizeProjects/.test(prefsJs) &&
    /syncClaudeProjectSettings/.test(prefsJs) &&
    /syncAllProjectsLinks/.test(prefsJs) &&
    /resolveAddDirs/.test(prefsJs) &&
    /syncExtraDirLinks/.test(prefsJs) &&
    /stripPathQuotes/.test(prefsJs)
);
check(
  'prefsCloudcliRemoteAccess',
  /cloudcliRemoteAccess/.test(prefsJs) &&
    /normalizeCloudcliRemoteAccess/.test(prefsJs) &&
    /enabled:\s*false/.test(prefsJs) &&
    /acked:\s*false/.test(prefsJs)
);
check(
  'prefsLocale',
  /function normalizeLocale/.test(prefsJs) &&
    /locale:\s*'zh-CN'/.test(prefsJs) &&
    /normalizeLocale\(partial\.locale\)|normalizeLocale\(raw\.locale\)/.test(prefsJs) &&
    /normalizeLocale/.test(prefsJs)
);
check(
  'uiPrefsCloseAction',
  /closeAction/.test(prefsJs) &&
    /normalizeCloseAction/.test(prefsJs) &&
    /CLOSE_ACTIONS/.test(prefsJs) &&
    /cur\.closeAction\s*=\s*normalizeCloseAction/.test(prefsJs) &&
    /closeAction:\s*'ask'/.test(prefsJs)
);
const i18nJs = fs.readFileSync(path.join(root, 'server/public/claudebridge-i18n.js'), 'utf8');
check(
  'i18nCloseAction',
  /关闭按钮行为/.test(i18nJs) && /Close button behavior/.test(i18nJs)
);
check(
  'i18nEngineScript',
  /window\.TaktI18n|TaktI18n/.test(i18nJs) &&
    /taktSetLocale/.test(i18nJs) &&
    /claudebridge\.locale/.test(i18nJs) &&
    /takt:locale-change|takt-locale/.test(i18nJs) &&
    /ClaudeBridge/.test(i18nJs)
);
check(
  'i18nWidgetBilingual',
  /btnWidgetLocale/.test(taktCloudcliQuota) &&
    /claudebridge\.(?:widget\.)?locale/.test(taktCloudcliQuota) &&
    /function tt\(/.test(taktCloudcliQuota) &&
    /Cross-device notice|Refresh quota/.test(taktCloudcliQuota)
);

check(
  'tunnelLivenessAndProxyNoKeepAlive',
  /function isTunnelChildAlive\s*\(\s*\)\s*\{[\s\S]*?return isChildProcessAlive\(\s*tunnelChild\s*\)/.test(bridge) &&
    /killLocalForwardTunnelSshAsync\s*\(/.test(bridge) &&
    /await\s+killLocalForwardTunnelSshAsync\s*\(/.test(bridge) &&
    /TCPKeepAlive=yes/.test(bridge) &&
    /ServerAliveInterval=15/.test(bridge) &&
    /agent:\s*false/.test(quotaProxyJs)
);

const wizardHtml = fs.readFileSync(path.join(root, 'server/public/wizard.html'), 'utf8');
const wizardAppJs = fs.readFileSync(path.join(root, 'server/public/wizard-app.js'), 'utf8');
const winBuildCmd = fs.readFileSync(path.join(root, 'winapp/build.cmd'), 'utf8');
const winReadme = fs.readFileSync(path.join(root, 'winapp/README.md'), 'utf8');
check(
  'noStaleExeNamesInWizardAndBuild',
  !/TAKT-Windows-layout\.exe/.test(wizardHtml) &&
    !/TAKT-Windows-layout\.exe/.test(wizardAppJs) &&
    !/TAKT-Windows-layout\.exe/.test(winBuildCmd) &&
    !/TAKT-Windows-layout\.exe/.test(winReadme) &&
    !/copy\s+\/Y\s+.*TAKT-Windows\.exe/i.test(winBuildCmd) &&
    !/copy\b[\s\S]{0,120}TAKT-Windows\.exe/i.test(winBuildCmd)
);

(function checkI18nAllPagesStaticZeroMiss() {
  const vm = require('vm');
  const pages = [
    'home.html', 'modules.html', 'settings.html', 'bridge.html', 'updates.html', 'monitor.html',
    'rescue.html', 'maintain.html', 'tools.html', 'more.html', 'welcome.html', 'wizard.html',
  ];
  const HAS_CJK = /[\u4e00-\u9fff]/;
  function strip(html) {
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ');
  }
  function collectStatic(html) {
    const s = strip(html);
    const out = [];
    const re = />([^<]+)</g;
    let m;
    while ((m = re.exec(s))) {
      const t = m[1].replace(/\s+/g, ' ').trim();
      if (t && HAS_CJK.test(t)) out.push(t);
    }
    for (const attr of ['placeholder', 'title', 'aria-label', 'alt', 'data-tip', 'data-title']) {
      const ar = new RegExp(attr + '=(["\'])([^"\']*)\\1', 'gi');
      while ((m = ar.exec(s))) {
        const t = m[2].trim();
        if (t && HAS_CJK.test(t)) out.push(t);
      }
    }
    return out;
  }
  const sandbox = {
    window: {},
    document: {
      documentElement: { lang: '', setAttribute() {} },
      querySelectorAll() { return []; },
      createTreeWalker() { return { nextNode() { return null; } }; },
      addEventListener() {},
      readyState: 'complete',
    },
    localStorage: { getItem() { return null; }, setItem() {} },
    sessionStorage: { getItem() { return null; }, setItem() {} },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    navigator: { language: 'en' },
    MutationObserver: function () { this.observe = () => {}; },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    console,
    location: { origin: 'http://127.0.0.1' },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    setTimeout() {},
    clearTimeout() {},
    CustomEvent: function CustomEvent(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;
  let miss = 0;
  let sample = '';
  try {
    vm.runInNewContext(i18nJs, sandbox, { filename: 'claudebridge-i18n.js' });
    const TI = sandbox.TaktI18n || sandbox.window.TaktI18n;
    if (!TI || typeof TI.setLocale !== 'function' || typeof TI.t !== 'function') {
      check('i18nAllPagesStaticZeroMiss', false, 'TaktI18n missing');
      return;
    }
    TI.setLocale('en', { skipPost: true, force: true });
    for (const p of pages) {
      const html = fs.readFileSync(path.join(root, 'server/public', p), 'utf8');
      for (const zh of collectStatic(html)) {
        const en = TI.t(zh);
        if (HAS_CJK.test(en)) {
          miss++;
          if (!sample) sample = p + ': ' + zh + ' => ' + en;
        }
      }
    }
  } catch (e) {
    check('i18nAllPagesStaticZeroMiss', false, e && e.message ? e.message : String(e));
    return;
  }
  check('i18nAllPagesStaticZeroMiss', miss === 0, miss ? ('miss=' + miss + ' · ' + sample) : '');
})();

const idxSrc = fs.readFileSync(path.join(root, 'server/public/index.html'), 'utf8');
// DockTerm/xterm removed: index is a minimal CloudCLI diag page (no terminal fit helpers).
check('xtermSafeFit', !/safeFitTerminal|fitAddon|\.fit\(\)/.test(idxSrc) && !/xterm/i.test(idxSrc));
check('prefsExtraLinks', /syncExtraDirLinks/.test(prefsJs) && /_extra_dirs/.test(prefsJs) && /describeExtraDirs/.test(prefsJs));
check('prefsStripQuotes', /stripPathQuotes/.test(prefsJs));
check('indexSafeFit', /CloudCLI 不可用/.test(html) && /errorCode/.test(html) && !/safeFitTerminal/.test(html));

const home = fs.readFileSync(path.join(root, 'server/public/home.html'), 'utf8');
check('homeDashboardApi', /\/api\/dashboard/.test(home));
check('homeCloudcliCta', /启动工作台/.test(home) && /CloudCLI/.test(home) && /data-open-workbench/.test(home));
check('homeOpenScript', /claudebridge-open-workbench\.js/.test(home));
check('homeConfiguredGate', /stage === 'done' && accessOk/.test(home));
check('homeReconfig', /重新配置/.test(home));
check('homeNoDupCards', !/打开监测|打开急救|打开维护|打开能力|设置目录|聊天记录目录|项目文件目录|快捷设置|能力一览|DockTerm 兜底/.test(home));
check('homeSingleCta', (home.match(/data-open-workbench/g) || []).length === 1);
check('homeQuickPathJump', /\/settings\.html#paths/.test(home) && /配置(?:项目)?目录/.test(home));
check('homeUpdateNotice', /updateNoticeBar/.test(home) && /\/updates\.html/.test(home));
check('homeNoRefreshBtn', !/btnRefreshHub|刷新状态/.test(home));
check(
  'homeClaudeQuotaUi',
  /btnOpenClaudeQuota/.test(home) &&
    /dlgClaudeQuota/.test(home) &&
    /btnRefreshClaudeQuota/.test(home) &&
    /\/api\/claude\/usage/.test(home) &&
    /claudeQuotaMini/.test(home)
);
check(
  'homeVpsIpMaskToggle',
  /btnToggleVpsIp/.test(home) &&
    /function maskIpHost\s*\(/.test(home) &&
    /function maskIpInText\s*\(/.test(home) &&
    /vpsIpVisible/.test(home) &&
    /function renderVpsIpMasked\s*\(/.test(home) &&
    /stat-big-row/.test(home) &&
    /ip-toggle-btn/.test(home) &&
    /rawVpsEgress/.test(home) &&
    /rawVpsEndpoint/.test(home)
);
check(
  'homeVpsDiskMonitorCleanup',
  /id="vpsDiskPanel"/.test(home) &&
    /id="vpsDiskBarFill"/.test(home) &&
    /id="vpsDiskPctBig"/.test(home) &&
    /btnVpsDiskCleanup/.test(home) &&
    /vpsDiskSnap/.test(home) &&
    /scheduleVpsDiskProbe/.test(home) &&
    /renderVpsDiskUi/.test(home) &&
    /\/api\/vps\/disk/.test(home) &&
    /\/api\/vps\/disk-cleanup/.test(home) &&
    /runVpsDiskCleanup/.test(home) &&
    /\/maintain\.html#diskGuard/.test(home)
);
check('homeNoUndefinedQuotaCooldown', !/updateRefreshCooldownBtn/.test(home) && /updateRefreshQuotaBtn/.test(home));
check(
  'homeRemoteAccessDialog',
  /dlgRemoteInfo/.test(home) &&
    /chkRemoteAccessAck/.test(home) &&
    /btnToggleRemoteAccess/.test(home) &&
    /btnRemoteAccessInfo/.test(home) &&
    /remoteAccessBadge/.test(home) &&
    /remoteAccessQr/.test(home) &&
    /claudebridge-offline-qr\.js/.test(home) &&
    /\/api\/cloudcli\/remote-access/.test(home) &&
    /LAYOUT-20261118-redesign-v3/.test(fs.readFileSync(path.join(root, 'server/server.js'), 'utf8'))
);
check(
  'homeRemoteAccessThreeModes',
  /data-ra-tab="lan"/.test(home) &&
    /data-ra-tab="ts"/.test(home) &&
    /data-ra-tab="vps"/.test(home) &&
    /btnToggleVpsDirect/.test(home) &&
    /chkVpsDirectAck/.test(home) &&
    /\/api\/cloudcli\/vps-direct/.test(home) &&
    /tailscale\.com\/download\/windows/.test(home) &&
    /apps\.apple\.com\/app\/tailscale\/id1470499037/.test(home) &&
    /play\.google\.com\/store\/apps\/details\?id=com\.tailscale\.ipn/.test(home) &&
    /pkgs\.tailscale\.com\/stable\/#android/.test(home) &&
    /vps-public-direct/.test(fs.readFileSync(path.join(root, 'server/server.js'), 'utf8'))
);
check(
  'localMediaMobileInline',
  /playsinline/.test(localMediaUi) &&
    /webkit-playsinline/.test(localMediaUi) &&
    /takt-lb-close/.test(localMediaUi) &&
    /@media \(hover: none\)/.test(localMediaUi)
);

const vpsDirectSrc = fs.readFileSync(path.join(root, 'server/vps-public-direct.js'), 'utf8');
const vpsProxySrc = fs.readFileSync(path.join(root, 'server/vps-public-proxy.js'), 'utf8');
const localMediaRoutesSrc = fs.readFileSync(path.join(root, 'server/routes/local-media-routes.js'), 'utf8');
const vpsChatsRoutesSrc = fs.readFileSync(path.join(root, 'server/routes/vps-chats-routes.js'), 'utf8');
const serverSrcForMedia = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8') + '\n' + localMediaRoutesSrc;
const mediaAuthSrc = fs.readFileSync(path.join(root, 'server/media-auth.js'), 'utf8');
check(
  'vpsDirectTunnelToUiPort3080',
  /getUiPort/.test(vpsDirectSrc) &&
    /resolveUiPort/.test(vpsDirectSrc) &&
    /127\.0\.0\.1:\$\{VPS_MEDIA_PORT\}:127\.0\.0\.1:\$\{target\}/.test(vpsDirectSrc) &&
    /resumeIfEnabled/.test(vpsDirectSrc) &&
    /probeRemoteAlive/.test(vpsDirectSrc) &&
    /__takt_local_media__/.test(serverSrcForMedia) &&
    /getActiveBridgeToken/.test(serverSrcForMedia) &&
    /hasValidBridgeToken/.test(serverSrcForMedia) &&
    /claudebridge-local-media\.js/.test(serverSrcForMedia)
);
check(
  'vpsProxyAuthCookieAndIdentity',
  /accept-encoding['"\]]*\s*=\s*['"]identity['"]/.test(vpsProxySrc) &&
    /auth\/status/.test(vpsProxySrc) &&
    /isAuthenticated/.test(vpsProxySrc) &&
    /Bearer/.test(vpsProxySrc) &&
    /shouldMintMediaCookie/.test(mediaAuthSrc) &&
    /auth\/status/.test(mediaAuthSrc)
);
check(
  'vpsPublicProxyQuotaWidgetBridge',
  /__takt\/quota-widget\.js/.test(vpsProxySrc) &&
    /__takt\/claude-usage/.test(vpsProxySrc) &&
    /inject\(/.test(vpsProxySrc) &&
    /quota-widget\.js/.test(vpsProxySrc) &&
    /login required for claude usage|hasLoginCookie/.test(vpsProxySrc) &&
    /__takt\/quota-widget\.js/.test(serverSrcForMedia) &&
    /__takt\/claude-usage/.test(serverSrcForMedia) &&
    /claudebridge-quota\.js/.test(serverSrcForMedia) &&
    /scrubSecrets/.test(serverSrcForMedia) &&
    /refresh/.test(serverSrcForMedia) &&
    /__takt\/quota-widget\.js/.test(vpsDirectSrc) &&
    /__takt\/claude-usage/.test(vpsDirectSrc)
);
check(
  'localMediaAuthRetryNoNegCache',
  /authDenied/.test(localMediaUi) &&
    /r\.status === 401/.test(localMediaUi) &&
    /r\.status === 403/.test(localMediaUi) &&
    /attempt < 1/.test(localMediaUi) &&
    /hookAuthRescan|__TAKT_MEDIA_AUTH_HOOK__/.test(localMediaUi) &&
    /delete metaCache\[p\]/.test(localMediaUi)
);

const quotaProxySrc = fs.readFileSync(path.join(root, 'integrations/cloudcli/cloudcli-quota-proxy.js'), 'utf8');
check(
  'cloudcliWsLongThinkKeepalive',
  /server\.requestTimeout\s*=\s*0/.test(quotaProxySrc) &&
    /server\.keepAliveTimeout\s*=\s*120000/.test(quotaProxySrc) &&
    /server\.headersTimeout\s*=\s*125000/.test(quotaProxySrc) &&
    /setTimeout\(0\)/.test(quotaProxySrc) &&
    /setKeepAlive\(\s*true\s*,\s*15000\s*\)/.test(quotaProxySrc) &&
    /setNoDelay\(\s*true\s*\)/.test(quotaProxySrc) &&
    /hardenWsSocket/.test(quotaProxySrc) &&
    /timeout:\s*0/.test(quotaProxySrc)
);
check(
  'vpsPublicProxyWsLongThinkKeepalive',
  /server\.requestTimeout\s*=\s*0/.test(vpsProxySrc) &&
    /server\.keepAliveTimeout\s*=\s*120000/.test(vpsProxySrc) &&
    /server\.headersTimeout\s*=\s*125000/.test(vpsProxySrc) &&
    /setTimeout\(0\)/.test(vpsProxySrc) &&
    /setKeepAlive\(\s*true\s*,\s*15000\s*\)/.test(vpsProxySrc) &&
    /setNoDelay\(\s*true\s*\)/.test(vpsProxySrc) &&
    /hardenWsSocket/.test(vpsProxySrc)
);
const bridgeSrcForSsh = fs.readFileSync(path.join(root, 'integrations/cloudcli/cloudcli-bridge.js'), 'utf8');
check(
  'sshTunnelTcpKeepaliveUnified',
  /TCPKeepAlive=yes/.test(bridgeSrcForSsh) &&
    /ServerAliveInterval=15/.test(bridgeSrcForSsh) &&
    /ServerAliveCountMax=4/.test(bridgeSrcForSsh) &&
    /TCPKeepAlive=yes/.test(vpsDirectSrc) &&
    /ServerAliveInterval=15/.test(vpsDirectSrc) &&
    /ServerAliveCountMax=4/.test(vpsDirectSrc)
);
const offlineQr = fs.readFileSync(path.join(root, 'server/public/claudebridge-offline-qr.js'), 'utf8');
check(
  'homeOfflineQrEncoder',
  /taktDrawQr/.test(offlineQr) &&
    /taktEncodeQrMatrix/.test(offlineQr) &&
    /getContext\(\s*['"]2d['"]\s*\)/.test(offlineQr)
);

const welcome = fs.readFileSync(path.join(root, 'server/public/welcome.html'), 'utf8');
check('welcomeDailyCta', /btnGoDaily/.test(welcome) && /进入日常主界面/.test(welcome));
check('welcomeThreeValues', /100% 留本地|出口在 VPS|3 步/.test(welcome) && /开始 3 步配置向导/.test(welcome));
check('homeNewbieGuide', /newbieGuideBar/.test(home) && /btnUserGuide/.test(home) && /dlgUserGuide/.test(home));
check('homePrivacyBadge', /privacyShieldBadge/.test(home));

const settings = fs.readFileSync(path.join(root, 'server/public/settings.html'), 'utf8');
check('settingsPrefsApi', /\/api\/ui-prefs/.test(settings));
check(
  'settingsCloseActionUi',
  /selCloseAction/.test(settings) &&
    /btnSaveCloseAction/.test(settings) &&
    /关闭按钮行为/.test(settings) &&
    /closeAction/.test(settings)
);
check('settingsMultiProjectUi', /projectTabs/.test(settings) && /btnAddProject/.test(settings) && /activeProjectId/.test(settings));
check('settingsSeparatedChats', /chatsCard/.test(settings) && /btnSaveChats/.test(settings) && /聊天记录保存位置|独立分区/.test(settings));
check('settingsChatsSyncUi', /btnSyncChats/.test(settings) && /chatsCountBadge/.test(settings) && /\/api\/claude-chats\/sync/.test(settings));
check('homeChatsCountBadge', /badgeChatsCount/.test(home) && /对话归档|已归档/.test(home));
check('settingsCloudTunnel', /btnCloudTunnel|\/api\/cloudcli\/tunnel/.test(settings));
check('settingsExtraDirsUi', /extraDirs|extraList|btnExtraAdd|--add-dir/.test(settings));
check('settingsExtraEnter', /keydown/.test(settings) && /Enter/.test(settings) && /stripQuotes/.test(settings));
check('settingsExistsBadge', /存在|不存在|linkRel|_extra_dirs/.test(settings));
check('settingsPathInfoApi', /\/api\/local-path-info/.test(settings));
check('settingsNoHomeDup', !/打开监测|打开急救|常用工具入口|回主界面|btnCloudStart|btnCloudOpen|btnCloudRefresh/.test(settings));
check('settingsPickFolderUi', /btnPickWork|btnPickChats|btnPickExtra|\/api\/pick-folder/.test(settings));
check('settingsSyncProjects', /btnCloudSyncProjects/.test(settings) && /\/api\/cloudcli\/sync-projects/.test(settings));
check('settingsBridgeMovedOut', !/id="localToolsCard"|btnSyncMcpVps/.test(settings));

const bridgeHtml = fs.readFileSync(path.join(root, 'server/public/bridge.html'), 'utf8');
check(
  'bridgePageSchemeAB',
  /tabSchemeA/.test(bridgeHtml) &&
    /tabSchemeB/.test(bridgeHtml) &&
    /inpGodotBin/.test(bridgeHtml) &&
    /inpBlenderBin/.test(bridgeHtml) &&
    /btnSyncMcpVps/.test(bridgeHtml) &&
    /chkSshBridgeAck/.test(bridgeHtml) &&
    /btnStartSshBridge/.test(bridgeHtml) &&
    /\/api\/bridge\/status/.test(bridgeHtml) &&
    /\/api\/bridge\/ssh\/start/.test(bridgeHtml)
);
check(
  'bridgePureLocalNoVpsSync',
  /id="dlgBridgeConfig"/.test(bridgeHtml) &&
    /id="authorizedDirsCard"/.test(bridgeHtml) &&
    !/codeSyncCard|\/api\/code-sync\//.test(bridgeHtml)
);
check('bridgePrivacyBadge', /privacyShieldBadge/.test(bridgeHtml) && /虚拟路径/.test(bridgeHtml));
check('wizardTopProgress', /wizardTopProgress/.test(fs.readFileSync(path.join(root, 'server/public/wizard.html'), 'utf8')) && /doneChecklist/.test(fs.readFileSync(path.join(root, 'server/public/wizard.html'), 'utf8')));

const mcpSrv = fs.readFileSync(path.join(root, 'mcp-server/server.js'), 'utf8');
check('mcpGodotAndWinBlender', /godot_check_project/.test(mcpSrv) && /godot_run_cli/.test(mcpSrv) && /local_tools_list/.test(mcpSrv) && /resolveBlenderBin/.test(mcpSrv));
check(
  'mcpLocalCodeTools',
  /local_workspace_info/.test(mcpSrv) &&
    /local_list_dir/.test(mcpSrv) &&
    /local_search_files/.test(mcpSrv) &&
    /local_read_file/.test(mcpSrv) &&
    /local_edit_file/.test(mcpSrv) &&
    /local_write_file/.test(mcpSrv)
);
const privacyShield = fs.readFileSync(path.join(root, 'mcp-server/privacy-shield.js'), 'utf8');
check(
  'mcpPrivacyShield',
  /sanitizeForRemoteClaude/.test(privacyShield) &&
    /buildSanitizedToolEnv/.test(privacyShield) &&
    /local_chats_list/.test(privacyShield) &&
    /local_chats_read/.test(privacyShield) &&
    /local_chats_search/.test(privacyShield) &&
    /privacyShield/.test(privacyShield) &&
    /runRgSearch/.test(privacyShield)
);
check(
  'mcpSearchRegexSoftFail',
  /function normalizeSearchRegexQuery/.test(privacyShield) &&
    /fallback: auto-escaped invalid regex/.test(privacyShield) &&
    /normalizeSearchRegexQuery/.test(mcpSrv) &&
    !/throw new Error\(`正则表达式无效/.test(mcpSrv)
);
(function checkSearchRegexSoftFailRuntime() {
  const privacy = require(path.join(root, 'mcp-server/privacy-shield'));
  const badOr = 'generation_runtime.gd).new|GenerationRuntime.new|var gen';
  const n = privacy.normalizeSearchRegexQuery(badOr, { caseSensitive: false });
  let compiledOk = false;
  try {
    compiledOk = !!(n.isRegex && n.regex && n.regex.test('GenerationRuntime.new'));
  } catch {
    compiledOk = false;
  }
  const branchEscaped = n.isRegex && String(n.query).includes('generation_runtime\\.gd\\)\\.new');
  const noteOk = n.note === 'fallback: auto-escaped invalid regex';
  const unmatchedParen = privacy.normalizeSearchRegexQuery('foo(bar', { caseSensitive: true });
  const literalOk = unmatchedParen.literalFallback === true
    && unmatchedParen.isRegex === false
    && unmatchedParen.note === 'fallback: auto-escaped invalid regex'
    && unmatchedParen.regex
    && unmatchedParen.regex.test('xx foo(bar yy');
  check(
    'mcpSearchRegexSoftFailRuntime',
    n.repaired === true && noteOk && compiledOk && branchEscaped && literalOk,
    JSON.stringify({
      repaired: n.repaired,
      isRegex: n.isRegex,
      query: n.query,
      note: n.note,
      literal: {
        literalFallback: unmatchedParen.literalFallback,
        isRegex: unmatchedParen.isRegex,
      },
    })
  );
})();
check(
  'mcpPrivacyVisualDevTools',
  /stripImageMetadata/.test(privacyShield) &&
    /mapVirtualArgs/.test(privacyShield) &&
    /local_view_image/.test(privacyShield) &&
    /local_extract_video_frames/.test(privacyShield) &&
    /local_dev_run/.test(privacyShield) &&
    /mac_screen_capture/.test(privacyShield) &&
    /capture_screen/.test(privacyShield)
);
check(
  'mcpLocalChatsToolsWired',
  /local_chats_list/.test(mcpSrv) &&
    /LOCAL_CHATS_TOOL_DEFS/.test(mcpSrv) &&
    /filterSafeTools/.test(mcpSrv) &&
    /privacyHealthPayload/.test(mcpSrv)
);
check('mcpVirtualPaths', /\/workspace/.test(mcpSrv) && /parseVirtualInput/.test(mcpSrv));
check(
  'mcpGodotCaptureAndDevRun',
  /godot_capture_frames/.test(mcpSrv) &&
    /--write-movie/.test(mcpSrv) &&
    /local_view_image/.test(mcpSrv) &&
    /local_extract_video_frames/.test(mcpSrv) &&
    /local_dev_run/.test(mcpSrv) &&
    /mapVirtualArgs/.test(mcpSrv) &&
    /assertSafeGitArgs/.test(mcpSrv) &&
    /show_window|showWindow/.test(mcpSrv) &&
    /stripImageMetadata/.test(mcpSrv)
);
check(
  'mcpPrivacyNegativesNoDesktopCapture',
  /BLOCKED_TOOL_NAMES/.test(privacyShield) &&
    /mac_screen_capture/.test(privacyShield) &&
    !/SAFE_META_TOOLS[\s\S]{0,200}mac_screen_capture/.test(privacyShield) &&
    /严禁 push\/fetch\/pull\/clone\/remote\/config\/credential|禁止的 git 子命令/.test(mcpSrv) &&
    /绝不截|非桌面截图|禁止用于桌面/.test(mcpSrv)
);
check(
  'mcpGuideMentionsVisualDev',
  (() => {
    const sj = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
    return (
      /local_view_image/.test(sj) &&
      /godot_capture_frames/.test(sj) &&
      /local_dev_run/.test(sj) &&
      /local_job_start/.test(sj) &&
      /exclusive_tag/.test(sj) &&
      /buildLocalMcpGuideMarkdown/.test(sj)
    );
  })()
);
check(
  'mcpLocalJobToolsWhitelisted',
  /local_job_start/.test(privacyShield) &&
    /local_job_status/.test(privacyShield) &&
    /local_job_stop/.test(privacyShield) &&
    /SAFE_META_TOOLS\s*=\s*\[[^\]]*local_job_start[^\]]*local_job_stop/.test(privacyShield) &&
    !/SAFE_META_TOOLS\s*=\s*\[[^\]]*capture_screen/.test(privacyShield) &&
    /local_job_start/.test(mcpSrv) &&
    /local_job_status/.test(mcpSrv) &&
    /local_job_stop/.test(mcpSrv) &&
    /exclusive_tag/.test(mcpSrv) &&
    /createLocalJobManager|local-jobs/.test(mcpSrv) &&
    /Math\.min\(50,\s*Math\.max\(20,\s*Number\(args\.timeout_sec\)/.test(mcpSrv)
);
const localJobsSrc = fs.readFileSync(path.join(root, 'mcp-server/local-jobs.js'), 'utf8');
check(
  'mcpSkipFramesMax3600',
  /maximum:\s*3600/.test(mcpSrv) &&
    /skipFrames\s*>\s*3600/.test(mcpSrv) &&
    /skipFrames\s*>\s*3600/.test(localJobsSrc) &&
    !/skipFrames\s*>\s*600\b/.test(mcpSrv) &&
    !/skipFrames\s*>\s*600\b/.test(localJobsSrc)
);
check(
  'mcpSyncToolsTimeoutCap50',
  /syncToolTimeoutMs/.test(mcpSrv) &&
    /appendSyncTimedOutHint/.test(mcpSrv) &&
    /SYNC_TOOL_TIMEOUT_HINT/.test(mcpSrv) &&
    /Math\.min\(50,\s*Math\.max\(/.test(mcpSrv) &&
    /local_job_start\(kind=/.test(mcpSrv) &&
    /The operation timed out/.test(mcpSrv)
);
check(
  'mcpGuideLongJobsViaLocalJobStart',
  (() => {
    const sj = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
    return (
      /buildLocalMcpGuideMarkdown/.test(sj) &&
      /批量删文件/.test(sj) &&
      /local_job_start\(kind=\\'dev\\'|\\'godot_cli\\'|\\'godot_capture\\'\)/.test(sj) &&
      /硬上限 50s/.test(sj)
    );
  })()
);
// Background job manager wired to the real production path/tool guards (extracted from mcp-server/server.js).
async function runLocalJobChecks() {
  const assert = require('node:assert/strict');
  const vm = require('node:vm');
  const { createLocalJobManager, MAX_WAIT_SEC, HARD_MAX_DURATION_SEC, MAX_JOBS } = require(path.join(root, 'mcp-server/local-jobs'));
  const privacy = require(path.join(root, 'mcp-server/privacy-shield'));
  const source = fs.readFileSync(path.join(root, 'mcp-server/server.js'), 'utf8');
  const fixtureDir = fs.mkdtempSync(path.join(selfcheckHome, 'jobs-'));
  const outsideDir = fs.mkdtempSync(path.join(selfcheckHome, 'jobs-outside-'));
  const roots = [{ rawPath: fixtureDir, realPath: fixtureDir, role: 'workspace', virtual: '/workspace' }];
  const ctx = {
    fs, path, privacy, process, Set,
    getAuthorizedLocalRoots: () => roots,
    getActiveWorkDir: () => fixtureDir,
    mapRemotePrefixToRelative: () => null,
    isPathWithinRoot: privacy.isPathWithinRoot,
  };
  const grab = (re, label) => {
    const m = source.match(re);
    assert.ok(m, 'Missing production helper: ' + label);
    return m[0];
  };
  const fn = (name) => grab(new RegExp('^function ' + name + '\\([^]*?^}', 'm'), name);
  vm.createContext(ctx);
  vm.runInContext([
    grab(/^const GIT_ALLOWED_SUBCOMMANDS = [^]*?;$/m, 'GIT_ALLOWED_SUBCOMMANDS'),
    grab(/^const GIT_DENIED_SUBCOMMANDS = [^]*?;$/m, 'GIT_DENIED_SUBCOMMANDS'),
    ...['resolveAuthorizedLocalPath', 'mapCliPathArg', 'resolveAuthorizedCwd',
      'assertSafeGitArgs', 'assertSafeFfmpegArgs', 'assertSafeDotnetArgs'].map(fn),
    'this.__h = { resolveAuthorizedLocalPath, mapCliPathArg, resolveAuthorizedCwd, assertSafeGitArgs, assertSafeFfmpegArgs, assertSafeDotnetArgs };',
  ].join('\n'), ctx);
  const h = ctx.__h;
  const mgr = createLocalJobManager({
    privacy,
    ...h,
    resolveGodotBin: () => process.execPath,
    resolveBlenderBin: () => process.execPath,
    resolveDevBin: (k) => {
      if (['python', 'git', 'node', 'ffmpeg', 'dotnet'].includes(k)) return process.execPath;
      throw new Error('bad tool');
    },
    getAuthorizedLocalRoots: () => roots,
    loadScaledImageContent: async () => ({ type: 'image', data: '', mimeType: 'image/png' }),
  });
  try {
    assert.equal(MAX_WAIT_SEC, 25);
    assert.equal(HARD_MAX_DURATION_SEC, 900);
    assert.equal(MAX_JOBS, 20);

    const sleeper = path.join(fixtureDir, 'sleep.js');
    fs.writeFileSync(sleeper, 'setTimeout(()=>{}, 15000)');
    const t0 = Date.now();
    const j1 = await mgr.start({ kind: 'dev', dev_tool: 'node', args: ['/workspace/sleep.js'], exclusive_tag: 'godot', max_duration_sec: 30, wait_sec: 0 });
    assert.ok(Date.now() - t0 < 2000, 'local_job_start must return promptly');
    assert.equal(j1.state, 'running');
    assert.ok(/^job_/.test(j1.job_id));
    const j2 = await mgr.start({ kind: 'dev', dev_tool: 'node', args: ['/workspace/sleep.js'], exclusive_tag: 'godot', wait_sec: 0 });
    assert.equal(j2.reused, true);
    assert.equal(j2.job_id, j1.job_id);
    assert.equal(typeof j2.elapsedSec, 'number');
    const list = await mgr.status({});
    assert.equal(list.jobs.filter((j) => j.state === 'running').length, 1, 'exclusive_tag must not spawn a second process');
    check('localJobExclusiveTag', true);

    const tw = Date.now();
    const st = await mgr.status({ job_id: j1.job_id, wait_sec: 1 });
    assert.ok(Date.now() - tw >= 900 && st.state === 'running', 'wait_sec waits then returns running');
    const stop = mgr.stop({ job_id: j1.job_id });
    assert.equal(stop.state, 'stopping');
    const stopped = await mgr.status({ job_id: j1.job_id, wait_sec: 8 });
    assert.equal(stopped.state, 'stopped', 'local_job_stop must kill the process tree');
    const missing = await mgr.status({ job_id: 'job_nope' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'job_not_found');
    check('localJobStatusWaitAndStop', true);

    const leak = path.join(fixtureDir, 'leak.js');
    fs.writeFileSync(leak, `console.log(${JSON.stringify('at ' + fixtureDir + ' done')}); process.exit(3)`);
    const j3 = await mgr.start({ kind: 'dev', dev_tool: 'node', args: ['/workspace/leak.js'], wait_sec: 0 });
    const t3 = Date.now();
    const s3 = await mgr.status({ job_id: j3.job_id, wait_sec: 25 });
    assert.ok(Date.now() - t3 < 8000, 'wait_sec returns early when job finishes');
    assert.equal(s3.state, 'failed');
    assert.equal(s3.exitCode, 3);
    assert.ok(/done/.test(s3.stdoutTail) && !s3.stdoutTail.includes(fixtureDir), 'stdoutTail must be strict-sanitized');
    check('localJobEarlyReturnSanitized', true);

    fs.writeFileSync(path.join(fixtureDir, 'report.txt'), 'abc');
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'x');
    const w = await mgr.status({
      watch_paths: ['/workspace/report.txt', '/workspace/not_yet.txt', '/workspace/.ssh/id_rsa',
        '/workspace/../outside.txt', path.join(outsideDir, 'secret.txt')],
    });
    const [wOk, wMissing, wSsh, wTrav, wOut] = w.watchResults;
    assert.equal(wOk.exists, true);
    assert.equal(wOk.size, 3);
    assert.ok(!JSON.stringify(wOk).includes(fixtureDir), 'watch path must stay virtual');
    assert.equal(wMissing.exists, false);
    assert.ok(!wMissing.blocked);
    for (const b of [wSsh, wTrav, wOut]) {
      assert.equal(b.exists, false);
      assert.equal(b.blocked, true);
      assert.ok(!JSON.stringify(b).includes(outsideDir));
    }
    check('localJobWatchPathsSafe', true);

    await assert.rejects(() => mgr.start({ kind: 'dev', dev_tool: 'git', args: ['push', 'origin', 'main'] }), /push/);
    await assert.rejects(() => mgr.start({ kind: 'dev', dev_tool: 'git', args: ['-c', 'core.sshCommand=x', 'status'] }), /-c/);
    await assert.rejects(() => mgr.start({ kind: 'dev', dev_tool: 'ffmpeg', args: ['-f', 'gdigrab', '-i', 'desktop', 'out.mp4'] }), /Forbidden/);
    await assert.rejects(() => mgr.start({ kind: 'dev', dev_tool: 'dotnet', args: ['run'] }), /Forbidden/);
    await assert.rejects(() => mgr.start({ kind: 'dev', dev_tool: 'bash', args: ['-c', 'id'] }), /bad tool/);
    await assert.rejects(() => mgr.start({ kind: 'shell', args: ['id'] }), /不支持的 kind/);
    await assert.rejects(() => mgr.start({ kind: 'dev', dev_tool: 'node', args: ['/workspace/.ssh/id_rsa'] }), /\.ssh/);
    await assert.rejects(() => mgr.start({ kind: 'godot_cli', args: ['--path', '/workspace'], cwd: outsideDir }), /拒绝|授权|denied/i);
    check('localJobDevGuards', true);
  } catch (e) {
    check('localJobRuntimeGuards', false, e && e.stack ? e.stack : String(e));
  } finally {
    mgr.cleanupAll();
    for (const d of [fixtureDir, outsideDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* */ }
    }
  }
}
const localJobChecks = runLocalJobChecks();

const updates = fs.readFileSync(path.join(root, 'server/public/updates.html'), 'utf8');
check('updatesPageCore', /\/api\/updates\/overview/.test(updates) && /\/api\/updates\/check/.test(updates) && /\/api\/updates\/upgrade/.test(updates));
check('updatesToolsAndUpstream', /btnUpgradeAll/.test(updates) && /btnSyncAllRules/.test(updates) && /upstreamPanel/.test(updates) && /data-tool-id|data-sync-id/.test(updates));
check(
  'fridayDualCardsPresent',
  /id="cardFridayWorkbench"/.test(home) &&
    /id="cardCloudcliWorkbench"/.test(home) &&
    /id="btnLaunchWorkbench"/.test(home) &&
    /id="fridayPrefBar"/.test(home) &&
    /id="cardFridayUpdates"/.test(updates) &&
    /\/api\/friday\/status/.test(home) &&
    /\/api\/friday\/status/.test(updates)
);
check(
  'updatesPerItemProgressQueue',
  /itemStates/.test(updates) &&
    /function runJobs/.test(updates) &&
    /setItemState/.test(updates) &&
    /排队中…|Queued…/.test(updates) &&
    /排队等待中 \(待执行\)|Queued \(waiting\)/.test(updates) &&
    /item-progress/.test(updates) &&
    /batch-progress|batchProgress/.test(updates) &&
    /is-queued/.test(updates) &&
    /is-running/.test(updates) &&
    /is-done/.test(updates) &&
    /is-error/.test(updates) &&
    /collectPendingUpdateJobs/.test(updates) &&
    /collectAllRuleJobs/.test(updates) &&
    /target:\s*'rules'/.test(updates) &&
    /ids:\s*\[/.test(updates) &&
    /已完成 ✓|Done ✓/.test(updates) &&
    /更新中…|Updating…/.test(updates) &&
    /同步中…|Syncing…/.test(updates)
);

const tools = fs.readFileSync(path.join(root, 'server/public/tools.html'), 'utf8');
check('toolsUpstreamMovedOut', !/id="upstreamPanel"|id="btnUpCheck"/.test(tools) && /\/updates\.html/.test(tools));

const more = fs.readFileSync(path.join(root, 'server/public/more.html'), 'utf8');
check('moreNoDupWorkbench', !/data-open-workbench/.test(more));

const monitor = fs.readFileSync(path.join(root, 'server/public/monitor.html'), 'utf8');
check('monitorClean', /btnScan/.test(monitor) && !/btnClear/.test(monitor));

const maintain = fs.readFileSync(path.join(root, 'server/public/maintain.html'), 'utf8');
check('maintainClean', /btnRdpFwd/.test(maintain) && !/id="antiBan"|id="btnSsh"|id="btnCloudFwd"/.test(maintain));

check('welcomeNoDupWb', !/data-open-workbench/.test(welcome));
check('wizardNoDupWb', !/data-open-workbench/.test(fs.readFileSync(path.join(root, 'server/public/wizard.html'), 'utf8')));

const shellCss = fs.readFileSync(path.join(root, 'server/public/claudebridge-shell.css'), 'utf8');
check('shellCompact', /takt-compact|--takt-bg/.test(shellCss) && /#1f1f1f|#090b10/.test(shellCss) && /::-webkit-scrollbar-thumb/.test(shellCss));
check('shellHideAppnav', (/html\.in-webview nav\.appnav|html\.takt-shell nav\.appnav/.test(shellCss)) && /display:none !important/.test(shellCss));
const shellJsFile = fs.readFileSync(path.join(root, 'server/public/claudebridge-shell.js'), 'utf8');
check('shellJsInWebview', /in-webview/.test(shellJsFile) && /chrome\.webview/.test(shellJsFile));
check('prefsHealBroken', /pruneExtraDirLinks/.test(prefsJs) && /isBrokenLink/.test(prefsJs));

const openWorkbench = fs.readFileSync(path.join(root, 'server/public/claudebridge-open-workbench.js'), 'utf8');
check('shellDetectWebview', /chrome\.webview/.test(openWorkbench) && /in-webview|takt-shell/.test(openWorkbench));

const mainForm = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/MainForm.cs'), 'utf8');
check('shellEnsure', /\/api\/cloudcli\/ensure/.test(mainForm));
check('shellCloudCliUrl', /IsCloudCliUrl/.test(mainForm) && /127\.0\.0\.1:3001/.test(mainForm));
check('shellManualLaunchNoAutoDirect', !/TryAutoDirectWorkbenchAsync/.test(mainForm) && /EnterDailyModeAsync\(st, openBrowser: false\)/.test(mainForm));
check('shellNoRefreshSidebarBtn', !/NavBtn\("刷新"|LaunchWorkbenchBtn/.test(mainForm));
check('shellUpdatesNavAndBadge', /updates\.html/.test(mainForm) && /_pendingUpdatesCount/.test(mainForm) && /takt-updates-count/.test(mainForm));
check('shellBridgeNav', /\/bridge\.html/.test(mainForm) && /"bridge"/.test(mainForm));
check('shellTrayNotify', /NotifyIcon/.test(mainForm) && /HideToTray/.test(mainForm) && /ShowFromTray/.test(mainForm));
check(
  'shellCloseActionPrompt',
  /ReadCloseAction\(\)/.test(mainForm) &&
    /ShowCloseActionDialog\(this\)/.test(mainForm) &&
    /PersistCloseAction\("tray"\)/.test(mainForm) &&
    /PersistCloseAction\("exit"\)/.test(mainForm) &&
    /CloseReason\.UserClosing/.test(mainForm)
);
check(
  'shellMinimizeToTrayGuarded',
  /_shownOnce \|\| _restoringFromTray \|\| _forceExit\) return;/.test(mainForm) &&
    /WindowState == FormWindowState\.Minimized\)\s*HideToTray\(\)/.test(mainForm) &&
    !/ShowInTaskbar\s*=/.test(
      (mainForm.match(/void HideToTray\(\)[\s\S]*?bool WizardBusyBlocks\(/) || [''])[0]
    ) &&
    /void HideToTray\(\)[\s\S]*?bool WizardBusyBlocks\(/.test(mainForm)
);
check('shellTrayMenu', /打开 CloudCLI 工作台/.test(mainForm) && /显示桌面管家/.test(mainForm) && /退出云桥台/.test(mainForm));
{
  const appI18nCsPath = path.join(root, 'winapp/ClaudeBridge/AppI18n.cs');
  const appI18nCs = fs.existsSync(appI18nCsPath) ? fs.readFileSync(appI18nCsPath, 'utf8') : '';
  check(
    'winappI18nSupport',
    /class AppI18n|static class AppI18n/.test(appI18nCs) ||
      (/AppI18n\.T\(/.test(mainForm) && /退出云桥台/.test(mainForm))
  );
}
check('shellSingleFlightWebView', /_webviewInitTask/.test(mainForm) && /EnsureWebViewCoreAsync/.test(mainForm) && /HasConfiguredWorkbenchOnDisk/.test(mainForm));
const trayPopupCs = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/TrayPopupForm.cs'), 'utf8');
check(
  'trayCompactFlyout',
  /class TrayPopupForm/.test(trayPopupCs) &&
    /const int PopupWidth = 260;/.test(trayPopupCs) &&
    /ClientSize = new Size\(PopupWidth, HeaderH \+ InfoH \+ InfoGap \+ ActionRowH \+ FooterGap \+ FooterH \+ ChromeV\);/.test(trayPopupCs) &&
    /const int HeaderH = 26;/.test(trayPopupCs) &&
    /const int InfoH = 76;/.test(trayPopupCs) &&
    /const int InfoGap = 10;/.test(trayPopupCs) &&
    /const int ActionRowH = 32;/.test(trayPopupCs) &&
    /const int FooterGap = 8;/.test(trayPopupCs) &&
    /const int FooterH = 18;/.test(trayPopupCs) &&
    /const int ChromeV = 24;/.test(trayPopupCs) &&
    !/\b_btnWork\b/.test(trayPopupCs) &&
    !/\b_btnFriday\b/.test(trayPopupCs) &&
    !/TrayOpenFriday/.test(trayPopupCs) &&
    /ShowTrayPopup/.test(mainForm)
);
const programCs = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/Program.cs'), 'utf8');
check('shellWakeEvent', /WakeEventName/.test(programCs) && /TrySignalWakeExisting/.test(programCs));
const csprojText = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/ClaudeBridge.csproj'), 'utf8');
const appIconCs = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/AppIcon.cs'), 'utf8');
check(
  'shellAppAndTaskbarIcon',
  fs.existsSync(path.join(root, 'winapp/ClaudeBridge/Assets/claudebridge.ico')) &&
    fs.existsSync(path.join(root, 'server/public/favicon.ico')) &&
    fs.existsSync(path.join(root, 'server/public/claudebridge-icon.svg')) &&
    /<ApplicationIcon>Assets\\claudebridge\.ico<\/ApplicationIcon>/.test(csprojText) &&
    /ClaudeBridge\.app\.ico/.test(csprojText + appIconCs) &&
    /ClaudeBridge\.Workbench\.Desktop/.test(appIconCs) &&
    /SetCurrentProcessExplicitAppUserModelID/.test(appIconCs) &&
    /WmSetIcon/.test(appIconCs) &&
    /ShowInTaskbar\s*=\s*true/.test(mainForm) &&
    /AppIcon\.ApplyToWindow/.test(mainForm)
);
const taktIconSvg = fs.readFileSync(path.join(root, 'server/public/claudebridge-icon.svg'), 'utf8');
check(
  'shellSidebarGraphicBrandMark',
  /_brandMarkBmp/.test(mainForm) &&
    /AppIcon\.LoadCaptionBitmap\s*\(/.test(mainForm) &&
    !/TextRenderer\.DrawText[\s\S]{0,120}桥/.test(mainForm) &&
    /viewBox=["']0 0 256 256["']/.test(taktIconSvg) &&
    /#0A101D/.test(taktIconSvg) &&
    /#15223B/.test(taktIconSvg) &&
    /#7AC0FF|#7EC8FF/.test(taktIconSvg) &&
    /#4FF0D0/.test(taktIconSvg) &&
    /#5CE69A/.test(taktIconSvg) &&
    !/>[\s]*桥[\s]*</.test(taktIconSvg) &&
    !/<text[\s>]/.test(taktIconSvg)
);

const svc = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/ServiceManager.cs'), 'utf8');
check('shellPrefix1817', /LAYOUT-20261118-/.test(svc));
check('shellExactVersion', /LAYOUT-20261118-redesign-v3/.test(svc));
check('shellSoftRestart', /RestartServicesForUpgrade/.test(svc) && /RequiredUiAssetsVersionExact/.test(svc));

const envDesktop = fs.readFileSync(path.join(root, 'server/env-desktop.js'), 'utf8');
check('envDesktopPort3101AndTools', /3101/.test(envDesktop) && /projects_sync\.py/.test(envDesktop) && /buildRemoteToolsInspectScript/.test(envDesktop) && /buildCloudCliUpgradeScript/.test(envDesktop));
check(
  'envDesktopVpsDiskPruneHelpers',
  /function buildPruneOldClaudeVersionsSnippet/.test(envDesktop) &&
    /function buildVpsDiskProbeScript/.test(envDesktop) &&
    /function buildVpsSafeCacheCleanupScript/.test(envDesktop) &&
    /TAKT_VPS_DISK_JSON/.test(envDesktop) &&
    /TAKT_VPS_DISK_CLEANUP_JSON/.test(envDesktop) &&
    /readlink -f "\$HOME\/\.local\/bin\/claude"/.test(envDesktop) &&
    /\.local\/share\/claude\/versions/.test(envDesktop) &&
    /rm -rf "\$HOME\/\.npm\/_cacache"/.test(envDesktop) &&
    /journalctl",\s*"--vacuum-size=(?:40|80)M"|journalctl --vacuum-size=(?:40|80)M/.test(envDesktop) &&
    /"apt-get",\s*"clean"|apt-get clean/.test(envDesktop) &&
    /buildPruneOldClaudeVersionsSnippet\(\)/.test(envDesktop) &&
    /CLAUDE_PRUNE_DONE|CLOUDCLI_PRUNE_DONE/.test(envDesktop) &&
    /buildPruneOldClaudeVersionsSnippet,/.test(envDesktop) &&
    /buildVpsDiskProbeScript,/.test(envDesktop) &&
    /buildVpsSafeCacheCleanupScript,/.test(envDesktop)
);

check('welcomeCompact', /takt-welcome/.test(welcome) && /#0a0c10/.test(welcome));
const wizard = fs.readFileSync(path.join(root, 'server/public/wizard.html'), 'utf8');
check('wizardCompact', /takt-wizard/.test(wizard) && /#0a0c10/.test(wizard));

const serverJs = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
check('pickFolderApi', /\/api\/pick-folder/.test(serverJs) && /FolderBrowserDialog/.test(serverJs));
check('updatesRoutesApi', /\/api\/updates\/overview/.test(serverJs) && /\/api\/updates\/check/.test(serverJs) && /\/api\/updates\/upgrade/.test(serverJs));
check(
  'serverVpsDiskRoutes',
  /\/api\/vps\/disk/.test(serverJs) &&
    /\/api\/vps\/disk-cleanup/.test(serverJs) &&
    /buildVpsDiskProbeScript/.test(serverJs) &&
    /buildVpsSafeCacheCleanupScript/.test(serverJs) &&
    /parseTaggedJsonMarker/.test(serverJs) &&
    /TAKT_VPS_DISK_JSON/.test(serverJs) &&
    /TAKT_VPS_DISK_CLEANUP_JSON/.test(serverJs) &&
    /_vpsDiskCache/.test(serverJs)
);
check(
  'vpsDiskGuardManualUiAndApi',
  /function buildVpsDiskGuardInspectScript/.test(envDesktop) &&
    /function buildVpsDiskGuardApplyScript/.test(envDesktop) &&
    /buildVpsDiskGuardInspectScript,/.test(envDesktop) &&
    /buildVpsDiskGuardApplyScript,/.test(envDesktop) &&
    /TAKT_VPS_DISK_GUARD_STATUS_JSON/.test(envDesktop) &&
    /TAKT_VPS_DISK_GUARD_APPLY_JSON/.test(envDesktop) &&
    /90-claudebridge-cap\.conf/.test(envDesktop) &&
    /claudebridge-prune-claude/.test(envDesktop) &&
    /print \$2, \$3, \$4, \$5/.test(envDesktop) &&
    !/print \$2\\" \\"\$3\\" \\"\$4\\" \\"\$5/.test(envDesktop) &&
    /\/var\/log\/xray\/error\.log/.test(envDesktop) &&
    /\/api\/vps\/disk-guard\/status/.test(serverJs) &&
    /\/api\/vps\/disk-guard\/apply/.test(serverJs) &&
    /buildVpsDiskGuardInspectScript/.test(serverJs) &&
    /buildVpsDiskGuardApplyScript/.test(serverJs) &&
    /id="diskGuardPanel"/.test(maintain) &&
    /id="btnDgApplyAll"/.test(maintain) &&
    /id="btnDgApplyJournal"/.test(maintain) &&
    /id="btnDgApplyLogrotate"/.test(maintain) &&
    /id="btnDgApplyCron"/.test(maintain) &&
    /setDiskGuardBusy/.test(maintain) &&
    /id="linkDiskGuard"/.test(home) &&
    /maintain\.html#diskGuard/.test(home)
);
check('bridgeCleanup', /stopManagedProcesses|ensureCleanupHooks/.test(bridge));
check('bridgeMcpReconnect', /startMcpReconnectWatchdog/.test(bridge) && /stopMcpReconnectWatchdog/.test(bridge));
check('serverTunnelCache', /invalidateExternalSshReverseTunnelCache/.test(serverJs) && /EXT_SSH_TUNNEL_TTL_MS|_extSshTunnelCache/.test(serverJs));
check('serverPrivacyInDashboard', /privacyShield/.test(serverJs) && /TAKT-LOCAL-MCP-GUIDE-START/.test(serverJs) && /local_chats_list/.test(serverJs));
check('serverVirtualGuide', /\/workspace/.test(serverJs) && /local_chats_search/.test(serverJs));

const mount = fs.readFileSync(path.join(root, 'server/claude-chats-mount.js'), 'utf8');
check('chatsRootMutable', /function setChatsRoot/.test(mount) && /function getChatsRoot/.test(mount));
check('chatsListSessions', /listLocalChatSessions/.test(mount) && /\.ssh/.test(mount));
check('serverChatsSyncApi', /syncVpsChatsToLocalAsync/.test(serverJs) && /\/api\/claude-chats\/sync/.test(serverJs + vpsChatsRoutesSrc) && /scheduleChatsSyncBackground/.test(serverJs));
check('serverTunnelCacheTopLevel', /Module-level SSH reverse-tunnel probe cache/.test(serverJs) || /must NOT live inside createServer/.test(serverJs));
check('serverClaudeUsageRoute', /\/api\/claude\/usage/.test(serverJs) && /claudeUsage\.fetchClaudeUsage|require\('\.\/claude-usage'\)/.test(serverJs));
const claudeModelsFilter = require(path.join(root, 'server/claude-models-filter'));
{
  const uiPrefsSrc = fs.readFileSync(path.join(root, 'server/ui-prefs.js'), 'utf8');
  const quotaProxySrc = fs.readFileSync(path.join(root, 'integrations/cloudcli/cloudcli-quota-proxy.js'), 'utf8');
  const vpsPublicProxySrc = fs.readFileSync(path.join(root, 'server/vps-public-proxy.js'), 'utf8');
  const mockSupported = [
    { value: 'default', resolvedModel: 'claude-opus-5-5' },
    { value: 'opus', resolvedModel: 'claude-opus-5-5' },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5' },
    { value: 'fable', resolvedModel: 'claude-fable-5-2' },
    { value: 'haiku', resolvedModel: 'claude-haiku-5-5' },
    { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1' },
    { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001' },
    { value: 'claude-sonnet-5', resolvedModel: 'claude-sonnet-5' },
    { value: 'claude-opus-5', resolvedModel: 'claude-opus-5' },
    { value: 'claude-fable-5', resolvedModel: 'claude-fable-5' },
    { value: 'claude-opus-4-8', resolvedModel: 'claude-opus-4-8' },
    { value: 'claude-opus-4-7', resolvedModel: 'claude-opus-4-7' },
    { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6' },
    { value: 'claude-sonnet-4-6', resolvedModel: 'claude-sonnet-4-6' },
  ];
  const mockUpstream = {
    success: true,
    data: {
      provider: 'claude',
      models: {
        OPTIONS: [
          { value: 'best', label: 'Best available', isCustom: false },
          { value: 'fable', label: 'Fable', isCustom: false },
          { value: 'sonnet', label: 'Sonnet', isCustom: false },
          { value: 'sonnet[1m]', label: 'Sonnet (1M context)', isCustom: false },
          { value: 'opus', label: 'Opus', isCustom: false },
          { value: 'opus[1m]', label: 'Opus (1M context)', isCustom: false },
          { value: 'haiku', label: 'Haiku', isCustom: false },
          { value: 'opusplan', label: 'Opus Plan', isCustom: false },
          { value: 'claude-fable-5-2', label: 'Fable 5.2', isCustom: false },
          { value: 'claude-fable-5-1', label: 'Fable 5.1', isCustom: false },
          { value: 'claude-fable-5', label: 'Fable 5', isCustom: false },
          { value: 'claude-opus-5-5', label: 'Opus 5.5', isCustom: false },
          { value: 'claude-opus-5', label: 'Opus 5', isCustom: false },
          { value: 'claude-opus-4-8', label: 'Opus 4.8', isCustom: false },
          { value: 'claude-opus-4-7', label: 'Opus 4.7', isCustom: false },
          { value: 'claude-opus-4-6', label: 'Opus 4.6', isCustom: false },
          { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5', isCustom: false },
          { value: 'claude-sonnet-5', label: 'Sonnet 5', isCustom: false },
          { value: 'claude-sonnet-4-6', label: 'Sonnet 4.6', isCustom: false },
          { value: 'claude-haiku-5-5', label: 'Haiku 5.5', isCustom: false },
          { value: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5', isCustom: false },
          { value: 'my-custom-gateway-model', label: 'My Custom', isCustom: true },
        ],
        DEFAULT: 'best',
        CUSTOM_MODELS_ONLY: false,
      },
    },
  };
  const coreOnly = claudeModelsFilter.filterClaudeModelsPayload(mockUpstream, mockSupported, { showLegacy: false });
  const coreOpts = coreOnly.data.models.OPTIONS.map((o) => o.value);
  const withLegacy = claudeModelsFilter.filterClaudeModelsPayload(mockUpstream, mockSupported, { showLegacy: true });
  const legacyOpts = withLegacy.data.models.OPTIONS.map((o) => o.value);
  const passthrough = claudeModelsFilter.filterClaudeModelsPayload(mockUpstream, null, { showLegacy: false });
  const coreNoCredits = claudeModelsFilter.filterClaudeModelsPayload(mockUpstream, mockSupported, { showLegacy: false, hideCreditsOnly: true });
  const coreNoCreditsOpts = coreNoCredits.data.models.OPTIONS.map((o) => o.value);
  const legacyNoCredits = claudeModelsFilter.filterClaudeModelsPayload(mockUpstream, mockSupported, { showLegacy: true, hideCreditsOnly: true });
  const legacyNoCreditsOpts = legacyNoCredits.data.models.OPTIONS.map((o) => o.value);
  const parsedMeta = claudeModelsFilter.parseSupportedModelsMeta(
    'log\nTAKT_CLAUDE_MODELS_META:{"overageModels":["Fable 5.2"],"creditsOnlyTiers":["pro"],"extraUsageDisabledReason":"org_level_disabled"}\ndone'
  );
  const mockSupportedWithEffort = [
    { value: 'default', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'opus', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'haiku', resolvedModel: 'claude-haiku-5-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'claude-opus-4-6', resolvedModel: 'claude-opus-4-6', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
    { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001' },
  ];
  const mockUpstreamWithOverdeclaredEffort = {
    success: true,
    data: {
      provider: 'claude',
      models: {
        OPTIONS: [
          {
            value: 'claude-opus-5-5',
            label: 'Opus 5.5',
            isCustom: false,
            effort: {
              default: 'medium',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }, { value: 'ultracode' }],
            },
          },
          {
            value: 'claude-sonnet-5-5',
            label: 'Sonnet 5.5',
            isCustom: false,
            effort: {
              default: 'medium',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }, { value: 'ultracode' }],
            },
          },
          {
            value: 'claude-haiku-5-5',
            label: 'Haiku 5.5',
            isCustom: false,
            effort: {
              default: 'medium',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }, { value: 'ultracode' }],
            },
          },
          {
            value: 'claude-opus-4-6',
            label: 'Opus 4.6',
            isCustom: false,
            effort: {
              default: 'high',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }, { value: 'max' }, { value: 'ultracode' }],
            },
          },
          {
            value: 'claude-haiku-4-5-20251001',
            label: 'Haiku 4.5',
            isCustom: false,
            effort: {
              default: 'medium',
              values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
            },
          },
          {
            value: 'custom-effort-model',
            label: 'Custom Effort',
            isCustom: true,
            effort: {
              default: 'low',
              values: [{ value: 'low' }, { value: 'high' }],
            },
          },
        ],
        DEFAULT: 'claude-opus-5-5',
        CUSTOM_MODELS_ONLY: false,
      },
    },
  };
  const reconciledLegacy = claudeModelsFilter.filterClaudeModelsPayload(
    mockUpstreamWithOverdeclaredEffort,
    mockSupportedWithEffort,
    { showLegacy: true }
  );
  const reconciledOpts = reconciledLegacy.data.models.OPTIONS;
  const reconciledMap = Object.fromEntries(reconciledOpts.map((o) => [o.value, o]));
  const effortValsOf = (o) => ((o && o.effort && Array.isArray(o.effort.values)) ? o.effort.values.map((v) => v.value).join(',') : '');
  const effortSummary = claudeModelsFilter.summarizeSupportedModels(mockSupportedWithEffort);
  let creditsFilterOk = false;
  const prevHideCreditsEnv = process.env.TAKT_HIDE_CREDITS_ONLY;
  try {
    delete process.env.TAKT_HIDE_CREDITS_ONLY;
    const defaultShowAll = claudeModelsFilter.shouldHideCreditsOnlyModels({ account: { authType: 'oauth', subscription: 'pro' }, windows: { extraUsage: { isEnabled: false } } }) === false;
    process.env.TAKT_HIDE_CREDITS_ONLY = '1';
    const optInHideCredits =
      claudeModelsFilter.shouldHideCreditsOnlyModels({ account: { authType: 'oauth', subscription: 'pro' }, windows: { extraUsage: { isEnabled: false } } }) === true &&
      claudeModelsFilter.shouldHideCreditsOnlyModels({ account: { authType: 'oauth', subscription: 'pro' }, windows: { extraUsage: { isEnabled: true } } }) === false &&
      claudeModelsFilter.shouldHideCreditsOnlyModels({ account: { authType: 'api_key' }, windows: { extraUsage: { isEnabled: false } } }) === false &&
      claudeModelsFilter.shouldHideCreditsOnlyModels(null, { extraUsageDisabledReason: 'org_level_disabled' }) === true;
    creditsFilterOk = defaultShowAll && optInHideCredits;
  } finally {
    if (prevHideCreditsEnv === undefined) delete process.env.TAKT_HIDE_CREDITS_ONLY;
    else process.env.TAKT_HIDE_CREDITS_ONLY = prevHideCreditsEnv;
  }
  check(
    'claudeModelsFilterCore',
    JSON.stringify(coreOpts) === JSON.stringify(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'my-custom-gateway-model']) &&
      coreOnly.data.models.DEFAULT === 'claude-opus-5-5' &&
      !coreOpts.includes('best') &&
      !coreOpts.includes('opusplan') &&
      !coreOpts.includes('sonnet[1m]') &&
      !coreOpts.includes('opus[1m]') &&
      legacyOpts.length === 14 &&
      legacyOpts.includes('claude-opus-4-6') &&
      !legacyOpts.includes('best') &&
      !legacyOpts.includes('opusplan') &&
      JSON.stringify(coreNoCreditsOpts) === JSON.stringify(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'my-custom-gateway-model']) &&
      legacyNoCreditsOpts.length === 11 &&
      !legacyNoCreditsOpts.includes('claude-fable-5-2') &&
      !legacyNoCreditsOpts.includes('claude-fable-5-1') &&
      !legacyNoCreditsOpts.includes('claude-fable-5') &&
      legacyNoCredits.data.models._taktModelFilter.hiddenCreditsCount === 3 &&
      effortValsOf(reconciledMap['claude-opus-5-5']) === 'low,medium,high,xhigh,max' &&
      effortValsOf(reconciledMap['claude-sonnet-5-5']) === 'low,medium,high,xhigh,max' &&
      effortValsOf(reconciledMap['claude-haiku-5-5']) === 'low,medium,high,xhigh,max' &&
      effortValsOf(reconciledMap['claude-opus-4-6']) === 'low,medium,high,max' &&
      reconciledMap['claude-haiku-4-5-20251001'].effort === undefined &&
      effortValsOf(reconciledMap['custom-effort-model']) === 'low,high' &&
      Boolean(effortSummary.modelEfforts && effortSummary.modelEfforts['claude-haiku-4-5-20251001'] && effortSummary.modelEfforts['claude-haiku-4-5-20251001'].supportsEffort === false) &&
      creditsFilterOk &&
      Boolean(parsedMeta && parsedMeta.overageModels[0] === 'Fable 5.2' && parsedMeta.extraUsageDisabledReason === 'org_level_disabled') &&
      passthrough === mockUpstream &&
      /normalizeClaudeModels/.test(uiPrefsSrc) &&
      /filterClaudeModels/.test(quotaProxySrc) &&
      /\/__takt\/claude-models-prefs/.test(quotaProxySrc) &&
      /claude-models-filter/.test(bridge) &&
      /\/__takt\/claude-models-prefs/.test(serverJs + localMediaRoutesSrc) &&
      /\/__takt\/claude-models\/filter/.test(serverJs + localMediaRoutesSrc) &&
      /\/__takt\/claude-models\/filter/.test(vpsPublicProxySrc) &&
      /chkLegacyModels/.test(fs.readFileSync(path.join(root, 'server/public/claudebridge-quota.js'), 'utf8'))
  );
  const quotaWidgetSrc = fs.readFileSync(path.join(root, 'server/public/claudebridge-quota.js'), 'utf8');
  check(
    'codexModelEffortPickerUi',
    /__TAKT_CODEX_PICKER_MOUNTED__/.test(quotaWidgetSrc) &&
      /takt-cx-model/.test(quotaWidgetSrc) &&
      /takt-cx-effort/.test(quotaWidgetSrc) &&
      /takt-cx-slider/.test(quotaWidgetSrc) &&
      /takt-cx-effort-card/.test(quotaWidgetSrc) &&
      /takt-cx-native-hidden/.test(quotaWidgetSrc) &&
      /buildEffortSteps/.test(quotaWidgetSrc) &&
      /__taktRenderSig/.test(quotaWidgetSrc) &&
      /pickCurrentFiber/.test(quotaWidgetSrc) &&
      /findLivePropsFromRoot/.test(quotaWidgetSrc) &&
      !/makeValObjs\([^)]*ultracode/.test(quotaWidgetSrc) &&
      !/rawHasUltra/.test(quotaWidgetSrc) &&
      /resolveModelEffortMeta/.test(quotaWidgetSrc) &&
      /lookupExactBuiltinEffort/.test(quotaWidgetSrc) &&
      /maybeSanitizeUnsupportedEffort/.test(quotaWidgetSrc) &&
      /applyLiveCliEffortConstraint/.test(quotaWidgetSrc) &&
      /isExtraUsageBlocked/.test(quotaWidgetSrc) &&
      /isCreditsOnlyModelOpt/.test(quotaWidgetSrc) &&
      /takt:claude-usage/.test(quotaWidgetSrc) &&
      /maybeAutoRecoverBlockedModel/.test(quotaWidgetSrc) &&
      /onSelectModel/.test(quotaWidgetSrc) &&
      /onSelectEffort/.test(quotaWidgetSrc) &&
      /readLiveProps/.test(quotaWidgetSrc) &&
      /chat-composer-shell/.test(quotaWidgetSrc) &&
      /__TAKT_CLOCK_SKEW_GUARD__/.test(quotaWidgetSrc) &&
      /shiftMessagesPayload/.test(quotaWidgetSrc) &&
      /recordVpsDateSample/.test(quotaWidgetSrc) &&
      !/openEffortPopover/.test(quotaWidgetSrc)
  );

  // —— Probe leak / NOT_INSTALLED self-match regressions (incremental) ——
  const cloudcliBridgeMod = require(path.join(root, 'integrations/cloudcli/cloudcli-bridge'));
  const tunnelDown = cloudcliBridgeMod.classifyCloudcliEnsureFailure({
    error: 'SSH 隧道已尝试拉起但本机回环端口仍无响应。远端服务可能高负载无响应或端口尚未就绪。',
    notInstalled: false,
    remotePortDown: true,
    logTail: 'please install @cloudcli-ai/cloudcli and run takt-cloudcli-start',
  });
  const needInstall = cloudcliBridgeMod.classifyCloudcliEnsureFailure({
    remoteNote: 'CLOUDCLI_NEED_INSTALL missing package',
  });
  const cmdNotFound = cloudcliBridgeMod.classifyCloudcliEnsureFailure({
    remoteNote: 'bash: cloudcli: command not found',
  });
  check(
    'cloudcliNotInstalledNoSelfMatch',
    tunnelDown.errorCode === 'REMOTE_PORT_NOT_LISTENING' &&
      needInstall.errorCode === 'CLOUDCLI_NOT_INSTALLED' &&
      cmdNotFound.errorCode === 'CLOUDCLI_NOT_INSTALLED'
  );

  const probeScript = claudeModelsFilter.buildSupportedModelsProbeScript();
  check(
    'claudeModelsProbeScriptGuards',
    /flock/.test(probeScript) &&
      /timeout -k 3 15/.test(probeScript) &&
      /process\.exit\(0\)/.test(probeScript) &&
      /hardTimer/.test(probeScript) &&
      /\.takt-claude-models-probe\.lock/.test(probeScript) &&
      /promptDone/.test(probeScript) &&
      /stopPrompt/.test(probeScript) &&
      /settingSources/.test(probeScript) &&
      /strict-mcp-config/.test(probeScript)
  );

}

const claudeModelsProbeCooldownCheck = (async () => {
  claudeModelsFilter.resetModelsCacheForTest();
  let remoteProbeCalls = 0;
  const mockWiz = {
    loadState: () => ({ stage: 'done', connection: { host: '10.0.0.1' }, route: 'vps' }),
    runRemoteScript: async () => {
      remoteProbeCalls += 1;
      return { ok: false, output: 'TAKT_CLAUDE_MODELS_ERR:boom' };
    },
  };
  // First call fails and arms cooldown; second must not re-enter remote probe.
  await claudeModelsFilter.getSupportedModelsCached({ force: true, vpsWizard: mockWiz });
  const callsAfterFail = remoteProbeCalls;
  await claudeModelsFilter.getSupportedModelsCached({ force: false, vpsWizard: mockWiz });
  check(
    'claudeModelsProbeCooldown',
    callsAfterFail === 1 &&
      remoteProbeCalls === 1 &&
      Number(claudeModelsFilter.FAILED_PROBE_COOLDOWN_MS) === 60000
  );
  claudeModelsFilter.resetModelsCacheForTest();
})().catch((e) => check('claudeModelsProbeCooldown', false, e && e.stack ? e.stack : String(e)));
check(
  'serverCloudcliRemoteAccessApi',
  /\/api\/cloudcli\/remote-access/.test(serverJs) &&
    /body\.acked\s*!==\s*true|acked !== true/.test(serverJs) &&
    /setRemoteAccessBind/.test(serverJs) &&
    /lanUrls/.test(serverJs) &&
    /tailscaleUrls/.test(serverJs) &&
    /firewallCmd/.test(serverJs) &&
    /notices/.test(serverJs) &&
    /TAKT CloudCLI 3001/.test(serverJs)
);
check(
  'serverAutoSchemeABridge',
  /ensureSavedSchemeAAutoAsync/.test(serverJs) &&
    /syncLocalMcpGuideOnlyOnVpsAsync/.test(serverJs) &&
    /'boot'/.test(serverJs) &&
    /'cloudcli-ensure'/.test(serverJs) &&
    /'cloudcli-open'/.test(serverJs) &&
    /syncLocalMcpGuideOnlyOnVpsAsync\s*\(/.test(serverJs) &&
    !/\bisSavedSchemeA\b/.test(serverJs) &&
    !/\bsyncRemoteClaudeMdGuideAsync\b/.test(serverJs) &&
    !/\bensureSchemeAOnWorkbenchAsync\b/.test(serverJs) &&
    !/\bscheduleSchemeAClaudeMdSync\b/.test(serverJs) &&
    !/\bschemeAEnsure\b/.test(serverJs)
);
check(
  'schemeAHealthRetry',
  /time\.monotonic\(\)/.test(serverJs) &&
    /time\.sleep\(0\.5\)/.test(serverJs) &&
    /health_attempts/.test(serverJs) &&
    /healthAttempts/.test(serverJs) &&
    /remoteHealthAttempts/.test(serverJs) &&
    /timeoutMs:\s*25000/.test(serverJs)
);
check(
  'schemeBDisableScheduledTask',
  /Disable-ScheduledTask/.test(serverJs) &&
    /VPS-LocalProjects-Tunnel/.test(serverJs) &&
    /disabledScheduledTasks/.test(serverJs) &&
    /disabledTasks/.test(serverJs) &&
    !/State -eq 'Running' -and \(\(\$_\.Actions/.test(serverJs)
);
check(
  'schemeBForwardDigitBoundary',
  /\(\?<!\\\\d\)/.test(serverJs) &&
    /\(\?!\\\\d\)/.test(serverJs) &&
    /powershell\|pwsh\|ssh/.test(serverJs)
);
check(
  'schemeABootCleanupSchemeB',
  /async function ensureSavedSchemeAAutoAsync[\s\S]{0,3500}?stopAllSchemeBTunnelsAsync\s*\(/.test(serverJs) &&
    /async function ensureSavedSchemeAAutoAsync[\s\S]{0,3500}?detectExternalSshReverseTunnelAsync\s*\(/.test(serverJs) &&
    /async function ensureSavedSchemeAAutoAsync[\s\S]{0,3500}?sshBridgeStatus\s*\(/.test(serverJs)
);
const mcpServerJs = fs.readFileSync(path.join(root, 'mcp-server/server.js'), 'utf8');
check(
  'mcpHttpNoKeepAliveRace',
  /server\.keepAliveTimeout\s*=\s*120000/.test(mcpServerJs) &&
    /server\.headersTimeout\s*=\s*125000/.test(mcpServerJs) &&
    /server\.requestTimeout\s*=\s*0/.test(mcpServerJs) &&
    /Buffer\.concat\(chunks\)\.toString\(['"]utf8['"]\)/.test(mcpServerJs) &&
    /Connection:\s*['"]close['"]/.test(mcpServerJs) &&
    /TCPKeepAlive=yes/.test(bridge) &&
    /ServerAliveInterval=15/.test(bridge)
);
check(
  'mcpHttpInboundSocketKeepalive',
  /server\.on\(\s*['"]connection['"]\s*,/.test(mcpServerJs) &&
    /setKeepAlive\(\s*true\s*,\s*15000\s*\)/.test(mcpServerJs) &&
    /setNoDelay\(\s*true\s*\)/.test(mcpServerJs) &&
    /setTimeout\(\s*0\s*\)/.test(mcpServerJs)
);
check(
  'mcpTunnelFastReconnectOnExit',
  /scheduleMcpFastReconnect/.test(bridge) &&
    /armSchemeAMcpTunnelReconnect/.test(bridge) &&
    /bindMcpTunnelExitHandlers/.test(bridge) &&
    /Math\.min\((?:15000|cap)/.test(bridge) &&
    /armSchemeAMcpTunnelReconnect/.test(serverJs) &&
    /enableReconnect:\s*true/.test(serverJs)
);
const claudeUsageJs = fs.readFileSync(path.join(root, 'server/claude-usage.js'), 'utf8');
check(
  'claudeUsageModuleCache',
  /_usageCache/.test(claudeUsageJs) &&
    /USAGE_TTL_MS/.test(claudeUsageJs) &&
    /FORCE_COOLDOWN_MS/.test(claudeUsageJs) &&
    /api\/oauth\/usage/.test(claudeUsageJs) &&
    /runRemoteScript/.test(claudeUsageJs) &&
    /maskedEmail/.test(claudeUsageJs) &&
    !/accessToken.*console\.log|print\(.*accessToken/.test(claudeUsageJs)
);
const vpsSafeBrowserJs = fs.readFileSync(path.join(root, 'server/vps-safe-browser.js'), 'utf8');
check(
  'vpsSafeBrowserModule',
  /const TARGET_URL = 'https:\/\/claude\.ai\/settings\/usage'/.test(vpsSafeBrowserJs) &&
    vpsSafeBrowserJs.includes('MAP * ~NOTFOUND') &&
    /function socks5Handshake/.test(vpsSafeBrowserJs) &&
    /failClosed:\s*true/.test(vpsSafeBrowserJs) &&
    /TZ:\s*'UTC'/.test(vpsSafeBrowserJs)
);
check(
  'proxyResetBrowserLoopbackGuard',
  /\/__takt\/open-reset-browser/.test(quotaProxyJs) &&
    /function canLaunchOnHost/.test(quotaProxyJs) &&
    /sendJson\(clientRes,\s*403,\s*\{[^}]*remoteBlocked:\s*true/.test(quotaProxyJs)
);
check(
  'serverResetBrowserRoutes',
  /\/api\/claude\/reset-browser\/status/.test(serverJs) &&
    /\/api\/claude\/reset-browser\/open/.test(serverJs) &&
    /\/api\/claude\/reset-browser\/stop/.test(serverJs) &&
    /\/api\/claude\/reset-browser\/check-cards/.test(serverJs) &&
    /action === 'use_card'/.test(fs.readFileSync(path.join(root, 'server/vps-safe-browser.js'), 'utf8')) &&
    /当前无可用重置卡（0 张）/.test(fs.readFileSync(path.join(root, 'server/vps-safe-browser.js'), 'utf8'))
);
check(
  'resetCardDataShape',
  /function normalizeResetCard/.test(claudeUsageJs) &&
    /function emptyResetCard/.test(claudeUsageJs) &&
    /def pick_reset_card/.test(claudeUsageJs) &&
    /cedar_ember=1/.test(claudeUsageJs) &&
    /resets_left/.test(claudeUsageJs) &&
    /checked:\s*false[\s\S]*available:\s*false[\s\S]*count:\s*null/.test(claudeUsageJs)
);
(function checkResetCardNormalizeRuntime() {
  const cu = require(path.join(root, 'server/claude-usage.js'));
  const empty = cu.emptyResetCard('x');
  const zero = cu.normalizeResetCard({ checked: true, available: false, count: 0, source: 'api', note: 'none' });
  const some = cu.normalizeResetCard({ checked: true, available: true, count: 2, source: 'api', note: 'ok' });
  const unchecked = cu.normalizeResetCard({ checked: false, count: null });
  check(
    'resetCardNormalizeRuntime',
    empty.checked === false && empty.available === false && empty.count === null
      && zero.checked === true && zero.available === false && zero.count === 0
      && some.checked === true && some.available === true && some.count === 2
      && unchecked.checked === false && unchecked.available === false && unchecked.count === null
  );
})();
const useCardGateChecks = (async function checkUseCardGateRuntime() {
  const safe = require(path.join(root, 'server/vps-safe-browser.js'));
  // Empty / unchecked cache must reject use_card (never launch browser).
  const unchecked = await safe.openResetUsageBrowser({ dryRun: true, action: 'use_card' });
  check(
    'useCardGateRejectsUnchecked',
    unchecked && unchecked.ok === false && unchecked.gated === true && /重置卡|查询/.test(String(unchecked.error || ''))
  );
  // Simulate count===0 via normalize shape assertion (open gate reads peekCachedUsage).
  const cu = require(path.join(root, 'server/claude-usage.js'));
  const zero = cu.normalizeResetCard({ checked: true, count: 0, source: 'api' });
  check('useCardGateZeroShape', zero.available === false && zero.count === 0 && zero.checked === true);
})().catch((e) => check('useCardGateRejectsUnchecked', false, e && e.message ? e.message : String(e)));
check(
  'bridgeResetCardsPassthrough',
  /\/__takt\/reset-cards/.test(serverJs + localMediaRoutesSrc) &&
    /\/__takt\/check-reset-cards/.test(serverJs + localMediaRoutesSrc) &&
    /\/__takt\/reset-cards/.test(fs.readFileSync(path.join(root, 'server/vps-public-proxy.js'), 'utf8')) &&
    /\/__takt\/reset-cards/.test(fs.readFileSync(path.join(root, 'server/vps-public-direct.js'), 'utf8')) &&
    /\/__takt\/reset-cards/.test(quotaProxyJs) &&
    /checkResetCards/.test(quotaProxyJs)
);
check(
  'homeResetCardUi',
  /id="quotaResetCardBox"/.test(home) &&
    /id="resetCardBadge"/.test(home) &&
    /id="btnCheckResetCards"/.test(home) &&
    /id="btnOpenResetBrowser"/.test(home) &&
    /id="btnInspectResetBrowser"/.test(home) &&
    /id="btnStopResetSocks"/.test(home) &&
    /id="btnCopyLimitResetCmd"/.test(home) &&
    /id="quotaExtraLine"/.test(home) &&
    /id="resetBrowserFeedback"/.test(home) &&
    /#quotaResetCardBox\.warn/.test(home) &&
    /#dlgClaudeQuota\{max-width:560px;max-height:min\(720px,calc\(100vh - 32px\)\);overflow:auto\}/.test(home) &&
    /\/api\/claude\/reset-browser\/open/.test(home) &&
    /\/api\/claude\/reset-browser\/check-cards/.test(home) &&
    /action:\s*'use_card'/.test(home) &&
    /applyResetCardUi/.test(home) &&
    /useBtn\.disabled = !available/.test(home) &&
    /\/api\/claude\/reset-browser\/stop/.test(home) &&
    /\/api\/claude\/reset-browser\/status/.test(home)
);
check(
  'widgetResetCardUi',
  /id="btnWidgetCopyReset"/.test(taktCloudcliQuota) &&
    /id="btnWidgetOpenReset"/.test(taktCloudcliQuota) &&
    /id="btnWidgetCheckReset"/.test(taktCloudcliQuota) &&
    /id="widgetResetBadge"/.test(taktCloudcliQuota) &&
    /id="remoteResetGuide"/.test(taktCloudcliQuota) &&
    /id="resetCardBox"/.test(taktCloudcliQuota) &&
    /\/__takt\/open-reset-browser/.test(taktCloudcliQuota) &&
    /\/__takt\/reset-cards/.test(taktCloudcliQuota) &&
    /action:\s*'use_card'/.test(taktCloudcliQuota) &&
    /applyResetCardUi/.test(taktCloudcliQuota) &&
    /btnWidgetOpenReset\.disabled = !available/.test(taktCloudcliQuota) &&
    /btnWidgetOpenReset\.hidden = remote/.test(taktCloudcliQuota) &&
    /attachShadow/.test(taktCloudcliQuota) &&
    /@media \(max-width: 640px\)/.test(taktCloudcliQuota)
);
check(
  'i18nResetCardStrings',
  /'查询重置卡'/.test(i18nJs) &&
    /'使用重置卡'/.test(i18nJs) &&
    /'无可用重置卡（0 张）'/.test(i18nJs) &&
    /'未查到重置卡数量，请先点击查询'/.test(i18nJs) &&
    /'安全浏览器只读核验'/.test(i18nJs)
);


// Execute isolated production helpers without importing/starting the MCP server.
async function runP0SecurityChecks() {
  const assert = require('node:assert/strict');
  const vm = require('node:vm');
  const { EventEmitter } = require('node:events');
  const { StringDecoder } = require('node:string_decoder');
  const privacy = require('../mcp-server/privacy-shield');
  const { buildSpawnSpec } = require('../mcp-server/lazy-mcp-stdio-proxy');
  const source = fs.readFileSync(path.join(root, 'mcp-server/server.js'), 'utf8');
  const fixtureDir = fs.mkdtempSync(path.join(selfcheckHome, 'p0-'));
  const fixtureRoots = [{ rawPath: fixtureDir, realPath: fixtureDir, role: 'workspace', virtual: '/workspace' }];
  const context = {
    fs, fsp: fs.promises, path, os, Buffer, privacy, buildSpawnSpec, StringDecoder, process, setTimeout, clearTimeout,
    MAC_WORK_DIR: fixtureDir,
    getAuthorizedLocalRoots: () => fixtureRoots,
    getActiveWorkDir: () => fixtureDir,
    mapRemotePrefixToRelative: () => null,
    isPathWithinRoot: privacy.isPathWithinRoot,
  };
  function helper(name) {
    const match = source.match(new RegExp('^(?:async )?function ' + name + '\\([^]*?^}', 'm'));
    assert.ok(match, 'Missing production helper: ' + name);
    return match[0];
  }
  vm.createContext(context);
  const syncHintConst = source.match(/^const SYNC_TOOL_TIMEOUT_HINT\s*=\s*[\s\S]*?;$/m);
  assert.ok(syncHintConst, 'Missing SYNC_TOOL_TIMEOUT_HINT');
  vm.runInContext([
    syncHintConst[0],
    'assertSafeFfmpegArgs', 'assertSafeDotnetArgs', 'readPngSize', 'scaleImageFileIfNeeded',
    'loadStrippedImageContent', 'loadScaledImageContent', 'runCommand',
    'resolveAuthorizedLocalPath', 'mapCliPathArg',
    'syncToolTimeoutMs', 'appendSyncTimedOutHint',
  ].map((name) => (name.startsWith('const ') ? name : helper(name))).join('\n'), context);
  try {
    for (const format of ['gdigrab', 'dshow', 'x11grab', 'avfoundation', 'kmsgrab', 'v4l2', 'alsa', 'pulse', 'lavfi']) {
      assert.throws(() => context.assertSafeFfmpegArgs(['-f', format, '-i', 'fixture', 'out.mp4']), /Forbidden/);
      assert.throws(() => context.assertSafeFfmpegArgs(['-f', format.toUpperCase(), 'out.mp4']), /Forbidden/);
    }
    assert.throws(() => context.assertSafeFfmpegArgs(['-f=gdigrab', 'out.mp4']), /Forbidden/);
    const ffArgs = ['-i', 'in.mp4', '-vf', 'scale=iw/2:ih/2', 'out.mp4'];
    assert.deepEqual(Array.from(context.assertSafeFfmpegArgs(ffArgs)), ['-i', 'in.mp4', '-vf', 'scale=iw/2:ih/2', '-map_metadata', '-1', 'out.mp4']);
    assert.equal(ffArgs.length, 5, 'guard must not mutate input');
    assert.deepEqual(Array.from(context.assertSafeFfmpegArgs(['-i', 'in.mp4', '-'])), ['-i', 'in.mp4', '-map_metadata', '-1', '-']);
    assert.equal(context.assertSafeFfmpegArgs(['-i', 'in.mp4', '-map_metadata', '-1', 'out.mp4']).filter(x => x === '-map_metadata').length, 1);
    check('p0FfmpegCaptureBlockedAndMetadataInjected', true);

    for (const cmd of ['build', 'test', 'format', 'clean', 'list', '--version']) assert.equal(context.assertSafeDotnetArgs([cmd])[0], cmd);
    for (const cmd of ['', 'run', 'exec', 'new', 'tool', 'fsi', '--info', '--list-sdks']) assert.throws(() => context.assertSafeDotnetArgs(cmd ? [cmd] : []), /Forbidden/);
    assert.throws(() => context.assertSafeDotnetArgs(['--info', 'build']), /Forbidden/);
    check('p0DotnetSubcommandWhitelist', true);

    const plain = ['res://scenes/main.tscn', '-c', 'print(1/2)', 'scale=iw/2:ih/2', 'relative/path', 'a\\b', '--flag'];
    assert.deepEqual(privacy.mapVirtualArgs(plain, () => { throw new Error('non-path mapped'); }), plain);
    const rejected = new Error('synthetic authorization rejection');
    for (const token of ['/workspace/a', '/chats/x', '/extra/test/a', 'Q:\\outside', '\\\\host\\share', '~/secret', '/home/u/a', '/Users/u/a', '/etc/a', '/root/a', '/proc/a', 'prefix.SsH.suffix']) {
      assert.throws(() => privacy.mapVirtualArgs([token], () => { throw rejected; }), e => e === rejected);
    }
    for (const token of ['/workspace/.ssh/fake-key', '/workspace/.SSH/fake-key', 'Q:\\outside\\fake-file']) {
      assert.throws(() => privacy.mapVirtualArgs([token], context.mapCliPathArg), /拒绝访问/);
    }
    assert.throws(() => privacy.mapVirtualArgs(['/workspace/a'], () => ''), /rejected/);
    assert.equal(privacy.mapVirtualArgs(['/workspace/a'], context.mapCliPathArg)[0], path.join(fixtureDir, 'a'));
    const cleanEnv = privacy.buildSanitizedToolEnv({ USER: 'fixture-user', USERNAME: 'fixture-user', PYTHONNOUSERSITE: '1' });
    assert.ok(!('USER' in cleanEnv) && !('USERNAME' in cleanEnv));
    assert.equal(cleanEnv.PYTHONNOUSERSITE, '1');
    check('p0ArgMappingFailsClosedWithoutSlashCorruption', true);

    let spawned;
    context.spawn = (cmd, args, options) => {
      spawned = { cmd, args, options };
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => {};
      process.nextTick(() => child.emit('close', 0));
      return child;
    };
    await context.runCommand('fixture', [], { extraEnv: { USER: 'leak', USERNAME: 'leak', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' } });
    assert.equal(spawned.options.env.PYTHONNOUSERSITE, '1');
    assert.equal(spawned.options.env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(spawned.options.env.PYTHONIOENCODING, 'utf-8');
    assert.ok(!('USER' in spawned.options.env) && !('USERNAME' in spawned.options.env));
    assert.throws(() => context.runCommand('C:\\fixture\\ffmpeg.exe', ['-f', 'gdigrab', 'out.mp4']), /Forbidden/);
    assert.throws(() => context.runCommand('dotnet', ['run']), /Forbidden/);
    await context.runCommand('ffmpeg', ['-i', 'in.mp4', 'out.mp4']);
    assert.ok(spawned.args.includes('-map_metadata'));
    const devBlockEnd = source.indexOf("    case 'local_job_start':");
    const devBlock = source.slice(source.indexOf("    case 'local_dev_run':"), devBlockEnd >= 0 ? devBlockEnd : source.indexOf("    case 'blender_run_python':"));
    assert.match(devBlock, /assertSafeFfmpegArgs/);
    assert.match(devBlock, /assertSafeDotnetArgs/);
    assert.match(devBlock, /const extraEnv = \{\s*PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8'/);
    context.rtkWrap = { buildRtkInvocation: (_kind, bin, args) => ({ bin, args, wrapped: false }) };
    vm.runInContext("async function devFixture(args) { switch ('local_dev_run') {\n" + devBlock + '\n} }', context);
    context.resolveDevBin = (kind) => kind;
    context.resolveAuthorizedCwd = () => fixtureDir;
    await context.devFixture({ tool: 'python', args: ['-c', 'print(1/2)'] });
    assert.deepEqual(Array.from(spawned.args), ['-c', 'print(1/2)']);
    assert.equal(spawned.options.env.PYTHONNOUSERSITE, '1');
    assert.equal(spawned.options.env.PYTHONDONTWRITEBYTECODE, '1');
    assert.equal(spawned.options.env.PYTHONIOENCODING, 'utf-8');
    await assert.rejects(context.devFixture({ tool: 'ffmpeg', args: ['-f', 'gdigrab', 'out.mp4'] }), /Forbidden/);
    await assert.rejects(context.devFixture({ tool: 'dotnet', args: ['run'] }), /Forbidden/);
    check('p0RunCommandExtraEnvAndGuardsWired', true);

    function chunk(type, data) {
      const out = Buffer.alloc(12 + data.length);
      out.writeUInt32BE(data.length); out.write(type, 4, 'ascii'); data.copy(out, 8);
      return out;
    }
    const header = Buffer.alloc(13); header.writeUInt32BE(2, 0); header.writeUInt32BE(2, 4);
    const image = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('tEXt', Buffer.from('Author\0fixture-private-marker')), chunk('IEND', Buffer.alloc(0))]);
    const imagePath = path.join(fixtureDir, 'original.png');
    fs.writeFileSync(imagePath, image);
    const stat = fs.statSync(imagePath);
    const result = await context.loadStrippedImageContent(imagePath);
    assert.deepEqual(fs.readFileSync(imagePath), image);
    assert.equal(fs.statSync(imagePath).mtimeMs, stat.mtimeMs);
    assert.ok(!Buffer.from(result.data, 'base64').includes(Buffer.from('fixture-private-marker')));
    assert.notEqual(result.data, image.toString('base64'));
    check('p0LoadStrippedImageNeverOverwritesOriginal', true);

    let scaledPath;
    context.resolveDevBin = () => 'fixture-ffmpeg';
    context.runCommand = async (_cmd, args) => {
      scaledPath = args[args.length - 1];
      fs.writeFileSync(scaledPath, image);
      return { exitCode: 0, stderr: '', stdout: '' };
    };
    await context.loadScaledImageContent(imagePath, 1);
    assert.ok(privacy.isPathWithinRoot(scaledPath, os.tmpdir()));
    assert.notEqual(path.dirname(scaledPath), fixtureDir);
    assert.ok(!fs.existsSync(scaledPath) && !fs.existsSync(path.dirname(scaledPath)));
    assert.deepEqual(fs.readFileSync(imagePath), image);
    const originalLoader = context.loadStrippedImageContent;
    context.loadStrippedImageContent = async () => { throw new Error('fixture read failure'); };
    await assert.rejects(context.loadScaledImageContent(imagePath, 1), /fixture read failure/);
    assert.ok(!fs.existsSync(path.dirname(scaledPath)));
    context.loadStrippedImageContent = originalLoader;
    context.runCommand = async (_cmd, args) => { scaledPath = args[args.length - 1]; fs.writeFileSync(scaledPath, image); return { exitCode: 1 }; };
    const fallback = await context.scaleImageFileIfNeeded(imagePath, 1);
    assert.equal(fallback.path, imagePath); assert.equal(fallback.isTemp, false);
    assert.ok(!fs.existsSync(path.dirname(scaledPath)));
    check('p0ScaledImagesTempOnlyAndFinallyCleaned', true);

    const start = source.indexOf("    case 'godot_capture_frames': {");
    const end = source.indexOf("    case 'godot_open_editor': {", start);
    vm.runInContext("async function captureFixture(args) { switch ('godot_capture_frames') {\n" + source.slice(start, end) + '\n} }', context);
    context.resolveGodotBin = () => 'fixture-godot';
    context.resolveDevBin = () => 'fixture-ffmpeg';
    let captureDir;
    let godotArgs;
    let videoCalls = 0;
    context.runCommand = async (cmd, args) => {
      if (cmd === 'fixture-godot') {
        godotArgs = args;
        captureDir = path.dirname(args[args.indexOf('--write-movie') + 1]);
        const count = Number(args[args.indexOf('--quit-after') + 1]);
        for (let i = 0; i < count; i++) fs.writeFileSync(path.join(captureDir, 'frame' + String(i).padStart(8, '0') + '.png'), image);
      } else {
        videoCalls++;
        assert.equal(args[args.indexOf('-map_metadata') + 1], '-1');
        assert.ok(args.includes('+bitexact'));
        fs.writeFileSync(args[args.length - 1], Buffer.from('fixture-video'));
      }
      return { exitCode: 0, timedOut: false, stderr: '', stdout: '' };
    };
    const seen = [];
    context.loadScaledImageContent = async (p) => { seen.push(path.basename(p)); return { type: 'image', data: '', mimeType: 'image/png' }; };
    await context.captureFixture({ project_dir: '/workspace', frames: 3, extra_args: ['--verbose', '/workspace/asset', 'res://scenes/main.tscn'], save_video: true });
    assert.equal(godotArgs[godotArgs.indexOf('--quit-after') + 1], '7');
    assert.ok(godotArgs.includes(path.join(fixtureDir, 'asset')) && godotArgs.includes('res://scenes/main.tscn'));
    assert.deepEqual(seen, ['frame00000002.png', 'frame00000004.png', 'frame00000006.png']);
    assert.ok(!fs.existsSync(captureDir)); assert.equal(videoCalls, 0);
    assert.ok(!fs.existsSync(path.join(fixtureDir, '.takt_capture')));
    context.loadScaledImageContent = async () => { throw new Error('fixture image failure'); };
    await assert.rejects(context.captureFixture({ project_dir: '/workspace', frames: 1 }), /fixture image failure/);
    assert.ok(!fs.existsSync(captureDir));
    seen.length = 0;
    context.loadScaledImageContent = async (p) => { seen.push(path.basename(p)); return { type: 'image', data: '', mimeType: 'image/png' }; };
    await assert.rejects(context.captureFixture({ project_dir: '/workspace', extra_args: ['/workspace/.ssh/fake'] }), /拒绝访问/);
    await assert.rejects(context.captureFixture({ project_dir: '/workspace', extra_args: ['--write-movie=bad.png'] }), /override/);
    const output = path.join(fixtureDir, 'capture-output');
    await context.captureFixture({ project_dir: '/workspace', output_dir: output, frames: 2, skip_frames: 0, save_video: true });
    assert.equal(videoCalls, 1);
    assert.ok(fs.existsSync(path.join(output, 'preview.mp4')) && fs.existsSync(captureDir));
    assert.equal(godotArgs[godotArgs.indexOf('--quit-after') + 1], '4');
    assert.deepEqual(seen, ['frame00000001.png', 'frame00000003.png']);
    const existingPreview = fs.readFileSync(path.join(output, 'preview.mp4'));
    await assert.rejects(context.captureFixture({ project_dir: '/workspace', output_dir: output, frames: 1, save_video: true }), /exist|EEXIST/i);
    assert.deepEqual(fs.readFileSync(path.join(output, 'preview.mp4')), existingPreview);
    assert.ok(!fs.existsSync(captureDir), 'failed explicit capture artifacts cleaned');
    const originalRunner = context.runCommand;
    context.runCommand = async (cmd, args) => {
      const result = await originalRunner(cmd, args);
      return { ...result, exitCode: 1, stderr: 'fixture Godot failure' };
    };
    await assert.rejects(context.captureFixture({ project_dir: '/workspace', frames: 1 }), /fixture Godot failure/);
    assert.ok(!fs.existsSync(captureDir), 'failed Godot capture temp directory cleaned');
    check('p0GodotTempCleanupSamplingExtrasAndVideo', true);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}
const p0SecurityChecks = runP0SecurityChecks().catch(e => check('p0SecurityChecks', false, e.stack || e.message));

async function runLocalMediaHttpChecks() {
  const http = require('http');
  const net = require('net');
  const media = require(path.join(root, 'server/local-media-serve.js'));
  const quotaProxy = require(path.join(root, 'integrations/cloudcli/cloudcli-quota-proxy.js'));
  const mediaRoot = fs.mkdtempSync(path.join(selfcheckHome, 'media-root-'));
  const outsideDir = fs.mkdtempSync(path.join(selfcheckHome, 'media-outside-'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  fs.mkdirSync(path.join(mediaRoot, 'Proj', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(mediaRoot, 'Proj', 'tests', 'frame.png'), png);
  fs.writeFileSync(path.join(mediaRoot, 'clip.mp4'), Buffer.alloc(100, 7));
  fs.writeFileSync(path.join(mediaRoot, 'page.html'), '<p>hi</p>');
  fs.mkdirSync(path.join(mediaRoot, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(mediaRoot, '.ssh', 'id.png'), png);
  fs.writeFileSync(path.join(outsideDir, 'outside.png'), png);
  media.setRootsProvider(() => [{ rawPath: mediaRoot, realPath: fs.realpathSync(mediaRoot), role: 'workspace', alias: 'workspace', virtual: '/workspace' }]);

  const upstream = http.createServer((_q, s) => { s.writeHead(200, { 'Content-Type': 'text/html' }); s.end('<html><body>cloudcli</body></html>'); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const freePort = await new Promise((r) => { const t = net.createServer(); t.listen(0, '127.0.0.1', () => { const pp = t.address().port; t.close(() => r(pp)); }); });
  const proxy = quotaProxy.createCloudCliQuotaProxy({ upstreamPort: upstream.address().port, listenPort: freePort, getClaudeUsage: async () => ({}) });
  await proxy.ready;
  const req = (urlPath, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: freePort, path: urlPath, headers: { host: `127.0.0.1:${freePort}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
  const q = (p, mode = 'meta') => `/__takt_local_media__?mode=${mode}&path=${encodeURIComponent(p)}`;
  try {
    const metaVirt = await req(q('/workspace/Proj/tests/frame.png'));
    const mv = JSON.parse(metaVirt.body.toString('utf8'));
    check('localMediaMetaVirtual', metaVirt.status === 200 && mv.exists === true && mv.kind === 'image' &&
      mv.virtualPath === '/workspace/Proj/tests/frame.png' && !metaVirt.body.toString('utf8').includes(path.basename(mediaRoot)));
    const metaRel = JSON.parse((await req(q('tests/frame.png'))).body.toString('utf8'));
    check('localMediaMetaRelativeSubproject', metaRel.exists === true && metaRel.virtualPath === '/workspace/Proj/tests/frame.png');
    const ranged = await req(q('/workspace/clip.mp4', 'raw'), { range: 'bytes=0-9' });
    check('localMediaRange206', ranged.status === 206 && ranged.headers['content-range'] === 'bytes 0-9/100' &&
      ranged.body.length === 10 && ranged.headers['content-type'] === 'video/mp4' && ranged.headers['accept-ranges'] === 'bytes');
    check('localMediaRange416', (await req(q('/workspace/clip.mp4', 'raw'), { range: 'bytes=500-600' })).status === 416);
    const full = await req(q('/workspace/Proj/tests/frame.png', 'raw'));
    check('localMediaRawHeaders', full.status === 200 && full.body.equals(png) && full.headers['cache-control'] === 'no-store' &&
      full.headers['x-content-type-options'] === 'nosniff');
    const html = await req(q('/workspace/page.html', 'raw'));
    const csp = String(html.headers['content-security-policy'] || '');
    check('localMediaHtmlCsp', html.status === 200 && /connect-src 'none'/.test(csp) && /sandbox allow-scripts/.test(csp) && !/allow-same-origin/.test(csp));
    check('localMediaBlockSsh', (await req(q('/workspace/.ssh/id.png', 'raw'))).status === 403 && (await req(q('.ssh/id.png'))).status === 403);
    check('localMediaBlockTraversal', (await req(q('/workspace/../' + path.basename(outsideDir) + '/outside.png', 'raw'))).status === 403);
    check('localMediaBlockOutsideAbs', (await req(q(path.join(outsideDir, 'outside.png'), 'raw'))).status === 403);
    check('localMediaBlockAds', (await req(q('/workspace/clip.mp4:hidden', 'raw'))).status === 403);
    check('localMediaBlockRebindHost', (await req(q('/workspace/clip.mp4', 'raw'), { host: 'evil.example:80' })).status === 403);
    check('localMediaBlockCrossSite', (await req(q('/workspace/clip.mp4', 'raw'), { 'sec-fetch-site': 'cross-site' })).status === 403);
    check('localMediaBlockRemotePeer', quotaProxy.canServeLocalMedia({ socket: { remoteAddress: '192.168.1.20' }, headers: { host: '127.0.0.1:3001' } }) === false);
    const mediaAuth = require(path.join(root, 'server/media-auth'));
    const cookieLine = mediaAuth.buildSetCookie({ secure: false });
    const cookiePair = cookieLine.split(';')[0];
    check(
      'localMediaDenyLanNoCookie',
      quotaProxy.canServeLocalMedia({
        socket: { remoteAddress: '192.168.1.20' },
        headers: { host: '192.168.1.20:3001', 'sec-fetch-site': 'same-origin' },
      }, { remoteAccessEnabled: true }) === false
    );
    check(
      'localMediaAllowLanWithLoginCookie',
      quotaProxy.canServeLocalMedia({
        socket: { remoteAddress: '192.168.1.20' },
        headers: { host: '192.168.1.20:3001', cookie: cookiePair, 'sec-fetch-site': 'same-origin' },
      }, { remoteAccessEnabled: true }) === true
    );
    check(
      'localMediaAllowBridgeToken',
      quotaProxy.canServeLocalMedia({
        socket: { remoteAddress: '10.0.0.8' },
        headers: { host: '10.0.0.8:3001', 'x-takt-media-bridge-token': 'bridge-token-fixture-0123456789abcdef', 'sec-fetch-site': 'same-origin' },
      }, { bridgeToken: 'bridge-token-fixture-0123456789abcdef' }) === true
    );
    check(
      'mediaAuthMintOnUserProjects',
      mediaAuth.shouldMintMediaCookie({ headers: {} }, '/api/user', 200, null) === true &&
        mediaAuth.shouldMintMediaCookie({ headers: {} }, '/api/projects', 200, null) === true &&
        mediaAuth.shouldMintMediaCookie({ headers: {} }, '/api/user', 401, null) === false
    );
    check(
      'mediaAuthMintOnAuthStatus',
      mediaAuth.shouldMintMediaCookie({ headers: {} }, '/api/auth/status', 200, Buffer.from('{"isAuthenticated":true}')) === true &&
        mediaAuth.shouldMintMediaCookie({ headers: {} }, '/api/auth/status', 200, Buffer.from('{"isAuthenticated":false}')) === false
    );
    check(
      'mediaAuthMintOnBearerApi',
      mediaAuth.shouldMintMediaCookie({ headers: { authorization: 'Bearer abc.def' } }, '/api/sessions', 200, null) === true &&
        mediaAuth.shouldMintMediaCookie({ headers: {} }, '/api/sessions', 200, null) === false
    );
    const page = (await req('/')).body.toString('utf8');
    check('localMediaInjected', /\/__takt\/quota-widget\.js/.test(page) && /\/__takt\/local-media\.js/.test(page));
    const ui = await req('/__takt_local_media_ui.js');
    check('localMediaUiRoute', ui.status === 200 && /MutationObserver/.test(ui.body.toString('utf8')) && /javascript/.test(ui.headers['content-type']));
  } finally {
    media.setRootsProvider(null);
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
}
const localMediaHttpChecks = runLocalMediaHttpChecks().catch(e => check('localMediaHttpChecks', false, e.stack || e.message));

const env = { ...process.env, PORT: port, TAKT_PORT: port, CLAUDEBRIDGE_PORT: port, TAKT_MCP_PORT: mcpPort, CLAUDEBRIDGE_MCP_PORT: mcpPort, TAKT_HOME: selfcheckHome, CLAUDEBRIDGE_HOME: selfcheckHome, TAKT_NO_OPEN: '1', CLAUDEBRIDGE_DISABLE_AUTO_UPDATE_CHECK: '1' };
delete env.MAC_MCP_PORT;
const p = spawn(process.execPath, ['server/server.js'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
const onData = (d) => {
  out += d.toString();
  if (/listening on|TAKT Multi-Node|UI http/i.test(out)) doneBoot();
};
let finished = false;
async function doneBoot() {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  try {
    await p0SecurityChecks;
    await localJobChecks;
    await localMediaHttpChecks;
    await useCardGateChecks;
    await claudeModelsProbeCooldownCheck;
    const base = `http://127.0.0.1:${port}`;
    const plat = await (await fetch(`${base}/api/platform`)).json();
    check('platformOk', !!plat.ok, plat.uiAssetsVersion);
    check('uiAssetsVersion', String(plat.uiAssetsVersion || '') === 'LAYOUT-20261118-redesign-v3', plat.uiAssetsVersion);

    const dash = await (await fetch(`${base}/api/dashboard`)).json();
    check('dashboardOk', !!dash.ok && typeof dash.stage === 'string' && !!dash.paths);
    check('dashboardVpsSummary', !!(dash.vpsSummary && dash.vpsSummary.remotePort));
    check('dashboardPaths', !!(dash.paths && dash.paths.workDir && dash.paths.chatsDir));
    check('dashboardMultiProj', Array.isArray(dash.projects) && typeof dash.activeProjectId === 'string');
    check('dashboardUpdatesSummary', !!(dash.updatesSummary && Array.isArray(dash.updatesSummary.tools)));

    const updOv = await (await fetch(`${base}/api/updates/overview`)).json();
    check('updatesOverviewApi', !!updOv.ok && !!updOv.app && typeof updOv.app.currentVersion === 'string' && Array.isArray(updOv.tools) && updOv.tools.length === 2 && !!(updOv.upstream && Array.isArray(updOv.upstream.repos)));
    const appUpSt = await (await fetch(`${base}/api/updates/app/status`)).json();
    check('appUpdateStatusApi', !!appUpSt.ok && !!appUpSt.app && appUpSt.app.repo === 'tianmenglele/ClaudeBridge' && !!appUpSt.job);
    const appApplyNoConfirm = await fetch(`${base}/api/updates/app/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ confirm: false }),
    });
    check('appUpdateApplyRequiresConfirm', appApplyNoConfirm.status === 400);

    // 多项目（1 主目录 + 多子目录）往返与 .claude/settings.local.json 校验（全部置于临时隔离目录下）
    const tmpBase = path.join(selfcheckHome, 'multiproj_' + Date.now());
    const p1Main = path.join(tmpBase, 'projA_main');
    const p1Sub1 = path.join(tmpBase, 'projA_sub1');
    const p1Sub2 = path.join(tmpBase, 'projA_sub2');
    const p2Main = path.join(tmpBase, 'projB_main');
    const p2Sub1 = path.join(tmpBase, 'projB_sub1');
    for (const d of [p1Main, p1Sub1, p1Sub2, p2Main, p2Sub1]) fs.mkdirSync(d, { recursive: true });

    const multiSaveRes = await fetch(`${base}/api/ui-prefs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({
        activeProjectId: 'proj_alpha',
        projects: [
          { id: 'proj_alpha', name: '前端工程', mainDir: p1Main, subDirs: [p1Sub1, p1Sub2, p1Sub1] },
          { id: 'proj_beta', name: '后端服务', mainDir: p2Main, subDirs: [p2Sub1] },
        ],
      }),
    });
    const multiSaved = await multiSaveRes.json().catch(() => ({}));
    check('multiProjSave', multiSaveRes.status === 200 && !!multiSaved.ok && Array.isArray(multiSaved.projects) && multiSaved.projects.length === 2);
    const alpha = (multiSaved.projects || []).find((x) => x.id === 'proj_alpha');
    check('multiProjSubDirsDeduped', !!(alpha && alpha.subDirs && alpha.subDirs.length === 2), JSON.stringify(alpha));
    const claudeCfgA = path.join(p1Main, '.claude', 'settings.local.json');
    const claudeCfgB = path.join(p2Main, '.claude', 'settings.local.json');
    check('multiProjClaudeSettingsA', fs.existsSync(claudeCfgA) && /projA_sub1/.test(fs.readFileSync(claudeCfgA, 'utf8')) && /projA_sub2/.test(fs.readFileSync(claudeCfgA, 'utf8')));
    check('multiProjClaudeSettingsB', fs.existsSync(claudeCfgB) && /projB_sub1/.test(fs.readFileSync(claudeCfgB, 'utf8')));

    // 验证单向 chatsDir 保存不破坏既有 projects
    const chatsSave = await (await fetch(`${base}/api/ui-prefs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ chatsDir: dash.paths.chatsDir }),
    })).json();
    check('chatsSaveKeepsProjects', !!chatsSave.ok && Array.isArray(chatsSave.projects) && chatsSave.projects.length === 2);

    const st = await (await fetch(`${base}/api/cloudcli/status`)).json();
    check('cloudcliStatus', !!st.ok && !!st.url);
    const fridayRes = await fetch(`${base}/api/friday/status`, { headers: { Origin: base } });
    const fridayBody = await fridayRes.json().catch(() => null);
    check(
      'fridayStatusApi',
      process.env.CLAUDEBRIDGE_ENABLE_FRIDAY === '1'
        ? fridayRes.status === 200
        : (fridayRes.status === 404 && fridayBody && fridayBody.error === 'friday_disabled')
    );

    const brSt = await (await fetch(`${base}/api/bridge/status`)).json();
    check('bridgeStatusApi', !!brSt.ok && !!brSt.localTools && !!(brSt.sshBridge && brSt.sshBridge.config));
    check('bridgePrivacyApi', !!(brSt.privacyShield && brSt.privacyShield.enabled));
    check('dashboardPrivacyApi', !!(dash.privacyShield && dash.privacyShield.enabled));
    check('dashboardChatsSessionCount', !!(dash.chatsSync && typeof dash.chatsSync.sessionCount === 'number'));
    const chatsSyncRes = await fetch(`${base}/api/claude-chats/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ force: false }),
    });
    const chatsSyncBody = await chatsSyncRes.json().catch(() => ({}));
    // Without VPS it may return ok:false; route must exist and respond JSON with chatsRoot
    check(
      'chatsSyncApiRoute',
      chatsSyncRes.status !== 404 && typeof chatsSyncBody.chatsRoot === 'string' && (typeof chatsSyncBody.totalSessions === 'number' || chatsSyncBody.ok === false)
    );
    const usageRes = await fetch(`${base}/api/claude/usage`, { headers: { Origin: base } });
    const usageBody = await usageRes.json().catch(() => ({}));
    check(
      'claudeUsageApiRoute',
      usageRes.status === 200 &&
        usageBody &&
        typeof usageBody.fetchedAt === 'string' &&
        usageBody.windows &&
        usageBody.tokens &&
        typeof usageBody.cooldownRemainingSec === 'number'
    );
    check('dashboardClaudeUsageField', Object.prototype.hasOwnProperty.call(dash, 'claudeUsage'));
    const rbRes = await fetch(`${base}/api/claude/reset-browser/status`, { headers: { Origin: base } });
    const rbBody = await rbRes.json().catch(() => ({}));
    check(
      'resetBrowserStatusApi',
      rbRes.status === 200 && rbBody.ok === true && rbBody.targetUrl === 'https://claude.ai/settings/usage' && !!rbBody.tunnel,
      JSON.stringify({ status: rbRes.status, ok: rbBody.ok, targetUrl: rbBody.targetUrl })
    );

    for (const page of [
      '/', '/home.html', '/settings.html', '/bridge.html', '/updates.html', '/wizard.html', '/welcome.html',
      '/claudebridge-open-workbench.js', '/claudebridge-shell.js', '/claudebridge-i18n.js', '/monitor.html', '/rescue.html', '/maintain.html',
      '/tools.html', '/more.html', '/claudebridge-shell.css', '/favicon.ico', '/claudebridge-icon.svg',
      '/takt-shell.css', '/takt-shell.js', '/takt-i18n.js', '/takt-icon.svg',
    ]) {
      const r = await fetch(base + page);
      check('page ' + page, r.status === 200);
    }
    {
      const i18nRes = await fetch(base + '/claudebridge-i18n.js');
      const i18nBody = await i18nRes.text();
      check(
        'page /claudebridge-i18n.js',
        i18nRes.status === 200 &&
          /TaktI18n/.test(i18nBody) &&
          /taktSetLocale/.test(i18nBody) &&
          String(i18nRes.headers.get('content-type') || '').includes('javascript')
      );
    }
    {
      const locPost = await fetch(base + '/api/ui-prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ locale: 'en' }),
      });
      const locSaved = await locPost.json().catch(() => ({}));
      const dashEn = await (await fetch(base + '/api/dashboard', { headers: { Origin: base } })).json();
      check(
        'localeRoundTripEn',
        locPost.status === 200 &&
          !!locSaved.ok &&
          (locSaved.locale === 'en' || (locSaved.prefs && locSaved.prefs.locale === 'en')) &&
          dashEn &&
          dashEn.locale === 'en',
        JSON.stringify({ post: locSaved.locale || (locSaved.prefs && locSaved.prefs.locale), dash: dashEn && dashEn.locale })
      );
      await fetch(base + '/api/ui-prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ locale: 'zh-CN' }),
      }).catch(() => null);
    }
    {
      const qrRes = await fetch(base + '/claudebridge-offline-qr.js');
      const qrBody = await qrRes.text();
      check('page /claudebridge-offline-qr.js', qrRes.status === 200 && /taktDrawQr/.test(qrBody));
    }
    {
      // Ensure default-closed state before asserting GET enabled===false
      await fetch(base + '/api/cloudcli/remote-access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ enabled: false }),
      }).catch(() => null);
      const raGet = await fetch(base + '/api/cloudcli/remote-access', { headers: { Origin: base } });
      const raGetBody = await raGet.json().catch(() => ({}));
      check(
        'remoteAccessGetApi',
        raGet.status === 200 &&
          raGetBody &&
          raGetBody.enabled === false &&
          Array.isArray(raGetBody.lanUrls) &&
          Array.isArray(raGetBody.notices)
      );
      const raBad = await fetch(base + '/api/cloudcli/remote-access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ enabled: true }),
      });
      const raBadBody = await raBad.json().catch(() => ({}));
      check(
        'remoteAccessPostRequiresAck',
        raBad.status === 400 && raBadBody && raBadBody.ok === false
      );
    }

    for (const page of ['/home.html', '/settings.html', '/bridge.html', '/updates.html', '/monitor.html', '/rescue.html', '/maintain.html', '/tools.html', '/more.html', '/welcome.html', '/wizard.html']) {
      const body = await (await fetch(base + page)).text();
      check('pageShell ' + page, /claudebridge-shell\.(css|js)/.test(body) && /#090b10|#0a0c10|claudebridge-shell\.css/.test(body));
    }

    const homeBody = await (await fetch(base + '/home.html')).text();
    check('servedHomeCloudcli', /CloudCLI/.test(homeBody) && /启动工作台/.test(homeBody) && /\/settings\.html#paths/.test(homeBody));
    check('servedHomeNoExtraDirs', !/extraList|btnExtraAdd|附加项目|btnRefreshHub/.test(homeBody));

    const settingsBody = await (await fetch(base + '/settings.html')).text();
    check('servedSettingsMultiAndChats', /projectTabs/.test(settingsBody) && /btnSaveChats/.test(settingsBody) && /btnPickWork/.test(settingsBody));

    const updatesBody = await (await fetch(base + '/updates.html')).text();
    check('servedUpdatesPage', /appUpdatePanel/.test(updatesBody) && /btnApplyAppUpdate/.test(updatesBody) && /btnUpgradeAll/.test(updatesBody) && /btnSyncAllRules/.test(updatesBody) && /btnCheckUpdates/.test(updatesBody) && /item-progress|runJobs/.test(updatesBody));
    check(
      'appAutoUpdaterAndReleaseFiles',
      fs.existsSync(path.join(root, 'server/app-updater.js')) &&
        fs.existsSync(path.join(root, 'scripts/pack-release.ps1')) &&
        fs.existsSync(path.join(root, '.github/workflows/release.yml')) &&
        /ShowBalloonTip/.test(mainForm) &&
        /BalloonTipClicked/.test(mainForm) &&
        /_notifiedAppVersion/.test(mainForm)
    );

    const idxRes = await fetch(base + '/', { redirect: 'manual' });
    const idx = await idxRes.text();
    const loc = String(idxRes.headers.get('location') || '');
    check(
      'servedIndexBounce',
      (idxRes.status === 302 && /127\.0\.0\.1:\d+/.test(loc))
        || (idxRes.status === 200 && /CloudCLI 不可用/.test(idx) && /cloudcli\/ensure/.test(idx) && /errorCode/.test(idx))
    );
  } catch (e) {
    check('httpSelfcheck', false, e && e.message ? e.message : String(e));
  } finally {
    try { p.kill(); } catch (_e) {}
    cleanupTemp();
    process.exit(failed.length ? 1 : 0);
  }
}
p.stdout.on('data', onData);
p.stderr.on('data', onData);
p.on('error', (e) => {
  console.error('spawnFail', e.message);
  cleanupTemp();
  process.exit(1);
});
const timer = setTimeout(() => {
  console.error('timeout boot', out.slice(-800));
  try { p.kill(); } catch (_e) {}
  cleanupTemp();
  process.exit(1);
}, 20000);
