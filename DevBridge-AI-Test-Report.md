> Historical Windows report supplied with the input archive. For this updated candidate, see RELEASE-CHECK.md.

# DevBridge AI v1.0 — Verification & Test Report

**Date:** 2026-12-29  
**Platform:** Windows 11 Home (`10.0.26300`) · Node.js `v24.11.1`  
**Branch:** `feature/devbridge-v1-final`

## Live Verified End-to-End Test (`proj_e2e_add_test`)

- **Interactive IDE MCP (`/devbridge-run proj_e2e_add_test`):**
  - `devbridge_ping`, `get_project`, `get_queue_summary`, `claim_task`, `update_status`, `submit_code_proposal`, `submit_report`, `get_review` verified **10/10** through the active IDE connection (`custom-test-store`).
  - `prop_e2e_add_004` passed inside **real Windows AppContainer** (`OS_SANDBOX_ENFORCED`, `add(2, 3) === 5 (21.024ms) | tests 1 | pass 1 | fail 0`).
  - Live ChatGPT review (`codex.cmd`, existing ChatGPT login, zero API keys):
    - Attempt 3 returned genuine **`CHANGES_REQUIRED`** (`rev_e939a68a-0267-4039-81f2-dc0f4efc9e65`), revealing the evidence-forwarding gap.
    - Attempt 4 (with authoritative `proposal-receipts.json` evidence + on-disk SHA-256 verification) returned **`ACCEPTED`** (`rev_d19ac2c8-600e-4039-addc-0d5be646cf27`) → task **`COMPLETED`**.
  - Duplicate review attempt rejected (`INVALID_STATE_TRANSITION`).
  - Zero real DevBridge credits spent, zero Supabase writes, zero API keys used.

## Offline Windows Verification Suite (27 Suites)

- **Total:** **158 passed, 0 failed, 1 skipped** (`CAP-7` in `scripts/test-provider-capabilities.mjs`).
- Key suites:
  - `scripts/test-v1-sample-task-manager-e2e.mjs`: **1/1** (multi-task CRUD + responsive UI, AppContainer failure/correction, `CHANGES_REQUIRED` → `ACCEPTED`, automatic `project_status: 'COMPLETED'` + single `FINAL_DELIVERY_REPORT` event, duplicate review blocked)
  - `scripts/test-proposal-fingerprint-parity.mjs`: **2/2**
  - `scripts/test-review-evidence-forwarding.mjs`: **4/4**
  - `scripts/test-execution-policy-v3.mjs`: **6/6**
  - `scripts/test-native-windows-appcontainer.mjs`: **6/6**
  - `scripts/test-windows-workspace-isolation.mjs`: **4/4**
  - `scripts/test-production-sandbox-e2e.mjs`: **11/11**
  - `scripts/test-restricted-session.mjs`: **8/8**
  - `scripts/test-execution-screen.mjs`: **7/7**
  - `scripts/test-secure-execution-readiness.mjs`: **9/9**
  - `scripts/test-provider-capabilities.mjs`: **6 pass, 0 fail, 1 skip (`CAP-7`)**
  - `scripts/test-brief-identity-and-proposal-pipeline.mjs`: **6/6**
  - `scripts/test-stale-worker-promotion-guard.mjs`: **4/4**
  - `scripts/test-recovery-confirmation.mjs`: **6/6**
  - `scripts/test-review-commit-reconciliation.mjs`: **6/6**
  - `scripts/test-installer-safety.mjs`: **1/1**
  - `dist/tests/automatic-execution-recovery.test.js`: **3/3**
  - `dist/tests/unit.test.js`: **6/6**
  - `dist/tests/communication.test.js`: **8/8**
  - `dist/tests/mcp-integration.test.js`: **7/7**
  - `dist/tests/watcher.test.js`: **2/2**
  - `dist/tests/resilience.test.js`: **1/1**
  - `dist/tests/worker-safety.test.js`: **5/5**
  - `dist/tests/worker-production-wiring.test.js`: **4/4**
  - `dist/tests/worker-provisioner-and-adapter.test.js`: **3/3**
  - `dist/tests/dedicated-worker.test.js`: **9/9**
  - `scripts/devbridge-phase5-checks.mjs`: **23/23**

## Known Limitations

- Unattended headless `agy.exe 1.6.5` coding remains **BLOCKED** by design (`init.tools` advertises 60 tools without pre-execution credential-isolation proof). Interactive Antigravity IDE MCP (`/devbridge-run`) is the supported v1.0 coding workflow.
- Windows installer executable (`DevBridge-AI-Setup.exe`) is unsigned (standard local build).
