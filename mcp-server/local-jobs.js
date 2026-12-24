'use strict';
/**
 * In-memory local background job manager for takt-local MCP.
 * 100% local — no shell, paths/tools go through privacy shield helpers injected by server.js.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { buildSpawnSpec } = require('./lazy-mcp-stdio-proxy');
const rtkWrap = require('./rtk-wrap');

const MAX_JOBS = 20;
const DEFAULT_MAX_DURATION_SEC = 300;
const HARD_MAX_DURATION_SEC = 900;
const DEFAULT_START_WAIT_SEC = 15;
const MAX_WAIT_SEC = 25;
const TAIL_CHARS = 6000;
const FINISHED_TTL_MS = 60 * 60 * 1000;

function nowIso() {
  return new Date().toISOString();
}

function makeJobId() {
  return `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function killProcessTree(pid, opts = {}) {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    const tkArgs = ['/PID', String(pid), '/T', '/F'];
    try {
      // At process exit the event loop is gone, so taskkill must run synchronously.
      // windowsHide must appear literally next to spawn* for tests/windows-hide-spawn.js.
      if (opts.sync) {
        spawnSync('taskkill', tkArgs, { windowsHide: true, stdio: 'ignore', shell: false, timeout: 5000 });
      } else {
        spawn('taskkill', tkArgs, { windowsHide: true, stdio: 'ignore', shell: false }).on('error', () => {});
      }
    } catch { /* ignore */ }
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ }
  if (opts.sync) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    return;
  }
  setTimeout(() => {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }, 2500).unref();
}

function createLocalJobManager(deps) {
  const {
    privacy,
    spawnCmd,
    resolveAuthorizedLocalPath,
    resolveAuthorizedCwd,
    resolveGodotBin,
    resolveBlenderBin,
    resolveDevBin,
    mapCliPathArg,
    assertSafeGitArgs,
    assertSafeFfmpegArgs,
    assertSafeDotnetArgs,
    getAuthorizedLocalRoots,
    loadScaledImageContent,
  } = deps;

  /** @type {Map<string, object>} */
  const jobs = new Map();
  const order = [];

  function cleanupCaptureDirs(j, { sync = false } = {}) {
    if (!j || !j.capture) return;
    const cap = j.capture;
    const targetDir = (!cap.explicitOutput && cap.outDir)
      ? cap.outDir
      : ((cap.explicitOutput && cap.captureDir) ? cap.captureDir : '');
    if (!targetDir) return;
    if (sync) {
      try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      fs.promises.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function dropJob(idx) {
    const id = order[idx];
    const j = jobs.get(id);
    order.splice(idx, 1);
    jobs.delete(id);
    cleanupCaptureDirs(j);
  }

  /** Running jobs are never evicted; finished ones expire by TTL, then oldest-first over the cap. */
  function trimStore() {
    const now = Date.now();
    for (let i = 0; i < order.length; ) {
      const j = jobs.get(order[i]);
      if (!j) { order.splice(i, 1); continue; }
      if (j.state !== 'running' && j.endedAtMs && now - j.endedAtMs > FINISHED_TTL_MS) dropJob(i);
      else i += 1;
    }
    for (let i = 0; i < order.length && order.length > MAX_JOBS; ) {
      const j = jobs.get(order[i]);
      if (j && j.state !== 'running') dropJob(i);
      else i += 1;
    }
  }

  function countRunning() {
    let n = 0;
    for (const id of order) {
      const j = jobs.get(id);
      if (j && j.state === 'running') n += 1;
    }
    return n;
  }

  function findRunningByTag(tag) {
    if (!tag) return null;
    const t = String(tag);
    for (let i = order.length - 1; i >= 0; i--) {
      const j = jobs.get(order[i]);
      if (j && j.state === 'running' && j.exclusiveTag === t) return j;
    }
    return null;
  }

  function appendTail(job, stream, chunk) {
    const s = String(chunk || '');
    job[stream] = (job[stream] || '') + s;
    if (job[stream].length > TAIL_CHARS * 3) {
      job[stream] = job[stream].slice(-TAIL_CHARS * 2);
    }
  }

  function finalizeJob(job, exitCode, timedOut) {
    if (job.state !== 'running') return;
    job.state = timedOut ? 'timed_out' : (exitCode === 0 ? 'succeeded' : 'failed');
    if (job.stopped) job.state = 'stopped';
    job.exitCode = exitCode == null ? -1 : exitCode;
    job.timedOut = Boolean(timedOut);
    job.endedAtMs = Date.now();
    job.endedAt = new Date(job.endedAtMs).toISOString();
    job.child = null;
    if (job.durationTimer) {
      clearTimeout(job.durationTimer);
      job.durationTimer = null;
    }
    if (job.stopTimer) {
      clearTimeout(job.stopTimer);
      job.stopTimer = null;
    }
    trimStore();
  }

  function spawnTracked(job, cmd, cliArgs, options) {
    const env = privacy.buildSanitizedToolEnv({
      PATH: process.platform === 'win32'
        ? (process.env.PATH || '')
        : `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`,
      ...(options.extraEnv || {}),
    });
    const spec = buildSpawnSpec(cmd, cliArgs);
    let fellBack = false;
    const handleSpawnError = (err) => {
      if (
        options.fallbackCmd &&
        !fellBack &&
        !job.stopped &&
        !job._hitDurationLimit &&
        !job.stdout &&
        !job.stderr
      ) {
        fellBack = true;
        job.usedRtk = false;
        if (job.durationTimer) {
          clearTimeout(job.durationTimer);
          job.durationTimer = null;
        }
        spawnTracked(job, options.fallbackCmd, options.fallbackArgs || [], {
          ...options,
          fallbackCmd: null,
          fallbackArgs: null,
        });
        return;
      }
      appendTail(job, 'stderr', err && err.message ? err.message : String(err));
      finalizeJob(job, -1, false);
    };
    let child;
    try {
      child = options.showWindow
        ? spawn(spec.command, spec.args, { /* intentional-gui */
          cwd: options.cwd,
          windowsHide: false,
          shell: false,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(spec.spawnOptions || {}),
        })
        : spawn(spec.command, spec.args, {
          cwd: options.cwd,
          windowsHide: true,
          shell: false,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(spec.spawnOptions || {}),
        });
    } catch (err) {
      handleSpawnError(err);
      return;
    }
    job.child = child;
    job.pid = child.pid;
    if (child.stdout) {
      const stdoutDecoder = new StringDecoder('utf8');
      child.stdout.on('data', (d) => appendTail(job, 'stdout', Buffer.isBuffer(d) ? stdoutDecoder.write(d) : String(d)));
      child.stdout.on('end', () => {
        const tail = stdoutDecoder.end();
        if (tail) appendTail(job, 'stdout', tail);
      });
    }
    if (child.stderr) {
      const stderrDecoder = new StringDecoder('utf8');
      child.stderr.on('data', (d) => appendTail(job, 'stderr', Buffer.isBuffer(d) ? stderrDecoder.write(d) : String(d)));
      child.stderr.on('end', () => {
        const tail = stderrDecoder.end();
        if (tail) appendTail(job, 'stderr', tail);
      });
    }
    child.on('error', handleSpawnError);
    child.on('close', (code, signal) => {
      if (fellBack) return;
      finalizeJob(job, code == null ? (signal ? -1 : 0) : code, Boolean(job._hitDurationLimit));
    });
    job.durationTimer = setTimeout(() => {
      job._hitDurationLimit = true;
      job.timedOut = true;
      if (job.pid) killProcessTree(job.pid);
    }, job.maxDurationMs);
  }

  function buildGodotCapture(args) {
    const godotBin = resolveGodotBin();
    const projDir = resolveAuthorizedLocalPath(args.project_dir || '', { mustExist: true });
    const frames = Math.min(12, Math.max(1, Math.floor(Number(args.frames) || 4)));
    const skipFrames = args.skip_frames == null ? 2 : Number(args.skip_frames);
    if (!Number.isInteger(skipFrames) || skipFrames < 0 || skipFrames > 3600) {
      throw new Error('skip_frames must be an integer from 0 to 3600 (最长约 15 分钟后台长测)');
    }
    if (args.extra_args != null && (!Array.isArray(args.extra_args) || !args.extra_args.every((a) => typeof a === 'string'))) {
      throw new Error('extra_args must be an array of strings');
    }
    if (args.scene != null && (typeof args.scene !== 'string' || args.scene.startsWith('-'))) {
      throw new Error('scene must be a scene path');
    }
    const extraArgs = privacy.mapVirtualArgs(args.extra_args || [], mapCliPathArg);
    const sepIdx = extraArgs.indexOf('--');
    const engineExtra = sepIdx >= 0 ? extraArgs.slice(0, sepIdx) : extraArgs;
    const userExtra = sepIdx >= 0 ? extraArgs.slice(sepIdx) : [];
    if (engineExtra.some((a) => /^(?:--(?:path|write-movie|fixed-fps|quit-after|quit|headless|editor|project-manager|render-loop|disable-render-loop)|-e|-p)(?:=|$)/i.test(a))) {
      throw new Error('extra_args cannot override capture controls');
    }
    const fps = Math.min(30, Math.max(1, Number(args.fps) || 6));
    const maxDim = Math.min(4096, Math.max(64, Number(args.max_dim) || 1280));
    const explicitOutput = typeof args.output_dir === 'string' && args.output_dir.trim() !== '';
    const outDir = explicitOutput
      ? resolveAuthorizedLocalPath(args.output_dir, { mustExist: false })
      : fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'takt-gcap-'));
    if (explicitOutput) fs.mkdirSync(outDir, { recursive: true });
    const captureDir = explicitOutput
      ? fs.mkdtempSync(path.join(outDir, 'takt-frames-'))
      : outDir;
    const moviePath = path.join(captureDir, 'frame.png');
    const quitAfter = skipFrames + frames + 2;
    const cliArgs = [
      ...engineExtra,
      '--path', projDir, '--write-movie', moviePath,
      '--fixed-fps', String(fps), '--quit-after', String(quitAfter),
    ];
    if (args.scene) cliArgs.push(...privacy.mapVirtualArgs([args.scene], mapCliPathArg));
    if (userExtra.length) cliArgs.push(...userExtra);
    return {
      cmd: godotBin,
      cliArgs,
      cwd: projDir,
      showWindow: args.show_window !== false,
      capture: {
        outDir,
        captureDir,
        frames,
        skipFrames,
        maxDim,
        fps,
        allowExitCrash: Boolean(args.allow_exit_crash),
        explicitOutput,
      },
    };
  }

  function buildLaunch(args) {
    const kind = String(args.kind || '').toLowerCase();
    if (kind === 'godot_cli') {
      const rawArgs = Array.isArray(args.args) ? args.args.map((x) => String(x)) : [];
      if (!rawArgs.length) throw new Error('godot_cli 需要非空 args');
      return {
        kind,
        cmd: resolveGodotBin(),
        cliArgs: privacy.mapVirtualArgs(rawArgs, mapCliPathArg),
        cwd: resolveAuthorizedCwd(args.cwd || ''),
        showWindow: Boolean(args.show_window),
      };
    }
    if (kind === 'godot_capture') {
      const built = buildGodotCapture(args);
      return { kind, ...built };
    }
    if (kind === 'blender_python') {
      const rawArgs = Array.isArray(args.args) ? args.args.map((x) => String(x)) : [];
      if (!rawArgs.length) throw new Error('blender_python 需要非空 args（如 -b file.blend -P script.py）');
      return {
        kind,
        cmd: resolveBlenderBin(),
        cliArgs: privacy.mapVirtualArgs(rawArgs, mapCliPathArg),
        cwd: resolveAuthorizedCwd(args.cwd || ''),
        showWindow: Boolean(args.show_window),
      };
    }
    if (kind === 'dev') {
      const tool = String(args.dev_tool || '').toLowerCase();
      const bin = resolveDevBin(tool);
      let cliArgs = privacy.mapVirtualArgs(
        Array.isArray(args.args) ? args.args.map((x) => String(x)) : [],
        mapCliPathArg
      );
      if (tool === 'git') cliArgs = assertSafeGitArgs(cliArgs);
      if (tool === 'ffmpeg') cliArgs = assertSafeFfmpegArgs(cliArgs);
      if (tool === 'dotnet') cliArgs = assertSafeDotnetArgs(cliArgs);
      const inv = rtkWrap.buildRtkInvocation(tool, bin, cliArgs);
      return {
        kind,
        devTool: tool,
        cmd: inv.bin,
        cliArgs: inv.args,
        rawCmd: inv.wrapped ? bin : null,
        rawArgs: inv.wrapped ? cliArgs : null,
        usedRtk: inv.wrapped,
        cwd: resolveAuthorizedCwd(args.cwd || ''),
        showWindow: false,
        extraEnv: { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
      };
    }
    throw new Error(`不支持的 kind：${args.kind}（仅 godot_cli|godot_capture|blender_python|dev）`);
  }

  async function start(args) {
    const exclusiveTag = args && args.exclusive_tag != null && String(args.exclusive_tag).trim()
      ? String(args.exclusive_tag).trim()
      : '';
    if (exclusiveTag) {
      const existing = findRunningByTag(exclusiveTag);
      if (existing) {
        const elapsedSec = Math.max(0, Math.round((Date.now() - existing.startedAtMs) / 1000));
        return {
          ok: true,
          reused: true,
          fastReturned: false,
          job_id: existing.id,
          state: existing.state,
          kind: existing.kind,
          exclusive_tag: exclusiveTag,
          startedAt: existing.startedAt,
          elapsedSec,
          hint: '同 exclusive_tag 已有运行中任务，未重复启动',
        };
      }
    }

    trimStore();
    if (countRunning() >= MAX_JOBS) {
      throw new Error(`后台运行中任务已达上限 ${MAX_JOBS}，请先 local_job_stop 或等待结束`);
    }
    const launch = buildLaunch(args || {});
    const maxDurationSec = Math.min(
      HARD_MAX_DURATION_SEC,
      Math.max(5, Number(args && args.max_duration_sec) || DEFAULT_MAX_DURATION_SEC)
    );
    const id = makeJobId();
    const job = {
      id,
      kind: launch.kind,
      devTool: launch.devTool || null,
      state: 'running',
      startedAt: nowIso(),
      startedAtMs: Date.now(),
      endedAt: null,
      exitCode: null,
      timedOut: false,
      stopped: false,
      stdout: '',
      stderr: '',
      exclusiveTag: exclusiveTag || null,
      maxDurationMs: maxDurationSec * 1000,
      usedRtk: Boolean(launch.usedRtk),
      capture: launch.capture || null,
      child: null,
      pid: null,
      durationTimer: null,
      stopTimer: null,
      _hitDurationLimit: false,
    };
    jobs.set(id, job);
    order.push(id);
    trimStore();
    spawnTracked(job, launch.cmd, launch.cliArgs, {
      cwd: launch.cwd,
      showWindow: launch.showWindow,
      extraEnv: launch.extraEnv,
      fallbackCmd: launch.rawCmd || null,
      fallbackArgs: launch.rawArgs || null,
    });

    const hasExplicitWait = args && args.wait_sec !== undefined && args.wait_sec !== null && args.wait_sec !== '';
    const rawWait = hasExplicitWait ? Number(args.wait_sec) : DEFAULT_START_WAIT_SEC;
    const waitSec = Number.isFinite(rawWait)
      ? Math.min(MAX_WAIT_SEC, Math.max(0, rawWait))
      : DEFAULT_START_WAIT_SEC;
    const watchPaths = Array.isArray(args && args.watch_paths) ? args.watch_paths.map(String) : [];
    const includeImages = !(args && args.include_images === false);

    if (waitSec > 0 && job.state === 'running') {
      const deadline = Date.now() + waitSec * 1000;
      while (job.state === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    if (job.state !== 'running') {
      return buildJobResult(job, {
        watchPaths,
        includeImages,
        extra: { reused: false, fastReturned: true },
      });
    }

    return {
      ok: true,
      reused: false,
      fastReturned: false,
      job_id: id,
      state: 'running',
      kind: job.kind,
      exclusive_tag: job.exclusiveTag,
      startedAt: job.startedAt,
      max_duration_sec: maxDurationSec,
      hint: '任务仍在后台运行，请用 local_job_status(job_id, wait_sec=20) 继续等待',
    };
  }

  function summarize(job) {
    const elapsedSec = Math.max(
      0,
      Math.round(((job.endedAt ? Date.parse(job.endedAt) : Date.now()) - job.startedAtMs) / 1000)
    );
    return {
      job_id: job.id,
      state: job.state,
      kind: job.kind,
      exclusive_tag: job.exclusiveTag,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      exitCode: job.exitCode,
      timedOut: job.timedOut,
      elapsedSec,
      pid: job.pid || null,
    };
  }

  function watchOne(rawPath) {
    const virtIn = String(rawPath || '');
    const roots = getAuthorizedLocalRoots();
    try {
      if (!virtIn || /\0/.test(virtIn) || /(^|[\\/])\.\.([\\/]|$)/.test(virtIn.replace(/\\/g, '/')) || /(^|[\\/])\.ssh([\\/]|$)/i.test(virtIn.replace(/\\/g, '/'))) {
        return {
          path: privacy.sanitizeForRemoteClaude(virtIn, roots, { mode: 'strict' }) || virtIn,
          exists: false,
          blocked: true,
          reason: 'forbidden_path',
        };
      }
      const abs = resolveAuthorizedLocalPath(virtIn, { mustExist: false });
      const virt = privacy.toVirtualPath(abs, roots).replace(/\\/g, '/');
      if (!fs.existsSync(abs)) {
        return { path: virt, exists: false };
      }
      const st = fs.statSync(abs);
      return {
        path: virt,
        exists: true,
        size: st.size,
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
      };
    } catch (e) {
      return {
        path: privacy.sanitizeForRemoteClaude(virtIn, roots, { mode: 'strict' }) || virtIn,
        exists: false,
        blocked: true,
        reason: 'unauthorized_or_invalid',
      };
    }
  }

  async function collectCaptureImages(job, includeImages) {
    if (!includeImages || !job.capture || job.state === 'running') return null;
    const cap = job.capture;
    const dir = cap.captureDir;
    if (!dir || !fs.existsSync(dir)) return { frames: [], note: 'no_capture_dir' };
    const names = fs.readdirSync(dir)
      .filter((n) => /^frame\d*\.png$/i.test(n))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    if (!names.length) return { frames: [], note: 'no_frames' };
    let candidates = names.slice(Math.min(names.length, Math.max(1, cap.skipFrames || 0)));
    if (!candidates.length) {
      const avail = names.length > 1 ? names.slice(1) : names;
      candidates = avail.slice(-Math.min(cap.frames || 4, avail.length));
    }
    const pickCount = Math.min(cap.frames || 4, candidates.length);
    const picked = Array.from({ length: pickCount }, (_, i) => (
      candidates[pickCount === 1
        ? Math.floor((candidates.length - 1) / 2)
        : Math.round(i * (candidates.length - 1) / (pickCount - 1))]
    ));
    const images = [];
    for (const name of picked) {
      images.push(await loadScaledImageContent(path.join(dir, name), cap.maxDim || 1280));
    }
    return {
      frameCount: names.length,
      returned: picked.length,
      images,
    };
  }

  async function buildJobResult(job, { watchPaths = [], includeImages = true, extra = null } = {}) {
    const roots = getAuthorizedLocalRoots();
    const payload = {
      ok: true,
      ...(extra && typeof extra === 'object' ? extra : {}),
      ...summarize(job),
      stdoutTail: privacy.sanitizeForRemoteClaude(job.stdout.slice(-TAIL_CHARS), roots, { mode: 'strict' }),
      stderrTail: privacy.sanitizeForRemoteClaude(job.stderr.slice(-TAIL_CHARS), roots, { mode: 'strict' }),
      watchResults: watchPaths.map(watchOne),
    };

    if (job.kind === 'godot_capture' && job.state !== 'running' && includeImages) {
      const frames = await collectCaptureImages(job, true);
      if (frames && frames.images && frames.images.length) {
        return {
          __mcp_content: [
            {
              type: 'text',
              text: JSON.stringify({
                ...payload,
                capture: { frameCount: frames.frameCount, returned: frames.returned },
              }, null, 2),
            },
            ...frames.images,
          ],
        };
      }
      payload.capture = frames;
    }
    return payload;
  }

  async function status(args) {
    const waitSec = Math.min(MAX_WAIT_SEC, Math.max(0, Number(args && args.wait_sec) || 0));
    const includeImages = !(args && args.include_images === false);
    const watchPaths = Array.isArray(args && args.watch_paths) ? args.watch_paths.map(String) : [];

    trimStore();
    if (!args || !args.job_id) {
      const list = order.slice().reverse().map((id) => jobs.get(id)).filter(Boolean).map(summarize);
      return {
        ok: true,
        jobs: list,
        watchResults: watchPaths.map(watchOne),
      };
    }

    const job = jobs.get(String(args.job_id));
    if (!job) {
      return {
        ok: false,
        error: 'job_not_found',
        job_id: String(args.job_id),
        watchResults: watchPaths.map(watchOne),
      };
    }

    if (waitSec > 0 && job.state === 'running') {
      const deadline = Date.now() + waitSec * 1000;
      while (job.state === 'running' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    return buildJobResult(job, { watchPaths, includeImages });
  }

  function stop(args) {
    const id = String((args && args.job_id) || '');
    const job = jobs.get(id);
    if (!job) return { ok: false, error: 'job_not_found', job_id: id };
    if (job.state !== 'running') {
      return { ok: true, job_id: id, state: job.state, alreadyDone: true };
    }
    job.stopped = true;
    if (job.pid) killProcessTree(job.pid);
    // close handler will finalize; nudge if needed
    if (job.stopTimer) clearTimeout(job.stopTimer);
    job.stopTimer = setTimeout(() => {
      job.stopTimer = null;
      if (job.state === 'running') finalizeJob(job, -1, false);
    }, 3000);
    if (job.stopTimer && typeof job.stopTimer.unref === 'function') job.stopTimer.unref();
    return { ok: true, job_id: id, state: 'stopping' };
  }

  function cleanupAll() {
    for (const id of order) {
      const j = jobs.get(id);
      if (j && j.state === 'running' && j.pid) {
        j.stopped = true;
        killProcessTree(j.pid, { sync: true });
      }
      if (j && j.durationTimer) {
        clearTimeout(j.durationTimer);
        j.durationTimer = null;
      }
      if (j && j.stopTimer) {
        clearTimeout(j.stopTimer);
        j.stopTimer = null;
      }
      cleanupCaptureDirs(j, { sync: true });
    }
  }

  return {
    start,
    status,
    stop,
    cleanupAll,
    watchOne,
    DEFAULT_START_WAIT_SEC,
    MAX_WAIT_SEC,
    HARD_MAX_DURATION_SEC,
    MAX_JOBS,
  };
}

module.exports = {
  createLocalJobManager,
  killProcessTree,
  MAX_JOBS,
  DEFAULT_START_WAIT_SEC,
  MAX_WAIT_SEC,
  HARD_MAX_DURATION_SEC,
};
