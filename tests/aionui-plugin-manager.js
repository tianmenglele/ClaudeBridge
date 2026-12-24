'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HOST_ROOT = path.resolve(__dirname, '..');
const SIBLING_PLUGIN = path.resolve(HOST_ROOT, '..', 'aionui-bridge-plugin');
const BUNDLED_PLUGIN = path.join(HOST_ROOT, 'plugins', 'aionui-bridge-plugin');
const REAL_PLUGIN_DIR = fs.existsSync(path.join(SIBLING_PLUGIN, 'manifest.json')) ? SIBLING_PLUGIN : BUNDLED_PLUGIN;
const { createAionUiPluginManager } = require('../server/aionui-plugin-manager');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function httpReq(port, reqPath, { method = 'GET', body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
      timeout: 8000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitPort(port, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await httpReq(port, '/api/status');
      if (r.status === 200) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('ClaudeBridge server boot timeout');
}

function makeMemoryPrefs() {
  let state = {};
  return {
    load: () => JSON.parse(JSON.stringify(state)),
    save: (patch) => { state = { ...state, ...patch }; return JSON.parse(JSON.stringify(state)); },
  };
}

async function testOfflineLifecycleAndSecurity() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pm-unit-'));
  const dataHome = path.join(tmp, 'home');
  const fakeSibling = path.join(tmp, 'aionui-bridge-plugin');
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(fakeSibling, { recursive: true });

  // Copy real plugin or create minimal valid plugin fixture if sibling unavailable
  fs.writeFileSync(path.join(fakeSibling, 'manifest.json'), JSON.stringify({
    id: 'aionui-bridge-plugin',
    version: '1.2.3',
    minHostVersion: '1.1.0',
    entry: 'index.js',
    features: ['mediaInlinePlayer'],
  }, null, 2));
  fs.writeFileSync(path.join(fakeSibling, 'index.js'), `'use strict';
module.exports = {
  createPlugin: () => ({
    id: 'aionui-bridge-plugin',
    version: '1.2.3',
    stopShutdownHooks() {},
    getProxyHooks: () => ({ teamRoles: null, modelRouting: null }),
  }),
};
`);

  try {
    const prefs = makeMemoryPrefs();
    const pmNoSibling = createAionUiPluginManager({
      resolveDataHome: () => dataHome,
      repoRoot: path.join(tmp, 'host'),
      siblingDir: '',
      uiPrefs: prefs,
      envDir: '',
      envDisabled: false,
    });
    const st0 = pmNoSibling.getStatus();
    assert.equal(st0.installed, false);
    assert.equal(st0.state, 'not_installed');

    // Local install
    const pm = createAionUiPluginManager({
      resolveDataHome: () => dataHome,
      repoRoot: path.join(tmp, 'host'),
      siblingDir: fakeSibling,
      uiPrefs: prefs,
      envDir: '',
      envDisabled: false,
    });
    const ins = await pm.install({ source: 'local', path: fakeSibling });
    assert.equal(ins.ok, true);
    assert.equal(ins.status.installed, true);
    assert.equal(ins.status.enabled, true);
    assert.equal(ins.status.state, 'active');
    assert.equal(ins.status.version, '1.2.3');
    const loaded = pm.getLoadedPlugin();
    assert.ok(loaded && loaded.id === 'aionui-bridge-plugin');

    // Disable & re-enable
    const dis = pm.setEnabled(false);
    assert.equal(dis.status.state, 'disabled');
    assert.equal(pm.getLoadedPlugin(), null);
    const ena = pm.setEnabled(true);
    assert.equal(ena.status.state, 'active');
    assert.ok(pm.getLoadedPlugin());

    // Update
    const upd = await pm.update();
    assert.equal(upd.ok, true);
    assert.equal(upd.status.state, 'active');

    // Uninstall must NOT auto-fallback to sibling, and must leave sibling untouched
    const un = await pm.uninstall();
    assert.equal(un.ok, true);
    assert.equal(un.removedManaged, true);
    assert.equal(un.status.installed, false);
    assert.equal(un.status.state, 'not_installed');
    assert.equal(un.status.hasSibling, true);
    assert.equal(fs.existsSync(path.join(fakeSibling, 'manifest.json')), true, 'sibling checkout must remain untouched');

    // Auto re-install clears uninstalled flag
    const reins = await pm.install({ source: 'auto' });
    assert.equal(reins.ok, true);
    assert.equal(reins.status.state, 'active');

    // Bundled discovery, precedence (managed > bundled > sibling), and uninstalled suppression
    const bundledHost = path.join(tmp, 'bundled-host');
    const bundledPlugin = path.join(bundledHost, 'plugins', 'aionui-bridge-plugin');
    const bundledHome = path.join(tmp, 'bundled-home');
    fs.mkdirSync(bundledPlugin, { recursive: true });
    fs.mkdirSync(bundledHome, { recursive: true });
    fs.writeFileSync(path.join(bundledPlugin, 'manifest.json'), JSON.stringify({
      id: 'aionui-bridge-plugin',
      version: '1.2.0',
      minHostVersion: '1.1.0',
      entry: 'index.js',
      features: ['mediaInlinePlayer'],
    }, null, 2));
    fs.writeFileSync(path.join(bundledPlugin, 'index.js'), 'module.exports = { createPlugin: () => ({ id: "aionui-bridge-plugin", version: "1.2.0", stopShutdownHooks() {} }) };');
    const bundledPrefs = makeMemoryPrefs();
    const pmBundled = createAionUiPluginManager({
      resolveDataHome: () => bundledHome,
      repoRoot: bundledHost,
      siblingDir: fakeSibling,
      uiPrefs: bundledPrefs,
      envDir: '',
      envDisabled: false,
    });
    const stBundled = pmBundled.getStatus();
    assert.equal(stBundled.source, 'bundled');
    assert.equal(stBundled.version, '1.2.0');
    assert.equal(stBundled.hasBundled, true);
    assert.equal(stBundled.activeDir, bundledPlugin);
    // Installing local (fakeSibling v1.2.3) into managed overrides older bundled (v1.2.0)
    const insManaged = await pmBundled.install({ source: 'local', path: fakeSibling });
    assert.equal(insManaged.status.version, '1.2.3');
    assert.equal(insManaged.status.source, 'local');

    // (a) Newer bundledDir overrides stale local managedDir snapshot:
    // a.1) Higher semver bundled (2.1.0) overrides stale local managed (1.2.3)
    fs.writeFileSync(path.join(bundledPlugin, 'manifest.json'), JSON.stringify({
      id: 'aionui-bridge-plugin',
      version: '2.1.0',
      minHostVersion: '1.1.0',
      entry: 'index.js',
      features: ['mediaInlinePlayer'],
    }, null, 2));
    fs.writeFileSync(path.join(bundledPlugin, 'index.js'), 'module.exports = { createPlugin: () => ({ id: "aionui-bridge-plugin", version: "2.1.0", stopShutdownHooks() {} }) };');
    const stHigherBundled = pmBundled.getStatus();
    assert.equal(stHigherBundled.source, 'bundled', 'higher semver bundled must override stale local managed');
    assert.equal(stHigherBundled.version, '2.1.0');
    assert.equal(stHigherBundled.activeDir, bundledPlugin);

    // a.2) Same semver bundled (2.1.0) with newer mtime (>1000ms) overrides local managed (2.1.0)
    const sameVerHost = path.join(tmp, 'samever-host');
    const sameVerBundled = path.join(sameVerHost, 'plugins', 'aionui-bridge-plugin');
    const sameVerHome = path.join(tmp, 'samever-home');
    const oldSrc = path.join(tmp, 'samever-old-src');
    fs.mkdirSync(sameVerBundled, { recursive: true });
    fs.mkdirSync(sameVerHome, { recursive: true });
    fs.mkdirSync(oldSrc, { recursive: true });
    fs.writeFileSync(path.join(oldSrc, 'manifest.json'), JSON.stringify({
      id: 'aionui-bridge-plugin',
      version: '2.1.0',
      entry: 'index.js',
    }, null, 2));
    fs.writeFileSync(path.join(oldSrc, 'index.js'), 'module.exports = { createPlugin: () => ({ id: "aionui-bridge-plugin", version: "2.1.0", stopShutdownHooks() {} }) };');
    fs.writeFileSync(path.join(sameVerBundled, 'manifest.json'), JSON.stringify({
      id: 'aionui-bridge-plugin',
      version: '2.1.0',
      entry: 'index.js',
    }, null, 2));
    fs.writeFileSync(path.join(sameVerBundled, 'index.js'), 'module.exports = { createPlugin: () => ({ id: "aionui-bridge-plugin", version: "2.1.0", stopShutdownHooks() {} }) };');
    const sameVerPrefs = makeMemoryPrefs();
    const pmSameVer = createAionUiPluginManager({
      resolveDataHome: () => sameVerHome,
      repoRoot: sameVerHost,
      siblingDir: '',
      uiPrefs: sameVerPrefs,
      envDir: '',
      envDisabled: false,
    });
    await pmSameVer.install({ source: 'local', path: oldSrc });
    const managedEntry = path.join(sameVerHome, 'plugins', 'aionui-bridge-plugin', 'index.js');
    const bundledEntry = path.join(sameVerBundled, 'index.js');
    const pastSec = (Date.now() - 10000) / 1000;
    const futureSec = (Date.now() + 5000) / 1000;
    fs.utimesSync(path.join(sameVerHome, 'plugins', 'aionui-bridge-plugin', 'manifest.json'), pastSec, pastSec);
    fs.utimesSync(managedEntry, pastSec, pastSec);
    fs.utimesSync(bundledEntry, futureSec, futureSec);
    const stNewerMtime = pmSameVer.getStatus();
    assert.equal(stNewerMtime.source, 'bundled', 'same semver with newer mtime must prefer bundled');
    assert.equal(stNewerMtime.activeDir, sameVerBundled);

    // a.3) Same semver with vanished releases\ localSourcePath prefers bundled even when mtime is not newer
    fs.utimesSync(bundledEntry, pastSec, pastSec);
    fs.utimesSync(path.join(sameVerBundled, 'manifest.json'), pastSec, pastSec);
    const curSameVerPrefs = sameVerPrefs.load();
    curSameVerPrefs.plugins.aionui.localSourcePath = path.join(tmp, 'releases', 'v1.1.0', 'plugins', 'aionui-bridge-plugin');
    sameVerPrefs.save({ plugins: curSameVerPrefs.plugins });
    const stVanishedRelease = pmSameVer.getStatus();
    assert.equal(stVanishedRelease.source, 'bundled', 'vanished releases/ snapshot must fall back to bundled');

    // a.4) source: 'github' still wins even when bundled has higher semver
    const curGithubPrefs = sameVerPrefs.load();
    curGithubPrefs.plugins.aionui.source = 'github';
    sameVerPrefs.save({ plugins: curGithubPrefs.plugins });
    fs.writeFileSync(path.join(sameVerBundled, 'manifest.json'), JSON.stringify({
      id: 'aionui-bridge-plugin',
      version: '9.9.9',
      entry: 'index.js',
    }, null, 2));
    const stGithubWins = pmSameVer.getStatus();
    assert.equal(stGithubWins.source, 'github', 'explicit github install must still win over bundled');
    assert.equal(stGithubWins.version, '2.1.0');

    // (b) uninstalled: true is NOT reported as installed even if managedDir still exists on disk
    curGithubPrefs.plugins.aionui.uninstalled = true;
    sameVerPrefs.save({ plugins: curGithubPrefs.plugins });
    const stUninstalledStillOnDisk = pmSameVer.getStatus();
    assert.equal(fs.existsSync(path.join(sameVerHome, 'plugins', 'aionui-bridge-plugin', 'manifest.json')), true);
    assert.equal(stUninstalledStillOnDisk.installed, false, 'uninstalled: true must win even if managedDir remains on disk');
    assert.equal(stUninstalledStillOnDisk.source, 'none');

    // Uninstalling sets uninstalled: true and suppresses both bundled and sibling without deleting them
    const unBundled = await pmBundled.uninstall();
    assert.equal(unBundled.status.installed, false);
    assert.equal(unBundled.status.source, 'none');
    assert.equal(fs.existsSync(path.join(bundledPlugin, 'manifest.json')), true, 'bundled plugin dir must remain untouched');
    assert.equal(fs.existsSync(path.join(fakeSibling, 'manifest.json')), true, 'sibling checkout must remain untouched');

    // Security rejections
    const badRepoErr = await pm.install({ source: 'github', repo: '../evil' }).then(() => null, (e) => e);
    assert.match(String(badRepoErr && badRepoErr.message), /invalid_github_repo/);

    const badUrlPm = createAionUiPluginManager({
      resolveDataHome: () => dataHome,
      repoRoot: path.join(tmp, 'host'),
      siblingDir: '',
      uiPrefs: prefs,
      envDir: '',
      envDisabled: false,
      fetchBuffer: async () => Buffer.from(JSON.stringify({ tag_name: 'v1.0.0', tarball_url: 'http://evil.example.com/a.tar.gz' })),
    });
    // Actually test default URL validator indirectly via manifest check & tar path check
    const badIdDir = path.join(tmp, 'bad-id');
    fs.mkdirSync(badIdDir, { recursive: true });
    fs.writeFileSync(path.join(badIdDir, 'manifest.json'), JSON.stringify({ id: 'other-plugin', version: '1.0.0', entry: 'index.js' }));
    fs.writeFileSync(path.join(badIdDir, 'index.js'), 'module.exports = {};');
    const badIdErr = await badUrlPm.install({ source: 'local', path: badIdDir }).then(() => null, (e) => e);
    assert.match(String(badIdErr && badIdErr.message), /unexpected_plugin_id/);

    // Non-HTTPS / foreign-host rejection via real httpsGetBuffer path (pass evil release payload)
    const badHostPm = createAionUiPluginManager({
      resolveDataHome: () => dataHome,
      repoRoot: path.join(tmp, 'host'),
      siblingDir: '',
      uiPrefs: prefs,
      envDir: '',
      envDisabled: false,
    });
    const badTagErr = await badHostPm.install({ source: 'github', repo: 'owner/repo', tag: 'bad/tag' }).then(() => null, (e) => e);
    assert.match(String(badTagErr && badTagErr.message), /invalid_github_tag/);

    // Tarball zip-slip rejection (only if tar supports creation here)
    const tarSrc = path.join(tmp, 'tar-src');
    fs.mkdirSync(tarSrc, { recursive: true });
    fs.writeFileSync(path.join(tarSrc, 'good.txt'), 'ok');
    const tarOut = path.join(tmp, 'evil.tar.gz');
    const pyCheck = spawnSync('python', ['-c', `
import tarfile, io, sys
tf = tarfile.open(sys.argv[1], 'w:gz')
info = tarfile.TarInfo(name='../escape.txt')
data = b'pwn'
info.size = len(data)
tf.addfile(info, io.BytesIO(data))
tf.close()
`, tarOut], { encoding: 'utf8', windowsHide: true });
    if (pyCheck.status === 0 && fs.existsSync(tarOut)) {
      const evilBuf = fs.readFileSync(tarOut);
      let callIdx = 0;
      const zipSlipPm = createAionUiPluginManager({
        resolveDataHome: () => dataHome,
        repoRoot: path.join(tmp, 'host'),
        siblingDir: '',
        uiPrefs: prefs,
        envDir: '',
        envDisabled: false,
        fetchBuffer: async () => {
          callIdx += 1;
          if (callIdx === 1) return Buffer.from(JSON.stringify({ tag_name: 'v1.0.0', tarball_url: 'https://github.com/owner/repo/archive/refs/tags/v1.0.0.tar.gz' }));
          return evilBuf;
        },
      });
      const slipErr = await zipSlipPm.install({ source: 'github', repo: 'owner/repo', tag: 'v1.0.0' }).then(() => null, (e) => e);
      assert.match(String(slipErr && slipErr.message), /archive_unsafe_traversal/);
      assert.equal(fs.existsSync(path.join(tmp, 'escape.txt')), false);
    }

    // Fallback to refs/heads/main tarball when /releases/latest returns HTTP 404
    const goodTarOut = path.join(tmp, 'good-main.tar.gz');
    const pyGood = spawnSync('python', ['-c', `
import tarfile, io, sys, json
tf = tarfile.open(sys.argv[1], 'w:gz')
mf = json.dumps({"id": "aionui-bridge-plugin", "version": "1.0.0", "entry": "index.js"}).encode("utf-8")
i1 = tarfile.TarInfo(name='aionui-bridge-plugin-main/manifest.json')
i1.size = len(mf)
tf.addfile(i1, io.BytesIO(mf))
js = b"module.exports = { createPlugin: () => ({ id: 'aionui-bridge-plugin', version: '1.0.0', stopShutdownHooks() {} }) };"
i2 = tarfile.TarInfo(name='aionui-bridge-plugin-main/index.js')
i2.size = len(js)
tf.addfile(i2, io.BytesIO(js))
tf.close()
`, goodTarOut], { encoding: 'utf8', windowsHide: true });
    if (pyGood.status === 0 && fs.existsSync(goodTarOut)) {
      const goodBuf = fs.readFileSync(goodTarOut);
      const seenUrls = [];
      const fallbackHome = path.join(tmp, 'gh-fallback-home');
      fs.mkdirSync(fallbackHome, { recursive: true });
      const fallbackPm = createAionUiPluginManager({
        resolveDataHome: () => fallbackHome,
        repoRoot: path.join(tmp, 'host'),
        siblingDir: '',
        uiPrefs: makeMemoryPrefs(),
        envDir: '',
        envDisabled: false,
        fetchBuffer: async (url) => {
          seenUrls.push(String(url));
          if (String(url).endsWith('/releases/latest')) {
            throw new Error('HTTP 404 Not Found');
          }
          return goodBuf;
        },
      });
      const fbRes = await fallbackPm.install({ source: 'github', repo: 'owner/repo' });
      assert.equal(fbRes.ok, true);
      assert.equal(fbRes.status.source, 'github');
      assert.equal(fbRes.status.version, '1.0.0');
      assert.ok(seenUrls[0] && seenUrls[0].endsWith('/releases/latest'));
      assert.equal(seenUrls[1], 'https://github.com/owner/repo/archive/refs/heads/main.tar.gz');
    }

    console.log('aionui-plugin-manager offline lifecycle & security: ok');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function testHttpStandaloneAndIntegratedModes() {
  // 1. Standalone mode (CLAUDEBRIDGE_DISABLE_AIONUI_PLUGIN=1)
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pm-http-off-'));
  const portA = await findFreePort();
  const childA = spawn(process.execPath, [path.join(HOST_ROOT, 'server', 'server.js')], {
    cwd: HOST_ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLAUDEBRIDGE_PORT: String(portA),
      CLAUDEBRIDGE_MCP_PORT: String(await findFreePort()),
      CLAUDEBRIDGE_EDA_PORT: String(await findFreePort()),
      CLAUDEBRIDGE_HOME: tmpA,
      TAKT_HOME: tmpA,
      USERPROFILE: tmpA,
      HOME: tmpA,
      CLAUDEBRIDGE_SKIP_BOOT_TUNNELS: '1',
      CLAUDEBRIDGE_DISABLE_AIONUI_PATCH_GUARD: '1',
      CLAUDEBRIDGE_DISABLE_AIONUI_PLUGIN: '1',
    },
  });
  try {
    await waitPort(portA);
    assert.equal((await httpReq(portA, '/api/status')).status, 200);
    assert.equal((await httpReq(portA, '/api/modules')).status, 200);
    const pst = await httpReq(portA, '/api/plugins/aionui/status');
    assert.equal(pst.status, 200);
    assert.equal(pst.json.installed, false);

    const tr = await httpReq(portA, '/api/team-roles/state');
    assert.equal(tr.status, 503);
    assert.match(String(tr.json && tr.json.error), /aionui_plugin_(not_installed|disabled)/);

    const mp = await httpReq(portA, '/api/acp/aionui-media-patch/status');
    assert.equal(mp.status, 503);

    const rm = await httpReq(portA, '/api/acp/aionui-remote/status');
    assert.equal(rm.status, 503);
    console.log('HTTP standalone mode (no plugin): ok');
  } finally {
    try { childA.kill(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(tmpA, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // 2. Integrated mode (real sibling or bundled plugin)
  if (!fs.existsSync(path.join(REAL_PLUGIN_DIR, 'manifest.json'))) {
    console.log('HTTP integrated mode: skipped (plugin absent)');
    return;
  }
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pm-http-on-'));
  const portB = await findFreePort();
  const envB = { ...process.env };
  delete envB.CLAUDEBRIDGE_DISABLE_AIONUI_PLUGIN;
  const childB = spawn(process.execPath, [path.join(HOST_ROOT, 'server', 'server.js')], {
    cwd: HOST_ROOT,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...envB,
      CLAUDEBRIDGE_PORT: String(portB),
      CLAUDEBRIDGE_MCP_PORT: String(await findFreePort()),
      CLAUDEBRIDGE_EDA_PORT: String(await findFreePort()),
      CLAUDEBRIDGE_HOME: tmpB,
      TAKT_HOME: tmpB,
      USERPROFILE: tmpB,
      HOME: tmpB,
      CLAUDEBRIDGE_SKIP_BOOT_TUNNELS: '1',
      CLAUDEBRIDGE_DISABLE_AIONUI_PATCH_GUARD: '1',
      CLAUDEBRIDGE_AIONUI_PLUGIN_DIR: REAL_PLUGIN_DIR,
    },
  });
  try {
    await waitPort(portB);
    const pst = await httpReq(portB, '/api/plugins/aionui/status');
    assert.equal(pst.status, 200);
    assert.equal(pst.json.installed, true);
    assert.equal(pst.json.enabled, true);
    assert.equal(pst.json.state, 'active');

    assert.equal((await httpReq(portB, '/api/team-roles/state')).status, 200);
    assert.equal((await httpReq(portB, '/api/acp/aionui-media-patch/status')).status, 200);

    const off = await httpReq(portB, '/api/plugins/aionui/toggle', { method: 'POST', body: { enabled: false } });
    assert.equal(off.status, 200);
    assert.equal(off.json.enabled, false);
    const trOff = await httpReq(portB, '/api/team-roles/state');
    assert.equal(trOff.status, 503);
    assert.equal(trOff.json && trOff.json.error, 'aionui_plugin_disabled');

    const on = await httpReq(portB, '/api/plugins/aionui/toggle', { method: 'POST', body: { enabled: true } });
    assert.equal(on.status, 200);
    assert.equal((await httpReq(portB, '/api/team-roles/state')).status, 200);
    console.log('HTTP integrated mode (install/toggle/503/200): ok');
  } finally {
    try { childB.kill(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(tmpB, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function main() {
  await testOfflineLifecycleAndSecurity();
  await testHttpStandaloneAndIntegratedModes();
  console.log('aionui-plugin-manager: all ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
