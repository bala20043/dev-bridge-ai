-- Phase 5 Forward Migration: Explicit single-use task recovery authorization grants
-- Allows an authenticated owner to authorize AT MOST ONE additional correction attempt
-- beyond DEFAULT_MAX_CORRECTION_ATTEMPTS after an explicit offline preflight and scope
-- reconciliation. Scoped immutably to (owner, project, task, brief_revision,
-- last_reviewed_attempt, authorized_attempt, scope_digest).
-- Setting task status to READY alone NEVER grants a new billable attempt.

CREATE TABLE IF NOT EXISTS public.task_recovery_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  brief_revision integer NOT NULL CHECK (brief_revision >= 1),
  last_reviewed_attempt integer NOT NULL CHECK (last_reviewed_attempt >= 0),
  authorized_attempt integer NOT NULL CHECK (authorized_attempt = last_reviewed_attempt + 1),
  scope_digest text NOT NULL CHECK (length(trim(scope_digest)) >= 16),
  reason text NOT NULL DEFAULT '',
  proposed_target_files jsonb,
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'AUTHORIZED' CHECK (
    status IN ('AUTHORIZED', 'CONSUMED', 'CANCELLED', 'EXPIRED')
  ),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes'),
  consumed_at timestamptz,
  consumed_by_execution_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, project_id) REFERENCES public.tasks(id, project_id) ON DELETE CASCADE,
  UNIQUE (project_id, idempotency_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_task_recovery_grants_one_active
  ON public.task_recovery_grants(task_id, authorized_attempt)
  WHERE status = 'AUTHORIZED';

CREATE INDEX IF NOT EXISTS idx_task_recovery_grants_owner_task
  ON public.task_recovery_grants(owner_id, project_id, task_id, status);

REVOKE ALL ON public.task_recovery_grants FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON public.task_recovery_grants TO authenticated;
ALTER TABLE public.task_recovery_grants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "task_recovery_grants_select_own" ON public.task_recovery_grants;
CREATE POLICY "task_recovery_grants_select_own"
  ON public.task_recovery_grants FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "task_recovery_grants_insert_own" ON public.task_recovery_grants;
CREATE POLICY "task_recovery_grants_insert_own"
  ON public.task_recovery_grants FOR INSERT TO authenticated
  WITH CHECK (
    owner_id = (SELECT auth.uid())
    AND status = 'AUTHORIZED'
    AND consumed_at IS NULL
    AND consumed_by_execution_id IS NULL
  );

DROP POLICY IF EXISTS "task_recovery_grants_update_own" ON public.task_recovery_grants;
CREATE POLICY "task_recovery_grants_update_own"
  ON public.task_recovery_grants FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE OR REPLACE FUNCTION private.enforce_task_recovery_grant_guards()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.brief_revision IS DISTINCT FROM OLD.brief_revision
     OR NEW.last_reviewed_attempt IS DISTINCT FROM OLD.last_reviewed_attempt
     OR NEW.authorized_attempt IS DISTINCT FROM OLD.authorized_attempt
     OR NEW.scope_digest IS DISTINCT FROM OLD.scope_digest THEN
    RAISE EXCEPTION 'RECOVERY_GRANT_BINDING_IMMUTABLE';
  END IF;

  IF OLD.status = 'CONSUMED' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.consumed_at IS DISTINCT FROM OLD.consumed_at
       OR NEW.consumed_by_execution_id IS DISTINCT FROM OLD.consumed_by_execution_id
     ) THEN
    RAISE EXCEPTION 'RECOVERY_GRANT_ALREADY_CONSUMED';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status <> 'AUTHORIZED' OR NEW.status NOT IN ('CONSUMED', 'CANCELLED', 'EXPIRED') THEN
      RAISE EXCEPTION 'INVALID_RECOVERY_GRANT_TRANSITION: % -> %', OLD.status, NEW.status;
    END IF;
    IF NEW.status = 'CONSUMED' AND NEW.expires_at <= now() THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_EXPIRED';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_task_recovery_grant_guards() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_enforce_task_recovery_grant_guards ON public.task_recovery_grants;
CREATE TRIGGER trg_enforce_task_recovery_grant_guards
  BEFORE UPDATE ON public.task_recovery_grants
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_task_recovery_grant_guards();

CREATE OR REPLACE FUNCTION public.issue_task_recovery_grant(
  p_project_id uuid,
  p_task_id uuid,
  p_brief_revision integer,
  p_last_reviewed_attempt integer,
  p_scope_digest text,
  p_reason text,
  p_idempotency_key text,
  p_proposed_target_files jsonb DEFAULT NULL,
  p_ttl_seconds integer DEFAULT 900
)
RETURNS public.task_recovery_grants
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_task public.tasks;
  v_existing public.task_recovery_grants;
  v_created public.task_recovery_grants;
  v_ttl integer := LEAST(GREATEST(COALESCE(p_ttl_seconds, 900), 60), 3600);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF length(trim(COALESCE(p_scope_digest, ''))) < 16 THEN
    RAISE EXCEPTION 'INVALID_RECOVERY_SCOPE_DIGEST';
  END IF;
  IF trim(COALESCE(p_idempotency_key, '')) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED';
  END IF;

  -- Idempotent replay returns existing grant without creating duplicates.
  SELECT * INTO v_existing
  FROM public.task_recovery_grants
  WHERE project_id = p_project_id
    AND owner_id = v_uid
    AND idempotency_key = trim(p_idempotency_key);
  IF FOUND THEN
    RETURN v_existing;
  END IF;

  SELECT * INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND_OR_UNAUTHORIZED';
  END IF;

  IF v_task.status NOT IN ('BLOCKED', 'READY', 'FAILED') THEN
    RAISE EXCEPTION 'INVALID_TASK_STATUS_FOR_RECOVERY: %', v_task.status;
  END IF;
  IF v_task.attempt_number IS DISTINCT FROM p_last_reviewed_attempt THEN
    RAISE EXCEPTION 'STALE_RECOVERY_ATTEMPT: expected %, got %', v_task.attempt_number, p_last_reviewed_attempt;
  END IF;

  -- Refuse duplicate active grant for the same task and authorized attempt.
  IF EXISTS (
    SELECT 1 FROM public.task_recovery_grants
    WHERE task_id = p_task_id
      AND authorized_attempt = p_last_reviewed_attempt + 1
      AND status = 'AUTHORIZED'
      AND expires_at > now()
  ) THEN
    RAISE EXCEPTION 'RECOVERY_GRANT_ALREADY_ACTIVE';
  END IF;

  INSERT INTO public.task_recovery_grants (
    owner_id,
    project_id,
    task_id,
    brief_revision,
    last_reviewed_attempt,
    authorized_attempt,
    scope_digest,
    reason,
    proposed_target_files,
    idempotency_key,
    status,
    expires_at
  ) VALUES (
    v_uid,
    p_project_id,
    p_task_id,
    p_brief_revision,
    p_last_reviewed_attempt,
    p_last_reviewed_attempt + 1,
    trim(p_scope_digest),
    COALESCE(trim(p_reason), ''),
    p_proposed_target_files,
    trim(p_idempotency_key),
    'AUTHORIZED',
    now() + make_interval(secs => v_ttl)
  )
  RETURNING * INTO v_created;

  RETURN v_created;
END;
$$;

REVOKE ALL ON FUNCTION public.issue_task_recovery_grant(uuid, uuid, integer, integer, text, text, text, jsonb, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.issue_task_recovery_grant(uuid, uuid, integer, integer, text, text, text, jsonb, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.consume_task_recovery_grant(
  p_project_id uuid,
  p_task_id uuid,
  p_brief_revision integer,
  p_last_reviewed_attempt integer,
  p_authorized_attempt integer,
  p_scope_digest text,
  p_execution_id text
)
RETURNS public.task_recovery_grants
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_row public.task_recovery_grants;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF trim(COALESCE(p_execution_id, '')) = '' THEN
    RAISE EXCEPTION 'EXECUTION_ID_REQUIRED';
  END IF;

  UPDATE public.task_recovery_grants
  SET status = 'CONSUMED',
      consumed_at = now(),
      consumed_by_execution_id = trim(p_execution_id)
  WHERE owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND brief_revision = p_brief_revision
    AND last_reviewed_attempt = p_last_reviewed_attempt
    AND authorized_attempt = p_authorized_attempt
    AND scope_digest = trim(p_scope_digest)
    AND status = 'AUTHORIZED'
    AND consumed_at IS NULL
    AND expires_at > now()
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECOVERY_GRANT_NOT_FOUND_OR_REPLAYED_OR_MISMATCH';
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_task_recovery_grant(uuid, uuid, integer, integer, integer, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_task_recovery_grant(uuid, uuid, integer, integer, integer, text, text) TO authenticated;

