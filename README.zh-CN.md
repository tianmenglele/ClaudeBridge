<div align="center">

<img src="server/public/claudebridge-icon.svg" alt="云桥台 ClaudeBridge 图标" width="76" height="76" />

# 云桥台 · ClaudeBridge

**本地优先、隐私隔离的远程 Claude Code & CloudCLI 多端工作台与 SSH 桥接桌面管家。**

[English](README.md) · [简体中文](README.zh-CN.md) · [使用指南](docs/zh-CN/SETUP.md) · [架构说明](docs/zh-CN/ARCHITECTURE.md) · [配置项](docs/CONFIGURATION.md) · [MCP 工具](docs/MCP-TOOLS.md) · [安全说明](docs/SECURITY.md)

</div>

---

## 产品定位

**云桥台（ClaudeBridge）**将你的**本地工作站**（源代码目录、Godot/Blender 等本地引擎、历史聊天归档）与**远端 Linux VPS**（公网出口、Claude Code 与 CloudCLI 计算环境）安全桥接：代码与对话保留在本地磁盘，对外网络请求与模型运行留在可控的 VPS 出口，最大限度隔离本机 IP、用户名、盘符与系统指纹。

### 核心特性

- **代码与聊天留本机 + Privacy Shield 隐私防风控盾**：支持按项目配置 `1 主目录 + 多关联子目录`（同步写入 `_extra_dirs` 联接与 `.claude/settings.local.json`）以及独立聊天归档目录 `chatsDir`；`mcp-server/privacy-shield.js` 将真实路径映射为 `/workspace`、`/extra/<alias>` 与 `/chats`，屏蔽本机用户名、主机名与盘符并拦截 `.ssh` 路径访问。
- **方案 A 本机 MCP 安全桥接（`:18765`，零本机 Shell）**：经 `ssh -R` 反向隧道让远端 Claude 安全读写已授权项目，并调用本机 **Godot**、**Blender** 或显式白名单工具（`local_custom_tool_run`），同时禁止开放任意本机 Shell 执行。
- **CloudCLI 网页实时 Claude 额度监控悬浮窗（`claudebridge-quota.js`）**：向本机代理后的 CloudCLI 页面（`127.0.0.1:3001`）无侵入注入轻量额度悬浮胶囊与详情面板，**严格仅通过 VPS 出口拉取 Claude OAuth 用量**（60 秒服务端缓存 + 手动刷新防频控倒计时），实时展示 `5h` / `7d` / `Sonnet` / `Opus` / `Extra Usage` 与本地会话 Token 消耗。
- **按需开启的跨端访问与离线二维码（`claudebridge-offline-qr.js`）**：默认严格仅监听 `127.0.0.1` 回环地址；用户勾选确认安全须知后，可按需开启局域网 / Tailscale 跨设备访问，生成零外网依赖的离线二维码，并在远程访问端顶部自动展示持久化安全提示横幅。
- **Fail-Closed 强制 VPS 出口的 Claude 重置卡浏览器**：
  - **渠道一（隔离浏览器）**：检测到受支持的安全浏览器与活跃 VPS SOCKS5 SSH 隧道后，拉起完全隔离的独立 Chrome/Edge 配置实例（`--proxy-server=socks5://127.0.0.1:<port>` 与 `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"`，隧道中断自动拒连不漏直连），且 `/__takt/open-reset-browser` 严格禁止跨设备端远程触发（返回 HTTP `403`）。
  - **渠道二（命令行重置）**：支持一键复制 `/limit-reset` 并在对话或终端中快速重置 5 小时限额窗口。
- **全端中英双语实时切换（`zh-CN` ↔ `en`）**：覆盖 WinForms 桌面壳（`AppI18n.cs` + `MainForm.cs`）、全部 Web 控制台页面（`claudebridge-i18n.js` / `claudebridge-shell.js`）及 CloudCLI 额度悬浮条（`claudebridge-quota.js`），点击 `EN / 中` 即时同步切换并持久化至 `~/.claudebridge/ui-prefs.json`（自动兼容已有 `~/.takt-ai`）。
- **Windows 原生桌面壳（`ClaudeBridge.exe`）与 GitHub 自动更新**：基于 `.NET 8 WinForms + WebView2`，配备黑曜石深色主题与定制图标；支持后台静默检测 GitHub Releases（系统托盘气泡推送 + 主页横幅提醒 + SHA-256 校验一键热更新与自动重启）、随包内置便携 Node 运行时免安装开箱即用，并完全兼容旧版 `~/.takt-ai` 配置。

---

## 系统架构

```mermaid
flowchart LR
  subgraph PC["本机工作站（Windows / macOS）"]
    EXE["ClaudeBridge.exe / 浏览器\n（WinForms + WebView2 · 中/英双语）"]
    WB["工作台后端 :3080\nnode-pty · SQLite · 额度代理"]
    CLIPROXY["CloudCLI 桥接代理 :3001\n（默认 127.0.0.1；按需开跨端与二维码）"]
    MCP["本机 MCP 服务 :18765\nPrivacy Shield · Godot · Blender"]
    SOCKS["临时 SOCKS5 重置卡浏览器\n（Fail-Closed 隔离 Chrome/Edge）"]
    LOCAL[("本机项目与聊天归档\n~/.claudebridge · _extra_dirs")]
    EXE <--> WB
    WB <--> CLIPROXY
    WB --- LOCAL
    MCP --- LOCAL
    WB --> SOCKS
  end

  subgraph VPS["远端 Linux VPS（计算与公网出口）"]
    CCLI["用户隔离 CloudCLI :3101..3115\n（外部 AGPL-3.0 独立进程）"]
    TMUX["tmux + Claude Code"]
    EG(("VPS 固定出口\nOAuth 额度 · claude.ai"))
    CCLI --> TMUX
    TMUX --> EG
  end

  CLIPROXY -- "ssh -L（加密本地转发）" --> CCLI
  WB -- "ssh -tt / SFTP" --> TMUX
  MCP -. "ssh -R 18765（反向 MCP 隧道）" .-> TMUX
  SOCKS -. "ssh -D（动态 SOCKS5 隧道）" .-> EG
```

---

## 快速开始（Windows）

### 方式一：下载开箱即用便携包（推荐，免装 Node.js）

1. 前往 **[GitHub Releases](https://github.com/tianmenglele/ClaudeBridge/releases/latest)** 下载最新的 **`ClaudeBridge-win-x64-v*.zip`** 并解压到任意目录。
2. 直接双击目录里的 **`ClaudeBridge.exe`** 启动（已内置便携 `Node.js` 与运行依赖，现有 `~/.claudebridge` / `~/.takt-ai` 配置自动保留）。
3. 后续当 GitHub 发布新 Release 时，软件会收到推送（托盘气泡 + 概览主页提醒），进入 **组件更新** 点 **立即更新并重启** 即可全自动校验 SHA-256 升级。

### 方式二：从源码编译 / 打包便携版

1. 获取或本地构建 `ClaudeBridge.exe`（也可用 `npm run pack:win` 直接打完整便携 ZIP）：
   ```powershell
   npm install
   npm run build:win
   ```
2. 双击仓库根目录的 **`ClaudeBridge.exe`**：
   - 后台静默拉起本机工作台服务（`127.0.0.1:3080`）与本机 MCP 服务（`127.0.0.1:18765`）；
   - 首次运行进入 3 步连接向导，配好后直接进入「概览主页」；
   - 点击 **启动工作台** 打开 CloudCLI 网页工作台（`127.0.0.1:3001`），可随时点击左上/右上角 **`EN / 中`** 切换双语；关闭窗口后可缩至系统托盘继续保活隧道。

### 方式二：命令行启动服务

```powershell
# Windows PowerShell
npm install
npm run start:win
# 浏览器访问 http://127.0.0.1:3080/

# 停止本机守护服务（远端 tmux 会话保留）
npm run stop:win
```

```bash
# macOS / Linux
npm install
bash scripts/start.sh
# 浏览器访问 http://127.0.0.1:3080/
```

---

## 常用开发、构建与测试命令

| 命令 | 说明 |
|---|---|
| `npm run lint` | 运行 ESLint 检查全部后端与前端脚本 |
| `npm run check` | 校验核心 JS 与 Shell 脚本基础语法 |
| `npm run test:win-all` | 运行全部 10 项 Windows / 向导 / CSP / 静默子进程 / SFTP 自动化测试 |
| `npm run test:selfcheck` | 使用隔离临时 `CLAUDEBRIDGE_HOME` 运行仪表盘自检（`work/ui-dashboard-selfcheck.js`） |
| `npm run build:win` | 发布 `ClaudeBridge.exe`（`win-x64` 单文件并校验哈希同步至根目录） |
| `npm run doctor:win` | 一键体检本机依赖、SSH 指纹、隧道与节点健康状态 |
| `powershell -ExecutionPolicy Bypass -File scripts/generate-app-icon.ps1` | 重新生成 `.ico`、`256px` `.png` 与 `.svg` 品牌图标资源 |

---

## 安全与数据兼容性说明

- **默认仅限回环地址**：工作台（`:3080`）、MCP（`:18765`）与 CloudCLI 代理（`:3001`）默认仅绑定 `127.0.0.1`，并对所有请求校验 `Host` / `Origin`；只有用户显式确认提示后才开放跨设备局域网代理。
- **MCP Bearer Token 鉴权**：随机 Token 存放于 `~/.claudebridge/mcp-token`（或既有 `~/.takt-ai/mcp-token`，权限 `0600`），保护反向隧道接口。
- **方案 A 禁用任意本机 Shell**：只开放已授权目录文件读写、专用聊天目录工具，以及用户手动配置的 Godot/Blender/自定义工具白名单。
- **配置目录无感兼容**：新安装默认使用 `~/.claudebridge` 与 `CLAUDEBRIDGE_*` 环境变量，同时自动识别并保留既有 `~/.takt-ai` 目录及 `TAKT_*` 变量（含 `ui-prefs.json`、`nodes.json` 与 SQLite 历史），老用户平滑升级零重配；自检脚本运行在系统临时目录，绝不覆盖真实配置。

---

## 致谢与开源许可

- 本仓库主代码采用 **[MIT](LICENSE)** 许可协议，基于上游 **[TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC)**（MIT）构建扩展。
- 第三方依赖及外部非打包组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **CloudCLI**（`@cloudcli-ai/cloudcli`，AGPL-3.0）作为独立外部进程经 SSH 隧道接入，其源码与运行库**未**并入本仓库。
