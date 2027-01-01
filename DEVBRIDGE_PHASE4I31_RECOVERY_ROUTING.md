# DevBridge AI — Phase 4I.3.1 Recovery Routing

## New Generic Module
`C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\mode1-recovery-router.mjs`

Supported routes (zero project-name hardcoding):
- `CLASSIC_REVIEW_RECOVERY`
- `DYNAMIC_PROJECT_RECOVERY`
- `FULLSTACK_PROJECT_RECOVERY`
- `ARCHITECTURE_MIGRATION_RECOVERY`
- `EVIDENCE_ONLY_RECOVERY`
- `RECOVERY_BLOCKED`

## Enforcement
- Both `backend/session.mjs` (`check`) and `backend/workflow.mjs` (`run`) call `resolveMode1RecoveryRoute()` before legacy `RESUME-REVIEW` executes.
- For both CampusFlow draft hashes (`dc7fe959...` and `3be0459a...`), legacy `RESUME-REVIEW` is blocked before `connect()`/`run()` with `RECOVERY_ARCHITECTURE_DOWNGRADE_BLOCKED`.
- `extension/pages/project-workspace.js` calls native read-only `mode1_recovery_preview` before invoking `continueReviewRecovery()`.
