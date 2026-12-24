#!/usr/bin/env node
'use strict';
/**
 * 覆盖 mcp-server/local-jobs.js 的短等快返、显式异步 wait_sec=0、超时转后台与 exclusive_tag 复用。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalJobManager, DEFAULT_START_WAIT_SEC } = require('../mcp-server/local-jobs');
const privacy = require('../mcp-server/privacy-shield');
const rtkWrap = require('../mcp-server/rtk-wrap');
const { execFileSync } = require('node:child_process');

function resolveTestNpmBin() {
  if (process.platform === 'win32') {
    const out = execFileSync('where', ['npm.cmd'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return out.trim().split(/\r?\n/)[0].trim();
  }
  return 'npm';
}

function makeMgr(rootDir, customDevResolver) {
  return createLocalJobManager({
    privacy,
    resolveAuthorizedLocalPath: (p) => path.resolve(rootDir, String(p || '')),
    resolveAuthorizedCwd: () => rootDir,
    resolveGodotBin: () => process.execPath,
    resolveBlenderBin: () => process.execPath,
    resolveDevBin: customDevResolver || ((tool) => {
      assert.equal(tool, 'node');
      return process.execPath;
    }),
    mapCliPathArg: (a) => a,
    assertSafeGitArgs: (a) => a,
    assertSafeFfmpegArgs: (a) => a,
    assertSafeDotnetArgs: (a) => a,
    getAuthorizedLocalRoots: () => [{ alias: 'ws', local: rootDir, remote: '/workspace', isPrimary: true }],
    loadScaledImageContent: async () => ({ type: 'image', data: '', mimeType: 'image/png' }),
  });
}

async function main() {
  assert.equal(DEFAULT_START_WAIT_SEC, 15);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-local-jobs-test-'));
  const mgr = makeMgr(tmpDir);
  try {
    // 1. 短命令默认 wait_sec=15：单次调用直接快返完整输出与退出码
    const fast = await mgr.start({
      kind: 'dev',
      dev_tool: 'node',
      args: ['-e', 'console.log("FAST_JOB_OK")'],
      cwd: tmpDir,
      watch_paths: ['missing.txt'],
    });
    assert.equal(fast.ok, true);
    assert.equal(fast.fastReturned, true);
    assert.equal(fast.reused, false);
    assert.equal(fast.state, 'succeeded');
    assert.equal(fast.exitCode, 0);
    assert.match(fast.stdoutTail, /FAST_JOB_OK/);
    assert.equal(Array.isArray(fast.watchResults), true);
    assert.equal(fast.watchResults[0].exists, false);

    // 2. wait_sec=0：立即返回 running，再用 status 等待完成
    const immediate = await mgr.start({
      kind: 'dev',
      dev_tool: 'node',
      args: ['-e', 'setTimeout(() => console.log("ASYNC_OK"), 180)'],
      cwd: tmpDir,
      wait_sec: 0,
    });
    assert.equal(immediate.ok, true);
    assert.equal(immediate.fastReturned, false);
    assert.equal(immediate.state, 'running');
    assert.ok(immediate.job_id);
    const done2 = await mgr.status({ job_id: immediate.job_id, wait_sec: 5 });
    assert.equal(done2.state, 'succeeded');
    assert.match(done2.stdoutTail, /ASYNC_OK/);

    // 3. 长命令超过短 wait_sec=0.2：先返回 running，exclusive_tag 复用，之后 status 取回结果
    const slow = await mgr.start({
      kind: 'dev',
      dev_tool: 'node',
      args: ['-e', 'setTimeout(() => console.log("SLOW_OK"), 700)'],
      cwd: tmpDir,
      wait_sec: 0.2,
      exclusive_tag: 'tag-slow',
    });
    assert.equal(slow.state, 'running');
    assert.equal(slow.fastReturned, false);

    const reused = await mgr.start({
      kind: 'dev',
      dev_tool: 'node',
      args: ['-e', 'console.log("SHOULD_NOT_RUN")'],
      cwd: tmpDir,
      exclusive_tag: 'tag-slow',
    });
    assert.equal(reused.reused, true);
    assert.equal(reused.job_id, slow.job_id);

    const done3 = await mgr.status({ job_id: slow.job_id, wait_sec: 5 });
    assert.equal(done3.state, 'succeeded');
    assert.match(done3.stdoutTail, /SLOW_OK/);

    // 4. Windows npm.cmd runs cleanly without EINVAL via buildSpawnSpec
    const npmMgr = makeMgr(tmpDir, (tool) => {
      if (tool === 'npm') return resolveTestNpmBin();
      return process.execPath;
    });
    try {
      const npmVer = await npmMgr.start({
        kind: 'dev',
        dev_tool: 'npm',
        args: ['--version'],
        cwd: tmpDir,
      });
      assert.equal(npmVer.state, 'succeeded', `npm --version should succeed: ${npmVer.stderrTail}`);
      assert.equal(npmVer.exitCode, 0);
      assert.match(npmVer.stdoutTail.trim(), /^\d+\.\d+/);
    } finally {
      try { npmMgr.cleanupAll(); } catch { /* ignore */ }
    }

    // 5. rtk spawn-error fallback runs raw command once when rtk fails immediately without output
    if (process.platform === 'win32') {
      const badRtk = path.join(tmpDir, 'broken-rtk.exe');
      fs.writeFileSync(badRtk, ''); // 0-byte exe triggers immediate spawn error (UNKNOWN)
      const rawCmd = path.join(tmpDir, 'raw-npm.cmd');
      fs.writeFileSync(rawCmd, '@echo off\r\necho RAW_FALLBACK_OK\r\n', 'utf8');
      const prevRtkPath = process.env.CLAUDEBRIDGE_RTK_PATH;
      const prevDisable = process.env.CLAUDEBRIDGE_DISABLE_RTK;
      process.env.CLAUDEBRIDGE_RTK_PATH = badRtk;
      delete process.env.CLAUDEBRIDGE_DISABLE_RTK;
      rtkWrap.clearRtkCache();
      const fbMgr = makeMgr(tmpDir, (tool) => {
        if (tool === 'npm') return rawCmd;
        return process.execPath;
      });
      try {
        const fbRes = await fbMgr.start({
          kind: 'dev',
          dev_tool: 'npm',
          args: ['test'],
          cwd: tmpDir,
        });
        assert.equal(fbRes.state, 'succeeded', `rtk fallback should succeed: ${fbRes.stderrTail}`);
        assert.equal(fbRes.exitCode, 0);
        assert.match(fbRes.stdoutTail, /RAW_FALLBACK_OK/);
      } finally {
        try { fbMgr.cleanupAll(); } catch { /* ignore */ }
        if (prevRtkPath === undefined) delete process.env.CLAUDEBRIDGE_RTK_PATH;
        else process.env.CLAUDEBRIDGE_RTK_PATH = prevRtkPath;
        if (prevDisable === undefined) delete process.env.CLAUDEBRIDGE_DISABLE_RTK;
        else process.env.CLAUDEBRIDGE_DISABLE_RTK = prevDisable;
        rtkWrap.clearRtkCache();
      }
    }

    console.log(JSON.stringify({ ok: true, suite: 'local-jobs', scenarios: process.platform === 'win32' ? 5 : 4 }));
  } finally {
    try { mgr.cleanupAll(); } catch { /* ignore */ }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
