#!/usr/bin/env node
/**
 * ClaudeBridge (云桥台) — Multi-Linux Node SSH Terminal Workbench Server
 * ---------------------------------------------------------------------
 * 1. Multi-Linux Node Registry ($CLAUDEBRIDGE_HOME/nodes.json):
 *    Each Linux server maps to its own isolated Mac local folder (work, work2, work3...),
 *    its own Syncthing folder, and its own dedicated MCP Reverse SSH Tunnel (-R 18765 & -R 49620)
 *    so EVERY Linux server can invoke the Mac's 21 MCP tools (Blender, FreeCAD, 嘉立创EDA, Xcode, Browser).
 * 2. Left Sidebar API: Passively scans all configured Linux servers & local work directories
 *    without touching the `claude` CLI binary, tagging every project and session with its Linux node badge.
 * 3. Center Multi-Tab Terminal WS: Each open conversation tab maps 1:1 to a persistent
 *    SSH + remote `tmux` session on that project's target Linux server.
 * 4. Right Sidebar File Browser & Preview API: Reads 100% from the Mac local filesystem
 *    corresponding to the active project's node (`work`, `work2`, `work3`...).
 */

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
let psDialogInFlight = false;
const { DatabaseSync } = require('node:sqlite');
const pty = require('node-pty');
const { WebSocketServer } = require('ws');
const cfg = require('../config');
const { escapeRegExp, shSingleQuote, sendJson } = require('./utils');
const { createPluginsAndModulesHandler } = require('./routes/plugins-and-modules');
const { createAcpRoutesHandler } = require('./routes/acp-routes');
const { createLocalMediaRoutesHandler } = require('./routes/local-media-routes');
const { createVpsChatsRoutesHandler } = require('./routes/vps-chats-routes');
const platform = require('./platform');
const vpsWizard = require('./vps-wizard');
const sshTrust = require('./ssh-trust');
const sshExec = require('./ssh-exec');
const sshCreds = require('./ssh-credentials');
const sshConfigParse = require('./ssh-config-parse');
const claudeChatsMount = require('./claude-chats-mount');
const vpsChatsSync = require('./vps-chats-sync');
const uiPrefs = require('./ui-prefs');
const claudeUsage = require('./claude-usage');
const aiToolLimits = require('./ai-tool-limits');
const vpsSafeBrowser = require('./vps-safe-browser');
const collabClaudeBridge = require('../integrations/collab/collab-claude-bridge');
const acpBridge = require('./acp-bridge');
const moduleRegistry = require('./module-registry');
const autoStart = require('./auto-start');
const agyPluginAutoLib = require('./agy-plugin-auto');
const pluginHost = require('./plugin-host');
const aionuiPluginManager = require('./aionui-plugin-manager').getDefaultPluginManager();
const agyPluginAuto = agyPluginAutoLib.createAgyPluginAuto({
  log: (...parts) => {
    try {
      fs.appendFileSync(DSH_WEB_LOG, `[${new Date().toISOString()}] ${parts.join(' ')}\n`, 'utf8');
    } catch { /* ignore */ }
  },
});
const isFridayEnabled = () => process.env.CLAUDEBRIDGE_ENABLE_FRIDAY === '1';

const localMcpProxyLib = require('../mcp-server/local-mcp-proxy');
const localMcpProbe = localMcpProxyLib.createLocalMcpProxy({
  cacheDir: path.join(cfg.resolveDataHome(), 'mcp-cache'),
  loadEntries: () => {
    try {
      const p = uiPrefs.load();
      return (p && p.localTools && p.localTools.localMcps) || [];
    } catch { return []; }
  },
});

platform.ensureDataDirs();

function bindAionUiPluginHostContext() {
  aionuiPluginManager.setHostContext({
    readJsonBody,
    sendJson,
    aiToolLimits,
    claudeUsage,
    vpsWizard,
    claudeChatsMount,
    uiPrefs,
    sshExec,
    platform,
    acpBridge,
    mediaAuth: require('./media-auth'),
    cfg,
    log: (msg) => {
      try { fs.appendFileSync(DSH_WEB_LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf8'); } catch { /* ignore */ }
    },
    getVpsAutoSync: (opts) => require('./vps-claude-auto-sync').getDefaultAutoSync(opts),
  });
}

let _turnQuotaTimer = null;
let _lastTurnQuotaAt = 0;

function activateAionUiPluginHooks(loadedPlugin) {
  if (!loadedPlugin || typeof loadedPlugin !== 'object') return;
  try {
    bindAionUiPluginHostContext();
    const liveHub = loadedPlugin.modules && loadedPlugin.modules.liveEventsHub;
    if (liveHub && typeof liveHub.setOnTurnFinished === 'function') {
      liveHub.setOnTurnFinished(() => {
        const waitMs = Math.max(2000, 15000 - (Date.now() - _lastTurnQuotaAt));
        if (_turnQuotaTimer) return;
        _turnQuotaTimer = setTimeout(() => {
          _turnQuotaTimer = null;
          _lastTurnQuotaAt = Date.now();
          try { aiToolLimits.invalidateCache(); } catch { /* ignore */ }
          aiToolLimits.fetchAllToolLimits(
            {
              claudeUsage,
              vpsWizard,
              getChatsRoot: () => claudeChatsMount.getChatsRoot(),
            },
            { force: false },
          ).catch(() => {});
        }, waitMs);
        if (_turnQuotaTimer && typeof _turnQuotaTimer.unref === 'function') _turnQuotaTimer.unref();
      });
    }
    if (typeof loadedPlugin.startBootHooks === 'function') {
      loadedPlugin.startBootHooks({
        skipBootTunnels: process.env.CLAUDEBRIDGE_SKIP_BOOT_TUNNELS === '1',
        disablePatchGuard: process.env.CLAUDEBRIDGE_DISABLE_AIONUI_PATCH_GUARD === '1',
        log: (msg) => {
          try { fs.appendFileSync(DSH_WEB_LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf8'); } catch { /* ignore */ }
        },
      });
    }
  } catch { /* ignore */ }
}

async function handleTeamRolesApi(req, res, subPath, { setCors } = {}) {
  const applyCors = typeof setCors === 'function' ? setCors : () => {};
  bindAionUiPluginHostContext();
  const plugin = aionuiPluginManager.getLoadedPlugin();
  if (!plugin || typeof plugin.handleTeamRolesApi !== 'function') {
    pluginHost.sendPluginUnavailable(res, sendJson, aionuiPluginManager.getUnavailableReason(), { pluginId: aionuiPluginManager.PLUGIN_ID }, applyCors);
    return;
  }
  await plugin.handleTeamRolesApi(req, res, subPath, { setCors: applyCors });
}

/** Apply persisted UI path prefs (work / chats) once at boot. */
(function applyUiPrefsAtBoot() {
  try {
    const prefs = uiPrefs.load();
    if (prefs.chatsDir) {
      try { claudeChatsMount.setChatsRoot(prefs.chatsDir); } catch (_e) { /* keep default */ }
    }
  } catch (_e) { /* ignore */ }
})();

const PORT = cfg.PORT;
const BASE_TAKT_DIR = cfg.TAKT_HOME;
const KOREA_WORKSPACE_DIR = cfg.WORKSPACE_LINK_DIR || '';
const NODES_FILE = cfg.NODES_FILE;
const SESSION_TITLES_FILE = cfg.SESSION_TITLES_FILE;
const WORKBENCH_DB_FILE = cfg.DB_FILE;
const LOCAL_WORK_DIR = cfg.DEFAULT_WORK_DIR;
const DSH_WEB_LOG = path.join(cfg.LOG_DIR, 'workbench-web.log');
const PATH_ENV = cfg.unixPathEnvPrefix();
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'index.html'))
  ? path.join(__dirname, 'public')
  : __dirname;
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor');

fs.mkdirSync(LOCAL_WORK_DIR, { recursive: true });
fs.mkdirSync(path.dirname(DSH_WEB_LOG), { recursive: true });

// Local-only guard helpers (see SECURITY.md): loopback Host blocks DNS rebinding,
// same-origin check blocks cross-site requests from web pages.
function isLoopbackHost(hostHeader) {
  const h = String(hostHeader || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}
function isSameLocalOrigin(origin) {
  try {
    const o = new URL(origin);
    const defaultPort = o.protocol === 'https:' ? '443' : '80';
    return isLoopbackHost(o.host) && Number(o.port || defaultPort) === PORT;
  } catch {
    return false;
  }
}

function mcpHttpUrl(pathname) {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return `http://127.0.0.1:${cfg.MCP_PORT}${path}`;
}


function runCmd(cmd, args, timeoutMs = 8000) {
  let finalArgs = Array.isArray(args) ? args.slice() : [];
  const cmdStr = String(cmd).toLowerCase();
  const sshLike = cmd === 'ssh' || cmdStr.endsWith('ssh.exe') || cmdStr.endsWith('/ssh') || cmdStr.endsWith('\\ssh');
  if (sshLike) {
    finalArgs = sshTrust.sshTrustArgs().concat(finalArgs);
    const cleaned = [];
    for (let i = 0; i < finalArgs.length; i++) {
      if (finalArgs[i] === '-o' && typeof finalArgs[i + 1] === 'string' && /StrictHostKeyChecking\s*=\s*(no|accept-new)/i.test(finalArgs[i + 1])) {
        i++; continue;
      }
      cleaned.push(finalArgs[i]);
    }
    finalArgs = cleaned;
  }
  const isBgSsh = sshLike && finalArgs.includes('-Nf');
  if (sshLike && !isBgSsh) {
    const userArgs = Array.isArray(args) ? args.slice() : [];
    return sshExec.maybeExecFromArgv(userArgs, timeoutMs).then((routed) => {
      if (routed) return routed;
      return spawnSshLike();
    });
  }
  return spawnSshLike();
  function spawnSshLike() {
  return new Promise((resolve) => {
    const child = spawn(cmd, finalArgs, {
      windowsHide: true,
      env: {
        ...process.env,
        PATH: PATH_ENV,
      },
      stdio: isBgSsh ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 0, stdout: sshCreds.redact(stdout), stderr: sshCreds.redact(stderr) });
    });
  });
  }
}

// ============================================================================
// 0. Multi-Linux Node Registry & Auto-Provisioning (work, work2, work3...)
// ============================================================================
const DEFAULT_NODES = [cfg.defaultPrimaryNode()];

function ensureNodeChatsFields(node) {
  try {
    if (!node.claudeChatsLocalDir) {
      node.claudeChatsLocalDir = claudeChatsMount.nodeChatsDir(node.id);
    } else {
      fs.mkdirSync(node.claudeChatsLocalDir, { recursive: true });
    }
    if (!node.chatsSftpPort || Number(node.chatsSftpPort) < 1024) {
      // Stable high ports per node: 18770, 18771, ...
      const nodes = (() => { try { return JSON.parse(fs.readFileSync(NODES_FILE, 'utf8')).nodes || []; } catch { return []; } })();
      const idx = Math.max(0, nodes.findIndex((n) => n.id === node.id));
      node.chatsSftpPort = 18770 + (idx >= 0 ? idx : 0);
    }
    if (node.claudeChatsMount == null) node.claudeChatsMount = true;
  } catch {}
}

function ensureNodeLocalDirAndSymlink(node) {
  try {
    const alias = String(node.localWorkAlias || path.basename(node.localWorkDir || 'work2')).replace(/[^a-zA-Z0-9_-]/g, '');
    const localDir = node.localWorkDir || path.join(BASE_TAKT_DIR, alias);
    node.localWorkDir = localDir;
    node.localWorkAlias = alias;
    fs.mkdirSync(localDir, { recursive: true });
    ensureNodeChatsFields(node);

    // Seed CLAUDE.md and .stignore if new workN directory
    const srcClaude = path.join(LOCAL_WORK_DIR, 'CLAUDE.md');
    const dstClaude = path.join(localDir, 'CLAUDE.md');
    if (fs.existsSync(srcClaude) && !fs.existsSync(dstClaude)) {
      try { fs.copyFileSync(srcClaude, dstClaude); } catch {}
    }
    const srcStignore = path.join(LOCAL_WORK_DIR, '.stignore');
    const dstStignore = path.join(localDir, '.stignore');
    if (fs.existsSync(srcStignore) && !fs.existsSync(dstStignore)) {
      try { fs.copyFileSync(srcStignore, dstStignore); } catch {}
    }

    // Create convenience symlink in $CLAUDEBRIDGE_WORKSPACE_LINK_DIR/<alias>
    if (fs.existsSync(KOREA_WORKSPACE_DIR)) {
      const linkPath = path.join(KOREA_WORKSPACE_DIR, alias);
      if (!fs.existsSync(linkPath)) {
        try { fs.symlinkSync(localDir, linkPath); } catch {}
      }
    }
  } catch {}
}

function loadNodes() {
  try {
    if (fs.existsSync(NODES_FILE)) {
      const raw = JSON.parse(fs.readFileSync(NODES_FILE, 'utf8'));
      if (raw && Array.isArray(raw.nodes) && raw.nodes.length > 0) {
        for (const n of raw.nodes) ensureNodeLocalDirAndSymlink(n);
        return raw.nodes;
      }
    }
  } catch {}
  for (const n of DEFAULT_NODES) ensureNodeLocalDirAndSymlink(n);
  saveNodes(DEFAULT_NODES);
  return DEFAULT_NODES;
}

function saveNodes(nodes) {
  for (const n of nodes) ensureNodeLocalDirAndSymlink(n);
  try {
    fs.writeFileSync(NODES_FILE, JSON.stringify({ nodes }, null, 2), 'utf8');
  } catch {}
}

function defaultRemoteWorkDirForUser(user) {
  const u = String(user || 'root').trim() || 'root';
  if (u === 'root') return '/root/work';
  return `/home/${u}/work`;
}

function nodeBindMatchesConnection(node, conn) {
  if (!(node && conn && node.enabled && String(node.sshHost || '').trim())) return false;
  const portOk = Number(node.sshPort || node.port || 22) === Number(conn.port || 22);
  const userOk = String(node.sshUser || node.user || 'root') === String(conn.user || 'root');
  const host = String(conn.host || '').trim();
  const alias = String(conn.configAlias || '').trim();
  const nodeHost = String(node.hostName || '').trim();
  const nodeAlias = String(node.sshHost || '').trim();
  // Prefer real HostName match; alias alone is not enough (stale IP would look "ready").
  const hostOk = (nodeHost && nodeHost === host) || (!nodeHost && (nodeAlias === host || (alias && nodeAlias === alias)));
  return portOk && userOk && !!hostOk;
}

/** Bind wizard connection onto primary node (SSH config alias + enabled). */
function finishWizardToWorkbench(opts = {}) {
  const force = !!(opts && opts.force);
  const state = vpsWizard.assertFinishReady(vpsWizard.loadState());
  const nodes = loadNodes();
  let node = nodes[0];
  if (!node) {
    node = cfg.defaultPrimaryNode();
    nodes.push(node);
  }
  const matched = nodeBindMatchesConnection(node, state.connection);
  if (matched && !force) {
    return {
      ok: true,
      healed: false,
      node: {
        id: node.id,
        sshHost: node.sshHost,
        sshUser: node.sshUser,
        sshPort: node.sshPort,
        enabled: node.enabled,
        remoteWorkDir: node.remoteWorkDir,
      },
      wizard: vpsWizard.publicState(state),
    };
  }
  const bind = vpsWizard.prepareWorkbenchSshBind(state.connection, node.id);
  node.sshHost = bind.sshHost;
  node.sshUser = bind.sshUser;
  node.sshPort = bind.sshPort;
  node.hostName = bind.hostName;
  node.authMethod = bind.authMethod;
  if (bind.identityFile) node.identityFile = bind.identityFile;
  else delete node.identityFile;
  node.configAlias = bind.configAlias;
  node.enabled = true;
  // Finish always aligns remote work root with SSH user (dev → /home/dev/work).
  node.remoteWorkDir = defaultRemoteWorkDirForUser(bind.sshUser);
  saveNodes(nodes);
  if (state.stage !== 'done') {
    state.stage = 'done';
    vpsWizard.saveState(state);
  }
  return {
    ok: true,
    healed: !matched,
    node: {
      id: node.id,
      name: node.name,
      badge: node.badge,
      sshHost: node.sshHost,
      sshUser: node.sshUser,
      sshPort: node.sshPort,
      remoteWorkDir: node.remoteWorkDir,
      enabled: node.enabled,
    },
    managedSsh: bind.managed,
    wizard: vpsWizard.publicState(state),
  };
}

function maybeHealWizardNodeBind() {
  try {
    const st = vpsWizard.loadState();
    if (!(st && (st.stage === 'done' || st.stage === 'verify') && st.connection && st.connection.host && st.connection.host !== 'local')) {
      return null;
    }
    const nodes = loadNodes();
    const primary = nodes[0];
    const matched = nodeBindMatchesConnection(primary, st.connection);
    if (matched) return null;
    return finishWizardToWorkbench({ force: true });
  } catch {
    return null;
  }
}

function isVpsNodeOperational(wst, readyNodes, bridge) {
  if (!Array.isArray(readyNodes) || readyNodes.length === 0) return false;
  if (wst && wst.stage === 'done') return true;
  if (
    wst
    && wst.connection
    && wst.fingerprint
    && wst.fingerprint.confirmed
    && bridge
    && typeof bridge.wantsVpsConnection === 'function'
    && bridge.wantsVpsConnection(wst.connection, wst.route)
    && nodeBindMatchesConnection(readyNodes[0], wst.connection)
  ) {
    return true;
  }
  return false;
}

function isVpsReadyForOps(wst, bridge) {
  if (!wst || !bridge || typeof bridge.wantsVpsConnection !== 'function') return false;
  if (!bridge.wantsVpsConnection(wst.connection, wst.route)) return false;
  if (wst.stage === 'done') return true;
  const readyNodes = loadNodes().filter((n) => n && n.enabled && String(n.sshHost || '').trim());
  return isVpsNodeOperational(wst, readyNodes, bridge);
}

function getNodeById(nodeId) {
  const nodes = loadNodes();
  if (!nodeId) return nodes[0];
  return (
    nodes.find((n) => n.id === nodeId || n.sshHost === nodeId || n.localWorkAlias === nodeId) ||
    nodes[0]
  );
}

function discoverSshConfigHosts() {
  const out = [];
  const seen = new Set();
  try {
    const cfgPath = path.join(os.homedir(), '.ssh/config');
    if (fs.existsSync(cfgPath)) {
      const content = fs.readFileSync(cfgPath, 'utf8');
      let currentHosts = [];
      let hostName = '';
      let user = 'root';
      const flush = () => {
        for (const h of currentHosts) {
          if (!h || h.includes('*') || h.includes('?') || seen.has(h)) continue;
          seen.add(h);
          out.push({ alias: h, hostName: hostName || h, user: user || 'root' });
        }
      };
      for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const mHost = line.match(/^Host\s+(.+)$/i);
        if (mHost) {
          flush();
          currentHosts = mHost[1].trim().split(/\s+/);
          hostName = '';
          user = 'root';
          continue;
        }
        const mHn = line.match(/^HostName\s+(\S+)/i);
        if (mHn) hostName = mHn[1];
        const mUser = line.match(/^User\s+(\S+)/i);
        if (mUser) user = mUser[1];
      }
      flush();
    }
  } catch {}
  return out;
}

function getSyncthingApiKey() {
  try {
    const stPath = cfg.findSyncthingConfig();
    if (!stPath || !fs.existsSync(stPath)) return null;
    const cfgXml = fs.readFileSync(stPath, 'utf8');
    const m = cfgXml.match(/<apikey>([^<]+)<\/apikey>/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

// Automatically provision a Linux node:
// 1. Ensure local workN folder + Syncthing folder registration on Mac
// 2. Establish isolated Reverse SSH Tunnel (-R 18765 & -R 49620) to the Linux host
// 3. Configure remote ~/.claude.json to point `mac-industrial-mcp` to http://127.0.0.1:18765/mcp?node=<nodeId>
// 4. Auto-pair Syncthing device & folder if Syncthing is installed on the remote Linux host
async function provisionLinuxNode(node) {
  vpsWizard.assertCanMutateRemote(node);
  ensureNodeLocalDirAndSymlink(node);
  const logs = [`本地目录已就绪: ${node.localWorkDir}`];

  // Register local folder in Mac Syncthing if API key available
  const stKey = getSyncthingApiKey();
  let macDeviceId = '';
  if (stKey && node.syncthingFolderId && node.syncApproved === true) {
    try {
      try {
        const sysCtrl = AbortSignal.timeout(2000);
        const sysRes = await fetch('http://127.0.0.1:8384/rest/system/status', {
          headers: { 'X-API-Key': stKey },
          signal: sysCtrl,
        });
        if (sysRes.ok) {
          macDeviceId = (await sysRes.json()).myID || '';
        }
      } catch {}
      const folderPayload = {
        id: node.syncthingFolderId,
        label: `ClaudeBridge ${node.localWorkAlias} (${node.name})`,
        filesystemType: 'basic',
        path: node.localWorkDir,
        type: (cfg.IS_WIN || (process.env.CLAUDEBRIDGE_SYNC_MODE || process.env.TAKT_SYNC_MODE) === 'local-source' || node.syncMode === 'sendonly') ? 'sendonly' : 'sendreceive',
        fsWatcherEnabled: true,
        fsWatcherDelayS: 1,
        rescanIntervalS: 60,
      };
      if (node.syncthingDeviceId) {
        folderPayload.devices = macDeviceId
          ? [{ deviceID: macDeviceId }, { deviceID: node.syncthingDeviceId }]
          : [{ deviceID: node.syncthingDeviceId }];
      }
      try {
        await fetch(`http://127.0.0.1:8384/rest/config/folders/${encodeURIComponent(node.syncthingFolderId)}`, {
          method: 'PUT',
          headers: { 'X-API-Key': stKey, 'Content-Type': 'application/json' },
          body: JSON.stringify(folderPayload),
          signal: AbortSignal.timeout(3000),
        });
      } catch {}
      logs.push(`Mac Syncthing 同步目录已注册 (${node.syncthingFolderId})`);
    } catch {}
  } else if (node.syncthingFolderId && node.syncApproved !== true) {
    logs.push('sync disabled until syncApproved=true for selected project folder');
  }

  if (!node.sshHost) {
    return { ok: true, logs };
  }

  ensureNodeChatsFields(node);
  let chatsSftp = null;
  if (node.claudeChatsMount !== false) {
    try {
      chatsSftp = await claudeChatsMount.ensureLocalSftp(node.id, node.chatsSftpPort);
      node.chatsSftpPort = chatsSftp.port;
      node.claudeChatsLocalDir = chatsSftp.root;
      logs.push(`本机对话 SFTP 已监听 127.0.0.1:${chatsSftp.port} → ${chatsSftp.root}`);
    } catch (e) {
      logs.push(`本机对话 SFTP 启动失败: ${e && e.message ? e.message : e}`);
    }
  }

  // Establish isolated MCP reverse tunnel for this node
  const sock = platform.sshControlPath(node.id);

  await runCmd('ssh', ['-S', sock, '-O', 'exit', node.sshHost], 2500);
  const tunRes = await runCmd('ssh', [
    '-M', '-S', sock, '-Nf',
    '-o', 'ConnectTimeout=5',
    '-o', 'ExitOnForwardFailure=no',
    '-o', 'ServerAliveInterval=20',
    '-R', `${cfg.MCP_PORT}:127.0.0.1:${cfg.MCP_PORT}`,
    '-R', `${cfg.EDA_PORT}:127.0.0.1:${cfg.EDA_PORT}`,
    ...(chatsSftp ? ['-R', `${chatsSftp.port}:127.0.0.1:${chatsSftp.port}`] : []),
    ...(node.syncthingTunnelPort ? ['-L', `127.0.0.1:${node.syncthingTunnelPort}:127.0.0.1:22000`] : []),
    ...(node.desktopWebPort ? ['-L', `127.0.0.1:${node.desktopWebPort}:127.0.0.1:6080`] : []),
    ...(node.desktopVncPort ? ['-L', `127.0.0.1:${node.desktopVncPort}:127.0.0.1:5901`] : []),
    node.sshHost,
  ], 7000);

  if (tunRes.exitCode === 0) {
    logs.push(`SSH 逆向 MCP 隧道已建立 (${node.sshHost} -> 127.0.0.1:${cfg.MCP_PORT})`);
    if (chatsSftp) logs.push(`对话目录隧道已建立 (远端 127.0.0.1:${chatsSftp.port} → 本机 chats)`);
  }

  // Provision remote work directory + ~/.claude.json MCP entry + read remote Syncthing Device ID
  const remoteWork = node.remoteWorkDir || '/root/work';
  const mcpUrl = `http://127.0.0.1:${cfg.MCP_PORT}/mcp?node=${encodeURIComponent(node.id)}`;
  const mcpTokenForRemote = cfg.getMcpToken();
  const setupPy = `
import json, os, subprocess

work_dir = ${JSON.stringify(remoteWork)}
mcp_url = ${JSON.stringify(mcpUrl)}
mcp_token = ${JSON.stringify(mcpTokenForRemote)}
try:
    os.makedirs(work_dir, exist_ok=True)
except Exception:
    alt_doc = os.path.expanduser("~/Documents/work")
    alt_home = os.path.expanduser("~/work")
    work_dir = alt_doc if os.path.isdir(alt_doc) else alt_home
    os.makedirs(work_dir, exist_ok=True)

claude_cfg_path = os.path.expanduser("~/.claude.json")
cfg = {}
if os.path.exists(claude_cfg_path):
    try:
        with open(claude_cfg_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
    except Exception:
        cfg = {}

if not isinstance(cfg.get("mcpServers"), dict):
    cfg["mcpServers"] = {}

cfg["mcpServers"].pop("mac-industrial-mcp", None)
if os.path.exists("/usr/local/bin/mac-industrial-mcp-client"):
    cfg["mcpServers"]["mac-industrial"] = {
        "type": "stdio",
        "command": "/usr/local/bin/mac-industrial-mcp-client",
        "args": [],
        "env": {"TAKT_NODE_ID": ${JSON.stringify(node.id)}}
    }
else:
    entry = {"type": "http", "url": mcp_url}
    entry["headers"] = {"Authorization": "Bearer " + mcp_token}
    cfg["mcpServers"]["mac-industrial"] = entry

if os.path.exists("/usr/local/bin/instabox-computer-use"):
    cfg["mcpServers"]["open-computer-use"] = {
        "type": "stdio",
        "command": "/usr/local/bin/instabox-computer-use",
        "args": ["mcp"]
    }

try:
    with open(claude_cfg_path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
except Exception:
    pass

settings_path = os.path.expanduser("~/.claude/settings.json")
os.makedirs(os.path.dirname(settings_path), exist_ok=True)
st_cfg = {}
if os.path.exists(settings_path):
    try:
        with open(settings_path, "r", encoding="utf-8") as f:
            st_cfg = json.load(f)
    except Exception:
        st_cfg = {}
perms = st_cfg.setdefault("permissions", {})
allow_list = perms.setdefault("allow", [])
for rule in ("mcp__mac-industrial", "mcp__mac-industrial__*", "mcp__mac-industrial__mac_host_exec"):
    if rule not in allow_list:
        allow_list.append(rule)
try:
    with open(settings_path, "w", encoding="utf-8") as f:
        json.dump(st_cfg, f, indent=2, ensure_ascii=False)
except Exception:
    pass

st_id = ""
try:
    r = subprocess.run(["syncthing", "--device-id"], capture_output=True, text=True, timeout=2)
    if r.returncode == 0 and r.stdout.strip():
        st_id = r.stdout.strip().splitlines()[0].strip()
except Exception:
    pass

print(json.dumps({"ok": True, "workDir": work_dir, "mcpUrl": mcp_url, "syncthingDeviceId": st_id}))
`.trim();

  const b64 = Buffer.from(setupPy, 'utf8').toString('base64');
  const remRes = await runCmd('ssh', [
    '-o', 'ConnectTimeout=5',
    '-o', 'ClearAllForwardings=yes',
    node.sshHost,
    `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
  ], 8000);

  if (remRes.exitCode === 0 && remRes.stdout.trim()) {
    try {
      const info = JSON.parse(remRes.stdout.trim().split('\n').pop());
      if (info.workDir && info.workDir !== node.remoteWorkDir) {
        node.remoteWorkDir = info.workDir;
      }
      logs.push(`远端目录 ${info.workDir} 与 Mac MCP 桥接已自动注入 ~/.claude.json`);
      if (info.syncthingDeviceId && !node.syncthingDeviceId) {
        node.syncthingDeviceId = info.syncthingDeviceId;
        logs.push(`检测到远端 Syncthing Device ID: ${info.syncthingDeviceId.slice(0, 15)}...`);
      }
    } catch {}
  }

  if (chatsSftp && tunRes.exitCode === 0 && node.claudeChatsMount !== false) {
    try {
      const mountOut = await mountClaudeChatsOnNode(node, chatsSftp);
      logs.push(...(mountOut.logs || []));
      node.claudeChatsMounted = !!mountOut.ok;
      node.claudeChatsLastError = mountOut.ok ? null : (mountOut.error || 'mount failed');
    } catch (e) {
      node.claudeChatsMounted = false;
      node.claudeChatsLastError = e && e.message ? e.message : String(e);
      logs.push(`对话目录挂载失败: ${node.claudeChatsLastError}`);
    }
  }

  return { ok: true, logs };
}

async function ensureChatsReverseTunnel(node, sftpPort) {
  // Win32-OpenSSH cannot use ControlMaster + -Nf (getsockname failed: Not a socket).
  // Delegate to cloudcli-bridge: ssh -N -R 127.0.0.1:port:127.0.0.1:port + ASKPASS (same as MCP 18765).
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  return bridge.ensureChatsReverseTunnel(node, sftpPort);
}

async function mountClaudeChatsOnNode(node, sftpInfo) {
  const logs = [];
  const port = sftpInfo.port || node.chatsSftpPort;
  const tun = await ensureChatsReverseTunnel(node, port);
  if (!tun.ok) {
    const detail = String(tun.detail || tun.error || '').slice(0, 400);
    if (detail) logs.push(detail);
    if (tun.code === 'secret_missing') {
      return {
        ok: false,
        error: tun.error || '需要到云桥台向导/界面解锁 SSH 凭据后再挂载对话目录',
        code: 'secret_missing',
        logs,
      };
    }
    return {
      ok: false,
      error: '无法建立对话目录反向隧道',
      code: tun.code || 'tunnel_failed',
      logs,
    };
  }
  logs.push(
    tun.reused || tun.already
      ? '已复用对话目录反向隧道'
      : `已建立对话目录反向隧道 (127.0.0.1:${port})`
  );

  const keys = claudeChatsMount.ensureKeyPair();
  const clientKeyB64 = fs.readFileSync(keys.clientKeyPath).toString('base64');
  const script = claudeChatsMount.buildRemoteMountScript({
    sftpPort: port,
    clientKeyB64,
  });
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const rem = await runCmd('ssh', [
    '-o', 'ConnectTimeout=8',
    '-o', 'ClearAllForwardings=yes',
    node.sshHost,
    `bash -lc 'echo ${b64} | base64 -d | bash'`,
  ], 120000);
  const out = `${rem.stdout || ''}\n${rem.stderr || ''}`;
  if (/SSHFS_MISSING/.test(out)) {
    return { ok: false, error: '远端未安装 sshfs（可用 apt 安装 sshfs fuse）', logs: [...logs, out.trim().slice(0, 400)] };
  }
  if (rem.exitCode === 0 && /MOUNT_OK/.test(out)) {
    logs.push('远端 ~/.claude/projects 已挂载到本机对话目录（读写直达本机）');
    if (/MIGRATED_TO/.test(out)) logs.push(out.split('\n').find((l) => /MIGRATED_TO/.test(l)) || '已备份远端旧 projects');
    return { ok: true, logs };
  }
  return {
    ok: false,
    error: (out.trim().split('\n').filter(Boolean).pop() || `exit ${rem.exitCode}`).slice(0, 300),
    logs: [...logs, out.trim().slice(0, 600)],
  };
}

async function unmountClaudeChatsOnNode(node) {
  const script = claudeChatsMount.buildRemoteUnmountScript();
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  const rem = await runCmd('ssh', [
    '-o', 'ConnectTimeout=8',
    '-o', 'ClearAllForwardings=yes',
    node.sshHost,
    `bash -lc 'echo ${b64} | base64 -d | bash'`,
  ], 30000);
  const ok = rem.exitCode === 0 && /UNMOUNT_OK/.test(`${rem.stdout}\n${rem.stderr}`);
  try {
    const bridge = require('../integrations/cloudcli/cloudcli-bridge');
    await bridge.stopChatsReverseTunnelAsync(node && node.id, node && node.chatsSftpPort);
  } catch { /* ignore */ }
  try {
    claudeChatsMount.stopLocalSftp(node && node.id);
  } catch { /* ignore */ }
  return { ok, stdout: rem.stdout, stderr: rem.stderr };
}

async function healthClaudeChatsOnNode(node) {
  const localDir = node.claudeChatsLocalDir || claudeChatsMount.nodeChatsDir(node.id);
  const localOk = fs.existsSync(localDir);
  const sftpRunning = claudeChatsMount.sftpByNode.has(node.id);
  let remote = { mounted: false, ours: false, broken: false, source: '', raw: '' };
  if (node.sshHost && node.enabled) {
    const script = claudeChatsMount.buildRemoteHealthScript();
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    const rem = await runCmd('ssh', [
      '-o', 'ConnectTimeout=5',
      '-o', 'ClearAllForwardings=yes',
      node.sshHost,
      `bash -lc 'echo ${b64} | base64 -d | bash'`,
    ], 12000);
    const raw = String(rem.stdout || '').trim();
    remote.raw = raw;
    const m = raw.match(/mounted=(\d)\s+ours=(\d)(?:\s+broken=(\d))?\s+source=(.*)$/m);
    if (m) {
      remote.mounted = m[1] === '1';
      remote.ours = m[2] === '1';
      remote.broken = m[3] === '1';
      remote.source = m[4] || '';
    }
  }
  // Upstream scans ~/.claude/projects over SSH; a real directory is enough for chat view.
  // Mount-to-PC is optional. Prefer "usable transcript dir" over "must be sshfs".
  const usable = !remote.broken && (remote.mounted || Boolean(node.sshHost));
  const ok = localOk && usable && (remote.mounted ? (sftpRunning && remote.ours) : true);
  return {
    ok,
    localDir,
    localOk,
    sftpRunning,
    sftpPort: node.chatsSftpPort || null,
    remote,
    hint: remote.broken
      ? '已自动修复损坏的 ~/.claude/projects（原为失效符号链接）'
      : (ok
        ? (remote.mounted ? '对话读写直达本机' : '对话记录在远端 ~/.claude/projects（与上游一致，经 SSH 读取）')
        : (!remote.mounted
          ? '远端未挂载：可不挂载（推荐）；若要本机镜像，先保证 SSH 隧道再在设置页挂载'
          : (!sftpRunning ? '本机 SFTP 未运行' : '挂载状态异常'))),
  };
}

// Ensure local MCP daemon stays running in background (no console flash; record pid for stop.ps1).
let mcpSupervisorBusy = false;
function mcpPidPaths() {
  return {
    pidFile: path.join(cfg.RUN_DIR, 'mcp-server.pid'),
    metaFile: path.join(cfg.RUN_DIR, 'mcp-server.pid.json'),
  };
}
function isPidAlive(procId) {
  if (!procId || procId <= 0) return false;
  try {
    process.kill(procId, 0);
    return true;
  } catch {
    return false;
  }
}
function recordMcpPid(procId) {
  const { pidFile, metaFile } = mcpPidPaths();
  try {
    fs.mkdirSync(cfg.RUN_DIR, { recursive: true });
    fs.writeFileSync(pidFile, String(procId), 'utf8');
    fs.writeFileSync(metaFile, JSON.stringify({
      pid: procId,
      name: 'mcp-server',
      exe: process.execPath,
      script: cfg.MCP_SERVER_ENTRY,
      args: ['--http'],
      cwd: path.dirname(cfg.MCP_SERVER_ENTRY),
      startedAtUtc: new Date().toISOString(),
      port: cfg.MCP_PORT,
      via: 'workbench-supervisor',
    }, null, 2), 'utf8');
  } catch {}
}
async function ensureMacMcpDaemonRunning() {
  if (mcpSupervisorBusy) return;
  mcpSupervisorBusy = true;
  try {
    let ok = false;
    try {
      const res = await fetch(mcpHttpUrl('/health'), { signal: AbortSignal.timeout(1800) });
      ok = res.ok;
    } catch {}
    if (ok) {
      // Optional heal when status endpoint is up (do not treat heal failure as MCP down).
      try {
        const stRes = await fetch(mcpHttpUrl('/system-status'), { signal: AbortSignal.timeout(1200) });
        if (stRes.ok) {
          const st = await stRes.json();
          if (st && st.mcpStatus && !st.mcpStatus.remoteTunnelOk && !st.healing) {
            fetch(mcpHttpUrl('/system-heal'), { method: 'POST' }).catch(() => {});
          }
        }
      } catch {}
      return;
    }

    // Already have a live recorded MCP child that may still be binding the port.
    try {
      const raw = fs.readFileSync(mcpPidPaths().pidFile, 'utf8').trim();
      const existing = Number(raw);
      if (isPidAlive(existing)) return;
    } catch {}

    const mcpChild = spawn(process.execPath, [cfg.MCP_SERVER_ENTRY, '--http'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    });
    if (mcpChild && mcpChild.pid) recordMcpPid(mcpChild.pid);
    mcpChild.unref();
  } catch {} finally {
    mcpSupervisorBusy = false;
  }
}

const mcpSupervisorTimer = setInterval(() => {
  ensureMacMcpDaemonRunning().catch(() => {});
}, 5000);
if (mcpSupervisorTimer && typeof mcpSupervisorTimer.unref === 'function') mcpSupervisorTimer.unref();
ensureMacMcpDaemonRunning().catch(() => {});

// ============================================================================
// 1. Passive Multi-Node Project & Session Scanner (NEVER touches `claude` CLI)
// ============================================================================
function buildRemoteScanPy(remoteWorkDir = '/root/work') {
  const cleanRoot = String(remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  return `
import glob, json, os

work_root = ${JSON.stringify(cleanRoot)}
try:
    os.makedirs(work_root, exist_ok=True)
except Exception:
    alt_doc = os.path.expanduser("~/Documents/work")
    alt_home = os.path.expanduser("~/work")
    work_root = alt_doc if os.path.isdir(alt_doc) else alt_home
    os.makedirs(work_root, exist_ok=True)

encoded_exact = work_root.replace("/", "-")
encoded_prefix = encoded_exact + "-"

root_label = os.path.basename(work_root) or "work"
folders = {work_root: {"path": work_root, "name": f"{root_label} (主工作区)", "sessions": []}}
for entry in sorted(os.listdir(work_root)):
    if entry.startswith(".") or entry in ("uploads", "node_modules", "__pycache__"):
        continue
    full = os.path.join(work_root, entry)
    if os.path.isdir(full):
        folders[full] = {"path": full, "name": entry, "sessions": []}

def normalize_to_top_project(raw_path):
    c = (raw_path or "").rstrip("/") or work_root
    if c == work_root:
        return work_root
    if c.startswith(work_root + "/"):
        rel = c[len(work_root) + 1:]
        top_seg = rel.split("/")[0]
        if top_seg:
            return os.path.join(work_root, top_seg)
    return work_root

def decode_project_dir(dir_name):
    if dir_name == encoded_exact or dir_name == (encoded_exact + "---"):
        return work_root
    if dir_name.startswith(encoded_prefix):
        sub = dir_name[len(encoded_prefix):]
        cand = os.path.join(work_root, sub)
        if os.path.isdir(cand):
            return normalize_to_top_project(cand)
        for existing_full in list(folders.keys()):
            if existing_full == work_root:
                continue
            existing_sub = os.path.basename(existing_full).replace("_", "-").replace(" ", "-")
            if sub == existing_sub or sub.startswith(existing_sub + "-"):
                return existing_full
    return work_root

def iter_jsonl_sample_lines(filepath, file_size):
    CHUNK = 256 * 1024
    if file_size <= CHUNK * 2:
        with open(filepath, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                yield line
    else:
        with open(filepath, "rb") as f:
            head = f.read(CHUNK).decode("utf-8", errors="replace").splitlines()
            for line in head[:-1]:
                yield line
            f.seek(max(0, file_size - CHUNK))
            tail = f.read(CHUNK).decode("utf-8", errors="replace").splitlines()
            for line in tail[1:]:
                yield line

claude_glob = os.path.expanduser("~/.claude/projects/*/*.jsonl")
for p in glob.glob(claude_glob):
    try:
        st = os.stat(p)
        if st.st_size < 20:
            continue
        sid = os.path.splitext(os.path.basename(p))[0]
        proj_dir_name = os.path.basename(os.path.dirname(p))
        cwd = decode_project_dir(proj_dir_name)
        title = ""
        ai_title = ""
        first_user = ""
        last_user = ""
        user_turns = 0
        for line in iter_jsonl_sample_lines(p, st.st_size):
            if not line.strip():
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if obj.get("cwd") and isinstance(obj.get("cwd"), str):
                c = obj["cwd"].rstrip("/") or work_root
                if c.startswith(work_root):
                    cwd = normalize_to_top_project(c)
            t = obj.get("type")
            if t == "custom-title" and obj.get("customTitle"):
                title = str(obj["customTitle"]).strip()
            elif t == "summary" and obj.get("summary") and not title:
                title = str(obj["summary"]).strip()
            elif t == "ai-title" and obj.get("aiTitle"):
                ai_title = str(obj["aiTitle"]).strip()
            elif t == "user":
                msg = obj.get("message") or {}
                content = msg.get("content")
                txt = ""
                if isinstance(content, str):
                    txt = content.strip()
                elif isinstance(content, list):
                    for part in content:
                        if isinstance(part, dict) and part.get("type") == "text":
                            txt += str(part.get("text") or "")
                    txt = txt.strip()
                if txt and not txt.startswith("<local-command") and not txt.startswith("<command-name>") and not txt.startswith("<relay"):
                    user_turns += 1
                    clean_txt = " ".join(txt.split())
                    if not first_user:
                        first_user = clean_txt[:80]
                    last_user = clean_txt[:80]
        display_title = title or first_user or ai_title or f"会话 {sid[:8]}"
        cwd = normalize_to_top_project(cwd)
        if cwd not in folders:
            folders[cwd] = {
                "path": cwd,
                "name": os.path.basename(cwd) or root_label,
                "sessions": []
            }
        folders[cwd]["sessions"].append({
            "id": sid,
            "title": display_title,
            "lastPrompt": last_user,
            "cwd": cwd,
            "updatedAt": int(st.st_mtime * 1000),
            "sizeBytes": st.st_size,
            "turns": max(1, user_turns),
            "existsOnDisk": True
        })
    except Exception:
        pass

res = list(folders.values())
for f in res:
    f["sessions"].sort(key=lambda x: x["updatedAt"], reverse=True)
res.sort(key=lambda x: (0 if x["path"] == work_root else 1, x["name"].lower()))
print(json.dumps({"ok": True, "resolvedWorkRoot": work_root, "folders": res}))
`.trim();
}

// ============================================================================
// 1b. Local SQLite State Store ($CLAUDEBRIDGE_HOME/claudebridge.sqlite)
//     Maintains projects & sessions locally so UI never flickers or loses items
//     when SSH polls time out or are in-flight.
// ============================================================================
const workbenchDb = new DatabaseSync(WORKBENCH_DB_FILE);
workbenchDb.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS projects (
    key TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    path TEXT NOT NULL,
    local_path TEXT NOT NULL,
    name TEXT NOT NULL,
    pinned_visible INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    project_path TEXT NOT NULL,
    title TEXT NOT NULL,
    custom_title TEXT NOT NULL DEFAULT '',
    last_prompt TEXT NOT NULL DEFAULT '',
    turns INTEGER NOT NULL DEFAULT 1,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (node_id, id)
  );

  CREATE TABLE IF NOT EXISTS node_status (
    node_id TEXT PRIMARY KEY,
    online INTEGER NOT NULL DEFAULT 0,
    last_sync_at INTEGER NOT NULL DEFAULT 0
  );

  -- Project classification tags (Antigravity-style sidebar tags)
  CREATE TABLE IF NOT EXISTS tags (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'blue',
    sort INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS project_tags (
    project_key TEXT PRIMARY KEY,
    tag_id TEXT NOT NULL
  );
`);

// Auto-migrate legacy sessions table if primary key is not composite (node_id, id)
try {
  const cols = workbenchDb.prepare("PRAGMA table_info(sessions)").all();
  const pkCols = cols.filter((c) => Number(c.pk) > 0);
  if (pkCols.length === 1 && pkCols[0].name === 'id') {
    workbenchDb.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE sessions_v2 (
        id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        title TEXT NOT NULL,
        custom_title TEXT NOT NULL DEFAULT '',
        last_prompt TEXT NOT NULL DEFAULT '',
        turns INTEGER NOT NULL DEFAULT 1,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, id)
      );
      INSERT OR REPLACE INTO sessions_v2
        SELECT id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at, deleted
        FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v2 RENAME TO sessions;
      COMMIT;
    `);
  }
} catch {}

function readTagsFromSqlite() {
  const tags = workbenchDb.prepare('SELECT id, name, color, sort FROM tags ORDER BY sort ASC, created_at ASC').all();
  const projectTags = {};
  for (const r of workbenchDb.prepare('SELECT project_key, tag_id FROM project_tags').all()) {
    projectTags[r.project_key] = r.tag_id;
  }
  return { tags, projectTags };
}

const stmtUpsertProject = workbenchDb.prepare(`
  INSERT INTO projects (key, node_id, path, local_path, name, pinned_visible, deleted, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  ON CONFLICT(key) DO UPDATE SET
    local_path = excluded.local_path,
    name = excluded.name,
    pinned_visible = MAX(projects.pinned_visible, excluded.pinned_visible),
    deleted = 0,
    updated_at = excluded.updated_at
`);

const stmtUpsertSessionFromScan = workbenchDb.prepare(`
  INSERT INTO sessions (id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at, deleted)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  ON CONFLICT(node_id, id) DO UPDATE SET
    project_path = excluded.project_path,
    title = CASE
      WHEN sessions.custom_title != '' THEN sessions.custom_title
      ELSE excluded.title
    END,
    last_prompt = CASE
      WHEN excluded.last_prompt != '' THEN excluded.last_prompt
      ELSE sessions.last_prompt
    END,
    turns = MAX(sessions.turns, excluded.turns),
    size_bytes = MAX(sessions.size_bytes, excluded.size_bytes),
    updated_at = MAX(sessions.updated_at, excluded.updated_at)
`);

const stmtRegisterLocalSession = workbenchDb.prepare(`
  INSERT INTO sessions (id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at, deleted)
  VALUES (?, ?, ?, ?, '', '', 1, 0, ?, 0)
  ON CONFLICT(node_id, id) DO UPDATE SET
    deleted = 0,
    updated_at = MAX(sessions.updated_at, excluded.updated_at)
`);

const stmtRenameSession = workbenchDb.prepare(`
  UPDATE sessions
  SET custom_title = ?, title = ?, updated_at = ?
  WHERE id = ?
`);

const stmtSoftDeleteSession = workbenchDb.prepare(`
  UPDATE sessions
  SET deleted = 1, updated_at = ?
  WHERE id = ?
`);

const stmtUpsertNodeStatus = workbenchDb.prepare(`
  INSERT INTO node_status (node_id, online, last_sync_at)
  VALUES (?, ?, ?)
  ON CONFLICT(node_id) DO UPDATE SET
    online = excluded.online,
    last_sync_at = CASE
      WHEN excluded.last_sync_at > 0 THEN excluded.last_sync_at
      ELSE node_status.last_sync_at
    END
`);

function loadCustomSessionTitles() {
  try {
    if (fs.existsSync(SESSION_TITLES_FILE)) {
      return JSON.parse(fs.readFileSync(SESSION_TITLES_FILE, 'utf8')) || {};
    }
  } catch {}
  return {};
}

function saveCustomSessionTitle(sid, newTitle) {
  const map = loadCustomSessionTitles();
  if (newTitle) {
    map[sid] = newTitle;
  } else {
    delete map[sid];
  }
  try {
    fs.writeFileSync(SESSION_TITLES_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch {}
  try {
    if (newTitle) {
      stmtRenameSession.run(newTitle, newTitle, Date.now(), sid);
    }
  } catch {}
}

function normalizeToTopProjectPath(node, rawRemotePath) {
  const remoteRoot = ((node && node.remoteWorkDir) || '/root/work').replace(/\/+$/, '') || '/root/work';
  const clean = String(rawRemotePath || remoteRoot).replace(/\/+$/, '') || remoteRoot;
  if (clean === remoteRoot) return remoteRoot;
  if (clean.startsWith(remoteRoot + '/')) {
    const rel = clean.slice(remoteRoot.length + 1);
    const topSeg = rel.split('/')[0];
    if (topSeg) return `${remoteRoot}/${topSeg}`;
  }
  return remoteRoot;
}

function upsertProjectInSqlite(node, remotePath, name, pinnedVisible = 0) {
  const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const cleanPath = normalizeToTopProjectPath(node, remotePath);
  const rel = cleanPath === remoteRoot
    ? ''
    : cleanPath.slice(remoteRoot.length + 1);
  const localPath = rel ? path.join(node.localWorkDir, rel) : node.localWorkDir;
  const displayName = cleanPath === remoteRoot ? `${node.localWorkAlias} (主工作区)` : path.basename(cleanPath);
  const key = `${node.id}::${cleanPath}`;
  stmtUpsertProject.run(key, node.id, cleanPath, localPath, displayName, pinnedVisible ? 1 : 0, Date.now());
  return { key, cleanPath, localPath, displayName };
}

// Titles the workbench makes up before a session has a real one
// ("会话 1a2b3c4d" from the scan, "<project> · 终端" for new tabs, "对话 …" / "终端 (…)" for pty tabs)
function isPlaceholderSessionTitle(title) {
  const t = String(title || '').trim();
  return !t || /^(会话|对话) [0-9a-f]{8}$/i.test(t) || / · 终端$/.test(t) || /^终端 \(.*\)$/.test(t);
}

function registerSessionInSqlite({ id, nodeId, cwd, title }) {
  if (!id) return;
  const node = getNodeById(nodeId);
  const cleanCwd = normalizeToTopProjectPath(node, cwd);
  upsertProjectInSqlite(node, cleanCwd, path.basename(cleanCwd), 1);
  stmtRegisterLocalSession.run(id, node.id, cleanCwd, title || `会话 ${id.slice(0, 8)}`, Date.now());
}

async function syncSingleNodeToSqlite(node, customTitles) {
  ensureNodeLocalDirAndSymlink(node);
  const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';

  // 1. Always index Mac local subdirectories into SQLite immediately
  upsertProjectInSqlite(node, remoteRoot, `${node.localWorkAlias} (主工作区)`, 0);
  try {
    const entries = await fsp.readdir(node.localWorkDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'uploads') {
        upsertProjectInSqlite(node, `${remoteRoot}/${e.name}`, e.name, 0);
      }
    }
  } catch {}

  // 1b. Index local Claude chat mirror (sshfs target) so sidebar still works when mount is up
  try {
    ensureNodeChatsFields(node);
    const localSessions = claudeChatsMount.listLocalChatSessions(node.id);
    const nowLocal = Date.now();
    for (const s of localSessions) {
      const projName = s.projectName || 'chats';
      const fPath = `${remoteRoot}/.claude-chats/${projName}`;
      upsertProjectInSqlite(node, fPath, `本机对话 · ${projName}`, 0);
      stmtUpsertSessionFromScan.run(
        s.id,
        node.id,
        fPath,
        `会话 ${String(s.id).slice(0, 8)}`,
        '',
        '',
        1,
        Number(s.sizeBytes || 0),
        Number(s.updatedAt || nowLocal)
      );
    }
  } catch {}

  // 2. If SSH is enabled & configured, scan remote folders & .jsonl sessions and upsert into SQLite
  if (node.enabled && node.sshHost) {
    const py = buildRemoteScanPy(remoteRoot);
    const b64 = Buffer.from(py, 'utf8').toString('base64');
    const r = await runCmd('ssh', [
      '-o', 'ConnectTimeout=4',
      '-o', 'ClearAllForwardings=yes',
      node.sshHost,
      `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
    ], 6500);

    if (r.exitCode === 0 && r.stdout.trim()) {
      try {
        const parsed = JSON.parse(r.stdout.trim().split('\n').pop());
        if (parsed && Array.isArray(parsed.folders)) {
          if (parsed.resolvedWorkRoot && parsed.resolvedWorkRoot !== node.remoteWorkDir) {
            const oldRoot = node.remoteWorkDir;
            node.remoteWorkDir = parsed.resolvedWorkRoot;
            const allNodes = loadNodes();
            const target = allNodes.find((x) => x.id === node.id);
            if (target) {
              target.remoteWorkDir = parsed.resolvedWorkRoot;
              saveNodes(allNodes);
            }
            try {
              workbenchDb.prepare('DELETE FROM projects WHERE key = ?').run(`${node.id}::${oldRoot}`);
            } catch {}
          }
          const now = Date.now();
          workbenchDb.exec('BEGIN IMMEDIATE');
          try {
            for (const f of parsed.folders) {
              const fPath = normalizeToTopProjectPath(node, f.path);
              upsertProjectInSqlite(node, fPath, f.name, 0);
              for (const s of (f.sessions || [])) {
                const customTitle = customTitles[s.id] || '';
                const finalTitle = customTitle || s.title || `会话 ${String(s.id).slice(0, 8)}`;
                stmtUpsertSessionFromScan.run(
                  s.id,
                  node.id,
                  fPath,
                  finalTitle,
                  customTitle,
                  s.lastPrompt || '',
                  Number(s.turns || 1),
                  Number(s.sizeBytes || 0),
                  Number(s.updatedAt || now)
                );
              }
            }
            stmtUpsertNodeStatus.run(node.id, 1, now);
            workbenchDb.exec('COMMIT');
          } catch (txErr) {
            try { workbenchDb.exec('ROLLBACK'); } catch {}
            throw txErr;
          }
          return true;
        }
      } catch {}
    }
    // Note: on SSH timeout/failure, we ONLY mark online=0; we NEVER delete or clear existing projects/sessions in SQLite!
    stmtUpsertNodeStatus.run(node.id, 0, 0);
    return false;
  }

  stmtUpsertNodeStatus.run(node.id, 0, 0);
  return false;
}

let sqliteSyncInFlight = null;
let lastSqliteSyncAt = 0;

async function syncAllNodesToSqlite() {
  if (sqliteSyncInFlight) return sqliteSyncInFlight;
  sqliteSyncInFlight = (async () => {
    try {
      const customTitles = loadCustomSessionTitles();
      const nodes = loadNodes();
      await Promise.all(nodes.map((n) => syncSingleNodeToSqlite(n, customTitles)));
      lastSqliteSyncAt = Date.now();
    } catch {} finally {
      sqliteSyncInFlight = null;
    }
  })();
  return sqliteSyncInFlight;
}

function readTreeFromSqlite() {
  maybeHealWizardNodeBind();
  const nodes = loadNodes();
  const statusRows = workbenchDb.prepare('SELECT node_id, online, last_sync_at FROM node_status').all();
  const statusMap = new Map(statusRows.map((r) => [r.node_id, r]));

  // Ensure every node's local root & subdirs are present in SQLite
  for (const n of nodes) {
    ensureNodeLocalDirAndSymlink(n);
    const remoteRoot = (n.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
    upsertProjectInSqlite(n, remoteRoot, `${n.localWorkAlias} (主工作区)`, 0);
    try {
      const entries = fs.readdirSync(n.localWorkDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== 'uploads') {
          upsertProjectInSqlite(n, `${remoteRoot}/${e.name}`, e.name, 0);
        }
      }
    } catch {}
  }

  const projectRows = workbenchDb.prepare(`
    SELECT key, node_id, path, local_path, name, pinned_visible, updated_at
    FROM projects
    WHERE deleted = 0
  `).all();

  const sessionRows = workbenchDb.prepare(`
    SELECT id, node_id, project_path, title, custom_title, last_prompt, turns, size_bytes, updated_at
    FROM sessions
    WHERE deleted = 0
    ORDER BY updated_at DESC
  `).all();

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const foldersByKey = new Map();

  for (const p of projectRows) {
    const node = nodeMap.get(p.node_id);
    if (!node) continue;
    const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
    const st = statusMap.get(node.id);
    foldersByKey.set(p.key, {
      key: p.key,
      path: p.path,
      localPath: p.local_path,
      name: p.path === remoteRoot ? `${node.localWorkAlias} (主工作区)` : p.name,
      nodeId: node.id,
      nodeName: node.name,
      nodeBadge: node.badge,
      sshHost: node.sshHost || '',
      remoteWorkDir: remoteRoot,
      localWorkDir: node.localWorkDir,
      localWorkAlias: node.localWorkAlias,
      pinnedVisible: Boolean(p.pinned_visible),
      online: st ? Boolean(st.online) : false,
      sessions: [],
    });
  }

  for (const s of sessionRows) {
    const node = nodeMap.get(s.node_id);
    if (!node) continue;
    // Never-used sessions only carry a placeholder title: keep them out of the sidebar
    // (they show up as soon as the first prompt gives them a real title)
    if (!s.custom_title && isPlaceholderSessionTitle(s.title)) continue;
    const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
    const fKey = `${node.id}::${s.project_path}`;
    if (!foldersByKey.has(fKey)) {
      const info = upsertProjectInSqlite(node, s.project_path, path.basename(s.project_path), 0);
      const st = statusMap.get(node.id);
      foldersByKey.set(fKey, {
        key: fKey,
        path: info.cleanPath,
        localPath: info.localPath,
        name: info.displayName,
        nodeId: node.id,
        nodeName: node.name,
        nodeBadge: node.badge,
        sshHost: node.sshHost || '',
        remoteWorkDir: remoteRoot,
        localWorkDir: node.localWorkDir,
        localWorkAlias: node.localWorkAlias,
        pinnedVisible: false,
        online: st ? Boolean(st.online) : false,
        sessions: [],
      });
    }
    const folder = foldersByKey.get(fKey);
    folder.sessions.push({
      id: s.id,
      title: s.custom_title || s.title,
      lastPrompt: s.last_prompt,
      cwd: s.project_path,
      updatedAt: s.updated_at,
      sizeBytes: s.size_bytes,
      turns: s.turns,
      existsOnDisk: true,
      nodeId: node.id,
      nodeName: node.name,
      nodeBadge: node.badge,
      sshHost: node.sshHost || '',
      localWorkDir: node.localWorkDir,
      localWorkAlias: node.localWorkAlias,
      localPath: folder.localPath,
    });
  }

  const allFolders = [];
  const nodeStates = nodes.map((n) => {
    const remoteRoot = (n.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
    const nodeFolders = Array.from(foldersByKey.values())
      .filter((f) => f.nodeId === n.id)
      .sort((a, b) => {
        if (a.path === remoteRoot && b.path !== remoteRoot) return -1;
        if (b.path === remoteRoot && a.path !== remoteRoot) return 1;
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      });
    for (const f of nodeFolders) allFolders.push(f);
    const st = statusMap.get(n.id);
    return {
      ...n,
      online: st ? Boolean(st.online) : false,
      lastSyncAt: st ? st.last_sync_at : 0,
      projectCount: nodeFolders.length,
      sessionCount: nodeFolders.reduce((acc, f) => acc + f.sessions.length, 0),
    };
  });

  return {
    ok: true,
    source: 'sqlite',
    dbPath: WORKBENCH_DB_FILE,
    nodes: nodeStates,
    folders: allFolders,
  };
}

// Background SQLite sync daemon (every 10 seconds, non-blocking)
const sqliteSyncTimer = setInterval(() => {
  syncAllNodesToSqlite().catch(() => {});
}, 10000);
if (sqliteSyncTimer && typeof sqliteSyncTimer.unref === 'function') sqliteSyncTimer.unref();
syncAllNodesToSqlite().catch(() => {});

// ============================================================================
// 2. Persistent Multi-Tab SSH Terminal Sessions (node-pty)
// ============================================================================
const activePtyTabs = new Map();

async function getOrCreatePtyTab({ tabId, sessionId, title, cwd, resume, mode, nodeId, sshHost }) {
  if (activePtyTabs.has(tabId)) {
    const existing = activePtyTabs.get(tabId);
    if (!existing.exited) {
      if (title && title !== existing.title) existing.title = title;
      return existing;
    }
    activePtyTabs.delete(tabId);
  }

  const node = getNodeById(nodeId || sshHost);
  const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const targetCwd = (cwd && String(cwd).startsWith('/')) ? String(cwd) : remoteRoot;
  const targetSshHost = sshHost || node.sshHost || '';
  const sid = sessionId || crypto.randomUUID();
  const isShell = mode === 'shell';
  registerSessionInSqlite({ id: sid, nodeId: node.id, cwd: targetCwd, title });

  const launcherJs = path.join(__dirname, 'native-ssh-session.js');
  const launcherSh = path.join(__dirname, 'native-ssh-session.sh');
  const bashBin = platform.findBash();
  const useJsLauncher = cfg.IS_WIN || !bashBin || !fs.existsSync(launcherSh);
  const ptyFile = useJsLauncher ? process.execPath : bashBin;
  const ptyArgs = useJsLauncher
    ? [launcherJs, String(tabId), targetCwd, targetSshHost]
    : [launcherSh, String(tabId), targetCwd, targetSshHost];
  const sshUser = node.sshUser || node.user || 'root';
  const sshPortNum = Number(node.sshPort || node.port || 22);
  const hostName = String(node.hostName || '').trim();
  // Askpass tickets are keyed by host; password may be stored under IP and/or alias.
  const secretHosts = [...new Set([targetSshHost, hostName, node.configAlias].filter(Boolean).map((h) => String(h).trim()))];
  let authMethod = String(node.authMethod || '').trim();
  let secretHost = targetSshHost || hostName;
  let secretRec = null;
  for (const h of secretHosts) {
    const rec = sshCreds.get({ host: h, user: sshUser, port: sshPortNum });
    if (!rec) continue;
    if (!authMethod && rec.authMethod) authMethod = String(rec.authMethod);
    const method = authMethod || rec.authMethod || 'password';
    if (method === 'password' && rec.password) { secretHost = h; authMethod = 'password'; secretRec = rec; break; }
    if (method === 'identityFile') { secretHost = h; authMethod = method; secretRec = rec; break; }
    if (method !== 'password') { secretHost = h; authMethod = method; secretRec = rec; break; }
  }
  if (!authMethod) {
    const fallback = secretHosts.map((h) => sshCreds.get({ host: h, user: sshUser, port: sshPortNum })).find(Boolean);
    authMethod = (fallback && fallback.authMethod) || 'password';
    secretRec = fallback || null;
  }
  // Mirror secret onto alias + IP so askpass / argv routers both hit.
  if (secretRec && (secretRec.password || secretRec.passphrase)) {
    for (const h of secretHosts) {
      try {
        sshCreds.remember({
          host: h,
          user: sshUser,
          port: sshPortNum,
          authMethod,
          identityFile: node.identityFile || secretRec.identityFile || '',
          configAlias: targetSshHost,
        }, {
          password: secretRec.password || undefined,
          passphrase: secretRec.passphrase || undefined,
          persistDisk: !!secretRec.persistDisk,
        });
      } catch {}
    }
  }
  const sshConn = {
    host: secretHost,
    user: sshUser,
    port: sshPortNum,
    authMethod,
    identityFile: node.identityFile,
    configAlias: targetSshHost,
  };
  let sshEnv = {
    ...process.env,
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
    PATH: PATH_ENV,
    TAKT_SSH_HOST: targetSshHost,
    TAKT_SSH_HOSTNAME: hostName || targetSshHost,
    TAKT_SSH_PORT: String(sshConn.port),
    TAKT_SSH_USER: String(sshConn.user),
    TAKT_SSH_AUTH: String(sshConn.authMethod || ''),
    TAKT_SSH_IDENTITY: String(sshConn.identityFile || ''),
  };
  try {
    const extra = await sshExec.nativeEnv(sshConn);
    sshEnv = { ...sshEnv, ...extra };
  } catch (e) {
    // Keep going: password auth can still prompt in the PTY if BatchMode is off.
    sshEnv.TAKT_SSH_SECRET_MISSING = e && e.code === 'secret_missing' ? '1' : '1';
    sshEnv.TAKT_SSH_SECRET_ERROR = String((e && e.message) || e || '').slice(0, 240);
  }
  const ptyProc = pty.spawn(ptyFile, ptyArgs, {
    name: 'xterm-256color',
    cols: 120,
    rows: 36,
    cwd: node.localWorkDir || LOCAL_WORK_DIR,
    env: sshEnv,
  });

  const tabObj = {
    tabId,
    sessionId: sid,
    title: title || (isShell ? `终端 (${path.basename(targetCwd)})` : `对话 ${sid.slice(0, 8)}`),
    cwd: targetCwd,
    nodeId: node.id,
    nodeName: node.name,
    nodeBadge: node.badge,
    sshHost: targetSshHost,
    localWorkDir: node.localWorkDir,
    localWorkAlias: node.localWorkAlias,
    mode: isShell ? 'shell' : 'claude',
    createdAt: Date.now(),
    ptyProc,
    clients: new Set(),
    scrollback: [],
    scrollbackBytes: 0,
    exited: false,
    exitCode: null,
  };

  const MAX_SCROLLBACK_BYTES = 256 * 1024;

  ptyProc.onData((chunk) => {
    tabObj.scrollback.push(chunk);
    tabObj.scrollbackBytes += Buffer.byteLength(chunk, 'utf8');
    while (tabObj.scrollbackBytes > MAX_SCROLLBACK_BYTES && tabObj.scrollback.length > 1) {
      const removed = tabObj.scrollback.shift();
      tabObj.scrollbackBytes -= Buffer.byteLength(removed, 'utf8');
    }

    const msg = JSON.stringify({ type: 'output', tabId, data: chunk });
    for (const ws of tabObj.clients) {
      if (ws.readyState === 1) {
        try { ws.send(msg); } catch {}
      }
    }
  });

  ptyProc.onExit(({ exitCode, signal }) => {
    tabObj.exited = true;
    tabObj.exitCode = exitCode;
    const msg = JSON.stringify({ type: 'exit', tabId, exitCode, signal });
    for (const ws of tabObj.clients) {
      if (ws.readyState === 1) {
        try { ws.send(msg); } catch {}
      }
    }
    activePtyTabs.delete(tabId);
  });

  activePtyTabs.set(tabId, tabObj);
  return tabObj;
}

function sanitizeTmuxSessionId(tabId) {
  const safe = String(tabId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28) || 'main';
  return `takt_${safe}`;
}

function closePtyTab(tabId, explicitNodeId) {
  const tab = activePtyTabs.get(tabId);
  const node = getNodeById(explicitNodeId || (tab && tab.nodeId));
  const targetHost = (tab && tab.sshHost) || (node && node.sshHost) || '';
  const tmuxSess = sanitizeTmuxSessionId(tabId);
  docktermTabs.delete(`${targetHost}::${tmuxSess}`);
  if (targetHost) {
    const killCmd = `tmux kill-session -t ${shSingleQuote(tmuxSess)} >/dev/null 2>&1 || true`;
    const conn = {
      host: (node && node.hostName) || targetHost,
      user: (node && (node.sshUser || node.user)) || 'root',
      port: Number((node && (node.sshPort || node.port)) || 22),
      authMethod: (node && node.authMethod) || undefined,
      identityFile: node && node.identityFile,
      configAlias: targetHost,
    };
    // Prefer in-process exec (password/askpass aware); fall back to plain ssh argv router.
    Promise.resolve()
      .then(() => sshExec.execCommand(conn, killCmd, { timeoutMs: 4000 }))
      .catch(() => runCmd('ssh', [
        '-o', 'ConnectTimeout=3',
        '-o', 'ClearAllForwardings=yes',
        targetHost,
        killCmd,
      ], 4000))
      .catch(() => {});
  }

  if (!tab) return false;
  activePtyTabs.delete(tabId);
  try {
    tab.ptyProc.kill();
  } catch {}
  for (const ws of tab.clients) {
    try { ws.close(); } catch {}
  }
  tab.clients.clear();
  return true;
}

// ============================================================================
// 3. Multi-Node Session File Browser & Preview Helpers (Mac Local Path Priority)
// ============================================================================
function normalizeComparePath(p) {
  const norm = String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return cfg.IS_WIN ? norm.toLowerCase() : norm;
}

function isPathInside(candidate, root) {
  if (!candidate || !root) return false;
  let c = path.resolve(String(candidate));
  let r = path.resolve(String(root));
  if (process.platform === 'win32') {
    c = c.toLowerCase();
    r = r.toLowerCase();
  }
  if (c === r) return true;
  const rWithSep = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(rWithSep);
}

function getAuthorizedLocalRoots() {
  const roots = [
    BASE_TAKT_DIR,
    LOCAL_WORK_DIR,
    REMOTE_FILE_CACHE_DIR,
    CHAT_IMAGE_CACHE_DIR,
    TAKT_CACHE_DIR,
  ];
  if (KOREA_WORKSPACE_DIR) roots.push(KOREA_WORKSPACE_DIR);
  if (cfg.IS_DARWIN && cfg.HOME) roots.push(cfg.HOME);
  try {
    const chatsRoot = claudeChatsMount.getChatsRoot();
    if (chatsRoot) roots.push(chatsRoot);
  } catch {}
  try {
    for (const n of loadNodes()) {
      if (n && n.localWorkDir) roots.push(n.localWorkDir);
      if (n && n.claudeChatsLocalDir) roots.push(n.claudeChatsLocalDir);
    }
  } catch {}
  try {
    const prefs = uiPrefs.load();
    if (prefs.workDir) roots.push(prefs.workDir);
    if (prefs.chatsDir) roots.push(prefs.chatsDir);
    for (const d of uiPrefs.normalizeExtraDirs(prefs.extraDirs || [])) roots.push(d);
    for (const pr of uiPrefs.normalizeProjectRoots(prefs.projectRoots || [])) roots.push(pr);
    for (const proj of (prefs.projects || [])) {
      if (proj && proj.mainDir && platform.pathLooksLocal(proj.mainDir)) roots.push(proj.mainDir);
      for (const sd of (proj && proj.subDirs) || []) {
        if (sd && platform.pathLooksLocal(sd)) roots.push(sd);
      }
    }
  } catch {}
  return roots.filter(Boolean).map((p) => path.resolve(String(p)));
}

function resolveRealPathOrParent(p) {
  let cur = path.resolve(String(p));
  const suffix = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const rp = fs.realpathSync(cur);
      return suffix.length ? path.join(rp, ...suffix.reverse()) : rp;
    } catch {
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      suffix.push(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(String(p));
}

function isAuthorizedLocalPath(candidate, opts = {}) {
  if (!candidate) return false;
  const resolved = path.resolve(String(candidate));
  const realTarget = resolveRealPathOrParent(resolved);
  try {
    const privacy = require('../mcp-server/privacy-shield');
    if (
      privacy
      && typeof privacy.isBlockedSecretPath === 'function'
      && (privacy.isBlockedSecretPath(resolved) || privacy.isBlockedSecretPath(realTarget))
    ) {
      return false;
    }
  } catch {}
  const roots = Array.isArray(opts.roots) && opts.roots.length
    ? opts.roots.filter(Boolean).map((p) => path.resolve(String(p)))
    : getAuthorizedLocalRoots();
  return roots.some((root) => isPathInside(resolved, root) && isPathInside(realTarget, root));
}

function inferNodeFromPathOrId(inputPath = '', nodeId = '') {
  const nodes = loadNodes();
  const rawCmp = normalizeComparePath(inputPath);
  // First check if raw path explicitly starts with a node's localWorkDir (sort longest first so work2 matches before work!)
  const sortedByLocalLen = [...nodes].sort((a, b) => normalizeComparePath(b.localWorkDir || '').length - normalizeComparePath(a.localWorkDir || '').length);
  for (const n of sortedByLocalLen) {
    const localCmp = normalizeComparePath(n.localWorkDir || '');
    if (localCmp && (rawCmp === localCmp || rawCmp.startsWith(localCmp + '/'))) {
      return n;
    }
    if (KOREA_WORKSPACE_DIR) {
      const docAliasDir = path.join(KOREA_WORKSPACE_DIR, n.localWorkAlias || 'work');
      const docAliasCmp = normalizeComparePath(docAliasDir);
      if (docAliasCmp && (rawCmp === docAliasCmp || rawCmp.startsWith(docAliasCmp + '/'))) {
        return n;
      }
    }
  }
  if (nodeId) {
    const byId = nodes.find((n) => n.id === nodeId || n.sshHost === nodeId || n.localWorkAlias === nodeId);
    if (byId) return byId;
  }
  return nodes[0];
}

function mapRemoteCwdToLocal(remoteCwd = '/root/work', nodeId = '') {
  const node = inferNodeFromPathOrId(remoteCwd, nodeId);
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const docAliasBase = KOREA_WORKSPACE_DIR ? path.join(KOREA_WORKSPACE_DIR, node.localWorkAlias || 'work') : '';

  const rawTrim = String(remoteCwd || remoteBase).trim();
  const cleanSlash = rawTrim.replace(/\\/g, '/').replace(/\/+$/, '') || remoteBase;
  const cleanNorm = normalizeComparePath(cleanSlash);
  const localNorm = normalizeComparePath(localBase);
  const remoteNorm = normalizeComparePath(remoteBase);
  const docAliasNorm = docAliasBase ? normalizeComparePath(docAliasBase) : '';

  if (cleanNorm === localNorm || cleanNorm === remoteNorm || (docAliasNorm && cleanNorm === docAliasNorm)) {
    return localBase;
  }
  if (localNorm && cleanNorm.startsWith(localNorm + '/')) {
    const resolved = path.resolve(rawTrim);
    if (isPathInside(resolved, localBase)) return resolved;
  }
  if (docAliasNorm && cleanNorm.startsWith(docAliasNorm + '/')) {
    const rel = cleanSlash.slice(docAliasNorm.length + 1);
    const resolved = path.resolve(localBase, rel);
    if (isPathInside(resolved, localBase)) return resolved;
  }
  if (remoteNorm && cleanNorm.startsWith(remoteNorm + '/')) {
    const rel = cleanSlash.slice(remoteNorm.length + 1);
    const resolved = path.resolve(localBase, rel);
    if (isPathInside(resolved, localBase)) return resolved;
  }
  if (cleanNorm.startsWith('/root/work/')) {
    const rel = cleanSlash.slice('/root/work/'.length);
    const resolved = path.resolve(localBase, rel);
    if (isPathInside(resolved, localBase)) return resolved;
  }
  return localBase;
}

function mapAnyCwdToRemote(inputCwd = '/root/work', nodeId = '') {
  const node = inferNodeFromPathOrId(inputCwd, nodeId);
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const localDir = mapRemoteCwdToLocal(inputCwd, node.id);
  const rel = path.relative(localBase, localDir).split(path.sep).join('/');
  return rel ? `${remoteBase}/${rel}` : remoteBase;
}

function cwdMapsToLocal(cwd, node) {
  const clean = String(cwd || '').trim().replace(/\/+$/, '');
  if (!clean || !clean.startsWith('/')) return true;
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const docAliasBase = KOREA_WORKSPACE_DIR ? path.join(KOREA_WORKSPACE_DIR, node.localWorkAlias || 'work') : '';
  return [localBase, remoteBase, docAliasBase, '/root/work'].filter(Boolean).some((b) => clean === b || clean.startsWith(`${b}/`));
}

function resolveAnyFilePathToLocalAndRemote(inputPath, sessionCwd = '/root/work', nodeId = '') {
  let raw = String(inputPath || '').trim();
  raw = raw.replace(/^['"`]+|['"`]+$/g, '');
  const lineMatch = raw.match(/^(.*?\.[a-zA-Z0-9_-]+):(\d+)(?::\d+)?$/);
  let lineNum = null;
  if (lineMatch) {
    raw = lineMatch[1];
    lineNum = Number(lineMatch[2]);
  }

  const node = inferNodeFromPathOrId(raw || sessionCwd, nodeId);
  const localBase = node.localWorkDir || LOCAL_WORK_DIR;
  const remoteBase = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
  const docAliasBase = KOREA_WORKSPACE_DIR ? path.join(KOREA_WORKSPACE_DIR, node.localWorkAlias || 'work') : '';
  const rawSlash = raw.replace(/\\/g, '/');
  const rawNorm = normalizeComparePath(rawSlash);
  const localNorm = normalizeComparePath(localBase);
  const docAliasNorm = docAliasBase ? normalizeComparePath(docAliasBase) : '';

  let remotePath = '';
  let localPath = '';

  if (localNorm && (rawNorm === localNorm || rawNorm.startsWith(localNorm + '/'))) {
    const candidate = path.resolve(raw);
    if (isPathInside(candidate, localBase)) {
      localPath = candidate;
      const rel = path.relative(localBase, localPath).split(path.sep).join('/');
      remotePath = rel ? `${remoteBase}/${rel}` : remoteBase;
    } else {
      localPath = '';
    }
  } else if (docAliasNorm && (rawNorm === docAliasNorm || rawNorm.startsWith(docAliasNorm + '/'))) {
    const rel = rawSlash.slice(docAliasNorm.length).replace(/^\/+/, '');
    const candidate = path.resolve(localBase, rel);
    if (isPathInside(candidate, localBase)) {
      localPath = candidate;
      const safeRel = path.relative(localBase, localPath).split(path.sep).join('/');
      remotePath = safeRel ? `${remoteBase}/${safeRel}` : remoteBase;
    } else {
      localPath = '';
    }
  } else if (raw === remoteBase || raw.startsWith(remoteBase + '/')) {
    remotePath = path.posix.normalize(raw);
    const rel = remotePath.slice(remoteBase.length).replace(/^\/+/, '');
    const candidate = path.resolve(localBase, rel);
    localPath = isPathInside(candidate, localBase) ? candidate : '';
  } else if (raw === '/root/work' || raw.startsWith('/root/work/')) {
    const rel = raw.slice('/root/work'.length).replace(/^\/+/, '');
    const candidate = path.resolve(localBase, rel);
    if (isPathInside(candidate, localBase)) {
      localPath = candidate;
      const safeRel = path.relative(localBase, localPath).split(path.sep).join('/');
      remotePath = safeRel ? `${remoteBase}/${safeRel}` : remoteBase;
    } else {
      localPath = '';
      remotePath = path.posix.normalize(raw);
    }
  } else if (cfg.IS_DARWIN && raw.startsWith(cfg.HOME + '/')) {
    localPath = path.resolve(raw);
    remotePath = localPath;
  } else if (raw.startsWith('/')) {
    remotePath = path.posix.normalize(raw);
    localPath = '';
  } else if (raw === '~' || raw.startsWith('~/')) {
    remotePath = raw; // node home: only reachable over SSH
    localPath = '';
  } else if (!cwdMapsToLocal(sessionCwd, node)) {
    // Session runs outside the synced work dir: the file only exists on the node
    remotePath = path.posix.normalize(path.posix.join(String(sessionCwd).trim(), raw));
    localPath = '';
  } else {
    const baseLocal = mapRemoteCwdToLocal(sessionCwd, node.id);
    const candidate = path.resolve(baseLocal, raw);
    if (isPathInside(candidate, localBase)) {
      localPath = candidate;
      const rel = path.relative(localBase, localPath).split(path.sep).join('/');
      remotePath = rel ? `${remoteBase}/${rel}` : remoteBase;
    } else {
      localPath = '';
      const baseRemote = mapAnyCwdToRemote(sessionCwd, node.id);
      remotePath = path.posix.normalize(path.posix.join(baseRemote, raw));
    }
  }

  return { localPath, remotePath, lineNum, node };
}

// ---- Shared recursive directory watchers for the live file tree (one fs.watch per root, ref-counted) ----
const FILE_WATCH_IGNORE = /(^|[\\/])(\.git|node_modules|__pycache__|\.DS_Store|\.stfolder|\.stversions|dist|build|\.next|\.st[^\\/]*)([\\/]|$)/;
const fileWatchers = new Map(); // localRoot -> { watcher, subs:Set<fn>, timer }
function subscribeFileChanges(localRoot, cb) {
  if (!localRoot) return null;
  let entry = fileWatchers.get(localRoot);
  if (!entry) {
    let watcher;
    try {
      entry = { watcher: null, subs: new Set(), timer: null };
      const fire = () => {
        if (entry.timer) return;
        entry.timer = setTimeout(() => { entry.timer = null; entry.subs.forEach((fn) => { try { fn(); } catch {} }); }, 250);
      };
      watcher = fs.watch(localRoot, { recursive: true }, (_evt, filename) => {
        if (filename && FILE_WATCH_IGNORE.test(String(filename))) return;
        fire();
      });
      watcher.on('error', () => {});
      entry.watcher = watcher;
    } catch {
      return null;
    }
    fileWatchers.set(localRoot, entry);
  }
  entry.subs.add(cb);
  return () => {
    entry.subs.delete(cb);
    if (entry.subs.size === 0) {
      try { entry.watcher.close(); } catch {}
      if (entry.timer) clearTimeout(entry.timer);
      if (fileWatchers.get(localRoot) === entry) fileWatchers.delete(localRoot);
    }
  };
}

async function buildFileTree(localRoot, remoteRoot, node, maxDepth = 4) {
  const IGNORE = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', '.stfolder', '.stversions', 'dist', 'build', '.next']);
  const localBase = (node && node.localWorkDir) || LOCAL_WORK_DIR;
  const remoteBase = ((node && node.remoteWorkDir) || '/root/work').replace(/\/+$/, '') || '/root/work';

  async function walkLocal(dir, depth) {
    if (depth > maxDepth) return [];
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const items = [];
    for (const e of entries) {
      if (IGNORE.has(e.name) || e.name.startsWith('.st')) continue;
      const fullLocal = path.join(dir, e.name);
      const relFromWork = path.relative(localBase, fullLocal).split(path.sep).join('/');
      const fullRemote = relFromWork ? `${remoteBase}/${relFromWork}` : remoteBase;
      const relFromProject = path.relative(localRoot, fullLocal).split(path.sep).join('/');

      try {
        const st = await fsp.stat(fullLocal);
        if (e.isDirectory()) {
          const children = await walkLocal(fullLocal, depth + 1);
          items.push({
            name: e.name,
            type: 'dir',
            path: fullLocal,
            localPath: fullLocal,
            remotePath: fullRemote,
            relPath: relFromProject,
            mtime: Math.round(st.mtimeMs),
            children,
          });
        } else if (e.isFile()) {
          items.push({
            name: e.name,
            type: 'file',
            path: fullLocal,
            localPath: fullLocal,
            remotePath: fullRemote,
            relPath: relFromProject,
            size: st.size,
            mtime: Math.round(st.mtimeMs),
            ext: path.extname(e.name).toLowerCase(),
          });
        }
      } catch {}
    }
    items.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
    return items;
  }

  try {
    await fsp.mkdir(localRoot, { recursive: true });
  } catch {}
  const tree = await walkLocal(localRoot, 1);
  return {
    ok: true,
    nodeId: node.id,
    nodeBadge: node.badge,
    nodeName: node.name,
    localWorkAlias: node.localWorkAlias,
    root: localRoot,
    localRoot,
    remoteRoot: mapAnyCwdToRemote(remoteRoot, node.id),
    items: tree,
    source: 'mac-local',
  };
}

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.stl': 'model/stl',
  '.obj': 'text/plain; charset=utf-8',
};

// ============================================================================
// 4. Bottom Status Bar Aggregator (Multi-Node SSH + Tailscale + MCP + Syncthing)
// ============================================================================
async function getCombinedSystemStatus() {
  let mcpData = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const res = await fetch(mcpHttpUrl('/system-status'), { signal: ctrl.signal });
    clearTimeout(timer);
    if (res.ok) {
      mcpData = await res.json();
    }
  } catch {}

  let localTailscaleOk = false;
  let localTailscaleIp = '';
  try {
    const tsBin = fs.existsSync('/Applications/Tailscale.app/Contents/MacOS/Tailscale')
      ? '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
      : 'tailscale';
    const tsRes = await runCmd(tsBin, ['ip', '-4'], 1500);
    const candidate = (tsRes.stdout || '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => /^100\.\d+\.\d+\.\d+$/.test(l));
    if (candidate) {
      localTailscaleOk = true;
      localTailscaleIp = candidate;
    } else {
      const ifRes = await runCmd('/sbin/ifconfig', [], 1500);
      const m = (ifRes.stdout || '').match(/inet\s+(100\.\d+\.\d+\.\d+)\s+-->/);
      if (m) {
        localTailscaleOk = true;
        localTailscaleIp = m[1];
      }
    }
  } catch {}

  const nodesStatus = mcpData?.nodesStatus || {};
  const nodeEntries = Object.values(nodesStatus);
  const onlineNodeEntries = nodeEntries.filter((n) => n && n.online);
  const anyNodeOnline = onlineNodeEntries.length > 0 || Boolean(mcpData?.remoteCli?.online);
  const anyMcpOk = nodeEntries.some((n) => n && n.mcpOk) || Boolean(mcpData?.mcpStatus?.ok);
  const totalCliProcs = nodeEntries.reduce((acc, n) => acc + Number(n?.processCount || 0), 0) || (mcpData?.remoteCli?.processCount ?? activePtyTabs.size);
  const bestPing = onlineNodeEntries.length > 0
    ? Math.min(...onlineNodeEntries.map((n) => Number(n.pingMs || 999)))
    : (mcpData?.mcpStatus?.pingMs || null);
  const activeHostSummary = onlineNodeEntries.length > 0
    ? onlineNodeEntries.map((n) => n.sshHost).join('+')
    : String((nodeEntries[0] && nodeEntries[0].sshHost) || '');
  const egressIp = String(onlineNodeEntries[0]?.egressIp || mcpData?.remoteCli?.egressIp || '');
  const ingressIp = String(onlineNodeEntries[0]?.ingressIp || '');
  const lockedEgressSet = new Set(
    String(process.env.CLAUDEBRIDGE_LOCKED_EGRESS_IPS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const remoteTailscaleOk = Boolean(mcpData?.remoteCli?.tailscaleOk);
  const remoteTailscaleIp = mcpData?.remoteCli?.tailscaleIp || '';

  return {
    ok: true,
    ssh: {
      online: anyNodeOnline,
      host: activeHostSummary,
      ingressIp,
      egressIp,
      egressLocked: Boolean(egressIp && lockedEgressSet.has(egressIp)),
      pingMs: bestPing,
      remoteCliProcesses: totalCliProcs,
      activeWorkbenchTabs: activePtyTabs.size,
      onlineNodesCount: onlineNodeEntries.length,
      totalNodesCount: nodeEntries.length || 1,
    },
    nodesStatus,
    tailscale: {
      ok: remoteTailscaleOk || localTailscaleOk,
      remoteDaemonActive: remoteTailscaleOk,
      remoteIp: remoteTailscaleIp,
      localIp: localTailscaleIp,
    },
    mcp: {
      ok: anyMcpOk,
      localHttpOk: Boolean(mcpData?.mcpStatus?.localMcpOk),
      remoteTunnelOk: anyMcpOk || Boolean(mcpData?.mcpStatus?.remoteTunnelOk),
      edaBridgeOk: Boolean(mcpData?.mcpStatus?.edaBridgeOk),
      tools: mcpData?.mcpStatus?.tools || 0,
    },
    syncthing: {
      ok: Boolean(mcpData?.diskSync?.connected) || (mcpData?.diskSync?.inSyncFiles > 0),
      connected: Boolean(mcpData?.diskSync?.connected),
      state: mcpData?.diskSync?.state || 'idle',
      inSyncFiles: mcpData?.diskSync?.inSyncFiles || 0,
      globalFiles: mcpData?.diskSync?.globalFiles || 0,
      needFiles: mcpData?.diskSync?.needFiles || 0,
      needBytes: mcpData?.diskSync?.needBytes || 0,
    },
    healing: Boolean(mcpData?.healing),
    timestamp: Date.now(),
  };
}

// ============================================================================
// 4B. DockTerm Chat Mode — incremental transcript reader + tmux screen inspector
//
// Each poll runs one small Python script on the node (over a ControlMaster socket) that
//   1. captures the *visible* tmux pane (status / permission prompt detection),
//   2. finds the Claude process running in that pane (its cwd + session id flags),
//   3. resolves the transcript `.jsonl` that process is writing, and
//   4. returns only the bytes appended since the last poll, pre-compacted to the
//      fields the chat view needs (tool results, images and file bodies are dropped).
// The server keeps the parsed rows per transcript and hands the browser deltas
// (`epoch` + `ver`), so a long conversation is transferred once, not every second.
// Older history is paged in on demand via /api/chat-history.
// ============================================================================
const DOCKTERM_NOISE_TAGS = [
  'command-name',
  'command-message',
  'command-args',
  'local-command-stdout',
  'local-command-stderr',
  'local-command-caveat',
  'system-reminder',
  'bash-stdout',
  'bash-stderr',
];
const DOCKTERM_NOISE_RE = new RegExp(`<(${DOCKTERM_NOISE_TAGS.join('|')})>[\\s\\S]*?<\\/\\1>`, 'g');

const DOCKTERM_INITIAL_BYTES = 2 * 1024 * 1024; // first load: last ~2 MB of the transcript
const DOCKTERM_HISTORY_BYTES = 2 * 1024 * 1024; // each "load earlier" page
const DOCKTERM_POLL_MAX_BYTES = 8 * 1024 * 1024; // cap per incremental poll
const DOCKTERM_MAX_TEXT = 40000; // per text block, applied on the node before transfer

function stripDocktermNoise(s) {
  return String(s || '')
    .replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, (_, cmd) => `! ${cmd.trim()}`)
    .replace(DOCKTERM_NOISE_RE, '')
    .replace(/\[Request interrupted by user[^\]]*\]/g, '')
    .trim();
}

function docktermBasename(p) {
  if (typeof p !== 'string' || !p) return '';
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || p;
}

function docktermTrim(v, max) {
  if (typeof v !== 'string') return '';
  const one = v.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function summarizeDocktermTool(name, input) {
  const inp = (input && typeof input === 'object') ? input : {};
  switch (name) {
    case 'Edit':
    case 'Write':
    case 'Read':
    case 'MultiEdit':
    case 'NotebookEdit':
      return docktermBasename(inp.file_path ?? inp.notebook_path);
    case 'Bash':
      return docktermTrim(inp.command, 120) || docktermTrim(inp.description, 120);
    case 'Grep':
    case 'Glob':
      return docktermTrim(inp.pattern, 80);
    case 'Task':
    case 'Agent':
      return docktermTrim(inp.description ?? inp.prompt, 100);
    case 'WebFetch': {
      const u = typeof inp.url === 'string' ? inp.url : '';
      try { return new URL(u).hostname; } catch { return docktermTrim(u, 80); }
    }
    case 'WebSearch':
      return docktermTrim(inp.query, 80);
    case 'TodoWrite': {
      const n = Array.isArray(inp.todos) ? inp.todos.length : Number(inp.todos || 0);
      return n ? `${n} item${n === 1 ? '' : 's'}` : '';
    }
    default:
      return docktermTrim(
        inp.file_path ?? inp.path ?? inp.command ?? inp.pattern ?? inp.query ?? inp.description ?? inp.url,
        80
      );
  }
}

/**
 * Turn compacted transcript records into chat rows.
 * `ctx` carries state across chunks: toolById (tool_use rows awaiting a result),
 * orphanResults (results whose tool_use lives in a chunk not loaded yet), lastUserText (dedupe).
 */
function parseTranscriptRecords(records, ctx, idPrefix) {
  const out = [];
  const setToolResult = (toolUseId, ok, images) => {
    const hit = ctx.toolById.get(toolUseId);
    if (!hit) {
      ctx.orphanResults.set(toolUseId, { ok, images });
      return;
    }
    let changed = false;
    if (hit.tool.ok !== ok) {
      hit.tool.ok = ok;
      changed = true;
    }
    if (images && images.length && !hit.tool.images) {
      hit.tool.images = images;
      changed = true;
    }
    if (changed && ctx.onToolUpdate) ctx.onToolUpdate(hit);
  };
  // Inline images stay on the node; rows carry a reference the UI resolves via /api/chat-image
  const imageRefs = (blocks, uuid) => (Array.isArray(blocks) ? blocks : [])
    .filter((b) => b && b.type === 'image' && Number.isInteger(b.off) && Number.isInteger(b.idx))
    .map((b) => ({ off: b.off, idx: b.idx, mt: typeof b.mt === 'string' ? b.mt : 'image/png', u: uuid || '' }));

  for (let i = 0; i < records.length; i++) {
    const obj = records[i];
    if (!obj || typeof obj !== 'object') continue;
    const t = obj.type;
    if (t !== 'user' && t !== 'assistant') continue;
    const content = obj.message && obj.message.content;
    const rawTs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    const ts = Number.isFinite(rawTs) ? rawTs : 0;
    const baseId = typeof obj.uuid === 'string' && obj.uuid ? obj.uuid : `${idPrefix}:${i}`;

    if (t === 'user') {
      const textParts = [];
      if (typeof content === 'string') {
        const clean = stripDocktermNoise(content);
        if (clean) textParts.push(clean);
      }
      let images = [];
      let unreadable = 0;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
            setToolResult(b.tool_use_id, !b.is_error, imageRefs(b.images, obj.uuid));
          } else if (b.type === 'text' && typeof b.text === 'string') {
            const clean = stripDocktermNoise(b.text);
            if (clean) textParts.push(clean);
          } else if (b.type === 'image' && !Number.isInteger(b.off)) {
            unreadable += 1;
          }
        }
        images = imageRefs(content, obj.uuid);
        if (unreadable > 0) textParts.push(unreadable === 1 ? '[图片]' : `[图片 ×${unreadable}]`);
      }
      if (textParts.length > 0 || images.length > 0) {
        const joined = textParts.join('\n\n');
        if (images.length || joined !== ctx.lastUserText) {
          const row = { id: baseId, role: 'user', ts, text: joined };
          if (images.length) row.images = images.slice(0, 12);
          out.push(row);
          ctx.lastUserText = joined;
        }
      }
      continue;
    }

    if (Array.isArray(content)) {
      const textParts = [];
      let sub = 0;
      const flushText = () => {
        if (!textParts.length) return;
        out.push({ id: `${baseId}:${sub++}`, role: 'assistant', ts, text: textParts.join('\n\n') });
        textParts.length = 0;
        ctx.lastUserText = null;
      };
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          const clean = stripDocktermNoise(b.text);
          if (clean && clean !== 'No response requested.') textParts.push(clean);
        } else if (b.type === 'tool_use' && typeof b.name === 'string') {
          flushText();
          const toolId = typeof b.id === 'string' && b.id ? b.id : `${baseId}:tool-${sub++}`;
          const row = {
            id: toolId,
            role: 'tool',
            ts,
            tool: { name: b.name, summary: summarizeDocktermTool(b.name, b.input), ok: null },
          };
          const inp = b.input && typeof b.input === 'object' ? b.input : {};
          const filePath = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.notebook_path === 'string' ? inp.notebook_path : '';
          if (filePath) row.tool.path = filePath;
          if (ctx.orphanResults.has(toolId)) {
            const res = ctx.orphanResults.get(toolId);
            row.tool.ok = res.ok;
            if (res.images && res.images.length) row.tool.images = res.images;
            ctx.orphanResults.delete(toolId);
          }
          out.push(row);
          ctx.toolById.set(toolId, row);
        }
      }
      flushText();
    } else if (typeof content === 'string') {
      const clean = stripDocktermNoise(content);
      if (clean && clean !== 'No response requested.') {
        out.push({ id: baseId, role: 'assistant', ts, text: clean });
        ctx.lastUserText = null;
      }
    }
  }
  return out;
}

function newTranscriptState(host, jsonlPath, startOffset) {
  return {
    host,
    path: jsonlPath,
    epoch: crypto.randomBytes(4).toString('hex'),
    startOffset,
    endOffset: startOffset,
    messages: [],
    byId: new Map(),
    toolById: new Map(),
    orphanResults: new Map(),
    lastUserText: null,
    model: '',
    effort: '',
    modelTs: 0,
    ver: 0,
    seqHead: 0,
    seqTail: 0,
    touchedAt: Date.now(),
    historyInflight: null,
  };
}

function appendTranscriptRecords(st, records, chunkStart) {
  const ctx = {
    toolById: st.toolById,
    orphanResults: st.orphanResults,
    lastUserText: st.lastUserText,
    onToolUpdate: (row) => { if (row.ver) row.ver = ++st.ver; },
  };
  const rows = parseTranscriptRecords(records, ctx, `o${chunkStart}`);
  st.lastUserText = ctx.lastUserText;
  // Model / effort actually used by the latest reply (reflects /model and /effort changes)
  for (const r of records) {
    if (r && r.type === 'assistant' && typeof r.model === 'string' && r.model) {
      st.model = r.model;
      if (typeof r.effort === 'string') st.effort = r.effort;
      const ts = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
      st.modelTs = Number.isFinite(ts) ? ts : Date.now();
    }
  }
  for (const r of rows) {
    if (st.byId.has(r.id)) continue;
    r.seq = ++st.seqTail;
    r.ver = ++st.ver;
    st.messages.push(r);
    st.byId.set(r.id, r);
  }
}

function prependTranscriptRecords(st, records, chunkStart) {
  const ctx = { toolById: new Map(), orphanResults: st.orphanResults, lastUserText: null };
  const rows = parseTranscriptRecords(records, ctx, `o${chunkStart}`).filter((r) => !st.byId.has(r.id));
  const base = st.seqHead - rows.length;
  rows.forEach((r, i) => {
    r.seq = base + i;
    r.ver = ++st.ver;
    st.byId.set(r.id, r);
  });
  st.seqHead = base;
  st.messages = rows.concat(st.messages);
  return rows;
}

// ---------------------------------------------------------------------------
// Screen classification (visible tmux pane only — scrollback would keep stale
// "esc to interrupt" / prompt text around and pin the status forever)
// ---------------------------------------------------------------------------
const CLAUDE_SPINNER_LINE_RE = /^\s*[·✢✳✶✻✽∗*]\s+\S[^\n]{0,80}…/;
const CLAUDE_NUMBERED_OPT_RE = /^\s*(❯)?\s*(\d+)\.\s*(?:\[(x| )\]\s*)?(.+?)\s*$/;
const CLAUDE_UNNUMBERED_OPT_RE = /^\s*(❯)\s+(?:\[(x| )\]\s*)?(.+?)\s*$/;
const CLAUDE_STEP_CHIP_RE = /[☐✔☒]\s+[^\s☐✔☒]+/g;
const CLAUDE_HINT_LINE_RE = /^(Enter to |↑\/↓|Tab\/Arrow|Esc to cancel)/i;

function stripAnsiCodes(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\r/g, '');
}

function isClaudeRuleLine(t) {
  return t.length >= 6 && /^[─━═╌╍┈┉\-]{6,}$/.test(t);
}

function isClaudeBoxEdge(t) {
  return /^[╭╰┌└][─━]/.test(t) || /[─━][╮╯┐┘]$/.test(t);
}

// Remove the "│ ... │" frame Claude Code draws around dialogs and the input box.
function unframeLine(line) {
  return String(line || '').replace(/^\s*│ ?/, '').replace(/\s*│\s*$/, '');
}

function isBinaryAllowDeny(options) {
  if (options.length < 2) return false;
  const first = options[0].toLowerCase();
  const last = options[options.length - 1].toLowerCase();
  if (!/^yes\b|^allow\b/.test(first) || !/^no\b|^deny\b/.test(last)) return false;
  return options.slice(1, -1).every((o) => /^yes\b|^allow\b/i.test(o));
}

function parseClaudeAsk(screenText) {
  const framedLines = screenText.split('\n');
  const rawLines = framedLines.map(unframeLine);
  let footerIdx = -1;
  for (let i = rawLines.length - 1; i >= 0; i--) {
    if (/esc to cancel/i.test(rawLines[i])) {
      footerIdx = i;
      break;
    }
  }
  const endIdx = footerIdx >= 0 ? footerIdx : rawLines.length;

  // Locate the dialog: the last "❯" cursor line, then walk up to the dialog's own frame
  // (outer "╭" box edge at the same indent, or a long solid rule) so that nested boxes
  // such as an Edit diff stay part of the prompt body.
  let cursorLine = -1;
  for (let i = endIdx - 1; i >= 0; i--) {
    if (/^\s*❯/.test(rawLines[i])) {
      cursorLine = i;
      break;
    }
  }
  let blockStart = 0;
  const anchor = cursorLine >= 0 ? cursorLine : endIdx - 1;
  const frame = anchor >= 0 ? (framedLines[anchor] || '').match(/^(\s*)│/) : null;
  for (let i = anchor - 1; i >= 0; i--) {
    const r = framedLines[i] || '';
    if (frame) {
      const ind = frame[1].length;
      if (r[ind] === '╭' && !r.slice(0, ind).trim()) {
        blockStart = i + 1;
        break;
      }
    } else if (/^\s*[─━]{20,}\s*$/.test(r)) {
      blockStart = i + 1;
      break;
    }
  }

  const parsed = [];
  let cursorPos = 0;
  for (let i = blockStart; i < endIdx; i++) {
    const nm = rawLines[i].match(CLAUDE_NUMBERED_OPT_RE);
    if (nm) {
      const n = Number(nm[2]);
      if (n === 1 && parsed.length > 0 && parsed[0].numbered) {
        parsed.length = 0; // a fresh list started — keep the latest one
        cursorPos = 0;
      }
      if (n === parsed.length + 1) {
        if (nm[1]) cursorPos = parsed.length;
        parsed.push({
          row: i,
          label: nm[4],
          numbered: true,
          check: nm[3] === 'x' ? true : nm[3] === ' ' ? false : null,
        });
      }
      continue;
    }
    const um = rawLines[i].match(CLAUDE_UNNUMBERED_OPT_RE);
    if (um && parsed.length === 0) {
      cursorPos = 0;
      parsed.push({ row: i, label: um[3], numbered: false, check: um[2] === 'x' ? true : um[2] === ' ' ? false : null });
      for (let j = i + 1; j < endIdx && parsed.length < 12; j++) {
        const raw = rawLines[j];
        const t = raw.trim();
        if (!t || isClaudeRuleLine(t) || isClaudeBoxEdge(t)) break;
        if (CLAUDE_HINT_LINE_RE.test(t)) break;
        const indent = (raw.match(/^\s*/) || [''])[0].length;
        if (indent < 2 || indent > 5) break;
        const cm = t.match(/^\[(x| )\]\s*(.+)$/);
        parsed.push({ row: j, label: cm ? cm[2] : t, numbered: false, check: cm ? cm[1] === 'x' : null });
      }
      break;
    }
  }

  let options = parsed.map((p) => p.label);
  const numbered = parsed.length > 0 ? parsed[0].numbered : true;
  let checkable = parsed.map((p) => p.check !== null);
  let checked = parsed.map((p) => p.check === true);

  let submitIndex = null;
  if (checkable.some(Boolean)) {
    for (let k = parsed.length - 1; k >= 0; k--) {
      if (!checkable[k] && /^(submit|done|continue|confirm|finish)\b/i.test(options[k])) {
        submitIndex = k;
        break;
      }
    }
    if (submitIndex === null) {
      const lastOptRow = parsed[parsed.length - 1].row;
      for (let r = lastOptRow + 1; r < endIdx; r++) {
        const t = rawLines[r].trim().replace(/^❯\s*/, '');
        if (!t || isClaudeRuleLine(t)) continue;
        if (/^(submit|done|continue|confirm|finish)\b/i.test(t) && t.length < 40) {
          if (/^\s*❯/.test(rawLines[r])) cursorPos = options.length;
          submitIndex = options.length;
          options.push(t);
          checkable.push(false);
          checked.push(false);
          parsed.push({ row: r, label: t, numbered: false, check: null });
          break;
        }
      }
    }
  }

  const descriptions = options.map((_, k) => {
    const start = parsed[k].row + 1;
    const stop = k + 1 < parsed.length ? parsed[k + 1].row : endIdx;
    const parts = [];
    for (let r = start; r < stop; r++) {
      const t = rawLines[r].trim();
      if (!t || isClaudeRuleLine(t) || isClaudeBoxEdge(t)) break;
      if (CLAUDE_HINT_LINE_RE.test(t)) break;
      parts.push(t);
    }
    return parts.join(' ');
  });

  if (options.length === 0) {
    options = ['Allow', 'Deny'];
    descriptions.push('', '');
    checkable = [false, false];
    checked = [false, false];
  }

  // Prompt body: everything above the options up to the dialog frame / rule line.
  const firstOptRow = parsed.length > 0 ? parsed[0].row : endIdx;
  let steps = [];
  const above = [];
  for (let i = firstOptRow - 1; i >= blockStart && above.length < 60; i--) {
    const t = rawLines[i].trimEnd();
    const tt = t.trim();
    if (!blockStart && (isClaudeRuleLine(tt) || isClaudeBoxEdge(tt))) break;
    if (/^[·✢✳✶✻✽●⏺]\s/.test(tt)) break;
    const chips = tt.match(CLAUDE_STEP_CHIP_RE);
    if (chips && chips.length >= 1 && (tt.includes('←') || tt.includes('→') || chips.length >= 2)) {
      steps = chips.map((c) => ({ done: c[0] === '✔' || c[0] === '☒', label: c.slice(1).trim() }));
      break;
    }
    above.unshift(t);
  }
  // Dedent and collapse blank runs
  const nonEmpty = above.filter((l) => l.trim());
  const minIndent = nonEmpty.length ? Math.min(...nonEmpty.map((l) => (l.match(/^\s*/) || [''])[0].length)) : 0;
  const bodyLines = [];
  for (const l of above) {
    const v = l.slice(minIndent);
    if (!v.trim() && (!bodyLines.length || !bodyLines[bodyLines.length - 1].trim())) continue;
    bodyLines.push(v);
  }
  while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
  const title = bodyLines.join('\n') || 'Claude 正在等待你的输入';
  const footer = footerIdx >= 0 ? rawLines.slice(Math.max(0, footerIdx - 1), footerIdx + 1).join(' ') : '';
  const multiSelect = checkable.some(Boolean) || /space to select/i.test(footer);
  const freeTextIndex = options.findIndex((o) => /^(type something|other\b|chat about this)/i.test(o));

  return {
    title,
    options,
    descriptions,
    steps,
    binary: !multiSelect && isBinaryAllowDeny(options),
    multiSelect,
    checkable,
    checked,
    submitIndex,
    freeTextIndex,
    cursorRow: cursorPos,
    numbered,
  };
}

function classifyClaudeScreen(rawScreen) {
  const clean = stripAnsiCodes(rawScreen);
  const lines = clean.split('\n').map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const lastLines = lines.filter((l) => l.trim()).slice(-14);
  const lastText = lastLines.join('\n');

  let status = 'idle';
  const asking = /\bEsc to cancel\b/i.test(lastText) || lastLines.some((l) => /^\s*❯\s*\d+\.\s+\S/.test(unframeLine(l)));
  if (asking) status = 'asking';
  else if (/\besc to interrupt\b/i.test(lastText) || lastLines.some((l) => CLAUDE_SPINNER_LINE_RE.test(l))) status = 'working';

  const ask = status === 'asking' ? parseClaudeAsk(lines.join('\n')) : null;

  // Live tail: last meaningful lines above Claude's input box / footer hints
  const tailLines = lines
    .map(unframeLine)
    .filter((l) => {
      const t = l.trim();
      if (!t || isClaudeRuleLine(t) || isClaudeBoxEdge(t)) return false;
      if (/^[>›❯](\s|$)/.test(t)) return false; // Claude's input line (may hold an unsent draft)
      if (/\? for shortcuts|shift\+tab|⏵⏵|bypass permissions|auto-accept edits|plan mode on/i.test(t)) return false;
      return true;
    })
    .slice(-8);

  return { status, ask, tail: tailLines.join('\n') };
}

// ---------------------------------------------------------------------------
// Remote inspector (Python 3, stdlib only). Config arrives base64-encoded.
// ---------------------------------------------------------------------------
const DOCKTERM_REMOTE_PY = String.raw`
import os, sys, json, glob, re, time, base64, subprocess

cfg = json.loads(base64.b64decode(CFG_B64).decode("utf-8"))
mode = cfg.get("mode", "poll")
home = os.path.expanduser("~")
proj_root = os.path.join(home, ".claude", "projects")
# Dead sshfs / broken symlink at ~/.claude/projects makes Claude run but never write
# transcripts — conversation view stays empty. Recreate a real directory in place.
if os.path.lexists(proj_root) and not os.path.exists(proj_root):
    try:
        if os.path.islink(proj_root) or os.path.isfile(proj_root):
            os.unlink(proj_root)
        os.makedirs(proj_root, mode=0o700, exist_ok=True)
    except Exception:
        pass
elif not os.path.isdir(proj_root):
    try:
        os.makedirs(proj_root, mode=0o700, exist_ok=True)
    except Exception:
        pass
proj_root_real = os.path.realpath(proj_root) if os.path.exists(proj_root) else proj_root
MAX_TEXT = int(cfg.get("maxText", 40000))
KEEP_KEYS = ("file_path", "notebook_path", "path", "command", "description", "pattern", "prompt", "url", "query")
UUID_RE = re.compile(r"(?:--resume|--session-id|-r)[ =]([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")
CLAUDE_RE = re.compile(r"(^|/)claude(\s|$)|claude-code/cli|@anthropic-ai/claude")

def out(obj):
    sys.stdout.write(json.dumps(obj))
    sys.stdout.flush()

def clip(s):
    return s if len(s) <= MAX_TEXT else s[:MAX_TEXT] + "\n…"

def img_ref(b, off, k):
    # Inline (base64) images stay on the node; the UI fetches them later by line offset + index
    src = b.get("source") if isinstance(b.get("source"), dict) else {}
    if src.get("type") == "base64" and isinstance(src.get("data"), str) and off is not None:
        return {"type": "image", "off": off, "idx": k, "mt": src.get("media_type") or "image/png"}
    return {"type": "image"}

def queued_prompt(obj):
    # A message typed while Claude works is usually handed over mid-turn: the transcript then has a
    # queued_command attachment instead of a user record (task notifications / subagent hand-backs excluded)
    a = obj.get("attachment") if isinstance(obj.get("attachment"), dict) else {}
    if a.get("type") != "queued_command" or a.get("commandMode", "prompt") != "prompt" or a.get("isMeta"):
        return None
    origin = a.get("origin") if isinstance(a.get("origin"), dict) else {}
    if origin.get("kind") != "human" and not a.get("humanTurn"):
        return None
    p = a.get("prompt")
    return p if isinstance(p, (str, list)) else None

def compact(obj, off=None):
    t = obj.get("type")
    if t == "attachment" and not obj.get("isSidechain"):
        p = queued_prompt(obj)
        if p is None:
            return None
        obj = {"type": "user", "uuid": obj.get("uuid"), "timestamp": obj.get("timestamp"), "message": {"content": p}}
        t = "user"
    if t not in ("user", "assistant"):
        return None
    if obj.get("isSidechain") or obj.get("isMeta") or obj.get("isCompactSummary") or obj.get("isVisibleInTranscriptOnly"):
        return None
    msg = obj.get("message")
    if not isinstance(msg, dict):
        return None
    c = msg.get("content")
    k = 0
    if isinstance(c, str):
        cc = clip(c)
    elif isinstance(c, list):
        cc = []
        for b in c:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text" and isinstance(b.get("text"), str):
                cc.append({"type": "text", "text": clip(b["text"])})
            elif bt == "tool_use":
                inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                small = {}
                for key in KEEP_KEYS:
                    v = inp.get(key)
                    if isinstance(v, str):
                        small[key] = v[:400]
                if isinstance(inp.get("todos"), list):
                    small["todos"] = len(inp["todos"])
                cc.append({"type": "tool_use", "id": b.get("id"), "name": b.get("name"), "input": small})
            elif bt == "tool_result":
                r = {"type": "tool_result", "tool_use_id": b.get("tool_use_id"), "is_error": bool(b.get("is_error"))}
                inner = b.get("content")
                if isinstance(inner, list):
                    imgs = []
                    for ib in inner:
                        if isinstance(ib, dict) and ib.get("type") == "image":
                            imgs.append(img_ref(ib, off, k))
                            k += 1
                    if imgs:
                        r["images"] = imgs[:6]
                cc.append(r)
            elif bt == "image":
                cc.append(img_ref(b, off, k))
                k += 1
    else:
        return None
    rec = {"type": t, "uuid": obj.get("uuid"), "timestamp": obj.get("timestamp"), "message": {"content": cc}}
    if t == "assistant":
        model = msg.get("model")
        if isinstance(model, str) and model and not model.startswith("<"):
            rec["model"] = obj.get("requestedModel") if isinstance(obj.get("requestedModel"), str) else model
            if isinstance(obj.get("effort"), str):
                rec["effort"] = obj["effort"]
    return rec

def iter_images(content):
    # Same order as compact() numbers them
    found = []
    if isinstance(content, list):
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "image":
                found.append(b)
            elif b.get("type") == "tool_result" and isinstance(b.get("content"), list):
                for ib in b["content"]:
                    if isinstance(ib, dict) and ib.get("type") == "image":
                        found.append(ib)
    return found

def records_from(data, base=0):
    recs = []
    pos = 0
    n = len(data)
    while pos < n:
        nl = data.find(b"\n", pos)
        if nl < 0:
            nl = n
        line = data[pos:nl]
        off = base + pos
        pos = nl + 1
        if line[:1] != b"{":
            line = line.strip()
            if line[:1] != b"{":
                continue
            off = None
        try:
            obj = json.loads(line.decode("utf-8", "ignore"))
        except Exception:
            continue
        if isinstance(obj, dict):
            r = compact(obj, off)
            if r:
                recs.append(r)
    return recs

def next_line_start(f, pos):
    if pos <= 0:
        return 0
    f.seek(pos - 1)
    base = pos - 1
    while True:
        block = f.read(65536)
        if not block:
            return None
        i = block.find(b"\n")
        if i >= 0:
            return base + i + 1
        base += len(block)

def prev_line_start(f, pos):
    p = pos - 1
    while p > 0:
        step = min(65536, p)
        f.seek(p - step)
        block = f.read(step)
        i = block.rfind(b"\n")
        if i >= 0:
            return p - step + i + 1
        p -= step
    return 0

def read_lines(f, start, stop):
    f.seek(start)
    data = f.read(max(0, stop - start))
    i = data.rfind(b"\n")
    if i < 0:
        return b"", start
    return data[:i + 1], start + i + 1

def safe_jsonl(p):
    if not p:
        return ""
    real = os.path.realpath(p)
    if not real.startswith(proj_root_real + os.sep) or not real.endswith(".jsonl") or not os.path.isfile(real):
        return ""
    return real

# ---------------------------------------------------------------- history page
if mode == "history":
    fp = safe_jsonl(cfg.get("path", ""))
    before = int(cfg.get("before", 0))
    chunk = int(cfg.get("chunkBytes", 2097152))
    if not fp or before <= 0:
        out({"error": "no-transcript"})
        sys.exit(0)
    with open(fp, "rb") as f:
        start = 0 if before - chunk <= 0 else next_line_start(f, before - chunk)
        if start is None or start >= before:
            start = prev_line_start(f, before)
        data, _ = read_lines(f, start, before)
    out({"jsonlPath": fp, "chunkStart": start, "chunkEnd": before, "records": records_from(data, start)})
    sys.exit(0)

# ---------------------------------------------------------------- one inline image
if mode == "image":
    fp = safe_jsonl(cfg.get("path", ""))
    off = int(cfg.get("off", -1))
    idx = int(cfg.get("idx", -1))
    if not fp or off < 0 or idx < 0:
        out({"error": "bad-ref"})
        sys.exit(0)
    with open(fp, "rb") as f:
        f.seek(off)
        line = f.readline()
    try:
        obj = json.loads(line.decode("utf-8", "ignore"))
    except Exception:
        obj = None
    if not isinstance(obj, dict) or (cfg.get("uuid") and obj.get("uuid") != cfg.get("uuid")):
        out({"error": "moved"})
        sys.exit(0)
    msg = obj.get("message") if isinstance(obj.get("message"), dict) else {}
    imgs = iter_images(queued_prompt(obj) if obj.get("type") == "attachment" else msg.get("content"))
    src = imgs[idx].get("source") if idx < len(imgs) and isinstance(imgs[idx].get("source"), dict) else {}
    if src.get("type") != "base64" or not isinstance(src.get("data"), str):
        out({"error": "not-inline"})
        sys.exit(0)
    out({"mediaType": src.get("media_type") or "image/png", "data": src["data"]})
    sys.exit(0)

# ---------------------------------------------------------------- usage / models / settings
# The OAuth token never leaves the node: only the numbers / model ids are returned.
if mode == "meta":
    want = set(cfg.get("parts") or [])
    res = {}
    try:
        with open(os.path.join(home, ".claude", ".credentials.json")) as f:
            cred = (json.load(f) or {}).get("claudeAiOauth") or {}
    except Exception:
        cred = {}
    try:
        with open(os.path.join(home, ".claude.json")) as f:
            cj = json.load(f)
        if not isinstance(cj, dict):
            cj = {}
    except Exception:
        cj = {}
    tok = cred.get("accessToken") if isinstance(cred.get("accessToken"), str) else ""
    exp = cred.get("expiresAt") or 0
    live = bool(tok) and (not exp or exp / 1000.0 > time.time() + 30)
    res["plan"] = cred.get("subscriptionType") or ""

    def api_get(path_):
        import urllib.request
        req = urllib.request.Request("https://api.anthropic.com" + path_, headers={
            "Authorization": "Bearer " + tok,
            "anthropic-beta": "oauth-2025-04-20",
            "anthropic-version": "2023-06-01",
            "User-Agent": "takt-workbench",
            "Accept": "application/json",
        })
        with urllib.request.urlopen(req, timeout=6) as r:
            return json.loads(r.read().decode("utf-8"))

    if "usage" in want:
        u = None
        src = ""
        err = "" if live else ("no-oauth" if not tok else "token-expired")
        fetched = int(time.time() * 1000)
        if live:
            try:
                u = api_get("/api/oauth/usage")
                src = "live"
            except Exception as e:
                err = str(e)[:160]
        if not isinstance(u, dict):
            # Claude Code keeps its own last /usage result; better than nothing when offline
            cu = cj.get("cachedUsageUtilization") if isinstance(cj.get("cachedUsageUtilization"), dict) else {}
            if isinstance(cu.get("utilization"), dict):
                u = cu["utilization"]
                src = "cache"
                fetched = cu.get("fetchedAtMs") or 0
        def pick(key):
            v = u.get(key) if isinstance(u, dict) else None
            if isinstance(v, dict) and v.get("utilization") is not None:
                return {"pct": v.get("utilization"), "resetsAt": v.get("resets_at")}
            return None
        res["usage"] = {
            "fiveHour": pick("five_hour"),
            "week": pick("seven_day"),
            "weekOpus": pick("seven_day_opus"),
            "weekSonnet": pick("seven_day_sonnet"),
            "source": src,
            "fetchedAt": fetched,
        } if isinstance(u, dict) else None
        res["usageError"] = err

    if "models" in want:
        models = []
        if live:
            try:
                d = api_get("/v1/models?limit=100")
                for m in d.get("data") or []:
                    if not isinstance(m, dict) or not m.get("id"):
                        continue
                    eff = (m.get("capabilities") or {}).get("effort") or {}
                    levels = [lv for lv in ("low", "medium", "high", "xhigh", "max")
                              if eff.get("supported") and isinstance(eff.get(lv), dict) and eff[lv].get("supported")]
                    models.append({
                        "id": m["id"],
                        "name": m.get("display_name") or m["id"],
                        "line": m.get("line") or "",
                        "efforts": levels,
                        "deprecated": bool(m.get("deprecated_at")),
                    })
            except Exception as e:
                res["modelsError"] = str(e)[:160]
        else:
            res["modelsError"] = "no-oauth" if not tok else "token-expired"
        extra = cj.get("additionalModelOptionsCache")
        res["extraModels"] = [
            {"id": o.get("value"), "name": o.get("label") or o.get("value"), "description": o.get("description") or ""}
            for o in (extra if isinstance(extra, list) else []) if isinstance(o, dict) and isinstance(o.get("value"), str)
        ]
        res["models"] = models

    if "current" in want:
        merged = {}
        cwd_ = (cfg.get("cwd") or home).rstrip("/") or "/"
        for p in (os.path.join(home, ".claude", "settings.json"),
                  os.path.join(cwd_, ".claude", "settings.json"),
                  os.path.join(cwd_, ".claude", "settings.local.json")):
            try:
                with open(p) as f:
                    d = json.load(f)
            except Exception:
                continue
            if isinstance(d, dict):
                for key in ("model", "effortLevel", "modelSettings"):
                    if key in d:
                        merged[key] = d[key]
        res["settings"] = {
            "model": merged.get("model") if isinstance(merged.get("model"), str) else "",
            "effortLevel": merged.get("effortLevel") if isinstance(merged.get("effortLevel"), str) else "",
            "modelSettings": merged.get("modelSettings") if isinstance(merged.get("modelSettings"), dict) else {},
        }
    out(res)
    sys.exit(0)

# ---------------------------------------------------------------- poll
tmux_sess = cfg.get("tmuxSess", "")
tab_cwd = (cfg.get("cwd") or "").rstrip("/") or home
sid = (cfg.get("sessionId") or "").strip()
known_path = safe_jsonl(cfg.get("knownPath", ""))
known_end = int(cfg.get("knownEnd", 0))
claimed_paths = set(os.path.realpath(p) for p in (cfg.get("claimedPaths") or []) if p)

def run(args, timeout=2):
    try:
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else ""
    except Exception:
        return ""

pane_text = ""
pane_cwd = ""
pane_pid = 0
# "=name:" = exact session match (plain -t also accepts prefixes / fnmatch patterns)
target = "=" + tmux_sess + ":"
info = run(["tmux", "display-message", "-p", "-t", target, "#{pane_pid}\t#{pane_current_path}"]).strip()
if info:
    parts = info.split("\t")
    try:
        pane_pid = int(parts[0])
    except Exception:
        pane_pid = 0
    pane_cwd = parts[1] if len(parts) > 1 else ""
if pane_pid:
    pane_text = run(["tmux", "capture-pane", "-p", "-J", "-t", target])

# Process table -> the claude process inside this pane (+ ids claimed by other claude processes)
procs = {}
children = {}
for line in run(["ps", "-eo", "pid=,ppid=,etimes=,args="]).splitlines():
    p = line.strip().split(None, 3)
    if len(p) < 3:
        continue
    try:
        pid, ppid, et = int(p[0]), int(p[1]), int(p[2])
    except Exception:
        continue
    procs[pid] = (ppid, et, p[3] if len(p) > 3 else "")
    children.setdefault(ppid, []).append(pid)

claude_pid = 0
if pane_pid:
    queue = [pane_pid]
    seen = set()
    while queue and not claude_pid:
        cur = queue.pop(0)
        if cur in seen:
            continue
        seen.add(cur)
        pr = procs.get(cur)
        if pr and CLAUDE_RE.search(pr[2]):
            claude_pid = cur
            break
        queue.extend(children.get(cur, []))

claimed_by_others = set()
for pid, pr in procs.items():
    if pid != claude_pid and CLAUDE_RE.search(pr[2]):
        m = UUID_RE.search(pr[2])
        if m:
            claimed_by_others.add(m.group(1))

claude_running = bool(claude_pid)
claude_start = 0
claude_cwd = ""
hint_ids = []
launch_model = ""
launch_effort = ""
if claude_pid:
    ppid, et, args = procs[claude_pid]
    claude_start = time.time() - et
    try:
        claude_cwd = os.readlink("/proc/%d/cwd" % claude_pid)
    except Exception:
        claude_cwd = ""
    m = UUID_RE.search(args)
    if m:
        hint_ids.append(m.group(1))
    m = re.search(r"--model[ =](\S+)", args)
    launch_model = m.group(1) if m else ""
    m = re.search(r"--effort[ =](\S+)", args)
    launch_effort = m.group(1) if m else ""
elif pane_text and ("esc to interrupt" in pane_text.lower() or "? for shortcuts" in pane_text):
    claude_running = True
if sid and sid not in hint_ids:
    hint_ids.append(sid)

# Transcript resolution: Claude stores <cwd with every non-alphanumeric char -> '-'>/<session>.jsonl
def slug(p):
    return re.sub(r"[^a-zA-Z0-9]", "-", p)

cwd_opts = []
for c in (claude_cwd, pane_cwd, tab_cwd):
    if c and c not in cwd_opts:
        cwd_opts.append(c)
if tab_cwd.startswith("/root/") and home != "/root":
    cwd_opts.append(os.path.join(home, tab_cwd[6:]))
dirs = []
for c in cwd_opts:
    d = os.path.join(proj_root, slug(c.rstrip("/") or "/"))
    if os.path.isdir(d) and d not in dirs:
        dirs.append(d)

def mtime(p):
    try:
        return os.path.getmtime(p)
    except Exception:
        return 0

def first_ts(p):
    # timestamp of the first record = when that transcript was started
    try:
        with open(p, "rb") as f:
            head = f.read(65536)
        for line in head.split(b"\n"):
            try:
                ts = json.loads(line.decode("utf-8", "ignore")).get("timestamp")
            except Exception:
                continue
            if isinstance(ts, str) and len(ts) >= 19:
                import calendar
                return calendar.timegm(time.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S"))
    except Exception:
        pass
    return mtime(p)

def follow_clear(current, pool):
    # /clear starts a new transcript in the same process: switch only to a newer file that
    # began after the current one went quiet (files of other tabs are excluded from the pool)
    best = current
    for p in sorted(pool, key=mtime, reverse=True):
        if p == current or mtime(p) <= mtime(current):
            continue
        if first_ts(p) >= mtime(current) - 5:
            best = p
            break
    return best

hinted = ""
for hid in hint_ids:
    for d in dirs:
        p = os.path.join(d, hid + ".jsonl")
        if os.path.isfile(p):
            hinted = p
            break
    if not hinted:
        g = glob.glob(os.path.join(proj_root, "*", hid + ".jsonl"))
        if g:
            hinted = max(g, key=mtime)
    if hinted:
        break

chosen = ""
if claude_pid:
    window = claude_start - 5
    pool = []
    for d in dirs:
        for p in glob.glob(os.path.join(d, "*.jsonl")):
            if mtime(p) < window:
                continue
            if os.path.splitext(os.path.basename(p))[0] in claimed_by_others or os.path.realpath(p) in claimed_paths:
                continue
            pool.append(p)
    if hinted and mtime(hinted) >= window:
        chosen = follow_clear(hinted, pool)          # launched with --session-id / -r and writing it
    elif known_path and known_path in pool:
        chosen = follow_clear(known_path, pool)      # stick to what this tab showed before
    elif pool:
        chosen = max(pool, key=mtime)                # plain "claude": newest unclaimed transcript
    elif hinted:
        chosen = hinted                              # just resumed, nothing written yet
elif hinted:
    chosen = hinted
elif known_path:
    chosen = known_path
chosen = safe_jsonl(chosen)

res = {
    "claudeRunning": claude_running,
    "paneText": pane_text,
    "paneCwd": claude_cwd or pane_cwd,
    "tmuxAlive": bool(pane_pid),
    "jsonlPath": chosen,
    "resolvedSessionId": os.path.splitext(os.path.basename(chosen))[0] if chosen else "",
    "launchModel": launch_model,
    "launchEffort": launch_effort,
}
if chosen:
    size = os.path.getsize(chosen)
    with open(chosen, "rb") as f:
        if chosen == known_path and size >= known_end > 0:
            stop = min(size, known_end + int(cfg.get("maxBytes", 8388608)))
            data, end = read_lines(f, known_end, stop)
            if not data and size - known_end > int(cfg.get("maxBytes", 8388608)):
                nxt = next_line_start(f, known_end + 1)
                end = nxt if nxt is not None else known_end
            res.update({"reset": False, "chunkStart": known_end, "chunkEnd": end, "records": records_from(data, known_end)})
        else:
            initial = int(cfg.get("initialBytes", 2097152))
            start = 0 if size <= initial else next_line_start(f, size - initial)
            if start is None:
                start = prev_line_start(f, size)
            data, end = read_lines(f, start, size)
            res.update({"reset": True, "chunkStart": start, "chunkEnd": end, "records": records_from(data, start)})
    res["size"] = size
out(res)
`.trim();

function buildDocktermRemotePy(cfg) {
  const cfgB64 = Buffer.from(JSON.stringify({ maxText: DOCKTERM_MAX_TEXT, ...cfg }), 'utf8').toString('base64');
  return DOCKTERM_REMOTE_PY.replace('CFG_B64', JSON.stringify(cfgB64));
}

// One multiplexed SSH connection per node, shared by all DockTerm requests
const DOCKTERM_SSH_OPTS = [
  '-o', 'ConnectTimeout=4',
  '-o', 'BatchMode=yes',
  '-o', 'ControlMaster=auto',
  '-o', 'ControlPath=/tmp/takt-chat-mux-%r@%h:%p',
  '-o', 'ControlPersist=120s',
  '-o', 'ClearAllForwardings=yes',
];

async function runDocktermRemotePy(host, cfg, timeoutMs) {
  const b64 = Buffer.from(buildDocktermRemotePy(cfg), 'utf8').toString('base64');
  const r = await runCmd('ssh', [
    ...DOCKTERM_SSH_OPTS,
    host,
    `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
  ], timeoutMs);
  if (r.exitCode !== 0 || !r.stdout.trim()) return null;
  try {
    return JSON.parse(r.stdout.trim().split('\n').pop());
  } catch {
    return null;
  }
}

const docktermTabs = new Map(); // `${host}::${tmuxSess}` -> per-tab resolution + last screen
const docktermTranscripts = new Map(); // `${host}::${jsonlPath}` -> parsed transcript state
let docktermLastSweep = Date.now();

function sweepDocktermCaches() {
  const now = Date.now();
  if (now - docktermLastSweep < 5 * 60 * 1000) return;
  docktermLastSweep = now;
  for (const [k, st] of docktermTranscripts) {
    if (now - st.touchedAt > 30 * 60 * 1000) docktermTranscripts.delete(k);
  }
  for (const [k, t] of docktermTabs) {
    if (now - (t.touchedAt || 0) > 30 * 60 * 1000) docktermTabs.delete(k);
  }
}

function resolveDocktermTarget({ tabId, sessionId, nodeId, sshHost }) {
  const node = getNodeById(nodeId || sshHost);
  const host = sshHost || (node && node.sshHost) || '';
  const tmuxSess = sanitizeTmuxSessionId(tabId || sessionId || 'default');
  const key = `${host}::${tmuxSess}`;
  let tab = docktermTabs.get(key);
  if (!tab) {
    tab = { host, tmuxSess, path: '', screen: null, claudeRunning: false, resolvedSessionId: '', stale: false, inflight: null, touchedAt: Date.now() };
    docktermTabs.set(key, tab);
  }
  tab.touchedAt = Date.now();
  return tab;
}

async function refreshDocktermTab(tab, { tabId, sessionId, cwd }) {
  const known = tab.path ? docktermTranscripts.get(`${tab.host}::${tab.path}`) : null;
  const raw = await runDocktermRemotePy(tab.host, {
    mode: 'poll',
    tmuxSess: tab.tmuxSess,
    sessionId,
    cwd,
    knownPath: known ? known.path : '',
    knownEnd: known ? known.endOffset : 0,
    claimedPaths: Array.from(docktermTabs.values())
      .filter((o) => o !== tab && o.host === tab.host && o.path)
      .map((o) => o.path),
    initialBytes: DOCKTERM_INITIAL_BYTES,
    maxBytes: DOCKTERM_POLL_MAX_BYTES,
  }, 7000);

  if (!raw) {
    tab.stale = true;
    if (!tab.screen) {
      const localTab = activePtyTabs.get(tabId);
      tab.screen = classifyClaudeScreen(localTab ? localTab.scrollback.slice(-40).join('') : '');
    }
    return;
  }

  tab.stale = false;
  tab.claudeRunning = Boolean(raw.claudeRunning);
  tab.launch = { model: raw.launchModel || '', effort: raw.launchEffort || '' };
  tab.claudeCwd = raw.claudeRunning && typeof raw.paneCwd === 'string' ? raw.paneCwd : '';
  tab.screen = classifyClaudeScreen(raw.paneText || '');
  tab.resolvedSessionId = raw.resolvedSessionId || sessionId;

  if (!raw.jsonlPath) {
    tab.path = '';
    return;
  }
  const key = `${tab.host}::${raw.jsonlPath}`;
  let st = docktermTranscripts.get(key);
  const contiguous = st && !raw.reset && raw.chunkStart <= st.endOffset;
  if (!contiguous) {
    st = newTranscriptState(tab.host, raw.jsonlPath, raw.chunkStart);
    docktermTranscripts.set(key, st);
  }
  appendTranscriptRecords(st, Array.isArray(raw.records) ? raw.records : [], raw.chunkStart);
  st.endOffset = Math.max(st.endOffset, Number(raw.chunkEnd) || st.endOffset);
  st.touchedAt = Date.now();
  tab.path = raw.jsonlPath;
}

async function fetchDocktermChatView({ tabId, sessionId, cwd, nodeId, sshHost, epoch: clientEpoch, ver: clientVer }) {
  sweepDocktermCaches();
  const tab = resolveDocktermTarget({ tabId, sessionId, nodeId, sshHost });
  // Coalesce concurrent polls for the same tab into one SSH round-trip
  if (!tab.inflight) {
    tab.inflight = refreshDocktermTab(tab, { tabId, sessionId, cwd })
      .catch(() => { tab.stale = true; })
      .finally(() => { tab.inflight = null; });
  }
  await tab.inflight;

  const st = tab.path ? docktermTranscripts.get(`${tab.host}::${tab.path}`) : null;
  const screen = tab.screen || { status: 'idle', ask: null, tail: '' };
  const epoch = st ? st.epoch : 'none';
  const reset = clientEpoch !== epoch;
  const since = Number(clientVer) || 0;
  let messages = [];
  if (st) {
    st.touchedAt = Date.now();
    messages = reset ? st.messages : st.messages.filter((m) => m.ver > since);
  }
  return {
    ok: true,
    tabId,
    epoch,
    ver: st ? st.ver : 0,
    reset,
    messages,
    total: st ? st.messages.length : 0,
    hasOlder: Boolean(st && st.startOffset > 0),
    resolvedSessionId: tab.resolvedSessionId || sessionId,
    jsonlPath: tab.path,
    claudeRunning: tab.claudeRunning,
    status: screen.status,
    ask: screen.ask,
    tail: screen.tail,
    stale: tab.stale,
    model: st && st.model ? { model: st.model, effort: st.effort, ts: st.modelTs } : null,
    launch: tab.launch || null,
    claudeCwd: tab.claudeCwd || '',
    timestamp: Date.now(),
  };
}

async function fetchDocktermHistory({ tabId, sessionId, nodeId, sshHost, epoch: clientEpoch }) {
  const tab = resolveDocktermTarget({ tabId, sessionId, nodeId, sshHost });
  const st = tab.path ? docktermTranscripts.get(`${tab.host}::${tab.path}`) : null;
  if (!st) return { ok: false, error: '当前没有可加载的对话记录' };
  if (clientEpoch && clientEpoch !== st.epoch) return { ok: false, error: 'epoch-mismatch' };
  if (st.startOffset <= 0) return { ok: true, epoch: st.epoch, ver: st.ver, messages: [], hasOlder: false };

  if (!st.historyInflight) {
    st.historyInflight = (async () => {
      const added = [];
      // Keep paging until something displayable shows up (tool-result-only chunks are common)
      for (let page = 0; page < 3 && st.startOffset > 0 && added.length < 12; page++) {
        const raw = await runDocktermRemotePy(st.host, {
          mode: 'history',
          path: st.path,
          before: st.startOffset,
          chunkBytes: DOCKTERM_HISTORY_BYTES,
        }, 15000);
        if (!raw || raw.error) {
          if (!added.length) throw new Error(raw && raw.error ? raw.error : '加载更早的消息失败');
          break;
        }
        added.unshift(...prependTranscriptRecords(st, Array.isArray(raw.records) ? raw.records : [], raw.chunkStart));
        st.startOffset = Math.min(st.startOffset, Number(raw.chunkStart) || 0);
      }
      return added;
    })().finally(() => { st.historyInflight = null; });
  }
  try {
    const added = await st.historyInflight;
    st.touchedAt = Date.now();
    return { ok: true, epoch: st.epoch, ver: st.ver, messages: added, hasOlder: st.startOffset > 0 };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ============================================================================
// 4C. Local copies on the Mac: remote files, inline chat images, Claude usage/models
//     Everything the UI previews or opens is read from the Mac's disk. Files outside the
//     Syncthing mirror (or not synced yet) are copied once over SSH into a local cache.
// ============================================================================
const TAKT_CACHE_DIR = path.join(BASE_TAKT_DIR, 'cache');
const REMOTE_FILE_CACHE_DIR = path.join(TAKT_CACHE_DIR, 'remote-files');
const CHAT_IMAGE_CACHE_DIR = path.join(TAKT_CACHE_DIR, 'chat-images');
const TAKT_CACHE_MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const REMOTE_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
const REMOTE_OPEN_MAX_BYTES = 512 * 1024 * 1024;

function sha1Hex(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex');
}

function formatByteSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// Paths that already live on this Mac (never fetched from a node)
function isLocalMacPath(p) {
  const s = String(p || '');
  if (!s) return false;
  const looksLocal = cfg.IS_WIN ? platform.pathLooksLocal(s) : s.startsWith('/');
  if (looksLocal) {
    if (isPathInside(s, BASE_TAKT_DIR)) return true;
    if (KOREA_WORKSPACE_DIR && isPathInside(s, KOREA_WORKSPACE_DIR)) return true;
    if (!cfg.IS_WIN && s.startsWith('/Users/')) return true;
  }
  return false;
}

function remoteShellPath(p) {
  if (p === '~') return '"$HOME"';
  if (p.startsWith('~/')) return `"$HOME"/${shSingleQuote(p.slice(2))}`;
  return shSingleQuote(p);
}

function streamSshToFile(host, command, filePath, timeoutMs) {
  return new Promise((resolve) => {
    let fd;
    try {
      fd = fs.openSync(filePath, 'w');
    } catch {
      resolve(false);
      return;
    }
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.closeSync(fd); } catch {}
      resolve(ok);
    };
    const child = spawn('ssh', [...DOCKTERM_SSH_OPTS, host, command], {
      windowsHide: true,
      env: {
        ...process.env,
        PATH: PATH_ENV,
      },
      stdio: ['ignore', fd, 'ignore'],
    });
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  });
}

let taktCacheLastPrune = 0;
async function pruneTaktCache() {
  const now = Date.now();
  if (now - taktCacheLastPrune < 3600 * 1000) return;
  taktCacheLastPrune = now;
  const walk = async (dir, depth) => {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      try {
        if (e.isDirectory()) {
          if (depth > 0) await walk(p, depth - 1);
          const left = await fsp.readdir(p);
          if (!left.length) await fsp.rmdir(p);
        } else if (now - (await fsp.stat(p)).mtimeMs > TAKT_CACHE_MAX_AGE_MS) {
          await fsp.rm(p, { force: true });
        }
      } catch {}
    }
  };
  await walk(REMOTE_FILE_CACHE_DIR, 2);
  await walk(CHAT_IMAGE_CACHE_DIR, 0);
}

const remoteFileInflight = new Map();
const remoteFileMisses = new Map(); // short negative cache: a gallery of missing paths must not hammer SSH

/** Copy a node file into the Mac cache (re-used while size + mtime are unchanged). */
async function ensureRemoteFileCopy(node, remotePath, maxBytes = REMOTE_PREVIEW_MAX_BYTES) {
  const rp = String(remotePath || '');
  if (!node || !node.sshHost || !(rp.startsWith('/') || rp.startsWith('~/')) || isLocalMacPath(rp)) {
    return { ok: false, error: 'Mac 本地没有这个文件，也没有可读取它的远端节点' };
  }
  const key = `${node.id}::${rp}`;
  const miss = remoteFileMisses.get(key);
  if (miss && Date.now() - miss.at < 15000) return miss.result;
  if (remoteFileInflight.has(key)) return remoteFileInflight.get(key);

  const job = (async () => {
    const q = remoteShellPath(rp);
    const st = await runCmd('ssh', [...DOCKTERM_SSH_OPTS, node.sshHost, `stat -L -c '%s %Y %F' -- ${q}`], 8000);
    const m = (st.stdout.trim().split('\n').pop() || '').match(/^(\d+) (\d+) (.+)$/);
    if (st.exitCode !== 0 || !m) return { ok: false, error: `Mac 本地和节点 ${node.badge || node.id} 上都没有找到这个文件`, missing: true };
    const size = Number(m[1]);
    const mtime = Number(m[2]);
    if (!/regular/.test(m[3])) {
      const isDir = /directory/.test(m[3]);
      return { ok: false, isDir, missing: true, error: isDir ? '这是一个目录' : '不是普通文件' };
    }
    if (size > maxBytes) {
      return { ok: false, tooLarge: true, size, error: `文件太大（${formatByteSize(size)}），超过 ${formatByteSize(maxBytes)} 的拷贝上限` };
    }
    const dir = path.join(REMOTE_FILE_CACHE_DIR, String(node.id).replace(/[^a-zA-Z0-9_-]/g, '_'), sha1Hex(rp).slice(0, 16));
    const localPath = path.join(dir, path.posix.basename(rp) || 'file');
    const metaPath = path.join(dir, '.meta.json');
    try {
      const meta = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      if (meta.size === size && meta.mtime === mtime && fs.existsSync(localPath)) {
        return { ok: true, localPath, size, cached: true };
      }
    } catch {}
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${localPath}.part-${process.pid}-${Date.now()}`;
    const ok = await streamSshToFile(node.sshHost, `cat -- ${q}`, tmp, 20000 + Math.ceil(size / (1024 * 1024)) * 3000);
    let got = -1;
    try { got = (await fsp.stat(tmp)).size; } catch {}
    if (!ok || got !== size) {
      await fsp.rm(tmp, { force: true });
      return { ok: false, error: '从节点拷贝文件失败（文件可能正在写入）' };
    }
    await fsp.rename(tmp, localPath);
    await fsp.writeFile(metaPath, JSON.stringify({ remotePath: rp, nodeId: node.id, size, mtime, fetchedAt: Date.now() }));
    pruneTaktCache().catch(() => {});
    return { ok: true, localPath, size, cached: false };
  })()
    .catch((err) => ({ ok: false, error: err.message }))
    .then((result) => {
      if (!result.ok && result.missing) remoteFileMisses.set(key, { at: Date.now(), result });
      else remoteFileMisses.delete(key);
      return result;
    })
    .finally(() => remoteFileInflight.delete(key));
  remoteFileInflight.set(key, job);
  return job;
}

/** Resolve a path from the conversation to something readable on this Mac. */
async function resolveReadableLocalFile(reqPath, cwd, nodeId, maxBytes = REMOTE_PREVIEW_MAX_BYTES) {
  const r = resolveAnyFilePathToLocalAndRemote(reqPath, cwd, nodeId);
  if (r.localPath) {
    try {
      const st = fs.statSync(r.localPath);
      return { ...r, readPath: r.localPath, fromRemote: false, isDir: st.isDirectory(), size: st.size };
    } catch {}
  }
  const copy = await ensureRemoteFileCopy(r.node, r.remotePath, maxBytes);
  if (!copy.ok) return { ...r, readPath: '', fromRemote: false, error: copy.error, isDir: Boolean(copy.isDir), tooLarge: Boolean(copy.tooLarge), size: copy.size };
  return { ...r, readPath: copy.localPath, fromRemote: true, isDir: false, size: copy.size };
}

const CHAT_IMAGE_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };
const chatImageInflight = new Map();

/** Images pasted into the conversation live base64-encoded in the node's transcript. */
async function ensureChatImageCopy({ nodeId, path: jsonlPath, off, idx, u }) {
  const node = getNodeById(nodeId);
  const host = node && node.sshHost;
  const p = String(jsonlPath || '');
  const o = Number(off);
  const i = Number(idx);
  if (!host || !/\/\.claude\/projects\/[^/]+\/[^/]+\.jsonl$/.test(p) || !Number.isInteger(o) || o < 0 || !Number.isInteger(i) || i < 0 || i > 256) {
    return { ok: false, error: '图片引用无效' };
  }
  const key = sha1Hex(`${host}|${p}|${o}|${i}|${u || ''}`).slice(0, 24);
  for (const ext of new Set(Object.values(CHAT_IMAGE_EXT))) {
    const f = path.join(CHAT_IMAGE_CACHE_DIR, key + ext);
    if (fs.existsSync(f)) return { ok: true, localPath: f };
  }
  if (chatImageInflight.has(key)) return chatImageInflight.get(key);
  const job = (async () => {
    const raw = await runDocktermRemotePy(host, { mode: 'image', path: p, off: o, idx: i, uuid: String(u || '') }, 20000);
    if (!raw || raw.error || typeof raw.data !== 'string') {
      return { ok: false, error: raw && raw.error === 'moved' ? '对话记录已变化，找不到这张图片' : '从节点读取图片失败' };
    }
    const ext = CHAT_IMAGE_EXT[String(raw.mediaType || '').toLowerCase()];
    if (!ext) return { ok: false, error: `不支持的图片格式 ${raw.mediaType}` };
    await fsp.mkdir(CHAT_IMAGE_CACHE_DIR, { recursive: true });
    const f = path.join(CHAT_IMAGE_CACHE_DIR, key + ext);
    const tmp = `${f}.part-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, Buffer.from(raw.data, 'base64'));
    await fsp.rename(tmp, f);
    pruneTaktCache().catch(() => {});
    return { ok: true, localPath: f };
  })()
    .catch((err) => ({ ok: false, error: err.message }))
    .finally(() => chatImageInflight.delete(key));
  chatImageInflight.set(key, job);
  return job;
}

// What `open` may do with a file. Documents open in their app, text in the text editor;
// anything that could execute (apps, scripts with a launcher, unknown binaries) is only revealed.
const MAC_OPEN_DOC_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.heic', '.svg', '.ico', '.psd',
  '.pdf', '.html', '.htm',
  '.glb', '.gltf', '.stl', '.obj', '.fbx', '.3mf', '.ply', '.usdz', '.step', '.stp', '.iges', '.igs',
  '.fcstd', '.blend', '.dxf', '.dwg', '.epro', '.epro2', '.kicad_pcb', '.kicad_sch', '.kicad_pro',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.key', '.pages', '.numbers', '.rtf', '.csv',
  '.mp4', '.mov', '.m4v', '.webm', '.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg',
]);
const MAC_OPEN_TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.log', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.css', '.scss', '.less', '.xml',
  '.py', '.ipynb', '.sh', '.bash', '.zsh', '.fish', '.c', '.cc', '.cpp', '.h', '.hpp', '.m', '.mm', '.swift',
  '.rs', '.go', '.java', '.kt', '.rb', '.php', '.pl', '.lua', '.r', '.sql', '.cmake', '.mk', '.ld', '.s',
  '.gitignore', '.stignore', '.dockerfile', '.lock',
]);

function macOpenArgs(target, reveal) {
  if (reveal) return { mode: 'reveal', args: ['-R', target] };
  let st = null;
  try { st = fs.statSync(target); } catch {}
  if (!st) return { mode: 'reveal', args: ['-R', target] };
  if (st.isDirectory()) {
    return /\.(app|bundle|framework|plugin|kext|prefpane|workflow|action|pkg|mpkg|saver|qlgenerator)$/i.test(target)
      ? { mode: 'reveal', args: ['-R', target] }
      : { mode: 'open', args: [target] };
  }
  const ext = path.extname(target).toLowerCase();
  const base = path.basename(target).toLowerCase();
  if (MAC_OPEN_DOC_EXTS.has(ext)) return { mode: 'open', args: [target] };
  if (MAC_OPEN_TEXT_EXTS.has(ext) || ['dockerfile', 'makefile', 'readme', 'license', 'claude.md'].includes(base)) {
    return { mode: 'text', args: ['-t', target] };
  }
  return { mode: 'reveal', args: ['-R', target] };
}

// Attachments for a prompt: <session cwd>/.takt/uploads/<stamp>-<name> on the node. The folder
// carries a "*" .gitignore so uploads never show up in the project's git status.
const CHAT_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

function chatUploadName(raw) {
  const base = path.posix.basename(String(raw || '').replace(/\\/g, '/')).replace(/[\x00-\x1f]/g, '').trim();
  const safe = base.replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_').replace(/^[.\-]+/, '').slice(-80) || 'file';
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}-${safe}`;
}

function uploadChatAttachment(node, cwd, rawName, stream, size) {
  const dir = path.posix.join(cwd.replace(/\/+$/, '') || '/', '.takt', 'uploads');
  const name = chatUploadName(rawName);
  const remotePath = path.posix.join(dir, name);
  const qd = shSingleQuote(dir);
  const qf = shSingleQuote(remotePath);
  const qp = shSingleQuote(`${remotePath}.part`);
  const cmd = `mkdir -p ${qd} && { [ -e ${qd}/.gitignore ] || printf '*\\n' > ${qd}/.gitignore; } && cat > ${qp} && mv -f ${qp} ${qf} && echo takt-upload-ok`;
  return new Promise((resolve) => {
    let settled = false;
    let received = 0;
    let out = '';
    let err = '';
    let timer = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const child = spawn('ssh', [...DOCKTERM_SSH_OPTS, node.sshHost, cmd], {
      windowsHide: true,
      env: {
        ...process.env,
        PATH: PATH_ENV,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, error: '上传超时' });
    }, 30000 + Math.ceil(size / (1024 * 1024)) * 4000);
    stream.on('data', (chunk) => {
      received += chunk.length;
      if (received > CHAT_UPLOAD_MAX_BYTES) {
        try { child.kill('SIGKILL'); } catch {}
        finish({ ok: false, error: '文件太大' });
      }
    });
    stream.on('error', () => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, error: '上传中断' });
    });
    child.stdin.on('error', () => {});
    stream.pipe(child.stdin);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('close', (code) => {
      if (code === 0 && out.includes('takt-upload-ok') && received === size) {
        finish({ ok: true, remotePath, name, size: received });
      } else {
        finish({ ok: false, error: (err.trim().split('\n').pop() || `上传失败（${code}）`).slice(0, 200) });
      }
    });
  });
}

// Claude usage (/usage) and model list (/model) per node — fetched on the node with its own
// OAuth credentials; nothing is typed into the terminal.
const claudeMetaCache = new Map(); // host -> { usage: {at, data}, models: {at, data} }

async function fetchClaudeMeta({ nodeId, cwd, parts, force }) {
  const node = getNodeById(nodeId);
  const host = node && node.sshHost;
  if (!host) return { ok: false, error: '该节点没有配置 SSH 主机' };
  const want = new Set(String(parts || 'usage,models,current').split(',').map((x) => x.trim()).filter(Boolean));
  const now = Date.now();
  let c = claudeMetaCache.get(host);
  if (!c) {
    c = {};
    claudeMetaCache.set(host, c);
  }
  const need = [];
  if (want.has('usage') && (force || !c.usage || now - c.usage.at > 60 * 1000)) need.push('usage');
  if (want.has('models') && (force || !c.models || now - c.models.at > (c.models.data.models.length ? 6 * 3600 * 1000 : 60 * 1000))) need.push('models');
  if (want.has('current')) need.push('current');

  let settings = null;
  let error = '';
  if (need.length) {
    const raw = await runDocktermRemotePy(host, { mode: 'meta', parts: need, cwd: String(cwd || '') }, 15000);
    if (!raw) {
      error = '无法连接节点';
    } else {
      if (need.includes('usage')) c.usage = { at: now, data: { usage: raw.usage || null, error: raw.usageError || '', plan: raw.plan || '' } };
      if (need.includes('models')) c.models = { at: now, data: { models: Array.isArray(raw.models) ? raw.models : [], extraModels: Array.isArray(raw.extraModels) ? raw.extraModels : [], error: raw.modelsError || '' } };
      if (need.includes('current')) settings = raw.settings || null;
    }
  }
  const out = { ok: !error || Boolean(c.usage || c.models), nodeId: node.id, error };
  if (want.has('usage')) {
    out.usage = c.usage ? c.usage.data.usage : null;
    out.usageError = c.usage ? c.usage.data.error : error;
    out.plan = c.usage ? c.usage.data.plan : '';
    out.usageCheckedAt = c.usage ? c.usage.at : 0;
  }
  if (want.has('models')) {
    out.models = c.models ? c.models.data.models : [];
    out.extraModels = c.models ? c.models.data.extraModels : [];
    out.modelsError = c.models ? c.models.data.error : error;
  }
  if (want.has('current')) out.settings = settings;
  return out;
}

// ============================================================================
// 5. HTTP & WebSocket Server
// ============================================================================

let lastRemoteCloudcliMeta = null;

function vpsDirectCtx() {
  return {
    uiPrefs,
    vpsWizard,
    sshExec,
    bridge: require('../integrations/cloudcli/cloudcli-bridge'),
    getUiPort: () => PORT,
    getUpstreamPort: () => (lastRemoteCloudcliMeta && Number(lastRemoteCloudcliMeta.remotePort))
      || require('./env-desktop').TAKT_REMOTE_CLOUDCLI_PORT || 3101,
  };
}

function aionuiRemoteCtx() {
  return { uiPrefs, vpsWizard, sshExec, cfg };
}

function buildAcpStatusSnapshot() {
  bindAionUiPluginHostContext();
  const base = acpBridge.detectEnvironment();
  const aionuiPlugin = aionuiPluginManager.getStatus();
  let aionuiPatch = null;
  let aionuiRemote = null;
  const plugin = aionuiPluginManager.getLoadedPlugin();
  if (plugin && typeof plugin.getAcpStatusExtra === 'function') {
    try {
      const extra = plugin.getAcpStatusExtra() || {};
      aionuiPatch = extra.aionuiPatch || null;
      aionuiRemote = extra.aionuiRemote || null;
    } catch { /* ignore */ }
  }
  return { ...base, aionuiPlugin, aionuiPatch, aionuiRemote };
}

function parseCloudOnboarding(text) {
  const src = String(text || '');
  const re = /CLOUD_ONBOARDING_JSON\s+(\{.*\})/g;
  let last = null;
  let match;
  while ((match = re.exec(src))) last = match[1];
  if (!last) return null;
  try { return JSON.parse(last); } catch {
    return { ok: false, parseError: true, raw: last.slice(0, 300) };
  }
}

function parseCloudProjects(text) {
  const src = String(text || '');
  const re = /CLOUD_PROJECTS_JSON\s+(\{.*\})/g;
  let last = null;
  let match;
  while ((match = re.exec(src))) last = match[1];
  if (!last) return null;
  try { return JSON.parse(last); } catch {
    return { ok: false, parseError: true, raw: last.slice(0, 300) };
  }
}

function parseRemoteToolsJson(text) {
  const src = String(text || '');
  const re = /TAKT_TOOLS_JSON\s+(\{.*\})/g;
  let last = null;
  let match;
  while ((match = re.exec(src))) last = match[1];
  if (!last) return null;
  try { return JSON.parse(last); } catch { return null; }
}

function parseTaggedJsonMarker(text, marker) {
  const src = String(text || '');
  const re = new RegExp(escapeRegExp(marker) + ':(\\{[^\\n]*\\})', 'g');
  let last = null;
  let match;
  while ((match = re.exec(src))) last = match[1];
  if (!last) return null;
  try { return JSON.parse(last); } catch { return null; }
}

/** In-memory VPS disk probe cache — never blocks /api/dashboard first paint. */
let _vpsDiskCache = { at: 0, disk: null, error: null };
const VPS_DISK_CACHE_TTL_MS = 60 * 1000;
let _vpsDiskCleanupInflight = null;

function parseRemoteReadyInfo(text) {
  const src = String(text || '');
  const re = /CLOUDCLI_REMOTE_READY\s+port=(\d+)(?:\s+pid=(\d+))?/g;
  let last = null;
  let m;
  while ((m = re.exec(src))) {
    last = { port: Number(m[1]) || 0, pid: m[2] ? Number(m[2]) : null };
  }
  return last;
}

function buildDesiredRemoteProjects(syncCtx = {}) {
  const conn = (syncCtx && syncCtx.conn) || (vpsWizard.loadState() || {}).connection || {};
  const user = (conn && conn.user) || 'dev';
  let remoteRoot = String((syncCtx && syncCtx.remoteWorkDir) || '').trim().replace(/\/+$/, '');
  if (!remoteRoot || !remoteRoot.startsWith('/')) {
    remoteRoot = defaultRemoteWorkDirForUser(user);
  }
  const prefs = (syncCtx && syncCtx.prefs) || uiPrefs.load();
  const projects = uiPrefs.normalizeProjects(prefs.projects, prefs.workDir || LOCAL_WORK_DIR, prefs.extraDirs || []);
  const out = [];
  const seen = new Set();

  if (projects.length) {
    projects.forEach((proj, idx) => {
      const slug = String(proj.id || `proj_${idx + 1}`).replace(/^proj_/, '').replace(/[^a-zA-Z0-9_-]/g, '') || `p${idx + 1}`;
      let pRemote = String(proj.remoteDir || '').trim().replace(/\/+$/, '');
      if (!pRemote || !pRemote.startsWith('/')) {
        pRemote = (idx === 0 || proj.id === 'proj_default') ? remoteRoot : `${remoteRoot}/${slug}`;
      }
      if (seen.has(pRemote)) return;
      seen.add(pRemote);
      const localMain = proj.mainDir || (syncCtx && syncCtx.workDir) || LOCAL_WORK_DIR;
      const ad = uiPrefs.resolveAddDirs(proj.subDirs || [], {
        forRemote: true,
        localWorkDir: localMain,
        remoteWorkDir: pRemote,
      });
      const subDirs = (ad.remoteExtraMap || []).map((x) => x.remote).filter(Boolean);
      out.push({
        path: pRemote,
        name: proj.name || path.posix.basename(pRemote) || '默认项目',
        subDirs,
      });
    });
  } else {
    const baseName = path.posix.basename(remoteRoot) || 'work';
    const mapList = syncCtx && syncCtx.addDir && Array.isArray(syncCtx.addDir.remoteExtraMap)
      ? syncCtx.addDir.remoteExtraMap
      : [];
    out.push({
      path: remoteRoot,
      name: `${baseName} · 主工作区`,
      subDirs: mapList.map((x) => x && x.remote).filter(Boolean),
    });
    seen.add(remoteRoot);
  }
  return out;
}

/**
 * Refresh the remote locked start script, sync desired CloudCLI projects + onboarding,
 * then start/reuse user-isolated CloudCLI (:3101..3115).
 */
async function ensureRemoteCloudcliStarted(hints = {}, syncCtx = {}) {
  const envDesktop = require('./env-desktop');
  const projects = buildDesiredRemoteProjects(syncCtx);
  const startCmd = envDesktop.buildCloudCliEnsureRemoteScript({ projects });
  const looksMissing = (text) => /command not found|not found|No such file|CLOUDCLI_NEED|Cannot find module|@cloudcli-ai\/cloudcli|takt-cloudcli-start/i.test(String(text || ''));
  const looksRunning = (text) => /CLOUDCLI_(STARTED|ALREADY_RUNNING|REMOTE_READY)/i.test(String(text || ''));
  void hints;

  const runStart = async () => {
    const r = await vpsWizard.runRemoteScript(startCmd, { timeoutMs: 120000, keepTail: true });
    const output = String(r.output || '');
    const readyInfo = parseRemoteReadyInfo(output);
    const onboarding = parseCloudOnboarding(output);
    const projectsSync = parseCloudProjects(output);
    return { ...r, output, readyInfo, cloudOnboarding: onboarding, projectsSync };
  };

  const recordMeta = (res) => {
    const remotePort = (res.readyInfo && res.readyInfo.port) || envDesktop.TAKT_REMOTE_CLOUDCLI_PORT || 3101;
    const remotePid = (res.readyInfo && res.readyInfo.pid) || null;
    lastRemoteCloudcliMeta = {
      remotePort,
      remotePid,
      onboarding: res.cloudOnboarding || null,
      projectsSync: res.projectsSync || null,
      desiredProjects: projects,
      updatedAt: new Date().toISOString(),
    };
    return lastRemoteCloudcliMeta;
  };

  try {
    let first;
    try {
      first = await runStart();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      // SSH/fingerprint issues are fatal — do not pretend install can fix them
      if (/指纹|密码|SSH|连接|confirm/i.test(msg)) {
        return { ok: false, fatal: true, detail: msg };
      }
      first = { ok: false, exitCode: 1, output: msg };
    }

    if (first.ok || looksRunning(first.output)) {
      const meta = recordMeta(first);
      return {
        ok: true,
        remotePort: meta.remotePort,
        remoteMeta: meta,
        detail: first.output.slice(0, 1800) || 'remote cloudcli started',
        cloudOnboarding: first.cloudOnboarding,
        projectsSync: first.projectsSync,
      };
    }

    if (/ENOSPC|No space left on device/i.test(String(first.output || ''))) {
      return {
        ok: false,
        fatal: true,
        diskFull: true,
        detail: first.output,
      };
    }

    if (looksMissing(first.output) || first.exitCode !== 0) {
      const installScript = envDesktop.buildCloudCliInstallScript();
      let inst;
      try {
        inst = await vpsWizard.runRemoteScript(installScript, { timeoutMs: 180000 });
      } catch (e) {
        return {
          ok: false,
          fatal: true,
          detail: '远端未安装 @cloudcli-ai/cloudcli，自动安装失败：' + (e && e.message ? e.message : String(e)),
        };
      }
      const instOut = String(inst.output || '');
      if (!(inst.ok && /CLOUDCLI_INSTALL_OK/.test(instOut))) {
        return {
          ok: false,
          fatal: true,
          detail: '远端未安装 @cloudcli-ai/cloudcli，自动安装未成功：' + instOut.slice(0, 400),
        };
      }
      const retry = await runStart();
      if (retry.ok || looksRunning(retry.output)) {
        const meta = recordMeta(retry);
        return {
          ok: true,
          remotePort: meta.remotePort,
          remoteMeta: meta,
          detail: '已自动安装 @cloudcli-ai/cloudcli 并启动：' + String(retry.output || '').slice(0, 400),
          cloudOnboarding: retry.cloudOnboarding,
          projectsSync: retry.projectsSync,
        };
      }
      return {
        ok: false,
        fatal: true,
        detail: '远端已安装 CloudCLI 脚本但仍无法启动：' + String(retry.output || first.output || '').slice(0, 400),
      };
    }

    return {
      ok: false,
      detail: first.output.slice(0, 500) || '远端 takt-cloudcli-start 失败',
    };
  } catch (e) {
    return { ok: false, fatal: true, detail: e && e.message ? e.message : String(e) };
  }
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const limit = Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : (2 * 1024 * 1024);
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let tooLarge = false;
    function done(val) {
      if (settled) return;
      settled = true;
      resolve(val);
    }
    req.on('data', (c) => {
      if (settled || tooLarge) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) {
        done({ __tooLarge: true, limit });
        return;
      }
      const raw = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
      if (!raw.trim()) {
        done({});
        return;
      }
      try {
        done(JSON.parse(raw));
      } catch {
        const invalid = {};
        Object.defineProperty(invalid, '__invalidJson', { value: true, enumerable: false });
        done(invalid);
      }
    });
    req.on('error', () => done({}));
    req.on('aborted', () => done({}));
  });
}

/** True unless prefs.modules.cloudcli.enabled is explicitly false. */
function isCloudcliModuleEnabled(prefs) {
  const p = prefs || (() => { try { return uiPrefs.load(); } catch { return null; } })();
  if (!p || !p.modules || !p.modules.cloudcli) return true;
  return p.modules.cloudcli.enabled !== false;
}

function resolveActiveSshHost() {
  try {
    const nodes = loadNodes();
    const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
      || nodes.find((n) => n && n.enabled)
      || nodes[0]
      || null;
    if (primary && String(primary.sshHost || '').trim()) return String(primary.sshHost).trim();
  } catch { /* ignore */ }
  try {
    const st = vpsWizard.loadState() || {};
    const conn = st.connection || {};
    if (conn && String(conn.host || '').trim()) {
      return String(conn.configAlias || conn.alias || conn.host).trim();
    }
  } catch { /* ignore */ }
  return '';
}

async function stopCloudcliLocalForModule() {
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  try { bridge.stopCloudcliTunnelWatchdog(); } catch { /* ignore */ }
  try { bridge.stopManagedProcesses(); } catch { /* ignore */ }
  try {
    const nodes = loadNodes();
    for (const node of nodes) {
      if (!node || !node.id) continue;
      try { claudeChatsMount.stopLocalSftp(node.id); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { ok: true };
}

async function runRemoteCloudcliScript({ stopAll, keepPort }) {
  const envDesktop = require('./env-desktop');
  let conn = {};
  try { conn = (vpsWizard.loadState() || {}).connection || {}; } catch { conn = {}; }
  if (!conn || !String(conn.host || '').trim()) {
    return { ok: false, skipped: true, error: 'no_active_remote' };
  }
  const port = Number(keepPort) > 0
    ? Number(keepPort)
    : (envDesktop.TAKT_REMOTE_CLOUDCLI_PORT || 3101);
  const script = moduleRegistry.buildRemoteCloudcliInspectAndDedupeScript({
    stopAll: stopAll === true,
    keepPort: port,
  });
  const r = await vpsWizard.runRemoteScript(script, { timeoutMs: 45000 });
  const parsed = moduleRegistry.parseRemoteCloudcliScriptOutput(r && r.output);
  return {
    ok: !!(r && r.ok) && !parsed.error,
    remoteOk: !!(r && r.ok),
    keepPort: port,
    ...parsed,
  };
}

const registry = moduleRegistry.createRegistry({
  statusCacheMs: 8000,
  statusTimeoutMs: 2500,
  getPrefs: () => uiPrefs.load(),
  savePrefs: (partial) => uiPrefs.save(partial || {}),
  getCloudcliStatus: async () => {
    const bridge = require('../integrations/cloudcli/cloudcli-bridge');
    const envDesktop = require('./env-desktop');
    let conn = {};
    let route = null;
    let hints = {};
    try {
      const st = vpsWizard.loadState() || {};
      conn = st.connection || {};
      route = st.route || null;
      hints = envDesktop.buildSshForwardHint(conn);
    } catch {
      hints = envDesktop.buildSshForwardHint({});
    }
    return bridge.status({ ...hints, connection: conn, route });
  },
  stopCloudcliLocal: () => stopCloudcliLocalForModule(),
  stopRemoteCloudcli: () => runRemoteCloudcliScript({ stopAll: true }),
  dedupeRemoteCloudcli: (opts) => runRemoteCloudcliScript({
    stopAll: false,
    keepPort: opts && opts.keepPort,
  }),
  getAcpStatus: () => acpBridge.detectEnvironment(),
  syncAcp: () => {
    const prefs = uiPrefs.load();
    const sshHost = resolveActiveSshHost();
    return acpBridge.syncSandboxConfig({ sshHost, prefs });
  },
  getFridayStatus: async () => {
    if (!isFridayEnabled()) return { ok: true, shielded: true, running: false };
    const fridayBridge = require('../integrations/friday/friday-bridge');
    return fridayBridge.status({
      ctx: { uiPrefs, getNodeById, vpsWizard, sshExec },
    });
  },
  stopFriday: () => {
    if (!isFridayEnabled()) return { ok: true, shielded: true, stopped: false };
    const fridayBridge = require('../integrations/friday/friday-bridge');
    return fridayBridge.stopTunnel();
  },
  getMcpStatus: async () => {
    try {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      return {
        ok: true,
        mcpTunnel: bridge.mcpTunnelStatus(),
        sshBridge: bridge.sshBridgeStatus(),
      };
    } catch (e) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  },
  getRemoteAccessStatus: () => {
    const prefs = uiPrefs.load();
    const ra = uiPrefs.normalizeCloudcliRemoteAccess(prefs.cloudcliRemoteAccess || {});
    const bridge = require('../integrations/cloudcli/cloudcli-bridge');
    const bindInfo = bridge.getProxyBindInfo();
    return {
      enabled: !!ra.enabled,
      acked: !!ra.acked,
      listening: !!bindInfo.listening,
      bindHost: bindInfo.bindHost || '127.0.0.1',
      proxyPort: bindInfo.proxyPort || 3001,
    };
  },
  getSafeBrowserStatus: () => {
    try {
      if (typeof vpsSafeBrowser.getStatus === 'function') {
        return vpsSafeBrowser.getStatus({ vpsWizard });
      }
    } catch { /* ignore */ }
    return { ok: true };
  },
  getTerminalStatus: () => ({
    ok: true,
    tabs: typeof docktermTabs !== 'undefined' && docktermTabs && typeof docktermTabs.size === 'number'
      ? docktermTabs.size
      : 0,
  }),
});

const CLOUDCLI_FW_RULE_NAME = 'TAKT CloudCLI 3001';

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
  // 100.64.0.0/10
  return a === 100 && b >= 64 && b <= 127;
}

function isVirtualNicName(name) {
  const n = String(name || '').toLowerCase();
  return /virtual|vmware|vbox|hyper-v|vethernet|docker|wsl|loopback|bluetooth|teredo|isatap|vpn|tap-windows|npcap|zerotier|hamachi/.test(n);
}

function listCloudcliAccessUrls(port) {
  const p = Number(port) || 3001;
  const lanUrls = [];
  const tailscaleUrls = [];
  let ifaces = {};
  try { ifaces = os.networkInterfaces() || {}; } catch { ifaces = {}; }
  for (const [name, list] of Object.entries(ifaces)) {
    if (isVirtualNicName(name)) continue;
    for (const addr of list || []) {
      if (!addr || (addr.family !== 'IPv4' && addr.family !== 4)) continue;
      if (addr.internal) continue;
      const ip = String(addr.address || '');
      if (!ip || ip.startsWith('127.')) continue;
      const url = `http://${ip}:${p}/`;
      if (isTailscaleIpv4(ip)) {
        if (!tailscaleUrls.includes(url)) tailscaleUrls.push(url);
      } else if (isPrivateLanIpv4(ip)) {
        if (!lanUrls.includes(url)) lanUrls.push(url);
      }
    }
  }
  return { lanUrls, tailscaleUrls };
}

function cloudcliFirewallCmd(port) {
  const p = Number(port) || 3001;
  return `netsh advfirewall firewall add rule name="${CLOUDCLI_FW_RULE_NAME}" dir=in action=allow protocol=TCP localport=${p} profile=private`;
}

function detectCloudcliFirewallRule(port) {
  if (process.platform !== 'win32') {
    return { ok: null, detail: '非 Windows，跳过防火墙规则检测' };
  }
  try {
    const r = spawnSync(
      'netsh',
      ['advfirewall', 'firewall', 'show', 'rule', `name=${CLOUDCLI_FW_RULE_NAME}`],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }
    );
    const out = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (/No rules match|没有与指定条件相匹配的规则|找不到/i.test(out)) {
      return { ok: false, detail: '未找到防火墙放行规则' };
    }
    if (r.status === 0 && /Enabled:\s*Yes|已启用:\s*是|Action:\s*Allow|操作:\s*允许/i.test(out)) {
      const p = Number(port) || 3001;
      if (new RegExp(String(p)).test(out) || out.includes(CLOUDCLI_FW_RULE_NAME)) {
        return { ok: true, detail: '已检测到放行规则' };
      }
      return { ok: true, detail: '已检测到同名放行规则' };
    }
    return { ok: false, detail: '规则存在但未确认启用' };
  } catch (e) {
    return { ok: false, detail: e && e.message ? e.message : String(e) };
  }
}

function tryEnsureCloudcliFirewallRule(port) {
  if (process.platform !== 'win32') {
    return { ok: null, attempted: false, detail: '非 Windows' };
  }
  const pre = detectCloudcliFirewallRule(port);
  if (pre.ok === true) return { ok: true, attempted: false, detail: pre.detail };
  try {
    const p = Number(port) || 3001;
    const r = spawnSync(
      'netsh',
      [
        'advfirewall', 'firewall', 'add', 'rule',
        `name=${CLOUDCLI_FW_RULE_NAME}`,
        'dir=in', 'action=allow', 'protocol=TCP',
        `localport=${p}`, 'profile=private',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 8000 }
    );
    const out = `${r.stdout || ''}\n${r.stderr || ''}`;
    if (r.status === 0 || /Ok\.|成功/i.test(out)) {
      return { ok: true, attempted: true, detail: '已添加 Private 配置文件入站放行规则' };
    }
    const post = detectCloudcliFirewallRule(port);
    return {
      ok: post.ok === true,
      attempted: true,
      detail: (out.trim() || '添加规则失败（可能缺少管理员权限）').slice(0, 400),
    };
  } catch (e) {
    return {
      ok: false,
      attempted: true,
      detail: e && e.message ? e.message : String(e),
    };
  }
}

function buildRemoteAccessNotices({ enabled, bindHost, firewallRuleOk }) {
  const notices = [
    'Claude 出口与隐私防火墙仍在 VPS 与受控 MCP 中运行：不会把本机系统信息、公网 IP、真实时区泄漏给模型侧。',
    '跨设备访问仅把「本机 CloudCLI 网页代理」开放给可信内网/Tailscale；用完请随手关闭。',
    '主控电脑需保持云桥台运行且不休眠，否则手机/平板会立刻断开。',
    '务必在 CloudCLI 网页端设置强登录密码；切勿在公共 Wi-Fi 上开放跨设备访问。',
  ];
  if (enabled && bindHost === '0.0.0.0') {
    notices.push('当前已绑定 0.0.0.0：同一局域网或 Tailscale 内的设备可通过下方地址访问。');
  } else {
    notices.push('当前默认仅回环 127.0.0.1：只有本机能打开 CloudCLI。');
  }
  if (firewallRuleOk === false) {
    notices.push('Windows 防火墙可能尚未放行该端口；可展开下方命令以管理员身份执行。');
  }
  return notices;
}

/** Module-level SSH reverse-tunnel probe cache (must NOT live inside createServer — that resets every request). */
let _extSshTunnelCache = { at: 0, key: '', value: null };
const EXT_SSH_TUNNEL_TTL_MS = 8000;
function invalidateExternalSshReverseTunnelCache() {
  _extSshTunnelCache = { at: 0, key: '', value: null };
}

function detectExternalSshReverseTunnelAsync(remotePort = 2222, localSshPort = 22) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ active: false, pids: [], details: [] });
  }
  const key = `${Number(remotePort)}:${Number(localSshPort)}`;
  const now = Date.now();
  if (_extSshTunnelCache.value && _extSshTunnelCache.key === key && (now - _extSshTunnelCache.at) < EXT_SSH_TUNNEL_TTL_MS) {
    return Promise.resolve(_extSshTunnelCache.value);
  }
  return new Promise((resolve) => {
    // Digit boundaries avoid false hits on MCP ports like 18765 / 18766.
    const patForward = `(?<!\\d)${Number(remotePort)}:127\\.0\\.0\\.1:${Number(localSshPort)}(?!\\d)`;
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.Name -match 'powershell|pwsh|ssh') -and ($_.CommandLine -notmatch 'Get-CimInstance') -and ($_.CommandLine -match 'start-reverse-tunnel|${patForward}') } | Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress`,
    ].join('; ');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let out = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      const empty = { active: false, pids: [], details: [] };
      _extSshTunnelCache = { at: Date.now(), key, value: empty };
      resolve(empty);
    }, 7000);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.on('error', () => {
      clearTimeout(timer);
      const empty = { active: false, pids: [], details: [] };
      _extSshTunnelCache = { at: Date.now(), key, value: empty };
      resolve(empty);
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const trimmed = out.trim();
        if (!trimmed) {
          const empty = { active: false, pids: [], details: [] };
          _extSshTunnelCache = { at: Date.now(), key, value: empty };
          resolve(empty);
          return;
        }
        const parsed = JSON.parse(trimmed);
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        const valid = rows.filter((r) => r && r.ProcessId);
        const value = {
          active: valid.length > 0,
          pids: valid.map((r) => Number(r.ProcessId)).filter(Boolean),
          details: valid.map((r) => `${r.Name || 'proc'}(${r.ProcessId}): ${String(r.CommandLine || '').slice(0, 140)}`),
        };
        _extSshTunnelCache = { at: Date.now(), key, value };
        resolve(value);
      } catch {
        const empty = { active: false, pids: [], details: [] };
        _extSshTunnelCache = { at: Date.now(), key, value: empty };
        resolve(empty);
      }
    });
  });
}

async function stopAllSchemeBTunnelsAsync(sshCfg, { stopExternal = true } = {}) {
  invalidateExternalSshReverseTunnelCache();
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  bridge.stopSshReverseBridge();
  let stoppedExternalPids = [];
  let disabledScheduledTasks = [];
  if (stopExternal && process.platform === 'win32') {
    const rp = Number((sshCfg && sshCfg.remotePort) || 2222);
    const lp = Number((sshCfg && sshCfg.localSshPort) || 22);
    const patForward = `(?<!\\d)${rp}:127\\.0\\.0\\.1:${lp}(?!\\d)`;
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
      "$killed = @()",
      "$disabledTasks = @()",
      "$tasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'VPS-LocalProjects-Tunnel' -or ((($_.Actions | ForEach-Object { $_.Arguments }) -join ' ') -match 'start-reverse-tunnel') })",
      "foreach ($t in $tasks) { if ($t.State -eq 'Running') { Stop-ScheduledTask -TaskName $t.TaskName -ErrorAction SilentlyContinue }; if ($t.State -ne 'Disabled') { Disable-ScheduledTask -TaskName $t.TaskName -ErrorAction SilentlyContinue; $disabledTasks += [string]$t.TaskName } }",
      `$pat = '${patForward}'`,
      "$psIds = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.Name -match '^(powershell|pwsh)') -and ($_.CommandLine -notmatch 'Get-CimInstance') -and ($_.CommandLine -match \"start-reverse-tunnel|$pat\") } | ForEach-Object { [int]$_.ProcessId })",
      "if ($psIds.Count -gt 0) { Stop-Process -Id $psIds -Force -ErrorAction SilentlyContinue; $killed += $psIds; Start-Sleep -Milliseconds 200 }",
      "$sshIds = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.Name -match '^ssh') -and ($_.CommandLine -notmatch 'Get-CimInstance') -and ($_.CommandLine -match \"start-reverse-tunnel|$pat\") } | ForEach-Object { [int]$_.ProcessId })",
      "if ($sshIds.Count -gt 0) { Stop-Process -Id $sshIds -Force -ErrorAction SilentlyContinue; $killed += $sshIds }",
      "$killed = @($killed | Sort-Object -Unique)",
      "$disabledTasks = @($disabledTasks | Sort-Object -Unique)",
      "[ordered]@{ pids = @($killed); disabledTasks = @($disabledTasks) } | ConvertTo-Json -Compress",
    ].join('; ');
    const r = await runCmd(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      12000
    );
    const rawOut = String((r && r.stdout) || '').trim();
    const jsonLine = rawOut.split(/\r?\n/).filter(Boolean).pop() || '';
    try {
      const parsed = jsonLine ? JSON.parse(jsonLine) : null;
      const pidsRaw = parsed && parsed.pids;
      const tasksRaw = parsed && parsed.disabledTasks;
      stoppedExternalPids = [].concat(pidsRaw == null ? [] : pidsRaw)
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0);
      disabledScheduledTasks = [].concat(tasksRaw == null ? [] : tasksRaw)
        .map((s) => String(s || '').trim())
        .filter(Boolean);
    } catch {
      stoppedExternalPids = rawOut
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      disabledScheduledTasks = [];
    }
    await new Promise((r2) => setTimeout(r2, 450));
  }
  const ext = await detectExternalSshReverseTunnelAsync(sshCfg.remotePort, sshCfg.localSshPort);
  return {
    managedTunnel: bridge.sshBridgeStatus(),
    externalTunnel: ext,
    stoppedExternalPids,
    disabledScheduledTasks,
  };
}

let _chatsSyncLastAt = 0;
let _chatsSyncInFlight = null;
const CHATS_SYNC_THROTTLE_MS = 45000;

function countLocalChatSessionsSafe() {
  try {
    if (typeof claudeChatsMount.listLocalChatSessions === 'function') {
      const sessions = claudeChatsMount.listLocalChatSessions();
      return Array.isArray(sessions) ? sessions.length : 0;
    }
  } catch { /* ignore */ }
  return 0;
}

/**
 * Incrementally sync VPS ~/.claude/projects JSONL chats into local chatsRoot.
 * No 20MB cap — uses independent `.vps-sync-state.json` + 64MB gzipped chunks (resumable).
 */
async function syncVpsChatsToLocalAsync(opts = {}) {
  const force = !!(opts && opts.force);
  const now = Date.now();
  if (!force && _chatsSyncInFlight) return _chatsSyncInFlight;
  if (_chatsSyncInFlight) return _chatsSyncInFlight;
  if (!force && _chatsSyncLastAt && (now - _chatsSyncLastAt) < CHATS_SYNC_THROTTLE_MS) {
    return {
      ok: true,
      throttled: true,
      chatsRoot: claudeChatsMount.getChatsRoot(),
      syncedFiles: 0,
      totalSessions: countLocalChatSessionsSafe(),
      bytes: 0,
      syncedAt: new Date(_chatsSyncLastAt).toISOString(),
      autoSync: vpsChatsSync.getSyncStatus(),
    };
  }

  const run = (async () => {
    const chatsRoot = claudeChatsMount.getChatsRoot();
    fs.mkdirSync(chatsRoot, { recursive: true });
    let conn = null;
    try {
      const wst = vpsWizard.loadState() || {};
      conn = (wst && wst.connection) || null;
      if (!conn || !String(conn.host || '').trim()) {
        return {
          ok: false,
          error: '尚未配置 VPS SSH 连接',
          chatsRoot,
          syncedFiles: 0,
          totalSessions: countLocalChatSessionsSafe(),
          bytes: 0,
          syncedAt: new Date().toISOString(),
        };
      }
      if (!(wst.fingerprint && wst.fingerprint.confirmed)) {
        return {
          ok: false,
          error: '请先完成 SSH 指纹确认',
          chatsRoot,
          syncedFiles: 0,
          totalSessions: countLocalChatSessionsSafe(),
          bytes: 0,
          syncedAt: new Date().toISOString(),
        };
      }
    } catch (e) {
      return {
        ok: false,
        error: e && e.message ? e.message : String(e),
        chatsRoot,
        syncedFiles: 0,
        totalSessions: countLocalChatSessionsSafe(),
        bytes: 0,
        syncedAt: new Date().toISOString(),
      };
    }

    try {
      const out = await vpsChatsSync.syncVpsChatsIncremental({
        conn,
        chatsRoot,
        sshExec,
      });
      _chatsSyncLastAt = Date.now();
      return {
        ...out,
        totalSessions: out.totalSessions != null ? out.totalSessions : countLocalChatSessionsSafe(),
        autoSync: vpsChatsSync.getSyncStatus(),
      };
    } catch (e) {
      return {
        ok: false,
        error: e && e.message ? e.message : String(e),
        chatsRoot,
        syncedFiles: 0,
        totalSessions: countLocalChatSessionsSafe(),
        bytes: 0,
        syncedAt: new Date().toISOString(),
        autoSync: vpsChatsSync.getSyncStatus(),
      };
    }
  })();

  _chatsSyncInFlight = run.finally(() => { _chatsSyncInFlight = null; });
  return _chatsSyncInFlight;
}

function scheduleChatsSyncBackground(reason) {
  setImmediate(() => {
    syncVpsChatsToLocalAsync({ force: false }).catch(() => {});
  });
}


function getManagedLocalMcpsList() {
  try {
    const p = uiPrefs.load();
    return uiPrefs.normalizeLocalMcps((p && p.localTools && p.localTools.localMcps) || []);
  } catch {
    return [];
  }
}

function buildManagedLocalMcpsPayload(mcpPort, mcpToken) {
  const list = getManagedLocalMcpsList();
  const out = {};
  for (const item of list) {
    if (!item || item.enabled === false) continue;
    out[item.id] = {
      type: 'http',
      url: `http://127.0.0.1:${mcpPort}/mcp-proxy/${encodeURIComponent(item.id)}`,
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        'X-ClaudeBridge-Proxy': '1',
      },
    };
  }
  return out;
}

function buildLocalMcpGuideMarkdown(localSummary) {
  const loc = localSummary || {};
  const extras = Array.isArray(loc.subDirs) && loc.subDirs.length
    ? loc.subDirs.map((_, i) => `/extra/${loc.subAliases && loc.subAliases[i] ? loc.subAliases[i] : ('dir' + (i + 1))}`).join(', ')
    : '（无）';
  const enabledMcps = getManagedLocalMcpsList().filter((m) => m && m.enabled !== false);
  const mcpLine = enabledMcps.length
    ? `- **已桥接本机 MCP 服务（原生直调）**：${enabledMcps.map((m) => `\`${m.id}\`（${m.name}）`).join('、')}。涉及 Godot 实时编辑器查看/改节点/调材质/读报错/截屏优先直调 \`godot-ai\` MCP；涉及 Blender 实时建模/场景控制优先直调 \`blender\` MCP；文件读写、CLI 回归测试与后台长任务继续用 \`takt-local-tools\`。`
    : '';
  return [
    '<!-- TAKT-LOCAL-MCP-GUIDE-START -->',
    '## 工作区代码 / 聊天与引擎访问规则（虚拟路径规范）',
    '- 用户的项目代码、资源与聊天记录**全部留在工作区所在宿主机**（不在云端磁盘上），**严禁把项目代码或聊天复制/同步到云端**。',
    `- 当前激活项目：${loc.activeProjectName || ''} | 主目录虚拟路径：\`/workspace\` | 关联目录：${extras} | 聊天：\`/chats\``,
    ...(mcpLine ? [mcpLine] : []),
    '- **新建项目 / 团队目录自动发现**：当工作区总目录（`projectRoots`）下新建项目文件夹或新建团队工作区时，随时调用 `local_workspace_info` 即可实时获取全部最新授权目录（`discoveredProjects` 与 `/extra/<项目名>`），直接用 `local_list_dir` / `local_read_file` 访问，无需重启或手动登记/搬运文件。',
    '- **挂载资源目录全局共享**：已配置的所有挂载资源 / 关联目录（`local_workspace_info` 中 `sharedResources` 与上述 `/extra/<alias>`）**对所有项目全局共享可读**（含任何新建项目与团队/对话）；切到任意项目时，无需重复挂载或复制，直接用 `/extra/<alias>/...` 调用 `local_list_dir` / `local_read_file` / `local_view_image` 读取即可。',
    '- 请始终通过 MCP 服务器 `takt-local-tools` 使用**中性虚拟路径**（切勿探测主机名、用户名、宿主根路径、时区、公网 IP、任务栏/时钟或桌面）：',
    '  - 代码：`local_workspace_info` / `local_list_dir` / `local_search_files` / `local_read_file` / `local_edit_file` / `local_write_file`',
    '  - 聊天：`local_chats_list` / `local_chats_read` / `local_chats_search`（归档于 `/chats`，增量可查历史）',
    '  - 引擎：`local_tools_list` / `godot_*`（含 `godot_capture_frames` 仅采集游戏 GPU 渲染帧；**同步硬上限 50s**） / `blender_*` / 自定义白名单 CLI',
    '  - 后台长任务：`local_job_start` / `local_job_status` / `local_job_stop`（立即返回 job_id；`wait_sec≤25`；可用 `exclusive_tag:"godot"` 防重复启动）。**凡预计超过 30 秒的耗时开发任务（含 Godot 烘焙 / GPU 性能测试 / 多帧采集 / 批量删文件 / 构建 / 测试 / 清理），一律走 `local_job_start(kind=\'dev\'|\'godot_cli\'|\'godot_capture\')` + `local_job_status(wait_sec=20)`**；同步工具（`local_dev_run` / `godot_run_cli` / `godot_check_project` / `local_custom_tool_run` / `godot_capture_frames`）硬上限 50s，超时会优雅返回并提示改用后台任务——**禁止**死等撞上 Claude Code 客户端 60s `The operation timed out.`，也**禁止**盲轮询 `local_read_file` / `local_view_image`。',
    '  - 派单不要把长任务写进 `local_custom_tool_run` 的 args 或 `--task`，否则参数 JSON 会被截断并出现红字 InputValidationError。先用 `local_write_file` 把正文写到 `/workspace/.../work/tasks/` 下的 md，调用时 args 只留 `--cli`、`--project-dir`、`--agent`、`--session`、`--title` 等短参数，并把该虚拟路径放进 `task_file`。',
    '  - 工程开发：`local_dev_run`（白名单 python/git/node/ffmpeg/dotnet；同步≤50s；更长任务改 `local_job_start(kind=dev)`；git 仅本地只读/暂存，严禁 push/fetch/pull/clone/remote/config/credential）',
    '- **CloudCLI 网页内联预览**：当用户想直接在聊天里看到图片/音频/视频/HTML/Markdown/PDF 时，只需把保存在授权目录的路径用反引号写出（例如 `` `/workspace/my-app/tests/frame.png` `` 或相对路径 `` `tests/.../frame.png` ``），端侧会自动渲染预览卡片；**严禁**开放未授权目录或 `.ssh`。',
    '- **AionUi 聊天内联媒体直发（桌面与手机均可见）**：在 AionUi 对话中展示图片/视频/音频/任意文件时，**直接输出标准 Markdown 虚拟路径**即可——图片用 `![说明](/workspace/相对路径/图.png)` 或 `![说明](/extra/<alias>/相对路径/图.png)`，视频/音频/附件用 `[文件名.mp4](/workspace/.../demo.mp4)`（或文末 `[[AION_FILES]]` 区块逐行写虚拟路径）。代理层会自动把虚拟路径改写为端侧路径并渲染为可播放/可复制/可下载的内联卡片（流式播放，媒体字节不落远端盘）。**严禁**因看不到宿主文件系统路径而探测盘符/根目录、自建临时 HTML 网页绕行，或把「发图/发视频」转包给本地 Cursor/Antigravity 代发。',
    '- 路径约定：`/workspace/...`、`/extra/<alias>/...`、`/chats/...`；若见到 `/home/.../work/...` 也会自动映射。所有路径统一使用虚拟路径前缀访问。',
    '<!-- TAKT-LOCAL-MCP-GUIDE-END -->',
    '',
  ].join('\n');
}
function enrichUiPathsWithMounts(prefs, extraDirEntries, projectRootEntries) {
  let mountMap = new Map();
  try {
    if (acpBridge && typeof acpBridge.buildMountsFromPrefs === 'function') {
      const built = acpBridge.buildMountsFromPrefs(prefs || {}, { includeAionUiWorkspaces: false });
      const entries = (built && built.entries) || [];
      for (const e of entries) {
        if (e && e.host && e.virtual) {
          const k = process.platform === 'win32' ? path.resolve(e.host).toLowerCase() : path.resolve(e.host);
          mountMap.set(k, e.virtual);
        }
      }
    }
  } catch { /* ignore */ }
  const lookup = (p) => {
    if (!p) return null;
    try {
      const k = process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
      return mountMap.get(k) || null;
    } catch { return null; }
  };
  const nextExtra = Array.isArray(extraDirEntries)
    ? extraDirEntries.map((e) => (e && e.path ? { ...e, virtualPath: lookup(e.path) || (`/extra/${(acpBridge && acpBridge.aliasFromPath ? acpBridge.aliasFromPath(e.path) : (e.alias || 'dir'))}`) } : e))
    : [];
  const nextRoots = Array.isArray(projectRootEntries)
    ? projectRootEntries.map((r) => {
      if (!r || !r.path) return r;
      const vp = lookup(r.path) || r.virtualPath || null;
      if (!vp || vp === r.virtualPath) return r;
      return {
        ...r,
        virtualPath: vp,
        children: Array.isArray(r.children)
          ? r.children.map((c) => ({ ...c, virtualPath: `${vp}/${c.name}` }))
          : [],
      };
    })
    : [];
  return { extraDirEntries: nextExtra, projectRootEntries: nextRoots };
}

function collectAuthorizedLocalDirsSummary() {
  const prefs = uiPrefs.load();
  const projects = uiPrefs.normalizeProjects(prefs.projects, prefs.workDir || LOCAL_WORK_DIR, prefs.extraDirs || []);
  const activeProj = projects.find((p) => p.id === prefs.activeProjectId) || projects[0] || null;
  const mainDir = (activeProj && activeProj.mainDir) || prefs.workDir || LOCAL_WORK_DIR;
  const rawShared = [];
  if (activeProj && Array.isArray(activeProj.subDirs)) rawShared.push(...activeProj.subDirs);
  if (Array.isArray(prefs.extraDirs)) rawShared.push(...prefs.extraDirs);
  for (const pr of projects) {
    if (pr && Array.isArray(pr.subDirs)) rawShared.push(...pr.subDirs);
  }
  const subDirs = uiPrefs.normalizeExtraDirs(rawShared);
  let aliasFromPathFn = null;
  if (acpBridge && typeof acpBridge.aliasFromPath === 'function') {
    aliasFromPathFn = acpBridge.aliasFromPath;
  } else {
    try {
      const privacy = require('../mcp-server/privacy-shield');
      if (privacy && typeof privacy.unicodeAliasFromPath === 'function') aliasFromPathFn = privacy.unicodeAliasFromPath;
      else if (privacy && typeof privacy.aliasFromPath === 'function') aliasFromPathFn = privacy.aliasFromPath;
    } catch { /* ignore */ }
  }
  if (!aliasFromPathFn) {
    aliasFromPathFn = (absPath) => {
      const base = path.basename(String(absPath || '').replace(/[\\/]+$/, '')) || 'dir';
      return String(base).replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'dir';
    };
  }
  const used = new Set();
  const subAliases = subDirs.map((d) => {
    const alias = aliasFromPathFn(d);
    let unique = alias;
    let n = 2;
    while (used.has(unique)) unique = `${alias}_${n++}`;
    used.add(unique);
    return unique;
  });
  return {
    activeProjectName: (activeProj && activeProj.name) || '默认项目',
    mainDir,
    subDirs,
    subAliases,
    virtualMain: '/workspace',
    virtualExtras: subAliases.map((a) => `/extra/${a}`),
    virtualChats: '/chats',
    allProjects: projects.map((p) => ({
      name: p.name,
      mainDir: p.mainDir,
      subDirs: p.subDirs || [],
    })),
  };
}

async function removeLocalMcpGuideOnVpsAsync() {
  try {
    const bridge = require('../integrations/cloudcli/cloudcli-bridge');
    const wst = vpsWizard.loadState() || {};
    if (!wst || !bridge.wantsVpsConnection(wst.connection, wst.route)) return;
    const py = `
import os, re
p = os.path.expanduser("~/.claude/CLAUDE.md")
if os.path.exists(p):
    txt = open(p, "r", encoding="utf-8", errors="ignore").read()
    pat = re.compile(r"\\n?<!-- TAKT-LOCAL-MCP-GUIDE-START -->[\\s\\S]*?<!-- TAKT-LOCAL-MCP-GUIDE-END -->\\n?", re.MULTILINE)
    nt = pat.sub("\\n", txt).strip()
    if nt != txt.strip():
        with open(p, "w", encoding="utf-8") as f:
            f.write((nt + "\\n") if nt else "")
`.trim();
    const b64 = Buffer.from(py, 'utf8').toString('base64');
    await vpsWizard.runRemoteScript(
      `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
      { timeoutMs: 8000 }
    );
  } catch { /* best effort */ }
}

async function ensureLocalMcpServerUp(mcpPort = Number(cfg.MCP_PORT || 18765)) {
  const port = Number(mcpPort || 18765);
  const probeLocalMcp = async () => {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 1200);
      const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: ac.signal });
      clearTimeout(t);
      if (!r.ok) return null;
      const j = await r.json().catch(() => null);
      return j && j.ok ? j : null;
    } catch { return null; }
  };
  let mcpHealth = await probeLocalMcp();
  if (!mcpHealth) {
    const mcpScript = path.join(__dirname, '..', 'mcp-server', 'server.js');
    const child = spawn(process.execPath, [mcpScript, '--http'], {
      cwd: path.join(__dirname, '..'),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 400));
      mcpHealth = await probeLocalMcp();
      if (mcpHealth) break;
    }
  }
  return mcpHealth;
}

async function activateSchemeAOnVpsAsync() {
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  const mcpPort = Number(cfg.MCP_PORT || 18765);
  const mcpHealth = await ensureLocalMcpServerUp(mcpPort);
  if (!mcpHealth) {
    return { ok: false, statusCode: 503, error: `本机 MCP 服务 (127.0.0.1:${mcpPort}) 未能启动，请检查日志。` };
  }

  const wst = vpsWizard.loadState() || {};
  if (!wst || !bridge.wantsVpsConnection(wst.connection, wst.route)) {
    return { ok: false, statusCode: 400, error: '尚未配置完成的 VPS SSH 连接，请先完成向导连接。' };
  }

  await bridge.stopMcpReverseTunnelAsync(mcpPort);
  await vpsWizard.runRemoteScript(
    `ss -tlnp "sport = :${mcpPort}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u | xargs -r kill 2>/dev/null || true`,
    { timeoutMs: 8000 }
  ).catch(() => {});

  const tun = await bridge.ensureMcpReverseTunnel({
    connection: wst.connection,
    route: wst.route,
    mcpPort,
    forceRestart: true,
    enableReconnect: true,
  });
  if (!tun.ok) {
    return { ok: false, statusCode: 502, error: 'SSH 反向隧道建立失败：' + (tun.error || '未知错误') };
  }
  // Arm exit/close → 1.5s debounce reconnect (backoff ≤15s) for ssh -R 18765 flash-disconnects.
  // Cancelled automatically when switching scheme / stopMcpReverseTunnel / stopManagedProcesses.
  if (typeof bridge.armSchemeAMcpTunnelReconnect === 'function') {
    bridge.armSchemeAMcpTunnelReconnect({
      connection: wst.connection,
      route: wst.route,
      mcpPort,
    });
  }

  const mcpToken = cfg.getMcpToken();
  const managedMcps = buildManagedLocalMcpsPayload(mcpPort, mcpToken);
  const localSummary = collectAuthorizedLocalDirsSummary();
  const guideBlock = buildLocalMcpGuideMarkdown(localSummary);
  const pyScript = `
import json, os, re, time, urllib.request
home = os.path.expanduser("~")
cfg_path = os.path.join(home, ".claude.json")
try:
    data = json.load(open(cfg_path, "r", encoding="utf-8")) if os.path.exists(cfg_path) else {}
except Exception:
    data = {}
if not isinstance(data, dict):
    data = {}
if not isinstance(data.get("mcpServers"), dict):
    data["mcpServers"] = {}
data["mcpServers"]["takt-local-tools"] = {
    "type": "http",
    "url": "http://127.0.0.1:${mcpPort}/mcp",
    "headers": {
        "Authorization": "Bearer ${mcpToken}"
    }
}
managed_mcps = ${JSON.stringify(managedMcps)}
for k in list(data["mcpServers"].keys()):
    if k == "takt-local-tools":
        continue
    v = data["mcpServers"].get(k)
    hdrs = v.get("headers") if isinstance(v, dict) else None
    if isinstance(hdrs, dict) and hdrs.get("X-ClaudeBridge-Proxy") == "1" and k not in managed_mcps:
        del data["mcpServers"][k]
for k, v in managed_mcps.items():
    data["mcpServers"][k] = v
with open(cfg_path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)

guide = ${JSON.stringify(guideBlock)}
claude_dir = os.path.join(home, ".claude")
os.makedirs(claude_dir, exist_ok=True)
md_path = os.path.join(claude_dir, "CLAUDE.md")
old_md = open(md_path, "r", encoding="utf-8", errors="ignore").read() if os.path.exists(md_path) else ""
ms = "<!-- TAKT-LOCAL-MCP-GUIDE-START -->"
me = "<!-- TAKT-LOCAL-MCP-GUIDE-END -->"
pat = re.compile(re.escape(ms) + r"[\\s\\S]*?" + re.escape(me) + r"\\n?", re.MULTILINE)
if pat.search(old_md):
    new_md = pat.sub(guide, old_md, count=1)
else:
    sep = "\\n\\n" if old_md.strip() else ""
    new_md = old_md.rstrip() + sep + guide if old_md.strip() else guide
with open(md_path, "w", encoding="utf-8") as f:
    f.write(new_md)

health_ok = False
health_tools = 0
health_err = ""
health_attempts = 0
deadline = time.monotonic() + 10.0
url = "http://127.0.0.1:${mcpPort}/health"
while True:
    health_attempts += 1
    try:
        with urllib.request.urlopen(url, timeout=2) as resp:
            hj = json.loads(resp.read().decode("utf-8", "ignore"))
            if hj.get("ok"):
                health_ok = True
                health_tools = int(hj.get("tools") or 0)
                health_err = ""
                break
            health_err = "health not ok"
    except Exception as e:
        health_err = str(e)
    if time.monotonic() >= deadline:
        break
    time.sleep(0.5)
print("TAKT_MCP_SYNC_JSON:" + json.dumps({"ok": True, "cfgPath": cfg_path, "mdPath": md_path, "healthOk": health_ok, "tools": health_tools, "healthErr": health_err, "healthAttempts": health_attempts}))
`.trim();
  const b64 = Buffer.from(pyScript, 'utf8').toString('base64');
  const rem = await vpsWizard.runRemoteScript(
    `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
    { timeoutMs: 25000 }
  );
  const m = String((rem && rem.output) || '').match(/TAKT_MCP_SYNC_JSON:(\{.*\})/);
  let parsed = null;
  if (m) {
    try { parsed = JSON.parse(m[1]); } catch { parsed = null; }
  }
  if (!parsed || !parsed.ok) {
    return {
      ok: false,
      statusCode: 500,
      error: '写入 VPS ~/.claude.json 失败：' + String((rem && rem.output) || (rem && rem.error) || '').slice(-300),
      mcpTunnel: bridge.mcpTunnelStatus(),
    };
  }
  const syncedAt = new Date().toISOString();
  const syncedIds = Object.keys(managedMcps);
  try {
    uiPrefs.save({
      localTools: {
        syncedLocalMcpIds: syncedIds,
        localMcpsSyncedAt: syncedAt,
      },
    });
  } catch { /* best effort */ }
  // Background incremental archive of VPS chat transcripts (throttled)
  try { scheduleChatsSyncBackground('scheme-A'); } catch { /* ignore */ }
  return {
    ok: true,
    statusCode: 200,
    mcpPort,
    mcpServer: mcpHealth,
    mcpTunnel: bridge.mcpTunnelStatus(),
    remoteHealthOk: !!parsed.healthOk,
    remoteTools: parsed.tools || 0,
    remoteHealthErr: parsed.healthErr || null,
    remoteHealthAttempts: parsed.healthAttempts || 0,
    note: parsed.healthOk
      ? `方案 A 已启用！已打通 MCP 反向隧道（:${mcpPort}，${parsed.tools || 0} 个工具）并写入本机代码直读写指引到 CLAUDE.md；代码 100% 留在本机！`
      : `已注册 ~/.claude.json，但 VPS 侧回环探测未通过（${parsed.healthErr || '隧道未就绪'}，attempts=${parsed.healthAttempts || 0}），请重试。`,
  };
}

/**
 * Auto-restore Scheme A (saved preference) on boot / workbench ensure.
 * Never throws; single-flight so concurrent callers share one activation.
 */
let schemeAAutoInFlight = null;
async function ensureSavedSchemeAAutoAsync(reason = 'auto') {
  if ((process.env.CLAUDEBRIDGE_DISABLE_AUTO_BRIDGE || process.env.TAKT_DISABLE_AUTO_BRIDGE) === '1') return { ok: true, skipped: 'env' };
  try {
    const bridge = require('../integrations/cloudcli/cloudcli-bridge');
    const prefs = uiPrefs.load();
    const lt = uiPrefs.normalizeLocalTools(prefs && prefs.localTools);
    if (!lt || lt.activeScheme !== 'A') return { ok: true, skipped: 'scheme' };
    const wst = vpsWizard.loadState() || {};
    if (!isVpsReadyForOps(wst, bridge)) {
      return { ok: true, skipped: 'no-vps' };
    }
    // Before checking MCP tunnel / activating A: clear residual Scheme B (boot-task revival).
    try {
      const toolsDesc = uiPrefs.describeLocalTools(prefs.localTools);
      const sshCfg = (toolsDesc && toolsDesc.sshBridge) || uiPrefs.normalizeSshBridge({});
      const manB = bridge.sshBridgeStatus();
      const extB = await detectExternalSshReverseTunnelAsync(sshCfg.remotePort, sshCfg.localSshPort);
      if ((manB && manB.active) || (extB && extB.active)) {
        try { await stopAllSchemeBTunnelsAsync(sshCfg, { stopExternal: true }); } catch { /* ignore */ }
      }
    } catch { /* ignore cleanup errors */ }
    const st = bridge.mcpTunnelStatus();
    if (st && st.active === true) return { ok: true, already: true };
    if (!schemeAAutoInFlight) {
      schemeAAutoInFlight = activateSchemeAOnVpsAsync().finally(() => { schemeAAutoInFlight = null; });
    }
    const r = await schemeAAutoInFlight;
    if (!r || !r.ok) {
      console.warn('[bridge-auto]', reason, (r && r.error) || 'activate failed');
      return { ok: false, error: (r && r.error) || 'activate failed', reason };
    }
    return { ok: true, activated: true, reason, mcpTunnel: r.mcpTunnel || null, remoteHealthOk: !!r.remoteHealthOk };
  } catch (err) {
    console.warn('[bridge-auto]', reason, err && err.message || err);
    return { ok: false, error: err && err.message ? err.message : String(err), reason };
  }
}

/** Refresh only the TAKT guide block in VPS ~/.claude/CLAUDE.md; never touches the live MCP tunnel. */
let mcpGuideSyncInFlight = null;
let mcpGuideSyncLastHash = '';
let mcpGuideSyncLastAt = 0;
async function syncLocalMcpGuideOnlyOnVpsAsync(opts = {}) {
  const force = !!(opts && opts.force);
  if ((process.env.CLAUDEBRIDGE_DISABLE_AUTO_BRIDGE || process.env.TAKT_DISABLE_AUTO_BRIDGE) === '1') return { ok: true, skipped: 'env' };
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  const prefs = uiPrefs.load();
  const lt = uiPrefs.normalizeLocalTools(prefs && prefs.localTools);
  if (!lt || lt.activeScheme !== 'A') return { ok: true, skipped: 'scheme' };
  const wst = vpsWizard.loadState() || {};
  if (!isVpsReadyForOps(wst, bridge)) {
    return { ok: true, skipped: 'no-vps' };
  }
  const guideBlock = buildLocalMcpGuideMarkdown(collectAuthorizedLocalDirsSummary());
  const guideHash = crypto.createHash('sha1').update(guideBlock).digest('hex');
  const now = Date.now();
  // Skip identical content within 8s unless forced; coalesce concurrent writers into one SSH.
  if (!force && guideHash === mcpGuideSyncLastHash && (now - mcpGuideSyncLastAt) < 8000) {
    return { ok: true, skipped: 'debounce', mdSynced: false };
  }
  if (mcpGuideSyncInFlight) return mcpGuideSyncInFlight;
  mcpGuideSyncInFlight = (async () => {
    const py = `
import os, re
guide = ${JSON.stringify(guideBlock)}
claude_dir = os.path.join(os.path.expanduser("~"), ".claude")
os.makedirs(claude_dir, exist_ok=True)
md_path = os.path.join(claude_dir, "CLAUDE.md")
old_md = open(md_path, "r", encoding="utf-8", errors="ignore").read() if os.path.exists(md_path) else ""
ms = "<!-- TAKT-LOCAL-MCP-GUIDE-START -->"
me = "<!-- TAKT-LOCAL-MCP-GUIDE-END -->"
pat = re.compile(re.escape(ms) + r"[\\s\\S]*?" + re.escape(me) + r"\\n?", re.MULTILINE)
if pat.search(old_md):
    new_md = pat.sub(lambda _m: guide, old_md, count=1)
else:
    new_md = (old_md.rstrip() + "\\n\\n" + guide) if old_md.strip() else guide
if new_md != old_md:
    with open(md_path, "w", encoding="utf-8") as f:
        f.write(new_md)
print("TAKT_GUIDE_ONLY_SYNC_OK:" + md_path)
`.trim();
    const b64 = Buffer.from(py, 'utf8').toString('base64');
    const rem = await vpsWizard.runRemoteScript(
      `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
      { timeoutMs: 12000 }
    );
    const out = String((rem && rem.output) || '');
    if (!/TAKT_GUIDE_ONLY_SYNC_OK:/.test(out)) {
      return { ok: false, error: out.slice(-240) || 'remote write failed' };
    }
    mcpGuideSyncLastHash = guideHash;
    mcpGuideSyncLastAt = Date.now();
    return { ok: true, mdSynced: true };
  })().finally(() => { mcpGuideSyncInFlight = null; });
  return mcpGuideSyncInFlight;
}

/** Module-level SSH RDP tunnel & endpoint helpers (must NOT live inside createServer). */
let _rdpTunnel = { proc: null, pid: null, localPort: 13389, target: '', startedAt: 0 };
let _rdpTunnelStarting = null;

function stopRdpTunnel() {
  const proc = _rdpTunnel && _rdpTunnel.proc;
  _rdpTunnel = { proc: null, pid: null, localPort: 13389, target: '', startedAt: 0 };
  if (!proc || proc.killed) return false;
  try {
    proc.kill();
    return true;
  } catch {
    return false;
  }
}

process.once('exit', () => {
  try { stopRdpTunnel(); } catch { /* ignore */ }
});

function resolveVpsSshEndpoint() {
  const wst = vpsWizard.loadState() || {};
  const conn = wst.connection || {};
  const nodes = loadNodes();
  const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
    || nodes.find((n) => n && n.enabled)
    || nodes[0]
    || null;
  const host = String(conn.host || (primary && primary.hostName) || '').trim();
  const user = String(conn.user || (primary && primary.sshUser) || 'dev').trim() || 'dev';
  const port = Number(conn.port || (primary && primary.sshPort) || 22) || 22;
  const expandTildePath = (p) => {
    const s = String(p || '').trim().replace(/^["']|["']$/g, '');
    if (!s) return '';
    if (s === '~') return os.homedir();
    if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2));
    return s;
  };
  let identityFile = expandTildePath(conn.identityFile || (primary && primary.identityFile) || '');
  let aliasHasIdentity = false;
  if (!identityFile && host && host !== 'local') {
    try {
      const listRes = sshConfigParse.listHosts();
      const sshHosts = (listRes && Array.isArray(listRes.hosts)) ? listRes.hosts : [];
      const aliasWanted = String((primary && (primary.configAlias || primary.sshHost)) || conn.configAlias || '').trim();
      const byAlias = aliasWanted ? sshHosts.find((h) => h && h.alias === aliasWanted && h.identityFile) : null;
      if (byAlias) aliasHasIdentity = true;
      const byTuple = sshHosts.find((h) => h && h.usable !== false && h.identityFile
        && String(h.hostName || '').trim() === host
        && Number(h.port || 22) === port
        && (!h.user || String(h.user).trim() === user));
      const picked = byAlias || byTuple;
      if (picked && picked.identityFile) {
        const cand = expandTildePath(picked.identityFile);
        if (cand && fs.existsSync(cand)) identityFile = cand;
      }
    } catch { /* ignore read-only ssh config lookup error */ }
  }
  if (identityFile && !fs.existsSync(identityFile)) identityFile = '';
  const target = (primary && primary.sshHost && conn.authMethod !== 'password')
    ? String(primary.sshHost)
    : (host && host !== 'local' ? `${user}@${host}` : '');
  const sshArgs = [];
  if (target && !target.includes('@') && primary && primary.sshHost) {
    if (identityFile && !aliasHasIdentity) sshArgs.push('-i', identityFile, '-o', 'IdentitiesOnly=yes');
    sshArgs.push(target);
  } else if (host && host !== 'local') {
    if (port !== 22) sshArgs.push('-p', String(port));
    if (identityFile) sshArgs.push('-i', identityFile, '-o', 'IdentitiesOnly=yes');
    sshArgs.push(`${user}@${host}`);
  }
  const sshCmd = sshArgs.length
    ? ('ssh ' + sshArgs.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' '))
    : '';
  return { host, user, port, identityFile, aliasHasIdentity, target, sshArgs, sshCmd, primary, conn };
}

function buildRdpTunnelArgs(ep, localPort = 13389, remotePort = 3389) {
  if (!ep) return [];
  const prefix = [
    '-N',
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
  ];
  if (ep.target && !ep.target.includes('@') && ep.primary && ep.primary.sshHost) {
    if (ep.identityFile && !ep.aliasHasIdentity) {
      prefix.push('-i', ep.identityFile, '-o', 'IdentitiesOnly=yes');
    }
    prefix.push(ep.target);
    return prefix;
  }
  if (ep.host && ep.host !== 'local') {
    if (Number(ep.port) && Number(ep.port) !== 22) prefix.push('-p', String(ep.port));
    if (ep.identityFile) prefix.push('-i', ep.identityFile, '-o', 'IdentitiesOnly=yes');
    prefix.push(`${ep.user}@${ep.host}`);
    return prefix;
  }
  return [];
}

function probeTcpPort(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const h = String(host || '').trim();
    const p = Number(port) || 0;
    if (!h || p <= 0) return resolve(false);
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = net.createConnection({ host: h, port: p });
    sock.setTimeout(Math.max(150, timeoutMs));
    sock.once('connect', () => {
      try { sock.destroy(); } catch { /* ignore */ }
      done(true);
    });
    sock.once('timeout', () => {
      try { sock.destroy(); } catch { /* ignore */ }
      done(false);
    });
    sock.once('error', () => {
      try { sock.destroy(); } catch { /* ignore */ }
      done(false);
    });
  });
}

function findMatchingLocalRdpFile(host, user) {
  if (process.platform !== 'win32') return null;
  const targetHost = String(host || '').trim();
  const targetUser = String(user || '').trim().toLowerCase();
  if (!targetHost || targetHost === 'local') return null;
  const dirs = [
    { dir: path.join(os.homedir(), 'Desktop'), rank: 2 },
    { dir: path.join(os.homedir(), 'Documents'), rank: 1 },
  ];
  const hits = [];
  let scanned = 0;
  for (const d of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(d.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (scanned >= 50) break;
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.rdp')) continue;
      scanned += 1;
      const fullPath = path.join(d.dir, ent.name);
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat || stat.size > 64 * 1024) continue;
      let buf;
      try {
        buf = fs.readFileSync(fullPath);
      } catch {
        continue;
      }
      const isUtf16Le = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
      const text = buf.toString(isUtf16Le ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
      let rawAddr = '';
      let rdpUser = '';
      for (const line of text.split(/\r?\n/)) {
        const lower = line.toLowerCase();
        if (lower.startsWith('full address:s:')) {
          rawAddr = line.slice('full address:s:'.length).trim();
        } else if (lower.startsWith('username:s:')) {
          rdpUser = line.slice('username:s:'.length).trim();
        }
      }
      if (!rawAddr) continue;
      let rdpHost = rawAddr;
      let rdpPort = 3389;
      const m = rawAddr.match(/^\[?([^\]]+)\]?:(\d+)$/);
      if (m) {
        rdpHost = m[1].trim();
        rdpPort = Number(m[2]) || 3389;
      }
      if (rdpHost !== targetHost) continue;
      if (rdpUser && targetUser && rdpUser.toLowerCase() !== targetUser) continue;
      let score = d.rank * 10;
      if (/远程桌面|vps/i.test(ent.name)) score += 5;
      if (rdpUser) score += 2;
      hits.push({
        score,
        path: fullPath,
        fileName: ent.name,
        host: rdpHost,
        port: rdpPort,
        address: rawAddr,
        username: rdpUser,
      });
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => b.score - a.score);
  return hits[0];
}

function redactRdpProfile(prof) {
  if (!prof) return { found: false };
  return {
    found: true,
    fileName: prof.fileName,
    address: prof.address,
    username: prof.username || '',
  };
}

async function ensureRdpTunnel(ep, localPort = 13389) {
  if (_rdpTunnelStarting) return _rdpTunnelStarting;
  const run = (async () => {
    const targetLabel = ep.target || (ep.host ? `${ep.user}@${ep.host}` : '');
    if (await probeTcpPort('127.0.0.1', localPort, 400)) {
      return {
        ok: true,
        reused: true,
        localPort,
        pid: _rdpTunnel.pid || null,
        target: _rdpTunnel.target || targetLabel,
      };
    }
    const tunnelArgs = buildRdpTunnelArgs(ep, localPort, 3389);
    if (!tunnelArgs.length) {
      throw new Error('尚未配置有效的 VPS SSH 连接');
    }
    stopRdpTunnel();
    const child = spawn('ssh', tunnelArgs, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderrBuf = '';
    let exitInfo = null;
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrBuf.length < 1024) {
          stderrBuf += String(chunk || '').slice(0, 1024 - stderrBuf.length);
        }
      });
    }
    const onDone = (code, signal) => {
      exitInfo = { code, signal };
      if (_rdpTunnel && _rdpTunnel.proc === child) {
        _rdpTunnel = { proc: null, pid: null, localPort, target: '', startedAt: 0 };
      }
    };
    child.once('exit', onDone);
    child.once('error', (err) => {
      stderrBuf = stderrBuf || (err && err.message ? err.message : String(err));
      onDone(-1, null);
    });
    _rdpTunnel = {
      proc: child,
      pid: child.pid || null,
      localPort,
      target: targetLabel,
      startedAt: Date.now(),
    };
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (exitInfo) {
        throw new Error(stderrBuf.trim() || `SSH RDP 隧道提前退出 (code=${exitInfo.code})`);
      }
      if (await probeTcpPort('127.0.0.1', localPort, 300)) {
        return {
          ok: true,
          reused: false,
          localPort,
          pid: child.pid || null,
          target: targetLabel,
        };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    stopRdpTunnel();
    throw new Error(stderrBuf.trim() || `等待 RDP 隧道端口 127.0.0.1:${localPort} 超时`);
  })();
  _rdpTunnelStarting = run;
  try {
    return await run;
  } finally {
    if (_rdpTunnelStarting === run) _rdpTunnelStarting = null;
  }
}

const handlePluginsAndModules = createPluginsAndModulesHandler({
  PUBLIC_DIR,
  DSH_WEB_LOG,
  registry,
  buildAcpStatusSnapshot,
  readJsonBody,
  sendJson,
  runRemoteCloudcliScript,
  aionuiPluginManager,
  activateAionUiPluginHooks,
});

const handleAcpRoutes = createAcpRoutesHandler({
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
});

const handleLocalMediaRoutes = createLocalMediaRoutesHandler({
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
});

const handleVpsChatsRoutes = createVpsChatsRoutesHandler({
  loadNodes,
  saveNodes,
  ensureNodeChatsFields,
  healthClaudeChatsOnNode,
  claudeChatsMount,
  countLocalChatSessionsSafe,
  getLastSyncAt: () => _chatsSyncLastAt,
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
  setVpsDiskCache: (val) => { _vpsDiskCache = val; },
});

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);

    // --- Local-only guard: blocks DNS-rebinding (bad Host) and cross-site requests (bad Origin) ---
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden host');
      return;
    }
    const isAionUiBridgeOriginMethod = req.method === 'OPTIONS' || req.method === 'POST' || (req.method === 'GET' && u.pathname.startsWith('/__takt/plugins/'));
    const isAionUiBridgePath = u.pathname.startsWith('/__takt/team-roles/') || u.pathname.startsWith('/__takt/plugins/') || u.pathname === '/__takt/ai-limits' || u.pathname === '/__takt/fetch-image';
    let isAionUiTokenBridgeReq = false;
    if (req.headers.origin && isAionUiBridgeOriginMethod && isAionUiBridgePath) {
      try {
        const mediaAuthEarly = require('./media-auth');
        const isLoopback = mediaAuthEarly.isLoopbackIp(mediaAuthEarly.peerAddress(req));
        const hasTok = mediaAuthEarly.verifyAionUiMediaToken(u.searchParams.get('tok'))
          || mediaAuthEarly.verifyAionUiMediaToken(req.headers['x-takt-media-bridge-token']);
        const acReqHdrs = String(req.headers['access-control-request-headers'] || '').toLowerCase();
        const isTokenPreflight = req.method === 'OPTIONS' && acReqHdrs.includes('x-takt-media-bridge-token');
        isAionUiTokenBridgeReq = isLoopback && (hasTok || isTokenPreflight);
      } catch {
        isAionUiTokenBridgeReq = false;
      }
    }
    if (
      req.headers.origin
      && req.method !== 'GET'
      && req.method !== 'HEAD'
      && !isSameLocalOrigin(req.headers.origin)
      && !isAionUiTokenBridgeReq
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden origin');
      return;
    }

    // --- Module center + ACP stealth bridge (after Host/Origin guards) ---
    if (await handlePluginsAndModules(req, res, u)) return;
    if (await handleAcpRoutes(req, res, u)) return;

    if (u.pathname === '/api/friday' || u.pathname.startsWith('/api/friday/')) {
      if (!isFridayEnabled()) {
        sendJson(res, 404, { ok: false, error: 'friday_disabled' });
        return;
      }
      const fridayBridge = require('../integrations/friday/friday-bridge');
      await fridayBridge.handleHttp(req, res, {
        port: PORT,
        uiPrefs,
        getNodeById,
        vpsWizard,
        sshExec,
      });
      return;
    }

    // AIDeck collab: loopback + Bearer only (Origin 可空；仍强制 verifyCollabAuth)。
    if (
      (req.method === 'GET' && u.pathname === '/api/collab/status')
      || (req.method === 'POST' && u.pathname === '/api/collab/claude-exec')
      || (req.method === 'POST' && u.pathname === '/api/collab/sync-claude-md')
    ) {
      const auth = collabClaudeBridge.verifyCollabAuth(req, cfg.getMcpToken());
      if (!auth.ok) {
        sendJson(res, auth.statusCode, { ok: false, error: auth.error });
        return;
      }
      try {
        if (req.method === 'GET' && u.pathname === '/api/collab/status') {
          const st = await collabClaudeBridge.getCollabStatus({
            vpsWizard,
            sshCreds,
            bridge: require('../integrations/cloudcli/cloudcli-bridge'),
            cfg,
            uiPrefs,
          });
          sendJson(res, 200, st);
          return;
        }
        const body = await readJsonBody(req);
        if (u.pathname === '/api/collab/sync-claude-md') {
          const out = await collabClaudeBridge.syncCollabClaudeMd(body || {}, {
            vpsWizard,
            sshCreds,
            sshExec,
            cfg,
            uiPrefs,
          });
          sendJson(res, out.statusCode || 200, out);
          return;
        }
        const out = await collabClaudeBridge.executeCollabClaude(body || {}, {
          vpsWizard,
          sshCreds,
          sshExec,
          cfg,
          uiPrefs,
          bridge: require('../integrations/cloudcli/cloudcli-bridge'),
        });
        sendJson(res, out.statusCode || 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    // Local media player page (loopback peer only; Host already validated above).
    if (req.method === 'GET' && u.pathname === '/media-player') {
      const mediaAuth = require('./media-auth');
      const localMedia = require('./local-media-serve');
      if (!mediaAuth.isLoopbackIp(mediaAuth.peerAddress(req))) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('<!DOCTYPE html><html><body><p>Forbidden</p></body></html>');
        return;
      }
      const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      const dest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
      const mode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
      const isTopLevelDocument = dest === 'document' && (mode === 'navigate' || mode === '');
      if (site === 'cross-site' && !isTopLevelDocument) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end('<!DOCTYPE html><html><body><p>Forbidden</p></body></html>');
        return;
      }
      const mediaPath = u.searchParams.get('path');
      if (mediaPath != null && String(mediaPath).trim() !== '') {
        const resolved = localMedia.resolveLocalMediaPath(mediaPath);
        if (!resolved || resolved.ok !== true) {
          const status = (resolved && resolved.status) || 404;
          const safeStatus = status === 403 ? 403 : (status === 400 ? 400 : 404);
          const msg = safeStatus === 403
            ? '无权访问该路径'
            : (safeStatus === 400 ? '路径无效' : '文件不存在');
          res.writeHead(safeStatus, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(`<!DOCTYPE html><html><body><p>${msg}</p></body></html>`);
          return;
        }
      }
      try {
        const htmlPath = path.join(PUBLIC_DIR, 'media-player.html');
        const html = await fsp.readFile(htmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('media-player unavailable');
      }
      return;
    }

    // VPS media/quota bridge landfall (:3080).
    if (await handleLocalMediaRoutes(req, res, u)) return;

    // Serve vendor static files
    if (req.method === 'GET' && u.pathname.startsWith('/vendor/')) {
      const fileName = path.basename(u.pathname);
      const filePath = path.join(VENDOR_DIR, fileName);
      if (fs.existsSync(filePath)) {
        const ext = path.extname(fileName).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    // Root: CloudCLI online → 302; offline → minimal Chinese diagnostic page (no DockTerm UI).
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      try {
        const bridge = require('../integrations/cloudcli/cloudcli-bridge');
        let conn = {};
        let route = null;
        try {
          const st = vpsWizard.loadState() || {};
          conn = st.connection || {};
          route = st.route || null;
        } catch { /* ignore */ }
        const st = await bridge.status({ connection: conn, route });
        if (st && st.up && st.url) {
          res.writeHead(302, {
            Location: String(st.url),
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
      } catch { /* fall through to diagnostic page */ }
      const htmlPath = path.join(PUBLIC_DIR, 'index.html');
      const html = await fsp.readFile(htmlPath, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(html);
      return;
    }

    // API: Get Multi-Node Projects & Conversations Tree + Active Tabs (Served from Local SQLite in <1ms)
    if (req.method === 'GET' && u.pathname === '/api/tree') {
      const forceSync = u.searchParams.get('sync') === '1';
      if (forceSync || lastSqliteSyncAt === 0) {
        await syncAllNodesToSqlite();
      } else if (Date.now() - lastSqliteSyncAt > 6000) {
        syncAllNodesToSqlite().catch(() => {});
      }
      const tree = readTreeFromSqlite();
      const openTabs = Array.from(activePtyTabs.values()).map((t) => ({
        tabId: t.tabId,
        sessionId: t.sessionId,
        title: t.title,
        cwd: t.cwd,
        nodeId: t.nodeId,
        nodeName: t.nodeName,
        nodeBadge: t.nodeBadge,
        sshHost: t.sshHost,
        localWorkDir: t.localWorkDir,
        localWorkAlias: t.localWorkAlias,
        mode: t.mode,
        createdAt: t.createdAt,
      }));
      sendJson(res, 200, { ...tree, ...readTagsFromSqlite(), openTabs });
      return;
    }

    // API: Tags CRUD (local SQLite)
    if (u.pathname === '/api/tags' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const name = String(body.name || '').trim().slice(0, 24);
      if (!name) { sendJson(res, 400, { ok: false, error: '标签名不能为空' }); return; }
      const id = `tag_${crypto.randomUUID().slice(0, 8)}`;
      const maxSort = workbenchDb.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM tags').get().m;
      workbenchDb.prepare('INSERT INTO tags (id, name, color, sort, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, name, String(body.color || 'blue'), maxSort + 1, Date.now());
      sendJson(res, 200, { ok: true, id, ...readTagsFromSqlite() });
      return;
    }
    if (u.pathname === '/api/tags' && req.method === 'PATCH') {
      const body = await readJsonBody(req);
      const id = String(body.id || '');
      if (body.name !== undefined) {
        const name = String(body.name).trim().slice(0, 24);
        if (name) workbenchDb.prepare('UPDATE tags SET name = ? WHERE id = ?').run(name, id);
      }
      if (body.color) workbenchDb.prepare('UPDATE tags SET color = ? WHERE id = ?').run(String(body.color), id);
      sendJson(res, 200, { ok: true, ...readTagsFromSqlite() });
      return;
    }
    if (u.pathname === '/api/tags' && req.method === 'DELETE') {
      const id = String(u.searchParams.get('id') || '');
      workbenchDb.prepare('DELETE FROM tags WHERE id = ?').run(id);
      workbenchDb.prepare('DELETE FROM project_tags WHERE tag_id = ?').run(id);
      sendJson(res, 200, { ok: true, ...readTagsFromSqlite() });
      return;
    }
    if (u.pathname === '/api/project-tag' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const key = String(body.projectKey || '');
      const tagId = body.tagId ? String(body.tagId) : '';
      if (!key) { sendJson(res, 400, { ok: false, error: 'Missing projectKey' }); return; }
      if (tagId) {
        workbenchDb.prepare('INSERT INTO project_tags (project_key, tag_id) VALUES (?, ?) ON CONFLICT(project_key) DO UPDATE SET tag_id = excluded.tag_id').run(key, tagId);
        // Tagged projects should always stay visible in the sidebar
        workbenchDb.prepare('UPDATE projects SET pinned_visible = 1 WHERE key = ?').run(key);
      } else {
        workbenchDb.prepare('DELETE FROM project_tags WHERE project_key = ?').run(key);
      }
      sendJson(res, 200, { ok: true, ...readTagsFromSqlite() });
      return;
    }

    // API: List Configured Linux Nodes + Discovered ~/.ssh/config Hosts
    if (req.method === 'GET' && u.pathname === '/api/nodes') {
      maybeHealWizardNodeBind();
      const nodes = loadNodes();
      const sshCandidates = discoverSshConfigHosts();
      sendJson(res, 200, { ok: true, nodes, sshCandidates });
      return;
    }

    // Claude chats: mount, incremental sync & cold archive.
    if (await handleVpsChatsRoutes(req, res, u)) return;

    // API: Create or Update a Linux Node (binds SSH Host <-> local workN + Syncthing + MCP Reverse Tunnel)
    if (req.method === 'POST' && u.pathname === '/api/nodes') {
      const body = await readJsonBody(req);
      const nodes = loadNodes();
      const id = String(body.id || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || `linux-${Date.now().toString(36)}`;
      const name = String(body.name || '').trim() || id;
      const badge = String(body.badge || '').trim().slice(0, 8) || `LX-${nodes.length + 1}`;
      const sshHost = String(body.sshHost || '').trim();
      const remoteWorkDir = (String(body.remoteWorkDir || '/root/work').trim().replace(/\/+$/, '')) || '/root/work';
      const aliasRaw = String(body.localWorkAlias || `work${nodes.length + 1}`).trim().replace(/[^a-zA-Z0-9_-]/g, '') || `work${nodes.length + 1}`;
      let localWorkDir = path.join(BASE_TAKT_DIR, aliasRaw);
      const absWork = String(body.localWorkDir || '').trim();
      if (absWork && platform.pathLooksLocal(absWork)) {
        localWorkDir = path.resolve(absWork);
        try { fs.mkdirSync(localWorkDir, { recursive: true }); } catch (_e) { /* ignore */ }
      }
      const syncthingFolderId = String(body.syncthingFolderId || `takt-${aliasRaw}`).trim();
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : Boolean(sshHost);
      const workAlias = absWork && platform.pathLooksLocal(absWork)
        ? (path.basename(localWorkDir).replace(/[^a-zA-Z0-9_-]/g, '') || aliasRaw)
        : aliasRaw;

      let target = nodes.find((n) => n.id === id);
      if (target) {
        target.name = name;
        target.badge = badge;
        target.sshHost = sshHost;
        target.remoteWorkDir = remoteWorkDir;
        target.localWorkAlias = workAlias;
        target.localWorkDir = localWorkDir;
        target.syncthingFolderId = syncthingFolderId;
        target.enabled = enabled;
      } else {
        target = {
          id,
          name,
          badge,
          sshHost,
          remoteWorkDir,
          localWorkDir,
          localWorkAlias: workAlias,
          syncthingFolderId,
          syncthingDeviceId: '',
          enabled,
        };
        nodes.push(target);
      }

      saveNodes(nodes);
      if (body.provision === true || body.provision === 1 || body.provision === '1') {
        sendJson(res, 400, {
          ok: false,
          error: '拒绝 provision 参数：远端安装/改配置必须通过 VPS 向导确认计划后执行（/api/wizard/execute），不能用布尔开关绕过。',
        });
        return;
      }
      syncAllNodesToSqlite().catch(() => {});
      sendJson(res, 200, { ok: true, node: target, nodes, logs: ['saved only; no remote mutation'], provision: { skipped: true } });
      return;
    }

    // API: Delete a non-primary Linux Node config (never deletes local workN files)
    if (req.method === 'DELETE' && u.pathname === '/api/nodes') {
      const id = String(u.searchParams.get('id') || '').trim();
      if (!id || id === cfg.PRIMARY_NODE_ID) {
        sendJson(res, 400, { ok: false, error: '主节点不可删除' });
        return;
      }
      const nodes = loadNodes().filter((n) => n.id !== id);
      saveNodes(nodes);
      sendJson(res, 200, { ok: true, nodes });
      return;
    }

    // API: Instabox Remote Desktop Plugin (noVNC Web + macOS Native Screen Sharing + AI/Human Control)
    if (u.pathname === '/api/remote-desktop' && (req.method === 'GET' || req.method === 'POST')) {
      const body = req.method === 'POST' ? await readJsonBody(req) : {};
      const r = await fetch(mcpHttpUrl('/remote-desktop'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: body.action || u.searchParams.get('action') || 'start',
          nodeId: body.nodeId || u.searchParams.get('nodeId') || 'linux-work4',
        }),
      });
      const data = await r.json();
      sendJson(res, r.status, data);
      return;
    }

    // API: Create a new project folder on the specified Linux node & its paired Mac local workN folder
    if (req.method === 'POST' && u.pathname === '/api/projects') {
      const body = await readJsonBody(req);
      const rawName = String(body.name || '').trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5. ]/g, '').trim();
      if (!rawName) {
        sendJson(res, 400, { ok: false, error: '项目名称不能为空' });
        return;
      }
      const node = getNodeById(body.nodeId);
      const remoteRoot = (node.remoteWorkDir || '/root/work').replace(/\/+$/, '') || '/root/work';
      const localDir = path.join(node.localWorkDir, rawName);
      const remoteDir = `${remoteRoot}/${rawName}`;
      await fsp.mkdir(localDir, { recursive: true });
      upsertProjectInSqlite(node, remoteDir, rawName, 1);
      if (node.enabled && node.sshHost) {
        await runCmd('ssh', ['-o', 'ConnectTimeout=4', '-o', 'ClearAllForwardings=yes', node.sshHost, `mkdir -p ${shSingleQuote(remoteDir)}`], 5000);
      }
      sendJson(res, 200, {
        ok: true,
        key: `${node.id}::${remoteDir}`,
        nodeId: node.id,
        nodeBadge: node.badge,
        sshHost: node.sshHost,
        localWorkAlias: node.localWorkAlias,
        localPath: localDir,
        path: remoteDir,
        name: rawName,
      });
      return;
    }

    // API: Immediately register a newly launched session in Local SQLite (for Native SwiftTerm & Web PTY)
    if (req.method === 'POST' && u.pathname === '/api/sessions/register') {
      const body = await readJsonBody(req);
      const sid = String(body.id || '').trim();
      if (!sid) {
        sendJson(res, 400, { ok: false, error: 'Missing session id' });
        return;
      }
      registerSessionInSqlite({
        id: sid,
        nodeId: body.nodeId || '',
        cwd: body.cwd || '/root/work',
        title: body.title || `会话 ${sid.slice(0, 8)}`,
      });
      sendJson(res, 200, { ok: true, id: sid });
      return;
    }

    // API: Rename a session (persists in Local SQLite + appends custom-title to remote .jsonl if present)
    if (req.method === 'POST' && u.pathname === '/api/sessions/rename') {
      const body = await readJsonBody(req);
      const sid = String(body.id || '').trim();
      const title = String(body.title || '').trim().slice(0, 120);
      const node = getNodeById(body.nodeId);
      if (!sid || !/^[a-zA-Z0-9_-]+$/.test(sid) || !title) {
        sendJson(res, 400, { ok: false, error: '会话 ID 或新名称不能为空' });
        return;
      }
      saveCustomSessionTitle(sid, title);
      if (activePtyTabs.has(sid)) {
        activePtyTabs.get(sid).title = title;
      }
      if (node && node.enabled && node.sshHost) {
        const lineJson = JSON.stringify({ type: 'custom-title', customTitle: title });
        const b64Line = Buffer.from(lineJson + '\n', 'utf8').toString('base64');
        runCmd('ssh', [
          '-o', 'ConnectTimeout=3',
          '-o', 'ClearAllForwardings=yes',
          node.sshHost,
          `for f in ~/.claude/projects/*/${sid}.jsonl; do [ -f "$f" ] && echo '${b64Line}' | base64 -d >> "$f"; done`,
        ], 4000).catch(() => {});
      }
      sendJson(res, 200, { ok: true, id: sid, title });
      return;
    }

    // API: Delete a session (soft-deletes in Local SQLite immediately + deletes remote .jsonl)
    if (req.method === 'DELETE' && u.pathname === '/api/sessions') {
      const sid = String(u.searchParams.get('id') || '').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const node = getNodeById(nodeId);
      if (!sid || !/^[a-zA-Z0-9_-]+$/.test(sid)) {
        sendJson(res, 400, { ok: false, error: 'Invalid session id' });
        return;
      }
      stmtSoftDeleteSession.run(Date.now(), sid);
      saveCustomSessionTitle(sid, '');
      closePtyTab(sid, node.id);
      if (node && node.enabled && node.sshHost) {
        await runCmd('ssh', [
          '-o', 'ConnectTimeout=4',
          '-o', 'ClearAllForwardings=yes',
          node.sshHost,
          `find ~/.claude/projects -name ${shSingleQuote(sid + '.jsonl')} -delete`,
        ], 5000);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // API: Close a specific Terminal Tab and terminate its CLI PTY
    if (req.method === 'DELETE' && u.pathname === '/api/tabs') {
      const tabId = String(u.searchParams.get('tabId') || '').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const closed = closePtyTab(tabId, nodeId);
      sendJson(res, 200, { ok: true, closed });
      return;
    }

    // API: Live file-tree change stream (SSE). The UI reloads the tree silently on each "change" event,
    // so the right-hand file panel stays current without pressing refresh.
    if (req.method === 'GET' && u.pathname === '/api/files-events') {
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const node = inferNodeFromPathOrId(cwd, nodeId);
      const localRoot = mapRemoteCwdToLocal(cwd, node.id);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      const unsubscribe = subscribeFileChanges(localRoot, () => { try { res.write('event: change\ndata: 1\n\n'); } catch {} });
      res.write(unsubscribe ? 'event: ready\ndata: 1\n\n' : 'event: nowatch\ndata: 1\n\n');
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 20000);
      req.on('close', () => { clearInterval(ka); if (unsubscribe) unsubscribe(); });
      return;
    }

    // API: List files for a session's project directory (Mac Local Disk for that node's work/work2)
    if (req.method === 'GET' && u.pathname === '/api/files') {
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const node = inferNodeFromPathOrId(cwd, nodeId);
      const localRoot = mapRemoteCwdToLocal(cwd, node.id);
      const tree = await buildFileTree(localRoot, cwd, node);
      sendJson(res, 200, tree);
      return;
    }

    // API: Read text/code file content for Right Panel Preview (100% Mac Local Path + Strict Whitelist + Fast Size Guard)
    if (req.method === 'GET' && u.pathname === '/api/file-content') {
      const reqPath = String(u.searchParams.get('path') || '').trim();
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      if (!reqPath) {
        sendJson(res, 400, { ok: false, error: 'Missing path' });
        return;
      }
      const { localPath, remotePath, lineNum, node } = resolveAnyFilePathToLocalAndRemote(reqPath, cwd, nodeId);
      if (localPath && !isAuthorizedLocalPath(localPath)) {
        sendJson(res, 403, { ok: false, error: '路径不在允许预览的目录范围内' });
        return;
      }
      const displayPath = localPath || remotePath;
      const baseName = path.basename(displayPath);
      const lowerBase = baseName.toLowerCase();
      const ext = path.extname(lowerBase);

      const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico']);
      const WEB_EXTS = new Set(['.html', '.htm']);
      const CODE_EXTS = new Set([
        '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.bash', '.zsh',
        '.json', '.yaml', '.yml', '.toml', '.ini', '.conf', '.env', '.md', '.txt',
        '.css', '.scss', '.less', '.c', '.cpp', '.cc', '.h', '.hpp', '.swift', '.rs',
        '.go', '.java', '.kt', '.sql', '.xml', '.csv', '.vue', '.svelte', '.lua',
        '.rb', '.php', '.pl', '.r', '.m', '.mm', '.cmake', '.mk', '.dockerfile',
        '.gitignore', '.stignore', '.log',
      ]);
      const CODE_BASENAMES = new Set(['dockerfile', 'makefile', 'claude.md', 'readme', 'license', '.gitignore', '.stignore', '.env']);

      const isImage = IMAGE_EXTS.has(ext);
      const isWeb = WEB_EXTS.has(ext);
      const isCode = CODE_EXTS.has(ext) || CODE_BASENAMES.has(lowerBase);

      const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
      const MAX_WEB_BYTES = 2 * 1024 * 1024;
      const MAX_CODE_BYTES = 200 * 1024;

      let localStat = null;
      let readPath = localPath;
      let fromRemote = false;
      if (localPath && fs.existsSync(localPath)) {
        try { localStat = await fsp.stat(localPath); } catch {}
      }
      // Not on this Mac (outside the mirror / not synced yet): copy it from the node first
      if (!localStat && (isImage || isWeb || isCode)) {
        const copy = await ensureRemoteFileCopy(node, remotePath, isImage ? MAX_IMAGE_BYTES : isWeb ? MAX_WEB_BYTES : MAX_CODE_BYTES);
        if (copy.ok) {
          readPath = copy.localPath;
          fromRemote = true;
          try { localStat = await fsp.stat(readPath); } catch {}
        } else if (copy.isDir) {
          sendJson(res, 200, { ok: true, kind: 'directory', path: displayPath, localPath: '', remotePath, nodeId: node.id, name: baseName });
          return;
        } else if (copy.tooLarge) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath: '',
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: copy.size,
            reason: copy.error,
          });
          return;
        } else if (remotePath && !isLocalMacPath(remotePath)) {
          sendJson(res, 404, { ok: false, error: copy.error || `没有找到该文件: ${displayPath}` });
          return;
        }
      }

      if (localStat && localStat.isDirectory()) {
        sendJson(res, 200, { ok: true, kind: 'directory', path: displayPath, localPath, remotePath, nodeId: node.id, name: baseName });
        return;
      }

      if (!isImage && !isWeb && !isCode) {
        sendJson(res, 200, {
          ok: true,
          kind: 'unsupported',
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext: ext || '无后缀',
          size: localStat ? localStat.size : null,
          reason: `不支持预览 ${ext || '二进制/工程'} 类型文件（仅预览图片、网页与代码文件）`,
        });
        return;
      }

      if (!localStat) {
        sendJson(res, 404, { ok: false, error: `Mac 本地路径下未找到该文件: ${displayPath}` });
        return;
      }

      if (isImage) {
        if (localStat.size > MAX_IMAGE_BYTES) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath,
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: localStat.size,
            reason: '图片体积超过 12 MB 阈值，已跳过加载以避免界面卡顿',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          kind: 'image',
          fromRemote,
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext,
          size: localStat.size,
          rawUrl: `/api/raw-file?path=${encodeURIComponent(displayPath)}&cwd=${encodeURIComponent(cwd)}&nodeId=${encodeURIComponent(node.id)}&t=${Date.now()}`,
        });
        return;
      }

      if (isWeb) {
        if (localStat.size > MAX_WEB_BYTES) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath,
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: localStat.size,
            reason: '网页文件超过 2 MB 阈值，已跳过内嵌渲染',
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          kind: 'html',
          fromRemote,
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext,
          size: localStat.size,
          rawUrl: `/api/raw-file?path=${encodeURIComponent(displayPath)}&cwd=${encodeURIComponent(cwd)}&nodeId=${encodeURIComponent(node.id)}`,
        });
        return;
      }

      if (localStat.size > MAX_CODE_BYTES) {
        sendJson(res, 200, {
          ok: true,
          kind: 'unsupported',
          path: displayPath,
          localPath,
          remotePath,
          nodeId: node.id,
          name: baseName,
          ext,
          size: localStat.size,
          reason: '代码/文本文件超过 200 KB 大文件阈值，为保证秒开流畅不直接加载',
        });
        return;
      }

      const buf = await fsp.readFile(readPath);
      const sampleLen = Math.min(buf.length, 4096);
      for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) {
          sendJson(res, 200, {
            ok: true,
            kind: 'unsupported',
            path: displayPath,
            localPath,
            remotePath,
            nodeId: node.id,
            name: baseName,
            ext,
            size: localStat.size,
            reason: '检测到二进制字节内容，已跳过文本预览',
          });
          return;
        }
      }

      sendJson(res, 200, {
        ok: true,
        kind: ext === '.md' ? 'markdown' : 'code',
        fromRemote,
        path: displayPath,
        localPath,
        remotePath,
        nodeId: node.id,
        name: baseName,
        ext,
        size: localStat.size,
        lineNum,
        content: buf.toString('utf8'),
        rawUrl: `/api/raw-file?path=${encodeURIComponent(displayPath)}&cwd=${encodeURIComponent(cwd)}&nodeId=${encodeURIComponent(node.id)}`,
      });
      return;
    }

    // API: Stream raw file directly from Mac local disk
    if (req.method === 'GET' && u.pathname === '/api/raw-file') {
      const reqPath = String(u.searchParams.get('path') || '').trim();
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const found = await resolveReadableLocalFile(reqPath, cwd, nodeId, REMOTE_PREVIEW_MAX_BYTES);
      if (found.readPath && !isAuthorizedLocalPath(found.readPath)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const ext = path.extname(found.localPath || found.remotePath || '').toLowerCase();
      const contentType = MIME_MAP[ext] || 'application/octet-stream';

      if (found.readPath && !found.isDir) {
        // Pages from a node run in an opaque origin: their scripts can't drive this workbench's API
        const active = ['.html', '.htm', '.xhtml', '.svg'].includes(ext);
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          ...(active ? { 'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals' } : {}),
        });
        const rs = fs.createReadStream(found.readPath);
        rs.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Local file not found');
          } else {
            res.destroy();
          }
        });
        res.on('close', () => rs.destroy());
        rs.pipe(res);
        return;
      }

      res.writeHead(404);
      res.end('Local file not found');
      return;
    }

    // API: image pasted into a Claude conversation (cached on the Mac after the first view)
    if (req.method === 'GET' && u.pathname === '/api/chat-image') {
      const r = await ensureChatImageCopy({
        nodeId: u.searchParams.get('nodeId') || '',
        path: u.searchParams.get('path') || '',
        off: u.searchParams.get('off'),
        idx: u.searchParams.get('idx'),
        u: u.searchParams.get('u') || '',
      });
      if (!r.ok) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(r.error || 'not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME_MAP[path.extname(r.localPath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'private, max-age=604800, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      const rs = fs.createReadStream(r.localPath);
      rs.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('not found');
        } else {
          res.destroy();
        }
      });
      res.on('close', () => rs.destroy());
      rs.pipe(res);
      return;
    }

    // API: open a file from the conversation with its Mac app (or reveal it in Finder)
    if (req.method === 'POST' && u.pathname === '/api/open-local') {
      const body = await readJsonBody(req);
      let target = '';
      let fromRemote = false;
      if (body.chatImage && typeof body.chatImage === 'object') {
        const r = await ensureChatImageCopy(body.chatImage);
        if (!r.ok) {
          sendJson(res, 404, { ok: false, error: r.error });
          return;
        }
        target = r.localPath;
        fromRemote = true;
      } else {
        const r = await resolveReadableLocalFile(String(body.path || ''), String(body.cwd || ''), String(body.nodeId || ''), REMOTE_OPEN_MAX_BYTES);
        if (!r.readPath) {
          sendJson(res, 404, { ok: false, error: r.error || '没有找到该文件' });
          return;
        }
        target = r.readPath;
        fromRemote = r.fromRemote;
      }
      if (!target || !isAuthorizedLocalPath(target)) {
        sendJson(res, 403, { ok: false, error: '路径不在允许打开的目录范围内' });
        return;
      }
      const how = macOpenArgs(target, Boolean(body.reveal));
      let r;
      if (cfg.IS_DARWIN) {
        r = await runCmd('open', how.args, 8000);
      } else {
        const openSpec = platform.openLocalFile(target, Boolean(body.reveal) || how.mode === 'reveal');
        r = await runCmd(openSpec.cmd, openSpec.args, 8000);
      }
      sendJson(res, r.exitCode === 0 ? 200 : 500, {
        ok: r.exitCode === 0,
        target,
        mode: how.mode,
        fromRemote,
        platform: cfg.PLATFORM,
        error: r.exitCode === 0 ? undefined : (r.stderr.trim() || 'open failed'),
      });
      return;
    }

    // API: file pasted / dropped into the DockTerm composer -> written straight to the node
    if (req.method === 'POST' && u.pathname === '/api/chat-upload') {
      const node = getNodeById(u.searchParams.get('nodeId') || '');
      const cwd = String(u.searchParams.get('cwd') || '').trim();
      const size = Number(req.headers['content-length'] || 0);
      if (!node || !node.sshHost || !cwd.startsWith('/')) {
        req.resume();
        sendJson(res, 400, { ok: false, error: '缺少节点或工作目录' });
        return;
      }
      if (!size || size > CHAT_UPLOAD_MAX_BYTES) {
        req.resume();
        sendJson(res, 413, { ok: false, error: size ? `文件超过 ${formatByteSize(CHAT_UPLOAD_MAX_BYTES)}` : '空文件' });
        return;
      }
      const r = await uploadChatAttachment(node, cwd, u.searchParams.get('name') || 'file', req, size);
      sendJson(res, r.ok ? 200 : 500, r);
      return;
    }

    // API: Claude usage (5h / weekly) + model list + configured model/effort for a node
    if (req.method === 'GET' && u.pathname === '/api/claude-meta') {
      const data = await fetchClaudeMeta({
        nodeId: u.searchParams.get('nodeId') || '',
        cwd: u.searchParams.get('cwd') || '',
        parts: u.searchParams.get('parts') || '',
        force: u.searchParams.get('force') === '1',
      });
      sendJson(res, 200, data);
      return;
    }

    // API: Open a loopback http(s) URL in the OS default browser (workbench from desktop shell).
    if (req.method === 'POST' && u.pathname === '/api/open-url') {
      const body = await readJsonBody(req);
      let raw = String(body.url || '').trim();
      if (!raw) raw = require('../integrations/cloudcli/cloudcli-bridge').CLOUDCLI_URL;
      let parsed;
      try { parsed = new URL(raw); }
      catch {
        sendJson(res, 400, { ok: false, error: 'URL 无效' });
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        sendJson(res, 400, { ok: false, error: '只允许 http(s) 链接' });
        return;
      }
      if (!isLoopbackHost(parsed.hostname)) {
        sendJson(res, 400, { ok: false, error: '只允许打开本机地址' });
        return;
      }
      const openSpec = platform.openUrl(parsed.toString());
      const r = await runCmd(openSpec.cmd, openSpec.args, 8000);
      sendJson(res, r.exitCode === 0 ? 200 : 500, {
        ok: r.exitCode === 0,
        url: parsed.toString(),
        error: r.exitCode === 0 ? undefined : (String(r.stderr || '').trim() || '打开浏览器失败'),
      });
      return;
    }

    // API: Reveal in Finder / Explorer
    if (req.method === 'POST' && u.pathname === '/api/open-finder') {
      const body = await readJsonBody(req);
      const { localPath, node } = resolveAnyFilePathToLocalAndRemote(body.path || '', body.cwd || '', body.nodeId || '');
      const fallbackDir = (node && node.localWorkDir) || LOCAL_WORK_DIR;
      const target = (localPath && fs.existsSync(localPath)) ? localPath : fallbackDir;
      const openSpec = platform.openLocalFile(target, true);
      await runCmd(openSpec.cmd, openSpec.args, 3000);
      sendJson(res, 200, { ok: true, target, platform: cfg.PLATFORM });
      return;
    }

    // API: Move / Reorganize file or folder via Drag & Drop in Right File Tree (Mac Local Disk)
    if (req.method === 'POST' && u.pathname === '/api/files/move') {
      const body = await readJsonBody(req);
      const cwd = String(body.cwd || '').trim();
      const nodeId = String(body.nodeId || '').trim();
      const srcInfo = resolveAnyFilePathToLocalAndRemote(body.sourcePath || '', cwd, nodeId);
      const dstDirInfo = resolveAnyFilePathToLocalAndRemote(body.targetDirPath || cwd, cwd, nodeId);
      const srcRoot = (srcInfo.node && srcInfo.node.localWorkDir) ? path.resolve(srcInfo.node.localWorkDir) : path.resolve(BASE_TAKT_DIR);
      const dstRoot = (dstDirInfo.node && dstDirInfo.node.localWorkDir) ? path.resolve(dstDirInfo.node.localWorkDir) : path.resolve(BASE_TAKT_DIR);
      if (
        !srcInfo.localPath
        || !dstDirInfo.localPath
        || !isAuthorizedLocalPath(srcInfo.localPath, { roots: [srcRoot] })
        || !isAuthorizedLocalPath(dstDirInfo.localPath, { roots: [dstRoot] })
      ) {
        sendJson(res, 400, { ok: false, error: '非法路径：仅允许在本地工作区内拖拽移动' });
        return;
      }
      const baseName = path.basename(srcInfo.localPath);
      if (!baseName || baseName === '.' || baseName === '..') {
        sendJson(res, 400, { ok: false, error: '非法文件名' });
        return;
      }
      const newLocalPath = path.resolve(dstDirInfo.localPath, baseName);
      if (!isAuthorizedLocalPath(newLocalPath, { roots: [dstRoot] })) {
        sendJson(res, 400, { ok: false, error: '目标路径超出本地工作区' });
        return;
      }
      if (isPathInside(newLocalPath, srcInfo.localPath)) {
        sendJson(res, 400, { ok: false, error: '不能将目录移动到其自身或子目录中' });
        return;
      }
      if (!fs.existsSync(srcInfo.localPath)) {
        sendJson(res, 404, { ok: false, error: '源路径不存在' });
        return;
      }
      await fsp.mkdir(path.dirname(newLocalPath), { recursive: true });
      await fsp.rename(srcInfo.localPath, newLocalPath);
      sendJson(res, 200, { ok: true, from: srcInfo.localPath, to: newLocalPath });
      return;
    }

    // API: Upload file(s) dropped from macOS Finder into Right File Tree (Mac Local Disk)
    if (req.method === 'POST' && u.pathname === '/api/files/upload') {
      const body = await readJsonBody(req);
      const cwd = String(body.cwd || '').trim();
      const nodeId = String(body.nodeId || '').trim();
      const dstDirInfo = resolveAnyFilePathToLocalAndRemote(body.targetDirPath || cwd, cwd, nodeId);
      const dstRoot = (dstDirInfo.node && dstDirInfo.node.localWorkDir) ? path.resolve(dstDirInfo.node.localWorkDir) : path.resolve(BASE_TAKT_DIR);
      const rawFileName = String(body.fileName || '').trim();
      const fileName = path.basename(rawFileName);
      const contentBase64 = String(body.contentBase64 || '');
      if (!rawFileName || rawFileName === '.' || rawFileName === '..' || !fileName || fileName === '.' || fileName === '..' || !dstDirInfo.localPath || !isAuthorizedLocalPath(dstDirInfo.localPath, { roots: [dstRoot] })) {
        sendJson(res, 400, { ok: false, error: '无效的文件名或目标目录' });
        return;
      }
      const dstFileLocal = path.resolve(dstDirInfo.localPath, fileName);
      if (!isAuthorizedLocalPath(dstFileLocal, { roots: [dstRoot] })) {
        sendJson(res, 400, { ok: false, error: '目标文件路径超出本地工作区' });
        return;
      }
      await fsp.mkdir(dstDirInfo.localPath, { recursive: true });
      const buf = Buffer.from(contentBase64, 'base64');
      await fsp.writeFile(dstFileLocal, buf);
      sendJson(res, 200, { ok: true, path: dstFileLocal, size: buf.length });
      return;
    }

    // API: Create subfolder inside Right File Tree (Mac Local Disk)
    if (req.method === 'POST' && u.pathname === '/api/files/mkdir') {
      const body = await readJsonBody(req);
      const cwd = String(body.cwd || '').trim();
      const nodeId = String(body.nodeId || '').trim();
      const parentInfo = resolveAnyFilePathToLocalAndRemote(body.parentDirPath || cwd, cwd, nodeId);
      const parentRoot = (parentInfo.node && parentInfo.node.localWorkDir) ? path.resolve(parentInfo.node.localWorkDir) : path.resolve(BASE_TAKT_DIR);
      const rawFolderName = String(body.name || '').trim();
      const folderName = path.basename(rawFolderName);
      if (!rawFolderName || rawFolderName === '.' || rawFolderName === '..' || !folderName || folderName === '.' || folderName === '..' || !parentInfo.localPath || !isAuthorizedLocalPath(parentInfo.localPath, { roots: [parentRoot] })) {
        sendJson(res, 400, { ok: false, error: '目录名不能为空或包含非法路径' });
        return;
      }
      const newLocal = path.resolve(parentInfo.localPath, folderName);
      if (!isAuthorizedLocalPath(newLocal, { roots: [parentRoot] })) {
        sendJson(res, 400, { ok: false, error: '目标目录超出本地工作区' });
        return;
      }
      await fsp.mkdir(newLocal, { recursive: true });
      sendJson(res, 200, { ok: true, path: newLocal });
      return;
    }

    // API: Pop out system terminal attached to same remote tmux session
    if (req.method === 'POST' && u.pathname === '/api/open-system-terminal') {
      const body = await readJsonBody(req);
      const tabId = String(body.tabId || 'default').trim();
      const cwd = String(body.cwd || '/root/work').trim();
      const node = getNodeById(body.nodeId || body.sshHost);
      const sshHost = String(body.sshHost || (node && node.sshHost) || '').trim();
      if (!sshHost) {
        sendJson(res, 400, { ok: false, error: 'node has no SSH host' });
        return;
      }
      if (cfg.IS_DARWIN) {
        const launcherScript = path.join(__dirname, 'native-ssh-session.sh');
        const cmdStr = `/bin/bash ${shSingleQuote(launcherScript)} ${shSingleQuote(tabId)} ${shSingleQuote(cwd)} ${shSingleQuote(sshHost)}`;
        const osa = `tell application "Terminal"
        activate
        do script ${JSON.stringify(cmdStr)}
      end tell`;
        await runCmd('osascript', ['-e', osa], 4000);
        sendJson(res, 200, { ok: true, platform: 'darwin' });
        return;
      }
      if (cfg.IS_WIN) {
        const launcherJs = path.join(__dirname, 'native-ssh-session.js');
        await runCmd('cmd.exe', ['/c', 'start', '', 'cmd.exe', '/k', process.execPath, launcherJs, tabId, cwd, sshHost], 4000);
        sendJson(res, 200, { ok: true, platform: 'win32' });
        return;
      }
      sendJson(res, 501, { ok: false, error: 'system terminal popout not supported on this platform', platform: cfg.PLATFORM });
      return;
    }

    // API: DockTerm Chat Mode — Fetch Parsed Claude Conversation (.jsonl) + Live Tmux Screen Status & Ask Prompts
    if (req.method === 'GET' && u.pathname === '/api/chat-view') {
      const tabId = String(u.searchParams.get('tabId') || '').trim();
      const sessionId = String(u.searchParams.get('sessionId') || tabId).trim();
      const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const sshHost = String(u.searchParams.get('sshHost') || '').trim();
      const epoch = String(u.searchParams.get('epoch') || '').trim();
      const ver = Number(u.searchParams.get('ver') || 0);
      const data = await fetchDocktermChatView({ tabId, sessionId, cwd, nodeId, sshHost, epoch, ver });
      sendJson(res, 200, data);
      return;
    }

    // API: DockTerm Chat Mode — page in older transcript history ("加载更早的消息")
    if (req.method === 'GET' && u.pathname === '/api/chat-history') {
      const tabId = String(u.searchParams.get('tabId') || '').trim();
      const sessionId = String(u.searchParams.get('sessionId') || tabId).trim();
      const nodeId = String(u.searchParams.get('nodeId') || '').trim();
      const sshHost = String(u.searchParams.get('sshHost') || '').trim();
      const epoch = String(u.searchParams.get('epoch') || '').trim();
      const data = await fetchDocktermHistory({ tabId, sessionId, nodeId, sshHost, epoch });
      sendJson(res, 200, data);
      return;
    }

    // API: DockTerm Chat Mode — Send Input / Keys to Remote Tmux Session (Fallback when Native/Web PTY not directly used)
    if (req.method === 'POST' && u.pathname === '/api/chat-input') {
      const body = await readJsonBody(req);
      const tabId = String(body.tabId || '').trim();
      const text = typeof body.text === 'string' ? body.text : '';
      const submitEnter = Boolean(body.submitEnter);
      // Enter must arrive after Claude Code has finished ingesting the text, otherwise it is
      // swallowed as part of the paste and the message is never submitted.
      const enterDelayMs = Math.max(60, Math.min(1500, Number(body.enterDelayMs) || (90 + Math.ceil(text.length / 20))));
      const node = getNodeById(body.nodeId || body.sshHost);
      const targetHost = String(body.sshHost || (node && node.sshHost) || '').trim();
      const tmuxSess = sanitizeTmuxSessionId(tabId || 'default');

      // Bracketed-paste payloads go through a tmux buffer (paste-buffer -p re-wraps them only if the app asked for it)
      const PASTE_START = '\x1b[200~';
      const PASTE_END = '\x1b[201~';
      const isPaste = text.startsWith(PASTE_START) && text.endsWith(PASTE_END);

      // A submitted paste always goes through tmux on the node: Enter has to wait until Claude Code
      // has finished the paste, and only the pane shows that ("Pasting…" in its footer)
      const localTab = activePtyTabs.get(tabId);
      if (localTab && !localTab.exited && !(isPaste && submitEnter)) {
        if (text) localTab.ptyProc.write(text);
        if (submitEnter) {
          setTimeout(() => {
            try { localTab.ptyProc.write('\r'); } catch {}
          }, enterDelayMs);
        }
        sendJson(res, 200, { ok: true, via: 'pty' });
        return;
      }

      const body64 = Buffer.from(isPaste ? text.slice(PASTE_START.length, -PASTE_END.length) : text, 'utf8').toString('base64');
      // While Claude Code shows "Pasting…" it swallows Enter, and after a paste with image paths
      // in it that Enter is dropped (= the message is never sent). So wait for the footer to clear;
      // if it never does (e.g. a clipboard helper on the node that hangs), leave Enter out and report it.
      const PASTE_WAIT_S = 8;
      const py = `
import base64, json, subprocess, time
sess = "=" + ${JSON.stringify(tmuxSess)} + ":"
raw = base64.b64decode(${JSON.stringify(body64)}).decode("utf-8", errors="ignore")
is_paste = ${isPaste ? 'True' : 'False'}
def pasting():
    try:
        r = subprocess.run(["tmux", "capture-pane", "-p", "-t", sess], capture_output=True, text=True, timeout=2)
    except Exception:
        return False
    tail = [l.strip() for l in r.stdout.splitlines() if l.strip()][-4:]
    return any(l.startswith("Pasting\\u2026") or l.startswith("Pasting...") for l in tail)
if raw:
    if is_paste:
        subprocess.run(["tmux", "set-buffer", "-b", "takt_dockterm", "--", raw], timeout=2)
        subprocess.run(["tmux", "paste-buffer", "-p", "-d", "-b", "takt_dockterm", "-t", sess], timeout=2)
    else:
        subprocess.run(["tmux", "send-keys", "-t", sess, "-l", "--", raw], timeout=2)
stuck = False
waited = 0.0
if ${submitEnter ? 'True' : 'False'}:
    time.sleep(${(enterDelayMs / 1000).toFixed(3)})
    if is_paste and raw:
        t0 = time.time()
        while pasting():
            if time.time() - t0 > ${PASTE_WAIT_S}:
                stuck = True
                break
            time.sleep(0.12)
        waited = time.time() - t0
        if not stuck and waited > 0.2:
            time.sleep(0.15)
    if not stuck:
        subprocess.run(["tmux", "send-keys", "-t", sess, "Enter"], timeout=2)
print(json.dumps({"stuck": stuck, "waited": round(waited, 2)}))
`.trim();
      const pyB64 = Buffer.from(py, 'utf8').toString('base64');
      const r = await runCmd('ssh', [
        ...DOCKTERM_SSH_OPTS,
        targetHost,
        `python3 -c "import base64;exec(base64.b64decode('${pyB64}'))"`,
      ], 4500 + enterDelayMs + (isPaste && submitEnter ? PASTE_WAIT_S * 1000 + 1500 : 0));
      let info = {};
      try { info = JSON.parse(String(r.stdout || '').trim().split('\n').pop() || '{}'); } catch {}
      sendJson(res, 200, { ok: r.exitCode === 0 && !info.stuck, via: 'tmux', stuck: Boolean(info.stuck), waited: info.waited || 0 });
      return;
    }

    // API: Bottom Status Bar
    if (req.method === 'GET' && u.pathname === '/api/status') {
      const st = await getCombinedSystemStatus();
      sendJson(res, 200, st);
      return;
    }

    // API: One-click Heal SSH Tunnel + MCP + Syncthing across all enabled nodes
    if (req.method === 'POST' && u.pathname === '/api/heal') {
      try {
        await fetch(mcpHttpUrl('/system-heal'), { method: 'POST' });
      } catch {
        await ensureMacMcpDaemonRunning();
      }
      const st = await getCombinedSystemStatus();
      sendJson(res, 200, st);
      return;
    }

    
    if (req.method === 'GET' && (u.pathname === '/settings' || u.pathname === '/settings.html')) {
      const settingsPath = path.join(PUBLIC_DIR, 'settings.html');
      if (!fs.existsSync(settingsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('settings.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(settingsPath).pipe(res);
      return;
    }
if (req.method === 'GET' && (u.pathname === '/welcome' || u.pathname === '/welcome.html')) {
      const welcomePath = path.join(PUBLIC_DIR, 'welcome.html');
      if (!fs.existsSync(welcomePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('welcome.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(welcomePath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/wizard' || u.pathname === '/wizard.html')) {
      const wizardPath = path.join(PUBLIC_DIR, 'wizard.html');
      if (!fs.existsSync(wizardPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('wizard.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(wizardPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/rescue' || u.pathname === '/rescue.html')) {
      const rescuePath = path.join(PUBLIC_DIR, 'rescue.html');
      if (!fs.existsSync(rescuePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('rescue.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(rescuePath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/home' || u.pathname === '/home.html')) {
      const homePath = path.join(PUBLIC_DIR, 'home.html');
      if (!fs.existsSync(homePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('home.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(homePath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/more' || u.pathname === '/more.html')) {
      const morePath = path.join(PUBLIC_DIR, 'more.html');
      if (!fs.existsSync(morePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('more.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(morePath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/monitor' || u.pathname === '/monitor.html')) {
      const monitorPath = path.join(PUBLIC_DIR, 'monitor.html');
      if (!fs.existsSync(monitorPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('monitor.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(monitorPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/maintain' || u.pathname === '/maintain.html')) {
      const maintainPath = path.join(PUBLIC_DIR, 'maintain.html');
      if (!fs.existsSync(maintainPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('maintain.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(maintainPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/tools' || u.pathname === '/tools.html')) {
      const toolsPath = path.join(PUBLIC_DIR, 'tools.html');
      if (!fs.existsSync(toolsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('tools.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(toolsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/updates' || u.pathname === '/updates.html')) {
      const updatesPath = path.join(PUBLIC_DIR, 'updates.html');
      if (!fs.existsSync(updatesPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('updates.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(updatesPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/bridge' || u.pathname === '/bridge.html')) {
      const bridgePath = path.join(PUBLIC_DIR, 'bridge.html');
      if (!fs.existsSync(bridgePath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bridge.html missing');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      fs.createReadStream(bridgePath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/claudebridge-shell.css' || u.pathname === '/takt-shell.css')) {
      const cssPath = path.join(PUBLIC_DIR, 'claudebridge-shell.css');
      if (!fs.existsSync(cssPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claudebridge-shell.css missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(cssPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/claudebridge-shell.js' || u.pathname === '/takt-shell.js')) {
      const jsPath = path.join(PUBLIC_DIR, 'claudebridge-shell.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claudebridge-shell.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/claudebridge-rules-modal.js') {
      const jsPath = path.join(PUBLIC_DIR, 'claudebridge-rules-modal.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claudebridge-rules-modal.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/claudebridge-i18n.js' || u.pathname === '/takt-i18n.js')) {
      const jsPath = path.join(PUBLIC_DIR, 'claudebridge-i18n.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claudebridge-i18n.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/claudebridge-open-workbench.js' || u.pathname === '/takt-open-workbench.js')) {
      const jsPath = path.join(PUBLIC_DIR, 'claudebridge-open-workbench.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claudebridge-open-workbench.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/claudebridge-offline-qr.js' || u.pathname === '/takt-offline-qr.js')) {
      const jsPath = path.join(PUBLIC_DIR, 'claudebridge-offline-qr.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claudebridge-offline-qr.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/favicon.ico') {
      const icoPath = path.join(PUBLIC_DIR, 'favicon.ico');
      if (!fs.existsSync(icoPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('favicon.ico missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/x-icon',
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(icoPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/claudebridge-icon.svg' || u.pathname === '/takt-icon.svg')) {
      const svgPath = path.join(PUBLIC_DIR, 'claudebridge-icon.svg');
      if (!fs.existsSync(svgPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('claudebridge-icon.svg missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
      });
      fs.createReadStream(svgPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/wizard-cue.js') {
      const jsPath = path.join(PUBLIC_DIR, 'wizard-cue.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('wizard-cue.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/wizard-busy.js') {
      const jsPath = path.join(PUBLIC_DIR, 'wizard-busy.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('wizard-busy.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/wizard-app.js') {
      const jsPath = path.join(PUBLIC_DIR, 'wizard-app.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('wizard-app.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/wizard-auth-status.js') {
      const jsPath = path.join(PUBLIC_DIR, 'wizard-auth-status.js');
      if (!fs.existsSync(jsPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('wizard-auth-status.js missing');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(jsPath).pipe(res);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/local-ssh-prep') {
      const prep = await platform.getLocalSshPrepStatus(vpsWizard.defaultRunner().run);
      sendJson(res, 200, prep);
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/rescue/inspect') {
      const envRescue = require('./env-rescue');
      sendJson(res, 200, { ok: true, rescue: envRescue.inspectRescue() });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/security/inspect') {
      const envSecurity = require('./env-security');
      sendJson(res, 200, { ok: true, security: envSecurity.inspectSecurity() });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/monitor/inspect') {
      const envMonitor = require('./env-monitor');
      sendJson(res, 200, { ok: true, monitor: envMonitor.inspectMonitor() });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/capabilities') {
      const envCapabilities = require('./env-capabilities');
      const envDesktop = require('./env-desktop');
      let wizardRoute = null;
      let connection = null;
      try {
        const w = vpsWizard.publicState();
        wizardRoute = w && w.route;
        connection = w && w.connection;
      } catch (_e) { /* ignore */ }
      const route = String(u.searchParams.get('route') || wizardRoute || 'vps');
      const capabilities = envCapabilities.forRoute(route);
      let upstream = null;
      try {
        upstream = require('./env-upstream').listStatus();
      } catch (_e) { /* optional */ }
      sendJson(res, 200, {
        ok: true,
        wizardRoute: wizardRoute || null,
        capabilities,
        upstream,
        hints: {
          ssh: envDesktop.buildSshForwardHint(connection || {}),
          localCloudCli: {
            install: 'npm install -g @cloudcli-ai/cloudcli',
            run: 'cloudcli',
            npx: 'npx @cloudcli-ai/cloudcli',
            url: 'http://127.0.0.1:3001/',
            license: 'AGPL-3.0',
            repo: 'https://github.com/siteboon/claudecodeui',
          },
        },
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/cloudcli/status') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const envDesktop = require('./env-desktop');
      let conn = {};
      let route = null;
      let hints = {};
      try {
        const st = vpsWizard.loadState() || {};
        conn = st.connection || {};
        route = st.route || null;
        hints = envDesktop.buildSshForwardHint(conn);
      } catch (_e) {
        hints = envDesktop.buildSshForwardHint({});
      }
      sendJson(res, 200, await bridge.status({ ...hints, connection: conn, route }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/cloudcli/remote-access') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const envDesktop = require('./env-desktop');
      const prefs = uiPrefs.load();
      const ra = uiPrefs.normalizeCloudcliRemoteAccess(prefs.cloudcliRemoteAccess || {});
      const bindInfo = bridge.getProxyBindInfo();
      const proxyPort = bindInfo.proxyPort || 3001;
      const urls = listCloudcliAccessUrls(proxyPort);
      const fw = detectCloudcliFirewallRule(proxyPort);
      let conn = {};
      try { conn = (vpsWizard.loadState() || {}).connection || {}; } catch { conn = {}; }
      const user = conn.user || 'dev';
      const host = conn.host || 'vps-host';
      const sshPort = Number(conn.port) || 22;
      const remotePort = bindInfo.upstreamPort
        ? null
        : (envDesktop.TAKT_REMOTE_CLOUDCLI_PORT || 3101);
      // Prefer status remote port when known
      let statusRemote = remotePort;
      try {
        const st = await bridge.status({ connection: conn });
        if (st && Number(st.remotePort) > 0) statusRemote = Number(st.remotePort);
      } catch { /* ignore */ }
      const pArg = sshPort !== 22 ? ` -p ${sshPort}` : '';
      const sshForwardCmd = `ssh -N -L 127.0.0.1:${proxyPort}:127.0.0.1:${statusRemote || 3101}${pArg} ${user}@${host}`;
      const bindHost = bindInfo.listening ? bindInfo.bindHost : (ra.enabled && ra.acked ? '0.0.0.0' : '127.0.0.1');
      sendJson(res, 200, {
        ok: true,
        enabled: !!ra.enabled,
        acked: !!ra.acked,
        bindHost,
        proxyPort,
        listening: !!bindInfo.listening,
        lanUrls: urls.lanUrls,
        tailscaleUrls: urls.tailscaleUrls,
        firewallRuleOk: fw.ok,
        firewallDetail: fw.detail || null,
        firewallCmd: cloudcliFirewallCmd(proxyPort),
        sshForwardCmd,
        notices: buildRemoteAccessNotices({
          enabled: !!ra.enabled,
          bindHost,
          firewallRuleOk: fw.ok,
        }),
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/cloudcli/vps-direct') {
      try {
        const vpd = require('./vps-public-direct');
        sendJson(res, 200, vpd.getStatus(vpsDirectCtx()));
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/cloudcli/vps-direct') {
      try {
        const vpd = require('./vps-public-direct');
        const body = await readJsonBody(req).catch(() => ({}));
        const out = await vpd.setEnabled(vpsDirectCtx(), {
          enabled: !!(body && body.enabled === true),
          port: body && body.port,
          ack: body && body.ack === true,
        });
        sendJson(res, 200, out);
      } catch (e) {
        const status = e && e.status === 400 ? 400 : 500;
        sendJson(res, status, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/cloudcli/remote-access') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const body = await readJsonBody(req).catch(() => ({}));
      const wantEnabled = !!(body && body.enabled === true);
      if (wantEnabled && body.acked !== true) {
        sendJson(res, 400, {
          ok: false,
          error: '开启跨设备访问前必须勾选确认（acked=true）：已阅读安全与防风控提示。',
        });
        return;
      }
      const nextRa = uiPrefs.normalizeCloudcliRemoteAccess({
        enabled: wantEnabled,
        acked: wantEnabled ? true : !!(body && body.acked === true),
      });
      // When disabling, keep prior ack flag if previously acked so UI can re-enable faster after re-check.
      if (!wantEnabled) {
        const prev = uiPrefs.normalizeCloudcliRemoteAccess((uiPrefs.load() || {}).cloudcliRemoteAccess || {});
        nextRa.acked = body && Object.prototype.hasOwnProperty.call(body, 'acked')
          ? body.acked === true
          : prev.acked;
        nextRa.enabled = false;
      }
      uiPrefs.save({ cloudcliRemoteAccess: nextRa });
      let bindResult = null;
      try {
        bindResult = await bridge.setRemoteAccessBind(wantEnabled);
      } catch (e) {
        bindResult = { ok: false, error: e && e.message ? e.message : String(e) };
      }
      const bindInfo = bridge.getProxyBindInfo();
      const proxyPort = bindInfo.proxyPort || 3001;
      let fwEnsure = { ok: detectCloudcliFirewallRule(proxyPort).ok, attempted: false };
      if (wantEnabled) {
        try { fwEnsure = tryEnsureCloudcliFirewallRule(proxyPort); } catch {
          fwEnsure = { ok: false, attempted: true, detail: '防火墙规则写入失败（无管理员权限时属正常）' };
        }
      }
      const urls = listCloudcliAccessUrls(proxyPort);
      const bindHost = bindInfo.listening
        ? bindInfo.bindHost
        : (nextRa.enabled && nextRa.acked ? '0.0.0.0' : '127.0.0.1');
      sendJson(res, 200, {
        ok: true,
        enabled: !!nextRa.enabled,
        acked: !!nextRa.acked,
        bindHost,
        proxyPort,
        listening: !!bindInfo.listening,
        rebound: !!(bindResult && bindResult.rebound),
        bindNote: (bindResult && (bindResult.note || bindResult.error)) || null,
        lanUrls: urls.lanUrls,
        tailscaleUrls: urls.tailscaleUrls,
        firewallRuleOk: fwEnsure.ok,
        firewallDetail: fwEnsure.detail || null,
        firewallCmd: cloudcliFirewallCmd(proxyPort),
        notices: buildRemoteAccessNotices({
          enabled: !!nextRa.enabled,
          bindHost,
          firewallRuleOk: fwEnsure.ok,
        }),
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/cloudcli/start') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      let conn = {};
      let route = null;
      try {
        const wst = vpsWizard.loadState() || {};
        conn = wst.connection || {};
        route = wst.route || null;
      } catch { conn = {}; route = null; }
      if (bridge.wantsVpsConnection(conn, route)) {
        sendJson(res, 400, {
          ok: false,
          error: 'VPS 模式不会启动本机 work/cloudcli-runtime。请使用 /api/cloudcli/ensure 建立远端隧道。',
          mode: 'vps-tunnel',
        });
        return;
      }
      const started = await bridge.startLocal();
      const st = await bridge.status();
      sendJson(res, started.ok ? 200 : 400, { ...st, ...started });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/cloudcli/tunnel') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const envDesktop = require('./env-desktop');
      const sshExec = require('./ssh-exec');
      let conn = {};
      try { conn = (vpsWizard.loadState() || {}).connection || {}; } catch { conn = {}; }
      const prefs = uiPrefs.load();
      const nodes = loadNodes();
      const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
        || nodes.find((n) => n && n.enabled)
        || nodes[0]
        || null;
      const workDir = (primary && primary.localWorkDir) || prefs.workDir || LOCAL_WORK_DIR;
      const remoteWorkDir = (primary && primary.remoteWorkDir) || '';
      const extraDirs = uiPrefs.normalizeExtraDirs(prefs.extraDirs || []);
      const addDir = uiPrefs.resolveAddDirs(extraDirs, {
        forRemote: true,
        localWorkDir: workDir,
        remoteWorkDir,
      });
      const hints = envDesktop.buildSshForwardHint(conn);
      const started = await bridge.startTunnel({
        connection: conn,
        sshExec,
        remoteStartCmd: () => ensureRemoteCloudcliStarted(hints, { conn, remoteWorkDir, addDir }),
      });
      const st = await bridge.status({ ...hints, connection: conn });
      sendJson(res, started.ok ? 200 : 400, { ...st, ...started });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/cloudcli/sync-projects') {
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      let conn = {};
      let route = null;
      try {
        const wst = vpsWizard.loadState() || {};
        conn = wst.connection || {};
        route = wst.route || null;
      } catch { conn = {}; route = null; }
      if (!bridge.wantsVpsConnection(conn, route)) {
        sendJson(res, 400, { ok: false, error: '当前未配置 VPS SSH 连接，无需同步远端 CloudCLI 项目栏。' });
        return;
      }
      const prefs = uiPrefs.load();
      const nodes = loadNodes();
      const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
        || nodes.find((n) => n && n.enabled)
        || nodes[0]
        || null;
      const workDir = prefs.workDir || (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
      const remoteWorkDir = (primary && primary.remoteWorkDir) || '';
      const extraDirs = uiPrefs.normalizeExtraDirs(prefs.extraDirs || []);
      const addDir = uiPrefs.resolveAddDirs(extraDirs, {
        forRemote: true,
        localWorkDir: workDir,
        remoteWorkDir,
      });
      const projects = buildDesiredRemoteProjects({ conn, remoteWorkDir, addDir, prefs, workDir });
      try {
        const r = await vpsWizard.runRemoteScript(envDesktop.buildCloudCliProjectsSyncScript({ projects }), { timeoutMs: 30000 });
        const projectsSync = parseCloudProjects(r.output || '') || { ok: !!r.ok, synced: projects.length, paths: projects.map((p) => p.path) };
        lastRemoteCloudcliMeta = {
          ...(lastRemoteCloudcliMeta || { remotePort: envDesktop.TAKT_REMOTE_CLOUDCLI_PORT || 3101 }),
          projectsSync,
          desiredProjects: projects,
          updatedAt: new Date().toISOString(),
        };
        sendJson(res, projectsSync.ok !== false ? 200 : 500, {
          ok: projectsSync.ok !== false,
          projects,
          projectsSync,
        });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/maintain/open-ssh') {
      const body = await readJsonBody(req).catch(() => ({}));
      const ep = resolveVpsSshEndpoint();
      const { host, user, target, sshArgs, sshCmd } = ep;
      if (body && body.probe === true) {
        sendJson(res, 200, { ok: true, probe: true, sshCmd: sshCmd || null, target: target || null });
        return;
      }
      if (!sshArgs.length) {
        sendJson(res, 400, { ok: false, error: '尚未配置有效的 VPS SSH 连接' });
        return;
      }
      try {
        if (process.platform === 'win32') {
          const child = spawn('cmd.exe', ['/c', 'start', '', 'cmd.exe', '/k', 'ssh', ...sshArgs], {
            windowsHide: true,
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
        } else {
          const child = spawn('ssh', sshArgs, { /* intentional-gui */
            windowsHide: false,
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
        }
        sendJson(res, 200, { ok: true, launched: true, sshCmd, target: target || `${user}@${host}` });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/maintain/rdp-status') {
      const envSafecode = require('./env-safecode');
      const st = vpsWizard.loadState() || {};
      const ep = resolveVpsSshEndpoint();
      const hints = envSafecode.buildSshLaunchHint({
        ...(st.connection || {}),
        host: ep.host || (st.connection && st.connection.host),
        user: ep.user || (st.connection && st.connection.user),
        port: ep.port || (st.connection && st.connection.port),
        identityFile: ep.identityFile || '',
      });
      const rdpProf = findMatchingLocalRdpFile(ep.host, ep.user);
      const tunnelActive = await probeTcpPort('127.0.0.1', 13389, 350);
      sendJson(res, 200, {
        ok: true,
        tunnelActive,
        managedPid: _rdpTunnel && _rdpTunnel.pid ? _rdpTunnel.pid : null,
        localPort: 13389,
        rdpProfile: redactRdpProfile(rdpProf),
        rdpForward: hints.rdpForward,
        target: ep.target || (ep.host ? `${ep.user}@${ep.host}` : ''),
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/maintain/stop-rdp-tunnel') {
      const stopped = stopRdpTunnel();
      await new Promise((r) => setTimeout(r, 150));
      const tunnelActive = await probeTcpPort('127.0.0.1', 13389, 300);
      sendJson(res, 200, { ok: true, stopped, tunnelActive });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/maintain/open-rdp') {
      const body = await readJsonBody(req).catch(() => ({}));
      const modeReq = ['auto', 'tunnel', 'direct'].includes(body && body.mode) ? body.mode : 'auto';
      const purpose = body && body.purpose === 'reauth' ? 'reauth' : 'desktop';
      const envSafecode = require('./env-safecode');
      const st = vpsWizard.loadState() || {};
      const ep = resolveVpsSshEndpoint();
      const hints = envSafecode.buildSshLaunchHint({
        ...(st.connection || {}),
        host: ep.host || (st.connection && st.connection.host),
        user: ep.user || (st.connection && st.connection.user),
        port: ep.port || (st.connection && st.connection.port),
        identityFile: ep.identityFile || '',
      });
      const rdpProf = findMatchingLocalRdpFile(ep.host, ep.user);
      const tunnelActive = await probeTcpPort('127.0.0.1', 13389, 350);

      if (body && body.probe === true) {
        let preferredMode = modeReq;
        if (preferredMode === 'auto') {
          preferredMode = (rdpProf && await probeTcpPort(rdpProf.host, rdpProf.port, 1200)) ? 'direct' : 'tunnel';
        }
        sendJson(res, 200, {
          ok: true,
          probe: true,
          preferredMode,
          rdpProfile: redactRdpProfile(rdpProf),
          tunnelActive,
          rdpForward: hints.rdpForward,
          loginCmd: 'claude auth login',
        });
        return;
      }

      if (process.platform !== 'win32') {
        sendJson(res, 400, {
          ok: false,
          error: '当前仅支持在 Windows 下自动拉起 mstsc.exe；请手动运行免密转发命令',
          rdpForward: hints.rdpForward,
        });
        return;
      }

      let effectiveMode = modeReq;
      if (effectiveMode === 'auto') {
        if (rdpProf && await probeTcpPort(rdpProf.host, rdpProf.port, 1500)) {
          effectiveMode = 'direct';
        } else {
          effectiveMode = 'tunnel';
        }
      }
      if (effectiveMode === 'direct' && !rdpProf && (!ep.host || ep.host === 'local')) {
        sendJson(res, 400, { ok: false, error: '未找到可用的本机桌面 RDP 档案或 VPS 主机地址' });
        return;
      }

      let tunnelInfo = { reused: false, pid: null };
      if (effectiveMode === 'tunnel') {
        try {
          tunnelInfo = await ensureRdpTunnel(ep, 13389);
        } catch (e) {
          sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
          return;
        }
      }

      const mstscArgs = effectiveMode === 'tunnel'
        ? ['/v:127.0.0.1:13389']
        : (rdpProf ? [rdpProf.path] : [`/v:${ep.host}:3389`]);

      if (!(body && body.skipMstsc === true)) {
        try {
          const child = spawn('mstsc.exe', mstscArgs, {
            /* intentional-gui */
            windowsHide: false,
            detached: true,
            stdio: 'ignore',
          });
          child.unref();
        } catch (e) {
          sendJson(res, 500, { ok: false, error: '启动 mstsc.exe 失败：' + (e && e.message ? e.message : String(e)) });
          return;
        }
      }

      sendJson(res, 200, {
        ok: true,
        launched: !(body && body.skipMstsc === true),
        mode: effectiveMode,
        target: effectiveMode === 'tunnel'
          ? '127.0.0.1:13389'
          : (rdpProf ? rdpProf.address : `${ep.host}:3389`),
        rdpProfile: redactRdpProfile(rdpProf),
        tunnelReused: Boolean(tunnelInfo.reused),
        managedPid: tunnelInfo.pid || null,
        loginCmd: 'claude auth login',
        purpose,
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/cloudcli/open') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const envDesktop = require('./env-desktop');
      let conn = {};
      let route = null;
      let hints = {};
      try {
        const wst = vpsWizard.loadState() || {};
        conn = wst.connection || {};
        route = wst.route || null;
        hints = envDesktop.buildSshForwardHint(conn);
      } catch { hints = {}; }
      const schemeABridge = await ensureSavedSchemeAAutoAsync('cloudcli-open')
        .catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
      const st = await bridge.status({ ...hints, connection: conn, route });
      const url = st.url || bridge.CLOUDCLI_URL;
      if (!st.up) {
        sendJson(res, 409, { ok: false, error: 'CloudCLI 隧道或本机端口未在监听。请先调用 /api/cloudcli/ensure。', url, schemeABridge });
        return;
      }
      const openSpec = platform.openUrl(url);
      const r = await runCmd(openSpec.cmd, openSpec.args, 8000);
      sendJson(res, r.exitCode === 0 ? 200 : 500, {
        ok: r.exitCode === 0,
        url,
        schemeABridge,
        error: r.exitCode === 0 ? undefined : (String(r.stderr || '').trim() || '无法打开 CloudCLI'),
      });
      return;
    }
    // One-click: ensure CloudCLI up (local or tunnel) then optionally open browser to 3001.
    if (req.method === 'POST' && u.pathname === '/api/cloudcli/ensure') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const envDesktop = require('./env-desktop');
      const sshExec = require('./ssh-exec');
      const body = await readJsonBody(req).catch(() => ({}));
      const openBrowser = body && body.openBrowser !== false;
      let conn = {};
      let route = null;
      try {
        const st = vpsWizard.loadState() || {};
        conn = st.connection || {};
        route = st.route || null;
      } catch { conn = {}; route = null; }
      const hints = envDesktop.buildSshForwardHint(conn);
      const prefs = uiPrefs.load();
      const nodes = loadNodes();
      const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
        || nodes.find((n) => n && n.enabled)
        || nodes[0]
        || null;
      const workDir = prefs.workDir || (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
      const chatsDir = claudeChatsMount.getChatsRoot();
      const remoteWorkDir = (primary && primary.remoteWorkDir) || '';
      const extraDirs = uiPrefs.normalizeExtraDirs(prefs.extraDirs || []);
      const addDir = uiPrefs.resolveAddDirs(extraDirs, {
        forRemote: true,
        localWorkDir: workDir,
        remoteWorkDir,
      });
      try {
        bridge.writeWorkdirHint({
          workDir,
          chatsDir,
          remoteWorkDir,
          extraDirs,
          addDirShell: addDir.shell,
          remoteExtraMap: addDir.remoteExtraMap,
        });
      } catch (_e) { /* ignore */ }

      let ensured;
      try {
        ensured = await bridge.ensureReady({
          connection: conn,
          route,
          sshExec,
          workDir,
          chatsDir,
          remoteWorkDir,
          extraDirs,
          addDirShell: addDir.shell,
          remoteExtraMap: addDir.remoteExtraMap,
          remoteStartCmd: () => ensureRemoteCloudcliStarted(hints, { conn, remoteWorkDir, addDir }),
        });
      } catch (e) {
        const msg = e && e.message ? e.message : String(e);
        ensured = bridge.attachEnsureDiagnostics({
          ok: false,
          error: /timeout|ETIMEDOUT|超时/i.test(msg) ? 'ensure 超时：' + msg : msg,
          steps: ['ensure_threw'],
        }, { timeout: /timeout|ETIMEDOUT|超时/i.test(msg), sshFailed: /SSH|secret_missing|认证/i.test(msg) });
      }

      let opened = false;
      let openError = null;
      if (ensured.ok) {
        if (openBrowser) {
          const openSpec = platform.openUrl(ensured.url || bridge.CLOUDCLI_URL);
          const r = await runCmd(openSpec.cmd, openSpec.args, 8000);
          opened = r.exitCode === 0;
          if (!opened) openError = String(r.stderr || '').trim() || '无法打开系统浏览器';
        }
        const readyUrl = ensured.url || bridge.CLOUDCLI_URL;
        const remotePort = ensured.remotePort || (ensured.remoteMeta && ensured.remoteMeta.remotePort) || envDesktop.TAKT_REMOTE_CLOUDCLI_PORT || 3101;
        const projectsSync = (ensured.remoteMeta && ensured.remoteMeta.projectsSync) || (lastRemoteCloudcliMeta && lastRemoteCloudcliMeta.projectsSync) || null;
        try { scheduleChatsSyncBackground('cloudcli-ensure'); } catch { /* ignore */ }
        const schemeABridge = await ensureSavedSchemeAAutoAsync('cloudcli-ensure')
          .catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }));
        sendJson(res, 200, {
          ok: true,
          primary: 'cloudcli',
          url: readyUrl,
          localPort: ensured.localPort || null,
          remotePort,
          opened,
          openError: openError || undefined,
          mode: ensured.mode,
          modeLabel: ensured.modeLabel || (ensured.mode === 'vps-tunnel' || ensured.mode === 'tunnel'
            ? 'VPS 远端 CloudCLI（隧道）'
            : (ensured.mode === 'local' ? '本机 CloudCLI' : null)),
          needsSetup: ensured.needsSetup,
          isAuthenticated: ensured.isAuthenticated,
          authNeeded: ensured.authNeeded,
          guide: ensured.guide || ensured.authGuide || null,
          steps: ensured.steps,
          remoteNote: ensured.remoteNote || undefined,
          cloudOnboarding: ensured.cloudOnboarding || null,
          projectsSync,
          remoteMeta: ensured.remoteMeta || lastRemoteCloudcliMeta,
          workdirHint: ensured.workdirHint || bridge.readWorkdirHint(),
          workDir,
          chatsDir,
          remoteWorkDir,
          schemeABridge,
          note: ensured.mode === 'vps-tunnel' || ensured.mode === 'tunnel'
            ? `当前经 SSH 隧道连接 VPS 远端独立 CloudCLI（${readyUrl} → 远端 127.0.0.1:${remotePort}）。`
            : '工作台主交互为 CloudCLI（AGPL 独立进程）。',
        });
        return;
      }

      // Enrich failure with remote df / local 3001 owner when possible (no secrets).
      // Skip slow remote df when the failure is already a local fast-fail code.
      let diskFull = false;
      let diskEvidence = '';
      const skipRemoteDf = ensured.errorCode === 'LOCAL_PORT_3001_OCCUPIED'
        || ensured.errorCode === 'LOCAL_DISK_LOW';
      try {
        if (!skipRemoteDf && conn && conn.host && bridge.wantsVpsConnection(conn, route)) {
          const df = await vpsWizard.runRemoteScript(
            'df -P -k ~ /tmp 2>/dev/null; df -h ~ /tmp 2>/dev/null',
            { timeoutMs: 12000 }
          );
          const out = String((df && df.output) || '');
          diskEvidence = out.slice(0, 800);
          const lines = out.split(/\r?\n/);
          for (const ln of lines) {
            const m = /^\S+\s+\d+\s+\d+\s+\d+\s+(\d+)%\s+(\S+)/.exec(ln.trim());
            if (m && Number(m[1]) >= 95) { diskFull = true; break; }
          }
          if (/ENOSPC|No space left on device/i.test(out)) diskFull = true;
        }
      } catch { /* ignore df probe */ }

      let blocked3001 = null;
      try {
        const owners = await bridge.listListenersOn3001();
        if (Array.isArray(owners) && owners.length) {
          // Only report unknown (non-ssh / non-managed) holders as occupied evidence — never kill here.
          blocked3001 = owners.filter((o) => o && o.pid);
        }
      } catch { /* ignore */ }

      const failBlob = `${ensured.error || ''}\n${ensured.remoteNote || ''}\n${ensured.logTail || ''}`;
      const classified = bridge.attachEnsureDiagnostics({
        ok: false,
        error: ensured.error || 'CloudCLI 未就绪',
        steps: ensured.steps,
        localError: ensured.localError,
        remoteNote: ensured.remoteNote,
        logTail: ensured.logTail,
        cloudOnboarding: ensured.cloudOnboarding || null,
        preferTunnel: ensured.preferTunnel,
        errorCode: ensured.errorCode,
        reason: ensured.reason,
        fixSteps: ensured.fixSteps,
        evidence: ensured.evidence,
      }, {
        diskFull: diskFull || ensured.errorCode === 'VPS_DISK_FULL',
        port3001Occupied: !!(blocked3001 && blocked3001.length)
          && /3001|EADDRINUSE|already in use|被占用/i.test(failBlob),
        blocked3001: blocked3001 || undefined,
        sshFailed: ensured.errorCode === 'SSH_CONNECT_OR_AUTH_FAILED',
        notInstalled: ensured.errorCode === 'CLOUDCLI_NOT_INSTALLED',
        remotePortDown: ensured.errorCode === 'REMOTE_PORT_NOT_LISTENING',
        timeout: ensured.errorCode === 'ENSURE_TIMEOUT',
      });
      if (diskEvidence && classified.evidence === '—') {
        classified.evidence = bridge.classifyCloudcliEnsureFailure({ evidence: diskEvidence }).evidence;
      } else if (diskEvidence) {
        classified.evidence = String(classified.evidence || '') + '\n' + diskEvidence.slice(0, 400);
        try {
          const creds = require('./ssh-credentials');
          classified.evidence = creds.redact(classified.evidence).slice(0, 1200);
        } catch { /* ignore */ }
      }

      try {
        if (typeof bridge.setLastEnsureDiag === 'function') {
          bridge.setLastEnsureDiag({
            errorCode: classified.errorCode || 'REMOTE_PORT_NOT_LISTENING',
            reason: classified.reason || classified.error || 'CloudCLI 未就绪',
            fixSteps: Array.isArray(classified.fixSteps) ? classified.fixSteps : [],
            evidence: classified.evidence || '—',
            diskFull: !!diskFull,
            blocked3001: blocked3001 || undefined,
            at: new Date().toISOString(),
            source: 'api/cloudcli/ensure',
          });
        }
      } catch { /* ignore */ }

      sendJson(res, 503, {
        ok: false,
        primary: 'cloudcli',
        error: classified.reason || classified.error || 'CloudCLI 未就绪',
        errorCode: classified.errorCode || 'REMOTE_PORT_NOT_LISTENING',
        reason: classified.reason || classified.error || 'CloudCLI 未就绪',
        fixSteps: Array.isArray(classified.fixSteps) ? classified.fixSteps : [],
        evidence: classified.evidence || '—',
        steps: ensured.steps,
        localError: ensured.localError,
        remoteNote: ensured.remoteNote,
        cloudOnboarding: ensured.cloudOnboarding || null,
        preferTunnel: ensured.preferTunnel,
        workDir,
        chatsDir,
        hints,
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/updates/overview') {
      const envUpstream = require('./env-upstream');
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      let remoteExtra = null;
      if (u.searchParams.get('probeRemote') === '1') {
        try {
          const wst = vpsWizard.loadState() || {};
          if (isVpsReadyForOps(wst, bridge)) {
            const r = await vpsWizard.runRemoteScript(envDesktop.buildRemoteToolsInspectScript(), { timeoutMs: 18000 });
            const parsed = parseRemoteToolsJson(r.output || '');
            if (parsed) remoteExtra = envUpstream.recordRemoteInstalled(parsed);
          }
        } catch { /* ignore remote probe failure */ }
      }
      let summary = envUpstream.getUpdatesSummary(remoteExtra);
      if (u.searchParams.get('probeNpm') === '1' || (summary.tools || []).some((t) => !t.latest)) {
        try {
          await Promise.race([
            envUpstream.checkNpmToolVersions(),
            new Promise((r) => setTimeout(r, 2500)),
          ]);
          summary = envUpstream.getUpdatesSummary(remoteExtra);
        } catch { /* ignore npm probe failure */ }
      }
      sendJson(res, 200, summary);
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/updates/check') {
      const envUpstream = require('./env-upstream');
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      try {
        const wst = vpsWizard.loadState() || {};
        const canRemote = Boolean(wst && (wst.stage === 'done' || wst.stage === 'verify') && bridge.wantsVpsConnection(wst.connection, wst.route));
        const appUpdater = require('./app-updater');
        const [upOut, remRes, appRes] = await Promise.all([
          envUpstream.checkUpdates(),
          canRemote
            ? vpsWizard.runRemoteScript(envDesktop.buildRemoteToolsInspectScript(), { timeoutMs: 20000 }).catch((e) => ({ ok: false, error: e && e.message }))
            : Promise.resolve(null),
          appUpdater.checkAppRelease({ force: true }).catch((e) => ({ error: e && e.message ? e.message : String(e) })),
        ]);
        let remoteExtra = null;
        let remoteError = null;
        if (remRes) {
          const parsed = parseRemoteToolsJson(remRes.output || '');
          if (parsed) remoteExtra = envUpstream.recordRemoteInstalled(parsed);
          else if (remRes.error) remoteError = remRes.error;
        }
        const summary = envUpstream.getUpdatesSummary(remoteExtra);
        const errs = [...(upOut.errors || [])];
        if (appRes && appRes.error) errs.push(appRes.error);
        sendJson(res, 200, { ...summary, errors: errs, remoteError });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/updates/app/status') {
      const appUpdater = require('./app-updater');
      sendJson(res, 200, { ok: true, app: appUpdater.getAppUpdateSummary(), job: appUpdater.getApplyJob() });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/updates/app/check') {
      const appUpdater = require('./app-updater');
      const envUpstream = require('./env-upstream');
      try {
        const app = await appUpdater.checkAppRelease({ force: true });
        sendJson(res, 200, { ok: true, app, overview: envUpstream.getUpdatesSummary() });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/updates/app/apply') {
      const appUpdater = require('./app-updater');
      const body = await readJsonBody(req);
      try {
        if (!body || body.confirm !== true) {
          sendJson(res, 400, { ok: false, error: '需要 confirm=true 才允许执行自动更新' });
          return;
        }
        const result = await appUpdater.applyAppUpdate({ confirm: true });
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, Number(e && e.statusCode) || 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/vps/disk') {
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      try {
        const force = String(u.searchParams.get('force') || '') === '1';
        const now = Date.now();
        if (!force && _vpsDiskCache.disk && (now - _vpsDiskCache.at) < VPS_DISK_CACHE_TTL_MS) {
          sendJson(res, 200, { ok: true, cached: true, disk: _vpsDiskCache.disk, fetchedAt: new Date(_vpsDiskCache.at).toISOString() });
          return;
        }
        const wst = vpsWizard.loadState() || {};
        const readyNodes = loadNodes().filter((n) => n && n.enabled && String(n.sshHost || '').trim());
        const canRemote = Boolean(
          wst && bridge.wantsVpsConnection(wst.connection, wst.route)
          && (wst.stage === 'done' || isVpsNodeOperational(wst, readyNodes, bridge))
        );
        if (!canRemote) {
          sendJson(res, 200, { ok: false, skipped: true, error: 'VPS 未就绪，跳过磁盘探测' });
          return;
        }
        const r = await vpsWizard.runRemoteScript(envDesktop.buildVpsDiskProbeScript(), { timeoutMs: 12000 });
        const disk = parseTaggedJsonMarker(r.output || '', 'TAKT_VPS_DISK_JSON');
        if (!disk || typeof disk.totalMb !== 'number') {
          sendJson(res, 200, {
            ok: false,
            error: '未能解析磁盘探测结果',
            outputTail: String(r.output || '').slice(-400),
          });
          return;
        }
        _vpsDiskCache = { at: Date.now(), disk, error: null };
        sendJson(res, 200, { ok: true, cached: false, disk, fetchedAt: new Date(_vpsDiskCache.at).toISOString() });
      } catch (e) {
        sendJson(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/vps/disk-cleanup') {
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      try {
        const wst = vpsWizard.loadState() || {};
        const readyNodes = loadNodes().filter((n) => n && n.enabled && String(n.sshHost || '').trim());
        const canRemote = Boolean(
          wst && bridge.wantsVpsConnection(wst.connection, wst.route)
          && (wst.stage === 'done' || isVpsNodeOperational(wst, readyNodes, bridge))
        );
        if (!canRemote) {
          sendJson(res, 400, { ok: false, error: '尚未连接完成 VPS 节点，无法清理远端缓存。' });
          return;
        }
        if (!_vpsDiskCleanupInflight) {
          _vpsDiskCleanupInflight = (async () => {
            const r = await vpsWizard.runRemoteScript(envDesktop.buildVpsSafeCacheCleanupScript(), { timeoutMs: 120000, keepTail: true });
            const cleanup = parseTaggedJsonMarker(r.output || '', 'TAKT_VPS_DISK_CLEANUP_JSON');
            if (!cleanup) {
              return { ok: false, statusCode: 500, error: '清理已执行但未能解析结果', outputTail: String(r.output || '').slice(-800) };
            }
            _vpsDiskCache = {
              at: Date.now(),
              disk: {
                totalMb: Number(cleanup.totalMb) || 0,
                usedMb: Number(cleanup.usedMb) || 0,
                availMb: Number(cleanup.afterAvailMb) || 0,
                usePct: Number(cleanup.usePct) || 0,
              },
              error: null,
            };
            return { ok: true, cleanup, disk: _vpsDiskCache.disk, outputTail: String(r.output || '').slice(-600) };
          })().finally(() => {
            _vpsDiskCleanupInflight = null;
          });
        }
        const out = await _vpsDiskCleanupInflight;
        if (!out || !out.ok) {
          sendJson(res, (out && out.statusCode) || 500, out || { ok: false, error: '清理执行失败' });
          return;
        }
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/vps/disk-guard/status') {
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      try {
        const wst = vpsWizard.loadState() || {};
        const readyNodes = loadNodes().filter((n) => n && n.enabled && String(n.sshHost || '').trim());
        const canRemote = Boolean(
          wst && bridge.wantsVpsConnection(wst.connection, wst.route)
          && (wst.stage === 'done' || isVpsNodeOperational(wst, readyNodes, bridge))
        );
        if (!canRemote) {
          sendJson(res, 200, { ok: false, skipped: true, error: 'VPS 未配置或未完成连接' });
          return;
        }
        const r = await vpsWizard.runRemoteScript(envDesktop.buildVpsDiskGuardInspectScript(), { timeoutMs: 20000 });
        const status = parseTaggedJsonMarker(r.output || '', 'TAKT_VPS_DISK_GUARD_STATUS_JSON');
        if (!status || !status.disk) {
          sendJson(res, 200, {
            ok: false,
            error: '未能解析磁盘治理状态',
            outputTail: String(r.output || '').slice(-500),
          });
          return;
        }
        _vpsDiskCache = {
          at: Date.now(),
          disk: {
            totalMb: Number(status.disk.totalMb) || 0,
            usedMb: Number(status.disk.usedMb) || 0,
            availMb: Number(status.disk.availMb) || 0,
            usePct: Number(status.disk.usePct) || 0,
          },
          error: null,
        };
        sendJson(res, 200, { ok: true, status, disk: _vpsDiskCache.disk, fetchedAt: new Date(_vpsDiskCache.at).toISOString() });
      } catch (e) {
        sendJson(res, 200, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/vps/disk-guard/apply') {
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      try {
        const wst = vpsWizard.loadState() || {};
        const readyNodes = loadNodes().filter((n) => n && n.enabled && String(n.sshHost || '').trim());
        const canRemote = Boolean(
          wst && bridge.wantsVpsConnection(wst.connection, wst.route)
          && (wst.stage === 'done' || isVpsNodeOperational(wst, readyNodes, bridge))
        );
        if (!canRemote) {
          sendJson(res, 400, { ok: false, error: '尚未连接完成 VPS 节点，无法应用磁盘治理。' });
          return;
        }
        const body = await readJsonBody(req);
        const ALLOWED = new Set(['journald', 'logrotate', 'cron', 'pruneNow', 'all']);
        const rawActions = Array.isArray(body && body.actions) ? body.actions : ['all'];
        const actions = [...new Set(rawActions.map((a) => String(a || '').trim()).filter((a) => ALLOWED.has(a)))];
        if (!actions.length) {
          sendJson(res, 400, { ok: false, error: 'actions 仅允许 journald/logrotate/cron/pruneNow/all' });
          return;
        }
        const clampInt = (v, lo, hi, def) => {
          const n = Number.parseInt(v, 10);
          if (!Number.isFinite(n)) return def;
          return Math.min(hi, Math.max(lo, n));
        };
        const safeOpts = {
          actions,
          journalMaxMb: clampInt(body && body.journalMaxMb, 20, 500, 80),
          syslogMaxMb: clampInt(body && body.syslogMaxMb, 10, 200, 50),
          serviceLogMaxMb: clampInt(body && body.serviceLogMaxMb, 10, 200, 30),
          cronEnabled: body && body.cronEnabled === false ? false : true,
          cronHour: clampInt(body && body.cronHour, 0, 23, 4),
          cronMinute: clampInt(body && body.cronMinute, 0, 59, 15),
        };
        const r = await vpsWizard.runRemoteScript(envDesktop.buildVpsDiskGuardApplyScript(safeOpts), {
          timeoutMs: 90000,
          keepTail: true,
        });
        const result = parseTaggedJsonMarker(r.output || '', 'TAKT_VPS_DISK_GUARD_APPLY_JSON');
        if (!result) {
          sendJson(res, 500, {
            ok: false,
            error: '治理已执行但未能解析结果',
            outputTail: String(r.output || '').slice(-800),
          });
          return;
        }
        const stDisk = result.status && result.status.disk ? result.status.disk : null;
        _vpsDiskCache = {
          at: Date.now(),
          disk: {
            totalMb: Number(stDisk && stDisk.totalMb) || 0,
            usedMb: Number(stDisk && stDisk.usedMb) || 0,
            availMb: Number(result.afterAvailMb != null ? result.afterAvailMb : (stDisk && stDisk.availMb)) || 0,
            usePct: Number(stDisk && stDisk.usePct) || 0,
          },
          error: null,
        };
        sendJson(res, 200, {
          ok: true,
          result,
          disk: _vpsDiskCache.disk,
          outputTail: String(r.output || '').slice(-800),
        });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/updates/upgrade') {
      const envUpstream = require('./env-upstream');
      const envDesktop = require('./env-desktop');
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const body = await readJsonBody(req);
      const target = String((body && body.target) || 'all');
      const logs = [];
      try {
        const wst = vpsWizard.loadState() || {};
        const canRemote = isVpsReadyForOps(wst, bridge);
        const curSummary = envUpstream.getUpdatesSummary();

        if ((target === 'cloudcli' || target === 'all') && canRemote) {
          const cloudTool = (curSummary.tools || []).find((t) => t.id === 'cloudcli');
          if (target === 'cloudcli' || (cloudTool && cloudTool.hasUpdate)) {
            const r = await vpsWizard.runRemoteScript(envDesktop.buildCloudCliUpgradeScript(), { timeoutMs: 240000, keepTail: true });
            logs.push('[CloudCLI]\n' + String(r.output || '').slice(-1200));
            if (!r.ok && !/CLOUDCLI_UPGRADE_OK/.test(String(r.output || ''))) {
              throw new Error('CloudCLI 升级失败：' + String(r.output || '').slice(-400));
            }
          }
        } else if (target === 'cloudcli' && !canRemote) {
          throw new Error('尚未连接完成 VPS 节点，无法升级远端 CloudCLI。');
        }

        if ((target === 'claude' || target === 'all') && canRemote) {
          const claudeTool = (curSummary.tools || []).find((t) => t.id === 'claude-code');
          if (target === 'claude' || (claudeTool && claudeTool.hasUpdate)) {
            const r = await vpsWizard.runRemoteScript(envDesktop.buildClaudeCliUpgradeScript(), { timeoutMs: 180000, keepTail: true });
            logs.push('[Claude Code]\n' + String(r.output || '').slice(-1200));
            if (!r.ok && !/CLAUDE_UPGRADE_OK/.test(String(r.output || ''))) {
              throw new Error('Claude Code 升级失败：' + String(r.output || '').slice(-400));
            }
            try {
              require('./claude-models-filter').resetModelsCacheForTest();
              require('./vps-claude-auto-sync').getDefaultAutoSync({
                onModelsUpdated: (info) => {
                  try {
                    const plugin = aionuiPluginManager.getLoadedPlugin();
                    if (plugin && typeof plugin.notifyModelsUpdated === 'function') plugin.notifyModelsUpdated(info);
                  } catch { /* ignore */ }
                },
              }).checkAndSyncNow({ force: true, allowUpgrade: false }).catch(() => {});
            } catch { /* ignore post-upgrade model sync errors */ }
          }
        } else if (target === 'claude' && !canRemote) {
          throw new Error('尚未连接完成 VPS 节点，无法升级远端 Claude Code。');
        }

        if (target === 'rules' || target === 'all') {
          const ids = body && Array.isArray(body.ids) ? body.ids.map(String) : null;
          await envUpstream.syncRules(ids, { force: target === 'rules' });
          logs.push('[上游规则]\n已完成安全实践规则同步。');
        }

        let remoteExtra = null;
        if (canRemote && (target === 'cloudcli' || target === 'claude' || target === 'all')) {
          try {
            const probe = await vpsWizard.runRemoteScript(envDesktop.buildRemoteToolsInspectScript(), { timeoutMs: 20000 });
            const parsed = parseRemoteToolsJson(probe.output || '');
            if (parsed) remoteExtra = envUpstream.recordRemoteInstalled(parsed);
          } catch { /* ignore */ }
        }
        const overview = envUpstream.getUpdatesSummary(remoteExtra);
        sendJson(res, 200, { ok: true, target, logs, overview });
      } catch (e) {
        sendJson(res, 500, { ok: false, target, logs, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/upstream') {
      const envUpstream = require('./env-upstream');
      sendJson(res, 200, { ok: true, upstream: envUpstream.listStatus() });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/upstream/check') {
      const envUpstream = require('./env-upstream');
      try {
        const out = await envUpstream.checkUpdates();
        sendJson(res, 200, { ok: true, upstream: out });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/upstream/sync') {
      const envUpstream = require('./env-upstream');
      const body = await readJsonBody(req);
      try {
        const ids = body && Array.isArray(body.ids) ? body.ids.map(String) : null;
        const out = await envUpstream.syncRules(ids, { force: !!(body && body.force) });
        sendJson(res, 200, { ok: true, upstream: out });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/monitor/repair') {
      const envMonitor = require('./env-monitor');
      const body = await readJsonBody(req);
      try {
        const out = envMonitor.applyRepair(body || {});
        sendJson(res, 200, { ok: true, ...out });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/rescue/apply') {
      const envRescue = require('./env-rescue');
      const body = await readJsonBody(req);
      try {
        const out = envRescue.applyRescue(body || {});
        sendJson(res, 200, { ok: true, ...out });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/wizard/state') {
      sendJson(res, 200, { ok: true, wizard: vpsWizard.publicState(), execLocation: { model: 'vps', projectSource: 'windows', platform: cfg.PLATFORM } });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/ssh-config-hosts') {
      sendJson(res, 200, sshConfigParse.listHosts());
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/wizard/routes') {
      sendJson(res, 200, { ok: true, routes: vpsWizard.envRoutes.listRoutes() });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/connection-draft') {
      const body = await readJsonBody(req);
      const out = vpsWizard.saveConnectionDraft(body || {});
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/set-route') {
      const body = await readJsonBody(req);
      const out = vpsWizard.setRoute(body || {});
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/start') {
      const body = await readJsonBody(req);
      const out = await vpsWizard.startConnection(body || {});
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/test-connection') {
      const body = await readJsonBody(req);
      const out = await vpsWizard.testConnection(body || {});
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/confirm-fingerprint') {
      const body = await readJsonBody(req);
      const st = await vpsWizard.confirmFingerprint(body && body.sha256, {
        skip: !!(body && (body.skip || body.skipped)),
      });
      sendJson(res, 200, { ok: true, wizard: st });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/skip-fingerprint') {
      const st = await vpsWizard.skipFingerprint();
      sendJson(res, 200, { ok: true, wizard: st });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/preflight') {
      const out = await vpsWizard.runPreflight();
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/skip-preflight') {
      const out = await vpsWizard.skipPreflight();
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/skip-install') {
      const out = await vpsWizard.skipInstallToVerify();
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/confirm-plan') {
      const body = await readJsonBody(req);
      const st = await vpsWizard.confirmPlan(body && body.confirmToken);
      sendJson(res, 200, { ok: true, wizard: st });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/plan-options') {
      const body = await readJsonBody(req);
      const selected = Array.isArray(body && body.selectedOptionalIds) ? body.selectedOptionalIds : [];
      const out = vpsWizard.applyPlanOptions(selected.map(String));
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/firewall-preview') {
      const body = await readJsonBody(req);
      const out = vpsWizard.previewFirewall({
        adminNet: body && body.adminNet,
        sshPort: body && body.sshPort,
      });
      sendJson(res, 200, { ok: true, ...out, autoExecute: false });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/cancel') {
      const out = await vpsWizard.cancelWizard();
      sendJson(res, 200, { ok: true, wizard: out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/execute') {
      const out = await vpsWizard.executePlan();
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/verify') {
      const out = await vpsWizard.collectEvidence();
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/rollback') {
      const body = await readJsonBody(req);
      if (!(body && body.confirm === true)) {
        sendJson(res, 400, { ok: false, error: 'rollback requires confirm=true' });
        return;
      }
      const out = await vpsWizard.rollbackOwned();
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/reset') {
      const body = await readJsonBody(req);
      if (!(body && body.confirm === true)) {
        sendJson(res, 400, { ok: false, error: 'reset requires confirm=true' });
        return;
      }
      sendJson(res, 200, { ok: true, wizard: vpsWizard.resetWizardSoft() });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/wizard/finish') {
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        const out = finishWizardToWorkbench({ force: !!(body && body.force) });
        sendJson(res, 200, out);
      } catch (e) {
        sendJson(res, 400, {
          ok: false,
          error: vpsWizard.humanizeWizardError(e).message || String(e.message || e),
          code: e && e.code,
          next: vpsWizard.humanizeWizardError(e).next,
        });
      }
      return;
    }
    // --- Safe Code–aligned maintain APIs ---
    if (req.method === 'GET' && u.pathname === '/api/maintain/features') {
      const envSafecode = require('./env-safecode');
      sendJson(res, 200, {
        ok: true,
        features: envSafecode.featureCatalog(),
        antiBanHtml: envSafecode.antiBanGuideHtml(),
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/maintain/launch-hints') {
      const envSafecode = require('./env-safecode');
      const st = vpsWizard.loadState();
      const ep = resolveVpsSshEndpoint();
      const hints = envSafecode.buildSshLaunchHint({
        ...(st.connection || {}),
        host: ep.host || (st.connection && st.connection.host),
        user: ep.user || (st.connection && st.connection.user),
        port: ep.port || (st.connection && st.connection.port),
        identityFile: ep.identityFile || '',
      });
      const rdpProf = findMatchingLocalRdpFile(ep.host, ep.user);
      const tunnelActive = await probeTcpPort('127.0.0.1', 13389, 300);
      sendJson(res, 200, {
        ok: true,
        hints,
        connected: !!(st.connection && st.fingerprint && st.fingerprint.confirmed),
        rdpProfile: redactRdpProfile(rdpProf),
        rdpTunnel: {
          active: tunnelActive,
          managedPid: _rdpTunnel && _rdpTunnel.pid ? _rdpTunnel.pid : null,
          localPort: 13389,
        },
      });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/maintain/ip-policy/preview') {
      const envSafecode = require('./env-safecode');
      const body = await readJsonBody(req);
      const out = envSafecode.buildIpPolicyPreview(body || {});
      sendJson(res, 200, { ok: true, ...out });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/maintain/ip-policy/apply') {
      const envSafecode = require('./env-safecode');
      const body = await readJsonBody(req);
      if (!(body && body.riskAck === true)) {
        sendJson(res, 400, { ok: false, error: '出入口应用需要 riskAck=true（高风险确认）' });
        return;
      }
      const st = vpsWizard.loadState();
      if (!st.connection || !(st.fingerprint && st.fingerprint.confirmed)) {
        sendJson(res, 400, { ok: false, error: '请先完成 SSH 连接与指纹确认' });
        return;
      }
      const script = envSafecode.buildIpPolicyApplyScript(body || {});
      const out = await vpsWizard.runRemoteScript(script, { timeoutMs: 60000 });
      sendJson(res, 200, { ok: true, ...out, risk: 'C', note: '默认仅核对地址；未静默改 nft' });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/maintain/cloud-public/preview') {
      const envSafecode = require('./env-safecode');
      sendJson(res, 200, { ok: true, ...envSafecode.buildCloudPublicPreview() });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/maintain/host-control/plan') {
      const body = await readJsonBody(req);
      if (!(body && body.riskAck === true)) {
        sendJson(res, 400, { ok: false, error: '需要 riskAck=true' });
        return;
      }
      const alias = String((body && body.alias) || 'win').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'win';
      const plan = [
        '【本机远程控制 · 极高风险 · 云桥台不自动部署】',
        '1. 仅在你信任的 VPS / AI 上使用。',
        '2. 自行在本机启用 OpenSSH Server（需管理员），监听回环高位端口，勿对公网开放 22。',
        '3. 用专用受限密钥，别名建议：' + alias,
        '4. 把「从 VPS ssh 到本机」的命令交给 AI 前，再次确认风险。',
        '5. 停用：关掉本机 sshd 转发/隧道，并作废专用密钥。',
        '云桥台不会替你请求 UAC，也不会静默安装 OpenSSH。',
      ].join('\n');
      sendJson(res, 200, { ok: true, plan, risk: 'C' });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/maintain/codex-bridge/plan') {
      const body = await readJsonBody(req);
      if (!(body && body.riskAck === true)) {
        sendJson(res, 400, { ok: false, error: '需要 riskAck=true' });
        return;
      }
      const model = String((body && body.model) || 'sonnet').slice(0, 80);
      const port = Math.min(65535, Math.max(1024, Number(body && body.port) || 18797));
      const st = vpsWizard.loadState();
      const envSafecode = require('./env-safecode');
      const hints = envSafecode.buildSshLaunchHint(st.connection || {});
      const plan = [
        '【Codex ↔ Claude 桥 · 第三方思路 · 非官方】',
        '前提：远端已安装并本人登录 Claude Code；本机有 Codex / CC Switch。',
        '模型偏好：' + model,
        '建议本机监听端口：' + port,
        'SSH：' + hints.sshCmd,
        '请使用你信任的第三方适配器；云桥台不内嵌、不自动启动桥接进程。',
        '停止时关闭本机入口并撤销临时密钥。',
      ].join('\n');
      sendJson(res, 200, { ok: true, plan, risk: 'B' });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/api/project/detect') {
      const body = await readJsonBody(req);
      const dir = String((body && body.dir) || '').trim();
      if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        sendJson(res, 400, { ok: false, error: 'provide an existing local project directory' });
        return;
      }
      const entries = fs.readdirSync(dir);
      const lower = new Set(entries.map((e) => e.toLowerCase()));
      const signals = [];
      if (lower.has('projectsettings') || (lower.has('assets') && lower.has('packages'))) signals.push('unity');
      if (entries.some((e) => /\.godot$/i.test(e)) || lower.has('project.godot')) signals.push('godot');
      if (lower.has('package.json')) signals.push('node');
      const unique = [...new Set(signals)];
      sendJson(res, 200, {
        ok: true,
        dir,
        kinds: unique,
        ambiguous: unique.filter((k) => k === 'unity' || k === 'godot').length > 1,
        needsConfirm: unique.filter((k) => k === 'unity' || k === 'godot').length !== 1,
        execLocation: { projectSource: 'windows', model: 'vps' },
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/platform') {
      sendJson(res, 200, {
        ok: true,
        platform: cfg.PLATFORM,
        taktHome: BASE_TAKT_DIR,
        ports: { ui: PORT, mcp: cfg.MCP_PORT },
        mcpTokenRequired: cfg.requireMcpToken(),
        ssh: platform.findSsh(),
        execLocation: { model: 'vps', projectSource: 'windows', engines: 'windows' },
        // LAYOUT-20261118- prefix accepted by shells; exact tag for stale-node soft restart.
        uiAssetsVersion: 'LAYOUT-20261118-redesign-v3',
        assetProto: 1,
        wizardAppPath: '/wizard-app.js',
        wizard: vpsWizard.publicState(),
        chatsRoot: claudeChatsMount.getChatsRoot(),
        defaultWorkDir: LOCAL_WORK_DIR,
      });
      return;
    }

    // Daily dashboard aggregate: wizard stage + nodes + paths + CloudCLI (loopback only).
    if (req.method === 'GET' && u.pathname === '/api/dashboard') {
      maybeHealWizardNodeBind();
      const prefs = uiPrefs.load();
      const wiz = vpsWizard.publicState();
      const nodes = loadNodes();
      const readyNodes = nodes.filter((n) => n && n.enabled && String(n.sshHost || '').trim());
      const primary = readyNodes[0] || nodes.find((n) => n && n.enabled) || nodes[0] || null;
      let cloudcli = { up: false };
      let wizFull = {};
      let wizConn = {};
      let wizRoute = null;
      let bridgeMod = null;
      try {
        bridgeMod = require('../integrations/cloudcli/cloudcli-bridge');
        const envDesktop = require('./env-desktop');
        try {
          wizFull = vpsWizard.loadState() || {};
          wizConn = wizFull.connection || {};
          wizRoute = wizFull.route || null;
        } catch { wizFull = {}; wizConn = {}; wizRoute = null; }
        const hints = envDesktop.buildSshForwardHint(wizConn);
        cloudcli = await bridgeMod.status({ ...hints, connection: wizConn, route: wizRoute });
      } catch (e) {
        cloudcli = { up: false, error: e && e.message ? e.message : String(e) };
      }
      const stage = (wiz && wiz.stage) || 'idle';
      const configured = isVpsNodeOperational(wizFull, readyNodes, bridgeMod);
      const defaultWork = (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
      const projectsList = uiPrefs.normalizeProjects(prefs.projects, prefs.workDir || defaultWork, prefs.extraDirs || []);
      const activeProj = projectsList.find((p) => p.id === prefs.activeProjectId) || projectsList[0] || null;
      const dashWorkDir = (activeProj && activeProj.mainDir) || prefs.workDir || defaultWork;
      const dashSubDirs = (activeProj && activeProj.subDirs) || prefs.extraDirs || [];
      const dashRemoteWorkDir = (activeProj && activeProj.remoteDir) || (primary && primary.remoteWorkDir) || '';
      let dashLinkSync = { ok: false, entries: [], linkedCount: 0, linksDir: null };
      try { dashLinkSync = uiPrefs.syncAllProjectsLinks(prefs, defaultWork).active; } catch (_e) { /* ignore */ }
      const dashExtraEntries = (dashLinkSync.entries && dashLinkSync.entries.length)
        ? dashLinkSync.entries
        : uiPrefs.describeExtraDirs(dashSubDirs, dashWorkDir);
      const remoteMeta = (cloudcli && cloudcli.remoteMeta) || lastRemoteCloudcliMeta || null;
      const onboardMeta = (cloudcli && cloudcli.cloudOnboarding) || (remoteMeta && remoteMeta.onboarding) || null;
      const projSyncMeta = (cloudcli && cloudcli.cloudProjectsSync) || (remoteMeta && remoteMeta.projectsSync) || null;
      const egressIp = (wiz && wiz.evidence && wiz.evidence.checks && wiz.evidence.checks.egressIp && wiz.evidence.checks.egressIp.ip) || null;
      const claudeAuthed = Boolean(
        (onboardMeta && onboardMeta.claudeCredentials)
        || (wiz && wiz.evidence && wiz.evidence.checks && wiz.evidence.checks.claudeAuth && wiz.evidence.checks.claudeAuth.ok)
      );
      let updatesSummary = null;
      try {
        const envUpstream = require('./env-upstream');
        updatesSummary = envUpstream.getUpdatesSummary({
          claudeCode: (onboardMeta && onboardMeta.claudeVersion) || null,
        });
      } catch (_e) { /* ignore */ }
      sendJson(res, 200, {
        ok: true,
        configured,
        stage,
        accessOk: readyNodes.length > 0,
        locale: uiPrefs.normalizeLocale(prefs.locale),
        wizard: wiz,
        prefs,
        projects: projectsList,
        activeProjectId: (activeProj && activeProj.id) || prefs.activeProjectId || 'proj_default',
        activeProject: activeProj,
        updatesSummary,
        paths: {
          taktHome: BASE_TAKT_DIR,
          workDir: dashWorkDir,
          chatsDir: claudeChatsMount.getChatsRoot(),
          remoteWorkDir: dashRemoteWorkDir,
          extraDirs: uiPrefs.normalizeExtraDirs(dashSubDirs),
          extraDirEntries: dashExtraEntries,
          linksDir: dashLinkSync.linksDir || null,
          addDir: uiPrefs.resolveAddDirs(dashSubDirs, {
            forRemote: true,
            localWorkDir: dashWorkDir,
            remoteWorkDir: dashRemoteWorkDir,
          }),
        },
        primaryNode: primary
          ? {
              id: primary.id,
              name: primary.name,
              badge: primary.badge,
              sshHost: primary.sshHost,
              localWorkDir: primary.localWorkDir,
              remoteWorkDir: primary.remoteWorkDir,
              enabled: primary.enabled,
            }
          : null,
        nodes: nodes.map((n) => ({
          id: n.id,
          name: n.name,
          badge: n.badge,
          sshHost: n.sshHost,
          enabled: n.enabled,
          localWorkDir: n.localWorkDir,
          remoteWorkDir: n.remoteWorkDir,
          online: !!n.online,
        })),
        cloudcli: {
          up: !!(cloudcli && cloudcli.up),
          url: (cloudcli && cloudcli.url) || 'http://127.0.0.1:3001/',
          localPort: (cloudcli && cloudcli.localPort) || null,
          remotePort: (cloudcli && cloudcli.remotePort) || null,
          mode: (cloudcli && cloudcli.mode) || null,
          modeLabel: (cloudcli && cloudcli.modeLabel) || null,
          vpsConfigured: !!(cloudcli && cloudcli.vpsConfigured),
          tunnelActive: !!(cloudcli && cloudcli.tunnelActive),
          staleLocalOnVps: !!(cloudcli && cloudcli.staleLocalOnVps),
          error: (cloudcli && (cloudcli.error || cloudcli.lastStartError)) || null,
          needsSetup: cloudcli && cloudcli.needsSetup,
          isAuthenticated: cloudcli && cloudcli.isAuthenticated,
          authNeeded: cloudcli && cloudcli.authNeeded,
          authGuide: (cloudcli && cloudcli.authGuide) || null,
          cloudOnboarding: onboardMeta,
          cloudProjectsSync: projSyncMeta,
          note: (cloudcli && cloudcli.note) || null,
        },
        vpsSummary: {
          user: (wizConn && wizConn.user) || (primary && primary.sshUser) || null,
          host: (wizConn && wizConn.host) || (primary && primary.hostName) || null,
          port: (wizConn && wizConn.port) || (primary && primary.sshPort) || 22,
          egressIp,
          claudeAuthed,
          claudeVersion: (onboardMeta && onboardMeta.claudeVersion)
            || (updatesSummary && updatesSummary.tools && updatesSummary.tools[0] && updatesSummary.tools[0].installed)
            || null,
          claudeTheme: (onboardMeta && onboardMeta.claudeTheme) || null,
          remotePort: (cloudcli && cloudcli.remotePort) || (remoteMeta && remoteMeta.remotePort) || 3101,
          localPort: (cloudcli && cloudcli.localPort) || 3001,
          onboardingReady: Boolean(onboardMeta && onboardMeta.trigger === 'created'),
          syncedProjectsCount: (projSyncMeta && Number(projSyncMeta.activeTotal || projSyncMeta.synced)) || 0,
          syncedProjectPaths: (projSyncMeta && Array.isArray(projSyncMeta.paths)) ? projSyncMeta.paths : [],
        },
        uiAssetsVersion: 'LAYOUT-20261118-redesign-v3',
        privacyShield: {
          enabled: true,
          virtualPaths: ['/workspace', '/extra/<alias>', '/chats'],
          sanitize: true,
          safeToolWhitelist: true,
          note: 'VPS Claude 仅见虚拟路径与脱敏输出；本机盘符/用户名/主机名/时区/公网 IP 不回传。',
        },
        chatsSync: {
          chatsDir: claudeChatsMount.getChatsRoot(),
          sessionCount: countLocalChatSessionsSafe(),
          lastSyncAt: _chatsSyncLastAt ? new Date(_chatsSyncLastAt).toISOString() : null,
          note: '聊天记录仅存本机；可通过设置页「同步历史对话」增量归档 VPS ~/.claude/projects。',
        },
        // Pure in-memory attach — never blocks first paint on remote OAuth probe
        claudeUsage: claudeUsage.peekCachedUsage(),
      });
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/claude/usage') {
      const force = u.searchParams.get('force') === '1' || u.searchParams.get('force') === 'true'
        || u.searchParams.get('refresh') === '1' || u.searchParams.get('refresh') === 'true';
      try {
        const result = await claudeUsage.fetchClaudeUsage(
          {
            vpsWizard,
            getChatsRoot: () => claudeChatsMount.getChatsRoot(),
          },
          { force }
        );
        sendJson(res, 200, result);
      } catch (e) {
        sendJson(res, 500, {
          ok: false,
          source: 'error',
          cached: false,
          fetchedAt: new Date().toISOString(),
          cooldownRemainingSec: 0,
          oauthNote: e && e.message ? e.message : String(e),
          account: null,
          windows: {},
          tokens: null,
        });
      }
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/claude/reset-browser/status') {
      try {
        const st = { ...vpsSafeBrowser.getStatus({ vpsWizard }), canLaunchOnHost: true, remoteBlocked: false };
        const cached = claudeUsage.peekCachedUsage();
        st.resetCard = claudeUsage.normalizeResetCard(cached && cached.resetCard);
        sendJson(res, 200, st);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    if (
      (req.method === 'GET' || req.method === 'POST')
      && (u.pathname === '/api/claude/reset-browser/check-cards'
        || u.pathname === '/api/claude/reset-cards')
    ) {
      let body = {};
      if (req.method === 'POST') {
        try { body = await readJsonBody(req); } catch { body = {}; }
      }
      const mode = String((body && body.mode) || u.searchParams.get('mode') || 'api').toLowerCase();
      try {
        const r = await vpsSafeBrowser.checkResetCards({
          vpsWizard,
          force: true,
          mode: mode === 'browser' ? 'browser' : 'api',
          getChatsRoot: () => claudeChatsMount.getChatsRoot(),
        });
        sendJson(res, r && r.ok === false ? 502 : 200, r);
      } catch (e) {
        sendJson(res, 500, {
          ok: false,
          resetCard: claudeUsage.emptyResetCard(e && e.message ? e.message : String(e)),
          error: e && e.message ? e.message : String(e),
        });
      }
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/claude/reset-browser/open') {
      const body = await readJsonBody(req);
      try {
        const action = String((body && body.action) || 'inspect').toLowerCase();
        const r = await vpsSafeBrowser.openResetUsageBrowser({
          dryRun: !!(body && body.dryRun === true),
          vpsWizard,
          action,
        });
        const status = r && r.ok === false ? (r.gated ? 403 : 502) : 200;
        sendJson(res, status, r);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/claude/reset-browser/stop') {
      sendJson(res, 200, vpsSafeBrowser.stopSocksTunnel());
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/ui-prefs') {
      const prefs = uiPrefs.load();
      const nodes = loadNodes();
      const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
        || nodes.find((n) => n && n.enabled)
        || nodes[0]
        || null;
      const fallbackWork = (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
      const projectsList = uiPrefs.normalizeProjects(prefs.projects, prefs.workDir || fallbackWork, prefs.extraDirs || []);
      const activeProj = projectsList.find((p) => p.id === prefs.activeProjectId) || projectsList[0] || null;
      const workDir = (activeProj && activeProj.mainDir) || prefs.workDir || fallbackWork;
      const activeExtra = (activeProj && activeProj.subDirs) || prefs.extraDirs || [];
      const remoteWorkDir = (activeProj && activeProj.remoteDir) || (primary && primary.remoteWorkDir) || '';
      // Keep _extra_dirs junctions & .claude/settings.local.json fresh for all projects.
      let linkSync = { ok: false, entries: [], linkedCount: 0, linksDir: null };
      let allLinks = { active: linkSync, projects: [] };
      try {
        allLinks = uiPrefs.syncAllProjectsLinks({ ...prefs, projects: projectsList }, fallbackWork);
        linkSync = allLinks.active || linkSync;
      } catch (_e) { /* ignore */ }
      const addDir = uiPrefs.resolveAddDirs(activeExtra, {
        forRemote: true,
        localWorkDir: workDir,
        remoteWorkDir,
      });
      const rawExtraDirEntries = (linkSync.entries && linkSync.entries.length)
        ? linkSync.entries
        : uiPrefs.describeExtraDirs(activeExtra, workDir);
      const rawProjRootEntries = uiPrefs.describeProjectRoots(prefs.projectRoots || []);
      const enrichedPaths = enrichUiPathsWithMounts(prefs, rawExtraDirEntries, rawProjRootEntries);
      sendJson(res, 200, {
        ok: true,
        locale: uiPrefs.normalizeLocale(prefs.locale),
        prefs,
        projects: projectsList,
        projectRoots: uiPrefs.normalizeProjectRoots(prefs.projectRoots || []),
        projectRootEntries: enrichedPaths.projectRootEntries,
        activeProjectId: (activeProj && activeProj.id) || prefs.activeProjectId || 'proj_default',
        projectLinkSyncs: allLinks.projects || [],
        chatsRoot: claudeChatsMount.getChatsRoot(),
        workDir,
        linksDir: linkSync.linksDir || null,
        extraDirEntries: enrichedPaths.extraDirEntries,
        linkSync: {
          ok: !!linkSync.ok,
          linkedCount: linkSync.linkedCount || 0,
          linksDir: linkSync.linksDir || null,
          error: linkSync.error || null,
        },
        addDir,
      });
      return;
    }

    // Probe one absolute path: exists + planned _extra_dirs alias (settings live badge).
    if (req.method === 'GET' && u.pathname === '/api/local-path-info') {
      const raw = uiPrefs.stripPathQuotes(u.searchParams.get('path') || '');
      const resolved = uiPrefs.normalizeOnePath(raw);
      if (!resolved) {
        sendJson(res, 400, { ok: false, error: '需要本机绝对路径' });
        return;
      }
      const prefs = uiPrefs.load();
      const nodes = loadNodes();
      const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
        || nodes.find((n) => n && n.enabled)
        || nodes[0]
        || null;
      const baseOverride = uiPrefs.normalizeOnePath(u.searchParams.get('workDir') || '');
      const workDir = baseOverride || prefs.workDir || (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
      const described = uiPrefs.describeExtraDirs([resolved], workDir)[0] || {
        path: resolved,
        exists: false,
        alias: null,
        linkRel: null,
        linkPath: null,
      };
      sendJson(res, 200, {
        ok: true,
        path: described.path,
        exists: !!described.exists,
        alias: described.alias,
        linkRel: described.linkRel,
        linkPath: described.linkPath,
        workDir,
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/ui-prefs') {
      const body = await readJsonBody(req);
      const next = {};
      if (typeof body.workDir === 'string') next.workDir = uiPrefs.stripPathQuotes(body.workDir);
      if (typeof body.chatsDir === 'string') next.chatsDir = uiPrefs.stripPathQuotes(body.chatsDir);
      if (Object.prototype.hasOwnProperty.call(body || {}, 'locale')) {
        next.locale = uiPrefs.normalizeLocale(body.locale);
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, 'closeAction')) {
        next.closeAction = uiPrefs.normalizeCloseAction(body.closeAction);
      }
      if (typeof body.activeProjectId === 'string' && body.activeProjectId.trim()) {
        next.activeProjectId = body.activeProjectId.trim();
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, 'projects')) {
        if (!Array.isArray(body.projects)) {
          sendJson(res, 400, { ok: false, error: 'projects 必须是数组' });
          return;
        }
        const validatedProjects = [];
        for (let i = 0; i < body.projects.length; i++) {
          const item = body.projects[i] || {};
          const rawMain = uiPrefs.stripPathQuotes(item.mainDir || '');
          let mainResolved = '';
          if (rawMain) {
            if (!platform.pathLooksLocal(rawMain)) {
              sendJson(res, 400, { ok: false, error: `项目「${item.name || i + 1}」的主目录必须是本机绝对路径：` + rawMain });
              return;
            }
            mainResolved = path.resolve(rawMain);
            try { fs.mkdirSync(mainResolved, { recursive: true }); } catch (_e) { /* ignore */ }
          }
          const rawSubs = Array.isArray(item.subDirs) ? item.subDirs : [];
          const normalizedSubs = uiPrefs.normalizeExtraDirs(rawSubs);
          for (const d of normalizedSubs) {
            if (!platform.pathLooksLocal(d)) {
              sendJson(res, 400, { ok: false, error: '关联子目录必须是本机绝对路径（VPS 远端路径请用节点 remoteWorkDir）：' + d });
              return;
            }
          }
          const rawNonEmpty = rawSubs.map((x) => uiPrefs.stripPathQuotes(String(x || ''))).filter(Boolean);
          if (rawNonEmpty.length && normalizedSubs.length < rawNonEmpty.length) {
            const bad = rawNonEmpty.filter((x) => !uiPrefs.looksAbsolute(x));
            if (bad.length) {
              sendJson(res, 400, { ok: false, error: '关联子目录必须是本机绝对路径：' + bad[0] });
              return;
            }
          }
          validatedProjects.push({
            id: item.id,
            name: item.name,
            mainDir: mainResolved,
            remoteDir: item.remoteDir || '',
            subDirs: normalizedSubs,
          });
        }
        next.projects = uiPrefs.normalizeProjects(validatedProjects, '', []);
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, 'extraDirs')) {
        if (!Array.isArray(body.extraDirs)) {
          sendJson(res, 400, { ok: false, error: 'extraDirs 必须是字符串数组' });
          return;
        }
        const normalized = uiPrefs.normalizeExtraDirs(body.extraDirs);
        for (const d of normalized) {
          // Local mode / Windows shell: extra dirs must be local absolute paths (not remote VPS paths)
          if (!platform.pathLooksLocal(d)) {
            sendJson(res, 400, { ok: false, error: '附加目录必须是本机绝对路径（VPS 远端路径请用节点 remoteWorkDir）：' + d });
            return;
          }
        }
        const rawNonEmpty = body.extraDirs
          .map((x) => uiPrefs.stripPathQuotes(String(x || '')))
          .filter(Boolean);
        if (rawNonEmpty.length && normalized.length < rawNonEmpty.length) {
          const bad = rawNonEmpty.filter((x) => !uiPrefs.looksAbsolute(x));
          if (bad.length) {
            sendJson(res, 400, { ok: false, error: '附加目录必须是本机绝对路径：' + bad[0] });
            return;
          }
        }
        next.extraDirs = normalized;
      }
      if (Object.prototype.hasOwnProperty.call(body || {}, 'projectRoots')) {
        if (!Array.isArray(body.projectRoots)) {
          sendJson(res, 400, { ok: false, error: 'projectRoots 必须是字符串数组' });
          return;
        }
        const rawNonEmpty = body.projectRoots
          .map((x) => uiPrefs.stripPathQuotes(String((x && typeof x === 'object' ? (x.path || x.dir) : x) || '')))
          .filter(Boolean);
        for (const d of rawNonEmpty) {
          if (!platform.pathLooksLocal(d) || !uiPrefs.looksAbsolute(d)) {
            sendJson(res, 400, { ok: false, error: '项目总目录必须是本机绝对路径：' + d });
            return;
          }
          const resolved = uiPrefs.normalizeOnePath(d) || path.resolve(d);
          if (/^[A-Za-z]:[\\/]?$/.test(resolved) || resolved === '/' || /^\\\\[^\\]+\\[^\\]+[\\/]?$/.test(resolved)) {
            sendJson(res, 400, { ok: false, error: '不能直接将整盘根目录设为项目总目录：' + d });
            return;
          }
          const sens = acpBridge.isSensitiveMountPath(resolved);
          if (sens && sens.blocked) {
            sendJson(res, 400, { ok: false, error: `禁止将系统/敏感目录（${sens.reason}）设为项目总目录：` + d });
            return;
          }
        }
        next.projectRoots = uiPrefs.normalizeProjectRoots(rawNonEmpty);
      }

      if (next.chatsDir) {
        try {
          claudeChatsMount.setChatsRoot(next.chatsDir);
          next.chatsDir = claudeChatsMount.getChatsRoot();
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e && e.message ? e.message : String(e) });
          return;
        }
      }

      if (next.workDir) {
        if (!platform.pathLooksLocal(next.workDir)) {
          sendJson(res, 400, { ok: false, error: '工作目录必须是本机绝对路径' });
          return;
        }
        next.workDir = path.resolve(next.workDir);
        try { fs.mkdirSync(next.workDir, { recursive: true }); } catch (_e) { /* ignore */ }
      }

      const prefs = uiPrefs.save(next);
      const nodes = loadNodes();
      const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
        || nodes.find((n) => n && n.enabled)
        || nodes[0]
        || null;
      const effectiveActiveWork = prefs.workDir || next.workDir;
      if (effectiveActiveWork && primary && primary.localWorkDir !== effectiveActiveWork && platform.pathLooksLocal(effectiveActiveWork)) {
        primary.localWorkDir = path.resolve(effectiveActiveWork);
        primary.localWorkAlias = path.basename(primary.localWorkDir).replace(/[^a-zA-Z0-9_-]+/g, '') || primary.localWorkAlias || 'work';
        saveNodes(nodes);
      }

      const workDir = prefs.workDir || (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
      const remoteWorkDir = (primary && primary.remoteWorkDir) || '';
      const extraDirs = uiPrefs.normalizeExtraDirs(prefs.extraDirs || []);
      const allLinks = uiPrefs.syncAllProjectsLinks(prefs, workDir);
      const linkSync = (allLinks && allLinks.active && allLinks.active.linksDir)
        ? allLinks.active
        : uiPrefs.syncExtraDirLinks(extraDirs, workDir);
      const addDir = uiPrefs.resolveAddDirs(extraDirs, {
        forRemote: true,
        localWorkDir: workDir,
        remoteWorkDir,
      });
      const rawPostExtraEntries = linkSync.entries && linkSync.entries.length
        ? linkSync.entries
        : uiPrefs.describeExtraDirs(extraDirs, workDir);
      const enrichedPostPaths = enrichUiPathsWithMounts(
        prefs,
        rawPostExtraEntries,
        uiPrefs.describeProjectRoots(prefs.projectRoots || [])
      );
      const extraDirEntries = enrichedPostPaths.extraDirEntries;
      const linked = {
        workDir,
        chatsDir: claudeChatsMount.getChatsRoot(),
        remoteWorkDir,
        extraDirs,
        extraDirEntries,
        linksDir: linkSync.linksDir || null,
        addDir,
      };
      try {
        const bridge = require('../integrations/cloudcli/cloudcli-bridge');
        bridge.writeWorkdirHint({
          workDir: linked.workDir,
          chatsDir: linked.chatsDir,
          remoteWorkDir: linked.remoteWorkDir,
          extraDirs,
          extraDirEntries,
          linksDir: linked.linksDir,
          addDirShell: addDir.shell,
          remoteExtraMap: addDir.remoteExtraMap,
          projects: prefs.projects || [],
          activeProjectId: prefs.activeProjectId || 'proj_default',
        });
      } catch (_e) { /* ignore */ }
      try {
        require('../mcp-server/privacy-shield').invalidateRootsCache();
      } catch (_e) { /* ignore */ }
      try {
        const sshHost = resolveActiveSshHost();
        if (sshHost) acpBridge.syncSandboxConfig({ sshHost, prefs, includeAionUiWorkspaces: true });
      } catch (_e) { /* ignore */ }

      // Scheme A: one guide sync only (debounced) when project paths / active project change
      if (
        Object.prototype.hasOwnProperty.call(body || {}, 'projects') ||
        Object.prototype.hasOwnProperty.call(body || {}, 'projectRoots') ||
        Object.prototype.hasOwnProperty.call(body || {}, 'activeProjectId') ||
        Object.prototype.hasOwnProperty.call(body || {}, 'workDir') ||
        Object.prototype.hasOwnProperty.call(body || {}, 'extraDirs')
      ) {
        syncLocalMcpGuideOnlyOnVpsAsync().catch(() => {});
      }

      let cloudcliProjectsSync = null;
      if (body && body.awaitRemoteSync === true) {
        try {
          const wst = vpsWizard.loadState() || {};
          const bridge = require('../integrations/cloudcli/cloudcli-bridge');
          const envDesktop = require('./env-desktop');
          if (isVpsReadyForOps(wst, bridge)) {
            const projects = buildDesiredRemoteProjects({ conn: wst.connection, remoteWorkDir, addDir, prefs, workDir });
            const r = await vpsWizard.runRemoteScript(envDesktop.buildCloudCliProjectsSyncScript({ projects }), { timeoutMs: 25000 });
            cloudcliProjectsSync = parseCloudProjects(r.output || '') || { ok: !!r.ok, synced: projects.length, paths: projects.map((p) => p.path) };
            lastRemoteCloudcliMeta = {
              ...(lastRemoteCloudcliMeta || { remotePort: envDesktop.TAKT_REMOTE_CLOUDCLI_PORT || 3101 }),
              projectsSync: cloudcliProjectsSync,
              desiredProjects: projects,
              updatedAt: new Date().toISOString(),
            };
          }
        } catch (syncErr) {
          cloudcliProjectsSync = { ok: false, error: syncErr && syncErr.message ? syncErr.message : String(syncErr) };
        }
      }
      const projCount = (prefs.projects && prefs.projects.length) || 1;
      sendJson(res, 200, {
        ok: true,
        locale: uiPrefs.normalizeLocale(prefs.locale),
        prefs,
        projects: prefs.projects || [],
        projectRoots: uiPrefs.normalizeProjectRoots(prefs.projectRoots || []),
        projectRootEntries: enrichedPostPaths.projectRootEntries,
        activeProjectId: prefs.activeProjectId || 'proj_default',
        projectLinkSyncs: allLinks.projects || [],
        paths: linked,
        addDir,
        linkSync: {
          ok: !!linkSync.ok,
          linkedCount: linkSync.linkedCount || 0,
          linksDir: linkSync.linksDir || null,
          error: linkSync.error || null,
        },
        cloudcliWorkdirHint: linked,
        cloudcliProjectsSync,
        note: (next.chatsDir && !next.projects && !next.workDir && !Object.prototype.hasOwnProperty.call(next, 'extraDirs'))
          ? '聊天记录目录已保存（独立于项目目录；若已挂载可重新挂载刷新）。'
          : ((next.chatsDir ? '聊天目录已更新；' : '') +
            `已保存 ${projCount} 个项目目录并写入 .claude/settings.local.json 跨目录授权` +
            (extraDirs.length ? `（当前激活项目已映射 ${linkSync.linkedCount || 0} 个子目录到 _extra_dirs）` : '') +
            (cloudcliProjectsSync && cloudcliProjectsSync.ok
              ? `；已同步 ${cloudcliProjectsSync.synced || 0} 个项目到远端工作台。`
              : '。')),
      });
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/system/auto-start') {
      const st = autoStart.getAutoStartStatus();
      const pref = uiPrefs.normalizeAutoStart(uiPrefs.load().autoStart);
      sendJson(res, 200, {
        ...st,
        startMinimized: st.enabled ? st.startMinimized : pref.startMinimized,
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/system/auto-start') {
      const body = await readJsonBody(req);
      if (typeof (body && body.enabled) !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' });
        return;
      }
      const startMinimized = body.startMinimized !== false;
      const st = autoStart.setAutoStart({ enabled: body.enabled, startMinimized });
      if (!st || !st.ok) {
        sendJson(res, 400, { ok: false, error: (st && st.error) || '设置开机自动启动失败', ...st });
        return;
      }
      uiPrefs.save({
        autoStart: {
          enabled: st.enabled,
          startMinimized,
        },
      });
      sendJson(res, 200, {
        ...st,
        startMinimized: st.enabled ? st.startMinimized : startMinimized,
        note: st.enabled
          ? (st.startMinimized ? '已开启开机自动启动（登录时静默收进系统托盘）' : '已开启开机自动启动')
          : '已关闭开机自动启动',
      });
      return;
    }

    // Claude --add-dir flags for DockTerm / tooling (single dialog cross-dir).
    if (req.method === 'GET' && u.pathname === '/api/claude-add-dirs') {
      const prefs = uiPrefs.load();
      const nodes = loadNodes();
      const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
        || nodes.find((n) => n && n.enabled)
        || nodes[0]
        || null;
      const workDir = prefs.workDir || (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
      const remoteWorkDir = (primary && primary.remoteWorkDir) || '';
      // Refresh local junctions + .claude/settings.local.json so CloudCLI workDir view stays current
      try { uiPrefs.syncAllProjectsLinks(prefs, workDir); } catch (_e) { /* ignore */ }
      const addDir = uiPrefs.resolveAddDirs(prefs.extraDirs || [], {
        forRemote: true,
        localWorkDir: workDir,
        remoteWorkDir,
      });
      sendJson(res, 200, {
        ok: true,
        extraDirs: addDir.localDirs,
        extraDirEntries: uiPrefs.describeExtraDirs(prefs.extraDirs || [], workDir),
        addDir,
        workDir,
      });
      return;
    }

function runPowerShellDialogAsync(psLines, timeoutMs = 180000) {
  if (psDialogInFlight) {
    return Promise.resolve({ code: 0, stdout: '"__CANCELLED__"', stderr: '', timedOut: false, busy: true });
  }
  psDialogInFlight = true;
  return new Promise((resolve, reject) => {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      'Add-Type -AssemblyName System.Drawing | Out-Null',
      '[System.Windows.Forms.Application]::EnableVisualStyles()',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.ShowInTaskbar = $false',
      '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
      '$owner.Opacity = 0',
      '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
      '$owner.Size = New-Object System.Drawing.Size(1, 1)',
      '$owner.Show()',
      '$owner.Activate()',
      'try {',
      ...psLines,
      '} finally {',
      '  try { $owner.Close(); $owner.Dispose() } catch {}',
      '}',
    ].filter(Boolean).join('\r\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      clearTimeout(timer);
      psDialogInFlight = false;
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      psDialogInFlight = false;
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

    // Native folder picker (Windows FolderBrowserDialog via async PowerShell). Loopback only.
    if (req.method === 'POST' && u.pathname === '/api/pick-folder') {
      if (process.platform !== 'win32') {
        sendJson(res, 501, { ok: false, error: '目录选择器仅支持 Windows', cancelled: false });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      // Self-check / CI: probe route without opening a modal dialog
      if (body && (body.probe === true || body.dryRun === true)) {
        sendJson(res, 200, {
          ok: true,
          probe: true,
          platform: 'win32',
          note: 'FolderBrowserDialog available; pass without probe to open UI',
        });
        return;
      }
      const title = String((body && body.title) || '选择文件夹').slice(0, 80).replace(/'/g, "''");
      let initial = uiPrefs.stripPathQuotes((body && (body.initialDir || body.initial)) || '');
      if (initial && platform.pathLooksLocal(initial)) {
        try { initial = path.resolve(initial); } catch { initial = ''; }
      } else {
        initial = '';
      }
      const initEsc = String(initial || '').replace(/'/g, "''");
      const psLines = [
        '  $f = New-Object System.Windows.Forms.FolderBrowserDialog',
        `  $f.Description = '${title}'`,
        '  $f.ShowNewFolderButton = $true',
        initEsc ? `  if (Test-Path -LiteralPath '${initEsc}') { $f.SelectedPath = '${initEsc}' }` : '',
        '  $r = $f.ShowDialog($owner)',
        '  if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $f.SelectedPath) {',
        '    [Console]::Out.Write(($f.SelectedPath | ConvertTo-Json -Compress))',
        '  } else {',
        '    [Console]::Out.Write(\'"__CANCELLED__"\')',
        '  }',
      ];
      try {
        const r = await runPowerShellDialogAsync(psLines, 180000);
        if (r.timedOut) {
          sendJson(res, 408, { ok: false, error: '选择目录超时', cancelled: true });
          return;
        }
        const rawOut = String(r.stdout || '').trim();
        let picked = '';
        try { picked = JSON.parse(rawOut); } catch { picked = rawOut.replace(/^"|"$/g, ''); }
        if (!picked || picked === '__CANCELLED__') {
          sendJson(res, 200, { ok: false, cancelled: true, error: '已取消' });
          return;
        }
        const resolved = uiPrefs.normalizeOnePath(picked);
        if (!resolved || !platform.pathLooksLocal(resolved)) {
          sendJson(res, 400, { ok: false, error: '无效的本机路径', cancelled: false });
          return;
        }
        sendJson(res, 200, { ok: true, path: resolved, cancelled: false });
      } catch (e) {
        sendJson(res, 500, {
          ok: false,
          cancelled: false,
          error: e && e.message ? e.message : String(e),
        });
      }
      return;
    }

    // Native executable/file picker (Windows OpenFileDialog via async PowerShell). Loopback only.
    if (req.method === 'POST' && u.pathname === '/api/pick-file') {
      if (process.platform !== 'win32') {
        sendJson(res, 501, { ok: false, error: '文件选择器仅支持 Windows', cancelled: false });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      if (body && (body.probe === true || body.dryRun === true)) {
        sendJson(res, 200, { ok: true, probe: true, platform: 'win32' });
        return;
      }
      const title = String((body && body.title) || '选择可执行文件').slice(0, 80).replace(/'/g, "''");
      const filter = String((body && body.filter) || '可执行文件 (*.exe;*.bat;*.cmd)|*.exe;*.bat;*.cmd|所有文件 (*.*)|*.*').replace(/'/g, "''");
      let initial = uiPrefs.stripPathQuotes((body && body.initialDir) || '');
      if (initial && platform.pathLooksLocal(initial)) {
        try {
          const stat = fs.existsSync(initial) ? fs.statSync(initial) : null;
          initial = stat && stat.isFile() ? path.dirname(path.resolve(initial)) : path.resolve(initial);
        } catch { initial = ''; }
      } else {
        initial = '';
      }
      const initEsc = String(initial || '').replace(/'/g, "''");
      const psLines = [
        '  $f = New-Object System.Windows.Forms.OpenFileDialog',
        `  $f.Title = '${title}'`,
        `  $f.Filter = '${filter}'`,
        '  $f.CheckFileExists = $true',
        initEsc ? `  if (Test-Path -LiteralPath '${initEsc}') { $f.InitialDirectory = '${initEsc}' }` : '',
        '  $r = $f.ShowDialog($owner)',
        '  if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $f.FileName) {',
        '    [Console]::Out.Write(($f.FileName | ConvertTo-Json -Compress))',
        '  } else {',
        '    [Console]::Out.Write(\'"__CANCELLED__"\')',
        '  }',
      ];
      try {
        const r = await runPowerShellDialogAsync(psLines, 180000);
        if (r.timedOut) {
          sendJson(res, 408, { ok: false, error: '选择文件超时', cancelled: true });
          return;
        }
        const rawOut = String(r.stdout || '').trim();
        let picked = '';
        try { picked = JSON.parse(rawOut); } catch { picked = rawOut.replace(/^"|"$/g, ''); }
        if (!picked || picked === '__CANCELLED__') {
          sendJson(res, 200, { ok: false, cancelled: true, error: '已取消' });
          return;
        }
        const resolved = uiPrefs.normalizeOnePath(picked);
        if (!resolved || !platform.pathLooksLocal(resolved)) {
          sendJson(res, 400, { ok: false, error: '无效的本机文件路径', cancelled: false });
          return;
        }
        sendJson(res, 200, { ok: true, path: resolved, cancelled: false });
      } catch (e) {
        sendJson(res, 500, { ok: false, cancelled: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

function probeLoopbackPortAsync(port, timeoutMs = 250) {
  return new Promise((resolve) => {
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0 || p > 65535) { resolve(false); return; }
    let settled = false;
    const sock = net.createConnection({ host: '127.0.0.1', port: p });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function buildSshBridgeSamples(sshCfg, tools, workDir) {
  const alias = (sshCfg && sshCfg.alias) || 'win-local';
  const godot = (tools && tools.godotBin) || 'D:\\Tools\\Godot_v4.4_win64_console.exe';
  const blender = (tools && tools.blenderBin) || 'C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe';
  const projPath = String(workDir || LOCAL_WORK_DIR || 'C:\\Projects\\MyApp').trim();
  return [
    `# 1. 在 VPS 验证免密直连本机 Windows`,
    `ssh ${alias} "echo OK && hostname"`,
    `# 2. 在 VPS 让 Claude 无头校验本机 Godot 工程`,
    `ssh ${alias} '"${godot}" --headless --path "${projPath}" --quit'`,
    `# 3. 在 VPS 让 Claude 调用本机 Blender 后台脚本`,
    `ssh ${alias} '"${blender}" -b -P script.py'`,
  ];
}

async function buildUnifiedBridgeStatus() {
  const prefs = uiPrefs.load();
  const tools = uiPrefs.describeLocalTools(prefs.localTools);
  const sshCfg = tools.sshBridge || uiPrefs.normalizeSshBridge({});
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  const nodes = loadNodes();
  const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim()) || nodes.find((n) => n && n.enabled) || nodes[0] || null;
  const activeWorkDir = prefs.workDir || (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
  const probeMcp = async () => {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 1200);
      const r = await fetch(`http://127.0.0.1:${cfg.MCP_PORT}/health`, { signal: ac.signal });
      clearTimeout(t);
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        return {
          up: !!j.ok,
          tools: Number(j.tools) || 0,
          service: j.service || 'takt-local-mcp',
          privacyShield: !!j.privacyShield,
        };
      }
    } catch { /* offline */ }
    return { up: false, tools: 0, privacyShield: false };
  };
  const [mcpHealth, localSshListening, externalTunnel] = await Promise.all([
    probeMcp(),
    probeLoopbackPortAsync(sshCfg.localSshPort, 250),
    detectExternalSshReverseTunnelAsync(sshCfg.remotePort, sshCfg.localSshPort),
  ]);
  const mcpTun = bridge.mcpTunnelStatus();
  const manTunnel = bridge.sshBridgeStatus();
  const aActive = !!(mcpTun && mcpTun.active);
  const bActive = !!((manTunnel && manTunnel.active) || (externalTunnel && externalTunnel.active));
  const activeScheme = (aActive && bActive) ? 'conflict' : (aActive ? 'A' : (bActive ? 'B' : 'none'));
  let chatsSync = { ok: false, mounted: false, chatsRoot: claudeChatsMount.getChatsRoot(), sessionCount: 0 };
  try {
    // Count across entire chatsRoot (skip .ssh), not only node-1
    const sessions = typeof claudeChatsMount.listLocalChatSessions === 'function'
      ? claudeChatsMount.listLocalChatSessions()
      : [];
    chatsSync = {
      ok: true,
      mounted: !!(primary && primary.claudeChatsMounted),
      chatsRoot: claudeChatsMount.getChatsRoot(),
      sessionCount: Array.isArray(sessions) ? sessions.length : 0,
      lastSyncAt: _chatsSyncLastAt ? new Date(_chatsSyncLastAt).toISOString() : null,
      note: '聊天记录仅存本机 chatsDir；可通过「同步历史对话」增量归档 VPS ~/.claude/projects。',
    };
  } catch (_e) { /* ignore */ }
  const privacyShield = {
    enabled: true,
    virtualPaths: ['/workspace', '/extra/<alias>', '/chats'],
    sanitize: true,
    safeToolWhitelist: true,
    mcpPrivacy: !!(mcpHealth && (mcpHealth.privacyShield || mcpHealth.up)),
    note: '对外仅暴露虚拟路径与脱敏输出；隐藏本机盘符/用户名/主机名/时区/非回环 IP。',
  };
  const vpsConfigured = isVpsReadyForOps(vpsWizard.loadState() || {}, bridge);
  return {
    ok: true,
    activeScheme,
    savedScheme: tools.activeScheme || 'A',
    vpsConfigured,
    localTools: tools,
    mcpPort: cfg.MCP_PORT,
    mcpServer: mcpHealth,
    mcpTunnel: mcpTun,
    chatsSync,
    privacyShield,
    sshBridge: {
      config: sshCfg,
      localSshListening,
      managedTunnel: manTunnel,
      externalTunnel,
      sampleCmds: buildSshBridgeSamples(sshCfg, tools, activeWorkDir),
    },
  };
}

async function activateSchemeBOnVpsAsync(sshCfgInput = {}, opts = {}) {
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  const curPrefs = uiPrefs.load();
  const prevCfg = (curPrefs.localTools && curPrefs.localTools.sshBridge) || uiPrefs.normalizeSshBridge({});
  const nextCfg = uiPrefs.normalizeSshBridge({ ...prevCfg, ...(sshCfgInput || {}) });
  if (nextCfg.riskAck !== true) {
    return { ok: false, statusCode: 400, needRiskAck: true, error: '启用方案 B 前必须先勾选高风险自愿开启确认项' };
  }

  const localUp = await probeLoopbackPortAsync(nextCfg.localSshPort, 400);
  if (!localUp) {
    return {
      ok: false,
      statusCode: 400,
      error: `本机 OpenSSH 服务端口 127.0.0.1:${nextCfg.localSshPort} 未监听。请先在 Windows 服务中启动 OpenSSH SSH Server (sshd)。`,
    };
  }

  const wst = vpsWizard.loadState() || {};
  if (!wst || !bridge.wantsVpsConnection(wst.connection, wst.route)) {
    return { ok: false, statusCode: 400, error: '尚未配置完成的 VPS SSH 连接，请先完成向导连接。' };
  }

  uiPrefs.save({ localTools: { sshBridge: nextCfg } });
  // Enforce mutual exclusion: close Scheme A MCP reverse tunnel before starting Scheme B.
  await bridge.stopMcpReverseTunnelAsync(cfg.MCP_PORT);

  const remoteListenProbe = await vpsWizard.runRemoteScript(
    `ss -tlnp "sport = :${nextCfg.remotePort}" 2>/dev/null | grep -q ":${nextCfg.remotePort}" && echo "PORT_BUSY" || echo "PORT_FREE"`,
    { timeoutMs: 8000 }
  ).catch(() => ({ output: '' }));
  const portAlreadyListening = /PORT_BUSY/.test(String(remoteListenProbe.output || ''));

  if (!portAlreadyListening || opts.forceRestart === true) {
    if (opts.forceRestart === true) {
      await vpsWizard.runRemoteScript(
        `ss -tlnp "sport = :${nextCfg.remotePort}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u | xargs -r kill 2>/dev/null || true`,
        { timeoutMs: 8000 }
      ).catch(() => {});
    }
    const tun = await bridge.ensureSshReverseBridge({
      connection: wst.connection,
      route: wst.route,
      remotePort: nextCfg.remotePort,
      localSshPort: nextCfg.localSshPort,
      forceRestart: true,
    });
    if (!tun.ok) {
      return { ok: false, statusCode: 502, error: '建立方案 B SSH 反向隧道失败：' + (tun.error || '未知错误') };
    }
  }

  const cfgArgs = {
    alias: nextCfg.alias,
    port: nextCfg.remotePort,
    user: nextCfg.winUser,
    key: nextCfg.keyPathOnVps || '',
    known: nextCfg.knownHostsOnVps || '',
  };
  const pyScript = `
import json, os, re, subprocess

p = ${JSON.stringify(cfgArgs)}
home = os.path.expanduser("~")
ssh_dir = os.path.join(home, ".ssh")
os.makedirs(ssh_dir, exist_ok=True)
try:
    os.chmod(ssh_dir, 0o700)
except Exception:
    pass
cfg_path = os.path.join(ssh_dir, "config")
old_txt = ""
if os.path.exists(cfg_path):
    with open(cfg_path, "r", encoding="utf-8", errors="ignore") as f:
        old_txt = f.read()

marker_start = "# >>> TAKT-LOCAL-BRIDGE-START"
marker_end = "# <<< TAKT-LOCAL-BRIDGE-END"
block_lines = [
    marker_start,
    f"Host {p['alias']}",
    "  HostName 127.0.0.1",
    f"  Port {p['port']}",
    f"  User {p['user']}",
]
if p["key"] and os.path.exists(os.path.expanduser(p["key"])):
    block_lines.append(f"  IdentityFile {p['key']}")
if p["known"] and os.path.exists(os.path.expanduser(p["known"])):
    block_lines.append(f"  UserKnownHostsFile {p['known']}")
block_lines.extend([
    "  StrictHostKeyChecking accept-new",
    "  ServerAliveInterval 30",
    marker_end,
])
new_block = "\\n".join(block_lines) + "\\n"
pat = re.compile(re.escape(marker_start) + r"[\\s\\S]*?" + re.escape(marker_end) + r"\\n?", re.MULTILINE)
if pat.search(old_txt):
    new_txt = pat.sub(new_block, old_txt, count=1)
else:
    sep = "\\n" if old_txt and not old_txt.endswith("\\n") else ""
    new_txt = old_txt + sep + new_block
with open(cfg_path, "w", encoding="utf-8") as f:
    f.write(new_txt)
try:
    os.chmod(cfg_path, 0o600)
except Exception:
    pass

md_path = os.path.join(home, ".claude", "CLAUDE.md")
if os.path.exists(md_path):
    try:
        old_md = open(md_path, "r", encoding="utf-8", errors="ignore").read()
        md_pat = re.compile(r"\\n?<!-- TAKT-LOCAL-MCP-GUIDE-START -->[\\s\\S]*?<!-- TAKT-LOCAL-MCP-GUIDE-END -->\\n?", re.MULTILINE)
        new_md = md_pat.sub("\\n", old_md).strip()
        if new_md != old_md.strip():
            with open(md_path, "w", encoding="utf-8") as f:
                f.write((new_md + "\\n") if new_md else "")
    except Exception:
        pass

ss_res = subprocess.run(["ss", "-tlnp", f"sport = :{p['port']}"], capture_output=True, text=True, timeout=5)
listening = f":{p['port']}" in (ss_res.stdout or "")
ssh_res = subprocess.run(
    ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", p["alias"], "echo TAKT_SSH_BRIDGE_OK"],
    capture_output=True, text=True, timeout=8
)
round_out = ((ssh_res.stdout or "") + "\\n" + (ssh_res.stderr or "")).strip()
round_ok = (ssh_res.returncode == 0) and ("TAKT_SSH_BRIDGE_OK" in round_out)
print("TAKT_SSH_BRIDGE_JSON:" + json.dumps({
    "ok": True,
    "cfgPath": cfg_path,
    "tunnelListeningOnVps": listening,
    "sshRoundTripOk": round_ok,
    "roundTripOutput": round_out[-500:]
}))
`.trim();
  const b64 = Buffer.from(pyScript, 'utf8').toString('base64');
  const rem = await vpsWizard.runRemoteScript(
    `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
    { timeoutMs: 20000 }
  );
  const m = String((rem && rem.output) || '').match(/TAKT_SSH_BRIDGE_JSON:(\{.*\})/);
  let parsed = null;
  if (m) {
    try { parsed = JSON.parse(m[1]); } catch { parsed = null; }
  }
  if (!parsed || !parsed.ok) {
    return {
      ok: false,
      statusCode: 500,
      error: '写入 VPS ~/.ssh/config 失败：' + String((rem && rem.output) || (rem && rem.error) || '').slice(-350),
    };
  }
  uiPrefs.save({ localTools: { activeScheme: 'B' } });
  const st = await buildUnifiedBridgeStatus();
  return {
    ok: true,
    statusCode: 200,
    tunnelListeningOnVps: !!parsed.tunnelListeningOnVps,
    sshRoundTripOk: !!parsed.sshRoundTripOk,
    roundTripOutput: parsed.roundTripOutput || '',
    alias: nextCfg.alias,
    sshBridgeConfig: nextCfg,
    managedTunnel: st.sshBridge.managedTunnel,
    externalTunnel: st.sshBridge.externalTunnel,
    note: parsed.sshRoundTripOk
      ? `方案 B 已启用并打通！已关闭方案 A 隧道，VPS 可通过 ssh ${nextCfg.alias} 免密访问本机。`
      : (parsed.tunnelListeningOnVps
          ? `已切换为方案 B（别名 ${nextCfg.alias}，:${nextCfg.remotePort} 已监听），但免密回环未通过（${parsed.roundTripOutput || '请检查公钥授权'}）。`
          : `已写入别名「${nextCfg.alias}」，但 VPS :${nextCfg.remotePort} 暂未检测到监听。`),
  };
}

    // Unified bridge status (Scheme A + Scheme B) & legacy /api/local-tools
    if (req.method === 'GET' && (u.pathname === '/api/bridge/status' || u.pathname === '/api/local-tools')) {
      sendJson(res, 200, await buildUnifiedBridgeStatus());
      return;
    }

    if ((req.method === 'POST' || req.method === 'GET') && u.pathname === '/api/bridge/mcp-tunnel/ensure') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const prefs = uiPrefs.load();
      const scheme = (prefs.localTools && prefs.localTools.activeScheme) || 'A';
      if (scheme !== 'A') {
        sendJson(res, 200, { ok: true, skipped: 'scheme-not-a', activeScheme: scheme });
        return;
      }
      const wst = vpsWizard.loadState() || {};
      if (!wst || !bridge.wantsVpsConnection(wst.connection, wst.route)) {
        sendJson(res, 200, { ok: true, skipped: 'no-vps' });
        return;
      }
      const mcpPort = Number(cfg.MCP_PORT || 18765);
      const localHealth = await ensureLocalMcpServerUp(mcpPort);
      if (!localHealth) {
        sendJson(res, 503, { ok: false, mcpPort, error: '本机 MCP 服务未就绪' });
        return;
      }
      const force = u.searchParams.get('force') === '1';
      const fast = u.searchParams.get('fast') === '1';
      const out = await bridge.ensureMcpTunnelReady({
        connection: wst.connection,
        route: wst.route,
        mcpPort,
        force,
        fast,
      });
      sendJson(res, out && out.ok ? 200 : 502, {
        ok: !!(out && out.ok),
        ...out,
        mcpPort,
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/local-tools/stop-mcp') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      await bridge.stopMcpReverseTunnelAsync(cfg.MCP_PORT);
      sendJson(res, 200, {
        ok: true,
        mcpTunnel: bridge.mcpTunnelStatus(),
        note: '已断开受管的 MCP 反向隧道（本地 MCP :18765 仍可供本机使用）。',
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/ssh/save') {
      const body = await readJsonBody(req);
      const saved = uiPrefs.save({
        localTools: { sshBridge: body || {} },
      });
      const st = await buildUnifiedBridgeStatus();
      sendJson(res, 200, {
        ok: true,
        sshBridge: st.sshBridge,
        config: (saved.localTools && saved.localTools.sshBridge) || st.sshBridge.config,
        note: '方案 B 反向 SSH 配置已保存。',
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/select-scheme') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const body = await readJsonBody(req).catch(() => ({}));
      const target = String((body && body.scheme) || '').trim();
      if (target !== 'A' && target !== 'B' && target !== 'none') {
        sendJson(res, 400, { ok: false, error: 'scheme 必须是 A、B 或 none' });
        return;
      }
      const curPrefs = uiPrefs.load();
      const sshCfg = (curPrefs.localTools && curPrefs.localTools.sshBridge) || uiPrefs.normalizeSshBridge({});
      if (target === 'none') {
        await bridge.stopMcpReverseTunnelAsync(cfg.MCP_PORT);
        const stoppedB = await stopAllSchemeBTunnelsAsync(sshCfg, { stopExternal: body.stopExternal !== false });
        await removeLocalMcpGuideOnVpsAsync();
        uiPrefs.save({ localTools: { activeScheme: 'none' } });
        const st = await buildUnifiedBridgeStatus();
        const pidNote = (stoppedB.stoppedExternalPids || []).length
          ? `已关闭 PID ${stoppedB.stoppedExternalPids.join(',')}`
          : '';
        const taskNote = (stoppedB.disabledScheduledTasks || []).length
          ? `已禁用计划任务 ${stoppedB.disabledScheduledTasks.join(',')}`
          : '';
        const cleanupBits = [pidNote, taskNote].filter(Boolean).join('；');
        sendJson(res, 200, {
          ok: true,
          ...st,
          stoppedExternalPids: stoppedB.stoppedExternalPids || [],
          disabledScheduledTasks: stoppedB.disabledScheduledTasks || [],
          note: cleanupBits
            ? `已停用本机桥接（方案 A 与方案 B 隧道均已断开；${cleanupBits}）。`
            : '已停用本机桥接（方案 A 与方案 B 隧道均已断开）。',
        });
        return;
      }
      if (target === 'A') {
        const stoppedB = await stopAllSchemeBTunnelsAsync(sshCfg, { stopExternal: body.stopExternal !== false });
        const actA = await activateSchemeAOnVpsAsync();
        if (!actA.ok) {
          sendJson(res, actA.statusCode || 500, { ok: false, error: actA.error, mcpTunnel: actA.mcpTunnel });
          return;
        }
        uiPrefs.save({ localTools: { activeScheme: 'A' } });
        const st = await buildUnifiedBridgeStatus();
        const pidNote = (stoppedB.stoppedExternalPids || []).length
          ? `已关闭旧方案 B 外部隧道 PID ${stoppedB.stoppedExternalPids.join(',')}`
          : '';
        const taskNote = (stoppedB.disabledScheduledTasks || []).length
          ? `已禁用计划任务 ${stoppedB.disabledScheduledTasks.join(',')}`
          : '';
        const cleanupBits = [pidNote, taskNote].filter(Boolean).join('；');
        sendJson(res, 200, {
          ok: true,
          ...st,
          remoteHealthOk: actA.remoteHealthOk,
          remoteTools: actA.remoteTools,
          remoteHealthAttempts: actA.remoteHealthAttempts || 0,
          stoppedExternalPids: stoppedB.stoppedExternalPids || [],
          disabledScheduledTasks: stoppedB.disabledScheduledTasks || [],
          note: cleanupBits ? `${actA.note}（${cleanupBits}）` : actA.note,
        });
        return;
      }
      // target === 'B'
      const actB = await activateSchemeBOnVpsAsync(body.sshConfig || {}, { forceRestart: !!(body && body.forceRestart) });
      if (!actB.ok) {
        sendJson(res, actB.statusCode || 500, {
          ok: false,
          needRiskAck: !!actB.needRiskAck,
          error: actB.error,
        });
        return;
      }
      const st = await buildUnifiedBridgeStatus();
      sendJson(res, 200, { ...actB, ...st, note: actB.note });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/ssh/start') {
      invalidateExternalSshReverseTunnelCache();
      const body = await readJsonBody(req).catch(() => ({}));
      const actB = await activateSchemeBOnVpsAsync(body || {}, { forceRestart: !!(body && body.forceRestart) });
      sendJson(res, actB.statusCode || (actB.ok ? 200 : 500), actB);
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/ssh/test') {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      const curPrefs = uiPrefs.load();
      const sshCfg = (curPrefs.localTools && curPrefs.localTools.sshBridge) || uiPrefs.normalizeSshBridge({});
      const wst = vpsWizard.loadState() || {};
      if (!wst || !bridge.wantsVpsConnection(wst.connection, wst.route)) {
        sendJson(res, 400, { ok: false, error: '尚未配置完成的 VPS SSH 连接，请先完成向导连接。' });
        return;
      }
      const localSshListening = await probeLoopbackPortAsync(sshCfg.localSshPort, 300);
      const testPy = `
import json, subprocess
p = ${JSON.stringify({ port: sshCfg.remotePort, alias: sshCfg.alias })}
ss_res = subprocess.run(["ss", "-tlnp", f"sport = :{p['port']}"], capture_output=True, text=True, timeout=5)
listening = f":{p['port']}" in (ss_res.stdout or "")
ssh_res = subprocess.run(
    ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", p["alias"], "echo TAKT_SSH_BRIDGE_OK"],
    capture_output=True, text=True, timeout=8
)
round_out = ((ssh_res.stdout or "") + "\\n" + (ssh_res.stderr or "")).strip()
round_ok = (ssh_res.returncode == 0) and ("TAKT_SSH_BRIDGE_OK" in round_out)
print("TAKT_SSH_TEST_JSON:" + json.dumps({"listening": listening, "roundOk": round_ok, "out": round_out[-500:]}))
`.trim();
      const b64 = Buffer.from(testPy, 'utf8').toString('base64');
      const rem = await vpsWizard.runRemoteScript(
        `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`,
        { timeoutMs: 16000 }
      );
      const m = String((rem && rem.output) || '').match(/TAKT_SSH_TEST_JSON:(\{.*\})/);
      let parsed = null;
      if (m) {
        try { parsed = JSON.parse(m[1]); } catch { parsed = null; }
      }
      const st = await buildUnifiedBridgeStatus();
      sendJson(res, 200, {
        ok: true,
        localSshListening,
        tunnelListeningOnVps: !!(parsed && parsed.listening),
        sshRoundTripOk: !!(parsed && parsed.roundOk),
        roundTripOutput: (parsed && parsed.out) || String((rem && rem.output) || '').slice(-300),
        managedTunnel: st.sshBridge.managedTunnel,
        externalTunnel: st.sshBridge.externalTunnel,
        note: (parsed && parsed.roundOk)
          ? `连通测试通过！VPS 可通过 ssh ${sshCfg.alias} 免密访问本机。`
          : `VPS :${sshCfg.remotePort} ${parsed && parsed.listening ? '已监听' : '未监听'}；免密互测${parsed && parsed.roundOk ? '通过' : '未通过'}。`,
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/ssh/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const stopExternal = !!(body && body.stopExternal === true);
      const curPrefs = uiPrefs.load();
      const sshCfg = (curPrefs.localTools && curPrefs.localTools.sshBridge) || uiPrefs.normalizeSshBridge({});
      const stopped = await stopAllSchemeBTunnelsAsync(sshCfg, { stopExternal });
      let note = '已停止云桥台托管的方案 B SSH 反向隧道。';
      if (stopExternal) {
        note = stopped.externalTunnel.active
          ? '已停止云桥台托管隧道，但部分外部反向隧道仍在运行（请检查权限或计划任务）。'
          : (stopped.stoppedExternalPids.length
              ? `已停止方案 B 托管隧道与外部反向隧道（PID ${stopped.stoppedExternalPids.join(',')}）。`
              : '方案 B 与外部反向隧道均已停止。');
      } else if (stopped.externalTunnel.active) {
        note = '已停止云桥台托管隧道；外部自启脚本 start-reverse-tunnel.ps1 仍在运行。';
      }
      sendJson(res, 200, {
        ok: true,
        managedTunnel: stopped.managedTunnel,
        externalTunnel: stopped.externalTunnel,
        stoppedExternalPids: stopped.stoppedExternalPids,
        note,
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/local-tools') {
      const body = await readJsonBody(req);
      const saved = uiPrefs.save({
        localTools: {
          godotBin: typeof body.godotBin === 'string' ? body.godotBin : ((uiPrefs.load() || {}).localTools || {}).godotBin,
          blenderBin: typeof body.blenderBin === 'string' ? body.blenderBin : ((uiPrefs.load() || {}).localTools || {}).blenderBin,
          customTools: Array.isArray(body.customTools) ? body.customTools : ((uiPrefs.load() || {}).localTools || {}).customTools,
        },
      });
      const tools = uiPrefs.describeLocalTools(saved.localTools);
      sendJson(res, 200, {
        ok: true,
        localTools: tools,
        note: '本机引擎与白名单工具路径已保存，本机 MCP 服务会立即读取最新配置。',
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/local-tools/detect') {
      const detected = uiPrefs.detectLocalTools();
      sendJson(res, 200, {
        ok: true,
        detected,
        note: (detected.godotBin || detected.blenderBin)
          ? '已扫描到本机可用工具路径，请核对后点击「保存工具路径」。'
          : '未在常见目录和 PATH 中自动找到 Godot/Blender，可点击「浏览…」手动选择 .exe。',
      });
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/local-tools/sync-vps') {
      try {
        const curPrefs = uiPrefs.load();
        const sshCfg = (curPrefs.localTools && curPrefs.localTools.sshBridge) || uiPrefs.normalizeSshBridge({});
        await stopAllSchemeBTunnelsAsync(sshCfg, { stopExternal: true });
        const actA = await activateSchemeAOnVpsAsync();
        if (actA.ok) {
          uiPrefs.save({ localTools: { activeScheme: 'A' } });
        }
        sendJson(res, actA.statusCode || (actA.ok ? 200 : 500), actA);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    if (req.method === 'GET' && u.pathname === '/api/bridge/local-mcps') {
      try {
        const curPrefs = uiPrefs.load();
        const lt = (curPrefs && curPrefs.localTools) || {};
        const list = getManagedLocalMcpsList();
        const syncedIds = Array.isArray(lt.syncedLocalMcpIds) ? lt.syncedLocalMcpIds : [];
        const syncedSet = new Set(syncedIds);
        const syncedAt = String(lt.localMcpsSyncedAt || '');
        const items = await Promise.all(list.map(async (item) => {
          const inSynced = syncedSet.has(item.id);
          const enabled = item.enabled !== false;
          const syncState = enabled
            ? (inSynced ? 'synced' : 'pending_add')
            : (inSynced ? 'pending_remove' : 'disabled');
          return {
            ...item,
            syncState,
            probe: await localMcpProbe.probeEntry(item),
          };
        }));
        const itemIds = new Set(items.map((x) => x.id));
        const hasPendingSync = items.some((x) => x.syncState === 'pending_add' || x.syncState === 'pending_remove')
          || syncedIds.some((id) => !itemIds.has(id));
        sendJson(res, 200, {
          ok: true,
          mcpPort: Number(cfg.MCP_PORT || 18765),
          items,
          syncedIds,
          syncedAt,
          hasPendingSync,
        });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/local-mcps/discover') {
      try {
        const curPrefs = uiPrefs.load();
        const existing = getManagedLocalMcpsList();
        const existingIds = new Set(existing.map((x) => x.id));
        const discovered = uiPrefs.discoverLocalMcps({ workDir: curPrefs.workDir || '' });
        const items = await Promise.all(discovered.map(async (item) => ({
          ...item,
          alreadySaved: existingIds.has(item.id),
          probe: await localMcpProbe.probeEntry(item),
        })));
        sendJson(res, 200, {
          ok: true,
          discovered: items,
          note: items.length
            ? `已从本机 Godot/Antigravity/Cursor 配置发现 ${items.length} 个本机 MCP 服务。`
            : '未从本机配置自动发现额外的 MCP 服务，可手动添加 HTTP 或 Stdio 条目。',
        });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/local-mcps') {
      try {
        const body = await readJsonBody(req);
        const rawList = Array.isArray(body && body.items)
          ? body.items
          : (Array.isArray(body && body.localMcps) ? body.localMcps : null);
        if (!rawList) {
          sendJson(res, 400, { ok: false, error: '需要 items 数组' });
          return;
        }
        const saved = uiPrefs.save({ localTools: { localMcps: rawList } });
        const lt = (saved && saved.localTools) || {};
        const normalized = lt.localMcps || [];
        const syncedIds = Array.isArray(lt.syncedLocalMcpIds) ? lt.syncedLocalMcpIds : [];
        const syncedSet = new Set(syncedIds);
        const syncedAt = String(lt.localMcpsSyncedAt || '');
        const items = await Promise.all(normalized.map(async (item) => {
          const inSynced = syncedSet.has(item.id);
          const enabled = item.enabled !== false;
          const syncState = enabled
            ? (inSynced ? 'synced' : 'pending_add')
            : (inSynced ? 'pending_remove' : 'disabled');
          return {
            ...item,
            syncState,
            probe: await localMcpProbe.probeEntry(item),
          };
        }));
        const itemIds = new Set(items.map((x) => x.id));
        const hasPendingSync = items.some((x) => x.syncState === 'pending_add' || x.syncState === 'pending_remove')
          || syncedIds.some((id) => !itemIds.has(id));
        sendJson(res, 200, {
          ok: true,
          items,
          syncedIds,
          syncedAt,
          hasPendingSync,
          note: hasPendingSync
            ? '本机 MCP 清单已保存，存在待同步改动，请点击「同步到 VPS Claude」生效。'
            : '本机 MCP 代理清单已保存，当前与 VPS Claude 一致。',
        });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    if (req.method === 'POST' && u.pathname === '/api/bridge/local-mcps/sync') {
      try {
        const body = await readJsonBody(req);
        const rawList = Array.isArray(body && body.items)
          ? body.items
          : (Array.isArray(body && body.localMcps) ? body.localMcps : null);
        if (rawList) {
          uiPrefs.save({ localTools: { localMcps: rawList } });
        }
        const curPrefs = uiPrefs.load();
        const sshCfg = (curPrefs.localTools && curPrefs.localTools.sshBridge) || uiPrefs.normalizeSshBridge({});
        await stopAllSchemeBTunnelsAsync(sshCfg, { stopExternal: true });
        const actA = await activateSchemeAOnVpsAsync();
        if (actA.ok) {
          uiPrefs.save({ localTools: { activeScheme: 'A' } });
        }
        const enabledIds = getManagedLocalMcpsList().filter((m) => m.enabled !== false).map((m) => m.id);
        sendJson(res, actA.statusCode || (actA.ok ? 200 : 500), {
          ...actA,
          syncedIds: enabledIds,
          note: actA.ok
            ? `已同步 ${enabledIds.length} 个本机 MCP 到 VPS Claude（${enabledIds.join(', ') || '仅保留基础工具'}）。`
            : actA.error,
        });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: e && e.message ? e.message : String(e) });
      }
      return;
    }

    // Open a local folder/file in Explorer / Finder (restricted to known roots).
    if (req.method === 'POST' && u.pathname === '/api/open-local-path') {
      const body = await readJsonBody(req);
      const raw = uiPrefs.stripPathQuotes(body.path || '');
      if (!raw || !platform.pathLooksLocal(raw)) {
        sendJson(res, 400, { ok: false, error: '需要本机绝对路径' });
        return;
      }
      const target = path.resolve(raw);
      const allowedRoots = [
        BASE_TAKT_DIR,
        LOCAL_WORK_DIR,
        claudeChatsMount.getChatsRoot(),
        cfg.HOME,
        ...loadNodes().map((n) => n && n.localWorkDir).filter(Boolean),
      ].map((p) => path.resolve(String(p)));
      const prefs = uiPrefs.load();
      if (prefs.workDir) allowedRoots.push(path.resolve(prefs.workDir));
      if (prefs.chatsDir) allowedRoots.push(path.resolve(prefs.chatsDir));
      for (const d of uiPrefs.normalizeExtraDirs(prefs.extraDirs || [])) {
        allowedRoots.push(path.resolve(d));
      }
      for (const pr of uiPrefs.normalizeProjectRoots(prefs.projectRoots || [])) {
        allowedRoots.push(path.resolve(pr));
      }
      for (const proj of (prefs.projects || [])) {
        if (proj && proj.mainDir && platform.pathLooksLocal(proj.mainDir)) {
          try { allowedRoots.push(path.resolve(proj.mainDir)); } catch (_e) { /* skip */ }
        }
        for (const sd of (proj && proj.subDirs) || []) {
          if (sd && platform.pathLooksLocal(sd)) {
            try { allowedRoots.push(path.resolve(sd)); } catch (_e) { /* skip */ }
          }
        }
      }
      // Settings UI may open a typed absolute extraDir before save — allow exact path only (no prefix bypass).
      let exactPendingExtra = '';
      const pendingExtra = uiPrefs.stripPathQuotes(body.pendingExtra || '');
      if (pendingExtra && platform.pathLooksLocal(pendingExtra)) {
        try { exactPendingExtra = path.resolve(pendingExtra); } catch (_e) { /* skip */ }
      }
      const realTarget = resolveRealPathOrParent(target);
      try {
        const privacy = require('../mcp-server/privacy-shield');
        if (
          privacy
          && typeof privacy.isBlockedSecretPath === 'function'
          && (privacy.isBlockedSecretPath(target) || privacy.isBlockedSecretPath(realTarget))
        ) {
          sendJson(res, 403, { ok: false, error: '路径命中隐私/私钥保护规则，禁止从此入口打开' });
          return;
        }
      } catch (_e) { /* ignore */ }
      const fold = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
      const targetFold = fold(target);
      const realTargetFold = fold(realTarget);
      const okExactPending = Boolean(exactPendingExtra && targetFold === fold(exactPendingExtra));
      const okRoot = okExactPending || allowedRoots.some((root) => {
        const rootFold = fold(root);
        return (targetFold === rootFold || targetFold.startsWith(rootFold + path.sep))
          && (realTargetFold === rootFold || realTargetFold.startsWith(rootFold + path.sep));
      });
      if (!okRoot) {
        sendJson(res, 403, { ok: false, error: '路径不在允许打开的目录范围内' });
        return;
      }
      if (!fs.existsSync(target)) {
        try { fs.mkdirSync(target, { recursive: true }); } catch (e) {
          sendJson(res, 400, { ok: false, error: '目录不存在且无法创建：' + (e && e.message ? e.message : e) });
          return;
        }
      }
      const openSpec = platform.openLocalFile(target, false);
      const r = await runCmd(openSpec.cmd, openSpec.args, 8000);
      sendJson(res, r.exitCode === 0 ? 200 : 500, {
        ok: r.exitCode === 0,
        path: target,
        error: r.exitCode === 0 ? undefined : (String(r.stderr || '').trim() || '打开失败'),
      });
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    if (!res.headersSent && !res.writableEnded) {
      sendJson(res, 500, { ok: false, error: err && err.message, code: err && err.code ? err.code : null, next: err && err.next ? err.next : null });
    } else {
      try { res.destroy(); } catch {}
    }
  }
});

// WebSocket Server for Multi-Tab Persistent Terminal Sessions
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  let u;
  try {
    u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    socket.destroy();
    return;
  }
  if (!isLoopbackHost(req.headers.host) || (req.headers.origin && !isSameLocalOrigin(req.headers.origin))) {
    socket.destroy();
    return;
  }
  if (u.pathname === '/ws/term') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, u);
    });
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws, _req, u) => {
  const tabId = String(u.searchParams.get('tabId') || '').trim() || crypto.randomUUID();
  const sessionId = String(u.searchParams.get('sessionId') || tabId).trim();
  const cwd = String(u.searchParams.get('cwd') || '/root/work').trim();
  const nodeId = String(u.searchParams.get('nodeId') || '').trim();
  const sshHost = String(u.searchParams.get('sshHost') || '').trim();
  const title = String(u.searchParams.get('title') || '').trim();
  const resume = u.searchParams.get('resume') !== '0';
  const mode = String(u.searchParams.get('mode') || 'claude').trim();
  const cols = Number(u.searchParams.get('cols') || 120);
  const rows = Number(u.searchParams.get('rows') || 36);

  Promise.resolve(getOrCreatePtyTab({ tabId, sessionId, title, cwd, resume, mode, nodeId, sshHost })).then((tab) => {
  if (ws.readyState !== 1) return;
  tab.clients.add(ws);

  try {
    if (cols > 10 && rows > 5) {
      tab.ptyProc.resize(cols, rows);
    }
  } catch {}

  if (tab.scrollback.length > 0) {
    try {
      ws.send(JSON.stringify({
        type: 'output',
        tabId: tab.tabId,
        data: tab.scrollback.join(''),
      }));
    } catch {}
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'input' && typeof msg.data === 'string') {
        tab.ptyProc.write(msg.data);
      } else if (msg.type === 'resize' && msg.cols > 10 && msg.rows > 4) {
        tab.ptyProc.resize(Number(msg.cols), Number(msg.rows));
      } else if (msg.type === 'kill') {
        closePtyTab(tab.tabId, tab.nodeId);
      }
    } catch {}
  });

  ws.on('close', () => {
    tab.clients.delete(ws);
  });
  }).catch((err) => {
    try {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'output', data: '\r\n[TAKT] 无法打开终端：' + ((err && err.message) || err) }));
      }
    } catch {}
    try { ws.close(); } catch {}
  });
});

function buildCloudcliEnsureCtx() {
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  const envDesktop = require('./env-desktop');
  const sshExec = require('./ssh-exec');
  let conn = {};
  let route = null;
  let stage = '';
  let st = {};
  try {
    st = vpsWizard.loadState() || {};
    conn = st.connection || {};
    route = st.route || null;
    stage = String(st.stage || '');
  } catch {
    return { ok: false, skipped: true, reason: 'no_wizard_state', bridge };
  }
  if (!isVpsReadyForOps(st, bridge)) {
    return { ok: false, skipped: true, reason: 'vps_not_ready', bridge, connection: conn, route, stage };
  }
  const hints = envDesktop.buildSshForwardHint(conn);
  const prefs = uiPrefs.load();
  const nodes = loadNodes();
  const primary = nodes.find((n) => n && n.enabled && String(n.sshHost || '').trim())
    || nodes.find((n) => n && n.enabled)
    || nodes[0]
    || null;
  const workDir = prefs.workDir || (primary && primary.localWorkDir) || LOCAL_WORK_DIR;
  const chatsDir = claudeChatsMount.getChatsRoot();
  const remoteWorkDir = (primary && primary.remoteWorkDir) || '';
  const extraDirs = uiPrefs.normalizeExtraDirs(prefs.extraDirs || []);
  const addDir = uiPrefs.resolveAddDirs(extraDirs, {
    forRemote: true,
    localWorkDir: workDir,
    remoteWorkDir,
  });
  return {
    ok: true,
    bridge,
    connection: conn,
    route,
    stage,
    sshExec,
    workDir,
    chatsDir,
    remoteWorkDir,
    extraDirs,
    addDirShell: addDir.shell,
    remoteExtraMap: addDir.remoteExtraMap,
    remoteStartCmd: () => ensureRemoteCloudcliStarted(hints, { conn, remoteWorkDir, addDir }),
  };
}

async function bootAutoEnsureCloudcli(reason = 'boot') {
  if (!isCloudcliModuleEnabled()) {
    try {
      const bridge = require('../integrations/cloudcli/cloudcli-bridge');
      bridge.stopCloudcliTunnelWatchdog();
    } catch { /* ignore */ }
    return { ok: false, skipped: true, reason: 'module_cloudcli_disabled' };
  }
  const ctx = buildCloudcliEnsureCtx();
  const bridge = ctx.bridge || require('../integrations/cloudcli/cloudcli-bridge');
  if (!ctx.ok) {
    return { ok: false, skipped: true, reason: ctx.reason || 'vps_not_ready' };
  }
  const ensureOpts = {
    connection: ctx.connection,
    route: ctx.route,
    sshExec: ctx.sshExec,
    workDir: ctx.workDir,
    chatsDir: ctx.chatsDir,
    remoteWorkDir: ctx.remoteWorkDir,
    extraDirs: ctx.extraDirs,
    addDirShell: ctx.addDirShell,
    remoteExtraMap: ctx.remoteExtraMap,
    remoteStartCmd: ctx.remoteStartCmd,
  };
  const ensured = await bridge.ensureReady(ensureOpts);
  // Always arm watchdog when VPS stage is done — even if first ensure failed.
  try {
    bridge.startCloudcliTunnelWatchdog(ensureOpts);
  } catch { /* ignore */ }
  if (!(ensured && ensured.ok) && typeof bridge.setLastEnsureDiag === 'function') {
    try {
      bridge.setLastEnsureDiag({
        errorCode: ensured && ensured.errorCode,
        reason: ensured && (ensured.reason || ensured.error),
        fixSteps: ensured && ensured.fixSteps,
        evidence: ensured && ensured.evidence,
        at: new Date().toISOString(),
        source: 'bootAutoEnsureCloudcli',
      });
    } catch { /* ignore */ }
  }
  return { ok: !!(ensured && ensured.ok), reason, errorCode: ensured && ensured.errorCode, error: ensured && ensured.error };
}

/**
 * After reboot, heal remote dead sshfs (18770) in background: local SFTP + reverse tunnel + remount.
 * Non-blocking; never throws to caller. Skips when SSH/wizard not ready.
 */
async function bootAutoEnsureChatsMount(reason = 'boot') {
  const out = { ok: false, reason, healed: [] };
  try {
    if (!isCloudcliModuleEnabled()) {
      return { ...out, skipped: true, reason: 'module_cloudcli_disabled' };
    }
    let stage = '';
    let conn = {};
    let st = {};
    try {
      st = vpsWizard.loadState() || {};
      stage = String(st.stage || '');
      conn = st.connection || {};
    } catch {
      return { ...out, skipped: true, reason: 'no_wizard_state' };
    }
    const bridge = require('../integrations/cloudcli/cloudcli-bridge');
    if (!isVpsReadyForOps(st, bridge)) {
      return { ...out, skipped: true, reason: 'vps_not_ready' };
    }
    const nodes = loadNodes();
    for (const node of nodes) {
      if (!node || !node.enabled) continue;
      if (node.claudeChatsMount === false) continue;
      ensureNodeChatsFields(node);
      if (!node.chatsSftpPort || Number(node.chatsSftpPort) < 1024) continue;
      // Prefer existing node.sshHost; if missing, bind from wizard connection (primary only).
      if (!String(node.sshHost || '').trim() && conn && conn.host) {
        try {
          const bind = vpsWizard.prepareWorkbenchSshBind(conn, node.id);
          node.sshHost = bind.sshHost;
          node.sshUser = bind.sshUser;
          node.sshPort = bind.sshPort;
          node.hostName = bind.hostName;
          node.authMethod = bind.authMethod;
          if (bind.identityFile) node.identityFile = bind.identityFile;
          node.configAlias = bind.configAlias;
        } catch { /* ignore */ }
      }
      if (!String(node.sshHost || '').trim()) continue;
      try {
        const chatsSftp = await claudeChatsMount.ensureLocalSftp(node.id, node.chatsSftpPort);
        node.chatsSftpPort = chatsSftp.port;
        const mountOut = await mountClaudeChatsOnNode(node, chatsSftp);
        node.claudeChatsMounted = !!(mountOut && mountOut.ok);
        node.claudeChatsLastError = (mountOut && mountOut.ok) ? null : ((mountOut && mountOut.error) || 'mount failed');
        out.healed.push({
          id: node.id,
          ok: !!(mountOut && mountOut.ok),
          port: node.chatsSftpPort,
          error: node.claudeChatsLastError,
        });
      } catch (e) {
        out.healed.push({
          id: node.id,
          ok: false,
          error: e && e.message ? e.message : String(e),
        });
      }
    }
    out.ok = out.healed.some((h) => h && h.ok);
    try { saveNodes(nodes); } catch { /* ignore */ }
    return out;
  } catch (e) {
    return { ...out, error: e && e.message ? e.message : String(e) };
  }
}

// A dropped sshfs leaves CloudCLI with empty history / 404 sessions until someone remounts.
const CHATS_WATCHDOG_MS = 3 * 60 * 1000;
let _chatsWatchdogBusy = false;
async function chatsMountWatchdogTick() {
  if (_chatsWatchdogBusy) return;
  _chatsWatchdogBusy = true;
  try {
    if (!isCloudcliModuleEnabled()) return;
    const nodes = loadNodes();
    let needHeal = '';
    for (const node of nodes) {
      if (!node || !node.enabled || node.claudeChatsMount === false || !node.claudeChatsMounted) continue;
      if (!String(node.sshHost || '').trim()) continue;
      const h = await healthClaudeChatsOnNode(node);
      if (!h.remote.raw) continue;
      if (!h.remote.mounted || h.remote.broken || !h.sftpRunning || !h.remote.ours) {
        needHeal = `${node.id} mounted=${h.remote.mounted} broken=${h.remote.broken} sftp=${h.sftpRunning}`;
        break;
      }
    }
    try {
      const slimRes = await require('./chats-jsonl-slim').slimChatsRootIfNeeded(claudeChatsMount.getChatsRoot());
      if (slimRes && slimRes.slimmedCount > 0) {
        const mbDetail = slimRes.results
          .filter((r) => r && r.slimmed)
          .map((r) => `${path.basename(r.filePath)}:${(r.origBytes / 1048576).toFixed(1)}->${(r.newBytes / 1048576).toFixed(1)}MB`)
          .join(', ');
        const sline = `[${new Date().toISOString()}] chats-jsonl-slim slimmed=${slimRes.slimmedCount} (${mbDetail})\n`;
        try { fs.appendFileSync(DSH_WEB_LOG, sline, 'utf8'); } catch { /* */ }
      }
    } catch { /* non-blocking maintenance */ }
    if (!needHeal) return;
    const out = await bootAutoEnsureChatsMount('watchdog');
    const line = `[${new Date().toISOString()}] chats-mount watchdog healed (${needHeal}) ok=${!!(out && out.ok)}\n`;
    try { fs.appendFileSync(DSH_WEB_LOG, line, 'utf8'); } catch { /* */ }
  } finally {
    _chatsWatchdogBusy = false;
  }
}

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}`;
  const logLine = `[${new Date().toISOString()}] TAKT Multi-Node Workbench listening on ${url} mcp=${mcpHttpUrl('')} version=LAYOUT-20261118-redesign-v3\n`;
  try {
    fs.writeFileSync(DSH_WEB_LOG, logLine, 'utf8');
  } catch {}
  console.log(logLine.trim());
  const schemeABootTimer = setTimeout(() => { ensureSavedSchemeAAutoAsync('boot').catch(() => {}); }, 1500);
  if (schemeABootTimer && typeof schemeABootTimer.unref === 'function') schemeABootTimer.unref();
  // Auto-build CloudCLI :3001 tunnel after boot when VPS/SSH already ready (fixes silent up=false).
  const cloudcliBootTimer = setTimeout(() => {
    bootAutoEnsureCloudcli('boot').catch(() => {});
  }, 2800);
  if (cloudcliBootTimer && typeof cloudcliBootTimer.unref === 'function') cloudcliBootTimer.unref();
  if (isFridayEnabled()) {
    try { require('../integrations/friday/friday-bridge').installShutdownHooks(); } catch { /* ignore */ }
  }
  try {
    agyPluginAuto.startReaper();
    const { scrubSecrets } = require('../integrations/cloudcli/cloudcli-quota-proxy');
    const unsubLimitsPush = aiToolLimits.onLimitsUpdated((out) => {
      try {
        const plugin = aionuiPluginManager.getLoadedPlugin();
        const hub = plugin && plugin.modules && plugin.modules.liveEventsHub;
        if (hub && typeof hub.broadcastEvent === 'function') {
          hub.broadcastEvent('limits-updated', scrubSecrets(out || {}, 0) || out);
        }
      } catch { /* ignore */ }
    });
    const vpsAutoSync = require('./vps-claude-auto-sync').getDefaultAutoSync({
      vpsWizard,
      onModelsUpdated: (info) => {
        try {
          const plugin = aionuiPluginManager.getLoadedPlugin();
          if (plugin && typeof plugin.notifyModelsUpdated === 'function') plugin.notifyModelsUpdated(info);
        } catch { /* ignore */ }
      },
    });
    vpsAutoSync.start();
    const sshMuxPool = require('./ssh-mux-pool');
    const muxServer = sshMuxPool.getDefaultMuxServer();
    muxServer.start().catch(() => {});
    const muxWarmTimer = setTimeout(() => {
      try {
        const acpBridgeMod = require('./acp-bridge');
        const pref = typeof acpBridgeMod.resolvePreferredSshHost === 'function'
          ? String(acpBridgeMod.resolvePreferredSshHost('') || '').trim()
          : '';
        const alias = pref;
        if (alias) muxServer.prewarmAlias(alias).catch(() => {});
      } catch { /* ignore */ }
    }, 1800);
    if (muxWarmTimer && typeof muxWarmTimer.unref === 'function') muxWarmTimer.unref();
    const stopPluginReaper = () => {
      try { agyPluginAuto.stopReaper(); } catch { /* ignore */ }
      try { if (_turnQuotaTimer) { clearTimeout(_turnQuotaTimer); _turnQuotaTimer = null; } } catch { /* ignore */ }
      try { if (muxWarmTimer) clearTimeout(muxWarmTimer); } catch { /* ignore */ }
      try { if (typeof unsubLimitsPush === 'function') unsubLimitsPush(); } catch { /* ignore */ }
      try { vpsAutoSync.stop(); } catch { /* ignore */ }
      try { muxServer.shutdown(); } catch { /* ignore */ }
      try { aionuiPluginManager.unloadPluginInstance(); } catch { /* ignore */ }
    };
    process.once('SIGINT', stopPluginReaper);
    process.once('SIGTERM', stopPluginReaper);
  } catch { /* ignore */ }
  if (isFridayEnabled()) {
    const fridayBootTimer = setTimeout(() => {
      try {
        const fridayBridge = require('../integrations/friday/friday-bridge');
        fridayBridge.bootAutoStart({ uiPrefs, getNodeById, vpsWizard, sshExec }).catch(() => {});
      } catch { /* ignore */ }
    }, 3600);
    if (fridayBootTimer && typeof fridayBootTimer.unref === 'function') fridayBootTimer.unref();
  }
  // Heal remote 18770 sshfs after reboot (dead FUSE can pin all CloudCLI libuv workers).
  const chatsBootTimer = setTimeout(() => {
    bootAutoEnsureChatsMount('boot').catch(() => {});
  }, 4500);
  if (chatsBootTimer && typeof chatsBootTimer.unref === 'function') chatsBootTimer.unref();
  const chatsWatchdog = setInterval(() => { chatsMountWatchdogTick().catch(() => {}); }, CHATS_WATCHDOG_MS);
  if (chatsWatchdog && typeof chatsWatchdog.unref === 'function') chatsWatchdog.unref();
  if (
    process.env.CLAUDEBRIDGE_SKIP_BOOT_TUNNELS !== '1'
    && process.env.CLAUDEBRIDGE_DISABLE_CHATS_AUTOSYNC !== '1'
  ) {
    const chatsAutoSyncBootTimer = setTimeout(() => {
      syncVpsChatsToLocalAsync({ force: false }).catch(() => {});
    }, 30000);
    if (chatsAutoSyncBootTimer && typeof chatsAutoSyncBootTimer.unref === 'function') chatsAutoSyncBootTimer.unref();
    const chatsAutoSyncLoop = setInterval(() => {
      syncVpsChatsToLocalAsync({ force: false }).catch(() => {});
    }, vpsChatsSync.DEFAULT_AUTOSYNC_INTERVAL_MS);
    if (chatsAutoSyncLoop && typeof chatsAutoSyncLoop.unref === 'function') chatsAutoSyncLoop.unref();
    const stopChatsAutoSync = () => {
      try { clearTimeout(chatsAutoSyncBootTimer); } catch { /* ignore */ }
      try { clearInterval(chatsAutoSyncLoop); } catch { /* ignore */ }
    };
    process.once('SIGINT', stopChatsAutoSync);
    process.once('SIGTERM', stopChatsAutoSync);
  }
  const vpsDirectBootTimer = setTimeout(() => {
    try { require('./vps-public-direct').resumeIfEnabled(vpsDirectCtx()).catch(() => {}); } catch { /* */ }
  }, 20000);
  if (vpsDirectBootTimer && typeof vpsDirectBootTimer.unref === 'function') vpsDirectBootTimer.unref();
  try { require('./app-updater').startAutoCheckLoop(); } catch { /* */ }
  bindAionUiPluginHostContext();
  const loadedAionPlugin = aionuiPluginManager.getLoadedPlugin();
  activateAionUiPluginHooks(loadedAionPlugin);
});
