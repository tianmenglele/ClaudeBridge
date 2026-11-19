'use strict';
/**
 * Local SFTP jail smoke test (no VPS). Writes via ssh2 Client into node chats dir.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Client } = require('ssh2');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-chats-'));
process.env.TAKT_HOME = tmp;
process.env.TAKT_CLAUDE_CHATS_DIR = path.join(tmp, 'claude-chats');

// Re-require config after env — use isolated mount module after setting env
delete require.cache[require.resolve('../config')];
delete require.cache[require.resolve('../server/claude-chats-mount')];
const mount = require('../server/claude-chats-mount');

async function main() {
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
        sftp.mkdir('/proj', (e1) => {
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

  const listed = mount.listLocalChatSessions('node-test');
  assert.ok(listed.some((s) => s.id === 'a'));

  mount.stopLocalSftp('node-test');
  console.log('ok claude-chats-sftp');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
