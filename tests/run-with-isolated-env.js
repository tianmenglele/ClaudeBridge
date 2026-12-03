#!/usr/bin/env node
'use strict';
/**
 * Run test files with inherited runtime ports/homes removed.
 * Each test then sets its own temp home and ephemeral ports.
 */
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const STRIP = [
  'CLAUDEBRIDGE_PORT',
  'CLAUDEBRIDGE_MCP_PORT',
  'CLAUDEBRIDGE_HOME',
  'CLAUDEBRIDGE_USAGE_LAST_GOOD_FILE',
  'TAKT_HOME',
  'TAKT_PORT',
  'TAKT_MCP_PORT',
  'MAC_MCP_PORT',
  'PORT',
];

const env = { ...process.env };
for (const key of STRIP) delete env[key];

const files = process.argv.slice(2);
if (!files.length) {
  console.error('usage: node tests/run-with-isolated-env.js <test.js> ...');
  process.exit(2);
}

const root = path.join(__dirname, '..');
for (const file of files) {
  const r = spawnSync(process.execPath, [file], {
    cwd: root,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (r.status !== 0) process.exit(r.status == null ? 1 : r.status);
}
