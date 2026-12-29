-- Rollback for 20261221120000_phase5_rollback_content_guard.sql
-- Restores the prior version of rollback_brief_reconciliation_tx (without content comparison).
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
  SELECT * INTO v_project FROM public.projects WHERE id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'PROJECT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_project.owner_id <> v_uid THEN RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_snap FROM public.brief_reconciliation_snapshots WHERE id = p_snapshot_id AND project_id = p_project_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'SNAPSHOT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_snap.owner_id <> v_uid THEN RAISE EXCEPTION 'ACCOUNT_MISMATCH' USING ERRCODE = '42501'; END IF;
  IF v_snap.status = 'ROLLED_BACK' THEN
    RETURN jsonb_build_object('ok', true, 'idempotentReplay', true, 'rolledBack', true, 'snapshotId', v_snap.id, 'projectId', p_project_id, 'briefRevision', v_project.brief_revision, 'briefHash', v_project.brief_hash);
  END IF;
  IF v_project.brief_revision <> v_snap.new_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION: current %, snapshot %', v_project.brief_revision, v_snap.new_brief_revision USING ERRCODE = '40001';
  END IF;
  FOR v_elem IN SELECT elem FROM jsonb_array_elements(COALESCE(v_snap.task_snapshots, '[]'::jsonb)) AS elem ORDER BY lower(btrim(elem->>'taskId'))
  LOOP
    SELECT * INTO v_task FROM public.tasks WHERE id = (v_elem->>'taskId')::uuid AND project_id = p_project_id AND owner_id = v_uid FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'TASK_NOT_FOUND: %', (v_elem->>'taskId') USING ERRCODE = 'P0002'; END IF;
    IF v_task.brief_revision <> v_snap.new_brief_revision THEN
      RAISE EXCEPTION 'INTERVENING_TASK_MODIFICATION: task % revision (%) differs from snapshot revision (%).', v_task.id, v_task.brief_revision, v_snap.new_brief_revision USING ERRCODE = '40001';
    END IF;
    UPDATE public.tasks SET requirement_ids = COALESCE(v_elem->'previousRequirementIds', '[]'::jsonb), brief_revision = COALESCE((v_elem->>'previousBriefRevision')::integer, v_snap.previous_brief_revision)
    WHERE id = v_task.id AND project_id = p_project_id AND owner_id = v_uid;
    v_restored := v_restored + 1;
  END LOOP;
  UPDATE public.projects SET brief_spec = v_snap.previous_brief_spec, brief_hash = v_snap.previous_brief_hash, brief_revision = v_snap.previous_brief_revision WHERE id = p_project_id;
  UPDATE public.brief_reconciliation_snapshots SET status = 'ROLLED_BACK', rolled_back_at = now() WHERE id = v_snap.id;
  RETURN jsonb_build_object('ok', true, 'idempotentReplay', false, 'rolledBack', true, 'snapshotId', v_snap.id, 'projectId', p_project_id, 'briefRevision', v_snap.previous_brief_revision, 'briefHash', v_snap.previous_brief_hash, 'restoredTasks', v_restored);
END;
$$;

