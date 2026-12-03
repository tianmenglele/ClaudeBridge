#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const file = path.join(__dirname, '..', 'server', 'public', 'claudebridge-open-workbench.js');
const src = fs.readFileSync(file, 'utf8');
const sandbox = {
  URL,
  console,
  document: {
    documentElement: { classList: { add() {} } },
    body: null,
    addEventListener() {},
    getElementById() { return null; },
  },
};
sandbox.global = sandbox;
vm.runInNewContext(src, sandbox);
assert.equal(sandbox.isExternalCloudCliUrl('http://127.0.0.1:3001/'), true);
assert.equal(sandbox.isExternalCloudCliUrl('http://127.0.0.1:3001/index.html'), true);
assert.equal(sandbox.isExternalCloudCliUrl('http://localhost:3001/'), true);
assert.equal(sandbox.isExternalCloudCliUrl('http://127.0.0.1:3080/'), false);
assert.equal(sandbox.isExternalCloudCliUrl('http://127.0.0.1:3080/home.html'), false);
assert.equal(sandbox.isExternalCloudCliUrl('http://example.com:3001/'), false);
assert.match(src, /已拒绝打开非工作台地址/);
assert.match(src, /http:\/\/127\.0\.0\.1:3001\//);
const main = fs.readFileSync(path.join(__dirname, '..', 'winapp', 'ClaudeBridge', 'MainForm.cs'), 'utf8');
assert.match(main, /FindFallbackBrowserExe\(new\[\] \{ "chrome" \}\)/);
assert.match(main, /已拒绝其他地址/);
assert.match(main, /return u\.Port == 3001;/);
const stop = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'stop.ps1'), 'utf8');
const restart = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'restart.ps1'), 'utf8');
assert.match(stop, /\[switch\]\$IncludeShell/);
assert.match(stop, /ClaudeBridge\.exe/);
assert.doesNotMatch(restart, /&&/);
assert.match(restart, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
assert.match(restart, /stop\.ps1'\) -IncludeShell/);
assert.match(restart, /18765\/health/);
assert.match(restart, /\/api\/collab\/status/);
assert.match(restart, /__takt\/claude-usage/);
console.log('open-workbench-url: ok');
