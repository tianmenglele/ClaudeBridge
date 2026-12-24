/* TAKT full-site zh-CN / en engine. HTML stays Chinese by default; apply() swaps via map. */
(function (global) {
  'use strict';
  if (global.TaktI18n && global.TaktI18n.__ready) return;

  var LS_KEY = 'claudebridge.locale';
  var ALLOWED = { 'zh-CN': 1, en: 1 };
  var listeners = [];
  var locale = 'zh-CN';
  var applied = false;

  /** Exact Chinese UI strings → English (brand 云桥台 / legacy 通配台 → ClaudeBridge). */
  var DICT = {
    /* nav */
    '概览主页': 'Overview',
    '目录与设置': 'Paths & Settings',
    '本机桥接': 'Local Bridge',
    '组件更新': 'Updates',
    '环境监测': 'Monitor',
    '网络急救': 'Network Rescue',
    '远程维护': 'Remote Maintain',
    '系统更多': 'More',
    '重新配置': 'Reconfigure',
    '日常工具': 'Daily Tools',
    '开始': 'Start',
    '配置向导': 'Setup Wizard',
    '配置区': 'Setup',
    '刷新': 'Refresh',
    '取消当前任务': 'Cancel task',

    /* v1.1 static UI strings (all HTML pages zero-miss) */
    '概览': 'Overview',
    '模块': 'Modules',
    '更新': 'Updates',
    '环境检测': 'Environment',
    '网络修复': 'Net Repair',
    '更多': 'More',
    '停用连接': 'Disable link',
    '方案 A · MCP 本机直连': 'Scheme A · Local MCP direct',
    '文件留在本机': 'Files stay local',
    '直接读写硬盘': 'Direct disk R/W',
    '无需额外开放端口': 'No extra open ports',
    '经 :18765 本地代理让 VPS 上的 Claude 读写本机项目并调用 Godot / Blender。': 'Lets Claude on VPS read/write local projects and call Godot / Blender via local :18765 proxy.',
    '使用方案 A': 'Use Scheme A',
    '设置': 'Settings',
    '方案 B · SSH 反向连接': 'Scheme B · Reverse SSH',
    '让 VPS 通过 SSH 连回本机跑命令行工具，命令输出会回到对话记录。': 'Lets VPS connect back over SSH to run local CLI tools; output returns to chat.',
    '使用方案 B': 'Use Scheme B',
    '屏蔽密钥与凭据': 'Block keys & credentials',
    '禁止读写 .ssh / 密钥 / \u002eclaude': 'Blocks R/W on .ssh / keys / \u002eclaude',
    '映射虚拟路径': 'Virtual path mapping',
    '只暴露 /workspace 与 /extra': 'Exposes only /workspace and /extra',
    '去掉图片元数据': 'Strip image metadata',
    '清除定位与设备信息': 'Strips GPS & device EXIF',
    '路径与本机信息过滤': 'Path & host fingerprint filter',
    '隐藏盘符、用户名和本地 IP': 'Hides drive letters, username & local IPs',
    '已授权的本机目录': 'Authorized local folders',
    '修改目录': 'Edit folders',
    '本机程序调用': 'Local app integrations',
    '配置程序': 'Configure apps',
    '共享给 VPS 的 MCP 工具': 'MCP tools shared with VPS',
    'Antigravity 重插件按需托管': 'Antigravity heavy-plugin auto-park',
    '回收闲置': 'Park idle',
    '强制全关': 'Disable all',
    '仅在对话命中关键词时临时开启，闲置超时自动回收，避免后台常驻拖慢': 'Enables heavy plugins only when matched by prompt keywords and auto-parks them when idle',
    '检测重插件托管状态中…': 'Checking heavy-plugin auto-park…',
    '读取重插件状态中…': 'Loading heavy-plugin status…',
    '本机工具连接方式': 'Local tool connection mode',
    '发往 VPS 前的数据过滤': 'Pre-send privacy filtering',
    '还有几项没设置': 'A few setup steps remain',
    '· 项目目录、对话归档或本机工具共享尚未配好。': '· Project paths, chat archive, or local tool sharing is not configured yet.',
    '共享本机工具': 'Share local tools',
    '有可用更新': 'Updates available',
    '查看更新': 'View updates',
    '开启 CloudCLI': 'Enable CloudCLI',
    '远程桌面': 'Remote Desktop',
    '管理客户端': 'Manage clients',
    '远程重登': 'Remote re-auth',
    '重连': 'Reconnect',
    '正在读取工具列表…': 'Loading tool list…',
    '⌨ 立即打开终端': '⌨ Open terminal now',
    '仅修复与媒体': 'Fixes & media only',
    '注册补丁自愈任务': 'Register auto-heal task',
    '开机自愈计划任务状态检测中…': 'Checking logon auto-heal scheduled task…',
    '发往 VPS 的内容会隐藏本机路径、用户名和时区': 'Content sent to VPS hides local paths, username, and time zone',
    '打开 VPS 远程桌面': 'Open VPS Remote Desktop',
    '打开 VPS 远程桌面并复制 claude auth login 完成重新授权': 'Open VPS Remote Desktop and copy claude auth login to re-authenticate',
    '重新检查登录状态和额度': 'Re-check login status and quota',
    '重新连接到 VPS': 'Reconnect to VPS',
    '工具共享与规则同步': 'Tool sharing & rules sync',
    '工作台已改为直接使用 CloudCLI。当前探测未就绪，请按下方步骤处理后重试。': 'Workbench now connects directly to CloudCLI. Probe is not ready yet — follow the steps below and retry.',
    '错误码': 'Error code',
    '原因': 'Reason',
    '正在探测…': 'Probing…',
    '处理步骤': 'Next steps',
    '请稍候': 'Please wait',
    '证据（已脱敏）': 'Evidence (redacted)',
    '重试（POST /api/cloudcli/ensure）': 'Retry (POST /api/cloudcli/ensure)',
    '复制诊断信息': 'Copy diagnostics',
    'VPS 磁盘清理与限额、远程桌面隧道，以及高风险高级操作。': 'VPS disk cleanup & quotas, RDP tunnel, and advanced operations.',
    'VPS 磁盘清理与限额': 'VPS disk cleanup & quotas',
    '一键清理缓存': 'Clean caches',
    'AionUi 对话体积体检与安全瘦身': 'AionUi chat DB audit & lossless slimming',
    '刷新体检': 'Refresh audit',
    '估算可瘦身': 'Estimate savings',
    '一键安全瘦身': 'Lossless slim now',
    '仅清理历史工具调用中的重复副本、内嵌 base64 大图与超长旧输出；对话正文、文件路径、最近 15 条工具调用及团队任务完全保留，操作前自动完整备份。': 'Prunes only duplicate historical tool outputs, inline base64 images, and oversized old logs; chat text, file paths, latest 15 tool calls, and team tasks stay intact with an automatic backup first.',
    '正在读取 AionUi 对话体积…': 'Reading AionUi database size…',
    '会话 / 成员': 'Chats / members',
    '消息数': 'Messages',
    '体积 (MB)': 'Size (MB)',
    '内嵌大图占比': 'Inline image share',
    '查看瘦身预估与执行明细': 'View slimming estimate & details',
    '（尚未执行）': '(Not run yet)',
    '远程桌面 (RDP) 与免密隧道': 'Remote Desktop (RDP) & key-auth tunnel',
    '一键打开远程桌面': 'Open Remote Desktop',
    '隧道直连 · 127.0.0.1:13389': 'Tunnel direct · 127.0.0.1:13389',
    '关闭隧道': 'Close tunnel',
    '复制免密转发命令': 'Copy tunnel command',
    '优先复用本机已存桌面档案；或自动建立免密 SSH 隧道并拉起 mstsc 连接 127.0.0.1:13389。': 'Reuses saved local RDP profile when present, or opens an SSH tunnel and launches mstsc to 127.0.0.1:13389.',
    '高级与高风险操作（IP 核对 / 公网端口说明 / 远程控制 / Codex 桥接）': 'Advanced & high-risk actions (IP check / public ports / remote control / Codex bridge)',
    '点击切换完整/脱敏显示': 'Click to toggle full / masked view',
    '安全清理旧版 Claude、Chrome/包缓存、过期工具缓存、/tmp、Snap/APT 与归档日志（绝不删除项目与登录态）': 'Safely cleans old Claude builds, Chrome/package caches, stale tool caches, /tmp, Snap/APT, and rotated logs (never touches projects or auth)',
    '云桥台 · 本机媒体播放器': 'ClaudeBridge · Local media player',
    'ClaudeBridge · 本机媒体播放器': 'ClaudeBridge · Local media player',
    '本机媒体播放器': 'Local media player',
    '下载原文件': 'Download original',
    '新标签打开': 'Open in new tab',
    '模块中心 · 云桥台': 'Modules · ClaudeBridge',
    '模块中心 · ClaudeBridge': 'Modules · ClaudeBridge',
    '按需开启或关闭功能模块，停用后启动时不拉起对应服务。': 'Enable or disable modules on demand; disabled services stay off at startup.',
    '场景预设': 'Presets',
    '尚未检测': 'Not checked yet',
    '检查本机杀软拦截、网卡与系统代理设置，不自动关闭任何软件。': 'Checks local AV blocks, NICs, and system proxy settings without closing any software.',
    '开始检测': 'Run check',
    '修复全部': 'Fix all',
    '安全检测': 'Security check',
    '网络通道': 'Network path',
    '配置向导、功能边界说明、运行日志与本机后台服务控制。': 'Setup wizard, security boundaries, runtime logs, and local background service controls.',
    '应用版本': 'App version',
    '网络修复 · 云桥台': 'Net Repair · ClaudeBridge',
    '网络修复 · ClaudeBridge': 'Net Repair · ClaudeBridge',
    '清理异常的系统代理、PAC 与 WinHTTP 设置，不影响 Clash/VPN。': 'Clears broken system proxy, PAC, and WinHTTP settings without affecting Clash/VPN.',
    '重新检测': 'Re-check',
    '修复步骤': 'Repair steps',
    '管理本机项目目录、共享目录、聊天记录保存位置，以及桌面端启动方式。': 'Manage local project folders, shared dirs, chat archive location, and desktop startup options.',
    '聊天记录保存位置': 'Chat archive location',
    '后台每 10 分钟自动增量同步（无 20 MB 上限，64 MB 分块断点续传）。': 'Incremental background sync every 10 min (no 20 MB cap, 64 MB chunked resume).',
    'VPS 大对话冷归档（本机全量保留）': 'VPS large-chat cold archive (kept in full locally)',
    '扫描 VPS 大对话': 'Scan large VPS chats',
    '扫描 VPS 上 >= 20 MB 的大对话及仅本机保留的归档项。': 'Scans VPS chats >= 20 MB and local-only cold-archived sessions.',
    '桌面窗口与启动设置': 'Desktop window & startup',
    '安全与开源许可边界清单（15 条）': 'Security & open-source license boundaries (15 items)',
    '检查并升级云桥台桌面端、VPS 端程序与安全规则。': 'Check and update ClaudeBridge desktop, VPS components, and security rules.',
    '检查并升级ClaudeBridge桌面端、VPS 端程序与安全规则。': 'Check and update ClaudeBridge desktop, VPS components, and security rules.',
    '云桥台桌面端': 'ClaudeBridge Desktop',
    'ClaudeBridge桌面端': 'ClaudeBridge Desktop',
    '依赖与参考仓库': 'Dependencies & reference repos',

    /* titles */
    '概览主页 · 云桥台': 'Overview · ClaudeBridge',
    '概览主页 · 通配台': 'Overview · ClaudeBridge',
    '开始使用 · 云桥台': 'Get Started · ClaudeBridge',
    '开始使用 · 通配台': 'Get Started · ClaudeBridge',
    '配置向导 · 云桥台': 'Setup Wizard · ClaudeBridge',
    '配置向导 · 通配台': 'Setup Wizard · ClaudeBridge',
    '目录与设置 · 云桥台': 'Paths & Settings · ClaudeBridge',
    '目录与设置 · 通配台': 'Paths & Settings · ClaudeBridge',
    '本机桥接 · 云桥台': 'Local Bridge · ClaudeBridge',
    '本机桥接 · 通配台': 'Local Bridge · ClaudeBridge',
    '组件更新 · 云桥台': 'Updates · ClaudeBridge',
    '组件更新 · 通配台': 'Updates · ClaudeBridge',
    '环境监测 · 云桥台': 'Monitor · ClaudeBridge',
    '环境监测 · 通配台': 'Monitor · ClaudeBridge',
    '网络急救 · 云桥台': 'Network Rescue · ClaudeBridge',
    '网络急救 · 通配台': 'Network Rescue · ClaudeBridge',
    '远程维护 · 云桥台': 'Remote Maintain · ClaudeBridge',
    '远程维护 · 通配台': 'Remote Maintain · ClaudeBridge',
    '系统更多 · 云桥台': 'More · ClaudeBridge',
    '系统更多 · 通配台': 'More · ClaudeBridge',
    '能力与工具 · 云桥台': 'Tools · ClaudeBridge',
    '能力与工具 · TAKT': 'Tools · ClaudeBridge',
    '云桥台 · CloudCLI 诊断': 'ClaudeBridge · CloudCLI diagnostics',
    'CloudCLI 不可用': 'CloudCLI unavailable',

    /* brand */
    '云桥台': 'ClaudeBridge',
    '通配台': 'ClaudeBridge',
    '云桥台 · VPS 专线控制台': 'ClaudeBridge · VPS private console',
    '通配台 · VPS 专线控制台': 'ClaudeBridge · VPS private console',
    '云桥台 · 本地安全桥接': 'ClaudeBridge · Local secure bridge',
    '通配台 · 本地安全桥接': 'ClaudeBridge · Local secure bridge',
    '云桥台桌面管家 · 本机轻壳守护远端 Claude Code 与 CloudCLI 工作空间': 'ClaudeBridge desktop · Local shell guarding remote Claude Code & CloudCLI',
    '通配台桌面管家 · 本机轻壳守护远端 Claude Code 与 CloudCLI 工作空间': 'ClaudeBridge desktop · Local shell guarding remote Claude Code & CloudCLI',

    /* home hero / cards */
    '手动按需拉起': 'On-demand launch',
    'CloudCLI 远端工作台': 'CloudCLI remote workbench',
    '点击右侧按钮按需建立 SSH 加密隧道并在浏览器打开工作台；支持同项目多子目录跨目录读写。': 'Use the button on the right to open an SSH tunnel and launch the workbench; multi-subdir cross-read within one project is supported.',
    '配置：检测中…': 'Setup: checking…',
    '节点：检测中…': 'Node: checking…',
    'CloudCLI：检测中…': 'CloudCLI: checking…',
    '▶ 启动工作台': '▶ Launch workbench',
    '启动工作台': 'Launch workbench',
    '启动 AionUi': 'Launch AionUi',
    '隐私保护：检测中': 'Privacy: checking',
    '客户端': 'Clients',
    '磁盘设置': 'Disk settings',
    '清理': 'Clean up',
    '清理缓存和日志，不碰项目文件': 'Clears caches and logs, never touches projects',
    '目录设置': 'Folder settings',
    '当前项目': 'Current project',
    '打开文件夹': 'Open folder',
    '本机工具': 'Local tools',
    '代码留在本机，VPS 只远程调用': 'Code stays on this PC; VPS only calls in',
    '共享给 VPS 的本机工具': 'Local tools shared with VPS',
    '发送前会隐藏本机路径、用户名和时区': 'Local paths, username and time zone are hidden before sending',
    '管理工具': 'Manage tools',
    'AI 规则同步': 'AI rules sync',
    '管理规则': 'Manage rules',
    'Cursor、Antigravity、AionUi 和 VPS Claude 共用同一套规则': 'Cursor, Antigravity, AionUi and VPS Claude share one rule set',
    '⌨ SSH 终端': '⌨ SSH terminal',
    '使用指南': 'User guide',
    '🛡 防封指南': '🛡 Anti-ban guide',
    '📱 跨设备访问': '📱 Cross-device access',
    '仅本机': 'Local only',
    '隐私盾：检测中': 'Privacy shield: checking',
    '隐私盾：已启用': 'Privacy shield: on',
    '隐私盾：待启用': 'Privacy shield: pending',
    'VPS 节点与出口': 'VPS node & egress',
    '检测中': 'Checking',
    'Claude 远端引擎': 'Claude remote engine',
    '额度详情': 'Quota details',
    '套餐账号': 'Plan account',
    '读取中…': 'Loading…',
    '5h 额度': '5h quota',
    '7d 额度': '7d quota',
    'CloudCLI 独立隧道': 'CloudCLI private tunnel',
    '本地入口': 'Local entry',
    '免引导注入': 'Skip onboarding',
    '待就绪': 'Pending',
    '多项目与节点保活': 'Projects & node health',
    '同步中': 'Syncing',
    '1 个项目': '1 project',
    '内存 / Swap': 'Memory / Swap',
    '拥塞控制': 'Congestion ctrl',
    '当前项目与工作目录': 'Active project & workdirs',
    '配置项目目录 →': 'Configure paths →',
    '当前激活项目': 'Active project',
    '打开主目录': 'Open main folder',
    '加载中…': 'Loading…',
    '远端工作区': 'Remote workspace',
    '侧栏已就绪': 'Sidebar ready',
    '对话归档': 'Chat archive',
    '会话 —': 'Sessions —',
    '管理 →': 'Manage →',
    '本机桥接与工具': 'Local bridge & tools',
    '方案 A (MCP) / 方案 B (SSH)': 'Scheme A (MCP) / Scheme B (SSH)',
    '配置桥接': 'Configure bridge',
    '实时连接链路与守护状态': 'Live link & guard status',
    '仅回环 127.0.0.1 加密转发': 'Loopback 127.0.0.1 encrypted forward',
    'Windows 入口': 'Windows entry',
    '系统默认浏览器': 'System browser',
    'VPS 隔离守护': 'VPS isolated',
    '远端开发算力': 'Remote compute',
    'Claude + 多目录': 'Claude + multi-dir',
    '用户级独立端口 (:3101) 防串号': 'Per-user port (:3101) isolation',
    '隔离其它账户的 3001 进程并预设深色免引导触发器，直达项目对话区。': 'Isolates other accounts’ :3001 and injects dark skip-onboarding so you land in chats.',
    '同项目 1 主 + 多子目录全局跨读写': '1 main + multi subdirs, cross R/W',
    '保存即写入 .claude/settings.local.json 与 _extra_dirs，任何对话自由操作。': 'Saving writes .claude/settings.local.json and _extra_dirs for any chat.',
    'SSH 命令行直连': 'SSH CLI direct',
    '复制命令': 'Copy command',
    '自动守护同步中': 'Auto guard syncing',
    'SSH 目标': 'SSH target',
    '主机指纹': 'Host key',
    'SHA256 已核验': 'SHA256 verified',
    '已连通': 'Connected',
    '待登录': 'Sign in',
    'CloudCLI：需登录': 'CloudCLI: sign in',
    '触发器+深色主题已就绪': 'Trigger + dark theme ready',
    '健康良好': 'Healthy',
    '侧栏已注册': 'Sidebar registered',
    '远端 CloudCLI 已就绪，点击「启动工作台」在浏览器登录即可开始编程。': 'Remote CloudCLI ready — click Launch workbench to sign in.',
    '扫码打开（开启跨设备访问后自动生成）': 'Scan QR (generated once enabled)',
    '若已安装 Tailscale 将自动列出': 'Listed automatically if Tailscale is active',
    '暂无可用地址': 'No reachable URLs yet',
    '防火墙：已放行。': 'Firewall: allowed.',
    '防火墙：未确认放行。': 'Firewall: not yet verified.',
    '防火墙：未检测。': 'Firewall: unchecked.',

    /* setup / newbie banners */
    '尚未完成节点配置。': 'Node setup not finished.',
    '请先运行连接向导绑定你的远端服务器，完成后即可手动启动工作台。': 'Run the wizard to bind your remote server, then launch the workbench.',
    '开始配置': 'Start setup',
    '打开向导': 'Open wizard',
    '新手就绪引导': 'Newbie checklist',
    '点此直达尚未完成的步骤（本地目录 / 聊天归档 / 方案 A 桥接）。': 'Jump to unfinished steps (local paths / chat archive / Scheme A).',
    '配置目录': 'Configure paths',
    '开启方案 A': 'Enable Scheme A',
    '检测到可用组件或安全规则更新': 'Component or security-rule updates available',
    '查看并更新 →': 'View & update →',

    /* dialogs */
    '跨设备访问 CloudCLI · 使用与安全': 'Cross-device CloudCLI · safety',
    '① 局域网': '① LAN',
    '② Tailscale': '② Tailscale',
    '③ VPS 公网直连': '③ VPS public',
    '方式一 · 同一 Wi-Fi 局域网 · 免装软件': 'Option 1 · Same Wi-Fi LAN · no install',
    '手机/平板与电脑连同一路由器即可。': 'Phone/tablet and PC on the same router.',
    '勾选下方安全确认，点击「开启跨设备访问」。': 'Check the safety box, then tap Enable cross-device.',
    '若提示防火墙，展开底部命令以管理员运行一次。': 'If firewall blocks, expand the command below and run as admin once.',
    '用手机浏览器打开下方局域网地址，或扫码。': 'Open the LAN URL below on your phone browser, or scan the QR.',
    '登录 CloudCLI 后即可查看聊天内图片/视频等（需已登录）。': 'After CloudCLI login you can view chat images/videos (login required).',
    '方式二 · Tailscale 加密外网 · 最安全推荐': 'Option 2 · Tailscale encrypted · recommended',
    '电脑与手机登录同一 Tailscale 账号后，走加密虚拟局域网，无需公网端口。': 'Sign in to the same Tailscale account on PC and phone for an encrypted LAN without public ports.',
    '电脑安装并登录 Tailscale。': 'Install and sign in to Tailscale on the PC.',
    '手机安装并登录同一账号。': 'Install and sign in with the same account on the phone.',
    '回到「① 局域网」页开启跨设备访问（绑定 0.0.0.0）。': 'Go back to LAN tab and enable cross-device (bind 0.0.0.0).',
    '用下方 Tailscale 地址或扫码打开（可在外网使用）。': 'Open the Tailscale URL below or scan the QR (works off-LAN).',
    'Windows 下载': 'Windows download',
    'iOS App Store': 'iOS App Store',
    'Android Play': 'Android Play',
    'Android APK': 'Android APK',
    '方式三 · VPS 公网直连 · 免域名 · 手机零安装': 'Option 3 · VPS public · no domain · zero phone install',
    '在 VPS 上挂自签 HTTPS 反代；Claude 出口与防风控不变。公网扫描有风险，用完请立即关闭。媒体经加密隧道回本机，不落盘 VPS。': 'Self-signed HTTPS reverse proxy on the VPS; Claude egress unchanged. Public scan risk — turn off when done. Media tunnels back to the PC and never persists on the VPS.',
    '确认已完成云桥台 VPS 配置向导且本机工作台在运行。': 'Finish the VPS wizard and keep the local workbench running.',
    '云厂商安全组放行下方端口（默认 31443/TCP 入站）。': 'Open the port in your cloud security group (default 31443/TCP inbound).',
    '勾选确认后点击「开启公网直连」。': 'Check the risk box, then tap Enable public direct.',
    '手机浏览器打开下方 https 地址；首次自签证书请点「高级 → 继续访问」。': 'Open the https URL on your phone; for the first self-signed cert tap Advanced → Continue.',
    '登录 CloudCLI 后即可看聊天富媒体；不用时点「关闭公网直连」。': 'After CloudCLI login you can view rich media; tap Disable when done.',
    '我理解公网直连有扫描风险，仅短时开启，用完立即关闭。': 'I understand public direct has scan risk; enable briefly and turn off after use.',
    '开启公网直连': 'Enable public direct',
    '关闭公网直连': 'Disable public direct',
    '公网直连地址': 'Public direct URL',
    '开启后显示 https://VPS_IP:端口/': 'Shows https://VPS_IP:port/ once enabled',
    '状态：未开启': 'Status: off',
    '默认关闭': 'Off by default',
    '已开启': 'On',
    '端口': 'Port',
    'Claude 出口与隐私防火墙仍在 VPS 与受控 MCP 运行，不会泄漏本机系统信息 / 公网 IP / 真实时区。跨设备只是把本机 CloudCLI 网页代理开给可信设备，不改变防风控路径；媒体仍 100% 留本机。': 'Claude egress and privacy firewall still run on the VPS / MCP; local system info / public IP / real timezone stay hidden. Cross-device only exposes CloudCLI to trusted devices; media stays 100% on the PC.',
    '状态：仅本机回环（127.0.0.1）· 默认关闭': 'Status: loopback only (127.0.0.1) · off by default',
    '防风控与隐私（始终有效）': 'Anti-ban & privacy (always on)',
    'Claude 出口与隐私防火墙仍在 VPS 与受控 MCP 运行，不会泄漏本机系统信息 / 公网 IP / 真实时区。跨设备只是把本机 CloudCLI 网页代理开给可信内网，不改变防风控路径。': 'Claude egress and privacy firewall still run on the VPS / MCP; local system info / public IP / real timezone stay hidden. Cross-device only exposes the local CloudCLI proxy to a trusted LAN.',
    '使用前必读': 'Read before enabling',
    '主控电脑需保持云桥台运行且不休眠；务必为 CloudCLI 设置强登录密码；切勿在公共 Wi-Fi 开放；用完请随手关闭跨设备访问。': 'Keep ClaudeBridge running and awake on the host PC; set a strong CloudCLI password; never enable on public Wi-Fi; turn cross-device off when done.',
    '主控电脑需保持通配台运行且不休眠；务必为 CloudCLI 设置强登录密码；切勿在公共 Wi-Fi 开放；用完请随手关闭跨设备访问。': 'Keep ClaudeBridge running and awake on the host PC; set a strong CloudCLI password; never enable on public Wi-Fi; turn cross-device off when done.',
    '我已阅读上述安全与防风控提示，确认仅在可信内网 / Tailscale 中短时开放。': 'I read the safety notes and will only enable briefly on a trusted LAN / Tailscale.',
    '我已阅读安全与防风控提示，确认仅在可信内网 / Tailscale 中短时开放。': 'I read the safety notes and will only enable briefly on a trusted LAN / Tailscale.',
    '开启跨设备后自动生成': 'Generated after enabling cross-device',
    '跨设备方式': 'Cross-device modes',
    'Tailscale 二维码': 'Tailscale QR',
    '公网直连二维码': 'Public direct QR',
    '开启跨设备访问': 'Enable cross-device',
    '关闭跨设备访问': 'Disable cross-device',
    '关闭': 'Close',
    '局域网访问地址': 'LAN access URLs',
    '开启后显示可复制地址': 'URLs appear after enabling',
    '防火墙放行命令（管理员）': 'Firewall allow rule (Admin)',
    '其它电脑 SSH 本地转发': 'SSH local forward from another PC',
    '复制': 'Copy',
    '使用指南 · 本地安全工作流': 'User guide · local secure workflow',
    '1. 本地目录与聊天归档': '1. Local paths & chat archive',
    '2. 防风控原理': '2. Anti-ban principle',
    '3. 让 Claude 读本地代码与历史聊天': '3. Let Claude read local code & chats',
    '4. 调用本机 Godot / Blender': '4. Call local Godot / Blender',
    '知道了': 'Got it',
    'Claude 账号实时额度': 'Claude live quota',
    '防风控：VPS 端直查 · 零本机直连 · 60s 节流缓存': 'Anti-ban: query on VPS · no local Anthropic · 60s cache',
    '脱敏账号': 'Masked account',
    '刷新额度': 'Refresh quota',
    '按量后备额度（Extra Usage）：读取中…': 'Extra Usage: loading…',
    '🎟 使用 Claude 重置卡（Limit Resets）': '🎟 Claude Limit Resets',
    '未查到重置卡数量，请先点击查询': 'Not checked yet — tap Check reset cards first',
    '可用重置卡：': 'Reset cards: ',
    ' 张': '',
    '无可用重置卡（0 张）': 'No reset cards (0)',
    '当前无可用重置卡（0 张）': 'No reset cards available (0)',
    '查询重置卡': 'Check reset cards',
    '使用重置卡': 'Use reset card',
    '安全浏览器只读核验': 'Safe browser read-only verify',
    '● ≥50% 充足': '● ≥50% OK',
    '● 20–49% 注意': '● 20–49% Watch',
    '● <20% 告急': '● <20% Critical',
    '● &lt;20% 告急': '● &lt;20% Critical',
    '剩余 0% · 告急': '0% left · critical',
    '（已用 ': ' (used ',
    '剩': 'Left ',
    '请先查询并确认有可用重置卡': 'Check reset cards first; use only when count > 0',
    '经 VPS 隔离浏览器使用重置卡': 'Use reset card via VPS isolated browser',
    '正在经 VPS 查询重置卡数量…': 'Checking reset cards via VPS…',
    '正在经 VPS 查询并打开安全浏览器只读核验…': 'Checking via VPS and opening safe browser for read-only verify…',
    '已确认可用重置卡：': 'Confirmed reset cards: ',
    '已拒绝使用：': 'Use blocked: ',
    '先查询': 'First check',
    '：经 VPS 调用 Anthropic 用量接口核验重置卡张数（含 0）。查到': ': verify reset-card count via Anthropic usage API on VPS (including 0). Only after',
    '后才允许使用。': ' may you use a card.',
    '用 VPS 隔离浏览器访问 claude.ai/settings/usage，点击 Reset for free。严禁用本机普通浏览器直开，以防风控。': 'Open claude.ai/settings/usage via the VPS isolated browser and click Reset for free. Never use a local unproxied browser.',
    '在对话或终端里运行 /limit-reset，快速重置 5 小时窗口。': 'Run /limit-reset in chat or terminal to reset the 5h rolling window.',
    '渠道一': 'Option 1',
    '渠道二': 'Option 2',
    '：用 VPS 隔离浏览器访问': ': Open',
    '，点击': ' via VPS safe browser and click',
    '。严禁用本机普通浏览器直开，以防风控。': '. Never open directly in your normal local browser.',
    '：在对话或终端里运行': ': Run',
    '，快速重置 5 小时窗口。': ' in chat or terminal to quickly reset the 5h window.',
    '：': ': ',
    '渠道一：': 'Option 1: ',
    '渠道二：': 'Option 2: ',
    '用完请随手关闭。': 'Turn off when done.',
    '重 置：': 'Resets ',
    '重置：': 'Resets ',
    '🛡 VPS 隔离浏览器打开重置页': '🛡 Open reset page in VPS isolated browser',
    '关闭隔离隧道': 'Stop isolation tunnel',
    '复制 /limit-reset': 'Copy /limit-reset',
    '未检测到本机 Chrome / Edge，无法使用隔离浏览器；可改用渠道二 /limit-reset。': 'Chrome / Edge not found locally; use Option 2 (/limit-reset) instead.',
    '尚未配置 VPS 连接，隔离浏览器不可用。': 'VPS not configured; safe browser unavailable.',
    '真实 Token 消耗（会话统计）': 'Real token usage (session stats)',
    '窗口': 'Window',
    '合计': 'Total',
    '轮次': 'Turns',
    'Claude 防封与安全避坑四条铁律': 'Four Claude anti-ban rules',
    '1. 远离成品号、代充与临时接码邮箱': '1. Avoid ready-made / proxy / temp-SMS accounts',
    '使用本人常用邮箱与真实手机号注册，全程本人操作，避免批量黑卡连坐封号。': 'Register with your own email and phone; avoid bulk black cards.',
    '2. 订阅优先走 App Store / Google Play 官方内购': '2. Prefer App Store / Google Play IAP',
    '移动端官方商店风控成熟且售后有保障；若绑卡直付，账单地址须与节点归属地一致。': 'Official stores are safer; card billing address must match node region.',
    '3. 新号循序渐进，切忌秒充高阶套餐': '3. Ramp new accounts gradually',
    '新账号先在固定 VPS 环境下正常轻量问答数日建立稳定画像，再升级 Pro / Max。': 'Warm up lightly on a fixed VPS for days before Pro / Max.',
    '4. 出口环境保持恒定，避免跨国秒切': '4. Keep egress stable',
    '始终通过同一台固定出口的 VPS 运行 Claude Code，避免本机直连与多个海外节点来回跳变。': 'Always run Claude Code via the same VPS egress; avoid local direct + node hopping.',
    '我已知晓': 'I understand',

    /* welcome */
    '代码与聊天留本机，出口在 VPS': 'Code & chats stay local; egress on VPS',
    '三步向导配好即可用：本机硬盘存项目与对话，VPS 只做出网与 Claude 执行环境，屏蔽本机 IP / 时区 / 系统指纹。': 'Three-step wizard: projects & chats on local disk; VPS only for egress and Claude; hide local IP / timezone / fingerprint.',
    '① 100% 留本地': '① 100% local',
    '项目文件与聊天记录只在本机；Claude 经 MCP 直读写，零代码上传 VPS': 'Projects & chats stay on this PC; Claude reads via MCP with zero code upload to VPS',
    '② 出口在 VPS': '② Egress on VPS',
    '对外 IP / 时区走远端；隐私防风控盾脱敏盘符、用户名、主机名': 'Public IP / timezone via remote; privacy shield masks drives, user, host',
    '③ 3 步即用': '③ Ready in 3 steps',
    '连 VPS → 选本机目录与聊天归档 → 一键开方案 A 安全桥接': 'Connect VPS → pick local paths → enable Scheme A',
    '配置已跑通': 'Setup complete',
    '向导已完成且连接校验通过。请进入概览主页开始日常使用。': 'Wizard done and access verified. Open Overview to start daily use.',
    '上手提示': 'Quick tips',
    '点下方主按钮进入 3 步配置向导。': 'Tap the primary button for the 3-step wizard.',
    '若上次未走完，可用「继续上次」。': 'Use Continue if a previous run was incomplete.',
    '环境已就绪时可用「快速接入」只核 SSH / 指纹 / 授权。': 'If already ready, Quick connect only checks SSH / fingerprint / auth.',
    '进入日常主界面': 'Enter daily home',
    '开始 3 步配置向导 →': 'Start 3-step wizard →',
    '环境已配好，快速接入': 'Already ready — quick connect',
    '继续上次': 'Continue last run',
    '不代登、不卖服务器。远程需能 SSH，并由你本人完成官方授权。代码永不落盘 VPS。': 'No account-proxying or VPS resale. You SSH and authorize yourself. Code never lands on the VPS.',

    /* common dynamic / status snippets used by apply + t() */
    '配置：已完成': 'Setup: done',
    '服务未就绪': 'Service offline',
    '无法读取节点': 'Cannot read nodes',
    'CloudCLI 未知': 'CloudCLI unknown',
    '服务离线': 'Service offline',
    '离线': 'Offline',
    '未就绪': 'Not ready',
    '按需配置': 'Configure as needed',
    'A+B 双链路已通': 'A+B links up',
    'MCP 隧道已通': 'MCP tunnel up',
    'SSH 反向已通': 'SSH reverse up',
    '未启动': 'Not started',
    '尚未配置本机引擎': 'Local engines not configured',
    '隧道活跃': 'Tunnel active',
    '点击右侧一键连通 VPS': 'Use the right button to link VPS',
    '已登录': 'Signed in',
    '未登录': 'Signed out',
    '令牌有效': 'Token valid',
    '令牌待刷新': 'Token needs refresh',
    '跨设备已开启': 'Cross-device on',
    '仅本机回环': 'Loopback only',
    /* batch2 auto: all-pages static + common dynamic */
    '方案 B 允许 VPS 上的 Claude 通过本地回环 SSH 免密执行 Windows 命令；虽然网络连接出口仍在 VPS，但命令输出（含环境变量或内网状态）可能进入对话上下文，请勿让 AI 在本机运行网络探测命令，日常优先使用方案 A。': 'Scheme B lets VPS Claude run Windows commands over loopback SSH without a password. Egress stays on the VPS, but command output (env / LAN state) may enter chat context. Do not let the AI probe the network locally; prefer Scheme A daily.',
    '确认一键修复全部可处理项？\\n· 自动：清理用户代理 / 重置 WinHTTP / 刷新 DNS\\n· 引导：打开安全中心 / 网卡 / VPN 设置（需你本人操作）\\n不会关杀软、不加白、不结束 Clash/VPN。': 'Fix all actionable items?\\n· Auto: clear user proxy / reset WinHTTP / flush DNS\\n· Guided: open Security / NIC / VPN settings (you act)\\nNever disables AV, adds exclusions, or kills Clash/VPN.',
    '勾选后：填 SSH → 确认/跳过指纹 → 可直接进入 Claude 授权验证，不再走环境检查与变更清单。适合远端已装好 Claude 的情况。若验证失败，再回来走完整步骤。': 'When ticked: enter SSH → confirm/skip host key → jump to Claude auth verify, skipping env check & change list. Best when Claude is already on the remote. If verify fails, come back for the full path.',
    '只读取 Host / HostName / User / Port / IdentityFile。含 ProxyCommand、跳板等会标明未支持。': 'Reads only Host / HostName / User / Port / IdentityFile. ProxyCommand / jump hosts are marked unsupported.',
    '是否把安装 Node 与 Claude Code 放进后面的变更清单。远程缺省时可自动装；本机缺省时只会标成「需你本人安装」，不会偷偷改你本机。': 'Whether to put Node & Claude Code into the later change list. Remote can auto-install if missing; local missing only marks “install yourself” — never silently changes this PC.',
    '· 防泄漏：独立配置 + 禁 WebRTC 直连 + DNS 走代理。在页面点 Reset for free 后，回来点「刷新额度」核对清零。': ' · Anti-leak: isolated profile + no WebRTC + DNS via proxy. After Reset for free, return and Refresh quota.',
    '按同一算法对照：ED25519 ↔ ssh-ed25519，RSA ↔ ssh-rsa，ECDSA ↔ ecdsa-sha2-nistp*。': 'Match by algorithm: ED25519 ↔ ssh-ed25519, RSA ↔ ssh-rsa, ECDSA ↔ ecdsa-sha2-nistp*.',
    '勾选与下拉会在后台自动保存（无提示、不闪屏）。点继续后：本机进环境检查；虚拟机/VPS 进「填写连接信息」。网络代理异常请用左侧「急救」。': 'Ticks and dropdowns auto-save quietly. Continue: Local → env check; VM/VPS → connection info. Proxy issues → Rescue on the left.',
    '决定工作台默认打开哪边的项目目录。选 Windows：代码主要在本机，远程只跑 Claude。选远程：项目主要在 VM/VPS 上管理。': 'Chooses which side the workbench opens by default. Windows: code mainly local, remote runs Claude. Remote: projects mainly on VM/VPS.',
    '排查并清理损坏的系统代理 / PAC / WinHTTP 配置（不会关闭 Clash/VPN，也不修改 VPS 防火墙或 sshd）。': 'Find and clear broken system proxy / PAC / WinHTTP (never stops Clash/VPN; never edits VPS firewall or sshd).',
    '通过 SSH 回环转发 127.0.0.1:13389 后在本机启动 mstsc 连接 VPS 桌面（不与 SSH/工作台入口重复）。': 'SSH loopback forward 127.0.0.1:13389 then launch mstsc to the VPS desktop (separate from SSH/workbench entry).',
    '仅本机路线有意义。勾选后会在「能力」页给出 npm/npx 安装命令。CloudCLI 是 AGPL 第三方，云桥台不内嵌其源码。': 'Only meaningful on Local route. When ticked, Tools shows npm/npx install commands. CloudCLI is third-party AGPL; ClaudeBridge does not vendor its source.',
    '对齐桌面版 Safe Code 的部署能力。含完整桌面/挂载等，部分有较高风险，会在清单里标注。已配好环境请改用上方「已搭建好」。': 'Aligns with desktop Safe Code deploy options. Includes full desktop/mounts; some higher risk and labeled in the list. If already set up, use Already set up above.',
    '将注入 --add-dir 跨目录权限并同步 .claude/settings.local.json（点击「保存项目目录」生效）。': 'Will inject --add-dir grants and sync .claude/settings.local.json (Save project paths).',
    '通过 :18765 回环 MCP 直接在本机 SSD 读/搜/改代码，并调用 Godot / Blender（34 白名单工具）': 'Loopback MCP on :18765 reads/searches/edits on local SSD and calls Godot / Blender (34 whitelisted tools)',
    '内存紧张时建议加 swap、装 earlyoom，降低 Claude 等进程被系统突然杀掉的概率。只是建议项，仍可在清单里改。': 'When RAM is tight, add swap and earlyoom to reduce sudden kills of Claude etc. Suggestions only — changeable in the list.',
    '可勾选：swap / earlyoom / git / 临时 BBR / noVNC。防火墙与 BBR 持久化不会自动执行。': 'Optional: swap / earlyoom / git / temp BBR / noVNC. Firewall & persistent BBR are never auto-run.',
    '在远程安装 CloudCLI，本机用 SSH -L 3001 打开网页。AGPL 第三方；云桥台只写启停脚本与隧道说明。': 'Install CloudCLI remotely; open via SSH -L 3001 locally. Third-party AGPL; ClaudeBridge only writes start/stop scripts & tunnel notes.',
    '如 C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe': 'e.g. C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe',
    '按「本机 / 虚拟机 / 云服务器」显示可用项；点卡片在本窗口打开。第三方 CloudCLI（AGPL）默认折叠，不必装。': 'Shows items for Local / VM / Cloud; open cards here. Third-party CloudCLI (AGPL) stays collapsed — optional.',
    '先核对表格，再「① 确认清单」→「② 执行安装」。不改 sshd / 防火墙 / SSH 端口，也不代登 Claude。': 'Review the table, then ① Confirm list → ② Run install. Never edits sshd / firewall / SSH port, and never signs into Claude for you.',
    '控制台里常叫「远程密码 / 登录密码」。不是云厂商网站账号的密码。默认只记在内存；勾选下方「记住密码」才会加密写入本机。': 'Often labeled remote/login password in the console — not the website account password. Kept in memory by default; Remember password encrypts it to disk.',
    '远程没有这些基础工具时，清单会建议用系统包管理器安装。tmux 用来挂住会话；python3、curl 给脚本和下载用。': 'If remote lacks these base tools, the list suggests package-manager install. tmux holds sessions; python3/curl help scripts & downloads.',
    '已复制 /limit-reset，粘贴到 Claude 对话或终端回车即可重置 5 小时窗口，完成后点「刷新额度」。': 'Copied /limit-reset — paste into Claude chat or terminal to reset the 5h window, then Refresh quota.',
    '方案 A 的本机代码 MCP 工具仅允许读写上述授权目录内的文件，自动拦截越权路径，且绝不向 VPS 磁盘上传代码。': 'Scheme A MCP tools only R/W inside the dirs above, block path escapes, and never upload code to VPS disk.',
    '临时打开 Linux 的 BBR 网络加速，可能改善高延迟/跨境吞吐。不写进持久配置，重启后失效；也不会改防火墙。': 'Temporarily enable Linux BBR for high-latency / cross-border throughput. Not persisted; gone after reboot; firewall untouched.',
    '配置脚本未就绪。请关闭窗口后打开 ClaudeBridge.exe 刷新本机服务。第 1 步表单可先阅读字段说明。': 'Setup script not ready. Close and reopen ClaudeBridge.exe to refresh the local service. Step 1 form fields remain readable.',
    '目前自动安装主要支持 Ubuntu 22.04 / 24.04、Debian 12。不在列表时本工具不会盲装。': 'Auto-install mainly supports Ubuntu 22.04 / 24.04 and Debian 12. Outside that list we never install blindly.',
    '核对表格中每一项是「安装」还是「复用」。需要 sudo 的系统包会免交互安装；没有 sudo 时该项会停止。': 'Check each row: Install vs Reuse. sudo packages install non-interactively; without sudo that item stops.',
    '许可：AGPL-3.0  https://github.com/siteboon/claudecodeui': 'License: AGPL-3.0  https://github.com/siteboon/claudecodeui',
    '临时在远程起一套可用浏览器看的桌面，只经本机端口转发访问，不开放公网。适合偶尔需要图形界面；用完应关掉。': 'Temporarily start a browser-viewable remote desktop via local port forward only — never public. For occasional GUI; stop when done.',
    '本机 Codex 经 SSH 桥接调用远端已登录 Claude CLI 的接入参数模板（非官方方案）。': 'Template for local Codex calling a signed-in remote Claude CLI over SSH (unofficial).',
    '（零代码上传 VPS）并调用 Godot / Blender / 自定义 CLI。对外仅暴露虚拟路径': '(zero code upload to VPS) plus Godot / Blender / custom CLI. Only virtual paths are exposed',
    '挂载（增量同步到本机 chatsDir，历史对话完整保留），与项目源码隔离。同步状态见下方节点列表。': 'mount (incremental sync into local chatsDir, history kept), isolated from project source. Sync status is in the node list below.',
    '通过 SSH 回环反向隧道在 VPS Claude 与本机之间建立沙箱 MCP（:18765）：支持': 'SSH loopback reverse tunnel builds a sandboxed MCP (:18765) between VPS Claude and this PC:',
    '可在向导清单勾选「安装远程 CloudCLI」。装好后：远端启动 → 本机开隧道 → 浏览器打开。': 'Tick “Install remote CloudCLI” in the wizard. Then: start remote → open local tunnel → browse.',
    '需直接执行任意未进白名单的本机脚本、或兼容 ssh win-local / SSHFS 挂载工作流': 'When you need arbitrary non-whitelisted local scripts, or ssh win-local / SSHFS workflows',
    '修改路由或锁定出口可能导致断网或失联。本页默认只核对地址并写状态，不静默修改 nftables。': 'Changing routes or locking egress may drop the link. This page only checks addresses and writes status — never silent nftables edits.',
    '先选登录方式，再填地址与账号。信息在云厂商控制台里；先测试连通，再进下一步。不要填网站账号密码。': 'Pick login method, then address & account from the cloud console. Test connectivity before next. Do not use website login passwords.',
    '使用本机已加载的 SSH Agent，无需再填密码或私钥。请确认 agent 里已有对应密钥。': 'Use the loaded local SSH Agent — no password/key fields. Confirm the key is already in the agent.',
    '这些只影响虚拟机/VPS。选本机路线时会被忽略。真正装不装，仍要在后面的变更清单里再确认一次。': 'These only affect VM/VPS and are ignored on Local. Actual install still needs another confirm in the change list.',
    '已尝试拉起 mstsc 连接 127.0.0.1:13389（请确保已先开启 RDP 转发）': 'Tried launching mstsc to 127.0.0.1:13389 (ensure RDP forward is up)',
    '推荐控制台版，如 D:\\Tools\\Godot_v4.4_win64_console.exe': 'Prefer console build, e.g. D:\\Tools\\Godot_v4.4_win64_console.exe',
    '用 timedatectl 设置时区（默认 Asia/Shanghai）。不做 IP 评分。': 'Set timezone via timedatectl (default Asia/Shanghai). No IP scoring.',
    '管理远程桌面转发、出入口 IP 核对与高风险桥接预演；高风险操作均需确认且绝不静默改防火墙。': 'Manage RDP forwards, ingress/egress IP checks, and high-risk bridge rehearsals; confirm always — never silent firewall edits.',
    '风险分档：A 只读/说明，B 可随清单一次确认，C（防火墙/sshd）只说明、永不自动执行。': 'Risk tiers: A read-only/notes, B once with list confirm, C (firewall/sshd) notes only — never auto-run.',
    '一般是控制台写的默认账号，常见 ubuntu、debian、root。以购买时的说明为准。': 'Usually the console default account — ubuntu, debian, or root. Follow purchase docs.',
    '在远程 Linux 环境操作：服务商网页 / VNC / 串口控制台，或已连上的 SSH。': 'Work on remote Linux: vendor web / VNC / serial console, or an existing SSH session.',
    '按量后备额度（Extra Usage）：未启用按量后备额度，用尽后需等窗口重置或用重置卡。': 'Extra Usage: not enabled — wait for window reset or use a reset card when exhausted.',
    '自定义本机白名单工具（可选，如 Unity / FFmpeg / Python 脚本工具）': 'Custom local whitelist tools (optional, e.g. Unity / FFmpeg / Python)',
    '通过 :2222 反向 SSH 隧道，允许 VPS 直接免密执行本机 Windows 命令': 'Reverse SSH on :2222 lets the VPS run local Windows commands without a password',
    '公网直接暴露网页控制台等同暴露账号与代码权限。云桥台拒绝自动执行开放，仅展示安全警示。': 'Exposing the web console publicly exposes account & code power. ClaudeBridge refuses auto-open and only shows this warning.',
    '填本机私钥文件路径，不会把私钥内容上传。常见在 C:\\Users\\你\\.ssh\\ 下。': 'Local private-key path only — key contents are never uploaded. Often under C:\\Users\\you\\.ssh\\.',
    '对比 VPS 远端工具版本与上游参考仓库更新，发现新版时提示并通过本页一键升级与同步。': 'Compare VPS tool versions with upstream references; prompt and one-click upgrade/sync here when newer.',
    '确认清理当前用户的系统代理与 PAC？\\n会先保存快照，不会结束 Clash/VPN。': 'Clear current user system proxy & PAC?\\nSnapshot first; Clash/VPN untouched.',
    '。第 1 步表单仍可见；请刷新，或关闭窗口后打开 ClaudeBridge.exe。': '. Step 1 form still visible; refresh, or reopen ClaudeBridge.exe.',
    '安装 zh_CN locale 与中文字体，方便远程桌面操作。不上报定位、不改代理。': 'Install zh_CN locale & Chinese fonts for remote desktop. No geolocation reporting, no proxy changes.',
    '多项目「1 主目录 + 多子目录」跨目录授权 · 独立聊天归档 · 远端节点与隧道': 'Multi-project “1 main + multi subdirs” cross-dir access · separate chat archive · remote nodes & tunnels',
    '按需检查杀软状态、网卡绑定、系统代理与 WinHTTP 通道，支持单项或一键修复。': 'On-demand checks for AV, NIC binding, system proxy & WinHTTP; fix one item or all.',
    '到买服务器的网站控制台，复制公网 IP 或域名。例如 203.0.113.10。': 'From the vendor console, copy the public IP or domain, e.g. 203.0.113.10.',
    '生成远端 AI 访问本机受限目录的手动配置指引，不静默请求管理员或安装系统服务。': 'Generate manual steps for remote AI access to limited local dirs — never silent admin prompts or system services.',
    '确认重置 WinHTTP 代理为直接访问？\\n可能需要管理员权限。会先保存快照。': 'Reset WinHTTP proxy to direct?\\nMay need admin. Snapshot first.',
    '远程没有 git 时建议装上，方便克隆仓库、看提交记录。不强制；可在清单里取消。': 'If remote lacks git, installing helps clone repos and view commits. Optional — untick in the list.',
    '不静默改写：不关闭杀软、不加白名单、不改网卡驱动、不结束 Clash/VPN。': 'No silent changes: never disable AV, add exclusions, change NIC drivers, or kill Clash/VPN.',
    '修复后建议再点一次「一键监测」确认。自动项会改代理设置；引导项只打开系统界面。': 'After fixes, Scan now again. Auto items change proxy settings; guided items only open system UI.',
    '建议先「开始检查」再进清单。只读，一般不装东西。若你只想先看清单，可跳过检查。': 'Prefer Start check before the list. Read-only; usually installs nothing. Skip check if you only want to preview the list.',
    '正在并发检查 VPS 远端工具版本、npm 最新版与 GitHub 上游提交…': 'Checking VPS tool versions, npm latest, and GitHub upstream in parallel…',
    '配置脚本未能加载。下面第 1 步表单仍可阅读；提交配置需要脚本与本机服务就绪。': 'Setup script failed to load. Step 1 form is still readable; submitting needs the script and local service ready.',
    '先连上 VPS，再选本机目录与聊天归档，最后一键开启方案 A 纯本地安全桥接': 'Connect the VPS, pick local project & chat archive, then enable Scheme A local-secure bridge',
    '到服务商后台确认实例开机、安全组放行 SSH，并核对用户名和端口，然后重试。': 'In the vendor console confirm power-on, SSH allowed, username & port, then retry.',
    '可自动修复：清理用户系统代理、重置 WinHTTP、刷新本机 DNS 缓存。': 'Auto-fixable: clear user system proxy, reset WinHTTP, flush local DNS cache.',
    '我已了解方案 B 会向 VPS 开放本机 SSH 命令行访问权限，并自愿开启': 'I understand Scheme B opens local SSH command access to the VPS and choose to enable it',
    '按量后备额度（Extra Usage）：未启用按量后备额度（或接口未返回）。': 'Extra Usage: not enabled (or API returned none).',
    '登录成功后再点下面「开始验证」。不要只在 Windows 浏览器登官网代替。': 'After login succeeds, click Start verify below. Do not substitute Windows-browser-only website login.',
    '一致点「指纹一致，确认」；暂时无法对照可「跳过核对」；同算法对不上就拒绝。': 'If they match, Confirm fingerprint; if you cannot compare yet, Skip; if same algorithm mismatches, refuse.',
    '保存后映射到 主目录/_extra_dirs/<目录名> 并写入跨目录授权': 'After save, maps to main/_extra_dirs/<name> with cross-dir grants',
    '先选 Claude 跑在本机、虚拟机还是 VPS，再点「确认路线并继续」。': 'Pick whether Claude runs on Local, VM, or VPS, then Confirm route & continue.',
    '点「完成配置」进入日常使用。清理向导进度只动本机文件，不会卸载服务器软件。': 'Click Finish setup for daily use. Clearing wizard progress only touches local files — never uninstalls server software.',
    '用户名看控制台说明（常见 ubuntu / debian / root）。': 'Username follows console docs (often ubuntu / debian / root).',
    '— 开放本机命令执行权限，命令回显可能进入 AI 上下文（需勾选确认）': '— Opens local command execution; output may enter AI context (confirm required)',
    '— 遍历与搜索均在本机 SSD 执行，跨网只传结果，比跨网挂载快几十倍': '— Traverse & search run on local SSD; only results cross the network — far faster than remote mounts',
    '不要在 Windows 跑。多条指纹彼此不同是正常的；DSA 可忽略。': 'Do not run on Windows. Multiple fingerprints differing is normal; DSA can be ignored.',
    '装完后可到「维护」页一键终端 / RDP 隧道 / IP 与高风险项。': 'After install, use Maintain for one-click terminal / RDP tunnel / IP & high-risk items.',
    '【C 高风险】WebDAV 回环挂载栈（优先用 Syncthing）': '[C High risk] WebDAV loopback mount stack (prefer Syncthing)',
    '系统级引导：多杀软冲突、网卡绑定与 VPN 问题仅唤起系统设置界面。': 'System guidance only: multi-AV conflicts, NIC binding & VPN issues open Settings.',
    '— 严格沙箱在已授权项目目录内，不开放本机 Shell，零网络泄漏': '— Strict sandbox inside granted project dirs; no local Shell; zero network leak',
    '复制登录链接；成功时终端会显示 Login successful。': ' to copy the login URL; success shows Login successful in the terminal.',
    '点击右上角「一键监测」开始检查，问题项与一键修复方案将展示在此处。': 'Click Scan now (top-right). Issues and one-click fixes appear here.',
    '首次使用 CloudCLI 时请在浏览器完成注册/登录（只需一次）': 'First CloudCLI use: register/sign in in the browser (once)',
    '测连接失败时：确认实例已开机、安全组放行 SSH 端口，再重试。': 'If test fails: confirm instance is up, security group allows SSH, then retry.',
    '选别名后会尽量回填地址/用户名/端口；含跳板机的条目不会盲执行。': 'Picking an alias fills host/user/port when possible; jump-host entries are never run blindly.',
    '选择 Godot 可执行文件（推荐 *_console.exe）': 'Choose Godot executable (prefer *_console.exe)',
    '首次切换至方案 B 前，请先勾选下方「自愿开启」确认框后再启用。': 'Before first Scheme B switch, tick the voluntary-enable confirmation below.',
    '可执行文件绝对路径，如 D:\\Tools\\ffmpeg.exe': 'Absolute exe path, e.g. D:\\Tools\\ffmpeg.exe',
    '已切换为方案 B，但免密回环测试未通过，请点「配置详情」查看。': 'Switched to Scheme B, but passwordless loopback test failed — open Details.',
    '已启用方案 A，但远端回环探测未通过，请打开「配置详情」核查。': 'Scheme A enabled, but remote loopback probe failed — open Details.',
    '远端工具升级与 GitHub 上游参考项目更新已迁至独立专页：': 'Remote tool upgrades and GitHub upstream reference updates moved to a dedicated page:',
    '— 跨网目录挂载/遍历受宽带延迟影响大，不适合大工程全库扫描': '— Cross-network mounts/traversals suffer latency; poor fit for full-repo scans',
    '（经反向 SSH 执行命令或跨机挂载访问，不存放到 VPS）': '(via reverse SSH commands or cross-host mounts; not stored on the VPS)',
    '日常主力开发、大型 Godot 工程、本地无头检查与渲染构建': 'Daily coding, large Godot projects, local headless checks & render builds',
    '记住密码（加密写入本机；不勾选则仅本次进程有效，关掉要重填）': 'Remember password (encrypted on disk; unchecked = this process only)',
    '远程缺省时自动装 tmux / python3 / curl': 'Auto-install tmux / python3 / curl if missing remotely',
    '选择 Blender 可执行文件 (blender.exe)': 'Choose Blender executable (blender.exe)',
    '，打开网页 / VNC / 串口控制台（不是本软件终端）。': ' for this VPS and open web / VNC / serial console (not this app’s terminal).',
    '例如 C:\\Users\\你\\.ssh\\id_ed25519': 'e.g. C:\\Users\\you\\.ssh\\id_ed25519',
    '多数是 22。只有你自己改过 SSH 端口时才需要改这里。': 'Usually 22. Change only if you customized the SSH port.',
    '当前环境不支持剪贴板，请手动输入：/limit-reset': 'Clipboard unavailable — type manually: /limit-reset',
    '本机项目目录与聊天记录目录已选定（文件 100% 留本地）': 'Local project & chats folders chosen (files stay 100% local)',
    '正在建立 VPS SOCKS5 隔离隧道并启动隔离浏览器…': 'Starting VPS SOCKS5 isolation tunnel & safe browser…',
    '许可：AGPL-3.0（第三方）；不开放 3001 到公网': 'License: AGPL-3.0 (third-party); never expose 3001 publicly',
    'VPS SSH 别名（写入 ~/.ssh/config）': 'VPS SSH alias (written to ~/.ssh/config)',
    '在「本机桥接」配置引擎路径，Claude 通过白名单工具': 'Set engine paths under Local Bridge; Claude uses whitelisted tools for',
    '检查或修改 SSH 连接、主机指纹、保活组件与安装计划。': 'Review or edit SSH, host key, keepalives, and install plan.',
    '聊天记录 100% 留本机硬盘；设置页可挂载归档 VPS': 'Chats stay 100% on local disk; Settings can mount & archive from VPS',
    '远程 CloudCLI（AGPL，经 SSH 隧道打开）': 'Remote CloudCLI (AGPL, via SSH tunnel)',
    '默认启用方案 A：MCP 本机直读写，零代码上传 VPS': 'Scheme A on by default: MCP local R/W, zero code upload to VPS',
    '1) 向导清单勾选并执行「安装远程 CloudCLI」': '1) In wizard list, tick & run Install remote CloudCLI',
    '停止本地服务与隧道（不影响你的 VPS 文件与设置）。': 'Stop local service & tunnels (VPS files/settings untouched).',
    '停用桥接将断开当前全部桥接隧道（含外部脚本隧道 PID': 'Disabling bridge disconnects all bridge tunnels (incl. external script PID',
    '可选框可在确认前勾选或取消；改勾选会重新生成确认令牌。': 'Optional ticks can change before confirm; changing regenerates the confirm token.',
    '安装 XFCE + xrdp（勿对公网裸开 3389）': 'Install XFCE + xrdp (never expose 3389 to the public net)',
    '然后打开 http://127.0.0.1:3001/': 'Then open http://127.0.0.1:3001/',
    '隔离隧道运行中 · SOCKS5 127.0.0.1:': 'Isolated tunnel active · SOCKS5 127.0.0.1:',
    '需要本机已装 Node.js 22+。安装即表示你接受': 'Requires Node.js 22+ locally. Installing means you accept',
    '启动 mstsc · 127.0.0.1:13389': 'Launch mstsc · 127.0.0.1:13389',
    '已复制 RDP 转发命令，先开隧道再运行 mstsc': 'Copied RDP forward command — open tunnel then mstsc',
    '本机稍后使用 CloudCLI（AGPL，外链安装）': 'Use CloudCLI later on this PC (AGPL, external install)',
    '监测后显示系统代理 / WinHTTP / 相关进程': 'System proxy / WinHTTP / related processes shown after monitoring',
    '配置向导入口、能力概览、运行日志与本机后台进程控制。': 'Wizard entry, capability overview, run logs, and local background process control.',
    '重新选择接入路线（云服务器 / 虚拟机 / 本机）。': 'Re-pick route (cloud / VM / local).',
    '（绝不上传或存放到 VPS）；方案 A 与方案 B': '(never uploaded or stored on the VPS); Scheme A and Scheme B are',
    'Safe Code 对齐部署（默认全关，按需勾选）': 'Safe Code aligned deploy (all off by default; tick as needed)',
    'VPS 侧可直接执行的调用示例（兼容外部反向隧道）': 'Ready-to-run examples on the VPS (external reverse tunnels OK)',
    'VPS/虚拟机已搭建好：跳过安装，只连上并验证授权': 'VPS/VM already set up: skip install, only connect & verify auth',
    '可选：远程 CloudCLI（AGPL）经隧道打开': 'Optional: remote CloudCLI (AGPL) via tunnel',
    '对照。不是硬性门禁：地址确定无误时可「跳过核对」。': '. Not a hard gate: if the address is certain you may Skip verification.',
    '已切换至方案 A 并注册到 VPS Claude！': 'Switched to Scheme A and registered with VPS Claude!',
    '已有记住的密码：留空则继续使用；改密码请重新输入。': 'Saved password on file: leave blank to keep; type again to change.',
    '常见 ubuntu / debian / root': 'Often ubuntu / debian / root',
    '弹出脱敏后的桌面与服务端运行日志（需在桌面壳内）。': 'Open redacted desktop & server logs (desktop shell required).',
    '检测到外部 :2222 冲突，请点下方统一为单方案': 'External :2222 conflict — unify to a single scheme below',
    '请改完上方信息后，到页面最底部点「① 测试连接」。': 'After editing above, scroll to the bottom and click ① Test connection.',
    '，输出经脱敏防火墙，杜绝命令注入与本机指纹泄漏。': ', with redaction firewall against injection and local fingerprint leaks.',
    '仅在清单装过 CloudCLI 时需要。远端运行': 'Only if CloudCLI was installed via the list. On remote run',
    '仅在清单里装过 noVNC 时需要。先在远程运行': 'Only if noVNC was installed via the list. First run remotely',
    '实时命令输出（与下方「日志」同源，密码等已脱敏）': 'Live command output (same source as Log below; secrets redacted)',
    '高级：防火墙预演（只生成文本，不会真正改防火墙）': 'Advanced: firewall rehearsal (text only — never changes firewall)',
    '复制失败，请手动输入：/limit-reset': 'Copy failed — type manually: /limit-reset',
    '已加入关联子目录（记得点「保存项目目录」生效）': 'Linked subdir added (remember Save project paths)',
    '已移除项目草稿（点击「保存项目目录」确认落盘）': 'Removed project draft (Save project paths to persist)',
    '执行 ufw enable / 改 sshd。': ' run ufw enable / edit sshd.',
    '按量后备额度（Extra Usage）：已启用': 'Extra Usage: enabled',
    '本轮不支持跳板机、二次验证、硬件密钥专有流程。': 'This run does not support jump hosts, 2FA, or hardware-key-only flows.',
    '检查完成：远端工具与上游安全规则均为最新状态。': 'Check done: remote tools & upstream security rules are current.',
    '远程保活建议（swap / earlyoom）': 'Remote keepalive tips (swap / earlyoom)',
    '项可用更新，可点击「立即更新 / 同步更新」。': ' updates — use Update now / Sync.',
    '，并脱敏主机名/用户名/时区/非回环 IP。': ', and redacts hostname / username / timezone / non-loopback IPs.',
    '。未走本机直连，请检查 VPS 连接后重试。': '. Did not use local direct; check VPS then retry.',
    'Safe Code 能力对齐清单（按需展开）': 'Safe Code capability checklist (expand as needed)',
    '不要自己另跑来路不明的 curl|bash。': 'Do not run unknown curl|bash yourself.',
    '代码 100% 留在本机 · 零落盘 VPS': 'Code stays 100% local · never lands on VPS',
    '创建/更新工作用户（免密 sudo，权限大）': 'Create/update work user (passwordless sudo — high privilege)',
    '完成后回到本页点「我已完成授权，开始验证」。': 'Then return here and click I finished auth — start verify.',
    '对比 VPS 实装版本与 npm 最新正式版': 'Compare installed VPS versions with latest npm releases',
    '已设为当前激活项目，点击「保存项目目录」生效': 'Set as active project — Save project paths to apply',
    '方案 A · MCP 本机直读写与引擎白名单': 'Scheme A · MCP local R/W & engine whitelist',
    '正在检查本机 OpenSSH / 代理状态…': 'Checking local OpenSSH / proxy…',
    '输入或浏览添加关联子目录绝对路径（回车添加）': 'Type or browse an absolute linked-subdir path (Enter to add)',
    '仅当私钥本身加密时才需要。没有口令就留空。': 'Only if the key itself is encrypted. Leave blank when there is no passphrase.',
    '切换并启用方案 A（注册 VPS MCP）': 'Switch to & enable Scheme A (register VPS MCP)',
    '可选 · CloudCLI 远程 + 隧道': 'Optional · CloudCLI remote + tunnel',
    '可选：用临时远程桌面（noVNC）辅助登录': 'Optional: temporary remote desktop (noVNC) to help login',
    '填写管理来源 CIDR 后生成预演。本工具': 'Enter admin-source CIDR then generate. This tool',
    '对外出口在 VPS；隐私盾把真实盘符映射为': 'Egress stays on the VPS; the privacy shield maps real drives to',
    '已加入白名单草稿，点击「保存工具路径」生效': 'Added to whitelist draft — Save tool paths to apply',
    '打开买 VPS 的网站控制台，在实例详情找': 'Open your VPS vendor console and find in instance details',
    '终端登录，再回本页验证。不代登、不收密码。': ' terminal login, then return here to verify. No proxy login, no password collection.',
    'VPS 侧 known_hosts 路径': 'known_hosts path on VPS',
    '保存后建立 _extra_dirs 映射': 'Creates _extra_dirs mapping after save',
    '在 Windows 执行转发命令，再打开': 'Run the forward command on Windows, then open',
    '已安全拒绝打开（failClosed）：': 'Open refused safely (failClosed): ',
    '当前启用：方案 A（MCP 本机直读写）': 'Active: Scheme A (MCP local R/W)',
    '无头校验或渲染，不开放本机 Shell。': 'headless checks or renders — no local Shell.',
    '本机 OpenSSH 端口（默认 22）': 'Local OpenSSH port (default 22)',
    '正在通过 SSH 升级远端组件，请稍候…': 'Upgrading remote components over SSH…',
    '聊天记录目录已保存（与项目目录互不干扰）': 'Chats folder saved (independent from project paths)',
    '该路径已是当前项目的主目录，无需重复添加': 'That path is already the project main folder',
    '。切勿对公网开放 5901/6080。': '. Never expose 5901/6080 publicly.',
    '。配置已隐居，仅保留低调「重新配置」。': '. Setup is tucked away; only a quiet Reconfigure remains.',
    '个项目及关联子目录权限同步到远端工作台': ' project(s) & linked-subdir grants to remote workbench',
    '已填连接但未确认指纹 · 请先核对指纹': 'Connection filled but host key unconfirmed · verify first',
    '已移除子目录（点「保存项目目录」生效）': 'Removed subdir (Save project paths to apply)',
    '当前启用：方案 B（SSH 反向隧道）': 'Active: Scheme B (SSH reverse tunnel)',
    '来自云厂商控制台的公网 IP / 域名': 'Public IP / domain from the cloud console',
    '用系统默认浏览器独立打开当前管理地址。': 'Open the admin URL in the system default browser.',
    '说明：准备 Node / Claude': 'Tip: prepare Node / Claude',
    '远程中文环境（locale / 字体）': 'Remote Chinese env (locale / fonts)',
    '集中归档 Claude 对话记录与远端': 'Central archive for Claude chats and remote',
    '，对外出口 IP 均保持在 VPS。': ', and public egress IP stays on the VPS.',
    '（点击「启动工作台」将尝试自动恢复）': '(Launch workbench will try to recover)',
    'CloudCLI SSH 隧道已重连': 'CloudCLI SSH tunnel reconnected',
    '多数人选云服务器。选错了还能回来改。': 'Most people pick cloud server. You can still change later.',
    '当前不在桌面壳内，无法打开日志弹窗。': 'Not inside desktop shell — cannot open log dialog.',
    '本机 Linux 虚拟机，需 SSH': 'Local Linux VM — SSH required',
    '需要准备 Node / Claude': 'Need Node / Claude prepared',
    '<span>最新：<strong>': '<span>Latest: <strong>',
    '<span>已装：<strong>': '<span>Installed: <strong>',
    'Codex ↔ Claude 桥接': 'Codex ↔ Claude bridge',
    'VPS 反向端口（推荐 2222）': 'VPS reverse port (prefer 2222)',
    '三条路线并列；选错了也可以回来改。': 'Three routes side by side; you can come back if you pick wrong.',
    '启用方案 A 后，在对话里让它调用': 'After enabling Scheme A, ask it in chat to call',
    '在远程终端运行（与下方验证放一块）': 'Run in remote terminal (grouped with verify below)',
    '我已了解断网风险并备好云控制台救援': 'I accept link-loss risk and have cloud-console rescue ready',
    '方案 B · SSH 反向隧道直连': 'Scheme B · SSH reverse tunnel',
    '本机跑 Claude，跳过 SSH': 'Claude on this PC — skip SSH',
    '浏览当前接入路线的可启用能力说明。': 'Browse what the current route can enable.',
    '若浏览器没有自动打开，按官方说明按': 'If the browser does not open, follow official docs and press',
    '远程进阶选项（本机路线会自动忽略）': 'Remote advanced options (ignored on Local route)',
    '（第三方 AGPL，默认不必装）': '(third-party AGPL; optional)',
    '# 需要 Node.js 22+': '# Requires Node.js 22+',
    '1. 连接 VPS 并验风控环境': '1. Connect VPS & verify anti-ban env',
    '2. 选择本机项目与聊天记录目录': '2. Pick local project & chats folders',
    '③ 重置 WinHTTP 为直连': '③ Reset WinHTTP to direct',
    '3. 一键部署并默认开启方案 A': '3. One-click deploy with Scheme A on',
    'VPS 已连接且风控环境检查通过': 'VPS connected and anti-ban env check passed',
    '可选 · CloudCLI 本机': 'Optional · CloudCLI local',
    '启用方案 B 并写 VPS 别名': 'Enable Scheme B & write VPS alias',
    '安装 Google Chrome': 'Install Google Chrome',
    '实时代理与 WinHTTP 详情': 'Live proxy & WinHTTP details',
    '已启用方案 B 但回环互测未通过': 'Scheme B enabled but loopback probe failed',
    '当前不在桌面壳内，无法执行停止。': 'Not inside desktop shell — cannot stop.',
    '本机 SSD 直接检索与读写源码': 'direct search & R/W on local SSD',
    '本机 SSH config 别名': 'Local SSH config alias',
    '正在拉起系统 SSH 终端窗口…': 'Opening system SSH terminal…',
    '请先填写或浏览选择可执行文件路径': 'Enter or browse an executable path first',
    '还没有扫描到主机指纹，不能确认。': 'No host fingerprint scanned yet — cannot confirm.',
    '，不上传、不占用 VPS 磁盘': ', no upload, no VPS disk use',
    '② 清理用户系统代理与 PAC': '② Clear user system proxy & PAC',
    'CloudCLI 公网风险预演': 'CloudCLI public-net risk rehearsal',
    'CloudCLI：本机端口被占': 'CloudCLI: local port in use',
    '如 your-username': 'e.g. your-username',
    '如 ubuntu / root': 'e.g. ubuntu / root',
    '安装 Fcitx5 中文输入法': 'Install Fcitx5 Chinese IME',
    '尚未连接 · 请先完成配置向导': 'Not connected · finish Setup Wizard first',
    '方案 B · SSH 反向参数': 'Scheme B · SSH reverse options',
    '更新系统软件包（等待 apt）': 'Update system packages (wait for apt)',
    '服务器 / SSH 端口：未测': 'Server / SSH port: not tested',
    '本机 OpenSSH：检测中…': 'Local OpenSSH: checking…',
    '本机 OpenSSH：读取中…': 'Local OpenSSH: loading…',
    '正在检查本机 OpenSSH…': 'Checking local OpenSSH…',
    '环境已就绪：跳过安装，直接验证': 'Env ready: skip install, verify directly',
    '节点与 CloudCLI 隧道': 'Nodes & CloudCLI tunnel',
    '说明：Safe Code 对齐': 'Tip: Safe Code alignment',
    '远程桌面 (RDP) 隧道转发': 'Remote Desktop (RDP) tunnel forward',
    '选路线后显示本机/远程能力摘要': 'Local/remote capability summary after route pick',
    '· 用完可点「关闭隔离隧道」': ' · click Stop isolation tunnel when done',
    'CloudCLI：待创建账号': 'CloudCLI: create account',
    '例如：默认项目 / 后端服务': 'e.g. Default project / Backend',
    '可选增强（一般保持默认即可）': 'Optional extras (defaults are fine)',
    '回环互测：需查公钥/已知主机': 'Loopback probe: check pubkey / known_hosts',
    '详细登录步骤（需要时再展开）': 'Detailed login steps (expand if needed)',
    '说明：本机 CloudCLI': 'Tip: local CloudCLI',
    '说明：远程 CloudCLI': 'Tip: remote CloudCLI',
    '请先勾选确认安全与防风控提示': 'Tick the safety / anti-ban confirmation first',
    '请输入有效的聊天记录目录路径': 'Enter a valid chats folder path',
    '运行左侧命令，只读公钥指纹。': ' run the left command to read public key fingerprints only.',
    '，按提示在浏览器完成登录。': ' above and finish login in the browser as prompted.',
    '。勿对公网开放 3001。': '. Never expose 3001 publicly.',
    '① 在 VPS 控制台运行': '① Run in the VPS console',
    '① 我已完成授权，开始验证': '① I finished auth — start verify',
    'CloudCLI 公网开放': 'CloudCLI public exposure',
    'CloudCLI：按需拉起': 'CloudCLI: on-demand launch',
    'VPS 反向隧道：检测中…': 'VPS reverse tunnel: checking…',
    'Windows 登录用户名': 'Windows username',
    '临时远程桌面（noVNC）': 'Temporary remote desktop (noVNC)',
    '安装时会做什么（可选阅读）': 'What install does (optional)',
    '尝试固定出口（仅核对状态）': 'Try pin egress (status check only)',
    '工具名称，如 ffmpeg': 'Tool name, e.g. ffmpeg',
    '已注册但远端回环探测未通过': 'Registered but remote loopback probe failed',
    '已请求桌面壳停止本机服务…': 'Asked desktop shell to stop local service…',
    '方案 A · MCP 工具': 'Scheme A · MCP tools',
    '本机引擎与白名单路径已保存': 'Local engine & whitelist paths saved',
    '正在同步上游参考规则摘要…': 'Syncing upstream reference rule summaries…',
    '立即更新 CloudCLI': 'Update CloudCLI now',
    '第 1 步 · 共 7 步': 'Step 1 of 7',
    '组件升级与服务刷新已完成！': 'Component upgrade & service refresh done!',
    '读取已授权本机项目目录中…': 'Loading granted local project dirs…',
    '跑，右边是本机扫描结果；按': '; right side is the local scan. Match by',
    '选择「本机」路线后显示命令': 'Commands appear after choosing the Local route',
    '· 全程走 VPS 出口': ' · via VPS egress',
    'Claude 授权与验证': 'Claude auth & verify',
    'Claude 跑在哪里？': 'Where does Claude run?',
    'MB 可用 / Swap': 'MB free / Swap',
    'Tailscale 地址': 'Tailscale addresses',
    'VPS 反向隧道：未运行': 'VPS reverse tunnel: not running',
    '同项目任意对话可直接读写': 'Any chat in this project can read/write directly',
    '子目录必须是本机绝对路径': 'Subdir must be an absolute local path',
    '已断开 MCP 反向隧道': 'MCP reverse tunnel disconnected',
    '已有云主机；本机做工作台': 'You already have a cloud host; this PC is the workbench',
    '我接受第三方桥接方案说明': 'I accept the third-party bridge notes',
    '我理解并确认相关权限风险': 'I understand and accept the privilege risks',
    '打开 SSH 终端失败：': 'Open SSH terminal failed: ',
    '本机 OpenSSH :': 'Local OpenSSH :',
    '杀软 / 网卡 · 代理': 'AV / NIC · proxy',
    '监测后显示杀软与系统信息': 'Antivirus and system info shown after monitoring',
    '说明：config 别名': 'Tip: config alias',
    '选择白名单工具可执行文件': 'Choose whitelist tool executable',
    '项目主要在 VM/VPS': 'Projects mainly on VM/VPS',
    '(未配置对话归档路径)': '(chat archive path not set)',
    '（正在读取，只读扫描）': '(reading — read-only scan)',
    '① 仅保存当前代理快照': '① Snapshot current proxy only',
    '100% 留在本机硬盘': 'stays 100% on local disk',
    'CloudCLI 隧道': 'CloudCLI tunnel',
    'SSH 账号认证：未测': 'SSH account auth: not tested',
    'VPS 版本采样时间：': 'VPS version sampled at: ',
    '下一步：确认路线并继续': 'Next: confirm route & continue',
    '作为当前项目工作根路径': 'Working root for the active project',
    '到购买这台 VPS 的': 'Go to the',
    '复制 RDP 转发命令': 'Copy RDP forward command',
    '外部运行中 · PID': 'External running · PID',
    '如 win-local': 'e.g. win-local',
    '已切换并启用方案 A！': 'Switched to Scheme A!',
    '已切换并启用方案 B！': 'Switched to Scheme B!',
    '已打开 SSH 终端：': 'SSH terminal opened: ',
    '已请求桌面壳打开日志。': 'Asked desktop shell to open logs.',
    '已配置跨目录映射与授权': 'Cross-dir mapping & grants configured',
    '控制台里的远程登录密码': 'Remote login password from the console',
    '无法读取对话挂载状态：': 'Cannot read chat mount status: ',
    '本机 CloudCLI': 'Local CloudCLI',
    '本机（Windows）': 'Local (Windows)',
    '正在读取节点挂载状态…': 'Reading node mount status…',
    '状态：已开放 · 绑定': 'Status: enabled · bind',
    '的 AGPL-3.0。': '\'s AGPL-3.0.',
    '立即更新 Claude': 'Update Claude now',
    '该子目录已在当前项目中': 'That subdir is already in this project',
    '详细对照说明（可展开）': 'Detailed match guide (expand)',
    '跨设备访问 · 仅本机': 'Cross-device · local only',
    '跨设备访问 · 已开放': 'Cross-device · enabled',
    '软件内功能 · 按路线': 'In-app features · by route',
    '远程缺省时安装 git': 'Install git remotely if missing',
    '需要 SSH · 常用': 'SSH required · common',
    '默认 22，一般不用改': 'Default 22 — usually leave it',
    '，不是网站登录密码。': ', not the website account password.',
    '（第三方 AGPL）': '(third-party AGPL)',
    '② 下一步：变更清单': '② Next: change list',
    '② 下一步：执行安装': '② Next: run install',
    '② 下一步：核对指纹': '② Next: verify host key',
    '② 下一步：进入完成': '② Next: finish',
    'Blender 路径': 'Blender path',
    'Godot 引擎路径': 'Godot engine path',
    'SHA256 已核对': 'SHA256 verified',
    'Sonnet 7 天': 'Sonnet 7d',
    'VPS 远端运行组件': 'VPS remote runtime components',
    'Windows 本机': 'Windows local',
    '在默认浏览器调试本页': 'Debug this page in the default browser',
    '已停用全部本机桥接。': 'All local bridges disabled.',
    '已在系统浏览器打开。': 'Opened in system browser.',
    '已尝试在新窗口打开。': 'Tried opening in a new window.',
    '已尝试开放跨设备访问': 'Tried enabling cross-device access',
    '方案 B 配置已保存': 'Scheme B settings saved',
    '无法打开外部浏览器。': 'Cannot open external browser.',
    '服务器绑定 IPv4': 'Server bind IPv4',
    '未勾选确认，无法开启': 'Cannot enable without confirmation',
    '未探测（点检查更新）': 'Not probed (Check for updates)',
    '本机根目录：读取中…': 'Local root: loading…',
    '本机桥接方案互斥选择': 'Local bridge scheme (pick one)',
    '正在切换并建立隧道…': 'Switching and building tunnel…',
    '正在打通隧道并注册…': 'Opening tunnel & registering…',
    '确认应用出入口核对？': 'Apply ingress/egress check?',
    '统一切换为纯方案 A': 'Unify to Scheme A only',
    '说明：自动装基础工具': 'Tip: auto-install base tools',
    '请先验证后再看结果。': 'Verify first, then view results.',
    '请输入子目录绝对路径': 'Enter an absolute subdir path',
    '还是不会填？点这里看': 'Still stuck? Open this tip',
    '远程维护与高风险预演': 'Remote Maintain & high-risk rehearsal',
    '重新配置（清空重走）': 'Reconfigure (clear & restart)',
    '隐私防风控盾：已启用': 'Privacy / anti-ban shield: on',
    '隐私防风控盾：未就绪': 'Privacy / anti-ban shield: not ready',
    '隐私防风控盾：检测中': 'Privacy / anti-ban shield: checking',
    '，历史对话不丢失。': ', so history is kept.',
    '（还没有验证输出）': '(no verify output yet)',
    '(默认本机工作区)': '(default local workspace)',
    'Claude 授权': 'Claude authorization',
    'config 别名': 'config alias',
    'VPS 侧私钥路径': 'Private key path on VPS',
    'VPS 隧道不可用': 'VPS tunnel unavailable',
    '上游规则同步完成。': 'Upstream rules synced.',
    '不一致，拒绝并返回': 'Mismatch — refuse & go back',
    '云服务器（VPS）': 'Cloud server (VPS)',
    '公网 IP 或域名': 'Public IP or domain',
    '出入口 IP 核对': 'Ingress / egress IP check',
    '切换并启用方案 A': 'Switch and enable Scheme A',
    '切换并启用方案 B': 'Switch and enable Scheme B',
    '前往「组件更新」→': 'Go to Updates →',
    '加载更新信息失败：': 'Load updates failed: ',
    '同步历史对话失败：': 'Sync chat history failed: ',
    '向导 stage=': 'Wizard stage=',
    '向导脚本运行出错：': 'Wizard script error: ',
    '在资源管理器中打开': 'Open in Explorer',
    '填写 SSH 连接': 'Enter SSH connection',
    '已保存全部项目目录': 'All project paths saved',
    '已启用 · PID': 'Enabled · PID',
    '已授权本机项目目录': 'Granted local project dirs',
    '按路线查看能力边界': 'View capability bounds by route',
    '推荐，与工作台一致': 'Recommended — matches workbench',
    '断开 MCP 隧道': 'Disconnect MCP tunnel',
    '无法读取急救状态。': 'Cannot read rescue status.',
    '无法读取目录偏好：': 'Cannot read path prefs: ',
    '无法读取节点状态：': 'Cannot read node status: ',
    '映射位置：主目录/': 'Map location: main/',
    '本机工具：读取中…': 'Local tools: loading…',
    '本机执行隧道后打开': 'After local tunnel, open',
    '正在监测本机环境…': 'Scanning local environment…',
    '正在读取连接状态…': 'Reading connection status…',
    '版本与上游规则同步': 'Versions & upstream rules sync',
    '相关进程（只读）：': 'Related processes (read-only): ',
    '确认修复该项？\\n': 'Fix this item?\\n',
    '详细结果（可折叠）': 'Detailed results (collapsible)',
    '说明：SSH 密码': 'Tip: SSH password',
    '说明：临时 BBR': 'Tip: temporary BBR',
    '说明：临时远程桌面': 'Tip: temporary remote desktop',
    '说明：安装 git': 'Tip: install git',
    '说明：远程进阶选项': 'Tip: remote advanced options',
    '说明：项目文件放哪': 'Tip: where project files live',
    '请先勾选下方确认框': 'Tick the confirmation below first',
    '读取桥接状态失败：': 'Read bridge status failed: ',
    '跳过检查，先看清单': 'Skip check — view list first',
    '配置完成 · 清单': 'Setup complete · checklist',
    '· 反向端口 :': ' · reverse port :',
    '· 待启动工作台': ' · launch workbench pending',
    '② 本机扫描结果': '② Local scan results',
    '3) 本机隧道：': '3) Local tunnel:',
    'Opus 7 天': 'Opus 7d',
    'SSH 按需采样': 'SSH on-demand sample',
    'SSH 登录密码': 'SSH login password',
    'VPS 远端隧道': 'VPS remote tunnel',
    '个参考仓库有更新': ' reference repos have updates',
    '临时启用 BBR': 'Enable BBR temporarily',
    '今日 (UTC)': 'Today (UTC)',
    '修改授权目录 →': 'Edit granted dirs →',
    '停止本机后台服务': 'Stop local background service',
    '升级/同步失败：': 'Upgrade/sync failed: ',
    '同样留在本机硬盘': 'Also stays on local disk',
    '同步项目栏失败：': 'Sync project bar failed: ',
    '回环互测：未测试': 'Loopback probe: not tested',
    '回环互测：未通过': 'Loopback probe: failed',
    '安装/升级到最新': 'Install / upgrade to latest',
    '已关闭隔离隧道。': 'Isolation tunnel stopped.',
    '当前：未启用桥接': 'Current: bridge off',
    '当前默认工作项目': 'Current default project',
    '打开文件夹失败：': 'Open folder failed: ',
    '方案配置详情切换': 'Scheme detail tabs',
    '无私钥口令可留空': 'Leave blank if the key has no passphrase',
    '更多偏好（可选）': 'More preferences (optional)',
    '未检测到登录信息': 'No sign-in detected',
    '本机未找到该路径': 'Path not found locally',
    '本机远程控制说明': 'Local remote-control notes',
    '本窗口内能力一览': 'Capabilities in this window',
    '桥接方案配置详情': 'Bridge scheme details',
    '检查失败时怎么办': 'If the check fails',
    '检测状态加载中…': 'Checking status…',
    '私钥口令（可选）': 'Key passphrase (optional)',
    '节点：已连接 ·': 'Node: connected ·',
    '语法/运行时错误': 'syntax/runtime error',
    '说明：服务器地址': 'Tip: server address',
    '运行中(免引导)': 'Running (skip onboarding)',
    '选择聊天记录目录': 'Choose chats folder',
    '重新读取验证结果': 'Reload verify results',
    '隔离浏览器就绪：': 'Safe browser ready: ',
    '· 代理监听中': ' · proxy listening',
    '· 指纹已确认': ' · host key confirmed',
    '），是否确认？': '). Confirm?',
    '# 或一次性：': '# Or one-shot:',
    '✓ 当前使用中': '✓ In use',
    '① 项目主目录': '① Project main folder',
    '② 关联子目录': '② Linked subdirs',
    '4) 浏览器：': '4) Browser:',
    'MCP 待启动': 'MCP pending start',
    'SSH 命令：': 'SSH command: ',
    '个文件，本机共': ' files, local total ',
    '个远端核心工具': ' remote core tools',
    '主机身份：未测': 'Host identity: not tested',
    '关闭隧道失败：': 'Stop tunnel failed: ',
    '切换节点失败：': 'Switch node failed: ',
    '变更清单与安装': 'Change list & install',
    '启动时自动注入': 'Auto-inject on start',
    '回环互测：通过': 'Loopback probe: pass',
    '外部运行中 :': 'External running :',
    '密码用控制台的': 'Use the console',
    '已停止方案 B': 'Scheme B stopped',
    '已启用 · :': 'Enabled · :',
    '开启后自动生成': 'Generated after enabling',
    '当前：检测中…': 'Current: checking…',
    '指纹一致，确认': 'Fingerprint matches — confirm',
    '无法读取诊断：': 'Cannot read diagnostics: ',
    '服务器/虚拟机': 'Server / VM',
    '期望出站源地址': 'Expected outbound source',
    '本机服务与日志': 'Local service & logs',
    '检查完成：发现': 'Check done: found ',
    '检查更新失败：': 'Check updates failed: ',
    '正在一键修复…': 'Fixing all…',
    '正在读取节点…': 'Reading nodes…',
    '状态：尚未运行': 'Status: not run yet',
    '状态：检查中…': 'Status: checking…',
    '用户系统代理：': 'User system proxy: ',
    '目录与节点设置': 'Paths & node settings',
    '关闭按钮行为': 'Close button behavior',
    '控制桌面壳（ClaudeBridge.exe）点击窗口关闭按钮时的默认动作；可随时在此改回。': 'Controls what ClaudeBridge.exe does when you click the window close button; change anytime here.',
    '关闭时': 'On close',
    '每次询问': 'Ask every time',
    '最小化到系统托盘': 'Minimize to system tray',
    '直接退出软件': 'Exit the app',
    '关闭按钮行为已保存': 'Close button behavior saved',
    '保存': 'Save',
    '系统与向导工具': 'System & wizard tools',
    '组件与规则更新': 'Components & rules updates',
    '自动探测失败：': 'Auto-detect failed: ',
    '虚拟机（VM）': 'Virtual machine (VM)',
    '说明：私钥口令': 'Tip: key passphrase',
    '说明：私钥路径': 'Tip: private key path',
    '说明：跳过安装': 'Tip: skip install',
    '说明：远程中文': 'Tip: remote Chinese',
    '说明：远程保活': 'Tip: remote keepalive',
    '说明：远程时区': 'Tip: remote timezone',
    '读取连接失败：': 'Read connection failed: ',
    '读取隧道状态…': 'Reading tunnel status…',
    '跳过核对，继续': 'Skip verification & continue',
    '连通测试未通过': 'Connectivity test failed',
    '选择关联子目录': 'Choose linked subdir',
    '选择可执行文件': 'Choose executable',
    '选择项目主目录': 'Choose project main folder',
    '重装/检查升级': 'Reinstall / check upgrade',
    '隧道重连失败：': 'Tunnel reconnect failed: ',
    '项上游安全规则': ' upstream security rules',
    '默认工作目录:': 'Default workdir:',
    '，连接已通过': ', connection verified',
    '（复用隧道）': '(reusing tunnel)',
    '（尚未预演）': '(not rehearsed)',
    '（等待探测）': '(waiting for probe)',
    '■ 停用桥接': '■ Disable bridge',
    '⚙ 配置详情': '⚙ Details',
    '① 开始检查': '① Start check',
    '① 测试连接': '① Test connection',
    '① 确认清单': '① Confirm list',
    '2) 远端：': '2) Remote:',
    '5 小时窗口': '5h window',
    'C 极高风险': 'C Extreme risk',
    'QR 加载中': 'QR loading',
    'SSH 代理': 'SSH agent',
    'SSH 别名': 'SSH alias',
    'SSH 密码': 'SSH password',
    'SSH 端口': 'SSH port',
    'VPS 隧道': 'VPS tunnel',
    '一键修复全部': 'Fix all',
    '一键修复完成': 'Fix-all complete',
    '一键全部更新': 'Update all',
    '三大核心价值': 'Three core values',
    '三步急救操作': 'Three rescue steps',
    '上游参考项目': 'Upstream reference projects',
    '保存工具路径': 'Save tool paths',
    '保存聊天目录': 'Save chats folder',
    '保存项目目录': 'Save project paths',
    '保活：未检查': 'Keepalive: unchecked',
    '停止方案 B': 'Stop Scheme B',
    '先看清清单。': 'Review the list first.',
    '关联子目录)': ' linked subdirs)',
    '同步全部规则': 'Sync all rules',
    '同步历史对话': 'Sync chat history',
    '排队中': 'Queued',
    '排队中…': 'Queued…',
    '排队等待中 (待执行)': 'Queued (waiting)',
    '排队等待中（第 ': 'Queued (#',
    ' 项）': ')',
    '更新中…': 'Updating…',
    '更新中 (': 'Updating (',
    '拉取中…': 'Fetching…',
    '同步中…': 'Syncing…',
    '下载中…': 'Downloading…',
    '安装中…': 'Installing…',
    '校验中…': 'Verifying…',
    '已完成 ✓': 'Done ✓',
    '更新完成': 'Update finished',
    '同步完成': 'Sync finished',
    '更新失败': 'Update failed',
    '失败（可重试）': 'Failed (retry)',
    '正在拉取上游仓库规则…': 'Fetching upstream repo rules…',
    '正在比对并写入本地规则索引…': 'Updating local rule index…',
    '正在完成规则校验…': 'Finalizing rule sync…',
    '正在通过 SSH 连接 VPS 节点…': 'Connecting to VPS via SSH…',
    '正在下载最新版本安装包…': 'Downloading latest package…',
    '正在安装并平滑重启远端组件…': 'Installing & restarting remote service…',
    '正在校验新版本与运行状态…': 'Verifying new version & health…',
    '正在通过 SSH 下载并安装更新…': 'Downloading & installing via SSH…',
    '正在同步上游规则…': 'Syncing upstream rules…',
    '正在更新 (': 'Updating (',
    '正在更新：': 'Updating: ',
    '正在同步：': 'Syncing: ',
    '全部完成': 'All done',
    '全部完成（成功 ': 'All done (ok ',
    ' / 失败 ': ' / failed ',
    '队列结束：': 'Queue finished: ',
    ' 成功，': ' ok, ',
    ' 失败。可点失败项重试。': ' failed. Retry failed items.',
    '队列全部成功完成。': 'Queue finished successfully.',
    '没有待更新项。': 'Nothing to update.',
    '准备中…': 'Preparing…',
    '发现 ': 'Found ',
    ' 项可更新': ' update(s)',
    '检查完成：发现 ': 'Check done: found ',
    ' 项可用更新，可点击「立即更新 / 同步更新」。': ' update(s). Use Update now / Sync.',
    '检查完成：远端工具与上游安全规则均为最新状态。': 'Check done: tools and upstream rules are current.',
    '加载更新信息失败：': 'Failed to load updates: ',
    '运行路径模式：': 'Runtime path mode: ',
    'VPS 版本采样时间：': 'VPS version sampled at: ',
    ' 个参考仓库有更新': ' reference repo(s) have updates',
    '发布 ': 'Release ',
    '上次检查 ': 'Last check ',
    '上次同步 ': 'Last sync ',
    '有更新': 'Update available',
    '已同步': 'Synced',
    '本地闭源': 'Local closed-source',
    '未检查': 'Not checked',
    '暂无监视项': 'No watched items',
    '重装/检查升级': 'Reinstall / check upgrade',
    '安装/升级到最新': 'Install / upgrade to latest',
    '重新同步': 'Re-sync',
    '已装：': 'Installed: ',
    '最新：': 'Latest: ',
    '未知': 'Unknown',
    '正在检查…': 'Checking…',
    '正在并发检查 VPS 远端工具版本、npm 最新版与 GitHub 上游提交…': 'Checking VPS tools, npm latest, and GitHub upstream…',
    '在本软件操作': 'Do this in the app',
    '填写连接信息': 'Enter connection info',
    '复制安装命令': 'Copy install command',
    '复制状态命令': 'Copy status command',
    '复制登录命令': 'Copy login command',
    '复制示例命令': 'Copy sample command',
    '复制转发命令': 'Copy forward command',
    '复制隧道命令': 'Copy tunnel command',
    '套餐读取中…': 'Plan: loading…',
    '将注入参数：': 'Will inject: ',
    '尚未联机检查': 'Not checked online yet',
    '已切回仅本机': 'Switched back to local-only',
    '当前均为最新': 'All up to date',
    '打开配置向导': 'Open Setup Wizard',
    '服务商控制台': 'vendor console',
    '服务器与账号': 'Server & account',
    '本机根目录：': 'Local root: ',
    '本机环境监测': 'Local Monitor',
    '本机网络急救': 'Local Network Rescue',
    '本机远程控制': 'Local remote control',
    '查看运行日志': 'View run logs',
    '查看风险预演': 'View risk rehearsal',
    '核对主机指纹': 'Verify host key',
    '浏览本机目录': 'Browse local folder',
    '状态：待选择': 'Status: pick a route',
    '环境诊断信息': 'Environment diagnostics',
    '生成启用说明': 'Generate enable guide',
    '生成接入说明': 'Generate connect guide',
    '私钥文件路径': 'Private key path',
    '聊天根目录:': 'Chats root:',
    '聊天记录存储': 'Chat storage',
    '节点：未就绪': 'Node: not ready',
    '设置远程时区': 'Set remote timezone',
    '说明：用户名': 'Tip: username',
    '跳过 SSH': 'Skip SSH',
    '运行状态总览': 'Runtime overview',
    '近 5 小时': 'Last 5h',
    '远程登录密码': 'remote login password',
    '远端独立守护': 'Remote isolated guard',
    '选择运行路线': 'Choose run route',
    '那台服务器上': 'that server',
    '隐私防风控盾': 'Privacy / anti-ban shield',
    '需要 SSH': 'SSH required',
    '项可用更新（': ' updates available (',
    '项目切换列表': 'Project switcher',
    '项目文件放哪': 'Where project files live',
    '项目目录配置': 'Project path setup',
    '高风险提示：': 'High-risk notice:',
    '。用完运行': '. When done, run',
    '(不可用)': '(unavailable)',
    '（无回显）': '(no echo)',
    '（未查看）': '(not viewed)',
    '（未生成）': '(not generated)',
    '7 天窗口': '7d window',
    'B 第三方': 'B Third-party',
    'C 高风险': 'C High risk',
    '三步主进度': 'Three-step main progress',
    '个项目 ·': ' projects ·',
    '互斥二选一': 'mutually exclusive',
    '保存失败：': 'Save failed: ',
    '修正后重试': 'Fix & retry',
    '停止失败：': 'Stop failed: ',
    '入口 IP': 'Ingress IP',
    '公网 IP': 'Public IP',
    '出口 IP': 'Egress IP',
    '切换失败：': 'Switch failed: ',
    '刚拉取 ·': 'Just fetched ·',
    '原始：\\n': 'Raw:\\n',
    '可前往升级': ' — open Updates',
    '可能有代理': 'Proxy possible',
    '同步失败：': 'Sync failed: ',
    '同步项目栏': 'Sync project bar',
    '向导与能力': 'Wizard & capabilities',
    '向导阶段:': 'Wizard stage:',
    '启动时同步': 'Sync on start',
    '启用失败：': 'Enable failed: ',
    '回到欢迎页': 'Back to welcome',
    '安全侧详情': 'Security details',
    '工具即可。': 'tools.',
    '左边命令在': 'Run the left command in the',
    '已信任连接': 'Trusted connection',
    '库可能过期': 'Defs may be stale',
    '当前配置：': 'Current config: ',
    '快照已保存': 'Snapshot saved',
    '打开失败：': 'Open failed: ',
    '打开欢迎页': 'Open welcome',
    '扫码打开：': 'Scan to open: ',
    '按顺序完成': 'Complete in order',
    '断开失败：': 'Disconnect failed: ',
    '服务商后台': 'vendor console',
    '服务器地址': 'Server address',
    '未完全成功': 'Not fully successful',
    '本机目录:': 'Local dirs:',
    '检查失败：': 'Check failed: ',
    '正在修复…': 'Fixing…',
    '正在加载…': 'Loading…',
    '正在处理…': 'Working…',
    '正在拉取…': 'Fetching…',
    '正在检查…': 'Checking…',
    '测试失败：': 'Test failed: ',
    '浏览器打开': 'Open in browser',
    '界面资源:': 'UI assets:',
    '登录用户名': 'Login username',
    '监测失败：': 'Scan failed: ',
    '相关进程：': 'Related processes: ',
    '离线二维码': 'Offline QR',
    '网络侧详情': 'Network details',
    '设置失败：': 'Settings failed: ',
    '说明：端口': 'Tip: port',
    '近 7 天': 'Last 7d',
    '远程机目录': 'Remote machine folder',
    '连接未成功': 'Connection failed',
    '选择文件夹': 'Choose folder',
    '部分未成功': 'Partially failed',
    '隔离浏览器': 'Safe browser',
    '隧道提示：': 'Tunnel tip: ',
    '· 别名': ' · alias',
    '· 深色': '· dark',
    '· 端口': ' · port',
    '· 节点': ' · node',
    '（尚无）': '(none yet)',
    '（已建立': '(created ',
    '/ 上限': ' / limit',
    '✕ 关闭': '✕ Close',
    '一键监测': 'Scan now',
    '上次同步': 'Last sync',
    '上次检查': 'Last check',
    '不会越权': 'No privilege abuse',
    '云服务器': 'Cloud server',
    '仍然继续': 'Continue anyway',
    '代码位置': 'Code location',
    '会话：—': 'Session: —',
    '保存配置': 'Save settings',
    '停止服务': 'Stop service',
    '刷新本页': 'Refresh page',
    '变更清单': 'Change list',
    '同一算法': 'the same algorithm',
    '同步中…': 'Syncing…',
    '同步失败': 'Sync failed',
    '复制失败': 'Copy failed',
    '安全隔离': 'Isolation',
    '完成配置': 'Finish setup',
    '官方文档': 'Official docs',
    '尚未生成': 'Not generated',
    '尚未监测': 'Not monitored yet',
    '尚未运行': 'Not run yet',
    '尚未验证': 'Not verified yet',
    '就绪 (': 'Ready (',
    '工作机制': 'How it works',
    '已打开：': 'Opened: ',
    '已配置：': 'Configured: ',
    '应用核对': 'Apply check',
    '当前激活': 'Active',
    '待建账号': 'Account pending',
    '打开目录': 'Open folder',
    '执行中…': 'Running…',
    '执行边界': 'Execution bounds',
    '扫描中…': 'Scanning…',
    '扫描完成': 'Scan done',
    '挂载失败': 'Mount failed',
    '按需拉起': 'On-demand launch',
    '新手推荐': 'Beginner pick',
    '月度上限': 'Monthly limit',
    '未知套餐': 'Unknown plan',
    '本月已用': 'Used this month',
    '本机 :': 'Local :',
    '本机占用': 'Local port in use',
    '本机检查': 'Local check',
    '本机端口': 'Local port',
    '查看日志': 'View logs',
    '查看能力': 'View capabilities',
    '查看详情': 'View details',
    '检查更新': 'Check for updates',
    '步骤进度': 'Step progress',
    '测试中…': 'Testing…',
    '独立分区': 'Separate partition',
    '环境检查': 'Environment check',
    '生成预演': 'Generate rehearsal',
    '登录方式': 'Login method',
    '监测中…': 'Scanning…',
    '监测失败': 'Scan failed',
    '监测完成': 'Scan complete',
    '监测结果': 'Scan results',
    '直接访问': 'Direct',
    '私钥文件': 'Private key file',
    '缓存 ·': 'Cached ·',
    '自动探测': 'Auto-detect',
    '设为激活': 'Set active',
    '读写效率': 'I/O speed',
    '路径异常': 'Path error',
    '运行上方': 'Run the',
    '远端就绪': 'Remote ready',
    '远端节点': 'Remote nodes',
    '连接中…': 'Connecting…',
    '连通测试': 'Connectivity test',
    '适用场景': 'Best for',
    '配置导航': 'Setup navigation',
    '重新检查': 'Recheck',
    '重连隧道': 'Reconnect tunnel',
    '项可更新': ' updatable',
    '项目名称': 'Project name',
    '项自定义': 'custom tools',
    '风险确认': 'Risk confirmation',
    '默认模型': 'Default model',
    '默认项目': 'Default project',
    '。用完': '. When done',
    '(无)': '(none)',
    '（无）': '(none)',
    '（空）': '(empty)',
    '0 个': '0',
    '上一步': 'Back',
    '个项目': ' projects',
    '主机名': 'Hostname',
    '二维码': 'QR code',
    '会话：': 'Sessions: ',
    '协议:': 'Protocol:',
    '可能关': 'Maybe off',
    '向导：': 'Wizard: ',
    '子目录': 'subdirs',
    '工具)': ' tools)',
    '已修复': 'Fixed',
    '已同步': 'Synced',
    '已复制': 'Copied',
    '已就绪': 'Ready',
    '已开放': 'Enabled',
    '已归档': 'Archived',
    '已授权': 'Authorized',
    '已清理': 'Cleared',
    '已连接': 'Connected',
    '已重置': 'Reset done',
    '平台：': 'Platform: ',
    '待启动': 'Pending start',
    '待扫描': 'Pending scan',
    '待核验': 'Pending verify',
    '待连接': 'Pending connect',
    '待配置': 'Not configured',
    '新项目': 'New project',
    '时间：': 'Time: ',
    '映射至': 'maps to',
    '有异常': 'Issues found',
    '有风险': 'At risk',
    '未启用': 'Disabled',
    '未成功': 'Failed',
    '未连接': 'Disconnected',
    '未配置': 'Not configured',
    '本机侧': 'Local side',
    '杀软：': 'AV: ',
    '来源：': 'Source: ',
    '段对话': ' chats',
    '浏览…': 'Browse…',
    '浏览器': 'browser',
    '状态：': 'Status: ',
    '用户名': 'Username',
    '系统：': 'System: ',
    '绑定：': 'Binding: ',
    '虚拟机': 'VM',
    '运行中': 'Running',
    '远程侧': 'Remote side',
    '需关注': 'Needs attention',
    '项目与': 'Projects &',
    '高权限': 'High privilege',
    '高隔离': 'High isolation',
    '不会': 'will not',
    '个）': ')',
    '代码': 'Code',
    '位置': 'Location',
    '删除': 'Delete',
    '占用': 'Usage',
    '卸载': 'Unmount',
    '发布': 'Release',
    '发现': 'Found',
    '取消': 'Cancel',
    '可选': 'Optional',
    '在线': 'Online',
    '处理': 'Fix',
    '完成': 'Done',
    '就绪': 'Ready',
    '已将': 'Synced ',
    '已开': 'On',
    '异常': 'Abnormal',
    '影响': 'Impact',
    '打开': 'Open',
    '挂载': 'Mount',
    '推荐': 'Recommended',
    '日志': 'Log',
    '未知': 'Unknown',
    '本机': 'Local',
    '权限': 'Privilege',
    '极快': 'Very fast',
    '档位': 'Tier',
    '检查': 'Check',
    '正常': 'OK',
    '添加': 'Add',
    '版本': 'Version',
    '状态': 'Status',
    '端口': 'Port',
    '结果': 'Result',
    '详情': 'Details',
    '较慢': 'Slower',
    '边界': 'Bounds',
    '进阶': 'Advanced',
    '预演': 'Rehearse',
    '与': 'and',
    '个': '',
    '关': 'Off',
    '在': 'On',
    '开': 'On',
    '项': 'Item',

    /* disk guard (maintain) */
    'VPS 磁盘防满盘治理（手动配置与执行）': 'VPS disk guard (manual configure & run)',
    '刷新状态': 'Refresh status',
    '一键应用全部 3 项': 'Apply all 3 items',
    '永久治理：journald 上限 · rsyslog/xrdp/xray 轮转 · 每日清理旧版 Claude/npm 缓存。需 sudo -n；不会静默改防火墙。': 'Permanent guard: journald cap · rsyslog/xrdp/xray rotate · daily prune of old Claude/npm caches. Needs sudo -n; never silently edits firewall.',
    '① systemd-journald 上限': '① systemd-journald cap',
    '应用并回收': 'Apply & reclaim',
    '② rsyslog / xrdp / xray 轮转': '② rsyslog / xrdp / xray rotate',
    '服务日志 maxsize (MB)': 'Service log maxsize (MB)',
    '写入并立即轮转': 'Write & rotate now',
    '③ 每日旧版 Claude+npm': '③ Daily old Claude+npm prune',
    '启用定时清理': 'Enable scheduled prune',
    '时 (0-23)': 'Hour (0-23)',
    '分 (0-59)': 'Minute (0-59)',
    '保存定时任务': 'Save cron job',
    '立即清理一次': 'Prune once now',
    '（尚未刷新）': '(Not refreshed yet)',
    '防满盘治理 →': 'Disk guard →',

    /* batch2 dyn tips */
    '刷新额度（': 'Refresh quota (',
    '出口 IP：': 'Egress IP: ',
    '确认后由本软件在<strong>服务器</strong>上执行清单项。不改 sshd/防火墙/SSH 端口，不代登 Claude。高级防火墙预演一般不用管。': 'After you confirm, this app runs checklist items on the <strong>server</strong>. It does not change sshd, firewall, or SSH port, and does not sign in to Claude for you. Advanced firewall dry-runs are usually unnecessary.',
    '确认后由本软件在<strong>虚拟机</strong>上执行清单项。不改 sshd/防火墙/SSH 端口，不代登 Claude。高级防火墙预演一般不用管。': 'After you confirm, this app runs checklist items on the <strong>VM</strong>. It does not change sshd, firewall, or SSH port, and does not sign in to Claude for you. Advanced firewall dry-runs are usually unnecessary.',
    '本机路线<strong>不自动改 Windows 系统</strong>；缺 Node/Claude 时会标为需你本人安装。不代登 Claude。': 'Local route <strong>does not auto-change Windows</strong>; missing Node/Claude is flagged for you to install. Does not sign in to Claude.',
    '点「开始检查」，通过后再进下一步。在<strong>本机</strong>只读检查（Node / Claude 等），不通过 SSH 改装远程机。': 'Click "Start check", then continue after passing. Read-only checks on <strong>this machine</strong> (Node, Claude, etc.); does not modify remote machines over SSH.',
    '取消当前进行中的步骤？这只会发出取消请求：后台已开始的当前写入项会先安全结束，不会因为这次点击就假装已经停掉。不会删除已填的地址草稿。': 'Cancel the step in progress? This only sends a cancel request: the active write in the background finishes safely first; this click does not pretend everything stopped. Your address draft is not deleted.',
    '点「开始检查」，通过后再进下一步。通过已确认的 SSH 做<strong>只读检查</strong>，一般不会在服务器上装东西。': 'Click "Start check", then continue after passing. Uses confirmed SSH for <strong>read-only checks</strong>; usually nothing is installed on the server.',
    '无法自动复制。请手动选中上面的命令，用 Ctrl+C 复制，再到服务器上粘贴。不要在 Windows 上运行。': 'Auto-copy failed. Select the command above, copy with Ctrl+C, and paste on the server. Do not run on Windows.',
    '正在按已确认计划执行安装。这可能需要几分钟。若取消，当前正在写入的一项会先安全结束，不会假装已经立即停止。': 'Installing per the confirmed plan. This may take a few minutes. If you cancel, the current write finishes safely first; it does not pretend it stopped immediately.',
    '信息在购买服务器的网站控制台里。先测试连通，再进下一步；不会改服务器。不要填云厂商「网站账号」密码。': 'Details are in your provider\'s web console. Test connectivity first, then continue; the server is not modified. Do not enter the cloud vendor web account password.',
    '填虚拟机的 SSH 信息。先测试连通，再进下一步；<strong>不会改虚拟机</strong>。': 'Enter the VM SSH details. Test connectivity first, then continue; <strong>the VM is not modified</strong>.',
    '清单含需要 sudo 的系统包。本工具使用 sudo -n，没有权限会停止该项，不会强行改系统。': 'The list includes system packages that need sudo. This tool uses sudo -n; without permission it stops that item and does not force system changes.',
    '配置已写入。工作台已在系统浏览器打开；本窗口已切到日常主界面（配置入口退居「重新配置」）。': 'Config saved. Workspace opened in the system browser; this window switched to the main UI (setup under "Reconfigure").',
    '。第 1 步表单仍可见。可刷新本页，或关闭窗口后打开 ClaudeBridge.exe。': 'Step 1 form is still visible. Refresh this page, or close the window and open ClaudeBridge.exe.',
    '可以用 SSH 密码、私钥、代理或 config 别名（密码只留在本次会话内存）。': 'You can use SSH password, private key, agent, or config alias (password stays in session memory only).',
    '向导正在进行，离开或刷新可能中断当前等待界面；后台已发出的步骤不一定会立刻停止。': 'Wizard in progress; leaving or refreshing may interrupt the wait screen; steps already sent may not stop immediately.',
    '授权未完成，不能进入完成。在VPS的ubuntu环境完成官方授权，再重新验证': 'Authorization incomplete; cannot finish. Complete official authorization in the VPS Ubuntu environment, then verify again.',
    '。下方实时同步正在跑的命令与结果。完成前请不要重复点击、刷新或切换步骤。': 'Live output below syncs running commands and results. Do not repeat clicks, refresh, or switch steps until done.',
    '命令已复制。请粘贴到服务商控制台里运行，不要在 Windows 上运行。': 'Command copied. Paste and run in the provider console; do not run on Windows.',
    '本机环境深度检查请到「监测」页手动点「一键监测」（向导不会自动扫杀软）。': 'For deep local checks, open Monitoring and click "Scan now" (the wizard does not auto-scan antivirus).',
    '正在请求取消。后台当前步骤可能会先安全结束，不会因为这次点击就立刻停止。': 'Cancel requested. The current background step may finish safely first; this click does not stop it immediately.',
    '可点底部「下一步：进入完成」。这不代表 MCP 隧道或全部功能已就绪。': 'You can click "Next: Finish" at the bottom. This does not mean the MCP tunnel or all features are ready.',
    '登录命令已复制。请粘贴到服务器里运行，不要在 Windows 上运行。': 'Login command copied. Paste and run on the server; do not run on Windows.',
    '已勾选「环境已就绪」。确认指纹后将跳过安装，直接进入授权验证。确定？': '"Environment ready" is checked. After confirming the host key, install is skipped and authorization verification starts. Continue?',
    '本次进程已记住密码：留空则继续使用；关掉软件后需重填（未勾选落盘）。': 'Password remembered for this session: leave blank to keep using it; re-enter after closing the app (not saved to disk).',
    '远程路线：需要 SSH；保活/桌面/CloudCLI 等在进阶选项。': 'Remote route: SSH required; keep-alive, desktop, CloudCLI, etc. are under advanced options.',
    '命令已复制。请粘贴到服务器里运行，不要在 Windows 上运行。': 'Command copied. Paste and run on the server; do not run on Windows.',
    '自动安装不可用，「确认清单 / 执行安装」已禁用。不要盲点执行。': 'Auto-install unavailable; "Confirm list / Run install" is disabled. Do not click execute blindly.',
    '还没有扫描到主机指纹，不能跳过。请先回到连接步骤点「测试连接」。': 'Host key not scanned yet; cannot skip. Return to Connect and click "Test connection".',
    '。仍可填写地址；若本机无 OpenSSH，下一步会失败并提示。': 'You can still enter the address; without local OpenSSH, the next step fails with a prompt.',
    '命令已复制。请在服务器上运行，不要在 Windows 上运行。': 'Command copied. Run on the server; do not run on Windows.',
    '正在测试连接（只读，先探测主机，不会把扫到指纹说成登录成功）…': 'Testing connection (read-only, probing host first; a scanned fingerprint is not reported as login success)…',
    '已发出取消请求。正在等待当前步骤安全结束，不会假装已经停掉。': 'Cancel requested. Waiting for the current step to finish safely; not pretending it stopped.',
    '建议：请改用「私钥文件路径」，或先在本机自行配置代理密钥。': 'Tip: use "Private key path", or configure agent keys locally first.',
    '请选择一个可用的 OpenSSH config 主机别名': 'Select an available OpenSSH config host alias',
    'OpenSSH：未找到 ssh/ssh-keyscan': 'OpenSSH: ssh/ssh-keyscan not found',
    '已记住密码（落盘）：留空则继续使用；改密码请重新输入。': 'Password saved to disk: leave blank to keep using it; re-enter to change password.',
    '正在做只读环境预检。这可能需要几秒到一两分钟，请稍候。': 'Running read-only environment pre-check. May take seconds to a couple of minutes; please wait.',
    '【已跳过环境检查】清单可能不准，执行前请自行确认。': '[Environment check skipped] List may be inaccurate; confirm before executing.',
    '在VPS的ubuntu环境完成官方授权，再重新验证': 'Complete official authorization in the VPS Ubuntu environment, then verify again.',
    '本机 / 虚拟机 / VPS · 先选路线再往下走': 'Local / VM / VPS · Choose a route first',
    '请先在远程环境完成官方授权，再点底部「开始验证」。': 'Complete official authorization in the remote environment first, then click "Start verification" at the bottom.',
    '请填写服务器地址（例如 203.0.113.10）': 'Enter server address (e.g. 203.0.113.10)',
    '。请点「启动工作台」，或日常主界面里的一键入口。': 'Click "Launch workspace", or the one-click entry on the main UI.',
    '无法读取 SSH config（不会修改该文件）': 'Cannot read SSH config (file will not be modified)',
    '建议：先安装 OpenSSH 客户端后再继续。': 'Tip: install the OpenSSH client before continuing.',
    '节点已写入但工作台尚未读到，请刷新后再进工作台': 'Node written but workspace has not read it yet; refresh before opening workspace',
    '连接信息 · 不安装软件 · 下一步才探测指纹': 'Connection info · No install · Host key probed on next step',
    '（本机 config 里没有可用的主机别名）': '(No usable host aliases in local config)',
    'DSA（ssh-dss，现代客户端通常不扫）': 'DSA (ssh-dss; modern clients usually do not scan)',
    '在远程环境完成官方授权后，再点底部开始验证': 'After official authorization in the remote environment, click "Start verification" at the bottom',
    '本机路线：跳过 SSH，用监测与本机准备。': 'Local route: skip SSH; use monitoring and local prep.',
    '正在复位向导（不会删除你已填的地址草稿）…': 'Resetting wizard (your address draft is not deleted)…',
    '远程路线：本机仍可用监测/急救；远程可装：': 'Remote route: local monitoring/rescue still available; remote can install:',
    'OpenSSH：已安装（仅检测程序存在）': 'OpenSSH: installed (program presence only)',
    '本次为只读检查，没有在服务器上安装软件。': 'This was a read-only check; nothing was installed on the server.',
    '请先完成预检，或点「跳过检查，先看清单」': 'Complete pre-check first, or click "Skip check — view list first"',
    '· 已生成一次性确认令牌（不展示原文）': '· One-time confirmation token generated (original not shown)',
    '<li>未发现额外保活告警。</li>': '<li>No additional keep-alive alerts found.</li>',
    '还没有扫描到主机指纹，不能确认或跳过。': 'Host key not scanned yet; cannot confirm or skip.',
    '你本人完成官方登录 · 本工具不代登': 'You complete official login · this tool does not sign in for you',
    '在服务商控制台对照后，再回本软件确认': 'Compare in the provider console, then confirm in this app',
    '建议：可选用「本机 SSH 代理」。': 'Tip: you can use "Local SSH agent".',
    '未找到 OpenSSH，测连可能失败': 'OpenSSH not found; connection test may fail',
    '状态：预检成功（只读，没有安装软件）': 'Status: Pre-check passed (read-only; nothing installed)',
    '状态：已跳过检查（清单可能不准）': 'Status: Check skipped (list may be inaccurate)',
    '请修正后重试。不会改你的服务器。': 'Fix and retry. Your server will not be modified.',
    '配置已写入，但自动打开浏览器失败': 'Config saved, but failed to open browser automatically',
    '项目来源是 Windows 本机': 'Project source is local Windows',
    '<li>未发现异常项</li>': '<li>No anomalies found.</li>',
    '正在收集只读验证结果，请稍候…': 'Collecting read-only verification results; please wait…',
    '看清清单 → 确认 → 再执行': 'Review list → Confirm → Execute',
    '请先选择本机、虚拟机或 VPS': 'Select local, VM, or VPS first',
    '在系统默认浏览器中打开工作台': 'Open workspace in the system default browser',
    '正在把服务器连接写入工作台…': 'Writing server connection to workspace…',
    '监测 / 急救 / 本机准备': 'Monitoring / Rescue / Local prep',
    'SSH / 保活 / 桌面': 'SSH / Keep-alive / Desktop',
    '个已授权项目</span>': ' authorized projects</span>',
    '只探测连接 · 不安装软件': 'Probe connection only · No install',
    '状态：已检查，不能自动安装': 'Status: Checked; auto-install unavailable',
    '端口无效（1–65535）': 'Invalid port (1–65535)',
    '返回第 1 步重新输入密码': 'Return to step #1 to re-enter password',
    '，请稍候，不要重复操作。': ', please wait; do not repeat actions.',
    '。完整列表见「能力」页。': 'Full list on the Capabilities page.',
    '（不在自动安装支持列表）': '(Not in auto-install support list)',
    '」。请先完成前面的步骤。': '". Complete previous steps first.',
    '复制失败，请手动选中命令': 'Copy failed; select the command manually',
    '当前构建未启用密码登录。': 'Password login is not enabled in this build.',
    '本机缺少 OpenSSH': 'This machine is missing OpenSSH',
    '正在确认指纹并跳过安装…': 'Confirming host key and skipping install…',
    '正在跳过安装，进入验证…': 'Skipping install, entering verification…',
    'OpenSSH 已安装': 'OpenSSH installed',
    'OpenSSH 已就绪': 'OpenSSH ready',
    '只读预检 · 不改系统': 'Read-only pre-check · No system changes',
    '命令在 VPS 上执行': 'Command runs on the VPS',
    '无法检查本机准备状态：': 'Cannot check local prep status:',
    '状态：待确认（可跳过）': 'Status: Pending confirmation (skippable)',
    '。请点底部重新验证。': 'Click Re-verify at the bottom.',
    '② 下一步：环境检查': '② Next: Environment check',
    '正在保存路线与偏好…': 'Saving route and preferences…',
    '正在跳过指纹与安装…': 'Skipping host key and install…',
    '· 近期 OOM：': '· Recent OOM:',
    '无法读取向导状态：': 'Cannot read wizard state:',
    '更多</span>': 'More</span>',
    '未能启用工作台节点': 'Failed to enable workspace node',
    '正在确认主机指纹…': 'Confirming host key…',
    '正在确认变更清单…': 'Confirming change list…',
    '正在跳过指纹核对…': 'Skipping host key verification…',
    '正在跳过环境检查…': 'Skipping environment check…',
    '请填写私钥文件路径': 'Enter private key file path',
    '（支持自动安装）': '(Auto-install supported)',
    '① 重新测试连接': '① Retest connection',
    '可以回工作台使用': 'You can return to the workspace',
    '地址不能包含空格': 'Address cannot contain spaces',
    '已记住，留空沿用': 'Remembered; leave blank to keep',
    '本机检查暂不可用': 'Local check temporarily unavailable',
    '状态：已跳过核对': 'Status: Verification skipped',
    '（无原始输出）': '(No raw output)',
    'B 可确认执行': 'Scheme B: Confirm to execute',
    'CLI 可运行': 'CLI runnable',
    'MB / 总量': 'MB / Total',
    '再次打开工作台': 'Open workspace again',
    '去配置 VPS': 'Configure VPS',
    '向导清单可选项': 'Wizard checklist options',
    '已记录执行位置': 'Execution location recorded',
    '本机路线能力：': 'Local route capabilities:',
    '本页 / 壳侧': 'This page / Shell side',
    '状态：预检失败': 'Status: Pre-check failed',
    '等待命令输出…': 'Waiting for command output…',
    '请填写登录账号': 'Enter login username',
    '· 内存可用': '· Memory available',
    '（只读核对）': '(Read-only verification)',
    '（未知算法）': '(Unknown algorithm)',
    'C 锁死风险': 'Scheme C: Lockout risk',
    '上一步：路线': 'Previous: Route',
    '地址无法到达': 'Address unreachable',
    '工作台环境：': 'Workspace environment:',
    '本地只读工具': 'Local read-only tools',
    '本机 MCP': 'Local MCP',
    '状态：已确认': 'Status: Confirmed',
    '请先确认清单': 'Confirm the list first',
    '还不能进入「': 'Cannot enter "',
    '· 可用：': '· Available:',
    '· 路线：': '· Route:',
    '(无主机)': '(No host)',
    '（未支持：': '(Unsupported:',
    '【已过期】': '[Expired]',
    '上次错误：': 'Last error:',
    '内存：可用': 'Memory: available',
    '可自动修复': 'Auto-fix available',
    '已授权就绪': 'Authorized and ready',
    '执行位置：': 'Execution location:',
    '授权已确认': 'Authorization confirmed',
    '授权未完成': 'Authorization incomplete',
    '无确认令牌': 'No confirmation token',
    '未命名项目': 'Untitled project',
    '步 · 共': 'step · of',
    '网络探测：': 'Network probe:',
    '请手动选择': 'Select manually',
    '请选择别名': 'Select an alias',
    '连接被拒绝': 'Connection refused',
    '需系统界面': 'System UI required',
    '项目来源：': 'Project source:',
    '· 许可': '· License',
    '· 过期': '· Expired',
    'A 只读': 'Scheme A: Read-only',
    '个工作区': ' workspaces',
    '同步更新': 'Sync update',
    '必要检查': 'Required checks',
    '执行位置': 'Execution location',
    '授权状态': 'Authorization status',
    '探测超时': 'Probe timed out',
    '暂无数据': 'No data yet',
    '未知错误': 'Unknown error',
    '本地闭源': 'Local closed-source',
    '说明已给': 'Instructions provided',
    '远端引擎': 'Remote engine',
    '重新同步': 'Re-sync',
    '验证未齐': 'Verification incomplete',
    '代理：': 'Agent:',
    '保活：': 'Keep-alive:',
    '处理中': 'Processing',
    '已探测': 'Probed',
    '已等待': 'Waited',
    '已记录': 'Recorded',
    '待挂载': 'Pending mount',
    '控制台': 'Console',
    '有更新': 'Update available',
    '未安装': 'Not installed',
    '未挂载': 'Unmounted',
    '未探测': 'Not probed',
    '未检查': 'Not checked',
    '未记录': 'Not recorded',
    '未通过': 'Failed',
    '未验证': 'Not verified',
    '本软件': 'This app',
    '用户：': 'User:',
    '还缺：': 'Still missing:',
    '停用': 'Disable',
    '启用': 'Enable',
    '告急': 'Critical',
    '失败': 'Failed',
    '安全': 'Security',
    '操作': 'Actions',
    '未测': 'Not tested',
    '正在': 'In progress',
    '网络': 'Network',
    '通过': 'Passed',
    '默认': 'Default',
    '分': 'm',
    '步': 'step',
    '秒': 's',
    '第': '#',

    /* batch3: bridge / settings / updates / rescue dynamic + API strings */
    'Blender 已就绪': 'Blender ready',
    'Blender 未配置': 'Blender not set',
    'Godot 已就绪': 'Godot ready',
    'Godot 未配置': 'Godot not set',
    '已就绪': 'Ready',
    '路径不存在': 'Path missing',
    '路径异常': 'Path error',
    '未启动': 'stopped',
    '未运行': 'stopped',
    '主目录': 'Main dir',
    '关联子目录': 'Linked subdirs',
    '+ 新建项目': '+ New project',
    '已映射': 'Mapped',
    '已挂载': 'Mounted',
    '待挂载': 'Pending mount',
    '主节点': 'Primary',
    '已停用': 'Disabled',
    '已启用': 'Enabled',
    'VPS 远端 CloudCLI（隧道）': 'VPS remote CloudCLI (tunnel)',
    'VPS 远端隧道': 'VPS remote tunnel',
    '本机 CloudCLI': 'Local CloudCLI',
    '已是最新': 'Up to date',
    '有新版本': 'Update available',
    '已安装': 'Installed',
    '待检测': 'Pending',
    '云桥台客户端': 'ClaudeBridge Client',
    'GitHub Releases 自动检查与一键升级': 'Auto-check GitHub Releases & 1-click self-update',
    'ClaudeBridge（云桥台桌面端）': 'ClaudeBridge Desktop App',
    'GitHub Releases ↗': 'GitHub Releases ↗',
    '当前版本：': 'Current: ',
    '最新发布：': 'Latest: ',
    '待检查': 'Not checked',
    '查看本版更新说明': 'Release notes',
    '检查客户端版本': 'Check app update',
    '立即更新并重启': 'Update & restart now',
    '打开 Releases 下载': 'Download on GitHub',
    '检测到可用组件或安全规则更新': 'Available app or component updates detected',
    '查看并更新 →': 'View & update →',
    'Claude Code CLI（VPS 远端引擎）': 'Claude Code CLI (VPS remote engine)',
    'CloudCLI 网页工作台（VPS 独立守护）': 'CloudCLI web workbench (VPS isolated daemon)',
    'FAswitch（本机安装包）': 'FAswitch (local installer)',
    '只吸收公开文档中的保活/选路实践；不拷贝 GPL 脚本或 Skill 目录。': 'Absorb keep-alive / routing practices from public docs only; do not copy GPL scripts or Skill trees.',
    'AGPL：只更新外链安装/隧道提示与版本线索，不内嵌源码。': 'AGPL: update external install / tunnel tips and version hints only; do not vendor source.',
    'MIT 思路：本土化/时区/远程桌面/隧道；用云桥台自研脚本落地，不同步其完整仓库。': 'MIT ideas: localization / timezone / remote desktop / tunnels; land via ClaudeBridge-owned scripts, do not sync the full upstream repo.',
    '无法用 GitHub 检测；只吸收本机代理/出口只读感知，不做账号钩子。': 'Cannot probe via GitHub; absorb local proxy / egress read-only sensing only — no account hooks.',
    '保活：关注 swap / earlyoom / 可用内存，避免装依赖时失联。': 'Keep-alive: watch swap / earlyoom / free RAM so installs do not drop the session.',
    '选路：本机 / 虚拟机 / VPS 分开展示能力，远程项不出现在本机路线。': 'Routing: show Local / VM / VPS capabilities separately; remote-only items stay off the Local route.',
    '防火墙 / sshd 属 C 档：只说明、永不自动执行。': 'Firewall / sshd are tier C: explain only, never auto-run.',
    'CloudCLI：外链安装；远程仅经 SSH 隧道访问 127.0.0.1:3001。': 'CloudCLI: external install; remote access only via SSH tunnel to 127.0.0.1:3001.',
    '隧道：本机转发远程本机端口，不把管理口暴露公网。': 'Tunnel: forward remote loopback ports locally; never expose admin ports publicly.',
    '远程中文：locale / 字体（可选输入法），方便远程桌面操作。': 'Remote Chinese: locale / fonts (optional IME) for remote desktop.',
    '远程时区：按用户选择设置 timedatectl，不做 IP 评分黑产逻辑。': 'Remote timezone: set timedatectl per user choice; no IP-scoring abuse logic.',
    '临时远程桌面：仅监听本机环回，经 SSH 转发打开。': 'Temp remote desktop: listen on loopback only; open via SSH forward.',
    '出口：只读探测展示；不自动改路由 / 不固定住宅出口。': 'Egress: read-only probe display; never auto-change routes / pin residential egress.',
    '目录同步：优先 Syncthing；复杂挂载/WebDAV 不默认纳入自动清单。': 'Dir sync: prefer Syncthing; complex mounts / WebDAV stay out of the default auto list.',
    'CloudCLI（claudecodeui）为 AGPL：云桥台只提供安装命令与隧道，不内嵌其源码。': 'CloudCLI (claudecodeui) is AGPL: ClaudeBridge only ships install commands and tunnels, never vendors its source.',
    'Claude-Guardian 为 GPL：只吸收公开实践，不嵌入其脚本。': 'Claude-Guardian is GPL: absorb public practices only, never embed its scripts.',
    'FAswitch 的多账号档案、登录钩子、降智/KYC 等不纳入云桥台。': 'FAswitch multi-account profiles, login hooks, downgrade / KYC logic are out of ClaudeBridge scope.',
    '状态：有风险': 'Status: at risk',
    '状态：正常': 'Status: OK',
    '状态：异常': 'Status: abnormal',
    '用户系统代理：开': 'User system proxy: On',
    '用户系统代理：关': 'User system proxy: Off',
    'PAC：（空）': 'PAC: (empty)',
    '（空）': '(empty)',
    'WinHTTP：直接访问': 'WinHTTP: direct',
    'WinHTTP：可能有代理': 'WinHTTP: proxy possible',
    'WinHTTP 看起来是直接访问': 'WinHTTP looks like direct access',
    'WinHTTP 当前可能走代理（部分 CLI/服务会读这项）': 'WinHTTP may be proxied (some CLI/services read this)',
    '当前的 WinHTTP 代理服务器设置:': 'Current WinHTTP proxy settings:',
    '当前的 WinHTTP 代理服务器设置：': 'Current WinHTTP proxy settings:',
    '直接访问(没有代理服务器)。': 'Direct access (no proxy server).',
    '直接访问（没有代理服务器）。': 'Direct access (no proxy server).',
    '原始：': 'Raw:',
    '发现可能影响联网的系统代理设置。可先「保存快照」，再确认后清理。': 'System proxy settings may affect connectivity. Save a snapshot first, then clear after confirm.',
    '当前用户已开启「使用代理服务器」': 'Current user has “Use a proxy server” enabled',
    '未开手动代理，但配置了自动配置脚本(PAC)': 'Manual proxy off, but an automatic config script (PAC) is set',
    '当前用户未开启系统手动代理': 'Current user has no manual system proxy',
    '仅 Windows 支持本机网络急救': 'Local Network Rescue is Windows-only',
    '非 Windows': 'Non-Windows',
    '当前 ClaudeBridge 进程环境变量里有代理相关项（不等于已写入用户永久环境变量）': 'Current ClaudeBridge process env has proxy-related vars (not the same as permanent user env)',
    '当前 ClaudeBridge 进程未看到 HTTP(S)_PROXY 等变量': 'Current ClaudeBridge process sees no HTTP(S)_PROXY-style vars',
    '进程列表中出现近似名称（只读提示，不会结束进程）': 'Similar name seen in process list (read-only; will not kill)',
    '进程列表中出现该可执行名（只读）': 'That executable name seen in process list (read-only)',
    'WinHTTP 代理不是直接访问；部分命令行工具可能仍走代理': 'WinHTTP proxy is not direct; some CLI tools may still use a proxy',
    '未发现已开启的用户系统代理；仍可查看详情或做预防性清理': 'No enabled user system proxy found; you can still inspect or clean preventively',
    '本机系统代理看起来正常；若网页仍异常，请检查浏览器扩展或其它代理软件。': 'Local system proxy looks OK; if pages still fail, check browser extensions or other proxy apps.',
    '关闭并清理当前用户的系统代理（含 PAC）': 'Disable and clear current user system proxy (incl. PAC)',
    '写入前会先保存快照到 ClaudeBridge 数据目录。不结束 Clash/VPN 进程。': 'A snapshot is saved to the ClaudeBridge data dir before write. Clash/VPN processes are not stopped.',
    '重置 WinHTTP 代理为直接访问': 'Reset WinHTTP proxy to direct',
    '部分环境可能需要管理员权限；失败时会原样报告，不会假装成功。': 'Some environments need admin; failures are reported as-is — never pretend success.',
    '不自动结束第三方 Clash / VPN / 代理客户端等进程': 'Does not auto-stop third-party Clash / VPN / proxy client processes',
    '不修改防火墙、sshd、网卡驱动绑定': 'Does not edit firewall, sshd, or NIC driver binding',
    '杀软 / 网卡安全监测请用「监测」页，本页只管代理急救': 'Use Monitor for AV / NIC security; this page only rescues proxies',
    '不代登 Claude，不下载或安装代理内核': 'Does not sign into Claude or download/install proxy cores',
    '未发现异常项': 'No issues found',
    '尚未添加自定义工具。Godot 与 Blender 已内置专用工具，其余本机 CLI 可按需加入此白名单。': 'No custom tools yet. Godot and Blender have built-in tools; add other local CLIs to this whitelist as needed.',
    '尚未配置本机项目目录，请点击右上角「修改授权目录 →」添加。': 'No local project dirs yet — click Edit granted dirs → (top-right) to add.',
    'VPS 磁盘空间与清理': 'VPS disk usage & cleanup',
    '刷新磁盘': 'Refresh disk',
    '一键清缓存': 'Clear caches',
    '应用全部治理': 'Apply all guards',
    '高级参数 →': 'Advanced →',
    '已用': 'Used',
    '可用': 'Free',
    '总计': 'Total',
    '等待探测 VPS 磁盘空间…': 'Waiting to probe VPS disk…',
    'systemd-journald 上限': 'systemd-journald cap',
    '读取日志占⽤中…': 'Reading journal size…',
    '读取日志占用中…': 'Reading journal size…',
    '应用上限并回收': 'Apply cap & vacuum',
    'rsyslog / xrdp / xray 轮转': 'rsyslog / xrdp / xray rotation',
    '读取轮转策略中…': 'Reading rotation config…',
    '写入并立即轮转': 'Write & rotate now',
    '旧版 Claude + npm 清理': 'Old Claude + npm cleanup',
    '读取版本与定时中…': 'Reading builds & schedule…',
    '立即清理旧版': 'Prune builds now',
    '保存每日定时': 'Save daily schedule',
    'VPS 节点': 'VPS node',
    'VPS 磁盘': 'VPS disk',
    '高级 →': 'Advanced →',
    '一键清理': 'Clean up',
    '版本 v': 'Version v',
    '探测中…': 'Probing…',
    '当前工作区': 'Active workspace',
    '配置 →': 'Configure →',
    '隧道': 'Tunnel',
    '健康': 'Healthy',
    '紧': 'Tight',
    '跨目录授权': 'Cross-dir access',
    '输入或浏览添加关联子目录路径（回车添加）': 'Enter or browse sub-folder path (Enter to add)',
    '① 项目总目录': '① Project parent roots',
    '② 共享资源目录': '② Shared resource directories',
    '授权目录与项目发现': 'Authorized paths & project discovery',
    '默认项目': 'Default projects',
    '默认工作区 /workspace（可选 · 兼容 CloudCLI）': 'Default workspace /workspace (optional · CloudCLI compat)',
    '默认主目录': 'Default main directory',
    '未设置': 'Not set',
    '③ 项目总目录': '③ Project parent roots',
    '自动识别新建子项目': 'Auto-discover new subfolders',
    '配置常用项目父目录（如 D:\\Projects），后续在其下新建的任意项目文件夹会自动挂载并被 VPS Claude 实时识别，无需手动添加。': 'Configure parent folders (e.g. D:\\Projects); any new project subfolders created under them are auto-mounted and discovered live by VPS Claude without manual entry.',
    '输入或浏览添加项目总目录（回车添加）': 'Enter or browse project parent root (Enter to add)',
    '全局共享与自动发现 · 对所有项目生效': 'Global sharing & auto-discovery · applies to all projects',
    '② 共享资源与关联目录': '② Shared resources & linked subdirs',
    '全项目共享可读': 'Shared read-only across all projects',
    '配置后对所有项目（含新建项目与 AionUi 对话）全局共享可读，无需重复挂载。': 'Readable globally across every project (including new projects & AionUi chats) with zero re-mounting.',
    '输入或浏览添加共享资源或关联子目录（回车添加）': 'Enter or browse shared resource or subdir path (Enter to add)',
    '新建项目实时自动挂载': 'Live auto-mount for new subfolders',
    '刷新已配置项目总目录下的新建子项目': 'Rescan child projects under configured parent roots',
    '重新扫描': 'Rescan',
    '有未保存更改': 'Unsaved changes',
    '目录统计概览': 'Directory summary overview',
    '项目': 'Projects',
    '共享资源': 'Shared resources',
    '全项目共享': 'Shared',
    '待保存扫描': 'Pending save',
    '个子项目': ' subfolder(s)',
    '暂无一级子项目（在其下新建文件夹后将自动出现）': 'No child folders yet (new folders created here appear automatically)',
    '已重新扫描项目总目录': 'Rescanned project parent roots',
    '已同步项目与总目录配置': 'Synced projects & parent roots',
    '暂未设置项目总目录；添加常用父目录后，新建子项目将自动挂载识别。': 'No project parent roots yet; add a parent folder to auto-mount and discover newly created projects.',
    '自动发现': 'Auto-discover',
    '选择项目总目录': 'Choose project parent root',
    '请输入项目总目录绝对路径': 'Enter an absolute project parent root path',
    '项目总目录必须是本机绝对路径': 'Project parent root must be a local absolute path',
    '不能直接将整盘根目录设为项目总目录': 'Cannot add a bare drive root as a project parent root',
    '该目录已在项目总目录列表中': 'This directory is already in project parent roots',
    '已加入项目总目录（记得点「保存项目目录」生效）': 'Project parent root added (remember Save project paths)',
    '已移除项目总目录（点「保存项目目录」生效）': 'Removed project parent root (Save project paths to apply)',
    '方案 A · MCP 本机直读写': 'Scheme A · MCP local R/W',
    '代码 100% 留本机': '100% local code',
    'SSD 极速直读': 'Fast local SSD',
    '无 Shell 沙箱': 'No-shell sandbox',
    '经 :18765 回环 MCP 直读写本机项目并调用 Godot / Blender，仅暴露虚拟路径。': 'Loopback MCP on :18765 reads/writes local projects & calls Godot / Blender with virtual paths only.',
    '⚙ 配置': '⚙ Configure',
    '方案 B · SSH 反向隧道': 'Scheme B · Reverse SSH',
    '代码留本机': 'Code stays local',
    '反向端口 :2222': 'Reverse port :2222',
    '需风险确认': 'Confirm required',
    '通过反向 SSH 在本机执行未进白名单命令，输出可能进入对话上下文。': 'Runs non-whitelisted local commands via reverse SSH; output may enter chat context.',
    '代码留本机 · 零上传': 'Local code · zero upload',
    '通过 :18765 回环 MCP 直读写本机项目并调用工具；对外仅暴露虚拟路径': 'Loopback MCP on :18765 reads/writes local projects & runs tools; virtual paths only',
    '方案 B 允许 VPS 免密执行本机 Windows 命令，输出可能进入对话上下文，日常优先使用方案 A。': 'Scheme B lets VPS run local Windows commands without password; output enters chat. Prefer Scheme A daily.',
    'VPS 侧调用示例': 'VPS command examples',
    '检测中…': 'Checking…',
    'VPS 远端组件': 'VPS remote tools',
    '当前 / 最新版': 'Installed / latest',
    '参考仓库与安全规则列表': 'Upstream repos & security rules',
    '杀软 · 网卡 · 代理': 'AV · NIC · Proxy',
    '点击「一键监测」检查本机环境，问题项与一键修复方案将在此展示。': 'Click Scan now to check local env; findings & fixes appear here.',
    '技术详情与执行边界（安全 / 网络 / 规则）': 'Technical details & execution limits (Security / Net / Rules)',
    '清理异常系统代理 / PAC / WinHTTP（不影响 Clash/VPN）。': 'Clear broken system proxy / PAC / WinHTTP (Clash/VPN untouched).',
    '① 保存代理快照': '① Save proxy snapshot',
    '② 清理系统代理与 PAC': '② Clear user proxy & PAC',
    '③ 重置 WinHTTP 直连': '③ Reset WinHTTP to direct',
    'VPS 磁盘防满盘治理': 'VPS disk guard',
    '① journald 日志上限': '① journald size cap',
    '服务日志 (MB)': 'Service log (MB)',
    '写入并轮转': 'Write & rotate',
    '保存定时': 'Save schedule',
    '立即清理': 'Prune now',
    '查看原始状态与执行日志': 'View raw status & logs',
    '通过 SSH 回环转发 127.0.0.1:13389 后启动 mstsc 连接 VPS 桌面。': 'Forward 127.0.0.1:13389 via SSH and launch mstsc to VPS desktop.',
    '高风险预演与第三方桥接（IP 核对 / 公网警示 / 远程控制 / Codex 桥接）': 'High-risk previews & 3rd-party bridge (IP / Public / Host / Codex)',
    '仅核对地址并写状态，不静默修改 nftables。': 'Verifies addresses & writes state only; never silent nftables edits.',
    '我已了解断网风险并备好救援': 'I understand disconnect risk and have console rescue ready',
    '拒绝自动对公网开放网页控制台，仅展示风险警示。': 'Refuses auto-exposing web console publicly; warning preview only.',
    '生成手动配置指引，不静默安装系统服务。': 'Generates manual setup steps; never silently installs services.',
    '本机 Codex 经 SSH 调用远端 Claude 的接入参数模板。': 'Parameter template for local Codex calling remote Claude via SSH.',
    'Safe Code 能力对齐清单': 'Safe Code parity checklist',
    '能力边界': 'Capabilities',
    '按接入路线查看本地与远端可用能力。': 'View local & remote capabilities by connection route.',
    '修改 SSH、主机指纹与安装计划': 'Edit SSH, host key & install plan',
    '欢迎页': 'Welcome',
    '重新选择接入路线': 'Re-select connection route',
    '按路线查看可启用能力': 'View available capabilities by route',
    '运行日志': 'Runtime logs',
    '查看脱敏后的桌面与服务端日志': 'View sanitized desktop & server logs',
    '用默认浏览器独立打开本页': 'Open this page in default browser',
    '停止后台服务': 'Stop background service',
    '停止本地服务与隧道（不影响 VPS）': 'Stop local service & tunnels (VPS untouched)',
    '代码留本机，出口在 VPS': 'Code stays local, egress on VPS',
    '本机存项目与聊天记录，VPS 只做固定出口与 Claude 运行环境。': 'Projects & chats stay local; VPS provides fixed egress & Claude runtime.',
    '代码与聊天全留本机，零上传 VPS': 'All code & chats stay local, zero upload to VPS',
    '隐藏本机 IP、时区与系统指纹': 'Mask local IP, timezone & fingerprint',
    '连 VPS → 选目录 → 启方案 A 桥接': 'Link VPS → pick dirs → enable Scheme A',
    '旧版 Claude · npm · 日志': 'Old Claude · npm · logs',
    '打开归档目录': 'Open archive folder',
    '本机独立存储 · 防丢失': 'Local archive · persistent',
    '纯本地直读写 · 零上传 VPS': 'Local R/W · zero upload to VPS',
    '本机引擎与白名单': 'Local engines & whitelist',
    '配置引擎 →': 'Configure →',
    '自定义工具': 'Custom tools',
    '0 项白名单': '0 whitelisted',
    '按需添加': 'Add as needed',
    '未配置路径': 'No path set',
    'MCP 0 工具': 'MCP 0 tools',
    'MCP 待启动': 'MCP stopped',
    '安全软件': 'Antivirus',
    '网卡绑定': 'NIC bindings',
    '用户系统代理': 'User system proxy',
    'WinHTTP 通道': 'WinHTTP proxy',
    '执行边界（不会越权）': 'Execution limits (no privilege abuse)',
    '相关进程': 'Related processes',
    '① 保存快照': '① Save snapshot',
    '先备份当前代理与 PAC 设置到本机，便于随时回退。': 'Back up current proxy & PAC settings locally first.',
    '② 清理用户代理': '② Clear user proxy',
    '关闭异常的系统代理与自动配置脚本，不中断 Clash/VPN。': 'Disable broken proxy & PAC without stopping Clash/VPN.',
    '③ 重置 WinHTTP': '③ Reset WinHTTP',
    '将系统底层 WinHTTP 恢复为直连访问模式。': 'Reset system WinHTTP back to direct connection.',
    '（等待读取转发命令…）': '(Loading forward command…)',
    '运行环境信息': 'Runtime environment',
    '资源版本': 'Assets version',
    '默认工作区': 'Default workspace',
    '本机数据目录': 'Local data dir',

    /* AionUi patch & 5G remote */
    'AionUi 增强补丁': 'AionUi enhancement patch',
    '手机 5G 远程 (mTLS)': 'Mobile 5G remote (mTLS)',
    '自定义增强补丁…': 'Customize patch…',
    '手机远程': 'Mobile remote',
    'AionUi 增强补丁 · 功能自由勾选': 'AionUi Enhancement Patch · Modular Toggles',
    '按需勾选要注入 AionUi 桌面/网页端的功能项，未勾选的能力完全不生效；保存后开机自愈与更新重打将自动沿用此配置。': 'Select which features to inject into AionUi Desktop/WebUI. Unchecked items are completely disabled; saved selections are preserved by logon auto-heal and update re-patching.',
    '快捷勾选': 'Quick select',
    '全选（推荐）': 'Select all (recommended)',
    '仅核心媒体与路径': 'Core media & paths only',
    '全不选（还原原版）': 'Uncheck all (restore original)',
    '注册开机自愈': 'Register logon guard',
    '仅保存勾选': 'Save selection only',
    '保存并应用补丁': 'Save & apply patch',
    '补丁快捷组合': 'Patch quick presets',

    /* Startup autostart */
    '开机自动启动': 'Launch on startup',
    'Windows 登录时自动启动云桥台': 'Launch ClaudeBridge automatically on Windows sign-in',
    '启动后静默收进系统托盘（推荐）': 'Start minimized to system tray (recommended)',

    /* Universal Local MCP Hub */
    '本机 MCP 聚合代理': 'Local MCP Proxy Hub',
    '0 项': '0 items',
    '自动发现本机 MCP': 'Auto-discover local MCPs',
    '同步到 VPS Claude': 'Sync to VPS Claude',
    '把本机 Godot AI、Blender 等任意 HTTP / Stdio MCP 经 :18765 隧道原生透传给 VPS Claude，自动处理本地动态令牌与进程托管。': 'Proxy any local HTTP or Stdio MCP (Godot AI, Blender, etc.) to VPS Claude over the :18765 tunnel with automatic local token & process handling.',
    'VPS 同步状态：检测中…': 'VPS sync status: checking…',
    '读取本机 MCP 清单中…': 'Loading local MCP inventory…',
    '添加自定义本机 MCP（HTTP 或 Stdio）': 'Add custom local MCP (HTTP or Stdio)',
    'ID，如 godot-ai': 'ID, e.g. godot-ai',
    '显示名称': 'Display name',
    '本机 MCP 协议类型': 'Local MCP protocol type',
    'HTTP (Godot AI 令牌)': 'HTTP (Godot AI capability)',
    'HTTP (本地端口)': 'HTTP (local loopback)',
    'Stdio (本地命令)': 'Stdio (local command)',
    'URL 或命令路径，如 http://127.0.0.1:8000/mcp': 'URL or command path, e.g. http://127.0.0.1:8000/mcp',
    '参数（空格分隔）': 'Args (space-separated)',

  };

  /** Keyed zh/en pairs for Friday workbench UI (data-i18n="..."). */
  var I18N_KEYS = {
    'friday.aria.entry': { zh: '工作台入口', en: 'Workbench entry' },
    'friday.pref.label': { zh: '偏好工作台', en: 'Preferred workbench' },
    'friday.pref.cloudcli': { zh: '仅 CloudCLI', en: 'CloudCLI only' },
    'friday.pref.friday': { zh: '仅 Friday', en: 'Friday only' },
    'friday.pref.both': { zh: '同时开启（并行）', en: 'Both (parallel)' },
    'home.access.label': { zh: '接入方式', en: 'Access modes' },
    'home.access.title': { zh: '远端接入', en: 'Remote access' },
    'home.access.acp': { zh: 'ACP / AionUi', en: 'ACP / AionUi' },
    'home.access.cloudcli': { zh: 'CloudCLI', en: 'CloudCLI' },
    'home.access.friday': { zh: 'Friday', en: 'Friday' },
    'home.access.terminal': { zh: 'SSH 终端', en: 'SSH terminal' },
    'home.access.openSsh': { zh: '打开终端', en: 'Open terminal' },
    'home.access.openSshBtn': { zh: '打开终端', en: 'Terminal' },
    'home.access.openSshNow': { zh: '打开终端', en: 'Open terminal' },
    'home.access.copySsh': { zh: '复制 SSH 命令', en: 'Copy SSH cmd' },
    'home.access.guide': { zh: '使用指南', en: 'User guide' },
    'home.access.antiBan': { zh: '🛡 防封指南', en: '🛡 Anti-ban guide' },
    'home.access.antiBanPlain': { zh: '防封指南', en: 'Anti-ban guide' },
    'home.access.manage': { zh: '⚙ 接入管理', en: '⚙ Manage' },
    'home.access.openManageNow': { zh: '选择开启方式', en: 'Choose modes' },
    'home.access.goEnable': { zh: '去开启', en: 'Enable' },
    'home.access.btnLaunch': { zh: '启动', en: 'Launch' },
    'home.access.launchAion': { zh: '启动 AionUi', en: 'Launch AionUi' },
    'home.access.launchWb': { zh: '启动工作台', en: 'Launch' },
    'home.access.btnOpen': { zh: '打开', en: 'Open' },
    'home.access.btnPair': { zh: '配对', en: 'Pair' },
    'home.access.acpShort': { zh: 'ACP 隐身桥', en: 'ACP stealth bridge' },
    'home.access.cloudShort': { zh: '网页工作台 :3001', en: 'Web :3001' },
    'home.access.cloudSignIn': { zh: ':3001 · 待浏览器登录', en: ':3001 · Sign in' },
    'home.access.fridayShort': { zh: '多智能体 :4321', en: 'Multi-agent :4321' },
    'home.access.fridayTunOn': { zh: '隧道 :4390 运行中', en: 'Tunnel :4390 active' },
    'home.access.sshShort': { zh: '直连 VPS Shell', en: 'Direct VPS Shell' },
    'home.access.mountsShort': { zh: '个白名单目录', en: 'allowlist dirs' },
    'home.access.statusRunning': { zh: '运行中', en: 'Running' },
    'home.access.statusSignIn': { zh: '待登录', en: 'Sign in' },
    'home.access.statusStandby': { zh: '按需直连', en: 'On demand' },
    'home.access.statusUnlinked': { zh: '未就绪', en: 'Not ready' },
    'home.access.allOff': { zh: '全部已停用', en: 'All off' },
    'home.clients.title': { zh: '客户端', en: 'Clients' },
    'home.clients.manage': { zh: '管理', en: 'Manage' },
    'home.clients.dlgTitle': { zh: '扩展客户端与接入管理', en: 'Extension clients & access' },
    'home.clients.dlgLead': { zh: '统一查看与控制 AionUi 等扩展客户端的详情、启动与开关，并可按需开关内置直连入口。', en: 'Manage AionUi and extension client details, launches, and switches alongside built-in access modes.' },
    'home.clients.secExt': { zh: '扩展客户端（第三方软件）', en: 'Extension clients (3rd-party apps)' },
    'home.clients.secBuiltin': { zh: '内置直连入口（主界面常驻）', en: 'Built-in direct access (pinned on home)' },
    'home.clients.enabledUnit': { zh: '项已启用', en: 'enabled' },
    'home.clients.stOff': { zh: '停用', en: 'Off' },
    'home.clients.stReady': { zh: '就绪', en: 'Ready' },
    'home.clients.stPending': { zh: '待配置', en: 'Setup' },
    'home.clients.stMissing': { zh: '未安装', en: 'Missing' },
    'home.clients.stUnpaired': { zh: '未配对', en: 'Unpaired' },
    'home.clients.stWait': { zh: '待就绪', en: 'Pending' },
    'home.clients.ariaList': { zh: '扩展客户端状态', en: 'Extension client status' },
    'home.clients.tipAcp': { zh: '点击查看或管理 AionUi', en: 'Click to view or manage AionUi' },
    'home.clients.tipFriday': { zh: '点击查看或管理 Friday', en: 'Click to view or manage Friday' },
    'home.hero.title': { zh: '云桥台', en: 'ClaudeBridge' },
    'home.hero.remotePrefix': { zh: '跨设备：', en: 'Remote: ' },
    'home.hero.cloudOffBtn': { zh: 'CloudCLI 已停用 · 开启', en: 'CloudCLI off · Enable' },
    'home.hero.sshOffBtn': { zh: 'SSH 已停用 · 开启', en: 'SSH off · Enable' },
    'home.hero.cloudChecking': { zh: 'CloudCLI :3001 · 检测中', en: 'CloudCLI :3001 · Checking' },
    'home.hero.cloudSignIn': { zh: 'CloudCLI :3001 · 待浏览器登录', en: 'CloudCLI :3001 · Sign in' },
    'home.hero.cloudRunning': { zh: 'CloudCLI :3001 · 运行中', en: 'CloudCLI :3001 · Running' },
    'home.hero.cloudStandby': { zh: 'CloudCLI :3001 · 按需直连', en: 'CloudCLI :3001 · On demand' },
    'home.hero.cloudOff': { zh: 'CloudCLI 已停用', en: 'CloudCLI disabled' },
    'home.vps.serverTitle': { zh: '服务器', en: 'Server' },
    'home.vps.diskLabel': { zh: '硬盘空间', en: 'Disk Space' },
    'home.vps.tunnelLbl': { zh: '隧道', en: 'Tunnel' },
    'home.guard.ariaRow': { zh: '安全与系统护航', en: 'Security & system guard' },
    'home.guard.privacyTitle': { zh: '隐私防风控', en: 'Privacy & anti-ban' },
    'home.guard.remoteTitle': { zh: '跨设备访问', en: 'Cross-device access' },
    'home.guard.sysTitle': { zh: '系统与组件', en: 'System & updates' },
    'home.guard.remoteBtn': { zh: '扫码 / 配置', en: 'QR / Config' },
    'home.guard.checkUpdates': { zh: '检查更新 →', en: 'Updates →' },
    'home.guard.pathLbl': { zh: '路径映射', en: 'Path map' },
    'home.guard.egressLbl': { zh: '出口隔离', en: 'Egress' },
    'home.guard.scopeLbl': { zh: '监听范围', en: 'Bind scope' },
    'home.guard.browserLbl': { zh: '隔离浏览器', en: 'Safe browser' },
    'home.guard.verLbl': { zh: '云桥台版本', en: 'App version' },
    'home.guard.compsLbl': { zh: '远端组件', en: 'Components' },
    'home.guard.egressVal': { zh: '全程 VPS 出口 · 媒体零上传', en: 'VPS egress only · local media' },
    'home.guard.pathDefault': { zh: '/workspace · 隐藏真实盘符', en: '/workspace · real drives hidden' },
    'home.guard.localOnlyScope': { zh: '仅本机回环 127.0.0.1', en: 'Loopback 127.0.0.1 only' },
    'home.guard.safeBrowserReady': { zh: 'VPS SOCKS5 隔离配置', en: 'VPS SOCKS5 isolated profile' },
    'home.guard.safeBrowserOff': { zh: '已在模块中心停用', en: 'Disabled in module center' },
    'home.guard.compsOk': { zh: 'CloudCLI · Claude Code · 规则', en: 'CloudCLI · Claude Code · Rules' },
    'home.guard.daemonOn': { zh: '后台守护运行中', en: 'Background daemon on' },
    'home.guard.upToDate': { zh: '已是最新', en: 'Up to date' },
    'home.guard.mappedUnit': { zh: '扩展目录', en: 'mapped dirs' },
    'home.access.dlgTitle': { zh: '接入方式与工作台配置', en: 'Access modes & workbench settings' },
    'home.access.dlgLead': { zh: '自由勾选开启或关闭各类远端接入方式，并按需调节工作台细项；关闭后不会自动拉起对应隧道。', en: 'Toggle remote access modes and adjust workbench details. Disabled modes will not auto-start tunnels.' },
    'home.access.presetLabel': { zh: '快捷组合', en: 'Quick presets' },
    'home.access.presetAionui': { zh: 'AionUi 团队', en: 'AionUi team' },
    'home.access.presetCloudcli': { zh: 'CloudCLI 网页', en: 'CloudCLI web' },
    'home.access.presetAll': { zh: '全部开启', en: 'Enable all' },
    'home.access.exportConfig': { zh: '导出配置 →', en: 'Export config →' },
    'home.access.fullModules': { zh: '完整模块中心 →', en: 'Module center →' },
    'home.access.close': { zh: '完成', en: 'Done' },
    'home.cloud.dlgTip': { zh: '关闭开关时可一键顺手停 VPS 端进程，节省远端内存。', en: 'Turning off can also stop the VPS process to free memory.' },
    'home.term.lead': { zh: '直接拉起系统终端 SSH 登录远端 VPS，轻量稳定、不占用代理端口。', en: 'Open system terminal via SSH to VPS. Lightweight and uses no proxy ports.' },
    'home.wb.empty': { zh: '当前未启用图形工作台 · 点击上方开关即可随时开启', en: 'No visual workbench enabled · tap a switch above to start' },
    'home.wb.emptyAll': { zh: '当前未启用任何远端接入方式 · 点击「管理客户端」随时开启', en: 'No remote access enabled · click Manage to turn any mode on' },
    'home.toast.cloudcliOff': { zh: '已关闭 CloudCLI 本机隧道', en: 'CloudCLI local tunnel closed' },
    'home.toast.stopRemote': { zh: '顺手停 VPS 进程', en: 'Also stop VPS process' },
    'home.toast.remoteStopped': { zh: '已停止 VPS 端 CloudCLI 进程释放内存', en: 'Stopped VPS CloudCLI to free memory' },
    'home.toast.enabled': { zh: '已启用', en: 'Enabled' },
    'home.toast.disabled': { zh: '已停用', en: 'Disabled' },
    'friday.cloud.title': { zh: 'CloudCLI 网页工作台', en: 'CloudCLI web workbench' },
    'friday.card.title': { zh: 'Friday 多智能体工作台', en: 'Friday multi-agent workbench' },
    'friday.card.lead': { zh: '本机 :4321 · 托管反向隧道 :4390 · 可单选或与 CloudCLI 同时运行。', en: 'Local :4321 · Managed reverse tunnel :4390 · Use alone or in parallel with CloudCLI.' },
    'friday.badge.local': { zh: '本机 Friday', en: 'Local Friday' },
    'friday.badge.tunnel': { zh: '托管反向隧道', en: 'Managed reverse tunnel' },
    'friday.badge.remote': { zh: 'VPS 节点配对', en: 'VPS node pairing' },
    'friday.badge.patch': { zh: '队长 VPS 路由补丁', en: 'Captain VPS route patch' },
    'friday.openMode.label': { zh: '打开方式', en: 'Open with' },
    'friday.openMode.desktop': { zh: '桌面窗口', en: 'Desktop window' },
    'friday.openMode.browser': { zh: '浏览器', en: 'Browser' },
    'friday.btn.open': { zh: '打开 Friday', en: 'Open Friday' },
    'friday.btn.pair': { zh: '一键配对连接', en: 'Pair and connect' },
    'friday.btn.tunnelStart': { zh: '启动隧道', en: 'Start tunnel' },
    'friday.btn.tunnelStop': { zh: '停止隧道', en: 'Stop tunnel' },
    'friday.btn.heal': { zh: '一键自愈', en: 'Heal now' },
    'friday.btn.migrate': { zh: '一键迁移至云桥台托管', en: 'Move to ClaudeBridge hosting' },
    'friday.legacy.hint': { zh: '检测到旧计划任务仍在占用隧道，可一键迁移到云桥台托管。', en: 'A legacy scheduled task still owns the tunnel. You can move it to ClaudeBridge hosting.' },
    'friday.install.missing': { zh: '未检测到本机 Friday 桌面端', en: 'Local Friday desktop app was not detected' },
    'friday.status.checking': { zh: '检测中', en: 'Checking' },
    'friday.ready.yes': { zh: '已就绪', en: 'Ready' },
    'friday.ready.no': { zh: '待就绪', en: 'Pending' },
    'friday.local.running': { zh: '已运行', en: 'Running' },
    'friday.local.stopped': { zh: '未启动', en: 'Not started' },
    'friday.local.missing': { zh: '未安装', en: 'Not installed' },
    'friday.tunnel.running': { zh: ':4390 运行中', en: ':4390 running' },
    'friday.tunnel.stopped': { zh: '未开启', en: 'Off' },
    'friday.tunnel.legacy': { zh: '旧计划任务冲突', en: 'Legacy task conflict' },
    'friday.remote.online': { zh: '已连接 + Claude 已登录', en: 'Connected + Claude signed in' },
    'friday.remote.unpaired': { zh: '未配对', en: 'Not paired' },
    'friday.remote.offline': { zh: '离线', en: 'Offline' },
    'friday.patch.ok': { zh: '已生效', en: 'Applied' },
    'friday.patch.reapply': { zh: '需重打', en: 'Needs reapply' },
    'friday.patch.reapplyAfter': { zh: '更新后需重打', en: 'Reapply after update' },
    'friday.patch.anchor': { zh: '锚点变更', en: 'Anchor changed' },
    'friday.patch.missing': { zh: '未安装', en: 'Not installed' },
    'friday.err.unavailable': { zh: 'Friday 接口暂不可用，CloudCLI 不受影响。', en: 'Friday API is unavailable. CloudCLI is unaffected.' },
    'friday.err.action': { zh: '操作失败：', en: 'Action failed: ' },
    'friday.note.opened': { zh: '已请求打开 Friday。', en: 'Asked to open Friday.' },
    'friday.note.paired': { zh: '配对步骤已完成。', en: 'Pairing steps finished.' },
    'friday.note.prefs': { zh: '偏好已保存。', en: 'Preference saved.' },
    'friday.note.healed': { zh: '自愈已执行。', en: 'Heal finished.' },
    'friday.note.tunnelOn': { zh: '隧道已启动。', en: 'Tunnel started.' },
    'friday.note.tunnelOff': { zh: '隧道已停止。', en: 'Tunnel stopped.' },
    'friday.note.migrated': { zh: '已迁移至云桥台托管。', en: 'Moved to ClaudeBridge hosting.' },
    'friday.note.notInstalled': { zh: '未检测到本机 Friday 桌面端，无法打开。', en: 'Local Friday desktop app was not found, so it cannot be opened.' },
    'friday.note.steps': { zh: '分步结果：', en: 'Steps:' },
    'friday.busy.open': { zh: '正在打开 Friday…', en: 'Opening Friday…' },
    'friday.up.title': { zh: 'Friday 远端节点与队长补丁', en: 'Friday remote node and captain patch' },
    'friday.up.localVer': { zh: '本机 Friday 版本', en: 'Local Friday version' },
    'friday.up.remoteVer': { zh: 'VPS friday-code 版本', en: 'VPS friday-code version' },
    'friday.up.outdated': { zh: '可升级', en: 'Upgrade available' },
    'friday.up.current': { zh: '已是最新', en: 'Up to date' },
    'friday.up.unknown': { zh: '未探测', en: 'Not probed' },
    'friday.up.patchLabel': { zh: '队长补丁', en: 'Captain patch' },
    'friday.up.zhHint': { zh: '检测到 zh-hans-patch 汉化补丁', en: 'zh-hans-patch localization detected' },
    'friday.up.btnUpdate': { zh: '升级远端节点', en: 'Update remote node' },
    'friday.up.btnApply': { zh: '应用/重打队长补丁', en: 'Apply or reapply captain patch' },
    'friday.up.btnRestore': { zh: '还原原版', en: 'Restore original' },
    'friday.up.confirmApply': { zh: '即将应用队长 VPS 路由补丁，并在完成后重启本机 Friday。是否继续？', en: 'This applies the captain VPS route patch and restarts local Friday afterwards. Continue?' },
    'friday.up.updated': { zh: '远端节点已升级。', en: 'Remote node updated.' },
    'friday.up.applied': { zh: '队长补丁已应用。', en: 'Captain patch applied.' },
    'friday.up.restored': { zh: '已还原原版。', en: 'Original restored.' },
    'friday.up.err': { zh: 'Friday 更新接口暂不可用。', en: 'Friday update API is unavailable.' },
    'friday.up.checking': { zh: '检测中…', en: 'Checking…' },
    'friday.up.busyUpdate': { zh: '正在升级远端节点…', en: 'Updating remote node…' },
    'friday.up.busyApply': { zh: '正在应用队长补丁…', en: 'Applying captain patch…' },
    'friday.up.busyRestore': { zh: '正在还原原版…', en: 'Restoring original…' },
    'nav.home': { zh: '概览主页', en: 'Home' },
    'nav.settings': { zh: '目录与设置', en: 'Paths & settings' },
    'nav.bridge': { zh: '本机桥接', en: 'Local bridge' },
    'nav.modules': { zh: '模块中心', en: 'Modules' },
    'nav.updates': { zh: '组件更新', en: 'Updates' },
    'nav.monitor': { zh: '环境监测', en: 'Monitor' },
    'nav.rescue': { zh: '网络急救', en: 'Rescue' },
    'nav.maintain': { zh: '远程维护', en: 'Maintain' },
    'nav.more': { zh: '系统更多', en: 'More' },
    'nav.reconfig': { zh: '重新配置', en: 'Reconfigure' },
    'nav.zone': { zh: '日常工具', en: 'Daily tools' },
    'modules.title': { zh: '模块中心', en: 'Module center' },
    'modules.lead': { zh: '自由选择客户端入口与能力扩展；关闭后主启动不会自动拉起对应隧道。', en: 'Pick client entries and capability add-ons. Disabled modules will not auto-start on boot.' },
    'modules.sec.clients': { zh: '客户端入口（自由选择）', en: 'Client entries (pick freely)' },
    'modules.sec.clientsHint': { zh: 'ACP / CloudCLI / 原生终端可并存或单独开关。', en: 'ACP / CloudCLI / native terminal can run together or alone.' },
    'modules.sec.caps': { zh: '能力扩展', en: 'Capability add-ons' },
    'modules.sec.capsHint': { zh: '本机 MCP、跨端访问与隔离浏览器各自独立。', en: 'Local MCP, LAN access, and safe browser are independent.' },
    'modules.status.loading': { zh: '加载中', en: 'Loading' },
    'modules.status.ready': { zh: '已就绪', en: 'Ready' },
    'modules.status.err': { zh: '加载失败', en: 'Load failed' },
    'modules.status.idle': { zh: '待命', en: 'Idle' },
    'modules.status.enabledCount': { zh: '已启用', en: 'Enabled' },
    'modules.enabled': { zh: '已启用', en: 'Enabled' },
    'modules.disabled': { zh: '已停用', en: 'Disabled' },
    'modules.degraded': { zh: '状态降级', en: 'Degraded' },
    'modules.switch.on': { zh: '开', en: 'On' },
    'modules.switch.off': { zh: '关', en: 'Off' },
    'modules.openConfig': { zh: '打开配置', en: 'Open settings' },
    'modules.manage': { zh: '模块管理', en: 'Manage modules' },
    'modules.refresh': { zh: '刷新', en: 'Refresh' },
    'modules.refresh.done': { zh: '已刷新模块状态', en: 'Module status refreshed' },
    'modules.hint.cloudcli': { zh: 'CloudCLI', en: 'CloudCLI' },
    'modules.hint.friday': { zh: 'Friday', en: 'Friday' },
    'modules.hint.terminal': { zh: '原生终端', en: 'Native terminal' },
    'modules.hint.acp': { zh: 'ACP 桥', en: 'ACP bridge' },
    'modules.preset.aionui': { zh: 'AionUi 多 AI 团队', en: 'AionUi multi-AI team' },
    'modules.preset.aionuiDesc': { zh: 'ACP + 本机工具；停用 CloudCLI', en: 'ACP + local tools; stop CloudCLI' },
    'modules.preset.cloudcli': { zh: 'CloudCLI 网页工作台', en: 'CloudCLI web workbench' },
    'modules.preset.cloudcliDesc': { zh: 'CloudCLI + ACP + 本机工具', en: 'CloudCLI + ACP + local tools' },
    'modules.preset.all': { zh: '全客户端并行', en: 'All clients in parallel' },
    'modules.preset.allDesc': { zh: '同时开启 ACP / CloudCLI / 终端', en: 'Enable ACP / CloudCLI / terminal together' },
    'modules.preset.active': { zh: '当前生效', en: 'Active' },
    'modules.preset.done': { zh: '场景预设已应用', en: 'Scene preset applied' },
    'modules.acp.checking': { zh: '正在检测本机 ACP 环境…', en: 'Detecting local ACP environment…' },
    'modules.acp.ccOk': { zh: '已找到 cc-remote', en: 'cc-remote found' },
    'modules.acp.ccMissing': { zh: '未找到 cc-remote.exe', en: 'cc-remote.exe not found' },
    'modules.acp.ccOkShort': { zh: '就绪', en: 'Ready' },
    'modules.acp.ccMissingShort': { zh: '未找到', en: 'Missing' },
    'modules.acp.aionOk': { zh: '已找到 AionUi.exe', en: 'AionUi.exe found' },
    'modules.acp.aionMissing': { zh: '未找到 AionUi.exe', en: 'AionUi.exe not found' },
    'modules.acp.aionOkShort': { zh: '就绪', en: 'Ready' },
    'modules.acp.aionMissingShort': { zh: '未找到', en: 'Missing' },
    'modules.acp.mounts': { zh: '已挂载目录', en: 'Mounted dirs' },
    'modules.acp.mountsChip': { zh: '隐私白名单', en: 'Privacy allowlist' },
    'modules.acp.mountsUnit': { zh: '目录', en: 'dirs' },
    'modules.acp.syncMounts': { zh: '同步隐私白名单', en: 'Sync privacy allowlist' },
    'modules.acp.syncMountsShort': { zh: '同步白名单', en: 'Sync allowlist' },
    'modules.acp.syncAion': { zh: '一键接入 AionUi', en: 'Connect AionUi' },
    'modules.acp.openAion': { zh: '启动 AionUi', en: 'Launch AionUi' },
    'modules.acp.copy': { zh: '复制配置', en: 'Copy config' },
    'modules.acp.preview': { zh: '预览 JSON', en: 'Preview JSON' },
    'modules.acp.generic': { zh: '通用', en: 'Generic' },
    'modules.acp.syncOk': { zh: '白名单已同步', en: 'Allowlist synced' },
    'modules.acp.syncFail': { zh: '同步失败', en: 'Sync failed' },
    'modules.acp.aionSynced': { zh: '已同步到 AionUi（VPS Claude 主脑已就绪，重启 AionUi 即可生效）', en: 'Synced to AionUi (VPS Claude ready; restart AionUi to apply)' },
    'modules.acp.opened': { zh: '已请求启动 AionUi', en: 'Asked to launch AionUi' },
    'modules.acp.openFail': { zh: '启动失败', en: 'Launch failed' },
    'modules.acp.copied': { zh: '✓ 已复制', en: '✓ Copied' },
    'modules.acp.copiedShort': { zh: '✓ 已复制', en: '✓ Copied' },
    'modules.acp.copyManual': { zh: '请手动复制下方 JSON', en: 'Copy the JSON below manually' },
    'modules.cloudcli.stopRemote': { zh: '同时停止 VPS 端 CloudCLI 释放内存', en: 'Also stop VPS CloudCLI to free memory' },
    'modules.cloudcli.dedupe': { zh: '清理 VPS 重复进程', en: 'Dedupe VPS processes' },
    'modules.cloudcli.dedupeDone': { zh: '清理完成', en: 'Cleanup done' },
    'modules.cloudcli.noRemote': { zh: '当前无活跃远端节点，已跳过。', en: 'No active remote node; skipped.' },
    'modules.cloudcli.tunnelChip': { zh: '隧道', en: 'Tunnel' },
    'acp.card.title': { zh: 'ACP / AionUi 协同入口', en: 'ACP / AionUi entry' },
    'acp.card.lead': { zh: '标准 ACP 隐身桥：隐私白名单挂载 + 一键接入 AionUi / Zed。', en: 'Standard ACP stealth bridge: privacy mounts + AionUi / Zed connect.' },
    'acp.badge.cc': { zh: '隐身沙箱桥 (cc-remote)', en: 'cc-remote bridge' },
    'acp.badge.ccShort': { zh: 'cc-remote 隐身桥', en: 'cc-remote bridge' },
    'acp.badge.aion': { zh: 'AionUi 客户端', en: 'AionUi client' },
    'acp.badge.mounts': { zh: '隐私白名单目录', en: 'Privacy allowlist dirs' },
    'home.modules.goto': { zh: '模块中心', en: 'Module center' },
    'home.modules.gotoPlain': { zh: '模块中心', en: 'Modules' },
    'home.modules.gotoShort': { zh: '模块中心', en: 'Module center' },
    'home.modules.comboLoading': { zh: '客户端组合：检测中…', en: 'Clients: checking…' },
    'home.modules.combo': { zh: '已启用客户端', en: 'Enabled clients' },
    'home.modules.comboEmpty': { zh: '暂无启用客户端', en: 'No clients enabled' },
    'home.access.aria': { zh: '接入方式', en: 'Access modes' },
    'home.cloud.lead': { zh: '浏览器完整 Web 会话 · 本地隧道按需直连。', en: 'Full browser Web sessions · on-demand local tunnel.' },
    'home.cloud.nodeLbl': { zh: '连接节点', en: 'Node' },
    'home.cloud.remoteLbl': { zh: '跨设备', en: 'Remote' },
  };
  Object.keys(I18N_KEYS).forEach(function (key) {
    var row = I18N_KEYS[key];
    if (!row || !row.zh || row.en == null || row.en === '') return;
    if (!Object.prototype.hasOwnProperty.call(DICT, row.zh)) DICT[row.zh] = row.en;
  });

  var ATTRS = ['title', 'aria-label', 'placeholder', 'data-tip', 'alt'];

  function normalizeLocale(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (s === 'en' || /^en([-_]|$)/i.test(s)) return 'en';
    if (s === 'zh-CN' || s === 'zh' || /^zh([-_]|$)/i.test(s)) return 'zh-CN';
    return 'zh-CN';
  }

  function readStored() {
    try {
      var v = global.localStorage && global.localStorage.getItem(LS_KEY);
      if (v) return normalizeLocale(v);
    } catch (_e) { /* ignore */ }
    return null;
  }

  function writeStored(loc) {
    try {
      if (global.localStorage) global.localStorage.setItem(LS_KEY, loc);
    } catch (_e) { /* ignore */ }
  }

  function postPrefs(loc) {
    try {
      if (typeof global.fetch !== 'function') return;
      global.fetch('/api/ui-prefs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: global.location && global.location.origin },
        body: JSON.stringify({ locale: loc }),
        credentials: 'same-origin',
        cache: 'no-store',
      }).catch(function () { /* ignore */ });
    } catch (_e) { /* ignore */ }
  }

  function t(zh, en) {
    if (locale === 'en') return (en != null && en !== '') ? String(en) : translateText(String(zh == null ? '' : zh));
    return String(zh == null ? '' : zh);
  }

  function tk(key) {
    var row = I18N_KEYS[key];
    if (!row) return String(key == null ? '' : key);
    return locale === 'en' ? String(row.en) : String(row.zh);
  }

  function translateText(text) {
    if (locale !== 'en') return text;
    var s = String(text == null ? '' : text);
    if (!s) return s;
    var trimmed = s.replace(/^\s+|\s+$/g, '');
    if (Object.prototype.hasOwnProperty.call(DICT, trimmed)) return DICT[trimmed];
    return translateLong(trimmed);
  }

  var sortedKeys = null;
  function phraseKeys() {
    if (!sortedKeys) {
      // Only allow phrase-level (>=4 char) substring replacement so 2-char verbs never corrupt longer sentences.
      sortedKeys = Object.keys(DICT).filter(function (k) { return k.length >= 8; })
        .sort(function (a, b) { return b.length - a.length; });
    }
    return sortedKeys;
  }

  function translatePatterns(s) {
    var m;
    if ((m = /^(\d+)\s*个项目\s*[·•]\s*(\d+)\s*子目录$/.exec(s))) {
      return m[1] + (m[1] === '1' ? ' project · ' : ' projects · ') + m[2] + (m[2] === '1' ? ' subdir' : ' subdirs');
    }
    if ((m = /^(\d+)\s*个项目$/.exec(s))) {
      return m[1] + (m[1] === '1' ? ' project' : ' projects');
    }
    if ((m = /^\(\+\s*(\d+)\s*关联子目录\)$/.exec(s))) {
      return '(+ ' + m[1] + (m[1] === '1' ? ' extra dir)' : ' extra dirs)');
    }
    if ((m = /^(\d+)\s*子目录$/.exec(s))) {
      return m[1] + (m[1] === '1' ? ' subdir' : ' subdirs');
    }
    if ((m = /^已归档\s*(\d+)\s*段对话$/.exec(s))) {
      return m[1] + ' chats archived';
    }
    if ((m = /^已同步\s+([0-9:]+)$/.exec(s))) {
      return 'Synced ' + m[1];
    }
    if ((m = /^(\d+)MB\s*可用\s*\/\s*Swap\s*(\d+)MB$/.exec(s))) {
      return m[1] + 'MB free / Swap ' + m[2] + 'MB';
    }
    if ((m = /^MCP\s*:(\d+)\s*就绪$/.exec(s))) {
      return 'MCP :' + m[1] + ' ready';
    }
    if ((m = /^已配置：(.+?)\s*·\s*点击右侧一键连通\s*VPS$/.exec(s))) {
      return 'Configured: ' + m[1] + ' · Click right to connect VPS';
    }
    if ((m = /^节点：已连接\s*·\s*(.+)$/.exec(s))) {
      return 'Node: connected · ' + m[1].replace(/Linux\s*节点/g, 'Linux node');
    }
    if ((m = /^(\d+)\s*天\s*(\d+)\s*小时后$/.exec(s))) {
      return 'in ' + m[1] + 'd ' + m[2] + 'h';
    }
    if ((m = /^(\d+)\s*小时\s*(\d+)\s*分钟后$/.exec(s))) {
      return 'in ' + m[1] + 'h ' + m[2] + 'm';
    }
    if ((m = /^(\d+)\s*分钟后$/.exec(s))) {
      return 'in ' + m[1] + 'm';
    }
    if ((m = /^已配置：(.+)$/.exec(s))) {
      return 'Configured: ' + m[1];
    }
    if ((m = /^发现\s*(\d+)\s*项可用更新/.exec(s))) {
      return 'Found ' + m[1] + ' updates available';
    }
    if ((m = /^(\d+)\s*个远端核心工具$/.exec(s))) {
      return m[1] + ' remote core tools';
    }
    if ((m = /^(\d+)\s*项上游安全规则$/.exec(s))) {
      return m[1] + ' upstream security rules';
    }
    if ((m = /^(\d+)\s*项自定义$/.exec(s))) {
      return m[1] + ' custom tools';
    }
    if ((m = /^本机根目录：(.+)$/.exec(s))) {
      return 'Local root: ' + m[1];
    }
    if ((m = /^会话：(.+)$/.exec(s))) {
      return 'Sessions: ' + m[1];
    }
    if ((m = /^状态：(.+)$/.exec(s))) {
      var st = m[1];
      if (Object.prototype.hasOwnProperty.call(DICT, st)) st = DICT[st];
      else if (Object.prototype.hasOwnProperty.call(DICT, '状态：' + st)) return DICT['状态：' + st];
      return 'Status: ' + st;
    }
    if ((m = /^当前：(.+)$/.exec(s))) {
      return 'Current: ' + m[1];
    }
    if ((m = /^就绪\s*\((\d+)\s*工具\)$/.exec(s))) {
      return 'Ready (' + m[1] + ' tools)';
    }
    if ((m = /^MCP\s*:(\d+)\s*就绪\s*\((\d+)\s*工具\)$/.exec(s))) {
      return 'MCP :' + m[1] + ' ready (' + m[2] + ' tools)';
    }
    if ((m = /^MCP\s*:(\d+)\s*在线$/.exec(s))) {
      return 'MCP :' + m[1] + ' online';
    }
    if ((m = /^MCP\s*:(\d+)\s*待启动$/.exec(s))) {
      return 'MCP :' + m[1] + ' pending start';
    }
    if ((m = /^(\d+)\s*工具$/.exec(s))) {
      return m[1] + ' tools';
    }
    if ((m = /^本机\s*OpenSSH\s*:(\d+)\s*运行中$/.exec(s))) {
      return 'OpenSSH :' + m[1] + ' running';
    }
    if ((m = /^本机\s*OpenSSH\s*:(\d+)\s*(?:未启动|未运行)$/.exec(s))) {
      return 'OpenSSH :' + m[1] + ' stopped';
    }
    if ((m = /^OpenSSH\s*:(\d+)\s*运行中$/.exec(s))) {
      return 'OpenSSH :' + m[1] + ' running';
    }
    if ((m = /^OpenSSH\s*:(\d+)\s*(?:未启动|未运行)$/.exec(s))) {
      return 'OpenSSH :' + m[1] + ' stopped';
    }
    if ((m = /^主目录\s*\((.+)\)$/.exec(s))) {
      var md = m[1];
      if (Object.prototype.hasOwnProperty.call(DICT, md)) md = DICT[md];
      return 'Main dir (' + md + ')';
    }
    if ((m = /^Blender\s+(已就绪|未配置|路径异常|路径不存在)$/.exec(s))) {
      return 'Blender ' + (DICT[m[1]] || m[1]);
    }
    if ((m = /^Godot\s+(已就绪|未配置|路径异常|路径不存在)$/.exec(s))) {
      return 'Godot ' + (DICT[m[1]] || m[1]);
    }
    if ((m = /^映射至\s*(.+?)\s*[（(]已建立\s*(\d+)\s*个[)）]$/.exec(s))) {
      return 'Mapped to ' + m[1] + ' (created ' + m[2] + ')';
    }
    if ((m = /^映射至\s*(.+?)\s*[（(]created\s*(\d+)\s*个[)）]$/i.exec(s))) {
      return 'Mapped to ' + m[1] + ' (created ' + m[2] + ')';
    }
    if ((m = /^(\d+)\s*个工作区$/.exec(s))) {
      return m[1] + (m[1] === '1' ? ' workspace' : ' workspaces');
    }
    if ((m = /^(\d+)\s*个$/.exec(s))) {
      return m[1];
    }
    if ((m = /^已装：(.+)$/.exec(s))) {
      return 'Installed: ' + m[1];
    }
    if ((m = /^最新：(.+)$/.exec(s))) {
      return 'Latest: ' + m[1];
    }
    if ((m = /^运行路径模式：(.+)$/.exec(s))) {
      return 'Path mode: ' + m[1];
    }
    if ((m = /^发布\s+(\S+)\s*[·•]\s*npm\s+(\S+)$/.exec(s))) {
      return 'Release ' + m[1] + ' · npm ' + m[2];
    }
    if ((m = /^用户系统代理已开启：(\S+)$/.exec(s))) {
      return 'User system proxy on: ' + m[1];
    }
    if ((m = /^用户系统代理已开启$/.exec(s))) {
      return 'User system proxy on';
    }
    if ((m = /^已设置自动配置脚本\(PAC\)：(.+)$/.exec(s))) {
      return 'PAC set: ' + m[1];
    }
    if ((m = /^检测到可能相关的代理\/VPN 进程\s*(\d+)\s*个（急救不会自动结束它们）$/.exec(s))) {
      return 'Detected ' + m[1] + ' related proxy/VPN process(es) (Rescue will not stop them)';
    }
    if ((m = /^平台：(\S+)$/.exec(s))) {
      return 'Platform: ' + m[1];
    }
    if ((m = /^时间：(\S+)$/.exec(s))) {
      return 'Time: ' + m[1];
    }
    if ((m = /^相关进程（只读）：(.+)$/.exec(s))) {
      return 'Related processes (read-only): ' + m[1];
    }
    if ((m = /^PAC：(.+)$/.exec(s))) {
      var pac = m[1];
      if (Object.prototype.hasOwnProperty.call(DICT, pac)) pac = DICT[pac];
      else if (Object.prototype.hasOwnProperty.call(DICT, 'PAC：' + pac)) return DICT['PAC：' + pac];
      return 'PAC: ' + pac;
    }
    if ((m = /^用户系统代理：(.+)$/.exec(s))) {
      var up = m[1];
      if (Object.prototype.hasOwnProperty.call(DICT, '用户系统代理：' + up)) return DICT['用户系统代理：' + up];
      if (Object.prototype.hasOwnProperty.call(DICT, up)) up = DICT[up];
      return 'User system proxy: ' + up;
    }
    if ((m = /^WinHTTP：(.+)$/.exec(s))) {
      var wh = m[1];
      if (Object.prototype.hasOwnProperty.call(DICT, 'WinHTTP：' + wh)) return DICT['WinHTTP：' + wh];
      if (Object.prototype.hasOwnProperty.call(DICT, wh)) wh = DICT[wh];
      return 'WinHTTP: ' + wh;
    }
    if ((m = /^已归档\s*(\d+)\s*段对话$/.exec(s))) {
      return m[1] + ' chats archived';
    }
    if ((m = /^CloudCLI：(.+)$/.exec(s))) {
      var rest = m[1];
      if (Object.prototype.hasOwnProperty.call(DICT, rest)) rest = DICT[rest];
      else if (Object.prototype.hasOwnProperty.call(DICT, 'CloudCLI：' + rest)) return DICT['CloudCLI：' + rest];
      return 'CloudCLI: ' + rest;
    }
    return null;
  }

  function translateLong(mid) {
    var next = mid.split('通配台').join('ClaudeBridge').split('云桥台').join('ClaudeBridge');
    if (Object.prototype.hasOwnProperty.call(DICT, next)) return DICT[next];
    var pat = translatePatterns(next);
    if (pat) return pat;
    next = next
      .replace(/\(\+\s*(\d+)\s*关联子目录\)/g, function (_, n) {
        return '(+ ' + n + (n === '1' ? ' extra dir)' : ' extra dirs)');
      })
      .replace(/隔离浏览器就绪：([^·]+?)\s*·\s*全程走\s*VPS\s*出口/g, 'Safe browser ready: $1 · via VPS egress')
      .replace(/隔离隧道运行中\s*·\s*SOCKS5\s*127\.0\.0\.1:(\d+)\s*·\s*用完可点「关闭隔离隧道」/g, 'Isolated tunnel active · SOCKS5 127.0.0.1:$1 · click "Stop isolation tunnel" when done')
      .replace(/(?:Resets in:\s*|重\s*置：\s*)(\d+)\s*天\s*(\d+)\s*小时后/g, 'Resets in: $1d $2h')
      .replace(/(?:Resets in:\s*|重\s*置：\s*)(\d+)\s*小时\s*(\d+)\s*分钟后/g, 'Resets in: $1h $2m')
      .replace(/(?:Resets in:\s*|重\s*置：\s*)(\d+)\s*分钟后/g, 'Resets in: $1m')
      .replace(/(\d+)\s*天\s*(\d+)\s*小时后/g, 'in $1d $2h')
      .replace(/(\d+)\s*小时\s*(\d+)\s*分钟后/g, 'in $1h $2m')
      .replace(/(\d+)\s*分钟后/g, 'in $1m')
      .replace(/即将重置/g, 'soon')
      .replace(/(\d+)\s*个项目\s*[·•]\s*(\d+)\s*子目录/g, function (_, a, b) {
        return a + (a === '1' ? ' project · ' : ' projects · ') + b + (b === '1' ? ' subdir' : ' subdirs');
      })
      .replace(/(\d+)\s*个项目/g, function (_, n) {
        return n + (n === '1' ? ' project' : ' projects');
      })
      .replace(/(\d+)\s*项可更新/g, '$1 updatable')
      .replace(/(\d+)\s*个参考仓库有更新/g, '$1 reference repos have updates')
      .replace(/(\d+)MB\s*可用\s*\/\s*Swap\s*(\d+)MB/g, '$1MB free / Swap $2MB')
      .replace(/已启用\s*·\s*PID\s*(\d+)/g, 'Enabled · PID $1')
      .replace(/外部运行中\s*·\s*PID\s*(\d+)/g, 'External running · PID $1')
      .replace(/MCP\s*:(\d+)\s*就绪\s*\((\d+)\s*工具\)/g, 'MCP :$1 ready ($2 tools)')
      .replace(/MCP\s*:(\d+)\s*在线/g, 'MCP :$1 online')
      .replace(/(\d+)\s*工具/g, '$1 tools')
      .replace(/本机\s*OpenSSH\s*:(\d+)\s*运行中/g, 'OpenSSH :$1 running')
      .replace(/本机\s*OpenSSH\s*:(\d+)\s*(?:未启动|未运行)/g, 'OpenSSH :$1 stopped')
      .replace(/OpenSSH\s*:(\d+)\s*运行中/g, 'OpenSSH :$1 running')
      .replace(/OpenSSH\s*:(\d+)\s*(?:未启动|未运行)/g, 'OpenSSH :$1 stopped')
      .replace(/主目录\s*\(([^)]+)\)/g, function (_, name) {
        return 'Main dir (' + (Object.prototype.hasOwnProperty.call(DICT, name) ? DICT[name] : name) + ')';
      })
      .replace(/关联子目录/g, 'Linked subdirs')
      .replace(/Blender\s+已就绪/g, 'Blender ready')
      .replace(/Blender\s+未配置/g, 'Blender not set')
      .replace(/Godot\s+已就绪/g, 'Godot ready')
      .replace(/Godot\s+未配置/g, 'Godot not set')
      .replace(/映射至\s*(.+?)\s*[（(](?:已建(?:立)?|created)\s*(\d+)\s*个[)）]/gi, 'Mapped to $1 (created $2)')
      .replace(/当前配置[:：]\s*/g, 'Current config: ')
      .replace(/·\s*反向端口\s*:(\d+)/g, '· reverse port :$1')
      .replace(/·\s*别名\s*(\S+)/g, '· alias $1')
      .replace(/(\d+)\s*个工作区/g, function (_, n) {
        return n + (n === '1' ? ' workspace' : ' workspaces');
      })
      .replace(/已装：/g, 'Installed: ')
      .replace(/最新：/g, 'Latest: ')
      .replace(/运行路径模式：/g, 'Path mode: ')
      .replace(/发布\s+(\S+)\s*[·•]\s*npm\s+(\S+)/g, 'Release $1 · npm $2')
      .replace(/用户系统代理已开启：(\S+)/g, 'User system proxy on: $1')
      .replace(/检测到可能相关的代理\/VPN 进程\s*(\d+)\s*个（急救不会自动结束它们）/g, 'Detected $1 related proxy/VPN process(es) (Rescue will not stop them)')
      .replace(/平台：(\S+)/g, 'Platform: $1')
      .replace(/时间：(\S+)/g, 'Time: $1')
      .replace(/相关进程（只读）：/g, 'Related processes (read-only): ')
      .replace(/原始：/g, 'Raw: ')
      .replace(/当前的 WinHTTP 代理服务器设置[:：]/g, 'Current WinHTTP proxy settings:')
      .replace(/直接访问\(没有代理服务器\)。/g, 'Direct access (no proxy server).')
      .replace(/直接访问（没有代理服务器）。/g, 'Direct access (no proxy server).')
      .replace(/已启用\s*·\s*:(\d+)/g, 'Enabled · :$1')
      .replace(/PAC[:：]\s*[（(]空[)）]/g, 'PAC: (empty)')
      .replace(/（空）/g, '(empty)')
      .replace(/^PAC：/g, 'PAC: ')
      .replace(/VPS\s*版本采样/g, 'VPS version sample ')
      .replace(/上次检查\s*([^·]+?)\s*·\s*上次同步\s*(.+)/g, 'Last checked $1 · Last synced $2');
    if (!/[\u4e00-\u9fff]/.test(next)) return next;
    var keys = phraseKeys();
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (next.indexOf(k) >= 0) next = next.split(k).join(DICT[k]);
    }
    next = next
      .replace(/本机Monitor/g, 'Local Monitor')
      .replace(/本机Network Rescue/g, 'Local Network Rescue')
      .replace(/检测状态Loading…/g, 'Checking status…')
      .replace(/打开Setup Wizard/g, 'Open Setup Wizard')
      .replace(/Remote Maintain与高风险预演/g, 'Remote Maintain & high-risk rehearsal')
      .replace(/本机环境监测/g, 'Local Monitor')
      .replace(/本机网络急救/g, 'Local Network Rescue');
    return next.replace(/Linux\s*节点/g, 'Linux node');
  }

  function applyTextNode(tn) {
    if (!tn || tn.nodeType !== 3) return;
    var parent = tn.parentNode;
    if (!parent || parent.closest && parent.closest('script,style,code,pre,textarea,[data-i18n-skip]')) return;
    var cur = tn.nodeValue;
    if (cur == null) return;
    // Page scripts may rewrite text after we cached it: treat the new value as fresh source.
    if (tn.__taktI18nSrc == null || cur !== tn.__taktI18nOut) tn.__taktI18nSrc = cur;
    var src = tn.__taktI18nSrc;
    var srcTrim = src.replace(/^\s+|\s+$/g, '');
    var out;
    if (!srcTrim || locale === 'zh-CN') {
      out = src;
    } else {
      var lead = src.match(/^\s*/)[0];
      var trail = src.match(/\s*$/)[0];
      out = lead + (Object.prototype.hasOwnProperty.call(DICT, srcTrim) ? DICT[srcTrim] : translateLong(srcTrim)) + trail;
    }
    tn.__taktI18nOut = out;
    if (cur !== out) tn.nodeValue = out;
  }

  function applyKeyedText(el) {
    if (!el.hasAttribute || !el.hasAttribute('data-i18n')) return false;
    var row = I18N_KEYS[el.getAttribute('data-i18n') || ''];
    if (!row) return false;
    var textNode = null;
    for (var c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 1) return false;
      if (c.nodeType === 3 && textNode == null) textNode = c;
    }
    var text = locale === 'en' ? String(row.en) : String(row.zh);
    if (!textNode) {
      if (!el.ownerDocument) return false;
      textNode = el.ownerDocument.createTextNode(text);
      el.appendChild(textNode);
    }
    textNode.__taktI18nSrc = String(row.zh);
    textNode.__taktI18nOut = text;
    if (textNode.nodeValue !== text) textNode.nodeValue = text;
    return true;
  }

  function applyElement(el) {
    if (!el || el.nodeType !== 1) return;
    var tag = (el.tagName || '').toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA') return;
    if (el.hasAttribute('data-i18n-skip')) return;

    for (var i = 0; i < ATTRS.length; i++) {
      var a = ATTRS[i];
      if (!el.hasAttribute(a)) continue;
      var cur = el.getAttribute(a);
      var outKey = 'data-i18n-out-' + a;
      var srcKey = 'data-i18n-src-' + a;
      if (!el.hasAttribute(srcKey) || cur !== el.getAttribute(outKey)) el.setAttribute(srcKey, cur);
      var src = el.getAttribute(srcKey);
      var val = locale === 'en' ? translateText(src) : src;
      el.setAttribute(outKey, val);
      if (cur !== val) el.setAttribute(a, val);
    }

    if (applyKeyedText(el)) return;

    var child = el.firstChild;
    while (child) {
      var next = child.nextSibling;
      if (child.nodeType === 3) applyTextNode(child);
      else if (child.nodeType === 1) applyElement(child);
      child = next;
    }
  }

  function applyTitle() {
    var doc = global.document;
    if (!doc) return;
    if (!doc.documentElement.getAttribute('data-i18n-src-title')) {
      doc.documentElement.setAttribute('data-i18n-src-title', doc.title || '');
    }
    var src = doc.documentElement.getAttribute('data-i18n-src-title') || '';
    doc.title = locale === 'en' ? translateText(src) : src;
    try { doc.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'; } catch (_e) { /* ignore */ }
    try {
      doc.documentElement.setAttribute('data-locale', locale);
      if (doc.body) doc.body.setAttribute('data-locale', locale);
    } catch (_e2) { /* ignore */ }
  }

  var observer = null;
  var pendingTimer = 0;
  function scheduleApply() {
    if (pendingTimer) return;
    pendingTimer = global.setTimeout(function () {
      pendingTimer = 0;
      if (locale === 'en') apply();
    }, 60);
  }
  function syncObserver() {
    var doc = global.document;
    if (!doc || !doc.body || typeof global.MutationObserver !== 'function') return;
    if (locale === 'en' && !observer) {
      observer = new global.MutationObserver(scheduleApply);
      observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
    } else if (locale !== 'en' && observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function apply() {
    var doc = global.document;
    if (!doc || !doc.body) return;
    applyTitle();
    applyElement(doc.body);
    applied = true;
    syncObserver();
    // Compact EN footer on home 1100×760
    try {
      if (doc.body.classList.contains('takt-dashboard')) {
        doc.body.classList.toggle('takt-locale-en', locale === 'en');
      }
    } catch (_e) { /* ignore */ }
  }

  function notify() {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](locale); } catch (_e) { /* ignore */ }
    }
    try {
      global.dispatchEvent(new CustomEvent('takt:locale-change', { detail: { locale: locale } }));
    } catch (_e2) { /* ignore */ }
  }

  function setLocale(next, opts) {
    var loc = normalizeLocale(next);
    if (!ALLOWED[loc]) loc = 'zh-CN';
    var prev = locale;
    if (loc === prev && !(opts && opts.force)) return locale;
    locale = loc;
    writeStored(loc);
    if (!(opts && opts.skipPost)) postPrefs(loc);
    apply();
    if (prev !== loc && !(opts && opts.silent)) notify();
    return locale;
  }

  function getLocale() { return locale; }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
    return function off() {
      listeners = listeners.filter(function (x) { return x !== fn; });
    };
  }

  function bootFromPrefs() {
    var stored = readStored();
    if (stored) {
      locale = stored;
      return;
    }
    try {
      if (typeof global.fetch !== 'function') return;
      global.fetch('/api/ui-prefs', { credentials: 'same-origin', cache: 'no-store', headers: { Origin: global.location && global.location.origin } })
        .then(function (r) { return r.json().catch(function () { return null; }); })
        .then(function (j) {
          var loc = normalizeLocale((j && (j.locale || (j.prefs && j.prefs.locale))) || 'zh-CN');
          if (loc && loc !== locale) setLocale(loc, { skipPost: true, silent: false });
          else { locale = loc; writeStored(loc); apply(); }
        })
        .catch(function () { /* ignore */ });
    } catch (_e) { /* ignore */ }
  }

  locale = readStored() || 'zh-CN';

  var api = {
    __ready: true,
    getLocale: getLocale,
    setLocale: setLocale,
    normalizeLocale: normalizeLocale,
    t: t,
    tk: tk,
    keys: I18N_KEYS,
    apply: apply,
    onChange: onChange,
    dict: DICT,
  };

  global.TaktI18n = api;
  global.taktSetLocale = function (loc) { return setLocale(loc); };

  global.addEventListener('takt-locale', function (ev) {
    var loc = ev && ev.detail && ev.detail.locale;
    if (loc) setLocale(loc, { skipPost: true });
  });

  function readyApply() {
    apply();
    bootFromPrefs();
  }
  if (global.document && global.document.body) readyApply();
  else if (global.document) global.document.addEventListener('DOMContentLoaded', readyApply);
})(typeof window !== 'undefined' ? window : this);
