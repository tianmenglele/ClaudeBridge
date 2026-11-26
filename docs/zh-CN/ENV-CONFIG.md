# 环境配置（路线选择 + 保活增强）

更新：2026-11-11

## 目标

在云桥台（ClaudeBridge）准备向导上，让用户**自选运行路线**（本机 / 虚拟机 / VPS）与偏好，并补齐环境**保活与分级授权**：预检不只看 Node/Claude，还看内存、swap、earlyoom、BBR、防火墙状态；安装清单区分 A/B/C 档，C 档永不自动执行。

## 路线（用户自选）

三条并列，不是升级顺序：

| 路线 | Claude 跑在哪 | 是否 SSH | 后续步骤 |
|---|---|---|---|
| 本机（Windows） | 本机 | 否 | 路线 → 本机预检 → 清单 → 授权 → 完成 |
| 虚拟机（VM） | 客机 Linux | 是 | 路线 → SSH → 指纹 → 预检 → 清单 → 授权 → 完成 |
| 云服务器（VPS） | 已有 VPS | 是 | 同上 |

偏好（均可改）：项目源（本机目录 / 远程目录）、是否自动装 Node·Claude、远程基础包、git、保活建议、临时 noVNC、临时 BBR。本机路线会关闭远程专属项；缺 Node/Claude 标为需你本人安装，不自动改 Windows。

- `server/env-routes.js`
- API：`GET /api/wizard/routes`、`POST /api/wizard/set-route`

## 与 Claude-Guardian 的关系

[Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian) 是 **GPL-3.0** Skill，侧重本机 / VM / VPS 选路、出口 IP、防火墙与线路优化经验。

云桥台（ClaudeBridge）是 **MIT**。本轮**没有**把 Guardian 的脚本或 Skill 目录拷进仓库，只吸收其公开文档中的工程实践（内存预算、swap、earlyoom、防火墙属锁死风险档），用项目自有代码实现：

- `server/env-liveness.js`
- `server/vps-wizard.js` 预检扩展、`applyPlanOptions`、swap/earlyoom/git 执行器
- 向导 UI：保活卡片 + 可选框 + 档位列

若需要完整 Guardian 访谈 / 防火墙脚本 / 出口判定，请单独安装该 Skill，并遵守其 GPL 与授权边界。

## 向导行为摘要

| 步骤 | 增强 |
|---|---|
| 环境检查 | 只读采集内存/swap/earlyoom/BBR/ufw/OOM 记录，生成保活等级 |
| 变更清单 | 核心项 + 可勾选 B 档保活项；C 档仅说明 |
| 确认 | 勾选变化会重算确认令牌 |
| 验证 | 增加 `envHealth` 快照（不作为进入完成的硬门禁） |

## API

- `POST /api/wizard/plan-options` body: `{ "selectedOptionalIds": ["swapfile","earlyoom","git","novnc_stack","bbr_temp"] }`
- `POST /api/wizard/firewall-preview` body: `{ "adminNet": "203.0.113.7/32", "sshPort": 22 }` → 只返回预演文本，`autoExecute: false`

## 第二轮（env2）

- 预检增加出口 IP、BBR 可用列表、noVNC 是否已装
- B 档可选项：`novnc_stack`（Xvfb+x11vnc+noVNC，仅 `127.0.0.1`）、`bbr_temp`（临时 BBR，不写 sysctl.d）
- 授权页提供 SSH `-L 6080` 转发命令复制
- C 档防火墙：页面生成预演，**永不自动 enable**

## 本机网络急救

独立页 `/rescue.html`（顶栏「急救」）：

- 只读检查：用户系统代理、PAC、WinHTTP、常见代理进程名
- 确认后：保存快照 → 清理用户系统代理 / 重置 WinHTTP
- **不**结束 Clash/VPN 进程，**不**改防火墙/sshd
- API：`GET /api/rescue/inspect`、`POST /api/rescue/apply`（`confirm=true` + `action`）
- 实现：`server/env-rescue.js`

向导默认仍不自动改系统代理；急救是给「自己改乱了 / 装过其它一键环境残留」用的自救入口。

## 测试

```powershell
node tests/wizard-env-liveness.js
node tests/wizard-env-desktop.js
node tests/wizard-routes.js
node tests/wizard-env-rescue.js
node tests/wizard-mock.js
node tests/wizard-negative.js
```

均不连接真实 VPS。
