# DevBridge AI — Setup & Usage Guide

DevBridge AI coordinates **ChatGPT/Codex** (planning & independent review) with **Antigravity IDE** (interactive code proposals) and **Windows AppContainer** (isolated testing & verified file promotion).

## Prerequisites

- **Windows 11** (24H2 or later recommended for native AppContainer isolation).
- **Antigravity IDE** signed in with your existing Google OAuth account (no API keys required).
- **Codex CLI** signed in with your existing ChatGPT account (no API keys required).
- **Microsoft Edge** (for the DevBridge AI extension & Native Messaging host).

## Verify before installation

Use the instructions in START-HERE.md to check a new extraction. The installer bundles the backend, Node runtime, extension, native host, sandbox, worker and IDE skill. Packaging does not activate the skill in every IDE session.

## User-started development

1. Confirm the correct ten-tool Antigravity server is loaded, including submit_code_proposal. Verify the IDE has discovered the devbridge-run skill.
2. Use a project with an approved plan, brief revision and hash, approved target files and test file, and a workspace mapped to that same MCP project. Confirm get_project and get_queue_summary return the intended store and project. Keep the sandbox launcher available through the installed layout or DEVBRIDGE_SANDBOX_EXE.
3. Select the matching project in Edge. Prepare and copy the IDE command. Paste it in Antigravity IDE chat. Replace the placeholder with the approved ID when typing it yourself.

```text
/devbridge-run <project_id>
```

4. The active IDE session can process several ready tasks. It stops when no work is ready or an approval or security check blocks it. Stop an active run from the IDE. The popup buttons manage a local draft.
5. For automatic review, only an explicitly enabled isolated local test has been demonstrated. Leave DEVBRIDGE_AUTO_REVIEW and DEVBRIDGE_AUTO_REVIEW_ALLOW_LOCAL_TEST unset for normal use. A test can consume ChatGPT quota. A submitted report can remain WAITING_FOR_REVIEW until the trusted reviewer submits its decision. See RELEASE-CHECK.md before considering production use.

## Resuming Interrupted Development

Re-run `/devbridge-run <project_id>` in Antigravity IDE. Completed tasks and accepted reviews are preserved; only eligible `READY` tasks are claimed.

## Restoring Original MCP Configuration (if you used a temporary test config)

If you configured a temporary isolated store for testing:

```powershell
Copy-Item '<backup-path>\mcp_config.json' "$env:USERPROFILE\.gemini\config\plugins\devbridge-antigravity-test\mcp_config.json" -Force
```

Then refresh **`devbridge-antigravity-test_devbridge`** in **Manage MCP Servers**.

## Stage Credit Costs

| Stage | Credits |
|---|---:|
| Planning | 500 |
| Development | 1,500 |
| Review | 300 |
| Verification-only | 0 |
