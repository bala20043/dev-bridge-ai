# DevBridge Compatibility Test (`devbridge-chatgpt-gate-test`)

Version: `0.1.1`

Separate clean diagnostic plugin for ChatGPT Desktop Step 2.5 shared-storage gate testing (`chatgpt` role), using a distinct plugin ID (`devbridge-chatgpt-gate-test`) so ChatGPT does not reuse the cached `0.1.0` `devbridge-chatgpt-test` installation.

## Exposed Tools
- `devbridge_ping` (`version: "0.1.1"`, `role: "chatgpt"`)
- `gate_write_challenge`
- `gate_read_response`

## Shared Store Compatibility
Uses the same canonical shared store (`%USERPROFILE%\.devbridge-ai\shared-store`) as the Antigravity `0.1.1` plugin (`devbridge-antigravity-test`).

## Build Archive
```powershell
node "<repo>\phase2\scripts\build-chatgpt-gate-plugin.mjs"
```
Outputs: `<repo>\phase2\packages\devbridge-chatgpt-gate-test-0.1.1.zip`

