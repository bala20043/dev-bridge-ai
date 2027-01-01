# DevBridge AI — Phase 4I Live Full-Stack Pilot Plan

**Status:** **READY FOR EXPLICITLY AUTHORIZED LIVE PILOT** (Option A Trusted Communication Broker + real Windows AppContainer isolation verified!)  
**Pilot Target:** CampusFlow Full-Stack (20 files max: `frontend/`, `backend/`, `database/schema.sql`, `test/`, `README.md`).

## Recommended Budgets
- **Mode 1 (Codex):** 6–8 Codex requests (1 plan, 4–5 grouped gen, 1–2 fix, 1 review)
- **Mode 2 (Assisted Hybrid):** 3–4 Codex / 8–10 Antigravity tasks (user starts `/devbridge-run`)
- **Mode 3 (Gateway):** 3–4 Codex / 18–20 Gateway attempts (file-by-file + fix reserve)

## Safety Guardrails
- Zero DevBridge credits, ₹0 paid charges.
- Every generated backend request executes inside `devbridge-sandbox.exe` (`CapabilityCount = 0`, `OS_SANDBOX_ENFORCED`) via `fullstack-communication-broker.mjs`.
- Require `runAppContainerCanaryAttestation().enforcementLevel === 'ISOLATION_VERIFIED'` before review dispatch.
