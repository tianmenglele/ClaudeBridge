'use strict';
/**
 * noVNC / BBR temp / firewall preview — mock only.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-desk-'));
process.env.CLAUDEBRIDGE_HOME = tmp;
process.env.TAKT_HOME = tmp;
process.env.TAKT_REQUIRE_MCP_TOKEN = '1';

const desk = require('../server/env-desktop');
const wizard = require('../server/vps-wizard');

function fakeKeyLine(host) {
  return `${host} ssh-rsa ${Buffer.alloc(64, 3).toString('base64')}`;
}

async function main() {
  const fwBad = desk.buildFirewallPreview({ adminNet: '', sshPort: 22 });
  assert.equal(fwBad.ok, false);
  assert.equal(fwBad.autoExecute, false);

  const fwOk = desk.buildFirewallPreview({ adminNet: '203.0.113.7/32', sshPort: 22 });
  assert.equal(fwOk.ok, true);
  assert.match(fwOk.preview, /203\.0\.113\.7\/32/);
  assert.ok(/不自动|永不|绝不|never auto/i.test(fwOk.preview + '\n' + fwOk.note));

  const script = desk.buildNovncInstallScript();
  assert.match(script, /127\.0\.0\.1:6080/);
  assert.doesNotMatch(script, /0\.0\.0\.0:6080/);

  const bbr = desk.buildBbrTempScript();
  assert.match(bbr, /bbr-original/);
  assert.doesNotMatch(bbr, /sysctl\.d/);

  const host = 'mock-desk.example.invalid';
  const keyLine = fakeKeyLine(host);
  const runner = {
    keyscan: async () => ({ exitCode: 0, stdout: keyLine + '\n', stderr: '' }),
    ssh: async (_conn, cmd) => {
      if (String(cmd).includes('__TAKT_BEGIN__')) {
        return {
          exitCode: 0,
          stdout: [
            '__TAKT_BEGIN__',
            'OS_RELEASE=NAME="Ubuntu"|VERSION_ID="24.04"|',
            'UNAME=Linux mock 6.8',
            'ARCH=x86_64',
            'ID_U=0',
            'ID_NAME=root',
            'SUDO=yes',
            'DF_ROOT=30000000',
            'MEM_TOTAL_MB=4096',
            'MEM_AVAILABLE_MB=2500',
            'SWAP_TOTAL_MB=2048',
            'EARLYOOM=active',
            'BBR=cubic',
            'BBR_AVAIL=reno cubic bbr',
            'UFW=Status:_inactive',
            'OOM_RECENT=no',
            'HAS_NODE=v22.14.0',
            'HAS_NPM=10.0.0',
            'HAS_TMUX=tmux 3.4',
            'HAS_PYTHON3=Python 3.12',
            'HAS_CLAUDE=2.1.0',
            'HAS_CURL=yes',
            'HAS_GIT=git version 2.43',
            'HAS_NOVNC=no',
            'HAS_WORKSPACE=yes',
            'EGRESS_IP=203.0.113.9',
            'NET_OK=yes',
            '__TAKT_END__',
          ].join('\n'),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    },
  };

  wizard.setRoute({ route: 'vps', choices: { wantNovnc: true, wantTempBbr: true } });
  await wizard.startConnection({ host, user: 'ubuntu', port: 22, authMethod: 'agent' }, runner);
  const st = wizard.loadState();
  await wizard.confirmFingerprint(st.fingerprint.sha256);
  const pre = await wizard.runPreflight(runner);
  assert.equal(pre.preflight.liveness.egressIp, '203.0.113.9');
  assert.ok(pre.plan.optionalCandidates.some((c) => c.id === 'novnc_stack'));
  assert.ok(pre.plan.optionalCandidates.some((c) => c.id === 'bbr_temp'));

  const opted = wizard.applyPlanOptions(['novnc_stack', 'bbr_temp']);
  assert.ok(opted.plan.items.some((i) => i.id === 'novnc_stack'));
  await wizard.confirmPlan(opted.plan.confirmToken);

  const ex = await wizard.executePlan({
    ...runner,
    executeItem: async (item) => {
      if (item.optionalNoteOnly || item.id === 'bbr_info' || item.id === 'firewall_c_note' || item.id === 'egress_note' || item.id === 'mcp_tunnel_note') {
        return { status: 'noted' };
      }
      if (item.reuse) return { status: 'skipped_reuse' };
      if (item.id === 'novnc_stack') return { status: 'done', owned: { type: 'remote_novnc', path: '$HOME/.takt/novnc' } };
      if (item.id === 'bbr_temp') return { status: 'done' };
      return { status: 'done' };
    },
  });
  assert.ok(ex.results.some((r) => r.id === 'novnc_stack' && r.status === 'done'));
  assert.ok(ex.results.some((r) => r.id === 'bbr_temp' && r.status === 'done'));

  const prev = wizard.previewFirewall({ adminNet: '203.0.113.7/32', sshPort: 22 });
  assert.equal(prev.preview.ok, true);
  assert.equal(prev.preview.autoExecute, false);
  assert.ok(prev.state.sshHints && prev.state.sshHints.novncForward.includes('ubuntu@mock-desk.example.invalid'));

  const cleanupScript = desk.buildVpsSafeCacheCleanupScript();
  assert.match(cleanupScript, /TAKT_VPS_DISK_CLEANUP_JSON:/);
  for (const catId of ['claude_versions', 'chrome_cache', 'claude_overflow', 'tmp_junk', 'snap_apt', 'system_logs']) {
    assert.ok(cleanupScript.includes(`"${catId}"`), `missing cleanup category: ${catId}`);
  }
  assert.match(cleanupScript, /-links", "1"/);
  assert.match(cleanupScript, /Preferences/);
  assert.match(cleanupScript, /tool-results/);
  assert.match(cleanupScript, /3 \* 86400/);
  assert.doesNotMatch(cleanupScript, /unlink[^\n]*\.jsonl/i);
  assert.doesNotMatch(cleanupScript, /Cookies|Login Data|Local Storage|\.credentials/i);

  console.log(JSON.stringify({
    ok: true,
    realVpsAcceptance: false,
    egress: pre.preflight.liveness.egressIp,
    executed: ex.results.filter((r) => ['novnc_stack', 'bbr_temp'].includes(r.id)),
    firewallAutoExecute: prev.preview.autoExecute,
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
