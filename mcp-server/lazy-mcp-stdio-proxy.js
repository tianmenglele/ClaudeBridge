#!/usr/bin/env node
'use strict';
/**
 * Lazy-spawn stdio MCP proxy with cached manifest and idle upstream shutdown.
 * Zero third-party dependencies.
 *
 * Usage:
 *   node lazy-mcp-stdio-proxy.js --id <serverId> --cache-dir <dir>
 *        [--idle-ms 300000] [--request-timeout-ms 60000] [--warm-only]
 *        -- <upstreamCmd> [upstreamArgs...]
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { spawn, execFileSync } = require('node:child_process');

const DEFAULT_IDLE_MS = 300000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const DEFAULT_INIT_TIMEOUT_MS = 30000;
const STDERR_RING_LIMIT = 4096;
const CACHE_VERSION = 1;

function parseArgs(argv) {
  const opts = {
    id: '',
    cacheDir: '',
    idleMs: DEFAULT_IDLE_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    initTimeoutMs: DEFAULT_INIT_TIMEOUT_MS,
    warmOnly: false,
    upstreamCmd: '',
    upstreamArgs: [],
  };

  let sepIdx = argv.indexOf('--');
  const flagPart = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv;
  const cmdPart = sepIdx >= 0 ? argv.slice(sepIdx + 1) : [];

  for (let i = 0; i < flagPart.length; i += 1) {
    const a = flagPart[i];
    if (a === '--id') {
      opts.id = String(flagPart[i + 1] || '');
      i += 1;
    } else if (a === '--cache-dir') {
      opts.cacheDir = String(flagPart[i + 1] || '');
      i += 1;
    } else if (a === '--idle-ms') {
      const n = Number(flagPart[i + 1]);
      if (Number.isFinite(n) && n > 0) opts.idleMs = Math.floor(n);
      i += 1;
    } else if (a === '--request-timeout-ms') {
      const n = Number(flagPart[i + 1]);
      if (Number.isFinite(n) && n > 0) opts.requestTimeoutMs = Math.floor(n);
      i += 1;
    } else if (a === '--init-timeout-ms') {
      const n = Number(flagPart[i + 1]);
      if (Number.isFinite(n) && n > 0) opts.initTimeoutMs = Math.floor(n);
      i += 1;
    } else if (a === '--warm-only') {
      opts.warmOnly = true;
    }
  }

  if (cmdPart.length > 0) {
    opts.upstreamCmd = String(cmdPart[0] || '');
    opts.upstreamArgs = cmdPart.slice(1).map((x) => String(x));
  }
  return opts;
}

function sanitizeId(raw) {
  const s = String(raw || '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return s || 'mcp';
}

function statMtimeSafe(filePath) {
  try {
    if (!filePath || !path.isAbsolute(filePath)) return 0;
    const st = fs.statSync(filePath);
    return st && st.isFile() ? Math.floor(st.mtimeMs) : 0;
  } catch {
    return 0;
  }
}

function computeFingerprint(upstreamCmd, upstreamArgs, extra) {
  const args = Array.isArray(upstreamArgs) ? upstreamArgs : [];
  const parts = [String(upstreamCmd || ''), String(statMtimeSafe(upstreamCmd))];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] || '');
    parts.push(arg);
    if (path.isAbsolute(arg) || /\.[a-z0-9]{1,6}$/i.test(arg)) {
      const abs = path.isAbsolute(arg) ? arg : path.resolve(arg);
      parts.push(String(statMtimeSafe(abs)));
    }
  }
  const cwd = extra && typeof extra === 'object' && typeof extra.cwd === 'string' ? extra.cwd.trim() : '';
  if (cwd) {
    parts.push('cwd:' + cwd);
  }
  return crypto.createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 24);
}

const CMD_META_RE = /([()%!^"<>&|])/g;
const CMD_EXE_META_RE = /([()%!^"<>&|;, ])/g;

function quoteCmdExe(token) {
  const s = String(token == null ? '' : token);
  if (!s) return '""';
  if (!/[\s"&|<>^()%!;,]/.test(s)) return s;
  // 命令路径只经过 cmd /c 首轮解析，单次 ^ 转义即可兼容空格与元字符
  return s.replace(CMD_EXE_META_RE, '^$1');
}

function quoteCmdToken(token) {
  const s = String(token == null ? '' : token);
  if (!s) return '""';
  if (!/[\s"&|<>^()%!;,=*?[\]]/.test(s)) return s;
  // 参数经过 cmd /c 与 .cmd %* 两轮解析，先按 MSVCRT 规则转义并加引号，再双重 ^ 转义防展开与注入
  let out = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  out = `"${out}"`;
  out = out.replace(CMD_META_RE, '^$1').replace(CMD_META_RE, '^$1');
  return out;
}

function buildSpawnSpec(cmd, args) {
  const safeArgs = Array.isArray(args) ? args.map((x) => String(x)) : [];
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(cmd || ''))) {
    const fullLine = [quoteCmdExe(cmd), ...safeArgs.map(quoteCmdToken)].join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', '"' + fullLine + '"'],
      spawnOptions: { windowsVerbatimArguments: true },
    };
  }
  return { command: String(cmd), args: safeArgs, spawnOptions: {} };
}

function unwrapLazyCommand(command, args) {
  const safeArgs = Array.isArray(args) ? [...args] : [];
  const wrapperIdx = safeArgs.findIndex((a) => /(?:^|[\\/])lazy-mcp-stdio-proxy\.js$/i.test(String(a || '').trim()));
  if (wrapperIdx >= 0) {
    const sepIdx = safeArgs.indexOf('--', wrapperIdx + 1);
    if (sepIdx >= 0 && sepIdx + 1 < safeArgs.length) {
      const innerCmd = String(safeArgs[sepIdx + 1] || '');
      if (innerCmd) {
        return {
          command: innerCmd,
          args: safeArgs.slice(sepIdx + 2),
          unwrapped: true,
        };
      }
    }
  }
  return { command, args: safeArgs, unwrapped: false };
}

function readCacheFile(cacheFile, expectedFingerprint) {
  try {
    if (!cacheFile || !fs.existsSync(cacheFile)) return null;
    const raw = fs.readFileSync(cacheFile, 'utf8');
    const data = JSON.parse(raw);
    if (!data || data.version !== CACHE_VERSION) return null;
    if (expectedFingerprint && data.fingerprint !== expectedFingerprint) return null;
    if (!Array.isArray(data.tools)) return null;
    return data;
  } catch {
    return null;
  }
}

function writeCacheAtomic(cacheFile, payload) {
  if (!cacheFile) return;
  const dir = path.dirname(cacheFile);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpFile = cacheFile + '.' + process.pid + '.' + Date.now() + '.' + rand + '.tmp';
  fs.writeFileSync(tmpFile, JSON.stringify(payload) + '\n', 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tmpFile, cacheFile);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        try { fs.unlinkSync(cacheFile); } catch { /* ignore */ }
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  if (lastErr) throw lastErr;
}

function appendStderrRing(prev, chunk) {
  const next = prev + chunk;
  if (next.length <= STDERR_RING_LIMIT) return next;
  return next.slice(next.length - STDERR_RING_LIMIT);
}

function killPidTreeSync(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
    } catch { /* process may have already exited */ }
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch { /* ignore */ }
  }
}

const MAX_LINE_BUFFER_CHARS = 32 * 1024 * 1024;

function createLineParser(onLine) {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let dropping = false;
  function drain(flushAll) {
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (dropping) {
        dropping = false;
        continue;
      }
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.trim()) onLine(line);
    }
    if (dropping) {
      buf = '';
      if (flushAll) dropping = false;
      return;
    }
    if (buf.length > MAX_LINE_BUFFER_CHARS) {
      buf = '';
      dropping = true;
      return;
    }
    if (flushAll && buf) {
      let tail = buf;
      buf = '';
      if (tail.endsWith('\r')) tail = tail.slice(0, -1);
      if (tail.trim()) onLine(tail);
    }
  }
  return {
    push(chunk) {
      if (Buffer.isBuffer(chunk)) {
        buf += decoder.write(chunk);
      } else {
        buf += String(chunk || '');
      }
      drain(false);
    },
    flush() {
      const tail = decoder.end();
      if (tail) buf += tail;
      drain(true);
    },
    reset() {
      decoder.end();
      buf = '';
      dropping = false;
    },
  };
}

function isRequestMsg(msg) {
  return Boolean(
    msg &&
    typeof msg === 'object' &&
    Object.prototype.hasOwnProperty.call(msg, 'id') &&
    msg.id !== undefined &&
    msg.id !== null &&
    typeof msg.method === 'string'
  );
}

function isResponseMsg(msg) {
  return Boolean(
    msg &&
    typeof msg === 'object' &&
    Object.prototype.hasOwnProperty.call(msg, 'id') &&
    msg.id !== undefined &&
    msg.id !== null &&
    !msg.method &&
    (Object.prototype.hasOwnProperty.call(msg, 'result') || Object.prototype.hasOwnProperty.call(msg, 'error'))
  );
}

function isNotificationMsg(msg) {
  return Boolean(
    msg &&
    typeof msg === 'object' &&
    typeof msg.method === 'string' &&
    (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined || msg.id === null)
  );
}

function createProxy(opts) {
  const safeId = sanitizeId(opts.id || path.basename(opts.upstreamCmd || 'mcp'));
  const cacheFile = opts.cacheDir ? path.join(opts.cacheDir, safeId + '.json') : '';
  const fingerprint = computeFingerprint(opts.upstreamCmd, opts.upstreamArgs);

  let cache = readCacheFile(cacheFile, fingerprint);
  let lastInitParams = {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'lazy-mcp-stdio-proxy', version: '1.0.0' },
  };
  let clientInitialized = false;
  const dirtyFlags = {
    tools: Boolean(cache && cache.stale && cache.stale.tools),
    resources: Boolean(cache && cache.stale && cache.stale.resources),
    prompts: Boolean(cache && cache.stale && cache.stale.prompts),
  };
  const dirtyGen = { tools: 0, resources: 0, prompts: 0 };

  function isAnyDirty() {
    return dirtyFlags.tools || dirtyFlags.resources || dirtyFlags.prompts;
  }

  function markListDirty(key) {
    if (!Object.prototype.hasOwnProperty.call(dirtyFlags, key)) return;
    dirtyFlags[key] = true;
    dirtyGen[key] += 1;
    if (cache) {
      saveCacheSnapshot(null, {}, null);
    }
  }

  let upstream = null; // { child, pending: Map<intId, {resolve,reject,timer}>, upstreamReqIds: Set<string>, stderr, parser, closing, ready, sentInitialized }
  let startingPromise = null;
  let stoppingPromise = null;
  const clientIdToInternal = new Map(); // String(clientId) -> { rec, internalId }
  let nextInternalId = 1;
  let inFlightCount = 0;
  let idleTimer = null;
  let drainTimer = null;
  let shuttingDown = false;
  let stdinClosed = false;

  function writeStdout(obj) {
    if (shuttingDown) return;
    try {
      process.stdout.write(JSON.stringify(obj) + '\n');
    } catch { /* ignore broken pipe */ }
  }

  function writeResult(id, result) {
    writeStdout({ jsonrpc: '2.0', id, result });
  }

  function writeError(id, code, message) {
    writeStdout({ jsonrpc: '2.0', id, error: { code, message: String(message || 'Internal error') } });
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleTimer() {
    clearIdleTimer();
    if (!upstream || !upstream.ready || inFlightCount > 0 || shuttingDown) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (upstream && upstream.ready && inFlightCount === 0 && !shuttingDown) {
        stopUpstream('idle-timeout', false);
      }
    }, opts.idleMs);
    if (idleTimer && typeof idleTimer.unref === 'function') {
      idleTimer.unref();
    }
  }

  function failAllPending(rec, reason) {
    if (!rec) return;
    const tail = rec.stderr && rec.stderr.trim() ? ' | stderr: ' + rec.stderr.trim().slice(-400) : '';
    for (const [reqId, entry] of rec.pending.entries()) {
      clearTimeout(entry.timer);
      rec.pending.delete(reqId);
      if (entry.clientKey) clientIdToInternal.delete(entry.clientKey);
      entry.reject(new Error('Upstream MCP [' + safeId + '] closed (' + reason + ')' + tail));
    }
    rec.upstreamReqIds.clear();
  }

  function stopUpstream(reason, syncKill, targetRec) {
    clearIdleTimer();
    const rec = targetRec || upstream;
    if (!targetRec || upstream === targetRec) {
      upstream = null;
    }
    if (!rec || rec.closing) return stoppingPromise || Promise.resolve();
    rec.closing = true;
    rec.ready = false;
    failAllPending(rec, reason || 'stopped');
    const child = rec.child;
    if (!child) return Promise.resolve();
    const pid = child.pid;
    try {
      if (child.stdin && !child.stdin.destroyed) child.stdin.end();
    } catch { /* ignore */ }
    if (syncKill) {
      killPidTreeSync(pid);
      return Promise.resolve();
    }
    const stopDone = new Promise((resolve) => {
      let settled = false;
      let killTimer = null;
      function finish() {
        if (settled) return;
        settled = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (stoppingPromise === stopDone) stoppingPromise = null;
        resolve();
      }
      child.once('exit', () => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (process.platform === 'win32' && pid) {
          killPidTreeSync(pid);
        }
        finish();
      });
      try {
        if (!child.killed) child.kill();
      } catch { /* ignore */ }
      if (process.platform === 'win32' && pid) {
        killTimer = setTimeout(() => {
          killTimer = null;
          killPidTreeSync(pid);
          finish();
        }, 300);
        if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
      } else {
        killTimer = setTimeout(() => {
          killTimer = null;
          finish();
        }, 300);
        if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
      }
    });
    stoppingPromise = stopDone;
    return stopDone;
  }

  function sendRawToUpstream(rec, payload) {
    if (!rec || rec.closing || !rec.child || !rec.child.stdin || rec.child.stdin.destroyed) {
      throw new Error('Upstream MCP [' + safeId + '] stdin unavailable');
    }
    rec.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  function sendUpstreamRequest(rec, method, params, timeoutMs, clientId) {
    const reqId = nextInternalId++;
    const limit = timeoutMs || opts.requestTimeoutMs;
    const clientKey = (clientId !== undefined && clientId !== null) ? String(clientId) : '';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rec.pending.delete(reqId);
        if (clientKey && clientIdToInternal.get(clientKey)?.internalId === reqId) {
          clientIdToInternal.delete(clientKey);
        }
        reject(new Error('Upstream MCP [' + safeId + '] timed out on ' + method + ' (' + limit + 'ms)'));
      }, limit);
      if (timer && typeof timer.unref === 'function') timer.unref();
      rec.pending.set(reqId, { resolve, reject, timer, clientKey });
      if (clientKey) clientIdToInternal.set(clientKey, { rec, internalId: reqId });
      try {
        const frame = { jsonrpc: '2.0', id: reqId, method };
        if (params !== undefined) frame.params = params;
        sendRawToUpstream(rec, frame);
      } catch (err) {
        clearTimeout(timer);
        rec.pending.delete(reqId);
        if (clientKey && clientIdToInternal.get(clientKey)?.internalId === reqId) {
          clientIdToInternal.delete(clientKey);
        }
        reject(err);
      }
    });
  }

  function sendUpstreamNotification(rec, method, params) {
    try {
      const frame = { jsonrpc: '2.0', method };
      if (params !== undefined) frame.params = params;
      sendRawToUpstream(rec, frame);
    } catch { /* ignore */ }
  }

  function handleUpstreamMessage(rec, msg) {
    if (isResponseMsg(msg)) {
      const pending = rec.pending.get(msg.id);
      if (!pending) return;
      rec.pending.delete(msg.id);
      if (pending.clientKey && clientIdToInternal.get(pending.clientKey)?.internalId === msg.id) {
        clientIdToInternal.delete(pending.clientKey);
      }
      clearTimeout(pending.timer);
      if (Object.prototype.hasOwnProperty.call(msg, 'error') && msg.error) {
        const errObj = new Error(msg.error.message || 'Upstream RPC error');
        errObj.rpcError = msg.error;
        pending.reject(errObj);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    if (isNotificationMsg(msg)) {
      if (msg.method === 'notifications/tools/list_changed') {
        markListDirty('tools');
      } else if (msg.method === 'notifications/resources/list_changed') {
        markListDirty('resources');
      } else if (msg.method === 'notifications/prompts/list_changed') {
        markListDirty('prompts');
      }
      writeStdout(msg);
      return;
    }
    if (isRequestMsg(msg)) {
      rec.upstreamReqIds.add(String(msg.id));
      writeStdout(msg);
    }
  }

  async function spawnAndInitUpstream() {
    clearIdleTimer();
    if (stoppingPromise) {
      await stoppingPromise;
    }
    const spawnFn = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn;
    const spec = buildSpawnSpec(opts.upstreamCmd, opts.upstreamArgs);
    const spawnOpts = {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      env: opts.env || process.env,
      ...(spec.spawnOptions || {}),
    };
    if (opts.cwd && fs.existsSync(opts.cwd)) {
      spawnOpts.cwd = opts.cwd;
    }
    const child = spawnFn(spec.command, spec.args, spawnOpts);
    if (child.stdin) child.stdin.on('error', () => {});

    const rec = {
      child,
      pending: new Map(),
      upstreamReqIds: new Set(),
      stderr: '',
      closing: false,
      ready: false,
      sentInitialized: false,
      parser: createLineParser((line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        handleUpstreamMessage(rec, msg);
      }),
    };

    child.stdout.on('data', (chunk) => {
      rec.parser.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      rec.stderr = appendStderrRing(rec.stderr, chunk);
    });
    child.on('error', (err) => {
      rec.stderr = appendStderrRing(rec.stderr, '\nSPAWN_ERROR: ' + err.message);
      if (upstream === rec) upstream = null;
      rec.closing = true;
      rec.ready = false;
      failAllPending(rec, 'spawn-error');
    });
    child.on('exit', (code, signal) => {
      try { rec.parser.flush(); } catch { /* ignore */ }
      if (upstream === rec) upstream = null;
      rec.closing = true;
      rec.ready = false;
      failAllPending(rec, 'exit:' + (code != null ? code : signal));
    });

    try {
      const initRes = await sendUpstreamRequest(rec, 'initialize', lastInitParams, opts.initTimeoutMs);
      if (rec.closing) {
        throw new Error('Upstream MCP [' + safeId + '] closed during initialize');
      }
      if (clientInitialized || opts.warmOnly) {
        sendUpstreamNotification(rec, 'notifications/initialized');
        rec.sentInitialized = true;
      }
      rec.ready = true;
      upstream = rec;
      return { rec, initRes };
    } catch (err) {
      stopUpstream('init-failed', true, rec);
      throw err;
    }
  }

  function ensureUpstream() {
    if (upstream && upstream.ready && !upstream.closing) {
      clearIdleTimer();
      return Promise.resolve({ rec: upstream, initRes: null });
    }
    if (startingPromise) return startingPromise;
    startingPromise = spawnAndInitUpstream().finally(() => {
      startingPromise = null;
    });
    return startingPromise;
  }

  function saveCacheSnapshot(initRes, lists, clearKeys) {
    if (!cacheFile) return;
    if (!cache && !(initRes && typeof initRes === 'object')) return;
    const prev = cache || {};
    const safeLists = lists && typeof lists === 'object' ? lists : {};
    const nextStale = {
      tools: Boolean(dirtyFlags.tools),
      resources: Boolean(dirtyFlags.resources),
      prompts: Boolean(dirtyFlags.prompts),
    };
    if (Array.isArray(clearKeys)) {
      for (const key of clearKeys) {
        if (Object.prototype.hasOwnProperty.call(dirtyFlags, key)) {
          dirtyFlags[key] = false;
          nextStale[key] = false;
        }
      }
    }
    const snap = {
      version: CACHE_VERSION,
      id: safeId,
      fingerprint,
      cachedAt: new Date().toISOString(),
      protocolVersion: (initRes && initRes.protocolVersion) || prev.protocolVersion || '2025-03-26',
      serverInfo: (initRes && initRes.serverInfo) || prev.serverInfo || { name: safeId, version: '0.0.0' },
      capabilities: (initRes && initRes.capabilities) || prev.capabilities || {},
      tools: Array.isArray(safeLists.tools) ? safeLists.tools : (Array.isArray(prev.tools) ? prev.tools : []),
      resources: Array.isArray(safeLists.resources) ? safeLists.resources : (Array.isArray(prev.resources) ? prev.resources : []),
      prompts: Array.isArray(safeLists.prompts) ? safeLists.prompts : (Array.isArray(prev.prompts) ? prev.prompts : []),
      stale: nextStale,
    };
    cache = snap;
    try {
      writeCacheAtomic(cacheFile, snap);
    } catch { /* best-effort cache write */ }
  }

  async function fetchAllPages(rec, method, arrayField, timeoutMs) {
    const items = [];
    const seenCursors = new Set();
    let cursor = undefined;
    for (let page = 0; page < 20; page += 1) {
      const params = cursor ? { cursor } : {};
      const res = await sendUpstreamRequest(rec, method, params, timeoutMs);
      if (res && Array.isArray(res[arrayField])) {
        for (let i = 0; i < res[arrayField].length; i += 1) {
          items.push(res[arrayField][i]);
        }
      }
      const nextCursor = res && typeof res.nextCursor === 'string' && res.nextCursor ? res.nextCursor : '';
      if (!nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return items;
  }

  async function refreshCacheWithRec(rec, initRes) {
    const caps = (initRes && initRes.capabilities) || (cache && cache.capabilities) || {};
    const genSnap = {
      tools: dirtyGen.tools,
      resources: dirtyGen.resources,
      prompts: dirtyGen.prompts,
    };
    const lists = {};
    const clearKeys = [];

    const toolsP = (async () => {
      try {
        const items = await fetchAllPages(rec, 'tools/list', 'tools', opts.initTimeoutMs);
        if (dirtyGen.tools === genSnap.tools) {
          lists.tools = items;
          clearKeys.push('tools');
        }
      } catch {
        // 失败或超时保留旧有效缓存，绝不以 [] 覆盖
      }
    })();

    const resourcesP = (async () => {
      if (!(caps && caps.resources)) {
        if (dirtyGen.resources === genSnap.resources) {
          lists.resources = [];
          clearKeys.push('resources');
        }
        return;
      }
      try {
        const items = await fetchAllPages(rec, 'resources/list', 'resources', 10000);
        if (dirtyGen.resources === genSnap.resources) {
          lists.resources = items;
          clearKeys.push('resources');
        }
      } catch {
        // 失败或超时保留旧有效缓存，绝不以 [] 覆盖
      }
    })();

    const promptsP = (async () => {
      if (!(caps && caps.prompts)) {
        if (dirtyGen.prompts === genSnap.prompts) {
          lists.prompts = [];
          clearKeys.push('prompts');
        }
        return;
      }
      try {
        const items = await fetchAllPages(rec, 'prompts/list', 'prompts', 10000);
        if (dirtyGen.prompts === genSnap.prompts) {
          lists.prompts = items;
          clearKeys.push('prompts');
        }
      } catch {
        // 失败或超时保留旧有效缓存，绝不以 [] 覆盖
      }
    })();

    await Promise.all([toolsP, resourcesP, promptsP]);
    saveCacheSnapshot(initRes, lists, clearKeys);
    return cache;
  }

  async function warmOnly() {
    const t0 = Date.now();
    try {
      const { rec, initRes } = await spawnAndInitUpstream();
      const snap = await refreshCacheWithRec(rec, initRes);
      stopUpstream('warm-complete', true);
      const out = {
        ok: true,
        id: safeId,
        toolCount: snap && Array.isArray(snap.tools) ? snap.tools.length : 0,
        resourceCount: snap && Array.isArray(snap.resources) ? snap.resources.length : 0,
        promptCount: snap && Array.isArray(snap.prompts) ? snap.prompts.length : 0,
        cacheFile,
        elapsedMs: Date.now() - t0,
      };
      process.stdout.write(JSON.stringify(out) + '\n');
      process.exit(0);
    } catch (err) {
      stopUpstream('warm-failed', true);
      process.stderr.write(JSON.stringify({ ok: false, id: safeId, error: err && err.message ? err.message : String(err) }) + '\n');
      process.exit(1);
    }
  }

  function hasCursorParam(msg) {
    return Boolean(msg && msg.params && typeof msg.params === 'object' && msg.params.cursor);
  }

  function finishInFlight() {
    inFlightCount = Math.max(0, inFlightCount - 1);
    if (inFlightCount === 0) {
      if (stdinClosed) {
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        shutdown(0);
        return;
      }
      scheduleIdleTimer();
    }
  }

  async function forwardRequest(msg) {
    inFlightCount += 1;
    clearIdleTimer();
    try {
      const { rec } = await ensureUpstream();
      const reqGenSnap = {
        tools: dirtyGen.tools,
        resources: dirtyGen.resources,
        prompts: dirtyGen.prompts,
      };
      const res = await sendUpstreamRequest(rec, msg.method, msg.params, opts.requestTimeoutMs, msg.id);
      if (!hasCursorParam(msg)) {
        const hasNext = Boolean(res && typeof res.nextCursor === 'string' && res.nextCursor);
        if (!hasNext) {
          if (msg.method === 'tools/list' && res && Array.isArray(res.tools) && dirtyGen.tools === reqGenSnap.tools) {
            saveCacheSnapshot(null, { tools: res.tools }, ['tools']);
          } else if (msg.method === 'resources/list' && res && Array.isArray(res.resources) && dirtyGen.resources === reqGenSnap.resources) {
            saveCacheSnapshot(null, { resources: res.resources }, ['resources']);
          } else if (msg.method === 'prompts/list' && res && Array.isArray(res.prompts) && dirtyGen.prompts === reqGenSnap.prompts) {
            saveCacheSnapshot(null, { prompts: res.prompts }, ['prompts']);
          }
        }
      }
      writeResult(msg.id, res);
    } catch (err) {
      if (err && err.rpcError) {
        writeStdout({ jsonrpc: '2.0', id: msg.id, error: err.rpcError });
      } else {
        writeError(msg.id, -32000, err && err.message ? err.message : String(err));
      }
    } finally {
      finishInFlight();
    }
  }

  async function handleClientMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (isResponseMsg(msg)) {
      const idKey = String(msg.id);
      if (upstream && !upstream.closing && upstream.upstreamReqIds.has(idKey)) {
        upstream.upstreamReqIds.delete(idKey);
        try { sendRawToUpstream(upstream, msg); } catch { /* ignore */ }
      }
      return;
    }

    if (isNotificationMsg(msg)) {
      if (msg.method === 'notifications/initialized') {
        clientInitialized = true;
        if (upstream && upstream.ready && !upstream.closing && !upstream.sentInitialized) {
          sendUpstreamNotification(upstream, msg.method, msg.params);
          upstream.sentInitialized = true;
        }
        return;
      }
      if (msg.method === 'notifications/cancelled') {
        const rawReqId = msg.params && msg.params.requestId;
        if (rawReqId !== undefined && rawReqId !== null) {
          const mapped = clientIdToInternal.get(String(rawReqId));
          if (mapped && mapped.rec && !mapped.rec.closing) {
            const entry = mapped.rec.pending.get(mapped.internalId);
            const nextParams = Object.assign({}, msg.params, { requestId: mapped.internalId });
            sendUpstreamNotification(mapped.rec, msg.method, nextParams);
            clientIdToInternal.delete(String(rawReqId));
            if (entry) {
              clearTimeout(entry.timer);
              mapped.rec.pending.delete(mapped.internalId);
              const cancelErr = new Error('Request cancelled');
              cancelErr.rpcError = { code: -32800, message: 'Request cancelled' };
              entry.reject(cancelErr);
            }
          }
        }
        return;
      }
      if (upstream && upstream.ready && !upstream.closing) {
        sendUpstreamNotification(upstream, msg.method, msg.params);
      }
      return;
    }

    if (!isRequestMsg(msg)) return;

    if (msg.method === 'ping') {
      writeResult(msg.id, {});
      return;
    }

    if (msg.method === 'server/discover' && (!upstream || !upstream.ready || upstream.closing)) {
      writeError(msg.id, -32601, 'Method not found: server/discover');
      return;
    }

    if (msg.method === 'initialize') {
      if (msg.params && typeof msg.params === 'object') {
        lastInitParams = msg.params;
      }
      if (cache && !isAnyDirty() && (!upstream || !upstream.ready || upstream.closing)) {
        writeResult(msg.id, {
          protocolVersion: cache.protocolVersion || lastInitParams.protocolVersion || '2025-03-26',
          capabilities: cache.capabilities || {},
          serverInfo: cache.serverInfo || { name: safeId, version: '0.0.0' },
        });
        return;
      }
      inFlightCount += 1;
      clearIdleTimer();
      try {
        const { rec, initRes } = await ensureUpstream();
        const effectiveInit = initRes || {
          protocolVersion: (cache && cache.protocolVersion) || lastInitParams.protocolVersion || '2025-03-26',
          capabilities: (cache && cache.capabilities) || {},
          serverInfo: (cache && cache.serverInfo) || { name: safeId, version: '0.0.0' },
        };
        if ((!cache || isAnyDirty()) && initRes) {
          try {
            if (!rec.sentInitialized) {
              sendUpstreamNotification(rec, 'notifications/initialized');
              rec.sentInitialized = true;
            }
            clientInitialized = true;
            await refreshCacheWithRec(rec, initRes);
          } catch { /* keep init response working even if cache refresh fails */ }
        }
        writeResult(msg.id, effectiveInit);
      } catch (err) {
        writeError(msg.id, -32000, err && err.message ? err.message : String(err));
      } finally {
        finishInFlight();
      }
      return;
    }

    const offlineWithCache = !hasCursorParam(msg) && (!upstream || !upstream.ready || upstream.closing) && cache;
    if (msg.method === 'tools/list' && offlineWithCache && !dirtyFlags.tools && Array.isArray(cache.tools)) {
      writeResult(msg.id, { tools: cache.tools });
      return;
    }
    if (msg.method === 'resources/list' && offlineWithCache && !dirtyFlags.resources && Array.isArray(cache.resources)) {
      writeResult(msg.id, { resources: cache.resources });
      return;
    }
    if (msg.method === 'prompts/list' && offlineWithCache && !dirtyFlags.prompts && Array.isArray(cache.prompts)) {
      writeResult(msg.id, { prompts: cache.prompts });
      return;
    }

    forwardRequest(msg);
  }

  function shutdown(exitCode) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    stopUpstream('proxy-shutdown', true);
    process.exit(exitCode || 0);
  }

  function onClientEof(parser) {
    if (stdinClosed || shuttingDown) return;
    stdinClosed = true;
    try { parser.flush(); } catch { /* ignore */ }
    if (inFlightCount <= 0) {
      shutdown(0);
      return;
    }
    drainTimer = setTimeout(() => {
      drainTimer = null;
      shutdown(0);
    }, 3000);
    if (drainTimer && typeof drainTimer.unref === 'function') drainTimer.unref();
  }

  function startStdio() {
    if (process.stdout && typeof process.stdout.on === 'function') {
      process.stdout.on('error', () => {});
    }
    const parser = createLineParser((line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      Promise.resolve(handleClientMessage(msg)).catch((err) => {
        try {
          if (msg && msg.id !== undefined && msg.id !== null) {
            writeError(msg.id, -32603, err && err.message ? err.message : String(err));
          }
        } catch { /* ignore */ }
      });
    });
    process.stdin.on('data', (chunk) => {
      parser.push(chunk);
    });
    process.stdin.on('end', () => onClientEof(parser));
    process.stdin.on('close', () => onClientEof(parser));
    process.on('SIGINT', () => shutdown(0));
    process.on('SIGTERM', () => shutdown(0));
  }

  return { warmOnly, startStdio, stopUpstream };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.upstreamCmd) {
    process.stderr.write('Usage: lazy-mcp-stdio-proxy.js --id <id> --cache-dir <dir> [--idle-ms ms] [--warm-only] -- <cmd> [args...]\n');
    process.exit(2);
  }
  const proxy = createProxy(opts);
  if (opts.warmOnly) {
    proxy.warmOnly();
  } else {
    proxy.startStdio();
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  sanitizeId,
  computeFingerprint,
  readCacheFile,
  writeCacheAtomic,
  createLineParser,
  killPidTreeSync,
  unwrapLazyCommand,
  quoteCmdExe,
  quoteCmdToken,
  buildSpawnSpec,
  isResponseMsg,
};
