'use strict';
/**
 * Module center & AionUi plugin management HTTP routes:
 * - GET  /modules, /modules.html
 * - GET  /api/modules
 * - POST /api/modules/:id/toggle
 * - POST /api/modules/cloudcli/dedupe
 * - GET  /api/plugins/aionui/status
 * - POST /api/plugins/aionui/install
 * - POST /api/plugins/aionui/update
 * - POST /api/plugins/aionui/toggle
 * - POST /api/plugins/aionui/uninstall
 */
const fs = require('node:fs');
const path = require('node:path');

function createPluginsAndModulesHandler(ctx) {
  const {
    PUBLIC_DIR,
    DSH_WEB_LOG,
    registry,
    buildAcpStatusSnapshot,
    readJsonBody,
    sendJson,
    runRemoteCloudcliScript,
    aionuiPluginManager,
    activateAionUiPluginHooks,
  } = ctx;

  function activateLoadedPlugin() {
    const loaded = aionuiPluginManager.getLoadedPlugin();
    if (!loaded) return;
    if (typeof activateAionUiPluginHooks === 'function') {
      activateAionUiPluginHooks(loaded);
      return;
    }
    if (typeof loaded.startBootHooks === 'function') {
      loaded.startBootHooks({
        skipBootTunnels: process.env.CLAUDEBRIDGE_SKIP_BOOT_TUNNELS === '1',
        disablePatchGuard: process.env.CLAUDEBRIDGE_DISABLE_AIONUI_PATCH_GUARD === '1',
        log: (msg) => {
          try { fs.appendFileSync(DSH_WEB_LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf8'); } catch { /* ignore */ }
        },
      });
    }
  }

  return async function handlePluginsAndModules(req, res, u) {
    if (req.method === 'GET' && (u.pathname === '/modules' || u.pathname === '/modules.html')) {
      const modulesPath = path.join(PUBLIC_DIR, 'modules.html');
      if (!fs.existsSync(modulesPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('modules.html missing');
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(modulesPath).pipe(res);
      return true;
    }
    if (req.method === 'GET' && u.pathname === '/api/modules') {
      try {
        const listed = await registry.listWithStatus();
        const acp = buildAcpStatusSnapshot();
        sendJson(res, 200, { ...listed, acp });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && /^\/api\/modules\/[^/]+\/toggle$/.test(u.pathname)) {
      const id = decodeURIComponent(u.pathname.split('/')[3] || '');
      if (!id || id === 'unknown') {
        sendJson(res, 400, { ok: false, error: 'unknown_module' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        const out = await registry.toggleModule(id, {
          enabled: !!(body && body.enabled),
          stopRemote: !!(body && body.stopRemote),
        });
        sendJson(res, 200, out);
      } catch (e) {
        const code = e && e.statusCode ? e.statusCode : (e && e.code === 'UNKNOWN_MODULE' ? 400 : 500);
        sendJson(res, code, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/modules/cloudcli/dedupe') {
      try {
        const envDesktop = require('../env-desktop');
        const keepPort = envDesktop.TAKT_REMOTE_CLOUDCLI_PORT || 3101;
        const out = await runRemoteCloudcliScript({ stopAll: false, keepPort });
        sendJson(res, out.ok || out.skipped ? 200 : 500, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'GET' && u.pathname === '/api/plugins/aionui/status') {
      try {
        sendJson(res, 200, aionuiPluginManager.getStatus());
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/plugins/aionui/install') {
      try {
        const body = await readJsonBody(req);
        const out = await aionuiPluginManager.install(body || {});
        activateLoadedPlugin();
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/plugins/aionui/update') {
      try {
        const body = await readJsonBody(req);
        const out = await aionuiPluginManager.update(body || {});
        activateLoadedPlugin();
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/plugins/aionui/toggle') {
      try {
        const body = await readJsonBody(req);
        const nextEnabled = Boolean(body && body.enabled);
        const out = aionuiPluginManager.setEnabled(nextEnabled);
        if (nextEnabled) activateLoadedPlugin();
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/plugins/aionui/uninstall') {
      try {
        const body = await readJsonBody(req);
        sendJson(res, 200, await aionuiPluginManager.uninstall({
          restoreAionUi: Boolean(body && body.restoreAionUi),
          allowRestart: Boolean(body && body.allowRestart),
        }));
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    return false;
  };
}

module.exports = { createPluginsAndModulesHandler };
