'use strict';
/**
 * Dynamic Claude model catalog filter based on the user's real VPS Claude CLI
 * capabilities (`query(...).supportedModels()`, zero-token, non-persistent).
 *
 * Never patches upstream AGPL CloudCLI source; used only by our loopback and
 * VPS public proxies to trim unsupported / duplicate / legacy models while
 * preserving user-added custom models (`isCustom === true`).
 */

const PRIMARY_ALIAS_ORDER = ['opus', 'sonnet', 'fable', 'haiku', 'default'];
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;

let _modelsCache = { at: 0, list: null, error: null };
let _modelsInFlight = null;

function buildSupportedModelsProbeScript() {
  return [
    'set +e',
    'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/opt/safe-code/node/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"',
    'NODE_BIN="$(command -v node || true)"',
    'if [ -z "$NODE_BIN" ] && [ -x /opt/safe-code/node/bin/node ]; then NODE_BIN=/opt/safe-code/node/bin/node; fi',
    'SDK_MJS=""',
    'for cand in "$HOME/.takt/cloudcli/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs" "/opt/safe-code/cloudcli/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"; do',
    '  if [ -r "$cand" ]; then SDK_MJS="$cand"; break; fi',
    'done',
    'CLAUDE_BIN="$(readlink -f "$HOME/.local/bin/claude" 2>/dev/null || command -v claude || true)"',
    'if [ -z "$NODE_BIN" ] || [ -z "$SDK_MJS" ] || [ -z "$CLAUDE_BIN" ]; then echo "TAKT_CLAUDE_MODELS_ERR:missing_runtime"; exit 0; fi',
    'TAKT_SDK_MJS="$SDK_MJS" TAKT_CLAUDE_BIN="$CLAUDE_BIN" "$NODE_BIN" --input-type=module <<\'EOF\'',
    'import { pathToFileURL } from "node:url";',
    'const sdkUrl = pathToFileURL(process.env.TAKT_SDK_MJS).href;',
    'const { query } = await import(sdkUrl);',
    'const q = query({',
    '  prompt: (async function* () {})(),',
    '  options: {',
    '    cwd: "/tmp",',
    '    persistSession: false,',
    '    pathToClaudeCodeExecutable: process.env.TAKT_CLAUDE_BIN,',
    '  },',
    '});',
    'try {',
    '  const models = await q.supportedModels();',
    '  const compact = (Array.isArray(models) ? models : []).map((m) => ({',
    '    value: m && m.value,',
    '    resolvedModel: m && m.resolvedModel,',
    '    displayName: m && m.displayName,',
    '  }));',
    '  console.log("TAKT_CLAUDE_MODELS_JSON:" + JSON.stringify(compact));',
    '} finally {',
    '  try { q.close(); } catch {}',
    '}',
    'EOF',
  ].join('\n');
}

function parseSupportedModelsOutput(stdout) {
  const txt = String(stdout || '');
  const matches = txt.match(/TAKT_CLAUDE_MODELS_JSON:(\[[^\r\n]*\])/g);
  if (!matches || !matches.length) return null;
  const last = matches[matches.length - 1].slice('TAKT_CLAUDE_MODELS_JSON:'.length);
  try {
    const arr = JSON.parse(last);
    if (!Array.isArray(arr) || !arr.length) return null;
    return arr.filter((item) => item && typeof item === 'object' && (item.value || item.resolvedModel));
  } catch {
    return null;
  }
}

function peekSupportedModelsCached() {
  return Array.isArray(_modelsCache.list) && _modelsCache.list.length ? _modelsCache.list : null;
}

async function getSupportedModelsCached({ force = false, vpsWizard } = {}) {
  const now = Date.now();
  if (!force && Array.isArray(_modelsCache.list) && _modelsCache.list.length && (now - _modelsCache.at) < DEFAULT_CACHE_TTL_MS) {
    return _modelsCache.list;
  }
  if (_modelsInFlight) return _modelsInFlight;

  const wiz = vpsWizard || require('./vps-wizard');
  const bridge = require('./cloudcli-bridge');
  _modelsInFlight = (async () => {
    try {
      const wst = wiz.loadState() || {};
      const ready = Boolean(wst && wst.stage === 'done' && bridge.wantsVpsConnection(wst.connection, wst.route));
      if (!ready) return peekSupportedModelsCached();
      const res = await wiz.runRemoteScript(buildSupportedModelsProbeScript(), { timeoutMs: 25000, keepTail: true });
      const parsed = parseSupportedModelsOutput(res && res.output);
      if (parsed && parsed.length) {
        _modelsCache = { at: Date.now(), list: parsed, error: null };
        return parsed;
      }
      _modelsCache = {
        at: _modelsCache.at,
        list: _modelsCache.list,
        error: String((res && (res.error || res.output)) || 'probe empty').slice(-200),
      };
      return peekSupportedModelsCached();
    } catch (e) {
      _modelsCache = {
        at: _modelsCache.at,
        list: _modelsCache.list,
        error: e && e.message ? e.message : String(e),
      };
      return peekSupportedModelsCached();
    } finally {
      _modelsInFlight = null;
    }
  })();

  return _modelsInFlight;
}

function summarizeSupportedModels(supportedList) {
  if (!Array.isArray(supportedList) || !supportedList.length) {
    return {
      primaryOrder: [],
      allSupportedOrder: [],
      defaultResolved: null,
      aliasFallbackByResolved: Object.create(null),
      primaryCount: 0,
      supportedCount: 0,
      legacyCount: 0,
    };
  }
  const byVal = new Map();
  for (const item of supportedList) {
    if (!item || typeof item !== 'object') continue;
    const val = String(item.value || '').trim();
    if (val) byVal.set(val, item);
  }

  const primaryOrder = [];
  const seenPrimary = new Set();
  const aliasFallbackByResolved = Object.create(null);

  for (const alias of PRIMARY_ALIAS_ORDER) {
    const entry = byVal.get(alias);
    if (!entry) continue;
    const resolved = String(entry.resolvedModel || entry.value || '').trim();
    if (!resolved) continue;
    if (alias !== 'default' && !aliasFallbackByResolved[resolved]) {
      aliasFallbackByResolved[resolved] = alias;
    }
    if (!seenPrimary.has(resolved)) {
      seenPrimary.add(resolved);
      primaryOrder.push(resolved);
    }
  }

  const allSupportedOrder = [...primaryOrder];
  const seenAll = new Set(primaryOrder);
  for (const item of supportedList) {
    if (!item || typeof item !== 'object') continue;
    const resolved = String(item.resolvedModel || item.value || '').trim();
    if (!resolved || seenAll.has(resolved)) continue;
    seenAll.add(resolved);
    allSupportedOrder.push(resolved);
  }

  const defEntry = byVal.get('default');
  const defaultResolved = String((defEntry && (defEntry.resolvedModel || defEntry.value)) || primaryOrder[0] || allSupportedOrder[0] || '').trim() || null;

  return {
    primaryOrder,
    allSupportedOrder,
    defaultResolved,
    aliasFallbackByResolved,
    primaryCount: primaryOrder.length,
    supportedCount: allSupportedOrder.length,
    legacyCount: Math.max(0, allSupportedOrder.length - primaryOrder.length),
  };
}

function resolveModelsContainer(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.data && typeof payload.data === 'object' && payload.data.models && typeof payload.data.models === 'object') {
    return { kind: 'data', models: payload.data.models };
  }
  if (payload.models && typeof payload.models === 'object') {
    return { kind: 'root', models: payload.models };
  }
  return null;
}

function filterClaudeModelsPayload(payload, supportedList, { showLegacy = false } = {}) {
  const container = resolveModelsContainer(payload);
  if (!container) return payload;
  const models = container.models;
  if (!Array.isArray(models.OPTIONS) || models.CUSTOM_MODELS_ONLY === true) return payload;
  if (!Array.isArray(supportedList) || !supportedList.length) return payload;

  const summary = summarizeSupportedModels(supportedList);
  const allowedIds = showLegacy ? summary.allSupportedOrder : summary.primaryOrder;
  if (!allowedIds.length) return payload;

  const customOpts = [];
  const builtInByValue = new Map();
  for (const opt of models.OPTIONS) {
    if (!opt || typeof opt !== 'object') continue;
    if (opt.isCustom === true) {
      customOpts.push(opt);
      continue;
    }
    const val = String(opt.value || '').trim();
    if (val && !builtInByValue.has(val)) {
      builtInByValue.set(val, opt);
    }
  }

  const filteredBuiltIn = [];
  const pickedValues = new Set();
  for (const id of allowedIds) {
    let chosen = builtInByValue.get(id);
    if (!chosen && summary.aliasFallbackByResolved[id]) {
      chosen = builtInByValue.get(summary.aliasFallbackByResolved[id]);
    }
    if (!chosen) continue;
    const val = String(chosen.value || '').trim();
    if (!val || pickedValues.has(val)) continue;
    pickedValues.add(val);
    filteredBuiltIn.push(chosen);
  }

  if (!filteredBuiltIn.length && !customOpts.length) {
    return payload;
  }

  const nextOptions = [...filteredBuiltIn, ...customOpts];
  const validValues = new Set(nextOptions.map((o) => String(o.value || '').trim()).filter(Boolean));
  let nextDefault = models.DEFAULT;
  if (!nextDefault || !validValues.has(String(nextDefault))) {
    if (summary.defaultResolved && validValues.has(summary.defaultResolved)) {
      nextDefault = summary.defaultResolved;
    } else {
      nextDefault = nextOptions[0] ? nextOptions[0].value : models.DEFAULT;
    }
  }

  const nextModels = {
    ...models,
    OPTIONS: nextOptions,
    DEFAULT: nextDefault,
    _taktModelFilter: {
      active: true,
      showLegacy: !!showLegacy,
      totalBefore: models.OPTIONS.length,
      totalAfter: nextOptions.length,
      primaryCount: summary.primaryCount,
      supportedCount: summary.supportedCount,
      legacyCount: summary.legacyCount,
    },
  };

  if (container.kind === 'data') {
    return { ...payload, data: { ...payload.data, models: nextModels } };
  }
  return { ...payload, models: nextModels };
}

module.exports = {
  DEFAULT_CACHE_TTL_MS,
  buildSupportedModelsProbeScript,
  parseSupportedModelsOutput,
  peekSupportedModelsCached,
  getSupportedModelsCached,
  summarizeSupportedModels,
  filterClaudeModelsPayload,
};
