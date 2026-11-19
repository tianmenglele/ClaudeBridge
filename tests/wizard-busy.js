'use strict';
/**
 * Local/synthetic tests for the shared wizard busy lock.
 * Does not contact a real VPS. Does not delete any directories.
 */
const assert = require('node:assert/strict');
const { createWizardBusy, isBusyModalActive, shouldBlockBackgroundEvent, nextTrappedFocusIndex } = require('../server/public/wizard-busy.js');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 240) : ''));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function runBusy(busy, op, label, fn) {
  const t = busy.begin(op, label);
  if (!t.ok) return { skipped: true, reason: 'busy', label: t.label };
  try {
    const out = await fn(t.gen);
    if (busy.stale(t.gen)) return { stale: true, value: out };
    return { ok: true, value: out };
  } catch (e) {
    if (busy.stale(t.gen)) return { stale: true, error: e };
    throw e;
  } finally {
    busy.end(t.gen);
  }
}

(async function main() {
  const busy = createWizardBusy();
  rec('starts idle', busy.isOn() === false && busy.get().gen === 0);

  const a = busy.begin('preflight', '正在做只读环境预检');
  rec('begin grants ticket', a.ok === true && a.gen === 1 && busy.isOn() === true);
  const b = busy.begin('preflight', '第二次');
  rec('double begin rejected (one request)', b.ok === false && b.reason === 'busy' && b.gen === 1 && busy.isOn() === true);

  rec('elapsed present, no percent field', busy.get().elapsedMs >= 0 && busy.get().percent == null);
  rec('wrong gen end does not clear', busy.end(99) === false && busy.isOn() === true);
  rec('matching gen end clears', busy.end(a.gen) === true && busy.isOn() === false);

  // Late stale response must not overwrite newer state
  let applied = '';
  const t1 = busy.begin('preflight', '慢请求 A');
  const slowA = sleep(80).then(() => {
    if (busy.stale(t1.gen)) return { stale: true };
    applied = 'A';
    return { stale: false };
  });
  busy.end(t1.gen);
  const t2 = busy.begin('preflight', '新请求 B');
  rec('new gen after cancel/end', t2.ok === true && t2.gen !== t1.gen && busy.stale(t1.gen) === true);
  const late = await slowA;
  rec('late A ignored and does not overwrite', late.stale === true && applied === '' && busy.get().op === 'preflight' && busy.get().label === '新请求 B');
  busy.end(t2.gen);
  rec('B still owner until end, then idle', busy.isOn() === false);

  // timeout / failure restore
  try {
    await runBusy(busy, 'probe', '合成超时', async () => {
      await sleep(20);
      const err = new Error('SSH 连接超时。');
      err.code = 'timeout';
      throw err;
    });
    rec('timeout throws then restores', false, 'should have thrown');
  } catch (e) {
    rec('timeout throws then restores', busy.isOn() === false && e.code === 'timeout');
  }

  try {
    await runBusy(busy, 'preflight', '合成失败', async () => {
      const err = new Error('无法判断是 SSH 登录密码不正确，还是这台服务器不允许密码登录。这次输入不会被保存。');
      err.code = 'auth_failed';
      throw err;
    });
    rec('failure restores', false, 'should have thrown');
  } catch (e) {
    rec('failure restores', busy.isOn() === false && e.code === 'auth_failed');
  }

  let starts = 0;
  const first = runBusy(busy, 'preflight', '第一次', async () => {
    starts += 1;
    await sleep(30);
    return 'one';
  });
  const second = await runBusy(busy, 'preflight', '双击', async () => {
    starts += 1;
    return 'two';
  });
  const firstOut = await first;
  rec('double click / overlapping runBusy only starts once', starts === 1 && second.skipped === true && firstOut.ok === true && firstOut.value === 'one' && busy.isOn() === false);

  // Keyboard/submit cannot bypass: a guard around the same entry
  let submits = 0;
  function onEnter() {
    if (busy.isOn()) return false;
    submits += 1;
    return runBusy(busy, 'connect-probe', '键盘提交', async () => {
      await sleep(20);
      return true;
    });
  }
  const k1 = onEnter();
  const k2 = onEnter();
  rec('keyboard Enter blocked while busy', k2 === false);
  await k1;
  rec('keyboard submit counted once and restored', submits === 1 && busy.isOn() === false);

  // Step switch blocked while busy
  const step = { current: 'preflight' };
  function go(id) {
    if (busy.isOn()) return false;
    step.current = id;
    return true;
  }
  const ticket = busy.begin('preflight', '正在预检');
  rec('step switch blocked', go('plan') === false && step.current === 'preflight');
  busy.end(ticket.gen);
  rec('step switch allowed after restore', go('plan') === true && step.current === 'plan' && busy.isOn() === false);

  rec('cancel startBusy uses new gen so prior results stale', (() => {
    const x = createWizardBusy();
    const g1 = x.begin('execute', '安装中');
    x.end(g1.gen);
    const g2 = x.begin('cancel', '正在请求取消');
    return x.stale(g1.gen) === true && g2.ok === true && x.get().op === 'cancel';
  })());

  rec('fingerprint-pending busy object is not a modal', isBusyModalActive({ on: false, op: '', label: '' }) === false);
  rec('real busy opens modal policy', isBusyModalActive({ on: true, op: 'test-connect' }) === true);
  rec('background click/scroll blocked while modal', shouldBlockBackgroundEvent({ on: true }, false) === true);
  rec('events inside dialog are not blocked', shouldBlockBackgroundEvent({ on: true }, true) === false);
  rec('after busy end background is usable', shouldBlockBackgroundEvent({ on: false }, false) === false);
  rec('tab trap cycles forward and back', nextTrappedFocusIndex(3, 0, false) === 1 && nextTrappedFocusIndex(3, 0, true) === 2 && nextTrappedFocusIndex(1, 0, false) === 0);

  const failed = results.filter((r) => !r.ok);
  console.log('\n--- summary ---');
  console.log('passed=' + (results.length - failed.length) + ' failed=' + failed.length + ' (local/synthetic, not a real VPS)');
  if (failed.length) process.exitCode = 1;
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
