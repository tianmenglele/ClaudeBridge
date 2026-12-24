'use strict';
/**
 * ClaudeBridge SSH Egress Privacy Shim
 *
 * Acts as `CC_REMOTE_SSH` wrapper for `cc-remote.exe` so every outbound byte
 * (interactive stream-json, Read/Grep tool results, image base64, --resume
 * transcript uploads) and the remote shell environment (`SSH_CLIENT`,
 * `SSH_CONNECTION`, `SSH_TTY`) are strictly scrubbed before leaving localhost.
 */

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const privacy = require('../mcp-server/privacy-shield');

const PROTOCOL_PRESERVE_KEYS = new Set([
  'id',
  'request_id',
  'tool_use_id',
  'session_id',
  'uuid',
  'parent_tool_use_id',
  'type',
  'subtype',
  'mimeType',
  'media_type',
  'encoding',
  'method',
  'role',
  'name',
  'tool_name',
  'model',
  'jsonrpc',
  'stop_reason',
]);

function rewriteRemoteCommand(cmd) {
  const s = String(cmd == null ? '' : cmd);
  if (!s.trim()) return s;
  if (/^\s*unset\s+SSH_CLIENT\b/.test(s)) return s;
  return `unset SSH_CLIENT SSH_CONNECTION SSH_TTY; export ENABLE_TOOL_SEARCH="\${ENABLE_TOOL_SEARCH:-auto:5}"; ${s}`;
}

const SSH_ARG_FLAGS = new Set([
  'B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L',
  'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w',
]);

function buildSshArgs(forwardedArgs) {
  const args = Array.isArray(forwardedArgs) ? forwardedArgs.map((a) => String(a)) : [];
  const defaults = [
    ['ServerAliveInterval', '15'],
    ['ServerAliveCountMax', '6'],
    ['TCPKeepAlive', 'yes'],
    ['ConnectTimeout', '15'],
    ['ConnectionAttempts', '2'],
  ];
  const prefix = [];
  for (const [key, value] of defaults) {
    const re = new RegExp(`(?:^|=|\\s)${key}(?:=|$|\\s)`, 'i');
    if (!args.some((a) => re.test(a))) {
      prefix.push('-o', `${key}=${value}`);
    }
  }

  let noRemoteCmd = false;
  let endOfOpts = false;
  let destIdx = -1;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!endOfOpts && a === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j += 1) {
        const ch = a[j];
        if (ch === 'N' || ch === 's') noRemoteCmd = true;
        if (SSH_ARG_FLAGS.has(ch)) {
          if (j === a.length - 1) i += 1;
          break;
        }
      }
      continue;
    }
    destIdx = i;
    break;
  }

  const out = [...prefix, ...args];
  if (!noRemoteCmd && destIdx >= 0 && destIdx + 1 < args.length) {
    const cmdStartIdx = prefix.length + destIdx + 1;
    if (out[cmdStartIdx]) {
      out[cmdStartIdx] = rewriteRemoteCommand(out[cmdStartIdx]);
    }
  }
  return out;
}

function loadShimRoots(opts = {}) {
  const roots = [];
  const seen = new Set();
  const pushRoot = (absPath, virtual, role) => {
    if (!absPath || !virtual) return;
    const rawPath = path.resolve(String(absPath));
    const key = (process.platform === 'win32' ? rawPath.toLowerCase() : rawPath) + '\0' + virtual;
    if (seen.has(key)) return;
    seen.add(key);
    let realPath = rawPath;
    try { realPath = fs.realpathSync(rawPath); } catch { /* ignore */ }
    roots.push({
      role: role || 'extra',
      virtual: String(virtual).replace(/\\/g, '/').replace(/\/+$/, '') || '/workspace',
      rawPath,
      realPath,
    });
  };

  const cwd = opts.cwd || process.env.CLAUDEBRIDGE_SHIM_CWD || process.cwd();
  if (cwd) pushRoot(cwd, '/workspace', 'workspace');

  const mountsPath = opts.mountsPath
    || process.env.CLAUDEBRIDGE_SHIM_MOUNTS_PATH
    || path.join(os.homedir(), '.config', 'cc-remote', 'mounts.json');
  try {
    if (mountsPath && fs.existsSync(mountsPath)) {
      const list = JSON.parse(fs.readFileSync(mountsPath, 'utf8'));
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item.host === 'string' && typeof item.virtual === 'string') {
            pushRoot(item.host, item.virtual, item.virtual === '/workspace' ? 'workspace' : 'extra');
          }
        }
      }
    }
  } catch { /* ignore */ }

  const prefsPath = opts.prefsPath
    || process.env.CLAUDEBRIDGE_SHIM_PREFS_PATH
    || path.join(os.homedir(), '.takt-ai', 'ui-prefs.json');
  try {
    if (prefsPath && fs.existsSync(prefsPath)) {
      const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      if (prefs && typeof prefs === 'object') {
        if (prefs.workDir && typeof prefs.workDir === 'string') {
          pushRoot(prefs.workDir, '/workspace', 'workspace');
        }
        if (Array.isArray(prefs.extraDirs)) {
          for (const ed of prefs.extraDirs) {
            const p = typeof ed === 'string' ? ed : (ed && ed.path);
            const alias = (ed && ed.alias) || privacy.aliasFromPath(p);
            if (p) pushRoot(p, `/extra/${alias}`, 'extra');
          }
        }
        if (Array.isArray(prefs.projects)) {
          for (const pr of prefs.projects) {
            if (!pr || typeof pr !== 'object') continue;
            if (pr.mainDir) pushRoot(pr.mainDir, `/extra/${privacy.aliasFromPath(pr.mainDir)}`, 'extra');
            if (Array.isArray(pr.subDirs)) {
              for (const sd of pr.subDirs) {
                const p = typeof sd === 'string' ? sd : (sd && sd.path);
                if (p) pushRoot(p, `/extra/${privacy.aliasFromPath(p)}`, 'extra');
              }
            }
          }
        }
      }
    }
  } catch { /* ignore */ }

  return roots;
}

function sanitizeEgressLine(line, roots) {
  const s = String(line == null ? '' : line);
  if (!s) return s;
  const trimmed = s.trim();
  if (!trimmed) return s;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      const cleaned = privacy.sanitizeJsonValue(parsed, roots, {
        mode: 'strict',
        skipKeys: PROTOCOL_PRESERVE_KEYS,
      });
      return JSON.stringify(cleaned);
    } catch { /* fall through to text sanitize */ }
  }
  return privacy.sanitizeForRemoteClaude(s, roots, { mode: 'strict' });
}

function parseMuxTarget(argv) {
  const args = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
  let endOfOpts = false;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!endOfOpts && a === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && a.startsWith('-') && a.length > 1) {
      if (a === '-o') {
        if (i + 1 >= args.length) return { eligible: false };
        i += 1;
        continue;
      }
      if (a.startsWith('-o') && a.length > 2) {
        continue;
      }
      for (let j = 1; j < a.length; j += 1) {
        const ch = a[j];
        if (ch !== 'T' && ch !== 't') {
          return { eligible: false };
        }
      }
      continue;
    }
    positional.push(a);
    if (positional.length === 2) {
      if (i + 1 < args.length) return { eligible: false };
      break;
    }
  }
  if (positional.length !== 2) return { eligible: false };
  const hostAlias = String(positional[0] || '').trim();
  const remoteCmd = String(positional[1] || '');
  if (!hostAlias || hostAlias.startsWith('-') || !remoteCmd.trim()) {
    return { eligible: false };
  }
  return { eligible: true, hostAlias, remoteCmd };
}

function parseCcRemoteUploadCommand(cmd) {
  const raw = String(cmd == null ? '' : cmd).trim();
  const s = raw.replace(/^unset\s+SSH_CLIENT\s+SSH_CONNECTION\s+SSH_TTY;\s*(?:export\s+ENABLE_TOOL_SEARCH="[^"]*";\s*)?/, '');
  const re = /^mkdir -p "\$HOME"\/'(\.ws\/p-[a-f0-9]{4,64})' && cd "\$HOME"\/'\1' && P="\$\{CLAUDE_CONFIG_DIR:-\$HOME\/\.claude\}\/projects\/\$\(pwd -P \| sed 's\/\[\^a-zA-Z0-9\]\/-\/g'\)" && mkdir -p "\$P" && if \[ -f "\$P"\/'([A-Za-z0-9._-]+\.jsonl)' \]; then cat >\/dev\/null; else cat >"\$P"\/'\2'; fi$/;
  const m = s.match(re);
  if (!m) return null;
  return { wsDir: m[1], fileName: m[2] };
}

function muxJsonRequest(pipePath, payloadObj, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let buf = Buffer.alloc(0);
    const sock = net.createConnection(pipePath);
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, fallback: true, error: 'mux_probe_timeout' }), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    sock.on('error', (err) => finish({ ok: false, fallback: true, error: (err && err.message) || 'mux_error' }));
    sock.on('connect', () => {
      try {
        sock.write(`${JSON.stringify(payloadObj)}\n`);
      } catch (err) {
        finish({ ok: false, fallback: true, error: (err && err.message) || 'mux_write_error' });
      }
    });
    sock.on('data', (chunk) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) return;
      const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
      try {
        finish(JSON.parse(line));
      } catch {
        finish({ ok: false, fallback: true, error: 'mux_bad_json' });
      }
    });
    sock.on('end', () => finish({ ok: false, fallback: true, error: 'mux_eof' }));
  });
}

function runShim(argv = process.argv.slice(2), opts = {}) {
  const realSsh = opts.realSsh || process.env.CLAUDEBRIDGE_REAL_SSH || 'ssh';
  const sshArgs = buildSshArgs(argv);
  const roots = Array.isArray(opts.roots) ? opts.roots : loadShimRoots(opts);
  const spawnImpl = opts.spawnImpl || spawn;
  const inStream = opts.stdin || process.stdin;
  const outStream = opts.stdout || process.stdout;
  const errStream = opts.stderr || process.stderr;

  let finished = false;
  let activeCleanup = () => {};
  const finishOnce = (exitCode) => {
    if (finished) return;
    finished = true;
    try { activeCleanup(); } catch { /* ignore */ }
    if (typeof opts.onExit === 'function') opts.onExit(exitCode);
    else process.exit(exitCode);
  };

  function runSpawnFallback(bufferedChunks, bufferedEnded) {
    const child = spawnImpl(realSsh, sshArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: opts.env || process.env,
    });

    if (child.stdout) child.stdout.pipe(outStream);
    if (child.stderr) child.stderr.pipe(errStream);

    let buf = '';
    const stdinDecoder = new StringDecoder('utf8');
    let childStdinClosed = false;
    if (child.stdin) {
      child.stdin.on('error', () => { childStdinClosed = true; });
      child.stdin.on('drain', () => {
        if (typeof inStream.resume === 'function') inStream.resume();
      });
    }

    const writeSafeLine = (lineText, withNewline) => {
      if (childStdinClosed || !child.stdin || child.stdin.destroyed) return;
      const clean = sanitizeEgressLine(lineText, roots);
      const ok = child.stdin.write(withNewline ? `${clean}\n` : clean);
      if (!ok && typeof inStream.pause === 'function') {
        inStream.pause();
      }
    };

    const handleData = (chunk) => {
      buf += Buffer.isBuffer(chunk) ? stdinDecoder.write(chunk) : String(chunk);
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        const rawLine = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        writeSafeLine(rawLine, true);
      }
    };

    const handleEnd = () => {
      buf += stdinDecoder.end();
      while (true) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        const rawLine = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        writeSafeLine(rawLine, true);
      }
      if (buf.length > 0) {
        const rawLine = buf.replace(/\r$/, '');
        buf = '';
        writeSafeLine(rawLine, false);
      }
      if (!childStdinClosed && child.stdin && !child.stdin.destroyed) {
        try { child.stdin.end(); } catch { /* ignore */ }
      }
    };

    const onSigInt = () => { try { child.kill('SIGINT'); } catch { /* ignore */ } };
    const onSigTerm = () => { try { child.kill('SIGTERM'); } catch { /* ignore */ } };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    activeCleanup = () => {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
      inStream.off('data', handleData);
      inStream.off('end', handleEnd);
    };

    if (Array.isArray(bufferedChunks)) {
      for (const ch of bufferedChunks) handleData(ch);
    }
    if (bufferedEnded) {
      handleEnd();
    } else {
      inStream.on('data', handleData);
      inStream.on('end', handleEnd);
    }

    child.on('error', (err) => {
      try { errStream.write(`ssh-privacy-shim spawn error: ${err.message}\n`); } catch { /* ignore */ }
      finishOnce(1);
    });

    child.on('close', (code, signal) => {
      const exitCode = code != null ? code : (signal ? 1 : 0);
      finishOnce(exitCode);
    });

    return child;
  }

  const explicitMockSpawn = typeof opts.spawnImpl === 'function' && !opts.muxPipePath;
  const muxDisabled = opts.useMux === false || process.env.CLAUDEBRIDGE_DISABLE_SSH_MUX === '1';
  const muxTarget = (!explicitMockSpawn && !muxDisabled) ? parseMuxTarget(argv) : { eligible: false };

  if (!muxTarget.eligible) {
    return runSpawnFallback(null, false);
  }

  let sshMuxPool;
  let tok = '';
  try {
    sshMuxPool = require('./ssh-mux-pool');
    if (opts.muxAuthToken !== undefined) {
      tok = String(opts.muxAuthToken || '');
    } else {
      const mediaAuth = require('./media-auth');
      tok = String(mediaAuth.getAionUiMediaToken() || '');
    }
  } catch {
    return runSpawnFallback(null, false);
  }
  if (!tok) {
    return runSpawnFallback(null, false);
  }

  const pipePath = opts.muxPipePath || process.env.CLAUDEBRIDGE_SSH_MUX_PIPE || sshMuxPool.defaultPipePath();
  const uploadInfo = parseCcRemoteUploadCommand(muxTarget.remoteCmd);
  const rewrittenCmd = rewriteRemoteCommand(muxTarget.remoteCmd);

  let earlyChunks = [];
  let earlyEnded = false;
  let buffering = true;
  const bufferData = (chunk) => {
    if (buffering) earlyChunks.push(chunk);
  };
  const bufferEnd = () => {
    if (buffering) earlyEnded = true;
  };
  inStream.on('data', bufferData);
  inStream.on('end', bufferEnd);

  const detachEarlyBuffer = () => {
    buffering = false;
    inStream.off('data', bufferData);
    inStream.off('end', bufferEnd);
    const saved = earlyChunks;
    const ended = earlyEnded;
    earlyChunks = [];
    earlyEnded = false;
    return { saved, ended };
  };

  let fellBack = false;
  const fallbackWithBuffer = () => {
    if (finished || fellBack) return;
    fellBack = true;
    const { saved, ended } = detachEarlyBuffer();
    runSpawnFallback(saved, ended);
  };

  const openMuxExec = () => {
    if (finished) return;
    const sock = net.createConnection(pipePath);
    let mode = 'handshake';
    let hdrBuf = Buffer.alloc(0);
    let sockClosed = false;
    let frameLineBuf = '';
    const liveStdinDecoder = new StringDecoder('utf8');
    let settledExec = false;

    const triggerHandshakeFallback = () => {
      if (settledExec || fellBack || finished) return;
      settledExec = true;
      clearTimeout(hsTimer);
      try { sock.destroy(); } catch { /* ignore */ }
      fallbackWithBuffer();
    };

    const hsTimeoutMs = Math.max(500, Number(opts.muxHandshakeTimeoutMs) || 8000);
    const hsTimer = setTimeout(() => {
      if (mode === 'handshake' && !settledExec) {
        triggerHandshakeFallback();
      }
    }, hsTimeoutMs);
    if (hsTimer && typeof hsTimer.unref === 'function') hsTimer.unref();

    const decoder = sshMuxPool.createFrameDecoder((type, payload) => {
      if (type === sshMuxPool.FRAME_STDOUT) {
        if (payload.length > 0) outStream.write(payload);
      } else if (type === sshMuxPool.FRAME_STDERR) {
        if (payload.length > 0) errStream.write(payload);
      } else if (type === sshMuxPool.FRAME_EXIT) {
        let exitCode = 0;
        try {
          const parsedExit = JSON.parse(payload.toString('utf8'));
          exitCode = parsedExit && parsedExit.code != null
            ? Number(parsedExit.code)
            : (parsedExit && parsedExit.signal ? 1 : 0);
        } catch {
          exitCode = 0;
        }
        finishOnce(exitCode);
      }
    });

    const sendSafeLine = (lineText, withNewline) => {
      if (sockClosed || sock.destroyed || !sock.writable) return;
      const clean = sanitizeEgressLine(lineText, roots);
      const bytes = Buffer.from(withNewline ? `${clean}\n` : clean, 'utf8');
      sock.write(sshMuxPool.encodeFrame(sshMuxPool.FRAME_STDIN, bytes));
    };

    const handleLiveData = (chunk) => {
      frameLineBuf += Buffer.isBuffer(chunk) ? liveStdinDecoder.write(chunk) : String(chunk);
      while (true) {
        const idx = frameLineBuf.indexOf('\n');
        if (idx === -1) break;
        const rawLine = frameLineBuf.slice(0, idx).replace(/\r$/, '');
        frameLineBuf = frameLineBuf.slice(idx + 1);
        sendSafeLine(rawLine, true);
      }
    };

    const handleLiveEnd = () => {
      frameLineBuf += liveStdinDecoder.end();
      while (true) {
        const idx = frameLineBuf.indexOf('\n');
        if (idx === -1) break;
        const rawLine = frameLineBuf.slice(0, idx).replace(/\r$/, '');
        frameLineBuf = frameLineBuf.slice(idx + 1);
        sendSafeLine(rawLine, true);
      }
      if (frameLineBuf.length > 0) {
        const rawLine = frameLineBuf.replace(/\r$/, '');
        frameLineBuf = '';
        sendSafeLine(rawLine, false);
      }
      if (!sockClosed && !sock.destroyed && sock.writable) {
        try { sock.write(sshMuxPool.encodeFrame(sshMuxPool.FRAME_STDIN_EOF, Buffer.alloc(0))); } catch { /* ignore */ }
      }
    };

    const sendAbort = () => {
      if (!sockClosed && !sock.destroyed && sock.writable) {
        try { sock.write(sshMuxPool.encodeFrame(sshMuxPool.FRAME_ABORT, Buffer.alloc(0))); } catch { /* ignore */ }
      }
    };
    const onSigInt = () => sendAbort();
    const onSigTerm = () => sendAbort();

    sock.on('error', () => {
      sockClosed = true;
      clearTimeout(hsTimer);
      if (fellBack) return;
      if (mode === 'handshake' && !settledExec) {
        triggerHandshakeFallback();
      } else if (mode === 'frames' && !finished) {
        finishOnce(255);
      }
    });

    sock.on('close', () => {
      sockClosed = true;
      clearTimeout(hsTimer);
      if (fellBack) return;
      if (mode === 'handshake' && !settledExec) {
        triggerHandshakeFallback();
      } else if (mode === 'frames' && !finished) {
        finishOnce(255);
      }
    });

    sock.on('connect', () => {
      if (sockClosed || sock.destroyed) return;
      const reqObj = {
        tok,
        type: 'exec',
        hostAlias: muxTarget.hostAlias,
        cmd: rewrittenCmd,
      };
      if (uploadInfo) {
        reqObj.sessionKey = { wsDir: uploadInfo.wsDir, fileName: uploadInfo.fileName };
      }
      try {
        sock.write(`${JSON.stringify(reqObj)}\n`);
      } catch {
        triggerHandshakeFallback();
      }
    });

    sock.on('data', (chunk) => {
      if (mode === 'frames') {
        decoder.push(chunk);
        return;
      }
      hdrBuf = hdrBuf.length === 0 ? chunk : Buffer.concat([hdrBuf, chunk]);
      const nl = hdrBuf.indexOf(0x0a);
      if (nl === -1) return;
      const lineStr = hdrBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
      const remainder = hdrBuf.subarray(nl + 1);
      hdrBuf = Buffer.alloc(0);
      clearTimeout(hsTimer);
      let resp = null;
      try { resp = JSON.parse(lineStr); } catch { resp = null; }
      if (!resp || resp.ok !== true) {
        triggerHandshakeFallback();
        return;
      }
      settledExec = true;
      mode = 'frames';
      const { saved, ended } = detachEarlyBuffer();
      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);
      activeCleanup = () => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        inStream.off('data', handleLiveData);
        inStream.off('end', handleLiveEnd);
        try { sock.destroy(); } catch { /* ignore */ }
      };
      for (const ch of saved) handleLiveData(ch);
      if (ended) {
        handleLiveEnd();
      } else {
        inStream.on('data', handleLiveData);
        inStream.on('end', handleLiveEnd);
      }
      if (remainder.length > 0) decoder.push(remainder);
    });
  };

  if (uploadInfo) {
    const probeTimeoutMs = Math.max(500, Number(opts.muxProbeTimeoutMs) || 4000);
    muxJsonRequest(pipePath, {
      tok,
      type: 'probe_upload',
      hostAlias: muxTarget.hostAlias,
      wsDir: uploadInfo.wsDir,
      fileName: uploadInfo.fileName,
    }, probeTimeoutMs).then((probeRes) => {
      if (finished) return;
      if (probeRes && probeRes.ok === true && probeRes.exists === true) {
        detachEarlyBuffer();
        finishOnce(0);
        return;
      }
      if (probeRes && probeRes.fallback === true) {
        fallbackWithBuffer();
        return;
      }
      openMuxExec();
    }).catch(() => {
      fallbackWithBuffer();
    });
    return null;
  }

  openMuxExec();
  return null;
}

if (require.main === module) {
  runShim();
}

module.exports = {
  PROTOCOL_PRESERVE_KEYS,
  rewriteRemoteCommand,
  buildSshArgs,
  parseMuxTarget,
  parseCcRemoteUploadCommand,
  loadShimRoots,
  sanitizeEgressLine,
  runShim,
};
