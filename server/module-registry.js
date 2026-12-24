'use strict';
/**
 * Module registry + CloudCLI single-instance remote inspect/dedupe helpers.
 * Pure CommonJS; adapters injected via createRegistry() so callers stay testable offline.
 */

const WORKBENCH_MODES = ['cloudcli', 'friday', 'both'];
const MARKER = '@cloudcli-ai/cloudcli';

function isFridayShielded() {
  return process.env.CLAUDEBRIDGE_ENABLE_FRIDAY !== '1';
}

/** Stable catalog order — client first, then capability. */
const MODULE_CATALOG = Object.freeze([
  Object.freeze({
    id: 'acp-bridge',
    category: 'client',
    defaultEnabled: true,
    nameZh: '标准 ACP 隐身桥',
    nameEn: 'Standard ACP stealth bridge',
    descZh: '接入 AionUi / Zed，只暴露白名单目录且零环境泄露',
    descEn: 'Connect AionUi / Zed via whitelisted stealth sandbox',
    configHref: '/modules#acp-bridge',
  }),
  Object.freeze({
    id: 'cloudcli',
    category: 'client',
    defaultEnabled: true,
    nameZh: 'CloudCLI 网页工作台',
    nameEn: 'CloudCLI web workbench',
    descZh: '按需拉起本机 :3001 隧道，在浏览器使用完整 Web 会话',
    descEn: 'On-demand :3001 tunnel for full browser Web sessions',
    configHref: '/home',
  }),
  Object.freeze({
    id: 'friday',
    category: 'client',
    defaultEnabled: false,
    hidden: true,
    nameZh: 'Friday 多智能体工作台',
    nameEn: 'Friday multi-agent workbench',
    descZh: '本地 :4321 联动反向隧道 :4390，调度本机与远端节点',
    descEn: 'Local :4321 linked with :4390 reverse tunnel',
    configHref: '/updates#friday',
  }),
  Object.freeze({
    id: 'terminal',
    category: 'client',
    defaultEnabled: true,
    nameZh: '原生 SSH 终端',
    nameEn: 'Native SSH terminal',
    descZh: '一键拉起系统 SSH 终端直连 VPS 远端引擎维护与授权',
    descEn: 'Launch system SSH terminal to maintain & auth VPS',
    configHref: '/index.html',
  }),
  Object.freeze({
    id: 'local-tools-mcp',
    category: 'capability',
    defaultEnabled: true,
    nameZh: '本机 MCP 隐私盾',
    nameEn: 'Local MCP privacy shield',
    descZh: '白名单读写本地工程并安全调用 Godot / Blender',
    descEn: 'Whitelisted local files & Godot / Blender tools',
    configHref: '/bridge',
  }),
  Object.freeze({
    id: 'remote-access',
    category: 'capability',
    defaultEnabled: false,
    nameZh: '跨设备局域网访问',
    nameEn: 'Cross-device LAN access',
    descZh: '开启局域网 / Tailscale 访问并生成离线扫码地址',
    descEn: 'LAN / Tailscale proxy access with offline QR code',
    configHref: '/settings',
  }),
  Object.freeze({
    id: 'safe-browser',
    category: 'capability',
    defaultEnabled: true,
    nameZh: 'VPS 隔离重置浏览器',
    nameEn: 'VPS isolated reset browser',
    descZh: '仅走远端代理隔离访问，断连即拒绝以保护额度',
    descEn: 'Proxy-locked browser profile (fail-closed) for resets',
    configHref: '/home',
  }),
]);

const CATALOG_BY_ID = new Map(MODULE_CATALOG.map((m) => [m.id, m]));

function asBool(v, fallback) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === '1' || v === 'true') return true;
  if (v === 0 || v === '0' || v === 'false') return false;
  return fallback;
}

function normalizeWorkbenchMode(raw) {
  const mode = String(raw == null ? '' : raw).trim().toLowerCase();
  return WORKBENCH_MODES.includes(mode) ? mode : 'cloudcli';
}

/**
 * Normalize modules map. When rawModules is missing/empty, migrate from legacyPrefs
 * (workbenchMode + cloudcliRemoteAccess.enabled) without destroying old meaning.
 */
function normalizeModules(rawModules, legacyPrefs) {
  const legacy = legacyPrefs && typeof legacyPrefs === 'object' ? legacyPrefs : {};
  const hasModules = rawModules && typeof rawModules === 'object'
    && !Array.isArray(rawModules)
    && Object.keys(rawModules).length > 0;

  const out = {};
  for (const entry of MODULE_CATALOG) {
    out[entry.id] = { enabled: entry.defaultEnabled };
  }

  if (!hasModules) {
    const mode = normalizeWorkbenchMode(legacy.workbenchMode);
    if (mode === 'friday') {
      out.cloudcli.enabled = false;
      out.friday.enabled = true;
    } else if (mode === 'both') {
      out.cloudcli.enabled = true;
      out.friday.enabled = true;
    } else {
      out.cloudcli.enabled = true;
      out.friday.enabled = false;
    }
    const ra = legacy.cloudcliRemoteAccess;
    if (ra && typeof ra === 'object' && ra.enabled === true) {
      out['remote-access'].enabled = true;
    }
    return out;
  }

  for (const entry of MODULE_CATALOG) {
    const raw = rawModules[entry.id];
    if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'enabled')) {
      out[entry.id] = { enabled: asBool(raw.enabled, entry.defaultEnabled) };
    } else if (typeof raw === 'boolean') {
      out[entry.id] = { enabled: raw };
    }
  }
  return out;
}

/**
 * Derive legacy workbenchMode from modules for backward-compatible prefs writes.
 * When both cloudcli and friday are off, keep a legal enum fallback (does NOT
 * force modules.cloudcli.enabled back to true).
 */
function deriveLegacyWorkbenchMode(modules, fallbackMode) {
  const map = modules && typeof modules === 'object' ? modules : {};
  const cloudcliOn = !!(map.cloudcli && map.cloudcli.enabled);
  const fridayOn = !!(map.friday && map.friday.enabled);
  if (cloudcliOn && fridayOn) return 'both';
  if (!cloudcliOn && fridayOn) return 'friday';
  if (cloudcliOn && !fridayOn) return 'cloudcli';
  const fb = normalizeWorkbenchMode(fallbackMode);
  return fb;
}

/**
 * Build a remote Linux inspect/dedupe/stop script for the *current* login user only.
 * Safety: scopes by `id -u` / process owner; matches `@cloudcli-ai/cloudcli` only;
 * never emits blanket `pkill -f node`.
 */
function buildRemoteCloudcliInspectAndDedupeScript({ stopAll, keepPort } = {}) {
  const action = stopAll === true ? 'stop_all' : 'dedupe';
  const port = Number(keepPort);
  const keepPortNum = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  const marker = MARKER;

  // Python body: UID-scoped scan of /proc, TERM then optional KILL for extras.
  const py = [
    'import json, os, signal, time, glob',
    'ACTION = ' + JSON.stringify(action),
    'MARKER = ' + JSON.stringify(marker),
    'KEEP_PORT = ' + String(keepPortNum),
    'UID = os.getuid()',
    'USER = os.environ.get("USER") or ""',
    'try:',
    '    import pwd',
    '    USER = pwd.getpwuid(UID).pw_name or USER',
    'except Exception:',
    '    pass',
    'def read_text(p):',
    '    try:',
    '        with open(p, "rb") as f:',
    '            return f.read().decode("utf-8", "replace")',
    '    except Exception:',
    '        return ""',
    'def cmdline_of(pid):',
    '    raw = read_text("/proc/%d/cmdline" % pid)',
    '    return raw.replace("\\x00", " ").strip()',
    'def owner_uid(pid):',
    '    try:',
    '        return os.stat("/proc/%d" % pid).st_uid',
    '    except Exception:',
    '        return -1',
    'def start_time(pid):',
    '    try:',
    '        st = read_text("/proc/%d/stat" % pid).rsplit(")", 1)[-1].split()',
    '        return int(st[19]) if len(st) > 19 else 0',
    '    except Exception:',
    '        return 0',
    'def listens_port(pid, port):',
    '    if not port: return False',
    '    needle = ":%04X" % int(port)',
    '    for name in ("tcp", "tcp6"):',
    '        data = read_text("/proc/%d/net/%s" % (pid, name))',
    '        if not data:',
    '            data = read_text("/proc/net/%s" % name)',
    '        for line in data.splitlines()[1:]:',
    '            parts = line.split()',
    '            if len(parts) < 10: continue',
    '            local = parts[1]',
    '            inode = parts[9]',
    '            if needle.lower() not in local.lower(): continue',
    '            # confirm socket owned by this pid via fd links',
    '            try:',
    '                for fd in glob.glob("/proc/%d/fd/*" % pid):',
    '                    try:',
    '                        target = os.readlink(fd)',
    '                    except Exception:',
    '                        continue',
    '                    if target == ("socket:[%s]" % inode):',
    '                        return True',
    '            except Exception:',
    '                pass',
    '    return False',
    'found = []',
    'for ent in glob.glob("/proc/[0-9]*"):',
    '    try:',
    '        pid = int(os.path.basename(ent))',
    '    except Exception:',
    '        continue',
    '    if owner_uid(pid) != UID: continue',
    '    cmd = cmdline_of(pid)',
    '    if MARKER not in cmd: continue',
    '    found.append({"pid": pid, "cmd": cmd, "start": start_time(pid), "port": listens_port(pid, KEEP_PORT)})',
    'found.sort(key=lambda x: x["pid"])',
    'pids = [x["pid"] for x in found]',
    'kept = None',
    'killed = []',
    'remaining = list(pids)',
    'err = ""',
    'try:',
    '    if ACTION == "stop_all":',
    '        for x in found:',
    '            try:',
    '                os.kill(x["pid"], signal.SIGTERM)',
    '                killed.append(x["pid"])',
    '            except Exception as e:',
    '                err = str(e)',
    '        time.sleep(0.35)',
    '        for pid in list(killed):',
    '            if os.path.exists("/proc/%d" % pid):',
    '                try:',
    '                    os.kill(pid, signal.SIGKILL)',
    '                except Exception:',
    '                    pass',
    '        rem = []',
    '        for ent in glob.glob("/proc/[0-9]*"):',
    '            try:',
    '                pid = int(os.path.basename(ent))',
    '            except Exception:',
    '                continue',
    '            if owner_uid(pid) != UID: continue',
    '            if MARKER in cmdline_of(pid): rem.append(pid)',
    '        remaining = rem',
    '    else:',
    '        if len(found) <= 1:',
    '            kept = pids[0] if pids else None',
    '            remaining = list(pids)',
    '        else:',
    '            prefer = [x for x in found if x["port"]]',
    '            if prefer:',
    '                prefer.sort(key=lambda x: (-x["start"], -x["pid"]))',
    '                keep_item = prefer[0]',
    '            else:',
    '                newest = sorted(found, key=lambda x: (-x["start"], -x["pid"]))',
    '                keep_item = newest[0]',
    '            kept = keep_item["pid"]',
    '            for x in found:',
    '                if x["pid"] == kept: continue',
    '                try:',
    '                    os.kill(x["pid"], signal.SIGTERM)',
    '                    killed.append(x["pid"])',
    '                except Exception as e:',
    '                    err = str(e)',
    '            time.sleep(0.35)',
    '            for pid in list(killed):',
    '                if os.path.exists("/proc/%d" % pid):',
    '                    try:',
    '                        os.kill(pid, signal.SIGKILL)',
    '                    except Exception:',
    '                        pass',
    '            rem = []',
    '            for ent in glob.glob("/proc/[0-9]*"):',
    '                try:',
    '                    pid = int(os.path.basename(ent))',
    '                except Exception:',
    '                    continue',
    '                if owner_uid(pid) != UID: continue',
    '                if MARKER in cmdline_of(pid): rem.append(pid)',
    '            remaining = rem',
    'except Exception as e:',
    '    err = str(e)',
    '    remaining = list(pids)',
    'out = {',
    '    "action": ACTION,',
    '    "user": USER,',
    '    "uid": UID,',
    '    "foundPids": pids,',
    '    "keptPid": kept,',
    '    "killedPids": killed,',
    '    "remainingCount": len(remaining),',
    '    "error": err or None,',
    '}',
    'print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))',
  ].join('\n');

  // Shell wrapper: resolve current login UID first (hard safety gate), then run python3.
  const lines = [
    '#!/bin/sh',
    'set -eu',
    '# CloudCLI inspect/dedupe — current login user only (id -u / id -un)',
    'CB_UID="$(id -u)"',
    'CB_USER="$(id -un)"',
    'export USER="$CB_USER"',
    'export CB_UID CB_USER',
    '# Refuse to run as a different numerical identity mid-flight',
    'if [ "$(id -u)" != "$CB_UID" ]; then',
    '  printf \'%s\\n\' "{\"action\":\"' + action + '\",\"user\":\"$CB_USER\",\"foundPids\":[],\"keptPid\":null,\"killedPids\":[],\"remainingCount\":0,\"error\":\"uid_mismatch\"}"',
    '  exit 1',
    'fi',
    'python3 - <<\'PY\'',
    py,
    'PY',
  ];
  return lines.join('\n') + '\n';
}

/**
 * Parse structured JSON line(s) from remote script stdout.
 * Returns the last valid object, or a degraded stub when nothing parses.
 */
function parseRemoteCloudcliScriptOutput(stdout) {
  const text = String(stdout == null ? '' : stdout);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let last = null;
  for (const line of lines) {
    if (line[0] !== '{') continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === 'object') last = obj;
    } catch {
      // ignore non-JSON noise
    }
  }
  if (!last) {
    return {
      action: null,
      user: null,
      foundPids: [],
      keptPid: null,
      killedPids: [],
      remainingCount: 0,
      error: 'no_json',
      raw: text.slice(0, 500),
    };
  }
  return {
    action: last.action != null ? String(last.action) : null,
    user: last.user != null ? String(last.user) : null,
    uid: last.uid != null ? Number(last.uid) : undefined,
    foundPids: Array.isArray(last.foundPids) ? last.foundPids.map(Number).filter((n) => Number.isFinite(n)) : [],
    keptPid: last.keptPid == null || last.keptPid === '' ? null : Number(last.keptPid),
    killedPids: Array.isArray(last.killedPids) ? last.killedPids.map(Number).filter((n) => Number.isFinite(n)) : [],
    remainingCount: Number.isFinite(Number(last.remainingCount)) ? Number(last.remainingCount) : 0,
    error: last.error == null || last.error === '' ? null : String(last.error),
  };
}

function errSummary(err) {
  if (!err) return 'unknown_error';
  if (typeof err === 'string') return err.slice(0, 200);
  if (err && err.message) return String(err.message).slice(0, 200);
  return String(err).slice(0, 200);
}

async function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return { ok: false, skipped: true, error: 'adapter_missing' };
  try {
    const value = await Promise.resolve(fn(...args));
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: errSummary(err) };
  }
}

function statusAdapterFor(id, adapters) {
  switch (id) {
    case 'cloudcli': return adapters.getCloudcliStatus;
    case 'acp-bridge': return adapters.getAcpStatus;
    case 'friday': return adapters.getFridayStatus;
    case 'local-tools-mcp': return adapters.getMcpStatus;
    case 'remote-access': return adapters.getRemoteAccessStatus;
    case 'safe-browser': return adapters.getSafeBrowserStatus;
    case 'terminal': return adapters.getTerminalStatus || null;
    default: return null;
  }
}

function createRegistry(adapters) {
  const a = adapters && typeof adapters === 'object' ? adapters : {};
  const statusCacheMs = Number(a.statusCacheMs) > 0 ? Number(a.statusCacheMs) : 0;
  const statusTimeoutMs = Number(a.statusTimeoutMs) > 0 ? Number(a.statusTimeoutMs) : 0;
  const statusCache = new Map();
  const TIMEOUT_SENTINEL = Symbol('status_timeout');

  function refreshAdapterStatus(id, getter) {
    const existing = statusCache.get(id);
    if (existing && existing.inflight) return existing.inflight;
    const prev = existing && (existing.health === 'ok' || existing.health === 'degraded') ? existing : null;
    const inflight = Promise.resolve()
      .then(() => getter())
      .then((status) => {
        const next = { at: Date.now(), status, health: 'ok', error: null, inflight: null };
        statusCache.set(id, next);
        return next;
      })
      .catch((err) => {
        const next = { at: Date.now(), status: null, health: 'degraded', error: errSummary(err), inflight: null };
        statusCache.set(id, next);
        return next;
      });
    statusCache.set(id, prev ? { ...prev, inflight } : { at: 0, status: null, health: 'pending', error: null, inflight });
    return inflight;
  }

  async function resolveAdapterStatus(id, getter) {
    if (statusCacheMs > 0) {
      const cached = statusCache.get(id);
      const hasValue = cached && (cached.health === 'ok' || cached.health === 'degraded');
      if (hasValue) {
        if ((Date.now() - cached.at) >= statusCacheMs) {
          refreshAdapterStatus(id, getter).catch(() => {});
        }
        return { status: cached.status, health: cached.health, error: cached.error };
      }
      const p = refreshAdapterStatus(id, getter);
      if (statusTimeoutMs <= 0) {
        const res = await p;
        return { status: res.status, health: res.health, error: res.error };
      }
      let timer = null;
      const raceRes = await Promise.race([
        p,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), statusTimeoutMs);
          if (timer && typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (raceRes === TIMEOUT_SENTINEL) {
        return { status: null, health: 'pending', error: null };
      }
      return { status: raceRes.status, health: raceRes.health, error: raceRes.error };
    }
    if (statusTimeoutMs <= 0) {
      try {
        const status = await Promise.resolve(getter());
        return { status, health: 'ok', error: null };
      } catch (err) {
        return { status: null, health: 'degraded', error: errSummary(err) };
      }
    }
    let timer = null;
    const p = Promise.resolve().then(() => getter()).then(
      (status) => ({ status, health: 'ok', error: null }),
      (err) => ({ status: null, health: 'degraded', error: errSummary(err) })
    );
    const raceRes = await Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), statusTimeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    return raceRes === TIMEOUT_SENTINEL ? { status: null, health: 'pending', error: null } : raceRes;
  }

  function loadModulesFromPrefs() {
    const prefs = typeof a.getPrefs === 'function' ? (a.getPrefs() || {}) : {};
    const modules = normalizeModules(prefs.modules, prefs);
    return { prefs, modules };
  }

  async function listWithStatus({ includeHidden = false } = {}) {
    const { prefs, modules } = loadModulesFromPrefs();
    const shieldFriday = isFridayShielded();
    const visibleCatalog = MODULE_CATALOG.filter((entry) => {
      if (includeHidden) return true;
      if (entry.id === 'friday' && shieldFriday) return false;
      return true;
    });
    const tasks = visibleCatalog.map(async (entry) => {
      const enabled = !!(modules[entry.id] && modules[entry.id].enabled);
      const base = {
        id: entry.id,
        category: entry.category,
        nameZh: entry.nameZh,
        nameEn: entry.nameEn,
        descZh: entry.descZh,
        descEn: entry.descEn,
        configHref: entry.configHref,
        defaultEnabled: entry.defaultEnabled,
        hidden: entry.hidden === true,
        enabled,
        health: 'ok',
        status: null,
        error: null,
      };
      const getter = statusAdapterFor(entry.id, a);
      if (typeof getter !== 'function') {
        return base;
      }
      const resolved = await resolveAdapterStatus(entry.id, getter);
      return {
        ...base,
        status: resolved.status,
        health: resolved.health,
        error: resolved.error,
      };
    });
    const items = await Promise.all(tasks);
    return {
      ok: true,
      workbenchMode: deriveLegacyWorkbenchMode(modules, prefs.workbenchMode),
      modules: items,
    };
  }

  async function toggleModule(id, { enabled, stopRemote } = {}) {
    const key = String(id == null ? '' : id).trim();
    if (!CATALOG_BY_ID.has(key)) {
      const err = new Error('unknown_module:' + key);
      err.code = 'UNKNOWN_MODULE';
      throw err;
    }
    if (key === 'friday' && isFridayShielded()) {
      const err = new Error('friday_disabled');
      err.code = 'MODULE_DISABLED';
      err.statusCode = 404;
      throw err;
    }
    const want = !!enabled;
    const { prefs, modules } = loadModulesFromPrefs();
    modules[key] = { enabled: want };

    const patch = {
      modules,
      workbenchMode: deriveLegacyWorkbenchMode(modules, prefs.workbenchMode),
    };
    if (key === 'remote-access') {
      const prevRa = prefs.cloudcliRemoteAccess && typeof prefs.cloudcliRemoteAccess === 'object'
        ? prefs.cloudcliRemoteAccess
        : {};
      patch.cloudcliRemoteAccess = {
        ...prevRa,
        enabled: want,
      };
    }
    if (key === 'friday') {
      patch.fridayAutoStartTunnel = want;
    }

    if (typeof a.savePrefs === 'function') {
      await Promise.resolve(a.savePrefs(patch));
    }

    const effects = {
      stopCloudcliLocal: null,
      stopRemoteCloudcli: null,
      syncAcp: null,
      stopFriday: null,
    };

    if (key === 'cloudcli' && !want) {
      effects.stopCloudcliLocal = await safeCall(a.stopCloudcliLocal);
      if (stopRemote === true) {
        effects.stopRemoteCloudcli = await safeCall(a.stopRemoteCloudcli);
      }
    }

    if (key === 'acp-bridge' && want) {
      effects.syncAcp = await safeCall(a.syncAcp);
    }

    if (key === 'friday' && !want) {
      effects.stopFriday = await safeCall(a.stopFriday);
    }

    statusCache.delete(key);

    const entry = CATALOG_BY_ID.get(key);
    let health = 'ok';
    let status = null;
    let error = null;
    const getter = statusAdapterFor(key, a);
    if (typeof getter === 'function') {
      try {
        status = await Promise.resolve(getter());
      } catch (err) {
        health = 'degraded';
        error = errSummary(err);
      }
    }

    return {
      ok: true,
      module: {
        id: entry.id,
        category: entry.category,
        nameZh: entry.nameZh,
        nameEn: entry.nameEn,
        descZh: entry.descZh,
        descEn: entry.descEn,
        configHref: entry.configHref,
        defaultEnabled: entry.defaultEnabled,
        enabled: want,
        health,
        status,
        error,
      },
      workbenchMode: patch.workbenchMode,
      modules,
      effects,
    };
  }

  return {
    listWithStatus,
    toggleModule,
    catalog: MODULE_CATALOG,
  };
}

module.exports = {
  MODULE_CATALOG,
  isFridayShielded,
  normalizeModules,
  deriveLegacyWorkbenchMode,
  buildRemoteCloudcliInspectAndDedupeScript,
  parseRemoteCloudcliScriptOutput,
  createRegistry,
  WORKBENCH_MODES,
  MARKER,
};
