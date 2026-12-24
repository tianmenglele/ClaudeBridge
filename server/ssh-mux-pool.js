'use strict';
/**
 * Local persistent ssh2 connection mux pool & remote transcript existence cache.
 * Reduces repeated Windows OpenSSH handshakes (~3s each) to multiplexed channels
 * over a warm keepalive connection, while preserving strict host-key trust and
 * seamless fallback to OpenSSH on any error.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Client: Ssh2Client } = require('ssh2');
const sshConfigParse = require('./ssh-config-parse');
const sshTrust = require('./ssh-trust');
const sshExec = require('./ssh-exec');
const mediaAuth = require('./media-auth');

const FRAME_STDIN = 1;
const FRAME_STDIN_EOF = 2;
const FRAME_STDOUT = 3;
const FRAME_STDERR = 4;
const FRAME_EXIT = 5;
const FRAME_ABORT = 6;

const MAX_CHANNELS_PER_CONN = 8;
const MAX_HEADER_BYTES = 1024 * 1024;
const UPLOAD_CACHE_TTL_MS = 10 * 60 * 1000;
const UPLOAD_CACHE_MAX = 512;
const DEFAULT_READY_TIMEOUT_MS = 15000;
const WS_DIR_RE = /^\.ws\/p-[a-f0-9]{4,64}$/;
const JSONL_FILE_RE = /^[A-Za-z0-9._-]+\.jsonl$/;

function defaultDataHome(dataHome) {
  return dataHome
    || process.env.CLAUDEBRIDGE_HOME
    || process.env.TAKT_HOME
    || path.join(os.homedir(), '.takt-ai');
}

function defaultPipePath(dataHome) {
  const base = path.resolve(defaultDataHome(dataHome));
  if (process.platform === 'win32') {
    const hash = crypto.createHash('sha256').update(base).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\claudebridge-ssh-mux-${hash}`;
  }
  return path.join(base, 'ssh-mux.sock');
}

function encodeFrame(type, payloadBuf) {
  const body = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : (payloadBuf == null ? Buffer.alloc(0) : Buffer.from(payloadBuf));
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt8(type & 0xff, 0);
  out.writeUInt32BE(body.length, 1);
  if (body.length > 0) body.copy(out, 5);
  return out;
}

function createFrameDecoder(onFrame) {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buf = buf.length === 0 ? incoming : Buffer.concat([buf, incoming]);
      while (buf.length >= 5) {
        const type = buf.readUInt8(0);
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        const payload = len > 0 ? buf.subarray(5, 5 + len) : Buffer.alloc(0);
        buf = buf.subarray(5 + len);
        onFrame(type, payload);
      }
    },
    reset() {
      buf = Buffer.alloc(0);
    },
  };
}

function expandHomeTilde(rawPath) {
  const s = String(rawPath || '').trim().replace(/^"(.*)"$/, '$1');
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2));
  }
  return s;
}

function tokensEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function isValidUploadTarget(wsDir, fileName) {
  return WS_DIR_RE.test(String(wsDir || '')) && JSONL_FILE_RE.test(String(fileName || ''));
}

function resolveHostConn(hostAlias) {
  const alias = String(hostAlias || '').trim();
  if (!alias) {
    const err = new Error('missing_host_alias');
    err.code = 'missing_host_alias';
    throw err;
  }
  const hit = sshConfigParse.resolveAlias(alias);
  const hostName = String(hit.hostName || alias).trim();
  const port = Number(hit.port || 22);
  const user = String(hit.user || 'root').trim() || 'root';
  const identityFile = expandHomeTilde(hit.identityFile);
  sshTrust.assertHostTrusted(hostName, port);
  const authMethod = identityFile ? 'sshConfig' : 'agent';
  return {
    host: hostName,
    port,
    user,
    authMethod,
    identityFile: identityFile || '',
    identitiesOnly: Boolean(hit.identitiesOnly),
    configAlias: alias,
  };
}

function createSshMuxPool(opts = {}) {
  const maxChannels = Math.max(1, Number(opts.maxChannelsPerConn) || MAX_CHANNELS_PER_CONN);
  const readyTimeoutMs = Math.max(1000, Number(opts.readyTimeoutMs) || DEFAULT_READY_TIMEOUT_MS);
  const channelOpenTimeoutMs = Math.max(50, Number(opts.channelOpenTimeoutMs) || 5000);
  const cacheTtlMs = Math.max(1000, Number(opts.uploadCacheTtlMs) || UPLOAD_CACHE_TTL_MS);
  const cacheMax = Math.max(16, Number(opts.uploadCacheMax) || UPLOAD_CACHE_MAX);
  const clientFactory = typeof opts.clientFactory === 'function'
    ? opts.clientFactory
    : () => new Ssh2Client();
  const resolver = typeof opts.resolveHostConn === 'function'
    ? opts.resolveHostConn
    : resolveHostConn;
  const connectConfigBuilder = typeof opts.buildConnectConfig === 'function'
    ? opts.buildConnectConfig
    : (conn, timeoutMs, onAbort) => sshExec.buildSsh2ConnectConfig(conn, timeoutMs, onAbort);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();

  const connsByKey = new Map();
  const uploadedCache = new Map();
  let closed = false;

  function pruneCache() {
    const now = nowFn();
    for (const [k, exp] of uploadedCache.entries()) {
      if (exp <= now) uploadedCache.delete(k);
    }
    while (uploadedCache.size > cacheMax) {
      const oldestKey = uploadedCache.keys().next().value;
      if (oldestKey === undefined) break;
      uploadedCache.delete(oldestKey);
    }
  }

  function cacheKeyFor(hostAlias, wsDir, fileName) {
    return `${String(hostAlias || '')}|${String(wsDir || '')}|${String(fileName || '')}`;
  }

  function hasCachedUpload(hostAlias, wsDir, fileName) {
    const key = cacheKeyFor(hostAlias, wsDir, fileName);
    const exp = uploadedCache.get(key);
    if (!exp) return false;
    if (exp <= nowFn()) {
      uploadedCache.delete(key);
      return false;
    }
    return true;
  }

  function markRemoteFileUploaded(hostAlias, wsDir, fileName) {
    if (!hostAlias || !isValidUploadTarget(wsDir, fileName)) return;
    const key = cacheKeyFor(hostAlias, wsDir, fileName);
    uploadedCache.delete(key);
    uploadedCache.set(key, nowFn() + cacheTtlMs);
    pruneCache();
  }

  function getPoolList(hostAlias) {
    let list = connsByKey.get(hostAlias);
    if (!list) {
      list = [];
      connsByKey.set(hostAlias, list);
    }
    return list;
  }

  function removeEntry(hostAlias, entry) {
    entry.dead = true;
    entry.ready = false;
    const list = connsByKey.get(hostAlias);
    if (!list) return;
    const idx = list.indexOf(entry);
    if (idx !== -1) list.splice(idx, 1);
    if (list.length === 0) connsByKey.delete(hostAlias);
  }

  function openConnection(hostAlias) {
    if (closed) return Promise.reject(new Error('mux_pool_closed'));
    let conn;
    try {
      conn = resolver(hostAlias);
    } catch (err) {
      return Promise.reject(err);
    }
    const client = clientFactory();
    const entry = {
      client,
      readyPromise: null,
      activeChannels: 0,
      ready: false,
      dead: false,
      lastUsedAt: nowFn(),
    };
    getPoolList(hostAlias).push(entry);

    entry.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      let abortErr = null;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        removeEntry(hostAlias, entry);
        try { if (typeof client.destroy === 'function') client.destroy(); else client.end(); } catch { try { client.end(); } catch { /* ignore */ } }
        reject(new Error('ssh2_ready_timeout'));
      }, readyTimeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();

      const cfgObj = connectConfigBuilder(conn, readyTimeoutMs, (ab) => {
        abortErr = new Error((ab && ab.stderr) || 'ssh2_host_verify_failed');
        if (ab && ab.code) abortErr.code = ab.code;
      });
      if (!cfgObj) {
        clearTimeout(timer);
        settled = true;
        removeEntry(hostAlias, entry);
        reject(abortErr || new Error('ssh2_config_unavailable'));
        return;
      }
      cfgObj.readyTimeout = readyTimeoutMs;
      cfgObj.keepaliveInterval = 10000;
      cfgObj.keepaliveCountMax = 2;

      const fail = (err) => {
        removeEntry(hostAlias, entry);
        try { if (typeof client.destroy === 'function') client.destroy(); } catch { /* ignore */ }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(abortErr || err || new Error('ssh2_connect_failed'));
        }
      };

      client.on('ready', () => {
        if (entry.dead || closed) {
          try { client.end(); } catch { /* ignore */ }
          fail(new Error('ssh2_closed_before_ready'));
          return;
        }
        entry.ready = true;
        entry.lastUsedAt = nowFn();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(entry);
        }
      });
      client.on('error', (err) => fail(err));
      client.on('end', () => fail(new Error('ssh2_ended')));
      client.on('close', () => fail(new Error('ssh2_closed')));

      try {
        client.connect(cfgObj);
      } catch (err) {
        fail(err);
      }
    });

    return entry.readyPromise;
  }

  async function acquireEntry(hostAlias, excludeSet) {
    const list = connsByKey.get(hostAlias) || [];
    for (const entry of list) {
      if (entry.dead || (excludeSet && excludeSet.has(entry))) continue;
      if (entry.ready && entry.activeChannels < maxChannels) {
        entry.lastUsedAt = nowFn();
        return entry;
      }
    }
    for (const entry of list) {
      if (entry.dead || (excludeSet && excludeSet.has(entry))) continue;
      if (!entry.ready && entry.readyPromise && entry.activeChannels < maxChannels) {
        try {
          await entry.readyPromise;
          if (!entry.dead && entry.ready && entry.activeChannels < maxChannels) {
            entry.lastUsedAt = nowFn();
            return entry;
          }
        } catch {
          // Fall through to open a fresh connection
        }
      }
    }
    return openConnection(hostAlias);
  }

  function execOnEntry(entry, hostAlias, cmd) {
    return new Promise((resolve, reject) => {
      entry.activeChannels += 1;
      entry.lastUsedAt = nowFn();
      let released = false;
      let done = false;
      const release = () => {
        if (released) return;
        released = true;
        entry.activeChannels = Math.max(0, entry.activeChannels - 1);
        entry.lastUsedAt = nowFn();
      };
      const openTimer = setTimeout(() => {
        if (done) return;
        done = true;
        release();
        removeEntry(hostAlias, entry);
        if (entry.activeChannels <= 0 && entry.client) {
          try {
            if (typeof entry.client.destroy === 'function') entry.client.destroy();
            else if (typeof entry.client.end === 'function') entry.client.end();
          } catch { /* ignore */ }
        }
        reject(new Error('channel_open_timeout'));
      }, channelOpenTimeoutMs);
      if (openTimer && typeof openTimer.unref === 'function') openTimer.unref();
      try {
        entry.client.exec(String(cmd || 'true'), (err, channel) => {
          clearTimeout(openTimer);
          if (done) {
            if (channel && typeof channel.close === 'function') {
              try { channel.close(); } catch { /* ignore */ }
            }
            return;
          }
          done = true;
          if (err) {
            release();
            reject(err);
            return;
          }
          channel.once('close', release);
          channel.once('error', release);
          resolve({ channel, release });
        });
      } catch (err) {
        clearTimeout(openTimer);
        if (!done) {
          done = true;
          release();
          reject(err);
        }
      }
    });
  }

  async function exec(hostAlias, cmd) {
    if (closed) throw new Error('mux_pool_closed');
    const excluded = new Set();
    let entry = await acquireEntry(hostAlias, excluded);
    try {
      return await execOnEntry(entry, hostAlias, cmd);
    } catch (err) {
      const msg = String((err && err.message) || err || '');
      if (/channel open failure|channel_open_timeout|not connected|connection lost|ended|closed|ECONNRESET|EPIPE|ETIMEDOUT|timeout|keepalive|write after end/i.test(msg)) {
        if (!/channel open failure/i.test(msg)) removeEntry(hostAlias, entry);
        excluded.add(entry);
        entry = await openConnection(hostAlias);
        return execOnEntry(entry, hostAlias, cmd);
      }
      throw err;
    }
  }

  async function prewarmAlias(hostAlias) {
    if (closed || !hostAlias) return false;
    try {
      await acquireEntry(String(hostAlias).trim(), null);
      return true;
    } catch {
      return false;
    }
  }

  async function probeRemoteFileExists(hostAlias, wsDir, fileName) {
    const alias = String(hostAlias || '').trim();
    const w = String(wsDir || '').trim();
    const f = String(fileName || '').trim();
    if (!alias || !isValidUploadTarget(w, f)) {
      return { ok: false, exists: false, cached: false, error: 'invalid_target' };
    }
    if (hasCachedUpload(alias, w, f)) {
      return { ok: true, exists: true, cached: true };
    }
    const probeCmd = `unset SSH_CLIENT SSH_CONNECTION SSH_TTY; mkdir -p "$HOME"/'${w}' && cd "$HOME"/'${w}' && P="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed 's/[^a-zA-Z0-9]/-/g')" && test -s "$P"/'${f}'`;
    try {
      const { channel } = await exec(alias, probeCmd);
      const exitCode = await new Promise((resolve) => {
        let done = false;
        const finish = (c) => {
          if (done) return;
          done = true;
          resolve(c == null ? 1 : c);
        };
        if (channel.stderr && typeof channel.stderr.resume === 'function') channel.stderr.resume();
        if (typeof channel.resume === 'function') channel.resume();
        channel.once('close', (code) => finish(code));
        channel.once('error', () => finish(1));
      });
      const exists = exitCode === 0;
      if (exists) markRemoteFileUploaded(alias, w, f);
      return { ok: true, exists, cached: false };
    } catch (err) {
      return { ok: false, exists: false, cached: false, error: (err && err.message) || String(err) };
    }
  }

  function closeAll() {
    closed = true;
    for (const [, list] of connsByKey.entries()) {
      for (const entry of list.slice()) {
        entry.dead = true;
        entry.ready = false;
        try { entry.client.end(); } catch { /* ignore */ }
      }
    }
    connsByKey.clear();
  }

  function stats() {
    const out = {};
    for (const [alias, list] of connsByKey.entries()) {
      out[alias] = {
        connections: list.length,
        readyConnections: list.filter((e) => e.ready && !e.dead).length,
        activeChannels: list.reduce((sum, e) => sum + e.activeChannels, 0),
      };
    }
    return {
      pools: out,
      cachedUploads: uploadedCache.size,
    };
  }

  return {
    exec,
    prewarmAlias,
    probeRemoteFileExists,
    markRemoteFileUploaded,
    closeAll,
    stats,
  };
}

function createSshMuxServer(opts = {}) {
  const pipePath = opts.pipePath || defaultPipePath(opts.dataHome);
  const pool = opts.pool || createSshMuxPool(opts);
  const getToken = () => {
    if (opts.authToken !== undefined) return String(opts.authToken || '');
    try {
      return String(mediaAuth.getAionUiMediaToken() || '');
    } catch {
      return '';
    }
  };

  let server = null;
  let startingPromise = null;
  const activeSockets = new Set();

  function sendJsonLine(sock, obj) {
    if (!sock || sock.destroyed || !sock.writable) return;
    try {
      sock.write(`${JSON.stringify(obj)}\n`);
    } catch { /* ignore */ }
  }

  function handleConnection(sock) {
    activeSockets.add(sock);
    let headerBuf = Buffer.alloc(0);
    let mode = 'header';
    let channelRef = null;
    let detachDrain = null;
    let closedSock = false;
    let sessionMeta = null;

    const cleanup = () => {
      activeSockets.delete(sock);
      if (typeof detachDrain === 'function') {
        try { detachDrain(); } catch { /* ignore */ }
        detachDrain = null;
      }
      if (channelRef && !channelRef.destroyed) {
        try { channelRef.close(); } catch { /* ignore */ }
      }
      channelRef = null;
    };

    sock.on('error', () => {
      closedSock = true;
      cleanup();
    });
    sock.on('close', () => {
      closedSock = true;
      cleanup();
    });

    const decoder = createFrameDecoder((type, payload) => {
      const ch = channelRef;
      if (!ch || ch.destroyed) return;
      if (type === FRAME_STDIN) {
        if (ch.writable) ch.write(payload);
      } else if (type === FRAME_STDIN_EOF) {
        try { ch.end(); } catch { /* ignore */ }
      } else if (type === FRAME_ABORT) {
        try { ch.close(); } catch { /* ignore */ }
      }
    });

    const handleHeader = async (hdr, remainder) => {
      const expectedTok = getToken();
      if (!hdr || typeof hdr !== 'object' || !tokensEqual(hdr.tok, expectedTok)) {
        sendJsonLine(sock, { ok: false, error: 'unauthorized', fallback: true });
        try { sock.end(); } catch { /* ignore */ }
        return;
      }

      if (hdr.type === 'probe_upload') {
        const res = await pool.probeRemoteFileExists(hdr.hostAlias, hdr.wsDir, hdr.fileName);
        sendJsonLine(sock, res.ok ? res : { ...res, fallback: true });
        try { sock.end(); } catch { /* ignore */ }
        return;
      }

      if (hdr.type !== 'exec' || !hdr.hostAlias || typeof hdr.cmd !== 'string') {
        sendJsonLine(sock, { ok: false, error: 'invalid_request', fallback: true });
        try { sock.end(); } catch { /* ignore */ }
        return;
      }

      if (hdr.sessionKey && typeof hdr.sessionKey === 'object') {
        sessionMeta = {
          hostAlias: String(hdr.hostAlias || ''),
          wsDir: String(hdr.sessionKey.wsDir || ''),
          fileName: String(hdr.sessionKey.fileName || ''),
        };
      }

      let execRes;
      try {
        execRes = await pool.exec(String(hdr.hostAlias), hdr.cmd);
      } catch (err) {
        sendJsonLine(sock, { ok: false, error: (err && err.message) || 'exec_failed', fallback: true });
        try { sock.end(); } catch { /* ignore */ }
        return;
      }

      if (closedSock || sock.destroyed) {
        try { if (typeof execRes.release === 'function') execRes.release(); } catch { /* ignore */ }
        try { execRes.channel.close(); } catch { /* ignore */ }
        return;
      }

      channelRef = execRes.channel;
      mode = 'frames';
      sendJsonLine(sock, { ok: true });

      const ch = execRes.channel;
      let exitSent = false;
      const sendExitOnce = (code, signal) => {
        if (exitSent) return;
        exitSent = true;
        const exitCode = code == null ? (signal ? 1 : 0) : Number(code);
        if (exitCode === 0 && sessionMeta) {
          pool.markRemoteFileUploaded(sessionMeta.hostAlias, sessionMeta.wsDir, sessionMeta.fileName);
        }
        if (!sock.destroyed && sock.writable) {
          try {
            sock.write(encodeFrame(FRAME_EXIT, Buffer.from(JSON.stringify({ code: exitCode, signal: signal || null }), 'utf8')));
          } catch { /* ignore */ }
          try { sock.end(); } catch { /* ignore */ }
        }
        channelRef = null;
      };

      let waitingDrain = false;
      const pauseReadable = () => {
        if (typeof ch.pause === 'function') {
          try { ch.pause(); } catch { /* ignore */ }
        }
        if (ch.stderr && typeof ch.stderr.pause === 'function') {
          try { ch.stderr.pause(); } catch { /* ignore */ }
        }
      };
      const resumeReadable = () => {
        waitingDrain = false;
        detachDrain = null;
        if (typeof ch.resume === 'function') {
          try { ch.resume(); } catch { /* ignore */ }
        }
        if (ch.stderr && typeof ch.stderr.resume === 'function') {
          try { ch.stderr.resume(); } catch { /* ignore */ }
        }
      };
      const writeFrameWithBackpressure = (frameType, chunk) => {
        if (sock.destroyed || !sock.writable) return;
        try {
          const ok = sock.write(encodeFrame(frameType, chunk));
          if (ok === false && !waitingDrain) {
            waitingDrain = true;
            pauseReadable();
            sock.once('drain', resumeReadable);
            detachDrain = () => {
              sock.removeListener('drain', resumeReadable);
              waitingDrain = false;
            };
          }
        } catch { /* ignore */ }
      };

      ch.on('data', (chunk) => {
        writeFrameWithBackpressure(FRAME_STDOUT, chunk);
      });
      if (ch.stderr) {
        ch.stderr.on('data', (chunk) => {
          writeFrameWithBackpressure(FRAME_STDERR, chunk);
        });
      }
      ch.once('error', () => {
        sendExitOnce(1, null);
      });
      ch.once('close', (code, signal) => {
        sendExitOnce(code, signal);
      });

      if (remainder && remainder.length > 0) {
        decoder.push(remainder);
      }
    };

    sock.on('data', (chunk) => {
      if (mode === 'frames') {
        decoder.push(chunk);
        return;
      }
      if (mode !== 'header') return;
      headerBuf = headerBuf.length === 0 ? chunk : Buffer.concat([headerBuf, chunk]);
      const nlIdx = headerBuf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (headerBuf.length > MAX_HEADER_BYTES) {
          sendJsonLine(sock, { ok: false, error: 'header_too_large', fallback: true });
          try { sock.destroy(); } catch { /* ignore */ }
        }
        return;
      }
      const lineStr = headerBuf.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
      const remainder = headerBuf.subarray(nlIdx + 1);
      headerBuf = Buffer.alloc(0);
      mode = 'handshaking';
      let hdr = null;
      try {
        hdr = JSON.parse(lineStr);
      } catch {
        sendJsonLine(sock, { ok: false, error: 'invalid_header_json', fallback: true });
        try { sock.end(); } catch { /* ignore */ }
        return;
      }
      handleHeader(hdr, remainder).catch((err) => {
        sendJsonLine(sock, { ok: false, error: (err && err.message) || 'internal_error', fallback: true });
        try { sock.end(); } catch { /* ignore */ }
      });
    });
  }

  function start() {
    if (server) return Promise.resolve(pipePath);
    if (startingPromise) return startingPromise;
    startingPromise = new Promise((resolve, reject) => {
      if (process.platform !== 'win32') {
        try { fs.mkdirSync(path.dirname(pipePath), { recursive: true }); } catch { /* ignore */ }
        try { if (fs.existsSync(pipePath)) fs.unlinkSync(pipePath); } catch { /* ignore */ }
      }
      const srv = net.createServer({ allowHalfOpen: false }, handleConnection);
      srv.on('error', (err) => {
        if (!server) {
          startingPromise = null;
          reject(err);
        }
      });
      srv.listen(pipePath, () => {
        if (process.platform !== 'win32') {
          try { fs.chmodSync(pipePath, 0o600); } catch { /* ignore */ }
        }
        server = srv;
        srv.unref();
        resolve(pipePath);
      });
    });
    return startingPromise;
  }

  function shutdown() {
    pool.closeAll();
    for (const sock of activeSockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    activeSockets.clear();
    const srv = server;
    server = null;
    startingPromise = null;
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        srv.close(() => {
          if (process.platform !== 'win32') {
            try { if (fs.existsSync(pipePath)) fs.unlinkSync(pipePath); } catch { /* ignore */ }
          }
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  return {
    pipePath,
    pool,
    start,
    shutdown,
    prewarmAlias: (hostAlias) => pool.prewarmAlias(hostAlias),
    stats: () => pool.stats(),
  };
}

let defaultMuxServer = null;
function getDefaultMuxServer() {
  if (!defaultMuxServer) {
    defaultMuxServer = createSshMuxServer();
  }
  return defaultMuxServer;
}

module.exports = {
  FRAME_STDIN,
  FRAME_STDIN_EOF,
  FRAME_STDOUT,
  FRAME_STDERR,
  FRAME_EXIT,
  FRAME_ABORT,
  MAX_CHANNELS_PER_CONN,
  UPLOAD_CACHE_TTL_MS,
  UPLOAD_CACHE_MAX,
  defaultPipePath,
  encodeFrame,
  createFrameDecoder,
  isValidUploadTarget,
  resolveHostConn,
  createSshMuxPool,
  createSshMuxServer,
  getDefaultMuxServer,
};
