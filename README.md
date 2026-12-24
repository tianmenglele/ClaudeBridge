<div align="center">

<img src="docs/assets/hero-banner-v12.png" alt="云桥台 ClaudeBridge 顶部主视觉" width="100%" />

<br/><br/>

[![CI](https://github.com/tianmenglele/ClaudeBridge/actions/workflows/ci.yml/badge.svg)](https://github.com/tianmenglele/ClaudeBridge/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/tianmenglele/ClaudeBridge?style=flat-square&color=3B82F6&label=最新版本)](https://github.com/tianmenglele/ClaudeBridge/releases/latest)
[![Built-in Plugin](https://img.shields.io/badge/AionUi_插件-默认内置_38_文件-10B981?style=flat-square)](plugins/aionui-bridge-plugin)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](LICENSE)

**简体中文** · [English](README.en.md) · [多 AI 协同原理](#一图看懂多-ai-协同与隐私隐身) · [全栈架构](#全栈工作原理) · [界面一览](#界面一览) · [快速上手](#三步快速上手) · [14 项补丁](#内置-aionui-全套增强补丁与手机-5g-安全远程) · [致谢](#致谢与借鉴学习)

</div>

---

**云桥台（ClaudeBridge）** 是一款**本地优先、隐私隔离**的远程 Claude Code、**AionUi 多 AI 协同**与 CloudCLI 模块化桌面工作台：

- **源代码、媒体素材与历史对话全部留在本机磁盘**，大模型算力与公网出口完全运行在远端 Linux VPS；
- **开箱自带全部 AionUi 插件与 14 项增强补丁**（已默认内置 [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin) 全部 38 个运行文件，下载即用，无需另装）。

---

## 一图看懂：多 AI 协同与隐私隐身

<div align="center">
  <img src="docs/assets/multi-ai-collab-v12.jpg" alt="AionUi 多 AI 协同与 VPS Claude 原理图" width="100%" />
  <br/>
  <sub>云端 VPS Claude 负责规划拍板与终审验收，本机 Antigravity / Cursor 直接改代码跑测试；中间经过云桥台隐身脱敏通道，盘符、用户名与指纹绝不外泄。</sub>
</div>

---

## 全栈工作原理

<div align="center">
  <img src="docs/assets/architecture-visual-v12.png" alt="云桥台全栈架构与 5 层内核隔离原理图" width="100%" />
</div>

<details>
<summary>展开查看文本架构图（Mermaid）</summary>

```mermaid
flowchart LR
  subgraph PC["本机工作站（Windows / macOS）"]
    EXE["ClaudeBridge.exe / 浏览器\n（WinForms + WebView2 · 中/英双语）"]
    WB["工作台后端 :3080\n多客户端中心 · 媒体流 · 额度代理"]
    AION["AionUi 桌面/WebUI :25808\n（内置 38 文件插件 · 14 项补丁 + 4 层自愈）"]
    CLIPROXY["CloudCLI 桥接代理 :3001\n（默认 127.0.0.1；按需开跨端与二维码）"]
    MCP["本机 MCP 服务 :18765\nPrivacy Shield · 43 白名单工具"]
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
    TMUX["tmux + Claude Code\n（云端队长 · 媒体直发规则同步）"]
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

### 仓库模块组成

- **ClaudeBridge 核心（`server/`、`mcp-server/`、`scripts/`）**：多 VPS SSH 工作台与初始化向导、Privacy Shield 隐私盾、ACP stdio 隐身桥（含多步计费累加剔除防 `99%` 误报压缩）、**43 个本机 MCP 工具**（`takt-local-tools` 主名，兼容 `mac-industrial`）、`vps-chats-sync` 无上限增量同步与三重门禁冷归档、`npm run deploy:local` 不可变双目录本地发布；新装默认干净目录 `~/.claudebridge/`（若检测到旧版 `~/.takt-ai/` 自动保留兼容）。
- **默认内置全套 AionUi 插件与补丁（`plugins/aionui-bridge-plugin/`，同步自独立仓 [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin)）**：仓库源码、Download ZIP 与 Release 便携包均默认完整自带（38 个纯净运行文件）；在 `/modules` 页面一键启停、更新或还原原版，维护者只需执行 `npm run sync:plugin` 即可同步。未启用时核心仍可 100% 独立运行。
- **可选外部集成（`integrations/`）**：按需隔离 `integrations/cloudcli/` 与 `integrations/collab/`；`integrations/friday/` 默认处于屏蔽隔离状态（仅设 `CLAUDEBRIDGE_ENABLE_FRIDAY=1` 时启用）。

---

## 实测性能与工程亮点

| 维度 | 实测结果 | 解决的问题 |
|:--|:--|:--|
| **Windows 原生快速守卫** | 二次唤醒 **`57.1 ms`**（Python `87.4 ms`，耗时 **-35%**） | 系统 `csc.exe` 零依赖编译 `team-roles-guard.exe`，敏感路径原样回退 Python 拦截 |
| **大历史库 SQLite 增量缓存** | 效能读取 **`0.21 ms`**（原 `2,829.9 ms`）；侧栏 **`0.37 ms`** | 基于 273.9 MB 真实 AionUi 库实测，`rowid` 增量水位告别全表反复扫描 |
| **ACP 代理用量精准度** | 彻底剔除多步计费累加值 `result.usage` | 解决 `99% / 135.5 万` 假爆窗误报，杜绝队长 `HTTP 422` 自动压缩循环 |
| **开发与使用零打断隔离** | `npm run deploy:local` → 不可变版本目录 | 开发、修 Bug 与测试绝不杀掉正在运行的工作台，切换与秒级回退一键完成 |

---

## 界面一览

> 下列截图均为**真实最新界面 + 全脱敏演示数据**（`StarfieldDemo`、`203.*.*.42`、`demo***@example.com`），无任何真实隐私信息。

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-home-v12.png" alt="概览主页（AionUi 14/14 就绪与 43 工具）" width="100%" />
      <br/><b>概览主页</b>：AionUi <code>14/14</code> 补丁就绪、VPS 连通状态（IP 默认遮罩）、Claude 5h/7d 实时额度、硬盘监控清理与 <code>43</code> 本机 MCP 隐私盾共享一屏掌控。
    </td>
    <td width="50%">
      <img src="docs/assets/screen-modules-v12.png" alt="模块中心 14 项 AionUi 补丁分组自由勾选" width="100%" />
      <br/><b>模块中心 · 14 项补丁分组自由勾选</b>：清晰分为「缺陷与体验修复」「媒体与界面美化」「云桥台挂件入口」三组，支持全选、仅修复与媒体、全不选及开机自愈守护。
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-remote-v12.png" alt="手机 5G 安全远程与双版 .p12 证书" width="100%" />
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
      <img src="docs/assets/screen-updates-v12.png" alt="组件更新" width="100%" />
      <br/><b>组件更新</b>：内置 GitHub Releases 自动检测与 SHA-256 一键热更新，集中管理 Claude Code CLI / CloudCLI、内置 <code>aionui-bridge-plugin</code> 与上游安全规则同步。
    </td>
  </tr>
</table>

---

## 三步快速上手

<div align="center">
  <img src="docs/assets/workflow-3steps-v12.png" alt="三步开启云桥台流程图" width="100%" />
</div>

### 方式一：下载便携包直接运行（推荐 · 零环境依赖）

1. 前往 **[GitHub Releases](https://github.com/tianmenglele/ClaudeBridge/releases/latest)** 下载最新 **`ClaudeBridge-win-x64-v*.zip`** 并解压到任意文件夹。
2. 双击目录中的 **`ClaudeBridge.exe`** 启动（随包内置便携版 `Node.js` 运行时、生产依赖与全套 38 文件 AionUi 插件，无需预装 Node；既有 `~/.claudebridge` 或 `~/.takt-ai` 配置自动保留）。
3. **自动更新推送**：后台每 30 分钟自动检测 GitHub 新版本并弹出托盘气泡提醒，前往 **组件更新** 点击 **立即更新并重启** 即可完成 SHA-256 校验与热替换。

### 方式二：从源码编译 / 打便携包（Windows）

```powershell
git clone https://github.com/tianmenglele/ClaudeBridge.git
cd ClaudeBridge
npm install
npm run build:win     # 编译单文件 ClaudeBridge.exe
npm run pack:win      # 在 dist\ 生成免装 Node 且自带全套 AionUi 插件的便携 ZIP
# 如需排除 AionUi 插件：powershell -File scripts/pack-release.ps1 -ExcludeAionUiPlugin
```

### 方式三：开发与日常使用双目录隔离发布（Windows）

```powershell
npm run deploy:local  # 在不可变 releases/<tag>/ 目录预置新版，不中断当前运行版
```

### 方式四：纯命令行启动服务（Windows / macOS / Linux）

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

## 内置 AionUi 全套增强补丁与手机 5G 安全远程

云桥台**默认已完整内置** [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin)（位于 `plugins/aionui-bridge-plugin/`，同时保留独立仓库供纯本地 AionUi 用户单独使用）：

1. **14 项自由勾选增强补丁（`模块中心 → AionUi 增强补丁`）**：
   - **缺陷与体验修复（5）**：全渠道图片/文件粘贴拖拽与纯图直发、原生中文右键菜单、输入框发送快捷键与追问模式、Windows 路径兼容修复、快速退出与重开防闪退修复。
   - **媒体与界面美化（7）**：内联音视频播放（含 B 站式 `0.5x–2.0x` 垂直倍速菜单）、图片画廊/表格排版与灯箱、图片预览一键复制与下载、团队顶栏极简图标模式、侧栏项目目录/置顶列表与 `Ctrl+K` 全文搜索、官方 Agents 连接/断开与限流自动重连、子代理徽章与实时效率看板。
   - **云桥台挂件入口（2）**：多 AI 实时额度状态挂件、AI 分工与受保护规则勾选面板。
   - **四重抗更新保障**：指纹精确检测 + 跨版本 ESM/CJS 兼容降级 + 10 秒看门狗轮询 + 开机计划任务 `AionUi-Patch-Guard`（可随时一键还原原版）。
2. **手机 5G 安全远程访问（`模块中心 → 手机 5G 安全远程访问`）**：
   - 一键部署到任意 Linux VPS：受限 `aiontunnel` 账号 + 独立 `aion_ns` 网络命名空间（cBPF/TUN）+ 宿主机端口双 DROP + 低权限零日志 Caddy 自动 HTTPS 与 mTLS。
   - 按人现签 **现代版 `aion-client-modern.p12`**（iOS 15+ / Android 11+）与 **兼容版 `aion-client-legacy.p12`**（老旧 Android），支持网页下载、复制导入密码、秒级轮换作废旧证与一键防泄露自检。

---

## 核心能力速览

| 模块 | 核心价值 | 关键机制 |
|---|---|---|
| **模块化多客户端中心 (`/modules`)** | 按需开关或并行协同多种客户端 | 统一管理原生 SSH 终端、**默认内置** `aionui-bridge-plugin` 启停/更新/卸载，以及 `integrations/cloudcli` 与 `integrations/collab`（`integrations/friday` 默认屏蔽） |
| **AionUi 自由增强补丁 & 抗更新** | 解决看图、粘贴、倍速、排版与升级丢功能 | 14 项功能自由勾选并随 `app.asar` 注入，配开机自愈、看门狗、跨版本降级与一键还原 |
| **5G 安全远程（5 层内核隔离）** | 5G 免 VPN 直连，VPS 普通账号零感知 | 独立 `aion_ns` + cBPF/TUN + 宿主机双 DROP + 零日志 Caddy mTLS + 双版 `.p12` 分发与轮换 |
| **Privacy Shield 隐私盾** | 代码、聊天与系统指纹不裸奔上云 | 真实路径映射 `/workspace`、`/extra/<alias>` 与 `/chats`，屏蔽本机盘符、用户名与主机名并拦截 `.ssh` |
| **方案 A 反向 MCP 桥接** | 远端 Claude 联动本地创作引擎 | `ssh -R 18765` + Bearer Token 暴露 **43 个本机 MCP 工具**（Godot / Blender / 白名单检索），禁用任意本机 Shell |
| **VPS 增量同步与冷归档** | 防止远程大对话滞留或截断丢失 | `vps-chats-sync` 64 MB 分块断点续传（兼容 `chats-jsonl-slim`）+ 三重门禁校验冷归档至本机 |
| **CloudCLI 实时额度浮窗** | 会话页面直接看额度与切换推理强度 | 仅借 VPS 出口拉取 `5h / 7d / Sonnet / Opus / Extra`（60 秒缓存），内建模型/强度选择器 |
| **VPS 磁盘监控与隔离重置浏览器** | 防小盘打满与安全打开 `claude.ai` | 一键清理旧缓存与 `journald / swap / earlyoom` 治理；SOCKS5 熔断隔离浏览器防漏连 |

---

## 安全边界与配置兼容性

- **默认严格回环监听**：工作台（`:3080`）、MCP（`:18765`）与 CloudCLI 代理（`:3001`）默认仅绑 `127.0.0.1`，校验 `Host` / `Origin` 拦截跨站请求；MCP 凭 `~/.claudebridge/mcp-token`（`0600`）鉴权。
- **平滑兼容既有配置**：新装默认 `~/.claudebridge` 与 `CLAUDEBRIDGE_*`，同时自动识别保留老用户的 `~/.takt-ai` 目录及 `TAKT_*` 变量。
- **全套自动化校验**：`lint`、`check`（181 个 JS 文件）、`test:core`（纯核心无插件）、`test:win-all`（核心 + 全部 AionUi 集成）与 `test:selfcheck`（临时隔离目录，绝不碰真实配置）。

---

## 致谢与借鉴学习

感谢以下优秀开源项目与社区实践（严格遵守各协议边界）：

| 项目 / 来源 | 协议 | 借鉴与学习点 | 边界与实现方式 |
|---|---|---|---|
| **[TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC)** | MIT | 上游核心基座（多机工作台、SSH 向导与指纹核验） | MIT 深度重构扩展 Windows 原生壳、隐私盾与自动更新 |
| **[CloudCLI / claudecodeui](https://github.com/siteboon/claudecodeui)** | AGPL-3.0 | 现代远程 Claude Web 体验与聚焦单步引导思路 | **严守 AGPL：不内嵌不打包对方源码**，仅作外部独立进程经 `SSH -L` 接入 |
| **[Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)** | GPL-3.0 | 本机 / VM / VPS 分流、内存预算与 `swap / earlyoom` 保活规范 | **严守 GPL：零拷贝脚本源码**，仅在 MIT 代码中独立重研 |
| **[safe-code](https://github.com/Muchuaner/safe-code)** | MIT | 远端中文 `locale`/时区治理与仅回环 `noVNC` 思路 | 自研 `env-safecode.js` 等脚本落地 |
| **OpenAI Codex Picker UX** | 设计参考 | 紧凑直观的「模型 + 推理强度」双联切换交互 | 纯前端自研实现 |

同时感谢 **[AionUi](https://github.com/iOfficeAI/AionUi)**（Apache-2.0）、**[Caddy](https://github.com/caddyserver/caddy)**（Apache-2.0）、**[xterm.js](https://github.com/xtermjs/xterm.js)**（MIT）、**[node-pty](https://github.com/microsoft/node-pty)**（MIT）、**[ssh2](https://github.com/mscdex/ssh2)**（MIT）、**[ws](https://github.com/websockets/ws)**（MIT）、**[tmux](https://github.com/tmux/tmux)**（ISC）、**[Syncthing](https://syncthing.net)**（MPL-2.0）与 **Microsoft Edge WebView2**。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

## 常用开发与验证命令

| 命令 | 用途 |
|---|---|
| `npm run lint` / `npm run check` | 运行 ESLint 与递归 JS / Shell 语法检查（181 个 JS 文件） |
| `npm run sync:plugin` | 从同级 `aionui-bridge-plugin` 同步干净运行时文件至 `plugins/aionui-bridge-plugin/` |
| `npm run test:core` | 运行不依赖插件的纯核心单元测试 |
| `npm run test:win-all` | 运行核心 + 全部 AionUi 集成自动化测试 |
| `npm run test:selfcheck` | 运行隔离临时目录全页面与 API 自检 |
| `npm run deploy:local` | 在本机不可变目录预置新版（不中断运行中的桌面端） |
| `npm run build:win` / `npm run pack:win` | 编译 `ClaudeBridge.exe` 或构建自带全套插件的便携安装包 ZIP |
| `npm run doctor:win` | 一键体检本机依赖、Node、SSH 指纹、隧道与服务健康状态 |
