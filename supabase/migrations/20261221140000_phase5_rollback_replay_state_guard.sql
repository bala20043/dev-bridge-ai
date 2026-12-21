-- Phase 5 corrective migration: guard ROLLED_BACK replay against stale state.
-- If a snapshot was rolled back and a newer approval/edit subsequently moved the project
-- or any affected task away from the snapshot's restored state, replaying the old rollback
-- must fail with STALE_ROLLBACK_REPLAY (ERRCODE 40001) instead of falsely confirming rollback.
-- Requires: 20261221130000_phase5_rollback_project_spec_guard.sql
-- REPO-ONLY: Do NOT apply to hosted Supabase without explicit release authorization.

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
  v_current_ids_norm jsonb;
  v_expected_ids_norm jsonb;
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
    -- Verify project still matches the snapshot's restored state before confirming replay.
    IF v_project.brief_revision IS DISTINCT FROM v_snap.previous_brief_revision
       OR lower(COALESCE(v_project.brief_hash, '')) IS DISTINCT FROM lower(COALESCE(v_snap.previous_brief_hash, ''))
       OR COALESCE(v_project.brief_spec, '{}'::jsonb) IS DISTINCT FROM COALESCE(v_snap.previous_brief_spec, '{}'::jsonb) THEN
      RAISE EXCEPTION 'STALE_ROLLBACK_REPLAY: project no longer matches restored snapshot'
        USING ERRCODE = '40001';
    END IF;

    -- Verify every affected task still exists and matches its restored revision and canonical requirement_ids.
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
        RAISE EXCEPTION 'STALE_ROLLBACK_REPLAY: task % no longer exists for restored snapshot',
          (v_elem->>'taskId')
          USING ERRCODE = '40001';
      END IF;

      IF v_task.brief_revision IS DISTINCT FROM
         COALESCE((v_elem->>'previousBriefRevision')::integer, v_snap.previous_brief_revision) THEN
        RAISE EXCEPTION 'STALE_ROLLBACK_REPLAY: task % revision no longer matches restored snapshot',
          v_task.id
          USING ERRCODE = '40001';
      END IF;

      SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb)
      INTO v_current_ids_norm
      FROM jsonb_array_elements_text(COALESCE(v_task.requirement_ids, '[]'::jsonb)) AS x;

      SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb)
      INTO v_expected_ids_norm
      FROM jsonb_array_elements_text(COALESCE(v_elem->'previousRequirementIds', '[]'::jsonb)) AS x;

      IF v_current_ids_norm IS DISTINCT FROM v_expected_ids_norm THEN
        RAISE EXCEPTION 'STALE_ROLLBACK_REPLAY: task % requirement_ids no longer match restored snapshot',
          v_task.id
          USING ERRCODE = '40001';
      END IF;
    END LOOP;

    RETURN jsonb_build_object(
      'ok', true,
      'idempotentReplay', true,
      'rolledBack', true,
      'snapshotId', v_snap.id,
      'projectId', p_project_id,
      'briefRevision', v_snap.previous_brief_revision,
      'briefHash', v_snap.previous_brief_hash
    );
  END IF;

  IF v_project.brief_revision <> v_snap.new_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: current %, snapshot %', v_project.brief_revision, v_snap.new_brief_revision
      USING ERRCODE = '40001';
  END IF;

  IF lower(COALESCE(v_project.brief_hash, '')) <> lower(COALESCE(v_snap.new_brief_hash, '')) THEN
    RAISE EXCEPTION 'INTERVENING_PROJECT_MODIFICATION: project hash changed after reconciliation snapshot.'
      USING ERRCODE = '40001';
  END IF;

  -- Compare actual stored JSONB brief_spec against post-apply snapshot new_brief_spec!
  IF COALESCE(v_project.brief_spec, '{}'::jsonb) IS DISTINCT FROM COALESCE(v_snap.new_brief_spec, '{}'::jsonb) THEN
    RAISE EXCEPTION 'INTERVENING_PROJECT_MODIFICATION: project brief_spec content changed after reconciliation snapshot.'
      USING ERRCODE = '40001';
  END IF;

  -- First pass: lock and validate EVERY affected task BEFORE modifying any row!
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

    SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb)
    INTO v_current_ids_norm
    FROM jsonb_array_elements_text(COALESCE(v_task.requirement_ids, '[]'::jsonb)) AS x;

    SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb)
    INTO v_expected_ids_norm
    FROM jsonb_array_elements_text(COALESCE(v_elem->'newRequirementIds', '[]'::jsonb)) AS x;

    IF v_current_ids_norm IS DISTINCT FROM v_expected_ids_norm THEN
      RAISE EXCEPTION 'INTERVENING_TASK_MODIFICATION: task % requirement_ids were modified after reconciliation snapshot.',
        v_task.id
        USING ERRCODE = '40001';
    END IF;
  END LOOP;

  -- Second pass: safe to restore all validated tasks and the project atomically.
  FOR v_elem IN
    SELECT elem
    FROM jsonb_array_elements(COALESCE(v_snap.task_snapshots, '[]'::jsonb)) AS elem
    ORDER BY lower(btrim(elem->>'taskId'))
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

REVOKE ALL ON FUNCTION public.rollback_brief_reconciliation_tx(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rollback_brief_reconciliation_tx(uuid, uuid) TO authenticated;

