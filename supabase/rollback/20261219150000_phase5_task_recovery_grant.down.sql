-- Rollback for 20261219150000_phase5_task_recovery_grant.sql
DROP FUNCTION IF EXISTS public.claim_task_with_recovery_grant(uuid, uuid, integer, integer, integer, integer, text, text, text, integer);
DROP FUNCTION IF EXISTS public.consume_task_recovery_grant(uuid, uuid, integer, integer, integer, text, text);
DROP FUNCTION IF EXISTS public.authorize_task_recovery_tx(uuid, uuid, integer, integer, integer, text, text, text, jsonb, boolean, integer);
DROP FUNCTION IF EXISTS public.cancel_task_recovery_grant(uuid);
DROP FUNCTION IF EXISTS public.issue_task_recovery_grant(uuid, uuid, integer, integer, text, text, text, jsonb, integer);
DROP FUNCTION IF EXISTS public.reconcile_task_recovery_targets(uuid, uuid, integer, integer, jsonb);
DROP FUNCTION IF EXISTS private.expire_stale_task_recovery_grants(uuid);
DROP TRIGGER IF EXISTS trg_enforce_task_recovery_grant_guards ON public.task_recovery_grants;
DROP FUNCTION IF EXISTS private.enforce_task_recovery_grant_guards();
DROP TABLE IF EXISTS public.task_recovery_grants;
