#!/usr/bin/env node
/**
 * P1: wide-root name_pattern stays on ripgrep, skips heavy dirs, and
 * marks scan/result caps instead of a silent hits=0.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-mcp-p1-'));
const workspace = path.join(tmpHome, 'workspace');
const INCOMPLETE = '结果不完整：已达扫描上限，请缩小目录范围';
const HEAVY = ['.git', '.godot', '.import', 'node_modules', 'bin', 'obj', 'dist', 'build'];

function writeFile(rel, body = 'x') {
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function assertNoDrive(text) {
  assert.doesNotMatch(String(text || ''), /[A-Za-z]:[\\/]/, String(text).slice(0, 500));
}

try {
  for (const dir of HEAVY) writeFile(`${dir}/reply_t7_ag_retest.md`, 'heavy');
  writeFile('node_modules/pkg/reply_t7_cursor_retest.md', 'heavy');
  writeFile('work/collab/inbox/reply_t7_ag_retest.md', 'ag');
  writeFile('work/collab/inbox/reply_t7_cursor_retest.md', 'cursor');
  writeFile('work/collab/inbox/extra_t7_a_retest.md', 'a');
  writeFile('work/collab/inbox/extra_t7_b_retest.md', 'b');
  writeFile('work/collab/inbox/extra_t7_c_retest.md', 'c');
  writeFile('work/collab/inbox/extra_t7_d_retest.md', 'd');
  writeFile('assets/keep_t7_z_retest.md', 'asset');
  writeFile('build/reply_t7_cursor_retest.md', 'build-named');

  fs.writeFileSync(
    path.join(tmpHome, 'ui-prefs.json'),
    JSON.stringify({ workDir: workspace, chatsDir: '', extraDirs: [], projects: [] }, null, 2),
    'utf8'
  );

  process.env.CLAUDEBRIDGE_HOME = tmpHome;
  process.env.TAKT_HOME = tmpHome;
  process.env.TAKT_REQUIRE_MCP_TOKEN = '0';
  delete process.env.CLAUDEBRIDGE_DISABLE_RG;
  delete process.env.CLAUDEBRIDGE_SEARCH_SCAN_CAP;

  const mcp = require('../mcp-server/server.js');

  async function search(args) {
    const res = await mcp.handleJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'local_search_files', arguments: args },
    });
    const text = (res && res.result && Array.isArray(res.result.content))
      ? res.result.content.map((c) => (c && c.text) || '').join('\n')
      : '';
    if (!res || !res.result || res.result.isError) {
      throw new Error(text || 'tools/call failed');
    }
    return { text, structured: res.result.structuredContent || null, raw: res };
  }

  function assertHeavySkipped(text) {
    for (const dir of HEAVY) {
      assert.doesNotMatch(text, new RegExp(`(^|\\n)${dir.replace('.', '\\.')}/`, 'i'), text);
    }
  }

  async function main() {
    const wide = await search({ path: '/workspace', name_pattern: '*t7_*retest*' });
    assert.match(wide.text, /engine: ripgrep/);
    assert.doesNotMatch(wide.text, /node-fallback/);
    assert.match(wide.text, /work\/collab\/inbox\/reply_t7_ag_retest\.md/);
    assert.match(wide.text, /work\/collab\/inbox\/reply_t7_cursor_retest\.md/);
    assert.match(wide.text, /assets\/keep_t7_z_retest\.md/);
    assertHeavySkipped(wide.text);
    assert.doesNotMatch(wide.text, /truncated: true/);
    assert.doesNotMatch(wide.text, /结果不完整/);
    assert.equal(wide.structured && wide.structured.truncated, false);
    assert.equal(wide.structured && wide.structured.scanLimited, false);
    assert.equal(wide.structured && wide.structured.engine, 'ripgrep');
    assert.ok(wide.structured.hits >= 6, wide.text);
    assertNoDrive(wide.text);
    assertNoDrive(JSON.stringify(wide.structured));

    const named = await search({ path: '/workspace', name_pattern: 'build/*t7_*retest*' });
    assert.match(named.text, /engine: ripgrep/);
    assert.match(named.text, /build\/reply_t7_ag_retest\.md/);
    assert.match(named.text, /build\/reply_t7_cursor_retest\.md/);
    assert.doesNotMatch(named.text, /work\/collab\/inbox/);
    assertNoDrive(named.text);

    process.env.CLAUDEBRIDGE_SEARCH_SCAN_CAP = '2';
    const rgScan = await search({ path: '/workspace', name_pattern: '*t7_*retest*' });
    assert.match(rgScan.text, /engine: ripgrep/);
    assert.match(rgScan.text, /truncated: true/);
    assert.match(rgScan.text, /结果不完整：已达扫描上限，请缩小目录范围/);
    assert.equal(rgScan.text.includes(INCOMPLETE), true);
    assert.equal(rgScan.structured && rgScan.structured.truncated, true);
    assert.equal(rgScan.structured && rgScan.structured.scanLimited, true);
    assert.ok(rgScan.structured.hits <= 2, rgScan.text);
    assert.ok(rgScan.structured.hits >= 1, rgScan.text);
    assertNoDrive(rgScan.text);
    assertNoDrive(JSON.stringify(rgScan.structured));

    delete process.env.CLAUDEBRIDGE_SEARCH_SCAN_CAP;
    const rgResult = await search({ path: '/workspace', name_pattern: '*t7_*retest*', max_results: 1 });
    assert.match(rgResult.text, /engine: ripgrep/);
    assert.match(rgResult.text, /truncated: true/);
    assert.doesNotMatch(rgResult.text, /结果不完整/);
    assert.equal(rgResult.structured && rgResult.structured.truncated, true);
    assert.equal(rgResult.structured && rgResult.structured.scanLimited, false);
    assert.equal(rgResult.structured && rgResult.structured.hits, 1);
    assertNoDrive(rgResult.text);

    process.env.CLAUDEBRIDGE_DISABLE_RG = '1';
    process.env.CLAUDEBRIDGE_SEARCH_SCAN_CAP = '2';
    const nodeScan = await search({ path: '/workspace', name_pattern: '*t7_*retest*' });
    assert.match(nodeScan.text, /engine: node-fallback/);
    assert.match(nodeScan.text, /truncated: true/);
    assert.match(nodeScan.text, /结果不完整：已达扫描上限，请缩小目录范围/);
    assert.equal(nodeScan.structured && nodeScan.structured.truncated, true);
    assert.equal(nodeScan.structured && nodeScan.structured.scanLimited, true);
    assert.equal(nodeScan.structured && nodeScan.structured.engine, 'node-fallback');
    assert.ok(nodeScan.structured.hits <= 2, nodeScan.text);
    assert.doesNotMatch(nodeScan.text, /无匹配结果/);
    assertNoDrive(nodeScan.text);
    assertNoDrive(JSON.stringify(nodeScan.structured));

    delete process.env.CLAUDEBRIDGE_SEARCH_SCAN_CAP;
    const nodeResult = await search({ path: '/workspace', name_pattern: '*t7_*retest*', max_results: 1 });
    assert.match(nodeResult.text, /engine: node-fallback/);
    assert.match(nodeResult.text, /truncated: true/);
    assert.doesNotMatch(nodeResult.text, /结果不完整/);
    assert.equal(nodeResult.structured && nodeResult.structured.truncated, true);
    assert.equal(nodeResult.structured && nodeResult.structured.scanLimited, false);
    assert.equal(nodeResult.structured && nodeResult.structured.hits, 1);
    assertNoDrive(nodeResult.text);

    const nodeWide = await search({ path: '/workspace', name_pattern: '*t7_*retest*' });
    assert.match(nodeWide.text, /engine: node-fallback/);
    assert.match(nodeWide.text, /work\/collab\/inbox\/reply_t7_ag_retest\.md/);
    assert.match(nodeWide.text, /work\/collab\/inbox\/reply_t7_cursor_retest\.md/);
    assertHeavySkipped(nodeWide.text);
    assert.equal(nodeWide.structured && nodeWide.structured.truncated, false);
    assertNoDrive(nodeWide.text);

    const nodeNamed = await search({ path: '/workspace', name_pattern: 'build/*t7_*retest*' });
    assert.match(nodeNamed.text, /build\/reply_t7_ag_retest\.md/);
    assert.doesNotMatch(nodeNamed.text, /work\/collab\/inbox/);
    assertNoDrive(nodeNamed.text);

    console.log(JSON.stringify({
      ok: true,
      wideHits: wide.structured.hits,
      rgScanHits: rgScan.structured.hits,
      nodeScanHits: nodeScan.structured.hits,
    }));
  }

  main().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }).finally(() => {
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  });
} catch (err) {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
}
