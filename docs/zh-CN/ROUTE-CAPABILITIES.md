# 按路线划分的能力（参考外部工具后的自研实现）

## 参考来源与许可边界

| 来源 | 学到什么 | 云桥台（ClaudeBridge）怎么做 |
|---|---|---|
| [siteboon/claudecodeui](https://github.com/siteboon/claudecodeui)（CloudCLI，**AGPL-3.0**） | 本机/远程网页管 Claude 会话、隧道打开 | **不内嵌源码**；本机给 npm/npx 命令；远程可选装 + `SSH -L 3001` |
| [Muchuaner/safe-code](https://github.com/Muchuaner/safe-code)（**MIT**） | VPS 一键环境、中文/时区、CloudCLI 隧道、远程桌面、目录同步思路 | 自研脚本：zh locale、timezone、noVNC、CloudCLI 启停；目录同步继续用 Syncthing |
| `FAswitch-Setup-v3.1.17.exe`（闭源） | 本机代理档案、出口/时区一致性、多账号 | **只吸收**：本机监测/急救对代理与出口的只读感知；**不**做多账号档案、登录钩子、降智/KYC |

## 本机路线（local）

- 监测、急救、本机 Node/Claude 提示
- 可选：本机 CloudCLI 安装说明（AGPL）
- **不显示**：远程桌面、远程 CloudCLI 安装、远程时区/中文、swap/earlyoom 远程项

## 虚拟机 / VPS（vm / vps）

- SSH、指纹、预检、清单安装
- 可选：保活、noVNC、中文环境、时区、远程 CloudCLI、临时 BBR
- 本机侧监测/急救仍可用（代理坏了先修本机）

入口：`/tools.html`（可预览三条路线）、向导第一步路线卡片下的能力摘要。

## 上游更新检测与规则同步

在「能力」页可对上述 GitHub 参考仓库点 **检查更新** / **同步规则**：

| 动作 | 做什么 | 不做 |
|---|---|---|
| 检查更新 | 读 GitHub 最新提交 / 发布；CloudCLI 另查 npm `latest` | 不改本机文件 |
| 同步规则 | 拉取 README 到 `$CLAUDEBRIDGE_HOME/upstream/rules/`（默认 `~/.claudebridge`，兼容 `~/.takt-ai`），抽出保活/选路/隧道等**实践摘要**，写入能力页「边界」 | **不**把 AGPL/GPL 源码并入云桥台；**不**自动改安装脚本 |

状态落在 `$CLAUDEBRIDGE_HOME/upstream/state.json`。可选环境变量 `CLAUDEBRIDGE_GITHUB_TOKEN`（或 `TAKT_GITHUB_TOKEN` / `GITHUB_TOKEN`）提高 API 限额。FAswitch 为本地闭源安装包，无法用 GitHub 检测。
