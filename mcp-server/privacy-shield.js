'use strict';
/**
 * Privacy shield for takt-local MCP: virtual paths, output sanitization,
 * safe tool whitelist, chats helpers, ripgrep search, sanitized spawn env.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SAFE_LOCAL_CODE_TOOLS = [
  'local_workspace_info',
  'local_list_dir',
  'local_search_files',
  'local_read_file',
  'local_edit_file',
  'local_write_file',
];
const SAFE_LOCAL_CHAT_TOOLS = [
  'local_chats_list',
  'local_chats_read',
  'local_chats_search',
];
const SAFE_META_TOOLS = [
  'local_tools_list',
  'local_custom_tool_run',
  'local_view_image',
  'local_extract_video_frames',
  'local_dev_run',
  'local_job_start',
  'local_job_status',
  'local_job_stop',
  'team_set_member_model',
  'team_report_task_outcome',
];
const SAFE_ENGINE_PREFIXES = ['godot_', 'blender_', 'custom_tool_'];

const BLOCKED_TOOL_NAMES = new Set([
  'mac_host_exec',
  'mac_screen_capture',
  'capture_screen',
  'local_browser_open',
  'local_browser_fetch',
  'local_browser_dom',
  'browser_open',
  'browser_fetch',
  'browser_dom',
  'usb_list',
  'usb_serial_list',
  'usb_serial_read',
  'usb_serial_write',
  'serial_list',
  'serial_read',
  'serial_write',
  'esp_flash',
  'esp_monitor',
  'esp_erase',
  'xcode_build',
  'xcode_devices',
  'xcode_run',
  'freecad_run',
  'freecad_export',
  'eda_health',
  'eda_list_windows',
  'eda_patch',
  'syncthing_status',
  'syncthing_folders',
]);

let _rootsCache = { at: 0, value: null };
const ROOTS_TTL_MS = 2000;

function normalizePathKey(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

const SECRET_DIR_SEGMENTS = new Set(['.ssh', 'aion-remote', '.gnupg', '.aws']);
const SECRET_FILE_EXTS = new Set(['.p12', '.pfx', '.key', '.pem', '.jks', '.keystore']);
const SECRET_EXACT_NAMES = new Set(['.credentials.json', 'auth.enc']);
const SECRET_SSH_KEY_RE = /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.ppk)?$/i;

/**
 * 隐私与私钥拦截规则：
 * 禁止经任何项目/目录工具访问密钥目录、证书/私钥及凭据文件。
 */
function isBlockedSecretPath(filePath) {
  const s = String(filePath || '').trim();
  if (!s) return false;
  const segs = s.split(/[\\/]+/).filter(Boolean);
  if (!segs.length) return false;
  for (const seg of segs) {
    if (SECRET_DIR_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  const base = segs[segs.length - 1];
  const baseLower = base.toLowerCase();
  if (SECRET_EXACT_NAMES.has(baseLower)) return true;
  if (SECRET_SSH_KEY_RE.test(base)) return true;
  const dot = baseLower.lastIndexOf('.');
  if (dot >= 0 && SECRET_FILE_EXTS.has(baseLower.slice(dot))) return true;
  return false;
}

function isPathWithinRoot(candidate, root) {
  const cand = normalizePathKey(path.resolve(candidate));
  const rt = normalizePathKey(path.resolve(root));
  if (cand === rt) return true;
  const sep = path.sep;
  const prefix = rt.endsWith(sep) ? rt : rt + sep;
  return cand.startsWith(prefix);
}

function aliasFromPath(absPath) {
  const base = path.basename(String(absPath || '').replace(/[\\/]+$/, '')) || 'dir';
  return String(base).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'dir';
}

function unicodeAliasFromPath(absPath) {
  const base = path.basename(String(absPath || '').replace(/[\\/]+$/, '')) || 'dir';
  if (base === '模型') return 'models';
  const noSpecial = String(base).replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '');
  const cleaned = noSpecial
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || 'dir';
}

function getChatsRoot(uiPrefs) {
  try {
    if (uiPrefs && typeof uiPrefs.load === 'function') {
      const p = uiPrefs.load();
      if (p && p.chatsDir) return path.resolve(String(p.chatsDir));
    }
  } catch { /* ignore */ }
  try {
    const mount = require('../server/claude-chats-mount');
    if (mount && typeof mount.getChatsRoot === 'function') return path.resolve(mount.getChatsRoot());
  } catch { /* ignore */ }
  return null;
}

function buildAuthorizedRoots(uiPrefs, getActiveWorkDir, opts = {}) {
  const now = Date.now();
  if (!opts.force && _rootsCache.value && (now - _rootsCache.at) < ROOTS_TTL_MS) {
    return _rootsCache.value;
  }
  const rawList = [];
  const seen = new Set();
  const pushRoot = (dir, role, aliasHint, meta) => {
    const s = String(dir || '').trim();
    if (!s) return;
    let resolved;
    try { resolved = path.resolve(s); } catch { return; }
    const key = normalizePathKey(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    let realPath = resolved;
    try {
      if (fs.existsSync(resolved)) realPath = fs.realpathSync(resolved);
    } catch { realPath = resolved; }
    const roleName = role || 'extra';
    let alias = aliasHint || aliasFromPath(resolved);
    if (roleName === 'workspace') alias = 'workspace';
    if (roleName === 'chats') alias = 'chats';
    // dedupe alias (two Chinese extras can both collapse to "dir")
    let unique = alias;
    let n = 2;
    while (rawList.some((r) => r.alias === unique)) {
      unique = `${alias}_${n++}`;
    }
    const entry = {
      rawPath: resolved,
      realPath,
      role: roleName,
      alias: unique,
      virtual: roleName === 'workspace' ? '/workspace' : (roleName === 'chats' ? '/chats' : `/extra/${unique}`),
    };
    if (meta && meta.label) entry.label = String(meta.label);
    if (meta && meta.source) entry.source = String(meta.source);
    if (meta && meta.isProjectRoot) entry.isProjectRoot = true;
    if (meta && meta.shared) entry.shared = true;
    if (roleName === 'extra') {
      const uniBase = unicodeAliasFromPath(resolved);
      if (uniBase && uniBase !== unique) {
        let uniqueUni = uniBase;
        let nu = 2;
        while (rawList.some((r) => (r.unicodeAlias || r.alias) === uniqueUni)) {
          uniqueUni = `${uniBase}_${nu++}`;
        }
        entry.unicodeAlias = uniqueUni;
      }
    }
    rawList.push(entry);
  };

  try {
    if (uiPrefs && typeof uiPrefs.load === 'function') {
      const prefs = uiPrefs.load();
      const projects = typeof uiPrefs.normalizeProjects === 'function'
        ? uiPrefs.normalizeProjects(prefs.projects, prefs.workDir, prefs.extraDirs)
        : (Array.isArray(prefs.projects) ? prefs.projects : []);
      const active = projects.find((x) => x.id === prefs.activeProjectId) || projects[0] || null;
      if (active) {
        pushRoot(active.mainDir, 'workspace', 'workspace');
        for (const sd of (active.subDirs || [])) pushRoot(sd, 'extra', null, { source: 'shared-resource', shared: true });
      }
      for (const proj of projects) {
        if (!proj) continue;
        if (!(active && proj.id === active.id)) pushRoot(proj.mainDir, 'extra', aliasFromPath(proj.mainDir), { label: proj.name, source: 'claudebridge-project' });
        for (const sd of (proj.subDirs || [])) pushRoot(sd, 'extra', null, { source: 'shared-resource', shared: true });
      }
      if (!active) pushRoot(prefs.workDir, 'workspace', 'workspace');
      for (const ed of (prefs.extraDirs || [])) pushRoot(ed, 'extra', null, { source: 'shared-resource', shared: true });
      let acpBridgeForRoots = null;
      try { acpBridgeForRoots = require('../server/acp-bridge'); } catch { acpBridgeForRoots = null; }
      const projRoots = (typeof uiPrefs.normalizeProjectRoots === 'function')
        ? uiPrefs.normalizeProjectRoots(prefs.projectRoots || [])
        : (Array.isArray(prefs.projectRoots) ? prefs.projectRoots : []);
      for (const pr of projRoots) {
        const cleaned = String(pr || '').trim();
        if (!cleaned) continue;
        if (/^[A-Za-z]:[\\/]?$/.test(cleaned) || cleaned === '/' || /^\\\\[^\\]+\\[^\\]+[\\/]?$/.test(cleaned)) {
          continue;
        }
        if (acpBridgeForRoots && typeof acpBridgeForRoots.isSensitiveMountPath === 'function') {
          if (acpBridgeForRoots.isSensitiveMountPath(cleaned).blocked) continue;
        }
        pushRoot(cleaned, 'extra', aliasFromPath(cleaned), { source: 'project-root', isProjectRoot: true });
      }
      pushRoot(prefs.chatsDir || getChatsRoot(uiPrefs), 'chats', 'chats');
    }
  } catch { /* ignore */ }

  if (!rawList.some((r) => r.role === 'workspace')) {
    pushRoot(typeof getActiveWorkDir === 'function' ? getActiveWorkDir() : null, 'workspace', 'workspace');
  }
  if (!rawList.some((r) => r.role === 'chats')) {
    pushRoot(getChatsRoot(uiPrefs), 'chats', 'chats');
  }

  // Auto-discover non-temp AionUi team & project workspaces (unless skipped or env disabled)
  if (!opts.skipAionUiWorkspaces && process.env.CLAUDEBRIDGE_SKIP_AIONUI_DISCOVERY !== '1') {
    try {
      const acpBridge = require('../server/acp-bridge');
      if (acpBridge && typeof acpBridge.discoverAionUiWorkspaces === 'function') {
        const discovered = acpBridge.discoverAionUiWorkspaces({ dbPath: opts.aionuiDbPath });
        for (const ws of discovered) {
          if (!ws || !ws.path) continue;
          let wsReal = ws.path;
          try { wsReal = fs.realpathSync(path.resolve(ws.path)); } catch { wsReal = path.resolve(ws.path); }
          const alreadyCovered = rawList.some((r) => (
            r.role !== 'chats'
            && (isPathWithinRoot(ws.path, r.rawPath) || isPathWithinRoot(wsReal, r.realPath))
          ));
          if (!alreadyCovered) {
            pushRoot(ws.path, 'extra', aliasFromPath(ws.path), {
              label: ws.name,
              source: ws.source || 'aionui',
            });
          }
        }
      }
    } catch { /* ignore */ }
  }

  _rootsCache = { at: now, value: rawList };
  return rawList;
}

function invalidateRootsCache() {
  _rootsCache = { at: 0, value: null };
}

function toVirtualPath(absPath, roots) {
  const abs = path.resolve(String(absPath || ''));
  const list = roots || [];
  let best = null;
  for (const r of list) {
    if (isPathWithinRoot(abs, r.rawPath) || isPathWithinRoot(abs, r.realPath)) {
      const root = isPathWithinRoot(abs, r.rawPath) ? r.rawPath : r.realPath;
      const rel = path.relative(root, abs).split(path.sep).join('/');
      const virt = rel && rel !== '.' ? `${r.virtual}/${rel}` : r.virtual;
      const rootLen = path.resolve(root).length;
      const roleRank = r.role === 'workspace' ? 2 : (r.role === 'extra' ? 1 : 0);
      if (!best || rootLen > best.rootLen || (rootLen === best.rootLen && roleRank > best.roleRank)) {
        best = { path: virt.replace(/\\/g, '/'), rootLen, roleRank };
      }
    }
  }
  return best ? best.path : '/workspace';
}

function parseVirtualInput(raw, roots, activeRoot) {
  const s = String(raw || '').trim().replace(/\\/g, '/');
  if (!s) return { candidate: activeRoot, via: 'default' };
  if (s === '/workspace' || s.startsWith('/workspace/')) {
    const ws = roots.find((r) => r.role === 'workspace') || roots[0];
    const rel = s === '/workspace' ? '' : s.slice('/workspace/'.length);
    return { candidate: path.resolve(ws.rawPath, rel || '.'), via: 'workspace' };
  }
  if (s === '/chats' || s.startsWith('/chats/')) {
    const ch = roots.find((r) => r.role === 'chats');
    if (!ch) throw new Error('聊天目录未配置');
    const rel = s === '/chats' ? '' : s.slice('/chats/'.length);
    return { candidate: path.resolve(ch.rawPath, rel || '.'), via: 'chats' };
  }
  const extraM = s.match(/^\/extra\/([^/]+)(?:\/(.*))?$/);
  if (extraM) {
    const rawAlias = extraM[1];
    let decodedAlias = rawAlias;
    try { decodedAlias = decodeURIComponent(rawAlias); } catch { decodedAlias = rawAlias; }
    const rel = extraM[2] || '';
    const ex = roots.find((r) => (
      r.role === 'extra'
      && (
        r.alias === rawAlias
        || r.alias === decodedAlias
        || (r.unicodeAlias && (r.unicodeAlias === rawAlias || r.unicodeAlias === decodedAlias))
      )
    ));
    if (!ex) throw new Error(`未知关联目录别名：${rawAlias}`);
    return { candidate: path.resolve(ex.rawPath, rel || '.'), via: 'extra' };
  }
  return null;
}

let _nicAddrCache = { at: 0, ipv4: [], ipv6: [] };
const NIC_ADDR_TTL_MS = 10000;

function getCachedLocalAddresses() {
  const now = Date.now();
  if (_nicAddrCache.at && (now - _nicAddrCache.at) < NIC_ADDR_TTL_MS) {
    return _nicAddrCache;
  }
  const ipv4 = [];
  const ipv6 = [];
  try {
    const ifaces = os.networkInterfaces() || {};
    for (const name of Object.keys(ifaces)) {
      for (const info of (ifaces[name] || [])) {
        if (!info || info.internal) continue;
        const addr = String(info.address || '').trim();
        if (!addr) continue;
        if (info.family === 'IPv4' || info.family === 4) {
          if (addr !== '127.0.0.1') ipv4.push(addr);
        } else if (info.family === 'IPv6' || info.family === 6) {
          const bare = addr.split('%')[0];
          if (bare && bare !== '::1') ipv6.push(bare);
        }
      }
    }
  } catch { /* ignore */ }
  _nicAddrCache = { at: now, ipv4: [...new Set(ipv4)], ipv6: [...new Set(ipv6)] };
  return _nicAddrCache;
}

const GENERIC_IDENTITY_WORDS = new Set(['node', 'root', 'dev', 'user', 'home', 'tmp', 'work', 'admin']);

function collectIdentityTerms(rawValues) {
  const seen = new Set();
  const out = [];
  for (const raw of rawValues) {
    const s = String(raw || '').trim();
    if (!s || s.length <= 1) continue;
    const key = s.toLowerCase();
    if (GENERIC_IDENTITY_WORDS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  out.sort((a, b) => b.length - a.length);
  return out;
}

function replaceIdentityTerm(text, term, replacement) {
  const esc = escapeRegExp(term);
  if (/^[\x00-\x7F]+$/.test(term)) {
    return text.replace(new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, 'gi'), replacement);
  }
  return text.replace(new RegExp(esc, 'gi'), replacement);
}

function buildSanitizeReplacers(roots) {
  const pairs = [];
  const pushPair = (real, virt) => {
    if (!real || !virt) return;
    const abs = path.resolve(real);
    pairs.push({ real: abs, virt });
    if (process.platform === 'win32') {
      pairs.push({ real: abs.replace(/\//g, '\\'), virt });
      pairs.push({ real: abs.replace(/\\/g, '/'), virt });
    }
  };
  for (const r of roots || []) {
    pushPair(r.rawPath, r.virtual);
    if (r.realPath !== r.rawPath) pushPair(r.realPath, r.virtual);
  }
  // longest first
  pairs.sort((a, b) => b.real.length - a.real.length);

  let osHostname = '';
  let osUsername = '';
  let homedir = '';
  try { osHostname = os.hostname() || ''; } catch { /* */ }
  try { osUsername = (os.userInfo() && os.userInfo().username) || ''; } catch { /* */ }
  try { homedir = os.homedir() || ''; } catch { /* */ }
  const hostnames = collectIdentityTerms([osHostname, process.env.COMPUTERNAME]);
  const usernames = collectIdentityTerms([osUsername, process.env.USERNAME, process.env.USER]);
  const userdomains = collectIdentityTerms([process.env.USERDOMAIN, process.env.USERDNSDOMAIN]);
  const nics = getCachedLocalAddresses();

  return {
    pairs,
    hostname: hostnames[0] || '',
    username: usernames[0] || '',
    homedir,
    userdomain: userdomains[0] || '',
    hostnames,
    usernames,
    userdomains,
    nicIpv4: nics.ipv4,
    nicIpv6: nics.ipv6,
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tryCompileRegExp(pattern, flags) {
  try {
    return new RegExp(String(pattern), flags || '');
  } catch {
    return null;
  }
}

/**
 * Soften model-supplied regex that fails to compile (unescaped ) ] etc).
 * 1) If pattern has `|`, compile each branch; escape only invalid branches; rejoin.
 * 2) If still invalid / no `|`, fall back to literal (-F / escapeRegExp).
 *
 * @param {string} query
 * @param {{ caseSensitive?: boolean }} [opts]
 * @returns {{
 *   query: string,
 *   isRegex: boolean,
 *   note: string|null,
 *   regex: RegExp|null,
 *   repaired: boolean,
 *   literalFallback: boolean,
 * }}
 */
function normalizeSearchRegexQuery(query, opts = {}) {
  const flags = opts && opts.caseSensitive === true ? '' : 'i';
  const raw = String(query == null ? '' : query);
  if (!raw) {
    return {
      query: '',
      isRegex: false,
      note: null,
      regex: null,
      repaired: false,
      literalFallback: false,
    };
  }

  let re = tryCompileRegExp(raw, flags);
  if (re) {
    return {
      query: raw,
      isRegex: true,
      note: null,
      regex: re,
      repaired: false,
      literalFallback: false,
    };
  }

  const note = 'fallback: auto-escaped invalid regex';

  if (raw.includes('|')) {
    const parts = raw.split('|');
    const fixed = parts.map((part) => (
      tryCompileRegExp(part, flags) ? part : escapeRegExp(part)
    ));
    const repaired = fixed.join('|');
    re = tryCompileRegExp(repaired, flags);
    if (re) {
      return {
        query: repaired,
        isRegex: true,
        note,
        regex: re,
        repaired: true,
        literalFallback: false,
      };
    }
  }

  // Full literal fallback: caller should pass -F with original text for rg;
  // regex field is escapeRegExp for JS line matching.
  return {
    query: raw,
    isRegex: false,
    note,
    regex: tryCompileRegExp(escapeRegExp(raw), flags),
    repaired: false,
    literalFallback: true,
  };
}

const REDACTED_LOCAL_PATH = '[redacted-path]';

/** 1–2 backslashes, or a forward slash, repeated. Covers `\`, `\\`, and `/`. */
const DRIVE_SEP_PLUS = '(?:(?:\\\\{1,2}|/)+)';

function windowsDriveRootRe(absPath) {
  const resolved = path.resolve(String(absPath || ''));
  const m = /^([A-Za-z]):(.*)$/.exec(resolved);
  if (!m) return null;
  const segs = m[2].split(/[\\/]+/).filter(Boolean);
  if (!segs.length) return null;
  const body = segs.map((seg) => escapeRegExp(seg)).join(DRIVE_SEP_PLUS);
  const boundary = `(?=${DRIVE_SEP_PLUS}|[^A-Za-z0-9._~-]|$)`;
  const suffix = `((?:${DRIVE_SEP_PLUS}[^\\s"'\`<>|），。；：！？】」》]{0,4096}){0,64})`;
  const source = `(?<![A-Za-z])${escapeRegExp(m[1])}:(?!\\/\\/)${DRIVE_SEP_PLUS}${body}${boundary}${suffix}`;
  try {
    return { re: new RegExp(source, 'gi'), length: resolved.length };
  } catch {
    return null;
  }
}

function normalizeMappedSuffix(suf) {
  let s = String(suf || '');
  if (!s) return '';
  s = s.replace(/\\{1,2}/g, '/').replace(/\/{2,}/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  return s.replace(/\/+$/, '') || '';
}

function mapDriveRoots(text, pairs) {
  const items = [];
  const seen = new Set();
  for (const p of pairs || []) {
    if (!p || !p.real || !p.virt) continue;
    if (!/^[A-Za-z]:[\\/]/.test(p.real)) continue;
    let resolved = p.real;
    try { resolved = path.resolve(p.real); } catch { continue; }
    const key = normalizePathKey(resolved).replace(/[\\/]+/g, '/') + '\0' + p.virt;
    if (seen.has(key)) continue;
    seen.add(key);
    const matcher = windowsDriveRootRe(resolved);
    if (!matcher) continue;
    matcher.virt = p.virt;
    items.push(matcher);
  }
  items.sort((a, b) => b.length - a.length);
  let out = String(text || '');
  for (const item of items) {
    out = out.replace(item.re, (_full, suf) => item.virt + normalizeMappedSuffix(suf));
  }
  return out;
}

/** Unauthorized drive paths. Does not treat http:// or https:// as a drive. */
function redactLeftoverDrivePaths(text) {
  return String(text || '').replace(
    /(?<![A-Za-z])[A-Za-z]:(?!\/\/)(?:(?:\\{1,2}|\/)+)[^\s"'`<>|），。；：！？】」》]{0,4096}/g,
    REDACTED_LOCAL_PATH
  );
}

function convertOffsetIsoToUtc(text) {
  return String(text || '').replace(
    /(\d{4}-\d{2}-\d{2})([Tt ])(\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?)\s?([+-])(\d{2}):?(\d{2})\b/g,
    (full, date, _sep, time, sign, hh, mm) => {
      if (Number(hh) > 14 || Number(mm) >= 60) {
        return full;
      }
      if (hh === '00' && mm === '00') {
        return `${date}T${time}Z`;
      }
      const parsed = new Date(`${date}T${time}${sign}${hh}:${mm}`);
      if (Number.isNaN(parsed.getTime())) {
        return `${date}T${time}Z`;
      }
      return parsed.toISOString();
    }
  );
}

/** A 220-char cut can leave a bare `E:` when the separator was the next character. */
function scrubTruncatedDrive(text) {
  return String(text || '').replace(/(?<![A-Za-z])[A-Za-z]:$/g, REDACTED_LOCAL_PATH);
}

/**
 * Map authorized Windows roots (any drive-letter case, `/` or `\`, doubled escapes)
 * then redact every other drive path. Safe to run more than once.
 */
function redactLocalDrivePaths(text, roots) {
  if (text == null) return text;
  const src = typeof text === 'string' ? text : String(text);
  if (!src) return src;
  const { pairs, homedir } = buildSanitizeReplacers(roots || []);
  let out = mapDriveRoots(src, pairs);
  if (homedir && /^[A-Za-z]:[\\/]/.test(homedir)) {
    out = mapDriveRoots(out, [{ real: homedir, virt: '/home/user' }]);
  }
  return redactLeftoverDrivePaths(out);
}

function clipSearchSnippet(text, roots, limit) {
  const n = Math.max(1, Number(limit) || 220);
  const full = redactLocalDrivePaths(String(text == null ? '' : text).trim(), roots);
  const head = full.length <= n ? full : full.slice(0, n);
  return scrubTruncatedDrive(redactLeftoverDrivePaths(head));
}

/**
 * @param {string} text
 * @param {Array} roots
 * @param {{ mode?: 'code'|'strict' }} [opts]
 * mode=code: map authorized roots + homedir/C:\\Users\\<user>/hostname/real NIC IPs,
 *   and always redact leftover drive-letter paths (slash, backslash, escaped).
 * mode=strict (default): additionally scrub RFC1918, strict IPv6, USERDOMAIN, username, win32/Windows NT, local TZ
 */
function sanitizeForRemoteClaude(text, roots, opts = {}) {
  if (text == null) return text;
  if (typeof text !== 'string') {
    try { text = JSON.stringify(text); } catch { text = String(text); }
  }
  const mode = (opts && opts.mode === 'code') ? 'code' : 'strict';
  let out = text;
  const { pairs, homedir, hostnames, usernames, userdomains, nicIpv4, nicIpv6 } = buildSanitizeReplacers(roots);

  out = mapDriveRoots(out, pairs);
  if (homedir && /^[A-Za-z]:[\\/]/.test(homedir)) {
    out = mapDriveRoots(out, [{ real: homedir, virt: '/home/user' }]);
  }
  for (const p of pairs) {
    if (!p.real || p.real.length < 3) continue;
    if (/^[A-Za-z]:[\\/]/.test(p.real)) continue;
    out = out.replace(new RegExp(escapeRegExp(p.real), 'gi'), p.virt);
  }

  if (homedir && homedir.length > 2) {
    out = out.replace(new RegExp(escapeRegExp(homedir), 'gi'), '/home/user');
  }
  // C:\Users\<user> (and 8.3 short alias + AppData forms) — always scrub before fallback drive redaction
  out = out.replace(/\b[A-Za-z]:(?:\\{1,2}|\/)+Users(?:\\{1,2}|\/)+[^\\/\s"'`<>|），。；：！？】」》]+(?:(?:\\{1,2}|\/)+AppData(?:(?:\\{1,2}|\/)+(?:Local|Roaming|LocalLow))?)?/gi, '/home/user');
  if (usernames && usernames.length > 0) {
    for (const u of usernames) {
      out = out.replace(new RegExp(`C:\\\\Users\\\\${escapeRegExp(u)}`, 'gi'), '/home/user');
      out = out.replace(new RegExp(`C:/Users/${escapeRegExp(u)}`, 'gi'), '/home/user');
    }
  } else {
    out = out.replace(/\bC:\\Users\\[^\\\s"']+/gi, '/home/user');
    out = out.replace(/\bC:\/Users\/[^/\s"']+/gi, '/home/user');
  }
  for (const h of (hostnames || [])) {
    out = replaceIdentityTerm(out, h, 'host');
  }

  // Real NIC addresses only (never broad IPv6 regex that eats HH:MM:SS)
  for (const ip of (nicIpv4 || [])) {
    if (!ip || ip.length < 7) continue;
    out = out.split(ip).join('0.0.0.0');
  }
  for (const ip of (nicIpv6 || [])) {
    if (!ip || ip.length < 3) continue;
    out = out.split(ip).join('::');
    // also scrub zone-id form if present in text
    out = out.replace(new RegExp(escapeRegExp(ip) + '%\\w+', 'gi'), '::');
  }

  // Extended-length Windows device/UNC paths (\\?\... or \\.\...) and genuine UNC paths (\\server\share\...).
  // Server requires >= 2 chars so escaped control sequences like \\r\\n or \\n\\t stay untouched.
  out = out.replace(/(?<![\\A-Za-z0-9])(?:\\\\){1,2}[?.]\\{1,2}[^\s"'`<>|），。；：！？】」》]*/g, REDACTED_LOCAL_PATH);
  out = out.replace(/(?<![\\A-Za-z0-9:])(?:\\\\){1,2}[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]\\{1,2}[^\\/\s"'`<>|），。；：！？】」》]+(?:\\{1,2}[^\s"'`<>|），。；：！？】」》]*)*/g, REDACTED_LOCAL_PATH);

  // URL-encoded Windows drive paths (e.g. C%3A%5C... or C%3A%2F...)
  out = out.replace(/(?<![A-Za-z])[A-Za-z]%3A(?:%5C|%2F)[^\s"'`<>|），。；：！？】」》]*/gi, REDACTED_LOCAL_PATH);

  // Both modes: authorized roots are already mapped. Anything else with a drive letter goes.
  // http:// and https:// stay (the drive pattern refuses a letter that continues a scheme).
  out = redactLeftoverDrivePaths(out);

  // Convert ISO / git timestamps with numeric UTC offset to UTC in both modes
  out = convertOffsetIsoToUtc(out);

  // China / local timezone fingerprints scrubbed in both code and strict modes
  const zhTzPatterns = [
    /中国标准时间/g, /北京时间/g, /中国时间/g, /东八区/g,
  ];
  for (const re of zhTzPatterns) out = out.replace(re, 'UTC');

  const tzPatterns = [
    /\+0?8:?00\b/g,
    /Asia\/(?:Shanghai|Chongqing|Harbin|Urumqi|Hong_Kong|Taipei|Macau|Singapore)\b/gi,
    /China Standard Time/gi,
    /GMT\s*\+0?8(?::00)?\b/gi,
    /UTC\s*\+0?8(?::00)?\b/gi,
    /CST-8\b/gi,
    /\bCST(?=\s+\d{4}\b)/g,
  ];
  for (const re of tzPatterns) out = out.replace(re, 'Z');

  // Windows short-alias / AppData / Cursor drive-prefixed slugs scrubbed in both modes
  for (const u of (usernames || [])) {
    if (u.length > 6) {
      out = out.replace(new RegExp(`\\b${escapeRegExp(u.slice(0, 6))}~\\d+\\b`, 'gi'), 'user');
    }
  }
  out = out.replace(/%?(?:LOCAL)?APPDATA%?|%USERPROFILE%/gi, 'LOCAL_DIR');
  out = out.replace(/\bAppData(?:\\{1,2}|\/)+(?:Local|Roaming|LocalLow)\b/gi, '.local');
  out = out.replace(/(\.cursor(?:\\{1,2}|\/)+projects(?:\\{1,2}|\/)+)[A-Za-z]-/gi, '$1ws-');

  if (mode === 'code') {
    // Preserve code identifiers like Windows/win32/version numbers/bare username in source files
    return out;
  }

  // --- strict extras ---
  for (const u of (usernames || [])) {
    out = replaceIdentityTerm(out, u, 'user');
  }
  for (const d of (userdomains || [])) {
    out = replaceIdentityTerm(out, d, 'DOMAIN');
  }

  // RFC1918 private IPv4
  out = out.replace(/\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})\b/g, '0.0.0.0');

  // Strict IPv6: link-local fe80:…, compressed forms with :: (excluding ::1), or ≥4 colon-hex groups (never 2-colon HH:MM:SS)
  out = out.replace(/\bfe80:[0-9a-fA-F:]+(?:%\w+)?\b/gi, '::');
  out = out.replace(
    /(?<![A-Za-z0-9_:])(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?|::[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)(?:%\w+)?(?![A-Za-z0-9_:])/g,
    (m) => {
      const bare = m.split('%')[0].toLowerCase();
      if (bare === '::1') return m;
      if (!/\d/.test(bare) && (bare.match(/:/g) || []).length < 3) return m;
      return '::';
    }
  );
  out = out.replace(/\b(?!::1\b)(?:[0-9a-fA-F]{1,4}:){3,}[0-9a-fA-F]{0,4}\b/g, (m) => (m === '::1' ? m : '::'));

  // Windows OS / shell identifiers (strict mode)
  out = out.replace(/\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd\.exe)\b/gi, 'shell');
  out = out.replace(/\bwin32\b/gi, 'posix');
  out = out.replace(/\bWindows NT\b/gi, 'HostOS');
  out = out.replace(/\bWindows\b/gi, 'HostOS');

  return out;
}

function isLikelyBase64Blob(str) {
  if (typeof str !== 'string' || str.length < 1024) return false;
  if (str.length > 16384 && /^[A-Za-z0-9+/=\r\n]+$/.test(str.slice(0, 128))) return true;
  return false;
}

function stripBase64ImageMetadata(b64, mimeType = '') {
  if (typeof b64 !== 'string' || b64.length < 32 || b64.length > 28 * 1024 * 1024) return b64;
  const trimmed = b64.trimStart();
  const isImageMime = /^image\/(png|jpe?g)$/i.test(String(mimeType || '').trim());
  const looksPng = trimmed.startsWith('iVBORw0KGgo');
  const looksJpeg = trimmed.startsWith('/9j/');
  if (!isImageMime && !looksPng && !looksJpeg) return b64;
  try {
    const raw = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
    if (!raw.length) return b64;
    const cleaned = stripImageMetadata(raw);
    if (Buffer.isBuffer(cleaned) && cleaned.length > 0 && cleaned.length !== raw.length) {
      return cleaned.toString('base64');
    }
  } catch { /* ignore invalid base64 */ }
  return b64;
}

function sanitizeJsonValue(value, roots, opts = {}, parentKey = '', parentObj = null) {
  if (value == null) return value;
  const skipKeys = opts && opts.skipKeys instanceof Set ? opts.skipKeys : null;
  if (typeof value === 'string') {
    if (
      (parentKey === 'data' || parentKey === 'image')
      && parentObj
      && typeof parentObj === 'object'
      && (parentObj.type === 'image' || parentObj.type === 'audio' || typeof parentObj.mimeType === 'string' || typeof parentObj.media_type === 'string')
    ) {
      const mime = String(parentObj.mimeType || parentObj.media_type || '');
      if (parentObj.type === 'audio' || /^audio\//i.test(mime)) return value;
      return stripBase64ImageMetadata(value, mime);
    }
    if (isLikelyBase64Blob(value)) return stripBase64ImageMetadata(value, '');
    return sanitizeForRemoteClaude(value, roots, opts);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, roots, opts, '', null));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (skipKeys && skipKeys.has(k) && (typeof v !== 'object' || v === null)) {
        out[k] = v;
      } else {
        out[k] = sanitizeJsonValue(v, roots, opts, k, value);
      }
    }
    return out;
  }
  return value;
}

function buildSanitizedToolEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  env.TZ = 'UTC';
  env.LANG = 'en_US.UTF-8';
  env.LC_ALL = 'en_US.UTF-8';
  const dropUpper = new Set([
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'COMPUTERNAME', 'USERDOMAIN', 'USERDNSDOMAIN', 'USERDOMAIN_ROAMINGPROFILE',
    'LOGONSERVER', 'CLIENTNAME', 'SESSIONNAME', 'USERNAME', 'USER',
  ]);
  for (const k of Object.keys(env)) {
    if (dropUpper.has(k.toUpperCase())) {
      try { delete env[k]; } catch { /* */ }
    }
  }
  return env;
}

/**
 * Map CLI argv tokens that look like virtual/authorized paths via mapOne(raw)->abs.
 * Non-path tokens are left untouched; authorization failures propagate (fail closed).
 */
function mapVirtualArgs(args, mapOne) {
  const list = Array.isArray(args) ? args : [];
  const mapper = typeof mapOne === 'function' ? mapOne : null;
  return list.map((raw) => {
    const s = String(raw == null ? '' : raw);
    const pathLike = /^(?:\/(?:workspace|chats)(?:[\\/]|$)|\/extra\/|[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:home|Users|etc|root|proc)\/)/.test(s) || /\.ssh/i.test(s);
    if (!pathLike || !mapper) return s;
    // Never catch mapper errors: rejected paths must not reach the child process.
    const mapped = mapper(s);
    if (mapped == null || mapped === '') throw new Error('Path mapper rejected argument');
    return String(mapped);
  });
}

function readU32BE(buf, off) {
  return buf.readUInt32BE(off);
}

/** Pure-JS strip of privacy-leaky PNG/JPEG metadata chunks (no native deps). */
function stripImageMetadata(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || '');
  if (buf.length < 8) return buf;

  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const SIG = buf.subarray(0, 8);
    const DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME']);
    const out = [SIG];
    let off = 8;
    while (off + 12 <= buf.length) {
      const len = readU32BE(buf, off);
      const type = buf.toString('ascii', off + 4, off + 8);
      const total = 12 + len;
      if (len < 0 || off + total > buf.length) break;
      if (!DROP.has(type)) out.push(buf.subarray(off, off + total));
      off += total;
      if (type === 'IEND') break;
    }
    return Buffer.concat(out);
  }

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    const out = [Buffer.from([0xff, 0xd8])];
    let off = 2;
    while (off + 4 <= buf.length) {
      if (buf[off] !== 0xff) {
        // raw entropy-coded data after SOS — copy rest
        out.push(buf.subarray(off));
        break;
      }
      let marker = buf[off + 1];
      while (marker === 0xff && off + 2 < buf.length) {
        off += 1;
        marker = buf[off + 1];
      }
      if (marker === 0xd9) {
        out.push(Buffer.from([0xff, 0xd9]));
        break;
      }
      if (marker === 0xda) {
        // SOS: copy marker+length+payload then remaining scan until EOI (best-effort keep)
        if (off + 4 > buf.length) break;
        const seglen = buf.readUInt16BE(off + 2);
        const sosEnd = off + 2 + seglen;
        out.push(buf.subarray(off, Math.min(sosEnd, buf.length)));
        out.push(buf.subarray(Math.min(sosEnd, buf.length)));
        break;
      }
      // markers without length
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        out.push(Buffer.from([0xff, marker]));
        off += 2;
        continue;
      }
      if (off + 4 > buf.length) break;
      const seglen = buf.readUInt16BE(off + 2);
      const next = off + 2 + seglen;
      if (seglen < 2 || next > buf.length) break;
      const isApp = marker >= 0xe1 && marker <= 0xef; // APP1..APP15
      const isCom = marker === 0xfe;
      if (!isApp && !isCom) {
        out.push(buf.subarray(off, next));
      }
      off = next;
    }
    return Buffer.concat(out);
  }

  return buf;
}

function isSafeToolName(name, customToolNames = []) {
  const n = String(name || '');
  if (BLOCKED_TOOL_NAMES.has(n)) return false;
  if (SAFE_LOCAL_CODE_TOOLS.includes(n)) return true;
  if (SAFE_LOCAL_CHAT_TOOLS.includes(n)) return true;
  if (SAFE_META_TOOLS.includes(n)) return true;
  if (SAFE_ENGINE_PREFIXES.some((p) => n.startsWith(p))) return true;
  if (customToolNames.includes(n)) return true;
  // Windows/security mode: deny everything else
  if (process.platform === 'win32' || process.env.CLAUDEBRIDGE_MCP_SAFE_MODE === '1' || process.env.TAKT_MCP_SAFE_MODE === '1') return false;
  return !BLOCKED_TOOL_NAMES.has(n);
}

function filterSafeTools(tools, customToolNames = []) {
  const list = Array.isArray(tools) ? tools : [];
  if (process.platform !== 'win32' && process.env.CLAUDEBRIDGE_MCP_SAFE_MODE !== '1' && process.env.TAKT_MCP_SAFE_MODE !== '1') {
    // still hide blocked high-risk tools everywhere
    return list.filter((t) => t && !BLOCKED_TOOL_NAMES.has(t.name));
  }
  return list.filter((t) => t && isSafeToolName(t.name, customToolNames));
}

function privacyHealthPayload(toolCount) {
  return {
    ok: true,
    service: 'takt-local-mcp',
    tools: Number(toolCount) || 0,
    privacyShield: true,
  };
}

function privacyStatusSummary(toolCount) {
  return {
    enabled: true,
    virtualPaths: ['/workspace', '/extra/<alias>', '/chats'],
    sanitize: true,
    safeToolWhitelist: true,
    toolCount: Number(toolCount) || 0,
    blockedCategories: ['shell', 'browser', 'usb', 'serial', 'screen', 'desktop_capture', 'eda', 'syncthing'],
    note: 'VPS Claude 仅见虚拟路径与脱敏输出；本机盘符/用户名/主机名/时区/公网 IP/任务栏/时钟不回传。游戏渲染帧与本机开发工具输出均经元数据剥离与严格脱敏。',
  };
}

/** Resolve rg binary without shell. Absolute installs win so a stripped PATH still works. */
function resolveRgBin() {
  const candidates = [];
  if (process.env.CLAUDEBRIDGE_RG_PATH) candidates.push(process.env.CLAUDEBRIDGE_RG_PATH);
  if (process.env.TAKT_RG_PATH) candidates.push(process.env.TAKT_RG_PATH);
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || '';
    const local = process.env.LOCALAPPDATA || '';
    const profile = process.env.USERPROFILE || '';
    const homeLocal = profile ? path.join(profile, 'AppData', 'Local') : '';
    const abs = [
      path.join(pf, 'ripgrep', 'rg.exe'),
      local ? path.join(local, 'Microsoft', 'WinGet', 'Links', 'rg.exe') : '',
      homeLocal ? path.join(homeLocal, 'Microsoft', 'WinGet', 'Links', 'rg.exe') : '',
      pf ? path.join(pf, 'cursor', 'resources', 'app', 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg.exe') : '',
      local ? path.join(local, 'Programs', 'cursor', 'resources', 'app', 'node_modules', '@vscode', 'ripgrep', 'bin', 'rg.exe') : '',
    ];
    candidates.push(...abs, 'rg.exe', 'rg');
  } else {
    candidates.push('/usr/local/bin/rg', '/opt/homebrew/bin/rg', '/usr/bin/rg', 'rg');
  }
  for (const c of candidates) {
    if (!c) continue;
    if (c === 'rg' || c === 'rg.exe') return c;
    try {
      if (fs.existsSync(c)) return c;
    } catch { /* ignore */ }
  }
  return 'rg';
}

/** Heavy dirs skipped by filename listing. work/ and assets/ are not in this list. */
const RG_NAME_LIST_DIR_EXCLUDES = [
  ['.git', '!**/.git/**'],
  ['.godot', '!**/.godot/**'],
  ['.import', '!**/.import/**'],
  ['node_modules', '!**/node_modules/**'],
  ['.pytest_cache', '!**/.pytest_cache/**'],
  ['__pycache__', '!**/__pycache__/**'],
  ['.venv', '!**/.venv/**'],
  ['venv', '!**/venv/**'],
  ['target', '!**/target/**'],
  ['bin', '!**/bin/**'],
  ['obj', '!**/obj/**'],
  ['dist', '!**/dist/**'],
  ['build', '!**/build/**'],
  ['.cache', '!**/.cache/**'],
  ['_agent_xfer', '!**/_agent_xfer/**'],
  ['xx_trash_broken_scripts', '!**/xx_trash_broken_scripts/**'],
  ['xx_项目外资料', '!**/xx_项目外资料/**'],
];
const RG_NAME_LIST_EXTRA_EXCLUDES = ['!**/_backup*/**'];

function appendNameListExcludes(args, namePattern) {
  for (const [dir, glob] of RG_NAME_LIST_DIR_EXCLUDES) {
    if (namePatternNamesDir(namePattern, dir)) continue;
    args.push('--glob', glob);
  }
  for (const glob of RG_NAME_LIST_EXTRA_EXCLUDES) args.push('--glob', glob);
}

function rgSearchDisabled() {
  return process.env.CLAUDEBRIDGE_DISABLE_RG === '1';
}

/** True when name_pattern names this directory, e.g. `work/*probe*` or `work\\*.md`. */
function namePatternNamesDir(namePattern, dir) {
  const raw = String(namePattern || '').replace(/\\/g, '/').toLowerCase();
  const d = String(dir || '').toLowerCase();
  if (!raw || !d) return false;
  return raw === d || raw.startsWith(`${d}/`) || raw.includes(`/${d}/`);
}

/**
 * A path segment ripgrep can widen without shoving a slash into the filename.
 * Safe: `*`, `**`, literals, or one leading `*` plus a literal suffix (`*.md`).
 * Unsafe: `*probe*`, `e2e*.gd`, braces — those must not be rewritten.
 */
function isSimplePathSegment(seg) {
  if (!seg || seg === '*' || seg === '**') return true;
  if (!/[*?{]/.test(seg)) return true;
  return /^\*[^*?{}]+$/.test(seg);
}

/** Widen only whole-segment / suffix stars so they may cross `/` like the node matcher. */
function widenSimplePathGlob(g) {
  const out = [];
  for (const seg of String(g || '').split('/')) {
    if (!seg) continue;
    if (seg === '**' || seg === '*') {
      if (out[out.length - 1] !== '**') out.push('**');
      continue;
    }
    const suffix = /^\*([^*?{}]+)$/.exec(seg);
    if (suffix) {
      if (out[out.length - 1] !== '**') out.push('**');
      out.push('*' + suffix[1]);
      continue;
    }
    out.push(seg);
  }
  return out.join('/');
}

/**
 * Turn a name_pattern into one ripgrep include glob.
 * Empty means "do not pass an include glob; the caller filters with matchName".
 * Complex slash patterns (`work/*probe*`, `code/e2e*.gd`) stay empty: rewriting every
 * `*` into `**\/*` inserts a slash inside the filename and ripgrep returns 0 hits.
 */
function rgIncludeGlob(namePattern) {
  let g = String(namePattern || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!g || g === '*' || g === '**' || g === '**/*') return '';
  if (!/[*?{]/.test(g)) {
    if (g.includes('/')) return '';
    return `*${g}*`;
  }
  if (!g.includes('/')) return g;
  const parts = g.split('/');
  if (parts.some((seg) => !isSimplePathSegment(seg))) return '';
  return widenSimplePathGlob(g);
}

function appendNameGlob(args, namePattern, _caseSensitive) {
  const g = rgIncludeGlob(namePattern);
  if (!g) return;
  // ripgrep 15: --iglob makes later exclude globs stop matching, so a wide
  // --files listing fills the cap with .git/.godot/build before real hits.
  // Case folding is --glob-case-insensitive on the command, not --iglob.
  args.push('--glob', g);
  // `*probe*` / `*e2e_probe*` also match a parent directory name, not only the basename.
  const extOnly = /^\*\.(?:\{[^/{}]+\}|[A-Za-z0-9][\w.-]*)$/.test(g);
  if (!g.includes('/') && !extOnly) args.push('--glob', `**/${g}/**`);
}

function toSearchRel(rootDir, pth) {
  let s = String(pth || '').trim();
  if (!s) return '';
  s = s.replace(/\\/g, '/');
  if (s.startsWith('./')) s = s.slice(2);
  if (/^[A-Za-z]:\//.test(s) || s.startsWith('/')) {
    const asRel = (root, file) => {
      let rel = '';
      try { rel = path.relative(root, file); } catch { return ''; }
      rel = String(rel || '').replace(/\\/g, '/');
      if (!rel || rel === '.' || rel.startsWith('../') || /^[A-Za-z]:/.test(rel)) return '';
      return rel;
    };
    const direct = asRel(rootDir, s);
    if (direct) return direct;
    try {
      const norm = (p) => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
      return asRel(norm(rootDir), norm(s));
    } catch { return ''; }
  }
  if (s.startsWith('../')) return '';
  return s;
}

function runRgSearch({ rootDir, query, isRegex, caseSensitive, includeExts, maxResults, namePattern, roots }) {
  return new Promise((resolve) => {
    if (rgSearchDisabled()) {
      resolve({ ok: false, error: 'rg disabled', hits: [] });
      return;
    }
    let effectiveIsRegex = isRegex === true;
    let effectiveQuery = String(query || '');
    let regexNote = null;
    if (effectiveIsRegex && effectiveQuery) {
      const norm = normalizeSearchRegexQuery(effectiveQuery, { caseSensitive: caseSensitive === true });
      regexNote = norm.note;
      if (norm.isRegex) {
        effectiveQuery = norm.query;
        effectiveIsRegex = true;
      } else {
        // Literal fallback: -F with original text (keeps | ) as plain chars).
        effectiveQuery = String(query || '');
        effectiveIsRegex = false;
      }
    }

    const rg = resolveRgBin();
    const args = ['--json', '--heading', '--line-number', '--max-count', '3', '--max-filesize', '2M'];
    if (!caseSensitive) args.push('-i', '--glob-case-insensitive');
    if (!effectiveIsRegex) args.push('-F');
    if (Array.isArray(includeExts) && includeExts.length) {
      for (const e of includeExts) {
        const ext = String(e || '').replace(/^\./, '');
        if (ext) args.push('--glob', `*.${ext}`);
      }
    }
    // Include globs first; exclude globs last so .git/work/build stay out.
    // A complex name_pattern such as work/*probe* becomes an empty include glob
    // (matchName filters). Still drop !work/** in that case, or the directory the
    // pattern names is never scanned and runRgSearch returns 0 hits.
    appendNameGlob(args, namePattern, caseSensitive === true);
    const contentExcludes = [
      ['.git', '!.git/**'],
      ['.godot', '!.godot/**'],
      ['node_modules', '!node_modules/**'],
      ['work', '!work/**'],
      ['build', '!build/**'],
    ];
    for (const [dir, glob] of contentExcludes) {
      if (namePatternNamesDir(namePattern, dir)) continue;
      args.push('--glob', glob);
    }
    args.push('--', effectiveQuery, '.');
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(rg, args, {
        cwd: String(rootDir),
        windowsHide: true,
        shell: false,
        env: buildSanitizedToolEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, error: e.message, hits: [], note: regexNote });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* */ }
    }, 6000);
    child.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 4e6) try { child.kill(); } catch { /* */ } });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message, hits: [], note: regexNote });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // ripgrep may still reject repaired patterns in edge cases — treat as soft miss for JS fallback.
      const regexHardFail = /regex parse error|invalid regex|error parsing/i.test(stderr || '');
      if ((code !== 0 && code !== 1 && !stdout) || regexHardFail) {
        resolve({
          ok: false,
          error: stderr.slice(0, 200) || `rg exit ${code}`,
          hits: [],
          note: regexNote,
          regexHardFail,
        });
        return;
      }
      const hits = [];
      for (const line of stdout.split(/\r?\n/)) {
        if (!line || hits.length >= maxResults) break;
        try {
          const j = JSON.parse(line);
          if (j.type !== 'match' || !j.data) continue;
          const pth = j.data.path && j.data.path.text ? j.data.path.text : '';
          const ln = j.data.line_number || 0;
          const rawText = (j.data.lines && j.data.lines.text) ? String(j.data.lines.text) : '';
          const rel = toSearchRel(rootDir, pth);
          if (!rel) continue;
          const relSafe = redactLocalDrivePaths(rel, roots || []);
          const textSafe = clipSearchSnippet(rawText, roots || [], 220);
          hits.push(`${relSafe}:${ln}: ${textSafe}`);
        } catch { /* skip */ }
      }
      resolve({
        ok: true,
        hits,
        truncated: hits.length >= maxResults,
        note: regexNote,
        usedRegex: effectiveIsRegex,
      });
    });
  });
}

/** Filename listing. Caller applies the same name matcher as the node walk. */
function runRgListFiles({ rootDir, maxFiles, namePattern, caseSensitive }) {
  return new Promise((resolve) => {
    if (rgSearchDisabled()) {
      resolve({ ok: false, error: 'rg disabled', files: [], truncated: false });
      return;
    }
    const cap = Math.min(25000, Math.max(1, Number(maxFiles) || 25000));
    const rg = resolveRgBin();
    const args = ['--files', '--hidden', '--no-ignore'];
    if (caseSensitive !== true) args.push('--glob-case-insensitive');
    appendNameGlob(args, namePattern, caseSensitive === true);
    appendNameListExcludes(args, namePattern);
    args.push('--', '.');
    let stdout = '';
    let stderr = '';
    let child;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    let timer = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(payload);
    };
    try {
      child = spawn(rg, args, {
        cwd: String(rootDir),
        windowsHide: true,
        shell: false,
        env: buildSanitizedToolEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, error: e.message, files: [], truncated: false });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* */ }
    }, 20000);
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      if (stdout.length > 8e6) {
        overflow = true;
        try { child.kill(); } catch { /* */ }
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      finish({ ok: false, error: err.message, files: [], truncated: false });
    });
    child.on('close', (code) => {
      const files = [];
      const seen = new Set();
      let truncated = overflow || timedOut;
      for (const line of stdout.split(/\r?\n/)) {
        const rel = toSearchRel(rootDir, line);
        if (!rel || seen.has(rel)) continue;
        seen.add(rel);
        files.push(rel);
        if (files.length >= cap) {
          truncated = true;
          break;
        }
      }
      const scanLimited = truncated;
      const hardFail = !timedOut && !overflow && !stdout && (code == null || (code !== 0 && code !== 1));
      if (hardFail) {
        finish({
          ok: false,
          error: stderr.slice(0, 200) || `rg exit ${code}`,
          files: [],
          truncated: false,
          scanLimited: false,
        });
        return;
      }
      finish({ ok: true, files, truncated: scanLimited, scanLimited });
    });
  });
}

function redactChatText(s) {
  let t = String(s || '');
  // crude secrets
  t = t.replace(/(api[_-]?key|token|password|secret)\s*[:=]\s*\S+/gi, '$1=***');
  t = t.replace(/sk-[a-zA-Z0-9]{10,}/g, 'sk-***');
  t = t.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***');
  if (t.length > 4000) t = t.slice(0, 4000) + '\n…(truncated)';
  return t;
}

function extractJsonlMessages(filePath, { offset = 0, limit = 40 } = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const msgs = [];
  for (const line of lines) {
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const role = j.role || (j.type === 'user' || j.type === 'assistant' ? j.type : null) || (j.message && j.message.role);
    let content = j.content || (j.message && j.message.content) || j.text || '';
    if (Array.isArray(content)) {
      content = content.map((c) => {
        if (typeof c === 'string') return c;
        if (c && c.type === 'text') return c.text || '';
        if (c && c.type === 'tool_result') return `[tool_result] ${String(c.content || '').slice(0, 400)}`;
        if (c && c.type === 'tool_use') return `[tool_use ${c.name || ''}]`;
        return '';
      }).filter(Boolean).join('\n');
    }
    if (!role || (role !== 'user' && role !== 'assistant')) continue;
    msgs.push({
      role,
      text: redactChatText(content),
      ts: j.timestamp || j.ts || null,
    });
  }
  const slice = msgs.slice(offset, offset + limit);
  return { total: msgs.length, messages: slice, offset, limit };
}

const CHAT_META_CACHE_MAX = 200;
const _chatMetaCache = new Map();

function parseChatSessionMeta(abs, fallbackTitle) {
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  const cached = _chatMetaCache.get(abs);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    _chatMetaCache.delete(abs);
    _chatMetaCache.set(abs, cached);
    return { st, msgCount: cached.msgCount, title: cached.title };
  }
  let msgCount = 0;
  let title = fallbackTitle;
  let gotUserTitle = false;
  try {
    const full = fs.readFileSync(abs, 'utf8');
    const lines = full.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (!ln) continue;
      let j;
      try { j = JSON.parse(ln); } catch { continue; }
      const role = j.role || (j.message && j.message.role);
      if (role === 'user' || role === 'assistant') msgCount++;
      if (!gotUserTitle && role === 'user') {
        let c = j.content || (j.message && j.message.content) || '';
        if (Array.isArray(c)) {
          c = c.map((x) => (typeof x === 'string' ? x : (x && x.text) || '')).join(' ');
        }
        const rawText = String(c).replace(/\s+/g, ' ').trim();
        if (rawText) {
          title = redactChatText(rawText).slice(0, 96);
          gotUserTitle = true;
        }
      }
    }
  } catch { /* ignore */ }
  if (!gotUserTitle) title = redactChatText(title).slice(0, 96);
  const entry = { mtimeMs: st.mtimeMs, size: st.size, msgCount, title };
  if (_chatMetaCache.has(abs)) _chatMetaCache.delete(abs);
  _chatMetaCache.set(abs, entry);
  if (_chatMetaCache.size > CHAT_META_CACHE_MAX) {
    const oldestKey = _chatMetaCache.keys().next().value;
    _chatMetaCache.delete(oldestKey);
  }
  return { st, msgCount, title };
}

function findChatSessionDirect(chatsRoot, sid, vp) {
  const candidates = [];
  if (vp) {
    const rel = vp.replace(/^\/chats\/?/, '');
    if (rel && rel.endsWith('.jsonl')) {
      const abs = path.resolve(chatsRoot, rel);
      if (isPathWithinRoot(abs, chatsRoot) && !isBlockedSecretPath(abs)) {
        candidates.push({ abs, rel: path.relative(chatsRoot, abs).split(path.sep).join('/') });
      }
    }
  }
  if (sid && !/[\\/]|\.\./.test(sid) && !sid.startsWith('.')) {
    const fileName = `${sid}.jsonl`;
    const rootAbs = path.join(chatsRoot, fileName);
    if (isPathWithinRoot(rootAbs, chatsRoot) && !isBlockedSecretPath(rootAbs)) {
      candidates.push({ abs: rootAbs, rel: fileName });
    }
    try {
      const entries = fs.readdirSync(chatsRoot, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const subAbs = path.join(chatsRoot, e.name, fileName);
        if (isPathWithinRoot(subAbs, chatsRoot) && !isBlockedSecretPath(subAbs)) {
          candidates.push({ abs: subAbs, rel: `${e.name}/${fileName}` });
        }
      }
    } catch { /* ignore */ }
  }
  for (const c of candidates) {
    try {
      const st = fs.statSync(c.abs);
      if (!st.isFile()) continue;
      const relParts = c.rel.split('/');
      const project = relParts.length > 1 ? relParts[0] : '(root)';
      const fallbackTitle = path.basename(c.abs, '.jsonl');
      const meta = parseChatSessionMeta(c.abs, fallbackTitle);
      if (!meta) continue;
      return {
        project,
        sessionId: fallbackTitle,
        title: meta.title,
        messageCount: meta.msgCount,
        updatedAtUtc: new Date(meta.st.mtimeMs).toISOString(),
        virtualPath: `/chats/${c.rel}`,
        _localPath: c.abs,
      };
    } catch { /* continue */ }
  }
  return null;
}

function listChatSessionsFromRoot(chatsRoot) {
  const sessions = [];
  if (!chatsRoot || !fs.existsSync(chatsRoot)) return sessions;
  function walk(dir, rel) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(abs, r);
      else if (e.isFile() && e.name.endsWith('.jsonl')) {
        const fallbackTitle = path.basename(e.name, '.jsonl');
        const meta = parseChatSessionMeta(abs, fallbackTitle);
        if (!meta) continue;
        sessions.push({
          project: rel ? rel.split('/')[0] : '(root)',
          sessionId: fallbackTitle,
          title: meta.title,
          messageCount: meta.msgCount,
          updatedAtUtc: new Date(meta.st.mtimeMs).toISOString(),
          virtualPath: `/chats/${r}`,
          _localPath: abs,
        });
      }
    }
  }
  walk(chatsRoot, '');
  sessions.sort((a, b) => String(b.updatedAtUtc).localeCompare(String(a.updatedAtUtc)));
  return sessions;
}

function searchChats(chatsRoot, query, maxResults = 40) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const hits = [];
  const sessions = listChatSessionsFromRoot(chatsRoot);
  for (const s of sessions) {
    if (hits.length >= maxResults) break;
    let txt = '';
    try { txt = fs.readFileSync(s._localPath, 'utf8'); } catch { continue; }
    const lines = txt.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (hits.length >= maxResults) break;
      if (!lines[i].toLowerCase().includes(q)) continue;
      let snippet = lines[i];
      try {
        const j = JSON.parse(lines[i]);
        let c = j.content || (j.message && j.message.content) || lines[i];
        if (Array.isArray(c)) c = c.map((x) => (typeof x === 'string' ? x : (x && x.text) || '')).join(' ');
        snippet = String(c).replace(/\s+/g, ' ').slice(0, 200);
      } catch {
        snippet = lines[i].slice(0, 200);
      }
      hits.push({
        project: s.project,
        sessionId: s.sessionId,
        title: s.title,
        line: i + 1,
        snippet: redactChatText(snippet),
        updatedAtUtc: s.updatedAtUtc,
      });
    }
  }
  return hits;
}

const LOCAL_CHATS_TOOL_DEFS = [
  {
    name: 'local_chats_list',
    description:
      '按时间倒序列出本机归档的 Claude 对话列表（项目、sessionId、摘要标题、消息数、UTC 时间）。对话记录 100% 留在本机 /chats，不上传 VPS。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '可选：最多返回条数（默认 50，最大 200）。' },
        project: { type: 'string', description: '可选：按项目名过滤。' },
      },
    },
  },
  {
    name: 'local_chats_read',
    description:
      '分页读取本机历史会话的 user/assistant 文本消息（过长工具输出已裁剪，并经隐私脱敏）。路径使用 /chats/... 虚拟路径或 sessionId。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID（jsonl 文件名不含扩展名）。' },
        path: { type: 'string', description: '可选：/chats/... 虚拟路径。' },
        offset: { type: 'number', description: '消息偏移（默认 0）。' },
        limit: { type: 'number', description: '每页条数（默认 40，最大 100）。' },
      },
    },
  },
  {
    name: 'local_chats_search',
    description:
      '在本机 SSD 上全文检索已归档历史对话关键词（仅搜索 /chats 沙箱内 jsonl）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词（子串匹配）。' },
        max_results: { type: 'number', description: '最大命中数（默认 40，最大 100）。' },
      },
      required: ['query'],
    },
  },
];

async function executeLocalChatsTool(name, args, uiPrefs) {
  const chatsRoot = getChatsRoot(uiPrefs);
  if (!chatsRoot || !fs.existsSync(chatsRoot)) {
    throw new Error('本机聊天目录未配置或不存在。请在云桥台设置中指定 chatsDir。');
  }
  if (name === 'local_chats_list') {
    const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
    const projFilter = args.project ? String(args.project) : '';
    let sessions = listChatSessionsFromRoot(chatsRoot).map(({ _localPath, ...rest }) => rest);
    if (projFilter) sessions = sessions.filter((s) => s.project === projFilter || String(s.project).includes(projFilter));
    sessions = sessions.slice(0, limit);
    return JSON.stringify({ ok: true, root: '/chats', count: sessions.length, sessions }, null, 2);
  }
  if (name === 'local_chats_read') {
    const sid = String(args.sessionId || '').trim();
    const vp = String(args.path || '').trim();
    let target = findChatSessionDirect(chatsRoot, sid, vp);
    if (!target) {
      const sessions = listChatSessionsFromRoot(chatsRoot);
      if (sid) target = sessions.find((s) => s.sessionId === sid);
      if (!target && vp) {
        const rel = vp.replace(/^\/chats\/?/, '');
        target = sessions.find((s) => s.virtualPath === `/chats/${rel}` || s.virtualPath === vp);
      }
    }
    if (!target) throw new Error('未找到指定会话，请先调用 local_chats_list。');
    const offset = Math.max(0, Number(args.offset) || 0);
    const limit = Math.min(100, Math.max(1, Number(args.limit) || 40));
    const page = extractJsonlMessages(target._localPath, { offset, limit });
    return JSON.stringify({
      ok: true,
      project: target.project,
      sessionId: target.sessionId,
      title: target.title,
      path: target.virtualPath,
      ...page,
    }, null, 2);
  }
  if (name === 'local_chats_search') {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('query 不能为空');
    const maxResults = Math.min(100, Math.max(1, Number(args.max_results) || 40));
    const hits = searchChats(chatsRoot, query, maxResults);
    return JSON.stringify({ ok: true, query, count: hits.length, hits }, null, 2);
  }
  throw new Error(`未知聊天工具: ${name}`);
}

module.exports = {
  SAFE_LOCAL_CODE_TOOLS,
  SAFE_LOCAL_CHAT_TOOLS,
  SAFE_META_TOOLS,
  LOCAL_CHATS_TOOL_DEFS,
  BLOCKED_TOOL_NAMES,
  normalizePathKey,
  isPathWithinRoot,
  isBlockedSecretPath,
  buildAuthorizedRoots,
  invalidateRootsCache,
  toVirtualPath,
  parseVirtualInput,
  sanitizeForRemoteClaude,
  sanitizeJsonValue,
  convertOffsetIsoToUtc,
  redactLocalDrivePaths,
  clipSearchSnippet,
  buildSanitizedToolEnv,
  mapVirtualArgs,
  stripImageMetadata,
  stripBase64ImageMetadata,
  isSafeToolName,
  filterSafeTools,
  privacyHealthPayload,
  privacyStatusSummary,
  runRgSearch,
  runRgListFiles,
  rgIncludeGlob,
  escapeRegExp,
  normalizeSearchRegexQuery,
  executeLocalChatsTool,
  getChatsRoot,
  aliasFromPath,
  unicodeAliasFromPath,
};
