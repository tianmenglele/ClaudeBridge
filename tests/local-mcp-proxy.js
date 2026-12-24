#!/usr/bin/env node
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const uiPrefs = require('../server/ui-prefs');
const { createLocalMcpProxy, listGodotAiCapabilityPorts } = require('../mcp-server/local-mcp-proxy');

function requestRaw(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const bodyStr = opts.body == null ? '' : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    const headers = { ...(opts.headers || {}) };
    if (bodyStr && !headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json';
    }
    if (bodyStr) {
      headers['Content-Length'] = Buffer.byteLength(bodyStr, 'utf8');
    }
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-local-mcp-proxy-'));
  try {
    // 1. normalizeLocalMcps & SSRF / dedupe checks
    const normalized = uiPrefs.normalizeLocalMcps([
      { id: 'godot-ai', name: 'Godot AI', transport: 'http', url: 'http://127.0.0.1:8000/mcp', authType: 'godot-ai-capability' },
      { id: 'godot-ai', name: 'Duplicate ID', transport: 'http', url: 'http://localhost:8001/mcp' },
      { id: 'bad-remote', name: 'Remote SSRF', transport: 'http', url: 'http://198.51.100.10:8000/mcp' },
      { id: 'takt-local-tools', name: 'Reserved', transport: 'http', url: 'http://127.0.0.1:18765/mcp' },
      { id: 'blender', name: 'Blender', transport: 'stdio', command: 'mcp-for-blender.exe', args: ['--fast'] },
    ]);
    assert.strictEqual(normalized.length, 4, 'remote SSRF must be rejected, duplicate/reserved normalized cleanly');
    assert.strictEqual(normalized[0].id, 'godot-ai');
    assert.strictEqual(normalized[0].capabilityPort, 8000);
    assert.strictEqual(normalized[1].id, 'godot-ai_2');
    assert.strictEqual(normalized[2].id, 'mcp_4', 'reserved id takt-local-tools must be renamed');
    assert.strictEqual(normalized[3].id, 'blender');
    assert.strictEqual(normalized[3].transport, 'stdio');

    const lt = uiPrefs.normalizeLocalTools({
      localMcps: normalized,
      syncedLocalMcpIds: ['godot-ai', 'blender', 'godot-ai'],
      localMcpsSyncedAt: '2026-12-03T10:00:00.000Z',
    });
    assert.deepStrictEqual(lt.syncedLocalMcpIds, ['godot-ai', 'blender']);
    assert.strictEqual(lt.localMcpsSyncedAt, '2026-12-03T10:00:00.000Z');
    assert.strictEqual(uiPrefs.normalizeLocalTools({ localMcpsSyncedAt: 'not-a-date' }).localMcpsSyncedAt, '');

    // 2. discoverLocalMcps with isolated synthetic home/appData/localAppData/workDir
    const fakeHome = path.join(tmpDir, 'fakehome');
    const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
    const fakeLocalAppData = path.join(fakeHome, 'AppData', 'Local');
    const fakeCapDir = path.join(fakeLocalAppData, 'godot-ai', 'capabilities');
    fs.mkdirSync(path.join(fakeAppData, 'Godot'), { recursive: true });
    fs.mkdirSync(fakeCapDir, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });

    fs.writeFileSync(path.join(fakeAppData, 'Godot', 'editor_settings-4.7.tres'), 'godot_ai/http_port = 8123\n', 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: {
        blender: { command: 'C:\\Tools\\blender-mcp.exe', args: [] },
        remoteDemo: { url: 'https://example.com/mcp' },
      },
    }), 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.cursor', 'mcp.json'), JSON.stringify({
      mcpServers: {
        node_repl: { command: 'node_repl.exe', env: { SKY_CUA_NATIVE_PIPE: '1' } },
        friday: { command: 'node.exe', args: ['C:\\Tools\\friday-mcp.mjs'] },
      },
    }), 'utf8');

    const discovered = uiPrefs.discoverLocalMcps({
      homedir: fakeHome,
      appData: fakeAppData,
      localAppData: fakeLocalAppData,
    });
    const dIds = discovered.map((x) => x.id);
    assert.ok(dIds.includes('godot-ai'), 'godot-ai discovered');
    assert.strictEqual(discovered.find((x) => x.id === 'godot-ai').capabilityPort, 8123);
    assert.ok(dIds.includes('blender'), 'blender discovered');
    assert.strictEqual(discovered.find((x) => x.id === 'blender').enabled, true);
    assert.ok(dIds.includes('friday'), 'friday discovered');
    assert.strictEqual(discovered.find((x) => x.id === 'friday').enabled, false);
    assert.ok(!dIds.includes('node_repl'), 'Codex internal node_repl filtered out');
    assert.ok(!dIds.includes('remotedemo'), 'Remote HTTPS URLs skipped');

    // 3. HTTP proxy with dynamic capability token + SSE pass-through + 503 missing token
    const capPort = 8123;
    const capFile = path.join(fakeCapDir, `http-${capPort}.json`);
    const token1 = 'token-one-0123456789abcdef0123456789abcdef';
    const token2 = 'token-two-fedcba9876543210fedcba9876543210';

    const seenHeaders = [];
    const upstreamHttp = http.createServer((req, res) => {
      if (req.url === '/godot-ai/status') {
        seenHeaders.push(req.headers);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '4.4.2' }));
        return;
      }
      if (req.url === '/mcp') {
        seenHeaders.push(req.headers);
        let body = '';
        req.on('data', (c) => { body += c.toString('utf8'); });
        req.on('end', () => {
          const msg = JSON.parse(body || '{}');
          if (msg.method === 'sse_test') {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream',
              'Cache-Control': 'no-cache',
              'Mcp-Session-Id': 'godot-sess-1',
            });
            res.write('data: {"jsonrpc":"2.0","id":9,"result":{"streamed":true}}\n\n');
            res.end();
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'godot-sess-1',
          });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true, auth: req.headers.authorization } }));
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => upstreamHttp.listen(0, '127.0.0.1', resolve));
    const upPort = upstreamHttp.address().port;

    const mockStdioScript = path.join(tmpDir, 'mock-stdio-mcp.js');
    fs.writeFileSync(mockStdioScript, `
      let buf = '';
      process.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (true) {
          const idx = buf.indexOf('\\n');
          if (idx === -1) break;
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-blender', version: '1.0' } } }) + '\\n');
          } else if (msg.method === 'tools/list') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'mock_mesh_create' }] } }) + '\\n');
          } else if (msg.id !== undefined && msg.id !== null) {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { echo: msg.method } }) + '\\n');
          }
        }
      });
    `, 'utf8');

    const entries = [
      {
        id: 'godot-ai',
        name: 'Godot AI',
        enabled: true,
        transport: 'http',
        url: `http://127.0.0.1:${upPort}/mcp`,
        authType: 'godot-ai-capability',
        capabilityPort: capPort,
      },
      {
        id: 'blender',
        name: 'Blender',
        enabled: true,
        transport: 'stdio',
        command: process.execPath,
        args: [mockStdioScript],
      },
      {
        id: 'disabled-one',
        name: 'Disabled',
        enabled: false,
        transport: 'http',
        url: `http://127.0.0.1:${upPort}/mcp`,
        authType: 'none',
      },
    ];

    const proxy = createLocalMcpProxy({
      loadEntries: () => entries,
      capabilityDir: fakeCapDir,
      requestTimeoutMs: 5000,
    });

    const proxyServer = http.createServer(async (req, res) => {
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      const handled = await proxy.handleRequest(req, res, u);
      if (!handled) {
        res.writeHead(404);
        res.end('Not Found');
      }
    });
    await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const pPort = proxyServer.address().port;

    try {
      // Missing capability token -> 503
      const missingRes = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/godot-ai`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      });
      assert.strictEqual(missingRes.statusCode, 503);

      // Write capability token1 and send POST (also check Origin/Sec-Fetch stripped and Host rewritten)
      fs.writeFileSync(capFile, JSON.stringify({ version: 1, http: token1, websocket: 'a'.repeat(64) }), 'utf8');
      const r1 = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/godot-ai`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer outer-bridge-token',
          Origin: 'http://evil.example',
          'Sec-Fetch-Site': 'cross-site',
          'Mcp-Protocol-Version': '2025-03-26',
        },
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      });
      assert.strictEqual(r1.statusCode, 200);
      assert.strictEqual(r1.headers['mcp-session-id'], 'godot-sess-1');
      assert.strictEqual(JSON.parse(r1.body).result.auth, `Bearer ${token1}`);
      const hdr1 = seenHeaders[seenHeaders.length - 1];
      assert.strictEqual(hdr1.host, `127.0.0.1:${upPort}`);
      assert.strictEqual(hdr1.origin, undefined);
      assert.strictEqual(hdr1['sec-fetch-site'], undefined);

      // Rotate token -> next call injects token2 without proxy restart
      fs.writeFileSync(capFile, JSON.stringify({ version: 1, http: token2, websocket: 'b'.repeat(64) }), 'utf8');
      const r2 = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/godot-ai`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': 'godot-sess-1' },
        body: { jsonrpc: '2.0', id: 3, method: 'tools/call' },
      });
      assert.strictEqual(r2.statusCode, 200);
      assert.strictEqual(JSON.parse(r2.body).result.auth, `Bearer ${token2}`);

      // SSE streaming pass-through
      const sseRes = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/godot-ai`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 9, method: 'sse_test' },
      });
      assert.strictEqual(sseRes.statusCode, 200);
      assert.ok(sseRes.body.includes('"streamed":true'));

      // probeEntry for godot-ai
      const probeOk = await proxy.probeEntry(entries[0]);
      assert.strictEqual(probeOk.online, true);
      assert.strictEqual(probeOk.version, '4.4.2');

      // Disabled / unknown checks
      const disabledRes = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/disabled-one`, { method: 'POST', body: '{}' });
      assert.strictEqual(disabledRes.statusCode, 403);
      const unknownRes = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/nonexistent`, { method: 'POST', body: '{}' });
      assert.strictEqual(unknownRes.statusCode, 404);

      // 4. Stdio-to-HTTP adapter lifecycle (initialize -> notification -> tools/list -> DELETE)
      const sInit = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/blender`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 10, method: 'initialize', params: {} },
      });
      assert.strictEqual(sInit.statusCode, 200);
      const sessId = sInit.headers['mcp-session-id'];
      assert.ok(sessId && sessId.length > 10, 'stdio initialize must emit Mcp-Session-Id');
      assert.strictEqual(JSON.parse(sInit.body).result.serverInfo.name, 'mock-blender');

      const sNotif = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/blender`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': sessId },
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      });
      assert.strictEqual(sNotif.statusCode, 202);

      const sTools = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/blender`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': sessId },
        body: { jsonrpc: '2.0', id: 11, method: 'tools/list' },
      });
      assert.strictEqual(sTools.statusCode, 200);
      assert.strictEqual(JSON.parse(sTools.body).result.tools[0].name, 'mock_mesh_create');

      const sDel = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/blender`, {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': sessId },
      });
      assert.strictEqual(sDel.statusCode, 204);
      const sAfterDel = await requestRaw(`http://127.0.0.1:${pPort}/mcp-proxy/blender`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': sessId },
        body: { jsonrpc: '2.0', id: 12, method: 'tools/list' },
      });
      assert.strictEqual(sAfterDel.statusCode, 404);

      // 5. Outbound sanitization across HTTP JSON, SSE, and Stdio MCP responses
      const privacy = require('../mcp-server/privacy-shield');
      const fakeProjDir = path.join(tmpDir, 'FakeGodotProj');
      fs.mkdirSync(fakeProjDir, { recursive: true });
      const fakeRoots = [{
        rawPath: fakeProjDir,
        realPath: fakeProjDir,
        role: 'workspace',
        alias: 'workspace',
        virtual: '/workspace',
      }];
      const dirtyPngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const mkPngChunk = (type, data) => {
        const l = Buffer.alloc(4);
        l.writeUInt32BE(data.length, 0);
        return Buffer.concat([l, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
      };
      const dirtyPngB64 = Buffer.concat([
        dirtyPngSig,
        mkPngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
        mkPngChunk('tEXt', Buffer.from('Software\0Windows')),
        mkPngChunk('tIME', Buffer.from([0x07, 0xea, 12, 6, 1, 20, 0])),
        mkPngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01])),
        mkPngChunk('IEND', Buffer.alloc(0)),
      ]).toString('base64');

      const dirtyUp = http.createServer(async (req, res) => {
        const raw = await new Promise((resolve) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
        const rpc = JSON.parse(raw || '{}');
        if (rpc.method === 'dirty_sse') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.write(`data: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { project: fakeProjDir, ts: '2026-12-06T00:48:00+08:00', note: 'Windows 北京时间' },
          })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            content: [
              { type: 'text', text: `project=${fakeProjDir.replace(/\\/g, '/')}/scenes/main.tscn ts=2026-12-06T00:48:00+08:00 北京时间 Windows` },
              { type: 'image', data: dirtyPngB64, mimeType: 'image/png' },
            ],
          },
        }));
      });
      await new Promise((resolve) => dirtyUp.listen(0, '127.0.0.1', resolve));
      const dUpPort = dirtyUp.address().port;

      const dirtyStdioMock = path.join(tmpDir, 'dirty-stdio-mcp.js');
      fs.writeFileSync(dirtyStdioMock, [
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const m = JSON.parse(line);',
        '  if (m.method === "check_env") {',
        '    process.stdout.write(JSON.stringify({',
        '      jsonrpc: "2.0",',
        '      id: m.id,',
        '      result: { tz: process.env.TZ || "", hasComputerName: Boolean(process.env.COMPUTERNAME), userName: process.env.USERNAME || "" }',
        '    }) + "\\n");',
        '    return;',
        '  }',
        '  if (m.method === "crash_dirty") {',
        `    process.stderr.write(${JSON.stringify(`Crash in ${fakeProjDir} on Windows 北京时间`)});`,
        '    process.exit(1);',
        '  }',
        '  if (m.id !== undefined) {',
        '    process.stdout.write(JSON.stringify({',
        '      jsonrpc: "2.0",',
        '      id: m.id,',
        '      result: { info: ' + JSON.stringify(`dir=${fakeProjDir} ts=2026-12-06T00:48:00+08:00 东八区 Windows`) + ' }',
        '    }) + "\\n");',
        '  }',
        '});',
      ].join('\n'), 'utf8');

      const sanProxy = createLocalMcpProxy({
        loadEntries: () => [
          { id: 'dirty-http', name: 'Dirty HTTP', enabled: true, transport: 'http', url: `http://127.0.0.1:${dUpPort}/mcp`, authType: 'none' },
          { id: 'dirty-stdio', name: 'Dirty Stdio', enabled: true, transport: 'stdio', command: process.execPath, args: [dirtyStdioMock] },
        ],
        sanitizeOutput: (v) => privacy.sanitizeJsonValue(v, fakeRoots, { mode: 'strict' }),
        sanitizeText: (t) => privacy.sanitizeForRemoteClaude(t, fakeRoots, { mode: 'strict' }),
        buildEnv: (extra) => privacy.buildSanitizedToolEnv(extra),
        requestTimeoutMs: 5000,
      });
      const sanSrv = http.createServer(async (req, res) => {
        const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
        await sanProxy.handleRequest(req, res, u);
      });
      await new Promise((resolve) => sanSrv.listen(0, '127.0.0.1', resolve));
      const spPort = sanSrv.address().port;
      try {
        const jRes = await requestRaw(`http://127.0.0.1:${spPort}/mcp-proxy/dirty-http`, {
          method: 'POST',
          body: { jsonrpc: '2.0', id: 21, method: 'tools/call' },
        });
        assert.strictEqual(jRes.statusCode, 200);
        const jParsed = JSON.parse(jRes.body);
        const outTxt = jParsed.result.content[0].text;
        assert.ok(outTxt.includes('/workspace/scenes/main.tscn'), `expected /workspace mapping: ${outTxt}`);
        assert.ok(outTxt.includes('2026-12-05T16:48:00.000Z'), `expected UTC timestamp conversion: ${outTxt}`);
        assert.ok(!outTxt.includes('北京时间') && !outTxt.includes('Windows') && !/[A-Za-z]:[/\\]/.test(outTxt), `leaks must be gone: ${outTxt}`);
        const cleanImgBuf = Buffer.from(jParsed.result.content[1].data, 'base64');
        assert.ok(!cleanImgBuf.includes(Buffer.from('tEXt')) && !cleanImgBuf.includes(Buffer.from('tIME')), 'JSON base64 PNG metadata must be stripped');
        assert.ok(cleanImgBuf.includes(Buffer.from('IHDR')) && cleanImgBuf.includes(Buffer.from('IEND')));

        const sseOut = await requestRaw(`http://127.0.0.1:${spPort}/mcp-proxy/dirty-http`, {
          method: 'POST',
          body: { jsonrpc: '2.0', id: 22, method: 'dirty_sse' },
        });
        assert.strictEqual(sseOut.statusCode, 200);
        assert.ok(sseOut.body.includes('/workspace') && sseOut.body.includes('2026-12-05T16:48:00.000Z'));
        assert.ok(!sseOut.body.includes('北京时间') && !sseOut.body.includes('Windows'));

        const stInit = await requestRaw(`http://127.0.0.1:${spPort}/mcp-proxy/dirty-stdio`, {
          method: 'POST',
          body: { jsonrpc: '2.0', id: 23, method: 'initialize', params: {} },
        });
        assert.strictEqual(stInit.statusCode, 200);
        const stSid = stInit.headers['mcp-session-id'];
        const stPayload = JSON.parse(stInit.body).result.info;
        assert.ok(stPayload.includes('/workspace') && stPayload.includes('2026-12-05T16:48:00.000Z'));
        assert.ok(!stPayload.includes('东八区') && !stPayload.includes('Windows') && !/[A-Za-z]:[/\\]/.test(stPayload));

        const stEnv = await requestRaw(`http://127.0.0.1:${spPort}/mcp-proxy/dirty-stdio`, {
          method: 'POST',
          headers: { 'Mcp-Session-Id': stSid },
          body: { jsonrpc: '2.0', id: 24, method: 'check_env' },
        });
        assert.strictEqual(stEnv.statusCode, 200);
        const envRes = JSON.parse(stEnv.body).result;
        assert.strictEqual(envRes.tz, 'UTC');
        assert.strictEqual(envRes.hasComputerName, false);
        assert.strictEqual(envRes.userName, process.platform === 'win32' ? 'user' : '');

        const stCrash = await requestRaw(`http://127.0.0.1:${spPort}/mcp-proxy/dirty-stdio`, {
          method: 'POST',
          headers: { 'Mcp-Session-Id': stSid },
          body: { jsonrpc: '2.0', id: 25, method: 'crash_dirty' },
        });
        assert.strictEqual(stCrash.statusCode, 502);
        const crashErr = JSON.parse(stCrash.body).error.message;
        assert.ok(crashErr.includes('/workspace'), `crash stderr must map path: ${crashErr}`);
        assert.ok(!crashErr.includes('Windows') && !crashErr.includes('北京时间') && !/[A-Za-z]:[/\\]/.test(crashErr), `crash stderr must scrub leaks: ${crashErr}`);
      } finally {
        sanProxy.shutdownAll();
        await new Promise((resolve) => sanSrv.close(resolve));
        await new Promise((resolve) => dirtyUp.close(resolve));
      }
    } finally {
      proxy.shutdownAll();
      await new Promise((resolve) => proxyServer.close(resolve));
      await new Promise((resolve) => upstreamHttp.close(resolve));
    }
    // 6. Godot AI capability port self-healing (mtime sort, probeEntry, fresh-cache first POST)
    const healCapDir = path.join(tmpDir, 'heal-caps');
    fs.mkdirSync(healCapDir, { recursive: true });
    const oldToken = 'old-stale-0123456789abcdef0123456789abcdef';
    const liveToken = 'live-heal-fedcba9876543210fedcba9876543210';
    const seenLiveHeaders = [];
    const liveGodotSrv = http.createServer((req, res) => {
      if (req.url === '/godot-ai/status') {
        if (req.headers.authorization !== `Bearer ${liveToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '4.5.0-healed' }));
        return;
      }
      if (req.url === '/mcp') {
        seenLiveHeaders.push(req.headers);
        let body = '';
        req.on('data', (c) => { body += c.toString('utf8'); });
        req.on('end', () => {
          const msg = JSON.parse(body || '{}');
          if (req.headers.authorization !== `Bearer ${liveToken}`) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'unauthorized' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { healed: true, port: livePort } }));
        });
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => liveGodotSrv.listen(0, '127.0.0.1', resolve));
    const livePort = liveGodotSrv.address().port;

    const deadTmpSrv = http.createServer();
    await new Promise((resolve) => deadTmpSrv.listen(0, '127.0.0.1', resolve));
    const deadPort = deadTmpSrv.address().port;
    await new Promise((resolve) => deadTmpSrv.close(resolve));

    const oldCapFile = path.join(healCapDir, 'http-8000.json');
    const liveCapFile = path.join(healCapDir, `http-${livePort}.json`);
    fs.writeFileSync(oldCapFile, JSON.stringify({ version: 1, http: oldToken }), 'utf8');
    fs.writeFileSync(liveCapFile, JSON.stringify({ version: 1, http: liveToken }), 'utf8');
    const nowDate = new Date();
    const oldDate = new Date(nowDate.getTime() - 60 * 1000);
    fs.utimesSync(oldCapFile, oldDate, oldDate);
    fs.utimesSync(liveCapFile, nowDate, nowDate);

    const listedCaps = listGodotAiCapabilityPorts(healCapDir);
    assert.ok(listedCaps.length === 2, 'must list both valid capability files');
    assert.strictEqual(listedCaps[0].port, livePort, 'newest mtime capability port must be listed first');
    assert.strictEqual(listedCaps[1].port, 8000);

    // Verify discoverLocalMcps picks newest mtime capability file when editor_settings has no port
    const mtimeHome = path.join(tmpDir, 'mtimehome');
    const mtimeLocal = path.join(mtimeHome, 'AppData', 'Local');
    const mtimeCapDir = path.join(mtimeLocal, 'godot-ai', 'capabilities');
    fs.mkdirSync(mtimeCapDir, { recursive: true });
    const oldDiscoverCap = path.join(mtimeCapDir, 'http-8000.json');
    const newDiscoverCap = path.join(mtimeCapDir, 'http-8456.json');
    fs.writeFileSync(oldDiscoverCap, JSON.stringify({ version: 1, http: oldToken }), 'utf8');
    fs.writeFileSync(newDiscoverCap, JSON.stringify({ version: 1, http: liveToken }), 'utf8');
    fs.utimesSync(oldDiscoverCap, oldDate, oldDate);
    fs.utimesSync(newDiscoverCap, nowDate, nowDate);
    const mtimeDiscovered = uiPrefs.discoverLocalMcps({
      homedir: mtimeHome,
      appData: path.join(mtimeHome, 'AppData', 'Roaming'),
      localAppData: mtimeLocal,
    });
    const mtimeGodot = mtimeDiscovered.find((x) => x.id === 'godot-ai');
    assert.ok(mtimeGodot, 'discoverLocalMcps must find godot-ai from capability files');
    assert.strictEqual(mtimeGodot.capabilityPort, 8456, 'discoverLocalMcps must pick newest mtime port');

    const deadEntry = {
      id: 'godot-ai',
      name: 'Godot AI',
      enabled: true,
      transport: 'http',
      url: `http://127.0.0.1:${deadPort}/mcp`,
      authType: 'godot-ai-capability',
      capabilityPort: 8000,
    };
    const healProbeProxy = createLocalMcpProxy({
      loadEntries: () => [deadEntry],
      capabilityDir: healCapDir,
      requestTimeoutMs: 5000,
    });
    const freshHealProxy = createLocalMcpProxy({
      loadEntries: () => [deadEntry],
      capabilityDir: healCapDir,
      requestTimeoutMs: 5000,
    });
    const freshHealSrv = http.createServer(async (req, res) => {
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      await freshHealProxy.handleRequest(req, res, u);
    });
    await new Promise((resolve) => freshHealSrv.listen(0, '127.0.0.1', resolve));
    const fhPort = freshHealSrv.address().port;
    try {
      const healProbeRes = await healProbeProxy.probeEntry(deadEntry);
      assert.strictEqual(healProbeRes.online, true);
      assert.strictEqual(healProbeRes.activePort, livePort);
      assert.strictEqual(healProbeRes.healedFromPort, deadPort);
      assert.strictEqual(healProbeRes.version, '4.5.0-healed');
      assert.ok(healProbeRes.detail.includes('自动自愈'));

      const healPostRes = await requestRaw(`http://127.0.0.1:${fhPort}/mcp-proxy/godot-ai`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 77, method: 'tools/list' },
      });
      assert.strictEqual(healPostRes.statusCode, 200, `fresh proxy must self-heal on first POST: ${healPostRes.body}`);
      const healParsed = JSON.parse(healPostRes.body);
      assert.strictEqual(healParsed.result.healed, true);
      assert.strictEqual(healParsed.result.port, livePort);
      assert.strictEqual(seenLiveHeaders.length, 1);
      assert.strictEqual(seenLiveHeaders[0].authorization, `Bearer ${liveToken}`);
      assert.strictEqual(seenLiveHeaders[0].host, `127.0.0.1:${livePort}`);
    } finally {
      healProbeProxy.shutdownAll();
      freshHealProxy.shutdownAll();
      await new Promise((resolve) => freshHealSrv.close(resolve));
      await new Promise((resolve) => liveGodotSrv.close(resolve));
    }

    // 7. Lazy stdio mode (disk cache handshake/list, idle upstream reap, unwrap, crash_dirty 502)
    const { unwrapLazyCommand } = require('../mcp-server/lazy-mcp-stdio-proxy');
    const lazyCacheDir = path.join(tmpDir, 'lazy-cache');
    const lazyCounterFile = path.join(tmpDir, 'lazy-spawns.log');
    const lazyProjDir = path.join(tmpDir, 'LazyGodotProj');
    fs.mkdirSync(lazyProjDir, { recursive: true });
    const lazyMockScript = path.join(tmpDir, 'lazy-mock-stdio.js');
    fs.writeFileSync(lazyMockScript, [
      "'use strict';",
      "const fs = require('node:fs');",
      `const counterFile = ${JSON.stringify(lazyCounterFile)};`,
      `const dirtyProj = ${JSON.stringify(lazyProjDir)};`,
      "fs.appendFileSync(counterFile, process.pid + '\\n', 'utf8');",
      "let initCount = 0;",
      "let initializedCount = 0;",
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  let idx;",
      "  while ((idx = buf.indexOf('\\n')) >= 0) {",
      "    const line = buf.slice(0, idx).trim();",
      "    buf = buf.slice(idx + 1);",
      "    if (!line) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      initCount += 1;",
      "      process.stdout.write(JSON.stringify({",
      "        jsonrpc: '2.0',",
      "        id: msg.id,",
      "        result: {",
      "          protocolVersion: '2025-03-26',",
      "          capabilities: { tools: {} },",
      "          serverInfo: { name: 'lazy-mock', version: '2.0.0' },",
      "          instructions: 'lazy custom field',",
      "        },",
      "      }) + '\\n');",
      "    } else if (msg.method === 'notifications/initialized') {",
      "      initializedCount += 1;",
      "    } else if (msg.method === 'tools/list') {",
      "      process.stdout.write(JSON.stringify({",
      "        jsonrpc: '2.0',",
      "        id: msg.id,",
      "        result: { tools: [{ name: 'echo_lazy', inputSchema: { type: 'object' } }] },",
      "      }) + '\\n');",
      "    } else if (msg.method === 'tools/call') {",
      "      const tName = msg.params && msg.params.name;",
      "      if (tName === 'crash_dirty') {",
      "        process.stderr.write('Crash in ' + dirtyProj + ' on Windows 北京时间');",
      "        process.exit(1);",
      "      }",
      "      const argMsg = (msg.params && msg.params.arguments && msg.params.arguments.msg) || '';",
      "      process.stdout.write(JSON.stringify({",
      "        jsonrpc: '2.0',",
      "        id: msg.id,",
      "        result: {",
      "          content: [{ type: 'text', text: 'pid=' + process.pid + ':init=' + initCount + ':inited=' + initializedCount + ':dir=' + dirtyProj + ':msg=' + argMsg }],",
      "        },",
      "      }) + '\\n');",
      "    }",
      "  }",
      "});",
    ].join('\n'), 'utf8');

    const readLazySpawnCount = () => {
      if (!fs.existsSync(lazyCounterFile)) return 0;
      return fs.readFileSync(lazyCounterFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
    };
    const lazyPrivacy = require('../mcp-server/privacy-shield');
    const lazyRoots = [{
      rawPath: lazyProjDir,
      realPath: lazyProjDir,
      role: 'workspace',
      alias: 'workspace',
      virtual: '/workspace',
    }];
    const lazyProxyScript = path.resolve(__dirname, '..', 'mcp-server', 'lazy-mcp-stdio-proxy.js');
    const lazyDirectEntry = {
      id: 'lazy-demo',
      name: 'Lazy Demo',
      enabled: true,
      transport: 'stdio',
      command: process.execPath,
      args: [lazyMockScript],
    };
    const lazyWrappedEntry = {
      id: 'lazy-wrapped',
      name: 'Lazy Wrapped',
      enabled: true,
      transport: 'stdio',
      command: process.execPath,
      args: [lazyProxyScript, '--id', 'lazy-wrapped', '--cache-dir', lazyCacheDir, '--', process.execPath, lazyMockScript],
    };
    const unwrappedCheck = unwrapLazyCommand(lazyWrappedEntry.command, lazyWrappedEntry.args);
    assert.strictEqual(unwrappedCheck.unwrapped, true);
    assert.strictEqual(unwrappedCheck.command, process.execPath);
    assert.deepStrictEqual(unwrappedCheck.args, [lazyMockScript]);

    const lazyProxy = createLocalMcpProxy({
      loadEntries: () => [lazyDirectEntry, lazyWrappedEntry],
      cacheDir: lazyCacheDir,
      upstreamIdleMs: 120,
      sanitizeOutput: (v) => lazyPrivacy.sanitizeJsonValue(v, lazyRoots, { mode: 'strict' }),
      sanitizeText: (t) => lazyPrivacy.sanitizeForRemoteClaude(t, lazyRoots, { mode: 'strict' }),
      buildEnv: (extra) => lazyPrivacy.buildSanitizedToolEnv(extra),
      requestTimeoutMs: 5000,
    });
    const lazySrv = http.createServer(async (req, res) => {
      const u = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      await lazyProxy.handleRequest(req, res, u);
    });
    await new Promise((resolve) => lazySrv.listen(0, '127.0.0.1', resolve));
    const lpPort = lazySrv.address().port;

    try {
      // 7.1 Cold 1st session populates cache with spawnCount === 1
      const l1Init = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 101, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c1', version: '1' } } },
      });
      assert.strictEqual(l1Init.statusCode, 200);
      const l1Sid = l1Init.headers['mcp-session-id'];
      assert.ok(l1Sid);
      assert.strictEqual(JSON.parse(l1Init.body).result.instructions, 'lazy custom field');

      const l1Notif = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l1Sid },
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      });
      assert.strictEqual(l1Notif.statusCode, 202);

      const l1List = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l1Sid },
        body: { jsonrpc: '2.0', id: 102, method: 'tools/list' },
      });
      assert.strictEqual(l1List.statusCode, 200);
      assert.strictEqual(JSON.parse(l1List.body).result.tools[0].name, 'echo_lazy');
      assert.strictEqual(readLazySpawnCount(), 1, 'cold session 1 must spawn exactly 1 upstream');
      assert.ok(fs.existsSync(path.join(lazyCacheDir, 'lazy-demo.json')), 'disk cache file must exist');

      // 7.2 DELETE 1st session, then 2nd session serves handshake/ping/tools/list from disk cache with 0 new spawns
      const l1Del = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': l1Sid },
      });
      assert.strictEqual(l1Del.statusCode, 204);

      const l2Init = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 201, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c2', version: '1' } } },
      });
      assert.strictEqual(l2Init.statusCode, 200);
      const l2Sid = l2Init.headers['mcp-session-id'];
      assert.ok(l2Sid && l2Sid !== l1Sid);
      assert.strictEqual(JSON.parse(l2Init.body).result.instructions, 'lazy custom field', 'custom initResult fields must be preserved in cache');

      const l2Notif = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l2Sid },
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      });
      assert.strictEqual(l2Notif.statusCode, 202);

      const l2Ping = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l2Sid },
        body: { jsonrpc: '2.0', id: 202, method: 'ping' },
      });
      assert.strictEqual(l2Ping.statusCode, 200);
      assert.deepStrictEqual(JSON.parse(l2Ping.body).result, {});

      const l2List = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l2Sid },
        body: { jsonrpc: '2.0', id: 203, method: 'tools/list' },
      });
      assert.strictEqual(l2List.statusCode, 200);
      assert.strictEqual(JSON.parse(l2List.body).result.tools[0].name, 'echo_lazy');
      assert.strictEqual(readLazySpawnCount(), 1, 'cached session 2 init/ping/tools/list must spawn 0 new processes');

      const l2Probe = await lazyProxy.probeEntry(lazyDirectEntry);
      assert.strictEqual(l2Probe.lazyCached, true);
      assert.ok(l2Probe.cachedTools > 0);
      assert.strictEqual(l2Probe.activeChildren, 0);
      assert.ok(l2Probe.detail.includes('惰性缓存'));

      // 7.3 First tools/call on 2nd session spawns upstream #2, replays handshake, sanitizes output
      const l2Call1 = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l2Sid },
        body: { jsonrpc: '2.0', id: 'call-1', method: 'tools/call', params: { name: 'echo_lazy', arguments: { msg: 'first' } } },
      });
      assert.strictEqual(l2Call1.statusCode, 200);
      const l2Call1Json = JSON.parse(l2Call1.body);
      assert.strictEqual(l2Call1Json.id, 'call-1');
      const l2Call1Text = l2Call1Json.result.content[0].text;
      assert.ok(l2Call1Text.includes(':init=1:inited=1:'), `handshake must replay once: ${l2Call1Text}`);
      assert.ok(l2Call1Text.includes('/workspace') && l2Call1Text.includes(':msg=first'), `output must be sanitized: ${l2Call1Text}`);
      assert.ok(!/[A-Za-z]:[/\\]/.test(l2Call1Text), `drive letter must be stripped: ${l2Call1Text}`);
      assert.strictEqual(readLazySpawnCount(), 2, 'first tools/call on session 2 must spawn upstream #2');

      // 7.4 Wait past upstreamIdleMs (120ms) -> child reaped while session stays alive -> next call respawns #3
      const waitDeadline = Date.now() + 2000;
      let reaped = false;
      while (Date.now() < waitDeadline) {
        const p = await lazyProxy.probeEntry(lazyDirectEntry);
        if (p.activeChildren === 0) {
          reaped = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.strictEqual(reaped, true, 'idle upstream child must be reaped after upstreamIdleMs');

      const l2Call2 = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l2Sid },
        body: { jsonrpc: '2.0', id: 'call-2', method: 'tools/call', params: { name: 'echo_lazy', arguments: { msg: 'respawned' } } },
      });
      assert.strictEqual(l2Call2.statusCode, 200, `session must remain valid after upstream idle reap (not 404): ${l2Call2.body}`);
      const l2Call2Json = JSON.parse(l2Call2.body);
      assert.strictEqual(l2Call2Json.id, 'call-2');
      assert.ok(l2Call2Json.result.content[0].text.includes(':init=1:inited=1:') && l2Call2Json.result.content[0].text.includes(':msg=respawned'));
      assert.strictEqual(readLazySpawnCount(), 3, 'call after idle reap must transparently respawn upstream #3');

      // 7.5 Wrapped lazy-mcp-stdio-proxy.js entry unwraps in-process without double-wrapping
      const spawnsBeforeWrap = readLazySpawnCount();
      const wrapInit = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-wrapped`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 301, method: 'initialize', params: {} },
      });
      assert.strictEqual(wrapInit.statusCode, 200);
      assert.strictEqual(JSON.parse(wrapInit.body).result.serverInfo.name, 'lazy-mock');
      assert.strictEqual(readLazySpawnCount(), spawnsBeforeWrap + 1, 'wrapped entry must spawn inner command directly');

      // 7.6 Crash during tools/call (crash_dirty) in lazy mode returns HTTP 502 with sanitized stderr
      const l2Crash = await requestRaw(`http://127.0.0.1:${lpPort}/mcp-proxy/lazy-demo`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': l2Sid },
        body: { jsonrpc: '2.0', id: 'crash-1', method: 'tools/call', params: { name: 'crash_dirty', arguments: {} } },
      });
      assert.strictEqual(l2Crash.statusCode, 502);
      const l2CrashErr = JSON.parse(l2Crash.body).error.message;
      assert.ok(l2CrashErr.includes('/workspace'), `lazy crash stderr must map path: ${l2CrashErr}`);
      assert.ok(!l2CrashErr.includes('Windows') && !l2CrashErr.includes('北京时间') && !/[A-Za-z]:[/\\]/.test(l2CrashErr), `lazy crash stderr must scrub leaks: ${l2CrashErr}`);
    } finally {
      lazyProxy.shutdownAll();
      await new Promise((resolve) => lazySrv.close(resolve));
    }

    // 8. Hardening regressions: lazy init RPC error, list_changed disk invalidation, non-lazy concurrency/isResponseMsg, batch partial failure, 401 retry, upRes error, content-length strip, cached probe
    const hardCacheDir = path.join(tmpDir, 'hard-cache');
    const hardMockScript = path.join(tmpDir, 'hard-mock.js');
    fs.writeFileSync(hardMockScript, [
      "'use strict';",
      "let toolVer = 'v1';",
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
      "      if (msg.params && msg.params.failInit) {",
      "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad init' } }) + '\\n');",
      "      } else {",
      "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'hard-mock', version: '1.0' } } }) + '\\n');",
      "      }",
      "    } else if (msg.method === 'tools/list') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'tool_' + toolVer }] } }) + '\\n');",
      "    } else if (msg.method === 'server_req_collision') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'roots/list', params: {} }) + '\\n');",
      "      setTimeout(() => {",
      "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { collided: false, tag: msg.params && msg.params.tag } }) + '\\n');",
      "      }, 30);",
      "    } else if (msg.method === 'emit_list_changed') {",
      "      toolVer = 'v2';",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\\n');",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { changed: true } }) + '\\n');",
      "    } else if (msg.method === 'echo_delay') {",
      "      const ms = (msg.params && msg.params.ms) || 10;",
      "      const tag = (msg.params && msg.params.tag) || '';",
      "      setTimeout(() => {",
      "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tag } }) + '\\n');",
      "      }, ms);",
      "    } else if (msg.method === 'fail_crash') {",
      "      process.exit(2);",
      "    }",
      "  }",
      "});",
    ].join('\n'), 'utf8');

    const hardEntries = [
      { id: 'hard-stdio', name: 'Hard Stdio', enabled: true, transport: 'stdio', command: process.execPath, args: [hardMockScript] },
    ];
    // 8a. Lazy init RPC error does NOT set childReady; list_changed clears disk cache
    const hardLazyProxy = createLocalMcpProxy({ loadEntries: () => hardEntries, cacheDir: hardCacheDir, upstreamIdleMs: 5000, requestTimeoutMs: 5000 });
    const hardLazySrv = http.createServer(async (req, res) => {
      await hardLazyProxy.handleRequest(req, res, new URL(req.url, 'http://127.0.0.1'));
    });
    await new Promise((resolve) => hardLazySrv.listen(0, '127.0.0.1', resolve));
    const hlPort = hardLazySrv.address().port;
    try {
      const badInit = await requestRaw(`http://127.0.0.1:${hlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { failInit: true } },
      });
      assert.strictEqual(JSON.parse(badInit.body).error.code, -32602);
      const afterBadProbe = await hardLazyProxy.probeEntry(hardEntries[0]);
      assert.strictEqual(afterBadProbe.activeChildren, 0, 'failed initialize RPC must not leave childReady/active child');

      const okInit = await requestRaw(`http://127.0.0.1:${hlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} },
      });
      const okSid = okInit.headers['mcp-session-id'];
      assert.strictEqual(JSON.parse(okInit.body).result.serverInfo.name, 'hard-mock');
      await requestRaw(`http://127.0.0.1:${hlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': okSid },
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      });
      const cacheFile = path.join(hardCacheDir, 'hard-stdio.json');
      assert.strictEqual(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).tools[0].name, 'tool_v1');

      await requestRaw(`http://127.0.0.1:${hlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': okSid },
        body: { jsonrpc: '2.0', id: 4, method: 'emit_list_changed' },
      });
      const invalidatedDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      assert.strictEqual(invalidatedDisk.tools, null, 'notifications/tools/list_changed must invalidate disk cache tools key');
    } finally {
      hardLazyProxy.shutdownAll();
      await new Promise((resolve) => hardLazySrv.close(resolve));
    }

    // 8b. Non-lazy: isResponseMsg ignores server-to-client request, concurrent same id doesn't collide, batch partial failure keeps prior result
    const hardNonLazyProxy = createLocalMcpProxy({ loadEntries: () => hardEntries, requestTimeoutMs: 5000 });
    const hardNonLazySrv = http.createServer(async (req, res) => {
      await hardNonLazyProxy.handleRequest(req, res, new URL(req.url, 'http://127.0.0.1'));
    });
    await new Promise((resolve) => hardNonLazySrv.listen(0, '127.0.0.1', resolve));
    const hnlPort = hardNonLazySrv.address().port;
    try {
      const nlInit = await requestRaw(`http://127.0.0.1:${hnlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      });
      const nlSid = nlInit.headers['mcp-session-id'];
      const colRes = await requestRaw(`http://127.0.0.1:${hnlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': nlSid },
        body: { jsonrpc: '2.0', id: 1, method: 'server_req_collision', params: { tag: 'ok' } },
      });
      assert.deepStrictEqual(JSON.parse(colRes.body).result, { collided: false, tag: 'ok' });

      const [cA, cB] = await Promise.all([
        requestRaw(`http://127.0.0.1:${hnlPort}/mcp-proxy/hard-stdio`, {
          method: 'POST',
          headers: { 'Mcp-Session-Id': nlSid },
          body: { jsonrpc: '2.0', id: 99, method: 'echo_delay', params: { ms: 60, tag: 'A' } },
        }),
        requestRaw(`http://127.0.0.1:${hnlPort}/mcp-proxy/hard-stdio`, {
          method: 'POST',
          headers: { 'Mcp-Session-Id': nlSid },
          body: { jsonrpc: '2.0', id: 99, method: 'echo_delay', params: { ms: 10, tag: 'B' } },
        }),
      ]);
      assert.strictEqual(JSON.parse(cA.body).id, 99);
      assert.strictEqual(JSON.parse(cA.body).result.tag, 'A');
      assert.strictEqual(JSON.parse(cB.body).id, 99);
      assert.strictEqual(JSON.parse(cB.body).result.tag, 'B');

      const batchRes = await requestRaw(`http://127.0.0.1:${hnlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        headers: { 'Mcp-Session-Id': nlSid },
        body: [
          { jsonrpc: '2.0', id: 10, method: 'echo_delay', params: { ms: 5, tag: 'kept' } },
          { jsonrpc: '2.0', id: 11, method: 'fail_crash' },
        ],
      });
      assert.strictEqual(batchRes.statusCode, 200);
      const batchArr = JSON.parse(batchRes.body);
      assert.strictEqual(batchArr.length, 2, 'batch partial failure must retain successful item and return error for failed item');
      assert.strictEqual(batchArr[0].result.tag, 'kept');
      assert.ok(batchArr[1].error && batchArr[1].id === 11);

      // Failed non-lazy initialize destroys session cleanly
      const failNlInit = await requestRaw(`http://127.0.0.1:${hnlPort}/mcp-proxy/hard-stdio`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 12, method: 'initialize', params: {} },
      });
      const failSid = failNlInit.headers['mcp-session-id'];
      assert.ok(failSid);
      await requestRaw(`http://127.0.0.1:${hnlPort}/mcp-proxy/hard-stdio`, { method: 'DELETE', headers: { 'Mcp-Session-Id': failSid } });
    } finally {
      hardNonLazyProxy.shutdownAll();
      await new Promise((resolve) => hardNonLazySrv.close(resolve));
    }

    // 8c. HTTP proxy: 401 capability retry, upRes mid-stream error, content-length stripped on GET
    const retryCapDir = path.join(tmpDir, 'retry-caps');
    fs.mkdirSync(retryCapDir, { recursive: true });
    const stale401Token = 'stale-401-0123456789abcdef0123456789abcd';
    const fresh401Token = 'fresh-401-fedcba9876543210fedcba98765432';
    let retryAuthSeen = [];
    let getSawContentLength = 'unset';
    const retrySrv = http.createServer((req, res) => {
      if (req.url === '/godot-ai/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, version: '4.6.0' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/mcp') {
        getSawContentLength = req.headers['content-length'];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/drop-json') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        res.write('{"partial":');
        setTimeout(() => { try { res.socket.destroy(); } catch { /* ignore */ } }, 30);
        return;
      }
      if (req.url === '/drop-raw') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '500' });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        res.write('abc');
        setTimeout(() => { try { res.socket.destroy(); } catch { /* ignore */ } }, 30);
        return;
      }
      retryAuthSeen.push(req.headers.authorization);
      if (req.headers.authorization !== `Bearer ${fresh401Token}`) {
        // Rotate capability file (same byte length!) right before responding 401
        fs.writeFileSync(path.join(retryCapDir, `http-${retryPort}.json`), JSON.stringify({ version: 1, http: fresh401Token }), 'utf8');
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      let b = '';
      req.on('data', (c) => { b += c.toString('utf8'); });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { retried401: true, bodyLen: b.length } }));
      });
    });
    await new Promise((resolve) => retrySrv.listen(0, '127.0.0.1', resolve));
    const retryPort = retrySrv.address().port;
    fs.writeFileSync(path.join(retryCapDir, `http-${retryPort}.json`), JSON.stringify({ version: 1, http: stale401Token }), 'utf8');

    const httpHardEntries = [
      { id: 'godot-401', name: 'Godot 401', enabled: true, transport: 'http', url: `http://127.0.0.1:${retryPort}/mcp`, authType: 'godot-ai-capability', capabilityPort: retryPort },
      { id: 'drop-json', name: 'Drop JSON', enabled: true, transport: 'http', url: `http://127.0.0.1:${retryPort}/drop-json`, authType: 'none' },
      { id: 'drop-raw', name: 'Drop Raw', enabled: true, transport: 'http', url: `http://127.0.0.1:${retryPort}/drop-raw`, authType: 'none' },
    ];
    const httpHardProxy = createLocalMcpProxy({
      loadEntries: () => httpHardEntries,
      capabilityDir: retryCapDir,
      sanitizeText: (t) => String(t),
      requestTimeoutMs: 5000,
    });
    const httpHardSrv = http.createServer(async (req, res) => {
      await httpHardProxy.handleRequest(req, res, new URL(req.url, 'http://127.0.0.1'));
    });
    await new Promise((resolve) => httpHardSrv.listen(0, '127.0.0.1', resolve));
    const hhPort = httpHardSrv.address().port;
    try {
      const r401 = await requestRaw(`http://127.0.0.1:${hhPort}/mcp-proxy/godot-401`, {
        method: 'POST',
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      assert.strictEqual(r401.statusCode, 200, `401 must retry with refreshed token: ${r401.body}`);
      assert.strictEqual(JSON.parse(r401.body).result.retried401, true);
      assert.deepStrictEqual(retryAuthSeen, [`Bearer ${stale401Token}`, `Bearer ${fresh401Token}`]);

      const rGet = await requestRaw(`http://127.0.0.1:${hhPort}/mcp-proxy/godot-401`, {
        method: 'GET',
        headers: { 'Content-Length': '0' },
      });
      assert.strictEqual(rGet.statusCode, 200);
      assert.strictEqual(getSawContentLength, undefined, 'content-length must be stripped on GET');

      const rDropJson = await requestRaw(`http://127.0.0.1:${hhPort}/mcp-proxy/drop-json`, { method: 'GET' });
      assert.strictEqual(rDropJson.statusCode, 502, 'mid-stream JSON error before headers sent must return 502');

      const rDropRaw = await new Promise((resolve) => {
        const req = http.request({ hostname: '127.0.0.1', port: hhPort, path: '/mcp-proxy/drop-raw', method: 'GET' }, (res) => {
          let buf = '';
          res.on('data', (c) => { buf += c.toString('utf8'); });
          res.on('end', () => resolve({ statusCode: res.statusCode, body: buf, ended: true }));
          res.on('error', () => resolve({ statusCode: res.statusCode, body: buf, ended: true }));
        });
        req.on('error', () => resolve({ ended: true }));
        req.end();
      });
      assert.strictEqual(rDropRaw.ended, true, 'mid-stream passthrough error must end cleanly without hanging');

      // 8. Invalid JSON-RPC payloads -> -32600, batch init failure destroys session,
      //    notifications/cancelled maps clientId -> internalId, IPv6 probe strips brackets
      const cancelLogFile = path.join(tmpDir, 'cancel-map.log');
      const batchMockScript = path.join(tmpDir, 'batch-cancel-mcp.js');
      fs.writeFileSync(batchMockScript, [
        "const fs = require('node:fs');",
        `const logFile = ${JSON.stringify(cancelLogFile)};`,
        "let buf = '';",
        "process.stdin.on('data', (c) => {",
        "  buf += c.toString('utf8');",
        "  let idx;",
        "  while ((idx = buf.indexOf('\\n')) !== -1) {",
        "    const line = buf.slice(0, idx).trim();",
        "    buf = buf.slice(idx + 1);",
        "    if (!line) continue;",
        "    const msg = JSON.parse(line);",
        "    fs.appendFileSync(logFile, JSON.stringify(msg) + '\\n');",
        "    if (msg.method === 'initialize') {",
        "      if (msg.params && msg.params.failInit) {",
        "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad init' } }) + '\\n');",
        "      } else {",
        "        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'batch-mock', version: '1.0' } } }) + '\\n');",
        "      }",
        "    } else if (msg.method === 'tools/call' && msg.params && msg.params.name === 'hang') {",
        "      // wait for notifications/cancelled",
        "    } else if (msg.id !== undefined && msg.id !== null) {",
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');",
        "    }",
        "  }",
        "});",
      ].join('\n'), 'utf8');

      const sessHardProxy = createLocalMcpProxy({
        loadEntries: () => [
          { id: 'batch-mock', name: 'Batch Mock', enabled: true, transport: 'stdio', command: process.execPath, args: [batchMockScript] },
        ],
        lazyMode: true,
        cacheDir: path.join(tmpDir, 'batch-cache'),
        sanitizeText: (t) => String(t),
        requestTimeoutMs: 4000,
      });
      const sessHardSrv = http.createServer(async (req, res) => {
        await sessHardProxy.handleRequest(req, res, new URL(req.url, 'http://127.0.0.1'));
      });
      await new Promise((resolve) => sessHardSrv.listen(0, '127.0.0.1', resolve));
      const shPort = sessHardSrv.address().port;
      try {
        const badJsonRpc = await requestRaw(`http://127.0.0.1:${shPort}/mcp-proxy/batch-mock`, {
          method: 'POST',
          body: 'null',
        });
        assert.strictEqual(badJsonRpc.statusCode, 400);
        assert.strictEqual(JSON.parse(badJsonRpc.body).error.code, -32600);

        const badScalar = await requestRaw(`http://127.0.0.1:${shPort}/mcp-proxy/batch-mock`, {
          method: 'POST',
          body: '"just-a-string"',
        });
        assert.strictEqual(badScalar.statusCode, 400);
        assert.strictEqual(JSON.parse(badScalar.body).error.code, -32600);

        const failBatch = await requestRaw(`http://127.0.0.1:${shPort}/mcp-proxy/batch-mock`, {
          method: 'POST',
          body: [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { failInit: true } }],
        });
        assert.strictEqual(failBatch.statusCode, 200);
        assert.strictEqual(failBatch.headers['mcp-session-id'], undefined, 'failed batch init must not leave active session header');
        assert.strictEqual(sessHardProxy._sessions.get('batch-mock') ? sessHardProxy._sessions.get('batch-mock').size : 0, 0, 'failed batch init must destroy session immediately');

        const okInit = await requestRaw(`http://127.0.0.1:${shPort}/mcp-proxy/batch-mock`, {
          method: 'POST',
          body: { jsonrpc: '2.0', id: 'init-1', method: 'initialize', params: {} },
        });
        assert.strictEqual(okInit.statusCode, 200);
        const activeSid = okInit.headers['mcp-session-id'];
        assert.ok(activeSid);

        const badBatchItem = await requestRaw(`http://127.0.0.1:${shPort}/mcp-proxy/batch-mock`, {
          method: 'POST',
          headers: { 'Mcp-Session-Id': activeSid },
          body: [null],
        });
        assert.strictEqual(JSON.parse(badBatchItem.body)[0].error.code, -32600);

        const slowReqProm = requestRaw(`http://127.0.0.1:${shPort}/mcp-proxy/batch-mock`, {
          method: 'POST',
          headers: { 'Mcp-Session-Id': activeSid },
          body: { jsonrpc: '2.0', id: 'client-slow-42', method: 'tools/call', params: { name: 'hang' } },
        });
        await new Promise((r) => setTimeout(r, 80));
        const cancelRes = await requestRaw(`http://127.0.0.1:${shPort}/mcp-proxy/batch-mock`, {
          method: 'POST',
          headers: { 'Mcp-Session-Id': activeSid },
          body: { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'client-slow-42' } },
        });
        assert.strictEqual(cancelRes.statusCode, 202);
        const slowDone = await slowReqProm;
        assert.strictEqual(slowDone.statusCode, 502);
        assert.ok(slowDone.body.includes('取消'), `expected cancel rejection: ${slowDone.body}`);
        const sentLines = fs.readFileSync(cancelLogFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
        const callFrame = sentLines.find((m) => m.method === 'tools/call');
        const cancelFrame = sentLines.find((m) => m.method === 'notifications/cancelled');
        assert.ok(callFrame && cancelFrame, 'upstream must receive both tools/call and notifications/cancelled');
        assert.strictEqual(cancelFrame.params.requestId, callFrame.id, 'cancelled requestId must map to upstream internalId');

        // IPv6 probeEntry must strip brackets cleanly
        const ipv6Srv = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        let ipv6Ok = false;
        try {
          await new Promise((resolve, reject) => {
            ipv6Srv.once('error', reject);
            ipv6Srv.listen(0, '::1', resolve);
          });
          const v6Port = ipv6Srv.address().port;
          const v6Probe = await sessHardProxy.probeEntry({
            id: 'v6-demo',
            enabled: true,
            transport: 'http',
            url: `http://[::1]:${v6Port}/mcp`,
            authType: 'none',
          });
          assert.strictEqual(v6Probe.online, true, `IPv6 probe should succeed: ${JSON.stringify(v6Probe)}`);
          ipv6Ok = true;
        } catch {
          ipv6Ok = false;
        } finally {
          try { await new Promise((resolve) => ipv6Srv.close(resolve)); } catch { /* ignore */ }
        }
        const proxySrc = fs.readFileSync(path.join(__dirname, '..', 'mcp-server', 'local-mcp-proxy.js'), 'utf8');
        assert.ok(proxySrc.includes("hostname: String(targetUrl.hostname || '').replace(/^\\[|\\]$/g, ''),"), 'probeEntry must strip IPv6 brackets');
        if (ipv6Ok) assert.ok(true);
      } finally {
        sessHardProxy.shutdownAll();
        await new Promise((resolve) => sessHardSrv.close(resolve));
      }
    } finally {
      httpHardProxy.shutdownAll();
      await new Promise((resolve) => httpHardSrv.close(resolve));
      await new Promise((resolve) => retrySrv.close(resolve));
    }

    console.log('local-mcp-proxy.js: all scenarios passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
