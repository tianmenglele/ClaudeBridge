'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const PROXY_SCRIPT = path.resolve(__dirname, '..', 'mcp-server', 'lazy-mcp-stdio-proxy.js');

function writeMockServer(dir) {
  const counterFile = path.join(dir, 'spawns.log');
  const scriptFile = path.join(dir, 'mock-mcp.js');
  const code = [
    "'use strict';",
    "const fs = require('node:fs');",
    `const counterFile = ${JSON.stringify(counterFile)};`,
    "fs.appendFileSync(counterFile, process.pid + '\\n', 'utf8');",
    "let initSeen = false;",
    "let initDoneCount = 0;",
    "let slowToolTimer = null;",
    "let buf = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => {",
    "  buf += chunk;",
    "  let idx;",
    "  while ((idx = buf.indexOf('\\n')) >= 0) {",
    "    const line = buf.slice(0, idx).replace(/\\r$/, '');",
    "    buf = buf.slice(idx + 1);",
    "    if (!line.trim()) continue;",
    "    const msg = JSON.parse(line);",
    "    if (msg.id !== undefined && !msg.method) {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/client_reply_ok', params: { gotClientReply: msg.result || null } }) + '\\n');",
    "      continue;",
    "    }",
    "    if (msg.method === 'initialize') {",
    "      initSeen = true;",
    "      setTimeout(() => {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'mock-mcp', version: '1.2.3' } } }) + '\\n');",
    "      }, 40);",
    "    } else if (msg.method === 'notifications/initialized') {",
    "      initDoneCount += 1;",
    "    } else if (msg.method === 'notifications/cancelled') {",
    "      if (slowToolTimer) { clearTimeout(slowToolTimer); slowToolTimer = null; }",
    "    } else if (msg.method === 'tools/list') {",
    "      const cursor = msg.params && msg.params.cursor;",
    "      if (!cursor) {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', description: 'Echo input', inputSchema: { type: 'object' } }], nextCursor: 'p2' } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo2', description: 'Echo page 2', inputSchema: { type: 'object' } }] } }) + '\\n');",
    "      }",
    "    } else if (msg.method === 'resources/list') {",
    "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [{ uri: 'mem://a', name: 'A' }] } }) + '\\n');",
    "    } else if (msg.method === 'tools/call') {",
    "      const tName = msg.params && msg.params.name;",
    "      if (tName === 'ask_client') {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'roots/list', params: {} }) + '\\n');",
    "        setTimeout(() => {",
    "          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'asked' }] } }) + '\\n');",
    "        }, 60);",
    "      } else if (tName === 'slow') {",
    "        slowToolTimer = setTimeout(() => {",
    "          slowToolTimer = null;",
    "          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'slow-done' }] } }) + '\\n');",
    "        }, 2000);",
    "      } else if (tName === 'notify_changed') {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\\n');",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'changed' }] } }) + '\\n');",
    "      } else if (tName === 'notify_res_changed') {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' }) + '\\n');",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'res-changed' }] } }) + '\\n');",
    "      } else {",
    "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pid=' + process.pid + ':init=' + initSeen + ':initDone=' + initDoneCount + ':arg=' + ((msg.params && msg.params.arguments && msg.params.arguments.msg) || '') }] } }) + '\\n');",
    "      }",
    "    }",
    "  }",
    "});",
    "process.stdin.on('end', () => process.exit(0));",
  ].join('\n');
  fs.writeFileSync(scriptFile, code, 'utf8');
  return { scriptFile, counterFile };
}

function readSpawnPids(counterFile) {
  if (!fs.existsSync(counterFile)) return [];
  return fs.readFileSync(counterFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function createRpcClient(child) {
  let nextId = 1;
  let buf = '';
  const pending = new Map();
  const events = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg && msg.method && msg.id !== undefined) {
        events.push(msg);
        // Reply to server-initiated request
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: 'file:///ws' }] } }) + '\n');
        continue;
      }
      if (msg && msg.method && msg.id === undefined) {
        events.push(msg);
        continue;
      }
      if (msg && msg.id === 9001 && msg.result) {
        events.push(msg);
        continue;
      }
      if (msg && msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || 'rpc error'));
        else p.resolve(msg.result);
      }
    }
  });
  return {
    events,
    call(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('timeout on ' + method));
        }, 10000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\r\n');
      });
    },
    callWithId(id, method, params) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('timeout on ' + method));
        }, 10000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params) {
      const frame = { jsonrpc: '2.0', method };
      if (params !== undefined) frame.params = params;
      child.stdin.write(JSON.stringify(frame) + '\n');
    },
  };
}

async function waitFor(pred, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-lazy-mcp-'));
  try {
    const cacheDir = path.join(tmpDir, 'cache');
    const { scriptFile, counterFile } = writeMockServer(tmpDir);

    // 1. --warm-only populates cache and exits with no leftover process
    const warmRaw = execFileSync(process.execPath, [
      PROXY_SCRIPT,
      '--id', 'mock',
      '--cache-dir', cacheDir,
      '--warm-only',
      '--',
      process.execPath,
      scriptFile,
    ], { encoding: 'utf8', timeout: 10000 });
    const warmRes = JSON.parse(warmRaw.trim());
    assert.equal(warmRes.ok, true);
    assert.equal(warmRes.toolCount, 2, 'warm-only must follow nextCursor pagination');
    assert.equal(warmRes.resourceCount, 1);
    const warmPids = readSpawnPids(counterFile);
    assert.equal(warmPids.length, 1);
    await waitFor(() => !isPidAlive(warmPids[0]), 2000);
    assert.equal(isPidAlive(warmPids[0]), false, 'warm-only child must be stopped');

    // 1b. Line parser handles multi-byte UTF-8 split across Buffers and flush() without trailing newline
    const lazyMod = require(PROXY_SCRIPT);
    const gotLines = [];
    const utf8Parser = lazyMod.createLineParser((l) => gotLines.push(l));
    const fullUtf8 = Buffer.from('{"text":"中文测试"}\n{"tail":"末尾"}', 'utf8');
    utf8Parser.push(fullUtf8.subarray(0, 12));
    utf8Parser.push(fullUtf8.subarray(12));
    utf8Parser.flush();
    assert.deepEqual(gotLines, ['{"text":"中文测试"}', '{"tail":"末尾"}']);

    // 1c. Exported helper checks: computeFingerprint cwd, buildSpawnSpec, unwrapLazyCommand, isResponseMsg
    assert.equal(typeof lazyMod.killPidTreeSync, 'function');
    const fpBase = lazyMod.computeFingerprint(process.execPath, [scriptFile]);
    const fpEmptyCwd = lazyMod.computeFingerprint(process.execPath, [scriptFile], { cwd: '' });
    const fpWithCwd = lazyMod.computeFingerprint(process.execPath, [scriptFile], { cwd: tmpDir });
    assert.equal(fpBase, fpEmptyCwd, 'empty cwd must keep fingerprint identical to 2-arg call');
    assert.notEqual(fpBase, fpWithCwd, 'non-empty cwd must affect fingerprint');

    const plainSpec = lazyMod.buildSpawnSpec(process.execPath, [scriptFile]);
    assert.equal(plainSpec.command, process.execPath);
    assert.deepEqual(plainSpec.args, [scriptFile]);
    assert.deepEqual(plainSpec.spawnOptions, {});
    if (process.platform === 'win32') {
      const cmdSpec = lazyMod.buildSpawnSpec('C:\\Tools\\run.cmd', ['--flag']);
      assert.match(cmdSpec.command, /cmd\.exe$/i);
      assert.deepEqual(cmdSpec.args, ['/d', '/s', '/c', '"C:\\Tools\\run.cmd --flag"']);
      assert.deepEqual(cmdSpec.spawnOptions, { windowsVerbatimArguments: true });

      const spaceDir = path.join(tmpDir, 'dir with spaces');
      fs.mkdirSync(spaceDir, { recursive: true });
      const echoJs = path.join(spaceDir, 'echo-arg.js');
      fs.writeFileSync(echoJs, "console.log(JSON.stringify(process.argv.slice(2)));\n", 'utf8');
      const spaceCmd = path.join(spaceDir, 'run tool.cmd');
      fs.writeFileSync(spaceCmd, `@echo off\r\n"${process.execPath}" "%~dp0echo-arg.js" %*\r\n`, 'utf8');
      const realSpec = lazyMod.buildSpawnSpec(spaceCmd, ['hello & world', 'plain', 'a"b', '%OS%', 'a&b']);
      const realOut = execFileSync(realSpec.command, realSpec.args, {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        ...realSpec.spawnOptions,
      });
      assert.deepEqual(
        JSON.parse(realOut.trim()),
        ['hello & world', 'plain', 'a"b', '%OS%', 'a&b'],
        'Windows .cmd in spaced dir must preserve quotes, %OS% literal, and & without expansion or injection'
      );
      const injectFile = path.join(spaceDir, 'should_not_exist.txt');
      const injSpec = lazyMod.buildSpawnSpec(spaceCmd, ['a"b', '%OS%', `a&echo pwn>"${injectFile}"&b`]);
      const injOut = execFileSync(injSpec.command, injSpec.args, {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        ...injSpec.spawnOptions,
      });
      assert.equal(fs.existsSync(injectFile), false, 'Windows .cmd argument must not inject shell commands');
      assert.deepEqual(JSON.parse(injOut.trim()), ['a"b', '%OS%', `a&echo pwn>"${injectFile}"&b`]);
      assert.equal(typeof lazyMod.quoteCmdToken, 'function');
      const agyAuto = require('../server/agy-plugin-auto');
      assert.ok(agyAuto, 'agy-plugin-auto must load cleanly with exported quoteCmdToken');
    }

    // 1d. Pure-resource MCP warmup succeeds even when tools/list returns -32601
    const resOnlyScript = path.join(tmpDir, 'res-only-mcp.js');
    fs.writeFileSync(resOnlyScript, [
      "'use strict';",
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (c) => {",
      "  buf += c;",
      "  let idx;",
      "  while ((idx = buf.indexOf('\\n')) >= 0) {",
      "    const line = buf.slice(0, idx).trim();",
      "    buf = buf.slice(idx + 1);",
      "    if (!line) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { resources: {} }, serverInfo: { name: 'res-only', version: '1.0.0' } } }) + '\\n');",
      "    } else if (msg.method === 'tools/list') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');",
      "    } else if (msg.method === 'resources/list') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [{ uri: 'mem://only', name: 'Only' }] } }) + '\\n');",
      "    }",
      "  }",
      "});",
      "process.stdin.on('end', () => process.exit(0));",
    ].join('\n'), 'utf8');
    const resOnlyWarm = JSON.parse(execFileSync(process.execPath, [
      PROXY_SCRIPT,
      '--id', 'resonly',
      '--cache-dir', cacheDir,
      '--warm-only',
      '--',
      process.execPath,
      resOnlyScript,
    ], { encoding: 'utf8', timeout: 10000 }).trim());
    assert.equal(resOnlyWarm.ok, true);
    assert.equal(resOnlyWarm.toolCount, 0);
    assert.equal(resOnlyWarm.resourceCount, 1);

    const unwrapped = lazyMod.unwrapLazyCommand(process.execPath, [
      'C:\\app\\mcp-server\\lazy-mcp-stdio-proxy.js',
      '--id', 'demo',
      '--cache-dir', cacheDir,
      '--',
      'uvx', 'blender-mcp', '--fast',
    ]);
    assert.equal(unwrapped.unwrapped, true);
    assert.equal(unwrapped.command, 'uvx');
    assert.deepEqual(unwrapped.args, ['blender-mcp', '--fast']);
    const notWrapped = lazyMod.unwrapLazyCommand('node', ['other.js', '--', 'echo']);
    assert.equal(notWrapped.unwrapped, false);
    assert.equal(notWrapped.command, 'node');
    assert.deepEqual(notWrapped.args, ['other.js', '--', 'echo']);

    assert.equal(lazyMod.isResponseMsg({ jsonrpc: '2.0', id: 1, result: {} }), true);
    assert.equal(lazyMod.isResponseMsg({ jsonrpc: '2.0', id: 'x', error: { code: -1, message: 'err' } }), true);
    assert.equal(lazyMod.isResponseMsg({ jsonrpc: '2.0', id: 1, method: 'roots/list' }), false);
    assert.equal(lazyMod.isResponseMsg({ jsonrpc: '2.0', method: 'notifications/initialized' }), false);

    // Reset spawn counter for runtime lazy test
    fs.writeFileSync(counterFile, '', 'utf8');

    // 2. Start proxy with short idle-ms=400
    const proxy = spawn(process.execPath, [
      PROXY_SCRIPT,
      '--id', 'mock',
      '--cache-dir', cacheDir,
      '--idle-ms', '400',
      '--',
      process.execPath,
      scriptFile,
    ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

    const exitPromise = new Promise((resolve) => proxy.once('exit', (code) => resolve(code)));
    const client = createRpcClient(proxy);

    // 3. Cached server/discover miss + initialize + initialized + tools/list + ping -> 0 spawns, fast!
    const t0 = Date.now();
    let discoverRejected = false;
    try {
      await client.call('server/discover', { _meta: {} });
    } catch (err) {
      discoverRejected = /Method not found/i.test(String(err && err.message));
    }
    assert.equal(discoverRejected, true, 'server/discover must return -32601 without spawning');
    assert.equal(readSpawnPids(counterFile).length, 0, 'server/discover must spawn 0 children');
    const initRes = await client.call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0' },
    });
    client.notify('notifications/initialized');
    const pingRes = await client.call('ping', {});
    const listRes = await client.call('tools/list', {});
    const cachedMs = Date.now() - t0;

    assert.equal(initRes.serverInfo.name, 'mock-mcp');
    assert.deepEqual(pingRes, {});
    assert.equal(listRes.tools.length, 2);
    assert.equal(listRes.tools[0].name, 'echo');
    assert.equal(listRes.tools[1].name, 'echo2');
    assert.ok(cachedMs < 1000, 'cached handshake/list should be fast, got ' + cachedMs + 'ms');
    assert.equal(readSpawnPids(counterFile).length, 0, 'cached init/list must spawn 0 children');

    // 4. Concurrent cold-start tools/call -> single upstream spawn, single initialized, both succeed
    const [call1, call2] = await Promise.all([
      client.call('tools/call', { name: 'echo', arguments: { msg: 'one' } }),
      client.call('tools/call', { name: 'echo', arguments: { msg: 'two' } }),
    ]);
    const pidsAfter1 = readSpawnPids(counterFile);
    assert.equal(pidsAfter1.length, 1, 'concurrent cold start must spawn exactly 1 upstream');
    assert.equal(call1.content[0].text, 'pid=' + pidsAfter1[0] + ':init=true:initDone=1:arg=one');
    assert.equal(call2.content[0].text, 'pid=' + pidsAfter1[0] + ':init=true:initDone=1:arg=two');

    // 4b. Upstream-initiated request receives client response cleanly
    await client.call('tools/call', { name: 'ask_client', arguments: {} });
    const srvReplyOk = await waitFor(() => client.events.some((e) => e.method === 'notifications/client_reply_ok' && e.params && e.params.gotClientReply), 2000);
    assert.equal(srvReplyOk, true, 'client response to server-initiated request must reach upstream');

    // 4c. notifications/cancelled maps client requestId and cancels in-flight call
    const cancelProm = client.callWithId('cancel-me', 'tools/call', { name: 'slow', arguments: {} });
    setTimeout(() => client.notify('notifications/cancelled', { requestId: 'cancel-me' }), 40);
    let cancelledOk = false;
    try {
      await cancelProm;
    } catch (err) {
      cancelledOk = /cancel/i.test(String(err && err.message));
    }
    assert.equal(cancelledOk, true, 'notifications/cancelled must cancel pending request');

    // 4d. tools/list page request with cursor must NOT overwrite 2-tool cache
    const page1 = await client.call('tools/list', { cursor: 'p2' });
    assert.equal(page1.tools.length, 1);
    const cacheOnDisk = JSON.parse(fs.readFileSync(path.join(cacheDir, 'mock.json'), 'utf8'));
    assert.equal(cacheOnDisk.tools.length, 2, 'cursor-paged tools/list must not clobber full cache');

    // 6. Idle timeout kills upstream cleanly while proxy stays alive
    const killedOnIdle = await waitFor(() => !isPidAlive(pidsAfter1[0]), 3000);
    assert.equal(killedOnIdle, true, 'idle upstream should be terminated');
    assert.equal(proxy.exitCode, null, 'proxy must stay alive after idle kill');

    // 7. Next tools/call auto-respawns upstream (spawn #2)
    const call3 = await client.call('tools/call', { name: 'echo', arguments: { msg: 'three' } });
    const pidsAfter3 = readSpawnPids(counterFile);
    assert.equal(pidsAfter3.length, 2);
    assert.equal(call3.content[0].text, 'pid=' + pidsAfter3[1] + ':init=true:initDone=1:arg=three');

    // 7b. Per-list dirtyFlags: resources/list_changed stays dirty after tools/list refresh
    await client.call('tools/call', { name: 'notify_res_changed', arguments: {} });
    const sawResChanged = await waitFor(() => client.events.some((e) => e.method === 'notifications/resources/list_changed'), 2000);
    assert.equal(sawResChanged, true);
    await client.call('tools/list', { cursor: 'p2' });
    await client.call('tools/list', {});
    const deadBeforeResCheck = await waitFor(() => !isPidAlive(pidsAfter3[1]), 3000);
    assert.equal(deadBeforeResCheck, true, 'upstream should idle-exit before offline dirty resources check');
    const resAfterDirty = await client.call('resources/list', {});
    assert.equal(resAfterDirty.resources.length, 1);
    const pidsAfterResRefresh = readSpawnPids(counterFile);
    assert.equal(pidsAfterResRefresh.length, 3, 'refreshing tools/list must not clear dirty resources flag');

    // 7c. Client sends tools/list_changed -> marks cache dirty in memory AND on disk (stale.tools=true)
    await client.call('tools/call', { name: 'notify_changed', arguments: {} });
    const sawListChanged = await waitFor(() => client.events.some((e) => e.method === 'notifications/tools/list_changed'), 2000);
    assert.equal(sawListChanged, true);
    const cacheAfterDirty = await waitFor(() => {
      try {
        const c = JSON.parse(fs.readFileSync(path.join(cacheDir, 'mock.json'), 'utf8'));
        return Boolean(c.stale && c.stale.tools === true);
      } catch {
        return false;
      }
    }, 2000);
    assert.equal(cacheAfterDirty, true, 'notifications/tools/list_changed must persist stale.tools=true to disk cache');

    // 8. Client EOF cleanly stops both proxy and upstream
    proxy.stdin.end();
    const exitCode = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('proxy did not exit on EOF')), 4000)),
    ]);
    assert.equal(exitCode, 0);
    const deadAfterEof = await waitFor(() => !isPidAlive(pidsAfterResRefresh[2]), 2000);
    assert.equal(deadAfterEof, true, 'upstream child must exit after proxy stdin EOF');

    // 9. Cache poisoning guard: failed tools/list during refresh must preserve prior valid cache and keep stale flag
    const flakeyCacheDir = path.join(tmpDir, 'flakey-cache');
    const flakeyFlag = path.join(tmpDir, 'fail-tools.flag');
    const flakeyScript = path.join(tmpDir, 'flakey-mcp.js');
    fs.writeFileSync(flakeyScript, [
      "'use strict';",
      "const fs = require('node:fs');",
      `const failFlag = ${JSON.stringify(flakeyFlag)};`,
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (c) => {",
      "  buf += c;",
      "  let idx;",
      "  while ((idx = buf.indexOf('\\n')) >= 0) {",
      "    const line = buf.slice(0, idx).trim();",
      "    buf = buf.slice(idx + 1);",
      "    if (!line) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');",
      "    } else if (msg.method === 'tools/list') {",
      "      if (fs.existsSync(failFlag)) {",
      "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'temporary failure' } }) + '\\n');",
      "      } else {",
      "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'kept_tool', inputSchema: { type: 'object' } }] } }) + '\\n');",
      "      }",
      "    }",
      "  }",
      "});",
      "process.stdin.on('end', () => process.exit(0));",
    ].join('\n'), 'utf8');
    // Also verifies saveCacheSnapshot persists even without initRes.serverInfo
    const flakeyWarm = JSON.parse(execFileSync(process.execPath, [
      PROXY_SCRIPT, '--id', 'flakey', '--cache-dir', flakeyCacheDir, '--warm-only', '--', process.execPath, flakeyScript,
    ], { encoding: 'utf8', timeout: 10000 }).trim());
    assert.equal(flakeyWarm.ok, true);
    assert.equal(flakeyWarm.toolCount, 1, 'snapshot must save even when initRes omits serverInfo');
    const flakeyCachePath = path.join(flakeyCacheDir, 'flakey.json');
    const flakeySnap = JSON.parse(fs.readFileSync(flakeyCachePath, 'utf8'));
    flakeySnap.stale = { tools: true, resources: false, prompts: false };
    fs.writeFileSync(flakeyCachePath, JSON.stringify(flakeySnap), 'utf8');
    fs.writeFileSync(flakeyFlag, '1', 'utf8');
    const flakeyWarmFail = JSON.parse(execFileSync(process.execPath, [
      PROXY_SCRIPT, '--id', 'flakey', '--cache-dir', flakeyCacheDir, '--warm-only', '--', process.execPath, flakeyScript,
    ], { encoding: 'utf8', timeout: 10000 }).trim());
    assert.equal(flakeyWarmFail.ok, true);
    assert.equal(flakeyWarmFail.toolCount, 1, 'failed tools/list must preserve prior valid cached tools instead of overwriting with []');
    const afterFailSnap = JSON.parse(fs.readFileSync(flakeyCachePath, 'utf8'));
    assert.equal(afterFailSnap.stale.tools, true, 'failed refresh must not clear stale.tools flag');

    console.log('lazy-mcp-stdio-proxy: ok (cachedMs=' + cachedMs + ')');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
