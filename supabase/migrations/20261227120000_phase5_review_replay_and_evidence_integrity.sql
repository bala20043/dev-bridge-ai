-- Forward migration: Harden public.commit_task_review_tx for replay billing integrity,
-- concurrent first-submission serialization, strict decision/status pairs, and
-- in-transaction authoritative report evidence validation for ACCEPTED reviews.
-- Preserves the existing 19-argument RPC signature, SECURITY DEFINER, grants, and RLS.

CREATE OR REPLACE FUNCTION private.validate_review_report_evidence(
  p_task_id uuid,
  p_attempt_number integer,
  p_brief_revision integer,
  p_brief_hash text,
  p_source_fingerprint text,
  p_required_requirement_ids jsonb,
  p_evidence jsonb
)
RETURNS void
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO ''
AS $function$
DECLARE
  v_checks jsonb;
  v_req_count integer := 0;
  v_elem jsonb;
  v_req_id text;
  v_status text;
  v_passed jsonb;
  v_seen_ids text[] := ARRAY[]::text[];
  v_required_id text;
  v_elem_task text;
  v_elem_attempt integer;
  v_elem_brief_rev integer;
  v_elem_brief_hash text;
  v_elem_fp text;
BEGIN
  IF p_required_requirement_ids IS NOT NULL AND jsonb_typeof(p_required_requirement_ids) = 'array' THEN
    v_req_count := jsonb_array_length(p_required_requirement_ids);
  END IF;

  IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' THEN
    IF v_req_count > 0 THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:missing_evidence_object';
    END IF;
    RETURN;
  END IF;

  v_checks := p_evidence->'requirementChecks';

  IF v_checks IS NULL OR jsonb_typeof(v_checks) <> 'array' THEN
    IF v_req_count > 0 THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:missing_requirement_checks';
    END IF;
    RETURN;
  END IF;

  IF jsonb_array_length(v_checks) = 0 THEN
    IF v_req_count > 0 THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:empty_requirement_checks';
    END IF;
    RETURN;
  END IF;

  FOR v_elem IN SELECT value FROM jsonb_array_elements(v_checks)
  LOOP
    IF jsonb_typeof(v_elem) <> 'object' THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:malformed_check_item';
    END IF;

    v_req_id := NULLIF(trim(COALESCE(v_elem->>'requirementId', '')), '');
    IF v_req_id IS NULL THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:missing_requirement_id';
    END IF;

    IF v_req_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:duplicate_requirement_id=%', v_req_id;
    END IF;
    v_seen_ids := array_append(v_seen_ids, v_req_id);

    -- Check requirement ID belongs to task's assigned requirement_ids when specified
    IF v_req_count > 0 THEN
      IF NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(p_required_requirement_ids) AS r(id)
        WHERE trim(r.id) = v_req_id
      ) THEN
        RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:unrelated_requirement_id=%', v_req_id;
      END IF;
    END IF;

    -- Validate identity bindings whenever present on the check record
    v_elem_task := NULLIF(lower(trim(COALESCE(v_elem->>'taskId', ''))), '');
    IF v_elem_task IS NOT NULL AND v_elem_task <> lower(p_task_id::text) THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:task_id_mismatch=%', v_req_id;
    END IF;

    IF v_elem ? 'attemptNumber' AND jsonb_typeof(v_elem->'attemptNumber') = 'number' THEN
      v_elem_attempt := (v_elem->>'attemptNumber')::integer;
      IF v_elem_attempt <> p_attempt_number THEN
        RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:attempt_mismatch=%', v_req_id;
      END IF;
    END IF;

    IF v_elem ? 'briefRevision' AND jsonb_typeof(v_elem->'briefRevision') = 'number' THEN
      v_elem_brief_rev := (v_elem->>'briefRevision')::integer;
      IF v_elem_brief_rev <> p_brief_revision THEN
        RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:brief_revision_mismatch=%', v_req_id;
      END IF;
    END IF;

    v_elem_brief_hash := NULLIF(lower(trim(COALESCE(v_elem->>'briefHash', ''))), '');
    IF v_elem_brief_hash IS NOT NULL AND v_elem_brief_hash <> lower(trim(p_brief_hash)) THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:brief_hash_mismatch=%', v_req_id;
    END IF;

    v_elem_fp := NULLIF(trim(COALESCE(v_elem->>'sourceFingerprint', '')), '');
    IF v_elem_fp IS NOT NULL AND p_source_fingerprint IS NOT NULL AND v_elem_fp <> p_source_fingerprint THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:source_fingerprint_mismatch=%', v_req_id;
    END IF;

    -- Canonical PASS validation without permissive defaults
    v_status := NULLIF(upper(trim(COALESCE(v_elem->>'status', ''))), '');
    v_passed := v_elem->'passed';

    IF v_passed IS NOT NULL AND jsonb_typeof(v_passed) <> 'null' THEN
      IF jsonb_typeof(v_passed) <> 'boolean' THEN
        RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:invalid_passed_type=%', v_req_id;
      END IF;
      IF (v_passed::boolean) IS FALSE THEN
        RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:check_failed=%', v_req_id;
      END IF;
    END IF;

    IF v_status IS NOT NULL AND v_status <> 'PASS' THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:check_status_not_pass=%:%', v_req_id, v_status;
    END IF;

    IF v_status IS NULL AND (v_passed IS NULL OR jsonb_typeof(v_passed) <> 'boolean') THEN
      RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:missing_pass_result=%', v_req_id;
    END IF;
  END LOOP;

  -- Require complete coverage of every assigned requirement ID
  IF v_req_count > 0 THEN
    FOR v_required_id IN
      SELECT trim(value) FROM jsonb_array_elements_text(p_required_requirement_ids)
    LOOP
      IF v_required_id = '' THEN
        CONTINUE;
      END IF;
      IF NOT (v_required_id = ANY(v_seen_ids)) THEN
        RAISE EXCEPTION 'INVALID_REVIEW_EVIDENCE:missing_required_id=%', v_required_id;
      END IF;
    END LOOP;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION private.validate_review_report_evidence(
  uuid, integer, integer, text, text, jsonb, jsonb
) FROM PUBLIC, anon, authenticated;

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
  v_ledger public.token_ledger%ROWTYPE;
  v_ledger_count integer := 0;
  v_top_hash text;
  v_nested_hash text;
  v_auth_hash text;
  v_expected_hash text := lower(trim(COALESCE(p_expected_brief_hash, '')));
  v_canonical_debit_key text;
  v_review_id uuid;
  v_debit_res jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  IF p_project_id IS NULL
     OR p_task_id IS NULL
     OR p_report_id IS NULL
     OR NULLIF(trim(COALESCE(p_review_key, '')), '') IS NULL
     OR NULLIF(trim(COALESCE(p_idempotency_key, '')), '') IS NULL
     OR p_review_summary IS NULL THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT:missing_required_input';
  END IF;

  IF p_review_decision IS NULL OR p_review_decision NOT IN ('ACCEPTED', 'CHANGES_REQUIRED', 'REJECTED') THEN
    RAISE EXCEPTION 'INVALID_REVIEW_DECISION';
  END IF;

  IF p_next_task_status IS NULL OR p_next_task_status NOT IN ('COMPLETED', 'READY', 'BLOCKED') THEN
    RAISE EXCEPTION 'INVALID_NEXT_TASK_STATUS';
  END IF;

  -- Enforce legal decision/status pairs server-side
  IF (p_review_decision = 'ACCEPTED' AND p_next_task_status <> 'COMPLETED')
     OR (p_review_decision = 'CHANGES_REQUIRED' AND p_next_task_status NOT IN ('READY', 'BLOCKED'))
     OR (p_review_decision = 'REJECTED' AND p_next_task_status <> 'BLOCKED') THEN
    RAISE EXCEPTION 'INVALID_REVIEW_DECISION_STATUS:%:%', p_review_decision, p_next_task_status;
  END IF;

  IF v_expected_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_BRIEF_HASH';
  END IF;

  IF p_expected_brief_revision IS NULL OR p_expected_brief_revision < 1
     OR p_expected_attempt IS NULL OR p_expected_attempt < 1
     OR p_expected_task_version IS NULL OR p_expected_task_version < 1 THEN
    RAISE EXCEPTION 'STALE_REVIEW_CONTEXT';
  END IF;

  -- Serialize concurrent submissions for the same (project, task, report)
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      lower(p_project_id::text) || ':' || lower(p_task_id::text) || ':' || lower(p_report_id::text),
      0
    )
  );

  -- Idempotent replay check BEFORE locking/rejecting state changes (handles lost commit reply).
  -- Never calls private.debit_devbridge_credits on replay; reads and verifies the single
  -- existing signed -300 ledger record bound to the authoritative report attempt.
  SELECT * INTO v_existing_rev
  FROM public.reviews
  WHERE project_id = p_project_id
    AND owner_id = v_uid
    AND idempotency_key = p_idempotency_key;

  IF FOUND THEN
    IF v_existing_rev.task_id <> p_task_id
       OR v_existing_rev.report_id <> p_report_id
       OR v_existing_rev.review_key <> p_review_key
       OR v_existing_rev.review_decision <> p_review_decision THEN
      RAISE EXCEPTION 'REVIEW_IDEMPOTENCY_CONFLICT';
    END IF;

    SELECT * INTO v_rep
    FROM public.reports
    WHERE id = v_existing_rev.report_id
      AND task_id = v_existing_rev.task_id
      AND project_id = v_existing_rev.project_id
      AND owner_id = v_uid;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'REVIEW_RECONCILIATION_ERROR:report_missing';
    END IF;

    IF v_rep.attempt_number <> p_expected_attempt THEN
      RAISE EXCEPTION 'REVIEW_IDEMPOTENCY_CONFLICT:attempt_mismatch';
    END IF;

    SELECT * INTO v_proj
    FROM public.projects
    WHERE id = p_project_id
      AND owner_id = v_uid;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'REVIEW_RECONCILIATION_ERROR:project_missing';
    END IF;

    IF COALESCE(v_proj.brief_revision, 1) <> p_expected_brief_revision THEN
      RAISE EXCEPTION 'REVIEW_IDEMPOTENCY_CONFLICT:brief_revision_mismatch';
    END IF;

    v_top_hash := NULLIF(lower(trim(COALESCE(v_proj.brief_hash, ''))), '');
    v_nested_hash := NULLIF(lower(trim(COALESCE(v_proj.brief_spec->>'hash', ''))), '');
    v_auth_hash := COALESCE(v_top_hash, v_nested_hash);
    IF v_auth_hash IS NULL OR v_auth_hash <> v_expected_hash THEN
      RAISE EXCEPTION 'REVIEW_IDEMPOTENCY_CONFLICT:brief_hash_mismatch';
    END IF;

    v_canonical_debit_key := 'debit:rev:' || lower(v_existing_rev.task_id::text) || ':' || v_rep.attempt_number::text;
    IF p_debit_idempotency_key IS NOT NULL
       AND lower(trim(p_debit_idempotency_key)) <> v_canonical_debit_key THEN
      RAISE EXCEPTION 'REVIEW_DEBIT_KEY_MISMATCH';
    END IF;

    SELECT COUNT(*)::integer INTO v_ledger_count
    FROM public.token_ledger
    WHERE user_id = v_uid
      AND project_id = p_project_id
      AND task_id = v_existing_rev.task_id
      AND idempotency_key = v_canonical_debit_key;

    IF v_ledger_count <> 1 THEN
      RAISE EXCEPTION 'REVIEW_RECONCILIATION_ERROR:ledger_count=%', v_ledger_count;
    END IF;

    SELECT * INTO v_ledger
    FROM public.token_ledger
    WHERE user_id = v_uid
      AND project_id = p_project_id
      AND task_id = v_existing_rev.task_id
      AND idempotency_key = v_canonical_debit_key;

    IF v_ledger.source <> 'codex_exec' OR v_ledger.delta_tokens <> -300 THEN
      RAISE EXCEPTION 'REVIEW_RECONCILIATION_ERROR:ledger_mismatch';
    END IF;

    RETURN jsonb_build_object(
      'ok', true,
      'idempotentReplay', true,
      'reviewId', v_existing_rev.id,
      'debit', jsonb_build_object(
        'ok', true,
        'idempotentReplay', true,
        'ledgerId', v_ledger.id,
        'deltaTokens', v_ledger.delta_tokens,
        'idempotencyKey', v_ledger.idempotency_key
      )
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

  -- Derive canonical debit key from locked authoritative report attempt
  v_canonical_debit_key := 'debit:rev:' || lower(v_task.id::text) || ':' || v_rep.attempt_number::text;
  IF p_debit_idempotency_key IS NOT NULL
     AND lower(trim(p_debit_idempotency_key)) <> v_canonical_debit_key THEN
    RAISE EXCEPTION 'REVIEW_DEBIT_KEY_MISMATCH';
  END IF;

  -- Recheck authoritative mandatory evidence inside the transaction before ACCEPTED
  IF p_review_decision = 'ACCEPTED' THEN
    PERFORM private.validate_review_report_evidence(
      v_task.id,
      v_rep.attempt_number,
      v_proj.brief_revision,
      v_auth_hash,
      COALESCE(p_expected_source_fingerprint, v_rep.source_fingerprint),
      v_task.requirement_ids,
      v_rep.evidence
    );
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
    v_canonical_debit_key,
    'codex_exec',
    'codex_subscription',
    COALESCE(p_provider_input_tokens, 0),
    COALESCE(p_provider_cached_tokens, 0),
    COALESCE(p_provider_output_tokens, 0)
  );

  IF v_debit_res IS NULL OR COALESCE((v_debit_res->>'ok')::boolean, false) IS FALSE THEN
    RAISE EXCEPTION 'REVIEW_DEBIT_REJECTED:%', COALESCE(v_debit_res->>'error', 'INSUFFICIENT_CREDITS');
  END IF;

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

