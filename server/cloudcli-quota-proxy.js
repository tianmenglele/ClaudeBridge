'use strict';
/**
 * Transparent loopback proxy in front of CloudCLI (AGPL).
 * Injects a TAKT quota widget into HTML pages; does NOT modify CloudCLI source.
 * Listens only on 127.0.0.1.
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

const WIDGET_FILE = path.join(__dirname, 'public', 'claudebridge-quota.js');
const LOCAL_MEDIA_UI_FILE = path.join(__dirname, 'public', 'claudebridge-local-media.js');
const localMedia = require('./local-media-serve');
const mediaAuth = require('./media-auth');

const SECRET_KEY_RE = /accessToken|refreshToken|idToken|clientSecret|password|authorization|apiKey|api_key|secretKey|privateKey/i;

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function scrubSecrets(value, depth) {
  if (depth > 8) return null;
  if (value == null) return value;
  if (Array.isArray(value)) return value.map((v) => scrubSecrets(v, depth + 1));
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) continue;
    out[k] = scrubSecrets(v, depth + 1);
  }
  return out;
}

function copyResponseHeaders(fromHeaders, toRes, { dropEncoding, dropLength, softenCsp }) {
  const hopByHop = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailers',
    'transfer-encoding',
    'upgrade',
  ]);
  for (const [rawKey, rawVal] of Object.entries(fromHeaders || {})) {
    const key = String(rawKey);
    const lower = key.toLowerCase();
    if (hopByHop.has(lower)) continue;
    if (dropEncoding && (lower === 'content-encoding' || lower === 'content-length')) continue;
    if (dropLength && lower === 'content-length') continue;
    if (softenCsp && (lower === 'content-security-policy' || lower === 'content-security-policy-report-only')) {
      continue;
    }
    if (lower === 'set-cookie') {
      const arr = Array.isArray(rawVal) ? rawVal : [rawVal];
      if (typeof toRes.appendHeader === 'function') {
        for (const c of arr) toRes.appendHeader('Set-Cookie', c);
      } else {
        toRes.setHeader('Set-Cookie', arr);
      }
      continue;
    }
    try {
      toRes.setHeader(key, rawVal);
    } catch {
      /* ignore invalid header */
    }
  }
  if (softenCsp) {
    // Allow same-origin deferred script injection without fighting upstream CSP.
    try {
      toRes.setHeader(
        'Content-Security-Policy',
        "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src *; img-src * data: blob:; style-src * 'unsafe-inline'; font-src * data:; frame-src *; worker-src * blob:;"
      );
    } catch {
      /* ignore */
    }
  }
}

function buildInjectTag(htmlUtf8) {
  const parts = [];
  if (!htmlUtf8.includes('/__takt/quota-widget.js')) {
    parts.push("<script defer src='/__takt/quota-widget.js'></script>");
  }
  if (!htmlUtf8.includes('/__takt/local-media.js')) {
    parts.push("<script defer src='/__takt/local-media.js'></script>");
  }
  return parts.join('');
}

function injectBeforeBodyClose(htmlUtf8) {
  const tag = buildInjectTag(htmlUtf8);
  if (!tag) return htmlUtf8;
  const close = htmlUtf8.lastIndexOf('</body>');
  if (close === -1) {
    const close2 = htmlUtf8.lastIndexOf('</BODY>');
    if (close2 === -1) return htmlUtf8 + tag;
    return htmlUtf8.slice(0, close2) + tag + htmlUtf8.slice(close2);
  }
  return htmlUtf8.slice(0, close) + tag + htmlUtf8.slice(close);
}

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const REMOTE_BLOCKED_ERROR = '跨设备端不可直接拉起主控机浏览器，请回到主控电脑或使用同 VPS 出口节点访问 claude.ai/settings/usage';

function hostHeaderHostname(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? h : h.slice(0, end + 1);
  }
  const colons = (h.match(/:/g) || []).length;
  if (colons > 1) return h; // bare IPv6 without port
  return colons === 1 ? h.slice(0, h.indexOf(':')) : h;
}

function originIsLoopbackOrAbsent(originHeader) {
  const o = String(originHeader || '').trim();
  if (!o) return true;
  try {
    const u = new URL(o);
    return LOOPBACK_HOSTNAMES.has(String(u.hostname || '').toLowerCase());
  } catch {
    return false;
  }
}

/** True only for a loopback TCP peer that addressed us by a loopback Host name. */
function canLaunchOnHost(req) {
  const addr = String((req && req.socket && req.socket.remoteAddress) || '');
  if (!LOOPBACK_ADDRS.has(addr)) return false;
  const hn = hostHeaderHostname(req.headers && req.headers.host);
  return LOOPBACK_HOSTNAMES.has(hn);
}

function readJsonBody(req, limit = 8 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        try { req.destroy(); } catch { /* ignore */ }
        resolve({});
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const txt = Buffer.concat(chunks).toString('utf8').trim();
        const obj = txt ? JSON.parse(txt) : {};
        resolve(obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function readWidgetJs() {
  try {
    return fs.readFileSync(WIDGET_FILE, 'utf8');
  } catch (e) {
    return `/* claudebridge-quota missing: ${e && e.message ? e.message : e} */`;
  }
}

function readLocalMediaUiJs() {
  try {
    return fs.readFileSync(LOCAL_MEDIA_UI_FILE, 'utf8');
  } catch (e) {
    return `/* claudebridge-local-media missing: ${e && e.message ? e.message : e} */`;
  }
}

function isLoopbackPeer(req) {
  const addr = String((req && req.socket && req.socket.remoteAddress) || '');
  return LOOPBACK_ADDRS.has(addr);
}

/**
 * Local media gate:
 * - loopback peer + loopback Host (blocks DNS rebinding), not cross-site; OR
 * - valid VPS bridge token (authenticated reverse tunnel); OR
 * - cloudcliRemoteAccess enabled + RFC1918/Tailscale peer + logged-in __takt_media_ok cookie + not cross-site.
 */
function canServeLocalMedia(req, opts) {
  const site = String((req.headers && req.headers['sec-fetch-site']) || '').toLowerCase();
  if (site === 'cross-site') return false;

  const bridgeToken = opts && opts.bridgeToken;
  if (bridgeToken && mediaAuth.hasValidBridgeToken(req, bridgeToken)) return true;

  if (isLoopbackPeer(req) && canLaunchOnHost(req)) return true;

  let remoteEnabled = false;
  try {
    if (opts && typeof opts.remoteAccessEnabled === 'boolean') remoteEnabled = opts.remoteAccessEnabled;
    else {
      const uiPrefs = require('./ui-prefs');
      const ra = uiPrefs.normalizeCloudcliRemoteAccess((uiPrefs.load() || {}).cloudcliRemoteAccess || {});
      remoteEnabled = !!ra.enabled;
    }
  } catch {
    remoteEnabled = false;
  }
  if (!remoteEnabled) return false;
  const ip = mediaAuth.peerAddress(req);
  if (!mediaAuth.isTrustedLanOrTailscale(ip)) return false;
  if (!mediaAuth.hasValidMediaCookie(req)) return false;
  return true;
}

function isLocalMediaUiPath(urlPath) {
  return ['/__takt/local-media.js', '/__takt_local_media_ui.js']
    .some((p) => urlPath === p || urlPath.startsWith(p + '?'));
}

/**
 * @param {object} opts
 * @param {string} [opts.upstreamHost]
 * @param {number} opts.upstreamPort
 * @param {number} opts.listenPort
 * @param {string} [opts.bindHost]  only '127.0.0.1' (default) or '0.0.0.0'
 * @param {(opts?: {force?: boolean}) => Promise<object>} opts.getClaudeUsage
 * @param {() => (object|Promise<object>)} [opts.getResetBrowserStatus]
 * @param {(opts?: {dryRun?: boolean}) => Promise<object>} [opts.openResetBrowser]
 * @param {() => (string|Promise<string>)} [opts.getLocale]  optional zh-CN / en from ui-prefs
 * @returns {{ server: import('http').Server, port: number, bindHost: string, close: () => Promise<void>, ready: Promise<void> }}
 */
function createCloudCliQuotaProxy(opts) {
  const upstreamHost = (opts && opts.upstreamHost) || '127.0.0.1';
  const upstreamPort = Number(opts && opts.upstreamPort);
  const listenPort = Number(opts && opts.listenPort);
  const rawBind = String((opts && opts.bindHost) || '127.0.0.1').trim();
  const bindHost = rawBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  const getClaudeUsage = opts && opts.getClaudeUsage;
  const getResetBrowserStatus = opts && typeof opts.getResetBrowserStatus === 'function' ? opts.getResetBrowserStatus : null;
  const openResetBrowser = opts && typeof opts.openResetBrowser === 'function' ? opts.openResetBrowser : null;
  const checkResetCards = opts && typeof opts.checkResetCards === 'function' ? opts.checkResetCards : null;
  const getLocale = opts && typeof opts.getLocale === 'function' ? opts.getLocale : null;
  const getBridgeToken = opts && typeof opts.getBridgeToken === 'function' ? opts.getBridgeToken : null;
  const getRemoteAccessEnabled = opts && typeof opts.getRemoteAccessEnabled === 'function'
    ? opts.getRemoteAccessEnabled
    : null;
  const filterClaudeModels = opts && typeof opts.filterClaudeModels === 'function' ? opts.filterClaudeModels : null;
  const getModelsPrefs = opts && typeof opts.getModelsPrefs === 'function' ? opts.getModelsPrefs : null;
  const setModelsPrefs = opts && typeof opts.setModelsPrefs === 'function' ? opts.setModelsPrefs : null;
  if (!Number.isInteger(upstreamPort) || upstreamPort <= 0) {
    throw new Error('createCloudCliQuotaProxy: invalid upstreamPort');
  }
  if (!Number.isInteger(listenPort) || listenPort <= 0) {
    throw new Error('createCloudCliQuotaProxy: invalid listenPort');
  }
  if (rawBind !== '127.0.0.1' && rawBind !== '0.0.0.0') {
    throw new Error('createCloudCliQuotaProxy: bindHost must be 127.0.0.1 or 0.0.0.0');
  }
  if (typeof getClaudeUsage !== 'function') {
    throw new Error('createCloudCliQuotaProxy: getClaudeUsage required');
  }

  const server = http.createServer((clientReq, clientRes) => {
    const urlPath = String(clientReq.url || '/');
    const method = String(clientReq.method || 'GET').toUpperCase();
    // Long CloudCLI thinking / SSE must not inherit short Node request timeouts.
    try { clientReq.setTimeout(0); } catch { /* */ }
    try { if (clientRes && clientRes.socket) clientRes.socket.setTimeout(0); } catch { /* */ }

    if (method === 'GET' && (urlPath === '/__takt/claude-usage' || urlPath.startsWith('/__takt/claude-usage?'))) {
      const u = new URL(urlPath, 'http://127.0.0.1');
      const force = u.searchParams.get('force') === '1' || u.searchParams.get('force') === 'true'
        || u.searchParams.get('refresh') === '1' || u.searchParams.get('refresh') === 'true';
      Promise.resolve()
        .then(() => Promise.all([
          getClaudeUsage({ force }),
          getLocale ? Promise.resolve().then(() => getLocale()).catch(() => 'zh-CN') : Promise.resolve('zh-CN'),
        ]))
        .then(([data, localeRaw]) => {
          const locale = (localeRaw === 'en') ? 'en' : 'zh-CN';
          const safe = scrubSecrets(data || {}, 0) || {
            ok: false,
            oauthNote: 'empty',
            account: null,
            windows: {},
            tokens: null,
          };
          if (safe && typeof safe === 'object') safe.locale = locale;
          sendJson(clientRes, 200, safe);
        })
        .catch((e) => {
          sendJson(clientRes, 500, {
            ok: false,
            source: 'proxy-error',
            cached: false,
            fetchedAt: new Date().toISOString(),
            cooldownRemainingSec: 0,
            oauthNote: e && e.message ? e.message : String(e),
            account: null,
            windows: {},
            tokens: null,
            locale: 'zh-CN',
          });
        });
      return;
    }

    if (method === 'GET' && (urlPath === '/__takt/reset-browser-status' || urlPath.startsWith('/__takt/reset-browser-status?'))) {
      const local = canLaunchOnHost(clientReq);
      Promise.resolve()
        .then(() => (getResetBrowserStatus ? getResetBrowserStatus() : null))
        .then((st) => {
          const base = st && typeof st === 'object' ? scrubSecrets(st, 0) : {};
          // Attach latest resetCard from usage cache when status helper did not include it.
          return Promise.resolve()
            .then(() => (base.resetCard ? null : getClaudeUsage({ force: false })))
            .then((usage) => {
              const resetCard = base.resetCard
                || (usage && usage.resetCard)
                || { checked: false, available: false, count: null, source: 'unknown', note: '' };
              sendJson(clientRes, 200, {
                ok: true,
                available: !!(getResetBrowserStatus && openResetBrowser),
                ...base,
                resetCard: scrubSecrets(resetCard, 0),
                canLaunchOnHost: local && !!openResetBrowser,
                remoteBlocked: !local,
              });
            });
        })
        .catch((e) => {
          sendJson(clientRes, 500, {
            ok: false,
            canLaunchOnHost: false,
            remoteBlocked: !local,
            error: e && e.message ? e.message : String(e),
          });
        });
      return;
    }

    if (
      method === 'GET'
      && (urlPath === '/__takt/reset-cards' || urlPath.startsWith('/__takt/reset-cards?')
        || urlPath === '/__takt/check-reset-cards' || urlPath.startsWith('/__takt/check-reset-cards?'))
    ) {
      const u = new URL(urlPath, 'http://127.0.0.1');
      const mode = String(u.searchParams.get('mode') || 'api').toLowerCase();
      Promise.resolve()
        .then(() => {
          if (checkResetCards) return checkResetCards({ mode: mode === 'browser' ? 'browser' : 'api', force: true });
          return getClaudeUsage({ force: true }).then((usage) => ({
            ok: true,
            resetCard: (usage && usage.resetCard) || { checked: false, available: false, count: null, source: 'unknown', note: '' },
            fetchedAt: (usage && usage.fetchedAt) || new Date().toISOString(),
          }));
        })
        .then((r) => {
          const safe = scrubSecrets(r || {}, 0) || {};
          sendJson(clientRes, safe.ok === false ? 502 : 200, safe);
        })
        .catch((e) => {
          sendJson(clientRes, 500, {
            ok: false,
            resetCard: { checked: false, available: false, count: null, source: 'unknown', note: e && e.message ? e.message : String(e) },
            error: e && e.message ? e.message : String(e),
          });
        });
      return;
    }

    if (urlPath === '/__takt/open-reset-browser' || urlPath.startsWith('/__takt/open-reset-browser?')) {
      if (method !== 'POST') {
        sendJson(clientRes, 405, { ok: false, error: '仅支持 POST' });
        return;
      }
      if (!canLaunchOnHost(clientReq) || !originIsLoopbackOrAbsent(clientReq.headers && clientReq.headers.origin)) {
        try { clientReq.resume(); } catch { /* ignore */ }
        sendJson(clientRes, 403, { ok: false, remoteBlocked: true, error: REMOTE_BLOCKED_ERROR });
        return;
      }
      if (!openResetBrowser) {
        try { clientReq.resume(); } catch { /* ignore */ }
        sendJson(clientRes, 501, { ok: false, error: '当前代理未接入安全浏览器能力' });
        return;
      }
      readJsonBody(clientReq)
        .then((body) => openResetBrowser({
          dryRun: body.dryRun === true,
          action: body.action || 'inspect',
        }))
        .then((r) => {
          const safe = scrubSecrets(r || {}, 0) || {};
          const status = safe.ok === false ? (safe.gated ? 403 : 502) : 200;
          sendJson(clientRes, status, safe);
        })
        .catch((e) => {
          sendJson(clientRes, 500, { ok: false, error: e && e.message ? e.message : String(e) });
        });
      return;
    }

    if (urlPath === '/__takt/claude-models-prefs' || urlPath.startsWith('/__takt/claude-models-prefs?')) {
      const sitePref = String((clientReq.headers && clientReq.headers['sec-fetch-site']) || '').toLowerCase();
      if (sitePref === 'cross-site') {
        try { clientReq.resume(); } catch { /* ignore */ }
        sendJson(clientRes, 403, { ok: false, error: 'cross-site denied' });
        return;
      }
      if (method === 'GET') {
        Promise.resolve()
          .then(() => (getModelsPrefs ? getModelsPrefs() : { showLegacy: false, primaryCount: 0, supportedCount: 0, legacyCount: 0 }))
          .then((st) => sendJson(clientRes, 200, { ok: true, ...(st || {}) }))
          .catch((e) => sendJson(clientRes, 500, { ok: false, error: e && e.message ? e.message : String(e) }));
        return;
      }
      if (method === 'POST') {
        let bridgeTok = null;
        try { bridgeTok = getBridgeToken ? getBridgeToken() : null; } catch { bridgeTok = null; }
        let remoteOn = false;
        try { remoteOn = getRemoteAccessEnabled ? !!getRemoteAccessEnabled() : false; } catch { remoteOn = false; }
        const allowPost = canLaunchOnHost(clientReq)
          || (originIsLoopbackOrAbsent(clientReq.headers && clientReq.headers.origin) && (isLoopbackPeer(clientReq) || (remoteOn && mediaAuth.isTrustedLanOrTailscale(mediaAuth.peerAddress(clientReq)) && mediaAuth.hasValidMediaCookie(clientReq))))
          || (bridgeTok && mediaAuth.hasValidBridgeToken(clientReq, bridgeTok));
        if (!allowPost) {
          try { clientReq.resume(); } catch { /* ignore */ }
          sendJson(clientRes, 403, { ok: false, error: 'models prefs update denied' });
          return;
        }
        readJsonBody(clientReq)
          .then((body) => (setModelsPrefs ? setModelsPrefs(body && body.showLegacy === true) : { showLegacy: !!(body && body.showLegacy === true) }))
          .then((st) => sendJson(clientRes, 200, { ok: true, ...(st || {}) }))
          .catch((e) => sendJson(clientRes, 500, { ok: false, error: e && e.message ? e.message : String(e) }));
        return;
      }
      try { clientReq.resume(); } catch { /* ignore */ }
      sendJson(clientRes, 405, { ok: false, error: 'method not allowed' });
      return;
    }

    if (method === 'GET' && (urlPath === '/__takt/quota-widget.js' || urlPath.startsWith('/__takt/quota-widget.js?'))) {
      const body = Buffer.from(readWidgetJs(), 'utf8');
      clientRes.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
      });
      clientRes.end(body);
      return;
    }

    if (method === 'GET' && isLocalMediaUiPath(urlPath)) {
      let bridgeTokenUi = null;
      try { bridgeTokenUi = getBridgeToken ? getBridgeToken() : null; } catch { bridgeTokenUi = null; }
      const siteUi = String((clientReq.headers && clientReq.headers['sec-fetch-site']) || '').toLowerCase();
      let allowUi = siteUi !== 'cross-site' && (
        (isLoopbackPeer(clientReq) && canLaunchOnHost(clientReq))
        || (bridgeTokenUi && mediaAuth.hasValidBridgeToken(clientReq, bridgeTokenUi))
      );
      if (!allowUi && siteUi !== 'cross-site') {
        try {
          const uiPrefs = require('./ui-prefs');
          const ra = uiPrefs.normalizeCloudcliRemoteAccess((uiPrefs.load() || {}).cloudcliRemoteAccess || {});
          allowUi = !!ra.enabled && mediaAuth.isTrustedLanOrTailscale(mediaAuth.peerAddress(clientReq));
        } catch { allowUi = false; }
      }
      if (!allowUi) {
        sendJson(clientRes, 403, { ok: false, error: 'local media ui denied' });
        return;
      }
      const body = Buffer.from(readLocalMediaUiJs(), 'utf8');
      clientRes.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
      });
      clientRes.end(body);
      return;
    }

    // Local media: loopback, or LAN/Tailscale with login cookie, or VPS bridge token.
    if (method === 'GET' && (urlPath === '/__takt_local_media__' || urlPath.startsWith('/__takt_local_media__?'))) {
      let bridgeToken = null;
      let remoteAccessEnabled = null;
      try { bridgeToken = getBridgeToken ? getBridgeToken() : null; } catch { bridgeToken = null; }
      try {
        remoteAccessEnabled = getRemoteAccessEnabled ? !!getRemoteAccessEnabled() : null;
      } catch { remoteAccessEnabled = null; }
      if (!canServeLocalMedia(clientReq, { bridgeToken, remoteAccessEnabled })) {
        sendJson(clientRes, 403, { ok: false, exists: false, error: 'local media denied' });
        return;
      }
      let mediaPath = '';
      let mode = 'meta';
      try {
        const u = new URL(urlPath, 'http://127.0.0.1');
        mediaPath = u.searchParams.get('path') || '';
        mode = String(u.searchParams.get('mode') || 'meta').toLowerCase();
      } catch {
        sendJson(clientRes, 400, { ok: false, exists: false, error: 'bad url' });
        return;
      }
      if (mode === 'raw') {
        localMedia.sendMediaRaw(clientReq, clientRes, mediaPath).catch((e) => {
          if (!clientRes.headersSent) {
            sendJson(clientRes, 500, { ok: false, error: e && e.message ? e.message : String(e) });
          }
        });
      } else {
        localMedia.sendMediaMeta(clientRes, mediaPath);
      }
      return;
    }

    const headers = { ...clientReq.headers };
    headers.host = `${upstreamHost}:${upstreamPort}`;
    // Always identity for GET so HTML can be inspected/injected without gzip.
    if (method === 'GET') {
      headers['accept-encoding'] = 'identity';
      delete headers['Accept-Encoding'];
    }
    // Avoid absolute hop leftovers
    delete headers['proxy-connection'];

    headers.connection = 'close';
    delete headers.Connection;

    const upReq = http.request(
      {
        host: upstreamHost,
        port: upstreamPort,
        path: urlPath,
        method,
        headers,
        agent: false,
        timeout: 0,
      },
      (upRes) => {
        const ct = String(upRes.headers['content-type'] || '').toLowerCase();
        const isHtml = method === 'GET' && ct.includes('text/html');
        const status = upRes.statusCode || 502;
        const needAuthBody = /\/api\/auth\/status(?:\?|$)/i.test(urlPath) && status === 200;
        const needModelsFilter = method === 'GET' && status === 200
          && /^\/api\/providers\/claude\/models(?:\?|$)/i.test(urlPath)
          && ct.includes('application/json')
          && typeof filterClaudeModels === 'function';

        if (!isHtml && !needAuthBody && !needModelsFilter) {
          copyResponseHeaders(upRes.headers, clientRes, {
            dropEncoding: false,
            dropLength: false,
            softenCsp: false,
          });
          if (mediaAuth.shouldMintMediaCookie(clientReq, urlPath, status, null)) {
            mediaAuth.appendMediaOkCookie(clientRes, { secure: false });
          }
          clientRes.writeHead(status);
          upRes.pipe(clientRes);
          return;
        }

        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => {
          let raw = Buffer.concat(chunks);
          if (needAuthBody && mediaAuth.shouldMintMediaCookie(clientReq, urlPath, status, raw)) {
            mediaAuth.appendMediaOkCookie(clientRes, { secure: false });
          }
          if (needModelsFilter) {
            Promise.resolve()
              .then(() => {
                const parsed = JSON.parse(raw.toString('utf8'));
                return filterClaudeModels(parsed);
              })
              .catch(() => null)
              .then((filtered) => {
                const out = filtered ? Buffer.from(JSON.stringify(filtered), 'utf8') : raw;
                copyResponseHeaders(upRes.headers, clientRes, {
                  dropEncoding: true,
                  dropLength: true,
                  softenCsp: false,
                });
                clientRes.setHeader('Content-Length', out.length);
                clientRes.writeHead(status);
                clientRes.end(out);
              });
            return;
          }
          if (!isHtml) {
            copyResponseHeaders(upRes.headers, clientRes, {
              dropEncoding: true,
              dropLength: true,
              softenCsp: false,
            });
            clientRes.setHeader('Content-Length', raw.length);
            clientRes.writeHead(status);
            clientRes.end(raw);
            return;
          }
          // Upstream should be identity; if somehow gzip slipped through, still try utf8.
          let text = raw.toString('utf8');
          text = injectBeforeBodyClose(text);
          const out = Buffer.from(text, 'utf8');
          copyResponseHeaders(upRes.headers, clientRes, {
            dropEncoding: true,
            dropLength: true,
            softenCsp: true,
          });
          clientRes.setHeader('Content-Length', out.length);
          clientRes.setHeader('Content-Type', upRes.headers['content-type'] || 'text/html; charset=utf-8');
          clientRes.writeHead(status);
          clientRes.end(out);
        });
        upRes.on('error', () => {
          if (!clientRes.headersSent) clientRes.writeHead(502);
          clientRes.end('upstream html error');
        });
      }
    );

    upReq.on('error', () => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      clientRes.end('Bad Gateway (CloudCLI quota proxy)');
    });

    clientReq.pipe(upReq);
  });

  // Deep thinking can stay silent for minutes; disable idle request timeouts on the proxy.
  try { server.requestTimeout = 0; } catch { /* older Node */ }
  try { server.keepAliveTimeout = 120000; } catch { /* */ }
  try { server.headersTimeout = 125000; } catch { /* */ }
  try { server.timeout = 0; } catch { /* */ }

  function hardenWsSocket(sock) {
    if (!sock || typeof sock.setTimeout !== 'function') return;
    try { sock.setTimeout(0); } catch { /* */ }
    try { sock.setKeepAlive(true, 15000); } catch { /* */ }
    try { sock.setNoDelay(true); } catch { /* */ }
  }

  server.on('upgrade', (req, socket, head) => {
    hardenWsSocket(socket);
    let upstream = null;
    const fail = () => {
      try { socket.destroy(); } catch { /* ignore */ }
      try { if (upstream) upstream.destroy(); } catch { /* ignore */ }
    };
    upstream = net.connect({ host: upstreamHost, port: upstreamPort }, () => {
      hardenWsSocket(upstream);
      try {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const hk = req.rawHeaders[i];
          const hv = req.rawHeaders[i + 1];
          if (String(hk).toLowerCase() === 'host') {
            lines.push(`Host: ${upstreamHost}:${upstreamPort}`);
          } else {
            lines.push(`${hk}: ${hv}`);
          }
        }
        lines.push('', '');
        upstream.write(lines.join('\r\n'));
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      } catch {
        fail();
      }
    });
    upstream.on('error', fail);
    socket.on('error', fail);
    // Avoid uncaught 'timeout' events killing the process during long silent thinking.
    socket.on('timeout', () => { try { socket.setTimeout(0); } catch { /* */ } });
    upstream.on('timeout', () => { try { upstream.setTimeout(0); } catch { /* */ } });
  });

  function close() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      try {
        server.close(finish);
      } catch {
        finish();
      }
      setTimeout(finish, 1500).unref?.();
    });
  }

  // Bind synchronously from caller's perspective via returned ready promise helpers.
  const ready = new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.removeListener('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.removeListener('error', onErr);
      resolve();
    };
    server.once('error', onErr);
    server.once('listening', onListen);
    server.listen({ host: bindHost, port: listenPort, exclusive: true });
  });

  return { server, port: listenPort, bindHost, close, ready };
}

module.exports = {
  createCloudCliQuotaProxy,
  buildInjectTag,
  injectBeforeBodyClose,
  scrubSecrets,
  canLaunchOnHost,
  canServeLocalMedia,
  REMOTE_BLOCKED_ERROR,
  mediaAuth,
};
