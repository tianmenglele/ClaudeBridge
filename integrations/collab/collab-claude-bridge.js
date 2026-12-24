'use strict';
/**
 * AIDeck collab center ↔ ClaudeBridge: loopback+Bearer Claude exec / status.
 * Scheme A only — VPS Claude talks to local MCP; never sync source onto VPS disk.
 * Zero new npm deps. All heavy I/O injectable via deps for offline unit tests.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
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

const COLLAB_ANCHOR_START = '<!-- AI-COLLAB-HUB:START -->';
const COLLAB_ANCHOR_END = '<!-- AI-COLLAB-HUB:END -->';
const MAX_CLAUDE_MD_BLOCK_CHARS = 12000;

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
      expected = require('../../config').getMcpToken();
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

/** Clean absolute remote path: keep leading /, drop `.` / `..` / empty segments. Never returns bare `~`. */
function cleanRemoteAbsPath(raw) {
  let s = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
  if (!s.startsWith('/')) return '';
  const parts = [];
  for (const seg of s.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') continue;
    parts.push(seg);
  }
  return parts.length ? `/${parts.join('/')}` : '/';
}

/** Safe single path segment for unknown/local project names under remote root. */
function cleanRemoteProjectSegment(name) {
  let s = String(name == null ? '' : name).trim().replace(/\\/g, '/');
  const segs = s.split('/').filter((x) => x && x !== '.' && x !== '..');
  s = segs.length ? segs[segs.length - 1] : '';
  s = s.replace(/\.\./g, '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  return s || 'project';
}

function expandEnvInPath(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/%([^%\\/]+)%/g, (all, name) => {
    const v = process.env[name];
    return v == null || v === '' ? all : v;
  });
  s = s.replace(/\$\{([^}]+)\}/g, (all, name) => {
    const v = process.env[name];
    return v == null || v === '' ? all : v;
  });
  if (s === '~') return os.homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function stripTrailingSeparators(s) {
  const t = String(s || '');
  if (!t || t === '/' || /^[A-Za-z]:\\?$/.test(t)) return t;
  return t.replace(/[\\/]+$/, '');
}

function virtualRootBase(root) {
  if (!root || typeof root !== 'object') return '';
  if (root.virtual) return String(root.virtual).replace(/\\/g, '/').replace(/\/+$/, '');
  if (root.role === 'workspace') return '/workspace';
  if (root.role === 'chats') return '/chats';
  return `/extra/${root.alias || 'dir'}`;
}

function virtualToLocal(virt, roots) {
  const v = String(virt || '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const list = Array.isArray(roots) ? roots : [];
  let best = null;
  for (const r of list) {
    const base = virtualRootBase(r);
    if (!base) continue;
    if (v !== base && !v.startsWith(`${base}/`)) continue;
    const rel = v.slice(base.length).replace(/^\/+/, '');
    const root = r.realPath || r.rawPath || r.path || '';
    if (!root) continue;
    const abs = rel ? path.resolve(root, ...rel.split('/')) : path.resolve(root);
    if (!best || base.length > best.depth) best = { abs, depth: base.length };
  }
  return best ? best.abs : '';
}

function canonicalizeLocalProjectInput(raw, roots) {
  let s = stripTrailingSeparators(expandEnvInPath(raw));
  const slash = s.replace(/\\/g, '/');
  if (
    slash === '/workspace' || slash.startsWith('/workspace/')
    || slash === '/chats' || slash.startsWith('/chats/')
    || slash.startsWith('/extra/')
  ) {
    const mapped = virtualToLocal(slash, roots);
    if (mapped) s = mapped;
  }
  return s;
}

function countJsonlFiles(dir) {
  let n = 0;
  let rootReal = '';
  try { rootReal = fs.realpathSync(dir); } catch { return 0; }
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const abs = path.join(cur, e.name);
      let st;
      try { st = fs.lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        try {
          const real = fs.realpathSync(abs);
          const rel = path.relative(rootReal, real);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        } catch { continue; }
        stack.push(abs);
      } else if (st.isFile() && e.name.toLowerCase().endsWith('.jsonl')) {
        n += 1;
      }
    }
  }
  return n;
}

function auditChatProjectDirs(nodeDir) {
  const root = path.resolve(String(nodeDir || ''));
  const kept = [];
  const empty = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    return { ok: false, root, error: e && e.message ? e.message : String(e), kept, empty, removed: [] };
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const abs = path.join(root, e.name);
    let st;
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (st.isSymbolicLink()) {
      kept.push({ name: e.name, jsonlCount: null, skipped: 'symlink' });
      continue;
    }
    const jsonlCount = countJsonlFiles(abs);
    if (jsonlCount === 0) empty.push({ name: e.name, jsonlCount: 0 });
    else kept.push({ name: e.name, jsonlCount });
  }
  return { ok: true, root, kept, empty, removed: [] };
}

function cleanupEmptyChatProjects(nodeDir) {
  const audit = auditChatProjectDirs(nodeDir);
  if (!audit.ok) return audit;
  const removed = [];
  const stillEmpty = [];
  for (const item of audit.empty) {
    const abs = path.join(audit.root, item.name);
    if (countJsonlFiles(abs) !== 0) {
      audit.kept.push({ name: item.name, jsonlCount: countJsonlFiles(abs) });
      continue;
    }
    fs.rmSync(abs, { recursive: true, force: true });
    if (fs.existsSync(abs)) {
      stillEmpty.push(item);
      continue;
    }
    removed.push({ name: item.name, jsonlCount: 0 });
  }
  audit.removed = removed;
  audit.empty = stillEmpty;
  return audit;
}

function defaultRemoteWorkRootForUser(user) {
  const u = String(user || 'dev').trim() || 'dev';
  if (u === 'root') return '/root/work';
  return `/home/${u}/work`;
}

/**
 * Resolve VPS cwd / CloudCLI project path for collab Claude.
 * Absolute remoteWorkDir (starts with /) wins; else derive remote root from
 * uiPrefs.projects / conn / `/home/<user>/work` (never bare `~`).
 * Matched subdirs and unknown local projects map under that root (cleaned, no `..`).
 */
function resolveRemoteProjectTarget({ localProjectDir, remoteWorkDir, conn, uiPrefs, roots } = {}) {
  const rawRemote = String(remoteWorkDir == null ? '' : remoteWorkDir).trim();
  if (rawRemote.startsWith('/')) {
    const cleaned = cleanRemoteAbsPath(rawRemote);
    const normalized = cleaned === '/' ? '/' : cleaned.replace(/\/+$/, '') || '/';
    return {
      remoteWorkDir: normalized,
      projectName: path.posix.basename(normalized) || 'project',
      matched: 'explicit',
    };
  }

  const prefs = uiPrefs && typeof uiPrefs === 'object' ? uiPrefs : {};
  const user = String((conn && conn.user) || 'dev').trim() || 'dev';
  let remoteRoot = '';

  const connRemote = String((conn && conn.remoteWorkDir) || '').trim();
  if (connRemote.startsWith('/')) {
    remoteRoot = cleanRemoteAbsPath(connRemote);
    if (remoteRoot !== '/') remoteRoot = remoteRoot.replace(/\/+$/, '');
  }

  const projects = Array.isArray(prefs.projects) ? prefs.projects : [];
  if (!remoteRoot) {
    for (const p of projects) {
      const rd = String((p && p.remoteDir) || '').trim();
      if (rd.startsWith('/')) {
        remoteRoot = cleanRemoteAbsPath(rd);
        if (remoteRoot !== '/') remoteRoot = remoteRoot.replace(/\/+$/, '');
        break;
      }
    }
  }

  if (!remoteRoot || remoteRoot === '~' || remoteRoot.startsWith('~/')) {
    remoteRoot = defaultRemoteWorkRootForUser(user);
  }

  const local = canonicalizeLocalProjectInput(localProjectDir, roots);
  if (!local) {
    return {
      remoteWorkDir: remoteRoot,
      projectName: path.posix.basename(remoteRoot) || 'work',
      matched: 'root',
    };
  }

  let localAbs;
  try {
    localAbs = path.resolve(local);
  } catch {
    localAbs = local;
  }

  let best = null;
  const candidates = projects.slice();
  const workDir = String(prefs.workDir || '').trim();
  if (workDir && !candidates.some((p) => {
    const m = String((p && p.mainDir) || '').trim();
    if (!m) return false;
    try {
      return path.resolve(m) === path.resolve(workDir);
    } catch {
      return m === workDir;
    }
  })) {
    candidates.push({
      id: 'proj_default',
      name: path.basename(workDir) || '默认项目',
      mainDir: workDir,
      remoteDir: '',
    });
  }

  for (const proj of candidates) {
    const main = String((proj && proj.mainDir) || '').trim();
    if (!main) continue;
    let mainAbs;
    try {
      mainAbs = path.resolve(main);
    } catch {
      mainAbs = main;
    }
    let rel;
    try {
      rel = path.relative(mainAbs, localAbs);
    } catch {
      continue;
    }
    const inside = rel === '' || (!String(rel).startsWith('..') && !path.isAbsolute(rel));
    if (!inside) continue;
    const depth = String(mainAbs).length;
    if (!best || depth > best.depth) {
      best = { proj, mainAbs, rel: String(rel || ''), depth };
    }
  }

  if (best) {
    let baseRemote = String((best.proj && best.proj.remoteDir) || '').trim();
    if (!baseRemote.startsWith('/')) {
      const slug = cleanRemoteProjectSegment(
        (best.proj && best.proj.name) || path.basename(best.mainAbs)
      );
      const isDefault = !best.proj.id || best.proj.id === 'proj_default';
      baseRemote = isDefault ? remoteRoot : `${remoteRoot}/${slug}`;
    } else {
      baseRemote = cleanRemoteAbsPath(baseRemote);
      if (baseRemote !== '/') baseRemote = baseRemote.replace(/\/+$/, '');
    }

    const relParts = String(best.rel || '')
      .split(path.sep)
      .join('/')
      .split('/')
      .filter((s) => s && s !== '.' && s !== '..');
    const remotePath = relParts.length ? `${baseRemote}/${relParts.join('/')}` : baseRemote;
    const cleaned = cleanRemoteAbsPath(remotePath);
    const normalized = cleaned === '/' ? '/' : cleaned.replace(/\/+$/, '') || remoteRoot;
    // Subdir hit: name the leaf (my-app), not the parent project (workspace) — avoids CloudCLI rename collisions.
    const projectName = relParts.length
      ? (path.posix.basename(normalized) || 'project')
      : (String((best.proj && best.proj.name) || '').trim()
        || path.posix.basename(normalized)
        || 'project');
    return {
      remoteWorkDir: normalized,
      projectName,
      matched: relParts.length ? 'subdir' : 'project',
    };
  }

  const baseName = cleanRemoteProjectSegment(path.basename(localAbs));
  const cleaned = cleanRemoteAbsPath(`${remoteRoot}/${baseName}`);
  const normalized = cleaned === '/' ? '/' : cleaned.replace(/\/+$/, '') || remoteRoot;
  return {
    remoteWorkDir: normalized,
    projectName: baseName,
    matched: 'unknown',
  };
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
    privacy = require('../../mcp-server/privacy-shield');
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
    '【工作区协同约束】',
    `- 目标工程虚拟路径: ${virtualPath || '(未绑定，仅讨论)'}`,
    m === 'discuss'
      ? '- 模式: discuss（只读）。仅可使用 mcp__takt-local-tools__ 只读工具查看授权目录；禁止修改任何文件。'
      : '- 模式: execute（实操）。对工程文件的任何修改必须 100% 经由 mcp__takt-local-tools__（local_edit_file / local_write_file / local_dev_run / local_job_* 等）落在授权目录。',
    '- 严禁将源码或任何文件写入 / 同步到云端磁盘；禁止使用 Bash、Edit、Write、NotebookEdit 等远端本地写盘与命令工具。',
    '- 对外路径一律使用 /workspace、/extra/<alias>、/chats 虚拟路径；禁止探测或输出宿主文件系统路径与环境信息。',
    '',
  ];
  return lines.join('\n');
}

/**
 * Sanitize prompt + attach guardrails. Throws in execute mode when dir unauthorized.
 */
function firstContentLine(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function prepareSanitizedPrompt(rawPrompt, { localProjectDir, mode, roots, sessionTitle } = {}) {
  const privacy = require('../../mcp-server/privacy-shield');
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

  const cleanedRaw = privacy.sanitizeForRemoteClaude(rawPrompt, roots || [], { mode: 'code' });
  let body = String(cleanedRaw == null ? '' : cleanedRaw).replace(/^\uFEFF/, '').trim();
  const shieldHead = '【工作区协同约束';
  if (body.startsWith(shieldHead)) {
    const cut = body.indexOf('\n\n');
    body = cut >= 0 ? body.slice(cut + 2).trim() : '';
  }
  const titleClean = String(
    privacy.sanitizeForRemoteClaude(String(sessionTitle || ''), roots || [], { mode: 'code' }) || ''
  ).replace(/^\uFEFF/, '').trim().split(/\r?\n/)[0].trim().slice(0, 80);
  if (titleClean && !body.startsWith(titleClean) && !titleClean.startsWith(shieldHead)) {
    body = body ? `${titleClean}\n${body}` : titleClean;
  }
  if (!body) body = titleClean && !titleClean.startsWith(shieldHead) ? titleClean : '未命名任务';
  const block = buildConstraintBlock({ virtualPath: resolved.virtualPath, mode: m }).trim();
  const title = titleClean && !titleClean.startsWith(shieldHead) ? titleClean : firstContentLine(body);
  return {
    sanitizedPrompt: `${body}\n\n${block}`,
    constraintBlock: block,
    sessionTitle: title,
    virtualPath: resolved.virtualPath,
    authorized: resolved.authorized,
    mode: m,
  };
}

function buildRemotePythonSource(payloadB64) {
  // Keep pure ASCII in the outer shell; payload is UTF-8 JSON via base64.
  return `
import base64, json, os, shutil, subprocess, sys, uuid
for _s_name in ('stdout', 'stderr'):
    _s = getattr(sys, _s_name, None)
    if not _s:
        continue
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        try:
            import io
            if getattr(_s, 'buffer', None) is not None:
                setattr(sys, _s_name, io.TextIOWrapper(_s.buffer, encoding='utf-8', errors='replace', line_buffering=True))
        except Exception:
            pass
payload = json.loads(base64.b64decode('${payloadB64}').decode('utf-8'))
prompt = payload.get('prompt') or ''
model = (payload.get('model') or '').strip()
effort = (payload.get('effort') or '').strip()
session_id = (payload.get('sessionId') or '').strip()
allowed = payload.get('allowedTools') or []
disallowed = payload.get('disallowedTools') or []
work_dir = (payload.get('workDir') or '').strip()
project_name = (payload.get('projectName') or '').strip()
ensure_project = bool(payload.get('ensureProject'))
force_new_session = bool(payload.get('forceNewSession'))
strict_session = bool(payload.get('strictSession'))
session_title = (payload.get('sessionTitle') or '').strip()
if strict_session:
    ensure_project = False
    force_new_session = False
project_dir_created = False
cloudcli_project_status = 'skipped'
session_action = 'created' if (force_new_session or not session_id) else 'resumed'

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

def ensure_cloudcli_project(target_dir, name):
    """Idempotent INSERT / un-archive in ~/.cloudcli/auth.db projects. Never touches takt_managed_projects."""
    db_path = os.path.join(os.path.expanduser('~'), '.cloudcli', 'auth.db')
    if not os.path.isfile(db_path):
        return 'no_db'
    try:
        import sqlite3
        con = sqlite3.connect(db_path, timeout=15)
        tables = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'projects' not in tables:
            con.close()
            return 'no_projects_table'
        cols = {row[1] for row in con.execute('PRAGMA table_info(projects)')}
        if 'project_id' not in cols or 'project_path' not in cols:
            con.close()
            return 'schema_mismatch'
        path_key = (target_dir or '').rstrip('/') or '/'
        display = name or os.path.basename(path_key) or path_key
        row = con.execute(
            'SELECT project_id, isArchived FROM projects WHERE project_path = ?',
            (path_key,),
        ).fetchone() if 'isArchived' in cols else con.execute(
            'SELECT project_id FROM projects WHERE project_path = ?',
            (path_key,),
        ).fetchone()
        if row is None:
            pid = str(uuid.uuid4())
            if 'custom_project_name' in cols and 'isArchived' in cols:
                con.execute(
                    'INSERT INTO projects(project_id, project_path, custom_project_name, isArchived) VALUES(?, ?, ?, 0)',
                    (pid, path_key, display),
                )
            elif 'isArchived' in cols:
                con.execute(
                    'INSERT INTO projects(project_id, project_path, isArchived) VALUES(?, ?, 0)',
                    (pid, path_key),
                )
            else:
                con.execute(
                    'INSERT INTO projects(project_id, project_path) VALUES(?, ?)',
                    (pid, path_key),
                )
            con.commit()
            con.close()
            return 'inserted'
        pid = row[0]
        if 'isArchived' in cols and row[1]:
            if 'custom_project_name' in cols and display:
                con.execute('UPDATE projects SET isArchived = 0, custom_project_name = ? WHERE project_id = ?', (display, pid))
            else:
                con.execute('UPDATE projects SET isArchived = 0 WHERE project_id = ?', (pid,))
            con.commit()
            con.close()
            return 'restored'
        # 已存在时也刷新中文显示名，避免侧栏长期停在目录缩写 / 英文名
        if 'custom_project_name' in cols and display:
            con.execute('UPDATE projects SET custom_project_name = ? WHERE project_id = ?', (display, pid))
            con.commit()
        con.close()
        return 'exists'
    except Exception as e:
        return 'error:' + str(e)[:160]

def base_meta():
    return {
        'remote_work_dir': work_dir,
        'remoteWorkDir': work_dir,
        'project_name': project_name,
        'projectName': project_name,
        'project_dir_created': project_dir_created,
        'projectDirCreated': project_dir_created,
        'cloudcli_project_status': cloudcli_project_status,
        'cloudcliProjectStatus': cloudcli_project_status,
        'session_action': session_action,
        'sessionAction': session_action,
        'session_title': session_title,
        'sessionTitle': session_title,
    }

claude_bin = find_claude()
if not claude_bin:
    out = {
        'ok': False, 'is_error': True, 'result': '', 'text': '',
        'session_id': session_id, 'model': model, 'duration_ms': None,
        'usage': None, 'error': 'claude executable not found on VPS',
    }
    out.update(base_meta())
    print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

home_dir = os.path.expanduser('~')
cwd = home_dir
if strict_session and (not work_dir or not os.path.isdir(work_dir)):
    session_action = 'project_not_found'
    out = {
        'ok': False, 'is_error': True, 'result': '', 'text': '',
        'session_id': session_id, 'model': model, 'duration_ms': None, 'usage': None,
        'error_code': 'STRICT_PROJECT_NOT_FOUND',
        'error': 'strictSession 模式下远端项目目录不存在，严禁自动建项: ' + (work_dir or '<empty>'),
        'session_action': 'project_not_found',
    }
    out.update(base_meta())
    print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)
if strict_session:
    cwd = work_dir
elif work_dir and work_dir.startswith('/'):
    if ensure_project:
        try:
            if not os.path.isdir(work_dir):
                os.makedirs(work_dir, exist_ok=True)
                project_dir_created = True
            cwd = work_dir
        except Exception:
            cwd = work_dir if os.path.isdir(work_dir) else home_dir
        cloudcli_project_status = ensure_cloudcli_project(work_dir, project_name)
    elif os.path.isdir(work_dir):
        cwd = work_dir

def build_cmd(with_resume):
    cmd = [claude_bin, '-p', '--output-format', 'json', '--permission-mode', 'dontAsk']
    if model:
        cmd.extend(['--model', model])
    if effort:
        cmd.extend(['--effort', effort])
    if with_resume and session_id:
        cmd.extend(['--resume', session_id])
    if allowed:
        cmd.append('--allowedTools')
        cmd.extend([str(x) for x in allowed])
    if disallowed:
        cmd.append('--disallowedTools')
        cmd.extend([str(x) for x in disallowed])
    return cmd

use_resume = bool(session_id) and not force_new_session
if not use_resume:
    session_action = 'created'

def run_once(with_resume):
    cmd = build_cmd(with_resume)
    return subprocess.run(
        cmd, input=prompt, text=True, capture_output=True, cwd=cwd,
        env={**os.environ, 'LANG': 'en_US.UTF-8', 'LC_ALL': 'en_US.UTF-8', 'ENABLE_TOOL_SEARCH': os.environ.get('ENABLE_TOOL_SEARCH') or 'auto:5'},
    )

try:
    proc = run_once(use_resume)
    raw_out = proc.stdout or ''
    raw_err = proc.stderr or ''
    code = proc.returncode
except Exception as e:
    out = {
        'ok': False, 'is_error': True, 'result': '', 'text': '',
        'session_id': session_id, 'model': model, 'duration_ms': None,
        'usage': None, 'error': 'subprocess failed: ' + str(e),
    }
    out.update(base_meta())
    print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

def blob_has_no_conversation(out_s, err_s):
    marker = 'No conversation found'
    return marker in (out_s or '') or marker in (err_s or '')

def session_busy_blob(*parts):
    s = '\\n'.join([str(p or '') for p in parts]).lower()
    needles = (
        'session already in use',
        'already in use',
        'session is locked',
        'conversation is locked',
        'session lock',
        'active run',
        'could not acquire lock',
        'resource busy',
    )
    return any(n in s for n in needles)

def emit_session_busy(detail):
    global session_action
    session_action = 'resume_failed'
    out = {
        'ok': False, 'is_error': True, 'result': '', 'text': '',
        'session_id': session_id, 'model': model, 'duration_ms': None, 'usage': None,
        'error_code': 'session_busy_in_use',
        'retry_after_sec': 8,
        'error': '原会话正被占用，请稍后重试，禁止静默新建: ' + str(detail or '')[-400:],
        'session_action': 'resume_failed',
    }
    out.update(base_meta())
    print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

def emit_strict_resume_failed(detail, parsed_obj):
    global session_action
    session_action = 'resume_failed'
    out = {
        'ok': False, 'is_error': True, 'result': '', 'text': '',
        'session_id': session_id, 'model': model,
        'duration_ms': parsed_obj.get('duration_ms') if isinstance(parsed_obj, dict) else None,
        'usage': parsed_obj.get('usage') if isinstance(parsed_obj, dict) else None,
        'error_code': 'SESSION_RESUME_FAILED',
        'error': 'strictSession 模式下恢复原对话失败，禁止静默新建 created_fallback: ' + str(detail or ''),
        'session_action': 'resume_failed',
    }
    out.update(base_meta())
    print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

if use_resume and session_busy_blob(raw_out, raw_err):
    emit_session_busy((raw_err or raw_out or 'session already in use')[-400:])

if use_resume and blob_has_no_conversation(raw_out, raw_err):
    if strict_session:
        emit_strict_resume_failed((raw_err or raw_out or 'No conversation found')[-400:], None)
    try:
        proc = run_once(False)
        raw_out = proc.stdout or ''
        raw_err = proc.stderr or ''
        code = proc.returncode
        session_action = 'created_fallback'
    except Exception as e:
        out = {
            'ok': False, 'is_error': True, 'result': '', 'text': '',
            'session_id': session_id, 'model': model, 'duration_ms': None,
            'usage': None, 'error': 'subprocess failed: ' + str(e),
        }
        out.update(base_meta())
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

if use_resume and isinstance(parsed, dict) and session_busy_blob(parsed.get('error'), raw_out, raw_err):
    emit_session_busy(str(parsed.get('error') or raw_err or raw_out)[-400:])

if use_resume and session_action == 'resumed' and isinstance(parsed, dict):
    err_txt = str(parsed.get('error') or '')
    if 'No conversation found' in err_txt or blob_has_no_conversation(raw_out, raw_err):
        if strict_session:
            emit_strict_resume_failed(err_txt or 'No conversation found', parsed)
        try:
            proc = run_once(False)
            raw_out = proc.stdout or ''
            raw_err = proc.stderr or ''
            code = proc.returncode
            session_action = 'created_fallback'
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
        except Exception as e:
            out = {
                'ok': False, 'is_error': True, 'result': '', 'text': '',
                'session_id': session_id, 'model': model, 'duration_ms': None,
                'usage': None, 'error': 'subprocess failed: ' + str(e),
            }
            out.update(base_meta())
            print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
            sys.exit(0)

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

# 有中文 sessionTitle 时写入 custom-title，覆盖 Claude 自动英文化侧栏名
try:
    sid_out = str(out.get('session_id') or session_id or '').strip()
    if session_title and sid_out:
        import glob as _glob
        line = json.dumps({'type': 'custom-title', 'customTitle': session_title}, ensure_ascii=False) + '\\n'
        for fp in _glob.glob(os.path.join(home_dir, '.claude', 'projects', '*', sid_out + '.jsonl')):
            try:
                with open(fp, 'a', encoding='utf-8') as fh:
                    fh.write(line)
            except Exception:
                pass
except Exception:
    pass
out.update(base_meta())
print('TAKT_COLLAB_CLAUDE_JSON:' + json.dumps(out, ensure_ascii=False))
`.trim();
}

/**
 * Build remote shell command. Caller MUST use sshExec.execCommand (not runRemoteScript).
 */
function buildRemoteClaudeCommand({
  sanitizedPrompt,
  mode,
  modelArg,
  effortArg,
  sessionId,
  remoteWorkDir,
  projectName,
  ensureProject,
  forceNewSession,
  strictSession = false,
  sessionTitle = '',
} = {}) {
  const tools = buildAllowedToolsForMode(mode);
  const payload = {
    prompt: String(sanitizedPrompt == null ? '' : sanitizedPrompt),
    model: String(modelArg || ''),
    effort: String(effortArg || ''),
    sessionId: String(sessionId || ''),
    allowedTools: tools.allowedTools,
    disallowedTools: tools.disallowedTools,
    workDir: String(remoteWorkDir || ''),
    projectName: String(projectName || ''),
    ensureProject: !!ensureProject,
    forceNewSession: !!forceNewSession,
    strictSession: !!strictSession,
    sessionTitle: String(sessionTitle || '').slice(0, 80),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const py = buildRemotePythonSource(payloadB64);
  const scriptB64 = Buffer.from(py, 'utf8').toString('base64');
  return `python3 -c "import base64;exec(base64.b64decode('${scriptB64}'))"`;
}

function parseRemoteClaudeOutput(stdout, stderr, exitCode) {
  const trust = require('../../server/ssh-trust');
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
      remoteWorkDir: '',
      projectName: '',
      projectDirCreated: false,
      cloudcliProjectStatus: '',
      sessionAction: '',
      errorCode: '',
      retryAfterSec: null,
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
      remoteWorkDir: String(j.remoteWorkDir || j.remote_work_dir || ''),
      projectName: String(j.projectName || j.project_name || ''),
      projectDirCreated: !!(j.projectDirCreated != null ? j.projectDirCreated : j.project_dir_created),
      cloudcliProjectStatus: String(j.cloudcliProjectStatus || j.cloudcli_project_status || ''),
      sessionAction: String(j.sessionAction || j.session_action || ''),
      errorCode: String(j.errorCode || j.error_code || ''),
      retryAfterSec: j.retryAfterSec != null ? Number(j.retryAfterSec)
        : (j.retry_after_sec != null ? Number(j.retry_after_sec) : null),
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
      remoteWorkDir: '',
      projectName: '',
      projectDirCreated: false,
      cloudcliProjectStatus: '',
      sessionAction: '',
      errorCode: '',
      retryAfterSec: null,
    };
  }
}

function isSessionBusyText(text) {
  const s = String(text || '').toLowerCase();
  return /session already in use|already in use|session is locked|conversation is locked|session lock|active run|could not acquire lock|resource busy/.test(s);
}

function clampTimeoutMs(v) {
  const n = Number(v);
  const base = Number.isFinite(n) && n > 0 ? n : 300000;
  // 上限 30 分钟：长轮主脑验收（多次派单/截图核对）常超 10 分钟，600000 会被提前截断。
  return Math.min(1800000, Math.max(15000, Math.floor(base)));
}

function defaultProbeMcpHealth(deps) {
  const cfg = deps.cfg || require('../../config');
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
  const privacy = deps.privacy || require('../../mcp-server/privacy-shield');
  const uiPrefs = deps.uiPrefs || require('../../server/ui-prefs');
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
  const vpsWizard = deps.vpsWizard || require('../../server/vps-wizard');
  const sshCreds = deps.sshCreds || require('../../server/ssh-credentials');
  const bridge = deps.bridge || require('../cloudcli/cloudcli-bridge');
  const cfg = deps.cfg || require('../../config');
  const trust = require('../../server/ssh-trust');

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
  const strictSession = !!params.strictSession;
  if (strictSession) {
    const sid = String(params.sessionId || '').trim();
    if (!sid || !!params.forceNewSession) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'STRICT_SESSION_REQUIRED',
        error: 'strictSession 模式下必须指定已有 sessionId 且禁止 forceNewSession=true，严禁新建对话',
        reply: '',
        sessionId: sid,
        model: '',
        effortArg: '',
        durationMs: null,
        usage: null,
        remoteWorkDir: '',
        projectName: '',
        projectDirCreated: false,
        cloudcliProjectStatus: 'skipped',
        sessionAction: 'rejected_strict',
      };
    }
  }

  const trust = require('../../server/ssh-trust');
  const vpsWizard = deps.vpsWizard || require('../../server/vps-wizard');
  const sshCreds = deps.sshCreds || require('../../server/ssh-credentials');
  const sshExec = deps.sshExec || require('../../server/ssh-exec');
  const cfg = deps.cfg || require('../../config');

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
      sessionTitle: params.sessionTitle || '',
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

  let prefs = {};
  try {
    if (typeof deps.getUiPrefs === 'function') {
      prefs = deps.getUiPrefs() || {};
    } else {
      const uiPrefsMod = deps.uiPrefs || require('../../server/ui-prefs');
      prefs = typeof uiPrefsMod.load === 'function' ? (uiPrefsMod.load() || {}) : (uiPrefsMod || {});
    }
  } catch {
    prefs = {};
  }

  // Only pass caller-explicit remoteWorkDir. Never forward conn.remoteWorkDir here —
  // that absolute work-root would short-circuit resolveRemoteProjectTarget and swallow
  // local subprojects (e.g. C:\Projects\my-app → wrongly stay /home/dev/work).
  // Blank/whitespace params still fall through (trim + non-/ path) so conn supplies remoteRoot.
  const target = resolveRemoteProjectTarget({
    localProjectDir: params.localProjectDir || '',
    remoteWorkDir: params.remoteWorkDir != null ? params.remoteWorkDir : '',
    conn,
    uiPrefs: prefs,
    roots,
  });
  const remoteWorkDir = String(target.remoteWorkDir || '');
  const projectName = String(
    (params.projectName != null && String(params.projectName).trim())
      ? params.projectName
      : (target.projectName || '')
  );
  const ensureProject = strictSession
    ? false
    : (params.ensureProject == null ? !!remoteWorkDir : !!params.ensureProject);
  const forceNewSession = strictSession ? false : !!params.forceNewSession;

  const remoteCmd = buildRemoteClaudeCommand({
    sanitizedPrompt: prepared.sanitizedPrompt,
    mode,
    modelArg,
    effortArg,
    sessionId: forceNewSession ? '' : (params.sessionId || ''),
    remoteWorkDir,
    projectName,
    ensureProject,
    forceNewSession,
    strictSession,
    sessionTitle: prepared.sessionTitle || '',
  });

  // CRITICAL: use sshExec.execCommand — never vpsWizard.runRemoteScript (4000-char truncate).
  const timeoutMs = clampTimeoutMs(params.timeoutMs);
  let res;
  try {
    res = await sshExec.execCommand(conn, remoteCmd, { timeoutMs });
  } catch (e) {
    const msg = trust.redactSecrets(e && e.message ? e.message : String(e));
    if (isSessionBusyText(msg)) {
      return {
        ok: false,
        error: `原会话正被占用，请稍后重试。${msg}`,
        errorCode: 'session_busy_in_use',
        retryAfterSec: 8,
        reply: '',
        sessionId: String(params.sessionId || '').trim(),
        model: '',
        effortArg,
        durationMs: null,
        usage: null,
        remoteWorkDir,
        projectName,
        projectDirCreated: false,
        cloudcliProjectStatus: 'skipped',
        sessionAction: 'resume_failed',
      };
    }
    if (strictSession) {
      const timedOut = /超时|timeout/i.test(msg);
      return {
        ok: false,
        error: msg,
        errorCode: timedOut ? 'SESSION_RESUME_TIMEOUT' : 'SESSION_RESUME_FAILED',
        reply: '',
        sessionId: String(params.sessionId || '').trim(),
        model: '',
        effortArg,
        durationMs: null,
        usage: null,
        remoteWorkDir,
        projectName,
        projectDirCreated: false,
        cloudcliProjectStatus: 'skipped',
        sessionAction: 'resume_failed',
      };
    }
    return {
      ok: false,
      error: msg,
      errorCode: '',
      reply: '',
      sessionId: '',
      model: '',
      effortArg,
      durationMs: null,
      usage: null,
      remoteWorkDir,
      projectName,
      projectDirCreated: false,
      cloudcliProjectStatus: '',
      sessionAction: '',
    };
  }

  const parsed = parseRemoteClaudeOutput(
    res && res.stdout,
    res && res.stderr,
    res && res.exitCode
  );
  let errorCode = String(parsed.errorCode || '');
  let sessionAction = parsed.sessionAction || '';
  let retryAfterSec = parsed.retryAfterSec != null && Number.isFinite(Number(parsed.retryAfterSec))
    ? Number(parsed.retryAfterSec)
    : null;
  const busyBlob = `${parsed.error || ''}\n${(res && res.stderr) || ''}`;
  if (errorCode === 'session_busy_in_use' || isSessionBusyText(busyBlob)) {
    errorCode = 'session_busy_in_use';
    sessionAction = 'resume_failed';
    if (!retryAfterSec || retryAfterSec <= 0) retryAfterSec = 8;
  } else if (strictSession && res && Number(res.exitCode) === 124 && !parsed.errorCode) {
    errorCode = 'SESSION_RESUME_TIMEOUT';
    sessionAction = parsed.sessionAction || 'resume_failed';
  }
  return {
    ...parsed,
    exitCode: res && res.exitCode != null ? res.exitCode : null,
    mode,
    virtualPath: prepared.virtualPath,
    modelArg,
    effortArg,
    truncatedByWizard: false,
    remoteWorkDir: parsed.remoteWorkDir || remoteWorkDir,
    projectName: parsed.projectName || projectName,
    projectDirCreated: !!parsed.projectDirCreated,
    cloudcliProjectStatus: parsed.cloudcliProjectStatus || '',
    sessionAction,
    errorCode,
    retryAfterSec,
    sessionTitle: prepared.sessionTitle || '',
  };
}

/**
 * Sanitize AIDeck CLAUDE.md hub block: length/sensitive-path checks + privacy shield,
 * then wrap with exact COLLAB_ANCHOR_START/END.
 * @throws {Error} with code collab_md_invalid on rejection
 */
function sanitizeCollabClaudeMdBlock(rawContent, roots) {
  const privacy = require('../../mcp-server/privacy-shield');
  let body = String(rawContent == null ? '' : rawContent);
  if (!body.trim()) {
    const err = new Error('CLAUDE.md 协同块内容不能为空');
    err.code = 'collab_md_invalid';
    throw err;
  }
  // Strip accidental duplicate outer anchors from callers
  const startRe = new RegExp(`^\\s*${escapeRegExpLiteral(COLLAB_ANCHOR_START)}\\s*`, 'i');
  const endRe = new RegExp(`\\s*${escapeRegExpLiteral(COLLAB_ANCHOR_END)}\\s*$`, 'i');
  while (startRe.test(body)) body = body.replace(startRe, '');
  while (endRe.test(body)) body = body.replace(endRe, '');
  body = body.trim();
  if (!body) {
    const err = new Error('CLAUDE.md 协同块内容不能为空');
    err.code = 'collab_md_invalid';
    throw err;
  }
  if (body.length > MAX_CLAUDE_MD_BLOCK_CHARS) {
    const err = new Error(`CLAUDE.md 协同块超过 ${MAX_CLAUDE_MD_BLOCK_CHARS} 字符上限`);
    err.code = 'collab_md_invalid';
    throw err;
  }
  if (hasSensitivePathFragment(body)) {
    const err = new Error(SENSITIVE_DIR_REASON);
    err.code = 'collab_md_invalid';
    throw err;
  }
  const cleaned = privacy.sanitizeForRemoteClaude(body, roots || [], { mode: 'code' });
  const sanitized = String(cleaned == null ? '' : cleaned).trim();
  if (!sanitized) {
    const err = new Error('CLAUDE.md 协同块脱敏后为空');
    err.code = 'collab_md_invalid';
    throw err;
  }
  if (sanitized.length > MAX_CLAUDE_MD_BLOCK_CHARS) {
    const err = new Error(`CLAUDE.md 协同块超过 ${MAX_CLAUDE_MD_BLOCK_CHARS} 字符上限`);
    err.code = 'collab_md_invalid';
    throw err;
  }
  return `${COLLAB_ANCHOR_START}\n${sanitized}\n${COLLAB_ANCHOR_END}`;
}

function escapeRegExpLiteral(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build remote `python3 -c` base64 script that only mutates ~/.claude/CLAUDE.md
 * AI-COLLAB-HUB anchors (never touches TAKT-LOCAL-MCP-GUIDE).
 */
function buildRemoteSyncClaudeMdScript({ action, block }) {
  const act = String(action || '').toLowerCase() === 'strip' ? 'strip' : 'upsert';
  const payload = {
    action: act,
    block: String(block || ''),
    start: COLLAB_ANCHOR_START,
    end: COLLAB_ANCHOR_END,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const py = `
import base64, json, os, re, sys
for _s_name in ('stdout', 'stderr'):
    _s = getattr(sys, _s_name, None)
    if not _s:
        continue
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        try:
            import io
            if getattr(_s, 'buffer', None) is not None:
                setattr(sys, _s_name, io.TextIOWrapper(_s.buffer, encoding='utf-8', errors='replace', line_buffering=True))
        except Exception:
            pass
payload = json.loads(base64.b64decode('${payloadB64}').decode('utf-8'))
action = (payload.get('action') or 'upsert').strip().lower()
block = payload.get('block') or ''
ms = payload.get('start') or '<!-- AI-COLLAB-HUB:START -->'
me = payload.get('end') or '<!-- AI-COLLAB-HUB:END -->'
md_path = os.path.join(os.path.expanduser('~'), '.claude', 'CLAUDE.md')
exists = os.path.exists(md_path)
old_md = open(md_path, 'r', encoding='utf-8', errors='ignore').read() if exists else ''
pat = re.compile(re.escape(ms) + r'[\\s\\S]*?' + re.escape(me) + r'\\n?', re.MULTILINE)
had_anchor = bool(pat.search(old_md))
changed = False
new_md = old_md

if action == 'strip':
    if not exists:
        out = {'ok': True, 'action': 'strip', 'changed': False, 'hadAnchor': False}
        print('COLLAB_CLAUDE_MD_SYNC_JSON:' + json.dumps(out, ensure_ascii=False))
        sys.exit(0)
    if had_anchor:
        new_md = pat.sub('', old_md, count=1)
        new_md = re.sub(r'\\n{3,}', '\\n\\n', new_md).strip() + ('\\n' if new_md.strip() else '')
        changed = new_md != old_md
    if changed:
        with open(md_path, 'w', encoding='utf-8', newline='\\n') as f:
            f.write(new_md)
    out = {'ok': True, 'action': 'strip', 'changed': changed, 'hadAnchor': had_anchor}
    print('COLLAB_CLAUDE_MD_SYNC_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

# upsert
if not block.strip():
    out = {'ok': False, 'action': 'upsert', 'changed': False, 'hadAnchor': had_anchor, 'error': 'empty block'}
    print('COLLAB_CLAUDE_MD_SYNC_JSON:' + json.dumps(out, ensure_ascii=False))
    sys.exit(0)

block_text = block if block.endswith('\\n') else (block + '\\n')
if had_anchor:
    new_md = pat.sub(lambda _m: block_text, old_md, count=1)
else:
    if old_md.strip():
        new_md = old_md.rstrip() + '\\n\\n' + block_text
    else:
        new_md = block_text
changed = new_md != old_md
if changed:
    claude_dir = os.path.dirname(md_path)
    os.makedirs(claude_dir, exist_ok=True)
    with open(md_path, 'w', encoding='utf-8', newline='\\n') as f:
        f.write(new_md)
out = {'ok': True, 'action': 'upsert', 'changed': changed, 'hadAnchor': had_anchor}
print('COLLAB_CLAUDE_MD_SYNC_JSON:' + json.dumps(out, ensure_ascii=False))
`.trim();
  const scriptB64 = Buffer.from(py, 'utf8').toString('base64');
  return `python3 -c "import base64;exec(base64.b64decode('${scriptB64}'))"`;
}

function clampSyncTimeoutMs(v) {
  const n = Number(v);
  const base = Number.isFinite(n) && n > 0 ? n : 15000;
  return Math.min(25000, Math.max(3000, Math.floor(base)));
}

function parseCollabClaudeMdSyncOutput(stdout, stderr) {
  const trust = require('../../server/ssh-trust');
  const text = String(stdout || '');
  const marker = 'COLLAB_CLAUDE_MD_SYNC_JSON:';
  let jsonPart = '';
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf(marker);
    if (idx >= 0) jsonPart = line.slice(idx + marker.length).trim();
  }
  if (!jsonPart) {
    return {
      ok: false,
      error: trust.redactSecrets(String(stderr || stdout || '远端 CLAUDE.md 同步无结构化输出').slice(0, 2000)),
    };
  }
  try {
    const j = JSON.parse(jsonPart);
    if (j.ok === false) {
      return {
        ok: false,
        error: trust.redactSecrets(String(j.error || '远端 CLAUDE.md 同步失败')),
        action: j.action,
        changed: !!j.changed,
        hadAnchor: !!j.hadAnchor,
      };
    }
    return {
      ok: true,
      action: String(j.action || ''),
      changed: !!j.changed,
      hadAnchor: !!j.hadAnchor,
    };
  } catch {
    return { ok: false, error: '解析远端 CLAUDE.md 同步输出失败' };
  }
}

async function syncCollabClaudeMd(params = {}, deps = {}) {
  const trust = require('../../server/ssh-trust');
  const vpsWizard = deps.vpsWizard || require('../../server/vps-wizard');
  const sshCreds = deps.sshCreds || require('../../server/ssh-credentials');
  const sshExec = deps.sshExec || require('../../server/ssh-exec');

  const actionRaw = String(params.action || '').trim().toLowerCase();
  if (actionRaw !== 'upsert' && actionRaw !== 'strip') {
    return {
      ok: false,
      statusCode: 400,
      error: 'action 仅允许 upsert 或 strip',
    };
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
      statusCode: 503,
      error: 'VPS SSH 尚未就绪：请先在云桥台完成连接与主机指纹确认',
    };
  }
  try {
    if (!sshCreds.hasUsableSecret(conn)) {
      return {
        ok: false,
        statusCode: 503,
        error: '会话中没有可用 SSH 凭据，请回云桥台向导重新输入',
      };
    }
  } catch (e) {
    return {
      ok: false,
      statusCode: 503,
      error: trust.redactSecrets(e && e.message ? e.message : '无法校验 SSH 凭据'),
    };
  }

  let block = '';
  if (actionRaw === 'upsert') {
    const roots = loadAuthorizedRoots(deps);
    try {
      block = sanitizeCollabClaudeMdBlock(params.content != null ? params.content : params.block, roots);
    } catch (e) {
      return {
        ok: false,
        statusCode: 400,
        error: trust.redactSecrets(e && e.message ? e.message : String(e)),
      };
    }
  }

  const remoteCmd = buildRemoteSyncClaudeMdScript({ action: actionRaw, block });
  const timeoutMs = clampSyncTimeoutMs(params.timeoutMs);

  let res;
  try {
    if (typeof deps.runRemoteSync === 'function') {
      res = await deps.runRemoteSync(remoteCmd, { timeoutMs, action: actionRaw, block, conn });
    } else {
      res = await sshExec.execCommand(conn, remoteCmd, { timeoutMs });
    }
  } catch (e) {
    return {
      ok: false,
      statusCode: 502,
      error: trust.redactSecrets(e && e.message ? e.message : String(e)),
    };
  }

  const parsed = parseCollabClaudeMdSyncOutput(res && res.stdout, res && res.stderr);
  if (!parsed.ok) {
    return {
      ok: false,
      statusCode: 502,
      error: parsed.error,
      action: actionRaw,
      changed: !!parsed.changed,
      hadAnchor: !!parsed.hadAnchor,
      mdPath: '~/.claude/CLAUDE.md',
    };
  }
  return {
    ok: true,
    action: parsed.action || actionRaw,
    changed: !!parsed.changed,
    hadAnchor: !!parsed.hadAnchor,
    mdPath: '~/.claude/CLAUDE.md',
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
    const MAX_BODY_BYTES = 4 * 1024 * 1024;
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    request.on('data', (c) => {
      if (done) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        try { request.destroy(); } catch { /* ignore */ }
        finish({});
        return;
      }
      chunks.push(buf);
    });
    request.on('end', () => {
      if (done) return;
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        finish({});
      }
    });
    request.on('error', () => finish({}));
  }));

  let u;
  try {
    u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    send(res, 400, { ok: false, error: 'bad url' });
    return true;
  }

  if (!(
    u.pathname === '/api/collab/status'
    || u.pathname === '/api/collab/claude-exec'
    || u.pathname === '/api/collab/sync-claude-md'
  )) {
    return false;
  }

  const expected = deps.expectedToken != null
    ? deps.expectedToken
    : (deps.cfg ? deps.cfg.getMcpToken() : require('../../config').getMcpToken());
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
      send(res, out.statusCode || 200, out);
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/collab/sync-claude-md') {
      const body = await readBody(req);
      const out = await syncCollabClaudeMd(body || {}, deps);
      send(res, out.statusCode || 200, out);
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
  resolveRemoteProjectTarget,
  canonicalizeLocalProjectInput,
  auditChatProjectDirs,
  cleanupEmptyChatProjects,
  isSessionBusyText,
  cleanRemoteAbsPath,
  cleanRemoteProjectSegment,
  buildAllowedToolsForMode,
  prepareSanitizedPrompt,
  buildRemotePythonSource,
  buildRemoteClaudeCommand,
  parseRemoteClaudeOutput,
  getCollabStatus,
  executeCollabClaude,
  sanitizeCollabClaudeMdBlock,
  buildRemoteSyncClaudeMdScript,
  syncCollabClaudeMd,
  handleCollabHttp,
  isLoopbackAddress,
  clampTimeoutMs,
  COLLAB_ANCHOR_START,
  COLLAB_ANCHOR_END,
  MAX_CLAUDE_MD_BLOCK_CHARS,
  DISCUSS_ALLOWED,
  EXECUTE_ALLOWED,
  VPS_WRITE_DISALLOWED,
  RECOMMENDED_MODELS,
  UNAUTH_DIR_REASON,
  SENSITIVE_DIR_REASON,
};
