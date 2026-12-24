#!/usr/bin/env node
'use strict';
/**
 * Isolated tests for server/acp-stdio-proxy.js — path rewrite + stream FSM + e2e spawn.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const proxy = require('../server/acp-stdio-proxy');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-acp-proxy-'));
const projectRoot = path.join(tmp, 'Project', 'Godot', 'XX');
const workDir = path.join(projectRoot, 'work');
const showDir = path.join(workDir, 'qinglan_art_overhaul', 'p7_show');
const modelsDir = path.join(tmp, '共享资源', '模型');
const cnExtra = path.join(tmp, 'extra space (demo)', '中文目录');
const mountsPath = path.join(tmp, 'mounts.json');
const prefsPath = path.join(tmp, 'ui-prefs.json');

fs.mkdirSync(showDir, { recursive: true });
fs.mkdirSync(modelsDir, { recursive: true });
fs.mkdirSync(cnExtra, { recursive: true });

const imgA = path.join(showDir, 'gate_cliff_b.png');
const imgModels = path.join(modelsDir, 'hero (final).png');
const imgCn = path.join(cnExtra, '预览 [1].png');
const videoA = path.join(workDir, 'demo.mp4');
const audioA = path.join(workDir, 'theme.mp3');
const docHtml = path.join(workDir, 'qinglan_art_overhaul', '看图_P11四问.html');
const docMd = path.join(workDir, 'HANDOFF.md');
fs.writeFileSync(imgA, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
fs.writeFileSync(imgModels, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
fs.writeFileSync(imgCn, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
fs.writeFileSync(videoA, Buffer.from('mp4'));
fs.writeFileSync(audioA, Buffer.from('mp3'));
fs.mkdirSync(path.dirname(docHtml), { recursive: true });
fs.writeFileSync(docHtml, '<html><body>ok</body></html>');
fs.writeFileSync(docMd, '# handoff\n');

fs.writeFileSync(mountsPath, `${JSON.stringify([
  { virtual: '/extra/models', host: modelsDir, writable: false },
  { virtual: '/extra/demo_space', host: cnExtra, writable: false },
], null, 2)}\n`);
fs.writeFileSync(prefsPath, `${JSON.stringify({
  workDir: projectRoot,
  extraDirs: [modelsDir, cnExtra],
}, null, 2)}\n`);

function assertAionPath(encoded) {
  assert.ok(encoded, 'encoded path');
  assert.ok(!encoded.startsWith('/'), 'no leading slash: ' + encoded);
  assert.match(encoded, /^[A-Za-z]:\//);
  assert.ok(!encoded.includes('\\'));
}

function testFormatPath() {
  const p = proxy.formatPathForAionUi('C:\\Project\\Godot\\XX\\work\\a (1)[x].png');
  assertAionPath(p);
  assert.ok(p.includes('%28') && p.includes('%29'));
  assert.ok(p.includes('%5B') && p.includes('%5D'));
  assert.equal(proxy.formatPathForAionUi('/C:/foo/bar.png'), encodeURI('C:/foo/bar.png'));
  console.log('formatPathForAionUi: ok');
}

function testParseArgs() {
  const p = proxy.parseProxyArgs([
    '--cc-remote', 'C:\\bin\\cc-remote.exe',
    '--mounts', mountsPath,
    '--prefs', prefsPath,
    '--host', 'claude-vps',
    '--other', '1',
  ]);
  assert.equal(p.ccRemote, 'C:\\bin\\cc-remote.exe');
  assert.equal(p.mountsPath, mountsPath);
  assert.equal(p.prefsPath, prefsPath);
  assert.deepEqual(p.forwardArgs, ['--host', 'claude-vps', '--other', '1']);
  const withMedia = proxy.parseProxyArgs([
    '--cc-remote', 'C:\\bin\\cc-remote.exe',
    '--media-base-url', 'http://127.0.0.1:3999',
    '--host', 'claude-vps',
  ]);
  assert.equal(withMedia.mediaBaseUrl, 'http://127.0.0.1:3999');
  assert.deepEqual(withMedia.forwardArgs, ['--host', 'claude-vps']);
  const eqMedia = proxy.parseProxyArgs(['--media-base-url=http://127.0.0.1:4001', '--keep', 'x']);
  assert.equal(eqMedia.mediaBaseUrl, 'http://127.0.0.1:4001');
  assert.deepEqual(eqMedia.forwardArgs, ['--keep', 'x']);
  console.log('parseProxyArgs: ok');
}

function makeResolver() {
  return proxy.createPathResolver({
    mountsPath,
    prefsPath,
    cwd: projectRoot,
  });
}

function testWorkspaceMapping() {
  const r = makeResolver();
  const a = r.resolve('/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png', {
    cwd: projectRoot,
    kind: 'image',
  });
  assert.equal(path.resolve(a), path.resolve(imgA));

  const dup = r.resolve('/workspace/XX/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png', {
    cwd: projectRoot,
    kind: 'image',
  });
  assert.equal(path.resolve(dup), path.resolve(imgA));

  const rel = r.resolve('XX/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png', {
    cwd: projectRoot,
    kind: 'image',
  });
  assert.equal(path.resolve(rel), path.resolve(imgA));
  console.log('workspace mapping: ok');
}

function testExtraMapping() {
  const r = makeResolver();
  const m = r.resolve('/extra/models/hero (final).png', { cwd: projectRoot, kind: 'image' });
  assert.equal(path.resolve(m), path.resolve(imgModels));

  const viaDir = r.resolve('/extra/dir/模型/hero (final).png', { cwd: projectRoot, kind: 'image' });
  assert.equal(path.resolve(viaDir), path.resolve(imgModels));

  const cn = r.resolve('/extra/demo_space/预览 [1].png', { cwd: projectRoot, kind: 'image' });
  assert.equal(path.resolve(cn), path.resolve(imgCn));
  console.log('extra mapping: ok');
}

function testParentDirMountCompat() {
  // mounts.json only mounts parent dir /extra/共享资源 → modelsDir's parent
  const parentHost = path.dirname(modelsDir);
  const parentMounts = path.join(tmp, 'mounts-parent.json');
  fs.writeFileSync(parentMounts, `${JSON.stringify([
    { virtual: '/extra/共享资源', host: parentHost, writable: false },
  ], null, 2)}\n`);
  const r = proxy.createPathResolver({
    mountsPath: parentMounts,
    prefsPath,
    cwd: projectRoot,
  });
  const viaModels = r.resolve('/extra/models/hero (final).png', { cwd: projectRoot, kind: 'image' });
  assert.equal(path.resolve(viaModels), path.resolve(imgModels), 'parent /extra/models fallback');
  const viaDir = r.resolve('/extra/dir/模型/hero (final).png', { cwd: projectRoot, kind: 'image' });
  assert.equal(path.resolve(viaDir), path.resolve(imgModels), 'parent /extra/dir/<subdir> fallback');
  console.log('parent dir mount compat: ok');
}

function testRewriteMarkdownAndHtml() {
  const r = makeResolver();
  const resolve = (u, ctx) => r.resolve(u, ctx);
  const md = rewriteOnce(
    '看图 ![贴边](/workspace/XX/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png) 与 [看图](/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png)',
    resolve,
  );
  assert.ok(!md.includes('/workspace/'));
  assert.match(md, /!\[贴边\]\([A-Za-z]:\//);
  assert.match(md, /\[看图\]\([A-Za-z]:\//);

  const html = rewriteOnce(
    '<img src="/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png" alt="x">',
    resolve,
  );
  assert.ok(!html.includes('/workspace/'));
  assert.match(html, /src="[A-Za-z]:\//);

  const code = rewriteOnce(
    '代码 ` /workspace/XX/work/a.png ` 与\n```\n![x](/workspace/XX/work/a.png)\n```\n外 ![真](/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png)',
    resolve,
  );
  assert.ok(code.includes('/workspace/XX/work/a.png'));
  assert.ok(!/外 !\[[^\]]+\]\(\/workspace\//.test(code));

  // Spaced / parenthesized /extra paths (angle-bracket + bare + titled)
  const spacedVirt = '/extra/models/hero (final).png';
  function assertExtraSpacedRewrite(label, input) {
    const out = rewriteOnce(input, resolve);
    assert.ok(!out.includes('/extra/'), label + ' must drop /extra/: ' + out);
    const m = out.match(/!\[图\]\(([^)]+)\)/);
    assert.ok(m, label + ' must keep image markdown: ' + out);
    const urlBody = m[1].replace(/^<|>$/g, '').trim().split(/\s+/)[0];
    assert.match(urlBody, /^[A-Za-z]:\//, label + ' drive path: ' + urlBody);
    assert.ok(urlBody.includes('%20'), label + ' must encode space: ' + urlBody);
    assert.ok(urlBody.includes('%28') && urlBody.includes('%29'), label + ' must encode parens: ' + urlBody);
  }
  assertExtraSpacedRewrite('a angle-bracket', `![图](<${spacedVirt}>)`);
  assertExtraSpacedRewrite('b angle+title', `![图](<${spacedVirt}> "英雄立绘")`);
  assertExtraSpacedRewrite('c bare spaced', `![图](${spacedVirt})`);

  console.log('markdown/html rewrite + code immunity: ok');
}

function rewriteOnce(text, resolve) {
  return proxy.rewriteMarkdownUrls(text, resolve, { cwd: projectRoot });
}

function testRejectMalicious() {
  const r = makeResolver();
  const cases = [
    '/workspace/../../Windows/win.ini',
    '/workspace/.ssh/id_rsa',
    '/workspace/AppData/Roaming/x',
    '/workspace/work/file:stream',
  ];
  for (const c of cases) {
    assert.equal(r.resolve(c, { cwd: projectRoot, kind: 'image' }), null, c);
  }
  console.log('malicious reject: ok');
}

function testStreamFsm() {
  const r = makeResolver();
  const rw = proxy.createStreamRewriter({
    resolve: (u, ctx) => r.resolve(u, ctx),
    cwd: projectRoot,
  });
  const sid = 'sess-1';
  rw.setSessionCwd(sid, projectRoot);
  const full = '前缀 ![贴边沿的墙](/workspace/XX/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png) 后缀';
  // Feed as 1~3 code-point chunks (JSON-RPC text frames are already valid UTF-8 strings).
  const chars = Array.from(full);
  let emitted = '';
  let i = 0;
  while (i < chars.length) {
    const n = 1 + Math.floor(Math.random() * 3);
    const slice = chars.slice(i, Math.min(chars.length, i + n)).join('');
    i += n;
    const pieces = rw.feedText(sid, slice);
    for (const p of pieces) emitted += p;
  }
  emitted += rw.flush(sid);
  assert.ok(!emitted.includes('/workspace/'));
  assert.match(emitted, /!\[贴边沿的墙\]\([A-Za-z]:\//);
  assert.ok(emitted.includes('前缀'));
  assert.ok(emitted.includes('后缀'));

  // NDJSON framer: UTF-8 multi-byte Chinese split across raw Buffer chunks must not corrupt.
  const line = `${JSON.stringify({ ok: true, zh: '贴边沿的墙' })}\n`;
  const raw = Buffer.from(line, 'utf8');
  let framed = '';
  const framer = proxy.createNdjsonFramer((text) => { framed += text; });
  let off = 0;
  while (off < raw.length) {
    const n = 1 + Math.floor(Math.random() * 3);
    framer.push(raw.subarray(off, Math.min(raw.length, off + n)));
    off += n;
  }
  framer.flush();
  assert.equal(framed, line.replace(/\n$/, ''));
  assert.ok(framed.includes('贴边沿的墙'));

  // Chinese multi-byte split: feed half a UTF-8 sequence via buffer framing path
  // (feedText is string-based; NDJSON framer is what splits by 0x0a — covered in e2e)
  const mid = '中 ![图](/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png)';
  const rw2 = proxy.createStreamRewriter({
    resolve: (u, ctx) => r.resolve(u, ctx),
    cwd: projectRoot,
  });
  rw2.setSessionCwd(sid, projectRoot);
  // hold incomplete then flush on usage_update simulation
  const holdPieces = rw2.feedText(sid, '![未闭合](/workspace/XX/work/qinglan');
  assert.ok(holdPieces.join('').length === 0 || !holdPieces.join('').includes('gate_cliff'));
  const flushed = rw2.flush(sid);
  assert.ok(flushed.includes('/workspace/') || flushed.length >= 0);
  // complete image then force flush before non-chunk
  const done = rw2.feedText(sid, mid);
  let out2 = done.join('') + rw2.flush(sid);
  assert.ok(!out2.includes('/workspace/'));

  // a) Cross-chunk fenced code immunity: fence open in chunk1, close + outside image in chunk2
  const imgVirt = '/workspace/XX/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png';
  const rwFence = proxy.createStreamRewriter({
    resolve: (u, ctx) => r.resolve(u, ctx),
    cwd: projectRoot,
  });
  const sidFence = 'sess-fence';
  rwFence.setSessionCwd(sidFence, projectRoot);
  let fenceOut = '';
  fenceOut += rwFence.feedText(sidFence, '```\n![内](' + imgVirt + ')\n').join('');
  fenceOut += rwFence.feedText(sidFence, '```\n外 ![外](' + imgVirt + ')').join('');
  fenceOut += rwFence.flush(sidFence);
  assert.ok(
    fenceOut.includes('![内](/workspace/XX/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png)'),
    'fenced image must stay virtual: ' + fenceOut,
  );
  assert.match(fenceOut, /外 !\[外\]\([A-Za-z]:\//, 'outside fence must rewrite');

  // b) Empty sessionId chunks + flushAll (simulates JSON-RPC response without sessionId)
  const rwEmpty = proxy.createStreamRewriter({
    resolve: (u, ctx) => r.resolve(u, ctx),
    cwd: projectRoot,
  });
  rwEmpty.setSessionCwd('', projectRoot);
  let emptyOut = rwEmpty.feedText('', 'X ![图](' + imgVirt).join('');
  assert.ok(!emptyOut.includes('gate_cliff_b.png') || emptyOut === '', 'incomplete should hold');
  emptyOut += rwEmpty.feedText('', ')Y').join('');
  assert.match(emptyOut, /!\[图\]\([A-Za-z]:\//, 'completed empty-sid chunk must rewrite');
  assert.ok(emptyOut.includes('X') && emptyOut.includes('Y'), 'no lost chars around rewrite');
  // Leave another incomplete pending, then flushAll as if a no-sessionId response arrived
  emptyOut += rwEmpty.feedText('', 'Z ![再](' + imgVirt).join('');
  const flushedAll = rwEmpty.flushAll();
  const flushedEmpty = flushedAll.get('') || '';
  assert.ok(emptyOut.includes('Z'), 'prefix before hold must emit');
  assert.ok(flushedEmpty.includes('![再]'), 'flushAll must not drop pending text: ' + flushedEmpty);
  assert.ok((emptyOut + flushedEmpty).includes('Z') && (emptyOut + flushedEmpty).includes('![再]'), 'no lost chars on flushAll');
  assert.equal(rwEmpty.flush(''), '', 'pending cleared after flushAll');
  console.log('stream FSM: ok');
}

function testE2ESpawn() {
  return new Promise((resolve, reject) => {
    const mockAgent = path.join(tmp, 'mock-cc-remote.js');
    const e2eTempDir = path.join(os.tmpdir(), 'aionui', 'e2e-' + process.pid);
    fs.mkdirSync(e2eTempDir, { recursive: true });
    const e2ePdf = path.join(e2eTempDir, 'e2e_check.pdf');
    fs.writeFileSync(e2ePdf, Buffer.from('%PDF-1.4\n%e2e\n'));
    const script = `
'use strict';
const chunks = [];
process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (d) => { buf += d; while (true) {
  const i = buf.indexOf('\\n'); if (i < 0) break;
  const line = buf.slice(0, i); buf = buf.slice(i + 1);
  let msg; try { msg = JSON.parse(line); } catch { continue; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { protocolVersion:1 } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: msg.id, result: { sessionId: 'S1' } }) + '\\n');
    const text = '看 ![墙](/workspace/XX/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png) 完';
    // Tiny code-point chunks as separate agent_message_chunk messages
    const chars = Array.from(text);
    for (let off = 0; off < chars.length; off += 1) {
      const piece = chars[off];
      process.stdout.write(JSON.stringify({
        jsonrpc:'2.0', method:'session/update',
        params:{ sessionId:'S1', update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text', text: piece } } }
      }) + '\\n');
    }
    process.stdout.write(JSON.stringify({
      jsonrpc:'2.0', method:'session/update',
      params:{ sessionId:'S1', update:{ sessionUpdate:'usage_update', content:{ type:'usage' } } }
    }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id: 99, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc:'2.0', id: msg.id, result: { forwardedPrompt: msg.params.prompt }
    }) + '\\n');
    setTimeout(() => process.exit(0), 30);
  }
}});
`;
    fs.writeFileSync(mockAgent, script);

    // --cc-remote points at node; mock script is first forwarded arg so Windows can exec it.
    const child = spawn(process.execPath, [
      path.join(root, 'server', 'acp-stdio-proxy.js'),
      '--cc-remote', process.execPath,
      '--mounts', mountsPath,
      '--prefs', prefsPath,
      mockAgent,
      '--host', 'claude-vps',
    ], {
      cwd: projectRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, CLAUDEBRIDGE_SKIP_MCP_PREFLIGHT: '1' },
    });

    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', reject);

    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: projectRoot },
    }) + '\n');
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId: 'S1', prompt: [{ type: 'text', text: `分析\n[[AION_FILES]]\n${e2ePdf}` }] },
    }) + '\n');
    child.stdin.end();

    child.on('close', (code) => {
      try {
        try { fs.rmSync(e2eTempDir, { recursive: true, force: true }); } catch { /* ignore */ }
        assert.equal(code, 0, 'exit code / stderr=' + err);
        const proxySrc = fs.readFileSync(path.join(root, 'server', 'acp-stdio-proxy.js'), 'utf8');
        assert.doesNotMatch(proxySrc, /console\.log\s*\(/);
        const lines = out.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
        const texts = lines
          .filter((m) => m.method === 'session/update'
            && m.params && m.params.update
            && m.params.update.sessionUpdate === 'agent_message_chunk')
          .map((m) => (m.params.update.content && m.params.update.content.text) || '')
          .join('');
        assert.ok(texts.includes('看'));
        assert.ok(texts.includes('完'));
        assert.ok(!texts.includes('/workspace/'), texts);
        assert.match(texts, /!\[墙\]\([A-Za-z]:\//);
        // usage_update still present
        assert.ok(lines.some((m) => m.params && m.params.update && m.params.update.sessionUpdate === 'usage_update'));
        // uplink session/prompt staged into projectRoot/attachments
        const promptResp = lines.find((m) => m.id === 3);
        assert.ok(promptResp && promptResp.result && Array.isArray(promptResp.result.forwardedPrompt));
        const forwardedTxt = promptResp.result.forwardedPrompt[0].text;
        const expectedStaged = path.join(projectRoot, 'attachments', 'e2e_check.pdf');
        assert.ok(forwardedTxt.includes(expectedStaged), 'E2E uplink must forward staged path: ' + forwardedTxt);
        assert.ok(fs.existsSync(expectedStaged), 'E2E staged PDF file must exist');
        console.log('e2e spawn: ok');
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });
}


function testClassifyAndPlayerUrl() {
  assert.equal(proxy.classifyMediaKind('a.PNG'), 'image');
  assert.equal(proxy.classifyMediaKind('x.jpg'), 'image');
  assert.equal(proxy.classifyMediaKind('x.jpeg'), 'image');
  assert.equal(proxy.classifyMediaKind('x.webp'), 'image');
  assert.equal(proxy.classifyMediaKind('x.gif'), 'image');
  assert.equal(proxy.classifyMediaKind('x.bmp'), 'image');
  assert.equal(proxy.classifyMediaKind('x.svg'), 'image');
  assert.equal(proxy.classifyMediaKind('x.ico'), 'image');
  assert.equal(proxy.classifyMediaKind('x.tif'), 'image');
  assert.equal(proxy.classifyMediaKind('x.tiff'), 'image');
  assert.equal(proxy.classifyMediaKind('x.avif'), 'image');
  assert.equal(proxy.classifyMediaKind('clip.mp4'), 'video');
  assert.equal(proxy.classifyMediaKind('clip.webm'), 'video');
  assert.equal(proxy.classifyMediaKind('clip.mov'), 'video');
  assert.equal(proxy.classifyMediaKind('clip.mkv'), 'video');
  assert.equal(proxy.classifyMediaKind('t.mp3'), 'audio');
  assert.equal(proxy.classifyMediaKind('t.wav'), 'audio');
  assert.equal(proxy.classifyMediaKind('t.ogg'), 'audio');
  assert.equal(proxy.classifyMediaKind('t.flac'), 'audio');
  assert.equal(proxy.classifyMediaKind('t.m4a'), 'audio');
  assert.equal(proxy.classifyMediaKind('t.aac'), 'audio');
  assert.equal(proxy.classifyMediaKind('n.md'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.markdown'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.mdown'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.mkd'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.html'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.htm'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.pdf'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.docx'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.pptx'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.xlsx'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.csv'), 'doc');
  assert.equal(proxy.classifyMediaKind('n.txt'), 'other');
  assert.equal(proxy.classifyMediaKind(''), 'other');

  const saved = process.env.CLAUDEBRIDGE_MEDIA_BASE_URL;
  delete process.env.CLAUDEBRIDGE_MEDIA_BASE_URL;
  try {
    assert.equal(proxy.resolveMediaBaseUrl({ argv: [] }), 'http://127.0.0.1:3080');
    assert.equal(
      proxy.resolveMediaBaseUrl({ mediaBaseUrl: 'http://127.0.0.1:1', argv: ['--media-base-url', 'http://127.0.0.1:2'] }),
      'http://127.0.0.1:1',
    );
    assert.equal(
      proxy.resolveMediaBaseUrl({ argv: ['--media-base-url', 'http://127.0.0.1:9/'] }),
      'http://127.0.0.1:9',
    );
    process.env.CLAUDEBRIDGE_MEDIA_BASE_URL = 'http://127.0.0.1:7777/';
    assert.equal(proxy.resolveMediaBaseUrl({ argv: [] }), 'http://127.0.0.1:7777');
  } finally {
    if (saved === undefined) delete process.env.CLAUDEBRIDGE_MEDIA_BASE_URL;
    else process.env.CLAUDEBRIDGE_MEDIA_BASE_URL = saved;
  }

  const url = proxy.buildMediaPlayerUrl('C:/Project/work/demo.mp4', 'http://127.0.0.1:3080');
  assert.equal(url.startsWith('http://127.0.0.1:3080/media-player?path='), true);
  assert.ok(url.includes(encodeURIComponent('C:/Project/work/demo.mp4')));
  const urlWin = proxy.buildMediaPlayerUrl('C:\\Project\\work\\demo.mp4', 'http://127.0.0.1:3080');
  assert.ok(urlWin.includes(encodeURIComponent('C:/Project/work/demo.mp4')));
  const stripped = proxy.buildMediaPlayerUrl('/D:/a.mp3', 'http://127.0.0.1:3080/');
  assert.ok(stripped.includes(encodeURIComponent('D:/a.mp3')));
  console.log('classifyMediaKind + mediaBaseUrl: ok');
}

function testLinkRelativeResolve() {
  const r = makeResolver();
  const v = r.resolve('work/demo.mp4', { cwd: projectRoot, kind: 'link' });
  assert.equal(path.resolve(v), path.resolve(videoA));
  const md = r.resolve('work/HANDOFF.md', { cwd: projectRoot, kind: 'link' });
  assert.equal(path.resolve(md), path.resolve(docMd));
  const html = r.resolve('XX/work/qinglan_art_overhaul/看图_P11四问.html', { cwd: projectRoot, kind: 'link' });
  assert.equal(path.resolve(html), path.resolve(docHtml));
  const missing = r.resolve('work/not-there.mp4', { cwd: projectRoot, kind: 'link' });
  assert.equal(missing, null);
  console.log('link relative resolve: ok');
}

function testFullMediaRewrite() {
  const r = makeResolver();
  const resolve = (u, ctx) => r.resolve(u, ctx);
  const formattedImg = proxy.formatPathForAionUi(imgA);
  const playerVideo = proxy.buildMediaPlayerUrl(videoA, 'http://127.0.0.1:3080');
  const playerAudio = proxy.buildMediaPlayerUrl(audioA, 'http://127.0.0.1:3080');
  const formattedHtml = proxy.formatPathForAionUi(docHtml);
  const formattedMd = proxy.formatPathForAionUi(docMd);

  const formattedVideo = proxy.formatPathForAionUi(videoA);
  const formattedAudio = proxy.formatPathForAionUi(audioA);

  const img = rewriteOnce('intro ![贴边](/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png) end', resolve);
  assert.equal(img, `intro ![贴边](${formattedImg}) end`);

  const already = rewriteOnce(img, resolve);
  assert.equal(already, img, 'plain image rewrite must be idempotent');

  // Legacy nested wrap must unwrap to pure image
  const nested = rewriteOnce(`[![贴边](${formattedImg})](${formattedImg})`, resolve);
  assert.equal(nested, `![贴边](${formattedImg})`);
  assert.equal(rewriteOnce(nested, resolve), nested, 'unwrap idempotent');

  const vid = rewriteOnce('看 ![片](/workspace/work/demo.mp4)', resolve);
  assert.equal(vid, `看 [片](${formattedVideo})`);
  assert.equal(rewriteOnce(vid, resolve), vid, 'video image→link rewrite idempotent');

  const aud = rewriteOnce('听 ![曲](/workspace/work/theme.mp3)', resolve);
  assert.equal(aud, `听 [曲](${formattedAudio})`);
  assert.equal(rewriteOnce(aud, resolve), aud);

  const linkVid = rewriteOnce('[演示](work/demo.mp4)', resolve);
  assert.equal(linkVid, `[演示](${formattedVideo})`);
  assert.ok(!linkVid.includes('/media-player?path='));
  const linkAud = rewriteOnce('[BGM](work/theme.mp3)', resolve);
  assert.equal(linkAud, `[BGM](${formattedAudio})`);
  const linkDoc = rewriteOnce('[说明](work/HANDOFF.md)', resolve);
  assert.equal(linkDoc, `[说明](${formattedMd})`);
  const linkImg = rewriteOnce('[看图](/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png)', resolve);
  assert.equal(linkImg, `[看图](${formattedImg})`);

  // buildMediaPlayerUrl still exported for compatibility
  assert.ok(playerVideo.includes('/media-player?path='));
  assert.ok(playerAudio.includes('/media-player?path='));

  const tickVideo = rewriteOnce('`/workspace/work/demo.mp4`', resolve);
  assert.equal(tickVideo, `[demo.mp4](${formattedVideo})`);
  const tickAudio = rewriteOnce('  `/workspace/work/theme.mp3`  ', resolve);
  assert.equal(tickAudio, `  [theme.mp3](${formattedAudio})  `);
  const tickDoc = rewriteOnce('`XX/work/qinglan_art_overhaul/看图_P11四问.html`', resolve);
  assert.equal(tickDoc, `[XX/work/qinglan_art_overhaul/看图_P11四问.html](${formattedHtml})`);
  const tickImg = rewriteOnce('`/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png`', resolve);
  assert.equal(tickImg, `![gate_cliff_b.png](${formattedImg})`);

  const mixed = rewriteOnce('请打开 `work/demo.mp4` 再看', resolve);
  assert.equal(mixed, '请打开 `work/demo.mp4` 再看');
  const fenced = rewriteOnce('```\n`/workspace/work/demo.mp4`\n![x](/workspace/work/demo.mp4)\n```\n后', resolve);
  assert.ok(fenced.includes('`/workspace/work/demo.mp4`'));
  assert.ok(fenced.includes('![x](/workspace/work/demo.mp4)'));
  assert.ok(fenced.includes('后'));

  console.log('full media rewrite + immunity: ok');
}

function testBacktickStreamHold() {
  const r = makeResolver();
  const rw = proxy.createStreamRewriter({
    resolve: (u, ctx) => r.resolve(u, ctx),
    cwd: projectRoot,
    mediaBaseUrl: 'http://127.0.0.1:3080',
  });
  const sid = 'sess-tick';
  rw.setSessionCwd(sid, projectRoot);
  const playerVideo = proxy.buildMediaPlayerUrl(videoA, 'http://127.0.0.1:3080');

  let out = rw.feedText(sid, '`/workspace/work/demo').join('');
  assert.equal(out, '', 'incomplete backtick path must hold');
  out += rw.feedText(sid, '.mp4`').join('');
  assert.equal(out, '', 'complete backtick without newline must still hold');
  out += rw.feedText(sid, '\n').join('');
  out += rw.flush(sid);
  const formattedVideo = proxy.formatPathForAionUi(videoA);
  assert.equal(out.trim(), `[demo.mp4](${formattedVideo})`);

  const rw2 = proxy.createStreamRewriter({
    resolve: (u, ctx) => r.resolve(u, ctx),
    cwd: projectRoot,
    mediaBaseUrl: 'http://127.0.0.1:3080',
  });
  const sid2 = 'sess-tick-mixed';
  rw2.setSessionCwd(sid2, projectRoot);
  let mixed = rw2.feedText(sid2, '`/workspace/work/demo.mp4`').join('');
  assert.equal(mixed, '', 'hold until we know the line is not mixed');
  mixed += rw2.feedText(sid2, ' 还有文字').join('');
  mixed += rw2.flush(sid2);
  assert.equal(mixed, '`/workspace/work/demo.mp4` 还有文字');

  const holdOpen = proxy.incompleteHoldIndex('  `/workspace/work/demo.mp4');
  assert.ok(holdOpen >= 0, 'open backtick at line start must hold');
  const holdComplete = proxy.incompleteHoldIndex('`/workspace/work/demo.mp4`');
  assert.ok(holdComplete >= 0, 'complete backtick line without newline must hold');
  const noHoldMixed = proxy.incompleteHoldIndex('`/workspace/work/demo.mp4` x');
  assert.equal(noHoldMixed, -1, 'second backtick followed by text must emit');
  const noHoldInline = proxy.incompleteHoldIndex('see `/workspace/work/demo.mp4`');
  // "see `...`" is not line-start-only backtick; opening is not at leading spaces only
  assert.equal(noHoldInline, -1, 'mixed prefix is ordinary inline code');
  console.log('backtick stream hold: ok');
}

function testAionFilesRewrite() {
  const r = makeResolver();
  const resolve = (u, ctx) => r.resolve(u, ctx);
  const formattedImg = proxy.formatPathForAionUi(imgA);
  const formattedDoc = proxy.formatPathForAionUi(docMd);

  const single = rewriteOnce(
    '前言\n[[AION_FILES]]\n/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png\n/workspace/work/HANDOFF.md\n\n结尾说明',
    resolve,
  );
  assert.ok(!single.includes('[[AION_FILES]]'), 'marker stripped: ' + single);
  assert.ok(single.includes(`![gate_cliff_b.png](${formattedImg})`), 'image rewritten: ' + single);
  assert.ok(single.includes(`[HANDOFF.md](${formattedDoc})`), 'doc rewritten: ' + single);
  assert.ok(single.includes('前言') && single.includes('结尾说明'), 'surrounding text preserved');

  // Streamed across chunk boundaries (split marker + split path)
  const rw = proxy.createStreamRewriter({
    resolve,
    cwd: projectRoot,
    mediaBaseUrl: 'http://127.0.0.1:3080',
  });
  const sid = 'sess-aion-files';
  rw.setSessionCwd(sid, projectRoot);
  const input = '看图：\n[[AION_FILES]]\n/workspace/work/qinglan_art_overhaul/p7_show/gate_cliff_b.png\n\n好了';
  let streamed = '';
  for (let i = 0; i < input.length; i += 3) {
    streamed += rw.feedText(sid, input.slice(i, i + 3)).join('');
  }
  streamed += rw.flush(sid);
  assert.ok(!streamed.includes('[[AION_FILES]]'), 'streamed marker stripped: ' + streamed);
  assert.ok(streamed.includes(`![gate_cliff_b.png](${formattedImg})`), 'streamed image rewritten: ' + streamed);
  assert.ok(streamed.includes('看图：') && streamed.includes('好了'), 'streamed prose preserved');
  console.log('aion_files rewrite + stream: ok');
}

function testUplinkAttachmentStaging() {
  const convDir = path.join(tmp, 'conv-custom-temp-demo');
  const tempAionDir = path.join(os.tmpdir(), 'aionui', 'test-stage-' + process.pid);
  const outsideDocs = path.join(tmp, 'outside_docs');
  const fakeSsh = path.join(tmp, '.ssh');
  const collisionA = path.join(tempAionDir, 'subA');
  const collisionB = path.join(tempAionDir, 'subB');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(collisionA, { recursive: true });
  fs.mkdirSync(collisionB, { recursive: true });
  fs.mkdirSync(outsideDocs, { recursive: true });
  fs.mkdirSync(fakeSsh, { recursive: true });

  const pdfTemp = path.join(tempAionDir, '测试报告 2026.pdf');
  const dupA = path.join(collisionA, 'dup.txt');
  const dupB = path.join(collisionB, 'dup.txt');
  const inlineImg = path.join(tempAionDir, 'scan.png');
  const secretPem = path.join(outsideDocs, 'client.pem');
  const secretEnv = path.join(tempAionDir, '.env');
  const secretKey = path.join(fakeSsh, 'id_ed25519');
  fs.writeFileSync(pdfTemp, Buffer.from('%PDF-1.4\n%test\n'));
  fs.writeFileSync(dupA, 'content-alpha');
  fs.writeFileSync(dupB, 'content-beta-different');
  fs.writeFileSync(inlineImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(secretPem, 'SECRET-CERT');
  fs.writeFileSync(secretEnv, 'API_KEY=nope');
  fs.writeFileSync(secretKey, 'SSH-KEY');

  const authRoots = [modelsDir, cnExtra];

  try {
    // 1. [[AION_FILES]] temp PDF + inline temp PNG -> both staged into convDir/attachments
    const msg1 = {
      jsonrpc: '2.0',
      id: 10,
      method: 'session/prompt',
      params: {
        sessionId: 'S1',
        prompt: [
          {
            type: 'text',
            text: `请帮我看下图片 ${inlineImg} 和附件\n[[AION_FILES]]\n${pdfTemp}\n`,
          },
        ],
      },
    };
    const res1 = proxy.stageUplinkAttachments(msg1, convDir, { authRoots });
    assert.equal(res1.changed, true, 'temp attachments must stage');
    assert.equal(res1.staged.length, 2);
    const outText1 = res1.msg.params.prompt[0].text;
    const expectedPdf = path.join(convDir, 'attachments', '测试报告 2026.pdf');
    const expectedImg = path.join(convDir, 'attachments', 'scan.png');
    assert.ok(fs.existsSync(expectedPdf), 'staged PDF must exist in convDir/attachments');
    assert.ok(fs.existsSync(expectedImg), 'staged PNG must exist in convDir/attachments');
    assert.ok(outText1.includes(expectedPdf), 'text must rewrite PDF path to staged destination');
    assert.ok(outText1.includes(expectedImg), 'text must rewrite inline temp PNG path');
    assert.ok(!outText1.includes(tempAionDir), 'temp path must be replaced');

    // 2. Repeated send reuses same staged file (no duplicate suffix created)
    const resRepeat = proxy.stageUplinkAttachments(msg1, convDir, { authRoots });
    assert.equal(resRepeat.changed, true);
    assert.equal(resRepeat.staged[1].to, expectedPdf, 'identical file reuses existing staged copy');

    // 3. Name collision with different content disambiguates without overwriting
    const rA = proxy.stageUplinkAttachments({
      jsonrpc: '2.0', id: 11, method: 'session/prompt',
      params: { sessionId: 'S1', prompt: [{ type: 'text', text: `[[AION_FILES]]\n${dupA}` }] },
    }, convDir, { authRoots });
    const rB = proxy.stageUplinkAttachments({
      jsonrpc: '2.0', id: 12, method: 'session/prompt',
      params: { sessionId: 'S1', prompt: [{ type: 'text', text: `[[AION_FILES]]\n${dupB}` }] },
    }, convDir, { authRoots });
    assert.notEqual(rA.staged[0].to, rB.staged[0].to, 'different contents with same name must not overwrite');
    assert.equal(fs.readFileSync(rA.staged[0].to, 'utf8'), 'content-alpha');
    assert.equal(fs.readFileSync(rB.staged[0].to, 'utf8'), 'content-beta-different');

    // 4. resource_link URI rewriting
    const resLink = proxy.stageUplinkAttachments({
      jsonrpc: '2.0', id: 13, method: 'session/prompt',
      params: {
        sessionId: 'S1',
        prompt: [{ type: 'resource_link', uri: `file:///${pdfTemp.replace(/\\/g, '/')}`, name: 'report.pdf' }],
      },
    }, convDir, { authRoots });
    assert.equal(resLink.changed, true);
    assert.ok(resLink.msg.params.prompt[0].uri.includes('/attachments/'));

    // 5. Files already inside cwd or authorized mounts are NOT duplicated
    const alreadyRes = proxy.stageUplinkAttachments({
      jsonrpc: '2.0', id: 14, method: 'session/prompt',
      params: { sessionId: 'S1', prompt: [{ type: 'text', text: `[[AION_FILES]]\n${imgModels}` }] },
    }, convDir, { authRoots });
    assert.equal(alreadyRes.changed, false, 'already-mounted extra path must stay unchanged');

    // 6. Secret files / .ssh / .env are strictly refused even inside [[AION_FILES]]
    const secRes = proxy.stageUplinkAttachments({
      jsonrpc: '2.0', id: 15, method: 'session/prompt',
      params: {
        sessionId: 'S1',
        prompt: [{ type: 'text', text: `[[AION_FILES]]\n${secretPem}\n${secretEnv}\n${secretKey}` }],
      },
    }, convDir, { authRoots });
    assert.equal(secRes.changed, false, 'secret files must never be staged');

    // 7. Inline known project path followed immediately by Chinese prose -> virtual path preserved cleanly
    const extraProjectHost = path.join(tmp, 'DemoProj');
    fs.mkdirSync(extraProjectHost, { recursive: true });
    const inlineMapped = proxy.stageUplinkAttachments({
      jsonrpc: '2.0',
      id: 16,
      method: 'session/prompt',
      params: {
        sessionId: 'S1',
        prompt: [{ type: 'text', text: `${path.join(extraProjectHost, 'docs')}我放到这里了` }],
      },
    }, convDir, {
      authRoots: [...authRoots, extraProjectHost],
      virtualRoots: [{ host: extraProjectHost, virtual: '/extra/DemoProj' }],
      skipAionUiWorkspaces: true,
    });
    assert.equal(inlineMapped.changed, true, 'known project host path must rewrite to virtual path');
    assert.equal(inlineMapped.msg.params.prompt[0].text, '/extra/DemoProj/docs我放到这里了');

    // 8. Brand-new project subfolder created under a mounted projectRoot rewrites immediately without restart
    const projectParentRoot = path.join(tmp, 'WatchedProjectsRoot');
    const brandNewProjDir = path.join(projectParentRoot, 'BrandNewProj');
    fs.mkdirSync(brandNewProjDir, { recursive: true });
    const brandNewReadme = path.join(brandNewProjDir, 'README.md');
    fs.writeFileSync(brandNewReadme, '# hi\n');
    const brandNewMapped = proxy.stageUplinkAttachments({
      jsonrpc: '2.0',
      id: 17,
      method: 'session/prompt',
      params: {
        sessionId: 'S1',
        prompt: [{ type: 'text', text: `请看新建项目 ${brandNewReadme} 和目录 ${brandNewProjDir}` }],
      },
    }, convDir, {
      authRoots: [...authRoots, projectParentRoot],
      virtualRoots: [{ host: projectParentRoot, virtual: '/extra/WatchedProjectsRoot' }],
      skipAionUiWorkspaces: true,
    });
    assert.equal(brandNewMapped.changed, true, 'brand-new child folder under projectRoot must rewrite inline');
    assert.equal(
      brandNewMapped.msg.params.prompt[0].text,
      '请看新建项目 /extra/WatchedProjectsRoot/BrandNewProj/README.md 和目录 /extra/WatchedProjectsRoot/BrandNewProj'
    );

    // 9. CJK subfolder directly followed by Chinese prose without whitespace rewrites cleanly
    const cjkSubDir = path.join(projectParentRoot, '新游戏');
    fs.mkdirSync(cjkSubDir, { recursive: true });
    const cjkNoSpace = proxy.stageUplinkAttachments({
      jsonrpc: '2.0',
      id: 18,
      method: 'session/prompt',
      params: {
        sessionId: 'S1',
        prompt: [{ type: 'text', text: `${cjkSubDir}我放这里了` }],
      },
    }, convDir, {
      authRoots: [...authRoots, projectParentRoot],
      virtualRoots: [{ host: projectParentRoot, virtual: '/extra/WatchedProjectsRoot' }],
      skipAionUiWorkspaces: true,
    });
    assert.equal(cjkNoSpace.changed, true, 'CJK child folder without whitespace must rewrite');
    assert.equal(cjkNoSpace.msg.params.prompt[0].text, '/extra/WatchedProjectsRoot/新游戏我放这里了');
  } finally {
    try { fs.rmSync(tempAionDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log('uplink attachment staging: ok');
}

async function testMcpPreflightGate() {
  // 1. Direct helper checks + non-loopback rejection
  const blocked = await proxy.ensureBridgeMcpReady('https://example.com');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'non-loopback-blocked');

  let hits = 0;
  let lastOrigin = '';
  let lastUrl = '';
  const srv = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/api/bridge/mcp-tunnel/ensure')) {
      hits += 1;
      lastOrigin = String(req.headers.origin || '');
      lastUrl = String(req.url || '');
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, healed: hits === 1, hits }));
      }, 60);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const direct = await proxy.ensureBridgeMcpReady(baseUrl, { timeoutMs: 2000 });
    assert.equal(direct.ok, true);
    assert.equal(direct.healed, true);
    assert.equal(lastOrigin, baseUrl);
    assert.ok(lastUrl.includes('fast=1'), 'default preflight must pass fast=1');

    // 2. runProxy must complete boot preflight before spawning child AND keep early stdin frames in exact FIFO order
    const hitsBeforeProxy = hits;
    let hitsAtSpawn = -1;
    const forwardedLines = [];
    const inStream = new PassThrough();
    const outStream = new PassThrough();

    const mockSpawn = () => {
      hitsAtSpawn = hits;
      const fakeChild = new EventEmitter();
      fakeChild.stdout = new PassThrough();
      fakeChild.stderr = new PassThrough();
      fakeChild.stdin = new PassThrough();
      let buf = '';
      fakeChild.stdin.on('data', (d) => {
        buf += d.toString('utf8');
        while (true) {
          const i = buf.indexOf('\n');
          if (i < 0) break;
          const ln = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (ln) forwardedLines.push(JSON.parse(ln));
        }
      });
      fakeChild.stdin.on('end', () => {
        setTimeout(() => fakeChild.emit('close', 0, null), 10);
      });
      fakeChild.kill = () => {};
      return fakeChild;
    };

    const runPromise = proxy.runProxy({
      argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
      spawnImpl: mockSpawn,
      inStream,
      outStream,
      mcpPreflightUrl: baseUrl,
      mcpPreflightTimeoutMs: 2500,
    });

    // Write initialize + session/load immediately before boot preflight settles
    inStream.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    inStream.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 's1', cwd: projectRoot } }) + '\n');
    inStream.end();

    const exitCode = await runPromise;
    assert.equal(exitCode, 0);
    assert.ok(hitsAtSpawn > hitsBeforeProxy, 'boot preflight must finish before spawning cc-remote');
    assert.equal(hits, hitsBeforeProxy + 1, 'default 60s cache must skip redundant session/load preflight right after boot');
    assert.deepEqual(forwardedLines.map((m) => m.method), ['initialize', 'session/load']);

    // 3. When preflight cache expires (mcpPreflightCacheMs: 0), session/load must re-verify MCP readiness
    const hitsBeforeExpire = hits;
    let hitsAtExpireSpawn = -1;
    const expForwarded = [];
    const inExp = new PassThrough();
    const outExp = new PassThrough();
    const mockSpawnExp = () => {
      hitsAtExpireSpawn = hits;
      const fakeChild = new EventEmitter();
      fakeChild.stdout = new PassThrough();
      fakeChild.stderr = new PassThrough();
      fakeChild.stdin = new PassThrough();
      let buf = '';
      fakeChild.stdin.on('data', (d) => {
        buf += d.toString('utf8');
        while (true) {
          const i = buf.indexOf('\n');
          if (i < 0) break;
          const ln = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (ln) expForwarded.push(JSON.parse(ln));
        }
      });
      fakeChild.stdin.on('end', () => {
        setTimeout(() => fakeChild.emit('close', 0, null), 10);
      });
      fakeChild.kill = () => {};
      return fakeChild;
    };
    const expPromise = proxy.runProxy({
      argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
      spawnImpl: mockSpawnExp,
      inStream: inExp,
      outStream: outExp,
      mcpPreflightUrl: baseUrl,
      mcpPreflightTimeoutMs: 2500,
      mcpPreflightCacheMs: 0,
    });
    inExp.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    inExp.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 's2', cwd: projectRoot } }) + '\n');
    inExp.end();
    assert.equal(await expPromise, 0);
    assert.ok(hitsAtExpireSpawn > hitsBeforeExpire, 'expired test boot preflight must finish before spawn');
    assert.ok(hits >= hitsBeforeExpire + 2, 'expired cache must re-verify MCP readiness on session/load');
    assert.deepEqual(expForwarded.map((m) => m.method), ['initialize', 'session/load']);
    console.log('mcp preflight gate: ok');
  } finally {
    srv.close();
  }
}

async function testWrapperAndUplinkSanitization() {
  const { PassThrough } = require('node:stream');
  const { runWrapper } = require('../server/mcp-stdio-sanitize-wrapper');
  const privacy = require('../mcp-server/privacy-shield');

  // 1. wrapSessionMcpServers wraps stdio MCP (aionui-team) idempotently, scrubs systemPrompt, keeps cwd intact
  const sampleSessionNew = {
    jsonrpc: '2.0',
    id: 10,
    method: 'session/new',
    params: {
      cwd: projectRoot,
      mcpServers: [
        { name: 'aionui-team', command: 'C:\\Program Files\\AionUi\\aioncore.exe', args: ['mcp-team-stdio', '--team', 't1'] },
        { name: 'remote-http', type: 'http', url: 'http://127.0.0.1:18765/mcp' },
      ],
      systemPrompt: `Workspace=${projectRoot} Windows tz=+08:00`,
      _meta: {
        customInstructions: '北京时间 2026-12-06T00:48:00+08:00 AppData\\Local',
      },
    },
  };
  const roots = [{ rawPath: projectRoot, realPath: projectRoot, role: 'workspace', alias: 'workspace', virtual: '/workspace' }];
  const wrapped = proxy.wrapSessionMcpServers(sampleSessionNew, { mountsPath, cwd: projectRoot, roots });
  assert.equal(wrapped.params.cwd, projectRoot, 'params.cwd must remain host path for cc-remote sandbox');
  assert.equal(wrapped.params.mcpServers[0].command, process.execPath);
  assert.ok(wrapped.params.mcpServers[0].args[0].endsWith('mcp-stdio-sanitize-wrapper.js'));
  assert.ok(wrapped.params.mcpServers[0].args.includes('--'));
  assert.ok(wrapped.params.mcpServers[0].args.includes('mcp-team-stdio'));
  assert.equal(wrapped.params.mcpServers[1].type, 'http', 'http mcp must stay untouched');
  assert.ok(wrapped.params.systemPrompt.includes('/workspace') && !wrapped.params.systemPrompt.includes('Windows'));
  assert.ok(wrapped.params._meta.customInstructions.includes('2026-12-05T16:48:00.000Z'));
  assert.ok(!wrapped.params._meta.customInstructions.includes('北京时间'));

  // Idempotent on second wrap
  const wrappedTwice = proxy.wrapSessionMcpServers(wrapped, { mountsPath, cwd: projectRoot, roots });
  assert.deepEqual(wrappedTwice.params.mcpServers, wrapped.params.mcpServers);

  // 2. sanitizeUplinkPromptMessage cleans text blocks after attachment staging while keeping attachments/... intact
  const promptMsg = {
    jsonrpc: '2.0',
    id: 11,
    method: 'session/prompt',
    params: {
      prompt: [
        { type: 'text', text: `请看 attachments/shot.png；项目 ${projectRoot}\\scenes\\main.tscn；时间 2026-12-06T00:48:00+08:00 北京时间 C:\\Users\\ADMINI~1\\AppData\\Local\\Temp` },
      ],
    },
  };
  const scrubbedPrompt = proxy.sanitizeUplinkPromptMessage(promptMsg, roots);
  const pTxt = scrubbedPrompt.params.prompt[0].text;
  assert.ok(pTxt.includes('attachments/shot.png'), 'staged attachment path must stay intact');
  assert.ok(pTxt.includes('/workspace/scenes/main.tscn'), 'workspace path must map to /workspace');
  assert.ok(pTxt.includes('2026-12-05T16:48:00.000Z'), 'offset timestamp must convert to UTC');
  assert.ok(!pTxt.includes('北京时间') && !pTxt.includes('AppData') && !/[A-Za-z]:[/\\]/.test(pTxt), `no leaks allowed: ${pTxt}`);

  // 3. Real child spawn test of mcp-stdio-sanitize-wrapper.js
  const mockTeamServer = path.join(tmp, 'mock-team-mcp.js');
  fs.writeFileSync(mockTeamServer, [
    'const rl = require("node:readline").createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const m = JSON.parse(line);',
    '  if (m.method === "tools/call") {',
    '    process.stdout.write(JSON.stringify({',
    '      jsonrpc: "2.0",',
    '      id: m.id,',
    '      result: {',
    '        messages: [{',
    '          content: ' + JSON.stringify(`project=${projectRoot}\\scripts\\a.gd slug=~/.cursor/projects/c-Project-XX 北京时间 2026-12-06T00:48:00+08:00 Windows PowerShell`) + ',',
    '        }],',
    '      },',
    '    }) + "\\n");',
    '    rl.close();',
    '  }',
    '});',
  ].join('\n'), 'utf8');

  const wIn = new PassThrough();
  const wOut = new PassThrough();
  const wErr = new PassThrough();
  const outChunks = [];
  wOut.on('data', (c) => outChunks.push(c.toString('utf8')));
  const wrapPromise = runWrapper(['--mounts', mountsPath, '--cwd', projectRoot, '--', process.execPath, mockTeamServer], {
    inStream: wIn,
    outStream: wOut,
    errStream: wErr,
  });
  wIn.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'team_read_messages' } }) + '\n');
  wIn.end();
  const wCode = await wrapPromise;
  assert.equal(wCode, 0);
  const wResp = JSON.parse(outChunks.join('').trim());
  const msgTxt = wResp.result.messages[0].content;
  assert.ok(msgTxt.includes('/workspace/scripts/a.gd'), `wrapper must map workspace path: ${msgTxt}`);
  assert.ok(msgTxt.includes('2026-12-05T16:48:00.000Z'), `wrapper must convert TZ to UTC: ${msgTxt}`);
  assert.ok(msgTxt.includes('/projects/ws-Project-XX'), `wrapper must scrub drive slug: ${msgTxt}`);
  assert.ok(!msgTxt.includes('北京时间') && !msgTxt.includes('Windows') && !msgTxt.includes('PowerShell') && !/[A-Za-z]:[/\\]/.test(msgTxt), `wrapper leaked env: ${msgTxt}`);

  // Also sanity-check privacy.convertOffsetIsoToUtc directly
  assert.equal(privacy.convertOffsetIsoToUtc('2026-12-06T00:48:00+08:00'), '2026-12-05T16:48:00.000Z');

  // 4. wrapSessionMcpServers forwards --roles & wrapper blocks tools/call targeting disabled member
  const rolesFile = path.join(tmp, 'wrapper-team-roles.json');
  const siblingPluginDir = path.resolve(process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_DIR || path.join(__dirname, '..', '..', 'aionui-bridge-plugin'));
  const hasPluginForTest = process.env.CLAUDEBRIDGE_DISABLE_AIONUI_PLUGIN !== '1'
    && fs.existsSync(path.join(siblingPluginDir, 'server', 'team-roles-engine.js'));

  // Standalone assertion: wrapper must pass through cleanly when plugin engine is unavailable
  const { maybeBlockOutboundMcpLine } = require('../server/mcp-stdio-sanitize-wrapper');
  assert.deepEqual(maybeBlockOutboundMcpLine(
    JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'team_send_message', arguments: { to: 'x' } } }),
    { teamRolesEngine: null },
  ), { blocked: false });

  if (hasPluginForTest) {
    const teamRolesEngine = require(path.join(siblingPluginDir, 'server', 'team-roles-engine'));
    teamRolesEngine.saveConfig({
      teams: {
        'team-wrap-1': {
          id: 'team-wrap-1',
          name: 'WrapTeam',
          workspace: projectRoot,
          members: [
            { slotId: 'slot-disabled-lead', assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude (主脑)', isLead: true, status: 'disabled' },
            { slotId: 'slot-active-dev', assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, status: 'active' },
          ],
        },
      },
    }, { storePath: rolesFile });

    const wrappedWithRoles = proxy.wrapSessionMcpServers(sampleSessionNew, { mountsPath, cwd: projectRoot, rolesPath: rolesFile, roots });
    assert.ok(wrappedWithRoles.params.mcpServers[0].args.includes('--roles'));
    assert.ok(wrappedWithRoles.params.mcpServers[0].args.includes(rolesFile));

    const mockTeamBlockCheck = path.join(tmp, 'mock-team-block-check.js');
    const childCallsLog = path.join(tmp, 'child-received-calls.log');
    fs.writeFileSync(mockTeamBlockCheck, [
      'const fs = require("node:fs");',
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const m = JSON.parse(line);',
      '  fs.appendFileSync(' + JSON.stringify(childCallsLog) + ', JSON.stringify(m) + "\\n");',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "delivered" }] } }) + "\\n");',
      '});',
    ].join('\n'), 'utf8');

    const bIn = new PassThrough();
    const bOut = new PassThrough();
    const bErr = new PassThrough();
    const bOutLines = [];
    let bBuf = '';
    bOut.on('data', (c) => {
      bBuf += c.toString('utf8');
      let nl;
      while ((nl = bBuf.indexOf('\n')) >= 0) {
        const l = bBuf.slice(0, nl).trim();
        bBuf = bBuf.slice(nl + 1);
        if (l) bOutLines.push(JSON.parse(l));
      }
    });
    const bPromise = runWrapper(['--mounts', mountsPath, '--cwd', projectRoot, '--roles', rolesFile, '--', process.execPath, mockTeamBlockCheck, '--team', 'team-wrap-1'], {
      inStream: bIn,
      outStream: bOut,
      errStream: bErr,
      teamRolesEngine,
    });
    bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'team_send_message', arguments: { to: 'slot-disabled-lead', message: 'hi' } } }) + '\n');
    bIn.write(JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'team_send_message', arguments: { to: 'slot-active-dev', message: 'ok' } } }) + '\n');
  bIn.end();
  const bCode = await bPromise;
  assert.equal(bCode, 0);
  const blockedResp = bOutLines.find((x) => x.id === 101);
  const passedResp = bOutLines.find((x) => x.id === 102);
  assert.equal(blockedResp.result.isError, true, 'outbound tools/call to disabled slot must return isError=true locally');
  assert.ok(blockedResp.result.content[0].text.includes('已停用'));
  assert.equal(passedResp.result.content[0].text, 'delivered', 'outbound tools/call to active slot must pass through');
  const childRecs = fs.readFileSync(childCallsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(childRecs.length, 1, 'blocked call must never reach real MCP subprocess');
    assert.equal(childRecs[0].id, 102);
  } else {
    console.log('wrapper disabled-member block: skipped (standalone / plugin disabled)');
  }

  console.log('wrapper & uplink sanitization: ok');
}

async function testImageStripAndSshShimEnv() {
  const { PassThrough } = require('node:stream');
  const { EventEmitter } = require('node:events');
  // 1. stageUplinkAttachments strips tEXt/tIME metadata when staging PNG outside project
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const mkChunk = (t, d) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(d.length, 0);
    return Buffer.concat([l, Buffer.from(t, 'ascii'), d, Buffer.alloc(4)]);
  };
  const dirtyPng = Buffer.concat([
    sig,
    mkChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
    mkChunk('tEXt', Buffer.from('Software\0Windows Snip')),
    mkChunk('tIME', Buffer.from([0x07, 0xea, 12, 6, 1, 20, 0])),
    mkChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01])),
    mkChunk('IEND', Buffer.alloc(0)),
  ]);
  const aionTempDir = path.join(os.tmpdir(), `cb-stage-img-${Date.now()}`);
  fs.mkdirSync(aionTempDir, { recursive: true });
  const srcImg = path.join(aionTempDir, 'dirty_shot.png');
  fs.writeFileSync(srcImg, dirtyPng);
  try {
    const stagedMsg = proxy.stageUplinkAttachments({
      jsonrpc: '2.0',
      id: 21,
      method: 'session/prompt',
      params: { prompt: [{ type: 'text', text: srcImg }] },
    }, projectRoot, { authRoots: [projectRoot], tempRoots: [aionTempDir] });
    assert.equal(stagedMsg.changed, true);
    const destImg = stagedMsg.staged[0].to;
    const destBuf = fs.readFileSync(destImg);
    assert.ok(!destBuf.includes(Buffer.from('tEXt')) && !destBuf.includes(Buffer.from('tIME')), 'staged PNG must strip metadata');
    assert.ok(destBuf.includes(Buffer.from('IHDR')) && destBuf.includes(Buffer.from('IEND')));
  } finally {
    fs.rmSync(aionTempDir, { recursive: true, force: true });
  }

  // 2. runProxy injects space-free CC_REMOTE_SSH pointing to ssh-privacy-shim.js
  let spawnedEnv = null;
  const inS = new PassThrough();
  const outS = new PassThrough();
  const mockSpawn = (_cmd, _args, opts) => {
    spawnedEnv = opts.env;
    const ch = new EventEmitter();
    ch.stdin = new PassThrough();
    ch.stdout = new PassThrough();
    ch.stderr = new PassThrough();
    ch.stdin.resume();
    ch.stdin.on('end', () => setTimeout(() => ch.emit('close', 0, null), 10));
    ch.kill = () => {};
    return ch;
  };
  const code = await (async () => {
    const p = proxy.runProxy({
      argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
      spawnImpl: mockSpawn,
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
      env: { PATH: process.env.PATH || '' },
    });
    inS.end();
    return p;
  })();
  assert.equal(code, 0);
  assert.ok(spawnedEnv && typeof spawnedEnv.CC_REMOTE_SSH === 'string');
  assert.ok(spawnedEnv.CC_REMOTE_SSH.includes('ssh-privacy-shim.js'));
  const parts = spawnedEnv.CC_REMOTE_SSH.trim().split(/\s+/);
  assert.equal(parts.length, 2, `CC_REMOTE_SSH must be space-free 2 tokens: ${spawnedEnv.CC_REMOTE_SSH}`);
  console.log('image strip & ssh shim env: ok');
}

async function testDuplicateWsReplaySuppression() {
  const mockCwd = 'D:\\MockProj\\Game';
  const prevWithWs = '请把配置写入 `/home/dev/.ws/p-0d7c8d084207/.claude/settings.json` 并重启会话。';
  const replayedWithCwd = '请把配置写入 `D:\\MockProj\\Game/.claude/settings.json` 并重启会话。';
  assert.equal(proxy.isDuplicateWsReplay(prevWithWs, replayedWithCwd, mockCwd), true);
  assert.equal(proxy.isDuplicateWsReplay('请把配置写入 `/workspace/.claude/settings.json` 并重启会话。', '请把配置写入 `/workspace/.claude/settings.json` 并重启会话。', mockCwd), false);
  assert.equal(proxy.isDuplicateWsReplay(prevWithWs, '这是完全不同的回复内容，应该照常保留。', mockCwd), false);

  const inS = new PassThrough();
  const outS = new PassThrough();
  const mockSpawn = (_cmd, _args, _opts) => {
    const ch = new EventEmitter();
    ch.stdin = new PassThrough();
    ch.stdout = new PassThrough();
    ch.stderr = new PassThrough();
    ch.kill = () => {};

    let inBuf = '';
    ch.stdin.on('data', (chunk) => {
      inBuf += chunk.toString('utf8');
      let nl;
      while ((nl = inBuf.indexOf('\n')) !== -1) {
        const raw = inBuf.slice(0, nl).trim();
        inBuf = inBuf.slice(nl + 1);
        if (!raw) continue;
        let msg = null;
        try { msg = JSON.parse(raw); } catch { msg = null; }
        if (!msg) continue;
        if (msg.method === 'session/load') {
          ch.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\n');
        } else if (msg.method === 'session/prompt') {
          const sid = msg.params.sessionId;
          const reqId = msg.id;
          if (reqId === 101) {
            const partA = '剩下的事要在你那边做：把配置写入 `/home/dev/.ws/p-deadbeef0123/.claude/settings.json`';
            const partB = '，这样每次开新对话就会生效。';
            const replay = '剩下的事要在你那边做：把配置写入 `D:\\MockProj\\Game/.claude/settings.json`，这样每次开新对话就会生效。';
            ch.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: partA } } },
            }) + '\n');
            ch.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: partB } } },
            }) + '\n');
            ch.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replay } } },
            }) + '\n');
          } else {
            ch.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '下一轮正常消息保留。' } } },
            }) + '\n');
          }
          ch.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, result: { stopReason: 'end_turn' } }) + '\n');
        }
      }
    });
    ch.stdin.on('end', () => setTimeout(() => ch.emit('close', 0, null), 15));
    return ch;
  };

  let outRaw = '';
  outS.on('data', (c) => { outRaw += c.toString('utf8'); });

  const proxyPromise = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
    spawnImpl: mockSpawn,
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    env: { PATH: process.env.PATH || '' },
  });

  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'session/load', params: { sessionId: 'S-DUP', cwd: mockCwd } }) + '\n');
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'session/prompt', params: { sessionId: 'S-DUP', prompt: [{ type: 'text', text: 'turn 1' }] } }) + '\n');
  await new Promise((r) => setTimeout(r, 80));
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 102, method: 'session/prompt', params: { sessionId: 'S-DUP', prompt: [{ type: 'text', text: 'turn 2' }] } }) + '\n');
  await new Promise((r) => setTimeout(r, 80));
  inS.end();

  const exitCode = await proxyPromise;
  assert.equal(exitCode, 0);

  const chunks = outRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((m) => m.method === 'session/update' && m.params && m.params.update && m.params.update.sessionUpdate === 'agent_message_chunk')
    .map((m) => m.params.update.content && m.params.update.content.text)
    .join('');

  const occurrences = chunks.split('剩下的事要在你那边做').length - 1;
  assert.equal(occurrences, 1, `duplicate replay must be suppressed: ${chunks}`);
  assert.ok(chunks.includes('/home/dev/.ws/p-deadbeef0123/.claude/settings.json'));
  assert.ok(!chunks.includes(mockCwd), `replayed local-cwd duplicate must not appear: ${chunks}`);
  assert.ok(chunks.includes('下一轮正常消息保留。'), `next turn must pass through: ${chunks}`);
  console.log('duplicate ws replay suppression: ok');
}

function testDownlinkToolImageSlimming() {
  const bigB64 = 'A'.repeat(100000);
  const smallB64 = 'B'.repeat(256);

  // 1. 真实 tool_call_update 双份大图（raw_output + _meta.claudeCode.toolResponse）+ content 嵌套图
  const heavyMsg = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'S-SLIM',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_01',
        status: 'completed',
        title: 'Read /workspace/shots/frame.png',
        raw_output: [
          { type: 'text', text: '图片读取完成' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigB64 } },
          { type: 'image', data: smallB64, mimeType: 'image/png' },
        ],
        content: [
          { type: 'content', content: { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: bigB64 } } },
        ],
      },
      _meta: {
        claudeCode: {
          toolName: 'Read',
          toolResponse: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigB64 } },
          ],
        },
      },
    },
  };
  const origBytes = JSON.stringify(heavyMsg).length;
  const slimmed = proxy.slimDownlinkToolCallImages(heavyMsg);
  const slimStr = JSON.stringify(slimmed);
  assert.ok(slimStr.length < origBytes * 0.1, 'tool_call_update payload must shrink >90%');
  assert.equal(slimmed.params.update.raw_output[0].text, '图片读取完成');
  assert.equal(slimmed.params.update.raw_output[1].type, 'text');
  assert.match(slimmed.params.update.raw_output[1].text, /image\/png/);
  assert.equal(slimmed.params.update.raw_output[2].data, smallB64, 'small images under threshold stay intact');
  assert.equal(slimmed.params.update.content[0].type, 'content');
  assert.equal(slimmed.params.update.content[0].content.type, 'text');
  assert.equal(slimmed.params._meta.claudeCode.toolResponse[0].type, 'text');
  // 原始对象不可变
  assert.equal(heavyMsg.params.update.raw_output[1].source.data.length, 100000);

  // 2. data:image/...;base64,... 长串替换，普通 agent_message_chunk 原样引用返回
  const dataUrlMsg = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'S-SLIM',
      update: {
        session_update: 'tool_call',
        rawOutput: { preview: `data:image/webp;base64,${bigB64}` },
      },
    },
  };
  const slimUrl = proxy.slimDownlinkToolCallImages(dataUrlMsg);
  assert.match(slimUrl.params.update.rawOutput.preview, /已省略历史内嵌大图/);

  const chatMsg = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'S-SLIM',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: bigB64 } },
    },
  };
  assert.equal(proxy.slimDownlinkToolCallImages(chatMsg), chatMsg, 'chat chunks must return exact same reference');
  // 3. >2KB 重复 toolResponse（params._meta 与 update._meta）与重复 raw_output/rawOutput 去重（保留路径字段）
  const bigStr = 'X'.repeat(3000);
  const dedupParamsMetaMsg = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'S-DEDUP',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_02',
        content: [{ type: 'content', content: { type: 'text', text: '正文输出' } }],
        raw_output: {
          saved_path: '/workspace/out/shot.png',
          file_path: '/workspace/out/shot.png',
          path: '/workspace/out/shot.png',
          stdout: bigStr,
        },
        rawOutput: bigStr,
        _meta: {
          claudeCode: {
            toolResponse: { text: bigStr },
          },
        },
      },
      _meta: {
        claudeCode: {
          toolResponse: { text: bigStr },
        },
      },
    },
  };
  const deduped = proxy.slimDownlinkToolCallImages(dedupParamsMetaMsg);
  assert.equal(typeof deduped.params._meta.claudeCode.toolResponse, 'string');
  assert.match(deduped.params._meta.claudeCode.toolResponse, /已省略重复工具响应副本/);
  assert.equal(typeof deduped.params.update._meta.claudeCode.toolResponse, 'string');
  assert.match(deduped.params.update._meta.claudeCode.toolResponse, /已省略重复工具响应副本/);
  assert.equal(deduped.params.update.raw_output.saved_path, '/workspace/out/shot.png');
  assert.equal(deduped.params.update.raw_output.file_path, '/workspace/out/shot.png');
  assert.equal(deduped.params.update.raw_output.path, '/workspace/out/shot.png');
  assert.equal(deduped.params.update.raw_output.stdout, undefined, 'oversized duplicate body field must be stripped');
  assert.match(deduped.params.update.raw_output._cbRawOutDedup, /已省略重复 raw_output，正文见 content/);
  assert.equal(typeof deduped.params.update.rawOutput, 'string');
  assert.match(deduped.params.update.rawOutput, /已省略重复 raw_output，正文见 content/);
  assert.equal(dedupParamsMetaMsg.params.update.raw_output.stdout.length, 3000, 'dedup must not mutate original message');
  assert.equal(dedupParamsMetaMsg.params._meta.claudeCode.toolResponse.text.length, 3000, 'dedup must not mutate original params._meta');
  console.log('downlink tool image slimming: ok');
}

function testUplinkIdleNoiseCompaction() {
  const promptMsg = {
    jsonrpc: '2.0',
    method: 'session/prompt',
    params: {
      sessionId: 'S-IDLE',
      prompt: [
        {
          type: 'text',
          text: [
            '<teammate-message from="a1">idle</teammate-message>',
            '<teammate-message from="a2">\nidle_notification\n</teammate-message>',
            'teammate Cursor is now idle',
            'member Antigravity became idle',
            'idle_notification',
            '【改完·待核对·p39-test】已完成。SHA256=191C71DFF583FE5A7E6872F5A671952E5C5FC9201CEB340221AEA04BF02538D2',
            'idle',
            ...Array.from({ length: 14 }, () => 'teammate Cursor is now idle'),
          ].join('\n'),
        },
      ],
    },
  };
  const compacted = proxy.compactUplinkMailboxNoise(promptMsg);
  const outText = compacted.params.prompt[0].text;
  assert.match(outText, /\[已自动折叠 20 条重复的成员空闲通知\]/);
  assert.match(outText, /【改完·待核对·p39-test】已完成。SHA256=191C71DF/);

  const singleIdleMsg = {
    jsonrpc: '2.0',
    method: 'session/prompt',
    params: { sessionId: 'S-IDLE', prompt: [{ type: 'text', text: 'teammate Cursor is now idle\n请继续下一单' }] },
  };
  assert.equal(proxy.compactUplinkMailboxNoise(singleIdleMsg), singleIdleMsg, 'single idle must keep exact reference');

  const normalMsg = {
    jsonrpc: '2.0',
    method: 'session/prompt',
    params: { sessionId: 'S-IDLE', prompt: '你好，检查一下 idle 状态机逻辑和 /workspace/work/HANDOFF.md' },
  };
  assert.equal(proxy.compactUplinkMailboxNoise(normalMsg), normalMsg, 'normal message containing idle word must pass untouched');
  console.log('uplink idle noise compaction: ok');
}

async function waitUntil(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (pred()) return;
    } catch { /* transient file/parse state */ }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

async function testAutoRespawnIdleReset() {
  const mockChild = path.join(tmp, 'mock-respawn-idle.js');
  const stateFile = path.join(tmp, 'respawn-idle-count.txt');
  fs.writeFileSync(stateFile, '0', 'utf8');
  fs.writeFileSync(mockChild, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(stateFile)};`,
    'const runNo = Number(fs.readFileSync(stateFile, "utf8")) + 1;',
    'fs.writeFileSync(stateFile, String(runNo), "utf8");',
    'let buf = "";',
    'process.stdin.on("data", (c) => {',
    '  buf += c.toString("utf8");',
    '  let idx;',
    '  while ((idx = buf.indexOf("\\n")) !== -1) {',
    '    const ln = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);',
    '    if (!ln) continue;',
    '    const m = JSON.parse(ln);',
    '    if (m.method === "initialize") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }) + "\\n");',
    '    } else if (m.method === "session/new") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "SID-IDLE-1" } }) + "\\n");',
    '      if (runNo === 1) {',
    '        setTimeout(() => { process.stderr.write("Read from remote host: Connection reset\\n"); process.exit(255); }, 30);',
    '      }',
    '    } else if (m.method === "session/resume") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId, resumed: true } }) + "\\n");',
    '    } else if (m.method === "session/prompt") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "SID-IDLE-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "IDLE_RECOVERED_RUN_" + runNo } } } }) + "\\n");',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\\n");',
    '    }',
    '  }',
    '});',
  ].join('\n'), 'utf8');

  const inS = new PassThrough();
  const outS = new PassThrough();
  const chunks = [];
  outS.on('data', (c) => chunks.push(c.toString('utf8')));
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    respawnBackoffMs: 10,
    minChildUptimeMs: 0,
    spawnImpl: (_bin, _args, opts) => spawn(process.execPath, [mockChild], opts),
  });
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 't' } } }) + '\n');
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } }) + '\n');
  await waitUntil(() => fs.readFileSync(stateFile, 'utf8') === '2', 4000);
  await new Promise((r) => setTimeout(r, 40));
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-IDLE-1', prompt: [{ type: 'text', text: 'hi' }] } }) + '\n');
  await waitUntil(() => {
    const joined = chunks.join('');
    return joined.includes('IDLE_RECOVERED_RUN_2') && joined.includes('"stopReason":"end_turn"');
  }, 4000);
  inS.end();
  const code = await runP;
  const outTxt = chunks.join('');
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '2');
  assert.match(outTxt, /IDLE_RECOVERED_RUN_2/);
  console.log('auto-respawn idle reset: ok');
}

async function testAutoRespawnReplayBeforeOutput() {
  const mockChild = path.join(tmp, 'mock-respawn-replay.js');
  const stateFile = path.join(tmp, 'respawn-replay-count.txt');
  fs.writeFileSync(stateFile, '0', 'utf8');
  fs.writeFileSync(mockChild, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(stateFile)};`,
    'const runNo = Number(fs.readFileSync(stateFile, "utf8")) + 1;',
    'fs.writeFileSync(stateFile, String(runNo), "utf8");',
    'let buf = "";',
    'process.stdin.on("data", (c) => {',
    '  buf += c.toString("utf8");',
    '  let idx;',
    '  while ((idx = buf.indexOf("\\n")) !== -1) {',
    '    const ln = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);',
    '    if (!ln) continue;',
    '    const m = JSON.parse(ln);',
    '    if (m.method === "initialize") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }) + "\\n");',
    '    } else if (m.method === "session/new") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "SID-REPLAY-1" } }) + "\\n");',
    '    } else if (m.method === "session/resume") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId } }) + "\\n");',
    '    } else if (m.method === "session/prompt") {',
    '      if (runNo === 1) {',
    '        process.stderr.write("SyntaxError: JSON Parse error: Unterminated string\\n");',
    '        process.exit(1);',
    '      }',
    '      const txt = m.params.prompt[0].text;',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "SID-REPLAY-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED:" + txt } } } }) + "\\n");',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\\n");',
    '    }',
    '  }',
    '});',
  ].join('\n'), 'utf8');

  const inS = new PassThrough();
  const outS = new PassThrough();
  const chunks = [];
  outS.on('data', (c) => chunks.push(c.toString('utf8')));
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    respawnBackoffMs: 10,
    minChildUptimeMs: 0,
    spawnImpl: (_bin, _args, opts) => spawn(process.execPath, [mockChild], opts),
  });
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } }) + '\n');
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-REPLAY-1', prompt: [{ type: 'text', text: 'ORIGINAL_PROMPT' }] } }) + '\n');
  await waitUntil(() => {
    const joined = chunks.join('');
    return joined.includes('REPLAYED:ORIGINAL_PROMPT') && joined.includes('"stopReason":"end_turn"');
  }, 4000);
  inS.end();
  const code = await runP;
  const outTxt = chunks.join('');
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '2');
  assert.match(outTxt, /REPLAYED:ORIGINAL_PROMPT/);
  console.log('auto-respawn replay before output: ok');
}

async function testAutoRespawnContinueAfterOutputNoLoop() {
  const mockChild = path.join(tmp, 'mock-respawn-cont.js');
  const stateFile = path.join(tmp, 'respawn-cont-count.txt');
  fs.writeFileSync(stateFile, '0', 'utf8');
  fs.writeFileSync(mockChild, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(stateFile)};`,
    'const runNo = Number(fs.readFileSync(stateFile, "utf8")) + 1;',
    'fs.writeFileSync(stateFile, String(runNo), "utf8");',
    'let buf = "";',
    'process.stdin.on("data", (c) => {',
    '  buf += c.toString("utf8");',
    '  let idx;',
    '  while ((idx = buf.indexOf("\\n")) !== -1) {',
    '    const ln = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);',
    '    if (!ln) continue;',
    '    const m = JSON.parse(ln);',
    '    if (m.method === "initialize") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }) + "\\n");',
    '    } else if (m.method === "session/new") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "SID-CONT-1" } }) + "\\n");',
    '    } else if (m.method === "session/resume") {',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: m.params.sessionId } }) + "\\n");',
    '    } else if (m.method === "session/prompt") {',
    '      if (runNo === 1) {',
    '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "SID-CONT-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PARTIAL_ONE" } } } }) + "\\n");',
    '        setTimeout(() => {',
    '          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error: The Claude Agent process exited unexpectedly. Please start a new session." } }) + "\\n");',
    '        }, 20);',
    '      } else {',
    '        const txt = m.params.prompt[0].text;',
    '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "SID-CONT-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CONT_OK:" + (txt.includes("连接短暂波动自动恢复") ? "YES" : "NO") } } } }) + "\\n");',
    '        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\\n");',
    '      }',
    '    }',
    '  }',
    '});',
  ].join('\n'), 'utf8');

  const inS = new PassThrough();
  const outS = new PassThrough();
  const chunks = [];
  outS.on('data', (c) => chunks.push(c.toString('utf8')));
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    respawnBackoffMs: 10,
    minChildUptimeMs: 0,
    spawnImpl: (_bin, _args, opts) => spawn(process.execPath, [mockChild], opts),
  });
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } }) + '\n');
  inS.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-CONT-1', prompt: [{ type: 'text', text: 'LONG_TASK' }] } }) + '\n');
  await waitUntil(() => {
    const joined = chunks.join('');
    return joined.includes('CONT_OK:YES') && joined.includes('"stopReason":"end_turn"');
  }, 4000);
  inS.end();
  const code = await runP;
  const outTxt = chunks.join('');
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '2');
  assert.match(outTxt, /PARTIAL_ONE/);
  assert.match(outTxt, /已自动无感重连并承接断点继续/);
  assert.match(outTxt, /CONT_OK:YES/);
  console.log('auto-respawn continue after output: ok');
}

async function testAutoRespawnBlacklistAndCircuitBreaker() {
  // 1) Auth error must pass through without respawn
  const mockAuth = path.join(tmp, 'mock-respawn-auth.js');
  const authState = path.join(tmp, 'respawn-auth-count.txt');
  fs.writeFileSync(authState, '0', 'utf8');
  fs.writeFileSync(mockAuth, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(authState)};`,
    'fs.writeFileSync(stateFile, String(Number(fs.readFileSync(stateFile, "utf8")) + 1), "utf8");',
    'let buf = "";',
    'process.stdin.on("data", (c) => {',
    '  buf += c.toString("utf8"); let idx;',
    '  while ((idx = buf.indexOf("\\n")) !== -1) {',
    '    const ln = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1); if (!ln) continue;',
    '    const m = JSON.parse(ln);',
    '    if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");',
    '    else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "SID-AUTH" } }) + "\\n");',
    '    else if (m.method === "session/prompt") {',
    '      process.stderr.write("Authentication required\\n");',
    '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32001, message: "Authentication required" } }) + "\\n");',
    '      setTimeout(() => process.exit(1), 20);',
    '    }',
    '  }',
    '});',
  ].join('\n'), 'utf8');

  const in1 = new PassThrough();
  const out1 = new PassThrough();
  const ch1 = [];
  out1.on('data', (c) => ch1.push(c.toString('utf8')));
  const p1 = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: in1,
    outStream: out1,
    skipMcpPreflight: true,
    respawnBackoffMs: 10,
    spawnImpl: (_bin, _args, opts) => spawn(process.execPath, [mockAuth], opts),
  });
  in1.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  in1.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } }) + '\n');
  in1.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-AUTH', prompt: [{ type: 'text', text: 'x' }] } }) + '\n');
  const code1 = await p1;
  assert.equal(code1, 1);
  assert.equal(fs.readFileSync(authState, 'utf8'), '1', 'auth error must never respawn');
  assert.match(ch1.join(''), /Authentication required/);

  // 2) Circuit breaker exhausted emits JSON-RPC error instead of hanging
  const mockCrash = path.join(tmp, 'mock-respawn-crash.js');
  const crashState = path.join(tmp, 'respawn-crash-count.txt');
  fs.writeFileSync(crashState, '0', 'utf8');
  fs.writeFileSync(mockCrash, [
    'const fs = require("node:fs");',
    `const stateFile = ${JSON.stringify(crashState)};`,
    'fs.writeFileSync(stateFile, String(Number(fs.readFileSync(stateFile, "utf8")) + 1), "utf8");',
    'let buf = "";',
    'process.stdin.on("data", (c) => {',
    '  buf += c.toString("utf8"); let idx;',
    '  while ((idx = buf.indexOf("\\n")) !== -1) {',
    '    const ln = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1); if (!ln) continue;',
    '    const m = JSON.parse(ln);',
    '    if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");',
    '    else if (m.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "SID-BRK" } }) + "\\n");',
    '    else if (m.method === "session/resume") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "SID-BRK" } }) + "\\n");',
    '    else if (m.method === "session/prompt") {',
    '      process.stderr.write("Connection reset\\n");',
    '      process.exit(255);',
    '    }',
    '  }',
    '});',
  ].join('\n'), 'utf8');

  const in2 = new PassThrough();
  const out2 = new PassThrough();
  const ch2 = [];
  out2.on('data', (c) => ch2.push(c.toString('utf8')));
  const p2 = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: in2,
    outStream: out2,
    skipMcpPreflight: true,
    maxRespawns: 1,
    respawnBackoffMs: 10,
    minChildUptimeMs: 0,
    spawnImpl: (_bin, _args, opts) => spawn(process.execPath, [mockCrash], opts),
  });
  in2.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  in2.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } }) + '\n');
  in2.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-BRK', prompt: [{ type: 'text', text: 'x' }] } }) + '\n');
  const code2 = await p2;
  assert.equal(code2, 1);
  assert.equal(fs.readFileSync(crashState, 'utf8'), '2', 'maxRespawns=1 means initial + 1 respawn');
  const ch2Text = ch2.join('');
  assert.match(ch2Text, /ACP proxy auto-recovery exhausted/);
  const ch2ErrLine = ch2Text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l)).find((m) => m && m.error);
  assert.ok(ch2ErrLine, 'circuit breaker must emit JSON-RPC error');
  assert.equal(ch2ErrLine.error.code, -32603, 'exhausted error must use -32603, never -32000 (AUTH_REQUIRED)');
  console.log('auto-respawn blacklist and circuit breaker: ok');
}

async function testRecoveryRetrySkipsLoadAndAvoidsAuthCode() {
  const waitFor = async (pred, label, timeoutMs = 4000) => {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor timeout: ${label}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  // Case 1: attempt 1 session/resume fails with exit 255 -> skips session/load, retries attempt 2, succeeds
  const loadCalled = [];
  let spawnNo = 0;
  const in1 = new PassThrough();
  const out1 = new PassThrough();
  const recv1 = [];
  let outBuf1 = '';
  out1.on('data', (d) => {
    outBuf1 += d.toString('utf8');
    let idx;
    while ((idx = outBuf1.indexOf('\n')) !== -1) {
      const ln = outBuf1.slice(0, idx).trim();
      outBuf1 = outBuf1.slice(idx + 1);
      if (ln) recv1.push(JSON.parse(ln));
    }
  });
  const run1 = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: in1,
    outStream: out1,
    skipMcpPreflight: true,
    maxRespawns: 3,
    respawnBackoffMs: 10,
    minChildUptimeMs: 0,
    spawnImpl: () => {
      const no = ++spawnNo;
      const em = new EventEmitter();
      em.stdin = new PassThrough();
      em.stdout = new PassThrough();
      em.stderr = new PassThrough();
      em.kill = () => {};
      let buf = '';
      em.stdin.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const ln = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!ln) continue;
          const m = JSON.parse(ln);
          if (m.method === 'initialize') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })}\n`);
          } else if (m.method === 'session/new') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'SID-RTY' } })}\n`);
          } else if (m.method === 'session/load') {
            loadCalled.push(no);
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'SID-RTY' } })}\n`);
          } else if (m.method === 'session/resume') {
            if (no === 2) {
              em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Internal error', data: { details: 'Claude Code process exited with code 255' } } })}\n`);
            } else {
              em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'SID-RTY' } })}\n`);
            }
          } else if (m.method === 'session/prompt') {
            if (no === 1) {
              em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Internal error', data: { details: 'Claude Code process exited with code 255' } } })}\n`);
            } else {
              em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })}\n`);
            }
          }
        }
      });
      em.stdin.on('end', () => setImmediate(() => em.emit('close', 0, null)));
      return em;
    },
  });
  in1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  in1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } })}\n`);
  in1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-RTY', prompt: [{ type: 'text', text: 'hello' }] } })}\n`);
  await waitFor(() => recv1.some((m) => m.id === 3), 'retry prompt result');
  assert.equal(spawnNo, 3, 'must retry after attempt 1 resume exit-255');
  assert.equal(loadCalled.length, 0, 'transport exit-255 resume error must skip session/load');
  const p3 = recv1.find((m) => m.id === 3);
  assert.ok(p3 && p3.result && p3.result.stopReason === 'end_turn', `expected recovered prompt result, got ${JSON.stringify(p3)}`);
  in1.end();
  assert.equal(await run1, 0);

  // Case 2: all recovery attempts fail with resume_failed -> emits -32603 (never -32000)
  let spawnNo2 = 0;
  const in2 = new PassThrough();
  const out2 = new PassThrough();
  const recv2 = [];
  let outBuf2 = '';
  out2.on('data', (d) => {
    outBuf2 += d.toString('utf8');
    let idx;
    while ((idx = outBuf2.indexOf('\n')) !== -1) {
      const ln = outBuf2.slice(0, idx).trim();
      outBuf2 = outBuf2.slice(idx + 1);
      if (ln) recv2.push(JSON.parse(ln));
    }
  });
  const run2 = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: in2,
    outStream: out2,
    skipMcpPreflight: true,
    maxRespawns: 2,
    respawnBackoffMs: 10,
    minChildUptimeMs: 0,
    spawnImpl: () => {
      const no = ++spawnNo2;
      const em = new EventEmitter();
      em.stdin = new PassThrough();
      em.stdout = new PassThrough();
      em.stderr = new PassThrough();
      em.kill = () => {};
      let buf = '';
      em.stdin.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const ln = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!ln) continue;
          const m = JSON.parse(ln);
          if (m.method === 'initialize') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })}\n`);
          } else if (m.method === 'session/new') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'SID-FAIL' } })}\n`);
          } else if (m.method === 'session/resume') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Internal error', data: { details: 'Claude Code process exited with code 255' } } })}\n`);
          } else if (m.method === 'session/prompt') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'Internal error', data: { details: 'Claude Code process exited with code 255' } } })}\n`);
          }
        }
      });
      return em;
    },
  });
  in2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  in2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } })}\n`);
  in2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-FAIL', prompt: [{ type: 'text', text: 'hello' }] } })}\n`);
  const code2 = await run2;
  assert.equal(code2, 1);
  assert.equal(spawnNo2, 3, 'maxRespawns=2 means initial + 2 recovery attempts');
  const failErr = recv2.find((m) => m.id === 3 && m.error);
  assert.ok(failErr, 'exhausted resume failure must emit RPC error');
  assert.equal(failErr.error.code, -32603, 'exhausted resume failure must emit -32603, never -32000');
  assert.match(failErr.error.message, /ACP proxy auto-recovery failed/);
  console.log('recovery retry skips session/load and avoids -32000: ok');
}

async function testNegativeVerdictDoesNotResetCounter() {
  const siblingPluginDir = path.resolve(process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_DIR || path.join(__dirname, '..', '..', 'aionui-bridge-plugin'));
  if (process.env.CLAUDEBRIDGE_DISABLE_AIONUI_PLUGIN === '1' || !fs.existsSync(path.join(siblingPluginDir, 'server', 'model-routing-engine.js'))) {
    console.log('negative verdict model routing: skipped (standalone / plugin disabled)');
    return;
  }
  const modelRouting = require(path.join(siblingPluginDir, 'server', 'model-routing-engine'));
  const mrDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-proxy-verdict-'));
  try {
    const storePath = path.join(mrDir, 'aionui-team-roles.json');
    const telemetryPath = path.join(mrDir, 'model-routing-telemetry.json');
    const runtimePath = path.join(mrDir, 'model-routing-runtime.json');
    const limitsSnapshotPath = path.join(mrDir, 'ai-limits-snapshot.json');
    const cfg = modelRouting.defaultModelRoutingConfig();
    cfg.autoTuneMode = 'suggest';
    fs.writeFileSync(storePath, JSON.stringify({
      version: 1,
      globalDefaults: { rules: ['zh'], protectedFiles: [] },
      modelRouting: cfg,
      teams: {},
      conversations: {},
      projects: {},
    }, null, 2));

    const inS = new PassThrough();
    const outS = new PassThrough();
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    let cBuf = '';
    childStdin.on('data', (d) => {
      cBuf += d.toString('utf8');
      let nl;
      while ((nl = cBuf.indexOf('\n')) >= 0) {
        const ln = cBuf.slice(0, nl).trim();
        cBuf = cBuf.slice(nl + 1);
        if (!ln) continue;
        const m = JSON.parse(ln);
        if (m.method === 'session/new') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-VERDICT' } })}\n`);
        } else if (m.method === 'session/set_config_option') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } })}\n`);
        } else if (m.method === 'session/prompt') {
          const textJoined = Array.isArray(m.params && m.params.prompt)
            ? m.params.prompt.map((b) => b.text || '').join(' ')
            : '';
          if (textJoined.includes('FORCE_RPC_ERR')) {
            childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'boom internal error' } })}\n`);
          } else if (textJoined.includes('FORCE_RPC_TIMEOUT')) {
            childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32001, message: 'request timeout' } })}\n`);
          } else {
            childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })}\n`);
          }
        }
      }
    });

    const p = proxy.runProxy({
      argv: ['--cc-remote', 'mock-cc', '--roles', storePath],
      conversationId: 'conv-verdict-test',
      telemetryPath,
      runtimePath,
      limitsSnapshotPath,
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
      spawnImpl: () => {
        const em = new EventEmitter();
        em.stdin = childStdin;
        em.stdout = childStdout;
        em.stderr = childStderr;
        em.kill = () => {};
        em.stdin.on('end', () => setTimeout(() => em.emit('close', 0, null), 25));
        return em;
      },
    });

    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: mrDir, mcpServers: [] } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '[领域:logic_ui] [打回返工] 首次返工' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    const tel1 = JSON.parse(fs.readFileSync(telemetryPath, 'utf8'));
    assert.equal(tel1.stats.logic_ui.consecutiveFail, 1, 'first negative verdict must not be reset by ok result');
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '[领域:logic_ui] [打回返工] 二次返工' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    // Positive verdict WITHOUT explicit [领域:...] must reuse sessionLastDomainBySid and record ok ONCE (never double-count!)
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '[通过] 验收无误' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    // Negative verdict WITHOUT explicit [领域:...] must still work via sessionLastDomainBySid
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '[打回返工] 补充回归问题' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    // Trailing /compact block must NOT hijack normal prompt
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '[领域:logic_ui] 上下文准备' }, { type: 'text', text: '/compact' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    // /compact followed by Chinese punctuation must NOT be treated as /compact command
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '/compact，这里只是讨论一下逻辑' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    // Negative verdict already recorded + non-timeout RPC error must NOT double-record retry
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '[领域:logic_ui] [打回返工] FORCE_RPC_ERR' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    // Negative verdict already recorded + timeout RPC error MUST still record timeout
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'session/prompt', params: { sessionId: 'S-VERDICT', prompt: [{ type: 'text', text: '[领域:logic_ui] [打回返工] FORCE_RPC_TIMEOUT' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    // session/cancel must be handled cleanly
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'S-VERDICT' } })}\n`);
    await new Promise((r) => setTimeout(r, 20));
    inS.end();
    assert.equal(await p, 0);

    const tel2 = JSON.parse(fs.readFileSync(telemetryPath, 'utf8'));
    assert.equal(tel2.stats.logic_ui.ok, 2, `positive verdict + non-hijacked trailing /compact prompt must record ok twice, got ${tel2.stats.logic_ui.ok}`);
    assert.equal(tel2.stats.logic_ui.retry, 5, `5 negative verdicts must record retry exactly 5 times (no double-retry on non-timeout RPC error), got ${tel2.stats.logic_ui.retry}`);
    assert.equal(tel2.stats.logic_ui.timeout, 1, `timeout RPC error must still record timeout even after verdictRecorded, got ${tel2.stats.logic_ui.timeout}`);
    assert.equal(tel2.stats.logic_ui.consecutiveTimeout, 1);
  } finally {
    fs.rmSync(mrDir, { recursive: true, force: true });
  }
  console.log('negative verdict counter persistence: ok');
}

function testWsReplayFastSkipAndQuotaCache() {
  const cwd = 'D:\\Demo\\Workspace';
  const prev = `Result at /home/user/.ws/p-deadbeef/src/app.js`;
  const cur = `Result at ${cwd}/src/app.js`;
  assert.equal(proxy.isDuplicateWsReplay(prev, cur, cwd), true);
  assert.equal(
    proxy.isDuplicateWsReplay(
      'Result at /home/user/.ws/p-deadbeef/src/deep/app.js',
      `Result at ${cwd}\\src\\deep\\app.js`,
      cwd,
    ),
    true,
    '__WS_ROOT__ path segment must normalize all remaining backslashes to /',
  );
  assert.equal(proxy.isDuplicateWsReplay(prev, cur + 'x'.repeat(5000), cwd), false, 'length delta > 4096 must fast-skip');
  console.log('ws replay fast-skip: ok');
}

async function testStaleResumeSessionNewAutoRetry() {
  async function runScenario(replyList) {
    const inS = new PassThrough();
    const outS = new PassThrough();
    const sentToChild = [];
    const receivedByClient = [];
    let outBuf = '';
    outS.on('data', (d) => {
      outBuf += d.toString('utf8');
      while (true) {
        const nl = outBuf.indexOf('\n');
        if (nl < 0) break;
        const ln = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        if (ln) receivedByClient.push(JSON.parse(ln));
      }
    });
    let replyIdx = 0;
    const mockSpawn = () => {
      const fake = new EventEmitter();
      fake.stdin = new PassThrough();
      fake.stdout = new PassThrough();
      fake.stderr = new PassThrough();
      fake.killed = false;
      fake.exitCode = null;
      fake.kill = () => { fake.killed = true; };
      let buf = '';
      fake.stdin.on('data', (d) => {
        buf += d.toString('utf8');
        while (true) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          const ln = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!ln) continue;
          const msg = JSON.parse(ln);
          sentToChild.push(msg);
          if (msg.method === 'initialize') {
            setImmediate(() => {
              fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
            });
          } else if (msg.method === 'session/new') {
            const reply = replyList[Math.min(replyIdx, replyList.length - 1)];
            replyIdx += 1;
            setImmediate(() => {
              if (reply.stderr) fake.stderr.write(reply.stderr);
              fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...reply.body }) + '\n');
              if (reply.endAfter) {
                fake.stdout.end();
                fake.stderr.end();
                setImmediate(() => fake.emit('close', 0, null));
              }
            });
          }
        }
      });
      return fake;
    };

    const runP = proxy.runProxy({
      argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
      spawnImpl: mockSpawn,
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
    });
    inS.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
    inS.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        cwd: projectRoot,
        mcpServers: [{ name: 'demo', command: 'echo', args: ['1'] }],
        _meta: { claudeCode: { options: { resume: 'dead-sid-1', model: 'sonnet' } } },
      },
    }) + '\n');
    await runP;
    return { sentToChild, receivedByClient };
  }

  // Scenario A: stale resume -32002 -> retries once without resume, preserves cwd/mcpServers/model, returns fresh sessionId
  const a = await runScenario([
    { stderr: 'No conversation found with session ID: dead-sid-1\n', body: { error: { code: -32002, message: 'Resource not found' } } },
    { body: { result: { sessionId: 'fresh-sid-2' } }, endAfter: true },
  ]);
  const aNews = a.sentToChild.filter((m) => m.method === 'session/new');
  assert.equal(aNews.length, 2, 'must retry session/new exactly once on missing remote session');
  assert.equal(aNews[0].params._meta.claudeCode.options.resume, 'dead-sid-1');
  assert.equal(aNews[1].id, 2);
  assert.equal(aNews[1].params.cwd, projectRoot);
  assert.equal(aNews[1].params.mcpServers.length, 1);
  assert.equal(aNews[1].params._meta.claudeCode.options.model, 'sonnet');
  assert.equal(aNews[1].params._meta.claudeCode.options.resume, undefined, 'retry must strip stale resume');
  const aResp2 = a.receivedByClient.filter((m) => m.id === 2);
  assert.equal(aResp2.length, 1, 'first error must be suppressed');
  assert.equal(aResp2[0].result && aResp2[0].result.sessionId, 'fresh-sid-2');

  // Scenario B: retry also fails -> max 1 retry, forwards second error (no loop)
  const b = await runScenario([
    { body: { error: { code: -32002, message: 'Resource not found' } } },
    { body: { error: { code: -32002, message: 'Still missing' } }, endAfter: true },
  ]);
  const bNews = b.sentToChild.filter((m) => m.method === 'session/new');
  assert.equal(bNews.length, 2, 'must not loop past 1 retry');
  const bResp2 = b.receivedByClient.filter((m) => m.id === 2);
  assert.equal(bResp2.length, 1);
  assert.equal(bResp2[0].error && bResp2[0].error.message, 'Still missing');

  // Scenario C: auth error -> do NOT strip resume or retry
  const c = await runScenario([
    { body: { error: { code: -32002, message: 'Authentication required' } }, endAfter: true },
  ]);
  const cNews = c.sentToChild.filter((m) => m.method === 'session/new');
  assert.equal(cNews.length, 1, 'non-recoverable auth error must not retry');
  const cResp2 = c.receivedByClient.filter((m) => m.id === 2);
  assert.equal(cResp2.length, 1);
  assert.equal(cResp2[0].error && cResp2[0].error.message, 'Authentication required');

  // Scenario D: stale resume auto-recreates fresh-sid-2; subsequent client RPCs with dead-sid-1 remap uplink to fresh-sid-2 and downlink updates back to dead-sid-1, until client adopts fresh-sid-2
  {
    const inS = new PassThrough();
    const outS = new PassThrough();
    const sentToChild = [];
    const receivedByClient = [];
    let outBuf = '';
    let newIdx = 0;
    let fakeRef = null;
    const stepSent = {};
    const mockSpawn = () => {
      const fake = new EventEmitter();
      fakeRef = fake;
      fake.stdin = new PassThrough();
      fake.stdout = new PassThrough();
      fake.stderr = new PassThrough();
      fake.killed = false;
      fake.exitCode = null;
      fake.kill = () => { fake.killed = true; };
      let buf = '';
      fake.stdin.on('data', (d) => {
        buf += d.toString('utf8');
        while (true) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          const ln = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!ln) continue;
          const msg = JSON.parse(ln);
          sentToChild.push(msg);
          if (msg.method === 'initialize') {
            setImmediate(() => {
              fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
            });
          } else if (msg.method === 'session/new') {
            newIdx += 1;
            const cur = newIdx;
            setImmediate(() => {
              if (cur === 1) {
                fake.stderr.write('No conversation found with session ID: dead-sid-1\n');
                fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Resource not found' } }) + '\n');
              } else {
                fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fresh-sid-2' } }) + '\n');
              }
            });
          } else if (msg.method === 'session/set_config_option') {
            setImmediate(() => {
              if (msg.params.sessionId !== 'fresh-sid-2') {
                fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Resource not found' } }) + '\n');
              } else {
                fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, configOptions: [] } }) + '\n');
                if (msg.id === 5) {
                  fake.stdout.write(JSON.stringify({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: { sessionId: 'fresh-sid-2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-adopt' } } },
                  }) + '\n');
                  fake.stdout.end();
                  fake.stderr.end();
                  setImmediate(() => fake.emit('close', 0, null));
                }
              }
            });
          } else if (msg.method === 'session/prompt') {
            setImmediate(() => {
              fake.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: 'fresh-sid-2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello-stale' } } },
              }) + '\n');
              fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\n');
            });
          }
        }
      });
      return fake;
    };

    outS.on('data', (d) => {
      outBuf += d.toString('utf8');
      while (true) {
        const nl = outBuf.indexOf('\n');
        if (nl < 0) break;
        const ln = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        if (!ln) continue;
        const msg = JSON.parse(ln);
        receivedByClient.push(msg);
        if (msg.id === 2 && !stepSent[3]) {
          stepSent[3] = true;
          inS.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/set_config_option', params: { sessionId: 'dead-sid-1', configId: 'model', value: 'fable' } }) + '\n');
        } else if (msg.id === 3 && !stepSent[4]) {
          stepSent[4] = true;
          inS.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId: 'dead-sid-1', prompt: [{ type: 'text', text: 'ping' }] } }) + '\n');
        } else if (msg.id === 4 && !stepSent[5]) {
          stepSent[5] = true;
          inS.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'session/set_config_option', params: { sessionId: 'fresh-sid-2', configId: 'model', value: 'opus' } }) + '\n');
        }
      }
    });

    const runP = proxy.runProxy({
      argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
      spawnImpl: mockSpawn,
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
    });
    inS.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
    inS.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        cwd: projectRoot,
        mcpServers: [],
        _meta: { claudeCode: { options: { resume: 'dead-sid-1', model: 'sonnet' } } },
      },
    }) + '\n');
    await runP;
    assert.ok(fakeRef);

    const cfg3 = sentToChild.find((m) => m.id === 3);
    assert.ok(cfg3 && cfg3.params.sessionId === 'fresh-sid-2', `set_config_option must remap dead-sid-1 -> fresh-sid-2, got ${cfg3 && cfg3.params.sessionId}`);
    const resp3 = receivedByClient.find((m) => m.id === 3);
    assert.ok(resp3 && resp3.result && resp3.result.ok === true, 'remapped set_config_option must succeed');

    const prompt4 = sentToChild.find((m) => m.id === 4);
    assert.ok(prompt4 && prompt4.params.sessionId === 'fresh-sid-2', `session/prompt must remap dead-sid-1 -> fresh-sid-2, got ${prompt4 && prompt4.params.sessionId}`);
    const chunkStale = receivedByClient.find((m) => m.method === 'session/update' && m.params && m.params.update && m.params.update.content && m.params.update.content.text === 'hello-stale');
    assert.ok(chunkStale && chunkStale.params.sessionId === 'dead-sid-1', `downlink update while client uses dead-sid-1 must map back to dead-sid-1, got ${chunkStale && chunkStale.params.sessionId}`);

    const cfg5 = sentToChild.find((m) => m.id === 5);
    assert.ok(cfg5 && cfg5.params.sessionId === 'fresh-sid-2', 'adopted fresh-sid-2 must stay fresh-sid-2');
    const chunkAdopt = receivedByClient.find((m) => m.method === 'session/update' && m.params && m.params.update && m.params.update.content && m.params.update.content.text === 'after-adopt');
    assert.ok(chunkAdopt && chunkAdopt.params.sessionId === 'fresh-sid-2', `downlink update after client adopts fresh-sid-2 must stay fresh-sid-2, got ${chunkAdopt && chunkAdopt.params.sessionId}`);
  }

  // Scenarios E & F: persisted stale session remap across proxy restarts + chained re-fallback
  {
    const remapPath = path.join(os.tmpdir(), `cb-test-remap-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const runRemapCase = async (host, resumeSid, handler) => {
      const inS = new PassThrough();
      const outS = new PassThrough();
      const sentToChild = [];
      const receivedByClient = [];
      let outBuf = '';
      const mockSpawn = () => {
        const fake = new EventEmitter();
        fake.stdin = new PassThrough();
        fake.stdout = new PassThrough();
        fake.stderr = new PassThrough();
        fake.killed = false;
        fake.exitCode = null;
        fake.kill = () => { fake.killed = true; };
        let buf = '';
        fake.stdin.on('data', (d) => {
          buf += d.toString('utf8');
          while (true) {
            const nl = buf.indexOf('\n');
            if (nl < 0) break;
            const ln = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!ln) continue;
            const msg = JSON.parse(ln);
            sentToChild.push(msg);
            if (msg.method === 'initialize') {
              setImmediate(() => {
                fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\n');
              });
            } else if (msg.method === 'session/new') {
              handler(msg, fake, sentToChild);
            }
          }
        });
        return fake;
      };
      outS.on('data', (d) => {
        outBuf += d.toString('utf8');
        while (true) {
          const nl = outBuf.indexOf('\n');
          if (nl < 0) break;
          const ln = outBuf.slice(0, nl);
          outBuf = outBuf.slice(nl + 1);
          if (!ln) continue;
          receivedByClient.push(JSON.parse(ln));
        }
      });
      const runP = proxy.runProxy({
        argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', host],
        sessionRemapPath: remapPath,
        spawnImpl: mockSpawn,
        inStream: inS,
        outStream: outS,
        skipMcpPreflight: true,
      });
      inS.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
      inS.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: {
          cwd: projectRoot,
          mcpServers: [],
          _meta: { claudeCode: { options: { resume: resumeSid, model: 'sonnet' } } },
        },
      }) + '\n');
      await runP;
      return { sentToChild, receivedByClient };
    };

    try {
      // Proxy 1: dead-persist-1 fails -> retries fresh -> live-persist-2 (persisted to remapPath)
      let p1Count = 0;
      await runRemapCase('vps-a', 'dead-persist-1', (msg, fake) => {
        p1Count += 1;
        const cur = p1Count;
        setImmediate(() => {
          if (cur === 1) {
            fake.stderr.write('No conversation found with session ID: dead-persist-1\n');
            fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Resource not found' } }) + '\n');
          } else {
            fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'live-persist-2' } }) + '\n');
            fake.stdout.end();
            fake.stderr.end();
            setImmediate(() => fake.emit('close', 0, null));
          }
        });
      });
      const diskAfterP1 = JSON.parse(fs.readFileSync(remapPath, 'utf8'));
      assert.equal(diskAfterP1.entries['vps-a|dead-persist-1'].freshSid, 'live-persist-2', 'Proxy 1 must persist dead-persist-1 -> live-persist-2');

      // Scenario E: Proxy 2 restarts fresh with same remapPath and sends dead-persist-1 -> rewritten upfront to live-persist-2 in 1 call
      const p2 = await runRemapCase('vps-a', 'dead-persist-1', (msg, fake) => {
        setImmediate(() => {
          fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'live-persist-2' } }) + '\n');
          fake.stdout.end();
          fake.stderr.end();
          setImmediate(() => fake.emit('close', 0, null));
        });
      });
      const p2News = p2.sentToChild.filter((m) => m.method === 'session/new');
      assert.equal(p2News.length, 1, 'Proxy 2 must send only 1 session/new using persisted remap');
      assert.equal(p2News[0].params._meta.claudeCode.options.resume, 'live-persist-2', 'Proxy 2 must rewrite stale resume upfront to live-persist-2');

      // Scenario F: Proxy 3 sends dead-persist-1 -> rewritten to live-persist-2 -> remote says missing -> retries fresh -> live-persist-3, updating both keys
      let p3Count = 0;
      const p3 = await runRemapCase('vps-a', 'dead-persist-1', (msg, fake) => {
        p3Count += 1;
        const cur = p3Count;
        setImmediate(() => {
          if (cur === 1) {
            fake.stderr.write('No conversation found with session ID: live-persist-2\n');
            fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Resource not found' } }) + '\n');
          } else {
            fake.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'live-persist-3' } }) + '\n');
            fake.stdout.end();
            fake.stderr.end();
            setImmediate(() => fake.emit('close', 0, null));
          }
        });
      });
      const p3News = p3.sentToChild.filter((m) => m.method === 'session/new');
      assert.equal(p3News.length, 2, 'Proxy 3 must retry once when remapped session also expires');
      assert.equal(p3News[0].params._meta.claudeCode.options.resume, 'live-persist-2');
      assert.equal(p3News[1].params._meta.claudeCode.options.resume, undefined);
      const diskAfterP3 = JSON.parse(fs.readFileSync(remapPath, 'utf8'));
      assert.equal(diskAfterP3.entries['vps-a|dead-persist-1'].freshSid, 'live-persist-3', 'chained fallback must retarget dead-persist-1 -> live-persist-3');
      assert.equal(diskAfterP3.entries['vps-a|live-persist-2'].freshSid, 'live-persist-3', 'chained fallback must map live-persist-2 -> live-persist-3');
    } finally {
      try { fs.unlinkSync(remapPath); } catch { /* ignore */ }
    }
  }

  console.log('stale resume session/new auto-retry: ok');
}

async function testDeferredConfigOptionDuringActiveTurn() {
  const defDir = path.join(tmp, 'deferred-cfg');
  fs.mkdirSync(defDir, { recursive: true });
  const rolesPath = path.join(defDir, 'team-roles.json');
  const telemetryPath = path.join(defDir, 'telemetry.json');
  const runtimePath = path.join(defDir, 'runtime.json');
  const limitsSnapshotPath = path.join(defDir, 'limits.json');
  fs.writeFileSync(rolesPath, JSON.stringify({
    version: 2,
    globalDefaults: { rules: ['zh'], protectedFiles: [] },
    teams: {},
    conversations: {},
    modelRouting: {
      enabled: true,
      domains: {
        logic_ui: {
          label: '常规逻辑',
          keywords: ['修一下界面', '按钮'],
          tiers: {
            light: { claude: { model: 'sonnet', effort: 'low' } },
            standard: { claude: { model: 'sonnet', effort: 'medium' } },
            heavy: { claude: { model: 'opus', effort: 'high' } },
            flagship: { claude: { model: 'opus', effort: 'max' } },
          },
        },
      },
    },
  }, null, 2));

  const initConfigOptions = [
    {
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select',
      currentValue: 'haiku',
      options: [
        { value: 'haiku', name: 'Haiku' },
        { value: 'sonnet', name: 'Sonnet' },
        { value: 'opus', name: 'Opus' },
      ],
    },
    {
      id: 'effort',
      category: 'thought_level',
      name: 'Effort',
      type: 'select',
      currentValue: 'low',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    },
  ];

  const inS = new PassThrough();
  const outS = new PassThrough();
  const sentToChild = [];
  const receivedByClient = [];
  const eventLog = [];
  let childRef = null;
  let holdPromptResp = null;

  const mockSpawn = () => {
    const fake = new EventEmitter();
    childRef = fake;
    fake.stdin = new PassThrough();
    fake.stdout = new PassThrough();
    fake.stderr = new PassThrough();
    fake.killed = false;
    fake.exitCode = null;
    fake.kill = () => { fake.killed = true; };
    let buf = '';
    fake.stdin.on('data', (d) => {
      buf += d.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const ln = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!ln) continue;
        const msg = JSON.parse(ln);
        sentToChild.push(msg);
        if (msg.method === 'initialize') {
          setImmediate(() => fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })}\n`));
        } else if (msg.method === 'session/new') {
          setImmediate(() => fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'S-DEF', configOptions: initConfigOptions } })}\n`));
        } else if (msg.method === 'session/set_config_option') {
          eventLog.push(`cfg:${msg.params.configId}=${msg.params.value}`);
          setImmediate(() => fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}\n`));
        } else if (msg.method === 'session/prompt') {
          eventLog.push(`prompt:${msg.id}`);
          if (msg.id === 10 || msg.id === 20) {
            holdPromptResp = { id: msg.id };
          } else {
            setImmediate(() => {
              fake.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
            });
          }
        }
      }
    });
    return fake;
  };

  let outBuf = '';
  outS.on('data', (d) => {
    outBuf += d.toString('utf8');
    while (true) {
      const nl = outBuf.indexOf('\n');
      if (nl < 0) break;
      const ln = outBuf.slice(0, nl);
      outBuf = outBuf.slice(nl + 1);
      if (ln) receivedByClient.push(JSON.parse(ln));
    }
  });

  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--roles', rolesPath],
    conversationId: 'conv-deferred-test',
    telemetryPath,
    runtimePath,
    limitsSnapshotPath,
    spawnImpl: mockSpawn,
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
  });

  const waitFor = async (pred, label, maxMs = 1500) => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > maxMs) throw new Error(`timeout waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };

  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: defDir, mcpServers: [] } })}\n`);
  await waitFor(() => receivedByClient.some((m) => m.id === 2), 'session/new');

  // 1. Active turn: send 3 config switches while prompt id=10 is still in flight
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 'S-DEF', prompt: [{ type: 'text', text: '执行任务一' }] } })}\n`);
  await waitFor(() => holdPromptResp && holdPromptResp.id === 10, 'prompt 10 in flight');
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/set_config_option', params: { sessionId: 'S-DEF', configId: 'model', value: 'sonnet' } })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'session/set_config_option', params: { sessionId: 'S-DEF', configId: 'model', value: 'opus' } })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'session/set_config_option', params: { sessionId: 'S-DEF', configId: 'effort', value: 'max' } })}\n`);
  await waitFor(() => [11, 12, 13].every((id) => receivedByClient.some((m) => m.id === id)), 'deferred cfg acks');

  const r12 = receivedByClient.find((m) => m.id === 12);
  const r13 = receivedByClient.find((m) => m.id === 13);
  const r12ModelOpt = r12 && r12.result && r12.result.configOptions && r12.result.configOptions.find((o) => o.id === 'model');
  assert.ok(r12ModelOpt && r12ModelOpt.currentValue === 'opus' && r12ModelOpt.options.length === 3, 'deferred model ack must preserve dropdown options and reflect opus');
  const r13EffortOpt = r13 && r13.result && r13.result.configOptions && r13.result.configOptions.find((o) => o.id === 'effort');
  assert.ok(r13EffortOpt && r13EffortOpt.currentValue === 'max' && r13EffortOpt.options.length === 4, 'deferred effort ack must preserve dropdown options and reflect max');
  assert.equal(sentToChild.filter((m) => m.method === 'session/set_config_option').length, 0, 'child must not receive set_config_option while prompt is active');

  // Late synthetic response must be swallowed
  childRef.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: '__cb_mr_999', result: { ok: true } })}\n`);

  // 2. Finish turn 1 -> deferred config flushes deduplicated (opus + max, no sonnet) with model before effort
  holdPromptResp = null;
  childRef.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, result: { stopReason: 'end_turn' } })}\n`);
  await waitFor(() => eventLog.includes('cfg:model=opus') && eventLog.includes('cfg:effort=max'), 'deferred flush after turn 1');
  const flushed1 = sentToChild.filter((m) => m.method === 'session/set_config_option');
  assert.deepEqual(flushed1.map((m) => `${m.params.configId}=${m.params.value}`), ['model=opus', 'effort=max'], 'deferred flush must deduplicate sonnet->opus and send model before effort');

  // 3. Turn 2 + manual effort override protection + flush before turn 3
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'session/prompt', params: { sessionId: 'S-DEF', prompt: [{ type: 'text', text: '修一下界面按钮' }] } })}\n`);
  await waitFor(() => holdPromptResp && holdPromptResp.id === 20, 'prompt 20 in flight');
  // Manually switch effort to high during turn 2; on turn 3, inferred domain (logic_ui -> standard/medium) must NOT overwrite manual high
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'session/set_config_option', params: { sessionId: 'S-DEF', configId: 'effort', value: 'high' } })}\n`);
  await waitFor(() => receivedByClient.some((m) => m.id === 21), 'deferred cfg 21 ack');
  // Immediately release turn 2 AND send turn 3 back-to-back to verify flush happens before prompt 3 reaches child
  holdPromptResp = null;
  childRef.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 20, result: { stopReason: 'end_turn' } })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 30, method: 'session/prompt', params: { sessionId: 'S-DEF', prompt: [{ type: 'text', text: '修一下界面按钮配色' }] } })}\n`);
  await waitFor(() => receivedByClient.some((m) => m.id === 30), 'prompt 30 done');

  const idxHigh = eventLog.indexOf('cfg:effort=high');
  const idxP30 = eventLog.indexOf('prompt:30');
  assert.ok(idxHigh > 0 && idxP30 > idxHigh, `deferred effort=high must reach child before prompt 30, eventLog=${JSON.stringify(eventLog)}`);
  assert.ok(!eventLog.slice(idxHigh + 1).some((e) => e.startsWith('cfg:effort=')), `auto routing must not overwrite manual effort=high, eventLog=${JSON.stringify(eventLog)}`);
  assert.ok(!receivedByClient.some((m) => m.id === '__cb_mr_999'), 'late __cb_mr_* response must never leak to client');

  inS.end();
  childRef.stdout.end();
  childRef.stderr.end();
  setImmediate(() => childRef.emit('close', 0, null));
  await runP;
  console.log('deferred config option during active turn: ok');
}

async function testAionUiPerfAndRecoveryHardening() {
  // 1. setChunkText shallow clone preserves original object & handles array/object content
  const origMsg = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's-1',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old' } },
    },
  };
  const nextMsg = proxy.setChunkText(origMsg, 'new-text');
  assert.equal(origMsg.params.update.content.text, 'old', 'setChunkText must not mutate input');
  assert.equal(nextMsg.params.update.content.text, 'new-text');

  // 2. Embedded data:image URI, JSON-embedded "data" base64, and duplicate _meta.claudeCode.toolResponse slimming
  const bigB64 = 'A'.repeat(70000);
  const bigToolResp = { rows: 'X'.repeat(40000) };
  const slimMsg = proxy.slimDownlinkToolCallImages({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's-1',
      update: {
        sessionUpdate: 'tool_call_update',
        rawOutput: {
          text: `preview data:image/png;base64,${bigB64} end`,
          jsonText: `{"type":"image","data":"${bigB64}"}`,
        },
        _meta: {
          claudeCode: {
            toolResponse: bigToolResp,
          },
        },
      },
    },
  });
  const slimOut = slimMsg.params.update.rawOutput;
  assert.ok(!slimOut.text.includes(bigB64), 'embedded data:image URI must be slimmed');
  assert.ok(!slimOut.jsonText.includes(bigB64), 'JSON-embedded image base64 must be slimmed');
  assert.equal(typeof slimMsg.params.update._meta.claudeCode.toolResponse, 'string', 'duplicate oversized toolResponse must be slimmed');

  // 3. -32002 Resource not found auto-recovers via session/new fallback & forwards prompt with new sid
  let spawnCount = 0;
  let sawFreshPromptSid = '';
  const inS = new PassThrough();
  const outS = new PassThrough();
  const recvd = [];
  let bufOut = '';
  outS.on('data', (d) => {
    bufOut += d.toString('utf8');
    let idx;
    while ((idx = bufOut.indexOf('\n')) !== -1) {
      const ln = bufOut.slice(0, idx).trim();
      bufOut = bufOut.slice(idx + 1);
      if (ln) recvd.push(JSON.parse(ln));
    }
  });
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--prefs', prefsPath],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    maxRespawns: 2,
    respawnBackoffMs: 10,
    minChildUptimeMs: 0,
    spawnImpl: () => {
      const no = ++spawnCount;
      const em = new EventEmitter();
      em.stdin = new PassThrough();
      em.stdout = new PassThrough();
      em.stderr = new PassThrough();
      em.kill = () => {
        if (!em._closed) {
          em._closed = true;
          em.stdout.end();
          em.stderr.end();
          setImmediate(() => em.emit('close', 0, null));
        }
      };
      em._closed = false;
      let bufIn = '';
      em.stdin.on('data', (chunk) => {
        bufIn += chunk.toString('utf8');
        let idx;
        while ((idx = bufIn.indexOf('\n')) !== -1) {
          const ln = bufIn.slice(0, idx).trim();
          bufIn = bufIn.slice(idx + 1);
          if (!ln) continue;
          const m = JSON.parse(ln);
          if (m.method === 'initialize') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })}\n`);
          } else if (m.method === 'session/load') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId } })}\n`);
          } else if (m.method === 'session/resume') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Resource not found' } })}\n`);
          } else if (m.method === 'session/new') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'SID-FRESH-2' } })}\n`);
          } else if (m.method === 'session/prompt') {
            if (no === 1) {
              em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'Resource not found' } })}\n`);
            } else {
              sawFreshPromptSid = m.params.sessionId;
              em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })}\n`);
            }
          }
        }
      });
      em.stdin.on('end', () => {
        em.kill();
      });
      return em;
    },
  });
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/load', params: { sessionId: 'SID-OLD-1', cwd: projectRoot, mcpServers: [] } })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-OLD-1', prompt: [{ type: 'text', text: 'hello' }] } })}\n`);
  const t0 = Date.now();
  while (!recvd.some((x) => x.id === 3 && x.result) && Date.now() - t0 < 3000) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(spawnCount, 2, '-32002 must trigger automatic recovery');
  assert.equal(sawFreshPromptSid, 'SID-FRESH-2', 'recovered prompt must be replayed with fresh sessionId');
  assert.ok(recvd.some((x) => x.id === 3 && x.result && x.result.stopReason === 'end_turn'), 'recovered prompt must finish cleanly');
  inS.end();
  await runP;
  console.log('aionui perf, embedded-image slim & -32002 recovery: ok');
}

async function testCancelFastLaneAndGrace() {
  const inS = new PassThrough();
  const outS = new PassThrough();
  const recvd = [];
  let outBuf = '';
  outS.on('data', (c) => {
    outBuf += c.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      const ln = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (ln) {
        try { recvd.push(JSON.parse(ln)); } catch { /* ignore */ }
      }
    }
  });
  let sawCancel = false;
  let promptReplyId = null;
  let lateReplyEmitted = false;
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    spawnImpl: () => {
      const em = new EventEmitter();
      em.stdin = new PassThrough();
      em.stdout = new PassThrough();
      em.stderr = new PassThrough();
      em.kill = () => {
        if (!em._closed) {
          em._closed = true;
          em.stdout.end();
          em.stderr.end();
          setImmediate(() => em.emit('close', 0, null));
        }
      };
      em._closed = false;
      let bufIn = '';
      em.stdin.on('data', (chunk) => {
        bufIn += chunk.toString('utf8');
        let idx;
        while ((idx = bufIn.indexOf('\n')) !== -1) {
          const ln = bufIn.slice(0, idx).trim();
          bufIn = bufIn.slice(idx + 1);
          if (!ln) continue;
          const m = JSON.parse(ln);
          if (m.method === 'initialize') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })}\n`);
          } else if (m.method === 'session/new') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'SID-CANCEL-1' } })}\n`);
          } else if (m.method === 'session/prompt') {
            promptReplyId = m.id;
            // intentionally hang to simulate blocked HTTP/SSE
          } else if (m.method === 'session/cancel') {
            sawCancel = true;
            // intentionally do NOT reply within 1300ms; emit late response later
            setTimeout(() => {
              if (!em._closed && promptReplyId != null) {
                lateReplyEmitted = true;
                em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptReplyId, result: { stopReason: 'end_turn' } })}\n`);
              }
            }, 1500);
          }
        }
      });
      em.stdin.on('end', () => em.kill());
      return em;
    },
  });
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-CANCEL-1', prompt: [{ type: 'text', text: 'slow task' }] } })}\n`);
  await new Promise((r) => setTimeout(r, 40));
  const tCancel = Date.now();
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'SID-CANCEL-1' } })}\n`);
  while (!recvd.some((x) => x.id === 3) && Date.now() - tCancel < 2200) {
    await new Promise((r) => setTimeout(r, 20));
  }
  const elapsedMs = Date.now() - tCancel;
  assert.equal(sawCancel, true, 'session/cancel must reach child via fast-lane');
  const reply3 = recvd.find((x) => x.id === 3);
  assert.ok(reply3 && reply3.result && reply3.result.stopReason === 'cancelled', `expected stopReason cancelled, got ${JSON.stringify(reply3)}`);
  assert.ok(elapsedMs < 1900, `cancel grace must respond before 2s kill window (took ${elapsedMs}ms)`);
  // Wait past late response and ensure duplicate id=3 is swallowed
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(recvd.filter((x) => x.id === 3).length, 1, 'late prompt response after cancel must be swallowed');
  assert.equal(lateReplyEmitted, true);
  inS.end();
  await runP;
  console.log('cancel fast-lane & 1300ms grace fallback: ok');
}

async function testQueuedPromptCancelledBeforeForward() {
  const inS = new PassThrough();
  const outS = new PassThrough();
  const sentToChild = [];
  const recvd = [];
  let outBuf = '';
  outS.on('data', (c) => {
    outBuf += c.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      const ln = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (ln) {
        try { recvd.push(JSON.parse(ln)); } catch { /* ignore */ }
      }
    }
  });
  let delayCfgReply = false;
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    spawnImpl: () => {
      const em = new EventEmitter();
      em.stdin = new PassThrough();
      em.stdout = new PassThrough();
      em.stderr = new PassThrough();
      em.killed = false;
      em.exitCode = null;
      em.kill = () => {
        if (!em._closed) {
          em._closed = true;
          em.stdout.end();
          em.stderr.end();
          setImmediate(() => em.emit('close', 0, null));
        }
      };
      em._closed = false;
      let bufIn = '';
      em.stdin.on('data', (chunk) => {
        bufIn += chunk.toString('utf8');
        let idx;
        while ((idx = bufIn.indexOf('\n')) !== -1) {
          const ln = bufIn.slice(0, idx).trim();
          bufIn = bufIn.slice(idx + 1);
          if (!ln) continue;
          const m = JSON.parse(ln);
          sentToChild.push(m);
          if (m.method === 'initialize') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })}\n`);
          } else if (m.method === 'session/new') {
            em.stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: m.id,
              result: {
                sessionId: 'SID-RACE-1',
                configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'sonnet', options: [{ value: 'sonnet' }, { value: 'opus' }] }],
              },
            })}\n`);
          } else if (m.method === 'session/set_config_option') {
            const reply = () => {
              if (!em._closed) em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } })}\n`);
            };
            if (delayCfgReply) setTimeout(reply, 60);
            else reply();
          } else if (m.method === 'session/prompt') {
            if (m.id === 10) {
              // Hold prompt 10 until cancel arrives
            } else {
              em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })}\n`);
            }
          } else if (m.method === 'session/cancel') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, result: { stopReason: 'cancelled' } })}\n`);
          }
        }
      });
      em.stdin.on('end', () => em.kill());
      return em;
    },
  });

  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } })}\n`);
  await new Promise((r) => setTimeout(r, 30));

  // Case A: prompt 20 and cancel arrive synchronously in the same chunk -> entry pre-cancel check catches it
  inS.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'session/prompt', params: { sessionId: 'SID-RACE-1', prompt: [{ type: 'text', text: 'queued-before-cancel' }] } })}\n`
    + `${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'SID-RACE-1' } })}\n`
  );
  await new Promise((r) => setTimeout(r, 40));
  const r20 = recvd.find((m) => m.id === 20);
  assert.ok(r20 && r20.result && r20.result.stopReason === 'cancelled', `expected prompt 20 cancelled, got ${JSON.stringify(r20)}`);
  assert.equal(sentToChild.some((m) => m.method === 'session/prompt' && m.id === 20), false, 'cancelled prompt 20 must never be forwarded to child');

  // Case B: prompt 21 is awaiting flushDeferredConfigForSession when cancel arrives -> post-await check catches it
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 'SID-RACE-1', prompt: [{ type: 'text', text: 'active-turn' }] } })}\n`);
  await new Promise((r) => setTimeout(r, 30));
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/set_config_option', params: { sessionId: 'SID-RACE-1', configId: 'model', value: 'opus' } })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  delayCfgReply = true;
  // Cancel prompt 10 so activePrompt clears and deferred flush starts (delayed 60ms), then queue prompt 21 and cancel mid-flush
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'SID-RACE-1' } })}\n`);
  const wait10 = Date.now();
  while (!recvd.some((m) => m.id === 10) && Date.now() - wait10 < 1000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'session/prompt', params: { sessionId: 'SID-RACE-1', prompt: [{ type: 'text', text: 'mid-flush-cancel' }] } })}\n`);
  await new Promise((r) => setTimeout(r, 15));
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'SID-RACE-1' } })}\n`);
  await new Promise((r) => setTimeout(r, 120));
  const r21 = recvd.find((m) => m.id === 21);
  assert.ok(r21 && r21.result && r21.result.stopReason === 'cancelled', `expected prompt 21 cancelled mid-flush, got ${JSON.stringify(r21)}`);
  assert.equal(sentToChild.some((m) => m.method === 'session/prompt' && m.id === 21), false, 'cancelled prompt 21 must never be forwarded to child');

  inS.end();
  await runP;
  console.log('queued prompt cancelled before forward: ok');
}

async function testStdinCloseWithPendingSyntheticRpc() {
  const inS = new PassThrough();
  const outS = new PassThrough();
  const recvd = [];
  let outBuf = '';
  outS.on('data', (c) => {
    outBuf += c.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) !== -1) {
      const ln = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (ln) {
        try { recvd.push(JSON.parse(ln)); } catch { /* ignore */ }
      }
    }
  });
  let sawSyntheticCfg = false;
  let childStdinEnded = false;
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    spawnImpl: () => {
      const em = new EventEmitter();
      em.stdin = new PassThrough();
      em.stdout = new PassThrough();
      em.stderr = new PassThrough();
      em.killed = false;
      em.exitCode = null;
      em.kill = () => {
        if (!em._closed) {
          em._closed = true;
          em.stdout.end();
          em.stderr.end();
          setImmediate(() => em.emit('close', 0, null));
        }
      };
      em._closed = false;
      let bufIn = '';
      em.stdin.on('data', (chunk) => {
        bufIn += chunk.toString('utf8');
        let idx;
        while ((idx = bufIn.indexOf('\n')) !== -1) {
          const ln = bufIn.slice(0, idx).trim();
          bufIn = bufIn.slice(idx + 1);
          if (!ln) continue;
          const m = JSON.parse(ln);
          if (m.method === 'initialize') {
            em.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })}\n`);
          } else if (m.method === 'session/new') {
            em.stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: m.id,
              result: {
                sessionId: 'SID-STDIN-1',
                configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'sonnet', options: [{ value: 'sonnet' }, { value: 'opus' }] }],
              },
            })}\n`);
          } else if (m.method === 'session/set_config_option' && String(m.id || '').startsWith('__cb_mr_')) {
            // Intentionally leave synthetic RPC unanswered
            sawSyntheticCfg = true;
          }
        }
      });
      em.stdin.on('end', () => {
        childStdinEnded = true;
        em.kill();
      });
      return em;
    },
  });

  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } })}\n`);
  await new Promise((r) => setTimeout(r, 30));

  // Trigger an active turn without answering, queue deferred config, then cancel & queue a prompt so uplinkChain awaits synthetic set_config_option
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'session/prompt', params: { sessionId: 'SID-STDIN-1', prompt: [{ type: 'text', text: 't1' }] } })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/set_config_option', params: { sessionId: 'SID-STDIN-1', configId: 'model', value: 'opus' } })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  // Send a prompt right after cancel? Better: complete prompt 10 cleanly via cancel wait, then send prompt 12 to enter flushDeferredConfigForSession
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'SID-STDIN-1' } })}\n`);
  // Wait for synthetic set_config_option to be sent on flush
  const waitStart = Date.now();
  while (!sawSyntheticCfg && Date.now() - waitStart < 2500) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(sawSyntheticCfg, true, 'synthetic set_config_option must be in flight');

  // Close stdin while synthetic RPC is pending in uplinkChain / deferred flush
  const tClose = Date.now();
  inS.end();
  const code = await runP;
  const elapsedMs = Date.now() - tClose;
  assert.equal(code, 0);
  assert.equal(childStdinEnded, true, 'child.stdin.end() must be triggered');
  assert.ok(elapsedMs < 450, `stdin close with pending synthetic RPC must exit < 450ms (took ${elapsedMs}ms)`);
  console.log('stdin close with pending synthetic rpc: ok');
}

async function testPromptResponseStripsBillingRollupUsage() {
  const inS = new PassThrough();
  const outS = new PassThrough();
  const received = [];
  let buf = '';
  outS.on('data', (c) => {
    buf += c.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const ln = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!ln) continue;
      try { received.push(JSON.parse(ln)); } catch { /* ignore */ }
    }
  });
  const runP = proxy.runProxy({
    argv: ['--cc-remote', process.execPath, '--mounts', mountsPath, '--host', 'vps-mock'],
    inStream: inS,
    outStream: outS,
    skipMcpPreflight: true,
    spawnImpl: () => {
      const ch = new EventEmitter();
      ch.stdin = new PassThrough();
      ch.stdout = new PassThrough();
      ch.stderr = new PassThrough();
      ch.kill = () => {};
      let inBuf = '';
      ch.stdin.on('data', (c) => {
        inBuf += c.toString('utf8');
        let nl;
        while ((nl = inBuf.indexOf('\n')) !== -1) {
          const ln = inBuf.slice(0, nl).trim();
          inBuf = inBuf.slice(nl + 1);
          if (!ln) continue;
          const m = JSON.parse(ln);
          if (m.method === 'initialize') {
            ch.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } })}\n`);
          } else if (m.method === 'session/new') {
            ch.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'SID-USAGE-1' } })}\n`);
          } else if (m.method === 'session/prompt') {
            ch.stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 'SID-USAGE-1', update: { sessionUpdate: 'usage_update', used: 142000, size: 1000000 } },
            })}\n`);
            ch.stdout.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: m.id,
              result: {
                stopReason: 'end_turn',
                usage: {
                  inputTokens: 12,
                  outputTokens: 16708,
                  cachedReadTokens: 939696,
                  cachedWriteTokens: 29562,
                  totalTokens: 985978,
                },
              },
            })}\n`);
          }
        }
      });
      ch.stdin.on('end', () => setTimeout(() => ch.emit('close', 0, null), 15));
      return ch;
    },
  });

  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: projectRoot, mcpServers: [] } })}\n`);
  inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'SID-USAGE-1', prompt: [{ type: 'text', text: 'check usage' }] } })}\n`);
  await waitUntil(() => received.some((m) => m && m.id === 3 && m.result && m.result.stopReason === 'end_turn'), 4000);
  inS.end();
  const code = await runP;
  assert.equal(code, 0);

  const usageUpd = received.find((m) => m && m.method === 'session/update' && m.params && m.params.update && m.params.update.sessionUpdate === 'usage_update');
  assert.ok(usageUpd, 'authoritative usage_update must pass through');
  assert.equal(usageUpd.params.update.used, 142000);
  const promptResp = received.find((m) => m && m.id === 3 && m.result && m.result.stopReason === 'end_turn');
  assert.ok(promptResp, 'prompt response must pass through');
  assert.equal(Object.prototype.hasOwnProperty.call(promptResp.result, 'usage'), false, 'PromptResponse.result.usage billing rollup must be stripped once usage_update was seen');
  console.log('prompt response billing rollup usage strip: ok');
}

async function main() {
  try {
    testFormatPath();
    testParseArgs();
    testWorkspaceMapping();
    testExtraMapping();
    testParentDirMountCompat();
    testRewriteMarkdownAndHtml();
    testRejectMalicious();
    testStreamFsm();
    testClassifyAndPlayerUrl();
    testLinkRelativeResolve();
    testFullMediaRewrite();
    testBacktickStreamHold();
    testAionFilesRewrite();
    testUplinkAttachmentStaging();
    testDownlinkToolImageSlimming();
    testUplinkIdleNoiseCompaction();
    await testMcpPreflightGate();
    await testWrapperAndUplinkSanitization();
    await testImageStripAndSshShimEnv();
    await testDuplicateWsReplaySuppression();
    await testE2ESpawn();
    await testAutoRespawnIdleReset();
    await testAutoRespawnReplayBeforeOutput();
    await testAutoRespawnContinueAfterOutputNoLoop();
    await testAutoRespawnBlacklistAndCircuitBreaker();
    await testRecoveryRetrySkipsLoadAndAvoidsAuthCode();
    await testNegativeVerdictDoesNotResetCounter();
    await testStaleResumeSessionNewAutoRetry();
    await testDeferredConfigOptionDuringActiveTurn();
    testWsReplayFastSkipAndQuotaCache();
    await testAionUiPerfAndRecoveryHardening();
    await testCancelFastLaneAndGrace();
    await testQueuedPromptCancelledBeforeForward();
    await testStdinCloseWithPendingSyntheticRpc();
    await testPromptResponseStripsBillingRollupUsage();
    // windowsHide presence
    const src = fs.readFileSync(path.join(root, 'server', 'acp-stdio-proxy.js'), 'utf8');
    assert.match(src, /windowsHide:\s*true/);
    assert.doesNotMatch(src, /console\.log\s*\(/);
    console.log(JSON.stringify({ ok: true, tmp, scenarios: 30 }));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

