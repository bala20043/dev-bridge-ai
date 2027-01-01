# DevBridge AI — Production Readiness, Stability, Automation & Reliability Audit (Phase 1)

**Audit Date:** 2026-12-31  
**Final Classification:** **B. READY WITH DOCUMENTED LIMITATIONS**  
**Live AI Calls During Audit:** 0 (Codex: 0, Antigravity: 0, Gateway: 0, Paid APIs: ₹0, DevBridge Credits: 0, ZIP files: 0)

---

## 1. Executive Summary
DevBridge AI has **three working local execution modes** (`Mode 1 — Automatic Codex`, `Mode 2 — Assisted Hybrid`, `Mode 3 — Automatic Gateway`) plus preserved `Mode 4 — Hosted Execution`. All three historical flagship deliveries (**Expense Tracker**, **GradeFlow**, **BudgetFlow**) plus **Mode3-Adder** and **Study Timer** passed 100% SHA-256 hash verification and read-only Node test suites.

This Phase 1 audit discovered **8 concrete defects/gaps**, repaired **4 low-risk production defects immediately** (with timestamped non-ZIP backup at `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backup-audit-20261231-215112`), and documented the remaining structural limitations for Phase 2.

---

## 2. Actual Production Architecture & Dependency Map
- **Edge Extension (MV3, ID `bmndbpfdmeefbikdhmdgdmkimjmngjba`):** `C:\Users\balam\Downloads\devbridge ai\extension`
  - Strict CSP enforced (`default-src 'self'`, zero inline handlers, zero `eval`/`new Function`).
  - Execution services: `local-codex-service.js` (Mode 1), `hybrid-execution-service.js` (Mode 2), `gateway-execution-service.js` (Mode 3), `project-service.js` / `task-service.js` / `payment-service.js` (Hosted Mode 4).
- **Native Messaging Host (`com.devbridge.custom_v1`):** `C:\Users\balam\Downloads\DevBridge-Custom-Codex\Launcher.exe` (origin pinned to `chrome-extension://bmndbpfdmeefbikdhmdgdmkimjmngjba/`).
- **Production Backend Modules:** `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\`
  - Routing/IPC: `session.mjs`, `native-host.mjs`, `project-sync.mjs`
  - Mode 1: `workflow.mjs`, `spec.mjs`
  - Mode 2: `hybrid-workflow.mjs`, `hybrid-candidate-engine.mjs`, `hybrid-boundary-testing.mjs`, `hybrid-project-migration.mjs`
  - Mode 3: `gateway-workflow.mjs`, `gateway-client.mjs`, `mode3-health.mjs`, `mode3-review-verifier.mjs`
  - Shared verification/evidence: `browser-evidence.mjs`, `candidate-identity.mjs`, `evidence-key-store.mjs`, `correction-engine.mjs`, `review-pipeline.mjs`, `design-system.mjs`
- **Consolidated TypeScript Runtime:** `C:\Users\balam\Downloads\devbridge-ai-cli-consolidation\phase2` (`reviewEngineVersion: 2.0.0`, `schemaVersion: 2`, AppContainer `devbridge-sandbox.exe`).
- **Inactive/Duplicated Files Identified (NOT deleted per safety rules):**
  - `backend/mode3-design-system.mjs` — zero callers (both `gateway-workflow.mjs` and `hybrid-workflow.mjs` import `design-system.mjs`).
  - `backend/workflow.mjs.before-review` — historical backup snapshot.
  - `local-codex/build.js` — drifted copy between `DevBridge-Custom-Codex\local-codex\build.js` (4,415 B) and `extension\local-codex\build.js` (4,576 B).
  - `.mode2-assisted-store/comm/backups/*.corrupt.*.json` — 3 historical migration backup files.

---

## 3. Execution Mode Comparison

| Mode | Status | Pipeline | Delivered Reference |
| --- | --- | --- | --- |
| **Mode 1 — Automatic Codex** | **PASS (with size/type limits)** | `session.mjs` → `workflow.mjs` → AppContainer → Codex review → `Delivery.json` | Expense Tracker (5/5 hashes, 3/3 tests), Study Timer (5/5 hashes) |
| **Mode 2 — Assisted Hybrid** | **PARTIAL (one-command partial; unattended blocked)** | `session.mjs` → `hybrid-workflow.mjs` → MCP shared store → `/devbridge-run` → `submit_code_proposal` → Edge CDP + boundary tests → Codex review → `Delivery.json` | GradeFlow (`prj-m2a-81c5a097-63c3-4212-9e5f-e8750efd0b68`, 4/4 hashes, 9/9 tests, 34/34 CDP) |
| **Mode 3 — Automatic Gateway** | **PASS (with size/type limits)** | `session.mjs` → `gateway-workflow.mjs` → Alpha X Gateway (free models) → file checkpoints → AppContainer + browser → Codex review → `Delivery.json` | BudgetFlow (`prj-m3-c576bf85-053e-4f7e-959a-18dc0764cc99`, 5/5 hashes, 12/12 tests), Mode3-Adder (3/3 hashes) |
| **Mode 4 — Hosted Execution** | **PASS (preserved)** | Extension services + Supabase auth + billing separation | Unmodified; zero hosted credits consumed |

---

## 4. Verified Supported Project Types & Size Limits

| Technology / Scope | Mode 1 | Mode 2 | Mode 3 | Notes |
| --- | --- | --- | --- | --- |
| Static HTML/CSS/JS Website (`web`) | **FULLY SUPPORTED** | **FULLY SUPPORTED** | **FULLY SUPPORTED** | Fixed 4-file manifest (`index.html`, `style.css`, `app.js`, `test/app.test.cjs`) |
| Node.js CommonJS Module (`node`) | **FULLY SUPPORTED** | **FULLY SUPPORTED** | **FULLY SUPPORTED** | Fixed 2-file manifest (`src/app.js`, `test/app.test.cjs`) |
| Multi-page Website (>4 files) | UNSUPPORTED | UNSUPPORTED | UNSUPPORTED | Blocked by `spec.mjs` manifest |
| Python / React / TypeScript / Full-stack / DB | UNSUPPORTED | UNSUPPORTED | UNSUPPORTED | `spec.mjs` throws `INVALID_BRIEF` |

- **Max brief description:** 12–3,800 characters (`spec.mjs`).
- **Max single file size:** 96 KiB (`mode3-health.mjs`).
- **Max combined project size:** 120 KiB prompt target / 150,000 bytes hard cap (`workflow.mjs`).
- **Max plan tasks:** 6 (`spec.mjs`).
- **Max native messaging frame:** 32,000 bytes (`session.mjs`).

---

## 5. Automation Capabilities & Mode 2 Manual Requirements
- **A. Automatic review dispatch:** **IMPLEMENTED / OFFLINE VERIFIED** (`AutoReviewDispatcher` + `test-auto-review-dispatcher.mjs` EXIT=0).
- **B. Automatic correction task creation:** **IMPLEMENTED / OFFLINE VERIFIED** (`submitReview` returns `CHANGES_REQUIRED` → task reopened to `READY`).
- **C. Automatic correction within active IDE session:** **PARTIAL** (supported by `/devbridge-run` rules for AppContainer validation failures, **not** yet seamless across async Codex review wait without manual follow-up).
- **D. Fully unattended `agy.exe` execution:** **BLOCKED** by `AGY_TOOLS_ADVERTISED` (`60` tools, `hasEffectivePermissionsField: false`).

---

## 6. Request & Token Efficiency Findings
- **Expense Tracker (Mode 1):** `2` Codex requests used in final delivery receipt (historical earlier attempts reached 5/6 before final clean delivery).
- **GradeFlow (Mode 2):** Codex **5/5**, Antigravity **4/4**, Credits **0**. Extra rounds caused by (1) missing browser evidence on initial `AutoReviewDispatcher` call (`rev_4c024846`), (2) 2-file delta receipt missing `index.html`/`style.css` hashes (`review-d1e4fe86`), and (3) premature `round2()` rounding `39.999 → 40` (`review-1db96580`).
- **BudgetFlow (Mode 3):** Codex **5/5**, Gateway **9/10**, Credits **0**. `attemptHistory` actually recorded **34,952 total tokens** (15,891 input + 19,061 output across 6 `code_generation` + 3 `code_debugging` calls, including **2 truncated `finish_reason: "length"` responses**), even though `Delivery.json` reported `tokenUsage: "Unknown"`. **Fixed in `gateway-workflow.mjs` for all future runs.**

---

## 7. Security & Data Protection Findings
- **PASS:** Strict MV3 CSP (`manifest.json`), zero inline handlers, zero `eval`/`new Function`.
- **PASS:** Native messaging origin pinned to `chrome-extension://bmndbpfdmeefbikdhmdgdmkimjmngjba/`.
- **PASS:** Secret-in-brief rejection (`POSSIBLE_SECRET`), unsupported project type rejection (`INVALID_BRIEF`), path traversal & absolute path rejection, `verifyDeliveryReceipt()` root confinement & SHA-256 verification.
- **PASS:** `AGY_TOOLS_ADVERTISED` guard blocks unattended CLI execution (`state: "ASSISTED_ONLY"`, `ready: false`, `automationLevel: 3`).
- **FIXED (DEFECT):** `validateProposalPath()` previously allowed `.env`, `.env.local`, `.git`, `.ssh`, `.npmrc`, `*.pem`, `*.key`. Hardened with `SENSITIVE_PATH_RE`.

---

## 8. Performance & Resource Measurements (AMD Ryzen 5 5500U, 5,989 MB usable RAM)
- **Free RAM at audit time:** **473 MB** (tight memory headroom on target laptop).
- **Active process footprint:** `msedge` (24 procs, **990.9 MB**), `agy` (1 proc, **64.8 MB**), `node` (3 procs, **8.9 MB**), `codex` (3 procs, **5.0 MB**), `devbridge-native-host` (1 proc, **1.1 MB**).
- **No orphaned DevBridge sandbox or runaway Node processes detected.**

---

## 9. Defects Discovered & Repairs Implemented

| # | Severity | Defect | Status |
| --- | --- | --- | --- |
| 1 | HIGH | `validateProposalPath()` allowed sensitive dotfiles (`.env`, `.git`, `.ssh`, `*.key`, `*.pem`) | **FIXED** (`gateway-client.mjs`) |
| 2 | HIGH | `hybrid-boundary-testing.mjs` was disconnected from production Mode 2 workflow & review gate | **FIXED** (`hybrid-candidate-engine.mjs`, `hybrid-workflow.mjs`) |
| 3 | MEDIUM | `gateway-workflow.mjs` could write `tokenUsage: "Unknown"` despite `attemptHistory` containing exact token counts | **FIXED** (`gateway-workflow.mjs`) |
| 4 | MEDIUM | `session.mjs` stop regex only accepted `requests attempted [0-4]` even though `requestBudget` allows up to 12 | **FIXED** (`session.mjs`) |
| 5 | MEDIUM | `project-sync.mjs` only lists `.mode3-checkpoints` (Mode 2 & Mode 3), omitting Mode 1 `Project-*` folders | DOCUMENTED (Phase 2) |
| 6 | MEDIUM | `buildMode2ReviewEnvelope()` uses `executionMode: 'gateway'` slot for v2.0.0 schema compatibility (`originExecutionMode: 'hybrid'`) | DOCUMENTED (Phase 2) |
| 7 | LOW | Unused `mode3-design-system.mjs`, `workflow.mjs.before-review`, and drifted `local-codex/build.js` | DOCUMENTED (Phase 2) |
| 8 | LOW | 3 historical `.corrupt.*.json` backup files remain in `.mode2-assisted-store/comm/backups/` | DOCUMENTED (Phase 2) |

**Files Modified in This Audit:**
- `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\gateway-client.mjs`
- `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\hybrid-candidate-engine.mjs`
- `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\hybrid-workflow.mjs`
- `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\gateway-workflow.mjs`
- `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\session.mjs`

---

## 10. Complete Offline Regression Results

| Suite | Result |
| --- | --- |
| Security & Repair Verification (`AUDIT_REPAIR_VERIFICATION`) | **ALL PASS** |
| `tests/mode2-boundary-testing.test.mjs` | **5/5 PASS** (0 fail, 0 skip) |
| Delivered `Expense Tracker` `test/app.test.cjs` | **3/3 PASS** (0 fail, 0 skip) |
| Delivered `GradeFlow` `test/app.test.cjs` | **9/9 PASS** (0 fail, 0 skip) |
| Delivered `BudgetFlow` `test/app.test.cjs` | **12/12 PASS** (0 fail, 0 skip) |
| `scripts/test-auto-review-dispatcher.mjs` | **EXIT=0 (PASS)** |
| `scripts/test-stale-worker-promotion-guard.mjs` | **EXIT=0 (PASS)** |
| `scripts/test-review-evidence-forwarding.mjs` | **EXIT=0 (PASS)** |
| `scripts/test-proposal-fingerprint-parity.mjs` | **EXIT=0 (PASS)** |
| Delivered SHA-256 hash audit (5 projects) | **22/22 files verified OK** |
| `project-sync.mjs` Mode 2 & Mode 3 check | **2/2 `deliveryVerified: true`** |

---

## 11. Prioritized Next Development Roadmap (Phase 2)
1. **Unify `project-sync.mjs`** to include Mode 1 `Project-*` folders (`Expense Tracker`, `Study Timer`) alongside Mode 2 & Mode 3.
2. **Add native `executionMode: 'hybrid'` slot** to `phase2` review engine v2.1.0 so Mode 2 envelopes do not share the `'gateway'` schema slot.
3. **Deduplicate `local-codex/build.js`** and archive `mode3-design-system.mjs` / `workflow.mjs.before-review`.
4. **Expand multi-file/project-type support** (multi-page static sites, >4 files, configurable manifests) with dynamic token budgets to reduce `finish_reason: "length"` truncations on Mode 3.
5. **Memory optimization** on 6 GB laptops (avoid keeping unused Edge verification tabs open; trim polling frequency when idle).
