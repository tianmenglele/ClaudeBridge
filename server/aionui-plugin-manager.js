'use strict';
/**
 * AionUi Bridge Plugin Manager — embedded installer/updater/loader for ClaudeBridge.
 *
 * Supports installing the standalone `aionui-bridge-plugin` package from:
 * - local directory (e.g. sibling checkout or user-specified folder)
 * - GitHub Release tarball (strict HTTPS + allowlisted hosts + zip-slip guard)
 * - auto (prefers local sibling checkout when present, else GitHub Release)
 *
 * Safety invariants:
 * - Zero crash when plugin is missing or disabled (graceful 503 contract).
 * - Atomic staging swap with rollback backup; never deletes user config/history JSON.
 * - Never deletes sibling dev checkouts on uninstall (only managed install dir).
 * - Validates manifest.json id/version/entry and refuses symlinks / path traversal.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { spawnSync } = require('node:child_process');
const {
  isPathInside,
  readJsonSafe,
  clearRequireCacheUnder,
} = require('./plugin-host');

const PLUGIN_ID = 'aionui-bridge-plugin';
const DEFAULT_GITHUB_REPO = String(process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_REPO || 'tianmenglele/aionui-bridge-plugin').trim();
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const COPY_SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db']);
const SAFE_REPO_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const SAFE_TAG_RE = /^[A-Za-z0-9._+-]{1,80}$/;

function isSafeGithubRepo(repo) {
  if (!SAFE_REPO_RE.test(repo)) return false;
  const [owner, name] = repo.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') return false;
  if (repo.includes('..')) return false;
  return true;
}

function defaultConfig() {
  try { return require('../config'); } catch { return {}; }
}

function defaultUiPrefs() {
  try { return require('./ui-prefs'); } catch { return null; }
}

function validateManifest(pluginDir) {
  const manifestPath = path.join(pluginDir, 'manifest.json');
  const manifest = readJsonSafe(manifestPath, null);
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, error: 'missing_or_invalid_manifest' };
  }
  if (manifest.id !== PLUGIN_ID) {
    return { ok: false, error: `unexpected_plugin_id:${String(manifest.id || '')}` };
  }
  const version = String(manifest.version || '').trim();
  if (!version) return { ok: false, error: 'missing_manifest_version' };
  const entry = String(manifest.entry || 'index.js').trim();
  const entryPath = path.resolve(pluginDir, entry);
  if (!isPathInside(pluginDir, entryPath) || !fs.existsSync(entryPath)) {
    return { ok: false, error: 'missing_manifest_entry' };
  }
  return { ok: true, manifest, entryPath };
}

const FRESHNESS_FILES = [
  'manifest.json',
  'index.js',
  'public/aionui-team-roles.js',
  'server/aionui-media-patch.js',
];

function pluginDirFreshnessMs(dir) {
  if (!dir) return 0;
  let maxMs = 0;
  for (const rel of FRESHNESS_FILES) {
    try {
      const st = fs.statSync(path.join(dir, rel));
      if (st && typeof st.mtimeMs === 'number' && st.mtimeMs > maxMs) {
        maxMs = st.mtimeMs;
      }
    } catch { /* ignore */ }
  }
  return maxMs;
}

function compareSemver(a, b) {
  const parse = (v) => String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((seg) => {
      const n = parseInt(seg, 10);
      return Number.isFinite(n) ? n : 0;
    });
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function copyTreeSafe(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (COPY_SKIP_NAMES.has(ent.name)) continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    const lstat = fs.lstatSync(srcPath);
    if (lstat.isSymbolicLink()) continue;
    if (lstat.isDirectory()) {
      copyTreeSafe(srcPath, dstPath);
    } else if (lstat.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function removeDirQuiet(dirPath) {
  try {
    if (dirPath && fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch { /* ignore */ }
}

function assertAllowedHttpsUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('invalid_download_url'); }
  if (u.protocol !== 'https:') throw new Error('download_requires_https');
  if (!ALLOWED_DOWNLOAD_HOSTS.has(u.hostname.toLowerCase())) {
    throw new Error(`download_host_not_allowed:${u.hostname}`);
  }
  return u;
}

function httpsGetBuffer(rawUrl, { headers = {}, redirectsLeft = 5, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = assertAllowedHttpsUrl(rawUrl); } catch (e) { reject(e); return; }
    const req = https.get(parsed, {
      headers: {
        'User-Agent': 'ClaudeBridge-PluginManager/1.1',
        ...headers,
      },
      timeout: timeoutMs,
    }, (res) => {
      const code = Number(res.statusCode || 0);
      if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error('too_many_redirects'));
          return;
        }
        const nextUrl = new URL(res.headers.location, parsed).toString();
        httpsGetBuffer(nextUrl, { headers, redirectsLeft: redirectsLeft - 1, timeoutMs }).then(resolve, reject);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        reject(new Error(`http_error_${code}`));
        return;
      }
      const chunks = [];
      let total = 0;
      const MAX_BYTES = 50 * 1024 * 1024;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_BYTES) {
          req.destroy(new Error('download_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('download_timeout')));
    req.on('error', reject);
  });
}

function assertSafeArchiveEntries(tarFilePath) {
  const listRes = spawnSync('tar', ['-tzf', tarFilePath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (listRes.status !== 0) {
    throw new Error(`tar_list_failed:${String(listRes.stderr || listRes.error || '').trim().slice(0, 160)}`);
  }
  const lines = String(listRes.stdout || '').split(/\r?\n/).filter(Boolean);
  if (!lines.length) throw new Error('archive_empty');
  for (const entry of lines) {
    const norm = entry.replace(/\\/g, '/');
    if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
      throw new Error(`archive_unsafe_absolute_path:${norm.slice(0, 80)}`);
    }
    const segs = norm.split('/');
    if (segs.includes('..')) {
      throw new Error(`archive_unsafe_traversal:${norm.slice(0, 80)}`);
    }
  }
  // Refuse symlinks or hardlinks in archive verbose listing.
  const verbRes = spawnSync('tar', ['-tvzf', tarFilePath], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (verbRes.status === 0) {
    for (const line of String(verbRes.stdout || '').split(/\r?\n/)) {
      if (!line) continue;
      if (line[0] === 'l' || line[0] === 'h') {
        throw new Error('archive_symlink_rejected');
      }
    }
  }
}

function extractTarballSafe(tarFilePath, targetDir) {
  assertSafeArchiveEntries(tarFilePath);
  fs.mkdirSync(targetDir, { recursive: true });
  const extRes = spawnSync('tar', ['-xzf', tarFilePath, '-C', targetDir], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  if (extRes.status !== 0) {
    throw new Error(`tar_extract_failed:${String(extRes.stderr || extRes.error || '').trim().slice(0, 160)}`);
  }
  // GitHub tarballs wrap contents in a single top-level `<repo>-<ref>/` directory.
  if (fs.existsSync(path.join(targetDir, 'manifest.json'))) return targetDir;
  const kids = fs.readdirSync(targetDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (kids.length === 1) {
    const inner = path.join(targetDir, kids[0].name);
    if (fs.existsSync(path.join(inner, 'manifest.json'))) return inner;
  }
  return targetDir;
}

function createAionUiPluginManager(opts = {}) {
  const cfgObj = opts.cfg || defaultConfig();
  const resolveDataHome = typeof opts.resolveDataHome === 'function'
    ? opts.resolveDataHome
    : () => (typeof cfgObj.resolveDataHome === 'function' ? cfgObj.resolveDataHome() : path.join(os.homedir(), '.claudebridge'));
  const repoRoot = opts.repoRoot
    ? path.resolve(opts.repoRoot)
    : (cfgObj.REPO_ROOT ? path.resolve(cfgObj.REPO_ROOT) : path.resolve(__dirname, '..'));
  const bundledDir = opts.bundledDir !== undefined
    ? (opts.bundledDir ? path.resolve(opts.bundledDir) : '')
    : path.resolve(repoRoot, 'plugins', PLUGIN_ID);
  const siblingDir = opts.siblingDir !== undefined
    ? (opts.siblingDir ? path.resolve(opts.siblingDir) : '')
    : path.resolve(repoRoot, '..', PLUGIN_ID);
  const prefsApi = opts.uiPrefs || defaultUiPrefs();
  const fetchBuffer = typeof opts.fetchBuffer === 'function' ? opts.fetchBuffer : httpsGetBuffer;
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  let hostCtx = opts.hostCtx || {};
  let loaded = null; // { activeDir, version, instance, key }
  let lastLoadError = null;

  function pluginsBaseDir() {
    return path.join(resolveDataHome(), 'plugins');
  }

  function managedDir() {
    return path.join(pluginsBaseDir(), PLUGIN_ID);
  }

  function loadMeta() {
    try {
      const prefs = prefsApi && typeof prefsApi.load === 'function' ? prefsApi.load() : {};
      const entry = prefs && prefs.plugins && prefs.plugins.aionui;
      return entry && typeof entry === 'object' ? { ...entry } : {};
    } catch {
      return {};
    }
  }

  function saveMeta(patch) {
    if (!prefsApi || typeof prefsApi.save !== 'function') return;
    try {
      const prefs = typeof prefsApi.load === 'function' ? prefsApi.load() : {};
      const curPlugins = (prefs && prefs.plugins && typeof prefs.plugins === 'object') ? { ...prefs.plugins } : {};
      const curAion = (curPlugins.aionui && typeof curPlugins.aionui === 'object') ? { ...curPlugins.aionui } : {};
      curPlugins.aionui = { ...curAion, ...patch };
      prefsApi.save({ plugins: curPlugins });
    } catch { /* ignore */ }
  }

  function envExplicitDir() {
    if (opts.envDir !== undefined) return opts.envDir ? path.resolve(String(opts.envDir)) : '';
    const raw = String(process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_DIR || '').trim();
    return raw ? path.resolve(raw) : '';
  }

  function isEnvDisabled() {
    if (typeof opts.envDisabled === 'boolean') return opts.envDisabled;
    return process.env.CLAUDEBRIDGE_DISABLE_AIONUI_PLUGIN === '1';
  }

  function resolveCandidate() {
    if (isEnvDisabled()) return { activeDir: '', source: 'env_disabled', validation: null };
    const envDir = envExplicitDir();
    if (envDir) {
      const v = validateManifest(envDir);
      if (v.ok) return { activeDir: envDir, source: 'env', validation: v };
      return { activeDir: '', source: 'env_invalid', validation: v };
    }
    const meta = loadMeta();
    if (meta.uninstalled === true) {
      return { activeDir: '', source: 'none', validation: null };
    }
    const managed = managedDir();
    const managedVal = fs.existsSync(managed) ? validateManifest(managed) : null;
    const bundledVal = (bundledDir && fs.existsSync(bundledDir)) ? validateManifest(bundledDir) : null;
    if (managedVal && managedVal.ok) {
      if (bundledVal && bundledVal.ok && meta.source !== 'github') {
        const bundledVer = String(bundledVal.manifest.version || '');
        const managedVer = String(managedVal.manifest.version || '');
        const cmp = compareSemver(bundledVer, managedVer);
        const vanishedRelease = Boolean(
          meta.localSourcePath
          && /[\\/]releases[\\/]/i.test(meta.localSourcePath)
          && !fs.existsSync(meta.localSourcePath)
        );
        if (
          cmp > 0
          || (cmp === 0 && (pluginDirFreshnessMs(bundledDir) > pluginDirFreshnessMs(managed) + 1000 || vanishedRelease))
        ) {
          return { activeDir: bundledDir, source: 'bundled', validation: bundledVal };
        }
      }
      return { activeDir: managed, source: meta.source || 'managed', validation: managedVal };
    }
    if (bundledVal && bundledVal.ok) {
      return { activeDir: bundledDir, source: 'bundled', validation: bundledVal };
    }
    if (siblingDir && fs.existsSync(siblingDir)) {
      const v = validateManifest(siblingDir);
      if (v.ok) return { activeDir: siblingDir, source: 'sibling', validation: v };
    }
    return { activeDir: '', source: 'none', validation: null };
  }

  function getStatus() {
    const meta = loadMeta();
    const cand = resolveCandidate();
    const bundledVal = (bundledDir && fs.existsSync(bundledDir)) ? validateManifest(bundledDir) : null;
    const hasBundled = Boolean(bundledVal && bundledVal.ok);
    const bundledManifest = hasBundled ? bundledVal.manifest : null;
    const siblingVal = (siblingDir && fs.existsSync(siblingDir)) ? validateManifest(siblingDir) : null;
    const hasSibling = Boolean(siblingVal && siblingVal.ok);
    const siblingManifest = hasSibling ? siblingVal.manifest : null;
    const installed = Boolean(cand.activeDir && cand.validation && cand.validation.ok);
    const enabled = installed ? (meta.enabled !== false && !isEnvDisabled()) : false;
    const manifest = installed ? cand.validation.manifest : null;
    let state = 'not_installed';
    if (isEnvDisabled()) state = 'disabled_by_env';
    else if (installed && !enabled) state = 'disabled';
    else if (installed && lastLoadError) state = 'load_error';
    else if (installed && enabled) state = 'active';
    return {
      ok: true,
      pluginId: PLUGIN_ID,
      installed,
      enabled,
      state,
      source: cand.source,
      version: manifest ? String(manifest.version || '') : '',
      minHostVersion: manifest ? String(manifest.minHostVersion || '') : '',
      activeDir: installed ? cand.activeDir : '',
      managedDir: managedDir(),
      bundledDir: hasBundled ? bundledDir : '',
      hasBundled,
      bundledVersion: bundledManifest ? String(bundledManifest.version || '') : '',
      siblingDir: hasSibling ? siblingDir : '',
      hasSibling,
      siblingVersion: siblingManifest ? String(siblingManifest.version || '') : '',
      githubRepo: meta.githubRepo || DEFAULT_GITHUB_REPO,
      githubTag: meta.githubTag || '',
      localSourcePath: meta.localSourcePath || '',
      installedAt: meta.installedAt || '',
      featuresCount: manifest && Array.isArray(manifest.features) ? manifest.features.length : 0,
      manifest,
      loadError: lastLoadError,
    };
  }

  function setHostContext(ctx) {
    hostCtx = ctx && typeof ctx === 'object' ? ctx : {};
    if (loaded && loaded.instance && typeof loaded.instance.updateHostContext === 'function') {
      try { loaded.instance.updateHostContext(hostCtx); } catch { /* ignore */ }
    }
  }

  function unloadPluginInstance() {
    if (loaded && loaded.instance && typeof loaded.instance.stopShutdownHooks === 'function') {
      try { loaded.instance.stopShutdownHooks(); } catch { /* ignore */ }
    }
    if (loaded && loaded.activeDir) {
      try { clearRequireCacheUnder(loaded.activeDir); } catch { /* ignore */ }
    }
    loaded = null;
  }

  function getLoadedPlugin() {
    const st = getStatus();
    if (!st.installed || !st.enabled) {
      if (loaded) unloadPluginInstance();
      return null;
    }
    const key = `${st.activeDir}|${st.version}`;
    if (loaded && loaded.key === key && loaded.instance) {
      return loaded.instance;
    }
    unloadPluginInstance();
    try {
      const v = validateManifest(st.activeDir);
      if (!v.ok) {
        lastLoadError = v.error;
        return null;
      }
      const mod = require(v.entryPath);
      const instance = typeof mod === 'function'
        ? mod(hostCtx)
        : (mod && typeof mod.createPlugin === 'function' ? mod.createPlugin(hostCtx) : mod);
      if (!instance || typeof instance !== 'object') {
        lastLoadError = 'invalid_plugin_export';
        return null;
      }
      lastLoadError = null;
      loaded = { activeDir: st.activeDir, version: st.version, instance, key };
      return instance;
    } catch (err) {
      lastLoadError = err && err.message ? String(err.message) : String(err);
      log(`[plugin-manager] failed to load ${PLUGIN_ID}: ${lastLoadError}`);
      return null;
    }
  }

  function getUnavailableReason() {
    const st = getStatus();
    if (st.state === 'active') return null;
    if (st.state === 'disabled' || st.state === 'disabled_by_env') return 'disabled';
    if (st.state === 'load_error') return 'load_error';
    return 'not_installed';
  }

  function renameWithRetry(src, dst) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        fs.renameSync(src, dst);
        return;
      } catch (err) {
        lastErr = err;
        const code = err && err.code;
        if (attempt < 2 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          const delayMs = 15 * (attempt + 1);
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
          } catch {
            const waitUntil = Date.now() + delayMs;
            while (Date.now() < waitUntil) { /* tiny fallback */ }
          }
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async function atomicSwapIntoManaged(stagedDir) {
    const v = validateManifest(stagedDir);
    if (!v.ok) throw new Error(v.error);
    const base = pluginsBaseDir();
    fs.mkdirSync(base, { recursive: true });
    const target = managedDir();
    const backup = path.join(base, `.${PLUGIN_ID}.backup-${Date.now()}`);
    unloadPluginInstance();
    clearRequireCacheUnder(target);
    let movedOld = false;
    try {
      if (fs.existsSync(target)) {
        renameWithRetry(target, backup);
        movedOld = true;
      }
      renameWithRetry(stagedDir, target);
      if (movedOld) removeDirQuiet(backup);
      return { ok: true, target, manifest: v.manifest };
    } catch (err) {
      if (movedOld && fs.existsSync(backup) && !fs.existsSync(target)) {
        try { renameWithRetry(backup, target); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  async function installFromLocalDir(srcDir) {
    const abs = path.resolve(String(srcDir || '').trim());
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error('local_source_not_found');
    }
    const v = validateManifest(abs);
    if (!v.ok) throw new Error(v.error);
    const base = pluginsBaseDir();
    fs.mkdirSync(base, { recursive: true });
    const staging = path.join(base, `.${PLUGIN_ID}.staging-${process.pid}-${Date.now()}`);
    try {
      copyTreeSafe(abs, staging);
      const swap = await atomicSwapIntoManaged(staging);
      const now = new Date().toISOString();
      lastLoadError = null;
      saveMeta({
        enabled: true,
        uninstalled: false,
        source: 'local',
        localSourcePath: abs,
        version: String(swap.manifest.version || ''),
        installedAt: now,
        installDir: swap.target,
      });
      return { ok: true, action: 'installed', source: 'local', status: getStatus() };
    } finally {
      removeDirQuiet(staging);
    }
  }

  async function installFromGithub({ repo, tag } = {}) {
    const targetRepo = String(repo || loadMeta().githubRepo || DEFAULT_GITHUB_REPO).trim();
    if (!isSafeGithubRepo(targetRepo)) throw new Error('invalid_github_repo');
    const cleanTag = String(tag || '').trim();
    if (cleanTag && !SAFE_TAG_RE.test(cleanTag)) throw new Error('invalid_github_tag');

    const metaUrl = cleanTag
      ? `https://api.github.com/repos/${targetRepo}/releases/tags/${encodeURIComponent(cleanTag)}`
      : `https://api.github.com/repos/${targetRepo}/releases/latest`;
    let releaseTag = cleanTag;
    let tarballUrl = '';
    try {
      const metaBuf = await fetchBuffer(metaUrl, { headers: { Accept: 'application/vnd.github+json' } });
      const rel = JSON.parse(metaBuf.toString('utf8'));
      releaseTag = String(rel.tag_name || releaseTag || '');
      const asset = Array.isArray(rel.assets)
        ? rel.assets.find((a) => a && /\.tar\.gz$|\.tgz$/i.test(String(a.name || '')) && a.browser_download_url)
        : null;
      tarballUrl = asset ? String(asset.browser_download_url) : String(rel.tarball_url || '');
    } catch (e) {
      if (!cleanTag) {
        const errMsg = String((e && e.message) || e || '');
        if (/404|not found/i.test(errMsg)) {
          releaseTag = 'main';
          tarballUrl = `https://github.com/${targetRepo}/archive/refs/heads/main.tar.gz`;
        } else {
          throw e;
        }
      } else {
        tarballUrl = `https://github.com/${targetRepo}/archive/refs/tags/${encodeURIComponent(cleanTag)}.tar.gz`;
      }
    }
    if (!tarballUrl) throw new Error('release_tarball_not_found');

    const tgzBuf = await fetchBuffer(tarballUrl, { headers: { Accept: 'application/octet-stream' } });
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cb-aionui-plugin-'));
    const tarFile = path.join(tmpRoot, 'plugin.tar.gz');
    const extractDir = path.join(tmpRoot, 'extract');
    const base = pluginsBaseDir();
    fs.mkdirSync(base, { recursive: true });
    const staging = path.join(base, `.${PLUGIN_ID}.staging-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(tarFile, tgzBuf);
      const pluginSrc = extractTarballSafe(tarFile, extractDir);
      const v = validateManifest(pluginSrc);
      if (!v.ok) throw new Error(v.error);
      copyTreeSafe(pluginSrc, staging);
      const swap = await atomicSwapIntoManaged(staging);
      const now = new Date().toISOString();
      lastLoadError = null;
      saveMeta({
        enabled: true,
        uninstalled: false,
        source: 'github',
        githubRepo: targetRepo,
        githubTag: releaseTag,
        version: String(swap.manifest.version || ''),
        installedAt: now,
        installDir: swap.target,
      });
      return { ok: true, action: 'installed', source: 'github', tag: releaseTag, status: getStatus() };
    } finally {
      removeDirQuiet(staging);
      removeDirQuiet(tmpRoot);
    }
  }

  async function install(options = {}) {
    const src = String(options.source || 'auto').trim().toLowerCase();
    if (src === 'local') {
      const targetPath = options.path || loadMeta().localSourcePath || siblingDir;
      return installFromLocalDir(targetPath);
    }
    if (src === 'github') {
      return installFromGithub({ repo: options.repo, tag: options.tag });
    }
    if (src === 'auto') {
      if (siblingDir && fs.existsSync(siblingDir) && validateManifest(siblingDir).ok) {
        return installFromLocalDir(siblingDir);
      }
      if (bundledDir && fs.existsSync(bundledDir) && validateManifest(bundledDir).ok) {
        return installFromLocalDir(bundledDir);
      }
      const meta = loadMeta();
      if (meta.localSourcePath && fs.existsSync(meta.localSourcePath) && validateManifest(meta.localSourcePath).ok) {
        return installFromLocalDir(meta.localSourcePath);
      }
      return installFromGithub({ repo: options.repo || meta.githubRepo, tag: options.tag });
    }
    throw new Error(`unsupported_install_source:${src}`);
  }

  async function update(options = {}) {
    const meta = loadMeta();
    const src = String(options.source || meta.source || 'auto').trim().toLowerCase();
    return install({
      source: src === 'managed' ? 'auto' : src,
      path: options.path || meta.localSourcePath || undefined,
      repo: options.repo || meta.githubRepo || undefined,
      tag: options.tag || undefined,
    });
  }

  function setEnabled(enabled) {
    const next = Boolean(enabled);
    if (!next) unloadPluginInstance();
    saveMeta({ enabled: next });
    if (next) getLoadedPlugin();
    return { ok: true, enabled: next, status: getStatus() };
  }

  async function uninstall({ restoreAionUi = false, allowRestart = false } = {}) {
    let restoreResult = null;
    if (restoreAionUi) {
      const inst = getLoadedPlugin();
      if (inst && typeof inst.uninstallPatch === 'function') {
        try {
          restoreResult = await inst.uninstallPatch({ allowRestart: Boolean(allowRestart) });
        } catch (err) {
          restoreResult = { ok: false, error: err && err.message ? err.message : String(err) };
        }
      }
    }
    unloadPluginInstance();
    const target = managedDir();
    let removedManaged = false;
    if (fs.existsSync(target) && isPathInside(pluginsBaseDir(), target)) {
      removeDirQuiet(target);
      if (fs.existsSync(target)) {
        const trash = `${target}.trash.${Date.now()}`;
        try {
          fs.renameSync(target, trash);
          removeDirQuiet(trash);
        } catch { /* ignore */ }
      }
      removedManaged = true;
    }
    lastLoadError = null;
    saveMeta({
      enabled: false,
      uninstalled: true,
      source: '',
      localSourcePath: '',
      version: '',
      installedAt: '',
      installDir: '',
    });
    return {
      ok: true,
      removedManaged,
      restoreResult,
      status: getStatus(),
    };
  }

  return {
    PLUGIN_ID,
    getStatus,
    setHostContext,
    getLoadedPlugin,
    getUnavailableReason,
    install,
    update,
    setEnabled,
    uninstall,
    unloadPluginInstance,
  };
}

let defaultInstance = null;
function getDefaultPluginManager() {
  if (!defaultInstance) defaultInstance = createAionUiPluginManager();
  return defaultInstance;
}

module.exports = {
  PLUGIN_ID,
  DEFAULT_GITHUB_REPO,
  validateManifest,
  createAionUiPluginManager,
  getDefaultPluginManager,
};
