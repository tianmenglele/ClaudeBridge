#!/usr/bin/env node
'use strict';
/**
 * Stdio MCP output sanitizer wrapper.
 * Wraps local stdio MCP servers (such as AionUi's aionui-team MCP) spawned via ACP
 * so every JSON-RPC response/notification and stderr line is scrubbed through
 * privacy-shield before reaching cc-remote / remote VPS Claude.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const MAX_LINE_BUFFER_CHARS = 16 * 1024 * 1024;

const privacy = require('../mcp-server/privacy-shield');
const acpBridge = require('./acp-bridge');

function parseWrapperArgs(argv) {
  const input = Array.isArray(argv) ? argv.slice() : [];
  let mountsPath = '';
  let cwd = '';
  let prefsPath = '';
  let rolesPath = '';
  let i = 0;
  for (; i < input.length; i += 1) {
    const a = input[i];
    if (a === '--') {
      i += 1;
      break;
    }
    if (a === '--mounts' && input[i + 1] != null) {
      mountsPath = String(input[++i]);
      continue;
    }
    if (a === '--cwd' && input[i + 1] != null) {
      cwd = String(input[++i]);
      continue;
    }
    if (a === '--prefs' && input[i + 1] != null) {
      prefsPath = String(input[++i]);
      continue;
    }
    if (a === '--roles' && input[i + 1] != null) {
      rolesPath = String(input[++i]);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--roles=')) {
      rolesPath = a.slice('--roles='.length);
      continue;
    }
    break;
  }
  const realCmd = input[i] ? String(input[i]) : '';
  const realArgs = input.slice(i + 1).map((x) => String(x));
  return { mountsPath, cwd, prefsPath, rolesPath, realCmd, realArgs };
}

function extractTeamIdFromArgs(args) {
  const list = Array.isArray(args) ? args : [];
  for (let i = 0; i < list.length; i += 1) {
    const a = String(list[i] || '');
    if ((a === '--team' || a === '--team-id') && list[i + 1] != null) {
      return String(list[i + 1]).trim();
    }
    if (a.startsWith('--team=')) return a.slice('--team='.length).trim();
    if (a.startsWith('--team-id=')) return a.slice('--team-id='.length).trim();
  }
  return '';
}

function maybeBlockOutboundMcpLine(line, ctx = {}) {
  const s = String(line == null ? '' : line).trim();
  if (!s) return { blocked: false };
  let obj = null;
  try {
    obj = JSON.parse(s);
  } catch {
    return { blocked: false };
  }
  if (!obj || typeof obj !== 'object' || obj.method !== 'tools/call') {
    return { blocked: false };
  }
  const params = obj.params && typeof obj.params === 'object' ? obj.params : {};
  const toolName = typeof params.name === 'string' ? params.name.trim() : '';
  if (!toolName) return { blocked: false };

  const engine = ctx.teamRolesEngine || (() => {
    try {
      const plugin = require('./aionui-plugin-manager').getDefaultPluginManager().getLoadedPlugin();
      const hooks = plugin && typeof plugin.getProxyHooks === 'function' ? plugin.getProxyHooks() : null;
      return hooks && hooks.teamRolesEngine ? hooks.teamRolesEngine : null;
    } catch {
      return null;
    }
  })();
  if (!engine || typeof engine.checkTeamMessageTargetBlocked !== 'function') {
    return { blocked: false };
  }
  const check = engine.checkTeamMessageTargetBlocked({
    toolName,
    args: params.arguments || {},
    cwd: ctx.cwd || '',
    teamId: ctx.teamId || '',
    conversationId: ctx.conversationId || '',
    storePath: ctx.rolesPath || '',
  });
  if (!check || !check.blocked) return { blocked: false };

  return {
    blocked: true,
    reason: check.reason,
    responseObj: {
      jsonrpc: '2.0',
      id: obj.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: check.reason || '规则拦截：目标成员已停用，禁止发送消息。' }],
      },
    },
  };
}

function buildWrapperRoots(opts = {}) {
  const fsApi = opts.fsApi || fs;
  const cwd = String(opts.cwd || '').trim();
  const mountsPath = String(opts.mountsPath || '').trim();
  const prefsPath = String(opts.prefsPath || '').trim();
  const roots = [];
  const seen = new Set();

  const pushRoot = (rawPath, role, alias, virt) => {
    const clean = String(rawPath || '').trim();
    if (!clean) return;
    let abs;
    try { abs = path.resolve(clean); } catch { return; }
    const key = privacy.normalizePathKey(abs);
    if (seen.has(key)) return;
    seen.add(key);
    let realPath = abs;
    try {
      if (fsApi.existsSync(abs)) realPath = fsApi.realpathSync(abs);
    } catch { realPath = abs; }
    roots.push({
      rawPath: abs,
      realPath,
      role,
      alias,
      virtual: virt,
    });
  };

  if (cwd) pushRoot(cwd, 'workspace', 'workspace', '/workspace');

  if (mountsPath) {
    try {
      if (fsApi.existsSync(mountsPath)) {
        const parsed = JSON.parse(String(fsApi.readFileSync(mountsPath, 'utf8') || '[]'));
        const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.mounts) ? parsed.mounts : []);
        for (const item of list) {
          const norm = acpBridge.normalizeMountEntry(item);
          if (norm && norm.host && norm.virtual) {
            const alias = norm.virtual.startsWith('/extra/') ? norm.virtual.slice('/extra/'.length) : norm.virtual.replace(/^\/+/, '');
            pushRoot(norm.host, 'extra', alias || 'extra', norm.virtual);
          }
        }
      }
    } catch { /* ignore invalid mounts file */ }
  }

  if (prefsPath) {
    try {
      if (fsApi.existsSync(prefsPath)) {
        const rawPrefs = JSON.parse(String(fsApi.readFileSync(prefsPath, 'utf8') || '{}'));
        const prefsRoots = privacy.buildAuthorizedRoots(
          {
            load: () => rawPrefs,
            normalizeProjects: (p, w, e) => {
              try { return require('./ui-prefs').normalizeProjects(p, w, e); } catch { return Array.isArray(p) ? p : []; }
            },
            normalizeProjectRoots: (pr) => (Array.isArray(pr) ? pr : []),
          },
          () => cwd || null,
          { force: true, skipAionUiWorkspaces: true }
        );
        for (const r of prefsRoots) {
          if (r && r.rawPath && r.virtual) {
            pushRoot(r.rawPath, r.role || 'extra', r.alias || 'extra', r.virtual);
          }
        }
      }
    } catch { /* ignore invalid prefs */ }
  }

  return roots;
}

function sanitizeMcpLine(line, roots) {
  const s = String(line == null ? '' : line);
  const hasCr = s.endsWith('\r');
  const clean = hasCr ? s.slice(0, -1) : s;
  if (!clean.trim()) return s;
  try {
    const obj = JSON.parse(clean);
    if (obj && typeof obj === 'object') {
      const next = { ...obj };
      let touched = false;
      if (Object.prototype.hasOwnProperty.call(next, 'result') && next.result !== undefined) {
        next.result = privacy.sanitizeJsonValue(next.result, roots, { mode: 'strict' });
        touched = true;
      }
      if (Object.prototype.hasOwnProperty.call(next, 'error') && next.error !== undefined) {
        next.error = privacy.sanitizeJsonValue(next.error, roots, { mode: 'strict' });
        touched = true;
      }
      if (Object.prototype.hasOwnProperty.call(next, 'params') && next.params !== undefined) {
        next.params = privacy.sanitizeJsonValue(next.params, roots, { mode: 'strict' });
        touched = true;
      }
      const serialized = touched ? JSON.stringify(next) : clean;
      return `${serialized}${hasCr ? '\r' : ''}`;
    }
  } catch { /* fall through to plain-text sanitization */ }
  const scrubbed = privacy.sanitizeForRemoteClaude(clean, roots, { mode: 'strict' });
  return `${scrubbed}${hasCr ? '\r' : ''}`;
}

function runWrapper(argv = process.argv.slice(2), options = {}) {
  const parsed = parseWrapperArgs(argv);
  if (!parsed.realCmd) {
    process.stderr.write('mcp-stdio-sanitize-wrapper: missing target MCP command after --\n');
    return Promise.resolve(1);
  }
  const inStream = options.inStream || process.stdin;
  const outStream = options.outStream || process.stdout;
  const errStream = options.errStream || process.stderr;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;

  let cachedRoots = null;
  let cachedSig = '';
  function getRoots() {
    let mtimeMounts = '';
    try {
      if (parsed.mountsPath && fs.existsSync(parsed.mountsPath)) {
        mtimeMounts = String(fs.statSync(parsed.mountsPath).mtimeMs || '');
      }
    } catch { mtimeMounts = ''; }
    let mtimePrefs = '';
    try {
      if (parsed.prefsPath && fs.existsSync(parsed.prefsPath)) {
        mtimePrefs = String(fs.statSync(parsed.prefsPath).mtimeMs || '');
      }
    } catch { mtimePrefs = ''; }
    const sig = `${parsed.cwd}|${parsed.mountsPath}:${mtimeMounts}|${parsed.prefsPath}:${mtimePrefs}`;
    if (!cachedRoots || sig !== cachedSig) {
      cachedRoots = buildWrapperRoots({
        mountsPath: parsed.mountsPath,
        cwd: parsed.cwd,
        prefsPath: parsed.prefsPath,
      });
      cachedSig = sig;
    }
    return cachedRoots;
  }

  const child = spawnImpl(parsed.realCmd, parsed.realArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: options.env || process.env,
  });

  const rolesPath = options.rolesPath !== undefined ? String(options.rolesPath || '') : parsed.rolesPath;
  const teamId = extractTeamIdFromArgs(parsed.realArgs);
  const convId = String(options.conversationId || process.env.AIONUI_CONVERSATION_ID || '').trim();

  function forwardOrBlockInboundLine(rawLine) {
    if (rolesPath) {
      try {
        const res = maybeBlockOutboundMcpLine(rawLine, {
          cwd: parsed.cwd,
          teamId,
          conversationId: convId,
          rolesPath,
        });
        if (res && res.blocked) {
          if (res.responseObj && res.responseObj.id !== undefined) {
            try { outStream.write(`${JSON.stringify(res.responseObj)}\n`); } catch { /* ignore */ }
          }
          return;
        }
      } catch { /* fail-open on inspection error */ }
    }
    if (child.stdin) {
      try { child.stdin.write(`${rawLine}\n`); } catch { /* ignore broken pipe */ }
    }
  }

  if (outStream && typeof outStream.on === 'function') outStream.on('error', () => {});
  if (errStream && typeof errStream.on === 'function') errStream.on('error', () => {});

  let stdinBuf = '';
  let stdinDropping = false;
  const stdinDecoder = new StringDecoder('utf8');
  if (child.stdin) {
    inStream.on('data', (chunk) => {
      stdinBuf += Buffer.isBuffer(chunk) ? stdinDecoder.write(chunk) : String(chunk || '');
      let idx;
      while ((idx = stdinBuf.indexOf('\n')) !== -1) {
        const rawLine = stdinBuf.slice(0, idx);
        stdinBuf = stdinBuf.slice(idx + 1);
        if (stdinDropping) { stdinDropping = false; continue; }
        forwardOrBlockInboundLine(rawLine);
      }
      if (stdinBuf.length > MAX_LINE_BUFFER_CHARS) {
        stdinBuf = '';
        stdinDropping = true;
      }
    });
    inStream.on('end', () => {
      const tail = stdinDecoder.end();
      if (tail) stdinBuf += tail;
      if (!stdinDropping && stdinBuf.length > 0 && stdinBuf.length <= MAX_LINE_BUFFER_CHARS) {
        forwardOrBlockInboundLine(stdinBuf);
      }
      stdinBuf = '';
      stdinDropping = false;
      try { child.stdin.end(); } catch { /* */ }
    });
    inStream.on('error', () => { try { child.stdin.end(); } catch { /* */ } });
    child.stdin.on('error', () => { /* ignore broken pipe */ });
  }

  let stdoutBuf = '';
  let stdoutDropping = false;
  const stdoutDecoder = new StringDecoder('utf8');
  if (child.stdout) {
    if (typeof child.stdout.on === 'function') child.stdout.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      stdoutBuf += Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk || '');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (stdoutDropping) { stdoutDropping = false; continue; }
        try { outStream.write(`${sanitizeMcpLine(line, getRoots())}\n`); } catch { /* ignore */ }
      }
      if (stdoutBuf.length > MAX_LINE_BUFFER_CHARS) {
        stdoutBuf = '';
        stdoutDropping = true;
      }
    });
    child.stdout.on('end', () => {
      const tail = stdoutDecoder.end();
      if (tail) stdoutBuf += tail;
      if (!stdoutDropping && stdoutBuf.length > 0 && stdoutBuf.length <= MAX_LINE_BUFFER_CHARS) {
        try { outStream.write(sanitizeMcpLine(stdoutBuf, getRoots())); } catch { /* ignore */ }
      }
      stdoutBuf = '';
      stdoutDropping = false;
    });
  }

  let stderrBuf = '';
  let stderrDropping = false;
  let stderrFlushed = false;
  const stderrDecoder = new StringDecoder('utf8');
  const flushStderrTail = () => {
    if (stderrFlushed) return;
    stderrFlushed = true;
    const tail = stderrDecoder.end();
    if (tail) stderrBuf += tail;
    if (!stderrDropping && stderrBuf.length > 0 && stderrBuf.length <= MAX_LINE_BUFFER_CHARS) {
      const scrubbed = privacy.sanitizeForRemoteClaude(stderrBuf, getRoots(), { mode: 'strict' });
      try { errStream.write(scrubbed); } catch { /* ignore */ }
    }
    stderrBuf = '';
    stderrDropping = false;
  };
  if (child.stderr) {
    if (typeof child.stderr.on === 'function') child.stderr.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      stderrBuf += Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk || '');
      let idx;
      while ((idx = stderrBuf.indexOf('\n')) !== -1) {
        const line = stderrBuf.slice(0, idx + 1);
        stderrBuf = stderrBuf.slice(idx + 1);
        if (stderrDropping) { stderrDropping = false; continue; }
        const scrubbed = privacy.sanitizeForRemoteClaude(line, getRoots(), { mode: 'strict' });
        try { errStream.write(scrubbed); } catch { /* ignore */ }
      }
      if (stderrBuf.length > MAX_LINE_BUFFER_CHARS) {
        stderrBuf = '';
        stderrDropping = true;
      }
    });
    child.stderr.on('end', flushStderrTail);
  }

  const forwardSignal = (sig) => {
    try { child.kill(sig); } catch { /* ignore */ }
  };
  if (require.main === module) {
    process.on('SIGINT', () => forwardSignal('SIGINT'));
    process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  }

  return new Promise((resolve) => {
    child.on('error', (err) => {
      flushStderrTail();
      const msg = privacy.sanitizeForRemoteClaude(err && err.message ? err.message : String(err), getRoots(), { mode: 'strict' });
      try { errStream.write(`mcp-stdio-sanitize-wrapper spawn error: ${msg}\n`); } catch { /* */ }
      resolve(1);
    });
    child.on('close', (code, signal) => {
      flushStderrTail();
      resolve(signal ? 1 : (code == null ? 0 : code));
    });
  });
}

module.exports = {
  parseWrapperArgs,
  extractTeamIdFromArgs,
  buildWrapperRoots,
  sanitizeMcpLine,
  maybeBlockOutboundMcpLine,
  runWrapper,
};

if (require.main === module) {
  runWrapper().then((code) => {
    process.exit(code);
  });
}
