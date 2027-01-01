# DevBridge AI — Phase 4 Requirements & Roadmap

**Status:** Planning Document (Not Started)  
**Prerequisite:** Phase 3A–3F complete & offline verified

## Recommended Phase 4 Objectives
1. **Controlled Live Multi-File Pilot (1 project):** Run one authorized 6–10 file dynamic web project to gather real provider truncation, context, and latency telemetry on Mode 3 and Mode 2.
2. **Project Planning Preview & File Tree UI:** Render interactive collapsible folder tree, task DAG viewer, and per-file real-time status badges (`PENDING` → `GENERATING` → `VERIFIED` / `CORRECTION_REQUIRED`) inside `project-workspace.js`.
3. **Chunked Native Transfer (if needed):** Implement bounded ordered chunked transport for metadata exceeding 32 KiB.
4. **Expanded Technology Adapters:** Behind explicit per-mode capability flags & isolated sandbox profiles:
   - Python CLI/data modules (using local Python venv inside sandbox)
   - React/TypeScript build pipelines (only when local toolchain verified, no unapproved npm installs)
5. **Memory Budget Guards:** Add low-RAM preflight warning when free RAM < 512 MB before spawning headless Edge CDP verification.
6. **Legacy Cleanup:** Archive `mode3-design-system.mjs`, `workflow.mjs.before-review`, and reconcile drifted `local-codex/build.js`.
