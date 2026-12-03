'use strict';
/**
 * Isolated local-SSH preflight session tests (not a real VPS).
 * Leaves the TAKT_HOME directory in place (no cleanup / no deletes).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const home = path.join(os.tmpdir(), 'takt-iso-preflight-' + crypto.randomBytes(4).toString('hex'));
fs.mkdirSync(path.join(home, 'wizard'), { recursive: true });
fs.mkdirSync(path.join(home, 'run'), { recursive: true });
fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
process.env.CLAUDEBRIDGE_HOME = home;
process.env.TAKT_HOME = home;
process.env.TAKT_SSH_CONFIG = path.join(home, 'ssh_config');
delete process.env.TAKT_PORT;
delete process.env.TAKT_MCP_PORT;

const { startLocalSsh } = require('./helpers/local-ssh-server');
const creds = require('../server/ssh-credentials');
const sshExec = require('../server/ssh-exec');
const vpsWizard = require('../server/vps-wizard');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 280) : ''));
}

function assertNoSecretLeak(secret, label) {
  const hits = [];
  function scan(dir) {
    if (!fs.existsSync(dir)) return;
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n);
      try {
        if (fs.statSync(f).isDirectory()) scan(f);
        else if (fs.readFileSync(f, 'utf8').includes(secret)) hits.push(path.relative(home, f));
      } catch { /* ignore unreadable */ }
    }
  }
  scan(home);
  if (hits.length) throw new Error((label || 'secret') + ' leaked into ' + hits.join(','));
}

async function startAndConfirm(ssh, password) {
  vpsWizard.setRoute({ route: 'vps' });
  const started = await vpsWizard.startConnection({
    host: '127.0.0.1',
    port: ssh.port,
    user: ssh.user,
    authMethod: 'password',
    password,
  });
  if (!(started.fingerprint && started.fingerprint.sha256)) {
    throw new Error('keyscan failed: ' + JSON.stringify(started && started.lastError || started));
  }
  await vpsWizard.confirmFingerprint(started.fingerprint.sha256);
  return started;
}

(async function main() {
  rec('classify All configured authentication methods failed (password)', (() => {
    const c = sshExec.classifyAuthFailure('All configured authentication methods failed', { authMethod: 'password' });
    return !!(c && c.code === 'auth_failed' && /无法判断/.test(c.message) && c.next && !/All configured/i.test(c.message));
  })());
  rec('classify authentication methods failed (short)', (() => {
    const c = sshExec.classifyAuthFailure('authentication methods failed', { authMethod: 'password' });
    return !!(c && c.code === 'auth_failed' && /无法判断/.test(c.message));
  })());

  const ssh = await startLocalSsh({ dir: path.join(home, 'sshd-pass') });
  const connBase = { host: '127.0.0.1', port: ssh.port, user: ssh.user };
  try {
    await startAndConfirm(ssh, ssh.password);
    const pre = await vpsWizard.runPreflight();
    rec('password preflight success (local ssh, not a real VPS)', !!(pre.plan || (pre.preflight && pre.preflight.facts)), pre.state && pre.state.lastError);
    rec('success clears lastError', !pre.state.lastError && !pre.state.lastErrorCode);
    assertNoSecretLeak(ssh.password, 'password');
    rec('password not persisted after success', true);

    creds.remember({ ...connBase, authMethod: 'password' }, { password: 'WrongPassword-NOPE' });
    // Re-bind wizard connection to same host if reset somehow; state should still have connection.
    let wrongMsg = '';
    let wrongCode = '';
    try {
      await vpsWizard.runPreflight();
      rec('password wrong preflight throws', false, 'should throw');
    } catch (e) {
      wrongMsg = String(e.message || '');
      wrongCode = e.code || (vpsWizard.publicState().lastErrorCode);
      const st = vpsWizard.publicState();
      rec('password wrong Chinese in-page error, not raw ssh2 English',
        st.stage === 'failed'
        && st.lastErrorCode === 'auth_failed'
        && /无法判断/.test(st.lastError || wrongMsg)
        && !/All configured authentication methods failed/i.test(st.lastError || '')
        && !!st.lastErrorNext
        && st.connection && st.connection.host === '127.0.0.1'
        && st.fingerprint && st.fingerprint.confirmed === true,
        (st.lastError || wrongMsg).slice(0, 200));
      rec('wrong-password error carries code', wrongCode === 'auth_failed' || st.lastErrorCode === 'auth_failed');
    }

    creds.clear(connBase);
    const before = Date.now();
    try {
      await vpsWizard.runPreflight();
      rec('missing session secret_missing', false, 'should throw');
    } catch (e) {
      const st = vpsWizard.publicState();
      const elapsed = Date.now() - before;
      rec('missing/expired session returns secret_missing without pretending a live SSH login',
        e.code === 'secret_missing'
        && st.lastErrorCode === 'secret_missing'
        && /没有可用的 SSH 登录密码/.test(st.lastError || e.message)
        && st.connection && st.connection.host === '127.0.0.1'
        && elapsed < 3000,
        'elapsedMs=' + elapsed);
    }
  } finally {
    try { await ssh.close(); } catch {}
    creds.clearAll();
  }

  const kbd = await startLocalSsh({ dir: path.join(home, 'sshd-kbd'), passwordAuth: false });
  try {
    await startAndConfirm(kbd, kbd.password);
    const pre = await vpsWizard.runPreflight();
    rec('keyboard-interactive-only local server preflight succeeds (password auth disabled on server)',
      !!(pre.plan || (pre.preflight && pre.preflight.facts)),
      pre.state && pre.state.lastError);
    assertNoSecretLeak(kbd.password, 'kbd-password');
    rec('kbd-int password not persisted', true);
  } catch (e) {
    rec('keyboard-interactive-only local server preflight succeeds (password auth disabled on server)', false, e && e.message);
  } finally {
    try { await kbd.close(); } catch {}
    creds.clearAll();
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n--- summary ---');
  console.log('passed=' + (results.length - failed.length) + ' failed=' + failed.length + ' home=' + home + ' (left in place, not a real VPS)');
  if (failed.length) process.exitCode = 1;
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
