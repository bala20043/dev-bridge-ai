# DevBridge AI — Connection Test (`devbridge-antigravity-test`)

Version: `0.1.0`

Minimal local Antigravity MCP test plugin exposing only the read-only `devbridge_ping` tool using the shared Phase 2 TypeScript MCP server (`antigravity` role).

## Package Contents
- `plugin.json` — Antigravity plugin manifest (`devbridge-antigravity-test`)
- `mcp_config.json` — Portable stdio MCP server definition (`devbridge` key) using `${PLUGIN_ROOT}` so synthesized Antigravity tool ID `mcp_devbridge-antigravity-test_devbridge_devbridge_ping` (55 chars) satisfies Antigravity's `^[a-zA-Z0-9_-]{1,64}$` validator
- `assets/logo.svg` — Plugin icon
- `server/launcher.mjs` — Portable Node.js entrypoint (`antigravity` role)
- `server/devbridge-antigravity.mjs` — Self-contained bundled runtime (`@modelcontextprotocol/server@2.4.0` + `zod@4.6.7`, no external `node_modules` needed)
- `server/package.json` — ESM package metadata (`"type": "module"`)

## Validation
```powershell
C:\Users\balam\.gemini\bin\agy.exe plugin validate "<repo>\phase2\plugins\antigravity" --strict --json
```

## Installation
1. Build/refresh the standalone runtime bundle:
   ```powershell
   node "<repo>\phase2\scripts\build-antigravity-plugin.mjs"
   ```
2. Install the plugin into Antigravity's global plugin directory (`%USERPROFILE%\.gemini\config\plugins\`):
   ```powershell
   C:\Users\balam\.gemini\bin\agy.exe plugin install "<repo>\phase2\plugins\antigravity"
   ```
   > Windows note: If `agy.exe plugin install` fails with `rename ...\.install-<id>\plugin ...: Access is denied` while Antigravity is actively watching `~/.gemini/config/plugins/`, copy the validated plugin directory directly to `%USERPROFILE%\.gemini\config\plugins\devbridge-antigravity-test` after backing up `~/.gemini/config/`.
3. Verify discovery:
   ```powershell
   C:\Users\balam\.gemini\bin\agy.exe plugin list --json
   ```

## Connection Testing
Start an Antigravity session and invoke `devbridge_ping` on server `devbridge-antigravity-test_devbridge` with `note: "DEVBRIDGE_ANTIGRAVITY_LIVE_TEST"`. Verify `ok: true`, `role: "antigravity"`, `version: "0.1.0"`, UTC `timestamp`, and UUID `session_id`.

For automated non-interactive (`agy.exe -p`) verification without `--dangerously-skip-permissions` or wildcard MCP allow rules, scope a session-only permission rule to the single read-only diagnostic tool:
```powershell
C:\Users\balam\.gemini\bin\agy.exe -p "Call the MCP tool devbridge_ping from server devbridge-antigravity-test_devbridge with note \"DEVBRIDGE_ANTIGRAVITY_LIVE_TEST\"." --output-format stream-json --settings '{"permissions":{"allow":["mcp(devbridge-antigravity-test_devbridge/devbridge_ping)"]}}'
```

## Uninstallation
```powershell
C:\Users\balam\.gemini\bin\agy.exe plugin uninstall devbridge-antigravity-test
```
If Windows file watchers block directory removal, stop Antigravity sessions or remove `%USERPROFILE%\.gemini\config\plugins\devbridge-antigravity-test` manually and re-run `agy.exe plugin list --json` to confirm deregistration.
