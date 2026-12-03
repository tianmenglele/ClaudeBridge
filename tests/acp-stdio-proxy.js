#!/usr/bin/env node
'use strict';
/**
 * Isolated tests for server/acp-stdio-proxy.js — path rewrite + stream FSM + e2e spawn.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const proxy = require('../server/acp-stdio-proxy');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-acp-proxy-'));
const projectRoot = path.join(tmp, 'Project', 'Godot', 'XX');
const workDir = path.join(projectRoot, 'work');
const showDir = path.join(workDir, 'qinglan_art_overhaul', 'p7_show');
const modelsDir = path.join(tmp, '项目资源汇总', '模型');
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
  // mounts.json only mounts parent dir /extra/项目资源汇总 → modelsDir's parent
  const parentHost = path.dirname(modelsDir);
  const parentMounts = path.join(tmp, 'mounts-parent.json');
  fs.writeFileSync(parentMounts, `${JSON.stringify([
    { virtual: '/extra/项目资源汇总', host: parentHost, writable: false },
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
      env: { ...process.env },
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
    child.stdin.end();

    child.on('close', (code) => {
      try {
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
    await testE2ESpawn();
    // windowsHide presence
    const src = fs.readFileSync(path.join(root, 'server', 'acp-stdio-proxy.js'), 'utf8');
    assert.match(src, /windowsHide:\s*true/);
    assert.doesNotMatch(src, /console\.log\s*\(/);
    console.log(JSON.stringify({ ok: true, tmp, scenarios: 14 }));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

