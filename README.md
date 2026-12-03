# DevBridge AI 2.0 — Phase 1 Frontend

DevBridge AI 2.0 is a lightweight, beginner-friendly browser extension and separate private admin console that coordinates software development between **ChatGPT** (planning & review) and **Google Antigravity** (coding, testing & project database).

> **Phase 1 Status:** Complete frontend UI & non-sensitive local demo mode only. Live Google OAuth, live ChatGPT/Antigravity MCP integrations, real token billing, and real payment verification are reserved for Phase 2.

## Folder Structure

- `extension/` — Public Chrome & Microsoft Edge Manifest V3 extension (`popup.html`, `workspace.html`, vanilla HTML/CSS/JS, local SVG/PNG assets, demo fixtures). **Contains zero admin files or routes.**
- `admin/` — Completely separate private administrator console (`login.html`, `index.html`) with fail-closed Phase 1 authentication placeholder and an explicit development-only design preview (`?preview=phase1-design`).
- `tests/` — Automated security/isolation tests, unit validation checks, and real Chrome/Edge browser E2E UI verification scripts.
- `docs/` — Architecture notes and Phase 2 backend integration guide.

## Install the Browser Extension (Chrome / Microsoft Edge)

1. Open `chrome://extensions` in Google Chrome (or `edge://extensions` in Microsoft Edge).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select the `extension/` folder inside this project.
4. Pin **DevBridge AI** from the extensions menu and click it to open the 380px popup, then click **Open Workspace**.

## Open the Local Admin Design Preview

1. Serve the workspace locally (for example, via a local static server) or open `admin/login.html`.
2. Submitting the login form intentionally fails closed because the backend authentication service is not configured in Phase 1.
3. To inspect the admin screens with non-sensitive sample data, click **Open Phase 1 Design Preview (Non-Sensitive Sample Data)** on `admin/login.html` (or open `admin/index.html?preview=phase1-design`).
4. Never deploy the `admin/` design preview mode into a public extension package or unauthenticated production environment.

## Running Tests

```bash
node --test tests/security-and-unit.test.mjs
node tests/browser-ui-test.mjs
```

