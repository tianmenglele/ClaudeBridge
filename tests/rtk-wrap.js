#!/usr/bin/env node
'use strict';
/**
 * Unit & live smoke tests for mcp-server/rtk-wrap.js
 */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const rtkWrap = require('../mcp-server/rtk-wrap');

const {
  resolveRtkBin,
  shouldWrapWithRtk,
  buildRtkInvocation,
  clearRtkCache,
} = rtkWrap;

// Positive shouldWrapWithRtk cases
const positiveCases = [
  ['git', ['status']],
  ['git', ['-C', 'repo', 'status']],
  ['git', ['--git-dir', '.git', 'log', '-n', '5']],
  ['git', ['--work-tree', '.', 'diff']],
  ['git', ['--namespace', 'ns', 'status']],
  ['git', ['--exec-path', '/usr/lib/git-core', 'diff']],
  ['git', ['--super-prefix', 'sub/', 'log', '-n', '5']],
  ['git', ['show', 'HEAD']],
  ['git', ['branch']],
  ['GIT', ['status']],
  ['dotnet', ['build']],
  ['dotnet', ['test', '--no-build']],
  ['npm', ['test']],
  ['npm', ['--prefix', 'sub', 'test']],
  ['npm', ['--prefix', 'sub', 'run', 'type-check']],
  ['npm', ['run', 'lint']],
  ['npm', ['run', 'build:win']],
  ['npm', ['run', 'build-win']],
  ['npm', ['run', 'check']],
  ['npm', ['run', 'check_all']],
  ['npm', ['run', 'typecheck']],
  ['npm', ['run', 'type-check']],
  ['npm', ['run', 'test:win-all']],
  ['npx', ['eslint', '.']],
  ['npx', ['-y', 'eslint', '.']],
  ['npx', ['--yes', 'tsc', '--noEmit']],
  ['npx', ['--no-install', '-q', 'vitest', 'run']],
  ['npx', ['tsc', '--noEmit']],
  ['npx', ['vitest', 'run']],
  ['npx', ['jest']],
  ['npx', ['playwright', 'test']],
  ['npx', ['prettier', '--check', '.']],
];
for (const [kind, args] of positiveCases) {
  assert.equal(shouldWrapWithRtk(kind, args), true, `expected wrap=true for ${kind} ${JSON.stringify(args)}`);
}

// Negative shouldWrapWithRtk cases
const negativeCases = [
  ['git', ['status', '--porcelain']],
  ['git', ['status', '--porcelain=v2']],
  ['git', ['status', '-s']],
  ['git', ['status', '-sb']],
  ['git', ['status', '-su']],
  ['git', ['status', '-suno']],
  ['git', ['status', '--short']],
  ['git', ['-C', 'repo', 'status', '--porcelain']],
  ['git', ['diff', '--name-only']],
  ['git', ['diff', '--name-status']],
  ['git', ['diff', '--numstat']],
  ['git', ['diff', '--stat']],
  ['git', ['diff', '--shortstat']],
  ['git', ['diff', '--raw']],
  ['git', ['diff', '-z']],
  ['git', ['diff', '--no-index', 'a', 'b']],
  ['git', ['diff', '--exit-code']],
  ['git', ['log', '--format=%H']],
  ['git', ['log', '--format', '%H']],
  ['git', ['log', '--pretty=oneline']],
  ['git', ['log', '--pretty', 'short']],
  ['git', ['log', '--oneline']],
  ['git', ['commit', '-m', 'msg']],
  ['git', ['add', '.']],
  ['git', ['--', 'status']],
  ['dotnet', ['restore']],
  ['dotnet', ['clean']],
  ['npm', ['install']],
  ['npm', ['test', '--json']],
  ['npm', ['run', 'lint', '--json']],
  ['npm', ['run', 'start']],
  ['npm', ['run', 'deploy']],
  ['npm', ['run', 'tester']],
  ['npm', ['run', 'linting']],
  ['npm', ['run', 'builder']],
  ['npm', ['run', 'checker']],
  ['npm', ['--prefix', 'sub', 'run', 'tester']],
  ['npx', ['eslint', '--format', 'json']],
  ['npx', ['eslint', '-f', 'json', '.']],
  ['npx', ['eslint', '--format=json', '.']],
  ['npx', ['vitest', 'run', '--reporter=json']],
  ['npx', ['vitest', 'run', '--reporter', 'json']],
  ['npx', ['eslint', '--json']],
  ['npx', ['-y', 'eslint', '--format=json', '.']],
  ['npx', ['-y', 'cowsay', 'hi']],
  ['npx', ['cowsay', 'hi']],
  ['uv', ['run', 'pytest']],
  ['uv', ['pip', 'list']],
  ['python', ['-c', 'print(1)']],
  ['node', ['-v']],
  ['ffmpeg', ['-version']],
  ['uvx', ['ruff', 'check']],
  ['', ['status']],
];
for (const [kind, args] of negativeCases) {
  assert.equal(shouldWrapWithRtk(kind, args), false, `expected wrap=false for ${kind} ${JSON.stringify(args)}`);
}

// resolveRtkBin deterministic env tests
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtk-wrap-test-'));
try {
  const fakeName = process.platform === 'win32' ? 'rtk.exe' : 'rtk';
  const fakeBin = path.join(tmpDir, fakeName);
  fs.writeFileSync(fakeBin, '');

  const explicitBin = path.join(tmpDir, 'custom-rtk.exe');
  fs.writeFileSync(explicitBin, '');

  clearRtkCache();
  assert.equal(resolveRtkBin({ CLAUDEBRIDGE_DISABLE_RTK: '1', CLAUDEBRIDGE_RTK_PATH: explicitBin }), null);
  assert.equal(resolveRtkBin({ CLAUDEBRIDGE_RTK_PATH: explicitBin, PATH: '' }), path.resolve(explicitBin));
  assert.equal(
    resolveRtkBin({ CLAUDEBRIDGE_RTK_PATH: path.join(tmpDir, 'missing.exe'), PATH: tmpDir }),
    path.resolve(fakeBin)
  );
  assert.equal(
    resolveRtkBin({ CLAUDEBRIDGE_RTK_PATH: '', PATH: '', LOCALAPPDATA: '', USERPROFILE: '' }),
    null
  );

  // buildRtkInvocation tests
  const wrapped = buildRtkInvocation('git', 'git', ['status'], { rtkBin: explicitBin });
  assert.deepEqual(wrapped, { bin: explicitBin, args: ['git', 'status'], wrapped: true });

  const unwrappedRule = buildRtkInvocation('git', 'git', ['status', '--porcelain'], { rtkBin: explicitBin });
  assert.deepEqual(unwrappedRule, { bin: 'git', args: ['status', '--porcelain'], wrapped: false });

  const unwrappedNull = buildRtkInvocation('git', 'git', ['status'], { rtkBin: null });
  assert.deepEqual(unwrappedNull, { bin: 'git', args: ['status'], wrapped: false });

  const unwrappedDisabled = buildRtkInvocation('git', 'git', ['status'], {
    env: { CLAUDEBRIDGE_DISABLE_RTK: '1', CLAUDEBRIDGE_RTK_PATH: explicitBin },
  });
  assert.deepEqual(unwrappedDisabled, { bin: 'git', args: ['status'], wrapped: false });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

clearRtkCache();

// Live smoke test when real rtk binary is available
const liveBin = resolveRtkBin();
if (liveBin) {
  const ver = spawnSync(liveBin, ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  assert.equal(ver.status, 0, `rtk --version failed (status=${ver.status}): ${ver.stderr || ver.stdout}`);

  const repoRoot = path.join(__dirname, '..');
  const st = spawnSync(liveBin, ['git', 'status'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  assert.equal(st.status, 0, `rtk git status failed (status=${st.status}): ${st.stderr || st.stdout}`);
  console.log(`rtk-wrap ok (unit + live smoke: ${liveBin}, ${(ver.stdout || '').trim()})`);
} else {
  console.log('rtk-wrap ok (unit only; rtk binary not found on host)');
}
