# V01–V15 Verification Matrix

All 15 primary scenarios executed in `tests/backend/phase4i36a18-trusted-specification.test.mjs` (**15 / 15 PASS**):

| ID | Scenario | Result |
|---|---|---|
| V01 | Missing verification specification | PASS (`VERIFICATION_SPEC_MISSING`) |
| V02 | Empty verification specification `{}` | PASS (`VERIFICATION_SPEC_EMPTY`) |
| V03 | Missing specification fingerprint | PASS (`VERIFICATION_SPEC_FINGERPRINT_MISSING`) |
| V04 | Modified specification fingerprint | PASS (`VERIFICATION_SPEC_FINGERPRINT_MISMATCH`) |
| V05 | Recomputed spec with modified `applicationContractFingerprint` | PASS (`CONTRACT_FINGERPRINT_MISMATCH`) |
| V06 | Recomputed spec with modified `manifestFingerprint` | PASS (`MANIFEST_FINGERPRINT_MISMATCH`) |
| V07 | Recomputed spec with modified `architectureFingerprint` / weakened `databaseRequired` | PASS (`ARCHITECTURE_FINGERPRINT_MISMATCH`) |
| V08 | Valid spec from another project | PASS (`PROJECT_IDENTITY_MISMATCH`) |
| V09 | Valid spec for different candidate in same project | PASS (`CANDIDATE_IDENTITY_MISMATCH`) |
| V10 | Stale candidate revision spec (r1 against r2) | PASS (`CANDIDATE_REVISION_MISMATCH`) |
| V11 | Changed application source bytes on disk & `filesMap` mismatch | PASS (`APPLICATION_FINGERPRINT_MISMATCH`) |
| V12 | Modified trusted test suite fingerprint & provenance separation | PASS (`TEST_FINGERPRINT_MISMATCH`) |
| V13 | Missing, unauthorized, unsupported worker entry points & missing context | PASS (exact rejection codes) |
| V14 | Invalid V01–V13 cases produce zero downstream operations | PASS (all 9 counters = `0`) |
| V15 | Real Windows AppContainer Calculation API + mutation detection | PASS (`OS_SANDBOX_ENFORCED`; mutation `FAIL`) |
