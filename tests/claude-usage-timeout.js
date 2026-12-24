#!/usr/bin/env node
/**
 * Usage probe: skip remote jsonl when local chats exist, bound the scan,
 * and show probe-timeout instead of signed-out on local-fallback.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const lastGoodFile = path.join(os.tmpdir(), `takt-usage-last-good-${process.pid}.json`);
try { fs.rmSync(lastGoodFile, { force: true }); } catch { /* ignore */ }
process.env.CLAUDEBRIDGE_USAGE_LAST_GOOD_FILE = lastGoodFile;

function freshUsage() {
  const id = require.resolve('../server/claude-usage');
  delete require.cache[id];
  return require('../server/claude-usage');
}

function findPython() {
  const found = [];
  if (process.platform === 'win32') {
    const wh = spawnSync('where.exe', ['python'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    for (const line of String(wh.stdout || '').split(/\r?\n/)) {
      const p = line.trim();
      if (p && /\.exe$/i.test(p) && !/WindowsApps/i.test(p)) found.push(p);
    }
  }
  found.push('python3', 'python', 'py');
  for (const bin of found) {
    const args = bin === 'py' ? ['-3', '-c', 'print(3)'] : ['-c', 'print(3)'];
    const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 8000 });
    if (r.status === 0 && String(r.stdout || '').includes('3')) return bin;
  }
  return null;
}

function decodeRemotePy(cmd) {
  const m = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(String(cmd || ''));
  assert.ok(m, 'remote command should embed the usage script');
  return Buffer.from(m[1], 'base64').toString('utf8');
}

function parseUsage(stdout, stderr) {
  const m = String(stdout || '').match(/TAKT_CLAUDE_USAGE:(\{[\s\S]*\})/);
  assert.ok(m, 'missing TAKT_CLAUDE_USAGE stderr=' + String(stderr || '').slice(0, 240));
  return JSON.parse(m[1]);
}

function runPy(src, home, pyBin) {
  const args = pyBin === 'py' ? ['-3', '-c', src] : ['-c', src];
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || '';
  const safePath = sysRoot ? path.join(sysRoot, 'System32') : '';
  return spawnSync(pyBin, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PATH: safePath || process.env.PATH || '',
      PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    },
  });
}

function writeJsonl(file, inputTokens, iso) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    timestamp: iso,
    message: { model: 'sonnet', usage: { input_tokens: inputTokens, output_tokens: 0 } },
  }) + '\n', 'utf8');
}

function testGeneratedScript() {
  const usage = freshUsage();
  const on = usage.buildRemoteUsagePy({ skipRemoteJsonl: true });
  const off = usage.buildRemoteUsagePy({ skipRemoteJsonl: false });
  const bare = usage.buildRemoteUsagePy();
  assert.match(on, /skip_remote_jsonl = True/);
  assert.match(off, /skip_remote_jsonl = False/);
  assert.match(bare, /skip_remote_jsonl = False/);
  for (const src of [on, off]) {
    assert.match(src, /TAKT_CLAUDE_USAGE:/);
    assert.match(src, /scan_budget_s = 3\.0/);
    assert.match(src, /st_mtime \* 1000\) < seven_ago/);
    assert.match(src, /if \(not skip_remote_jsonl\) and os\.path\.isdir\(root\)/);
    assert.match(src, /_ensure_usage_printed/);
    assert.match(src, /Retry-After/);
    assert.match(src, /retry_after_sec/);
  }
  console.log('buildRemoteUsagePy flags: ok');
}

function testPythonScan(pyBin) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-usage-py-'));
  const projects = path.join(home, '.claude', 'projects', 'demo');
  const recent = path.join(projects, 'recent.jsonl');
  const stale = path.join(projects, 'stale.jsonl');
  const nowIso = new Date().toISOString();
  writeJsonl(recent, 5, nowIso);
  writeJsonl(stale, 1000, nowIso);
  const old = new Date(Date.now() - 40 * 24 * 3600 * 1000);
  fs.utimesSync(stale, old, old);
  const usage = freshUsage();

  const skipped = runPy(usage.buildRemoteUsagePy({ skipRemoteJsonl: true }), home, pyBin);
  const skipJson = parseUsage(skipped.stdout, skipped.stderr);
  assert.equal(skipJson.tokens.sevenDay.total, 0);
  assert.equal((String(skipped.stdout).match(/TAKT_CLAUDE_USAGE:/g) || []).length, 1);

  const scanned = runPy(usage.buildRemoteUsagePy({ skipRemoteJsonl: false }), home, pyBin);
  const scanJson = parseUsage(scanned.stdout, scanned.stderr);
  assert.equal(scanJson.tokens.sevenDay.total, 5);
  assert.equal((String(scanned.stdout).match(/TAKT_CLAUDE_USAGE:/g) || []).length, 1);
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('remote jsonl skip and mtime bound: ok');
}

async function testFetchWiring() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-usage-fetch-'));
  const chats = path.join(dir, 'chats');
  fs.mkdirSync(chats);
  const ready = {
    loadState: () => ({ connection: { host: 'example.test' }, fingerprint: { confirmed: true } }),
  };
  const liveBody = {
    ok: true,
    source: 'oauth-live',
    oauthNote: '',
    account: { subscription: 'pro', tier: 'pro', loggedIn: true },
    windows: {},
    tokens: { fiveHour: { total: 0 }, today: { total: 0 }, sevenDay: { total: 0 } },
  };

  const withLocal = freshUsage();
  let timeoutMs = 0;
  let py = '';
  await withLocal.fetchClaudeUsage({
    getChatsRoot: () => chats,
    vpsWizard: {
      ...ready,
      async runRemoteScript(cmd, opts) {
        timeoutMs = opts && opts.timeoutMs;
        py = decodeRemotePy(cmd);
        return { exitCode: 0, timedOut: false, output: `TAKT_CLAUDE_USAGE:${JSON.stringify(liveBody)}` };
      },
    },
  }, { force: true });
  assert.equal(timeoutMs, 18000);
  assert.match(py, /skip_remote_jsonl = True/);

  const missing = freshUsage();
  let pyOff = '';
  await missing.fetchClaudeUsage({
    getChatsRoot: () => path.join(dir, 'no-such-chats'),
    vpsWizard: {
      ...ready,
      async runRemoteScript(cmd) {
        pyOff = decodeRemotePy(cmd);
        return { exitCode: 0, timedOut: false, output: `TAKT_CLAUDE_USAGE:${JSON.stringify(liveBody)}` };
      },
    },
  }, { force: true });
  assert.match(pyOff, /skip_remote_jsonl = False/);

  const timed = freshUsage();
  const fallback = await timed.fetchClaudeUsage({
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        return { exitCode: 124, timedOut: true, output: '' };
      },
    },
  }, { force: true });
  assert.equal(fallback.source, 'local-fallback');
  assert.match(fallback.oauthNote, /超时/);
  assert.equal(fallback.account.subscription, null);
  assert.equal(fallback.account.tier, null);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('fetchClaudeUsage skip and timeout note: ok');
}

function testPillCopy() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'claudebridge-quota.js'), 'utf8');
  const m = src.match(/function accountPillLabel\(usage\) \{\r?\n[\s\S]*?\r?\n  \}/);
  assert.ok(m, 'accountPillLabel missing');
  const ctx = vm.createContext({ locale: 'zh-CN' });
  vm.runInContext('function tt(zh, en) { return locale === "en" ? en : zh; }\n' + m[0], ctx);
  assert.equal(ctx.accountPillLabel({ source: 'local-fallback', account: {} }), '探测超时');
  ctx.locale = 'en';
  assert.equal(ctx.accountPillLabel({ source: 'local-fallback', account: { loggedIn: true } }), 'Probe timeout');
  ctx.locale = 'zh-CN';
  assert.equal(ctx.accountPillLabel({ source: 'local-fallback', account: { subscription: 'pro' } }), 'pro');
  assert.equal(ctx.accountPillLabel({ source: 'local-fallback', account: { tier: 'max' } }), 'max');
  assert.equal(ctx.accountPillLabel({ source: 'oauth-live', account: {} }), '未登录');
  assert.equal(ctx.accountPillLabel({ source: 'offline', account: { tokenValid: true } }), '已登录');
  const hm = src.match(/function staleSyncHm\(iso\) \{\r?\n[\s\S]*?\r?\n  \}/);
  const lb = src.match(/function staleCacheLabel\(usage\) \{\r?\n[\s\S]*?\r?\n  \}/);
  assert.ok(hm && lb, 'stale cache label missing');
  vm.runInContext(`${hm[0]}\n${lb[0]}`, ctx);
  const iso = new Date(2026, 0, 2, 9, 5).toISOString();
  ctx.locale = 'zh-CN';
  assert.equal(ctx.staleCacheLabel({ windowsStale: true, windowsFetchedAt: iso }), '限流缓存 · 上次同步 09:05');
  ctx.locale = 'en';
  assert.equal(ctx.staleCacheLabel({ windowsStale: true, windowsFetchedAt: iso }), 'Rate-limited cache · Synced 09:05');
  assert.equal(ctx.staleCacheLabel({ windowsStale: false }), '');
  assert.match(src, /pill5\.textContent = '5h ' \+ pillRemainLabel/);
  console.log('local-fallback pill copy: ok');
}

async function testStaleWindows() {
  const usage = freshUsage();
  usage.resetUsageProbeStateForTests();
  const future = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const past = new Date(Date.now() - 3600 * 1000).toISOString();
  const synced = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  assert.equal(usage.saveLastGood({
    fiveHour: { utilization: 42, pct: 42, resets_at: future },
    sevenDay: { utilization: 11, pct: 11, resets_at: past },
  }, {
    loggedIn: true,
    subscription: 'pro',
    tier: 'pro',
    maskedEmail: 'a***@example.com',
    tokenValid: true,
    authType: 'oauth',
    tokenExpiresAt: future,
    accessToken: 'should-not-persist',
  }, synced), true);
  const disk = fs.readFileSync(lastGoodFile, 'utf8');
  assert.doesNotMatch(disk, /accessToken|refreshToken|Bearer |mcp-token/);
  assert.match(disk, /"subscription":"pro"/);
  assert.equal(usage.USAGE_TTL_MS, 180000);

  const ready = {
    loadState: () => ({ connection: { host: 'example.test' }, fingerprint: { confirmed: true } }),
  };
  let hits = 0;
  const deps = {
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        hits += 1;
        return {
          exitCode: 0,
          timedOut: false,
          output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
            ok: true,
            source: 'oauth-error',
            oauthNote: '额度接口限流 (429)，已改用缓存/会话统计。',
            httpStatus: 429,
            account: { loggedIn: false, subscription: null, tier: null, accessToken: 'nope' },
            windows: { fiveHour: null, sevenDay: null },
            tokens: {},
          })}`,
        };
      },
    },
  };
  const first = await usage.fetchClaudeUsage(deps, { force: true });
  assert.equal(hits, 1);
  assert.equal(first.source, 'oauth-error');
  assert.equal(first.windowsStale, true);
  assert.equal(first.windows.fiveHour.utilization, 42);
  assert.equal(first.windows.sevenDay, null);
  assert.match(String(first.windows.fiveHour.resetInText || ''), /小时|分钟|秒|即将/);
  assert.equal(first.cooldownRemainingSec, usage.RATE_LIMIT_DEFAULT_SEC);
  assert.equal(first.windowsFetchedAt, synced);
  assert.equal(first.account.subscription, 'pro');
  assert.doesNotMatch(JSON.stringify(first.account), /accessToken/);
  const again = await usage.fetchClaudeUsage(deps, { force: true });
  assert.equal(hits, 1, '429 cooldown must not call upstream again');
  assert.ok(again.cooldownRemainingSec > 0 && again.cooldownRemainingSec <= usage.RATE_LIMIT_DEFAULT_SEC);
  assert.equal(again.windows.fiveHour.utilization, 42);

  const restarted = freshUsage();
  const offline = await restarted.fetchClaudeUsage({
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        return {
          exitCode: 0,
          output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
            ok: true,
            source: 'offline',
            oauthNote: '',
            account: {},
            windows: {},
            tokens: {},
          })}`,
        };
      },
    },
  }, { force: true });
  assert.equal(offline.windowsStale, true);
  assert.equal(offline.windows.fiveHour.utilization, 42);
  assert.equal(offline.windows.sevenDay, null);

  const limited = freshUsage();
  const hinted = await limited.fetchClaudeUsage({
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        return {
          exitCode: 0,
          output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
            ok: true,
            source: 'oauth-error',
            oauthNote: '额度接口限流 (429)，已改用缓存/会话统计。',
            httpStatus: 429,
            retryAfterSec: 42,
            account: {},
            windows: {},
            tokens: {},
          })}`,
        };
      },
    },
  }, { force: true });
  assert.equal(hinted.cooldownRemainingSec, 42);
  assert.equal(hinted.windowsStale, true);
  assert.equal(hinted.windows.fiveHour.utilization, 42);
  try { fs.rmSync(lastGoodFile, { force: true }); } catch { /* ignore */ }
  console.log('429 stale windows and cooldown: ok');
}

async function testStaleWhileRevalidate() {
  const usage = freshUsage();
  usage.resetUsageProbeStateForTests();
  const future = new Date(Date.now() + 5 * 3600 * 1000).toISOString();
  const synced = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  assert.equal(usage.saveLastGood({
    fiveHour: { utilization: 42, pct: 42, resets_at: future },
    sevenDay: { utilization: 9, pct: 9, resets_at: future },
  }, {
    loggedIn: true,
    subscription: 'pro',
    tier: 'pro',
    tokenValid: true,
    authType: 'oauth',
  }, synced), true);

  let hits = 0;
  let chats = 0;
  const deps = {
    getChatsRoot: () => { chats += 1; return ''; },
    vpsWizard: {
      loadState: () => ({ connection: { host: 'example.test' }, fingerprint: { confirmed: true } }),
      runRemoteScript() {
        hits += 1;
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              exitCode: 0,
              output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
                ok: true,
                source: 'oauth-live',
                fetchedAt: new Date().toISOString(),
                account: { loggedIn: true, subscription: 'pro', tier: 'pro', tokenValid: true, authType: 'oauth' },
                windows: {
                  fiveHour: { utilization: 7, pct: 7, resets_at: future },
                  sevenDay: { utilization: 3, pct: 3, resets_at: future },
                },
                tokens: {},
              })}`,
            });
          }, 2500);
        });
      },
    },
  };

  const t0 = Date.now();
  const [first, second] = await Promise.all([
    usage.fetchClaudeUsage(deps),
    usage.fetchClaudeUsage(deps),
  ]);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 200, 'stale return took ' + elapsed + 'ms');
  assert.equal(chats, 0, 'fast path must not scan chats');
  assert.equal(hits, 0, 'fast path must not wait for ssh');
  for (const row of [first, second]) {
    assert.equal(row.cached, true);
    assert.equal(row.windowsStale, true);
    assert.equal(row.refreshing, true);
    assert.equal(row.windowsFetchedAt, synced);
    assert.equal(row.windows.fiveHour.utilization, 42);
  }

  await new Promise((resolve) => setTimeout(resolve, 2800));
  assert.equal(hits, 1, 'background refresh is single-flight');
  const t1 = Date.now();
  const fresh = await usage.fetchClaudeUsage(deps);
  assert.ok(Date.now() - t1 < 200, 'fresh cache took ' + (Date.now() - t1) + 'ms');
  assert.equal(hits, 1);
  assert.equal(fresh.windowsStale, false);
  assert.notEqual(fresh.refreshing, true);
  assert.equal(fresh.windows.fiveHour.utilization, 7);
  usage.resetUsageProbeStateForTests();
  try { fs.rmSync(lastGoodFile, { force: true }); } catch { /* ignore */ }
  console.log('stale-while-revalidate: ok');
}

async function testCacheFallbackAndLineParseAndDedup() {
  const usage = freshUsage();
  usage.resetUsageProbeStateForTests();
  const future = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
  const synced = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  assert.equal(usage.saveLastGood({
    fiveHour: { utilization: 42, pct: 42, resets_at: future },
  }, {
    loggedIn: true,
    subscription: 'pro',
    tier: 'pro',
    tokenValid: true,
    authType: 'oauth',
  }, synced), true);

  const ready = {
    loadState: () => ({ connection: { host: 'example.test' }, fingerprint: { confirmed: true } }),
  };

  // 1. cache-fallback 必须标 windowsStale:true 且不得覆盖 last-good 磁盘文件
  const fbRes = await usage.fetchClaudeUsage({
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        return {
          exitCode: 0,
          output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
            ok: true,
            source: 'cache-fallback',
            fetchedAt: new Date().toISOString(),
            account: { loggedIn: true, subscription: 'pro', tier: 'pro' },
            windows: { fiveHour: { utilization: 99, pct: 99, resets_at: future } },
            tokens: {},
          })}`,
        };
      },
    },
  }, { force: true });
  assert.equal(fbRes.source, 'cache-fallback');
  assert.equal(fbRes.windowsStale, true, 'cache-fallback must mark windowsStale=true');
  const disk = JSON.parse(fs.readFileSync(lastGoodFile, 'utf8'));
  assert.equal(disk.windows.fiveHour.utilization, 42, 'cache-fallback must not overwrite last-good file');

  // 2. 按行精准解析 TAKT_CLAUDE_USAGE:，免疫 motd 尾部杂字符含 {...} 并取最后一个命中行
  const noisyUsage = freshUsage();
  noisyUsage.resetUsageProbeStateForTests();
  const noisyRes = await noisyUsage.fetchClaudeUsage({
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        const line1 = `TAKT_CLAUDE_USAGE:${JSON.stringify({
          ok: true,
          source: 'oauth-live',
          account: { loggedIn: true, subscription: 'pro' },
          windows: { fiveHour: { utilization: 11, pct: 11, resets_at: future } },
          tokens: {},
        })}`;
        const line2 = `TAKT_CLAUDE_USAGE:${JSON.stringify({
          ok: true,
          source: 'oauth-live',
          account: { loggedIn: true, subscription: 'max' },
          windows: { fiveHour: { utilization: 23, pct: 23, resets_at: future } },
          tokens: {},
        })}`;
        return {
          exitCode: 0,
          output: `Welcome {motd:noise}\n${line1}\n${line2}\ntrailing {not json}\n`,
        };
      },
    },
  }, { force: true });
  assert.equal(noisyRes.source, 'oauth-live');
  assert.equal(noisyRes.account.subscription, 'max', 'must pick the last valid TAKT_CLAUDE_USAGE line');
  assert.equal(noisyRes.windows.fiveHour.utilization, 23);

  // 3. 并发 force:true 去重为单次 SSH，且结束后立即再点会进入冷却
  const dedupUsage = freshUsage();
  dedupUsage.resetUsageProbeStateForTests();
  let sshHits = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const dedupDeps = {
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        sshHits += 1;
        await gate;
        return {
          exitCode: 0,
          output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
            ok: true,
            source: 'oauth-live',
            account: { loggedIn: true, subscription: 'pro' },
            windows: { fiveHour: { utilization: 17, pct: 17, resets_at: future } },
            tokens: {},
          })}`,
        };
      },
    },
  };
  const p1 = dedupUsage.fetchClaudeUsage(dedupDeps, { force: true });
  const p2 = dedupUsage.fetchClaudeUsage(dedupDeps, { force: true });
  await new Promise((r) => setTimeout(r, 20));
  release();
  const [d1, d2] = await Promise.all([p1, p2]);
  assert.equal(sshHits, 1, 'concurrent force calls must deduplicate into one SSH call');
  assert.equal(d1.windows.fiveHour.utilization, 17);
  assert.equal(d2.windows.fiveHour.utilization, 17);
  const d3 = await dedupUsage.fetchClaudeUsage(dedupDeps, { force: true });
  assert.equal(sshHits, 1, 'follow-up force call after completion must hit cooldown');
  assert.ok(d3.cooldownRemainingSec > 0);

  // 4. 内存缓存返回前重新 rehydrateWindows，过期 5h 窗口应被清为 null
  const expUsage = freshUsage();
  expUsage.resetUsageProbeStateForTests();
  const soon = new Date(Date.now() + 80).toISOString();
  await expUsage.fetchClaudeUsage({
    getChatsRoot: () => '',
    vpsWizard: {
      ...ready,
      async runRemoteScript() {
        return {
          exitCode: 0,
          output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
            ok: true,
            source: 'oauth-live',
            account: { loggedIn: true, subscription: 'pro' },
            windows: {
              fiveHour: { utilization: 33, pct: 33, resets_at: soon },
              sevenDay: { utilization: 12, pct: 12, resets_at: future },
            },
            tokens: {},
          })}`,
        };
      },
    },
  }, { force: true });
  await new Promise((r) => setTimeout(r, 120));
  const afterExp = await expUsage.fetchClaudeUsage(dedupDeps, { force: false });
  assert.equal(afterExp.cached, true);
  assert.equal(afterExp.windows.fiveHour, null, 'expired fiveHour in memory cache must be cleared on rehydrate');
  assert.equal(afterExp.windows.sevenDay.utilization, 12);

  try { fs.rmSync(lastGoodFile, { force: true }); } catch { /* ignore */ }
  console.log('cache-fallback/line-parse/dedup/rehydrate: ok');
}

async function testCacheSourceDegradedAndAwaitRefresh() {
  const usage = freshUsage();
  usage.resetUsageProbeStateForTests();
  const future = new Date(Date.now() + 3600000).toISOString();
  const goodSynced = '2026-12-21T08:00:00.000Z';
  const refreshedHits = [];
  const unsub = usage.onUsageRefreshed((r) => refreshedHits.push(r));
  try {
    // 1. 先写入一份有效 oauth-live last-good
    const liveDeps = {
      getChatsRoot: () => '',
      vpsWizard: {
        loadState: () => ({ connection: { host: 'example.test' }, fingerprint: { confirmed: true } }),
        async runRemoteScript() {
          return {
            exitCode: 0,
            output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
              ok: true,
              source: 'oauth-live',
              fetchedAt: goodSynced,
              account: { loggedIn: true, subscription: 'max 5x' },
              windows: { fiveHour: { utilization: 10, pct: 10, resets_at: future } },
              tokens: {},
            })}`,
          };
        },
      },
    };
    await usage.fetchClaudeUsage(liveDeps, { force: true });
    assert.equal(refreshedHits.length, 1, 'oauth-live must notify onUsageRefreshed');

    // 2. source === 'cache' 不得覆盖 last-good，且必须标记 windowsStale = true
    const cacheUsage = freshUsage();
    cacheUsage.resetUsageProbeStateForTests();
    const cacheRes = await cacheUsage.fetchClaudeUsage({
      getChatsRoot: () => '',
      vpsWizard: {
        loadState: () => ({ connection: { host: 'example.test' }, fingerprint: { confirmed: true } }),
        async runRemoteScript() {
          return {
            exitCode: 0,
            output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
              ok: true,
              source: 'cache',
              fetchedAt: new Date().toISOString(),
              account: { loggedIn: true, subscription: 'max 5x' },
              windows: { fiveHour: { utilization: 88, pct: 88, resets_at: future } },
              tokens: {},
            })}`,
          };
        },
      },
    }, { force: true });
    assert.equal(cacheRes.windowsStale, true, "source==='cache' must be marked stale");
    assert.equal(cacheRes.windowsFetchedAt, goodSynced, "source==='cache' must not overwrite last-good timestamp");
    const saved = JSON.parse(fs.readFileSync(lastGoodFile, 'utf8'));
    assert.equal(saved.windows.fiveHour.utilization, 10, "source==='cache' must not overwrite last-good file");

    // 3. awaitRefresh: true 时即使有 last-good 也要直等待远端返回而不是先吐旧 SWR 快照
    let remoteCalls = 0;
    const waitUsage = freshUsage();
    waitUsage.resetUsageProbeStateForTests();
    const waited = await waitUsage.fetchClaudeUsage({
      getChatsRoot: () => '',
      vpsWizard: {
        loadState: () => ({ connection: { host: 'example.test' }, fingerprint: { confirmed: true } }),
        async runRemoteScript() {
          remoteCalls += 1;
          return {
            exitCode: 0,
            output: `TAKT_CLAUDE_USAGE:${JSON.stringify({
              ok: true,
              source: 'oauth-live',
              fetchedAt: new Date().toISOString(),
              account: { loggedIn: true, subscription: 'max 5x' },
              windows: { fiveHour: { utilization: 35, pct: 35, resets_at: future } },
              tokens: {},
            })}`,
          };
        },
      },
    }, { force: false, awaitRefresh: true, maxAgeMs: 1000 });
    assert.equal(remoteCalls, 1);
    assert.equal(waited.windows.fiveHour.utilization, 35);
    assert.equal(waited.windowsStale, false);
  } finally {
    unsub();
  }
  try { fs.rmSync(lastGoodFile, { force: true }); } catch { /* ignore */ }
  console.log('cache source degraded & awaitRefresh: ok');
}

async function main() {
  testGeneratedScript();
  testPillCopy();
  await testStaleWindows();
  await testCacheFallbackAndLineParseAndDedup();
  await testCacheSourceDegradedAndAwaitRefresh();
  await testFetchWiring();
  await testStaleWhileRevalidate();
  const py = findPython();
  if (!py) throw new Error('python is required to verify jsonl skip');
  testPythonScan(py);
  try { fs.rmSync(lastGoodFile, { force: true }); } catch { /* ignore */ }
  console.log('claude-usage-timeout: all ok');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
