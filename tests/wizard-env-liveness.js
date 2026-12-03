'use strict';
/**
 * Env liveness + optional plan options — mock only, no real VPS.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-env-'));
process.env.CLAUDEBRIDGE_HOME = tmp;
process.env.TAKT_HOME = tmp;
process.env.TAKT_REQUIRE_MCP_TOKEN = '1';

const env = require('../server/env-liveness');
const wizard = require('../server/vps-wizard');

function fakeKeyLine(host) {
  const key = Buffer.alloc(64, 9).toString('base64');
  return `${host} ssh-rsa ${key}`;
}

async function main() {
  // Unit: parse + optional candidates
  const live = env.parseLivenessFacts({
    MEM_TOTAL_MB: '1800',
    MEM_AVAILABLE_MB: '400',
    SWAP_TOTAL_MB: '0',
    DF_ROOT: String(20 * 1024 * 1024),
    EARLYOOM: 'inactive',
    BBR: 'cubic',
    UFW: 'Status:_inactive',
    OOM_RECENT: 'no',
    HAS_GIT: 'missing',
    SUDO: 'yes',
  });
  assert.equal(live.level, 'warn');
  assert.ok(live.recommendedSwapGb >= 2);
  const cands = env.buildOptionalCandidates(live, { SUDO: 'yes', HAS_GIT: 'missing' });
  assert.ok(cands.some((c) => c.id === 'swapfile'));
  assert.ok(cands.some((c) => c.id === 'earlyoom'));
  assert.ok(cands.some((c) => c.id === 'git'));
  assert.ok(cands.some((c) => c.id === 'firewall_c_note' && c.optionalNoteOnly));

  const host = 'mock-env.example.invalid';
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
            'MEM_TOTAL_MB=1800',
            'MEM_AVAILABLE_MB=500',
            'SWAP_TOTAL_MB=0',
            'EARLYOOM=inactive',
            'BBR=cubic',
            'UFW=Status:_inactive',
            'OOM_RECENT=no',
            'HAS_NODE=v22.14.0',
            'HAS_NPM=10.0.0',
            'HAS_TMUX=tmux 3.4',
            'HAS_PYTHON3=Python 3.12',
            'HAS_CLAUDE=missing',
            'HAS_CURL=yes',
            'HAS_GIT=missing',
            'HAS_WORKSPACE=no',
            'NET_OK=yes',
            '__TAKT_END__',
          ].join('\n'),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '' };
    },
  };

  wizard.setRoute({ route: 'vps', choices: { wantLiveness: true, wantGit: true } });
  await wizard.startConnection({ host, user: 'root', port: 22, authMethod: 'agent' }, runner);
  const st1 = wizard.loadState();
  await wizard.confirmFingerprint(st1.fingerprint.sha256);
  const pre = await wizard.runPreflight(runner);
  assert.ok(pre.preflight.liveness);
  assert.equal(pre.preflight.liveness.level, 'warn');
  assert.ok(pre.plan.optionalCandidates.some((c) => c.id === 'swapfile'));
  assert.ok(Array.isArray(pre.plan.selectedOptionalIds));

  // Deselect all optionals → token changes, firewall note still present
  const cleared = wizard.applyPlanOptions([]);
  assert.deepEqual(cleared.plan.selectedOptionalIds, []);
  assert.ok(cleared.plan.items.some((i) => i.id === 'firewall_c_note' && i.status === 'noted'));
  assert.ok(!cleared.plan.items.some((i) => i.id === 'swapfile' && i.status === 'pending'));

  // Select swap + earlyoom
  const opted = wizard.applyPlanOptions(['swapfile', 'earlyoom', 'git']);
  assert.ok(opted.plan.selectedOptionalIds.includes('swapfile'));
  assert.ok(opted.plan.items.some((i) => i.id === 'swapfile'));
  assert.ok(opted.plan.items.some((i) => i.id === 'earlyoom'));
  assert.ok(opted.plan.items.some((i) => i.id === 'git'));

  // Confirm + execute with mocked item runner
  await wizard.confirmPlan(opted.plan.confirmToken);
  const execRunner = {
    ...runner,
    executeItem: async (item) => {
      if (item.id === 'firewall_c_note' || item.id === 'bbr_info' || item.id === 'mcp_tunnel_note') {
        return { status: 'noted' };
      }
      if (item.reuse) return { status: 'skipped_reuse' };
      return { status: 'done' };
    },
  };
  const ex = await wizard.executePlan(execRunner);
  assert.ok(ex.results.some((r) => r.id === 'swapfile' && r.status === 'done'));
  assert.ok(ex.results.some((r) => r.id === 'firewall_c_note' && r.status === 'noted'));

  console.log(JSON.stringify({
    ok: true,
    realVpsAcceptance: false,
    livenessLevel: pre.preflight.liveness.level,
    selectedAfterOptIn: opted.plan.selectedOptionalIds,
    executed: ex.results.map((r) => r.id + ':' + r.status),
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
