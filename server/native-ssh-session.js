#!/usr/bin/env node
'use strict';
/**
 * Cross-platform SSH + remote tmux launcher.
 * Host must already be trusted via VPS wizard / ssh-trust (StrictHostKeyChecking=yes).
 * Never uses accept-new or StrictHostKeyChecking=no.
 */
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const trust = require('./ssh-trust');
const { shSingleQuote } = require('./utils');

const tabId = process.argv[2] || 'default';
const targetCwd = process.argv[3] || '/root/work';
const sshHost = process.argv[4] || process.env.TAKT_SSH_HOST || '';
const sshPort = Number(process.env.TAKT_SSH_PORT || 22);
const sshUser = process.env.TAKT_SSH_USER || '';
const sshIdentity = process.env.TAKT_SSH_IDENTITY || '';
const sshAuth = process.env.TAKT_SSH_AUTH || '';
/** Real address used for known_hosts trust (alias HostName); falls back to sshHost. */
const sshTrustHost = String(process.env.TAKT_SSH_HOSTNAME || '').trim() || sshHost;

function findSsh() {
  const isWin = process.platform === 'win32';
  const pathEnv = process.env.PATH || '';
  const sep = isWin ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    for (const name of isWin ? ['ssh.exe', 'ssh'] : ['ssh']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
  }
  if (isWin) {
    for (const p of [
      'C:\\Program Files\\OpenSSH\\ssh.exe',
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe'),
    ]) if (fs.existsSync(p)) return p;
  }
  return isWin ? 'ssh.exe' : 'ssh';
}

/** Double-quote for use inside a single-quoted bash -lc payload (no nested '). */
function shDoubleQuote(str) {
  return `"${String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`')}"`;
}

if (!sshHost) {
  process.stdout.write('\r\n[ClaudeBridge] 此节点还没有绑定 SSH Host。请先运行 VPS 向导。\r\n');
  setInterval(() => {}, 1 << 30);
  return;
}

if (String(targetCwd).includes("'")) {
  process.stderr.write('\r\n[ClaudeBridge] 远端工作区路径含非法单引号，已拒绝连接。\r\n');
  process.exit(1);
}

try {
  trust.assertHostTrusted(sshTrustHost, sshPort);
} catch (e) {
  process.stdout.write(`\r\n[ClaudeBridge] ${e.message || e}\r\n`);
  process.stdout.write(`[ClaudeBridge] 请打开 /wizard.html 确认主机指纹后再连接（不会 accept-new / 不会忽略冲突）。\r\n`);
  setInterval(() => {}, 1 << 30);
  return;
}

const safeId = String(tabId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28) || 'main';
const tmuxSess = `takt_${safeId}`;
const cwdQ = shDoubleQuote(targetCwd);
// Script must contain NO single quotes — it is wrapped in bash -lc '...' for ssh.
// Avoid detached create + attach: on some Windows PTY + tmux combos that yields
// "open terminal failed: terminal does not support clear" (exit 1).
const remoteScript = [
  'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"',
  'export ENABLE_TOOL_SEARCH="${ENABLE_TOOL_SEARCH:-auto:5}"',
  'export COLORTERM="${COLORTERM:-truecolor}"',
  // Windows PTY / some ssh clients arrive as TERM=dumb → tmux: "terminal does not support clear".
  'export TERM=xterm-256color',
  `CWD=${cwdQ}`,
  'case "$CWD" in "~") CWD="$HOME" ;; "~/"*) CWD="$HOME/${CWD#~/}" ;; esac',
  'if ! mkdir -p "$CWD" 2>/dev/null || ! cd "$CWD" 2>/dev/null; then',
  '  if [ -d "$HOME/Documents/work" ]; then',
  '    CWD="$HOME/Documents/work"',
  '  else',
  '    CWD="$HOME/work"',
  '    mkdir -p "$CWD" 2>/dev/null || CWD="$HOME"',
  '  fi',
  '  cd "$CWD" 2>/dev/null || cd "$HOME"',
  'fi',
  'if command -v tmux >/dev/null 2>&1; then',
  '  tmux set-environment -g ENABLE_TOOL_SEARCH "$ENABLE_TOOL_SEARCH" 2>/dev/null || true',
  // -A on current tty (no detached create + attach).
  `  if tmux -u new-session -A -s ${tmuxSess} -c "$CWD" -- bash -l; then`,
  '    exit 0',
  '  fi',
  '  printf "\\r\\n[ClaudeBridge] tmux 无法打开，已回退到普通 shell。\\r\\n"',
  'fi',
  'exec bash -l',
].join('\n');
if (remoteScript.includes("'")) {
  process.stderr.write('\r\n[ClaudeBridge] 内部错误：远端启动脚本含单引号，已拒绝发送。\r\n');
  process.exit(1);
}

const sshBin = findSsh();
const needAskpass = Boolean(process.env.TAKT_ASKPASS_TICKET);
const auth = String(sshAuth || '').trim();
// Password / passphrase must not use BatchMode, or OpenSSH will refuse to prompt / askpass.
const allowPrompt = needAskpass || auth === 'password' || auth === 'identityFile';
const trustArgs = trust.sshTrustArgs({ batchMode: !allowPrompt });
const sshArgs = [
  ...trustArgs,
  '-tt',
  '-p', String(sshPort),
  '-o', 'ControlMaster=no',
  '-o', 'ControlPath=none',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=6',
  '-o', 'TCPKeepAlive=yes',
  '-o', 'ConnectTimeout=8',
  '-o', 'NumberOfPasswordPrompts=3',
];
if (auth === 'password') {
  sshArgs.push('-o', 'PreferredAuthentications=password,keyboard-interactive');
  sshArgs.push('-o', 'PubkeyAuthentication=no');
} else if (auth === 'identityFile') {
  sshArgs.push('-o', 'PreferredAuthentications=publickey');
} else if (auth === 'agent') {
  sshArgs.push('-o', 'PreferredAuthentications=publickey,keyboard-interactive');
}
if (sshIdentity) sshArgs.push('-i', sshIdentity, '-o', 'IdentitiesOnly=yes');
if (sshUser) sshArgs.push('-l', sshUser);
sshArgs.push('--', sshHost, `bash -lc ${shSingleQuote(remoteScript)}`);

const who = `${sshUser || 'user'}@${sshTrustHost || sshHost}:${sshPort}`;
process.stdout.write(`\r\n[ClaudeBridge] 正在连接 ${who}（远端工作区 ${targetCwd}）…\r\n`);
if (process.env.TAKT_SSH_SECRET_MISSING === '1') {
  process.stdout.write('[ClaudeBridge] 未找到已保存的 SSH 密码/口令。可在本终端手动输入，或回向导勾选「记住密码」后重连。\r\n');
  if (process.env.TAKT_SSH_SECRET_ERROR) {
    process.stdout.write(`[ClaudeBridge] ${process.env.TAKT_SSH_SECRET_ERROR}\r\n`);
  }
} else if (needAskpass && !process.env.SSH_ASKPASS) {
  process.stdout.write('[ClaudeBridge] 此连接需要 SSH 密码，但本次会话没有可用的 askpass。请先在向导中输入。\r\n');
} else if (needAskpass) {
  process.stdout.write('[ClaudeBridge] 将使用本机已保存的登录凭据（不会显示密码）。\r\n');
}

let quickFails = 0;
function runOnce() {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(sshBin, sshArgs, {
      stdio: 'inherit',
      windowsHide: true,
      env: {
        ...process.env,
        // Must not be dumb/unknown — remote tmux inherits client TERM via pty-req.
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
        LANG: process.env.LANG || 'en_US.UTF-8',
      },
    });
    child.on('error', (err) => {
      process.stderr.write(`\r\n[ClaudeBridge] 无法启动 ssh (${sshBin}): ${err.message}\r\n`);
      resolve({ code: 255, started });
    });
    child.on('exit', (code) => resolve({ code: code == null ? 255 : code, started }));
  });
}

(async function main() {
  for (;;) {
    const { code, started } = await runOnce();
    const elapsed = Date.now() - started;
    // 255 = transport drop → auto-reconnect to same tmux. Other quick fails often auth/script → brief retry then exit for UI reconnect.
    if (code === 255) {
      if (elapsed < 10000) quickFails += 1;
      else quickFails = 0;
      if (quickFails >= 4) {
        process.stdout.write(`\r\n[ClaudeBridge] 连续 ${quickFails} 次无法连接 ${who}。请检查网络/密码，或回向导确认指纹。5 秒后重试…\r\n`);
        await new Promise((r) => setTimeout(r, 5000));
        quickFails = 0;
        continue;
      }
      process.stdout.write(`\r\n[ClaudeBridge] SSH 中断 (255)，正在重连并恢复会话 ${tmuxSess}…\r\n`);
      await new Promise((r) => setTimeout(r, 1200));
      continue;
    }
    if (code !== 0 && elapsed < 8000 && quickFails < 2) {
      quickFails += 1;
      process.stdout.write(`\r\n[ClaudeBridge] 远端会话异常退出 (code ${code})，${2} 秒后重试 (${quickFails}/2)…\r\n`);
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (code !== 0) {
      process.stdout.write(`\r\n[ClaudeBridge] 会话结束 (code ${code})。可在工作台按任意键重新连接。\r\n`);
    }
    process.exit(code);
  }
})();