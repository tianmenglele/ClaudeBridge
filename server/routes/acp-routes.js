'use strict';
/**
 * ACP stealth bridge & team-roles HTTP routes:
 * - GET  /api/acp/status
 * - POST /api/acp/sync-mounts
 * - POST /api/acp/sync-aionui
 * - POST /api/acp/open-aionui
 * - GET  /api/acp/export
 * - GET|POST /api/team-roles/*, /api/acp/team-roles/*
 * - /api/acp/aionui-media-patch/*
 * - POST /api/acp/sync-vps-guide
 * - /api/acp/aionui-remote/*
 *
 * Note: /__takt/team-roles/* stays inside the /__takt/* security/CORS gate in local-media-routes.js.
 */

function createAcpRoutesHandler(ctx) {
  const {
    buildAcpStatusSnapshot,
    uiPrefs,
    resolveActiveSshHost,
    acpBridge,
    readJsonBody,
    sendJson,
    aionuiPluginManager,
    syncLocalMcpGuideOnlyOnVpsAsync,
    handleTeamRolesApi,
    bindAionUiPluginHostContext,
    pluginHost,
  } = ctx;

  return async function handleAcpRoutes(req, res, u) {
    if (req.method === 'GET' && u.pathname === '/api/acp/status') {
      try {
        sendJson(res, 200, buildAcpStatusSnapshot());
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/acp/sync-mounts') {
      try {
        const prefs = uiPrefs.load();
        const sshHost = resolveActiveSshHost();
        sendJson(res, 200, acpBridge.syncSandboxConfig({ sshHost, prefs }));
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/acp/sync-aionui') {
      try {
        const body = await readJsonBody(req);
        const prefs = uiPrefs.load();
        const sshHost = resolveActiveSshHost();
        const allowRestart = !!(body && body.allowRestart);
        const out = acpBridge.syncToAionUi({
          sshHost,
          prefs,
          allowRestart,
        });
        if (out && out.ok) {
          if (!(body && body.installMediaPatch === false)) {
            try {
              const plugin = aionuiPluginManager.getLoadedPlugin();
              if (!plugin || typeof plugin.getPatchStatus !== 'function') {
                out.mediaPatch = { ok: true, skipped: 'plugin_not_installed' };
              } else {
                const st = plugin.getPatchStatus();
                if (st.exists && !st.upToDate) {
                  out.mediaPatch = await plugin.installPatch({ allowRestart });
                } else {
                  out.mediaPatch = { ok: true, skipped: st.upToDate ? 'up_to_date' : 'not_installed', ...st };
                }
              }
            } catch (ep) {
              out.mediaPatch = { ok: false, error: ep && ep.message ? ep.message : String(ep) };
            }
          }
          if (!(body && body.syncVpsGuide === false) && process.env.CLAUDEBRIDGE_SKIP_BOOT_TUNNELS !== '1') {
            try {
              out.vpsGuideSync = await Promise.race([
                syncLocalMcpGuideOnlyOnVpsAsync({ force: true }),
                new Promise((r) => setTimeout(() => r({ ok: false, skipped: 'timeout' }), 10000)),
              ]);
            } catch (eg) {
              out.vpsGuideSync = { ok: false, error: eg && eg.message ? eg.message : String(eg) };
            }
          }
        }
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/acp/open-aionui') {
      try {
        sendJson(res, 200, acpBridge.openAionUi());
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'GET' && u.pathname === '/api/acp/export') {
      try {
        const client = String(u.searchParams.get('client') || 'generic').trim().toLowerCase();
        const sshHost = resolveActiveSshHost();
        sendJson(res, 200, acpBridge.exportClientConfig(client, { sshHost }));
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if ((req.method === 'GET' || req.method === 'POST') && (u.pathname.startsWith('/api/team-roles/') || u.pathname.startsWith('/api/acp/team-roles/'))) {
      const prefix = u.pathname.startsWith('/api/team-roles/') ? '/api/team-roles' : '/api/acp/team-roles';
      const subPath = u.pathname.slice(prefix.length) || '/state';
      await handleTeamRolesApi(req, res, subPath, { setCors: null });
      return true;
    }
    if (u.pathname.startsWith('/api/acp/aionui-media-patch/')) {
      bindAionUiPluginHostContext();
      const plugin = aionuiPluginManager.getLoadedPlugin();
      if (!plugin || typeof plugin.handleMediaPatchApi !== 'function') {
        pluginHost.sendPluginUnavailable(res, sendJson, aionuiPluginManager.getUnavailableReason(), { pluginId: aionuiPluginManager.PLUGIN_ID });
        return true;
      }
      const handled = await plugin.handleMediaPatchApi(req, res, u.pathname, u);
      if (handled) return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/acp/sync-vps-guide') {
      try {
        if (process.env.CLAUDEBRIDGE_SKIP_BOOT_TUNNELS === '1') {
          sendJson(res, 200, { ok: true, skipped: 'env' });
          return true;
        }
        sendJson(res, 200, await syncLocalMcpGuideOnlyOnVpsAsync({ force: true }));
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (u.pathname.startsWith('/api/acp/aionui-remote/')) {
      bindAionUiPluginHostContext();
      const plugin = aionuiPluginManager.getLoadedPlugin();
      if (!plugin || typeof plugin.handleRemoteAccessApi !== 'function') {
        pluginHost.sendPluginUnavailable(res, sendJson, aionuiPluginManager.getUnavailableReason(), { pluginId: aionuiPluginManager.PLUGIN_ID });
        return true;
      }
      const handled = await plugin.handleRemoteAccessApi(req, res, u.pathname, u);
      if (handled) return true;
    }
    return false;
  };
}

module.exports = { createAcpRoutesHandler };
