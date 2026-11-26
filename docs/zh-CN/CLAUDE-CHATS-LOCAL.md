# Claude 对话直接存本机

更新：2026-11-17

## 做什么

VPS 上 Claude Code 默认把对话写在 `~/.claude/projects/*.jsonl`，会占满小盘。云桥台（ClaudeBridge）把该目录 **sshfs 挂到本机**：

- 本机实体目录：`$CLAUDEBRIDGE_HOME/claude-chats/<nodeId>/`（默认 `~/.claudebridge/claude-chats/<nodeId>/`，自动兼容 `~/.takt-ai`）
- 本机环回 SFTP（仅 `127.0.0.1`）+ SSH `-R` 暴露到 VPS
- VPS：`sshfs takt@127.0.0.1:/ ~/.claude/projects`

Claude 读写仍走「本地路径」，字节落在你的电脑。凭据 / `~/.claude.json` 仍留在 VPS。

## 怎么用

1. 先让节点有可用 `sshHost`（配置向导连上 VPS）。
2. 打开 **设置** → **Claude 对话存本机** → **挂载对话目录**。
3. 远端需能安装 `sshfs`（Debian/Ubuntu：`sshfs` + `fuse`）。
4. 状态显示「已挂载 · 直达本机」后再在 VPS 开 Claude。

挂载断开时：**不会**自动改回往 VPS 磁盘狂写；请恢复隧道后重新挂载。

## API

- `GET /api/claude-chats/status`
- `POST /api/claude-chats/mount` body: `{ "nodeId": "node-1" }`
- `POST /api/claude-chats/unmount` body: `{ "nodeId": "node-1" }`
