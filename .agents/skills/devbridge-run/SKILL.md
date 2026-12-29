---
name: devbridge-run
description: Run the user-started, bounded interactive DevBridge AI coding loop using DevBridge's 10 Antigravity MCP tools and submit_code_proposal (never direct workspace writes or arbitrary shell commands).
---

# /devbridge-run — DevBridge Interactive Coding Workflow

This skill runs a **user-started, bounded interactive IDE workflow** using your existing Antigravity IDE Google login and the unified DevBridge MCP backend.

> **Important:** This is **user-started interactive IDE automation**, not unattended background CLI execution (`AGY_TOOLS_ADVERTISED` remains blocked for unattended `agy.exe`).

## Rules

- Use **only** the DevBridge Antigravity MCP tools (`devbridge_ping`, `get_project`, `get_queue_summary`, `claim_task`, `renew_lease`, `get_task`, `get_review`, `update_status`, `submit_code_proposal`, `submit_report`).
- Do **not** edit project files directly, run arbitrary shell commands, read `.env` or credentials, or call unrelated MCP servers.
- Do **not** loop on an empty queue or spin while waiting for ChatGPT review.
- Stop immediately if authorization expires, a task requires approval, a lease is lost, or a blocking error occurs.

## Bounded Task Loop

1. Call `devbridge_ping` to verify the DevBridge MCP connection.
2. Call `get_queue_summary` for the approved project ID.
3. If no eligible `READY` tasks exist, **stop immediately** and report `No ready tasks`.
4. Call `claim_task` for the next eligible `READY` task (whose dependencies are satisfied).
5. Call `get_project` and `get_task` with the exact IDs and `compact: false`. Read `proposal_context` on the task response. Use its source fingerprint, brief revision, brief hash and original hashes. If the project, lease or required metadata is missing, stop and request a binding check. Never invent hashes.
6. Call `update_status` to transition the task to `IN_PROGRESS`.
7. Author a structured code proposal targeting only approved relative paths. Include an approved .test.cjs or .test.js file for every code change. Stop if an executable task lacks an approved test target.
8. Call `submit_code_proposal` with a unique `proposal_id`, authoritative `brief_revision`, `brief_hash`, `source_fingerprint`, and `proposed_files` (include `expected_original_hash` when modifying an existing file).
9. Renew the lease with `renew_lease` only while actively working on the claimed task.
10. If `submit_code_proposal` returns `ok: false` with `ISOLATED_VALIDATION_FAILED`, review the sanitized `feedback` from Windows AppContainer and submit a corrected proposal with a new `proposal_id` (at most one correction per attempt, subject to approval and budget).
11. Once ready to report (whether `READY_FOR_REVIEW`, `BLOCKED`, or `FAILED`), call `update_status("TESTING")` **first** (this retains the active claim lease), and **then** call `submit_report` with `implementation_summary`, `modified_files` from promoted_files, the original `source_fingerprint`, accurate `passed_tests`, `failed_tests`, `test_results`, and `evidence.proposal_id` from the current successful receipt. Include actual bound requirementChecks when required. Use READY_FOR_REVIEW for automatic review only with OS_SANDBOX_ENFORCED and verified passing checks. Never invent evidence. Never call `update_status("BLOCKED" | "FAILED")` before `submit_report`, because those transitions immediately clear the claim lease.
12. Check `get_review` once if feedback is already available; do not poll in a loop while waiting for ChatGPT review.
13. Repeat for the next eligible `READY` task only while policy, dependency, lease, and budget conditions remain valid. Stop when complete, paused, cancelled, blocked, or waiting for review/approval.
