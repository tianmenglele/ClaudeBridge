# MCP tools

The local MCP server (`mcp-server/server.js`) exposes **43 tools** to Claude Code running on your servers. Cross-platform sessions use server name **`takt-local-tools`** (`mcp__takt-local-tools__<tool>`); legacy macOS industrial nodes still accept `mac-industrial`.

Every tool is **optional and degrades gracefully**: if the application isn't installed, the call returns an error message and nothing else is affected. Virtual paths (`/workspace`, `/extra/<alias>`, `/chats`) are mapped strictly to authorized host roots so real drive letters and sensitive folders never leave your machine.

> All tools run **as you, on your local host (Windows / macOS / Linux)**. Treat them like handing Claude a scoped terminal on your machine. See [SECURITY.md](SECURITY.md).

| Group | Tool | What it does | Needs |
|---|---|---|---|
| **Workspace & Files** | `local_tools_list`, `local_workspace_info`, `local_list_dir`, `local_search_files`, `local_read_file`, `local_edit_file`, `local_write_file` | Discover authorized roots and safely read/search/edit local files via virtual paths | – |
| **Media & Dev** | `local_view_image`, `local_extract_video_frames`, `local_dev_run`, `local_custom_tool_run` | Inspect local images/video frames and run whitelisted dev/CLI commands | Optional ffmpeg/tools |
| **Background Jobs** | `local_job_start`, `local_job_status`, `local_job_stop` | Run long-running local builds, tests, or captures asynchronously without hitting 60s tool timeouts | – |
| **Godot** | `godot_check_project`, `godot_run_cli`, `godot_capture_frames`, `godot_open_editor` | Validate projects, run headless CLI jobs, capture GPU frames, or open Godot editor | Godot |
| **Multi-Agent Routing** | `team_set_member_model`, `team_report_task_outcome` | Optional AionUi bridge tools to switch member models or record task outcome telemetry | AionUi bridge |
| **Blender** | `blender_run_python` | Run a headless `bpy` script (inline code or a `.py` in the work dir), optionally on a `.blend` | Blender |
| | `blender_render_image` | Render a `.blend` to PNG with EEVEE or Cycles (Metal GPU) | Blender |
| | `blender_open_gui` | Open Blender's GUI on your desktop | Blender |
| **FreeCAD** | `freecad_run_python` | Headless parametric modelling; exports `.FCStd` / `.step` / `.stl` | `/Applications/FreeCAD.app` |
| | `freecad_inspect_step` | Bounding box, mounting holes, etc. of a `.step` / `.FCStd` | FreeCAD |
| | `freecad_open_gui` | Open FreeCAD GUI | FreeCAD |
| **JLC EDA Pro / EasyEDA** | `jlceda_bridge_status` | Health of the EasyEDA WebSocket bridge, list/select EDA windows | EDA bridge script (`CLAUDEBRIDGE_EASYEDA_BRIDGE`) |
| | `jlceda_bridge_execute` | Run `eda.*` API JavaScript inside the running EDA client | bridge + running client |
| | `jlceda_inspect_epro` | Parse `.epro`/`.epro2`: schematics, PCBs, BOM, netlist summary | – (pure parsing) |
| | `jlceda_modify_epro` | Unpack → run your Python patch → repack (auto-backup) | – |
| | `jlceda_generate_extension_script` | Generate EDA SDK automation scripts / `.kicad_mod` footprints | – |
| | `jlceda_open_gui` | Launch JLC EDA Pro, optionally with a project | `/Applications/嘉立创EDA(专业版).app` |
| **Browser** | `mac_browser_fetch` | HTTP fetch from *your* network → text/Markdown | – |
| | `mac_browser_chrome_extract` | Render a JS-heavy page in Chrome, return DOM text/HTML | Google Chrome |
| | `mac_browser_open_url` | Open a URL in your default browser | – |
| **Xcode / iPhone** | `xcode_list_devices` | Connected iPhones/iPads/Watches and simulators | Xcode |
| | `xcode_build_and_deploy_iphone` | `xcodebuild` an iOS/macOS project; install + launch on a connected iPhone | Xcode, signing set up |
| **USB / hardware** | `usb_list_devices_and_ports` | USB device tree and `/dev/cu.*` serial ports | – |
| | `usb_serial_monitor` | Read/write a serial port | – |
| | `hardware_flash_firmware` | Flash MCUs: `esptool`, ESP-IDF `idf.py`, SEGGER `JLinkExe`, `dfu-util` | the respective tool (`CLAUDEBRIDGE_ESP_PYTHON_ENV`, `CLAUDEBRIDGE_IDF_EXPORT`, `/usr/local/bin/JLinkExe`, `/opt/homebrew/bin/dfu-util`) |
| **Host** | `mac_screen_capture` | Screenshot of the desktop or a window; saved to `<work>/screenshots/` (synced) and returned as an image | Screen Recording permission |
| | `mac_host_exec` | **Run any shell command on your Mac** | – (⚠ see security) |
| | `work_sync_status` | List the local work mirror and project status | – |

## Calling the server by hand

```bash
TOKEN=$(cat ~/.claudebridge/mcp-token 2>/dev/null || cat ~/.takt-ai/mcp-token)
curl -s http://127.0.0.1:18765/mcp \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq '.result.tools[].name'
```

`/health` needs no token. Add `?node=<node id>` to `/mcp` to get that node's path mapping.

## Adding your own tool

1. Add an entry to the `TOOLS` array in `mcp-server/server.js` (`name`, `description`, JSON-Schema `inputSchema`).
2. Add a `case '<name>':` to `executeTool()` returning a string (or an MCP content block).
3. Restart the MCP server (`bash scripts/stop.sh && bash scripts/start.sh`) and re-open `/mcp` in Claude.

Use `resolveWorkPath(inputPath)` for any path argument so remote paths map to the local mirror.
