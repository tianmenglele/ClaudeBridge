'use strict';
/**
 * ACP stdio proxy — rewrites VPS virtual image/link paths to local Windows paths
 * for AionUi LocalImageView, without ever sending real drive letters upstream.
 *
 * CLI: node acp-stdio-proxy.js --cc-remote <path> [--mounts <path>] [--prefs <path>] --host ...
 * Never write diagnostic logs to stdout (JSON-RPC only). Always windowsHide on spawn.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');

const acpBridge = require('./acp-bridge');
const privacy = require('../mcp-server/privacy-shield');
const rpcHelpers = require('./acp-proxy/rpc-helpers');
const pathRewrite = require('./acp-proxy/path-rewrite');

const {
  parseProxyArgs,
  sessionIdOf,
  isAgentMessageChunk,
  getChunkContent,
  setChunkText,
  extractTextFromContent,
  createNdjsonFramer,
  writeLine,
  isLoopbackUrlHost,
  normalizeConfigOptionKey,
  cloneConfigOptions,
  buildFallbackConfigOption,
  mergeConfigOptionValue,
  rewriteParamsSessionId,
  buildContinuationPromptPayload,
  injectTeamRolesPolicyIntoPrompt,
  appendTextToPromptMessage,
  COMPACT_RETENTION_SUFFIX,
  detectCompactCommand,
  DEFAULT_DOWNLINK_TOOL_IMAGE_MAX_B64,
  slimDownlinkToolCallImages,
  compactIdleNoiseInText,
  compactUplinkMailboxNoise,
  extractPromptTexts,
  isPureIdleNotificationPrompt,
  hasTeamMailboxMarker,
  isNonRecoverableText,
  isRecoverableStdErr,
  isRecoverableRpcError,
  isTransportOrTimeoutResumeError,
  isMissingRemoteSessionError,
} = rpcHelpers;

const {
  DEFAULT_MEDIA_BASE_URL,
  classifyMediaKind,
  normalizeMediaBaseUrl,
  resolveMediaBaseUrl,
  buildMediaPlayerUrl,
  formatPathForAionUi,
  createPathResolver,
  resolveAionTempRoots,
  stageUplinkAttachments,
  rewriteMarkdownUrls,
  incompleteHoldIndex,
  createStreamRewriter,
  wrapSessionMcpServers,
  sanitizeUplinkPromptMessage,
  normalizeRemoteWsPath,
  isDuplicateWsReplay,
} = pathRewrite;

const REMOTE_WS_PATH_TEST_RE = /\/home\/[^/\s"'`<>|]+\/\.ws\/p-[0-9a-f]+/i;

function resolveAionUiProxyHooks(options = {}) {
  const injectedTeamRoles = options && options.teamRoles;
  const injectedModelRouting = options && options.modelRouting;
  if (injectedTeamRoles !== undefined || injectedModelRouting !== undefined) {
    return {
      teamRoles: injectedTeamRoles || null,
      modelRouting: injectedModelRouting || null,
    };
  }
  try {
    const pm = require('./aionui-plugin-manager').getDefaultPluginManager();
    const plugin = pm && typeof pm.getLoadedPlugin === 'function' ? pm.getLoadedPlugin() : null;
    const hooks = plugin && typeof plugin.getProxyHooks === 'function' ? plugin.getProxyHooks() : null;
    return {
      teamRoles: (hooks && hooks.teamRoles) || null,
      modelRouting: (hooks && hooks.modelRouting) || null,
    };
  } catch {
    return { teamRoles: null, modelRouting: null };
  }
}

/**
 * Run stdio proxy process. Returns Promise<exitCode>.
 */
function ensureBridgeMcpReady(mediaBaseUrl, opts = {}) {
  if (opts && opts.skipMcpPreflight === true) {
    return Promise.resolve({ ok: true, skipped: 'disabled' });
  }
  if (process.env.CLAUDEBRIDGE_SKIP_MCP_PREFLIGHT === '1') {
    return Promise.resolve({ ok: true, skipped: 'env-disabled' });
  }
  const base = normalizeMediaBaseUrl(mediaBaseUrl) || DEFAULT_MEDIA_BASE_URL;
  let u;
  try {
    const force = !!(opts && opts.force);
    const useFast = !force && !(opts && opts.fast === false);
    const qs = force ? '?force=1' : (useFast ? '?fast=1' : '');
    u = new URL(`/api/bridge/mcp-tunnel/ensure${qs}`, base);
  } catch {
    return Promise.resolve({ ok: false, error: 'invalid-url' });
  }
  if (!isLoopbackUrlHost(u.hostname)) {
    return Promise.resolve({ ok: false, error: 'non-loopback-blocked' });
  }
  const timeoutMs = Math.max(500, Math.min(30000, Number(opts && opts.timeoutMs) || 18000));
  const transport = u.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    const req = transport.request(u, {
      method: 'POST',
      timeout: timeoutMs,
      headers: {
        Origin: base,
        'Content-Type': 'application/json',
        'Content-Length': 2,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          finish(j && typeof j === 'object' ? { ok: !!j.ok, ...j } : { ok: true });
        } else {
          finish({ ok: false, statusCode: res.statusCode, error: (j && j.error) || `HTTP ${res.statusCode}` });
        }
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* ignore */ }
      finish({ ok: false, error: 'preflight-timeout' });
    });
    req.on('error', (err) => {
      finish({ ok: false, error: err && err.message ? err.message : String(err) });
    });
    req.end('{}');
  });
}

async function runProxy(options = {}) {
  const parsed = options.parsedArgs || parseProxyArgs(options.argv || process.argv.slice(2));
  const ccRemotePath = parsed.ccRemote || (typeof acpBridge.resolveCcRemotePath === 'function'
    ? acpBridge.resolveCcRemotePath()
    : '') || '';
  if (!ccRemotePath) {
    process.stderr.write('acp-stdio-proxy: missing --cc-remote / cc-remote.exe\n');
    return 1;
  }

  const inStream = options.inStream || process.stdin;
  const outStream = options.outStream || process.stdout;
  const mountsPath = parsed.mountsPath || acpBridge.mountsFilePath();
  const prefsPath = parsed.prefsPath || '';
  if (!parsed.mountsPath && typeof acpBridge.syncSandboxConfig === 'function') {
    try {
      const uiPrefs = require('./ui-prefs');
      const sshHost = typeof acpBridge.resolvePreferredSshHost === 'function' ? acpBridge.resolvePreferredSshHost('') : '';
      if (sshHost) {
        acpBridge.syncSandboxConfig({ sshHost, prefs: uiPrefs.load() });
      }
    } catch { /* best-effort mount sync on session boot */ }
  }
  const resolver = createPathResolver({
    mountsPath,
    prefsPath,
    cwd: process.cwd(),
    existsSync: options.existsSync,
    readFileSync: options.readFileSync,
    realpathSync: options.realpathSync,
    statSync: options.statSync,
  });
  const mediaBaseUrl = resolveMediaBaseUrl({
    mediaBaseUrl: options.mediaBaseUrl || parsed.mediaBaseUrl,
    argv: [],
  });
  const preflightBase = normalizeMediaBaseUrl(options.mcpPreflightUrl) || mediaBaseUrl;
  const preflightTimeoutMs = Number(options.mcpPreflightTimeoutMs) || 18000;
  const preflightCacheMs = options.mcpPreflightCacheMs != null ? Math.max(0, Number(options.mcpPreflightCacheMs)) : 60000;
  const shouldPreflight = !options.skipMcpPreflight
    && process.env.CLAUDEBRIDGE_SKIP_MCP_PREFLIGHT !== '1'
    && (!options.spawnImpl || !!options.mcpPreflightUrl);

  const rewriter = createStreamRewriter({
    resolve: (url, ctx) => resolver.resolve(url, ctx),
    cwd: process.cwd(),
    mediaBaseUrl,
  });

  const pendingReqCwd = new Map(); // rpc id -> cwd
  const pendingReqSid = new Map(); // rpc id -> sessionId (for load/resume)
  const pendingRemappedLoadById = new Map(); // rpc id -> { rawSid, mappedSid, usedRemap }
  const sessionCwd = new Map(); // sessionId -> cwd
  const sessionTurnRaw = new Map(); // sessionId -> accumulated raw agent_message_chunk text in current text run
  const sessionTurnHasWsPath = new Map(); // sessionId -> whether current text run contains a remote ws path
  const lastAuthoritativeUsageBySession = new Map(); // sessionId -> latest single-step usage_update snapshot (bounded)
  const MAX_AUTH_USAGE_SESSIONS = 64;
  function recordAuthoritativeUsage(sidKey, used, size) {
    const key = String(sidKey || '__default__');
    if (lastAuthoritativeUsageBySession.has(key)) lastAuthoritativeUsageBySession.delete(key);
    lastAuthoritativeUsageBySession.set(key, { used, size: Number(size) || 0, at: Date.now() });
    while (lastAuthoritativeUsageBySession.size > MAX_AUTH_USAGE_SESSIONS) {
      const oldestKey = lastAuthoritativeUsageBySession.keys().next().value;
      if (oldestKey === undefined) break;
      lastAuthoritativeUsageBySession.delete(oldestKey);
    }
  }
  const sessionRuleInjected = new Set(); // sessionId -> first-turn team-roles reminder already sent
  const pendingSyntheticRpc = new Map(); // synthetic rpc id -> { resolve, timer }
  const sessionAppliedModel = new Map(); // sessionId -> last model applied by proxy
  const sessionAppliedEffort = new Map(); // sessionId -> last effort applied by proxy
  const sessionConfigOptions = new Map(); // sessionId -> cached configOptions[]
  const deferredConfigBySession = new Map(); // sessionId -> Map<normCid, { configId, value }>
  const deferredFlushInFlight = new Map(); // sessionId -> Promise<boolean>
  const deferredManualOverrideBySid = new Map(); // sessionId -> Set<'model'|'effort'>
  const sessionSawConfigUpdateDuringRpc = new Set(); // sessionId -> cc-remote emitted config_option_update during synthetic rpc
  const sessionTurnMetaByPromptId = new Map(); // prompt rpc id -> telemetry context
  const sessionLastDomainBySid = new Map(); // sessionId -> most recent chosen domainId
  const TURN_META_MAX_AGE_MS = 30 * 60 * 1000;
  function pruneTurnMetaMap() {
    if (sessionTurnMetaByPromptId.size <= 100) return;
    const cutoff = Date.now() - TURN_META_MAX_AGE_MS;
    for (const [k, v] of sessionTurnMetaByPromptId.entries()) {
      if (!v || Number(v.startedAt || 0) < cutoff) {
        sessionTurnMetaByPromptId.delete(k);
      }
    }
  }
  let syntheticSeq = 0;
  let cachedRolesRaw = { path: '', mtimeMs: -1, size: -1, data: null };
  let cachedQuotaSnap = { key: '', at: 0, mtimeMs: -1, size: -1, data: null };
  const QUOTA_CACHE_TTL_MS = 5000;
  let cachedCatalogUpgrade = { at: 0, mtimeMs: -1, size: -1, upgradedAt: 0 };
  const CATALOG_CHECK_INTERVAL_MS = 5000;
  function readCatalogUpgradedAt() {
    const now = Date.now();
    if (now - cachedCatalogUpgrade.at < CATALOG_CHECK_INTERVAL_MS) return cachedCatalogUpgrade.upgradedAt;
    cachedCatalogUpgrade.at = now;
    try {
      const dataHome = require('../config').resolveDataHome();
      const catPath = options.catalogPath || path.join(dataHome, 'vps-claude-catalog.json');
      const st = fs.statSync(catPath);
      if (st.mtimeMs === cachedCatalogUpgrade.mtimeMs && st.size === cachedCatalogUpgrade.size) {
        return cachedCatalogUpgrade.upgradedAt;
      }
      const raw = JSON.parse(fs.readFileSync(catPath, 'utf8'));
      const ts = Number(raw && raw.upgradedAt) || 0;
      cachedCatalogUpgrade = { at: now, mtimeMs: st.mtimeMs, size: st.size, upgradedAt: ts };
      return ts;
    } catch {
      return cachedCatalogUpgrade.upgradedAt;
    }
  }
  let lastMcpReadyAt = 0;
  const pluginHooks = resolveAionUiProxyHooks(options);
  const aionuiTeamRoles = pluginHooks.teamRoles;
  const modelRouting = pluginHooks.modelRouting;
  const rolesPath = options.rolesPath !== undefined
    ? options.rolesPath
    : (parsed.rolesPath || (options.spawnImpl ? '' : (aionuiTeamRoles && typeof aionuiTeamRoles.defaultStorePath === 'function' ? aionuiTeamRoles.defaultStorePath() : '')));
  let proxyHostKey = 'default';
  {
    const fwd = Array.isArray(parsed.forwardArgs) ? parsed.forwardArgs : [];
    for (let i = 0; i < fwd.length; i += 1) {
      const arg = String(fwd[i] || '');
      if (arg === '--host' && fwd[i + 1] != null) {
        const hv = String(fwd[i + 1] || '').trim().toLowerCase();
        if (hv) proxyHostKey = hv;
        break;
      }
      if (arg.startsWith('--host=')) {
        const hv = arg.slice('--host='.length).trim().toLowerCase();
        if (hv) proxyHostKey = hv;
        break;
      }
    }
  }
  const sessionRemapPath = options.sessionRemapPath !== undefined
    ? String(options.sessionRemapPath || '').trim()
    : (options.spawnImpl ? '' : path.join(require('../config').resolveDataHome(), 'acp-session-remap.json'));
  const SESSION_REMAP_MAX_ENTRIES = 200;
  const SESSION_REMAP_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  let cachedSessionRemap = { mtimeMs: -1, size: -1, entries: {} };
  let lastKnownCwd = process.cwd();

  function loadRolesJsonCached(sp) {
    if (!sp) return null;
    try {
      const st = fs.statSync(sp);
      if (
        cachedRolesRaw.path === sp
        && cachedRolesRaw.mtimeMs === st.mtimeMs
        && cachedRolesRaw.size === st.size
        && cachedRolesRaw.data
      ) {
        return cachedRolesRaw.data;
      }
      const parsedJson = JSON.parse(fs.readFileSync(sp, 'utf8'));
      cachedRolesRaw = { path: sp, mtimeMs: st.mtimeMs, size: st.size, data: parsedJson };
      return parsedJson;
    } catch {
      return null;
    }
  }

  function extractFourPoolQuotaCached(routingOpts) {
    const snapPath = (routingOpts && routingOpts.limitsSnapshotPath)
      ? path.resolve(String(routingOpts.limitsSnapshotPath))
      : path.join(
        require('../config').resolveDataHome(),
        'ai-limits-snapshot.json',
      );
    const now = Date.now();
    let exists = false;
    let mtimeMs = -1;
    let size = -1;
    try {
      const st = fs.statSync(snapPath);
      exists = true;
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch { /* missing snapshot */ }
    const key = snapPath;
    if (
      exists
      && cachedQuotaSnap.data
      && cachedQuotaSnap.key === key
      && cachedQuotaSnap.mtimeMs === mtimeMs
      && cachedQuotaSnap.size === size
      && (now - cachedQuotaSnap.at) < QUOTA_CACHE_TTL_MS
    ) {
      return cachedQuotaSnap.data;
    }
    if (!modelRouting || typeof modelRouting.extractFourPoolQuota !== 'function') return null;
    const data = modelRouting.extractFourPoolQuota(null, routingOpts);
    if (exists) {
      cachedQuotaSnap = { key, at: now, mtimeMs, size, data };
    } else {
      cachedQuotaSnap = { key: '', at: 0, mtimeMs: -1, size: -1, data: null };
    }
    return data;
  }

  function syncAppliedSelectionsFromConfigOptions(sid, optsList) {
    if (!sid || !Array.isArray(optsList)) return;
    for (const opt of optsList) {
      if (!opt || typeof opt !== 'object') continue;
      const oid = String(opt.id || '').trim().toLowerCase();
      const ocat = String(opt.category || '').trim().toLowerCase();
      const val = opt.currentValue != null ? opt.currentValue : opt.current_value;
      if (val == null || String(val).trim() === '') continue;
      const sVal = String(val).trim();
      if (oid === 'model' || ocat === 'model') {
        sessionAppliedModel.set(sid, sVal);
      } else if (
        oid === 'effort'
        || oid === 'thought_level'
        || oid === 'reasoning_effort'
        || ocat === 'thought_level'
        || ocat === 'reasoning_effort'
      ) {
        sessionAppliedEffort.set(sid, sVal);
      }
    }
  }

  function emitSyntheticConfigOptionUpdate(sid, configOptions) {
    if (!sid || !Array.isArray(configOptions) || !configOptions.length) return;
    emitToClient({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions,
        },
      },
    });
  }

  function sendSyntheticRpc(method, params, timeoutMs = 20000) {
    if (!child || !child.stdin || child.stdin.destroyed || shuttingDown) {
      return Promise.resolve({ error: { code: -32603, message: 'child_unavailable' } });
    }
    const id = `__cb_mr_${++syntheticSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSyntheticRpc.delete(id);
        resolve({ error: { code: -32603, message: `synthetic_timeout:${method}` } });
      }, timeoutMs);
      pendingSyntheticRpc.set(id, {
        resolve: (respMsg) => {
          clearTimeout(timer);
          pendingSyntheticRpc.delete(id);
          resolve(respMsg || { error: { code: -32603, message: 'empty_response' } });
        },
        timer,
      });
      try {
        writeLine(child.stdin, {
          jsonrpc: '2.0',
          id,
          method,
          params,
        });
      } catch (err) {
        clearTimeout(timer);
        pendingSyntheticRpc.delete(id);
        resolve({ error: { code: -32603, message: err && err.message ? err.message : 'write_failed' } });
      }
    });
  }

  function sendSyntheticConfigOption(sid, configId, value, timeoutMs = 4000) {
    if (!sid || !configId || !value) return Promise.resolve(false);
    sessionSawConfigUpdateDuringRpc.delete(sid);
    return sendSyntheticRpc('session/set_config_option', {
      sessionId: sid,
      configId,
      value,
    }, timeoutMs).then((respMsg) => {
      if (!respMsg || respMsg.error) {
        return false;
      }
      const resObj = respMsg.result && typeof respMsg.result === 'object' ? respMsg.result : null;
      let nextOpts = resObj
        ? cloneConfigOptions(Array.isArray(resObj.configOptions) ? resObj.configOptions : resObj.config_options)
        : null;
      if (!nextOpts || !nextOpts.length) {
        const cached = sessionConfigOptions.get(sid);
        if (Array.isArray(cached) && cached.length) {
          nextOpts = mergeConfigOptionValue(cached, configId, value);
        } else {
          nextOpts = [buildFallbackConfigOption(configId, value)];
        }
      }
      if (nextOpts && nextOpts.length) {
        sessionConfigOptions.set(sid, nextOpts);
        if (!sessionSawConfigUpdateDuringRpc.has(sid)) {
          emitSyntheticConfigOptionUpdate(sid, nextOpts);
        }
      }
      sessionSawConfigUpdateDuringRpc.delete(sid);
      return true;
    });
  }

  async function flushDeferredConfigForSession(sid, timeoutMs = 8000) {
    if (!sid) return false;
    while (true) {
      if (activePrompt && (!activePrompt.sessionId || activePrompt.sessionId === sid)) {
        return false;
      }
      if (deferredFlushInFlight.has(sid)) {
        await deferredFlushInFlight.get(sid).catch(() => {});
        continue;
      }
      const q = deferredConfigBySession.get(sid);
      if (!q || !q.size) return true;
      const runFlush = (async () => {
        const entries = [...q.entries()].sort((a, b) => {
          if (a[0] === 'model' && b[0] !== 'model') return -1;
          if (b[0] === 'model' && a[0] !== 'model') return 1;
          return 0;
        });
        let allOk = true;
        for (const [normCid, item] of entries) {
          if (activePrompt && (!activePrompt.sessionId || activePrompt.sessionId === sid)) {
            allOk = false;
            break;
          }
          const ok = await sendSyntheticConfigOption(sid, item.configId, item.value, timeoutMs).catch(() => false);
          if (ok) {
            const cur = q.get(normCid);
            if (cur && cur.value === item.value) q.delete(normCid);
            if (normCid === 'model') sessionAppliedModel.set(sid, String(item.value));
            else if (normCid === 'effort') sessionAppliedEffort.set(sid, String(item.value));
          } else {
            allOk = false;
          }
        }
        if (q.size === 0) deferredConfigBySession.delete(sid);
        return allOk;
      })();
      deferredFlushInFlight.set(sid, runFlush);
      let okAll = false;
      try {
        okAll = await runFlush;
      } finally {
        if (deferredFlushInFlight.get(sid) === runFlush) {
          deferredFlushInFlight.delete(sid);
        }
      }
      const rem = deferredConfigBySession.get(sid);
      if (!okAll || !rem || !rem.size) return okAll;
    }
  }

  function buildRootsForCwd(cwd) {
    const roots = [];
    const seen = new Set();
    const pushRoot = (rawPath, role, alias, virt) => {
      const s = String(rawPath || '').trim();
      if (!s) return;
      let abs;
      try { abs = path.resolve(s); } catch { return; }
      const key = privacy.normalizePathKey(abs);
      if (seen.has(key)) return;
      seen.add(key);
      roots.push({
        rawPath: abs,
        realPath: abs,
        role,
        alias,
        virtual: virt,
      });
    };
    const activeCwd = String(cwd || lastKnownCwd || process.cwd()).trim();
    if (activeCwd) pushRoot(activeCwd, 'workspace', 'workspace', '/workspace');
    for (const m of resolver.refreshMounts()) {
      if (m && m.host && m.virtual) {
        const alias = m.virtual.startsWith('/extra/') ? m.virtual.slice('/extra/'.length) : m.virtual.replace(/^\/+/, '');
        pushRoot(m.host, 'extra', alias || 'extra', m.virtual);
      }
    }
    return roots;
  }

  let started = false;
  let endedEarly = false;
  const earlyChunks = [];
  let uplinkChain = Promise.resolve();
  const handleDataBeforeReady = (chunk) => {
    if (!started) earlyChunks.push(chunk);
  };
  const handleEndBeforeReady = () => {
    if (!started) endedEarly = true;
  };
  inStream.on('data', handleDataBeforeReady);
  inStream.on('end', handleEndBeforeReady);

  // CRITICAL: Keep mcpPreflightGate strictly before cc-remote spawn.
  if (shouldPreflight) {
    const preRes = await ensureBridgeMcpReady(preflightBase, { timeoutMs: preflightTimeoutMs });
    if (preRes && preRes.ok) lastMcpReadyAt = Date.now();
  }

  const childEnv = { ...(options.env || process.env) };
  if (!childEnv.CC_REMOTE_SSH && childEnv.CLAUDEBRIDGE_DISABLE_SSH_SHIM !== '1') {
    const shimPath = path.resolve(__dirname, 'ssh-privacy-shim.js');
    const nodeBin = !/\s/.test(process.execPath) ? process.execPath : 'node';
    if (fs.existsSync(shimPath) && !/\s/.test(shimPath) && !/\s/.test(nodeBin)) {
      childEnv.CC_REMOTE_SSH = `${nodeBin} ${shimPath}`;
      if (mountsPath) childEnv.CLAUDEBRIDGE_SHIM_MOUNTS_PATH = mountsPath;
      if (prefsPath) childEnv.CLAUDEBRIDGE_SHIM_PREFS_PATH = prefsPath;
      if (process.env.CLAUDEBRIDGE_SSH_MUX_PIPE && !childEnv.CLAUDEBRIDGE_SSH_MUX_PIPE) {
        childEnv.CLAUDEBRIDGE_SSH_MUX_PIPE = process.env.CLAUDEBRIDGE_SSH_MUX_PIPE;
      }
    }
  }

  let cancelRecoverySleep = null;
  const RESPAWN_WINDOW_MS = 5 * 60 * 1000;
  const maxRespawns = options.maxRespawns != null ? Math.max(0, Number(options.maxRespawns)) : 3;
  const minChildUptimeMs = options.minChildUptimeMs != null ? Math.max(0, Number(options.minChildUptimeMs)) : 1500;
  const initTimeoutMs = options.recoveryInitTimeoutMs != null ? Math.max(100, Number(options.recoveryInitTimeoutMs)) : 20000;
  const resumeTimeoutMs = options.recoveryResumeTimeoutMs != null ? Math.max(100, Number(options.recoveryResumeTimeoutMs)) : 25000;

  let lastInitParams = null;
  let activeSessionId = '';
  const pendingBootstrapById = new Map(); // rpc id -> { cwd, mcpServers, sid }
  const sessionBootstrapById = new Map(); // sessionId -> { cwd, mcpServers }
  const pendingResumeSessionNew = new Map(); // rpc id -> { wrappedMsg, retried, oldResumeSid, attemptedResumeSid }
  const staleSessionAliasToReal = new Map(); // oldResumeSid -> freshRealSid
  const realSessionToClientSid = new Map(); // freshRealSid -> clientExpectedOldSid
  function readRemapEntriesFromDisk(force = false) {
    if (!sessionRemapPath) return {};
    try {
      const st = fs.statSync(sessionRemapPath);
      if (!force && st.mtimeMs === cachedSessionRemap.mtimeMs && st.size === cachedSessionRemap.size) {
        return cachedSessionRemap.entries;
      }
      const raw = JSON.parse(fs.readFileSync(sessionRemapPath, 'utf8'));
      const src = (raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object')
        ? raw.entries
        : {};
      const cutoff = Date.now() - SESSION_REMAP_TTL_MS;
      const clean = {};
      for (const [k, v] of Object.entries(src)) {
        if (!v || typeof v !== 'object') continue;
        const freshSid = String(v.freshSid || '').trim();
        const updatedAt = Number(v.updatedAt) || 0;
        if (freshSid && updatedAt >= cutoff) {
          clean[k] = { freshSid, updatedAt };
        }
      }
      cachedSessionRemap = { mtimeMs: st.mtimeMs, size: st.size, entries: clean };
      return clean;
    } catch {
      return {};
    }
  }
  function lookupPersistedSessionRemap(oldSid) {
    const start = String(oldSid || '').trim();
    if (!start) return '';
    let cur = start;
    const visited = new Set([cur]);
    let found = false;
    for (let hop = 0; hop < 8; hop += 1) {
      if (!staleSessionAliasToReal.has(cur)) break;
      const nxt = String(staleSessionAliasToReal.get(cur) || '').trim();
      if (!nxt || visited.has(nxt)) break;
      visited.add(nxt);
      cur = nxt;
      found = true;
    }
    if (sessionRemapPath) {
      const entries = readRemapEntriesFromDisk(false);
      for (let hop = 0; hop < 8; hop += 1) {
        const rec = entries[`${proxyHostKey}|${cur}`];
        const nxt = rec && rec.freshSid ? String(rec.freshSid).trim() : '';
        if (!nxt || visited.has(nxt)) break;
        visited.add(nxt);
        cur = nxt;
        found = true;
      }
    }
    if (found && cur !== start) {
      staleSessionAliasToReal.set(start, cur);
      return cur;
    }
    return '';
  }
  function syncSleepMs(ms) {
    const waitMs = Math.max(1, Number(ms) || 1);
    try {
      if (typeof SharedArrayBuffer === 'function' && typeof Atomics === 'object' && typeof Atomics.wait === 'function') {
        const sab = new SharedArrayBuffer(4);
        Atomics.wait(new Int32Array(sab), 0, 0, waitMs);
        return;
      }
    } catch { /* fallback below */ }
    const endAt = Date.now() + waitMs;
    while (Date.now() < endAt) { /* tiny sync fallback */ }
  }
  function writeSessionRemapEntries(entries) {
    if (!sessionRemapPath) return false;
    let tmpPath = '';
    try {
      fs.mkdirSync(path.dirname(sessionRemapPath), { recursive: true });
      const now = Date.now();
      tmpPath = `${sessionRemapPath}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, entries }, null, 2), 'utf8');
      try {
        fs.renameSync(tmpPath, sessionRemapPath);
      } catch (renameErr) {
        if (renameErr && (renameErr.code === 'EPERM' || renameErr.code === 'EBUSY')) {
          syncSleepMs(25);
          fs.renameSync(tmpPath, sessionRemapPath);
        } else {
          throw renameErr;
        }
      }
      tmpPath = '';
      try {
        const st = fs.statSync(sessionRemapPath);
        cachedSessionRemap = { mtimeMs: st.mtimeMs, size: st.size, entries };
      } catch { /* ignore */ }
      return true;
    } catch {
      if (tmpPath) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
      return false;
    }
  }
  function deleteStaleSessionRemap(rawSid, mappedSid) {
    const o = String(rawSid || '').trim();
    const f = String(mappedSid || '').trim();
    if (!o && !f) return;
    if (o) staleSessionAliasToReal.delete(o);
    if (f) {
      for (const [k, v] of [...staleSessionAliasToReal.entries()]) {
        if (v === f) staleSessionAliasToReal.delete(k);
      }
      if (!o || realSessionToClientSid.get(f) === o) {
        realSessionToClientSid.delete(f);
      }
    }
    if (sessionRemapPath) {
      const entries = { ...readRemapEntriesFromDisk(true) };
      const prefix = `${proxyHostKey}|`;
      let changed = false;
      if (o && Object.prototype.hasOwnProperty.call(entries, `${prefix}${o}`)) {
        delete entries[`${prefix}${o}`];
        changed = true;
      }
      if (f) {
        for (const [k, v] of Object.entries(entries)) {
          if (k.startsWith(prefix) && v && v.freshSid === f) {
            delete entries[k];
            changed = true;
          }
        }
      }
      if (changed) {
        writeSessionRemapEntries(entries);
      }
    }
    try {
      process.stderr.write(`[acp-stdio-proxy] cleared stale remap ${o} -> ${f} after -32002\n`);
    } catch { /* ignore */ }
  }
  function persistStaleSessionAlias(oldSid, freshSid) {
    if (!sessionRemapPath) return;
    const o = String(oldSid || '').trim();
    const f = String(freshSid || '').trim();
    if (!o || !f || o === f) return;
    const now = Date.now();
    const cutoff = now - SESSION_REMAP_TTL_MS;
    const entries = { ...readRemapEntriesFromDisk(true) };
    const prefix = `${proxyHostKey}|`;
    entries[`${prefix}${o}`] = { freshSid: f, updatedAt: now };
    for (const [k, v] of Object.entries(entries)) {
      if (!v || typeof v !== 'object' || !v.freshSid || (Number(v.updatedAt) || 0) < cutoff) {
        delete entries[k];
        continue;
      }
      if (k.startsWith(prefix) && v.freshSid === o) {
        entries[k] = { freshSid: f, updatedAt: now };
      }
    }
    const keys = Object.keys(entries);
    if (keys.length > SESSION_REMAP_MAX_ENTRIES) {
      keys.sort((a, b) => (Number(entries[b].updatedAt) || 0) - (Number(entries[a].updatedAt) || 0));
      const keep = {};
      for (let i = 0; i < SESSION_REMAP_MAX_ENTRIES; i += 1) {
        keep[keys[i]] = entries[keys[i]];
      }
      Object.keys(entries).forEach((k) => { if (!keep[k]) delete entries[k]; });
    }
    writeSessionRemapEntries(entries);
  }
  function recordStaleSessionAlias(oldSid, freshSid) {
    const o = String(oldSid || '').trim();
    const f = String(freshSid || '').trim();
    if (!o || !f || o === f) return;
    staleSessionAliasToReal.set(o, f);
    for (const [k, v] of staleSessionAliasToReal.entries()) {
      if (v === o) staleSessionAliasToReal.set(k, f);
    }
    const clientSid = realSessionToClientSid.get(o) || o;
    realSessionToClientSid.delete(o);
    if (clientSid && clientSid !== f) {
      realSessionToClientSid.set(f, clientSid);
    }
    if (deferredConfigBySession.has(o)) {
      const oldQ = deferredConfigBySession.get(o);
      deferredConfigBySession.delete(o);
      const nextQ = deferredConfigBySession.get(f) || new Map();
      for (const [k, v] of oldQ.entries()) {
        if (!nextQ.has(k)) nextQ.set(k, v);
      }
      if (nextQ.size) deferredConfigBySession.set(f, nextQ);
    }
    if (deferredManualOverrideBySid.has(o)) {
      const oldSet = deferredManualOverrideBySid.get(o);
      deferredManualOverrideBySid.delete(o);
      const nextSet = deferredManualOverrideBySid.get(f) || new Set();
      for (const k of oldSet.values()) nextSet.add(k);
      if (nextSet.size) deferredManualOverrideBySid.set(f, nextSet);
    }
    persistStaleSessionAlias(o, f);
    try {
      process.stderr.write(`[acp-stdio-proxy] mapped stale session ${o} -> ${f}\n`);
    } catch { /* ignore */ }
  }
  function emitToClient(obj) {
    if (obj && obj.method === 'session/update') {
      const rSid = sessionIdOf(obj);
      if (rSid && realSessionToClientSid.has(rSid)) {
        writeLine(outStream, rewriteParamsSessionId(obj, realSessionToClientSid.get(rSid), true));
        return;
      }
    }
    writeLine(outStream, obj);
  }
  let activePrompt = null; // { id, sessionId, forwardPayload, sawOutputOrTool, recoveredOnce }
  const CANCEL_GRACE_MS = 1300;
  const CANCELLED_PROMPT_IDS_MAX = 100;
  const cancelledPromptIds = new Set();
  let cancelGraceTimer = null;
  let cancelRequested = false;
  let stdinEnded = false;
  let shuttingDown = false;
  let childStderrTail = '';
  let childSpawnedAt = Date.now();
  let childGen = 0;
  const respawnTimestamps = [];
  let recoveringPromise = null;
  let runDoneResolve = null;

  function recordCancelledPromptId(id) {
    if (id == null) return;
    const key = String(id);
    if (cancelledPromptIds.has(key)) cancelledPromptIds.delete(key);
    cancelledPromptIds.add(key);
    while (cancelledPromptIds.size > CANCELLED_PROMPT_IDS_MAX) {
      const oldest = cancelledPromptIds.values().next().value;
      if (oldest === undefined) break;
      cancelledPromptIds.delete(oldest);
    }
  }

  function clearCancelGraceTimer() {
    if (cancelGraceTimer) {
      try { clearTimeout(cancelGraceTimer); } catch { /* ignore */ }
      cancelGraceTimer = null;
    }
  }

  function flushRewriterBuffers(sid = '') {
    try {
      if (sid) {
        sessionTurnRaw.delete(sid);
        sessionTurnHasWsPath.delete(sid);
        emitFlushChunks(sid);
      } else {
        sessionTurnRaw.clear();
        sessionTurnHasWsPath.clear();
        for (const [id, text] of rewriter.flushAll()) {
          emitToClient({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
            },
          });
        }
      }
    } catch { /* ignore */ }
  }

  function finishPromptAsCancelled(promptObj, fallbackSid = '') {
    if (!promptObj || !activePrompt) return false;
    const pid = promptObj.id;
    const psid = promptObj.sessionId || fallbackSid || '';
    if (pid != null && activePrompt.id != null && String(activePrompt.id) !== String(pid)) {
      return false;
    }
    clearCancelGraceTimer();
    activePrompt = null;
    flushRewriterBuffers(psid);
    if (pid != null) {
      sessionTurnMetaByPromptId.delete(String(pid));
      recordCancelledPromptId(pid);
      try {
        emitToClient({
          jsonrpc: '2.0',
          id: pid,
          result: { stopReason: 'cancelled' },
        });
      } catch { /* ignore */ }
    }
    if (psid) {
      setImmediate(() => {
        if (!closing && !shuttingDown && deferredConfigBySession.has(psid)) {
          flushDeferredConfigForSession(psid).catch(() => {});
        }
      });
    }
    return true;
  }

  function startCancelGraceTimer(targetPrompt, fallbackSid = '') {
    clearCancelGraceTimer();
    if (!targetPrompt) return;
    const expectedId = targetPrompt.id;
    cancelGraceTimer = setTimeout(() => {
      cancelGraceTimer = null;
      if (!activePrompt) return;
      if (expectedId != null && String(activePrompt.id) !== String(expectedId)) return;
      finishPromptAsCancelled(activePrompt, fallbackSid);
    }, CANCEL_GRACE_MS);
    if (cancelGraceTimer && typeof cancelGraceTimer.unref === 'function') {
      cancelGraceTimer.unref();
    }
  }

  function pruneRespawnTimestamps(now = Date.now()) {
    while (respawnTimestamps.length && (now - respawnTimestamps[0]) > RESPAWN_WINDOW_MS) {
      respawnTimestamps.shift();
    }
  }

  function flushAllPendingSynthetic(errMsg) {
    for (const [key, entry] of [...pendingSyntheticRpc.entries()]) {
      pendingSyntheticRpc.delete(key);
      try { clearTimeout(entry.timer); } catch { /* ignore */ }
      try { entry.resolve({ error: { code: -32603, message: errMsg || 'child_closed' } }); } catch { /* ignore */ }
    }
  }

  function canAutoRespawn(triggerKind, errText) {
    if (options.disableAutoRespawn === true) return false;
    if (stdinEnded || shuttingDown || closing || cancelRequested) return false;
    if (!lastInitParams || !activeSessionId) return false;
    if (maxRespawns <= 0) return false;
    if (isNonRecoverableText(errText) || isNonRecoverableText(childStderrTail)) return false;
    if (triggerKind === 'rpc_error') {
      if (!activePrompt || activePrompt.recoveredOnce) return false;
      return isRecoverableRpcError(errText);
    }
    const uptimeMs = Date.now() - childSpawnedAt;
    return uptimeMs >= minChildUptimeMs || isRecoverableStdErr(childStderrTail);
  }

  function emitActivePromptExhaustedError(message) {
    if (!activePrompt) return;
    const p = activePrompt;
    activePrompt = null;
    if (p.id != null) {
      sessionTurnMetaByPromptId.delete(String(p.id));
      const detailMsg = message || 'ACP proxy auto-recovery exhausted';
      try {
        // ACP reserves -32000 for AUTH_REQUIRED; use -32603 (Internal Error) so transient drops never misreport login expiry.
        writeLine(outStream, {
          jsonrpc: '2.0',
          id: p.id,
          error: {
            code: -32603,
            message: detailMsg,
            data: { details: detailMsg },
          },
        });
      } catch { /* ignore */ }
    }
  }

  function safeWriteToChild(lineOrObj) {
    if (!child || !child.stdin || child.stdin.destroyed) return false;
    try {
      if (typeof lineOrObj === 'string') {
        child.stdin.write(lineOrObj.endsWith('\n') ? lineOrObj : `${lineOrObj}\n`);
      } else {
        writeLine(child.stdin, lineOrObj);
      }
      return true;
    } catch {
      return false;
    }
  }

  let child = null;
  let closing = false;
  let downlink = null;
  let cleanupSignals = () => {};

  const finish = (code) => {
    if (closing) return;
    closing = true;
    shuttingDown = true;
    clearCancelGraceTimer();
    sessionTurnMetaByPromptId.clear();
    cleanupSignals();
    flushAllPendingSynthetic('proxy_closing');
    if (typeof options.onExit === 'function') options.onExit(code);
    if (runDoneResolve) {
      const r = runDoneResolve;
      runDoneResolve = null;
      r(code);
    }
  };

  function terminateChildQuietly(proc) {
    if (!proc) return;
    try { proc.removeAllListeners('close'); } catch { /* ignore */ }
    try { proc.removeAllListeners('error'); } catch { /* ignore */ }
    try { if (proc.stdout) proc.stdout.removeAllListeners(); } catch { /* ignore */ }
    try { if (proc.stderr) proc.stderr.removeAllListeners(); } catch { /* ignore */ }
    try { if (proc.stdin && !proc.stdin.destroyed) proc.stdin.end(); } catch { /* ignore */ }
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  }

  function spawnAndBindChild() {
    const gen = ++childGen;
    childStderrTail = '';
    childSpawnedAt = Date.now();
    const proc = (options.spawnImpl || spawn)(ccRemotePath, parsed.forwardArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnv,
    });
    child = proc;

    if (proc.stderr) {
      proc.stderr.on('data', (chunk) => {
        if (gen === childGen) {
          const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
          childStderrTail = (childStderrTail + s).slice(-2000);
        }
        try { process.stderr.write(chunk); } catch { /* ignore */ }
      });
    }

    if (proc.stdin) {
      proc.stdin.on('error', () => { /* ignore EPIPE during child drop/respawn */ });
    }

    if (proc.stdout) {
      proc.stdout.on('data', (chunk) => {
        if (gen !== childGen) return;
        downlink.push(chunk);
      });
      proc.stdout.on('end', () => {
        if (gen !== childGen) return;
        downlink.flush();
        if (!recoveringPromise && !canAutoRespawn('child_close', '')) {
          for (const [id, text] of rewriter.flushAll()) {
            writeLine(outStream, {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: id,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
              },
            });
          }
        }
      });
    }

    proc.on('error', (err) => {
      if (gen !== childGen) return;
      if (recoveringPromise) return;
      try { process.stderr.write(`acp-stdio-proxy spawn error: ${err && err.message ? err.message : err}\n`); } catch { /* */ }
      emitActivePromptExhaustedError(`ACP child spawn error: ${err && err.message ? err.message : err}`);
      finish(1);
    });

    proc.on('close', (code, signal) => {
      if (gen !== childGen) return;
      const exitCode = signal ? 1 : (code == null ? 0 : code);
      flushAllPendingSynthetic(`child_exited:${exitCode}`);
      if (recoveringPromise) return;
      if ((code !== 0 || signal) && canAutoRespawn('child_close', '')) {
        recoverChildSession(`child_exit_${signal || code}`);
        return;
      }
      if (activePrompt) {
        if (cancelRequested) {
          finishPromptAsCancelled(activePrompt, activePrompt.sessionId || activeSessionId);
        } else if (exitCode !== 0) {
          emitActivePromptExhaustedError(`ACP child exited unexpectedly (${signal || exitCode})`);
        }
      }
      sessionTurnMetaByPromptId.clear();
      finish(exitCode);
    });

    return proc;
  }

  function recoverChildSession(reason) {
    if (recoveringPromise) return recoveringPromise;
    if (stdinEnded || shuttingDown || closing) return Promise.resolve(false);
    if (cancelRequested) {
      if (activePrompt) finishPromptAsCancelled(activePrompt, activePrompt.sessionId || activeSessionId);
      return Promise.resolve(false);
    }
    pruneRespawnTimestamps();
    if (respawnTimestamps.length >= maxRespawns) {
      try { process.stderr.write(`[acp-stdio-proxy] auto-recovery exhausted (${maxRespawns} attempts / 5m) reason=${reason}\n`); } catch { /* ignore */ }
      emitActivePromptExhaustedError('ACP proxy auto-recovery exhausted');
      finish(1);
      return Promise.resolve(false);
    }

    const attempt = respawnTimestamps.length + 1;
    respawnTimestamps.push(Date.now());
    const targetSid = activeSessionId;
    const bootstrap = sessionBootstrapById.get(targetSid) || { cwd: cwdForSession(targetSid), mcpServers: [] };
    const savedPrompt = activePrompt ? { ...activePrompt } : null;
    if (savedPrompt && savedPrompt.recoveredOnce) {
      emitActivePromptExhaustedError('ACP proxy auto-recovery exhausted');
      finish(1);
      return Promise.resolve(false);
    }

    try { process.stderr.write(`[acp-stdio-proxy] recovering session=${targetSid} attempt=${attempt}/${maxRespawns} reason=${reason}\n`); } catch { /* ignore */ }

    const runRecovery = async () => {
      const resumeParams = {
        sessionId: targetSid,
        cwd: bootstrap.cwd || cwdForSession(targetSid),
        mcpServers: Array.isArray(bootstrap.mcpServers) ? bootstrap.mcpServers : [],
      };
      let effectiveSid = targetSid;
      while (true) {
        if (cancelRequested || stdinEnded || shuttingDown || closing) return false;
        const currentAttempt = respawnTimestamps.length;
        const stepBackoffMs = options.respawnBackoffMs != null
          ? Math.max(0, Number(options.respawnBackoffMs))
          : ([800, 2000, 4000][Math.min(currentAttempt - 1, 2)] || (800 * currentAttempt));
        try {
          const oldProc = child;
          flushAllPendingSynthetic('recovering');
          // 崩溃重连前先冲刷并清空悬空的部分流缓冲，避免残余文本混入恢复后的会话
          flushRewriterBuffers('');
          terminateChildQuietly(oldProc);
          if (stepBackoffMs > 0) {
            await new Promise((resolveSleep) => {
              const t = setTimeout(() => {
                if (cancelRecoverySleep === wake) cancelRecoverySleep = null;
                resolveSleep();
              }, stepBackoffMs);
              const wake = () => {
                clearTimeout(t);
                if (cancelRecoverySleep === wake) cancelRecoverySleep = null;
                resolveSleep();
              };
              cancelRecoverySleep = wake;
            });
          }
          if (cancelRequested || stdinEnded || shuttingDown || closing) return false;

          spawnAndBindChild();

          const initResp = await sendSyntheticRpc('initialize', lastInitParams, initTimeoutMs);
          if (cancelRequested || stdinEnded || shuttingDown || closing) return false;
          if (!initResp || initResp.error) {
            throw new Error(`initialize_failed:${JSON.stringify(initResp && initResp.error || 'unknown')}`);
          }

          let resumeResp = await sendSyntheticRpc('session/resume', resumeParams, resumeTimeoutMs);
          if (cancelRequested || stdinEnded || shuttingDown || closing) return false;
          if (resumeResp && resumeResp.error) {
            const resumeErrTxt = JSON.stringify(resumeResp.error);
            const isTransportOrTimeout = isTransportOrTimeoutResumeError(resumeErrTxt);
            if (isMissingRemoteSessionError(resumeResp.error, childStderrTail)) {
              const freshResp = await sendSyntheticRpc('session/new', {
                cwd: resumeParams.cwd,
                mcpServers: resumeParams.mcpServers,
              }, resumeTimeoutMs);
              if (cancelRequested || stdinEnded || shuttingDown || closing) return false;
              const freshSid = freshResp && freshResp.result ? String(freshResp.result.sessionId || freshResp.result.session_id || '') : '';
              if (freshResp && !freshResp.error && freshSid) {
                recordStaleSessionAlias(targetSid, freshSid);
                activeSessionId = freshSid;
                effectiveSid = freshSid;
                sessionCwd.set(freshSid, resumeParams.cwd);
                rewriter.setSessionCwd(freshSid, resumeParams.cwd);
                sessionBootstrapById.set(freshSid, { cwd: resumeParams.cwd, mcpServers: resumeParams.mcpServers });
                resumeResp = freshResp;
              } else {
                throw new Error(`session_new_fallback_failed:${JSON.stringify((freshResp && freshResp.error) || 'unknown')}`);
              }
            } else if (!isTransportOrTimeout && !isNonRecoverableText(resumeErrTxt)) {
              resumeResp = await sendSyntheticRpc('session/load', resumeParams, resumeTimeoutMs);
              if (cancelRequested || stdinEnded || shuttingDown || closing) return false;
              if (resumeResp && resumeResp.error && isMissingRemoteSessionError(resumeResp.error, childStderrTail)) {
                const freshResp = await sendSyntheticRpc('session/new', {
                  cwd: resumeParams.cwd,
                  mcpServers: resumeParams.mcpServers,
                }, resumeTimeoutMs);
                if (cancelRequested || stdinEnded || shuttingDown || closing) return false;
                const freshSid = freshResp && freshResp.result ? String(freshResp.result.sessionId || freshResp.result.session_id || '') : '';
                if (freshResp && !freshResp.error && freshSid) {
                  recordStaleSessionAlias(targetSid, freshSid);
                  activeSessionId = freshSid;
                  effectiveSid = freshSid;
                  sessionCwd.set(freshSid, resumeParams.cwd);
                  rewriter.setSessionCwd(freshSid, resumeParams.cwd);
                  sessionBootstrapById.set(freshSid, { cwd: resumeParams.cwd, mcpServers: resumeParams.mcpServers });
                  resumeResp = freshResp;
                } else {
                  throw new Error(`session_new_fallback_failed:${JSON.stringify((freshResp && freshResp.error) || 'unknown')}`);
                }
              }
            }
          }
          if (!resumeResp || resumeResp.error) {
            throw new Error(`resume_failed:${JSON.stringify(resumeResp && resumeResp.error || 'unknown')}`);
          }
          break;
        } catch (attemptErr) {
          if (cancelRequested || stdinEnded || shuttingDown || closing) return false;
          const msgText = attemptErr && attemptErr.message ? attemptErr.message : String(attemptErr);
          if (isNonRecoverableText(msgText) || isNonRecoverableText(childStderrTail)) {
            throw attemptErr;
          }
          pruneRespawnTimestamps();
          if (respawnTimestamps.length >= maxRespawns) {
            throw attemptErr;
          }
          respawnTimestamps.push(Date.now());
          try {
            process.stderr.write(`[acp-stdio-proxy] recovery attempt ${currentAttempt}/${maxRespawns} failed (${msgText}); retrying attempt ${respawnTimestamps.length}/${maxRespawns}\n`);
          } catch { /* ignore */ }
        }
      }

      if (cancelRequested || stdinEnded || shuttingDown || closing) return false;

      const prevModel = sessionAppliedModel.get(targetSid);
      const prevEffort = sessionAppliedEffort.get(targetSid);
      if (prevModel) {
        await sendSyntheticConfigOption(effectiveSid, 'model', prevModel).catch(() => false);
      }
      if (prevEffort) {
        await sendSyntheticConfigOption(effectiveSid, 'effort', prevEffort).catch(() => false);
      }

      if (!savedPrompt) {
        try { process.stderr.write(`[acp-stdio-proxy] recovered idle session ${effectiveSid}\n`); } catch { /* ignore */ }
        return true;
      }

      if (activePrompt && activePrompt.id === savedPrompt.id) {
        activePrompt.recoveredOnce = true;
        if (effectiveSid !== targetSid) activePrompt.sessionId = effectiveSid;
      }
      const nextSavedPrompt = effectiveSid !== targetSid
        ? { ...savedPrompt, sessionId: effectiveSid }
        : savedPrompt;
      if (effectiveSid !== targetSid && nextSavedPrompt.forwardPayload) {
        const clonedPayload = typeof nextSavedPrompt.forwardPayload === 'string'
          ? (() => { try { return JSON.parse(nextSavedPrompt.forwardPayload); } catch { return null; } })()
          : JSON.parse(JSON.stringify(nextSavedPrompt.forwardPayload));
        if (clonedPayload && typeof clonedPayload === 'object') {
          rewriteParamsSessionId(clonedPayload, effectiveSid, false);
          nextSavedPrompt.forwardPayload = clonedPayload;
        }
      }
      if (!nextSavedPrompt.sawOutputOrTool) {
        if (!safeWriteToChild(nextSavedPrompt.forwardPayload)) {
          throw new Error('replay_write_failed');
        }
        return true;
      }

      emitToClient({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: nextSavedPrompt.sessionId || effectiveSid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: '\n\n> ⚡ 与远端会话的连接刚才短暂波动，已自动无感重连并承接断点继续…\n\n',
            },
          },
        },
      });
      if (!safeWriteToChild(buildContinuationPromptPayload(nextSavedPrompt, activeSessionId))) {
        throw new Error('continuation_write_failed');
      }
      return true;
    };

    const p = runRecovery()
      .then((recovered) => {
        if (!recovered && cancelRequested && activePrompt) {
          finishPromptAsCancelled(activePrompt, targetSid);
        }
        return recovered;
      })
      .catch((err) => {
        const msgText = err && err.message ? err.message : String(err);
        try { process.stderr.write(`[acp-stdio-proxy] recovery failed: ${msgText}\n`); } catch { /* ignore */ }
        emitActivePromptExhaustedError(`ACP proxy auto-recovery failed: ${msgText}`);
        finish(1);
        return false;
      })
      .finally(() => {
        if (recoveringPromise === p) recoveringPromise = null;
      });

    recoveringPromise = p;
    uplinkChain = uplinkChain.then(() => p).catch(() => {});
    return p;
  }

  let uplinkPromptSeq = 0;
  const lastCancelSeqBySession = new Map();
  let lastCancelSeqGlobal = 0;

  function isPromptPreCancelled(seq, sid) {
    if (!seq || seq <= 0) return false;
    if (seq <= lastCancelSeqGlobal) return true;
    if (sid && seq <= (lastCancelSeqBySession.get(sid) || 0)) return true;
    return false;
  }

  function handleCancelFastLane(line) {
    if (!line || !/session\\?\/cancel/.test(line)) return false;
    let msg = null;
    try { msg = JSON.parse(line); } catch { return false; }
    if (!msg || typeof msg !== 'object' || msg.method !== 'session/cancel') return false;
    const cancelSeq = ++uplinkPromptSeq;
    cancelRequested = true;
    if (typeof cancelRecoverySleep === 'function') {
      try { cancelRecoverySleep(); } catch { /* ignore */ }
    }
    const rawSid = sessionIdOf(msg);
    const mappedSid = (rawSid && staleSessionAliasToReal.has(rawSid)) ? staleSessionAliasToReal.get(rawSid) : '';
    let forwardLine = line;
    if (mappedSid && mappedSid !== rawSid) {
      rewriteParamsSessionId(msg, mappedSid, false);
      forwardLine = JSON.stringify(msg);
    }
    const cancelSid = mappedSid || rawSid;
    if (cancelSid) {
      lastCancelSeqBySession.set(cancelSid, cancelSeq);
      if (rawSid && rawSid !== cancelSid) {
        lastCancelSeqBySession.set(rawSid, cancelSeq);
      }
    } else {
      lastCancelSeqGlobal = cancelSeq;
    }
    const matchesActive = Boolean(
      activePrompt
      && (!cancelSid || !activePrompt.sessionId || activePrompt.sessionId === cancelSid || (rawSid && activePrompt.sessionId === rawSid))
    );
    if (matchesActive && activePrompt.id != null) {
      sessionTurnMetaByPromptId.delete(String(activePrompt.id));
    }
    if (cancelSid || rawSid) {
      for (const [k, v] of sessionTurnMetaByPromptId.entries()) {
        if (v && (v.sessionId === cancelSid || (rawSid && v.sessionId === rawSid))) {
          sessionTurnMetaByPromptId.delete(k);
        }
      }
    }
    const childAlive = Boolean(child && child.stdin && !child.stdin.destroyed && child.exitCode == null && !child.killed);
    const wrote = childAlive ? safeWriteToChild(forwardLine) : false;
    if (matchesActive) {
      const targetPrompt = activePrompt;
      if (!childAlive || !wrote) {
        if (!recoveringPromise) {
          finishPromptAsCancelled(targetPrompt, cancelSid);
        }
      } else {
        startCancelGraceTimer(targetPrompt, cancelSid);
      }
    }
    return true;
  }

  const uplink = createNdjsonFramer((line) => {
    const cancelFastHandled = handleCancelFastLane(line);
    const thisPromptSeq = (!cancelFastHandled && line && /"method"\s*:\s*"session\\?\/prompt"/.test(line))
      ? (++uplinkPromptSeq)
      : 0;
    uplinkChain = uplinkChain.then(async () => {
      if (cancelFastHandled) return;
      if (recoveringPromise) {
        await recoveringPromise.catch(() => {});
      }
      if (shuttingDown || closing) return;
      if (!line) {
        safeWriteToChild('\n');
        return;
      }
      let msg = null;
      try { msg = JSON.parse(line); } catch { msg = null; }
      if (msg && typeof msg === 'object') {
        if (msg.method && msg.method !== 'initialize'
          && msg.method !== 'session/new'
          && msg.method !== 'session/load'
          && msg.method !== 'session/resume') {
          const rawSid = sessionIdOf(msg);
          const isTrackableClientMethod = (
            msg.method === 'session/prompt'
            || msg.method === 'session/set_config_option'
            || msg.method === 'session/set_mode'
            || msg.method === 'session/set_model'
          );
          if (rawSid && staleSessionAliasToReal.has(rawSid)) {
            const mappedSid = staleSessionAliasToReal.get(rawSid);
            if (mappedSid && mappedSid !== rawSid) {
              rewriteParamsSessionId(msg, mappedSid, false);
              line = JSON.stringify(msg);
              if (isTrackableClientMethod) {
                realSessionToClientSid.set(mappedSid, rawSid);
              }
            }
          } else if (rawSid && realSessionToClientSid.has(rawSid) && isTrackableClientMethod) {
            realSessionToClientSid.delete(rawSid);
          }
        }
        if (msg.method === 'initialize') {
          lastInitParams = cloneConfigOptions([msg.params])[0] || msg.params || {};
        } else if (msg.method === 'session/cancel') {
          cancelRequested = true;
          if (typeof cancelRecoverySleep === 'function') {
            try { cancelRecoverySleep(); } catch { /* ignore */ }
          }
          const cancelSid = sessionIdOf(msg);
          if (activePrompt && activePrompt.id != null && (!cancelSid || !activePrompt.sessionId || activePrompt.sessionId === cancelSid)) {
            sessionTurnMetaByPromptId.delete(String(activePrompt.id));
          }
          if (cancelSid) {
            for (const [k, v] of sessionTurnMetaByPromptId.entries()) {
              if (v && v.sessionId === cancelSid) sessionTurnMetaByPromptId.delete(k);
            }
          }
        }
        if (shouldPreflight && (msg.method === 'session/new' || msg.method === 'session/load' || msg.method === 'session/resume')) {
          if ((Date.now() - lastMcpReadyAt) >= preflightCacheMs) {
            const preRes = await ensureBridgeMcpReady(preflightBase, { timeoutMs: preflightTimeoutMs });
            if (preRes && preRes.ok) lastMcpReadyAt = Date.now();
          }
        }
        if (msg.method === 'session/new' && msg.id != null) {
          const cwd = msg.params && msg.params.cwd ? String(msg.params.cwd) : lastKnownCwd;
          pendingReqCwd.set(String(msg.id), cwd);
          lastKnownCwd = cwd;
          resolver.setCwd(cwd);
          const wrapped = wrapSessionMcpServers(msg, {
            mountsPath,
            prefsPath,
            rolesPath,
            cwd,
            roots: buildRootsForCwd(cwd),
          });
          pendingBootstrapById.set(String(msg.id), {
            cwd,
            mcpServers: wrapped && wrapped.params && Array.isArray(wrapped.params.mcpServers) ? cloneConfigOptions(wrapped.params.mcpServers) : [],
            sid: '',
          });
          const resumeOpt = wrapped
            && wrapped.params
            && wrapped.params._meta
            && wrapped.params._meta.claudeCode
            && wrapped.params._meta.claudeCode.options
            && wrapped.params._meta.claudeCode.options.resume;
          if (resumeOpt) {
            const rawResumeSid = String(resumeOpt);
            const remappedResumeSid = lookupPersistedSessionRemap(rawResumeSid);
            if (remappedResumeSid && remappedResumeSid !== rawResumeSid) {
              wrapped.params._meta.claudeCode.options.resume = remappedResumeSid;
              try {
                process.stderr.write(`[acp-stdio-proxy] rewrote stale resume ${rawResumeSid} -> ${remappedResumeSid} from persisted remap\n`);
              } catch { /* ignore */ }
            }
            pendingResumeSessionNew.set(String(msg.id), {
              wrappedMsg: JSON.parse(JSON.stringify(wrapped)),
              retried: false,
              oldResumeSid: rawResumeSid,
              attemptedResumeSid: remappedResumeSid || rawResumeSid,
            });
          }
          safeWriteToChild(wrapped);
          return;
        } else if ((msg.method === 'session/load' || msg.method === 'session/resume') && msg.params) {
          const rawSid = String(msg.params.sessionId || msg.params.session_id || '');
          const remappedLoadSid = rawSid ? lookupPersistedSessionRemap(rawSid) : '';
          const sid = (remappedLoadSid && remappedLoadSid !== rawSid) ? remappedLoadSid : rawSid;
          if (remappedLoadSid && remappedLoadSid !== rawSid) {
            rewriteParamsSessionId(msg, remappedLoadSid, false);
            realSessionToClientSid.set(remappedLoadSid, rawSid);
            try {
              process.stderr.write(`[acp-stdio-proxy] rewrote stale ${msg.method} ${rawSid} -> ${remappedLoadSid} from persisted remap\n`);
            } catch { /* ignore */ }
          }
          const cwd = msg.params.cwd ? String(msg.params.cwd) : lastKnownCwd;
          const usedRemap = Boolean(remappedLoadSid && remappedLoadSid !== rawSid);
          if (msg.id != null && rawSid) {
            pendingRemappedLoadById.set(String(msg.id), {
              rawSid,
              mappedSid: sid,
              usedRemap,
            });
          }
          if (msg.id != null && sid) {
            pendingReqSid.set(String(msg.id), sid);
          }
          if (sid) {
            activeSessionId = sid;
          }
          if (sid && cwd) {
            sessionCwd.set(sid, cwd);
            lastKnownCwd = cwd;
            resolver.setCwd(cwd);
            rewriter.setSessionCwd(sid, cwd);
          }
          const wrapped = wrapSessionMcpServers(msg, {
            mountsPath,
            prefsPath,
            rolesPath,
            cwd,
            roots: buildRootsForCwd(cwd),
          });
          const mcpSnap = wrapped && wrapped.params && Array.isArray(wrapped.params.mcpServers) ? cloneConfigOptions(wrapped.params.mcpServers) : [];
          if (sid) {
            sessionBootstrapById.set(sid, { cwd, mcpServers: mcpSnap });
          }
          if (msg.id != null) {
            pendingBootstrapById.set(String(msg.id), { cwd, mcpServers: mcpSnap, sid });
          }
          safeWriteToChild(wrapped);
          return;
        } else if (msg.method === 'session/set_config_option' && msg.params) {
          const sid = sessionIdOf(msg);
          const rawCid = String(msg.params.configId || msg.params.config_id || '').trim();
          const cid = normalizeConfigOptionKey(rawCid);
          const val = msg.params.value;
          const cachedBefore = sid ? sessionConfigOptions.get(sid) : null;
          const hasCachedOptions = Boolean(Array.isArray(cachedBefore) && cachedBefore.length > 0);
          let nextOpts = null;
          if (sid && val != null) {
            if (cid === 'model') sessionAppliedModel.set(sid, String(val));
            else if (cid === 'effort') {
              sessionAppliedEffort.set(sid, String(val));
            }
            if (hasCachedOptions) {
              nextOpts = mergeConfigOptionValue(cachedBefore, rawCid || cid, val);
              if (nextOpts) sessionConfigOptions.set(sid, nextOpts);
            } else {
              nextOpts = [buildFallbackConfigOption(rawCid || cid, val)];
              sessionConfigOptions.set(sid, nextOpts);
            }
          }
          const isSessionBusy = Boolean(activePrompt && (!activePrompt.sessionId || !sid || activePrompt.sessionId === sid));
          if (isSessionBusy && msg.id != null && sid && cid && val != null && hasCachedOptions) {
            let q = deferredConfigBySession.get(sid);
            if (!q) {
              q = new Map();
              deferredConfigBySession.set(sid, q);
            }
            q.set(cid, { configId: rawCid || cid, value: String(val) });
            if (cid === 'model' || cid === 'effort') {
              let ovSet = deferredManualOverrideBySid.get(sid);
              if (!ovSet) {
                ovSet = new Set();
                deferredManualOverrideBySid.set(sid, ovSet);
              }
              ovSet.add(cid);
            }
            writeLine(outStream, {
              jsonrpc: '2.0',
              id: msg.id,
              result: { configOptions: nextOpts },
            });
            try {
              process.stderr.write(`[acp-stdio-proxy] deferred session/set_config_option during active turn sid=${sid} ${rawCid || cid}=${val}\n`);
            } catch { /* ignore */ }
            return;
          }
          if (!isSessionBusy && sid && cid && deferredConfigBySession.has(sid)) {
            const q = deferredConfigBySession.get(sid);
            q.delete(cid);
            if (q.size === 0) deferredConfigBySession.delete(sid);
          }
        } else if (msg.method === 'session/prompt') {
          const sid = sessionIdOf(msg);
          const rawPromptSid = sid ? (realSessionToClientSid.get(sid) || '') : '';
          const promptCancelledBeforeForward = () => (
            isPromptPreCancelled(thisPromptSeq, sid)
            || (rawPromptSid && isPromptPreCancelled(thisPromptSeq, rawPromptSid))
          );
          if (promptCancelledBeforeForward()) {
            if (msg.id != null) sessionTurnMetaByPromptId.delete(String(msg.id));
            if (msg.id !== undefined) {
              writeLine(outStream, {
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'cancelled' },
              });
            }
            return;
          }
          cancelRequested = false;
          if (!activePrompt && !recoveringPromise && sid && sessionBootstrapById.has(sid)) {
            const upgAt = readCatalogUpgradedAt();
            if (upgAt > 0 && childSpawnedAt > 0 && upgAt > childSpawnedAt) {
              activeSessionId = sid;
              try {
                await recoverChildSession('catalog_upgraded');
              } catch { /* fail-open on idle reload error */ }
            }
          }
          if (sid && (deferredConfigBySession.has(sid) || deferredFlushInFlight.has(sid))) {
            await flushDeferredConfigForSession(sid).catch(() => {});
          }
          if (sid) {
            activeSessionId = sid;
            sessionTurnRaw.delete(sid);
            sessionTurnHasWsPath.delete(sid);
          } else {
            sessionTurnRaw.clear();
            sessionTurnHasWsPath.clear();
          }
          let forwardPayload = line;
          let shouldWriteObject = false;
          let outObj = null;
          try {
            const cwd = cwdForSession(sid);
            const convId = String(options.conversationId || process.env.AIONUI_CONVERSATION_ID || '').trim();
            if (rolesPath && aionuiTeamRoles && typeof aionuiTeamRoles.resolveTeamMemberDisabledState === 'function') {
              try {
                const disState = aionuiTeamRoles.resolveTeamMemberDisabledState({
                  cwd,
                  conversationId: convId,
                  assistantId: 'bare:vps_claude_cc_remote',
                  storePath: rolesPath,
                });
                const shouldShortCircuit = disState && disState.disabled && (
                  disState.matchedByConversationId
                  || (!convId && (isPureIdleNotificationPrompt(msg) || hasTeamMailboxMarker(msg)))
                );
                if (shouldShortCircuit) {
                  const isPureIdle = isPureIdleNotificationPrompt(msg);
                  if (!isPureIdle) {
                    const replySid = sid || convId || '';
                    if (replySid) {
                      writeLine(outStream, {
                        jsonrpc: '2.0',
                        method: 'session/update',
                        params: {
                          sessionId: replySid,
                          update: {
                            sessionUpdate: 'agent_message_chunk',
                            content: {
                              type: 'text',
                              text: '[已停用拦截] 当前成员在团队「分工与规则」中已停用，已拦截本次消息以免消耗额度；如需恢复请在分工面板切换为「正常」。',
                            },
                          },
                        },
                      });
                    }
                  }
                  if (msg.id !== undefined) {
                    writeLine(outStream, {
                      jsonrpc: '2.0',
                      id: msg.id,
                      result: { stopReason: 'end_turn' },
                    });
                  }
                  return;
                }
              } catch { /* keep fail-open on disabled state check error */ }
            }
            const roots = buildRootsForCwd(cwd);
            const res = stageUplinkAttachments(msg, cwd, {
              authRoots: resolver.authRoots(),
              virtualRoots: resolver.refreshMounts(),
            });
            let baseMsg = (res && res.changed && res.msg) ? res.msg : msg;
            const promptTextBlocks = extractPromptTexts(msg);
            const rawPromptCombined = promptTextBlocks.join('\n');
            const { isCompactCmd, isBareCompactCmd } = detectCompactCommand(promptTextBlocks);
            let compactChanged = false;
            if (isCompactCmd) {
              if (sid) sessionRuleInjected.delete(sid);
              if (isBareCompactCmd) {
                const withCompactHint = appendTextToPromptMessage(baseMsg, COMPACT_RETENTION_SUFFIX);
                if (withCompactHint !== baseMsg) {
                  baseMsg = withCompactHint;
                  compactChanged = true;
                }
              }
            }
            let ruleChanged = false;
            const routingOptsForPrompt = {
              storePath: rolesPath,
              limitsSnapshotPath: options.limitsSnapshotPath,
              telemetryPath: options.telemetryPath,
              runtimePath: options.runtimePath,
            };
            const isIdlePromptForQuota = isPureIdleNotificationPrompt(msg);
            const quotaForPrompt = (!isCompactCmd && !isIdlePromptForQuota && rolesPath && modelRouting)
              ? (options.quotaPayload
                ? modelRouting.extractFourPoolQuota(options.quotaPayload, routingOptsForPrompt)
                : extractFourPoolQuotaCached(routingOptsForPrompt))
              : null;
            if (rolesPath && !isCompactCmd && aionuiTeamRoles && typeof aionuiTeamRoles.buildPrivacySafeProxyReminder === 'function') {
              try {
                const isFirstTurn = !sid || !sessionRuleInjected.has(sid);
                const isIdlePrompt = isIdlePromptForQuota;
                const reminder = aionuiTeamRoles.buildPrivacySafeProxyReminder({
                  cwd,
                  conversationId: convId,
                  assistantId: 'bare:vps_claude_cc_remote',
                  isFirstTurn,
                  promptText: isIdlePrompt ? '' : rawPromptCombined,
                  storePath: rolesPath,
                  quota: quotaForPrompt,
                  limitsSnapshotPath: options.limitsSnapshotPath,
                });
                if (reminder) {
                  if (sid) sessionRuleInjected.add(sid);
                  const withRules = injectTeamRolesPolicyIntoPrompt(baseMsg, reminder);
                  if (withRules !== baseMsg) {
                    baseMsg = withRules;
                    ruleChanged = true;
                  }
                }
              } catch { /* keep fail-open on roles read error */ }
            }
            const stagedPaths = (res && Array.isArray(res.staged)) ? res.staged.map((s) => s && s.to).filter(Boolean) : [];
            const scrubbedMsg = sanitizeUplinkPromptMessage(baseMsg, roots, { stagedPaths });
            const compactedMsg = compactUplinkMailboxNoise(scrubbedMsg);

            // Auto-switch Claude model & effort before forwarding session/prompt
            if (sid && !isCompactCmd && !isPureIdleNotificationPrompt(msg) && rolesPath) {
              try {
                const promptText = rawPromptCombined;
                const routingOpts = {
                  storePath: rolesPath,
                  limitsSnapshotPath: options.limitsSnapshotPath,
                  telemetryPath: options.telemetryPath,
                  runtimePath: options.runtimePath,
                };
                const storeRaw = loadRolesJsonCached(rolesPath);
                let routingCfg = modelRouting ? modelRouting.normalizeModelRoutingConfig(storeRaw && storeRaw.modelRouting) : { enabled: false };
                if (modelRouting && routingCfg.enabled) {
                  const hints = modelRouting.parseTaskRoutingHints(promptText);
                  const verdict = modelRouting.detectVerdictHint(promptText);
                  const isNegativeVerdict = Boolean(verdict && verdict !== 'ok' && verdict !== 'aesthetic_pass');
                  const override = convId ? modelRouting.consumeClaudeOverride(convId, routingOpts) : null;
                  const verdictDomain = hints.explicitDomain
                    || hints.inferredDomain
                    || (override && override.domainId)
                    || sessionLastDomainBySid.get(sid)
                    || '';
                  let verdictRecorded = false;
                  if (verdict && verdictDomain) {
                    try {
                      const fb = modelRouting.recordTaskOutcome({ domainId: verdictDomain, outcome: verdict }, { ...routingOpts, routingConfig: routingCfg });
                      verdictRecorded = Boolean(fb && fb.ok);
                      if (fb && fb.configChanged && fb.modelRouting) routingCfg = fb.modelRouting;
                    } catch { /* non-fatal */ }
                  }
                  const hasOverrideOrHint = Boolean(
                    override
                    || hints.explicitModel
                    || hints.explicitTier
                    || hints.explicitDomain
                    || hints.inferredDomain
                  );
                  let targetModel = '';
                  let targetEffort = '';
                  let chosenDomain = hints.explicitDomain || hints.inferredDomain || sessionLastDomainBySid.get(sid) || 'core_review';
                  let chosenTier = '';
                  if (override && override.model) {
                    targetModel = override.model;
                    targetEffort = override.effort || 'high';
                    chosenDomain = override.domainId || chosenDomain;
                    chosenTier = override.tier || '';
                  } else if (hasOverrideOrHint) {
                    const quota = quotaForPrompt || (options.quotaPayload
                      ? modelRouting.extractFourPoolQuota(options.quotaPayload, routingOpts)
                      : extractFourPoolQuotaCached(routingOpts));
                    const solved = modelRouting.resolveTaskRoute({
                      routingConfig: routingCfg,
                      targetAgentKind: 'claude',
                      text: promptText,
                      quota,
                    });
                    targetModel = solved.model;
                    targetEffort = solved.effort;
                    chosenDomain = solved.domainId;
                    chosenTier = solved.tier;
                  }
                  if (hints.explicitDomain || hints.inferredDomain || (override && override.domainId)) {
                    sessionLastDomainBySid.set(sid, chosenDomain);
                  } else if (!sessionLastDomainBySid.has(sid) && hasOverrideOrHint && chosenDomain) {
                    sessionLastDomainBySid.set(sid, chosenDomain);
                  }
                  const manualOverrides = sid ? deferredManualOverrideBySid.get(sid) : null;
                  if (sid && manualOverrides) deferredManualOverrideBySid.delete(sid);
                  const hasExplicitRoutingDirective = Boolean(
                    override
                    || hints.explicitModel
                    || hints.explicitTier
                    || hints.explicitDomain
                  );
                  const allowAutoModel = hasExplicitRoutingDirective || !(manualOverrides && manualOverrides.has('model'));
                  const allowAutoEffort = hasExplicitRoutingDirective || !(manualOverrides && manualOverrides.has('effort'));
                  const needModel = Boolean(allowAutoModel && targetModel && sessionAppliedModel.get(sid) !== targetModel);
                  const needEffort = Boolean(allowAutoEffort && targetEffort && sessionAppliedEffort.get(sid) !== targetEffort);
                  if (needModel && needEffort) {
                    const [modelOk, effortOk] = await Promise.all([
                      sendSyntheticConfigOption(sid, 'model', targetModel),
                      sendSyntheticConfigOption(sid, 'effort', targetEffort),
                    ]);
                    if (modelOk) sessionAppliedModel.set(sid, targetModel);
                    if (effortOk) sessionAppliedEffort.set(sid, targetEffort);
                  } else if (needModel) {
                    const modelOk = await sendSyntheticConfigOption(sid, 'model', targetModel);
                    if (modelOk) sessionAppliedModel.set(sid, targetModel);
                  } else if (needEffort) {
                    const effortOk = await sendSyntheticConfigOption(sid, 'effort', targetEffort);
                    if (effortOk) sessionAppliedEffort.set(sid, targetEffort);
                  }
                  if (msg.id != null && (targetModel || hasOverrideOrHint || verdictRecorded)) {
                    pruneTurnMetaMap();
                    sessionTurnMetaByPromptId.set(String(msg.id), {
                      sessionId: sid,
                      startedAt: Date.now(),
                      domainId: chosenDomain,
                      tier: chosenTier,
                      routingOpts,
                      verdictRecorded: Boolean(verdictRecorded && isNegativeVerdict),
                      suppressAutoOk: Boolean(verdictRecorded || isNegativeVerdict),
                    });
                  }
                }
              } catch { /* fail-open on auto model routing */ }
            }

            if ((res && res.changed) || ruleChanged || compactChanged || compactedMsg !== baseMsg) {
              shouldWriteObject = true;
              outObj = compactedMsg;
              forwardPayload = compactedMsg;
            }
          } catch { /* fall through to forwarding original line untouched */ }

          if (promptCancelledBeforeForward()) {
            if (msg.id != null) sessionTurnMetaByPromptId.delete(String(msg.id));
            if (msg.id !== undefined) {
              writeLine(outStream, {
                jsonrpc: '2.0',
                id: msg.id,
                result: { stopReason: 'cancelled' },
              });
            }
            return;
          }

          activePrompt = {
            id: msg.id,
            sessionId: sid || activeSessionId,
            forwardPayload,
            sawOutputOrTool: false,
            recoveredOnce: false,
          };
          safeWriteToChild(shouldWriteObject ? outObj : line);
          return;
        }
      }
      // Forward original uplink bytes when no attachment staging occurred
      safeWriteToChild(line);
    }).catch(() => { /* preserve framing chain */ });
  });

  function cwdForSession(sid) {
    if (sid && sessionCwd.has(sid)) return sessionCwd.get(sid);
    return lastKnownCwd || process.cwd();
  }

  function emitFlushChunks(sid) {
    const text = rewriter.flush(sid);
    if (!text) return;
    const fake = {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        },
      },
    };
    emitToClient(fake);
  }

  downlink = createNdjsonFramer((line) => {
    if (!line) {
      writeLine(outStream, '');
      return;
    }
    let msg = null;
    try { msg = JSON.parse(line); } catch {
      writeLine(outStream, line);
      return;
    }

    // Swallow responses for synthetic RPCs sent by proxy (including late arrivals after timeout)
    if (msg && msg.id != null) {
      const idStr = String(msg.id);
      if (pendingSyntheticRpc.has(idStr)) {
        const pending = pendingSyntheticRpc.get(idStr);
        pending.resolve(msg);
        return;
      }
      if (idStr.startsWith('__cb_mr_') && !msg.method) {
        return;
      }
      if (cancelledPromptIds.has(idStr) && !msg.method) {
        return;
      }
    }

    // Clear stale persisted remap when a remapped session/load or session/resume still returns -32002
    if (msg && msg.id != null && msg.error && pendingRemappedLoadById.has(String(msg.id))) {
      const loadKey = String(msg.id);
      const loadMeta = pendingRemappedLoadById.get(loadKey);
      pendingRemappedLoadById.delete(loadKey);
      if (loadMeta && loadMeta.usedRemap && Number(msg.error.code) === -32002) {
        deleteStaleSessionRemap(loadMeta.rawSid, loadMeta.mappedSid);
      }
    }

    // Auto-retry session/new once without stale resume ID when remote transcript does not exist
    if (msg && msg.id != null && pendingResumeSessionNew.has(String(msg.id))) {
      const rKey = String(msg.id);
      const rEntry = pendingResumeSessionNew.get(rKey);
      if (msg.result) {
        pendingResumeSessionNew.delete(rKey);
        const freshSid = String(msg.result.sessionId || msg.result.session_id || '');
        if (rEntry && rEntry.oldResumeSid && freshSid && freshSid !== rEntry.oldResumeSid) {
          if (rEntry.retried || (rEntry.attemptedResumeSid && rEntry.attemptedResumeSid !== rEntry.oldResumeSid)) {
            recordStaleSessionAlias(rEntry.oldResumeSid, freshSid);
            if (rEntry.retried && rEntry.attemptedResumeSid && rEntry.attemptedResumeSid !== rEntry.oldResumeSid && rEntry.attemptedResumeSid !== freshSid) {
              recordStaleSessionAlias(rEntry.attemptedResumeSid, freshSid);
            }
          }
        }
      } else if (msg.error) {
        if (!rEntry.retried && isMissingRemoteSessionError(msg.error, childStderrTail)) {
          rEntry.retried = true;
          const fresh = JSON.parse(JSON.stringify(rEntry.wrappedMsg));
          if (fresh && fresh.params && fresh.params._meta && fresh.params._meta.claudeCode && fresh.params._meta.claudeCode.options) {
            delete fresh.params._meta.claudeCode.options.resume;
          }
          childStderrTail = '';
          try {
            process.stderr.write('[acp-stdio-proxy] stale resume session not found; retrying fresh session/new\n');
          } catch { /* ignore */ }
          safeWriteToChild(fresh);
          return;
        }
        pendingResumeSessionNew.delete(rKey);
      }
    }

    const activePromptSidBeforeClear = (activePrompt && msg && msg.id != null && String(msg.id) === String(activePrompt.id))
      ? (activePrompt.sessionId || '')
      : '';
    // Intercept recoverable stream-drop RPC errors during active session/prompt
    if (msg && msg.error && activePrompt && msg.id != null && String(msg.id) === String(activePrompt.id)) {
      clearCancelGraceTimer();
      const errTxt = typeof msg.error === 'string' ? msg.error : JSON.stringify(msg.error);
      if (canAutoRespawn('rpc_error', errTxt)) {
        recoverChildSession('rpc_error');
        return;
      }
      const endedSid = activePrompt.sessionId || activeSessionId || '';
      activePrompt = null;
      if (endedSid) {
        setImmediate(() => {
          if (deferredConfigBySession.has(endedSid)) {
            flushDeferredConfigForSession(endedSid).catch(() => {});
          }
        });
      }
    } else if (msg && !msg.error && msg.result !== undefined && activePrompt && msg.id != null && String(msg.id) === String(activePrompt.id)) {
      clearCancelGraceTimer();
      const endedSid = activePrompt.sessionId || activeSessionId || '';
      activePrompt = null;
      if (endedSid) {
        setImmediate(() => {
          if (deferredConfigBySession.has(endedSid)) {
            flushDeferredConfigForSession(endedSid).catch(() => {});
          }
        });
      }
    }

    // Track whether the active prompt already emitted visible output or tool calls, and record single-step usage_update
    if (msg && msg.method === 'session/update' && msg.params && msg.params.update) {
      const updObj = msg.params.update;
      const updKind = String(updObj.sessionUpdate || updObj.session_update || '');
      const updSid = sessionIdOf(msg);
      if (updKind === 'usage_update') {
        const usedVal = Number(updObj.used);
        if (Number.isFinite(usedVal) && usedVal > 0) {
          recordAuthoritativeUsage(updSid || activeSessionId || '__default__', usedVal, updObj.size);
        }
      }
      if (activePrompt
        && (!updSid || !activePrompt.sessionId || updSid === activePrompt.sessionId)
        && (updKind === 'agent_message_chunk' || updKind === 'tool_call' || updKind === 'tool_call_update')) {
        activePrompt.sawOutputOrTool = true;
      }
    }

    // Record telemetry outcome when session/prompt finishes
    let promptMetaSid = '';
    if (msg && msg.id != null && sessionTurnMetaByPromptId.has(String(msg.id))) {
      const meta = sessionTurnMetaByPromptId.get(String(msg.id));
      promptMetaSid = (meta && meta.sessionId) ? String(meta.sessionId) : '';
      sessionTurnMetaByPromptId.delete(String(msg.id));
      if (msg.error || !meta.suppressAutoOk) {
        try {
          const dur = Math.max(0, Date.now() - Number(meta.startedAt || Date.now()));
          const errTxt = msg.error ? JSON.stringify(msg.error) : '';
          const isTimeoutErr = Boolean(msg.error && /timeout/i.test(errTxt));
          // 本轮已通过 verdictRecorded 记录过负向结果时，RPC 层仅超时补记 timeout，跳过重复 retry
          if (modelRouting && !(msg.error && meta.verdictRecorded && !isTimeoutErr)) {
            const outcome = msg.error
              ? (isTimeoutErr ? 'timeout' : 'retry')
              : 'ok';
            modelRouting.recordTaskOutcome({
              domainId: meta.domainId,
              tier: meta.tier,
              outcome,
              durationMs: dur,
            }, meta.routingOpts || {});
          }
        } catch { /* telemetry must stay non-fatal */ }
      }
    }

    // Map session/new, session/load, session/resume response & cache configOptions
    if (msg && msg.id != null && msg.result && typeof msg.result === 'object') {
      const key = String(msg.id);
      const loadMeta = pendingRemappedLoadById.get(key) || null;
      if (loadMeta) pendingRemappedLoadById.delete(key);
      const resSid = String(msg.result.sessionId || msg.result.session_id || pendingReqSid.get(key) || '');
      pendingReqSid.delete(key);
      if (pendingBootstrapById.has(key)) {
        const boot = pendingBootstrapById.get(key);
        pendingBootstrapById.delete(key);
        const mappedSid = resSid || (boot && boot.sid) || '';
        if (mappedSid) {
          sessionBootstrapById.set(mappedSid, {
            cwd: (boot && boot.cwd) || cwdForSession(mappedSid),
            mcpServers: (boot && Array.isArray(boot.mcpServers)) ? boot.mcpServers : [],
          });
          activeSessionId = mappedSid;
        }
      }
      if (msg.result.sessionId && pendingReqCwd.has(key)) {
        const cwd = pendingReqCwd.get(key);
        pendingReqCwd.delete(key);
        const sid = String(msg.result.sessionId);
        activeSessionId = sid;
        sessionCwd.set(sid, cwd);
        lastKnownCwd = cwd;
        resolver.setCwd(cwd);
        rewriter.setSessionCwd(sid, cwd);
      }
      const resOpts = Array.isArray(msg.result.configOptions)
        ? msg.result.configOptions
        : (Array.isArray(msg.result.config_options) ? msg.result.config_options : null);
      if (resSid && resOpts && resOpts.length) {
        sessionConfigOptions.set(resSid, cloneConfigOptions(resOpts));
        syncAppliedSelectionsFromConfigOptions(resSid, resOpts);
      }
      if (loadMeta && loadMeta.usedRemap && loadMeta.rawSid) {
        const hasCamel = Object.prototype.hasOwnProperty.call(msg.result, 'sessionId');
        const hasSnake = Object.prototype.hasOwnProperty.call(msg.result, 'session_id');
        if (hasCamel || hasSnake) {
          const mappedResult = { ...msg.result };
          if (hasCamel) mappedResult.sessionId = loadMeta.rawSid;
          if (hasSnake) mappedResult.session_id = loadMeta.rawSid;
          writeLine(outStream, { ...msg, result: mappedResult });
          return;
        }
      }
      if (msg.result.sessionId) {
        writeLine(outStream, msg);
        return;
      }
    }

    if (msg && msg.method === 'session/update' && msg.params && msg.params.update
      && msg.params.update.sessionUpdate === 'config_option_update') {
      const sid = sessionIdOf(msg);
      const upd = msg.params.update;
      const updOpts = Array.isArray(upd.configOptions)
        ? upd.configOptions
        : (Array.isArray(upd.config_options) ? upd.config_options : null);
      if (sid && updOpts && updOpts.length) {
        sessionConfigOptions.set(sid, cloneConfigOptions(updOpts));
        syncAppliedSelectionsFromConfigOptions(sid, updOpts);
        sessionSawConfigUpdateDuringRpc.add(sid);
      }
    }

    if (!isAgentMessageChunk(msg)) {
      // Flush pending text before non-chunk messages (tool_call / usage / prompt response).
      // Known sessionId → flush that session; missing sessionId → flush ALL pending buffers
      // (covers empty-key chunks and multi-session leftovers).
      const sid = sessionIdOf(msg);
      if (sid) {
        sessionTurnRaw.delete(sid);
        sessionTurnHasWsPath.delete(sid);
        emitFlushChunks(sid);
      } else {
        sessionTurnRaw.clear();
        sessionTurnHasWsPath.clear();
        for (const [id, text] of rewriter.flushAll()) {
          emitToClient({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
            },
          });
        }
      }
      // Strip multi-step billing rollup from PromptResponse.result.usage when an authoritative usage_update was already emitted
      let outMsg = msg;
      if (msg && msg.id != null && msg.result && typeof msg.result === 'object'
        && typeof msg.result.stopReason === 'string'
        && msg.result.usage && typeof msg.result.usage === 'object') {
        const pSid = sessionIdOf(msg) || promptMetaSid || activePromptSidBeforeClear || activeSessionId || '';
        const hasAuthUsage = (pSid && lastAuthoritativeUsageBySession.has(pSid))
          || lastAuthoritativeUsageBySession.has('__default__');
        if (hasAuthUsage) {
          const nextResult = { ...msg.result };
          delete nextResult.usage;
          outMsg = { ...msg, result: nextResult };
        }
      }
      emitToClient(slimDownlinkToolCallImages(outMsg));
      return;
    }

    const sid = sessionIdOf(msg);
    const cwd = cwdForSession(sid);
    resolver.setCwd(cwd);
    rewriter.setSessionCwd(sid, cwd);
    const content = getChunkContent(msg);
    const text = extractTextFromContent(content);
    if (text == null) {
      emitToClient(msg);
      return;
    }
    if (text) {
      const prevRaw = sessionTurnRaw.get(sid) || '';
      let hasWs = sessionTurnHasWsPath.get(sid) === true;
      if (!hasWs) {
        const probe = prevRaw.length > 128 ? `${prevRaw.slice(-128)}${text}` : `${prevRaw}${text}`;
        if (REMOTE_WS_PATH_TEST_RE.test(probe)) {
          hasWs = true;
          sessionTurnHasWsPath.set(sid, true);
        }
      }
      if (hasWs && isDuplicateWsReplay(prevRaw, text, cwd)) {
        return;
      }
      if (prevRaw.length < 200000) {
        sessionTurnRaw.set(sid, prevRaw + text);
      }
    }
    const pieces = rewriter.feedText(sid, text);
    if (!pieces.length) return;
    for (const piece of pieces) {
      emitToClient(setChunkText(msg, piece));
    }
  });

  spawnAndBindChild();

  started = true;
  if (typeof inStream.off === 'function') {
    inStream.off('data', handleDataBeforeReady);
    inStream.off('end', handleEndBeforeReady);
  } else if (typeof inStream.removeListener === 'function') {
    inStream.removeListener('data', handleDataBeforeReady);
    inStream.removeListener('end', handleEndBeforeReady);
  }
  for (const ch of earlyChunks) uplink.push(ch);
  inStream.on('data', (chunk) => uplink.push(chunk));
  const STDIN_EXIT_GRACE_MS = 180;
  let stdinCloseKillTimer = null;
  let stdinCloseFinishTimer = null;
  let fastSignalKillTimer = null;
  const unrefInternalTimers = () => {
    if (cancelGraceTimer && typeof cancelGraceTimer.unref === 'function') {
      cancelGraceTimer.unref();
    }
    for (const entry of pendingSyntheticRpc.values()) {
      if (entry && entry.timer && typeof entry.timer.unref === 'function') {
        entry.timer.unref();
      }
    }
  };
  const scheduleChildExitCleanup = () => {
    if (stdinCloseKillTimer) return;
    stdinCloseKillTimer = setTimeout(() => {
      stdinCloseKillTimer = null;
      if (closing) return;
      shuttingDown = true;
      clearCancelGraceTimer();
      if (typeof cancelRecoverySleep === 'function') {
        try { cancelRecoverySleep(); } catch { /* ignore */ }
      }
      flushAllPendingSynthetic('stdin_closed');
      if (child && !child.killed && child.exitCode == null) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        if (!stdinCloseFinishTimer) {
          stdinCloseFinishTimer = setTimeout(() => {
            stdinCloseFinishTimer = null;
            if (!closing && child && !child.killed && child.exitCode == null) {
              try { child.kill('SIGKILL'); } catch { /* ignore */ }
            }
            finish(0);
          }, 20);
          if (stdinCloseFinishTimer && typeof stdinCloseFinishTimer.unref === 'function') {
            stdinCloseFinishTimer.unref();
          }
        }
      } else {
        finish(0);
      }
    }, STDIN_EXIT_GRACE_MS);
    if (stdinCloseKillTimer && typeof stdinCloseKillTimer.unref === 'function') {
      stdinCloseKillTimer.unref();
    }
  };
  const finishInput = (flushUplink = true) => {
    stdinEnded = true;
    if (typeof cancelRecoverySleep === 'function') {
      try { cancelRecoverySleep(); } catch { /* ignore */ }
    }
    unrefInternalTimers();
    if (flushUplink) uplink.flush();
    let stdinEndDone = false;
    const closeChildStdin = (timedOut) => {
      if (stdinEndDone) return;
      stdinEndDone = true;
      if (timedOut) flushAllPendingSynthetic('stdin_closed');
      try { if (child && child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch { /* ignore */ }
      scheduleChildExitCleanup();
    };
    const endRaceTimer = setTimeout(() => closeChildStdin(true), 120);
    if (endRaceTimer && typeof endRaceTimer.unref === 'function') endRaceTimer.unref();
    uplinkChain.finally(() => {
      clearTimeout(endRaceTimer);
      closeChildStdin(false);
    });
  };
  if (endedEarly) {
    finishInput(true);
  } else {
    inStream.on('end', () => finishInput(true));
  }
  inStream.on('close', () => finishInput(false));

  const handleFastShutdownSignal = (sig) => {
    shuttingDown = true;
    clearCancelGraceTimer();
    flushAllPendingSynthetic(sig);
    if (typeof cancelRecoverySleep === 'function') {
      try { cancelRecoverySleep(); } catch { /* ignore */ }
    }
    try { if (child && child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch { /* ignore */ }
    try { if (child) child.kill(sig); } catch { /* ignore */ }
    if (!fastSignalKillTimer) {
      fastSignalKillTimer = setTimeout(() => {
        fastSignalKillTimer = null;
        if (child && !child.killed && child.exitCode == null) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        finish(0);
      }, 250);
      if (fastSignalKillTimer && typeof fastSignalKillTimer.unref === 'function') {
        fastSignalKillTimer.unref();
      }
    }
  };
  const onSigInt = () => handleFastShutdownSignal('SIGINT');
  const onSigTerm = () => handleFastShutdownSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  cleanupSignals = () => {
    if (fastSignalKillTimer) {
      try { clearTimeout(fastSignalKillTimer); } catch { /* ignore */ }
      fastSignalKillTimer = null;
    }
    if (stdinCloseKillTimer) {
      try { clearTimeout(stdinCloseKillTimer); } catch { /* ignore */ }
      stdinCloseKillTimer = null;
    }
    if (stdinCloseFinishTimer) {
      try { clearTimeout(stdinCloseFinishTimer); } catch { /* ignore */ }
      stdinCloseFinishTimer = null;
    }
    clearCancelGraceTimer();
    try { process.removeListener('SIGINT', onSigInt); } catch { /* ignore */ }
    try { process.removeListener('SIGTERM', onSigTerm); } catch { /* ignore */ }
  };

  return new Promise((resolve) => {
    runDoneResolve = resolve;
  });
}

module.exports = {
  parseProxyArgs,
  formatPathForAionUi,
  classifyMediaKind,
  resolveMediaBaseUrl,
  buildMediaPlayerUrl,
  DEFAULT_MEDIA_BASE_URL,
  DEFAULT_DOWNLINK_TOOL_IMAGE_MAX_B64,
  createPathResolver,
  createStreamRewriter,
  rewriteMarkdownUrls,
  runProxy,
  ensureBridgeMcpReady,
  wrapSessionMcpServers,
  sanitizeUplinkPromptMessage,
  compactIdleNoiseInText,
  compactUplinkMailboxNoise,
  injectTeamRolesPolicyIntoPrompt,
  slimDownlinkToolCallImages,
  normalizeRemoteWsPath,
  isDuplicateWsReplay,
  extractPromptTexts,
  isPureIdleNotificationPrompt,
  hasTeamMailboxMarker,
  // test helpers
  incompleteHoldIndex,
  isAgentMessageChunk,
  extractTextFromContent,
  setChunkText,
  createNdjsonFramer,
  stageUplinkAttachments,
  resolveAionTempRoots,
};

if (require.main === module) {
  runProxy({ argv: process.argv.slice(2) }).then((code) => {
    process.exit(code);
  });
}
