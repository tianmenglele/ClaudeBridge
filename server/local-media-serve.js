'use strict';
/**
 * Loopback-only local media for CloudCLI chat inline preview.
 * 100% local: never uploads to VPS; never serves outside authorized roots / .ssh.
 */
const fs = require('fs');
const path = require('path');
const privacy = require('../mcp-server/privacy-shield');

const MEDIA_EXT = {
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.jfif': { kind: 'image', mime: 'image/jpeg' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.bmp': { kind: 'image', mime: 'image/bmp' },
  '.svg': { kind: 'image', mime: 'image/svg+xml' },
  '.avif': { kind: 'image', mime: 'image/avif' },
  '.ico': { kind: 'image', mime: 'image/x-icon' },
  '.tif': { kind: 'image', mime: 'image/tiff' },
  '.tiff': { kind: 'image', mime: 'image/tiff' },
  '.mp3': { kind: 'audio', mime: 'audio/mpeg' },
  '.wav': { kind: 'audio', mime: 'audio/wav' },
  '.ogg': { kind: 'audio', mime: 'audio/ogg' },
  '.opus': { kind: 'audio', mime: 'audio/ogg' },
  '.flac': { kind: 'audio', mime: 'audio/flac' },
  '.m4a': { kind: 'audio', mime: 'audio/mp4' },
  '.aac': { kind: 'audio', mime: 'audio/aac' },
  '.wma': { kind: 'audio', mime: 'audio/x-ms-wma' },
  '.amr': { kind: 'audio', mime: 'audio/amr' },
  '.aiff': { kind: 'audio', mime: 'audio/aiff' },
  '.aif': { kind: 'audio', mime: 'audio/aiff' },
  '.mid': { kind: 'audio', mime: 'audio/midi' },
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.webm': { kind: 'video', mime: 'video/webm' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.mkv': { kind: 'video', mime: 'video/x-matroska' },
  '.avi': { kind: 'video', mime: 'video/x-msvideo' },
  '.m4v': { kind: 'video', mime: 'video/x-m4v' },
  '.ogv': { kind: 'video', mime: 'video/ogg' },
  '.wmv': { kind: 'video', mime: 'video/x-ms-wmv' },
  '.flv': { kind: 'video', mime: 'video/x-flv' },
  '.3gp': { kind: 'video', mime: 'video/3gpp' },
  '.ts': { kind: 'video', mime: 'video/mp2t' },
  '.html': { kind: 'html', mime: 'text/html; charset=utf-8' },
  '.htm': { kind: 'html', mime: 'text/html; charset=utf-8' },
  '.md': { kind: 'markdown', mime: 'text/markdown; charset=utf-8' },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
};

function mediaInfoFromPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MEDIA_EXT[ext] || null;
}

function hasForbiddenSegment(p) {
  const n = String(p || '').replace(/\\/g, '/');
  if (n.includes('\0')) return true;
  if (/(^|\/)\.\.(\/|$)/.test(n)) return true;
  if (/(^|\/)\.ssh(\/|$)/i.test(n)) return true;
  // NTFS alternate data streams (frame.png:hidden) / device-namespace prefixes.
  if (n.replace(/^[A-Za-z]:/, '').includes(':')) return true;
  if (/^\/\/[?.]\//.test(n)) return true;
  return false;
}

function isPathWithinRoot(candidate, root) {
  return privacy.isPathWithinRoot(candidate, root);
}

function getUiPrefs() {
  try {
    return require('./ui-prefs');
  } catch {
    return null;
  }
}

let rootsProviderOverride = null;

/** Test hook: replace the authorized-roots source (pass null to restore ui-prefs). */
function setRootsProvider(fn) {
  rootsProviderOverride = typeof fn === 'function' ? fn : null;
}

function listAuthorizedRoots() {
  if (rootsProviderOverride) return rootsProviderOverride() || [];
  const uiPrefs = getUiPrefs();
  const getActive = () => {
    try {
      if (uiPrefs && typeof uiPrefs.load === 'function') {
        const p = uiPrefs.load();
        if (p && p.workDir) return path.resolve(String(p.workDir));
      }
    } catch { /* */ }
    return process.cwd();
  };
  return privacy.buildAuthorizedRoots(uiPrefs, getActive, { force: true });
}

function findRelativeInRoots(relRaw, roots) {
  const rel = String(relRaw || '').replace(/^[/\\]+/, '').replace(/\\/g, '/');
  if (!rel || hasForbiddenSegment(rel)) return null;
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((p) => p === '..' || p === '.')) return null;

  for (const r of roots) {
    if (!r || !r.rawPath) continue;
    const direct = path.resolve(r.rawPath, ...parts);
    if (isPathWithinRoot(direct, r.rawPath) && fs.existsSync(direct) && fs.statSync(direct).isFile()) {
      return { abs: direct, root: r };
    }
    // One-level project subfolders under the authorized root (e.g. D:\Projects\my-app\sub\tests\...)
    try {
      const kids = fs.readdirSync(r.rawPath, { withFileTypes: true });
      for (const ent of kids) {
        if (!ent.isDirectory()) continue;
        if (ent.name === '.' || ent.name === '..' || ent.name === '.ssh') continue;
        const childRoot = path.join(r.rawPath, ent.name);
        const cand = path.resolve(childRoot, ...parts);
        if (isPathWithinRoot(cand, r.rawPath) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return { abs: cand, root: r };
        }
      }
    } catch { /* */ }
  }
  return null;
}

/**
 * @returns {{ ok: true, abs: string, virtualPath: string, kind: string, mime: string, name: string, size: number }
 *   | { ok: false, error: string, status?: number }}
 */
function resolveLocalMediaPath(rawPath) {
  const raw = String(rawPath || '').trim();
  if (!raw) return { ok: false, error: 'missing path', status: 400 };
  if (hasForbiddenSegment(raw)) return { ok: false, error: 'forbidden path', status: 403 };

  const roots = listAuthorizedRoots();
  if (!roots.length) return { ok: false, error: 'no authorized roots', status: 403 };

  let abs = null;
  const norm = raw.replace(/\\/g, '/');
  try {
    const virt = privacy.parseVirtualInput(norm, roots, roots[0].rawPath);
    if (virt && virt.candidate) {
      abs = path.resolve(virt.candidate);
    }
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : 'virtual path error', status: 403 };
  }

  if (!abs) {
    if (/^[A-Za-z]:[\\/]/.test(raw) || path.isAbsolute(raw)) {
      abs = path.resolve(raw);
    } else {
      const hit = findRelativeInRoots(norm, roots);
      if (hit) abs = hit.abs;
    }
  }

  if (!abs) return { ok: false, error: 'not found', status: 404 };
  if (hasForbiddenSegment(abs)) return { ok: false, error: 'forbidden path', status: 403 };

  const allowed = roots.some((r) => isPathWithinRoot(abs, r.rawPath) || isPathWithinRoot(abs, r.realPath));
  if (!allowed) return { ok: false, error: 'outside sandbox', status: 403 };

  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return { ok: false, error: 'not found', status: 404 };
  }
  if (!st.isFile()) return { ok: false, error: 'not a file', status: 404 };

  let real = abs;
  try { real = fs.realpathSync(abs); } catch { real = abs; }
  if (hasForbiddenSegment(real)) return { ok: false, error: 'forbidden path', status: 403 };
  const realOk = roots.some((r) => isPathWithinRoot(real, r.rawPath) || isPathWithinRoot(real, r.realPath));
  if (!realOk) return { ok: false, error: 'outside sandbox', status: 403 };

  const info = mediaInfoFromPath(abs);
  if (!info) return { ok: false, error: 'unsupported media type', status: 415 };

  const virtualPath = privacy.toVirtualPath(abs, roots);
  return {
    ok: true,
    abs,
    virtualPath,
    kind: info.kind,
    mime: info.mime,
    name: path.basename(abs),
    size: st.size,
  };
}

function metaPayload(resolved) {
  if (!resolved || !resolved.ok) {
    return {
      exists: false,
      error: (resolved && resolved.error) || 'error',
    };
  }
  return {
    exists: true,
    kind: resolved.kind,
    name: resolved.name,
    size: resolved.size,
    mime: resolved.mime,
    virtualPath: resolved.virtualPath,
  };
}

function parseRange(rangeHeader, size) {
  const m = String(rangeHeader || '').match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start == null && end == null) return null;
  if (start == null) {
    const suffix = end;
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    if (!Number.isFinite(start) || start < 0) return null;
    if (end == null || !Number.isFinite(end)) end = size - 1;
    if (end >= size) end = size - 1;
    if (start > end) return null;
  }
  return { start, end };
}

const HTML_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src 'none'",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  // Opaque origin even when opened in a new tab: page scripts cannot touch CloudCLI storage/cookies.
  'sandbox allow-scripts',
].join('; ');

const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

function pipeFile(res, abs, range) {
  const stream = fs.createReadStream(abs, range || undefined);
  stream.on('error', () => {
    try { res.destroy(); } catch { /* ignore */ }
  });
  res.on('close', () => {
    try { stream.destroy(); } catch { /* ignore */ }
  });
  stream.pipe(res);
}

function sendMediaMeta(res, rawPath) {
  const resolved = resolveLocalMediaPath(rawPath);
  const body = Buffer.from(JSON.stringify(metaPayload(resolved.ok ? resolved : { ok: false, error: resolved.error })), 'utf8');
  // meta: 200 with exists:false for missing/unsupported; forbidden/bad request still 403/400
  const code = (!resolved.ok && (resolved.status === 403 || resolved.status === 400)) ? resolved.status : 200;
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function sendMediaRaw(req, res, rawPath) {
  const resolved = resolveLocalMediaPath(rawPath);
  if (!resolved.ok) {
    const status = resolved.status || 404;
    const body = Buffer.from(JSON.stringify({ ok: false, error: resolved.error }), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
    return;
  }

  const headers = {
    'Content-Type': resolved.mime,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  };
  if (resolved.kind === 'html') {
    headers['Content-Security-Policy'] = HTML_CSP;
  } else if (resolved.mime === 'image/svg+xml') {
    headers['Content-Security-Policy'] = SVG_CSP;
  }

  const size = resolved.size;
  const rangeHeader = req.headers && req.headers.range;
  if (rangeHeader && resolved.kind !== 'html' && resolved.kind !== 'markdown') {
    const range = parseRange(rangeHeader, size);
    if (!range) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
      res.end();
      return;
    }
    const { start, end } = range;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    pipeFile(res, resolved.abs, { start, end });
    return;
  }

  headers['Content-Length'] = size;
  res.writeHead(200, headers);
  pipeFile(res, resolved.abs, null);
}

module.exports = {
  MEDIA_EXT,
  resolveLocalMediaPath,
  metaPayload,
  sendMediaMeta,
  sendMediaRaw,
  parseRange,
  hasForbiddenSegment,
  setRootsProvider,
  HTML_CSP,
  SVG_CSP,
};
