-- Phase 5 atomic brief reconciliation migration.
-- Provides a single transactional RPC for applying user-approved brief reconciliations
-- (project brief_spec + brief_hash + brief_revision + task requirement_ids + stale grant invalidation)
-- with durable protected snapshots and authoritative server-side transactional rollback.
-- REPO-ONLY: Do NOT apply to hosted Supabase without explicit release authorization.

CREATE TABLE IF NOT EXISTS public.brief_reconciliation_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  previous_brief_revision integer NOT NULL CHECK (previous_brief_revision > 0),
  new_brief_revision integer NOT NULL CHECK (new_brief_revision > previous_brief_revision),
  previous_brief_hash text,
  new_brief_hash text NOT NULL,
  previous_brief_spec jsonb NOT NULL,
  new_brief_spec jsonb NOT NULL,
  task_snapshots jsonb NOT NULL DEFAULT '[]'::jsonb,
  invalidated_grant_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'APPLIED' CHECK (status IN ('APPLIED', 'ROLLED_BACK')),
  created_at timestamptz NOT NULL DEFAULT now(),
  rolled_back_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_brief_reconciliation_snapshots_project
  ON public.brief_reconciliation_snapshots (project_id, created_at DESC);

ALTER TABLE public.brief_reconciliation_snapshots ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS brief_reconciliation_snapshots_owner_select ON public.brief_reconciliation_snapshots;
CREATE POLICY brief_reconciliation_snapshots_owner_select
  ON public.brief_reconciliation_snapshots
  FOR SELECT
  TO authenticated
  USING (owner_id = auth.uid());

REVOKE ALL ON TABLE public.brief_reconciliation_snapshots FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.brief_reconciliation_snapshots TO authenticated;

-- Atomic apply RPC: locks project & affected tasks, enforces ownership/revision/idempotency,
-- writes durable snapshot, cancels stale AUTHORIZED grants, and commits everything together.
CREATE OR REPLACE FUNCTION public.apply_brief_reconciliation_tx(
  p_project_id uuid,
  p_expected_brief_revision integer,
  p_idempotency_key text,
  p_new_brief_spec jsonb,
  p_new_brief_hash text,
  p_task_updates jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_project public.projects%ROWTYPE;
  v_existing public.brief_reconciliation_snapshots%ROWTYPE;
  v_new_revision integer;
  v_elem jsonb;
  v_task public.tasks%ROWTYPE;
  v_task_snapshots jsonb := '[]'::jsonb;
  v_invalidated_grants jsonb := '[]'::jsonb;
  v_snapshot_id uuid;
  v_spec_hash text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = '22023';
  END IF;

  v_spec_hash := COALESCE(p_new_brief_spec->>'hash', '');
  IF p_new_brief_hash IS NULL OR btrim(p_new_brief_hash) = '' OR v_spec_hash <> p_new_brief_hash THEN
    RAISE EXCEPTION 'BRIEF_HASH_MISMATCH' USING ERRCODE = '22023';
  END IF;

  -- Idempotency / lost-response recovery check
  SELECT * INTO v_existing
  FROM public.brief_reconciliation_snapshots
  WHERE idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing.owner_id <> v_uid OR v_existing.project_id <> p_project_id THEN
      RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501';
    END IF;
    -- Never replay a ROLLED_BACK approval as if revision 2 were still active.
    IF v_existing.status = 'ROLLED_BACK' THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_ROLLED_BACK: this approval key was already rolled back; submit a fresh explicit approval key.'
        USING ERRCODE = '40001';
    END IF;
    SELECT * INTO v_project FROM public.projects WHERE id = p_project_id;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotentReplay', true,
      'snapshotId', v_existing.id,
      'projectId', v_existing.project_id,
      'previousBriefRevision', v_existing.previous_brief_revision,
      'briefRevision', v_project.brief_revision,
      'briefHash', v_project.brief_hash,
      'status', v_existing.status,
      'taskSnapshots', v_existing.task_snapshots,
      'invalidatedGrantIds', v_existing.invalidated_grant_ids
    );
  END IF;

  SELECT * INTO v_project
  FROM public.projects
  WHERE id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_project.owner_id <> v_uid THEN
    RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501';
  END IF;

  IF v_project.brief_revision <> p_expected_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: expected %, got %', v_project.brief_revision, p_expected_brief_revision
      USING ERRCODE = '40001';
  END IF;

  v_new_revision := v_project.brief_revision + 1;

  -- Validate and lock every affected task before mutating anything
  FOR v_elem IN SELECT * FROM jsonb_array_elements(COALESCE(p_task_updates, '[]'::jsonb))
  LOOP
    SELECT * INTO v_task
    FROM public.tasks
    WHERE id = (v_elem->>'taskId')::uuid
      AND project_id = p_project_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'TASK_NOT_FOUND: %', (v_elem->>'taskId') USING ERRCODE = 'P0002';
    END IF;

    IF v_task.owner_id <> v_uid THEN
      RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501';
    END IF;

    v_task_snapshots := v_task_snapshots || jsonb_build_array(
      jsonb_build_object(
        'taskId', v_task.id,
        'previousRequirementIds', COALESCE(v_task.requirement_ids, '[]'::jsonb),
        'newRequirementIds', COALESCE(v_elem->'newRequirementIds', '[]'::jsonb),
        'previousBriefRevision', v_task.brief_revision
      )
    );

    UPDATE public.tasks
    SET requirement_ids = COALESCE(v_elem->'newRequirementIds', '[]'::jsonb),
        brief_revision = v_new_revision
    WHERE id = v_task.id
      AND project_id = p_project_id;
  END LOOP;

  -- Invalidate stale AUTHORIZED recovery grants bound to the previous revision
  IF to_regclass('public.task_recovery_grants') IS NOT NULL THEN
    WITH cancelled AS (
      UPDATE public.task_recovery_grants
      SET status = 'CANCELLED'
      WHERE project_id = p_project_id
        AND status = 'AUTHORIZED'
        AND brief_revision < v_new_revision
      RETURNING id
    )
    SELECT COALESCE(jsonb_agg(id), '[]'::jsonb) INTO v_invalidated_grants FROM cancelled;
  END IF;

  INSERT INTO public.brief_reconciliation_snapshots (
    project_id,
    owner_id,
    idempotency_key,
    previous_brief_revision,
    new_brief_revision,
    previous_brief_hash,
    new_brief_hash,
    previous_brief_spec,
    new_brief_spec,
    task_snapshots,
    invalidated_grant_ids,
    status
  ) VALUES (
    p_project_id,
    v_uid,
    p_idempotency_key,
    v_project.brief_revision,
    v_new_revision,
    v_project.brief_hash,
    p_new_brief_hash,
    COALESCE(v_project.brief_spec, '{}'::jsonb),
    jsonb_set(p_new_brief_spec, '{revision}', to_jsonb(v_new_revision), true),
    v_task_snapshots,
    v_invalidated_grants,
    'APPLIED'
  )
  RETURNING id INTO v_snapshot_id;

  UPDATE public.projects
  SET brief_spec = jsonb_set(p_new_brief_spec, '{revision}', to_jsonb(v_new_revision), true),
      brief_hash = p_new_brief_hash,
      brief_revision = v_new_revision
  WHERE id = p_project_id;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotentReplay', false,
    'snapshotId', v_snapshot_id,
    'projectId', p_project_id,
    'previousBriefRevision', v_project.brief_revision,
    'briefRevision', v_new_revision,
    'briefHash', p_new_brief_hash,
    'status', 'APPLIED',
    'taskSnapshots', v_task_snapshots,
    'invalidatedGrantIds', v_invalidated_grants
  );
END;
$$;

-- Authoritative transactional rollback RPC: reads durable snapshot from DB (never trusts client snapshot).
CREATE OR REPLACE FUNCTION public.rollback_brief_reconciliation_tx(
  p_project_id uuid,
  p_snapshot_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_snap public.brief_reconciliation_snapshots%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_elem jsonb;
  v_restored integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_project
  FROM public.projects
  WHERE id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_project.owner_id <> v_uid THEN
    RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_snap
  FROM public.brief_reconciliation_snapshots
  WHERE id = p_snapshot_id
    AND project_id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SNAPSHOT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_snap.owner_id <> v_uid THEN
    RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501';
  END IF;

  IF v_snap.status = 'ROLLED_BACK' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'idempotentReplay', true,
      'rolledBack', true,
      'snapshotId', v_snap.id,
      'projectId', p_project_id,
      'briefRevision', v_snap.previous_brief_revision
    );
  END IF;

  IF v_project.brief_revision <> v_snap.new_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: current %, snapshot %', v_project.brief_revision, v_snap.new_brief_revision
      USING ERRCODE = '40001';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(COALESCE(v_snap.task_snapshots, '[]'::jsonb))
  LOOP
    UPDATE public.tasks
    SET requirement_ids = COALESCE(v_elem->'previousRequirementIds', '[]'::jsonb),
        brief_revision = COALESCE((v_elem->>'previousBriefRevision')::integer, v_snap.previous_brief_revision)
    WHERE id = (v_elem->>'taskId')::uuid
      AND project_id = p_project_id
      AND owner_id = v_uid;
    v_restored := v_restored + 1;
  END LOOP;

  UPDATE public.projects
  SET brief_spec = v_snap.previous_brief_spec,
      brief_hash = v_snap.previous_brief_hash,
      brief_revision = v_snap.previous_brief_revision
  WHERE id = p_project_id;

  UPDATE public.brief_reconciliation_snapshots
  SET status = 'ROLLED_BACK',
      rolled_back_at = now()
  WHERE id = v_snap.id;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotentReplay', false,
    'rolledBack', true,
    'snapshotId', v_snap.id,
    'projectId', p_project_id,
    'briefRevision', v_snap.previous_brief_revision,
    'briefHash', v_snap.previous_brief_hash,
    'restoredTasks', v_restored
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_brief_reconciliation_tx(uuid, integer, text, jsonb, text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rollback_brief_reconciliation_tx(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_brief_reconciliation_tx(uuid, integer, text, jsonb, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rollback_brief_reconciliation_tx(uuid, uuid) TO authenticated;

