# DevBridge AI — ChatGPT Connection (`devbridge-chatgpt-test`)

Version: `0.1.0`

Minimal local ChatGPT Desktop MCP test plugin exposing only the read-only `devbridge_ping` tool using the shared Phase 2 TypeScript MCP server (`chatgpt` role).

## Package Contents
- `plugin.json` — Portable Agent Plugins `1.0.0` manifest with `extensions["com.openai"].interface` metadata
- `mcp.json` — Portable Agent Plugins `1.0.0` stdio MCP server definition (`devbridge`) using `${PLUGIN_ROOT}`
- `assets/logo.svg` — 64x64 square plugin icon
- `server/launcher.mjs` — Portable Node.js entrypoint (`chatgpt` role)
- `server/devbridge-chatgpt.mjs` — Self-contained bundled runtime (`@modelcontextprotocol/server@2.4.0` + `zod@4.6.7`, no external `node_modules` install needed)
- `package.json` — ESM package metadata (`"type": "module"`)

## Build & Standalone Verification
1. Refresh the bundled runtime:
   ```powershell
   node "<repo>\phase2\scripts\build-chatgpt-plugin.mjs"
   ```
2. Run schema + standalone MCP runtime verification (copies plugin to a temp folder outside the repo and tests modern + legacy MCP negotiation, malformed inputs, startup/memory, and clean shutdown):
   ```powershell
   node "<repo>\phase2\scripts\test-chatgpt-plugin.mjs"
   ```

## Local Marketplace Registration
The repository marketplace is defined at `<repo>\.agents\plugins\marketplace.json` with display name `DevBridge AI` and relative source path `./phase2/plugins/chatgpt`.

If you also open ChatGPT outside this repository, add the same plugin entry to `%USERPROFILE%\.agents\plugins\marketplace.json` pointing to a copy under `%USERPROFILE%\.codex\plugins\devbridge-chatgpt-test` (`source.path: "./.codex/plugins/devbridge-chatgpt-test"`).

## ChatGPT Desktop Installation & Live Verification (Owner Steps)
1. Install the official ChatGPT Desktop app for Windows (Microsoft Store ID `9PLM9XGG6VKS` or `https://chatgpt.com/download/`). Ensure Node.js (`>=20`) is available on PATH.
2. Open ChatGPT Desktop and sign in to your ChatGPT account.
3. Open this repository workspace (`<repo>`) and switch to a **Local** **ChatGPT Work** thread (or select **Work** with **Local** execution mode; local stdio plugins run in local threads only, not web/cloud-only threads).
4. Open the **Plugins Directory** (**Plugins** tab) and select the **DevBridge AI** local marketplace source. If the repo marketplace does not appear immediately, restart ChatGPT Desktop once.
5. Select **DevBridge AI — ChatGPT Connection** (`devbridge-chatgpt-test`), click install (`+`), and confirm it is enabled.
6. Start a **new** local Work conversation, type `@` to select **DevBridge AI — ChatGPT Connection** if needed, and send:
   `Invoke the actual DevBridge MCP tool devbridge_ping with the note DEVBRIDGE_CHATGPT_LIVE_TEST. Return the exact tool response without simulating it.`
7. Confirm the returned JSON shows `ok: true`, `service: "devbridge-mcp-test"`, `version: "0.1.0"`, `role: "chatgpt"`, a valid UTC `timestamp`, UUID `session_id`, and `echo_note: "DEVBRIDGE_CHATGPT_LIVE_TEST"`.
8. For restart/recovery check: close that conversation, open a fresh local Work thread, and invoke `devbridge_ping` again to confirm plugin persistence and a fresh `session_id`.

