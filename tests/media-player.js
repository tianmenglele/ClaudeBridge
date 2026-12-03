#!/usr/bin/env node
'use strict';
/**
 * Isolated tests for GET /media-player + media-player.html.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');

function waitPort(port, ms = 25000) {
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

function request(port, { method = 'GET', reqPath = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => { chunks.push(d); });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function testStaticPageAndRouteSource() {
  const htmlPath = path.join(root, 'server', 'public', 'media-player.html');
  assert.ok(fs.existsSync(htmlPath), 'media-player.html missing');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert.doesNotMatch(html, /https?:\/\/(cdn|unpkg|jsdelivr|cdnjs|googleapis|ajax\.google)/i);
  assert.match(html, /prefers-color-scheme/);
  assert.match(html, /__takt_local_media__/);
  assert.match(html, /mode=/);
  assert.match(html, /['"]meta['"]/);
  assert.match(html, /['"]raw['"]/);
  assert.match(html, /<video\b|createElement\('video'\)/);
  assert.match(html, /controls/);
  assert.match(html, /autoplay/);
  assert.match(html, /playsinline/);
  assert.match(html, /preload/);
  assert.match(html, /0\.75/);
  assert.match(html, /playbackRate/);
  assert.match(html, /loop/);
  assert.match(html, /createElement\('audio'\)|<audio\b/);
  assert.match(html, /sandbox/);
  assert.match(html, /allow-scripts/);
  assert.match(html, /function escapeHtml/);
  assert.match(html, /escapeHtml/);
  assert.match(html, /innerHTML\s*=\s*html\.join|innerHTML\s*=\s*html\b/);
  assert.match(html, /下载原文件/);

  const serverSrc = fs.readFileSync(path.join(root, 'server', 'server.js'), 'utf8');
  const hostIdx = serverSrc.indexOf('if (!isLoopbackHost(req.headers.host))');
  const routeIdx = serverSrc.indexOf("u.pathname === '/media-player'");
  assert.ok(hostIdx >= 0, 'host guard missing');
  assert.ok(routeIdx > hostIdx, '/media-player must be mounted after Host check');
  const routeSlice = serverSrc.slice(routeIdx, routeIdx + 2500);
  assert.match(routeSlice, /mediaAuth\.isLoopbackIp\(mediaAuth\.peerAddress\(req\)\)/);
  assert.match(routeSlice, /sec-fetch-site/);
  assert.match(routeSlice, /cross-site/);
  assert.match(routeSlice, /resolveLocalMediaPath/);
  assert.match(routeSlice, /media-player\.html/);
  console.log('static page + route source: ok');
}

async function main() {
  testStaticPageAndRouteSource();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-media-player-'));
  const workDir = path.join(tmp, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const okImg = path.join(workDir, 'ok.png');
  fs.writeFileSync(okImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const secretDir = path.join(tmp, 'outside');
  fs.mkdirSync(secretDir, { recursive: true });
  const secret = path.join(secretDir, 'secret.png');
  fs.writeFileSync(secret, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const uiPort = 14100 + Math.floor(Math.random() * 500);
  const mcpPort = 19100 + Math.floor(Math.random() * 500);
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
  fs.writeFileSync(path.join(tmp, 'ui-prefs.json'), `${JSON.stringify({
    workDir,
    extraDirs: [],
  }, null, 2)}\n`);
  fs.writeFileSync(path.join(tmp, 'nodes.json'), JSON.stringify({
    nodes: [{
      id: 'node-1',
      name: 'Linux 1',
      badge: 'LX-1',
      sshHost: '',
      remoteWorkDir: '/root/work',
      localWorkDir: workDir,
      localWorkAlias: 'work',
      syncthingFolderId: 'takt-work',
      syncthingDeviceId: '',
      enabled: false,
    }],
  }, null, 2));

  const child = spawn(process.execPath, [path.join('server', 'server.js')], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', () => {});

  try {
    await waitPort(uiPort);
    const page = fs.readFileSync(path.join(root, 'server', 'public', 'media-player.html'), 'utf8');

    const bare = await request(uiPort, { reqPath: '/media-player' });
    assert.equal(bare.status, 200, 'bare /media-player: ' + bare.body.slice(0, 200));
    assert.match(bare.headers['content-type'] || '', /text\/html/);
    assert.ok(bare.body.includes('本机媒体播放器') || bare.body.includes('media-player'));
    assert.ok(bare.body.includes('prefers-color-scheme'));
    assert.equal(bare.body, page);

    const okPath = '/media-player?path=' + encodeURIComponent(okImg);
    const ok = await request(uiPort, { reqPath: okPath });
    assert.equal(ok.status, 200, ok.body.slice(0, 200));
    assert.equal(ok.body, page);

    const missing = await request(uiPort, {
      reqPath: '/media-player?path=' + encodeURIComponent(path.join(workDir, 'no-such.png')),
    });
    assert.equal(missing.status, 404, missing.body);
    assert.doesNotMatch(missing.body, /no-such|\\\\outside|secret\.png/i);
    assert.match(missing.body, /Not found|不存在|not found/i);

    const outside = await request(uiPort, {
      reqPath: '/media-player?path=' + encodeURIComponent(secret),
    });
    assert.ok(outside.status === 403 || outside.status === 404, 'outside status ' + outside.status);
    assert.doesNotMatch(outside.body, /secret\.png|outside/);
    assert.doesNotMatch(outside.body, /D:\\\\|C:\\\\|\\\\Project\\\\/i);

    const traversal = await request(uiPort, {
      reqPath: '/media-player?path=' + encodeURIComponent(path.join(workDir, '..', 'outside', 'secret.png')),
    });
    assert.ok(traversal.status === 403 || traversal.status === 404, 'traversal status ' + traversal.status);
    assert.doesNotMatch(traversal.body, /secret\.png/);

    const bad = await request(uiPort, { reqPath: '/media-player?path=' });
    // empty path is treated as no path by some parsers... searchParams.get('path') === ''
    // our handler: if (mediaPath) so empty is like no path → 200 page
    assert.ok(bad.status === 200 || bad.status === 400, 'empty path status ' + bad.status);

    const xssite = await request(uiPort, {
      reqPath: '/media-player',
      headers: {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      },
    });
    assert.equal(xssite.status, 403, 'cross-site non-document must 403, body=' + xssite.body);

    const iframe = await request(uiPort, {
      reqPath: '/media-player',
      headers: {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'iframe',
      },
    });
    assert.equal(iframe.status, 403, 'cross-site iframe must 403');

    const topNav = await request(uiPort, {
      reqPath: '/media-player',
      headers: {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });
    assert.equal(topNav.status, 200, 'top-level document navigation should be allowed');
    assert.equal(topNav.body, page);

    const sameOrigin = await request(uiPort, {
      reqPath: okPath,
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(sameOrigin.status, 200);

    // Host rebinding is rejected by the existing Host guard (before the route).
    const badHost = await request(uiPort, {
      reqPath: '/media-player',
      headers: { Host: 'evil.example' },
    });
    assert.equal(badHost.status, 403);

    console.log('media-player route: ok');
    console.log(JSON.stringify({ ok: true, tmp, uiPort, scenarios: 2 }));
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
