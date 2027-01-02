# Production Call Path

Only one production call site invokes `runBackendVerification()`:

`mode1-fullstack-workflow.mjs` (`buildTrustedBackendExecutionContext` → `validateTrustedBackendExecutionSpec`)
→ `mode1-fullstack-adapters.mjs:701` (`verifyFn` forwarding `trustedContext`, `trustedTestFilesMap`, `hooks`)
→ `fullstack-backend-verifier.mjs:676` (`runBackendVerification` → `validateBackendExecutionArguments` → `validateTrustedBackendExecutionSpec` → `verifyCandidateDirectoryBytes`)
→ `devbridge-sandbox.exe` (Windows AppContainer) + Trusted Communication Broker.
