# Configuration

All settings are optional — defaults work out of the box. Set variables in your shell, or (recommended) put `KEY=value` lines into **`$CLAUDEBRIDGE_HOME/env`** (default `~/.claudebridge/env`, or existing `~/.takt-ai/env`); `scripts/start.sh` and the desktop app load it. All `CLAUDEBRIDGE_*` variables also automatically fall back to legacy `TAKT_*` names.

## Environment variables

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `CLAUDEBRIDGE_HOME` (or `TAKT_HOME`) | `~/.claudebridge` (falls back to existing `~/.takt-ai`) | all | Data directory (see layout below) |
| `CLAUDEBRIDGE_PORT` (or `TAKT_PORT` / `PORT`) | `3080` | workbench, desktop app | Web UI / REST / WebSocket port. Always bound to `127.0.0.1`. |
| `CLAUDEBRIDGE_MCP_PORT` (or `TAKT_MCP_PORT` / `MAC_MCP_PORT`) | `18765` | MCP server, tunnels | Local MCP port; the same number is forwarded on every server (`ssh -R`). |
| `CLAUDEBRIDGE_MCP_HOST` (or `TAKT_MCP_HOST`) | `127.0.0.1` | MCP server | Bind address. **Do not change** unless you fully understand [the risk](SECURITY.md). |
| `CLAUDEBRIDGE_MCP_TOKEN` (or `TAKT_MCP_TOKEN`) | *(generated)* | MCP server, provisioning | Override the bearer token instead of using `$CLAUDEBRIDGE_HOME/mcp-token`. |
| `CLAUDEBRIDGE_EDA_PORT` (or `TAKT_EDA_PORT`) | `49620` | MCP server, tunnels | First port of the optional EasyEDA bridge range (`+0…+9`); also forwarded to servers. |
| `TAKT_AUTO_ALLOW_HOST_EXEC` | unset | provisioning | `1` → write an *allow* rule for `mac_host_exec` on servers instead of *ask*. |
| `CLAUDEBRIDGE_WORKSPACE_LINK_DIR` (or `TAKT_WORKSPACE_LINK_DIR`) | unset | workbench | If set, `<alias> → <local work dir>` symlinks are created in this folder (handy to open mirrors from an IDE workspace). |
| `CLAUDEBRIDGE_SYNCTHING_URL` (or `TAKT_SYNCTHING_URL`) | `http://127.0.0.1:8384` | workbench, MCP server | Local Syncthing REST endpoint. |
| `CLAUDEBRIDGE_SYNCTHING_CONFIG` (or `TAKT_SYNCTHING_CONFIG`) | auto-detect | workbench, MCP server | Path to Syncthing's `config.xml` (API key is read from it). Auto-detect order: `~/Library/Application Support/Syncthing`, `~/.local/state/syncthing`, `~/.config/syncthing`. |
| `CLAUDEBRIDGE_NODE` (or `TAKT_NODE`) | `node` on `PATH` | scripts | Node.js binary (≥ 22.13) used by `scripts/*.sh`. |
| `CLAUDEBRIDGE_REPO` (or `TAKT_REPO`) | from `Info.plist` | desktop app | Override the checkout the app launches scripts from. |
| `CLAUDEBRIDGE_EASYEDA_BRIDGE` (or `TAKT_EASYEDA_BRIDGE`) | unset | MCP server | Path to an EasyEDA/JLC EDA `bridge-server.mjs` to auto-start (also looks in `~/.claude/skills/easyeda-api/scripts` and `$CLAUDEBRIDGE_HOME/easyeda-api/scripts`). |
| `CLAUDEBRIDGE_IDF_EXPORT` (or `TAKT_IDF_EXPORT`) | `~/esp/esp-idf/export.sh` | MCP `hardware_flash_firmware` (idf_py) | ESP-IDF environment script. |
| `CLAUDEBRIDGE_ESP_PYTHON_ENV` (or `TAKT_ESP_PYTHON_ENV`) | `~/.espressif/python_env/idf5.1_py3.9_env` | MCP `hardware_flash_firmware` (esptool) | ESP-IDF Python venv containing `esptool.py`. |

## `$CLAUDEBRIDGE_HOME` layout

```
~/.claudebridge/             # or legacy ~/.takt-ai/ if already present
├── env                        optional KEY=value overrides
├── nodes.json                 machines (see ARCHITECTURE.md)
├── ui-prefs.json              module switches, aionuiPatchFeatures (14 toggles), aionuiRemoteAccess & extra dirs
├── mcp-token                  bearer token for /mcp (mode 0600) — created on first start
├── aionui-remote/             per-user id_ed25519_aion_tunnel, modern/legacy .p12 & cert-meta.json (never distributed)
├── claudebridge.sqlite        projects, sessions, tags, node status (or legacy takt-workbench.sqlite)
├── session-titles.json        custom conversation titles (legacy mirror of renames)
├── work/  work2/  work3/ …    local mirror of each node's remote work dir
├── logs/                      workbench.log, mcp-server.log
└── run/                       pid files
```

Back up `nodes.json` and `claudebridge.sqlite` (or `takt-workbench.sqlite`) to carry your setup (tags, names) to another machine. `work*/` are only copies of the servers' files.

## `nodes.json`

Normally edited through the UI ("节点"). Fields:

| Field | Meaning |
|---|---|
| `id` | Stable id. First node `node-1`; others `linux-<random>`. |
| `name`, `badge` | Display name and the short badge shown in the sidebar (`HOME`, `GPU`…). |
| `sshHost` | Alias or `user@host` understood by your `ssh`. Empty = node not connected yet. |
| `remoteWorkDir` | Directory on the server that contains your project folders. Auto-corrected for non-root users. |
| `localWorkDir`, `localWorkAlias` | Local mirror folder and its short name (`work`, `work2`…). |
| `syncthingFolderId`, `syncthingDeviceId` | Syncthing folder id (same on both sides) and the server's device id (auto-detected). |
| `enabled` | `false` pauses scanning, tunnel and probes for this node. |

See [`examples/nodes.example.json`](../examples/nodes.example.json).

## Ports

| Port | Where | Purpose |
|---|---|---|
| 3080 | Localhost, loopback | Workbench UI/API & `/api/__cb/local-media` Range stream |
| 3001 | Localhost (opt-in LAN/Tailscale QR) | CloudCLI tunnel proxy + live quota overlay |
| 18765 | Localhost **and** each server's loopback (via `ssh -R`) | Privacy-shielded MCP |
| 25808 | Localhost, loopback | Local AionUi WebUI (forwarded via Unix socket tunnel when 5G remote enabled) |
| 24443 | VPS `aion_ns` isolated namespace | Default mTLS HTTPS port for 5G mobile remote access (configurable in `/modules`) |
| 49620–49629 | Localhost & server loopback | Optional EasyEDA bridge |
| 8384 / 22000 | Syncthing | GUI+REST (loopback) / sync traffic (open 22000 on servers for direct connections) |

Run several instances side by side (e.g. for testing) by changing `CLAUDEBRIDGE_HOME`, `CLAUDEBRIDGE_PORT`, `CLAUDEBRIDGE_MCP_PORT` **and** `CLAUDEBRIDGE_EDA_PORT`.
