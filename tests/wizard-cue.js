'use strict';
/**
 * Local/synthetic tests for wizard step cue and main-action choice.
 * Does not contact a real VPS.
 */
const assert = require('node:assert/strict');
require('../server/public/wizard-auth-status.js');
const { describeWizardStep, evidenceReady, fingerprintConfirmState, cancelButtonShouldShow, describeProbeResult, normalizeProbe, probeHasEvidence, humanizeWizardError, canEnterDone } = require('../server/public/wizard-cue.js');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 200) : ''));
}

try {
  const c = describeWizardStep('connect', { stage: 'idle' }, { on: false });
  rec('connect points to test-connection button', c.mainId === 'btnTestConnect' && /本软件/.test(c.where) && /测试连接/.test(c.next) && /不会把扫到指纹说成登录成功/.test(c.next));

  const busy = describeWizardStep('connect', { stage: 'idle' }, { on: true, label: '正在探测主机指纹' });
  rec('busy overrides to waiting, no second main action', busy.kind === 'busy' && busy.mainId == null && /请稍候/.test(busy.next) && !/%/.test(busy.next));

  const fpEmpty = describeWizardStep('fingerprint', { stage: 'idle' }, { on: false });
  rec('fingerprint without scan explains and offers back', fpEmpty.mainId === 'btnBackConnect' && /还不能确认/.test(fpEmpty.why));

  const fpWait = describeWizardStep('fingerprint', { fingerprint: { sha256: 'AA', confirmed: false } }, { on: false });
  rec('fingerprint pending is console then app', fpWait.mainId === 'btnConfirmFp' && /控制台/.test(fpWait.where) && /指纹一致，确认/.test(fpWait.next) && /跳过/.test(fpWait.next + fpWait.status));

  const fpOk = describeWizardStep('fingerprint', { fingerprint: { sha256: 'AA', confirmed: true } }, { on: false });
  rec('fingerprint confirmed is ok, confirm button not primary', fpOk.kind === 'ok' && fpOk.mainId == null);

  const fpSkip = describeWizardStep('fingerprint', { fingerprint: { sha256: 'AA', confirmed: true, skipped: true } }, { on: false });
  rec('fingerprint skipped is ok with skip status', fpSkip.kind === 'ok' && fpSkip.mainId == null && /跳过/.test(fpSkip.status));

  const fpSkipBtn = fingerprintConfirmState({ sha256: 'AA', confirmed: false }, { on: false });
  rec('fingerprint skip button enabled when scanned', fpSkipBtn.skipDisabled === false && fpSkipBtn.disabled === false);

  const pre0 = describeWizardStep('preflight', { fingerprint: { confirmed: true } }, { on: false });
  rec('preflight not run: main is run button, next disabled explained', pre0.mainId === 'btnPreflight' && /软门|跳过/.test(pre0.why + pre0.status) && /开始检查|跳过检查/.test(pre0.next));

  const preFail = describeWizardStep('preflight', { stage: 'failed', lastError: 'x', lastErrorCode: 'auth_failed' }, { on: false });
  rec('preflight failure recovery is retry, not false success', preFail.kind === 'bad' && preFail.mainId === 'btnPreflight' && /开始检查|跳过检查/.test(preFail.next));

  const preSkip = describeWizardStep('preflight', { preflight: { skipped: true, facts: {}, osInfo: { supported: true } } }, { on: false });
  rec('preflight skipped is soft ok with plan next', preSkip.kind === 'ok' && preSkip.mainId === 'btnToPlan' && /跳过/.test(preSkip.status));

  const preOk = describeWizardStep('preflight', { preflight: { facts: {}, osInfo: { supported: true } } }, { on: false });
  rec('preflight success promotes next button', preOk.kind === 'ok' && preOk.mainId === 'btnToPlan' && /只读/.test(preOk.status));

  const plan0 = describeWizardStep('plan', {}, { on: false });
  rec('plan without data explains missing preflight', plan0.mainId === 'btnBackPre' && /还没有变更清单/.test(plan0.why));

  const planWait = describeWizardStep('plan', { plan: { canAutoInstall: true, confirmToken: 't' }, stage: 'plan' }, { on: false });
  rec('plan unconfirmed main is confirm, execute explained', planWait.mainId === 'btnConfirmPlan' && /请先确认清单/.test(planWait.why));

  const planGo = describeWizardStep('plan', { plan: { canAutoInstall: true, confirmed: true, confirmToken: 't' }, stage: 'await_confirm' }, { on: false });
  rec('plan confirmed main is execute, honest write boundary', planGo.mainId === 'btnExecute' && /写入/.test(planGo.where + planGo.next));

  const planNo = describeWizardStep('plan', { plan: { canAutoInstall: false, stopReason: '系统不支持' } }, { on: false });
  rec('unsupported plan does not offer execute as main', planNo.mainId == null && planNo.kind === 'bad' && /不要盲点执行/.test(planNo.next));

  const evNo = { checks: { cliRunnable: { ok: true }, tmuxAttachable: { ok: false }, authStatus: { ok: false } } };
  rec('evidenceReady requires cli+tmux+auth', evidenceReady(evNo).ok === false && evidenceReady(evNo).missing.includes('tmux') && evidenceReady(evNo).missing.includes('授权状态'));
  rec('incomplete evidence does not look ready', evidenceReady({ checks: { cliRunnable: { ok: true }, tmuxAttachable: { ok: true }, reverseLoopbackLocal: { ok: false } } }).ok === false);

  const evOk = { checks: { cliRunnable: { ok: true }, tmuxAttachable: { ok: true }, authStatus: { ok: true, detail: JSON.stringify({ loggedIn: true, authMethod: 'claudeai', loginExpiresAt: null }), exitCode: 0 }, reverseLoopbackLocal: { ok: false }, reverseLoopbackViaVps: { ok: false, detail: 'MCP_TUNNEL_DOWN' } } };
  rec('tunnel failure does not block completion', evidenceReady(evOk).ok === true);

  const evShot = { checks: { cliRunnable: { ok: true }, tmuxAttachable: { ok: true }, authStatus: { ok: true, detail: JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', loginExpiresAt: null }), exitCode: 0 }, reverseLoopbackViaVps: { ok: false } } };
  rec('screenshot loggedIn false is not ready even if ok flag was true', evidenceReady(evShot).ok === false);
  rec('stale done cannot enter complete', canEnterDone({ stage: 'done', evidence: evShot }) === false);

  const auth0 = describeWizardStep('auth', {}, { on: false });
  rec('auth first points to verify after official login', auth0.mainId === 'btnVerify' && /ubuntu/.test(auth0.where) && /不代登/.test(auth0.next) && /还不能进入完成/.test(auth0.why));

  const authOk = describeWizardStep('auth', { evidence: evOk }, { on: false });
  rec('auth ready promotes 进入完成', authOk.mainId === 'btnToDone' && authOk.kind === 'ok' && authOk.status === '授权已确认');
  rec('auth ready does not claim 验证已通过 or full features', !/验证已通过/.test(authOk.status + authOk.next) && /不代表/.test(authOk.next));

  const authShot = describeWizardStep('auth', { stage: 'done', evidence: evShot }, { on: false });
  rec('screenshot cue is 授权未完成 and not 进入完成', authShot.status === '授权未完成' && authShot.mainId === 'btnVerify' && /在VPS的ubuntu环境完成官方授权，再重新验证/.test(authShot.next));

  const doneBlocked = describeWizardStep('done', { stage: 'done' }, { on: false });
  rec('done without real auth does not point home', doneBlocked.mainId !== 'btnGoHome' && doneBlocked.status !== '已完成');

  const done = describeWizardStep('done', { stage: 'done', evidence: evOk }, { on: false });
  rec('done points home when auth is really ready', done.mainId === 'btnGoHome' && done.kind === 'ok');

  const confBusy = fingerprintConfirmState({ confirmed: false, sha256: 'X' }, { on: true, label: '正在探测' });
  rec('confirm disabled while really busy, with reason', confBusy.disabled === true && /锁定/.test(confBusy.why));
  const confWait = fingerprintConfirmState({ confirmed: false, sha256: 'X' }, { on: false });
  rec('confirm enabled after scan, waiting for human, not treated as busy', confWait.disabled === false && confWait.skipDisabled === false && /跳过核对/.test(confWait.why));
  const confEmpty = fingerprintConfirmState(null, { on: false });
  rec('confirm disabled without scan explains why', confEmpty.disabled === true && /测试连接/.test(confEmpty.why));
  rec('cancel hidden on fingerprint pending (not a running task)', cancelButtonShouldShow({ stage: 'fingerprint' }, { on: false }) === false);
  rec('cancel visible during real busy', cancelButtonShouldShow({ stage: 'fingerprint' }, { on: true, op: 'test-connect' }) === true);
  rec('cancel visible while executing write job', cancelButtonShouldShow({ stage: 'executing', activeJob: { pid: 1 } }, { on: false }) === true);
  const missingProbe = {
    reachable: { status: 'reachable', label: 'ok' },
    identity: { status: 'trusted_match', label: 'match' },
    auth: { status: 'skipped_missing_secret', label: 'need secret' }
  };
  const missView = describeProbeResult(missingProbe, { fingerprint: { sha256: 'AA' } });
  rec('missing secret card is fill-credentials, not login success or fingerprint next',
    missView.kind === 'need' && missView.action === 'fill' && /补填登录信息/.test(missView.actionLabel) && !/账号认证成功/.test(missView.title) && missView.showNextFingerprint === false);
  const missCue = describeWizardStep('connect', { fingerprint: { sha256: 'AA' }, lastProbe: missingProbe }, { on: false });
  rec('missing secret cue does not repeat card next-step and does not push fingerprint',
    missCue.mainId === 'btnProbeAction' && missCue.next === '' && /补填/.test(missCue.status) && !/下一步/.test(missCue.status + missCue.next));

  const pendingProbe = {
    reachable: { status: 'reachable', label: 'ok' },
    identity: { status: 'pending', label: 'pending' },
    auth: { status: 'skipped_pending_identity' }
  };
  const pendView = describeProbeResult(pendingProbe, { fingerprint: { sha256: 'BB' } });
  rec('unknown host card is pending fingerprint, not login success',
    pendView.kind === 'wait' && pendView.action === 'fingerprint' && /待核对指纹/.test(pendView.title) && !/^登录成功/.test(pendView.title));
  const netProbe = { reachable: { status: 'timeout', label: 'timeout' }, identity: { status: 'untested' }, auth: { status: 'untested' } };
  const netView = describeProbeResult(netProbe, {});
  rec('network failure card is bad and offers retry, not green success',
    netView.kind === 'bad' && netView.action === 'retry' && netView.cueKind === 'bad');
  const okView = describeProbeResult({
    reachable: { status: 'reachable' },
    identity: { status: 'trusted_match' },
    auth: { status: 'success' }
  }, { fingerprint: { sha256: 'CC', confirmed: true } });
  rec('auth success card is ok and not a credentials warning',
    okView.kind === 'ok' && /账号认证成功/.test(okView.title));



  rec('null probe is 尚未测试, not connected',
    describeProbeResult(null, {}).kind === 'untested' && describeProbeResult(null, {}).title.indexOf('尚未测试') >= 0 && describeProbeResult(null, {}).title.indexOf('已连上') < 0);
  rec('nested null sections are incomplete, not connected',
    (() => { const v = describeProbeResult({ reachable: null, identity: null, auth: null }, {}); return v.kind === 'bad' && /未获得测试结果/.test(v.title) && !/已连上/.test(v.title); })());
  rec('empty object is incomplete, not connected',
    (() => { const v = describeProbeResult({}, {}); return !probeHasEvidence({}) && /未获得测试结果/.test(v.title) && !/已连上/.test(v.title); })());
  rec('all-untested leftover probe is incomplete, not connected',
    (() => { const v = describeProbeResult({ reachable: { status: 'untested', label: '未测' }, identity: { status: 'untested', label: '未测' }, auth: { status: 'untested', label: '未测' } }, {}); return /未获得测试结果/.test(v.title) && !/已连上/.test(v.title) && v.action === 'retry'; })());
  rec('old format with no evidence is incomplete',
    (() => { const v = describeProbeResult({ ok: true, result: 'maybe' }, {}); return /未获得测试结果/.test(v.title) && !/已连上/.test(v.title); })());
  rec('old network alias with reachable evidence is not incomplete',
    (() => { const v = describeProbeResult({ network: { status: 'timeout', label: '超时' } }, {}); return v.kind === 'bad' && /超时|无法连上/.test(v.title + v.status); })());
  rec('technical TypeError is humanized to Chinese, tech kept aside',
    (() => { const h = humanizeWizardError(new Error("Cannot read properties of null (reading 'message')")); return /测试未完成/.test(h.message) && !/Cannot read properties/.test(h.message) && /Cannot read properties/.test(h.tech); })());

} catch (e) {
  rec('suite', false, e && e.stack || e);
}

const failed = results.filter((r) => !r.ok);
console.log('\n--- summary ---');
console.log('passed=' + (results.length - failed.length) + ' failed=' + failed.length + ' (local/synthetic, not a real VPS)');
if (failed.length) process.exitCode = 1;
