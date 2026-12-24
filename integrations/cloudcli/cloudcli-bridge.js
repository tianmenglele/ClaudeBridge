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
const claudeUsage = require('../../server/claude-usage');
const vpsSafeBrowser = require('../../server/vps-safe-browser');

const CLOUDCLI_URL = 'http://127.0.0.1:3001/';
const CLOUDCLI_PORT = 3001;
const DEFAULT_REMOTE_CLOUDCLI_PORT = 3101;
const RUNTIME_DIR = path.join(__dirname, '..', '..', 'work', 'cloudcli-runtime');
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
/** @type {Map<string, { child: import('child_process').ChildProcess, port: number, logPath: string }>} */
const chatsTunnelByNode = new Map();
let cloudcliTunnelWanted = false;
let cloudcliWatchdogTimer = null;
let cloudcliWatchdogBusy = false;
let cloudcliWatchdogOpts = null;
let cloudcliWatchdogBackoffMs = 4000;
const WATCHDOG_PROBE_TIMEOUT_MS = 4000;
const WATCHDOG_FAIL_THRESHOLD = 3;
const WATCHDOG_POLL_OK_MS = 12000;
const WATCHDOG_RETRY_FAIL_MS = 3000;
const MCP_FORWARD_RETRY_MS = 3000;
const CHATS_SAFETY_MS = 45000;
let cloudcliWatchdogConsecutiveFails = 0;
let cloudcliTunnelReconnectCount = 0;
let cloudcliLastReconnectAt = null;
let cloudcliTunnelReconnecting = false;
let cloudcliLastProbeMs = null;
let cloudcliLastProbeAt = null;
let cloudcliLastProbeOk = null;
let watchdogProbeOverride = null;
let ensureReadyOverride = null;
let mcpForwardFailedSticky = false;
let chatsSafetyTimer = null;
const MCP_LOCAL_PROBE_MS = 15000;
const MCP_REMOTE_PROBE_MS = 30000;
const MCP_REMOTE_FAIL_THRESHOLD = 2;
let mcpEnsureReadyInFlight = null;
let mcpLocalHealthOk = null;
let mcpLocalHealthMs = null;
let mcpRemoteProbeOk = null;
let mcpRemoteProbeMs = null;
let mcpLastProbeAt = null;
let mcpRemoteConsecutiveFails = 0;
let mcpReconnectCount = 0;
let mcpHealthProbeTimer = null;
let mcpHealthInitTimer = null;
let mcpHealthProbeBusy = false;
let mcpLastRemoteProbeAt = 0;
let remoteFreePortOverride = null;
let mcpLocalProbeOverride = null;
let mcpRemoteProbeOverride = null;
let mcpSpawnReverseOverride = null;
/** @type {Promise<any>|null} Single-flight lock for ensureReady */
let ensureInflightPromise = null;
/** @type {object|null} Last structured ensure failure (redacted) for status()/index.html */
let lastEnsureDiag = null;

function setLastEnsureDiag(diag) {
  if (!diag) {
    lastEnsureDiag = null;
    return null;
  }
  lastEnsureDiag = {
    errorCode: diag.errorCode || null,
    reason: diag.reason || diag.error || null,
    fixSteps: Array.isArray(diag.fixSteps) ? diag.fixSteps.slice(0, 8) : [],
    evidence: redactEnsureEvidence(diag.evidence || diag.logTail || diag.remoteNote || diag.error || ''),
    at: diag.at || new Date().toISOString(),
    source: diag.source || null,
  };
  return lastEnsureDiag;
}

function clearLastEnsureDiag() {
  lastEnsureDiag = null;
}

function getLastEnsureDiag() {
  return lastEnsureDiag;
}

function getClaudeUsageForProxy(opts) {
  const vpsWizard = require('../../server/vps-wizard');
  const claudeChatsMount = require('../../server/claude-chats-mount');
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
    const uiPrefs = require('../../server/ui-prefs');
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

/** Await proxy close so OS releases :3001 before findFreeLoopbackPort(3001). */
async function stopQuotaProxyAsync() {
  const h = quotaProxyHandle;
  quotaProxyHandle = null;
  if (!h) return;
  try {
    if (typeof h.close === 'function') {
      await h.close();
      return;
    }
    if (h.server) {
      await new Promise((resolve) => {
        try {
          if (typeof h.server.closeIdleConnections === 'function') h.server.closeIdleConnections();
          if (typeof h.server.closeAllConnections === 'function') h.server.closeAllConnections();
        } catch { /* ignore */ }
        try {
          h.server.close(() => resolve());
        } catch {
          resolve();
        }
        setTimeout(resolve, 1500).unref?.();
      });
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
  await stopQuotaProxyAsync();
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
      const st = vpsSafeBrowser.getStatus({ vpsWizard: require('../../server/vps-wizard') });
      const cached = claudeUsage.peekCachedUsage();
      return {
        ...st,
        resetCard: claudeUsage.normalizeResetCard(cached && cached.resetCard),
      };
    },
    openResetBrowser: (o) => vpsSafeBrowser.openResetUsageBrowser({
      dryRun: !!(o && o.dryRun === true),
      action: (o && o.action) || 'inspect',
      vpsWizard: require('../../server/vps-wizard'),
    }),
    checkResetCards: (o) => vpsSafeBrowser.checkResetCards({
      mode: (o && o.mode) || 'api',
      force: !(o && o.force === false),
      vpsWizard: require('../../server/vps-wizard'),
      getChatsRoot: () => require('../../server/claude-chats-mount').getChatsRoot(),
    }),
    getLocale: () => {
      try {
        const uiPrefs = require('../../server/ui-prefs');
        const prefs = uiPrefs.load();
        return uiPrefs.normalizeLocale(prefs && prefs.locale);
      } catch {
        return 'zh-CN';
      }
    },
    getBridgeToken: () => {
      try {
        const vpd = require('../../server/vps-public-direct');
        return vpd.getActiveBridgeToken();
      } catch {
        return null;
      }
    },
    getRemoteAccessEnabled: () => {
      try {
        const uiPrefs = require('../../server/ui-prefs');
        const ra = uiPrefs.normalizeCloudcliRemoteAccess((uiPrefs.load() || {}).cloudcliRemoteAccess || {});
        return !!ra.enabled;
      } catch {
        return false;
      }
    },
    filterClaudeModels: async (payload) => {
      const filterMod = require('../../server/claude-models-filter');
      const claudeUsage = require('../../server/claude-usage');
      const uiPrefs = require('../../server/ui-prefs');
      const supported = await filterMod.getSupportedModelsCached({ vpsWizard: require('../../server/vps-wizard') });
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
      const filterMod = require('../../server/claude-models-filter');
      const claudeUsage = require('../../server/claude-usage');
      const uiPrefs = require('../../server/ui-prefs');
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
    getBridgeHealth,
    setModelsPrefs: (showLegacy) => {
      const filterMod = require('../../server/claude-models-filter');
      const claudeUsage = require('../../server/claude-usage');
      const uiPrefs = require('../../server/ui-prefs');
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

function healthUrl(port) {
  return `http://127.0.0.1:${Number(port) || CLOUDCLI_PORT}/health`;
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
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    }
  } catch { /* ignore */ }
}

function isSchemeAActive() {
  try {
    const uiPrefs = require('../../server/ui-prefs');
    const p = uiPrefs.load();
    const lt = uiPrefs.normalizeLocalTools(p && p.localTools);
    return ((lt && lt.activeScheme) || 'A') === 'A';
  } catch {
    return true;
  }
}

function resetMcpHealthState({ resetCount = false } = {}) {
  if (mcpHealthProbeTimer) {
    try { clearInterval(mcpHealthProbeTimer); } catch { /* ignore */ }
    mcpHealthProbeTimer = null;
  }
  if (mcpHealthInitTimer) {
    try { clearTimeout(mcpHealthInitTimer); } catch { /* ignore */ }
    mcpHealthInitTimer = null;
  }
  mcpHealthProbeBusy = false;
  mcpLocalHealthOk = null;
  mcpLocalHealthMs = null;
  mcpRemoteProbeOk = null;
  mcpRemoteProbeMs = null;
  mcpLastProbeAt = null;
  mcpRemoteConsecutiveFails = 0;
  mcpLastRemoteProbeAt = 0;
  mcpEnsureReadyInFlight = null;
  if (resetCount) mcpReconnectCount = 0;
}

/**
 * 清理 VPS 上占用指定回环端口的僵死 sshd 监听进程（网络闪断后服务端最长会卡 90 秒才会超时释放）。
 */
async function freeRemoteStalePort(conn, port, opts = {}) {
  const rp = Number(port);
  if (!Number.isInteger(rp) || rp <= 0) return { ok: false, skipped: true };
  const custom = (opts && typeof opts.freeRemotePort === 'function')
    ? opts.freeRemotePort
    : remoteFreePortOverride;
  if (typeof custom === 'function') {
    try {
      return await custom(conn, rp, opts);
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }
  const c = conn || {};
  if (!c.host || !wantsVpsConnection(c, opts && opts.route)) {
    return { ok: false, skipped: true };
  }
  try {
    const vpsWizard = require('../../server/vps-wizard');
    if (typeof vpsWizard.runRemoteScript !== 'function') return { ok: false, skipped: true };
    const cmd = `ss -tlnp "sport = :${rp}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u | xargs -r kill 2>/dev/null || true`;
    await vpsWizard.runRemoteScript(cmd, { timeoutMs: 8000 });
    return { ok: true, port: rp };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

async function defaultProbeLocalMcp(port) {
  const p = Number(port) || 18765;
  const t0 = Date.now();
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${p}/health`, { timeout: 1500 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const ms = Date.now() - t0;
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
        const ok = res.statusCode >= 200 && res.statusCode < 300 && !!(json && json.ok);
        resolve({ ok, ms, error: ok ? null : `HTTP ${res.statusCode}` });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, ms: Date.now() - t0, error: 'timeout' });
    });
    req.on('error', (e) => {
      resolve({ ok: false, ms: Date.now() - t0, error: e && e.message ? e.message : String(e) });
    });
  });
}

async function defaultProbeRemoteMcp(conn, port) {
  const c = conn || {};
  const p = Number(port) || 18765;
  if (!c.host || !wantsVpsConnection(c)) return { ok: false, ms: null, error: 'no-vps' };
  const t0 = Date.now();
  try {
    const vpsWizard = require('../../server/vps-wizard');
    if (typeof vpsWizard.runRemoteScript !== 'function') {
      return { ok: false, ms: null, error: 'no-runner' };
    }
    const py = `import json,urllib.request; d=json.loads(urllib.request.urlopen('http://127.0.0.1:${p}/health',timeout=3).read().decode()); print('TAKT_MCP_HEALTH_OK' if d.get('ok') else 'TAKT_MCP_HEALTH_BAD')`;
    const r = await vpsWizard.runRemoteScript(`python3 -c "${py}"`, { timeoutMs: 8000 });
    const ms = Date.now() - t0;
    const out = String((r && (r.output || r.stdout)) || '');
    const ok = /TAKT_MCP_HEALTH_OK/.test(out);
    return { ok, ms, error: ok ? null : (out.trim().slice(-160) || (r && r.error) || 'remote probe failed') };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e && e.message ? e.message : String(e) };
  }
}

async function runMcpHealthProbeTick(opts = {}) {
  if (mcpHealthProbeBusy) return { ok: false, skipped: 'busy' };
  if (mcpReconnectStopped || !mcpTunnelWanted || !isSchemeAActive()) {
    return { ok: false, skipped: 'inactive' };
  }
  mcpHealthProbeBusy = true;
  try {
    const port = Number((mcpReconnectOpts && mcpReconnectOpts.mcpPort) || mcpTunnelPort || 18765);
    const conn = (mcpReconnectOpts && mcpReconnectOpts.connection) || {};
    const localFn = typeof mcpLocalProbeOverride === 'function' ? mcpLocalProbeOverride : defaultProbeLocalMcp;
    let localRes = { ok: false, ms: null, error: 'probe-error' };
    try { localRes = await localFn(port); } catch (e) { localRes = { ok: false, ms: null, error: e && e.message ? e.message : String(e) }; }
    mcpLocalHealthOk = !!(localRes && localRes.ok);
    mcpLocalHealthMs = localRes && typeof localRes.ms === 'number' ? localRes.ms : null;
    mcpLastProbeAt = new Date().toISOString();

    if (!isMcpTunnelAlive()) {
      mcpRemoteProbeOk = false;
      scheduleMcpFastReconnect('health-dead');
      return { ok: true, tunnelAlive: false, localHealthy: mcpLocalHealthOk, remoteHealthy: false };
    }

    const now = Date.now();
    const dueRemote = !!opts.forceRemote
      || mcpRemoteProbeOk !== true
      || (now - mcpLastRemoteProbeAt) >= MCP_REMOTE_PROBE_MS;
    if (mcpLocalHealthOk && dueRemote && conn && wantsVpsConnection(conn, mcpReconnectOpts && mcpReconnectOpts.route)) {
      const remoteFn = typeof mcpRemoteProbeOverride === 'function' ? mcpRemoteProbeOverride : defaultProbeRemoteMcp;
      mcpLastRemoteProbeAt = now;
      let remRes = { ok: false, ms: null, error: 'remote-probe-error' };
      try { remRes = await remoteFn(conn, port); } catch (e) { remRes = { ok: false, ms: null, error: e && e.message ? e.message : String(e) }; }
      mcpRemoteProbeMs = remRes && typeof remRes.ms === 'number' ? remRes.ms : null;
      if (remRes && remRes.ok) {
        mcpRemoteProbeOk = true;
        mcpRemoteConsecutiveFails = 0;
        mcpTunnelError = '';
      } else {
        mcpRemoteConsecutiveFails += 1;
        if (mcpRemoteConsecutiveFails >= MCP_REMOTE_FAIL_THRESHOLD) {
          mcpRemoteProbeOk = false;
          mcpTunnelError = '远端 18765 回环探活失败（疑似半开隧道，正在自愈）';
          await freeRemoteStalePort(conn, port, mcpReconnectOpts || {});
          const healed = await ensureMcpReverseTunnel({
            ...(mcpReconnectOpts || {}),
            connection: conn,
            mcpPort: port,
            forceRestart: true,
            enableReconnect: true,
          });
          if (healed && healed.ok) {
            mcpReconnectCount += 1;
            mcpRemoteConsecutiveFails = 0;
            mcpRemoteProbeOk = true;
            mcpTunnelError = '';
          }
        }
      }
    }
    return {
      ok: true,
      tunnelAlive: isMcpTunnelAlive(),
      localHealthy: mcpLocalHealthOk,
      remoteHealthy: mcpRemoteProbeOk,
      reconnectCount: mcpReconnectCount,
    };
  } finally {
    mcpHealthProbeBusy = false;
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
  resetMcpHealthState();
  mcpReconnectOpts = null;
  mcpReconnectBackoffMs = 1500;
  mcpForwardFailedSticky = false;
}

/**
 * Unexpected ssh -R 18765 exit → debounce reconnect.
 * Normal path stays 1.5s–15s. remote port forwarding failed floors at 5s and caps at 20s.
 * Cancelled by stopMcpReconnectWatchdog / scheme switch / stopManagedProcesses.
 */
function bumpMcpBackoff(current, forwardFailed) {
  const floor = forwardFailed ? 5000 : 1500;
  const cap = forwardFailed ? 20000 : 15000;
  const base = Number(current) || floor;
  const next = Math.max(floor, base * 2);
  return Math.min(cap, next);
}

function scheduleMcpFastReconnect(reason) {
  if (mcpReconnectStopped || !mcpTunnelWanted) return;
  if (!mcpReconnectOpts || !mcpReconnectOpts.connection) return;
  if (mcpReconnectDebounceTimer) return; // single in-flight debounce
  const floor = mcpForwardFailedSticky ? 5000 : 1500;
  const cap = mcpForwardFailedSticky ? 20000 : 15000;
  const delay = Math.min(cap, Math.max(floor, mcpReconnectBackoffMs || floor));
  mcpReconnectDebounceTimer = setTimeout(async () => {
    mcpReconnectDebounceTimer = null;
    if (mcpReconnectStopped || !mcpTunnelWanted) return;
    if (!isSchemeAActive()) return;
    if (isMcpTunnelAlive()) {
      mcpReconnectBackoffMs = 1500;
      mcpForwardFailedSticky = false;
      return;
    }
    try {
      if (mcpForwardFailedSticky) {
        await freeRemoteStalePort(
          mcpReconnectOpts.connection,
          mcpReconnectOpts.mcpPort || mcpTunnelPort || 18765,
          mcpReconnectOpts
        );
      }
      const res = await ensureMcpReverseTunnel({
        ...mcpReconnectOpts,
        forceRestart: true,
        enableReconnect: true,
      });
      if (res && res.ok) {
        mcpReconnectBackoffMs = 1500;
        mcpForwardFailedSticky = false;
        mcpReconnectCount += 1;
        mcpRemoteConsecutiveFails = 0;
      } else {
        if (res && res.forwardFailed) mcpForwardFailedSticky = true;
        mcpReconnectBackoffMs = bumpMcpBackoff(mcpReconnectBackoffMs, !!(mcpForwardFailedSticky || (res && res.forwardFailed)));
        scheduleMcpFastReconnect('retry-fail');
      }
    } catch {
      mcpReconnectBackoffMs = bumpMcpBackoff(mcpReconnectBackoffMs, !!mcpForwardFailedSticky);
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
  if (mcpHealthProbeTimer) {
    try { clearInterval(mcpHealthProbeTimer); } catch { /* ignore */ }
    mcpHealthProbeTimer = null;
  }
  if (mcpHealthInitTimer) {
    try { clearTimeout(mcpHealthInitTimer); } catch { /* ignore */ }
    mcpHealthInitTimer = null;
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

  // 端到端 MCP 探活：每 15s 探测本机 18765，每 60s 探测 VPS→本机 18765 回环可达性（防半开隧道假绿灯）
  mcpHealthProbeTimer = setInterval(() => {
    runMcpHealthProbeTick().catch(() => {});
  }, MCP_LOCAL_PROBE_MS);
  if (mcpHealthProbeTimer && typeof mcpHealthProbeTimer.unref === 'function') mcpHealthProbeTimer.unref();
  mcpHealthInitTimer = setTimeout(() => {
    mcpHealthInitTimer = null;
    runMcpHealthProbeTick({ forceRemote: true }).catch(() => {});
  }, 3000);
  if (mcpHealthInitTimer && typeof mcpHealthInitTimer.unref === 'function') mcpHealthInitTimer.unref();
}

/** Used by server.js scheme A activation to arm fast reconnect after ssh -R 18765 is up. */
function armSchemeAMcpTunnelReconnect(opts = {}) {
  startMcpReconnectWatchdog(opts);
  return { ok: true, armed: true };
}

function stopManagedProcesses() {
  stopMcpReconnectWatchdog();
  stopCloudcliTunnelWatchdog();
  cloudcliTunnelWanted = false;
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
  for (const [, ent] of chatsTunnelByNode.entries()) {
    if (ent) {
      ent.wanted = false;
      ent.reconnecting = false;
      if (ent.reconnectTimer) {
        try { clearTimeout(ent.reconnectTimer); } catch { /* ignore */ }
        ent.reconnectTimer = null;
      }
    }
  }
  for (const [nodeId, ent] of chatsTunnelByNode.entries()) {
    try { killChild(ent && ent.child); } catch { /* ignore */ }
    chatsTunnelByNode.delete(nodeId);
  }
  stopChatsSafetyTimer();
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
async function killLocalForwardTunnelSshAsync(remotePort, exceptPid) {
  const rp = Number(remotePort);
  const keep = Number(exceptPid) || 0;
  if (!Number.isInteger(rp) || rp <= 0) return [];
  if (process.platform === 'win32') {
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$keep = ${keep}`,
      `$pat = '-L\\s+["'']?127\\.0\\.0\\.1:\\d+:127\\.0\\.0\\.1:${rp}\\b'`,
      "$ids = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.ProcessId -ne $keep -and $_.Name -match '^ssh(\\.exe)?$' -and ($_.CommandLine -notmatch 'Get-CimInstance') -and ($_.CommandLine -match $pat) } | ForEach-Object { [int]$_.ProcessId })",
      "if ($ids.Count -gt 0) { Stop-Process -Id $ids -Force -ErrorAction SilentlyContinue; Write-Output ($ids -join ',') }",
    ].join('; ');
    const r = await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], 7000);
    const killed = String(r.stdout || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
    if (killed.length) await sleep(600);
    return killed;
  }
  if (keep > 0) {
    const listed = await execFileAsync('ps', ['-eo', 'pid=,command='], 3000);
    const pat = new RegExp(`-L\\s+["']?127\\.0\\.0\\.1:\\d+:127\\.0\\.0\\.1:${rp}\\b`);
    const killed = [];
    for (const line of String(listed.stdout || '').split(/\n/)) {
      const m = line.trim().match(/^(\d+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!pid || pid === keep || pid === process.pid) continue;
      if (!pat.test(m[2])) continue;
      await execFileAsync('kill', ['-9', String(pid)], 2000);
      killed.push(pid);
    }
    if (killed.length) await sleep(400);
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
  try { sshExec = require('../../server/ssh-exec'); } catch { sshExec = null; }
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

async function spawnReverseTunnelChild({
  conn,
  remotePort,
  localPort,
  logName,
  label,
  onExitError,
  extraTrustArgs,
  args: customArgs,
  serverAliveInterval,
  serverAliveCountMax,
} = {}) {
  const host = String(conn.host || '').trim();
  const user = String(conn.user || 'root').trim();
  const port = Number(conn.port || 22);
  const aliveInterval = Number(serverAliveInterval) > 0 ? Number(serverAliveInterval) : 15;
  const aliveCountMax = Number(serverAliveCountMax) > 0 ? Number(serverAliveCountMax) : 4;
  const env = await prepareNativeSshEnv(conn);
  const logPath = path.join(RUNTIME_DIR, logName);
  try { fs.mkdirSync(RUNTIME_DIR, { recursive: true }); } catch { /* ignore */ }
  const forward = `127.0.0.1:${remotePort}:127.0.0.1:${localPort}`;
  // Optional extraTrustArgs / customArgs for chats tunnels. MCP / scheme-B keep default args
  // (no ControlMaster, no -Nf) when both are omitted — preserves 18765 / 2222 behavior.
  const args = Array.isArray(customArgs) && customArgs.length
    ? customArgs.slice()
    : [
      ...(Array.isArray(extraTrustArgs) ? extraTrustArgs : []),
      '-N',
      '-R', forward,
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'TCPKeepAlive=yes',
      '-o', `ServerAliveInterval=${aliveInterval}`,
      '-o', `ServerAliveCountMax=${aliveCountMax}`,
      '-p', String(port),
      `${user}@${host}`,
    ];
  let redact = (t) => String(t || '');
  try { redact = require('../../server/ssh-credentials').redact; } catch { /* ignore */ }
  try {
    fs.appendFileSync(
      logPath,
      redact(`\n---- ${label} ${new Date().toISOString()} ${user}@${host}:${port} -R ${forward} ----\n`)
    );
  } catch { /* ignore */ }
  const outFd = fs.openSync(logPath, 'a');
  const child = spawn('ssh', args, {
    env,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    windowsHide: true,
  });
  try { fs.closeSync(outFd); } catch { /* ignore */ }
  child.on('error', () => {});
  child.unref();
  child.on('exit', (code) => {
    if (code !== 0 && code !== null && onExitError) {
      onExitError(`SSH 反向隧道退出 (code=${code})`);
    }
  });
  return { child, logPath, args };
}

/**
 * Resolve real SSH target for claude-chats reverse tunnel (18770+).
 * Prefer node.hostName / ssh-config HostName over bare aliases so sshTrust / sshCreds hit the IP.
 */
function resolveChatsTunnelConn(node = {}, opts = {}) {
  const n = node && typeof node === 'object' ? node : {};
  const aliasName = String(n.configAlias || n.sshHost || '').trim();
  let aliasHit = null;
  if (aliasName) {
    try {
      const sshConfig = opts.sshConfig || require('../../server/ssh-config-parse');
      aliasHit = sshConfig.resolveAlias(aliasName);
    } catch {
      aliasHit = null;
    }
  }
  let wizardConn = {};
  try {
    const vpsWizard = opts.vpsWizard || require('../../server/vps-wizard');
    wizardConn = ((vpsWizard.loadState && vpsWizard.loadState()) || {}).connection || {};
  } catch {
    wizardConn = {};
  }

  const host = String(
    n.hostName
    || (aliasHit && aliasHit.hostName)
    || wizardConn.host
    || ''
  ).trim();
  const user = String(
    n.sshUser || n.user
    || (aliasHit && aliasHit.user)
    || wizardConn.user
    || 'root'
  ).trim() || 'root';
  const port = Number(
    n.sshPort || n.port
    || (aliasHit && aliasHit.port)
    || wizardConn.port
    || 22
  ) || 22;
  const authMethod = String(
    n.authMethod
    || wizardConn.authMethod
    || 'password'
  ).trim() || 'password';
  const identityFile = n.identityFile
    || wizardConn.identityFile
    || (aliasHit && aliasHit.identityFile)
    || undefined;

  return {
    host,
    user,
    port,
    authMethod,
    identityFile: identityFile || undefined,
    configAlias: aliasName || wizardConn.configAlias || undefined,
  };
}

/** Pure args builder for chats SFTP reverse tunnel — no ControlMaster / -S / -Nf. */
function buildChatsTunnelArgs(conn = {}, sftpPort, opts = {}) {
  const trust = opts.sshTrust || require('../../server/ssh-trust');
  const creds = opts.sshCreds || require('../../server/ssh-credentials');
  const port = Number(sftpPort);
  const host = String(conn.host || '').trim();
  const user = String(conn.user || 'root').trim() || 'root';
  const sshPort = Number(conn.port || 22) || 22;
  const forward = `127.0.0.1:${port}:127.0.0.1:${port}`;
  const interactive = !!creds.needsInteractiveSecret(conn);
  const args = [
    ...trust.sshTrustArgs({ batchMode: !interactive }),
    '-N',
    '-R', forward,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'TCPKeepAlive=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-p', String(sshPort),
  ];
  if (conn.identityFile) {
    args.push('-i', String(conn.identityFile), '-o', 'IdentitiesOnly=yes');
  }
  args.push(`${user}@${host}`);
  return args;
}

function chatsTunnelNodeKey(nodeId) {
  return String(nodeId || 'node-1').replace(/[^a-zA-Z0-9_-]/g, '_') || 'node-1';
}

function stopChatsSafetyTimer() {
  if (!chatsSafetyTimer) return;
  try { clearInterval(chatsSafetyTimer); } catch { /* ignore */ }
  chatsSafetyTimer = null;
}

function ensureChatsSafetyTimer() {
  if (chatsSafetyTimer) return;
  chatsSafetyTimer = setInterval(() => {
    for (const ent of chatsTunnelByNode.values()) {
      if (!ent || ent.wanted === false || ent.reconnecting) continue;
      if (isChildProcessAlive(ent.child)) continue;
      scheduleChatsReconnect(ent, 'safety');
    }
  }, CHATS_SAFETY_MS);
  if (chatsSafetyTimer && typeof chatsSafetyTimer.unref === 'function') chatsSafetyTimer.unref();
}

function chatsLogHasForwardFailed(logPath) {
  try {
    const raw = fs.readFileSync(logPath, 'utf8');
    return /remote port forwarding failed for listen port/i.test(raw.slice(-2000));
  } catch {
    return false;
  }
}

function chatsForwardFailed(ent, reason) {
  if (reason === 'forwardFailed') return true;
  if (ent && ent.lastError && /remote port forwarding failed for listen port/i.test(ent.lastError)) return true;
  if (ent && ent.logPath && chatsLogHasForwardFailed(ent.logPath)) return true;
  return false;
}

function advanceChatsBackoff(usedDelay) {
  const used = Number(usedDelay) || 2000;
  if (used < 4000) return 4000;
  if (used < 8000) return 8000;
  return 20000;
}

function scheduleChatsReconnect(ent, reason) {
  if (!ent || ent.wanted === false) return;
  if (ent.reconnectTimer) return;
  const forwardFailed = chatsForwardFailed(ent, reason);
  let delay = Number(ent.backoffMs) || 2000;
  if (forwardFailed && delay <= 2000) delay = 6000;
  ent.lastScheduledDelayMs = delay;
  ent.backoffMs = advanceChatsBackoff(delay);
  ent.reconnectTimer = setTimeout(() => {
    ent.reconnectTimer = null;
    Promise.resolve(reconnectChatsTunnel(ent)).catch(() => {});
  }, delay);
  if (ent.reconnectTimer && typeof ent.reconnectTimer.unref === 'function') ent.reconnectTimer.unref();
}

async function reconnectChatsTunnel(ent) {
  if (!ent || ent.wanted === false || ent.reconnecting || ent.testHold) return;
  const key = chatsTunnelNodeKey(ent.node && ent.node.id);
  const current = chatsTunnelByNode.get(key);
  if (!current || current !== ent || current.wanted === false) return;
  current.reconnecting = true;
  try {
    const res = await ensureChatsReverseTunnel(current.node, current.port, {
      ...(current.opts || {}),
      forceRestart: true,
      _internalReconnect: true,
    });
    const after = chatsTunnelByNode.get(key);
    if (after && res && res.ok) {
      after.backoffMs = 2000;
      after.lastError = '';
      after.lastScheduledDelayMs = null;
    } else if (after && after.wanted !== false) {
      after.lastError = (res && res.error) || after.lastError || 'reconnect failed';
      scheduleChatsReconnect(after, res && res.forwardFailed ? 'forwardFailed' : 'retry');
    }
  } catch (e) {
    const after = chatsTunnelByNode.get(key);
    if (after && after.wanted !== false) {
      after.lastError = e && e.message ? e.message : String(e);
      scheduleChatsReconnect(after, 'retry');
    }
  } finally {
    const after = chatsTunnelByNode.get(key);
    if (after) after.reconnecting = false;
  }
}

function stopChatsReverseTunnel(nodeId) {
  const key = chatsTunnelNodeKey(nodeId);
  const ent = chatsTunnelByNode.get(key);
  let child = null;
  if (ent) {
    ent.wanted = false;
    ent.reconnecting = false;
    if (ent.reconnectTimer) {
      try { clearTimeout(ent.reconnectTimer); } catch { /* ignore */ }
      ent.reconnectTimer = null;
    }
    child = ent.child;
    ent.child = null;
  }
  chatsTunnelByNode.delete(key);
  if (child) killChild(child);
  if (chatsTunnelByNode.size === 0) stopChatsSafetyTimer();
  return { ok: true };
}

async function stopChatsReverseTunnelAsync(nodeId, sftpPort) {
  const key = chatsTunnelNodeKey(nodeId);
  const ent = chatsTunnelByNode.get(key);
  const port = Number(sftpPort || (ent && ent.port) || 0);
  stopChatsReverseTunnel(nodeId);
  if (Number.isInteger(port) && port > 0) {
    await killLocalReverseTunnelSshAsync(port, port);
  }
  return { ok: true, port: port || null };
}

/**
 * Cross-platform claude-chats reverse tunnel (VPS 127.0.0.1:<sftpPort> → local 127.0.0.1:<sftpPort>).
 * Uses ssh -N -R (same pattern as MCP 18765). Never ControlMaster / -Nf (broken on Win32-OpenSSH).
 */
async function ensureChatsReverseTunnel(node, sftpPort, opts = {}) {
  ensureCleanupHooks();
  const trust = opts.sshTrust || require('../../server/ssh-trust');
  const creds = opts.sshCreds || require('../../server/ssh-credentials');
  const port = Number(sftpPort);
  if (!Number.isInteger(port) || port <= 0) {
    return { ok: false, error: '无效的对话 SFTP 端口', code: 'bad_port' };
  }

  const conn = resolveChatsTunnelConn(node, opts);
  if (!conn.host) {
    return { ok: false, error: '节点未配置有效 SSH 主机（需要 hostName 或可解析的 sshHost）', code: 'host_missing' };
  }

  try {
    trust.assertHostTrusted(conn.host, conn.port);
  } catch (e) {
    return {
      ok: false,
      error: creds.redact(e && e.message ? e.message : String(e)),
      code: (e && e.code) || 'SSH_TRUST',
    };
  }

  if (creds.needsInteractiveSecret(conn) && !creds.hasUsableSecret(conn)) {
    return {
      ok: false,
      code: 'secret_missing',
      error: '此连接需要 SSH 密码或私钥口令，但本次会话还没有可用凭据。请到云桥台向导/界面重新输入以解锁 SSH 凭据。',
    };
  }

  const key = chatsTunnelNodeKey(node && node.id);
  const existing = chatsTunnelByNode.get(key);
  if (!opts.forceRestart && existing && isChildProcessAlive(existing.child) && existing.port === port) {
    return {
      ok: true,
      already: true,
      reused: true,
      pid: existing.child.pid,
      port,
      log: existing.logPath || null,
    };
  }

  const prevBackoff = existing && Number(existing.backoffMs) > 0 ? existing.backoffMs : 2000;
  const storedOpts = { ...opts };
  delete storedOpts.forceRestart;
  delete storedOpts._internalReconnect;

  await stopChatsReverseTunnelAsync(key, port);
  await killLocalReverseTunnelSshAsync(port, port);

  const args = buildChatsTunnelArgs(conn, port, { sshTrust: trust, sshCreds: creds });
  const logName = `chats-reverse-tunnel-${key}.log`;

  function rememberChatsDown(errorText, logPath, forwardFailed) {
    const ent = {
      node,
      port,
      opts: storedOpts,
      child: null,
      logPath: logPath || '',
      wanted: true,
      backoffMs: prevBackoff,
      reconnectTimer: null,
      reconnecting: false,
      lastError: errorText || '',
    };
    chatsTunnelByNode.set(key, ent);
    if (!opts._internalReconnect) scheduleChatsReconnect(ent, forwardFailed ? 'forwardFailed' : 'retry');
    ensureChatsSafetyTimer();
    return ent;
  }

  let spawned;
  try {
    spawned = await spawnReverseTunnelChild({
      conn,
      remotePort: port,
      localPort: port,
      logName,
      label: `chats-tunnel-${key}`,
      args,
      onExitError: () => { /* status read from log on probe */ },
    });
  } catch (e) {
    const error = creds.redact(e && e.message ? e.message : String(e));
    rememberChatsDown(error, '', false);
    return {
      ok: false,
      error,
      code: (e && e.code) || 'spawn_failed',
    };
  }

  // Observe ~1.8s–2.4s that the tunnel did not exit early (Win32-OpenSSH ControlMaster would die instantly).
  for (let i = 0; i < 8; i++) {
    await sleep(300);
    if (!isChildProcessAlive(spawned.child)) {
      let tail = '';
      try {
        tail = creds.redact(fs.readFileSync(spawned.logPath, 'utf8').slice(-500).trim());
      } catch { /* ignore */ }
      const forwardFailed = /remote port forwarding failed for listen port/i.test(tail);
      if (forwardFailed) {
        await freeRemoteStalePort(conn, port, opts);
      }
      rememberChatsDown(tail || '对话目录反向隧道未能保持运行', spawned.logPath, forwardFailed);
      return {
        ok: false,
        error: tail || '对话目录反向隧道未能保持运行',
        code: 'tunnel_exited',
        forwardFailed,
        log: spawned.logPath,
        detail: tail,
      };
    }
  }

  const ent = {
    node,
    port,
    opts: storedOpts,
    child: spawned.child,
    logPath: spawned.logPath,
    wanted: true,
    backoffMs: 2000,
    reconnectTimer: null,
    reconnecting: false,
    lastError: '',
  };
  chatsTunnelByNode.set(key, ent);
  bindChatsExitHandlers(key, spawned.child);
  ensureChatsSafetyTimer();
  return {
    ok: true,
    reused: false,
    pid: spawned.child.pid,
    port,
    log: spawned.logPath,
  };
}

function bindChatsExitHandlers(childKey, child) {
  if (!child || typeof child.on !== 'function') return;
  const onGone = () => {
    const ent = chatsTunnelByNode.get(childKey);
    if (!ent || ent.child !== child || ent.wanted === false) return;
    scheduleChatsReconnect(ent, 'exit');
  };
  child.on('exit', onGone);
  child.on('close', onGone);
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

  const spawner = typeof opts.spawnReverseTunnel === 'function'
    ? opts.spawnReverseTunnel
    : (typeof mcpSpawnReverseOverride === 'function' ? mcpSpawnReverseOverride : spawnReverseTunnelChild);

  const attemptSpawn = async () => {
    let spawned;
    try {
      spawned = await spawner({
        conn,
        remotePort: mcpPort,
        localPort: mcpPort,
        logName: 'mcp-reverse-tunnel.log',
        label: 'mcp-tunnel',
        serverAliveInterval: 10,
        serverAliveCountMax: 2,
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
    mcpForwardFailedSticky = true;
    mcpReconnectBackoffMs = Math.max(5000, Math.min(20000, mcpReconnectBackoffMs || 5000));
    await freeRemoteStalePort(conn, mcpPort, opts);
    await sleep(MCP_FORWARD_RETRY_MS);
    await killLocalReverseTunnelSshAsync(mcpPort, mcpPort);
    mcpTunnelError = '';
    res = await attemptSpawn();
  }
  if (res && res.ok && opts.enableReconnect !== false) {
    mcpForwardFailedSticky = false;
    mcpReconnectBackoffMs = 1500;
    startMcpReconnectWatchdog({
      connection: conn,
      route: opts.route,
      mcpPort,
    });
  }
  return res;
}

/**
 * 单飞探活并在半开/断连时立即自愈 -R 18765 反向隧道，供 AionUi 会话启动前就绪闸门调用。
 */
async function ensureMcpTunnelReady(opts = {}) {
  if (mcpEnsureReadyInFlight) return mcpEnsureReadyInFlight;
  const run = (async () => {
    const conn = (opts && opts.connection) || (mcpReconnectOpts && mcpReconnectOpts.connection) || {};
    const route = opts && opts.route !== undefined ? opts.route : (mcpReconnectOpts && mcpReconnectOpts.route);
    const port = Number((opts && opts.mcpPort) || (mcpReconnectOpts && mcpReconnectOpts.mcpPort) || mcpTunnelPort || 18765);
    const force = !!(opts && opts.force);
    const host = String(conn.host || '').trim();
    if (!host || !wantsVpsConnection(conn, route)) {
      return { ok: true, skipped: 'no-vps', port };
    }

    const localFn = (opts && typeof opts.localProbe === 'function')
      ? opts.localProbe
      : (typeof mcpLocalProbeOverride === 'function' ? mcpLocalProbeOverride : defaultProbeLocalMcp);
    const remoteFn = (opts && typeof opts.remoteProbe === 'function')
      ? opts.remoteProbe
      : (typeof mcpRemoteProbeOverride === 'function' ? mcpRemoteProbeOverride : defaultProbeRemoteMcp);

    let localRes = { ok: false, ms: null, error: 'probe-error' };
    try { localRes = await localFn(port); } catch (e) { localRes = { ok: false, ms: null, error: e && e.message ? e.message : String(e) }; }
    mcpLocalHealthOk = !!(localRes && localRes.ok);
    mcpLocalHealthMs = localRes && typeof localRes.ms === 'number' ? localRes.ms : null;
    mcpLastProbeAt = new Date().toISOString();
    if (!mcpLocalHealthOk) {
      return { ok: false, localHealthy: false, healed: false, port, error: 'local-mcp-down' };
    }

    const now = Date.now();
    const fast = !!(opts && opts.fast);
    if (!force && isMcpTunnelAlive() && mcpRemoteProbeOk === true && (now - mcpLastRemoteProbeAt) < 60000) {
      return {
        ok: true,
        cached: true,
        healed: false,
        pid: mcpTunnelChild ? mcpTunnelChild.pid : null,
        port,
        ms: mcpLocalHealthMs,
      };
    }

    if (fast && !force && isMcpTunnelAlive()) {
      setImmediate(() => {
        ensureMcpTunnelReady({ ...opts, fast: false }).catch(() => {});
      });
      return {
        ok: true,
        cached: true,
        fast: true,
        healed: false,
        pid: mcpTunnelChild ? mcpTunnelChild.pid : null,
        port,
        ms: mcpLocalHealthMs,
      };
    }

    if (!force && isMcpTunnelAlive()) {
      let remRes = { ok: false, ms: null, error: 'remote-probe-error' };
      try { remRes = await remoteFn(conn, port); } catch (e) { remRes = { ok: false, ms: null, error: e && e.message ? e.message : String(e) }; }
      mcpRemoteProbeMs = remRes && typeof remRes.ms === 'number' ? remRes.ms : null;
      if (remRes && remRes.ok) {
        mcpRemoteProbeOk = true;
        mcpLastRemoteProbeAt = Date.now();
        mcpRemoteConsecutiveFails = 0;
        mcpTunnelError = '';
        return {
          ok: true,
          cached: false,
          healed: false,
          pid: mcpTunnelChild ? mcpTunnelChild.pid : null,
          port,
          ms: remRes.ms,
        };
      }
    }

    // 隧道未运行、强制重连或远端探活失败（半开）：先清远端僵死端口再拉起并二次实测
    await freeRemoteStalePort(conn, port, opts);
    const tun = await ensureMcpReverseTunnel({
      ...opts,
      connection: conn,
      route,
      mcpPort: port,
      forceRestart: true,
      enableReconnect: true,
    });
    if (!tun || !tun.ok) {
      mcpRemoteProbeOk = false;
      return {
        ok: false,
        healed: false,
        port,
        error: (tun && tun.error) || mcpTunnelError || 'mcp-tunnel-spawn-failed',
      };
    }

    let verify = { ok: false, ms: null, error: 'remote-probe-failed' };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        verify = await remoteFn(conn, port);
      } catch (e) {
        verify = { ok: false, ms: null, error: e && e.message ? e.message : String(e) };
      }
      if (verify && verify.ok) break;
      if (attempt === 0) await sleep(800);
    }
    mcpRemoteProbeMs = verify && typeof verify.ms === 'number' ? verify.ms : null;
    if (verify && verify.ok) {
      mcpRemoteProbeOk = true;
      mcpLastRemoteProbeAt = Date.now();
      mcpReconnectCount += 1;
      mcpRemoteConsecutiveFails = 0;
      mcpTunnelError = '';
      return {
        ok: true,
        cached: false,
        healed: true,
        pid: mcpTunnelChild ? mcpTunnelChild.pid : null,
        port,
        ms: verify.ms,
      };
    }
    mcpRemoteProbeOk = false;
    mcpTunnelError = (verify && verify.error) || 'remote-probe-failed';
    return {
      ok: false,
      healed: false,
      port,
      error: mcpTunnelError,
    };
  })().finally(() => {
    mcpEnsureReadyInFlight = null;
  });
  mcpEnsureReadyInFlight = run;
  return run;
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
    if (owner.pid === process.pid) {
      // In-process quota proxy should already be stopped; never taskkill ourselves.
      continue;
    }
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
        }).on('error', () => {});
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
    try { fs.closeSync(out); } catch { /* child keeps its own copy */ }
    localChild.on('error', () => {});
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

async function hotSwapCloudcliUpstream({
  env,
  user,
  host,
  port,
  targetRemotePort,
  logPath,
  remoteNote,
  remoteOk,
  cloudOnboarding,
  remoteMeta,
}) {
  const oldChild = tunnelChild;
  const oldRemote = boundRemotePort;
  let newRawPort;
  try {
    newRawPort = await findFreeLoopbackPort(0);
  } catch (e) {
    lastStartError = e && e.message ? e.message : String(e);
    return {
      ok: false,
      error: lastStartError,
      remoteNote,
      remoteOk,
      cloudOnboarding,
      remoteMeta,
      log: logPath,
      keptProxy: true,
      localPort: CLOUDCLI_PORT,
      mode: 'vps-tunnel',
    };
  }
  const forward = `127.0.0.1:${newRawPort}:127.0.0.1:${targetRemotePort}`;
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
      `\n---- tunnel-hotswap ${new Date().toISOString()} ${user}@${host}:${port} ${forward} (keep public ${CLOUDCLI_PORT}) ----\n`
    );
  } catch { /* ignore */ }
  const outFd = fs.openSync(logPath, 'a');
  const newChild = spawn('ssh', args, {
    env,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    windowsHide: true,
  });
  try { fs.closeSync(outFd); } catch { /* ignore */ }
  newChild.unref();
  newChild.on('error', () => { /* exitCode observation covers a missing ssh binary */ });

  let rawUp = false;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    const probed = await probeUrl(healthUrl(newRawPort), 2500);
    if (probed.up) { rawUp = true; break; }
    if (newChild.exitCode != null) break;
  }
  if (!rawUp) {
    killChild(newChild);
    lastStartError = 'SSH 上游热切失败，本机 3001 代理保持监听以便前端读取断线状态';
    return {
      ok: false,
      error: lastStartError,
      remoteNote,
      remoteOk,
      cloudOnboarding,
      remoteMeta,
      log: logPath,
      keptProxy: true,
      localPort: CLOUDCLI_PORT,
      remotePort: targetRemotePort,
      mode: 'vps-tunnel',
    };
  }

  try {
    quotaProxyHandle.setUpstreamPort(newRawPort);
  } catch (e) {
    killChild(newChild);
    lastStartError = e && e.message ? e.message : String(e);
    return {
      ok: false,
      error: lastStartError,
      remoteNote,
      remoteOk,
      cloudOnboarding,
      remoteMeta,
      log: logPath,
      keptProxy: true,
      localPort: CLOUDCLI_PORT,
      mode: 'vps-tunnel',
    };
  }

  rawTunnelPort = newRawPort;
  boundRemotePort = targetRemotePort;
  boundTunnelPort = CLOUDCLI_PORT;
  tunnelChild = newChild;
  if (oldChild && oldChild !== newChild) killChild(oldChild);
  try {
    await killLocalForwardTunnelSshAsync(targetRemotePort, newChild.pid);
    if (oldRemote && oldRemote !== targetRemotePort) {
      await killLocalForwardTunnelSshAsync(oldRemote, newChild.pid);
    }
  } catch { /* ignore leftover scan errors */ }

  lastMode = 'vps-tunnel';
  lastStartError = '';
  const url = tunnelUrl(CLOUDCLI_PORT);
  return {
    ok: true,
    tunneled: true,
    hotSwapped: true,
    pid: newChild.pid,
    url,
    localPort: CLOUDCLI_PORT,
    remotePort: targetRemotePort,
    rawTunnelPort: newRawPort,
    quotaProxy: true,
    remoteNote,
    remoteOk,
    cloudOnboarding,
    remoteMeta,
    log: logPath,
    mode: 'vps-tunnel',
    modeLabel: modeLabelOf('vps-tunnel'),
  };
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
    const live = await probeUrl(healthUrl(boundTunnelPort), 3500);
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

  const proxyHot = !!(
    quotaProxyHandle
    && quotaProxyHandle.server
    && quotaProxyHandle.server.listening
    && boundTunnelPort === CLOUDCLI_PORT
    && typeof quotaProxyHandle.setUpstreamPort === 'function'
  );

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

  if (proxyHot) {
    try {
      return await hotSwapCloudcliUpstream({
        env,
        user,
        host,
        port,
        targetRemotePort,
        logPath,
        remoteNote,
        remoteOk,
        cloudOnboarding,
        remoteMeta,
      });
    } catch (e) {
      lastStartError = e && e.message ? e.message : String(e);
      return {
        ok: false,
        error: lastStartError,
        remoteNote,
        remoteOk,
        cloudOnboarding,
        remoteMeta,
        log: logPath,
        keptProxy: true,
        localPort: CLOUDCLI_PORT,
        mode: 'vps-tunnel',
      };
    }
  }

  // Cold start only. A live quota proxy on 3001 takes the hot-swap path above and
  // must not close its listener or free :3001.
  await stopQuotaProxyAsync();
  killChild(tunnelChild);
  tunnelChild = null;
  rawTunnelPort = null;
  await killLocalForwardTunnelSshAsync(targetRemotePort);

  // Safely free leftover managed/ssh/cloudcli holders of :3001; unknown PIDs block hard.
  const freeRes = await freeLocalPort3001ForVpsTunnel();
  if (Array.isArray(freeRes.blocked) && freeRes.blocked.length) {
    lastStartError = '本机 3001 被非本工具进程占用';
    return {
      ok: false,
      error: lastStartError,
      remoteNote,
      remoteOk,
      cloudOnboarding,
      remoteMeta,
      port3001Occupied: true,
      blocked3001: freeRes.blocked,
      mode: 'vps-tunnel',
    };
  }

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
    tunnelChild.on('error', () => {});
    tunnelChild.unref();

    const rawUrl = tunnelUrl(rawPort);
    let rawUp = false;
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      const p = await probeUrl(healthUrl(rawPort), 2500);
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
    const live = await probeUrl(healthUrl(publicPort), 3000);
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

  // Prefer public :3001. If it cannot be bound after freeLocalPort3001, hard-fail with
  // LOCAL_PORT_3001_OCCUPIED evidence — do not silently rebind a random loopback port.
  const preferred3001 = await findFreeLoopbackPort(CLOUDCLI_PORT);
  if (preferred3001 !== CLOUDCLI_PORT) {
    const owners = await listListenersOn3001();
    // Never report our own node PID as an unknown port holder.
    const blocked = (owners || []).filter((o) => o && o.pid && o.pid !== process.pid);
    await stopQuotaProxyAsync();
    killChild(tunnelChild);
    tunnelChild = null;
    lastStartError = '本机 3001 被非本工具进程占用';
    return {
      ok: false,
      error: lastStartError,
      remoteNote,
      remoteOk,
      cloudOnboarding,
      remoteMeta,
      port3001Occupied: true,
      blocked3001: blocked.length ? blocked : [{ pid: '?', name: 'unknown-3001-holder' }],
      mode: 'vps-tunnel',
    };
  }

  let bound = await bindOnce(CLOUDCLI_PORT);
  if (bound.ok) return bound;

  const logTail = readTail(logPath, 1500);
  if (/already in use|EADDRINUSE|Address already in use/i.test(logTail) || /额度代理未能监听/i.test(bound.error || '')) {
    const owners = await listListenersOn3001();
    await stopQuotaProxyAsync();
    killChild(tunnelChild);
    tunnelChild = null;
    boundTunnelPort = null;
    rawTunnelPort = null;
    lastStartError = '本机 3001 被非本工具进程占用';
    return {
      ok: false,
      error: lastStartError,
      remoteNote,
      remoteOk,
      cloudOnboarding,
      remoteMeta,
      log: logPath,
      logTail,
      port3001Occupied: true,
      blocked3001: (owners || []).filter((o) => o && o.pid && o.pid !== process.pid),
      mode: 'vps-tunnel',
    };
  }
  const remoteHint = remoteOk === false
    ? ` 远端启动未成功：${remoteNote || '未知错误'}。`
    : remoteOk === true
      ? ' 远端服务可能高负载无响应或端口尚未就绪，请检查 VPS 负载与远端监听日志。'
      : ' 请确认远端 CloudCLI 已安装并执行启动脚本。';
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

const LOCAL_DISK_MIN_FREE = 2 * 1024 * 1024 * 1024;

function redactEnsureEvidence(text) {
  let s = String(text == null ? '' : text);
  try {
    const creds = require('../../server/ssh-credentials');
    if (typeof creds.redact === 'function') s = creds.redact(s);
  } catch { /* ignore */ }
  try {
    const trust = require('../../server/ssh-trust');
    if (typeof trust.redactSecrets === 'function') s = trust.redactSecrets(s);
  } catch { /* ignore */ }
  return s
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/(password|passwd|passphrase|token|secret|mcp-token)[=:\s]+\S+/gi, '$1=***')
    .slice(-1200);
}

function probeLocalDiskFree(paths) {
  const out = [];
  const list = Array.isArray(paths) ? paths : [paths];
  for (const raw of list) {
    const p = String(raw || '').trim();
    if (!p) continue;
    try {
      const st = typeof fs.statfsSync === 'function' ? fs.statfsSync(p) : null;
      if (!st) continue;
      const bavail = Number(st.bavail != null ? st.bavail : st.bfree);
      const bsize = Number(st.bsize || st.frsize || 0);
      if (!(bavail >= 0) || !(bsize > 0)) continue;
      out.push({ path: p, freeBytes: bavail * bsize });
    } catch { /* ignore */ }
  }
  return out;
}

/**
 * Classify /api/cloudcli/ensure failure into structured Chinese diagnostics.
 * Pure enough for unit tests — pass blobs via opts (no secrets).
 */
function classifyCloudcliEnsureFailure(opts = {}) {
  const errorText = String(opts.error || opts.message || '');
  const remoteNote = String(opts.remoteNote || '');
  const logTail = String(opts.logTail || opts.evidence || '');
  const blob = `${errorText}\n${remoteNote}\n${logTail}`;
  const evidence = redactEnsureEvidence(opts.evidence || blob).trim() || '—';

  if (opts.diskFull === true || /ENOSPC|No space left on device|磁盘.*(满|不足)|disk.*(full|space)/i.test(blob)) {
    return {
      errorCode: 'VPS_DISK_FULL',
      reason: '远端磁盘空间不足（使用率过高或出现 ENOSPC），CloudCLI 无法启动或写入。',
      fixSteps: [
        'SSH 登录 VPS 后执行：df -h ~ /tmp',
        '清理建议目录：~/.npm/_cacache、~/.cache、/tmp、旧日志与过期缓存',
        '腾出空间后在云桥台点击「重试」重新 ensure',
      ],
      evidence,
    };
  }

  if (opts.localDiskLow === true || (Array.isArray(opts.localDisks) && opts.localDisks.some((d) => d && Number(d.freeBytes) < LOCAL_DISK_MIN_FREE))) {
    const hit = (opts.localDisks || []).find((d) => d && Number(d.freeBytes) < LOCAL_DISK_MIN_FREE);
    return {
      errorCode: 'LOCAL_DISK_LOW',
      reason: '本机磁盘剩余空间不足 2GB，无法安全建立隧道或写入运行日志。',
      fixSteps: [
        '清理本机 C 盘或当前工程所在磁盘（临时文件、回收站、大安装包）',
        '确保剩余空间 ≥ 2GB 后重试',
      ],
      evidence: redactEnsureEvidence(hit
        ? `path=${hit.path} freeBytes=${hit.freeBytes}`
        : evidence),
    };
  }

  if (
    opts.sshFailed === true
    || /Permission denied|secret_missing|host not trusted|fingerprint_conflict|Could not resolve|Connection timed out|无法准备 SSH|认证失败|口令错误|ECONNREFUSED|Connection reset|Host key verification failed/i.test(blob)
  ) {
    return {
      errorCode: 'SSH_CONNECT_OR_AUTH_FAILED',
      reason: '无法连通 VPS 或 SSH 认证失败，CloudCLI 隧道未能建立。',
      fixSteps: [
        '打开云桥台向导，确认主机指纹已确认且 SSH 凭据已解锁（密码/密钥不落盘明文）',
        '检查本机网络与 VPS 防火墙/sshd 是否可达',
        '修复后点击「重试」',
      ],
      evidence,
    };
  }

  if (
    opts.notInstalled === true
    || (opts.notInstalled !== false
      && /not installed|CLOUDCLI_NEED|Cannot find module|command not found|No such file[^\r\n]*takt-cloudcli-start|未安装/i.test(blob))
  ) {
    return {
      errorCode: 'CLOUDCLI_NOT_INSTALLED',
      reason: '远端未安装 CloudCLI，或 takt-cloudcli-start 脚本不存在。',
      fixSteps: [
        '在 VPS 上安装 @cloudcli-ai/cloudcli（按云桥台远端引导）',
        '确认 ~/.takt/cloudcli 或受管 start 脚本可用',
        '安装完成后重试 ensure',
      ],
      evidence,
    };
  }

  if (opts.port3001Occupied === true || (opts.blocked3001 && opts.blocked3001.length)) {
    const blocked = Array.isArray(opts.blocked3001) ? opts.blocked3001 : [];
    const b = blocked[0] || {};
    const pidList = blocked
      .slice(0, 5)
      .map((x) => `pid=${x && x.pid != null ? x.pid : '?'} name=${(x && x.name) || '?'}`)
      .join('; ');
    return {
      errorCode: 'LOCAL_PORT_3001_OCCUPIED',
      reason: '本机 3001 端口被非本工具进程占用，无法绑定 CloudCLI 首选回环端口（不会静默改绑随机端口）。',
      fixSteps: [
        '在任务管理器结束占用 3001 的未知进程（见证据中的 pid/进程名）',
        '确认不是其他软件的常驻服务后，再点「重试」',
      ],
      evidence: redactEnsureEvidence(
        `${pidList || `pid=${b.pid || '?'} name=${b.name || '?'}`} ${evidence}`
      ),
    };
  }

  if (opts.timeout === true || /timeout|ETIMEDOUT|timed out|超时/i.test(blob)) {
    return {
      errorCode: 'ENSURE_TIMEOUT',
      reason: '建立 CloudCLI 隧道或探测就绪超时。',
      fixSteps: [
        '检查 VPS 负载与网络延迟',
        '确认远端 :3101 可在本机 SSH 下 curl 回环访问',
        '稍候再点「重试」',
      ],
      evidence,
    };
  }

  if (
    opts.remotePortDown === true
    || /仍无响应|未能保持运行|remote port|3101|listen/i.test(blob)
  ) {
    return {
      errorCode: 'REMOTE_PORT_NOT_LISTENING',
      reason: '远端 CloudCLI 端口（默认 :3101）未监听，或启动后立即退出。',
      fixSteps: [
        '在 VPS 查看 CloudCLI / takt-cloudcli-start 日志末尾',
        '确认远端进程仍在运行：ss -lntp | grep 3101',
        '修复远端启动问题后重试',
      ],
      evidence,
    };
  }

  return {
    errorCode: 'REMOTE_PORT_NOT_LISTENING',
    reason: errorText || 'CloudCLI 未能就绪（未能建立可用隧道）。',
    fixSteps: [
      '确认 VPS SSH 与远端 CloudCLI 正常',
      '查看云桥台 work/cloudcli-runtime/cloudcli-tunnel.log 末尾',
      '点击「重试」',
    ],
    evidence,
  };
}

function attachEnsureDiagnostics(result, extra = {}) {
  if (!result || result.ok) {
    if (result && result.ok) clearLastEnsureDiag();
    return result;
  }
  const localDisks = extra.localDisks || probeLocalDiskFree([
    process.platform === 'win32' ? 'C:\\' : '/',
    process.cwd(),
    RUNTIME_DIR,
  ]);
  const evidenceBlob = [result.error, result.remoteNote, result.logTail]
    .filter(Boolean)
    .join('\n');
  const diag = classifyCloudcliEnsureFailure({
    error: result.error,
    remoteNote: result.remoteNote,
    logTail: result.logTail,
    evidence: evidenceBlob,
    localDisks,
    diskFull: extra.diskFull,
    localDiskLow: localDisks.some((d) => d.freeBytes < LOCAL_DISK_MIN_FREE),
    sshFailed: extra.sshFailed,
    notInstalled: extra.notInstalled,
    remotePortDown: extra.remotePortDown,
    port3001Occupied: extra.port3001Occupied,
    blocked3001: extra.blocked3001,
    timeout: extra.timeout,
  });
  const out = {
    ...result,
    errorCode: diag.errorCode,
    reason: diag.reason,
    fixSteps: diag.fixSteps,
    evidence: diag.evidence,
  };
  setLastEnsureDiag({
    ...diag,
    source: extra.source || 'attachEnsureDiagnostics',
  });
  return out;
}

function stopCloudcliTunnelWatchdog() {
  if (cloudcliWatchdogTimer) {
    try { clearTimeout(cloudcliWatchdogTimer); } catch { /* ignore */ }
  }
  cloudcliWatchdogTimer = null;
  cloudcliWatchdogBusy = false;
  cloudcliWatchdogOpts = null;
  cloudcliWatchdogBackoffMs = 4000;
  return { ok: true };
}

function scheduleCloudcliTunnelWatchdog(delayMs) {
  if (cloudcliWatchdogTimer) {
    try { clearTimeout(cloudcliWatchdogTimer); } catch { /* ignore */ }
  }
  const wait = Math.max(2000, Number(delayMs) || cloudcliWatchdogBackoffMs);
  cloudcliWatchdogTimer = setTimeout(() => {
    cloudcliWatchdogTimer = null;
    runCloudcliTunnelWatchdogTick().catch(() => {});
  }, wait);
  if (cloudcliWatchdogTimer && typeof cloudcliWatchdogTimer.unref === 'function') {
    cloudcliWatchdogTimer.unref();
  }
}

async function reconnectCloudcliFromWatchdog(opts) {
  cloudcliTunnelReconnecting = true;
  try {
    const ready = (typeof ensureReadyOverride === 'function') ? ensureReadyOverride : ensureReady;
    const res = await ready({
      ...(opts || {}),
      openBrowser: false,
      fromWatchdog: true,
    });
    if (res && res.ok) {
      cloudcliTunnelReconnectCount += 1;
      cloudcliLastReconnectAt = new Date().toISOString();
      cloudcliWatchdogConsecutiveFails = 0;
      cloudcliWatchdogBackoffMs = WATCHDOG_POLL_OK_MS;
    } else {
      cloudcliWatchdogBackoffMs = WATCHDOG_RETRY_FAIL_MS;
    }
    return res;
  } finally {
    cloudcliTunnelReconnecting = false;
  }
}

async function probeForWatchdog(url, timeoutMs) {
  if (typeof watchdogProbeOverride === 'function') {
    return watchdogProbeOverride(url, timeoutMs);
  }
  return probeUrl(url, timeoutMs);
}

async function runCloudcliTunnelWatchdogTick() {
  if (!cloudcliTunnelWanted || cloudcliWatchdogBusy) {
    if (cloudcliTunnelWanted) scheduleCloudcliTunnelWatchdog(cloudcliWatchdogBackoffMs);
    return;
  }
  const opts = cloudcliWatchdogOpts || {};
  cloudcliWatchdogBusy = true;
  try {
    if (!isTunnelChildAlive() || !quotaProxyHandle || !boundTunnelPort) {
      await reconnectCloudcliFromWatchdog(opts);
      return;
    }
    const started = Date.now();
    let live;
    try {
      live = await probeForWatchdog(healthUrl(boundTunnelPort), WATCHDOG_PROBE_TIMEOUT_MS);
    } catch (e) {
      live = { up: false, error: e && e.message ? e.message : String(e) };
    }
    cloudcliLastProbeMs = Date.now() - started;
    cloudcliLastProbeAt = new Date().toISOString();
    cloudcliLastProbeOk = !!(live && live.up);
    if (live && live.up) {
      cloudcliWatchdogConsecutiveFails = 0;
      cloudcliWatchdogBackoffMs = WATCHDOG_POLL_OK_MS;
      return;
    }
    cloudcliWatchdogConsecutiveFails += 1;
    if (cloudcliWatchdogConsecutiveFails < WATCHDOG_FAIL_THRESHOLD) {
      cloudcliWatchdogBackoffMs = WATCHDOG_RETRY_FAIL_MS;
      return;
    }
    await reconnectCloudcliFromWatchdog(opts);
  } catch {
    cloudcliWatchdogBackoffMs = Math.min(60000, Math.floor((cloudcliWatchdogBackoffMs || WATCHDOG_RETRY_FAIL_MS) * 1.5));
  } finally {
    cloudcliWatchdogBusy = false;
    if (cloudcliTunnelWanted) scheduleCloudcliTunnelWatchdog(cloudcliWatchdogBackoffMs);
  }
}

function startCloudcliTunnelWatchdog(opts = {}) {
  cloudcliTunnelWanted = true;
  cloudcliWatchdogOpts = opts || {};
  cloudcliWatchdogBackoffMs = 5000;
  scheduleCloudcliTunnelWatchdog(3000);
  return { ok: true, armed: true };
}

/**
 * Make CloudCLI reachable.
 * - VPS (connection.host): SSH -L to remote isolated user port (default 127.0.0.1:3101) on a free local loopback port.
 *   Never starts work/cloudcli-runtime and never kills an unknown process on 3001.
 * - Local: reuse/start local CloudCLI only when no remote host is configured.
 * Does not open a browser; caller decides.
 * Single-flight: concurrent callers share one in-flight promise (boot / watchdog / UI).
 */
async function ensureReady(ctx = {}) {
  if (ensureInflightPromise) return ensureInflightPromise;
  ensureInflightPromise = ensureReadyUnlocked(ctx).finally(() => {
    ensureInflightPromise = null;
  });
  return ensureInflightPromise;
}

async function ensureReadyUnlocked(ctx = {}) {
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
  const localDisks = probeLocalDiskFree([
    process.platform === 'win32' ? 'C:\\' : '/',
    process.cwd(),
    RUNTIME_DIR,
    ctx.workDir || '',
  ]);
  if (localDisks.some((d) => d.freeBytes < LOCAL_DISK_MIN_FREE)) {
    return attachEnsureDiagnostics({
      ok: false,
      error: '本机磁盘剩余不足 2GB',
      steps: steps.concat(['local_disk_low']),
      mode: vpsMode ? 'vps-tunnel' : 'local',
      modeLabel: modeLabelOf(vpsMode ? 'vps-tunnel' : 'local'),
    }, { localDisks, localDiskLow: true });
  }

  // —— VPS path: managed tunnel only. Never start local work/cloudcli-runtime. ——
  if (vpsMode) {
    steps.push('vps_mode');
    if (!ctx.fromWatchdog) cloudcliTunnelWanted = true;

    // Fast-fail BEFORE expensive remoteStartCmd when :3001 is held by an unknown process.
    // Only our in-process quota proxy / managed tunnel / managed local cloudcli are allowed.
    const ownProxy3001 = !!(
      quotaProxyHandle
      && quotaProxyHandle.server
      && quotaProxyHandle.server.listening
      && boundTunnelPort === CLOUDCLI_PORT
    );
    if (!ownProxy3001) {
      try {
        const earlyProbe = await probeLocal(1200);
        if (!earlyProbe.up || !quotaProxyHandle || !isTunnelChildAlive()) {
          const owners = await listListenersOn3001();
          const blockedEarly = (owners || []).filter((o) => {
            if (!o || !o.pid) return false;
            if (o.pid === process.pid) return false;
            if (localChild && o.pid === localChild.pid) return false;
            if (tunnelChild && o.pid === tunnelChild.pid) return false;
            return true;
          });
          if (blockedEarly.length) {
            steps.push('local_3001_occupied_fast_fail');
            return attachEnsureDiagnostics({
              ok: false,
              error: '本机 3001 被非本工具进程占用',
              steps,
              preferTunnel: true,
              mode: 'vps-tunnel',
              modeLabel: modeLabelOf('vps-tunnel'),
              port3001Occupied: true,
              blocked3001: blockedEarly,
            }, {
              localDisks,
              port3001Occupied: true,
              blocked3001: blockedEarly,
              source: 'ensureReady:early-3001',
            });
          }
        }
      } catch { /* ignore early probe errors; fall through to normal path */ }
    }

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
      const remoteBlob = String((remoteResult && (remoteResult.detail || remoteResult.output)) || '');
      if (/ENOSPC|No space left on device/i.test(remoteBlob) || remoteResult && remoteResult.diskFull) {
        return attachEnsureDiagnostics({
          ok: false,
          error: '远端磁盘已满',
          steps,
          remoteNote: remoteBlob.slice(0, 1800),
          cloudOnboarding: remoteResult.cloudOnboarding || null,
          remoteMeta: remoteResult.remoteMeta || lastRemoteMeta,
          preferTunnel: true,
          mode: 'vps-tunnel',
          modeLabel: modeLabelOf('vps-tunnel'),
        }, { diskFull: true, localDisks });
      }
      if (remoteResult && remoteResult.ok === false && remoteResult.fatal) {
        return attachEnsureDiagnostics({
          ok: false,
          error: remoteResult.detail || '远端 CloudCLI 启动失败',
          steps,
          cloudOnboarding: remoteResult.cloudOnboarding || null,
          remoteMeta: remoteResult.remoteMeta || lastRemoteMeta,
          remoteNote: remoteResult.detail || null,
          preferTunnel: true,
          mode: 'vps-tunnel',
          modeLabel: modeLabelOf('vps-tunnel'),
        }, {
          localDisks,
          notInstalled: /not installed|CLOUDCLI_NEED|Cannot find module|command not found|No such file[^\r\n]*takt-cloudcli-start|未安装/i.test(remoteBlob),
          sshFailed: /SSH|Permission denied|secret_missing|认证/i.test(remoteBlob),
          diskFull: !!(remoteResult && remoteResult.diskFull),
        });
      }
    }

    const desiredRemotePort = Number(remoteResult && remoteResult.remotePort) || boundRemotePort || DEFAULT_REMOTE_CLOUDCLI_PORT;
    if (isTunnelChildAlive() && boundTunnelPort && boundRemotePort === desiredRemotePort && quotaProxyHandle) {
      const live = await probeUrl(healthUrl(boundTunnelPort), 3500);
      if (live.up) {
        steps.push('vps_tunnel_already');
        lastMode = 'vps-tunnel';
        clearLastEnsureDiag();
        if (!ctx.fromWatchdog) startCloudcliTunnelWatchdog(ctx);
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
      clearLastEnsureDiag();
      if (!ctx.fromWatchdog) startCloudcliTunnelWatchdog(ctx);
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
    const tunBlob = `${tun.error || ''}\n${tun.remoteNote || ''}\n${tun.logTail || ''}`;
    const tunInstallBlob = `${tun.remoteNote || ''}\n${tun.logTail || ''}`;
    const realMissingInstall = /not installed|CLOUDCLI_NEED|Cannot find module|command not found|No such file[^\r\n]*takt-cloudcli-start|未安装/i;
    return attachEnsureDiagnostics({
      ok: false,
      error: tun.error || '无法建立 VPS CloudCLI SSH 隧道',
      steps,
      remoteNote: tun.remoteNote,
      cloudOnboarding: tun.cloudOnboarding || (remoteResult && remoteResult.cloudOnboarding) || null,
      remoteMeta: tun.remoteMeta || (remoteResult && remoteResult.remoteMeta) || lastRemoteMeta,
      preferTunnel: true,
      mode: 'vps-tunnel',
      modeLabel: modeLabelOf('vps-tunnel'),
      logTail: tun.logTail,
      ...tun,
    }, {
      localDisks,
      sshFailed: /无法准备 SSH|Permission denied|secret_missing|host not trusted|ECONNREFUSED|Connection timed out/i.test(tunBlob),
      // Never scan tun.error — it may contain self-referential install hints.
      notInstalled: tun.remoteOk !== true && realMissingInstall.test(tunInstallBlob),
      remotePortDown: !(tun.port3001Occupied || (tun.blocked3001 && tun.blocked3001.length)),
      timeout: /timeout|ETIMEDOUT|超时/i.test(tunBlob),
      diskFull: /ENOSPC|No space left/i.test(tunBlob),
      port3001Occupied: !!(tun.port3001Occupied || (tun.blocked3001 && tun.blocked3001.length)),
      blocked3001: tun.blocked3001,
    });
  }

  // —— Local path ——
  let probe = await probeLocal(900);
  if (probe.up) {
    steps.push('already_up');
    lastMode = lastMode || 'local';
    clearLastEnsureDiag();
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
    clearLastEnsureDiag();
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
    return attachEnsureDiagnostics({
      ok: false,
      error: local.error || lastStartError || 'CloudCLI 未就绪',
      steps,
      preferTunnel: false,
      fallbackUrl: null,
    }, { localDisks, notInstalled: !!local.needInstall });
  }

  if (!wantsVpsConnection(conn, ctx.route)) {
    return attachEnsureDiagnostics({
      ok: false,
      error: (local.error || lastStartError || '本机 CloudCLI 不可用') +
        '；且没有 SSH 连接信息，无法一键隧道。请先完成云桥台配置，或手动启动远端 CloudCLI。',
      steps,
      preferTunnel: true,
      localError: local.error,
    }, { localDisks, notInstalled: true });
  }

  steps.push('try_tunnel');
  cloudcliTunnelWanted = true;
  const tun = await startTunnel({
    connection: conn,
    sshExec: ctx.sshExec,
    remoteStartCmd: ctx.remoteStartCmd,
  });
  if (tun.ok) {
    steps.push('tunnel_ok');
    clearLastEnsureDiag();
    if (!ctx.fromWatchdog) startCloudcliTunnelWatchdog(ctx);
    const auth = await probeAuth();
    try {
      require('../../server/claude-models-filter')
        .getSupportedModelsCached({ vpsWizard: require('../../server/vps-wizard') })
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

  return attachEnsureDiagnostics({
    ok: false,
    error: tun.error || '无法通过本机或隧道拉起 CloudCLI',
    steps,
    localError: local.error || null,
    remoteNote: tun.remoteNote,
    preferTunnel: true,
    logTail: tun.logTail,
    ...tun,
  }, {
    localDisks,
    remotePortDown: !(tun.port3001Occupied || (tun.blocked3001 && tun.blocked3001.length)),
    sshFailed: /无法准备 SSH|Permission denied|secret_missing/i.test(String(tun.error || '')),
    port3001Occupied: !!(tun.port3001Occupied || (tun.blocked3001 && tun.blocked3001.length)),
    blocked3001: tun.blocked3001,
  });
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
    clearLastEnsureDiag();
  }
  const modeLabel = staleLocalOnVps
    ? '本机（占用 3001，非当前 VPS 隧道）'
    : modeLabelOf(mode);
  const out = {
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
      ? '已配置 VPS：一键就绪走远端 CloudCLI + SSH 隧道（mode=vps-tunnel）。本机 3001 必须空闲；被非本工具占用时返回 LOCAL_PORT_3001_OCCUPIED，不静默改绑随机端口。'
      : 'CloudCLI 为第三方 AGPL；云桥台只做独立进程/隧道接入，不内嵌其源码。工作台主交互以 CloudCLI UI 为准。',
    hints: {
      install: `cd "${RUNTIME_DIR}" && npm install @cloudcli-ai/cloudcli`,
      run: '由 /api/cloudcli/ensure 一键就绪（本机或 VPS 隧道）',
      tunnel: hints.cloudcliForward || null,
      remoteStart: hints.cloudcliStartRemote || null,
      open: url,
      repo: 'https://github.com/siteboon/claudecodeui',
      connectionHost: vpsConfigured ? conn.host : null,
    },
  };
  if (!up && lastEnsureDiag) {
    out.errorCode = lastEnsureDiag.errorCode || 'CLOUDCLI_DOWN';
    out.reason = lastEnsureDiag.reason || lastStartError || 'CloudCLI 未就绪';
    out.fixSteps = Array.isArray(lastEnsureDiag.fixSteps) ? lastEnsureDiag.fixSteps : [];
    out.evidence = lastEnsureDiag.evidence || '—';
    out.lastEnsureDiag = lastEnsureDiag;
  }
  return out;
}

function getBridgeHealth() {
  let mcp = {
    tunnelAlive: false,
    localPort: null,
    localHealthy: mcpLocalHealthOk,
    remoteHealthy: mcpRemoteProbeOk,
    lastProbeMs: mcpRemoteProbeMs != null ? mcpRemoteProbeMs : mcpLocalHealthMs,
    lastProbeAt: mcpLastProbeAt,
    reconnectCount: mcpReconnectCount,
    error: null,
  };
  try {
    const st = mcpTunnelStatus();
    mcp = {
      tunnelAlive: !!st.active,
      localPort: st.localPort == null ? null : st.localPort,
      localHealthy: mcpLocalHealthOk,
      remoteHealthy: mcpRemoteProbeOk,
      lastProbeMs: mcpRemoteProbeMs != null ? mcpRemoteProbeMs : mcpLocalHealthMs,
      lastProbeAt: mcpLastProbeAt,
      reconnectCount: mcpReconnectCount,
      error: st.error || null,
    };
  } catch { /* status helpers stay optional for the health snapshot */ }
  let activeCount = 0;
  let chatsAlive = false;
  let chatsReconnecting = false;
  let chatsLastError = '';
  for (const ent of chatsTunnelByNode.values()) {
    if (!ent || ent.wanted === false) continue;
    if (isChildProcessAlive(ent.child)) {
      activeCount += 1;
      chatsAlive = true;
    }
    if (ent.reconnecting) chatsReconnecting = true;
    if (ent.lastError) chatsLastError = String(ent.lastError);
  }
  return {
    ok: true,
    at: new Date().toISOString(),
    mode: lastMode,
    tunnel: {
      alive: isTunnelChildAlive(),
      reconnecting: !!cloudcliTunnelReconnecting,
      rawPort: rawTunnelPort,
      remotePort: boundRemotePort,
      publicPort: boundTunnelPort,
      consecutiveFails: cloudcliWatchdogConsecutiveFails,
      reconnectCount: cloudcliTunnelReconnectCount,
      lastProbeMs: cloudcliLastProbeMs,
      lastProbeAt: cloudcliLastProbeAt,
      lastProbeOk: cloudcliLastProbeOk,
      lastReconnectAt: cloudcliLastReconnectAt,
      lastError: lastStartError || null,
    },
    mcp,
    chats: {
      tunnelAlive: chatsAlive,
      activeCount,
      reconnecting: chatsReconnecting,
      lastError: chatsLastError || null,
    },
  };
}

function _testWatchdogConfig() {
  return {
    probeTimeoutMs: WATCHDOG_PROBE_TIMEOUT_MS,
    failThreshold: WATCHDOG_FAIL_THRESHOLD,
    pollOkMs: WATCHDOG_POLL_OK_MS,
    retryFailMs: WATCHDOG_RETRY_FAIL_MS,
    mcpForwardRetryMs: MCP_FORWARD_RETRY_MS,
    mcpForwardBackoffFloorMs: 5000,
    mcpForwardBackoffCapMs: 20000,
    chatsSafetyMs: CHATS_SAFETY_MS,
  };
}

function _testSetWatchdogProbe(fn) {
  watchdogProbeOverride = typeof fn === 'function' ? fn : null;
}

function _testSetEnsureReady(fn) {
  ensureReadyOverride = typeof fn === 'function' ? fn : null;
}

function _testClearWatchdogTimer() {
  if (cloudcliWatchdogTimer) {
    try { clearTimeout(cloudcliWatchdogTimer); } catch { /* ignore */ }
  }
  cloudcliWatchdogTimer = null;
}

function _testArmWatchdog(opts = {}) {
  cloudcliTunnelWanted = true;
  cloudcliWatchdogBusy = false;
  cloudcliWatchdogOpts = opts.ctx || {};
  if (opts.reset) {
    cloudcliWatchdogConsecutiveFails = 0;
    cloudcliTunnelReconnectCount = 0;
    cloudcliLastReconnectAt = null;
    cloudcliTunnelReconnecting = false;
    cloudcliLastProbeMs = null;
    cloudcliLastProbeAt = null;
    cloudcliLastProbeOk = null;
    cloudcliWatchdogBackoffMs = WATCHDOG_POLL_OK_MS;
  }
  if (opts.childAlive) {
    tunnelChild = {
      pid: 2147483000,
      killed: false,
      exitCode: null,
      kill() { this.killed = true; this.pid = 0; },
      unref() {},
    };
  } else {
    tunnelChild = null;
  }
  quotaProxyHandle = opts.proxyListening
    ? { server: { listening: true }, bindHost: '127.0.0.1', setUpstreamPort() {} }
    : null;
  boundTunnelPort = opts.port == null ? 3001 : opts.port;
  _testClearWatchdogTimer();
}

function _testRunWatchdogTick() {
  return runCloudcliTunnelWatchdogTick();
}

function _testWatchdogSnapshot() {
  return {
    consecutiveFails: cloudcliWatchdogConsecutiveFails,
    reconnectCount: cloudcliTunnelReconnectCount,
    reconnecting: cloudcliTunnelReconnecting,
    backoffMs: cloudcliWatchdogBackoffMs,
    lastProbeMs: cloudcliLastProbeMs,
    lastProbeOk: cloudcliLastProbeOk,
    wanted: cloudcliTunnelWanted,
  };
}

function _testShutdownWatchdog() {
  cloudcliTunnelWanted = false;
  _testClearWatchdogTimer();
  watchdogProbeOverride = null;
  ensureReadyOverride = null;
  cloudcliWatchdogBusy = false;
  tunnelChild = null;
  quotaProxyHandle = null;
  boundTunnelPort = null;
}

function _testBumpMcpBackoff(current, forwardFailed) {
  return bumpMcpBackoff(current, !!forwardFailed);
}

function _testSetRemoteFreePort(fn) {
  remoteFreePortOverride = typeof fn === 'function' ? fn : null;
}

function _testSetMcpLocalProbe(fn) {
  mcpLocalProbeOverride = typeof fn === 'function' ? fn : null;
}

function _testSetMcpRemoteProbe(fn) {
  mcpRemoteProbeOverride = typeof fn === 'function' ? fn : null;
}

function _testSetMcpSpawnReverse(fn) {
  mcpSpawnReverseOverride = typeof fn === 'function' ? fn : null;
}

function _testArmMcpHealth(opts = {}) {
  mcpReconnectStopped = false;
  mcpTunnelWanted = true;
  mcpReconnectOpts = opts.ctx || {
    connection: { host: '127.0.0.1', user: 'dev', port: 22 },
    mcpPort: opts.mcpPort || 18765,
  };
  mcpTunnelPort = opts.mcpPort || 18765;
  if (opts.reset) {
    resetMcpHealthState({ resetCount: true });
    mcpTunnelError = '';
  }
  if (opts.childAlive) {
    mcpTunnelChild = {
      pid: 2147483002,
      killed: false,
      exitCode: null,
      on() {},
      kill() { this.killed = true; this.pid = 0; },
      unref() {},
    };
  } else if (opts.childAlive === false) {
    mcpTunnelChild = null;
  }
}

function _testRunMcpHealthTick(opts = {}) {
  return runMcpHealthProbeTick(opts);
}

function _testMcpHealthSnapshot() {
  return {
    tunnelAlive: isMcpTunnelAlive(),
    localHealthy: mcpLocalHealthOk,
    localHealthMs: mcpLocalHealthMs,
    remoteHealthy: mcpRemoteProbeOk,
    remoteProbeMs: mcpRemoteProbeMs,
    lastProbeAt: mcpLastProbeAt,
    remoteConsecutiveFails: mcpRemoteConsecutiveFails,
    reconnectCount: mcpReconnectCount,
    error: mcpTunnelError || null,
  };
}

function _testResetMcpHealth() {
  stopMcpReconnectWatchdog();
  resetMcpHealthState({ resetCount: true });
  mcpTunnelChild = null;
  mcpTunnelError = '';
  remoteFreePortOverride = null;
  mcpLocalProbeOverride = null;
  mcpRemoteProbeOverride = null;
  mcpSpawnReverseOverride = null;
}

function _testSeedChatsExit(opts = {}) {
  const node = opts.node || { id: 'node-1' };
  const key = chatsTunnelNodeKey(node.id);
  const prev = chatsTunnelByNode.get(key);
  const ent = prev || {
    node,
    port: Number(opts.port) || 18770,
    opts: {},
    child: null,
    logPath: '',
    wanted: true,
    backoffMs: 2000,
    reconnectTimer: null,
    reconnecting: false,
    lastError: '',
    testHold: true,
  };
  ent.node = node;
  ent.port = Number(opts.port || ent.port) || 18770;
  ent.wanted = true;
  ent.testHold = true;
  ent.child = {
    pid: 2147483001,
    killed: false,
    exitCode: null,
    kill() { this.killed = true; },
  };
  if (opts.logPath != null) ent.logPath = opts.logPath;
  if (opts.lastError != null) ent.lastError = opts.lastError;
  if (opts.backoffMs != null) ent.backoffMs = opts.backoffMs;
  if (ent.reconnectTimer) {
    try { clearTimeout(ent.reconnectTimer); } catch { /* ignore */ }
    ent.reconnectTimer = null;
  }
  chatsTunnelByNode.set(key, ent);
  scheduleChatsReconnect(ent, opts.reason || 'exit');
  return {
    delay: ent.lastScheduledDelayMs,
    backoffMs: ent.backoffMs,
    wanted: ent.wanted,
    timer: !!ent.reconnectTimer,
    lastError: ent.lastError || '',
  };
}

function _testStopChatsForTest(nodeId) {
  const key = chatsTunnelNodeKey(nodeId);
  const ent = chatsTunnelByNode.get(key);
  if (!ent) return { ok: true, missing: true };
  ent.wanted = false;
  ent.reconnecting = false;
  if (ent.reconnectTimer) {
    try { clearTimeout(ent.reconnectTimer); } catch { /* ignore */ }
    ent.reconnectTimer = null;
  }
  ent.child = null;
  chatsTunnelByNode.delete(key);
  if (chatsTunnelByNode.size === 0) stopChatsSafetyTimer();
  return { ok: true, wanted: false };
}

module.exports = {
  CLOUDCLI_URL,
  RUNTIME_DIR,
  probeLocal,
  probeAuth,
  startLocal,
  startTunnel,
  ensureMcpReverseTunnel,
  ensureMcpTunnelReady,
  mcpTunnelStatus,
  stopMcpReverseTunnel,
  stopMcpReverseTunnelAsync,
  resolveChatsTunnelConn,
  buildChatsTunnelArgs,
  ensureChatsReverseTunnel,
  stopChatsReverseTunnel,
  stopChatsReverseTunnelAsync,
  startMcpReconnectWatchdog,
  stopMcpReconnectWatchdog,
  armSchemeAMcpTunnelReconnect,
  scheduleMcpFastReconnect,
  ensureSshReverseBridge,
  sshBridgeStatus,
  stopSshReverseBridge,
  stopManagedProcesses,
  ensureReady,
  classifyCloudcliEnsureFailure,
  attachEnsureDiagnostics,
  redactEnsureEvidence,
  setLastEnsureDiag,
  clearLastEnsureDiag,
  getLastEnsureDiag,
  startCloudcliTunnelWatchdog,
  stopCloudcliTunnelWatchdog,
  status,
  localBinCandidates,
  writeWorkdirHint,
  readWorkdirHint,
  freeLocalPort3001ForVpsTunnel,
  listListenersOn3001,
  wantsVpsConnection,
  modeLabelOf,
  findFreeLoopbackPort,
  tunnelUrl,
  healthUrl,
  getBridgeHealth,
  setRemoteAccessBind,
  getProxyBindInfo,
  resolveBindHostFromPrefs,
  _testWatchdogConfig,
  _testSetWatchdogProbe,
  _testSetEnsureReady,
  _testClearWatchdogTimer,
  _testArmWatchdog,
  _testRunWatchdogTick,
  _testWatchdogSnapshot,
  _testShutdownWatchdog,
  _testBumpMcpBackoff,
  _testSetRemoteFreePort,
  _testSetMcpLocalProbe,
  _testSetMcpRemoteProbe,
  _testSetMcpSpawnReverse,
  _testArmMcpHealth,
  _testRunMcpHealthTick,
  _testMcpHealthSnapshot,
  _testResetMcpHealth,
  _testSeedChatsExit,
  _testStopChatsForTest,
};
