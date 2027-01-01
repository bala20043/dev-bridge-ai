# DevBridge AI — Phase 3 Multi-File & Large-Project Engine Requirements

**Status:** Requirements & Architecture Blueprint (Implementation NOT started)  
**Target Baseline:** Post-Phase 2 (`reviewEngineVersion: 2.1.0`, unified `project-sync.mjs`)  
**Target Laptop Constraint:** AMD Ryzen 5 5500U, Windows 11 Home, ~5.85 GB usable RAM

---

## 1. Current Hardcoded Limits Inventory (Enforced Today)

| Limit | Current Value | Enforcing File / Function | Modes | Type | Safe Expansion Strategy |
| --- | --- | --- | --- | --- | --- |
| Static web manifest | 4 fixed files (`index.html`, `style.css`, `app.js`, `test/app.test.cjs`) | `backend/spec.mjs` → `spec()` | 1, 2, 3 | Architectural | Replace fixed array with plan-validated dynamic manifest schema |
| Node.js manifest | 2 fixed files (`src/app.js`, `test/app.test.cjs`) | `backend/spec.mjs` → `spec()` | 1, 2, 3 | Architectural | Support configurable entry + module + test directories |
| Max planning tasks | 6 tasks | `backend/spec.mjs` → `combine()` | 1, 2, 3 | Architectural | Support DAG up to 32 tasks executed in topological waves |
| Single file size cap | 96 KiB | `backend/mode3-health.mjs` → `MAX_SINGLE_FILE_BYTES` | 3 | Security + Context | Keep bounded (e.g., 128 KiB per source file) to fit model output |
| Combined prompt target | 120 KiB | `spec.mjs`, `gateway-workflow.mjs`, `hybrid-workflow.mjs` | 1, 2, 3 | Context | Switch to interface/signature summaries for non-target files |
| Combined proposal hard cap | 150,000 bytes | `backend/workflow.mjs`, `gateway-client.mjs` | 1, 3 | Security | Apply cap per batch/task instead of entire project |
| Native message frame | 32,000 bytes | `backend/session.mjs` → `reader()` | 1, 2, 3 | Security/IPC | Keep fixed; rely on Phase 2 pagination (`page`, `pageSize`) |
| Brief description limit | 12–3,800 chars | `backend/spec.mjs` → `spec()` | 1, 2, 3 | Architectural | Allow structured requirement attachments stored on disk by hash |
| Supported project kinds | `'web'`, `'node'` only | `backend/spec.mjs`, `extension/pages/create-project.js` | 1, 2, 3 | Architectural | Add explicit capability matrix per mode before enabling new stacks |

---

## 2. Dynamic File Manifests & Multi-Folder Support
- Replace hardcoded `targets` with a validated **Project Manifest v1** containing `{ rootLayout, files: [{ path, role, language, dependsOn, maxBytes }], entryPoint, testCommand }`.
- Keep `validateProposalPath()` strict defense-in-depth (reject traversal, ADS, Windows reserved names, `.env*`, `.git`, `.ssh`, `*.pem`, `*.key`).
- Enforce explicit allowlisted folders (`src/`, `lib/`, `components/`, `pages/`, `styles/`, `assets/`, `tests/`).

## 3. Dependency-Aware Task Graph (DAG) & File-by-File Development
- Execute tasks in topological waves using `dependsOn` keys.
- Generate shared contract/interfaces first (types, API routes, state schema, CSS tokens), then feature modules, then integration tests.
- On isolated failure, invalidate **only** the failing file and its direct dependents — never regenerate unrelated verified files.

## 4. Context Management & Bounded Memory
- Send full source only for the target file + direct imports; send AST/export summaries for indirect dependencies.
- Keep at most one active headless Edge verification context at a time on ≤6 GB RAM laptops.
- Stream/paginate checkpoints and activity logs so Node heap stays compact.

## 5. Scalable Verification
- Run targeted unit tests per modified module during iteration; run full suite + multi-viewport Edge CDP once per assembled release candidate.
- Preserve independent fingerprint scopes: `baselineFingerprint`, `applicationFingerprint`, `verificationWorkspaceFingerprint`, `trustedTestSuiteFingerprint`.

## 6. Recommended Implementation Sequence
1. **3A:** Dynamic Manifest v1 validator + schema tests (Mode 3 first, then Mode 2, then Mode 1).
2. **3B:** Multi-page static websites (`index.html` + multiple HTML/JS/CSS modules, 5–12 files) with relative-link checker.
3. **3C:** Dependency-graph task scheduler + interface-contract extractor (targeted context budgeting).
4. **3D:** Multi-module Node.js apps with safe allowlisted dependency verification (no unapproved network installs).
5. **3E:** Optional Python / React / TypeScript adapters behind explicit per-mode capability flags and AppContainer verification profiles.
