# Contributing

Thanks for helping! The project is intentionally small and dependency-light (`node-pty` + `ws`).

## Dev setup

```bash
git clone https://github.com/<your-username>/ClaudeBridge.git && cd ClaudeBridge
bash scripts/install.sh
# Run an isolated instance that doesn't touch your real data / ports:
export CLAUDEBRIDGE_HOME=/tmp/claudebridge-dev CLAUDEBRIDGE_PORT=3190 CLAUDEBRIDGE_MCP_PORT=18890 CLAUDEBRIDGE_EDA_PORT=49790
bash scripts/start.sh
```

## Before sending a PR

```bash
npm run lint      # eslint (no-undef catches most refactoring slips)
npm run check     # node --check + bash -n on all scripts
```

CI runs the same plus a smoke test (`scripts/smoke-test.sh`): fresh data dir → servers start → API, auth and Host/Origin guards behave.

## Guidelines

- No machine-specific paths, IPs, host names or device ids in code or docs — everything goes through `config.js` / env vars / `nodes.json`.
- Anything that executes commands on the user's machine must stay behind the MCP token and loopback binding.
- The Web UI pages under `server/public/` are dependency-free static HTML/JS/CSS; avoid introducing a heavy frontend build step.
- i18n: Keep new UI strings added to `server/public/claudebridge-i18n.js` (and `winapp/ClaudeBridge/AppI18n.cs` for native shell UI) so `zh-CN` and `en` stay in sync.
