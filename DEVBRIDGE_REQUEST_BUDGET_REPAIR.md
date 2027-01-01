# DevBridge AI — Request Budget & Approval Binding Repair

## Confirmed Defects
1. `local-codex-service.js` `continueReviewRecovery()` silently auto-increased budgets (`Math.max(project.requestBudget || 0, (project.requestsUsed || 0) + (project.repair ? 3 : 2))`), turning `4/4 → 7` and `6/7 → 9`.
2. `local-codex-service.js` `ready` handler blindly sent `{ action: 'start', nonce, approved: true }` even when the backend returned a mismatched `requestBudget`.

## Repairs Implemented
- Removed automatic budget increments from `continueReviewRecovery()`. Exhausted budgets now fail closed with `RECOVERY_BUDGET_EXHAUSTED`.
- `startProject()` rejects invalid budgets (`<1`, `>12`, non-integer) with `INVALID_REQUEST_BUDGET` without clamping.
- `ready` handler prevents duplicate dispatches (`if (activeNonce) return;`), verifies `msg.requestBudget === current.requestBudget`, and blocks architecture downgrades (`ARCHITECTURE_DOWNGRADE_BLOCKED`) before sending `approved: true`.
- Verified by `phase4i32-audit-repairs.test.mjs` tests 2, 3, and 5.
