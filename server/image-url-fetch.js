'use strict';
/**
 * 远程图片安全拉取工具：带协议/SSRF/大小/超时/魔数校验，供 AionUi 网页拖图与粘贴共用。
 */
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const path = require('node:path');

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_MAX_REDIRECTS = 4;

/**
 * 依据文件头魔数识别图片类型，不信任响应后缀或 Content-Type。
 */
function sniffImageMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (
    buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47
    && buf[4] === 0x0d
    && buf[5] === 0x0a
    && buf[6] === 0x1a
    && buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (
    buf.length >= 6
    && buf[0] === 0x47
    && buf[1] === 0x49
    && buf[2] === 0x46
    && buf[3] === 0x38
    && (buf[4] === 0x37 || buf[4] === 0x39)
    && buf[5] === 0x61
  ) {
    return { mime: 'image/gif', ext: '.gif' };
  }
  if (
    buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' };
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mime: 'image/bmp', ext: '.bmp' };
  }
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return { mime: 'image/x-icon', ext: '.ico' };
  }
  if (
    buf.length >= 12
    && buf.toString('ascii', 4, 8) === 'ftyp'
    && /^(?:avif|avis|heic|heix|mif1)$/i.test(buf.toString('ascii', 8, 12))
  ) {
    const brand = buf.toString('ascii', 8, 12).toLowerCase();
    return brand.startsWith('he')
      ? { mime: 'image/heic', ext: '.heic' }
      : { mime: 'image/avif', ext: '.avif' };
  }
  if (
    (buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00)
    || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)
  ) {
    return { mime: 'image/tiff', ext: '.tif' };
  }
  const headText = buf.subarray(0, Math.min(buf.length, 512)).toString('utf8').trimStart();
  if (/^(?:<\?xml\b[^>]*>\s*)?(?:<!DOCTYPE\s+svg\b[^>]*>\s*)?<svg\b/i.test(headText)) {
    return { mime: 'image/svg+xml', ext: '.svg' };
  }
  return null;
}

function isBlockedIpv4(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return true;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  if (!Number.isInteger(a) || !Number.isInteger(b)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

/**
 * 判断 IP 是否属于回环、内网、链路本地或保留地址（防 SSRF）。
 */
function isBlockedIp(rawIp) {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!ip) return true;
  const v = net.isIP(ip);
  if (v === 4) return isBlockedIpv4(ip);
  if (v === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('::ffff:')) {
      const tail = ip.slice('::ffff:'.length);
      if (net.isIP(tail) === 4) return isBlockedIpv4(tail);
      const hexParts = tail.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const v4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isBlockedIpv4(v4);
        }
      }
      return true;
    }
    if (ip.startsWith('fe80:') || ip.startsWith('fec0:')) return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
    if (ip.startsWith('ff')) return true;
    return false;
  }
  return true;
}

async function resolveSafeTarget(urlObj, allowLoopbackForTest) {
  if (!urlObj || (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:')) {
    return { ok: false, status: 400, error: 'UNSUPPORTED_PROTOCOL' };
  }
  const host = String(urlObj.hostname || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return { ok: false, status: 400, error: 'MISSING_HOST' };
  if (!allowLoopbackForTest && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))) {
    return { ok: false, status: 403, error: 'SSRF_BLOCKED_HOST' };
  }
  if (net.isIP(host)) {
    if (!allowLoopbackForTest && isBlockedIp(host)) {
      return { ok: false, status: 403, error: 'SSRF_BLOCKED_IP' };
    }
    return { ok: true, hostname: host, address: host, family: net.isIP(host) };
  }
  try {
    const records = await dns.promises.lookup(host, { all: true, verbatim: true });
    if (!Array.isArray(records) || !records.length) {
      return { ok: false, status: 502, error: 'DNS_EMPTY' };
    }
    if (!allowLoopbackForTest) {
      for (const rec of records) {
        if (isBlockedIp(rec && rec.address)) {
          return { ok: false, status: 403, error: 'SSRF_BLOCKED_IP' };
        }
      }
    }
    return { ok: true, hostname: host, address: records[0].address, family: records[0].family || net.isIP(records[0].address) };
  } catch (err) {
    return { ok: false, status: 502, error: err && err.message ? `DNS_FAILED: ${err.message}` : 'DNS_FAILED' };
  }
}

function buildImageFileName(urlObj, ext) {
  try {
    const seg = path.posix.basename(decodeURIComponent(urlObj.pathname || '')).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_');
    const clean = seg && seg !== '/' && seg !== '.' ? seg : 'web_image';
    const curExt = path.posix.extname(clean).toLowerCase();
    const base = curExt ? clean.slice(0, -curExt.length) : clean;
    return `${(base || 'web_image').slice(0, 64)}${ext || '.png'}`;
  } catch {
    return `web_image_${Date.now()}${ext || '.png'}`;
  }
}

function requestSingleHop(urlObj, resolved, referer, maxBytes, timeoutMs) {
  return new Promise((resolve) => {
    const mod = urlObj.protocol === 'https:' ? https : http;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      'Accept-Encoding': 'identity',
    };
    if (referer && /^https?:\/\//i.test(referer)) {
      headers.Referer = referer;
    }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const port = urlObj.port ? Number(urlObj.port) : (urlObj.protocol === 'https:' ? 443 : 80);
    const req = mod.request({
      hostname: resolved.address,
      port,
      path: `${urlObj.pathname || '/'}${urlObj.search || ''}`,
      method: 'GET',
      headers: { ...headers, Host: urlObj.host },
      servername: net.isIP(resolved.hostname) ? undefined : resolved.hostname,
      timeout: timeoutMs,
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers && res.headers.location) {
        res.resume();
        finish({ redirect: String(res.headers.location) });
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        finish({ ok: false, status: code === 404 ? 404 : 502, error: `UPSTREAM_HTTP_${code}` });
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (d) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.from(d);
        total += b.length;
        if (total > maxBytes) {
          try { req.destroy(); } catch { /* ignore */ }
          finish({ ok: false, status: 413, error: 'IMAGE_TOO_LARGE' });
          return;
        }
        chunks.push(b);
      });
      res.on('end', () => finish({ ok: true, buffer: Buffer.concat(chunks) }));
      res.on('error', (err) => finish({ ok: false, status: 502, error: err && err.message ? err.message : 'STREAM_ERROR' }));
    });
    req.on('timeout', () => {
      try { req.destroy(new Error('TIMEOUT')); } catch { /* ignore */ }
      finish({ ok: false, status: 504, error: 'FETCH_TIMEOUT' });
    });
    req.on('error', (err) => finish({ ok: false, status: 502, error: err && err.message ? err.message : 'FETCH_ERROR' }));
    req.end();
  });
}

/**
 * 安全下载远程 HTTP/HTTPS 图片并校验证明为真实图片字节流。
 */
async function fetchRemoteImage(rawUrl, opts = {}) {
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : DEFAULT_MAX_BYTES;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const maxRedirects = Number.isInteger(opts.maxRedirects) ? opts.maxRedirects : DEFAULT_MAX_REDIRECTS;
  const allowLoopbackForTest = opts.allowLoopbackForTest === true;
  const referer = typeof opts.referer === 'string' ? opts.referer.trim() : '';

  let currentUrl;
  try {
    currentUrl = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, status: 400, error: 'INVALID_URL' };
  }

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const resolved = await resolveSafeTarget(currentUrl, allowLoopbackForTest);
    if (!resolved.ok) return resolved;

    const hopRes = await requestSingleHop(currentUrl, resolved, referer, maxBytes, timeoutMs);
    if (hopRes.redirect) {
      if (hop >= maxRedirects) return { ok: false, status: 502, error: 'TOO_MANY_REDIRECTS' };
      try {
        currentUrl = new URL(hopRes.redirect, currentUrl);
      } catch {
        return { ok: false, status: 502, error: 'INVALID_REDIRECT_URL' };
      }
      continue;
    }
    if (!hopRes.ok) return hopRes;

    const magic = sniffImageMagic(hopRes.buffer);
    if (!magic) {
      return { ok: false, status: 415, error: 'NOT_A_VALID_IMAGE' };
    }
    return {
      ok: true,
      buffer: hopRes.buffer,
      mime: magic.mime,
      ext: magic.ext,
      fileName: buildImageFileName(currentUrl, magic.ext),
    };
  }
  return { ok: false, status: 502, error: 'TOO_MANY_REDIRECTS' };
}

module.exports = {
  sniffImageMagic,
  isBlockedIp,
  fetchRemoteImage,
  DEFAULT_MAX_BYTES,
};
