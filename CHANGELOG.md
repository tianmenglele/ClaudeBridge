# Changelog

## [Unreleased]

**Modular Decoupling & Optional Plugin Lifecycle**
- Bundled the complete [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin) runtime and all AionUi patches directly under `plugins/aionui-bridge-plugin/` (kept in sync via `npm run sync:plugin`) and switched `scripts/pack-release.ps1` to bundle it by default so repo checkouts, Download ZIP, and Release portable ZIPs all ship ready to use out of the box (pass `-ExcludeAionUiPlugin` to omit).
- Added a `main`-branch archive fallback in `server/aionui-plugin-manager.js` when a plugin repository has no GitHub Release published yet (`HTTP 404`), while keeping graceful HTTP `503` degradation when disabled or uninstalled and dual test suites (`npm run test:core` and `npm run test:win-all`).
- Isolated optional external integrations under `integrations/{cloudcli,collab,friday}/`, and shielded the **Friday** workbench integration by default unless explicitly opted in with `CLAUDEBRIDGE_ENABLE_FRIDAY=1`.

**Backend Modularization & Incremental VPS Chat Sync**
- Modularized giant backend files (`server.js`, `acp-stdio-proxy.js`) into focused submodules and extracted shared helpers into `server/utils.js`.
- Added `server/vps-chats-sync.js` for unlimited 64 MB chunked incremental `.jsonl` chat sync (with independent `.vps-sync-state.json` offset tracking compatible with `chats-jsonl-slim.js`) and 3-gate verified cold archival off the VPS.
- `acp-stdio-proxy.js` strips multi-step billing rollup `PromptResponse.result.usage` once authoritative `usage_update` is received, preventing false context-window inflation; incremental path scanning and NDJSON framer pooling reduce streaming overhead.

**Privacy Hygiene, Docs, Packaging & Cleanup**
- Completed privacy hygiene pass: removed hardcoded hosts, usernames, and local paths, and unified data-home resolution to `config.resolveDataHome()` (`~/.claudebridge/` default, preserving `~/.takt-ai/` when present).
- Updated MCP documentation and tool counts to **43 MCP tools** (`takt-local-tools` primary, legacy macOS `mac-industrial` compatibility) and removed the dead mock server.
- Completed all remaining English UI translations (`claudebridge-i18n.js`) with static zero-miss verification across all pages including `modules.html`, plus non-blocking cold-start status checks and recursive `vm.Script` syntax scanning (`scripts/syntax-check.js`).
- Added isolated immutable local packaged release deployment (`npm run deploy:local` via `scripts/deploy-local-release.ps1`) so development and testing never interrupt the running desktop installation.

## 1.1.0 — 2026-12-03

**模块化多客户端中心 (`/modules`) 与 AionUi ACP 隐身桥**
- 新增 `/modules` 模块化能力与客户端管理中心，支持自由开启/停用或并行运行 **AionUi (ACP 隐身桥)**、**CloudCLI**、**Friday** 与 **原生 SSH 终端**，提供场景预设；停用模块重启后不再自启。
- 新增 `server/acp-stdio-proxy.js` 与 `server/acp-bridge.js`：将远端 `/workspace`、`/extra/<alias>` 与 `[[AION_FILES]]` 媒体标记实时重写为本机受控路径，严守盘符与隐私路径不出本机。
- 新增 **VPS 媒体规则同步**：一键向远端 `CLAUDE.md` 注入 AionUi 聊天内联媒体直发规范（`/api/acp/sync-vps-guide`）。

**AionUi 自由勾选增强补丁与 4 层抗更新自愈**
- 开放 14 项独立功能复选框（构建期 `app.asar` 条件注入 + 运行期开关，保存于 `ui-prefs.json`）：
  1. 聊天内联视频 / 音频播放器 + B 站式垂直悬浮倍速菜单（`2.0x`–`0.5x`）；
  2. 图片画廊、表格排版与灯箱放大；
  3. 图片一键复制与下载；
  4. 全渠道图片 / 文件粘贴拖拽与纯图直发；
  5. 原生中文右键菜单；
  6. 输入框发送快捷键与追问模式；
  7. 多 AI（Claude / Antigravity / Cursor / Codex 等）实时额度状态挂件；
  8. Windows `/c:/` 与 `\\?\` 路径兼容修复；
  9. 快速退出与重开防闪退修复；
  10. 团队顶栏极简图标模式；
  11. 侧栏项目目录、置顶列表与全文搜索；
  12. 官方 Agents 连接/断开与限流自动重连；
  13. AI 分工与规则勾选面板；
  14. 子代理徽章、对话体量与一键清上下文。
- 4 层抗更新机制：`inspectAsarPatchState` 精确对齐检测、跨版本 ESM/CJS 自动降级、`createPatchGuardian` 10 秒轮询守护、便携开机自愈任务 `AionUi-Patch-Guard`（`scripts/ensure-aionui-patch.ps1`），以及 `app-updater.js` 更新前脏补丁保护（HTTP 409）。支持全选 / 仅媒体与路径 / 全不选一键还原原版。

**5 层内核隔离手机 5G 安全远程访问 (`aionui-bridge-plugin/server/aionui-remote-access.js`)**
- 零硬编码个人配置的一键部署：自动在用户自有 VPS 创建独立内核网络命名空间 `aion_ns` + cBPF/TUN 跨命名空间桥接（免 `xt_nat` 内核模块）、宿主机 `INPUT` 顶部双 `DROP` 防泄露与 `systemd` 周期守卫、低权限 `aionproxy` 运行 Caddy（`h1/h2`、`Alt-Svc "clear"`、`log output discard`、自动 Let's Encrypt HTTPS、`mTLS require_and_verify`），以及受限账号的 Unix Socket SSH 反向隧道。
- 按人独立现签 **现代版 (`modern`) + 兼容版 (`legacy`, PBE-SHA1-3DES)** 双格式 `.p12` 手机客户端证书，支持网页端一键下载、复制随机导入密码、秒级轮换作废旧证书，以及一键 **防泄露自检**。

**本地富媒体播放、CloudCLI 优化与自检加固**
- 新增 `/media-player.html` 与 `/api/__cb/local-media` HTTP Range `206` 本地媒体服务及 5G 移动端令牌代理。
- 增强 CloudCLI 流式响应解析、工具卡片展示与紧凑侧边栏分区布局；全套 `lint`、`check`、`test:win-all` 与 `test:selfcheck` 全部通过。

## Unreleased — layout cleanup + DockTerm rework

**Layout**
- Tab bar: one compact `终端 | 对话` switch (⌘E) instead of four separate DockTerm toggles; rarely used actions moved into a `⋯` menu; tabs show machine badge + title, middle-click closes.
- One context bar under the tabs for both views (machine · path · status · actions) replaces the CLI hint bar and the DockTerm sub-bar.
- Right panel and status bar use short labels; details moved to tooltips (per-node SSH latency, MCP failures, sync backlog).
- Narrow windows (≤1280px) get slimmer side panels.

**Sidebar with many machines**
- Machine filter is a wrapping chip row (with session counts) instead of a segmented control that silently overflowed; hidden when there is only one machine.
- Fixed project groups being squeezed and clipped when the list overflows (flex-shrink + overflow:hidden).
- The list no longer jumps back to the top on every background refresh.
- Machine sections in the "all machines" view can be folded; "clear filters" link; duplicate "全部" tag chip removed.

**DockTerm (conversation view)**
- Incremental transcript reading: the node returns only bytes appended since the last poll, pre-compacted (tool results/images dropped), and the browser receives deltas (`epoch`/`ver`) — no more 512 KB over SSH every second.
- Full history: older messages page in when scrolling to the top (`/api/chat-history`), with the scroll position anchored.
- Correct transcript resolution: exact Claude project slug (no more showing a sub-project's conversation in the root tab), the Claude process's real cwd and `--session-id`/`-r` flag, transcripts shown by other tabs are excluded, `/clear` is followed. New tabs launch `claude --session-id <tab id>`.
- Status is read from the visible tmux pane only (stale "esc to interrupt" in scrollback no longer pins "working"); permission prompts show the whole dialog (command, diff) and support multi-select and free-text answers.
- Keyed rendering: messages are rendered once and updated by id, so text selection, scroll position and expanded blocks survive polling; reading older messages is never interrupted by auto-scroll; "N 条新消息" jump button.
- New Markdown renderer: fenced code with language + copy, headings inside paragraphs, nested/task lists, quotes, links, tables in a horizontal scroller.
- Composer: optimistic "sending" bubble, Enter delay scaled to paste size (long prompts were sometimes never submitted), Esc only interrupts when Claude is busy, ↑ history never overwrites a draft, confirm before sending to a shell without Claude, number keys answer prompts.
- Adaptive polling (1 s busy / 2 s idle / paused in background), per-tab view mode remembered across reloads.

**DockTerm: images, files, usage, model**
- Images in the conversation are shown inline: pasted screenshots (read from the node's transcript on demand and cached on the Mac), images returned by tools (e.g. `Read` of a PNG, screenshot MCP tools), `![](path)` and image paths mentioned in replies. Click for a full-size viewer.
- File paths in replies, user messages and tool rows (`Read`/`Edit`/`Write`) are links: click previews on the right, ⌘-click opens with the Mac app, ⌥-click reveals in Finder; CAD/EDA/office files open in their app directly.
- Everything is previewed/opened from the Mac's disk: the Syncthing mirror when the file is there, otherwise a one-time SSH copy into `~/.takt-ai/cache` (re-used while size/mtime are unchanged, pruned after 7 days). `open` only launches documents; code opens in the text editor; anything executable is only revealed.
- Usage (5-hour + weekly, like `/usage`) as two small rings inside the composer (yellow ≥ 75, red ≥ 90): fetched by the node from Anthropic's usage endpoint with its own Claude login when the conversation view opens and every 10 minutes — nothing is typed into the terminal and the token never leaves the node.
- Model + effort switch under the composer: shows what the conversation is actually using (from the latest reply), the model list (with supported effort levels) is fetched once per node; switching runs `/model` / `/effort` in that session, refused while Claude is busy.

**DockTerm: attachments, typing while Claude works, sidebar**
- Paste (⌘V) or drop images and files into the conversation: they appear as chips above the input (image thumbnails, file type + size, × to remove, click a failed one to retry) and upload immediately over SSH to `<session cwd>/.takt/uploads/` (git-ignored via a `*` .gitignore). Sending appends their paths so Claude reads them; sent messages show the attachments instead of the raw paths. Rich text that only carries a rendered picture (Excel, Word) still pastes as text.
- Typing while Claude works: the macOS app no longer moves keyboard focus to the hidden native terminal when the conversation view sends input (conversation input now goes through tmux on the node; the Swift side only focuses a visible terminal). Messages sent while Claude works are marked "排队中"; sending is held back while a permission prompt is open.
- Terminal-output image cards no longer pop up over the conversation view, and paths with dotted folders (`.takt/uploads`, `.cache`) are recognised.
- Sidebar hides sessions that never got a real title (opened but never used: "会话 1a2b3c4d", "<project> · 终端" …); they appear with their first prompt as title once used. Renamed sessions always show; Claude Code's own `ai-title` is used when a session has no text prompt.

**DockTerm: stuck "Pasting…", stale "排队中", menus under the terminal**
- Attachments are sent as `[附件] <path>` lines. A bare image path on its own line made Claude Code inline the image: it looks up the clipboard (`xclip -o`, which hangs forever on nodes where `xclip` is a copy-only shim, leaving "Pasting…" on screen) and drops any Enter that arrives meanwhile, so the message was never sent. Old messages with bare paths still render as attachments.
- Submitting a paste waits on the node until Claude Code's "Pasting…" footer is gone before pressing Enter; if it never clears (8 s), Enter is left out and the bubble turns red ("没有提交 · Claude Code 停在「Pasting…」") instead of pretending to be queued.
- Messages typed while Claude works are mostly handed over mid-turn as `queued_command` records, not user records: they are now shown in the conversation and clear their "排队中" bubble. A bubble that still has no transcript entry after Claude has been idle for 8 s is removed with a hint to look at the terminal.
- Attachments upload into the folder the Claude process actually runs in (falls back to the tab's folder), so Claude can read them without a permission prompt.
- Tag and ⋯ menus open at the top level of the page; menus from the sidebar stay inside the sidebar, and any dialog (incl. appearance settings) or menu that overlaps the macOS app's native terminal hides it while open — HTML can't be drawn over that native view.
- Machines in the sidebar (filter chips, machine headers) use a small server icon with a status dot instead of a plain dot, so they no longer look like project tags.

**Security**
- Restored the documented Host/Origin guard (HTTP + WebSocket) that went missing in `efd9650`: web pages can no longer drive the workbench API or type into terminals.
- HTML/SVG previews are served with a CSP sandbox so a page from a node can't call the workbench API.

**Fixes**
- Web terminal no longer duplicates its history on every reconnect; an ended session shows a notice and reconnects on key press.
- macOS app: implement JS `alert/confirm/prompt` panels (previously `confirm()` always returned false, e.g. deleting a session never worked).
- "桌面分屏" button crashed on missing elements.

## 1.0.0 — first public release

- Multi-node workbench: any number of Linux hosts, each with its own local mirror folder, Syncthing folder and MCP tunnel.
- Codex-style sidebar: machine switch, projects → conversations, tags with colour filter, "see all" folding, rename/delete.
- Local SQLite state store — the sidebar is served from the database and never loses entries when a server is offline.
- Persistent terminals (ssh + tmux) with auto-reconnect; native SwiftTerm engine in the macOS app, xterm.js/node-pty in the browser.
- Local file mirror with instant preview, drag & drop in/out of the terminal.
- One-click node provisioning including **automatic two-way Syncthing pairing**.
- Local MCP server with 23 tools, reverse-tunnelled to every node; generic multi-node watchdog with tunnel self-heal.
- Security hardening: loopback-only servers, Host/Origin validation, bearer-token auth on MCP, `mac_host_exec` = ask by default.
- Scripts: `install`, `start`, `stop`, `doctor`, `build-app`, `remote-bootstrap`.
