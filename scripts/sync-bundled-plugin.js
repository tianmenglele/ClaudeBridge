#!/usr/bin/env node
'use strict';
/**
 * Sync the clean runtime files of `aionui-bridge-plugin` into
 * `plugins/aionui-bridge-plugin/` inside ClaudeBridge so the repository,
 * Download ZIP, and GitHub Release portable ZIPs bundle all AionUi patches out of the box.
 */
const fs = require('node:fs');
const path = require('node:path');

const HOST_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SRC = path.resolve(HOST_ROOT, '..', 'aionui-bridge-plugin');
const DEST_DIR = path.join(HOST_ROOT, 'plugins', 'aionui-bridge-plugin');

const SKIP_DIRS = new Set([
  '.git',
  '.github',
  'docs',
  'node_modules',
  'tests',
  'work',
  'dist',
  'releases',
  '.cursor',
  '.agents',
  'coverage',
]);

function shouldSkipFile(name) {
  return name === '.gitignore'
    || name === '.DS_Store'
    || name === 'Thumbs.db'
    || name === '.env'
    || name.startsWith('.env.')
    || name.endsWith('.log')
    || name.endsWith('.tmp')
    || name.endsWith('.tgz')
    || name.endsWith('.sqlite')
    || /\.sqlite-/.test(name)
    || /\.bak(\.|$|-)/.test(name);
}

function parseSrcArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--src' && argv[i + 1]) return path.resolve(argv[i + 1]);
    if (argv[i].startsWith('--src=')) return path.resolve(argv[i].slice('--src='.length));
  }
  if (process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_DIR) {
    return path.resolve(process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_DIR);
  }
  return DEFAULT_SRC;
}

function copyTree(src, dst) {
  let count = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const name = entry.name;
    const from = path.join(src, name);
    const to = path.join(dst, name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      count += copyTree(from, to);
    } else if (entry.isFile()) {
      if (shouldSkipFile(name)) continue;
      fs.copyFileSync(from, to);
      count += 1;
    }
  }
  return count;
}

function main() {
  const srcDir = parseSrcArg(process.argv.slice(2));
  const manifestPath = path.join(srcDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    console.error(`ERROR: manifest.json not found at ${srcDir}`);
    process.exit(1);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || manifest.id !== 'aionui-bridge-plugin') {
    console.error(`ERROR: unexpected plugin id in ${manifestPath}: ${manifest && manifest.id}`);
    process.exit(1);
  }
  fs.rmSync(DEST_DIR, { recursive: true, force: true });
  const filesCopied = copyTree(srcDir, DEST_DIR);
  console.log(`SYNC_BUNDLED_PLUGIN_OK version=${manifest.version} files=${filesCopied} dest=${path.relative(HOST_ROOT, DEST_DIR).replace(/\\/g, '/')}`);
}

main();
