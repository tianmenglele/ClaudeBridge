#!/usr/bin/env node
'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const files = [];
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'vendor' || ent.name === 'public') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (ent.name.endsWith('.js')) files.push(p);
  }
}
walk(path.join(root, 'server'));
walk(path.join(root, 'mcp-server'));

const hits = [];
for (const file of files) {
  const src = fs.readFileSync(file, 'utf8');
  const re = /\bspawn(?:Sync)?\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    const before = src.slice(Math.max(0, m.index - 24), m.index);
    if (before.endsWith('pty.') || /\bpty\.$/.test(before.trimEnd())) continue;
    const window = src.slice(m.index, m.index + 320);
    if (/windowsHide\s*:\s*true/.test(window)) continue;
    // Visible desktop GUI launches must opt in with both windowsHide:false and this marker.
    if (/\/\*\s*intentional-gui\s*\*\//.test(window) && /windowsHide\s*:\s*false/.test(window)) continue;
    const line = src.slice(0, m.index).split(/\n/).length;
    hits.push(`${path.relative(root, file)}:${line}`);
  }
}

assert.deepEqual(hits, [], `spawn without windowsHide:\n${hits.join('\n')}`);

const mcp = fs.readFileSync(path.join(root, 'mcp-server', 'server.js'), 'utf8');
assert.doesNotMatch(mcp, /runCommand\(\s*'curl'/);
assert.match(mcp, /case 'mac_browser_fetch':[\s\S]*?fetch\(/);

const wb = fs.readFileSync(path.join(root, 'server', 'server.js'), 'utf8');
assert.match(wb, /recordMcpPid/);
assert.match(wb, /mcpHttpUrl\('\/health'\)/);
assert.match(wb, /windowsHide:\s*true/);
assert.doesNotMatch(wb, /['"]\/c['"],\s*['"]start['"],\s*['"]"/);
assert.match(wb, /'\/c',\s*'start',\s*'',\s*'cmd\.exe',\s*'\/k',\s*'ssh'/);

console.log(JSON.stringify({ ok: true, scanned: files.length }));
