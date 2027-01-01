# DevBridge AI — Phase 4I.3.1 Request Ledger & Budget Policy

## Reconciled CampusFlow History
- Initial execution: `4` attempts (`Review-dc7fe959...json`), approved limit `4`.
- Second legacy recovery attempt: `2` attempts (`Review-3be0459a...json`), limit auto-incremented by `local-codex-service.js:533` (`4 + 3 = 7`).
- Cumulative historical attempted requests: **`6`**
- Previous approved limit: **`7`** (`1` unused legacy allowance; must NOT be spent on classic `node` recovery)
- Historical independent reviews: **`2`** (`CHANGES_REQUIRED`, `CHANGES_REQUIRED`)
- New full-stack authorization: **`0`**
- Additional requests consumed during Phase 4I.3.1: **`0`**

## 12-Request Policy Analysis
The current `1–12` limit is enforced per execution in `session.mjs` and `workflow.mjs`.
- **Option A (6 additional requests — fits inside 12 cumulative total):** `1` planning + `3` grouped generation + `1` targeted correction reserve + `1` independent review. Feasible only if the planner groups into 3 tight passes within prompt limits.
- **Option B (8 additional requests — separate recovery execution authorization):** `1` planning + `4` grouped generation + `2` correction reserve + `1` review. Requires explicit user approval of a new full-stack recovery authorization (`14` lifetime historical total, zero counter resets).
