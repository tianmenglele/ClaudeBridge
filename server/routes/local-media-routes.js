'use strict';
/**
 * VPS media/quota bridge landfall HTTP routes (always-on :3080):
 * - OPTIONS /__takt/ai-limits, /__takt/fetch-image, /__takt/team-roles/*, /__takt/plugins/*
 * - GET|HEAD /__takt_local_media__, /__takt/local-media.js, /__takt_local_media_ui.js,
 *            /__takt/quota-widget.js, /__takt/claude-usage, /__takt/ai-limits,
 *            /__takt/reset-cards, /__takt/check-reset-cards, /__takt/claude-models-prefs
 * - POST /__takt/claude-models-prefs, /__takt/claude-models/filter, /__takt/fetch-image
 * - GET|POST /__takt/team-roles/*, /__takt/plugins/*
 *
 * Note: GET /media-player stays directly in server/server.js (after Host check; asserted by tests/media-player.js).
 */
const fsp = require('node:fs/promises');
const path = require('node:path');

function createLocalMediaRoutesHandler(ctx) {
  const {
    PUBLIC_DIR,
    isSameLocalOrigin,
    handleTeamRolesApi,
    agyPluginAuto,
    readJsonBody,
    sendJson,
    claudeUsage,
    uiPrefs,
    vpsWizard,
    claudeChatsMount,
    aiToolLimits,
    vpsSafeBrowser,
  } = ctx;

  return async function handleLocalMediaRoutes(req, res, u) {
    // VPS media/quota bridge landfall: always-on :3080 (does NOT require CloudCLI :3001).
    // Allow loopback peers, or requests with a valid X-Takt-Media-Bridge-Token.
    if (req.method === 'OPTIONS' && (u.pathname === '/__takt/ai-limits' || u.pathname === '/__takt/fetch-image' || u.pathname.startsWith('/__takt/team-roles/') || u.pathname.startsWith('/__takt/plugins/'))) {
      const mediaAuth = require('../media-auth');
      const peer = mediaAuth.peerAddress(req);
      if (!mediaAuth.isLoopbackIp(peer)) {
        sendJson(res, 403, { ok: false, error: 'loopback required' });
        return true;
      }
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': (u.pathname.startsWith('/__takt/team-roles/') || u.pathname.startsWith('/__takt/plugins/') || u.pathname === '/__takt/fetch-image') ? 'GET, POST, OPTIONS' : 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Takt-Media-Bridge-Token',
        'Access-Control-Expose-Headers': 'X-CB-Image-Name',
        'Access-Control-Allow-Private-Network': 'true',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
      });
      res.end();
      return true;
    }

    if (
      (
        (req.method === 'GET' || req.method === 'HEAD')
        && (u.pathname === '/__takt_local_media__'
          || u.pathname === '/__takt/local-media.js'
          || u.pathname === '/__takt_local_media_ui.js'
          || u.pathname === '/__takt/quota-widget.js'
          || u.pathname === '/__takt/claude-usage'
          || u.pathname === '/__takt/ai-limits'
          || u.pathname === '/__takt/reset-cards'
          || u.pathname === '/__takt/check-reset-cards'
          || u.pathname === '/__takt/claude-models-prefs')
      )
      || (req.method === 'POST' && (u.pathname === '/__takt/claude-models-prefs' || u.pathname === '/__takt/claude-models/filter' || u.pathname === '/__takt/fetch-image'))
      || ((req.method === 'GET' || req.method === 'POST') && (u.pathname.startsWith('/__takt/team-roles/') || u.pathname.startsWith('/__takt/plugins/')))
    ) {
      const mediaAuth = require('../media-auth');
      const localMedia = require('../local-media-serve');
      const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      const peer = mediaAuth.peerAddress(req);
      const mediaPathEarly = u.searchParams.get('path') || '';
      const modeEarly = String(u.searchParams.get('mode') || 'meta').toLowerCase();
      let aionuiStreamBypass = false;
      let aionuiQuotaBypass = false;
      let aionuiTeamRolesBypass = false;
      if (
        site === 'cross-site'
        && u.pathname === '/__takt_local_media__'
        && modeEarly === 'raw'
        && mediaAuth.isLoopbackIp(peer)
        && mediaAuth.verifyAionUiMediaToken(u.searchParams.get('tok'))
      ) {
        const resolvedEarly = localMedia.resolveLocalMediaPath(mediaPathEarly);
        const streamKind = resolvedEarly && resolvedEarly.ok
          && (resolvedEarly.kind === 'audio' || resolvedEarly.kind === 'video');
        if (streamKind) {
          aionuiStreamBypass = true;
        }
      }
      if (
        site === 'cross-site'
        && u.pathname === '/__takt/ai-limits'
        && mediaAuth.isLoopbackIp(peer)
        && mediaAuth.verifyAionUiMediaToken(u.searchParams.get('tok'))
      ) {
        aionuiQuotaBypass = true;
      }
      if (
        site === 'cross-site'
        && (u.pathname.startsWith('/__takt/team-roles/') || u.pathname.startsWith('/__takt/plugins/') || u.pathname === '/__takt/fetch-image')
        && mediaAuth.isLoopbackIp(peer)
        && mediaAuth.verifyAionUiMediaToken(u.searchParams.get('tok'))
      ) {
        aionuiTeamRolesBypass = true;
      }
      if (site === 'cross-site' && !aionuiStreamBypass && !aionuiQuotaBypass && !aionuiTeamRolesBypass) {
        sendJson(res, 403, { ok: false, exists: false, error: 'cross-site media denied' });
        return true;
      }
      let bridgeToken = null;
      try { bridgeToken = require('../vps-public-direct').getActiveBridgeToken(); } catch { bridgeToken = null; }
      const allow = mediaAuth.isLoopbackIp(peer)
        || (bridgeToken && mediaAuth.hasValidBridgeToken(req, bridgeToken));
      if (!allow) {
        sendJson(res, 403, { ok: false, exists: false, error: 'local media denied (bridge token or loopback required)' });
        return true;
      }
      const originHdr = String(req.headers.origin || '').trim();
      const isSpecialNullOrigin = originHdr === 'null' || originHdr.toLowerCase().startsWith('file://');
      const isCrossPortTarget = u.pathname.startsWith('/__takt/team-roles/')
        || u.pathname === '/__takt/fetch-image'
        || u.pathname === '/__takt/ai-limits';
      if (isCrossPortTarget && originHdr && !isSpecialNullOrigin && !isSameLocalOrigin(originHdr)) {
        const tokParam = u.searchParams.get('tok') || req.headers['x-takt-media-bridge-token'];
        const hasValidMediaTok = mediaAuth.verifyAionUiMediaToken(tokParam);
        const hasValidBridgeTok = Boolean(bridgeToken && mediaAuth.hasValidBridgeToken(req, bridgeToken));
        if (!hasValidMediaTok && !hasValidBridgeTok) {
          sendJson(res, 403, { ok: false, error: 'media bridge token required for cross-origin request' });
          return true;
        }
      }
      if (u.pathname.startsWith('/__takt/team-roles/')) {
        const subPath = u.pathname.slice('/__takt/team-roles'.length) || '/state';
        const setCors = () => {
          if (aionuiTeamRolesBypass || mediaAuth.isLoopbackIp(peer)) {
            try {
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            } catch { /* */ }
          }
        };
        await handleTeamRolesApi(req, res, subPath, { setCors });
        return true;
      }
      if (u.pathname.startsWith('/__takt/plugins/')) {
        const tokParam = u.searchParams.get('tok') || req.headers['x-takt-media-bridge-token'];
        const hasValidMediaTok = mediaAuth.verifyAionUiMediaToken(tokParam);
        const hasValidBridgeTok = Boolean(bridgeToken && mediaAuth.hasValidBridgeToken(req, bridgeToken));
        const setCors = () => {
          if (aionuiTeamRolesBypass || hasValidMediaTok || hasValidBridgeTok) {
            try {
              res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
              res.setHeader('Vary', 'Origin');
              res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            } catch { /* */ }
          }
        };
        if (req.headers.origin && !hasValidMediaTok && !hasValidBridgeTok && !isSameLocalOrigin(req.headers.origin)) {
          sendJson(res, 403, { ok: false, error: 'plugin auto token required' });
          return true;
        }
        try {
          if (req.method === 'GET' && u.pathname === '/__takt/plugins/auto-state') {
            setCors();
            const fresh = u.searchParams.get('fresh') === '1' || u.searchParams.get('fresh') === 'true';
            sendJson(res, 200, await agyPluginAuto.getState({ fresh }));
            return true;
          }
          if (req.method === 'POST' && u.pathname === '/__takt/plugins/ensure-enabled') {
            const body = await readJsonBody(req, 128 * 1024);
            setCors();
            if (body && body.__tooLarge) {
              sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
              return true;
            }
            if (!body || typeof body !== 'object' || Array.isArray(body) || body.__invalidJson) {
              sendJson(res, 400, { ok: false, error: 'INVALID_JSON_BODY' });
              return true;
            }
            const result = await agyPluginAuto.ensureEnabled(body);
            sendJson(res, 200, result);
            return true;
          }
          if (req.method === 'POST' && u.pathname === '/__takt/plugins/reap') {
            const body = await readJsonBody(req, 64 * 1024);
            setCors();
            if (body && body.__tooLarge) {
              sendJson(res, 413, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
              return true;
            }
            if (!body || typeof body !== 'object' || Array.isArray(body) || body.__invalidJson) {
              sendJson(res, 400, { ok: false, error: 'INVALID_JSON_BODY' });
              return true;
            }
            const result = await agyPluginAuto.reapIdlePlugins({ force: body.force === true });
            sendJson(res, 200, result);
            return true;
          }
          setCors();
          sendJson(res, 404, { ok: false, error: 'plugin auto route not found' });
          return true;
        } catch (err) {
          setCors();
          sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
          return true;
        }
      }
      if (u.pathname === '/__takt/claude-models-prefs') {
        try {
          const filterMod = require('../claude-models-filter');
          const meta = filterMod.peekSupportedModelsMeta();
          const hideCreditsOnly = filterMod.shouldHideCreditsOnlyModels(claudeUsage.peekCachedUsage(), meta);
          if (req.method === 'POST') {
            const body = await readJsonBody(req);
            const saved = uiPrefs.save({ claudeModels: { showLegacy: !!(body && body.showLegacy === true) } });
            const cm = uiPrefs.normalizeClaudeModels(saved && saved.claudeModels);
            const summary = filterMod.summarizeSupportedModels(filterMod.peekSupportedModelsCached(), {
              hideCreditsOnly,
              meta,
            });
            sendJson(res, 200, { ok: true, showLegacy: cm.showLegacy, hideCreditsOnly, ...summary });
            return true;
          }
          const cm = uiPrefs.normalizeClaudeModels((uiPrefs.load() || {}).claudeModels || {});
          const cached = filterMod.peekSupportedModelsCached()
            || await filterMod.getSupportedModelsCached({ vpsWizard }).catch(() => null);
          const freshMeta = filterMod.peekSupportedModelsMeta() || meta;
          const freshHide = filterMod.shouldHideCreditsOnlyModels(claudeUsage.peekCachedUsage(), freshMeta);
          const summary = filterMod.summarizeSupportedModels(cached, {
            hideCreditsOnly: freshHide,
            meta: freshMeta,
          });
          sendJson(res, 200, { ok: true, showLegacy: cm.showLegacy, hideCreditsOnly: freshHide, ...summary });
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
        }
        return true;
      }
      if (u.pathname === '/__takt/claude-models/filter') {
        try {
          const filterMod = require('../claude-models-filter');
          const body = await readJsonBody(req, 512 * 1024);
          const supported = await filterMod.getSupportedModelsCached({ vpsWizard });
          const meta = filterMod.peekSupportedModelsMeta();
          const hideCreditsOnly = filterMod.shouldHideCreditsOnlyModels(claudeUsage.peekCachedUsage(), meta);
          const cm = uiPrefs.normalizeClaudeModels((uiPrefs.load() || {}).claudeModels || {});
          const filtered = filterMod.filterClaudeModelsPayload(body, supported, {
            showLegacy: cm.showLegacy,
            hideCreditsOnly,
            meta,
          });
          sendJson(res, 200, filtered || body);
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
        }
        return true;
      }
      if (u.pathname === '/__takt/quota-widget.js') {
        try {
          const jsPath = path.join(PUBLIC_DIR, 'claudebridge-quota.js');
          const body = await fsp.readFile(jsPath);
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'no-store, no-cache, must-revalidate',
          });
          res.end(body);
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
        }
        return true;
      }
      if (u.pathname === '/__takt/claude-usage') {
        const force = u.searchParams.get('force') === '1' || u.searchParams.get('force') === 'true'
          || u.searchParams.get('refresh') === '1' || u.searchParams.get('refresh') === 'true';
        try {
          const { scrubSecrets } = require('../../integrations/cloudcli/cloudcli-quota-proxy');
          const result = await claudeUsage.fetchClaudeUsage(
            {
              vpsWizard,
              getChatsRoot: () => claudeChatsMount.getChatsRoot(),
            },
            { force }
          );
          const safe = scrubSecrets(result || {}, 0) || {
            ok: false,
            source: 'empty',
            account: null,
            windows: {},
            tokens: null,
            resetCard: claudeUsage.emptyResetCard('empty'),
          };
          sendJson(res, 200, safe);
        } catch (e) {
          sendJson(res, 500, {
            ok: false,
            source: 'bridge-error',
            cached: false,
            fetchedAt: new Date().toISOString(),
            cooldownRemainingSec: 0,
            oauthNote: e && e.message ? e.message : String(e),
            account: null,
            windows: {},
            tokens: null,
            resetCard: claudeUsage.emptyResetCard(e && e.message ? e.message : String(e)),
          });
        }
        return true;
      }
      if (u.pathname === '/__takt/fetch-image' && req.method === 'POST') {
        try {
          const { fetchRemoteImage } = require('../image-url-fetch');
          const raw = await new Promise((resolveBody, rejectBody) => {
            const chunks = [];
            let size = 0;
            req.on('data', (d) => {
              const b = Buffer.isBuffer(d) ? d : Buffer.from(d);
              size += b.length;
              if (size > 16 * 1024) {
                rejectBody(new Error('BODY_TOO_LARGE'));
                return;
              }
              chunks.push(b);
            });
            req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
            req.on('error', rejectBody);
          });
          const body = JSON.parse(raw || '{}');
          const result = await fetchRemoteImage(body && body.url, {
            referer: body && body.referer,
          });
          if (!result || !result.ok) {
            res.writeHead((result && result.status) || 400, {
              'Content-Type': 'application/json; charset=utf-8',
              'Access-Control-Allow-Origin': '*',
              'Cross-Origin-Resource-Policy': 'cross-origin',
              'Cache-Control': 'no-store',
            });
            res.end(JSON.stringify({ ok: false, error: (result && result.error) || 'FETCH_IMAGE_FAILED' }));
            return true;
          }
          res.writeHead(200, {
            'Content-Type': result.mime,
            'Content-Length': result.buffer.length,
            'X-CB-Image-Name': encodeURIComponent(result.fileName || 'web_image.png'),
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'X-CB-Image-Name',
            'Cross-Origin-Resource-Policy': 'cross-origin',
            'Cache-Control': 'no-store',
          });
          res.end(result.buffer);
        } catch (err) {
          res.writeHead(err && err.message === 'BODY_TOO_LARGE' ? 413 : 400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cross-Origin-Resource-Policy': 'cross-origin',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, error: err && err.message ? err.message : 'BAD_REQUEST' }));
        }
        return true;
      }
      if (u.pathname === '/__takt/ai-limits') {
        const force = u.searchParams.get('force') === '1' || u.searchParams.get('force') === 'true'
          || u.searchParams.get('refresh') === '1' || u.searchParams.get('refresh') === 'true';
        const setCors = () => {
          if (aionuiQuotaBypass || mediaAuth.isLoopbackIp(peer)) {
            try {
              res.setHeader('Access-Control-Allow-Origin', '*');
              res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            } catch { /* */ }
          }
        };
        try {
          const { scrubSecrets } = require('../../integrations/cloudcli/cloudcli-quota-proxy');
          const result = await aiToolLimits.fetchAllToolLimits(
            {
              claudeUsage,
              vpsWizard,
              getChatsRoot: () => claudeChatsMount.getChatsRoot(),
            },
            { force }
          );
          const safe = scrubSecrets(result || {}, 0) || { ok: true, fetchedAt: new Date().toISOString(), tools: [] };
          setCors();
          sendJson(res, 200, safe);
        } catch (e) {
          setCors();
          sendJson(res, 500, {
            ok: false,
            fetchedAt: new Date().toISOString(),
            error: e && e.message ? e.message : String(e),
            tools: [],
          });
        }
        return true;
      }
      if (u.pathname === '/__takt/reset-cards' || u.pathname === '/__takt/check-reset-cards') {
        const mode = String(u.searchParams.get('mode') || 'api').toLowerCase();
        try {
          const { scrubSecrets } = require('../../integrations/cloudcli/cloudcli-quota-proxy');
          // Mobile/VPS bridge is read-only: always API mode (never launch host browser).
          const r = await vpsSafeBrowser.checkResetCards({
            vpsWizard,
            force: true,
            mode: 'api',
            getChatsRoot: () => claudeChatsMount.getChatsRoot(),
          });
          const safe = scrubSecrets(r || {}, 0) || {
            ok: false,
            resetCard: claudeUsage.emptyResetCard('empty'),
          };
          if (mode === 'browser') {
            safe.note = (safe.note || '') + (safe.note ? ' · ' : '')
              + '跨设备桥接仅支持 API 只读查询，隔离浏览器请在主控电脑操作';
          }
          sendJson(res, safe.ok === false ? 502 : 200, safe);
        } catch (e) {
          sendJson(res, 500, {
            ok: false,
            resetCard: claudeUsage.emptyResetCard(e && e.message ? e.message : String(e)),
            error: e && e.message ? e.message : String(e),
          });
        }
        return true;
      }
      if (u.pathname === '/__takt/local-media.js' || u.pathname === '/__takt_local_media_ui.js') {
        try {
          const jsPath = path.join(PUBLIC_DIR, 'claudebridge-local-media.js');
          const body = await fsp.readFile(jsPath);
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'no-cache',
          });
          res.end(body);
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
        }
        return true;
      }
      const mediaPath = u.searchParams.get('path') || '';
      const mode = String(u.searchParams.get('mode') || 'meta').toLowerCase();
      if (mode === 'raw') {
        if (aionuiStreamBypass) {
          try { res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'); } catch { /* */ }
        }
        await localMedia.sendMediaRaw(req, res, mediaPath);
      } else {
        localMedia.sendMediaMeta(res, mediaPath);
      }
      return true;
    }

    return false;
  };
}

module.exports = { createLocalMediaRoutesHandler };
