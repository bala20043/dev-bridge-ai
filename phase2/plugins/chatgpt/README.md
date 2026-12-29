# DevBridge AI — ChatGPT Connection (`devbridge-chatgpt-test`)

Version: `0.2.0`

ChatGPT Desktop MCP communication plugin (`chatgpt` role) connected to `%USERPROFILE%\.devbridge-ai\shared-store\comm\`.

## Exposed Tools
- `devbridge_ping` — Connection and version check (`0.2.0`)
- `get_project` — Retrieve authorized project requirements and counts
- `submit_plan` — Submit versioned development plans
- `create_task` — Create structured tasks for Antigravity (`READY` queue)
- `get_task` — Retrieve task status and history
- `get_report` — Retrieve Antigravity implementation reports (preserves history)
- `submit_review` — Accept (`COMPLETED`), request changes (`READY`), or reject (`FAILED`) waiting reports

## Build & Verify Archive
```powershell
node "<repo>\phase2\scripts\build-chatgpt-plugin.mjs"
```
Outputs forward-slash PKWARE archives:
- `<repo>\phase2\packages\devbridge-chatgpt-test-0.2.0.zip` (`name: "devbridge-chatgpt-test"`)
- `<repo>\phase2\packages\devbridge-chatgpt-comm-test-0.2.0.zip` (`name: "devbridge-chatgpt-comm-test"`, clean unique-ID fallback if ChatGPT keeps `0.1.0` cached under `devbridge-chatgpt-test`)

## Update / Install Instructions
1. Open ChatGPT Desktop -> **Plugins**.
2. If upgrading an existing `devbridge-chatgpt-test` installation via **Upload Plugin Archive**, test `devbridge_ping` first; if ChatGPT Desktop still serves cached `0.1.0` (as observed in prior updates), either remove the older `0.1.0` entry / restart ChatGPT Desktop, **or** upload the unique-ID archive `devbridge-chatgpt-comm-test-0.2.0.zip` (`DevBridge AI Communication`).
3. Start a **new** conversation before invoking `0.2.0` tools (`get_project`, `submit_plan`, `create_task`, `get_task`, `get_report`, `submit_review`).
