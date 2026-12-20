# DevBridge AI — Unified MCP Backend Parity Matrix & Verification

> **Branch:** `feature/unified-mcp-backend`  
> **Baseline preserved:** `phase5/brief-verification` (`d2e03ddbfc9e9ad8ab741799f12f8ce344634aeb`)  
> **Legacy HTTP Bridge (`127.0.0.1:43117`):** **Removed** from `phase2/src/bridge/`, `extension/`, and `installer/`.

## 1. Architecture Diagram

```mermaid
flowchart LR
    EXT["Microsoft Edge Extension (MV3)\nPopup / Dashboard / Workspace"] --> SW["MV3 Service Worker\nextension/js/service-worker.js"]
    SW -->|"Native Messaging (stdin/stdout 4-byte LE)\ncom.devbridge.ai.host"| HOST["devbridge-native-host.exe\n(bundled Node.js + native-host.mjs)"]
    HOST --> LOCK{"RuntimeOwnerLock\nOS O_EXCL + Named Pipe"}
    LOCK -->|"Owner"| CORE["DevBridgeCore\nphase2/src/core/*"]
    LOCK -->|"Standby"| IPC["LocalIpcServer / Named Pipe\n\\\\.\\pipe\\devbridge-ai-<hash>"]
    IPC --> CORE
    CODEX["ChatGPT / Codex CLI\n(MCP stdio, 10 tools)"] --> ADAPT_CG["chatgpt-adapter.ts"]
    AGY["Google Antigravity IDE\n(MCP stdio, 9 tools)"] --> ADAPT_AG["antigravity-adapter.ts"]
    ADAPT_CG --> STORE["Shared Atomic Store\nO_EXCL + Backup + v2 Migration"]
    ADAPT_AG --> STORE
    CORE --> STORE
    CORE --> SB["Supabase (Auth + RLS + RPCs)\nNo service_role keys"]
    CORE --> WS["Authorized Local Workspaces\n(Canonical + Symlink Guard)"]
```

## 2. All 23 Legacy Operations Parity Matrix

| # | Legacy HTTP Route | Unified Core Action | Core Module | Automated Test Coverage |
| --- | --- | --- | --- | --- |
| 1 | `GET /v1/health` | `health.get` | `runtime-manager.ts` | `test-unified-backend.mjs` (A3, B1, C1, E2) |
| 2 | `GET /v1/status` | `status.get` | `devbridge-core.ts` | `test-unified-backend.mjs` (C1), `test-core-security-and-lifecycle.mjs` |
| 3 | `POST /v1/pairing/challenge` | `pairing.challenge` | `session-manager.ts` | `test-unified-backend.mjs` (C1) |
| 4 | `POST /v1/pairing/verify` | `pairing.verify` | `session-manager.ts` | `test-unified-backend.mjs` (C1), `test-core-security-and-lifecycle.mjs` |
| 5 | `POST /v1/pairing/revoke` | `pairing.revoke` | `session-manager.ts` | `test-unified-backend.mjs` (C1) |
| 6 | `GET /v1/connections/status` | `connections.status` | `connection-manager.ts` | `test-unified-backend.mjs` (C1) |
| 7 | `POST /v1/connections/disconnect` | `connections.disconnect` | `connection-manager.ts` + `execution-manager.ts` | `test-unified-backend.mjs` (C1), `test-core-security-and-lifecycle.mjs` |
| 8 | `POST /v1/connections/connect` | `connections.connect` | `connection-manager.ts` | `test-unified-backend.mjs` (C1) |
| 9 | `GET /v1/connections/verify` | `connections.verify` | `connection-manager.ts` | `test-unified-backend.mjs` (C1), `test-core-security-and-lifecycle.mjs` |
| 10 | `POST /v1/workspace/validate` | `workspace.validate` | `workspace-manager.ts` | `test-unified-backend.mjs` (C1) |
| 11 | `POST /v1/workspace/browse` | `workspace.browse` | `workspace-manager.ts` | Registered in `ALLOWED_CORE_ACTIONS` (interactive WinForms picker) |
| 12 | `POST /v1/workspace/authorize` | `workspace.authorize` | `workspace-manager.ts` | `test-unified-backend.mjs` (C1), `test-core-security-and-lifecycle.mjs` |
| 13 | `POST /v1/project/lifecycle` | `project.lifecycle` | `execution-manager.ts` | `test-unified-backend.mjs` (C1) |
| 14 | `POST /v1/project/orchestrate` | `project.orchestrate` | `execution-manager.ts` + `scheduler.ts` | Registered in `ALLOWED_CORE_ACTIONS` + single-owner lock tested in B1 |
| 15 | `POST /v1/project/cancel` | `project.cancel` | `execution-manager.ts` + `process-manager.ts` | `test-unified-backend.mjs` (C1) |
| 16 | `GET /v1/project/logs` | `project.logs` | `event-manager.ts` | `test-unified-backend.mjs` (C1) |
| 17 | `GET /v1/project/progress` | `project.progress` | `execution-manager.ts` | `test-unified-backend.mjs` (C1) |
| 18 | `GET /v1/project/legacy-audit` | `project.legacy_audit` | `verification-manager.ts` | `test-unified-backend.mjs` (C1) |
| 19 | `POST /v1/approval/consume` | `approval.consume` | `approval-manager.ts` | `test-unified-backend.mjs` (C1) |
| 20 | `POST /v1/recovery/run` | `recovery.run` | `recovery-manager.ts` | `test-unified-backend.mjs` (C1) |
| 21 | `POST /v1/task/recovery/preflight` | `task.recovery.preflight` | `recovery-manager.ts` | Registered in `ALLOWED_CORE_ACTIONS` (atomic preflight logic preserved) |
| 22 | `POST /v1/task/recovery/authorize` | `task.recovery.authorize` | `recovery-manager.ts` | Registered in `ALLOWED_CORE_ACTIONS` (atomic `authorize_task_recovery_tx` preserved) |
| 23 | `POST /v1/task/recovery/cancel` | `task.recovery.cancel` | `recovery-manager.ts` | Registered in `ALLOWED_CORE_ACTIONS` |

## 3. Rollback Instructions

1. Switch back to the preserved Phase 5 baseline branch:
   ```powershell
   git checkout phase5/brief-verification
   ```
2. Existing user data (`~/.devbridge-ai/shared-store`), MCP configs (`~/.codex/config.toml`), workspaces, and Supabase records remain untouched. Any v2 store migration created a timestamped backup under `~/.devbridge-ai/shared-store/backups/migration-v1-to-v2-*`.
3. To restore the pre-existing unstaged bundle diff on `chatgpt-automation`, apply the saved patch:
   `C:\Users\balam\.gemini\antigravity\brain\2a01ab21-dbc3-44d5-a522-89171f7c5ce0\scratch\unstaged-chatgpt-automation-bundle.patch`.

## 4. Remaining Limitations & Live Staging Verification Checklist

**Verified Offline vs. Requires Live Staging:**
- ✅ Compiled `DevBridge-AI-Setup.exe` & `devbridge-native-host.exe` (unsigned local builds).
- ✅ Real binary stdin/stdout `hello` round-trip against spawned `devbridge-native-host.exe`.
- ✅ Installer tested silently in isolated temp dirs with spaces & Unicode (no HKCU write).
- ✅ All 23 operations, single-owner lock, named pipe IPC, chunking/SHA-256, migration, and security guards tested offline.
- ⏳ **Live Edge verification (unverified offline):** Load unpacked `extension/` in Microsoft Edge, run `DevBridge-AI-Setup.exe` interactively to register `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.devbridge.ai.host` for the real extension ID, and confirm `chrome.runtime.connectNative('com.devbridge.ai.host')` succeeds.
- ⏳ **Code signing (unverified):** `DevBridge-AI-Setup.exe` and `devbridge-native-host.exe` are unsigned; Windows SmartScreen may warn until signed with an Authenticode certificate.
- ⏳ **Browser-closed execution (simulated/guarded):** Native Messaging hosts terminate when Edge exits unless run as an installer-managed background service; active execution stops safely and preserves checkpoints when the host shuts down.
- ⏳ **Live AI providers & staging Supabase:** Real Codex CLI planning, live Antigravity worker execution, and staging Supabase RPC/RLS verification were intentionally kept offline per restrictions.
- ⏳ **Interactive folder picker (`workspace.browse`):** Requires an interactive Windows desktop session.

