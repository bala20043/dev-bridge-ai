# DevBridge AI — Mode 1 Architecture Routing Repair

## Confirmed Defect
`extension/js/services/local-codex-service.js` `startProject()` forced `const kind = input.kind === 'web' ? 'web' : 'node';` and omitted `architectureMode` and `preferredTechnologies` from the outgoing native `check` message.

## Repair Implemented
- Preserves `architectureMode: 'automatic'` when `input.kind` is unspecified.
- Omits `kind` on automatic projects instead of silently forcing `'node'`.
- Forwards `preferredTechnologies` and exact validated `requestBudget` (`1–12`).
- Preserves explicit classic contracts for backward compatibility.
- Verified by `phase4i32-audit-repairs.test.mjs` test 1 & 2.
