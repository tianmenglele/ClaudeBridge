#!/usr/bin/env node
'use strict';
/**
 * 隔离单元测试：VPS Claude CLI 自动版本巡检、空闲无感升级与模型目录广播。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const autoSyncMod = require('../server/vps-claude-auto-sync');

async function testPureHelpers() {
  assert.equal(autoSyncMod.compareSemver('2.1.354', '2.1.337'), 1);
  assert.equal(autoSyncMod.compareSemver('2.1.337', '2.1.354'), -1);
  assert.equal(autoSyncMod.compareSemver('2.1.354 (Claude Code)', '2.1.354'), 0);
  const parsed = autoSyncMod.parseRemoteVersionOutput('CLAUDE_VER=2.1.337 (Claude Code)\nNPM_CLAUDE_LATEST=2.1.354\n');
  assert.deepEqual(parsed, { installedVersion: '2.1.337', latestVersion: '2.1.354' });

  const d1 = autoSyncMod.computeModelsDigest([
    { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] },
    { value: 'sonnet', displayName: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5', supportedEffortLevels: ['low'] },
  ]);
  const d2 = autoSyncMod.computeModelsDigest([
    { value: 'sonnet', displayName: 'Sonnet 5.5', resolvedModel: 'claude-sonnet-5-5', supportedEffortLevels: ['low'] },
    { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] },
  ]);
  const d3 = autoSyncMod.computeModelsDigest([
    { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] },
    { value: 'nova', displayName: 'Nova 6', resolvedModel: 'claude-nova-6', supportedEffortLevels: ['high'] },
  ]);
  assert.equal(d1, d2, 'models digest must be order-independent');
  assert.notEqual(d1, d3, 'models digest must change when model catalog changes');
  console.log('vps-claude-auto-sync pure helpers: ok');
}

async function testAutoUpgradeDeferredAndDigestChange() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-auto-sync-'));
  const catPath = path.join(tmp, 'vps-claude-catalog.json');
  try {
    let busy = true;
    let upgradeCalls = 0;
    let recordedInstalled = null;
    const events = [];
    let currentModels = [
      { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['high'] },
    ];
    let currentRemoteVer = '2.1.337';

    const fakeWizard = {
      loadState: () => ({ connection: { host: 'vps.example' }, fingerprint: { confirmed: true } }),
      async runRemoteScript(script) {
        if (String(script).includes('NPM_CLAUDE_LATEST=')) {
          return { ok: true, output: `CLAUDE_VER=${currentRemoteVer} (Claude Code)\nNPM_CLAUDE_LATEST=2.1.354\n` };
        }
        upgradeCalls += 1;
        currentRemoteVer = '2.1.354';
        return { ok: true, output: 'CLAUDE_UPGRADE_OK version=2.1.354 (Claude Code)\n' };
      },
    };
    const sync = autoSyncMod.createVpsClaudeAutoSync({
      catalogPath: catPath,
      vpsWizard: fakeWizard,
      envDesktop: { buildClaudeCliUpgradeScript: () => 'FAKE_UPGRADE_SCRIPT' },
      claudeModelsFilter: {
        resetModelsCacheForTest() {},
        async getSupportedModelsCached() { return currentModels; },
      },
      envUpstream: { recordRemoteInstalled: (m) => { recordedInstalled = m; } },
      isBusy: () => busy,
      minAutoCheckMs: 60000,
      onModelsUpdated: (info) => events.push(info),
    });

    // 1. 繁忙时严禁升级，必须标 deferredUpgrade: true
    const rBusy = await sync.checkAndSyncNow({ allowUpgrade: true, force: true });
    assert.equal(rBusy.upgraded, false);
    assert.equal(rBusy.deferredUpgrade, true);
    assert.equal(upgradeCalls, 0, 'must never upgrade VPS claude while busy');
    assert.equal(autoSyncMod.readCatalogState({ catalogPath: catPath }).deferredUpgrade, true);
    assert.equal(events.length, 1, 'initial catalog digest writes and emits once');

    // 2. 空闲后再次检查应立刻执行升级并清空 deferredUpgrade
    busy = false;
    const rIdle = await sync.checkAndSyncNow({ allowUpgrade: true, force: false, _fromDeferred: true });
    assert.equal(rIdle.upgraded, true);
    assert.equal(rIdle.deferredUpgrade, false);
    assert.equal(upgradeCalls, 1);
    assert.equal(rIdle.catalog.version, '2.1.354');
    assert.ok(rIdle.catalog.upgradedAt > 0);
    assert.deepEqual(recordedInstalled, { 'claude-code': '2.1.354' });
    assert.equal(events.length, 2);
    assert.equal(events[1].upgraded, true);

    // 3. CLI 版本未变但服务端新增模型时，digest 变化仍自动广播
    currentModels = [
      ...currentModels,
      { value: 'sonnet-next', displayName: 'Sonnet 6', resolvedModel: 'claude-sonnet-6', supportedEffortLevels: ['low', 'high'] },
    ];
    const rModelOnly = await sync.checkAndSyncNow({ allowUpgrade: true, force: true });
    assert.equal(rModelOnly.upgraded, false);
    assert.equal(rModelOnly.modelsChanged, true);
    assert.equal(upgradeCalls, 1);
    assert.equal(events.length, 3);
    assert.equal(events[2].modelsCount, 2);

    console.log('vps-claude-auto-sync upgrade/defer/digest: ok');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function main() {
  await testPureHelpers();
  await testAutoUpgradeDeferredAndDigestChange();
  console.log(JSON.stringify({ ok: true, suite: 'vps-claude-auto-sync' }));
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
