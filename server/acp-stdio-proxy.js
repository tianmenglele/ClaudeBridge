'use strict';
/**
 * ACP stdio proxy — rewrites VPS virtual image/link paths to local Windows paths
 * for AionUi LocalImageView, without ever sending real drive letters upstream.
 *
 * CLI: node acp-stdio-proxy.js --cc-remote <path> [--mounts <path>] [--prefs <path>] --host ...
 * Never write diagnostic logs to stdout (JSON-RPC only). Always windowsHide on spawn.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const acpBridge = require('./acp-bridge');

const PENDING_MAX = 1024;
// Note: do NOT list bare 'appdata' — Windows %TEMP% lives under AppData\Local\Temp
// and authorized roots may sit there during isolated tests. Tree bans still apply
// via acp-bridge.isSensitiveMountPath (with AppData exception under auth roots).
const SENSITIVE_SEGMENTS = new Set([
  '.ssh', '.gemini', '.claude', 'windows',
  'program files', 'program files (x86)', 'programdata',
]);

function parseProxyArgs(argv) {
  const input = Array.isArray(argv) ? argv.slice() : [];
  let ccRemote = '';
  let mountsPath = '';
  let prefsPath = '';
  let mediaBaseUrl = '';
  const forward = [];
  for (let i = 0; i < input.length; i += 1) {
    const a = input[i];
    if (a === '--cc-remote' && input[i + 1] != null) {
      ccRemote = String(input[++i]);
      continue;
    }
    if (a === '--mounts' && input[i + 1] != null) {
      mountsPath = String(input[++i]);
      continue;
    }
    if (a === '--prefs' && input[i + 1] != null) {
      prefsPath = String(input[++i]);
      continue;
    }
    if (a === '--media-base-url' && input[i + 1] != null) {
      mediaBaseUrl = String(input[++i]);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--cc-remote=')) {
      ccRemote = a.slice('--cc-remote='.length);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--mounts=')) {
      mountsPath = a.slice('--mounts='.length);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--prefs=')) {
      prefsPath = a.slice('--prefs='.length);
      continue;
    }
    if (typeof a === 'string' && a.startsWith('--media-base-url=')) {
      mediaBaseUrl = a.slice('--media-base-url='.length);
      continue;
    }
    forward.push(a);
  }
  return { ccRemote, mountsPath, prefsPath, mediaBaseUrl, forwardArgs: forward };
}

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
    for (const r of loadPrefsAuthRoots(prefsPath, fsApi)) push(r);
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
    // Parent-dir mounts (e.g. E:\项目资源库 → /extra/项目资源库):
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
      // Prefer first existing-shaped candidate under cwd; never invent XX/XX dupes.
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
    // relative — images/img and links (work/demo.mp4, XX/work/.../file.html, work/HANDOFF.md)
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

function sessionIdOf(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const p = msg.params || {};
  return String(p.sessionId || p.session_id || '' || '');
}

function isAgentMessageChunk(msg) {
  if (!msg || msg.method !== 'session/update') return false;
  const update = (msg.params && (msg.params.update || msg.params)) || {};
  const kind = update.sessionUpdate || update.session_update || '';
  return kind === 'agent_message_chunk';
}

function getChunkContent(msg) {
  const update = msg.params && msg.params.update ? msg.params.update : (msg.params || {});
  return update.content;
}

function setChunkText(msg, text) {
  const clone = JSON.parse(JSON.stringify(msg));
  const update = clone.params.update || clone.params;
  const content = update.content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    if (content.type === 'text' || content.text != null) {
      content.type = 'text';
      content.text = text;
    }
  } else if (Array.isArray(content)) {
    let filled = false;
    for (const item of content) {
      if (item && item.type === 'text') {
        item.text = filled ? '' : text;
        filled = true;
      }
    }
    if (!filled) content.push({ type: 'text', text });
  } else {
    update.content = { type: 'text', text };
  }
  return clone;
}

function extractTextFromContent(content) {
  if (content == null) return null;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && c.type === 'text' ? String(c.text || '') : '')).join('');
  }
  if (typeof content === 'object' && (content.type === 'text' || content.text != null)) {
    return String(content.text || '');
  }
  return null;
}

function createNdjsonFramer(onLine) {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buf = Buffer.concat([buf, incoming]);
      while (true) {
        const idx = buf.indexOf(0x0a);
        if (idx < 0) break;
        const lineBuf = buf.subarray(0, idx);
        buf = buf.subarray(idx + 1);
        onLine(lineBuf.toString('utf8'), lineBuf);
      }
    },
    flush() {
      if (buf.length) {
        const lineBuf = buf;
        buf = Buffer.alloc(0);
        onLine(lineBuf.toString('utf8'), lineBuf);
      }
    },
  };
}

function writeLine(stream, objOrText) {
  const line = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText);
  stream.write(line.endsWith('\n') ? line : `${line}\n`);
}

/**
 * Run stdio proxy process. Returns Promise<exitCode>.
 */
function runProxy(options = {}) {
  const parsed = options.parsedArgs || parseProxyArgs(options.argv || process.argv.slice(2));
  const ccRemotePath = parsed.ccRemote || (typeof acpBridge.resolveCcRemotePath === 'function'
    ? acpBridge.resolveCcRemotePath()
    : '') || '';
  if (!ccRemotePath) {
    process.stderr.write('acp-stdio-proxy: missing --cc-remote / cc-remote.exe\n');
    return Promise.resolve(1);
  }

  const mountsPath = parsed.mountsPath || acpBridge.mountsFilePath();
  const prefsPath = parsed.prefsPath || '';
  const resolver = createPathResolver({
    mountsPath,
    prefsPath,
    cwd: process.cwd(),
    existsSync: options.existsSync,
    readFileSync: options.readFileSync,
    realpathSync: options.realpathSync,
    statSync: options.statSync,
  });
  const mediaBaseUrl = resolveMediaBaseUrl({
    mediaBaseUrl: options.mediaBaseUrl || parsed.mediaBaseUrl,
    argv: [],
  });
  const rewriter = createStreamRewriter({
    resolve: (url, ctx) => resolver.resolve(url, ctx),
    cwd: process.cwd(),
    mediaBaseUrl,
  });

  const pendingReqCwd = new Map(); // rpc id -> cwd
  const sessionCwd = new Map(); // sessionId -> cwd
  let lastKnownCwd = process.cwd();

  const child = (options.spawnImpl || spawn)(ccRemotePath, parsed.forwardArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: options.env || process.env,
  });

  let closing = false;
  const finish = (code) => {
    if (closing) return;
    closing = true;
    // flush pending rewrites as agent_message_chunk if needed — already handled on close
    if (typeof options.onExit === 'function') options.onExit(code);
  };

  child.stderr.on('data', (chunk) => {
    try { process.stderr.write(chunk); } catch { /* ignore */ }
  });

  const uplink = createNdjsonFramer((line) => {
    if (!line) {
      child.stdin.write('\n');
      return;
    }
    let msg = null;
    try { msg = JSON.parse(line); } catch { msg = null; }
    if (msg && typeof msg === 'object') {
      if (msg.method === 'session/new' && msg.id != null) {
        const cwd = msg.params && msg.params.cwd ? String(msg.params.cwd) : lastKnownCwd;
        pendingReqCwd.set(String(msg.id), cwd);
        lastKnownCwd = cwd;
        resolver.setCwd(cwd);
      } else if ((msg.method === 'session/load' || msg.method === 'session/resume') && msg.params) {
        const sid = String(msg.params.sessionId || msg.params.session_id || '');
        const cwd = msg.params.cwd ? String(msg.params.cwd) : '';
        if (sid && cwd) {
          sessionCwd.set(sid, cwd);
          lastKnownCwd = cwd;
          resolver.setCwd(cwd);
          rewriter.setSessionCwd(sid, cwd);
        }
      }
    }
    // Always forward original uplink bytes as text line — never rewrite
    child.stdin.write(line.endsWith('\n') ? line : `${line}\n`);
  });

  function cwdForSession(sid) {
    if (sid && sessionCwd.has(sid)) return sessionCwd.get(sid);
    return lastKnownCwd || process.cwd();
  }

  function emitFlushChunks(sid) {
    const text = rewriter.flush(sid);
    if (!text) return;
    const fake = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        },
      },
    };
    writeLine(process.stdout, fake);
  }

  const downlink = createNdjsonFramer((line) => {
    if (!line) {
      writeLine(process.stdout, '');
      return;
    }
    let msg = null;
    try { msg = JSON.parse(line); } catch {
      writeLine(process.stdout, line);
      return;
    }

    // Map session/new response
    if (msg && msg.id != null && msg.result && msg.result.sessionId) {
      const key = String(msg.id);
      if (pendingReqCwd.has(key)) {
        const cwd = pendingReqCwd.get(key);
        pendingReqCwd.delete(key);
        const sid = String(msg.result.sessionId);
        sessionCwd.set(sid, cwd);
        lastKnownCwd = cwd;
        resolver.setCwd(cwd);
        rewriter.setSessionCwd(sid, cwd);
      }
      writeLine(process.stdout, msg);
      return;
    }

    if (!isAgentMessageChunk(msg)) {
      // Flush pending text before non-chunk messages (tool_call / usage / prompt response).
      // Known sessionId → flush that session; missing sessionId → flush ALL pending buffers
      // (covers empty-key chunks and multi-session leftovers).
      const sid = sessionIdOf(msg);
      if (sid) {
        emitFlushChunks(sid);
      } else {
        for (const [id, text] of rewriter.flushAll()) {
          writeLine(process.stdout, {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
            },
          });
        }
      }
      writeLine(process.stdout, msg);
      return;
    }

    const sid = sessionIdOf(msg);
    const cwd = cwdForSession(sid);
    resolver.setCwd(cwd);
    rewriter.setSessionCwd(sid, cwd);
    const content = getChunkContent(msg);
    const text = extractTextFromContent(content);
    if (text == null) {
      writeLine(process.stdout, msg);
      return;
    }
    const pieces = rewriter.feedText(sid, text);
    if (!pieces.length) return;
    for (const piece of pieces) {
      writeLine(process.stdout, setChunkText(msg, piece));
    }
  });

  process.stdin.on('data', (chunk) => uplink.push(chunk));
  process.stdin.on('end', () => {
    uplink.flush();
    try { child.stdin.end(); } catch { /* ignore */ }
  });
  process.stdin.on('close', () => {
    try { child.stdin.end(); } catch { /* ignore */ }
  });

  child.stdout.on('data', (chunk) => downlink.push(chunk));
  child.stdout.on('end', () => {
    downlink.flush();
    for (const [id, text] of rewriter.flushAll()) {
      writeLine(process.stdout, {
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        },
      });
    }
  });

  const forwardSignal = (sig) => {
    try { child.kill(sig); } catch { /* ignore */ }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  return new Promise((resolve) => {
    child.on('error', (err) => {
      try { process.stderr.write(`acp-stdio-proxy spawn error: ${err && err.message ? err.message : err}\n`); } catch { /* */ }
      finish(1);
      resolve(1);
    });
    child.on('close', (code, signal) => {
      const exitCode = signal ? 1 : (code == null ? 0 : code);
      finish(exitCode);
      resolve(exitCode);
    });
  });
}

module.exports = {
  parseProxyArgs,
  formatPathForAionUi,
  classifyMediaKind,
  resolveMediaBaseUrl,
  buildMediaPlayerUrl,
  DEFAULT_MEDIA_BASE_URL,
  createPathResolver,
  createStreamRewriter,
  rewriteMarkdownUrls,
  runProxy,
  // test helpers
  incompleteHoldIndex,
  isAgentMessageChunk,
  extractTextFromContent,
  setChunkText,
  createNdjsonFramer,
};

if (require.main === module) {
  runProxy({ argv: process.argv.slice(2) }).then((code) => {
    process.exit(code);
  });
}

