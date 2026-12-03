'use strict';
/**
 * Isolated local smoke: empty nodes, custom TAKT_HOME, ephemeral ports.
 * Does NOT call provision / real SSH / original start.ps1 against user ~/.takt-ai.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

function waitPort(port, ms = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect({ host: '127.0.0.1', port }, () => { s.end(); resolve(); });
      s.on('error', () => {
        if (Date.now() - start > ms) reject(new Error('timeout waiting port ' + port));
        else setTimeout(tryOnce, 200);
      });
    };
    tryOnce();
  });
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, headers }, (res) => {
      let b = '';
      res.on('data', (d) => b += d);
      res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function post(url, obj, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = Buffer.from(JSON.stringify(obj));
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers },
    }, (res) => {
      let b = '';
      res.on('data', (d) => b += d);
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-smoke-'));
  const uiPort = 13080 + Math.floor(Math.random() * 200);
  const mcpPort = 18700 + Math.floor(Math.random() * 200);
  const env = {
    ...process.env,
    CLAUDEBRIDGE_HOME: tmp, TAKT_HOME: tmp,
    TAKT_PORT: String(uiPort),
    PORT: String(uiPort),
    CLAUDEBRIDGE_PORT: String(uiPort),
    TAKT_MCP_PORT: String(mcpPort),
    CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
    TAKT_REQUIRE_MCP_TOKEN: '1',
    TAKT_MCP_HOST: '127.0.0.1',
  };
  // empty nodes file — disabled
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'nodes.json'), JSON.stringify({
    nodes: [{
      id: 'node-1', name: 'Linux 1', badge: 'LX-1', sshHost: '', remoteWorkDir: '/root/work',
      localWorkDir: path.join(tmp, 'work'), localWorkAlias: 'work', syncthingFolderId: 'takt-work',
      syncthingDeviceId: '', enabled: false,
    }],
  }, null, 2));

  const kids = [];
  const start = (script, args = []) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: path.join(__dirname, '..'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    kids.push(child);
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    return child;
  };

  const mcp = start(path.join('mcp-server', 'server.js'), ['--http']);
  await waitPort(mcpPort);
  const wb = start(path.join('server', 'server.js'));
  await waitPort(uiPort);

  const health = await get(`http://127.0.0.1:${mcpPort}/health`);
  assert.equal(health.status, 200);

  const unauth = await post(`http://127.0.0.1:${mcpPort}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(unauth.status, 401, 'MCP must require token by default');

  const token = fs.readFileSync(path.join(tmp, 'mcp-token'), 'utf8').trim();
  const auth = await post(`http://127.0.0.1:${mcpPort}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
    Authorization: 'Bearer ' + token,
  });
  assert.equal(auth.status, 200);

  const plat = await get(`http://127.0.0.1:${uiPort}/api/platform`);
  assert.equal(plat.status, 200);
  const pj = JSON.parse(plat.body);
  assert.equal(pj.platform, 'win32');
  assert.equal(pj.mcpTokenRequired, true);

  const tree = await get(`http://127.0.0.1:${uiPort}/api/tree`);
  assert.equal(tree.status, 200);

  const foreign = await get(`http://127.0.0.1:${uiPort}/api/tree`, { Host: 'evil.example.com' });
  assert.equal(foreign.status, 403);

  // WebSocket PTY without SSH host should still upgrade and show bind message (local)
  await new Promise((resolve, reject) => {
    const WebSocket = require('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${uiPort}/ws/term?tabId=smoke1&cwd=/root/work&nodeId=node-1&mode=shell`);
    let got = '';
    const timer = setTimeout(() => { ws.close(); reject(new Error('ws timeout')); }, 8000);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'output') got += msg.data;
        if (got.includes('SSH Host') || got.includes('节点') || got.length > 10) {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      } catch {}
    });
    ws.on('error', reject);
  });

  // project detect on this repo dir
  const det = await post(`http://127.0.0.1:${uiPort}/api/project/detect`, { dir: path.join(__dirname, '..') }, {
    Origin: `http://127.0.0.1:${uiPort}`,
  });
  assert.equal(det.status, 200);
  const dj = JSON.parse(det.body);
  assert.ok(dj.kinds.includes('node'));

  // kill only our children
  for (const c of kids) {
    try { process.kill(c.pid); } catch {}
  }
  await new Promise((r) => setTimeout(r, 500));

  console.log(JSON.stringify({
    ok: true,
    uiPort, mcpPort, tmp,
    platform: pj.platform,
    mcpUnauthorized: unauth.status,
    mcpAuthorized: auth.status,
    treeOk: tree.status,
    foreignHost: foreign.status,
    projectKinds: dj.kinds,
    realVpsSshE2E: false,
    note: 'PTY path exercised without remote SSH host; VPS tunnel not tested',
  }, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});