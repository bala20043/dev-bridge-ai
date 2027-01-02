# Trusted Execution Context Implementation

## Production Modules Modified
1. `native-host/backend/fullstack-verification-spec.mjs`
   - Added `computeArchitectureFingerprint()`, `computeRequirementsFingerprint()`.
   - Added `verifyCandidateDirectoryBytes()` (reads actual disk bytes, rejects symlinks/junctions, path escapes, duplicate normalized paths, missing files, unapproved extra files, disk vs expected hash mismatch, caller `filesMap` vs disk mismatch).
   - Added `buildTrustedBackendExecutionContext()` (independently derives project, candidate, revision, architecture, contract, manifest, requirements, source, app-test, trusted-test, and workspace fingerprints; never copies from incoming `verificationSpec`).
   - Added `validateTrustedBackendExecutionSpec()` (20-step fail-closed validator, zero bypass flags).
2. `native-host/backend/fullstack-backend-verifier.mjs`
   - `runBackendVerification()` now requires and validates `trustedContext` BEFORE creating `sharedRuntimeDir`, starting workers, initializing SQLite, or launching the broker.
   - Returns `{ ok, status, errorCode, isolationVerified, enforcementLevel, layers }`.
   - Added read-only instrumentation `hooks` for observing real downstream operation counters.
3. `native-host/backend/mode1-fullstack-adapters.mjs`
   - `verifyFn()` accepts and forwards `trustedContext` and `hooks` into `runBackendVerification()`.
4. `native-host/backend/mode1-fullstack-workflow.mjs`
   - Builds `trustedContext` using `buildTrustedBackendExecutionContext()`, validates with `validateTrustedBackendExecutionSpec()`, and forwards `trustedContext` into `adapters.verifyFn()`.
