# DevBridge AI — Unified Backend Architecture & Migration Plan

> **Scope:** Architectural audit and phased migration plan only. The existing `LocalBridgeServer` (`phase2/src/bridge/local-bridge.ts`) remains active and unchanged until its replacement is built, verified offline, and approved for rollout.

## 1. Current `LocalBridgeServer` Responsibility Audit

`LocalBridgeServer` currently bundles transport, authentication, local state persistence, provider verification, and project orchestration inside a single HTTP server bound to `127.0.0.1:43117`.

### HTTP Route Inventory (23 routes)

| Group | Route | Method | Responsibility |
| --- | --- | --- | --- |
| Health & Status | `/v1/health` | `GET` | Liveness check and service version (`0.2.2`) |
| Health & Status | `/v1/status` | `GET` | Paired bridge status, active projects, workspace metadata |
| Pairing & Session | `/v1/pairing/challenge` | `POST` | Issue short-lived pairing challenge bound to authenticated Supabase user |
| Pairing & Session | `/v1/pairing/verify` | `POST` | Exchange challenge for scoped pairing token (replay-protected) |
| Pairing & Session | `/v1/pairing/revoke` | `POST` | Revoke active pairing token |
| Connections | `/v1/connections/status` | `GET` | Read manual disconnect preferences and bridge status |
| Connections | `/v1/connections/disconnect` | `POST` | Persist manual disconnect, abort running jobs/processes, pause Supabase `RUNNING` projects, return `stopConfirmed` (`503` if pause unconfirmed) |
| Connections | `/v1/connections/connect` | `POST` | Explicit user connect (clears manual disconnect preference and verifies provider live) |
| Connections | `/v1/connections/verify` | `GET` | Verify `chatgpt` (Codex CLI + login status + MCP) or `antigravity` (IDE + CLI + MCP + distinct `authStatus`) respecting manual disconnect |
| Workspace | `/v1/workspace/validate` | `POST` | Validate directory containment, symlink safety, optional creation |
| Workspace | `/v1/workspace/browse` | `POST` | Safe directory listing for user selection |
| Workspace | `/v1/workspace/authorize` | `POST` | Persist explicit user-approved workspace mapping per account/project |
| Project Lifecycle | `/v1/project/lifecycle` | `POST` | Start, pause, resume, sync lifecycle transitions against Supabase with readiness guard |
| Project Lifecycle | `/v1/project/orchestrate` | `POST` | Run/schedule `EngineOrchestrator.runProjectCycle` with per-project lock and watchdog |
| Project Lifecycle | `/v1/project/cancel` | `POST` | Cancel project, stop active worker processes, release leases |
| Project Lifecycle | `/v1/project/logs` | `GET` | Read bounded project execution logs |
| Project Lifecycle | `/v1/project/progress` | `GET` | Read live task/phase/worker progress and `cloudSyncPending` / `lastSyncedAt` |
| Project Lifecycle | `/v1/project/legacy-audit` | `GET` | Read-only audit of legacy projects against original requirements |
| Approvals & Recovery | `/v1/approval/consume` | `POST` | Consume explicit approval record atomically |
| Approvals & Recovery | `/v1/recovery/run` | `POST` | Trigger safe recovery for paused/interrupted project work |
| Task Recovery | `/v1/task/recovery/preflight` | `POST` | Read-only preflight inspecting reports, reviews, workspace layout, and target reconciliation |
| Task Recovery | `/v1/task/recovery/authorize` | `POST` | Persist authenticated, user-authorized single extra attempt grant |
| Task Recovery | `/v1/task/recovery/cancel` | `POST` | Cancel pending task recovery |

### Non-HTTP Responsibilities

1. **Auth & Security Controls:** Supabase JWT verification + short-lived cache, pairing challenge/nonce replay window, strict extension origin check, per-user workspace isolation.
2. **Persistence:** Atomic JSON files with backup recovery for authorized workspaces, manual connection preferences, execution logs, and in-flight task state (`DEVBRIDGE_STORE_DIR`).
3. **Process & Scheduler Ownership:** Single-project lock map (`scheduledJobs`), `EngineOrchestrator` invocation, active child-process registry (`activeProcesses`), Windows/POSIX process-tree termination on cancel/disconnect/expiry.
4. **Clock & Lease Watchdog:** Periodic `renew_project_heartbeat_safe` checks, confirmed heartbeat/budget deadline enforcement, and safe DB `PAUSED` transition when renewals fail or budgets expire.
5. **Provider Verification:** Local executable lookup (`CODEX_CLI_PATH`/npm/`PATH`/Appx for Codex; `~/.gemini/bin`/`DEVBRIDGE_AGY_PATH` for Antigravity), exit-code-aware Codex auth evaluation, and stdio MCP `devbridge_ping`.

---

## 2. Target Unified Backend Architecture

**Goal:** Users open DevBridge in Microsoft Edge, sign in, and use ChatGPT/Codex and Google Antigravity without manually starting PowerShell or managing a separate `127.0.0.1:43117` Local Bridge card.

```text
Edge Extension (Native Messaging) ----\
Codex / ChatGPT (MCP stdio) -----------+--> Shared DevBridge Application Core
Antigravity (MCP stdio) --------------/        (single scheduler & domain layer)
                                                |
                                                +-- Auth / Origin / Role Guard
                                                +-- Connection Prefs & Verification
                                                +-- Workspace Guard & File Safety
                                                +-- Approvals & Recovery Grants
                                                +-- EngineOrchestrator & Credit Guards
                                                +-- Persistent Atomic Store & Supabase Sync
```

### Core Design Principles

1. **One shared domain package, three thin transports:**
   - **Edge Native Messaging Host** (`com.devbridge.ai.host`): per-user host manifest registered once; Edge launches the host automatically on demand and closes cleanly when idle. Zero TCP/HTTP port listener.
   - **Codex MCP stdio server** (`role = 'chatgpt'`): keeps the exact 10-tool MCP contract (`create_task`, `devbridge_ping`, `get_project`, `get_queue_summary`, `get_report`, `get_review`, `get_task`, `recover_task`, `submit_plan`, `submit_review`).
   - **Antigravity MCP stdio server** (`role = 'antigravity'`): keeps the exact 9-tool MCP contract (`claim_task`, `devbridge_ping`, `get_project`, `get_queue_summary`, `get_review`, `get_task`, `renew_lease`, `submit_report`, `update_status`).
   - The caller's **entry point alone** determines its trusted role; no request payload can escalate privileges.

2. **Single authoritative scheduler per project:**
   - Multiple stdio clients and extension tabs may run simultaneously.
   - Project ownership is enforced through durable Supabase leases (`claim_session_id`, `version`, heartbeat expiry), atomic conditional updates, and a per-user local lock file / access-controlled named pipe (`\\.\pipe\devbridge-ai-<user-hash>` on Windows, `0600` Unix socket on POSIX) — never a TCP listener.
   - If the lock is already held by another process for the same project, requests return live status or `ORCHESTRATION_IN_PROGRESS` instead of starting a second scheduler.

3. **Security & Contract Parity:**
   - **Supabase RLS & JWT:** Every DB mutation still runs with the signed-in user's JWT; zero elevated service-role keys in local binaries.
   - **Workspace authorization:** Existing `devbridge-workspaces` store format and explicit user approval requirement carry over unchanged.
   - **Manual disconnect persistence:** Same `connPrefs` store and `pendingDisconnects` reconciliation rules; passive checks never auto-reconnect.
   - **Credit & billing integrity:** Same server-controlled costs (`500` planning / `1500` development / `300` review), canonical idempotency keys, affordability pre-checks, and zero-charge verification-only recovery.
   - **Approvals & recovery:** Same `task_recovery_grants` atomic consumption, one-attempt-per-grant cap, and strict Phase 5 verification gates.

4. **Protocol Replacement Mapping:**
   - Pairing challenge/verify/revoke over HTTP becomes OS-enforced caller identity (Native Messaging `allowed_origins` for Edge + authenticated Supabase JWT) — eliminating the HTTP CSRF/origin surface entirely while retaining per-session nonce replay guards for sensitive state mutations.
   - All 19 operational routes (`/v1/connections/*`, `/v1/workspace/*`, `/v1/project/*`, `/v1/approval/consume`, `/v1/recovery/run`, `/v1/task/recovery/*`) become typed RPC actions routed into the exact same shared service class (`DevBridgeCoreService`).

---

## 3. Phased Migration Plan

| Phase | Action | Gate / Rollback |
| --- | --- | --- |
| **Phase A — Extract Shared Core** | Move handlers out of `LocalBridgeServer` into transport-agnostic `DevBridgeCoreService` (no behavior change). Have existing HTTP server call `DevBridgeCoreService`. | All existing offline, Phase 5, CampusBite, and disposable DB tests stay green. |
| **Phase B — Add Native Messaging Adapter** | Add framed stdin/stdout Native Messaging entrypoint (`1 MB` chunked messages), single-file host executable wrapper, and per-user opt-in installer/uninstaller (Windows `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\...`). | Verify offline round-trip, origin rejection, crash recovery, and clean uninstall. Keep HTTP bridge available behind feature flag. |
| **Phase C — Switch MCP Entrypoints to Core** | Wire both Codex and Antigravity MCP stdio entrypoints directly to the shared store + Supabase lease coordinator (`DevBridgeCoreService`), ensuring no duplicate schedulers across concurrent processes. | Verify exact 10-tool / 9-tool schemas, SHA-256 bundle parity, and concurrent-scheduler conflict tests. |
| **Phase D — Extension Dual-Mode Adapter** | Add transport abstraction in `extension/js/services/connection-service.js`: prefer `chrome.runtime.connectNative('com.devbridge.ai.host')` when registered; fall back cleanly with clear setup prompt if unregistered. Keep manual disconnect & `pendingDisconnects` reconciliation identical. | Verify Edge load-unpacked workflow, reconnect, disconnect sync (`503`/timeout), account switch, and completed-project guards. |
| **Phase E — Remove Legacy Bridge (Final Cutover)** | Only after user sign-off on live staging verification: hide the separate Local Bridge card, deprecate port `43117` startup instructions, and remove `LocalBridgeServer` HTTP listener after one rollback release window. | Keep archived rollback bundle + backup of plugin configs outside Git before removing HTTP bridge. |

---

## 4. Plugin Variant Audit (Current Checkout `4494aae`)

| Variant Folder | Manifest Name | Version | Status | Disposition |
| --- | --- | --- | --- | --- |
| `phase2/plugins/antigravity` | `devbridge-antigravity-test` | `0.2.2` | Active canonical Antigravity plugin (9 tools) | Keep & rebuild ZIP |
| `phase2/plugins/chatgpt-recovery` | `devbridge-chatgpt-recovery-test` | `0.2.2` | Active canonical ChatGPT/Codex plugin (10 tools) | Keep & rebuild ZIP |
| `phase2/plugins/chatgpt-automation` | `devbridge-chatgpt-automation-test` | `0.2.2` | Active Codex automation alias (same bundle source) | Keep & rebuild ZIP |
| `phase2/plugins/chatgpt-comm` | `devbridge-chatgpt-comm-test` | `0.2.2` | Compatibility alias required by `mcp-integration.test.ts` | Keep & rebuild ZIP |
| `phase2/plugins/chatgpt` | `devbridge-chatgpt-test` | `0.2.2` | Base alias (same bundle source) | Keep & rebuild ZIP |
| `phase2/plugins/chatgpt-gate` | `devbridge-chatgpt-gate-test` | `0.1.1` | Outdated superseded variant | Candidate for archival/removal after confirming zero external configs reference it |
| `phase2/packages/*-0.1.1.zip`, `*-0.2.0.zip`, `*-0.2.1.zip` | Historical ZIPs | `0.1.1–0.2.1` | Outdated packages from `04-12-2026` | Do not install; retain only until superseded `0.2.2` ZIPs are rolled out |

---

## 5. Remaining Limitations & Open Prerequisites

- Native Messaging registration requires a one-time per-user installation step (registry key on Windows or manifest JSON on macOS/Linux) pointing at the Edge extension ID.
- Antigravity authentication cannot be cryptographically verified offline without reading secret tokens or starting a live model request; current checks distinguish installation, MCP availability, and auth-artifact presence honestly (`authStatus: 'unverified' | 'missing'`).
- Removing `LocalBridgeServer` requires live Edge + Codex + Antigravity staging verification first, which is out of scope for offline stabilization.

