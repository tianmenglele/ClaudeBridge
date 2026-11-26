# Third-Party Notices

This repository (`ClaudeBridge` / 云桥台) is licensed under the [MIT License](LICENSE) and extends the upstream **[TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC)** project (MIT).

| Component | Purpose | License |
|---|---|---|
| [TAKT-UI-CC](https://github.com/willwill85/TAKT-UI-CC) | Upstream multi-machine Claude Code workbench foundation | MIT |
| [xterm.js](https://github.com/xtermjs/xterm.js) (`xterm.js`, `xterm.css`, `addon-fit`, `addon-web-links` in `server/public/vendor/`) | In-browser terminal emulator | MIT |
| [node-pty](https://github.com/microsoft/node-pty) | Pseudo-terminal backend for local SSH/PTY sessions | MIT |
| [ssh2](https://github.com/mscdex/ssh2) | Pure JS SSH / SFTP client for remote inspection & sync | MIT |
| [ws](https://github.com/websockets/ws) | WebSocket server for terminal & live UI streams | MIT |
| [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm) | Native macOS terminal view (`desktop/`, fetched by SwiftPM at build time) | MIT |
| [Microsoft.Web.WebView2](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) | Embedded WebView2 desktop host (`winapp/ClaudeBridge/`) | Microsoft Software License Terms |
| [Syncthing](https://syncthing.net) | Optional external file synchronization tool (not bundled) | MPL-2.0 |
| [tmux](https://github.com/tmux/tmux) | Persistent terminal multiplexer on Linux servers (external, not bundled) | ISC |
| [CloudCLI](https://github.com/siteboon/claudecodeui) (`@cloudcli-ai/cloudcli`) | External web workbench process connected via SSH loopback tunnel + lightweight client overlay **only — NOT bundled or distributed in this MIT repository** | AGPL-3.0 |

## Engineering Practice & UX References (Zero Upstream Source Included)

The following external projects and tools informed architecture, liveness, routing, and UI ergonomics through public documentation only — **no source code or scripts from these projects are copied or bundled in this repository**:

| Reference | Scope Learned | Boundary |
|---|---|---|
| [Claude-Guardian](https://github.com/DUNHKpcc/Claude-Guardian) | Local / VM / VPS route separation, `swap` / `earlyoom` liveness practices, and read-only C-tier firewall safety boundary | **GPL-3.0 — practice ideas only; independently implemented under MIT** |
| [safe-code](https://github.com/Muchuaner/safe-code) | VPS Chinese locale, timezone setup, loopback `noVNC`, and tunnel maintenance concepts | **MIT — independently implemented in `server/env-safecode.js`** |

All trademarks belong to their respective owners. "Claude" and "Claude Code" are trademarks/products of Anthropic; this project is an independent third-party tool and is not affiliated with or endorsed by Anthropic.
