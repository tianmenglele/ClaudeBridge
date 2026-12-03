'use strict';
/**
 * Isolated real-SSH tests (local ssh2 server). Never mocks a passing client.
 * Does not touch the user's ~/.takt-ai, SSH config, or real VPS.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const home = path.join(os.tmpdir(), 'takt-sshauth-' + crypto.randomBytes(4).toString('hex'));
fs.mkdirSync(path.join(home, 'wizard'), { recursive: true });
fs.mkdirSync(path.join(home, 'run'), { recursive: true });
fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
process.env.CLAUDEBRIDGE_HOME = home;
process.env.TAKT_HOME = home;
process.env.TAKT_SSH_CONFIG = path.join(home, 'ssh_config');
delete process.env.TAKT_PORT;
delete process.env.TAKT_MCP_PORT;

const { startLocalSsh, PASSWORD } = require('./helpers/local-ssh-server');
const trust = require('../server/ssh-trust');
const creds = require('../server/ssh-credentials');
const sshExec = require('../server/ssh-exec');
const sshConfig = require('../server/ssh-config-parse');
const vpsWizard = require('../server/vps-wizard');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 240) : ''));
}

function assertNoSecretLeak(secret, label) {
  const files = [
    path.join(home, 'wizard', 'state.json'),
    path.join(home, 'wizard', 'known_hosts'),
    path.join(home, 'nodes.json'),
    path.join(home, 'logs', 'workbench.log'),
    path.join(home, 'logs', 'workbench-web.log'),
    path.join(home, 'run', 'last-fail.txt'),
    path.join(home, 'run', 'claudebridge-askpass.cmd'),
    path.join(home, 'run', 'takt-askpass.cmd'),
  ];
  const hits = [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    const t = fs.readFileSync(f, 'utf8');
    if (t.includes(secret)) hits.push(path.basename(f));
  }
  // also wizard log if any
  const wizDir = path.join(home, 'wizard');
  if (fs.existsSync(wizDir)) {
    for (const n of fs.readdirSync(wizDir)) {
      const f = path.join(wizDir, n);
      if (fs.statSync(f).isFile()) {
        const t = fs.readFileSync(f, 'utf8');
        if (t.includes(secret)) hits.push('wizard/' + n);
      }
    }
  }
  if (hits.length) throw new Error(label + ' leaked into ' + hits.join(','));
}

(async function main() {
  const ssh = await startLocalSsh({ dir: path.join(home, 'sshd') });
  const connBase = { host: '127.0.0.1', port: ssh.port, user: ssh.user };
  try {
    // --- fingerprint first
    await vpsWizard.resetWizardSoft();
    vpsWizard.setRoute({ route: 'vps' });
    const started = await vpsWizard.startConnection({
      ...connBase,
      authMethod: 'password',
      password: ssh.password,
    });
    rec('wizard start + keyscan', !!(started.fingerprint && started.fingerprint.sha256), started.fingerprint && started.fingerprint.sha256);
    const sha = started.fingerprint.sha256;
    const pub = vpsWizard.publicState();
    rec('public state has no password', !JSON.stringify(pub).includes(ssh.password) && pub.connection && pub.connection.hasSecret === true);

    await vpsWizard.confirmFingerprint(sha);
    rec('fingerprint confirmed', vpsWizard.publicState().fingerprint.confirmed === true);

    // --- password correct
    const okRun = await sshExec.execCommand({ ...connBase, authMethod: 'password' }, 'echo TAKT_AUTH_OK', { timeoutMs: 12000, forceSsh2: true });
    rec('password correct (ssh2)', okRun.exitCode === 0 && /TAKT_AUTH_OK|OK echo/.test(okRun.stdout + okRun.stderr), 'exit=' + okRun.exitCode + ' ' + (okRun.stdout || okRun.stderr).slice(0, 120));

    // wizard preflight
    const pre = await vpsWizard.runPreflight();
    rec('wizard preflight via password', !!(pre.plan || (pre.preflight && pre.preflight.facts)), pre.state && pre.state.lastError);

    assertNoSecretLeak(ssh.password, 'password');
    rec('password not persisted', true);

    // --- password wrong
    creds.remember({ ...connBase, authMethod: 'password' }, { password: 'WrongPassword-NOPE' });
    const bad = await sshExec.execCommand({ ...connBase, authMethod: 'password' }, 'echo SHOULD_NOT', { timeoutMs: 12000, forceSsh2: true });
    rec('password wrong fails', bad.exitCode !== 0, 'exit=' + bad.exitCode + ' ' + String(bad.stderr || '').slice(0, 160));

    // --- password missing
    creds.clear(connBase);
    const missing = await sshExec.execCommand({ ...connBase, authMethod: 'password' }, 'echo X', { timeoutMs: 8000, forceSsh2: true });
    rec('password missing fails fast', missing.exitCode !== 0 && /密码/.test(missing.stderr || ''), missing.stderr);

    // restore good password
    creds.remember({ ...connBase, authMethod: 'password' }, { password: ssh.password });

    // --- identity file
    creds.remember({ ...connBase, authMethod: 'identityFile', identityFile: ssh.userKey }, {});
    const keyRun = await sshExec.execCommand({ ...connBase, authMethod: 'identityFile', identityFile: ssh.userKey }, 'echo KEY_OK', { timeoutMs: 12000, forceSsh2: true });
    rec('identity file', keyRun.exitCode === 0, 'exit=' + keyRun.exitCode + ' ' + (keyRun.stdout || keyRun.stderr).slice(0, 120));

    // --- encrypted key + passphrase
    creds.remember({ ...connBase, authMethod: 'identityFile', identityFile: ssh.encKey }, { passphrase: ssh.passphrase });
    const encRun = await sshExec.execCommand({ ...connBase, authMethod: 'identityFile', identityFile: ssh.encKey }, 'echo ENC_OK', { timeoutMs: 12000, forceSsh2: true });
    rec('encrypted key + passphrase', encRun.exitCode === 0, 'exit=' + encRun.exitCode + ' ' + (encRun.stdout || encRun.stderr).slice(0, 160));
    assertNoSecretLeak(ssh.passphrase, 'passphrase');
    rec('passphrase not persisted', true);

    // --- fingerprint conflict
    const kh = path.join(home, 'wizard', 'known_hosts');
    const bogus = `127.0.0.1 ssh-ed25519 ${Buffer.alloc(32, 7).toString('base64')}`;
    // keep port form
    const token = `[127.0.0.1]:${ssh.port}`;
    fs.writeFileSync(kh, `${token} ssh-ed25519 ${Buffer.alloc(32, 7).toString('base64')}\n`);
    const conflictTry = await sshExec.execCommand({ ...connBase, authMethod: 'password' }, 'echo X', { timeoutMs: 8000, forceSsh2: true });
    rec('fingerprint conflict blocked', conflictTry.exitCode !== 0 && /指纹/.test(conflictTry.stderr || ''), conflictTry.stderr);

    // restore real key by re-confirming from a fresh scan (startConnection detects conflict)
    let conflictStart = false;
    try {
      await vpsWizard.startConnection({ ...connBase, authMethod: 'password', password: ssh.password });
    } catch (e) {
      conflictStart = /指纹/.test(e.message || '');
    }
    rec('wizard start reports conflict', conflictStart);

    // repair known_hosts via record after removing bogus? For timeout test we rewrite from new scan later.
    // Clear takt host file and re-confirm
    fs.writeFileSync(kh, '');
    const restart = await vpsWizard.startConnection({ ...connBase, authMethod: 'password', password: ssh.password });
    await vpsWizard.confirmFingerprint(restart.fingerprint.sha256);
    rec('fingerprint re-confirmed after cleanup', true);

    // --- timeout
    ssh.setHangExec(true);
    const t0 = Date.now();
    const hung = await sshExec.execCommand({ ...connBase, authMethod: 'password' }, 'echo HANG', { timeoutMs: 3000, forceSsh2: true });
    const elapsed = Date.now() - t0;
    rec('exec timeout', hung.exitCode !== 0 && elapsed < 8000, 'exit=' + hung.exitCode + ' ms=' + elapsed);
    ssh.setHangExec(false);

    // --- ssh config parse
    const cfgText = [
      'Host goodbox',
      '  HostName 127.0.0.1',
      '  User testuser',
      `  Port ${ssh.port}`,
      'Host jumpy',
      '  HostName 10.0.0.1',
      '  User root',
      '  ProxyJump bastion',
    ].join('\n');
    fs.writeFileSync(process.env.TAKT_SSH_CONFIG, cfgText);
    const listed = sshConfig.listHosts();
    const good = listed.hosts.find((h) => h.alias === 'goodbox');
    const jump = listed.hosts.find((h) => h.alias === 'jumpy');
    rec('config alias usable metadata', !!(good && good.usable && good.port === ssh.port), JSON.stringify(good));
    rec('config ProxyJump rejected', !!(jump && !jump.usable && (jump.unsupported || []).some((x) => /proxyjump/i.test(x))), JSON.stringify(jump));
    let threw = false;
    try { sshConfig.resolveAlias('jumpy'); } catch (e) { threw = /未支持|跳板/.test(e.message); }
    rec('resolveAlias blocks jump host', threw);

    // usable alias start
    const viaAlias = await vpsWizard.startConnection({
      authMethod: 'sshConfig',
      configAlias: 'goodbox',
      password: ssh.password,
    });
    rec('wizard start from config alias', !!(viaAlias.fingerprint && viaAlias.fingerprint.sha256));

    // cancel clears secret
    creds.remember({ ...connBase, authMethod: 'password' }, { password: ssh.password });
    await vpsWizard.cancelWizard();
    rec('cancel clears session secret', !creds.get(connBase) || !creds.get(connBase).password);

    // retry after cancel
    creds.remember({ ...connBase, authMethod: 'password' }, { password: ssh.password });
    const retry = await sshExec.execCommand({ ...connBase, authMethod: 'password' }, 'echo RETRY_OK', { timeoutMs: 12000, forceSsh2: true });
    rec('retry after re-entering password', retry.exitCode === 0, 'exit=' + retry.exitCode);

    // native askpass path (best-effort, reported honestly)
    try {
      const nat = await sshExec.execNative({ ...connBase, authMethod: 'password' }, 'echo NATIVE_OK', { timeoutMs: 15000 });
      rec('native ssh + askpass', nat.exitCode === 0, 'exit=' + nat.exitCode + ' ' + (nat.stdout || nat.stderr).slice(0, 160));
    } catch (e) {
      rec('native ssh + askpass', false, e.message);
    }
  } finally {
    try { await ssh.close(); } catch {}
    creds.clearAll();
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n--- summary ---');
  console.log('passed=' + (results.length - failed.length) + ' failed=' + failed.length + ' home=' + home);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});