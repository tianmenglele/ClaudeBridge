#!/usr/bin/env node
/**
 * Offline unit + isolated HTTP tests for AIDeck collab Claude bridge.
 * No real SSH / no ClaudeBridge.exe / no ~/.takt-ai prefs mutation.
 */
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const collab = require('../integrations/collab/collab-claude-bridge');
const privacy = require('../mcp-server/privacy-shield');

const TOKEN = 'test-collab-token-' + 'a'.repeat(24);

function makeReq({ remoteAddress = '127.0.0.1', authorization = '' } = {}) {
  return {
    headers: authorization ? { authorization } : {},
    socket: { remoteAddress },
  };
}

function testVerifyCollabAuth() {
  const denyLan = collab.verifyCollabAuth(
    makeReq({ remoteAddress: '10.0.0.2', authorization: `Bearer ${TOKEN}` }),
    TOKEN
  );
  assert.equal(denyLan.ok, false);
  assert.equal(denyLan.statusCode, 403);

  const denyNoBearer = collab.verifyCollabAuth(makeReq({ remoteAddress: '127.0.0.1' }), TOKEN);
  assert.equal(denyNoBearer.ok, false);
  assert.equal(denyNoBearer.statusCode, 401);

  const denyBad = collab.verifyCollabAuth(
    makeReq({ remoteAddress: '127.0.0.1', authorization: 'Bearer wrong-token-xxxxxxxxxxxxxxxx' }),
    TOKEN
  );
  assert.equal(denyBad.ok, false);
  assert.equal(denyBad.statusCode, 401);

  const okV4 = collab.verifyCollabAuth(
    makeReq({ remoteAddress: '127.0.0.1', authorization: `Bearer ${TOKEN}` }),
    TOKEN
  );
  assert.equal(okV4.ok, true);

  const okMapped = collab.verifyCollabAuth(
    makeReq({ remoteAddress: '::ffff:127.0.0.1', authorization: `Bearer ${TOKEN}` }),
    TOKEN
  );
  assert.equal(okMapped.ok, true);

  const okV6 = collab.verifyCollabAuth(
    makeReq({ remoteAddress: '::1', authorization: `Bearer ${TOKEN}` }),
    TOKEN
  );
  assert.equal(okV6.ok, true);

  console.log('verifyCollabAuth: ok');
}

function testNormalizeClaudeModelArg() {
  assert.equal(collab.normalizeClaudeModelArg(''), '');
  assert.equal(collab.normalizeClaudeModelArg('auto'), '');
  assert.equal(collab.normalizeClaudeModelArg('default'), '');
  assert.equal(collab.normalizeClaudeModelArg('Claude Opus (opus)'), 'opus');
  assert.equal(collab.normalizeClaudeModelArg('opus'), 'opus');
  assert.equal(collab.normalizeClaudeModelArg('Claude Sonnet'), 'sonnet');
  assert.equal(collab.normalizeClaudeModelArg('haiku'), 'haiku');
  assert.equal(collab.normalizeClaudeModelArg('Claude Opus 5.5 (claude-opus-5-5)'), 'claude-opus-5-5');
  assert.equal(collab.normalizeClaudeModelArg('Claude Sonnet 5.5 (claude-sonnet-5-5)'), 'claude-sonnet-5-5');
  assert.equal(collab.normalizeClaudeModelArg('Claude Haiku 5.5 (claude-haiku-5-5)'), 'claude-haiku-5-5');
  assert.equal(collab.normalizeClaudeModelArg('Claude Fable 5.2 (claude-fable-5-2)'), 'claude-fable-5-2');
  assert.equal(collab.normalizeClaudeModelArg('Claude Fable 5.2 [1M] (claude-fable-5-2[1m])'), 'claude-fable-5-2[1m]');
  assert.equal(collab.normalizeClaudeModelArg('claude-fable-5-2[1m]'), 'claude-fable-5-2[1m]');
  assert.equal(collab.normalizeClaudeModelArg('Claude Fable'), 'claude-fable-5-2');
  assert.equal(collab.normalizeClaudeModelArg('claude-sonnet-4-20250514'), 'claude-sonnet-4-20250514');
  assert.equal(collab.normalizeClaudeModelArg('claude-opus-4-1'), 'claude-opus-4-1');
  assert.equal(collab.normalizeClaudeModelArg('!!!weird!!!'), 'sonnet');
  assert.equal(collab.normalizeClaudeModelArg('something else'), 'sonnet');
  console.log('normalizeClaudeModelArg: ok');
}

function testNormalizeClaudeEffortArg() {
  assert.equal(collab.normalizeClaudeEffortArg(''), '');
  assert.equal(collab.normalizeClaudeEffortArg(null), '');
  assert.equal(collab.normalizeClaudeEffortArg('auto'), '');
  assert.equal(collab.normalizeClaudeEffortArg('default'), '');
  assert.equal(collab.normalizeClaudeEffortArg('low', 'claude-opus-5-5'), 'low');
  assert.equal(collab.normalizeClaudeEffortArg('MEDIUM', 'claude-sonnet-5-5'), 'medium');
  assert.equal(collab.normalizeClaudeEffortArg('high', 'claude-fable-5-2'), 'high');
  assert.equal(collab.normalizeClaudeEffortArg('xhigh', 'claude-opus-5-5'), 'xhigh');
  assert.equal(collab.normalizeClaudeEffortArg('max', 'claude-opus-5-5'), 'max');
  assert.equal(collab.normalizeClaudeEffortArg('max; rm -rf /', 'claude-opus-5-5'), '');
  assert.equal(collab.normalizeClaudeEffortArg('ultra', 'claude-opus-5-5'), '');
  assert.equal(collab.normalizeClaudeEffortArg('high', 'claude-haiku-4-5-20251001'), '');
  assert.equal(collab.normalizeClaudeEffortArg('xhigh', 'claude-opus-4-6'), 'high');
  assert.equal(collab.normalizeClaudeEffortArg('xhigh', 'claude-sonnet-4-6'), 'high');
  assert.equal(collab.normalizeClaudeEffortArg('high', 'claude-opus-4-6'), 'high');
  console.log('normalizeClaudeEffortArg: ok');
}

function testResolveAndSanitize() {
  // Avoid os.tmpdir() on Windows (often under AppData) — AppData is a blocked fragment.
  const tmp = path.join(__dirname, '..', 'work', '_collab-unit-' + process.pid);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const workspace = path.join(tmp, 'MyApp');
  const child = path.join(workspace, 'src');
  fs.mkdirSync(child, { recursive: true });
  const extra = path.join(tmp, 'ExtraLib');
  fs.mkdirSync(extra, { recursive: true });

  const roots = [
    {
      rawPath: workspace,
      realPath: workspace,
      role: 'workspace',
      alias: 'workspace',
      virtual: '/workspace',
    },
    {
      rawPath: extra,
      realPath: extra,
      role: 'extra',
      alias: 'ExtraLib',
      virtual: '/extra/ExtraLib',
    },
  ];

  const hit = collab.resolveProjectVirtualPath(child, roots);
  assert.equal(hit.authorized, true);
  assert.equal(hit.virtualPath, '/workspace/src');

  const hitExtra = collab.resolveProjectVirtualPath(extra, roots);
  assert.equal(hitExtra.authorized, true);
  assert.equal(hitExtra.virtualPath, '/extra/ExtraLib');

  const sensGemini = collab.resolveProjectVirtualPath(path.join(tmp, '.gemini', 'x'), roots);
  assert.equal(sensGemini.authorized, false);
  assert.match(sensGemini.reason, /敏感/);

  const sensSsh = collab.resolveProjectVirtualPath(path.join(tmp, '.ssh', 'id_rsa'), roots);
  assert.equal(sensSsh.authorized, false);
  assert.match(sensSsh.reason, /敏感/);

  const sensAppData = collab.resolveProjectVirtualPath(path.join(tmp, 'AppData', 'Roaming', 'x'), roots);
  assert.equal(sensAppData.authorized, false);
  assert.match(sensAppData.reason, /敏感/);

  const unauth = collab.resolveProjectVirtualPath(path.join(tmp, 'OtherProject'), roots);
  assert.equal(unauth.authorized, false);
  assert.match(unauth.reason, /授权目录/);

  const empty = collab.resolveProjectVirtualPath('', roots);
  assert.equal(empty.authorized, false);

  // toVirtualPath fallback must NOT authorize
  const fallback = privacy.toVirtualPath(path.join(tmp, 'OtherProject'), roots);
  assert.equal(fallback, '/workspace');
  assert.equal(unauth.authorized, false);

  // toVirtualPath must pick the longest filesystem root (child /workspace wins over parent /extra/ParentRoot)
  const nestedRoots = [
    { rawPath: workspace, realPath: workspace, role: 'workspace', alias: 'workspace', virtual: '/workspace' },
    { rawPath: tmp, realPath: tmp, role: 'extra', alias: 'ParentRoot_VeryLongAlias', virtual: '/extra/ParentRoot_VeryLongAlias' },
  ];
  assert.equal(
    privacy.toVirtualPath(path.join(child, 'main.gd'), nestedRoots),
    '/workspace/src/main.gd'
  );
  assert.equal(
    privacy.toVirtualPath(path.join(tmp, 'FreshFolder', 'notes.md'), nestedRoots),
    '/extra/ParentRoot_VeryLongAlias/FreshFolder/notes.md'
  );

  // isBlockedSecretPath guards private certs/keys/dirs while allowing normal project files
  assert.equal(privacy.isBlockedSecretPath(path.join(tmp, 'Tool', 'work', 'aion-remote', 'client.p12')), true);
  assert.equal(privacy.isBlockedSecretPath(path.join(tmp, '.ssh', 'id_ed25519')), true);
  assert.equal(privacy.isBlockedSecretPath(path.join(tmp, 'app', 'server.key')), true);
  assert.equal(privacy.isBlockedSecretPath(path.join(tmp, 'app', 'ca.pem')), true);
  assert.equal(privacy.isBlockedSecretPath(path.join(tmp, 'app', '.credentials.json')), true);
  assert.equal(privacy.isBlockedSecretPath(path.join(tmp, 'app', 'src', 'index.js')), false);
  assert.equal(privacy.isBlockedSecretPath(path.join(tmp, 'app', 'package.json')), false);

  const user = os.userInfo().username || 'TestUser';
  const drivePrompt = `请打开 C:\\Users\\${user}\\Secret\\file.js 并修改 ${child}`;
  const prepared = collab.prepareSanitizedPrompt(drivePrompt, {
    localProjectDir: child,
    mode: 'discuss',
    roots,
  });
  assert.match(prepared.sanitizedPrompt, /工作区协同约束/);
  assert.match(prepared.sanitizedPrompt, /\/workspace/);
  const firstLine = prepared.sanitizedPrompt.split(/\r?\n/)[0];
  assert.doesNotMatch(firstLine, /【工作区协同约束/);
  assert.match(prepared.sanitizedPrompt, /【工作区协同约束】/);
  assert.match(prepared.sanitizedPrompt, /禁止使用 Bash/);
  assert.ok(prepared.sanitizedPrompt.indexOf('【工作区协同约束】') > firstLine.length);
  const titled = collab.prepareSanitizedPrompt('第二行正文', {
    localProjectDir: child,
    mode: 'discuss',
    roots,
    sessionTitle: '简洁中文标题',
  });
  assert.equal(titled.sanitizedPrompt.split(/\r?\n/)[0], '简洁中文标题');
  assert.equal(titled.sessionTitle, '简洁中文标题');
  assert.match(titled.sanitizedPrompt, /禁止修改任何文件/);
  assert.doesNotMatch(prepared.sanitizedPrompt, new RegExp(`C:\\\\Users\\\\${user}`, 'i'));
  assert.doesNotMatch(prepared.sanitizedPrompt, /C:\\Users\\/i);

  let threw = false;
  try {
    collab.prepareSanitizedPrompt('do edits', {
      localProjectDir: path.join(tmp, 'OtherProject'),
      mode: 'execute',
      roots,
    });
  } catch (e) {
    threw = true;
    assert.match(String(e && e.message), /授权|未授权|实操/);
  }
  assert.equal(threw, true, 'execute on unauthorized dir must throw');

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('resolveProjectVirtualPath + prepareSanitizedPrompt: ok');
}

function testBuildAllowedToolsForMode() {
  const d = collab.buildAllowedToolsForMode('discuss');
  assert.ok(d.allowedTools.every((t) => t.startsWith('mcp__takt-local-tools__')));
  assert.ok(d.allowedTools.includes('mcp__takt-local-tools__local_read_file'));
  assert.ok(!d.allowedTools.includes('mcp__takt-local-tools__local_edit_file'));
  assert.ok(!d.allowedTools.includes('mcp__takt-local-tools__local_write_file'));
  assert.ok(d.disallowedTools.includes('Bash'));
  assert.ok(d.disallowedTools.includes('Edit'));
  assert.ok(d.disallowedTools.includes('Write'));

  const e = collab.buildAllowedToolsForMode('execute');
  assert.ok(e.allowedTools.includes('mcp__takt-local-tools__local_edit_file'));
  assert.ok(e.allowedTools.includes('mcp__takt-local-tools__local_write_file'));
  assert.ok(e.allowedTools.includes('mcp__takt-local-tools__local_dev_run'));
  assert.deepEqual(e.disallowedTools, ['Bash', 'Edit', 'Write', 'NotebookEdit']);
  console.log('buildAllowedToolsForMode: ok');
}

function testResolveRemoteProjectTarget() {
  const explicit = collab.resolveRemoteProjectTarget({
    localProjectDir: 'D:\\unused',
    remoteWorkDir: '/home/dev/work/MyApp/../Other',
    conn: { user: 'dev' },
    uiPrefs: {},
  });
  // `..` segments are dropped (not resolved upward) to ban traversal
  assert.equal(explicit.remoteWorkDir, '/home/dev/work/MyApp/Other');
  assert.equal(explicit.matched, 'explicit');
  assert.equal(explicit.projectName, 'Other');
  assert.doesNotMatch(explicit.remoteWorkDir, /(^|\/)\.\.(\/|$)/);
  assert.notEqual(explicit.remoteWorkDir, '~');

  const withDots = collab.resolveRemoteProjectTarget({
    remoteWorkDir: '/home/dev/work/foo/../../etc/passwd',
  });
  assert.equal(withDots.remoteWorkDir, '/home/dev/work/foo/etc/passwd');
  assert.doesNotMatch(withDots.remoteWorkDir, /\.\./);

  const fallbackRoot = collab.resolveRemoteProjectTarget({
    localProjectDir: '',
    remoteWorkDir: '',
    conn: { user: 'alice' },
    uiPrefs: {},
  });
  assert.equal(fallbackRoot.remoteWorkDir, '/home/alice/work');
  assert.notEqual(fallbackRoot.remoteWorkDir, '~');

  const rootUser = collab.resolveRemoteProjectTarget({
    remoteWorkDir: 'relative-not-abs',
    conn: { user: 'root' },
    uiPrefs: {},
  });
  assert.equal(rootUser.remoteWorkDir, '/root/work');

  const tmp = path.join(__dirname, '..', 'work', '_collab-remote-target-' + process.pid);
  fs.rmSync(tmp, { recursive: true, force: true });
  const main = path.join(tmp, 'DemoApp');
  const child = path.join(main, 'src');
  fs.mkdirSync(child, { recursive: true });
  const unknown = path.join(tmp, 'OtherApp');
  fs.mkdirSync(unknown, { recursive: true });

  const prefs = {
    workDir: main,
    projects: [{
      id: 'proj_default',
      name: 'DemoApp',
      mainDir: main,
      remoteDir: '',
      subDirs: [],
    }],
  };
  const conn = { user: 'dev', remoteWorkDir: '/home/dev/work' };

  const matched = collab.resolveRemoteProjectTarget({
    localProjectDir: main,
    remoteWorkDir: '',
    conn,
    uiPrefs: prefs,
  });
  assert.equal(matched.remoteWorkDir, '/home/dev/work');
  assert.equal(matched.matched, 'project');
  assert.equal(matched.projectName, 'DemoApp');

  const sub = collab.resolveRemoteProjectTarget({
    localProjectDir: child,
    remoteWorkDir: '',
    conn,
    uiPrefs: prefs,
  });
  assert.equal(sub.remoteWorkDir, '/home/dev/work/src');
  assert.equal(sub.matched, 'subdir');
  assert.equal(sub.projectName, 'src', 'subdir must use leaf name, not parent DemoApp');
  assert.ok(sub.remoteWorkDir.startsWith('/'));
  assert.doesNotMatch(sub.remoteWorkDir, /\.\./);

  // Godot / XX: parent name must not override leaf projectName
  const godotRoot = 'C:\\Project\\Godot';
  const godotXx = 'C:\\Project\\Godot\\XX';
  const godotPrefs = {
    workDir: godotRoot,
    projects: [{
      id: 'proj_default',
      name: 'Godot',
      mainDir: godotRoot,
      remoteDir: '',
      subDirs: [],
    }],
  };
  const godotConn = { user: 'dev', remoteWorkDir: '/home/dev/work' };
  const godotSub = collab.resolveRemoteProjectTarget({
    localProjectDir: godotXx,
    remoteWorkDir: '',
    conn: godotConn,
    uiPrefs: godotPrefs,
  });
  assert.equal(godotSub.matched, 'subdir');
  assert.equal(godotSub.remoteWorkDir, '/home/dev/work/XX');
  assert.equal(godotSub.projectName, 'XX', 'subdir must not reuse parent name Godot');
  const godotRootHit = collab.resolveRemoteProjectTarget({
    localProjectDir: godotRoot,
    remoteWorkDir: '',
    conn: godotConn,
    uiPrefs: godotPrefs,
  });
  assert.equal(godotRootHit.matched, 'project');
  assert.equal(godotRootHit.remoteWorkDir, '/home/dev/work');
  assert.equal(godotRootHit.projectName, 'Godot');

  const unk = collab.resolveRemoteProjectTarget({
    localProjectDir: unknown,
    remoteWorkDir: '',
    conn,
    uiPrefs: prefs,
  });
  assert.equal(unk.remoteWorkDir, '/home/dev/work/OtherApp');
  assert.equal(unk.matched, 'unknown');
  assert.equal(unk.projectName, 'OtherApp');

  const evilUnknown = collab.resolveRemoteProjectTarget({
    localProjectDir: path.join(tmp, '..', 'Outside'),
    remoteWorkDir: '',
    conn,
    uiPrefs: prefs,
  });
  assert.ok(evilUnknown.remoteWorkDir.startsWith('/home/dev/work/'));
  assert.doesNotMatch(evilUnknown.remoteWorkDir, /(^|\/)\.\.(\/|$)/);

  const namedRemote = collab.resolveRemoteProjectTarget({
    localProjectDir: main,
    remoteWorkDir: '',
    conn: { user: 'dev' },
    uiPrefs: {
      projects: [{
        id: 'proj_default',
        name: 'DemoApp',
        mainDir: main,
        remoteDir: '/home/dev/work/custom',
      }],
    },
  });
  assert.equal(namedRemote.remoteWorkDir, '/home/dev/work/custom');

  process.env.TAKT_POLISH_ROOT = godotRoot;
  const godotRoots = [{ role: 'workspace', virtual: '/workspace', realPath: godotRoot, rawPath: godotRoot }];
  const forms = [
    godotXx,
    `${godotXx}\\`,
    godotXx.replace(/\\/g, '/'),
    godotXx.toUpperCase(),
    '%TAKT_POLISH_ROOT%\\XX',
    '/workspace/XX',
  ];
  for (const localProjectDir of forms) {
    const hit = collab.resolveRemoteProjectTarget({
      localProjectDir,
      remoteWorkDir: '',
      conn: godotConn,
      uiPrefs: godotPrefs,
      roots: godotRoots,
    });
    assert.equal(hit.remoteWorkDir, '/home/dev/work/XX', localProjectDir);
    assert.equal(hit.projectName, 'XX');
  }
  delete process.env.TAKT_POLISH_ROOT;

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('resolveRemoteProjectTarget: ok');
}

function decodeRemotePayload(remoteCmd) {
  const outer = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(String(remoteCmd || ''));
  assert.ok(outer, 'remote cmd should embed base64 python');
  const py = Buffer.from(outer[1], 'base64').toString('utf8');
  const inner = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(py);
  assert.ok(inner, 'python should embed base64 JSON payload');
  const payload = JSON.parse(Buffer.from(inner[1], 'base64').toString('utf8'));
  return { py, payload };
}

function testBuildRemoteClaudeCommandProjectFlags() {
  const cmd = collab.buildRemoteClaudeCommand({
    sanitizedPrompt: 'hi',
    mode: 'discuss',
    modelArg: 'sonnet',
    effortArg: '',
    sessionId: 'sess-1',
    remoteWorkDir: '/home/dev/work/Demo',
    projectName: 'Demo',
    ensureProject: true,
    forceNewSession: true,
  });
  const { py, payload } = decodeRemotePayload(cmd);
  assert.equal(payload.workDir, '/home/dev/work/Demo');
  assert.equal(payload.projectName, 'Demo');
  assert.equal(payload.ensureProject, true);
  assert.equal(payload.forceNewSession, true);
  assert.equal(payload.sessionId, 'sess-1');
  assert.match(py, /ensure_project/);
  assert.match(py, /force_new_session/);
  assert.match(py, /created_fallback/);
  assert.match(py, /No conversation found/);
  assert.match(py, /takt_managed_projects/);
  assert.match(py, /Never touches takt_managed_projects|never touches takt_managed_projects/i);
  assert.match(py, /cloudcliProjectStatus|cloudcli_project_status/);
  assert.match(py, /sessionAction|session_action/);
  assert.match(py, /projectDirCreated|project_dir_created/);
  console.log('buildRemoteClaudeCommand project flags: ok');
}

function testParseAndExecuteE2E() {
  const longReply = 'R'.repeat(5000);
  const sessionNew = 'sess-new-xyz';
  const payload = {
    ok: true,
    is_error: false,
    result: longReply,
    session_id: sessionNew,
    model: 'sonnet',
    duration_ms: 1234,
    usage: { input_tokens: 10, output_tokens: 20 },
    remoteWorkDir: '/home/u/work/Proj',
    projectName: 'Proj',
    projectDirCreated: true,
    cloudcliProjectStatus: 'inserted',
    sessionAction: 'created_fallback',
  };
  const stdout = `noise\nTAKT_COLLAB_CLAUDE_JSON:${JSON.stringify(payload)}\n`;
  const parsed = collab.parseRemoteClaudeOutput(stdout, '', 0);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.reply.length, 5000);
  assert.equal(parsed.sessionId, sessionNew);
  assert.equal(parsed.model, 'sonnet');
  assert.equal(parsed.durationMs, 1234);
  assert.equal(parsed.remoteWorkDir, '/home/u/work/Proj');
  assert.equal(parsed.projectName, 'Proj');
  assert.equal(parsed.projectDirCreated, true);
  assert.equal(parsed.cloudcliProjectStatus, 'inserted');
  assert.equal(parsed.sessionAction, 'created_fallback');

  const bad = collab.parseRemoteClaudeOutput('no marker', 'boom', 1);
  assert.equal(bad.ok, false);
  assert.ok(bad.error);

  // mock sshExec — ensure --resume + no 4000 truncate
  let capturedCmd = '';
  const mockSshExec = {
    async execCommand(_conn, remoteCmd) {
      capturedCmd = String(remoteCmd || '');
      return { exitCode: 0, stdout, stderr: '' };
    },
  };
  const tmp = path.join(__dirname, '..', 'work', '_collab-e2e-' + process.pid);
  fs.rmSync(tmp, { recursive: true, force: true });
  const workspace = path.join(tmp, 'Proj');
  fs.mkdirSync(workspace, { recursive: true });
  const roots = [{
    rawPath: workspace,
    realPath: workspace,
    role: 'workspace',
    alias: 'workspace',
    virtual: '/workspace',
  }];

  return collab.executeCollabClaude(
    {
      prompt: 'hello from collab ' + 'x'.repeat(100),
      mode: 'discuss',
      model: 'Claude Sonnet',
      effort: 'xhigh',
      sessionId: 'sess-prev-abc',
      localProjectDir: workspace,
      remoteWorkDir: '/home/u/work/Proj',
      projectName: 'Proj',
      ensureProject: true,
      timeoutMs: 20000,
    },
    {
      vpsWizard: {
        loadState: () => ({
          connection: { host: 'example.test', user: 'u', port: 22, authMethod: 'agent', remoteWorkDir: '/home/u/work' },
          fingerprint: { confirmed: true, sha256: 'local' },
        }),
      },
      sshCreds: { hasUsableSecret: () => true },
      sshExec: mockSshExec,
      getRoots: () => roots,
      getUiPrefs: () => ({ workDir: workspace, projects: [] }),
      probeMcp: async () => ({ up: true, port: 18765 }),
      cfg: { MCP_PORT: 18765, getMcpToken: () => TOKEN },
    }
  ).then((out) => {
    assert.equal(out.ok, true);
    assert.equal(out.reply.length, 5000, 'reply must not be truncated at 4000');
    assert.equal(out.sessionId, sessionNew);
    assert.equal(out.effortArg, 'xhigh');
    assert.equal(out.truncatedByWizard, false);
    assert.equal(out.remoteWorkDir, '/home/u/work/Proj');
    assert.equal(out.projectName, 'Proj');
    assert.equal(out.projectDirCreated, true);
    assert.equal(out.cloudcliProjectStatus, 'inserted');
    assert.equal(out.sessionAction, 'created_fallback');
    assert.match(capturedCmd, /python3 -c/);
    // Outer b64 = python source; inner b64 = JSON payload (sessionId lives there).
    const { py, payload: payloadObj } = decodeRemotePayload(capturedCmd);
    assert.match(py, /--resume/);
    assert.match(py, /--effort/);
    assert.equal(payloadObj.sessionId, 'sess-prev-abc');
    assert.equal(payloadObj.effort, 'xhigh');
    assert.equal(payloadObj.workDir, '/home/u/work/Proj');
    assert.equal(payloadObj.projectName, 'Proj');
    assert.equal(payloadObj.ensureProject, true);
    assert.equal(payloadObj.forceNewSession, false);
    assert.doesNotMatch(capturedCmd, /runRemoteScript/);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log('parseRemoteClaudeOutput + executeCollabClaude e2e: ok');
  }).then(() => testExecuteCollabClaudeMapsSubprojectUnderConnRoot());
}

/** Bug #1: conn.remoteWorkDir must be remoteRoot only — not explicit remoteWorkDir short-circuit. */
async function testExecuteCollabClaudeMapsSubprojectUnderConnRoot() {
  let capturedCmd = '';
  const mockSshExec = {
    async execCommand(_conn, remoteCmd) {
      capturedCmd = String(remoteCmd || '');
      const payload = {
        ok: true,
        is_error: false,
        result: 'mapped-ok',
        session_id: 'sess-map-1',
        model: 'sonnet',
        duration_ms: 3,
        remoteWorkDir: '/home/dev/work/XX',
        projectName: 'XX',
        projectDirCreated: false,
        cloudcliProjectStatus: 'exists',
        sessionAction: 'created',
      };
      return {
        exitCode: 0,
        stdout: `TAKT_COLLAB_CLAUDE_JSON:${JSON.stringify(payload)}`,
        stderr: '',
      };
    },
  };
  const godotRoot = 'C:\\Project\\Godot';
  const godotXx = 'C:\\Project\\Godot\\XX';
  const roots = [{
    rawPath: godotRoot,
    realPath: godotRoot,
    role: 'workspace',
    alias: 'workspace',
    virtual: '/workspace',
  }];

  const out = await collab.executeCollabClaude(
    {
      prompt: 'map subproject',
      mode: 'discuss',
      model: 'sonnet',
      localProjectDir: godotXx,
      // intentionally omit params.remoteWorkDir (and blank) so conn.remoteWorkDir is only remoteRoot
      remoteWorkDir: '',
      timeoutMs: 20000,
    },
    {
      vpsWizard: {
        loadState: () => ({
          connection: {
            host: 'example.test',
            user: 'dev',
            port: 22,
            authMethod: 'agent',
            remoteWorkDir: '/home/dev/work',
          },
          fingerprint: { confirmed: true, sha256: 'local' },
        }),
      },
      sshCreds: { hasUsableSecret: () => true },
      sshExec: mockSshExec,
      getRoots: () => roots,
      getUiPrefs: () => ({
        workDir: godotRoot,
        projects: [{
          id: 'proj_default',
          name: 'Godot',
          mainDir: godotRoot,
          remoteDir: '',
          subDirs: [],
        }],
      }),
      probeMcp: async () => ({ up: true, port: 18765 }),
      cfg: { MCP_PORT: 18765, getMcpToken: () => TOKEN },
    }
  );

  assert.equal(out.ok, true);
  assert.equal(out.remoteWorkDir, '/home/dev/work/XX');
  assert.equal(out.projectName, 'XX');
  const { payload } = decodeRemotePayload(capturedCmd);
  assert.equal(payload.workDir, '/home/dev/work/XX');
  assert.equal(payload.projectName, 'XX');

  // whitespace-only params.remoteWorkDir must also NOT short-circuit via conn root
  const outWs = await collab.executeCollabClaude(
    {
      prompt: 'map whitespace remote',
      mode: 'discuss',
      model: 'sonnet',
      localProjectDir: godotXx,
      remoteWorkDir: '   ',
      timeoutMs: 20000,
    },
    {
      vpsWizard: {
        loadState: () => ({
          connection: {
            host: 'example.test',
            user: 'dev',
            port: 22,
            authMethod: 'agent',
            remoteWorkDir: '/home/dev/work',
          },
          fingerprint: { confirmed: true, sha256: 'local' },
        }),
      },
      sshCreds: { hasUsableSecret: () => true },
      sshExec: mockSshExec,
      getRoots: () => roots,
      getUiPrefs: () => ({
        workDir: godotRoot,
        projects: [{
          id: 'proj_default',
          name: 'Godot',
          mainDir: godotRoot,
          remoteDir: '',
        }],
      }),
      probeMcp: async () => ({ up: true, port: 18765 }),
      cfg: { MCP_PORT: 18765, getMcpToken: () => TOKEN },
    }
  );
  assert.equal(outWs.remoteWorkDir, '/home/dev/work/XX');
  assert.equal(outWs.projectName, 'XX');
  console.log('executeCollabClaude maps Godot\\XX under conn remoteRoot: ok');
}

/** Local python: ensureProject mkdir + auth.db upsert + resume→created_fallback. */
function testRemotePythonEnsureAndSessionFallback() {
  const pyBin = findLocalPython();
  if (!pyBin) {
    console.log('remote python ensure/fallback: skip (no local python)');
    return;
  }
  const { spawnSync } = require('node:child_process');
  const fakeHome = path.join(__dirname, '..', 'work', '_collab-pyhome-' + process.pid);
  fs.rmSync(fakeHome, { recursive: true, force: true });
  const binDir = path.join(fakeHome, 'bin');
  const workDir = path.join(fakeHome, 'work', 'AutoProj');
  const cloudDir = path.join(fakeHome, '.cloudcli');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(cloudDir, { recursive: true });

  const claudePath = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  const claudeJs = path.join(binDir, 'claude-mock.js');
  // Mock claude: first --resume → No conversation found; else success JSON
  fs.writeFileSync(claudeJs, `
const args = process.argv.slice(2);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  if (args.includes('--resume')) {
    process.stderr.write('Error: No conversation found with session ID\\n');
    process.stdout.write(JSON.stringify({ is_error: true, error: 'No conversation found', result: '' }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    is_error: false,
    result: 'fallback-ok',
    session_id: 'sess-created-1',
    model: 'sonnet',
    duration_ms: 11,
  }));
  process.exit(0);
});
`, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(claudePath, `@echo off\r\nnode "${claudeJs}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(claudePath, `#!/bin/sh\nexec node "${claudeJs.replace(/"/g, '\\"')}" "$@"\n`, { mode: 0o755 });
  }

  // Minimal auth.db with projects table + archived row to restore, and takt_managed_projects that must stay untouched
  const dbPath = path.join(cloudDir, 'auth.db');
  const initDbPy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.execute('CREATE TABLE projects (project_id TEXT PRIMARY KEY, project_path TEXT, custom_project_name TEXT, isArchived INTEGER)')
con.execute('CREATE TABLE takt_managed_projects (project_id TEXT PRIMARY KEY, project_path TEXT NOT NULL UNIQUE)')
con.execute("INSERT INTO takt_managed_projects VALUES('keep-me', '/home/keep')")
con.commit(); con.close()
print('db-ok')
`;
  const dbInit = spawnSync(pyBin, pyBin === 'py' ? ['-3', '-c', initDbPy] : ['-c', initDbPy], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  assert.equal(dbInit.status, 0, 'init auth.db: ' + (dbInit.stderr || dbInit.stdout));

  const unixWork = workDir.replace(/\\/g, '/');
  // On Windows the remote script expects POSIX paths starting with /; use a POSIX-looking path under fake HOME via env only for logic —
  // For local win test, pass workDir as absolute and patch: use path that startswith('/') by using a synthetic POSIX path and mapping via subst? 
  // Simpler: run ensure/fallback assertions by injecting a tiny wrapper that remaps work_dir to real folder.
  const payload = {
    prompt: 'ping',
    model: 'sonnet',
    effort: '',
    sessionId: 'missing-sess',
    allowedTools: [],
    disallowedTools: [],
    workDir: unixWork.startsWith('/') ? unixWork : unixWork.replace(/^([A-Za-z]):/, ''),
    projectName: 'AutoProj',
    ensureProject: true,
    forceNewSession: false,
  };
  // Windows absolute without drive → still not starting with / after strip. Force a path under fakeHome that we create via makedirs in script after rewriting.
  // Use real absolute path and monkeypatch startswith check by running a prelude.
  const realWork = workDir;
  const payloadForRun = {
    ...payload,
    workDir: realWork,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadForRun), 'utf8').toString('base64');
  let pySrc = collab.buildRemotePythonSource(payloadB64);
  // Adapt Linux-only assumptions for local Windows runner: treat any non-empty work_dir as absolute.
  pySrc = pySrc.replace(
    'if work_dir and work_dir.startswith(\'/\'):',
    'if work_dir:'
  );

  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    HOMEDRIVE: path.parse(fakeHome).root.replace(/\\$/, '') || 'C:',
    HOMEPATH: fakeHome.replace(/^[A-Za-z]:/, '') || fakeHome,
    PATH: binDir + path.delimiter + (process.env.PATH || ''),
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
  };
  const args = pyBin === 'py' ? ['-3', '-c', pySrc] : ['-c', pySrc];
  const r = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 30000, env });
  const out = String(r.stdout || '');
  const err = String(r.stderr || '');
  assert.match(out, /TAKT_COLLAB_CLAUDE_JSON:/, 'stdout=' + out.slice(0, 500) + ' stderr=' + err.slice(0, 500));
  const marker = 'TAKT_COLLAB_CLAUDE_JSON:';
  const jsonPart = out.split(/\r?\n/).map((ln) => {
    const i = ln.indexOf(marker);
    return i >= 0 ? ln.slice(i + marker.length).trim() : '';
  }).filter(Boolean).pop();
  const j = JSON.parse(jsonPart);
  assert.equal(j.session_action || j.sessionAction, 'created_fallback');
  assert.equal(j.ok, true);
  assert.match(String(j.result || j.text || ''), /fallback-ok/);
  assert.equal(j.project_dir_created || j.projectDirCreated, true);
  assert.ok(fs.existsSync(realWork), 'ensureProject must create work dir');
  assert.ok(['inserted', 'restored', 'exists'].includes(String(j.cloudcli_project_status || j.cloudcliProjectStatus)));

  // takt_managed_projects must remain untouched
  const checkPy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
rows = list(con.execute('SELECT project_id, project_path FROM takt_managed_projects'))
print(rows)
con.close()
`;
  const check = spawnSync(pyBin, pyBin === 'py' ? ['-3', '-c', checkPy] : ['-c', checkPy], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  assert.equal(check.status, 0);
  assert.match(String(check.stdout || ''), /keep-me/);
  assert.match(String(check.stdout || ''), /\/home\/keep/);

  // forceNewSession → created (no resume)
  const payload2 = {
    ...payloadForRun,
    sessionId: 'whatever',
    forceNewSession: true,
    ensureProject: true,
  };
  const b64_2 = Buffer.from(JSON.stringify(payload2), 'utf8').toString('base64');
  let py2 = collab.buildRemotePythonSource(b64_2).replace(
    'if work_dir and work_dir.startswith(\'/\'):',
    'if work_dir:'
  );
  const r2 = spawnSync(pyBin, pyBin === 'py' ? ['-3', '-c', py2] : ['-c', py2], {
    encoding: 'utf8', windowsHide: true, timeout: 30000, env,
  });
  const out2 = String(r2.stdout || '');
  const jp2 = out2.split(/\r?\n/).map((ln) => {
    const i = ln.indexOf(marker);
    return i >= 0 ? ln.slice(i + marker.length).trim() : '';
  }).filter(Boolean).pop();
  const j2 = JSON.parse(jp2);
  assert.equal(j2.session_action || j2.sessionAction, 'created');
  assert.equal(j2.ok, true);

  try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('remote python ensure/fallback: ok');
}

function httpRequest(port, method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body != null ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}),
        ...headers,
      },
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(b || '{}'); } catch { j = { raw: b }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function findLocalPython() {
  const { spawnSync } = require('node:child_process');
  const candidates = ['python', 'python3', 'py'];
  if (process.platform === 'win32') {
    try {
      const wh = spawnSync('where.exe', ['python'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      for (const line of String(wh.stdout || '').split(/\r?\n/)) {
        const p = line.trim();
        if (p && /\.exe$/i.test(p) && !/WindowsApps/i.test(p)) candidates.unshift(p);
      }
    } catch { /* ignore */ }
  }
  for (const bin of candidates) {
    try {
      const args = bin === 'py' ? ['-3', '-c', 'print(3)'] : ['-c', 'print(3)'];
      const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      if (r.status === 0 && String(r.stdout || '').includes('3')) return bin === 'py' ? 'py' : bin;
    } catch { /* try next */ }
  }
  return null;
}

/** Run buildRemoteSyncClaudeMdScript against a fake HOME via local python (or JS fallback). */
function runSyncScriptLocally(remoteCmd, fakeHome) {
  const { spawnSync } = require('node:child_process');
  const m = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(String(remoteCmd || ''));
  assert.ok(m, 'sync remote cmd must embed base64 python');
  const pySrc = Buffer.from(m[1], 'base64').toString('utf8');
  const pyBin = findLocalPython();
  if (pyBin) {
    const args = pyBin === 'py' ? ['-3', '-c', pySrc] : ['-c', pySrc];
    const r = spawnSync(pyBin, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        HOMEDRIVE: path.parse(fakeHome).root.replace(/\\$/, '') || 'C:',
        HOMEPATH: fakeHome.replace(/^[A-Za-z]:/, '') || fakeHome,
      },
    });
    return {
      exitCode: r.status == null ? 1 : r.status,
      stdout: String(r.stdout || ''),
      stderr: String(r.stderr || ''),
    };
  }
  // JS fallback mirroring remote script semantics
  const inner = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(pySrc);
  assert.ok(inner);
  const payload = JSON.parse(Buffer.from(inner[1], 'base64').toString('utf8'));
  const mdPath = path.join(fakeHome, '.claude', 'CLAUDE.md');
  const exists = fs.existsSync(mdPath);
  let oldMd = exists ? fs.readFileSync(mdPath, 'utf8') : '';
  const ms = payload.start;
  const me = payload.end;
  const pat = new RegExp(
    ms.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?' + me.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\n?',
    'm'
  );
  const hadAnchor = pat.test(oldMd);
  let newMd = oldMd;
  let changed = false;
  if (payload.action === 'strip') {
    if (!exists) {
      return { exitCode: 0, stdout: `COLLAB_CLAUDE_MD_SYNC_JSON:${JSON.stringify({ ok: true, action: 'strip', changed: false, hadAnchor: false })}`, stderr: '' };
    }
    if (hadAnchor) {
      newMd = oldMd.replace(pat, '');
      newMd = newMd.replace(/\n{3,}/g, '\n\n').trim();
      if (newMd) newMd += '\n';
      changed = newMd !== oldMd;
    }
    if (changed) {
      fs.mkdirSync(path.dirname(mdPath), { recursive: true });
      fs.writeFileSync(mdPath, newMd, 'utf8');
    }
    return { exitCode: 0, stdout: `COLLAB_CLAUDE_MD_SYNC_JSON:${JSON.stringify({ ok: true, action: 'strip', changed, hadAnchor })}`, stderr: '' };
  }
  let block = String(payload.block || '');
  if (!block.endsWith('\n')) block += '\n';
  if (hadAnchor) newMd = oldMd.replace(pat, block);
  else newMd = oldMd.trim() ? `${oldMd.replace(/\s+$/, '')}\n\n${block}` : block;
  changed = newMd !== oldMd;
  if (changed) {
    fs.mkdirSync(path.dirname(mdPath), { recursive: true });
    fs.writeFileSync(mdPath, newMd, 'utf8');
  }
  return { exitCode: 0, stdout: `COLLAB_CLAUDE_MD_SYNC_JSON:${JSON.stringify({ ok: true, action: 'upsert', changed, hadAnchor })}`, stderr: '' };
}

function testSanitizeCollabClaudeMdBlock() {
  const user = os.userInfo().username || 'TestUser';
  const roots = [];
  const wrapped = collab.sanitizeCollabClaudeMdBlock(
    `协作说明：请打开 C:\\Users\\${user}\\Demo\\a.js`,
    roots
  );
  assert.ok(wrapped.startsWith(collab.COLLAB_ANCHOR_START));
  assert.ok(wrapped.endsWith(collab.COLLAB_ANCHOR_END));
  assert.doesNotMatch(wrapped, new RegExp(`C:\\\\Users\\\\${user}`, 'i'));
  assert.match(wrapped, /\/home\/user|协作说明/);

  // strip duplicate anchors from input
  const again = collab.sanitizeCollabClaudeMdBlock(
    `${collab.COLLAB_ANCHOR_START}\nhello hub\n${collab.COLLAB_ANCHOR_END}`,
    roots
  );
  assert.equal(again.indexOf(collab.COLLAB_ANCHOR_START), again.lastIndexOf(collab.COLLAB_ANCHOR_START));

  let threw = false;
  try { collab.sanitizeCollabClaudeMdBlock('', roots); } catch { threw = true; }
  assert.equal(threw, true);

  threw = false;
  try { collab.sanitizeCollabClaudeMdBlock('x'.repeat(collab.MAX_CLAUDE_MD_BLOCK_CHARS + 1), roots); } catch { threw = true; }
  assert.equal(threw, true);

  threw = false;
  try { collab.sanitizeCollabClaudeMdBlock('leak /.ssh/id_rsa please', roots); } catch (e) {
    threw = true;
    assert.match(String(e.message), /敏感/);
  }
  assert.equal(threw, true);

  threw = false;
  try { collab.sanitizeCollabClaudeMdBlock('path AppData\\Roaming secret', roots); } catch { threw = true; }
  assert.equal(threw, true);

  console.log('sanitizeCollabClaudeMdBlock: ok');
}

async function testSyncCollabClaudeMd() {
  const fakeHome = path.join(__dirname, '..', 'work', '_collab-md-' + process.pid);
  fs.rmSync(fakeHome, { recursive: true, force: true });
  const claudeDir = path.join(fakeHome, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const mdPath = path.join(claudeDir, 'CLAUDE.md');
  const guide = [
    '<!-- TAKT-LOCAL-MCP-GUIDE-START -->',
    'guide body keep me',
    '<!-- TAKT-LOCAL-MCP-GUIDE-END -->',
  ].join('\n');
  const userBody = '# User notes\nkeep this paragraph\n';
  fs.writeFileSync(mdPath, `${userBody}\n${guide}\n`, 'utf8');

  const baseDeps = {
    vpsWizard: {
      loadState: () => ({
        connection: { host: 'example.test', user: 'u', port: 22, authMethod: 'agent' },
        fingerprint: { confirmed: true, sha256: 'local' },
      }),
    },
    sshCreds: { hasUsableSecret: () => true },
    getRoots: () => [],
    runRemoteSync: async (remoteCmd) => runSyncScriptLocally(remoteCmd, fakeHome),
  };

  const badAction = await collab.syncCollabClaudeMd({ action: 'merge', content: 'x' }, baseDeps);
  assert.equal(badAction.ok, false);
  assert.equal(badAction.statusCode, 400);

  const emptyUpsert = await collab.syncCollabClaudeMd({ action: 'upsert', content: '   ' }, baseDeps);
  assert.equal(emptyUpsert.ok, false);
  assert.equal(emptyUpsert.statusCode, 400);

  const tooLong = await collab.syncCollabClaudeMd({
    action: 'upsert',
    content: 'y'.repeat(collab.MAX_CLAUDE_MD_BLOCK_CHARS + 2),
  }, baseDeps);
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.statusCode, 400);

  const sens = await collab.syncCollabClaudeMd({
    action: 'upsert',
    content: 'do not touch .gemini/cache',
  }, baseDeps);
  assert.equal(sens.ok, false);
  assert.equal(sens.statusCode, 400);

  const up1 = await collab.syncCollabClaudeMd({
    action: 'upsert',
    content: 'AIDeck hub v1',
  }, baseDeps);
  assert.equal(up1.ok, true);
  assert.equal(up1.changed, true);
  assert.equal(up1.hadAnchor, false);
  assert.equal(up1.mdPath, '~/.claude/CLAUDE.md');
  let md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /AI-COLLAB-HUB:START/);
  assert.match(md, /AIDeck hub v1/);
  assert.match(md, /TAKT-LOCAL-MCP-GUIDE-START/);
  assert.match(md, /keep this paragraph/);
  assert.match(md, /guide body keep me/);

  const up2 = await collab.syncCollabClaudeMd({
    action: 'upsert',
    content: 'AIDeck hub v1',
  }, baseDeps);
  assert.equal(up2.ok, true);
  assert.equal(up2.changed, false, 'idempotent upsert must report changed=false');
  assert.equal(up2.hadAnchor, true);

  const up3 = await collab.syncCollabClaudeMd({
    action: 'upsert',
    content: 'AIDeck hub v2',
  }, baseDeps);
  assert.equal(up3.ok, true);
  assert.equal(up3.changed, true);
  md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /AIDeck hub v2/);
  assert.doesNotMatch(md, /AIDeck hub v1/);
  assert.match(md, /TAKT-LOCAL-MCP-GUIDE-START/);

  const stripped = await collab.syncCollabClaudeMd({ action: 'strip' }, baseDeps);
  assert.equal(stripped.ok, true);
  assert.equal(stripped.changed, true);
  md = fs.readFileSync(mdPath, 'utf8');
  assert.doesNotMatch(md, /AI-COLLAB-HUB/);
  assert.match(md, /TAKT-LOCAL-MCP-GUIDE-START/);
  assert.match(md, /guide body keep me/);
  assert.match(md, /keep this paragraph/);

  const stripAgain = await collab.syncCollabClaudeMd({ action: 'strip' }, baseDeps);
  assert.equal(stripAgain.ok, true);
  assert.equal(stripAgain.changed, false);

  // Missing file + strip => noop
  fs.rmSync(fakeHome, { recursive: true, force: true });
  const stripMissing = await collab.syncCollabClaudeMd({ action: 'strip' }, baseDeps);
  assert.equal(stripMissing.ok, true);
  assert.equal(stripMissing.changed, false);

  try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('syncCollabClaudeMd + remote script: ok');
}

async function testHttpIsolated() {
  const roots = [];
  const fakeHome = path.join(__dirname, '..', 'work', '_collab-http-md-' + process.pid);
  fs.rmSync(fakeHome, { recursive: true, force: true });
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, '.claude', 'CLAUDE.md'),
    '# u\n<!-- TAKT-LOCAL-MCP-GUIDE-START -->\ng\n<!-- TAKT-LOCAL-MCP-GUIDE-END -->\n',
    'utf8'
  );

  const deps = {
    expectedToken: TOKEN,
    vpsWizard: {
      loadState: () => ({
        connection: { host: 'example.test', user: 'u', port: 22, authMethod: 'agent' },
        fingerprint: { confirmed: true, sha256: 'local' },
      }),
    },
    sshCreds: { hasUsableSecret: () => true },
    bridge: {
      mcpTunnelStatus: () => ({ active: true, pid: 4242, localPort: 18765, remotePort: 18765, error: null }),
    },
    cfg: { MCP_PORT: 18765, getMcpToken: () => TOKEN },
    getRoots: () => roots,
    probeMcp: async () => ({ up: true, port: 18765, tools: 12, privacyShield: true }),
    sshExec: {
      async execCommand() {
        const payload = {
          ok: true,
          is_error: false,
          result: 'http-ok-reply',
          session_id: 'sess-http-1',
          model: 'haiku',
          duration_ms: 9,
          usage: null,
        };
        return {
          exitCode: 0,
          stdout: `TAKT_COLLAB_CLAUDE_JSON:${JSON.stringify(payload)}`,
          stderr: '',
        };
      },
    },
    runRemoteSync: async (remoteCmd) => runSyncScriptLocally(remoteCmd, fakeHome),
  };

  const server = http.createServer(async (req, res) => {
    const handled = await collab.handleCollabHttp(req, res, deps);
    if (!handled) {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const unauth = await httpRequest(port, 'GET', '/api/collab/status');
    assert.equal(unauth.status, 401);

    const st = await httpRequest(port, 'GET', '/api/collab/status', {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(st.status, 200);
    assert.equal(st.body.ok, true);
    assert.equal(st.body.mcp.tunnel.pid, 4242);
    assert.ok(Array.isArray(st.body.models) && st.body.models.length >= 3);

    const execUnauth = await httpRequest(port, 'POST', '/api/collab/claude-exec', {
      body: { prompt: 'x', mode: 'discuss' },
    });
    assert.equal(execUnauth.status, 401);

    const execOk = await httpRequest(port, 'POST', '/api/collab/claude-exec', {
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: { prompt: 'ping', mode: 'discuss', model: 'haiku', effort: 'auto' },
    });
    assert.equal(execOk.status, 200);
    assert.equal(execOk.body.ok, true);
    assert.equal(execOk.body.reply, 'http-ok-reply');
    assert.equal(execOk.body.sessionId, 'sess-http-1');
    assert.equal(execOk.body.effortArg, '');

    const syncUnauth = await httpRequest(port, 'POST', '/api/collab/sync-claude-md', {
      body: { action: 'upsert', content: 'hub' },
    });
    assert.equal(syncUnauth.status, 401);

    const syncBadToken = await httpRequest(port, 'POST', '/api/collab/sync-claude-md', {
      headers: { Authorization: 'Bearer wrong-token-xxxxxxxxxxxxxxxx' },
      body: { action: 'upsert', content: 'hub' },
    });
    assert.equal(syncBadToken.status, 401);

    const syncOk = await httpRequest(port, 'POST', '/api/collab/sync-claude-md', {
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: { action: 'upsert', content: 'http hub block' },
    });
    assert.equal(syncOk.status, 200);
    assert.equal(syncOk.body.ok, true);
    assert.equal(syncOk.body.changed, true);

    const syncBadAction = await httpRequest(port, 'POST', '/api/collab/sync-claude-md', {
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: { action: 'delete', content: 'x' },
    });
    assert.equal(syncBadAction.status, 400);
    assert.equal(syncBadAction.body.ok, false);

    // Source wiring smoke (server.js mounts the same paths)
    const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
    assert.match(serverSrc, /collab-claude-bridge/);
    assert.match(serverSrc, /\/api\/collab\/status/);
    assert.match(serverSrc, /\/api\/collab\/claude-exec/);
    assert.match(serverSrc, /\/api\/collab\/sync-claude-md/);
    assert.match(serverSrc, /syncCollabClaudeMd/);
    assert.match(serverSrc, /verifyCollabAuth/);
    assert.match(serverSrc, /sshExec/);

    console.log('HTTP isolated /api/collab/*: ok');
  } finally {
    await new Promise((r) => server.close(r));
    try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function strictReadyDeps(sshExec) {
  return {
    vpsWizard: {
      loadState: () => ({
        connection: { host: 'example.test', user: 'u', port: 22, authMethod: 'agent', remoteWorkDir: '/home/u/work' },
        fingerprint: { confirmed: true, sha256: 'local' },
      }),
    },
    sshCreds: { hasUsableSecret: () => true },
    sshExec,
    getRoots: () => [],
    getUiPrefs: () => ({ workDir: '', projects: [] }),
    probeMcp: async () => ({ up: true, port: 18765 }),
    cfg: { MCP_PORT: 18765, getMcpToken: () => TOKEN },
  };
}

function readCollabJson(stdout) {
  const marker = 'TAKT_COLLAB_CLAUDE_JSON:';
  const jsonPart = String(stdout || '').split(/\r?\n/).map((ln) => {
    const i = ln.indexOf(marker);
    return i >= 0 ? ln.slice(i + marker.length).trim() : '';
  }).filter(Boolean).pop();
  assert.ok(jsonPart, 'missing collab json');
  return JSON.parse(jsonPart);
}

async function testStrictSessionGuard() {
  let calls = 0;
  const counting = {
    async execCommand() {
      calls += 1;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  };
  const missing = await collab.executeCollabClaude(
    { prompt: 'ping', strictSession: true, sessionId: '  ' },
    { sshExec: counting }
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.errorCode, 'STRICT_SESSION_REQUIRED');
  assert.equal(missing.sessionAction, 'rejected_strict');
  assert.equal(missing.projectDirCreated, false);
  assert.equal(missing.cloudcliProjectStatus, 'skipped');
  assert.equal(calls, 0);

  const forced = await collab.executeCollabClaude(
    { prompt: 'ping', strictSession: true, sessionId: 'sid-1', forceNewSession: true, ensureProject: true },
    { sshExec: counting }
  );
  assert.equal(forced.ok, false);
  assert.equal(forced.statusCode, 400);
  assert.equal(forced.errorCode, 'STRICT_SESSION_REQUIRED');
  assert.equal(forced.sessionAction, 'rejected_strict');
  assert.equal(calls, 0);

  const cmd = collab.buildRemoteClaudeCommand({
    sanitizedPrompt: 'hi',
    mode: 'discuss',
    modelArg: '',
    effortArg: '',
    sessionId: 'sid-1',
    remoteWorkDir: '/tmp/no-such-proj',
    projectName: 'NoSuch',
    ensureProject: true,
    forceNewSession: true,
    strictSession: true,
  });
  const { py, payload } = decodeRemotePayload(cmd);
  assert.equal(payload.strictSession, true);
  assert.equal(payload.sessionId, 'sid-1');
  assert.match(py, /STRICT_PROJECT_NOT_FOUND/);
  assert.match(py, /SESSION_RESUME_FAILED/);
  assert.match(py, /if strict_session:\n {4}ensure_project = False\n {4}force_new_session = False/);
  const failAt = py.indexOf('def emit_strict_resume_failed');
  const fallbackAt = py.indexOf('run_once(False)');
  assert.ok(failAt >= 0 && fallbackAt > failAt, 'strict fail must be emitted before any created_fallback rerun');
  assert.match(py.slice(failAt, fallbackAt), /sys\.exit\(0\)/);
  assert.doesNotMatch(py.slice(failAt, fallbackAt), /run_once\(False\)/);

  const plain = decodeRemotePayload(collab.buildRemoteClaudeCommand({
    sanitizedPrompt: 'hi',
    mode: 'discuss',
    sessionId: 'sid-1',
    remoteWorkDir: '/home/dev/work',
    ensureProject: true,
    forceNewSession: false,
  }));
  assert.equal(plain.payload.strictSession, false);
  assert.equal(plain.payload.ensureProject, true);
  assert.match(plain.py, /created_fallback/);

  let captured = '';
  const resumed = await collab.executeCollabClaude(
    {
      prompt: 'ping',
      mode: 'discuss',
      strictSession: true,
      sessionId: 'sid-keep',
      ensureProject: true,
      forceNewSession: false,
      remoteWorkDir: '/home/u/work/Proj',
      projectName: 'Proj',
    },
    strictReadyDeps({
      async execCommand(_conn, remoteCmd) {
        calls += 1;
        captured = String(remoteCmd || '');
        const body = {
          ok: false,
          is_error: true,
          result: '',
          error: 'strictSession resume failed',
          error_code: 'SESSION_RESUME_FAILED',
          session_action: 'resume_failed',
          session_id: 'sid-keep',
          project_dir_created: false,
          cloudcli_project_status: 'skipped',
        };
        return { exitCode: 0, stdout: `TAKT_COLLAB_CLAUDE_JSON:${JSON.stringify(body)}`, stderr: '' };
      },
    })
  );
  assert.equal(calls, 1);
  assert.equal(resumed.ok, false);
  assert.equal(resumed.errorCode, 'SESSION_RESUME_FAILED');
  assert.equal(resumed.sessionAction, 'resume_failed');
  assert.equal(resumed.projectDirCreated, false);
  const locked = decodeRemotePayload(captured);
  assert.equal(locked.payload.strictSession, true);
  assert.equal(locked.payload.ensureProject, false);
  assert.equal(locked.payload.forceNewSession, false);
  assert.equal(locked.payload.sessionId, 'sid-keep');

  const timed = await collab.executeCollabClaude(
    { prompt: 'ping', mode: 'discuss', strictSession: true, sessionId: 'sid-keep', remoteWorkDir: '/home/u/work/Proj' },
    strictReadyDeps({
      async execCommand() {
        calls += 1;
        return { exitCode: 124, stdout: '', stderr: 'remote timeout' };
      },
    })
  );
  assert.equal(timed.ok, false);
  assert.equal(timed.errorCode, 'SESSION_RESUME_TIMEOUT');
  assert.equal(timed.sessionAction, 'resume_failed');
  assert.equal(timed.projectDirCreated, false);
  assert.equal(timed.sessionId, '');

  const thrown = await collab.executeCollabClaude(
    { prompt: 'ping', mode: 'discuss', strictSession: true, sessionId: 'sid-keep' },
    strictReadyDeps({
      async execCommand() {
        calls += 1;
        throw new Error('SSH command timeout');
      },
    })
  );
  assert.equal(thrown.ok, false);
  assert.equal(thrown.errorCode, 'SESSION_RESUME_TIMEOUT');
  assert.equal(thrown.sessionAction, 'resume_failed');
  assert.equal(thrown.projectDirCreated, false);
  assert.equal(thrown.cloudcliProjectStatus, 'skipped');
  assert.equal(thrown.sessionId, 'sid-keep');
  assert.equal(calls, 3);

  const busy = await collab.executeCollabClaude(
    { prompt: '继续原对话', mode: 'discuss', strictSession: true, sessionId: 'sid-keep', remoteWorkDir: '/home/u/work/Proj' },
    strictReadyDeps({
      async execCommand() {
        calls += 1;
        const body = {
          ok: false,
          is_error: true,
          error: 'Error: session already in use',
          error_code: 'session_busy_in_use',
          retry_after_sec: 8,
          session_action: 'resume_failed',
          session_id: 'sid-keep',
          project_dir_created: false,
        };
        return { exitCode: 0, stdout: `TAKT_COLLAB_CLAUDE_JSON:${JSON.stringify(body)}`, stderr: '' };
      },
    })
  );
  assert.equal(busy.ok, false);
  assert.equal(busy.errorCode, 'session_busy_in_use');
  assert.equal(busy.retryAfterSec, 8);
  assert.equal(busy.sessionAction, 'resume_failed');
  assert.notEqual(busy.sessionAction, 'created_fallback');
  const busyPy = collab.buildRemotePythonSource(Buffer.from('{}').toString('base64'));
  assert.match(busyPy, /session_busy_in_use/);
  assert.ok(busyPy.indexOf('def emit_session_busy') < busyPy.indexOf('run_once(False)'));

  const thrownBusy = await collab.executeCollabClaude(
    { prompt: '继续原对话', mode: 'discuss', strictSession: true, sessionId: 'sid-keep' },
    strictReadyDeps({
      async execCommand() {
        calls += 1;
        throw new Error('session already in use');
      },
    })
  );
  assert.equal(thrownBusy.ok, false);
  assert.equal(thrownBusy.errorCode, 'session_busy_in_use');
  assert.equal(thrownBusy.retryAfterSec, 8);
  assert.equal(thrownBusy.sessionAction, 'resume_failed');

  const pyBin = findLocalPython();
  if (!pyBin) {
    console.log('strictSession guard: ok (python resume proof skipped)');
    return;
  }
  const { spawnSync } = require('node:child_process');
  const fakeHome = path.join(__dirname, '..', 'work', '_collab-strict-' + process.pid);
  fs.rmSync(fakeHome, { recursive: true, force: true });
  const binDir = path.join(fakeHome, 'bin');
  const workDir = path.join(fakeHome, 'proj');
  fs.mkdirSync(binDir, { recursive: true });
  const logPath = path.join(fakeHome, 'claude-calls.log');
  const claudeJs = path.join(binDir, 'claude-mock.js');
  const claudePath = path.join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  fs.writeFileSync(claudeJs, `
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(logPath)}, process.argv.slice(2).join(' ') + '\\n');
process.stderr.write('Error: No conversation found with session ID\\n');
process.stdout.write(JSON.stringify({ is_error: true, error: 'No conversation found', result: '' }));
process.exit(1);
`, 'utf8');
  if (process.platform === 'win32') {
    fs.writeFileSync(claudePath, `@echo off\r\nnode "${claudeJs}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(claudePath, `#!/bin/sh\nexec node "${claudeJs.replace(/"/g, '\\"')}" "$@"\n`, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    PATH: binDir + path.delimiter + (process.env.PATH || ''),
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
  };
  delete env.CLAUDEBRIDGE_PORT;
  delete env.CLAUDEBRIDGE_MCP_PORT;
  const runPy = (body) => {
    const b64 = Buffer.from(JSON.stringify(body), 'utf8').toString('base64');
    const src = collab.buildRemotePythonSource(b64);
    const args = pyBin === 'py' ? ['-3', '-c', src] : ['-c', src];
    return spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 20000, env });
  };
  const missingDir = path.join(fakeHome, 'does-not-exist');
  const missRun = runPy({
    prompt: 'ping',
    model: '',
    effort: '',
    sessionId: 'sid-1',
    allowedTools: [],
    disallowedTools: [],
    workDir: missingDir,
    projectName: 'Missing',
    ensureProject: true,
    forceNewSession: true,
    strictSession: true,
  });
  const missJson = readCollabJson(missRun.stdout);
  assert.equal(missJson.error_code, 'STRICT_PROJECT_NOT_FOUND');
  assert.equal(missJson.session_action || missJson.sessionAction, 'project_not_found');
  assert.equal(missJson.ok, false);
  assert.equal(fs.existsSync(missingDir), false);
  assert.equal(fs.existsSync(logPath), false);

  fs.mkdirSync(workDir, { recursive: true });
  const resumeRun = runPy({
    prompt: 'ping',
    model: '',
    effort: '',
    sessionId: 'sid-1',
    allowedTools: [],
    disallowedTools: [],
    workDir,
    projectName: 'Proj',
    ensureProject: true,
    forceNewSession: true,
    strictSession: true,
  });
  const resumeJson = readCollabJson(resumeRun.stdout);
  assert.equal(resumeJson.error_code, 'SESSION_RESUME_FAILED');
  assert.equal(resumeJson.session_action || resumeJson.sessionAction, 'resume_failed');
  assert.equal(resumeJson.ok, false);
  assert.doesNotMatch(String(resumeJson.session_action || ''), /created_fallback/);
  const callsLog = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  assert.equal(callsLog.length, 1);
  assert.match(callsLog[0], /--resume/);
  assert.match(callsLog[0], /sid-1/);

  try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* ignore */ }
  console.log('strictSession guard: ok');
}

function testCleanupEmptyChatProjects() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-empty-chat-'));
  const empty = path.join(root, '-home-dev-work-Godot-WF-E2E-1128');
  const kept = path.join(root, '-home-dev-work-XX');
  const nested = path.join(root, '-home-dev-work-WF-E2E-1128');
  fs.mkdirSync(empty);
  fs.writeFileSync(path.join(empty, 'note.txt'), 'x');
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(kept, 'a.jsonl'), '{}\n');
  fs.writeFileSync(path.join(kept, 'b.jsonl'), '{}\n');
  fs.mkdirSync(path.join(nested, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'sub', 'one.jsonl'), '{}\n');
  const out = collab.cleanupEmptyChatProjects(root);
  assert.equal(out.ok, true);
  assert.equal(fs.existsSync(empty), false);
  assert.equal(fs.existsSync(path.join(kept, 'a.jsonl')), true);
  assert.equal(fs.existsSync(path.join(nested, 'sub', 'one.jsonl')), true);
  assert.deepEqual(out.removed.map((x) => x.name), ['-home-dev-work-Godot-WF-E2E-1128']);
  const keptMap = Object.fromEntries(out.kept.map((x) => [x.name, x.jsonlCount]));
  assert.equal(keptMap['-home-dev-work-XX'], 2);
  assert.equal(keptMap['-home-dev-work-WF-E2E-1128'], 1);
  fs.rmSync(root, { recursive: true, force: true });
  console.log('empty chat project cleanup: ok');
}

async function main() {
  testVerifyCollabAuth();
  testNormalizeClaudeModelArg();
  testNormalizeClaudeEffortArg();
  testResolveAndSanitize();
  testBuildAllowedToolsForMode();
  testResolveRemoteProjectTarget();
  testCleanupEmptyChatProjects();
  testBuildRemoteClaudeCommandProjectFlags();
  testSanitizeCollabClaudeMdBlock();
  await testParseAndExecuteE2E();
  testRemotePythonEnsureAndSessionFallback();
  await testStrictSessionGuard();
  await testSyncCollabClaudeMd();
  await testHttpIsolated();
  console.log('collab-claude-bridge: all ok');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
