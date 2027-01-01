# DevBridge AI — Phase 5 Requirements & Roadmap

**Status:** Planning Blueprint (Not Started)  
**Prerequisite:** Phase 4A–4G offline foundation complete

## Recommended Phase 5 Priorities
1. **Isolated Full-Stack Sandbox Profile:** Attest a Windows AppContainer (or Hyper-V/Sandbox/isolated worker) profile supporting loopback HTTP + SQLite + headless Edge CDP so `backendIsolation` moves from `FULLSTACK_ISOLATION_UNVERIFIED` to verified enforcement.
2. **Full UI Unification:** Extend automatic architecture removal of legacy selectors across Mode 1 & Mode 2 sections in `create-project.js` and add interactive Architecture Preview panel inside `project-workspace.js`.
3. **Controlled Live Full-Stack Pilot:** Run one explicitly authorized CampusFlow full-stack project once isolated backend execution is attested.
4. **Optional Stack Adapters:** Add verified offline/sandboxed Python `3.12` (venv), React/TypeScript, and Express adapters behind explicit capability flags.
5. **External Integration Hooks:** Document credentialed configuration flow for live payments (Stripe/Razorpay) without ever embedding secrets in generated source.
