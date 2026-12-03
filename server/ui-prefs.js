'use strict';
/**
 * UI prefs under $TAKT_HOME/ui-prefs.json
 * — workDir / chatsDir / extraDirs + local _extra_dirs junctions for cross-dir access.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cfg = require('../config');
const {
  normalizeModules,
  deriveLegacyWorkbenchMode,
  MODULE_CATALOG,
} = require('./module-registry');

const PREFS_FILE = path.join(cfg.TAKT_HOME, 'ui-prefs.json');
const EXTRA_LINKS_DIRNAME = '_extra_dirs';
const EXTRA_MANIFEST = '.takt-extra-dirs.json';

function defaultWinUser() {
  try {
    return String(os.userInfo().username || process.env.USERNAME || 'Administrator').trim() || 'Administrator';
  } catch {
    return String(process.env.USERNAME || 'Administrator').trim() || 'Administrator';
  }
}

function normalizeSshBridge(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rp = Number(src.remotePort);
  const remotePort = Number.isInteger(rp) && rp >= 1024 && rp <= 65535 ? rp : 2222;
  const lp = Number(src.localSshPort);
  const localSshPort = Number.isInteger(lp) && lp >= 1 && lp <= 65535 ? lp : 22;
  const winUser = String(src.winUser != null ? src.winUser : defaultWinUser()).trim().replace(/[\r\n\0]/g, '').slice(0, 64) || defaultWinUser();
  const rawAlias = String(src.alias != null ? src.alias : 'win-local').trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const alias = rawAlias.slice(0, 48) || 'win-local';
  const keyPathOnVps = src.keyPathOnVps !== undefined
    ? String(src.keyPathOnVps).trim().replace(/[\r\n\0]/g, '').slice(0, 200)
    : '~/.ssh/id_ed25519_winmount';
  const knownHostsOnVps = src.knownHostsOnVps !== undefined
    ? String(src.knownHostsOnVps).trim().replace(/[\r\n\0]/g, '').slice(0, 200)
    : '~/.ssh/known_hosts_win';
  const riskAck = src.riskAck === true;
  return { remotePort, localSshPort, winUser, alias, keyPathOnVps, knownHostsOnVps, riskAck };
}

function normalizeCloudcliRemoteAccess(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    // Strict default: loopback-only until user explicitly enables + acks.
    enabled: src.enabled === true,
    acked: src.acked === true,
  };
}

/** Only zh-CN / en are allowed; everything else falls back to zh-CN. */
function normalizeLocale(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s === 'en' || s.toLowerCase() === 'en-us' || s.toLowerCase() === 'en_gb') return 'en';
  if (s === 'zh-CN' || s === 'zh' || s.toLowerCase() === 'zh-cn' || s.toLowerCase() === 'zh_cn') return 'zh-CN';
  return 'zh-CN';
}

const CLOSE_ACTIONS = ['ask', 'tray', 'exit'];

/** Desktop shell close-button behaviour; unknown values fall back to 'ask'. */
function normalizeCloseAction(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  return CLOSE_ACTIONS.includes(s) ? s : 'ask';
}

function normalizeClaudeModels(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    showLegacy: src.showLegacy === true,
  };
}

const WORKBENCH_MODES = ['cloudcli', 'friday', 'both'];
const FRIDAY_OPEN_MODES = ['desktop', 'browser'];

/** cloudcli stays the default so existing installs keep the current workbench. */
function normalizeWorkbenchMode(raw) {
  const mode = String(raw == null ? '' : raw).trim().toLowerCase();
  return WORKBENCH_MODES.includes(mode) ? mode : 'cloudcli';
}

function normalizeFridayOpenMode(raw) {
  const mode = String(raw == null ? '' : raw).trim().toLowerCase();
  return FRIDAY_OPEN_MODES.includes(mode) ? mode : 'desktop';
}

function normalizeFridayExePath(raw) {
  const text = stripPathQuotes(raw);
  if (!text || /[\r\n\0]/.test(text) || !looksAbsolute(text)) return '';
  return text.slice(0, 260);
}

function defaults() {
  return {
    workDir: '',
    chatsDir: '',
    extraDirs: [],
    activeProjectId: 'proj_default',
    projects: [],
    locale: 'zh-CN',
    closeAction: 'ask',
    claudeModels: normalizeClaudeModels({}),
    localTools: {
      activeScheme: 'A',
      godotBin: '',
      blenderBin: '',
      customTools: [],
      sshBridge: normalizeSshBridge({}),
    },
    cloudcliRemoteAccess: normalizeCloudcliRemoteAccess({ enabled: false, acked: false }),
    vpsDirectAccess: { enabled: false, port: 31443, acked: false },
    aionuiRemoteAccess: {
      enabled: false,
      port: 24443,
      localPort: 25808,
      domain: '',
      tunnelUser: 'aiontunnel',
      keyPath: '',
      acked: false,
    },
    aionuiPatchFeatures: {
      mediaInlinePlayer: true,
      galleryLightbox: true,
      imageCopyDownload: true,
      universalPaste: true,
      contextMenu: true,
      quotaWidget: true,
      pathCompat: true,
    },
    workbenchMode: 'cloudcli',
    modules: normalizeModules(null, { workbenchMode: 'cloudcli', cloudcliRemoteAccess: { enabled: false } }),
    fridayAutoStartTunnel: false,
    fridayOpenMode: 'desktop',
    fridayExePath: '',
    updatedAt: null,
  };
}

function stripPathQuotes(s) {
  let t = String(s || '').trim();
  // strip wrapping quotes / smart quotes
  t = t.replace(/^[\s"'「」『』“”‘’]+/, '').replace(/[\s"'「」『』“”‘’]+$/, '');
  t = t.trim();
  return t;
}

function looksAbsolute(p) {
  const s = stripPathQuotes(p);
  if (!s) return false;
  if (path.isAbsolute(s)) return true;
  if (/^[A-Za-z]:[\\/]/.test(s)) return true;
  if (s.startsWith('\\\\') || s.startsWith('//')) return true;
  if (s.startsWith('/')) return true;
  return false;
}

/** Normalize one absolute path: strip quotes, resolve, drop trailing sep (except root). */
function normalizeOnePath(raw) {
  const t = stripPathQuotes(raw);
  if (!t || !looksAbsolute(t)) return null;
  let resolved;
  try {
    resolved = path.resolve(t);
  } catch {
    return null;
  }
  // trim trailing separators except drive root / UNC root / unix root
  if (process.platform === 'win32') {
    if (/^[A-Za-z]:\\$/.test(resolved)) return resolved;
    if (/^\\\\[^\\]+\\[^\\]+$/.test(resolved)) return resolved;
    resolved = resolved.replace(/[\\/]+$/, '');
  } else if (resolved !== '/') {
    resolved = resolved.replace(/\/+$/, '');
  }
  return resolved;
}

function safeProjectId(raw, fallback = 'proj_default') {
  const cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned || fallback;
}

/**
 * 规范化多项目配置列表：每个项目包含 1 个主目录 + 多个关联子目录。
 * 同一项目下的任意对话均可通过 _extra_dirs 与 .claude/settings.local.json 访问主/子目录。
 */
function normalizeProjects(rawProjects, fallbackWorkDir, fallbackExtraDirs) {
  const out = [];
  const seenIds = new Set();
  const list = Array.isArray(rawProjects) ? rawProjects : [];
  for (let i = 0; i < list.length; i++) {
    const raw = list[i];
    if (!raw || typeof raw !== 'object') continue;
    let id = safeProjectId(raw.id, i === 0 ? 'proj_default' : `proj_${i + 1}`);
    let n = 2;
    while (seenIds.has(id)) {
      id = `${safeProjectId(raw.id, 'proj')}_${n++}`;
    }
    seenIds.add(id);

    const rawMain = stripPathQuotes(raw.mainDir != null ? raw.mainDir : (raw.workDir || ''));
    const mainDir = rawMain
      ? (normalizeOnePath(rawMain) || rawMain)
      : '';
    const mainKey = mainDir ? (process.platform === 'win32' ? mainDir.toLowerCase() : mainDir) : '';

    const rawSubs = Array.isArray(raw.subDirs)
      ? raw.subDirs
      : (Array.isArray(raw.extraDirs) ? raw.extraDirs : []);
    const subDirs = normalizeExtraDirs(rawSubs).filter((d) => {
      const k = process.platform === 'win32' ? d.toLowerCase() : d;
      return !mainKey || k !== mainKey;
    });

    const rawName = String(raw.name || '').trim().slice(0, 40);
    const name = rawName || (mainDir ? path.basename(mainDir) : '') || (i === 0 ? '默认项目' : `项目 ${i + 1}`);
    const remoteDir = String(raw.remoteDir || '').trim().replace(/\/+$/, '');

    out.push({
      id,
      name,
      mainDir,
      remoteDir,
      subDirs,
    });
  }

  if (!out.length && (fallbackWorkDir || (Array.isArray(fallbackExtraDirs) && fallbackExtraDirs.length))) {
    const mainDir = fallbackWorkDir ? (normalizeOnePath(fallbackWorkDir) || stripPathQuotes(fallbackWorkDir)) : '';
    const mainKey = mainDir ? (process.platform === 'win32' ? mainDir.toLowerCase() : mainDir) : '';
    const subDirs = normalizeExtraDirs(fallbackExtraDirs || []).filter((d) => {
      const k = process.platform === 'win32' ? d.toLowerCase() : d;
      return !mainKey || k !== mainKey;
    });
    out.push({
      id: 'proj_default',
      name: (mainDir ? path.basename(mainDir) : '') || '默认项目',
      mainDir,
      remoteDir: '',
      subDirs,
    });
  }
  return out;
}

/** Dedupe + resolve absolute paths; drop empties. */
function normalizeExtraDirs(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const resolved = normalizeOnePath(String(raw));
    if (!resolved) continue;
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function safeAlias(dirPath, used) {
  let base = path.basename(dirPath)
    .replace(/[^\p{L}\p{N}._\-()+@]+/gu, '_')
    .replace(/^[_.\s]+|[_.\s]+$/g, '')
    .slice(0, 48);
  if (!base || base === '.' || base === '..') base = 'dir';
  let alias = base;
  let n = 2;
  const lower = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  while (used.has(lower(alias))) {
    alias = `${base}_${n++}`;
  }
  used.add(lower(alias));
  return alias;
}

function pathExists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function linkExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** True when path is a symlink/junction (incl. broken ones that existsSync misses). */
function isReparsePoint(p) {
  try {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return true;
    // Windows junctions often look like directories; detect via readlink or cmd
    if (process.platform === 'win32' && st.isDirectory()) {
      try {
        fs.readlinkSync(p);
        return true;
      } catch {
        // probe with fs.realpath vs path — if target gone, still treat as link when marked
        return false;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** True when path is a link/junction whose target is missing (or unreadable). */
function isBrokenLink(p) {
  if (!linkExists(p)) return false;
  try {
    // existsSync follows; false + lstat ok ⇒ dangling reparse point
    if (!fs.existsSync(p)) return true;
    const target = readLinkTarget(p);
    if (target == null) return true;
    if (!fs.existsSync(target)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Remove stale / broken soft-links & junctions under workDir/_extra_dirs.
 * - aliases not in keep set
 * - dangling reparse points (target gone)
 */
function pruneExtraDirLinks(linksDir, keepAliases) {
  const removed = [];
  if (!linksDir) return removed;
  const keep = keepAliases instanceof Set ? keepAliases : new Set(keepAliases || []);
  try {
    if (!fs.existsSync(linksDir) && !linkExists(linksDir)) return removed;
    for (const name of fs.readdirSync(linksDir)) {
      const full = path.join(linksDir, name);
      const key = process.platform === 'win32' ? name.toLowerCase() : name;
      const stale = !keep.has(key);
      const broken = isBrokenLink(full);
      if (stale || broken) {
        removeLinkOrEmpty(full);
        removed.push({ name, reason: stale ? 'stale' : 'broken' });
      }
    }
  } catch { /* ignore */ }
  return removed;
}

function removeLinkOrEmpty(p) {
  try {
    if (!linkExists(p)) return;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(p);
      return;
    }
    if (st.isDirectory()) {
      // junction often reports as directory on Windows — rmdir removes junction without deleting target
      try { fs.rmdirSync(p); return; } catch { /* continue */ }
      try { fs.unlinkSync(p); } catch { /* ignore */ }
      return;
    }
    fs.unlinkSync(p);
  } catch { /* ignore */ }
}

/** Resolve junction/symlink target; null if missing or broken. */
function readLinkTarget(p) {
  try {
    if (!linkExists(p)) return null;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) {
      const t = fs.readlinkSync(p);
      return path.isAbsolute(t) ? t : path.resolve(path.dirname(p), t);
    }
    // Windows junction: try readlink; else existsSync on path (broken → false)
    try {
      const t = fs.readlinkSync(p);
      return path.isAbsolute(t) ? t : path.resolve(path.dirname(p), t);
    } catch {
      try {
        if (fs.existsSync(p)) return fs.realpathSync(p);
      } catch { /* broken */ }
      return null;
    }
  } catch {
    return null;
  }
}

function createDirLink(linkPath, targetPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  removeLinkOrEmpty(linkPath);
  if (process.platform === 'win32') {
    // Prefer native UTF-16 Win32 Junction via Node/libuv (fast, zero codepage issues for CJK paths)
    try {
      fs.symlinkSync(targetPath, linkPath, 'junction');
      return { ok: true, type: 'junction' };
    } catch (e1) {
      const j = spawnSync('cmd.exe', ['/c', 'mklink', '/J', linkPath, targetPath], {
        windowsHide: true,
        encoding: 'utf8',
      });
      if (j.status === 0) return { ok: true, type: 'junction' };
      try {
        fs.symlinkSync(targetPath, linkPath, 'dir');
        return { ok: true, type: 'symlink' };
      } catch (e2) {
        return {
          ok: false,
          error: (j.stderr || e2.message || e1.message || 'link failed').toString().slice(0, 200),
        };
      }
    }
  }
  try {
    fs.symlinkSync(targetPath, linkPath, 'dir');
    return { ok: true, type: 'symlink' };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/**
 * Describe extra dirs with exists + planned alias under workDir/_extra_dirs.
 */
function describeExtraDirs(extraDirs, workDir) {
  const dirs = normalizeExtraDirs(extraDirs);
  const used = new Set();
  const root = workDir ? path.resolve(String(workDir)) : '';
  return dirs.map((d) => {
    const alias = safeAlias(d, used);
    const linkPath = root ? path.join(root, EXTRA_LINKS_DIRNAME, alias) : '';
    const relLink = root ? path.join(EXTRA_LINKS_DIRNAME, alias) : '';
    return {
      path: d,
      exists: pathExists(d),
      alias,
      linkPath: linkPath || null,
      linkRel: relLink ? relLink.split(path.sep).join('/') : null,
    };
  });
}

/**
 * Create/update workDir/_extra_dirs/<alias> → extraDir (junction/symlink)
 * and write workDir/.takt-extra-dirs.json manifest.
 */
function syncExtraDirLinks(extraDirs, workDir) {
  const root = workDir ? path.resolve(String(workDir)) : '';
  if (!root) {
    return { ok: false, error: '无工作目录，无法建立 _extra_dirs 映射', entries: [], linksDir: null };
  }
  try { fs.mkdirSync(root, { recursive: true }); } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), entries: [], linksDir: null };
  }
  const linksDir = path.join(root, EXTRA_LINKS_DIRNAME);
  try { fs.mkdirSync(linksDir, { recursive: true }); } catch { /* ignore */ }

  const described = describeExtraDirs(extraDirs, root);
  const keep = new Set(described.map((e) => (process.platform === 'win32' ? e.alias.toLowerCase() : e.alias)));

  // Auto-heal: drop stale aliases + broken residual junctions/symlinks under _extra_dirs
  const pruned = pruneExtraDirLinks(linksDir, keep);

  const entries = [];
  for (const e of described) {
    const row = {
      ...e,
      linked: false,
      linkType: null,
      linkError: null,
    };
    if (!e.exists) {
      // Target deleted/invalid — drop stale/broken junction so CloudCLI never sees ghosts
      if (e.linkPath) removeLinkOrEmpty(e.linkPath);
      row.linkError = '目标目录不存在（已清理失效软链）';
      entries.push(row);
      continue;
    }
    // If existing link points elsewhere or is broken, recreate
    if (e.linkPath && linkExists(e.linkPath)) {
      const cur = readLinkTarget(e.linkPath);
      const want = path.resolve(e.path);
      const same = cur && (process.platform === 'win32'
        ? String(cur).toLowerCase() === want.toLowerCase()
        : cur === want);
      const broken = isBrokenLink(e.linkPath);
      if (same && !broken && pathExists(e.linkPath)) {
        row.linked = true;
        row.linkType = 'existing';
        entries.push(row);
        continue;
      }
      removeLinkOrEmpty(e.linkPath);
    }
    const created = createDirLink(e.linkPath, e.path);
    row.linked = !!created.ok;
    row.linkType = created.type || null;
    row.linkError = created.ok ? null : (created.error || '映射失败');
    entries.push(row);
  }

  let prevManagedPaths = new Set();
  try {
    const prevManifestPath = path.join(root, EXTRA_MANIFEST);
    if (fs.existsSync(prevManifestPath)) {
      const prev = JSON.parse(fs.readFileSync(prevManifestPath, 'utf8'));
      if (prev && Array.isArray(prev.entries)) {
        for (const it of prev.entries) {
          if (it && it.path) prevManagedPaths.add(pathKey(it.path));
          if (it && it.linkPath) prevManagedPaths.add(pathKey(it.linkPath));
        }
      }
    }
  } catch { /* ignore */ }

  const manifest = {
    updatedAt: new Date().toISOString(),
    workDir: root,
    linksDir,
    note: 'CloudCLI / Claude 打开主 workDir 后，可通过 _extra_dirs/<alias> 与 .claude/settings.local.json 跨目录读写子目录。',
    entries: entries.map((e) => ({
      path: e.path,
      exists: e.exists,
      alias: e.alias,
      linkRel: e.linkRel,
      linkPath: e.linkPath,
      linked: e.linked,
      linkType: e.linkType,
      remoteHint: `_extra_dirs/${e.alias}`,
    })),
  };
  try {
    fs.writeFileSync(path.join(root, EXTRA_MANIFEST), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  } catch { /* ignore */ }

  syncClaudeProjectSettings(root, entries, prevManagedPaths);

  const linkedCount = entries.filter((e) => e.linked).length;
  return {
    ok: true,
    linksDir,
    manifestPath: path.join(root, EXTRA_MANIFEST),
    entries,
    linkedCount,
    pruned,
  };
}

function pathKey(p) {
  const s = String(p || '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/**
 * 为项目主目录写入 `.claude/settings.local.json` 的 `permissions.additionalDirectories`，
 * 使同项目下任意 Claude 对话无需额外命令即可直接读写所有关联子目录。
 */
function syncClaudeProjectSettings(mainDir, entries, prevManagedPaths = new Set()) {
  if (!mainDir) return { ok: false };
  const claudeDir = path.join(mainDir, '.claude');
  const settingsPath = path.join(claudeDir, 'settings.local.json');
  try {
    let cur = {};
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cur = parsed;
      } catch {
        // 已有配置文件损坏时不覆盖用户的其它手写内容
        return { ok: false, skipped: 'invalid-json' };
      }
    }
    const existingList = (cur.permissions && Array.isArray(cur.permissions.additionalDirectories))
      ? cur.permissions.additionalDirectories
      : [];
    const merged = [];
    const seen = new Set();
    const pushDir = (d) => {
      if (!d || typeof d !== 'string') return;
      const k = pathKey(d);
      if (seen.has(k)) return;
      seen.add(k);
      merged.push(d);
    };
    // 保留用户手工配置但移除已从子目录清单里删掉的旧托管项
    for (const d of existingList) {
      if (!d || typeof d !== 'string') continue;
      if (prevManagedPaths.has(pathKey(d))) continue;
      pushDir(d);
    }
    for (const e of (entries || [])) {
      if (!e || !e.exists) continue;
      if (e.path) pushDir(e.path);
    }
    if (!cur.permissions || typeof cur.permissions !== 'object' || Array.isArray(cur.permissions)) {
      cur.permissions = {};
    }
    if (merged.length > 0) {
      cur.permissions.additionalDirectories = merged;
    } else {
      delete cur.permissions.additionalDirectories;
    }
    if (Object.keys(cur).length === 0 || (Object.keys(cur).length === 1 && cur.permissions && Object.keys(cur.permissions).length === 0)) {
      if (!fs.existsSync(settingsPath)) return { ok: true, skipped: 'empty' };
    }
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(cur, null, 2) + '\n', 'utf8');
    return { ok: true, path: settingsPath, dirs: merged };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

/** 对多项目配置中的所有项目主目录同步 _extra_dirs 联接与 .claude/settings.local.json。 */
function syncAllProjectsLinks(prefs, defaultWorkDir) {
  const p = prefs || load();
  const projects = normalizeProjects(p.projects, p.workDir || defaultWorkDir, p.extraDirs || []);
  const activeId = p.activeProjectId || (projects[0] && projects[0].id) || 'proj_default';
  const results = [];
  let activeResult = { ok: false, entries: [], linkedCount: 0, linksDir: null };

  if (!projects.length && (p.workDir || defaultWorkDir)) {
    activeResult = syncExtraDirLinks(p.extraDirs || [], p.workDir || defaultWorkDir);
    return { active: activeResult, projects: [] };
  }

  for (const proj of projects) {
    const mainDir = proj.mainDir || (proj.id === activeId ? (p.workDir || defaultWorkDir) : '');
    if (!mainDir) {
      results.push({ id: proj.id, name: proj.name, ok: false, skipped: 'no-mainDir', entries: [] });
      continue;
    }
    const sync = syncExtraDirLinks(proj.subDirs || [], mainDir);
    results.push({ id: proj.id, name: proj.name, mainDir, ...sync });
    if (proj.id === activeId || (results.length === 1 && !activeResult.linksDir)) {
      activeResult = sync;
    }
  }
  return { active: activeResult, projects: results };
}

/**
 * Build Claude --add-dir flags.
 * Prefer local junction paths under workDir/_extra_dirs so one workDir opens all.
 * For remote sessions: remoteWorkDir/_extra_dirs/<alias> (if synced) + remoteExtraMap fallback.
 */
function resolveAddDirs(extraDirs, opts = {}) {
  const localRoot = opts.localWorkDir ? path.resolve(String(opts.localWorkDir)) : '';
  const remoteRoot = String(opts.remoteWorkDir || '').replace(/\/+$/, '');
  const forRemote = !!opts.forRemote;
  const described = describeExtraDirs(extraDirs, localRoot);
  const mapped = [];
  const remoteExtraMap = [];
  const localLinks = [];

  for (const e of described) {
    if (e.linkPath) {
      localLinks.push({
        path: e.path,
        alias: e.alias,
        linkPath: e.linkPath,
        linkRel: e.linkRel,
        exists: e.exists,
      });
    }

    if (forRemote && remoteRoot) {
      // Prefer mirror under remote workDir/_extra_dirs/<alias> (when work tree syncs)
      const remoteLink = `${remoteRoot}/_extra_dirs/${e.alias}`;
      mapped.push(remoteLink);
      remoteExtraMap.push({
        local: e.path,
        localLink: e.linkPath,
        remote: remoteLink,
        alias: e.alias,
      });
      // Also keep original if already under remote root mapping from local work
      if (localRoot) {
        const rel = path.relative(localRoot, e.path);
        const inside = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
        if (inside) {
          const unixRel = String(rel).split(path.sep).join('/');
          mapped.push(`${remoteRoot}/${unixRel}`);
        }
      }
    } else {
      // Local Claude / CloudCLI: add both junction and original absolute path
      if (e.linkPath) mapped.push(e.linkPath);
      mapped.push(e.path);
    }
  }

  const uniq = [];
  const seen = new Set();
  for (const m of mapped) {
    const k = process.platform === 'win32' && !String(m).startsWith('/')
      ? String(m).toLowerCase()
      : String(m);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    uniq.push(m);
  }

  const flags = [];
  for (const m of uniq) flags.push('--add-dir', m);
  const shell = uniq.map((m) => `--add-dir ${shellQuote(m)}`).join(' ');

  return {
    dirs: uniq,
    localDirs: described.map((e) => e.path),
    entries: described,
    localLinks,
    remoteExtraMap,
    flags,
    shell,
  };
}

function safeToolId(raw, fallback = 'tool') {
  const cleaned = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned.slice(0, 32) || fallback;
}

function normalizeToolExe(raw) {
  const s = stripPathQuotes(raw);
  if (!s) return '';
  if (looksAbsolute(s)) return normalizeOnePath(s) || s;
  return s;
}

function normalizeLocalTools(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawScheme = String(src.activeScheme || '').trim();
  const activeScheme = (rawScheme === 'A' || rawScheme === 'B' || rawScheme === 'none') ? rawScheme : 'A';
  const godotBin = normalizeToolExe(src.godotBin || src.godot || '');
  const blenderBin = normalizeToolExe(src.blenderBin || src.blender || '');
  const list = Array.isArray(src.customTools) ? src.customTools : [];
  const customTools = [];
  const seen = new Set();
  for (let i = 0; i < list.length && customTools.length < 20; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object') continue;
    const exe = normalizeToolExe(item.exe || item.path || '');
    const name = String(item.name || '').trim().slice(0, 40);
    if (!exe && !name) continue;
    let id = safeToolId(item.id || name || `tool_${i + 1}`, `tool_${i + 1}`);
    let n = 2;
    while (seen.has(id)) id = `${safeToolId(item.id || name, 'tool')}_${n++}`;
    seen.add(id);
    customTools.push({
      id,
      name: name || path.basename(exe, path.extname(exe)) || id,
      exe,
      description: String(item.description || '').trim().slice(0, 120),
    });
  }
  return {
    activeScheme,
    godotBin,
    blenderBin,
    customTools,
    sshBridge: normalizeSshBridge(src.sshBridge),
  };
}

function fileExistsSync(p) {
  if (!p) return false;
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function describeLocalTools(raw) {
  const lt = normalizeLocalTools(raw);
  return {
    activeScheme: lt.activeScheme,
    godotBin: lt.godotBin,
    godotExists: fileExistsSync(lt.godotBin),
    blenderBin: lt.blenderBin,
    blenderExists: fileExistsSync(lt.blenderBin),
    customTools: lt.customTools.map((t) => ({
      ...t,
      exists: fileExistsSync(t.exe),
    })),
    sshBridge: lt.sshBridge,
  };
}

/** 轻量秒级探测本机已安装的 Godot 与 Blender 可执行文件（不深度递归工程盘）。 */
function detectLocalTools() {
  const found = { godotBin: '', blenderBin: '', candidates: { godot: [], blender: [] } };
  const addCand = (kind, p) => {
    if (!p) return;
    const norm = normalizeOnePath(p) || p;
    if (!fileExistsSync(norm)) return;
    const arr = found.candidates[kind];
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (!arr.some((x) => (process.platform === 'win32' ? x.toLowerCase() : x) === key)) {
      arr.push(norm);
    }
  };

  // 1. Check PATH
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    if (process.platform === 'win32') {
      for (const name of ['godot_console.exe', 'godot4_console.exe', 'godot.exe', 'godot4.exe']) {
        addCand('godot', path.join(dir, name));
      }
      addCand('blender', path.join(dir, 'blender.exe'));
    } else {
      for (const name of ['godot', 'godot4']) addCand('godot', path.join(dir, name));
      addCand('blender', path.join(dir, 'blender'));
    }
  }

  // 2. Check common installation folders (1-2 levels only, fast)
  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles || 'C:\\Program Files',
      process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : '',
      process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Desktop') : '',
      process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Downloads') : '',
      'C:\\Tools',
      'D:\\Tools',
      'C:\\Godot',
      'D:\\Godot',
      'C:\\Projects\\Godot',
      'D:\\Projects\\Godot',
    ].filter(Boolean);

    // Blender Foundation/Blender X.Y/blender.exe
    for (const root of [process.env.ProgramFiles || 'C:\\Program Files', 'D:\\Program Files', 'D:\\Tools', 'C:\\Tools']) {
      const bf = path.join(root, 'Blender Foundation');
      try {
        if (fs.existsSync(bf)) {
          const subs = fs.readdirSync(bf, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name)
            .sort()
            .reverse();
          for (const sub of subs) {
            addCand('blender', path.join(bf, sub, 'blender.exe'));
          }
        }
      } catch { /* ignore */ }
    }

    // Godot shallow scan (top-level + 1 sublevel)
    const scanGodotDir = (dir, depth) => {
      try {
        if (!fs.existsSync(dir)) return;
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          if (e.isFile() && /^godot.*\.exe$/i.test(e.name)) {
            addCand('godot', path.join(dir, e.name));
          } else if (depth > 0 && e.isDirectory() && /godot|engine|bin|tools/i.test(e.name)) {
            scanGodotDir(path.join(dir, e.name), depth - 1);
          }
        }
      } catch { /* ignore */ }
    };
    for (const r of roots) {
      scanGodotDir(r, 1);
    }
  } else if (process.platform === 'darwin') {
    addCand('blender', '/Applications/Blender.app/Contents/MacOS/Blender');
    addCand('godot', '/Applications/Godot.app/Contents/MacOS/Godot');
  }

  // Prefer console exe for Godot on Windows so headless logs return cleanly
  const godotSorted = found.candidates.godot.slice().sort((a, b) => {
    const ac = /console\.exe$/i.test(a) ? 0 : 1;
    const bc = /console\.exe$/i.test(b) ? 0 : 1;
    if (ac !== bc) return ac - bc;
    return b.localeCompare(a);
  });
  found.candidates.godot = godotSorted;
  found.godotBin = godotSorted[0] || '';
  found.blenderBin = found.candidates.blender[0] || '';
  return found;
}

function load() {
  const out = defaults();
  try {
    if (fs.existsSync(PREFS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.workDir === 'string') out.workDir = stripPathQuotes(raw.workDir);
        if (typeof raw.chatsDir === 'string') out.chatsDir = stripPathQuotes(raw.chatsDir);
        if (Array.isArray(raw.extraDirs)) out.extraDirs = normalizeExtraDirs(raw.extraDirs);
        if (typeof raw.activeProjectId === 'string') out.activeProjectId = safeProjectId(raw.activeProjectId);
        if (Array.isArray(raw.projects)) out.projects = normalizeProjects(raw.projects, out.workDir, out.extraDirs);
        if (raw.localTools && typeof raw.localTools === 'object') out.localTools = normalizeLocalTools(raw.localTools);
        if (raw.cloudcliRemoteAccess && typeof raw.cloudcliRemoteAccess === 'object') {
          out.cloudcliRemoteAccess = normalizeCloudcliRemoteAccess(raw.cloudcliRemoteAccess);
        }
        if (raw.vpsDirectAccess && typeof raw.vpsDirectAccess === 'object') {
          try {
            const vpd = require('./vps-public-direct');
            out.vpsDirectAccess = vpd.normalizeVpsDirectAccess(raw.vpsDirectAccess);
          } catch {
            out.vpsDirectAccess = {
              enabled: raw.vpsDirectAccess.enabled === true,
              port: Number(raw.vpsDirectAccess.port) || 31443,
              acked: raw.vpsDirectAccess.acked === true,
            };
          }
        }
        if (raw.aionuiRemoteAccess && typeof raw.aionuiRemoteAccess === 'object') {
          try {
            const ara = require('./aionui-remote-access');
            out.aionuiRemoteAccess = ara.normalizeAionUiRemoteAccess(raw.aionuiRemoteAccess);
          } catch {
            out.aionuiRemoteAccess = {
              enabled: raw.aionuiRemoteAccess.enabled === true,
              port: Number(raw.aionuiRemoteAccess.port) || 24443,
              localPort: Number(raw.aionuiRemoteAccess.localPort) || 25808,
              domain: String(raw.aionuiRemoteAccess.domain || ''),
              tunnelUser: String(raw.aionuiRemoteAccess.tunnelUser || 'aiontunnel'),
              keyPath: String(raw.aionuiRemoteAccess.keyPath || ''),
              acked: raw.aionuiRemoteAccess.acked === true,
            };
          }
        }
        if (raw.aionuiPatchFeatures && typeof raw.aionuiPatchFeatures === 'object') {
          try {
            const amp = require('./aionui-media-patch');
            out.aionuiPatchFeatures = amp.normalizePatchFeatures(raw.aionuiPatchFeatures);
          } catch {
            out.aionuiPatchFeatures = { ...out.aionuiPatchFeatures, ...raw.aionuiPatchFeatures };
          }
        }
        if (raw.locale != null) out.locale = normalizeLocale(raw.locale);
        if (raw.closeAction != null) out.closeAction = normalizeCloseAction(raw.closeAction);
        if (raw.claudeModels && typeof raw.claudeModels === 'object') {
          out.claudeModels = normalizeClaudeModels(raw.claudeModels);
        }
        if (raw.workbenchMode != null) out.workbenchMode = normalizeWorkbenchMode(raw.workbenchMode);
        if (Object.prototype.hasOwnProperty.call(raw, 'modules')) {
          out.modules = normalizeModules(raw.modules, {
            workbenchMode: out.workbenchMode,
            cloudcliRemoteAccess: out.cloudcliRemoteAccess,
          });
        } else {
          // No modules on disk → migrate from legacy workbenchMode / remote-access.
          out.modules = normalizeModules(null, {
            workbenchMode: out.workbenchMode,
            cloudcliRemoteAccess: out.cloudcliRemoteAccess,
          });
        }
        if (Object.prototype.hasOwnProperty.call(raw, 'fridayAutoStartTunnel')) {
          out.fridayAutoStartTunnel = raw.fridayAutoStartTunnel === true;
        }
        if (raw.fridayOpenMode != null) out.fridayOpenMode = normalizeFridayOpenMode(raw.fridayOpenMode);
        if (typeof raw.fridayExePath === 'string') out.fridayExePath = normalizeFridayExePath(raw.fridayExePath);
        if (raw.updatedAt) out.updatedAt = raw.updatedAt;
      }
    }
  } catch {
    /* keep defaults */
  }
  out.locale = normalizeLocale(out.locale);
  out.closeAction = normalizeCloseAction(out.closeAction);
  out.claudeModels = normalizeClaudeModels(out.claudeModels);
  out.workbenchMode = normalizeWorkbenchMode(out.workbenchMode);
  out.modules = normalizeModules(out.modules, {
    workbenchMode: out.workbenchMode,
    cloudcliRemoteAccess: out.cloudcliRemoteAccess,
  });
  // Keep legacy enum aligned with modules without forcing modules back on.
  out.workbenchMode = deriveLegacyWorkbenchMode(out.modules, out.workbenchMode);
  out.fridayAutoStartTunnel = out.fridayAutoStartTunnel === true;
  out.fridayOpenMode = normalizeFridayOpenMode(out.fridayOpenMode);
  out.fridayExePath = normalizeFridayExePath(out.fridayExePath);
  if (!out.projects.length && (out.workDir || out.extraDirs.length)) {
    out.projects = normalizeProjects([], out.workDir, out.extraDirs);
  }
  if (out.projects.length) {
    const active = out.projects.find((p) => p.id === out.activeProjectId) || out.projects[0];
    out.activeProjectId = active.id;
    if (active.mainDir) out.workDir = active.mainDir;
    out.extraDirs = normalizeExtraDirs(active.subDirs || []);
  }
  return out;
}

function save(partial) {
  const cur = load();
  if (partial && typeof partial.chatsDir === 'string') {
    cur.chatsDir = stripPathQuotes(partial.chatsDir);
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'localTools') && partial.localTools && typeof partial.localTools === 'object') {
    const prevLt = cur.localTools || {};
    const nextLt = partial.localTools;
    cur.localTools = normalizeLocalTools({
      ...prevLt,
      ...nextLt,
      sshBridge: {
        ...(prevLt.sshBridge || normalizeSshBridge({})),
        ...(nextLt.sshBridge && typeof nextLt.sshBridge === 'object' ? nextLt.sshBridge : {}),
      },
    });
  }
  const hasModulesPatch = partial && Object.prototype.hasOwnProperty.call(partial, 'modules');
  const hasWorkbenchPatch = partial && Object.prototype.hasOwnProperty.call(partial, 'workbenchMode');
  const hasRemoteAccessPatch = partial
    && Object.prototype.hasOwnProperty.call(partial, 'cloudcliRemoteAccess')
    && partial.cloudcliRemoteAccess
    && typeof partial.cloudcliRemoteAccess === 'object';

  if (hasRemoteAccessPatch) {
    cur.cloudcliRemoteAccess = normalizeCloudcliRemoteAccess({
      ...(cur.cloudcliRemoteAccess || {}),
      ...partial.cloudcliRemoteAccess,
    });
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'vpsDirectAccess') && partial.vpsDirectAccess && typeof partial.vpsDirectAccess === 'object') {
    try {
      const vpd = require('./vps-public-direct');
      cur.vpsDirectAccess = vpd.normalizeVpsDirectAccess({
        ...(cur.vpsDirectAccess || {}),
        ...partial.vpsDirectAccess,
      });
    } catch {
      cur.vpsDirectAccess = {
        enabled: partial.vpsDirectAccess.enabled === true,
        port: Number(partial.vpsDirectAccess.port) || 31443,
        acked: partial.vpsDirectAccess.acked === true,
      };
    }
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'aionuiRemoteAccess') && partial.aionuiRemoteAccess && typeof partial.aionuiRemoteAccess === 'object') {
    try {
      const ara = require('./aionui-remote-access');
      cur.aionuiRemoteAccess = ara.normalizeAionUiRemoteAccess({
        ...(cur.aionuiRemoteAccess || {}),
        ...partial.aionuiRemoteAccess,
      });
    } catch {
      cur.aionuiRemoteAccess = {
        enabled: partial.aionuiRemoteAccess.enabled === true,
        port: Number(partial.aionuiRemoteAccess.port) || 24443,
        localPort: Number(partial.aionuiRemoteAccess.localPort) || 25808,
        domain: String(partial.aionuiRemoteAccess.domain || ''),
        tunnelUser: String(partial.aionuiRemoteAccess.tunnelUser || 'aiontunnel'),
        keyPath: String(partial.aionuiRemoteAccess.keyPath || ''),
        acked: partial.aionuiRemoteAccess.acked === true,
      };
    }
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'aionuiPatchFeatures') && partial.aionuiPatchFeatures && typeof partial.aionuiPatchFeatures === 'object') {
    try {
      const amp = require('./aionui-media-patch');
      cur.aionuiPatchFeatures = amp.normalizePatchFeatures({
        ...(cur.aionuiPatchFeatures || {}),
        ...partial.aionuiPatchFeatures,
      });
    } catch {
      cur.aionuiPatchFeatures = { ...(cur.aionuiPatchFeatures || {}), ...partial.aionuiPatchFeatures };
    }
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'locale')) {
    cur.locale = normalizeLocale(partial.locale);
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'closeAction')) {
    cur.closeAction = normalizeCloseAction(partial.closeAction);
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'claudeModels') && partial.claudeModels && typeof partial.claudeModels === 'object') {
    cur.claudeModels = normalizeClaudeModels({
      ...(cur.claudeModels || {}),
      ...partial.claudeModels,
    });
  }
  if (hasWorkbenchPatch) {
    cur.workbenchMode = normalizeWorkbenchMode(partial.workbenchMode);
  }
  if (hasModulesPatch) {
    cur.modules = normalizeModules(partial.modules, {
      workbenchMode: cur.workbenchMode,
      cloudcliRemoteAccess: cur.cloudcliRemoteAccess,
    });
  }
  // Bidirectional sync: modules ↔ workbenchMode ↔ remote-access
  // When both modules + workbenchMode are patched, modules wins (toggleModule sends both).
  if (hasModulesPatch) {
    cur.workbenchMode = deriveLegacyWorkbenchMode(cur.modules, cur.workbenchMode);
    const raOn = !!(cur.modules['remote-access'] && cur.modules['remote-access'].enabled);
    cur.cloudcliRemoteAccess = normalizeCloudcliRemoteAccess({
      ...(cur.cloudcliRemoteAccess || {}),
      enabled: raOn,
    });
  } else if (hasWorkbenchPatch) {
    const mode = cur.workbenchMode;
    const nextMods = normalizeModules(cur.modules, {
      workbenchMode: mode,
      cloudcliRemoteAccess: cur.cloudcliRemoteAccess,
    });
    if (mode === 'friday') {
      nextMods.cloudcli = { enabled: false };
      nextMods.friday = { enabled: true };
    } else if (mode === 'both') {
      nextMods.cloudcli = { enabled: true };
      nextMods.friday = { enabled: true };
    } else {
      nextMods.cloudcli = { enabled: true };
      nextMods.friday = { enabled: false };
    }
    cur.modules = nextMods;
  }
  if (hasRemoteAccessPatch && !hasModulesPatch) {
    const nextMods = normalizeModules(cur.modules, {
      workbenchMode: cur.workbenchMode,
      cloudcliRemoteAccess: cur.cloudcliRemoteAccess,
    });
    nextMods['remote-access'] = { enabled: cur.cloudcliRemoteAccess.enabled === true };
    cur.modules = nextMods;
    // Keep workbenchMode aligned after remote-access-only edits.
    cur.workbenchMode = deriveLegacyWorkbenchMode(cur.modules, cur.workbenchMode);
  }
  // Final normalize pass so persisted shape is always catalog-complete.
  cur.modules = normalizeModules(cur.modules, {
    workbenchMode: cur.workbenchMode,
    cloudcliRemoteAccess: cur.cloudcliRemoteAccess,
  });
  if (hasModulesPatch || (!hasWorkbenchPatch && hasRemoteAccessPatch)) {
    cur.workbenchMode = deriveLegacyWorkbenchMode(cur.modules, cur.workbenchMode);
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'fridayAutoStartTunnel')) {
    cur.fridayAutoStartTunnel = partial.fridayAutoStartTunnel === true;
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'fridayOpenMode')) {
    cur.fridayOpenMode = normalizeFridayOpenMode(partial.fridayOpenMode);
  }
  if (partial && Object.prototype.hasOwnProperty.call(partial, 'fridayExePath')) {
    cur.fridayExePath = normalizeFridayExePath(partial.fridayExePath);
  }

  const hasProjectsField = partial && Object.prototype.hasOwnProperty.call(partial, 'projects') && Array.isArray(partial.projects);
  const hasActiveField = partial && typeof partial.activeProjectId === 'string' && partial.activeProjectId.trim();
  const hasLegacyWork = partial && typeof partial.workDir === 'string';
  const hasLegacyExtra = partial && Object.prototype.hasOwnProperty.call(partial, 'extraDirs');

  if (hasProjectsField) {
    cur.projects = normalizeProjects(partial.projects, cur.workDir, cur.extraDirs);
    if (!cur.projects.length) {
      cur.projects = [{
        id: 'proj_default',
        name: (cur.workDir ? path.basename(cur.workDir) : '') || '默认项目',
        mainDir: cur.workDir || '',
        remoteDir: '',
        subDirs: [],
      }];
    }
  }
  if (hasActiveField) {
    cur.activeProjectId = safeProjectId(partial.activeProjectId);
  }

  if (hasProjectsField || hasActiveField) {
    let active = cur.projects.find((p) => p.id === cur.activeProjectId);
    if (!active && cur.projects.length) {
      active = cur.projects[0];
      cur.activeProjectId = active.id;
    }
    if (active) {
      if (hasLegacyWork && stripPathQuotes(partial.workDir)) active.mainDir = normalizeOnePath(partial.workDir) || stripPathQuotes(partial.workDir);
      if (hasLegacyExtra) active.subDirs = normalizeExtraDirs(partial.extraDirs);
      cur.workDir = active.mainDir || '';
      cur.extraDirs = normalizeExtraDirs(active.subDirs || []);
    }
  } else if (hasLegacyWork || hasLegacyExtra) {
    if (hasLegacyWork) cur.workDir = stripPathQuotes(partial.workDir);
    if (hasLegacyExtra) cur.extraDirs = normalizeExtraDirs(partial.extraDirs);
    if (!cur.projects.length) {
      cur.projects = normalizeProjects([], cur.workDir, cur.extraDirs);
    }
    let active = cur.projects.find((p) => p.id === cur.activeProjectId) || cur.projects[0];
    if (active) {
      if (hasLegacyWork) active.mainDir = cur.workDir;
      if (hasLegacyExtra) active.subDirs = normalizeExtraDirs(cur.extraDirs);
      cur.activeProjectId = active.id;
    }
  }

  cur.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(PREFS_FILE), { recursive: true });
  fs.writeFileSync(PREFS_FILE, JSON.stringify(cur, null, 2) + '\n', 'utf8');
  return cur;
}

module.exports = {
  PREFS_FILE,
  EXTRA_LINKS_DIRNAME,
  EXTRA_MANIFEST,
  load,
  save,
  defaults,
  stripPathQuotes,
  normalizeOnePath,
  normalizeExtraDirs,
  normalizeProjects,
  normalizeLocalTools,
  normalizeSshBridge,
  normalizeCloudcliRemoteAccess,
  normalizeLocale,
  normalizeCloseAction,
  normalizeClaudeModels,
  normalizeWorkbenchMode,
  normalizeFridayOpenMode,
  normalizeFridayExePath,
  normalizeModules,
  deriveLegacyWorkbenchMode,
  MODULE_CATALOG,
  WORKBENCH_MODES,
  FRIDAY_OPEN_MODES,
  CLOSE_ACTIONS,
  describeLocalTools,
  detectLocalTools,
  describeExtraDirs,
  syncExtraDirLinks,
  syncClaudeProjectSettings,
  syncAllProjectsLinks,
  pruneExtraDirLinks,
  isBrokenLink,
  resolveAddDirs,
  looksAbsolute,
  shellQuote,
};
