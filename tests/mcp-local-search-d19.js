#!/usr/bin/env node
/**
 * D19: local_search_files must map authorized drive paths and redact every
 * other drive letter before the snippet is truncated, on both ripgrep and
 * node-fallback. http:// and https:// must stay intact.
 */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DRIVE_LEAK = /(?<![A-Za-z])[A-Za-z]:(?:[\\/]|$)/;

function assertNoDrive(text, label) {
  if (DRIVE_LEAK.test(String(text || ''))) {
    throw new Error(label + ': output still contains a drive letter');
  }
}

function mustInclude(text, needle, label) {
  if (!String(text || '').includes(needle)) {
    throw new Error(label + ' missing ' + needle);
  }
}

const fakeRoots = [
  { rawPath: 'D:\\Auth\\Proj', realPath: 'D:\\Auth\\Proj', role: 'workspace', virtual: '/workspace' },
  { rawPath: 'E:\\Extra\\Lib', realPath: 'E:\\Extra\\Lib', role: 'extra', virtual: '/extra/Lib' },
  { rawPath: 'F:\\Chat\\box', realPath: 'F:\\Chat\\box', role: 'chats', virtual: '/chats' },
];

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-mcp-d19-'));
const workspace = path.join(tmpHome, 'workspace');
const extra = path.join(tmpHome, 'ExtraLib');
const chats = path.join(tmpHome, 'ChatsBox');

function writeFile(rel, body) {
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function flipDrive(abs) {
  return String(abs).replace(/^([A-Za-z])/, (ch) => (
    ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()
  ));
}

function mixedSep(abs) {
  const segs = String(abs).split(/[\\/]/);
  return segs[0] + '\\' + segs.slice(1).join('/') ;
}

try {
  fs.mkdirSync(extra, { recursive: true });
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, 'ui-prefs.json'),
    JSON.stringify({
      workDir: workspace,
      chatsDir: chats,
      extraDirs: [extra],
      projects: [],
    }, null, 2),
    'utf8'
  );

  const authFile = path.join(workspace, 'sub', 'file.txt');
  const extraFile = path.join(extra, 'lib', 'a.js');
  const chatFile = path.join(chats, 's.jsonl');
  const esc = (p) => String(p).replace(/\\/g, '\\\\');

  writeFile('notes/urls.txt', 'http://example.com/a https://example.com/b E:\\secret\\leak\n');
  writeFile('notes/auth-bs.txt', authFile + '\n');
  writeFile('notes/auth-fw.txt', authFile.replace(/\\/g, '/') + '\n');
  writeFile('notes/auth-esc.txt', esc(authFile) + '\n');
  writeFile('notes/auth-case.txt', flipDrive(authFile) + '\n');
  writeFile('notes/auth-mixed.txt', mixedSep(authFile) + '\n');
  writeFile('notes/extra.txt', extraFile + '\n');
  writeFile('notes/chats.txt', chatFile + '\n');
  writeFile('notes/unauth.txt', 'E:\\secret\\leak\nE:/other/leak\nC:/Windows/Temp/x\n' + esc('E:\\secret\\leak') + '\n');
  writeFile('notes/cut.txt', 'P'.repeat(210) + ' E:\\abLEAKTAIL\n');
  writeFile('notes/long.txt', 'E:\\' + 'b'.repeat(400) + '\n');
  writeFile('notes/urls-only.txt', 'see http://example.com/a and https://example.com/b\n');

  process.env.CLAUDEBRIDGE_HOME = tmpHome;
  process.env.TAKT_HOME = tmpHome;
  process.env.TAKT_REQUIRE_MCP_TOKEN = '0';
  process.env.CLAUDEBRIDGE_DISABLE_RG = '1';

  const privacy = require('../mcp-server/privacy-shield.js');
  const uiPrefs = require('../server/ui-prefs.js');
  const mcp = require('../mcp-server/server.js');

  const query = '[A-Za-z]:[\\\\/]';
  const norm = privacy.normalizeSearchRegexQuery(query, { caseSensitive: false });
  assert.equal(norm.isRegex, true);
  assert.equal(norm.regex.test('E:\\secret'), true);
  assert.equal(norm.regex.test('E:/secret'), true);
  assert.equal(norm.regex.test('http://example.com'), true);

  const codeSample = [
    'Windows stays',
    'http://example.com/a',
    'https://example.com/b',
    'D:\\Auth\\Proj\\a\\b.txt',
    'd:/auth/proj/a/b.txt',
    'D:\\\\Auth\\\\Proj\\\\a\\\\b.txt',
    'E:\\Extra\\Lib\\q.js',
    'F:/Chat/box/s.jsonl',
    'E:\\secret\\leak',
    'C:/Windows/Temp/x',
  ].join(' ');
  const coded = privacy.sanitizeForRemoteClaude(codeSample, fakeRoots, { mode: 'code' });
  assert.equal(coded.includes('Windows stays'), true);
  mustInclude(coded, 'http://example.com/a', 'code-url');
  mustInclude(coded, 'https://example.com/b', 'code-url');
  mustInclude(coded, '/workspace/a/b.txt', 'code-map');
  mustInclude(coded, '/extra/Lib/q.js', 'code-extra');
  mustInclude(coded, '/chats/s.jsonl', 'code-chats');
  mustInclude(coded, '[redacted-path]', 'code-redact');
  assertNoDrive(coded, 'code-mode');

  const strict = privacy.sanitizeForRemoteClaude('Windows http://example.com/a E:\\secret\\leak', fakeRoots, { mode: 'strict' });
  mustInclude(strict, 'HostOS', 'strict-win');
  mustInclude(strict, 'http://example.com/a', 'strict-url');
  mustInclude(strict, '[redacted-path]', 'strict-redact');
  assertNoDrive(strict, 'strict-mode');

  const cutRaw = 'P'.repeat(210) + ' E:\\abLEAKTAIL';
  const cutFull = privacy.redactLocalDrivePaths(cutRaw, fakeRoots);
  const cutHead = privacy.clipSearchSnippet(cutRaw, fakeRoots, 220);
  assert.equal(cutFull.includes('LEAKTAIL'), false);
  assert.equal(cutHead.includes('LEAKTAIL'), false);
  assertNoDrive(cutFull, 'cut-full');
  assertNoDrive(cutHead, 'cut-head');
  assert.ok(cutHead.length <= 220);
  assert.equal(cutHead.includes('[redac'), true);
  const longPath = 'E:\\' + 'b'.repeat(400);
  const longHead = privacy.clipSearchSnippet(longPath, fakeRoots, 220);
  assertNoDrive(longHead, 'long-path');
  assert.equal(longHead.includes('b'.repeat(20)), false);
  assert.equal(longHead.includes('[redacted-path]'), true);

  privacy.invalidateRootsCache();
  const liveRoots = privacy.buildAuthorizedRoots(uiPrefs, () => workspace, { force: true });
  const virtuals = liveRoots.map((r) => r.virtual);
  mustInclude(virtuals.join(','), '/workspace', 'virt-workspace');
  mustInclude(virtuals.join(','), '/extra/ExtraLib', 'virt-extra');
  mustInclude(virtuals.join(','), '/chats', 'virt-chats');

  async function search(args) {
    const res = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'local_search_files', arguments: args },
    });
    const text = (res && res.result && Array.isArray(res.result.content))
      ? res.result.content.map((c) => (c && c.text) || '').join('\n')
      : '';
    if (!res || !res.result || res.result.isError) {
      throw new Error('tools/call failed');
    }
    return text;
  }

  function assertEngine(text, engine) {
    mustInclude(text, 'engine: ' + engine, engine);
    assertNoDrive(text, engine);
    mustInclude(text, 'notes/auth-bs.txt:', engine + ' path');
    mustInclude(text, '/workspace/sub/file.txt', engine + ' workspace');
    mustInclude(text, '/extra/ExtraLib/lib/a.js', engine + ' extra');
    mustInclude(text, '/chats/s.jsonl', engine + ' chats');
    mustInclude(text, '[redacted-path]', engine + ' redact');
    mustInclude(text, 'http://example.com/a', engine + ' http');
    mustInclude(text, 'https://example.com/b', engine + ' https');
    if (!/P{40}/.test(text)) throw new Error(engine + ' missing truncation fixture');
    const cutLine = String(text).split(/\n/).find((line) => /P{40}/.test(line));
    assertNoDrive(cutLine, engine + ' cut-line');
    assert.equal(String(cutLine).includes('LEAKTAIL'), false);
  }

  function rgOnPath() {
    const r = spawnSync('rg', ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 8000 });
    return r.status === 0;
  }

  async function main() {
    const nodeText = await search({
      path: '/workspace',
      query,
      is_regex: true,
      max_results: 40,
    });
    assert.match(nodeText, /engine: node-fallback/);
    const scanned = Number((nodeText.match(/scanned\s+(\d+)\s+files/i) || [])[1] || 0);
    assert.ok(scanned > 0);
    assertEngine(nodeText, 'node-fallback');

    if (!rgOnPath()) throw new Error('ripgrep is not on PATH');
    delete process.env.CLAUDEBRIDGE_DISABLE_RG;
    const rgText = await search({
      path: '/workspace',
      query,
      is_regex: true,
      max_results: 40,
    });
    assert.match(rgText, /engine: ripgrep/);
    assert.doesNotMatch(rgText, /node-fallback/);
    assertEngine(rgText, 'ripgrep');
    console.log('d19 ok');
  }

  main().catch((err) => {
    console.error(err && err.message ? err.message : 'd19 failed');
    process.exitCode = 1;
  }).finally(() => {
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  });
} catch (err) {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error(err && err.message ? err.message : 'd19 failed');
  process.exit(1);
}
