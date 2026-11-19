'use strict';
/**
 * Windows security / environment monitoring (read-only).
 * Inspired by cc-hahaeasy 1.0.13 daemon diagnostics:
 * - root/SecurityCenter2 AntivirusProduct displayName
 * - OS build / DisplayVersion / PROCESSOR_ARCHITECTURE
 * - third-party NetAdapterBinding (ComponentID not like ms_*)
 *
 * Does not disable AV, does not add exclusions automatically, does not kill processes.
 */
const { spawnSync } = require('node:child_process');
const os = require('node:os');

function runPowerShell(script, timeoutMs = 15000) {
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, shell: false }
  );
  return {
    status: r.status,
    stdout: String(r.stdout || '').trim(),
    stderr: String(r.stderr || '').trim(),
    error: r.error ? String(r.error.message || r.error) : null,
  };
}

function parseJsonLoose(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    // Sometimes PowerShell wraps with BOM or trailing noise
    const m = t.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (!m) return null;
    try {
      return JSON.parse(m[1]);
    } catch {
      return null;
    }
  }
}

function asStringList(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map((x) => String(x || '').trim()).filter(Boolean);
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s || s === 'null') return [];
    return [s];
  }
  return [String(v)].filter(Boolean);
}

/** Decode WMI AntivirusProduct.productState roughly (enabled / up to date). */
function decodeProductState(state) {
  const n = Number(state);
  if (!Number.isFinite(n)) return { raw: state, enabled: null, upToDate: null };
  // Common layout: bits in hex; enabled often checked via (state & 0x1000) etc.
  // Use widely documented heuristic:
  const hex = (n >>> 0).toString(16).padStart(6, '0');
  const mid = parseInt(hex.slice(2, 4), 16);
  const low = parseInt(hex.slice(4, 6), 16);
  const enabled = (mid & 0x10) !== 0;
  const upToDate = (low & 0x10) === 0;
  return { raw: state, hex, enabled, upToDate };
}

function collectWindowsSecurityProbe() {
  if (process.platform !== 'win32') {
    return {
      supported: false,
      detail: '仅 Windows 支持本机安全软件监测',
      antivirus: [],
      os: null,
      thirdPartyBindings: [],
      vpn: [],
      error: null,
    };
  }

  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$os = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' |
  Select-Object CurrentBuild, DisplayVersion, ProductName, CurrentMajorVersionNumber, CurrentMinorVersionNumber
$arch = [string]$env:PROCESSOR_ARCHITECTURE
$avs = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntivirusProduct -ErrorAction SilentlyContinue |
  ForEach-Object {
    [pscustomobject]@{
      displayName = [string]$_.displayName
      productState = $_.productState
      pathToSignedProductExe = [string]$_.pathToSignedProductExe
    }
  })
$binds = @(Get-NetAdapter -Physical -ErrorAction SilentlyContinue |
  Get-NetAdapterBinding -ErrorAction SilentlyContinue |
  Where-Object { $_.Enabled -and $_.ComponentID -notlike 'ms_*' } |
  Select-Object -ExpandProperty DisplayName -Unique)
$vpn = @()
try {
  $vpn = @(@(Get-VpnConnection -AllUserConnection -ErrorAction SilentlyContinue) + @(Get-VpnConnection -ErrorAction SilentlyContinue) |
    Where-Object { $_ } |
    ForEach-Object {
      [pscustomobject]@{
        name = [string]$_.Name
        connected = ($_.ConnectionStatus -eq 'Connected')
        kind = [string]$_.TunnelType
      }
    })
} catch {}
@{
  os = @{
    productName = [string]$os.ProductName
    currentBuild = [string]$os.CurrentBuild
    displayVersion = [string]$os.DisplayVersion
    arch = $arch
  }
  antivirus = $avs
  thirdPartyBindings = @($binds)
  vpn = $vpn
} | ConvertTo-Json -Compress -Depth 5
`.trim();

  const out = runPowerShell(script, 20000);
  if (out.error || out.status !== 0) {
    return {
      supported: true,
      detail: 'PowerShell 安全监测执行失败（只读）',
      antivirus: [],
      os: {
        productName: os.type(),
        currentBuild: null,
        displayVersion: null,
        arch: process.arch,
      },
      thirdPartyBindings: [],
      vpn: [],
      error: (out.error || out.stderr || out.stdout || 'powershell failed').slice(0, 400),
    };
  }

  const data = parseJsonLoose(out.stdout) || {};
  const antivirus = (Array.isArray(data.antivirus) ? data.antivirus : [])
    .map((a) => ({
      displayName: String((a && a.displayName) || '').trim(),
      productState: a && a.productState,
      state: decodeProductState(a && a.productState),
      pathToSignedProductExe: String((a && a.pathToSignedProductExe) || '').trim() || null,
    }))
    .filter((a) => a.displayName);

  return {
    supported: true,
    detail: '已读取 Windows 安全中心与网卡绑定（只读，未改系统）',
    antivirus,
    os: data.os || null,
    thirdPartyBindings: asStringList(data.thirdPartyBindings),
    vpn: Array.isArray(data.vpn) ? data.vpn : [],
    error: null,
  };
}

const RISKY_BINDING_HINTS = [
  { re: /WinDivert|Npcap|Npccap|npcap|Pcap|Wireshark|raw.?socket/i, id: 'capture_filter', tip: '抓包/过滤驱动' },
  { re: /TAP|TUN|Wintun|WireGuard|OpenVPN|VPN|虚拟/i, id: 'vpn_adapter', tip: 'VPN/虚拟网卡组件' },
  { re: /Clash|Mihomo|Proxifier|NetFilter|LF|Netfilter/i, id: 'proxy_filter', tip: '代理/流量改写组件' },
];

function assessSecurity(probe) {
  const issues = [];
  const solutions = [];

  if (!probe || probe.supported === false) {
    return {
      level: 'info',
      summary: probe && probe.detail ? probe.detail : '当前平台不做安全软件监测',
      issues: [],
      solutions: [],
    };
  }

  if (probe.error) {
    issues.push({
      id: 'probe_failed',
      level: 'warn',
      text: `安全监测命令失败：${probe.error.slice(0, 160)}`,
    });
    solutions.push({
      id: 'probe_failed',
      forIssue: 'probe_failed',
      title: '如何修复监测失败',
      steps: [
        '确认本机可运行 powershell.exe（系统自带）。',
        '若公司策略禁用脚本，可在「以管理员打开 PowerShell」后手动执行：Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntivirusProduct',
        '不影响继续使用向导；这只是只读诊断。',
      ],
    });
  }

  const avs = Array.isArray(probe.antivirus)
    ? probe.antivirus
    : Array.isArray(probe.antivirus && probe.antivirus.products)
      ? probe.antivirus.products
      : [];
  if (!avs.length && !probe.error) {
    issues.push({
      id: 'no_av',
      level: 'warn',
      text: 'Windows 安全中心未登记任何杀毒产品（可能未开启 Microsoft Defender，或策略隐藏了登记）',
    });
    solutions.push({
      id: 'no_av',
      forIssue: 'no_av',
      title: '建议开启系统防护',
      steps: [
        '打开「Windows 安全中心」→「病毒和威胁防护」，确认实时保护为开。',
        '若被第三方软件关掉了 Defender，可在该软件里恢复，或改用你信任的杀毒产品。',
        'TAKT 不会替你开关杀毒；这是安全建议，不是绕过。',
      ],
    });
  }

  const disabled = avs.filter((a) => a.state && a.state.enabled === false);
  for (const a of disabled) {
    issues.push({
      id: `av_off_${a.displayName}`,
      level: 'warn',
      text: `已安装「${a.displayName}」，但状态显示实时防护可能未开启`,
    });
    solutions.push({
      id: `av_off_${a.displayName}`,
      forIssue: `av_off_${a.displayName}`,
      title: `打开「${a.displayName}」实时防护`,
      steps: [
        `打开「${a.displayName}」主界面，确认实时保护 / 病毒防护为开启。`,
        '若提示被其它安全软件接管，保留一套主防护即可，避免两套互相打架。',
      ],
    });
  }

  const stale = avs.filter((a) => a.state && a.state.upToDate === false && a.state.enabled !== false);
  for (const a of stale) {
    issues.push({
      id: `av_stale_${a.displayName}`,
      level: 'info',
      text: `「${a.displayName}」病毒库可能不是最新`,
    });
    solutions.push({
      id: `av_stale_${a.displayName}`,
      forIssue: `av_stale_${a.displayName}`,
      title: `更新「${a.displayName}」`,
      steps: [`在「${a.displayName}」里执行「检查更新 / 更新病毒库」，更新后再继续配置。`],
    });
  }

  if (avs.length >= 2) {
    const names = avs.map((a) => a.displayName).join('、');
    issues.push({
      id: 'multi_av',
      level: 'warn',
      text: `检测到多款已登记杀毒产品：${names}。多套实时防护容易冲突，导致 SSH/Node/本机服务被误拦`,
    });
    solutions.push({
      id: 'multi_av',
      forIssue: 'multi_av',
      title: '处理多杀软冲突',
      steps: [
        '只保留一套作为主防护（常见是 Microsoft Defender，或你单位指定的那一套）。',
        '另一套改为“仅按需扫描”或卸载，避免双实时防护。',
        '若 TAKT / OpenSSH / node 被误报：在你保留的那套杀软里，把 TAKT 安装目录与数据目录加入“排除项/信任区”（需你本人在杀软界面操作，本工具不会自动加白）。',
        '排除只用于你信任的本机工具误报；不要关闭全部防护。',
      ],
    });
  } else if (avs.length === 1 && !disabled.length) {
    issues.push({
      id: 'av_ok',
      level: 'ok',
      text: `已检测到杀毒产品：${avs[0].displayName}${avs[0].state && avs[0].state.upToDate === false ? '（病毒库可能需更新）' : ''}`,
    });
  }

  const binds = probe.thirdPartyBindings || [];
  const matchedHints = [];
  for (const b of binds) {
    for (const h of RISKY_BINDING_HINTS) {
      if (h.re.test(b)) matchedHints.push({ binding: b, ...h });
    }
  }
  if (binds.length) {
    issues.push({
      id: 'third_party_bindings',
      level: matchedHints.length ? 'warn' : 'info',
      text: `物理网卡上有 ${binds.length} 个非微软协议绑定：${binds.slice(0, 8).join('、')}${binds.length > 8 ? '…' : ''}`,
    });
    solutions.push({
      id: 'third_party_bindings',
      forIssue: 'third_party_bindings',
      title: '网卡第三方绑定异常时怎么办',
      steps: [
        '打开「控制面板 → 网络和共享中心 → 更改适配器设置 → 网卡属性」，查看额外勾选的协议/服务。',
        '排查联网/SSH 问题时：可暂时退出 Clash / VPN / 抓包工具后再测；不要随意卸载不明驱动。',
        matchedHints.length
          ? `当前疑似相关：${matchedHints
              .slice(0, 5)
              .map((x) => `${x.binding}（${x.tip}）`)
              .join('；')}`
          : '若绑定名称不认识，优先记录名称，不要直接禁用全部。',
        'TAKT 急救不会改网卡绑定；需要改时请你在系统界面手动操作。',
      ],
    });
  }

  const vpnConnected = (probe.vpn || []).filter((v) => v && v.connected);
  if (vpnConnected.length) {
    issues.push({
      id: 'vpn_connected',
      level: 'info',
      text: `系统 VPN 已连接：${vpnConnected.map((v) => v.name).join('、')}`,
    });
    solutions.push({
      id: 'vpn_connected',
      forIssue: 'vpn_connected',
      title: 'VPN 导致连不上 VPS 时',
      steps: [
        '先断开系统 VPN 或代理客户端，再在配置向导里点「测试连接」。',
        '若必须走公司 VPN，请确认 VPN 是否放行 SSH 端口（常见 22）。',
      ],
    });
  }

  let level = 'ok';
  if (issues.some((i) => i.level === 'info') && !issues.some((i) => i.level === 'warn' || i.level === 'bad')) {
    level = 'ok';
  }
  if (issues.some((i) => i.level === 'warn')) level = 'warn';
  if (issues.some((i) => i.level === 'bad')) level = 'bad';

  const summary =
    level === 'ok'
      ? avs.length
        ? `安全监测正常：已识别 ${avs.map((a) => a.displayName).join('、')}。`
        : '安全监测完成，未发现需要立刻处理的项。'
      : '安全监测发现可能影响本机联网/SSH 的风险项，请按下方方案处理后再继续配置。';

  return { level, summary, issues, solutions };
}

function attachFixes(assessment) {
  const byId = new Map();
  for (const s of assessment.solutions || []) {
    if (s && s.forIssue) byId.set(s.forIssue, s);
  }
  const issues = (assessment.issues || []).map((issue) => {
    const sol = byId.get(issue.id);
    const fix = sol
      ? `${sol.title || '处理建议'}：${(sol.steps || []).join('；')}`
      : issue.fix || null;
    return { ...issue, fix: fix || undefined };
  });
  return { ...assessment, issues };
}

function inspectSecurity() {
  const probe = collectWindowsSecurityProbe();
  const assessment = attachFixes(assessSecurity(probe));
  const os = probe.os || {};
  return {
    at: new Date().toISOString(),
    platform: process.platform,
    source: 'cc-hahaeasy-1.0.13-compatible-readonly',
    probe,
    assessment,
    // Flattened fields for rescue.html
    os: {
      productName: os.productName || null,
      currentBuild: os.currentBuild || null,
      displayVersion: os.displayVersion || null,
      arch: os.arch || process.arch,
      archHint: os.arch || process.arch,
      release: os.displayVersion || os.currentBuild || null,
      detail: [os.productName, os.displayVersion && `版本 ${os.displayVersion}`, os.currentBuild && `Build ${os.currentBuild}`, os.arch]
        .filter(Boolean)
        .join(' · '),
    },
    antivirus: {
      detail: probe.error
        ? `杀软探测失败：${String(probe.error).slice(0, 160)}`
        : (probe.antivirus || []).length
          ? `安全中心登记 ${probe.antivirus.length} 款杀毒产品`
          : '安全中心未登记杀毒产品',
      products: (probe.antivirus || []).map((a) => ({
        displayName: a.displayName,
        productState: a.productState,
        enabled: a.state ? a.state.enabled : null,
        upToDate: a.state ? a.state.upToDate : null,
      })),
    },
    netBindings: {
      detail: (probe.thirdPartyBindings || []).length
        ? `第三方网卡绑定 ${probe.thirdPartyBindings.length} 项`
        : '未发现非微软协议绑定（或探测为空）',
      bindings: probe.thirdPartyBindings || [],
    },
    vpn: probe.vpn || [],
    error: probe.error || null,
    limits: [
      '只读：不关闭杀毒、不加白名单、不改网卡绑定、不结束进程',
      '杀软名单来自 Windows 安全中心登记，个别产品可能不登记',
      '解决方案需你本人在系统/杀软界面操作',
    ],
  };
}

module.exports = {
  inspectSecurity,
  collectWindowsSecurityProbe,
  assessSecurity,
  decodeProductState,
  runPowerShell,
};
