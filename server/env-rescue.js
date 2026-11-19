'use strict';
/**
 * Windows network rescue for Claude env setup.
 * Inspect first; clear user/system proxy only after explicit confirm.
 * Does not kill third-party VPN/Clash processes.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const cfg = require('../config');

const INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const CONFLICT_PROCESS_NAMES = [
  'clash',
  'clash-verge',
  'clash-meta',
  'Clash for Windows',
  'FlClash',
  'mihomo',
  'verge-mihomo',
  'sing-box',
  'v2ray',
  'xray',
  'ss-local',
  'Proxifier',
  'Proxyman',
  'cc-hahaeasy',
  'cc-hahaeasy-daemon',
  'cc-hahaeasy-app-win',
];

function rescueDir() {
  const dir = path.join(cfg.TAKT_HOME, 'rescue');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runCmd(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    windowsHide: true,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 12000,
    shell: false,
  });
  return {
    status: r.status,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || ''),
    error: r.error ? String(r.error.message || r.error) : null,
  };
}

function parseRegValue(stdout, name) {
  const lines = String(stdout || '').split(/\r?\n/);
  const re = new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, 'i');
  for (const line of lines) {
    const m = line.match(re);
    if (m) return m[1].trim();
  }
  return null;
}

function readUserProxy() {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      proxyEnable: false,
      proxyServer: null,
      proxyOverride: null,
      autoConfigUrl: null,
      detail: '仅 Windows 支持本机网络急救',
    };
  }
  const enableOut = runCmd('reg', ['query', INTERNET_SETTINGS, '/v', 'ProxyEnable']);
  const serverOut = runCmd('reg', ['query', INTERNET_SETTINGS, '/v', 'ProxyServer']);
  const overrideOut = runCmd('reg', ['query', INTERNET_SETTINGS, '/v', 'ProxyOverride']);
  const pacOut = runCmd('reg', ['query', INTERNET_SETTINGS, '/v', 'AutoConfigURL']);
  const enableRaw = parseRegValue(enableOut.stdout, 'ProxyEnable');
  const proxyEnable = enableRaw === '0x1' || enableRaw === '1';
  return {
    supported: true,
    proxyEnable,
    proxyServer: parseRegValue(serverOut.stdout, 'ProxyServer'),
    proxyOverride: parseRegValue(overrideOut.stdout, 'ProxyOverride'),
    autoConfigUrl: parseRegValue(pacOut.stdout, 'AutoConfigURL'),
    detail: proxyEnable
      ? '当前用户已开启「使用代理服务器」'
      : (parseRegValue(pacOut.stdout, 'AutoConfigURL') ? '未开手动代理，但配置了自动配置脚本(PAC)' : '当前用户未开启系统手动代理'),
  };
}

function readWinHttpProxy() {
  if (process.platform !== 'win32') {
    return { supported: false, raw: '', direct: true, detail: '非 Windows' };
  }
  const out = runCmd('netsh', ['winhttp', 'show', 'proxy']);
  const raw = `${out.stdout || ''}${out.stderr || ''}`.trim();
  const direct = /Direct access|直接访问|（无代理服务器）|no proxy/i.test(raw) && !/Proxy Server|代理服务器/i.test(raw.split('\n').filter((l) => /Proxy|代理/.test(l)).join('\n').replace(/Direct|直接/gi, ''));
  // Safer: treat as proxied if a Proxy Server line has a host
  const proxied = /Proxy Server(?:s)?\s*[.:：]\s*\S+/i.test(raw) || /代理服务器\s*[.:：]\s*\S+/i.test(raw);
  return {
    supported: true,
    raw: raw.slice(0, 1200),
    direct: !proxied,
    detail: proxied ? 'WinHTTP 当前可能走代理（部分 CLI/服务会读这项）' : 'WinHTTP 看起来是直接访问',
    commandError: out.error || (out.status !== 0 ? (out.stderr || 'netsh failed').slice(0, 200) : null),
  };
}

function readUserEnvProxy() {
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy'];
  const found = {};
  for (const k of keys) {
    if (process.env[k]) found[k] = String(process.env[k]).slice(0, 200);
  }
  return {
    processEnv: found,
    detail: Object.keys(found).length
      ? '当前 TAKT 进程环境变量里有代理相关项（不等于已写入用户永久环境变量）'
      : '当前 TAKT 进程未看到 HTTP(S)_PROXY 等变量',
  };
}

function listConflictProcesses() {
  if (process.platform !== 'win32') return [];
  const out = runCmd('tasklist', ['/FO', 'CSV', '/NH']);
  const text = `${out.stdout || ''}`.toLowerCase();
  const hits = [];
  for (const name of CONFLICT_PROCESS_NAMES) {
    const needle = String(name).toLowerCase();
    if (text.includes(needle)) {
      hits.push({ name, detail: '进程列表中出现近似名称（只读提示，不会结束进程）' });
    }
  }
  // Also match .exe forms
  const extra = ['clash-verge.exe', 'mihomo.exe', 'sing-box.exe', 'v2ray.exe', 'xray.exe'];
  for (const exe of extra) {
    if (text.includes(exe) && !hits.some((h) => h.name.toLowerCase().includes(exe.replace('.exe', '')))) {
      hits.push({ name: exe, detail: '进程列表中出现该可执行名（只读）' });
    }
  }
  return hits;
}

function assess(userProxy, winhttp, conflicts) {
  const issues = [];
  if (userProxy.proxyEnable) {
    issues.push({
      id: 'user_proxy_on',
      level: 'warn',
      text: `用户系统代理已开启${userProxy.proxyServer ? `：${userProxy.proxyServer}` : ''}`,
    });
  }
  if (userProxy.autoConfigUrl) {
    issues.push({
      id: 'pac_set',
      level: 'warn',
      text: `已设置自动配置脚本(PAC)：${userProxy.autoConfigUrl}`,
    });
  }
  if (winhttp && winhttp.supported && !winhttp.direct) {
    issues.push({
      id: 'winhttp_proxy',
      level: 'warn',
      text: 'WinHTTP 代理不是直接访问；部分命令行工具可能仍走代理',
    });
  }
  if (conflicts.length) {
    issues.push({
      id: 'conflict_processes',
      level: 'info',
      text: `检测到可能相关的代理/VPN 进程 ${conflicts.length} 个（急救不会自动结束它们）`,
    });
  }
  let level = 'ok';
  if (issues.some((i) => i.level === 'warn')) level = 'warn';
  if (!issues.length) {
    issues.push({ id: 'clean', level: 'ok', text: '未发现已开启的用户系统代理；仍可查看详情或做预防性清理' });
  }
  return {
    level,
    summary:
      level === 'ok'
        ? '本机系统代理看起来正常；若网页仍异常，请检查浏览器扩展或其它代理软件。'
        : '发现可能影响联网的系统代理设置。可先「保存快照」，再确认后清理。',
    issues,
  };
}

function inspectRescue(runner) {
  const inspectFn = runner && typeof runner.inspect === 'function' ? runner.inspect : null;
  if (inspectFn) return inspectFn();

  const userProxy = readUserProxy();
  const winhttp = readWinHttpProxy();
  const envProxy = readUserEnvProxy();
  const conflicts = listConflictProcesses();
  const assessment = assess(userProxy, winhttp, conflicts);
  return {
    at: new Date().toISOString(),
    platform: process.platform,
    userProxy,
    winhttp,
    envProxy,
    conflicts,
    assessment,
    actions: {
      clearUserProxy: {
        id: 'clearUserProxy',
        label: '关闭并清理当前用户的系统代理（含 PAC）',
        risk: 'B',
        needsConfirm: true,
        note: '写入前会先保存快照到 TAKT 数据目录。不结束 Clash/VPN 进程。',
      },
      resetWinHttp: {
        id: 'resetWinHttp',
        label: '重置 WinHTTP 代理为直接访问',
        risk: 'B',
        needsConfirm: true,
        note: '部分环境可能需要管理员权限；失败时会原样报告，不会假装成功。',
      },
    },
    limits: [
      '不自动结束第三方 Clash / VPN / cc-hahaeasy 等进程',
      '不修改防火墙、sshd、网卡驱动绑定',
      '杀软 / 网卡安全监测请用「监测」页，本页只管代理急救',
      '不代登 Claude，不下载或安装代理内核',
    ],
  };
}

function writeSnapshot(snapshot) {
  const dir = path.join(rescueDir(), 'snapshots');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `snap-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2), 'utf8');
  const latest = path.join(rescueDir(), 'last-snapshot.json');
  fs.writeFileSync(latest, JSON.stringify(snapshot, null, 2), 'utf8');
  return { file, latest };
}

function saveSnapshot(runner) {
  const state = inspectRescue(runner);
  const saved = writeSnapshot(state);
  return { ok: true, saved, state };
}

function clearUserProxy(runner) {
  if (runner && typeof runner.clearUserProxy === 'function') return runner.clearUserProxy();
  if (process.platform !== 'win32') throw new Error('仅 Windows 支持清理用户系统代理');
  const before = inspectRescue();
  const saved = writeSnapshot(before);
  const steps = [];
  const disable = runCmd('reg', ['add', INTERNET_SETTINGS, '/v', 'ProxyEnable', '/t', 'REG_DWORD', '/d', '0', '/f']);
  steps.push({
    id: 'ProxyEnable=0',
    ok: disable.status === 0 && !disable.error,
    detail: (disable.stdout || disable.stderr || disable.error || '').slice(0, 240),
  });
  // Clear PAC
  const delPac = runCmd('reg', ['delete', INTERNET_SETTINGS, '/v', 'AutoConfigURL', '/f']);
  steps.push({
    id: 'delete AutoConfigURL',
    ok: delPac.status === 0 || /unable找到|unable to find|ERROR: The system was unable to find/i.test(`${delPac.stdout}\n${delPac.stderr}`),
    detail: (delPac.stdout || delPac.stderr || delPac.error || '').slice(0, 240),
  });
  // Keep ProxyServer value but disabled is enough; also blank it for clarity
  const clearServer = runCmd('reg', ['add', INTERNET_SETTINGS, '/v', 'ProxyServer', '/t', 'REG_SZ', '/d', '', '/f']);
  steps.push({
    id: 'clear ProxyServer',
    ok: clearServer.status === 0 && !clearServer.error,
    detail: (clearServer.stdout || clearServer.stderr || clearServer.error || '').slice(0, 240),
  });
  const after = inspectRescue();
  const ok = steps.every((s) => s.ok) && after.userProxy && after.userProxy.proxyEnable === false;
  return {
    ok,
    action: 'clearUserProxy',
    saved,
    steps,
    before: before.assessment,
    after: after.assessment,
    state: after,
    note: ok ? '已关闭当前用户系统代理。若浏览器仍异常，请检查扩展与其它代理软件。' : '部分步骤未成功，请查看 steps；未假装全部完成。',
  };
}

function resetWinHttp(runner) {
  if (runner && typeof runner.resetWinHttp === 'function') return runner.resetWinHttp();
  if (process.platform !== 'win32') throw new Error('仅 Windows 支持重置 WinHTTP');
  const before = inspectRescue();
  const saved = writeSnapshot(before);
  const out = runCmd('netsh', ['winhttp', 'reset', 'proxy']);
  const ok = out.status === 0 && !out.error;
  const after = inspectRescue();
  return {
    ok,
    action: 'resetWinHttp',
    saved,
    steps: [
      {
        id: 'netsh winhttp reset proxy',
        ok,
        detail: `${out.stdout || ''}${out.stderr || ''}${out.error || ''}`.trim().slice(0, 400),
      },
    ],
    before: before.assessment,
    after: after.assessment,
    state: after,
    note: ok
      ? '已请求重置 WinHTTP 代理。'
      : '重置 WinHTTP 失败（可能需要管理员权限）。用户系统代理未因此回滚；快照已保存。',
  };
}

function applyRescue(input = {}, runner) {
  const action = String(input.action || '').trim();
  if (!input.confirm) throw new Error('急救写入需要 confirm=true');
  if (action === 'clearUserProxy') return clearUserProxy(runner);
  if (action === 'resetWinHttp') return resetWinHttp(runner);
  if (action === 'snapshot') return saveSnapshot(runner);
  throw new Error('未知急救动作。可选：snapshot、clearUserProxy、resetWinHttp');
}

module.exports = {
  CONFLICT_PROCESS_NAMES,
  inspectRescue,
  saveSnapshot,
  clearUserProxy,
  resetWinHttp,
  applyRescue,
  readUserProxy,
  readWinHttpProxy,
  listConflictProcesses,
  assess,
  parseRegValue,
};
