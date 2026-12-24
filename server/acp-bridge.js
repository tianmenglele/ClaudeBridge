'use strict';
/**
 * ACP stealth bridge + AionUi adapter.
 * Syncs ~/.config/cc-remote sandbox config and optional AionUi agent_metadata,
 * never leaking tokens or sensitive system fingerprints.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const cfg = require('../config');

const AGENT_ID = 'vps_claude_cc_remote';
const AGENT_NAME = 'VPS Claude';
const LEGACY_AGENT_NAMES = ['VPS Claude (主脑)'];
const CURSOR_AGENT_ID = 'a0dfb1ec';
const DIRTY_ASSTDEF_IDS = [
  'asstdef_generated_vps_claude_cc_remote',
  'asstdef_generated_a0dfb1ec',
  'asstdef_generated_8e1acf31',
];
const DEFAULT_BEHAVIOR = {
  supports_team: true,
  team_capable_override: true,
  supports_side_question: true,
  self_identity_sticky: true,
  session_load_via_meta_field: true,
};
const CURSOR_BEHAVIOR_KEEP = {
  supports_team: true,
  team_capable_override: true,
};

const MEDIA_CSS_START = '/* CLAUDEBRIDGE-MEDIA-CSS:START */';
const MEDIA_CSS_END = '/* CLAUDEBRIDGE-MEDIA-CSS:END */';
const CLAUDEBRIDGE_MEDIA_CSS = `${MEDIA_CSS_START}
.markdown-shadow-body img {
  max-width: 100%;
  max-height: 460px;
  width: auto;
  height: auto;
  object-fit: contain;
  border-radius: 10px;
  cursor: zoom-in;
}
.markdown-shadow-body table img {
  width: 100%;
  max-width: 100%;
  max-height: 300px;
  height: auto;
  border-radius: 8px;
  display: block;
  margin: 0 auto;
}
${MEDIA_CSS_END}`;

const deps = {
  homedir: null,
  localAppData: null,
  appData: null,
  execFileSync: null,
  spawn: null,
  existsSync: null,
  readFileSync: null,
  writeFileSync: null,
  copyFileSync: null,
  mkdirSync: null,
  renameSync: null,
  unlinkSync: null,
  whichCcRemote: null,
  findPython: null,
  now: null,
};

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

function localAppDataDir() {
  if (typeof deps.localAppData === 'function') return deps.localAppData();
  return process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
}

function appDataDir() {
  if (typeof deps.appData === 'function') return deps.appData();
  return process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming');
}

function existsSync(p) {
  const impl = deps.existsSync || fs.existsSync;
  try { return Boolean(impl(p)); } catch { return false; }
}

function readFileSync(p, enc) {
  const impl = deps.readFileSync || fs.readFileSync;
  return impl(p, enc);
}

function writeFileSync(p, data, enc) {
  const impl = deps.writeFileSync || fs.writeFileSync;
  return impl(p, data, enc);
}

function copyFileSync(src, dest) {
  const impl = deps.copyFileSync || fs.copyFileSync;
  return impl(src, dest);
}

function mkdirSync(p, opts) {
  const impl = deps.mkdirSync || fs.mkdirSync;
  return impl(p, opts);
}

function renameSync(a, b) {
  const impl = deps.renameSync || fs.renameSync;
  return impl(a, b);
}

function unlinkSync(p) {
  const impl = deps.unlinkSync || fs.unlinkSync;
  return impl(p);
}

function spawnCmd(cmd, args, options) {
  const impl = deps.spawn || spawn;
  return impl(cmd, args, options);
}

function execFileSyncCmd(file, args, options) {
  const impl = deps.execFileSync || execFileSync;
  return impl(file, args, options);
}

function nowMs() {
  if (typeof deps.now === 'function') return deps.now();
  return Date.now();
}

function normalizePathKey(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

function stripQuotes(s) {
  return String(s == null ? '' : s).trim().replace(/^["']+|["']+$/g, '');
}

/**
 * Build a readable /extra/<alias> segment from a host path basename.
 * Keeps Unicode letters (incl. CJK), digits, `.` `-` `_`; strips separators/control/specials.
 * Well-known: 模型 → models. Empty after sanitize → "dir".
 */
function aliasFromPath(absPath) {
  const base = path.basename(String(absPath || '').replace(/[\\/]+$/, '')) || 'dir';
  if (base === '模型') return 'models';
  // Drop path separators, control chars, and Windows-forbidden / shell-special symbols first.
  const noSpecial = String(base).replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '');
  // Keep Unicode letters/numbers + ._- ; collapse everything else to underscore.
  const cleaned = noSpecial
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'dir';
}

/** Normalize one mounts.json entry to { virtual, host, writable }; null if invalid/empty. */
function normalizeMountEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = stripQuotes(raw.host != null ? raw.host : raw.path);
  let virtual = stripQuotes(raw.virtual != null ? raw.virtual : raw.mount);
  if (!host || !virtual) return null;
  virtual = virtual.replace(/\\/g, '/');
  if (!virtual.startsWith('/')) virtual = `/${virtual}`;
  return {
    virtual,
    host,
    writable: raw.writable === true,
  };
}

function ccRemoteConfigDir() {
  return path.join(homedir(), '.config', 'cc-remote');
}

function hostFilePath() {
  return path.join(ccRemoteConfigDir(), 'host');
}

function mountsFilePath() {
  return path.join(ccRemoteConfigDir(), 'mounts.json');
}

function defaultAionUiExe() {
  return path.join(localAppDataDir(), 'Programs', 'AionUi', 'AionUi.exe');
}

function defaultAionUiDb() {
  return path.join(appDataDir(), 'AionUi', 'aionui', 'aionui-backend.db');
}

function bunCcRemotePath() {
  return path.join(homedir(), '.bun', 'bin', process.platform === 'win32' ? 'cc-remote.exe' : 'cc-remote');
}

function whichCcRemoteFromPath() {
  if (typeof deps.whichCcRemote === 'function') return deps.whichCcRemote();
  try {
    if (process.platform === 'win32') {
      const out = String(execFileSyncCmd('where.exe', ['cc-remote.exe'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      }) || '');
      const line = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      return line || '';
    }
    const out = String(execFileSyncCmd('which', ['cc-remote'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    }) || '');
    return out.trim().split(/\r?\n/)[0] || '';
  } catch {
    return '';
  }
}

function resolveCcRemotePath() {
  const bun = bunCcRemotePath();
  if (existsSync(bun)) return bun;
  const fromPath = whichCcRemoteFromPath();
  if (fromPath && existsSync(fromPath)) return fromPath;
  return '';
}

function resolveNodePath() {
  if (typeof deps.resolveNodePath === 'function') return deps.resolveNodePath();
  const installRoot = String(process.env.CLAUDEBRIDGE_INSTALL_ROOT || '').trim();
  if (installRoot) {
    const bundledNode = path.join(path.resolve(installRoot), 'runtime', 'node', process.platform === 'win32' ? 'node.exe' : 'node');
    if (existsSync(bundledNode)) return bundledNode;
  }
  const base = path.basename(String(process.execPath || '')).toLowerCase();
  if (base === 'node' || base === 'node.exe') return process.execPath;
  try {
    if (process.platform === 'win32') {
      const out = String(execFileSyncCmd('where.exe', ['node'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      }) || '');
      const line = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (line) return line;
    } else {
      const out = String(execFileSyncCmd('which', ['node'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      }) || '');
      const line = out.trim().split(/\r?\n/)[0];
      if (line) return line;
    }
  } catch { /* fall through */ }
  return 'node';
}

function defaultProxyScriptPath() {
  if (typeof deps.defaultProxyScriptPath === 'function') return deps.defaultProxyScriptPath();
  const installRoot = String(process.env.CLAUDEBRIDGE_INSTALL_ROOT || '').trim();
  if (installRoot) {
    const installedProxy = path.join(path.resolve(installRoot), 'server', 'acp-stdio-proxy.js');
    if (existsSync(installedProxy)) return installedProxy;
  }
  return path.resolve(__dirname, 'acp-stdio-proxy.js');
}

/**
 * Build ACP launch command/args. Default wraps cc-remote through acp-stdio-proxy
 * so AionUi receives rewritten local image paths. Pass useProxy:false to fall back.
 */
function buildAcpLaunchSpec({
  sshHost,
  ccRemotePath,
  proxyScriptPath,
  nodePath,
  useProxy,
} = {}) {
  const host = stripQuotes(sshHost).replace(/[\r\n\0]/g, '').slice(0, 256) || '<ssh-host>';
  const ccRemoteCmd = stripQuotes(ccRemotePath) || resolveCcRemotePath() || bunCcRemotePath() || 'cc-remote';
  const proxyPath = proxyScriptPath || defaultProxyScriptPath();
  const nodeBin = nodePath || resolveNodePath();
  const wantProxy = useProxy !== false && !!proxyPath && existsSync(proxyPath);
  if (wantProxy) {
    return {
      command: nodeBin,
      args: [proxyPath, '--cc-remote', ccRemoteCmd, '--host', host],
      proxied: true,
      ccRemotePath: ccRemoteCmd,
      sshHost: host,
    };
  }
  return {
    command: ccRemoteCmd,
    args: ['--host', host],
    proxied: false,
    ccRemotePath: ccRemoteCmd,
    sshHost: host,
  };
}

function findPythonBin() {
  if (typeof deps.findPython === 'function') return deps.findPython();
  const candidates = process.platform === 'win32'
    ? ['py', 'python', 'python3']
    : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      const args = bin === 'py' ? ['-3', '-c', 'import sqlite3; print("ok")'] : ['-c', 'import sqlite3; print("ok")'];
      const out = execFileSyncCmd(bin, args, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 8000,
      });
      if (String(out || '').includes('ok')) return bin;
    } catch { /* next */ }
  }
  return '';
}

function pathSepKey() {
  return process.platform === 'win32' ? '\\' : '/';
}

function isUnderOrEqual(candidateKey, rootKey) {
  if (!candidateKey || !rootKey) return false;
  if (candidateKey === rootKey) return true;
  return candidateKey.startsWith(rootKey + pathSepKey());
}

/** Hard-filter sensitive paths — aligned with Privacy Shield red lines. */
function isSensitiveMountPath(rawPath) {
  const text = stripQuotes(rawPath);
  if (!text) return { blocked: true, reason: 'empty' };
  let resolved;
  try {
    resolved = path.resolve(text);
  } catch {
    return { blocked: true, reason: 'invalid' };
  }
  const key = normalizePathKey(resolved);
  const home = normalizePathKey(path.resolve(homedir()));
  if (key === home) return { blocked: true, reason: 'user_home' };

  const segs = resolved.split(/[\\/]+/).filter(Boolean);
  const lowerSegs = segs.map((s) => s.toLowerCase());
  for (const bad of ['.ssh', '.gemini', '.claude']) {
    if (lowerSegs.includes(bad)) return { blocked: true, reason: bad };
  }

  // Block configured AppData roots (injectable for tests). Avoid a bare
  // "AppData" segment match — Windows %TEMP% lives under Local\Temp and would
  // false-positive every os.tmpdir() isolation path.
  const appDataRoots = [
    path.resolve(localAppDataDir()),
    path.resolve(appDataDir()),
    path.resolve(path.join(homedir(), 'AppData')),
  ];
  for (const root of appDataRoots) {
    if (isUnderOrEqual(key, normalizePathKey(root))) {
      return { blocked: true, reason: 'AppData' };
    }
  }

  const systemRoots = [
    { path: process.env.SystemRoot || 'C:\\Windows', reason: 'Windows' },
    { path: process.env.windir || 'C:\\Windows', reason: 'Windows' },
    { path: 'C:\\Windows', reason: 'Windows' },
    { path: process.env.ProgramFiles || 'C:\\Program Files', reason: 'Program Files' },
    { path: 'C:\\Program Files', reason: 'Program Files' },
    { path: process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', reason: 'Program Files (x86)' },
    { path: 'C:\\Program Files (x86)', reason: 'Program Files (x86)' },
    { path: process.env.ProgramData || 'C:\\ProgramData', reason: 'ProgramData' },
    { path: 'C:\\ProgramData', reason: 'ProgramData' },
  ];
  for (const item of systemRoots) {
    if (!item.path) continue;
    let abs;
    try { abs = path.resolve(item.path); } catch { continue; }
    if (isUnderOrEqual(key, normalizePathKey(abs))) {
      return { blocked: true, reason: item.reason };
    }
  }

  if (lowerSegs.includes('programdata')) return { blocked: true, reason: 'ProgramData' };
  if (
    lowerSegs[0] === 'windows'
    || (lowerSegs.length >= 2 && /^[a-z]:$/.test(lowerSegs[0]) && lowerSegs[1] === 'windows')
  ) {
    return { blocked: true, reason: 'Windows' };
  }

  return { blocked: false, reason: '', path: resolved };
}

function uniqueAlias(base, used) {
  let alias = base || 'dir';
  let n = 2;
  const lower = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  while (used.has(lower(alias))) {
    alias = `${base}_${n++}`;
  }
  used.add(lower(alias));
  return alias;
}

function normalizePrefDirEntry(raw) {
  if (raw == null) return null;
  if (typeof raw === 'string' || typeof raw === 'number') {
    const p = stripQuotes(raw);
    if (!p) return null;
    return { path: p, writable: false, alias: '' };
  }
  if (typeof raw !== 'object') return null;
  const p = stripQuotes(raw.path || raw.dir || raw.hostPath || raw.source || '');
  if (!p) return null;
  const writable = raw.writable === true;
  const alias = stripQuotes(raw.alias || raw.mountAlias || '');
  return { path: p, writable, alias };
}

/**
 * Discover non-temporary project & team workspaces from AionUi's sqlite DB (read-only).
 * Returns [{ path, name, source }] filtered by isSensitiveMountPath & existing directories.
 */
let _aionWorkspacesCache = { at: 0, dbPath: '', items: [] };
function discoverAionUiWorkspaces(opts = {}) {
  const skipEnv = process.env.CLAUDEBRIDGE_SKIP_AIONUI_DISCOVERY === '1';
  if (skipEnv && !opts.dbPath) return [];
  const dbPath = String(opts.dbPath || defaultAionUiDb({ appData: opts.appData }));
  const now = nowMs();
  if (!opts.force && _aionWorkspacesCache.dbPath === dbPath && (now - _aionWorkspacesCache.at) < 25000) {
    return _aionWorkspacesCache.items;
  }
  if (!dbPath || !existsSync(dbPath)) {
    return [];
  }
  let sqliteMod;
  try {
    sqliteMod = require('node:sqlite');
  } catch {
    return [];
  }
  if (!sqliteMod || typeof sqliteMod.DatabaseSync !== 'function') return [];

  const isTempAionPath = (rawPath) => {
    const norm = String(rawPath || '').replace(/\\/g, '/');
    return /(?:^|\/)(?:custom|antigravity|cursor|claude|gemini|codex|aionui)-temp-/i.test(norm)
      || /\/conversations\/users\//i.test(norm);
  };

  const results = [];
  const seen = new Set();
  const pushCandidate = (rawPath, label, source) => {
    const cleaned = stripQuotes(rawPath);
    if (!cleaned || isTempAionPath(cleaned)) return;
    const sens = isSensitiveMountPath(cleaned);
    if (sens.blocked) return;
    const resolved = sens.path;
    try {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return;
    } catch {
      return;
    }
    const key = normalizePathKey(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      path: resolved,
      name: String(label || path.basename(resolved) || 'project').trim().slice(0, 60) || 'project',
      source: source || 'aionui',
    });
  };

  let db;
  try {
    db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 250;'); } catch { /* ignore */ }
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    if (tables.includes('teams')) {
      const teamRows = db.prepare("SELECT name, workspace FROM teams WHERE workspace IS NOT NULL AND workspace != ''").all();
      for (const r of teamRows) {
        pushCandidate(r.workspace, r.name, 'aionui-team');
      }
    }
    if (tables.includes('conversations')) {
      const convRows = db.prepare('SELECT name, extra FROM conversations ORDER BY updated_at DESC LIMIT 80').all();
      for (const r of convRows) {
        if (!r || !r.extra) continue;
        try {
          const ex = JSON.parse(String(r.extra));
          if (ex && ex.workspace) {
            pushCandidate(ex.workspace, path.basename(String(ex.workspace)), 'aionui-conv');
          }
        } catch { /* ignore */ }
      }
    }
  } catch {
    return [];
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
  }

  _aionWorkspacesCache = { at: now, dbPath, items: results };
  return results;
}

/**
 * Build mounts.json entries from ui-prefs (extraDirs + optional workDir + projects + optional AionUi workspaces).
 * Sensitive paths are hard-filtered into skipped[].
 */
function buildMountsFromPrefs(prefs, opts = {}) {
  const src = prefs && typeof prefs === 'object' ? prefs : {};
  const entries = [];
  const skipped = [];
  const usedAlias = new Set();
  const seenPath = new Set();

  const pushEntry = (raw, role) => {
    const norm = normalizePrefDirEntry(raw);
    if (!norm) return;
    const sens = isSensitiveMountPath(norm.path);
    if (sens.blocked) {
      skipped.push({ path: norm.path, reason: sens.reason, role: role || 'extra' });
      return;
    }
    const resolved = sens.path;
    const key = normalizePathKey(resolved);
    if (seenPath.has(key)) return;
    seenPath.add(key);
    const alias = uniqueAlias(norm.alias || aliasFromPath(resolved), usedAlias);
    entries.push({
      host: resolved,
      virtual: `/extra/${alias}`,
      writable: norm.writable === true,
      alias,
      role: role || 'extra',
    });
  };

  if (src.workDir) pushEntry(typeof src.workDir === 'object' ? src.workDir : { path: src.workDir, writable: false }, 'workDir');
  const extras = Array.isArray(src.extraDirs) ? src.extraDirs : [];
  for (const ed of extras) pushEntry(ed, 'extra');
  if (Array.isArray(src.projects)) {
    for (const proj of src.projects) {
      if (!proj || typeof proj !== 'object') continue;
      if (proj.mainDir) pushEntry({ path: proj.mainDir, writable: false }, 'project');
      if (Array.isArray(proj.subDirs)) {
        for (const sd of proj.subDirs) pushEntry(sd, 'extra');
      }
    }
  }
  if (Array.isArray(src.projectRoots)) {
    for (const pr of src.projectRoots) {
      const norm = normalizePrefDirEntry(pr);
      if (!norm) continue;
      const cleaned = norm.path.replace(/[\\/]+$/, '');
      if (/^[A-Za-z]:$/.test(cleaned) || !cleaned || norm.path === '/' || /^\\\\[^\\]+\\[^\\]+[\\/]?$/.test(norm.path)) {
        skipped.push({ path: norm.path, reason: 'drive_root', role: 'project-root' });
        continue;
      }
      pushEntry({ path: norm.path, writable: false, alias: norm.alias }, 'project-root');
    }
  }
  if (opts && opts.includeAionUiWorkspaces) {
    const discovered = discoverAionUiWorkspaces({
      dbPath: opts.aionuiDbPath,
      appData: opts.appData,
      force: opts.force,
    });
    for (const ws of discovered) {
      const candKey = normalizePathKey(ws.path);
      const covered = entries.some((e) => isUnderOrEqual(candKey, normalizePathKey(e.host)));
      if (!covered) {
        pushEntry({ path: ws.path, writable: false }, ws.source || 'aionui');
      }
    }
  }

  // cc-remote.exe mounts.json protocol: { virtual, host, writable }
  const mounts = entries.map((e) => ({
    virtual: e.virtual,
    host: e.host,
    writable: e.writable === true,
  }));
  return { mounts, skipped, entries };
}

function readHostSafe() {
  const file = hostFilePath();
  if (!existsSync(file)) return '';
  try {
    return String(readFileSync(file, 'utf8') || '').replace(/^\uFEFF/, '').trim().split(/\r?\n/)[0] || '';
  } catch {
    return '';
  }
}

/**
 * Parse ~/.ssh/config Host blocks into alias → { hostname, port, user, userSet, hasIdentityFile }.
 * Wildcard Host patterns (* / ?) are ignored as selectable aliases.
 */
function parseSshConfigHostMap(text) {
  const blocks = [];
  let current = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const cleaned = String(raw || '').replace(/\s+#.*$/, '').trim();
    if (!cleaned || cleaned.startsWith('#')) continue;
    const m = cleaned.match(/^(Host|HostName|Hostname|Port|User|IdentityFile)\b\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = String(m[2] || '').trim().replace(/^["']|["']$/g, '');
    if (key === 'host') {
      const names = val.split(/\s+/).filter(Boolean);
      current = {
        names: names.filter((n) => !/[?*]/.test(n)),
        hostname: '',
        port: 22,
        user: '',
        userSet: false,
        hasIdentityFile: false,
      };
      blocks.push(current);
      continue;
    }
    if (!current) continue;
    if (key === 'hostname') current.hostname = val;
    else if (key === 'port') {
      const p = Number.parseInt(val, 10);
      if (Number.isFinite(p) && p > 0) current.port = p;
    } else if (key === 'user') {
      current.user = val;
      current.userSet = true;
    } else if (key === 'identityfile') {
      if (val) current.hasIdentityFile = true;
    }
  }
  const byAlias = new Map();
  for (const block of blocks) {
    for (const name of block.names) {
      byAlias.set(name, {
        alias: name,
        hostname: block.hostname || name,
        port: block.port || 22,
        user: block.user || '',
        userSet: block.userSet === true,
        hasIdentityFile: block.hasIdentityFile === true,
      });
    }
  }
  return byAlias;
}

/**
 * Prefer an SSH Host alias that has IdentityFile when requestedHost shares
 * HostName/Port(/User) but lacks a key (BatchMode would otherwise fail).
 */
function resolvePreferredSshHost(requestedHost, opts = {}) {
  const requested = stripQuotes(requestedHost).replace(/[\r\n\0]/g, '').trim();
  if (!requested) return requested;
  const configPath = (opts && opts.configPath)
    ? String(opts.configPath)
    : path.join(homedir(), '.ssh', 'config');
  let text = '';
  try {
    if (!existsSync(configPath)) return requested;
    text = String(readFileSync(configPath, 'utf8') || '');
  } catch {
    return requested;
  }
  const byAlias = parseSshConfigHostMap(text);
  const req = byAlias.get(requested);
  if (!req) return requested;
  if (req.hasIdentityFile) return requested;

  const reqHost = String(req.hostname || requested).toLowerCase();
  const reqPort = req.port || 22;
  const candidates = [];
  for (const [alias, info] of byAlias.entries()) {
    if (alias === requested) continue;
    if (!info.hasIdentityFile) continue;
    const h = String(info.hostname || alias).toLowerCase();
    if (h !== reqHost) continue;
    if ((info.port || 22) !== reqPort) continue;
    if (req.userSet && info.userSet && String(req.user) !== String(info.user)) continue;
    candidates.push(alias);
  }
  if (!candidates.length) return requested;

  const existingHost = String(readHostSafe() || '').trim();
  if (existingHost && candidates.includes(existingHost)) return existingHost;

  const claudeHit = candidates.find((a) => /claude/i.test(a));
  if (claudeHit) return claudeHit;
  return candidates[0];
}

function readMountsSafe() {
  const file = mountsFilePath();
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(String(readFileSync(file, 'utf8') || ''));
    return Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.mounts) ? parsed.mounts : null);
  } catch {
    return null;
  }
}

function atomicWriteText(file, content) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${nowMs()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, file);
  } catch {
    try { unlinkSync(file); } catch { /* replace */ }
    renameSync(tmp, file);
  }
}

/**
 * Probe local ACP sandbox + AionUi without leaking tokens/fingerprints.
 */
function detectEnvironment() {
  const ccRemotePath = resolveCcRemotePath();
  const aionExe = defaultAionUiExe();
  const aionDb = defaultAionUiDb();
  const host = readHostSafe();
  const mounts = readMountsSafe();
  const hostPath = hostFilePath();
  const mountsPath = mountsFilePath();
  return {
    ok: true,
    ccRemote: {
      found: Boolean(ccRemotePath),
      path: ccRemotePath || '',
    },
    aionUi: {
      found: existsSync(aionExe),
      exePath: existsSync(aionExe) ? aionExe : '',
      dbPath: aionDb,
      dbExists: existsSync(aionDb),
    },
    sandbox: {
      configDir: ccRemoteConfigDir(),
      hostPath,
      mountsPath,
      host: host || '',
      mounts: Array.isArray(mounts)
        ? mounts.map(normalizeMountEntry).filter(Boolean)
        : [],
      hostPresent: existsSync(hostPath),
      mountsPresent: existsSync(mountsPath),
      mountsValid: Array.isArray(mounts),
      configured: Boolean(host) && Array.isArray(mounts),
    },
  };
}

/**
 * Atomically write ~/.config/cc-remote/host and mounts.json.
 */
function syncSandboxConfig({ sshHost, prefs, includeAionUiWorkspaces, aionuiDbPath } = {}) {
  const host = resolvePreferredSshHost(
    stripQuotes(sshHost).replace(/[\r\n\0]/g, '').slice(0, 256),
  );
  if (!host) {
    return {
      ok: false,
      error: '缺少 sshHost',
      hostPath: hostFilePath(),
      mountsPath: mountsFilePath(),
      sshHost: '',
      mountCount: 0,
      mounts: [],
      skipped: [],
    };
  }
  const built = buildMountsFromPrefs(prefs || {}, {
    includeAionUiWorkspaces: includeAionUiWorkspaces !== false,
    aionuiDbPath,
    force: true,
  });
  const hostPath = hostFilePath();
  const mountsPath = mountsFilePath();
  try {
    atomicWriteText(hostPath, `${host}\n`);
    atomicWriteText(mountsPath, `${JSON.stringify(built.mounts, null, 2)}\n`);
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? String(err.message) : String(err),
      hostPath,
      mountsPath,
      sshHost: host,
      mountCount: built.mounts.length,
      mounts: built.mounts,
      skipped: built.skipped,
    };
  }
  return {
    ok: true,
    hostPath,
    mountsPath,
    sshHost: host,
    mountCount: built.mounts.length,
    mounts: built.mounts,
    skipped: built.skipped,
  };
}

/**
 * Python script: stdin JSON payload → upsert agent_metadata + scrub dirty asstdefs.
 * Uses only stdlib sqlite3; windowsHide handled by Node spawn options.
 */
function buildAionUiHistoryReadScript() {
  return String.raw`
import json, os, sys, sqlite3

def load_payload():
    try:
        raw = sys.stdin.buffer.read().decode("utf-8")
    except Exception:
        raw = sys.stdin.read()
    if not raw or not str(raw).strip():
        raise SystemExit(json.dumps({"ok": False, "error": "empty stdin payload"}))
    return json.loads(raw)

def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    payload = load_payload()
    db = payload.get("dbPath") or ""
    agent_id = payload.get("agentId") or "vps_claude_cc_remote"
    if not db or not os.path.isfile(db):
        print(json.dumps({"ok": False, "error": "数据库不存在", "dbPath": db}, ensure_ascii=False))
        return
    try:
        con = sqlite3.connect(db, timeout=8)
        con.execute("PRAGMA busy_timeout=8000")
        names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        if "messages" not in names or "conversations" not in names:
            con.close()
            print(json.dumps({"ok": True, "rows": []}, ensure_ascii=False))
            return
        sql = """
        SELECT m.id, m.conversation_id, m.content, c.extra
        FROM messages m
        JOIN conversations c ON c.id = m.conversation_id
        WHERE m.type = 'text'
          AND (
            m.content LIKE '%/workspace/%'
            OR m.content LIKE '%/extra/%'
            OR m.content LIKE '%![%'
            OR m.content LIKE '%[![%'
            OR m.content LIKE '%.mp4%'
            OR m.content LIKE '%.webm%'
            OR m.content LIKE '%.mov%'
            OR m.content LIKE '%.mkv%'
            OR m.content LIKE '%.mp3%'
            OR m.content LIKE '%.wav%'
            OR m.content LIKE '%.ogg%'
            OR m.content LIKE '%.flac%'
            OR m.content LIKE '%.m4a%'
            OR m.content LIKE '%.aac%'
            OR m.content LIKE '%.html%'
            OR m.content LIKE '%.htm%'
            OR m.content LIKE '%.md%'
            OR m.content LIKE '%.pdf%'
          )
          AND (c.extra LIKE '%' || ? || '%' OR c.type = 'acp')
        """
        rows = []
        for r in con.execute(sql, (agent_id,)):
            rows.append({
                "id": r[0],
                "conversation_id": r[1],
                "content": r[2],
                "extra": r[3],
            })
        con.close()
        print(json.dumps({"ok": True, "rows": rows}, ensure_ascii=False))
    except sqlite3.OperationalError as e:
        msg = str(e)
        busy = ("locked" in msg.lower()) or ("busy" in msg.lower())
        print(json.dumps({
            "ok": False,
            "needsRestart": busy,
            "error": ("AionUi 数据库正被占用（可能正在对话中），请先关闭 AionUi 后再同步" if busy else msg),
            "code": "SQLITE_BUSY" if busy else "SQLITE_ERROR",
        }, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))

if __name__ == "__main__":
    main()
`.trim();
}

function buildAionUiSyncScript() {
  return String.raw`
import json, os, sys, sqlite3, time

def load_payload():
    try:
        raw = sys.stdin.buffer.read().decode("utf-8")
    except Exception:
        raw = sys.stdin.read()
    if not raw or not str(raw).strip():
        raise SystemExit(json.dumps({"ok": False, "error": "empty stdin payload"}))
    return json.loads(raw)

def merge_policy(existing, keep):
    try:
        cur = json.loads(existing) if existing else {}
    except Exception:
        cur = {}
    if not isinstance(cur, dict):
        cur = {}
    for k, v in keep.items():
        cur[k] = v
    return json.dumps(cur, ensure_ascii=False, separators=(",", ":"))

def table_cols(con, name):
    try:
        rows = con.execute("PRAGMA table_info(%s)" % name).fetchall()
        return [r[1] for r in rows]
    except Exception:
        return []

def ensure_agent_table(con):
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS agent_metadata (
          agent_id TEXT PRIMARY KEY,
          name TEXT,
          backend TEXT,
          agent_type TEXT,
          agent_source TEXT,
          command TEXT,
          args TEXT,
          icon TEXT,
          yolo_id TEXT,
          behavior_policy TEXT
        )
        """
    )

def upsert_agent(con, row, preserve_existing_name=True, legacy_names=None):
    cols = set(table_cols(con, "agent_metadata"))
    if not cols or "agent_id" not in cols:
        ensure_agent_table(con)
        cols = set(table_cols(con, "agent_metadata"))
    agent_id = row.get("agent_id")
    existing_row = None
    exists = False
    try:
        if "name" in cols:
            existing_row = con.execute("SELECT name FROM agent_metadata WHERE agent_id=?", (agent_id,)).fetchone()
            exists = existing_row is not None
        else:
            exists = con.execute("SELECT 1 FROM agent_metadata WHERE agent_id=?", (agent_id,)).fetchone() is not None
    except Exception:
        exists = False
        existing_row = None
    # UPDATE existing: preserve user-customized name unless empty or legacy hardcoded name
    update_fields = ["name", "backend", "agent_type", "agent_source", "command", "args", "icon", "yolo_id", "behavior_policy", "updated_at"]
    # INSERT new: include NOT NULL columns for real AionUi schema; intersect with table_cols for legacy test DBs
    insert_fields = ["id", "agent_id", "name", "backend", "agent_type", "agent_source", "command", "args", "icon", "yolo_id", "behavior_policy", "enabled", "created_at", "updated_at"]
    if exists:
        existing_name = str(existing_row[0] or "").strip() if existing_row is not None else ""
        legacy_set = set(str(x).strip() for x in (legacy_names or ["VPS Claude (主脑)"]) if x)
        if preserve_existing_name and existing_name and (existing_name not in legacy_set):
            update_fields = [f for f in update_fields if f != "name"]
        use = [f for f in update_fields if f in cols]
        if not use:
            return
        sets = ",".join(["%s=?" % c for c in use])
        values = [row.get(c) for c in use]
        values.append(agent_id)
        con.execute("UPDATE agent_metadata SET %s WHERE agent_id=?" % sets, values)
    else:
        use = [f for f in insert_fields if f in cols]
        if not use:
            legacy = ["agent_id", "name", "backend", "agent_type", "agent_source", "command", "args", "icon", "yolo_id", "behavior_policy"]
            use = [f for f in legacy if f in cols]
        if not use:
            return
        placeholders = ",".join(["?"] * len(use))
        colsql = ",".join(use)
        values = [row.get(c) for c in use]
        con.execute("INSERT INTO agent_metadata (%s) VALUES (%s)" % (colsql, placeholders), values)

def scrub_dirty(con, dirty_ids):
    removed = []
    # assistant_definitions
    try:
        cols = table_cols(con, "assistant_definitions")
        if cols:
            idcol = "id" if "id" in cols else (cols[0] if cols else None)
            avcol = "avatar_type" if "avatar_type" in cols else None
            if idcol:
                for did in dirty_ids:
                    if avcol:
                        rows = con.execute(
                            "SELECT %s, %s FROM assistant_definitions WHERE %s=?" % (idcol, avcol, idcol),
                            (did,),
                        ).fetchall()
                        for r in rows:
                            # always remove known generated dirty ids; also builtin_asset
                            if True:
                                con.execute("DELETE FROM assistant_definitions WHERE %s=?" % idcol, (did,))
                                removed.append(did)
                    else:
                        con.execute("DELETE FROM assistant_definitions WHERE %s=?" % idcol, (did,))
                        removed.append(did)
                if avcol:
                    # catch any leftover builtin_asset generated rows for our ids
                    for did in dirty_ids:
                        con.execute(
                            "DELETE FROM assistant_definitions WHERE %s=? AND %s=?" % (idcol, avcol),
                            (did, "builtin_asset"),
                        )
    except Exception as e:
        return removed, str(e)

    # overlay / reference tables (best-effort)
    for tname in ("assistant_definition_overlays", "assistant_overlays", "assistant_definition_refs"):
        try:
            cols = table_cols(con, tname)
            if not cols:
                continue
            for col in cols:
                if col.lower() in ("id", "assistant_id", "definition_id", "asstdef_id", "target_id"):
                    for did in dirty_ids:
                        con.execute("DELETE FROM %s WHERE %s=?" % (tname, col), (did,))
        except Exception:
            pass
    return removed, None

def _json_load(raw, default):
    if raw is None or raw == "":
        return default
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(raw)
    except Exception:
        return default

def _pref_get(con, user_id, key):
    try:
        row = con.execute(
            "SELECT value FROM client_preferences WHERE user_id=? AND key=?",
            (user_id, key),
        ).fetchone()
        return row[0] if row else None
    except Exception:
        return None

def _pref_put(con, user_id, key, value, now_ms):
    cols = set(table_cols(con, "client_preferences"))
    if "user_id" not in cols or "key" not in cols:
        return False
    exists = con.execute(
        "SELECT 1 FROM client_preferences WHERE user_id=? AND key=?",
        (user_id, key),
    ).fetchone() is not None
    if exists:
        sets = []
        vals = []
        if "value" in cols:
            sets.append("value=?")
            vals.append(value)
        if "updated_at" in cols:
            sets.append("updated_at=?")
            vals.append(now_ms)
        if not sets:
            return False
        vals.extend([user_id, key])
        con.execute(
            "UPDATE client_preferences SET %s WHERE user_id=? AND key=?" % ",".join(sets),
            vals,
        )
        return True
    fields = ["user_id", "key"]
    vals = [user_id, key]
    if "value" in cols:
        fields.append("value")
        vals.append(value)
    if "updated_at" in cols:
        fields.append("updated_at")
        vals.append(now_ms)
    if "created_at" in cols:
        fields.append("created_at")
        vals.append(now_ms)
    placeholders = ",".join(["?"] * len(fields))
    con.execute(
        "INSERT INTO client_preferences (%s) VALUES (%s)" % (",".join(fields), placeholders),
        vals,
    )
    return True

def _apply_css_block(existing, media_css):
    start = "/* CLAUDEBRIDGE-MEDIA-CSS:START */"
    end = "/* CLAUDEBRIDGE-MEDIA-CSS:END */"
    block = (media_css or "").strip()
    cur = existing or ""
    if start in cur and end in cur and cur.find(end) >= cur.find(start):
        pre = cur[:cur.find(start)]
        post = cur[cur.find(end) + len(end):]
        return pre + block + post
    if str(cur).strip():
        return cur.rstrip() + "\n\n" + block + "\n"
    return block + "\n"

def _resolve_theme_user_id(con, names):
    if "client_preferences" not in names:
        return None
    try:
        row = con.execute(
            "SELECT user_id FROM client_preferences WHERE user_id IS NOT NULL AND CAST(user_id AS TEXT) != '' LIMIT 1"
        ).fetchone()
        if row and row[0] is not None and str(row[0]) != "":
            return row[0]
    except Exception:
        pass
    if "system_settings" in names:
        cols = set(table_cols(con, "system_settings"))
        if "user_id" in cols:
            try:
                row = con.execute(
                    "SELECT user_id FROM system_settings WHERE user_id IS NOT NULL AND CAST(user_id AS TEXT) != '' LIMIT 1"
                ).fetchone()
                if row and row[0] is not None and str(row[0]) != "":
                    return row[0]
            except Exception:
                pass
        if "key" in cols and "value" in cols:
            try:
                row = con.execute(
                    "SELECT value FROM system_settings WHERE key IN ('user_id','current_user_id','active_user_id') LIMIT 1"
                ).fetchone()
                if row and row[0] not in (None, ""):
                    val = _json_load(row[0], row[0])
                    if isinstance(val, str) and val.strip():
                        return val.strip()
                    if val not in (None, ""):
                        return val
            except Exception:
                pass
    if "users" in names:
        cols = set(table_cols(con, "users"))
        idcol = "id" if "id" in cols else ("user_id" if "user_id" in cols else None)
        if idcol:
            try:
                row = con.execute("SELECT %s FROM users LIMIT 1" % idcol).fetchone()
                if row and row[0] is not None and str(row[0]) != "":
                    return row[0]
            except Exception:
                pass
    return None

def upsert_thumbnail_css_theme(con, now_ms, media_css):
    names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    if "client_preferences" not in names:
        return False
    user_id = _resolve_theme_user_id(con, names)
    if user_id is None:
        return False
    if not media_css:
        return False
    active_raw = _pref_get(con, user_id, "theme.activeId")
    themes_raw = _pref_get(con, user_id, "theme.userThemes")
    active_parsed = _json_load(active_raw, active_raw)
    if isinstance(active_parsed, str):
        active_id = active_parsed
    elif active_parsed is None:
        active_id = "" if active_raw is None else str(active_raw)
    else:
        active_id = str(active_parsed)
    active_id = (active_id or "").strip()
    themes = _json_load(themes_raw, [])
    builtin = active_id.lower() in ("light", "dark", "system", "")
    theme_list = []
    theme_map = False
    if isinstance(themes, dict):
        theme_map = True
        theme_list = list(themes.values())
    elif isinstance(themes, list):
        theme_list = themes
    else:
        theme_list = []

    def find_theme(tid):
        for t in theme_list:
            if isinstance(t, dict) and str(t.get("id") or "") == tid:
                return t
        return None

    applied = False
    if not builtin:
        custom = find_theme(active_id)
        if custom is not None:
            prev = custom.get("css") or ""
            nxt = _apply_css_block(prev, media_css)
            custom["css"] = nxt
            applied = True
        else:
            builtin = True

    if builtin:
        appearance = "dark" if active_id.lower() == "dark" else "light"
        theme_id = "claudebridge_media_dark" if appearance == "dark" else "claudebridge_media_light"
        theme_name = "云桥台 · 媒体排版增强 (深色)" if appearance == "dark" else "云桥台 · 媒体排版增强 (浅色)"
        existing = find_theme(theme_id)
        if existing is None:
            existing = {
                "id": theme_id,
                "name": theme_name,
                "appearance": appearance,
                "css": "",
            }
            theme_list.append(existing)
            if theme_map:
                themes[theme_id] = existing
        existing["name"] = theme_name
        existing["appearance"] = appearance
        existing["id"] = theme_id
        existing["css"] = _apply_css_block(existing.get("css") or "", media_css)
        active_id = theme_id
        applied = True

    if theme_map:
        payload_themes = themes
    else:
        payload_themes = theme_list
    themes_json = json.dumps(payload_themes, ensure_ascii=False, separators=(",", ":"))
    # store activeId as a plain JSON string
    active_json = json.dumps(active_id, ensure_ascii=False)
    _pref_put(con, user_id, "theme.userThemes", themes_json, now_ms)
    _pref_put(con, user_id, "theme.activeId", active_json, now_ms)
    return bool(applied)

def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    payload = load_payload()
    db = payload.get("dbPath") or ""
    if not db or not os.path.isfile(db):
        print(json.dumps({"ok": False, "error": "数据库不存在", "dbPath": db}, ensure_ascii=False))
        return
    host = payload.get("sshHost") or ""
    cmd = payload.get("command") or payload.get("ccRemotePath") or ""
    args_list = payload.get("args")
    if not isinstance(args_list, list) or not args_list:
        args_list = ["--host", host]
    behavior = payload.get("behaviorPolicy") or {}
    cursor_keep = payload.get("cursorBehaviorKeep") or {"supports_team": True, "team_capable_override": True}
    dirty = payload.get("dirtyAsstdefIds") or []
    now_ms = int(time.time() * 1000)
    agent_id = payload.get("agentId") or "vps_claude_cc_remote"
    agent = {
        "id": agent_id,
        "agent_id": agent_id,
        "name": payload.get("agentName") or "VPS Claude",
        "backend": "custom",
        "agent_type": "acp",
        "agent_source": "custom",
        "command": cmd,
        "args": json.dumps(args_list, ensure_ascii=False, separators=(",", ":")),
        "icon": "/api/assets/logos/ai-major/claude.svg",
        "yolo_id": "bypassPermissions",
        "behavior_policy": json.dumps(behavior, ensure_ascii=False, separators=(",", ":")),
        "enabled": 1,
        "created_at": now_ms,
        "updated_at": now_ms,
    }
    try:
        con = sqlite3.connect(db, timeout=8)
        con.execute("PRAGMA busy_timeout=8000")
        ensure_agent_table(con)
        upsert_agent(
            con,
            agent,
            preserve_existing_name=bool(payload.get("preserveExistingName", True)),
            legacy_names=payload.get("legacyAgentNames"),
        )

        # Cursor builtin: preserve team flags if row exists
        cur_id = payload.get("cursorAgentId") or "a0dfb1ec"
        try:
            row = con.execute("SELECT behavior_policy FROM agent_metadata WHERE agent_id=?", (cur_id,)).fetchone()
            if row is not None:
                merged = merge_policy(row[0], cursor_keep)
                con.execute("UPDATE agent_metadata SET behavior_policy=? WHERE agent_id=?", (merged, cur_id))
        except Exception:
            pass

        removed, scrub_err = scrub_dirty(con, dirty)

        repaired = 0
        for upd in (payload.get("messageUpdates") or []):
            if not isinstance(upd, dict):
                continue
            mid = upd.get("id")
            content = upd.get("content")
            if mid is None or content is None:
                continue
            try:
                con.execute("UPDATE messages SET content=? WHERE id=?", (content, mid))
                repaired += 1
            except Exception:
                pass

        thumbnail_css_applied = False
        if payload.get("installThumbnailCss") is not False:
            try:
                thumbnail_css_applied = bool(
                    upsert_thumbnail_css_theme(con, now_ms, payload.get("mediaCss") or "")
                )
            except Exception:
                thumbnail_css_applied = False

        con.commit()
        con.close()
        print(json.dumps({
            "ok": True,
            "agentId": agent["agent_id"],
            "removedAsstdef": removed,
            "scrubError": scrub_err,
            "repairedMessages": repaired,
            "thumbnailCssApplied": thumbnail_css_applied,
        }, ensure_ascii=False))
    except sqlite3.OperationalError as e:
        msg = str(e)
        busy = ("locked" in msg.lower()) or ("busy" in msg.lower())
        print(json.dumps({
            "ok": False,
            "needsRestart": busy,
            "error": ("AionUi 数据库正被占用（可能正在对话中），请先关闭 AionUi 后再同步" if busy else msg),
            "code": "SQLITE_BUSY" if busy else "SQLITE_ERROR",
        }, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))

if __name__ == "__main__":
    main()
`.trim();
}

function parsePythonJsonOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch { /* continue */ }
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function trySoftCloseAionUi(exePath) {
  if (!exePath || process.platform !== 'win32') return false;
  try {
    execFileSyncCmd('taskkill', ['/IM', 'AionUi.exe'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Collect messageUpdates for history image repair (lazy-require proxy to avoid cycles).
 */
function collectHistoryMessageUpdates(rows, mountsPath) {
  // Delayed require: acp-stdio-proxy.js requires acp-bridge at top level.
  const proxy = require('./acp-stdio-proxy');
  const updates = [];
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) {
    if (!row || row.id == null) continue;
    let cwd = '';
    try {
      const extra = typeof row.extra === 'string' ? JSON.parse(row.extra || '{}') : (row.extra || {});
      if (extra && typeof extra.workspace === 'string') cwd = extra.workspace;
    } catch { /* ignore bad extra */ }
    let obj;
    try {
      obj = JSON.parse(String(row.content || ''));
    } catch {
      continue;
    }
    if (!obj || typeof obj.content !== 'string') continue;
    const resolver = proxy.createPathResolver({
      mountsPath: mountsPath || mountsFilePath(),
      cwd: cwd || undefined,
    });
    const rewritten = proxy.rewriteMarkdownUrls(
      obj.content,
      (u, ctx) => resolver.resolve(u, ctx),
      { cwd: cwd || undefined },
    );
    if (rewritten === obj.content) continue;
    const next = Object.assign({}, obj, { content: rewritten });
    updates.push({ id: row.id, content: JSON.stringify(next) });
  }
  return updates;
}

/**
 * Sync sandbox config then upsert AionUi agent_metadata via Python sqlite3.
 * Optionally repairs historical text-message virtual image paths (default on).
 * Never force-kills a live AionUi session unless allowRestart === true.
 */
function syncToAionUi({
  sshHost,
  prefs,
  dbPath,
  allowRestart,
  ccRemotePath,
  useProxy,
  proxyScriptPath,
  nodePath,
  repairHistoryImages,
  installThumbnailCss,
  forceAgentName,
} = {}) {
  const sandbox = syncSandboxConfig({ sshHost, prefs });
  if (!sandbox.ok) {
    return {
      ok: false,
      error: sandbox.error || '沙箱配置同步失败',
      sandbox,
      needsRestart: false,
    };
  }

  const db = dbPath || defaultAionUiDb();
  if (!existsSync(db)) {
    return {
      ok: true,
      skippedDb: true,
      message: '未检测到 AionUi 数据库，已仅同步沙箱 host/mounts',
      sandbox,
      dbPath: db,
      repairedMessages: 0,
      thumbnailCssApplied: false,
    };
  }

  const stamp = nowMs();
  const bak = `${db}.bak-claudebridge-${stamp}`;
  try {
    copyFileSync(db, bak);
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err);
    const locked = /busy|locked|EPERM|EBUSY|EACCES/i.test(msg);
    if (locked && !allowRestart) {
      return {
        ok: false,
        needsRestart: true,
        error: 'AionUi 数据库正被占用（可能正在对话中），请先关闭 AionUi 后再同步',
        sandbox,
        dbPath: db,
      };
    }
    if (locked && allowRestart) {
      trySoftCloseAionUi(defaultAionUiExe());
      try {
        // brief wait via busy loop avoided; retry once
        copyFileSync(db, bak);
      } catch (err2) {
        return {
          ok: false,
          needsRestart: true,
          error: '即使尝试关闭后仍无法备份 AionUi 数据库，请手动退出 AionUi 后重试',
          sandbox,
          dbPath: db,
          detail: err2 && err2.message ? String(err2.message) : String(err2),
        };
      }
    } else {
      return {
        ok: false,
        error: `备份 AionUi 数据库失败：${msg}`,
        sandbox,
        dbPath: db,
      };
    }
  }

  const py = findPythonBin();
  if (!py) {
    return {
      ok: false,
      error: '未找到可用的 Python（需标准库 sqlite3）',
      sandbox,
      dbPath: db,
      backupPath: bak,
    };
  }

  const runPythonUtf8 = (script, inputObj) => {
    const args = py === 'py'
      ? ['-3', '-X', 'utf8', '-c', script]
      : ['-X', 'utf8', '-c', script];
    return execFileSyncCmd(py, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      input: JSON.stringify(inputObj),
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
  };

  const busyFail = (extra = {}) => ({
    ok: false,
    needsRestart: true,
    error: 'AionUi 数据库正被占用（可能正在对话中），请先关闭 AionUi 后再同步',
    sandbox,
    dbPath: db,
    backupPath: bak,
    ...extra,
  });

  const runWithBusyRetry = (script, inputObj) => {
    try {
      return { ok: true, stdout: runPythonUtf8(script, inputObj) };
    } catch (err) {
      const errStdout = err && err.stdout ? String(err.stdout) : '';
      const errStderrAndMsg = `${err && err.stderr ? err.stderr : ''}\n${err && err.message ? err.message : err}`;
      const parsedErr = parsePythonJsonOutput(errStdout) || parsePythonJsonOutput(errStderrAndMsg);
      if (parsedErr && parsedErr.needsRestart) {
        if (allowRestart) {
          trySoftCloseAionUi(defaultAionUiExe());
          try {
            return { ok: true, stdout: runPythonUtf8(script, inputObj) };
          } catch (err2) {
            return {
              ok: false,
              result: {
                ok: false,
                needsRestart: true,
                error: 'AionUi 数据库仍被锁定，请完全退出 AionUi 后再同步',
                sandbox,
                dbPath: db,
                backupPath: bak,
                detail: err2 && err2.message ? String(err2.message) : String(err2),
              },
            };
          }
        }
        return {
          ok: false,
          result: busyFail({
            error: parsedErr.error || 'AionUi 数据库正被占用（可能正在对话中），请先关闭 AionUi 后再同步',
          }),
        };
      }
      if (/SQLITE_BUSY|database(?: table)? is locked|\bEBUSY\b/i.test(errStderrAndMsg)) {
        return { ok: false, result: busyFail() };
      }
      return {
        ok: false,
        result: {
          ok: false,
          error: parsedErr && parsedErr.error ? parsedErr.error : (err && err.message ? String(err.message) : String(err)),
          sandbox,
          dbPath: db,
          backupPath: bak,
        },
      };
    }
  };

  let messageUpdates = [];
  if (repairHistoryImages !== false) {
    const readRun = runWithBusyRetry(buildAionUiHistoryReadScript(), {
      dbPath: db,
      agentId: AGENT_ID,
    });
    if (!readRun.ok) return readRun.result;
    const readParsed = parsePythonJsonOutput(readRun.stdout);
    if (readParsed && readParsed.ok === false && readParsed.needsRestart) {
      if (allowRestart) {
        trySoftCloseAionUi(defaultAionUiExe());
        const retry = runWithBusyRetry(buildAionUiHistoryReadScript(), {
          dbPath: db,
          agentId: AGENT_ID,
        });
        if (!retry.ok) return retry.result;
        const retryParsed = parsePythonJsonOutput(retry.stdout);
        if (retryParsed && retryParsed.ok && Array.isArray(retryParsed.rows)) {
          messageUpdates = collectHistoryMessageUpdates(retryParsed.rows, mountsFilePath());
        } else if (retryParsed && retryParsed.ok === false) {
          return {
            ok: false,
            needsRestart: Boolean(retryParsed.needsRestart),
            error: retryParsed.error || '读取历史消息失败',
            sandbox,
            dbPath: db,
            backupPath: bak,
            code: retryParsed.code || '',
          };
        }
      } else {
        return busyFail({ error: readParsed.error || 'AionUi 数据库正被占用（可能正在对话中），请先关闭 AionUi 后再同步' });
      }
    } else if (readParsed && readParsed.ok && Array.isArray(readParsed.rows)) {
      messageUpdates = collectHistoryMessageUpdates(readParsed.rows, mountsFilePath());
    } else if (readParsed && readParsed.ok === false) {
      return {
        ok: false,
        needsRestart: Boolean(readParsed.needsRestart),
        error: readParsed.error || '读取历史消息失败',
        sandbox,
        dbPath: db,
        backupPath: bak,
        code: readParsed.code || '',
      };
    }
  }

  const launch = buildAcpLaunchSpec({
    sshHost: sandbox.sshHost,
    ccRemotePath: ccRemotePath || resolveCcRemotePath() || bunCcRemotePath(),
    proxyScriptPath,
    nodePath,
    useProxy,
  });
  const payload = {
    dbPath: db,
    sshHost: sandbox.sshHost,
    ccRemotePath: launch.ccRemotePath,
    command: launch.command,
    args: launch.args,
    proxied: launch.proxied === true,
    agentId: AGENT_ID,
    agentName: AGENT_NAME,
    preserveExistingName: forceAgentName !== true,
    legacyAgentNames: LEGACY_AGENT_NAMES,
    cursorAgentId: CURSOR_AGENT_ID,
    behaviorPolicy: DEFAULT_BEHAVIOR,
    cursorBehaviorKeep: CURSOR_BEHAVIOR_KEEP,
    dirtyAsstdefIds: DIRTY_ASSTDEF_IDS,
    messageUpdates,
    installThumbnailCss: installThumbnailCss !== false,
    mediaCss: CLAUDEBRIDGE_MEDIA_CSS,
  };

  const syncRun = runWithBusyRetry(buildAionUiSyncScript(), payload);
  if (!syncRun.ok) return syncRun.result;
  const stdout = syncRun.stdout;

  const parsed = parsePythonJsonOutput(stdout);
  if (!parsed) {
    return {
      ok: false,
      error: 'AionUi 同步脚本无有效输出',
      sandbox,
      dbPath: db,
      backupPath: bak,
      stdout: String(stdout || '').slice(0, 500),
    };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      needsRestart: Boolean(parsed.needsRestart),
      error: parsed.error || 'AionUi 同步失败',
      sandbox,
      dbPath: db,
      backupPath: bak,
      code: parsed.code || '',
    };
  }
  return {
    ok: true,
    sandbox,
    dbPath: db,
    backupPath: bak,
    agentId: parsed.agentId || AGENT_ID,
    removedAsstdef: Array.isArray(parsed.removedAsstdef) ? parsed.removedAsstdef : [],
    repairedMessages: Number(parsed.repairedMessages) || 0,
    thumbnailCssApplied: parsed.thumbnailCssApplied === true,
    launch,
  };
}

/**
 * Export copy-pasteable ACP client config (no secrets).
 */
function exportClientConfig(clientType, {
  sshHost,
  ccRemotePath,
  useProxy,
  proxyScriptPath,
  nodePath,
} = {}) {
  const client = String(clientType || 'generic').trim().toLowerCase();
  const preferredHost = resolvePreferredSshHost(sshHost);
  const launch = buildAcpLaunchSpec({
    sshHost: preferredHost,
    ccRemotePath,
    proxyScriptPath,
    nodePath,
    useProxy,
  });
  const command = launch.command;
  const args = launch.args;
  const baseJson = {
    type: 'acp',
    command,
    args,
    env: {},
  };

  if (client === 'aionui') {
    return {
      client: 'aionui',
      command,
      args,
      proxied: launch.proxied === true,
      json: {
        agent_id: AGENT_ID,
        name: AGENT_NAME,
        backend: 'custom',
        agent_type: 'acp',
        agent_source: 'custom',
        command,
        args,
        icon: '/api/assets/logos/ai-major/claude.svg',
        yolo_id: 'bypassPermissions',
        behavior_policy: DEFAULT_BEHAVIOR,
      },
      notesZh: '在 AionUi 中添加自定义 ACP 智能体：默认经云桥台 stdio 代理启动（自动改写虚拟路径图片）；可用 useProxy:false 直连 cc-remote。请勿手造 builtin_asset 头像脏记录。',
      notesEn: 'Add a custom ACP agent in AionUi. Default launch wraps cc-remote via ClaudeBridge stdio proxy (rewrites virtual image paths). Pass useProxy:false for direct cc-remote. Do not insert builtin_asset avatar stubs.',
    };
  }
  if (client === 'zed') {
    return {
      client: 'zed',
      command,
      args,
      proxied: launch.proxied === true,
      json: {
        context_servers: {
          'vps-claude': {
            command,
            args,
          },
        },
      },
      notesZh: '将 JSON 合并进 Zed 设置中的 context_servers / ACP 段；代理模式含 node + acp-stdio-proxy，不含任何密钥。',
      notesEn: 'Merge into Zed settings context_servers/ACP block. Proxied mode uses node + acp-stdio-proxy; no secrets.',
    };
  }
  return {
    client: 'generic',
    command,
    args,
    proxied: launch.proxied === true,
    json: baseJson,
    notesZh: '通用 ACP 启动模板：直接运行 command + args，或把 json 交给任意支持 ACP 的客户端。绝不包含 token。',
    notesEn: 'Generic ACP launch template: run command+args or feed json to any ACP client. No tokens included.',
  };
}

/**
 * Launch AionUi.exe silently when present.
 */
function openAionUi() {
  const exe = defaultAionUiExe();
  if (!existsSync(exe)) {
    return { ok: false, error: '未找到 AionUi.exe', exePath: exe };
  }
  try {
    let child = null;
    if (process.platform === 'win32' && !deps.spawn) {
      // 通过 explorer.exe 脱离短命终端 Job Object 常驻拉起可见窗口；失败时回退直启
      try {
        child = spawn('explorer.exe', [exe], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch {
        child = spawnCmd(exe, [], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
      }
    } else {
      child = spawnCmd(exe, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    }
    if (child && typeof child.unref === 'function') child.unref();
    return { ok: true, exePath: exe, pid: child && child.pid ? child.pid : null };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? String(err.message) : String(err),
      exePath: exe,
    };
  }
}

module.exports = {
  AGENT_ID,
  AGENT_NAME,
  LEGACY_AGENT_NAMES,
  CURSOR_AGENT_ID,
  DIRTY_ASSTDEF_IDS,
  DEFAULT_BEHAVIOR,
  CLAUDEBRIDGE_MEDIA_CSS,
  MEDIA_CSS_START,
  MEDIA_CSS_END,
  _testSetDeps,
  isSensitiveMountPath,
  aliasFromPath,
  normalizeMountEntry,
  discoverAionUiWorkspaces,
  buildMountsFromPrefs,
  detectEnvironment,
  syncSandboxConfig,
  buildAionUiSyncScript,
  buildAionUiHistoryReadScript,
  syncToAionUi,
  exportClientConfig,
  openAionUi,
  buildAcpLaunchSpec,
  resolveNodePath,
  defaultProxyScriptPath,
  resolvePreferredSshHost,
  // helpers useful for tests / callers
  resolveCcRemotePath,
  hostFilePath,
  mountsFilePath,
  ccRemoteConfigDir,
  defaultAionUiExe,
  defaultAionUiDb,
};
