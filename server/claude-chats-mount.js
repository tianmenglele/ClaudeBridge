'use strict';
/**
 * Claude chat transcripts live on the Windows/Mac host.
 * VPS ~/.claude/projects is an sshfs mount over an SSH reverse tunnel to a
 * loopback-only SFTP server that jails each node into $TAKT_HOME/claude-chats/<nodeId>.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { Server, utils: sshUtils } = require('ssh2');
const cfg = require('../config');

const OPEN_MODE = sshUtils.sftp.OPEN_MODE;
const STATUS_CODE = sshUtils.sftp.STATUS_CODE;

let chatsRoot = cfg.CLAUDE_CHATS_DIR || path.join(cfg.TAKT_HOME, 'claude-chats');

/** @type {Map<string, { server: import('ssh2').Server, port: number, root: string }>} */
const sftpByNode = new Map();

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function getChatsRoot() {
  return chatsRoot;
}

function keysDir() {
  return path.join(getChatsRoot(), '.ssh');
}

function hostKeyPath() {
  return path.join(keysDir(), 'host_ed25519');
}

function clientKeyPath() {
  return path.join(keysDir(), 'client_ed25519');
}

function clientPubPath() {
  return path.join(keysDir(), 'client_ed25519.pub');
}

/** Switch Claude chats root (persisted by server/ui-prefs). Existing SFTP jails should be remounted. */
function setChatsRoot(next) {
  const resolved = path.resolve(String(next || '').trim() || (cfg.CLAUDE_CHATS_DIR || path.join(cfg.TAKT_HOME, 'claude-chats')));
  if (!cfg.IS_WIN && !resolved.startsWith('/')) {
    const err = new Error('聊天记录目录必须是绝对路径');
    err.code = 'EINVAL';
    throw err;
  }
  if (cfg.IS_WIN && !/^[a-zA-Z]:[\\/]/.test(resolved) && !resolved.startsWith('\\\\')) {
    const err = new Error('聊天记录目录必须是绝对路径（如 D:\\ClaudeChats）');
    err.code = 'EINVAL';
    throw err;
  }
  chatsRoot = ensureDir(resolved);
  return chatsRoot;
}

function nodeChatsDir(nodeId) {
  const id = String(nodeId || 'node-1').replace(/[^a-zA-Z0-9_-]/g, '_') || 'node-1';
  return ensureDir(path.join(getChatsRoot(), id));
}

function ensureKeyPair() {
  ensureDir(keysDir());
  const HOST_KEY = hostKeyPath();
  const CLIENT_KEY = clientKeyPath();
  const CLIENT_PUB = clientPubPath();
  if (!fs.existsSync(HOST_KEY) || !fs.existsSync(CLIENT_KEY)) {
    const hostPair = sshUtils.generateKeyPairSync('ed25519');
    fs.writeFileSync(HOST_KEY, hostPair.private, { mode: 0o600 });
    const clientPair = sshUtils.generateKeyPairSync('ed25519', { comment: 'takt-claude-chats' });
    fs.writeFileSync(CLIENT_KEY, clientPair.private, { mode: 0o600 });
    fs.writeFileSync(CLIENT_PUB, `${clientPair.public}\n`, { mode: 0o644 });
  }
  return {
    hostKey: fs.readFileSync(HOST_KEY),
    clientKeyPath: CLIENT_KEY,
    clientPub: fs.readFileSync(CLIENT_PUB, 'utf8').trim(),
  };
}

function resolveUnderRoot(root, remotePath) {
  let rel = String(remotePath || '/').replace(/\\/g, '/');
  if (rel.startsWith('/')) rel = rel.slice(1);
  // sshfs may ask for "." or empty
  if (!rel || rel === '.') return path.resolve(root);
  const abs = path.resolve(root, rel);
  const rootReal = path.resolve(root);
  if (abs !== rootReal && !abs.startsWith(rootReal + path.sep)) {
    const err = new Error('path escapes jail');
    err.code = 'EPERM';
    throw err;
  }
  return abs;
}

function attrsFromStat(st) {
  return {
    mode: st.mode,
    uid: st.uid || 0,
    gid: st.gid || 0,
    size: st.size,
    atime: Math.floor((st.atimeMs || Date.now()) / 1000),
    mtime: Math.floor((st.mtimeMs || Date.now()) / 1000),
  };
}

function attachSftpSession(sftp, root) {
  const openFiles = new Map();
  const openDirs = new Map();
  let nextHandle = 1;

  function newHandle(kind, payload) {
    const buf = Buffer.alloc(4);
    const id = nextHandle++;
    buf.writeUInt32BE(id, 0);
    if (kind === 'file') openFiles.set(id, payload);
    else openDirs.set(id, payload);
    return buf;
  }

  function parseHandle(handle) {
    if (!Buffer.isBuffer(handle) || handle.length < 4) return null;
    return handle.readUInt32BE(0);
  }

  sftp.on('OPEN', (reqid, filename, flags) => {
    try {
      const abs = resolveUnderRoot(root, filename);
      let fd;
      let nodeFlags = 0;
      const wantRead = !!(flags & OPEN_MODE.READ);
      const wantWrite = !!(flags & (OPEN_MODE.WRITE | OPEN_MODE.APPEND));
      if (wantRead && wantWrite) nodeFlags = fs.constants.O_RDWR;
      else if (wantWrite) nodeFlags = fs.constants.O_WRONLY;
      else nodeFlags = fs.constants.O_RDONLY;
      if (flags & OPEN_MODE.CREAT) {
        nodeFlags |= fs.constants.O_CREAT;
        fs.mkdirSync(path.dirname(abs), { recursive: true });
      }
      if (flags & OPEN_MODE.TRUNC) nodeFlags |= fs.constants.O_TRUNC;
      if (flags & OPEN_MODE.APPEND) nodeFlags |= fs.constants.O_APPEND;
      if (flags & OPEN_MODE.EXCL) nodeFlags |= fs.constants.O_EXCL;
      fd = fs.openSync(abs, nodeFlags, 0o644);
      const handle = newHandle('file', { fd, path: abs });
      sftp.handle(reqid, handle);
    } catch (e) {
      sftp.status(reqid, e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE
        : e.code === 'EPERM' ? STATUS_CODE.PERMISSION_DENIED
          : STATUS_CODE.FAILURE);
    }
  });

  sftp.on('READ', (reqid, handle, offset, length) => {
    const id = parseHandle(handle);
    const ent = id != null ? openFiles.get(id) : null;
    if (!ent) return sftp.status(reqid, STATUS_CODE.FAILURE);
    try {
      const buf = Buffer.alloc(Math.min(length, 256 * 1024));
      const n = fs.readSync(ent.fd, buf, 0, buf.length, offset);
      if (n === 0) return sftp.status(reqid, STATUS_CODE.EOF);
      sftp.data(reqid, buf.subarray(0, n));
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('WRITE', (reqid, handle, offset, data) => {
    const id = parseHandle(handle);
    const ent = id != null ? openFiles.get(id) : null;
    if (!ent) return sftp.status(reqid, STATUS_CODE.FAILURE);
    try {
      fs.writeSync(ent.fd, data, 0, data.length, offset);
      sftp.status(reqid, STATUS_CODE.OK);
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('FSTAT', (reqid, handle) => {
    const id = parseHandle(handle);
    const ent = id != null ? openFiles.get(id) : null;
    if (!ent) return sftp.status(reqid, STATUS_CODE.FAILURE);
    try {
      sftp.attrs(reqid, attrsFromStat(fs.fstatSync(ent.fd)));
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('CLOSE', (reqid, handle) => {
    const id = parseHandle(handle);
    if (id != null && openFiles.has(id)) {
      try { fs.closeSync(openFiles.get(id).fd); } catch {}
      openFiles.delete(id);
      return sftp.status(reqid, STATUS_CODE.OK);
    }
    if (id != null && openDirs.has(id)) {
      openDirs.delete(id);
      return sftp.status(reqid, STATUS_CODE.OK);
    }
    sftp.status(reqid, STATUS_CODE.FAILURE);
  });

  sftp.on('OPENDIR', (reqid, dirPath) => {
    try {
      const abs = resolveUnderRoot(root, dirPath);
      const names = fs.readdirSync(abs);
      const handle = newHandle('dir', { names, idx: 0, dir: abs });
      sftp.handle(reqid, handle);
    } catch (e) {
      sftp.status(reqid, e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
    }
  });

  sftp.on('READDIR', (reqid, handle) => {
    const id = parseHandle(handle);
    const ent = id != null ? openDirs.get(id) : null;
    if (!ent) return sftp.status(reqid, STATUS_CODE.FAILURE);
    if (ent.idx >= ent.names.length) return sftp.status(reqid, STATUS_CODE.EOF);
    const batch = [];
    while (ent.idx < ent.names.length && batch.length < 64) {
      const name = ent.names[ent.idx++];
      try {
        const st = fs.statSync(path.join(ent.dir, name));
        batch.push({ filename: name, longname: name, attrs: attrsFromStat(st) });
      } catch {
        batch.push({ filename: name, longname: name, attrs: { mode: 0o100644, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 } });
      }
    }
    sftp.name(reqid, batch);
  });

  sftp.on('REALPATH', (reqid, p) => {
    try {
      const abs = resolveUnderRoot(root, p || '/');
      const rel = path.relative(root, abs).split(path.sep).join('/') || '.';
      const filename = '/' + (rel === '.' ? '' : rel);
      let attrs = { mode: 0o040755, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 };
      try { attrs = attrsFromStat(fs.statSync(abs)); } catch {}
      sftp.name(reqid, [{ filename: filename || '/', longname: filename || '/', attrs }]);
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('STAT', onStat);
  sftp.on('LSTAT', onStat);
  function onStat(reqid, p) {
    try {
      const abs = resolveUnderRoot(root, p);
      sftp.attrs(reqid, attrsFromStat(fs.statSync(abs)));
    } catch (e) {
      sftp.status(reqid, e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
    }
  }

  sftp.on('REMOVE', (reqid, p) => {
    try {
      fs.unlinkSync(resolveUnderRoot(root, p));
      sftp.status(reqid, STATUS_CODE.OK);
    } catch (e) {
      sftp.status(reqid, e.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
    }
  });

  sftp.on('RMDIR', (reqid, p) => {
    try {
      fs.rmdirSync(resolveUnderRoot(root, p));
      sftp.status(reqid, STATUS_CODE.OK);
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('MKDIR', (reqid, p) => {
    try {
      fs.mkdirSync(resolveUnderRoot(root, p), { recursive: true });
      sftp.status(reqid, STATUS_CODE.OK);
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('RENAME', (reqid, oldPath, newPath) => {
    try {
      fs.renameSync(resolveUnderRoot(root, oldPath), resolveUnderRoot(root, newPath));
      sftp.status(reqid, STATUS_CODE.OK);
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('SETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
  sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
}

function pickPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function ensureLocalSftp(nodeId, preferredPort) {
  const existing = sftpByNode.get(nodeId);
  if (existing) return { port: existing.port, root: existing.root, reused: true };

  const keys = ensureKeyPair();
  const root = nodeChatsDir(nodeId);
  const port = preferredPort && Number(preferredPort) > 0 ? Number(preferredPort) : await pickPort();
  const pubPath = clientPubPath();
  const allowedKey = sshUtils.parseKey(fs.readFileSync(pubPath));
  if (allowedKey instanceof Error) throw allowedKey;
  const allowedBody = fs.readFileSync(pubPath, 'utf8').trim().split(/\s+/)[1];

  const server = new Server({ hostKeys: [keys.hostKey] }, (client) => {
    client.on('authentication', (ctx) => {
      if (ctx.method !== 'publickey' || !ctx.key || !ctx.key.data) return ctx.reject(['publickey']);
      try {
        if (ctx.key.data.toString('base64') !== allowedBody) return ctx.reject();
        if (ctx.signature) {
          if (allowedKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) ctx.accept();
          else ctx.reject();
        } else {
          ctx.accept();
        }
      } catch {
        ctx.reject();
      }
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          attachSftpSession(sftp, root);
        });
      });
    });
    client.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    server.listen(port, '127.0.0.1', () => resolve());
    server.on('error', reject);
  });

  sftpByNode.set(nodeId, { server, port, root });
  return { port, root, reused: false, clientKeyPath: keys.clientKeyPath, clientPub: keys.clientPub };
}

function stopLocalSftp(nodeId) {
  const ent = sftpByNode.get(nodeId);
  if (!ent) return false;
  try { ent.server.close(); } catch {}
  sftpByNode.delete(nodeId);
  return true;
}

function buildRemoteMountScript({ sftpPort, clientKeyB64, markerFile }) {
  const port = Number(sftpPort) || 18770;
  const marker = markerFile || '.takt-chats-mounted';
  // Install sshfs if missing (apt), migrate existing projects once, mount via reverse-tunneled loopback.
  return `
set -euo pipefail
PORT=${port}
MARKER="$HOME/.claude/${marker}"
MOUNT="$HOME/.claude/projects"
KEYFILE="$HOME/.takt/claude-chats-client_ed25519"
mkdir -p "$HOME/.takt" "$HOME/.claude"
chmod 700 "$HOME/.takt" "$HOME/.claude" 2>/dev/null || true
printf '%s' '${clientKeyB64}' | base64 -d > "$KEYFILE"
chmod 600 "$KEYFILE"

if ! command -v sshfs >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    sudo -n apt-get update -y >/dev/null 2>&1 || true
    sudo -n apt-get install -y sshfs fuse3 >/dev/null 2>&1 || sudo -n apt-get install -y sshfs fuse >/dev/null 2>&1 || true
  fi
fi
if ! command -v sshfs >/dev/null 2>&1; then
  echo "SSHFS_MISSING"
  exit 20
fi

# If already our mount, refresh and exit ok
if mountpoint -q "$MOUNT" 2>/dev/null || findmnt -T "$MOUNT" >/dev/null 2>&1; then
  if [ -f "$MOUNT/$MARKER" ] || [ -f "$MARKER" ]; then
    echo "ALREADY_MOUNTED"
    echo "MOUNT_OK"
    exit 0
  fi
  fusermount -u "$MOUNT" 2>/dev/null || umount "$MOUNT" 2>/dev/null || true
fi

# Migrate existing local projects once (copy into mount after empty mount — use backup then remount)
if [ -d "$MOUNT" ] && [ ! -L "$MOUNT" ]; then
  if findmnt -T "$MOUNT" >/dev/null 2>&1; then
    :
  else
    BAK="$HOME/.claude/projects-vps-bak-$(date +%Y%m%d%H%M%S)"
    if [ "$(ls -A "$MOUNT" 2>/dev/null | head -1)" ]; then
      mv "$MOUNT" "$BAK"
      mkdir -p "$MOUNT"
      echo "MIGRATED_TO $BAK"
    fi
  fi
fi
mkdir -p "$MOUNT"

# Wait for reverse tunnel SFTP
for i in 1 2 3 4 5 6 7 8 9 10; do
  if (echo >/dev/tcp/127.0.0.1/$PORT) >/dev/null 2>&1; then break; fi
  sleep 0.4
done

sshfs -o IdentityFile="$KEYFILE" \\
  -o StrictHostKeyChecking=no \\
  -o UserKnownHostsFile=/dev/null \\
  -o reconnect,ServerAliveInterval=15,ServerAliveCountMax=3 \\
  -o compression=no \\
  -o cache=yes \\
  -p "$PORT" \\
  takt@127.0.0.1:/ "$MOUNT"

# Marker both places: local claude meta + inside mount (lands on PC)
echo "mounted $(date -Iseconds)" > "$MARKER"
echo "mounted $(date -Iseconds)" > "$MOUNT/$MARKER" || true
echo "MOUNT_OK"
`.trim();
}

function buildRemoteUnmountScript() {
  return `
set -euo pipefail
MOUNT="$HOME/.claude/projects"
MARKER="$HOME/.claude/.takt-chats-mounted"
HIST="$HOME/.claude/history.jsonl"
if mountpoint -q "$MOUNT" 2>/dev/null || findmnt -T "$MOUNT" >/dev/null 2>&1; then
  fusermount -u "$MOUNT" 2>/dev/null || umount "$MOUNT" 2>/dev/null || true
fi
rm -f "$MARKER" 2>/dev/null || true
# Broken symlink / dead sshfs target leaves Claude unable to write transcripts.
if [ -L "$MOUNT" ] || [ ! -e "$MOUNT" ]; then
  rm -f "$MOUNT" 2>/dev/null || true
fi
mkdir -p "$MOUNT"
chmod 700 "$MOUNT" 2>/dev/null || true
if [ -L "$HIST" ] && [ ! -e "$HIST" ]; then
  rm -f "$HIST" 2>/dev/null || true
  : > "$HIST"
fi
echo "UNMOUNT_OK"
`.trim();
}

function buildRemoteHealthScript() {
  return `
set -euo pipefail
MOUNT="$HOME/.claude/projects"
MARKER="$HOME/.claude/.takt-chats-mounted"
mounted=0
ours=0
broken=0
# Heal dead symlink / unreadable mount so DockTerm can find *.jsonl again (upstream scans this path).
if [ -L "$MOUNT" ] && [ ! -e "$MOUNT" ]; then
  rm -f "$MOUNT" 2>/dev/null || true
  mkdir -p "$MOUNT"
  chmod 700 "$MOUNT" 2>/dev/null || true
  broken=1
elif [ ! -d "$MOUNT" ]; then
  mkdir -p "$MOUNT"
  chmod 700 "$MOUNT" 2>/dev/null || true
  broken=1
fi
if mountpoint -q "$MOUNT" 2>/dev/null || findmnt -T "$MOUNT" >/dev/null 2>&1; then
  mounted=1
fi
if [ -f "$MARKER" ] || [ -f "$MOUNT/.takt-chats-mounted" ]; then
  ours=1
fi
src=$(findmnt -n -o SOURCE "$MOUNT" 2>/dev/null || true)
echo "mounted=$mounted ours=$ours broken=$broken source=$src"
`.trim();
}

/**
 * List archived chat sessions under chatsRoot (entire tree).
 * Skips .ssh and other dotdirs. Optional nodeId scopes to that subdirectory if it exists.
 */
function listLocalChatSessions(nodeId) {
  const rootAll = getChatsRoot();
  let root = rootAll;
  if (nodeId) {
    const scoped = path.join(rootAll, String(nodeId).replace(/[^a-zA-Z0-9_-]/g, '_') || 'node-1');
    // Only scope when that node folder exists; otherwise scan whole chatsRoot
    if (fs.existsSync(scoped) && fs.statSync(scoped).isDirectory()) root = scoped;
  }
  const sessions = [];
  function walk(dir, rel) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === '.ssh' || e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name === '.ssh') continue;
        walk(abs, r);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        let st;
        try { st = fs.statSync(abs); } catch { continue; }
        sessions.push({
          id: path.basename(e.name, '.jsonl'),
          projectPath: rel ? `local://${rel.split('/').slice(0, -1).join('/')}` : 'local://',
          projectName: rel ? rel.split('/')[0] : '(root)',
          localPath: abs,
          sizeBytes: st.size,
          updatedAt: st.mtimeMs,
        });
      }
    }
  }
  walk(root, '');
  return sessions;
}

module.exports = {
  get CHATS_ROOT() { return getChatsRoot(); },
  getChatsRoot,
  setChatsRoot,
  nodeChatsDir,
  ensureKeyPair,
  ensureLocalSftp,
  stopLocalSftp,
  buildRemoteMountScript,
  buildRemoteUnmountScript,
  buildRemoteHealthScript,
  listLocalChatSessions,
  sftpByNode,
};
