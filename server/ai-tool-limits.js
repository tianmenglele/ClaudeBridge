'use strict';
/**
 * Multi-AI tool subscription & quota probe for AionUi (PC + Mobile WebUI).
 * Covers: VPS Claude, Cursor, Grok Build, Antigravity, Codex, Gemini CLI.
 * Zero third-party deps; every child spawn sets windowsHide: true.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const CACHE_TTL_MS = 30 * 1000;
const FORCE_COOLDOWN_MS = 5 * 1000;
const FETCH_TIMEOUT_MS = 8000;
const READER_BUDGET_MS = 15000;
const AGY_READER_BUDGET_MS = 22000;
const AGY_CLI_COOLDOWN_MS = 45 * 1000;
const AGY_CLI_FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const AGY_CLI_MAX_FAIL_COOLDOWN_MS = 60 * 60 * 1000;
const AGY_CLI_UNAUTH_COOLDOWN_MS = 5 * 60 * 1000;
const AGY_CLI_FORCE_MIN_COOLDOWN_MS = 10 * 1000;
const TOOL_ORDER = ['claude', 'cursor', 'grok', 'antigravity', 'codex', 'gemini'];

let _cache = { at: 0, forceAt: 0, value: null };
const _limitsUpdatedListeners = new Set();

function invalidateCache() {
  if (_cache && typeof _cache === 'object') {
    _cache.at = 0;
  }
}

function onLimitsUpdated(fn) {
  if (typeof fn !== 'function') return () => {};
  _limitsUpdatedListeners.add(fn);
  return () => { _limitsUpdatedListeners.delete(fn); };
}

function emitLimitsUpdated(payload) {
  for (const fn of Array.from(_limitsUpdatedListeners)) {
    try { fn(payload); } catch { /* isolate listener errors */ }
  }
}

try {
  const _cu = require('./claude-usage');
  if (_cu && typeof _cu.onUsageRefreshed === 'function') {
    _cu.onUsageRefreshed(() => invalidateCache());
  }
} catch { /* optional during isolated tests */ }
let _inFlight = null;
let _inFlightForce = false;
let _agyCliOkAt = 0;
let _agyCliFailAt = 0;
let _agyCliFailStreak = 0;
let _agyUnauthAt = 0;
let _agyTimeoutBlockedAt = 0;
let _agyLastGood = null;
let _proxyCache = { at: 0, url: null };
let _lastSnapshotWriteAt = 0;

function agyFailCooldownMs(streak) {
  const step = Math.max(0, Math.min((Number(streak) || 1) - 1, 3));
  return Math.min(AGY_CLI_MAX_FAIL_COOLDOWN_MS, AGY_CLI_FAIL_COOLDOWN_MS * (2 ** step));
}

function taktHome() {
  return require('../config').resolveDataHome();
}

function cacheFilePath() {
  return path.join(taktHome(), 'ai-tool-limits.json');
}

function limitsSnapshotPath() {
  return path.join(taktHome(), 'ai-limits-snapshot.json');
}

function getCachedToolLimits() {
  return _cache.value || null;
}

function writeLimitsSnapshotBestEffort(payload) {
  try {
    const now = Date.now();
    if (now - _lastSnapshotWriteAt < 15000) return false;
    if (!payload || !Array.isArray(payload.tools)) return false;
    const slim = {
      fetchedAt: payload.fetchedAt || new Date().toISOString(),
      writtenAt: new Date().toISOString(),
      tools: payload.tools.map((t) => ({
        id: t.id,
        status: t.status,
        stale: Boolean(t.stale),
        windows: Array.isArray(t.windows)
          ? t.windows.map((w) => ({
            kind: w.kind,
            label: w.label,
            remainingPercent: clampPct(w.remainingPercent),
          }))
          : [],
      })),
    };
    const fp = limitsSnapshotPath();
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(slim, null, 2)}\n`, 'utf8');
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmp, fp);
        _lastSnapshotWriteAt = now;
        return true;
      } catch (err) {
        const code = err && err.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          try { fs.unlinkSync(fp); } catch { /* ignore */ }
          continue;
        }
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw err;
      }
    }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    return false;
  } catch {
    return false;
  }
}

function num(v) {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function clampPct(v) {
  const n = num(v);
  if (n === null) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function pctFromUsedLimit(used, limit) {
  const u = num(used);
  const l = num(limit);
  if (u === null || !l || l <= 0) return null;
  return clampPct((u / l) * 100);
}

function toEpochSec(v) {
  const n = num(v);
  if (n !== null) {
    if (n <= 0) return null;
    return n > 1e11 ? Math.round(n / 1000) : Math.round(n);
  }
  if (typeof v === 'string' && v.trim()) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return Math.round(ms / 1000);
  }
  return null;
}

function jwtInfo(token) {
  try {
    if (typeof token !== 'string' || !token.includes('.')) return null;
    const parts = token.split('.');
    if (parts.length < 2) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function isTokenUsable(token, now = Date.now()) {
  if (typeof token !== 'string' || !token.trim()) return false;
  const claims = jwtInfo(token);
  const exp = num(claims && claims.exp);
  if (exp !== null) {
    const expMs = exp > 1e11 ? exp : exp * 1000;
    return expMs > now + 60 * 1000;
  }
  return true;
}

function makeWindow(kind, label, usedPercent, resetsAt = null, windowMinutes = null, detail = null) {
  const used = clampPct(usedPercent);
  if (used === null) return null;
  const rem = Math.max(0, Math.min(100, Math.round(100 - used)));
  return {
    kind: String(kind || 'window'),
    label: String(label || kind || '额度'),
    usedPercent: used,
    remainingPercent: rem,
    resetsAt: toEpochSec(resetsAt),
    windowMinutes: num(windowMinutes),
    detail: detail ? String(detail) : null,
  };
}

function expirePastWindows(tool, now = Date.now()) {
  if (!tool || !Array.isArray(tool.windows)) return tool;
  let changed = false;
  const windows = tool.windows.map((w) => {
    if (w && w.resetsAt && w.resetsAt * 1000 <= now) {
      changed = true;
      return { ...w, usedPercent: 0, remainingPercent: 100, resetsAt: null };
    }
    return w;
  });
  return changed ? finalizeTool({ ...tool, windows }) : tool;
}

function computeStatus(tool) {
  const windows = Array.isArray(tool.windows) ? tool.windows : [];
  if (windows.length === 0) {
    if (tool.stale && tool.why) return 'error';
    if (tool.id === 'grok' && /^free$/i.test(String(tool.plan || ''))) return 'warn';
    return 'info';
  }
  const minRem = Math.min(...windows.map((w) => Number(w.remainingPercent)));
  if (!Number.isFinite(minRem)) return 'info';
  if (minRem < 20) return 'limited';
  if (minRem < 50) return 'warn';
  return 'ok';
}

function windowSortRank(w) {
  if (!w || typeof w !== 'object') return 99;
  const k = String(w.kind || '').toLowerCase();
  const l = String(w.label || '');
  const mins = num(w.windowMinutes != null ? w.windowMinutes : w.windowMins);
  if (k === 'fivehour' || /(?:^|-)5h$/.test(k) || /\b5h\b/i.test(l)) return 10;
  if (mins !== null && mins > 0 && mins <= 360) return 15;
  if (k === 'sevenday' || k === 'gemini-weekly') return 20;
  if (k.startsWith('scoped-')) return 22;
  if (/weekly$/.test(k) || /周/.test(l)) return 24;
  if (mins !== null && mins > 360) return 25;
  return 30;
}

function finalizeTool(raw) {
  if (!raw) return null;
  const windows = (Array.isArray(raw.windows) ? raw.windows : [])
    .filter(Boolean)
    .map((w, idx) => ({ w, idx }))
    .sort((a, b) => (windowSortRank(a.w) - windowSortRank(b.w)) || (a.idx - b.idx))
    .map((x) => x.w);
  const tool = {
    id: String(raw.id),
    name: String(raw.name || raw.id),
    plan: raw.plan ? String(raw.plan) : null,
    account: raw.account ? String(raw.account) : null,
    status: 'info',
    stale: !!raw.stale,
    balanceUsd: num(raw.balanceUsd),
    why: raw.why ? String(raw.why) : null,
    at: num(raw.at) || Date.now(),
    windows,
  };
  tool.status = raw.status || computeStatus(tool);
  return tool;
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeProxyValue(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (s.includes('=')) {
    const parts = s.split(';').map((x) => x.trim()).filter(Boolean);
    const pick = parts.find((x) => /^https=/i.test(x)) || parts.find((x) => /^http=/i.test(x)) || parts[0];
    s = pick ? pick.replace(/^[a-z]+=/i, '').trim() : '';
  }
  if (!s) return null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) {
      return `${u.protocol}//${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`;
    }
  } catch { /* ignore */ }
  return null;
}

async function resolveProxyUrl(env = process.env) {
  const fromEnv = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  const normalizedEnv = normalizeProxyValue(fromEnv);
  if (normalizedEnv) return normalizedEnv;
  if (_proxyCache.at && Date.now() - _proxyCache.at < 60000) return _proxyCache.url;
  let found = null;
  if (process.platform === 'win32') {
    found = await new Promise((resolve) => {
      execFile(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { windowsHide: true, timeout: 2000 },
        (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const text = String(stdout);
          const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(text);
          if (!enabled) return resolve(null);
          const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(text);
          resolve(m ? normalizeProxyValue(m[1]) : null);
        }
      );
    });
  }
  _proxyCache = { at: Date.now(), url: found };
  return found;
}

function httpsViaProxy(urlStr, init, proxyUrl) {
  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(urlStr);
      proxy = new URL(proxyUrl);
    } catch (e) {
      return reject(e);
    }
    const targetPort = Number(target.port) || 443;
    const proxyPort = Number(proxy.port) || 80;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: { Host: `${target.hostname}:${targetPort}` },
      timeout: FETCH_TIMEOUT_MS,
    });
    connectReq.on('timeout', () => {
      connectReq.destroy(new Error('proxy connect timeout'));
    });
    connectReq.on('error', fail);
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return fail(new Error(`proxy CONNECT ${res.statusCode}`));
      }
      const reqHeaders = { ...(init.headers || {}), Host: target.host };
      if (init.body != null && reqHeaders['Content-Length'] == null && reqHeaders['content-length'] == null) {
        reqHeaders['Content-Length'] = String(Buffer.byteLength(String(init.body)));
      }
      const tlsReq = https.request({
        socket,
        servername: target.hostname,
        host: target.hostname,
        port: targetPort,
        path: target.pathname + target.search,
        method: init.method || 'GET',
        headers: reqHeaders,
        timeout: FETCH_TIMEOUT_MS,
      }, (pRes) => {
        const chunks = [];
        pRes.on('error', fail);
        pRes.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        pRes.on('end', () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          const code = Number(pRes.statusCode) || 0;
          resolve({ status: code, ok: code >= 200 && code < 300, json });
        });
      });
      tlsReq.on('timeout', () => {
        tlsReq.destroy(new Error('proxy request timeout'));
      });
      tlsReq.on('error', fail);
      if (init.body != null) tlsReq.write(init.body);
      tlsReq.end();
    });
    connectReq.end();
  });
}

async function askJson(url, init = {}) {
  let directTimeoutMs = FETCH_TIMEOUT_MS;
  try {
    const u = new URL(url);
    const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
    if (u.protocol === 'https:' && !isLoopback) {
      const proxyUrl = await resolveProxyUrl();
      if (proxyUrl) {
        try {
          return await httpsViaProxy(url, init, proxyUrl);
        } catch {
          // 代理失败后收紧直连超时，避免双重长超时拖爆外层预算。
          directTimeoutMs = Math.min(FETCH_TIMEOUT_MS, 4500);
        }
      }
    }
  } catch { /* fallback */ }
  const r = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(directTimeoutMs),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, ok: r.ok, json };
}

async function readDiskCache() {
  const j = await readJsonSafe(cacheFilePath());
  return j && typeof j === 'object' ? j : {};
}

async function writeDiskCache(byId) {
  try {
    const file = cacheFilePath();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 10)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(byId, null, 2), 'utf8');
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fsp.rename(tmp, file);
        return;
      } catch (err) {
        const code = err && err.code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
          try { await fsp.unlink(file); } catch { /* ignore */ }
          continue;
        }
        try { await fsp.unlink(tmp); } catch { /* ignore */ }
        break;
      }
    }
  } catch { /* ignore */ }
}

function maskEmail(email) {
  const s = String(email || '').trim();
  if (!s) return null;
  const at = s.indexOf('@');
  if (at <= 0) return s[0] + '***';
  return `${s.slice(0, 1)}***@${s.slice(at + 1)}`;
}

// ---------------------------------------------------------------------------
// 1. VPS Claude
// ---------------------------------------------------------------------------
function normalizeClaudeUsage(res, at) {
  if (!res || typeof res !== 'object') return null;
  const parsedTs = at === undefined
    ? Date.parse(String(res.windowsFetchedAt || res.fetchedAt || ''))
    : NaN;
  const resolvedAt = at !== undefined
    ? at
    : (Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : Date.now());
  const acc = res.account || {};
  const wMap = res.windows || {};
  const windows = [];
  const pushWin = (kind, label, obj, mins) => {
    if (!obj || typeof obj !== 'object') return;
    const rawPct = obj.pct != null ? obj.pct : (obj.usedPercent != null ? obj.usedPercent : obj.utilization);
    const used = num(rawPct);
    if (used === null) return;
    const isFraction = obj.pct == null && obj.usedPercent == null && obj.utilization != null && used > 0 && used < 1;
    const pct = isFraction ? used * 100 : used;
    let detail = null;
    if (obj.usedCredits != null && obj.monthlyLimit != null) {
      const u = num(obj.usedCredits);
      const l = num(obj.monthlyLimit);
      if (u !== null && l !== null) detail = `$${(u / 100).toFixed(2)} / $${(l / 100).toFixed(2)}`;
    }
    const win = makeWindow(kind, label, pct, obj.resetsAt || obj.resets_at, mins, detail);
    if (win) windows.push(win);
  };
  pushWin('fiveHour', '5h 窗口', wMap.fiveHour, 300);
  pushWin('sevenDay', '本周总额', wMap.sevenDay, 10080);
  if (Array.isArray(wMap.scoped)) {
    for (const sc of wMap.scoped) {
      if (!sc || typeof sc !== 'object') continue;
      const name = String(sc.name || sc.displayName || sc.id || '').trim();
      if (!name) continue;
      const slug = String(sc.id || name).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
      const cap = num(sc.allowancePercentOfWeekly);
      const detail = cap !== null ? `占每周上限 ${Math.round(cap)}%` : null;
      const rawUsed = sc.pct != null ? sc.pct : (sc.usedPercent != null ? sc.usedPercent : sc.utilization);
      const usedVal = num(rawUsed);
      if (usedVal === null) continue;
      const scIsFraction = sc.pct == null && sc.usedPercent == null && sc.utilization != null && usedVal > 0 && usedVal < 1;
      const scPct = scIsFraction ? usedVal * 100 : usedVal;
      const win = makeWindow(`scoped-${slug}`, name, scPct, sc.resetsAt || sc.resets_at, 10080, detail);
      if (win) windows.push(win);
    }
  }
  pushWin('opus', '本周 · Opus', wMap.opus, 10080);
  pushWin('sonnet', '本周 · Sonnet', wMap.sonnet, 10080);
  if (wMap.extraUsage && wMap.extraUsage.isEnabled) {
    pushWin('extraUsage', '超额加购', wMap.extraUsage, 43200);
  }
  const plan = acc.subscription || acc.tier || null;
  if (!acc.loggedIn && !windows.length && !plan) return null;
  const email = acc.maskedEmail || maskEmail(acc.email) || null;
  let why = res.oauthNote ? String(res.oauthNote) : null;
  if (!windows.length && !why) {
    why = acc.loggedIn ? '暂未获取到 Claude 周期窗口，请稍后刷新' : null;
  } else if (res.windowsStale && !why) {
    why = '暂沿用上次额度缓存，稍后自动同步';
  }
  return finalizeTool({
    id: 'claude',
    name: 'VPS Claude',
    plan,
    account: email,
    stale: !!res.windowsStale,
    why,
    at: resolvedAt,
    windows,
  });
}

async function readVpsClaude(deps, { force = false } = {}) {
  if (!deps || !deps.claudeUsage || typeof deps.claudeUsage.fetchClaudeUsage !== 'function') {
    return null;
  }
  const res = await deps.claudeUsage.fetchClaudeUsage(
    { vpsWizard: deps.vpsWizard, getChatsRoot: deps.getChatsRoot },
    { force, awaitRefresh: true, maxAgeMs: CACHE_TTL_MS }
  );
  return normalizeClaudeUsage(res);
}

// ---------------------------------------------------------------------------
// 2. Cursor
// ---------------------------------------------------------------------------
function cursorPaths(env = process.env) {
  const home = env.USERPROFILE || os.homedir();
  const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const authPaths = process.platform === 'win32'
    ? [path.join(roaming, 'Cursor', 'auth.json')]
    : [path.join(home, '.cursor', 'auth.json'), path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'cursor', 'auth.json')];
  const dbPath = process.platform === 'win32'
    ? path.join(roaming, 'Cursor', 'User', 'globalStorage', 'state.vscdb')
    : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
      : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  return { authPaths, dbPath };
}

function readCursorEditorSqlite(dbPath) {
  const empty = { token: null, plan: null, email: null, subStatus: null };
  if (!dbPath || !fs.existsSync(dbPath)) return empty;
  let sqliteMod;
  try { sqliteMod = require('node:sqlite'); } catch { return empty; }
  if (!sqliteMod || typeof sqliteMod.DatabaseSync !== 'function') {
    return empty;
  }
  let db;
  try {
    db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(
      "select key, value from ItemTable where key in ('cursorAuth/accessToken', 'cursorAuth/stripeMembershipType', 'cursorAuth/cachedEmail', 'cursorAuth/stripeSubscriptionStatus')"
    ).all();
    const getVal = (k) => {
      const row = rows.find((r) => r.key === k);
      if (!row) return null;
      const v = row.value;
      return typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : null;
    };
    return {
      token: getVal('cursorAuth/accessToken'),
      plan: getVal('cursorAuth/stripeMembershipType'),
      email: getVal('cursorAuth/cachedEmail'),
      subStatus: getVal('cursorAuth/stripeSubscriptionStatus'),
    };
  } catch {
    return empty;
  } finally {
    try { if (db) db.close(); } catch { /* */ }
  }
}

function isPlainJwt(token) {
  return typeof token === 'string' && token.startsWith('eyJ') && token.split('.').length === 3 && isTokenUsable(token);
}

function formatPlanName(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const s = raw.trim().replace(/_/g, ' ');
  return s[0].toUpperCase() + s.slice(1);
}

function parseCursorUsage(usage, planInfo, fallback = {}, at = Date.now()) {
  const info = (planInfo && planInfo.planInfo) || planInfo || {};
  const plan = formatPlanName(info.planName) || formatPlanName(fallback.plan) || null;
  const u = usage && usage.planUsage;
  if (!u || typeof u !== 'object') {
    return finalizeTool({
      id: 'cursor',
      name: 'Cursor',
      plan,
      account: fallback.email ? maskEmail(fallback.email) : null,
      windows: [],
      why: plan ? '已识别套餐，暂未返回用量窗口明细' : null,
      at,
    });
  }
  const weekly = /WEEKLY$/i.test(String(info.includedUsagePeriod || '')) || info.includedUsagePeriod === 2;
  const resetsAt = weekly
    ? (toEpochSec(info.includedUsageResetsAt) || toEpochSec(usage.billingCycleEnd))
    : (toEpochSec(usage.billingCycleEnd) || toEpochSec(info.billingCycleEnd));
  const mins = weekly ? 10080 : 43200;

  const auto = clampPct(u.autoPercentUsed);
  const api = clampPct(u.apiPercentUsed);
  const spentCents = num(u.includedSpend);
  const limitCents = num(u.limit);
  const spendDetail = (spentCents !== null && limitCents !== null && limitCents > 0)
    ? `$${(spentCents / 100).toFixed(2)} / $${(limitCents / 100).toFixed(2)}`
    : null;
  const total = (spentCents !== null && limitCents !== null && limitCents > 0)
    ? clampPct((spentCents / limitCents) * 100)
    : clampPct(u.totalPercentUsed);

  const windows = [];
  if (auto !== null || api !== null) {
    if (auto !== null) windows.push(makeWindow('auto', 'Cursor 模型', auto, resetsAt, mins));
    if (api !== null) windows.push(makeWindow('api', '第三方模型', api, resetsAt, mins, spendDetail));
  } else if (total !== null) {
    windows.push(makeWindow('total', weekly ? '本周额度' : '本月总额', total, resetsAt, mins, spendDetail));
  }
  return finalizeTool({
    id: 'cursor',
    name: 'Cursor',
    plan,
    account: fallback.email ? maskEmail(fallback.email) : null,
    windows,
    why: windows.length ? null : 'Cursor 本周期暂无公开额度窗口',
    at,
  });
}

async function readCursor(env = process.env) {
  const { authPaths, dbPath } = cursorPaths(env);
  let agentToken = null;
  let authEmail = null;
  let storedInOsSecret = false;
  for (const p of authPaths) {
    const j = await readJsonSafe(p);
    if (j && j.storedIn === 'os-secret-store') storedInOsSecret = true;
    if (j && typeof j.accessToken === 'string' && j.accessToken) {
      agentToken = j.accessToken;
      if (typeof j.email === 'string' && j.email) authEmail = j.email;
      break;
    }
  }
  const editor = readCursorEditorSqlite(dbPath);
  const email = authEmail || editor.email;
  const knownPlan = formatPlanName(editor.plan);
  const candidates = [];
  for (const t of [agentToken, editor.token]) {
    if (isPlainJwt(t) && !candidates.includes(t)) candidates.push(t);
  }
  if (!candidates.length) {
    if (!knownPlan && !email && !storedInOsSecret && editor.subStatus !== 'active') return null;
    return finalizeTool({
      id: 'cursor',
      name: 'Cursor',
      plan: knownPlan || 'Active',
      account: email ? maskEmail(email) : null,
      status: 'info',
      stale: false,
      windows: [],
      why: '已激活订阅（新版 Cursor 凭据加密存放在系统密钥库，用量明细请在 cursor.com/dashboard 查看）',
    });
  }
  const askCursorWith = async (tok, method) => {
    return askJson(`https://api2.cursor.sh/aiserver.v1.DashboardService/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok}`,
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
      },
      body: '{}',
    }).catch(() => ({ status: 0, ok: false, json: null }));
  };
  let usageRes = { status: 0, ok: false, json: null };
  let planRes = { status: 0, ok: false, json: null };
  for (const tok of candidates) {
    [usageRes, planRes] = await Promise.all([
      askCursorWith(tok, 'GetCurrentPeriodUsage'),
      askCursorWith(tok, 'GetPlanInfo'),
    ]);
    if (usageRes.ok || planRes.ok) break;
    if (usageRes.status !== 401 && usageRes.status !== 403 && planRes.status !== 401 && planRes.status !== 403) break;
  }
  if (!usageRes.ok && !planRes.ok) {
    const expired = [usageRes.status, planRes.status].some((s) => s === 401 || s === 403);
    return finalizeTool({
      id: 'cursor',
      name: 'Cursor',
      plan: knownPlan,
      account: email ? maskEmail(email) : null,
      windows: [],
      stale: true,
      why: expired ? 'Cursor 登录凭据已过期，在 Cursor 里重新登录后自动同步' : 'Cursor 账单接口暂未响应',
    });
  }
  return parseCursorUsage(usageRes.json, planRes.json, { plan: knownPlan, email });
}

// ---------------------------------------------------------------------------
// 3. Grok Build
// ---------------------------------------------------------------------------
function grokHomeDir(env = process.env) {
  return env.GROK_HOME || path.join(env.USERPROFILE || os.homedir(), '.grok');
}

function readGrokSettingsTier(homeDir) {
  try {
    const raw = fs.readFileSync(path.join(homeDir, 'settings_cache.json'), 'utf8');
    const outer = JSON.parse(raw);
    const payload = typeof outer.payload === 'string' ? JSON.parse(outer.payload) : outer;
    const tier = payload && payload.settings && (payload.settings.subscription_tier_display || payload.settings.subscription_tier);
    return typeof tier === 'string' && tier.trim() ? tier.trim() : null;
  } catch {
    return null;
  }
}

function pickGrokAuthEntry(all) {
  if (!all || typeof all !== 'object') return null;
  const rank = ([scope, a]) => {
    if (scope === 'https://auth.x.ai' || scope.startsWith('https://auth.x.ai::')) return 0;
    if (/auth\.x\.ai/.test(String((a && a.oidc_issuer) || ''))) return 1;
    if (scope.startsWith('https://accounts.x.ai')) return 2;
    return 3;
  };
  const entries = Object.entries(all).filter(([, a]) => a && typeof a === 'object' && a.auth_mode !== 'api_key');
  const sorted = entries.filter((e) => rank(e) < 3).sort((a, b) => rank(a) - rank(b));
  return sorted[0] ? sorted[0][1] : null;
}

function parseGrokBilling(j, fallbackPlan = null, at = Date.now()) {
  const c = (j && j.config) || j || {};
  const amount = (v) => num((v && v.val != null) ? v.val : v);
  const type = String((c.currentPeriod && c.currentPeriod.type) || '');
  const weekly = /WEEK/i.test(type) || (c.isUnifiedBillingUser === true && !/MONTH/i.test(type));
  const endSec = toEpochSec((c.currentPeriod && c.currentPeriod.end) || c.billingPeriodEnd || (c.billingCycle && c.billingCycle.billingPeriodEnd));
  let usedPct = num(c.creditUsagePercent);
  if (usedPct === null && /WEEK/i.test(type) && endSec !== null) usedPct = 0;

  const windows = [];
  if (usedPct !== null) {
    windows.push(makeWindow(
      'period',
      weekly ? '本周共享池' : (/MONTH/i.test(type) ? '本月总额' : '当前周期'),
      usedPct,
      endSec,
      weekly ? 10080 : (/MONTH/i.test(type) ? 43200 : null)
    ));
  }
  const limit = amount(c.monthlyLimit);
  const spent = amount(c.used != null ? c.used : (c.usage && c.usage.totalUsed));
  if (limit && spent !== null && !windows.some((w) => w.kind === 'monthly' || w.label === '本月总额')) {
    const detail = `$${(spent / 100).toFixed(2)} / $${(limit / 100).toFixed(2)}`;
    windows.push(makeWindow('monthly', '本月限额', pctFromUsedLimit(spent, limit), toEpochSec(c.billingPeriodEnd || (c.billingCycle && c.billingCycle.billingPeriodEnd)), 43200, detail));
  }
  const prepaid = amount(c.prepaidBalance);
  const tier = c.subscriptionTier || c.subscription_tier_display || fallbackPlan || null;
  const isFree = /^free$/i.test(String(tier || ''));
  let why = null;
  if (isFree && !windows.length) {
    why = '当前 grok CLI 为免费档（24h 滚动 60 万 token 免费额度，不显示总量），未绑定付费订阅';
  }
  return finalizeTool({
    id: 'grok',
    name: 'Grok Build',
    plan: tier,
    balanceUsd: prepaid ? prepaid / 100 : null,
    windows,
    why,
    at,
  });
}

async function readGrok(env = process.env) {
  const homeDir = grokHomeDir(env);
  const fallbackTier = readGrokSettingsTier(homeDir);
  let all = null;
  try {
    all = env.GROK_AUTH ? JSON.parse(env.GROK_AUTH) : null;
  } catch { all = null; }
  if (!all) all = await readJsonSafe(path.join(homeDir, 'auth.json'));
  if (!all || typeof all !== 'object') {
    return null;
  }
  const entry = pickGrokAuthEntry(all);
  if (!entry || !entry.key) {
    return null;
  }
  const exp = entry.expires_at
    ? Date.parse(entry.expires_at)
    : (Date.parse(String(entry.create_time || '')) + 30 * 86400 * 1000);
  if (Number.isFinite(exp) && exp - 300000 <= Date.now()) {
    return finalizeTool({
      id: 'grok',
      name: 'Grok Build',
      plan: fallbackTier,
      windows: [],
      stale: true,
      why: 'Grok Build 登录已过期，运行一次 grok 后自动刷新',
    });
  }
  const baseRaw = env.GROK_CLI_CHAT_PROXY_BASE_URL || 'https://cli-chat-proxy.grok.com/v1';
  let base = 'https://cli-chat-proxy.grok.com/v1';
  try {
    const u = new URL(baseRaw);
    if (u.protocol === 'https:' && (u.hostname === 'grok.com' || u.hostname.endsWith('.grok.com') || u.hostname === 'x.ai' || u.hostname.endsWith('.x.ai'))) {
      base = baseRaw.replace(/\/+$/, '');
    }
  } catch { /* use default */ }
  const headers = {
    Authorization: `Bearer ${entry.key}`,
    Accept: 'application/json',
    'X-XAI-Token-Auth': 'xai-grok-cli',
    ...(entry.user_id ? { 'x-userid': String(entry.user_id) } : {}),
  };
  let r = await askJson(`${base}/billing?format=credits`, { headers }).catch(() => ({ status: 0, json: null }));
  if (r.status === 403 && /privacy-mode/i.test(JSON.stringify(r.json || ''))) {
    return finalizeTool({
      id: 'grok',
      name: 'Grok Build',
      plan: fallbackTier,
      windows: [],
      why: '请在 xAI 账号开启 Privacy Mode 以查询 Grok Build 额度',
    });
  }
  if (r.status === 200 && !parseGrokBilling(r.json, fallbackTier).windows.length) {
    const plain = await askJson(`${base}/billing`, { headers }).catch(() => ({ status: 0, json: null }));
    if (plain.status === 200 && parseGrokBilling(plain.json, fallbackTier).windows.length) r = plain;
  }
  if (r.status !== 200) {
    return finalizeTool({
      id: 'grok',
      name: 'Grok Build',
      plan: fallbackTier,
      windows: [],
      stale: true,
      why: r.status === 401 || r.status === 403
        ? 'Grok Build 登录已失效，需重新 grok login'
        : 'Grok Build 账单接口暂未返回数据',
    });
  }
  return parseGrokBilling(r.json, fallbackTier);
}

// ---------------------------------------------------------------------------
// 4. Antigravity
// ---------------------------------------------------------------------------
const AGY_HOSTS = ['https://daily-cloudcode-pa.googleapis.com', 'https://cloudcode-pa.googleapis.com'];
const AGY_AGENT = `antigravity/hub/2.24.0 (aidev_client; os_type=${process.platform}; arch=${process.arch}; cl=963137146)`;
const AGY_WINDOW_LABELS = { '5h': ['5h', 300], daily: ['每日', 1440], weekly: ['本周', 10080], monthly: ['本月', 43200] };

function decodeKeyringPayload(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('go-keyring-base64:')) s = Buffer.from(s.slice(18), 'base64').toString('utf8');
  else if (s.startsWith('go-keyring-encoded:')) s = Buffer.from(s.slice(19), 'hex').toString('utf8');
  try {
    const v = JSON.parse(s);
    const t = v && typeof v === 'object' ? (v.token && typeof v.token === 'object' ? v.token : v) : null;
    if (!t || typeof t.access_token !== 'string' || !t.access_token) return null;
    const exp = typeof t.expiry === 'string' ? Date.parse(t.expiry) : num(t.expiry_date != null ? t.expiry_date : t.expiry);
    const str = (x) => (typeof x === 'string' && x.trim() ? x.trim() : null);
    return {
      authMethod: str(v.auth_method) || '',
      accessToken: t.access_token,
      expiresAt: exp && Number.isFinite(exp) ? (exp > 1e11 ? exp : exp * 1000) : null,
      projectId: str(v.project_id),
      tier: str(v.tier_display_name),
    };
  } catch {
    return null;
  }
}

function parseAntigravityQuota(j, fallbackPlan = null, askedAt = Date.now()) {
  const rawData = (j && j.command && j.command.data) || (j && j.data) || j || {};
  const data = (rawData && (rawData.quotaSummary || rawData.quota_summary)) || rawData;
  const groups = Array.isArray(data.groups) && data.groups.some((g) => Array.isArray(g && g.buckets))
    ? data.groups
    : (Array.isArray(data.buckets) ? [{ buckets: data.buckets }] : []);
  const windows = [];
  if (groups.length) {
    for (const g of groups) {
      const group = String((g && (g.displayName || g.display_name || g.name)) || '')
        .replace(/\s+models?$/i, '')
        .trim();
      for (const b of Array.isArray(g && g.buckets) ? g.buckets : []) {
        const left = num(b && (b.remainingFraction != null ? b.remainingFraction : b.remaining_fraction));
        if (left === null || (b && b.disabled === true)) continue;
        const winKey = String((b && (b.window || b.refreshWindowLabel || b.refresh_window_label)) || '').toLowerCase();
        const hm = /^(\d+)\s*h$/.exec(winKey);
        const mapped = AGY_WINDOW_LABELS[winKey] || (hm ? [`${hm[1]}h`, Number(hm[1]) * 60] : [String((b && (b.displayName || b.name || b.window || b.refreshWindowLabel || b.refresh_window_label)) || '额度'), null]);
        const [label, mins] = mapped;
        let reset = toEpochSec(b && (b.resetTime || b.reset_time));
        if (left >= 1 && mins && reset !== null && b.description === undefined && Math.abs(reset * 1000 - askedAt - mins * 60000) <= 60000) {
          reset = null;
        }
        const usedPct = Math.max(0, Math.min(100, (1 - left) * 100));
        const kind = String((b && (b.bucketId || b.id)) || '') || `${group}-${winKey}`;
        windows.push(makeWindow(kind, group ? `${label} · ${group}` : label, usedPct, reset, mins));
      }
    }
  } else if (data.models && typeof data.models === 'object') {
    const best = new Map();
    for (const [id, m] of Object.entries(data.models)) {
      const provider = String((m && m.modelProvider) || '');
      const family = provider === 'MODEL_PROVIDER_GOOGLE' || id.startsWith('gemini-')
        ? 'gemini'
        : (/ANTHROPIC|OPENAI/.test(provider) || /^(claude|gpt)-/.test(id) ? '3p' : null);
      const left = num(m && m.quotaInfo && m.quotaInfo.remainingFraction);
      const reset = toEpochSec(m && m.quotaInfo && m.quotaInfo.resetTime);
      if (!family || left === null || reset === null) continue;
      const weekly = reset * 1000 - askedAt > 6 * 3600 * 1000;
      if (!weekly && left >= 1) continue;
      const kind = `${family}-${weekly ? 'weekly' : '5h'}`;
      const label = `${weekly ? '本周' : '5h'} · ${family === 'gemini' ? 'Gemini' : 'Claude / GPT'}`;
      const win = makeWindow(kind, label, Math.max(0, Math.min(100, (1 - left) * 100)), left >= 1 ? null : reset, weekly ? 10080 : 300);
      const prev = best.get(kind);
      if (win && (!prev || win.usedPercent > prev.usedPercent)) best.set(kind, win);
    }
    windows.push(...best.values());
  }
  const plan = [
    data.plan,
    data.tier,
    data.tier_name,
    data.tierDisplayName,
    rawData.plan,
    rawData.tier,
    rawData.tierDisplayName,
    j && j.plan,
    j && j.tierDisplayName,
    fallbackPlan,
  ].find((v) => typeof v === 'string' && v.trim()) || null;
  return finalizeTool({
    id: 'antigravity',
    name: 'Antigravity',
    plan,
    windows: windows.filter(Boolean),
    at: askedAt,
  });
}

function findAgyBin(env = process.env) {
  const local = env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), 'AppData', 'Local');
  const candidate = path.join(local, 'agy', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  if (fs.existsSync(candidate)) return candidate;
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const name of (process.platform === 'win32' ? ['agy.exe', 'agy.cmd'] : ['agy'])) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

async function runAgyUsageCli(bin, env = process.env, opts = {}) {
  const force = !!(opts && opts.force);
  const cached = (opts && opts.cached) || null;
  const fallbackTool = _agyLastGood || cached || null;
  const now = Date.now();
  if (_agyTimeoutBlockedAt && now - _agyTimeoutBlockedAt < AGY_CLI_MAX_FAIL_COOLDOWN_MS) {
    if (!force || now - _agyTimeoutBlockedAt < AGY_CLI_FAIL_COOLDOWN_MS) {
      return { ok: false, unauthenticated: false, timeoutBlocked: true, tool: fallbackTool };
    }
  }
  if (!force && fallbackTool && _agyCliOkAt && now - _agyCliOkAt < AGY_CLI_COOLDOWN_MS) {
    return { ok: true, unauthenticated: false, tool: fallbackTool };
  }
  if (!force && _agyUnauthAt && now - _agyUnauthAt < AGY_CLI_UNAUTH_COOLDOWN_MS) {
    return { ok: false, unauthenticated: true, tool: null };
  }
  const failWait = force ? AGY_CLI_FORCE_MIN_COOLDOWN_MS : agyFailCooldownMs(_agyCliFailStreak);
  if (_agyCliFailAt && now - _agyCliFailAt < failWait) {
    return { ok: false, unauthenticated: false, tool: fallbackTool };
  }
  const runExecFile = (opts && typeof opts.execFileImpl === 'function') ? opts.execFileImpl : execFile;
  return new Promise((resolve) => {
    runExecFile(
      bin,
      ['usage', '--json'],
      {
        env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        timeout: 12000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const combined = `${stdout || ''}\n${stderr || ''}`;
        if (/Please sign in|UNAUTHENTICATED|Authentication required|not (?:logged|signed) in|Launch the CLI without arguments to sign in/i.test(combined)) {
          _agyLastGood = null;
          _agyCliOkAt = 0;
          _agyUnauthAt = Date.now();
          _agyTimeoutBlockedAt = 0;
          return resolve({ ok: false, unauthenticated: true, tool: null });
        }
        const isKilledTimeout = Boolean(err && (err.killed || err.signal || err.code === 'ETIMEDOUT'));
        if (isKilledTimeout && !String(stdout || '').trim()) {
          _agyTimeoutBlockedAt = Date.now();
          _agyCliFailAt = Date.now();
          _agyCliFailStreak += 1;
          return resolve({ ok: false, unauthenticated: false, timeoutBlocked: true, tool: fallbackTool });
        }
        if (err && !String(stdout || '').trim()) {
          _agyCliFailAt = Date.now();
          _agyCliFailStreak += 1;
          return resolve({ ok: false, unauthenticated: false, tool: fallbackTool });
        }
        const rawOut = String(stdout || '').trim();
        const candidates = [];
        if (rawOut) {
          candidates.push(rawOut);
          const firstBrace = rawOut.indexOf('{');
          const lastBrace = rawOut.lastIndexOf('}');
          if (firstBrace >= 0 && lastBrace > firstBrace) {
            const slice = rawOut.slice(firstBrace, lastBrace + 1);
            if (slice !== rawOut) candidates.push(slice);
          }
          for (const line of rawOut.split(/\r?\n/)) {
            const idx = line.indexOf('{');
            if (idx >= 0) candidates.push(line.slice(idx));
          }
        }
        for (const cand of candidates) {
          try {
            const j = JSON.parse(cand);
            if (j && (!j.status || j.status === 'SUCCESS')) {
              const parsed = parseAntigravityQuota(j);
              if (parsed && parsed.windows.length) {
                _agyLastGood = parsed;
                _agyCliOkAt = Date.now();
                _agyCliFailAt = 0;
                _agyCliFailStreak = 0;
                _agyUnauthAt = 0;
                _agyTimeoutBlockedAt = 0;
                return resolve({ ok: true, unauthenticated: false, tool: parsed });
              }
            }
          } catch { /* next */ }
        }
        _agyCliFailAt = Date.now();
        _agyCliFailStreak += 1;
        resolve({ ok: false, unauthenticated: false, tool: fallbackTool });
      }
    );
  });
}

async function readAntigravity(env = process.env, opts = {}) {
  const gemHome = env.GEMINI_HOME || path.join(env.USERPROFILE || os.homedir(), '.gemini');
  const tokenFile = path.join(gemHome, 'antigravity-cli', 'antigravity-oauth-token');
  const rawToken = await fsp.readFile(tokenFile, 'utf8').catch(() => null);
  const login = rawToken ? decodeKeyringPayload(rawToken) : null;
  const bin = findAgyBin(env);
  if (!login && !bin) {
    try {
      const local = env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), 'AppData', 'Local');
      const agyBinDir = path.join(local, 'agy', 'bin');
      if (fs.existsSync(agyBinDir)) {
        const entries = fs.readdirSync(agyBinDir);
        const hasInterruptedUpdate = entries.some((name) => name === '.new' || /\.old$/i.test(name));
        if (hasInterruptedUpdate) {
          return finalizeTool({
            id: 'antigravity',
            name: 'Antigravity',
            status: 'warn',
            stale: false,
            windows: [],
            why: '检测到 agy.exe 自动更新中断缺失（Local\\agy\\bin 残留 .new/.old），请恢复 agy.exe 后点 ↻ 刷新',
          });
        }
      }
    } catch { /* ignore fs errors */ }
    return null;
  }

  if (login && (login.expiresAt === null || login.expiresAt > Date.now() + 60000)) {
    const hosts = login.authMethod === 'oauth-business' ? [...AGY_HOSTS].reverse() : AGY_HOSTS;
    const headers = {
      Authorization: `Bearer ${login.accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': AGY_AGENT,
    };
    let projectId = login.projectId;
    let plan = login.tier;
    if (!projectId || !plan) {
      const acc = await askJson(`${hosts[0]}/v1internal:loadCodeAssist`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } }),
      }).catch(() => ({ ok: false, json: null }));
      if (acc.ok && acc.json) {
        projectId = projectId || (acc.json.cloudaicompanionProject && acc.json.cloudaicompanionProject.id) || (typeof acc.json.cloudaicompanionProject === 'string' ? acc.json.cloudaicompanionProject : null);
        plan = plan || [acc.json.paidTier && acc.json.paidTier.name, acc.json.currentTier && acc.json.currentTier.name].find((v) => typeof v === 'string' && v.trim()) || null;
      }
    }
    const body = JSON.stringify(projectId ? { project: projectId } : {});
    for (const op of ['retrieveUserQuotaSummary', 'fetchAvailableModels']) {
      const askedAt = Date.now();
      const answers = await Promise.all(
        hosts.map((h) => askJson(`${h}/v1internal:${op}`, { method: 'POST', headers, body }).catch(() => ({ status: 0, ok: false, json: null })))
      );
      const merged = [];
      const seen = new Set();
      let resolvedPlan = plan;
      for (const a of answers) {
        if (!a.ok || !a.json) continue;
        const parsed = parseAntigravityQuota(a.json, resolvedPlan, askedAt);
        if (parsed && parsed.plan && !resolvedPlan) resolvedPlan = parsed.plan;
        for (const w of (parsed && parsed.windows) || []) {
          if (!seen.has(w.kind)) {
            seen.add(w.kind);
            merged.push(w);
          }
        }
      }
      if (merged.length) {
        const resTool = finalizeTool({ id: 'antigravity', name: 'Antigravity', plan: resolvedPlan, windows: merged, at: askedAt });
        _agyLastGood = resTool;
        _agyCliOkAt = Date.now();
        _agyCliFailAt = 0;
        _agyCliFailStreak = 0;
        _agyUnauthAt = 0;
        _agyTimeoutBlockedAt = 0;
        return resTool;
      }
    }
  }

  if (bin) {
    const cliRes = await runAgyUsageCli(bin, env, opts);
    if (cliRes && cliRes.tool) {
      return cliRes.ok ? cliRes.tool : finalizeTool({ ...cliRes.tool, stale: true });
    }
    if (cliRes && cliRes.unauthenticated) {
      return finalizeTool({
        id: 'antigravity',
        name: 'Antigravity',
        status: 'info',
        stale: false,
        windows: [],
        why: 'Antigravity CLI 未登录（请在终端运行 agy 登录后，点右上角 ↻ 即可显示实时配额）',
      });
    }
    if (cliRes && cliRes.timeoutBlocked) {
      return finalizeTool({
        id: 'antigravity',
        name: 'Antigravity',
        status: 'info',
        stale: false,
        windows: [],
        why: 'Antigravity CLI 探测超时，已暂停后台自动查询（请先在终端运行 agy 检查登录状态）',
      });
    }
    if (opts && opts.cached) {
      return finalizeTool({ ...opts.cached, stale: true });
    }
  }
  return finalizeTool({
    id: 'antigravity',
    name: 'Antigravity',
    plan: (login && login.tier) || null,
    windows: [],
    stale: true,
    why: 'Antigravity 凭据或配额接口暂未返回，运行一次 agy 后刷新',
  });
}

// ---------------------------------------------------------------------------
// 5. Codex
// ---------------------------------------------------------------------------
function codexWindowLabel(mins) {
  const m = num(mins);
  if (m === null) return '周期窗口';
  if (m <= 300) return `${Math.max(1, Math.round(m / 60))}h 窗口`;
  if (m <= 1440) return '每日限额';
  if (m <= 10080) return '本周总额';
  return '每月总额';
}

function parseCodexUsage(snap, at = Date.now(), eventAt = at) {
  if (!snap || typeof snap !== 'object') return null;
  const rawPlan = snap.planType || snap.plan_type;
  const plan = typeof rawPlan === 'string' && rawPlan.trim() ? rawPlan[0].toUpperCase() + rawPlan.slice(1) : null;
  const build = (kind, w) => {
    if (!w || typeof w !== 'object') return null;
    const used = num(w.usedPercent != null ? w.usedPercent : w.used_percent);
    let mins = num(w.windowDurationMins != null ? w.windowDurationMins : w.window_minutes);
    if (mins === null && num(w.limit_window_seconds) !== null) mins = Math.round(num(w.limit_window_seconds) / 60);
    if (mins === null) mins = kind === 'secondary' ? 10080 : (/^(free|go)$/i.test(String(rawPlan || '')) ? 43200 : 300);
    const inSec = num(w.resets_in_seconds != null ? w.resets_in_seconds : w.reset_after_seconds);
    const reset = toEpochSec(w.resetsAt != null ? w.resetsAt : (w.resets_at != null ? w.resets_at : w.reset_at))
      || (inSec !== null ? Math.round(eventAt / 1000 + inSec) : null);
    if (used === null && reset === null) return null;
    return makeWindow(kind, codexWindowLabel(mins), used != null ? used : 0, reset, mins);
  };
  const rl = snap.rate_limit || snap;
  const windows = [
    build('primary', rl.primary || rl.primary_window),
    build('secondary', rl.secondary || rl.secondary_window),
  ].filter(Boolean);
  const ind = snap.individualLimit || snap.individual_limit || (snap.spend_control && snap.spend_control.individual_limit);
  const left = num(ind && (ind.remainingPercent != null ? ind.remainingPercent : ind.remaining_percent));
  if (left !== null) {
    windows.push(makeWindow('individual', '每月限额', Math.max(0, Math.min(100, 100 - left)), toEpochSec(ind.resetsAt || ind.reset_at), 43200));
  }
  if (!windows.length && !plan) return null;
  return finalizeTool({ id: 'codex', name: 'Codex', plan, windows, at });
}

function findCodexBin(env = process.env) {
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const local = env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), 'AppData', 'Local');
  dirs.push(path.join(local, 'Microsoft', 'WinGet', 'Links'));
  for (const d of dirs) {
    for (const name of (process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'])) {
      const p = path.join(d, name);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

async function askCodexAppServer(bin, codexHome, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(bin, ['-c', 'approval_policy=never', '-s', 'read-only', '-a', 'never', 'app-server'], {
      env: { ...env, ...(codexHome ? { CODEX_HOME: codexHome } : {}) },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buf = '';
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* */ }
      resolve(v);
    };
    const timer = setTimeout(() => done(null), 9000);
    const send = (obj) => {
      try { child.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* */ }
    };
    child.on('error', () => done(null));
    child.on('exit', () => done(null));
    child.stdin.on('error', () => done(null));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.method) continue;
        if (m.id === 0) {
          send({ method: 'initialized' });
          send({ method: 'account/rateLimits/read', id: 1, params: { excludeResetCreditDetails: true } });
        } else if (m.id === 1) {
          const snap = m.result && ((m.result.rateLimitsByLimitId && m.result.rateLimitsByLimitId.codex) || m.result.rateLimits);
          done(snap ? parseCodexUsage(snap) : null);
        }
      }
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'claudebridge', version: '1' } } });
  });
}

async function readCodexSessionLog(codexHome) {
  const sessDir = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessDir)) return null;
  const files = [];
  const walk = async (dir, depth) => {
    const names = await fsp.readdir(dir).catch(() => []);
    for (const n of names.sort().reverse().slice(0, depth < 3 ? 3 : 20)) {
      const p = path.join(dir, n);
      if (n.endsWith('.jsonl')) {
        const st = await fsp.stat(p).catch(() => null);
        if (st) files.push({ file: p, at: st.mtimeMs });
      } else if (depth < 3) {
        await walk(p, depth + 1);
      }
    }
  };
  await walk(sessDir, 0);
  files.sort((a, b) => b.at - a.at);
  for (const { file, at: fileAt } of files.slice(0, 15)) {
    const raw = await (async () => {
      const fh = await fsp.open(file, 'r').catch(() => null);
      if (!fh) return '';
      try {
        const st = await fh.stat();
        const maxTail = 2 * 1024 * 1024;
        const size = Number(st.size || 0);
        if (size <= 0) return '';
        const readLen = Math.min(size, maxTail);
        const offset = Math.max(0, size - readLen);
        const buf = Buffer.allocUnsafe(readLen);
        const res = await fh.read(buf, 0, readLen, offset);
        let txt = buf.subarray(0, res.bytesRead).toString('utf8');
        if (offset > 0) {
          const nl = txt.indexOf('\n');
          txt = nl >= 0 ? txt.slice(nl + 1) : '';
        }
        return txt;
      } finally {
        await fh.close().catch(() => {});
      }
    })();
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue;
      try {
        const ev = JSON.parse(lines[i]);
        const r = ev.payload && ev.payload.rate_limits;
        if (ev.payload && ev.payload.type === 'token_count' && r && (r.limit_id || 'codex') === 'codex') {
          const evAt = ev.timestamp ? Date.parse(ev.timestamp) || fileAt || Date.now() : (fileAt || Date.now());
          const parsed = parseCodexUsage(r, fileAt || evAt, evAt);
          if (parsed && parsed.windows.length) return parsed;
        }
      } catch { /* next */ }
    }
  }
  return null;
}

async function readCodex(env = process.env) {
  const codexHome = env.CODEX_HOME || path.join(env.USERPROFILE || os.homedir(), '.codex');
  const auth = await readJsonSafe(path.join(codexHome, 'auth.json'));
  const token = auth && auth.tokens && auth.tokens.access_token;
  const idClaims = auth && auth.tokens && jwtInfo(auth.tokens.id_token);
  const email = idClaims && (idClaims.email || (idClaims['https://api.openai.com/profile'] && idClaims['https://api.openai.com/profile'].email));
  const bin = findCodexBin(env);
  if (!auth && !bin) return null;

  if (typeof token === 'string' && isTokenUsable(token)) {
    const r = await askJson('https://chatgpt.com/backend-api/wham/usage', {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'codex-cli',
        'OpenAI-Beta': 'codex-1',
        originator: 'Codex Desktop',
        ...(auth.tokens && auth.tokens.account_id ? { 'ChatGPT-Account-Id': String(auth.tokens.account_id) } : {}),
      },
    }).catch(() => ({ ok: false, json: null }));
    if (r.ok && r.json) {
      const parsed = parseCodexUsage(r.json);
      if (parsed) return finalizeTool({ ...parsed, account: maskEmail(email) });
    }
  }
  if (bin) {
    const appRes = await askCodexAppServer(bin, codexHome, env).catch(() => null);
    if (appRes) return finalizeTool({ ...appRes, account: maskEmail(email) });
  }
  const logRes = await readCodexSessionLog(codexHome).catch(() => null);
  if (logRes) return finalizeTool({ ...logRes, account: maskEmail(email), stale: true, why: '来自最近一次 Codex 会话记录' });
  if (!token) return null;
  return finalizeTool({
    id: 'codex',
    name: 'Codex',
    account: maskEmail(email),
    windows: [],
    stale: true,
    why: 'Codex 额度接口暂未响应',
  });
}

// ---------------------------------------------------------------------------
// 6. Gemini CLI (optional, only if oauth_creds.json exists)
// ---------------------------------------------------------------------------
async function readGemini(env = process.env) {
  const gemHome = env.GEMINI_CLI_HOME || path.join(env.USERPROFILE || os.homedir(), '.gemini');
  const creds = await readJsonSafe(path.join(gemHome, 'oauth_creds.json'));
  if (!creds) return null;
  if (typeof creds.access_token !== 'string' || !(num(creds.expiry_date) > Date.now() + 60000)) {
    return finalizeTool({ id: 'gemini', name: 'Gemini CLI', windows: [], stale: true, why: 'Gemini CLI 登录需刷新' });
  }
  const host = 'https://cloudcode-pa.googleapis.com/v1internal';
  const headers = { Authorization: `Bearer ${creds.access_token}`, 'Content-Type': 'application/json' };
  const project = env.GOOGLE_CLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT_ID || undefined;
  const account = await askJson(`${host}:loadCodeAssist`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ cloudaicompanionProject: project, metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI', duetProject: project } }),
  }).catch(() => ({ ok: false, json: null }));
  const projectId = project || (account.json && ((account.json.cloudaicompanionProject && account.json.cloudaicompanionProject.id) || account.json.cloudaicompanionProject));
  if (!account.ok || typeof projectId !== 'string') return null;
  const quota = await askJson(`${host}:retrieveUserQuota`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ project: projectId }),
  }).catch(() => ({ ok: false, json: null }));
  if (!quota.ok || !quota.json) return null;
  const buckets = Array.isArray(quota.json) ? quota.json : (Array.isArray(quota.json.buckets) ? quota.json.buckets : []);
  const byModel = new Map();
  for (const b of buckets) {
    const left = num(b && b.remainingFraction);
    if (typeof (b && b.modelId) !== 'string' || left === null) continue;
    const win = makeWindow(b.modelId, b.modelId.replace(/^gemini-/, 'Gemini '), Math.max(0, Math.min(100, (1 - left) * 100)), b.resetTime);
    const prev = byModel.get(b.modelId);
    if (win && (!prev || win.usedPercent > prev.usedPercent)) byModel.set(b.modelId, win);
  }
  const tier = (account.json && ((account.json.paidTier && account.json.paidTier.name) || (account.json.currentTier && account.json.currentTier.name))) || null;
  return finalizeTool({
    id: 'gemini',
    name: 'Gemini CLI',
    plan: tier,
    windows: [...byModel.values()].sort((a, b) => b.usedPercent - a.usedPercent).slice(0, 4),
  });
}

// ---------------------------------------------------------------------------
// Aggregator
// ---------------------------------------------------------------------------
async function runWithBudget(id, fn, fallback, budgetMs = READER_BUDGET_MS) {
  let timer;
  try {
    const res = await Promise.race([
      Promise.resolve().then(fn).catch(() => fallback(id, '查询失败')),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback(id, '查询超时，已先展示缓存')), budgetMs);
      }),
    ]);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAllToolLimits(deps = {}, opts = {}) {
  const force = !!(opts && opts.force);
  const now = Date.now();

  if (force && _cache.value && now - _cache.forceAt < FORCE_COOLDOWN_MS) {
    const remain = Math.max(1, Math.ceil((FORCE_COOLDOWN_MS - (now - _cache.forceAt)) / 1000));
    return {
      ..._cache.value,
      cached: true,
      cooldownRemainingSec: remain,
      tools: _cache.value.tools.map((t) => expirePastWindows(t, now)),
    };
  }
  if (!force && _cache.value && now - _cache.at < CACHE_TTL_MS) {
    return {
      ..._cache.value,
      cached: true,
      cooldownRemainingSec: 0,
      tools: _cache.value.tools.map((t) => expirePastWindows(t, now)),
    };
  }
  if (_inFlight) {
    if (force && !_inFlightForce) {
      // 正在跑后台非强制轮询时，等待其结束后补发一次真正的强制拉取。
      const pending = _inFlight;
      await pending.catch(() => null);
      if (_inFlight) return _inFlight;
      return fetchAllToolLimits(deps, { ...opts, force: true });
    }
    return _inFlight;
  }

  const run = (async () => {
    try {
      const disk = await readDiskCache();
      const fallbackFromDisk = (id, why) => {
        const prev = disk && disk[id];
        if (!prev) return null;
        return finalizeTool({ ...prev, stale: true, why: prev.why || why });
      };

      const agyCached = disk && disk.antigravity ? expirePastWindows(disk.antigravity, now) : null;
      const rawList = await Promise.all([
        runWithBudget('claude', () => readVpsClaude(deps, { force }), fallbackFromDisk),
        runWithBudget('cursor', () => readCursor(process.env), fallbackFromDisk),
        runWithBudget('grok', () => readGrok(process.env), fallbackFromDisk),
        runWithBudget('antigravity', () => readAntigravity(process.env, { force, cached: agyCached }), fallbackFromDisk, AGY_READER_BUDGET_MS),
        runWithBudget('codex', () => readCodex(process.env), fallbackFromDisk),
        runWithBudget('gemini', () => readGemini(process.env), fallbackFromDisk),
      ]);

      const tools = [];
      const nextDisk = {};
      for (const item of rawList) {
        if (!item) continue;
        const clean = expirePastWindows(item, Date.now());
        if (clean.stale && disk[clean.id] && (!clean.windows || !clean.windows.length)) {
          const prev = disk[clean.id];
          if (Array.isArray(prev.windows) && prev.windows.length) {
            clean.windows = prev.windows;
            clean.plan = clean.plan || prev.plan;
            clean.status = computeStatus(clean);
          }
        }
        tools.push(clean);
        const hasValidWindows = Array.isArray(clean.windows) && clean.windows.length > 0;
        if (!clean.stale && !clean.error && hasValidWindows) {
          nextDisk[clean.id] = clean;
        } else if (disk[clean.id] && Array.isArray(disk[clean.id].windows) && disk[clean.id].windows.length > 0) {
          nextDisk[clean.id] = disk[clean.id];
        }
      }

      tools.sort((a, b) => {
        const ha = Array.isArray(a.windows) && a.windows.length > 0 ? 0 : 1;
        const hb = Array.isArray(b.windows) && b.windows.length > 0 ? 0 : 1;
        if (ha !== hb) return ha - hb;
        const ia = TOOL_ORDER.indexOf(a.id);
        const ib = TOOL_ORDER.indexOf(b.id);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });

      await writeDiskCache(nextDisk);
      const out = {
        ok: true,
        fetchedAt: new Date().toISOString(),
        cached: false,
        cooldownRemainingSec: 0,
        tools,
      };
      // 仅强制刷新更新 forceAt，避免后台轮询阻挡用户手动点刷新。
      _cache = { at: Date.now(), forceAt: force ? Date.now() : (_cache.forceAt || 0), value: out };
      writeLimitsSnapshotBestEffort(out);
      emitLimitsUpdated(out);
      return out;
    } finally {
      if (_inFlight === run) {
        _inFlight = null;
        _inFlightForce = false;
      }
    }
  })();

  _inFlight = run;
  _inFlightForce = force;
  return run;
}

function clearCacheForTest() {
  _cache = { at: 0, forceAt: 0, value: null };
  _inFlight = null;
  _inFlightForce = false;
  _agyCliOkAt = 0;
  _agyCliFailAt = 0;
  _agyCliFailStreak = 0;
  _agyUnauthAt = 0;
  _agyTimeoutBlockedAt = 0;
  _agyLastGood = null;
  _lastSnapshotWriteAt = 0;
}

module.exports = {
  CACHE_TTL_MS,
  FORCE_COOLDOWN_MS,
  AGY_CLI_FAIL_COOLDOWN_MS,
  fetchAllToolLimits,
  getCachedToolLimits,
  invalidateCache,
  onLimitsUpdated,
  writeLimitsSnapshotBestEffort,
  clearCacheForTest,
  normalizeClaudeUsage,
  parseCursorUsage,
  parseGrokBilling,
  parseAntigravityQuota,
  parseCodexUsage,
  decodeKeyringPayload,
  expirePastWindows,
  findAgyBin,
  readAntigravity,
  runAgyUsageCli,
};
