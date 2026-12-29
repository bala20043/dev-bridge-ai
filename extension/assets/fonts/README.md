# Typography & Fonts Documentation

DevBridge AI 2.0 uses a documented **System UI Font Stack** across both the browser extension (`extension/css/variables.css`) and the separate admin console (`admin/css/variables.css`):

```css
--font-sans: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
--font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace;
```

Why this stack is used in Phase 1:
- **Zero Licensing Ambiguity:** Uses built-in OS system fonts (`Segoe UI` on Windows, `San Francisco` on macOS, `Roboto`/system sans on Linux/ChromeOS) without bundling unverified third-party binaries.
- **Zero Network Requests & Strict CSP:** Compliant with `font-src 'self'` in Manifest V3, completely offline-capable, and avoids 404 console errors.
- **Consistent Lightweight Footprint:** Keeps the total extension size well below 1 MB for 4 GB RAM devices.
