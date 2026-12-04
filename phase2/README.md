# DevBridge AI 2.0 — Phase 2 (Step 2.2 Prototype)

Minimal TypeScript MCP stdio test server for compatibility verification between ChatGPT Desktop and Google Antigravity.

## Pinned SDK & Transport
- `@modelcontextprotocol/server@2.4.0` (official MCP TypeScript SDK v2)
- `zod@4.6.7`
- Official stdio transport (`serveStdio` with `legacy: 'serve'` enabling both 2026-07-28 modern era and 2025-11-25 legacy era handshakes)

## Entrypoints (Step 2.2)
- `dist/src/mcp/chatgpt-server.js` — Role `chatgpt`
- `dist/src/mcp/antigravity-server.js` — Role `antigravity`
- `dist/src/mcp/index.js --role <chatgpt|antigravity>` — Parameterized entrypoint

## Commands
```powershell
npm run build
npm test
npm run measure
```

> Step 2.2 Status: Exposed `devbridge_ping` only and verified via official `@modelcontextprotocol/client@2.4.0`. Host plugins are not installed yet (pending Step 2.3/2.4 approval).

