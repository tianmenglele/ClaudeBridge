'use strict';
/**
 * Watch GitHub upstream references that informed TAKT capabilities.
 * Detect updates; sync practice-rule digests into ~/.takt-ai/upstream (user data).
 * Never vendors AGPL/GPL source into the MIT tree — notes + mappings only.
 */
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const cfg = require('../config');
const appUpdater = require('./app-updater');

const WATCHLIST = [
  {
    id: 'claude-guardian',
    owner: 'DUNHKpcc',
    repo: 'Claude-Guardian',
    label: 'Claude-Guardian',
    license: 'GPL-3.0',
    url: 'https://github.com/DUNHKpcc/Claude-Guardian',
    policy: 'practice_only',
    policyNote: '只吸收公开文档中的保活/选路实践；不拷贝 GPL 脚本或 Skill 目录。',
    files: ['README.md'],
    ruleKeys: ['liveness', 'route', 'firewall_c'],
  },
  {
    id: 'claudecodeui',
    owner: 'siteboon',
    repo: 'claudecodeui',
    label: 'claudecodeui / CloudCLI',
    license: 'AGPL-3.0',
    url: 'https://github.com/siteboon/claudecodeui',
    policy: 'external_link',
    policyNote: 'AGPL：只更新外链安装/隧道提示与版本线索，不内嵌源码。',
    files: ['README.md'],
    ruleKeys: ['cloudcli', 'tunnel'],
    npmPackage: '@cloudcli-ai/cloudcli',
  },
  {
    id: 'safe-code',
    owner: 'Muchuaner',
    repo: 'safe-code',
    label: 'safe-code',
    license: 'MIT',
    url: 'https://github.com/Muchuaner/safe-code',
    policy: 'ideas_mit',
    policyNote: 'MIT 思路：本土化/时区/远程桌面/隧道；用 TAKT 自研脚本落地，不同步其完整仓库。',
    files: ['README.md'],
    ruleKeys: ['locale', 'timezone', 'novnc', 'cloudcli', 'egress_readonly', 'syncthing'],
  },
];

const KEYWORD_RULES = [
  { key: 'liveness', re: /swap|earlyoom|oom|内存|保活|liveness|memory budget/i, text: '保活：关注 swap / earlyoom / 可用内存，避免装依赖时失联。' },
  { key: 'route', re: /本机|虚拟机|VPS|local|vm|route|选路|三条路线/i, text: '选路：本机 / 虚拟机 / VPS 分开展示能力，远程项不出现在本机路线。' },
  { key: 'firewall_c', re: /firewall|ufw|iptables|sshd|防火墙/i, text: '防火墙 / sshd 属 C 档：只说明、永不自动执行。' },
  { key: 'cloudcli', re: /cloudcli|claudecodeui|3001|npx.*cloudcli/i, text: 'CloudCLI：外链安装；远程仅经 SSH 隧道访问 127.0.0.1:3001。' },
  { key: 'tunnel', re: /ssh\s+-L|隧道|tunnel|port.?forward/i, text: '隧道：本机转发远程本机端口，不把管理口暴露公网。' },
  { key: 'locale', re: /locale|zh_CN|中文|字体|fcitx|ibus/i, text: '远程中文：locale / 字体（可选输入法），方便远程桌面操作。' },
  { key: 'timezone', re: /timezone|timedatectl|Asia\/Shanghai|时区/i, text: '远程时区：按用户选择设置 timedatectl，不做 IP 评分黑产逻辑。' },
  { key: 'novnc', re: /novnc|vnc|远程桌面|desktop/i, text: '临时远程桌面：仅监听本机环回，经 SSH 转发打开。' },
  { key: 'egress_readonly', re: /出口|egress|IP.?管理|住宅|出口 IP/i, text: '出口：只读探测展示；不自动改路由 / 不固定住宅出口。' },
  { key: 'syncthing', re: /syncthing|同步|WebDAV|挂载|directory sync/i, text: '目录同步：优先 Syncthing；复杂挂载/WebDAV 不默认纳入自动清单。' },
];

function dirRoot() {
  const d = cfg.UPSTREAM_DIR || path.join(cfg.TAKT_HOME, 'upstream');
  fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(d, 'rules'), { recursive: true });
  return d;
}

function statePath() {
  return path.join(dirRoot(), 'state.json');
}

function emptyState() {
  const repos = {};
  for (const w of WATCHLIST) {
    repos[w.id] = {
      id: w.id,
      sha: null,
      pushedAt: null,
      defaultBranch: 'main',
      releaseTag: null,
      npmVersion: null,
      syncedSha: null,
      syncedAt: null,
      status: 'never',
      error: null,
      notes: [],
    };
  }
  return {
    version: 1,
    checkedAt: null,
    syncedAt: null,
    repos,
    digestNotes: [],
    npmLatest: { claudeCode: null, cloudcli: null, checkedAt: null },
    remoteInstalled: { claudeCode: null, cloudcli: null, runtimeKind: null, checkedAt: null },
  };
}

function loadState() {
  try {
    const raw = fs.readFileSync(statePath(), 'utf8');
    const j = JSON.parse(raw);
    const base = emptyState();
    base.checkedAt = j.checkedAt || null;
    base.syncedAt = j.syncedAt || null;
    base.digestNotes = Array.isArray(j.digestNotes) ? j.digestNotes : [];
    if (j.npmLatest && typeof j.npmLatest === 'object') {
      base.npmLatest = { ...base.npmLatest, ...j.npmLatest };
    }
    if (j.remoteInstalled && typeof j.remoteInstalled === 'object') {
      base.remoteInstalled = { ...base.remoteInstalled, ...j.remoteInstalled };
    }
    for (const id of Object.keys(base.repos)) {
      if (j.repos && j.repos[id]) base.repos[id] = { ...base.repos[id], ...j.repos[id] };
    }
    return base;
  } catch {
    return emptyState();
  }
}

function saveState(state) {
  fs.writeFileSync(statePath(), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function httpGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'ClaudeBridge-upstream-watch/1.0',
        Accept: 'application/vnd.github+json',
        ...headers,
      },
      timeout: 20000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

function httpGetText(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'ClaudeBridge-upstream-watch/1.0' },
      timeout: 25000,
    }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        httpGetText(res.headers.location).then(resolve, reject);
        res.resume();
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode && res.statusCode >= 400) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        resolve(body);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

function githubHeaders() {
  const h = {};
  const token = String(process.env.CLAUDEBRIDGE_GITHUB_TOKEN || process.env.TAKT_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function extractNotes(text, allowedKeys) {
  const blob = String(text || '');
  const found = [];
  const seen = new Set();
  for (const rule of KEYWORD_RULES) {
    if (allowedKeys && !allowedKeys.includes(rule.key)) continue;
    if (!rule.re.test(blob)) continue;
    if (seen.has(rule.key)) continue;
    seen.add(rule.key);
    found.push({ key: rule.key, text: rule.text });
  }
  return found;
}

function computeStatus(entry) {
  if (entry.error && !entry.sha) return 'error';
  if (!entry.sha) return 'never';
  if (!entry.syncedSha) return 'updated';
  if (entry.sha !== entry.syncedSha) return 'updated';
  if (entry.npmVersion && entry.syncedNpmVersion && entry.npmVersion !== entry.syncedNpmVersion) return 'updated';
  return 'current';
}

async function fetchRepoMeta(w) {
  const meta = await httpGetJson(`https://api.github.com/repos/${w.owner}/${w.repo}`, githubHeaders());
  const branch = meta.default_branch || 'main';
  let sha = null;
  try {
    const commit = await httpGetJson(
      `https://api.github.com/repos/${w.owner}/${w.repo}/commits/${encodeURIComponent(branch)}`,
      githubHeaders()
    );
    sha = commit.sha || (commit.commit && commit.commit.tree && commit.commit.tree.sha) || null;
  } catch {
    sha = meta.pushed_at || null;
  }
  let releaseTag = null;
  try {
    const rel = await httpGetJson(
      `https://api.github.com/repos/${w.owner}/${w.repo}/releases/latest`,
      githubHeaders()
    );
    releaseTag = rel.tag_name || null;
  } catch {
    releaseTag = null;
  }
  let npmVersion = null;
  if (w.npmPackage) {
    try {
      const npm = await httpGetJson(`https://registry.npmjs.org/${encodeURIComponent(w.npmPackage)}`);
      npmVersion = (npm['dist-tags'] && npm['dist-tags'].latest) || null;
    } catch {
      npmVersion = null;
    }
  }
  return {
    sha: sha ? String(sha) : null,
    pushedAt: meta.pushed_at || null,
    defaultBranch: branch,
    releaseTag,
    npmVersion,
    description: meta.description || '',
    stars: meta.stargazers_count || 0,
  };
}

function publicEntry(w, entry) {
  const status = computeStatus(entry);
  return {
    id: w.id,
    label: w.label,
    license: w.license,
    url: w.url,
    policy: w.policy,
    policyNote: w.policyNote,
    status,
    statusLabel: status === 'current' ? '已同步' : status === 'updated' ? '有更新' : status === 'never' ? '未检查' : '检查失败',
    sha: entry.sha,
    syncedSha: entry.syncedSha,
    pushedAt: entry.pushedAt,
    releaseTag: entry.releaseTag,
    npmVersion: entry.npmVersion,
    syncedAt: entry.syncedAt,
    error: entry.error || null,
    notes: entry.notes || [],
  };
}

function listStatus() {
  const state = loadState();
  return {
    checkedAt: state.checkedAt,
    syncedAt: state.syncedAt,
    digestNotes: state.digestNotes || [],
    localNote: {
      id: 'faswitch',
      label: 'FAswitch（本机安装包）',
      status: 'local_only',
      statusLabel: '本地闭源',
      policyNote: '无法用 GitHub 检测；只吸收本机代理/出口只读感知，不做账号钩子。',
    },
    repos: WATCHLIST.map((w) => publicEntry(w, state.repos[w.id] || {})),
  };
}

function parseSemverTuple(raw) {
  const m = String(raw || '').match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** 若 installed 严格低于 latest，返回 true；任意缺失则回退 false。 */
function compareSemverLt(installed, latest) {
  const a = parseSemverTuple(installed);
  const b = parseSemverTuple(latest);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return true;
    if (a[i] > b[i]) return false;
  }
  return false;
}

async function fetchNpmLatestVersion(pkgName) {
  try {
    const npm = await httpGetJson(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}`);
    return (npm && npm['dist-tags'] && npm['dist-tags'].latest) || null;
  } catch {
    return null;
  }
}

async function checkNpmToolVersions(stateToMutate = null) {
  const st = stateToMutate || loadState();
  const [claudeLatest, cloudcliLatest] = await Promise.all([
    fetchNpmLatestVersion('@anthropic-ai/claude-code'),
    fetchNpmLatestVersion('@cloudcli-ai/cloudcli'),
  ]);
  st.npmLatest = {
    claudeCode: claudeLatest || (st.npmLatest && st.npmLatest.claudeCode) || null,
    cloudcli: cloudcliLatest || (st.npmLatest && st.npmLatest.cloudcli)
      || (st.repos && st.repos.claudecodeui && st.repos.claudecodeui.npmVersion)
      || null,
    checkedAt: new Date().toISOString(),
  };
  if (!stateToMutate) saveState(st);
  return st.npmLatest;
}

function recordRemoteInstalled(info = {}) {
  if (!info || typeof info !== 'object') return loadState().remoteInstalled;
  const st = loadState();
  const prev = st.remoteInstalled || {};
  st.remoteInstalled = {
    claudeCode: info.claudeCode || prev.claudeCode || null,
    cloudcli: info.cloudcli || prev.cloudcli || null,
    runtimeKind: info.runtimeKind || prev.runtimeKind || null,
    claudePath: info.claudePath || prev.claudePath || null,
    nodeVersion: info.nodeVersion || prev.nodeVersion || null,
    checkedAt: new Date().toISOString(),
  };
  saveState(st);
  return st.remoteInstalled;
}

async function checkUpdates() {
  const state = loadState();
  const errors = [];
  for (const w of WATCHLIST) {
    const prev = state.repos[w.id] || {};
    try {
      const meta = await fetchRepoMeta(w);
      state.repos[w.id] = {
        ...prev,
        ...meta,
        syncedSha: prev.syncedSha || null,
        syncedAt: prev.syncedAt || null,
        syncedNpmVersion: prev.syncedNpmVersion || null,
        notes: prev.notes || [],
        error: null,
      };
      state.repos[w.id].status = computeStatus(state.repos[w.id]);
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      errors.push({ id: w.id, error: msg });
      state.repos[w.id] = {
        ...prev,
        error: msg,
        status: prev.sha ? computeStatus(prev) : 'error',
      };
    }
  }
  await checkNpmToolVersions(state);
  state.checkedAt = new Date().toISOString();
  saveState(state);
  const out = listStatus();
  out.errors = errors;
  out.updatedCount = out.repos.filter((r) => r.status === 'updated').length;
  return out;
}

async function syncOne(w, state, force) {
  const entry = state.repos[w.id] || {};
  if (!force && entry.sha && entry.syncedSha === entry.sha && entry.status === 'current') {
    return { id: w.id, skipped: true, reason: 'already_current' };
  }
  const branch = entry.defaultBranch || 'main';
  const notes = [];
  const savedFiles = [];
  for (const file of w.files || ['README.md']) {
    const rawUrl = `https://raw.githubusercontent.com/${w.owner}/${w.repo}/${encodeURIComponent(branch)}/${file}`;
    let text = '';
    try {
      text = await httpGetText(rawUrl);
    } catch (e) {
      // try default main/master fallback once
      try {
        text = await httpGetText(`https://raw.githubusercontent.com/${w.owner}/${w.repo}/main/${file}`);
      } catch {
        throw e;
      }
    }
    const outName = `${w.id}-${file.replace(/[\\/]/g, '_')}`;
    const outPath = path.join(dirRoot(), 'rules', outName);
    // Cap size: reference only
    const capped = text.length > 200000 ? text.slice(0, 200000) : text;
    fs.writeFileSync(outPath, capped, 'utf8');
    savedFiles.push(outName);
    for (const n of extractNotes(capped, w.ruleKeys)) notes.push(n);
  }
  // Always keep policy floor notes
  if (w.policy === 'practice_only' || w.policy === 'external_link') {
    notes.unshift({ key: 'license_floor', text: w.policyNote });
  }
  // Dedupe by key
  const byKey = new Map();
  for (const n of notes) {
    if (!byKey.has(n.key)) byKey.set(n.key, n);
  }
  const unique = [...byKey.values()];
  state.repos[w.id] = {
    ...entry,
    syncedSha: entry.sha || entry.syncedSha || 'manual',
    syncedNpmVersion: entry.npmVersion || entry.syncedNpmVersion || null,
    syncedAt: new Date().toISOString(),
    notes: unique,
    error: null,
  };
  state.repos[w.id].status = computeStatus(state.repos[w.id]);
  return { id: w.id, skipped: false, files: savedFiles, notes: unique };
}

function rebuildDigest(state) {
  const byKey = new Map();
  for (const w of WATCHLIST) {
    const notes = (state.repos[w.id] && state.repos[w.id].notes) || [];
    for (const n of notes) {
      if (!byKey.has(n.key)) byKey.set(n.key, { ...n, from: [w.id] });
      else {
        const cur = byKey.get(n.key);
        if (!cur.from.includes(w.id)) cur.from.push(w.id);
      }
    }
  }
  // Stable floor notes always present
  const floor = [
    { key: 'agpl_floor', text: 'CloudCLI（claudecodeui）为 AGPL：TAKT 只提供安装命令与隧道，不内嵌其源码。', from: ['claudecodeui'] },
    { key: 'gpl_floor', text: 'Claude-Guardian 为 GPL：只吸收公开实践，不嵌入其脚本。', from: ['claude-guardian'] },
    { key: 'faswitch_floor', text: 'FAswitch 的多账号档案、登录钩子、降智/KYC 等不纳入 TAKT。', from: ['faswitch'] },
  ];
  for (const f of floor) {
    if (!byKey.has(f.key)) byKey.set(f.key, f);
  }
  state.digestNotes = [...byKey.values()];
  const digestPath = path.join(dirRoot(), 'rules-digest.json');
  fs.writeFileSync(digestPath, `${JSON.stringify({ at: new Date().toISOString(), notes: state.digestNotes }, null, 2)}\n`, 'utf8');
}

async function syncRules(ids, opts = {}) {
  const force = !!opts.force;
  const state = loadState();
  // Ensure we have SHAs before sync
  const needCheck = WATCHLIST.some((w) => {
    if (ids && ids.length && !ids.includes(w.id)) return false;
    const e = state.repos[w.id];
    return !e || !e.sha;
  });
  if (needCheck) await checkUpdates();
  const fresh = loadState();
  const targets = WATCHLIST.filter((w) => !ids || !ids.length || ids.includes(w.id));
  const results = [];
  for (const w of targets) {
    try {
      results.push(await syncOne(w, fresh, force));
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      fresh.repos[w.id] = { ...(fresh.repos[w.id] || {}), error: msg, status: 'error' };
      results.push({ id: w.id, skipped: false, error: msg });
    }
  }
  rebuildDigest(fresh);
  fresh.syncedAt = new Date().toISOString();
  saveState(fresh);
  const out = listStatus();
  out.results = results;
  return out;
}

function getDigestNotes() {
  const state = loadState();
  return state.digestNotes || [];
}

function getUpdatesSummary(extraRemote = null) {
  const state = loadState();
  const up = listStatus();
  const rem = { ...(state.remoteInstalled || {}) };
  if (extraRemote && typeof extraRemote === 'object') {
    for (const [k, v] of Object.entries(extraRemote)) {
      if (v !== null && v !== undefined && v !== '') rem[k] = v;
    }
  }
  const npm = state.npmLatest || {};
  const cloudLatest = npm.cloudcli || (state.repos && state.repos.claudecodeui && state.repos.claudecodeui.npmVersion) || null;
  const claudeLatest = npm.claudeCode || null;

  const claudeInstalled = rem.claudeCode ? (String(rem.claudeCode).match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0] || String(rem.claudeCode)) : null;
  const cloudInstalled = rem.cloudcli ? (String(rem.cloudcli).match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0] || String(rem.cloudcli)) : null;

  const claudeHasUp = compareSemverLt(claudeInstalled, claudeLatest);
  const cloudHasUp = compareSemverLt(cloudInstalled, cloudLatest);

  const tools = [
    {
      id: 'claude-code',
      label: 'Claude Code CLI（VPS 远端引擎）',
      installed: claudeInstalled,
      latest: claudeLatest,
      hasUpdate: claudeHasUp,
      statusLabel: !claudeInstalled ? '待检测' : (claudeHasUp ? '有新版本' : (claudeLatest ? '已是最新' : '已安装')),
    },
    {
      id: 'cloudcli',
      label: 'CloudCLI 网页工作台（VPS 独立守护）',
      installed: cloudInstalled,
      latest: cloudLatest,
      hasUpdate: cloudHasUp,
      runtimeKind: rem.runtimeKind || null,
      statusLabel: !cloudInstalled ? '待检测' : (cloudHasUp ? '有新版本' : (cloudLatest ? '已是最新' : '已安装')),
    },
  ];

  const app = appUpdater.getAppUpdateSummary();
  const appUpdatesCount = app && app.hasUpdate ? 1 : 0;
  const toolUpdatesCount = tools.filter((t) => t.hasUpdate).length;
  const repoUpdatesCount = (up.repos || []).filter((r) => r.status === 'updated').length;
  const totalUpdates = appUpdatesCount + toolUpdatesCount + repoUpdatesCount;

  return {
    ok: true,
    checkedAt: state.checkedAt || (npm && npm.checkedAt) || null,
    syncedAt: state.syncedAt || null,
    remoteCheckedAt: rem.checkedAt || null,
    totalUpdates,
    appUpdatesCount,
    toolUpdatesCount,
    repoUpdatesCount,
    app,
    tools,
    upstream: up,
  };
}

module.exports = {
  WATCHLIST,
  listStatus,
  checkUpdates,
  checkNpmToolVersions,
  recordRemoteInstalled,
  getUpdatesSummary,
  syncRules,
  getDigestNotes,
  loadState,
};
