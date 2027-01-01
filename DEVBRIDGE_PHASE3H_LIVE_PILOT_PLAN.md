# DevBridge AI — Phase 3H Controlled Live Pilot Plan (CampusFlow)

**Status:** Ready for Explicit User Authorization (NOT started)  
**Pilot Project:** **CampusFlow — Student Management System** (8 files: 3 HTML pages, 1 CSS, 3 JS modules, 1 Node test file)

## Recommended Budgets (Per Mode)

| Mode | Planning | Generation | Correction Reserve | Review Reserve | Recommended Max Total | Expected Manual Steps |
| --- | --- | --- | --- | --- | --- | --- |
| **Mode 1 — Automatic Codex** | 1 | 2–3 (grouped) | 1 | 1 | **5–6 Codex** | Approve start once |
| **Mode 2 — Assisted Hybrid** | 1 Codex | 2–4 Antigravity tasks | 1–2 Antigravity | 1–2 Codex | **3 Codex / 6 Antigravity** | One `/devbridge-run` (plus resume if IDE session closes before review) |
| **Mode 3 — Automatic Gateway** | 1 Codex | 8 Gateway (file-by-file) | 2–3 Gateway | 1–2 Codex | **3 Codex / 12 Gateway** | Approve free-tier start once |

## Safety & Verification Checklist
- Run with **0 DevBridge credits** and **₹0 paid API charges**.
- Require `OS_SANDBOX_ENFORCED` + multi-page Edge CDP (3 pages × 5 viewports) before consuming final Codex review.
- Verify `Delivery.json` manifestVersion `2`, `developmentStrategy: "dynamic"`, and all 8 SHA-256 hashes upon acceptance.
- Pause cleanly with `RESOURCE_WAITING_FOR_MEMORY` if free RAM drops below 256 MB before spawning Edge CDP.
