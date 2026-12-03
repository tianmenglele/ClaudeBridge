'use strict';
/**
 * Mocked VPS wizard flow — does NOT connect to a real host.
 * Marks results as mock, never as live VPS acceptance.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-wizard-'));
process.env.CLAUDEBRIDGE_HOME = tmp;
process.env.TAKT_HOME = tmp;
process.env.TAKT_REQUIRE_MCP_TOKEN = '1';

const wizard = require('../server/vps-wizard');

function fakeKeyLine(host) {
  // deterministic fake ssh-rsa public key line
  const key = Buffer.alloc(64, 7).toString('base64');
  return `${host} ssh-rsa ${key}`;
}

async function main() {
  const host = 'mock.example.invalid';
  const keyLine = fakeKeyLine(host);
  const sha = wizard.sha256FingerprintFromKeyLine(keyLine);
  assert.ok(sha && sha.startsWith('SHA256:'));

  const runner = {
    keyscan: async () => ({ exitCode: 0, stdout: keyLine + '\n', stderr: '' }),
    ssh: async (_conn, cmd) => {
      if (String(cmd).includes('__TAKT_BEGIN__')) {
        return {
          exitCode: 0,
          stdout: [
            '__TAKT_BEGIN__',
            'OS_RELEASE=NAME="Ubuntu"|VERSION_ID="22.04"|',
            'UNAME=Linux mock 5.15',
            'ARCH=x86_64',
            'ID_U=0',
            'ID_NAME=root',
            'SUDO=yes',
            'DF_ROOT=20000000',
            'HAS_NODE=v22.14.0',
            'HAS_NPM=10.0.0',
            'HAS_TMUX=tmux 3.2a',
            'HAS_PYTHON3=Python 3.10.12',
            'HAS_CLAUDE=missing',
            'HAS_CURL=yes',
            'HAS_GIT=git version 2.34',
            'NET_OK=yes',
            '__TAKT_END__',
          ].join('\n'),
          stderr: '',
        };
      }
      if (String(cmd).includes('WORKDIR_OK') || String(cmd).includes('.takt-owned')) {
        return { exitCode: 0, stdout: 'WORKDIR_OK\n', stderr: '' };
      }
      if (String(cmd).includes('claude --version')) {
        return { exitCode: 0, stdout: 'CLI_MISSING\n', stderr: '' };
      }
      if (String(cmd).includes('tmux')) {
        return { exitCode: 0, stdout: 'tmux 3.2a\nTMUX_OK\n', stderr: '' };
      }
      if (String(cmd).includes('MCP_TUNNEL')) {
        return { exitCode: 0, stdout: 'MCP_TUNNEL_DOWN\n', stderr: '' };
      }
      if (String(cmd).includes('auth status')) {
        return { exitCode: 0, stdout: 'not logged in\n', stderr: '' };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    },
    executeItem: async (item) => {
      if (item.id === 'workdir') return { status: 'done', owned: { type: 'remote_marker', path: '$HOME/work/.takt-owned' } };
      if (item.id === 'claude' || item.id === 'node') return { status: 'needs_manual' };
      return { status: item.reuse ? 'skipped_reuse' : 'done' };
    },
  };

  // Refuse StrictHostKeyChecking=no is a product rule — ensure our defaultRunner ssh args conceptually use yes (unit on code string)
  const src = fs.readFileSync(path.join(__dirname, '../server/vps-wizard.js'), 'utf8');
  const trustSrc = fs.readFileSync(path.join(__dirname, '../server/ssh-trust.js'), 'utf8');
  const nativeSrc = fs.readFileSync(path.join(__dirname, '../server/native-ssh-session.js'), 'utf8');
  // Ban unsafe option forms (comments that document the ban are allowed)
  const unsafeOpt = (t) => /['"]StrictHostKeyChecking=(?:no|accept-new)['"]/.test(t) || /['"]accept-new['"]/.test(t);
  assert.equal(unsafeOpt(src), false);
  assert.equal(unsafeOpt(trustSrc), false);
  assert.equal(unsafeOpt(nativeSrc), false);
  assert.equal(trustSrc.includes('StrictHostKeyChecking=yes'), true);
  assert.ok(nativeSrc.includes('assertTrustedOrThrow') || nativeSrc.includes('ssh-trust'));

  wizard.setRoute({ route: 'vps' });
  await wizard.startConnection({ host, user: 'root', port: 22, authMethod: 'agent' }, runner);
  let st = wizard.publicState();
  assert.equal(st.stage, 'fingerprint');
  assert.equal(st.fingerprint.sha256, sha);

  await wizard.confirmFingerprint(sha, runner);
  st = wizard.publicState();
  assert.equal(st.fingerprint.confirmed, true);

  const pre = await wizard.runPreflight(runner);
  assert.equal(pre.plan.canAutoInstall, true);
  assert.ok(pre.plan.items.some((i) => i.id === 'claude'));
  const token = pre.plan.confirmToken || wizard.planConfirmToken(pre.plan, wizard.loadState().connection, pre.plan.expiresAt);
  await wizard.confirmPlan(token);
  const exec = await wizard.executePlan(runner);
  assert.ok(exec.results.some((r) => r.id === 'claude' && r.status === 'needs_manual'));

  const ev = await wizard.collectEvidence(runner);
  assert.equal(ev.evidence.checks.tmuxAttachable.ok, true);
  assert.equal(ev.evidence.checks.cliRunnable.ok, false); // mock missing CLI — honest
  assert.equal(ev.evidence.checks.executionLocation.ok, true);

  // unsupported OS stops auto install
  process.env.CLAUDEBRIDGE_HOME = process.env.TAKT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-wizard2-'));
  delete require.cache[require.resolve('../server/vps-wizard')];
  // reload with new home by requiring fresh — simpler: call detectOsSupport
  const unsupported = wizard.detectOsSupport('NAME="SomethingOS"\nVERSION_ID="1.0"\n');
  assert.equal(unsupported.supported, false);

  console.log(JSON.stringify({
    ok: true,
    mock: true,
    realVpsAcceptance: false,
    tmp,
    evidenceKeys: Object.keys(ev.evidence.checks),
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });