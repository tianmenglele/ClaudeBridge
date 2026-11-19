'use strict';
/**
 * VPS environment liveness / readiness helpers for the TAKT wizard.
 *
 * Inspired by public operational practices described in Claude-Guardian
 * (VPS route: memory budget, swap, earlyoom, firewall as C-tier).
 * This file is original TAKT code under the project MIT license — it does
 * NOT copy GPL-3.0 scripts from Claude-Guardian.
 *
 * Risk tiers (UI labels):
 *   A = readonly / informational
 *   B = reversible system tweak, confirm with plan once
 *   C = lockout risk (firewall / sshd) — never auto-executed here
 */

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function parseLivenessFacts(facts = {}) {
  const memAvailMb = num(facts.MEM_AVAILABLE_MB);
  const memTotalMb = num(facts.MEM_TOTAL_MB);
  const swapTotalMb = num(facts.SWAP_TOTAL_MB);
  const diskAvailKb = num(facts.DF_ROOT);
  const diskAvailMb = Math.floor(diskAvailKb / 1024);
  const earlyoom = String(facts.EARLYOOM || 'unknown');
  const bbr = String(facts.BBR || 'unknown');
  const ufw = String(facts.UFW || 'unknown');
  const oomRecent = String(facts.OOM_RECENT || 'unknown');
  const hasGit = String(facts.HAS_GIT || '');
  const hasWorkspace = String(facts.HAS_WORKSPACE || '');
  const hasNovnc = String(facts.HAS_NOVNC || '');
  const egressIp = String(facts.EGRESS_IP || '').trim();
  const bbrAvail = String(facts.BBR_AVAIL || '');

  const reserveMb = 512;
  const budgetMb = Math.max(0, memAvailMb - reserveMb);
  const swapMissing = swapTotalMb <= 0;
  const lowMem = memTotalMb > 0 && memTotalMb <= 2048;
  const tightAvail = memAvailMb > 0 && memAvailMb < 768;
  const diskTight = diskAvailMb > 0 && diskAvailMb < 2048;

  let recommendedSwapGb = 0;
  if (swapMissing) {
    if (memTotalMb <= 2048) recommendedSwapGb = 2;
    else if (memTotalMb <= 4096) recommendedSwapGb = 2;
    else if (memTotalMb <= 8192) recommendedSwapGb = 4;
    else recommendedSwapGb = 4;
  }

  const issues = [];
  if (swapMissing && (lowMem || tightAvail)) {
    issues.push({ id: 'swap_missing', severity: 'warn', text: '未配置 swap，小内存机器在装依赖或开远程浏览器时更容易 OOM 失联。' });
  }
  if (tightAvail) {
    issues.push({ id: 'mem_tight', severity: 'warn', text: `可用内存约 ${memAvailMb}MB，建议至少给系统/sshd/tmux 留 512MB。` });
  }
  if (earlyoom !== 'active' && (lowMem || swapMissing)) {
    issues.push({ id: 'earlyoom_off', severity: 'info', text: '未检测到 earlyoom；可用时它会先于内核 OOM killer 结束重任务，降低 sshd 被杀风险。' });
  }
  if (oomRecent === 'yes') {
    issues.push({ id: 'oom_history', severity: 'warn', text: '本机启动以来内核日志里出现过 OOM 记录。' });
  }
  if (diskTight) {
    issues.push({ id: 'disk_tight', severity: 'warn', text: `根分区剩余约 ${diskAvailMb}MB，装 Node/Claude 或建 swap 前请确认空间。` });
  }
  if (egressIp && egressIp !== 'unknown' && egressIp !== 'missing') {
    issues.push({ id: 'egress_seen', severity: 'info', text: `当前出口 IP 探测为 ${egressIp}（仅供核对，不等于账号安全结论）。` });
  } else if (String(facts.NET_OK || '') === 'yes') {
    issues.push({ id: 'egress_unknown', severity: 'info', text: '未能读到出口 IP；不影响安装，可在验证步再测。' });
  }

  let level = 'ok';
  if (issues.some((i) => i.severity === 'warn')) level = 'warn';
  if (memAvailMb > 0 && memAvailMb < 256) level = 'critical';

  return {
    memAvailMb,
    memTotalMb,
    swapTotalMb,
    diskAvailMb,
    earlyoom,
    bbr,
    bbrAvail,
    ufw,
    oomRecent,
    egressIp: egressIp && egressIp !== 'unknown' ? egressIp : null,
    hasGit: hasGit && hasGit !== 'missing',
    hasWorkspace: hasWorkspace === 'yes',
    hasNovnc: hasNovnc === 'yes',
    reserveMb,
    budgetMb,
    swapMissing,
    lowMem,
    recommendedSwapGb,
    issues,
    level,
    summary:
      level === 'critical'
        ? '内存告急，建议先加 swap / 减负再继续安装。'
        : level === 'warn'
          ? '环境可用，但有保活风险项，建议在变更清单里勾选对应加固项。'
          : '内存与基础工具状态正常（只读结论）。',
  };
}

function buildOptionalCandidates(liveness, facts = {}) {
  const out = [];
  const sudo = String(facts.SUDO || '') === 'yes';

  if (!liveness.hasGit) {
    out.push({
      id: 'git',
      title: '安装 git',
      reason: '远端仓库与常见开发流程需要 git',
      sudo: true,
      riskTier: 'B',
      defaultSelected: true,
      requiresSudo: true,
      commandPreview: 'sudo -n apt-get install -y git',
      source: 'distro-apt',
      version: 'distro-default',
      permission: 'sudo',
      impact: '安装系统包 git；不改 sshd/防火墙',
      status: 'pending',
    });
  }

  if (liveness.swapMissing && liveness.recommendedSwapGb > 0) {
    const gb = liveness.recommendedSwapGb;
    const needMb = gb * 1024 + 512;
    const diskOk = liveness.diskAvailMb <= 0 || liveness.diskAvailMb >= needMb;
    out.push({
      id: 'swapfile',
      title: `创建 ${gb}G swapfile（保活）`,
      reason: diskOk
        ? '小内存 VPS 防 OOM 失联；写入 /swapfile 与 fstab 标记行'
        : `磁盘剩余约 ${liveness.diskAvailMb}MB，不足以安全创建 ${gb}G swap`,
      sudo: true,
      riskTier: 'B',
      defaultSelected: diskOk && (liveness.lowMem || liveness.level !== 'ok'),
      requiresSudo: true,
      blocked: !diskOk || !sudo,
      status: !diskOk ? 'blocked_disk' : (!sudo ? 'blocked_no_sudo' : 'pending'),
      commandPreview: [
        `sudo fallocate -l ${gb}G /swapfile`,
        'sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile',
        "echo '/swapfile none swap sw 0 0 # takt-owned-swap' | sudo tee -a /etc/fstab",
      ].join('\n'),
      source: 'takt-liveness',
      version: `${gb}G`,
      permission: 'sudo',
      impact: '新增 swap；不改 sshd/防火墙；可用 swapoff 回滚（需人工）',
      meta: { swapGb: gb },
    });
  }

  if (liveness.earlyoom !== 'active') {
    out.push({
      id: 'earlyoom',
      title: '安装并启用 earlyoom',
      reason: '可用内存过低时优先结束重任务，避开 sshd/tmux',
      sudo: true,
      riskTier: 'B',
      defaultSelected: liveness.level !== 'ok',
      requiresSudo: true,
      blocked: !sudo,
      status: sudo ? 'pending' : 'blocked_no_sudo',
      commandPreview: [
        'sudo -n apt-get install -y earlyoom',
        'sudo tee /etc/default/earlyoom',
        'sudo systemctl enable --now earlyoom',
      ].join('\n'),
      source: 'distro-apt + takt-liveness',
      version: 'distro-default',
      permission: 'sudo',
      impact: '安装 earlyoom 并开机自启；不改 sshd/防火墙',
    });
  }

  if (!liveness.hasNovnc) {
    const memOk = !(liveness.memTotalMb > 0 && liveness.memTotalMb < 1500);
    out.push({
      id: 'novnc_stack',
      title: '安装临时远程桌面（Xvfb + noVNC，仅本机监听）',
      reason: memOk
        ? '供在 VPS 浏览器完成 Claude 官方登录；5901/6080 只绑 127.0.0.1，须 SSH -L 转发'
        : '内存偏小，远程桌面可能挤占 sshd；建议先加 swap 再装',
      sudo: true,
      riskTier: 'B',
      defaultSelected: false,
      requiresSudo: true,
      blocked: !sudo,
      status: sudo ? 'pending' : 'blocked_no_sudo',
      commandPreview: 'apt install xvfb x11vnc novnc websockify openbox；写入 ~/.takt/novnc/start|stop.sh',
      source: 'distro-apt + takt-desktop',
      version: 'loopback-only',
      permission: 'sudo',
      impact: '安装桌面组件与启停脚本；默认不常驻；不开放公网端口、不改 sshd',
    });
  }

  out.push({
    id: 'zh_locale',
    title: '安装远程中文 locale / 字体',
    reason: '方便在远程桌面里用中文界面；不探测出口、不上报定位。',
    sudo: true,
    riskTier: 'B',
    defaultSelected: false,
    requiresSudo: true,
    blocked: !sudo,
    status: sudo ? 'pending' : 'blocked_no_sudo',
    commandPreview: 'apt install locales fonts-wqy-* language-pack-zh-hans; locale-gen zh_CN.UTF-8',
    source: 'takt-desktop (safe-code 本土化思路)',
    version: 'zh_CN.UTF-8',
    permission: 'sudo',
    impact: '安装语言包与字体；写入用户 ~/.bashrc 的 LANG 提示',
  });

  out.push({
    id: 'timezone_set',
    title: '设置远程时区（默认 Asia/Shanghai）',
    reason: '用 timedatectl 设置你选的时区；不做 IP 评分或自动改系统代理。',
    sudo: true,
    riskTier: 'B',
    defaultSelected: false,
    requiresSudo: true,
    blocked: !sudo,
    status: sudo ? 'pending' : 'blocked_no_sudo',
    commandPreview: 'timedatectl set-timezone <TZ>',
    source: 'takt-desktop',
    version: 'timedatectl',
    permission: 'sudo',
    impact: '只改系统时区；不改 sshd/防火墙',
  });

  out.push({
    id: 'cloudcli_stack',
    title: '安装远程 CloudCLI（AGPL 第三方，需确认）',
    reason: '在远程装 CloudCLI，经 SSH 隧道在本机浏览器打开。许可为 AGPL；TAKT 不内嵌其源码。',
    sudo: false,
    riskTier: 'B',
    defaultSelected: false,
    requiresSudo: false,
    blocked: false,
    status: 'pending',
    commandPreview: 'npm i -g @cloudcli-ai/cloudcli；~/.takt/cloudcli/start|stop.sh（127.0.0.1:3001）',
    source: 'npm @cloudcli-ai/cloudcli (AGPL)',
    version: 'npx/latest',
    permission: 'user',
    impact: '用户目录安装启停脚本；仅本机回环监听；需本机 SSH -L 3001',
  });

  const bbrAlready = String(liveness.bbr || '') === 'bbr';
  const bbrListed = /\bbbr\b/i.test(String(liveness.bbrAvail || ''));
  if (!bbrAlready) {
    out.push({
      id: 'bbr_temp',
      title: '临时启用 BBR（不持久化）',
      reason: bbrListed || !liveness.bbrAvail
        ? `当前 ${liveness.bbr || 'unknown'} → 临时 bbr；原值写入 ~/.takt/bbr-original.txt，可回滚。持久化属 C 档，本项不做。`
        : `可用拥塞算法列表未见 bbr（${liveness.bbrAvail || 'unknown'}），执行时可能失败并停止该项`,
      sudo: true,
      riskTier: 'B',
      defaultSelected: false,
      requiresSudo: true,
      blocked: !sudo,
      status: sudo ? 'pending' : 'blocked_no_sudo',
      commandPreview: 'sysctl -w net.ipv4.tcp_congestion_control=bbr（仅运行时，不写 sysctl.d）',
      source: 'takt-line',
      version: 'temporary',
      permission: 'sudo',
      impact: '只影响新建 TCP 连接；不改 sshd/防火墙；不写持久配置',
    });
  }

  // Informational only — never selected for auto execute
  out.push({
    id: 'bbr_info',
    title: 'BBR / 线路状态（只读说明）',
    reason: `当前 congestion_control=${liveness.bbr || 'unknown'}；可用=${liveness.bbrAvail || 'unknown'}。持久写 sysctl.d 属 C 档，本向导不自动做。`,
    sudo: false,
    riskTier: 'A',
    defaultSelected: false,
    optionalNoteOnly: true,
    commandPreview: '# readonly: sysctl net.ipv4.tcp_congestion_control',
    source: 'takt-liveness',
    version: '-',
    permission: 'none',
    impact: '不改动系统',
    status: 'noted',
  });

  out.push({
    id: 'firewall_c_note',
    title: '入站防火墙（C 档，不自动执行）',
    reason: `当前 ufw=${liveness.ufw || 'unknown'}。请在下方「防火墙预演」填写 ADMIN_NET 生成文本；启用默认丢弃入站可能锁死 SSH。`,
    sudo: false,
    riskTier: 'C',
    defaultSelected: false,
    optionalNoteOnly: true,
    commandPreview: '# never auto: firewall enable is C-tier lockout risk',
    source: 'takt-policy',
    version: '-',
    permission: 'none',
    impact: '本向导永不自动改防火墙/sshd',
    status: 'noted',
  });

  if (liveness.egressIp) {
    out.push({
      id: 'egress_note',
      title: '出口 IP（只读）',
      reason: `预检探测到出口 ${liveness.egressIp}。请与预期地区核对；不等于免封或账号状态。`,
      sudo: false,
      riskTier: 'A',
      defaultSelected: false,
      optionalNoteOnly: true,
      commandPreview: '# readonly curl https://api.ipify.org',
      source: 'takt-liveness',
      version: '-',
      permission: 'none',
      impact: '不改动系统',
      status: 'noted',
    });
  }

  return out;
}

function selectPlanItems(coreItems, optionalCandidates, selectedIds) {
  const selected = new Set((selectedIds || []).map(String));
  const notes = [];
  const opted = [];
  for (const c of optionalCandidates || []) {
    if (c.optionalNoteOnly) {
      notes.push({ ...c, status: 'noted', selected: false });
      continue;
    }
    if (selected.has(c.id)) {
      if (c.blocked || String(c.status || '').startsWith('blocked_')) {
        opted.push({ ...c, selected: true });
      } else {
        opted.push({ ...c, selected: true, status: 'pending' });
      }
    }
  }
  const defaultIds = (optionalCandidates || [])
    .filter((c) => c.defaultSelected && !c.optionalNoteOnly && !c.blocked)
    .map((c) => c.id);
  return {
    items: [...coreItems, ...opted, ...notes],
    selectedOptionalIds: [...selected],
    defaultOptionalIds: defaultIds,
  };
}

function defaultSelectedIds(optionalCandidates) {
  return (optionalCandidates || [])
    .filter((c) => c.defaultSelected && !c.optionalNoteOnly && !c.blocked)
    .map((c) => c.id);
}

function buildSwapInstallScript(swapGb) {
  const gb = Math.max(1, Math.min(8, Number(swapGb) || 2));
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
if swapon --show 2>/dev/null | grep -q .; then echo SWAP_ALREADY_OK; exit 0; fi
if [ -f /swapfile ]; then echo SWAPFILE_EXISTS_NOT_ACTIVE; exit 1; fi
AVAIL_KB=$(df -Pk / | awk 'NR==2{print $4}')
NEED_KB=$(( ${gb} * 1024 * 1024 + 512 * 1024 ))
if [ -n "$AVAIL_KB" ] && [ "$AVAIL_KB" -lt "$NEED_KB" ]; then echo SWAP_DISK_SHORT; exit 1; fi
sudo -n fallocate -l ${gb}G /swapfile
sudo -n chmod 600 /swapfile
sudo -n mkswap /swapfile
sudo -n swapon /swapfile
if ! grep -q 'takt-owned-swap' /etc/fstab 2>/dev/null; then
  echo '/swapfile none swap sw 0 0 # takt-owned-swap' | sudo -n tee -a /etc/fstab >/dev/null
fi
echo 'vm.swappiness=10' | sudo -n tee /etc/sysctl.d/99-takt-swap.conf >/dev/null
sudo -n sysctl -p /etc/sysctl.d/99-takt-swap.conf >/dev/null 2>&1 || true
swapon --show | head -3
echo SWAP_INSTALL_OK=${gb}G
`.trim();
}

function buildEarlyoomInstallScript() {
  return `
set -euo pipefail
CANCEL="$HOME/.takt/wizard-cancel"
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
if systemctl is-active earlyoom >/dev/null 2>&1; then echo EARLYOOM_ALREADY_OK; exit 0; fi
sudo -n apt-get update -y
sudo -n apt-get install -y earlyoom
printf '%s\\n' 'EARLYOOM_ARGS="-m 10 -s 10 -r 3600 --avoid ^(sshd|systemd|tmux) --prefer ^(chrome|Xvfb|x11vnc)$"' | sudo -n tee /etc/default/earlyoom >/dev/null
sudo -n systemctl enable --now earlyoom
systemctl is-active earlyoom
echo EARLYOOM_INSTALL_OK
`.trim();
}

module.exports = {
  parseLivenessFacts,
  buildOptionalCandidates,
  selectPlanItems,
  defaultSelectedIds,
  buildSwapInstallScript,
  buildEarlyoomInstallScript,
};
