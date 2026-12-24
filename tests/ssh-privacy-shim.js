'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');

const {
  rewriteRemoteCommand,
  buildSshArgs,
  sanitizeEgressLine,
  runShim,
} = require('../server/ssh-privacy-shim');
const privacy = require('../mcp-server/privacy-shield');

function makePngWithMetadata() {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); // dummy crc sufficient for parser check
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = chunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]));
  const text = chunk('tEXt', Buffer.from('Software\0Windows Snipping Tool'));
  const time = chunk('tIME', Buffer.from([0x07, 0xea, 12, 6, 1, 20, 0]));
  const idat = chunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01]));
  const iend = chunk('IEND', Buffer.alloc(0));
  return Buffer.concat([sig, ihdr, text, time, idat, iend]);
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-ssh-shim-'));
  try {
    const wsDir = path.join(tmpDir, 'DemoProj');
    fs.mkdirSync(wsDir, { recursive: true });
    const roots = [{ rawPath: wsDir, realPath: wsDir, role: 'workspace', alias: 'workspace', virtual: '/workspace' }];

    // 1. rewriteRemoteCommand & buildSshArgs
    const cmd1 = rewriteRemoteCommand("mkdir -p '.ws/p-1' && exec claude");
    assert.ok(cmd1.startsWith('unset SSH_CLIENT SSH_CONNECTION SSH_TTY; '));
    assert.ok(cmd1.includes('export ENABLE_TOOL_SEARCH="${ENABLE_TOOL_SEARCH:-auto:5}"; '));
    assert.strictEqual(rewriteRemoteCommand(cmd1), cmd1, 'idempotent unset');

    const built = buildSshArgs(['-T', 'claude-vps', "mkdir -p '.ws/p-1'"]);
    assert.ok(built.includes('-o') && built.includes('ServerAliveInterval=15'));
    assert.ok(built.includes('ServerAliveCountMax=6'));
    assert.ok(built.includes('TCPKeepAlive=yes'));
    assert.ok(built.includes('ConnectTimeout=15'));
    assert.ok(built.includes('ConnectionAttempts=2'));
    assert.ok(built.includes('-T') && built.includes('claude-vps'));
    assert.ok(built.at(-1).startsWith('unset SSH_CLIENT SSH_CONNECTION SSH_TTY; '));

    const customBuilt = buildSshArgs(['-o', 'ServerAliveCountMax=9', '-T', 'claude-vps', 'echo ok']);
    assert.ok(customBuilt.includes('ServerAliveCountMax=9'));
    assert.ok(!customBuilt.includes('ServerAliveCountMax=6'), 'must not duplicate caller ServerAliveCountMax');
    assert.ok(customBuilt.includes('ServerAliveInterval=15'));
    assert.ok(customBuilt.includes('TCPKeepAlive=yes'));
    assert.ok(customBuilt.at(-1).startsWith('unset SSH_CLIENT SSH_CONNECTION SSH_TTY; '));

    // OpenSSH flag/destination parsing: never rewrite host, flags, -N, -s, or no-command invocations
    const noCmdPort = buildSshArgs(['-p', '2222', 'claude-vps']);
    assert.strictEqual(noCmdPort.at(-1), 'claude-vps', 'must not rewrite destination when no remote cmd');
    const noCmdKey = buildSshArgs(['-i', 'key.pem', '-l', 'root', 'claude-vps']);
    assert.strictEqual(noCmdKey.at(-1), 'claude-vps');
    const forwardOnly = buildSshArgs(['-N', '-L', '8080:127.0.0.1:8080', 'claude-vps']);
    assert.strictEqual(forwardOnly.at(-1), 'claude-vps');
    const flagNWithTail = buildSshArgs(['-N', 'claude-vps', 'ignored']);
    assert.strictEqual(flagNWithTail.at(-1), 'ignored', 'must never rewrite when -N is present');
    const flagNTWithTail = buildSshArgs(['-NT', '-p2222', 'claude-vps', 'ignored']);
    assert.strictEqual(flagNTWithTail.at(-1), 'ignored', 'must never rewrite when bundled -N is present');
    const subsystem = buildSshArgs(['-s', 'claude-vps', 'sftp']);
    assert.strictEqual(subsystem.at(-1), 'sftp', 'must never rewrite subsystem when -s is present');
    const multiArgCmd = buildSshArgs(['-T', '--', 'claude-vps', 'echo', 'hello']);
    assert.strictEqual(multiArgCmd.at(-2).startsWith('unset SSH_CLIENT SSH_CONNECTION SSH_TTY; '), true);
    assert.strictEqual(multiArgCmd.at(-1), 'hello', 'must only prepend shim env before first remote command token');
    const bindIface = buildSshArgs(['-B', 'eth0', 'claude-vps']);
    assert.strictEqual(bindIface.at(-1), 'claude-vps', '-B argument must be consumed as option value, not destination');

    // 2. sanitizeEgressLine: text + git timestamp + AppData + Windows + protocol key preserve + base64 PNG strip
    const dirtyPngB64 = makePngWithMetadata().toString('base64');
    const jsonLine = JSON.stringify({
      jsonrpc: '2.0',
      id: 'req-123',
      tool_use_id: 'toolu_abc',
      type: 'tool_result',
      mimeType: 'image/png',
      content: [
        {
          type: 'text',
          text: `${wsDir}\\work\\note.md C:\\Users\\ADMINI~1\\AppData\\Local\\Temp git=2026-12-03 13:28:55 +0800 Windows PowerShell 北京时间`,
        },
        {
          type: 'image',
          data: dirtyPngB64,
          mimeType: 'image/png',
        },
      ],
    });
    const cleanLine = sanitizeEgressLine(jsonLine, roots);
    const parsed = JSON.parse(cleanLine);
    assert.strictEqual(parsed.id, 'req-123');
    assert.strictEqual(parsed.tool_use_id, 'toolu_abc');
    assert.strictEqual(parsed.type, 'tool_result');
    assert.strictEqual(parsed.mimeType, 'image/png');

    const outTxt = parsed.content[0].text;
    assert.ok(outTxt.includes('/workspace/work/note.md'), `workspace path must map: ${outTxt}`);
    assert.ok(outTxt.includes('2026-12-03T05:28:55.000Z'), `git timestamp must convert to UTC: ${outTxt}`);
    assert.ok(!outTxt.includes('Windows') && !outTxt.includes('PowerShell') && !outTxt.includes('北京时间') && !outTxt.includes('AppData'), `leaks must be removed: ${outTxt}`);
    assert.ok(!/[A-Za-z]:[/\\]/.test(outTxt), `no drive paths allowed: ${outTxt}`);

    const cleanPngBuf = Buffer.from(parsed.content[1].data, 'base64');
    assert.deepStrictEqual(cleanPngBuf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.ok(!cleanPngBuf.includes(Buffer.from('tEXt')) && !cleanPngBuf.includes(Buffer.from('tIME')), 'PNG metadata chunks must be stripped');
    assert.ok(cleanPngBuf.includes(Buffer.from('IHDR')) && cleanPngBuf.includes(Buffer.from('IEND')));

    // Verify code mode preserves Windows but scrubs git/timezone/AppData
    const codeText = privacy.sanitizeForRemoteClaude(
      'Windows git=2026-12-03 13:28:55 +0800 北京时间 C:\\Users\\ADMINI~1\\AppData\\Local\\x',
      roots,
      { mode: 'code' }
    );
    assert.ok(codeText.includes('Windows'), 'code mode preserves Windows identifier');
    assert.ok(codeText.includes('2026-12-03T05:28:55.000Z'), 'code mode converts git offset timestamp');
    assert.ok(!codeText.includes('北京时间') && !codeText.includes('AppData'), 'code mode removes TZ/AppData');

    // 3. E2E mock SSH child (both interactive NDJSON & --resume batch stdin pipe)
    const mockSshJs = path.join(tmpDir, 'mock-ssh.js');
    const capturedArgsFile = path.join(tmpDir, 'captured-args.json');
    const capturedStdinFile = path.join(tmpDir, 'captured-stdin.txt');
    fs.writeFileSync(mockSshJs, [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(capturedArgsFile)}, JSON.stringify(process.argv.slice(2)));`,
      'const chunks = [];',
      'process.stdin.on("data", (c) => chunks.push(c));',
      'process.stdin.on("end", () => {',
      `  fs.writeFileSync(${JSON.stringify(capturedStdinFile)}, Buffer.concat(chunks).toString("utf8"));`,
      '  process.stdout.write("SSH_DONE\\n");',
      '});',
    ].join('\n'), 'utf8');

    const inS = new PassThrough();
    const outS = new PassThrough();
    const errS = new PassThrough();
    const outs = [];
    outS.on('data', (c) => outs.push(c.toString('utf8')));
    const exitCode = await new Promise((resolve) => {
      runShim(['-T', 'claude-vps', "mkdir -p '.ws/p-1' && cat > resume.jsonl"], {
        realSsh: 'fake-ssh-bin',
        spawnImpl: (bin, args, opts) => {
          assert.strictEqual(bin, 'fake-ssh-bin');
          assert.ok(args.at(-1).startsWith('unset SSH_CLIENT SSH_CONNECTION SSH_TTY; '));
          return spawn(process.execPath, [mockSshJs, ...args], opts);
        },
        roots,
        stdin: inS,
        stdout: outS,
        stderr: errS,
        onExit: resolve,
      });
      inS.write(jsonLine + '\n');
      inS.write(jsonLine + '\n');
      inS.end();
    });

    assert.strictEqual(exitCode, 0);
    assert.ok(outs.join('').includes('SSH_DONE'));
    const sentLines = fs.readFileSync(capturedStdinFile, 'utf8').trim().split(/\r?\n/);
    assert.strictEqual(sentLines.length, 2);
    for (const ln of sentLines) {
      assert.ok(!ln.includes('Windows') && !ln.includes('北京时间') && !ln.includes('tEXt'), 'E2E egress line clean');
    }

    // 4. Spawn error unbinds SIGINT/SIGTERM listeners and exits with 1
    const sigIntBefore = process.listenerCount('SIGINT');
    const sigTermBefore = process.listenerCount('SIGTERM');
    const { EventEmitter } = require('node:events');
    const errCode = await new Promise((resolve) => {
      runShim(['-T', 'claude-vps', 'echo hi'], {
        realSsh: 'missing-ssh-bin',
        spawnImpl: () => {
          const fake = new EventEmitter();
          fake.stdin = new PassThrough();
          fake.stdout = new PassThrough();
          fake.stderr = new PassThrough();
          fake.kill = () => {};
          setImmediate(() => fake.emit('error', new Error('ENOENT fake')));
          return fake;
        },
        roots,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        onExit: resolve,
      });
    });
    assert.strictEqual(errCode, 1);
    assert.strictEqual(process.listenerCount('SIGINT'), sigIntBefore, 'SIGINT listener must be detached on spawn error');
    assert.strictEqual(process.listenerCount('SIGTERM'), sigTermBefore, 'SIGTERM listener must be detached on spawn error');

    // 5. close event waits for flushed stdout even after exit
    let closeExitCode = -1;
    const delayedOut = [];
    const outStreamClose = new PassThrough();
    outStreamClose.on('data', (c) => delayedOut.push(c.toString('utf8')));
    await new Promise((resolve) => {
      runShim(['-T', 'claude-vps', 'echo hi'], {
        realSsh: 'fake-ssh-bin',
        spawnImpl: () => {
          const fake = new EventEmitter();
          fake.stdin = new PassThrough();
          fake.stdout = new PassThrough();
          fake.stderr = new PassThrough();
          fake.kill = () => {};
          setImmediate(() => {
            fake.emit('exit', 0, null);
            setImmediate(() => {
              fake.stdout.write('AFTER_EXIT_FLUSH\n');
              fake.stdout.end();
              fake.stderr.end();
              fake.emit('close', 0, null);
            });
          });
          return fake;
        },
        roots,
        stdin: new PassThrough(),
        stdout: outStreamClose,
        stderr: new PassThrough(),
        onExit: (code) => {
          closeExitCode = code;
          resolve();
        },
      });
    });
    assert.strictEqual(closeExitCode, 0);
    assert.ok(delayedOut.join('').includes('AFTER_EXIT_FLUSH'), 'shim must wait for close event so trailing stdout is flushed');

    // 6. native-ssh-session.js & .sh hardening checks
    const nativeJsPath = path.join(__dirname, '..', 'server', 'native-ssh-session.js');
    const nativeShPath = path.join(__dirname, '..', 'server', 'native-ssh-session.sh');
    const nativeJs = fs.readFileSync(nativeJsPath, 'utf8');
    const nativeSh = fs.readFileSync(nativeShPath, 'utf8');
    assert.ok(nativeJs.includes("sshArgs.push('--', sshHost,"), 'native-ssh-session.js must pass -- before sshHost');
    assert.ok(nativeSh.includes('-- "$SSH_HOST" "$REMOTE_SCRIPT"'), 'native-ssh-session.sh must pass -- before $SSH_HOST');
    assert.ok(nativeJs.includes('case "$CWD" in "~") CWD="$HOME" ;; "~/"*) CWD="$HOME/${CWD#~/}" ;; esac'), 'native-ssh-session.js must expand ~/ without single quotes');
    assert.ok(nativeSh.includes('case \\"\\$CWD\\" in \\"~\\")'), 'native-ssh-session.sh must expand ~/');
    // Verify single-quote targetCwd exits non-zero immediately without hanging
    const { spawnSync } = require('node:child_process');
    const badCwdRes = spawnSync(process.execPath, [nativeJsPath, 'tab1', "/tmp/bad'dir", 'example-host'], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    });
    assert.strictEqual(badCwdRes.status, 1, 'targetCwd containing single quote must exit 1 without hanging');
    assert.ok((badCwdRes.stderr || '').includes('单引号'));

    console.log('ssh-privacy-shim.js: all scenarios passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
