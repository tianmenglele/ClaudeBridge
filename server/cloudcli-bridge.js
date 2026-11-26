'use strict';
/**
 * CloudCLI (AGPL) bridge — run/open as a separate process.
 * TAKT does NOT vendor CloudCLI source; we only probe 3001, spawn local install, and return tunnel hints.
 * VPS mode: SSH -L to a raw loopback port, then cloudcli-quota-proxy on publicPort (prefer 3001)
 * injects a TAKT quota widget into HTML responses — never patches CloudCLI files.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn, execFile } = require('child_process');
const { createCloudCliQuotaProxy } = require('./cloudcli-quota-proxy');
const claudeUsage = require('./claude-usage');
const vpsSafeBrowser = require('./vps-safe-browser');

const CLOUDCLI_URL = 'http://127.0.0.1:3001/';
const CLOUDCLI_PORT = 3001;
const DEFAULT_REMOTE_CLOUDCLI_PORT = 3101;
const RUNTIME_DIR = path.join(__dirname, '..', 'work', 'cloudcli-runtime');
const WORKDIR_HINT = path.join(RUNTIME_DIR, 'takt-workdir-hint.json');

let localChild = null;
let tunnelChild = null;
let mcpTunnelChild = null;
let mcpTunnelPort = 18765;
let mcpTunnelError = '';
let mcpTunnelWanted = false;
let mcpReconnectTimer = null;
let mcpReconnectDebounceTimer = null;
let mcpReconnectStopped = false;
let mcpReconnectOpts = null;
let mcpReconnectBackoffMs = 1500;
let sshBridgeChild = null;
let sshBridgeRemotePort = 2222;
let sshBridgeLocalPort = 22;
let sshBridgeError = '';
let lastStartError = '';
let lastMode = null; // 'local' | 'vps-tunnel' | null
let boundTunnelPort = null; // public local loopback port (quota proxy → raw SSH tunnel)
let boundRemotePort = DEFAULT_REMOTE_CLOUDCLI_PORT;
let rawTunnelPort = null; // SSH -L local port (upstream of quota proxy)
let quotaProxyHandle = null; // { server, port, close }
let lastRemoteMeta = null;
let cleanupHooked = false;

function getClaudeUsageForProxy(opts) {
  const vpsWizard = require('./vps-wizard');
  const claudeChatsMount = require('./claude-chats-mount');
  return claudeUsage.fetchClaudeUsage(
    {
      vpsWizard,
      getChatsRoot: () => claudeChatsMount.getChatsRoot(),
    },
    opts || {}
  );
}

function resolveBindHostFromPrefs() {
  try {
    const uiPrefs = require('./ui-prefs');
    const ra = (uiPrefs.load() || {}).cloudcliRemoteAccess || {};
    if (ra.enabled === true && ra.acked === true) return '0.0.0.0';
  } catch {
    /* default loopback */
  }
  return '127.0.0.1';
}

function stopQuotaProxy() {
  const h = quotaProxyHandle;
  quotaProxyHandle = null;
  if (!h) return;
  try {
    if (typeof h.close === 'function') {
      const p = h.close();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } else if (h.server) {
      h.server.close();
    }
  } catch {
    /* ignore */
  }
}

function getProxyBindInfo() {
  const h = quotaProxyHandle;
  return {
    proxyPort: boundTunnelPort || (h && h.port) || null,
    upstreamPort: rawTunnelPort || null,
    bindHost: (h && h.bindHost) || resolveBindHostFromPrefs(),
    listening: !!(h && h.server && h.server.listening),
  };
}

async function startQuotaProxy(publicPort, upstreamPort, bindHostOverride) {
  stopQuotaProxy();
  const bindHost = bindHostOverride === '0.0.0.0' || bindHostOverride === '127.0.0.1'
    ? bindHostOverride
    : resolveBindHostFromPrefs();
  const handle = createCloudCliQuotaProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort,
    listenPort: publicPort,
    bindHost,
    getClaudeUsage: getClaudeUsageForProxy,
    getResetBrowserStatus: () => {
      const st = vpsSafeBrowser.getStatus({ vpsWizard: require('./vps-wizard') });
      const cached = claudeUsage.peekCachedUsage();
      return {
        ...st,
        resetCard: claudeUsage.normalizeResetCard(cached && cached.resetCard),
      };
    },
    openResetBrowser: (o) => vpsSafeBrowser.openResetUsageBrowser({
      dryRun: !!(o && o.dryRun === true),
      action: (o && o.action) || 'inspect',
      vpsWizard: require('./vps-wizard'),
    }),
    checkResetCards: (o) => vpsSafeBrowser.checkResetCards({
      mode: (o && o.mode) || 'api',
      force: !(o && o.force === false),
      vpsWizard: require('./vps-wizard'),
      getChatsRoot: () => require('./claude-chats-mount').getChatsRoot(),
    }),
    getLocale: () => {
      try {
        const uiPrefs = require('./ui-prefs');
        const prefs = uiPrefs.load();
        return uiPrefs.normalizeLocale(prefs && prefs.locale);
      } catch {
        return 'zh-CN';
      }
    },
    getBridgeToken: () => {
      try {
        const vpd = require('./vps-public-direct');
        return vpd.getActiveBridgeToken();
      } catch {
        return null;
      }
    },
    getRemoteAccessEnabled: () => {
      try {
        const uiPrefs = require('./ui-prefs');
        const ra = uiPrefs.normalizeCloudcliRemoteAccess((uiPrefs.load() || {}).cloudcliRemoteAccess || {});
        return !!ra.enabled;
      } catch {
        return false;
      }
    },
    filterClaudeModels: async (payload) => {
      const filterMod = require('./claude-models-filter');
      const claudeUsage = require('./claude-usage');
      const uiPrefs = require('./ui-prefs');
      const supported = await filterMod.getSupportedModelsCached({ vpsWizard: require('./vps-wizard') });
      const meta = filterMod.peekSupportedModelsMeta();
      const hideCreditsOnly = filterMod.shouldHideCreditsOnlyModels(claudeUsage.peekCachedUsage(), meta);
      const cm = uiPrefs.normalizeClaudeModels((uiPrefs.load() || {}).claudeModels || {});
      return filterMod.filterClaudeModelsPayload(payload, supported, {
        showLegacy: cm.showLegacy,
        hideCreditsOnly,
        meta,
      });
    },
    getModelsPrefs: () => {
      const filterMod = require('./claude-models-filter');
      const claudeUsage = require('./claude-usage');
      const uiPrefs = require('./ui-prefs');
      const cm = uiPrefs.normalizeClaudeModels((uiPrefs.load() || {}).claudeModels || {});
      const meta = filterMod.peekSupportedModelsMeta();
      const hideCreditsOnly = filterMod.shouldHideCreditsOnlyModels(claudeUsage.peekCachedUsage(), meta);
      const summary = filterMod.summarizeSupportedModels(filterMod.peekSupportedModelsCached(), {
        hideCreditsOnly,
        meta,
      });
      return {
        showLegacy: cm.showLegacy,
        hideCreditsOnly,
        primaryCount: summary.primaryCount,
        supportedCount: summary.supportedCount,
        legacyCount: summary.legacyCount,
        hiddenCreditsCount: summary.hiddenCreditsCount,
        hiddenCreditsModels: summary.hiddenCreditsModels,
        modelEfforts: summary.modelEfforts || {},
      };
    },
    setModelsPrefs: (showLegacy) => {
      const filterMod = require('./claude-models-filter');
      const claudeUsage = require('./claude-usage');
      const uiPrefs = require('./ui-prefs');
      const saved = uiPrefs.save({ claudeModels: { showLegacy: !!showLegacy } });
      const cm = uiPrefs.normalizeClaudeModels(saved && saved.claudeModels);
      const meta = filterMod.peekSupportedModelsMeta();
      const hideCreditsOnly = filterMod.shouldHideCreditsOnlyModels(claudeUsage.peekCachedUsage(), meta);
      const summary = filterMod.summarizeSupportedModels(filterMod.peekSupportedModelsCached(), {
        hideCreditsOnly,
        meta,
      });
      return {
        showLegacy: cm.showLegacy,
        hideCreditsOnly,
        primaryCount: summary.primaryCount,
        supportedCount: summary.supportedCount,
        legacyCount: summary.legacyCount,
        hiddenCreditsCount: summary.hiddenCreditsCount,
        hiddenCreditsModels: summary.hiddenCreditsModels,
        modelEfforts: summary.modelEfforts || {},
      };
    },
  });
  try {
    if (handle.ready) await handle.ready;
  } catch (e) {
    try { await handle.close(); } catch { /* ignore */ }
    throw new Error(
      `额度代理未能监听 ${bindHost}:${publicPort}` +
        (e && e.message ? `（${e.message}）` : '')
    );
  }
  quotaProxyHandle = handle;
  return handle;
}

/**
 * Hot-reload proxy listen address without tearing down the VPS SSH raw tunnel.
 * @param {boolean} enabled
 */
async function setRemoteAccessBind(enabled) {
  const want = enabled ? '0.0.0.0' : '127.0.0.1';
  if (!quotaProxyHandle || !boundTunnelPort || !rawTunnelPort) {
    return {
      ok: true,
      rebound: false,
      note: '代理尚未启动，下次启动 CloudCLI 隧道时将按新绑定生效',
      ...getProxyBindInfo(),
      bindHost: want,
    };
  }
  const cur = quotaProxyHandle.bindHost || '127.0.0.1';
  if (cur === want && quotaProxyHandle.server && quotaProxyHandle.server.listening) {
    return { ok: true, rebound: false, ...getProxyBindInfo() };
  }
  const pub = boundTunnelPort;
  const up = rawTunnelPort;
  // Keep SSH child alive — only rebind the quota proxy.
  stopQuotaProxy();
  try {
    await startQuotaProxy(pub, up, want);
    return { ok: true, rebound: true, ...getProxyBindInfo() };
  } catch (e) {
    // Best-effort fallback to loopback so local access still works.
    try {
      await startQuotaProxy(pub, up, '127.0.0.1');
    } catch {
      /* ignore */
    }
    return {
      ok: false,
      rebound: false,
      error: e && e.message ? e.message : String(e),
      ...getProxyBindInfo(),
    };
  }
}

function tunnelUrl(port) {
  const p = Number(port) || CLOUDCLI_PORT;
  return `http://127.0.0.1:${p}/`;
}

function activeTunnelUrl() {
  return boundTunnelPort ? tunnelUrl(boundTunnelPort) : CLOUDCLI_URL;
}

/**
 * Prefer 3001 when it is free. If something is already listening, ask the OS
 * for another loopback port. Does not kill the occupant.
 */
function findFreeLoopbackPort(prefer = CLOUDCLI_PORT) {
  const tryListen = (port) => new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    const finish = (value) => {
      try { srv.close(() => resolve(value)); } catch { resolve(value); }
    };
    srv.once('error', () => {
      try { srv.close(() => resolve(null)); } catch { resolve(null); }
    });
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const addr = srv.address();
      const bound = addr && typeof addr === 'object' ? addr.port : port;
      finish(bound || null);
    });
  });
  return (async () => {
    if (prefer) {
      const preferred = await tryListen(prefer);
      if (preferred) return preferred;
    }
    const ephemeral = await tryListen(0);
    if (!ephemeral) throw new Error('无法分配本机空闲回环端口');
    return ephemeral;
  })();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function wantsVpsConnection(connection, route) {
  const r = route != null ? String(route).trim().toLowerCase() : '';
  if (r === 'local') return false;
  const host = connection && connection.host != null ? String(connection.host).trim() : '';
  return !!(host && host.toLowerCase() !== 'local');
}

function isTunnelChildAlive() {
  return isChildProcessAlive(tunnelChild);
}

function modeLabelOf(mode) {
  if (mode === 'vps-tunnel' || mode === 'tunnel') return 'VPS 远端 CloudCLI（隧道）';
  if (mode === 'local') return '本机 CloudCLI';
  return '未连接';
}

function normalizeMode(mode) {
  if (mode === 'tunnel') return 'vps-tunnel';
  return mode || null;
}

function execFileAsync(cmd, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    execFile(cmd, args, {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 2 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout || '',
        stderr: stderr || '',
        error: err && err.message ? err.message : (err ? String(err) : null),
      });
    });
  });
}

function killChild(child) {
  if (!child || child.killed) return;
  try { child.kill(); } catch { /* ignore */ }
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
  } catch { /* ignore */ }
}

function isSchemeAActive() {
  try {
    const uiPrefs = require('./ui-prefs');
    const p = uiPrefs.load();
    const lt = uiPrefs.normalizeLocalTools(p && p.localTools);
    return ((lt && lt.activeScheme) || 'A') === 'A';
  } catch {
    return true;
  }
}

function stopMcpReconnectWatchdog() {
  mcpReconnectStopped = true;
  mcpTunnelWanted = false;
  if (mcpReconnectTimer) {
    try { clearInterval(mcpReconnectTimer); } catch { /* ignore */ }
    mcpReconnectTimer = null;
  }
  if (mcpReconnectDebounceTimer) {
    try { clearTimeout(mcpReconnectDebounceTimer); } catch { /* ignore */ }
    mcpReconnectDebounceTimer = null;
  }
  mcpReconnectOpts = null;
  mcpReconnectBackoffMs = 1500;
}

/**
 * Unexpected ssh -R 18765 exit → debounce 1.5s reconnect (exp backoff ≤15s).
 * Cancelled by stopMcpReconnectWatchdog / scheme switch / stopManagedProcesses.
 */
function scheduleMcpFastReconnect(reason) {
  if (mcpReconnectStopped || !mcpTunnelWanted) return;
  if (!mcpReconnectOpts || !mcpReconnectOpts.connection) return;
  if (mcpReconnectDebounceTimer) return; // single in-flight debounce
  const delay = Math.min(15000, Math.max(1500, mcpReconnectBackoffMs || 1500));
  mcpReconnectDebounceTimer = setTimeout(async () => {
    mcpReconnectDebounceTimer = null;
    if (mcpReconnectStopped || !mcpTunnelWanted) return;
    if (!isSchemeAActive()) return;
    if (isMcpTunnelAlive()) {
      mcpReconnectBackoffMs = 1500;
      return;
    }
    try {
      const res = await ensureMcpReverseTunnel({
        ...mcpReconnectOpts,
        forceRestart: true,
        enableReconnect: true,
      });
      if (res && res.ok) mcpReconnectBackoffMs = 1500;
      else {
        mcpReconnectBackoffMs = Math.min(15000, (mcpReconnectBackoffMs || 1500) * 2);
        scheduleMcpFastReconnect('retry-fail');
      }
    } catch {
      mcpReconnectBackoffMs = Math.min(15000, (mcpReconnectBackoffMs || 1500) * 2);
      scheduleMcpFastReconnect('retry-err');
    }
  }, delay);
  if (mcpReconnectDebounceTimer && typeof mcpReconnectDebounceTimer.unref === 'function') {
    mcpReconnectDebounceTimer.unref();
  }
}

function startMcpReconnectWatchdog(opts = {}) {
  if (mcpReconnectDebounceTimer) {
    try { clearTimeout(mcpReconnectDebounceTimer); } catch { /* ignore */ }
    mcpReconnectDebounceTimer = null;
  }
  if (mcpReconnectTimer) {
    try { clearInterval(mcpReconnectTimer); } catch { /* ignore */ }
    mcpReconnectTimer = null;
  }
  mcpReconnectStopped = false;
  mcpTunnelWanted = true;
  mcpReconnectOpts = { ...opts };
  mcpReconnectBackoffMs = 1500;
  // Slow safety net only — primary path is exit/close → scheduleMcpFastReconnect(1.5s).
  mcpReconnectTimer = setInterval(() => {
    if (mcpReconnectStopped || !mcpTunnelWanted) return;
    if (!isSchemeAActive()) return;
    if (isMcpTunnelAlive()) return;
    scheduleMcpFastReconnect('watchdog');
  }, 30000);
  if (mcpReconnectTimer && typeof mcpReconnectTimer.unref === 'function') mcpReconnectTimer.unref();
}

/** Used by server.js scheme A activation to arm fast reconnect after ssh -R 18765 is up. */
function armSchemeAMcpTunnelReconnect(opts = {}) {
  startMcpReconnectWatchdog(opts);
  return { ok: true, armed: true };
}

function stopManagedProcesses() {
  stopMcpReconnectWatchdog();
  stopQuotaProxy();
  rawTunnelPort = null;
  killChild(localChild);
  localChild = null;
  killChild(tunnelChild);
  tunnelChild = null;
  killChild(mcpTunnelChild);
  mcpTunnelChild = null;
  killChild(sshBridgeChild);
  sshBridgeChild = null;
  try { vpsSafeBrowser.stopSocksTunnel(); } catch { /* ignore */ }
}

function isChildProcessAlive(child) {
  return !!(child && child.pid && !child.killed && child.exitCode === null);
}

function isMcpTunnelAlive() {
  return isChildProcessAlive(mcpTunnelChild);
}

function mcpTunnelStatus() {
  return {
    active: isMcpTunnelAlive(),
    pid: isMcpTunnelAlive() ? mcpTunnelChild.pid : null,
    localPort: mcpTunnelPort,
    remotePort: mcpTunnelPort,
    error: mcpTunnelError || null,
  };
}

async function killLocalReverseTunnelSshAsync(remotePort, localPort) {
  const rp = Number(remotePort);
  const lp = Number(localPort);
  if (!Number.isInteger(rp) || rp <= 0 || !Number.isInteger(lp) || lp <= 0) return [];
  if (process.platform === 'win32') {
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$pat = '-R\\s+["'']?(127\\.0\\.0\\.1:)?${rp}:127\\.0\\.0\\.1:${lp}'`,
      "$ids = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -match '^ssh(\\.exe)?$' -and ($_.CommandLine -notmatch 'Get-CimInstance') -and ($_.CommandLine -match $pat) } | ForEach-Object { [int]$_.ProcessId })",
      "if ($ids.Count -gt 0) { Stop-Process -Id $ids -Force -ErrorAction SilentlyContinue; Write-Output ($ids -join ',') }",
    ].join('; ');
    const r = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], 7000);
    const killed = String(r.stdout || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (killed.length) await sleep(600);
    return killed;
  }
  await execFileAsync('pkill', ['-f', `-R.*${rp}:127\\.0\\.0\\.1:${lp}`], 3000);
  await sleep(400);
  return [];
}

/** Kill orphan ssh -L 127.0.0.1:*:127.0.0.1:<remotePort> forwards (CloudCLI tunnel leftovers). */
async function killLocalForwardTunnelSshAsync(remotePort) {
  const rp = Number(remotePort);
  if (!Number.isInteger(rp) || rp <= 0) return [];
  if (process.platform === 'win32') {
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$pat = '-L\\s+["'']?127\\.0\\.0\\.1:\\d+:127\\.0\\.0\\.1:${rp}\\b'`,
      "$ids = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -match '^ssh(\\.exe)?$' -and ($_.CommandLine -notmatch 'Get-CimInstance') -and ($_.CommandLine -match $pat) } | ForEach-Object { [int]$_.ProcessId })",
      "if ($ids.Count -gt 0) { Stop-Process -Id $ids -Force -ErrorAction SilentlyContinue; Write-Output ($ids -join ',') }",
    ].join('; ');
    const r = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], 7000);
    const killed = String(r.stdout || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (killed.length) await sleep(600);
    return killed;
  }
  await execFileAsync('pkill', ['-f', `-L.*127\\.0\\.0\\.1:[0-9]+:127\\.0\\.0\\.1:${rp}`], 3000);
  await sleep(400);
  return [];
}

function stopMcpReverseTunnel() {
  mcpTunnelWanted = false;
  stopMcpReconnectWatchdog();
  const old = mcpTunnelChild;
  mcpTunnelChild = null;
  killChild(old);
  mcpTunnelError = '';
  return { ok: true };
}

async function stopMcpReverseTunnelAsync(mcpPort = mcpTunnelPort || 18765) {
  stopMcpReverseTunnel();
  const killed = await killLocalReverseTunnelSshAsync(mcpPort, mcpPort);
  return { ok: true, killedPids: killed };
}

function isSshBridgeAlive() {
  return isChildProcessAlive(sshBridgeChild);
}

function sshBridgeStatus() {
  return {
    active: isSshBridgeAlive(),
    pid: isSshBridgeAlive() ? sshBridgeChild.pid : null,
    remotePort: sshBridgeRemotePort,
    localPort: sshBridgeLocalPort,
    error: sshBridgeError || null,
  };
}

function stopSshReverseBridge() {
  killChild(sshBridgeChild);
  sshBridgeChild = null;
  sshBridgeError = '';
  return { ok: true };
}

async function prepareNativeSshEnv(conn) {
  let sshExec = null;
  try { sshExec = require('./ssh-exec'); } catch { sshExec = null; }
  let env = { ...process.env };
  if (sshExec && typeof sshExec.nativeEnv === 'function') {
    const extra = await sshExec.nativeEnv({
      host: String(conn.host || '').trim(),
      user: String(conn.user || 'root').trim(),
      port: Number(conn.port || 22),
      authMethod: conn.authMethod || 'password',
      identityFile: conn.identityFile,
      configAlias: conn.configAlias,
    });
    env = { ...env, ...extra };
  }
  return env;
}

async function spawnReverseTunnelChild({ conn, remotePort, localPort, logName, label, onExitError }) {
  const host = String(conn.host || '').trim();
  const user = String(conn.user || 'root').trim();
  const port = Number(conn.port || 22);
  const env = await prepareNativeSshEnv(conn);
  const logPath = path.join(RUNTIME_DIR, logName);
  try { fs.mkdirSync(RUNTIME_DIR, { recursive: true }); } catch { /* ignore */ }
  const forward = `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`;
  const args = [
    '-N',
    '-R', forward,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'TCPKeepAlive=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-p', String(port),
    `${user}@${host}`,
  ];
  try { fs.appendFileSync(logPath, `\n---- ${label} ${new Date().toISOString()} ${user}@${host}:${port} -R ${forward} ----\n`); } catch { /* ignore */ }
  const outFd = fs.openSync(logPath, 'a');
  const child = spawn('ssh', args, {
    env,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    windowsHide: true,
  });
  try { fs.closeSync(outFd); } catch { /* ignore */ }
  child.unref();
  child.on('exit', (code) => {
    if (code !== 0 && code !== null && onExitError) {
      onExitError(`SSH 反向隧道退出 (code=${code})`);
    }
  });
  return { child, logPath };
}

function bindMcpTunnelExitHandlers(child) {
  if (!child) return;
  const onGone = (ev) => {
    if (mcpTunnelChild !== child) return;
    mcpTunnelChild = null;
    if (!mcpTunnelWanted || mcpReconnectStopped) return;
    scheduleMcpFastReconnect(ev);
  };
  child.on('exit', () => onGone('exit'));
  child.on('close', () => onGone('close'));
}

/**
 * 启动/复用 SSH 反向隧道：VPS 127.0.0.1:<mcpPort> -> 本机 127.0.0.1:<mcpPort>
 * 仅监听 VPS 回环地址，绝不暴露公网，也不泄露本机公网 IP。
 */
async function ensureMcpReverseTunnel(opts = {}) {
  ensureCleanupHooks();
  const conn = opts.connection || {};
  const mcpPort = Number(opts.mcpPort || 18765);
  mcpTunnelPort = mcpPort;
  const host = String(conn.host || '').trim();
  if (!host || !wantsVpsConnection(conn, opts.route)) {
    return { ok: false, error: '尚未配置有效的 VPS SSH 连接' };
  }
  mcpTunnelWanted = true;
  if (!opts.forceRestart && isMcpTunnelAlive()) {
    if (opts.enableReconnect !== false) startMcpReconnectWatchdog({ connection: conn, route: opts.route, mcpPort });
    return { ok: true, already: true, pid: mcpTunnelChild.pid, port: mcpPort };
  }
  const oldChild = mcpTunnelChild;
  mcpTunnelChild = null; // detach before kill so exit handlers do not race-respawn mid-restart
  killChild(oldChild);
  mcpTunnelError = '';
  await killLocalReverseTunnelSshAsync(mcpPort, mcpPort);

  const attemptSpawn = async () => {
    let spawned;
    try {
      spawned = await spawnReverseTunnelChild({
        conn,
        remotePort: mcpPort,
        localPort: mcpPort,
        logName: 'mcp-reverse-tunnel.log',
        label: 'mcp-tunnel',
        onExitError: (msg) => { mcpTunnelError = msg; },
      });
    } catch (e) {
      mcpTunnelError = '无法准备 SSH 凭据：' + (e && e.message ? e.message : String(e));
      return { ok: false, error: mcpTunnelError, forwardFailed: false };
    }
    mcpTunnelChild = spawned.child;
    bindMcpTunnelExitHandlers(spawned.child);

    for (let i = 0; i < 10; i++) {
      await sleep(300);
      if (!isMcpTunnelAlive()) {
        let tail = '';
        try { tail = fs.readFileSync(spawned.logPath, 'utf8').slice(-400).trim(); } catch { /* ignore */ }
        mcpTunnelError = tail || mcpTunnelError || 'SSH 反向隧道未能保持运行';
        return {
          ok: false,
          error: mcpTunnelError,
          log: spawned.logPath,
          forwardFailed: /remote port forwarding failed for listen port/i.test(mcpTunnelError),
        };
      }
    }
    return { ok: true, pid: mcpTunnelChild.pid, port: mcpPort, log: spawned.logPath };
  };

  let res = await attemptSpawn();
  if (!res.ok && res.forwardFailed) {
    await sleep(1200);
    await killLocalReverseTunnelSshAsync(mcpPort, mcpPort);
    mcpTunnelError = '';
    res = await attemptSpawn();
  }
  if (res && res.ok && opts.enableReconnect !== false) {
    startMcpReconnectWatchdog({
      connection: conn,
      route: opts.route,
      mcpPort,
    });
  }
  return res;
}

/**
 * 启动/复用方案 B SSH 反向隧道：VPS 127.0.0.1:<remotePort> -> 本机 OpenSSH 127.0.0.1:<localSshPort>
 */
async function ensureSshReverseBridge(opts = {}) {
  ensureCleanupHooks();
  const conn = opts.connection || {};
  const remotePort = Number(opts.remotePort || 2222);
  const localSshPort = Number(opts.localSshPort || 22);
  const host = String(conn.host || '').trim();
  if (!host || !wantsVpsConnection(conn, opts.route)) {
    return { ok: false, error: '尚未配置有效的 VPS SSH 连接' };
  }
  if (!opts.forceRestart && isSshBridgeAlive() && sshBridgeRemotePort === remotePort && sshBridgeLocalPort === localSshPort) {
    return { ok: true, already: true, pid: sshBridgeChild.pid, remotePort, localPort: localSshPort };
  }
  killChild(sshBridgeChild);
  sshBridgeChild = null;
  sshBridgeRemotePort = remotePort;
  sshBridgeLocalPort = localSshPort;
  sshBridgeError = '';

  let spawned;
  try {
    spawned = await spawnReverseTunnelChild({
      conn,
      remotePort,
      localPort: localSshPort,
      logName: 'ssh-reverse-bridge.log',
      label: 'ssh-bridge',
      onExitError: (msg) => { sshBridgeError = msg; },
    });
  } catch (e) {
    sshBridgeError = '无法准备 SSH 凭据：' + (e && e.message ? e.message : String(e));
    return { ok: false, error: sshBridgeError };
  }
  sshBridgeChild = spawned.child;

  for (let i = 0; i < 10; i++) {
    await sleep(300);
    if (!isSshBridgeAlive()) {
      let tail = '';
      try { tail = fs.readFileSync(spawned.logPath, 'utf8').slice(-400).trim(); } catch { /* ignore */ }
      sshBridgeError = tail || sshBridgeError || '方案 B SSH 反向隧道未能保持运行';
      return { ok: false, error: sshBridgeError, log: spawned.logPath };
    }
  }
  return { ok: true, pid: sshBridgeChild.pid, remotePort, localPort: localSshPort, log: spawned.logPath };
}

function ensureCleanupHooks() {
  if (cleanupHooked) return;
  cleanupHooked = true;
  const bye = () => { try { stopManagedProcesses(); } catch { /* ignore */ } };
  process.once('exit', bye);
  process.once('SIGINT', () => { bye(); process.exit(0); });
  process.once('SIGTERM', () => { bye(); process.exit(0); });
}

async function describePid(pid) {
  const id = Number(pid);
  if (!id || id <= 0) return { pid: id, name: '', cmdline: '' };
  if (process.platform === 'win32') {
    const r = await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-Command',
      `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${id}"; if($p){ Write-Output ($p.Name+'|'+$p.CommandLine) } else { Write-Output 'unknown|' }`,
    ], 12000);
    const line = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || 'unknown|';
    const idx = line.indexOf('|');
    const name = idx >= 0 ? line.slice(0, idx).trim() : line.trim();
    const cmdline = idx >= 0 ? line.slice(idx + 1).trim() : '';
    return { pid: id, name, cmdline };
  }
  const r = await execFileAsync('ps', ['-p', String(id), '-o', 'comm=,args='], 5000);
  const line = String(r.stdout || '').trim();
  const parts = line.split(/\s+/);
  return { pid: id, name: parts[0] || '', cmdline: line };
}

async function listListenersOn3001() {
  const owners = [];
  const seen = new Set();
  if (process.platform === 'win32') {
    const r = await execFileAsync('netstat', ['-ano', '-p', 'tcp'], 10000);
    for (const raw of String(r.stdout || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!/LISTENING/i.test(line)) continue;
      if (!/[:.]3001\b/.test(line) && !/:3001\s/.test(line)) continue;
      // Prefer loopback / any-local listeners that block our -L bind
      if (!/127\.0\.0\.1:3001|0\.0\.0\.0:3001|\[::1\]:3001|\[::\]:3001|:3001\s/.test(line)
        && !/\s3001\s/.test(line)) continue;
      const cols = line.split(/\s+/);
      const pid = Number(cols[cols.length - 1]);
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      owners.push(await describePid(pid));
    }
    return owners;
  }
  const ss = await execFileAsync('ss', ['-ltnp', `sport = :${CLOUDCLI_PORT}`], 8000);
  if (ss.ok && ss.stdout) {
    const m = ss.stdout.matchAll(/pid=(\d+)/g);
    for (const hit of m) {
      const pid = Number(hit[1]);
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      owners.push(await describePid(pid));
    }
    if (owners.length) return owners;
  }
  const lsof = await execFileAsync('lsof', ['-nP', `-iTCP:${CLOUDCLI_PORT}`, '-sTCP:LISTEN'], 8000);
  for (const raw of String(lsof.stdout || '').split(/\n/).slice(1)) {
    const cols = raw.trim().split(/\s+/);
    const pid = Number(cols[1]);
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    owners.push(await describePid(pid));
  }
  return owners;
}

function isSafeToFreeForVpsTunnel(owner) {
  if (!owner || !owner.pid) return false;
  if (localChild && owner.pid === localChild.pid) return true;
  if (tunnelChild && owner.pid === tunnelChild.pid) return true;
  const name = String(owner.name || '').toLowerCase();
  const cmd = String(owner.cmdline || '').toLowerCase();
  if (name === 'node.exe' || name === 'node') return true;
  if (/cloudcli|claudecodeui|@cloudcli-ai/.test(cmd)) return true;
  if (name === 'ssh.exe' || name === 'ssh') {
    // Stale local forward occupying 3001 — replace with managed tunnel
    return /3001/.test(cmd) || /-l\s/.test(cmd) || /localforward|127\.0\.0\.1:3001/.test(cmd);
  }
  return false;
}

/**
 * Free local :3001 when it is leftover node/cloudcli or a stale ssh forward,
 * so VPS mode can bind a managed SSH -L tunnel. Refuses unknown PIDs.
 */
async function freeLocalPort3001ForVpsTunnel() {
  const freed = [];
  const blocked = [];
  // Drop our managed local CloudCLI first
  if (localChild) {
    const pid = localChild.pid;
    killChild(localChild);
    localChild = null;
    if (pid) freed.push({ pid, name: 'managed-local', reason: 'managed-local' });
  }
  const owners = await listListenersOn3001();
  for (const owner of owners) {
    if (tunnelChild && owner.pid === tunnelChild.pid) {
      // Will be replaced by startTunnel's killChild
      continue;
    }
    if (!isSafeToFreeForVpsTunnel(owner)) {
      blocked.push(owner);
      continue;
    }
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(owner.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        try { process.kill(owner.pid, 'SIGTERM'); } catch { /* ignore */ }
        try { process.kill(owner.pid, 'SIGKILL'); } catch { /* ignore */ }
      }
      freed.push({
        pid: owner.pid,
        name: owner.name,
        reason: /ssh/i.test(owner.name || '') ? 'stale-ssh-forward' : 'local-cloudcli-residue',
      });
    } catch (e) {
      blocked.push({ ...owner, error: e && e.message ? e.message : String(e) });
    }
  }
  for (let i = 0; i < 12; i++) {
    await sleep(250);
    const p = await probeLocal(500);
    if (!p.up) break;
  }
  const still = await probeLocal(600);
  return {
    ok: !still.up,
    freed,
    blocked,
    stillUp: !!still.up,
  };
}

function readTail(file, max = 4000) {
  try {
    if (!fs.existsSync(file)) return '';
    const buf = fs.readFileSync(file);
    return buf.slice(Math.max(0, buf.length - max)).toString('utf8');
  } catch {
    return '';
  }
}

function summarizeStartFailure(logText) {
  const t = String(logText || '');
  if (/better-sqlite3|bindings file|node-gyp|MSB\d+|VS C\+\+|visual studio/i.test(t)) {
    return '本机 CloudCLI 起不来：better-sqlite3 原生模块未编译（当前 Node 需要 VS C++ 工具链）。请改用远端 CloudCLI + SSH 隧道。';
  }
  if (/EADDRINUSE/i.test(t)) return '本机 3001 已被占用。';
  const line = t.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
  return line || 'CloudCLI 进程已退出。';
}

function httpJson(urlPath, timeoutMs = 1500, baseUrl) {
  const base = String(baseUrl || activeTunnelUrl()).replace(/\/$/, '');
  return new Promise((resolve) => {
    const req = http.get(base + urlPath, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch { /* ignore */ }
        resolve({
          ok: true,
          statusCode: res.statusCode,
          json,
          raw: raw.slice(0, 400),
        });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
    req.on('error', (e) => {
      resolve({ ok: false, error: e && e.message ? e.message : String(e) });
    });
  });
}

function probeUrl(url, timeoutMs = 1200) {
  const target = url || CLOUDCLI_URL;
  return new Promise((resolve) => {
    const req = http.get(target, { timeout: timeoutMs }, (res) => {
      res.resume();
      resolve({
        ok: true,
        up: res.statusCode >= 200 && res.statusCode < 500,
        statusCode: res.statusCode,
        url: target,
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: true, up: false, url: target, error: 'timeout' });
    });
    req.on('error', (e) => {
      resolve({ ok: true, up: false, url: target, error: e && e.message ? e.message : String(e) });
    });
  });
}

function probeLocal(timeoutMs = 1200) {
  return probeUrl(CLOUDCLI_URL, timeoutMs);
}

async function probeAuth(baseUrl) {
  const st = await httpJson('/api/auth/status', 1500, baseUrl || activeTunnelUrl());
  // 401/403 with JSON body is expected before login — do not treat as hard error spam.
  if (st.statusCode === 401 || st.statusCode === 403) {
    const needsSetup = !!(st.json && st.json.needsSetup);
    return {
      needsSetup,
      isAuthenticated: false,
      authNeeded: true,
      authProbeOk: true,
      softAuth: true,
      guide: needsSetup
        ? 'CloudCLI 首次使用：请在系统浏览器打开的页面创建账号（Create Account）。'
        : 'CloudCLI 需要登录。请在系统浏览器打开的页面登录后继续。',
    };
  }
  if (!st.ok || !st.json) {
    return {
      needsSetup: null,
      isAuthenticated: false,
      authNeeded: true,
      authProbeOk: false,
      error: st.error || ('HTTP ' + (st.statusCode || '?')),
    };
  }
  const needsSetup = !!st.json.needsSetup;
  const isAuthenticated = !!st.json.isAuthenticated;
  return {
    needsSetup,
    isAuthenticated,
    authNeeded: needsSetup || !isAuthenticated,
    authProbeOk: true,
    softAuth: needsSetup || !isAuthenticated,
    guide: needsSetup
      ? 'CloudCLI 首次使用：请在系统浏览器打开的页面创建账号（Create Account），完成后即可进入项目侧栏与 Chat/Shell/Files。'
      : (!isAuthenticated
        ? 'CloudCLI 需要登录。请在系统浏览器打开的页面登录后继续。'
        : null),
  };
}

function localBinCandidates() {
  const pkgBin = path.join(RUNTIME_DIR, 'node_modules', '@cloudcli-ai', 'cloudcli');
  const cliJs = path.join(pkgBin, 'dist-server', 'server', 'modules', 'cli', 'cli.js');
  const pkgJson = path.join(pkgBin, 'package.json');
  return { pkgBin, cliJs, pkgJson, installed: fs.existsSync(pkgJson) };
}

function writeWorkdirHint(hint) {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const extra = Array.isArray(hint && hint.extraDirs) ? hint.extraDirs : [];
    fs.writeFileSync(WORKDIR_HINT, JSON.stringify({
      ...hint,
      updatedAt: new Date().toISOString(),
      note: '云桥台目录提示：请在 CloudCLI 项目侧栏打开同一工作目录；附加目录 extraDirs 供单会话 --add-dir 跨目录读写；聊天记录仍由 chatsDir 管理。'
        + (extra.length ? ` 当前附加目录 ${extra.length} 个。` : ''),
    }, null, 2));
  } catch { /* ignore */ }
}

function readWorkdirHint() {
  try {
    if (!fs.existsSync(WORKDIR_HINT)) return null;
    return JSON.parse(fs.readFileSync(WORKDIR_HINT, 'utf8'));
  } catch {
    return null;
  }
}

async function startLocal() {
  ensureCleanupHooks();
  const probe = localBinCandidates();
  if (!probe.installed) {
    lastStartError = '本机尚未安装 CloudCLI 运行时（work/cloudcli-runtime）。将改走远端隧道。';
    return { ok: false, error: lastStartError, needInstall: true, preferTunnel: true };
  }
  const alreadyUp = await probeLocal(800);
  if (alreadyUp.up) {
    lastMode = lastMode || 'local';
    return { ok: true, already: true, url: CLOUDCLI_URL, mode: lastMode };
  }
  // Prevent port/tunnel process leaks: clear prior managed child before respawn
  killChild(localChild);
  localChild = null;
  try {
    const node = process.execPath;
    const args = [probe.cliJs, 'start', '--port', '3001'];
    const logPath = path.join(RUNTIME_DIR, 'cloudcli-run.log');
    try { fs.mkdirSync(RUNTIME_DIR, { recursive: true }); } catch { /* ignore */ }
    try { fs.writeFileSync(logPath, ''); } catch { /* ignore */ }
    const out = fs.openSync(logPath, 'a');
    localChild = spawn(node, args, {
      windowsHide: true,
      cwd: probe.pkgBin,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '3001',
        SERVER_PORT: '3001',
        CLOUDCLI_HOST: '127.0.0.1',
        CLOUDCLI_PORT: '3001',
      },
      detached: true,
      stdio: ['ignore', out, out],
    });
    localChild.unref();
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 400));
      const p = await probeLocal(600);
      if (p.up) {
        lastStartError = '';
        lastMode = 'local';
        return { ok: true, started: true, pid: localChild.pid, url: CLOUDCLI_URL, log: logPath, mode: 'local' };
      }
    }
    const logText = readTail(logPath);
    lastStartError = summarizeStartFailure(logText);
    const preferTunnel = /better-sqlite3|VS C\+\+|原生模块|node-gyp|MSB\d+/i.test(lastStartError);
    return { ok: false, error: lastStartError, log: logPath, preferTunnel };
  } catch (e) {
    lastStartError = e && e.message ? e.message : String(e);
    localChild = null;
    return { ok: false, error: lastStartError, preferTunnel: true };
  }
}

async function startTunnel({ connection, sshExec, remoteStartCmd, remoteAlready }) {
  ensureCleanupHooks();
  const hintsConn = connection || {};
  const user = hintsConn.user || 'dev';
  const host = hintsConn.host;
  const port = Number(hintsConn.port) || 22;
  if (!host || String(host).toLowerCase() === 'local') {
    return { ok: false, error: '没有可用的 SSH 连接信息，请先完成云桥台配置。' };
  }

  let remoteNote = '';
  let remoteOk = null;
  let targetRemotePort = boundRemotePort || DEFAULT_REMOTE_CLOUDCLI_PORT;
  let cloudOnboarding = remoteAlready && remoteAlready.cloudOnboarding ? remoteAlready.cloudOnboarding : null;
  let remoteMeta = remoteAlready && remoteAlready.remoteMeta ? remoteAlready.remoteMeta : lastRemoteMeta;
  try {
    const out = remoteAlready || (typeof remoteStartCmd === 'function' ? await remoteStartCmd() : null);
    if (out) {
      remoteOk = typeof out.ok === 'boolean' ? out.ok : null;
      remoteNote = out.detail || out.output
        ? String(out.detail || out.output).slice(0, 1800)
        : 'remote start requested';
      if (out.cloudOnboarding) cloudOnboarding = out.cloudOnboarding;
      if (Number(out.remotePort) > 0) targetRemotePort = Number(out.remotePort);
      if (out.remoteMeta) {
        remoteMeta = out.remoteMeta;
        lastRemoteMeta = out.remoteMeta;
      }
      if (out.ok === false && out.fatal) {
        lastStartError = remoteNote || '远端 CloudCLI 启动失败';
        return {
          ok: false,
          error: lastStartError,
          remoteNote,
          cloudOnboarding,
          remoteMeta,
          mode: 'vps-tunnel',
        };
      }
    }
  } catch (e) {
    remoteOk = false;
    remoteNote = e && e.message ? e.message : String(e);
  }

  // Reuse a live managed tunnel + quota proxy only if forwarding to the same remote port.
  if (isTunnelChildAlive() && boundTunnelPort && boundRemotePort === targetRemotePort && quotaProxyHandle) {
    const live = await probeUrl(tunnelUrl(boundTunnelPort), 800);
    if (live.up) {
      lastMode = 'vps-tunnel';
      lastStartError = '';
      return {
        ok: true,
        already: true,
        tunneled: true,
        pid: tunnelChild.pid,
        url: live.url,
        localPort: boundTunnelPort,
        remotePort: targetRemotePort,
        rawTunnelPort,
        quotaProxy: true,
        remoteNote,
        remoteOk,
        cloudOnboarding,
        remoteMeta,
        mode: 'vps-tunnel',
        modeLabel: modeLabelOf('vps-tunnel'),
      };
    }
  }

  // Only replace our own ssh child / quota proxy. An unknown listener on 3001 keeps its port;
  // we bind the next free loopback port instead.
  stopQuotaProxy();
  killChild(tunnelChild);
  tunnelChild = null;
  rawTunnelPort = null;
  await killLocalForwardTunnelSshAsync(targetRemotePort);

  let env = { ...process.env };
  try {
    if (sshExec && typeof sshExec.nativeEnv === 'function') {
      const extra = await sshExec.nativeEnv({
        host,
        user,
        port,
        authMethod: hintsConn.authMethod || 'password',
        identityFile: hintsConn.identityFile,
        configAlias: hintsConn.configAlias,
      });
      env = { ...env, ...extra };
    }
  } catch (e) {
    return {
      ok: false,
      error: '无法准备 SSH 凭据：' + (e && e.message ? e.message : String(e)),
      remoteNote,
      cloudOnboarding,
      remoteMeta,
      mode: 'vps-tunnel',
    };
  }

  const logPath = path.join(RUNTIME_DIR, 'cloudcli-tunnel.log');
  try { fs.mkdirSync(RUNTIME_DIR, { recursive: true }); } catch { /* ignore */ }

  /**
   * VPS tunnel: publicPort (prefer 3001) → quota proxy → rawTunnelPort ← ssh -L → remote CloudCLI.
   * External status().url / boundTunnelPort stay on publicPort.
   */
  const bindOnce = async (preferPublicPort) => {
    const publicPort = await findFreeLoopbackPort(preferPublicPort);
    const rawPort = await findFreeLoopbackPort(0);
    const forward = `127.0.0.1:${rawPort}:127.0.0.1:${targetRemotePort}`;
    const args = [
      '-N',
      '-L', forward,
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'TCPKeepAlive=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=4',
      '-p', String(port),
      `${user}@${host}`,
    ];
    try {
      fs.appendFileSync(
        logPath,
        `\n---- tunnel ${new Date().toISOString()} ${user}@${host}:${port} ${forward} (public ${publicPort} via quota-proxy) ----\n`
      );
    } catch { /* ignore */ }
    const outFd = fs.openSync(logPath, 'a');
    tunnelChild = spawn('ssh', args, {
      env,
      detached: true,
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
    });
    try { fs.closeSync(outFd); } catch { /* child keeps its own copy */ }
    tunnelChild.unref();

    const rawUrl = tunnelUrl(rawPort);
    let rawUp = false;
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      const p = await probeUrl(rawUrl, 700);
      if (p.up) { rawUp = true; break; }
      if (tunnelChild && tunnelChild.exitCode != null) break;
    }
    if (!rawUp) {
      killChild(tunnelChild);
      tunnelChild = null;
      return { ok: false, localPort: publicPort, url: tunnelUrl(publicPort), log: logPath };
    }

    try {
      await startQuotaProxy(publicPort, rawPort);
    } catch (e) {
      killChild(tunnelChild);
      tunnelChild = null;
      stopQuotaProxy();
      return {
        ok: false,
        localPort: publicPort,
        url: tunnelUrl(publicPort),
        log: logPath,
        error: e && e.message ? e.message : String(e),
      };
    }

    const url = tunnelUrl(publicPort);
    const live = await probeUrl(url, 900);
    if (!live.up) {
      stopQuotaProxy();
      killChild(tunnelChild);
      tunnelChild = null;
      return { ok: false, localPort: publicPort, url, log: logPath };
    }

    boundTunnelPort = publicPort;
    rawTunnelPort = rawPort;
    boundRemotePort = targetRemotePort;
    lastMode = 'vps-tunnel';
    lastStartError = '';
    return {
      ok: true,
      tunneled: true,
      pid: tunnelChild.pid,
      url,
      localPort: publicPort,
      remotePort: targetRemotePort,
      rawTunnelPort: rawPort,
      quotaProxy: true,
      remoteNote,
      remoteOk,
      cloudOnboarding,
      remoteMeta,
      log: logPath,
      mode: 'vps-tunnel',
      modeLabel: modeLabelOf('vps-tunnel'),
    };
  };

  let bound = await bindOnce(CLOUDCLI_PORT);
  if (!bound.ok) {
    const tail = readTail(logPath, 1200);
    if (/already in use|EADDRINUSE|Address already in use/i.test(tail) || /额度代理未能监听/i.test(bound.error || '')) {
      stopQuotaProxy();
      killChild(tunnelChild);
      tunnelChild = null;
      bound = await bindOnce(0);
    }
  }
  if (bound.ok) return bound;

  const logTail = readTail(logPath, 1500);
  const remoteHint = remoteOk === false
    ? ` 远端启动未成功：${remoteNote || '未知错误'}。`
    : ' 请确认远端已安装 @cloudcli-ai/cloudcli 并执行 takt-cloudcli-start。';
  lastStartError = `SSH 隧道已尝试拉起但本机 ${bound.url || '回环端口'} 仍无响应。` + remoteHint;
  stopQuotaProxy();
  boundTunnelPort = null;
  rawTunnelPort = null;
  return {
    ok: false,
    error: lastStartError,
    remoteNote,
    remoteOk,
    cloudOnboarding,
    remoteMeta,
    log: logPath,
    logTail,
    localPort: bound.localPort || null,
    remotePort: targetRemotePort,
    mode: 'vps-tunnel',
  };
}

/**
 * Make CloudCLI reachable.
 * - VPS (connection.host): SSH -L to remote isolated user port (default 127.0.0.1:3101) on a free local loopback port.
 *   Never starts work/cloudcli-runtime and never kills an unknown process on 3001.
 * - Local: reuse/start local CloudCLI only when no remote host is configured.
 * Does not open a browser; caller decides.
 */
async function ensureReady(ctx = {}) {
  const steps = [];
  const workHint = (ctx.workDir || ctx.chatsDir || (ctx.extraDirs && ctx.extraDirs.length))
    ? {
      workDir: ctx.workDir || null,
      chatsDir: ctx.chatsDir || null,
      remoteWorkDir: ctx.remoteWorkDir || null,
      extraDirs: Array.isArray(ctx.extraDirs) ? ctx.extraDirs : undefined,
      addDirShell: ctx.addDirShell || undefined,
      remoteExtraMap: ctx.remoteExtraMap || undefined,
    }
    : null;
  if (workHint) writeWorkdirHint(workHint);

  const conn = ctx.connection || {};
  const vpsMode = wantsVpsConnection(conn, ctx.route);

  // —— VPS path: managed tunnel only. Never start local work/cloudcli-runtime. ——
  if (vpsMode) {
    steps.push('vps_mode');
    let remoteResult = null;
    if (typeof ctx.remoteStartCmd === 'function') {
      steps.push('remote_env_onboarding');
      try {
        remoteResult = await ctx.remoteStartCmd();
      } catch (e) {
        remoteResult = {
          ok: false,
          fatal: false,
          detail: e && e.message ? e.message : String(e),
        };
      }
      if (remoteResult && remoteResult.remoteMeta) lastRemoteMeta = remoteResult.remoteMeta;
      if (remoteResult && remoteResult.ok === false && remoteResult.fatal) {
        return {
          ok: false,
          error: remoteResult.detail || '远端 CloudCLI 启动失败',
          steps,
          cloudOnboarding: remoteResult.cloudOnboarding || null,
          remoteMeta: remoteResult.remoteMeta || lastRemoteMeta,
          remoteNote: remoteResult.detail || null,
          preferTunnel: true,
          fallbackDockterm: true,
          mode: 'vps-tunnel',
          modeLabel: modeLabelOf('vps-tunnel'),
        };
      }
    }

    const desiredRemotePort = Number(remoteResult && remoteResult.remotePort) || boundRemotePort || DEFAULT_REMOTE_CLOUDCLI_PORT;
    if (isTunnelChildAlive() && boundTunnelPort && boundRemotePort === desiredRemotePort && quotaProxyHandle) {
      const live = await probeUrl(tunnelUrl(boundTunnelPort), 900);
      if (live.up) {
        steps.push('vps_tunnel_already');
        lastMode = 'vps-tunnel';
        const auth = await probeAuth(live.url);
        return {
          ok: true,
          url: live.url,
          localPort: boundTunnelPort,
          remotePort: boundRemotePort,
          rawTunnelPort,
          quotaProxy: true,
          mode: 'vps-tunnel',
          modeLabel: modeLabelOf('vps-tunnel'),
          already: true,
          steps,
          workdirHint: readWorkdirHint(),
          cloudOnboarding: (remoteResult && remoteResult.cloudOnboarding) || (lastRemoteMeta && lastRemoteMeta.onboarding) || null,
          remoteMeta: (remoteResult && remoteResult.remoteMeta) || lastRemoteMeta,
          remoteNote: (remoteResult && (remoteResult.detail || remoteResult.output)) || undefined,
          ...auth,
        };
      }
    }

    steps.push('try_vps_tunnel');
    const tun = await startTunnel({
      connection: conn,
      sshExec: ctx.sshExec,
      remoteAlready: remoteResult,
    });
    if (tun.ok) {
      steps.push('vps_tunnel_ok');
      const auth = await probeAuth(tun.url);
      return {
        ok: true,
        url: tun.url,
        mode: 'vps-tunnel',
        modeLabel: modeLabelOf('vps-tunnel'),
        steps,
        workdirHint: readWorkdirHint(),
        ...tun,
        ...auth,
      };
    }
    return {
      ok: false,
      error: tun.error || '无法建立 VPS CloudCLI SSH 隧道',
      steps,
      remoteNote: tun.remoteNote,
      cloudOnboarding: tun.cloudOnboarding || (remoteResult && remoteResult.cloudOnboarding) || null,
      remoteMeta: tun.remoteMeta || (remoteResult && remoteResult.remoteMeta) || lastRemoteMeta,
      preferTunnel: true,
      fallbackDockterm: true,
      mode: 'vps-tunnel',
      modeLabel: modeLabelOf('vps-tunnel'),
      ...tun,
    };
  }

  // —— Local path ——
  let probe = await probeLocal(900);
  if (probe.up) {
    steps.push('already_up');
    lastMode = lastMode || 'local';
    const auth = await probeAuth();
    const mode = normalizeMode(lastMode) || 'local';
    return {
      ok: true,
      url: CLOUDCLI_URL,
      mode,
      modeLabel: modeLabelOf(mode),
      already: true,
      steps,
      workdirHint: readWorkdirHint(),
      ...auth,
    };
  }

  steps.push('try_local');
  const local = await startLocal();
  if (local.ok) {
    steps.push(local.already ? 'local_already' : 'local_started');
    const auth = await probeAuth();
    return {
      ok: true,
      url: CLOUDCLI_URL,
      mode: 'local',
      modeLabel: modeLabelOf('local'),
      steps,
      workdirHint: readWorkdirHint(),
      ...local,
      ...auth,
    };
  }

  steps.push('local_failed');
  const preferTunnel = local.preferTunnel || local.needInstall || true;
  if (!preferTunnel) {
    return {
      ok: false,
      error: local.error || lastStartError || 'CloudCLI 未就绪',
      steps,
      preferTunnel: false,
      fallbackDockterm: true,
      fallbackUrl: null,
    };
  }

  if (!wantsVpsConnection(conn, ctx.route)) {
    return {
      ok: false,
      error: (local.error || lastStartError || '本机 CloudCLI 不可用') +
        '；且没有 SSH 连接信息，无法一键隧道。请先完成云桥台配置，或手动启动远端 CloudCLI。',
      steps,
      preferTunnel: true,
      localError: local.error,
      fallbackDockterm: true,
    };
  }

  steps.push('try_tunnel');
  const tun = await startTunnel({
    connection: conn,
    sshExec: ctx.sshExec,
    remoteStartCmd: ctx.remoteStartCmd,
  });
  if (tun.ok) {
    steps.push('tunnel_ok');
    const auth = await probeAuth();
    try {
      require('./claude-models-filter')
        .getSupportedModelsCached({ vpsWizard: require('./vps-wizard') })
        .catch(() => {});
    } catch { /* ignore prewarm */ }
    return {
      ok: true,
      url: CLOUDCLI_URL,
      mode: 'vps-tunnel',
      modeLabel: modeLabelOf('vps-tunnel'),
      steps,
      localError: local.error || null,
      workdirHint: readWorkdirHint(),
      ...tun,
      ...auth,
    };
  }

  return {
    ok: false,
    error: tun.error || '无法通过本机或隧道拉起 CloudCLI',
    steps,
    localError: local.error || null,
    remoteNote: tun.remoteNote,
    preferTunnel: true,
    fallbackDockterm: true,
    ...tun,
  };
}

async function status(hints = {}) {
  const port3001 = await probeLocal();
  const bins = localBinCandidates();
  const conn = hints.connection || {};
  const vpsConfigured = wantsVpsConnection(conn, hints.route);
  const tunnelAlive = isTunnelChildAlive();
  const tunnelBase = tunnelAlive && boundTunnelPort ? tunnelUrl(boundTunnelPort) : null;
  const tunnelProbe = tunnelBase ? await probeUrl(tunnelBase, 1200) : null;
  let mode = normalizeMode(lastMode);
  let staleLocalOnVps = false;
  let url = tunnelBase || CLOUDCLI_URL;
  let up = false;
  if (tunnelProbe && tunnelProbe.up) {
    mode = 'vps-tunnel';
    lastMode = 'vps-tunnel';
    url = tunnelProbe.url;
    up = true;
  } else if (port3001.up) {
    if (vpsConfigured && !tunnelAlive) {
      staleLocalOnVps = true;
      mode = 'local';
      url = CLOUDCLI_URL;
      up = false;
    } else {
      if (!mode) mode = 'local';
      url = CLOUDCLI_URL;
      up = true;
    }
  } else if (tunnelAlive) {
    mode = 'vps-tunnel';
    url = tunnelBase || CLOUDCLI_URL;
    up = false;
  }
  let auth = null;
  if (up) {
    try { auth = await probeAuth(url); } catch { auth = null; }
  }
  const modeLabel = staleLocalOnVps
    ? '本机（占用 3001，非当前 VPS 隧道）'
    : modeLabelOf(mode);
  return {
    ok: true,
    url,
    up,
    localPort: boundTunnelPort,
    remotePort: vpsConfigured ? (boundRemotePort || DEFAULT_REMOTE_CLOUDCLI_PORT) : null,
    remoteMeta: lastRemoteMeta,
    cloudOnboarding: (lastRemoteMeta && lastRemoteMeta.onboarding) || null,
    cloudProjectsSync: (lastRemoteMeta && lastRemoteMeta.projectsSync) || null,
    port3001Busy: Boolean(port3001.up),
    mode,
    modeLabel,
    vpsConfigured,
    tunnelActive: tunnelAlive,
    staleLocalOnVps,
    localInstalled: bins.installed,
    localPid: localChild && !localChild.killed ? localChild.pid : null,
    tunnelPid: tunnelAlive ? tunnelChild.pid : null,
    lastStartError: lastStartError || null,
    needsSetup: auth ? auth.needsSetup : null,
    isAuthenticated: auth ? auth.isAuthenticated : null,
    authNeeded: auth ? auth.authNeeded : null,
    authGuide: auth ? auth.guide : null,
    workdirHint: readWorkdirHint(),
    license: 'AGPL-3.0',
    note: vpsConfigured
      ? '已配置 VPS：一键就绪走远端 CloudCLI + SSH 隧道（mode=vps-tunnel）。本机 3001 空闲时用 3001，被占则改绑其它空闲回环端口，不启动 work/cloudcli-runtime，也不结束未知进程。'
      : 'CloudCLI 为第三方 AGPL；云桥台只做独立进程/隧道接入，不内嵌其源码。工作台主交互以 CloudCLI UI 为准。',
    hints: {
      install: `cd "${RUNTIME_DIR}" && npm install @cloudcli-ai/cloudcli`,
      run: '由 /api/cloudcli/ensure 一键就绪（本机或 VPS 隧道）',
      tunnel: hints.cloudcliForward || null,
      remoteStart: hints.cloudcliStartRemote || null,
      open: url,
      repo: 'https://github.com/siteboon/claudecodeui',
      upstreamPath: 'D:\\Project\\VPS\\_upstream_claudecodeui',
      connectionHost: vpsConfigured ? conn.host : null,
    },
  };
}

module.exports = {
  CLOUDCLI_URL,
  RUNTIME_DIR,
  probeLocal,
  probeAuth,
  startLocal,
  startTunnel,
  ensureMcpReverseTunnel,
  mcpTunnelStatus,
  stopMcpReverseTunnel,
  stopMcpReverseTunnelAsync,
  startMcpReconnectWatchdog,
  stopMcpReconnectWatchdog,
  armSchemeAMcpTunnelReconnect,
  scheduleMcpFastReconnect,
  ensureSshReverseBridge,
  sshBridgeStatus,
  stopSshReverseBridge,
  stopManagedProcesses,
  ensureReady,
  status,
  localBinCandidates,
  writeWorkdirHint,
  readWorkdirHint,
  freeLocalPort3001ForVpsTunnel,
  wantsVpsConnection,
  modeLabelOf,
  findFreeLoopbackPort,
  tunnelUrl,
  setRemoteAccessBind,
  getProxyBindInfo,
  resolveBindHostFromPrefs,
};
