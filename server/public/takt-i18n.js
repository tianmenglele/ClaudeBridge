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
    '能力与工具 · TAKT': 'Tools · TAKT',
    '云桥台 · 工作台（DockTerm 兜底）': 'ClaudeBridge · Workbench (DockTerm fallback)',
    '通配台 · 工作台（DockTerm 兜底）': 'ClaudeBridge · Workbench (DockTerm fallback)',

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
    '状态：仅本机回环（127.0.0.1）· 默认关闭': 'Status: loopback only (127.0.0.1) · off by default',
    '防风控与隐私（始终有效）': 'Anti-ban & privacy (always on)',
    'Claude 出口与隐私防火墙仍在 VPS 与受控 MCP 运行，不会泄漏本机系统信息 / 公网 IP / 真实时区。跨设备只是把本机 CloudCLI 网页代理开给可信内网，不改变防风控路径。': 'Claude egress and privacy firewall still run on the VPS / MCP; local system info / public IP / real timezone stay hidden. Cross-device only exposes the local CloudCLI proxy to a trusted LAN.',
    '使用前必读': 'Read before enabling',
    '主控电脑需保持云桥台运行且不休眠；务必为 CloudCLI 设置强登录密码；切勿在公共 Wi-Fi 开放；用完请随手关闭跨设备访问。': 'Keep ClaudeBridge running and awake on the host PC; set a strong CloudCLI password; never enable on public Wi-Fi; turn cross-device off when done.',
    '主控电脑需保持通配台运行且不休眠；务必为 CloudCLI 设置强登录密码；切勿在公共 Wi-Fi 开放；用完请随手关闭跨设备访问。': 'Keep ClaudeBridge running and awake on the host PC; set a strong CloudCLI password; never enable on public Wi-Fi; turn cross-device off when done.',
    '我已阅读上述安全与防风控提示，确认仅在可信内网 / Tailscale 中短时开放。': 'I read the safety notes and will only enable briefly on a trusted LAN / Tailscale.',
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
  };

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

  function translateText(text) {
    if (locale !== 'en') return text;
    var s = String(text == null ? '' : text);
    if (!s) return s;
    var trimmed = s.replace(/^\s+|\s+$/g, '');
    if (DICT[trimmed]) return DICT[trimmed];
    return translateLong(trimmed);
  }

  var sortedKeys = null;
  function phraseKeys() {
    if (!sortedKeys) {
      // Only allow phrase-level (>=4 char) substring replacement so 2-char verbs never corrupt longer sentences.
      sortedKeys = Object.keys(DICT).filter(function (k) { return k.length >= 4; })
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
    return null;
  }

  function translateLong(mid) {
    var next = mid.split('通配台').join('ClaudeBridge').split('云桥台').join('ClaudeBridge');
    if (DICT[next]) return DICT[next];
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
      .replace(/即将重置/g, 'soon');
    if (!/[\u4e00-\u9fff]/.test(next)) return next;
    var keys = phraseKeys();
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (next.indexOf(k) >= 0) next = next.split(k).join(DICT[k]);
    }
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
      out = lead + (DICT[srcTrim] || translateLong(srcTrim)) + trail;
    }
    tn.__taktI18nOut = out;
    if (cur !== out) tn.nodeValue = out;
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
