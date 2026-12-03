#!/usr/bin/env node
/**
 * Offline regression: local_search_files name_pattern / empty pattern /
 * node-fallback scanned count / content and combo search.
 * Enters through the MCP tools/call handler, not a private helper.
 */
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-mcp-search-'));
const workspace = path.join(tmpHome, 'workspace');

function writeFile(rel, body = '') {
  const abs = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function rgOnPath() {
  const r = spawnSync('rg', ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 8000 });
  return r.status === 0;
}

try {
  writeFile('main.gd', 'extends Node\n');
  writeFile('scripts/player.gd', 'extends CharacterBody2D\n');
  writeFile('code/e2e_probe.gd', 'extends Node\nfunc _ready():\n\tprint("CURSOR_E2E_OK_1128")\n');
  writeFile('src/other_probe.gd', 'extends Node\nfunc _ready():\n\tprint("CURSOR_E2E_OK_1128")\n');
  writeFile('probe_note.md', '# probe note\n');
  writeFile('docs/probe_note.md', '# docs probe note\n');
  writeFile('src/decoy_probe.txt', 'work-probe-marker\n');
  writeFile('work/nested/probe_note.md', 'work-probe-marker\n');
  writeFile('work/E2E_PROBE.txt', 'case probe\n');
  writeFile('pack/e2e_probe/readme.txt', 'probe dir note\n');
  writeFile('work/HANDOFF.md', 'handoff note\n');
  writeFile('work/collab/inbox/reply.md', 'reply note\n');
  writeFile('work/secret_marker.txt', 'content marker in work\n');
  writeFile('work/foo_probe_bar.txt', 'name fixture only\n');
  writeFile('docs/Guide.MD', '# guide\n');
  writeFile('assets/hero.png', 'PNG');
  writeFile('assets/boss.jpg', 'JPG');
  writeFile('.git/HEAD', 'ref: refs/heads/main\n');
  writeFile('node_modules/pkg/index.js', 'module.exports = {}\n');
  writeFile('src/marked.js', 'const x = "marker";\n');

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
  assert.equal(privacy.rgIncludeGlob('*probe*'), '*probe*');
  assert.equal(privacy.rgIncludeGlob('work\\*.md'), 'work/**/*.md');
  assert.equal(privacy.rgIncludeGlob('work/*probe*'), '');
  assert.equal(privacy.rgIncludeGlob('code/e2e*.gd'), '');
  assert.equal(privacy.rgIncludeGlob('code/*probe*'), '');

  assert.ok(mcp.LOCAL_NAME_SEARCH_SKIP_DIRS.has('.git'));
  assert.ok(mcp.LOCAL_NAME_SEARCH_SKIP_DIRS.has('node_modules'));
  assert.equal(mcp.LOCAL_NAME_SEARCH_SKIP_DIRS.has('work'), false);
  assert.equal(mcp.LOCAL_NAME_SEARCH_SKIP_DIRS.has('assets'), false);
  assert.ok(mcp.LOCAL_SEARCH_SKIP_DIRS.has('work'));
  assert.ok(mcp.LOCAL_SEARCH_SKIP_DIRS.has('assets'));

  const matchGd = mcp.buildNameMatcher('*.gd', false);
  assert.ok(matchGd('main.gd', 'main.gd'));
  assert.ok(matchGd('scripts/player.gd', 'player.gd'));
  assert.ok(matchGd('code/e2e_probe.gd', 'e2e_probe.gd'));

  const matchDeep = mcp.buildNameMatcher('**/*.gd', false);
  assert.ok(matchDeep('main.gd', 'main.gd'), '**/*.gd must match root main.gd');
  assert.ok(matchDeep('scripts/player.gd', 'player.gd'));

  const matchImg = mcp.buildNameMatcher('*.{png,jpg}', false);
  assert.ok(matchImg('assets/hero.png', 'hero.png'));
  assert.ok(matchImg('assets/boss.jpg', 'boss.jpg'));
  assert.equal(matchImg('main.gd', 'main.gd'), false);

  const matchWorkMd = mcp.buildNameMatcher('work\\*.md', false);
  assert.ok(matchWorkMd('work/HANDOFF.md', 'HANDOFF.md'));
  assert.ok(matchWorkMd('work/collab/inbox/reply.md', 'reply.md'));

  const matchProbe = mcp.buildNameMatcher('*probe*', false);
  assert.ok(matchProbe('code/e2e_probe.gd', 'e2e_probe.gd'));
  assert.ok(matchProbe('pack/e2e_probe/readme.txt', 'readme.txt'));
  assert.ok(matchProbe('work/foo_probe_bar.txt', 'foo_probe_bar.txt'));

  const matchWorkProbe = mcp.buildNameMatcher('work/*probe*', false);
  assert.ok(matchWorkProbe('work/foo_probe_bar.txt', 'foo_probe_bar.txt'));
  assert.equal(matchWorkProbe('work/HANDOFF.md', 'HANDOFF.md'), false);
  assert.equal(matchWorkProbe('code/e2e_probe.gd', 'e2e_probe.gd'), false);

  const matchProbeCi = mcp.buildNameMatcher('*PROBE*', false);
  assert.ok(matchProbeCi('work/foo_probe_bar.txt', 'foo_probe_bar.txt'));
  assert.ok(matchProbeCi('code/e2e_probe.gd', 'e2e_probe.gd'));
  assert.ok(matchProbeCi('pack/e2e_probe/readme.txt', 'readme.txt'));
  assert.equal(matchProbeCi('work/HANDOFF.md', 'HANDOFF.md'), false);

  const matchCodeProbe = mcp.buildNameMatcher('code/*probe*', false);
  assert.ok(matchCodeProbe('code/e2e_probe.gd', 'e2e_probe.gd'));
  assert.equal(matchCodeProbe('main.gd', 'main.gd'), false);
  assert.equal(matchCodeProbe('scripts/player.gd', 'player.gd'), false);
  assert.equal(matchCodeProbe('work/foo_probe_bar.txt', 'foo_probe_bar.txt'), false);

  const matchSub = mcp.buildNameMatcher('e2e_probe', false);
  assert.ok(matchSub('code/e2e_probe.gd', 'e2e_probe.gd'));
  assert.ok(matchSub('pack/e2e_probe/readme.txt', 'readme.txt'));
  assert.equal(matchSub('main.gd', 'main.gd'), false);

  function parseScanned(text) {
    const m = String(text || '').match(/scanned\s+(\d+)\s+files/i);
    return m ? Number(m[1]) : -1;
  }

  function hitLines(text) {
    return String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l
        && !l.startsWith('Searched ')
        && !l.startsWith('Search root:')
        && !l.startsWith('engine:')
        && !l.startsWith('hits:')
        && l !== '(无匹配结果)');
  }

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
      const err = new Error(text || 'tools/call failed');
      err.isToolError = true;
      throw err;
    }
    return text;
  }

  function assertHas(text, needle, label) {
    assert.ok(hitLines(text).some((h) => h.includes(needle)), `${label} missing ${needle}\n${text}`);
  }

  function assertNodeScanned(text, label) {
    assert.match(text, /engine: node-fallback/, `${label}\n${text}`);
    const n = parseScanned(text);
    assert.ok(n > 0, `${label} scanned=${n}\n${text}`);
    assert.doesNotMatch(text, /scanned 0 files/);
    return n;
  }

  function assertRgScanned(text, label) {
    assert.match(text, /engine: ripgrep/, `${label}\n${text}`);
    const n = parseScanned(text);
    assert.ok(n > 0, `${label} scanned=${n}\n${text}`);
    assert.doesNotMatch(text, /scanned 0 files/);
    return n;
  }

  async function main() {
    const gd = await search({ name_pattern: '*.gd' });
    const gdScanned = assertNodeScanned(gd, '*.gd');
    assertHas(gd, 'main.gd', '*.gd');
    assertHas(gd, 'player.gd', '*.gd');
    assertHas(gd, 'code/e2e_probe.gd', '*.gd');
    assert.doesNotMatch(gd, /readme\.txt/);

    const md = await search({ name_pattern: '*.md' });
    assertNodeScanned(md, '*.md');
    assertHas(md, 'work/HANDOFF.md', '*.md');
    assertHas(md, 'work/collab/inbox/reply.md', '*.md');
    assertHas(md, 'docs/Guide.MD', '*.md');
    assertHas(md, 'docs/probe_note.md', '*.md');
    assert.doesNotMatch(md, /secret_marker/);

    const mdBlank = await search({ pattern: '', name_pattern: '*.md' });
    assertNodeScanned(mdBlank, 'pattern empty *.md');
    assertHas(mdBlank, 'docs/Guide.MD', 'pattern empty *.md');

    const mdSpace = await search({ pattern: '   ', query: '', name_pattern: '*.md' });
    assertNodeScanned(mdSpace, 'blank pattern *.md');
    assertHas(mdSpace, 'HANDOFF.md', 'blank pattern *.md');

    const probeGlob = await search({ name_pattern: '*probe*' });
    assertNodeScanned(probeGlob, '*probe*');
    assertHas(probeGlob, 'code/e2e_probe.gd', '*probe*');
    assertHas(probeGlob, 'docs/probe_note.md', '*probe*');
    assertHas(probeGlob, 'pack/e2e_probe/readme.txt', '*probe*');

    const probeSub = await search({ name_pattern: 'e2e_probe' });
    assertNodeScanned(probeSub, 'e2e_probe');
    assertHas(probeSub, 'code/e2e_probe.gd', 'e2e_probe');
    assertHas(probeSub, 'pack/e2e_probe/readme.txt', 'e2e_probe');

    const deep = await search({ name_pattern: '**/*.gd' });
    assertNodeScanned(deep, '**/*.gd');
    assertHas(deep, 'main.gd', '**/*.gd');
    assertHas(deep, 'player.gd', '**/*.gd');

    const imgs = await search({ name_pattern: '*.{png,jpg}' });
    assertNodeScanned(imgs, 'brace');
    assertHas(imgs, 'hero.png', 'brace');
    assertHas(imgs, 'boss.jpg', 'brace');

    const workMd = await search({ name_pattern: 'work\\*.md' });
    assertNodeScanned(workMd, 'work md');
    assertHas(workMd, 'HANDOFF.md', 'work md');
    assertHas(workMd, 'reply.md', 'work md');
    assert.doesNotMatch(workMd, /Guide\.MD/);

    const miss = await search({ name_pattern: 'NON_EXISTENT_XYZ' });
    assert.match(miss, /hits=0/);
    const scanned = assertNodeScanned(miss, 'miss');
    assert.ok(scanned >= 11, `expected scanned >= 11, got ${scanned}: ${miss}`);
    assert.ok(gdScanned >= 11, `expected *.gd scanned >= 11, got ${gdScanned}`);
    assert.doesNotMatch(miss, /(^|\n)\.git\/HEAD(\n|$)/);
    assert.doesNotMatch(miss, /node_modules\/pkg\/index\.js/);

    const nameAll = await search({ name_pattern: '*' });
    assertNodeScanned(nameAll, '*');
    assert.doesNotMatch(nameAll, /(^|\n)\.git\/HEAD(\n|$)/);
    assert.doesNotMatch(nameAll, /node_modules\/pkg\/index\.js/);
    assertHas(nameAll, 'code/e2e_probe.gd', '*');

    const contentDefault = await search({ query: 'marker' });
    assert.doesNotMatch(contentDefault, /secret_marker/, `work/ should be skipped by default:\n${contentDefault}`);
    assert.match(contentDefault, /marked\.js/, contentDefault);

    const contentAlias = await search({ pattern: 'marker' });
    assert.match(contentAlias, /marked\.js/, contentAlias);
    assert.doesNotMatch(contentAlias, /secret_marker/);

    const contentHeavy = await search({ query: 'marker', include_heavy_dirs: true });
    assert.match(contentHeavy, /secret_marker|work\//, contentHeavy);

    const combo = await search({ pattern: 'extends', name_pattern: '*.gd' });
    assert.match(combo, /main\.gd:\d+:/, combo);
    assert.match(combo, /player\.gd:\d+:/, combo);
    assert.match(combo, /e2e_probe\.gd:\d+:/, combo);
    assert.doesNotMatch(combo, /HANDOFF\.md/);
    assert.doesNotMatch(combo, /Guide\.MD/);

    const queryWins = await search({ query: 'marker', pattern: 'NO_SUCH_TOKEN_ZZZ', name_pattern: '*.js' });
    assert.match(queryWins, /marked\.js/, queryWins);
    assert.doesNotMatch(queryWins, /NO_SUCH_TOKEN_ZZZ/);
    assert.doesNotMatch(queryWins, /secret_marker/);

    const probeNote = await search({ name_pattern: '*probe*', pattern: '' });
    assertNodeScanned(probeNote, 'blank *probe*');
    assertHas(probeNote, 'probe_note.md', 'blank *probe*');
    assertHas(probeNote, 'docs/probe_note.md', 'blank *probe*');
    assertHas(probeNote, 'code/e2e_probe.gd', 'blank *probe*');
    assertHas(probeNote, 'pack/e2e_probe/readme.txt', 'blank *probe*');

    const workProbe = await search({ name_pattern: 'work/*probe*' });
    assertNodeScanned(workProbe, 'work/*probe*');
    assertHas(workProbe, 'work/nested/probe_note.md', 'work/*probe*');
    assertHas(workProbe, 'work/foo_probe_bar.txt', 'work/*probe*');
    assertHas(workProbe, 'work/E2E_PROBE.txt', 'work/*probe*');
    assert.doesNotMatch(workProbe, /code\/e2e_probe\.gd/);
    assert.doesNotMatch(workProbe, /docs\/probe_note\.md/);
    assert.doesNotMatch(workProbe, /decoy_probe/);
    assert.doesNotMatch(workProbe, /(^|\n)probe_note\.md(\n|$)/);

    const workProbeBlank = await search({ name_pattern: 'work\\*probe*', pattern: '' });
    assertNodeScanned(workProbeBlank, 'blank work/*probe*');
    assertHas(workProbeBlank, 'work/nested/probe_note.md', 'blank work/*probe*');

    const folded = await search({ name_pattern: '*PROBE*' });
    assertNodeScanned(folded, '*PROBE*');
    assertHas(folded, 'code/e2e_probe.gd', '*PROBE*');
    assertHas(folded, 'docs/probe_note.md', '*PROBE*');
    assertHas(folded, 'probe_note.md', '*PROBE*');
    assertHas(folded, 'work/E2E_PROBE.txt', '*PROBE*');
    assertHas(folded, 'work/foo_probe_bar.txt', '*PROBE*');
    assertHas(folded, 'pack/e2e_probe/readme.txt', '*PROBE*');
    assert.doesNotMatch(folded, /HANDOFF\.md/);
    assert.doesNotMatch(folded, /marked\.js/);

    const strict = await search({ name_pattern: '*PROBE*', case_sensitive: true });
    assertNodeScanned(strict, 'case *PROBE*');
    assertHas(strict, 'work/E2E_PROBE.txt', 'case *PROBE*');
    assert.doesNotMatch(strict, /code\/e2e_probe\.gd/);
    assert.doesNotMatch(strict, /probe_note\.md/);

    const slashGd = await search({ name_pattern: 'code/e2e*.gd', pattern: '' });
    assertNodeScanned(slashGd, 'code/e2e*.gd');
    assertHas(slashGd, 'code/e2e_probe.gd', 'code/e2e*.gd');
    assert.doesNotMatch(slashGd, /other_probe\.gd/);
    assert.doesNotMatch(slashGd, /player\.gd/);

    const comboSlash = await search({ pattern: 'CURSOR_E2E_OK_1128', name_pattern: 'code/e2e*.gd' });
    assert.match(comboSlash, /engine: node-fallback/, comboSlash);
    assert.match(comboSlash, /code\/e2e_probe\.gd/, comboSlash);
    assert.doesNotMatch(comboSlash, /other_probe\.gd/);

    const comboPath = await search({ pattern: 'extends', name_pattern: 'code/*probe*' });
    assert.match(comboPath, /engine: node-fallback/, comboPath);
    assert.match(comboPath, /code\/e2e_probe\.gd:\d+:/, comboPath);
    assert.doesNotMatch(comboPath, /main\.gd/);
    assert.doesNotMatch(comboPath, /player\.gd/);
    assert.doesNotMatch(comboPath, /other_probe\.gd/);
    assert.doesNotMatch(comboPath, /foo_probe_bar/);

    const comboWork = await search({ pattern: 'work-probe-marker', name_pattern: 'work/*probe*' });
    assertNodeScanned(comboWork, 'combo work/*probe*');
    assert.match(comboWork, /work\/nested\/probe_note\.md/, comboWork);
    assert.doesNotMatch(comboWork, /decoy_probe/);
    assert.doesNotMatch(comboWork, /secret_marker/);
    assert.doesNotMatch(comboWork, /foo_probe_bar/);

    const comboWorkBlankName = await search({ pattern: '', name_pattern: 'work/*probe*' });
    assertNodeScanned(comboWorkBlankName, 'blank pattern work/*probe*');
    assertHas(comboWorkBlankName, 'work/foo_probe_bar.txt', 'blank pattern work/*probe*');
    assert.doesNotMatch(comboWorkBlankName, /docs\/probe_note\.md/);
    assert.doesNotMatch(comboWorkBlankName, /decoy_probe/);

    await assert.rejects(() => search({}), /query\/pattern|name_pattern/);
    await assert.rejects(() => search({ pattern: '', query: '' }), /query\/pattern|name_pattern/);

    assert.equal(rgOnPath(), true, 'ripgrep must be on PATH for CLAUDEBRIDGE_DISABLE_RG=0');
    process.env.CLAUDEBRIDGE_DISABLE_RG = '0';
    const rgGd = await search({ name_pattern: '*.gd' });
    assertRgScanned(rgGd, 'rg *.gd');
    assertHas(rgGd, 'main.gd', 'rg *.gd');
    assertHas(rgGd, 'scripts/player.gd', 'rg *.gd');
    assertHas(rgGd, 'code/e2e_probe.gd', 'rg *.gd');

    const rgMd = await search({ pattern: '', name_pattern: '*.md' });
    assertRgScanned(rgMd, 'rg *.md');
    assertHas(rgMd, 'work/HANDOFF.md', 'rg *.md');
    assertHas(rgMd, 'reply.md', 'rg *.md');
    assertHas(rgMd, 'docs/Guide.MD', 'rg *.md');
    assertHas(rgMd, 'docs/probe_note.md', 'rg *.md');
    assertHas(rgMd, 'probe_note.md', 'rg *.md');
    assertHas(rgMd, 'work/nested/probe_note.md', 'rg *.md');

    const rgProbe = await search({ name_pattern: '*probe*' });
    assertRgScanned(rgProbe, 'rg *probe*');
    assertHas(rgProbe, 'code/e2e_probe.gd', 'rg *probe*');
    assertHas(rgProbe, 'docs/probe_note.md', 'rg *probe*');
    assertHas(rgProbe, 'probe_note.md', 'rg *probe*');
    assertHas(rgProbe, 'pack/e2e_probe/readme.txt', 'rg *probe*');

    const rgProbeBlank = await search({ name_pattern: '*probe*', pattern: '' });
    assertRgScanned(rgProbeBlank, 'rg blank *probe*');
    assertHas(rgProbeBlank, 'probe_note.md', 'rg blank *probe*');
    assertHas(rgProbeBlank, 'docs/probe_note.md', 'rg blank *probe*');

    const rgSub = await search({ name_pattern: 'e2e_probe' });
    assertRgScanned(rgSub, 'rg e2e_probe');
    assertHas(rgSub, 'code/e2e_probe.gd', 'rg e2e_probe');
    assertHas(rgSub, 'pack/e2e_probe/readme.txt', 'rg e2e_probe');

    const rgMiss = await search({ name_pattern: 'NON_EXISTENT_XYZ' });
    assert.match(rgMiss, /engine: ripgrep/, rgMiss);
    assert.match(rgMiss, /hits: 0/, rgMiss);
    assert.doesNotMatch(rgMiss, /node-fallback/);
    assert.doesNotMatch(rgMiss, /scanned 0 files/);
    assert.doesNotMatch(rgMiss, /main\.gd/);

    const rgCombo = await search({ pattern: 'extends', name_pattern: '*.gd' });
    assertRgScanned(rgCombo, 'rg combo *.gd');
    assert.match(rgCombo, /main\.gd:\d+:/, rgCombo);
    assert.match(rgCombo, /e2e_probe\.gd:\d+:/, rgCombo);
    assert.doesNotMatch(rgCombo, /HANDOFF\.md/);

    const rgWorkProbe = await search({ name_pattern: 'work/*probe*' });
    assertRgScanned(rgWorkProbe, 'rg work/*probe*');
    assertHas(rgWorkProbe, 'work/foo_probe_bar.txt', 'rg work/*probe*');
    assertHas(rgWorkProbe, 'work/nested/probe_note.md', 'rg work/*probe*');
    assertHas(rgWorkProbe, 'work/E2E_PROBE.txt', 'rg work/*probe*');
    assert.doesNotMatch(rgWorkProbe, /HANDOFF\.md/);
    assert.doesNotMatch(rgWorkProbe, /code\/e2e_probe\.gd/);
    assert.doesNotMatch(rgWorkProbe, /docs\/probe_note\.md/);
    assert.doesNotMatch(rgWorkProbe, /decoy_probe/);
    assert.doesNotMatch(rgWorkProbe, /(^|\n)probe_note\.md(\n|$)/);

    const rgWorkBlank = await search({ pattern: '', name_pattern: 'work/*probe*' });
    assertRgScanned(rgWorkBlank, 'rg blank work/*probe*');
    assertHas(rgWorkBlank, 'work/foo_probe_bar.txt', 'rg blank work/*probe*');
    assert.doesNotMatch(rgWorkBlank, /decoy_probe/);

    const rgStrict = await search({ name_pattern: '*PROBE*', case_sensitive: true });
    assertRgScanned(rgStrict, 'rg case *PROBE*');
    assertHas(rgStrict, 'work/E2E_PROBE.txt', 'rg case *PROBE*');
    assert.doesNotMatch(rgStrict, /code\/e2e_probe\.gd/);
    assert.doesNotMatch(rgStrict, /foo_probe_bar\.txt/);
    assert.doesNotMatch(rgStrict, /docs\/probe_note\.md/);

    const rgSlash = await search({ pattern: '', name_pattern: 'code/e2e*.gd' });
    assertRgScanned(rgSlash, 'rg code/e2e*.gd');
    assertHas(rgSlash, 'code/e2e_probe.gd', 'rg code/e2e*.gd');
    assert.doesNotMatch(rgSlash, /other_probe\.gd/);

    const rgProbeCi = await search({ name_pattern: '*PROBE*' });
    assertRgScanned(rgProbeCi, 'rg *PROBE*');
    assertHas(rgProbeCi, 'work/foo_probe_bar.txt', 'rg *PROBE*');
    assertHas(rgProbeCi, 'docs/probe_note.md', 'rg *PROBE*');
    assertHas(rgProbeCi, 'code/e2e_probe.gd', 'rg *PROBE*');
    assertHas(rgProbeCi, 'pack/e2e_probe/readme.txt', 'rg *PROBE*');
    assert.doesNotMatch(rgProbeCi, /HANDOFF\.md/);
    assert.doesNotMatch(rgProbeCi, /marked\.js/);

    const rgComboPath = await search({ pattern: 'extends', name_pattern: 'code/*probe*' });
    assertRgScanned(rgComboPath, 'rg combo code/*probe*');
    assert.match(rgComboPath, /code\/e2e_probe\.gd:\d+:/, rgComboPath);
    assert.doesNotMatch(rgComboPath, /main\.gd/);
    assert.doesNotMatch(rgComboPath, /player\.gd/);
    assert.doesNotMatch(rgComboPath, /other_probe\.gd/);
    assert.doesNotMatch(rgComboPath, /foo_probe_bar/);

    const rgComboWork = await search({ pattern: 'work-probe-marker', name_pattern: 'work/*probe*' });
    assertRgScanned(rgComboWork, 'rg combo work/*probe*');
    assert.match(rgComboWork, /work\/nested\/probe_note\.md/, rgComboWork);
    assert.doesNotMatch(rgComboWork, /decoy_probe/);
    assert.doesNotMatch(rgComboWork, /secret_marker/);
    assert.doesNotMatch(rgComboWork, /foo_probe_bar/);

    const directWork = await privacy.runRgSearch({
      rootDir: workspace,
      query: 'work-probe-marker',
      isRegex: false,
      caseSensitive: false,
      includeExts: [],
      maxResults: 30,
      namePattern: 'work/*probe*',
    });
    assert.equal(directWork.ok, true, directWork.error || 'runRgSearch failed');
    assert.ok(directWork.hits.length > 0, JSON.stringify(directWork));
    assert.ok(
      directWork.hits.some((h) => h.includes('work/nested/probe_note.md')),
      JSON.stringify(directWork.hits)
    );

    const rgContent = await search({ pattern: 'marker' });
    assert.match(rgContent, /engine: ripgrep/, rgContent);
    assert.match(rgContent, /marked\.js/, rgContent);
    assert.doesNotMatch(rgContent, /secret_marker/);
    const rg = { ran: true, disableRg: process.env.CLAUDEBRIDGE_DISABLE_RG };

    console.log(JSON.stringify({
      ok: true,
      scannedMiss: scanned,
      gdScanned,
      rg,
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
