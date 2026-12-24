#!/usr/bin/env node
'use strict';
/**
 * Isolated tests for multi-AI subscription & quota collector and /__takt/ai-limits endpoint.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const limits = require('../server/ai-tool-limits');
const mediaAuth = require('../server/media-auth');

function waitPort(port, ms = 25000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect({ host: '127.0.0.1', port }, () => { s.end(); resolve(); });
      s.on('error', () => {
        if (Date.now() - start > ms) reject(new Error('timeout port ' + port));
        else setTimeout(tryOnce, 200);
      });
    };
    tryOnce();
  });
}

function request(port, reqPath, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function testParsers() {
  // 1. Cursor
  const cur = limits.parseCursorUsage(
    {
      billingCycleEnd: 1798761600000,
      planUsage: { autoPercentUsed: 12, apiPercentUsed: 40, includedSpend: 4000, limit: 10000 },
    },
    { planInfo: { planName: 'ultra', includedUsagePeriod: 2, includedUsageResetsAt: 1796688000000 } },
    { email: 'dev@example.com' }
  );
  assert.equal(cur.id, 'cursor');
  assert.equal(cur.plan, 'Ultra');
  assert.equal(cur.account, 'd***@example.com');
  assert.equal(cur.windows.length, 2);
  assert.equal(cur.windows[0].remainingPercent, 88);
  assert.equal(cur.windows[1].remainingPercent, 60);
  assert.equal(cur.windows[1].detail, '$40.00 / $100.00');

  // 2. Grok Free tier (no windows -> explicit Free warning)
  const grokFree = limits.parseGrokBilling({ config: { subscriptionTier: 'Free' } });
  assert.equal(grokFree.id, 'grok');
  assert.equal(grokFree.plan, 'Free');
  assert.equal(grokFree.status, 'warn');
  assert.ok(grokFree.why && grokFree.why.includes('免费档'));

  // 3. Grok Paid weekly pool + prepaid balance
  const grokPaid = limits.parseGrokBilling({
    config: {
      subscriptionTier: 'Super',
      isUnifiedBillingUser: true,
      currentPeriod: { type: 'WEEKLY', end: 1796688000 },
      creditUsagePercent: 25,
      prepaidBalance: 1550,
    },
  });
  assert.equal(grokPaid.plan, 'Super');
  assert.equal(grokPaid.balanceUsd, 15.5);
  assert.equal(grokPaid.windows[0].remainingPercent, 75);
  assert.equal(grokPaid.status, 'ok');

  // 4. Antigravity buckets (including reversed upstream order: weekly before 5h)
  const agy = limits.parseAntigravityQuota({
    plan: 'Google AI Ultra',
    groups: [
      {
        displayName: 'Gemini models',
        buckets: [
          { window: 'weekly', remainingFraction: 0.62, resetTime: 1796500000 },
          { window: '5h', remainingFraction: 0.72, resetTime: 1796150000 },
        ],
      },
    ],
  }, null, 1796100000 * 1000);
  assert.equal(agy.plan, 'Google AI Ultra');
  assert.equal(agy.windows[0].remainingPercent, 72, '5h must sort before weekly');
  assert.equal(agy.windows[1].remainingPercent, 62, 'weekly must sort second');

  const agyModels = limits.parseAntigravityQuota({
    plan: 'Google AI Ultra',
    models: {
      'gemini-pro-week': { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 0.62, resetTime: 1796600000 } },
      'gemini-flash-5h': { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 0.99, resetTime: 1796115000 } },
    },
  }, null, 1796100000 * 1000);
  assert.equal(agyModels.windows[0].kind, 'gemini-5h');
  assert.equal(agyModels.windows[1].kind, 'gemini-weekly');

  // 5. Codex snapshot
  const codex = limits.parseCodexUsage({
    planType: 'pro',
    primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1796150000 },
    secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1796688000 },
  });
  assert.equal(codex.plan, 'Pro');
  assert.equal(codex.windows.length, 2);
  assert.equal(codex.windows[0].remainingPercent, 70);
  assert.equal(codex.windows[1].remainingPercent, 90);

  // 6. VPS Claude normalizer
  const claude = limits.normalizeClaudeUsage({
    ok: true,
    account: { loggedIn: true, subscription: 'Max 5x', maskedEmail: 'demo***@example.com' },
    windows: {
      fiveHour: { utilization: 0.24, resetsAt: '2026-12-03T05:00:00Z' },
      sevenDay: { utilization: 0.55, resetsAt: '2026-12-07T00:00:00Z' },
    },
  });
  assert.equal(claude.plan, 'Max 5x');
  assert.equal(claude.windows[0].remainingPercent, 76);
  assert.equal(claude.windows[1].remainingPercent, 45);
  assert.equal(claude.status, 'warn');

  const claudeLivePct = limits.normalizeClaudeUsage({
    ok: true,
    account: { loggedIn: true, subscription: 'max 5x', maskedEmail: 'demo***@example.com' },
    windows: {
      fiveHour: { utilization: 1, pct: 1, resets_at: '2026-12-03T06:00:00Z' },
      sevenDay: { utilization: 7, pct: 7, resets_at: '2026-12-09T11:00:00Z' },
    },
  });
  assert.equal(claudeLivePct.windows[0].usedPercent, 1);
  assert.equal(claudeLivePct.windows[0].remainingPercent, 99);
  assert.equal(claudeLivePct.windows[1].usedPercent, 7);
  assert.equal(claudeLivePct.windows[1].remainingPercent, 93);
  assert.equal(claudeLivePct.status, 'ok');

  const claudeFull = limits.normalizeClaudeUsage({
    ok: true,
    account: { loggedIn: true, subscription: 'max 5x' },
    windows: {
      fiveHour: { utilization: 100, pct: 100, resets_at: '2026-12-03T06:00:00Z' },
    },
  });
  assert.equal(claudeFull.windows[0].remainingPercent, 0);

  const claudeLoggedOut = limits.normalizeClaudeUsage({
    ok: true,
    account: { loggedIn: false },
    windows: {},
  });
  assert.equal(claudeLoggedOut, null);

  // Scoped weekly model limits (e.g. Fable) with null sonnet/opus
  const claudeScoped = limits.normalizeClaudeUsage({
    ok: true,
    account: { loggedIn: true, subscription: 'Max 5x' },
    windows: {
      fiveHour: { utilization: 68, pct: 68, resets_at: '2026-12-03T16:10:00Z' },
      sevenDay: { utilization: 22, pct: 22, resets_at: '2026-12-09T11:00:00Z' },
      sonnet: null,
      opus: null,
      scoped: [
        { id: 'fable', name: 'Fable', utilization: 42, pct: 42, resets_at: '2026-12-09T11:00:00Z', allowancePercentOfWeekly: 50 },
      ],
    },
  });
  assert.equal(claudeScoped.windows.length, 3);
  assert.deepEqual(claudeScoped.windows.map((w) => w.kind), ['fiveHour', 'sevenDay', 'scoped-fable']);
  assert.equal(claudeScoped.windows[2].label, 'Fable');
  assert.equal(claudeScoped.windows[2].remainingPercent, 58);
  assert.equal(claudeScoped.windows[2].detail, '占每周上限 50%');

  console.log('ai-tool-limits parsers: ok');
}

async function testEndpointAuth() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ai-limits-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
  const uiPort = 19100 + Math.floor(Math.random() * 800);
  const mcpPort = uiPort + 1;

  const child = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      TAKT_HOME: home,
      CLAUDEBRIDGE_HOME: home,
      PORT: String(uiPort),
      CLAUDEBRIDGE_PORT: String(uiPort),
      TAKT_PORT: String(uiPort),
      MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
      TAKT_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_SKIP_BOOT_TUNNELS: '1',
      GEMINI_HOME: path.join(home, '.gemini'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    await waitPort(uiPort);
    process.env.TAKT_HOME = home;
    process.env.CLAUDEBRIDGE_HOME = home;
    const tok = mediaAuth.getAionUiMediaToken();

    const denied = await request(uiPort, '/__takt/ai-limits', { 'sec-fetch-site': 'cross-site' });
    assert.equal(denied.status, 403, 'missing tok must be denied on cross-site');

    const deniedBad = await request(uiPort, '/__takt/ai-limits?tok=badtoken', { 'sec-fetch-site': 'cross-site' });
    assert.equal(deniedBad.status, 403, 'bad tok must be denied on cross-site');

    const ok = await request(
      uiPort,
      '/__takt/ai-limits?tok=' + encodeURIComponent(tok),
      { 'sec-fetch-site': 'cross-site' }
    );
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.headers['access-control-allow-origin'], '*');
    const data = JSON.parse(ok.body);
    assert.equal(data.ok, true);
    assert.ok(Array.isArray(data.tools));
    assert.ok(!/accessToken|refreshToken|apiKey|password/i.test(ok.body), 'no secret keys leaked');

    const preflight = await request(uiPort, '/__takt/ai-limits', {}, 'OPTIONS');
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], '*');

    console.log('ai-limits endpoint auth: ok');
  } finally {
    try { child.kill(); } catch { /* */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  }
}

async function testAntigravityNoPopupGuard() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-agy-guard-'));
  try {
    const gemHome = path.join(tmp, '.gemini');
    const localApp = path.join(tmp, 'local');
    const agyDir = path.join(localApp, 'agy', 'bin');
    fs.mkdirSync(gemHome, { recursive: true });
    fs.mkdirSync(agyDir, { recursive: true });
    const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    fs.writeFileSync(path.join(agyDir, binName), '');

    const env = { GEMINI_HOME: gemHome, LOCALAPPDATA: localApp, PATH: '' };

    // Scenario A: unauthenticated `agy usage --json` -> args verified, status=info/未登录, cooldown skips non-force, force retries
    limits.clearCacheForTest();
    let spawnCount = 0;
    const seenArgs = [];
    const unauthExec = (_bin, args, _opts, cb) => {
      spawnCount += 1;
      seenArgs.push(args);
      cb(new Error('exit 1'), '', 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.');
    };
    const resUnauth = await limits.readAntigravity(env, { force: false, execFileImpl: unauthExec });
    const resUnauthRepeat = await limits.readAntigravity(env, { force: false, execFileImpl: unauthExec });
    assert.deepEqual(seenArgs[0], ['usage', '--json'], 'must call agy usage --json rather than -p /usage');
    assert.equal(spawnCount, 1, 'non-force retry during unauth cooldown must not respawn');
    assert.ok(resUnauth && resUnauth.id === 'antigravity' && resUnauth.status === 'info' && resUnauth.stale === false);
    assert.equal(resUnauth.windows.length, 0);
    assert.ok(/未登录/.test(resUnauth.why));
    assert.ok(resUnauthRepeat && /未登录/.test(resUnauthRepeat.why));

    const resUnauthForce = await limits.readAntigravity(env, { force: true, execFileImpl: unauthExec });
    assert.equal(spawnCount, 2, 'manual force=1 refresh must allow re-check after sign-in');
    assert.ok(resUnauthForce && /未登录/.test(resUnauthForce.why));

    // Scenario B: pretty-printed multi-line JSON with quotaSummary & refreshWindowLabel
    const prettyUsageJson = JSON.stringify({
      tierDisplayName: 'Google AI Ultra',
      quotaSummary: {
        groups: [
          {
            displayName: 'Gemini models',
            buckets: [{ refreshWindowLabel: '5h', remainingFraction: 0.85 }],
          },
        ],
      },
    }, null, 2);
    let okSpawns = 0;
    const okExec = (_bin, args, _opts, cb) => {
      okSpawns += 1;
      assert.deepEqual(args, ['usage', '--json']);
      cb(null, prettyUsageJson, '');
    };
    const resOk = await limits.readAntigravity(env, { force: true, execFileImpl: okExec });
    const resOkCached = await limits.readAntigravity(env, { force: false, execFileImpl: okExec });
    assert.equal(okSpawns, 1, 'successful parse should cache within success cooldown');
    assert.ok(resOk && resOk.stale === false && resOk.plan === 'Google AI Ultra');
    assert.equal(resOk.windows.length, 1);
    assert.equal(resOk.windows[0].remainingPercent, 85);
    assert.equal(resOkCached.windows[0].remainingPercent, 85);

    // Scenario C: timeout/killed -> latches timeout block (even immediate force does not respawn)
    limits.clearCacheForTest();
    let timeoutSpawns = 0;
    const killedExec = (_bin, _args, _opts, cb) => {
      timeoutSpawns += 1;
      cb(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM' }), '', '');
    };
    const resKilled = await limits.readAntigravity(env, { force: false, execFileImpl: killedExec });
    const resKilledForce = await limits.readAntigravity(env, { force: true, execFileImpl: killedExec });
    assert.equal(timeoutSpawns, 1, 'killed/timeout CLI must latch timeout block against immediate retries');
    assert.ok(resKilled && /超时/.test(resKilled.why));
    assert.ok(resKilledForce && /超时/.test(resKilledForce.why));

    // Scenario D: transient non-timeout CLI error -> exponential backoff >= 10 min blocks non-force retry
    limits.clearCacheForTest();
    assert.ok(limits.AGY_CLI_FAIL_COOLDOWN_MS >= 10 * 60 * 1000);
    let dSpawns = 0;
    const errExec = (_bin, _args, _opts, cb) => {
      dSpawns += 1;
      cb(new Error('ECONNRESET'), '', 'network reset');
    };
    await limits.readAntigravity(env, { force: false, execFileImpl: errExec });
    await limits.readAntigravity(env, { force: false, execFileImpl: errExec });
    assert.equal(dSpawns, 1, 'non-force retry within fail cooldown must not respawn agy');

    console.log('antigravity no-popup guard: ok');
  } finally {
    limits.clearCacheForTest();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  }
}

async function testAntigravityInterruptedUpdateWarning() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-agy-interrupted-'));
  try {
    limits.clearCacheForTest();
    const localApp = path.join(tmp, 'local');
    const gemHome = path.join(tmp, 'gem');
    const agyDir = path.join(localApp, 'agy', 'bin');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.mkdirSync(gemHome, { recursive: true });
    fs.writeFileSync(path.join(agyDir, '.new'), '');
    fs.writeFileSync(path.join(agyDir, 'agy.EXE.12345.old'), '');
    const env = {
      LOCALAPPDATA: localApp,
      USERPROFILE: tmp,
      GEMINI_HOME: gemHome,
      PATH: '',
    };
    const res = await limits.readAntigravity(env, { force: false });
    assert.ok(res && res.id === 'antigravity', 'must return diagnostic tool instead of null');
    assert.equal(res.status, 'warn');
    assert.equal(res.stale, false);
    assert.deepEqual(res.windows, []);
    assert.ok(/自动更新中断/.test(res.why || ''), `unexpected why: ${res.why}`);
    console.log('antigravity interrupted update warning: ok');
  } finally {
    limits.clearCacheForTest();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  }
}

async function testQueueingCacheAndWindowMinutes() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-limits-fixes-'));
  const savedEnv = {
    CLAUDEBRIDGE_HOME: process.env.CLAUDEBRIDGE_HOME,
    TAKT_HOME: process.env.TAKT_HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    GEMINI_HOME: process.env.GEMINI_HOME,
    GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    process.env.CLAUDEBRIDGE_HOME = tmp;
    process.env.TAKT_HOME = tmp;
    process.env.USERPROFILE = emptyDir;
    process.env.APPDATA = emptyDir;
    process.env.LOCALAPPDATA = emptyDir;
    process.env.GEMINI_HOME = emptyDir;
    process.env.GEMINI_CLI_HOME = emptyDir;
    process.env.CODEX_HOME = emptyDir;
    process.env.PATH = '';

    // 1. windowMinutes 排序（短周期应排在长周期之前）
    const sorted = limits.expirePastWindows({
      id: 'codex',
      name: 'Codex',
      windows: [
        { kind: 'custom-long', label: '长周期', windowMinutes: 10080, usedPercent: 20, remainingPercent: 80, resetsAt: 1 },
        { kind: 'custom-short', label: '短周期', windowMinutes: 180, usedPercent: 30, remainingPercent: 70, resetsAt: 1 },
      ],
    }, Date.now());
    assert.deepEqual(sorted.windows.map((w) => w.kind), ['custom-short', 'custom-long'], 'windowMinutes must govern sort order');

    // 2. 后台非强制轮询完成后，紧随其后的 force:true 不得被 10s 冷却阻挡
    limits.clearCacheForTest();
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
    const calls = [];
    const mkUsage = (pct, extra = {}) => ({
      ok: true,
      account: { loggedIn: true, subscription: 'Max 5x' },
      windows: { fiveHour: { utilization: pct, pct, resets_at: futureIso } },
      windowsStale: false,
      ...extra,
    });
    const deps = {
      claudeUsage: {
        async fetchClaudeUsage(_d, o) {
          calls.push(!!(o && o.force));
          return mkUsage(calls.length * 10);
        },
      },
    };
    const rBg = await limits.fetchAllToolLimits(deps, { force: false });
    assert.equal(rBg.cached, false);
    const rForce = await limits.fetchAllToolLimits(deps, { force: true });
    assert.equal(rForce.cached, false, 'background poll must not block immediate manual force refresh');
    assert.equal(rForce.cooldownRemainingSec, 0);
    assert.deepEqual(calls, [false, true]);

    // 3. 并发 force:true 撞上正在运行的非强制轮询时，必须等待其结束再补发真正的 force:true
    limits.clearCacheForTest();
    const raceCalls = [];
    let releaseBg;
    const bgGate = new Promise((resolve) => { releaseBg = resolve; });
    const raceDeps = {
      claudeUsage: {
        async fetchClaudeUsage(_d, o) {
          const isForce = !!(o && o.force);
          raceCalls.push(isForce);
          if (!isForce) {
            await bgGate;
            return mkUsage(15);
          }
          return mkUsage(55);
        },
      },
    };
    const pBg = limits.fetchAllToolLimits(raceDeps, { force: false });
    await new Promise((r) => setTimeout(r, 15));
    const pForce = limits.fetchAllToolLimits(raceDeps, { force: true });
    await new Promise((r) => setTimeout(r, 15));
    releaseBg();
    const [resBg, resForce] = await Promise.all([pBg, pForce]);
    assert.deepEqual(raceCalls, [false, true], 'concurrent force must trigger real force fetch after background finishes');
    assert.equal(resBg.tools.find((t) => t.id === 'claude').windows[0].usedPercent, 15);
    assert.equal(resForce.tools.find((t) => t.id === 'claude').windows[0].usedPercent, 55);

    // 4. 坏结果（stale 或空 windows）不得覆盖有效磁盘缓存
    const cachePath = path.join(tmp, 'ai-tool-limits.json');
    const diskGood = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(diskGood.claude.windows[0].usedPercent, 55);

    limits.clearCacheForTest();
    const emptyDeps = {
      claudeUsage: {
        async fetchClaudeUsage() {
          return {
            ok: true,
            account: { loggedIn: true, subscription: 'Max 5x' },
            windows: {},
            windowsStale: false,
            oauthNote: '临时为空',
          };
        },
      },
    };
    await limits.fetchAllToolLimits(emptyDeps, { force: true });
    const diskAfterEmpty = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(diskAfterEmpty.claude.windows[0].usedPercent, 55, 'empty windows result must not overwrite valid disk cache');

    limits.clearCacheForTest();
    const staleDeps = {
      claudeUsage: {
        async fetchClaudeUsage() {
          return mkUsage(99, { windowsStale: true });
        },
      },
    };
    await limits.fetchAllToolLimits(staleDeps, { force: true });
    const diskAfterStale = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    assert.equal(diskAfterStale.claude.windows[0].usedPercent, 55, 'stale result must not overwrite valid disk cache');

    console.log('ai-tool-limits queueing/cache/windowMinutes: ok');
  } finally {
    limits.clearCacheForTest();
    restoreEnv();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  }
}

async function testRealtimeAccuracyAndPushHooks() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-limits-rt-'));
  const savedEnv = {
    CLAUDEBRIDGE_HOME: process.env.CLAUDEBRIDGE_HOME,
    TAKT_HOME: process.env.TAKT_HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    GEMINI_HOME: process.env.GEMINI_HOME,
    GEMINI_CLI_HOME: process.env.GEMINI_CLI_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    process.env.CLAUDEBRIDGE_HOME = tmp;
    process.env.TAKT_HOME = tmp;
    process.env.USERPROFILE = emptyDir;
    process.env.APPDATA = emptyDir;
    process.env.LOCALAPPDATA = emptyDir;
    process.env.GEMINI_HOME = emptyDir;
    process.env.GEMINI_CLI_HOME = emptyDir;
    process.env.CODEX_HOME = emptyDir;
    process.env.PATH = '';

    // 1. normalizeClaudeUsage 保留真实 windowsFetchedAt 与 scoped 小数转百分比
    const oldIso = '2026-12-20T01:02:03.000Z';
    const norm = limits.normalizeClaudeUsage({
      ok: true,
      windowsFetchedAt: oldIso,
      windowsStale: true,
      account: { loggedIn: true, subscription: 'max 5x' },
      windows: {
        fiveHour: { utilization: 12, pct: 12 },
        scoped: [{ id: 'fable', name: 'Fable', utilization: 0.42, allowancePercentOfWeekly: 50 }],
      },
    });
    assert.equal(norm.at, Date.parse(oldIso), 'must preserve real windowsFetchedAt instead of Date.now()');
    assert.equal(norm.stale, true);
    assert.ok(norm.why && norm.why.includes('缓存'), 'stale claude usage must populate why text');
    const scWin = norm.windows.find((w) => w.kind === 'scoped-fable');
    assert.ok(scWin && scWin.usedPercent === 42 && scWin.remainingPercent === 58, 'scoped fraction must convert to percent');

    // 2. readVpsClaude 传入 awaitRefresh: true 与 maxAgeMs，且 onLimitsUpdated/invalidateCache 生效
    limits.clearCacheForTest();
    const seenOpts = [];
    const pushed = [];
    const unsub = limits.onLimitsUpdated((p) => pushed.push(p));
    try {
      const deps = {
        claudeUsage: {
          async fetchClaudeUsage(_d, o) {
            seenOpts.push(o);
            return {
              ok: true,
              windowsFetchedAt: new Date().toISOString(),
              windowsStale: false,
              account: { loggedIn: true, subscription: 'max 5x' },
              windows: { fiveHour: { pct: 20, resets_at: new Date(Date.now() + 3600000).toISOString() } },
            };
          },
        },
      };
      await limits.fetchAllToolLimits(deps, { force: false });
      assert.equal(seenOpts[0].awaitRefresh, true);
      assert.equal(seenOpts[0].maxAgeMs, limits.CACHE_TTL_MS);
      assert.equal(pushed.length, 1);
      // 缓存未过期不重复拉取
      await limits.fetchAllToolLimits(deps, { force: false });
      assert.equal(seenOpts.length, 1);
      // invalidateCache 后立即重拉并再次广播
      limits.invalidateCache();
      await limits.fetchAllToolLimits(deps, { force: false });
      assert.equal(seenOpts.length, 2);
      assert.equal(pushed.length, 2);
    } finally {
      unsub();
    }

    console.log('ai-tool-limits realtime accuracy & push hooks: ok');
  } finally {
    limits.clearCacheForTest();
    restoreEnv();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  }
}

async function main() {
  testParsers();
  await testQueueingCacheAndWindowMinutes();
  await testRealtimeAccuracyAndPushHooks();
  await testAntigravityNoPopupGuard();
  await testAntigravityInterruptedUpdateWarning();
  await testEndpointAuth();
  console.log(JSON.stringify({ ok: true, scenarios: 6 }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
