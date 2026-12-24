#!/usr/bin/env node
'use strict';
/**
 * Isolated unit & route tests for aionui-remote-access.js + modular patch features endpoints.
 * Zero real SSH / network traffic.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { HOST_ROOT, PLUGIN_ROOT, requirePlugin, pluginPublic } = require('./_plugin-path');
const root = HOST_ROOT;
const remote = requirePlugin('server/aionui-remote-access');
const patch = requirePlugin('server/aionui-media-patch');

function waitPort(port, ms = 20000) {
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

function request(port, { method = 'GET', reqPath = '/', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text || '{}'); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, buf, body: text, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function testGeneratorsAndPrivacy() {
  const norm = remote.normalizeAionUiRemoteAccess({
    enabled: true,
    port: 22, // reserved -> fallback 24443
    localPort: 25808,
    domain: 'HTTPS://TestSub.203-0-113-42.sslip.io:24443/',
    tunnelUser: 'aiontunnel',
  });
  assert.equal(norm.enabled, true);
  assert.equal(norm.port, 24443);
  assert.equal(norm.domain, 'testsub.203-0-113-42.sslip.io');

  assert.equal(remote.ipv4ToUint32Hex('203.0.113.42'), '0xCB00712A');
  assert.equal(remote.generateSslipDomain('203.0.113.42', 'demo1234abcd'), 'demo1234abcd.203-0-113-42.sslip.io');

  const py = remote.buildTunBridgeScript({ wanIf: 'ens3', wanIp: '203.0.113.42', port: 25443 });
  assert.ok(py.includes('WAN_IF = "ens3"'));
  assert.ok(py.includes('WAN_IP = "203.0.113.42"'));
  assert.ok(py.includes('0xCB00712A'));
  assert.ok(py.includes('25443'));

  const fw = remote.buildFirewallGuardScript({ wanIf: 'ens3', port: 25443 });
  assert.ok(fw.includes('WAN_IF="ens3"'));
  assert.ok(fw.includes('ensure_top_drop 25443'));

  const caddy = remote.buildCaddyfile({ domain: 'demo1234abcd.203-0-113-42.sslip.io', port: 25443, localPort: 25808 });
  assert.ok(caddy.includes('protocols h1 h2'));
  assert.ok(caddy.includes('Alt-Svc "clear"'));
  assert.ok(caddy.includes('reverse_proxy unix//run/aion-tunnel/aionui.sock'));
  assert.ok(caddy.includes('header_up -X-Forwarded-For'));

  const deploySh = remote.buildVpsDeployScript({
    domain: 'demo1234abcd.203-0-113-42.sslip.io',
    port: 25443,
    tunnelPubKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey claudebridge-test',
  });
  assert.ok(deploySh.includes('aion-netns.service'));
  assert.ok(deploySh.includes('zz-99-aion-tunnel.conf'));

  // Zero hardcoded personal IPs / keys / paths in distributable files
  for (const [base, rel] of [
    [PLUGIN_ROOT, 'server/aionui-remote-access.js'],
    [PLUGIN_ROOT, 'scripts/ensure-aionui-patch.ps1'],
    [root, 'scripts/ensure-aionui-patch.ps1'],
  ]) {
    const content = fs.readFileSync(path.join(base, rel), 'utf8');
    assert.equal(/[a-z0-9-]+\.\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}\.sslip\.io/i.test(content), false, `hardcoded sslip.io domain in ${rel}`);
    assert.equal(new RegExp('[A-Z]:\\\\(?:Project\\\\|Users\\\\Admin' + 'istrator)', 'i').test(content), false, `hardcoded local path in ${rel}`);
    const ipv4s = content.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) || [];
    for (const ip of ipv4s) {
      const allowed = ip === '0.0.0.0' || ip === '127.0.0.1' || ip === '1.1.1.1' || ip === '8.8.8.8' || ip.startsWith('10.200.250.');
      assert.equal(allowed, true, `unexpected IPv4 literal ${ip} in ${rel}`);
    }
  }
  console.log('aionui-remote-access generators & privacy: ok');
}

async function testIsolatedServerEndpoints() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-aion-rem-'));
  const prevTaktHome = process.env.TAKT_HOME;
  const prevCbHome = process.env.CLAUDEBRIDGE_HOME;
  process.env.TAKT_HOME = tmp;
  process.env.CLAUDEBRIDGE_HOME = tmp;

  // Test isolated ui-prefs roundtrip in child process
  const uiPort = 13600 + Math.floor(Math.random() * 400);
  const mcpPort = 19200 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      TAKT_HOME: tmp,
      CLAUDEBRIDGE_HOME: tmp,
      TAKT_PORT: String(uiPort),
      PORT: String(uiPort),
      CLAUDEBRIDGE_PORT: String(uiPort),
      TAKT_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_SKIP_BOOT_TUNNELS: '1',
      CLAUDEBRIDGE_AIONUI_PLUGIN_DIR: PLUGIN_ROOT,
    },
    windowsHide: true,
    stdio: 'pipe',
  });

  try {
    await waitPort(uiPort, 20000);

    const mods = await request(uiPort, { reqPath: '/api/modules' });
    assert.equal(mods.status, 200);
    assert.ok(mods.json && mods.json.acp);
    assert.ok(Array.isArray(mods.json.acp.aionuiPatch.featureCatalog));
    assert.equal(mods.json.acp.aionuiPatch.featureCatalog.length, patch.PATCH_FEATURE_CATALOG.length);
    assert.equal(mods.json.acp.aionuiRemote.defaultPort, 24443);

    const featRes = await request(uiPort, {
      method: 'POST',
      reqPath: '/api/acp/aionui-media-patch/features',
      body: { features: { quotaWidget: false, contextMenu: false } },
    });
    assert.equal(featRes.status, 200);
    assert.equal(featRes.json.features.quotaWidget, false);
    assert.equal(featRes.json.features.contextMenu, false);
    assert.equal(featRes.json.features.mediaInlinePlayer, true);

    const stRes = await request(uiPort, { reqPath: '/api/acp/aionui-media-patch/status' });
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.features.quotaWidget, false);

    const remStatus = await request(uiPort, { reqPath: '/api/acp/aionui-remote/status' });
    assert.equal(remStatus.status, 200);
    assert.equal(remStatus.json.ok, true);
    assert.equal(remStatus.json.defaultPort, 24443);

    const dlMiss = await request(uiPort, { reqPath: '/api/acp/aionui-remote/download?variant=modern' });
    assert.equal(dlMiss.status, 404);

    const remDir = path.join(tmp, 'aionui-remote');
    fs.mkdirSync(remDir, { recursive: true });
    const fakeP12 = Buffer.from([0x30, 0x82, 0x01, 0x02, 0xde, 0xad, 0xbe, 0xef]);
    fs.writeFileSync(path.join(remDir, 'aion-client-modern.p12'), fakeP12);
    const dlHit = await request(uiPort, { reqPath: '/api/acp/aionui-remote/download?variant=modern' });
    assert.equal(dlHit.status, 200);
    assert.equal(dlHit.headers['content-type'], 'application/x-pkcs12');
    assert.deepEqual(dlHit.buf, fakeP12);
    console.log('aionui-remote-access HTTP routes & features persistence: ok');
  } finally {
    await new Promise((resolveExit) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolveExit(); } };
      child.once('exit', finish);
      try { child.kill(); } catch { finish(); }
      setTimeout(finish, 2000);
    });
    if (prevTaktHome !== undefined) process.env.TAKT_HOME = prevTaktHome;
    else delete process.env.TAKT_HOME;
    if (prevCbHome !== undefined) process.env.CLAUDEBRIDGE_HOME = prevCbHome;
    else delete process.env.CLAUDEBRIDGE_HOME;
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

async function main() {
  testGeneratorsAndPrivacy();
  await testIsolatedServerEndpoints();
  console.log(JSON.stringify({ ok: true, scenarios: 2 }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
