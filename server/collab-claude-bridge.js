'use strict';
/**
 * AIDeck collab center ↔ ClaudeBridge: loopback+Bearer Claude exec / status.
 * Scheme A only — VPS Claude talks to local MCP; never sync source onto VPS disk.
 * Zero new npm deps. All heavy I/O injectable via deps for offline unit tests.
 */
const crypto = require('node:crypto');
const path = require('node:path');

const MCP_SERVER_NAME = 'takt-local-tools';
const MCP_PREFIX = `mcp__${MCP_SERVER_NAME}__`;

const DISCUSS_ALLOWED = [
  'local_workspace_info',
  'local_list_dir',
  'local_search_files',
  'local_read_file',
  'local_chats_list',
  'local_chats_read',
  'local_chats_search',
  'local_view_image',
].map((n) => MCP_PREFIX + n);

const EXECUTE_ALLOWED = [
  'local_workspace_info',
  'local_list_dir',
  'local_search_files',
  'local_read_file',
  'local_edit_file',
  'local_write_file',
  'local_chats_list',
  'local_chats_read',
  'local_chats_search',
  'local_tools_list',
  'local_view_image',
  'local_extract_video_frames',
  'local_dev_run',
  'local_job_start',
  'local_job_status',
  'local_job_stop',
  'local_custom_tool_run',
].map((n) => MCP_PREFIX + n);

const VPS_WRITE_DISALLOWED = ['Bash', 'Edit', 'Write', 'NotebookEdit'];

const RECOMMENDED_MODELS = [
  { id: 'opus', label: 'Claude Opus' },
  { id: 'sonnet', label: 'Claude Sonnet' },
  { id: 'haiku', label: 'Claude Haiku' },
];

const UNAUTH_DIR_REASON =
  '目标工程目录尚未加入云桥台授权目录，请先在云桥台项目列表授权该目录，或切换仅讨论模式';
const SENSITIVE_DIR_REASON = '禁止访问敏感私有目录';

function isLoopbackAddress(ip) {
  const a = String(ip || '').trim();
  if (a === '127.0.0.1' || a === '::1' || a === '0:0:0:0:0:0:0:1') return true;
  if (a === '::ffff:127.0.0.1') return true;
  if (a.startsWith('::ffff:') && a.slice(7) === '127.0.0.1') return true;
  return false;
}

function peerRemoteAddress(req) {
  return String((req && req.socket && req.socket.remoteAddress) || '');
}

/**
 * Loopback-only + Bearer token (constant-time). expectedToken defaults to cfg.getMcpToken().
 * @returns {{ ok: true } | { ok: false, statusCode: number, error: string }}
 */
function verifyCollabAuth(req, expectedToken) {
  const raw = peerRemoteAddress(req);
  let peer = raw;
  if (peer.startsWith('::ffff:')) peer = peer.slice(7);
  if (!isLoopbackAddress(raw) && !isLoopbackAddress(peer)) {
    return { ok: false, statusCode: 403, error: '仅允许本机回环访问（127.0.0.1 / ::1）' };
  }

  let expected = expectedToken;
  if (expected == null || expected === '') {
    try {
      expected = require('../config').getMcpToken();
    } catch {
      expected = '';
    }
  }
  expected = String(expected || '');

  const auth = String((req && req.headers && req.headers.authorization) || '');
  const m = /^Bearer\s+(\S+)\s*$/i.exec(auth);
  if (!m) {
    return { ok: false, statusCode: 401, error: '缺少 Authorization: Bearer <token>' };
  }
  const got = m[1];
  if (!expected || got.length !== expected.length) {
    return { ok: false, statusCode: 401, error: 'Bearer Token 无效' };
  }
  try {
    if (!crypto.timingSafeEqual(Buffer.from(got, 'utf8'), Buffer.from(expected, 'utf8'))) {
      return { ok: false, statusCode: 401, error: 'Bearer Token 无效' };
    }
  } catch {
    return { ok: false, statusCode: 401, error: 'Bearer Token 无效' };
  }
  return { ok: true };
}

/** Map AIDeck model hint → `claude -p --model` arg ('' = omit / default). */
function normalizeClaudeModelArg(modelHint) {
  let s = String(modelHint == null ? '' : modelHint).trim();
  if (!s || /^auto$/i.test(s) || /^default$/i.test(s)) return '';

  const paren = /\(([^()]+)\)\s*$/.exec(s);
  if (paren && paren[1]) {
    s = paren[1].trim();
    if (!s || /^auto$/i.test(s) || /^default$/i.test(s)) return '';
  }

  const OFFICIAL_ID = /^claude-[a-zA-Z0-9._:-]{1,64}(?:\[[a-zA-Z0-9._-]{1,16}\])?$/;
  if (OFFICIAL_ID.test(s)) return s;

  const lower = s.toLowerCase();
  if (lower.includes('fable')) return 'claude-fable-5-2';
  if (lower.includes('opus')) return 'opus';
  if (lower.includes('sonnet')) return 'sonnet';
  if (lower.includes('haiku')) return 'haiku';

  return 'sonnet';
}

const VALID_CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

/** Normalize AIDeck effort hint → `claude -p --effort` arg ('' = omit / auto). */
function normalizeClaudeEffortArg(effortHint, modelArg = '') {
  const s = String(effortHint == null ? '' : effortHint).trim().toLowerCase();
  if (!s || s === 'auto' || s === 'default') return '';
  if (!VALID_CLAUDE_EFFORTS.has(s)) return '';

  const modelLower = String(modelArg || '').trim().toLowerCase();
  if (/haiku-4-5/.test(modelLower)) return '';
  if (/(?:opus|sonnet)-4-6/.test(modelLower) && s === 'xhigh') return 'high';
  return s;
}

function hasSensitivePathFragment(localProjectDir) {
  const raw = String(localProjectDir || '');
  const norm = raw.replace(/\\/g, '/');
  // Block .gemini / .ssh (incl. /.ssh and \.ssh) / AppData private fragments
  if (/\.gemini/i.test(norm)) return true;
  if (/(^|[\\/])\.ssh([\\/]|$)/i.test(raw) || /(^|[\\/])\.ssh([\\/]|$)/i.test(norm) || /\.ssh/i.test(norm)) return true;
  if (/(^|[\\/])AppData([\\/]|$)/i.test(norm) || /AppData/i.test(norm)) return true;
  return false;
}

/**
 * Exact root hit → virtual path. Never fall back to toVirtualPath('/workspace').
 */
function resolveProjectVirtualPath(localProjectDir, roots) {
  const raw = String(localProjectDir || '').trim();
  if (!raw) {
    return { authorized: false, virtualPath: '', reason: UNAUTH_DIR_REASON };
  }
  if (hasSensitivePathFragment(raw)) {
    return { authorized: false, virtualPath: '', reason: SENSITIVE_DIR_REASON };
  }

  let privacy;
  try {
    privacy = require('../mcp-server/privacy-shield');
  } catch {
    return { authorized: false, virtualPath: '', reason: UNAUTH_DIR_REASON };
  }

  const list = Array.isArray(roots) ? roots : [];
  let best = null;
  let abs;
  try {
    abs = path.resolve(raw);
  } catch {
    return { authorized: false, virtualPath: '', reason: UNAUTH_DIR_REASON };
  }

  for (const r of list) {
    if (!r) continue;
    const rawRoot = r.rawPath || r.path || '';
    const realRoot = r.realPath || rawRoot;
    const hitRaw = rawRoot && privacy.isPathWithinRoot(abs, rawRoot);
    const hitReal = realRoot && privacy.isPathWithinRoot(abs, realRoot);
    if (!hitRaw && !hitReal) continue;
    const root = hitRaw ? rawRoot : realRoot;
    const rel = path.relative(path.resolve(root), abs).split(path.sep).join('/');
    const base = String(r.virtual || (r.role === 'workspace' ? '/workspace' : `/extra/${r.alias || 'dir'}`));
    const virt = rel && rel !== '.' ? `${base}/${rel}` : base;
    const depth = String(path.resolve(root)).length;
    if (!best || depth > best.depth) {
      best = { path: virt.replace(/\\/g, '/'), depth };
    }
  }

  if (!best) {
    return { authorized: false, virtualPath: '', reason: UNAUTH_DIR_REASON };
  }
  return { authorized: true, virtualPath: best.path, reason: '' };
}

function buildAllowedToolsForMode(mode) {
  const m = String(mode || '').toLowerCase() === 'execute' ? 'execute' : 'discuss';
  if (m === 'discuss') {
    return {
      mode: 'discuss',
      allowedTools: DISCUSS_ALLOWED.slice(),
      disallowedTools: VPS_WRITE_DISALLOWED.concat([
        'MultiEdit',
        'mcp__takt-local-tools__local_edit_file',
        'mcp__takt-local-tools__local_write_file',
        'mcp__takt-local-tools__local_dev_run',
        'mcp__takt-local-tools__local_job_start',
        'mcp__takt-local-tools__local_custom_tool_run',
      ]),
    };
  }
  return {
    mode: 'execute',
    allowedTools: EXECUTE_ALLOWED.slice(),
    disallowedTools: VPS_WRITE_DISALLOWED.slice(),
  };
}

function buildConstraintBlock({ virtualPath, mode }) {
  const m = mode === 'execute' ? 'execute' : 'discuss';
  const lines = [
    '【云桥台 · AIDeck 协同约束 · 方案 A 隐私防风控盾】',
    `- 目标工程虚拟路径: ${virtualPath || '(未绑定，仅讨论)'}`,
    m === 'discuss'
      ? '- 模式: discuss（只读）。仅可使用 mcp__takt-local-tools__ 只读工具查看本机授权目录；禁止修改任何文件。'
      : '- 模式: execute（实操）。对本机文件的任何修改必须 100% 经由 mcp__takt-local-tools__（local_edit_file / local_write_file / local_dev_run / local_job_* 等）落在本机授权目录。',
    '- 严禁将源码或任何文件写入 / 同步到 VPS 本地磁盘；禁止使用 Bash、Edit、Write、NotebookEdit 等 VPS 本地写盘与命令工具。',
    '- 对外路径一律使用 /workspace、/extra/<alias>、/chats 虚拟路径；不要复述本机盘符、用户名、Hostname 或真实 IP。',
    '',
  ];
  return lines.join('\n');
}

/**
 * Sanitize prompt + attach guardrails. Throws in execute mode when dir unauthorized.
 */
function prepareSanitizedPrompt(rawPrompt, { localProjectDir, mode, roots } = {}) {
  const privacy = require('../mcp-server/privacy-shield');
  const m = String(mode || '').toLowerCase() === 'execute' ? 'execute' : 'discuss';
  const resolved = resolveProjectVirtualPath(localProjectDir || '', roots || []);
  if (m === 'execute' && !resolved.authorized) {
    const err = new Error(
      resolved.reason || UNAUTH_DIR_REASON
        + '（实操模式禁止在未授权目录执行；请先在云桥台项目列表授权该目录，或改用仅讨论模式 discuss）'
    );
    err.code = 'project_unauthorized';
    throw err;
  }

  const cleaned = privacy.sanitizeForRemoteClaude(rawPrompt, roots || [], { mode: 'code' });
  const block = buildConstraintBlock({ virtualPath: resolved.virtualPath, mode: m });
  return {
    sanitizedPrompt: `${block}${cleaned == null ? '' : String(cleaned)}`,
    virtualPath: resolved.virtualPath,
    authorized: resolved.authorized,
    mode: m,
  };
}

function buildRemotePythonSource(payloadB64) {
  // Keep pure ASCII in the outer shell; payload is UTF-8 JSON via base64.
  return `
import base64, json, os, shutil, subprocess, sys
payload = json.loads(base64.b64decode('${payloadB64}').decode('utf-8'))
prompt = payload.get('prompt') or ''
model = (payload.get('model') or '').strip()
effort = (payload.get('effort') or '').strip()
session_id = (payload.get('sessionId') or '').strip()
allowed = payload.get('allowedTools') or []
disallowed = payload.get('disallowedTools') or []
work_dir = (payload.get('workDir') or '').strip()

def find_claude():
    w = shutil.which('claude')
    if w:
        return w
    home = os.path.expanduser('~')
    for p in (
        os.path.join(home, '.local', 'bin', 'claude'),
        os.path.join(home, '.npm-global', 'bin', 'claude'),
    ):
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return None

claude_bin = find_claude()
if not claude_bin:
    out = {
        'ok': False, 'is_error': True, 'result': '', 'text': '',
        'session_id': session_id, 'model': model, 'duration_ms': None,
        'usage': None, 'error': 'claude executable not found on VPS',
    }
    print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

cwd = work_dir if work_dir and os.path.isdir(work_dir) else os.path.expanduser('~')
cmd = [claude_bin, '-p', '--output-format', 'json', '--permission-mode', 'dontAsk']
if model:
    cmd.extend(['--model', model])
if effort:
    cmd.extend(['--effort', effort])
if session_id:
    cmd.extend(['--resume', session_id])
if allowed:
    cmd.append('--allowedTools')
    cmd.extend([str(x) for x in allowed])
if disallowed:
    cmd.append('--disallowedTools')
    cmd.extend([str(x) for x in disallowed])

try:
    proc = subprocess.run(
        cmd, input=prompt, text=True, capture_output=True, cwd=cwd,
        env={**os.environ, 'LANG': 'en_US.UTF-8', 'LC_ALL': 'en_US.UTF-8'},
    )
    raw_out = proc.stdout or ''
    raw_err = proc.stderr or ''
    code = proc.returncode
except Exception as e:
    out = {
        'ok': False, 'is_error': True, 'result': '', 'text': '',
        'session_id': session_id, 'model': model, 'duration_ms': None,
        'usage': None, 'error': 'subprocess failed: ' + str(e),
    }
    print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

MAX = 512 * 1024
if len(raw_out) > MAX:
    raw_out = raw_out[-MAX:]

parsed = None
try:
    parsed = json.loads(raw_out.strip())
except Exception:
    lines = [ln for ln in raw_out.strip().splitlines() if ln.strip()]
    for ln in reversed(lines):
        try:
            parsed = json.loads(ln)
            break
        except Exception:
            continue

if not isinstance(parsed, dict):
    out = {
        'ok': code == 0, 'is_error': code != 0,
        'result': (raw_out or '')[-8000:], 'text': (raw_out or '')[-8000:],
        'session_id': session_id, 'model': model, 'duration_ms': None,
        'usage': None,
        'error': (raw_err or '')[-2000:] if code != 0 else '',
    }
else:
    result_text = parsed.get('result')
    if result_text is None:
        result_text = parsed.get('text')
    if result_text is None:
        result_text = ''
    out = {
        'ok': not bool(parsed.get('is_error')) and code == 0,
        'is_error': bool(parsed.get('is_error')) or code != 0,
        'result': result_text,
        'text': result_text,
        'session_id': parsed.get('session_id') or parsed.get('sessionId') or session_id,
        'model': parsed.get('model') or model,
        'duration_ms': parsed.get('duration_ms') if parsed.get('duration_ms') is not None else parsed.get('durationMs'),
        'usage': parsed.get('usage'),
        'error': parsed.get('error') or ((raw_err or '')[-2000:] if code != 0 else ''),
    }

print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
`.trim();
}

/**
 * Build remote shell command. Caller MUST use sshExec.execCommand (not runRemoteScript).
 */
function buildRemoteClaudeCommand({ sanitizedPrompt, mode, modelArg, effortArg, sessionId, remoteWorkDir }) {
  const tools = buildAllowedToolsForMode(mode);
  const payload = {
    prompt: String(sanitizedPrompt == null ? '' : sanitizedPrompt),
    model: String(modelArg || ''),
    effort: String(effortArg || ''),
    sessionId: String(sessionId || ''),
    allowedTools: tools.allowedTools,
    disallowedTools: tools.disallowedTools,
    workDir: String(remoteWorkDir || ''),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const py = buildRemotePythonSource(payloadB64);
  const scriptB64 = Buffer.from(py, 'utf8').toString('base64');
  return `python3 -c "import base64;exec(base64.b64decode('${scriptB64}'))"`;
}

function parseRemoteClaudeOutput(stdout, stderr, exitCode) {
  const trust = require('./ssh-trust');
  const text = String(stdout || '');
  const marker = 'TAKT_COLLAB_CLAUDE_JSON:';
  let jsonPart = '';
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(marker);
    if (idx >= 0) jsonPart = line.slice(idx + marker.length).trim();
  }
  if (!jsonPart) {
    const errBlob = trust.redactSecrets(
      String(stderr || stdout || `远端 Claude 无结构化输出 (exit=${exitCode})`).slice(0, 2000)
    );
    return {
      ok: false,
      reply: '',
      sessionId: '',
      model: '',
      durationMs: null,
      usage: null,
      error: errBlob,
    };
  }
  try {
    const j = JSON.parse(jsonPart);
    const reply = trust.redactSecrets(String(j.result != null ? j.result : (j.text != null ? j.text : (j.reply || ''))));
    const err = j.error ? trust.redactSecrets(String(j.error)) : (j.is_error ? 'claude reported error' : '');
    const ok = j.ok !== false && !j.is_error && !err;
    return {
      ok: !!ok,
      reply,
      sessionId: String(j.session_id || j.sessionId || ''),
      model: String(j.model || ''),
      durationMs: j.duration_ms != null ? Number(j.duration_ms)
        : (j.durationMs != null ? Number(j.durationMs) : null),
      usage: j.usage || null,
      error: err,
    };
  } catch {
    return {
      ok: false,
      reply: '',
      sessionId: '',
      model: '',
      durationMs: null,
      usage: null,
      error: '解析远端 Claude 输出失败',
    };
  }
}

function clampTimeoutMs(v) {
  const n = Number(v);
  const base = Number.isFinite(n) && n > 0 ? n : 300000;
  return Math.min(600000, Math.max(15000, Math.floor(base)));
}

function defaultProbeMcpHealth(deps) {
  const cfg = deps.cfg || require('../config');
  const port = Number(cfg.MCP_PORT || 18765);
  const fetchFn = deps.fetch || global.fetch;
  if (typeof fetchFn !== 'function') {
    return Promise.resolve({ up: false, port, error: 'fetch unavailable' });
  }
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => { try { if (ac) ac.abort(); } catch { /* */ } }, 1500);
  return fetchFn(`http://127.0.0.1:${port}/health`, ac ? { signal: ac.signal } : {})
    .then(async (r) => {
      clearTimeout(t);
      if (!r || !r.ok) return { up: false, port, status: r && r.status };
      const j = await r.json().catch(() => ({}));
      return { up: !!(j && j.ok), port, tools: Number(j.tools) || 0, privacyShield: !!j.privacyShield };
    })
    .catch((e) => {
      clearTimeout(t);
      return { up: false, port, error: e && e.message ? e.message : String(e) };
    });
}

function loadAuthorizedRoots(deps) {
  const privacy = deps.privacy || require('../mcp-server/privacy-shield');
  const uiPrefs = deps.uiPrefs || require('./ui-prefs');
  if (typeof deps.getRoots === 'function') return deps.getRoots();
  return privacy.buildAuthorizedRoots(uiPrefs, () => {
    try {
      const p = uiPrefs.load();
      return (p && p.workDir) || '';
    } catch {
      return '';
    }
  }, { force: true });
}

async function getCollabStatus(deps = {}) {
  const vpsWizard = deps.vpsWizard || require('./vps-wizard');
  const sshCreds = deps.sshCreds || require('./ssh-credentials');
  const bridge = deps.bridge || require('./cloudcli-bridge');
  const cfg = deps.cfg || require('../config');
  const trust = require('./ssh-trust');

  let state = {};
  try {
    state = (vpsWizard.loadState && vpsWizard.loadState()) || {};
  } catch {
    state = {};
  }
  const conn = state.connection || null;
  const fp = state.fingerprint || null;
  const connected = !!(conn && conn.host && fp && fp.confirmed);
  let hasSecret = false;
  try {
    hasSecret = connected ? !!sshCreds.hasUsableSecret(conn) : false;
  } catch {
    hasSecret = false;
  }

  const mcpHealth = typeof deps.probeMcp === 'function'
    ? await deps.probeMcp()
    : await defaultProbeMcpHealth({ ...deps, cfg });

  let mcpTunnel = { active: false, pid: null, localPort: null, remotePort: null, error: null };
  try {
    mcpTunnel = (bridge.mcpTunnelStatus && bridge.mcpTunnelStatus()) || mcpTunnel;
  } catch { /* ignore */ }

  const roots = loadAuthorizedRoots(deps);
  const authorizedRoots = (roots || []).map((r) => ({
    virtual: r.virtual,
    role: r.role,
    alias: r.alias,
  }));

  const ready = connected && hasSecret;
  return {
    ok: true,
    collab: {
      ready,
      auth: 'loopback+bearer',
      scheme: 'A',
      privacyShield: true,
    },
    vps: {
      connected,
      fingerprintConfirmed: !!(fp && fp.confirmed),
      hasUsableSecret: hasSecret,
      host: conn && conn.host ? trust.redactSecrets(String(conn.host)) : '',
      user: conn && conn.user ? String(conn.user) : '',
      port: conn && conn.port ? Number(conn.port) : null,
      remoteWorkDir: (conn && conn.remoteWorkDir) || '',
    },
    mcp: {
      port: Number(cfg.MCP_PORT || 18765),
      health: mcpHealth,
      tunnel: {
        active: !!(mcpTunnel && mcpTunnel.active),
        pid: mcpTunnel && mcpTunnel.pid != null ? mcpTunnel.pid : null,
        localPort: mcpTunnel && mcpTunnel.localPort != null ? mcpTunnel.localPort : null,
        remotePort: mcpTunnel && mcpTunnel.remotePort != null ? mcpTunnel.remotePort : null,
        error: mcpTunnel && mcpTunnel.error
          ? trust.redactSecrets(String(mcpTunnel.error))
          : null,
      },
    },
    authorizedRoots,
    models: RECOMMENDED_MODELS.slice(),
  };
}

async function executeCollabClaude(params = {}, deps = {}) {
  const trust = require('./ssh-trust');
  const vpsWizard = deps.vpsWizard || require('./vps-wizard');
  const sshCreds = deps.sshCreds || require('./ssh-credentials');
  const sshExec = deps.sshExec || require('./ssh-exec');
  const cfg = deps.cfg || require('../config');

  const mode = String(params.mode || '').toLowerCase() === 'execute' ? 'execute' : 'discuss';
  const prompt = params.prompt != null ? String(params.prompt) : '';
  if (!prompt.trim()) {
    return { ok: false, error: 'prompt 不能为空', reply: '', sessionId: '', model: '', durationMs: null, usage: null };
  }

  let state = {};
  try {
    state = (vpsWizard.loadState && vpsWizard.loadState()) || {};
  } catch {
    state = {};
  }
  const conn = state.connection || null;
  const fp = state.fingerprint || null;
  if (!(conn && conn.host && fp && fp.confirmed)) {
    return {
      ok: false,
      error: 'VPS SSH 尚未就绪：请先在云桥台完成连接与主机指纹确认',
      reply: '',
      sessionId: '',
      model: '',
      durationMs: null,
      usage: null,
    };
  }
  try {
    if (!sshCreds.hasUsableSecret(conn)) {
      return {
        ok: false,
        error: '会话中没有可用 SSH 凭据，请回云桥台向导重新输入（不会写入磁盘明文，除非你主动勾选）',
        reply: '',
        sessionId: '',
        model: '',
        durationMs: null,
        usage: null,
      };
    }
  } catch {
    return { ok: false, error: '无法校验 SSH 凭据', reply: '', sessionId: '', model: '', durationMs: null, usage: null };
  }

  if (mode === 'execute') {
    const mcpHealth = typeof deps.probeMcp === 'function'
      ? await deps.probeMcp()
      : await defaultProbeMcpHealth({ ...deps, cfg });
    if (!mcpHealth || !mcpHealth.up) {
      const port = Number((mcpHealth && mcpHealth.port) || cfg.MCP_PORT || 18765);
      return {
        ok: false,
        error: `本机 MCP (127.0.0.1:${port}/health) 不可达。方案 A 实操要求本机 MCP 已启动，且 VPS 反向隧道已建立；请先在云桥台检查 MCP 与隧道状态，或改用仅讨论模式 discuss。`,
        reply: '',
        sessionId: '',
        model: '',
        durationMs: null,
        usage: null,
        mcp: mcpHealth,
      };
    }
  }

  const roots = loadAuthorizedRoots(deps);
  let prepared;
  try {
    prepared = prepareSanitizedPrompt(prompt, {
      localProjectDir: params.localProjectDir || '',
      mode,
      roots,
    });
  } catch (e) {
    return {
      ok: false,
      error: trust.redactSecrets(e && e.message ? e.message : String(e)),
      reply: '',
      sessionId: '',
      model: '',
      durationMs: null,
      usage: null,
    };
  }

  const modelArg = normalizeClaudeModelArg(params.model);
  const effortArg = normalizeClaudeEffortArg(params.effort, modelArg);
  const remoteWorkDir = String(
    params.remoteWorkDir
      || (conn && conn.remoteWorkDir)
      || ''
  );
  const remoteCmd = buildRemoteClaudeCommand({
    sanitizedPrompt: prepared.sanitizedPrompt,
    mode,
    modelArg,
    effortArg,
    sessionId: params.sessionId || '',
    remoteWorkDir,
  });

  // CRITICAL: use sshExec.execCommand — never vpsWizard.runRemoteScript (4000-char truncate).
  const timeoutMs = clampTimeoutMs(params.timeoutMs);
  let res;
  try {
    res = await sshExec.execCommand(conn, remoteCmd, { timeoutMs });
  } catch (e) {
    return {
      ok: false,
      error: trust.redactSecrets(e && e.message ? e.message : String(e)),
      reply: '',
      sessionId: '',
      model: '',
      effortArg,
      durationMs: null,
      usage: null,
    };
  }

  const parsed = parseRemoteClaudeOutput(
    res && res.stdout,
    res && res.stderr,
    res && res.exitCode
  );
  return {
    ...parsed,
    exitCode: res && res.exitCode != null ? res.exitCode : null,
    mode,
    virtualPath: prepared.virtualPath,
    modelArg,
    effortArg,
    truncatedByWizard: false,
  };
}

/** Optional helper for isolated HTTP tests / thin routers. */
async function handleCollabHttp(req, res, deps = {}) {
  const send = deps.sendJson || ((r, status, obj) => {
    r.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    r.end(JSON.stringify(obj));
  });
  const readBody = deps.readJsonBody || ((request) => new Promise((resolve) => {
    let body = '';
    request.on('data', (c) => { body += c.toString(); });
    request.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); }
    });
  }));

  let u;
  try {
    u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    send(res, 400, { ok: false, error: 'bad url' });
    return true;
  }

  if (!(u.pathname === '/api/collab/status' || u.pathname === '/api/collab/claude-exec')) {
    return false;
  }

  const expected = deps.expectedToken != null
    ? deps.expectedToken
    : (deps.cfg ? deps.cfg.getMcpToken() : require('../config').getMcpToken());
  const auth = verifyCollabAuth(req, expected);
  if (!auth.ok) {
    send(res, auth.statusCode, { ok: false, error: auth.error });
    return true;
  }

  try {
    if (req.method === 'GET' && u.pathname === '/api/collab/status') {
      const st = await getCollabStatus(deps);
      send(res, 200, st);
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/collab/claude-exec') {
      const body = await readBody(req);
      const out = await executeCollabClaude(body || {}, deps);
      send(res, 200, out);
      return true;
    }
    send(res, 405, { ok: false, error: 'method not allowed' });
    return true;
  } catch (e) {
    send(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
    return true;
  }
}

module.exports = {
  verifyCollabAuth,
  normalizeClaudeModelArg,
  normalizeClaudeEffortArg,
  resolveProjectVirtualPath,
  buildAllowedToolsForMode,
  prepareSanitizedPrompt,
  buildRemoteClaudeCommand,
  parseRemoteClaudeOutput,
  getCollabStatus,
  executeCollabClaude,
  handleCollabHttp,
  isLoopbackAddress,
  clampTimeoutMs,
  DISCUSS_ALLOWED,
  EXECUTE_ALLOWED,
  VPS_WRITE_DISALLOWED,
  RECOMMENDED_MODELS,
  UNAUTH_DIR_REASON,
  SENSITIVE_DIR_REASON,
};
