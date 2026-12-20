# DevBridge AI 2.0

DevBridge AI 2.0 is a browser extension and local orchestration platform that coordinates software development between **ChatGPT / Codex** (planning & review) and **Google Antigravity** (coding, testing & reporting), backed by **Supabase** (authentication, project state, credits, RLS, and verified completion gates) and **Phase 2/5 MCP** servers (`v0.2.2`).

> **Current Status (Phase 5):** Full Supabase-backed auth/project/credit orchestration, role-specific MCP v0.2.2 plugins, brief verification and completion gating, manual connection lifecycle controls, idempotent credit accounting, and disposable PostgreSQL/PGlite migration tests are implemented. Demo mode remains available when signed out.

## Folder Structure

- `extension/` — Public Chrome & Microsoft Edge Manifest V3 extension (`popup.html`, `workspace.html`, vanilla HTML/CSS/JS, local SVG/PNG assets, demo fixtures). **Contains zero admin files or routes.**
- `phase2/` — TypeScript local bridge (`src/bridge/`), role-specific MCP servers (`src/mcp/`), verification engine (`src/verification/`), Codex/Antigravity adapters, plugin bundles (`plugins/`), plugin ZIP packages (`packages/`), and offline regression/benchmark suites (`scripts/`, `tests/`).
- `supabase/` — Forward SQL migrations for auth, RLS, credit accounting, recovery grants, and Phase 5 completion gates.
- `admin/` — Completely separate private administrator console (`login.html`, `index.html`). Never bundle `admin/` into the public extension.
- `tests/` — Root extension security/isolation tests and browser UI verification scripts.
- `docs/` — Architecture notes, including the unified backend migration plan (`docs/UNIFIED_BACKEND_ARCHITECTURE_AND_MIGRATION.md`).

## Install the Browser Extension (Chrome / Microsoft Edge)

1. Open `chrome://extensions` in Google Chrome (or `edge://extensions` in Microsoft Edge).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder inside this project.
4. Pin **DevBridge AI** from the extensions menu and click it to open the 380px popup, then click **Open Workspace**.

## Build Phase 2 & MCP Plugin Bundles

```bash
cd phase2
npm ci
npm run build:bundles
```

`build-mcp-bundles.mjs` and `build-v022-plugins.mjs` compile TypeScript once and bundle/verify the `0.2.2` standalone plugin runtimes.

## Running Offline Tests

```bash
node --test tests/security-and-unit.test.mjs
cd phase2
npm test
node --test scripts/test-phase5-stabilization.mjs
node scripts/devbridge-phase5-checks.mjs
node scripts/test-campusbite-architecture.mjs
```

See `docs/UNIFIED_BACKEND_ARCHITECTURE_AND_MIGRATION.md` for the design and phased migration plan toward a single managed DevBridge execution host without manual PowerShell startup.

