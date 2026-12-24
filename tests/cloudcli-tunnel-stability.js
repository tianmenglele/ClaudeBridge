'use strict';
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const {
  createCloudCliQuotaProxy,
  injectBeforeBodyClose,
  canLaunchOnHost,
} = require('../integrations/cloudcli/cloudcli-quota-proxy');
const bridge = require('../integrations/cloudcli/cloudcli-bridge');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function httpGet(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1',
      port,
      path: urlPath,
      headers: Object.assign({ Host: '127.0.0.1:' + port }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        clearTimeout(timer);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('http timeout ' + urlPath));
    }, 3000);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function openWebSocket(port) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/ws',
      timeout: 3000,
      headers: {
        Host: '127.0.0.1:' + port,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
      },
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('websocket upgrade timeout'));
    }, 3000);
    req.on('upgrade', (res, socket, head) => {
      clearTimeout(timer);
      resolve({ res, socket, head: head || Buffer.alloc(0) });
    });
    req.on('response', (res) => {
      clearTimeout(timer);
      reject(new Error('websocket got HTTP ' + res.statusCode));
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 800);
    try {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch { /* ignore */ }
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function readFor(socket, ms) {
  return new Promise((resolve) => {
    const chunks = [];
    const onData = (c) => chunks.push(c);
    socket.on('data', onData);
    setTimeout(() => {
      socket.removeListener('data', onData);
      resolve(Buffer.concat(chunks).toString('utf8'));
    }, ms);
  });
}

function makeUpstream(name) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host || '' });
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(name);
  });
  server.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, host: req.headers.host || '', upgrade: true });
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n' + name
    );
  });
  server.seen = seen;
  return server;
}

async function testUpstreamHotSwapAndHealth() {
  const up1 = makeUpstream('ONE');
  const up2 = makeUpstream('TWO');
  const port1 = await listen(up1);
  const port2 = await listen(up2);
  const listenPort = await freePort();
  const proxy = createCloudCliQuotaProxy({
    upstreamPort: port1,
    listenPort,
    getClaudeUsage: async () => ({ ok: true }),
    getBridgeHealth: () => ({
      ok: true,
      at: '2026-12-02T00:00:00.000Z',
      mode: 'vps-tunnel',
      tunnel: { alive: true, publicPort: listenPort },
      mcp: { tunnelAlive: false },
      chats: { activeCount: 0 },
    }),
  });
  await proxy.ready;
  const bound = proxy.server.address();
  try {
    const first = await httpGet(listenPort, '/');
    assert.strictEqual(first.status, 200);
    assert.strictEqual(first.body, 'ONE');
    const ws1 = await openWebSocket(listenPort);
    const text1 = ws1.head.toString('utf8') + await readFor(ws1.socket, 200);
    assert.ok(text1.includes('ONE'), 'first websocket reaches the original upstream');

    proxy.setUpstreamPort(port2);
    assert.strictEqual(proxy.getUpstreamPort(), port2);
    assert.strictEqual(proxy.server.listening, true);
    assert.strictEqual(proxy.server.address().port, bound.port);
    assert.strictEqual(ws1.socket.destroyed, false, 'existing websocket stays open');

    const second = await httpGet(listenPort, '/');
    assert.strictEqual(second.body, 'TWO');
    assert.ok(up2.seen.some((row) => row.host === '127.0.0.1:' + port2 && !row.upgrade));
    const ws2 = await openWebSocket(listenPort);
    const text2 = ws2.head.toString('utf8') + await readFor(ws2.socket, 300);
    assert.ok(text2.includes('TWO'), 'new websocket follows the hot-swapped upstream');
    assert.ok(up2.seen.some((row) => row.upgrade && row.host === '127.0.0.1:' + port2));
    ws2.socket.destroy();
    ws1.socket.destroy();

    assert.throws(() => proxy.setUpstreamPort(0), /invalid port/);
    assert.throws(() => proxy.setUpstreamPort(1.5), /invalid port/);
    assert.throws(() => proxy.setUpstreamPort(65536), /invalid port/);
    assert.strictEqual(proxy.getUpstreamPort(), port2);
    assert.strictEqual(proxy.server.listening, true);

    const health = await httpGet(listenPort, '/__takt/bridge-health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(String(health.headers['cache-control']), 'no-store');
    const healthJson = JSON.parse(health.body);
    assert.strictEqual(healthJson.ok, true);
    assert.strictEqual(healthJson.mode, 'vps-tunnel');
    assert.strictEqual(healthJson.tunnel.alive, true);
    assert.ok(!up1.seen.some((row) => String(row.url).includes('bridge-health')));
    assert.ok(!up2.seen.some((row) => String(row.url).includes('bridge-health')));

    const denied = await httpGet(listenPort, '/__takt/bridge-health', { Host: 'evil.example' });
    assert.strictEqual(denied.status, 403);
    assert.strictEqual(canLaunchOnHost({
      socket: { remoteAddress: '8.8.8.8' },
      headers: { host: '127.0.0.1' },
    }), false);
  } finally {
    try { await proxy.close(); } catch { /* ignore */ }
    await closeServer(up1);
    await closeServer(up2);
  }

  const plainPort = await freePort();
  const plain = createCloudCliQuotaProxy({
    upstreamPort: port1,
    listenPort: plainPort,
    getClaudeUsage: async () => ({ ok: true }),
  });
  const again = makeUpstream('PLAIN');
  const againPort = await listen(again);
  plain.setUpstreamPort(againPort);
  await plain.ready;
  try {
    const fallback = await httpGet(plainPort, '/__takt/bridge-health');
    assert.strictEqual(fallback.status, 200);
    const body = JSON.parse(fallback.body);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.mode, 'unknown');
    assert.deepStrictEqual(body.tunnel, {});
    assert.deepStrictEqual(body.mcp, {});
    assert.deepStrictEqual(body.chats, {});
  } finally {
    try { await plain.close(); } catch { /* ignore */ }
    await closeServer(again);
  }
}

function testWsHookInjection() {
  const html = injectBeforeBodyClose('<html><body><h1>hi</h1></body></html>');
  const think = html.indexOf('takt-show-thinking');
  const hook = html.indexOf('<script id=takt-ws-hook>');
  const defer = html.indexOf("/__takt/quota-widget.js");
  assert.ok(think >= 0 && hook > think && defer > hook, 'hook sits after show-thinking and before defer scripts');
  const match = html.match(/<script id=takt-ws-hook>([\s\S]*?)<\/script>/);
  assert.ok(match, 'hook script is present');
  const source = match[1];
  assert.doesNotMatch(source, /\b(?:const|let|class)\b|=>|\basync\b|\bawait\b|\?\./);
  const script = new vm.Script(source, { filename: 'takt-ws-hook.js' });
  assert.ok(script);

  function Native(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this._ls = {};
  }
  Native.CONNECTING = 0;
  Native.OPEN = 1;
  Native.CLOSING = 2;
  Native.CLOSED = 3;
  Native.prototype.addEventListener = function addListener(type, fn) {
    (this._ls[type] || (this._ls[type] = [])).push(fn);
  };
  Native.prototype.emit = function emit(type, ev) {
    (this._ls[type] || []).forEach((fn) => fn(ev));
  };
  const sandbox = {
    window: {
      WebSocket: Native,
      events: [],
      dispatchEvent(ev) { this.events.push(ev); },
    },
    CustomEvent: function CustomEvent(type, init) {
      this.type = type;
      this.detail = init && init.detail;
    },
  };
  vm.runInNewContext(source, sandbox, { filename: 'takt-ws-hook.js' });
  const WS = sandbox.window.WebSocket;
  assert.strictEqual(WS.CONNECTING, 0);
  assert.strictEqual(WS.OPEN, 1);
  assert.strictEqual(WS.CLOSING, 2);
  assert.strictEqual(WS.CLOSED, 3);
  assert.strictEqual(WS.prototype, Native.prototype);
  const sock = new WS('ws://127.0.0.1/session', 'json');
  assert.strictEqual(sock.url, 'ws://127.0.0.1/session');
  assert.strictEqual(sock.protocols, 'json');
  assert.strictEqual(sandbox.window.__taktWsState.state, 'connecting');
  sock.emit('open', {});
  assert.strictEqual(sandbox.window.__taktWsState.state, 'open');
  assert.strictEqual(sandbox.window.__taktWsState.openCount, 1);
  sock.emit('message', { data: JSON.stringify({ type: 'claude-response', sessionId: 'abc' }) });
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.status, 'working');
  sock.emit('message', {
    data: JSON.stringify({
      type: 'content_block_start',
      sessionId: 'abc',
      content_block: { type: 'tool_use', name: 'Bash' },
    }),
  });
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.status, 'tool');
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.toolName, 'Bash');
  sock.emit('message', { data: JSON.stringify({ type: 'tool_result', sessionId: 'abc' }) });
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.status, 'working');
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.toolName, '');
  sock.emit('message', { data: JSON.stringify({ type: 'claude-error', sessionId: 'abc' }) });
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.status, 'error');
  sock.emit('message', { data: JSON.stringify({ type: 'claude-complete', session_id: 'abc' }) });
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.status, 'idle');
  sock.emit('message', { data: 'x'.repeat(512000) });
  assert.strictEqual(sandbox.window.__taktWsState.sessionActivity.abc.status, 'idle');
  sock.emit('message', { data: { type: 'claude-response' } });
  sock.emit('close', { code: 1006 });
  assert.strictEqual(sandbox.window.__taktWsState.state, 'closed');
  assert.strictEqual(sandbox.window.__taktWsState.lastCloseCode, 1006);
  assert.strictEqual(sandbox.window.__taktWsState.closeCount, 1);
  const kinds = sandbox.window.events.map((ev) => ev.type);
  assert.ok(kinds.includes('takt:ws-state'));
  sock.emit('error', {});
  assert.strictEqual(sandbox.window.__taktWsState.state, 'error');
}

async function testWatchdogHysteresis() {
  const cfg = bridge._testWatchdogConfig();
  assert.ok(cfg.probeTimeoutMs >= 3000);
  assert.strictEqual(cfg.failThreshold, 3);
  assert.strictEqual(cfg.retryFailMs, 3000);
  assert.strictEqual(cfg.pollOkMs, 12000);
  let ensureCalls = 0;
  let probeCalls = 0;
  let sawTimeout = 0;
  bridge._testSetEnsureReady(async () => {
    ensureCalls += 1;
    assert.strictEqual(bridge.getBridgeHealth().tunnel.reconnecting, true);
    return { ok: true };
  });
  bridge._testSetWatchdogProbe((url, timeoutMs) => {
    probeCalls += 1;
    sawTimeout = timeoutMs;
    assert.ok(timeoutMs >= 3000);
    assert.match(String(url), /\/health$/);
    return { up: false };
  });
  bridge._testArmWatchdog({ childAlive: true, proxyListening: true, port: 3001, reset: true });
  try {
    await bridge._testRunWatchdogTick();
    bridge._testClearWatchdogTimer();
    assert.strictEqual(ensureCalls, 0);
    assert.strictEqual(bridge._testWatchdogSnapshot().consecutiveFails, 1);

    await bridge._testRunWatchdogTick();
    bridge._testClearWatchdogTimer();
    assert.strictEqual(ensureCalls, 0);
    assert.strictEqual(bridge._testWatchdogSnapshot().consecutiveFails, 2);
    assert.strictEqual(bridge._testWatchdogSnapshot().backoffMs, 3000);

    await bridge._testRunWatchdogTick();
    bridge._testClearWatchdogTimer();
    assert.strictEqual(ensureCalls, 1, 'third consecutive timeout reconnects');
    assert.strictEqual(bridge._testWatchdogSnapshot().consecutiveFails, 0);
    assert.strictEqual(bridge._testWatchdogSnapshot().reconnectCount, 1);
    assert.strictEqual(bridge.getBridgeHealth().tunnel.reconnecting, false);

    bridge._testSetWatchdogProbe(() => {
      probeCalls += 1;
      return { up: false };
    });
    await bridge._testRunWatchdogTick();
    bridge._testClearWatchdogTimer();
    assert.strictEqual(bridge._testWatchdogSnapshot().consecutiveFails, 1);
    const callsAfterOneFail = ensureCalls;
    bridge._testSetWatchdogProbe(() => {
      probeCalls += 1;
      return { up: true };
    });
    await bridge._testRunWatchdogTick();
    bridge._testClearWatchdogTimer();
    assert.strictEqual(bridge._testWatchdogSnapshot().consecutiveFails, 0);
    assert.strictEqual(ensureCalls, callsAfterOneFail, 'one success resets without reconnect');
    assert.strictEqual(bridge._testWatchdogSnapshot().backoffMs, 12000);
    assert.ok(sawTimeout >= 3000);

    const probesBeforeDead = probeCalls;
    bridge._testArmWatchdog({ childAlive: false, proxyListening: true, port: 3001 });
    await bridge._testRunWatchdogTick();
    bridge._testClearWatchdogTimer();
    assert.strictEqual(probeCalls, probesBeforeDead, 'a dead tunnel does not wait for three probes');
    assert.strictEqual(ensureCalls, callsAfterOneFail + 1);
  } finally {
    bridge._testShutdownWatchdog();
  }
}

function testChatsAndForwardBackoff() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'integrations', 'cloudcli', 'cloudcli-bridge.js'), 'utf8');
  const hotStart = src.indexOf('async function hotSwapCloudcliUpstream');
  const hotEnd = src.indexOf('async function startTunnel');
  const hot = src.slice(hotStart, hotEnd);
  assert.ok(hotStart >= 0 && hotEnd > hotStart);
  assert.match(hot, /setUpstreamPort\(newRawPort\)/);
  assert.doesNotMatch(hot, /stopQuotaProxyAsync/);
  assert.doesNotMatch(hot, /freeLocalPort3001ForVpsTunnel/);
  assert.match(src, /await stopQuotaProxyAsync\(\)/);
  assert.match(src, /await sleep\(MCP_FORWARD_RETRY_MS\)/);
  assert.doesNotMatch(src, /await sleep\(1200\)/);
  assert.match(src, /CHATS_SAFETY_MS = 45000/);
  assert.match(src, /chatsSafetyTimer\.unref\(\)/);
  assert.match(src, /remote port forwarding failed for listen port/);

  const cfg = bridge._testWatchdogConfig();
  assert.strictEqual(cfg.mcpForwardRetryMs, 3000);
  assert.ok(bridge._testBumpMcpBackoff(1500, true) >= cfg.mcpForwardBackoffFloorMs);
  assert.ok(bridge._testBumpMcpBackoff(15000, true) <= cfg.mcpForwardBackoffCapMs);
  assert.strictEqual(bridge._testBumpMcpBackoff(15000, true), 20000);
  assert.strictEqual(bridge._testBumpMcpBackoff(1500, false), 3000);
  assert.strictEqual(bridge._testBumpMcpBackoff(8000, false), 15000);

  const steps = [];
  let snap = bridge._testSeedChatsExit({ node: { id: 'node-1' }, port: 18770, backoffMs: 2000 });
  steps.push(snap.delay);
  snap = bridge._testSeedChatsExit({ node: { id: 'node-1' }, port: 18770 });
  steps.push(snap.delay);
  snap = bridge._testSeedChatsExit({ node: { id: 'node-1' }, port: 18770 });
  steps.push(snap.delay);
  snap = bridge._testSeedChatsExit({ node: { id: 'node-1' }, port: 18770 });
  steps.push(snap.delay);
  snap = bridge._testSeedChatsExit({ node: { id: 'node-1' }, port: 18770 });
  steps.push(snap.delay);
  assert.deepStrictEqual(steps, [2000, 4000, 8000, 20000, 20000]);
  assert.strictEqual(bridge._testStopChatsForTest('node-1').wanted, false);

  const logPath = path.join(os.tmpdir(), 'chats-forward-failed-test.log');
  fs.writeFileSync(logPath, 'noise\nremote port forwarding failed for listen port 18770: Address already in use\n');
  const failed = bridge._testSeedChatsExit({
    node: { id: 'node-ff' },
    port: 18770,
    backoffMs: 2000,
    logPath,
  });
  assert.strictEqual(failed.delay, 6000, 'forwardFailed first wait skips to 6s');
  assert.strictEqual(failed.timer, true);
  const stopped = bridge._testStopChatsForTest('node-ff');
  assert.strictEqual(stopped.wanted, false);
  try { fs.unlinkSync(logPath); } catch { /* ignore */ }
}

async function testMcpForwardClearAndHalfOpenHeal() {
  const ffLog = path.join(os.tmpdir(), 'takt-mcp-ff-test-' + process.pid + '.log');
  let freeCalls = 0;
  let spawnAttempt = 0;
  bridge._testResetMcpHealth();
  bridge._testSetRemoteFreePort(async (_conn, port) => {
    freeCalls += 1;
    assert.strictEqual(port, 18765);
    return { ok: true };
  });
  try {
    // (a) forwardFailed 时必须在重试前清理 VPS 远端残留监听端口
    const r = await bridge.ensureMcpReverseTunnel({
      connection: { host: '127.0.0.1', user: 'dev', port: 22 },
      mcpPort: 18765,
      forceRestart: true,
      enableReconnect: false,
      spawnReverseTunnel: async () => {
        spawnAttempt += 1;
        if (spawnAttempt === 1) {
          fs.writeFileSync(ffLog, 'Error: remote port forwarding failed for listen port 18765\n');
          return {
            logPath: ffLog,
            child: { pid: 2147483101, killed: false, exitCode: 255, on() {}, kill() { this.killed = true; }, unref() {} },
          };
        }
        return {
          logPath: ffLog,
          child: { pid: 2147483102, killed: false, exitCode: null, on() {}, kill() { this.killed = true; }, unref() {} },
        };
      },
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(spawnAttempt, 2);
    assert.strictEqual(freeCalls, 1, 'forwardFailed retries must free remote port first');

    // (b) 半开隧道场景：本机 PID 活 + 本机健康，但远端探活连续 2 次失败 → 自动清远端端口并重连
    bridge._testResetMcpHealth();
    let healFreeCalls = 0;
    let healSpawnCalls = 0;
    bridge._testSetRemoteFreePort(async (_conn, port) => {
      healFreeCalls += 1;
      assert.strictEqual(port, 18765);
      return { ok: true };
    });
    bridge._testSetMcpLocalProbe(async () => ({ ok: true, ms: 9 }));
    bridge._testSetMcpRemoteProbe(async () => ({ ok: false, ms: 420, error: 'timeout' }));
    bridge._testSetMcpSpawnReverse(async () => {
      healSpawnCalls += 1;
      return {
        logPath: ffLog,
        child: { pid: 2147483103, killed: false, exitCode: null, on() {}, kill() { this.killed = true; }, unref() {} },
      };
    });
    bridge._testArmMcpHealth({ childAlive: true, reset: true, mcpPort: 18765 });

    const t1 = await bridge._testRunMcpHealthTick({ forceRemote: true });
    assert.strictEqual(t1.localHealthy, true);
    assert.strictEqual(bridge._testMcpHealthSnapshot().remoteConsecutiveFails, 1);
    assert.strictEqual(healFreeCalls, 0, 'single remote fail does not flap immediately');

    await bridge._testRunMcpHealthTick({ forceRemote: true });
    assert.strictEqual(healFreeCalls, 1, 'second consecutive remote fail clears remote port');
    assert.strictEqual(healSpawnCalls, 1, 'second consecutive remote fail respawns MCP tunnel');
    const h = bridge.getBridgeHealth();
    assert.strictEqual(h.mcp.tunnelAlive, true);
    assert.strictEqual(h.mcp.localHealthy, true);
    assert.strictEqual(h.mcp.remoteHealthy, true);
    assert.ok(h.mcp.reconnectCount >= 1);

    // (c) ensureMcpTunnelReady: 半开自愈 + 并发单飞 + 命中快缓存 + 秒级保活参数检查
    bridge._testResetMcpHealth();
    let readyFreeCalls = 0;
    let readySpawnCalls = 0;
    let readyAliveArgs = null;
    let remoteCallIdx = 0;
    bridge._testSetRemoteFreePort(async () => {
      readyFreeCalls += 1;
      return { ok: true };
    });
    bridge._testSetMcpLocalProbe(async () => ({ ok: true, ms: 4 }));
    bridge._testSetMcpRemoteProbe(async () => {
      remoteCallIdx += 1;
      // 首次（半开检查）失败，重启后探活成功
      return remoteCallIdx === 1 ? { ok: false, ms: 300, error: 'timeout' } : { ok: true, ms: 25 };
    });
    bridge._testSetMcpSpawnReverse(async (spOpts) => {
      readySpawnCalls += 1;
      readyAliveArgs = {
        interval: spOpts && spOpts.serverAliveInterval,
        count: spOpts && spOpts.serverAliveCountMax,
      };
      return {
        logPath: ffLog,
        child: { pid: 2147483104, killed: false, exitCode: null, on() {}, kill() { this.killed = true; }, unref() {} },
      };
    });
    bridge._testArmMcpHealth({ childAlive: true, reset: true, mcpPort: 18765 });
    const [rReady1, rReady2] = await Promise.all([
      bridge.ensureMcpTunnelReady({ connection: { host: 'vps.example', authMethod: 'key', user: 'u' }, mcpPort: 18765 }),
      bridge.ensureMcpTunnelReady({ connection: { host: 'vps.example', authMethod: 'key', user: 'u' }, mcpPort: 18765 }),
    ]);
    assert.strictEqual(rReady1.ok, true);
    assert.strictEqual(rReady1.healed, true);
    assert.strictEqual(rReady2.ok, true);
    assert.strictEqual(readyFreeCalls, 1, 'concurrent ensureMcpTunnelReady must deduplicate single-flight');
    assert.strictEqual(readySpawnCalls, 1, 'concurrent ensureMcpTunnelReady must spawn once');
    assert.deepStrictEqual(readyAliveArgs, { interval: 10, count: 2 }, 'MCP tunnel uses 10s x 2 fast keepalive');

    const rCached = await bridge.ensureMcpTunnelReady({ connection: { host: 'vps.example', authMethod: 'key', user: 'u' }, mcpPort: 18765 });
    assert.strictEqual(rCached.ok, true);
    assert.strictEqual(rCached.cached, true);
    assert.strictEqual(readySpawnCalls, 1, 'cached fast hit must not respawn');

    // (d) fast=true 隧道存活但缓存失效时：立即放行并在后台异步触发远端探活
    bridge._testResetMcpHealth();
    let bgRemoteCalls = 0;
    let resolveBgRemote;
    const bgRemoteDone = new Promise((res) => { resolveBgRemote = res; });
    bridge._testSetMcpLocalProbe(async () => ({ ok: true, ms: 2 }));
    bridge._testSetMcpRemoteProbe(async () => {
      bgRemoteCalls += 1;
      await new Promise((r) => setTimeout(r, 80));
      resolveBgRemote();
      return { ok: true, ms: 80 };
    });
    bridge._testArmMcpHealth({ childAlive: true, reset: true, mcpPort: 18765 });
    const tFast0 = Date.now();
    const rFast = await bridge.ensureMcpTunnelReady({ connection: { host: 'vps.example', authMethod: 'key', user: 'u' }, mcpPort: 18765, fast: true });
    const fastElapsed = Date.now() - tFast0;
    assert.strictEqual(rFast.ok, true);
    assert.strictEqual(rFast.fast, true);
    assert.ok(fastElapsed < 50, `fast mode must return before 80ms remote probe (got ${fastElapsed}ms)`);
    await bgRemoteDone;
    assert.ok(bgRemoteCalls >= 1, 'fast mode must trigger background remote probe');
  } finally {
    bridge._testResetMcpHealth();
    try { fs.unlinkSync(ffLog); } catch { /* ignore */ }
  }
}

async function main() {
  await testUpstreamHotSwapAndHealth();
  testWsHookInjection();
  await testWatchdogHysteresis();
  testChatsAndForwardBackoff();
  await testMcpForwardClearAndHalfOpenHeal();
  for (const h of process._getActiveHandles()) {
    const name = h && h.constructor && h.constructor.name;
    if (name === 'Server') {
      try { if (typeof h.closeAllConnections === 'function') h.closeAllConnections(); } catch { /* ignore */ }
      try { h.close(); } catch { /* ignore */ }
    } else if (name === 'Socket' || name === 'TCP') {
      const fd = typeof h.fd === 'number' ? h.fd : (h._handle && h._handle.fd);
      if (fd === 0 || fd === 1 || fd === 2) continue;
      try { h.destroy(); } catch { /* ignore */ }
    }
  }
  console.log('cloudcli-tunnel-stability: ok');
}

main().catch((err) => {
  console.error(err);
  try { bridge._testShutdownWatchdog(); } catch { /* ignore */ }
  process.exit(1);
});
