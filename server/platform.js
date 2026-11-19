'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const cfg = require('../config');

function which(cmd) {
  const isWin = cfg.IS_WIN;
  const names = isWin && !cmd.toLowerCase().endsWith('.exe') ? [cmd, `${cmd}.exe`] : [cmd];
  const pathEnv = process.env.PATH || '';
  const sep = isWin ? ';' : ':';
  const dirs = pathEnv.split(sep).filter(Boolean);
  const exts = isWin ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of dirs) {
    for (const name of names) {
      const base = path.join(dir, name);
      if (fs.existsSync(base)) return base;
      if (isWin) {
        for (const ext of exts) {
          const p = base.toLowerCase().endsWith(ext.toLowerCase()) ? base : base + ext;
          if (fs.existsSync(p)) return p;
        }
      }
    }
  }
  return null;
}

function findSsh() {
  return which('ssh') || (cfg.IS_WIN
    ? (['C:\\Program Files\\OpenSSH\\ssh.exe', path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')].find((p) => fs.existsSync(p)) || null)
    : '/usr/bin/ssh');
}

function findSshKeyscan() {
  return which('ssh-keyscan') || (cfg.IS_WIN
    ? (['C:\\Program Files\\OpenSSH\\ssh-keyscan.exe', path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keyscan.exe')].find((p) => fs.existsSync(p)) || null)
    : '/usr/bin/ssh-keyscan');
}

function findBash() {
  if (cfg.IS_WIN) {
    return which('bash') || ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\bash.exe'].find((p) => fs.existsSync(p)) || null;
  }
  return '/bin/bash';
}

function openLocalFile(target, reveal) {
  if (cfg.IS_WIN) {
    if (reveal) {
      return { cmd: 'explorer.exe', args: ['/select,', target] };
    }
    return { cmd: 'cmd.exe', args: ['/c', 'start', '', target] };
  }
  if (cfg.IS_DARWIN) {
    if (reveal) return { cmd: 'open', args: ['-R', target] };
    return { cmd: 'open', args: [target] };
  }
  if (reveal) return { cmd: 'xdg-open', args: [path.dirname(target)] };
  return { cmd: 'xdg-open', args: [target] };
}

/** Open an http(s) URL with the OS default browser. */
function openUrl(url) {
  const target = String(url || '').trim();
  if (cfg.IS_WIN) {
    // Use native Win32 url.dll protocol handler directly so hidden PowerShell/cmd shells never swallow the launch.
    return {
      cmd: 'rundll32.exe',
      args: ['url.dll,FileProtocolHandler', target],
    };
  }
  if (cfg.IS_DARWIN) return { cmd: 'open', args: [target] };
  return { cmd: 'xdg-open', args: [target] };
}

function isMacOnlyToolError(name) {
  return new Error(`${name} 仅在 macOS 上可用（当前平台: ${cfg.PLATFORM}）。Windows 主体不调用 osascript/open/screencapture。`);
}

function ensureDataDirs() {
  for (const d of [cfg.TAKT_HOME, cfg.DEFAULT_WORK_DIR, cfg.LOG_DIR, cfg.RUN_DIR, cfg.WIZARD_DIR, cfg.UPSTREAM_DIR, cfg.SSH_SOCKET_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch {}
  }
}

function pathLooksLocal(p) {
  const s = String(p || '');
  if (!s) return false;
  if (cfg.IS_WIN) return /^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('\\\\');
  return s.startsWith('/');
}

function sshControlPath(nodeId) {
  const safe = String(nodeId || 'default').replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  // Win32-OpenSSH accepts filesystem paths for ControlPath.
  return path.join(cfg.SSH_SOCKET_DIR, `takt-mcp-tunnel-${safe}${cfg.IS_WIN ? '' : '.sock'}`);
}


/** Non-secret OpenSSH readiness. Never reads private key file contents or passwords. */
async function getLocalSshPrepStatus(runProcess) {
  const path = require('path');
  const fs = require('fs');
  const ssh = findSsh();
  const keyscan = findSshKeyscan();
  const opensshInstalled = !!(ssh && keyscan);
  let agentStatus = 'unknown';
  let agentDetail = '';
  let identityCount = null;

  function resolveSshAdd(sshBin) {
    if (!sshBin) return which('ssh-add');
    const dir = path.dirname(sshBin);
    const cands = [
      path.join(dir, process.platform === 'win32' ? 'ssh-add.exe' : 'ssh-add'),
      which('ssh-add'),
    ].filter(Boolean);
    return cands.find((p) => fs.existsSync(p)) || null;
  }

  if (opensshInstalled && typeof runProcess === 'function') {
    const addBin = resolveSshAdd(ssh);
    if (!addBin) {
      agentStatus = 'unknown';
      agentDetail = '找到了 ssh，但找不到 ssh-add，无法查询代理（未读任何私钥）。';
    } else {
      const result = await runProcess(addBin, ['-l'], { timeoutMs: 4000 });
      const out = `${result.stdout || ''}\n${result.stderr || ''}`;
      if (result.exitCode === 0) {
        agentStatus = 'running_with_keys';
        identityCount = (result.stdout || '').split(/\r?\n/).filter((l) => l.trim()).length;
        agentDetail = `代理可用，列表中约有 ${identityCount} 条公钥指纹（不是私钥）。`;
      } else if (result.exitCode === 1 || /no identities|The agent has no identities|没有身份/i.test(out)) {
        agentStatus = 'running_empty';
        identityCount = 0;
        agentDetail = 'SSH 代理在运行，但里面还没有密钥。';
      } else if (result.exitCode === 2 || /Could not open a connection to your authentication agent|Error connecting|无法连接/i.test(out)) {
        agentStatus = 'unreachable';
        agentDetail = '连不上本机 SSH 代理（可能未启动）。';
      } else {
        agentStatus = 'unknown';
        agentDetail = (result.stderr || result.stdout || '无法判断代理状态').toString().slice(0, 160);
      }
    }
  } else if (!opensshInstalled) {
    agentDetail = '未找到 OpenSSH 客户端（ssh / ssh-keyscan）。';
  }

  return {
    ok: true,
    opensshInstalled,
    sshPath: ssh || null,
    keyscanPath: keyscan || null,
    agentStatus,
    agentDetail,
    identityCount,
    canTryAgent: opensshInstalled && agentStatus === 'running_with_keys',
    canTryFile: opensshInstalled,
    passwordSupported: true,
    hints: [
      opensshInstalled
        ? '已检测到本机 OpenSSH 程序（只检查是否安装，不代表已有你的密钥）。'
        : '本机缺少 OpenSSH 客户端。可在 Windows「可选功能」中安装；本工具不会自动安装或改系统设置。',
      agentStatus === 'running_with_keys'
        ? '当前可以用「本机 SSH 代理」方式尝试。'
        : 'SSH 代理是可选项；没有密钥时请用 SSH 密码（不是云厂商网站密码）。本工具不代生成密钥、不改你的 SSH 配置。',
      '可以用「IP/域名 + 用户名 + SSH 登录密码」（新手默认）、私钥文件、本机 SSH 代理，或只读读取已有 OpenSSH config 主机别名。',
    ],
  };
}


module.exports = {
  getLocalSshPrepStatus,
  which,
  findSsh,
  findSshKeyscan,
  findBash,
  openLocalFile,
  openUrl,
  isMacOnlyToolError,
  ensureDataDirs,
  pathLooksLocal,
  sshControlPath,
};