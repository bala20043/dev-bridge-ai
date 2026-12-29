# Phase 2 Backend & MCP Integration Guide

Phase 1 intentionally ships UI and local demo interfaces only. Phase 2 should wire:

1. **Supabase Auth & Database (Node.js / TypeScript backend):**
   - Replace `extension/js/services/auth-service.js` `initiateGoogleOAuth()` with Supabase Google OAuth PKCE flow.
   - Replace `admin/js/admin-auth-service.js` with Supabase email/password sign-in, server-verified `admin` role checks, rate limiting, and Postgres Row Level Security (RLS).
   - Move Free project lifetime enforcement, token balances, and UPI UTR uniqueness checks to server-side database constraints.
2. **Two MCP Integration Packages:**
   - **ChatGPT MCP Bridge:** Supplies planning breakdowns and final quality reviews to `project-workspace.js` and `tasks.js`.
   - **Google Antigravity MCP Bridge:** Performs local authorized file edits, real test runs, and project database work (including Supabase projects via Antigravity's supported integration).
3. **Execution-Layer Approvals:**
   - Wire `approvals.js` decisions to real execution-layer permission gates before destructive commands, external folder access, or production config changes.
4. **Manual UPI Verification:**
   - Store submitted UTR references and payment metadata on the backend; enforce unique UTR constraints and server-verified admin approval before issuing Premium tokens.

