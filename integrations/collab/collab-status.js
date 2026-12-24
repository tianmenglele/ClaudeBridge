'use strict';
/**
 * Read-only summary of AI协同中心 dispatch jobs / worker watches, keyed by the
 * caller (master) session id, so the CloudCLI sidebar can show "waiting for receipt".
 */
const fs = require('fs');
const path = require('path');

const HUB_DIR = path.join(process.env.LOCALAPPDATA || '', 'AICollabHub');
const CACHE_MS = 3000;
const JOB_MAX_AGE_MS = 12 * 3600 * 1000;
const FAILED_SHOW_MS = 30 * 60 * 1000;
const WOKEN_SHOW_MS = 10 * 60 * 1000;
const WORKING = new Set(['queued', 'running', 'dispatching', 'desktop_working', 'working']);
const STALE_MS = 90 * 60 * 1000;
const STALE_HIDE_MS = 6 * 3600 * 1000;
const PHASE_RANK = { working: 5, delivered: 4, failed: 3, stale: 2, woken: 1 };

let cache = { at: 0, data: null };
let inflight = null;

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readJsonAsync(file) {
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    return JSON.parse(String(raw).replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function ms(v) {
  const t = Date.parse(String(v || ''));
  return Number.isFinite(t) ? t : 0;
}

function ticksToMs(ticks) {
  const n = Number(ticks);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n / 10000 - 62135596800000);
}

function shortText(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function projectJobDirsFrom(cfg) {
  const out = new Set();
  for (const p of (cfg && Array.isArray(cfg.projects) ? cfg.projects : [])) {
    const root = String((p && p.primary_root) || '').trim();
    if (!root) continue;
    const rel = String((p && p.collab_rel_dir) || 'work/collab').trim() || 'work/collab';
    out.add(path.join(root, rel, 'jobs'));
  }
  return [...out];
}

function projectJobDirs() {
  return projectJobDirsFrom(readJson(path.join(HUB_DIR, 'user_hub_config.json')));
}

function listRecentJobs(now) {
  const jobs = [];
  for (const dir of projectJobDirs()) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^dj_.*\.json$/i.test(name)) continue;
      const file = path.join(dir, name);
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      if (now - st.mtimeMs > JOB_MAX_AGE_MS) continue;
      const j = readJson(file);
      if (j && j.JobId) jobs.push(j);
    }
  }
  return jobs;
}

async function listRecentJobsAsync(now) {
  const cfg = await readJsonAsync(path.join(HUB_DIR, 'user_hub_config.json'));
  const jobs = [];
  for (const dir of projectJobDirsFrom(cfg)) {
    let names;
    try { names = await fs.promises.readdir(dir); } catch { continue; }
    for (const name of names) {
      if (!/^dj_.*\.json$/i.test(name)) continue;
      const file = path.join(dir, name);
      let st;
      try { st = await fs.promises.stat(file); } catch { continue; }
      if (now - st.mtimeMs > JOB_MAX_AGE_MS) continue;
      const j = await readJsonAsync(file);
      if (j && j.JobId) jobs.push(j);
    }
  }
  return jobs;
}

function receiptName(p) {
  const name = String(p || '').replace(/\\/g, '/').split('/').pop() || '';
  return /^reply/i.test(name) ? name : '';
}

function assemble(now, watchesRaw, jobs) {
  const watches = Array.isArray(watchesRaw) ? watchesRaw : [];
  const watchByJob = new Map();
  for (const w of watches) {
    if (w && w.job_id) watchByJob.set(String(w.job_id), w);
  }

  const items = [];
  const seenJobs = new Set();
  for (const j of jobs) {
    const sessionId = String(j.CallerSessionId || '').trim();
    if (!sessionId) continue;
    const status = String(j.Status || '').toLowerCase();
    const w = watchByJob.get(String(j.JobId));
    const wState = String((w && w.state) || '');
    let phase = '';
    let since = ms(j.CreatedAtUtc);
    const touched = Math.max(ms(j.UpdatedAtUtc), ms(j.CreatedAtUtc));
    if (status === 'desktop_working' && w) {
      if (wState === 'watching') {
        phase = 'working';
      } else if (wState === 'worker_completed_waiting_master' || wState === 'alerted') {
        phase = 'delivered';
        since = ticksToMs(w.worker_completed_utc_ticks) || since;
      } else if (wState === 'auto_woken') {
        since = ticksToMs(w.worker_completed_utc_ticks) || touched;
        if (now - since < WOKEN_SHOW_MS) phase = 'woken';
      } else if (wState === 'expired') {
        phase = 'stale';
      }
    } else if (WORKING.has(status) || j.Queued === true) {
      const age = touched ? now - touched : 0;
      if (age <= STALE_MS) phase = 'working';
      else if (age <= STALE_HIDE_MS) phase = 'stale';
    } else if (status === 'failed') {
      since = ms(j.FinishedAtUtc) || ms(j.UpdatedAtUtc);
      if (now - since < FAILED_SHOW_MS) phase = 'failed';
    } else if (wState === 'worker_completed_waiting_master' || wState === 'alerted') {
      phase = 'delivered';
      since = ticksToMs(w.worker_completed_utc_ticks) || ms(j.FinishedAtUtc);
    } else if (wState === 'watching') {
      phase = 'working';
    } else if (wState === 'auto_woken' || status === 'completed') {
      since = ms(j.FinishedAtUtc) || ms(j.UpdatedAtUtc);
      if (now - since < WOKEN_SHOW_MS) phase = 'woken';
    }
    seenJobs.add(String(j.JobId));
    if (!phase) continue;
    items.push({
      sessionId,
      phase,
      jobId: String(j.JobId),
      agent: String(j.AgentName || j.TargetAgent || (w && w.worker_agent_name) || ''),
      task: shortText(j.TaskSummary || j.TaskInstruction, 60),
      receipt: receiptName((w && w.expected_deliverable_rel_path) || ''),
      since: since ? new Date(since).toISOString() : '',
      error: phase === 'failed' ? shortText(j.Error || j.ErrorCode, 80) : '',
    });
  }

  for (const w of watches) {
    if (!w || seenJobs.has(String(w.job_id || ''))) continue;
    const sessionId = String(w.caller_conversation_id || '').trim();
    if (!sessionId) continue;
    const state = String(w.state || '');
    let phase = '';
    if (state === 'watching') phase = 'working';
    else if (state === 'worker_completed_waiting_master' || state === 'alerted') phase = 'delivered';
    if (!phase) continue;
    const since = phase === 'delivered'
      ? ticksToMs(w.worker_completed_utc_ticks)
      : ticksToMs(w.dispatched_utc_ticks);
    if (since && now - since > JOB_MAX_AGE_MS) continue;
    items.push({
      sessionId,
      phase,
      jobId: String(w.job_id || w.watch_id || ''),
      agent: String(w.worker_agent_name || w.worker_agent_id || ''),
      task: shortText(w.task_summary, 60),
      receipt: receiptName(w.expected_deliverable_rel_path),
      since: since ? new Date(since).toISOString() : '',
      error: '',
    });
  }

  const sessions = {};
  for (const it of items) {
    const cur = sessions[it.sessionId];
    if (!cur) {
      sessions[it.sessionId] = { ...it, count: 1 };
      continue;
    }
    cur.count += 1;
    const better = PHASE_RANK[it.phase] > PHASE_RANK[cur.phase]
      || (PHASE_RANK[it.phase] === PHASE_RANK[cur.phase] && it.since > cur.since);
    if (better) sessions[it.sessionId] = { ...it, count: cur.count };
  }
  return { ok: true, at: new Date(now).toISOString(), sessions };
}

function build(now) {
  const watchesRaw = readJson(path.join(HUB_DIR, 'pending_worker_watches.json'));
  return assemble(now, watchesRaw, listRecentJobs(now));
}

async function buildAsync(now) {
  const watchesRaw = await readJsonAsync(path.join(HUB_DIR, 'pending_worker_watches.json'));
  const jobs = await listRecentJobsAsync(now);
  return assemble(now, watchesRaw, jobs);
}

function getCollabStatus() {
  const now = Date.now();
  if (cache.data && now - cache.at < CACHE_MS) return cache.data;
  let data;
  try {
    data = build(now);
  } catch (e) {
    data = { ok: false, error: String((e && e.message) || e), sessions: {} };
  }
  cache = { at: now, data };
  return data;
}

function refreshAsync() {
  const now = Date.now();
  return buildAsync(now).then((data) => {
    cache = { at: Date.now(), data };
    return data;
  }).catch((e) => {
    const data = { ok: false, error: String((e && e.message) || e), sessions: {} };
    cache = { at: Date.now(), data };
    return data;
  });
}

function getCollabStatusAsync() {
  const now = Date.now();
  if (cache.data && now - cache.at < CACHE_MS) return Promise.resolve(cache.data);
  if (cache.data) {
    if (!inflight) inflight = refreshAsync().finally(() => { inflight = null; });
    return Promise.resolve(cache.data);
  }
  if (!inflight) inflight = refreshAsync().finally(() => { inflight = null; });
  return inflight;
}

module.exports = {
  getCollabStatus,
  getCollabStatusAsync,
  _build: build,
  _buildAsync: buildAsync,
};
