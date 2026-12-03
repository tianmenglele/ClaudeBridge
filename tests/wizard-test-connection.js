'use strict';
/**
 * Isolated test-connection stages (not a real VPS).
 * Leaves TAKT_HOME in place (no cleanup / no deletes).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tempRoot = fs.realpathSync(os.tmpdir());
const home = path.join(tempRoot, 'takt-iso-testconn-' + crypto.randomBytes(4).toString('hex'));
if (!path.resolve(home).toLowerCase().startsWith(tempRoot.toLowerCase())) {
  throw new Error('refusing to use a test home outside TEMP');
}
fs.mkdirSync(path.join(home, 'wizard'), { recursive: true });
fs.mkdirSync(path.join(home, 'run'), { recursive: true });
fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
process.env.CLAUDEBRIDGE_HOME = home;
process.env.TAKT_HOME = home;
process.env.TAKT_SSH_CONFIG = path.join(home, 'ssh_config');
delete process.env.TAKT_PORT;
delete process.env.TAKT_MCP_PORT;

const { startLocalSsh } = require('./helpers/local-ssh-server');
const vpsWizard = require('../server/vps-wizard');
const creds = require('../server/ssh-credentials');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 280) : ''));
}

function assertNoSecretLeak(secret, extra) {
  const blobs = [extra || ''];
  function scan(dir) {
    if (!fs.existsSync(dir)) return;
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n);
      try {
        if (fs.statSync(f).isDirectory()) scan(f);
        else blobs.push(fs.readFileSync(f, 'utf8'));
      } catch { /* ignore unreadable */ }
    }
  }
  scan(home);
  for (const b of blobs) {
    if (secret && String(b).includes(secret)) throw new Error('secret leaked');
  }
}

function runnerWith(keyscanFn, onSsh) {
  return {
    keyscan: keyscanFn,
    ssh: async (conn, cmd) => {
      if (onSsh) return onSsh(conn, cmd);
      throw new Error('ssh should not run');
    }
  };
}

(async function main() {
  const secret = 'takt-iso-secret-' + crypto.randomBytes(6).toString('hex');
  let ssh;
  let ssh2;
  let sshCalls = 0;
  try {
    ssh = await startLocalSsh({ dir: path.join(home, 'sshd-a') });
    const realScan = (host, port) => vpsWizard.defaultRunner().keyscan(host, port);

    const unknown = await vpsWizard.testConnection({
      host: '127.0.0.1',
      port: ssh.port,
      user: ssh.user,
      authMethod: 'password',
      password: secret,
    }, runnerWith(realScan, async () => {
      sshCalls += 1;
      return { exitCode: 0, stdout: 'TAKT_AUTH_OK\n', stderr: '' };
    }));
    rec('unknown host is reachable but identity pending',
      !!(unknown.ok && unknown.probe.reachable.status === 'reachable' && unknown.probe.identity.status === 'pending' && unknown.fingerprint && unknown.fingerprint.confirmed !== true),
      unknown.probe && unknown.probe.identity && unknown.probe.identity.status);
    rec('unknown host does not send credentials / does not claim login',
      sshCalls === 0 && unknown.probe.auth.status === 'skipped_pending_identity' && unknown.probe.secretSent !== true && unknown.probe.auth.status !== 'success');
    rec('password not present in test-connection result', !JSON.stringify(unknown).includes(secret));
    assertNoSecretLeak(secret, JSON.stringify(unknown));
    rec('password not written to isolated TAKT_HOME', true);

    await vpsWizard.confirmFingerprint(unknown.fingerprint.sha256);
    sshCalls = 0;
    const trusted = await vpsWizard.testConnection({
      host: '127.0.0.1',
      port: ssh.port,
      user: ssh.user,
      authMethod: 'password',
      password: secret,
    }, runnerWith(realScan, async () => {
      sshCalls += 1;
      return { exitCode: 0, stdout: 'TAKT_AUTH_OK\n', stderr: '' };
    }));
    rec('trusted matching host may test account auth',
      trusted.probe.identity.status === 'trusted_match' && trusted.probe.auth.status === 'success' && sshCalls === 1,
      trusted.probe && trusted.probe.auth && trusted.probe.auth.status);
    rec('trusted-match auth result still has no password', !JSON.stringify(trusted).includes(secret));
    assertNoSecretLeak(secret, JSON.stringify(trusted));
    rec('trusted-match password not leaked after auth', true);

    try { creds.clearAll(); } catch {}
    const missing = await vpsWizard.testConnection({
      host: '127.0.0.1',
      port: ssh.port,
      user: ssh.user,
      authMethod: 'password',
    }, runnerWith(realScan, async () => {
      throw new Error('ssh should not run when secret missing');
    }));
    rec('trusted host without secret asks to fill credentials, no ssh',
      missing.probe.identity.status === 'trusted_match' && missing.probe.auth.status === 'skipped_missing_secret' && /补填/.test(missing.probe.auth.label + missing.probe.auth.detail));

    ssh2 = await startLocalSsh({ dir: path.join(home, 'sshd-b') });
    const otherScan = await realScan('127.0.0.1', ssh2.port);
    sshCalls = 0;
    let conflictOk = false;
    try {
      await vpsWizard.testConnection({
        host: '127.0.0.1',
        port: ssh.port,
        user: ssh.user,
        authMethod: 'password',
        password: secret,
      }, runnerWith(async () => otherScan, async () => {
        sshCalls += 1;
        return { exitCode: 0, stdout: 'TAKT_AUTH_OK\n', stderr: '' };
      }));
    } catch (e) {
      conflictOk = e.code === 'fingerprint_conflict' && sshCalls === 0 && e.probe && e.probe.auth && e.probe.auth.status === 'blocked' && !JSON.stringify(e.probe).includes(secret);
      rec('conflict error details', conflictOk, (e.code || '') + ' ' + (e.probe && e.probe.auth && e.probe.auth.status));
    }
    if (!results.some((r) => r.name === 'conflict error details')) {
      rec('conflict blocks credentials and does not ssh', conflictOk);
    } else {
      rec('conflict blocks credentials and does not ssh', conflictOk);
    }
  } catch (e) {
    rec('suite', false, e && (e.stack || e.message || e));
  } finally {
    try { if (ssh && ssh.close) await ssh.close(); } catch {}
    try { if (ssh2 && ssh2.close) await ssh2.close(); } catch {}
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n--- summary ---');
  console.log('passed=' + (results.length - failed.length) + ' failed=' + failed.length + ' home=' + home + ' (left in place, not a real VPS)');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
