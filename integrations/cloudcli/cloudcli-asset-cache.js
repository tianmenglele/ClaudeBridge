'use strict';
/**
 * In-memory cache for CloudCLI hashed build assets (/assets/name-HASH.ext).
 * Upstream sits behind an SSH tunnel and does not compress, so the 3.7MB main
 * bundle can take several seconds per fetch; hashed names never change content.
 */
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const HASHED_ASSET_RE = /^\/assets\/[\w.\-]+-[A-Za-z0-9_\-]{6,}\.(?:js|mjs|css|woff2?|ttf|svg|png|jpe?g|webp|wasm)$/;
const KEEP_HEADERS = ['content-type', 'cache-control', 'etag', 'last-modified', 'content-encoding', 'x-takt-live-patch'];

const entries = new Map();
let totalBytes = 0;

function cacheable(urlPath, headers) {
  if (!HASHED_ASSET_RE.test(String(urlPath || ''))) return false;
  const h = headers || {};
  if (h['set-cookie']) return false;
  const len = Number(h['content-length']);
  return !(Number.isFinite(len) && len > MAX_ENTRY_BYTES);
}

function put(urlPath, headers, body) {
  if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_ENTRY_BYTES) return;
  const len = Number(headers && headers['content-length']);
  if (Number.isFinite(len) && len !== body.length) return;
  if (entries.has(urlPath)) return;
  const kept = {};
  for (const k of KEEP_HEADERS) {
    if (headers && headers[k] != null) kept[k] = headers[k];
  }
  entries.set(urlPath, { headers: kept, body });
  totalBytes += body.length;
  while (totalBytes > MAX_TOTAL_BYTES && entries.size > 0) {
    const [oldKey, old] = entries.entries().next().value;
    entries.delete(oldKey);
    totalBytes -= old.body.length;
  }
}

function serve(urlPath, res) {
  const hit = entries.get(String(urlPath || ''));
  if (!hit) return false;
  res.writeHead(200, { ...hit.headers, 'content-length': hit.body.length, 'x-takt-asset-cache': 'hit' });
  res.end(hit.body);
  return true;
}

module.exports = { cacheable, put, serve, MAX_ENTRY_BYTES, _entries: entries };
