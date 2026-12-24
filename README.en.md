<div align="center">

<img src="docs/assets/hero-banner-en-v12.png" alt="ClaudeBridge Hero Banner" width="100%" />

<br/><br/>

[![CI](https://github.com/tianmenglele/ClaudeBridge/actions/workflows/ci.yml/badge.svg)](https://github.com/tianmenglele/ClaudeBridge/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/tianmenglele/ClaudeBridge?style=flat-square&color=3B82F6&label=Release)](https://github.com/tianmenglele/ClaudeBridge/releases/latest)
[![Built-in Plugin](https://img.shields.io/badge/AionUi_Plugin-Bundled_38_Files-10B981?style=flat-square)](plugins/aionui-bridge-plugin)
[![Node](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-64748B?style=flat-square)](LICENSE)

[简体中文](README.md) · **English** · [Multi-AI Collab](#multi-ai-collab--privacy-tunnel-at-a-glance) · [Architecture](#full-stack-architecture) · [Visual Tour](#visual-tour) · [Quick Start](#3-step-quick-start) · [14 Patches](#built-in-aionui-patches--5g-mtls-mobile-access) · [Acknowledgments](#acknowledgments--inspirations)

</div>

---

**ClaudeBridge (云桥台)** is a **local-first, privacy-isolated** desktop workbench for remote Claude Code, **AionUi multi-AI collaboration**, and CloudCLI:

- **Source code, media assets, and chat archives stay on your local disk** while LLM compute and egress run on your remote Linux VPS;
- **Ships out of the box with all 38 runtime files and 14 toggleable patches** of [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin) bundled directly in the repository and portable releases.

---

## Multi-AI Collab & Privacy Tunnel at a Glance

<div align="center">
  <img src="docs/assets/multi-ai-collab-en-v12.jpg" alt="AionUi Multi-AI Collab & VPS Claude Architecture" width="100%" />
  <br/>
  <sub>VPS Claude plans, dispatches, and reviews while local Antigravity / Cursor teammates edit code and run tests — every message and path passes through the ClaudeBridge stealth tunnel with zero host leaks.</sub>
</div>

---

## Full-Stack Architecture

<div align="center">
  <img src="docs/assets/architecture-visual-v12.png" alt="ClaudeBridge Full-Stack Architecture & 5-Layer Isolation" width="100%" />
</div>

<details>
<summary>Expand Mermaid Architecture Diagram</summary>

```mermaid
flowchart LR
  subgraph PC["Local Workstation (Windows / macOS)"]
    EXE["ClaudeBridge.exe / Browser\n(WinForms + WebView2 · EN / ZH)"]
    WB["Workbench Backend :3080\nModules Hub · Media · Quota Proxy"]
    AION["AionUi Desktop/WebUI :25808\n(Bundled 38-File Plugin · 14 Patches)"]
    CLIPROXY["CloudCLI Proxy :3001\n(127.0.0.1 Default; Opt-in LAN/QR)"]
    MCP["Local MCP Server :18765\nPrivacy Shield · 43 Allowlisted Tools"]
    SOCKS["Ephemeral SOCKS5 Browser\n(Fail-Closed Chrome/Edge)"]
    LOCAL[("Local Projects, Media & Archives\n~/.claudebridge · _extra_dirs")]
    EXE <--> WB
    WB <--> AION
    WB <--> CLIPROXY
    WB --- LOCAL
    MCP --- LOCAL
    WB --> SOCKS
  end

  subgraph VPS["Remote Linux VPS (Compute & Egress)"]
    NS["5-Layer Isolated NetNS aion_ns\n(cBPF + TUN · Zero-Log Caddy mTLS)"]
    CCLI["Per-User CloudCLI :3101..3115\n(External AGPL-3.0 Process)"]
    TMUX["tmux + Claude Code\n(Cloud Lead · Media Guide Sync)"]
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

### Modular Repository Structure

- **ClaudeBridge Core (`server/`, `mcp-server/`, `scripts/`)**: multi-VPS SSH workbench, setup wizard, Privacy Shield, ACP stdio stealth bridge (with billing-rollup stripping to prevent false `99%` context alerts), **43 MCP tools** (`takt-local-tools`, legacy `mac-industrial` compat), unlimited chunked `vps-chats-sync` & 3-gate cold archival, immutable `npm run deploy:local` staging, and `~/.claudebridge/` default data dir (`~/.takt-ai/` preserved seamlessly).
- **Bundled AionUi Plugin & Patches (`plugins/aionui-bridge-plugin/`, mirrored from [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin))**: repo checkouts, Download ZIP, and portable ZIP releases all include the full 38-file plugin out of the box (toggle, update, or restore in `/modules`; sync via `npm run sync:plugin`). Core stays 100% runnable standalone when disabled.
- **Optional `integrations/`**: isolates `integrations/cloudcli/` and `integrations/collab/`; `integrations/friday/` is shielded by default behind `CLAUDEBRIDGE_ENABLE_FRIDAY=1`.

---

## Real-World Benchmarks & Highlights

| Area | Measured Result | What It Solves |
|:--|:--|:--|
| **Native Windows Fast Guard** | **`57.1 ms`** secondary invoke *(vs `87.4 ms` Python, **-35%**)* | Zero-dep `csc.exe`-compiled `team-roles-guard.exe`, fail-closed Python fallback for sensitive paths |
| **SQLite Incremental Watermarks** | Efficiency **`0.21 ms`** *(was `2,829.9 ms`)*; sidebar **`0.37 ms`** | Benchmarked on a 273.9 MB real AionUi SQLite DB using `rowid` incremental cursors |
| **Accurate Context & Leader Safety** | Strips multi-step `result.usage` billing rollups | Ends false `99% / 1.35M` context readings and `HTTP 422` leader auto-compact loops |
| **Zero-Downtime Local Releases** | `npm run deploy:local` → immutable `releases/<tag>/` | Develop, test, and stage new builds without ever interrupting the running desktop copy |

---

## Visual Tour

> All screenshots below show the **latest real UI rendered with fully sanitized demo data** (`StarfieldDemo`, `203.*.*.42`, `demo***@example.com`).

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-home-v12.png" alt="Overview Dashboard (AionUi 14/14 Ready & 43 Tools)" width="100%" />
      <br/><b>Overview Dashboard</b>: AionUi <code>14/14</code> patches ready, masked VPS status, live 5h/7d quota, VPS disk guard, and <code>43</code> Privacy Shield MCP tools on one screen.
    </td>
    <td width="50%">
      <img src="docs/assets/screen-modules-v12.png" alt="Modules Hub & 14 Grouped AionUi Patches" width="100%" />
      <br/><b>Modules Hub · 14 Grouped AionUi Patches</b>: Organized into Fixes & UX, Media & UI, and Widgets with one-click presets and logon auto-heal.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-remote-v12.png" alt="5-Layer Isolated 5G Mobile mTLS Access" width="100%" />
      <br/><b>5G Mobile Remote (5-Layer mTLS)</b>: One-click deploy to any VPS, download modern & legacy <code>.p12</code> bundles, rotate client CAs, and run automated leak audits.
    </td>
    <td width="50%">
      <img src="docs/assets/screen-settings-v11.png" alt="Directories & Settings" width="100%" />
      <br/><b>Directories & Settings</b>: Per-project <code>1 main dir + multi extra subdirs</code> (<code>_extra_dirs</code>) and local SFTP chat archives kept off the VPS.
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/screen-bridge-v11.png" alt="Local Bridge (Scheme A)" width="100%" />
      <br/><b>Local Bridge (Scheme A)</b>: Reverse MCP over <code>ssh -R :18765</code> with Privacy Shield and allowlisted <b>Godot / Blender / custom CLI</b> tools — zero host shell.
    </td>
    <td width="50%">
      <img src="docs/assets/screen-updates-v12.png" alt="Updates & Rule Sync" width="100%" />
      <br/><b>Updates & Rule Sync</b>: GitHub Releases SHA-256 self-update alongside VPS Claude / CloudCLI, bundled <code>aionui-bridge-plugin</code>, and upstream rule sync.
    </td>
  </tr>
</table>

---

## 3-Step Quick Start

<div align="center">
  <img src="docs/assets/workflow-3steps-v12.png" alt="3-Step Quick Start Workflow" width="100%" />
</div>

### Option A: Ready-to-Run Portable ZIP *(Recommended — Zero Preinstall)*

1. Download **`ClaudeBridge-win-x64-v*.zip`** from **[GitHub Releases](https://github.com/tianmenglele/ClaudeBridge/releases/latest)** and extract it anywhere.
2. Double-click **`ClaudeBridge.exe`** (bundles portable `Node.js`, production dependencies, and the complete 38-file AionUi plugin; preserves any existing `~/.claudebridge` or `~/.takt-ai` config).
3. **Auto Update Push**: Checks GitHub every 30 minutes and notifies via tray balloon; upgrade in one click with SHA-256 verification.

### Option B: Build from Source *(Windows)*

```powershell
git clone https://github.com/tianmenglele/ClaudeBridge.git
cd ClaudeBridge
npm install
npm run build:win     # Publishes single-file ClaudeBridge.exe
npm run pack:win      # Builds portable ZIP with bundled Node.js & full AionUi plugin
# Omit plugin if desired: powershell -File scripts/pack-release.ps1 -ExcludeAionUiPlugin
```

### Option C: Immutable Local Release Staging *(Windows)*

```powershell
npm run deploy:local  # Stages immutable releases/<tag>/ without interrupting the running copy
```

### Option D: Headless CLI *(Windows / macOS / Linux)*

```powershell
npm install
npm run start:win     # http://127.0.0.1:3080/
npm run stop:win
```

```bash
npm install
bash scripts/start.sh # http://127.0.0.1:3080/
```

---

## Built-in AionUi Patches & 5G mTLS Mobile Access

All AionUi enhancements are **bundled by default** under `plugins/aionui-bridge-plugin/` (also published separately as [`aionui-bridge-plugin`](https://github.com/tianmenglele/aionui-bridge-plugin) for local-only AionUi users):

1. **14 Toggleable Patches (`/modules → AionUi patch`)**:
   - **Fixes & UX (5)**: universal image/file paste & drag-drop + image-only send, localized context menu, send shortcut & follow-up mode, Windows path compat, fast quit/relaunch race fix.
   - **Media & UI (7)**: inline video/audio player (`0.5x–2.0x` vertical speed menu), gallery/table styling & lightbox, one-click image copy/download, compact team icon tabs, sidebar project folders/pinned list & `Ctrl+K` full-text search, official Agents connect/disconnect & rate-limit auto-reconnect, live subagent/task progress.
   - **Widgets (2)**: live multi-AI quota widget, configurable team roles & protected-rules modal.
   - **4-Layer Auto-Heal**: fingerprint detection, ESM/CJS fallback, 10s watchdog polling, and logon task `AionUi-Patch-Guard` (with one-click restore to vanilla).
2. **5G Mobile Remote Access (`/modules → Mobile 5G remote`)**:
   - One-click deploy to any Linux VPS: restricted `aiontunnel` user, isolated `aion_ns` (cBPF/TUN), host `DROP` firewall guard, zero-log Caddy automatic HTTPS + strict mTLS.
   - Per-user dual `.p12` bundles (`modern` for iOS 15+/Android 11+, `legacy` for older Android), one-click download, password copy, CA rotation, and automated leak audit.

---

## Core Capabilities & Security Model

| Pillar | What It Solves | How It Works |
|---|---|---|
| **Modular Client Hub (`/modules`)** | Combine clients on demand | Manage native SSH terminal, **bundled** `aionui-bridge-plugin`, and optional `integrations/cloudcli` & `integrations/collab` (`integrations/friday` shielded) |
| **AionUi 14-Patch & Guard** | Keep UX upgrades across updates | Conditional `app.asar` injection with 4-layer auto-heal and one-click restore |
| **5-Layer Isolated 5G mTLS** | VPN-free mobile access, zero leaks | `aion_ns` + cBPF/TUN + host `DROP` + zero-log Caddy mTLS + dual `.p12` issuance |
| **Privacy Shield** | Keep paths & fingerprints off VPS | Virtualizes folders to `/workspace`, `/extra/<alias>`, and `/chats`; blocks `.ssh` |
| **Scheme A MCP Bridge** | Safe access to local engines | `ssh -R 18765` + Bearer token (`0600`) exposes **43 MCP tools** (Godot / Blender / search) without host shell |
| **Incremental Chat Sync** | Preserve long histories locally | 64 MB chunked `vps-chats-sync` (compat with `chats-jsonl-slim`) + 3-gate cold archival |
| **Live Quota & Disk Guard** | Track usage & protect small disks | `:3001` quota overlay (60s cache) + one-click cache cleanup & `journald / swap / earlyoom` |
| **Fail-Closed Reset Browser** | Isolated `claude.ai` access | Dedicated browser strictly over VPS SOCKS5 (`MAP * ~NOTFOUND`), loopback-only |

---

## Acknowledgments & Inspirations

| Project / Source | License | Adopted Ideas | License Boundary |
|---|---|---|---|
| **[TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC)** | MIT | Upstream multi-machine workbench, SSH wizard, and host-key checks | Extended under MIT with Windows shell, Privacy Shield & updater |
| **[CloudCLI / claudecodeui](https://github.com/siteboon/claudecodeui)** | AGPL-3.0 | Streamlined web workbench UX & single-step onboarding | **Strict AGPL isolation: zero source bundled**, external `ssh -L` process only |
| **[Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian)** | GPL-3.0 | Local/VM/VPS split, memory budgeting, `swap/earlyoom` practices | **Strict GPL isolation: zero scripts copied**, re-implemented in MIT code |
| **[safe-code](https://github.com/Muchuaner/safe-code)** | MIT | VPS locale/timezone setup & loopback `noVNC` patterns | Independently implemented in `env-safecode.js` |
| **OpenAI Codex Picker UX** | Design ref | Compact model + reasoning-effort switcher ergonomics | Custom frontend implementation |

Thanks also to **[AionUi](https://github.com/iOfficeAI/AionUi)** (Apache-2.0), **[Caddy](https://github.com/caddyserver/caddy)** (Apache-2.0), **[xterm.js](https://github.com/xtermjs/xterm.js)** (MIT), **[node-pty](https://github.com/microsoft/node-pty)** (MIT), **[ssh2](https://github.com/mscdex/ssh2)** (MIT), **[ws](https://github.com/websockets/ws)** (MIT), **[tmux](https://github.com/tmux/tmux)** (ISC), **[Syncthing](https://syncthing.net)** (MPL-2.0), and **Microsoft Edge WebView2**. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

---

## Development & Verification Scripts

| Command | Purpose |
|---|---|
| `npm run lint` / `npm run check` | Run ESLint and recursive syntax validation (181 JS files) |
| `npm run sync:plugin` | Mirror clean runtime files from sibling `aionui-bridge-plugin` into `plugins/aionui-bridge-plugin/` |
| `npm run test:core` | Run standalone core unit tests (without plugin) |
| `npm run test:win-all` | Run core + full AionUi integration automated tests |
| `npm run test:selfcheck` | Run isolated full-page dashboard & API self-check |
| `npm run deploy:local` | Stage immutable local release without interrupting the running app |
| `npm run build:win` / `npm run pack:win` | Publish `ClaudeBridge.exe` or build portable ZIP with bundled plugin |
| `npm run doctor:win` | Diagnose local Node runtime, SSH host keys, tunnels, and node health |
