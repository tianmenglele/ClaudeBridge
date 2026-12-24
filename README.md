<div align="center">

<img src="docs/assets/hero-banner-v11.png" alt="云桥台 ClaudeBridge 顶部主视觉" width="100%" />

<br/><br/>

[![Latest Release](https://img.shields.io/github/v/release/tianmenglele/ClaudeBridge?style=flat-square&color=3B82F6&label=最新版本)](https://github.com/tianmenglele/ClaudeBridge/releases/latest)
[![Windows Portable](https://img.shields.io/badge/Windows%20x64-便携包%20ZIP%20免装%20Node-10B981?style=flat-square)](https://github.com/tianmenglele/ClaudeBridge/releases/latest)
[![Auto Update](https://img.shields.io/badge/GitHub-自动检测推送更新-F59E0B?style=flat-square)](#三步快速上手)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](LICENSE)

**简体中文** · [English](README.en.md) · [下载便携包](https://github.com/tianmenglele/ClaudeBridge/releases/latest) · [使用指南](docs/zh-CN/SETUP.md) · [架构说明](docs/zh-CN/ARCHITECTURE.md) · [配置项](docs/CONFIGURATION.md) · [MCP 工具](docs/MCP-TOOLS.md) · [安全说明](docs/SECURITY.md)

</div>

---

## 一图看懂云桥台

**云桥台（ClaudeBridge）**是一款**本地优先、隐私隔离**的远程 Claude Code、**AionUi** 与 CloudCLI 模块化桌面工作台与 SSH 桥接管家：**源代码、媒体素材与历史对话全部留在本机磁盘，大模型推理算力与公网出口完全运行在远端 Linux VPS**，让本地创作工具、AionUi 多 AI 桌面/手机端与远端算力兼得。

<div align="center">
  <img src="docs/assets/demo-tour-v11.gif" alt="云桥台 v1.1.0 实机功能演示动图" width="94%" />
  <br/>
  <sub>实机演示（v1.1.0 真实界面脱敏录制）：概览主页 → 模块中心 AionUi 14 项补丁自由勾选 → 手机 5G 5 层隔离 mTLS 与 .p12 证书 → 目录与聊天归档 → 隐私盾本机桥接 → 组件更新</sub>
</div>

---

## 工作原理

<div align="center">
  <img src="docs/assets/architecture-visual-v11.png" alt="云桥台架构与 SSH 加密隧道原理图" width="100%" />
</div>

<details>
<summary>展开查看文本架构图（Mermaid）</summary>

```mermaid
flowchart LR
  subgraph PC["本机工作站（Windows / macOS）"]
    EXE["ClaudeBridge.exe / 浏览器\n（WinForms + WebView2 · 中/英双语）"]
    WB["工作台后端 :3080\n多客户端中心 · 媒体流 · 额度代理"]
    AION["AionUi 桌面/WebUI :25808\n（ACP 隐身桥 · 14 项自由勾选补丁 + 开机自愈）"]
    CLIPROXY["CloudCLI 桥接代理 :3001\n（默认 127.0.0.1；按需开跨端与二维码）"]
    MCP["本机 MCP 服务 :18765\nPrivacy Shield · Godot · Blender"]
    SOCKS["临时 SOCKS5 重置卡浏览器\n（Fail-Closed 隔离 Chrome/Edge）"]
    LOCAL[("本机项目、媒体与聊天归档\n~/.claudebridge · _extra_dirs")]
    EXE <--> WB
    WB <--> AION
    WB <--> CLIPROXY
    WB --- LOCAL
    MCP --- LOCAL
    WB --> SOCKS
  end

  subgraph VPS["远端 Linux VPS（计算与公网出口）"]
    NS["5 层隔离网络命名空间 aion_ns\n（cBPF + TUN · Caddy mTLS 零日志）"]
    CCLI["用户隔离 CloudCLI :3101..3115\n（外部 AGPL-3.0 独立进程）"]
    TMUX["tmux + Claude Code\n（含媒体直发规则同步）"]
    EG(("VPS 固定出口\nOAuth 额度 · claude.ai"))
    CCLI --> TMUX
    TMUX --> EG
  end

  PHONE["手机 5G / 外网浏览器\n（现代/兼容双版 .p12 双向认证）"] -- "HTTPS + mTLS" --> NS
  AION <-- "受限 Unix Socket\nssh -R" --> NS
  CLIPROXY -- "ssh -L（加密本地转发）" --> CCLI
  WB -- "ssh -tt / SFTP" --> TMUX
  MCP -. "ssh -R 18765（反向 MCP 隧道）" .-> TMUX
  SOCKS -. "ssh -D（动态 SOCKS5 隧道）" .-> EG
```

</details>

### 模块化仓库与目录架构

- **ClaudeBridge 核心（`server/`、`mcp-server/`、`scripts/`）**：多 VPS SSH 工作台与初始化向导、Privacy Shield 隐私盾、ACP stdio 隐身桥、**43 个本机 MCP 工具**（跨平台默认服务器名 `takt-local-tools`，兼容旧版 macOS `mac-industrial`）、`vps-chats-sync` 无大小上限增量同步与三重门禁冷归档；默认干净数据目录 `~/.claudebridge/`（若检测到既有 `~/.takt-ai/` 自动保留兼容）。
- **内置 AionUi 全套插件补丁（`plugins/aionui-bridge-plugin/`，同时提供独立仓库 [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin)）**：仓库源码、GitHub Download ZIP 与 Release 便携包均已默认开箱内置全部 AionUi 增强插件与补丁（14 项 UI/媒体补丁、团队分工与原生快速守卫、实时活动 SSE 看板、四池模型路由、数据库瘦身、旁白追问与 5G mTLS 远程），可在 `/modules` 页面一键 **启用 / 停用 / 更新 / 卸载**（维护者通过 `npm run sync:plugin` 从同级插件仓同步）；未启用时 ClaudeBridge 核心仍可 100% 独立运行。
- **可选外部集成目录（`integrations/`）**：按需隔离存放 `integrations/cloudcli/`（CloudCLI 代理、流式渲染与额度浮窗）与 `integrations/collab/`（跨工具状态接入）；`integrations/friday/` 默认处于屏蔽隔离状态，仅在显式设置 `CLAUDEBRIDGE_ENABLE_FRIDAY=1` 时启用。

---

## 界面一览

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-home-v11.png" alt="概览主页与多客户端切换" width="100%" />
      <br/><b>概览主页</b>：VPS 连通状态（IP 默认遮罩）、Claude 5h/7d 实时额度、扩展客户端状态（AionUi 就绪）、VPS 磁盘清理与当前工作区一屏掌控（Friday 默认隐藏隔离，仅设 <code>CLAUDEBRIDGE_ENABLE_FRIDAY=1</code> 时启用）。
    </td>
    <td width="50%">
      <img src="docs/assets/screen-modules-v11.png" alt="模块中心与 AionUi 14 项补丁自由勾选" width="100%" />
      <br/><b>模块中心 · AionUi 14 项补丁自由勾选</b>：自由开关缺陷修复、内联视频/B 站式倍速、画廊灯箱、复制下载、全格式粘贴、中文右键、输入框偏好、快速退出修复、团队极简顶栏、侧栏项目置顶与全文搜索、官方 Agents 限流重连、额度与分工规则面板及子代理效率可视化，支持一键开机自愈与还原原版。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-remote-v11.png" alt="手机 5G 安全远程与双版 .p12 证书" width="100%" />
      <br/><b>手机 5G 安全远程（5 层隔离 + mTLS）</b>：零硬编码一键部署到任意 VPS，网页下载现代/兼容双版 <code>.p12</code>、秒级轮换作废旧证书，并附带一键防泄露自检。
    </td>
    <td width="50%">
      <img src="docs/assets/screen-settings-v11.png" alt="目录与设置" width="100%" />
      <br/><b>目录与设置</b>：支持 <code>1 主目录 + 多关联子目录</code> 跨目录授权（<code>_extra_dirs</code>），对话历史按节点挂载归档在本机，源码绝不上传。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-bridge-v11.png" alt="本机桥接" width="100%" />
      <br/><b>本机桥接</b>：推荐启用方案 A（反向 MCP <code>:18765</code> + Privacy Shield 隐私盾），让远端 Claude 零本机 Shell 直联本地 <b>Godot / Blender</b> 与自定义白名单工具。
    </td>
    <td width="50%">
      <img src="docs/assets/screen-updates-v11.png" alt="组件更新" width="100%" />
      <br/><b>组件更新</b>：内置 GitHub Releases 自动检测与 SHA-256 一键热更新，集中管理 VPS Claude / CloudCLI 与上游安全规则同步。
    </td>
  </tr>
</table>

---

## 三步快速上手

<div align="center">
  <img src="docs/assets/workflow-3steps-v11.png" alt="三步开启云桥台流程图" width="100%" />
</div>

### 方式一：下载便携包直接运行（推荐 · 零环境依赖）

1. 前往 **[GitHub Releases](https://github.com/tianmenglele/ClaudeBridge/releases/latest)** 下载最新 **`ClaudeBridge-win-x64-v*.zip`** 并解压到任意文件夹。
2. 直接双击目录中的 **`ClaudeBridge.exe`** 启动（随包内置便携版 `Node.js` 运行时与生产依赖，无需预装 Node；既有 `~/.claudebridge` 或 `~/.takt-ai` 配置自动保留）。
3. **自动更新推送**：运行期间后台每 30 分钟自动检测 GitHub 新版本，一旦发布新 Release 会弹出托盘通知气泡与主页提醒，在 **组件更新** 页点击 **立即更新并重启** 即可全自动校验 SHA-256 并热替换升级。

### 方式二：从源码编译 / 打便携包（Windows）

```powershell
git clone https://github.com/tianmenglele/ClaudeBridge.git
cd ClaudeBridge
npm install
npm run build:win     # 编译单文件 ClaudeBridge.exe 并同步到根目录与 winapp/publish
# 或执行 npm run pack:win 直接在 dist\ 生成免装 Node 的完整便携 ZIP
```

双击根目录 **`ClaudeBridge.exe`** 后，首次运行自动进入 3 步连接向导；点击 **启动工作台** 即可打开 `127.0.0.1:3001` 工作台并随时点击 **`EN / 中`** 切换双语，关闭窗口可最小化至托盘保活隧道。

### 方式三：纯命令行启动服务（Windows / macOS / Linux）

```powershell
# Windows PowerShell
npm install
npm run start:win     # 浏览器访问 http://127.0.0.1:3080/
npm run stop:win      # 停止本机守护服务（远端 tmux 会话保留）
```

```bash
# macOS / Linux
npm install
bash scripts/start.sh # 浏览器访问 http://127.0.0.1:3080/
```

---

## 进阶：AionUi 自由定制补丁与手机 5G 安全远程

如果你同时使用 **AionUi**，云桥台已将所有本地增强与零泄露手机远程方案拆分为可选独立插件 [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin)（可在工作台 `/modules` 页面一键安装、更新、启用、停用或卸载，也可脱离云桥台独立运行）：

1. **AionUi 增强补丁 · 14 项功能自由勾选（主页「自定义增强补丁…」或 `模块管理` 页）**：
   - 分为「缺陷与体验修复」「媒体与界面美化」「云桥台挂件入口」三组，支持自由勾选/取消勾选以下 14 项能力：**内联视频/音频与 B 站式倍速菜单**、**图片画廊/表格排版与灯箱**、**图片一键复制与下载**、**全渠道图片/文件粘贴拖拽与纯图直发**、**原生中文右键菜单**、**输入框发送快捷键与追问模式**、**多 AI 实时额度状态挂件**、**Windows 路径兼容修复**、**快速退出与重开防闪退修复**、**团队顶栏极简图标模式**、**侧栏项目目录/置顶列表与全文搜索**、**官方 Agents 连接/断开与限流自动重连**、**AI 分工与规则勾选面板**、**子代理徽章/对话体量与一键清上下文**。
   - **四重抗更新保障**：支持保存个性化开关清单并注册 **开机计划任务自愈（`AionUi-Patch-Guard`）**、10 秒轮询看门狗、跨版本 ESM/CJS 兼容降级，以及应用升级前的脏补丁保护（也可一键「全不选 / 还原原版」）。
2. **手机 5G 安全远程访问（`模块管理 → 手机 5G 安全远程访问`）**：
   - 点击 **一键部署到 VPS** 即可在任意用户的 Linux VPS 自动创建受限隧道账号、独立网络命名空间（`aion_ns` + cBPF/TUN）、宿主机端口双 DROP、低权限 Caddy（零访问日志 + 自动 Let's Encrypt HTTPS + mTLS），并按人现签双版 `.p12` 客户端证书：
     - **现代版 `aion-client-modern.p12`**：适配 iOS 15+、Android 11+；
     - **兼容版 `aion-client-legacy.p12`**：采用 legacy 加密兜底老旧 Android 机型。
   - 页面提供 **一键下载 `.p12`**、**复制导入密码**、**轮换手机证书**（秒级作废旧证书）与 **防泄露自检**。
   - 导入指引：iPhone 存至「文件」点击后在 `设置 → 通用 → VPN 与设备管理` 安装描述文件并使用 **Safari** 打开；Android 在 `设置 → 安全 → 加密与凭据 / 安装用户证书` 导入后使用 **Chrome** 打开。

---

## 核心能力速览

| 模块 | 核心价值 | 关键机制 |
|---|---|---|
| **模块化多客户端中心 (`/modules`)** | 按需开关或并行协同多种客户端 | 统一管理原生 SSH 终端、可选插件 `aionui-bridge-plugin` 一键安装/更新/启停/卸载，以及 `integrations/cloudcli` 与 `integrations/collab`（`integrations/friday` 默认屏蔽，仅 `CLAUDEBRIDGE_ENABLE_FRIDAY=1` 时启用）；停用模块重启不自启 |
| **AionUi 自由增强补丁 & 抗更新** | 解决看图、粘贴、倍速、排版与升级丢功能 | 14 项功能可按需勾选并随 `app.asar` 注入，配合开机计划任务自愈、轮询守护、跨版本降级与干净还原原版 |
| **手机 5G 安全远程（5 层内核隔离）** | 5G 免 VPN 直连，VPS 普通账号零感知 | 独立 `aion_ns` + cBPF/TUN 桥接 + 宿主机双 DROP + Caddy mTLS 零日志 + 受限 Unix Socket 隧道 + 独立双版 `.p12` 分发与轮换 |
| **本地富媒体播放器 & 规则同步** | 聊天里直接流畅播大视频/看大图 | 本地 `/api/__cb/local-media` 支持 HTTP Range `206` 秒拖播放，一键同步 VPS `CLAUDE.md` AionUi 媒体直发规范 |
| **Privacy Shield 隐私盾** | 代码、聊天与系统指纹不裸奔上云 | `mcp-server/privacy-shield.js` 将真实路径映射为 `/workspace`、`/extra/<alias>` 与 `/chats`，屏蔽本机盘符、用户名、主机名并拦截 `.ssh` 越权访问 |
| **方案 A 反向 MCP 桥接** | 远端 Claude 联动本地创作引擎 | 经 `ssh -R 18765` 与 Bearer Token 鉴权暴露 **43 个本机 MCP 工具**（`takt-local-tools`，兼容旧版 `mac-industrial`），涵盖授权文件读写及 **Godot / Blender** / 白名单工具（`local_custom_tool_run`），禁用任意本机 Shell |
| **VPS 增量同步与冷归档** | 防止远程大对话滞留或截断丢失 | `vps-chats-sync` 支持 64 MB 分块断点续传增量拉取（独立记录远端偏移兼容 `chats-jsonl-slim` 瘦身）与三重门禁校验后安全冷归档至本机 |
| **CloudCLI 实时额度浮窗** | 会话页面直接看额度与切换推理强度 | 向代理页面（`:3001`）注入 `claudebridge-quota.js`，仅借 VPS 出口拉取 `5h / 7d / Sonnet / Opus / Extra Usage`（60 秒缓存），内建 Codex 风格模型/强度选择器 |
| **VPS 磁盘监控与保活治理** | 防止远程小盘服务器被缓存/日志打满 | 概览页一键清理旧版 Claude / npm / journal / apt 缓存，维护页手动治理 `systemd-journald` 上限、`logrotate` 与 `swap / earlyoom` |
| **Fail-Closed 隔离重置浏览器** | 一键安全打开 `claude.ai` 重置卡 | 探测到活跃 VPS SOCKS5 SSH 隧道后才拉起隔离 Chrome/Edge（`MAP * ~NOTFOUND` 防漏连），隧道断开立即拒连，禁止跨端触发 |
| **按需跨端访问与离线 QR** | 手机/平板临时安全接入同一工作台 | 默认仅绑 `127.0.0.1`，确认安全告知后按需开放局域网 / Tailscale，生成纯离线二维码并在远程端顶部常驻警示横幅 |

---

## 安全边界与配置兼容性

- **默认严格回环监听**：工作台（`:3080`）、MCP（`:18765`）与 CloudCLI 代理（`:3001`）默认仅绑定 `127.0.0.1`，全部接口校验 `Host` / `Origin` 拦截跨站请求；MCP 采用 `~/.claudebridge/mcp-token`（`0600`）Bearer Token 鉴权。
- **数据目录零重配平滑兼容**：新装默认使用 `~/.claudebridge` 与 `CLAUDEBRIDGE_*` 环境变量，同时自动识别并保留老用户的 `~/.takt-ai` 目录及 `TAKT_*` 变量（包括节点配置、多项目路径、`ui-prefs.json` 与对话数据库）。
- **自动化验证全覆盖**：`npm run lint`、`npm run check`、`npm run test:core`（不依赖插件的纯核心回归）、`npm run test:win-all`（核心 + 插件集成全量回归，含向导、CSP、静默 spawn、SFTP、自动更新校验）、`npm run test:selfcheck`（运行于临时隔离目录，绝不触碰真实配置）。

---

## 致谢与借鉴学习

**云桥台（ClaudeBridge）** 的诞生离不开以下优秀开源项目、社区实践与工程设计思路的启发和支撑，在此向所有原作者致以诚挚感谢（本项目严格遵守各开源协议边界）：

| 项目 / 来源 | 协议 | 我们借鉴学习了什么 | 边界与实现方式 |
|---|---|---|---|
| **[TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC)** | MIT | 本项目上游核心基座，奠定了多机 Claude Code 工作台、SSH 向导与指纹核验框架 | 基于 MIT 协议深度重构并扩展 Windows 原生壳、隐私盾与自动更新 |
| **[CloudCLI / claudecodeui](https://github.com/siteboon/claudecodeui)** | AGPL-3.0 | 现代化的远程 Claude Web 工作台体验、聚焦单一步骤的新手引导与按需工具设计理念 | **严守 AGPL 边界：不内嵌、不打包对方源码**；仅作为用户按需安装的外部独立进程经 `SSH -L` 隧道接入，并叠加自研轻量额度条 |
| **[Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)** | GPL-3.0 | 本机 / VM / VPS 三路线分流、内存预算、`swap` / `earlyoom` 保活建议以及防火墙 C 档永不自动执行的分级安全规范 | **严守 GPL 边界：零拷贝脚本或 Skill 源码**；仅吸收公开工程实践并在 MIT 代码中独立重研 |
| **[safe-code](https://github.com/Muchuaner/safe-code)** | MIT | 远端 VPS 中文 `locale` / 时区一键环境治理、临时 `noVNC` 仅听回环与隧道化运维思路 | 自研 `env-safecode.js` 等脚本落地并适配本机目录直连路线 |
| **OpenAI Codex 界面交互灵感** | 设计参考 | 设置/浮窗中紧凑直观的「模型 + 推理强度（Effort）」双联切换交互样式 | 纯前端自研实现，适配 Claude `--model` 与 `--effort` 参数 |
| **FAswitch 运维思路参考** | 闭源工具 | 本机代理状态与出口网络一致性检查视角 | 仅启发「环境监测 / 网络急救」中的只读代理探测，绝不做多账号档案或登录劫持 |

同时感谢支撑本项目的底层开源生态组件：**[AionUi](https://github.com/iOfficeAI/AionUi)**（Apache-2.0 · 支持通过 ACP 隐身桥接入多 AI 协作）、**[Caddy](https://github.com/caddyserver/caddy)**（Apache-2.0）、**[xterm.js](https://github.com/xtermjs/xterm.js)**（MIT）、**[node-pty](https://github.com/microsoft/node-pty)**（MIT）、**[ssh2](https://github.com/mscdex/ssh2)**（MIT）、**[ws](https://github.com/websockets/ws)**（MIT）、**[SwiftTerm](https://github.com/migueldeicaza/SwiftTerm)**（MIT）、**[tmux](https://github.com/tmux/tmux)**（ISC）、**[Syncthing](https://syncthing.net)**（MPL-2.0）与 **Microsoft Edge WebView2**。完整第三方许可与声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

## 常用开发与验证命令

| 命令 | 用途 |
|---|---|
| `npm run lint` / `npm run check` | 运行 ESLint 与核心 JS / Shell 语法检查 |
| `npm run test:core` | 运行不依赖 `aionui-bridge-plugin` 的独立核心单元测试 |
| `npm run test:win-all` | 运行核心 + 插件集成全量自动化单元测试（向导 / 安全校验 / CSP / SFTP / 自动更新） |
| `npm run test:selfcheck` | 运行隔离临时目录全页面与 API 集成自检（`work/ui-dashboard-selfcheck.js`） |
| `npm run build:win` / `npm run pack:win` | 发布 `ClaudeBridge.exe` 或构建免装 Node 的完整便携安装包 ZIP |
| `npm run doctor:win` | 一键体检本机依赖、Node、SSH 指纹、隧道与服务健康状态 |
