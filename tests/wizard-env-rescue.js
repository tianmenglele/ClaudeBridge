'use strict';
/**
 * Network rescue — mock runners only; does not mutate this machine's proxy in assertions that require writes.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-rescue-'));
process.env.CLAUDEBRIDGE_HOME = tmp;
process.env.TAKT_HOME = tmp;
process.env.TAKT_REQUIRE_MCP_TOKEN = '1';

const rescue = require('../server/env-rescue');

function main() {
  assert.equal(rescue.parseRegValue('    ProxyEnable    REG_DWORD    0x1\r\n', 'ProxyEnable'), '0x1');
  assert.equal(rescue.parseRegValue('    ProxyServer    REG_SZ    127.0.0.1:7890\r\n', 'ProxyServer'), '127.0.0.1:7890');

  const assessmentWarn = rescue.assess(
    { proxyEnable: true, proxyServer: '127.0.0.1:7890', autoConfigUrl: null },
    { supported: true, direct: false },
    [{ name: 'clash-verge' }],
  );
  assert.equal(assessmentWarn.level, 'warn');
  assert.ok(assessmentWarn.issues.some((i) => i.id === 'user_proxy_on'));
  assert.ok(assessmentWarn.issues.some((i) => i.id === 'conflict_processes'));

  const assessmentOk = rescue.assess(
    { proxyEnable: false, proxyServer: null, autoConfigUrl: null },
    { supported: true, direct: true },
    [],
  );
  assert.equal(assessmentOk.level, 'ok');

  let denied = false;
  try {
    rescue.applyRescue({ action: 'clearUserProxy' });
  } catch (e) {
    denied = /confirm/i.test(String(e && e.message || e));
  }
  assert.equal(denied, true);

  const mockInspect = {
    at: '2026-01-01T00:00:00.000Z',
    platform: 'win32',
    userProxy: { supported: true, proxyEnable: true, proxyServer: '127.0.0.1:1', autoConfigUrl: null, detail: 'mock on' },
    winhttp: { supported: true, direct: true, raw: 'Direct access', detail: 'mock' },
    envProxy: { processEnv: {}, detail: 'none' },
    conflicts: [],
    assessment: assessmentWarn,
    actions: {},
    limits: [],
  };

  const snap = rescue.applyRescue(
    { action: 'snapshot', confirm: true },
    { inspect: () => mockInspect },
  );
  assert.equal(snap.ok, true);
  assert.ok(snap.saved && snap.saved.file && fs.existsSync(snap.saved.file));
  assert.ok(fs.existsSync(path.join(tmp, 'rescue', 'last-snapshot.json')));

  const cleared = rescue.applyRescue(
    { action: 'clearUserProxy', confirm: true },
    {
      clearUserProxy: () => ({
        ok: true,
        action: 'clearUserProxy',
        saved: snap.saved,
        steps: [{ id: 'mock', ok: true, detail: 'ok' }],
        note: 'mock cleared',
        state: { ...mockInspect, userProxy: { ...mockInspect.userProxy, proxyEnable: false } },
      }),
    },
  );
  assert.equal(cleared.ok, true);
  assert.equal(cleared.action, 'clearUserProxy');

  // Live inspect should at least return a shaped object on this host
  const live = rescue.inspectRescue();
  assert.ok(live.assessment && live.assessment.level);
  assert.ok(Array.isArray(live.limits));
  assert.ok(live.actions && live.actions.clearUserProxy);

  console.log(JSON.stringify({
    ok: true,
    liveLevel: live.assessment.level,
    snapshotFile: path.basename(snap.saved.file),
    mutatedHostProxy: false,
  }, null, 2));
}

main();
