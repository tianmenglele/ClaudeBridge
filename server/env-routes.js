'use strict';
/**
 * Wizard run-route selection: local / vm / vps.
 * Inspired by Claude-Guardian's three parallel routes — original TAKT MIT code.
 */

const ROUTES = {
  local: {
    id: 'local',
    label: '本机（Windows）',
    short: '本机',
    needsRemoteSsh: false,
    blurb: 'Claude Code 跑在这台 Windows 上。适合本机代理 / 防火墙路线；不通过 SSH 改装远程机。',
    connectLabel: null,
  },
  vm: {
    id: 'vm',
    label: '虚拟机（VM）',
    short: '虚拟机',
    needsRemoteSsh: true,
    blurb: 'Claude Code 跑在虚拟机里（如 Hyper-V / VMware / 其它 Linux 客机）。用 SSH 连过去准备环境；注册登录建议在同一 VM 环境完成。',
    connectLabel: '填写虚拟机 SSH',
  },
  vps: {
    id: 'vps',
    label: '云服务器（VPS）',
    short: 'VPS',
    needsRemoteSsh: true,
    blurb: 'Claude Code 跑在已买好的 Linux VPS 上。本机只做工作台与项目源；官方登录建议在 VPS 环境完成。',
    connectLabel: '填写已有 VPS',
  },
};

const PROJECT_SOURCES = {
  windows: { id: 'windows', label: 'Windows 本机目录（推荐与 TAKT 工作台一致）' },
  remote: { id: 'remote', label: '远程机上的目录（项目主要在 VM/VPS）' },
};

function listRoutes() {
  return Object.values(ROUTES).map((r) => ({
    id: r.id,
    label: r.label,
    short: r.short,
    needsRemoteSsh: r.needsRemoteSsh,
    blurb: r.blurb,
    connectLabel: r.connectLabel,
  }));
}

function normalizeRoute(id) {
  const key = String(id || '').trim().toLowerCase();
  if (ROUTES[key]) return ROUTES[key];
  return null;
}

function normalizeChoices(raw = {}, routeId = 'vps') {
  const route = normalizeRoute(routeId) || ROUTES.vps;
  const projectSource = String(raw.projectSource || 'windows').toLowerCase() === 'remote' ? 'remote' : 'windows';
  const wantNovnc = !!raw.wantNovnc && route.needsRemoteSsh;
  const wantLiveness = raw.wantLiveness !== false; // default on for remote, still user-toggleable
  const wantTempBbr = !!raw.wantTempBbr && route.needsRemoteSsh;
  const wantGit = raw.wantGit !== false;
  const autoAptBasics = raw.autoAptBasics !== false; // tmux/python/curl if missing
  const installNodeClaude = raw.installNodeClaude !== false;
  const wantCloudCli = !!raw.wantCloudCli; // local: helper page; remote: optional install
  const wantZhLocale = !!raw.wantZhLocale && route.needsRemoteSsh;
  const wantTimezone = !!raw.wantTimezone && route.needsRemoteSsh;
  const timezone = String(raw.timezone || 'Asia/Shanghai').replace(/[^A-Za-z0-9_/+-]/g, '') || 'Asia/Shanghai';
  // 用户声明环境已就绪：连接+指纹后可跳过预检/安装，直接验证授权
  const skipInstall = !!raw.skipInstall && route.needsRemoteSsh;
  // Safe Code–aligned optional deploy (default off; user opts in)
  const wantAptPrep = !!raw.wantAptPrep && route.needsRemoteSsh && !skipInstall;
  const wantWorkUser = !!raw.wantWorkUser && route.needsRemoteSsh && !skipInstall;
  const wantXfceXrdp = !!raw.wantXfceXrdp && route.needsRemoteSsh && !skipInstall;
  const wantChrome = !!raw.wantChrome && route.needsRemoteSsh && !skipInstall;
  const wantFcitx5 = !!raw.wantFcitx5 && route.needsRemoteSsh && !skipInstall;
  const wantWebdav = !!raw.wantWebdav && route.needsRemoteSsh && !skipInstall;
  const workUsername = String(raw.workUsername || 'workspace').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'workspace';
  const workHostname = String(raw.workHostname || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 63);
  return {
    projectSource,
    wantNovnc,
    wantLiveness: route.needsRemoteSsh ? wantLiveness : false,
    wantTempBbr,
    wantGit: route.needsRemoteSsh ? wantGit : false,
    autoAptBasics: route.needsRemoteSsh ? autoAptBasics : false,
    installNodeClaude: skipInstall ? false : installNodeClaude,
    wantCloudCli,
    wantZhLocale,
    wantTimezone,
    timezone: route.needsRemoteSsh ? timezone : null,
    skipInstall,
    wantAptPrep,
    wantWorkUser,
    wantXfceXrdp,
    wantChrome,
    wantFcitx5,
    wantWebdav,
    workUsername: route.needsRemoteSsh ? workUsername : null,
    workHostname: route.needsRemoteSsh ? workHostname : null,
  };
}

function buildExecLocation(routeId, choices = {}) {
  const route = normalizeRoute(routeId) || ROUTES.vps;
  const c = normalizeChoices(choices, route.id);
  return {
    model: route.id, // local | vm | vps
    projectSource: c.projectSource,
    engines: 'windows',
    platform: process.platform,
    routeLabel: route.label,
  };
}

function stepsForRoute(routeId, choices = null) {
  const route = normalizeRoute(routeId);
  if (!route) {
    return ['route'];
  }
  if (!route.needsRemoteSsh) {
    return ['route', 'preflight', 'plan', 'auth', 'done'];
  }
  const c = choices ? normalizeChoices(choices, route.id) : null;
  // 环境已就绪：侧栏不再展示环境检查 / 变更清单
  if (c && c.skipInstall) {
    return ['route', 'connect', 'fingerprint', 'auth', 'done'];
  }
  return ['route', 'connect', 'fingerprint', 'preflight', 'plan', 'auth', 'done'];
}

function applyChoicesToOptionalDefaults(optionalCandidates, choices = {}) {
  const c = choices || {};
  return (optionalCandidates || []).map((item) => {
    const next = { ...item };
    if (item.optionalNoteOnly) return next;
    if (item.id === 'novnc_stack') next.defaultSelected = !!c.wantNovnc && !item.blocked;
    if (item.id === 'bbr_temp') next.defaultSelected = !!c.wantTempBbr && !item.blocked;
    if (item.id === 'cloudcli_stack') next.defaultSelected = !!c.wantCloudCli && !item.blocked;
    if (item.id === 'zh_locale') next.defaultSelected = !!c.wantZhLocale && !item.blocked;
    if (item.id === 'timezone_set') next.defaultSelected = !!c.wantTimezone && !item.blocked;
    if (item.id === 'git') next.defaultSelected = c.wantGit !== false && !item.blocked;
    if (item.id === 'swapfile' || item.id === 'earlyoom') {
      next.defaultSelected = !!c.wantLiveness && !item.blocked && (item.defaultSelected || c.wantLiveness);
      if (!c.wantLiveness) next.defaultSelected = false;
    }
    return next;
  });
}

module.exports = {
  ROUTES,
  PROJECT_SOURCES,
  listRoutes,
  normalizeRoute,
  normalizeChoices,
  buildExecLocation,
  stepsForRoute,
  applyChoicesToOptionalDefaults,
};
