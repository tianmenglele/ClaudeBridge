'use strict';
/**
 * Minimal plugin host contract for ClaudeBridge optional integrations.
 * Zero third-party dependencies.
 */
const path = require('node:path');
const { readJsonSafe, writeJsonAtomic } = require('./utils');

function isPathInside(parentDir, targetPath) {
  const parent = path.resolve(parentDir);
  const target = path.resolve(targetPath);
  const rel = path.relative(parent, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function pluginUnavailablePayload(pluginId, reason, extra = {}) {
  const disabled = reason === 'disabled';
  const loadError = reason === 'load_error';
  return {
    ok: false,
    pluginId: String(pluginId || 'aionui-bridge-plugin'),
    error: disabled
      ? 'aionui_plugin_disabled'
      : (loadError ? 'aionui_plugin_load_error' : 'aionui_plugin_not_installed'),
    message: disabled
      ? 'AionUi 增强插件已停用，请在「模块」页面重新启用。'
      : (loadError
        ? 'AionUi 增强插件加载失败，请在「模块」页面检查或重装。'
        : '尚未安装 AionUi 增强插件，请在「模块」页面一键安装。'),
    installUrl: '/modules#aionui-plugin',
    ...extra,
  };
}

function sendPluginUnavailable(res, sendJson, reason, extra = {}, applyCors = null) {
  if (typeof applyCors === 'function') applyCors();
  const payload = pluginUnavailablePayload(extra.pluginId || 'aionui-bridge-plugin', reason, extra);
  sendJson(res, 503, payload);
}

function clearRequireCacheUnder(rootDir) {
  const target = path.resolve(rootDir);
  const normTarget = process.platform === 'win32' ? target.toLowerCase() : target;
  for (const key of Object.keys(require.cache)) {
    const normKey = process.platform === 'win32' ? path.resolve(key).toLowerCase() : path.resolve(key);
    if (normKey === normTarget || normKey.startsWith(normTarget + path.sep)) {
      delete require.cache[key];
    }
  }
}

module.exports = {
  isPathInside,
  readJsonSafe,
  writeJsonAtomic,
  pluginUnavailablePayload,
  sendPluginUnavailable,
  clearRequireCacheUnder,
};
