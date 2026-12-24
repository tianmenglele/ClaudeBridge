'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-status-'));
process.env.LOCALAPPDATA = tmp;
const hub = path.join(tmp, 'AICollabHub');
const proj = path.join(tmp, 'proj');
const jobs = path.join(proj, 'work', 'collab', 'jobs');
fs.mkdirSync(hub, { recursive: true });
fs.mkdirSync(jobs, { recursive: true });

const now = Date.now();
const iso = (agoMin) => new Date(now - agoMin * 60000).toISOString();
const ticks = (agoMin) => String((now - agoMin * 60000 + 62135596800000) * 10000);

fs.writeFileSync(path.join(hub, 'user_hub_config.json'), '\uFEFF' + JSON.stringify({
  projects: [{ primary_root: proj, collab_rel_dir: 'work/collab' }],
}));
const job = (id, o) => fs.writeFileSync(path.join(jobs, id + '.json'), JSON.stringify({ JobId: id, AgentName: 'Cursor', ...o }));
job('dj_a', { Status: 'desktop_working', CallerSessionId: 'S1', CreatedAtUtc: iso(12), UpdatedAtUtc: iso(1), TaskSummary: '做事' });
job('dj_b', { Status: 'desktop_working', CallerSessionId: 'S2', CreatedAtUtc: iso(300), UpdatedAtUtc: iso(200) });
job('dj_c', { Status: 'completed', CallerSessionId: 'S3', CreatedAtUtc: iso(20), FinishedAtUtc: iso(2) });
job('dj_d', { Status: 'failed', CallerSessionId: 'S4', FinishedAtUtc: iso(5), Error: '投递失败' });
job('dj_e', { Status: 'completed', CallerSessionId: 'S5', FinishedAtUtc: iso(120) });
job('dj_f', { Status: 'completed', CallerSessionId: 'S1', FinishedAtUtc: iso(3) });
job('dj_z', { Status: 'desktop_working', CallerSessionId: 'S9', CreatedAtUtc: iso(500), UpdatedAtUtc: iso(480) });
job('dj_g', { Status: 'desktop_working', CallerSessionId: 'S7', CreatedAtUtc: iso(30), UpdatedAtUtc: iso(17) });
job('dj_h', { Status: 'desktop_working', CallerSessionId: 'S8', CreatedAtUtc: iso(60), UpdatedAtUtc: iso(47) });
fs.writeFileSync(path.join(hub, 'pending_worker_watches.json'), JSON.stringify([
  { job_id: 'dj_c', state: 'worker_completed_waiting_master', worker_completed_utc_ticks: ticks(2), expected_deliverable_rel_path: 'work/collab/inbox/reply_x.md' },
  { job_id: 'dj_g', state: 'worker_completed_waiting_master', worker_completed_utc_ticks: ticks(1) },
  { job_id: 'dj_h', state: 'master_resumed' },
  { watch_id: 'w1', state: 'watching', caller_conversation_id: 'S6', dispatched_utc_ticks: ticks(4), worker_agent_name: 'Grok', expected_deliverable_rel_path: 'work/collab/inbox/dispatch_spec.md' },
]));

const { getCollabStatus, getCollabStatusAsync } = require('../integrations/collab/collab-status');

async function main() {
  const s = getCollabStatus().sessions;

  assert.strictEqual(s.S1.phase, 'working', 'working beats woken for the same session');
  assert.strictEqual(s.S1.count, 2);
  assert.strictEqual(s.S2.phase, 'stale', 'no update for 200 minutes is stale');
  assert.strictEqual(s.S3.phase, 'delivered');
  assert.strictEqual(s.S3.receipt, 'reply_x.md');
  assert.strictEqual(s.S4.phase, 'failed');
  assert.strictEqual(s.S4.error, '投递失败');
  assert.ok(!s.S5, 'old completed job hidden');
  assert.strictEqual(s.S6.phase, 'working');
  assert.strictEqual(s.S6.receipt, '', 'non-reply file is not shown as receipt');
  assert.ok(!s.S9, 'zombie older than 6 hours is hidden');
  assert.strictEqual(s.S7.phase, 'delivered', 'desktop_working job follows its watch');
  assert.ok(!s.S8, 'desktop_working job whose watch was resumed is hidden');
  assert.ok(Math.abs(Date.parse(s.S6.since) - (now - 4 * 60000)) < 2000, '.NET ticks converted');

  const asyncStatus = await getCollabStatusAsync();
  assert.strictEqual(asyncStatus.ok, true);
  assert.ok(asyncStatus.at);
  assert.ok(asyncStatus.sessions && typeof asyncStatus.sessions === 'object');
  assert.strictEqual(asyncStatus.sessions.S1.phase, 'working');
  assert.strictEqual(asyncStatus.sessions.S1.count, 2);
  assert.strictEqual(asyncStatus.sessions.S3.phase, 'delivered');
  assert.strictEqual(asyncStatus.sessions.S3.receipt, 'reply_x.md');
  assert.strictEqual(asyncStatus.sessions.S4.error, '投递失败');
  assert.ok(!asyncStatus.sessions.S9);
  const cached = await getCollabStatusAsync();
  assert.strictEqual(cached.at, asyncStatus.at, 'fresh cache is returned as-is');

  await new Promise((r) => setTimeout(r, 3200));
  job('dj_new', {
    Status: 'desktop_working',
    CallerSessionId: 'SNEW',
    CreatedAtUtc: iso(1),
    UpdatedAtUtc: iso(0),
    TaskSummary: '刷新',
  });
  const stale = await getCollabStatusAsync();
  assert.strictEqual(stale.at, asyncStatus.at, 'expired cache is returned immediately');
  assert.ok(!stale.sessions.SNEW, 'stale payload does not wait for the refresh');
  let fresh = stale;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50));
    fresh = await getCollabStatusAsync();
    if (fresh.sessions.SNEW) break;
  }
  assert.ok(fresh.sessions.SNEW, 'background refresh picks up the new job');
  assert.strictEqual(fresh.sessions.SNEW.phase, 'working');
  assert.notStrictEqual(fresh.at, asyncStatus.at);
  assert.strictEqual(getCollabStatus().sessions.S1.phase, 'working', 'sync reader shares the async cache');
  assert.strictEqual(getCollabStatus().sessions.SNEW.phase, 'working');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('collab-status: ok');
}

main().catch((err) => {
  console.error(err);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(1);
});
