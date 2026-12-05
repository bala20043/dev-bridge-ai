-- Enforce server-side trusted credit calculation floor and source/idempotency consistency
-- in public.debit_project_credits_safe so clients cannot under-report credits.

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
  v_in integer := GREATEST(0, COALESCE(p_provider_input_tokens, 0));
  v_cached integer := GREATEST(0, COALESCE(p_provider_cached_tokens, 0));
  v_out integer := GREATEST(0, COALESCE(p_provider_output_tokens, 0));
  v_token_floor bigint;
  v_trusted_credits bigint;
  v_key text := trim(COALESCE(p_idempotency_key, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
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

  IF v_key !~ '^debit:(plan|work|rev):' THEN
    RAISE EXCEPTION 'INVALID_DEBIT_IDEMPOTENCY_KEY';
  END IF;

  IF p_task_id IS NULL THEN
    IF p_source <> 'codex_exec' OR v_key NOT LIKE 'debit:plan:%' THEN
      RAISE EXCEPTION 'INVALID_PLAN_DEBIT_SOURCE';
    END IF;
    IF NOT EXISTS (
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
      IF v_key NOT LIKE 'debit:work:%' THEN
        RAISE EXCEPTION 'INVALID_WORKER_DEBIT_KEY';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.reports
        WHERE task_id = p_task_id AND project_id = p_project_id AND owner_id = v_uid
      ) THEN
        RAISE EXCEPTION 'REPORT_EVIDENCE_REQUIRED';
      END IF;
    ELSIF p_source = 'codex_exec' THEN
      IF v_key NOT LIKE 'debit:rev:%' THEN
        RAISE EXCEPTION 'INVALID_REVIEW_DEBIT_KEY';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.reviews
        WHERE task_id = p_task_id AND project_id = p_project_id AND owner_id = v_uid
      ) THEN
        RAISE EXCEPTION 'REVIEW_EVIDENCE_REQUIRED';
      END IF;
    ELSE
      RAISE EXCEPTION 'INVALID_DEBIT_SOURCE';
    END IF;
  END IF;

  v_token_floor := GREATEST(100::bigint, ROUND((v_in + v_out)::numeric / 10.0)::bigint);
  v_trusted_credits := GREATEST(COALESCE(p_credits, 0), v_token_floor);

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

