'use strict';
/**
 * VPS Claude CLI 自动版本巡检、空闲无感升级与模型目录变化广播器。
 * - 绝不在存在活跃繁忙会话时升级（延后到空闲窗口重试）。
 * - 绝不直接读取或上传 ~/.claude 凭据。
 * - 零第三方依赖，原子写入 vps-claude-catalog.json。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJsonAtomic } = require('./utils');

const MIN_AUTO_CHECK_MS = 25 * 60 * 1000;
const AUTO_POLL_MS = 60 * 60 * 1000;
const DEFERRED_RETRY_MS = 5 * 60 * 1000;
const BOOT_DELAY_MS = 45 * 1000;
const CATALOG_FILENAME = 'vps-claude-catalog.json';

function resolveDataHome(opts = {}) {
  if (opts && opts.dataHome) return path.resolve(opts.dataHome);
  return require('../config').resolveDataHome();
}

function catalogFilePath(opts = {}) {
  if (opts && opts.catalogPath) return path.resolve(opts.catalogPath);
  return path.join(resolveDataHome(opts), CATALOG_FILENAME);
}

function defaultCatalogState() {
  return {
    version: '',
    latestVersion: '',
    modelsDigest: '',
    modelsCount: 0,
    models: [],
    checkedAt: 0,
    upgradedAt: 0,
    deferredUpgrade: false,
    lastUpgradeOk: null,
    lastError: '',
  };
}

function extractSemver(raw) {
  const m = String(raw || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : '';
}

function compareSemver(a, b) {
  const sa = extractSemver(a);
  const sb = extractSemver(b);
  if (!sa && !sb) return 0;
  if (!sa) return -1;
  if (!sb) return 1;
  const pa = sa.split('.').map(Number);
  const pb = sb.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function parseRemoteVersionOutput(stdout) {
  const text = String(stdout || '');
  let installed = '';
  let latest = '';
  const mVer = text.match(/^CLAUDE_VER=(.+)$/m);
  if (mVer) installed = extractSemver(mVer[1]);
  const mLat = text.match(/^NPM_CLAUDE_LATEST=(.+)$/m);
  if (mLat) latest = extractSemver(mLat[1]);
  return { installedVersion: installed, latestVersion: latest };
}

function compactModelEntries(models) {
  if (!Array.isArray(models)) return [];
  const out = [];
  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    const value = String(m.value || m.id || '').trim();
    if (!value) continue;
    const displayName = String(m.displayName || m.label || value).trim();
    const resolvedModel = String(m.resolvedModel || '').trim();
    const efforts = Array.isArray(m.supportedEffortLevels)
      ? m.supportedEffortLevels.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    out.push({
      value,
      displayName,
      resolvedModel,
      supportedEffortLevels: efforts,
    });
  }
  return out;
}

function computeModelsDigest(models) {
  const compact = compactModelEntries(models);
  const lines = compact.map((m) => [
    m.value,
    m.displayName,
    m.resolvedModel,
    m.supportedEffortLevels.join(','),
  ].join('|'));
  lines.sort();
  return crypto.createHash('sha1').update(lines.join('\n'), 'utf8').digest('hex');
}

function readCatalogState(opts = {}) {
  const filePath = catalogFilePath(opts);
  try {
    if (!fs.existsSync(filePath)) return defaultCatalogState();
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return defaultCatalogState();
    return {
      ...defaultCatalogState(),
      ...raw,
      models: compactModelEntries(raw.models),
    };
  } catch {
    return defaultCatalogState();
  }
}

function writeCatalogState(nextState, opts = {}) {
  const filePath = catalogFilePath(opts);
  const payload = {
    ...defaultCatalogState(),
    ...(nextState && typeof nextState === 'object' ? nextState : {}),
  };
  payload.models = compactModelEntries(payload.models);
  payload.modelsCount = payload.models.length;
  try {
    writeJsonAtomic(filePath, payload);
  } catch {
    /* keep non-fatal if disk write fails */
  }
  return payload;
}

function buildVersionProbeScript() {
  return [
    'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/safe-code/node/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"',
    'CLAUDE_BIN="$(command -v claude || true)"',
    'for cand in "$HOME/.local/bin/claude" "$HOME/.npm-global/bin/claude" "/opt/safe-code/node/bin/claude" "/usr/local/bin/claude"; do',
    '  if [ -z "$CLAUDE_BIN" ] && [ -x "$cand" ]; then CLAUDE_BIN="$cand"; fi',
    'done',
    'if [ -n "$CLAUDE_BIN" ]; then echo "CLAUDE_VER=$("$CLAUDE_BIN" --version 2>/dev/null | head -n 1 || true)"; else echo "CLAUDE_VER="; fi',
    'if command -v npm >/dev/null 2>&1; then echo "NPM_CLAUDE_LATEST=$(npm view @anthropic-ai/claude-code version 2>/dev/null | tail -n 1 || true)"; else echo "NPM_CLAUDE_LATEST="; fi',
  ].join('\n');
}

function createVpsClaudeAutoSync(deps = {}) {
  const getVpsWizard = () => deps.vpsWizard || require('./vps-wizard');
  const getEnvDesktop = () => deps.envDesktop || require('./env-desktop');
  const getModelsFilter = () => deps.claudeModelsFilter || require('./claude-models-filter');
  const getEnvUpstream = () => {
    if (deps.envUpstream !== undefined) return deps.envUpstream;
    try { return require('./env-upstream'); } catch { return null; }
  };
  const getNow = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const stateOpts = {
    dataHome: deps.dataHome,
    catalogPath: deps.catalogPath,
  };
  const minAutoCheckMs = Number.isFinite(Number(deps.minAutoCheckMs))
    ? Math.max(0, Number(deps.minAutoCheckMs))
    : MIN_AUTO_CHECK_MS;
  const pollMs = Number.isFinite(Number(deps.pollMs)) ? Math.max(1000, Number(deps.pollMs)) : AUTO_POLL_MS;
  const deferredRetryMs = Number.isFinite(Number(deps.deferredRetryMs)) ? Math.max(1000, Number(deps.deferredRetryMs)) : DEFERRED_RETRY_MS;
  const bootDelayMs = Number.isFinite(Number(deps.bootDelayMs)) ? Math.max(0, Number(deps.bootDelayMs)) : BOOT_DELAY_MS;

  const isBusyFn = typeof deps.isBusy === 'function'
    ? deps.isBusy
    : () => {
      try {
        const pm = require('./aionui-plugin-manager').getDefaultPluginManager();
        const pl = pm && typeof pm.getLoadedPlugin === 'function' ? pm.getLoadedPlugin() : null;
        const engine = pl && pl.modules && pl.modules.teamRolesEngine;
        if (!engine || typeof engine.getState !== 'function') return false;
        const st = engine.getState();
        const bt = Array.isArray(st && st.busyTeams) ? st.busyTeams.filter(Boolean) : [];
        const bc = Array.isArray(st && st.busyConvs) ? st.busyConvs.filter(Boolean) : [];
        return bt.length > 0 || bc.length > 0;
      } catch {
        return false;
      }
    };

  let _onModelsUpdated = typeof deps.onModelsUpdated === 'function' ? deps.onModelsUpdated : null;
  let _inFlight = null;
  let _bootTimer = null;
  let _loopTimer = null;
  let _deferredTimer = null;
  let _started = false;

  function setOnModelsUpdated(fn) {
    _onModelsUpdated = typeof fn === 'function' ? fn : null;
  }

  function scheduleDeferredRetry() {
    if (!_started) return;
    if (_deferredTimer) return;
    _deferredTimer = setTimeout(() => {
      _deferredTimer = null;
      if (!_started) return;
      checkAndSyncNow({ allowUpgrade: true, force: false, _fromDeferred: true }).catch(() => {});
    }, deferredRetryMs);
    if (_deferredTimer && typeof _deferredTimer.unref === 'function') _deferredTimer.unref();
  }

  function emitModelsUpdated(info) {
    if (typeof _onModelsUpdated !== 'function') return;
    try {
      _onModelsUpdated(info);
    } catch {
      /* isolate listener errors */
    }
  }

  async function checkAndSyncNow(opts = {}) {
    if (_inFlight) return _inFlight;
    const allowUpgrade = opts.allowUpgrade !== false;
    const force = Boolean(opts.force);
    const fromDeferred = Boolean(opts._fromDeferred);
    const now = getNow();
    const prev = readCatalogState(stateOpts);

    if (!force && !fromDeferred && prev.checkedAt > 0 && (now - prev.checkedAt) < minAutoCheckMs) {
      return {
        ok: true,
        skipped: 'cooldown',
        catalog: prev,
      };
    }

    const run = (async () => {
      const vpsWizard = getVpsWizard();
      const envDesktop = getEnvDesktop();
      const modelsFilter = getModelsFilter();
      const envUpstream = getEnvUpstream();
      let wst = {};
      try {
        wst = vpsWizard.loadState() || {};
      } catch {
        wst = {};
      }
      if (!wst.connection || !(wst.fingerprint && wst.fingerprint.confirmed)) {
        return { ok: true, skipped: 'vps_not_ready', catalog: prev };
      }

      const next = { ...prev, checkedAt: getNow(), lastError: '' };
      let upgraded = false;
      let deferredUpgrade = false;

      try {
        const probe = await vpsWizard.runRemoteScript(buildVersionProbeScript(), { timeoutMs: 20000, keepTail: true });
        const parsedVer = parseRemoteVersionOutput((probe && probe.output) || '');
        if (parsedVer.installedVersion) next.version = parsedVer.installedVersion;
        if (parsedVer.latestVersion) next.latestVersion = parsedVer.latestVersion;

        const hasNewer = Boolean(
          next.latestVersion
          && next.version
          && compareSemver(next.latestVersion, next.version) > 0,
        );
        if (hasNewer && allowUpgrade) {
          let busy = false;
          try { busy = Boolean(await isBusyFn()); } catch { busy = false; }
          if (busy) {
            deferredUpgrade = true;
            next.deferredUpgrade = true;
            scheduleDeferredRetry();
          } else {
            const upgRes = await vpsWizard.runRemoteScript(envDesktop.buildClaudeCliUpgradeScript(), { timeoutMs: 180000, keepTail: true });
            const upgOut = String((upgRes && upgRes.output) || '');
            const upgOk = Boolean((upgRes && upgRes.ok) || /CLAUDE_UPGRADE_OK/.test(upgOut));
            if (upgOk) {
              const mNew = upgOut.match(/CLAUDE_UPGRADE_OK\s+version=([^\r\n]+)/);
              const upgradedVer = (mNew && extractSemver(mNew[1])) || next.latestVersion || next.version;
              next.version = upgradedVer;
              next.upgradedAt = getNow();
              next.deferredUpgrade = false;
              next.lastUpgradeOk = true;
              upgraded = true;
              if (modelsFilter && typeof modelsFilter.resetModelsCacheForTest === 'function') {
                modelsFilter.resetModelsCacheForTest();
              }
              if (envUpstream && typeof envUpstream.recordRemoteInstalled === 'function') {
                try {
                  envUpstream.recordRemoteInstalled({ 'claude-code': next.version });
                } catch { /* ignore */ }
              }
            } else {
              next.lastUpgradeOk = false;
              next.lastError = upgOut.slice(-300) || 'upgrade_failed';
            }
          }
        } else if (!hasNewer) {
          next.deferredUpgrade = false;
        }
      } catch (e) {
        next.lastError = (e && e.message) ? String(e.message) : String(e);
      }

      let models = [];
      try {
        if (modelsFilter && typeof modelsFilter.getSupportedModelsCached === 'function') {
          const gotModels = await modelsFilter.getSupportedModelsCached({
            force: upgraded || force,
            vpsWizard,
          });
          if (Array.isArray(gotModels)) models = compactModelEntries(gotModels);
        }
      } catch (e) {
        if (!next.lastError) next.lastError = (e && e.message) ? String(e.message) : String(e);
      }

      const prevDigest = String(prev.modelsDigest || '');
      let modelsChanged = false;
      if (models.length > 0) {
        const nextDigest = computeModelsDigest(models);
        next.models = models;
        next.modelsCount = models.length;
        next.modelsDigest = nextDigest;
        if (nextDigest !== prevDigest) {
          modelsChanged = true;
        }
      }

      const saved = writeCatalogState(next, stateOpts);
      if (upgraded || modelsChanged) {
        emitModelsUpdated({
          agentIds: ['vps_claude_cc_remote'],
          version: saved.version,
          latestVersion: saved.latestVersion,
          modelsCount: saved.modelsCount,
          modelsDigest: saved.modelsDigest,
          upgraded,
          upgradedAt: saved.upgradedAt,
          at: getNow(),
        });
      }

      return {
        ok: !saved.lastError || upgraded || models.length > 0,
        upgraded,
        modelsChanged,
        deferredUpgrade,
        catalog: saved,
      };
    })();

    _inFlight = run;
    try {
      return await run;
    } finally {
      if (_inFlight === run) _inFlight = null;
    }
  }

  function getStatus() {
    return {
      ok: true,
      started: _started,
      inFlight: Boolean(_inFlight),
      catalog: readCatalogState(stateOpts),
    };
  }

  function start() {
    if (_started) return;
    _started = true;
    const prev = readCatalogState(stateOpts);
    if (prev.deferredUpgrade) {
      scheduleDeferredRetry();
    }
    _bootTimer = setTimeout(() => {
      _bootTimer = null;
      if (!_started) return;
      checkAndSyncNow({ allowUpgrade: true, force: false }).catch(() => {});
    }, bootDelayMs);
    if (_bootTimer && typeof _bootTimer.unref === 'function') _bootTimer.unref();
    _loopTimer = setInterval(() => {
      if (!_started) return;
      checkAndSyncNow({ allowUpgrade: true, force: false }).catch(() => {});
    }, pollMs);
    if (_loopTimer && typeof _loopTimer.unref === 'function') _loopTimer.unref();
  }

  function stop() {
    _started = false;
    if (_bootTimer) { clearTimeout(_bootTimer); _bootTimer = null; }
    if (_loopTimer) { clearInterval(_loopTimer); _loopTimer = null; }
    if (_deferredTimer) { clearTimeout(_deferredTimer); _deferredTimer = null; }
  }

  return {
    checkAndSyncNow,
    getStatus,
    setOnModelsUpdated,
    start,
    stop,
  };
}

let _defaultInstance = null;

function getDefaultAutoSync(deps = {}) {
  if (!_defaultInstance) {
    _defaultInstance = createVpsClaudeAutoSync(deps);
  } else if (deps && typeof deps.onModelsUpdated === 'function') {
    _defaultInstance.setOnModelsUpdated(deps.onModelsUpdated);
  }
  return _defaultInstance;
}

module.exports = {
  MIN_AUTO_CHECK_MS,
  AUTO_POLL_MS,
  DEFERRED_RETRY_MS,
  CATALOG_FILENAME,
  catalogFilePath,
  extractSemver,
  compareSemver,
  parseRemoteVersionOutput,
  computeModelsDigest,
  readCatalogState,
  writeCatalogState,
  createVpsClaudeAutoSync,
  getDefaultAutoSync,
};
