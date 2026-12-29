-- Phase 5 corrective migration: payload-bound idempotency & stricter rollback safety
-- for atomic brief reconciliation.
-- Requires: 20261221100000_phase5_atomic_brief_reconciliation.sql
-- REPO-ONLY: Do NOT apply to hosted Supabase without explicit release authorization.

ALTER TABLE public.brief_reconciliation_snapshots
  ADD COLUMN IF NOT EXISTS payload_digest text;

-- Deterministic canonical payload digest using built-in PostgreSQL sha256() (no external extension needed).
CREATE OR REPLACE FUNCTION public.compute_reconciliation_payload_digest(
  p_owner_id uuid,
  p_project_id uuid,
  p_expected_brief_revision integer,
  p_previous_brief_hash text,
  p_new_brief_hash text,
  p_new_brief_spec jsonb,
  p_task_updates jsonb
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  WITH normalized_tasks AS (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'taskId', lower(btrim(t->>'taskId')),
          'newRequirementIds', COALESCE((
            SELECT jsonb_agg(elem ORDER BY elem)
            FROM jsonb_array_elements_text(COALESCE(t->'newRequirementIds', '[]'::jsonb)) AS elem
          ), '[]'::jsonb)
        )
        ORDER BY lower(btrim(t->>'taskId'))
      ),
      '[]'::jsonb
    ) AS tasks_json
    FROM jsonb_array_elements(COALESCE(p_task_updates, '[]'::jsonb)) AS t
  )
  SELECT encode(
    sha256(
      convert_to(
        jsonb_build_object(
          'op', 'brief_reconciliation_apply_v2',
          'ownerId', lower(COALESCE(p_owner_id::text, '')),
          'projectId', lower(COALESCE(p_project_id::text, '')),
          'expectedBriefRevision', p_expected_brief_revision,
          'previousBriefHash', lower(COALESCE(p_previous_brief_hash, '')),
          'newBriefHash', lower(COALESCE(p_new_brief_hash, '')),
          'newBriefSpec', COALESCE(p_new_brief_spec, '{}'::jsonb),
          'taskUpdates', (SELECT tasks_json FROM normalized_tasks)
        )::text,
        'UTF8'
      )
    ),
    'hex'
  );
$$;

-- Backfill payload_digest for any existing snapshot rows created before this corrective migration.
UPDATE public.brief_reconciliation_snapshots s
SET payload_digest = public.compute_reconciliation_payload_digest(
  s.owner_id,
  s.project_id,
  s.previous_brief_revision,
  s.previous_brief_hash,
  s.new_brief_hash,
  s.new_brief_spec - 'revision',
  COALESCE((
    SELECT jsonb_agg(
      jsonb_build_object(
        'taskId', ts->>'taskId',
        'newRequirementIds', COALESCE(ts->'newRequirementIds', '[]'::jsonb)
      )
    )
    FROM jsonb_array_elements(COALESCE(s.task_snapshots, '[]'::jsonb)) AS ts
  ), '[]'::jsonb)
)
WHERE s.payload_digest IS NULL;

-- Hardened apply RPC:
-- 1. Rejects duplicate taskIds before mutation.
-- 2. Locks project FOR UPDATE, then affected tasks in deterministic sorted UUID order.
-- 3. Binds every idempotency key to its complete server-computed SHA-256 payload digest.
-- 4. Rejects same key + different payload with IDEMPOTENCY_PAYLOAD_MISMATCH.
-- 5. Rejects same key + ROLLED_BACK snapshot with IDEMPOTENCY_KEY_ROLLED_BACK.
-- 6. Rejects same key + superseded revision with STALE_RECONCILIATION_REPLAY.
-- 7. Rejects same key + different owner/project without leaking foreign snapshot details.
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
  v_payload_digest text;
  v_dup_count integer := 0;
  v_canonical_spec jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED' USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_KEY_REQUIRED' USING ERRCODE = '22023';
  END IF;

  IF p_new_brief_spec IS NULL OR jsonb_typeof(p_new_brief_spec) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_BRIEF_SPEC' USING ERRCODE = '22023';
  END IF;

  v_spec_hash := lower(COALESCE(p_new_brief_spec->>'hash', ''));
  IF p_new_brief_hash IS NULL
     OR lower(btrim(p_new_brief_hash)) !~ '^[0-9a-f]{64}$'
     OR v_spec_hash <> lower(btrim(p_new_brief_hash)) THEN
    RAISE EXCEPTION 'BRIEF_HASH_MISMATCH' USING ERRCODE = '22023';
  END IF;

  IF p_task_updates IS NOT NULL AND jsonb_typeof(p_task_updates) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_TASK_UPDATES' USING ERRCODE = '22023';
  END IF;

  -- Reject duplicate taskIds before locking or mutating anything.
  SELECT count(*) INTO v_dup_count
  FROM (
    SELECT lower(btrim(elem->>'taskId')) AS tid
    FROM jsonb_array_elements(COALESCE(p_task_updates, '[]'::jsonb)) AS elem
    GROUP BY lower(btrim(elem->>'taskId'))
    HAVING count(*) > 1
  ) d;
  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'DUPLICATE_TASK_MAPPING' USING ERRCODE = '22023';
  END IF;

  v_canonical_spec := p_new_brief_spec - 'revision';

  -- Lock project first for deterministic concurrency ordering.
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

  -- Check existing snapshot for this idempotency key.
  SELECT * INTO v_existing
  FROM public.brief_reconciliation_snapshots
  WHERE idempotency_key = p_idempotency_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.owner_id <> v_uid OR v_existing.project_id <> p_project_id THEN
      RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501';
    END IF;

    IF v_existing.status = 'ROLLED_BACK' THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_ROLLED_BACK: this approval key was already rolled back; submit a fresh explicit approval key.'
        USING ERRCODE = '40001';
    END IF;

    v_payload_digest := public.compute_reconciliation_payload_digest(
      v_uid,
      p_project_id,
      p_expected_brief_revision,
      v_existing.previous_brief_hash,
      lower(btrim(p_new_brief_hash)),
      v_canonical_spec,
      COALESCE(p_task_updates, '[]'::jsonb)
    );

    IF v_existing.payload_digest IS DISTINCT FROM v_payload_digest THEN
      RAISE EXCEPTION 'IDEMPOTENCY_PAYLOAD_MISMATCH: idempotency key was already used with a different reconciliation payload.'
        USING ERRCODE = '40001';
    END IF;

    IF v_project.brief_revision <> v_existing.new_brief_revision THEN
      RAISE EXCEPTION 'STALE_RECONCILIATION_REPLAY: project revision (%) has moved past snapshot revision (%).',
        v_project.brief_revision, v_existing.new_brief_revision
        USING ERRCODE = '40001';
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'idempotentReplay', true,
      'snapshotId', v_existing.id,
      'projectId', v_existing.project_id,
      'previousBriefRevision', v_existing.previous_brief_revision,
      'briefRevision', v_project.brief_revision,
      'briefHash', v_project.brief_hash,
      'payloadDigest', v_existing.payload_digest,
      'status', v_existing.status,
      'taskSnapshots', v_existing.task_snapshots,
      'invalidatedGrantIds', v_existing.invalidated_grant_ids
    );
  END IF;

  IF v_project.brief_revision <> p_expected_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: expected %, got %', v_project.brief_revision, p_expected_brief_revision
      USING ERRCODE = '40001';
  END IF;

  v_payload_digest := public.compute_reconciliation_payload_digest(
    v_uid,
    p_project_id,
    p_expected_brief_revision,
    v_project.brief_hash,
    lower(btrim(p_new_brief_hash)),
    v_canonical_spec,
    COALESCE(p_task_updates, '[]'::jsonb)
  );

  v_new_revision := v_project.brief_revision + 1;

  -- Lock and update affected tasks in deterministic sorted UUID order.
  FOR v_elem IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(p_task_updates, '[]'::jsonb)) AS elem
    ORDER BY lower(btrim(elem->>'taskId'))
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

    IF jsonb_typeof(COALESCE(v_elem->'newRequirementIds', '[]'::jsonb)) <> 'array' THEN
      RAISE EXCEPTION 'INVALID_TASK_MAPPING' USING ERRCODE = '22023';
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

  -- Invalidate stale AUTHORIZED recovery grants bound to the previous revision.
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
    payload_digest,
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
    v_payload_digest,
    v_project.brief_revision,
    v_new_revision,
    v_project.brief_hash,
    lower(btrim(p_new_brief_hash)),
    COALESCE(v_project.brief_spec, '{}'::jsonb),
    jsonb_set(p_new_brief_spec, '{revision}', to_jsonb(v_new_revision), true),
    v_task_snapshots,
    v_invalidated_grants,
    'APPLIED'
  )
  RETURNING id INTO v_snapshot_id;

  UPDATE public.projects
  SET brief_spec = jsonb_set(p_new_brief_spec, '{revision}', to_jsonb(v_new_revision), true),
      brief_hash = lower(btrim(p_new_brief_hash)),
      brief_revision = v_new_revision
  WHERE id = p_project_id;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotentReplay', false,
    'snapshotId', v_snapshot_id,
    'projectId', p_project_id,
    'previousBriefRevision', v_project.brief_revision,
    'briefRevision', v_new_revision,
    'briefHash', lower(btrim(p_new_brief_hash)),
    'payloadDigest', v_payload_digest,
    'status', 'APPLIED',
    'taskSnapshots', v_task_snapshots,
    'invalidatedGrantIds', v_invalidated_grants
  );
END;
$$;

-- Hardened rollback RPC: ensures intervening task changes are never silently overwritten.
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
  v_task public.tasks%ROWTYPE;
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
      'briefRevision', v_project.brief_revision,
      'briefHash', v_project.brief_hash
    );
  END IF;

  IF v_project.brief_revision <> v_snap.new_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: current %, snapshot %', v_project.brief_revision, v_snap.new_brief_revision
      USING ERRCODE = '40001';
  END IF;

  FOR v_elem IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(v_snap.task_snapshots, '[]'::jsonb)) AS elem
    ORDER BY lower(btrim(elem->>'taskId'))
  LOOP
    SELECT * INTO v_task
    FROM public.tasks
    WHERE id = (v_elem->>'taskId')::uuid
      AND project_id = p_project_id
      AND owner_id = v_uid
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'TASK_NOT_FOUND: %', (v_elem->>'taskId') USING ERRCODE = 'P0002';
    END IF;

    IF v_task.brief_revision <> v_snap.new_brief_revision THEN
      RAISE EXCEPTION 'INTERVENING_TASK_MODIFICATION: task % revision (%) differs from snapshot revision (%).',
        v_task.id, v_task.brief_revision, v_snap.new_brief_revision
        USING ERRCODE = '40001';
    END IF;

    UPDATE public.tasks
    SET requirement_ids = COALESCE(v_elem->'previousRequirementIds', '[]'::jsonb),
        brief_revision = COALESCE((v_elem->>'previousBriefRevision')::integer, v_snap.previous_brief_revision)
    WHERE id = v_task.id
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

REVOKE ALL ON FUNCTION public.compute_reconciliation_payload_digest(uuid, uuid, integer, text, text, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_reconciliation_payload_digest(uuid, uuid, integer, text, text, jsonb, jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.apply_brief_reconciliation_tx(uuid, integer, text, jsonb, text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.rollback_brief_reconciliation_tx(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_brief_reconciliation_tx(uuid, integer, text, jsonb, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.rollback_brief_reconciliation_tx(uuid, uuid) TO authenticated;

