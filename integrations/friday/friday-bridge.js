'use strict';
/**
 * Friday bridge — local detect, reverse SSH tunnel, VPS provision, captain patch.
 * Symmetric with cloudcli-bridge but independent of :3001 and MCP :18765.
 * local-key stays in memory and must never be written to HTTP responses or logs.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFile, execFileSync } = require('node:child_process');

const PATCH_MARKER = '/* VPS-CAPTAIN-PATCH-START */';
const PATCH_MARKER_V2 = '/* VPS-CAPTAIN-PATCH-V2 */';
const DEFAULT_HTTP_PORT = 4321;
const DEFAULT_DEVICE_PORT = 4390;
const BACKOFF_MS = [2000, 5000, 10000, 15000];
const REMOTE_CACHE_MS = 20000;
const LEGACY_TASK = 'FridayVpsTunnel';

const deps = {
  homedir: null,
  spawn: null,
  execFile: null,
  sshExec: null,
  httpRequest: null,
  beforeSyntaxCheck: null,
  pollMs: null,
  pollMaxMs: null,
  localReadyMs: null,
};

const state = {
  child: null,
  wanted: false,
  port: null,
  conn: null,
  timer: null,
  backoffIdx: 0,
  error: '',
  restarts: 0,
  generation: 0,
};

let memoryKey = '';
let hooksInstalled = false;
const remoteCache = { at: 0, key: '', value: null };

function _testSetDeps(partial) {
  if (!partial || typeof partial !== 'object') return;
  for (const key of Object.keys(partial)) {
    if (partial[key] === null) delete deps[key];
    else deps[key] = partial[key];
  }
}

function homedir() {
  if (typeof deps.homedir === 'function') return deps.homedir();
  return os.homedir();
}

function spawnCmd(cmd, args, options) {
  const impl = deps.spawn || spawn;
  return impl(cmd, args, options);
}

function execFileAsync(file, args, timeoutMs = 8000) {
  const impl = deps.execFile || execFile;
  return new Promise((resolve) => {
    let settled = false;
    const done = (err, stdout, stderr) => {
      if (settled) return;
      settled = true;
      let exitCode = 0;
      if (err) exitCode = Number.isInteger(err.code) ? err.code : 1;
      resolve({
        exitCode,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    };
    try {
      impl(file, args, { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }, done);
    } catch (err) {
      done(err, '', err && err.message ? err.message : String(err));
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactText(text) {
  let out = String(text == null ? '' : text);
  if (memoryKey && memoryKey.length >= 8) {
    out = out.split(memoryKey).join('[redacted]');
    const escaped = JSON.stringify(memoryKey).slice(1, -1);
    if (escaped && escaped !== memoryKey) out = out.split(escaped).join('[redacted]');
  }
  out = out.replace(/([?&]c=)[^&\s'"]*/g, '$1[redacted]');
  out = out.replace(/(password|passwd|passphrase)\s*[=:]\s*\S+/gi, '$1=[redacted]');
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]');
  return out;
}

function scrubValue(value) {
  if (!memoryKey || memoryKey.length < 8) return value;
  try {
    let text = JSON.stringify(value);
    if (!text) return value;
    const escaped = JSON.stringify(memoryKey).slice(1, -1);
    if (!text.includes(memoryKey) && !text.includes(escaped)) return value;
    text = text.split(memoryKey).join('[redacted]').split(escaped).join('[redacted]');
    return JSON.parse(text);
  } catch {
    return value;
  }
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function fridayDataDir() {
  return path.join(homedir(), '.friday');
}

function localAppDataDir() {
  return process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
}

function appDataDir() {
  return process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming');
}

function fridayExeCandidates(prefs) {
  const list = [];
  const fromPrefs = prefs && typeof prefs.fridayExePath === 'string' ? prefs.fridayExePath.trim() : '';
  if (fromPrefs) list.push(fromPrefs);
  const fromEnv = String(process.env.CLAUDEBRIDGE_FRIDAY_EXE || '').trim();
  if (fromEnv) list.push(fromEnv);
  list.push(path.join(localAppDataDir(), 'Programs', 'friday-work', 'Friday.exe'));
  return list;
}

function resolveFridayExe(prefs) {
  for (const candidate of fridayExeCandidates(prefs)) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return '';
}

function pathsFromExe(exe) {
  const root = exe ? path.dirname(exe) : '';
  return {
    main: root ? path.join(root, 'resources', 'app', 'dist', 'main.mjs') : '',
    pkg: root ? path.join(root, 'resources', 'app', 'package.json') : '',
  };
}

function readVersionFile(pkgPath) {
  const parsed = pkgPath ? readJsonSafe(pkgPath) : null;
  const version = parsed && typeof parsed.version === 'string' ? parsed.version.trim() : '';
  if (!version || /[^0-9A-Za-z._-]/.test(version)) return '';
  return version.slice(0, 64);
}

function versionForMain(mainPath) {
  const pkgPath = path.join(path.dirname(mainPath), '..', 'package.json');
  return readVersionFile(pkgPath) || 'unknown';
}

function backupPathFor(mainPath) {
  const version = versionForMain(mainPath);
  return path.join(homedir(), '.claudebridge', 'friday-backups', `main.mjs.${version}.orig`);
}

function zhPatchDetected() {
  const target = path.join(appDataDir(), 'friday-work', 'zh-hans-patch');
  try { return fs.existsSync(target); } catch { return false; }
}

function loadMemoryKey(dataDir) {
  const file = path.join(dataDir, 'local-key');
  try {
    if (!fs.existsSync(file)) {
      memoryKey = '';
      return '';
    }
    memoryKey = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    return memoryKey;
  } catch {
    memoryKey = '';
    return '';
  }
}

function readLocalFiles(prefs) {
  const dataDir = fridayDataDir();
  const exePath = resolveFridayExe(prefs);
  const dataExists = (() => { try { return fs.existsSync(dataDir); } catch { return false; } })();
  const installed = Boolean(exePath) || dataExists;
  let httpPort = DEFAULT_HTTP_PORT;
  let devicePort = DEFAULT_DEVICE_PORT;
  let running = null;
  if (dataExists) {
    running = readJsonSafe(path.join(dataDir, 'running.json'));
    const data = readJsonSafe(path.join(dataDir, 'data.json'));
    if (running && Number(running.httpPort) > 0) httpPort = Number(running.httpPort);
    else if (running && Number(running.port) > 0) httpPort = Number(running.port);
    if (data && Number(data['friday:phone:port']) > 0) devicePort = Number(data['friday:phone:port']);
    loadMemoryKey(dataDir);
  } else {
    memoryKey = '';
  }
  const version = exePath ? readVersionFile(pathsFromExe(exePath).pkg) : '';
  return {
    installed,
    exePath,
    dataDir,
    dataExists,
    httpPort,
    devicePort,
    version,
    hasRunningFile: Boolean(running),
    hasLocalKey: Boolean(memoryKey),
  };
}

function claudeLoggedIn(computer) {
  if (!computer || typeof computer !== 'object') return false;
  if (computer.claude && computer.claude.loggedIn === true) return true;
  const tools = Array.isArray(computer.tools) ? computer.tools : [];
  return tools.some((tool) => tool && String(tool.tool).toLowerCase() === 'claude' && tool.loggedIn === true);
}

function summarizeComputers(payload) {
  const computers = payload && Array.isArray(payload.computers) ? payload.computers : [];
  const paired = computers.some((computer) => computer && computer.connected === true && claudeLoggedIn(computer));
  const anyConnected = computers.some((computer) => computer && computer.connected === true);
  const view = computers.map((computer) => ({
    id: computer && computer.id ? String(computer.id) : '',
    name: computer && computer.name ? String(computer.name) : '',
    connected: Boolean(computer && computer.connected === true),
    version: computer && computer.version ? String(computer.version) : '',
    claudeLoggedIn: claudeLoggedIn(computer),
    tools: (Array.isArray(computer && computer.tools) ? computer.tools : []).map((tool) => ({
      tool: tool && tool.tool ? String(tool.tool) : '',
      loggedIn: Boolean(tool && tool.loggedIn === true),
    })),
  }));
  return { computers: view, paired, anyConnected, claudeLoggedIn: paired };
}

async function fridayRequest(spec) {
  const fn = deps.httpRequest || defaultHttpRequest;
  try {
    const res = await fn(spec);
    return res || { statusCode: 0, json: null, error: 'empty' };
  } catch (err) {
    return { statusCode: 0, json: null, error: redactText(err && err.message ? err.message : err) };
  }
}

function defaultHttpRequest({ method, port, pathname, key, body, timeoutMs }) {
  return new Promise((resolve) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const headers = {
      Accept: 'application/json',
      Origin: `http://127.0.0.1:${port}`,
      'x-friday-key': key || '',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: method || 'GET',
      headers,
      timeout: timeoutMs || 4000,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ statusCode: res.statusCode || 0, json });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ statusCode: 0, json: null, error: 'timeout' });
    });
    req.on('error', (err) => {
      resolve({ statusCode: 0, json: null, error: redactText(err && err.message ? err.message : err) });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function probeComputers(local) {
  if (!local || !local.hasRunningFile) {
    return { apiUp: false, computers: [], paired: false, anyConnected: false, claudeLoggedIn: false };
  }
  const res = await fridayRequest({
    method: 'GET',
    port: local.httpPort,
    pathname: '/api/computers',
    key: memoryKey,
    timeoutMs: 2500,
  });
  if (!res || res.statusCode !== 200 || !res.json) {
    return { apiUp: false, computers: [], paired: false, anyConnected: false, claudeLoggedIn: false };
  }
  return { apiUp: true, ...summarizeComputers(res.json) };
}

const CAPTAIN_PATCH_BLOCKS = [{"id":"block1","orig":"const toolOptionsFor = async (ownerId) => {\n    const token3 = links.tokenFor(ownerId);\n    const ctx = hostCtx({ id: ownerId, name: \"\" });\n    const listed3 = token3 ? links.status(token3).tools ?? [] : localHost() ? (await callHost(\"tools\", {}, ctx)).tools ?? [] : [];\n    const limits = await (token3 ? links.call(token3, \"usage\", {}, 3e4) : localHost() ? callHost(\"usage\", {}, ctx) : Promise.resolve(null)).catch(() => null);\n    const windowsOf = (t) => {\n      if (!limits) return [];\n      if (t === \"claude\") return (limits.claudeWindows ?? []).map((w) => ({ kind: w.kind ?? \"\", ...w.label ? { label: w.label } : {}, usedPercent: w.utilization === null ? null : w.utilization * 100, resetsAt: w.resetsAt }));\n      const ws = t === \"codex\" ? limits.codexWindows ?? [] : limits.tools?.[t]?.windows ?? [];\n      return ws.map((w) => ({ kind: w.kind, ...w.label ? { label: w.label } : {}, usedPercent: w.usedPercent, resetsAt: w.resetsAt }));\n    };\n    return listed3.filter((t) => !!t.path).map((t) => {\n      const windows2 = windowsOf(t.tool);\n      const used2 = windows2.map((w) => w.usedPercent).filter((u) => u !== null);\n      return { tool: t.tool, ready: t.loggedIn !== false, fullest: used2.length ? Math.max(...used2) : null, windows: windows2 };\n    });\n  };\n  const startOnMachine = async (sid, owner, p) => {\n    const params = { sid, invite: signInvite(o.secret, sid, \"owner\"), actorToken: signActor(o.secret, sid, owner.id), tool: p.tool, cwd: p.cwd, mode: \"full\", worktree: \"lane\", newLane: p.newLane, ...p.model ? { model: p.model } : {} };\n    const token3 = links.tokenFor(owner.id);\n    if (token3) return links.call(token3, \"start\", params, 10 * 6e4);\n    if (localHost()) return await callHost(\"start\", params, hostCtx(owner));\n    throw new Error(\"the computer with the folder isn't connected\");\n  };\n  const stopOnMachine = async (sid, owner, lane) => {\n    const token3 = links.tokenFor(owner.id);\n    if (token3) await links.call(token3, \"stop\", { sid, lane }, 3e4);\n    else if (localHost()) await callHost(\"stop\", { sid, lane }, hostCtx(owner));\n  };\n  const automations = new AutomationStore(redis, o.prefix);\n  const startTool = async (sid, owner, p) => {\n    const params = {\n      sid,\n      invite: signInvite(o.secret, sid, \"owner\"),\n      actorToken: signActor(o.secret, sid, owner.id),\n      tool: p.tool,\n      mode: p.mode,\n      ...p.cwd ? { cwd: p.cwd } : { noFolder: true, project: p.project },\n      ...p.cwd && p.copy ? { worktree: \"lane\", carry: !p.aside, copyName: p.newLane || ENGINE_NAMES[p.tool], ...p.aside ? { aside: { branch: p.aside, fetch: true } } : {} } : {},\n      ...p.newLane ? { newLane: p.newLane } : {},\n      ...p.model ? { model: p.model } : {},\n      ...p.lane ? { lane: p.lane } : {},\n      ...p.guard ? { guard: true } : {}\n    };\n    const token3 = links.tokenFor(owner.id);\n    if (token3) return links.call(token3, \"start\", params, 10 * 6e4);\n    if (localHost()) return await callHost(\"start\", params, hostCtx(owner));\n    throw new Error(\"Your computer isn't connected.\");\n  };","next":"/* VPS-CAPTAIN-PATCH-START */ /* VPS-CAPTAIN-PATCH-V2 */\n  const pickRemoteForTool = async (tool, owner) => {\n    if (!localLinks || !tool) return null;\n    const localList = localHost() ? ((await callHost(\"tools\", {}, hostCtx(owner)).catch(() => null))?.tools ?? []) : [];\n    if (localList.some((t) => t.tool === tool && t.path)) return null;\n    return localLinks.list().find((c) => Array.isArray(c.tools) && c.tools.some((t) => t.tool === tool && t.path && t.loggedIn !== false)) ?? null;\n  };\n  const toRemoteStartParams = (params, remote) => {\n    const rp = { ...params };\n    if (remote && remote.platform !== \"win32\") {\n      if (typeof rp.cwd === \"string\" && /^[a-zA-Z]:[\\\\/]/.test(rp.cwd)) {\n        rp.cwd = process.env.FRIDAY_REMOTE_CWD || (remote && remote.remoteWorkDir) || '/home/dev/work';\n        delete rp.worktree;\n        delete rp.carry;\n        delete rp.copyName;\n        delete rp.aside;\n      }\n      if (Array.isArray(rp.dirs)) {\n        const cleanDirs = rp.dirs.filter((d) => typeof d === \"string\" && !/^[a-zA-Z]:[\\\\/]/.test(d));\n        if (cleanDirs.length) rp.dirs = cleanDirs;\n        else delete rp.dirs;\n      }\n    }\n    return rp;\n  };\n  /* VPS-CAPTAIN-PATCH-END */\n  const toolOptionsFor = async (ownerId) => {\n    const token3 = links.tokenFor(ownerId);\n    const ctx = hostCtx({ id: ownerId, name: \"\" });\n    const listed3 = [...(token3 ? links.status(token3).tools ?? [] : localHost() ? (await callHost(\"tools\", {}, ctx)).tools ?? [] : [])];\n    if (!token3 && localLinks) {\n      for (const c of localLinks.list()) {\n        for (const rt of Array.isArray(c.tools) ? c.tools : []) {\n          if (rt?.path && rt.loggedIn !== false && !listed3.some((x) => x.tool === rt.tool && x.path)) listed3.push(rt);\n        }\n      }\n    }\n    const limits = await (token3 ? links.call(token3, \"usage\", {}, 3e4) : localHost() ? callHost(\"usage\", {}, ctx) : Promise.resolve(null)).catch(() => null);\n    const windowsOf = (t) => {\n      if (!limits) return [];\n      if (t === \"claude\") return (limits.claudeWindows ?? []).map((w) => ({ kind: w.kind ?? \"\", ...w.label ? { label: w.label } : {}, usedPercent: w.utilization === null ? null : w.utilization * 100, resetsAt: w.resetsAt }));\n      const ws = t === \"codex\" ? limits.codexWindows ?? [] : limits.tools?.[t]?.windows ?? [];\n      return ws.map((w) => ({ kind: w.kind, ...w.label ? { label: w.label } : {}, usedPercent: w.usedPercent, resetsAt: w.resetsAt }));\n    };\n    return listed3.filter((t) => !!t.path).map((t) => {\n      const windows2 = windowsOf(t.tool);\n      const used2 = windows2.map((w) => w.usedPercent).filter((u) => u !== null);\n      return { tool: t.tool, ready: t.loggedIn !== false, fullest: used2.length ? Math.max(...used2) : null, windows: windows2 };\n    });\n  };\n  const startOnMachine = async (sid, owner, p) => {\n    const params = { sid, invite: signInvite(o.secret, sid, \"owner\"), actorToken: signActor(o.secret, sid, owner.id), tool: p.tool, cwd: p.cwd, mode: \"full\", worktree: \"lane\", newLane: p.newLane, ...p.model ? { model: p.model } : {} };\n    const token3 = links.tokenFor(owner.id);\n    if (token3) return links.call(token3, \"start\", params, 10 * 6e4);\n    const remote3 = await pickRemoteForTool(p.tool, owner);\n    if (remote3) return localLinks.call(remote3.id, \"start\", toRemoteStartParams(params, remote3), 10 * 6e4);\n    if (localHost()) return await callHost(\"start\", params, hostCtx(owner));\n    throw new Error(\"the computer with the folder isn't connected\");\n  };\n  const stopOnMachine = async (sid, owner, lane) => {\n    const token3 = links.tokenFor(owner.id);\n    if (token3) return void await links.call(token3, \"stop\", { sid, lane }, 3e4);\n    if (localLinks) {\n      const st = await store2.state(sid).catch(() => null);\n      const comp = st?.engines?.[lane]?.computer;\n      if (comp) {\n        const cid = localLinks.current(comp);\n        if (localLinks.connected(cid)) await localLinks.call(cid, \"stop\", { sid, lane }, 3e4);\n        return;\n      }\n    }\n    if (localHost()) await callHost(\"stop\", { sid, lane }, hostCtx(owner));\n  };\n  const automations = new AutomationStore(redis, o.prefix);\n  const startTool = async (sid, owner, p) => {\n    const params = {\n      sid,\n      invite: signInvite(o.secret, sid, \"owner\"),\n      actorToken: signActor(o.secret, sid, owner.id),\n      tool: p.tool,\n      mode: p.mode,\n      ...p.cwd ? { cwd: p.cwd } : { noFolder: true, project: p.project },\n      ...p.cwd && p.copy ? { worktree: \"lane\", carry: !p.aside, copyName: p.newLane || ENGINE_NAMES[p.tool], ...p.aside ? { aside: { branch: p.aside, fetch: true } } : {} } : {},\n      ...p.newLane ? { newLane: p.newLane } : {},\n      ...p.model ? { model: p.model } : {},\n      ...p.lane ? { lane: p.lane } : {},\n      ...p.guard ? { guard: true } : {}\n    };\n    const token3 = links.tokenFor(owner.id);\n    if (token3) return links.call(token3, \"start\", params, 10 * 6e4);\n    const remote3 = await pickRemoteForTool(p.tool, owner);\n    if (remote3) return localLinks.call(remote3.id, \"start\", toRemoteStartParams(params, remote3), 10 * 6e4);\n    if (localHost()) return await callHost(\"start\", params, hostCtx(owner));\n    throw new Error(\"Your computer isn't connected.\");\n  };"},{"id":"block2","orig":"revive: async (sid, lane) => {\n      const st = await store2.state(sid).catch(() => null);\n      const e = st?.engines[lane];\n      if (!st || !e?.tool || !e.cwd) return { ok: false, why: \"it has no coding tool to start\" };\n      if (e.online) return { ok: true };\n      const me = await localNamed();\n      const params = reattachParams(sid, linkToken(sid, st, st.members[me.id]?.role ?? \"owner\"), lane, e, signActor(o.secret, sid, me.id));\n      try {\n        const token3 = links.tokenFor(me.id);\n        if (!token3 && !localHost()) return { ok: false, why: \"the computer with the folder isn't connected\" };\n        const r = token3 ? await links.call(token3, \"start\", params, 10 * 6e4) : await callHost(\"start\", params, hostCtx(me));\n        return r && typeof r === \"object\" && r.error ? { ok: false, why: String(r.error) } : { ok: true };\n      } catch (err3) {\n        return { ok: false, why: err3.message };\n      }\n    },","next":"revive: async (sid, lane) => {\n      const st = await store2.state(sid).catch(() => null);\n      const e = st?.engines[lane];\n      if (!st || !e?.tool || !e.cwd) return { ok: false, why: \"it has no coding tool to start\" };\n      if (e.online) return { ok: true };\n      const me = await localNamed();\n      const params = reattachParams(sid, linkToken(sid, st, st.members[me.id]?.role ?? \"owner\"), lane, e, signActor(o.secret, sid, me.id));\n      try {\n        const token3 = links.tokenFor(me.id);\n        if (token3) {\n          const r = await links.call(token3, \"start\", params, 10 * 6e4);\n          return r && typeof r === \"object\" && r.error ? { ok: false, why: String(r.error) } : { ok: true };\n        }\n        if (e.computer && localLinks) {\n          const cid = localLinks.current(e.computer);\n          if (!localLinks.connected(cid)) return { ok: false, why: \"the remote computer isn't connected yet\" };\n          const r = await localLinks.call(cid, \"start\", params, 10 * 6e4);\n          return r && typeof r === \"object\" && r.error ? { ok: false, why: String(r.error) } : { ok: true };\n        }\n        const remote3 = await pickRemoteForTool(e.tool, me);\n        if (remote3) {\n          const r = await localLinks.call(remote3.id, \"start\", toRemoteStartParams(params, remote3), 10 * 6e4);\n          return r && typeof r === \"object\" && r.error ? { ok: false, why: String(r.error) } : { ok: true };\n        }\n        if (!localHost()) return { ok: false, why: \"the computer with the folder isn't connected\" };\n        const r = await callHost(\"start\", params, hostCtx(me));\n        return r && typeof r === \"object\" && r.error ? { ok: false, why: String(r.error) } : { ok: true };\n      } catch (err3) {\n        return { ok: false, why: err3.message };\n      }\n    },"},{"id":"block3","orig":"        if (!useLink) {\n          const user = await identity(req);\n          if (!user && (method === \"start\" || method === \"stop\")) return json2(res, 401, { error: \"Missing user identity\" });\n          const ctx = { serverUrl: selfUrl, user: user ?? { id: \"local\", name: \"你\" }, runners: localRunners, log: (l) => console.log(`[runner] ${l}`) };\n          const value2 = await callHost(method, params, ctx);\n          return json2(res, ok2, method === \"tools\" ? { ...value2, where: \"local\", ...process.env.FRIDAY_HOST === \"1\" ? { remote: true } : {} } : value2);\n        }","next":"        if (!useLink) {\n          const user = await identity(req);\n          if (!user && (method === \"start\" || method === \"stop\")) return json2(res, 401, { error: \"Missing user identity\" });\n          const ctx = { serverUrl: selfUrl, user: user ?? { id: \"local\", name: \"你\" }, runners: localRunners, log: (l) => console.log(`[runner] ${l}`) };\n          if (method === \"start\" && params?.tool) {\n            const remote3 = await pickRemoteForTool(params.tool, ctx.user);\n            if (remote3) {\n              const value2 = await localLinks.call(remote3.id, \"start\", toRemoteStartParams(params, remote3), 10 * 6e4);\n              return json2(res, ok2, value2);\n            }\n          }\n          const value2 = await callHost(method, params, ctx);\n          if (method === \"tools\" && localLinks && Array.isArray(value2?.tools)) {\n            const merged = value2.tools.map((lt) => {\n              if (lt?.path) return lt;\n              for (const c of localLinks.list()) {\n                const rt = Array.isArray(c.tools) ? c.tools.find((x) => x.tool === lt.tool && x.path && x.loggedIn !== false) : null;\n                if (rt) return { ...lt, ...rt };\n              }\n              return lt;\n            });\n            return json2(res, ok2, { ...value2, tools: merged, where: \"local\", ...process.env.FRIDAY_HOST === \"1\" ? { remote: true } : {} });\n          }\n          return json2(res, ok2, method === \"tools\" ? { ...value2, where: \"local\", ...process.env.FRIDAY_HOST === \"1\" ? { remote: true } : {} } : value2);\n        }"},{"id":"block4","orig":"    if (t.machine && localLinks) {\n      const { dirs: _here, ...rest } = params;\n      const there = { ...rest, cwd: projectsOf3(t)[0] ?? `~/Friday/teammates/${t.name}`, makeDir: true, ...projectsOf3(t).length ? { dirs: [...projectsOf3(t).slice(1), `~/Friday/teammates/${t.name}`] } : {} };\n      if (process.env.FRIDAY_TEAMMATES_DRY === \"1\") return teammateStarts.push(there), { lane: there.lane };\n      const on = localLinks.current(t.machine);\n      const name = localLinks.connected(on) ? null : await computerName2(on);\n      if (!localLinks.connected(on)) throw new Error(`${t.name}'s computer${name ? `, ${name},` : \"\"} isn't connected: it starts once that computer links again.`);\n      return await localLinks.call(on, \"start\", there, 10 * 6e4);\n    }\n    if (process.env.FRIDAY_TEAMMATES_DRY === \"1\") {\n      if (params.tool && teammateDry.failing.has(params.tool)) throw new Error(`${ENGINE_NAMES[params.tool]} didn't start (dry run)`);\n      teammateStarts.push(params);\n      if (params.tool) return { lane: params.lane };\n    }\n    const own5 = !at3 || at3.lane === t.lane && !at3.keepAs.includes(\".\");\n    try {\n      const started = await callHost(\"start\", params, hostCtx(owner));","next":"    if (t.machine && localLinks) {\n      const { dirs: _here, ...rest } = params;\n      const there = { ...rest, cwd: projectsOf3(t)[0] ?? `~/Friday/teammates/${t.name}`, makeDir: true, ...projectsOf3(t).length ? { dirs: [...projectsOf3(t).slice(1), `~/Friday/teammates/${t.name}`] } : {} };\n      if (process.env.FRIDAY_TEAMMATES_DRY === \"1\") return teammateStarts.push(there), { lane: there.lane };\n      const on = localLinks.current(t.machine);\n      const name = localLinks.connected(on) ? null : await computerName2(on);\n      if (!localLinks.connected(on)) throw new Error(`${t.name}'s computer${name ? `, ${name},` : \"\"} isn't connected: it starts once that computer links again.`);\n      const remoteTools = localLinks.status(on).tools ?? [];\n      const hasRemoteTool = !params.tool || remoteTools.some((x) => x.tool === params.tool && x.path);\n      const localTools = localHost() ? ((await callHost(\"tools\", {}, hostCtx(owner)).catch(() => null))?.tools ?? []) : [];\n      const hasLocalTool = !!(params.tool && localTools.some((x) => x.tool === params.tool && x.path));\n      if (hasRemoteTool || !hasLocalTool) return await localLinks.call(on, \"start\", there, 10 * 6e4);\n    }\n    if (process.env.FRIDAY_TEAMMATES_DRY === \"1\") {\n      if (params.tool && teammateDry.failing.has(params.tool)) throw new Error(`${ENGINE_NAMES[params.tool]} didn't start (dry run)`);\n      teammateStarts.push(params);\n      if (params.tool) return { lane: params.lane };\n    }\n    const own5 = !at3 || at3.lane === t.lane && !at3.keepAs.includes(\".\");\n    try {\n      const remote3 = params.tool ? await pickRemoteForTool(params.tool, owner) : null;\n      const started = remote3 ? await localLinks.call(remote3.id, \"start\", toRemoteStartParams(params, remote3), 10 * 6e4) : await callHost(\"start\", params, hostCtx(owner));"}];

function captainPatchAnchors() {
  return {
    block1: CAPTAIN_PATCH_BLOCKS[0].orig,
    block2: CAPTAIN_PATCH_BLOCKS[1].orig,
    block3: CAPTAIN_PATCH_BLOCKS[2].orig,
    block4: CAPTAIN_PATCH_BLOCKS[3].orig,
  };
}

function sourceHasV2(src) {
  return String(src || '').includes(PATCH_MARKER_V2);
}

function sourceHasV1Only(src) {
  const text = String(src || '');
  return text.includes(PATCH_MARKER) && !sourceHasV2(text);
}

function buildPatchedSource(src) {
  const text = String(src || '');
  if (sourceHasV2(text)) return { ok: true, status: 'skipped', source: text };
  const counts = {};
  for (const block of CAPTAIN_PATCH_BLOCKS) {
    const found = text.split(block.orig).length - 1;
    counts[block.id] = found;
    if (found !== 1) return { ok: false, status: 'incompatible', source: text, counts };
  }
  let out = text;
  for (const block of CAPTAIN_PATCH_BLOCKS) out = out.replace(block.orig, block.next);
  if (!sourceHasV2(out) || !out.includes(PATCH_MARKER)) {
    return { ok: false, status: 'incompatible', source: text, counts };
  }
  return { ok: true, status: 'applied', source: out, counts };
}

function assertSyntaxFile(tmpFile) {
  if (typeof deps.beforeSyntaxCheck === 'function') deps.beforeSyntaxCheck(tmpFile);
  execFileSync(process.execPath, ['--check', tmpFile], { windowsHide: true, stdio: 'pipe' });
}

function syntaxTempPath(target) {
  const ext = path.extname(target) || '.mjs';
  const base = path.basename(target, ext);
  return path.join(path.dirname(target), `${base}.friday-syntax-${process.pid}-${Date.now()}${ext}`);
}

function removeFileQuiet(file) {
  try { if (file && fs.existsSync(file)) fs.unlinkSync(file); } catch { /* ignore */ }
}

function atomicReplace(tmpFile, target) {
  const swap = `${target}.friday-swap-${process.pid}`;
  removeFileQuiet(swap);
  fs.renameSync(target, swap);
  try {
    fs.renameSync(tmpFile, target);
  } catch (err) {
    try { fs.renameSync(swap, target); } catch { /* keep trying below */ }
    removeFileQuiet(tmpFile);
    throw err;
  }
  removeFileQuiet(swap);
}

function applyCaptainPatch(mainPath) {
  const target = String(mainPath || '');
  if (!target || !fs.existsSync(target)) return { ok: false, status: 'not_installed' };
  const onDisk = fs.readFileSync(target);
  let src = onDisk.toString('utf8');
  if (sourceHasV2(src)) return { ok: true, status: 'skipped' };
  let base = onDisk;
  if (sourceHasV1Only(src)) {
    const saved = backupPathFor(target);
    if (!fs.existsSync(saved)) return { ok: false, status: 'no_backup' };
    base = fs.readFileSync(saved);
    src = base.toString('utf8');
    if (sourceHasV2(src)) return { ok: true, status: 'skipped' };
    if (sourceHasV1Only(src)) return { ok: false, status: 'incompatible' };
  }
  const built = buildPatchedSource(src);
  if (!built.ok || built.status !== 'applied') {
    return { ok: false, status: 'incompatible' };
  }
  const tmpFile = syntaxTempPath(target);
  try {
    fs.writeFileSync(tmpFile, built.source, 'utf8');
    assertSyntaxFile(tmpFile);
  } catch (err) {
    removeFileQuiet(tmpFile);
    return { ok: false, status: 'syntax_error', error: redactText(err && err.message ? err.message : err) };
  }
  try {
    const backup = backupPathFor(target);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, base);
    atomicReplace(tmpFile, target);
  } catch (err) {
    removeFileQuiet(tmpFile);
    const current = fs.readFileSync(target);
    if (!current.equals(onDisk)) {
      try { fs.writeFileSync(target, onDisk); } catch { /* ignore */ }
    }
    return { ok: false, status: 'syntax_error', error: redactText(err && err.message ? err.message : err) };
  }
  return { ok: true, status: 'applied', backup: backupPathFor(target) };
}

function restoreCaptainPatch(mainPath) {
  const target = String(mainPath || '');
  if (!target || !fs.existsSync(target)) return { ok: false, status: 'not_installed' };
  const backup = backupPathFor(target);
  if (!fs.existsSync(backup)) return { ok: false, status: 'no_backup' };
  const bytes = fs.readFileSync(backup);
  const tmpFile = syntaxTempPath(target);
  try {
    fs.writeFileSync(tmpFile, bytes);
    assertSyntaxFile(tmpFile);
    atomicReplace(tmpFile, target);
  } catch (err) {
    removeFileQuiet(tmpFile);
    return { ok: false, status: 'syntax_error', error: redactText(err && err.message ? err.message : err) };
  }
  return { ok: true, status: 'restored', backup };
}

function inspectPatch(prefs) {
  const local = prefs && prefs.exePath !== undefined && prefs.installed !== undefined ? prefs : readLocalFiles(prefs);
  const zh = zhPatchDetected();
  if (!local.exePath) {
    return { status: 'not_installed', zhPatchDetected: zh, mainPath: '', version: local.version || '', backup: false };
  }
  const mainPath = pathsFromExe(local.exePath).main;
  if (!mainPath || !fs.existsSync(mainPath)) {
    return { status: 'not_installed', zhPatchDetected: zh, mainPath: mainPath || '', version: local.version || '', backup: false };
  }
  let src = '';
  try { src = fs.readFileSync(mainPath, 'utf8'); } catch { src = ''; }
  const backup = backupPathFor(mainPath);
  const hasBackup = (() => { try { return fs.existsSync(backup); } catch { return false; } })();
  const version = versionForMain(mainPath);
  const info = { zhPatchDetected: zh, mainPath, version, backup: hasBackup };
  if (sourceHasV2(src)) return { status: 'applied', needsUpgrade: false, ...info };
  if (sourceHasV1Only(src)) return { status: 'not_applied', needsUpgrade: true, ...info };
  const built = buildPatchedSource(src);
  if (!built.ok) return { status: 'incompatible', needsUpgrade: false, ...info };
  return { status: 'not_applied', needsUpgrade: false, ...info };
}

function rewritePairingLinkForTunnel(link) {
  const raw = String(link || '').trim();
  const qIndex = raw.indexOf('?');
  if (!/^friday:\/\/computer\?/i.test(raw) || qIndex < 0) return { ok: false, error: '配对链接无效' };
  const map = new Map();
  for (const part of raw.slice(qIndex + 1).split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const key = decodeURIComponent(eq < 0 ? part : part.slice(0, eq));
    const value = decodeURIComponent(eq < 0 ? '' : part.slice(eq + 1));
    map.set(key, value);
  }
  const port = Number(map.get('p'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: '配对端口无效' };
  const pairs = ['h=127.0.0.1'];
  for (const key of ['p', 'c', 's', 'n', 'f']) {
    if (!map.has(key)) continue;
    pairs.push(`${key}=${encodeURIComponent(map.get(key))}`);
  }
  return { ok: true, port, link: `friday://computer?${pairs.join('&')}` };
}

function linkIsSafe(link) {
  return typeof link === 'string'
    && link.startsWith('friday://computer?')
    && link.length < 2000
    && !/[\r\n\0'"`$\\]/.test(link);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildProvisionScript(link) {
  return [
    'set -eu',
    `FRIDAY_PAIR_LINK=${shellQuote(link)}`,
    'if ! command -v node >/dev/null 2>&1; then echo NODE_MISSING; exit 3; fi',
    'NODE_MAJOR=$(node -p "Number(String(process.versions.node).split(\'.\')[0])")',
    'if [ "$NODE_MAJOR" -lt 22 ]; then echo NODE_TOO_OLD; exit 3; fi',
    'if ! command -v git >/dev/null 2>&1; then echo GIT_MISSING; exit 4; fi',
    'ROOT="$HOME/.friday-linked"',
    'mkdir -p "$ROOT"',
    'cd "$ROOT"',
    'if [ ! -f package.json ]; then npm init -y >/dev/null; fi',
    'npm install github:splashxmoon/friday-code',
    'umask 077',
    'printf \'%s\\n\' "$FRIDAY_PAIR_LINK" > "$ROOT/pair-link.txt"',
    'cat > "$ROOT/run-linked.sh" << \'EOS\'',
    '#!/bin/bash',
    'set -eu',
    'ROOT="$HOME/.friday-linked"',
    'BIN="$ROOT/node_modules/.bin/friday"',
    'LINK=$(cat "$ROOT/pair-link.txt")',
    'export FRIDAY_PAIR_LINK="$LINK"',
    'exec "$BIN" link "$LINK"',
    'EOS',
    'chmod +x "$ROOT/run-linked.sh"',
    'mkdir -p "$HOME/.config/systemd/user"',
    'cat > "$HOME/.config/systemd/user/friday-linked.service" << \'EOS\'',
    '[Unit]',
    'Description=Friday linked node',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    'ExecStart=%h/.friday-linked/run-linked.sh',
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    'EOS',
    'if command -v systemctl >/dev/null 2>&1 && [ -n "${XDG_RUNTIME_DIR:-}" ] && systemctl --user show-environment >/dev/null 2>&1; then',
    '  systemctl --user daemon-reload',
    '  systemctl --user enable friday-linked.service',
    '  systemctl --user restart friday-linked.service',
    '  echo SYSTEMD_OK',
    'else',
    '  echo NO_SYSTEMD_USER',
    '  if [ -f "$ROOT/friday-linked.pid" ]; then kill "$(cat "$ROOT/friday-linked.pid")" 2>/dev/null || true; fi',
    '  nohup "$ROOT/run-linked.sh" > "$ROOT/friday-linked.log" 2>&1 &',
    '  echo $! > "$ROOT/friday-linked.pid"',
    'fi',
    '',
  ].join('\n');
}

function buildProvisionCommand(link) {
  if (!linkIsSafe(link)) return '';
  const b64 = Buffer.from(buildProvisionScript(link), 'utf8').toString('base64');
  return `printf '%s' '${b64}' | base64 -d | bash`;
}

function buildUpdateScript() {
  return [
    'set -eu',
    'ROOT="$HOME/.friday-linked"',
    'if [ ! -d "$ROOT" ]; then echo NOT_INSTALLED; exit 5; fi',
    'cd "$ROOT"',
    'npm install github:splashxmoon/friday-code',
    'if command -v systemctl >/dev/null 2>&1 && [ -n "${XDG_RUNTIME_DIR:-}" ] && systemctl --user show-environment >/dev/null 2>&1; then',
    '  systemctl --user restart friday-linked.service',
    '  echo SYSTEMD_OK',
    'else',
    '  echo NO_SYSTEMD_USER',
    '  if [ -f "$ROOT/friday-linked.pid" ]; then kill "$(cat "$ROOT/friday-linked.pid")" 2>/dev/null || true; fi',
    '  if [ -x "$ROOT/run-linked.sh" ]; then nohup "$ROOT/run-linked.sh" > "$ROOT/friday-linked.log" 2>&1 & echo $! > "$ROOT/friday-linked.pid"; fi',
    'fi',
    '',
  ].join('\n');
}

function buildServiceProbeScript() {
  return [
    'if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active friday-linked.service >/dev/null 2>&1; then echo ACTIVE; exit 0; fi',
    'if [ -f "$HOME/.friday-linked/friday-linked.pid" ]; then echo FALLBACK; exit 0; fi',
    'echo INACTIVE',
    'exit 0',
    '',
  ].join('\n');
}

function remoteBash(script) {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return `printf '%s' '${b64}' | base64 -d | bash`;
}

function parseLegacyOutput(exitCode, stdout, stderr) {
  const text = `${stdout}\n${stderr}`;
  if (/ERROR:|cannot find the file|cannot be found|系统找不到|不存在/i.test(text)) {
    return { detected: false, running: false };
  }
  if (exitCode !== 0) return { detected: false, running: false };
  const running = /\bRunning\b|正在运行/.test(text);
  return { detected: true, running };
}

function parsePowerShellTaskState(exitCode, stdout) {
  if (exitCode !== 0) return null;
  const match = String(stdout || '').match(/\b(Running|Ready|Disabled|Queued|Unknown)\b/);
  if (!match) return null;
  return { detected: true, running: match[1] === 'Running' };
}

async function detectLegacyTask() {
  if (process.platform !== 'win32' && !deps.allowLegacyProbe) return { detected: false, running: false };
  const ps = await execFileAsync('powershell', [
    '-NoProfile',
    '-Command',
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $t=Get-ScheduledTask -TaskName 'FridayVpsTunnel' -ErrorAction SilentlyContinue; if($t){$t.State}",
  ]);
  const parsed = parsePowerShellTaskState(ps.exitCode, ps.stdout);
  if (parsed) return parsed;
  const result = await execFileAsync('schtasks', ['/Query', '/TN', LEGACY_TASK, '/FO', 'LIST']);
  return parseLegacyOutput(result.exitCode, result.stdout, result.stderr);
}

function isChildAlive(child) {
  return Boolean(child && child.pid && !child.killed && child.exitCode == null && child.signalCode == null);
}

function killChild(child) {
  if (!child) return;
  try { child.kill(); } catch { /* ignore */ }
  if (child.pid && process.platform === 'win32') {
    try {
      const killer = spawnCmd('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      if (killer && typeof killer.on === 'function') killer.on('error', () => {});
      if (killer && typeof killer.unref === 'function') killer.unref();
    } catch { /* ignore */ }
  }
}

function tunnelSnapshot(legacy) {
  const alive = isChildAlive(state.child);
  return {
    running: alive,
    port: state.port,
    pid: alive ? state.child.pid : null,
    legacyTaskDetected: Boolean(legacy && legacy.running),
    backoffMs: BACKOFF_MS[Math.min(state.backoffIdx, BACKOFF_MS.length - 1)],
    restarts: state.restarts,
    error: state.error ? redactText(state.error) : null,
  };
}

function buildTunnelArgs(conn, port) {
  const safePort = Number(port);
  const trust = require('../../server/ssh-trust');
  const creds = require('../../server/ssh-credentials');
  const interactive = creds.needsInteractiveSecret(conn || {});
  const forward = `127.0.0.1:${safePort}:127.0.0.1:${safePort}`;
  const args = [
    ...trust.sshTrustArgs({ batchMode: !interactive }),
    '-N',
    '-R', forward,
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'TCPKeepAlive=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-p', String((conn && conn.port) || 22),
  ];
  if (conn && conn.identityFile) args.push('-i', String(conn.identityFile), '-o', 'IdentitiesOnly=yes');
  const user = (conn && conn.user) || 'root';
  const host = (conn && conn.host) || '';
  args.push(`${user}@${host}`);
  return args;
}

function rememberStderr(child) {
  let buf = Buffer.alloc(0);
  if (child && child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (chunk) => {
      buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
      if (buf.length > 512) buf = buf.subarray(buf.length - 512);
    });
  }
  return () => redactText(buf.toString('utf8'));
}

function bindChild(child, generation, readStderr) {
  const onExit = (code) => {
    if (generation !== state.generation) return;
    if (state.child === child) state.child = null;
    if (!state.wanted) return;
    const delay = BACKOFF_MS[Math.min(state.backoffIdx, BACKOFF_MS.length - 1)];
    state.backoffIdx = Math.min(state.backoffIdx + 1, BACKOFF_MS.length - 1);
    state.restarts += 1;
    const tail = typeof readStderr === 'function' ? readStderr() : '';
    if (code !== 0 && code != null && String(tail || '').trim()) state.error = tail;
    else state.error = state.error || 'SSH 反向隧道已断开，正在重连';
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!state.wanted) return;
      startTunnel({ conn: state.conn, port: state.port, fromRetry: true, ctx: state.launchCtx }).catch(() => {});
    }, delay);
    if (state.timer && typeof state.timer.unref === 'function') state.timer.unref();
  };
  if (child && typeof child.on === 'function') child.on('exit', onExit);
  if (child && typeof child.on === 'function') {
    child.on('error', (err) => { state.error = redactText(err && err.message ? err.message : err); });
  }
}

async function sshEnv(conn, ctx) {
  const base = { ...process.env };
  const sshExec = getSshExec(ctx);
  const merged = sshExec && typeof sshExec.mergeConn === 'function' ? sshExec.mergeConn(conn || {}) : (conn || {});
  if (!sshExec || typeof sshExec.nativeEnv !== 'function') return { env: base, merged };
  try {
    const extra = await sshExec.nativeEnv(merged);
    return { env: { ...base, ...(extra || {}) }, merged };
  } catch (err) {
    const wrapped = new Error(redactText(err && err.message ? err.message : err));
    wrapped.code = err && err.code;
    throw wrapped;
  }
}

async function startTunnel({ conn, port, fromRetry, ctx } = {}) {
  const launchCtx = ctx || state.launchCtx || null;
  const legacy = await detectLegacyTask();
  if (legacy.running) {
    stopTunnel();
    return { ok: false, code: 'legacy_conflict', error: '检测到正在运行的计划任务 FridayVpsTunnel', legacyTaskDetected: true };
  }
  const safePort = Number(port);
  if (!conn || !conn.host) return { ok: false, error: '没有可用的 VPS SSH 连接' };
  if (!Number.isInteger(safePort) || safePort < 1 || safePort > 65535) return { ok: false, error: '隧道端口无效' };
  if (isChildAlive(state.child) && state.port === safePort) return { ok: true, port: safePort, pid: state.child.pid, already: true };
  stopTunnel();
  if (!fromRetry) state.backoffIdx = 0;
  state.wanted = true;
  state.port = safePort;
  state.launchCtx = launchCtx;
  state.error = '';
  let prepared;
  try { prepared = await sshEnv(conn, launchCtx); } catch (err) {
    state.wanted = false;
    state.error = redactText(err && err.message ? err.message : err);
    return { ok: false, error: state.error };
  }
  const merged = prepared.merged || conn;
  state.conn = {
    host: String(merged.host || conn.host),
    user: String(merged.user || conn.user || 'root'),
    port: Number(merged.port || conn.port || 22) || 22,
    authMethod: merged.authMethod || conn.authMethod || 'agent',
    identityFile: merged.identityFile || '',
    configAlias: merged.configAlias || '',
    remoteWorkDir: merged.remoteWorkDir || conn.remoteWorkDir || '',
  };
  await killOrphanTunnelProcesses(safePort);
  const args = buildTunnelArgs(merged, safePort);
  const child = spawnCmd('ssh', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: prepared.env });
  state.child = child;
  bindChild(child, state.generation, rememberStderr(child));
  return { ok: true, port: safePort, pid: child && child.pid ? child.pid : null };
}

function commandMatchesTunnelForward(cmd, port) {
  const text = String(cmd || '').replace(/["']/g, '');
  const spec = `127\\.0\\.0\\.1:${Number(port)}:127\\.0\\.0\\.1:${Number(port)}`;
  return new RegExp(`-R\\s*${spec}`, 'i').test(text);
}

async function killOrphanTunnelProcesses(port) {
  if (process.platform !== 'win32' && !deps.allowLegacyProbe) return 0;
  const safePort = Number(port);
  if (!Number.isInteger(safePort)) return 0;
  const listed = await execFileAsync('powershell', [
    '-NoProfile',
    '-Command',
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter \"Name='ssh.exe'\" | ForEach-Object { '{0}`t{1}' -f $_.ProcessId, $_.CommandLine }",
  ]);
  if (listed.exitCode !== 0) return 0;
  const ownPid = state.child && state.child.pid;
  let killed = 0;
  for (const line of String(listed.stdout || '').split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const pid = Number(line.slice(0, tab).trim());
    const cmd = line.slice(tab + 1);
    if (!Number.isInteger(pid) || pid <= 0 || pid === ownPid) continue;
    if (!commandMatchesTunnelForward(cmd, safePort)) continue;
    await execFileAsync('taskkill', ['/PID', String(pid), '/F'], 8000);
    killed += 1;
  }
  if (killed > 0) await sleep(800);
  return killed;
}

function stopTunnel() {
  state.wanted = false;
  state.generation += 1;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const child = state.child;
  state.child = null;
  killChild(child);
  return { ok: true };
}

function installShutdownHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  const bye = () => { try { stopTunnel(); } catch { /* ignore */ } };
  process.once('exit', bye);
  process.once('SIGINT', () => { bye(); process.exit(0); });
  process.once('SIGTERM', () => { bye(); process.exit(0); });
}

function prefsSlice(raw) {
  let ui = null;
  try { ui = require('../../server/ui-prefs'); } catch { ui = null; }
  const src = raw && typeof raw === 'object' ? raw : {};
  if (!ui) {
    return {
      workbenchMode: src.workbenchMode === 'friday' || src.workbenchMode === 'both' ? src.workbenchMode : 'cloudcli',
      fridayAutoStartTunnel: src.fridayAutoStartTunnel === true,
      fridayOpenMode: src.fridayOpenMode === 'browser' ? 'browser' : 'desktop',
      fridayExePath: typeof src.fridayExePath === 'string' ? src.fridayExePath : '',
    };
  }
  return {
    workbenchMode: ui.normalizeWorkbenchMode(src.workbenchMode),
    fridayAutoStartTunnel: src.fridayAutoStartTunnel === true,
    fridayOpenMode: ui.normalizeFridayOpenMode(src.fridayOpenMode),
    fridayExePath: ui.normalizeFridayExePath(src.fridayExePath),
  };
}

function loadPrefs(ctx) {
  if (ctx && typeof ctx.loadPrefs === 'function') return prefsSlice(ctx.loadPrefs() || {});
  const ui = (ctx && ctx.uiPrefs) || require('../../server/ui-prefs');
  return prefsSlice(ui.load());
}

function resolveConn(ctx) {
  if (ctx && typeof ctx.resolveConn === 'function') return ctx.resolveConn() || null;
  if (ctx && typeof ctx.getNodeById === 'function') {
    try {
      const node = ctx.getNodeById();
      if (node && node.enabled !== false && (node.hostName || node.sshHost)) {
        return {
          host: String(node.hostName || node.sshHost).trim(),
          user: String(node.sshUser || node.user || 'root').trim() || 'root',
          port: Number(node.sshPort || node.port || 22) || 22,
          authMethod: node.authMethod || 'agent',
          identityFile: node.identityFile || '',
          configAlias: node.configAlias || node.sshHost || '',
          remoteWorkDir: node.remoteWorkDir || '',
        };
      }
    } catch { /* ignore */ }
  }
  try {
    const wizard = (ctx && ctx.vpsWizard) || require('../../server/vps-wizard');
    const stored = (wizard.loadState && wizard.loadState()) || {};
    const conn = stored.connection || {};
    if (conn.host && conn.host !== 'local') {
      return {
        host: String(conn.host).trim(),
        user: String(conn.user || 'root').trim() || 'root',
        port: Number(conn.port || 22) || 22,
        authMethod: conn.authMethod || 'agent',
        identityFile: conn.identityFile || '',
        configAlias: conn.configAlias || '',
        remoteWorkDir: '',
      };
    }
  } catch { /* ignore */ }
  return null;
}

function getSshExec(ctx) {
  if (deps.sshExec) return deps.sshExec;
  if (ctx && ctx.sshExec) return ctx.sshExec;
  return require('../../server/ssh-exec');
}

async function execRemote(ctx, script, timeoutMs) {
  const conn = resolveConn(ctx);
  if (!conn) return { ok: false, exitCode: 2, stdout: '', stderr: '没有可用的 VPS SSH 连接' };
  const sshExec = getSshExec(ctx);
  const result = await sshExec.execCommand(conn, remoteBash(script), { timeoutMs: timeoutMs || 120000 });
  return {
    ok: result && result.exitCode === 0,
    exitCode: result && result.exitCode,
    stdout: redactText(result && result.stdout),
    stderr: redactText(result && result.stderr),
    conn,
  };
}

async function probeRemote(ctx, deep) {
  const conn = resolveConn(ctx);
  if (!conn) return { up: false, cached: false, service: 'unknown', reason: 'no_connection', detail: '' };
  const cacheKey = `${conn.user}@${conn.host}:${conn.port}`;
  const now = Date.now();
  if (!deep && remoteCache.value && remoteCache.key === cacheKey && (now - remoteCache.at) < REMOTE_CACHE_MS) {
    return { ...remoteCache.value, cached: true };
  }
  let value;
  try {
    const result = await execRemote(ctx, buildServiceProbeScript(), 8000);
    const text = `${result.stdout}\n${result.stderr}`;
    const active = /\bACTIVE\b/.test(text);
    const fallback = /\bFALLBACK\b/.test(text);
    value = {
      up: Boolean(result.ok && (active || fallback)),
      service: active ? 'active' : (fallback ? 'fallback' : 'inactive'),
      reason: result.ok ? '' : 'probe_failed',
      detail: redactText(text).slice(0, 400),
    };
  } catch (err) {
    value = { up: false, service: 'unknown', reason: 'probe_failed', detail: redactText(err && err.message ? err.message : err).slice(0, 400) };
  }
  remoteCache.at = now;
  remoteCache.key = cacheKey;
  remoteCache.value = value;
  return { ...value, cached: false };
}

function summarizeStatus({ local, tunnel, remote, patch }) {
  if (tunnel.legacyTaskDetected) return 'legacy_conflict';
  if (!local.installed) return 'not_installed';
  if (!patch || patch.status === 'not_applied' || patch.status === 'incompatible' || patch.status === 'not_installed') return 'patch_needed';
  if (!tunnel.running) return 'tunnel_down';
  if (!remote || remote.up !== true) return 'remote_down';
  if (!local.paired || !local.claudeLoggedIn) return 'not_paired';
  return 'ready';
}

async function status(opts = {}) {
  const ctx = opts.ctx || {};
  const prefs = loadPrefs(ctx);
  const files = readLocalFiles(prefs);
  const computers = await probeComputers(files);
  const legacy = await detectLegacyTask();
  const patch = inspectPatch(files);
  const remoteProbe = await probeRemote(ctx, opts.deep === true);
  const local = {
    installed: files.installed,
    exePath: files.exePath,
    dataDir: files.dataDir,
    httpPort: files.httpPort,
    devicePort: files.devicePort,
    version: files.version,
    hasLocalKey: files.hasLocalKey,
    apiUp: computers.apiUp,
    apiReachable: Boolean(computers.apiUp),
    paired: computers.paired,
    claudeLoggedIn: computers.claudeLoggedIn,
    computers: computers.computers,
  };
  const remote = { ...remoteProbe, paired: Boolean(local.paired) };
  const tunnel = tunnelSnapshot(legacy);
  const summary = summarizeStatus({ local, tunnel, remote, patch });
  return scrubValue({
    ok: true,
    prefs,
    local,
    tunnel,
    remote,
    patch,
    ready: summary === 'ready',
    summary,
  });
}

async function pollPaired(local) {
  const step = Number(deps.pollMs) > 0 ? Number(deps.pollMs) : 1000;
  const max = Number(deps.pollMaxMs) > 0 ? Number(deps.pollMaxMs) : 30000;
  const started = Date.now();
  let last = { paired: false, claudeLoggedIn: false };
  while (Date.now() - started <= max) {
    last = await probeComputers({ ...local, hasRunningFile: true });
    if (last.paired && last.claudeLoggedIn) return { ok: true, detail: 'connected' };
    if (Date.now() - started >= max) break;
    await sleep(step);
  }
  return { ok: false, detail: 'timeout' };
}

function spawnFridayGui(exe) {
  const child = spawnCmd(exe, [], {
    /* intentional-gui */
    windowsHide: false,
    detached: true,
    stdio: 'ignore',
  });
  if (child && typeof child.on === 'function') child.on('error', () => {});
  if (child && typeof child.unref === 'function') child.unref();
  return child;
}

async function ensureLocalReady(prefs, restart) {
  let files = readLocalFiles(prefs);
  let snap = await probeComputers(files);
  if (snap.apiUp && !restart) return { ok: true, files, step: { id: 'local_ready', ok: true, detail: 'api_up' } };
  if (!files.exePath) return { ok: false, files, step: { id: 'local_ready', ok: false, detail: 'not_installed' } };
  if (restart && process.platform === 'win32') {
    await execFileAsync('taskkill', ['/IM', 'Friday.exe', '/T', '/F'], 8000);
    await sleep(300);
  }
  try { spawnFridayGui(files.exePath); } catch (err) {
    return { ok: false, files, step: { id: 'local_ready', ok: false, detail: redactText(err && err.message ? err.message : err) } };
  }
  const max = Number(deps.localReadyMs) > 0 ? Number(deps.localReadyMs) : 15000;
  const stepMs = Number(deps.pollMs) > 0 ? Number(deps.pollMs) : 500;
  const started = Date.now();
  while (Date.now() - started <= max) {
    files = readLocalFiles(prefs);
    files.hasRunningFile = true;
    snap = await probeComputers(files);
    if (snap.apiUp) return { ok: true, files: readLocalFiles(prefs), step: { id: 'local_ready', ok: true, detail: 'started' } };
    await sleep(stepMs);
  }
  return { ok: false, files, step: { id: 'local_ready', ok: false, detail: 'api_timeout' } };
}

async function pairAndProvision(opts = {}) {
  const ctx = opts.ctx || opts;
  const steps = [];
  const prefs = loadPrefs(ctx);
  const ready = await ensureLocalReady(prefs, opts.restartFriday === true);
  steps.push(ready.step);
  if (!ready.ok) return { ok: false, steps, status: await status({ ctx, deep: true }) };
  const codeRes = await fridayRequest({
    method: 'POST',
    port: ready.files.httpPort,
    pathname: '/api/computers/code',
    key: memoryKey,
    body: {},
    timeoutMs: 8000,
  });
  const rewritten = rewritePairingLinkForTunnel(codeRes && codeRes.json && codeRes.json.link);
  steps.push({ id: 'pairing_code', ok: Boolean(rewritten.ok), port: rewritten.port || null, detail: rewritten.ok ? `port=${rewritten.port}` : 'no_code' });
  if (!rewritten.ok) return { ok: false, steps, status: await status({ ctx, deep: true }) };
  const conn = resolveConn(ctx);
  const tunnel = await startTunnel({ conn, port: rewritten.port, ctx });
  steps.push({ id: 'tunnel', ok: Boolean(tunnel.ok), port: rewritten.port, detail: tunnel.ok ? 'up' : redactText(tunnel.error || tunnel.code || 'tunnel_failed') });
  if (!tunnel.ok) return { ok: false, steps, status: await status({ ctx, deep: true }) };
  if (opts.applyPatch === true && ready.files.exePath) {
    const mainPath = pathsFromExe(ready.files.exePath).main;
    const applied = applyCaptainPatch(mainPath);
    steps.push({ id: 'patch', ok: Boolean(applied.ok), detail: applied.status });
  }
  const command = buildProvisionCommand(rewritten.link);
  if (!command) {
    steps.push({ id: 'remote_provision', ok: false, detail: 'unsafe_link' });
    return { ok: false, steps, status: await status({ ctx, deep: true }) };
  }
  const remote = await execRemote(ctx, buildProvisionScript(rewritten.link), 180000);
  const text = `${remote.stdout}\n${remote.stderr}`;
  const systemd = /\bSYSTEMD_OK\b/.test(text);
  const fallback = /\bNO_SYSTEMD_USER\b/.test(text);
  const remoteOk = Boolean(remote.ok && (systemd || fallback));
  let detail = systemd ? 'systemd' : (fallback ? '无 systemd user，已降级为后台守护' : redactText(text).slice(0, 300));
  steps.push({ id: 'remote_provision', ok: remoteOk, detail });
  if (!remoteOk) return { ok: false, steps, status: await status({ ctx, deep: true }) };
  const verified = await pollPaired(ready.files);
  steps.push({ id: 'verify', ok: verified.ok, detail: verified.detail });
  remoteCache.at = 0;
  return { ok: verified.ok, steps, status: await status({ ctx, deep: true }) };
}

async function updateRemote(ctx) {
  const remote = await execRemote(ctx, buildUpdateScript(), 180000);
  const text = `${remote.stdout}\n${remote.stderr}`;
  remoteCache.at = 0;
  const ok = Boolean(remote.ok && /\b(SYSTEMD_OK|NO_SYSTEMD_USER)\b/.test(text));
  return {
    ok,
    detail: /\bNO_SYSTEMD_USER\b/.test(text) ? '无 systemd user，已尝试后台重启' : redactText(text).slice(0, 300),
    status: await status({ ctx, deep: true }),
  };
}

async function migrateLegacyTask(opts = {}) {
  const ctx = opts.ctx || opts;
  if (process.platform !== 'win32' && !deps.allowLegacyProbe) {
    return { ok: false, error: '当前系统没有 FridayVpsTunnel 计划任务', status: await status({ ctx }) };
  }
  await execFileAsync('schtasks', ['/End', '/TN', LEGACY_TASK], 8000);
  const disabled = await execFileAsync('schtasks', ['/Change', '/TN', LEGACY_TASK, '/DISABLE'], 8000);
  const ok = disabled.exitCode === 0;
  let tunnel = null;
  if (ok) {
    const prefs = loadPrefs(ctx);
    const files = readLocalFiles(prefs);
    const port = files.devicePort || DEFAULT_DEVICE_PORT;
    await killOrphanTunnelProcesses(port);
    if (opts.startTunnelAfter !== false) {
      tunnel = await startTunnel({ conn: resolveConn(ctx), port, ctx });
    }
  }
  return {
    ok: Boolean(ok && (opts.startTunnelAfter === false || (tunnel && tunnel.ok))),
    detail: ok ? '已停用 FridayVpsTunnel' : '停用计划任务失败',
    tunnel,
    status: await status({ ctx, deep: true }),
  };
}

async function heal(ctx) {
  const actions = [];
  const legacy = await detectLegacyTask();
  if (legacy.running) {
    const migrated = await migrateLegacyTask({ ctx, startTunnelAfter: false });
    actions.push({ id: 'legacy_task', ok: migrated.detail === '已停用 FridayVpsTunnel', detail: migrated.detail });
  }
  const prefs = loadPrefs(ctx);
  const files = readLocalFiles(prefs);
  const conn = resolveConn(ctx);
  if (!isChildAlive(state.child)) {
    if (!conn) actions.push({ id: 'tunnel', ok: false, detail: '没有可用的 VPS SSH 连接' });
    else {
      const tunnel = await startTunnel({ conn, port: files.devicePort || DEFAULT_DEVICE_PORT, ctx });
      actions.push({ id: 'tunnel', ok: Boolean(tunnel.ok), detail: tunnel.ok ? 'up' : redactText(tunnel.error || tunnel.code || '') });
    }
  } else {
    actions.push({ id: 'tunnel', ok: true, detail: 'already_up' });
  }
  if (conn) {
    const remote = await execRemote(ctx, buildServiceProbeScript(), 8000);
    const text = `${remote.stdout}\n${remote.stderr}`;
    if (remote.ok && /\bACTIVE\b|\bFALLBACK\b/.test(text)) {
      actions.push({ id: 'remote', ok: true, detail: /\bACTIVE\b/.test(text) ? 'active' : 'fallback' });
    } else {
      const restarted = await execRemote(ctx, 'systemctl --user restart friday-linked.service >/dev/null 2>&1 || true\necho RESTARTED\n', 20000);
      actions.push({ id: 'remote', ok: Boolean(restarted.ok), detail: 'restarted' });
    }
  }
  const patch = inspectPatch(files);
  if (patch.status === 'not_applied' && patch.mainPath) {
    const applied = applyCaptainPatch(patch.mainPath);
    actions.push({ id: 'patch', ok: Boolean(applied.ok), detail: applied.status });
  } else if (patch.status === 'applied') {
    actions.push({ id: 'patch', ok: true, detail: 'applied' });
  }
  remoteCache.at = 0;
  const snap = await status({ ctx, deep: true });
  const ok = actions.every((item) => item.ok !== false);
  return { ok, actions, status: snap };
}

async function bootAutoStart(ctx = {}) {
  const prefs = loadPrefs(ctx);
  if (prefs.fridayAutoStartTunnel !== true) return { ok: true, skipped: true, reason: 'disabled' };
  const legacy = await detectLegacyTask();
  if (legacy.running) return { ok: false, skipped: true, reason: 'legacy_conflict', legacyTaskDetected: true };
  const files = readLocalFiles(prefs);
  const conn = resolveConn(ctx);
  if (!conn) return { ok: false, skipped: true, reason: 'no_connection' };
  installShutdownHooks();
  return startTunnel({ conn, port: files.devicePort || DEFAULT_DEVICE_PORT, ctx });
}

async function openFriday(opts = {}) {
  const ctx = opts.ctx || {};
  const prefs = loadPrefs(ctx);
  const mode = opts.mode === 'browser' || opts.mode === 'desktop' ? opts.mode : prefs.fridayOpenMode;
  const files = readLocalFiles(prefs);
  if (mode === 'browser') {
    const url = `http://127.0.0.1:${files.httpPort}/`;
    let spec;
    try { spec = require('../../server/platform').openUrl(url); } catch (err) {
      return { ok: false, error: redactText(err && err.message ? err.message : err) };
    }
    const child = spawnCmd(spec.cmd, spec.args, { windowsHide: true, stdio: 'ignore', detached: true });
    if (child && typeof child.on === 'function') child.on('error', () => {});
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, mode: 'browser', url };
  }
  if (!files.exePath) return { ok: false, error: 'Friday.exe 未找到' };
  const child = spawnFridayGui(files.exePath);
  return { ok: true, mode: 'desktop', pid: child && child.pid ? child.pid : null };
}

async function applyPatchAction(opts = {}) {
  const ctx = opts.ctx || {};
  const prefs = loadPrefs(ctx);
  const files = readLocalFiles(prefs);
  const mainPath = files.exePath ? pathsFromExe(files.exePath).main : '';
  const applied = applyCaptainPatch(mainPath);
  if (applied.ok && opts.restartFriday === true && files.exePath) await ensureLocalReady(prefs, true);
  return { ...applied, status: applied.status, snapshot: await status({ ctx, deep: true }) };
}

async function restorePatchAction(opts = {}) {
  const ctx = opts.ctx || {};
  const prefs = loadPrefs(ctx);
  const files = readLocalFiles(prefs);
  const mainPath = files.exePath ? pathsFromExe(files.exePath).main : '';
  const restored = restoreCaptainPatch(mainPath);
  if (restored.ok && opts.restartFriday === true && files.exePath) await ensureLocalReady(prefs, true);
  return { ...restored, snapshot: await status({ ctx, deep: true }) };
}

function isLoopbackHostHeader(hostHeader) {
  const host = String(hostHeader || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function originAllowed(req, port) {
  const origin = req.headers.origin || req.headers.Origin;
  if (!origin) return true;
  try {
    const parsed = new URL(String(origin));
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loop = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const originPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    return loop && originPort === Number(port);
  } catch {
    return false;
  }
}

function readBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(Object.assign(new Error('invalid json'), { statusCode: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  const safe = scrubValue(obj);
  const text = JSON.stringify(safe);
  if (!res.headersSent) {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(text),
    });
  }
  res.end(text);
}

function sendText(res, code, text) {
  const safe = redactText(text);
  if (!res.headersSent) {
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  }
  res.end(safe);
}

async function updatePrefs(body, ctx) {
  const ui = (ctx && ctx.uiPrefs) || require('../../server/ui-prefs');
  const patch = {};
  if (Object.prototype.hasOwnProperty.call(body, 'workbenchMode')) {
    const mode = String(body.workbenchMode || '').trim().toLowerCase();
    if (mode !== 'cloudcli' && mode !== 'friday' && mode !== 'both') return { statusCode: 400, error: 'workbenchMode 只能是 cloudcli、friday 或 both' };
    patch.workbenchMode = mode;
    if ((mode === 'friday' || mode === 'both') && body.fridayAutoStartTunnel !== false) {
      patch.fridayAutoStartTunnel = true;
    }
  }
  if (Object.prototype.hasOwnProperty.call(body, 'fridayAutoStartTunnel')) {
    if (typeof body.fridayAutoStartTunnel !== 'boolean') return { statusCode: 400, error: 'fridayAutoStartTunnel 必须是布尔值' };
    patch.fridayAutoStartTunnel = body.fridayAutoStartTunnel;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'fridayOpenMode')) {
    const mode = String(body.fridayOpenMode || '').trim().toLowerCase();
    if (mode !== 'desktop' && mode !== 'browser') return { statusCode: 400, error: 'fridayOpenMode 只能是 desktop 或 browser' };
    patch.fridayOpenMode = mode;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'fridayExePath')) {
    const raw = ui.stripPathQuotes(body.fridayExePath);
    const norm = ui.normalizeFridayExePath(body.fridayExePath);
    if (raw && !norm) return { statusCode: 400, error: 'fridayExePath 必须是空或绝对路径' };
    patch.fridayExePath = norm;
  }
  const saved = ctx && typeof ctx.savePrefs === 'function' ? ctx.savePrefs(patch) : ui.save(patch);
  return { prefs: prefsSlice(saved) };
}

async function handleHttp(req, res, ctx = {}) {
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    sendJson(res, 400, { ok: false, error: 'bad url' });
    return true;
  }
  if (!(url.pathname === '/api/friday' || url.pathname.startsWith('/api/friday/'))) return false;
  if (!isLoopbackHostHeader(req.headers.host)) {
    sendText(res, 403, 'Forbidden host');
    return true;
  }
  const port = Number(ctx.port) || 0;
  if (!originAllowed(req, port)) {
    sendText(res, 403, 'Forbidden origin');
    return true;
  }
  try {
    const method = req.method || 'GET';
    const pathname = url.pathname;
    if (method === 'GET' && pathname === '/api/friday/status') {
      sendJson(res, 200, await status({ ctx, deep: url.searchParams.get('deep') === '1' }));
      return true;
    }
    if (method !== 'POST') {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return true;
    }
    const body = await readBody(req);
    if (pathname === '/api/friday/prefs') {
      const updated = await updatePrefs(body || {}, ctx);
      if (updated.error) sendJson(res, updated.statusCode || 400, { ok: false, error: updated.error });
      else sendJson(res, 200, { ok: true, prefs: updated.prefs });
      return true;
    }
    if (pathname === '/api/friday/tunnel/start') {
      const prefs = loadPrefs(ctx);
      const files = readLocalFiles(prefs);
      const tunnel = await startTunnel({ conn: resolveConn(ctx), port: files.devicePort || DEFAULT_DEVICE_PORT, ctx });
      sendJson(res, 200, { ...tunnel, status: await status({ ctx }) });
      return true;
    }
    if (pathname === '/api/friday/tunnel/stop') {
      sendJson(res, 200, { ...stopTunnel(), status: await status({ ctx }) });
      return true;
    }
    if (pathname === '/api/friday/pair') {
      sendJson(res, 200, await pairAndProvision({ ...body, ctx }));
      return true;
    }
    if (pathname === '/api/friday/heal') {
      sendJson(res, 200, await heal(ctx));
      return true;
    }
    if (pathname === '/api/friday/remote/update') {
      sendJson(res, 200, await updateRemote(ctx));
      return true;
    }
    if (pathname === '/api/friday/patch/apply') {
      const applied = await applyPatchAction({ ...body, ctx });
      sendJson(res, 200, { ok: Boolean(applied.ok), status: applied.status, error: applied.error || null, snapshot: applied.snapshot });
      return true;
    }
    if (pathname === '/api/friday/patch/restore') {
      const restored = await restorePatchAction({ ...body, ctx });
      sendJson(res, 200, { ok: Boolean(restored.ok), status: restored.status, error: restored.error || null, snapshot: restored.snapshot });
      return true;
    }
    if (pathname === '/api/friday/open') {
      sendJson(res, 200, await openFriday({ mode: body && body.mode, ctx }));
      return true;
    }
    if (pathname === '/api/friday/migrate-legacy-task') {
      sendJson(res, 200, await migrateLegacyTask({ ctx, startTunnelAfter: true }));
      return true;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
    return true;
  } catch (err) {
    const code = err && err.statusCode ? err.statusCode : 500;
    sendJson(res, code, { ok: false, error: redactText(err && err.message ? err.message : err) });
    return true;
  }
}

module.exports = {
  PATCH_MARKER,
  PATCH_MARKER_V2,
  captainPatchAnchors,
  rewritePairingLinkForTunnel,
  buildProvisionCommand,
  buildTunnelArgs,
  commandMatchesTunnelForward,
  applyCaptainPatch,
  restoreCaptainPatch,
  inspectPatch,
  detectLegacyTask,
  migrateLegacyTask,
  startTunnel,
  stopTunnel,
  installShutdownHooks,
  bootAutoStart,
  status,
  pairAndProvision,
  heal,
  updateRemote,
  openFriday,
  handleHttp,
  fridayDataDir,
  _testSetDeps,
};
