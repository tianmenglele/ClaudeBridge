#!/usr/bin/env node
/**
 * Guard: MCP watchdog / Syncthing / EasyEDA probes must not spawn curl
 * (Windows Terminal flash). Also smoke in-process httpRequest via a temp server.
 */
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const os = require('node:os');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'mcp-server', 'server.js'), 'utf8');

assert.match(src, /function httpRequest\(/);
assert.match(src, /windowsHide:\s*true/);
assert.doesNotMatch(
  src.slice(src.indexOf('async function syncthingGet'), src.indexOf('async function checkSyncthingStatus')),
  /runCommand\(\s*'curl'/
);
assert.doesNotMatch(
  src.slice(src.indexOf('async function ensureEasyEdaBridgeDetailed'), src.indexOf('async function ensureEasyEdaBridge')),
  /runCommand\(\s*'curl'/
);
assert.match(src, /if\s*\(\s*!cfg\.IS_DARWIN\s*\)/);

function httpRequest(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 2000);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => { if (!settled) { settled = true; resolve(r); } };
    const u = new URL(url);
    const req = http.request(
      { hostname: u.hostname, port: u.port || 80, path: `${u.pathname}${u.search}`, method: 'GET', timeout: timeoutMs },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => finish({ exitCode: 0, stdout: data, statusCode: res.statusCode }));
      }
    );
    req.on('timeout', () => { try { req.destroy(); } catch {} finish({ exitCode: -1, stdout: '', timedOut: true }); });
    req.on('error', (err) => finish({ exitCode: -1, stdout: '', stderr: err.message }));
    req.end();
  });
}

async function main() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const hit = await httpRequest(`http://127.0.0.1:${port}/health`);
  assert.equal(hit.exitCode, 0);
  assert.match(hit.stdout, /"ok":true/);
  const miss = await httpRequest(`http://127.0.0.1:${port + 91}/missing`, { timeoutMs: 400 });
  assert.notEqual(miss.exitCode, 0);
  server.close();

  // Live: MCP cycle on Windows must not leave curl children of the MCP process.
  if (process.platform === 'win32') {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-mcp-nocurl-'));
    const uiPort = 14000 + Math.floor(Math.random() * 1000);
    const mcpPort = uiPort + 1;
    const env = {
      ...process.env,
      CLAUDEBRIDGE_HOME: home, TAKT_HOME: home,
      TAKT_PORT: String(uiPort),
      PORT: String(uiPort),
      CLAUDEBRIDGE_PORT: String(uiPort),
      TAKT_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
      TAKT_MCP_HOST: '127.0.0.1',
      TAKT_REQUIRE_MCP_TOKEN: '0',
    };
    const child = spawn(process.execPath, ['mcp-server/server.js', '--http'], {
      cwd: root,
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((r) => setTimeout(r, 6500));
    let curlKids = 0;
    try {
      const { execSync } = require('node:child_process');
      const out = execSync(
        `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${child.pid} -and $_.Name -match 'curl' } | Measure-Object | Select-Object -ExpandProperty Count"`,
        { encoding: 'utf8', windowsHide: true, timeout: 8000 }
      );
      curlKids = Number(String(out).trim() || '0');
    } catch {
      curlKids = -1;
    }
    try { child.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
    assert.equal(curlKids, 0, `MCP child curl count should be 0, got ${curlKids}`);
  }

  console.log(JSON.stringify({ ok: true, platform: process.platform }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
