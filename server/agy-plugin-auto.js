'use strict';
/**
 * Automatic on-demand enable and idle reaper for heavy Antigravity plugins.
 * Uses the official `agy plugin enable/disable/list` CLI (never edits config.json).
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { readJsonSafe, writeJsonAtomic } = require('./utils');

const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_REAP_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_STATUS_CACHE_MS = 10 * 60 * 1000;
const DEFAULT_RECENT_ACTIVITY_GUARD_MS = 2 * 60 * 1000;
const DEFAULT_CLI_TIMEOUT_MS = 15 * 1000;

const MANAGED_PLUGINS = [
  {
    name: 'figma',
    labelZh: 'Figma',
    pattern: /\bfigma\b|figma\.com|figjam|code\s*connect|figma\s*(?:设计稿|原型|画布)|组件库同步/i,
  },
  {
    name: 'cloudflare',
    labelZh: 'Cloudflare',
    pattern: /\bcloudflare\b|\bwrangler\b|\b(?:cf\s+deploy|r2\s+bucket|d1\s+database|durable\s+objects?|turnstile|workers\.dev|pages\.dev)\b/i,
  },
  {
    name: 'invideo',
    labelZh: 'invideo',
    pattern: /\binvideo\b|剪辑成片|视频时间线|加字幕配乐|视频导出成片/i,
  },
  {
    name: 'scriptivox',
    labelZh: 'Scriptivox',
    pattern: /\bscriptivox\b|会议录音(?:转录|转文字)|访谈转录|讲座(?:转录|笔记)|音视频转文字|字幕转录/i,
  },
  {
    name: 'kling-ai',
    labelZh: '可灵 Kling AI',
    pattern: /\bkling(?:\s*ai)?\b|可灵(?![活巧动敏变通])|可灵\s*(?:ai|视频|图生|文生)|首尾帧视频|运动控制视频/i,
  },
  {
    name: 'coderabbit',
    labelZh: 'CodeRabbit',
    pattern: /\bcoderabbit\b|\bcode\s*rabbit\b|coderabbit\s*(?:review|审查|评审)|深度安全扫描/i,
  },
];

const MANAGED_MAP = new Map(MANAGED_PLUGINS.map((item) => [item.name, item]));

const MANAGED_PLUGIN_HINTS = {
  figma: 'figma / figjam / 组件库同步',
  cloudflare: 'cloudflare / wrangler / r2 / d1 / turnstile',
  invideo: 'invideo / 剪辑成片 / 视频时间线',
  scriptivox: 'scriptivox / 录音转录 / 字幕转录',
  'kling-ai': 'kling / 可灵 / 首尾帧视频',
  coderabbit: 'coderabbit / 深度安全扫描',
};

let lazyBuildSpawnSpec = null;
let lazyQuoteCmdToken = null;
let lazyQuoteCmdExe = null;
try {
  ({
    buildSpawnSpec: lazyBuildSpawnSpec,
    quoteCmdToken: lazyQuoteCmdToken,
    quoteCmdExe: lazyQuoteCmdExe,
  } = require('../mcp-server/lazy-mcp-stdio-proxy'));
} catch {
  lazyBuildSpawnSpec = null;
  lazyQuoteCmdToken = null;
  lazyQuoteCmdExe = null;
}

const WIN_CMD_META_RE = /([()%!^"<>&|])/g;
const WIN_CMD_EXE_META_RE = /([()%!^"<>&|;, ])/g;

function quoteWinCmdExe(token) {
  if (typeof lazyQuoteCmdExe === 'function') {
    return lazyQuoteCmdExe(token);
  }
  const s = String(token == null ? '' : token);
  if (!s) return '""';
  if (!/[\s"&|<>^()%!;,]/.test(s)) return s;
  return s.replace(WIN_CMD_EXE_META_RE, '^$1');
}

function quoteWinCmdToken(token) {
  if (typeof lazyQuoteCmdToken === 'function') {
    return lazyQuoteCmdToken(token);
  }
  const s = String(token == null ? '' : token);
  if (!s) return '""';
  if (!/[\s"&|<>^()%!;,=*?[\]]/.test(s)) return s;
  let out = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  out = `"${out}"`;
  out = out.replace(WIN_CMD_META_RE, '^$1').replace(WIN_CMD_META_RE, '^$1');
  return out;
}

function matchManagedPlugins(text) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return [];
  const matched = [];
  for (const item of MANAGED_PLUGINS) {
    if (item.pattern.test(s)) {
      matched.push(item.name);
    }
  }
  return matched;
}

function normalizePluginNames(names) {
  if (!Array.isArray(names)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of names) {
    const k = String(raw || '').trim().toLowerCase();
    if (!k || !MANAGED_MAP.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  return out;
}

function parsePluginListOutput(raw) {
  const txt = String(raw == null ? '' : raw).trim();
  const statusMap = {};
  if (!txt) return statusMap;

  // Prefer JSON output from `agy plugin list --json`
  if (txt.startsWith('[') || txt.startsWith('{')) {
    try {
      const parsed = JSON.parse(txt);
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed && parsed.plugins) ? parsed.plugins : []);
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const name = String(entry.name || entry.id || '').trim().toLowerCase();
        if (!name) continue;
        if (typeof entry.enabled === 'boolean') {
          statusMap[name] = entry.enabled;
        } else if (typeof entry.disabled === 'boolean') {
          statusMap[name] = !entry.disabled;
        }
      }
      if (Object.keys(statusMap).length > 0) return statusMap;
    } catch {
      // Fallback to text parser
    }
  }

  // Fallback for plain text output: "- <name> (enabled|disabled, ...)"
  const lines = txt.split(/\r?\n/);
  for (const line of lines) {
    const m = /^\s*[-*]\s+([a-zA-Z0-9._-]+)\s+\((enabled|disabled)\b/i.exec(line);
    if (m) {
      statusMap[m[1].toLowerCase()] = m[2].toLowerCase() === 'enabled';
    }
  }
  return statusMap;
}

function defaultStateFile() {
  const cfg = (() => {
    try { return require('../config'); } catch { return null; }
  })();
  const homeDir = cfg && (cfg.TAKT_HOME || cfg.DATA_DIR);
  if (homeDir) {
    return path.join(homeDir, 'agy-plugin-auto.json');
  }
  return path.join(os.homedir(), '.takt-ai', 'agy-plugin-auto.json');
}

function defaultAionUiDbPath() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'AionUi', 'aionui', 'aionui-backend.db');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'AionUi', 'aionui', 'aionui-backend.db');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'AionUi', 'aionui', 'aionui-backend.db');
}

function resolveDefaultAgyBin() {
  try {
    const limits = require('./ai-tool-limits');
    if (limits && typeof limits.findAgyBin === 'function') {
      const found = limits.findAgyBin(process.env);
      if (found) return found;
    }
  } catch { /* fallback below */ }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local');
    const candidate = path.join(local, 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(candidate)) return candidate;
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const d of dirs) {
      for (const name of ['agy.exe', 'agy.cmd', 'agy.bat']) {
        const p = path.join(d, name);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  return 'agy';
}

function defaultRunAgy(args, opts = {}) {
  const bin = opts.agyBin || resolveDefaultAgyBin();
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_CLI_TIMEOUT_MS;
  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
  let spec = { command: bin, args, spawnOptions: {} };
  if (isWinCmd) {
    let built = null;
    if (typeof lazyBuildSpawnSpec === 'function') {
      try {
        const candidate = lazyBuildSpawnSpec(bin, args);
        if (candidate && candidate.command && Array.isArray(candidate.args)) {
          built = candidate;
        }
      } catch { /* fallback below */ }
    }
    if (built) {
      spec = built;
    } else {
      const safeArgs = Array.isArray(args) ? args.map((x) => String(x)) : [];
      const fullLine = [quoteWinCmdExe(bin), ...safeArgs.map(quoteWinCmdToken)].join(' ');
      spec = {
        command: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', '"' + fullLine + '"'],
        spawnOptions: { windowsVerbatimArguments: true },
      };
    }
  }
  return new Promise((resolve, reject) => {
    const env = Object.assign({}, process.env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    const execOpts = Object.assign({
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env,
    }, spec.spawnOptions || {}, {
      windowsHide: true,
    });
    execFile(spec.command, spec.args, execOpts, (err, stdout, stderr) => {
      if (err) {
        const msg = String(stderr || stdout || err.message || 'agy plugin command failed').trim();
        reject(new Error(msg));
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function defaultCheckAionUiRunningSessions(dbPath) {
  try {
    if (!dbPath || !fs.existsSync(dbPath)) return false;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      try { db.exec('PRAGMA busy_timeout = 1500;'); } catch { /* ignore */ }
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
      if (tables.includes('conversations')) {
        const cols = db.prepare('PRAGMA table_info(conversations)').all().map((c) => c.name);
        if (cols.includes('status')) {
          const row = db.prepare("SELECT 1 AS hit FROM conversations WHERE status = 'running' LIMIT 1").get();
          if (row && row.hit) return true;
        }
      }
      if (tables.includes('acp_session')) {
        const cols = db.prepare('PRAGMA table_info(acp_session)').all().map((c) => c.name);
        if (cols.includes('session_status')) {
          const row = db.prepare("SELECT 1 AS hit FROM acp_session WHERE session_status IN ('running', 'busy', 'streaming') LIMIT 1").get();
          if (row && row.hit) return true;
        }
      }
      return false;
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  } catch (err) {
    const msg = String((err && err.message) || '');
    const code = String((err && err.code) || '');
    if (/BUSY|LOCKED/i.test(code) || /busy|locked/i.test(msg)) {
      return true;
    }
    return false;
  }
}

function defaultCheckActiveCliProcesses(options = {}) {
  const ignoreIdleAcp = Boolean(options && options.ignoreIdleAcp);
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const agyPattern = ignoreIdleAcp
        ? "(^|\\s)(-p|--print)(\\s|$)"
        : "(^|\\s)(-p|--print|--acp)(\\s|$)";
      const psScript = [
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
        "$procs = Get-CimInstance Win32_Process -Filter \"Name='agy.exe' OR Name='claude.exe' OR Name='codex.exe' OR Name='cursor-agent.exe'\" -ErrorAction SilentlyContinue;",
        "$busy = $false;",
        "foreach ($p in $procs) {",
        "  $cmd = [string]$p.CommandLine;",
        "  if ($p.Name -match '^agy\\.exe$') {",
        `    if ($cmd -match '${agyPattern}') { $busy = $true; break }`,
        "  } else {",
        "    $busy = $true; break",
        "  }",
        "}",
        "if ($busy) { 'BUSY' } else { 'IDLE' }",
      ].join(' ');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
        encoding: 'utf8',
        timeout: 6000,
        windowsHide: true,
      }, (err, stdout) => {
        if (err) return resolve(Boolean(err.killed));
        resolve(String(stdout || '').trim() === 'BUSY');
      });
      return;
    }
    execFile('ps', ['-eo', 'comm=,args='], { encoding: 'utf8', timeout: 4000 }, (err, stdout) => {
      if (err) return resolve(Boolean(err.killed));
      const agyRe = ignoreIdleAcp
        ? /(^|\s)(-p|--print)(\s|$)/
        : /(^|\s)(-p|--print|--acp)(\s|$)/;
      const lines = String(stdout || '').split(/\r?\n/);
      for (const line of lines) {
        if (/^\s*(claude|codex|cursor-agent)\b/i.test(line)) {
          resolve(true);
          return;
        }
        if (/^\s*agy\b/i.test(line) && agyRe.test(line)) {
          resolve(true);
          return;
        }
      }
      resolve(false);
    });
  });
}

function createAgyPluginAuto(opts = {}) {
  const stateFile = opts.stateFile || defaultStateFile();
  const aionUiDbPath = opts.aionUiDbPath !== undefined ? opts.aionUiDbPath : defaultAionUiDbPath();
  const agyBin = opts.agyBin || '';
  const idleTtlMs = Math.max(1000, Number(opts.idleTtlMs) || DEFAULT_IDLE_TTL_MS);
  const reapIntervalMs = Math.max(1000, Number(opts.reapIntervalMs) || DEFAULT_REAP_INTERVAL_MS);
  const statusCacheMs = Math.max(0, opts.statusCacheMs !== undefined ? Number(opts.statusCacheMs) : DEFAULT_STATUS_CACHE_MS);
  const recentActivityGuardMs = Math.max(0, opts.recentActivityGuardMs !== undefined ? Number(opts.recentActivityGuardMs) : DEFAULT_RECENT_ACTIVITY_GUARD_MS);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const runAgy = typeof opts.runAgy === 'function' ? opts.runAgy : (args) => defaultRunAgy(args, { agyBin });
  const checkActiveCli = typeof opts.checkActiveCliProcesses === 'function' ? opts.checkActiveCliProcesses : defaultCheckActiveCliProcesses;
  const checkDbRunning = typeof opts.checkAionUiRunningSessions === 'function'
    ? opts.checkAionUiRunningSessions
    : () => defaultCheckAionUiRunningSessions(aionUiDbPath);
  const logFn = typeof opts.log === 'function' ? opts.log : () => {};

  const loaded = readJsonSafe(stateFile) || {};
  const state = {
    lastUsedAt: loaded.lastUsedAt && typeof loaded.lastUsedAt === 'object' ? Object.assign({}, loaded.lastUsedAt) : {},
    managedEnabledAt: loaded.managedEnabledAt && typeof loaded.managedEnabledAt === 'object' ? Object.assign({}, loaded.managedEnabledAt) : {},
    lastEnsureAt: Number(loaded.lastEnsureAt) || 0,
    lastReapAt: Number(loaded.lastReapAt) || 0,
    lastReapResult: loaded.lastReapResult && typeof loaded.lastReapResult === 'object' ? loaded.lastReapResult : null,
  };

  let statusCache = { at: 0, map: null, full: false, itemAt: {}, itemVersion: {} };
  let cacheVersion = 0;
  const disablingSet = new Set();
  let serialChain = Promise.resolve();
  let pendingEnsureCount = 0;
  let persistTimer = null;
  let reaperTimer = null;

  function persist() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    try {
      writeJsonAtomic(stateFile, state);
    } catch { /* best effort */ }
  }

  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      try {
        writeJsonAtomic(stateFile, state);
      } catch { /* best effort */ }
    }, 300);
    if (persistTimer && typeof persistTimer.unref === 'function') {
      persistTimer.unref();
    }
  }

  function runSerial(fn) {
    const next = serialChain.then(fn, fn);
    serialChain = next.catch(() => {});
    return next;
  }

  function setCachedStatus(name, enabled, at) {
    cacheVersion += 1;
    if (!statusCache.map) statusCache.map = {};
    statusCache.map[name] = Boolean(enabled);
    statusCache.itemAt[name] = at;
    statusCache.itemVersion[name] = cacheVersion;
  }

  function getFreshCachedStatus(name, now) {
    if (!statusCache.map || statusCacheMs <= 0) return undefined;
    if (!Object.prototype.hasOwnProperty.call(statusCache.map, name)) return undefined;
    const stampedAt = Number(statusCache.itemAt[name]) || (statusCache.full ? statusCache.at : 0);
    if (stampedAt <= 0 || (now - stampedAt) >= statusCacheMs) return undefined;
    return statusCache.map[name];
  }

  async function listStatuses(forceRefresh) {
    const now = nowFn();
    if (!forceRefresh && statusCache.full && statusCache.map && statusCacheMs > 0 && (now - statusCache.at) < statusCacheMs) {
      return Object.assign({}, statusCache.map);
    }
    const startVersion = cacheVersion;
    let raw = '';
    try {
      raw = await runAgy(['plugin', 'list', '--json']);
    } catch {
      raw = await runAgy(['plugin', 'list']);
    }
    const parsed = parsePluginListOutput(raw);
    const stampedAt = nowFn();
    if (cacheVersion === startVersion || !statusCache.map) {
      const itemAt = {};
      const itemVersion = {};
      for (const k of Object.keys(parsed)) {
        itemAt[k] = stampedAt;
        itemVersion[k] = startVersion;
      }
      statusCache = { at: stampedAt, map: parsed, full: true, itemAt, itemVersion };
    } else {
      // Preserve newer per-item updates written by concurrent ensureEnabled/disable.
      const mergedMap = Object.assign({}, statusCache.map);
      const mergedAt = Object.assign({}, statusCache.itemAt);
      const mergedVer = Object.assign({}, statusCache.itemVersion);
      for (const k of Object.keys(parsed)) {
        if ((Number(mergedVer[k]) || 0) <= startVersion) {
          mergedMap[k] = parsed[k];
          mergedAt[k] = stampedAt;
          mergedVer[k] = startVersion;
        }
      }
      statusCache = { at: stampedAt, map: mergedMap, full: true, itemAt: mergedAt, itemVersion: mergedVer };
    }
    return Object.assign({}, statusCache.map);
  }

  async function isAnyAiBusy(now) {
    const cur = now !== undefined ? now : nowFn();
    if (recentActivityGuardMs > 0 && state.lastEnsureAt > 0 && (cur - state.lastEnsureAt) < recentActivityGuardMs) {
      return true;
    }
    const hasDbFile = Boolean(aionUiDbPath && fs.existsSync(aionUiDbPath));
    if (checkDbRunning()) return true;
    const cliBusy = await checkActiveCli({ ignoreIdleAcp: hasDbFile });
    return Boolean(cliBusy);
  }

  async function ensureEnabled(input = {}) {
    const t0 = nowFn();
    const fromText = matchManagedPlugins(input.text || '');
    const explicitRaw = Array.isArray(input.plugins) ? input.plugins : [];
    const rejected = [];
    const explicitValid = [];
    for (const raw of explicitRaw) {
      const k = String(raw || '').trim().toLowerCase();
      if (!k) continue;
      if (!MANAGED_MAP.has(k)) {
        rejected.push(k);
      } else if (!explicitValid.includes(k)) {
        explicitValid.push(k);
      }
    }
    const matched = normalizePluginNames(fromText.concat(explicitValid));
    if (matched.length === 0) {
      return {
        ok: true,
        matched: [],
        enabledNow: [],
        alreadyEnabled: [],
        failed: [],
        rejected,
        labels: [],
        elapsedMs: Math.max(0, nowFn() - t0),
      };
    }

    // Fast-path: all matched plugins are already cached as enabled; skip serial queue completely.
    const fastNow = nowFn();
    if (matched.every((n) => !disablingSet.has(n) && getFreshCachedStatus(n, fastNow) === true)) {
      state.lastEnsureAt = fastNow;
      for (const name of matched) {
        state.lastUsedAt[name] = fastNow;
      }
      schedulePersist();
      return {
        ok: true,
        matched,
        enabledNow: [],
        alreadyEnabled: matched.slice(),
        failed: [],
        rejected,
        labels: [],
        elapsedMs: Math.max(0, nowFn() - t0),
      };
    }

    pendingEnsureCount += 1;
    try {
      return await runSerial(async () => {
        const now = nowFn();
        state.lastEnsureAt = now;
        const enabledNow = [];
        const alreadyEnabled = [];
        const failed = [];

        for (const name of matched) {
          state.lastUsedAt[name] = now;
          if (!disablingSet.has(name) && getFreshCachedStatus(name, now) === true) {
            alreadyEnabled.push(name);
            continue;
          }
          try {
            await runAgy(['plugin', 'enable', name]);
            enabledNow.push(name);
            state.managedEnabledAt[name] = now;
            setCachedStatus(name, true, nowFn());
          } catch (err) {
            failed.push({ name, error: err && err.message ? err.message : String(err) });
          }
        }
        persist();

        const labels = enabledNow.map((n) => (MANAGED_MAP.get(n) ? MANAGED_MAP.get(n).labelZh : n));
        return {
          ok: failed.length === 0,
          matched,
          enabledNow,
          alreadyEnabled,
          failed,
          rejected,
          labels,
          elapsedMs: Math.max(0, nowFn() - t0),
        };
      });
    } finally {
      pendingEnsureCount = Math.max(0, pendingEnsureCount - 1);
    }
  }

  async function reapIdlePlugins(options = {}) {
    const force = Boolean(options.force);
    const fixedNow = options.now !== undefined ? Number(options.now) : null;

    // Run slow read-only busy checks outside serialChain so ensureEnabled is never head-of-line blocked.
    if (!force) {
      const checkNow = fixedNow !== null ? fixedNow : nowFn();
      const busy = await isAnyAiBusy(checkNow);
      if (busy) {
        const result = {
          ok: true,
          skipped: true,
          skippedReason: 'busy',
          disabledNow: [],
          failed: [],
          at: checkNow,
        };
        state.lastReapAt = checkNow;
        state.lastReapResult = result;
        if (!fs.existsSync(stateFile)) persist();
        return result;
      }
    }

    if (!force && pendingEnsureCount > 0) {
      const yieldNow = fixedNow !== null ? fixedNow : nowFn();
      return {
        ok: true,
        skipped: true,
        skippedReason: 'yielded-to-ensure',
        disabledNow: [],
        kept: [],
        failed: [],
        at: yieldNow,
      };
    }

    let statuses = {};
    try {
      statuses = await listStatuses(true);
    } catch (err) {
      const errNow = fixedNow !== null ? fixedNow : nowFn();
      const result = {
        ok: false,
        skipped: false,
        error: err && err.message ? err.message : String(err),
        disabledNow: [],
        failed: [],
        at: errNow,
      };
      state.lastReapAt = errNow;
      state.lastReapResult = result;
      persist();
      return result;
    }

    const disabledNow = [];
    const failed = [];
    const kept = [];
    let yielded = false;
    let stateDirty = false;

    for (const item of MANAGED_PLUGINS) {
      const name = item.name;
      if (statuses[name] !== true) continue;
      if (!force && pendingEnsureCount > 0) {
        yielded = true;
        break;
      }
      const stepRes = await runSerial(async () => {
        const curNow = fixedNow !== null ? fixedNow : nowFn();
        if (!force && recentActivityGuardMs > 0 && state.lastEnsureAt > 0 && (curNow - state.lastEnsureAt) < recentActivityGuardMs) {
          return { action: 'yield-busy' };
        }
        const lastUsed = Number(state.lastUsedAt[name]) || Number(state.managedEnabledAt[name]) || 0;
        if (!force && lastUsed <= 0) {
          // Manually enabled plugin with no recorded timestamp: grant a full grace TTL before reaping.
          state.lastUsedAt[name] = curNow;
          stateDirty = true;
          return { action: 'grace', idleMs: 0 };
        }
        const idleMs = lastUsed > 0 ? Math.max(0, curNow - lastUsed) : idleTtlMs + 1;
        if (!force && idleMs < idleTtlMs) {
          return { action: 'keep', idleMs };
        }
        disablingSet.add(name);
        cacheVersion += 1;
        if (statusCache.map) {
          delete statusCache.map[name];
        }
        delete statusCache.itemAt[name];
        statusCache.itemVersion[name] = cacheVersion;
        statusCache.full = false;
        try {
          await runAgy(['plugin', 'disable', name]);
          delete state.managedEnabledAt[name];
          delete state.lastUsedAt[name];
          setCachedStatus(name, false, nowFn());
          stateDirty = true;
          return { action: 'disabled' };
        } catch (err) {
          return { action: 'failed', error: err && err.message ? err.message : String(err) };
        } finally {
          disablingSet.delete(name);
        }
      });

      if (stepRes.action === 'yield-busy') {
        yielded = true;
        break;
      } else if (stepRes.action === 'grace' || stepRes.action === 'keep') {
        kept.push({ name, idleMs: stepRes.idleMs });
      } else if (stepRes.action === 'disabled') {
        disabledNow.push(name);
      } else if (stepRes.action === 'failed') {
        failed.push({ name, error: stepRes.error });
      }
    }

    const doneAt = fixedNow !== null ? fixedNow : nowFn();
    const result = {
      ok: failed.length === 0,
      skipped: yielded && disabledNow.length === 0 && failed.length === 0,
      skippedReason: yielded ? 'yielded-to-ensure' : undefined,
      force,
      disabledNow,
      kept,
      failed,
      at: doneAt,
    };
    state.lastReapAt = doneAt;
    state.lastReapResult = result;
    if (stateDirty || disabledNow.length > 0 || failed.length > 0 || !fs.existsSync(stateFile)) persist();
    return result;
  }

  async function getState(opts = {}) {
    const fresh = Boolean(opts && opts.fresh);
    let statuses = {};
    let listError = '';
    try {
      statuses = await listStatuses(fresh);
    } catch (err) {
      listError = err && err.message ? err.message : String(err);
    }
    const now = nowFn();
    const plugins = MANAGED_PLUGINS.map((item) => {
      const lastUsedAt = Number(state.lastUsedAt[item.name]) || 0;
      const enabled = statuses[item.name] === true;
      return {
        name: item.name,
        labelZh: item.labelZh,
        hint: MANAGED_PLUGIN_HINTS[item.name] || '',
        enabled: statuses[item.name] !== undefined ? enabled : null,
        lastUsedAt,
        idleMs: lastUsedAt > 0 ? Math.max(0, now - lastUsedAt) : null,
      };
    });
    return {
      ok: !listError,
      error: listError || undefined,
      stateFile,
      idleTtlMs,
      reapIntervalMs,
      reaperRunning: Boolean(reaperTimer),
      lastEnsureAt: state.lastEnsureAt,
      lastReapAt: state.lastReapAt,
      lastReapResult: state.lastReapResult,
      plugins,
    };
  }

  function startReaper() {
    if (reaperTimer) return reaperTimer;
    listStatuses(true).catch(() => {});
    reaperTimer = setInterval(() => {
      reapIdlePlugins({ force: false }).catch((err) => {
        logFn('[agy-plugin-auto] reap error:', err && err.message);
      });
    }, reapIntervalMs);
    if (reaperTimer && typeof reaperTimer.unref === 'function') {
      reaperTimer.unref();
    }
    return reaperTimer;
  }

  function stopReaper() {
    if (reaperTimer) {
      clearInterval(reaperTimer);
      reaperTimer = null;
    }
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
      try {
        writeJsonAtomic(stateFile, state);
      } catch { /* best effort */ }
    }
  }

  return {
    MANAGED_PLUGINS,
    ensureEnabled,
    reapIdlePlugins,
    getState,
    isAnyAiBusy,
    startReaper,
    stopReaper,
    listStatuses,
  };
}

module.exports = {
  MANAGED_PLUGINS,
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_REAP_INTERVAL_MS,
  DEFAULT_STATUS_CACHE_MS,
  matchManagedPlugins,
  normalizePluginNames,
  parsePluginListOutput,
  defaultStateFile,
  resolveDefaultAgyBin,
  defaultCheckAionUiRunningSessions,
  createAgyPluginAuto,
};
