# R01 — Mandatory Execution Argument Validation

Added `validateBackendExecutionArguments()` in `native-host/backend/fullstack-verification-spec.mjs` and wired it directly at the start of `runBackendVerification()` in `native-host/backend/fullstack-backend-verifier.mjs`.

- Validates `trustedContext` FIRST (before trusting caller `architecture.backendRequired`).
- Enforces strict equality across outer arguments, `trustedContext`, and `verificationSpec` for `projectId`, `candidateId`, `candidateRevision` (positive safe integer), `architecture`, `manifest` (non-empty, roles, inventory, duplicate/unsafe paths, fingerprint), and live `trustedTestFilesMap`.
- On failure returns `{ ok: false, status: 'BLOCKED', reviewPreflightReady: false, isolationVerified: false, enforcementLevel: 'UNVERIFIED', errorCode }` before any runtime setup.
