# DevBridge AI — Phase 4I.2 Production Routing Repairs

**Non-ZIP Backup:** `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backup-phase4i2-20270101-154618`

- **`extension/pages/create-project.js`:** Changed `codexKind: 'node'` → `''`; stopped sending hardcoded `kind` on Mode 1 submission (`architectureMode: 'automatic'`).
- **`backend/session.mjs`:** Server-side `planAutomaticArchitecture()` is now authoritative; blocks silent downgrade from full-stack to classic `node` with **`ARCHITECTURE_DOWNGRADE_BLOCKED`**; emits `architecture` and exact `requestBudget` in `ready` event.
- **`backend/workflow.mjs`:** Throws `ARCHITECTURE_DOWNGRADE_BLOCKED` if `input.architecture?.backendRequired` ever reaches classic `spec(input)`.
