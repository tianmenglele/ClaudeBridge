<div align="center">

<img src="server/public/claudebridge-icon.svg" alt="ClaudeBridge Icon" width="76" height="76" />

# ClaudeBridge · 云桥台

**A local-first desktop workbench & privacy-isolated SSH bridge for remote Claude Code & CloudCLI.**

[English](README.md) · [简体中文](README.zh-CN.md) · [Setup](docs/SETUP.md) · [Architecture](docs/ARCHITECTURE.md) · [Configuration](docs/CONFIGURATION.md) · [MCP Tools](docs/MCP-TOOLS.md) · [Security](docs/SECURITY.md)

</div>

---

## Overview

**ClaudeBridge (云桥台)** bridges your **local Windows/macOS workstation** (code repositories, Godot/Blender engines, chat archives) with your **remote Linux VPS** (network egress and Claude Code / CloudCLI execution) while keeping source trees, local chats, and machine fingerprints off the remote host wherever possible.

### Key Capabilities

- **Local-First Code & Chat Archive + Privacy Shield**: Keep project workspaces and Claude chat history (`chatsDir`) on your local disk. Support per-project `1 main dir + multi extra subdirs` (`_extra_dirs` links & `.claude/settings.local.json`), while `mcp-server/privacy-shield.js` maps paths to `/workspace`, `/extra/<alias>`, and `/chats`, masks local drive letters/usernames/hostnames, and blocks `.ssh` traversal.
- **Scheme A Local MCP Bridge (`:18765`, Zero Host Shell)**: Reverse-tunnelled (`ssh -R`) local MCP tools let remote Claude read/edit authorized directories and invoke local **Godot**, **Blender**, or explicitly allowlisted binaries (`local_custom_tool_run`), while keeping unrestricted host shell execution disabled.
- **Live CloudCLI Quota Bar (`claudebridge-quota.js`)**: Seamlessly overlays a compact floating/expandable Claude OAuth usage bar onto the CloudCLI web UI (`127.0.0.1:3001`), querying Anthropic quota via the VPS egress only (60s server cache + cooldown timer) and tracking `5h` / `7d` / `Sonnet` / `Opus` / `Extra Usage` limits plus local token stats.
- **Opt-In Cross-Device Access (LAN / Tailscale + Offline QR)**: Bound strictly to `127.0.0.1` by default. Users can explicitly opt in (after acknowledging an explicit security warning dialog) to expose the local CloudCLI proxy to trusted LAN/Tailscale peers with a built-in offline QR generator (`claudebridge-offline-qr.js`) and persistent cross-device safety banner.
- **Fail-Closed VPS-Isolated Reset Browser (`Reset for free` & `/limit-reset`)**:
  - **Option 1**: Launches an isolated Chrome/Edge session routed fail-closed through an ephemeral VPS SOCKS5 SSH tunnel (`--proxy-server=socks5://127.0.0.1:<port>` + `--host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"`) with loopback-only control (`/__takt/open-reset-browser` rejects LAN requests with HTTP `403`).
  - **Option 2**: One-click copy `/limit-reset` for chat/terminal limit-reset cards.
- **Live Bilingual UI (`zh-CN` ↔ `en`)**: Instant `EN / 中` language switcher synchronized across the Web UI (`server/public/claudebridge-i18n.js`), CloudCLI quota overlay, and native WinForms shell (`winapp/ClaudeBridge/AppI18n.cs`), persisted to `~/.claudebridge/ui-prefs.json` (`locale`; automatically falls back to existing `~/.takt-ai`).
- **Windows Native Single-File Shell (`ClaudeBridge.exe`) + GitHub Auto-Update**: Obsidian dark `.NET 8` WinForms + WebView2 desktop shell with custom brand icon, taskbar `AppUserModelId`, compact system tray popup, automatic background GitHub Release checks (tray push + home banner + SHA-256 verified 1-click self-update), bundled portable Node runtime support, and seamless compatibility with existing `~/.takt-ai` configs.

---

## Architecture

```mermaid
flowchart LR
  subgraph PC["Local Workstation (Windows / macOS)"]
    EXE["ClaudeBridge.exe / Browser\n(WinForms + WebView2 · zh-CN / en)"]
    WB["Workbench Server :3080\nnode-pty · SQLite · Quota Proxy"]
    CLIPROXY["CloudCLI Bridge Proxy :3001\n(127.0.0.1 default; opt-in LAN/Tailscale QR)"]
    MCP["Local MCP Server :18765\nPrivacy Shield · Godot · Blender"]
    SOCKS["Ephemeral SOCKS5 Reset Browser\n(Fail-closed Chrome/Edge profile)"]
    LOCAL[("Local Projects & Chats\n~/.claudebridge · _extra_dirs")]
    EXE <--> WB
    WB <--> CLIPROXY
    WB --- LOCAL
    MCP --- LOCAL
    WB --> SOCKS
  end

  subgraph VPS["Remote Linux VPS (Compute & Egress)"]
    CCLI["Per-User CloudCLI :3101..3115\n(External AGPL-3.0 process)"]
    TMUX["tmux + Claude Code"]
    EG(("VPS Egress\nOAuth Quota · claude.ai"))
    CCLI --> TMUX
    TMUX --> EG
  end

  CLIPROXY -- "ssh -L (Loopback Tunnel)" --> CCLI
  WB -- "ssh -tt / SFTP" --> TMUX
  MCP -. "ssh -R 18765 (Reverse MCP)" .-> TMUX
  SOCKS -. "ssh -D (Dynamic SOCKS5)" .-> EG
```

---

## Quick Start (Windows)

### Option A: Ready-to-Run Portable ZIP (Recommended — Zero Preinstall)

1. Download **`ClaudeBridge-win-x64-v*.zip`** from **[GitHub Releases](https://github.com/tianmenglele/ClaudeBridge/releases/latest)** and extract it to any folder.
2. Double-click **`ClaudeBridge.exe`** inside the extracted folder (bundles portable Node.js runtime + dependencies; no extra install required).
3. Whenever a new GitHub Release is published, ClaudeBridge pushes a tray notification & home banner — open **Updates** → **Update & restart now** to download, verify SHA-256, and restart automatically.

### Option B: Build from Source

1. Build or obtain `ClaudeBridge.exe` (or package a full portable ZIP via `npm run pack:win`):
   ```powershell
   npm install
   npm run build:win
   ```
2. Double-click **`ClaudeBridge.exe`** at the repository root.
   - Starts local workbench (`127.0.0.1:3080`) and MCP server (`127.0.0.1:18765`) silently in the background.
   - Opens the **Overview** control center (or the 3-step **Setup Wizard** on first launch).
   - Click **Launch workbench** to open CloudCLI in your browser (`127.0.0.1:3001`), toggle **EN / 中** anytime in the sidebar/navbar, and minimize to the system tray to keep tunnels alive.

### Option B: Headless Node Services (CLI)

```powershell
# Windows PowerShell
npm install
npm run start:win
# Open http://127.0.0.1:3080/

# Stop background services cleanly
npm run stop:win
```

```bash
# macOS / Linux
npm install
bash scripts/start.sh
# Open http://127.0.0.1:3080/
```

---

## Development, Build & Verification Scripts

| Command | Purpose |
|---|---|
| `npm run lint` | Run ESLint across JS source & browser scripts |
| `npm run check` | Syntax-check Node entrypoints and shell scripts |
| `npm run test:win-all` | Run all 10 automated Windows/smoke/wizard/CSP/SFTP test suites |
| `npm run test:selfcheck` | Run isolated dashboard & UI self-check (`work/ui-dashboard-selfcheck.js`, temp `CLAUDEBRIDGE_HOME`) |
| `npm run build:win` | Publish `ClaudeBridge.exe` (`win-x64` single-file, synced to root + `winapp/publish`) |
| `npm run doctor:win` | Diagnose local dependencies, SSH host keys, tunnels, and node status |
| `powershell -ExecutionPolicy Bypass -File scripts/generate-app-icon.ps1` | Regenerate `.ico`, `256px` `.png`, and `.svg` brand icon assets |

---

## Security & Privacy Model

- **Loopback by default**: Workbench (`:3080`), MCP (`:18765`), and CloudCLI proxy (`:3001`) bind exclusively to `127.0.0.1` unless you explicitly enable cross-device access (`Host`/`Origin` validated; foreign cross-origin requests blocked).
- **Bearer token auth for MCP**: `~/.claudebridge/mcp-token` (or existing `~/.takt-ai/mcp-token`, mode `0600`) authenticates reverse-tunnelled `/mcp` calls from your remote node.
- **No host shell in Scheme A**: Remote Claude cannot run arbitrary local shell commands in Scheme A; access is confined to authorized project roots, virtualized `/extra/<alias>` paths, dedicated chat tools, and allowlisted Godot/Blender/custom tools.
- **Isolated reset browser**: Resets on `claude.ai/settings/usage` only launch when the VPS SOCKS5 tunnel is verified alive, and only from loopback requests (`/__takt/open-reset-browser` returns `403` for LAN clients).
- **State preservation & migration-free compatibility**: Fresh installs store runtime state under `~/.claudebridge` and read `CLAUDEBRIDGE_*` env vars, while automatically detecting and preserving any existing `~/.takt-ai` directory and `TAKT_*` env vars so existing setups require zero reconfiguration.

---

## Credits & License

- Core repository licensed under **[MIT](LICENSE)**, built upon upstream **[TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC)** (MIT).
- Bundled/runtime dependencies and non-bundled third-party software notices: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **CloudCLI** (`@cloudcli-ai/cloudcli`, AGPL-3.0) runs as an independent external user-isolated process over SSH tunneling and is **not** bundled or embedded in this repository.
