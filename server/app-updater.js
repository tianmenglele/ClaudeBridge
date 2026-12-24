'use strict';
/**
 * ClaudeBridge desktop app GitHub Releases checker & safe detached updater.
 * Checks https://api.github.com/repos/<owner>/<repo>/releases/latest with cache,
 * verifies SHA-256 against SHA256SUMS.txt when present, and applies portable ZIP updates
 * while preserving user data (~/.claudebridge / ~/.takt-ai), .git, and WebView2Runtime.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const cfg = require('../config');
const { writeJsonAtomic } = require('./utils');

const DEFAULT_UPDATE_REPO = 'tianmenglele/ClaudeBridge';
const CHECK_CACHE_MS = 15 * 60 * 1000;
const AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const MAX_REDIRECTS = 6;
const MAX_ZIP_BYTES = 512 * 1024 * 1024;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
]);

let _loopStarted = false;
let _bootTimer = null;
let _intervalTimer = null;
let _checkInFlight = null;

let _applyJob = {
  running: false,
  phase: 'idle',
  pct: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  targetVersion: null,
  error: null,
  startedAt: null,
  finishedAt: null,
  relaunchScheduled: false,
};

function getUpdateRepo() {
  const raw = String(process.env.CLAUDEBRIDGE_UPDATE_REPO || '').trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) return raw;
  return DEFAULT_UPDATE_REPO;
}

function getCurrentVersion() {
  try {
    const pkgPath = path.join(cfg.REPO_ROOT, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const v = String(pkg && pkg.version ? pkg.version : '').trim();
    if (v) return v.replace(/^v/i, '');
  } catch { /* ignore */ }
  return '1.1.0';
}

function stateFilePath() {
  const home = cfg.CLAUDEBRIDGE_HOME || cfg.TAKT_HOME;
  return path.join(home, 'app-update-state.json');
}

function defaultState() {
  return {
    version: 1,
    repo: getUpdateRepo(),
    checkedAt: null,
    latestVersion: null,
    latestTag: null,
    releaseUrl: null,
    releaseName: null,
    publishedAt: null,
    notes: '',
    noReleaseYet: false,
    asset: null,
    checksumsUrl: null,
    error: null,
  };
}

function loadState() {
  try {
    const raw = fs.readFileSync(stateFilePath(), 'utf8');
    const j = JSON.parse(raw);
    return { ...defaultState(), ...(j && typeof j === 'object' ? j : {}) };
  } catch {
    return defaultState();
  }
}

function saveState(st) {
  writeJsonAtomic(stateFilePath(), st);
}

function parseSemver(v) {
  const clean = String(v || '').trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** True when installed < latest using semver numeric + prerelease ordering. */
function compareSemverLt(installed, latest) {
  const a = parseSemver(installed);
  const b = parseSemver(latest);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major < b.major;
  if (a.minor !== b.minor) return a.minor < b.minor;
  if (a.patch !== b.patch) return a.patch < b.patch;
  if (!a.pre.length && b.pre.length) return false;
  if (a.pre.length && !b.pre.length) return true;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.pre.length) return true;
    if (i >= b.pre.length) return false;
    const pa = a.pre[i];
    const pb = b.pre[i];
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa) ? Number(pa) : null;
    const nb = /^\d+$/.test(pb) ? Number(pb) : null;
    if (na !== null && nb !== null) return na < nb;
    if (na !== null) return true;
    if (nb !== null) return false;
    return pa < pb;
  }
  return false;
}

function isAllowedDownloadUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:') return false;
    const host = String(u.hostname || '').toLowerCase();
    return ALLOWED_DOWNLOAD_HOSTS.has(host);
  } catch {
    return false;
  }
}

function pickReleaseAssets(assets) {
  const list = Array.isArray(assets) ? assets : [];
  const zips = list.filter((a) => a && typeof a.name === 'string' && /\.zip$/i.test(a.name));
  const primary =
    zips.find((a) => /^ClaudeBridge-win-x64.*\.zip$/i.test(a.name))
    || zips.find((a) => /win.*x64.*\.zip$/i.test(a.name))
    || null;
  const checksums =
    list.find((a) => a && typeof a.name === 'string' && /^SHA256SUMS\.txt$/i.test(a.name))
    || null;
  return {
    asset: primary
      ? {
          name: primary.name,
          size: Number(primary.size) || 0,
          downloadUrl: primary.browser_download_url || '',
        }
      : null,
    checksumsUrl: checksums ? (checksums.browser_download_url || null) : null,
  };
}

function parseSha256Sums(text, filename) {
  const target = String(filename || '').trim();
  if (!target) return null;
  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const digest = m[1].toLowerCase();
    const name = path.basename(m[2].trim());
    if (name.toLowerCase() === target.toLowerCase()) return digest;
  }
  return null;
}

function githubHeaders() {
  const headers = {
    'User-Agent': `ClaudeBridge/${getCurrentVersion()}`,
    Accept: 'application/vnd.github+json',
  };
  const tok = String(
    process.env.CLAUDEBRIDGE_GITHUB_TOKEN
      || process.env.TAKT_GITHUB_TOKEN
      || process.env.GITHUB_TOKEN
      || ''
  ).trim();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  return headers;
}

function fetchGitHubLatestRelease(repo) {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: githubHeaders(), timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 404) {
          resolve({ notFound: true });
          return;
        }
        if (!res.statusCode || res.statusCode >= 400) {
          reject(new Error(`GitHub HTTP ${res.statusCode}: ${body.slice(0, 180)}`));
          return;
        }
        try {
          resolve({ notFound: false, release: JSON.parse(body) });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('GitHub request timeout'));
    });
  });
}

function formatSummary(st) {
  const currentVersion = getCurrentVersion();
  const repo = st.repo || getUpdateRepo();
  const latestVersion = st.latestVersion ? String(st.latestVersion).replace(/^v/i, '') : null;
  const hasUpdate = Boolean(latestVersion && compareSemverLt(currentVersion, latestVersion));
  const downloadUrl = st.asset && st.asset.downloadUrl ? st.asset.downloadUrl : '';
  const canAutoApply = process.platform === 'win32'
    && hasUpdate
    && isAllowedDownloadUrl(downloadUrl);
  return {
    repo,
    currentVersion,
    latestVersion,
    latestTag: st.latestTag || null,
    hasUpdate,
    canAutoApply,
    noReleaseYet: Boolean(st.noReleaseYet),
    checkedAt: st.checkedAt || null,
    publishedAt: st.publishedAt || null,
    releaseUrl: st.releaseUrl || `https://github.com/${repo}/releases`,
    releaseName: st.releaseName || null,
    notes: String(st.notes || '').slice(0, 4000),
    asset: st.asset || null,
    checksumsUrl: st.checksumsUrl || null,
    error: st.error || null,
    job: getApplyJob(),
  };
}

function getAppUpdateSummary() {
  return formatSummary(loadState());
}

function getApplyJob() {
  return { ..._applyJob };
}

async function checkAppRelease({ force = false } = {}) {
  const existing = loadState();
  const repo = getUpdateRepo();
  if (!force && existing.checkedAt && existing.repo === repo) {
    const age = Date.now() - Date.parse(existing.checkedAt);
    if (Number.isFinite(age) && age >= 0 && age < CHECK_CACHE_MS && !existing.error) {
      return formatSummary(existing);
    }
  }
  if (_checkInFlight) return _checkInFlight;

  _checkInFlight = (async () => {
    const curVer = getCurrentVersion();
    try {
      const res = await fetchGitHubLatestRelease(repo);
      const nowIso = new Date().toISOString();
      if (res.notFound) {
        const next = {
          ...defaultState(),
          repo,
          checkedAt: nowIso,
          latestVersion: curVer,
          latestTag: `v${curVer}`,
          releaseUrl: `https://github.com/${repo}/releases`,
          noReleaseYet: true,
          error: null,
        };
        saveState(next);
        return formatSummary(next);
      }
      const rel = res.release || {};
      const tag = String(rel.tag_name || '').trim();
      const latestVer = tag.replace(/^v/i, '') || null;
      const picked = pickReleaseAssets(rel.assets);
      const next = {
        version: 1,
        repo,
        checkedAt: nowIso,
        latestVersion: latestVer,
        latestTag: tag || null,
        releaseUrl: rel.html_url || `https://github.com/${repo}/releases`,
        releaseName: rel.name || tag || null,
        publishedAt: rel.published_at || null,
        notes: String(rel.body || '').slice(0, 8000),
        noReleaseYet: false,
        asset: picked.asset,
        checksumsUrl: picked.checksumsUrl,
        error: null,
      };
      saveState(next);
      return formatSummary(next);
    } catch (e) {
      const next = {
        ...existing,
        repo,
        checkedAt: new Date().toISOString(),
        error: e && e.message ? e.message : String(e),
      };
      try { saveState(next); } catch { /* ignore */ }
      return formatSummary(next);
    } finally {
      _checkInFlight = null;
    }
  })();
  return _checkInFlight;
}

function downloadHttpsToBuffer(url, depth = 0) {
  if (depth > MAX_REDIRECTS) return Promise.reject(new Error('Too many redirects'));
  if (!isAllowedDownloadUrl(url)) return Promise.reject(new Error(`Disallowed download host: ${url}`));
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': `ClaudeBridge/${getCurrentVersion()}` }, timeout: 25000 }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, url).toString();
        res.resume();
        downloadHttpsToBuffer(nextUrl, depth + 1).then(resolve, reject);
        return;
      }
      if (!res.statusCode || res.statusCode >= 400) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} downloading checksums`));
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > 1024 * 1024) {
          req.destroy();
          reject(new Error('Checksums file too large'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Download timeout'));
    });
  });
}

function downloadHttpsToFile(url, destFile, onProgress, depth = 0) {
  if (depth > MAX_REDIRECTS) return Promise.reject(new Error('Too many redirects'));
  if (!isAllowedDownloadUrl(url)) return Promise.reject(new Error(`Disallowed download host: ${url}`));
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': `ClaudeBridge/${getCurrentVersion()}` }, timeout: 30000 }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = new URL(res.headers.location, url).toString();
        res.resume();
        downloadHttpsToFile(nextUrl, destFile, onProgress, depth + 1).then(resolve, reject);
        return;
      }
      if (!res.statusCode || res.statusCode >= 400) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} downloading package`));
        return;
      }
      const total = Number(res.headers['content-length']) || 0;
      let downloaded = 0;
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      const out = fs.createWriteStream(destFile);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { out.destroy(); } catch { /* ignore */ }
        reject(err);
      };
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        if (downloaded > MAX_ZIP_BYTES) {
          req.destroy();
          fail(new Error('Package exceeds 512MB limit'));
          return;
        }
        if (typeof onProgress === 'function') onProgress(downloaded, total);
      });
      res.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => {
        if (settled) return;
        settled = true;
        resolve({ downloaded, total });
      });
      res.pipe(out);
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Download timeout'));
    });
  });
}

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (c) => hash.update(c));
    rs.on('end', () => resolve(hash.digest('hex').toLowerCase()));
    rs.on('error', reject);
  });
}

function expandArchiveWin(zipPath, outDir, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const zp = String(zipPath).replace(/'/g, "''");
    const od = String(outDir).replace(/'/g, "''");
    const cmd = `Expand-Archive -LiteralPath '${zp}' -DestinationPath '${od}' -Force`;
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`Expand-Archive timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Expand-Archive failed (${code}): ${err.slice(0, 300)}`));
    });
  });
}

function psSingleQuote(s) {
  return `'${String(s || '').replace(/'/g, "''")}'`;
}

/** Generate detached Windows self-updater script (never touches user data dir, .git, or WebView2Runtime). */
function buildUpdaterScript({ appRoot, stagingDir, exeName = 'ClaudeBridge.exe', targetVersion = '', resultFile = '' }) {
  const rootQ = psSingleQuote(path.resolve(String(appRoot || '')));
  const stageQ = psSingleQuote(path.resolve(String(stagingDir || '')));
  const exeQ = psSingleQuote(String(exeName || 'ClaudeBridge.exe'));
  const verQ = psSingleQuote(String(targetVersion || ''));
  const resQ = psSingleQuote(String(resultFile || ''));
  return [
    "$ErrorActionPreference = 'Stop'",
    `$appRoot = ${rootQ}`,
    `$stageDir = ${stageQ}`,
    `$exeName = ${exeQ}`,
    `$targetVer = ${verQ}`,
    `$resultFile = ${resQ}`,
    'Start-Sleep -Milliseconds 1500',
    '$exePath = Join-Path $appRoot $exeName',
    'try {',
    '  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    '    $_.ExecutablePath -and ([string]$_.ExecutablePath -ieq $exePath)',
    '  } | ForEach-Object {',
    '    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue',
    '  }',
    '} catch {}',
    '$stopPs1 = Join-Path $appRoot "scripts\\stop.ps1"',
    'if (Test-Path -LiteralPath $stopPs1) {',
    '  try { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stopPs1 | Out-Null } catch {}',
    '}',
    'Start-Sleep -Milliseconds 700',
    'if (Test-Path -LiteralPath $exePath) {',
    '  $bakPath = Join-Path $appRoot ($exeName + ".bak")',
    '  Copy-Item -LiteralPath $exePath -Destination $bakPath -Force',
    '}',
    '$skipTop = @(".git", "WebView2Runtime")',
    'Get-ChildItem -LiteralPath $stageDir -Force | ForEach-Object {',
    '  if ($skipTop -contains $_.Name) { return }',
    '  $dst = Join-Path $appRoot $_.Name',
    '  if ($_.PSIsContainer) {',
    '    Copy-Item -LiteralPath $_.FullName -Destination $appRoot -Recurse -Force',
    '  } else {',
    '    Copy-Item -LiteralPath $_.FullName -Destination $dst -Force',
    '  }',
    '}',
    'if ($resultFile) {',
    '  $outObj = [ordered]@{ ok = $true; targetVersion = $targetVer; appliedAt = (Get-Date).ToString("o") }',
    '  ($outObj | ConvertTo-Json) | Set-Content -LiteralPath $resultFile -Encoding utf8',
    '}',
    'if (Test-Path -LiteralPath $exePath) {',
    '  Start-Process -FilePath $exePath -WorkingDirectory $appRoot | Out-Null',
    '} else {',
    '  $startPs1 = Join-Path $appRoot "scripts\\start.ps1"',
    '  if (Test-Path -LiteralPath $startPs1) {',
    '    Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile","-ExecutionPolicy","Bypass","-File",$startPs1) -WorkingDirectory $appRoot -WindowStyle Hidden | Out-Null',
    '  }',
    '}',
    '',
  ].join('\r\n');
}

function resolvePayloadRoot(extractDir) {
  const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => !e.name.startsWith('__MACOSX'));
  if (entries.length === 1 && entries[0].isDirectory()) {
    return path.join(extractDir, entries[0].name);
  }
  return extractDir;
}

async function runApplyWorker(summary) {
  const home = cfg.CLAUDEBRIDGE_HOME || cfg.TAKT_HOME;
  const tagSafe = String(summary.latestTag || summary.latestVersion || 'latest').replace(/[^A-Za-z0-9._-]/g, '_');
  const workDir = path.join(home, 'updates', 'staging', tagSafe);
  const zipPath = path.join(workDir, summary.asset.name || 'ClaudeBridge-win-x64.zip');
  const extractDir = path.join(workDir, 'unpacked');

  try {
    await fsp.rm(workDir, { recursive: true, force: true });
    await fsp.mkdir(workDir, { recursive: true });

    _applyJob = {
      ..._applyJob,
      running: true,
      phase: 'downloading',
      pct: 5,
      downloadedBytes: 0,
      totalBytes: Number(summary.asset.size) || 0,
      targetVersion: summary.latestVersion,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      relaunchScheduled: false,
    };

    await downloadHttpsToFile(summary.asset.downloadUrl, zipPath, (done, total) => {
      const denom = total || Number(summary.asset.size) || 0;
      const frac = denom > 0 ? Math.min(1, done / denom) : 0.3;
      _applyJob.downloadedBytes = done;
      if (denom > 0) _applyJob.totalBytes = denom;
      _applyJob.pct = Math.max(5, Math.min(65, Math.round(5 + frac * 60)));
    });

    if (summary.checksumsUrl && isAllowedDownloadUrl(summary.checksumsUrl)) {
      _applyJob.phase = 'verifying';
      _applyJob.pct = 70;
      const sumsText = await downloadHttpsToBuffer(summary.checksumsUrl);
      const expected = parseSha256Sums(sumsText, summary.asset.name);
      if (expected) {
        const actual = await computeFileSha256(zipPath);
        if (actual !== expected) {
          throw new Error(`SHA-256 mismatch for ${summary.asset.name}: expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...`);
        }
      }
    }

    _applyJob.phase = 'extracting';
    _applyJob.pct = 82;
    await fsp.mkdir(extractDir, { recursive: true });
    await expandArchiveWin(zipPath, extractDir);

    const payloadDir = resolvePayloadRoot(extractDir);
    for (const reqRel of ['ClaudeBridge.exe', 'package.json', 'config.js', path.join('server', 'server.js'), path.join('scripts', 'start.ps1')]) {
      if (!fs.existsSync(path.join(payloadDir, reqRel))) {
        throw new Error(`Invalid update package: missing ${reqRel}`);
      }
    }

    _applyJob.phase = 'restarting';
    _applyJob.pct = 95;
    const ps1Path = path.join(workDir, 'apply-update.ps1');
    const resultPath = path.join(home, 'updates', 'last-apply.json');
    await fsp.mkdir(path.dirname(resultPath), { recursive: true });
    const scriptText = buildUpdaterScript({
      appRoot: cfg.REPO_ROOT,
      stagingDir: payloadDir,
      exeName: 'ClaudeBridge.exe',
      targetVersion: summary.latestVersion || '',
      resultFile: resultPath,
    });
    // Write UTF-8 with BOM for Windows PowerShell 5.1 reliability
    const bom = Buffer.from([0xEF, 0xBB, 0xBF]);
    await fsp.writeFile(ps1Path, Buffer.concat([bom, Buffer.from(scriptText, 'utf8')]));

    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();

    _applyJob.running = false;
    _applyJob.relaunchScheduled = true;
    _applyJob.pct = 100;
    _applyJob.finishedAt = new Date().toISOString();
  } catch (e) {
    _applyJob.running = false;
    _applyJob.phase = 'error';
    _applyJob.error = e && e.message ? e.message : String(e);
    _applyJob.finishedAt = new Date().toISOString();
  }
}

async function applyAppUpdate({ confirm = false, forceOverwriteLocal = false } = {}) {
  if (confirm !== true) {
    const err = new Error('需要确认 confirm=true 才允许执行自动更新');
    err.statusCode = 400;
    throw err;
  }
  if (process.platform !== 'win32') {
    const err = new Error('当前自动覆盖升级仅支持 Windows；请前往 GitHub Releases 手动更新');
    err.statusCode = 400;
    throw err;
  }
  if (forceOverwriteLocal !== true && fs.existsSync(path.join(cfg.REPO_ROOT, '.git'))) {
    try {
      const protectedFiles = [
        'server/plugin-host.js',
        'server/aionui-plugin-manager.js',
        'server/public/claudebridge-rules-modal.js',
        'server/ai-tool-limits.js',
        'server/image-url-fetch.js',
        'server/acp-stdio-proxy.js',
        'server/auto-start.js',
        'server/ssh-privacy-shim.js',
        'server/mcp-stdio-sanitize-wrapper.js',
        'mcp-server/local-mcp-proxy.js',
        'server/agy-plugin-auto.js',
        'server/chats-jsonl-slim.js',
        'server/claude-models-filter.js',
        'server/vps-claude-auto-sync.js',
        'server/vps-chats-sync.js',
        'integrations/collab/collab-status.js',
        'mcp-server/lazy-mcp-stdio-proxy.js',
        'mcp-server/local-jobs.js',
        'mcp-server/rtk-wrap.js',
      ];
      const r = spawnSync('git', ['status', '--porcelain', '--', ...protectedFiles], {
        cwd: cfg.REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
      });
      if (r && r.status === 0 && String(r.stdout || '').trim()) {
        const err = new Error('检测到本地存在未提交的 AionUi 增强定制改动，为防止更新覆盖丢失已中止；请先提交/备份后再更新，或传入 forceOverwriteLocal=true 强制覆盖');
        err.statusCode = 409;
        throw err;
      }
    } catch (e) {
      if (e && e.statusCode === 409) throw e;
    }
  }
  if (_applyJob.running) {
    const err = new Error('已有更新任务正在进行中');
    err.statusCode = 409;
    throw err;
  }
  const summary = await checkAppRelease({ force: true });
  if (summary.error) {
    const err = new Error(`检查最新版本失败：${summary.error}`);
    err.statusCode = 502;
    throw err;
  }
  if (!summary.hasUpdate) {
    const err = new Error(`当前已是最新版本 v${summary.currentVersion}`);
    err.statusCode = 400;
    throw err;
  }
  if (!summary.canAutoApply || !summary.asset || !isAllowedDownloadUrl(summary.asset.downloadUrl)) {
    const err = new Error('该 Release 未附带受信任的 Windows 便携包 ZIP，请打开 GitHub Releases 手动下载');
    err.statusCode = 400;
    throw err;
  }

  _applyJob = {
    running: true,
    phase: 'starting',
    pct: 2,
    downloadedBytes: 0,
    totalBytes: Number(summary.asset.size) || 0,
    targetVersion: summary.latestVersion,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    relaunchScheduled: false,
  };

  setImmediate(() => {
    runApplyWorker(summary).catch(() => { /* captured in _applyJob */ });
  });

  return {
    ok: true,
    started: true,
    app: summary,
    job: getApplyJob(),
  };
}

function startAutoCheckLoop() {
  if (_loopStarted) return;
  if (process.env.CLAUDEBRIDGE_DISABLE_AUTO_UPDATE_CHECK === '1') return;
  _loopStarted = true;
  _bootTimer = setTimeout(() => {
    checkAppRelease({ force: false }).catch(() => {});
  }, 12000);
  if (_bootTimer && typeof _bootTimer.unref === 'function') _bootTimer.unref();

  _intervalTimer = setInterval(() => {
    checkAppRelease({ force: false }).catch(() => {});
  }, AUTO_CHECK_INTERVAL_MS);
  if (_intervalTimer && typeof _intervalTimer.unref === 'function') _intervalTimer.unref();
}

module.exports = {
  DEFAULT_UPDATE_REPO,
  getUpdateRepo,
  getCurrentVersion,
  compareSemverLt,
  isAllowedDownloadUrl,
  pickReleaseAssets,
  parseSha256Sums,
  buildUpdaterScript,
  checkAppRelease,
  getAppUpdateSummary,
  getApplyJob,
  applyAppUpdate,
  startAutoCheckLoop,
};
