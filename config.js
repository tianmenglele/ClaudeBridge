'use strict';
/**
 * ClaudeBridge (云桥台) — shared runtime configuration (cross-platform).
 * Every path / port is derived here. Override with env vars (docs/CONFIGURATION.md).
 */
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const HOME = os.homedir();
const PLATFORM = process.platform; // win32 | darwin | linux
const IS_WIN = PLATFORM === 'win32';
const IS_DARWIN = PLATFORM === 'darwin';
const IS_LINUX = PLATFORM === 'linux';

function envFirst(...names) {
  for (const k of names) {
    const v = process.env[k];
    if (v !== undefined && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

function envDefined(...names) {
  for (const k of names) {
    if (process.env[k] !== undefined && String(process.env[k]).trim() !== '') return process.env[k];
  }
  return undefined;
}

function resolveDataHome() {
  const explicit = envFirst('CLAUDEBRIDGE_HOME', 'TAKT_HOME');
  if (explicit) return path.resolve(explicit);
  const nextDir = path.join(HOME, '.claudebridge');
  if (fs.existsSync(nextDir)) return path.resolve(nextDir);
  const legacyDir = path.join(HOME, '.takt-ai');
  if (fs.existsSync(legacyDir)) return path.resolve(legacyDir);
  return path.resolve(nextDir);
}

function resolveDbFile(dataHome) {
  const nextDb = path.join(dataHome, 'claudebridge.sqlite');
  if (fs.existsSync(nextDb)) return nextDb;
  const legacyDb = path.join(dataHome, 'takt-workbench.sqlite');
  if (fs.existsSync(legacyDb)) return legacyDb;
  return nextDb;
}

const CLAUDEBRIDGE_HOME = resolveDataHome();
const TAKT_HOME = CLAUDEBRIDGE_HOME;

function syncthingConfigCandidates() {
  const list = [];
  if (IS_WIN) {
    list.push(path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Syncthing', 'config.xml'));
  }
  list.push(
    path.join(HOME, 'Library/Application Support/Syncthing/config.xml'), // macOS
    path.join(HOME, '.local/state/syncthing/config.xml'), // Linux (new)
    path.join(HOME, '.config/syncthing/config.xml') // Linux (old)
  );
  return list;
}

/**
 * Shared secret protecting the MCP endpoint.
 * Generated once, stored with mode 0600 where the OS supports it.
 */
function getMcpToken() {
  const envTok = envFirst('CLAUDEBRIDGE_MCP_TOKEN', 'TAKT_MCP_TOKEN');
  if (envTok) return envTok;
  const file = path.join(CLAUDEBRIDGE_HOME, 'mcp-token');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(CLAUDEBRIDGE_HOME, { recursive: true });
  try {
    fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  } catch {
    fs.writeFileSync(file, token + '\n');
  }
  return token;
}

/**
 * MCP Bearer auth is ON by default (security floor).
 * Set CLAUDEBRIDGE_REQUIRE_MCP_TOKEN=0|false|off (or legacy TAKT_REQUIRE_MCP_TOKEN=0) to opt out (not recommended).
 */
function requireMcpToken() {
  const raw = envDefined('CLAUDEBRIDGE_REQUIRE_MCP_TOKEN', 'TAKT_REQUIRE_MCP_TOKEN');
  const v = String(raw || '').trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return true;
}

function defaultPrimaryNode() {
  return {
    id: envFirst('CLAUDEBRIDGE_PRIMARY_NODE_ID', 'TAKT_PRIMARY_NODE_ID') || 'node-1',
    name: 'Linux 节点 1',
    badge: 'LX-1',
    sshHost: '',
    remoteWorkDir: '/root/work',
    localWorkDir: path.join(CLAUDEBRIDGE_HOME, 'work'),
    localWorkAlias: 'work',
    syncthingFolderId: 'takt-work',
    syncthingDeviceId: '',
    enabled: false,
  };
}

function unixPathEnvPrefix() {
  if (IS_WIN) return process.env.PATH || '';
  return `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`;
}

module.exports = {
  HOME,
  PLATFORM,
  IS_WIN,
  IS_DARWIN,
  IS_LINUX,
  resolveDataHome,
  getMcpToken,
  requireMcpToken,
  defaultPrimaryNode,
  unixPathEnvPrefix,
  MCP_HOST: envFirst('CLAUDEBRIDGE_MCP_HOST', 'TAKT_MCP_HOST') || '127.0.0.1',
  CLAUDEBRIDGE_HOME,
  TAKT_HOME,
  REPO_ROOT: __dirname,
  INSTALL_ROOT: envFirst('CLAUDEBRIDGE_INSTALL_ROOT') ? path.resolve(envFirst('CLAUDEBRIDGE_INSTALL_ROOT')) : __dirname,

  PORT: Number(envFirst('CLAUDEBRIDGE_PORT', 'TAKT_PORT', 'PORT') || 3080),
  MCP_PORT: Number(envFirst('CLAUDEBRIDGE_MCP_PORT', 'TAKT_MCP_PORT', 'MAC_MCP_PORT') || 18765),
  EDA_PORT: Number(envFirst('CLAUDEBRIDGE_EDA_PORT', 'TAKT_EDA_PORT') || 49620),

  NODES_FILE: path.join(CLAUDEBRIDGE_HOME, 'nodes.json'),
  SESSION_TITLES_FILE: path.join(CLAUDEBRIDGE_HOME, 'session-titles.json'),
  DB_FILE: resolveDbFile(CLAUDEBRIDGE_HOME),
  LOG_DIR: path.join(CLAUDEBRIDGE_HOME, 'logs'),
  RUN_DIR: path.join(CLAUDEBRIDGE_HOME, 'run'),
  DEFAULT_WORK_DIR: path.join(CLAUDEBRIDGE_HOME, 'work'),
  CLAUDE_CHATS_DIR: envFirst('CLAUDEBRIDGE_CLAUDE_CHATS_DIR', 'TAKT_CLAUDE_CHATS_DIR') || path.join(CLAUDEBRIDGE_HOME, 'claude-chats'),
  WIZARD_DIR: path.join(CLAUDEBRIDGE_HOME, 'wizard'),
  WIZARD_KNOWN_HOSTS: path.join(CLAUDEBRIDGE_HOME, 'wizard', 'known_hosts'),
  UPSTREAM_DIR: path.join(CLAUDEBRIDGE_HOME, 'upstream'),

  SSH_SOCKET_DIR: path.join(HOME, '.ssh', 'sockets'),

  WORKSPACE_LINK_DIR: envFirst('CLAUDEBRIDGE_WORKSPACE_LINK_DIR', 'TAKT_WORKSPACE_LINK_DIR') || '',

  PRIMARY_NODE_ID: envFirst('CLAUDEBRIDGE_PRIMARY_NODE_ID', 'TAKT_PRIMARY_NODE_ID') || 'node-1',

  syncthingConfigCandidates,
  findSyncthingConfig() {
    const envCfg = envFirst('CLAUDEBRIDGE_SYNCTHING_CONFIG', 'TAKT_SYNCTHING_CONFIG');
    if (envCfg) return envCfg;
    return syncthingConfigCandidates().find((p) => fs.existsSync(p)) || syncthingConfigCandidates()[0];
  },
  SYNCTHING_URL: envFirst('CLAUDEBRIDGE_SYNCTHING_URL', 'TAKT_SYNCTHING_URL') || 'http://127.0.0.1:8384',

  EASYEDA_BRIDGE_SCRIPT: envFirst('CLAUDEBRIDGE_EASYEDA_BRIDGE', 'TAKT_EASYEDA_BRIDGE') || '',
  IDF_EXPORT_SH: envFirst('CLAUDEBRIDGE_IDF_EXPORT', 'TAKT_IDF_EXPORT') || path.join(HOME, 'esp/esp-idf/export.sh'),
  ESP_PYTHON_ENV: envFirst('CLAUDEBRIDGE_ESP_PYTHON_ENV', 'TAKT_ESP_PYTHON_ENV') || path.join(HOME, '.espressif/python_env/idf5.1_py3.9_env'),

  MCP_SERVER_ENTRY: path.join(__dirname, 'mcp-server', 'server.js'),
};