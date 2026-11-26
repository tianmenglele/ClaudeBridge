# ClaudeBridge Windows 桌面壳（真正的 PE GUI .exe）

本目录用本机已有 `dotnet` SDK 编译生成 **WinExe / x64** 程序 `ClaudeBridge.exe`，
通过 **Microsoft Edge WebView2** 嵌入现有 Web UI（不是 IE WebBrowser，不是把 .cmd/.ps1 改后缀）。

## 诚实边界

- 这是 **嵌入 Web UI 的桌面壳**，复用项目内 Node 服务（`scripts/start.ps1` / `stop.ps1`）。
- **不是**把整个 Node 后端重写成纯原生客户端；也 **不是** 单文件离线便携包（仍需系统 Node.js + 项目 `npm install`）。
- **不**打包用户 `CLAUDEBRIDGE_HOME` / `~/.takt-ai` / 密钥 / token；**不**连接 VPS；**不**自动 provision。
- 退出默认 **会**停止本机 workbench/MCP（`stop.ps1`，含本仓库孤儿 node）。若要关掉窗口仍留服务，启动时加 `--keep-services`。

## 依赖

| 组件 | 说明 |
|------|------|
| .NET 8 Windows Desktop 运行时 | 开发机构建用 SDK；运行可用 framework-dependent 或 self-contained |
| WebView2 Fixed Runtime | 放在项目根 `WebView2Runtime\`（由 `winapp/webview2-fixed` 展开，微软官方 CAB） |
| Node.js | PATH 中的 `node.exe` |
| 项目 `node_modules` | 需已 `npm install` |

## 构建

```bat
winapp\build.cmd
```

产物：

- 项目根目录 `ClaudeBridge.exe`（以及 publish 目录下的依赖/runtime）
- `WebView2Runtime\`（Fixed Version，若构建脚本已展开）

## 自检（无 GUI）

```bat
ClaudeBridge.exe --self-check --out %TEMP%\claudebridge-exe-selfcheck.json
```

## 许可证

与主项目相同：**MIT**。WebView2 Runtime 遵循 Microsoft 分发条款（见下载 SOURCE.json）。
