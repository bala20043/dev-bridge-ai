# DevBridge AI — Phase 3 Dynamic Multi-File Engine Architecture

**Date:** 2026-12-31  
**Classification:** **B. PHASE 3A–3F IMPLEMENTED WITH DOCUMENTED LIMITATIONS**  
**Non-ZIP Backup:** `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backup-phase3-20261231-220518`

---

## 1. Versioned Contract & Backward Compatibility
- **Classic Projects (default):** `developmentStrategy: "classic"` — unchanged 4-file `web` and 2-file `node` contracts.
- **Dynamic Multi-File Projects (explicit opt-in):** `manifestVersion: 2`, `developmentStrategy: "dynamic"`.
- Helper: `resolveProjectStrategy(input)` in `backend/spec.mjs`.

## 2. Production Modules Created
| Module | Responsibility |
| --- | --- |
| `backend/dynamic-project-manifest.mjs` | Schema validation, `DYNAMIC_RESOURCE_LIMITS` (20 files, depth 4, 20 tasks, 96 KiB/file, 512 KiB/project), strict Windows path security, symlink-safe nested directory creation |
| `backend/dynamic-task-graph.mjs` | Topological DAG ordering, cycle/missing/duplicate ownership detection, `calculateBudgetPreflight()`, deterministic `extractInterfaceContracts()` |
| `backend/dynamic-context-manager.mjs` | Task-scoped context assembly (only target + direct dependencies + contracts), `buildProjectMemoryIndex()`, `planReviewBatches()` |
| `backend/dynamic-development-coordinator.mjs` | Stage A/B/C verification (`validateSingleFile`, `validatePartialIntegration`, `validateCompleteIntegration`), `identifyCorrectionScope()`, atomic checkpoint/resume, atomic nested `deliverDynamicProject()` |

## 3. Production Integration
- **`backend/session.mjs`:** Added read-only `dynamic_capabilities` and `dynamic_manifest_validate` native actions (bounded under 32,000-byte frame limit).
- **`backend/workflow.mjs` (Mode 1), `backend/hybrid-workflow.mjs` (Mode 2), `backend/gateway-workflow.mjs` (Mode 3):** Connected via shared exports without duplicating business logic or altering classic execution semantics.
- **`extension/pages/create-project.js`:** Added strict-CSP **Development Strategy** (`classic` / `dynamic`) and **Project Size Preference** (`auto` / `small` / `medium` / `large`) selectors.

## 4. Resource Limits (`DYNAMIC_RESOURCE_LIMITS`)
- `maxFiles`: **20** (application files incl. tests; 21 rejected with `MAX_FILES_EXCEEDED`)
- `maxFolderDepth`: **4**
- `maxTasks`: **20**
- `maxSingleFileBytes`: **98,304** (96 KiB)
- `maxTotalProjectBytes`: **524,288** (512 KiB)
- `maxPromptBytes`: **150,000**
- `maxFrameBytes`: **32,000**
- `allowedKinds`: `['web', 'node']`
- `allowedWebExtensions`: `['.html', '.css', '.js', '.json', '.cjs']`
- `allowedNodeExtensions`: `['.js', '.cjs', '.json']`

## 5. Rollback Procedure
Restore backed-up files from `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backup-phase3-20261231-220518`. Existing classic projects require no migration.
