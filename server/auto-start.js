'use strict';
/**
 * Windows 开机自动启动管理模块（基于当前用户注册表 HKCU\...\Run）。
 *
 * - 免管理员权限即可配置，Windows 任务管理器「启动应用」原生可见；
 * - 使用 PowerShell -EncodedCommand (UTF-16LE Base64) + UTF-8 输出编码，避免中文路径与代码页乱码；
 * - 默认优先启动便携根目录 ClaudeBridge.exe（支持 --minimized 启动后静默收进系统托盘）。
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cfg = require('../config');

const RUN_KEY_PS = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_KEY_DISPLAY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE_NAME = 'ClaudeBridge';

function resolveLaunchTarget(repoRoot) {
  const root = path.resolve(repoRoot || cfg.INSTALL_ROOT || cfg.REPO_ROOT || path.resolve(__dirname, '..'));
  const rootExe = path.join(root, 'ClaudeBridge.exe');
  if (fs.existsSync(rootExe)) {
    return { kind: 'exe', targetPath: rootExe };
  }
  const pubExe = path.join(root, 'winapp', 'publish', 'ClaudeBridge.exe');
  if (fs.existsSync(pubExe)) {
    return { kind: 'exe', targetPath: pubExe };
  }
  return { kind: 'script', targetPath: path.join(root, 'scripts', 'start.ps1') };
}

function buildCommandLine({ target, startMinimized = true } = {}) {
  const tgt = target || resolveLaunchTarget();
  const minFlag = startMinimized !== false;
  if (tgt.kind === 'exe') {
    return minFlag ? `"${tgt.targetPath}" --minimized` : `"${tgt.targetPath}"`;
  }
  return `powershell.exe -WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -File "${tgt.targetPath}"`;
}

function parseCommandLine(raw) {
  const cmd = String(raw == null ? '' : raw).trim();
  if (!cmd) {
    return { present: false, command: '', startMinimized: true, targetPath: '' };
  }
  let targetPath = '';
  const fileMatch = cmd.match(/-File\s+"([^"]+)"/i) || cmd.match(/-File\s+(\S+)/i);
  if (fileMatch) {
    targetPath = fileMatch[1].trim();
  } else {
    const qMatch = cmd.match(/^"([^"]+)"/);
    if (qMatch) targetPath = qMatch[1].trim();
    else targetPath = cmd.split(/\s+/)[0] || '';
  }
  const startMinimized = /(?:^|\s)(?:--minimized|--tray|--autostart)(?:\s|$)/i.test(cmd)
    || /-WindowStyle\s+Hidden/i.test(cmd);
  return {
    present: true,
    command: cmd,
    startMinimized,
    targetPath,
  };
}

function runPsEncoded(scriptText, runner) {
  const full = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n${scriptText}`;
  const b64 = Buffer.from(full, 'utf16le').toString('base64');
  if (typeof runner === 'function') {
    return runner(full, b64);
  }
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 8000,
  });
}

function normalizePathForCompare(p) {
  return String(p || '').trim().replace(/\//g, '\\').toLowerCase();
}

function getAutoStartStatus(opts = {}) {
  const plat = opts.platform || process.platform;
  const target = resolveLaunchTarget(opts.repoRoot);
  if (plat !== 'win32') {
    return {
      ok: true,
      supported: false,
      enabled: false,
      startMinimized: true,
      command: '',
      expectedCommand: buildCommandLine({ target, startMinimized: true }),
      targetKind: target.kind,
      targetPath: target.targetPath,
      stalePath: false,
      registryKey: RUN_KEY_DISPLAY,
      valueName: RUN_VALUE_NAME,
    };
  }

  const ps = [
    `$p = '${RUN_KEY_PS}'`,
    `$n = '${RUN_VALUE_NAME}'`,
    '$v = ""',
    'if (Test-Path -Path $p) {',
    '  $item = Get-ItemProperty -Path $p -Name $n -ErrorAction SilentlyContinue',
    '  if ($item -and $null -ne $item.$n) { $v = [string]$item.$n }',
    '}',
    '$b = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($v))',
    'Write-Output ("AUTOSTART_B64=" + $b)',
  ].join('\n');

  const r = runPsEncoded(ps, opts.runner);
  if (r && r.error) {
    return {
      ok: false,
      supported: true,
      enabled: false,
      startMinimized: true,
      command: '',
      expectedCommand: buildCommandLine({ target, startMinimized: true }),
      targetKind: target.kind,
      targetPath: target.targetPath,
      stalePath: false,
      registryKey: RUN_KEY_DISPLAY,
      valueName: RUN_VALUE_NAME,
      error: String(r.error.message || r.error),
    };
  }

  const out = String((r && r.stdout) || '');
  const m = out.match(/AUTOSTART_B64=([A-Za-z0-9+/=]*)/);
  let rawCmd = '';
  if (m && m[1]) {
    try {
      rawCmd = Buffer.from(m[1], 'base64').toString('utf8');
    } catch { /* ignore */ }
  }
  const parsed = parseCommandLine(rawCmd);
  const enabled = parsed.present;
  const startMinimized = enabled ? parsed.startMinimized : true;
  const stalePath = enabled
    && normalizePathForCompare(parsed.targetPath) !== normalizePathForCompare(target.targetPath);

  return {
    ok: true,
    supported: true,
    enabled,
    startMinimized,
    command: parsed.command,
    expectedCommand: buildCommandLine({ target, startMinimized }),
    targetKind: target.kind,
    targetPath: target.targetPath,
    stalePath,
    registryKey: RUN_KEY_DISPLAY,
    valueName: RUN_VALUE_NAME,
  };
}

function setAutoStart({ enabled, startMinimized = true } = {}, opts = {}) {
  const plat = opts.platform || process.platform;
  if (plat !== 'win32') {
    return {
      ok: false,
      supported: false,
      error: '当前仅支持 Windows 开机自动启动',
    };
  }
  const target = resolveLaunchTarget(opts.repoRoot);
  const want = enabled === true;
  if (want) {
    const cmdLine = buildCommandLine({ target, startMinimized: startMinimized !== false });
    const valB64 = Buffer.from(cmdLine, 'utf8').toString('base64');
    const ps = [
      `$p = '${RUN_KEY_PS}'`,
      `$n = '${RUN_VALUE_NAME}'`,
      `$val = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${valB64}'))`,
      'if (-not (Test-Path -Path $p)) { New-Item -Path $p -Force | Out-Null }',
      'Set-ItemProperty -Path $p -Name $n -Value $val -Type String',
      'Write-Output "AUTOSTART_SET=1"',
    ].join('\n');
    const r = runPsEncoded(ps, opts.runner);
    if (!r || r.status !== 0 || r.error) {
      return {
        ok: false,
        supported: true,
        error: '写入开机启动项失败：' + String((r && (r.stderr || r.error?.message)) || 'PowerShell 执行异常').trim().slice(0, 200),
      };
    }
  } else {
    const ps = [
      `$p = '${RUN_KEY_PS}'`,
      `$n = '${RUN_VALUE_NAME}'`,
      'if (Test-Path -Path $p) { Remove-ItemProperty -Path $p -Name $n -ErrorAction SilentlyContinue }',
      'Write-Output "AUTOSTART_CLEARED=1"',
    ].join('\n');
    const r = runPsEncoded(ps, opts.runner);
    if (!r || r.status !== 0 || r.error) {
      return {
        ok: false,
        supported: true,
        error: '移除开机启动项失败：' + String((r && (r.stderr || r.error?.message)) || 'PowerShell 执行异常').trim().slice(0, 200),
      };
    }
  }
  return getAutoStartStatus(opts);
}

module.exports = {
  RUN_KEY_PS,
  RUN_KEY_DISPLAY,
  RUN_VALUE_NAME,
  resolveLaunchTarget,
  buildCommandLine,
  parseCommandLine,
  getAutoStartStatus,
  setAutoStart,
};
