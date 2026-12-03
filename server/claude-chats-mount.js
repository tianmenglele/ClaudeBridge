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
      const handle = newHandle('file', { fd, path: abs, closed: false });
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
    if (!ent || ent.closed) return sftp.status(reqid, STATUS_CODE.FAILURE);
    const readLen = Math.max(1, Math.min(Number(length) || 0, 512 * 1024));
    const buf = Buffer.allocUnsafe(readLen);
    fs.read(ent.fd, buf, 0, readLen, offset, (err, bytesRead) => {
      if (ent.closed) return sftp.status(reqid, STATUS_CODE.FAILURE);
      if (err) return sftp.status(reqid, STATUS_CODE.FAILURE);
      if (!bytesRead) return sftp.status(reqid, STATUS_CODE.EOF);
      sftp.data(reqid, buf.subarray(0, bytesRead));
    });
  });

  sftp.on('WRITE', (reqid, handle, offset, data) => {
    const id = parseHandle(handle);
    const ent = id != null ? openFiles.get(id) : null;
    if (!ent || ent.closed) return sftp.status(reqid, STATUS_CODE.FAILURE);
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
    fs.write(ent.fd, payload, 0, payload.length, offset, (err) => {
      if (ent.closed || err) return sftp.status(reqid, STATUS_CODE.FAILURE);
      sftp.status(reqid, STATUS_CODE.OK);
    });
  });

  sftp.on('FSTAT', (reqid, handle) => {
    const id = parseHandle(handle);
    const ent = id != null ? openFiles.get(id) : null;
    if (!ent || ent.closed) return sftp.status(reqid, STATUS_CODE.FAILURE);
    try {
      sftp.attrs(reqid, attrsFromStat(fs.fstatSync(ent.fd)));
    } catch {
      sftp.status(reqid, STATUS_CODE.FAILURE);
    }
  });

  sftp.on('CLOSE', (reqid, handle) => {
    const id = parseHandle(handle);
    if (id != null && openFiles.has(id)) {
      const ent = openFiles.get(id);
      ent.closed = true;
      openFiles.delete(id);
      fs.close(ent.fd, () => {
        sftp.status(reqid, STATUS_CODE.OK);
      });
      return;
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

  const cleanupAllHandles = () => {
    for (const [id, ent] of openFiles.entries()) {
      openFiles.delete(id);
      if (ent && !ent.closed) {
        ent.closed = true;
        try { fs.closeSync(ent.fd); } catch {}
      }
    }
    openDirs.clear();
  };
  sftp.once('close', cleanupAllHandles);
  sftp.once('end', cleanupAllHandles);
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

/**
 * Shared non-blocking FUSE helpers for remote mount/health/unmount scripts.
 * Reads /proc/self/mountinfo only (no findmnt -T / blocking timeout-on-FUSE).
 */
function buildRemoteFuseHelpersSh() {
  return `
# ---- non-blocking FUSE helpers (shared) ----
_mountinfo_has() {
  local m="$1"
  awk -v m="$m" 'BEGIN{f=0} $5==m {f=1; exit 0} END{exit !f}' /proc/self/mountinfo 2>/dev/null || return 1
  return 0
}
_mountinfo_src() {
  local m="$1"
  awk -v m="$m" '
    $5==m {
      for (i=6;i<=NF;i++) if ($i=="-") { print $(i+2); exit }
    }
  ' /proc/self/mountinfo 2>/dev/null || true
}
# Background IO with 2s cap. Zombies still pass kill -0 — read /proc/PID/stat instead.
# If stat missing or state Z/X: wait for real exit code. If still R/S/D: poll; after 2s do NOT wait.
_probe_bg_2s() {
  "$@" >/dev/null 2>&1 &
  local _sp=$!
  local _i=0
  local _line _st
  while [ "$_i" -lt 20 ]; do
    _line=""
    _st=""
    if [ ! -r "/proc/$_sp/stat" ]; then
      wait "$_sp" 2>/dev/null
      return $?
    fi
    _line=$(cat "/proc/$_sp/stat" 2>/dev/null || true)
    if [ -z "$_line" ]; then
      wait "$_sp" 2>/dev/null
      return $?
    fi
    # Field after last ')' is state (comm may contain spaces).
    # Escape \${ so JS template literal does not interpolate bash parameter expansion.
    _st="\${_line##*)}"
    _st="\${_st#"\${_st%%[![:space:]]*}"}"
    _st="\${_st%%[[:space:]]*}"
    case "$_st" in
      Z|X)
        wait "$_sp" 2>/dev/null
        return $?
        ;;
    esac
    sleep 0.1 || true
    _i=$((_i+1))
  done
  kill -TERM "$_sp" 2>/dev/null || true
  kill -KILL "$_sp" 2>/dev/null || true
  return 1
}
_probe_mount_2s() { _probe_bg_2s stat "$1"; }
_probe_file_2s() { _probe_bg_2s test -f "$1"; }
# Lazy-unmount + kill only ~/.claude/projects sshfs (never /mnt/local-projects-raw vpsmount).
# [s]shfs avoids pkill matching its own argv.
_cleanup_dead_fuse() {
  fusermount -uz "$MOUNT" 2>/dev/null || umount -l "$MOUNT" 2>/dev/null || true
  pkill -TERM -f "[s]shfs.*/\\.claude/projects" 2>/dev/null || true
  sleep 0.2 || true
  pkill -KILL -f "[s]shfs.*/\\.claude/projects" 2>/dev/null || true
  return 0
}
`.trim();
}

function buildRemoteMountScript({ sftpPort, clientKeyB64, markerFile }) {
  const port = Number(sftpPort) || 18770;
  const marker = markerFile || '.takt-chats-mounted';
  // Install sshfs if missing (apt), migrate existing projects once, mount via reverse-tunneled loopback.
  return `
set -euo pipefail
PORT=${port}
MARKER_NAME="${marker}"
MARKER="$HOME/.claude/$MARKER_NAME"
MOUNT="$HOME/.claude/projects"
KEYFILE="$HOME/.takt/claude-chats-client_ed25519"
mkdir -p "$HOME/.takt" "$HOME/.claude"
chmod 700 "$HOME/.takt" "$HOME/.claude" 2>/dev/null || true
printf '%s' '${clientKeyB64}' | base64 -d > "$KEYFILE"
chmod 600 "$KEYFILE"

${buildRemoteFuseHelpersSh()}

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

# Kernel mount table only — never target-path findmnt / blocking timeout on FUSE.
# Inside $MOUNT always use $MARKER_NAME (basename), never $MARKER (absolute — double path bug).
if _mountinfo_has "$MOUNT"; then
  if _probe_mount_2s "$MOUNT" && _probe_file_2s "$MOUNT/$MARKER_NAME"; then
    echo "ALREADY_MOUNTED"
    echo "MOUNT_OK"
    exit 0
  fi
  _cleanup_dead_fuse || true
fi

# Symlink / local-dir migrate ONLY when mountinfo says unmounted (no FUSE syscall).
if ! _mountinfo_has "$MOUNT"; then
  if [ -L "$MOUNT" ]; then
    rm -f "$MOUNT" 2>/dev/null || true
  fi
  if [ -d "$MOUNT" ] && [ ! -L "$MOUNT" ]; then
    BAK="$HOME/.claude/projects-vps-bak-$(date +%Y%m%d%H%M%S)"
    if ls -A "$MOUNT" 2>/dev/null | head -1 | grep -q .; then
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
  sleep 0.4 || true
done

sshfs -o IdentityFile="$KEYFILE" \\
  -o StrictHostKeyChecking=no \\
  -o UserKnownHostsFile=/dev/null \\
  -o reconnect,ServerAliveInterval=15,ServerAliveCountMax=3 \\
  -o compression=yes \\
  -o attr_timeout=5 \\
  -o entry_timeout=5 \\
  -o dcache_timeout=30 \\
  -o cache=yes \\
  -o kernel_cache \\
  -p "$PORT" \\
  takt@127.0.0.1:/ "$MOUNT"

# Local marker (non-FUSE) + FUSE marker via non-blocking write probe.
echo "mounted $(date -Iseconds)" > "$MARKER"
_probe_bg_2s bash -c 'echo "mounted $(date -Iseconds)" > "$1"' _ "$MOUNT/$MARKER_NAME" || true
echo "MOUNT_OK"
`.trim();
}

function buildRemoteUnmountScript() {
  return `
set -euo pipefail
MOUNT="$HOME/.claude/projects"
MARKER="$HOME/.claude/.takt-chats-mounted"
HIST="$HOME/.claude/history.jsonl"
${buildRemoteFuseHelpersSh()}
if _mountinfo_has "$MOUNT"; then
  _cleanup_dead_fuse || true
fi
rm -f "$MARKER" 2>/dev/null || true
# Broken symlink only when unmounted — never touch FUSE path while listed in mountinfo.
if ! _mountinfo_has "$MOUNT"; then
  if [ -L "$MOUNT" ] || [ ! -e "$MOUNT" ]; then
    rm -f "$MOUNT" 2>/dev/null || true
  fi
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
src=""
${buildRemoteFuseHelpersSh()}
# Heal dead symlink / missing dir only when NOT in mountinfo (no FUSE syscall).
if ! _mountinfo_has "$MOUNT"; then
  if [ -L "$MOUNT" ]; then
    rm -f "$MOUNT" 2>/dev/null || true
    mkdir -p "$MOUNT"
    chmod 700 "$MOUNT" 2>/dev/null || true
    broken=1
  elif [ ! -d "$MOUNT" ]; then
    mkdir -p "$MOUNT"
    chmod 700 "$MOUNT" 2>/dev/null || true
    broken=1
  fi
else
  src="$(_mountinfo_src "$MOUNT" || true)"
  # Liveness and ownership are decoupled: never unmount a healthy FUSE just for a missing marker.
  if _probe_mount_2s "$MOUNT"; then
    mounted=1
    if _probe_file_2s "$MOUNT/.takt-chats-mounted" || [ -f "$MARKER" ]; then
      ours=1
    fi
  else
    _cleanup_dead_fuse || true
    mounted=0
    ours=0
    broken=1
    src=""
  fi
fi
# Local marker is non-FUSE and authoritative for "ours" when healthy.
if [ -f "$MARKER" ]; then
  ours=1
fi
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
