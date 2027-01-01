# DevBridge AI — Phase 4I.1 Mode 1 Full-Stack Production Routing

**Date:** 2026-12-31  
**Non-ZIP Backup:** `C:\Users\balam\Downloads\DevBridge-Custom-Codex\backup-phase4i1-20261231-232711`

## 1. Original Defect
`backend/workflow.mjs` `run()` unconditionally called classic `spec(input)` (fixed 4-file `web` / 2-file `node` manifest), meaning a full-stack CampusFlow request would silently drop backend, database, and authentication.

## 2. Repaired Production Call Path
```
extension/pages/create-project.js (no manual Project Type / Strategy / Size selectors)
  → LocalCodexService (forwards architectureMode: 'automatic', preferredTechnologies)
  → session.mjs (check → planAutomaticArchitecture() → attaches authoritative architecture)
  → workflow.mjs run() → resolveMode1Route(input)
      ├── 'fullstack'     → mode1-fullstack-workflow.mjs runFullStackWorkflow()
      │                     (20-file manifest, .sql/.md allowlisted, task graph, grouped gen,
      │                      positive-control AppContainer attestation, fullstack verification,
      │                      reserved final Codex review slot, atomic nested Delivery.json)
      └── 'classic' / 'dynamic-web' / 'dynamic-node' → preserved existing workflow
```
Mode 1 classic compatibility is **100% preserved**.
