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
const FAILED_PROBE_COOLDOWN_MS = 60 * 1000;
const CREDITS_ONLY_MODEL_RE = /(^|[-_\s])(fable|mythos)($|[-_\s0-9.])/i;
const DEFAULT_CREDITS_ONLY_TIERS = ['pro', 'max', 'enterprise'];
const EFFORT_CANONICAL_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

let _modelsCache = { at: 0, list: null, meta: null, error: null, lastFailedAt: 0 };
let _modelsInFlight = null;

function resetModelsCacheForTest() {
  _modelsCache = { at: 0, list: null, meta: null, error: null, lastFailedAt: 0 };
  _modelsInFlight = null;
}

function buildSupportedModelsProbeScript() {
  const nodeProbeBody = [
    'import { pathToFileURL } from "node:url";',
    'const sdkUrl = pathToFileURL(process.env.TAKT_SDK_MJS).href;',
    'const { query } = await import(sdkUrl);',
    'let stopPrompt;',
    'const promptDone = new Promise((r) => { stopPrompt = r; });',
    'const q = query({',
    '  prompt: (async function* () { await promptDone; })(),',
    '  options: {',
    '    cwd: "/tmp",',
    '    persistSession: false,',
    '    pathToClaudeCodeExecutable: process.env.TAKT_CLAUDE_BIN,',
    '    settingSources: [],',
    '    extraArgs: { \'strict-mcp-config\': null, \'mcp-config\': JSON.stringify({ mcpServers: {} }) },',
    '  },',
    '});',
    'const hardTimer = setTimeout(() => { stopPrompt(); try { q.close(); } catch {} setTimeout(() => process.exit(124), 200); }, 12000);',
    'try { hardTimer.unref?.(); } catch {}',
    'try {',
    '  const models = await q.supportedModels();',
    '  const compact = (Array.isArray(models) ? models : []).map((m) => ({',
    '    value: m && m.value,',
    '    resolvedModel: m && m.resolvedModel,',
    '    displayName: m && m.displayName,',
    '    supportsEffort: typeof (m && m.supportsEffort) === "boolean" ? m.supportsEffort : undefined,',
    '    supportedEffortLevels: Array.isArray(m && m.supportedEffortLevels)',
    '      ? m.supportedEffortLevels.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())',
    '      : undefined,',
    '  }));',
    '  console.log("TAKT_CLAUDE_MODELS_JSON:" + JSON.stringify(compact));',
    '} finally {',
    '  clearTimeout(hardTimer);',
    '  stopPrompt();',
    '  try { q.close(); } catch {}',
    '}',
    'process.stdout.write("", () => setTimeout(() => process.exit(0), 100));',
  ].join('\n');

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
    'LOCKF=/tmp/.takt-claude-models-probe.lock',
    '_takt_run_models_probe() {',
    '  export TAKT_SDK_MJS="$SDK_MJS"',
    '  export TAKT_CLAUDE_BIN="$CLAUDE_BIN"',
    '  if command -v timeout >/dev/null 2>&1; then',
    '    timeout -k 3 15 "$NODE_BIN" --input-type=module <<\'EOF\'',
    nodeProbeBody,
    'EOF',
    '  else',
    '    "$NODE_BIN" --input-type=module <<\'EOF\'',
    nodeProbeBody,
    'EOF',
    '  fi',
    '}',
    'if command -v flock >/dev/null 2>&1; then',
    '  (',
    '    flock -n 9 || { echo "TAKT_CLAUDE_MODELS_ERR:busy"; exit 0; }',
    '    _takt_run_models_probe',
    '  ) 9>"$LOCKF"',
    'else',
    '  _takt_run_models_probe',
    'fi',
    'if command -v python3 >/dev/null 2>&1; then',
    '  python3 - <<\'PY\' 2>/dev/null || true',
    'import json, os',
    'p = os.path.expanduser("~/.claude.json")',
    'if os.path.isfile(p):',
    '    d = json.load(open(p, "r", encoding="utf-8"))',
    '    if isinstance(d, dict):',
    '        gb = d.get("cachedGrowthBookFeatures") if isinstance(d.get("cachedGrowthBookFeatures"), dict) else {}',
    '        om = gb.get("tengu_usage_overage_included_models")',
    '        ct = gb.get("tengu_saffron_credits_only_tiers")',
    '        dr = d.get("cachedExtraUsageDisabledReason")',
    '        meta = {',
    '            "overageModels": [str(x) for x in om if isinstance(x, str)] if isinstance(om, list) else [],',
    '            "creditsOnlyTiers": [str(x) for x in ct if isinstance(x, str)] if isinstance(ct, list) else [],',
    '            "extraUsageDisabledReason": str(dr) if isinstance(dr, str) and dr else None,',
    '        }',
    '        print("TAKT_CLAUDE_MODELS_META:" + json.dumps(meta, separators=(",", ":"), ensure_ascii=False))',
    'PY',
    'fi',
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
    return arr
      .filter((item) => item && typeof item === 'object' && (item.value || item.resolvedModel))
      .map((item) => {
        const out = {
          value: item.value,
          resolvedModel: item.resolvedModel,
          displayName: item.displayName,
        };
        if (typeof item.supportsEffort === 'boolean') {
          out.supportsEffort = item.supportsEffort;
        }
        if (Array.isArray(item.supportedEffortLevels)) {
          out.supportedEffortLevels = item.supportedEffortLevels
            .filter((x) => typeof x === 'string' && x.trim())
            .map((x) => x.trim());
        }
        return out;
      });
  } catch {
    return null;
  }
}

function parseSupportedModelsMeta(stdout) {
  const txt = String(stdout || '');
  const matches = txt.match(/TAKT_CLAUDE_MODELS_META:(\{[^\r\n]*\})/g);
  if (!matches || !matches.length) return null;
  const last = matches[matches.length - 1].slice('TAKT_CLAUDE_MODELS_META:'.length);
  try {
    const obj = JSON.parse(last);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    return {
      overageModels: Array.isArray(obj.overageModels)
        ? obj.overageModels.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
        : [],
      creditsOnlyTiers: Array.isArray(obj.creditsOnlyTiers)
        ? obj.creditsOnlyTiers.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
        : [],
      extraUsageDisabledReason: typeof obj.extraUsageDisabledReason === 'string' && obj.extraUsageDisabledReason.trim()
        ? obj.extraUsageDisabledReason.trim()
        : null,
    };
  } catch {
    return null;
  }
}

function peekSupportedModelsCached() {
  return Array.isArray(_modelsCache.list) && _modelsCache.list.length ? _modelsCache.list : null;
}

function peekSupportedModelsMeta() {
  return _modelsCache.meta || null;
}

function normalizeModelToken(s) {
  return String(s || '').toLowerCase().replace(/^claude-/, '').replace(/[^a-z0-9]+/g, '');
}

function isCreditsOnlyModel(itemOrId, meta) {
  if (!itemOrId) return false;
  if (typeof itemOrId === 'object' && itemOrId.isCustom === true) return false;
  const candidates = [];
  if (typeof itemOrId === 'string') {
    candidates.push(itemOrId);
  } else if (typeof itemOrId === 'object') {
    if (itemOrId.value) candidates.push(String(itemOrId.value));
    if (itemOrId.resolvedModel) candidates.push(String(itemOrId.resolvedModel));
    if (itemOrId.label) candidates.push(String(itemOrId.label));
    if (itemOrId.displayName) candidates.push(String(itemOrId.displayName));
  }
  for (const c of candidates) {
    if (CREDITS_ONLY_MODEL_RE.test(c)) return true;
  }
  if (meta && Array.isArray(meta.overageModels) && meta.overageModels.length) {
    const normCandidates = candidates.map(normalizeModelToken).filter(Boolean);
    for (const om of meta.overageModels) {
      const normOm = normalizeModelToken(om);
      if (!normOm) continue;
      if (normCandidates.some((nc) => nc === normOm)) return true;
    }
  }
  return false;
}

function shouldHideCreditsOnlyModels(usage, meta) {
  // 用户要求：除旧版外，当前账号可用模型全部显示，不再按 Extra Usage 隐藏 Fable 等
  if (process.env.TAKT_HIDE_CREDITS_ONLY !== '1') return false;
  const account = usage && usage.account;
  const extra = usage && usage.windows && usage.windows.extraUsage;
  if (account && account.authType === 'api_key') return false;
  if (extra && typeof extra.isEnabled === 'boolean') {
    if (extra.isEnabled === true) return false;
    if (account && account.authType && account.authType !== 'oauth') return false;
    if (account && account.subscription) {
      const tiers = (meta && Array.isArray(meta.creditsOnlyTiers) && meta.creditsOnlyTiers.length)
        ? meta.creditsOnlyTiers
        : DEFAULT_CREDITS_ONLY_TIERS;
      const subLower = String(account.subscription).toLowerCase();
      return tiers.some((t) => typeof t === 'string' && t && subLower.includes(t.toLowerCase()));
    }
    return true;
  }
  if (meta && meta.extraUsageDisabledReason && (!account || !account.authType || account.authType === 'oauth')) {
    return true;
  }
  return false;
}

async function getSupportedModelsCached({ force = false, vpsWizard } = {}) {
  const now = Date.now();
  if (!force && Array.isArray(_modelsCache.list) && _modelsCache.list.length && (now - _modelsCache.at) < DEFAULT_CACHE_TTL_MS) {
    return _modelsCache.list;
  }
  // After a failed probe, cool down to avoid remote process leak / retry storms.
  if (!force && _modelsCache.lastFailedAt > 0 && (now - _modelsCache.lastFailedAt) < FAILED_PROBE_COOLDOWN_MS) {
    return peekSupportedModelsCached();
  }
  if (_modelsInFlight) return _modelsInFlight;

  const wiz = vpsWizard || require('./vps-wizard');
  const bridge = require('../integrations/cloudcli/cloudcli-bridge');
  _modelsInFlight = (async () => {
    try {
      const wst = wiz.loadState() || {};
      const ready = Boolean(wst && wst.stage === 'done' && bridge.wantsVpsConnection(wst.connection, wst.route));
      if (!ready) return peekSupportedModelsCached();
      const res = await wiz.runRemoteScript(buildSupportedModelsProbeScript(), { timeoutMs: 25000, keepTail: true });
      const parsed = parseSupportedModelsOutput(res && res.output);
      const parsedMeta = parseSupportedModelsMeta(res && res.output);
      if (parsed && parsed.length) {
        _modelsCache = {
          at: Date.now(),
          list: parsed,
          meta: parsedMeta || _modelsCache.meta,
          error: null,
          lastFailedAt: 0,
        };
        return parsed;
      }
      _modelsCache = {
        at: _modelsCache.at,
        list: _modelsCache.list,
        meta: parsedMeta || _modelsCache.meta,
        error: String((res && (res.error || res.output)) || 'probe empty').slice(-200),
        lastFailedAt: Date.now(),
      };
      return peekSupportedModelsCached();
    } catch (e) {
      _modelsCache = {
        at: _modelsCache.at,
        list: _modelsCache.list,
        meta: _modelsCache.meta,
        error: e && e.message ? e.message : String(e),
        lastFailedAt: Date.now(),
      };
      return peekSupportedModelsCached();
    } finally {
      _modelsInFlight = null;
    }
  })();

  return _modelsInFlight;
}

function buildSupportedEffortMap(supportedList) {
  const map = Object.create(null);
  if (!Array.isArray(supportedList) || !supportedList.length) return map;
  const hasCliEffortMetadata = supportedList.some(
    (m) => m && (typeof m.supportsEffort === 'boolean' || Array.isArray(m.supportedEffortLevels))
  );
  if (!hasCliEffortMetadata) return map;

  for (const item of supportedList) {
    if (!item || typeof item !== 'object') continue;
    const rawLevels = Array.isArray(item.supportedEffortLevels) ? item.supportedEffortLevels : [];
    const levels = [];
    const seen = new Set();
    for (const s of rawLevels) {
      const norm = String(s || '').toLowerCase().trim();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      levels.push(norm);
    }
    const supportsEffort = item.supportsEffort === true || levels.length > 0;
    const entry = { supportsEffort, levels: supportsEffort ? levels : [] };
    const resolved = String(item.resolvedModel || '').trim();
    const val = String(item.value || '').trim();
    const putKey = (k) => {
      if (!k) return;
      if (!map[k] || (entry.levels.length > 0 && map[k].levels.length === 0)) {
        map[k] = entry;
      }
    };
    if (resolved) {
      putKey(resolved);
      putKey(resolved.toLowerCase());
    }
    if (val) {
      putKey(val);
      putKey(val.toLowerCase());
    }
  }
  return map;
}

function reconcileOptionEffort(opt, cliEntry, hasCliEffortMetadata) {
  if (!hasCliEffortMetadata || !opt || opt.isCustom === true || !cliEntry) return opt;
  if (!cliEntry.supportsEffort || !Array.isArray(cliEntry.levels) || cliEntry.levels.length === 0) {
    if (opt.effort !== undefined) {
      const { effort: _drop, ...rest } = opt;
      return rest;
    }
    return opt;
  }

  const cliLevels = cliEntry.levels;
  const allowed = new Set(cliLevels);
  const existingValues = (opt.effort && Array.isArray(opt.effort.values)) ? opt.effort.values : [];
  const existingByVal = new Map();

  for (const v of existingValues) {
    if (!v || typeof v !== 'object') continue;
    const norm = String(v.value || '').toLowerCase().trim();
    if (!norm) continue;
    if (!existingByVal.has(norm)) {
      existingByVal.set(norm, { ...v, value: norm });
    }
  }

  const nextValues = [];
  const pushed = new Set();

  for (const lvl of EFFORT_CANONICAL_ORDER) {
    if (!allowed.has(lvl) || pushed.has(lvl)) continue;
    pushed.add(lvl);
    nextValues.push(existingByVal.get(lvl) || { value: lvl });
  }
  for (const lvl of cliLevels) {
    if (pushed.has(lvl)) continue;
    pushed.add(lvl);
    nextValues.push(existingByVal.get(lvl) || { value: lvl });
  }

  const allowedOut = new Set(nextValues.map((v) => v.value));
  const prevDefault = opt.effort && typeof opt.effort.default === 'string'
    ? opt.effort.default.toLowerCase().trim()
    : '';
  let nextDefault = prevDefault && allowedOut.has(prevDefault) ? prevDefault : '';
  if (!nextDefault) {
    if (allowedOut.has('medium')) nextDefault = 'medium';
    else if (allowedOut.has('high')) nextDefault = 'high';
    else nextDefault = nextValues[0] ? nextValues[0].value : 'medium';
  }

  return {
    ...opt,
    effort: {
      default: nextDefault,
      values: nextValues,
    },
  };
}

function summarizeSupportedModels(supportedList, { hideCreditsOnly = false, meta = null } = {}) {
  const modelEfforts = buildSupportedEffortMap(supportedList);
  if (!Array.isArray(supportedList) || !supportedList.length) {
    return {
      primaryOrder: [],
      allSupportedOrder: [],
      defaultResolved: null,
      aliasFallbackByResolved: Object.create(null),
      primaryCount: 0,
      supportedCount: 0,
      legacyCount: 0,
      hiddenCreditsCount: 0,
      hiddenCreditsModels: [],
      modelEfforts: Object.create(null),
    };
  }
  const byVal = new Map();
  const hiddenCreditsModels = [];
  const seenHiddenCredits = new Set();
  const recordHiddenCredit = (item) => {
    const label = String((item && (item.displayName || item.label || item.resolvedModel || item.value)) || '').trim();
    if (label && !seenHiddenCredits.has(label)) {
      seenHiddenCredits.add(label);
      hiddenCreditsModels.push(label);
    }
  };
  for (const item of supportedList) {
    if (!item || typeof item !== 'object') continue;
    if (hideCreditsOnly && isCreditsOnlyModel(item, meta)) {
      recordHiddenCredit(item);
      continue;
    }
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
    if (hideCreditsOnly && isCreditsOnlyModel(resolved, meta)) continue;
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
    if (hideCreditsOnly && isCreditsOnlyModel(item, meta)) {
      recordHiddenCredit(item);
      continue;
    }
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
    hiddenCreditsCount: hiddenCreditsModels.length,
    hiddenCreditsModels,
    modelEfforts,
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

function filterClaudeModelsPayload(payload, supportedList, { showLegacy = false, hideCreditsOnly = false, meta = null } = {}) {
  const container = resolveModelsContainer(payload);
  if (!container) return payload;
  const models = container.models;
  if (!Array.isArray(models.OPTIONS) || models.CUSTOM_MODELS_ONLY === true) return payload;
  if (!Array.isArray(supportedList) || !supportedList.length) return payload;

  const summary = summarizeSupportedModels(supportedList, { hideCreditsOnly, meta });
  const allowedIds = showLegacy ? summary.allSupportedOrder : summary.primaryOrder;
  if (!allowedIds.length) return payload;

  const modelEfforts = summary.modelEfforts || Object.create(null);
  const hasCliEffortMetadata = Object.keys(modelEfforts).length > 0;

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
    if (hideCreditsOnly && isCreditsOnlyModel(chosen, meta)) continue;
    const val = String(chosen.value || '').trim();
    if (!val || pickedValues.has(val)) continue;
    pickedValues.add(val);
    const cliEntry = modelEfforts[val]
      || modelEfforts[id]
      || modelEfforts[val.toLowerCase()]
      || modelEfforts[String(id || '').toLowerCase()]
      || null;
    filteredBuiltIn.push(reconcileOptionEffort(chosen, cliEntry, hasCliEffortMetadata));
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
      hideCreditsOnly: !!hideCreditsOnly,
      hiddenCreditsCount: summary.hiddenCreditsCount,
      hiddenCreditsModels: summary.hiddenCreditsModels,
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
  FAILED_PROBE_COOLDOWN_MS,
  buildSupportedModelsProbeScript,
  parseSupportedModelsOutput,
  parseSupportedModelsMeta,
  peekSupportedModelsCached,
  peekSupportedModelsMeta,
  isCreditsOnlyModel,
  shouldHideCreditsOnlyModels,
  buildSupportedEffortMap,
  reconcileOptionEffort,
  getSupportedModelsCached,
  resetModelsCacheForTest,
  summarizeSupportedModels,
  filterClaudeModelsPayload,
};
