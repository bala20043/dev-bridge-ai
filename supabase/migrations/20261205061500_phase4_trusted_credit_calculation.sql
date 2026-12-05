-- Enforce server-side trusted credit calculation, canonical per-artifact idempotency keys
-- (preventing duplicate debits per plan/report/review), and non-negative usage bounds.

CREATE OR REPLACE FUNCTION public.debit_project_credits_safe(
  p_project_id uuid,
  p_task_id uuid,
  p_credits bigint,
  p_idempotency_key text,
  p_source text DEFAULT 'codex_exec'::text,
  p_provider_name text DEFAULT 'codex_subscription'::text,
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
  v_proj_status text;
  v_in integer := COALESCE(p_provider_input_tokens, 0);
  v_cached integer := COALESCE(p_provider_cached_tokens, 0);
  v_out integer := COALESCE(p_provider_output_tokens, 0);
  v_token_floor bigint;
  v_trusted_credits bigint;
  v_key text := trim(COALESCE(p_idempotency_key, ''));
  v_parts text[];
  v_ref_uuid uuid;
  v_attempt integer;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  IF p_credits IS NULL OR p_credits <= 0 OR v_in < 0 OR v_cached < 0 OR v_out < 0 THEN
    RAISE EXCEPTION 'INVALID_USAGE_OR_CREDITS';
  END IF;

  IF v_cached > v_in THEN
    RAISE EXCEPTION 'INVALID_CACHED_TOKENS';
  END IF;

  SELECT status INTO v_proj_status
  FROM public.projects
  WHERE id = p_project_id
    AND owner_id = v_uid;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND_OR_FORBIDDEN';
  END IF;

  IF v_proj_status NOT IN ('RUNNING', 'COMPLETED') THEN
    RAISE EXCEPTION 'PROJECT_NOT_ACTIVE_FOR_DEBIT';
  END IF;

  IF p_task_id IS NULL THEN
    -- Canonical key: debit:plan:<planning_request_uuid>
    IF p_source <> 'codex_exec' OR v_key !~ '^debit:plan:[0-9a-fA-F-]{36}$' THEN
      RAISE EXCEPTION 'INVALID_PLAN_DEBIT_KEY_OR_SOURCE';
    END IF;
    v_ref_uuid := substring(v_key from '^debit:plan:([0-9a-fA-F-]{36})$')::uuid;
    v_key := 'debit:plan:' || v_ref_uuid::text;

    IF NOT EXISTS (
      SELECT 1 FROM public.planning_requests
      WHERE id = v_ref_uuid
        AND project_id = p_project_id
        AND owner_id = v_uid
        AND status = 'COMPLETED'
    ) OR NOT EXISTS (
      SELECT 1 FROM public.plans
      WHERE project_id = p_project_id AND owner_id = v_uid
    ) THEN
      RAISE EXCEPTION 'PLAN_EVIDENCE_REQUIRED';
    END IF;
  ELSE
    IF NOT EXISTS (
      SELECT 1 FROM public.tasks
      WHERE id = p_task_id AND project_id = p_project_id AND owner_id = v_uid
    ) THEN
      RAISE EXCEPTION 'TASK_NOT_FOUND_OR_FORBIDDEN';
    END IF;

    IF p_source = 'antigravity_run' THEN
      -- Canonical key: debit:work:<task_uuid>:<attempt_number>
      IF v_key !~ '^debit:work:[0-9a-fA-F-]{36}:[0-9]+$' THEN
        RAISE EXCEPTION 'INVALID_WORKER_DEBIT_KEY';
      END IF;
      v_parts := string_to_array(v_key, ':');
      v_ref_uuid := v_parts[3]::uuid;
      v_attempt := v_parts[4]::integer;
      IF v_ref_uuid <> p_task_id OR v_attempt < 1 THEN
        RAISE EXCEPTION 'WORKER_DEBIT_KEY_MISMATCH';
      END IF;
      v_key := 'debit:work:' || v_ref_uuid::text || ':' || v_attempt::text;

      IF NOT EXISTS (
        SELECT 1 FROM public.reports
        WHERE task_id = p_task_id
          AND project_id = p_project_id
          AND owner_id = v_uid
          AND attempt_number = v_attempt
      ) THEN
        RAISE EXCEPTION 'REPORT_EVIDENCE_REQUIRED';
      END IF;
    ELSIF p_source = 'codex_exec' THEN
      -- Canonical key: debit:rev:<task_uuid>:<attempt_number>
      IF v_key !~ '^debit:rev:[0-9a-fA-F-]{36}:[0-9]+$' THEN
        RAISE EXCEPTION 'INVALID_REVIEW_DEBIT_KEY';
      END IF;
      v_parts := string_to_array(v_key, ':');
      v_ref_uuid := v_parts[3]::uuid;
      v_attempt := v_parts[4]::integer;
      IF v_ref_uuid <> p_task_id OR v_attempt < 1 THEN
        RAISE EXCEPTION 'REVIEW_DEBIT_KEY_MISMATCH';
      END IF;
      v_key := 'debit:rev:' || v_ref_uuid::text || ':' || v_attempt::text;

      IF NOT EXISTS (
        SELECT 1
        FROM public.reviews rev
        JOIN public.reports rep ON rep.id = rev.report_id
        WHERE rev.task_id = p_task_id
          AND rev.project_id = p_project_id
          AND rev.owner_id = v_uid
          AND rep.attempt_number = v_attempt
      ) THEN
        RAISE EXCEPTION 'REVIEW_EVIDENCE_REQUIRED';
      END IF;
    ELSE
      RAISE EXCEPTION 'INVALID_DEBIT_SOURCE';
    END IF;
  END IF;

  v_token_floor := GREATEST(100::bigint, ROUND((v_in + v_out)::numeric / 10.0)::bigint);
  v_trusted_credits := GREATEST(p_credits, v_token_floor);

  RETURN private.debit_devbridge_credits(
    v_uid,
    p_project_id,
    p_task_id,
    v_trusted_credits,
    v_key,
    p_source,
    p_provider_name,
    v_in,
    v_cached,
    v_out
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.debit_project_credits_safe(uuid, uuid, bigint, text, text, text, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.debit_project_credits_safe(uuid, uuid, bigint, text, text, text, integer, integer, integer) TO authenticated;
