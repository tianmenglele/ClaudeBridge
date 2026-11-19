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

// 彻底隔离自检环境：使用独立临时 TAKT_HOME，绝不读写或污染用户真实的 ~/.takt-ai 配置与工程 work/ 目录
const selfcheckHome = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-selfcheck-home-'));

function cleanupTemp() {
  try { fs.rmSync(selfcheckHome, { recursive: true, force: true }); } catch {}
}

const bridge = fs.readFileSync(path.join(root, 'server/cloudcli-bridge.js'), 'utf8');
check('bridgeEnsure', /function ensureReady/.test(bridge) && /probeAuth/.test(bridge));
check('bridgeNoVendor', /does NOT vendor|不内嵌其源码|AGPL/.test(bridge));
const quotaProxyJs = fs.readFileSync(path.join(root, 'server/cloudcli-quota-proxy.js'), 'utf8');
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
check(
  'cloudcliRemoteAccessBind',
  /function setRemoteAccessBind/.test(bridge) &&
    /function getProxyBindInfo/.test(bridge) &&
    /resolveBindHostFromPrefs/.test(bridge) &&
    /cloudcliRemoteAccess/.test(bridge)
);
const taktCloudcliQuota = fs.readFileSync(path.join(root, 'server/public/takt-cloudcli-quota.js'), 'utf8');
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

const openJs = fs.readFileSync(path.join(root, 'server/public/takt-open-workbench.js'), 'utf8');
check('openUsesEnsure', /\/api\/cloudcli\/ensure/.test(openJs));
check('openCloudcliPrimary', /CloudCLI/.test(openJs) && /dockterm/i.test(openJs));

const html = fs.readFileSync(path.join(root, 'server/public/index.html'), 'utf8');
check('indexBounceCloudcli', /location\.replace/.test(html) && /cloudcli\/status/.test(html));
check('docktermFallbackOnly', /DockTerm 兜底|dockterm=1/.test(html));
check('docktermBlockShell', /本会话未启动 Claude（Shell 状态）/.test(html));
check('docktermAddDir', /claude-add-dirs/.test(html) && /taktAddDirShell|--add-dir/.test(html));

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
const i18nJs = fs.readFileSync(path.join(root, 'server/public/takt-i18n.js'), 'utf8');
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
    'home.html', 'settings.html', 'bridge.html', 'updates.html', 'monitor.html',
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
    vm.runInNewContext(i18nJs, sandbox, { filename: 'takt-i18n.js' });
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
check('xtermSafeFit', /function safeFitTerminal/.test(idxSrc) && !/\.fitAddon\.fit\(\)/.test(idxSrc.replace(/function safeFitTerminal[\s\S]*?^      \}/m, '')));
check('prefsExtraLinks', /syncExtraDirLinks/.test(prefsJs) && /_extra_dirs/.test(prefsJs) && /describeExtraDirs/.test(prefsJs));
check('prefsStripQuotes', /stripPathQuotes/.test(prefsJs));
check('indexSafeFit', /safeFitTerminal/.test(html));

const home = fs.readFileSync(path.join(root, 'server/public/home.html'), 'utf8');
check('homeDashboardApi', /\/api\/dashboard/.test(home));
check('homeCloudcliCta', /启动工作台/.test(home) && /CloudCLI/.test(home) && /data-open-workbench/.test(home));
check('homeOpenScript', /takt-open-workbench\.js/.test(home));
check('homeConfiguredGate', /stage === 'done' && accessOk/.test(home));
check('homeReconfig', /重新配置/.test(home));
check('homeNoDupCards', !/打开监测|打开急救|打开维护|打开能力|设置目录|聊天记录目录|项目文件目录|快捷设置|能力一览|DockTerm 兜底/.test(home));
check('homeSingleCta', (home.match(/data-open-workbench/g) || []).length === 1);
check('homeQuickPathJump', /\/settings\.html#paths/.test(home) && /配置项目目录/.test(home));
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
check('homeNoUndefinedQuotaCooldown', !/updateRefreshCooldownBtn/.test(home) && /updateRefreshQuotaBtn/.test(home));
check(
  'homeRemoteAccessDialog',
  /dlgRemoteInfo/.test(home) &&
    /chkRemoteAccessAck/.test(home) &&
    /btnToggleRemoteAccess/.test(home) &&
    /btnRemoteAccessInfo/.test(home) &&
    /remoteAccessBadge/.test(home) &&
    /remoteAccessQr/.test(home) &&
    /takt-offline-qr\.js/.test(home) &&
    /\/api\/cloudcli\/remote-access/.test(home) &&
    /LAYOUT-20261118-redesign-v3/.test(fs.readFileSync(path.join(root, 'server/server.js'), 'utf8'))
);
const offlineQr = fs.readFileSync(path.join(root, 'server/public/takt-offline-qr.js'), 'utf8');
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
check('settingsMultiProjectUi', /projectTabs/.test(settings) && /btnAddProject/.test(settings) && /activeProjectId/.test(settings));
check('settingsSeparatedChats', /chatsCard/.test(settings) && /btnSaveChats/.test(settings) && /独立分区/.test(settings));
check('settingsChatsSyncUi', /btnSyncChats/.test(settings) && /chatsCountBadge/.test(settings) && /\/api\/claude-chats\/sync/.test(settings));
check('homeChatsCountBadge', /badgeChatsCount/.test(home) && /已归档/.test(home));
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
  'mcpLocalChatsToolsWired',
  /local_chats_list/.test(mcpSrv) &&
    /LOCAL_CHATS_TOOL_DEFS/.test(mcpSrv) &&
    /filterSafeTools/.test(mcpSrv) &&
    /privacyHealthPayload/.test(mcpSrv)
);
check('mcpVirtualPaths', /\/workspace/.test(mcpSrv) && /parseVirtualInput/.test(mcpSrv));

const updates = fs.readFileSync(path.join(root, 'server/public/updates.html'), 'utf8');
check('updatesPageCore', /\/api\/updates\/overview/.test(updates) && /\/api\/updates\/check/.test(updates) && /\/api\/updates\/upgrade/.test(updates));
check('updatesToolsAndUpstream', /btnUpgradeClaude/.test(updates) && /btnUpgradeCloudcli/.test(updates) && /upstreamPanel/.test(updates));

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

const shellCss = fs.readFileSync(path.join(root, 'server/public/takt-shell.css'), 'utf8');
check('shellCompact', /takt-compact|--takt-bg/.test(shellCss) && /#090b10/.test(shellCss) && /::-webkit-scrollbar-thumb/.test(shellCss));
check('shellHideAppnav', (/html\.in-webview nav\.appnav|html\.takt-shell nav\.appnav/.test(shellCss)) && /display:none !important/.test(shellCss));
const shellJsFile = fs.readFileSync(path.join(root, 'server/public/takt-shell.js'), 'utf8');
check('shellJsInWebview', /in-webview/.test(shellJsFile) && /chrome\.webview/.test(shellJsFile));
check('prefsHealBroken', /pruneExtraDirLinks/.test(prefsJs) && /isBrokenLink/.test(prefsJs));

const openWorkbench = fs.readFileSync(path.join(root, 'server/public/takt-open-workbench.js'), 'utf8');
check('shellDetectWebview', /chrome\.webview/.test(openWorkbench) && /in-webview|takt-shell/.test(openWorkbench));

const mainForm = fs.readFileSync(path.join(root, 'winapp/TaktWindows/MainForm.cs'), 'utf8');
check('shellEnsure', /\/api\/cloudcli\/ensure/.test(mainForm));
check('shellCloudCliUrl', /IsCloudCliUrl/.test(mainForm) && /127\.0\.0\.1:3001/.test(mainForm));
check('shellManualLaunchNoAutoDirect', !/TryAutoDirectWorkbenchAsync/.test(mainForm) && /EnterDailyModeAsync\(st, openBrowser: false\)/.test(mainForm));
check('shellNoRefreshSidebarBtn', !/NavBtn\("刷新"|LaunchWorkbenchBtn/.test(mainForm));
check('shellUpdatesNavAndBadge', /updates\.html/.test(mainForm) && /_pendingUpdatesCount/.test(mainForm) && /takt-updates-count/.test(mainForm));
check('shellBridgeNav', /\/bridge\.html/.test(mainForm) && /"bridge"/.test(mainForm));
check('shellTrayNotify', /NotifyIcon/.test(mainForm) && /HideToTray/.test(mainForm) && /ShowFromTray/.test(mainForm));
check('shellTrayMenu', /打开 CloudCLI 工作台/.test(mainForm) && /显示桌面管家/.test(mainForm) && /退出云桥台/.test(mainForm));
{
  const appI18nCsPath = path.join(root, 'winapp/TaktWindows/AppI18n.cs');
  const appI18nCs = fs.existsSync(appI18nCsPath) ? fs.readFileSync(appI18nCsPath, 'utf8') : '';
  check(
    'winappI18nSupport',
    /class AppI18n|static class AppI18n/.test(appI18nCs) ||
      (/AppI18n\.T\(/.test(mainForm) && /退出云桥台/.test(mainForm))
  );
}
check('shellSingleFlightWebView', /_webviewInitTask/.test(mainForm) && /EnsureWebViewCoreAsync/.test(mainForm) && /HasConfiguredWorkbenchOnDisk/.test(mainForm));
const trayPopupCs = fs.readFileSync(path.join(root, 'winapp/TaktWindows/TrayPopupForm.cs'), 'utf8');
check('trayCompactFlyout', /class TrayPopupForm/.test(trayPopupCs) && /260,\s*182/.test(trayPopupCs) && /ShowTrayPopup/.test(mainForm));
const programCs = fs.readFileSync(path.join(root, 'winapp/TaktWindows/Program.cs'), 'utf8');
check('shellWakeEvent', /WakeEventName/.test(programCs) && /TrySignalWakeExisting/.test(programCs));
const csprojText = fs.readFileSync(path.join(root, 'winapp/TaktWindows/TaktWindows.csproj'), 'utf8');
const appIconCs = fs.readFileSync(path.join(root, 'winapp/TaktWindows/AppIcon.cs'), 'utf8');
check(
  'shellAppAndTaskbarIcon',
  fs.existsSync(path.join(root, 'winapp/TaktWindows/Assets/claudebridge.ico')) &&
    fs.existsSync(path.join(root, 'server/public/favicon.ico')) &&
    fs.existsSync(path.join(root, 'server/public/takt-icon.svg')) &&
    /<ApplicationIcon>Assets\\claudebridge\.ico<\/ApplicationIcon>/.test(csprojText) &&
    /ClaudeBridge\.app\.ico/.test(csprojText + appIconCs) &&
    /ClaudeBridge\.Workbench\.Desktop/.test(appIconCs) &&
    /SetCurrentProcessExplicitAppUserModelID/.test(appIconCs) &&
    /WmSetIcon/.test(appIconCs) &&
    /ShowInTaskbar\s*=\s*true/.test(mainForm) &&
    /AppIcon\.ApplyToWindow/.test(mainForm)
);

const svc = fs.readFileSync(path.join(root, 'winapp/TaktWindows/ServiceManager.cs'), 'utf8');
check('shellPrefix1817', /LAYOUT-20261118-/.test(svc));
check('shellExactVersion', /LAYOUT-20261118-redesign-v3/.test(svc));
check('shellSoftRestart', /RestartServicesForUpgrade/.test(svc) && /RequiredUiAssetsVersionExact/.test(svc));

const envDesktop = fs.readFileSync(path.join(root, 'server/env-desktop.js'), 'utf8');
check('envDesktopPort3101AndTools', /3101/.test(envDesktop) && /projects_sync\.py/.test(envDesktop) && /buildRemoteToolsInspectScript/.test(envDesktop) && /buildCloudCliUpgradeScript/.test(envDesktop));

check('welcomeCompact', /takt-welcome/.test(welcome) && /#0a0c10/.test(welcome));
const wizard = fs.readFileSync(path.join(root, 'server/public/wizard.html'), 'utf8');
check('wizardCompact', /takt-wizard/.test(wizard) && /#0a0c10/.test(wizard));

const serverJs = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
check('pickFolderApi', /\/api\/pick-folder/.test(serverJs) && /FolderBrowserDialog/.test(serverJs));
check('updatesRoutesApi', /\/api\/updates\/overview/.test(serverJs) && /\/api\/updates\/check/.test(serverJs) && /\/api\/updates\/upgrade/.test(serverJs));
check('bridgeCleanup', /stopManagedProcesses|ensureCleanupHooks/.test(bridge));
check('bridgeMcpReconnect', /startMcpReconnectWatchdog/.test(bridge) && /stopMcpReconnectWatchdog/.test(bridge));
check('serverTunnelCache', /invalidateExternalSshReverseTunnelCache/.test(serverJs) && /EXT_SSH_TUNNEL_TTL_MS|_extSshTunnelCache/.test(serverJs));
check('serverPrivacyInDashboard', /privacyShield/.test(serverJs) && /TAKT-LOCAL-MCP-GUIDE-START/.test(serverJs) && /local_chats_list/.test(serverJs));
check('serverVirtualGuide', /\/workspace/.test(serverJs) && /local_chats_search/.test(serverJs));

const mount = fs.readFileSync(path.join(root, 'server/claude-chats-mount.js'), 'utf8');
check('chatsRootMutable', /function setChatsRoot/.test(mount) && /function getChatsRoot/.test(mount));
check('chatsListSessions', /listLocalChatSessions/.test(mount) && /\.ssh/.test(mount));
check('serverChatsSyncApi', /syncVpsChatsToLocalAsync/.test(serverJs) && /\/api\/claude-chats\/sync/.test(serverJs) && /scheduleChatsSyncBackground/.test(serverJs));
check('serverTunnelCacheTopLevel', /Module-level SSH reverse-tunnel probe cache/.test(serverJs) || /must NOT live inside createServer/.test(serverJs));
check('serverClaudeUsageRoute', /\/api\/claude\/usage/.test(serverJs) && /claudeUsage\.fetchClaudeUsage|require\('\.\/claude-usage'\)/.test(serverJs));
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
    /\/api\/claude\/reset-browser\/stop/.test(serverJs)
);
check(
  'homeResetCardUi',
  /id="quotaResetCardBox"/.test(home) &&
    /id="btnOpenResetBrowser"/.test(home) &&
    /id="btnStopResetSocks"/.test(home) &&
    /id="btnCopyLimitResetCmd"/.test(home) &&
    /id="quotaExtraLine"/.test(home) &&
    /id="resetBrowserFeedback"/.test(home) &&
    /#quotaResetCardBox\.warn/.test(home) &&
    /#dlgClaudeQuota\{max-width:560px;max-height:min\(720px,calc\(100vh - 32px\)\);overflow:auto\}/.test(home) &&
    /\/api\/claude\/reset-browser\/open/.test(home) &&
    /\/api\/claude\/reset-browser\/stop/.test(home) &&
    /\/api\/claude\/reset-browser\/status/.test(home)
);
check(
  'widgetResetCardUi',
  /id="btnWidgetCopyReset"/.test(taktCloudcliQuota) &&
    /id="btnWidgetOpenReset"/.test(taktCloudcliQuota) &&
    /id="remoteResetGuide"/.test(taktCloudcliQuota) &&
    /id="resetCardBox"/.test(taktCloudcliQuota) &&
    /\/__takt\/open-reset-browser/.test(taktCloudcliQuota) &&
    /btnWidgetOpenReset\.hidden = remote/.test(taktCloudcliQuota) &&
    /attachShadow/.test(taktCloudcliQuota) &&
    /@media \(max-width: 640px\)/.test(taktCloudcliQuota)
);

const env = { ...process.env, PORT: port, TAKT_PORT: port, TAKT_HOME: selfcheckHome, TAKT_NO_OPEN: '1' };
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
    check('updatesOverviewApi', !!updOv.ok && Array.isArray(updOv.tools) && updOv.tools.length === 2 && !!(updOv.upstream && Array.isArray(updOv.upstream.repos)));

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
      '/takt-open-workbench.js', '/takt-shell.js', '/takt-i18n.js', '/monitor.html', '/rescue.html', '/maintain.html',
      '/tools.html', '/more.html', '/takt-shell.css', '/favicon.ico', '/takt-icon.svg',
    ]) {
      const r = await fetch(base + page);
      check('page ' + page, r.status === 200);
    }
    {
      const i18nRes = await fetch(base + '/takt-i18n.js');
      const i18nBody = await i18nRes.text();
      check(
        'page /takt-i18n.js',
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
      const qrRes = await fetch(base + '/takt-offline-qr.js');
      const qrBody = await qrRes.text();
      check('page /takt-offline-qr.js', qrRes.status === 200 && /taktDrawQr/.test(qrBody));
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
      check('pageShell ' + page, /takt-shell\.(css|js)/.test(body) && /#090b10|#0a0c10|takt-shell\.css/.test(body));
    }

    const homeBody = await (await fetch(base + '/home.html')).text();
    check('servedHomeCloudcli', /CloudCLI/.test(homeBody) && /启动工作台/.test(homeBody) && /\/settings\.html#paths/.test(homeBody));
    check('servedHomeNoExtraDirs', !/extraList|btnExtraAdd|附加项目|btnRefreshHub/.test(homeBody));

    const settingsBody = await (await fetch(base + '/settings.html')).text();
    check('servedSettingsMultiAndChats', /projectTabs/.test(settingsBody) && /btnSaveChats/.test(settingsBody) && /btnPickWork/.test(settingsBody));

    const updatesBody = await (await fetch(base + '/updates.html')).text();
    check('servedUpdatesPage', /btnUpgradeClaude/.test(updatesBody) && /btnUpgradeCloudcli/.test(updatesBody) && /btnCheckUpdates/.test(updatesBody));

    const idx = await (await fetch(base + '/')).text();
    check('servedIndexBounce', /cloudcli\/status/.test(idx) && /location\.replace/.test(idx));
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
