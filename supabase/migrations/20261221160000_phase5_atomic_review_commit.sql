-- Atomic transactional review commit RPC closing TOCTOU race between review readback
-- and review write / task transition / review credit debit (300 credits).
-- Never holds locks while waiting for an AI provider; called strictly after reviewer returns.

CREATE OR REPLACE FUNCTION public.commit_task_review_tx(
  p_project_id uuid,
  p_task_id uuid,
  p_report_id uuid,
  p_expected_brief_revision integer,
  p_expected_brief_hash text,
  p_expected_task_version integer,
  p_expected_attempt integer,
  p_expected_source_fingerprint text,
  p_expected_claim_session_id text,
  p_review_key text,
  p_idempotency_key text,
  p_review_summary text,
  p_requested_corrections jsonb,
  p_review_decision text,
  p_next_task_status text,
  p_debit_idempotency_key text,
  p_provider_input_tokens integer DEFAULT 0,
  p_provider_cached_tokens integer DEFAULT 0,
  p_provider_output_tokens integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_proj public.projects%ROWTYPE;
  v_task public.tasks%ROWTYPE;
  v_rep public.reports%ROWTYPE;
  v_existing_rev public.reviews%ROWTYPE;
  v_top_hash text;
  v_nested_hash text;
  v_auth_hash text;
  v_expected_hash text := lower(trim(COALESCE(p_expected_brief_hash, '')));
  v_debit_key text := 'debit:rev:' || lower(p_task_id::text) || ':' || p_expected_attempt::text;
  v_review_id uuid;
  v_debit_res jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  IF p_review_decision NOT IN ('ACCEPTED', 'CHANGES_REQUIRED', 'REJECTED') THEN
    RAISE EXCEPTION 'INVALID_REVIEW_DECISION';
  END IF;

  IF p_next_task_status NOT IN ('COMPLETED', 'READY', 'BLOCKED') THEN
    RAISE EXCEPTION 'INVALID_NEXT_TASK_STATUS';
  END IF;

  IF v_expected_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_BRIEF_HASH';
  END IF;

  IF p_expected_brief_revision < 1 OR p_expected_attempt < 1 OR p_expected_task_version < 1 THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT';
  END IF;

  IF p_debit_idempotency_key IS NOT NULL
     AND lower(trim(p_debit_idempotency_key)) <> v_debit_key THEN
    RAISE EXCEPTION 'REVIEW_DEBIT_KEY_MISMATCH';
  END IF;

  -- Idempotent replay check BEFORE locking/rejecting state changes (handles lost commit reply)
  SELECT * INTO v_existing_rev
  FROM public.reviews
  WHERE project_id = p_project_id
    AND owner_id = v_uid
    AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing_rev.task_id <> p_task_id
       OR v_existing_rev.report_id <> p_report_id
       OR v_existing_rev.review_decision <> p_review_decision THEN
      RAISE EXCEPTION 'REVIEW_IDEMPOTENCY_CONFLICT';
    END IF;
    v_debit_res := private.debit_devbridge_credits(
      v_uid,
      p_project_id,
      p_task_id,
      300,
      v_debit_key,
      'codex_exec',
      'codex_subscription',
      COALESCE(p_provider_input_tokens, 0),
      COALESCE(p_provider_cached_tokens, 0),
      COALESCE(p_provider_output_tokens, 0)
    );
    RETURN jsonb_build_object(
      'ok', true,
      'idempotentReplay', true,
      'reviewId', v_existing_rev.id,
      'debit', v_debit_res
    );
  END IF;

  -- Lock authoritative project row FOR UPDATE
  SELECT * INTO v_proj
  FROM public.projects
  WHERE id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND_OR_FORBIDDEN';
  END IF;

  IF v_proj.status <> 'RUNNING' THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:project_status=%', v_proj.status;
  END IF;

  IF COALESCE(v_proj.brief_revision, 1) <> p_expected_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION';
  END IF;

  v_top_hash := NULLIF(lower(trim(COALESCE(v_proj.brief_hash, ''))), '');
  v_nested_hash := NULLIF(lower(trim(COALESCE(v_proj.brief_spec->>'hash', ''))), '');

  IF v_top_hash IS NOT NULL AND v_top_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_BRIEF_HASH';
  END IF;
  IF v_nested_hash IS NOT NULL AND v_nested_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_BRIEF_HASH';
  END IF;
  IF v_top_hash IS NOT NULL AND v_nested_hash IS NOT NULL AND v_top_hash <> v_nested_hash THEN
    RAISE EXCEPTION 'BRIEF_HASH_CONFLICT';
  END IF;

  v_auth_hash := COALESCE(v_top_hash, v_nested_hash);
  IF v_auth_hash IS NULL OR v_auth_hash <> v_expected_hash THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:brief_hash_mismatch';
  END IF;

  -- Lock authoritative task row FOR UPDATE
  SELECT * INTO v_task
  FROM public.tasks
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'TASK_NOT_FOUND_OR_FORBIDDEN';
  END IF;

  IF v_task.status <> 'WAITING_FOR_REVIEW' THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:task_status=%', v_task.status;
  END IF;
  IF COALESCE(v_task.version, 0) <> p_expected_task_version THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:task_version_mismatch';
  END IF;
  IF COALESCE(v_task.attempt_number, 0) <> p_expected_attempt THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:attempt_mismatch';
  END IF;
  IF COALESCE(v_task.brief_revision, 1) <> p_expected_brief_revision THEN
    RAISE EXCEPTION 'STALE_BRIEF_REVISION';
  END IF;
  IF p_expected_claim_session_id IS NOT NULL
     AND COALESCE(v_task.claim_session_id, '') <> p_expected_claim_session_id THEN
    RAISE EXCEPTION 'LEASE_OWNERSHIP_LOST';
  END IF;

  -- Lock authoritative report row FOR UPDATE
  SELECT * INTO v_rep
  FROM public.reports
  WHERE id = p_report_id
    AND task_id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:report_missing';
  END IF;
  IF v_rep.attempt_number <> p_expected_attempt THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:report_attempt_mismatch';
  END IF;
  IF COALESCE(v_rep.completion_status, '') <> 'READY_FOR_REVIEW' THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:report_status_mismatch';
  END IF;
  IF p_expected_source_fingerprint IS NOT NULL
     AND v_rep.source_fingerprint IS NOT NULL
     AND v_rep.source_fingerprint <> p_expected_source_fingerprint THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:source_fingerprint_mismatch';
  END IF;

  -- Prevent duplicate simultaneous reviewer completion on the same report
  IF EXISTS (
    SELECT 1 FROM public.reviews
    WHERE report_id = p_report_id
      AND project_id = p_project_id
  ) THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:duplicate_review';
  END IF;

  INSERT INTO public.reviews (
    review_key,
    project_id,
    owner_id,
    task_id,
    report_id,
    reviewed_by_role,
    idempotency_key,
    review_summary,
    requested_corrections,
    review_decision
  ) VALUES (
    p_review_key,
    p_project_id,
    v_uid,
    p_task_id,
    p_report_id,
    'chatgpt',
    p_idempotency_key,
    p_review_summary,
    COALESCE(p_requested_corrections, '[]'::jsonb),
    p_review_decision
  )
  RETURNING id INTO v_review_id;

  UPDATE public.tasks
  SET status = p_next_task_status,
      version = COALESCE(version, 1) + 1,
      updated_at = now()
  WHERE id = p_task_id
    AND project_id = p_project_id
    AND owner_id = v_uid
    AND version = p_expected_task_version;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:task_update_conflict';
  END IF;

  v_debit_res := private.debit_devbridge_credits(
    v_uid,
    p_project_id,
    p_task_id,
    300,
    v_debit_key,
    'codex_exec',
    'codex_subscription',
    COALESCE(p_provider_input_tokens, 0),
    COALESCE(p_provider_cached_tokens, 0),
    COALESCE(p_provider_output_tokens, 0)
  );

  RETURN jsonb_build_object(
    'ok', true,
    'idempotentReplay', false,
    'reviewId', v_review_id,
    'nextTaskStatus', p_next_task_status,
    'newTaskVersion', p_expected_task_version + 1,
    'debit', v_debit_res
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.commit_task_review_tx(
  uuid, uuid, uuid, integer, text, integer, integer, text, text, text, text, text, jsonb, text, text, text, integer, integer, integer
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.commit_task_review_tx(
  uuid, uuid, uuid, integer, text, integer, integer, text, text, text, text, text, jsonb, text, text, text, integer, integer, integer
) TO authenticated;

