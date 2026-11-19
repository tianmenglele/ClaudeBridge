'use strict';
/**
 * TAKT-UI-CC — shared runtime configuration (cross-platform).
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

const TAKT_HOME = path.resolve(process.env.TAKT_HOME || path.join(HOME, '.takt-ai'));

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
  if (process.env.TAKT_MCP_TOKEN) return process.env.TAKT_MCP_TOKEN;
  const file = path.join(TAKT_HOME, 'mcp-token');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(TAKT_HOME, { recursive: true });
  try {
    fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  } catch {
    fs.writeFileSync(file, token + '\n');
  }
  return token;
}

/**
 * MCP Bearer auth is ON by default (security floor).
 * Set TAKT_REQUIRE_MCP_TOKEN=0|false|off to opt out (not recommended).
 */
function requireMcpToken() {
  const v = String(process.env.TAKT_REQUIRE_MCP_TOKEN || '').trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return true;
}

function defaultPrimaryNode() {
  return {
    id: process.env.TAKT_PRIMARY_NODE_ID || 'node-1',
    name: 'Linux 节点 1',
    badge: 'LX-1',
    sshHost: '',
    remoteWorkDir: '/root/work',
    localWorkDir: path.join(TAKT_HOME, 'work'),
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
  getMcpToken,
  requireMcpToken,
  defaultPrimaryNode,
  unixPathEnvPrefix,
  MCP_HOST: process.env.TAKT_MCP_HOST || '127.0.0.1',
  TAKT_HOME,
  REPO_ROOT: __dirname,

  PORT: Number(process.env.TAKT_PORT || process.env.PORT || 3080),
  MCP_PORT: Number(process.env.TAKT_MCP_PORT || process.env.MAC_MCP_PORT || 18765),
  EDA_PORT: Number(process.env.TAKT_EDA_PORT || 49620),

  NODES_FILE: path.join(TAKT_HOME, 'nodes.json'),
  SESSION_TITLES_FILE: path.join(TAKT_HOME, 'session-titles.json'),
  DB_FILE: path.join(TAKT_HOME, 'takt-workbench.sqlite'),
  LOG_DIR: path.join(TAKT_HOME, 'logs'),
  RUN_DIR: path.join(TAKT_HOME, 'run'),
  DEFAULT_WORK_DIR: path.join(TAKT_HOME, 'work'),
  CLAUDE_CHATS_DIR: process.env.TAKT_CLAUDE_CHATS_DIR || path.join(TAKT_HOME, 'claude-chats'),
  WIZARD_DIR: path.join(TAKT_HOME, 'wizard'),
  WIZARD_KNOWN_HOSTS: path.join(TAKT_HOME, 'wizard', 'known_hosts'),
  UPSTREAM_DIR: path.join(TAKT_HOME, 'upstream'),

  SSH_SOCKET_DIR: path.join(HOME, '.ssh', 'sockets'),

  WORKSPACE_LINK_DIR: process.env.TAKT_WORKSPACE_LINK_DIR || '',

  PRIMARY_NODE_ID: process.env.TAKT_PRIMARY_NODE_ID || 'node-1',

  syncthingConfigCandidates,
  findSyncthingConfig() {
    if (process.env.TAKT_SYNCTHING_CONFIG) return process.env.TAKT_SYNCTHING_CONFIG;
    return syncthingConfigCandidates().find((p) => fs.existsSync(p)) || syncthingConfigCandidates()[0];
  },
  SYNCTHING_URL: process.env.TAKT_SYNCTHING_URL || 'http://127.0.0.1:8384',

  EASYEDA_BRIDGE_SCRIPT: process.env.TAKT_EASYEDA_BRIDGE || '',
  IDF_EXPORT_SH: process.env.TAKT_IDF_EXPORT || path.join(HOME, 'esp/esp-idf/export.sh'),
  ESP_PYTHON_ENV: process.env.TAKT_ESP_PYTHON_ENV || path.join(HOME, '.espressif/python_env/idf5.1_py3.9_env'),

  MCP_SERVER_ENTRY: path.join(__dirname, 'mcp-server', 'server.js'),
};