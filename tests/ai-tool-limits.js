#!/usr/bin/env node
'use strict';
/**
 * Isolated tests for multi-AI subscription & quota collector, /__takt/ai-limits endpoint,
 * and AionUi quota widget static checks.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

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

  // 4. Antigravity buckets
  const agy = limits.parseAntigravityQuota({
    plan: 'Google AI Ultra',
    groups: [
      {
        displayName: 'Gemini models',
        buckets: [{ window: '5h', remainingFraction: 0.72, resetTime: 1796150000 }],
      },
    ],
  }, null, 1796100000 * 1000);
  assert.equal(agy.plan, 'Google AI Ultra');
  assert.equal(agy.windows[0].remainingPercent, 72);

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
    account: { loggedIn: true, subscription: 'Max 5x', maskedEmail: 't***@gmail.com' },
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
    account: { loggedIn: true, subscription: 'max 5x', maskedEmail: 't***@gmail.com' },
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

  console.log('ai-tool-limits parsers: ok');
}

function testWidgetStatic() {
  const widgetPath = path.join(root, 'server', 'public', 'aionui-quota-widget.js');
  const js = fs.readFileSync(widgetPath, 'utf8');
  assert.ok(!/unpkg\.com|cdn\.jsdelivr|googleapis\.com|cdnjs\./i.test(js), 'no CDN');
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1)[a-z0-9.-]+/i.test(js), 'no external http hosts');
  assert.ok(js.includes('__CB_AIONUI_QUOTA_WIDGET__'));
  assert.ok(js.includes('/api/__cb/ai-limits'));
  assert.ok(js.includes('/__takt/ai-limits'));
  const r = spawnSync(process.execPath, ['--check', widgetPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  console.log('aionui-quota-widget static: ok');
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

async function main() {
  testParsers();
  testWidgetStatic();
  await testEndpointAuth();
  console.log(JSON.stringify({ ok: true, scenarios: 3 }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
