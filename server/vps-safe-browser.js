'use strict';
/**
 * VPS-egress safe browser for https://claude.ai/settings/usage only.
 *
 * - Opens `ssh -N -D 127.0.0.1:<port>` with the same host-key trust, key and
 *   askpass handling as ssh-exec (StrictHostKeyChecking=yes, TAKT known_hosts).
 * - Fail-closed: if the SOCKS5 listener is not ready / does not speak SOCKS5
 *   within 8s, or ssh exits early, ssh is killed and NO browser is launched.
 * - Launches a local Chromium-family browser with an isolated profile, all
 *   traffic through the SOCKS5 tunnel, local DNS disabled, WebRTC pinned to proxy,
 *   en-US locale and TZ=UTC.
 * - Target URL is hard-coded; callers cannot pass an arbitrary URL.
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const cfg = require('../config');

const TARGET_URL = 'https://claude.ai/settings/usage';
const PROFILE_DIR = path.join(cfg.TAKT_HOME, 'vps-safe-browser-profile');
const READY_TIMEOUT_MS = 8000;

let socksChild = null;
let socksPort = null;
let socksConnKey = '';
let socksStartedAt = null;
let lastPort = null;
let lastError = '';
let lastLaunch = null;

function isAlive(child) {
  return !!(child && child.pid && !child.killed && child.exitCode === null && child.signalCode == null);
}

function killChild(child) {
  if (!child) return;
  try { child.kill(); } catch { /* ignore */ }
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
  } catch { /* ignore */ }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadConnection(deps) {
  const vpsWizard = (deps && deps.vpsWizard) || require('./vps-wizard');
  let conn = null;
  try { conn = (vpsWizard.loadState() || {}).connection || null; } catch { conn = null; }
  if (!conn || !String(conn.host || '').trim()) return null;
  return {
    host: String(conn.host).trim(),
    user: String(conn.user || 'root').trim(),
    port: Number(conn.port) || 22,
    authMethod: conn.authMethod || 'password',
    identityFile: conn.identityFile ? String(conn.identityFile) : '',
    configAlias: conn.configAlias,
  };
}

function connKeyOf(conn) {
  return `${conn.user}@${conn.host}:${conn.port}|${conn.identityFile || ''}`;
}

function listenOnce(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(null));
    srv.listen(port, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function findFreeLoopbackPort(prefer) {
  if (Number.isInteger(prefer) && prefer > 0) {
    const p = await listenOnce(prefer);
    if (p) return p;
  }
  const p = await listenOnce(0);
  if (!p) throw new Error('无法在 127.0.0.1 分配空闲端口');
  return p;
}

/** Connect and perform a no-auth SOCKS5 greeting; resolves true only on 05 00. */
function socks5Handshake(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let done = false;
    const sock = net.connect({ host: '127.0.0.1', port });
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('error', () => finish(false));
    sock.once('connect', () => { sock.write(Buffer.from([0x05, 0x01, 0x00])); });
    sock.once('data', (buf) => finish(buf.length >= 2 && buf[0] === 0x05 && buf[1] === 0x00));
  });
}

function stopSocksTunnel() {
  const had = isAlive(socksChild);
  killChild(socksChild);
  socksChild = null;
  socksPort = null;
  socksConnKey = '';
  socksStartedAt = null;
  return { ok: true, stopped: had };
}

async function ensureSocksTunnel(deps) {
  const conn = loadConnection(deps);
  if (!conn) {
    return { ok: false, error: '尚未配置 VPS 连接（向导未完成），无法建立 VPS 出口隧道，已拒绝打开浏览器。' };
  }
  const key = connKeyOf(conn);
  if (isAlive(socksChild) && socksConnKey === key && socksPort && await socks5Handshake(socksPort)) {
    return { ok: true, reused: true, socksPort, pid: socksChild.pid };
  }
  stopSocksTunnel();

  let trust; let sshExec; let creds; let platform;
  try {
    trust = require('./ssh-trust');
    sshExec = require('./ssh-exec');
    creds = require('./ssh-credentials');
    platform = require('./platform');
  } catch (e) {
    return { ok: false, error: 'SSH 模块加载失败：' + (e && e.message ? e.message : String(e)) };
  }

  try {
    trust.assertHostTrusted(conn.host, conn.port);
  } catch (e) {
    lastError = 'VPS 主机指纹未受信任，已拒绝建立隧道：' + (e && e.message ? e.message : String(e));
    return { ok: false, error: lastError };
  }

  const sshBin = platform.findSsh();
  if (!sshBin) {
    lastError = '未找到本机 ssh 客户端，无法建立 VPS 出口隧道。';
    return { ok: false, error: lastError };
  }

  let env;
  try {
    env = { ...process.env, ...(await sshExec.nativeEnv(conn)) };
  } catch (e) {
    lastError = '无法准备 SSH 凭据：' + (e && e.message ? e.message : String(e));
    return { ok: false, error: lastError };
  }

  const port = await findFreeLoopbackPort(lastPort);
  // Password / encrypted-key sessions need askpass, which BatchMode=yes would disable.
  const interactive = creds.needsInteractiveSecret(conn);
  const args = [
    '-N',
    '-D', `127.0.0.1:${port}`,
    '-o', 'ExitOnForwardFailure=yes',
    ...(interactive ? [] : ['-o', 'BatchMode=yes']),
    ...trust.sshTrustArgs({ batchMode: false }),
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=8',
    '-p', String(conn.port),
  ];
  if (conn.identityFile) args.push('-i', conn.identityFile, '-o', 'IdentitiesOnly=yes');
  args.push(`${conn.user}@${conn.host}`);

  let stderr = '';
  let child;
  try {
    child = spawn(sshBin, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    lastError = 'SSH 隧道启动失败：' + (e && e.message ? e.message : String(e));
    return { ok: false, error: lastError };
  }
  let spawnErr = null;
  child.once('error', (e) => { spawnErr = e; });
  if (child.stderr) {
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
  }

  const deadline = Date.now() + READY_TIMEOUT_MS;
  let ready = false;
  while (Date.now() < deadline) {
    if (spawnErr || !isAlive(child)) break;
    if (await socks5Handshake(port, 800)) { ready = true; break; }
    await sleep(250);
  }

  if (!ready) {
    const exited = !isAlive(child);
    killChild(child);
    const tail = creds.redact(String(stderr || '').trim()).split(/\r?\n/).filter(Boolean).slice(-2).join(' ');
    lastError = (exited ? 'VPS SOCKS5 隧道提前退出' : `VPS SOCKS5 隧道 ${READY_TIMEOUT_MS / 1000} 秒内未就绪`)
      + '，已终止 SSH 并拒绝打开浏览器（不会降级为本机直连）。'
      + (spawnErr ? ` ${spawnErr.message}` : '')
      + (tail ? ` SSH 输出：${tail}` : '');
    return { ok: false, error: lastError };
  }

  socksChild = child;
  socksPort = port;
  lastPort = port;
  socksConnKey = key;
  socksStartedAt = new Date().toISOString();
  lastError = '';
  child.once('exit', (code) => {
    if (socksChild !== child) return;
    socksChild = null;
    socksPort = null;
    socksConnKey = '';
    socksStartedAt = null;
    lastError = `VPS SOCKS5 隧道已退出 (code=${code})`;
  });
  return { ok: true, reused: false, socksPort: port, pid: child.pid };
}

function whichOnPath(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const n of names) {
    for (const d of dirs) {
      const p = path.join(d, n);
      try { if (fs.statSync(p).isFile()) return p; } catch { /* ignore */ }
    }
  }
  return null;
}

function browserCandidates() {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const rel = [
      ['chrome', path.join('Google', 'Chrome', 'Application', 'chrome.exe')],
      ['msedge', path.join('Microsoft', 'Edge', 'Application', 'msedge.exe')],
      ['chromium', path.join('Chromium', 'Application', 'chrome.exe')],
      ['brave', path.join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')],
    ];
    const out = [];
    for (const [name, r] of rel) for (const root of roots) out.push({ name, path: path.join(root, r) });
    return out;
  }
  if (process.platform === 'darwin') {
    return [
      { name: 'chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { name: 'msedge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
      { name: 'chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
      { name: 'brave', path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' },
    ];
  }
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  const found = whichOnPath(names);
  return found ? [{ name: path.basename(found), path: found }] : [];
}

function detectBrowser() {
  for (const c of browserCandidates()) {
    try { if (fs.statSync(c.path).isFile()) return c; } catch { /* ignore */ }
  }
  return null;
}

function buildBrowserArgs(port) {
  return [
    `--user-data-dir=${PROFILE_DIR}`,
    `--proxy-server=socks5://127.0.0.1:${port}`,
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    '--proxy-bypass-list=<-loopback>',
    '--lang=en-US',
    '--accept-lang=en-US,en',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--force-webrtc-ip-handling-policy',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-background-networking',
    '--new-window',
    TARGET_URL,
  ];
}

function getStatus(deps) {
  const conn = loadConnection(deps);
  const browser = detectBrowser();
  const active = isAlive(socksChild);
  return {
    ok: true,
    targetUrl: TARGET_URL,
    vpsConfigured: !!conn,
    tunnel: {
      active,
      pid: active ? socksChild.pid : null,
      socksPort: active ? socksPort : null,
      startedAt: active ? socksStartedAt : null,
      error: lastError || null,
    },
    browser: browser ? { found: true, name: browser.name, path: browser.path } : { found: false, name: null, path: null },
    profileDir: PROFILE_DIR,
    lastLaunch,
  };
}

/**
 * Read-only reset-card inventory via VPS OAuth usage (cedar_ember).
 * Optional mode=browser opens the usage page for human visual verify — never scrapes
 * or bypasses CAPTCHA / login walls.
 *
 * @param {{ vpsWizard?: object, force?: boolean, mode?: 'api'|'browser', getChatsRoot?: function }} [opts]
 */
async function checkResetCards(opts = {}) {
  const claudeUsage = require('./claude-usage');
  const claudeChatsMount = require('./claude-chats-mount');
  const mode = String(opts.mode || 'api').toLowerCase() === 'browser' ? 'browser' : 'api';
  const deps = {
    vpsWizard: opts.vpsWizard || require('./vps-wizard'),
    getChatsRoot: typeof opts.getChatsRoot === 'function'
      ? opts.getChatsRoot
      : () => claudeChatsMount.getChatsRoot(),
  };
  let apiResult;
  try {
    apiResult = await claudeUsage.checkResetCards(deps, { force: opts.force !== false });
  } catch (e) {
    return {
      ok: false,
      resetCard: claudeUsage.emptyResetCard('查询失败：' + (e && e.message ? e.message : String(e))),
      error: e && e.message ? e.message : String(e),
    };
  }
  const resetCard = claudeUsage.normalizeResetCard(apiResult && apiResult.resetCard);
  if (mode === 'browser') {
    // Human-only visual verify through VPS SOCKS; do not claim API scrape success.
    const opened = await openResetUsageBrowser({
      dryRun: false,
      vpsWizard: deps.vpsWizard,
      action: 'inspect',
    });
    const noteParts = [
      resetCard.note || '',
      opened && opened.ok
        ? '已打开 VPS 隔离浏览器供只读核验；若遇登录墙或人机验证请人工处理，本程序不会绕过。'
        : ('隔离浏览器未打开：' + ((opened && opened.error) || '未知原因')),
    ].filter(Boolean);
    return {
      ok: true,
      resetCard: {
        ...resetCard,
        // Keep API count if already checked; never invent browser-scraped counts.
        source: resetCard.checked ? resetCard.source : 'browser',
        note: noteParts.join(' · '),
      },
      browser: opened,
      fetchedAt: (apiResult && apiResult.fetchedAt) || new Date().toISOString(),
    };
  }
  return {
    ok: true,
    resetCard,
    fetchedAt: (apiResult && apiResult.fetchedAt) || new Date().toISOString(),
    source: (apiResult && apiResult.source) || 'unknown',
    oauthNote: (apiResult && apiResult.oauthNote) || '',
  };
}

/**
 * @param {{ dryRun?: boolean, vpsWizard?: object, action?: string }} [opts]
 */
async function openResetUsageBrowser(opts = {}) {
  const dryRun = opts.dryRun === true;
  const action = String(opts.action || 'inspect').toLowerCase();
  // Strict gate: using a reset card requires a prior checked count > 0.
  if (action === 'use_card') {
    const claudeUsage = require('./claude-usage');
    const cached = claudeUsage.peekCachedUsage();
    const rc = claudeUsage.normalizeResetCard(cached && cached.resetCard);
    if (!rc.checked || !(Number(rc.count) > 0)) {
      const msg = rc.checked && Number(rc.count) === 0
        ? '当前无可用重置卡（0 张）'
        : '未查到重置卡数量，请先点击「查询重置卡」';
      return {
        ok: false,
        targetUrl: TARGET_URL,
        gated: true,
        resetCard: rc,
        error: msg,
      };
    }
  }
  const browser = detectBrowser();
  if (!browser) {
    return {
      ok: false,
      targetUrl: TARGET_URL,
      error: '未检测到本机 Chrome / Edge / Chromium 浏览器，无法安全打开额度页面。',
    };
  }
  const tun = await ensureSocksTunnel(opts);
  if (!tun.ok) {
    return { ok: false, targetUrl: TARGET_URL, failClosed: true, error: tun.error };
  }
  const args = buildBrowserArgs(tun.socksPort);
  const base = {
    targetUrl: TARGET_URL,
    socksPort: tun.socksPort,
    tunnelReused: !!tun.reused,
    browser: { name: browser.name, path: browser.path },
    profileDir: PROFILE_DIR,
    args,
  };
  if (dryRun) return { ok: true, dryRun: true, launched: false, ...base };

  if (!(await socks5Handshake(tun.socksPort))) {
    stopSocksTunnel();
    lastError = 'VPS SOCKS5 隧道在启动浏览器前失效，已拒绝打开浏览器。';
    return { ok: false, targetUrl: TARGET_URL, failClosed: true, error: lastError };
  }
  try { fs.mkdirSync(PROFILE_DIR, { recursive: true }); } catch { /* ignore */ }
  let child;
  try {
    child = spawn(browser.path, args, { /* intentional-gui */
      windowsHide: false,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, TZ: 'UTC', LANG: 'en_US.UTF-8', LANGUAGE: 'en_US:en' },
    });
    child.once('error', (e) => { lastError = '浏览器启动失败：' + (e && e.message ? e.message : String(e)); });
    child.unref();
  } catch (e) {
    return { ok: false, ...base, error: '浏览器启动失败：' + (e && e.message ? e.message : String(e)) };
  }
  lastLaunch = { at: new Date().toISOString(), pid: child.pid || null, browser: browser.name, socksPort: tun.socksPort };
  return { ok: true, dryRun: false, launched: true, pid: child.pid || null, ...base };
}

module.exports = {
  TARGET_URL,
  PROFILE_DIR,
  getStatus,
  openResetUsageBrowser,
  checkResetCards,
  stopSocksTunnel,
  detectBrowser,
  buildBrowserArgs,
};
