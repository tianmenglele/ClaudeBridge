#!/usr/bin/env node
'use strict';
/**
 * Cross-platform syntax check (replaces inline bash -n in npm run check on Windows).
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const jsFiles = [
  'config.js',
  'server/server.js',
  'server/claude-usage.js',
  'server/ai-tool-limits.js',
  'server/aionui-media-patch.js',
  'server/aionui-remote-access.js',
  'server/friday-bridge.js',
  'server/collab-claude-bridge.js',
  'server/acp-bridge.js',
  'server/module-registry.js',
  'server/ui-prefs.js',
  'mcp-server/server.js',
];

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

for (const rel of jsFiles) {
  const r = spawnSync(process.execPath, ['--check', path.join(root, rel)], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (r.status !== 0) {
    fail((r.stderr || r.stdout || `node --check ${rel} failed`).trim());
  }
  console.log(`ok node --check ${rel}`);
}

function findBash() {
  if (process.env.BASH_PATH && fs.existsSync(process.env.BASH_PATH)) return process.env.BASH_PATH;
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['bash'], {
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  if (which.status === 0) {
    const line = String(which.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (line && fs.existsSync(line)) return line;
  }
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

const shFiles = [];
const native = path.join(root, 'server', 'native-ssh-session.sh');
if (fs.existsSync(native)) shFiles.push(native);
const scriptsDir = path.join(root, 'scripts');
for (const name of fs.readdirSync(scriptsDir)) {
  if (name.endsWith('.sh')) shFiles.push(path.join(scriptsDir, name));
}

const bash = findBash();
if (!bash) {
  if (process.platform === 'win32') {
    console.log('skip bash -n (bash not found on PATH / Git for Windows); JS checks passed');
    process.exit(0);
  }
  fail('bash not found; cannot run bash -n on shell scripts');
}

for (const file of shFiles) {
  const r = spawnSync(bash, ['-n', file], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    fail((r.stderr || r.stdout || `bash -n ${file} failed`).trim());
  }
  console.log(`ok bash -n ${path.relative(root, file)}`);
}

console.log('syntax-check: all ok');
