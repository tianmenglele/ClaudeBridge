# 架构说明

> English: [ARCHITECTURE.md](../ARCHITECTURE.md)

云桥台（ClaudeBridge `v1.1.0`）采用「**源码与媒体留本机 + 算力与出口在 VPS + 手机 5G 内核隔离直连**」架构，架构全景图见根目录 [README.md](../../README.md) 与 [architecture-visual-v12.png](../assets/architecture-visual-v12.png)。

## 0. v1.1.0 核心新增模块

1. **模块化多客户端中心 (`server/module-registry.js`, `/modules`)**：
   - 将 AionUi (ACP 隐身桥)、CloudCLI、Friday、SSH 终端解耦为独立启停模块，偏好持久化在 `$CLAUDEBRIDGE_HOME/ui-prefs.json`，停用模块在应用启动时跳过拉起对应隧道。
2. **AionUi ACP 隐身桥与模块化增强补丁 (`server/acp-stdio-proxy.js`, `aionui-bridge-plugin/server/aionui-media-patch.js`)**：
   - 通过 JSON-RPC stdio 代理将远端虚拟路径（`/workspace`、`/extra/<alias>`、`[[AION_FILES]]`）实时重写为本机受控路径；
   - 按 `aionuiPatchFeatures` 勾选清单（3 大分组共 14 项独立开关）条件注入 `app.asar` 与运行时脚本，并由状态指纹检查、ESM/CJS 跨版本降级、10 秒看门狗与开机任务 `AionUi-Patch-Guard`（`scripts/ensure-aionui-patch.ps1`）保障升级不丢失；支持一键同步 VPS `CLAUDE.md` 媒体直发规则与 `/api/__cb/local-media` HTTP Range `206` 流播放。
3. **5 层内核隔离手机 5G 远程访问 (`aionui-bridge-plugin/server/aionui-remote-access.js`)**：
   - **第 1 层**：独立网络命名空间 `aion_ns` + `/dev/net/tun` + `AF_PACKET` cBPF + `SOCK_RAW` 跨命名空间桥接（免 `veth` / `xt_nat` 内核模块）；
   - **第 2 层**：宿主机 `INPUT` 链顶部对目标端口与 `80` 端口双 `DROP`，宿主机 `ss` 零监听、`ufw` 零日志，并配 `aion-firewall-guard.timer` 周期校验；
   - **第 3 层**：低权限用户 `aionproxy` 在 `aion_ns` 内运行 Caddy（`protocols h1 h2`、`Alt-Svc "clear"`、`log output discard`、去转发头、`client_auth require_and_verify` + 自动 Let's Encrypt HTTPS）；
   - **第 4 层**：受限专用 SSH 账号 `aiontunnel`（`ForceCommand /bin/false`、禁 TTY/TCP 转发、仅允许 `StreamLocal` Unix Socket 反向映射 `/run/aion-tunnel/aionui.sock`）；
   - **第 5 层**：私有 PKI 仅存 VPS `/root/aion-pki-private`（`0700`），`dev` 普通账号彻底不可见；按人现签现代/兼容双版 `.p12` 落盘本机 `$CLAUDEBRIDGE_HOME/aionui-remote/`。

---

## 1. 节点注册表

`$CLAUDEBRIDGE_HOME/nodes.json`（自动兼容旧版 `$TAKT_HOME` / `~/.takt-ai`）是机器的唯一数据源：

```json
{ "nodes": [{
  "id": "node-1", "name": "Home Server", "badge": "HOME",
  "sshHost": "home-server",                 // ~/.ssh/config 里的别名
  "remoteWorkDir": "/home/dev/work",        // 服务器上项目所在目录
  "localWorkDir": "/Users/me/.claudebridge/work",// 它在本机的镜像
  "localWorkAlias": "work",
  "syncthingFolderId": "takt-work",
  "syncthingDeviceId": "XXXXXXX-…",         // 自动填入
  "enabled": true
}]}
```

每个节点独占**一个**本地目录、**一个** Syncthing 文件夹 ID、**一个**隧道 socket（`~/.ssh/sockets/takt-mcp-tunnel-<id>.sock`）。第一个节点 `node-1` 不可删除，之后新增的节点会生成 `linux-xxxxxxxx` 形式的 id。

### 保存节点时发生了什么（`provisionLinuxNode()`）

1. 创建本地目录，并在本机 Syncthing 中注册该文件夹；
2. 建立 MCP 反向隧道：`ssh -M -S <sock> -Nf -R 18765:127.0.0.1:18765 -R 49620:127.0.0.1:49620 <host>`；
3. 在服务器上运行一小段 `python3`：
   - 创建远端工作目录（非 root 自动回退到 `~/Documents/work` / `~/work`）；
   - 把跨平台主服务 `takt-local-tools`（macOS 旧节点兼容 `mac-industrial`）MCP（URL + `Authorization: Bearer <token>`）写入 `~/.claude.json`；
   - 在 `~/.claude/settings.json` 里配置对应 `permissions.allow`（如文件读写与白名单开发工具）与高危命令 `permissions.ask`；
   - 上报服务器的 Syncthing 设备 ID；
4. 通过两端各自的本地 REST API（`PUT /rest/config/devices/<id>` + `PUT /rest/config/folders/<id>`）**双向配对 Syncthing**，无需手动操作即可开始同步。

## 2. 侧边栏数据：被动扫描 + SQLite

侧边栏从不调用 `claude` 二进制。对每个已启用节点，`syncAllNodesToSqlite()` 通过 `ssh` 运行只读 `python3` 片段：

- 列出远端工作目录的一级文件夹（= 项目）；
- 采样 `~/.claude/projects/*/*.jsonl`（每个文件取头尾）得到会话 id、自定义标题 / 摘要 / 首条提问、轮数、大小和修改时间；
- 把深层工作目录（`/work/proj/repos/x`）归一到一级项目文件夹。

结果 **upsert** 进 SQLite：

| 表 | 用途 |
|---|---|
| `projects` | `key = <节点 id>::<远端路径>`，含 `pinned_visible`、软删除 |
| `sessions` | 重命名存 `custom_title`，删除为软删除 |
| `node_status` | 最近一次已知的在线状态 |
| `tags` / `project_tags` | 侧边栏标签（每个项目一个标签） |

`GET /api/tree` 直接**从 SQLite 返回（<1 ms）**，后台最多每 ~6 秒刷新一次。扫描失败（服务器离线、ssh 抖动）**绝不会删除任何数据** —— 列表因此稳定。空项目默认隐藏，除非有标签、在界面里创建、或刚打开过。

## 3. 终端

两种可切换的引擎（顶部栏切换）：

- **原生**（桌面 App）：SwiftTerm 的 `LocalProcessTerminalView` 直接运行 `native-ssh-session.sh`，网页只负责告知绘制区域（`taktNative` 消息通道）。
- **Web PTY**：浏览器 xterm.js 经 `WS /ws/term` 连接，服务端用 `node-pty` 启动同一脚本，每个标签保留 256 KB 回滚并支持多客户端。

`native-ssh-session.sh <tab> <cwd> <host>` 以 `ControlMaster=no`、`ClearAllForwardings=yes` 运行 `ssh -tt`（终端从不共用或干扰隧道），然后在服务器的项目目录里创建/接入 tmux 会话 `takt_<tab>`。ssh 退出码 255（网络断开）自动重连；连续 4 次瞬间失败则停下等你按回车，而不是死循环。

## 4. 文件区

右侧文件树与预览**只读本地镜像**（`/api/files`、`/api/file-content`、`/api/raw-file`）。终端里出现的路径（`/home/dev/work/x/y.png`）会按各节点 `remoteWorkDir` 映射到镜像。预览上限：图片 ≤ 12 MB、HTML ≤ 2 MB、代码/文本 ≤ 200 KB，二进制跳过。写操作（`move`、`upload`、`mkdir`）拒绝 `$CLAUDEBRIDGE_HOME` 之外的路径。

## 5. MCP 服务与看门狗

`mcp-server/server.js --http` 在 `POST /mcp` 上提供 MCP（JSON-RPC 2.0；也支持 SSE：`GET /sse` + `POST /messages`）。`?node=<id>` 告诉它调用方是哪个节点，以便把远端路径（`<remoteWorkDir>/foo`）翻译成该节点的本地镜像路径。其他端点：`/health`、`/system-status`（状态栏数据）、`POST /system-heal`、`/viewer`（3D 查看器）、`/work/*`（只读文件）。

**看门狗**每 5 秒：

1. 检查嘉立创 EDA 桥与 Syncthing（汇总所有节点的文件夹/设备）；
2. 对每个已启用节点，通过该节点的 ControlMaster socket 运行 `python3` 探针（claude 进程、服务器侧能否访问 MCP、出网 IP、Tailscale、用量估算）；
3. 隧道不可用时重建（每节点最多 15 秒一次）—— 只动专用隧道 socket，绝不碰交互终端；
4. 通过 `/system-status` 发布结果，工作台合并进 `/api/status` 给底部状态栏。

## 6. 安全边界

见 [SECURITY.md](../SECURITY.md)。简言之：两个 HTTP 服务只监听回环地址并校验 `Host`/`Origin`，`/mcp` 需要 Bearer Token，隧道是服务器通往你 Mac 的唯一通路。

## 7. 进程模型

`scripts/start.sh` 以脱离终端的独立会话（`setsid`）启动 `mcp-server` 和 `workbench`，pid 写入 `$CLAUDEBRIDGE_HOME/run/`，日志在 `$CLAUDEBRIDGE_HOME/logs/`。工作台还会监管 MCP 服务（`/system-status` 不响应就重启它）。
