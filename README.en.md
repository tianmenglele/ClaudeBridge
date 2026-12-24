<div align="center">

<img src="docs/assets/hero-banner-v11.png" alt="ClaudeBridge Hero Banner" width="100%" />

<br/><br/>

[![Latest Release](https://img.shields.io/github/v/release/tianmenglele/ClaudeBridge?style=flat-square&color=3B82F6&label=Latest)](https://github.com/tianmenglele/ClaudeBridge/releases/latest)
[![Windows Portable](https://img.shields.io/badge/Windows%20x64-Portable%20ZIP%20(No%20Node%20Needed)-10B981?style=flat-square)](https://github.com/tianmenglele/ClaudeBridge/releases/latest)
[![Auto Update](https://img.shields.io/badge/GitHub-Auto%20Update%20%26%20Push-F59E0B?style=flat-square)](#3-step-quick-start)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](LICENSE)

[简体中文](README.md) · **English** · [Download Portable](https://github.com/tianmenglele/ClaudeBridge/releases/latest) · [Setup](docs/SETUP.md) · [Architecture](docs/ARCHITECTURE.md) · [Configuration](docs/CONFIGURATION.md) · [MCP Tools](docs/MCP-TOOLS.md) · [Security](docs/SECURITY.md)

</div>

---

## See It in Action

**ClaudeBridge (云桥台)** is a **local-first, privacy-isolated** modular workbench and SSH bridge hub for remote **Claude Code**, **AionUi**, and **CloudCLI**: **your source code, media assets, and chat archives stay on your local disk, while model compute and network egress run strictly inside your Linux VPS**.

<div align="center">
  <img src="docs/assets/demo-tour-v11.gif" alt="ClaudeBridge v1.1.0 Interactive Tour GIF" width="94%" />
  <br/>
  <sub>Live Tour (v1.1.0 real UI capture, sanitized): Overview → Modular AionUi 14-Feature Patch Toggles → 5-Layer 5G mTLS & Dual .p12 Certs → Local Dirs & Chats → Privacy Shield Bridge → Updates</sub>
</div>

---

## How It Works

<div align="center">
  <img src="docs/assets/architecture-visual-v11.png" alt="ClaudeBridge Architecture & SSH Tunnels" width="100%" />
</div>

<details>
<summary>Expand text architecture diagram (Mermaid)</summary>

```mermaid
flowchart LR
  subgraph PC["Local Workstation (Windows / macOS)"]
    EXE["ClaudeBridge.exe / Browser\n(WinForms + WebView2 · zh-CN / en)"]
    WB["Workbench Server :3080\nModular Clients · Media · Quota Proxy"]
    AION["AionUi Desktop/WebUI :25808\n(ACP Stealth Bridge · 14-Feature Patch + Guard)"]
    CLIPROXY["CloudCLI Bridge Proxy :3001\n(127.0.0.1 default; opt-in LAN/Tailscale QR)"]
    MCP["Local MCP Server :18765\nPrivacy Shield · Godot · Blender"]
    SOCKS["Ephemeral SOCKS5 Reset Browser\n(Fail-Closed Chrome/Edge profile)"]
    LOCAL[("Local Projects, Media & Chats\n~/.claudebridge · _extra_dirs")]
    EXE <--> WB
    WB <--> AION
    WB <--> CLIPROXY
    WB --- LOCAL
    MCP --- LOCAL
    WB --> SOCKS
  end

  subgraph VPS["Remote Linux VPS (Compute & Egress)"]
    NS["5-Layer Isolated NetNS aion_ns\n(cBPF + TUN · Zero-Log Caddy mTLS)"]
    CCLI["Per-User CloudCLI :3101..3115\n(External AGPL-3.0 process)"]
    TMUX["tmux + Claude Code\n(incl. Media Guide Sync)"]
    EG(("VPS Egress\nOAuth Quota · claude.ai"))
    CCLI --> TMUX
    TMUX --> EG
  end

  PHONE["Phone 5G / Remote Browser\n(Modern & Legacy .p12 mTLS)"] -- "HTTPS + mTLS" --> NS
  AION <-- "Restricted Unix Socket\nssh -R" --> NS
  CLIPROXY -- "ssh -L (Loopback Tunnel)" --> CCLI
  WB -- "ssh -tt / SFTP" --> TMUX
  MCP -. "ssh -R 18765 (Reverse MCP)" .-> TMUX
  SOCKS -. "ssh -D (Dynamic SOCKS5)" .-> EG
```

</details>

### Modular Architecture

- **ClaudeBridge Core (`server/`, `mcp-server/`, `scripts/`)**: multi-VPS SSH workbench, setup wizard, Privacy Shield, ACP stdio bridge, **43 MCP tools** (`takt-local-tools` primary, legacy macOS `mac-industrial` compatibility), unlimited incremental VPS chat sync & 3-gate cold archival (`vps-chats-sync`), and a clean default data directory `~/.claudebridge/` (legacy `~/.takt-ai/` preserved automatically if present).
- **Bundled AionUi Plugin & Patches (`plugins/aionui-bridge-plugin/`, mirrored from [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin))**: repo checkouts, GitHub Download ZIP, and Release portable ZIPs all ship with the complete AionUi plugin and patches out of the box (14 UI/media patches, team roles & native fast guard, live SSE activity hub, 4-pool model routing, DB slimmer, side-question interject, and 5G mTLS remote access). Toggle, update, or uninstall from `/modules` (maintainers sync updates via `npm run sync:plugin`); ClaudeBridge still runs 100% standalone when disabled.
- **Optional `integrations/` Directory**: isolates `integrations/cloudcli/` and `integrations/collab/`; `integrations/friday/` is shielded by default and only enabled when `CLAUDEBRIDGE_ENABLE_FRIDAY=1` is set.

---

## Visual Tour

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-home-v11.png" alt="Overview Dashboard & Multi-Client Switcher" width="100%" />
      <br/><b>Overview Dashboard</b>: Masked VPS status, live 5h/7d OAuth quota, extension client status (AionUi ready), VPS disk cleanup, and workspace summary on one screen (Friday is hidden and shielded by default behind <code>CLAUDEBRIDGE_ENABLE_FRIDAY=1</code>).
    </td>
    <td width="50%">
      <img src="docs/assets/screen-modules-v11.png" alt="Modules Hub & Customizable 14-Feature AionUi Patch" width="100%" />
      <br/><b>Modules Hub · 14-Feature AionUi Patch</b>: Toggle inline video + speed menu, gallery/table lightbox, copy/download, universal paste, localized context menu, composer prefs, path & quit-relaunch fixes, compact team tabs, sidebar folders/search, agent auto-reconnect, quota & role widgets, and subagent efficiency viz, plus logon auto-heal.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-remote-v11.png" alt="5-Layer Isolated 5G Mobile mTLS Access" width="100%" />
      <br/><b>5G Mobile Remote (5-Layer mTLS)</b>: Zero-hardcoded one-click deploy to any VPS, download modern & legacy <code>.p12</code> bundles, rotate/revoke client CAs, and run an automated leak audit.
    </td>
    <td width="50%">
      <img src="docs/assets/screen-settings-v11.png" alt="Directories & Settings" width="100%" />
      <br/><b>Directories & Settings</b>: Per-project <code>1 main dir + multi extra subdirs</code> (<code>_extra_dirs</code>) and local SFTP chat archives kept off the VPS.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-bridge-v11.png" alt="Local Bridge" width="100%" />
      <br/><b>Local Bridge (Scheme A)</b>: Reverse MCP over <code>ssh -R :18765</code> with Privacy Shield and allowlisted <b>Godot / Blender / custom CLI</b> tools — zero arbitrary host shell.
    </td>
    <td width="50%">
      <img src="docs/assets/screen-updates-v11.png" alt="Updates & Auto-Upgrade" width="100%" />
      <br/><b>Updates & Rule Sync</b>: GitHub Releases SHA-256 self-update alongside VPS Claude / CloudCLI upgrades and upstream rule sync.
    </td>
  </tr>
</table>

---

## 3-Step Quick Start

<div align="center">
  <img src="docs/assets/workflow-3steps-v11.png" alt="3-Step Quick Start Workflow" width="100%" />
</div>

### Option A: Ready-to-Run Portable ZIP (Recommended — Zero Preinstall)

1. Download **`ClaudeBridge-win-x64-v*.zip`** from **[GitHub Releases](https://github.com/tianmenglele/ClaudeBridge/releases/latest)** and extract it anywhere.
2. Double-click **`ClaudeBridge.exe`** inside the folder (bundles a portable `Node.js` runtime and production dependencies; preserves any existing `~/.claudebridge` or `~/.takt-ai` configuration).
3. **Automatic Update Push**: Background polling checks GitHub every 30 minutes and notifies you via system tray balloon & home banner — go to **Updates** → **Update & restart now** for SHA-256 verified hot replacement.

### Option B: Build from Source (Windows)

```powershell
git clone https://github.com/tianmenglele/ClaudeBridge.git
cd ClaudeBridge
npm install
npm run build:win     # Publishes single-file ClaudeBridge.exe to root & winapp/publish
# Or run `npm run pack:win` to create a portable ZIP in dist\
```

Double-click **`ClaudeBridge.exe`** at the repository root, finish the 3-step Setup Wizard, click **Launch workbench** to open `127.0.0.1:3001`, toggle **`EN / 中`** anytime, and minimize to the system tray to keep tunnels alive.

### Option C: Headless CLI Services (Windows / macOS / Linux)

```powershell
# Windows PowerShell
npm install
npm run start:win     # Open http://127.0.0.1:3080/
npm run stop:win      # Stop local daemons cleanly (remote tmux stays alive)
```

```bash
# macOS / Linux
npm install
bash scripts/start.sh # Open http://127.0.0.1:3080/
```

---

## Advanced: Modular AionUi Patch & 5G mTLS Mobile Access

If you also use **AionUi**, these local enhancements and zero-leak mobile remote tools are packaged in the optional [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin) — install, update, toggle, or uninstall it in one click from `/modules` (or run it standalone):

1. **Customizable 14-Feature AionUi Patch (Home → *Customize patch…* or `/modules`)**:
   - Grouped into *Fixes & UX*, *Media & UI*, and *Widgets*, independently toggle: **inline video/audio playback + Bilibili-style vertical speed menu (`0.5x–2.0x`)**, **gallery/table typography & lightbox**, **one-click image copy & download**, **universal image/file paste & drag-drop**, **native Chinese/localized context menu**, **composer send shortcut & follow-up mode**, **live multi-AI quota widget**, **Windows path compatibility fix**, **fast quit/relaunch race fix**, **compact team icon tabs**, **sidebar project folders, pinned list & full-text search**, **official Agents connect/disconnect & rate-limit auto-reconnect**, **AI team roles & protected-rules panel**, and **subagent badge, conversation size & one-click context clear**.
   - **4-Layer Update Resilience**: save custom toggles with optional Windows logon auto-heal (`AionUi-Patch-Guard`), 10s watchdog polling, cross-version ESM/CJS fallback, and pre-update dirty-patch protection (or uncheck all to restore vanilla AionUi).
2. **5G Mobile Remote Access (`Modules → Mobile 5G remote`)**:
   - Click **Deploy to VPS** to automatically provision a restricted tunnel user, isolated network namespace (`aion_ns` + cBPF/TUN bridge), host top-priority `DROP` firewall guard, unprivileged Caddy (`0` access logs + automatic Let's Encrypt HTTPS via generated `sslip.io` or custom domain + strict mTLS), and dual `.p12` client bundles (`modern` for iOS 15+/Android 11+, `legacy` with PBE-SHA1-3DES for older Android devices).
   - Download `.p12` bundles, copy import passwords, rotate/revoke client CAs in one click, and run an automated leak audit right from the UI.

---

## Core Capabilities & Security Model

| Pillar | What It Solves | How It Works |
|---|---|---|
| **Modular Client Hub (`/modules`)** | Run or combine clients on demand | Manage native SSH terminal, one-click install/update/toggle/uninstall for optional `aionui-bridge-plugin`, and optional `integrations/cloudcli` & `integrations/collab` (`integrations/friday` is shielded by default behind `CLAUDEBRIDGE_ENABLE_FRIDAY=1`); disabled modules never auto-start |
| **Customizable AionUi Patch & Guard** | Keep media, paste & UX across updates | 14 independent feature toggles injected into `app.asar`, backed by logon auto-heal, watchdog polling, cross-version fallback & one-click restore |
| **5-Layer Isolated 5G Mobile mTLS** | VPN-free mobile access with zero leaks | Isolated `aion_ns` + cBPF/TUN + host `DROP` + zero-log Caddy mTLS + Unix Socket SSH tunnel + per-user dual `.p12` issuance & rotation |
| **Local Rich Media & Guide Sync** | Smooth video/image streaming in chat | HTTP Range `206` streaming over `/api/__cb/local-media` plus one-click VPS `CLAUDE.md` media guidance sync |
| **Privacy Shield** | Keep paths, chats & hostnames off VPS | `mcp-server/privacy-shield.js` virtualizes authorized folders to `/workspace`, `/extra/<alias>`, and `/chats`, masks drives/usernames, and blocks `.ssh` traversal |
| **Scheme A MCP Bridge** | Safe remote access to local engines | Reverse `ssh -R 18765` + Bearer token (`0600`) exposes **43 MCP tools** (`takt-local-tools`, legacy `mac-industrial` compat) for file ops, **Godot**, **Blender**, and allowlisted binaries while keeping host shell disabled |
| **Incremental Chat Sync & Archival** | Keep full histories locally without truncating | `vps-chats-sync` streams 64 MB chunks with independent offset tracking (compatible with `chats-jsonl-slim`) and 3-gate verified cold archival off the VPS |
| **Live Quota Overlay** | Track limits right inside CloudCLI | Injects `claudebridge-quota.js` onto `:3001`, queries Anthropic OAuth via VPS egress only (60s cache), and adds a Codex-style model + reasoning-effort picker |
| **VPS Disk Guard & Liveness** | Stop small VPS disks from filling up | One-click cleanup of old Claude CLI builds/npm/journal/apt caches, plus manual `journald`, `logrotate`, and `swap / earlyoom` guards |
| **Fail-Closed Reset Browser** | Isolated access to `claude.ai/settings/usage` | Spawns a dedicated Chrome/Edge instance routed strictly over ephemeral VPS SOCKS5 (`MAP * ~NOTFOUND`), loopback-only (`403` for LAN clients) |
| **Migration-Free Compatibility** | Zero-effort upgrades from TAKT setups | Uses `~/.claudebridge` by default while automatically detecting and preserving `~/.takt-ai` and `TAKT_*` environment variables |

---

## Acknowledgments & Inspirations

**ClaudeBridge (云桥台)** stands on the shoulders of the open-source projects and engineering ideas below. We are deeply grateful to their authors and strictly honor every upstream license boundary:

| Project / Inspiration | License | What We Learned & Adopted | License Boundary & Implementation |
|---|---|---|---|
| **[TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC)** | MIT | Upstream multi-machine Claude Code workbench foundation, SSH wizard, and host-key verification flow | Extended under MIT with the Windows native shell, Privacy Shield, and GitHub auto-updater |
| **[CloudCLI / claudecodeui](https://github.com/siteboon/claudecodeui)** | AGPL-3.0 | Streamlined web workbench UX, single clear next step onboarding, and opt-in tool discipline | **Strict AGPL isolation: zero source bundled or copied.** Connected only as an external standalone process via `ssh -L` tunnel with a lightweight client overlay |
| **[Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)** | GPL-3.0 | Local / VM / VPS route separation, memory budgeting, `swap` / `earlyoom` liveness practices, and never auto-executing C-tier firewall rules | **Strict GPL isolation: zero scripts or skills copied.** Practices re-implemented cleanly in original MIT code |
| **[safe-code](https://github.com/Muchuaner/safe-code)** | MIT | One-click VPS locale/timezone helpers, loopback-only `noVNC` access, and clean tunnel tooling ideas | Independently implemented in `env-safecode.js` alongside local directory routing |
| **OpenAI Codex Picker UX** | Design reference | Compact combined model & reasoning-effort (`effort`) switcher ergonomics | Clean custom frontend implementation driving Claude `--model` and `--effort` |
| **FAswitch Concepts** | Closed source | Read-only awareness of local proxy settings and network egress consistency | Inspired read-only diagnostics in Environment Monitor & Network Rescue only |

Thanks as well to the foundational libraries powering this project: **[AionUi](https://github.com/iOfficeAI/AionUi)** (Apache-2.0 · multi-AI desktop client via ACP Stealth Bridge), **[Caddy](https://github.com/caddyserver/caddy)** (Apache-2.0), **[xterm.js](https://github.com/xtermjs/xterm.js)** (MIT), **[node-pty](https://github.com/microsoft/node-pty)** (MIT), **[ssh2](https://github.com/mscdex/ssh2)** (MIT), **[ws](https://github.com/websockets/ws)** (MIT), **[SwiftTerm](https://github.com/migueldeicaza/SwiftTerm)** (MIT), **[tmux](https://github.com/tmux/tmux)** (ISC), **[Syncthing](https://syncthing.net)** (MPL-2.0), and **Microsoft Edge WebView2**. Full notices live in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

---

## Development & Verification Scripts

| Command | Purpose |
|---|---|
| `npm run lint` / `npm run check` | Run ESLint and syntax validation across JS & shell scripts |
| `npm run test:core` | Run standalone core unit test suites (without `aionui-bridge-plugin`) |
| `npm run test:win-all` | Run core + plugin integration automated test suites (wizard/security/CSP/SFTP/auto-updater) |
| `npm run test:selfcheck` | Run isolated full-page dashboard & API self-check (`work/ui-dashboard-selfcheck.js`) |
| `npm run build:win` / `npm run pack:win` | Publish `ClaudeBridge.exe` or build zero-preinstall portable ZIP archive |
| `npm run doctor:win` | Diagnose local Node runtime, SSH host keys, tunnels, and node health |
