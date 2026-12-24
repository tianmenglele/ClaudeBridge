#!/usr/bin/env node
'use strict';
/**
 * Isolated unit & API contract tests for server/auto-start.js.
 * Uses an in-memory mock runner & temp directories — NEVER mutates the real Windows Registry.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.join(__dirname, '..');
const autoStart = require('../server/auto-start');

function testTargetsAndParsing() {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-as-repo-'));
  try {
    // 1. Script fallback when no exe exists
    const tScript = autoStart.resolveLaunchTarget(tmpRepo);
    assert.equal(tScript.kind, 'script');
    assert.ok(tScript.targetPath.endsWith(path.join('scripts', 'start.ps1')));
    const scriptCmd = autoStart.buildCommandLine({ target: tScript, startMinimized: true });
    assert.ok(scriptCmd.includes('-WindowStyle Hidden'));
    assert.equal(autoStart.parseCommandLine(scriptCmd).startMinimized, true);

    // 2. publish exe fallback
    const pubDir = path.join(tmpRepo, 'winapp', 'publish');
    fs.mkdirSync(pubDir, { recursive: true });
    fs.writeFileSync(path.join(pubDir, 'ClaudeBridge.exe'), '');
    const tPub = autoStart.resolveLaunchTarget(tmpRepo);
    assert.equal(tPub.kind, 'exe');
    assert.equal(tPub.targetPath, path.join(pubDir, 'ClaudeBridge.exe'));

    // 3. root exe wins + minimized vs normal command line
    const rootExe = path.join(tmpRepo, 'ClaudeBridge.exe');
    fs.writeFileSync(rootExe, '');
    const tRoot = autoStart.resolveLaunchTarget(tmpRepo);
    assert.equal(tRoot.kind, 'exe');
    assert.equal(tRoot.targetPath, rootExe);

    const minCmd = autoStart.buildCommandLine({ target: tRoot, startMinimized: true });
    assert.equal(minCmd, `"${rootExe}" --minimized`);
    const pMin = autoStart.parseCommandLine(minCmd);
    assert.equal(pMin.present, true);
    assert.equal(pMin.startMinimized, true);
    assert.equal(pMin.targetPath, rootExe);

    const normCmd = autoStart.buildCommandLine({ target: tRoot, startMinimized: false });
    assert.equal(normCmd, `"${rootExe}"`);
    const pNorm = autoStart.parseCommandLine(normCmd);
    assert.equal(pNorm.present, true);
    assert.equal(pNorm.startMinimized, false);
    assert.equal(pNorm.targetPath, rootExe);

    // Chinese & space path roundtrip
    const cnExe = 'D:\\工作区 应用\\云桥台\\ClaudeBridge.exe';
    const cnParsed = autoStart.parseCommandLine(`"${cnExe}" --minimized`);
    assert.equal(cnParsed.targetPath, cnExe);
    assert.equal(cnParsed.startMinimized, true);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
  console.log('auto-start targets & command parsing: ok');
}

function testMockRegistryLifecycle() {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-as-reg-'));
  try {
    fs.writeFileSync(path.join(tmpRepo, 'ClaudeBridge.exe'), '');
    let fakeRegValue = '';
    const mockRunner = (psText) => {
      if (psText.includes('Remove-ItemProperty')) {
        fakeRegValue = '';
        return { status: 0, stdout: 'AUTOSTART_CLEARED=1\n', stderr: '' };
      }
      if (psText.includes('Set-ItemProperty')) {
        const m = psText.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/);
        assert.ok(m, 'base64 encoded value expected');
        fakeRegValue = Buffer.from(m[1], 'base64').toString('utf8');
        return { status: 0, stdout: 'AUTOSTART_SET=1\n', stderr: '' };
      }
      if (psText.includes('AUTOSTART_B64=')) {
        const b64 = Buffer.from(fakeRegValue, 'utf8').toString('base64');
        return { status: 0, stdout: `AUTOSTART_B64=${b64}\n`, stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected script' };
    };

    const opts = { platform: 'win32', repoRoot: tmpRepo, runner: mockRunner };

    // Initial disabled
    let st = autoStart.getAutoStartStatus(opts);
    assert.equal(st.ok, true);
    assert.equal(st.supported, true);
    assert.equal(st.enabled, false);
    assert.equal(st.stalePath, false);

    // Enable minimized
    st = autoStart.setAutoStart({ enabled: true, startMinimized: true }, opts);
    assert.equal(st.ok, true);
    assert.equal(st.enabled, true);
    assert.equal(st.startMinimized, true);
    assert.equal(st.stalePath, false);
    assert.ok(st.command.endsWith('--minimized'));

    // Enable normal (non-minimized)
    st = autoStart.setAutoStart({ enabled: true, startMinimized: false }, opts);
    assert.equal(st.ok, true);
    assert.equal(st.enabled, true);
    assert.equal(st.startMinimized, false);
    assert.ok(!st.command.includes('--minimized'));

    // Stale path detection
    fakeRegValue = '"D:\\OldFolder\\ClaudeBridge.exe" --minimized';
    st = autoStart.getAutoStartStatus(opts);
    assert.equal(st.enabled, true);
    assert.equal(st.stalePath, true);

    // Disable
    st = autoStart.setAutoStart({ enabled: false }, opts);
    assert.equal(st.ok, true);
    assert.equal(st.enabled, false);
    assert.equal(fakeRegValue, '');

    // Non-win32 graceful fallback
    const linuxSt = autoStart.getAutoStartStatus({ platform: 'linux', repoRoot: tmpRepo });
    assert.equal(linuxSt.ok, true);
    assert.equal(linuxSt.supported, false);
    assert.equal(linuxSt.enabled, false);
    const linuxSet = autoStart.setAutoStart({ enabled: true }, { platform: 'linux', repoRoot: tmpRepo });
    assert.equal(linuxSet.ok, false);
    assert.equal(linuxSet.supported, false);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
  console.log('auto-start mock registry lifecycle: ok');
}

async function testIsolatedServerAndPrefs() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-as-srv-'));
  const prevTakt = process.env.TAKT_HOME;
  const prevCb = process.env.CLAUDEBRIDGE_HOME;
  process.env.TAKT_HOME = tmpHome;
  process.env.CLAUDEBRIDGE_HOME = tmpHome;

  delete require.cache[require.resolve('../config')];
  delete require.cache[require.resolve('../server/ui-prefs')];
  const uiPrefs = require('../server/ui-prefs');
  assert.deepEqual(uiPrefs.normalizeAutoStart(undefined), { enabled: false, startMinimized: true });
  uiPrefs.save({ autoStart: { enabled: true, startMinimized: false } });
  const loaded = uiPrefs.load();
  assert.deepEqual(loaded.autoStart, { enabled: true, startMinimized: false });

  const uiPort = 13800 + Math.floor(Math.random() * 400);
  const mcpPort = 19400 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    cwd: root,
    env: {
      ...process.env,
      TAKT_HOME: tmpHome,
      CLAUDEBRIDGE_HOME: tmpHome,
      PORT: String(uiPort),
      TAKT_PORT: String(uiPort),
      CLAUDEBRIDGE_PORT: String(uiPort),
      MCP_PORT: String(mcpPort),
      TAKT_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_SKIP_BOOT_TUNNELS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    let up = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${uiPort}/api/platform`);
        if (r.ok) { up = true; break; }
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(up, true, 'isolated server failed to start');

    const stRes = await fetch(`http://127.0.0.1:${uiPort}/api/system/auto-start`);
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.ok, true);
    assert.equal(typeof stJson.enabled, 'boolean');

    const htmlRes = await fetch(`http://127.0.0.1:${uiPort}/settings.html`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('id="autoStartCard"'));
    assert.ok(html.includes('id="chkAutoStartEnabled"'));
    assert.ok(html.includes('id="chkAutoStartMinimized"'));
    assert.ok(html.includes('id="btnSaveAutoStart"'));

    console.log('auto-start HTTP route & settings UI: ok');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      child.once('exit', fin);
      setTimeout(fin, 2000);
    });
    if (prevTakt === undefined) delete process.env.TAKT_HOME; else process.env.TAKT_HOME = prevTakt;
    if (prevCb === undefined) delete process.env.CLAUDEBRIDGE_HOME; else process.env.CLAUDEBRIDGE_HOME = prevCb;
    try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch { /* ignore */ }
  }
}

async function main() {
  testTargetsAndParsing();
  testMockRegistryLifecycle();
  await testIsolatedServerAndPrefs();
  console.log(JSON.stringify({ ok: true, scenarios: 3 }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
