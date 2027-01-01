# DevBridge AI — Phase 4I.3 Security Verification

## Enforced Controls
1. **No Untrusted Execution Overrides:** `assertNoUntrustedOverrides()` blocks `mockMode`, `testMode`, `adapters`, `fullstackAdapters`, `syntheticEvidence`, `reviewDecision`, `bypassIsolation`, and `skipReview` on `check` and `start`.
2. **Fail-Closed Adapter Validation:** Missing `planFn`, `generateGroupFn`, `reviewFn`, `verifyFn`, `correctFn`, or `deliveryAdapter` raises `FULLSTACK_ADAPTERS_UNAVAILABLE` before any AI request.
3. **No Silent Classic Fallback:** `unified-fullstack-application` never falls back to classic 2-file `spec(input)`.
4. **Windows AppContainer Isolation:** `devbridge-sandbox.exe` with `CapabilityCount = 0`, read-only source, restricted writable SQLite data dir, positive-control loopback canary, Job Object cleanup, zero contact with port 4000.
5. **SQL Path Containment:** `.sql` schema files are restricted to `database/` or `schema.sql`.
6. **Strict MV3 CSP:** Zero inline styles, zero `innerHTML`, zero `eval`.
7. **Zero Secret Exposure / Zero Live Calls:** 0 live Codex, 0 Antigravity dev, 0 Alpha X Gateway, 0 hosted credits, 0 ZIP files.
