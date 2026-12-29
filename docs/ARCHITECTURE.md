# DevBridge AI 2.0 — Phase 1 Frontend Architecture

## Design & Technical Stack
- **Extension:** Manifest V3 (`storage` permission only, strict CSP `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:`).
- **UI Layer:** Vanilla HTML5, CSS3 custom properties, documented OS system UI font stack (`system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif` — see `extension/assets/fonts/README.md`), modular JavaScript (`DevBridge.*` namespace, zero inline event handlers, zero `eval`, safe DOM construction via `document.createElement` + `textContent`).
- **Accessible Dialogs:** Both extension and admin modals implement keyboard `Tab`/`Shift+Tab` focus trapping, `Escape` dismissal, global listener cleanup on close, and trigger focus restoration.
- **Storage:** `chrome.storage.local` with automatic `localStorage` fallback when previewed outside the unpacked extension context. Strips sensitive keys defensively before persistence.
- **Admin Isolation:** Lives exclusively in `admin/`. Excluded from `extension/`. Protected by a fail-closed auth placeholder (`admin-auth-service.js`) and gated preview query parameter (`?preview=phase1-design`).

## Service Layer Contracts
All UI pages read/write through clean service abstractions under `extension/js/services/`:
- `auth-service.js`
- `project-service.js`
- `task-service.js`
- `connection-service.js`
- `token-service.js`
- `payment-service.js`

