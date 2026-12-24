'use strict';

/**
 * Virtual/host path resolution, media URL rewriting, sensitive segment checks,
 * uplink attachment staging (including PNG/JPEG metadata stripping), MCP wrapper
 * sanitization, and remote workspace duplicate-replay normalization for
 * server/acp-stdio-proxy.js.
 *
 * Never write diagnostic logs to stdout (JSON-RPC only).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const acpBridge = require('../acp-bridge');
const privacy = require('../../mcp-server/privacy-shield');
const { parseProxyArgs } = require('./rpc-helpers');

const PENDING_MAX = 1024;
// Note: do NOT list bare 'appdata' — Windows %TEMP% lives under AppData\Local\Temp
// and authorized roots may sit there during isolated tests. Tree bans still apply
// via acp-bridge.isSensitiveMountPath (with AppData exception under auth roots).
const SENSITIVE_SEGMENTS = new Set([
  '.ssh', '.gemini', '.claude', 'aion-remote', '.gnupg', '.aws', 'windows',
  'program files', 'program files (x86)', 'programdata',
]);

const DEFAULT_MEDIA_BASE_URL = 'http://127.0.0.1:3080';

const IMAGE_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.jfif', '.webp', '.gif', '.bmp', '.svg', '.ico', '.tif', '.tiff', '.avif',
]);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v', '.ogv', '.wmv', '.flv', '.3gp']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.opus', '.flac', '.m4a', '.aac', '.wma', '.amr', '.aiff', '.aif']);
const DOC_EXTS = new Set([
  '.md', '.markdown', '.mdown', '.mkd', '.html', '.htm', '.pdf', '.docx', '.pptx', '.xlsx', '.csv',
]);

function classifyMediaKind(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (DOC_EXTS.has(ext)) return 'doc';
  return 'other';
}

function normalizeMediaBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

/**
 * opts.mediaBaseUrl > CLI --media-base-url > env CLAUDEBRIDGE_MEDIA_BASE_URL > default
 */
function resolveMediaBaseUrl(opts = {}) {
  const fromOpts = normalizeMediaBaseUrl(opts && opts.mediaBaseUrl);
  if (fromOpts) return fromOpts;
  const argv = Array.isArray(opts.argv) ? opts.argv : [];
  if (argv.length) {
    const fromCli = normalizeMediaBaseUrl(parseProxyArgs(argv).mediaBaseUrl);
    if (fromCli) return fromCli;
  }
  const fromEnv = normalizeMediaBaseUrl(process.env.CLAUDEBRIDGE_MEDIA_BASE_URL);
  if (fromEnv) return fromEnv;
  return DEFAULT_MEDIA_BASE_URL;
}

function buildMediaPlayerUrl(absPath, base) {
  let s = String(absPath == null ? '' : absPath).replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  const root = normalizeMediaBaseUrl(base) || DEFAULT_MEDIA_BASE_URL;
  return `${root}/media-player?path=${encodeURIComponent(s)}`;
}

function mediaDisplayName(alt, absPath) {
  const fromAlt = String(alt == null ? '' : alt).trim();
  if (fromAlt) return fromAlt;
  const base = path.basename(String(absPath || '').replace(/\\/g, '/'));
  return base || '文件';
}

function formatPathForAionUi(p) {
  let s = String(p == null ? '' : p).replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  if (/^\/[A-Za-z]:$/.test(s)) s = s.slice(1);
  return encodeURI(s)
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D');
}

function safeDecodeURIComponent(s) {
  try {
    return decodeURIComponent(String(s));
  } catch {
    return String(s);
  }
}

function stripFileScheme(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '');
    // file:///C:/... → /C:/... or C:/...
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
  }
  return s;
}

function isSkippableScheme(raw) {
  const s = String(raw || '').trim();
  return /^(https?:|data:|mailto:|#)/i.test(s);
}

function hasNtfsAds(relOrAbs) {
  const s = String(relOrAbs || '');
  // Allow drive letter colon only at start: C: or C:/
  if (/^[A-Za-z]:([\\/]|$)/.test(s)) {
    return s.slice(2).includes(':');
  }
  return s.includes(':');
}

function hasDotDot(relOrAbs) {
  return String(relOrAbs || '').split(/[\\/]+/).some((seg) => seg === '..');
}

function hasNullByte(s) {
  return String(s || '').includes('\0');
}

function hasSensitiveSegment(relOrAbs) {
  const segs = String(relOrAbs || '').split(/[\\/]+/).filter(Boolean);
  for (const seg of segs) {
    const low = seg.toLowerCase();
    if (SENSITIVE_SEGMENTS.has(low)) return true;
    if (low === '.ssh' || low === '.gemini' || low === '.claude') return true;
  }
  return false;
}

function pathKey(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

function isUnderRoot(candidate, root) {
  if (!candidate || !root) return false;
  const c = pathKey(path.resolve(candidate));
  const r = pathKey(path.resolve(root));
  if (c === r) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return c.startsWith(r.endsWith(sep) ? r : r + sep);
}

function readJsonFile(file, fsApi) {
  try {
    if (!fsApi.existsSync(file)) return null;
    const text = String(fsApi.readFileSync(file, 'utf8') || '');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function loadMountEntries(mountsPath, fsApi) {
  const raw = readJsonFile(mountsPath, fsApi);
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.mounts) ? raw.mounts : []);
  const out = [];
  for (const item of list) {
    const norm = acpBridge.normalizeMountEntry(item);
    if (norm) out.push(norm);
  }
  // longest virtual first
  out.sort((a, b) => b.virtual.length - a.virtual.length);
  return out;
}

function loadPrefsAuthRoots(prefsPath, fsApi) {
  const roots = [];
  const prefs = readJsonFile(prefsPath, fsApi);
  if (!prefs || typeof prefs !== 'object') return roots;
  const push = (p) => {
    const t = String(p || '').trim();
    if (!t) return;
    try {
      if (hasNullByte(t) || hasDotDot(t) || hasNtfsAds(t) || hasSensitiveSegment(t)) return;
      const abs = path.resolve(t);
      const sens = acpBridge.isSensitiveMountPath(abs);
      // Allow AppData\Local\Temp isolation roots; still reject Windows/ssh/etc.
      if (sens.blocked && sens.reason !== 'AppData') return;
      roots.push(abs);
    } catch { /* ignore */ }
  };
  if (prefs.workDir) push(prefs.workDir);
  if (Array.isArray(prefs.extraDirs)) {
    for (const ed of prefs.extraDirs) {
      if (typeof ed === 'string') push(ed);
      else if (ed && typeof ed === 'object') push(ed.path || ed.dir || ed.hostPath);
    }
  }
  if (Array.isArray(prefs.projectRoots)) {
    for (const pr of prefs.projectRoots) {
      if (typeof pr === 'string') push(pr);
      else if (pr && typeof pr === 'object') push(pr.path || pr.dir || pr.hostPath);
    }
  }
  return roots;
}

/**
 * Create path resolver with hot-reload mounts by mtimeMs.
 */
function createPathResolver(opts = {}) {
  const fsApi = {
    existsSync: opts.existsSync || fs.existsSync.bind(fs),
    readFileSync: opts.readFileSync || fs.readFileSync.bind(fs),
    realpathSync: opts.realpathSync || ((p) => {
      try { return fs.realpathSync(p); } catch { return path.resolve(p); }
    }),
    statSync: opts.statSync || fs.statSync.bind(fs),
  };
  const mountsPath = opts.mountsPath || acpBridge.mountsFilePath();
  const prefsPath = opts.prefsPath || '';
  let mountsCache = { mtimeMs: -1, entries: [] };
  let prefsCache = { mtimeMs: -1, size: -1, roots: [] };
  let lastCwd = opts.cwd || process.cwd();

  function refreshMounts() {
    let mtimeMs = 0;
    try {
      if (fsApi.existsSync(mountsPath)) mtimeMs = Number(fsApi.statSync(mountsPath).mtimeMs) || 0;
    } catch { mtimeMs = 0; }
    if (mtimeMs !== mountsCache.mtimeMs) {
      mountsCache = { mtimeMs, entries: loadMountEntries(mountsPath, fsApi) };
    }
    return mountsCache.entries;
  }

  function refreshPrefsAuthRoots() {
    if (!prefsPath) return [];
    let mtimeMs = 0;
    let size = 0;
    try {
      if (fsApi.existsSync(prefsPath)) {
        const st = fsApi.statSync(prefsPath);
        mtimeMs = Number(st.mtimeMs) || 0;
        size = Number(st.size) || 0;
      }
    } catch {
      mtimeMs = 0;
      size = 0;
    }
    if (mtimeMs !== prefsCache.mtimeMs || size !== prefsCache.size) {
      prefsCache = {
        mtimeMs,
        size,
        roots: mtimeMs || size ? loadPrefsAuthRoots(prefsPath, fsApi) : [],
      };
    }
    return prefsCache.roots;
  }

  function canon(p) {
    try {
      return fsApi.realpathSync(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  }

  function authRoots(cwd) {
    const roots = [];
    const push = (p) => {
      if (!p) return;
      roots.push(canon(p));
    };
    if (cwd) push(cwd);
    for (const m of refreshMounts()) {
      if (m.host) push(m.host);
    }
    for (const r of refreshPrefsAuthRoots()) push(r);
    return roots;
  }

  function acceptResolved(absPath, cwd) {
    if (!absPath) return null;
    if (hasNullByte(absPath) || hasDotDot(absPath) || hasNtfsAds(absPath) || hasSensitiveSegment(absPath)) {
      return null;
    }
    const real = canon(absPath);
    if (hasSensitiveSegment(real) || hasNtfsAds(real) || hasDotDot(real) || hasNullByte(real)) return null;

    const roots = authRoots(cwd);
    let underAuth = false;
    for (const root of roots) {
      if (isUnderRoot(real, root) || isUnderRoot(path.resolve(absPath), root)) {
        underAuth = true;
        break;
      }
    }
    // Also compare against non-realpath cwd/abs for Windows short-name drift.
    if (!underAuth && cwd) {
      const cwdRes = path.resolve(cwd);
      if (isUnderRoot(path.resolve(absPath), cwdRes) || isUnderRoot(real, cwdRes)) underAuth = true;
    }
    if (!underAuth) return null;

    // Hard filter system / secret dirs. Auth-root hits may live under %TEMP%
    // (AppData\Local\Temp) during isolated tests — allow those when already
    // constrained to an explicit mount/cwd/prefs root.
    const sens = acpBridge.isSensitiveMountPath(real);
    if (sens.blocked && sens.reason !== 'AppData') return null;
    return real;
  }

  function fileExists(p) {
    try { return fsApi.existsSync(p); } catch { return false; }
  }

  function resolveExtra(virtualPath, cwd) {
    const mounts = refreshMounts();
    const vp = virtualPath.replace(/\\/g, '/');
    for (const m of mounts) {
      const virt = m.virtual.replace(/\/+$/, '');
      if (vp === virt || vp.startsWith(virt + '/')) {
        const rest = vp.slice(virt.length).replace(/^\/+/, '');
        const abs = rest ? path.join(m.host, rest) : m.host;
        if (fileExists(abs)) {
          const ok = acceptResolved(abs, cwd);
          if (ok) return ok;
        }
      }
    }
    // Parent-dir mounts (e.g. E:\assets → /extra/assets):
    // /extra/models/<rest> → try <host>/模型/<rest>
    const mModels = vp.match(/^\/extra\/models\/(.*)$/);
    if (mModels) {
      const rest = mModels[1] || '';
      for (const m of mounts) {
        if (!m.host) continue;
        const abs = rest ? path.join(m.host, '模型', rest) : path.join(m.host, '模型');
        if (fileExists(abs)) {
          const ok = acceptResolved(abs, cwd);
          if (ok) return ok;
        }
      }
    }
    // /extra/dir/<basename>/...
    const mDir = vp.match(/^\/extra\/dir\/([^/]+)(?:\/(.*))?$/);
    if (mDir) {
      const base = mDir[1];
      const rest = mDir[2] || '';
      for (const m of mounts) {
        const hostBase = path.basename(m.host);
        const same = process.platform === 'win32'
          ? hostBase.toLowerCase() === base.toLowerCase()
          : hostBase === base;
        if (!same) continue;
        const abs = rest ? path.join(m.host, rest) : m.host;
        if (fileExists(abs)) {
          const ok = acceptResolved(abs, cwd);
          if (ok) return ok;
        }
      }
      // Basename miss: try each mount.host/<subdir>/<rest> (parent-dir mount)
      for (const m of mounts) {
        if (!m.host) continue;
        const abs = rest ? path.join(m.host, base, rest) : path.join(m.host, base);
        if (fileExists(abs)) {
          const ok = acceptResolved(abs, cwd);
          if (ok) return ok;
        }
      }
    }
    return null;
  }

  function resolveWorkspace(restRaw, cwd, { allowMissingFallback } = {}) {
    const cwdAbs = path.resolve(cwd || lastCwd || process.cwd());
    const rest = String(restRaw || '').replace(/^\/+/, '').replace(/\\/g, '/');
    const candidates = [];
    // candidate 1
    candidates.push(path.join(cwdAbs, rest));
    // candidate 2 — strip duplicate basename(cwd)
    const first = rest.split('/')[0] || '';
    const base = path.basename(cwdAbs);
    const sameBase = process.platform === 'win32'
      ? first.toLowerCase() === base.toLowerCase()
      : first === base;
    if (sameBase && rest.includes('/')) {
      const without = rest.split('/').slice(1).join('/');
      candidates.push(path.join(cwdAbs, without));
    }
    // candidate 3 — auth roots
    for (const root of authRoots(cwdAbs)) {
      candidates.push(path.join(root, rest));
      if (sameBase && rest.includes('/')) {
        candidates.push(path.join(root, rest.split('/').slice(1).join('/')));
      }
    }
    for (const c of candidates) {
      if (fileExists(c)) {
        const ok = acceptResolved(c, cwdAbs);
        if (ok) return ok;
      }
    }
    if (allowMissingFallback) {
      // Prefer first existing-shaped candidate under cwd; never invent dup/dup segments.
      const preferred = sameBase && rest.includes('/')
        ? path.join(cwdAbs, rest.split('/').slice(1).join('/'))
        : candidates[0];
      return acceptResolved(preferred, cwdAbs) || acceptResolved(candidates[0], cwdAbs) || preferred;
    }
    return null;
  }

  function resolveRelative(rel, cwd) {
    const cwdAbs = path.resolve(cwd || lastCwd || process.cwd());
    const cleaned = String(rel || '').replace(/\\/g, '/');
    const direct = path.join(cwdAbs, cleaned);
    if (fileExists(direct)) {
      const ok = acceptResolved(direct, cwdAbs);
      if (ok) return ok;
    }
    const first = cleaned.split('/')[0] || '';
    const base = path.basename(cwdAbs);
    const sameBase = process.platform === 'win32'
      ? first.toLowerCase() === base.toLowerCase()
      : first === base;
    if (sameBase && cleaned.includes('/')) {
      const without = cleaned.split('/').slice(1).join('/');
      const stripped = path.join(cwdAbs, without);
      if (fileExists(stripped)) {
        const ok = acceptResolved(stripped, cwdAbs);
        if (ok) return ok;
      }
    }
    return null;
  }

  /**
   * @param {string} rawUrl
   * @param {{ cwd?: string, kind?: 'image'|'link'|'img' }} ctx
   */
  function resolve(rawUrl, ctx = {}) {
    const cwd = ctx.cwd || lastCwd || process.cwd();
    lastCwd = cwd;
    if (rawUrl == null) return null;
    let raw = stripFileScheme(safeDecodeURIComponent(String(rawUrl)));
    if (!raw || isSkippableScheme(raw)) return null;
    if (hasNullByte(raw) || hasDotDot(raw) || hasNtfsAds(raw) || hasSensitiveSegment(raw)) {
      return null;
    }

    // Already a Windows path — acceptResolved enforces auth roots (incl. Temp under AppData).
    if (/^[A-Za-z]:[\\/]/.test(raw)) {
      if (!fileExists(raw)) return null;
      return acceptResolved(raw, cwd);
    }
    // Leading-/C:/ style
    if (/^\/[A-Za-z]:[\\/]/.test(raw)) {
      const win = raw.slice(1);
      if (!fileExists(win)) return null;
      return acceptResolved(win, cwd);
    }

    const virtNorm = String(raw).replace(/\\/g, '/');
    // Virtual / relative paths must not smuggle AppData segments
    if (/(^|\/)AppData(\/|$)/i.test(virtNorm)) return null;

    const norm = virtNorm;
    if (norm.startsWith('/extra/')) {
      return resolveExtra(norm, cwd);
    }
    if (norm.startsWith('/workspace/') || norm === '/workspace') {
      const rest = norm === '/workspace' ? '' : norm.slice('/workspace/'.length);
      return resolveWorkspace(rest, cwd, {
        allowMissingFallback: ctx.kind === 'image' || ctx.kind === 'img',
      });
    }
    // relative — images/img and links (work/demo.mp4, app/work/.../file.html, work/HANDOFF.md)
    // only when the file actually exists and passes acceptResolved.
    if (ctx.kind === 'image' || ctx.kind === 'img' || ctx.kind === 'link') {
      if (!norm.startsWith('/') && !/^[A-Za-z]:/.test(norm)) {
        return resolveRelative(norm, cwd);
      }
    }
    return null;
  }

  return {
    resolve,
    setCwd(cwd) { if (cwd) lastCwd = String(cwd); },
    getCwd() { return lastCwd; },
    refreshMounts,
    authRoots: () => authRoots(lastCwd),
  };
}

const MAX_STAGE_BYTES = 100 * 1024 * 1024;
const SECRET_BASENAME_RE = /^(\.env(\..+)?|id_(rsa|ed25519|ecdsa|dsa)(\.pub)?|\.credentials\.json|credentials\.json|auth\.enc)$/i;
const SECRET_EXT_RE = /\.(pem|key|p12|pfx|kdbx)$/i;

function resolveAionTempRoots(extraRoots = []) {
  const candidates = [];
  const pushRoot = (r) => {
    const s = String(r || '').trim();
    if (!s) return;
    candidates.push(s);
  };
  try {
    pushRoot(path.join(os.tmpdir(), 'aionui'));
  } catch { /* ignore */ }
  if (process.env.LOCALAPPDATA) {
    pushRoot(path.join(String(process.env.LOCALAPPDATA), 'Temp', 'aionui'));
  }
  if (Array.isArray(extraRoots)) {
    for (const r of extraRoots) pushRoot(r);
  }
  const seen = new Set();
  const out = [];
  for (const cand of candidates) {
    let resolved;
    try { resolved = path.resolve(cand); } catch { continue; }
    const k1 = pathKey(resolved);
    if (!seen.has(k1)) {
      seen.add(k1);
      out.push(resolved);
    }
    try {
      if (fs.existsSync(resolved)) {
        const nat = typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(resolved)
          : fs.realpathSync(resolved);
        const k2 = pathKey(nat);
        if (!seen.has(k2)) {
          seen.add(k2);
          out.push(nat);
        }
      }
    } catch { /* ignore */ }
  }
  return out;
}

function defaultStageFsApi(overrides = {}) {
  const realNative = (p) => {
    try {
      return typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(p)
        : fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return {
    existsSync: overrides.existsSync || fs.existsSync.bind(fs),
    statSync: overrides.statSync || fs.statSync.bind(fs),
    realpathSync: overrides.realpathSync || realNative,
    mkdirSync: overrides.mkdirSync || fs.mkdirSync.bind(fs),
    copyFileSync: overrides.copyFileSync || fs.copyFileSync.bind(fs),
    writeFileSync: overrides.writeFileSync || fs.writeFileSync.bind(fs),
    utimesSync: overrides.utimesSync || fs.utimesSync.bind(fs),
    readFileSync: overrides.readFileSync || fs.readFileSync.bind(fs),
    readdirSync: overrides.readdirSync || fs.readdirSync.bind(fs),
  };
}

function isSafeToStage(rawPath, { inAionFilesBlock, tempRoots, authRootsList, cwd, fsApi }) {
  const s = stripFileScheme(safeDecodeURIComponent(String(rawPath || '').trim()));
  if (!s) return { action: 'skip' };
  if (!(/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/'))) return { action: 'skip' };
  if (hasNullByte(s) || hasDotDot(s) || hasNtfsAds(s) || hasSensitiveSegment(s)) {
    return { action: 'skip' };
  }
  let stat;
  try {
    if (!fsApi.existsSync(s)) return { action: 'skip' };
    stat = fsApi.statSync(s);
  } catch {
    return { action: 'skip' };
  }
  if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) return { action: 'skip' };
  if (!Number.isFinite(stat.size) || stat.size > MAX_STAGE_BYTES) return { action: 'skip' };

  let real;
  try {
    real = fsApi.realpathSync(path.resolve(s));
  } catch {
    real = path.resolve(s);
  }
  if (hasNullByte(real) || hasDotDot(real) || hasNtfsAds(real) || hasSensitiveSegment(real)) {
    return { action: 'skip' };
  }
  const base = path.basename(real);
  if (SECRET_BASENAME_RE.test(base) || SECRET_EXT_RE.test(base)) {
    return { action: 'skip' };
  }

  // Already inside session cwd or any mounted/authorized root -> keep untouched.
  const allAuth = [];
  if (cwd) allAuth.push(cwd);
  if (Array.isArray(authRootsList)) allAuth.push(...authRootsList);
  for (const r of allAuth) {
    if (!r) continue;
    let rReal = r;
    try { rReal = fsApi.realpathSync(path.resolve(r)); } catch { rReal = path.resolve(r); }
    if (isUnderRoot(real, rReal) || isUnderRoot(real, r) || isUnderRoot(s, r)) {
      return { action: 'keep', real };
    }
  }

  // Under AionUi's temp upload directory (%TEMP%\aionui\...)?
  for (const tr of tempRoots || []) {
    if (isUnderRoot(real, tr) || isUnderRoot(s, tr)) {
      return { action: 'stage', real, stat };
    }
  }

  // Explicitly attached inside [[AION_FILES]] / resource_link and non-sensitive path
  if (inAionFilesBlock) {
    const sens = acpBridge.isSensitiveMountPath(real);
    if (!sens.blocked) {
      return { action: 'stage', real, stat };
    }
  }
  return { action: 'skip' };
}

function filesAreIdenticalSmall(aPath, bPath, size, fsApi) {
  if (size > 2 * 1024 * 1024) return false;
  try {
    const bufA = fsApi.readFileSync(aPath);
    const bufB = fsApi.readFileSync(bPath);
    return Buffer.compare(bufA, bufB) === 0;
  } catch {
    return false;
  }
}

function stageFileIntoCwd(srcReal, srcStat, cwd, fsApi) {
  const targetDir = path.join(cwd, 'attachments');
  fsApi.mkdirSync(targetDir, { recursive: true });
  const rawBase = path.basename(srcReal).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'attachment';
  const ext = path.extname(rawBase);
  const stem = ext ? rawBase.slice(0, rawBase.length - ext.length) : rawBase;
  let dest = path.join(targetDir, rawBase);

  const canReuse = (candidate) => {
    try {
      if (!fsApi.existsSync(candidate)) return false;
      const st = fsApi.statSync(candidate);
      if (!st || !st.isFile() || st.size !== srcStat.size) return false;
      if (Math.abs((st.mtimeMs || 0) - (srcStat.mtimeMs || 0)) <= 2000) return true;
      return filesAreIdenticalSmall(srcReal, candidate, srcStat.size, fsApi);
    } catch {
      return false;
    }
  };

  if (canReuse(dest)) return dest;
  if (fsApi.existsSync(dest)) {
    const hash = crypto.createHash('sha256').update(srcReal).digest('hex').slice(0, 8);
    dest = path.join(targetDir, `${stem}-${hash}${ext}`);
    if (canReuse(dest)) return dest;
  }

  let wroteStripped = false;
  if (/\.(?:png|jpe?g)$/i.test(dest)) {
    try {
      const rawBuf = fsApi.readFileSync(srcReal);
      const strippedBuf = privacy.stripImageMetadata(rawBuf);
      if (Buffer.isBuffer(strippedBuf) && strippedBuf.length > 0 && strippedBuf.length !== rawBuf.length) {
        fsApi.writeFileSync(dest, strippedBuf);
        wroteStripped = true;
      }
    } catch { /* fall back to copyFileSync */ }
  }
  if (!wroteStripped) {
    fsApi.copyFileSync(srcReal, dest);
    try {
      if (srcStat.atime && srcStat.mtime) {
        fsApi.utimesSync(dest, srcStat.atime, srcStat.mtime);
      }
    } catch { /* ignore */ }
  }
  return dest;
}

function collectVirtualMappings(opts = {}) {
  const cwd = opts.cwd ? path.resolve(opts.cwd) : '';
  const raw = [];
  const push = (host, virtual) => {
    const h = String(host || '').trim().replace(/[\\/]+$/, '');
    const v = String(virtual || '').trim().replace(/\/+$/, '');
    if (!h || !v) return;
    if (cwd && (isUnderRoot(h, cwd) || pathKey(h) === pathKey(cwd))) return;
    raw.push({ host: h, virtual: v });
  };
  if (Array.isArray(opts.virtualRoots)) {
    for (const m of opts.virtualRoots) {
      if (m) push(m.host, m.virtual);
    }
  }
  if (!opts.skipAionUiWorkspaces && process.env.CLAUDEBRIDGE_SKIP_AIONUI_DISCOVERY !== '1' && typeof acpBridge.discoverAionUiWorkspaces === 'function') {
    try {
      for (const ws of acpBridge.discoverAionUiWorkspaces({ dbPath: opts.aionuiDbPath })) {
        const base = path.basename(ws.path).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '_') || 'project';
        push(ws.path, `/extra/${base}`);
      }
    } catch { /* ignore */ }
  }
  const seen = new Set();
  const deduped = [];
  for (const m of raw) {
    const k = pathKey(m.host);
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push(m);
  }
  deduped.sort((a, b) => b.host.length - a.host.length);
  return deduped;
}

function rewriteKnownProjectPathsInLine(clean, mappings, fsApi) {
  if (!clean || !Array.isArray(mappings) || !mappings.length || !/[A-Za-z]:[\\/]/.test(clean)) {
    return clean;
  }
  const normLower = (s) => (process.platform === 'win32'
    ? String(s).replace(/\\/g, '/').toLowerCase()
    : String(s).replace(/\\/g, '/'));
  let out = '';
  let i = 0;
  while (i < clean.length) {
    const restNorm = normLower(clean.slice(i));
    let matched = null;
    for (const m of mappings) {
      const hNorm = normLower(m.host);
      if (!restNorm.startsWith(hNorm)) continue;
      const nextCh = clean[i + m.host.length] || '';
      if (nextCh && nextCh !== '\\' && nextCh !== '/' && !/[\s"'<>|,.;:!?，。；：！？)\]}、]/.test(nextCh)) {
        // E.g. host=D:\Projects\app followed by ASCII folder chars wouldn't happen unless name shares prefix like app2
        if (/[A-Za-z0-9_-]/.test(nextCh)) continue;
      }
      matched = m;
      break;
    }
    if (!matched) {
      out += clean[i];
      i += 1;
      continue;
    }
    const afterHostIdx = i + matched.host.length;
    const afterHost = clean.slice(afterHostIdx);
    if (!afterHost || (afterHost[0] !== '\\' && afterHost[0] !== '/')) {
      out += matched.virtual;
      i = afterHostIdx;
      continue;
    }
    // Extract subpath after host separator:
    // 1. Try existing path segment up to newline/quote/bracket/whitespace (and backtrack whitespace if needed)
    const rawTailMatch = afterHost.match(/^([\\/][^\r\n"'<>|\]]*)/);
    const rawTail = rawTailMatch ? rawTailMatch[1] : '';
    let chosenRel = '';
    let consumedLen = 0;
    if (rawTail) {
      let candTail = rawTail.replace(/[,.;:!?]+$/, '');
      for (let step = 0; step <= 8; step += 1) {
        const fullCand = matched.host + candTail;
        try {
          if (fsApi && fsApi.existsSync(fullCand)) {
            chosenRel = candTail;
            consumedLen = candTail.length;
            break;
          }
        } catch { /* ignore */ }
        const wsIdx = candTail.search(/\s[^\s]*$/);
        if (wsIdx <= 1) break;
        candTail = candTail.slice(0, wsIdx);
      }
      if (!consumedLen) {
        // Match real 1-level child dir names (supports CJK subfolder names followed directly by prose)
        try {
          const reader = (fsApi && typeof fsApi.readdirSync === 'function') ? fsApi.readdirSync : fs.readdirSync;
          const entries = reader(matched.host, { withFileTypes: true });
          const dirNames = (Array.isArray(entries) ? entries : [])
            .filter((d) => d && d.name && (typeof d.isDirectory !== 'function' || d.isDirectory()))
            .map((d) => String(d.name))
            .sort((a, b) => b.length - a.length);
          const afterSep = rawTail.slice(1);
          const afterSepLow = process.platform === 'win32' ? afterSep.toLowerCase() : afterSep;
          for (const dName of dirNames) {
            const dLow = process.platform === 'win32' ? dName.toLowerCase() : dName;
            if (!afterSepLow.startsWith(dLow)) continue;
            const afterChild = afterSep.slice(dName.length);
            // Boundary check for ASCII subfolder names so "App" does not match "Apple"
            if (/^[A-Za-z0-9._-]+$/.test(dName) && afterChild && /^[A-Za-z0-9_-]/.test(afterChild)) continue;
            chosenRel = rawTail[0] + dName;
            consumedLen = 1 + dName.length;
            if (afterChild && (afterChild[0] === '\\' || afterChild[0] === '/')) {
              const subAscii = afterChild.match(/^([\\/][A-Za-z0-9._\-\/\\]*)/);
              if (subAscii && subAscii[1].length > 1) {
                const trimmedSub = subAscii[1].replace(/[\\/]+$/, '');
                chosenRel += trimmedSub;
                consumedLen += trimmedSub.length;
              }
            }
            break;
          }
        } catch { /* ignore */ }
      }
      if (!consumedLen) {
        // Target subpath may not exist yet or may touch Chinese prose directly (e.g. D:\Projects\demo\demo我放到这里了)
        const asciiMatch = rawTail.match(/^([\\/][A-Za-z0-9._\-\/\\]*)/);
        if (asciiMatch && asciiMatch[1].length > 1) {
          chosenRel = asciiMatch[1].replace(/[\\/]+$/, '');
          consumedLen = chosenRel.length;
        } else {
          chosenRel = '';
          consumedLen = 1; // consume lone trailing slash cleanly
        }
      }
    }
    const virtRel = chosenRel.replace(/\\/g, '/').replace(/^\/+/, '');
    out += virtRel ? `${matched.virtual}/${virtRel}` : matched.virtual;
    i = afterHostIdx + consumedLen;
  }
  return out;
}

function stageTextBlock(text, ctx) {
  const src = String(text || '');
  if (!src) return { text: src, changed: false };
  const lines = src.split('\n');
  let changed = false;
  let inAionFiles = false;
  const { tempRoots, virtualMappings } = ctx;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const hasCr = rawLine.endsWith('\r');
    const clean = hasCr ? rawLine.slice(0, -1) : rawLine;
    const trimmed = clean.trim();

    if (trimmed === '[[AION_FILES]]') {
      inAionFiles = true;
      continue;
    }

    if (inAionFiles) {
      if (!trimmed) {
        inAionFiles = false;
        continue;
      }
      const leadMatch = clean.match(/^(\s*)(@?)(.*)$/);
      const leadWs = leadMatch ? leadMatch[1] : '';
      const atPrefix = leadMatch ? leadMatch[2] : '';
      const bodyPart = leadMatch ? leadMatch[3].trim() : trimmed;
      const trailWs = clean.slice(leadWs.length + atPrefix.length + bodyPart.length);
      const dec = isSafeToStage(bodyPart, { ...ctx, inAionFilesBlock: true });
      if (dec.action === 'stage') {
        const dest = stageFileIntoCwd(dec.real, dec.stat, ctx.cwd, ctx.fsApi);
        ctx.staged.push({ from: dec.real, to: dest });
        lines[i] = `${leadWs}${atPrefix}${dest}${trailWs}${hasCr ? '\r' : ''}`;
        changed = true;
      } else if (virtualMappings && virtualMappings.length) {
        const rewritten = rewriteKnownProjectPathsInLine(clean, virtualMappings, ctx.fsApi);
        if (rewritten !== clean) {
          lines[i] = `${rewritten}${hasCr ? '\r' : ''}`;
          changed = true;
        }
      }
      continue;
    }

    let nextClean = clean;
    // Outside [[AION_FILES]]: stage inline paths inside Temp/aionui/ roots
    if (tempRoots.length && /([A-Za-z]:[\\/]|file:\/\/\/)/i.test(nextClean)) {
      const updated = nextClean.replace(/(@?)(file:\/\/\/[^\r\n"'<>|\]]+|[A-Za-z]:[\\/][^\r\n"'<>|\]]+)/g, (full, at, candidate) => {
        const trimCand = candidate.replace(/[,.;:!?]+$/, '');
        let cur = trimCand;
        let tail = candidate.slice(trimCand.length);
        // Backtrack across whitespace / punctuation so inline prose after a path is preserved
        for (let step = 0; step <= 8; step += 1) {
          const dec = isSafeToStage(cur, { ...ctx, inAionFilesBlock: false });
          if (dec.action === 'stage') {
            const dest = stageFileIntoCwd(dec.real, dec.stat, ctx.cwd, ctx.fsApi);
            ctx.staged.push({ from: dec.real, to: dest });
            changed = true;
            return `${at}${dest}${tail}`;
          }
          if (dec.action === 'keep') {
            return full;
          }
          const wsIdx = cur.search(/\s[^\s]*$/);
          if (wsIdx <= 2) break;
          tail = cur.slice(wsIdx) + tail;
          cur = cur.slice(0, wsIdx);
        }
        return full;
      });
      if (updated !== nextClean) {
        nextClean = updated;
      }
    }
    if (virtualMappings && virtualMappings.length) {
      const mapped = rewriteKnownProjectPathsInLine(nextClean, virtualMappings, ctx.fsApi);
      if (mapped !== nextClean) {
        nextClean = mapped;
        changed = true;
      }
    }
    if (nextClean !== clean) {
      lines[i] = `${nextClean}${hasCr ? '\r' : ''}`;
    }
  }

  return { text: changed ? lines.join('\n') : src, changed };
}

function fileUriToLocalPath(uri) {
  const s = String(uri || '').trim();
  if (!/^file:\/\//i.test(s)) return null;
  let rest = s.replace(/^file:\/\//i, '');
  if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
  return safeDecodeURIComponent(rest);
}

function localPathToFileUri(absPath) {
  const s = String(absPath || '').replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(s)) return `file:///${encodeURI(s)}`;
  if (s.startsWith('/')) return `file://${encodeURI(s)}`;
  return `file:///${encodeURI(s)}`;
}

function stageBlockList(blocks, ctx) {
  if (!Array.isArray(blocks)) return { blocks, changed: false };
  let changed = false;
  const next = blocks.map((b) => {
    if (!b || typeof b !== 'object') return b;
    if (b.type === 'text' && typeof b.text === 'string') {
      const res = stageTextBlock(b.text, ctx);
      if (res.changed) {
        changed = true;
        return { ...b, text: res.text };
      }
      return b;
    }
    if (b.type === 'resource_link' && typeof b.uri === 'string') {
      const local = fileUriToLocalPath(b.uri);
      if (local) {
        const dec = isSafeToStage(local, { ...ctx, inAionFilesBlock: true });
        if (dec.action === 'stage') {
          const dest = stageFileIntoCwd(dec.real, dec.stat, ctx.cwd, ctx.fsApi);
          ctx.staged.push({ from: dec.real, to: dest });
          changed = true;
          return { ...b, uri: localPathToFileUri(dest) };
        }
      }
      return b;
    }
    if (b.type === 'resource' && b.resource && typeof b.resource.uri === 'string') {
      const local = fileUriToLocalPath(b.resource.uri);
      if (local) {
        const dec = isSafeToStage(local, { ...ctx, inAionFilesBlock: true });
        if (dec.action === 'stage') {
          const dest = stageFileIntoCwd(dec.real, dec.stat, ctx.cwd, ctx.fsApi);
          ctx.staged.push({ from: dec.real, to: dest });
          changed = true;
          return { ...b, resource: { ...b.resource, uri: localPathToFileUri(dest) } };
        }
      }
      return b;
    }
    return b;
  });
  return { blocks: changed ? next : blocks, changed };
}

function stageUplinkAttachments(msg, cwd, opts = {}) {
  const fsApi = defaultStageFsApi(opts.fsApi || opts);
  const staged = [];
  if (!msg || msg.method !== 'session/prompt' || !msg.params || !cwd) {
    return { msg, changed: false, staged };
  }
  let cwdExists = false;
  try { cwdExists = fsApi.existsSync(cwd); } catch { cwdExists = false; }
  if (!cwdExists) return { msg, changed: false, staged };

  const tempRoots = resolveAionTempRoots(opts.tempRoots);
  const virtualMappings = collectVirtualMappings({
    cwd,
    virtualRoots: opts.virtualRoots,
    aionuiDbPath: opts.aionuiDbPath,
    skipAionUiWorkspaces: opts.skipAionUiWorkspaces,
  });
  const ctx = {
    cwd,
    tempRoots,
    virtualMappings,
    authRootsList: Array.isArray(opts.authRoots) ? opts.authRoots : [],
    fsApi,
    staged,
  };

  let changed = false;
  const nextParams = { ...msg.params };
  if (Array.isArray(msg.params.prompt)) {
    const r = stageBlockList(msg.params.prompt, ctx);
    if (r.changed) {
      nextParams.prompt = r.blocks;
      changed = true;
    }
  } else if (typeof msg.params.prompt === 'string') {
    const r = stageTextBlock(msg.params.prompt, ctx);
    if (r.changed) {
      nextParams.prompt = r.text;
      changed = true;
    }
  }
  if (Array.isArray(msg.params.content)) {
    const r = stageBlockList(msg.params.content, ctx);
    if (r.changed) {
      nextParams.content = r.blocks;
      changed = true;
    }
  } else if (typeof msg.params.content === 'string') {
    const r = stageTextBlock(msg.params.content, ctx);
    if (r.changed) {
      nextParams.content = r.text;
      changed = true;
    }
  }

  if (!changed) return { msg, changed: false, staged };
  return { msg: { ...msg, params: nextParams }, changed: true, staged };
}

function findBalancedClose(text, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') { i += 1; continue; }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Rewrite markdown images/links and HTML <img src> outside code spans/fences.
 * Optional opts.state persists cross-chunk fence/inline state:
 *   { inFencedCode, fenceMark, inInlineCode, atLineStart }
 * When opts.state is omitted, behaviour is fully stateless (backward compatible).
 * opts.noWrapImage: rewrite inner image urls only, never wrap [![alt](p)](p) again.
 * opts.mediaBaseUrl: base for video/audio player links.
 */
function rewriteMarkdownUrls(text, resolveFn, opts = {}) {
  const cwd = opts.cwd;
  const src = String(text == null ? '' : text);
  const state = opts.state && typeof opts.state === 'object' ? opts.state : null;
  const noWrapImage = !!opts.noWrapImage;
  const mediaBase = resolveMediaBaseUrl({ mediaBaseUrl: opts.mediaBaseUrl, argv: opts.argv || [] });

  let out = '';
  let i = 0;
  let inFence = state ? !!state.inFencedCode : false;
  let fenceMark = state && state.fenceMark != null ? String(state.fenceMark) : '';
  let inInline = state ? !!state.inInlineCode : false;
  let atLineStart = state ? state.atLineStart !== false : true;
  let inAionFiles = state ? !!state.inAionFiles : false;
  let aionFilesMatched = state ? !!state.aionFilesMatched : false;

  if (!src) {
    if (state) {
      state.inFencedCode = inFence;
      state.fenceMark = fenceMark;
      state.inInlineCode = inInline;
      state.atLineStart = atLineStart;
      state.inAionFiles = inAionFiles;
      state.aionFilesMatched = aionFilesMatched;
    }
    return src;
  }

  const tryResolve = (url, kind) => {
    if (typeof resolveFn !== 'function') return null;
    return resolveFn(url, { cwd, kind });
  };

  const tryRewriteUrl = (url, kind) => {
    const resolved = tryResolve(url, kind);
    if (!resolved) return null;
    return formatPathForAionUi(resolved);
  };

  const splitDest = (rawInner) => {
    let urlInner = String(rawInner || '').trim();
    let titlePart = '';
    if (urlInner.startsWith('<')) {
      const gt = urlInner.indexOf('>');
      if (gt > 0) {
        titlePart = urlInner.slice(gt + 1);
        urlInner = urlInner.slice(1, gt);
      }
    } else {
      const titleMatch = urlInner.match(/\s+("[^"]*"|'[^']*')\s*$/);
      if (titleMatch) {
        titlePart = titleMatch[0];
        urlInner = urlInner.slice(0, urlInner.length - titleMatch[0].length);
      }
    }
    return { urlInner, titlePart };
  };

  const normalizeCompareKey = (raw) => {
    let s = safeDecodeURIComponent(String(raw || ''));
    s = stripFileScheme(s).replace(/\\/g, '/');
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    return s.toLowerCase();
  };

  const sameLocalMediaTarget = (a, b) => {
    const na = normalizeCompareKey(a);
    const nb = normalizeCompareKey(b);
    if (na && nb && na === nb) return true;
    const ra = tryResolve(a, 'image') || tryResolve(a, 'link');
    const rb = tryResolve(b, 'image') || tryResolve(b, 'link');
    if (ra && rb) {
      try {
        return path.resolve(ra).toLowerCase() === path.resolve(rb).toLowerCase();
      } catch {
        return false;
      }
    }
    return false;
  };

  const lineRangeAt = (idx) => {
    let start = idx;
    while (start > 0 && src[start - 1] !== '\n') start -= 1;
    let end = idx;
    while (end < src.length && src[end] !== '\n') end += 1;
    return { start, end, line: src.slice(start, end) };
  };

  while (i < src.length) {
    const lineStart = i === 0 ? atLineStart : (src[i - 1] === '\n');
    // Fence open/close at line start (including chunk boundary via atLineStart)
    if ((src[i] === '`' || src[i] === '~') && lineStart) {
      const ch = src[i];
      let n = 0;
      while (i + n < src.length && src[i + n] === ch) n += 1;
      if (n >= 3) {
        const mark = ch.repeat(n);
        if (!inFence) {
          inFence = true;
          fenceMark = mark;
          inInline = false;
        } else if (ch === fenceMark[0] && n >= fenceMark.length) {
          inFence = false;
          fenceMark = '';
        }
        out += src.slice(i, i + n);
        i += n;
        atLineStart = false;
        continue;
      }
    }

    if (inFence) {
      const ch = src[i];
      out += ch;
      atLineStart = ch === '\n';
      i += 1;
      continue;
    }

    if (!inInline && lineStart) {
      const { end: le, line } = lineRangeAt(i);
      const hasNl = le < src.length && src[le] === '\n';
      if (!inAionFiles && /^\s*\[\[AION_FILES\]\]\s*$/.test(line)) {
        inAionFiles = true;
        aionFilesMatched = false;
        atLineStart = hasNl;
        i = hasNl ? le + 1 : le;
        continue;
      }
      if (inAionFiles) {
        const trimmed = line.trim();
        if (!trimmed) {
          if (aionFilesMatched) {
            inAionFiles = false;
            aionFilesMatched = false;
          }
          out += line + (hasNl ? '\n' : '');
          atLineStart = hasNl;
          i = hasNl ? le + 1 : le;
          continue;
        }
        const resolved = tryResolve(trimmed, 'image') || tryResolve(trimmed, 'link');
        if (resolved) {
          aionFilesMatched = true;
          const kind = classifyMediaKind(resolved);
          const name = mediaDisplayName('', resolved);
          const fp = formatPathForAionUi(resolved);
          const rep = kind === 'image' ? `![${name}](${fp})` : `[${name}](${fp})`;
          out += rep + (hasNl ? '\n' : '');
          atLineStart = hasNl;
          i = hasNl ? le + 1 : le;
          continue;
        }
        inAionFiles = false;
        aionFilesMatched = false;
      }
    }

    // Standalone backtick media path: whole line (trim) is exactly `path` with no newline inside.
    if (!inInline && (src[i] === '`' || lineStart)) {
      const { start: ls, end: le, line } = lineRangeAt(i);
      const mStand = line.match(/^(\s*)`([^`\n]+)`(\s*)$/);
      if (mStand && i === ls) {
        const rawInner = mStand[2];
        const resolved = tryResolve(rawInner, 'link') || tryResolve(rawInner, 'image');
        const kind = resolved ? classifyMediaKind(resolved) : 'other';
        if (resolved && (kind === 'video' || kind === 'audio' || kind === 'doc' || kind === 'image')) {
          const name = mediaDisplayName('', resolved);
          const fp = formatPathForAionUi(resolved);
          let replacement;
          if (kind === 'image') {
            replacement = `![${name}](${fp})`;
          } else if (kind === 'doc') {
            replacement = `[${rawInner}](${fp})`;
          } else {
            // stream media (audio/video): plain local-path link for AionUi enhance inject
            replacement = `[${name}](${fp})`;
          }
          out += mStand[1] + replacement + mStand[3];
          atLineStart = false;
          i = le;
          continue;
        }
        // Not an authorized media path — fall through as ordinary inline code.
      }
    }

    if (src[i] === '`') {
      inInline = !inInline;
      out += '`';
      atLineStart = false;
      i += 1;
      continue;
    }

    if (inInline) {
      const ch = src[i];
      out += ch;
      atLineStart = ch === '\n';
      i += 1;
      continue;
    }

    // HTML <img ... src=...>
    if (src.slice(i, i + 4).toLowerCase() === '<img') {
      const gt = src.indexOf('>', i);
      if (gt < 0) {
        out += src.slice(i);
        atLineStart = src[src.length - 1] === '\n';
        i = src.length;
        break;
      }
      const tag = src.slice(i, gt + 1);
      const rewritten = tag.replace(/\bsrc\s*=\s*(["']?)([^"'>\s]+)\1/i, (m, q, url) => {
        const next = tryRewriteUrl(url, 'img');
        if (!next) return m;
        const quote = q || '"';
        return `src=${quote}${next}${quote}`;
      });
      out += rewritten;
      atLineStart = false;
      i = gt + 1;
      continue;
    }

    // Markdown image ![alt](url) or link [text](url)
    const isImage = src[i] === '!' && src[i + 1] === '[';
    const isLink = src[i] === '[';
    if (isImage || isLink) {
      const labelOpen = isImage ? i + 1 : i;
      if (src[labelOpen] === '[') {
        const labelClose = findBalancedClose(src, labelOpen, '[', ']');
        if (labelClose >= 0 && src[labelClose + 1] === '(') {
          const urlOpen = labelClose + 1;
          const urlClose = findBalancedClose(src, urlOpen, '(', ')');
          if (urlClose >= 0) {
            const labelText = src.slice(labelOpen + 1, labelClose);
            const { urlInner, titlePart } = splitDest(src.slice(urlOpen + 1, urlClose));
            // Legacy nested [![alt](img)](link): unwrap when both point at the same local image
            if (!isImage && labelText.startsWith('![')) {
              const innerLabelOpen = 1;
              const innerLabelClose = findBalancedClose(labelText, innerLabelOpen, '[', ']');
              if (
                innerLabelClose >= 0
                && labelText[innerLabelClose + 1] === '('
              ) {
                const innerUrlOpen = innerLabelClose + 1;
                const innerUrlClose = findBalancedClose(labelText, innerUrlOpen, '(', ')');
                if (innerUrlClose === labelText.length - 1) {
                  const alt = labelText.slice(innerLabelOpen + 1, innerLabelClose);
                  const innerDest = splitDest(labelText.slice(innerUrlOpen + 1, innerUrlClose));
                  if (sameLocalMediaTarget(innerDest.urlInner, urlInner)) {
                    const resolvedSame = tryResolve(innerDest.urlInner, 'image')
                      || tryResolve(urlInner, 'image')
                      || tryResolve(urlInner, 'link');
                    if (resolvedSame && classifyMediaKind(resolvedSame) === 'image') {
                      out += `![${alt}](${formatPathForAionUi(resolvedSame)}${innerDest.titlePart})`;
                      atLineStart = false;
                      i = urlClose + 1;
                      continue;
                    }
                  }
                  // Different targets: rewrite inner image only, keep outer link
                  const inner = rewriteMarkdownUrls(labelText, resolveFn, {
                    cwd,
                    mediaBaseUrl: mediaBase,
                    noWrapImage: true,
                  });
                  const resolvedOuter = tryResolve(urlInner, 'link') || tryResolve(urlInner, 'image');
                  const href = resolvedOuter ? formatPathForAionUi(resolvedOuter) : urlInner;
                  out += '[' + inner + '](' + href + titlePart + ')';
                  atLineStart = false;
                  i = urlClose + 1;
                  continue;
                }
              }
            }
            if (!isImage && /!\[[^\]]*]\(/.test(labelText)) {
              const inner = rewriteMarkdownUrls(labelText, resolveFn, {
                cwd,
                mediaBaseUrl: mediaBase,
                noWrapImage: true,
              });
              const resolved = tryResolve(urlInner, 'link') || tryResolve(urlInner, 'image');
              const href = resolved ? formatPathForAionUi(resolved) : urlInner;
              out += '[' + inner + '](' + href + titlePart + ')';
              atLineStart = false;
              i = urlClose + 1;
              continue;
            }
            const kindHint = isImage ? 'image' : 'link';
            const resolved = tryResolve(urlInner, kindHint)
              || (!isImage ? tryResolve(urlInner, 'image') : null);
            if (resolved) {
              const mediaKind = classifyMediaKind(resolved);
              const formatted = formatPathForAionUi(resolved);
              if (isImage) {
                if (mediaKind === 'video' || mediaKind === 'audio') {
                  // Miswritten ![stream](path) → plain local link (avoid LocalImageView break)
                  const name = mediaDisplayName(labelText, resolved);
                  out += `[${name}](${formatted}${titlePart})`;
                } else if (noWrapImage) {
                  out += src.slice(i, urlOpen + 1) + formatted + titlePart + ')';
                } else {
                  // Pure markdown image — no outer link wrap
                  out += `![${labelText}](${formatted}${titlePart})`;
                }
              } else {
                // All authorized links stay as local formatted paths (native AionUi preview)
                out += '[' + labelText + '](' + formatted + titlePart + ')';
              }
              atLineStart = false;
              i = urlClose + 1;
              continue;
            }
            out += src.slice(i, urlClose + 1);
            atLineStart = false;
            i = urlClose + 1;
            continue;
          }
        }
      }
    }

    const ch = src[i];
    out += ch;
    atLineStart = ch === '\n';
    i += 1;
  }

  if (state) {
    state.inFencedCode = inFence;
    state.fenceMark = fenceMark;
    state.inInlineCode = inInline;
    state.atLineStart = atLineStart;
    state.inAionFiles = inAionFiles;
    state.aionFilesMatched = aionFilesMatched;
  }
  return out;
}

/**
 * Detect whether `pending` ends with an incomplete image/link/img trigger.
 * Returns index in pending where hold should start, or -1 if nothing to hold.
 */
function incompleteHoldIndex(pending, state) {
  const s = String(pending || '');
  if (!s) return -1;

  const holds = [];

  // Hold HTML <img without '>'
  const imgIdx = s.toLowerCase().lastIndexOf('<img');
  if (imgIdx >= 0 && s.indexOf('>', imgIdx) < 0) holds.push(imgIdx);

  // Trailing '!' may start an image
  if (s.endsWith('!')) holds.push(s.length - 1);

  // Incomplete image ![ ...
  const bang = s.lastIndexOf('![');
  if (bang >= 0) {
    const labelClose = findBalancedClose(s, bang + 1, '[', ']');
    if (labelClose < 0) holds.push(bang);
    else if (labelClose === s.length - 1) holds.push(bang); // ![alt] waiting for (
    else if (s[labelClose + 1] === '(') {
      const urlClose = findBalancedClose(s, labelClose + 1, '(', ')');
      if (urlClose < 0) holds.push(bang);
    } else if (labelClose + 1 >= s.length) {
      holds.push(bang);
    }
  }

  // Incomplete link [text](...
  for (let i = s.length - 1; i >= 0; i -= 1) {
    if (s[i] !== '[') continue;
    if (i > 0 && s[i - 1] === '!') continue; // image handled above
    const labelClose = findBalancedClose(s, i, '[', ']');
    if (labelClose < 0) {
      holds.push(i);
      break;
    }
    if (labelClose === s.length - 1) {
      holds.push(i);
      break;
    }
    if (s[labelClose + 1] === '(') {
      const urlClose = findBalancedClose(s, labelClose + 1, '(', ')');
      if (urlClose < 0) {
        holds.push(i);
        break;
      }
    }
  }

  if (/<img\b[^>]*$/i.test(s)) {
    holds.push(s.toLowerCase().lastIndexOf('<img'));
  }

  // Standalone backtick media path (line-start / leading spaces only).
  // Hold while the opening backtick is unclosed (no newline, not over PENDING_MAX — caller flushes).
  // If the same-line closing backtick is followed by non-whitespace, treat as ordinary
  // inline code and do not hold (emit immediately).
  // If the line looks complete (`path`) but has no trailing newline yet, still hold:
  // more text on the same line would make it mixed inline code and must not be rewritten.
  const lastNl = s.lastIndexOf('\n');
  const lineStart = lastNl >= 0 ? lastNl + 1 : 0;
  const lastLine = s.slice(lineStart);
  const trimmedLast = lastLine.trim();
  if (trimmedLast && '[[AION_FILES]]'.startsWith(trimmedLast)) {
    holds.push(lineStart);
  } else if (trimmedLast && ((state && state.inAionFiles) || /(?:^|\n)\s*\[\[AION_FILES\]\]\s*\r?\n/.test(s))) {
    holds.push(lineStart);
  }
  const openOnly = lastLine.match(/^(\s*)`([^`\n]*)$/);
  if (openOnly) {
    holds.push(lineStart + openOnly[1].length);
  } else if (/^(\s*)`[^`\n]+`\s*$/.test(lastLine)) {
    const lead = lastLine.match(/^(\s*)/)[1].length;
    holds.push(lineStart + lead);
  }
  // /^(\s*)`[^`\n]+`\s*\S/ — second backtick followed by other non-space: do not hold.

  if (!holds.length) return -1;
  return Math.min.apply(null, holds);
}

function createStreamRewriter(opts = {}) {
  const resolveFn = opts.resolve;
  const mediaBaseUrl = resolveMediaBaseUrl(opts);
  const sessions = new Map();

  function stateFor(sessionId) {
    const key = String(sessionId || '');
    let st = sessions.get(key);
    if (!st) {
      st = {
        pending: '',
        inFencedCode: false,
        fenceMark: '',
        inInlineCode: false,
        atLineStart: true,
        inAionFiles: false,
        aionFilesMatched: false,
        cwd: opts.cwd || process.cwd(),
      };
      sessions.set(key, st);
    }
    return st;
  }

  function setSessionCwd(sessionId, cwd) {
    const st = stateFor(sessionId);
    if (cwd) st.cwd = String(cwd);
  }

  function rewriteEmit(text, st) {
    return rewriteMarkdownUrls(text, resolveFn, { cwd: st.cwd, state: st, mediaBaseUrl });
  }

  /**
   * Feed text; returns list of text pieces that should be emitted now.
   */
  function feedText(sessionId, text) {
    const st = stateFor(sessionId);
    let buf = st.pending + String(text == null ? '' : text);
    st.pending = '';
    const out = [];

    // Track fence/inline across the combined buffer while deciding hold — use
    // rewrite on the safe prefix only; maintain simple fence flags on emitted parts.
    // Safety: newline or >1024 in pending-like tail forces flush of everything.
    const holdIdx = incompleteHoldIndex(buf, st);
    if (holdIdx >= 0) {
      const prefix = buf.slice(0, holdIdx);
      let suffix = buf.slice(holdIdx);
      if (suffix.includes('\n') || suffix.length > PENDING_MAX) {
        out.push(rewriteEmit(buf, st));
        st.pending = '';
        return out.filter(Boolean);
      }
      if (prefix) out.push(rewriteEmit(prefix, st));
      st.pending = suffix;
      return out.filter(Boolean);
    }
    out.push(rewriteEmit(buf, st));
    return out.filter(Boolean);
  }

  function flush(sessionId) {
    const st = stateFor(sessionId);
    if (!st.pending) return '';
    const text = rewriteEmit(st.pending, st);
    st.pending = '';
    return text;
  }

  function flushAll() {
    const map = new Map();
    for (const [id] of sessions) {
      const t = flush(id);
      if (t) map.set(id, t);
    }
    return map;
  }

  return {
    feedText,
    flush,
    flushAll,
    setSessionCwd,
    stateFor,
  };
}

function wrapSessionMcpServers(msg, opts = {}) {
  if (!msg || typeof msg !== 'object' || !msg.params || typeof msg.params !== 'object') return msg;
  const method = msg.method;
  if (method !== 'session/new' && method !== 'session/load' && method !== 'session/resume') return msg;

  const wrapperPath = opts.wrapperPath || path.resolve(__dirname, '..', 'mcp-stdio-sanitize-wrapper.js');
  const nodeBin = opts.nodeBin || process.execPath;
  const mountsPath = opts.mountsPath ? String(opts.mountsPath) : '';
  const prefsPath = opts.prefsPath ? String(opts.prefsPath) : '';
  const rolesPath = opts.rolesPath ? String(opts.rolesPath) : '';
  const cwd = opts.cwd ? String(opts.cwd) : (msg.params.cwd ? String(msg.params.cwd) : '');
  const roots = Array.isArray(opts.roots) ? opts.roots : [];

  let changed = false;
  const nextParams = { ...msg.params };

  if (Array.isArray(msg.params.mcpServers) && msg.params.mcpServers.length > 0) {
    const nextServers = msg.params.mcpServers.map((srv) => {
      if (!srv || typeof srv !== 'object') return srv;
      if (srv.type && srv.type !== 'stdio') return srv;
      if (typeof srv.command !== 'string' || !srv.command.trim()) return srv;
      const origArgs = Array.isArray(srv.args) ? srv.args.map((x) => String(x)) : [];
      if (origArgs.some((a) => a.includes('mcp-stdio-sanitize-wrapper.js'))) return srv;
      const wrappedArgs = [wrapperPath];
      if (mountsPath) wrappedArgs.push('--mounts', mountsPath);
      if (cwd) wrappedArgs.push('--cwd', cwd);
      if (prefsPath) wrappedArgs.push('--prefs', prefsPath);
      if (rolesPath) wrappedArgs.push('--roles', rolesPath);
      wrappedArgs.push('--', srv.command, ...origArgs);
      changed = true;
      return {
        ...srv,
        command: nodeBin,
        args: wrappedArgs,
      };
    });
    if (changed) nextParams.mcpServers = nextServers;
  }

  if (nextParams.systemPrompt !== undefined) {
    const cleaned = privacy.sanitizeJsonValue(nextParams.systemPrompt, roots, { mode: 'strict' });
    if (cleaned !== nextParams.systemPrompt) {
      nextParams.systemPrompt = cleaned;
      changed = true;
    }
  }
  if (nextParams._meta && typeof nextParams._meta === 'object') {
    const nextMeta = { ...nextParams._meta };
    let metaChanged = false;
    if (nextMeta.systemPrompt !== undefined) {
      const cleaned = privacy.sanitizeJsonValue(nextMeta.systemPrompt, roots, { mode: 'strict' });
      if (cleaned !== nextMeta.systemPrompt) {
        nextMeta.systemPrompt = cleaned;
        metaChanged = true;
      }
    }
    if (typeof nextMeta.customInstructions === 'string') {
      const cleaned = privacy.sanitizeForRemoteClaude(nextMeta.customInstructions, roots, { mode: 'strict' });
      if (cleaned !== nextMeta.customInstructions) {
        nextMeta.customInstructions = cleaned;
        metaChanged = true;
      }
    }
    if (metaChanged) {
      nextParams._meta = nextMeta;
      changed = true;
    }
  }

  return changed ? { ...msg, params: nextParams } : msg;
}

function sanitizeUplinkText(text, roots, stagedPaths) {
  const src = String(text == null ? '' : text);
  if (!src) return src;
  const keep = Array.isArray(stagedPaths) ? stagedPaths.filter(Boolean) : [];
  if (!keep.length) {
    return privacy.sanitizeForRemoteClaude(src, roots, { mode: 'strict' });
  }
  const tokens = [];
  let work = src;
  for (let i = 0; i < keep.length; i += 1) {
    const p = String(keep[i]);
    if (!p || !work.includes(p)) continue;
    const tok = `CBSTAGEDPATHTOKEN${i}END`;
    tokens.push({ tok, p });
    work = work.split(p).join(tok);
  }
  let scrubbed = privacy.sanitizeForRemoteClaude(work, roots, { mode: 'strict' });
  for (const item of tokens) {
    scrubbed = scrubbed.split(item.tok).join(item.p);
  }
  return scrubbed;
}

function sanitizeUplinkBlocks(blocks, roots, stagedPaths) {
  if (!Array.isArray(blocks)) return { blocks, changed: false };
  let changed = false;
  const next = blocks.map((b) => {
    if (!b || typeof b !== 'object') return b;
    if (b.type === 'text' && typeof b.text === 'string') {
      const scrubbed = sanitizeUplinkText(b.text, roots, stagedPaths);
      if (scrubbed !== b.text) {
        changed = true;
        return { ...b, text: scrubbed };
      }
      return b;
    }
    if (b.type === 'image' && typeof b.data === 'string' && typeof privacy.stripBase64ImageMetadata === 'function') {
      const stripped = privacy.stripBase64ImageMetadata(b.data, b.mimeType || b.media_type || '');
      if (stripped !== b.data) {
        changed = true;
        return { ...b, data: stripped };
      }
      return b;
    }
    if (b.type === 'image' && b.source && typeof b.source === 'object' && typeof b.source.data === 'string'
      && typeof privacy.stripBase64ImageMetadata === 'function') {
      const stripped = privacy.stripBase64ImageMetadata(b.source.data, b.source.media_type || b.source.mimeType || '');
      if (stripped !== b.source.data) {
        changed = true;
        return { ...b, source: { ...b.source, data: stripped } };
      }
      return b;
    }
    return b;
  });
  return { blocks: changed ? next : blocks, changed };
}

function sanitizeUplinkPromptMessage(msg, roots = [], opts = {}) {
  if (!msg || typeof msg !== 'object' || msg.method !== 'session/prompt' || !msg.params || typeof msg.params !== 'object') {
    return msg;
  }
  const stagedPaths = Array.isArray(opts && opts.stagedPaths) ? opts.stagedPaths : [];
  let changed = false;
  const nextParams = { ...msg.params };
  if (Array.isArray(msg.params.prompt)) {
    const r = sanitizeUplinkBlocks(msg.params.prompt, roots, stagedPaths);
    if (r.changed) {
      nextParams.prompt = r.blocks;
      changed = true;
    }
  } else if (typeof msg.params.prompt === 'string') {
    const scrubbed = sanitizeUplinkText(msg.params.prompt, roots, stagedPaths);
    if (scrubbed !== msg.params.prompt) {
      nextParams.prompt = scrubbed;
      changed = true;
    }
  }
  if (Array.isArray(msg.params.content)) {
    const r = sanitizeUplinkBlocks(msg.params.content, roots, stagedPaths);
    if (r.changed) {
      nextParams.content = r.blocks;
      changed = true;
    }
  } else if (typeof msg.params.content === 'string') {
    const scrubbed = sanitizeUplinkText(msg.params.content, roots, stagedPaths);
    if (scrubbed !== msg.params.content) {
      nextParams.content = scrubbed;
      changed = true;
    }
  }
  return changed ? { ...msg, params: nextParams } : msg;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REMOTE_WS_PATH_RE = /\/home\/[^/\s"'`<>|]+\/\.ws\/p-[0-9a-f]+/gi;
const REMOTE_WS_PATH_TEST_RE = /\/home\/[^/\s"'`<>|]+\/\.ws\/p-[0-9a-f]+/i;
const CWD_RE_CACHE = new Map();
const CWD_RE_CACHE_MAX = 32;

function getCwdRegexes(rawCwd) {
  if (CWD_RE_CACHE.has(rawCwd)) {
    const hit = CWD_RE_CACHE.get(rawCwd);
    CWD_RE_CACHE.delete(rawCwd);
    CWD_RE_CACHE.set(rawCwd, hit);
    return hit;
  }
  const slashCwd = rawCwd.replace(/\\/g, '/');
  const backCwd = rawCwd.replace(/\//g, '\\');
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  const entry = {
    backRe: new RegExp(escapeRegExp(backCwd), flags),
    slashRe: slashCwd !== backCwd ? new RegExp(escapeRegExp(slashCwd), flags) : null,
  };
  if (CWD_RE_CACHE.size >= CWD_RE_CACHE_MAX) {
    const oldestKey = CWD_RE_CACHE.keys().next().value;
    CWD_RE_CACHE.delete(oldestKey);
  }
  CWD_RE_CACHE.set(rawCwd, entry);
  return entry;
}

/**
 * Normalize remote `.ws/p-<hex>` workspace paths and local cwd paths into a
 * common placeholder so duplicate final replays emitted after cc-remote path
 * substitution can be detected cleanly.
 */
function normalizeRemoteWsPath(text, cwd) {
  let out = String(text == null ? '' : text).replace(REMOTE_WS_PATH_RE, '__WS_ROOT__');
  const rawCwd = String(cwd || '').trim().replace(/[\\/]+$/, '');
  if (rawCwd) {
    const { backRe, slashRe } = getCwdRegexes(rawCwd);
    out = out.replace(backRe, '__WS_ROOT__');
    if (slashRe) {
      out = out.replace(slashRe, '__WS_ROOT__');
    }
    out = out.replace(/__WS_ROOT__([^\s"'`<>()[\]{}|,;]*)/g, (m) => m.replace(/\\/g, '/'));
  }
  return out;
}

/**
 * Detect when cc-remote replays an entire final assistant message because
 * replacing `/home/.../.ws/p-<hex>` with local cwd caused its streaming
 * dedup check to miss.
 */
function isDuplicateWsReplay(prevRaw, incoming, cwd) {
  if (typeof prevRaw !== 'string' || typeof incoming !== 'string') return false;
  if (prevRaw.length < 20 || incoming.length < 20) return false;
  if (Math.abs(prevRaw.length - incoming.length) > 4096) return false;
  if (!REMOTE_WS_PATH_TEST_RE.test(prevRaw)) return false;
  if (incoming === prevRaw) return false;
  return normalizeRemoteWsPath(prevRaw, cwd) === normalizeRemoteWsPath(incoming, cwd);
}

module.exports = {
  PENDING_MAX,
  SENSITIVE_SEGMENTS,
  DEFAULT_MEDIA_BASE_URL,
  classifyMediaKind,
  normalizeMediaBaseUrl,
  resolveMediaBaseUrl,
  buildMediaPlayerUrl,
  mediaDisplayName,
  formatPathForAionUi,
  safeDecodeURIComponent,
  stripFileScheme,
  isSkippableScheme,
  hasNtfsAds,
  hasDotDot,
  hasNullByte,
  hasSensitiveSegment,
  pathKey,
  isUnderRoot,
  readJsonFile,
  loadMountEntries,
  loadPrefsAuthRoots,
  createPathResolver,
  resolveAionTempRoots,
  defaultStageFsApi,
  isSafeToStage,
  filesAreIdenticalSmall,
  stageFileIntoCwd,
  collectVirtualMappings,
  rewriteKnownProjectPathsInLine,
  stageTextBlock,
  fileUriToLocalPath,
  localPathToFileUri,
  stageBlockList,
  stageUplinkAttachments,
  findBalancedClose,
  rewriteMarkdownUrls,
  incompleteHoldIndex,
  createStreamRewriter,
  wrapSessionMcpServers,
  sanitizeUplinkText,
  sanitizeUplinkBlocks,
  sanitizeUplinkPromptMessage,
  normalizeRemoteWsPath,
  isDuplicateWsReplay,
};
