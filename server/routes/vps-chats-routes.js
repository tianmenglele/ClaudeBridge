'use strict';
/**
 * Claude chats mount, incremental sync & cold archive HTTP routes:
 * - GET  /api/claude-chats/status
 * - POST /api/claude-chats/mount
 * - POST /api/claude-chats/unmount
 * - POST /api/claude-chats/sync
 * - GET  /api/claude-chats/archive/candidates
 * - POST /api/claude-chats/archive/offload
 * - POST /api/claude-chats/archive/restore
 */

function createVpsChatsRoutesHandler(ctx) {
  const {
    loadNodes,
    saveNodes,
    ensureNodeChatsFields,
    healthClaudeChatsOnNode,
    claudeChatsMount,
    countLocalChatSessionsSafe,
    getLastSyncAt,
    vpsChatsSync,
    readJsonBody,
    sendJson,
    getNodeById,
    cfg,
    mountClaudeChatsOnNode,
    unmountClaudeChatsOnNode,
    vpsWizard,
    syncVpsChatsToLocalAsync,
    sshExec,
    setVpsDiskCache,
  } = ctx;

  return async function handleVpsChatsRoutes(req, res, u) {
    if (req.method === 'GET' && u.pathname === '/api/claude-chats/status') {
      const nodes = loadNodes();
      const id = String(u.searchParams.get('nodeId') || '').trim();
      const list = id ? nodes.filter((n) => n.id === id) : nodes;
      const statuses = [];
      for (const n of list) {
        ensureNodeChatsFields(n);
        statuses.push({ nodeId: n.id, name: n.name, ...(await healthClaudeChatsOnNode(n)) });
      }
      const lastSyncAt = getLastSyncAt();
      sendJson(res, 200, {
        ok: true,
        chatsRoot: claudeChatsMount.getChatsRoot(),
        sessionCount: countLocalChatSessionsSafe(),
        lastSyncAt: lastSyncAt ? new Date(lastSyncAt).toISOString() : null,
        autoSync: vpsChatsSync.getSyncStatus(),
        statuses,
      });
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/claude-chats/mount') {
      const body = await readJsonBody(req);
      const node = getNodeById(body.nodeId || cfg.PRIMARY_NODE_ID);
      if (!node || !node.sshHost) {
        sendJson(res, 400, { ok: false, error: '节点未配置 SSH，请先完成连接向导' });
        return true;
      }
      ensureNodeChatsFields(node);
      node.claudeChatsMount = true;
      let sftp;
      try {
        sftp = await claudeChatsMount.ensureLocalSftp(node.id, node.chatsSftpPort);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: '本机 SFTP 启动失败: ' + (e && e.message ? e.message : e) });
        return true;
      }
      node.chatsSftpPort = sftp.port;
      node.claudeChatsLocalDir = sftp.root;
      const mountOut = await mountClaudeChatsOnNode(node, sftp);
      node.claudeChatsMounted = !!mountOut.ok;
      node.claudeChatsLastError = mountOut.ok ? null : (mountOut.error || 'mount failed');
      const nodes = loadNodes();
      const t = nodes.find((n) => n.id === node.id);
      if (t) {
        Object.assign(t, {
          chatsSftpPort: node.chatsSftpPort,
          claudeChatsLocalDir: node.claudeChatsLocalDir,
          claudeChatsMount: true,
          claudeChatsMounted: node.claudeChatsMounted,
          claudeChatsLastError: node.claudeChatsLastError,
        });
        saveNodes(nodes);
      }
      sendJson(res, 200, {
        ok: !!mountOut.ok,
        node,
        logs: mountOut.logs || [],
        health: await healthClaudeChatsOnNode(node),
        error: node.claudeChatsLastError || null,
      });
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/claude-chats/unmount') {
      const body = await readJsonBody(req);
      const node = getNodeById(body.nodeId || cfg.PRIMARY_NODE_ID);
      if (!node || !node.sshHost) {
        sendJson(res, 400, { ok: false, error: '节点未配置 SSH' });
        return true;
      }
      const out = await unmountClaudeChatsOnNode(node);
      node.claudeChatsMounted = false;
      const nodes = loadNodes();
      const t = nodes.find((n) => n.id === node.id);
      if (t) t.claudeChatsMounted = false;
      saveNodes(nodes);
      sendJson(res, 200, { ok: out.ok, ...out, health: await healthClaudeChatsOnNode(node) });
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/claude-chats/sync') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = !body || body.force !== false;
      const runBg = Boolean(body && body.background === true);
      if (runBg) {
        const wst = vpsWizard.loadState() || {};
        const conn = (wst && wst.connection) || null;
        if (!conn || !String(conn.host || '').trim()) {
          sendJson(res, 500, {
            ok: false,
            error: '尚未配置 VPS SSH 连接',
            chatsRoot: claudeChatsMount.getChatsRoot(),
            syncedFiles: 0,
            totalSessions: countLocalChatSessionsSafe(),
            bytes: 0,
            syncedAt: new Date().toISOString(),
          });
          return true;
        }
        syncVpsChatsToLocalAsync({ force }).catch(() => {});
        sendJson(res, 200, {
          ok: true,
          started: true,
          running: true,
          chatsRoot: claudeChatsMount.getChatsRoot(),
          totalSessions: countLocalChatSessionsSafe(),
          autoSync: vpsChatsSync.getSyncStatus(),
        });
        return true;
      }
      const syncPromise = syncVpsChatsToLocalAsync({ force });
      let timedOut = false;
      const waitRes = await Promise.race([
        syncPromise,
        new Promise((resolve) => {
          const t = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, 20000);
          if (t && typeof t.unref === 'function') t.unref();
        }),
      ]);
      if (timedOut) {
        sendJson(res, 200, {
          ok: true,
          running: true,
          backgroundContinued: true,
          chatsRoot: claudeChatsMount.getChatsRoot(),
          totalSessions: countLocalChatSessionsSafe(),
          autoSync: vpsChatsSync.getSyncStatus(),
        });
        return true;
      }
      sendJson(res, waitRes && waitRes.ok ? 200 : 500, waitRes);
      return true;
    }
    if (req.method === 'GET' && u.pathname === '/api/claude-chats/archive/candidates') {
      try {
        const wst = vpsWizard.loadState() || {};
        const conn = (wst && wst.connection) || null;
        if (!conn || !String(conn.host || '').trim()) {
          sendJson(res, 400, { ok: false, error: '尚未配置 VPS SSH 连接' });
          return true;
        }
        if (!(wst.fingerprint && wst.fingerprint.confirmed)) {
          sendJson(res, 400, { ok: false, error: '请先完成 SSH 指纹确认' });
          return true;
        }
        const minMb = Number(u.searchParams.get('minMb') || 20);
        const minBytes = Math.max(1, Number.isFinite(minMb) ? minMb : 20) * 1024 * 1024;
        const out = await vpsChatsSync.listArchiveCandidates({
          conn,
          chatsRoot: claudeChatsMount.getChatsRoot(),
          sshExec,
          minBytes,
        });
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/claude-chats/archive/offload') {
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        const wst = vpsWizard.loadState() || {};
        const conn = (wst && wst.connection) || null;
        if (!conn || !String(conn.host || '').trim() || !(wst.fingerprint && wst.fingerprint.confirmed)) {
          sendJson(res, 400, { ok: false, error: '尚未完成 VPS SSH 连接与指纹确认' });
          return true;
        }
        const relPaths = Array.isArray(body && body.relPaths)
          ? body.relPaths
          : (body && body.relPath ? [body.relPath] : []);
        if (!relPaths.length) {
          sendJson(res, 400, { ok: false, error: '缺少 relPaths 参数' });
          return true;
        }
        const out = await vpsChatsSync.offloadSessionsFromVps({
          conn,
          chatsRoot: claudeChatsMount.getChatsRoot(),
          sshExec,
          relPaths,
        });
        if (out && out.disk) {
          setVpsDiskCache({ at: Date.now(), disk: out.disk, error: null });
        }
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    if (req.method === 'POST' && u.pathname === '/api/claude-chats/archive/restore') {
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        const wst = vpsWizard.loadState() || {};
        const conn = (wst && wst.connection) || null;
        if (!conn || !String(conn.host || '').trim() || !(wst.fingerprint && wst.fingerprint.confirmed)) {
          sendJson(res, 400, { ok: false, error: '尚未完成 VPS SSH 连接与指纹确认' });
          return true;
        }
        const relPath = String((body && body.relPath) || '').trim();
        if (!relPath) {
          sendJson(res, 400, { ok: false, error: '缺少 relPath 参数' });
          return true;
        }
        const out = await vpsChatsSync.restoreSessionToVps({
          conn,
          chatsRoot: claudeChatsMount.getChatsRoot(),
          sshExec,
          relPath,
        });
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return true;
    }
    return false;
  };
}

module.exports = { createVpsChatsRoutesHandler };
