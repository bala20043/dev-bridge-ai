# Confirmed Defects & Repairs Register (G01–G15 & S01–S25)

## GitHub Audit Findings
- **G01 / G02** (Automatic architecture loss & implicit `node` fallback): **REPAIRED** in `extension/js/services/local-codex-service.js` (`startProject`). Verified by `phase4i32-audit-repairs.test.mjs` test 1.
- **G03** (Automatic budget increase `4/4 → 7`, `6/7 → 9`): **REPAIRED** in `local-codex-service.js` (`continueReviewRecovery`). Verified by test 3.
- **G04 / G05** (Inconsistent recovery buttons & fail-open preview): **REPAIRED** via shared `previewRecovery()` & `previewAndRouteRecovery()` used by both `projects.js` and `project-workspace.js`. Verified by tests 4 & 6.
- **G07** (Blind `approved: true` on mismatched `ready` budget): **REPAIRED** in `local-codex-service.js` `ready` handler. Verified by test 5.
- **G09** (Unconditional `COMPLETED` on `done`): **REPAIRED** in `local-codex-service.js` `done` handler.
- **G10 / G11** (Missing native backend source & `restricted-actions.ts` drift): **CONSOLIDATED** locally (`native-host/backend/` = 35 `.mjs` files; `restricted-actions.ts` synced byte-for-byte to Review Engine `2.1.0`). Not pushed.
- **G12** (`extension/local-codex/build.js:71` syntax error): **REPAIRED** (`};` → `});`). `75/75` JS/MJS pass `node --check`.

## Skydive Audit Findings
- **S01** (My Projects search loses focus): **REPAIRED** in `extension/pages/projects.js` (`#projects-search-input` + `queueMicrotask` focus & caret restoration with `preventScroll: true`).
- **S04** (Tasks search loses focus): **REPAIRED** in `extension/pages/tasks.js` (`#tasks-search-input` + `queueMicrotask` focus & caret restoration with `preventScroll: true`).
- **S05** (`Blocked` task shown in `failed` banner): **REPAIRED** in `extension/pages/tasks.js` (separated `failedTasks` and `blockedTasks` banners).
- **S06 / S07 / S17** (`<textarea>` loses `description` & `requiredFeatures` on rerender): **REPAIRED** in `extension/js/ui.js` (`k === 'value'` now sets `node.textContent` + `node.value` property for `<textarea>` and `node.value` for inputs/selects).
- **S14** (Duplicate project filter dropdown names): **REPAIRED** in `extension/pages/tasks.js` (appends ` · <id suffix>`).
- **S15** (Misleading empty-state message): **REPAIRED** in `extension/pages/tasks.js` (reports active project/status/search filters).
- **S23** (`mode2-sync-and-routing.test.mjs` stale `prj-hybrid-kind`): **REPAIRED** (now asserts intentional removal).
- **S24** (`mode3-core-review-envelope.test.mjs` & `mode3-production-review-path.test.mjs` expecting `2.0.0`): **REPAIRED** to `2.1.0`.
- **S25** (4th failure identified): `mode3-backend.test.mjs` — `session.mjs` emitted `stop` instead of `gateway_stop` when `gateway_check` failed before `mode = 'gateway'`. **REPAIRED** in both `DevBridge-Custom-Codex/backend/session.mjs` and `native-host/backend/session.mjs`.
- **S02, S03, S08, S16, S18–S22**: Documented for follow-up hardening (original delivered GradeFlow left unmodified per safety rules).
