# DevBridge AI — Unified Recovery Engine Repair

## Confirmed Defects
1. `extension/pages/projects.js` called `svc.continueReviewRecovery(p.id)` directly, bypassing migration preview.
2. `extension/pages/project-workspace.js` resolved `null` on timeout/disconnect/error and fell through to legacy recovery (fail-open).

## Repairs Implemented
- Added shared `previewRecovery()` and `previewAndRouteRecovery()` in `extension/js/services/local-codex-service.js`.
- **Fail-closed:** timeout (`RECOVERY_PREVIEW_TIMEOUT`), disconnect (`RECOVERY_NATIVE_HOST_DISCONNECTED`), unavailable host (`RECOVERY_PREVIEW_UNAVAILABLE`), and invalid response (`RECOVERY_INVALID_RESPONSE`) block legacy recovery.
- `ARCHITECTURE_MIGRATION_RECOVERY` returns `RECOVERY_APPROVAL_REQUIRED` with full preview metadata; zero requests spent.
- Unified **both** `projects.js` and `project-workspace.js` onto `previewAndRouteRecovery()`.
- Fixed `extension/local-codex/build.js` line 71 (`};` → `});`).
- Verified by `phase4i32-audit-repairs.test.mjs` tests 4 and 6.
