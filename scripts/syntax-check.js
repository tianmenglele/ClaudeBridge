#!/usr/bin/env node
'use strict';
/**
 * Cross-platform recursive syntax check (replaces inline bash -n in npm run check on Windows).
 * Scans all JS files in-process via vm.Script (with ESM fallback to node --check) and checks .sh files via bash -n.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'releases',
  'winapp',
  'vendor',
  'work',
  'coverage',
  '.cursor',
  '.agents',
]);

function walkJsFiles(dir, root) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(full, root));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

function checkJsFile(full) {
  const raw = fs.readFileSync(full, 'utf8');
  const code = raw.startsWith('#!') ? raw.replace(/^#![^\r\n]*/, '') : raw;
  try {
    new vm.Script(code, { filename: full });
    return { ok: true };
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err);
    if (/Illegal return statement|Cannot use import statement|Unexpected token 'export'|await is only valid in async functions/i.test(msg)) {
      const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8', windowsHide: true });
      if (r.status === 0) return { ok: true };
      return { ok: false, error: (r.stderr || r.stdout || msg).trim() };
    }
    return { ok: false, error: (err && err.stack ? String(err.stack).split('\n').slice(0, 5).join('\n') : msg) };
  }
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const root = path.join(__dirname, '..');
const jsFiles = walkJsFiles(root, root).sort();
let jsFailed = 0;

for (const rel of jsFiles) {
  const res = checkJsFile(path.join(root, rel));
  if (!res.ok) {
    jsFailed += 1;
    console.error(`FAIL syntax-check ${rel}\n${res.error}`);
  }
}
if (jsFailed) {
  process.exit(1);
}
console.log(`ok syntax-check (${jsFiles.length} js files)`);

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
