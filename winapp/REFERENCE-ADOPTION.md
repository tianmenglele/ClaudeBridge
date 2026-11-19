# 参考 claudecodeui / CloudCLI 的采用说明（非代码移植）

来源（公开文档，未克隆仓库、未复制源码/图标）：
- https://raw.githubusercontent.com/siteboon/claudecodeui/main/README.md
- https://github.com/siteboon/claudecodeui/ （LICENSE: AGPL-3.0-or-later）
- https://cloudcli.ai/open-source

## 核实到的对方实际宣传能力（以 README 为准，非我们臆测）
- 主界面以项目总览 + 聊天为主；另有终端、文件树、Git、会话管理（README Features / Screenshots 文案）。
- 工具默认关闭、需在设置里按需打开（Security & Tools）。
- 许可证为 **AGPL-3.0-or-later**（修改并以网络服务提供需开放源码）。

## 采用 / 保留 / 不采用（独立实现通用交互，不移植对方代码）

1. **采用**：单一首要下一步（减少并列工程按钮）——我们把新手条改成「接下来只做一件事 / 开始：配置已有 VPS」；桌面壳顶栏收成「开始使用 / VPS 向导 / 刷新 / 更多」。
2. **采用**：高级项折叠——向导里私钥路径继续折叠；状态条不再展示 platform= / MCP token / idle 原文。
3. **保留**：TAKT v9 指纹确认 + 变更清单确认 + 不静默安装 + loopback——这是本产品安全边界，对方 README 未等价描述为同一向导。
4. **不采用**：整体换成对方 React 聊天/文件树/插件生态——AGPL 传染风险 + 与本仓库 MIT 工作台/SSH 向导目标不同；且用户要的是易用引导，不是换一套产品。
5. **不采用**：把聊天输入当作密钥收集区——与现有安全确认路径冲突；凭据仍只走向导受控字段且不保存口令。

记录时间：2026-11-09 Asia/Shanghai
