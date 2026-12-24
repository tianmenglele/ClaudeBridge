#!/usr/bin/env node
'use strict';
/**
 * Offline tests: CloudCLI ensure diagnostics + DockTerm removal smoke.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const root = path.join(__dirname, '..');
const bridge = require('../integrations/cloudcli/cloudcli-bridge');
const { createCloudCliQuotaProxy } = require('../integrations/cloudcli/cloudcli-quota-proxy');

function testClassifySevenCodes() {
  const disk = bridge.classifyCloudcliEnsureFailure({
    error: 'ENOSPC: No space left on device',
    diskFull: true,
  });
  assert.equal(disk.errorCode, 'VPS_DISK_FULL');
  assert.ok(disk.fixSteps.some((s) => /_cacache|\/tmp/.test(s)));
  assert.doesNotMatch(disk.evidence, /password=|Bearer\s+\w{8}/i);

  const local = bridge.classifyCloudcliEnsureFailure({
    localDiskLow: true,
    localDisks: [{ path: 'C:\\', freeBytes: 100 }],
  });
  assert.equal(local.errorCode, 'LOCAL_DISK_LOW');

  const ssh = bridge.classifyCloudcliEnsureFailure({
    error: '无法准备 SSH 凭据：secret_missing',
    sshFailed: true,
  });
  assert.equal(ssh.errorCode, 'SSH_CONNECT_OR_AUTH_FAILED');

  const inst = bridge.classifyCloudcliEnsureFailure({
    remoteNote: 'CLOUDCLI_NEED_INSTALL missing package',
  });
  assert.equal(inst.errorCode, 'CLOUDCLI_NOT_INSTALLED');

  // Mentions of package/script names alone must NOT classify as NOT_INSTALLED.
  const notFalseInstall = bridge.classifyCloudcliEnsureFailure({
    error: 'SSH 隧道已尝试拉起但本机回环端口仍无响应。远端服务可能高负载无响应或端口尚未就绪。',
    notInstalled: false,
    remotePortDown: true,
    logTail: 'takt-cloudcli-start already running @cloudcli-ai/cloudcli',
  });
  assert.equal(notFalseInstall.errorCode, 'REMOTE_PORT_NOT_LISTENING');
  assert.notEqual(notFalseInstall.errorCode, 'CLOUDCLI_NOT_INSTALLED');

  const remote = bridge.classifyCloudcliEnsureFailure({
    error: 'SSH 隧道已尝试拉起但本机回环端口仍无响应',
    remotePortDown: true,
    logTail: 'remote start log tail',
  });
  assert.equal(remote.errorCode, 'REMOTE_PORT_NOT_LISTENING');

  const occupied = bridge.classifyCloudcliEnsureFailure({
    port3001Occupied: true,
    blocked3001: [{ pid: 4242, name: 'OtherApp.exe' }],
    error: '3001 already in use',
  });
  assert.equal(occupied.errorCode, 'LOCAL_PORT_3001_OCCUPIED');
  assert.match(occupied.evidence, /4242/);
  assert.match(occupied.reason, /不会静默改绑/);

  const to = bridge.classifyCloudcliEnsureFailure({
    error: 'ensure timed out ETIMEDOUT',
    timeout: true,
  });
  assert.equal(to.errorCode, 'ENSURE_TIMEOUT');

  console.log('classifyCloudcliEnsureFailure: ok');
}

function testDocktermRemovedFromPublicSurface() {
  const indexHtml = fs.readFileSync(path.join(root, 'server/public/index.html'), 'utf8');
  assert.match(indexHtml, /CloudCLI 不可用/);
  assert.match(indexHtml, /errorCode/);
  assert.match(indexHtml, /fixSteps/);
  assert.doesNotMatch(indexHtml, /dockterm=1|takt_force_dockterm|allowDocktermFallback/i);
  assert.doesNotMatch(indexHtml, /xterm|DockTerm 兜底|文件树/);

  const openJs = fs.readFileSync(path.join(root, 'server/public/claudebridge-open-workbench.js'), 'utf8');
  assert.doesNotMatch(openJs, /allowDocktermFallback|forceDockterm|dockterm-fallback|takt_force_dockterm/i);
  assert.match(openJs, /data-open-workbench/);
  assert.match(openJs, /addEventListener\s*\(\s*['"]click['"]/);
  assert.match(openJs, /taktOpenWorkbench\s*\(\s*\{\s*button:/);
  assert.match(openJs, /65000/);

  const serverSrc = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
  assert.match(serverSrc, /bootAutoEnsureCloudcli/);
  assert.match(serverSrc, /buildCloudcliEnsureCtx/);
  assert.match(serverSrc, /Location: String\(st\.url\)/);
  assert.doesNotMatch(serverSrc, /allowDocktermFallback/);
  assert.doesNotMatch(serverSrc, /primary:\s*'dockterm-fallback'/);
  assert.doesNotMatch(serverSrc, /dockterm=1/);
  assert.doesNotMatch(serverSrc, /\?stay=1/);
  assert.match(serverSrc, /CLOUDCLI_URL/);
  assert.match(serverSrc, /diskFull:\s*true/);
  assert.match(serverSrc, /df -P -k ~ \/tmp/);

  const mainForm = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/MainForm.cs'), 'utf8');
  assert.doesNotMatch(mainForm, /dockterm=1|allowDocktermFallback|dockterm-fallback/i);
  assert.match(mainForm, /ShowCloudcliEnsureFailureAsync/);
  assert.match(mainForm, /ShowCloudcliDiagDialog/);

  const uiTheme = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/UiTheme.cs'), 'utf8');
  assert.match(uiTheme, /ShowCloudcliDiagDialog/);
  assert.match(uiTheme, /DialogResult\.Retry/);
  assert.match(uiTheme, /复制诊断信息/);
  assert.match(uiTheme, /已复制/);
  assert.match(uiTheme, /Clipboard\.SetText/);

  const programCs = fs.readFileSync(path.join(root, 'winapp/ClaudeBridge/Program.cs'), 'utf8');
  assert.match(programCs, /AllowSetForegroundWindow/);
  assert.match(programCs, /BringWindowToTop/);
  assert.match(programCs, /AttachThreadInput/);
  assert.match(programCs, /未能唤起已有窗口|检测到后台已有云桥台实例/);

  console.log('dockterm-removed-surface: ok');
}

function testBridgeInternalsSurface() {
  const bridgeSrc = fs.readFileSync(path.join(root, 'integrations/cloudcli/cloudcli-bridge.js'), 'utf8');
  assert.match(bridgeSrc, /ensureInflightPromise/);
  assert.match(bridgeSrc, /lastEnsureDiag/);
  assert.match(bridgeSrc, /setLastEnsureDiag/);
  assert.match(bridgeSrc, /stopQuotaProxyAsync/);
  assert.match(bridgeSrc, /await stopQuotaProxyAsync\(\)/);
  assert.match(bridgeSrc, /o\.pid !== process\.pid/);
  assert.match(bridgeSrc, /freeLocalPort3001ForVpsTunnel/);
  assert.match(bridgeSrc, /LOCAL_PORT_3001_OCCUPIED/);
  assert.match(bridgeSrc, /blocked\.length/);
  assert.match(bridgeSrc, /\.slice\(-1200\)/);
  assert.match(bridgeSrc, /远端服务可能高负载无响应或端口尚未就绪/);
  assert.doesNotMatch(bridgeSrc, /bound = await bindOnce\(0\)/);
  assert.match(bridgeSrc, /tun\.remoteOk !== true && realMissingInstall/);

  const proxySrc = fs.readFileSync(path.join(root, 'integrations/cloudcli/cloudcli-quota-proxy.js'), 'utf8');
  assert.match(proxySrc, /closeAllConnections/);
  assert.match(proxySrc, /closeIdleConnections/);

  const envSrc = fs.readFileSync(path.join(root, 'server/env-desktop.js'), 'utf8');
  assert.match(envSrc, /_http_probe_ok/);
  assert.match(envSrc, /\/api\/auth\/status/);
  assert.match(envSrc, /for path in \("\/api\/auth\/status", "\/"\)/);

  const chatsMount = require('../server/claude-chats-mount');
  const mountSh = chatsMount.buildRemoteMountScript({
    sftpPort: 18770,
    clientKeyB64: Buffer.from('x').toString('base64'),
  });
  const healthSh = chatsMount.buildRemoteHealthScript();
  assert.match(mountSh, /fusermount -uz/);
  assert.match(mountSh, /\/proc\/self\/mountinfo/);
  assert.match(mountSh, /_probe_mount_2s/);
  assert.doesNotMatch(mountSh, /findmnt -T/);
  assert.doesNotMatch(mountSh, /timeout 2 stat/);
  assert.doesNotMatch(mountSh, /mountpoint -q/);
  assert.match(healthSh, /fusermount -uz/);
  assert.match(healthSh, /\/proc\/self\/mountinfo/);
  assert.match(healthSh, /_probe_mount_2s/);
  assert.doesNotMatch(healthSh, /findmnt -T/);
  assert.doesNotMatch(healthSh, /timeout 2 stat/);
  assert.doesNotMatch(healthSh, /mountpoint -q/);

  const serverSrcRound4 = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
  assert.match(serverSrcRound4, /bootAutoEnsureChatsMount/);
  assert.match(serverSrcRound4, /skipRemoteDf/);
  assert.match(serverSrcRound4, /LOCAL_PORT_3001_OCCUPIED/);
  assert.match(bridgeSrc, /local_3001_occupied_fast_fail/);
  assert.match(bridgeSrc, /ensureReady:early-3001/);

  // redactEnsureEvidence keeps the newest tail, not the ancient head.
  assert.equal(typeof bridge.redactEnsureEvidence, 'function');
  const head = 'HEAD_MARKER_' + 'A'.repeat(800);
  const tail = 'TAIL_MARKER_' + 'Z'.repeat(800);
  const redacted = bridge.redactEnsureEvidence(head + '\n' + tail);
  assert.match(redacted, /TAIL_MARKER_/);
  assert.doesNotMatch(redacted, /HEAD_MARKER_/);

  // attachEnsureDiagnostics joins error + remoteNote + logTail into evidence.
  const attached = bridge.attachEnsureDiagnostics({
    ok: false,
    error: 'ERR_PART_UNIQUE',
    remoteNote: 'NOTE_PART_UNIQUE',
    logTail: 'TAIL_PART_UNIQUE',
  }, { remotePortDown: true });
  assert.match(attached.evidence, /ERR_PART_UNIQUE/);
  assert.match(attached.evidence, /NOTE_PART_UNIQUE/);
  assert.match(attached.evidence, /TAIL_PART_UNIQUE/);
  assert.equal(attached.errorCode, 'REMOTE_PORT_NOT_LISTENING');

  assert.equal(typeof bridge.setLastEnsureDiag, 'function');
  assert.equal(typeof bridge.getLastEnsureDiag, 'function');
  assert.equal(typeof bridge.clearLastEnsureDiag, 'function');
  assert.equal(typeof bridge.freeLocalPort3001ForVpsTunnel, 'function');

  bridge.clearLastEnsureDiag();
  bridge.setLastEnsureDiag({
    errorCode: 'LOCAL_PORT_3001_OCCUPIED',
    reason: 'test',
    fixSteps: ['a'],
    evidence: 'pid=9 name=X',
  });
  const d = bridge.getLastEnsureDiag();
  assert.equal(d.errorCode, 'LOCAL_PORT_3001_OCCUPIED');
  assert.match(d.evidence, /pid=9/);
  bridge.clearLastEnsureDiag();
  assert.equal(bridge.getLastEnsureDiag(), null);

  console.log('bridge-internals-surface: ok');
}

function testExports() {
  assert.equal(typeof bridge.classifyCloudcliEnsureFailure, 'function');
  assert.equal(typeof bridge.startCloudcliTunnelWatchdog, 'function');
  assert.equal(typeof bridge.stopCloudcliTunnelWatchdog, 'function');
  console.log('cloudcli-bridge exports: ok');
}

function findEphemeralPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.once('error', reject);
    s.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = s.address();
      const p = addr && typeof addr === 'object' ? addr.port : 0;
      s.close(() => resolve(p));
    });
  });
}

/** Keep-alive client must not block re-listen after close() + closeAllConnections. */
async function testQuotaProxyCloseReleasesPort() {
  const listenPort = await findEphemeralPort();
  assert.ok(listenPort > 0);

  const proxy = createCloudCliQuotaProxy({
    upstreamHost: '127.0.0.1',
    upstreamPort: 9, // unused — we only probe listen/close
    listenPort,
    bindHost: '127.0.0.1',
    getClaudeUsage: async () => ({ ok: true }),
  });
  await proxy.ready;

  // Hold an HTTP keep-alive connection so server.close() alone would stall port release.
  const kept = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: listenPort,
      path: '/__takt/claude-usage',
      method: 'GET',
      agent: new http.Agent({ keepAlive: true, maxSockets: 1 }),
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ req, agent: req.agent, socket: res.socket }));
    });
    req.on('error', reject);
    req.end();
  });

  await proxy.close();

  // Port must be reusable immediately (or within a brief retry) without waiting for agent GC.
  let rebound = false;
  let lastErr = null;
  for (let i = 0; i < 8; i++) {
    try {
      await new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen({ host: '127.0.0.1', port: listenPort, exclusive: true }, () => {
          s.close(() => resolve());
        });
      });
      rebound = true;
      break;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try { kept.agent && kept.agent.destroy(); } catch { /* ignore */ }
  assert.equal(rebound, true, 'quota proxy close must release listen port under keep-alive: ' + (lastErr && lastErr.message));
  console.log('quotaProxyCloseReleasesPort: ok');
}

async function main() {
  testClassifySevenCodes();
  testDocktermRemovedFromPublicSurface();
  testBridgeInternalsSurface();
  testExports();
  await testQuotaProxyCloseReleasesPort();
  console.log('cloudcli-ensure-diag: all ok');
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
