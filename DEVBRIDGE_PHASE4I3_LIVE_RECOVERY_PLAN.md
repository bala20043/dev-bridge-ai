# DevBridge AI — Phase 4I.3 Live Recovery Plan

**Remaining Live Adapter Step:** Connect real Codex `fullstackAdapters` (`restrictedPlan`, grouped `restrictedProposal`, `fullstack-communication-broker.mjs` + `node:sqlite` + Edge CDP `verifyFn`, `restrictedReview`) inside `backend/session.mjs` line 290 before authorizing live generation.

## Recommended Future Additional Budget for Full-Stack CampusFlow
- **Additional Codex budget:** **8 requests** (1 plan + 4 grouped generation + 2 correction reserve + 1 independent final review)
- **Historical usage preserved:** **4/4** (displayed separately; total cumulative would be up to 12 if approved).

## Manual Steps Before Launching Live Recovery
1. Open `edge://extensions` and click **Reload** on **DevBridge AI**.
2. Wire live Codex `fullstackAdapters` in `session.mjs` (Phase 4I.3 offline step).
3. Approve the new full-stack budget explicitly in **Create Project → Automatic Codex → Continue to Review → Start Building**.
