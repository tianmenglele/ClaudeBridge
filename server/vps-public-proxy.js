'use strict';
/**
 * Runs ON THE VPS (uploaded by vps-public-direct.js). Zero dependencies.
 * https://0.0.0.0:<LISTEN_PORT>  →  CloudCLI 127.0.0.1:<UPSTREAM_PORT> (HTTP + WebSocket)
 * Local media paths  →  127.0.0.1:<MEDIA_PORT> (ssh -R tunnel back to the desktop :3080),
 * only for browsers holding a signed __takt_media_ok cookie (minted after CloudCLI auth succeeds).
 * Media is streamed through; nothing is written to disk here.
 */
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.TAKT_VPS_PROXY_DIR || __dirname;
const ENV_PATH = path.join(DIR, 'vps-public-proxy.env');

function loadEnv() {
  const out = {};
  try {
    String(fs.readFileSync(ENV_PATH, 'utf8')).split(/\r?\n/).forEach((line) => {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) out[m[1]] = m[2];
    });
  } catch { /* missing env → refuse below */ }
  return out;
}

const ENV = loadEnv();
// Secrets live only in this process after start; the 600 env file is removed.
if (!process.env.TAKT_VPS_PROXY_KEEP_ENV) {
  try { fs.unlinkSync(ENV_PATH); } catch { /* ignore */ }
}
const LISTEN_PORT = Number(ENV.LISTEN_PORT || 31443);
const UPSTREAM = Number(ENV.UPSTREAM_PORT || 3101);
const MEDIA_UP = Number(ENV.MEDIA_PORT || 18766);
const BRIDGE = String(ENV.BRIDGE_TOKEN || '');
const SECRET = String(ENV.COOKIE_SECRET || '');
const TLS_KEY = ENV.TLS_KEY || path.join(DIR, 'tls.key');
const TLS_CERT = ENV.TLS_CERT || path.join(DIR, 'tls.crt');
const COOKIE = '__takt_media_ok';
const TTL_MS = 12 * 3600 * 1000;
const CSP = "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src *; img-src * data: blob:; style-src * 'unsafe-inline'; font-src * data:; frame-src *; worker-src * blob:;";

if (BRIDGE.length < 32 || SECRET.length < 32) {
  console.error('vps-public-proxy: missing BRIDGE_TOKEN / COOKIE_SECRET');
  process.exit(2);
}

function hmac(payload) {
  return crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
}

function parseCookie(h) {
  const o = Object.create(null);
  String(h || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i <= 0) return;
    try { o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } catch { /* bad cookie */ }
  });
  return o;
}

function verifyCookie(v) {
  const parts = String(v || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return false;
  const expect = hmac(parts.slice(0, 3).join('.'));
  const a = Buffer.from(parts[3]);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  const exp = Number(parts[1]);
  return Number.isFinite(exp) && Date.now() <= exp;
}

function mintCookieLine() {
  const payload = 'v1.' + (Date.now() + TTL_MS) + '.' + crypto.randomBytes(8).toString('hex');
  return COOKIE + '=' + encodeURIComponent(payload + '.' + hmac(payload))
    + '; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=' + Math.floor(TTL_MS / 1000);
}

function pathOnly(u) {
  const s = String(u || '/');
  const q = s.indexOf('?');
  return q >= 0 ? s.slice(0, q) : s;
}

/** Media/quota UI scripts: public JS, no cookie needed (loaded before/after login). */
function isMediaUiPath(p) {
  return p === '/__takt/local-media.js'
    || p === '/__takt_local_media_ui.js'
    || p === '/__takt/quota-widget.js';
}

function isMediaDataPath(p) {
  return p === '/__takt_local_media__'
    || p === '/__takt/claude-usage'
    || p === '/__takt/reset-cards'
    || p === '/__takt/check-reset-cards'
    || p === '/__takt/claude-models-prefs';
}

function hasBearer(req) {
  return /^Bearer\s+\S+/i.test(String(req.headers.authorization || ''));
}

/**
 * Mint cookie after clear CloudCLI auth success:
 * /api/user|/api/projects → 200; /api/auth/status → isAuthenticated; any /api/* + Bearer → 200.
 */
function shouldMintCookie(req, p, status, bodyBuf) {
  if ((status || 0) !== 200) return false;
  if (/^\/api\/(user|projects)$/i.test(p)) return true;
  if (/^\/api\/auth\/status$/i.test(p)) {
    try {
      const j = JSON.parse(Buffer.isBuffer(bodyBuf) ? bodyBuf.toString('utf8') : String(bodyBuf || ''));
      return !!(j && (j.isAuthenticated === true || j.authenticated === true));
    } catch { return false; }
  }
  if (/^\/api\//i.test(p) && hasBearer(req)) return true;
  return false;
}

function needsAuthBody(p) {
  return /^\/api\/auth\/status$/i.test(p);
}

function hasLoginCookie(req) {
  return verifyCookie(parseCookie(req.headers.cookie)[COOKIE]);
}

function isCrossSite(req) {
  return String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site';
}

function inject(html) {
  const parts = [];
  if (html.indexOf('/__takt/quota-widget.js') < 0) {
    parts.push("<script defer src='/__takt/quota-widget.js'></script>");
  }
  if (html.indexOf('/__takt/local-media.js') < 0) {
    parts.push("<script defer src='/__takt/local-media.js'></script>");
  }
  if (!parts.length) return html;
  const tag = parts.join('');
  const i = html.lastIndexOf('</body>');
  return i >= 0 ? html.slice(0, i) + tag + html.slice(i) : html + tag;
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
  res.end(body);
}

function appendSetCookie(outHeaders, line) {
  const prev = outHeaders['set-cookie'];
  outHeaders['set-cookie'] = [].concat(prev || [], line);
}

function filterModelsViaBridge(rawBuf, cb) {
  let done = false;
  const finish = (buf) => {
    if (done) return;
    done = true;
    cb(buf);
  };
  try {
    const req2 = http.request(
      {
        host: '127.0.0.1',
        port: MEDIA_UP,
        path: '/__takt/claude-models/filter',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': rawBuf.length,
          'x-takt-media-bridge-token': BRIDGE,
        },
        agent: false,
        timeout: 2000,
      },
      (res2) => {
        const c2 = [];
        res2.on('data', (d) => c2.push(d));
        res2.on('end', () => {
          if ((res2.statusCode || 500) !== 200) return finish(rawBuf);
          const body = Buffer.concat(c2);
          try {
            const parsed = JSON.parse(body.toString('utf8'));
            if (parsed && (parsed.data || parsed.models)) return finish(body);
          } catch { /* fallback to upstream */ }
          finish(rawBuf);
        });
        res2.on('error', () => finish(rawBuf));
      }
    );
    req2.on('timeout', () => {
      try { req2.destroy(); } catch { /* */ }
      finish(rawBuf);
    });
    req2.on('error', () => finish(rawBuf));
    req2.end(rawBuf);
  } catch {
    finish(rawBuf);
  }
}

function proxy(req, res, port, toMedia) {
  const headers = Object.assign({}, req.headers);
  headers.host = '127.0.0.1:' + port;
  delete headers['proxy-connection'];
  delete headers['x-takt-media-bridge-token'];
  if (toMedia) {
    delete headers.cookie;
    delete headers.authorization;
    delete headers.origin;
    headers['x-takt-media-bridge-token'] = BRIDGE;
  } else {
    // Force identity so HTML inject never concatenates into gzip/br payloads.
    headers['accept-encoding'] = 'identity';
    delete headers['Accept-Encoding'];
  }
  const p = pathOnly(req.url);
  const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers, agent: false, timeout: 0 }, (upRes) => {
    const ct = String(upRes.headers['content-type'] || '').toLowerCase();
    const status = upRes.statusCode || 502;
    const outHeaders = Object.assign({}, upRes.headers);
    const isHtml = !toMedia && req.method === 'GET' && ct.indexOf('text/html') >= 0;
    const authBody = !toMedia && needsAuthBody(p) && status === 200;
    const isClaudeModels = !toMedia && req.method === 'GET' && status === 200 && /^\/api\/providers\/claude\/models(?:\?|$)/i.test(p) && ct.indexOf('application/json') >= 0;
    const mintEasy = !toMedia && !authBody && shouldMintCookie(req, p, status, null);

    if (mintEasy) appendSetCookie(outHeaders, mintCookieLine());

    if (toMedia || (!isHtml && !authBody && !isClaudeModels)) {
      res.writeHead(status, outHeaders);
      upRes.pipe(res);
      return;
    }

    const chunks = [];
    upRes.on('data', (c) => chunks.push(c));
    upRes.on('end', () => {
      const raw = Buffer.concat(chunks);
      if (authBody && shouldMintCookie(req, p, status, raw)) {
        appendSetCookie(outHeaders, mintCookieLine());
      }
      if (isClaudeModels) {
        filterModelsViaBridge(raw, (outBuf) => {
          delete outHeaders['content-encoding'];
          outHeaders['content-length'] = outBuf.length;
          res.writeHead(status, outHeaders);
          res.end(outBuf);
        });
        return;
      }
      if (isHtml) {
        const buf = Buffer.from(inject(raw.toString('utf8')), 'utf8');
        delete outHeaders['content-length'];
        delete outHeaders['content-encoding'];
        delete outHeaders['content-security-policy'];
        delete outHeaders['content-security-policy-report-only'];
        outHeaders['content-security-policy'] = CSP;
        outHeaders['content-length'] = buf.length;
        res.writeHead(status, outHeaders);
        res.end(buf);
        return;
      }
      delete outHeaders['content-encoding'];
      outHeaders['content-length'] = raw.length;
      res.writeHead(status, outHeaders);
      res.end(raw);
    });
    upRes.on('error', () => { try { res.destroy(); } catch { /* */ } });
  });
  up.on('error', () => {
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: toMedia ? 'local media tunnel offline' : 'cloudcli upstream offline' });
    else res.end();
  });
  req.pipe(up);
}

function handler(req, res) {
  const p = pathOnly(req.url);
  if (isMediaUiPath(p) || isMediaDataPath(p)) {
    const allowPost = p === '/__takt/claude-models-prefs' && req.method === 'POST';
    if (req.method !== 'GET' && req.method !== 'HEAD' && !allowPost) return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    if (isCrossSite(req)) return sendJson(res, 403, { ok: false, error: 'cross-site media denied' });
    if (isMediaDataPath(p) && !hasLoginCookie(req)) {
      const err = (p === '/__takt/claude-usage' || p === '/__takt/reset-cards' || p === '/__takt/check-reset-cards')
        ? { ok: false, error: 'login required for claude usage', resetCard: { checked: false, available: false, count: null, source: 'unknown', note: 'login required' } }
        : { ok: false, exists: false, error: 'login required for local media' };
      return sendJson(res, 403, err);
    }
    return proxy(req, res, MEDIA_UP, true);
  }
  return proxy(req, res, UPSTREAM, false);
}

function hardenWsSocket(sock) {
  if (!sock || typeof sock.setTimeout !== 'function') return;
  try { sock.setTimeout(0); } catch { /* */ }
  try { sock.setKeepAlive(true, 15000); } catch { /* */ }
  try { sock.setNoDelay(true); } catch { /* */ }
}

function onUpgrade(req, socket, head) {
  const p = pathOnly(req.url);
  if (isMediaUiPath(p) || isMediaDataPath(p)) { try { socket.destroy(); } catch { /* */ } return; }
  hardenWsSocket(socket);
  const up = net.connect(UPSTREAM, '127.0.0.1', () => {
    hardenWsSocket(up);
    try {
      const lines = [req.method + ' ' + req.url + ' HTTP/1.1'];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const hk = String(req.rawHeaders[i]);
        if (hk.toLowerCase() === 'host') lines.push('Host: 127.0.0.1:' + UPSTREAM);
        else if (hk.toLowerCase() !== 'x-takt-media-bridge-token') lines.push(hk + ': ' + req.rawHeaders[i + 1]);
      }
      lines.push('', '');
      up.write(lines.join('\r\n'));
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    } catch {
      try { socket.destroy(); } catch { /* */ }
      try { up.destroy(); } catch { /* */ }
    }
  });
  const fail = () => {
    try { socket.destroy(); } catch { /* */ }
    try { up.destroy(); } catch { /* */ }
  };
  up.on('error', fail);
  socket.on('error', fail);
  socket.on('timeout', () => { try { socket.setTimeout(0); } catch { /* */ } });
  up.on('timeout', () => { try { up.setTimeout(0); } catch { /* */ } });
}

const server = https.createServer({ key: fs.readFileSync(TLS_KEY), cert: fs.readFileSync(TLS_CERT) }, handler);
try { server.requestTimeout = 0; } catch { /* older Node */ }
try { server.keepAliveTimeout = 120000; } catch { /* */ }
try { server.headersTimeout = 125000; } catch { /* */ }
try { server.timeout = 0; } catch { /* */ }
server.on('upgrade', onUpgrade);
server.on('clientError', (_e, socket) => { try { socket.destroy(); } catch { /* */ } });
server.listen(LISTEN_PORT, ENV.LISTEN_HOST || '0.0.0.0', () => {
  console.log('takt-vps-public-proxy listening https://' + (ENV.LISTEN_HOST || '0.0.0.0') + ':' + LISTEN_PORT);
});
server.on('error', (e) => {
  console.error('takt-vps-public-proxy listen error: ' + (e && e.code ? e.code : e));
  process.exit(3);
});
