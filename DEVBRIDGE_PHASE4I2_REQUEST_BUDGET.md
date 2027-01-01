# DevBridge AI — Phase 4I.2 Request Budget Repair

- Removed `Math.min(defaultLimit, input.requestBudget)` clamp in `backend/workflow.mjs` (line 41) → now respects approved `requestBudget` up to `12` (`Math.min(12, input.requestBudget)`).
- Fixed `create-project.js` submission so an explicitly selected budget of `8` (or `1`–`12`) propagates unchanged through `LocalCodexService → session.mjs → ready → workflow.mjs`.
- Preserved CampusFlow's original **4/4** historical usage inside recovery checkpoint (NEVER reset to `0/8`).
