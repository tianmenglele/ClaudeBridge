'use strict';
/**
 * On-demand local environment monitor + repair.
 * Does not run until UI calls inspect. Never auto-disables AV / never auto-whitelists.
 */
const { spawnSync } = require('node:child_process');
const envSecurity = require('./env-security');
const envRescue = require('./env-rescue');

function openUri(target) {
  if (process.platform !== 'win32') {
    return { ok: false, detail: '仅 Windows 支持打开系统设置' };
  }
  const r = spawnSync(
    'cmd.exe',
    ['/c', 'start', '', String(target)],
    { windowsHide: true, encoding: 'utf8', timeout: 8000, shell: false }
  );
  return {
    ok: r.status === 0 && !r.error,
    detail: ((r.stdout || '') + (r.stderr || '') + (r.error ? String(r.error.message || r.error) : '')).trim().slice(0, 240) || `已请求打开：${target}`,
  };
}

function flushDns() {
  if (process.platform !== 'win32') return { ok: false, detail: '仅 Windows' };
  const r = spawnSync('ipconfig', ['/flushdns'], { windowsHide: true, encoding: 'utf8', timeout: 10000, shell: false });
  const detail = `${r.stdout || ''}${r.stderr || ''}`.trim().slice(0, 300);
  return { ok: r.status === 0 && !r.error, detail: detail || (r.error ? String(r.error.message) : 'ipconfig /flushdns') };
}

function buildFindings(security, network) {
  const findings = [];

  for (const issue of (security && security.assessment && security.assessment.issues) || []) {
    if (issue.level !== 'warn' && issue.level !== 'bad') continue;
    const id = String(issue.id || '');
    let repair = {
      id: `sec:${id}`,
      mode: 'guided',
      label: '打开处理界面',
      action: 'open_windows_security',
      confirmText: '将打开 Windows 安全中心，请在系统界面按方案操作（不会自动关杀软或加白）。',
    };
    if (id.startsWith('av_') || id === 'no_av' || id === 'multi_av' || id === 'probe_failed') {
      repair.action = 'open_windows_security';
      repair.label = '打开 Windows 安全中心';
    } else if (id === 'third_party_bindings') {
      repair.action = 'open_network_adapters';
      repair.label = '打开网卡属性';
      repair.confirmText = '将打开「网络连接」。请自行查看第三方绑定；TAKT 不会自动改驱动。';
    } else if (id === 'vpn_connected') {
      repair.action = 'open_vpn_settings';
      repair.label = '打开 VPN 设置';
      repair.confirmText = '将打开 Windows VPN 设置，请自行断开或调整。';
    }
    findings.push({
      id: `sec:${id}`,
      source: 'security',
      level: issue.level,
      text: issue.text,
      fix: issue.fix || null,
      repair,
    });
  }

  const netIssues = (network && network.assessment && network.assessment.issues) || [];
  for (const issue of netIssues) {
    if (issue.level !== 'warn' && issue.level !== 'bad') continue;
    const id = String(issue.id || '');
    if (id.startsWith('sec:')) continue; // leftover if rescue still merges
    let repair = null;
    if (id === 'user_proxy' || id === 'proxy_on' || /proxy/i.test(id) || /系统代理/.test(issue.text || '')) {
      repair = {
        id: `net:${id}`,
        mode: 'auto',
        label: '清理用户系统代理',
        action: 'clearUserProxy',
        confirmText: '将关闭当前用户系统代理与 PAC（先快照）。不会结束 Clash/VPN 进程。',
      };
    } else if (id === 'winhttp_proxy' || /WinHTTP/.test(issue.text || '')) {
      repair = {
        id: `net:${id}`,
        mode: 'auto',
        label: '重置 WinHTTP',
        action: 'resetWinHttp',
        confirmText: '将重置 WinHTTP 为直接访问（可能需管理员；先快照）。',
      };
    } else if (id === 'conflict_processes') {
      repair = {
        id: `net:${id}`,
        mode: 'guided',
        label: '查看说明',
        action: 'note_only',
        confirmText: '不会自动结束第三方进程。请在对应软件里自行退出后再测。',
      };
    } else {
      repair = {
        id: `net:${id}`,
        mode: 'guided',
        label: '查看方案',
        action: 'note_only',
        confirmText: issue.text || '请按方案手动处理。',
      };
    }
    // Normalize proxy issue ids from env-rescue assess()
    if (network.userProxy && network.userProxy.proxyEnable && (id === 'user_proxy_on' || /代理已开启|系统代理/.test(issue.text || ''))) {
      repair = {
        id: `net:${id}`,
        mode: 'auto',
        label: '清理用户系统代理',
        action: 'clearUserProxy',
        confirmText: '将关闭当前用户系统代理与 PAC（先快照）。不会结束 Clash/VPN 进程。',
      };
    }
    findings.push({
      id: `net:${id}`,
      source: 'network',
      level: issue.level,
      text: issue.text,
      fix: issue.fix || null,
      repair,
    });
  }

  // Explicit network findings if assess used different ids
  if (network && network.userProxy && network.userProxy.proxyEnable) {
    if (!findings.some((f) => f.repair && f.repair.action === 'clearUserProxy')) {
      findings.push({
        id: 'net:user_proxy_on',
        source: 'network',
        level: 'warn',
        text: `用户系统代理已开启：${network.userProxy.proxyServer || '（已开）'}`,
        fix: '关闭并清理当前用户的系统代理（含 PAC）；不结束 Clash/VPN。',
        repair: {
          id: 'net:user_proxy_on',
          mode: 'auto',
          label: '清理用户系统代理',
          action: 'clearUserProxy',
          confirmText: '将关闭当前用户系统代理与 PAC（先快照）。不会结束 Clash/VPN 进程。',
        },
      });
    }
  }
  if (network && network.winhttp && network.winhttp.supported && !network.winhttp.direct) {
    if (!findings.some((f) => f.repair && f.repair.action === 'resetWinHttp')) {
      findings.push({
        id: 'net:winhttp_proxy',
        source: 'network',
        level: 'warn',
        text: 'WinHTTP 代理不是直接访问；部分命令行工具可能仍走代理',
        fix: '重置 WinHTTP 代理为直接访问（可能需管理员）。',
        repair: {
          id: 'net:winhttp_proxy',
          mode: 'auto',
          label: '重置 WinHTTP',
          action: 'resetWinHttp',
          confirmText: '将重置 WinHTTP 为直接访问（可能需管理员；先快照）。',
        },
      });
    }
  }

  return findings;
}

function inspectMonitor() {
  const security = envSecurity.inspectSecurity();
  // Network-only inspect: temporarily avoid security merge by calling core pieces
  const network = envRescue.inspectRescue();
  // Strip security from network payload for UI clarity
  if (network && network.security) delete network.security;
  if (network && network.assessment && Array.isArray(network.assessment.issues)) {
    network.assessment.issues = network.assessment.issues.filter((i) => !String(i.id || '').startsWith('sec:'));
  }

  const findings = buildFindings(security, network);
  let level = 'ok';
  if (findings.some((f) => f.level === 'warn')) level = 'warn';
  if (findings.some((f) => f.level === 'bad')) level = 'bad';
  if (security.assessment && security.assessment.level === 'bad') level = 'bad';
  else if (security.assessment && security.assessment.level === 'warn' && level === 'ok') level = 'warn';
  if (network.assessment && network.assessment.level === 'warn' && level === 'ok') level = 'warn';

  const summary =
    level === 'ok'
      ? '监测完成：未发现需要立刻处理的风险项。'
      : `监测完成：发现 ${findings.length} 项需关注，可按项修复或一键修复。`;

  return {
    at: new Date().toISOString(),
    platform: process.platform,
    level,
    summary,
    findings,
    security,
    network: {
      at: network.at,
      userProxy: network.userProxy,
      winhttp: network.winhttp,
      conflicts: network.conflicts,
      assessment: network.assessment,
      limits: network.limits,
    },
    limits: [
      '默认不自动监测：需点击「一键监测」',
      '不关闭杀毒、不加白名单、不改网卡驱动绑定、不结束 Clash/VPN 进程',
      '可自动修复：清理用户系统代理、重置 WinHTTP、刷新 DNS',
      '需你本人在系统界面完成：杀软实时防护、多杀软冲突、网卡绑定、VPN',
    ],
  };
}

function runRepairAction(action, confirmTextIgnored) {
  if (action === 'clearUserProxy') {
    return envRescue.clearUserProxy();
  }
  if (action === 'resetWinHttp') {
    return envRescue.resetWinHttp();
  }
  if (action === 'flush_dns') {
    const out = flushDns();
    return { ok: out.ok, action, note: out.detail, steps: [{ id: 'flush_dns', ok: out.ok, detail: out.detail }] };
  }
  if (action === 'open_windows_security') {
    const out = openUri('ms-settings:windowsdefender');
    return {
      ok: out.ok,
      action,
      guided: true,
      note: out.ok
        ? '已打开 Windows 安全中心。请开启实时保护；TAKT 不会自动关杀软或加白。'
        : `打开失败：${out.detail}`,
      steps: [{ id: action, ok: out.ok, detail: out.detail }],
    };
  }
  if (action === 'open_network_adapters') {
    const out = openUri('ncpa.cpl');
    return {
      ok: out.ok,
      action,
      guided: true,
      note: out.ok ? '已打开网络连接。请自行查看绑定；不会自动改驱动。' : `打开失败：${out.detail}`,
      steps: [{ id: action, ok: out.ok, detail: out.detail }],
    };
  }
  if (action === 'open_vpn_settings') {
    const out = openUri('ms-settings:network-vpn');
    return {
      ok: out.ok,
      action,
      guided: true,
      note: out.ok ? '已打开 VPN 设置。请自行断开或调整。' : `打开失败：${out.detail}`,
      steps: [{ id: action, ok: out.ok, detail: out.detail }],
    };
  }
  if (action === 'note_only') {
    return {
      ok: true,
      action,
      guided: true,
      note: '此项需你本人在对应软件中处理；TAKT 不会自动结束第三方进程。',
      steps: [{ id: action, ok: true, detail: 'guided' }],
    };
  }
  throw new Error(`未知修复动作：${action}`);
}

function applyRepair(input = {}) {
  if (!input.confirm) throw new Error('修复需要 confirm=true');
  const scope = String(input.issueId || input.id || '').trim();
  const all = scope === 'all' || input.all === true;

  // Fresh findings
  const snap = inspectMonitor();
  const targets = all
    ? snap.findings.filter((f) => f.repair && f.repair.action && f.repair.action !== 'note_only')
    : snap.findings.filter((f) => f.id === scope);

  if (!targets.length) {
    // allow direct action override
    if (input.action) {
      const one = runRepairAction(String(input.action));
      return { ok: !!one.ok, results: [one], after: inspectMonitor(), note: one.note || '' };
    }
    throw new Error(all ? '没有可执行的修复项' : `未找到问题项：${scope || '(空)'}`);
  }

  // Dedupe by action when fixing all
  const seen = new Set();
  const results = [];
  for (const f of targets) {
    const action = f.repair.action;
    if (all && seen.has(action)) continue;
    seen.add(action);
    try {
      const out = runRepairAction(action);
      results.push({ issueId: f.id, ...out });
    } catch (e) {
      results.push({
        issueId: f.id,
        ok: false,
        action,
        note: String(e && e.message || e),
        steps: [],
      });
    }
  }

  // Always try DNS flush on 一键修复 (safe)
  if (all) {
    try {
      const dns = runRepairAction('flush_dns');
      results.push({ issueId: 'net:flush_dns', ...dns });
    } catch (_e) { /* ignore */ }
  }

  const after = inspectMonitor();
  const ok = results.length > 0 && results.every((r) => r.ok);
  return {
    ok,
    results,
    beforeLevel: snap.level,
    after,
    note: ok
      ? all
        ? '一键修复已执行（含可自动项与已打开的系统界面引导）。请再点「一键监测」确认。'
        : '该项修复已执行。请再点「一键监测」确认。'
      : '部分修复未成功，请查看结果明细。',
  };
}

module.exports = {
  inspectMonitor,
  applyRepair,
  buildFindings,
  openUri,
  flushDns,
};
