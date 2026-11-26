'use strict';
/**
 * VPS public direct access for CloudCLI (optional, default off).
 * - Uploads server/vps-public-proxy.js to ~/.takt/cloudcli/ on the VPS and runs it
 *   behind a self-signed TLS cert (openssl, 365 days, reused).
 * - Keeps ssh -R 127.0.0.1:18766 → always-on UI server :3080 (token-checked media routes),
 *   so phone browsers can stream desktop media even when CloudCLI :3001 is not open.
 *   Media never touches VPS disk.
 * - Disabling kills the VPS listener (pid file), removes its env, and stops the local tunnel.
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const mediaAuth = require('./media-auth');

const VPS_DIR_SH = '"$HOME/.takt/cloudcli"';
const VPS_PROXY_FILE = 'vps-public-proxy.js';
const VPS_ENV_FILE = 'vps-public-proxy.env';
const VPS_PID_FILE = 'vps-public-proxy.pid';
const VPS_MEDIA_PORT = 18766;
const DEFAULT_PORT = 31443;
const LOCAL_PROXY_SRC = path.join(__dirname, VPS_PROXY_FILE);

let _tunnelChild = null;
let _tunnelWanted = false;
let _tunnelRestartTimer = null;
let _tunnelBackoffMs = 5000;
let _tunnelLastError = '';
let _bridgeServer = null;
let _bridgePort = 0;
let _bridgeToken = null;
let _lastRemote = null;

function reservedPort(p) {
  return p === VPS_MEDIA_PORT || (p >= 3100 && p <= 3115) || p === 22;
}

function normalizePort(raw) {
  const p = Number(raw);
  if (!Number.isInteger(p) || p < 1024 || p > 65535 || reservedPort(p)) return DEFAULT_PORT;
  return p;
}

function normalizeVpsDirectAccess(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: src.enabled === true,
    port: normalizePort(src.port),
    acked: src.acked === true,
  };
}

/** Per-process random secret shared only with the VPS proxy (600 env, deleted after start). */
function getBridgeToken() {
  if (!_bridgeToken) _bridgeToken = crypto.randomBytes(32).toString('hex');
  return _bridgeToken;
}

function isBridgePath(urlPath) {
  const p = String(urlPath || '').split('?')[0];
  return p === '/__takt_local_media__'
    || p === '/__takt/local-media.js'
    || p === '/__takt_local_media_ui.js'
    || p === '/__takt/quota-widget.js'
    || p === '/__takt/claude-usage'
    || p === '/__takt/reset-cards'
    || p === '/__takt/check-reset-cards';
}

function resolveUiPort(ctx) {
  try {
    const p = typeof ctx.getUiPort === 'function' ? Number(ctx.getUiPort()) : 0;
    if (Number.isInteger(p) && p > 0) return p;
  } catch { /* */ }
  try {
    const n = Number(process.env.CLAUDEBRIDGE_PORT || process.env.TAKT_PORT || process.env.PORT || 0);
    if (Number.isInteger(n) && n > 0) return n;
  } catch { /* */ }
  return 3080;
}

/**
 * Legacy local hop (tests / optional). Prefer tunneling straight to UI :3080 so media
 * works even when CloudCLI quota proxy (:3001) is not running.
 */
function startLocalBridge(opts = {}) {
  if (_bridgeServer && _bridgeServer.listening) return Promise.resolve(_bridgePort);
  const token = getBridgeToken();
  const resolvePort = typeof opts.getProxyPort === 'function'
    ? opts.getProxyPort
    : () => resolveUiPort(opts);
  const srv = http.createServer((req, res) => {
    const deny = (status, error) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error }));
    };
    if (!mediaAuth.hasValidBridgeToken(req, token)) return deny(403, 'bridge token required');
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405, 'method not allowed');
    if (!isBridgePath(req.url)) return deny(404, 'not a media path');
    const port = resolvePort();
    if (!port) return deny(503, 'ui server port missing');
    const headers = { ...req.headers, host: `127.0.0.1:${port}` };
    delete headers.cookie;
    delete headers.authorization;
    delete headers.connection;
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers, agent: false }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) deny(502, 'local proxy error');
      else res.end();
    });
    req.pipe(up);
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      _bridgeServer = srv;
      _bridgePort = srv.address().port;
      resolve(_bridgePort);
    });
  });
}

function stopLocalBridge() {
  if (_bridgeServer) {
    try { _bridgeServer.close(); } catch { /* */ }
  }
  _bridgeServer = null;
  // Keep _bridgePort as last forward target (uiPort) for status; clear only when stopping tunnel.
}

function resolveConn(vpsWizard) {
  const st = (vpsWizard && vpsWizard.loadState && vpsWizard.loadState()) || {};
  const conn = st.connection || {};
  if (!conn.host || !conn.user) throw new Error('尚未配置 VPS 连接，请先完成配置向导');
  return { conn, state: st };
}

const REMOTE_NODE_SH = [
  'NODE_BIN=""',
  'for n in "$HOME/.takt/tools/node/bin/node" "$(command -v node 2>/dev/null || true)" /usr/local/bin/node /usr/bin/node; do',
  '  if [ -n "$n" ] && [ -x "$n" ]; then NODE_BIN="$n"; break; fi',
  'done',
].join('\n');

const REMOTE_STOP_SH = [
  `D=${VPS_DIR_SH}`,
  `if [ -f "$D/${VPS_PID_FILE}" ]; then`,
  `  P=$(cat "$D/${VPS_PID_FILE}" 2>/dev/null)`,
  '  if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then kill "$P" 2>/dev/null; sleep 0.3; kill -9 "$P" 2>/dev/null || true; fi',
  `  rm -f "$D/${VPS_PID_FILE}"`,
  'fi',
  `rm -f "$D/${VPS_ENV_FILE}"`,
].join('\n');

function buildDeployScript({ port, upstreamPort, bridgeToken, cookieSecret }) {
  const scriptB64 = fs.readFileSync(LOCAL_PROXY_SRC).toString('base64');
  const envB64 = Buffer.from([
    `LISTEN_PORT=${port}`,
    `UPSTREAM_PORT=${upstreamPort}`,
    `MEDIA_PORT=${VPS_MEDIA_PORT}`,
    `BRIDGE_TOKEN=${bridgeToken}`,
    `COOKIE_SECRET=${cookieSecret}`,
  ].join('\n') + '\n', 'utf8').toString('base64');
  return [
    'set -u',
    'umask 077',
    REMOTE_NODE_SH,
    '[ -n "$NODE_BIN" ] || { echo TAKT_ERR=NODE_MISSING; exit 0; }',
    'command -v openssl >/dev/null 2>&1 || { echo TAKT_ERR=OPENSSL_MISSING; exit 0; }',
    `D=${VPS_DIR_SH}`,
    'mkdir -p "$D" && chmod 700 "$D"',
    'cd "$D" || { echo TAKT_ERR=DIR; exit 0; }',
    'if [ ! -s tls.key ] || [ ! -s tls.crt ] || ! openssl x509 -checkend 86400 -noout -in tls.crt >/dev/null 2>&1; then',
    '  openssl req -x509 -newkey rsa:2048 -nodes -keyout tls.key -out tls.crt -days 365 -subj "/CN=takt-cloudcli-direct" >/dev/null 2>&1 || { echo TAKT_ERR=TLS; exit 0; }',
    '  chmod 600 tls.key tls.crt',
    'fi',
    REMOTE_STOP_SH,
    `printf '%s' '${scriptB64}' | base64 -d > "$D/${VPS_PROXY_FILE}"`,
    `printf '%s' '${envB64}' | base64 -d > "$D/${VPS_ENV_FILE}"`,
    `chmod 600 "$D/${VPS_ENV_FILE}" "$D/${VPS_PROXY_FILE}"`,
    `nohup "$NODE_BIN" "$D/${VPS_PROXY_FILE}" >"$D/vps-public-proxy.log" 2>&1 </dev/null &`,
    `echo $! > "$D/${VPS_PID_FILE}"`,
    'sleep 1.2',
    `P=$(cat "$D/${VPS_PID_FILE}")`,
    'if kill -0 "$P" 2>/dev/null; then echo TAKT_OK=1; else echo TAKT_ERR=START; fi',
    `tail -n 5 "$D/vps-public-proxy.log" 2>/dev/null | sed 's/^/LOG: /'`,
  ].join('\n');
}

async function deployRemote(sshExec, conn, opts) {
  const res = await sshExec.execCommand(conn, buildDeployScript(opts), { timeoutMs: 90000 });
  const out = String(res.stdout || '');
  if (/TAKT_OK=1/.test(out)) return { ok: true, log: out.split('\n').filter((l) => l.startsWith('LOG: ')).join('\n') };
  const code = (out.match(/TAKT_ERR=(\w+)/) || [])[1] || 'SSH';
  const hints = {
    NODE_MISSING: 'VPS 上找不到 node，请先完成 CloudCLI 安装',
    OPENSSL_MISSING: 'VPS 上缺少 openssl，无法生成自签证书（apt install openssl）',
    TLS: 'VPS 自签证书生成失败',
    DIR: 'VPS 目录 ~/.takt/cloudcli 不可写',
    START: 'VPS 公网反代启动失败（端口可能被占用）',
    SSH: 'SSH 执行失败',
  };
  const tail = (out.split('\n').filter((l) => l.startsWith('LOG: ')).join(' ') || String(res.stderr || '')).slice(0, 300);
  throw new Error(`${hints[code] || code}${tail ? '：' + tail : ''}`);
}

async function stopRemote(sshExec, conn) {
  try {
    await sshExec.execCommand(conn, REMOTE_STOP_SH + '\necho TAKT_STOPPED=1', { timeoutMs: 20000 });
  } catch { /* best effort */ }
}

function killTunnelChild() {
  if (_tunnelRestartTimer) {
    clearTimeout(_tunnelRestartTimer);
    _tunnelRestartTimer = null;
  }
  const c = _tunnelChild;
  _tunnelChild = null;
  if (c) {
    try { c.kill(); } catch { /* */ }
  }
}

function stopLocalTunnel() {
  _tunnelWanted = false;
  killTunnelChild();
  stopLocalBridge();
  _bridgePort = 0;
}

async function spawnTunnel(conn, sshExec, uiPort) {
  const platform = require('./platform');
  const ssh = platform.findSsh() || 'ssh';
  const target = Number(uiPort) || _bridgePort;
  if (!target) throw new Error('uiPort missing for media reverse tunnel');
  _bridgePort = target;
  const forward = `127.0.0.1:${VPS_MEDIA_PORT}:127.0.0.1:${target}`;
  const args = sshExec.nativeArgs(conn, {
    extraArgs: [
      '-N',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'TCPKeepAlive=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=4',
      '-R', forward,
    ],
  });
  const env = await sshExec.nativeEnv(conn);
  const child = spawn(ssh, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let errBuf = '';
  if (child.stderr) child.stderr.on('data', (d) => { errBuf = (errBuf + d.toString()).slice(-400); });
  child.on('error', (e) => { _tunnelLastError = String(e && e.message ? e.message : e); });
  child.on('exit', (code) => {
    if (_tunnelChild !== child) return;
    _tunnelChild = null;
    _tunnelLastError = `媒体反向隧道退出 (code=${code})${errBuf ? '：' + errBuf.trim().slice(-200) : ''}`;
    if (!_tunnelWanted) return;
    _tunnelRestartTimer = setTimeout(() => {
      _tunnelRestartTimer = null;
      if (_tunnelWanted && !_tunnelChild) {
        spawnTunnel(conn, sshExec, target).catch((e) => { _tunnelLastError = String(e.message || e); });
      }
    }, _tunnelBackoffMs);
    if (_tunnelRestartTimer.unref) _tunnelRestartTimer.unref();
    _tunnelBackoffMs = Math.min(_tunnelBackoffMs * 2, 60000);
  });
  _tunnelChild = child;
  setTimeout(() => { if (_tunnelChild === child) _tunnelBackoffMs = 5000; }, 30000).unref();
  return child;
}

/** Reverse tunnel lands on always-on UI :3080 (not CloudCLI :3001). */
async function startLocalTunnel({ conn, sshExec, uiPort }) {
  killTunnelChild();
  stopLocalBridge();
  const target = Number(uiPort) || 3080;
  _bridgePort = target;
  _tunnelWanted = true;
  _tunnelLastError = '';
  _tunnelBackoffMs = 5000;
  const child = await spawnTunnel(conn, sshExec, target);
  return { ok: true, pid: child.pid || null, uiPort: target };
}

function resolveUpstreamPort(ctx) {
  try {
    const p = typeof ctx.getUpstreamPort === 'function' ? Number(ctx.getUpstreamPort()) : 0;
    if (Number.isInteger(p) && p > 0) return p;
  } catch { /* */ }
  try {
    return Number(require('./env-desktop').TAKT_REMOTE_CLOUDCLI_PORT) || 3101;
  } catch {
    return 3101;
  }
}

/** Token for media bridge; null while public direct is off so no header can unlock media. */
function getActiveBridgeToken() {
  return _tunnelWanted ? getBridgeToken() : null;
}

async function probeRemoteAlive(sshExec, conn) {
  const sh = [
    `D=${VPS_DIR_SH}`,
    `if [ -f "$D/${VPS_PID_FILE}" ]; then`,
    `  P=$(cat "$D/${VPS_PID_FILE}" 2>/dev/null)`,
    '  if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then echo TAKT_ALIVE=1; else echo TAKT_ALIVE=0; fi',
    'else echo TAKT_ALIVE=0; fi',
  ].join('\n');
  try {
    const res = await sshExec.execCommand(conn, sh, { timeoutMs: 15000 });
    return /TAKT_ALIVE=1/.test(String(res.stdout || ''));
  } catch {
    return false;
  }
}

function getStatus(ctx = {}) {
  const uiPrefs = ctx.uiPrefs || require('./ui-prefs');
  const vd = normalizeVpsDirectAccess(uiPrefs.load().vpsDirectAccess || {});
  let vpsIp = '';
  try {
    vpsIp = String(resolveConn(ctx.vpsWizard || require('./vps-wizard')).conn.host || '').trim();
  } catch { /* not configured */ }
  const uiPort = resolveUiPort(ctx);
  return {
    ok: true,
    enabled: vd.enabled,
    acked: vd.acked,
    port: vd.port,
    defaultPort: DEFAULT_PORT,
    vpsIp: vpsIp || null,
    url: vd.enabled && vpsIp ? `https://${vpsIp.includes(':') ? `[${vpsIp}]` : vpsIp}:${vd.port}/` : null,
    tunnelAlive: !!_tunnelChild,
    tunnelError: _tunnelChild ? '' : _tunnelLastError,
    bridgePort: VPS_MEDIA_PORT,
    uiPort,
    mediaTargetPort: _bridgePort || uiPort,
    upstreamPort: _lastRemote ? _lastRemote.upstreamPort : null,
  };
}

async function setEnabled(ctx, { enabled, port, ack }) {
  const uiPrefs = ctx.uiPrefs || require('./ui-prefs');
  const vpsWizard = ctx.vpsWizard || require('./vps-wizard');
  const sshExec = ctx.sshExec || require('./ssh-exec');
  const want = enabled === true;
  if (want && ack !== true) {
    const err = new Error('开启 VPS 公网直连前必须勾选风险确认（ack=true）');
    err.status = 400;
    throw err;
  }
  const raw = Number(port);
  if (port != null && port !== '' && (!Number.isInteger(raw) || raw < 1024 || raw > 65535 || reservedPort(raw))) {
    const err = new Error('端口须为 1024-65535，且不能占用 CloudCLI 3100-3115 或媒体隧道 18766');
    err.status = 400;
    throw err;
  }
  const nextPort = normalizePort(port);

  if (!want) {
    stopLocalTunnel();
    try {
      await stopRemote(sshExec, resolveConn(vpsWizard).conn);
    } catch { /* not configured: nothing to stop */ }
    _lastRemote = null;
    uiPrefs.save({ vpsDirectAccess: { enabled: false, port: nextPort } });
    return { ...getStatus({ uiPrefs, vpsWizard }), note: '已关闭公网直连，并停止 VPS 监听与媒体反向隧道' };
  }

  const { conn } = resolveConn(vpsWizard);
  const upstreamPort = resolveUpstreamPort(ctx);
  const uiPort = resolveUiPort(ctx);
  const cookieSecret = crypto.randomBytes(32).toString('hex');
  // Always mint a fresh bridge token on enable/resume so VPS env matches this process.
  _bridgeToken = crypto.randomBytes(32).toString('hex');
  await deployRemote(sshExec, conn, { port: nextPort, upstreamPort, bridgeToken: getBridgeToken(), cookieSecret });
  _lastRemote = { upstreamPort, port: nextPort, uiPort };
  try {
    await startLocalTunnel({ conn, sshExec, uiPort });
  } catch (e) {
    await stopRemote(sshExec, conn);
    stopLocalTunnel();
    throw new Error('媒体反向隧道启动失败：' + (e && e.message ? e.message : e));
  }
  uiPrefs.save({ vpsDirectAccess: { enabled: true, port: nextPort, acked: true } });
  return {
    ...getStatus({ uiPrefs, vpsWizard, getUiPort: () => uiPort }),
    note: '已开启 VPS 公网直连（自签 HTTPS）。手机首次访问请点「高级 → 继续访问」。',
  };
}

/**
 * Re-establish proxy + tunnel after a desktop restart if prefs say enabled,
 * or if the VPS proxy process is still alive (so media tunnel + bridge token stay in sync).
 */
async function resumeIfEnabled(ctx = {}) {
  const uiPrefs = ctx.uiPrefs || require('./ui-prefs');
  const vpsWizard = ctx.vpsWizard || require('./vps-wizard');
  const sshExec = ctx.sshExec || require('./ssh-exec');
  const vd = normalizeVpsDirectAccess(uiPrefs.load().vpsDirectAccess || {});
  let remoteAlive = false;
  try {
    const { conn } = resolveConn(vpsWizard);
    remoteAlive = await probeRemoteAlive(sshExec, conn);
  } catch { remoteAlive = false; }
  if (!vd.enabled && !remoteAlive) return { ok: true, skipped: true, reason: 'disabled' };
  if (_tunnelChild && _tunnelWanted && vd.enabled) {
    return { ok: true, skipped: true, reason: 'already', ...getStatus(ctx) };
  }
  try {
    // Keep prefs enabled when we only detected a leftover remote proxy.
    if (!vd.enabled && remoteAlive) {
      uiPrefs.save({ vpsDirectAccess: { enabled: true, port: vd.port, acked: true } });
    }
    return await setEnabled(ctx, { enabled: true, port: vd.port, ack: true });
  } catch (e) {
    _tunnelLastError = String(e && e.message ? e.message : e);
    // Never flip enabled→false on resume failure — UI/phone keep expecting the feature.
    return { ok: false, error: _tunnelLastError, enabled: true, tunnelAlive: !!_tunnelChild };
  }
}

process.on('exit', () => {
  _tunnelWanted = false;
  killTunnelChild();
});

module.exports = {
  normalizeVpsDirectAccess,
  getBridgeToken,
  getActiveBridgeToken,
  getStatus,
  setEnabled,
  resumeIfEnabled,
  stopLocalTunnel,
  startLocalBridge,
  stopLocalBridge,
  startLocalTunnel,
  buildDeployScript,
  isBridgePath,
  resolveUiPort,
  probeRemoteAlive,
  VPS_MEDIA_PORT,
  DEFAULT_PORT,
};
