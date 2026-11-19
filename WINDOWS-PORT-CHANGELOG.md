# Windows port + V9 changelog (local)

Backup: `_backup_windows_port_20261109-162307/`

## 2026-11-17 savepw1 — 连接草稿保留 + 密码可选落盘

- 地址/端口/用户名/登录方式自动保存；软复位不再清空连接草稿
- 新增「记住密码（落盘）」勾选：勾选后 AES 加密写入本机；不勾选仍仅内存
- 版本 LAYOUT-20261117-savepw1

## 2026-11-17 chats1 — Claude 对话直接读写本机

- 本机 `$TAKT_HOME/claude-chats/<nodeId>` + 环回 SFTP；SSH `-R` 到 VPS 后 sshfs 挂载 `~/.claude/projects`
- 设置页可挂载/卸载/看状态；侧边栏合并扫描本机对话
- 工作台「去配置 VPS」带 `need=connect`，无可用节点时不进完成页
- 版本 LAYOUT-20261117-chats1

## 2026-11-13 wv1 — WebView2 0x80070002

- 根因：残缺的 `WebView2Runtime\`（仅有启动器）被优先选用 → CreateAsync 找不到文件
- 构建改为同步完整 Fixed Version；选择路径要求 `resources.pak` + `Locales`
- Fixed 失败时回退系统 Edge WebView2 Runtime

## 2026-11-13 up1 — 上游 GitHub 更新检测与规则同步

- 「能力」页可检查 Claude-Guardian / claudecodeui / safe-code 是否有新提交
- 「同步规则」只更新本机 `~/.takt-ai/upstream` 实践摘要，不嵌入 AGPL/GPL 源码
- API：`/api/upstream`、`/api/upstream/check`、`/api/upstream/sync`
- 版本 LAYOUT-20261113-up1

## 2026-11-13 save2 — 自动保存静默无闪

- 去掉「已自动保存」提示与状态行，后台写入不重绘表单
- 版本 LAYOUT-20261113-save2

## 2026-11-13 save1 — 设置改完即保存

- 路线/偏好勾选与下拉自动写入向导状态
- 连接草稿（地址/账号/方式/私钥路径等）自动保存；密码仍只留会话内存
- 版本 LAYOUT-20261113-save1

## 2026-11-13 merge1 — 强关联区块合并单框

- 连接：登录方式+服务器账号合并为一框；路线：Claude位置+项目源合并为一框
- 框内用小标题区分，不再拆成两个大色块
- 版本 LAYOUT-20261113-merge1

## 2026-11-13 uxfix1 — 相关放一块 + 软门可跳过

- 连接：私钥/config/agent 凭证与登录方式同区显示，不再藏折叠
- 指纹：命令与扫描结果并排；预检可跳过
- 授权：登录/状态命令与验证区放一起
- 版本 LAYOUT-20261113-uxfix1

## 2026-11-13 pw1 — 密码框放到用户名下方

- SSH 密码输入挪到「连接参数」用户名下方，选密码方式时高亮显示
- 版本 LAYOUT-20261113-pw1

## 2026-11-13 fpskip1 — 指纹核对可跳过

- 指纹步增加「跳过核对，继续」：跳过人工对照，仍写入本机扫描主机钥后进入预检
- 版本 LAYOUT-20261113-fpskip1

## 2026-11-13 fp1 — 指纹按算法对照

- 说明：多算法指纹彼此不同属正常；按算法名对照，不要按行号
- keyscan 固定 `-t rsa,ecdsa,ed25519`；控制台多出的 DSA 可忽略
- 指纹列表稳定排序并补全算法标签；版本 LAYOUT-20261113-fp1

## 2026-11-12 start1 — 偏好勾选左对齐 · 开始/继续分流

- 修复偏好勾选被全局 input 拉满宽而漂到中间；勾选与文案左对齐紧挨
- 「开始配置」带 fresh=1，软重置后从第 1 步重走；「继续上次」从上次 stage 接着走
- 版本 LAYOUT-20261112-start1

## 2026-11-12 left1 — 配置流向导左对齐

- 配置流程内容区取消水平/垂直居中，改为顶对齐 + 左对齐
- 路线步「Claude 跑在哪里 / 项目文件放哪」统一为分节标题 + 分割线
- 版本 LAYOUT-20261112-left1

## 2026-11-12 sec-div — 分节标题层级 · 分割线

- 连接步「连接参数 / 登录方式」升级为一级分节标题（白字 + 序号），与字段蓝标签拉开层级
- 分节之间加底部分割线；标题下加细线；路线页区块同样处理

## 2026-11-12 polish2 — 向导居中 · 参数名更亮 · 卡片加实

- 向导内容区水平居中；路线/完成短页再垂直居中，减轻头重脚轻
- 路线卡/选项卡加内边距与字阶；字段标签统一蓝色高亮；hint 再压暗
- 开始页按钮比例更稳；版本 LAYOUT-20261112-polish2

## 2026-11-12 type-center — 开始页居中 · 主次字色

- 开始页恢复上下左右居中；卡片宽度回到阅读舒适区
- 全页字色分层：标题/参数名偏亮，说明与提示用 muted/hint，避免一片白
- 向导字段标签加粗用 `--label`；hint/placeholder/脚注用 `--hint`

## 2026-11-12 ui-density2 — 再过一遍密度与铺满

- 开始页：顶对齐；开始/继续横排；卡片加宽、减内边距，去掉大块居中空洞
- 向导：路线/项目源/登录方式选项铺满卡片宽；连接字段铺满左栏；标题与 cue 再收一档
- 监测/急救/能力/设置：壳宽略增、panel/hero 减空白；监测 idle 改左对齐避免空心居中

## 2026-11-12 ui-density — 全页密度收紧

- 向导：标题/提示/卡片/输入/按钮统一减 padding；输入与选项卡限宽，避免横向拉空
- 开始/监测/急救/能力/设置：同样收紧留白与 max-width

## 2026-11-12 welcome-compact — 开始页精简 · 选项卡去圆点

- 开始页只留工作说明 + 开始/继续；路线改在配置向导选
- 路线/项目源卡片隐藏 radio 圆点，靠描边表示选中；收紧内边距
- 「项目文件放哪」始终展示，不再折进偏好

## 2026-11-12 split-boxes — 参数与检测分框

- 连接步：填写参数独立卡片；本机检查另成可折叠卡片（默认只显示简略摘要）

## 2026-11-12 connect-side — 本机检查右栏 · 窗口按钮顺序

- 连接步：参数在左，本机 OpenSSH 检查放到右侧空白（窄屏改底部）
- 标题栏按钮改为 最小化 · 最大化 · 关闭（关闭在最右）；E2E 断言顺序

## 2026-11-12 step-ui — 向导仅显示当前步 · 排版收紧

- `showStep`：非当前 `.panel` 加 `hidden` + `aria-hidden`，切步后 `scrollTop=0`
- CSS：`.stepbody > .panel` 强制一页一步；去掉 `.easy` 嵌套色块冲突；底部按钮取消 sticky 遮挡
- 各步说明改短句；偏好默认折叠；壳导航优先识别 `wizard`
- 补 `/wizard-auth-status.js` 静态路由；确认路线后显式 `showStep` 切面板

## 2026-11-12 brand-ui3 — 通配台 · 品牌不挡 · 深抛光

- 显示名改为「通配台」；标题栏按钮独立右栏，标题不再被覆盖
- 侧栏品牌区加高 + 徽标/品名/标语分行，避免左上角名字被裁切
- 导航字号与间距再收一版

## 2026-11-12 shell-nav-split — 配置上 / 功能下 · 不遮挡

- 左侧栏上：配置步骤（开始、配置向导）；下：独立功能（监测/急救/工作台/能力/设置/刷新/更多）
- 壳内隐藏向导页内 `.rail`，改用顶部进度条，避免双左侧栏挤占内容

## 2026-11-12 fix-welcome-msg — 开始配置报错

- 欢迎页 `postMessage` 误传 JS 对象，`TryGetWebMessageAsString` 抛出 Value does not fall within the expected range
- 改为 `JSON.stringify` + `location.assign`；宿主兼容对象消息并处理 `welcome-start` / `welcome-continue`（直跳向导，不做兼容探测抢导航）
- E2E `welcome-start-click` 已验：对象消息不报错，点击进入 `wizard.html?route=vps`

## 2026-11-12 shell-ui2 — 加色加样式

- 壳层：品牌渐变底 + 蓝色底线；步骤/系统分区用蓝/琥珀标题色；选中项高亮条 + 描边
- 离线页：对角氛围光、kicker、更大主按钮；状态栏按运行态变绿/琥珀/灰
- 欢迎/监测/急救/能力/设置：径向氛围、卡片描边高光、主按钮渐变阴影

## 2026-11-12 shell-ui1 — 统一简约质感

- 对齐常见侧栏桌面软件：扁平导航、无逐项描边、选中软底 + 左侧色条
- UiTheme 色板收敛；欢迎/监测/急救/能力/设置/向导统一冷中性色，去掉重渐变与重阴影
- 步骤 / 系统分区用字阶与分隔线区分；离线主按钮圆角扁平

## 2026-11-12 shell-side2 — 区域/按钮明显区分 + 无遮挡

- 品牌区 / 步骤区 / 系统区底色分区；步骤按钮描边块，系统按钮更淡
- 状态条移到窗口底栏，不再压住「更多」；离线遮罩改为纵向堆叠，去掉绝对定位
- 内容区与侧栏用竖线分隔；选中项强调色边框

## 2026-11-12 shell-side — 左右栏导航（步骤上 / 系统下）

- 原生左侧栏：配置步骤 1开始→2向导→3监测→4急救→5工作台→6能力；下方隔开「系统」：设置 / 刷新 / 更多
- 右侧 WebView 只显示当前功能页；页内不再重复同功能跳转按钮
- E2E：`taktSidebar` + `taktBody` 左右布局断言

## 2026-11-12 shell4 — 顶栏功能入口全部可见

- 工具栏改为「导航一行 + 状态一行」，避免长状态把监测/急救/能力/工作台挤没
- E2E 校验各导航项 Bounds 未裁切

## 2026-11-12 shell3 — 同功能按钮不重复

- 欢迎页去掉「本机监测 / 网络急救 / 工作台」二级跳转（与顶栏重复）
- 监测/急救/设置/向导路线步去掉同类跳转按钮；急救「重新检查」留在本页操作区
- 向导完成改为「完成配置」，不再放第二个「返回工作台」

## 2026-11-12 shell2 — 去掉双导航 + 顶栏选中态

- 壳内注入 `body.takt-shell` + `takt-shell.css`：隐藏页面 HTML 顶栏链接（向导/工作台保留取消与状态）
- 工具条按当前页勾选高亮；「更多」增加设置
- CloudCLI 区块改为默认折叠的可选说明
- `TAKT-Windows-layout.exe` 固定自包含单文件发布（避免双击弹出需安装 .NET Desktop Runtime）
- 服务端补 `/takt-shell.css` 路由；壳内另注入内联样式，旧进程未重启也能藏双导航

## 2026-11-12 shell-nav1 — 软件顶栏原生导航（不要当网页用）

- WinForms 工具条增加：开始 / 配置向导 / 监测 / 急救 / 能力 / 工作台（窗口内 WebView 切换，不优先外开浏览器）
- 「用系统浏览器打开」降为「更多 → 高级」
- 欢迎/能力页文案改为强调本软件窗口

## 2026-11-11 caps1 — 按路线接入 CloudCLI / 中文 / 时区（对照三方工具）

- 对照 claudecodeui（AGPL 外链）、safe-code（MIT 思路）、FAswitch（只读本机代理感知，不搬账号钩子）
- `env-capabilities.js` + `/tools.html` + `GET /api/capabilities`：按 local/vm/vps 显隐本机/远程能力
- 远程可选：`zh_locale`、`timezone_set`、`cloudcli_stack`（清单执行 + SSH 隧道说明）
- 向导路线步：本机 CloudCLI 勾选 vs 远程进阶选项；能力摘要随路线切换
- 文档：`docs/zh-CN/ROUTE-CAPABILITIES.md`

## 2026-11-11 monitor1 — 独立监测页 + UI 分区强调色

- 监测从急救拆出：`/monitor.html`；默认不扫描，点「一键监测」后出结果/方案；单项修复 + 一键修复
- `server/env-monitor.js` + `GET /api/monitor/inspect` + `POST /api/monitor/repair`（自动：代理/WinHTTP/DNS；引导：安全中心/网卡/VPN）
- 急救只保留代理急救；欢迎/向导/设置/工作台导航增加「监测」；欢迎主按钮与选中态强化配色

## 2026-11-11 security1 — 安全软件与网卡只读监测（对齐 cc-hahaeasy 1.0.13）

- 对照 `D:\NX\CC环境搭建\cc-hahaeasy-1.0.13`（innounp 解包 + 二进制串）：daemon 用 `root/SecurityCenter2 AntivirusProduct`、第三方 `NetAdapterBinding`、OS/架构只读探测
- 新增 `server/env-security.js`：只读评估 + 问题对应处理建议（不关杀软、不加白、不改绑定）
- API：`GET /api/security/inspect`（底层仍保留）
- 分析笔记：`D:\NX\work\cc-hahaeasy-1.0.13-rea\AV-MONITOR-NOTE.md`

## 2026-11-11 — 环境配置保活增强（参考 Claude-Guardian 实践，未嵌入 GPL 脚本）

- 新增 `server/env-liveness.js`：内存/swap/earlyoom/BBR/ufw/OOM 只读评估与 B 档可选安装脚本
- 向导预检扩展字段；变更清单支持 A/B/C 档与 `POST /api/wizard/plan-options`
- 可执行：git / swapfile / earlyoom；C 档防火墙与 BBR 持久改动仅说明
- 验证证据增加 `envHealth`（非完成硬门禁）
- UI：保活卡片、可选项勾选、档位列；文档 `docs/zh-CN/ENV-CONFIG.md`
- 测试：`tests/wizard-env-liveness.js` + 既有 mock/negative/verify/auth 通过；`realVpsAcceptance: false`

## 2026-11-11 env2 — 出口 / noVNC / 临时 BBR / 防火墙预演

- 新增 `server/env-desktop.js`：noVNC 安装脚本（仅 loopback）、临时 BBR、防火墙预演、SSH 转发提示
- 预检：`EGRESS_IP` / `BBR_AVAIL` / `HAS_NOVNC`
- 可选项：`novnc_stack`、`bbr_temp`；验证增加 `egressIp`、`novncAccess`
- API：`POST /api/wizard/firewall-preview`（永不 autoExecute）
- 测试：`tests/wizard-env-desktop.js`

## 2026-11-11 route1 — 本机 / 虚拟机 / VPS 路线自选

- 新增 `server/env-routes.js`：三条并列路线 + 偏好归一 + 步骤表
- 向导首步「选择运行路线」；本机跳过 SSH/指纹；换路线清空连接草稿
- API：`GET /api/wizard/routes`、`POST /api/wizard/set-route`；本机 `runLocalPreflight`
- UI：`LAYOUT-20261111-route1`；提示文案随路线变化
- 测试：`tests/wizard-routes.js`

## 2026-11-11 rescue1 — 本机网络急救

- 新增 `server/env-rescue.js`：检查用户代理/PAC/WinHTTP/冲突进程；确认后清理（先快照）
- 页面 `/rescue.html`；顶栏「急救」入口；API `/api/rescue/inspect`、`/api/rescue/apply`
- 不杀第三方代理进程、不改防火墙/sshd
- 测试：`tests/wizard-env-rescue.js`；UI `LAYOUT-20261111-rescue1`

## 2026-11-11 nocurl1 — 消除健康检查 Terminal 闪窗

- MCP 看门狗 / Syncthing / EasyEDA 本机探活改为进程内 `httpRequest`，不再 spawn `curl`
- Windows 跳过 EasyEDA 端口扫描与自动拉起；`runCommand`/`runCmd` 加 `windowsHide: true`
- UI server Syncthing 注册改用 `fetch`
- 测试：`tests/mcp-no-curl-flash.js`

## 2026-11-11 stop-on-exit1 — 退出必关本机服务

- 桌面壳默认关闭窗口即 `StopServices`（`--keep-services` 才保留）
- `stop.ps1` 在 PID 文件之外清扫本仓库 `server.js` / `mcp-server/server.js` 孤儿 node
- 启动器 `launcher-gui.ps1` 窗体关闭时同样调用 stop
- 文案与 README 同步；重新 publish `TAKT-Windows-layout.exe`

## 2026-11-11 hygiene1 — 同类闪窗/孤儿补漏

- workbench MCP 守护改为探 `/health`、写 pid、带 `windowsHide`，避免重复拉起无记录进程
- DockTerm 相关 `ssh` spawn 补 `windowsHide`
- `mac_browser_fetch` 去掉外部 `curl`，改用进程内 `fetch`
- 测试：`tests/windows-hide-spawn.js`

## 2026-11-11 guide1 — 向导分步引导与 UI 清晰化

- 欢迎页改为「三步旅程 + 三路线说明」，不再只盯着 VPS
- 路线卡片可选中高亮；偏好收敛为必看项 + 远程进阶折叠
- 步骤序号「第 N 步 / 共 M 步」；窄屏横向步骤条；导航统一「配置向导」
- 急救页改为明确三步操作 + 返回向导；UI `LAYOUT-20261111-guide1`

## 2026-11-11 tip1 — 偏好项问号说明

- 路线页「项目文件放哪 / Node·Claude / 远程进阶」每项名称旁加 `?`
- 悬停或聚焦显示白话用途；点问号不会误勾选或折叠面板
- UI `LAYOUT-20261111-tip1`

## 2026-11-11 easy1 — 傻瓜式分步引导

- 每步顶部「这一步你只要…」蓝框；连接/检查/清单按钮改成 ①②，当前该点的高亮
- 连接页字段旁加问号；多段帮助收成一处；防火墙预演默认折叠
- 授权页主路径三步置顶，noVNC 收进可选；欢迎页文案更短
- UI `LAYOUT-20261111-easy1`

## 2026-11-11 compact1 — 少滚动一屏布局

- 欢迎页改为横排三列流程/路线 + 紧凑按钮，默认禁止整页滚动
- 向导压缩顶栏/提示条/路线卡；指纹长说明与授权详情默认折叠
- 矮窗口自动隐藏次要说明；急救页同样收紧
- UI `LAYOUT-20261111-compact1`

## 2026-11-11 actions1 — 按钮竖排，下一步置底

- 连接/指纹/预检/清单/授权：按钮统一自上而下；「下一步」永远在最底部
- 结果卡中间不再放「下一步」；认证成功后底部显示「下一步：环境检查」
- UI `LAYOUT-20261111-actions1`

## 2026-11-11 ui2 — 整体 UI 统一与去空白

- 欢迎页去掉大片空白，内容顶对齐；路线改为统一选择卡
- 向导：项目来源/登录方式改为选择卡（少用下拉）；开关统一勾选行；字段间距拉开
- 控件风格统一为 choice 卡 + checkbox + 底部竖排按钮
- UI `LAYOUT-20261111-ui2`

## Added
- `config.js` — cross-platform TAKT_HOME, Syncthing candidates (incl. Windows LocalAppData), `requireMcpToken()` default ON, `defaultPrimaryNode()`
- `server/platform.js` — ssh/bash discovery, openLocalFile, sshControlPath
- `server/native-ssh-session.js` — Node SSH+tmux launcher for Windows ConPTY / cross-platform
- `server/vps-wizard.js` — P0 VPS prep wizard (fingerprint, preflight, plan confirm, execute, evidence, rollback)
- `scripts/*.ps1` — install/start/stop/doctor (stop kills only pid files under TAKT_HOME/run)
- `tests/wizard-mock.js`, `tests/windows-smoke.js`
- `IMPLEMENTATION-V9.md` — requirements tracking

## Changed
- `server/server.js` — local node-pty/ws; config paths; no author default nodes; no silent provision on node save; wizard/project/platform APIs; Windows open/terminal
- `mcp-server/server.js` — token required by default; Darwin-only tool guards
- `server/public/index.html` — status/wizard badge
- `package.json` — start:win/stop:win/doctor:win/test:win/test:wizard
- `scripts/postinstall.js` — win32 prebuild chmod candidates

## Not done / not verified
- Real VPS SSH E2E / tunnel evidence via VPS
- Full in-app wizard UI (API + status badge only; not a complete wizard SPA)
- P1 Unity/Godot plugins, desktop MCP, GUI takeover
- Packaging / bundled runtime
- Syncthing auto-register on Windows (path discovery only; graceful miss)

## 2026-11-09 P0 收口
- 修复 startConnection const 重赋值；去掉 wizard 错误指纹实现，统一 ssh-trust。
- executePlan：取消中途重载状态、幂等返回 idempotent；取消后新连接清 cancelRequested。
- 负向测试覆盖：冲突/未确认/篡改/过期/取消/幂等/provision400/wizard.html。
- mock/negative/windows-smoke 本地通过；真实 VPS E2E 仍未测。

## 2026-11-09 17:38 Asia/Shanghai — 双击可视化启动器

- 新增根目录 `启动.cmd`（UTF-8 无 BOM）+ `scripts/launcher-gui.ps1` WinForms 启动器；`启动说明.txt`
- 复用 `start.ps1` / `stop.ps1` PID 校验；`Start-Process -Wait` 改为 `WaitForExit`（避免等整个控制台进程树导致卡死）
- `PortListening` / 健康检查改为快速 TCP；`Get-ListenerPids` 用 netstat，不再依赖易卡住的 `Get-NetTCPConnection`
- `-SelfCheck` 无弹窗自检；缺依赖中文报错且不联网安装
- 主界面 `server/public/index.html` 已有新手条与「打开 VPS 向导」按钮
- 测试：`tests/launcher-smoke.ps1` ok；`tests/windows-smoke.js` ok；中文空格 `TAKT_HOME` ok；真实人工双击 GUI **未验证**
- 交付形态：浏览器 GUI + 双击启动器，**不是**独立打包 exe / Electron


## 2026-11-09 18:05 Asia/Shanghai — TAKT-Windows.exe (WebView2 壳)

- 真 PE WinExe x64：项目根 `TAKT-Windows.exe`（dotnet publish self-contained single-file）
- 嵌入：Microsoft.Web.WebView2 + 项目私有 Fixed Runtime `WebView2Runtime\`（155.0.4283.62）
- 复用 `scripts/start.ps1` / `stop.ps1`；非单文件便携（仍需系统 Node + 项目 npm install）
- 自检 `--self-check`：中文空格 TAKT_HOME ok；windows-smoke ok；**人工 GUI/WebView 初始化未观察**

