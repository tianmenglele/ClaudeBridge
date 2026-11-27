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

const collab = require('../server/collab-claude-bridge');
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

  const user = os.userInfo().username || 'TestUser';
  const drivePrompt = `请打开 C:\\Users\\${user}\\Secret\\file.js 并修改 ${child}`;
  const prepared = collab.prepareSanitizedPrompt(drivePrompt, {
    localProjectDir: child,
    mode: 'discuss',
    roots,
  });
  assert.match(prepared.sanitizedPrompt, /云桥台/);
  assert.match(prepared.sanitizedPrompt, /\/workspace/);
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
  };
  const stdout = `noise\nTAKT_COLLAB_CLAUDE_JSON:${JSON.stringify(payload)}\n`;
  const parsed = collab.parseRemoteClaudeOutput(stdout, '', 0);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.reply.length, 5000);
  assert.equal(parsed.sessionId, sessionNew);
  assert.equal(parsed.model, 'sonnet');
  assert.equal(parsed.durationMs, 1234);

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
      timeoutMs: 20000,
    },
    {
      vpsWizard: {
        loadState: () => ({
          connection: { host: 'example.test', user: 'u', port: 22, authMethod: 'agent' },
          fingerprint: { confirmed: true, sha256: 'local' },
        }),
      },
      sshCreds: { hasUsableSecret: () => true },
      sshExec: mockSshExec,
      getRoots: () => roots,
      probeMcp: async () => ({ up: true, port: 18765 }),
      cfg: { MCP_PORT: 18765, getMcpToken: () => TOKEN },
    }
  ).then((out) => {
    assert.equal(out.ok, true);
    assert.equal(out.reply.length, 5000, 'reply must not be truncated at 4000');
    assert.equal(out.sessionId, sessionNew);
    assert.equal(out.effortArg, 'xhigh');
    assert.equal(out.truncatedByWizard, false);
    assert.match(capturedCmd, /python3 -c/);
    // Outer b64 = python source; inner b64 = JSON payload (sessionId lives there).
    const outer = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(capturedCmd);
    assert.ok(outer, 'remote cmd should embed base64 python');
    const py = Buffer.from(outer[1], 'base64').toString('utf8');
    assert.match(py, /--resume/);
    assert.match(py, /--effort/);
    const inner = /b64decode\('([A-Za-z0-9+/=]+)'\)/.exec(py);
    assert.ok(inner, 'python should embed base64 JSON payload');
    const payloadJson = Buffer.from(inner[1], 'base64').toString('utf8');
    assert.match(payloadJson, /sess-prev-abc/);
    assert.match(payloadJson, /"sessionId":"sess-prev-abc"/);
    assert.match(payloadJson, /"effort":"xhigh"/);
    assert.doesNotMatch(capturedCmd, /runRemoteScript/);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log('parseRemoteClaudeOutput + executeCollabClaude e2e: ok');
  });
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

async function main() {
  testVerifyCollabAuth();
  testNormalizeClaudeModelArg();
  testNormalizeClaudeEffortArg();
  testResolveAndSanitize();
  testBuildAllowedToolsForMode();
  testSanitizeCollabClaudeMdBlock();
  await testParseAndExecuteE2E();
  await testSyncCollabClaudeMd();
  await testHttpIsolated();
  console.log('collab-claude-bridge: all ok');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
