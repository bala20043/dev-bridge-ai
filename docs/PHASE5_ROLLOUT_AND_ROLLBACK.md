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
- When `public.projects.status = 'RUNNING'`, `enforce_project_limits_and_ownership()` sets `last_started_at = now()`, `last_heartbeat_at = now()`, `heartbeat_expires_at = now() + interval '15 minutes'`, and `project_expires_at = now() + remainingBudget` using a single authoritative server clock (`LEAST(now(), COALESCE(OLD.heartbeat_expires_at, now())) - OLD.last_started_at`), eliminating client+server double counting and ensuring prolonged offline intervals do not consume user development time.
- **Bounded heartbeat lease**: Active runs extend `heartbeat_expires_at` via `public.renew_project_heartbeat_safe(project_id, lease_seconds)` (bounded 60–1800s). If a disconnected machine goes offline for e.g. 3 hours on a 300-minute project, active elapsed time freezes cleanly at `heartbeat_expires_at` (max 15m lease window). On reconnect/startup, `public.reconcile_project_clock(project_id)` or `compute_project_effective_status(...)` transitions the effective state to `PAUSED`, requiring explicit **Resume** after checkpoint reconciliation.
- **Authoritative transactional completion**: `public.finalize_project_verified_tx(project_id, delivery_report)` locks the owned project row `FOR UPDATE`, verifies every mandatory brief requirement directly against `public.tasks`, `public.reports` (`evidence->'requirementChecks'` matching `task_id`, `attempt_number`, `brief_revision`), and `public.reviews` (`ACCEPTED`), inserts `FINAL_DELIVERY_REPORT` into `public.communication_events`, derives totals server-side, and transitions `status = 'COMPLETED'` atomically in a single PostgreSQL transaction.

## Rollback Steps
If you need to revert the database gate cleanly while preserving user projects and wallets:
1. Restore the trigger function from `supabase/migrations/20261205190000_free_plan_credits_based_creation.sql` (`private.enforce_project_limits_and_ownership()`).
2. Optionally drop the additive helpers (keeps additive columns dormant with zero data loss):
   ```sql
   DROP FUNCTION IF EXISTS public.finalize_project_verified_tx(uuid, jsonb);
   DROP FUNCTION IF EXISTS public.renew_project_heartbeat_safe(uuid, integer);
   DROP FUNCTION IF EXISTS public.reconcile_project_clock(uuid);
   DROP FUNCTION IF EXISTS public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz, timestamptz, integer);
   DROP FUNCTION IF EXISTS public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz, integer, integer);
   ```
3. Check out the previous commit on `master`, run `npm run build` + `npm run build:bundles` in `phase2`, restart the Local Bridge, and reload the Edge extension.

