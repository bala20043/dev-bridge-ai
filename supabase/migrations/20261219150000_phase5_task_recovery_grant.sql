-- Phase 5 Forward Migration: Explicit single-use task recovery authorization grants
-- Supports:
--   1. Transactional expiry cleanup before replay/uniqueness checks so expired AUTHORIZED
--      rows never block fresh explicit consent with a fresh idempotency key.
--   2. Version-checked approved target reconciliation (reconcile_task_recovery_targets)
--      keeping target_files and [devbridge:files=...] tag consistent while excluding data/**.
--   3. Atomic grant consumption + task claim in one transaction (claim_task_with_recovery_grant)
--      so a rejected claim, concurrent tab, or unreviewed report NEVER burns a recovery grant.
--   4. Owner-scoped cancellation (cancel_task_recovery_grant).
-- Setting task status to READY alone NEVER grants a new billable attempt.

CREATE TABLE IF NOT EXISTS public.task_recovery_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  brief_revision integer NOT NULL CHECK (brief_revision >= 1),
  last_reviewed_attempt integer NOT NULL CHECK (last_reviewed_attempt >= 0),
  authorized_attempt integer NOT NULL CHECK (authorized_attempt = last_reviewed_attempt + 1),
  approved_task_version integer CHECK (approved_task_version IS NULL OR approved_task_version >= 1),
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

-- Forward-compatible upgrade for environments created before approved_task_version existed.
ALTER TABLE public.task_recovery_grants
  ADD COLUMN IF NOT EXISTS approved_task_version integer CHECK (approved_task_version IS NULL OR approved_task_version >= 1);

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
     OR NEW.approved_task_version IS DISTINCT FROM OLD.approved_task_version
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

-- Inline expiry cleanup runs under SECURITY INVOKER with caller's authenticated RLS scope.
DROP FUNCTION IF EXISTS private.expire_stale_task_recovery_grants(uuid);

-- Version-checked approved target reconciliation: keeps target_files and [devbridge:files=...] tag consistent.
CREATE OR REPLACE FUNCTION public.reconcile_task_recovery_targets(
  p_project_id uuid,
  p_task_id uuid,
  p_expected_version integer,
  p_brief_revision integer,
  p_target_files jsonb
)
RETURNS public.tasks
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_task public.tasks;
  v_elem text;
  v_cleaned text[] := ARRAY[]::text[];
  v_new_criteria jsonb := '[]'::jsonb;
  v_crit text;
  v_tag text;
  v_updated public.tasks;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF p_target_files IS NULL OR jsonb_typeof(p_target_files) <> 'array' OR jsonb_array_length(p_target_files) = 0 THEN
    RAISE EXCEPTION 'INVALID_TARGET_FILES';
  END IF;

  FOR v_elem IN SELECT jsonb_array_elements_text(p_target_files)
  LOOP
    v_elem := trim(replace(v_elem, '\', '/'));
    IF v_elem = '' OR v_elem LIKE '/%' OR v_elem ~ '^[A-Za-z]:' OR v_elem LIKE '%..%' OR v_elem ~ '[[:cntrl:]]' THEN
      RAISE EXCEPTION 'UNSAFE_TARGET_PATH: %', v_elem;
    END IF;
    IF lower(v_elem) ~ '^(?:\./)?data(?:/|$)' THEN
      RAISE EXCEPTION 'RUNTIME_DATA_TARGET_FORBIDDEN: %', v_elem;
    END IF;
    v_cleaned := array_append(v_cleaned, v_elem);
  END LOOP;

  SELECT * INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND_OR_UNAUTHORIZED';
  END IF;
  IF v_task.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'TASK_VERSION_CONFLICT: expected %, got %', v_task.version, p_expected_version;
  END IF;
  IF v_task.brief_revision IS DISTINCT FROM p_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: expected %, got %', v_task.brief_revision, p_brief_revision;
  END IF;
  IF v_task.status NOT IN ('BLOCKED', 'READY', 'FAILED') THEN
    RAISE EXCEPTION 'INVALID_TASK_STATUS_FOR_RECONCILIATION: %', v_task.status;
  END IF;

  -- Preserve all non-file acceptance criteria verbatim and keep [devbridge:files=...] aligned.
  v_tag := '[devbridge:files=' || array_to_string(v_cleaned, ',') || ']';
  IF jsonb_typeof(COALESCE(v_task.acceptance_criteria, '[]'::jsonb)) = 'array' THEN
    FOR v_crit IN SELECT jsonb_array_elements_text(COALESCE(v_task.acceptance_criteria, '[]'::jsonb))
    LOOP
      IF NOT (trim(v_crit) ~* '^\[devbridge:files=[^\]]*\]$') THEN
        v_new_criteria := v_new_criteria || to_jsonb(v_crit);
      END IF;
    END LOOP;
  END IF;
  v_new_criteria := v_new_criteria || to_jsonb(v_tag);

  UPDATE public.tasks
  SET target_files = to_jsonb(v_cleaned),
      acceptance_criteria = v_new_criteria
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
    AND version = p_expected_version
  RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_task_recovery_targets(uuid, uuid, integer, integer, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_task_recovery_targets(uuid, uuid, integer, integer, jsonb) TO authenticated;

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

  SELECT * INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND_OR_UNAUTHORIZED';
  END IF;

  -- Transactionally expire stale AUTHORIZED grants FIRST so expired rows never occupy the unique index
  -- or get returned as usable grants. Runs directly under authenticated RLS scope (least privilege).
  UPDATE public.task_recovery_grants
  SET status = 'EXPIRED'
  WHERE owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND status = 'AUTHORIZED'
    AND expires_at <= now();

  -- Idempotent replay returns ONLY matching non-expired, non-cancelled, non-consumed AUTHORIZED grant.
  SELECT * INTO v_existing
  FROM public.task_recovery_grants
  WHERE project_id = p_project_id
    AND owner_id = v_uid
    AND idempotency_key = trim(p_idempotency_key);
  IF FOUND THEN
    IF v_existing.status = 'EXPIRED' OR (v_existing.status = 'AUTHORIZED' AND v_existing.expires_at <= now()) THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_EXPIRED';
    END IF;
    IF v_existing.status = 'CANCELLED' THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_CANCELLED';
    END IF;
    IF v_existing.status = 'CONSUMED' THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_ALREADY_CONSUMED';
    END IF;
    IF v_existing.approved_task_version IS NULL OR v_existing.approved_task_version IS DISTINCT FROM v_task.version THEN
      RAISE EXCEPTION 'STALE_APPROVED_TASK_VERSION: expected %, got %', v_task.version, v_existing.approved_task_version;
    END IF;
    IF v_existing.task_id IS DISTINCT FROM p_task_id
       OR v_existing.brief_revision IS DISTINCT FROM p_brief_revision
       OR v_existing.last_reviewed_attempt IS DISTINCT FROM p_last_reviewed_attempt
       OR v_existing.scope_digest IS DISTINCT FROM trim(p_scope_digest)
       OR (p_proposed_target_files IS NOT NULL AND v_existing.proposed_target_files IS DISTINCT FROM p_proposed_target_files)
       OR v_task.brief_revision IS DISTINCT FROM p_brief_revision
       OR v_task.attempt_number IS DISTINCT FROM p_last_reviewed_attempt
       OR v_task.status NOT IN ('BLOCKED', 'READY', 'FAILED') THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_MISMATCH';
    END IF;
    RETURN v_existing;
  END IF;

  IF v_task.status NOT IN ('BLOCKED', 'READY', 'FAILED') THEN
    RAISE EXCEPTION 'INVALID_TASK_STATUS_FOR_RECOVERY: %', v_task.status;
  END IF;
  IF v_task.brief_revision IS DISTINCT FROM p_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: expected %, got %', v_task.brief_revision, p_brief_revision;
  END IF;
  IF v_task.attempt_number IS DISTINCT FROM p_last_reviewed_attempt THEN
    RAISE EXCEPTION 'STALE_RECOVERY_ATTEMPT: expected %, got %', v_task.attempt_number, p_last_reviewed_attempt;
  END IF;

  -- Refuse issuing a billable recovery grant when an unreviewed READY_FOR_REVIEW report already exists.
  IF EXISTS (
    SELECT 1
    FROM public.reports r
    WHERE r.project_id = p_project_id
      AND r.task_id = p_task_id
      AND r.completion_status = 'READY_FOR_REVIEW'
      AND r.attempt_number >= GREATEST(1, p_last_reviewed_attempt)
      AND NOT EXISTS (
        SELECT 1 FROM public.reviews rv
        WHERE rv.project_id = p_project_id
          AND rv.task_id = p_task_id
          AND rv.report_id = r.id
      )
  ) THEN
    RAISE EXCEPTION 'UNREVIEWED_REPORT_EXISTS';
  END IF;

  -- Cancel stale unbound or superseded-version AUTHORIZED grants so fresh explicit consent can bind cleanly.
  UPDATE public.task_recovery_grants
  SET status = 'CANCELLED'
  WHERE owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND authorized_attempt = p_last_reviewed_attempt + 1
    AND status = 'AUTHORIZED'
    AND (approved_task_version IS NULL OR approved_task_version IS DISTINCT FROM v_task.version);

  -- Refuse duplicate active (non-expired) grant for the same task, authorized attempt, and approved task version.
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
    approved_task_version,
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
    v_task.version,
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

-- Atomic version-checked target reconciliation + single-use grant issuance in ONE authenticated RLS transaction.
-- If issuance or any check fails, target_files, acceptance_criteria, and task version remain completely unchanged.
-- Retrying with the same idempotency_key after a lost successful response returns the active matching grant idempotently.
CREATE OR REPLACE FUNCTION public.authorize_task_recovery_tx(
  p_project_id uuid,
  p_task_id uuid,
  p_expected_version integer,
  p_brief_revision integer,
  p_last_reviewed_attempt integer,
  p_scope_digest text,
  p_reason text,
  p_idempotency_key text,
  p_target_files jsonb DEFAULT NULL,
  p_approve_target_reconciliation boolean DEFAULT false,
  p_ttl_seconds integer DEFAULT 900
)
RETURNS jsonb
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
  v_elem text;
  v_cleaned text[] := ARRAY[]::text[];
  v_existing_targets text[] := ARRAY[]::text[];
  v_new_criteria jsonb := '[]'::jsonb;
  v_crit text;
  v_tag text;
  v_targets_differ boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF p_expected_version IS NULL OR p_expected_version < 1 THEN
    RAISE EXCEPTION 'EXPECTED_VERSION_REQUIRED';
  END IF;
  IF length(trim(COALESCE(p_scope_digest, ''))) < 16 THEN
    RAISE EXCEPTION 'INVALID_RECOVERY_SCOPE_DIGEST';
  END IF;
  IF trim(COALESCE(p_idempotency_key, '')) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED';
  END IF;

  IF p_target_files IS NOT NULL THEN
    IF jsonb_typeof(p_target_files) <> 'array' OR jsonb_array_length(p_target_files) = 0 THEN
      RAISE EXCEPTION 'INVALID_TARGET_FILES';
    END IF;
    FOR v_elem IN SELECT jsonb_array_elements_text(p_target_files)
    LOOP
      v_elem := trim(replace(v_elem, '\', '/'));
      IF v_elem = '' OR v_elem LIKE '/%' OR v_elem ~ '^[A-Za-z]:' OR v_elem LIKE '%..%' OR v_elem ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'UNSAFE_TARGET_PATH: %', v_elem;
      END IF;
      IF lower(v_elem) ~ '^(?:\./)?data(?:/|$)' THEN
        RAISE EXCEPTION 'RUNTIME_DATA_TARGET_FORBIDDEN: %', v_elem;
      END IF;
      v_cleaned := array_append(v_cleaned, v_elem);
    END LOOP;
  END IF;

  SELECT * INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND_OR_UNAUTHORIZED';
  END IF;

  UPDATE public.task_recovery_grants
  SET status = 'EXPIRED'
  WHERE owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND status = 'AUTHORIZED'
    AND expires_at <= now();

  -- Idempotent check FIRST: supports retrying a successful commit whose HTTP reply was lost in transit.
  SELECT * INTO v_existing
  FROM public.task_recovery_grants
  WHERE project_id = p_project_id
    AND owner_id = v_uid
    AND idempotency_key = trim(p_idempotency_key);
  IF FOUND THEN
    IF v_existing.status = 'EXPIRED' OR (v_existing.status = 'AUTHORIZED' AND v_existing.expires_at <= now()) THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_EXPIRED';
    END IF;
    IF v_existing.status = 'CANCELLED' THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_CANCELLED';
    END IF;
    IF v_existing.status = 'CONSUMED' THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_ALREADY_CONSUMED';
    END IF;
    IF v_existing.approved_task_version IS NULL OR v_existing.approved_task_version IS DISTINCT FROM v_task.version THEN
      RAISE EXCEPTION 'STALE_APPROVED_TASK_VERSION: expected %, got %', v_task.version, v_existing.approved_task_version;
    END IF;
    IF v_existing.task_id IS DISTINCT FROM p_task_id
       OR v_existing.brief_revision IS DISTINCT FROM p_brief_revision
       OR v_existing.last_reviewed_attempt IS DISTINCT FROM p_last_reviewed_attempt
       OR v_existing.scope_digest IS DISTINCT FROM trim(p_scope_digest)
       OR (array_length(v_cleaned, 1) > 0 AND v_existing.proposed_target_files IS DISTINCT FROM to_jsonb(v_cleaned))
       OR v_task.brief_revision IS DISTINCT FROM p_brief_revision
       OR v_task.attempt_number IS DISTINCT FROM p_last_reviewed_attempt
       OR v_task.status NOT IN ('BLOCKED', 'READY', 'FAILED') THEN
      RAISE EXCEPTION 'RECOVERY_GRANT_MISMATCH';
    END IF;
    RETURN jsonb_build_object(
      'grant', to_jsonb(v_existing),
      'task', to_jsonb(v_task),
      'idempotentReplay', true
    );
  END IF;

  IF v_task.status NOT IN ('BLOCKED', 'READY', 'FAILED') THEN
    RAISE EXCEPTION 'INVALID_TASK_STATUS_FOR_RECOVERY: %', v_task.status;
  END IF;
  IF v_task.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'TASK_VERSION_CONFLICT: expected %, got %', v_task.version, p_expected_version;
  END IF;
  IF v_task.brief_revision IS DISTINCT FROM p_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: expected %, got %', v_task.brief_revision, p_brief_revision;
  END IF;
  IF v_task.attempt_number IS DISTINCT FROM p_last_reviewed_attempt THEN
    RAISE EXCEPTION 'STALE_RECOVERY_ATTEMPT: expected %, got %', v_task.attempt_number, p_last_reviewed_attempt;
  END IF;

  -- Also validate existing targets when unchanged so unsafe/data/** targets never bypass authorization.
  IF jsonb_typeof(COALESCE(v_task.target_files, '[]'::jsonb)) = 'array' THEN
    FOR v_elem IN SELECT jsonb_array_elements_text(COALESCE(v_task.target_files, '[]'::jsonb))
    LOOP
      v_elem := trim(replace(v_elem, '\', '/'));
      IF v_elem <> '' THEN
        IF array_length(v_cleaned, 1) IS NULL THEN
          IF v_elem LIKE '/%' OR v_elem ~ '^[A-Za-z]:' OR v_elem LIKE '%..%' OR v_elem ~ '[[:cntrl:]]' THEN
            RAISE EXCEPTION 'UNSAFE_TARGET_PATH: %', v_elem;
          END IF;
          IF lower(v_elem) ~ '^(?:\./)?data(?:/|$)' THEN
            RAISE EXCEPTION 'RUNTIME_DATA_TARGET_FORBIDDEN: %', v_elem;
          END IF;
        END IF;
        v_existing_targets := array_append(v_existing_targets, v_elem);
      END IF;
    END LOOP;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.reports r
    WHERE r.project_id = p_project_id
      AND r.task_id = p_task_id
      AND r.completion_status = 'READY_FOR_REVIEW'
      AND r.attempt_number >= GREATEST(1, p_last_reviewed_attempt)
      AND NOT EXISTS (
        SELECT 1 FROM public.reviews rv
        WHERE rv.project_id = p_project_id
          AND rv.task_id = p_task_id
          AND rv.report_id = r.id
      )
  ) THEN
    RAISE EXCEPTION 'UNREVIEWED_REPORT_EXISTS';
  END IF;

  -- Cancel stale unbound or superseded-version AUTHORIZED grants so fresh explicit confirmation can bind cleanly.
  UPDATE public.task_recovery_grants
  SET status = 'CANCELLED'
  WHERE owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND authorized_attempt = p_last_reviewed_attempt + 1
    AND status = 'AUTHORIZED'
    AND (approved_task_version IS NULL OR approved_task_version IS DISTINCT FROM v_task.version);

  IF EXISTS (
    SELECT 1 FROM public.task_recovery_grants
    WHERE task_id = p_task_id
      AND authorized_attempt = p_last_reviewed_attempt + 1
      AND status = 'AUTHORIZED'
      AND expires_at > now()
  ) THEN
    RAISE EXCEPTION 'RECOVERY_GRANT_ALREADY_ACTIVE';
  END IF;

  IF array_length(v_cleaned, 1) > 0 THEN
    v_targets_differ := (v_existing_targets IS DISTINCT FROM v_cleaned);
    IF v_targets_differ THEN
      IF p_approve_target_reconciliation IS NOT TRUE THEN
        RAISE EXCEPTION 'TARGET_RECONCILIATION_APPROVAL_REQUIRED';
      END IF;
      v_tag := '[devbridge:files=' || array_to_string(v_cleaned, ',') || ']';
      IF jsonb_typeof(COALESCE(v_task.acceptance_criteria, '[]'::jsonb)) = 'array' THEN
        FOR v_crit IN SELECT jsonb_array_elements_text(COALESCE(v_task.acceptance_criteria, '[]'::jsonb))
        LOOP
          IF NOT (trim(v_crit) ~* '^\[devbridge:files=[^\]]*\]$') THEN
            v_new_criteria := v_new_criteria || to_jsonb(v_crit);
          END IF;
        END LOOP;
      END IF;
      v_new_criteria := v_new_criteria || to_jsonb(v_tag);

      UPDATE public.tasks
      SET target_files = to_jsonb(v_cleaned),
          acceptance_criteria = v_new_criteria
      WHERE id = p_task_id
        AND project_id = p_project_id
        AND owner_id = v_uid
        AND version = p_expected_version
      RETURNING * INTO v_task;
    END IF;
  END IF;

  INSERT INTO public.task_recovery_grants (
    owner_id,
    project_id,
    task_id,
    brief_revision,
    last_reviewed_attempt,
    authorized_attempt,
    approved_task_version,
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
    v_task.version,
    trim(p_scope_digest),
    COALESCE(trim(p_reason), ''),
    CASE WHEN array_length(v_cleaned, 1) > 0 THEN to_jsonb(v_cleaned) ELSE v_task.target_files END,
    trim(p_idempotency_key),
    'AUTHORIZED',
    now() + make_interval(secs => v_ttl)
  )
  RETURNING * INTO v_created;

  RETURN jsonb_build_object(
    'grant', to_jsonb(v_created),
    'task', to_jsonb(v_task),
    'idempotentReplay', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.authorize_task_recovery_tx(uuid, uuid, integer, integer, integer, text, text, text, jsonb, boolean, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.authorize_task_recovery_tx(uuid, uuid, integer, integer, integer, text, text, text, jsonb, boolean, integer) TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_task_recovery_grant(
  p_grant_id uuid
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

  UPDATE public.task_recovery_grants
  SET status = 'CANCELLED'
  WHERE id = p_grant_id
    AND owner_id = v_uid
    AND status = 'AUTHORIZED'
    AND consumed_at IS NULL
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECOVERY_GRANT_NOT_FOUND_OR_NOT_CANCELLABLE';
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_task_recovery_grant(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_task_recovery_grant(uuid) TO authenticated;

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
  v_task public.tasks;
  v_row public.task_recovery_grants;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF trim(COALESCE(p_execution_id, '')) = '' THEN
    RAISE EXCEPTION 'EXECUTION_ID_REQUIRED';
  END IF;

  SELECT * INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND_OR_UNAUTHORIZED';
  END IF;

  UPDATE public.task_recovery_grants
  SET status = 'EXPIRED'
  WHERE owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND status = 'AUTHORIZED'
    AND expires_at <= now();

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
    AND approved_task_version = v_task.version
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

-- Atomic grant consumption + task claim in ONE transaction.
-- If task claim fails (version conflict, concurrent tab, wrong status/revision/attempt, or unreviewed report),
-- the entire transaction rolls back and the recovery grant is NOT burned.
CREATE OR REPLACE FUNCTION public.claim_task_with_recovery_grant(
  p_project_id uuid,
  p_task_id uuid,
  p_expected_version integer,
  p_brief_revision integer,
  p_last_reviewed_attempt integer,
  p_authorized_attempt integer,
  p_scope_digest text,
  p_execution_id text,
  p_claim_session_id text,
  p_lease_seconds integer DEFAULT 900
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_task public.tasks;
  v_grant public.task_recovery_grants;
  v_lease integer := LEAST(GREATEST(COALESCE(p_lease_seconds, 900), 60), 3600);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF trim(COALESCE(p_execution_id, '')) = '' OR trim(COALESCE(p_claim_session_id, '')) = '' THEN
    RAISE EXCEPTION 'EXECUTION_AND_SESSION_ID_REQUIRED';
  END IF;

  -- 1. Lock the task row and validate ownership, version, revision, attempt, and status.
  SELECT * INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND_OR_UNAUTHORIZED';
  END IF;
  IF v_task.version IS DISTINCT FROM p_expected_version THEN
    RAISE EXCEPTION 'TASK_CLAIM_CONFLICT: expected version %, got %', v_task.version, p_expected_version;
  END IF;
  IF v_task.status NOT IN ('READY', 'BLOCKED', 'FAILED') THEN
    RAISE EXCEPTION 'INVALID_TASK_STATUS_FOR_CLAIM: %', v_task.status;
  END IF;
  IF v_task.brief_revision IS DISTINCT FROM p_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: expected %, got %', v_task.brief_revision, p_brief_revision;
  END IF;
  IF v_task.attempt_number IS DISTINCT FROM p_last_reviewed_attempt THEN
    RAISE EXCEPTION 'STALE_RECOVERY_ATTEMPT: expected %, got %', v_task.attempt_number, p_last_reviewed_attempt;
  END IF;

  -- 2. Refuse claiming a new billable attempt if an unreviewed READY_FOR_REVIEW report already exists.
  IF EXISTS (
    SELECT 1
    FROM public.reports r
    WHERE r.project_id = p_project_id
      AND r.task_id = p_task_id
      AND r.completion_status = 'READY_FOR_REVIEW'
      AND r.attempt_number >= GREATEST(1, p_last_reviewed_attempt)
      AND NOT EXISTS (
        SELECT 1 FROM public.reviews rv
        WHERE rv.project_id = p_project_id
          AND rv.task_id = p_task_id
          AND rv.report_id = r.id
      )
  ) THEN
    RAISE EXCEPTION 'UNREVIEWED_REPORT_EXISTS';
  END IF;

  -- 3. Expire stale grants inline under caller's authenticated RLS scope, then consume ONE matching non-expired grant.
  UPDATE public.task_recovery_grants
  SET status = 'EXPIRED'
  WHERE owner_id = v_uid
    AND project_id = p_project_id
    AND task_id = p_task_id
    AND status = 'AUTHORIZED'
    AND expires_at <= now();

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
    AND approved_task_version = v_task.version
    AND scope_digest = trim(p_scope_digest)
    AND status = 'AUTHORIZED'
    AND consumed_at IS NULL
    AND expires_at > now()
  RETURNING * INTO v_grant;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'RECOVERY_GRANT_NOT_FOUND_OR_REPLAYED_OR_MISMATCH';
  END IF;

  -- 4. Transition BLOCKED/FAILED -> READY first to satisfy the strict task state trigger, then READY -> CLAIMED.
  IF v_task.status IN ('BLOCKED', 'FAILED') THEN
    UPDATE public.tasks
    SET status = 'READY'
    WHERE id = p_task_id
      AND project_id = p_project_id
      AND owner_id = v_uid
    RETURNING * INTO v_task;
  END IF;

  UPDATE public.tasks
  SET status = 'CLAIMED',
      claim_owner = 'antigravity',
      claim_session_id = trim(p_claim_session_id),
      claim_expiry = now() + make_interval(secs => v_lease)
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  RETURNING * INTO v_task;

  RETURN jsonb_build_object(
    'grant', to_jsonb(v_grant),
    'task', to_jsonb(v_task)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_task_with_recovery_grant(uuid, uuid, integer, integer, integer, integer, text, text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_task_with_recovery_grant(uuid, uuid, integer, integer, integer, integer, text, text, text, integer) TO authenticated;
