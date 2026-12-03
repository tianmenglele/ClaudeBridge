#!/usr/bin/env node
'use strict';
/**
 * Isolated AionUi ASAR media-patch + cross-site stream tok auth tests.
 * Never touches real AionUi app.asar or ~/.takt-ai/ui-prefs.json.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const patch = require('../server/aionui-media-patch');
const mediaAuth = require('../server/media-auth');

function waitPort(port, ms = 25000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect({ host: '127.0.0.1', port }, () => { s.end(); resolve(); });
      s.on('error', () => {
        if (Date.now() - start > ms) reject(new Error('timeout port ' + port));
        else setTimeout(tryOnce, 200);
      });
    };
    tryOnce();
  });
}

function request(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers,
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({
        status: res.statusCode,
        body: b,
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function align4(n) { return (n + 3) & ~3; }

/** 独立手写 16 字节双 Pickle 头（不调用 patch.buildHeaderBuffer，避免循环自证） */
function buildStdAsarHeaderBuffer(headerObj) {
  const json = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const jsonByteLen = json.length;
  const alignedJsonLen = align4(jsonByteLen);
  const headerPicklePayload = 4 + alignedJsonLen;
  const headerPickleTotal = 4 + headerPicklePayload;
  const out = Buffer.alloc(16 + alignedJsonLen);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerPickleTotal, 4);
  out.writeUInt32LE(headerPicklePayload, 8);
  out.writeUInt32LE(jsonByteLen, 12);
  json.copy(out, 16);
  return out;
}

function assertStdAsarHeader16(bufOrFd) {
  const head = Buffer.isBuffer(bufOrFd)
    ? bufOrFd.subarray(0, 16)
    : (() => {
      const b = Buffer.alloc(16);
      fs.readSync(bufOrFd, b, 0, 16, 0);
      return b;
    })();
  const u0 = head.readUInt32LE(0);
  const u1 = head.readUInt32LE(4);
  const u2 = head.readUInt32LE(8);
  const u3 = head.readUInt32LE(12);
  assert.equal(u0, 4, 'u32[0] must be 4');
  assert.equal(u1, u2 + 4, 'u32[1] === u32[2] + 4');
  assert.equal(u2, 4 + align4(u3), 'u32[2] === 4 + align4(u32[3])');
  return { u0, u1, u2, u3 };
}

function buildMockAsar(asarPath, extraFiles = {}) {
  const mockStaticServer = [
    '"use strict";',
    'const http = require("node:http");',
    'function isDesktopPairingAuth(a) { return !!(a && a.mode === "desktopPairing"); }',
    'function getRemoteIp() { return "127.0.0.1"; }',
    'async function probeCoreUser() { return null; }',
    'function respondJson(res, s, b) { res.writeHead(s); res.end(JSON.stringify(b)); }',
    'function forwardToBackend() {}',
    'async function handle(req, res, opts) {',
    '  if (req.url.startsWith("/api/") || req.url.startsWith("/api?") || req.url === "/login" || req.url === "/logout") {',
    '    forwardToBackend(req, res, opts.backendPort);',
    '    return;',
    '  }',
    '}',
    'module.exports = { handle };',
  ].join('\n');
  const files = {
    'package.json': Buffer.from(JSON.stringify({ name: 'aionui-mock', version: '1.0.0' }), 'utf8'),
    'out/renderer/index.html': Buffer.from('<!DOCTYPE html><html><body><div id="app"></div></body></html>', 'utf8'),
    'out/renderer/main.js': Buffer.from('console.log(1)', 'utf8'),
    'out/main/chunks/static-server-MOCK.js': Buffer.from(mockStaticServer, 'utf8'),
    'out/main/index.js': Buffer.from('"use strict";\nexports.ok = true;\n', 'utf8'),
    'out/preload/index.js': Buffer.from('"use strict";\nexports.preloadOk = true;\n', 'utf8'),
    ...extraFiles,
  };
  // Unpacked entry (no offset)
  const headerObj = { files: {} };
  function ensure(parts) {
    let cur = headerObj;
    for (const p of parts) {
      if (!cur.files) cur.files = {};
      if (!cur.files[p]) cur.files[p] = { files: {} };
      cur = cur.files[p];
    }
    return cur;
  }
  let offset = 0;
  const blobs = [];
  for (const rel of Object.keys(files)) {
    const parts = rel.split('/');
    const name = parts.pop();
    const dir = ensure(parts);
    const buf = files[rel];
    dir.files[name] = {
      size: buf.length, // Number
      offset: String(offset), // String
      integrity: patch.integrityOf(buf),
    };
    blobs.push(buf);
    offset += buf.length;
  }
  // unpacked sibling
  ensure(['node_modules', 'foo']).files['bar.node'] = { size: 0, unpacked: true };

  const headerBuf = buildStdAsarHeaderBuffer(headerObj);
  const out = Buffer.concat([headerBuf, ...blobs]);
  fs.mkdirSync(path.dirname(asarPath), { recursive: true });
  fs.writeFileSync(asarPath, out);
  return { asarPath, files };
}

function testEnhanceScriptStatic() {
  const js = fs.readFileSync(path.join(root, 'server', 'public', 'aionui-media-enhance.js'), 'utf8');
  assert.ok(!/unpkg\.com|cdn\.jsdelivr|googleapis\.com|cdnjs\./i.test(js));
  assert.ok(!/https?:\/\/(?!127\.0\.0\.1)[a-z0-9.-]+/i.test(js), 'no external http hosts');
  assert.ok(js.includes('__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__'));
  assert.ok(js.includes('cb-lightbox-root'));
  assert.ok(js.includes('MutationObserver'));
  assert.ok(js.includes('[data-local-file-path]'), 'must scan AionUi LocalFileLink span');
  assert.ok(js.includes('.markdown-local-file-copy'), 'must hide real LocalFileLink copy button');
  assert.ok(js.includes('__cbObserver'), 'must bind per-shadowRoot MutationObserver');
  assert.ok(js.includes('ensureTopStyle'), 'lightbox CSS must inject into top document');
  assert.ok(js.includes('cb-aionui-lightbox-style'), 'top lightbox style id');
  assert.ok(/document\.head/.test(js), 'must inject lightbox style via document.head');
  assert.ok(js.includes('TOP_STYLE_TEXT') && js.includes('SHADOW_STYLE_TEXT'), 'styles must be split');
  assert.ok(js.includes('normalizeWinDrivePath') && js.includes('cbPathRepaired'));
  assert.ok(js.includes('enhanceArcoImagePreviews') && js.includes('arco-image-preview-toolbar'));
  assert.ok(js.includes('installUniversalFilePaste') && js.includes('__cbClipboard'));
  assert.ok(js.includes('enhanceFilePreviewCards') && js.includes('mediaStreamSources'));
  assert.ok(js.includes('/api/__cb/local-media'));
  assert.ok(js.includes('createSpeedControl') && js.includes('cb-speed-menu') && js.includes('--color-text-1'));
  // syntax check via node -c
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, ['--check', path.join(root, 'server', 'public', 'aionui-media-enhance.js')], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  console.log('aionui-media-enhance static: ok');
}

function testEnhanceFetchNormalizer() {
  const js = fs.readFileSync(path.join(root, 'server', 'public', 'aionui-media-enhance.js'), 'utf8');
  const calls = [];
  const dropCalls = [];
  const noopEl = {
    nodeType: 1,
    style: {},
    dataset: {},
    classList: { add() {}, remove() {} },
    appendChild() {},
    setAttribute() {},
    getAttribute() { return ''; },
    addEventListener() {},
    dispatchEvent() { return true; },
    closest() { return null; },
    querySelector() { return noopEl; },
    querySelectorAll() { return []; },
  };
  const dropEl = {
    ...noopEl,
    __reactProps$test: {
      onDrop(ev) { dropCalls.push(Array.from(ev.nativeEvent.dataTransfer.files)); },
    },
  };
  const pasteListeners = [];
  const win = {
    __CLAUDEBRIDGE_AIONUI_MEDIA_CFG__: { mediaBase: 'http://127.0.0.1:3080', mediaToken: 't' },
    fetch(url, init) {
      calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null });
      return Promise.resolve({ ok: true, json: async () => ({}) });
    },
    addEventListener() {},
  };
  win.window = win;
  const doc = {
    readyState: 'complete',
    cookie: '',
    head: noopEl,
    body: noopEl,
    activeElement: dropEl,
    documentElement: noopEl,
    getElementById() { return null; },
    createElement() { return { ...noopEl }; },
    querySelectorAll(sel) { return sel === 'textarea' ? [dropEl] : []; },
    addEventListener(type, fn, cap) {
      if (type === 'paste' && cap) pasteListeners.push(fn);
    },
  };
  function FakeMO() {}
  FakeMO.prototype.observe = function () {};
  function FakeDT() {
    const arr = [];
    this.items = { add(f) { arr.push(f); } };
    this.files = arr;
  }
  const ctx = {
    window: win,
    document: doc,
    DataTransfer: FakeDT,
    MutationObserver: FakeMO,
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() {},
  };
  vm.runInNewContext(js, ctx, { filename: 'aionui-media-enhance.js' });
  win.fetch('/api/fs/image-base64', { method: 'POST', body: JSON.stringify({ path: '/c:/Project/Godot/XX/a.jpg', workspace: 'C:\\Project\\Godot\\XX' }) });
  win.fetch('/api/fs/image-base64?x=1', { method: 'POST', body: JSON.stringify({ path: '\\\\?\\C:\\Project\\Godot\\XX\\b.jpg' }) });
  win.fetch('/api/other', { method: 'POST', body: JSON.stringify({ path: '/c:/keep.jpg' }) });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].body.path, 'c:/Project/Godot/XX/a.jpg');
  assert.equal(calls[1].body.path, 'C:\\Project\\Godot\\XX\\b.jpg');
  assert.equal(calls[2].body.path, '/c:/keep.jpg');

  // Verify universal file paste: non-image (mp4) intercepted -> onDrop; native png & text pass through
  assert.equal(pasteListeners.length, 1);
  let mp4Prevented = false;
  pasteListeners[0]({
    target: dropEl,
    clipboardData: { files: [{ name: 'clip.mp4', type: 'video/mp4', size: 123 }], getData() { return ''; } },
    preventDefault() { mp4Prevented = true; },
    stopImmediatePropagation() {},
    stopPropagation() {},
  });
  assert.equal(mp4Prevented, true, 'non-image paste must trigger synthetic drop');
  assert.equal(dropCalls.length, 1);
  assert.equal(dropCalls[0][0].name, 'clip.mp4');

  let pngPrevented = false;
  pasteListeners[0]({
    target: dropEl,
    clipboardData: { files: [{ name: 'shot.png', type: 'image/png', size: 10 }], getData() { return ''; } },
    preventDefault() { pngPrevented = true; },
    stopImmediatePropagation() {},
    stopPropagation() {},
  });
  assert.equal(pngPrevented, false, 'native image paste passes through');
  assert.equal(dropCalls.length, 1);

  let textPrevented = false;
  pasteListeners[0]({
    target: dropEl,
    clipboardData: { files: [], getData() { return 'hello'; } },
    preventDefault() { textPrevented = true; },
    stopImmediatePropagation() {},
    stopPropagation() {},
  });
  assert.equal(textPrevented, false, 'plain text paste passes through');
  console.log('aionui-media-enhance fetch normalizer & paste: ok');
}

function testMediaAuthToken() {
  const a = mediaAuth.getAionUiMediaToken();
  const b = mediaAuth.getAionUiMediaToken();
  assert.ok(a && a.length >= 32);
  assert.equal(a, b, 'token must be stable');
  assert.equal(mediaAuth.verifyAionUiMediaToken(a), true);
  assert.equal(mediaAuth.verifyAionUiMediaToken(''), false);
  assert.equal(mediaAuth.verifyAionUiMediaToken(a.slice(0, -1) + (a.endsWith('a') ? 'b' : 'a')), false);
  console.log('aionui media token: ok');
}

async function testAsarPatchLifecycle() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-asar-'));
  const asarPath = path.join(tmp, 'app.asar');
  const backupPath = `${asarPath}.claudebridge.orig`;
  buildMockAsar(asarPath);
  const before = fs.readFileSync(asarPath);

  const st0 = patch.getPatchStatus({ asarPath, backupPath });
  assert.equal(st0.exists, true);
  assert.equal(st0.patched, false);

  const ins1 = await patch.installPatch({
    asarPath,
    backupPath,
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-test',
    allowRestart: false,
  });
  assert.equal(ins1.ok, true, JSON.stringify(ins1));
  assert.equal(fs.existsSync(backupPath), true);
  assert.equal(patch.asarContainsAnchor(asarPath), true);
  assert.deepEqual(fs.readFileSync(backupPath), before, 'orig must match pre-patch bytes');

  const fd = fs.openSync(asarPath, 'r');
  try {
    assertStdAsarHeader16(fd);
    const parsed = patch.parseAsarHeader(fd);
    const indexNode = parsed.headerObj.files.out.files.renderer.files['index.html'];
    const scriptNode = parsed.headerObj.files.out.files.renderer.files[patch.SCRIPT_NAME];
    assert.ok(scriptNode && scriptNode.offset != null);
    assert.equal(typeof indexNode.size, 'number');
    assert.equal(typeof indexNode.offset, 'string');
    assert.equal(typeof scriptNode.size, 'number');
    assert.equal(typeof scriptNode.offset, 'string');
    const sb = Buffer.alloc(Number(scriptNode.size));
    fs.readSync(fd, sb, 0, sb.length, parsed.dataOffset + Number(scriptNode.offset));
    const scriptText = sb.toString('utf8');
    assert.ok(scriptText.includes('__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__'));
    assert.ok(scriptText.includes('__CB_AIONUI_QUOTA_WIDGET__'));
    assert.ok(scriptText.includes('tok-test'));
    const staticNode = parsed.headerObj.files.out.files.main.files.chunks.files['static-server-MOCK.js'];
    assert.ok(staticNode && staticNode.offset != null, 'mock static-server present');
    const stb = Buffer.alloc(Number(staticNode.size));
    fs.readSync(fd, stb, 0, stb.length, parsed.dataOffset + Number(staticNode.offset));
    const staticText = stb.toString('utf8');
    assert.ok(staticText.includes(patch.STATIC_PROXY_START), 'static-server proxy injected');
    assert.ok(staticText.includes('/api/__cb/ai-limits'), 'static-server route present');
    assert.ok(staticText.includes('/api/__cb/local-media'), 'static-server media proxy route present');
    new vm.Script(staticText, { filename: 'static-server-MOCK.js' });
    const mainNode = parsed.headerObj.files.out.files.main.files['index.js'];
    assert.ok(mainNode && mainNode.offset != null, 'mock main/index.js present');
    const mtb = Buffer.alloc(Number(mainNode.size));
    fs.readSync(fd, mtb, 0, mtb.length, parsed.dataOffset + Number(mainNode.offset));
    const mainText = mtb.toString('utf8');
    assert.ok(mainText.includes(patch.MAIN_CTX_MENU_START), 'main context-menu anchor present');
    assert.ok(mainText.includes('cb:read-clipboard-files') && mainText.includes('CF_HDROP'), 'main clipboard IPC present');
    assert.ok(mainText.includes('exports.ok = true;'), 'original main code preserved');
    new vm.Script(mainText, { filename: 'main-index-MOCK.js' });
    const preloadNode = parsed.headerObj.files.out.files.preload.files['index.js'];
    assert.ok(preloadNode && preloadNode.offset != null, 'mock preload/index.js present');
    const ptb = Buffer.alloc(Number(preloadNode.size));
    fs.readSync(fd, ptb, 0, ptb.length, parsed.dataOffset + Number(preloadNode.offset));
    const preloadText = ptb.toString('utf8');
    assert.ok(preloadText.includes(patch.PRELOAD_CLIP_START), 'preload clipboard anchor present');
    assert.ok(preloadText.includes('__cbClipboard'), 'preload clipboard API exposed');
    new vm.Script(preloadText, { filename: 'preload-index-MOCK.js' });
    // unpacked preserved
    assert.equal(parsed.headerObj.files.node_modules.files.foo.files['bar.node'].unpacked, true);
  } finally {
    fs.closeSync(fd);
  }

  const stPreload = patch.getPatchStatus({
    asarPath,
    backupPath,
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-test',
  });
  assert.equal(stPreload.details.preloadClipUpToDate, true);

  const ins2 = await patch.installPatch({
    asarPath,
    backupPath,
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-test',
    allowRestart: false,
  });
  assert.equal(ins2.ok, true, 'idempotent install');
  assert.equal(patch.asarContainsAnchor(asarPath), true);

  // Simulate AionUi upgrade: replace asar with fresh unpatched, keep old backup then install refreshes
  const fresh = path.join(tmp, 'fresh.asar');
  buildMockAsar(fresh);
  fs.copyFileSync(fresh, asarPath);
  assert.equal(patch.asarContainsAnchor(asarPath), false);
  const ins3 = await patch.installPatch({
    asarPath,
    backupPath,
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-upgrade',
    allowRestart: false,
  });
  assert.equal(ins3.ok, true, JSON.stringify(ins3));
  assert.equal(patch.asarContainsAnchor(asarPath), true);

  const un = await patch.uninstallPatch({ asarPath, backupPath, allowRestart: false });
  assert.equal(un.ok, true, JSON.stringify(un));
  assert.equal(patch.asarContainsAnchor(asarPath), false);
  // restored bytes equal current backup (refreshed at upgrade)
  assert.deepEqual(fs.readFileSync(asarPath), fs.readFileSync(backupPath));

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('asar patch lifecycle: ok');
}

async function testCrossSiteStreamTok() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-media-tok-'));
  const home = path.join(tmp, 'home');
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const mp4 = path.join(work, 'clip.mp4');
  const png = path.join(work, 'shot.png');
  fs.writeFileSync(mp4, Buffer.from('fake-mp4-data-0123456789'));
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));

  // Isolate media-auth secret under TAKT_HOME
  const uiPort = 19000 + Math.floor(Math.random() * 800);
  const mcpPort = uiPort + 1;
  const child = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      TAKT_HOME: home,
      CLAUDEBRIDGE_HOME: home,
      PORT: String(uiPort),
      MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_SKIP_BOOT_TUNNELS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    await waitPort(uiPort);
    // Seed prefs workDir for local-media roots (server reads TAKT_HOME/ui-prefs.json)
    fs.writeFileSync(path.join(home, 'ui-prefs.json'), `${JSON.stringify({ workDir: work }, null, 2)}\n`);

    // Token must use same secret dir as server (CLAUDEBRIDGE_HOME/TAKT_HOME)
    process.env.TAKT_HOME = home;
    process.env.CLAUDEBRIDGE_HOME = home;
    // Clear cached secret by reading after env set — getAionUiMediaToken uses taktHome()
    const tok = mediaAuth.getAionUiMediaToken();

    const ok = await request(
      uiPort,
      '/__takt_local_media__?mode=raw&path=' + encodeURIComponent(mp4) + '&tok=' + encodeURIComponent(tok),
      { 'sec-fetch-site': 'cross-site' },
    );
    assert.equal(ok.status, 200, 'stream+tok should pass: ' + ok.body.slice(0, 120));
    assert.equal(ok.headers['cross-origin-resource-policy'], 'cross-origin');

    const noTok = await request(
      uiPort,
      '/__takt_local_media__?mode=raw&path=' + encodeURIComponent(mp4),
      { 'sec-fetch-site': 'cross-site' },
    );
    assert.equal(noTok.status, 403);

    const badTok = await request(
      uiPort,
      '/__takt_local_media__?mode=raw&path=' + encodeURIComponent(mp4) + '&tok=deadbeef',
      { 'sec-fetch-site': 'cross-site' },
    );
    assert.equal(badTok.status, 403);

    const meta = await request(
      uiPort,
      '/__takt_local_media__?mode=meta&path=' + encodeURIComponent(mp4) + '&tok=' + encodeURIComponent(tok),
      { 'sec-fetch-site': 'cross-site' },
    );
    assert.equal(meta.status, 403);

    const img = await request(
      uiPort,
      '/__takt_local_media__?mode=raw&path=' + encodeURIComponent(png) + '&tok=' + encodeURIComponent(tok),
      { 'sec-fetch-site': 'cross-site' },
    );
    assert.equal(img.status, 403, 'image must not bypass');

    console.log('cross-site stream tok auth: ok');
  } finally {
    try { child.kill(); } catch { /* */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  }
}

function testRealAsarReadonlyParse() {
  const realAsar = patch.defaultAionUiAsarPath();
  if (!fs.existsSync(realAsar)) {
    console.log('real asar readonly parse: skip (not installed)');
    return;
  }
  const fd = fs.openSync(realAsar, 'r');
  try {
    assertStdAsarHeader16(fd);
    const parsed = patch.parseAsarHeader(fd);
    assert.ok(parsed.dataOffset >= 16);
    const pkg = parsed.headerObj.files && parsed.headerObj.files['package.json'];
    assert.ok(pkg && pkg.offset != null, 'real asar package.json');
    const pb = Buffer.alloc(Number(pkg.size));
    fs.readSync(fd, pb, 0, pb.length, parsed.dataOffset + Number(pkg.offset));
    const pkgJson = JSON.parse(pb.toString('utf8'));
    assert.ok(pkgJson && typeof pkgJson === 'object');
    const indexNode = parsed.headerObj.files
      && parsed.headerObj.files.out
      && parsed.headerObj.files.out.files
      && parsed.headerObj.files.out.files.renderer
      && parsed.headerObj.files.out.files.renderer.files
      && parsed.headerObj.files.out.files.renderer.files['index.html'];
    assert.ok(indexNode && indexNode.offset != null, 'real asar out/renderer/index.html');
    const ib = Buffer.alloc(Number(indexNode.size));
    fs.readSync(fd, ib, 0, ib.length, parsed.dataOffset + Number(indexNode.offset));
    assert.ok(ib.length > 0 && /<html|<!DOCTYPE/i.test(ib.toString('utf8').slice(0, 200)));
    const staticRel = patch.findStaticServerRel(parsed.headerObj);
    assert.ok(staticRel, 'real asar must have static-server chunk');
    const sParts = staticRel.split('/');
    let sNode = parsed.headerObj;
    for (const sp of sParts) sNode = sNode.files[sp];
    const sb = Buffer.alloc(Number(sNode.size));
    fs.readSync(fd, sb, 0, sb.length, parsed.dataOffset + Number(sNode.offset));
    const injected = patch.injectStaticServer(sb.toString('utf8'), { mediaBaseUrl: 'http://127.0.0.1:3080', mediaToken: 'tok-readonly' });
    assert.ok(injected && injected.includes(patch.STATIC_PROXY_START), 'real static-server inject dry-run ok');
    const realMainNode = parsed.headerObj.files.out.files.main.files['index.js'];
    assert.ok(realMainNode && realMainNode.offset != null, 'real asar must have out/main/index.js');
    const rmb = Buffer.alloc(Number(realMainNode.size));
    fs.readSync(fd, rmb, 0, rmb.length, parsed.dataOffset + Number(realMainNode.offset));
    const injectedMain = patch.injectMainContextMenu(rmb.toString('utf8'));
    assert.ok(injectedMain && injectedMain.includes(patch.MAIN_CTX_MENU_START), 'real main context-menu inject dry-run ok');
    const realPreloadNode = parsed.headerObj.files.out.files.preload.files['index.js'];
    assert.ok(realPreloadNode && realPreloadNode.offset != null, 'real asar must have out/preload/index.js');
    const rpb = Buffer.alloc(Number(realPreloadNode.size));
    fs.readSync(fd, rpb, 0, rpb.length, parsed.dataOffset + Number(realPreloadNode.offset));
    const injectedPreload = patch.injectPreloadClipboard(rpb.toString('utf8'));
    assert.ok(injectedPreload && injectedPreload.includes(patch.PRELOAD_CLIP_START), 'real preload clipboard inject dry-run ok');
  } finally {
    fs.closeSync(fd);
  }
  console.log('real asar readonly parse: ok');
}

async function testPatchFingerprintAndCleanup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-fp-'));
  const asarPath = path.join(tmp, 'app.asar');
  const backupPath = `${asarPath}.claudebridge.orig`;
  buildMockAsar(asarPath);

  try {
    const staleTmp = path.join(tmp, 'app.asar.99999.tmp');
    const keepFile = path.join(tmp, 'keep.tmp');
    fs.writeFileSync(staleTmp, 'stale');
    fs.writeFileSync(keepFile, 'keep');
    const oldTime = new Date(Date.now() - 20 * 60 * 1000);
    fs.utimesSync(staleTmp, oldTime, oldTime);

    const removed = patch.cleanupStaleAsarTmps(asarPath);
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(staleTmp), false, 'stale app.asar.*.tmp removed');
    assert.equal(fs.existsSync(keepFile), true, 'unrelated tmp kept');

    await patch.installPatch({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-fp-1',
      allowRestart: false,
    });

    const stSame = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-fp-1',
    });
    assert.equal(stSame.patched, true);
    assert.equal(stSame.upToDate, true);
    assert.equal(stSame.needsRepatch, false);
    assert.equal(stSame.aionUiUpdated, false);
    assert.equal(stSame.details.mainCtxUpToDate, true);
    assert.equal(stSame.details.staticProxyUpToDate, true);
    assert.equal(stSame.details.scriptUpToDate, true);

    // Token or patch upgrade changes expected fingerprint -> needsRepatch=true
    const stChanged = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-fp-2',
    });
    assert.equal(stChanged.patched, true);
    assert.equal(stChanged.upToDate, false);
    assert.equal(stChanged.needsRepatch, true);
    assert.equal(stChanged.details.scriptUpToDate, false);

    // Re-install from .orig brings fingerprint upToDate again
    const ins2 = await patch.installPatch({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-fp-2',
      allowRestart: false,
    });
    assert.equal(ins2.ok, true);
    const stAfter = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-fp-2',
    });
    assert.equal(stAfter.upToDate, true);
    assert.equal(stAfter.needsRepatch, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('patch fingerprint and cleanup: ok');
}

async function testPatchGuardianAutoHeal() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-guard-'));
  const asarPath = path.join(tmp, 'app.asar');
  const backupPath = `${asarPath}.claudebridge.orig`;
  buildMockAsar(asarPath);
  const logs = [];
  let simLocked = false;
  const guard = patch.createPatchGuardian({
    asarPath,
    backupPath,
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-guard',
    isLocked: () => simLocked,
    pollIntervalMs: 60000,
    unlockPollMs: 60000,
    enableWatch: false,
    log: (m) => logs.push(m),
  });

  try {
    const r1 = await guard.checkNow('init');
    assert.equal(r1.action, 'repatched');
    assert.equal(r1.upToDate, true);
    assert.equal(guard.getState().repatchCount, 1);

    const r2 = await guard.checkNow('noop');
    assert.equal(r2.action, 'none');
    assert.equal(r2.guard.state, 'up_to_date');

    // Simulate AionUi auto-update overwriting app.asar while unlocked
    const fresh = path.join(tmp, 'fresh.asar');
    buildMockAsar(fresh, {
      'package.json': Buffer.from(JSON.stringify({ name: 'aionui-mock', version: '2.9.9' }), 'utf8'),
    });
    fs.copyFileSync(fresh, asarPath);

    const preSt = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-guard',
      isLocked: () => false,
    });
    assert.equal(preSt.patched, false);
    assert.equal(preSt.aionUiUpdated, true);
    assert.equal(preSt.needsRepatch, true);

    const r3 = await guard.checkNow('sim_upgrade');
    assert.equal(r3.action, 'repatched');
    assert.equal(r3.upToDate, true);
    assert.equal(r3.patched, true);
    assert.equal(guard.getState().repatchCount, 2);
    assert.ok(logs.some((l) => l.includes('auto-repatched')));

    // Simulate another upgrade while AionUi.exe is running (locked=true) -> defer cleanly, then auto-repatch on unlock
    const fresh2 = path.join(tmp, 'fresh2.asar');
    buildMockAsar(fresh2, {
      'package.json': Buffer.from(JSON.stringify({ name: 'aionui-mock', version: '3.0.0' }), 'utf8'),
    });
    fs.copyFileSync(fresh2, asarPath);
    const preBytesLocked = fs.readFileSync(asarPath);

    simLocked = true;
    const rLocked = await guard.checkNow('locked_upgrade');
    assert.equal(rLocked.action, 'deferred_locked');
    assert.equal(rLocked.guard.pendingRepatch, true);
    assert.equal(rLocked.guard.state, 'pending_unlock');
    assert.deepEqual(fs.readFileSync(asarPath), preBytesLocked, 'locked app.asar must remain untouched');

    simLocked = false;
    const rUnlocked = await guard.checkNow('unlock_poll');
    assert.equal(rUnlocked.action, 'repatched');
    assert.equal(rUnlocked.upToDate, true);
    assert.equal(rUnlocked.patched, true);
    assert.equal(rUnlocked.guard.pendingRepatch, false);
    assert.equal(guard.getState().repatchCount, 3);
  } finally {
    guard.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('patch guardian auto-heal: ok');
}

async function testEsmAndChangedStaticResilience() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-esm-'));
  const asarPath = path.join(tmp, 'app.asar');
  const backupPath = `${asarPath}.claudebridge.orig`;
  buildMockAsar(asarPath, {
    'out/main/index.js': Buffer.from('import { app } from "electron";\nexport const ok = true;\n', 'utf8'),
    'out/main/chunks/static-server-MOCK.js': Buffer.from('export function handle() {}\n', 'utf8'),
  });

  try {
    const ins = await patch.installPatch({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-esm',
      allowRestart: false,
    });
    assert.equal(ins.ok, true, JSON.stringify(ins));
    assert.equal(ins.applied.mainContextMenu, true, 'ESM main index should receive dynamic import menu');
    assert.equal(ins.applied.staticProxy, false, 'incompatible static-server degraded cleanly');
    assert.ok(ins.warnings.includes('static-proxy-skipped'));

    const st = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-esm',
    });
    assert.equal(st.upToDate, true);
    assert.equal(st.details.mainCtxUpToDate, true);

    const fd = fs.openSync(asarPath, 'r');
    try {
      const parsed = patch.parseAsarHeader(fd);
      const mainNode = parsed.headerObj.files.out.files.main.files['index.js'];
      const mb = Buffer.alloc(Number(mainNode.size));
      fs.readSync(fd, mb, 0, mb.length, parsed.dataOffset + Number(mainNode.offset));
      const mt = mb.toString('utf8');
      assert.ok(mt.includes('import("electron")'), 'ESM snippet uses dynamic import');
      assert.ok(mt.includes(patch.MAIN_CTX_MENU_START));
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('esm and changed static resilience: ok');
}

async function testModularFeatureSelectionAndEnsureScript() {
  const { spawnSync } = require('node:child_process');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mod-feat-'));
  const asarPath = path.join(tmp, 'app.asar');
  const backupPath = `${asarPath}.claudebridge.orig`;
  buildMockAsar(asarPath);

  try {
    const partialFeatures = {
      mediaInlinePlayer: true,
      galleryLightbox: true,
      imageCopyDownload: true,
      pathCompat: true,
      universalPaste: false,
      contextMenu: false,
      quotaWidget: false,
    };
    const ins = await patch.installPatch({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: partialFeatures,
      allowRestart: false,
    });
    assert.equal(ins.ok, true, JSON.stringify(ins));
    assert.equal(ins.applied.preloadClipboard, false);
    assert.equal(ins.applied.mainContextMenu, false);
    assert.equal(ins.applied.staticProxy, true);

    const fd = fs.openSync(asarPath, 'r');
    try {
      const parsed = patch.parseAsarHeader(fd);
      const readStr = (rel) => {
        const parts = rel.split('/');
        let cur = parsed.headerObj;
        for (let i = 0; i < parts.length; i++) cur = cur.files[parts[i]];
        const b = Buffer.alloc(Number(cur.size));
        fs.readSync(fd, b, 0, b.length, parsed.dataOffset + Number(cur.offset));
        return b.toString('utf8');
      };
      const preloadText = readStr('out/preload/index.js');
      assert.equal(preloadText.includes(patch.PRELOAD_CLIP_START), false, 'universalPaste=false skips preload clipboard');
      const mainText = readStr('out/main/index.js');
      assert.equal(mainText.includes(patch.MAIN_CTX_MENU_START), false, 'contextMenu=false & universalPaste=false skips main index');
      const staticText = readStr('out/main/chunks/static-server-MOCK.js');
      assert.equal(staticText.includes('/api/__cb/local-media'), true, 'mediaInlinePlayer=true keeps local-media proxy');
      assert.equal(staticText.includes('/api/__cb/ai-limits'), false, 'quotaWidget=false omits ai-limits proxy');
      const scriptText = readStr(`out/renderer/${patch.SCRIPT_NAME}`);
      assert.equal(scriptText.includes('__CB_AIONUI_QUOTA_WIDGET__'), false, 'quotaWidget=false omits quota script');
      assert.equal(scriptText.includes('"contextMenu":false'), true, 'config records contextMenu=false');
    } finally {
      fs.closeSync(fd);
    }

    const stSame = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: partialFeatures,
    });
    assert.equal(stSame.upToDate, true, 'matching partial features should report upToDate');

    const stDiff = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...partialFeatures, quotaWidget: true },
    });
    assert.equal(stDiff.upToDate, false, 'enabling extra feature flips upToDate=false');

    // All features false -> clean uninstall back to .orig
    const noneFeatures = {};
    for (const item of patch.PATCH_FEATURE_CATALOG) noneFeatures[item.id] = false;
    const un = await patch.installPatch({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: noneFeatures,
      allowRestart: false,
    });
    assert.equal(un.ok, true);
    assert.equal(un.uninstalledAll, true);
    assert.equal(patch.asarContainsAnchor(asarPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Verify portable ensure-aionui-patch.ps1
  const ensurePs1 = path.join(root, 'scripts', 'ensure-aionui-patch.ps1');
  assert.equal(fs.existsSync(ensurePs1), true, 'ensure-aionui-patch.ps1 must exist');
  const psText = fs.readFileSync(ensurePs1, 'utf8');
  assert.ok(psText.includes('$PSScriptRoot'), 'must resolve bridge root via $PSScriptRoot');
  assert.equal(/D:\\Project\\VPS|C:\\Users\\Administrator/i.test(psText), false, 'no hardcoded personal paths');
  if (process.platform === 'win32') {
    const parseCmd = `$e=$null;[System.Management.Automation.Language.Parser]::ParseFile('${ensurePs1.replace(/'/g, "''")}',[ref]$null,[ref]$e)|Out-Null;if($e.Count -gt 0){throw 'parse err'}`;
    const pr = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parseCmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    assert.equal(pr.status, 0, pr.stderr || pr.stdout);
  }
  console.log('modular feature selection & ensure ps1: ok');
}

async function main() {
  testEnhanceScriptStatic();
  testEnhanceFetchNormalizer();
  testMediaAuthToken();
  await testAsarPatchLifecycle();
  await testPatchFingerprintAndCleanup();
  await testPatchGuardianAutoHeal();
  await testEsmAndChangedStaticResilience();
  await testModularFeatureSelectionAndEnsureScript();
  await testCrossSiteStreamTok();
  testRealAsarReadonlyParse();
  // real prefs untouched
  const realPrefs = path.join(os.homedir(), '.takt-ai', 'ui-prefs.json');
  assert.ok(true, 'isolation only; real prefs path noted: ' + realPrefs);
  console.log(JSON.stringify({ ok: true, scenarios: 10 }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
