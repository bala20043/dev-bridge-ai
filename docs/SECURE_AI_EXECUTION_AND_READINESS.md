# Secure AI Authentication, Windows Isolated Execution & Pre-Billing Readiness

**Version:** 0.2.2  
**Branch:** `feature/unified-mcp-backend`  
**Platform:** Windows 11 Home (with honest fail-closed non-Windows behavior)

---

## 1. Architecture Overview

DevBridge AI maintains one unified MCP backend with zero separate Local Bridge and zero localhost control ports:

```
Edge Extension
  → Edge Native Messaging (com.devbridge.ai.host)
  → Unified DevBridge Core (single-owner runtime + named-pipe IPC)
  → ExecutionReadinessService (zero-charge preflight)
  → Secure Provider Integration (Codex CLI / Antigravity CLI)
  → Windows AppContainer + Job Object Isolated Workspace
  → Independent Verification (2-process restart + order integrity + tests)
  → Transactional Workspace Synchronization
```

### Separation of Trusted Provider Communication vs. Untrusted Workspace Execution
- **Trusted host-side provider communication** uses existing user-managed CLI logins (`codex` / `agy login --status`) without extracting, copying, or exposing OAuth tokens, cookies, browser profiles, or Supabase keys into any workspace.
- **Untrusted workspace execution** (generated code, generated tests, module probes, foundation HTTP servers, e-commerce HTTP servers, verification-only recovery, timeout recovery, and descendants) runs inside a **Windows AppContainer + Job Object** (`devbridge-sandbox.exe`) with:
  - Zero network capability by default (`allowNetwork: false`).
  - Explicit `FullControl` ACL only on the isolated temp workspace (and temp DB directory when required), revoked in `finally`.
  - Clean minimal Unicode environment block (inherited secrets stripped).
  - Stdio-only handle inheritance (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`).
  - `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` guaranteeing descendant process termination.
  - Ephemeral AppContainer profile deleted after execution.

---

## 2. Shared Execution Readiness Service

Module: `phase2/src/core/execution-readiness.ts`  
Native Messaging action: `readiness.check` (allowlisted, zero credits, zero workers, zero grants touched).

Every readiness evaluation checks:
- Valid session & ownership
- Project lifecycle & remaining duration budget
- Competing leases & unreviewed saved reports
- Authorized writable workspace
- Live native Windows AppContainer probe (`devbridge-sandbox.exe probe`)
- Provider installation, verified auth status, MCP reachability, manual disconnect preference
- Honest secure execution compatibility (distinguishing host sign-in from isolated coding execution)
- Brief validity, requirement resolution, unsupported mandatory checks
- Windows command-line budget
- Wallet read health & sufficient DevBridge credits

### Pre-Billing & Pre-Claim Protection
- `EngineOrchestrator.executeSingleTask()` re-validates mandatory isolation capabilities **immediately before** calling `claim_task_with_recovery_grant`.
- If readiness fails after user authorization but before claim, the recovery grant stays **UNCONSUMED**, the task attempt is **NOT incremented**, and **0 credits** are debited.

---

## 3. Credit Accounting Rules

| Stage | DevBridge Credits |
| --- | --- |
| Planning | 500 |
| Development | 1,500 |
| Review | 300 |
| Verification-only recovery | **0** development credits |
| Readiness check (`readiness.check`) | **0** |

No credits are deducted for missing CLIs, missing/expired auth, missing MCP tools, unavailable sandbox, incompatible provider execution mode, invalid workspaces, wallet read failures, insufficient balance, or failed preflight checks.

---

## 4. Simple User Guide (No Manual PowerShell Required)

1. Double-click **`DevBridge-AI-Setup.exe`** and click **Install**.
2. Open DevBridge in Microsoft Edge.
3. Open **Connections** to view **ChatGPT / Codex** and **Google Antigravity**.
4. Select **Check Readiness** to verify sign-in, MCP tools, and Windows workspace protection with zero credits used.
5. For paused projects with existing files, review the recovery modal:
   - If verification-only recovery is eligible, DevBridge verifies existing files inside Windows AppContainer at **0 development credits**.
   - If secure coding execution is unavailable for an external CLI on a boundary-constrained task, DevBridge clearly displays that the provider is signed in on the host but secure isolated coding execution is unavailable, and keeps your credits and grants untouched.
6. Manual **Disconnect** preferences are always preserved; paused projects require explicit manual **Resume**.

---

## 5. Honest Capability Boundaries

- **External AI CLIs (`agy` / `codex`):** Require their own user-profile credentials and cloud sockets, so they cannot run inside a zero-capability AppContainer without a brokered auth proxy.
- **External deployment / Supabase policies:** Filesystem AppContainer isolation alone cannot certify constraints like *"Do not deploy publicly."* or *"Do not modify Supabase."*
- **Database migrations:** No new Supabase SQL migration is required; all 24 existing migrations remain intact and verified in disposable PGlite.
- **Windows installer:** Self-contained (`DevBridge-AI-Setup.exe`), unsigned.

