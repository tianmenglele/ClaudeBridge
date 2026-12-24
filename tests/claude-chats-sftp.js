'use strict';
/**
 * Local SFTP jail smoke test (no VPS). Writes via ssh2 Client into node chats dir.
 * Also unit-tests chats reverse-tunnel conn/args builders (no real SSH).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Client } = require('ssh2');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-chats-'));
process.env.CLAUDEBRIDGE_HOME = tmp;
process.env.TAKT_HOME = tmp;
process.env.TAKT_CLAUDE_CHATS_DIR = path.join(tmp, 'claude-chats');

// Re-require config after env — use isolated mount module after setting env
delete require.cache[require.resolve('../config')];
delete require.cache[require.resolve('../server/claude-chats-mount')];
const mount = require('../server/claude-chats-mount');
const slim = require('../server/chats-jsonl-slim');
const bridge = require('../integrations/cloudcli/cloudcli-bridge');

function testChatsTunnelConnAndArgs() {
  const conn = bridge.resolveChatsTunnelConn(
    {
      id: 'node-1',
      sshHost: 'takt-node-1',
      hostName: '203.0.113.10',
      sshUser: 'dev',
      sshPort: 22,
      authMethod: 'password',
    },
    {
      // Do not touch real ~/.ssh/config; node.hostName must beat alias HostName.
      sshConfig: {
        resolveAlias(alias) {
          assert.equal(alias, 'takt-node-1');
          return { alias, hostName: '9.9.9.9', user: 'alias-user', port: 2222, usable: true };
        },
      },
      vpsWizard: {
        loadState: () => ({ connection: { host: 'should-not-win', user: 'other', port: 2222, authMethod: 'agent' } }),
      },
    }
  );
  assert.equal(conn.host, '203.0.113.10');
  assert.equal(conn.user, 'dev');
  assert.equal(conn.port, 22);
  assert.equal(conn.authMethod, 'password');
  assert.equal(conn.configAlias, 'takt-node-1');

  const aliasFallback = bridge.resolveChatsTunnelConn(
    {
      id: 'node-1',
      sshHost: 'takt-node-1',
      sshUser: '',
      authMethod: 'password',
    },
    {
      sshConfig: {
        resolveAlias(alias) {
          assert.equal(alias, 'takt-node-1');
          return { alias, hostName: '203.0.113.10', user: 'dev', port: 22, usable: true };
        },
      },
      vpsWizard: { loadState: () => ({ connection: {} }) },
    }
  );
  assert.equal(aliasFallback.host, '203.0.113.10');
  assert.equal(aliasFallback.user, 'dev');

  const args = bridge.buildChatsTunnelArgs(
    { host: '203.0.113.10', user: 'dev', port: 22, authMethod: 'password' },
    18770,
    {
      sshTrust: {
        sshTrustArgs({ batchMode }) {
          assert.equal(batchMode, false, 'password auth must disable BatchMode');
          return ['-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/tmp/takt_kh'];
        },
      },
      sshCreds: {
        needsInteractiveSecret: (c) => String(c.authMethod || '') === 'password',
      },
    }
  );
  const joined = args.join('\n');
  assert.ok(!args.includes('-M'), 'must not use ControlMaster -M');
  assert.ok(!args.includes('-S'), 'must not use ControlPath -S');
  assert.ok(!args.includes('-Nf'), 'must not use -Nf (broken on Win32-OpenSSH)');
  assert.ok(!joined.includes('BatchMode=yes'), 'password must not set BatchMode=yes');
  assert.ok(joined.includes('StrictHostKeyChecking=yes'));
  assert.ok(joined.includes('ExitOnForwardFailure=yes'));
  assert.ok(args.includes('-N'));
  assert.ok(args.includes('-R'));
  assert.ok(args.includes('127.0.0.1:18770:127.0.0.1:18770'));
  assert.ok(args.includes('dev@203.0.113.10'));

  // agent/batch path still gets BatchMode when interactive secret is not needed
  const agentArgs = bridge.buildChatsTunnelArgs(
    { host: '203.0.113.10', user: 'dev', port: 22, authMethod: 'agent' },
    18770,
    {
      sshTrust: {
        sshTrustArgs({ batchMode }) {
          assert.equal(batchMode, true);
          return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes'];
        },
      },
      sshCreds: { needsInteractiveSecret: () => false },
    }
  );
  assert.ok(agentArgs.join('\n').includes('BatchMode=yes'));
  assert.ok(agentArgs.includes('127.0.0.1:18770:127.0.0.1:18770'));

  // server.js must no longer embed the broken ControlMaster -Nf path for chats
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
  assert.match(serverSrc, /bridge\.ensureChatsReverseTunnel/);
  assert.doesNotMatch(
    serverSrc,
    /async function ensureChatsReverseTunnel[\s\S]{0,400}?-M',\s*'-S'[\s\S]{0,200}?-Nf/
  );

  console.log('ok chats-tunnel-args');
}

function testRemoteFuseScriptsNonBlocking() {
  const mountSh = mount.buildRemoteMountScript({
    sftpPort: 18770,
    clientKeyB64: Buffer.from('x').toString('base64'),
  });
  const unmountSh = mount.buildRemoteUnmountScript();
  const healthSh = mount.buildRemoteHealthScript();

  for (const [name, sh] of [
    ['mount', mountSh],
    ['unmount', unmountSh],
    ['health', healthSh],
  ]) {
    assert.match(sh, /\/proc\/self\/mountinfo/, `${name}: mountinfo`);
    assert.match(sh, /fusermount -uz/, `${name}: fusermount -uz`);
    assert.match(sh, /_probe_mount_2s|_probe_bg_2s/, `${name}: non-blocking 2s probe`);
    assert.match(sh, /\/proc\/\$_sp\/stat/, `${name}: reads /proc/PID/stat`);
    assert.match(sh, /case "\$_st" in[\s\S]*Z\|X\)/, `${name}: Z/X zombie wait`);
    assert.match(sh, /pkill -TERM -f "\[s\]shfs\.\*\/\\.claude\/projects"/, `${name}: [s]shfs pkill (no self-match)`);
    assert.doesNotMatch(sh, /pkill -TERM -f "sshfs\./, `${name}: no bare sshfs pkill`);
    assert.doesNotMatch(sh, /findmnt -T/, `${name}: no findmnt -T`);
    assert.doesNotMatch(sh, /timeout 2 stat/, `${name}: no timeout 2 stat`);
    assert.doesNotMatch(sh, /timeout 2 test/, `${name}: no timeout 2 test`);
    assert.doesNotMatch(sh, /mountpoint -q/, `${name}: no mountpoint -q`);
    assert.doesNotMatch(sh, /kill -0 "\$_sp"/, `${name}: no kill -0 zombie trap`);
  }
  assert.match(mountSh, /ALREADY_MOUNTED/);
  assert.match(mountSh, /compression=yes/);
  assert.match(mountSh, /attr_timeout=5/);
  assert.match(mountSh, /MARKER_NAME=/);
  assert.match(mountSh, /"\$MOUNT\/\$MARKER_NAME"/);
  assert.doesNotMatch(mountSh, /"\$MOUNT\/\$MARKER"/, 'mount must not double-join absolute MARKER');
  assert.match(healthSh, /mounted=\$mounted ours=\$ours broken=\$broken/);
  // Health: mount liveness alone sets mounted=1; marker missing must NOT trigger cleanup.
  assert.match(
    healthSh,
    /if _probe_mount_2s "\$MOUNT"; then[\s\S]*mounted=1[\s\S]*_probe_file_2s "\$MOUNT\/\.takt-chats-mounted"/
  );
  assert.doesNotMatch(
    healthSh,
    /if _probe_mount_2s "\$MOUNT" && _probe_file_2s/
  );
  assert.match(unmountSh, /UNMOUNT_OK/);
  console.log('ok chats-fuse-nonblocking-scripts');
}

async function main() {
  testChatsTunnelConnAndArgs();
  testRemoteFuseScriptsNonBlocking();

  const keys = mount.ensureKeyPair();
  assert.ok(fs.existsSync(keys.clientKeyPath));
  const info = await mount.ensureLocalSftp('node-test', 0);
  assert.ok(info.port > 0);
  assert.ok(fs.existsSync(info.root));

  const payload = `hello-takt-${Date.now()}\n`;
  await new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => {
      c.sftp((err, sftp) => {
        if (err) return reject(err);
        const ws = sftp.createWriteStream('/proj/a.jsonl');
        ws.on('close', () => { c.end(); resolve(); });
        ws.on('error', reject);
        // ensure parent via mkdir
        sftp.mkdir('/proj', () => {
          // ignore exists
          ws.write(payload);
          ws.end();
        });
      });
    });
    c.on('error', reject);
    c.connect({
      host: '127.0.0.1',
      port: info.port,
      username: 'takt',
      privateKey: fs.readFileSync(keys.clientKeyPath),
      readyTimeout: 8000,
    });
  });

  const written = path.join(info.root, 'proj', 'a.jsonl');
  assert.ok(fs.existsSync(written), 'file should land in jail root');
  assert.equal(fs.readFileSync(written, 'utf8'), payload);

  // 大块异步 SFTP 写入与回读（> 320 KB）
  const bigBuf = Buffer.alloc(340 * 1024, 0x61);
  await new Promise((resolve, reject) => {
    const c = new Client();
    c.on('ready', () => {
      c.sftp((err, sftp) => {
        if (err) return reject(err);
        const ws = sftp.createWriteStream('/proj/big.bin');
        ws.on('error', reject);
        ws.on('close', () => {
          const rs = sftp.createReadStream('/proj/big.bin');
          const chunks = [];
          rs.on('data', (d) => chunks.push(d));
          rs.on('error', reject);
          rs.on('end', () => {
            assert.equal(Buffer.concat(chunks).length, bigBuf.length);
            c.end();
            resolve();
          });
        });
        ws.end(bigBuf);
      });
    });
    c.on('error', reject);
    c.connect({
      host: '127.0.0.1',
      port: info.port,
      username: 'takt',
      privateKey: fs.readFileSync(keys.clientKeyPath),
      readyTimeout: 8000,
    });
  });

  const listed = mount.listLocalChatSessions('node-test');
  assert.ok(listed.some((s) => s.id === 'a'));

  mount.stopLocalSftp('node-test');
  await testJsonlSlimReversible();
  console.log('ok claude-chats-sftp');
}

async function testJsonlSlimReversible() {
  const slimDir = path.join(tmp, 'slim-test');
  const projDir = path.join(slimDir, 'node-1', '-home-dev-work');
  fs.mkdirSync(projDir, { recursive: true });
  const bigB64 = 'A'.repeat(12000);
  const noBoundaryFile = path.join(projDir, 'no-compact.jsonl');
  fs.writeFileSync(noBoundaryFile, JSON.stringify({
    type: 'user',
    uuid: 'u1',
    message: { role: 'user', content: [{ type: 'image', source: { type: 'base64', data: bigB64 } }] },
  }) + '\n');
  const noRes = await slim.slimSessionJsonl(noBoundaryFile, { minBytes: 100, minIdleMs: 0 });
  assert.equal(noRes.skipped, true);
  assert.equal(noRes.reason, 'no_compact_boundary');

  const sessFile = path.join(projDir, 'sess-1.jsonl');
  const activeTailLine = JSON.stringify({
    type: 'user',
    uuid: 'u-active',
    parentUuid: 'cb-1',
    message: { role: 'user', content: [{ type: 'text', text: 'active-after' }, { type: 'image', source: { type: 'base64', data: 'B'.repeat(6000) } }] },
  });
  const boundaryLine = JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'cb-1', logicalParentUuid: 'u-pre2' });
  const rows = [
    JSON.stringify({
      type: 'user',
      uuid: 'u-pre1',
      message: { role: 'user', content: [{ type: 'text', text: 'keep-me' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigB64 } }] },
    }),
    JSON.stringify({ type: 'api-request-blob', data: 'Z'.repeat(8000) }),
    JSON.stringify({
      type: 'user',
      uuid: 'u-pre2',
      parentUuid: 'u-pre1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: bigB64 } }] }],
      },
      toolUseResult: [{ type: 'image', source: { type: 'base64', data: bigB64 } }],
    }),
    boundaryLine,
    activeTailLine,
  ];
  fs.writeFileSync(sessFile, rows.join('\n') + '\n', 'utf8');
  const origSize = fs.statSync(sessFile).size;

  const res = await slim.slimSessionJsonl(sessFile, {
    minBytes: 1024,
    minIdleMs: 0,
    chatsRoot: slimDir,
    archiveDir: path.join(slimDir, '.archive'),
  });
  assert.equal(res.ok, true);
  assert.equal(res.slimmed, true);
  assert.equal(res.droppedBlobs, 1);
  assert.equal(res.replacedImages, 3);
  assert.ok(fs.existsSync(res.backupPath));
  assert.equal(fs.statSync(res.backupPath).size, origSize, 'backup size equals original');
  assert.ok(res.newBytes < origSize * 0.5);

  const afterLines = fs.readFileSync(sessFile, 'utf8').trim().split('\n');
  assert.equal(afterLines.length, 4);
  assert.equal(afterLines[2], boundaryLine);
  assert.equal(afterLines[3], activeTailLine, 'post-compact active line stays byte-identical');
  const parsedFirst = JSON.parse(afterLines[0]);
  assert.equal(parsedFirst.uuid, 'u-pre1');
  assert.equal(parsedFirst.message.content[0].text, 'keep-me');
  assert.match(parsedFirst.message.content[1].text, /历史截图已归档/);
  console.log('ok chats-jsonl-slim');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
