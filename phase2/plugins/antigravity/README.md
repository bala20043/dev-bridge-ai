# DevBridge AI — Connection Test (`devbridge-antigravity-test`)

Version: `0.2.0`

Antigravity MCP plugin using the shared Phase 2 TypeScript MCP server (`antigravity` role) connected to `%USERPROFILE%\.devbridge-ai\shared-store\comm\`.

## Exposed Tools (all synthesized names <= 55 chars)
- `devbridge_ping` (`55` chars) — connection and version verification
- `get_project` (`52` chars) — retrieve authorized project requirements
- `claim_task` (`51` chars) — atomically claim a `READY` task with lease expiry
- `get_task` (`49` chars) — retrieve task details and status history
- `update_status` (`54` chars) — update claimed task status (`IN_PROGRESS`, `TESTING`, `BLOCKED`, `FAILED`)
- `submit_report` (`54` chars) — submit implementation/diagnostic report (`WAITING_FOR_REVIEW`)

## Package Contents
- `plugin.json` — Antigravity plugin manifest (`devbridge-antigravity-test`)
- `mcp_config.json` — Portable stdio MCP server definition (`devbridge` key) using `${PLUGIN_ROOT}` so synthesized tool IDs satisfy Antigravity's `^[a-zA-Z0-9_-]{1,64}$` validator
- `assets/logo.svg` — Plugin icon
- `server/launcher.mjs` — Portable Node.js entrypoint (`antigravity` role)
- `server/devbridge-antigravity.mjs` — Self-contained bundled runtime (`@modelcontextprotocol/server@2.4.0` + `zod@4.6.7`, no external `node_modules` needed)
- `server/package.json` — ESM package metadata (`"type": "module"`)

## Validation, Installation, and Restart
1. Build bundle:
   ```powershell
   node "<repo>\phase2\scripts\build-antigravity-plugin.mjs"
   ```
2. Validate strictly:
   ```powershell
   C:\Users\balam\.gemini\bin\agy.exe plugin validate "<repo>\phase2\plugins\antigravity" --strict --json
   ```
3. Install into `%USERPROFILE%\.gemini\config\plugins\devbridge-antigravity-test` (if `agy.exe plugin install` hits Windows `Access is denied` rename lock while Antigravity is open, copy directly after backing up) and **fully restart Antigravity IDE** so the IDE hub reloads `0.2.0` tool declarations.

## Rollback to `0.1.1` or `0.1.0`
Preserved rollback copies live under `<repo>\phase2\rollback\v0.1.1\antigravity\` and `<repo>\phase2\rollback\v0.1.0\antigravity\`.
