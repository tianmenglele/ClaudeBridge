'use strict';
/**
 * ClaudeBridge Universal Local MCP Proxy
 *
 * Bridges any local Windows/macOS/Linux MCP server over ClaudeBridge's
 * existing authenticated :18765 reverse SSH tunnel at /mcp-proxy/<id>:
 *   - HTTP upstreams (e.g. godot-ai): loopback-only HTTP proxy with Host rewrite,
 *     Origin/Sec-Fetch stripping, SSE streaming pass-through, and per-request
 *     dynamic Bearer token injection (e.g. reading godot-ai capabilities JSON).
 *   - Stdio upstreams (e.g. mcp-for-blender, friday): stateful MCP Streamable HTTP
 *     adapter backed by line-delimited JSON-RPC over child stdio + Mcp-Session-Id.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const {
  sanitizeId,
  computeFingerprint,
  readCacheFile,
  writeCacheAtomic,
  createLineParser,
  killPidTreeSync,
  unwrapLazyCommand,
  buildSpawnSpec,
  isResponseMsg,
} = require('./lazy-mcp-stdio-proxy');

const DEFAULT_MAX_SESSIONS_PER_SERVER = 8;
const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_UPSTREAM_IDLE_MS = 5 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60 * 1000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const STDERR_RING_LIMIT = 4096;
const HEALED_GODOT_PORT_TTL_MS = 30 * 1000;
const LIST_METHOD_TO_KEY = {
  'tools/list': 'tools',
  'resources/list': 'resources',
  'prompts/list': 'prompts',
};

function resolveDefaultCapabilityDir() {
  if (process.platform === 'win32') {
    const local = String(process.env.LOCALAPPDATA || '').trim() || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'godot-ai', 'capabilities');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'godot-ai', 'capabilities');
  }
  const xdg = String(process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config');
  return path.join(xdg, 'godot-ai', 'capabilities');
}

const capabilityTokenCache = new Map();
const commandExistsCache = new Map();
const COMMAND_EXISTS_TTL_MS = 60 * 1000;

function readGodotAiCapability(port, capDir) {
  const p = Number(port) || 8000;
  const dir = capDir || resolveDefaultCapabilityDir();
  const file = path.join(dir, `http-${p}.json`);
  try {
    const st = fs.statSync(file);
    if (!st || !st.isFile()) return null;
    const cached = capabilityTokenCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.token;
    }
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    const token = data && typeof data.http === 'string' ? data.http.trim() : '';
    const valid = (token.length >= 32 && token.length <= 256) ? token : null;
    capabilityTokenCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, token: valid });
    return valid;
  } catch {
    capabilityTokenCache.delete(file);
    return null;
  }
}

function formatHostHeader(hostname, port) {
  const clean = String(hostname || '').replace(/^\[|\]$/g, '');
  return clean.includes(':') ? `[${clean}]:${port}` : `${clean}:${port}`;
}

function listGodotAiCapabilityPorts(capDir) {
  const dir = capDir || resolveDefaultCapabilityDir();
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const candidates = [];
  const seenPorts = new Set();
  for (const name of entries) {
    const m = String(name || '').match(/^http-(\d+)\.json$/i);
    if (!m) continue;
    const port = Number(m[1]);
    if (!Number.isFinite(port) || port <= 0 || port > 65535 || seenPorts.has(port)) continue;
    try {
      const st = fs.statSync(path.join(dir, name));
      if (!st || !st.isFile()) continue;
      seenPorts.add(port);
      candidates.push({ port, mtimeMs: st.mtimeMs });
    } catch { /* ignore */ }
  }
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.port - a.port));
  const results = [];
  for (const item of candidates) {
    const token = readGodotAiCapability(item.port, dir);
    if (token) {
      results.push({ port: item.port, token, mtimeMs: item.mtimeMs });
    }
  }
  return results;
}

function probeGodotAiStatus(hostname, port, token, timeoutMs = 1000) {
  const cleanHost = String(hostname || '').replace(/^\[|\]$/g, '');
  const numericPort = Number(port);
  const hostHeader = formatHostHeader(cleanHost, numericPort);
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    const req = http.request({
      hostname: cleanHost,
      port: numericPort,
      path: '/godot-ai/status',
      method: 'GET',
      headers: {
        host: hostHeader,
        authorization: `Bearer ${token}`,
      },
      timeout: timeoutMs,
    }, (resp) => {
      const bodyDecoder = new StringDecoder('utf8');
      let body = '';
      resp.on('data', (c) => { body += Buffer.isBuffer(c) ? bodyDecoder.write(c) : String(c); });
      resp.on('end', () => {
        body += bodyDecoder.end();
        const statusCode = resp.statusCode || 0;
        if (statusCode >= 200 && statusCode < 300) {
          let version = '';
          try { version = JSON.parse(body).version || ''; } catch { /* ignore */ }
          finish({ online: true, statusCode, version, error: '' });
        } else {
          finish({ online: false, statusCode, version: '', error: `HTTP ${statusCode}` });
        }
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      finish({ online: false, statusCode: 0, version: '', error: 'timeout' });
    });
    req.on('error', (err) => {
      finish({ online: false, statusCode: 0, version: '', error: (err && (err.code || err.message)) || 'error' });
    });
    req.end();
  });
}

async function discoverLiveGodotAiPort(hostname, capDir, excludePorts = []) {
  const excluded = new Set(
    (Array.isArray(excludePorts) ? excludePorts : [])
      .map((p) => Number(p))
      .filter((p) => Number.isFinite(p) && p > 0)
  );
  const candidates = listGodotAiCapabilityPorts(capDir);
  for (const item of candidates) {
    if (excluded.has(item.port)) continue;
    const res = await probeGodotAiStatus(hostname, item.port, item.token, 1000);
    if (res.online) {
      return { port: item.port, token: item.token, version: res.version };
    }
  }
  return null;
}

function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'http:') return false;
    const h = String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

function sendJsonRpcError(res, statusCode, code, message, id = null) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  }), 'utf8');
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
  }
  res.end(body);
}

function sendJsonResponse(res, statusCode, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      Connection: 'close',
      ...extraHeaders,
    });
  }
  res.end(body);
}

function readRequestBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > limitBytes) {
        done = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function commandExistsSync(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return false;
  const now = Date.now();
  const cached = commandExistsCache.get(s);
  if (cached && (now - cached.at) < COMMAND_EXISTS_TTL_MS) {
    return cached.exists;
  }
  let exists = false;
  try {
    if (path.isAbsolute(s) || /[\\/]/.test(s)) {
      exists = fs.existsSync(s) && fs.statSync(s).isFile();
    } else {
      const probeCmd = process.platform === 'win32' ? 'where' : 'which';
      const r = spawnSync(probeCmd, [s], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
      });
      exists = r.status === 0 && Boolean(String(r.stdout || '').trim());
    }
  } catch {
    exists = false;
  }
  commandExistsCache.set(s, { at: now, exists });
  return exists;
}

function readLocalLazyCache(filePath, expectedFingerprint) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    if (!data || data.version !== 1) return null;
    if (expectedFingerprint && data.fingerprint !== expectedFingerprint) return null;
    return data;
  } catch {
    return null;
  }
}

function terminateChild(child) {
  if (!child) return;
  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end();
    }
  } catch { /* ignore */ }
  const pid = child.pid;
  if (process.platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    try {
      killPidTreeSync(pid);
      return;
    } catch { /* fall back to child.kill() */ }
  }
  try {
    if (!child.killed && typeof child.kill === 'function') {
      child.kill();
    }
  } catch { /* ignore */ }
}

function createLocalMcpProxy(opts = {}) {
  const loadEntries = typeof opts.loadEntries === 'function' ? opts.loadEntries : () => [];
  const capabilityDir = opts.capabilityDir ? String(opts.capabilityDir) : '';
  const cacheDir = String(opts.cacheDir || '').trim();
  const lazyMode = Boolean(cacheDir);
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn;
  const maxSessionsPerServer = Math.max(1, Number(opts.maxSessionsPerServer) || DEFAULT_MAX_SESSIONS_PER_SERVER);
  const sessionIdleMs = Math.max(5000, Number(opts.sessionIdleMs) || DEFAULT_SESSION_IDLE_MS);
  const upstreamIdleMs = Math.max(50, Number(opts.upstreamIdleMs) || DEFAULT_UPSTREAM_IDLE_MS);
  const requestTimeoutMs = Math.max(2000, Number(opts.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
  const sanitizeOutput = typeof opts.sanitizeOutput === 'function' ? opts.sanitizeOutput : null;
  const sanitizeText = typeof opts.sanitizeText === 'function' ? opts.sanitizeText : null;
  const buildEnv = typeof opts.buildEnv === 'function' ? opts.buildEnv : null;

  function applySanitizeValue(val) {
    if (!sanitizeOutput) return val;
    try { return sanitizeOutput(val); } catch { return val; }
  }

  function applySanitizeText(txt) {
    const s = String(txt == null ? '' : txt);
    if (!sanitizeText) return s;
    try { return sanitizeText(s); } catch { return s; }
  }

  function sendSafeRpcError(res, statusCode, code, message, id = null) {
    sendJsonRpcError(res, statusCode, code, applySanitizeText(message), id);
  }

  // Map<serverId, Map<sessionId, SessionRecord>>
  const serverSessions = new Map();
  // Map<serverId, { port: number, capPort: number, at: number }>
  const healedGodotPorts = new Map();

  function getServerSessionMap(serverId) {
    let m = serverSessions.get(serverId);
    if (!m) {
      m = new Map();
      serverSessions.set(serverId, m);
    }
    return m;
  }

  function buildChildEnv(entry) {
    const extraEnv = entry.env && typeof entry.env === 'object' ? entry.env : {};
    const env = buildEnv ? buildEnv(extraEnv) : { ...process.env, ...extraEnv };
    if (buildEnv && process.platform === 'win32') {
      if (!('USERNAME' in env)) env.USERNAME = 'user';
      if (!('USERDOMAIN' in env)) env.USERDOMAIN = 'DOMAIN';
      if (!('USERDOMAIN_ROAMINGPROFILE' in env)) env.USERDOMAIN_ROAMINGPROFILE = 'DOMAIN';
    }
    return env;
  }

  function clearUpstreamIdleTimer(rec) {
    if (rec && rec.upstreamIdleTimer) {
      clearTimeout(rec.upstreamIdleTimer);
      rec.upstreamIdleTimer = null;
    }
  }

  function failPendingRequests(rec, reason) {
    if (!rec) return;
    const stderrTail = rec.stderr && rec.stderr.trim() ? `\nSTDERR: ${applySanitizeText(rec.stderr.trim())}` : '';
    for (const [reqId, pending] of rec.pending.entries()) {
      clearTimeout(pending.timer);
      rec.pending.delete(reqId);
      pending.reject(new Error(`本机 Stdio MCP [${rec.serverId}] 进程已结束 (${reason})${stderrTail}`));
    }
  }

  function killChildOnly(rec, reason = 'upstream_stopped') {
    if (!rec) return;
    clearUpstreamIdleTimer(rec);
    const child = rec.child;
    rec.child = null;
    rec.childReady = false;
    rec.sentInitialized = false;
    rec.childGen = (rec.childGen || 0) + 1;
    failPendingRequests(rec, reason);
    terminateChild(child);
  }

  function scheduleUpstreamIdleTimer(rec) {
    clearUpstreamIdleTimer(rec);
    if (!rec || !rec.lazy || rec.closed || !rec.child || !rec.childReady || rec.inFlightCount > 0) return;
    rec.upstreamIdleTimer = setTimeout(() => {
      rec.upstreamIdleTimer = null;
      if (!rec.closed && rec.child && rec.inFlightCount === 0) {
        killChildOnly(rec, 'upstream_idle_timeout');
      }
    }, upstreamIdleMs);
    if (rec.upstreamIdleTimer && typeof rec.upstreamIdleTimer.unref === 'function') {
      rec.upstreamIdleTimer.unref();
    }
  }

  function saveLocalLazyCache(rec, patch) {
    if (!rec || !rec.cacheFile) return;
    const prev = readLocalLazyCache(rec.cacheFile, rec.fingerprint) || {};
    const initObj = (patch.initResult && typeof patch.initResult === 'object')
      ? patch.initResult
      : (prev.initResult && typeof prev.initResult === 'object' ? prev.initResult : null);
    const snap = {
      version: 1,
      id: sanitizeId(rec.serverId),
      fingerprint: rec.fingerprint,
      cachedAt: new Date().toISOString(),
      initResult: patch.initResult !== undefined ? patch.initResult : (prev.initResult || null),
      protocolVersion: (initObj && initObj.protocolVersion) || prev.protocolVersion || '2025-03-26',
      capabilities: (initObj && initObj.capabilities) || prev.capabilities || {},
      serverInfo: (initObj && initObj.serverInfo) || prev.serverInfo || { name: sanitizeId(rec.serverId), version: '0.0.0' },
      tools: patch.tools !== undefined ? patch.tools : (Array.isArray(prev.tools) ? prev.tools : null),
      resources: patch.resources !== undefined ? patch.resources : (Array.isArray(prev.resources) ? prev.resources : null),
      prompts: patch.prompts !== undefined ? patch.prompts : (Array.isArray(prev.prompts) ? prev.prompts : null),
    };
    try {
      writeCacheAtomic(rec.cacheFile, snap);
    } catch { /* best-effort cache write */ }
  }

  function invalidateDiskCacheKey(rec, key) {
    if (!rec || !rec.cacheFile || !key) return;
    const existing = readLocalLazyCache(rec.cacheFile, rec.fingerprint);
    if (!existing) return;
    saveLocalLazyCache(rec, { [key]: null });
  }

  function destroySession(serverId, sessionId, reason = 'closed') {
    const m = serverSessions.get(serverId);
    if (!m) return false;
    const rec = m.get(sessionId);
    if (!rec) return false;
    m.delete(sessionId);
    rec.closed = true;
    clearUpstreamIdleTimer(rec);
    if (rec.clientIdToInternal) rec.clientIdToInternal.clear();
    failPendingRequests(rec, reason);
    const child = rec.child;
    rec.child = null;
    rec.childReady = false;
    terminateChild(child);
    return true;
  }

  function evictOldestIfFull(serverId) {
    const m = getServerSessionMap(serverId);
    if (m.size < maxSessionsPerServer) return;
    let oldestId = null;
    let oldestAt = Infinity;
    for (const [sid, rec] of m.entries()) {
      if (rec.lastUsedAt < oldestAt) {
        oldestAt = rec.lastUsedAt;
        oldestId = sid;
      }
    }
    if (oldestId) destroySession(serverId, oldestId, 'session_limit_evicted');
  }

  function spawnStdioSession(entry) {
    evictOldestIfFull(entry.id);
    const sessionId = crypto.randomUUID();
    const spec = buildSpawnSpec(entry.command, entry.args);
    const spawnOpts = {
      env: buildChildEnv(entry),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      ...(spec.spawnOptions || {}),
    };
    if (entry.cwd && fs.existsSync(entry.cwd)) {
      spawnOpts.cwd = entry.cwd;
    }
    const child = spawnImpl(spec.command, spec.args, spawnOpts);
    if (child.stdin) child.stdin.on('error', () => {});
    const rec = {
      id: sessionId,
      serverId: entry.id,
      child,
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      nextInternalId: 1,
      stdoutBuf: '',
      stderr: '',
      pending: new Map(),
      clientIdToInternal: new Map(),
      closed: false,
    };
    getServerSessionMap(entry.id).set(sessionId, rec);

    const onLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isResponseMsg(msg)) return;
      const key = String(msg.id);
      const pending = rec.pending.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        rec.pending.delete(key);
        if (pending.clientId !== undefined && pending.clientId !== null && rec.clientIdToInternal) {
          const clientKey = String(pending.clientId);
          if (rec.clientIdToInternal.get(clientKey) === Number(key)) {
            rec.clientIdToInternal.delete(clientKey);
          }
        }
        pending.resolve(rewriteRpcResponseId(msg, pending.clientId));
      }
    };

    if (child.stdout) {
      if (typeof child.stdout.on === 'function') child.stdout.on('error', () => {});
      const stdoutDecoder = new StringDecoder('utf8');
      child.stdout.on('data', (chunk) => {
        rec.stdoutBuf += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
        while (true) {
          const idx = rec.stdoutBuf.indexOf('\n');
          if (idx === -1) break;
          const line = rec.stdoutBuf.slice(0, idx);
          rec.stdoutBuf = rec.stdoutBuf.slice(idx + 1);
          onLine(line);
        }
      });
      child.stdout.on('end', () => {
        const tail = stdoutDecoder.end();
        if (tail) rec.stdoutBuf += tail;
        while (true) {
          const idx = rec.stdoutBuf.indexOf('\n');
          if (idx === -1) break;
          const line = rec.stdoutBuf.slice(0, idx);
          rec.stdoutBuf = rec.stdoutBuf.slice(idx + 1);
          onLine(line);
        }
        if (rec.stdoutBuf.trim()) {
          onLine(rec.stdoutBuf);
          rec.stdoutBuf = '';
        }
      });
    }
    if (child.stderr) {
      if (typeof child.stderr.on === 'function') child.stderr.on('error', () => {});
      const stderrDecoder = new StringDecoder('utf8');
      child.stderr.on('data', (chunk) => {
        const txt = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
        rec.stderr = (rec.stderr + txt).slice(-STDERR_RING_LIMIT);
      });
      child.stderr.on('end', () => {
        const tail = stderrDecoder.end();
        if (tail) rec.stderr = (rec.stderr + tail).slice(-STDERR_RING_LIMIT);
      });
    }
    child.on('error', (err) => {
      rec.stderr = (rec.stderr + `\nspawn error: ${err.message}`).slice(-STDERR_RING_LIMIT);
      destroySession(entry.id, sessionId, `spawn_error:${err.code || err.message}`);
    });
    child.on('exit', (code, signal) => {
      destroySession(entry.id, sessionId, `exit:${code ?? signal ?? 'unknown'}`);
    });
    return rec;
  }

  function createLazySession(entry) {
    evictOldestIfFull(entry.id);
    const sessionId = crypto.randomUUID();
    const unwrapped = unwrapLazyCommand(entry.command, entry.args);
    const cacheFile = path.join(cacheDir, `${sanitizeId(entry.id)}.json`);
    const fingerprint = computeFingerprint(unwrapped.command, unwrapped.args, { cwd: entry.cwd || '' });
    const now = Date.now();
    const rec = {
      id: sessionId,
      serverId: entry.id,
      lazy: true,
      entry,
      unwrapped,
      cacheFile,
      fingerprint,
      child: null,
      childReady: false,
      startingPromise: null,
      childGen: 0,
      initParams: null,
      initialized: false,
      sentInitialized: false,
      dirtyKeys: { tools: false, resources: false, prompts: false },
      upstreamIdleTimer: null,
      inFlightCount: 0,
      nextInternalId: 1,
      createdAt: now,
      lastUsedAt: now,
      stdoutBuf: '',
      stderr: '',
      pending: new Map(),
      clientIdToInternal: new Map(),
      closed: false,
    };
    getServerSessionMap(entry.id).set(sessionId, rec);
    return rec;
  }

  function sendInternalLazyRequest(rec, method, params, timeoutMs = requestTimeoutMs, clientId = undefined) {
    rec.lastUsedAt = Date.now();
    if (rec.closed || !rec.child || !rec.child.stdin || rec.child.stdin.destroyed) {
      return Promise.reject(new Error(`本机 Stdio MCP [${rec.serverId}] 会话已关闭`));
    }
    const internalId = rec.nextInternalId++;
    const key = String(internalId);
    const hasClientId = clientId !== undefined && clientId !== null;
    const clientKey = hasClientId ? String(clientId) : '';
    const frame = { jsonrpc: '2.0', id: internalId, method };
    if (params !== undefined) frame.params = params;
    const line = JSON.stringify(frame) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rec.pending.delete(key);
        if (hasClientId && rec.clientIdToInternal && rec.clientIdToInternal.get(clientKey) === internalId) {
          rec.clientIdToInternal.delete(clientKey);
        }
        reject(new Error(`本机 Stdio MCP [${rec.serverId}] 请求超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      rec.pending.set(key, { resolve, reject, timer, clientId });
      if (hasClientId && rec.clientIdToInternal) rec.clientIdToInternal.set(clientKey, internalId);
      try {
        rec.child.stdin.write(line);
      } catch (err) {
        clearTimeout(timer);
        rec.pending.delete(key);
        if (hasClientId && rec.clientIdToInternal && rec.clientIdToInternal.get(clientKey) === internalId) {
          rec.clientIdToInternal.delete(clientKey);
        }
        reject(err);
      }
    });
  }

  function ensureSessionUpstream(rec, explicitInitMsg = null) {
    if (rec.closed) {
      return Promise.reject(new Error(`本机 Stdio MCP [${rec.serverId}] 会话已关闭`));
    }
    if (rec.child && rec.childReady) {
      clearUpstreamIdleTimer(rec);
      return Promise.resolve({ initResp: null });
    }
    if (rec.startingPromise) {
      return rec.startingPromise;
    }
    clearUpstreamIdleTimer(rec);

    const startTask = (async () => {
      const spec = buildSpawnSpec(rec.unwrapped.command, rec.unwrapped.args);
      const spawnOpts = {
        env: buildChildEnv(rec.entry),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        ...(spec.spawnOptions || {}),
      };
      if (rec.entry.cwd && fs.existsSync(rec.entry.cwd)) {
        spawnOpts.cwd = rec.entry.cwd;
      }
      const gen = (rec.childGen || 0) + 1;
      rec.childGen = gen;
      rec.stderr = '';
      rec.stdoutBuf = '';
      rec.sentInitialized = false;

      const child = spawnImpl(spec.command, spec.args, spawnOpts);
      if (child.stdin) child.stdin.on('error', () => {});
      rec.child = child;
      rec.childReady = false;

      const parser = createLineParser((line) => {
        if (rec.closed || rec.child !== child || rec.childGen !== gen) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (isResponseMsg(msg)) {
          const key = String(msg.id);
          const pending = rec.pending.get(key);
          if (pending) {
            clearTimeout(pending.timer);
            rec.pending.delete(key);
            if (pending.clientId !== undefined && rec.clientIdToInternal && rec.clientIdToInternal.get(String(pending.clientId)) === Number(key)) {
              rec.clientIdToInternal.delete(String(pending.clientId));
            }
            pending.resolve(msg);
          }
          return;
        }
        if (msg && typeof msg.method === 'string' && (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === null || msg.id === undefined)) {
          if (msg.method === 'notifications/tools/list_changed') {
            rec.dirtyKeys.tools = true;
            invalidateDiskCacheKey(rec, 'tools');
          } else if (msg.method === 'notifications/resources/list_changed') {
            rec.dirtyKeys.resources = true;
            invalidateDiskCacheKey(rec, 'resources');
          } else if (msg.method === 'notifications/prompts/list_changed') {
            rec.dirtyKeys.prompts = true;
            invalidateDiskCacheKey(rec, 'prompts');
          }
        }
      });

      if (child.stdout) {
        if (typeof child.stdout.on === 'function') child.stdout.on('error', () => {});
        child.stdout.on('data', (chunk) => {
          if (rec.child !== child || rec.childGen !== gen) return;
          parser.push(chunk);
        });
      }
      if (child.stderr) {
        if (typeof child.stderr.on === 'function') child.stderr.on('error', () => {});
        const lazyStderrDecoder = new StringDecoder('utf8');
        child.stderr.on('data', (chunk) => {
          if (rec.child !== child || rec.childGen !== gen) return;
          const txt = Buffer.isBuffer(chunk) ? lazyStderrDecoder.write(chunk) : String(chunk);
          rec.stderr = (rec.stderr + txt).slice(-STDERR_RING_LIMIT);
        });
        child.stderr.on('end', () => {
          if (rec.child !== child || rec.childGen !== gen) return;
          const tail = lazyStderrDecoder.end();
          if (tail) rec.stderr = (rec.stderr + tail).slice(-STDERR_RING_LIMIT);
        });
      }
      child.on('error', (err) => {
        if (rec.child !== child || rec.childGen !== gen) return;
        rec.stderr = (rec.stderr + `\nspawn error: ${err.message}`).slice(-STDERR_RING_LIMIT);
        killChildOnly(rec, `spawn_error:${err.code || err.message}`);
      });
      child.on('exit', (code, signal) => {
        if (rec.child !== child || rec.childGen !== gen) return;
        try { parser.flush(); } catch { /* ignore */ }
        killChildOnly(rec, `exit:${code ?? signal ?? 'unknown'}`);
      });

      try {
        const initParams = (explicitInitMsg && explicitInitMsg.params !== undefined)
          ? explicitInitMsg.params
          : (rec.initParams !== null ? rec.initParams : {});
        const initResp = await sendInternalLazyRequest(rec, 'initialize', initParams, requestTimeoutMs);
        if (rec.closed || rec.child !== child || rec.childGen !== gen) {
          throw new Error(`本机 Stdio MCP [${rec.serverId}] 启动握手期间已退出`);
        }
        if (initResp && initResp.error) {
          if (explicitInitMsg) {
            killChildOnly(rec, 'init_rpc_error');
            return { initResp };
          }
          throw new Error(initResp.error.message || 'Upstream initialize failed');
        }
        if (initResp && initResp.result && typeof initResp.result === 'object') {
          saveLocalLazyCache(rec, { initResult: initResp.result });
        }
        if (rec.initialized) {
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            rec.sentInitialized = true;
          } catch { /* ignore */ }
        }
        rec.childReady = true;
        return { initResp };
      } catch (err) {
        if (rec.child === child && rec.childGen === gen) {
          killChildOnly(rec, 'init_failed');
        }
        throw err;
      }
    })();

    const wrapped = startTask.finally(() => {
      if (rec.startingPromise === wrapped) rec.startingPromise = null;
    });
    rec.startingPromise = wrapped;
    return wrapped;
  }

  function rewriteRpcResponseId(resp, clientId) {
    if (!resp || typeof resp !== 'object') return resp;
    return { ...resp, id: clientId };
  }

  async function dispatchLazyMessage(rec, msg) {
    rec.lastUsedAt = Date.now();
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;

    if (!hasId) {
      if (msg.method === 'notifications/initialized') {
        rec.initialized = true;
        if (rec.child && rec.childReady && !rec.closed && !rec.sentInitialized && rec.child.stdin && !rec.child.stdin.destroyed) {
          try {
            rec.child.stdin.write(JSON.stringify(msg) + '\n');
            rec.sentInitialized = true;
          } catch { /* ignore */ }
        }
        return null;
      }
      if (msg.method === 'notifications/cancelled') {
        const rawReqId = msg.params && msg.params.requestId;
        if (rawReqId !== undefined && rawReqId !== null && rec.clientIdToInternal) {
          const clientKey = String(rawReqId);
          const internalId = rec.clientIdToInternal.get(clientKey);
          if (internalId !== undefined) {
            const mappedMsg = { ...msg, params: { ...msg.params, requestId: internalId } };
            if (rec.child && rec.childReady && !rec.closed && rec.child.stdin && !rec.child.stdin.destroyed) {
              try {
                rec.child.stdin.write(JSON.stringify(mappedMsg) + '\n');
              } catch { /* ignore */ }
            }
            rec.clientIdToInternal.delete(clientKey);
            const pendingKey = String(internalId);
            const entry = rec.pending.get(pendingKey);
            if (entry) {
              clearTimeout(entry.timer);
              rec.pending.delete(pendingKey);
              entry.reject(new Error(`本机 Stdio MCP [${rec.serverId}] 请求已取消`));
            }
          }
        }
        return null;
      }
      if (rec.child && rec.childReady && !rec.closed && rec.child.stdin && !rec.child.stdin.destroyed) {
        try {
          rec.child.stdin.write(JSON.stringify(msg) + '\n');
        } catch { /* ignore */ }
      }
      return null;
    }

    if (msg.method === 'ping') {
      return { jsonrpc: '2.0', id: msg.id, result: {} };
    }

    if (msg.method === 'initialize') {
      if (msg.params && typeof msg.params === 'object') {
        rec.initParams = msg.params;
      }
      if (!rec.child || !rec.childReady) {
        const cached = readLocalLazyCache(rec.cacheFile, rec.fingerprint);
        if (cached && cached.initResult && typeof cached.initResult === 'object') {
          return { jsonrpc: '2.0', id: msg.id, result: cached.initResult };
        }
        if (cached && cached.serverInfo && typeof cached.serverInfo === 'object') {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: cached.protocolVersion || (rec.initParams && rec.initParams.protocolVersion) || '2025-03-26',
              capabilities: cached.capabilities || {},
              serverInfo: cached.serverInfo,
            },
          };
        }
      }
      rec.inFlightCount += 1;
      clearUpstreamIdleTimer(rec);
      try {
        if (rec.child && rec.childReady) {
          const resp = await sendInternalLazyRequest(rec, 'initialize', msg.params, requestTimeoutMs, msg.id);
          if (resp && resp.result && typeof resp.result === 'object') {
            saveLocalLazyCache(rec, { initResult: resp.result });
          }
          return rewriteRpcResponseId(resp, msg.id);
        }
        const { initResp } = await ensureSessionUpstream(rec, msg);
        return rewriteRpcResponseId(initResp, msg.id);
      } finally {
        rec.inFlightCount = Math.max(0, rec.inFlightCount - 1);
        scheduleUpstreamIdleTimer(rec);
      }
    }

    const listKey = Object.prototype.hasOwnProperty.call(LIST_METHOD_TO_KEY, msg.method)
      ? LIST_METHOD_TO_KEY[msg.method]
      : '';
    const hasCursor = Boolean(msg.params && typeof msg.params === 'object' && msg.params.cursor);
    if (listKey && !hasCursor && !rec.dirtyKeys[listKey] && (!rec.child || !rec.childReady)) {
      const cached = listKey === 'tools'
        ? readCacheFile(rec.cacheFile, rec.fingerprint)
        : readLocalLazyCache(rec.cacheFile, rec.fingerprint);
      if (cached && !(cached.stale && cached.stale[listKey]) && Array.isArray(cached[listKey])) {
        return { jsonrpc: '2.0', id: msg.id, result: { [listKey]: cached[listKey] } };
      }
    }

    rec.inFlightCount += 1;
    clearUpstreamIdleTimer(rec);
    try {
      await ensureSessionUpstream(rec);
      const rawResp = await sendInternalLazyRequest(rec, msg.method, msg.params, requestTimeoutMs, msg.id);
      if (listKey && !hasCursor && rawResp && rawResp.result && !rawResp.result.nextCursor && Array.isArray(rawResp.result[listKey])) {
        saveLocalLazyCache(rec, { [listKey]: rawResp.result[listKey] });
        rec.dirtyKeys[listKey] = false;
      }
      return rewriteRpcResponseId(rawResp, msg.id);
    } finally {
      rec.inFlightCount = Math.max(0, rec.inFlightCount - 1);
      scheduleUpstreamIdleTimer(rec);
    }
  }

  function sendJsonRpcToSession(rec, msg, timeoutMs = requestTimeoutMs) {
    rec.lastUsedAt = Date.now();
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return Promise.resolve({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
    }
    if (rec.closed || !rec.child || !rec.child.stdin || rec.child.stdin.destroyed) {
      return Promise.reject(new Error(`本机 Stdio MCP [${rec.serverId}] 会话已关闭`));
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== null && msg.id !== undefined;
    if (!hasId) {
      try {
        rec.child.stdin.write(JSON.stringify(msg) + '\n');
      } catch { /* ignore */ }
      return Promise.resolve(null);
    }
    const internalId = rec.nextInternalId++;
    const key = String(internalId);
    const clientId = msg.id;
    const clientKey = String(clientId);
    const frame = { ...msg, id: internalId };
    const line = JSON.stringify(frame) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rec.pending.delete(key);
        if (rec.clientIdToInternal && rec.clientIdToInternal.get(clientKey) === internalId) {
          rec.clientIdToInternal.delete(clientKey);
        }
        reject(new Error(`本机 Stdio MCP [${rec.serverId}] 请求超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      rec.pending.set(key, { resolve, reject, timer, clientId });
      if (rec.clientIdToInternal) rec.clientIdToInternal.set(clientKey, internalId);
      try {
        rec.child.stdin.write(line);
      } catch (err) {
        clearTimeout(timer);
        rec.pending.delete(key);
        if (rec.clientIdToInternal && rec.clientIdToInternal.get(clientKey) === internalId) {
          rec.clientIdToInternal.delete(clientKey);
        }
        reject(err);
      }
    });
  }

  async function handleHttpProxy(entry, req, res) {
    if (!isLoopbackUrl(entry.url)) {
      sendSafeRpcError(res, 403, -32003, `拒绝代理非本机回环地址: ${entry.url}`);
      return;
    }
    const targetUrl = new URL(entry.url);
    const cleanHostname = String(targetUrl.hostname || '').replace(/^\[|\]$/g, '');
    const isGodotAi = entry.authType === 'godot-ai-capability';
    const baseHeaders = {};
    const safeForwardHeaders = [
      'content-type',
      'accept',
      'mcp-session-id',
      'mcp-protocol-version',
      'last-event-id',
      'content-length',
      'user-agent',
    ];
    for (const h of safeForwardHeaders) {
      const v = req.headers[h];
      if (v !== undefined) baseHeaders[h] = v;
    }

    const isBodilessMethod = req.method === 'GET'
      || req.method === 'HEAD'
      || req.method === 'DELETE'
      || req.method === 'OPTIONS';
    if (isBodilessMethod) {
      delete baseHeaders['content-length'];
    }

    let activePort = Number(targetUrl.port || 80);
    let activeCapPort = Number(entry.capabilityPort || targetUrl.port || 8000);
    let activeHost = targetUrl.host;
    let activeToken = '';

    if (isGodotAi) {
      const cached = healedGodotPorts.get(entry.id);
      if (cached) {
        if ((Date.now() - cached.at) < HEALED_GODOT_PORT_TTL_MS) {
          activePort = cached.port;
          activeCapPort = cached.capPort;
          activeHost = formatHostHeader(cleanHostname, activePort);
        } else {
          healedGodotPorts.delete(entry.id);
        }
      }
      activeToken = readGodotAiCapability(activeCapPort, capabilityDir || undefined) || '';
      if (!activeToken) {
        healedGodotPorts.delete(entry.id);
        const live = await discoverLiveGodotAiPort(targetUrl.hostname, capabilityDir || undefined, [activeCapPort, activePort]);
        if (live) {
          healedGodotPorts.set(entry.id, { port: live.port, capPort: live.port, at: Date.now() });
          activePort = live.port;
          activeCapPort = live.port;
          activeHost = formatHostHeader(cleanHostname, activePort);
          activeToken = live.token;
        } else {
          sendSafeRpcError(
            res,
            503,
            -32002,
            `本机 Godot AI 能力令牌文件不存在 (端口 ${activeCapPort})，请先打开或重启本机 Godot 编辑器并确认 Godot AI 插件已启用。`
          );
          return;
        }
      }
    }

    let bufferedBody = null;
    if (isGodotAi && req.method === 'POST') {
      try {
        bufferedBody = await readRequestBody(req);
      } catch (err) {
        sendSafeRpcError(res, err.statusCode || 400, -32700, err.message);
        return;
      }
    }

    let finished = false;
    let activeUpReq = null;
    const canReplay = bufferedBody !== null || isBodilessMethod;

    res.on('close', () => {
      if (!res.writableFinished && !finished && activeUpReq) {
        try { activeUpReq.destroy(); } catch { /* ignore */ }
      }
    });

    const forwardHttpAttempt = (attemptPort, attemptHost, attemptToken, attemptCapPort, retried) => {
      const outHeaders = {
        ...baseHeaders,
        host: attemptHost,
      };
      if (isGodotAi) {
        outHeaders.authorization = `Bearer ${attemptToken}`;
      } else if (entry.authType === 'bearer' && entry.bearerToken) {
        outHeaders.authorization = `Bearer ${entry.bearerToken}`;
      }
      if (bufferedBody !== null) {
        outHeaders['content-length'] = String(bufferedBody.length);
      }

      let attemptSettled = false;
      const upReq = http.request({
        hostname: cleanHostname,
        port: attemptPort,
        path: targetUrl.pathname + targetUrl.search,
        method: req.method,
        headers: outHeaders,
      }, async (upRes) => {
        const onUpResError = (err) => {
          if (attemptSettled || finished) return;
          attemptSettled = true;
          finished = true;
          if (!res.headersSent) {
            sendSafeRpcError(
              res,
              502,
              -32002,
              `本机 MCP [${entry.id}] 上游响应中断: ${(err && (err.code || err.message)) || err}`
            );
          } else if (!res.writableEnded) {
            try { res.end(); } catch { /* ignore */ }
          }
        };
        upRes.on('error', onUpResError);

        if (
          isGodotAi
          && upRes.statusCode === 401
          && !retried
          && !res.headersSent
          && !res.destroyed
          && !req.aborted
          && canReplay
        ) {
          attemptSettled = true;
          upRes.resume();
          const curCapFile = path.join(capabilityDir || resolveDefaultCapabilityDir(), `http-${attemptCapPort}.json`);
          capabilityTokenCache.delete(curCapFile);
          const refreshedToken = readGodotAiCapability(attemptCapPort, capabilityDir || undefined);
          if (refreshedToken && refreshedToken !== attemptToken) {
            forwardHttpAttempt(attemptPort, attemptHost, refreshedToken, attemptCapPort, true);
            return;
          }
          healedGodotPorts.delete(entry.id);
          const live = await discoverLiveGodotAiPort(targetUrl.hostname, capabilityDir || undefined, [attemptPort, attemptCapPort]);
          if (res.writableFinished || res.destroyed || req.aborted) {
            finished = true;
            return;
          }
          if (live) {
            healedGodotPorts.set(entry.id, { port: live.port, capPort: live.port, at: Date.now() });
            forwardHttpAttempt(live.port, formatHostHeader(cleanHostname, live.port), live.token, live.port, true);
            return;
          }
          finished = true;
          sendSafeRpcError(res, 401, -32001, `本机 Godot AI 认证失败 (HTTP 401)，请检查 Godot AI 插件或刷新令牌。`);
          return;
        }

        const respHeaders = {};
        const safeRespHeaders = [
          'content-type',
          'mcp-session-id',
          'mcp-protocol-version',
          'cache-control',
          'x-accel-buffering',
          'content-length',
          'transfer-encoding',
          'allow',
        ];
        for (const h of safeRespHeaders) {
          if (upRes.headers[h] !== undefined) {
            respHeaders[h] = upRes.headers[h];
          }
        }
        const ctype = String(upRes.headers['content-type'] || '').toLowerCase();
        if (!sanitizeOutput && !sanitizeText) {
          if (!res.headersSent) {
            res.writeHead(upRes.statusCode || 200, respHeaders);
            if (typeof res.flushHeaders === 'function') res.flushHeaders();
          }
          upRes.pipe(res);
          upRes.on('end', () => {
            attemptSettled = true;
            finished = true;
          });
          return;
        }

        if (ctype.includes('text/event-stream')) {
          delete respHeaders['content-length'];
          if (!res.headersSent) {
            res.writeHead(upRes.statusCode || 200, respHeaders);
            if (typeof res.flushHeaders === 'function') res.flushHeaders();
          }
          const sseDecoder = new StringDecoder('utf8');
          let sseBuf = '';
          const processSseLine = (rawLine) => {
            const hasCr = rawLine.endsWith('\r');
            const clean = hasCr ? rawLine.slice(0, -1) : rawLine;
            let outLine = clean;
            if (clean.startsWith('data:')) {
              const payloadStr = clean.slice(5).trimStart();
              if (payloadStr && payloadStr !== '[DONE]') {
                try {
                  const parsed = JSON.parse(payloadStr);
                  outLine = `data: ${JSON.stringify(applySanitizeValue(parsed))}`;
                } catch {
                  outLine = `data: ${applySanitizeText(payloadStr)}`;
                }
              }
            }
            if (!res.writableEnded) res.write(`${outLine}${hasCr ? '\r' : ''}\n`);
          };
          upRes.on('data', (chunk) => {
            sseBuf += Buffer.isBuffer(chunk) ? sseDecoder.write(chunk) : String(chunk);
            let idx;
            while ((idx = sseBuf.indexOf('\n')) !== -1) {
              const line = sseBuf.slice(0, idx);
              sseBuf = sseBuf.slice(idx + 1);
              processSseLine(line);
            }
          });
          let sseDone = false;
          const finishSse = () => {
            if (sseDone) return;
            sseDone = true;
            sseBuf += sseDecoder.end();
            let idx;
            while ((idx = sseBuf.indexOf('\n')) !== -1) {
              const line = sseBuf.slice(0, idx);
              sseBuf = sseBuf.slice(idx + 1);
              processSseLine(line);
            }
            if (sseBuf.length > 0) {
              processSseLine(sseBuf);
              sseBuf = '';
            }
            attemptSettled = true;
            finished = true;
            if (!res.writableEnded) res.end();
          };
          upRes.on('end', finishSse);
          upRes.on('close', finishSse);
          return;
        }

        if (ctype.includes('application/json') || ctype.includes('application/problem+json') || ctype.startsWith('text/')) {
          const chunks = [];
          let total = 0;
          let overflowed = false;
          const maxRespBytes = MAX_BODY_BYTES * 2;
          upRes.on('data', (chunk) => {
            if (overflowed) return;
            total += chunk.length;
            if (total > maxRespBytes) {
              overflowed = true;
              attemptSettled = true;
              finished = true;
              try { upRes.destroy(); } catch { /* ignore */ }
              sendSafeRpcError(res, 502, -32002, `本机 MCP [${entry.id}] 响应体积超限`);
              return;
            }
            chunks.push(chunk);
          });
          upRes.on('end', () => {
            if (overflowed || attemptSettled) return;
            attemptSettled = true;
            finished = true;
            const rawText = Buffer.concat(chunks).toString('utf8');
            let outText = rawText;
            if (rawText.trim()) {
              try {
                const parsed = JSON.parse(rawText);
                outText = JSON.stringify(applySanitizeValue(parsed));
              } catch {
                outText = applySanitizeText(rawText);
              }
            }
            const outBuf = Buffer.from(outText, 'utf8');
            delete respHeaders['transfer-encoding'];
            respHeaders['content-length'] = String(outBuf.length);
            if (!res.headersSent) {
              res.writeHead(upRes.statusCode || 200, respHeaders);
            }
            if (!res.writableEnded) res.end(outBuf);
          });
          upRes.on('close', () => {
            if (overflowed || attemptSettled) return;
            attemptSettled = true;
            finished = true;
            if (!res.headersSent) {
              sendSafeRpcError(res, 502, -32002, `本机 MCP [${entry.id}] 上游连接提前中断`);
            } else if (!res.writableEnded) {
              res.end();
            }
          });
          return;
        }

        if (!res.headersSent) {
          res.writeHead(upRes.statusCode || 200, respHeaders);
          if (typeof res.flushHeaders === 'function') res.flushHeaders();
        }
        upRes.pipe(res);
        upRes.on('end', () => {
          attemptSettled = true;
          finished = true;
        });
      });

      activeUpReq = upReq;

      upReq.setTimeout(requestTimeoutMs, () => {
        upReq.destroy(Object.assign(new Error('Upstream HTTP MCP request timed out'), { code: 'ETIMEDOUT' }));
      });

      upReq.on('error', async (err) => {
        if (attemptSettled || finished) return;
        attemptSettled = true;
        const canHealRetry = isGodotAi
          && !retried
          && !res.headersSent
          && !res.destroyed
          && !req.aborted
          && canReplay
          && err
          && (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET');
        if (canHealRetry) {
          healedGodotPorts.delete(entry.id);
          const live = await discoverLiveGodotAiPort(targetUrl.hostname, capabilityDir || undefined, [attemptPort, attemptCapPort]);
          if (res.writableFinished || res.destroyed) {
            finished = true;
            return;
          }
          if (live) {
            healedGodotPorts.set(entry.id, { port: live.port, capPort: live.port, at: Date.now() });
            forwardHttpAttempt(live.port, formatHostHeader(cleanHostname, live.port), live.token, live.port, true);
            return;
          }
        }
        finished = true;
        if (!res.headersSent) {
          sendSafeRpcError(
            res,
            503,
            -32002,
            `本机 MCP [${entry.id}] 无法连接 (${attemptHost}): ${err.code || err.message}。请确认对应本机软件已启动。`
          );
        } else {
          try { res.end(); } catch { /* ignore */ }
        }
      });

      if (bufferedBody !== null) {
        if (bufferedBody.length > 0) upReq.write(bufferedBody);
        upReq.end();
      } else if (isGodotAi && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE' || req.method === 'OPTIONS')) {
        upReq.end();
      } else {
        req.pipe(upReq);
      }
    };

    forwardHttpAttempt(activePort, activeHost, activeToken, activeCapPort, false);
  }

  async function handleStdioProxy(entry, req, res) {
    if (req.method === 'GET') {
      const msg = Buffer.from('Method Not Allowed', 'utf8');
      res.writeHead(405, {
        Allow: 'POST, DELETE, OPTIONS',
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': msg.length,
        Connection: 'close',
      });
      res.end(msg);
      return;
    }

    if (req.method === 'DELETE') {
      const sid = String(req.headers['mcp-session-id'] || '').trim();
      if (sid) destroySession(entry.id, sid, 'client_delete');
      res.writeHead(204, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      sendSafeRpcError(res, 405, -32601, 'Method Not Allowed');
      return;
    }

    let rawBody;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      sendSafeRpcError(res, err.statusCode || 400, -32700, err.message);
      return;
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (err) {
      sendSafeRpcError(res, 400, -32700, `Invalid JSON: ${err.message}`);
      return;
    }
    if (!payload || typeof payload !== 'object') {
      sendSafeRpcError(res, 400, -32600, 'Invalid Request: expected JSON-RPC object or array');
      return;
    }

    const reqSessionId = String(req.headers['mcp-session-id'] || '').trim();
    const m = getServerSessionMap(entry.id);
    const items = Array.isArray(payload) ? payload : [payload];
    const isInit = items.some((x) => x && x.method === 'initialize');

    let rec = reqSessionId ? m.get(reqSessionId) : null;
    let createdNew = false;
    if (!rec) {
      if (reqSessionId && !isInit) {
        sendSafeRpcError(res, 404, -32000, `MCP 会话 ${reqSessionId} 已过期或不存在，请重新 initialize`);
        return;
      }
      if (!isInit) {
        sendSafeRpcError(res, 400, -32000, '缺少 Mcp-Session-Id 且非 initialize 请求');
        return;
      }
      try {
        rec = lazyMode ? createLazySession(entry) : spawnStdioSession(entry);
        createdNew = true;
      } catch (err) {
        sendSafeRpcError(res, 503, -32002, `无法启动本机 Stdio MCP [${entry.id}]: ${err.message}`);
        return;
      }
    }

    try {
      if (Array.isArray(payload)) {
        const responses = [];
        let initFailed = false;
        for (const msg of payload) {
          try {
            const r = rec.lazy ? await dispatchLazyMessage(rec, msg) : await sendJsonRpcToSession(rec, msg);
            if (r !== null) {
              if (createdNew && msg && msg.method === 'initialize' && r.error) {
                initFailed = true;
              }
              responses.push(applySanitizeValue(r));
            }
          } catch (itemErr) {
            if (createdNew && msg && msg.method === 'initialize') {
              initFailed = true;
            }
            const hasItemId = msg && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
            if (hasItemId) {
              responses.push({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32002,
                  message: applySanitizeText(itemErr && itemErr.message ? itemErr.message : itemErr),
                },
              });
            }
          }
        }
        if (createdNew && initFailed) {
          destroySession(entry.id, rec.id, 'init_error');
          if (!responses.length) {
            res.writeHead(202, { 'Content-Length': 0, Connection: 'close' });
            res.end();
            return;
          }
          sendJsonResponse(res, 200, responses);
          return;
        }
        if (!responses.length) {
          res.writeHead(202, { 'Content-Length': 0, 'Mcp-Session-Id': rec.id, Connection: 'close' });
          res.end();
          return;
        }
        sendJsonResponse(res, 200, responses, { 'Mcp-Session-Id': rec.id });
        return;
      }

      const resp = rec.lazy ? await dispatchLazyMessage(rec, payload) : await sendJsonRpcToSession(rec, payload);
      if (resp === null) {
        res.writeHead(202, { 'Content-Length': 0, 'Mcp-Session-Id': rec.id, Connection: 'close' });
        res.end();
        return;
      }
      sendJsonResponse(res, 200, applySanitizeValue(resp), { 'Mcp-Session-Id': rec.id });
    } catch (err) {
      if (createdNew && (!rec.lazy || !rec.childReady)) {
        destroySession(entry.id, rec.id, 'init_error');
      }
      const rpcId = (!Array.isArray(payload) && payload && Object.prototype.hasOwnProperty.call(payload, 'id')) ? payload.id : null;
      sendSafeRpcError(res, 502, -32002, err && err.message ? err.message : err, rpcId);
    }
  }

  async function handleRequest(req, res, urlObj) {
    const pathname = urlObj && urlObj.pathname ? urlObj.pathname : '';
    if (!pathname.startsWith('/mcp-proxy/')) return false;
    const rest = pathname.slice('/mcp-proxy/'.length);
    if (!rest || rest.includes('/')) {
      sendSafeRpcError(res, 404, -32001, '无效的 /mcp-proxy/<id> 路径');
      return true;
    }
    const id = decodeURIComponent(rest).trim().toLowerCase();
    const entries = loadEntries() || [];
    const entry = entries.find((e) => e && e.id === id);
    if (!entry) {
      sendSafeRpcError(res, 404, -32001, `未找到本机 MCP 服务: ${id}`);
      return true;
    }
    if (entry.enabled === false) {
      sendSafeRpcError(res, 403, -32001, `本机 MCP 服务 [${id}] 当前处于停用状态`);
      return true;
    }
    if (entry.transport === 'http') {
      await handleHttpProxy(entry, req, res);
      return true;
    }
    if (entry.transport === 'stdio') {
      await handleStdioProxy(entry, req, res);
      return true;
    }
    sendSafeRpcError(res, 400, -32600, `未知传输类型: ${entry.transport}`);
    return true;
  }

  async function probeEntry(entry) {
    if (!entry || typeof entry !== 'object') {
      return { online: false, status: 'invalid', detail: '无效配置' };
    }
    if (entry.transport === 'stdio') {
      const unwrapped = unwrapLazyCommand(entry.command, entry.args);
      const exists = commandExistsSync(unwrapped.command);
      const m = serverSessions.get(entry.id);
      const activeSessions = m ? m.size : 0;
      let activeChildren = 0;
      if (m) {
        for (const r of m.values()) {
          if (r && r.child && !r.closed) activeChildren += 1;
        }
      }
      let lazyCached = false;
      let cachedTools = null;
      if (lazyMode) {
        const cacheFile = path.join(cacheDir, `${sanitizeId(entry.id)}.json`);
        const fp = computeFingerprint(unwrapped.command, unwrapped.args, { cwd: entry.cwd || '' });
        const cached = readCacheFile(cacheFile, fp);
        if (cached && Array.isArray(cached.tools)) {
          lazyCached = true;
          cachedTools = cached.tools.length;
        }
      }
      let detail = '未找到可执行命令';
      if (exists) {
        if (activeChildren > 0) {
          detail = `已就绪 (${activeChildren} 进程 / ${activeSessions} 会话活跃)`;
        } else if (lazyCached) {
          detail = `命令就绪（惰性缓存 ${cachedTools} 工具，按需拉起）`;
        } else if (activeSessions > 0) {
          detail = `已就绪 (${activeSessions} 会话活跃)`;
        } else {
          detail = '命令就绪（按需拉起）';
        }
      }
      const out = {
        online: exists,
        status: exists ? 'ready' : 'missing',
        activeSessions,
        activeChildren,
        detail,
      };
      if (lazyMode) {
        out.lazyCached = lazyCached;
        out.cachedTools = cachedTools;
      }
      return out;
    }
    if (entry.transport === 'http') {
      if (!isLoopbackUrl(entry.url)) {
        return { online: false, status: 'blocked', detail: '仅允许本机回环地址' };
      }
      const targetUrl = new URL(entry.url);
      if (entry.authType === 'godot-ai-capability') {
        const configuredPort = Number(targetUrl.port || 80);
        const capPort = Number(entry.capabilityPort || targetUrl.port || 8000);
        const excludePorts = [capPort, configuredPort];
        const cached = healedGodotPorts.get(entry.id);
        if (cached) {
          if ((Date.now() - cached.at) < HEALED_GODOT_PORT_TTL_MS && cached.port !== configuredPort) {
            const cachedToken = readGodotAiCapability(cached.capPort, capabilityDir || undefined);
            if (cachedToken) {
              const cachedProbe = await probeGodotAiStatus(targetUrl.hostname, cached.port, cachedToken, 1500);
              if (cachedProbe.online) {
                cached.at = Date.now();
                return {
                  online: true,
                  status: 'online',
                  version: cachedProbe.version,
                  activePort: cached.port,
                  healedFromPort: configuredPort,
                  detail: `在线 (${targetUrl.hostname}:${cached.port}${cachedProbe.version ? ` · v${cachedProbe.version}` : ''} · 自动自愈)`,
                };
              }
              excludePorts.push(cached.port);
            }
          }
          healedGodotPorts.delete(entry.id);
        }
        const token = readGodotAiCapability(capPort, capabilityDir || undefined);
        let offlineResult;
        if (!token) {
          offlineResult = { online: false, status: 'offline', detail: `未检测到能力令牌 (端口 ${capPort} 未启动)` };
        } else {
          const probeRes = await probeGodotAiStatus(targetUrl.hostname, configuredPort, token, 1500);
          if (probeRes.online) {
            healedGodotPorts.delete(entry.id);
            return {
              online: true,
              status: 'online',
              version: probeRes.version,
              detail: `在线 (${targetUrl.host}${probeRes.version ? ` · v${probeRes.version}` : ''})`,
            };
          }
          if (probeRes.statusCode > 0) {
            offlineResult = { online: false, status: 'offline', detail: `状态码 HTTP ${probeRes.statusCode}` };
          } else if (probeRes.error === 'timeout') {
            offlineResult = { online: false, status: 'offline', detail: `探测超时 (${targetUrl.host})` };
          } else {
            offlineResult = { online: false, status: 'offline', detail: `未监听 (${targetUrl.host})，请重启 Godot 编辑器` };
          }
        }
        const live = await discoverLiveGodotAiPort(targetUrl.hostname, capabilityDir || undefined, excludePorts);
        if (live) {
          healedGodotPorts.set(entry.id, { port: live.port, capPort: live.port, at: Date.now() });
          return {
            online: true,
            status: 'online',
            version: live.version,
            activePort: live.port,
            healedFromPort: Number(targetUrl.port || capPort),
            detail: `在线 (${targetUrl.hostname}:${live.port}${live.version ? ` · v${live.version}` : ''} · 自动自愈)`,
          };
        }
        return offlineResult;
      }
      return await new Promise((resolve) => {
        const headers = { host: targetUrl.host };
        if (entry.authType === 'bearer' && entry.bearerToken) {
          headers.authorization = `Bearer ${entry.bearerToken}`;
        }
        const req = http.request({
          hostname: String(targetUrl.hostname || '').replace(/^\[|\]$/g, ''),
          port: Number(targetUrl.port || 80),
          path: targetUrl.pathname,
          method: 'GET',
          headers,
          timeout: 1500,
        }, (resp) => {
          resp.resume();
          resolve({
            online: resp.statusCode < 500,
            status: resp.statusCode < 500 ? 'online' : 'error',
            detail: `端口可达 (HTTP ${resp.statusCode})`,
          });
        });
        req.on('timeout', () => {
          try { req.destroy(); } catch { /* ignore */ }
          resolve({ online: false, status: 'offline', detail: `探测超时 (${targetUrl.host})` });
        });
        req.on('error', () => {
          resolve({ online: false, status: 'offline', detail: `未监听 (${targetUrl.host})` });
        });
        req.end();
      });
    }
    return { online: false, status: 'invalid', detail: '未知传输类型' };
  }

  function shutdownAll() {
    for (const [serverId, m] of serverSessions.entries()) {
      for (const sid of Array.from(m.keys())) {
        destroySession(serverId, sid, 'shutdown');
      }
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  let sweepTimer = setInterval(() => {
    const cutoff = Date.now() - sessionIdleMs;
    for (const [serverId, m] of serverSessions.entries()) {
      for (const [sid, rec] of Array.from(m.entries())) {
        if (rec.lastUsedAt < cutoff) {
          destroySession(serverId, sid, 'idle_timeout');
        }
      }
    }
  }, Math.min(60000, Math.max(5000, Math.floor(sessionIdleMs / 4))));
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

  return {
    handleRequest,
    probeEntry,
    shutdownAll,
    _sessions: serverSessions,
  };
}

module.exports = {
  createLocalMcpProxy,
  readGodotAiCapability,
  listGodotAiCapabilityPorts,
  isLoopbackUrl,
  resolveDefaultCapabilityDir,
  commandExistsSync,
};
