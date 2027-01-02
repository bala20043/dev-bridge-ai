# R02 — Independent Trusted Test Provenance

Removed the fallback assigning `appTestHashes` to `trustedTestSuiteFingerprint` in `buildTrustedBackendExecutionContext()` (`native-host/backend/fullstack-verification-spec.mjs`).

- Separate fields: `applicationFingerprint`, `applicationTestFingerprint`, `trustedTestSuiteFingerprint`, `verificationWorkspaceFingerprint`.
- Added `trustedTestSuiteRequired`, `trustedTestSuitePresent`, `trustedTestSuiteStatus` (`PRESENT` | `MISSING` | `NOT_REQUIRED` | `INVALID`), `trustedTestSuiteProvenance`, `trustedTestRecords`.
- Rejects overlap between trusted test paths and application-generated test paths (`TRUSTED_TEST_PROVENANCE_INVALID`).
- Rejects missing required trusted tests (`TRUSTED_TEST_SUITE_MISSING`).
- Fixed disk-byte verification to compare application test bytes against `applicationTestFingerprint` (`APPLICATION_TEST_FINGERPRINT_MISMATCH`), never `trustedTestSuiteFingerprint`.
