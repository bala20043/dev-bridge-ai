# DevBridge AI Phase 5 Rollout and Rollback Guide

## Scope and Preservation Guarantee
- **Additive schema only**: `supabase/migrations/20261218140000_phase5_brief_verification_and_completion_gate.sql` only adds nullable/defaulted columns and replaces `private.enforce_project_limits_and_ownership()` plus read/clock helper functions.
- **No production data mutation**: Existing projects (including completed legacy builds), `token_wallets`, `tasks`, `reports`, `reviews`, and `subscriptions` are untouched.
- **Legacy compatibility**: Rows whose `brief_spec->>'version'` is missing or `< 2` bypass the Phase 5 `brief_spec`/`verification_summary` completion gate so historical completed records and legacy flows are preserved.

## Rollout Steps (When Ready for Approved Deployment)
1. **Back up database / verify target Supabase project** before running migrations.
2. **Apply Phase 5 SQL migration** via approved Supabase CLI or SQL Editor:
   - `supabase/migrations/20261218140000_phase5_brief_verification_and_completion_gate.sql`
3. **Rebuild Local Bridge & MCP Bundles** on Windows:
   ```powershell
   cd "c:\Users\balam\Downloads\devbridge ai\phase2"
   npm ci --ignore-scripts # if dependencies are not installed
   npm run build
   npm run build:bundles
   ```
4. **Restart the DevBridge Local Bridge** (`127.0.0.1:43117`) so the updated orchestrator, planner/reviewer runners, requirement verifiers, and brief persistence take effect.
5. **Reload the Edge/Chrome Extension**:
   - Open `edge://extensions` (or `chrome://extensions`), click **Reload** on **DevBridge AI**, and refresh open extension tabs (`workspace.html`, popup).

## Server-Authoritative Clock & Offline Drift Behavior
- When `public.projects.status = 'RUNNING'`, `enforce_project_limits_and_ownership()` sets `last_started_at = now()`, `last_heartbeat_at = now()`, and `project_expires_at = now() + remainingBudget` using a single authoritative server clock (`now() - OLD.last_started_at`), eliminating client+server double counting.
- **Distinction between effective expiry and stored status**: While a client or bridge machine is completely offline (e.g., 3 hours without internet), the database row retains `status = 'RUNNING'` until either `public.reconcile_project_clock(project_id)`, an authenticated heartbeat/transition, or an external scheduler (such as a Supabase Edge/pg_cron job) runs. On every authoritative read (`compute_project_effective_status(...)`) and every local bridge reconnect / startup, effective status transitions to `PAUSED` with zero extra elapsed work after `project_expires_at`. Maximum offline drift while disconnected is bounded to `<= 0` billable worker turns because no worker executes offline past local/server remaining budget.

## Rollback Steps
If you need to revert the database gate cleanly while preserving user projects and wallets:
1. Restore the trigger function from `supabase/migrations/20261205190000_free_plan_credits_based_creation.sql` (`private.enforce_project_limits_and_ownership()`).
2. Optionally drop the additive helpers (keeps additive columns dormant with zero data loss):
   ```sql
   DROP FUNCTION IF EXISTS public.reconcile_project_clock(uuid);
   DROP FUNCTION IF EXISTS public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz);
   DROP FUNCTION IF EXISTS public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz);
   ```
3. Check out the previous commit on `master`, run `npm run build` + `npm run build:bundles` in `phase2`, restart the Local Bridge, and reload the Edge extension.

