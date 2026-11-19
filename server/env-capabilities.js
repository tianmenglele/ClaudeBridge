'use strict';
/**
 * Route-aware capability catalog for TAKT.
 * Inspired by (not copied from):
 * - siteboon/claudecodeui (CloudCLI, AGPL) — optional install/open helper only
 * - Muchuaner/safe-code (MIT) — VPS zh locale / timezone / CloudCLI tunnel / remote desktop ideas
 * - FAswitch (closed) — local proxy/egress awareness only; no account hooks / 降智 / KYC
 */

const CAPABILITIES = [
  {
    id: 'local_monitor',
    title: '本机监测与修复',
    blurb: '杀软、网卡绑定、系统代理 / WinHTTP；点「一键监测」后才扫描。',
    routes: ['local', 'vm', 'vps'],
    side: 'local',
    href: '/monitor.html',
    accent: 'acc',
    source: 'takt + cc-hahaeasy 只读对齐',
  },
  {
    id: 'local_rescue',
    title: '本机网络急救',
    blurb: '清理用户系统代理 / 重置 WinHTTP（不结束 Clash/VPN）。',
    routes: ['local', 'vm', 'vps'],
    side: 'local',
    href: '/rescue.html',
    accent: 'warn',
    source: 'takt',
  },
  {
    id: 'local_cloudcli',
    title: '本机 CloudCLI（可选）',
    blurb: '用浏览器管本机 Claude Code 会话。第三方 AGPL 软件，需你本人安装；TAKT 不内嵌其源码。',
    routes: ['local'],
    side: 'local',
    href: '/tools.html#cloudcli-local',
    accent: 'acc',
    source: 'claudecodeui / CloudCLI（AGPL，外链安装）',
    license: 'AGPL-3.0',
  },
  {
    id: 'local_claude_prep',
    title: '本机 Node / Claude 准备',
    blurb: '检查本机是否已装 OpenSSH / Node / Claude；缺省时只提示你本人安装，不偷偷改系统。',
    routes: ['local'],
    side: 'local',
    href: '/wizard.html?route=local',
    accent: 'ok',
    source: 'takt',
  },
  {
    id: 'remote_ssh_wizard',
    title: 'SSH 连接与指纹核对',
    blurb: '连上虚拟机 / VPS，核对主机指纹后再改环境。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'acc',
    source: 'takt',
  },
  {
    id: 'remote_liveness',
    title: '远程保活（swap / earlyoom）',
    blurb: '降低内存紧张时 Claude 被杀掉的概率（B 档，需 sudo）。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'ok',
    source: 'takt（参考 Claude-Guardian 实践）',
  },
  {
    id: 'remote_novnc',
    title: '临时远程桌面（noVNC）',
    blurb: '仅 127.0.0.1 监听，经 SSH -L 转发打开；适合官方登录页。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'acc',
    source: 'takt + safe-code 远程桌面思路',
  },
  {
    id: 'remote_zh_locale',
    title: '远程中文环境',
    blurb: '装中文 locale / 字体（可选输入法），方便在远程桌面里操作。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'acc',
    source: 'safe-code 本土化思路（MIT 自研脚本）',
  },
  {
    id: 'remote_timezone',
    title: '远程时区',
    blurb: '按你选的时区设置 timedatectl（常见 Asia/Shanghai）；不做 IP 评分黑产逻辑。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'acc',
    source: 'safe-code / FAswitch 时区需求（自研安全版）',
  },
  {
    id: 'remote_cloudcli',
    title: '远程 CloudCLI + 本机隧道',
    blurb: '在 VPS/VM 安装 CloudCLI，本机 SSH 隧道打开网页。AGPL 第三方，需确认。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/tools.html#cloudcli-remote',
    accent: 'acc',
    source: 'safe-code + claudecodeui（AGPL 外链）',
    license: 'AGPL-3.0',
  },
  {
    id: 'remote_bbr',
    title: '临时 BBR',
    blurb: '运行时启用，不写持久配置；重启失效。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'warn',
    source: 'takt',
  },
  {
    id: 'remote_syncthing',
    title: '目录同步（Syncthing）',
    blurb: '本机与远程项目目录同步；工作台已有集成。',
    routes: ['vm', 'vps'],
    side: 'both',
    href: '/',
    accent: 'ok',
    source: 'takt（对应 safe-code 目录挂载需求）',
  },
  {
    id: 'remote_egress',
    title: '出口 IP 只读探测',
    blurb: '预检时显示远程出口 IP；不自动改路由 / 不固定住宅出口。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'ok',
    source: 'takt（safe-code IP 管理的只读替代）',
  },
  {
    id: 'remote_maintain',
    title: '维护面板（Safe Code 对齐）',
    blurb: '终端/RDP 隧道、出入口核对、防封指南；C 档项需风险确认。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/maintain.html',
    accent: 'warn',
    source: 'takt + safe-code 维护思路',
  },
  {
    id: 'remote_xfce',
    title: 'XFCE + xrdp 桌面',
    blurb: '完整远程桌面（向导勾选）。勿对公网裸开 3389，请用 SSH 隧道。',
    routes: ['vm', 'vps'],
    side: 'remote',
    href: '/wizard.html',
    accent: 'warn',
    source: 'safe-code 对齐',
  },
];

function forRoute(routeId) {
  const r = String(routeId || 'vps').toLowerCase();
  const route = r === 'local' || r === 'vm' || r === 'vps' ? r : 'vps';
  const items = CAPABILITIES.filter((c) => (c.routes || []).includes(route));
  const notes = [
    '按欢迎页/向导所选路线显示能力；本机不做远程桌面/远程 CloudCLI 安装。',
    'CloudCLI（claudecodeui）为 AGPL：TAKT 只提供安装命令与隧道，不内嵌其源码。',
    'FAswitch 的多账号档案、登录钩子、降智/KYC 等不纳入 TAKT。',
    'Safe Code 对齐项已接入：向导可勾选系统更新/工作用户/XFCE+xrdp/Chrome/Fcitx5；WebDAV 与出入口/本机控制等为 C 档，见「维护」页并需风险确认。',
    'Syncthing 仍是目录同步的默认稳妥选择；WebDAV 为高风险可选项。',
  ];
  try {
    const upstream = require('./env-upstream');
    const digest = upstream.getDigestNotes() || [];
    for (const n of digest) {
      const t = n && n.text ? String(n.text) : '';
      if (t && !notes.includes(t)) notes.push(t);
    }
  } catch (_e) { /* optional */ }
  return {
    route,
    local: items.filter((c) => c.side === 'local' || c.side === 'both'),
    remote: items.filter((c) => c.side === 'remote' || c.side === 'both'),
    all: items,
    notes,
  };
}

module.exports = {
  CAPABILITIES,
  forRoute,
};
