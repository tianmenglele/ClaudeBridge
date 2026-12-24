#!/usr/bin/env node
'use strict';
/**
 * Isolated modules API + ACP routes smoke (ephemeral TAKT_HOME + ports).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');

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
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(b || '{}'); } catch { json = null; }
        resolve({ status: res.statusCode, body: b, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const homeHtml = fs.readFileSync(path.join(root, 'server', 'public', 'home.html'), 'utf8');
  const openMatches = homeHtml.match(/data-open-workbench/g) || [];
  assert.equal(openMatches.length, 1, 'home.html must contain exactly one data-open-workbench');
  assert.match(homeHtml, /id="btnLaunchWorkbench"[^>]*data-open-workbench|data-open-workbench[^>]*id="btnLaunchWorkbench"/);
  assert.match(homeHtml, /id="fridayPrefBar"/);
  assert.match(homeHtml, /data-mod-toggle="acp-bridge"/);
  assert.match(homeHtml, /data-mod-toggle="cloudcli"/);
  assert.match(homeHtml, /data-mod-toggle="friday"/);
  assert.match(homeHtml, /data-mod-toggle="terminal"/);
  assert.match(homeHtml, /id="homeToastHost"/);
  assert.match(homeHtml, /id="wbEmptyBar"/);
  assert.match(homeHtml, /id="btnOpenSsh"/);
  assert.match(homeHtml, /id="dlgAccessManage"/);
  assert.match(homeHtml, /id="btnOpenAccessManage"/);
  assert.match(homeHtml, /id="workbenchDual"/);
  assert.match(homeHtml, /id="extPillAcp"/);
  assert.match(homeHtml, /id="extPillFriday"/);
  assert.match(homeHtml, /id="btnHomeRemoteOpen"/);
  assert.match(homeHtml, /href="\/modules"/);
  assert.match(homeHtml, /data-cols=/);
  assert.match(homeHtml, /id="acpBadges"|class="wb-badges" id="acpBadges"/);
  assert.doesNotMatch(homeHtml, /id="btnPrefCloudcli"|id="btnPrefFriday"|id="btnPrefBoth"/);
  assert.doesNotMatch(homeHtml, /builtin_asset|asstdef_generated/);

  const modulesHtml = fs.readFileSync(path.join(root, 'server', 'public', 'modules.html'), 'utf8');
  assert.match(modulesHtml, /data-preset="aionui"/);
  assert.match(modulesHtml, /data-preset="cloudcli"/);
  assert.match(modulesHtml, /data-preset="all"/);
  assert.match(modulesHtml, /toast-host|id="toastHost"/);
  assert.match(modulesHtml, /场景预设|preset-bar|modules\.preset/);
  assert.doesNotMatch(modulesHtml, /builtin_asset|asstdef_generated/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-modules-'));
  const uiPort = 13100 + Math.floor(Math.random() * 400);
  const mcpPort = 18800 + Math.floor(Math.random() * 400);
  const env = {
    ...process.env,
    CLAUDEBRIDGE_HOME: tmp,
    TAKT_HOME: tmp,
    TAKT_PORT: String(uiPort),
    PORT: String(uiPort),
    CLAUDEBRIDGE_PORT: String(uiPort),
    TAKT_MCP_PORT: String(mcpPort),
    CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
    TAKT_REQUIRE_MCP_TOKEN: '1',
    TAKT_MCP_HOST: '127.0.0.1',
  };
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'nodes.json'), JSON.stringify({
    nodes: [{
      id: 'node-1',
      name: 'Linux 1',
      badge: 'LX-1',
      sshHost: '',
      remoteWorkDir: '/root/work',
      localWorkDir: path.join(tmp, 'work'),
      localWorkAlias: 'work',
      syncthingFolderId: 'takt-work',
      syncthingDeviceId: '',
      enabled: false,
    }],
  }, null, 2));

  const kids = [];
  const start = (script, args = []) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    kids.push(child);
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    return child;
  };

  try {
    start(path.join('mcp-server', 'server.js'), ['--http']);
    await waitPort(mcpPort);
    start(path.join('server', 'server.js'));
    await waitPort(uiPort);

    const page = await request(uiPort, { reqPath: '/modules' });
    assert.equal(page.status, 200);
    assert.match(page.body, /模块中心|Module center|mod-card|api\/modules/);

    const listed = await request(uiPort, { reqPath: '/api/modules' });
    assert.equal(listed.status, 200);
    assert.equal(listed.json && listed.json.ok, true);
    assert.equal((listed.json.modules || []).length, 6, 'friday must be shielded from /api/modules by default');
    assert.equal((listed.json.modules || []).some((m) => m.id === 'friday'), false);
    assert.ok(listed.json.acp && typeof listed.json.acp === 'object');

    const toggleOff = await request(uiPort, {
      method: 'POST',
      reqPath: '/api/modules/cloudcli/toggle',
      body: { enabled: false, stopRemote: false },
    });
    assert.equal(toggleOff.status, 200);
    assert.equal(toggleOff.json && toggleOff.json.ok, true);
    assert.equal(toggleOff.json.module && toggleOff.json.module.enabled, false);
    // friday still default-off → both clients off; legacy enum keeps legal fallback
    assert.ok(['cloudcli', 'friday', 'both'].includes(toggleOff.json.workbenchMode));
    assert.equal(toggleOff.json.modules.cloudcli.enabled, false);

    const prefsPath = path.join(tmp, 'ui-prefs.json');
    assert.ok(fs.existsSync(prefsPath));
    const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    assert.equal(prefs.modules.cloudcli.enabled, false);
    assert.equal(prefs.modules.friday.enabled, false);
    assert.ok(['cloudcli', 'friday', 'both'].includes(prefs.workbenchMode));

    const toggleFriday = await request(uiPort, {
      method: 'POST',
      reqPath: '/api/modules/friday/toggle',
      body: { enabled: true },
    });
    assert.equal(toggleFriday.status, 404, 'friday toggle API must return 404 when shielded');
    assert.equal(toggleFriday.json && toggleFriday.json.error, 'friday_disabled');

    const fridayApi = await request(uiPort, { reqPath: '/api/friday/status' });
    assert.equal(fridayApi.status, 404, '/api/friday/* must return 404 when shielded');

    const toggleOn = await request(uiPort, {
      method: 'POST',
      reqPath: '/api/modules/cloudcli/toggle',
      body: { enabled: true },
    });
    assert.equal(toggleOn.status, 200);
    assert.equal(toggleOn.json.workbenchMode, 'cloudcli');
    assert.equal(toggleOn.json.modules.cloudcli.enabled, true);
    assert.equal(toggleOn.json.modules.friday.enabled, false);

    const unknown = await request(uiPort, {
      method: 'POST',
      reqPath: '/api/modules/unknown/toggle',
      body: { enabled: true },
    });
    assert.equal(unknown.status, 400);

    const acpStatus = await request(uiPort, { reqPath: '/api/acp/status' });
    assert.equal(acpStatus.status, 200);
    assert.equal(acpStatus.json && acpStatus.json.ok, true);

    const exported = await request(uiPort, { reqPath: '/api/acp/export?client=zed' });
    assert.equal(exported.status, 200);
    assert.equal(exported.json && exported.json.client, 'zed');
    const cfgBlob = JSON.stringify({
      command: exported.json.command,
      args: exported.json.args,
      json: exported.json.json,
    });
    assert.doesNotMatch(cfgBlob, /token|password|local-key|Bearer\s|api[_-]?key/i);
    assert.ok(exported.json.json && exported.json.json.context_servers);

    const badHost = await request(uiPort, {
      method: 'POST',
      reqPath: '/api/modules/cloudcli/toggle',
      body: { enabled: true },
      headers: { Host: 'evil.example', Origin: 'http://evil.example' },
    });
    assert.equal(badHost.status, 403);

    console.log('modules-api: ok');
  } finally {
    for (const k of kids) {
      try { k.kill(); } catch { /* ignore */ }
    }
  }

  // Unit test: statusCacheMs + statusTimeoutMs + pending fallback
  const moduleRegistry = require('../server/module-registry');
  let callsDefault = 0;
  const regDefault = moduleRegistry.createRegistry({
    getPrefs: () => ({ modules: { 'acp-bridge': { enabled: true } } }),
    getAcpStatus: async () => { callsDefault += 1; return { n: callsDefault }; },
  });
  await regDefault.listWithStatus();
  await regDefault.listWithStatus();
  assert.equal(callsDefault, 2, 'default registry must not cache');

  let callsCached = 0;
  const regCached = moduleRegistry.createRegistry({
    statusCacheMs: 8000,
    statusTimeoutMs: 40,
    getPrefs: () => ({ modules: { 'acp-bridge': { enabled: true } } }),
    getAcpStatus: async () => {
      callsCached += 1;
      await new Promise((r) => setTimeout(r, 90));
      return { n: callsCached };
    },
  });
  const first = await regCached.listWithStatus();
  const acpFirst = first.modules.find((m) => m.id === 'acp-bridge');
  assert.equal(acpFirst.health, 'pending');
  await new Promise((r) => setTimeout(r, 110));
  const second = await regCached.listWithStatus();
  const acpSecond = second.modules.find((m) => m.id === 'acp-bridge');
  assert.equal(acpSecond.health, 'ok');
  assert.equal(acpSecond.status.n, 1);
  const third = await regCached.listWithStatus();
  assert.equal(third.modules.find((m) => m.id === 'acp-bridge').status.n, 1);
  assert.equal(callsCached, 1, 'cached status should avoid duplicate slow calls');
  console.log('modules-registry cache/timeout: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
