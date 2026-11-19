'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { Server, utils } = require('ssh2');

const PASSWORD = 'TaktTest!Pass-2026';
const PASSPHRASE = 'TaktKey#Phrase-2026';

function keygen(file, passphrase) {
  const args = ['-t', 'ed25519', '-f', file, '-q', '-m', 'PEM'];
  if (passphrase) args.push('-N', passphrase);
  else args.push('-N', '');
  const r = spawnSync('ssh-keygen', args, { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('ssh-keygen failed: ' + (r.stderr || r.stdout));
  return { priv: file, pub: file + '.pub' };
}

function startLocalSsh(opts = {}) {
  const dir = opts.dir || path.join(require('node:os').tmpdir(), 'takt-sshd-' + crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  const hostKey = keygen(path.join(dir, 'host_ed25519'));
  const userKey = keygen(path.join(dir, 'user_ed25519'));
  const encKey = keygen(path.join(dir, 'user_enc_ed25519'), PASSPHRASE);
  const allowed = fs.readFileSync(userKey.pub, 'utf8') + fs.readFileSync(encKey.pub, 'utf8');
  const user = opts.user || 'testuser';
  const password = opts.password || PASSWORD;

  const parseKey = (p) => {
    const parsed = utils.parseKey(fs.readFileSync(p));
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (key instanceof Error) throw key;
    return key;
  };
  const pubKeys = [parseKey(userKey.pub), parseKey(encKey.pub)];

  const cannedPreflight = [
    '__TAKT_BEGIN__',
    'OS_RELEASE="NAME=\\"Ubuntu\\" |VERSION_ID=\\"24.04\\" |ID=ubuntu|"',
    'UNAME="Linux testhost 6.8.0 x86_64"',
    'ARCH="x86_64"',
    'ID_U="0"',
    'ID_NAME="root"',
    'SUDO="yes"',
    'DF_ROOT="2000000"',
    'HAS_NODE="missing"',
    'HAS_NPM="missing"',
    'HAS_TMUX="missing"',
    'HAS_PYTHON3="missing"',
    'HAS_CLAUDE="missing"',
    'HAS_CURL="yes"',
    'HAS_GIT="missing"',
    'NET_OK="no"',
    '__TAKT_END__',
    '',
  ].join('\n');

  let acceptAuth = opts.acceptAuth !== false;
  let hangExec = !!opts.hangExec;

  const server = new Server({ hostKeys: [fs.readFileSync(hostKey.priv)] }, (client) => {
    client.on('authentication', (ctx) => {
      if (!acceptAuth) return ctx.reject();
      if (ctx.method === 'password') {
        if (opts.passwordAuth === false) return ctx.reject(['keyboard-interactive']);
        if (ctx.username === user && ctx.password === password) return ctx.accept();
        return ctx.reject();
      }
      if (ctx.method === 'publickey') {
        const ok = pubKeys.some((k) => {
          try { return ctx.key && ctx.key.data && Buffer.compare(ctx.key.data, k.getPublicSSH()) === 0; }
          catch { return false; }
        });
        return ok ? ctx.accept() : ctx.reject();
      }
      if (ctx.method === 'keyboard-interactive') {
        ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => {
          if (String(answers && answers[0]) === password) ctx.accept();
          else ctx.reject();
        });
        return;
      }
      return ctx.reject(['password', 'publickey', 'keyboard-interactive']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, rejectExec, info) => {
          if (hangExec) return; // never accept — client times out
          const stream = acceptExec();
          const cmd = String(info.command || '');
          const body = cmd.includes('__TAKT_BEGIN__') || cmd.includes('OS_RELEASE')
            ? cannedPreflight
            : ('OK ' + cmd.slice(0, 80) + '\n');
          stream.write(body);
          stream.exit(0);
          stream.close();
        });
        session.on('pty', (acceptPty) => acceptPty && acceptPty());
        session.on('shell', (acceptShell) => {
          const stream = acceptShell();
          stream.write('local-ssh-shell\n');
          stream.exit(0);
          stream.close();
        });
      });
    });
    client.on('error', () => {});
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        host: '127.0.0.1',
        user,
        password,
        passphrase: PASSPHRASE,
        dir,
        hostKey: hostKey.priv,
        userKey: userKey.priv,
        encKey: encKey.priv,
        close: () => new Promise((res) => server.close(() => res())),
        setAcceptAuth: (v) => { acceptAuth = v; },
        setHangExec: (v) => { hangExec = v; },
      });
    });
    server.on('error', reject);
  });
}

module.exports = { startLocalSsh, PASSWORD, PASSPHRASE };