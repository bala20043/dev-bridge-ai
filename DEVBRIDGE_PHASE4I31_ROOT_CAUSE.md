# DevBridge AI — Phase 4I.3.1 Root Cause Forensics

## 1. Why the Second CampusFlow Attempt Executed Classic 2-File `node`
1. `extension/pages/project-workspace.js` line 483 invoked `lcSvc.continueReviewRecovery(p.id)` directly without checking `.mode3-checkpoints/` for a pending architecture migration.
2. `extension/js/services/local-codex-service.js` line 539 dispatched `RESUME-REVIEW <hash>` with the old `kind: 'node'`.
3. `backend/session.mjs` line 264 set `isLegacyResume = true` and **skipped** `planAutomaticArchitecture()` completely, bypassing `resolveMode1Route()`, `createMode1FullStackAdapters()`, and `runFullStackWorkflow()`.

## 2. Why Independent Review Failed with `sourceFingerprint` Mismatch
In `backend/workflow.mjs`:
- Line 118 computed `bind.sourceFingerprint = fp(ws)` **BEFORE** proposal promotion (when `ws` held only the guard test file).
- Line 130 passed that **pre-promotion** hash to `submitCodeProposal()`, which saved it in `proposal-receipts.json` (`verifiedExecution.sourceFingerprint`).
- Line 146 computed `const fingerprint = fp(ws)` **AFTER** proposal promotion (when `ws` held `src/app.js`, `test/app.test.cjs`, and the guard file), and wrote it into `report.source_fingerprint` and `checks[0].sourceFingerprint`.
- `restricted-actions.ts` line 302 therefore emitted `payload.sourceFingerprint` (pre-promotion) alongside `payload.checks[0].sourceFingerprint` (post-promotion).

## 3. Why Budget Jumped from `4/4` to `6/7` While Log Showed `Codex 2/7 - review`
- `local-codex-service.js` line 533 automatically calculated `nextBudget = Math.max(4, 4 + (repair ? 3 : 2)) = 7`.
- The backend `workflow.mjs` tracks `turns` for the **current execution only** (`1` coding + `1` review = `2`, shown as `Codex 2/7 - review`).
- The dashboard added `2` to historical `4`, displaying `6/7`.
