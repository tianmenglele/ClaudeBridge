'use strict';
/**
 * Cross-device CloudCLI media auth helpers.
 * Cookie __takt_media_ok proves the browser completed CloudCLI login on this proxy.
 * Header X-Takt-Media-Bridge-Token authenticates the VPS→local media tunnel hop.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const COOKIE_NAME = '__takt_media_ok';
const BRIDGE_HEADER = 'x-takt-media-bridge-token';
const TTL_MS = 12 * 60 * 60 * 1000;

function taktHome() {
  const explicit = String(process.env.CLAUDEBRIDGE_HOME || process.env.TAKT_HOME || '').trim();
  if (explicit) return path.resolve(explicit);
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const nextDir = path.join(home, '.claudebridge');
  if (fs.existsSync(nextDir)) return path.resolve(nextDir);
  const legacyDir = path.join(home, '.takt-ai');
  if (fs.existsSync(legacyDir)) return path.resolve(legacyDir);
  return path.resolve(nextDir);
}

function secretPath() {
  return path.join(taktHome(), 'media-auth-secret');
}

function getOrCreateSecret() {
  const p = secretPath();
  try {
    if (fs.existsSync(p)) {
      const s = fs.readFileSync(p, 'utf8').trim();
      if (s.length >= 32) return s;
    }
  } catch { /* */ }
  const s = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, s + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch { /* */ }
  return s;
}

function signPayload(payload) {
  const secret = getOrCreateSecret();
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function mintCookieValue() {
  const exp = Date.now() + TTL_MS;
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = `v1.${exp}.${nonce}`;
  return `${payload}.${signPayload(payload)}`;
}

function verifyCookieValue(raw) {
  const v = String(raw || '').trim();
  const parts = v.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const payload = parts.slice(0, 3).join('.');
  const sig = parts[3];
  const expect = signPayload(payload);
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false;
  } catch {
    return false;
  }
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  return true;
}

function parseCookieHeader(cookieHeader) {
  const out = Object.create(null);
  String(cookieHeader || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const val = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(val);
  });
  return out;
}

function hasValidMediaCookie(req) {
  const cookies = parseCookieHeader(req && req.headers && req.headers.cookie);
  return verifyCookieValue(cookies[COOKIE_NAME]);
}

function buildSetCookie({ secure } = {}) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(mintCookieValue())}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(TTL_MS / 1000)}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function appendMediaOkCookie(res, { secure } = {}) {
  const line = buildSetCookie({ secure: !!secure });
  if (typeof res.appendHeader === 'function') {
    res.appendHeader('Set-Cookie', line);
  } else {
    const prev = res.getHeader && res.getHeader('Set-Cookie');
    if (!prev) res.setHeader('Set-Cookie', line);
    else if (Array.isArray(prev)) res.setHeader('Set-Cookie', prev.concat(line));
    else res.setHeader('Set-Cookie', [prev, line]);
  }
}

function peerAddress(req) {
  let addr = String((req && req.socket && req.socket.remoteAddress) || '');
  if (addr.startsWith('::ffff:')) addr = addr.slice(7);
  return addr;
}

function isLoopbackIp(ip) {
  const a = String(ip || '');
  return a === '127.0.0.1' || a === '::1' || a === '0:0:0:0:0:0:0:1';
}

function isPrivateLanIpv4(ip) {
  const m = String(ip || '').match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function isTailscaleIpv4(ip) {
  const m = String(ip || '').match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 100 && b >= 64 && b <= 127;
}

function isTrustedLanOrTailscale(ip) {
  return isPrivateLanIpv4(ip) || isTailscaleIpv4(ip);
}

function hasValidBridgeToken(req, expectedToken) {
  if (!expectedToken) return false;
  const got = String((req && req.headers && (req.headers[BRIDGE_HEADER] || req.headers['X-Takt-Media-Bridge-Token'])) || '');
  if (!got || got.length !== String(expectedToken).length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(String(expectedToken)));
  } catch {
    return false;
  }
}

/** Stable local HMAC token for AionUi renderer → loopback raw media (stream kinds only). */
function getAionUiMediaToken() {
  return signPayload('aionui-local-media-v1');
}

function verifyAionUiMediaToken(tok) {
  const got = String(tok || '');
  if (!got) return false;
  const expect = getAionUiMediaToken();
  if (!expect || got.length !== expect.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expect));
  } catch {
    return false;
  }
}

function pathOnly(urlPath) {
  const s = String(urlPath || '');
  const q = s.indexOf('?');
  return q >= 0 ? s.slice(0, q) : s;
}

/** Classic CloudCLI login probes (+ /api/auth/status). */
function isAuthProbePath(urlPath) {
  return /^\/api\/(user|projects|auth\/status)$/i.test(pathOnly(urlPath));
}

function hasBearerAuth(req) {
  return /^Bearer\s+\S+/i.test(String((req && req.headers && req.headers.authorization) || ''));
}

/**
 * Mint __takt_media_ok when CloudCLI auth clearly succeeded:
 * - /api/user or /api/projects → 200
 * - /api/auth/status → 200 and body.isAuthenticated / authenticated === true
 * - any /api/* with Authorization: Bearer … and upstream 200 (JWT refresh path)
 */
function shouldMintMediaCookie(req, urlPath, statusCode, bodyBuf) {
  if ((statusCode || 0) !== 200) return false;
  const p = pathOnly(urlPath);
  if (/^\/api\/(user|projects)$/i.test(p)) return true;
  if (/^\/api\/auth\/status$/i.test(p)) {
    try {
      const raw = Buffer.isBuffer(bodyBuf) ? bodyBuf.toString('utf8') : String(bodyBuf || '');
      const j = JSON.parse(raw);
      return !!(j && (j.isAuthenticated === true || j.authenticated === true));
    } catch {
      return false;
    }
  }
  if (/^\/api\//i.test(p) && hasBearerAuth(req)) return true;
  return false;
}

module.exports = {
  COOKIE_NAME,
  BRIDGE_HEADER,
  getOrCreateSecret,
  mintCookieValue,
  verifyCookieValue,
  hasValidMediaCookie,
  buildSetCookie,
  appendMediaOkCookie,
  peerAddress,
  isLoopbackIp,
  isPrivateLanIpv4,
  isTailscaleIpv4,
  isTrustedLanOrTailscale,
  hasValidBridgeToken,
  getAionUiMediaToken,
  verifyAionUiMediaToken,
  isAuthProbePath,
  hasBearerAuth,
  shouldMintMediaCookie,
  pathOnly,
  signPayload,
};
