# DevBridge AI — Phase 4I.3.1 Source Fingerprint Parity & Review Preflight

## New Module
`C:\Users\balam\Downloads\DevBridge-Custom-Codex\backend\mode1-review-preflight.mjs`

- `computeCanonicalFingerprint()` enforces deterministic ordering, `/` separator normalization, duplicate and Windows case-collision rejection, and exact SHA-256 byte hashing.
- `validateMode1ReviewReadiness()` checks:
  - `taskSourceFingerprint`
  - `checkSourceFingerprint`
  - `verifiedExecutionFingerprint`
  - `applicationFingerprint`
  - `promotedHashes` vs `diskHashes` for every required file
  - `reviewAlreadyRunning` and `remainingReviewBudget`
  - Mandatory full-stack layers (`backendUnit`, `apiIntegration`, `database`, `authentication`, `browser`, `backendIsolation`)
- Guarantees **0 Codex review calls** on any mismatch or missing evidence.

## Workflow Fix
`backend/workflow.mjs` now records `source_fingerprint: bind.sourceFingerprint` consistently in `submitReport` and `requirementChecks[0]`, while recording `baselineFingerprint` and post-promotion `applicationFingerprint` explicitly in `evidence`, and verifies every promoted file's SHA-256 hash on disk via `validateMode1ReviewReadiness()`.
