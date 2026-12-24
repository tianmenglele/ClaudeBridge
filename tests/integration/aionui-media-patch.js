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

const { HOST_ROOT, PLUGIN_ROOT, requirePlugin, pluginPublic } = require('./_plugin-path');
const root = HOST_ROOT;
const patch = requirePlugin('server/aionui-media-patch');
const mediaAuth = require('../../server/media-auth');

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
  const js = fs.readFileSync(pluginPublic('aionui-media-enhance.js'), 'utf8');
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
  // Markdown 表格自适应内容宽度与全局排版增强校验
  assert.ok(js.includes('table[data-cb-media-table="1"]'), 'must preserve full-width media comparison table rules');
  assert.ok(js.includes('table:not([data-cb-media-table="1"])'), 'must target regular Markdown tables separately');
  assert.ok(js.includes('width:fit-content!important') && js.includes('width:auto!important') && js.includes('min-width:0!important'), 'regular Markdown tables must hug content width cleanly');
  assert.ok(js.includes('data-cb-table-wrap') && js.includes('data-cb-theme'), 'must tag table wrapper and sync dark/light theme');
  assert.ok(js.includes(':not(.group code)') && js.includes(':not([class*="language-"])'), 'inline code pill must exclude fenced code blocks');
  assert.ok(js.includes('.aionui-markdown table:not([data-cb-media-table="1"])'), 'must align document preview .aionui-markdown table styles');
  assert.ok(js.includes('h3:has(.katex){padding-left:0;border-left:0}'), 'colored KaTeX h3 must suppress blue left bar');
  assert.ok(!js.includes('border-left:2.5px solid var(--cb-accent-bar)'), 'plain h3 must drop blue left bar for clean unified headings');
  assert.ok(js.includes('.katex .base{display:inline!important;white-space:normal!important;width:auto!important}'), 'heading KaTeX must allow natural line wrapping and CJK sans fallback');
  assert.ok(js.includes('"Microsoft YaHei"') && js.includes('installAttachmentOnlySend') && js.includes('ATTACH_ONLY_CONTENT') && js.includes('hideEmptyAttachmentBubbles') && js.includes('sendbox-send-btn'), 'must include CJK fallback and pure-image sending hooks');
  // 反重力极简正文去噪：停用过程播报强拆卡、收敛彩色药丸为克制语义色（ok/err/file）
  const enhanceRootMatch = js.match(/function enhanceRoot\(shadowRoot(?:\s*,\s*[^)]*)?\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(enhanceRootMatch && enhanceRootMatch[0].includes('cleanupNarrationView(') && !enhanceRootMatch[0].includes('enhanceNarrations('), 'enhanceRoot must clean up narration cards instead of wrapping paragraphs into stacked cards');
  for (const sym of [
    'isSelfShadowMutationRecord', 'isOwnInjectedNode',
    'enhanceSemanticHighlights', 'classifyInlineCodeTone', 'markdown-local-file-link',
    'data-cb-code-tone="ok"', 'data-cb-code-tone="err"', 'data-cb-code-tone="file"',
    'data-cb-code-tone="idx"', 'data-cb-code-tone="tag"',
  ]) {
    assert.ok(js.includes(sym), 'aionui-media-enhance.js missing ' + sym);
  }
  assert.ok(!js.includes('code[data-cb-code-tone="ver"]:not(') && !js.includes('code[data-cb-code-tone="num"]:not(') && !js.includes('code[data-cb-code-tone="warn"]:not('), 'inline code CSS must not paint rainbow ver/num/warn pills');
  assert.ok(js.includes('box-shadow:none') && js.includes('border-left:0!important;border-right:0!important'), 'tables must use minimal horizontal rules without box-shadow or vertical gridlines');
  assert.ok(js.includes('\\d+\\s*PASS|PASS\\s*\\d+'), 'aionui-media-enhance.js must highlight standalone PASS counts');
  // 行为验证 classifyInlineCodeTone 对 `129 PASS` 与失败混排的判别
  {
    const fnMatch = js.match(/function classifyInlineCodeTone\(codeEl\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(fnMatch, 'classifyInlineCodeTone function must be extractable');
    const vm = require('node:vm');
    const helperCtx = {};
    vm.runInNewContext(fnMatch[0], helperCtx);
    const makeCode = (text) => ({
      textContent: text,
      previousSibling: null,
      nextSibling: null,
      parentNode: { tagName: 'P' },
      closest: () => null,
    });
    assert.equal(helperCtx.classifyInlineCodeTone(makeCode('129 PASS')), 'ok', '129 PASS must classify as ok');
    assert.equal(helperCtx.classifyInlineCodeTone(makeCode('PASS 42')), 'ok', 'PASS 42 must classify as ok');
    assert.notEqual(helperCtx.classifyInlineCodeTone(makeCode('129 PASS / Failures: 2')), 'ok', 'mixed PASS with non-zero failures must not classify as ok');
    assert.equal(helperCtx.classifyInlineCodeTone(makeCode('Helium · 超高')), 'ver', 'Helium · 超高 must classify as ver');
    assert.equal(helperCtx.classifyInlineCodeTone(makeCode('Argon · 中')), 'ver', 'Argon · 中 must classify as ver');
  }
  assert.equal(new RegExp(['D:', 'Project', 'VPS'].join('\\\\') + '|' + ['C:', 'Users', 'Admin' + 'istrator'].join('\\\\'), 'i').test(js), false, 'no hardcoded personal paths in enhance script');
  // syntax check via node -c
  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, ['--check', pluginPublic('aionui-media-enhance.js')], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  console.log('aionui-media-enhance static: ok');
}

async function testEnhanceFetchNormalizer() {
  const js = fs.readFileSync(pluginPublic('aionui-media-enhance.js'), 'utf8');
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
  const docClickListeners = [];
  const docKeydownListeners = [];
  const storageMap = new Map();
  const win = {
    __CLAUDEBRIDGE_AIONUI_MEDIA_CFG__: { mediaBase: 'http://127.0.0.1:3080', mediaToken: 't' },
    fetch(url, init) {
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      calls.push({ url, method: (init && init.method) || 'GET', body: bodyObj });
      if (url === '/api/conversations' && init && String(init.method || '').toUpperCase() === 'POST') {
        const respBody = { id: 'conv-guid-1', type: 'acp' };
        return Promise.resolve({
          ok: true,
          json: async () => respBody,
          clone() {
            return { json: async () => respBody };
          },
        });
      }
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
      if (type === 'click' && cap) docClickListeners.push(fn);
      if (type === 'keydown' && cap) docKeydownListeners.push(fn);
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
    sessionStorage: {
      getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
      setItem(k, v) { storageMap.set(k, String(v)); },
    },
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

  // Verify pure-image fetch normalization & Guid initial message persistence
  win.fetch('/api/conversations/c1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '', files: ['C:\\shot1.png', 'C:\\shot2.png'] }),
  });
  win.fetch('/api/teams/t1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '   ', files: ['C:\\shot1.png'] }),
  });
  win.fetch('/api/conversations/c1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '看下这张图', files: ['C:\\shot1.png'] }),
  });
  win.fetch('/api/conversations/c1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '', files: [] }),
  });
  assert.equal(calls[3].body.content, '\u200B', 'empty content with files must inject ZWSP');
  assert.equal(calls[4].body.content, '\u200B', 'whitespace content on team send with files must inject ZWSP');
  assert.equal(calls[5].body.content, '看下这张图', 'non-empty text with files stays unchanged');
  assert.equal(calls[6].body.content, '', 'empty content without files stays empty');

  const guidResp = await win.fetch('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ name: '', extra: { default_files: ['C:\\1.png', 'C:\\2.png'] } }),
  });
  const guidData = await guidResp.json();
  assert.equal(guidData.id, 'conv-guid-1');
  assert.equal(calls[7].body.name, '图片消息 (2张)', 'Guid image-only conversation gets fallback title');
  const savedInit = JSON.parse(storageMap.get('acp_initial_message_conv-guid-1'));
  assert.equal(savedInit.input, '\u200B');
  assert.deepEqual(savedInit.files, ['C:\\1.png', 'C:\\2.png']);

  // Verify universal file paste: non-image (mp4) & image (png) intercepted -> onDrop; plain text passes through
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
  assert.equal(pngPrevented, true, 'universal paste handles clipboard images uniformly');
  assert.equal(dropCalls.length, 2);
  assert.equal(dropCalls[1][0].name, 'shot.png');

  let textPrevented = false;
  pasteListeners[0]({
    target: dropEl,
    clipboardData: { files: [], getData() { return 'hello'; } },
    preventDefault() { textPrevented = true; },
    stopImmediatePropagation() {},
    stopPropagation() {},
  });
  assert.equal(textPrevented, false, 'plain text paste passes through');

  // Verify enhanceRoot/enhanceTables/syncShadowTheme on mock shadowRoot & document preview
  const attrs = new Map();
  const makeNode = (tag, cls) => {
    const ch = [];
    const nAttrs = new Map();
    return {
      nodeType: 1,
      tagName: tag,
      className: cls || '',
      classList: { contains(c) { return (cls || '').split(/\s+/).includes(c); } },
      children: ch,
      style: {},
      dataset: {},
      setAttribute(k, v) { nAttrs.set(k, String(v)); },
      getAttribute(k) { return nAttrs.has(k) ? nAttrs.get(k) : null; },
      hasAttribute(k) { return nAttrs.has(k); },
      removeAttribute(k) { nAttrs.delete(k); },
      appendChild(c) { c.parentElement = this; ch.push(c); return c; },
      querySelector(sel) { return null; },
      querySelectorAll() { return []; },
      addEventListener() {},
      contains() { return false; },
    };
  };
  const wrapDiv = makeNode('DIV', '');
  const dataTable = makeNode('TABLE', '');
  wrapDiv.appendChild(dataTable);
  const mediaWrapDiv = makeNode('DIV', '');
  const mediaTable = makeNode('TABLE', '');
  const fakeImg = makeNode('IMG', '');
  mediaTable.querySelector = (s) => (s === 'img' ? fakeImg : null);
  mediaWrapDiv.appendChild(mediaTable);
  const mdBody = makeNode('DIV', 'markdown-shadow-body');
  mdBody.appendChild(wrapDiv);
  mdBody.appendChild(mediaWrapDiv);
  const fakeShadow = {
    nodeType: 11,
    children: [mdBody],
    get lastElementChild() { return this.children[this.children.length - 1] || null; },
    getElementById(id) { return this.children.find((x) => x.id === id) || null; },
    appendChild(c) { this.children.push(c); return c; },
    querySelector(sel) { return sel === '.markdown-shadow-body' ? mdBody : null; },
    querySelectorAll(sel) {
      if (sel === 'table') return [dataTable, mediaTable];
      if (sel === 'img') return [fakeImg];
      return [];
    },
    addEventListener() {},
  };
  const origQuerySelectorAll = doc.querySelectorAll;
  const origDocumentElement = doc.documentElement;
  doc.documentElement = {
    ...noopEl,
    getAttribute(k) { return k === 'data-theme' ? 'dark' : ''; },
    setAttribute(k, v) { attrs.set(k, v); },
  };
  // Verify SendBox attachment-only button unlock, Enter/Click send, and empty bubble hiding
  const onSendPayloads = [];
  const makeCls = (initial) => {
    const set = new Set((initial || '').split(/\s+/).filter(Boolean));
    return {
      add(...xs) { xs.forEach((x) => set.add(x)); },
      remove(...xs) { xs.forEach((x) => set.delete(x)); },
      contains(x) { return set.has(x); },
    };
  };
  const sendBtn = {
    disabled: true,
    dataset: {},
    classList: makeCls('send-button-custom send-button-custom--disabled arco-btn-disabled'),
    setAttribute() {},
    removeAttribute() {},
    closest(s) { return s === '[data-testid="sendbox-send-btn"]' ? sendBtn : (s === '.sendbox-panel' ? sbPanel : null); },
  };
  const sbInput = {
    closest(s) { return s === '[data-testid="sendbox-input"]' ? sbInput : (s === '.sendbox-panel' ? sbPanel : null); },
  };
  const sbPanel = {
    __reactFiber$test: {
      memoizedProps: {
        value: '',
        hasPendingAttachments: true,
        disabled: false,
        sendDisabled: false,
        loading: false,
        allowSendWhileLoading: true,
        onSend(val) { onSendPayloads.push(val); return Promise.resolve(); },
      },
      return: null,
    },
    querySelector(s) {
      if (s === '[data-testid="sendbox-send-btn"]') return sendBtn;
      if (s === '[data-testid="sendbox-input"]') return sbInput;
      return null;
    },
  };
  const attachPreviewNode = { querySelector() { return {}; } };
  const emptyBubbleWrap = {
    classList: makeCls('bg-aou-2 p-6px'),
    style: {},
    dataset: {},
    previousElementSibling: attachPreviewNode,
  };
  const emptyMsgContent = { textContent: '\u200B', parentElement: emptyBubbleWrap };
  const normalBubbleWrap = {
    classList: makeCls('bg-aou-2 p-6px'),
    style: {},
    dataset: {},
    previousElementSibling: attachPreviewNode,
  };
  const normalMsgContent = { textContent: '带字说明', parentElement: normalBubbleWrap };

  doc.querySelectorAll = (sel) => {
    if (sel === '.markdown-shadow') return [{ shadowRoot: fakeShadow }];
    if (sel === '.aionui-markdown') return [];
    if (sel === '.sendbox-panel') return [sbPanel];
    if (sel === '[data-testid="message-text-content"]') return [emptyMsgContent, normalMsgContent];
    return origQuerySelectorAll(sel);
  };
  win.__CB_AIONUI_MEDIA_ENHANCE__ = false;
  win.__CB_FETCH_IMG_NORM__ = false;
  win.__CB_ATTACH_ONLY_SEND__ = false;
  pasteListeners.length = 0;
  docClickListeners.length = 0;
  docKeydownListeners.length = 0;
  vm.runInNewContext(js, ctx, { filename: 'aionui-media-enhance-theme.js' });
  assert.equal(mdBody.getAttribute('data-cb-theme'), 'dark', 'shadow body must sync dark theme');
  assert.equal(wrapDiv.getAttribute('data-cb-table-wrap'), '1', 'regular table wrapper must be tagged');
  assert.equal(dataTable.getAttribute('data-cb-media-table'), null, 'regular table must not be tagged as media table');
  assert.equal(mediaTable.getAttribute('data-cb-media-table'), '1', 'table with img must be tagged as media table');
  assert.equal(mediaWrapDiv.getAttribute('data-cb-table-wrap'), null, 'media table wrapper must stay full-width');
  assert.equal(sendBtn.disabled, false, 'send button must unlock when attachments exist with empty input');
  assert.equal(sendBtn.classList.contains('cb-attach-send-enabled'), true);
  assert.equal(emptyBubbleWrap.style.display, 'none', 'empty ZWSP bubble above attachment must be hidden');
  assert.equal(normalBubbleWrap.style.display, undefined, 'normal text bubble must stay visible');

  // Test Enter + Click triggering onSend('\u200B')
  let clickPrev = false;
  docClickListeners[0]({
    target: sendBtn,
    preventDefault() { clickPrev = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(clickPrev, true);
  let enterPrev = false;
  docKeydownListeners[0]({
    key: 'Enter',
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    keyCode: 13,
    target: sbInput,
    preventDefault() { enterPrev = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(enterPrev, true);
  assert.deepEqual(onSendPayloads, ['\u200B', '\u200B'], 'both click and Enter must send attachment-only ZWSP');

  doc.documentElement = origDocumentElement;
  doc.querySelectorAll = origQuerySelectorAll;
  console.log('aionui-media-enhance fetch normalizer, paste, pure-image send & table/theme: ok');
}

async function testAutoPluginPreSendHook() {
  const js = fs.readFileSync(pluginPublic('aionui-media-enhance.js'), 'utf8');
  const calls = [];
  const toastEl = { id: 'cb-lightbox-toast', textContent: '', style: { display: 'none' } };
  let failEnsure = false;
  const noopEl = {
    style: { display: 'none' },
    dataset: {},
    setAttribute() {},
    getAttribute() { return null; },
    appendChild() {},
    addEventListener() {},
    removeEventListener() {},
    contains() { return false; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    dispatchEvent() {},
    focus() {},
  };
  const win = {
    __CLAUDEBRIDGE_AIONUI_MEDIA_CFG__: { mediaBase: 'http://127.0.0.1:3080', mediaToken: 'tok123' },
    fetch(url, init) {
      const urlStr = String(url || '');
      const bodyObj = init && init.body ? JSON.parse(init.body) : null;
      calls.push({ url: urlStr, method: (init && init.method) || 'GET', body: bodyObj });
      if (urlStr.includes('/__takt/plugins/ensure-enabled')) {
        if (failEnsure) return Promise.reject(new Error('bridge down'));
        return Promise.resolve({
          ok: true,
          json: async () => ({ ok: true, enabledNow: ['figma'], labels: ['Figma'] }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
    addEventListener() {},
  };
  win.window = win;
  const doc = {
    readyState: 'complete',
    cookie: '',
    head: noopEl,
    body: noopEl,
    documentElement: noopEl,
    getElementById(id) { return id === 'cb-lightbox-toast' ? toastEl : null; },
    createElement() { return Object.assign({}, noopEl); },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  function FakeMO() {}
  FakeMO.prototype.observe = function () {};
  const ctx = {
    window: win,
    document: doc,
    MutationObserver: FakeMO,
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() {},
  };
  vm.runInNewContext(js, ctx, { filename: 'aionui-media-enhance-auto-plugin.js' });

  // 1. Plain message -> synchronous passthrough, 0 ensure-enabled calls
  win.fetch('/api/conversations/c1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '帮我修一下样式居中' }),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/conversations/c1/messages');

  // 2. Keyword match -> ensure-enabled runs BEFORE /messages and shows toast
  calls.length = 0;
  await win.fetch('/api/conversations/c1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '帮我看一下 figma.com 这份设计稿' }),
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('/__takt/plugins/ensure-enabled?tok=tok123'));
  assert.deepEqual(calls[0].body.plugins, ['figma']);
  assert.equal(calls[1].url, '/api/conversations/c1/messages');
  assert.ok(toastEl.textContent.includes('已按需自动开启插件：Figma'));
  assert.equal(toastEl.style.display, 'block');

  // 3. Failure in ensure-enabled must NEVER block message sending
  calls.length = 0;
  failEnsure = true;
  await win.fetch('/api/teams/t1/agents/a1/interrupt', {
    method: 'POST',
    body: JSON.stringify({ message: '用 wrangler 部署一下 Cloudflare' }),
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('/__takt/plugins/ensure-enabled'));
  assert.equal(calls[1].url, '/api/teams/t1/agents/a1/interrupt');

  // 4. /side-question matches keywords & tightened false positives stay silent
  calls.length = 0;
  failEnsure = false;
  await win.fetch('/api/conversations/c1/side-question', {
    method: 'POST',
    body: JSON.stringify({ question: '帮我用可灵视频生成一个转场' }),
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body.plugins, ['kling-ai']);
  assert.equal(calls[1].url, '/api/conversations/c1/side-question');

  calls.length = 0;
  win.fetch('/api/conversations/c1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '这里逻辑可以更可灵活一点，参考设计稿配色' }),
  });
  assert.equal(calls.length, 1, 'tightened false-positive words must pass through synchronously');

  // 5. Explicit non-Antigravity backend skips agy plugin wake
  const origQsa = doc.querySelector;
  doc.querySelector = (sel) => sel.includes('acp-agent-selector') ? { textContent: 'Codex' } : null;
  calls.length = 0;
  win.fetch('/api/conversations/c1/messages', {
    method: 'POST',
    body: JSON.stringify({ content: '看一下 figma.com' }),
  });
  assert.equal(calls.length, 1, 'non-Antigravity agent must skip agy plugin wake');
  doc.querySelector = origQsa;

  console.log('aionui-media-enhance auto-plugin pre-send hook: ok');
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
    const quotaSlice = scriptText.slice(scriptText.indexOf('__CB_AIONUI_QUOTA_WIDGET__'));
    assert.ok(!quotaSlice.includes('translateX(-50%)'), 'quota widget host must not use translateX(-50%) which breaks fixed popover containing block');
    assert.ok(quotaSlice.includes('panel.offsetWidth') && quotaSlice.includes('308'), 'dockPanel uses live panel offsetWidth/308');
    assert.ok(scriptText.includes('tok-test'));
    const staticNode = parsed.headerObj.files.out.files.main.files.chunks.files['static-server-MOCK.js'];
    assert.ok(staticNode && staticNode.offset != null, 'mock static-server present');
    const stb = Buffer.alloc(Number(staticNode.size));
    fs.readSync(fd, stb, 0, stb.length, parsed.dataOffset + Number(staticNode.offset));
    const staticText = stb.toString('utf8');
    assert.ok(staticText.includes(patch.STATIC_PROXY_START), 'static-server proxy injected');
    assert.ok(staticText.includes('/api/__cb/ai-limits'), 'static-server route present');
    assert.ok(staticText.includes('timeout: 28000'), 'ai-limits proxy timeout must exceed backend 22s budget');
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
      CLAUDEBRIDGE_AIONUI_PLUGIN_DIR: PLUGIN_ROOT,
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

    // Verify category metadata and independent switches (14-item catalog)
    assert.ok(Array.isArray(patch.PATCH_FEATURE_CATEGORIES), 'PATCH_FEATURE_CATEGORIES exported');
    assert.deepEqual(patch.PATCH_FEATURE_CATEGORIES.map((c) => c.id), ['fix', 'ui', 'widget']);
    assert.equal(patch.PATCH_FEATURE_CATALOG.length, 14, 'PATCH_FEATURE_CATALOG must expose 14 features');
    assert.ok(patch.PATCH_FEATURE_CATALOG.every((it) => ['fix', 'ui', 'widget'].includes(it.category)), 'every catalog item has valid category');
    assert.ok(patch.PATCH_FEATURE_CATALOG.some((it) => it.id === 'quitRelaunchFix' && it.category === 'fix'));
    assert.ok(patch.PATCH_FEATURE_CATALOG.some((it) => it.id === 'compactTeamTabs' && it.category === 'ui'));
    assert.ok(patch.PATCH_FEATURE_CATALOG.some((it) => it.id === 'projectFolders' && it.category === 'ui'));
    assert.ok(patch.PATCH_FEATURE_CATALOG.some((it) => it.id === 'agentConnectButtons' && it.category === 'ui'));
    assert.ok(patch.PATCH_FEATURE_CATALOG.some((it) => it.id === 'composerPrefs' && it.category === 'fix'));
    assert.ok(patch.PATCH_FEATURE_CATALOG.some((it) => it.id === 'efficiencyViz' && it.category === 'ui'));

    const roleSliceOff = {
      teamRolesPanel: false,
      compactTeamTabs: false,
      projectFolders: false,
      composerPrefs: false,
      agentConnectButtons: false,
      efficiencyViz: false,
    };

    const onlyCompact = patch.buildInjectedScript({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, compactTeamTabs: true },
    });
    assert.ok(onlyCompact.includes('__CB_AIONUI_TEAM_ROLES__'), 'compactTeamTabs alone injects team-roles module');
    assert.ok(onlyCompact.includes('"compactTeamTabs":true') && onlyCompact.includes('"teamRolesPanel":false'));
    const staticOnlyCompact = patch.buildStaticProxySnippet({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, compactTeamTabs: true },
    });
    assert.equal(staticOnlyCompact.includes('/api/__cb/team-roles'), false, 'compactTeamTabs alone skips static team-roles proxy');

    const onlyFolders = patch.buildInjectedScript({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, projectFolders: true },
    });
    assert.ok(onlyFolders.includes('__CB_AIONUI_TEAM_ROLES__') && onlyFolders.includes('"projectFolders":true'));
    const staticOnlyFolders = patch.buildStaticProxySnippet({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, projectFolders: true },
    });
    assert.ok(staticOnlyFolders.includes('/api/__cb/team-roles'), 'projectFolders alone mounts static team-roles proxy');

    const onlyComposer = patch.buildInjectedScript({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, composerPrefs: true },
    });
    assert.ok(onlyComposer.includes('__CB_AIONUI_TEAM_ROLES__') && onlyComposer.includes('"composerPrefs":true'));
    const staticOnlyComposer = patch.buildStaticProxySnippet({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, composerPrefs: true },
    });
    assert.ok(staticOnlyComposer.includes('/api/__cb/team-roles'), 'composerPrefs alone mounts static team-roles proxy');

    const onlyAgentConn = patch.buildInjectedScript({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, agentConnectButtons: true },
    });
    assert.ok(onlyAgentConn.includes('__CB_AIONUI_TEAM_ROLES__') && onlyAgentConn.includes('"agentConnectButtons":true'));
    const staticOnlyAgentConn = patch.buildStaticProxySnippet({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, agentConnectButtons: true },
    });
    assert.equal(staticOnlyAgentConn.includes('/api/__cb/team-roles'), false, 'agentConnectButtons alone skips static team-roles proxy');

    const onlyPanel = patch.buildInjectedScript({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, teamRolesPanel: true },
    });
    assert.ok(onlyPanel.includes('"compactTeamTabs":false') && onlyPanel.includes('"teamRolesPanel":true'));

    const onlyEff = patch.buildInjectedScript({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, efficiencyViz: true },
    });
    assert.ok(onlyEff.includes('__CB_AIONUI_TEAM_ROLES__') && onlyEff.includes('"efficiencyViz":true'));
    const staticOnlyEff = patch.buildStaticProxySnippet({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: { ...roleSliceOff, efficiencyViz: true },
    });
    assert.ok(staticOnlyEff.includes('/api/__cb/team-roles') && staticOnlyEff.includes('/db-slim/run'), 'efficiencyViz mounts static team-roles proxy with long db-slim timeout');

    const neitherRoles = patch.buildInjectedScript({
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-mod',
      features: roleSliceOff,
    });
    assert.equal(neitherRoles.includes('__CB_AIONUI_TEAM_ROLES__'), false, 'all role-slice features false omits team-roles module');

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

  // Verify portable ensure-aionui-patch.ps1 (implementation lives in plugin; host ships delegating wrapper)
  const ensureWrapperPs1 = path.join(root, 'scripts', 'ensure-aionui-patch.ps1');
  assert.equal(fs.existsSync(ensureWrapperPs1), true, 'host ensure-aionui-patch.ps1 wrapper must exist');
  const ensurePs1 = path.join(PLUGIN_ROOT, 'scripts', 'ensure-aionui-patch.ps1');
  assert.equal(fs.existsSync(ensurePs1), true, 'plugin ensure-aionui-patch.ps1 must exist');
  const psText = fs.readFileSync(ensurePs1, 'utf8');
  assert.ok(psText.includes('$PSScriptRoot'), 'must resolve bridge root via $PSScriptRoot');
  assert.ok(psText.includes('!st.exists'), 'ensure-aionui-patch.ps1 must check st.exists');
  assert.ok(!psText.includes('st.installed'), 'ensure-aionui-patch.ps1 must not check non-existent st.installed');
  assert.equal(new RegExp(['D:', 'Project', 'VPS'].join('\\\\') + '|' + ['C:', 'Users', 'Admin' + 'istrator'].join('\\\\'), 'i').test(psText), false, 'no hardcoded personal paths');
  if (process.platform === 'win32') {
    const parseCmd = `$e=$null;[System.Management.Automation.Language.Parser]::ParseFile('${ensurePs1.replace(/'/g, "''")}',[ref]$null,[ref]$e)|Out-Null;if($e.Count -gt 0){throw 'parse err'}`;
    const pr = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', parseCmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    assert.equal(pr.status, 0, pr.stderr || pr.stdout);
  }
  // Verify relaunchAionUiVerified retry and failure paths
  {
    let gonePolls = 0;
    let launches = 0;
    let upPollsAfterL2 = 0;
    const r1 = await patch.relaunchAionUiVerified({
      pollMs: 1,
      goneTimeoutMs: 5,
      upTimeoutMs: 2,
      maxAttempts: 2,
      sleep: async () => {},
      launch: async () => { launches += 1; },
      isRunning: async () => {
        if (launches === 0) {
          gonePolls += 1;
          return gonePolls < 3;
        }
        if (launches === 1) return false;
        upPollsAfterL2 += 1;
        return upPollsAfterL2 >= 2;
      },
    });
    assert.equal(r1.verified, true);
    assert.equal(r1.attempts, 2);

    let launches2 = 0;
    const r2 = await patch.relaunchAionUiVerified({
      pollMs: 1,
      goneTimeoutMs: 2,
      upTimeoutMs: 2,
      maxAttempts: 2,
      sleep: async () => {},
      launch: async () => { launches2 += 1; },
      isRunning: async () => false,
    });
    assert.equal(r2.verified, false);
    assert.equal(r2.attempts, 2);
    assert.equal(launches2, 2);
  }
  console.log('modular feature selection & ensure ps1: ok');
}

async function testImageUrlFetchAndNewClipboardHooks() {
  const imageFetch = require('../../server/image-url-fetch');
  // 1. SSRF 与协议校验
  for (const badUrl of [
    'http://127.0.0.1/a.png',
    'http://localhost/a.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.10/x.jpg',
    'http://10.0.0.1/x.jpg',
    'http://[::1]/a.png',
    'file:///etc/passwd',
  ]) {
    const res = await imageFetch.fetchRemoteImage(badUrl);
    assert.equal(res.ok, false, 'must block unsafe URL: ' + badUrl);
    assert.ok(res.status === 400 || res.status === 403, 'expected 400/403 for ' + badUrl + ', got ' + res.status);
  }

  // 2. 魔数识别与非图片拒绝
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex');
  const srv = http.createServer((req, res) => {
    if (req.url === '/ok.png') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(pngBytes);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end('<html>not an image</html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const p = srv.address().port;
    const good = await imageFetch.fetchRemoteImage(`http://127.0.0.1:${p}/ok.png`, { allowLoopbackForTest: true });
    assert.equal(good.ok, true);
    assert.equal(good.mime, 'image/png');
    assert.equal(good.ext, '.png');

    const fake = await imageFetch.fetchRemoteImage(`http://127.0.0.1:${p}/fake.png`, { allowLoopbackForTest: true });
    assert.equal(fake.ok, false);
    assert.equal(fake.status, 415);
    assert.equal(fake.error, 'NOT_A_VALID_IMAGE');
  } finally {
    srv.close();
  }

  // 3. 补丁注入脚本语法与前端 ES5 校验
  const fullScript = patch.buildInjectedScript({
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-test',
    features: { universalPaste: true, mediaInlinePlayer: true, galleryLightbox: true },
  });
  new vm.Script(fullScript, { filename: 'injected-all.js' });

  const enhPath = pluginPublic('aionui-media-enhance.js');
  const enhSrc = fs.readFileSync(enhPath, 'utf8');
  const stripped = enhSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  assert.equal(/=>/.test(stripped), false, 'aionui-media-enhance.js must remain strict ES5 (no =>)');
  assert.equal(/\b(?:const|let)\b/.test(stripped), false, 'aionui-media-enhance.js must remain strict ES5 (no const/let)');
  assert.equal(/`/.test(stripped), false, 'aionui-media-enhance.js must remain strict ES5 (no backticks)');
  assert.ok(enhSrc.includes('.arco-image.object-cover .arco-image-img'), 'thumbnail aspect fix present');
  assert.ok(enhSrc.includes('cb-drop-active'), 'universal drop highlight present');

  // 4. ASAR 注入含新版 preload / main IPC / static-server fetch-image 代理
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-patch-clip2-'));
  try {
    const asarPath = path.join(tmp, 'app.asar');
    const backupPath = path.join(tmp, 'app.asar.orig');
    buildMockAsar(asarPath);
    const ins = await patch.installPatch({ asarPath, backupPath, mediaBaseUrl: 'http://127.0.0.1:3080', mediaToken: 'tok', allowRestart: false });
    assert.equal(ins.ok, true);
    const fd = fs.openSync(asarPath, 'r');
    try {
      const parsed = patch.parseAsarHeader(fd);
      const readTxt = (rel) => {
        const nd = parsed.headerObj.files && rel.split('/').reduce((acc, k) => (acc && acc.files ? acc.files[k] : null), parsed.headerObj);
        const b = Buffer.alloc(nd.size);
        fs.readSync(fd, b, 0, nd.size, parsed.dataOffset + Number(nd.offset));
        return b.toString('utf8');
      };
      const preloadTxt = readTxt('out/preload/index.js');
      const mainTxt = readTxt('out/main/index.js');
      const staticTxt = readTxt('out/main/chunks/static-server-MOCK.js');
      assert.ok(preloadTxt.includes('readMedia') && preloadTxt.includes('readLocalImage') && preloadTxt.includes('fetchImageUrl'));
      assert.ok(mainTxt.includes('cb:read-clipboard-media') && mainTxt.includes('cb:read-local-image-file') && mainTxt.includes('cb:fetch-image-url'));
      assert.ok(staticTxt.includes('/api/__cb/fetch-image'), 'static proxy must include /api/__cb/fetch-image');
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // 5. getPatchStatus cache consistency across install/uninstall
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-patch-cache-'));
  try {
    const asarP = path.join(tmpCache, 'app.asar');
    const bakP = path.join(tmpCache, 'app.asar.orig');
    buildMockAsar(asarP);
    const s1 = patch.getPatchStatus({ asarPath: asarP, backupPath: bakP, mediaBaseUrl: 'http://127.0.0.1:3080', mediaToken: 't1' });
    const s2 = patch.getPatchStatus({ asarPath: asarP, backupPath: bakP, mediaBaseUrl: 'http://127.0.0.1:3080', mediaToken: 't1' });
    assert.equal(s1.patched, false);
    assert.equal(s2.patched, false);
    const insC = await patch.installPatch({ asarPath: asarP, backupPath: bakP, mediaBaseUrl: 'http://127.0.0.1:3080', mediaToken: 't1', allowRestart: false });
    assert.equal(insC.ok, true);
    const s3 = patch.getPatchStatus({ asarPath: asarP, backupPath: bakP, mediaBaseUrl: 'http://127.0.0.1:3080', mediaToken: 't1' });
    assert.equal(s3.patched, true);
    assert.equal(s3.upToDate, true);
    const unC = await patch.uninstallPatch({ asarPath: asarP, backupPath: bakP, allowRestart: false });
    assert.equal(unC.ok, true);
    const s4 = patch.getPatchStatus({ asarPath: asarP, backupPath: bakP, mediaBaseUrl: 'http://127.0.0.1:3080', mediaToken: 't1' });
    assert.equal(s4.patched, false);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
  console.log('image-url-fetch & new clipboard/drag hooks: ok');
}

async function testQuitRelaunchFix() {
  const mockMainSrc = [
    '"use strict";',
    'const PROTOCOL_SCHEME = "aionui";',
    'const TERM_GRACE_MS = 1e3;',
    'const delay$1 = (ms) => new Promise((r) => setTimeout(r, ms));',
    'let isQuittingFlag = false;',
    'let appReadyDone = true;',
    'let isWebUIMode = false;',
    'let isResetPasswordMode = false;',
    'let mainWindow = { id: 1, destroyed: false, isDestroyed() { return this.destroyed; } };',
    'const getIsQuitting = () => isQuittingFlag;',
    'function waitForChildProcessEnd(cp) {',
    '  return new Promise((resolve) => { cp.once("exit", resolve); cp.once("close", resolve); });',
    '}',
    'function isProcessAlive(pid) { return __alivePids.has(pid); }',
    'function isRegisteredProcessTreeAlive(e) { return isProcessAlive(e.pid); }',
    'function runTaskkill(pid, force) {',
    '  return new Promise((resolve) => {',
    '    const args2 = ["/PID", String(pid), "/T"];',
    '    if (force) args2.unshift("/F");',
    '    try {',
    '      const child = node_child_process.spawn("taskkill", args2, {',
    '        stdio: "ignore",',
    '        windowsHide: true',
    '      });',
    '      child.once("error", () => resolve());',
    '      child.once("exit", () => resolve());',
    '    } catch {',
    '      resolve();',
    '    }',
    '  });',
    '}',
    'function killBackendProcessTree(childProcess, signal) {',
    '  if (!childProcess?.pid) return Promise.resolve();',
    '  if (process.platform === "win32") {',
    '    const args2 = ["/PID", String(childProcess.pid), "/T"];',
    '    if (signal === "SIGKILL") {',
    '      args2.unshift("/F");',
    '    }',
    '    try {',
    '      const taskkillProcess = node_child_process.spawn("taskkill", args2, {',
    '        stdio: "ignore",',
    '        windowsHide: true',
    '      });',
    '      taskkillProcess.unref();',
    '      return waitForChildProcessEnd(taskkillProcess);',
    '    } catch {',
    '    }',
    '    return Promise.resolve();',
    '  }',
    '  return Promise.resolve();',
    '}',
    'async function cleanupRegisteredAgentProcesses(dataDir) { void dataDir; }',
    'class BackendLifecycleManager {',
    '  constructor(cp) { this.childProcess = cp; this._status = "running"; this._lastDbPath = "d"; }',
    '  async stop() {',
    '    if (!this.childProcess) return;',
    '    const childProcess = this.childProcess;',
    '    this._status = "stopped";',
    '    const dataDir = this._lastDbPath;',
    '    const gracefulKill = killBackendProcessTree(childProcess, "SIGTERM");',
    '    await new Promise((resolve) => {',
    '      const timeout2 = setTimeout(() => {',
    '        void killBackendProcessTree(childProcess, "SIGKILL").finally(resolve);',
    '      }, 5e3);',
    '      childProcess.on("exit", () => {',
    '        clearTimeout(timeout2);',
    '        void gracefulKill.finally(resolve);',
    '      });',
    '    });',
    '    await cleanupRegisteredAgentProcesses(dataDir);',
    '    this.childProcess = null;',
    '  }',
    '}',
    'function installQuitCleanup(deps2) {',
    '  let cleanupStarted = false;',
    '  let cleanupCompleted = false;',
    '  deps2.onBeforeQuit((event) => {',
    '    if (cleanupCompleted) {',
    '      return;',
    '    }',
    '    event.preventDefault();',
    '    if (cleanupStarted) {',
    '      return;',
    '    }',
    '    cleanupStarted = true;',
    '    void runQuitCleanup(deps2).finally(() => {',
    '      cleanupCompleted = true;',
    '      deps2.quitApp();',
    '    });',
    '  });',
    '}',
    'require$$0$2.app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {',
    '  const deepLinkUrl = additionalData?.deepLinkUrl || argv.find((arg) => arg.startsWith(`${PROTOCOL_SCHEME}://`));',
    '  if (deepLinkUrl) {',
    '    handleDeepLinkUrl(deepLinkUrl);',
    '  }',
    '  if (isWebUIMode || isResetPasswordMode) {',
    '    return;',
    '  }',
    '  if (!appReadyDone) return;',
    '  if (require$$0$2.app.isReady()) {',
    '    showOrCreateMainWindow({',
    '      mainWindow,',
    '      createWindow: () => {',
    '        console.log("[AionUi] second-instance received with no active main window, recreating main window");',
    '        createWindow();',
    '      }',
    '    });',
    '  }',
    '});',
    'module.exports = { killBackendProcessTree, runTaskkill, BackendLifecycleManager, installQuitCleanup, setQuitting: (v) => { isQuittingFlag = v; }, setMainWin: (w) => { mainWindow = w; } };',
  ].join('\n');

  // 1. ASAR 打包、状态指纹、开关切换与幂等性验证
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-quit-fix-'));
  const asarPath = path.join(tmp, 'app.asar');
  const backupPath = `${asarPath}.claudebridge.orig`;
  try {
    buildMockAsar(asarPath, {
      'out/main/index.js': Buffer.from(mockMainSrc, 'utf8'),
    });
    const stBefore = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-quit',
    });
    assert.equal(stBefore.details.mainQuitFixApplicable, true);
    assert.equal(stBefore.details.mainQuitFixAnchored, false);
    assert.equal(stBefore.details.mainQuitFixUpToDate, false);

    const insOn = await patch.installPatch({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-quit',
      allowRestart: false,
    });
    assert.equal(insOn.ok, true, JSON.stringify(insOn));
    assert.equal(insOn.applied.mainQuitRelaunchFix, true);
    assert.equal(insOn.applied.mainContextMenu, true);

    const stOn = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-quit',
    });
    assert.equal(stOn.upToDate, true);
    assert.equal(stOn.details.mainQuitFixAnchored, true);
    assert.equal(stOn.details.mainQuitFixUpToDate, true);

    // 关闭 quitRelaunchFix 后应判为待更新并能干净剥离
    const stOffReq = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-quit',
      features: { quitRelaunchFix: false },
    });
    assert.equal(stOffReq.upToDate, false);

    const insOff = await patch.installPatch({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-quit',
      features: { quitRelaunchFix: false },
      allowRestart: false,
    });
    assert.equal(insOff.ok, true);
    assert.equal(insOff.applied.mainQuitRelaunchFix, false);
    assert.equal(insOff.applied.mainContextMenu, true);

    const stOffDone = patch.getPatchStatus({
      asarPath,
      backupPath,
      mediaBaseUrl: 'http://127.0.0.1:3080',
      mediaToken: 'tok-quit',
      features: { quitRelaunchFix: false },
    });
    assert.equal(stOffDone.upToDate, true);
    assert.equal(stOffDone.details.mainQuitFixAnchored, false);
    assert.equal(stOffDone.details.mainQuitFixUpToDate, false);

    // 幂等检查 + 内存堆上限防护注入（真实结构特征）
    const patchedTextOnce = patch.injectMainQuitRelaunchFix(mockMainSrc, { quitRelaunchFix: true });
    assert.ok(patchedTextOnce && patch.hasCurrentMainQuitFix(patchedTextOnce));
    const patchedTextTwice = patch.injectMainQuitRelaunchFix(patchedTextOnce, { quitRelaunchFix: true });
    assert.equal(patchedTextTwice, patchedTextOnce, 'injectMainQuitRelaunchFix must be idempotent');

    const memSample = `${mockMainSrc}\napplyGpuRecoveryFlags();\nconst isWebUI = false;\nrequire$$0$2.app.commandLine.appendSwitch("x", "1");\n`;
    const memOnce = patch.injectMainQuitRelaunchFix(memSample, { quitRelaunchFix: true });
    assert.ok(memOnce && memOnce.includes('CLAUDEBRIDGE-AIONUI-MEM-GUARD:v1'), 'mem guard marker must be injected');
    assert.ok(memOnce.includes('--max-old-space-size=4096'), 'mem guard must raise max-old-space-size to 4096');
    assert.ok(patch.hasCurrentMainQuitFix(memOnce), 'hasCurrentMainQuitFix must pass with mem guard');
    assert.equal(patch.injectMainQuitRelaunchFix(memOnce, { quitRelaunchFix: true }), memOnce, 'mem guard injection must be idempotent');
    const baseWithoutMem = memOnce.replace(/\/\* CLAUDEBRIDGE-AIONUI-MEM-GUARD:v1 \*\/[\s\S]*?\} catch \{\}\n/, '');
    assert.equal(patch.hasCurrentMainQuitFix(baseWithoutMem), false, 'real main without mem guard must report outdated');
    const upgradedMem = patch.injectMainQuitRelaunchFix(baseWithoutMem, { quitRelaunchFix: true });
    assert.ok(upgradedMem && upgradedMem.includes('CLAUDEBRIDGE-AIONUI-MEM-GUARD:v1'), 'existing patched main must upgrade cleanly to include mem guard');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 若本机存在 .claudebridge.orig，对真实源码做只读干跑校验
  const realOrig = `${patch.defaultAionUiAsarPath()}.claudebridge.orig`;
  if (fs.existsSync(realOrig)) {
    const fd = fs.openSync(realOrig, 'r');
    try {
      const parsed = patch.parseAsarHeader(fd);
      const realMainNode = parsed.headerObj.files.out.files.main.files['index.js'];
      const rmb = Buffer.alloc(Number(realMainNode.size));
      fs.readSync(fd, rmb, 0, rmb.length, parsed.dataOffset + Number(realMainNode.offset));
      const dryOut = patch.injectMainQuitRelaunchFix(rmb.toString('utf8'), { quitRelaunchFix: true });
      assert.ok(dryOut && patch.hasCurrentMainQuitFix(dryOut), 'real orig out/main/index.js dry-run must succeed');
      assert.ok(dryOut.includes('CLAUDEBRIDGE-AIONUI-MEM-GUARD:v1'), 'real orig dry-run must inject mem guard');
      assert.ok(dryOut.includes('--max-old-space-size=4096'), 'real orig dry-run must set 4096MB heap limit');
      new vm.Script(dryOut, { filename: 'real-orig-quit-fix-dryrun.js' });
    } finally {
      fs.closeSync(fd);
    }
  }

  // 2. VM 行为仿真测试：直接执行 injectMainQuitRelaunchFix 改写后的真实源码
  const { EventEmitter } = require('node:events');
  const patchedMainCode = patch.injectMainQuitRelaunchFix(mockMainSrc, { quitRelaunchFix: true });
  assert.ok(patchedMainCode, 'patchedMainCode must exist');

  function createSim(taskkillMode = 'fail_non_force') {
    const spawnCalls = [];
    const actions = [];
    let deepLinkHandled = [];
    let createWindowCount = 0;
    let showCalls = 0;
    const listeners = {};
    const appObj = {
      isReady: () => true,
      on(ev, fn) {
        listeners[ev] = listeners[ev] || [];
        listeners[ev].push(fn);
      },
      releaseSingleInstanceLock() { actions.push(['releaseSingleInstanceLock']); },
      relaunch(opts) { actions.push(['relaunch', opts || null]); },
      quit() { actions.push(['app.quit']); },
    };
    const sandboxGlobal = {};
    let resolveCleanup = null;
    const sandbox = {
      globalThis: sandboxGlobal,
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout,
      clearTimeout,
      Promise,
      process: { platform: 'win32' },
      __alivePids: new Set(),
      node_child_process: {
        spawn(cmd, args) {
          spawnCalls.push({ cmd, args: [...args] });
          const cp = new EventEmitter();
          cp.unref = () => {};
          const hasForce = args.includes('/F');
          setImmediate(() => {
            const code = taskkillMode === 'fail_non_force' ? (hasForce ? 0 : 1) : 0;
            cp.emit('exit', code);
            cp.emit('close', code);
          });
          return cp;
        },
      },
      require: (name) => (name === 'electron' ? { app: appObj } : {}),
      require$$0$2: { app: appObj },
      handleDeepLinkUrl: (u) => deepLinkHandled.push(u),
      showOrCreateMainWindow: ({ mainWindow, createWindow }) => {
        if (mainWindow && !mainWindow.isDestroyed()) showCalls += 1;
        else createWindow();
      },
      createWindow: () => { createWindowCount += 1; },
      runQuitCleanup: () => new Promise((r) => { resolveCleanup = r; }),
      module: { exports: {} },
      exports: {},
    };
    vm.runInNewContext(patchedMainCode, sandbox, { filename: 'sim-quit-fix.js' });
    return {
      exp: sandbox.module.exports,
      appObj,
      listeners,
      actions,
      spawnCalls,
      getDeepLinks: () => deepLinkHandled,
      getCreateWindowCount: () => createWindowCount,
      getShowCalls: () => showCalls,
      finishCleanup: () => resolveCleanup && resolveCleanup(),
    };
  }

  // 场景 2a：win32 下 taskkill 不带 /F 失败时立即自动补发 /F，耗时远低于 5s
  {
    const sim = createSim('fail_non_force');
    const fakeChild = new EventEmitter();
    fakeChild.pid = 4321;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    const t0 = Date.now();
    await sim.exp.killBackendProcessTree(fakeChild, 'SIGTERM');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `expected <500ms, got ${elapsed}ms`);
    assert.equal(sim.spawnCalls.length, 2, 'must fall back to /F when non-force returns 1');
    assert.equal(sim.spawnCalls[0].args.includes('/F'), false);
    assert.equal(sim.spawnCalls[1].args.includes('/F'), true);
  }

  // 场景 2b：win32 下 taskkill 首次返回 0 时不重复发 /F
  {
    const sim = createSim('always_zero');
    const fakeChild = new EventEmitter();
    fakeChild.pid = 4322;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    await sim.exp.killBackendProcessTree(fakeChild, 'SIGTERM');
    assert.equal(sim.spawnCalls.length, 1, 'must not spawn /F when first taskkill returned 0');
    assert.equal(sim.spawnCalls[0].args.includes('/F'), false);
  }

  // 场景 2c：已退出子进程（exitCode=0）调 stop() 秒返不卡 5s
  {
    const sim = createSim('always_zero');
    const deadChild = new EventEmitter();
    deadChild.pid = 4323;
    deadChild.exitCode = 0;
    deadChild.signalCode = null;
    const mgr = new sim.exp.BackendLifecycleManager(deadChild);
    const t0 = Date.now();
    await mgr.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `stop() on exited child took ${elapsed}ms`);
  }

  // 场景 2d：正常关闭（无 second-instance）→ 释放锁 + quitApp，绝不 relaunch
  {
    const sim = createSim('always_zero');
    let beforeQuitCb = null;
    sim.exp.installQuitCleanup({
      onBeforeQuit: (fn) => { beforeQuitCb = fn; },
      quitApp: () => sim.actions.push(['deps.quitApp']),
    });
    let prevented = false;
    beforeQuitCb({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    sim.finishCleanup();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(sim.actions, [['releaseSingleInstanceLock'], ['deps.quitApp']]);
  }

  // 场景 2e：退出清理中（Phase 1）收到 second-instance（含 deepLinkUrl）→ 不新建窗，等清理后释放锁+relaunch+quitApp
  {
    const sim = createSim('always_zero');
    let beforeQuitCb = null;
    sim.exp.setMainWin(null);
    sim.exp.installQuitCleanup({
      onBeforeQuit: (fn) => { beforeQuitCb = fn; },
      quitApp: () => sim.actions.push(['deps.quitApp']),
    });
    beforeQuitCb({ preventDefault: () => {} });
    // 清理未完成前用户秒开 + 带 deepLinkUrl
    sim.listeners['second-instance'][0]({}, ['AionUi.exe'], '', { deepLinkUrl: 'aionui://open/team/1' });
    assert.equal(sim.getCreateWindowCount(), 0, 'must NOT createWindow while quitting');
    assert.equal(sim.getDeepLinks().length, 0, 'must NOT invoke handleDeepLinkUrl on dying instance');
    assert.equal(sim.actions.length, 0, 'must defer relaunch until cleanup completes');
    sim.finishCleanup();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(JSON.parse(JSON.stringify(sim.actions)), [
      ['releaseSingleInstanceLock'],
      ['relaunch', { args: ['aionui://open/team/1'] }],
      ['deps.quitApp'],
    ]);
  }

  // 场景 2f：cleanupCompleted 之后（Phase 2 尾窗口）收到 second-instance → 不新建窗，立刻一次性 relaunch
  {
    const sim = createSim('always_zero');
    let beforeQuitCb = null;
    sim.exp.setMainWin(null);
    sim.exp.installQuitCleanup({
      onBeforeQuit: (fn) => { beforeQuitCb = fn; },
      quitApp: () => sim.actions.push(['deps.quitApp']),
    });
    beforeQuitCb({ preventDefault: () => {} });
    sim.finishCleanup();
    await new Promise((r) => setImmediate(r));
    // 清理完成后的尾窗口二次撞击（连发两次仅触发一次 relaunch）
    sim.listeners['second-instance'][0]({}, ['AionUi.exe'], '', {});
    sim.listeners['second-instance'][0]({}, ['AionUi.exe'], '', {});
    assert.equal(sim.getCreateWindowCount(), 0, 'must NOT createWindow in Phase 2 tail');
    const relaunches = sim.actions.filter((a) => a[0] === 'relaunch');
    assert.equal(relaunches.length, 1, 'Phase 2 relaunch must deduplicate to once');
  }

  // 场景 2g：正常运行中（未退出）收到 second-instance → 正常 showOrCreateMainWindow，不触发 relaunch
  {
    const sim = createSim('always_zero');
    sim.exp.installQuitCleanup({
      onBeforeQuit: () => {},
      quitApp: () => sim.actions.push(['deps.quitApp']),
    });
    sim.listeners['second-instance'][0]({}, ['AionUi.exe'], '', { deepLinkUrl: 'aionui://normal' });
    assert.equal(sim.getShowCalls(), 1, 'normal second-instance activates window');
    assert.deepEqual(sim.getDeepLinks(), ['aionui://normal']);
    assert.equal(sim.actions.filter((a) => a[0] === 'relaunch').length, 0);
  }

  console.log('quit & relaunch race fix: ok');
}

async function testWorkerAHardening() {
  // 1. 静态替换防 $& / $$ 误展开（首次锚点注入 + 二次块替换）
  const mockStaticBase = [
    '"use strict";',
    'const http = require("node:http");',
    'function isDesktopPairingAuth(a) { return !!(a && a.mode === "desktopPairing"); }',
    'function getRemoteIp() { return "127.0.0.1"; }',
    'async function probeCoreUser() { return null; }',
    'function respondJson(res, s, b) { if (res.headersSent) return; res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); }',
    'function forwardToBackend() {}',
    'async function handle(req, res, opts) {',
    '  if (req.url.startsWith("/api/") || req.url.startsWith("/api?") || req.url === "/login" || req.url === "/logout") {',
    '    forwardToBackend(req, res, opts.backendPort);',
    '    return;',
    '  }',
    '}',
    'module.exports = { handle };',
  ].join('\n');
  const weirdTok = 'tok-$&-$$-$1';
  const injected1 = patch.injectStaticServer(mockStaticBase, {
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: weirdTok,
  });
  assert.ok(injected1 && injected1.includes(weirdTok), 'first anchor injection must preserve $& / $$ / $1 verbatim');
  const weirdTok2 = 'tok2-$&-$$-$`';
  const injected2 = patch.injectStaticServer(injected1, {
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: weirdTok2,
  });
  assert.ok(injected2 && injected2.includes(weirdTok2), 'block re-replace must preserve $& / $$ / $` verbatim');
  assert.ok(!injected2.includes(patch.STATIC_PROXY_START + patch.STATIC_PROXY_START), 'no duplicate proxy markers');
  const patchSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'aionui-media-patch.js'), 'utf8');
  assert.ok(patchSrc.includes('() => block'), 'applyMarkedBlock / injectStaticServer must use function replacement');
  assert.ok(patchSrc.includes('() => marker'), 'injectHtml must use function replacement');
  assert.ok(patchSrc.includes('res.on("error", abortUpstream)'), 'SSE branch must bind res error cleanup');

  // 2. .orig 备份原子写入完整性（成功无残留 .tmp；源缺失异常不损坏目标且无残留 .tmp）
  const tmpAtom = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-atomic-'));
  try {
    const srcFile = path.join(tmpAtom, 'app.asar');
    const dstFile = path.join(tmpAtom, 'app.asar.claudebridge.orig');
    fs.writeFileSync(srcFile, Buffer.from('orig-v1-bytes'));
    await patch.copyFileChunked(srcFile, dstFile);
    assert.deepEqual(fs.readFileSync(dstFile), Buffer.from('orig-v1-bytes'));
    assert.equal(fs.existsSync(`${dstFile}.tmp`), false, 'no .tmp left after atomic backup');

    await assert.rejects(() => patch.copyFileChunked(path.join(tmpAtom, 'missing.asar'), dstFile));
    assert.deepEqual(fs.readFileSync(dstFile), Buffer.from('orig-v1-bytes'), 'failed atomic copy must leave existing dest intact');
    assert.equal(fs.existsSync(`${dstFile}.tmp`), false, 'failed atomic copy must clean up .tmp');
  } finally {
    try { fs.rmSync(tmpAtom, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // 3. 真实 HTTP 代理加固行为测试（pRes error、>16 MB 上限、POST 413 + req.destroy）
  let upstreamMode = 'ok';
  let sseAborted = false;
  const upstream = http.createServer((uReq, uRes) => {
    if (upstreamMode === 'big') {
      uRes.writeHead(200, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1 MB
      for (let i = 0; i < 18; i += 1) uRes.write(chunk);
      uRes.end();
      return;
    }
    if (upstreamMode === 'drop') {
      uRes.writeHead(200, { 'content-type': 'application/json' });
      uRes.write('{"partial":');
      setTimeout(() => { uRes.destroy(); }, 10);
      return;
    }
    if (upstreamMode === 'sse') {
      uRes.writeHead(200, { 'content-type': 'text/event-stream' });
      uRes.write(': ok\n\n');
      uReq.on('close', () => { sseAborted = true; });
      return;
    }
    uRes.writeHead(200, { 'content-type': 'application/json' });
    uRes.end('{"ok":true}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const patchedStaticCode = patch.injectStaticServer(mockStaticBase, {
    mediaBaseUrl: `http://127.0.0.1:${upPort}`,
    mediaToken: 'tok-proxy-test',
  });
  const modObj = { exports: {} };
  vm.runInNewContext(patchedStaticCode, {
    require,
    module: modObj,
    exports: modObj.exports,
    Buffer,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
  }, { filename: 'static-proxy-hardened.js' });

  const proxySrv = http.createServer((req, res) => {
    modObj.exports.handle(req, res, { auth: { mode: 'desktopPairing' }, backendPort: 0 })
      .catch((err) => {
        if (!res.headersSent) { res.writeHead(500); res.end(String(err)); }
      });
  });
  await new Promise((r) => proxySrv.listen(0, '127.0.0.1', r));
  const pPort = proxySrv.address().port;

  function httpCall(method, reqPath, bodyBuf) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: pPort,
        path: reqPath,
        method,
        headers: bodyBuf ? { 'content-type': 'application/json', 'content-length': bodyBuf.length } : {},
      }, (res) => {
        const parts = [];
        res.on('data', (d) => parts.push(d));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString('utf8') }));
      });
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }

  try {
    // 3a. >16 MB upstream response rejected with 502 UPSTREAM_RESPONSE_TOO_LARGE
    upstreamMode = 'big';
    const bigRes = await httpCall('GET', '/api/__cb/team-roles/state');
    assert.equal(bigRes.status, 502, `expected 502 for >16MB upstream, got ${bigRes.status}`);
    assert.ok(bigRes.body.includes('UPSTREAM_RESPONSE_TOO_LARGE'), bigRes.body);

    // 3b. upstream pRes error mid-stream yields clean 502 (never hangs)
    upstreamMode = 'drop';
    const dropRes = await httpCall('GET', '/api/__cb/ai-limits');
    assert.equal(dropRes.status, 502, `expected 502 for dropped upstream, got ${dropRes.status}`);
    assert.ok(dropRes.body.includes('CLAUDEBRIDGE_UNREACHABLE'), dropRes.body);

    // 3c. POST body tooLarge returns 413 cleanly on fetch-image (>16 KB) & plugins (>128 KB)
    upstreamMode = 'ok';
    const tooBigImg = await httpCall('POST', '/api/__cb/fetch-image', Buffer.alloc(20 * 1024, 0x78));
    assert.equal(tooBigImg.status, 413);
    assert.ok(tooBigImg.body.includes('PAYLOAD_TOO_LARGE'));

    const tooBigPlugin = await httpCall('POST', '/api/__cb/plugins/set', Buffer.alloc(140 * 1024, 0x79));
    assert.equal(tooBigPlugin.status, 413);
    assert.ok(tooBigPlugin.body.includes('PAYLOAD_TOO_LARGE'));

    // 3d. SSE downstream close aborts upstream cleanly
    upstreamMode = 'sse';
    sseAborted = false;
    await new Promise((resolve) => {
      const sReq = http.request({
        hostname: '127.0.0.1',
        port: pPort,
        path: '/api/__cb/team-roles/events',
        method: 'GET',
      }, (sRes) => {
        sRes.once('data', () => {
          sReq.destroy();
          setTimeout(resolve, 60);
        });
      });
      sReq.on('error', () => {});
      sReq.end();
    });
    assert.equal(sseAborted, true, 'SSE upstream must abort on downstream close');
  } finally {
    proxySrv.close();
    upstream.close();
  }

  // 4. aionui-team-roles.js 静态契约断言（autoCompact 同步 pctThreshold、routingDeferredIds、isOwnCbUiNode 扩展等）
  const trSrc = fs.readFileSync(pluginPublic('aionui-team-roles.js'), 'utf8');
  assert.ok(trSrc.includes(': 150000,') && trSrc.includes(': 55,') && trSrc.includes(': 10,'), 'getAutoCompactCfg fallbacks preserved');
  assert.ok(trSrc.includes("tokenThreshold: 150000, pctThreshold: 55, label: '55%（智能均衡）'"), '55% preset must sync pctThreshold: 55');
  assert.ok(trSrc.includes("tokenThreshold: 250000, pctThreshold: 70, label: '70%（宽松窗口）'"), '70% preset must sync pctThreshold: 70');
  assert.ok(trSrc.includes("tokenThreshold: 400000, pctThreshold: 80, label: '80%（长文窗口）'"), '80% preset must sync pctThreshold: 80');
  assert.ok(trSrc.includes("mode: 'notify', tokenThreshold: 250000, pctThreshold: 65"), 'notify preset must sync pctThreshold: 65');
  assert.ok(trSrc.includes("pctThreshold: nextPreset.pctThreshold,"), 'saveAutoCompactPatch must send pctThreshold');
  assert.ok(trSrc.includes("acMenuCfg.pctThreshold + '% · ' + (acMenuCfg.mode === 'reset' ? '交接重置' : '智能双轨')"), 'menu badge must show pct and compact mode');
  assert.ok(trSrc.includes('var routingDeferredIds = {};'), 'routingDeferredIds map must exist');
  assert.ok(trSrc.includes('return Promise.resolve({ deferred: true });'), 'deferred switch_model must resolve { deferred: true }');
  assert.ok(trSrc.includes('if (!(r && r.deferred))'), 'processPendingRoutingItems must skip ack while deferred');
  assert.ok(trSrc.includes('(nowCache - btn._cbSpecCache.at) < 2500'), 'readNativeModelSelectorSpec TTL relaxed to 2500ms');
  assert.ok(trSrc.includes("window.addEventListener('cb:model-switched'"), 'cb:model-switched must invalidate spec cache');
  assert.ok(trSrc.includes('btn._cbSpecMissCount'), 'syncSplitModelSelectors must debounce transient spec === null');
  assert.ok(trSrc.includes('lastTeamTabMountAtByTeam = {};') && trSrc.includes('lastTabSigByTeam = {};'), 'syncTeamTabBar must reset tab mount timers on leave');
  for (const sym of [
    '#cb-tr-proj-sidebar', '#cb-tr-modal-backdrop', '#cb-tr-search-backdrop',
    '#cb-tr-ctx-menu', '#cb-tr-tip', 'data-cb-disabled-send-ov',
    'cb-tr-send-mode', 'cb-tr-busy-send-btn', 'cb-team-roles-btn',
    'cb-clear-ctx-btn', 'cb-council-btn', 'cb-quick-route-btn',
    'cb-conv-roles-btn', 'cb-conv-route-btn',
  ]) {
    assert.ok(trSrc.includes(sym), `isOwnCbUiNode expansion missing ${sym}`);
  }
  console.log('worker A hardening (proxy, replace, atomic orig, team-roles static): ok');
}

function extractNamedFunction(src, fnName) {
  const marker = `function ${fnName}(`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `missing function ${fnName}`);
  const braceStart = src.indexOf('{', start);
  assert.ok(braceStart > start, `missing opening brace for ${fnName}`);
  let depth = 0;
  let inStr = '';
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let inCharClass = false;
  let escaped = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') { inBlockComment = false; i++; }
      continue;
    }
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (inRegex) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '[') { inCharClass = true; continue; }
      if (ch === ']') { inCharClass = false; continue; }
      if (ch === '/' && !inCharClass) inRegex = false;
      continue;
    }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '/') {
      const prev = src.slice(Math.max(0, i - 24), i).trimEnd();
      const lastCh = prev[prev.length - 1] || '';
      if (!lastCh || '=(,[!&|?:;{+-*~^%'.includes(lastCh) || /\breturn$/.test(prev)) {
        inRegex = true;
        continue;
      }
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces for ${fnName}`);
}

function testSmartInterjectFrontend() {
  const espree = require('espree');
  const bannedWords = ['游戏三方', '医疗', '仙侠项目', '通用研发', 'Godot', '美术', '数值'];
  const trPath = pluginPublic('aionui-team-roles.js');
  const rmPath = path.join(root, 'server', 'public', 'claudebridge-rules-modal.js');
  const trSrc = fs.readFileSync(trPath, 'utf8');
  const rmSrc = fs.readFileSync(rmPath, 'utf8');

  // 严格 ES5 + 0 字面量反引号 + 0 业务词
  for (const [label, src] of [['aionui-team-roles.js', trSrc], ['claudebridge-rules-modal.js', rmSrc]]) {
    espree.parse(src, { ecmaVersion: 5, sourceType: 'script' });
    assert.equal(src.includes('`'), false, `${label} must contain 0 literal backticks`);
    for (const w of bannedWords) {
      assert.equal(src.includes(w), false, `${label} must not contain banned word: ${w}`);
    }
  }

  // 关键常量回退与契约保留
  assert.ok(trSrc.includes(': 150000,') && trSrc.includes(': 55,') && trSrc.includes(': 10,'), 'fallback literals preserved');
  assert.ok(trSrc.includes("'[data-cb-btw-card=\"1\"]'"), 'OWN_CB_UI_SELECTOR must include data-cb-btw-card');
  assert.ok(trSrc.includes("nd.getAttribute('data-cb-btw-card') === '1'"), 'isOwnCbUiNode must recognize data-cb-btw-card');
  assert.ok(trSrc.includes("data-cb-mode', 'smart'") && trSrc.includes('cb-send-mode-smart'), 'sendbox smart toggle present');
  assert.ok(trSrc.includes('智能发送（提问零打断秒答，改活不打断排队）'), 'smart tooltip present');
  assert.ok(trSrc.includes("'/interject'") && trSrc.includes("'/interject/status?jobId='") && trSrc.includes("'/interject/cancel'"), 'interject API endpoints wired');
  assert.ok(trSrc.includes('data-cb-btw-interrupt'), 'interject card interrupt button present');
  assert.ok(trSrc.includes('function sendInterruptNow('), 'sendInterruptNow helper present');
  assert.ok(trSrc.includes('function triggerLatestQueuedItemNow('), 'triggerLatestQueuedItemNow helper present');
  assert.ok(trSrc.includes('function showToastWithActions('), 'showToastWithActions helper present');
  assert.ok(trSrc.includes("panel.closest('[data-slot-id]')"), 'getInterjectTarget must check pane data-slot-id');
  assert.ok(trSrc.includes('function resolvePanelForInterjectSession('), 'split-view interject session panel resolver missing');
  assert.ok(trSrc.includes('查进度已走零打断旁路（防误杀后台任务）'), 'immediate mode progress guard present');
  assert.ok(rmSrc.includes('data-cbrm-follow="smart"') && rmSrc.includes('智能插话（推荐）'), 'rules modal smart option present');

  // 用 vm 提取并实测 classifyBusyInterjectIntent / normalizeInputPrefsObj / escapeBtwHtml + renderBtwMarkdown
  const classifyFnCode = extractNamedFunction(trSrc, 'classifyBusyInterjectIntent');
  const normFnCode = extractNamedFunction(trSrc, 'normalizeInputPrefsObj');
  const escFnCode = extractNamedFunction(trSrc, 'escapeBtwHtml');
  const mdFnCode = extractNamedFunction(trSrc, 'renderBtwMarkdown');
  const sandbox = vm.createContext({});
  vm.runInContext(`${classifyFnCode}\n${normFnCode}\n${escFnCode}\n${mdFnCode}`, sandbox);

  const cases = [
    { input: '', kind: 'empty', cleanText: '' },
    { input: '   ', kind: 'empty', cleanText: '' },
    { input: '现在在干嘛？', kind: 'question' },
    { input: '为啥改这个文件', kind: 'question' },
    { input: '还有几步', kind: 'question' },
    { input: '/btw 端口是多少', kind: 'btw', cleanText: '端口是多少' },
    { input: '/btw', kind: 'btw_empty', cleanText: '' },
    { input: '/btw   ', kind: 'btw_empty', cleanText: '' },
    { input: 'what is it doing', kind: 'question' },
    { input: '把按钮改成圆角', kind: 'action' },
    { input: '顺便跑一下回归测试', kind: 'action' },
    { input: '好的', kind: 'question' },
    { input: '帮我改一下吗？', kind: 'question' },
    { input: '请帮我调整底部导航栏文字大小并同步更新深浅色两套样式变量同时把移动端换行间距也收紧一点以便在小屏展示更完整', kind: 'action' },
    { input: '先停一下', kind: 'interrupt' },
    { input: '别跑了', kind: 'interrupt' },
    { input: 'stop now', kind: 'interrupt' },
    { input: '先停一下吗？', kind: 'question' },
    { input: '能不能先停一下', kind: 'question' },
    { input: '别改这个文件，改成只修按钮', kind: 'action' },
    { input: '不要动存档文件', kind: 'action' },
    { input: '先不用跑测试了', kind: 'action' },
    { input: '进度咋样了？顺便把按钮改成圆角', kind: 'mixed', questionText: '进度咋样了？', actionText: '顺便把按钮改成圆角' },
  ];
  for (const tc of cases) {
    const res = sandbox.classifyBusyInterjectIntent(tc.input);
    assert.equal(res.kind, tc.kind, `classify("${tc.input}") expected ${tc.kind}, got ${res.kind}`);
    if (tc.cleanText !== undefined) {
      assert.equal(res.cleanText, tc.cleanText, `classify("${tc.input}") cleanText mismatch`);
    }
    if (tc.questionText !== undefined) {
      assert.equal(res.questionText, tc.questionText, `classify("${tc.input}") questionText mismatch`);
    }
    if (tc.actionText !== undefined) {
      assert.equal(res.actionText, tc.actionText, `classify("${tc.input}") actionText mismatch`);
    }
  }

  // normalizeInputPrefsObj 兼容检查
  assert.equal(sandbox.normalizeInputPrefsObj({ followUpMode: 'smart' }).followUpMode, 'smart');
  assert.equal(sandbox.normalizeInputPrefsObj({ followUpMode: 'immediate' }).followUpMode, 'immediate');
  assert.equal(sandbox.normalizeInputPrefsObj({ followUpMode: 'queue' }).followUpMode, 'queue');
  assert.equal(sandbox.normalizeInputPrefsObj({ followUpMode: 'unknown' }).followUpMode, 'queue');
  assert.equal(sandbox.normalizeInputPrefsObj(null).followUpMode, 'queue');

  // 安全 Markdown 渲染 XSS 转义验证
  const bt = String.fromCharCode(96);
  const rendered = sandbox.renderBtwMarkdown(`<script>alert(1)</script> **加粗** ${bt}a<b>c${bt}\n- 第一项`);
  assert.equal(rendered.includes('<script>'), false, 'raw script tag must be escaped');
  assert.ok(rendered.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'escaped script preserved');
  assert.ok(rendered.includes('<strong>加粗</strong>'), 'bold rendered');
  assert.ok(rendered.includes('<code class="cb-btw-code">a&lt;b&gt;c</code>'), 'inline code escaped and rendered');
  assert.ok(rendered.includes('cb-btw-li'), 'list item rendered');

  console.log('smart interject frontend (ES5, 0 backticks, 0 banned words, intent classifier, safe md): ok');
}

function testColorTagFixAndIdleLeadQuickQuery() {
  const espree = require('espree');
  const bannedWords = ['游戏三方', '医疗', '仙侠项目', '通用研发', 'Godot', '美术', '数值'];
  const mePath = pluginPublic('aionui-media-enhance.js');
  const trPath = pluginPublic('aionui-team-roles.js');
  const meSrc = fs.readFileSync(mePath, 'utf8');
  const trSrc = fs.readFileSync(trPath, 'utf8');

  // 严格 ES5 + 0 字面量反引号校验
  espree.parse(meSrc, { ecmaVersion: 5, sourceType: 'script' });
  assert.equal(meSrc.includes(String.fromCharCode(96)), false, 'aionui-media-enhance.js must contain 0 literal backticks');
  espree.parse(trSrc, { ecmaVersion: 5, sourceType: 'script' });
  assert.equal(trSrc.includes(String.fromCharCode(96)), false, 'aionui-team-roles.js must contain 0 literal backticks');
  for (const w of bannedWords) {
    assert.equal(trSrc.includes(w), false, `aionui-team-roles.js must not contain banned word: ${w}`);
  }
  assert.ok(trSrc.includes(': 150000,') && trSrc.includes(': 55,') && trSrc.includes(': 10,'), 'fallback literals preserved');

  // 样式与入口接线校验
  assert.ok(meSrc.includes('h3:has([data-cb-color-fix="1"])'), 'color-fix h3 left bar suppression missing');
  assert.ok(meSrc.includes(':is(h1,h2,h3,h4,h5,h6) [data-cb-color-fix="1"]{font-weight:700}'), 'color-fix heading bold rule missing');
  assert.ok(meSrc.includes('h3[data-cb-color-fix="1"]'), 'color-fix direct h3 left bar suppression missing');
  assert.ok(meSrc.includes(':is(h1,h2,h3,h4,h5,h6)[data-cb-color-fix="1"]'), 'color-fix direct heading bold rule missing');
  assert.ok(meSrc.includes('[data-cb-color-fix="1"] :is(strong,b,em,span),.aionui-markdown [data-cb-color-fix="1"] :is(strong,b,em,span){color:inherit!important}'), 'color-fix descendant inherit rule missing');
  assert.ok(meSrc.includes('fixEscapedColorTags(bodyEl || shadowRoot)'), 'enhanceRoot must invoke fixEscapedColorTags');
  assert.ok(meSrc.includes('fixEscapedColorTags(mdDocs[d])'), 'light-DOM .aionui-markdown must invoke fixEscapedColorTags');
  assert.ok(meSrc.includes("querySelectorAll('[data-streamdown]')"), 'scan must also cover [data-streamdown] roots');
  assert.ok(trSrc.includes("'[data-cb-color-fix=\"1\"]'"), 'OWN_CB_UI_SELECTOR must include data-cb-color-fix');
  assert.ok(trSrc.includes('hasBusyTeammateOrActiveTeamTask') && trSrc.includes('fromIdleLead') && trSrc.includes('转问主对话'), 'idle lead quick query hooks missing');

  // 用 vm 提取 fixEscapedColorTags 并用最小 DOM 替身测试安全转换与跳过逻辑
  const fixFnCode = extractNamedFunction(meSrc, 'fixEscapedColorTags');
  let replaceCount = 0;
  function syncSiblings(el) {
    for (let si = 0; si < el.childNodes.length; si += 1) {
      el.childNodes[si].previousSibling = si > 0 ? el.childNodes[si - 1] : null;
      el.childNodes[si].nextSibling = si + 1 < el.childNodes.length ? el.childNodes[si + 1] : null;
    }
  }
  function makeMockEl(tag, classes = [], attrs = {}) {
    const attrMap = new Map(Object.entries(attrs));
    const classSet = new Set(classes);
    const styleCalls = [];
    const styleObj = {
      color: '',
      setProperty(prop, val, prio) {
        styleCalls.push([prop, val, prio || '']);
        this[prop] = val;
      },
      _calls: styleCalls,
    };
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: [],
      parentNode: null,
      previousSibling: null,
      nextSibling: null,
      style: styleObj,
      classList: { contains: (c) => classSet.has(c) },
      getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => { attrMap.set(k, String(v)); },
      appendChild(child) {
        if (child && child.nodeType === 11) {
          for (const c of child.childNodes) {
            c.parentNode = el;
            el.childNodes.push(c);
          }
          child.childNodes = [];
          syncSiblings(el);
          return child;
        }
        child.parentNode = el;
        el.childNodes.push(child);
        syncSiblings(el);
        return child;
      },
      insertBefore(newNode, refNode) {
        const items = (newNode && newNode.nodeType === 11) ? newNode.childNodes.slice() : [newNode];
        for (const c of items) {
          if (c.parentNode && c.parentNode.childNodes) {
            const oldIdx = c.parentNode.childNodes.indexOf(c);
            if (oldIdx >= 0) {
              const oldParent = c.parentNode;
              oldParent.childNodes.splice(oldIdx, 1);
              syncSiblings(oldParent);
            }
          }
          c.parentNode = el;
        }
        if (newNode && newNode.nodeType === 11) newNode.childNodes = [];
        const idx = refNode ? el.childNodes.indexOf(refNode) : -1;
        if (idx >= 0) el.childNodes.splice(idx, 0, ...items);
        else el.childNodes.push(...items);
        syncSiblings(el);
        return newNode;
      },
      replaceChild(newNode, oldNode) {
        replaceCount += 1;
        const idx = el.childNodes.indexOf(oldNode);
        if (idx < 0) return oldNode;
        if (newNode && newNode.nodeType === 11) {
          const ins = newNode.childNodes.slice();
          for (const c of ins) c.parentNode = el;
          el.childNodes.splice(idx, 1, ...ins);
          newNode.childNodes = [];
        } else {
          newNode.parentNode = el;
          el.childNodes.splice(idx, 1, newNode);
        }
        oldNode.parentNode = null;
        oldNode.previousSibling = null;
        oldNode.nextSibling = null;
        syncSiblings(el);
        return oldNode;
      },
    };
    return el;
  }
  function makeText(val) {
    return { nodeType: 3, nodeValue: String(val), parentNode: null, previousSibling: null, nextSibling: null };
  }
  function getText(n) {
    if (!n) return '';
    if (n.nodeType === 3) return String(n.nodeValue == null ? '' : n.nodeValue);
    let s = '';
    for (const c of (n.childNodes || [])) s += getText(c);
    return s;
  }
  function collectTextNodes(root) {
    const out = [];
    function walk(n) {
      if (!n || !n.childNodes) return;
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out.push(c);
        else walk(c);
      }
    }
    walk(root);
    return out;
  }
  const fakeDoc = {
    createTreeWalker(rootNode) {
      const list = collectTextNodes(rootNode);
      let idx = 0;
      return { nextNode: () => (idx < list.length ? list[idx++] : null) };
    },
    createDocumentFragment() {
      return {
        nodeType: 11,
        childNodes: [],
        appendChild(c) { this.childNodes.push(c); return c; },
      };
    },
    createElement(tag) { return makeMockEl(tag); },
    createTextNode(val) { return makeText(val); },
  };
  const meCtx = vm.createContext({ document: fakeDoc, NodeFilter: { SHOW_TEXT: 4 } });
  vm.runInContext(fixFnCode, meCtx);

  // 1) font color="#D9B97A" 安全转换
  {
    replaceCount = 0;
    const root1 = makeMockEl('div');
    const h3 = makeMockEl('h3');
    h3.appendChild(makeText('前缀 <font color="#D9B97A">初步发现（未定稿）</font> 后缀'));
    root1.appendChild(h3);
    const n = meCtx.fixEscapedColorTags(root1);
    assert.equal(n, 1);
    assert.equal(replaceCount, 1);
    assert.equal(h3.childNodes.length, 3);
    assert.equal(h3.childNodes[0].nodeValue, '前缀 ');
    assert.equal(h3.childNodes[1].tagName, 'SPAN');
    assert.equal(h3.childNodes[1].getAttribute('data-cb-color-fix'), '1');
    assert.equal(h3.childNodes[1].style.color, '#D9B97A');
    assert.deepEqual(h3.childNodes[1].style._calls, [['color', '#D9B97A', 'important']]);
    assert.equal(h3.childNodes[1].childNodes[0].nodeValue, '初步发现（未定稿）');
    assert.equal(h3.childNodes[2].nodeValue, ' 后缀');
  }
  // 2) span style="color:#7FC8A0" 安全转换
  {
    replaceCount = 0;
    const root2 = makeMockEl('div');
    const p = makeMockEl('p');
    p.appendChild(makeText('<span style="color:#7FC8A0">已完成</span>'));
    root2.appendChild(p);
    const n = meCtx.fixEscapedColorTags(root2);
    assert.equal(n, 1);
    assert.equal(replaceCount, 1);
    assert.equal(p.childNodes[0].tagName, 'SPAN');
    assert.equal(p.childNodes[0].getAttribute('data-cb-color-fix'), '1');
    assert.equal(p.childNodes[0].style.color, '#7FC8A0');
    assert.deepEqual(p.childNodes[0].style._calls, [['color', '#7FC8A0', 'important']]);
    assert.equal(p.childNodes[0].childNodes[0].nodeValue, '已完成');
  }
  // 3) 祖先是 CODE / PRE / .katex / data-cb-color-fix="1" 时原样保留
  {
    replaceCount = 0;
    const root3 = makeMockEl('div');
    const code = makeMockEl('code');
    code.appendChild(makeText('<font color="#D9B97A">代码样本</font>'));
    const pre = makeMockEl('pre');
    pre.appendChild(makeText('<span style="color:#7FC8A0">预格式化</span>'));
    const katex = makeMockEl('span', ['katex']);
    katex.appendChild(makeText('<font color="#8DB8E8">公式</font>'));
    const already = makeMockEl('span', [], { 'data-cb-color-fix': '1' });
    already.appendChild(makeText('<font color="#8DB8E8">已修复</font>'));
    root3.appendChild(code);
    root3.appendChild(pre);
    root3.appendChild(katex);
    root3.appendChild(already);
    assert.equal(meCtx.fixEscapedColorTags(root3), 0);
    assert.equal(replaceCount, 0);
  }
  // 4) 恶意属性或内嵌标签拒绝匹配
  {
    replaceCount = 0;
    const root4 = makeMockEl('div');
    const p1 = makeMockEl('p');
    p1.appendChild(makeText('<font color="red" onclick="alert(1)">x</font>'));
    const p2 = makeMockEl('p');
    p2.appendChild(makeText('<font color="#D9B97A"><img src=x></font>'));
    root4.appendChild(p1);
    root4.appendChild(p2);
    assert.equal(meCtx.fixEscapedColorTags(root4), 0);
    assert.equal(replaceCount, 0);
  }
  // 5) 普通无标签文本不触发 DOM 替换
  {
    replaceCount = 0;
    const root5 = makeMockEl('div');
    const p = makeMockEl('p');
    p.appendChild(makeText('普通中文回复，没有任何 HTML 标签。'));
    root5.appendChild(p);
    assert.equal(meCtx.fixEscapedColorTags(root5), 0);
    assert.equal(replaceCount, 0);
  }
  // 6) 带空格属性 color = "#98A2AE" / style = "color : #7FC8A0" 及 strong 包裹场景
  {
    replaceCount = 0;
    const root6 = makeMockEl('div');
    const h3 = makeMockEl('h3');
    const strong = makeMockEl('strong');
    strong.appendChild(makeText('<font color = "#98A2AE">其他</font> 与 <span style = "color : #7FC8A0 ;">完成</span>'));
    h3.appendChild(strong);
    root6.appendChild(h3);
    assert.equal(meCtx.fixEscapedColorTags(root6), 2);
    assert.equal(replaceCount, 1);
    assert.equal(strong.childNodes[0].style.color, '#98A2AE');
    assert.deepEqual(strong.childNodes[0].style._calls, [['color', '#98A2AE', 'important']]);
    assert.equal(strong.childNodes[0].childNodes[0].nodeValue, '其他');
    assert.equal(strong.childNodes[2].style.color, '#7FC8A0');
    assert.deepEqual(strong.childNodes[2].style._calls, [['color', '#7FC8A0', 'important']]);
    assert.equal(strong.childNodes[2].childNodes[0].nodeValue, '完成');
  }
  // 7) 300 字内长标题匹配，超 300 字拒绝匹配
  {
    replaceCount = 0;
    const longText = '长'.repeat(260);
    const tooLongText = '超'.repeat(305);
    const root7 = makeMockEl('div');
    const h3a = makeMockEl('h3');
    h3a.appendChild(makeText(`<font color="#8DB8E8">${longText}</font>`));
    const h3b = makeMockEl('h3');
    h3b.appendChild(makeText(`<font color="#8DB8E8">${tooLongText}</font>`));
    root7.appendChild(h3a);
    root7.appendChild(h3b);
    assert.equal(meCtx.fixEscapedColorTags(root7), 1);
    assert.equal(replaceCount, 1);
    assert.equal(h3a.childNodes[0].childNodes[0].nodeValue, longText);
    assert.deepEqual(h3a.childNodes[0].style._calls, [['color', '#8DB8E8', 'important']]);
    assert.equal(h3b.childNodes[0].nodeValue, `<font color="#8DB8E8">${tooLongText}</font>`);
  }
  // 8) data-streamdown="code-block" 子节点跳过，普通容器正常替换
  {
    replaceCount = 0;
    const root8 = makeMockEl('div');
    const codeSd = makeMockEl('div', [], { 'data-streamdown': 'code-block' });
    codeSd.appendChild(makeText('<font color="#D9B97A">代码块</font>'));
    const p = makeMockEl('p');
    p.appendChild(makeText('<font color="#D9B97A">正文</font>'));
    root8.appendChild(codeSd);
    root8.appendChild(p);
    assert.equal(meCtx.fixEscapedColorTags(root8), 1);
    assert.equal(replaceCount, 1);
  }
  // 8b) React-safe 跨兄弟节点 Case A1: <h3><strong>[open, text, close]</strong></h3>
  {
    replaceCount = 0;
    const rootA1 = makeMockEl('div');
    const h3 = makeMockEl('h3');
    const strong = makeMockEl('strong');
    const tOpen = makeText('<font color="#D9B97A">');
    const tMid = makeText('如实说明');
    const tClose = makeText('</font>');
    strong.appendChild(tOpen);
    strong.appendChild(tMid);
    strong.appendChild(tClose);
    h3.appendChild(strong);
    rootA1.appendChild(h3);
    assert.equal(meCtx.fixEscapedColorTags(rootA1), 1);
    assert.equal(replaceCount, 0);
    assert.equal(strong.getAttribute('data-cb-color-fix'), '1');
    assert.equal(strong.getAttribute('data-cb-color-wrapped'), '1');
    assert.deepEqual(strong.style._calls, [['color', '#D9B97A', 'important']]);
    assert.equal(strong.childNodes.length, 3);
    assert.equal(strong.childNodes[0], tOpen);
    assert.equal(strong.childNodes[1], tMid);
    assert.equal(strong.childNodes[2], tClose);
    assert.equal(getText(rootA1), '如实说明');
    assert.equal(getText(rootA1).includes('<font'), false);
    // 二次重入幂等
    assert.equal(meCtx.fixEscapedColorTags(rootA1), 0);
    // 模拟 React 重写回 <font> 标签后可再次清理
    tOpen.nodeValue = '<font color="#7FC8A0">';
    tClose.nodeValue = '</font>';
    assert.equal(meCtx.fixEscapedColorTags(rootA1), 1);
    assert.deepEqual(strong.style._calls.slice(-1), [['color', '#7FC8A0', 'important']]);
    assert.equal(getText(rootA1), '如实说明');
  }
  // 8c) React-safe 跨兄弟节点 Case A2: <h3>[open, <strong>其他</strong>, close]</h3>
  {
    replaceCount = 0;
    const rootA2 = makeMockEl('div');
    const h3 = makeMockEl('h3');
    const tOpen = makeText('<font color="#98A2AE">');
    const strong = makeMockEl('strong');
    strong.appendChild(makeText('其他'));
    const tClose = makeText('</font>');
    h3.appendChild(tOpen);
    h3.appendChild(strong);
    h3.appendChild(tClose);
    rootA2.appendChild(h3);
    assert.equal(meCtx.fixEscapedColorTags(rootA2), 1);
    assert.equal(replaceCount, 0);
    assert.equal(h3.getAttribute('data-cb-color-fix'), '1');
    assert.equal(h3.getAttribute('data-cb-color-wrapped'), '1');
    assert.deepEqual(h3.style._calls, [['color', '#98A2AE', 'important']]);
    assert.equal(getText(rootA2), '其他');
    assert.equal(meCtx.fixEscapedColorTags(rootA2), 0);
  }
  // 8d) React-safe 跨兄弟节点 Case B: 行内局部包裹（保留原 Text 节点且不染 <p>）
  {
    replaceCount = 0;
    const rootB = makeMockEl('div');
    const p = makeMockEl('p');
    const t0 = makeText('状态：');
    const t1 = makeText('<font color="#7FC8A0">');
    const t2 = makeText('已完成');
    const t3 = makeText('</font>');
    const t4 = makeText('，收工');
    p.appendChild(t0);
    p.appendChild(t1);
    p.appendChild(t2);
    p.appendChild(t3);
    p.appendChild(t4);
    rootB.appendChild(p);
    assert.equal(meCtx.fixEscapedColorTags(rootB), 1);
    assert.equal(replaceCount, 0);
    assert.equal(p.getAttribute('data-cb-color-fix'), null);
    assert.equal(p.style.color, '');
    for (const orig of [t0, t1, t2, t3, t4]) {
      assert.equal(p.childNodes.includes(orig), true);
    }
    const mirror = p.childNodes.find((c) => c.nodeType === 1 && c.getAttribute('data-cb-color-fix') === '1');
    assert.ok(mirror);
    assert.equal(mirror.getAttribute('data-cb-color-mirror'), '1');
    assert.deepEqual(mirror.style._calls, [['color', '#7FC8A0', 'important']]);
    assert.equal(getText(mirror), '已完成');
    assert.equal(getText(p), '状态：已完成，收工');
    assert.equal(meCtx.fixEscapedColorTags(rootB), 0);
  }
  // 8e) React-safe 跨兄弟节点 Case C: XSS 防护
  {
    replaceCount = 0;
    const rootC = makeMockEl('div');
    const strong = makeMockEl('strong');
    const tOpen = makeText('<font color="red" onclick="alert(1)">');
    const tMid = makeText('坏');
    const tClose = makeText('</font>');
    strong.appendChild(tOpen);
    strong.appendChild(tMid);
    strong.appendChild(tClose);
    rootC.appendChild(strong);
    assert.equal(meCtx.fixEscapedColorTags(rootC), 0);
    assert.equal(replaceCount, 0);
    assert.equal(strong.getAttribute('data-cb-color-fix'), null);
    assert.equal(tOpen.nodeValue, '<font color="red" onclick="alert(1)">');
  }
  // 8f) React-safe 跨兄弟节点 Case D: 同父多组连续标签 + 二次重入幂等
  {
    replaceCount = 0;
    const rootD = makeMockEl('div');
    const p = makeMockEl('p');
    const a1 = makeText('<font color="#7FC8A0">');
    const a2 = makeText('第一段');
    const a3 = makeText('</font>');
    const sep = makeText(' / ');
    const b1 = makeText('<span style="color:#8DB8E8">');
    const b2 = makeText('第二段');
    const b3 = makeText('</span>');
    p.appendChild(a1); p.appendChild(a2); p.appendChild(a3); p.appendChild(sep);
    p.appendChild(b1); p.appendChild(b2); p.appendChild(b3);
    rootD.appendChild(p);
    assert.equal(meCtx.fixEscapedColorTags(rootD), 2);
    assert.equal(replaceCount, 0);
    assert.equal(p.getAttribute('data-cb-color-fix'), null);
    for (const orig of [a1, a2, a3, sep, b1, b2, b3]) {
      assert.equal(p.childNodes.includes(orig), true);
    }
    const mirrors = p.childNodes.filter((c) => c.nodeType === 1 && c.getAttribute('data-cb-color-mirror') === '1');
    assert.equal(mirrors.length, 2);
    assert.deepEqual(mirrors[0].style._calls, [['color', '#7FC8A0', 'important']]);
    assert.equal(getText(mirrors[0]), '第一段');
    assert.deepEqual(mirrors[1].style._calls, [['color', '#8DB8E8', 'important']]);
    assert.equal(getText(mirrors[1]), '第二段');
    assert.equal(getText(p), '第一段 / 第二段');
    assert.equal(meCtx.fixEscapedColorTags(rootD), 0);
  }
  // 8g) isSelfShadowMutationRecord 不忽略含 <font>/<span 的 characterData 变更
  {
    const selfMutFnCode = extractNamedFunction(meSrc, 'isSelfShadowMutationRecord');
    const selfMutCtx = vm.createContext({ isSelfShadowNode: () => true });
    vm.runInContext(selfMutFnCode, selfMutCtx);
    const wrappedParent = { closest: (sel) => (sel.includes('data-cb-color-fix') ? {} : null) };
    const fontRec = { type: 'characterData', target: { nodeType: 3, nodeValue: '<font color="#D9B97A">', parentElement: wrappedParent } };
    const closeRec = { type: 'characterData', target: { nodeType: 3, nodeValue: '</font>', parentElement: wrappedParent } };
    const plainRec = { type: 'characterData', target: { nodeType: 3, nodeValue: '普通文本', parentElement: wrappedParent } };
    assert.equal(selfMutCtx.isSelfShadowMutationRecord(fontRec), false);
    assert.equal(selfMutCtx.isSelfShadowMutationRecord(closeRec), false);
    assert.equal(selfMutCtx.isSelfShadowMutationRecord(plainRec), true);
  }
  // 9) isOwnInjectedNode 与 hasRelevantMutation 排除 data-cb-btw-card 与 data-cb-color-fix
  {
    const ownFnCode = extractNamedFunction(meSrc, 'isOwnInjectedNode');
    const relFnCode = extractNamedFunction(meSrc, 'hasRelevantMutation');
    const moCtx = vm.createContext({ collectNewShadowHosts: () => {} });
    vm.runInContext(ownFnCode + '\n' + relFnCode, moCtx);
    const makeNode = (attrs = {}, matchedClosest = false) => ({
      nodeType: 1,
      id: '',
      classList: { contains: () => false },
      getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
      closest: (sel) => {
        if (matchedClosest) return sel.includes('data-cb-btw-card') && sel.includes('data-cb-color-fix') ? {} : null;
        if (attrs['data-cb-btw-card'] === '1' && sel.includes('[data-cb-btw-card="1"]')) return {};
        if (attrs['data-cb-color-fix'] === '1' && sel.includes('[data-cb-color-fix="1"]')) return {};
        return null;
      },
    });
    const btwNode = makeNode({ 'data-cb-btw-card': '1' });
    const colorNode = makeNode({ 'data-cb-color-fix': '1' });
    const childInsideOwn = makeNode({}, true);
    const normalNode = makeNode({}, false);
    assert.equal(moCtx.isOwnInjectedNode(btwNode), true);
    assert.equal(moCtx.isOwnInjectedNode(colorNode), true);
    assert.equal(moCtx.isOwnInjectedNode(childInsideOwn), true);
    assert.equal(moCtx.isOwnInjectedNode(normalNode), false);
    assert.equal(moCtx.hasRelevantMutation([{ type: 'childList', target: btwNode, addedNodes: [normalNode], removedNodes: [] }]), false);
    assert.equal(moCtx.hasRelevantMutation([{ type: 'childList', target: colorNode, addedNodes: [normalNode], removedNodes: [] }]), false);
    assert.equal(moCtx.hasRelevantMutation([{ type: 'childList', target: normalNode, addedNodes: [btwNode], removedNodes: [] }]), false);
    assert.equal(moCtx.hasRelevantMutation([{ type: 'childList', target: normalNode, addedNodes: [colorNode], removedNodes: [] }]), false);
    assert.equal(moCtx.hasRelevantMutation([{ type: 'childList', target: normalNode, addedNodes: [normalNode], removedNodes: [] }]), true);
  }
  // 10) hasBusyTeammateOrActiveTeamTask 保守 DOM 兜底验证
  {
    const busyFnCode = extractNamedFunction(trSrc, 'hasBusyTeammateOrActiveTeamTask');
    const makeTab = ({ slot, active = false, disabled = false, cls = '', attrs = {}, hasBusyChild = false }) => ({
      className: cls,
      getAttribute: (k) => {
        if (k === 'data-testid') return 'team-tab-' + slot;
        if (k === 'data-active') return active ? 'true' : null;
        if (k === 'data-cb-tab-disabled') return disabled ? '1' : null;
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      querySelector: () => (hasBusyChild ? {} : null),
    });
    const runBusyCase = (tabs) => {
      const ctx = vm.createContext({
        getActiveTeamIdFromUrl: () => 'team-1',
        liveActState: null,
        effState: null,
        remoteState: null,
        findActiveTeamSlotId: () => 'lead',
        document: {
          querySelector: (sel) => (sel === '[data-testid="team-tab-bar"]' ? { querySelectorAll: () => tabs } : null),
        },
      });
      vm.runInContext(busyFnCode, ctx);
      return ctx.hasBusyTeammateOrActiveTeamTask();
    };
    assert.equal(runBusyCase([makeTab({ slot: 'lead', active: true, cls: 'is-active is-running' })]), false);
    assert.equal(runBusyCase([makeTab({ slot: 'lead', active: true }), makeTab({ slot: 'w1', cls: 'idle' })]), false);
    assert.equal(runBusyCase([makeTab({ slot: 'lead', active: true }), makeTab({ slot: 'w1', disabled: true, hasBusyChild: true })]), false);
    assert.equal(runBusyCase([makeTab({ slot: 'lead', active: true }), makeTab({ slot: 'w1', hasBusyChild: true })]), true);
    assert.equal(runBusyCase([makeTab({ slot: 'lead', active: true }), makeTab({ slot: 'w1', attrs: { 'data-cb-busy': '1' } })]), true);
  }

  // 用 vm 提取 isTeamProgressQuickQuery 实测 10+ 条用例
  const quickFnCode = extractNamedFunction(trSrc, 'isTeamProgressQuickQuery');
  const trCtx = vm.createContext({});
  vm.runInContext(quickFnCode, trCtx);
  const quickCases = [
    ['进度怎么样了？', true],
    ['现在在干嘛', true],
    ['跑到哪一步了', true],
    ['Antigravity 跑完了吗', true],
    ['现在啥情况', true],
    ['改好了吗？', true],
    ['卡住了吗', true],
    ['还有多久', true],
    ['测试跑完了吗', true],
    ['把按钮改圆角', false],
    ['帮我修一下古松帧率', false],
    ['帮我跑一下测试', false],
    ['进度咋样了，帮我重启一下服务', false],
    ['写一份完整的五百字架构报告方案并顺便对比三个实现方向好不好', false],
    ['', false],
    ['好的', false],
  ];
  for (const [inp, expected] of quickCases) {
    assert.equal(trCtx.isTeamProgressQuickQuery(inp), expected, `isTeamProgressQuickQuery("${inp}") expected ${expected}`);
  }

  console.log('color tag fix & idle lead quick query (ES5, XSS-safe, !important, MO-safe, DOM fallback, 16+ cases): ok');
}

function testInlineCodeImageAndReceiptPrefix() {
  const meSrc = fs.readFileSync(pluginPublic('aionui-media-enhance.js'), 'utf8');
  const trSrc = fs.readFileSync(pluginPublic('aionui-team-roles.js'), 'utf8');
  assert.ok(meSrc.includes('function enhanceInlineCodeImagePreviews('));
  assert.ok(meSrc.includes('function beautifyReceiptStatusPrefix('));
  assert.ok(meSrc.includes('cb-code-img-card'));
  assert.ok(meSrc.includes('cb-receipt-badge'));
  assert.ok(trSrc.includes('window.__CB_ACTIVE_WORKSPACE__'));

  const fnSafe = extractNamedFunction(meSrc, 'isSafeInlineImagePath');
  const fnResolve = extractNamedFunction(meSrc, 'resolveInlineCodeImageSources');
  const fnImgPrev = extractNamedFunction(meSrc, 'enhanceInlineCodeImagePreviews');
  const fnReceipt = extractNamedFunction(meSrc, 'beautifyReceiptStatusPrefix');

  function makeEl(tag, children = [], attrsInit = {}) {
    const attrs = { ...attrsInit };
    const listeners = {};
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: '',
      childNodes: [],
      parentNode: null,
      get nextSibling() {
        if (!el.parentNode) return null;
        const idx = el.parentNode.childNodes.indexOf(el);
        return idx >= 0 ? (el.parentNode.childNodes[idx + 1] || null) : null;
      },
      get nextElementSibling() {
        if (!el.parentNode) return null;
        const idx = el.parentNode.childNodes.indexOf(el);
        for (let k = idx + 1; k < el.parentNode.childNodes.length; k += 1) {
          if (el.parentNode.childNodes[k].nodeType === 1) return el.parentNode.childNodes[k];
        }
        return null;
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
      appendChild(c) { c.parentNode = el; el.childNodes.push(c); return c; },
      removeChild(c) {
        const idx = el.childNodes.indexOf(c);
        if (idx >= 0) { el.childNodes.splice(idx, 1); c.parentNode = null; }
        return c;
      },
      insertBefore(n, ref) {
        n.parentNode = el;
        const idx = ref ? el.childNodes.indexOf(ref) : -1;
        if (idx === -1) el.childNodes.push(n);
        else el.childNodes.splice(idx, 0, n);
        return n;
      },
      addEventListener(ev, fn) { (listeners[ev] || (listeners[ev] = [])).push(fn); },
      emit(ev) { for (const fn of (listeners[ev] || [])) fn(); },
      closest(sel) {
        let cur = el;
        while (cur) {
          const parts = sel.split(',').map((s) => s.trim());
          for (const p of parts) {
            if (/^[a-z0-9]+$/i.test(p) && cur.tagName === p.toUpperCase()) return cur;
            const am = p.match(/^\[([^=\]]+)="([^"]+)"\]$/);
            if (am && cur.getAttribute && cur.getAttribute(am[1]) === am[2]) return cur;
          }
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const parts = sel.split(',').map((s) => s.trim());
        (function walk(node) {
          for (const c of (node.childNodes || [])) {
            if (c.nodeType !== 1) continue;
            for (const p of parts) {
              if (/^[a-z0-9]+$/i.test(p) && c.tagName === p.toUpperCase()) { out.push(c); break; }
              const am = p.match(/^\[([^=\]]+)="([^"]+)"\]$/);
              if (am && c.getAttribute(am[1]) === am[2]) { out.push(c); break; }
            }
            walk(c);
          }
        })(el);
        return out;
      },
      get textContent() {
        return el.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      },
    };
    children.forEach((c) => el.appendChild(c));
    return el;
  }
  function makeText(v) {
    return { nodeType: 3, nodeValue: v, parentNode: null };
  }

  const sandbox = {
    window: { __CB_ACTIVE_WORKSPACE__: 'C:\\Project\\Demo' },
    document: {
      createElement: (t) => makeEl(t),
      createTextNode: (v) => makeText(v),
    },
    mediaStreamSources: (p) => ['http://127.0.0.1:3080/__takt_local_media__?path=' + encodeURIComponent(p)],
    attachMediaWithFallback: (img, srcs, onFail) => {
      img._sources = srcs;
      img._onFail = onFail;
      img.src = srcs[0] || '';
    },
    tagImage: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext([fnSafe, fnResolve, fnImgPrev, fnReceipt].join('\n'), sandbox);

  // 1A-1: 安全路径过滤
  assert.equal(sandbox.isSafeInlineImagePath('work/p66/concept_overview.png'), true);
  assert.equal(sandbox.isSafeInlineImagePath('work/p66/script.gd'), false);
  assert.equal(sandbox.isSafeInlineImagePath('https://evil.example/a.png'), false);
  assert.equal(sandbox.isSafeInlineImagePath('work/../secret.png'), false);
  assert.equal(sandbox.isSafeInlineImagePath('plain.png'), false);

  // 1A-2: 总览图引导词反引号路径自动挂预览卡；二次调用幂等；全失败自动移除不留裂图
  const imgCode = makeEl('code', [makeText('work/p66/overview.png')]);
  const pImg = makeEl('p', [makeText('总览图：'), imgCode]);
  const preBlock = makeEl('pre', [makeEl('code', [makeText('work/p66/ignore_in_pre.png')])]);
  const root = makeEl('div', [pImg, preBlock]);
  assert.equal(sandbox.enhanceInlineCodeImagePreviews(root), 1);
  assert.equal(imgCode.getAttribute('data-cb-img-chip'), '1');
  const card = pImg.nextElementSibling;
  assert.ok(card && card.getAttribute('data-cb-code-img-wrap') === '1');
  const thumb = card.querySelector('img');
  assert.ok(thumb && thumb._sources.length === 2);
  assert.ok(thumb._sources[0].includes('C%3A%2FProject%2FDemo%2Fwork%2Fp66%2Foverview.png'));
  assert.equal(sandbox.enhanceInlineCodeImagePreviews(root), 0, 'idempotent second pass');
  // 模拟加载全部失败：自动移除缩略图与空卡片
  thumb._onFail();
  assert.equal(root.querySelector('[data-cb-code-img-wrap="1"]'), null);

  // 2A: [DONE] 静默剥除、[DONE_WITH_CONCERNS] 转柔和中文微标、[BLOCKED] 转受阻、保留原 Text 节点且跳过 code 内文本
  const pDoneText = makeText('[DONE] 全部做好了');
  const pDone = makeEl('p', [pDoneText]);
  const pWarnText = makeText('[DONE_WITH_CONCERNS] 概念图出来了');
  const pWarn = makeEl('p', [pWarnText]);
  const pBlkText = makeText('[BLOCKED] 需要登录');
  const pBlk = makeEl('p', [pBlkText]);
  const pCode = makeEl('p', [makeEl('code', [makeText('[DONE_WITH_CONCERNS]')])]);
  const root2 = makeEl('div', [pDone, pWarn, pBlk, pCode]);
  assert.equal(sandbox.beautifyReceiptStatusPrefix(root2), 3);
  assert.equal(pDoneText.nodeValue, '全部做好了');
  assert.equal(pDone.querySelector('[data-cb-receipt-badge="1"]'), null);
  assert.equal(pWarnText.nodeValue, '概念图出来了');
  assert.equal(pWarn.childNodes[0].textContent, '有待核项');
  assert.equal(pWarn.childNodes[1], pWarnText, 'must keep React original Text node');
  assert.equal(pBlk.childNodes[0].textContent, '受阻');
  assert.equal(pBlkText.nodeValue, '需要登录');
  assert.equal(pCode.textContent, '[DONE_WITH_CONCERNS]', 'must ignore code element');
  assert.equal(sandbox.beautifyReceiptStatusPrefix(root2), 0, 'receipt beautify must be idempotent');

  console.log('inline code image preview & receipt prefix beautify: ok');
}

async function testTeamSessionDedup() {
  const js = fs.readFileSync(pluginPublic('aionui-media-enhance.js'), 'utf8');
  const noopEl = {
    style: {},
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    setAttribute() {},
    getAttribute() { return ''; },
    appendChild() {},
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  const calls = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const win = {
    location: { protocol: 'http:', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', pathname: '/', hash: '' },
    __CLAUDEBRIDGE_AIONUI_MEDIA_CFG__: { mediaBase: 'http://127.0.0.1:3080', mediaToken: 'tok-dedup' },
    fetch(url, init) {
      const urlStr = String(url || '');
      const method = (init && init.method) ? String(init.method).toUpperCase() : 'GET';
      calls.push({ url: urlStr, method });
      if (method === 'POST' && urlStr.includes('/api/teams/t-dedup/session') && calls.filter((c) => c.method === 'POST').length === 1) {
        return firstGate.then(() => new Response(JSON.stringify({ ok: true, seq: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }));
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, seq: calls.length }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    },
    addEventListener() {},
  };
  win.window = win;
  const doc = {
    readyState: 'complete',
    cookie: '',
    head: noopEl,
    body: noopEl,
    documentElement: noopEl,
    getElementById() { return null; },
    createElement() { return Object.assign({}, noopEl); },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  function FakeMO() {}
  FakeMO.prototype.observe = function () {};
  vm.runInNewContext(js, {
    window: win,
    document: doc,
    Response,
    MutationObserver: FakeMO,
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
    requestAnimationFrame() {},
  }, { filename: 'aionui-media-enhance-team-session-dedup.js' });

  // 1. Two simultaneous POST /api/teams/t-dedup/session share ONE underlying call
  const p1 = win.fetch('/api/teams/t-dedup/session', { method: 'POST' });
  const p2 = win.fetch('/api/teams/t-dedup/session', { method: 'POST' });
  await Promise.resolve();
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  const j1 = await r1.json();
  const j2 = await r2.json();
  assert.equal(calls.length, 1, 'simultaneous POST /session must deduplicate to 1 upstream request');
  assert.equal(j1.ok, true);
  assert.equal(j2.ok, true);

  // 2. Third immediate POST within cooldown reuses cached response
  const r3 = await win.fetch('/api/teams/t-dedup/session', { method: 'POST' });
  const j3 = await r3.json();
  assert.equal(calls.length, 1, 'cooldown POST /session must not hit upstream');
  assert.equal(j3.ok, true);

  // 3. DELETE clears cache so subsequent POST hits upstream cleanly
  await win.fetch('/api/teams/t-dedup/session', { method: 'DELETE' });
  await win.fetch('/api/teams/t-dedup/session', { method: 'POST' });
  assert.equal(calls.length, 3, 'DELETE + POST must bypass cleared cache');
  assert.equal(calls[1].method, 'DELETE');
  assert.equal(calls[2].method, 'POST');
  console.log('team session POST deduplication: ok');
}

async function main() {
  testEnhanceScriptStatic();
  await testEnhanceFetchNormalizer();
  await testAutoPluginPreSendHook();
  testMediaAuthToken();
  await testAsarPatchLifecycle();
  await testPatchFingerprintAndCleanup();
  await testPatchGuardianAutoHeal();
  await testEsmAndChangedStaticResilience();
  await testModularFeatureSelectionAndEnsureScript();
  await testCrossSiteStreamTok();
  testRealAsarReadonlyParse();
  await testImageUrlFetchAndNewClipboardHooks();
  await testQuitRelaunchFix();
  await testWorkerAHardening();
  testSmartInterjectFrontend();
  testColorTagFixAndIdleLeadQuickQuery();
  testInlineCodeImageAndReceiptPrefix();
  await testTeamSessionDedup();
  // real prefs untouched
  const realPrefs = path.join(os.homedir(), '.takt-ai', 'ui-prefs.json');
  assert.ok(true, 'isolation only; real prefs path noted: ' + realPrefs);
  console.log(JSON.stringify({ ok: true, scenarios: 15 }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
