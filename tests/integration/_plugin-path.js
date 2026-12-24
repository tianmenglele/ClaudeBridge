'use strict';
const fs = require('node:fs');
const path = require('node:path');

const HOST_ROOT = path.resolve(__dirname, '..', '..');

function resolvePluginRoot() {
  const candidates = [];
  if (process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_DIR) {
    candidates.push(path.resolve(process.env.CLAUDEBRIDGE_AIONUI_PLUGIN_DIR));
  }
  candidates.push(
    path.resolve(HOST_ROOT, '..', 'aionui-bridge-plugin'),
    path.join(HOST_ROOT, 'plugins', 'aionui-bridge-plugin'),
  );
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  }
  return candidates[0];
}

const PLUGIN_ROOT = resolvePluginRoot();
const hasPluginRepo = fs.existsSync(path.join(PLUGIN_ROOT, 'manifest.json'));

function requirePlugin(relPath) {
  return require(path.join(PLUGIN_ROOT, relPath));
}

function pluginPublic(fileName) {
  return path.join(PLUGIN_ROOT, 'public', fileName);
}

module.exports = {
  HOST_ROOT,
  PLUGIN_ROOT,
  hasPluginRepo,
  requirePlugin,
  pluginPublic,
};
