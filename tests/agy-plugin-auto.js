'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const autoMod = require('../server/agy-plugin-auto');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function run() {
  // 1. Intent matching (positive + tightened negative anti-false-positive cases)
  assert.deepEqual(autoMod.matchManagedPlugins('帮我看看 https://www.figma.com/design/abc 这份 Figma 设计稿'), ['figma']);
  assert.deepEqual(autoMod.matchManagedPlugins('检查一下 FigJam 画布'), ['figma']);
  assert.deepEqual(autoMod.matchManagedPlugins('用 wrangler deploy 部署 Cloudflare'), ['cloudflare']);
  assert.deepEqual(autoMod.matchManagedPlugins('把 R2 bucket 和 D1 database 配好并启用 Turnstile'), ['cloudflare']);
  assert.deepEqual(autoMod.matchManagedPlugins('帮我用 invideo 把这些素材剪辑成片'), ['invideo']);
  assert.deepEqual(autoMod.matchManagedPlugins('把这段会议录音转录成文字'), ['scriptivox']);
  assert.deepEqual(autoMod.matchManagedPlugins('用可灵图生视频生成一个 5 秒镜头'), ['kling-ai']);
  assert.deepEqual(autoMod.matchManagedPlugins('跑一下 CodeRabbit review 深度安全扫描'), ['coderabbit']);
  assert.deepEqual(
    autoMod.matchManagedPlugins('参考 figma 设计稿，再部署 cloudflare worker 并用 coderabbit review'),
    ['figma', 'cloudflare', 'coderabbit']
  );

  // Negative cases (everyday dev/art prompts must NOT wake heavy plugins)
  assert.deepEqual(autoMod.matchManagedPlugins('修一下登录按钮样式居中问题'), []);
  assert.deepEqual(autoMod.matchManagedPlugins('把 worker 线程数调成 4'), []);
  assert.deepEqual(autoMod.matchManagedPlugins('跑一下单元测试看看报错原因'), []);
  assert.deepEqual(autoMod.matchManagedPlugins('看看本地设计稿配色和原型图比例'), []);
  assert.deepEqual(autoMod.matchManagedPlugins('这里逻辑可以更可灵活一点'), []);
  assert.deepEqual(autoMod.matchManagedPlugins('整理一份代码审查报告和会议纪要'), []);
  assert.deepEqual(autoMod.matchManagedPlugins(''), []);

  // 2. Output parsing (JSON + plain text fallback)
  const jsonParsed = autoMod.parsePluginListOutput(JSON.stringify([
    { name: 'figma', enabled: false },
    { name: 'cloudflare', enabled: true },
    { name: 'agy-dart', enabled: true },
  ]));
  assert.equal(jsonParsed.figma, false);
  assert.equal(jsonParsed.cloudflare, true);
  assert.equal(jsonParsed['agy-dart'], true);

  const textParsed = autoMod.parsePluginListOutput([
    'Installed plugins:',
    '- figma (disabled, 2.2.0)',
    '- cloudflare (enabled, 1.0.4)',
    '- invideo (disabled, 0.1.5)',
  ].join('\n'));
  assert.equal(textParsed.figma, false);
  assert.equal(textParsed.cloudflare, true);
  assert.equal(textParsed.invideo, false);

  // 3. Lifecycle: ensureEnabled (serial, cache, unmanaged rejection) + busy guard + idle reap
  const tmpDir = makeTempDir('cb-agy-auto-');
  try {
    const stateFile = path.join(tmpDir, 'state.json');
    let clock = 1_700_000_000_000;
    let busyCli = false;
    let busyDb = false;
    const calls = [];
    const enabledState = {
      figma: false,
      cloudflare: false,
      invideo: false,
      scriptivox: false,
      'kling-ai': false,
      coderabbit: false,
      'agy-dart': true,
    };

    const svc = autoMod.createAgyPluginAuto({
      stateFile,
      idleTtlMs: 30 * 60 * 1000,
      statusCacheMs: 15 * 1000,
      recentActivityGuardMs: 2 * 60 * 1000,
      now: () => clock,
      checkActiveCliProcesses: async () => busyCli,
      checkAionUiRunningSessions: () => busyDb,
      runAgy: async (args) => {
        calls.push(args.slice());
        if (args[0] === 'plugin' && args[1] === 'list') {
          return JSON.stringify(Object.keys(enabledState).map((k) => ({ name: k, enabled: enabledState[k] })));
        }
        if (args[0] === 'plugin' && args[1] === 'enable') {
          await new Promise((r) => setTimeout(r, 15));
          enabledState[args[2]] = true;
          return 'ok';
        }
        if (args[0] === 'plugin' && args[1] === 'disable') {
          enabledState[args[2]] = false;
          return 'ok';
        }
        throw new Error('unexpected args: ' + args.join(' '));
      },
    });

    // No match -> 0 CLI calls
    const rNone = await svc.ensureEnabled({ text: '普通聊天消息' });
    assert.equal(rNone.ok, true);
    assert.deepEqual(rNone.matched, []);
    assert.equal(calls.length, 0);

    // Reject unmanaged plugins cleanly
    const rRej = await svc.ensureEnabled({ plugins: ['agy-dart', 'unknown-plugin'] });
    assert.equal(rRej.ok, true);
    assert.deepEqual(rRej.matched, []);
    assert.deepEqual(rRej.rejected, ['agy-dart', 'unknown-plugin']);
    assert.equal(calls.length, 0);

    // Cold-state first ensureEnabled calls `enable` directly (no blocking `list`)
    const [r1, r2] = await Promise.all([
      svc.ensureEnabled({ text: '看一下 figma.com 设计稿' }),
      svc.ensureEnabled({ plugins: ['figma', 'cloudflare'] }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.deepEqual(r1.enabledNow, ['figma']);
    assert.deepEqual(r2.alreadyEnabled, ['figma']);
    assert.deepEqual(r2.enabledNow, ['cloudflare']);
    assert.equal(enabledState.figma, true);
    assert.equal(enabledState.cloudflare, true);
    assert.equal(calls.filter((c) => c[1] === 'list').length, 0, 'cold ensureEnabled must not block on list');
    assert.equal(calls.filter((c) => c[1] === 'enable' && c[2] === 'figma').length, 1);

    // Warm-state second ensureEnabled hits cache with 0 CLI calls
    const callsBeforeWarm = calls.length;
    const rWarm = await svc.ensureEnabled({ plugins: ['figma', 'cloudflare'] });
    assert.equal(rWarm.ok, true);
    assert.deepEqual(rWarm.alreadyEnabled, ['figma', 'cloudflare']);
    assert.deepEqual(rWarm.enabledNow, []);
    assert.equal(calls.length, callsBeforeWarm, 'warm ensureEnabled must make 0 CLI calls');

    // Reap blocked by recent activity guard
    clock += 60 * 1000;
    const reapRecent = await svc.reapIdlePlugins({ force: false });
    assert.equal(reapRecent.skipped, true);
    assert.equal(reapRecent.skippedReason, 'busy');
    assert.equal(enabledState.figma, true);

    // Reap blocked by active CLI process even after 40 min — must NOT rewrite existing state file
    const stateBeforeBusy = fs.readFileSync(stateFile, 'utf8');
    clock += 40 * 60 * 1000;
    busyCli = true;
    const reapCli = await svc.reapIdlePlugins({ force: false });
    assert.equal(reapCli.skipped, true);
    assert.equal(reapCli.skippedReason, 'busy');
    assert.equal(enabledState.figma, true);
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBeforeBusy, 'busy no-op reap must not rewrite existing state file');

    // Reap blocked by running DB session
    busyCli = false;
    busyDb = true;
    const reapDb = await svc.reapIdlePlugins({ force: false });
    assert.equal(reapDb.skipped, true);
    assert.equal(reapDb.skippedReason, 'busy');
    assert.equal(enabledState.figma, true);

    // Keep plugin used 10 min ago, reap plugin used 41 min ago
    busyDb = false;
    await svc.ensureEnabled({ plugins: ['cloudflare'] });
    clock += 10 * 60 * 1000;
    const reapPartial = await svc.reapIdlePlugins({ force: false });
    assert.equal(reapPartial.skipped, false);
    assert.deepEqual(reapPartial.disabledNow, ['figma']);
    assert.equal(enabledState.figma, false);
    assert.equal(enabledState.cloudflare, true);
    assert.equal(enabledState['agy-dart'], true);

    // Force reap disables remaining managed plugin while keeping core plugin
    const reapForce = await svc.reapIdlePlugins({ force: true });
    assert.equal(reapForce.skipped, false);
    assert.deepEqual(reapForce.disabledNow, ['cloudflare']);
    assert.equal(enabledState.cloudflare, false);
    assert.equal(enabledState['agy-dart'], true);

    // State persisted to disk — reaped plugins drop lastUsedAt & managedEnabledAt so later manual enable gets grace TTL
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(persisted.lastUsedAt && persisted.lastUsedAt.figma, undefined);
    assert.equal(persisted.lastUsedAt && persisted.lastUsedAt.cloudflare, undefined);
    assert.equal(persisted.managedEnabledAt.cloudflare, undefined);

    // Manually re-enabling a previously reaped plugin must receive a full grace TTL instead of instant reap
    enabledState.figma = true;
    const reapReenabledGrace = await svc.reapIdlePlugins({ force: false });
    assert.equal(reapReenabledGrace.skipped, false);
    assert.equal(enabledState.figma, true, 'manually re-enabled plugin after reap must get full grace TTL');
    assert.ok(reapReenabledGrace.kept.some((k) => k.name === 'figma'));
    clock += 31 * 60 * 1000;
    const reapReenabledAfterGrace = await svc.reapIdlePlugins({ force: false });
    assert.deepEqual(reapReenabledAfterGrace.disabledNow, ['figma']);
    assert.equal(enabledState.figma, false);

    // Manually enabled plugin with no timestamp gets full grace TTL instead of instant reap
    enabledState.invideo = true;
    const reapGrace = await svc.reapIdlePlugins({ force: false });
    assert.equal(reapGrace.skipped, false);
    assert.equal(enabledState.invideo, true, 'manually enabled plugin must receive grace TTL first');
    assert.ok(reapGrace.kept.some((k) => k.name === 'invideo'));
    clock += 31 * 60 * 1000;
    const reapAfterGrace = await svc.reapIdlePlugins({ force: false });
    assert.deepEqual(reapAfterGrace.disabledNow, ['invideo']);
    assert.equal(enabledState.invideo, false);

    // Real SQLite schema test (`conversations.status` & singular `acp_session.session_status`)
    const { DatabaseSync } = require('node:sqlite');
    const dbPath = path.join(tmpDir, 'mock-aionui.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, status TEXT); CREATE TABLE acp_session (conversation_id TEXT PRIMARY KEY, session_status TEXT); CREATE TABLE assistant_plugins (id TEXT PRIMARY KEY, status TEXT);');
    db.exec("INSERT INTO assistant_plugins VALUES ('weixin', 'running');");
    db.exec("INSERT INTO conversations VALUES ('c1', 'finished');");
    db.exec("INSERT INTO acp_session VALUES ('c1', 'idle');");
    assert.equal(autoMod.defaultCheckAionUiRunningSessions(dbPath), false, 'assistant_plugins must not count as busy');
    db.exec("UPDATE acp_session SET session_status = 'busy' WHERE conversation_id = 'c1';");
    assert.equal(autoMod.defaultCheckAionUiRunningSessions(dbPath), true, 'acp_session busy must count as busy');
    db.exec("UPDATE acp_session SET session_status = 'idle' WHERE conversation_id = 'c1'; UPDATE conversations SET status = 'running' WHERE id = 'c1';");
    assert.equal(autoMod.defaultCheckAionUiRunningSessions(dbPath), true, 'conversations running must count as busy');
    db.close();

    // First getState() after reap refreshes full cache (disable cleared statusCache.full); second must reuse cache
    const stPrime = await svc.getState();
    assert.equal(stPrime.ok, true);
    const listCallsAfterPrime = calls.filter((c) => c[1] === 'list').length;
    const st = await svc.getState();
    assert.equal(st.ok, true);
    assert.equal(st.stateFile, stateFile);
    assert.equal(st.plugins.length, 6);
    assert.ok(st.plugins.every((p) => typeof p.hint === 'string' && p.hint.length > 0), 'getState plugins must include hint');
    assert.equal(calls.filter((c) => c[1] === 'list').length, listCallsAfterPrime, 'getState() must reuse statusCache');

    const stFresh = await svc.getState({ fresh: true });
    assert.equal(stFresh.ok, true);
    assert.equal(stFresh.stateFile, stateFile);
    assert.equal(calls.filter((c) => c[1] === 'list').length, listCallsAfterPrime + 1, 'getState({ fresh: true }) must bypass statusCache');

    // 3b. Concurrent ensureEnabled during in-flight reap disable must NOT take fast-path alreadyEnabled
    let releaseDisable = null;
    let reapPromise = null;
    const disableStarted = new Promise((resStarted, rejStarted) => {
      const raceState = { figma: true };
      let raceClock = 1_700_100_000_000;
      const raceSvc = autoMod.createAgyPluginAuto({
        stateFile: path.join(tmpDir, 'race-state.json'),
        idleTtlMs: 5 * 60 * 1000,
        statusCacheMs: 60 * 1000,
        recentActivityGuardMs: 0,
        now: () => raceClock,
        checkActiveCliProcesses: async () => false,
        checkAionUiRunningSessions: () => false,
        runAgy: async (args) => {
          if (args[0] === 'plugin' && args[1] === 'list') {
            return JSON.stringify([{ name: 'figma', enabled: raceState.figma }]);
          }
          if (args[0] === 'plugin' && args[1] === 'disable') {
            resStarted({ raceSvc, raceState });
            await new Promise((r) => { releaseDisable = r; });
            raceState[args[2]] = false;
            return 'ok';
          }
          if (args[0] === 'plugin' && args[1] === 'enable') {
            raceState[args[2]] = true;
            return 'ok';
          }
          throw new Error('unexpected race args: ' + args.join(' '));
        },
      });
      raceSvc.ensureEnabled({ plugins: ['figma'] }).then(() => {
        raceClock += 10 * 60 * 1000;
        reapPromise = raceSvc.reapIdlePlugins({ force: false });
      }).catch(rejStarted);
    });
    const raceCtx = await disableStarted;
    const ensureDuringDisable = raceCtx.raceSvc.ensureEnabled({ plugins: ['figma'] });
    releaseDisable();
    const [reapRaceRes, ensureRaceRes] = await Promise.all([reapPromise, ensureDuringDisable]);
    assert.deepEqual(reapRaceRes.disabledNow, ['figma']);
    assert.deepEqual(ensureRaceRes.enabledNow, ['figma'], 'ensureEnabled during in-flight disable must re-enable instead of fast-pathing');
    assert.deepEqual(ensureRaceRes.alreadyEnabled, []);
    assert.equal(raceCtx.raceState.figma, true);

    const cfg = require('../config');
    const defState = autoMod.defaultStateFile();
    const expectedHome = cfg.TAKT_HOME || cfg.DATA_DIR || path.join(os.homedir(), '.takt-ai');
    assert.equal(defState, path.join(expectedHome, 'agy-plugin-auto.json'));
    assert.equal(defState.includes(`${path.sep}.takt${path.sep}`), false, 'defaultStateFile must not use legacy .takt dir');

    // 4. Default agy bin resolution (no dead hardcoded 'agy' fallback)
    const limitsMod = require('../server/ai-tool-limits');
    assert.equal(typeof limitsMod.findAgyBin, 'function', 'ai-tool-limits must export findAgyBin');
    assert.equal(typeof autoMod.resolveDefaultAgyBin, 'function', 'agy-plugin-auto must export resolveDefaultAgyBin');
    const resolvedBin = autoMod.resolveDefaultAgyBin();
    assert.equal(typeof resolvedBin, 'string');
    assert.ok(resolvedBin.length > 0, 'resolveDefaultAgyBin must return a non-empty string');

    // Verify omitting opts.agyBin delegates to resolveDefaultAgyBin() -> limits.findAgyBin() instead of hardcoded 'agy'
    const cp = require('node:child_process');
    const origExecFile = cp.execFile;
    const origFindAgyBin = limitsMod.findAgyBin;
    const autoModPath = require.resolve('../server/agy-plugin-auto');
    const savedAutoMod = require.cache[autoModPath];
    const sentinelBin = path.join(tmpDir, 'sentinel-agy-bin.exe');
    let capturedBin = null;
    let capturedArgs = null;
    try {
      limitsMod.findAgyBin = () => sentinelBin;
      cp.execFile = (bin, args, _opts, cb) => {
        capturedBin = bin;
        capturedArgs = args;
        process.nextTick(() => cb(null, '[]', ''));
      };
      delete require.cache[autoModPath];
      const freshAutoMod = require('../server/agy-plugin-auto');
      const svcDefaultBin = freshAutoMod.createAgyPluginAuto({
        stateFile: path.join(tmpDir, 'default-bin-state.json'),
        statusCacheMs: 0,
      });
      await svcDefaultBin.listStatuses(true);
      assert.equal(capturedBin, sentinelBin, 'omitting opts.agyBin must resolve via ai-tool-limits.findAgyBin() instead of hardcoded "agy"');
      assert.deepEqual(capturedArgs, ['plugin', 'list', '--json']);
    } finally {
      cp.execFile = origExecFile;
      limitsMod.findAgyBin = origFindAgyBin;
      if (savedAutoMod) require.cache[autoModPath] = savedAutoMod;
      else delete require.cache[autoModPath];
    }

    console.log('agy-plugin-auto: ok');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
