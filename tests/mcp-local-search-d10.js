#!/usr/bin/env node
/**
 * D10: name_pattern-only search must scan real files.
 * Covers node-fallback (rg disabled) and the ripgrep main path when rg exists.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-mcp-d10-'));
const workspace = path.join(tmpHome, 'workspace');

function writeFile(rel, body = '') {
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function parseScanned(text) {
  const m = String(text || '').match(/scanned\s+(\d+)\s+files/i);
  return m ? Number(m[1]) : -1;
}

function assertNoDriveLeak(text) {
  assert.doesNotMatch(String(text || ''), /[A-Za-z]:[\\/]/, text);
}

try {
  writeFile('main.gd', 'extends Node\n');
  writeFile('scripts/player.gd', 'extends CharacterBody2D\n');
  writeFile('docs/readme.md', '# readme\n');
  writeFile('docs/UPPER.MD', '# upper\n');
  writeFile('docs/readme.md.bak', 'not markdown\n');
  writeFile('work/notes.md', '# notes\n');
  writeFile('code/e2e_probe.gd', 'extends Node\n');
  writeFile('src/hit.txt', 'alpha-marker-line\n');
  writeFile('src/miss.txt', 'nothing\n');
  writeFile('notes/hit.md', 'alpha-marker-line\n');
  writeFile('work/secret.txt', 'alpha-marker-line\n');
  writeFile('src/query-wins.txt', 'query-only-marker\n');
  writeFile('.git/HEAD', 'ref: refs/heads/main\n');
  writeFile('.git/foo.gd', 'extends Node\n');
  writeFile('node_modules/pkg/leak.gd', 'extends Node\n');

  fs.writeFileSync(
    path.join(tmpHome, 'ui-prefs.json'),
    JSON.stringify({ workDir: workspace, chatsDir: '', extraDirs: [], projects: [] }, null, 2),
    'utf8'
  );

  process.env.CLAUDEBRIDGE_HOME = tmpHome;
  process.env.TAKT_HOME = tmpHome;
  process.env.TAKT_REQUIRE_MCP_TOKEN = '0';
  process.env.CLAUDEBRIDGE_DISABLE_RG = '1';

  const privacy = require('../mcp-server/privacy-shield.js');
  const mcp = require('../mcp-server/server.js');

  assert.equal(privacy.rgIncludeGlob('*.gd'), '*.gd');
  assert.equal(privacy.rgIncludeGlob('*.md'), '*.md');
  assert.equal(privacy.rgIncludeGlob('*probe*'), '*probe*');
  assert.equal(privacy.rgIncludeGlob('e2e_probe'), '*e2e_probe*');
  assert.equal(privacy.rgIncludeGlob('work\\*.md'), 'work/**/*.md');
  assert.equal(privacy.rgIncludeGlob('*'), '');

  const matchMd = mcp.buildNameMatcher('*.md', false);
  assert.equal(matchMd('docs/readme.md', 'readme.md'), true);
  assert.equal(matchMd('docs/UPPER.MD', 'UPPER.MD'), true);
  assert.equal(matchMd('docs/readme.md.bak', 'readme.md.bak'), false);
  assert.equal(matchMd('work/notes.md', 'notes.md'), true);

  const matchProbe = mcp.buildNameMatcher('*probe*', false);
  assert.equal(matchProbe('code/e2e_probe.gd', 'e2e_probe.gd'), true);
  assert.equal(matchProbe('scripts/player.gd', 'player.gd'), false);

  const matchSub = mcp.buildNameMatcher('e2e_probe', false);
  assert.equal(matchSub('code/e2e_probe.gd', 'e2e_probe.gd'), true);
  assert.equal(matchSub('code/other.gd', 'other.gd'), false);

  async function search(args) {
    const out = await mcp.executeTool('local_search_files', args);
    if (out && typeof out === 'object' && typeof out.__mcp_text === 'string') return out.__mcp_text;
    return out;
  }

  async function main() {
    const gd = await search({ name_pattern: '*.gd' });
    assert.match(gd, /engine: node-fallback/);
    assert.doesNotMatch(gd, /scanned 0 files/);
    assert.ok(parseScanned(gd) >= 4, gd);
    assert.match(gd, /(^|\n)main\.gd(\n|$)/);
    assert.match(gd, /scripts\/player\.gd/);
    assert.match(gd, /code\/e2e_probe\.gd/);
    assert.doesNotMatch(gd, /\.git\/foo\.gd/);
    assert.doesNotMatch(gd, /node_modules\/pkg\/leak\.gd/);
    assertNoDriveLeak(gd);

    const md = await search({ name_pattern: '*.md' });
    assert.match(md, /engine: node-fallback/);
    assert.ok(parseScanned(md) > 0, md);
    assert.match(md, /docs\/readme\.md/);
    assert.match(md, /docs\/UPPER\.MD/i);
    assert.match(md, /work\/notes\.md/);
    assert.match(md, /notes\/hit\.md/);
    assert.doesNotMatch(md, /readme\.md\.bak/);

    const probe = await search({ name_pattern: '*probe*' });
    assert.match(probe, /engine: node-fallback/);
    assert.match(probe, /code\/e2e_probe\.gd/);
    assert.doesNotMatch(probe, /player\.gd/);
    assert.ok(parseScanned(probe) > 0, probe);

    const sub = await search({ name_pattern: 'e2e_probe' });
    assert.match(sub, /code\/e2e_probe\.gd/);
    assert.ok(parseScanned(sub) > 0, sub);

    const miss = await search({ name_pattern: 'NO_SUCH_FILE_ZZZ', pattern: '' });
    assert.match(miss, /engine: node-fallback/);
    assert.match(miss, /hits=0/);
    assert.ok(parseScanned(miss) > 0, miss);
    assert.doesNotMatch(miss, /scanned 0 files/);
    assert.match(miss, /无匹配结果/);

    const combo = await search({ pattern: 'alpha-marker-line', name_pattern: '*.txt' });
    assert.match(combo, /engine: node-fallback/);
    assert.ok(parseScanned(combo) > 0, combo);
    assert.match(combo, /src\/hit\.txt/);
    assert.doesNotMatch(combo, /src\/miss\.txt/);
    assert.doesNotMatch(combo, /notes\/hit\.md/);
    assert.doesNotMatch(combo, /work\/secret\.txt/);

    const patternOnly = await search({ pattern: 'alpha-marker-line' });
    assert.match(patternOnly, /src\/hit\.txt/);
    assert.match(patternOnly, /notes\/hit\.md/);
    assert.doesNotMatch(patternOnly, /work\/secret\.txt/);

    const queryOnly = await search({ query: 'query-only-marker' });
    assert.match(queryOnly, /src\/query-wins\.txt/);
    assert.doesNotMatch(queryOnly, /alpha-marker-line/);

    const queryWins = await search({
      query: 'query-only-marker',
      pattern: 'alpha-marker-line',
      name_pattern: '*.txt',
    });
    assert.match(queryWins, /src\/query-wins\.txt/);
    assert.doesNotMatch(queryWins, /src\/hit\.txt/);

    const blankPattern = await search({ pattern: '   ', name_pattern: '*.md' });
    assert.match(blankPattern, /engine: node-fallback/);
    assert.match(blankPattern, /work\/notes\.md/);
    assert.ok(parseScanned(blankPattern) > 0, blankPattern);

    const heavy = await search({ pattern: 'alpha-marker-line', include_heavy_dirs: true });
    assert.match(heavy, /work\/secret\.txt/);

    await assert.rejects(() => search({}), /name_pattern/);
    await assert.rejects(() => search({ pattern: '', query: '' }), /name_pattern/);

    delete process.env.CLAUDEBRIDGE_DISABLE_RG;
    const live = await search({ name_pattern: '*.gd' });
    assert.match(live, /main\.gd/);
    assert.match(live, /scripts\/player\.gd/);
    assert.match(live, /code\/e2e_probe\.gd/);
    assert.doesNotMatch(live, /\.git\/foo\.gd/);
    assert.doesNotMatch(live, /node_modules\/pkg\/leak\.gd/);
    assert.doesNotMatch(live, /scanned 0 files/);
    assertNoDriveLeak(live);

    let engine = 'node-fallback';
    if (/engine: ripgrep/.test(live)) {
      engine = 'ripgrep';
      const liveProbe = await search({ name_pattern: '*probe*' });
      assert.match(liveProbe, /engine: ripgrep/);
      assert.match(liveProbe, /code\/e2e_probe\.gd/);
      assert.doesNotMatch(liveProbe, /scanned 0 files/);

      const liveSub = await search({ name_pattern: 'e2e_probe' });
      assert.match(liveSub, /code\/e2e_probe\.gd/);
      assert.match(liveSub, /engine: ripgrep/);

      const liveMd = await search({ name_pattern: '*.md' });
      assert.match(liveMd, /engine: ripgrep/);
      assert.match(liveMd, /docs\/readme\.md/);
      assert.match(liveMd, /docs\/UPPER\.MD/i);
      assert.match(liveMd, /work\/notes\.md/);
      assert.doesNotMatch(liveMd, /readme\.md\.bak/);
      assert.doesNotMatch(liveMd, /scanned 0 files/);

      const liveMiss = await search({ name_pattern: 'NO_SUCH_FILE_ZZZ', pattern: '' });
      assert.match(liveMiss, /engine: ripgrep/);
      assert.match(liveMiss, /hits: 0/);
      assert.doesNotMatch(liveMiss, /scanned 0 files/);

      const liveCombo = await search({ pattern: 'alpha-marker-line', name_pattern: '*.txt' });
      assert.match(liveCombo, /engine: ripgrep/);
      assert.match(liveCombo, /src\/hit\.txt/);
      assert.doesNotMatch(liveCombo, /src\/miss\.txt/);
      assert.doesNotMatch(liveCombo, /notes\/hit\.md/);
      assert.doesNotMatch(liveCombo, /work\/secret\.txt/);
      assertNoDriveLeak(liveCombo);

      const livePattern = await search({ pattern: 'alpha-marker-line' });
      assert.match(livePattern, /src\/hit\.txt/);
      assert.match(livePattern, /notes\/hit\.md/);
      assert.doesNotMatch(livePattern, /work\/secret\.txt/);
      assert.match(livePattern, /engine: ripgrep/);

      const liveQuery = await search({ query: 'query-only-marker' });
      assert.match(liveQuery, /src\/query-wins\.txt/);
      assert.match(liveQuery, /engine: ripgrep/);
    } else {
      assert.match(live, /engine: node-fallback/);
      assert.ok(parseScanned(live) > 0, live);
    }

    console.log(JSON.stringify({
      ok: true,
      fallbackScannedMiss: parseScanned(miss),
      fallbackScannedGd: parseScanned(gd),
      mainEngine: engine,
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
