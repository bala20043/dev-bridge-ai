# DevBridge AI — Phase 4I.2 Confirmed Root Causes

**Date:** 2027-01-01  
**Failed Record:** `C:\Users\balam\DevBridge-Projects\Review-dc7fe95949ccbfab3ec51ef4f577b84774b28ef851ad52eca50b51081a1c78d8.json`  
**SHA-256:** `dc7fe95949ccbfab3ec51ef4f577b84774b28ef851ad52eca50b51081a1c78d8`

## Confirmed Root Causes (Exact Lines)
1. **`extension/pages/create-project.js` lines 40 & 554:** Defaulted `codexKind: 'node'` and sent `kind: data.codexKind || 'web'` in Mode 1 submissions.
2. **`backend/session.mjs` line 239:** `const resolvedKind = msg.kind || autoArch?.architecture?.internalKind || 'web'` let the stale `msg.kind: 'node'` override `planAutomaticArchitecture()`.
3. **`extension/pages/create-project.js` line 42 & `backend/workflow.mjs` line 41:** Frontend defaulted `codexBudget` to `4`, AND `workflow.mjs` had `Math.min(defaultLimit, input.requestBudget)` silently clamping any user budget > 4 down to `4`.
4. **`backend/session.mjs` line 290:** Live `run(build, progress, folder, input, checkpoint)` does not yet inject live Codex `fullstackAdapters` (`planFn`, `generateGroupFn`, `verifyFn`, `reviewFn`).
