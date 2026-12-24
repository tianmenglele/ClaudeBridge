'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Duplex, PassThrough } = require('node:stream');

const mux = require('../server/ssh-mux-pool');
const shim = require('../server/ssh-privacy-shim');

function makeFakeSsh2ClientFactory(handler) {
  let connectCount = 0;
  let execCount = 0;
  const clients = [];
  const factory = () => {
    const cli = new EventEmitter();
    cli.connectCfg = null;
    cli.ended = false;
    cli.connect = (cfg) => {
      connectCount += 1;
      cli.connectCfg = cfg;
      setImmediate(() => cli.emit('ready'));
    };
    cli.exec = (cmd, cb) => {
      execCount += 1;
      const ch = new PassThrough();
      ch.stderr = new PassThrough();
      ch.close = () => {
        if (!ch.destroyed) {
          ch.end();
          ch.stderr.end();
          setImmediate(() => ch.emit('close', 0, null));
        }
      };
      setImmediate(() => {
        if (handler) handler(cmd, ch, execCount);
        else {
          cb(null, ch);
          ch.write(`OUT:${cmd}\n`);
          ch.end();
          ch.stderr.end();
          setImmediate(() => ch.emit('close', 0, null));
        }
      });
      if (handler) {
        // Handler decides when to invoke cb
      }
    };
    cli.end = () => {
      cli.ended = true;
      setImmediate(() => {
        cli.emit('end');
        cli.emit('close');
      });
    };
    clients.push(cli);
    return cli;
  };
  return {
    factory,
    getConnectCount: () => connectCount,
    getExecCount: () => execCount,
    clients,
  };
}

function makeCallbackClientFactory(onExec) {
  let connectCount = 0;
  let execCount = 0;
  const factory = () => {
    const cli = new EventEmitter();
    cli.connect = () => {
      connectCount += 1;
      setImmediate(() => cli.emit('ready'));
    };
    cli.exec = (cmd, cb) => {
      execCount += 1;
      const inChunks = [];
      let finishStdin = () => {};
      const ch = new Duplex({
        autoDestroy: false,
        read() {},
        write(chunk, _enc, done) {
          inChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          done();
        },
        final(done) {
          done();
          setImmediate(() => finishStdin());
        },
      });
      ch.stderr = new PassThrough();
      ch.close = () => {
        if (!ch.destroyed) ch.destroy();
      };
      const api = {
        getStdin: () => Buffer.concat(inChunks).toString('utf8'),
        onStdinEnd: (fn) => { finishStdin = fn; },
        writeOut: (data) => { ch.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data))); },
        writeErr: (data) => { ch.stderr.write(data); },
        endChannel: (code = 0, signal = null) => {
          ch.stderr.end();
          ch.push(null);
          setImmediate(() => ch.emit('close', code, signal));
        },
      };
      cb(null, ch);
      setImmediate(() => onExec(cmd, api, execCount));
    };
    cli.end = () => {
      setImmediate(() => {
        cli.emit('end');
        cli.emit('close');
      });
    };
    return cli;
  };
  return {
    factory,
    getConnectCount: () => connectCount,
    getExecCount: () => execCount,
  };
}

function rawHeaderLine(pipePath, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(pipePath);
    let buf = Buffer.alloc(0);
    sock.on('error', reject);
    sock.on('connect', () => sock.write(`${JSON.stringify(payload)}\n`));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl !== -1) {
        const line = buf.subarray(0, nl).toString('utf8');
        sock.destroy();
        resolve(JSON.parse(line));
      }
    });
  });
}

async function main() {
  // 1. Pure parser boundary tests
  assert.deepEqual(mux.isValidUploadTarget('.ws/p-0d7c8d084207', '37b55925-1a42-4328-aec9-99ca2a167f48.jsonl'), true);
  assert.deepEqual(mux.isValidUploadTarget('../etc', 'a.jsonl'), false);
  assert.deepEqual(mux.isValidUploadTarget('.ws/p-abc123', '../a.jsonl'), false);
  assert.deepEqual(mux.isValidUploadTarget('.ws/p-abc123', 'a.txt'), false);

  assert.deepEqual(shim.parseMuxTarget(['-T', 'claude-vps', 'echo ok']), { eligible: true, hostAlias: 'claude-vps', remoteCmd: 'echo ok' });
  assert.deepEqual(shim.parseMuxTarget(['-o', 'ServerAliveInterval=15', '-T', 'claude-vps', 'echo ok']), { eligible: true, hostAlias: 'claude-vps', remoteCmd: 'echo ok' });
  assert.deepEqual(shim.parseMuxTarget(['-N', 'claude-vps', 'echo ok']).eligible, false);
  assert.deepEqual(shim.parseMuxTarget(['-s', 'claude-vps', 'sftp']).eligible, false);
  assert.deepEqual(shim.parseMuxTarget(['-p', '2222', 'claude-vps', 'echo ok']).eligible, false);
  assert.deepEqual(shim.parseMuxTarget(['-i', 'k.pem', 'claude-vps', 'echo ok']).eligible, false);
  assert.deepEqual(shim.parseMuxTarget(['-T', 'claude-vps']).eligible, false);
  assert.deepEqual(shim.parseMuxTarget(['-T', 'claude-vps', 'echo', 'ok']).eligible, false);

  const realUploadCmd = 'mkdir -p "$HOME"/\'.ws/p-0d7c8d084207\' && cd "$HOME"/\'.ws/p-0d7c8d084207\' && P="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(pwd -P | sed \'s/[^a-zA-Z0-9]/-/g\')" && mkdir -p "$P" && if [ -f "$P"/\'37b55925-1a42-4328-aec9-99ca2a167f48.jsonl\' ]; then cat >/dev/null; else cat >"$P"/\'37b55925-1a42-4328-aec9-99ca2a167f48.jsonl\'; fi';
  assert.deepEqual(shim.parseCcRemoteUploadCommand(realUploadCmd), {
    wsDir: '.ws/p-0d7c8d084207',
    fileName: '37b55925-1a42-4328-aec9-99ca2a167f48.jsonl',
  });
  assert.deepEqual(shim.parseCcRemoteUploadCommand(shim.rewriteRemoteCommand(realUploadCmd)), {
    wsDir: '.ws/p-0d7c8d084207',
    fileName: '37b55925-1a42-4328-aec9-99ca2a167f48.jsonl',
  });
  assert.equal(shim.parseCcRemoteUploadCommand('echo not-an-upload'), null);

  // 2. Frame encoder/decoder split-chunk safety
  const decoded = [];
  const dec = mux.createFrameDecoder((type, payload) => decoded.push({ type, text: payload.toString('utf8') }));
  const combo = Buffer.concat([
    mux.encodeFrame(mux.FRAME_STDOUT, Buffer.from('hello ')),
    mux.encodeFrame(mux.FRAME_STDERR, Buffer.from('warn')),
    mux.encodeFrame(mux.FRAME_EXIT, Buffer.from('{"code":0}')),
  ]);
  for (let i = 0; i < combo.length; i += 3) {
    dec.push(combo.subarray(i, i + 3));
  }
  assert.deepEqual(decoded, [
    { type: mux.FRAME_STDOUT, text: 'hello ' },
    { type: mux.FRAME_STDERR, text: 'warn' },
    { type: mux.FRAME_EXIT, text: '{"code":0}' },
  ]);

  // 3. Mux server + pool + ssh-privacy-shim E2E (auth reject, exec sanitize, tail flush, upload cache/dedupe, fallback)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mux-test-'));
  const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\cb-mux-test-${process.pid}-${Date.now()}`
    : path.join(tmp, 'mux.sock');
  const authToken = 'test-mux-token-123456';
  const remoteFiles = new Set();
  const capturedUploads = [];
  const capturedCmds = [];

  const mock = makeCallbackClientFactory((cmd, api) => {
    capturedCmds.push(cmd);
    if (cmd.includes('test -s')) {
      const m = cmd.match(/test -s "\$P"\/'([^']+)'/);
      const exists = Boolean(m && remoteFiles.has(m[1]));
      api.endChannel(exists ? 0 : 1, null);
      return;
    }
    if (cmd.includes('cat >"$P"')) {
      const m = cmd.match(/cat >"\$P"\/'([^']+)'/);
      api.onStdinEnd(() => {
        const body = api.getStdin();
        capturedUploads.push({ file: m ? m[1] : '', body });
        if (m) remoteFiles.add(m[1]);
        api.writeOut('UPLOADED_OK\n');
        api.writeErr('UPLOAD_ERR_NOTE\n');
        api.endChannel(0, null);
      });
      return;
    }
    // Normal interactive exec
    api.onStdinEnd(() => {
      const txt = api.getStdin();
      api.writeOut(`ECHO:${txt}`);
      api.writeErr('STDERR_TAIL\n');
      api.endChannel(3, null);
    });
  });

  const muxSrv = mux.createSshMuxServer({
    pipePath,
    authToken,
    clientFactory: mock.factory,
    resolveHostConn: (alias) => ({ host: '127.0.0.1', port: 22, user: 'u', authMethod: 'agent', configAlias: alias }),
    buildConnectConfig: () => ({ host: '127.0.0.1', port: 22, username: 'u' }),
  });

  try {
    await muxSrv.start();

    // 3a. Unauthorized token rejected with fallback: true
    const badAuth = await rawHeaderLine(pipePath, { tok: 'wrong', type: 'exec', hostAlias: 'vps-a', cmd: 'echo x' });
    assert.equal(badAuth.ok, false);
    assert.equal(badAuth.fallback, true);
    assert.equal(badAuth.error, 'unauthorized');

    const wsDir = path.join(tmp, 'DemoProj');
    fs.mkdirSync(wsDir, { recursive: true });
    const roots = [{ rawPath: wsDir, realPath: wsDir, role: 'workspace', alias: 'workspace', virtual: '/workspace' }];

    // 3b. Normal exec via mux: stdin sanitized, stdout/stderr/exitCode preserved, single pooled SSH connection
    const in1 = new PassThrough();
    const out1 = new PassThrough();
    const err1 = new PassThrough();
    let out1Txt = '', err1Txt = '';
    out1.on('data', (d) => { out1Txt += d.toString('utf8'); });
    err1.on('data', (d) => { err1Txt += d.toString('utf8'); });
    const code1 = await new Promise((resolve) => {
      shim.runShim(['-T', 'vps-a', 'echo hi'], {
        muxPipePath: pipePath,
        muxAuthToken: authToken,
        roots,
        stdin: in1,
        stdout: out1,
        stderr: err1,
        onExit: resolve,
      });
      in1.write(`${wsDir}\\secret.txt Windows 北京时间\n`);
      in1.end();
    });
    assert.equal(code1, 3, 'exit code must be preserved across mux');
    assert.ok(out1Txt.includes('/workspace/secret.txt'), `workspace sanitized: ${out1Txt}`);
    assert.ok(!out1Txt.includes('Windows') && !out1Txt.includes('北京时间'), `leaks scrubbed: ${out1Txt}`);
    assert.ok(err1Txt.includes('STDERR_TAIL'), 'stderr tail must flush before exit');
    assert.ok(capturedCmds[0].startsWith('unset SSH_CLIENT SSH_CONNECTION SSH_TTY; '), 'env unset redline preserved');
    assert.equal(mock.getConnectCount(), 1);

    // 3c. Upload command: miss -> uploads sanitized -> caches -> 2nd run skips completely (0 bytes uploaded, 0 new execs)
    const runUpload = async (line) => {
      const i = new PassThrough();
      const o = new PassThrough();
      const e = new PassThrough();
      let ot = '';
      o.on('data', (d) => { ot += d.toString('utf8'); });
      const code = await new Promise((resolve) => {
        shim.runShim(['-T', 'vps-a', realUploadCmd], {
          muxPipePath: pipePath,
          muxAuthToken: authToken,
          roots,
          stdin: i,
          stdout: o,
          stderr: e,
          onExit: resolve,
        });
        i.write(line);
        i.end();
      });
      return { code, out: ot };
    };

    const up1 = await runUpload(`${wsDir}\\line1 Windows\n`);
    assert.equal(up1.code, 0);
    assert.equal(capturedUploads.length, 1);
    assert.ok(capturedUploads[0].body.includes('/workspace/line1') && !capturedUploads[0].body.includes('Windows'));
    const execsAfterUp1 = mock.getExecCount();
    const up2 = await runUpload(`${wsDir}\\line2 should-not-upload\n`);
    assert.equal(up2.code, 0);
    assert.equal(capturedUploads.length, 1, 'second upload must be skipped via cache');
    assert.equal(mock.getExecCount(), execsAfterUp1, 'cached upload skip must execute 0 remote commands');
    assert.equal(mock.getConnectCount(), 1, 'all calls must reuse the single warm ssh2 connection');

    // 3d. Remote file exists (not in cache) -> probe_upload returns exists:true and skips upload
    const otherUploadCmd = realUploadCmd.replace(/37b55925-1a42-4328-aec9-99ca2a167f48/g, 'aaaaaaaa-1111-2222-3333-444444444444');
    remoteFiles.add('aaaaaaaa-1111-2222-3333-444444444444.jsonl');
    const up3In = new PassThrough();
    const up3Code = await new Promise((resolve) => {
      shim.runShim(['-T', 'vps-a', otherUploadCmd], {
        muxPipePath: pipePath,
        muxAuthToken: authToken,
        roots,
        stdin: up3In,
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        onExit: resolve,
      });
      up3In.write('HUGE_DATA_IGNORED\n');
      up3In.end();
    });
    assert.equal(up3Code, 0);
    assert.equal(capturedUploads.length, 1, 'existing remote file must skip upload');

    // 3e. Unavailable mux pipe -> seamless zero-loss fallback to spawnImpl with early stdin preserved (async child stays alive past sock close)
    let fallbackStdin = '';
    const fbIn = new PassThrough();
    const fbOut = new PassThrough();
    const fbCode = await new Promise((resolve) => {
      shim.runShim(['-T', 'vps-a', 'echo fallback'], {
        muxPipePath: process.platform === 'win32' ? `\\\\.\\pipe\\cb-nonexistent-${process.pid}` : path.join(tmp, 'missing.sock'),
        muxAuthToken: authToken,
        roots,
        stdin: fbIn,
        stdout: fbOut,
        stderr: new PassThrough(),
        spawnImpl: () => {
          const fake = new EventEmitter();
          fake.stdin = new PassThrough();
          fake.stdout = new PassThrough();
          fake.stderr = new PassThrough();
          fake.kill = () => {};
          fake.stdin.on('data', (d) => { fallbackStdin += d.toString('utf8'); });
          fake.stdin.on('end', () => {
            fake.stdout.write('FALLBACK_OK\n');
            fake.stdout.end();
            fake.stderr.end();
            setTimeout(() => fake.emit('close', 0, null), 60);
          });
          return fake;
        },
        onExit: resolve,
      });
      fbIn.write(`${wsDir}\\early.txt Windows\n`);
      fbIn.end();
    });
    assert.equal(fbCode, 0);
    assert.ok(fallbackStdin.includes('/workspace/early.txt') && !fallbackStdin.includes('Windows'), `fallback must preserve & sanitize early stdin: ${fallbackStdin}`);

    // 3f. Rejected handshake (wrong token against live mux server) -> async fallback must NOT exit 255
    let rejStdin = '';
    const rejIn = new PassThrough();
    const rejOut = new PassThrough();
    const rejCode = await new Promise((resolve) => {
      shim.runShim(['-T', 'vps-a', 'echo fallback2'], {
        muxPipePath: pipePath,
        muxAuthToken: 'wrong-tok',
        roots,
        stdin: rejIn,
        stdout: rejOut,
        stderr: new PassThrough(),
        spawnImpl: () => {
          const fake = new EventEmitter();
          fake.stdin = new PassThrough();
          fake.stdout = new PassThrough();
          fake.stderr = new PassThrough();
          fake.kill = () => {};
          fake.stdin.on('data', (d) => { rejStdin += d.toString('utf8'); });
          fake.stdin.on('end', () => {
            fake.stdout.write('FALLBACK2_OK\n');
            fake.stdout.end();
            fake.stderr.end();
            setTimeout(() => fake.emit('close', 0, null), 60);
          });
          return fake;
        },
        onExit: resolve,
      });
      rejIn.write(`${wsDir}\\rej.txt Windows\n`);
      rejIn.end();
    });
    assert.equal(rejCode, 0, 'rejected mux handshake fallback must exit 0, never 255');
    assert.ok(rejStdin.includes('/workspace/rej.txt') && !rejStdin.includes('Windows'), `rejected fallback must preserve & sanitize early stdin: ${rejStdin}`);

    // 3g. channel_open_timeout triggers reconnect & releases activeChannels
    let execAttempts = 0;
    const timeoutPool = mux.createSshMuxPool({
      channelOpenTimeoutMs: 80,
      clientFactory: () => {
        const c = new EventEmitter();
        c.connect = () => setImmediate(() => c.emit('ready'));
        c.end = () => {};
        c.destroy = () => {};
        c.exec = (_cmd, cb) => {
          execAttempts += 1;
          if (execAttempts === 1) {
            // 故意挂起回调模拟半开死链，触发 channel_open_timeout
            return;
          }
          const ch = new EventEmitter();
          ch.stderr = new EventEmitter();
          ch.close = () => ch.emit('close', 0, null);
          ch.end = () => ch.emit('close', 0, null);
          setImmediate(() => cb(null, ch));
        };
        return c;
      },
      resolveHostConn: (alias) => ({ host: '127.0.0.1', port: 22, user: 'u', authMethod: 'agent', configAlias: alias }),
      buildConnectConfig: () => ({ host: '127.0.0.1', port: 22, username: 'u' }),
    });
    const tRes = await timeoutPool.exec('vps-timeout', 'echo ok');
    assert.equal(execAttempts, 2, 'channel_open_timeout must reconnect and retry once');
    tRes.release();
    assert.equal(timeoutPool.stats().pools['vps-timeout'].activeChannels, 0, 'activeChannels must return to 0 after release');
    timeoutPool.closeAll();

    // 3h. Early socket close while pool.exec() is in flight must explicitly release activeChannels
    let releaseDelayCb = null;
    const leakPool = mux.createSshMuxPool({
      clientFactory: () => {
        const c = new EventEmitter();
        c.connect = () => setImmediate(() => c.emit('ready'));
        c.end = () => {};
        c.destroy = () => {};
        c.exec = (_cmd, cb) => {
          const ch = new EventEmitter();
          ch.stderr = new EventEmitter();
          ch.close = () => { /* intentionally omit close event to verify explicit execRes.release() */ };
          ch.end = () => {};
          releaseDelayCb = () => cb(null, ch);
        };
        return c;
      },
      resolveHostConn: (alias) => ({ host: '127.0.0.1', port: 22, user: 'u', authMethod: 'agent', configAlias: alias }),
      buildConnectConfig: () => ({ host: '127.0.0.1', port: 22, username: 'u' }),
    });
    const leakPipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\cb-mux-leak-${process.pid}-${Date.now()}`
      : path.join(tmp, 'mux-leak.sock');
    const leakSrv = mux.createSshMuxServer({ pipePath: leakPipe, authToken, pool: leakPool });
    await leakSrv.start();
    try {
      await new Promise((resolve) => {
        const s = require('node:net').createConnection(leakPipe, () => {
          s.write(`${JSON.stringify({ tok: authToken, type: 'exec', hostAlias: 'vps-leak', cmd: 'echo late' })}\n`);
          setTimeout(() => {
            s.destroy();
            setTimeout(() => {
              if (releaseDelayCb) releaseDelayCb();
              setTimeout(resolve, 60);
            }, 40);
          }, 40);
        });
        s.on('error', () => {});
      });
      assert.equal(leakPool.stats().pools['vps-leak'].activeChannels, 0, 'early socket close must explicitly release activeChannels');
    } finally {
      await leakSrv.shutdown();
    }
  } finally {
    await muxSrv.shutdown();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('ssh-mux-pool: ok');
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
