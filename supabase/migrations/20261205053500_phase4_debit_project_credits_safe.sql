-- Trusted authenticated wrapper for private.debit_devbridge_credits
-- Derives user_id from auth.uid(), verifies project/task ownership and persisted work evidence,
-- and delegates atomic wallet + ledger debit to private.debit_devbridge_credits.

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

  IF p_task_id IS NULL THEN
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
      IF NOT EXISTS (
        SELECT 1 FROM public.reports
        WHERE task_id = p_task_id AND project_id = p_project_id AND owner_id = v_uid
      ) THEN
        RAISE EXCEPTION 'REPORT_EVIDENCE_REQUIRED';
      END IF;
    ELSIF p_idempotency_key LIKE 'debit:rev:%' THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.reviews
        WHERE task_id = p_task_id AND project_id = p_project_id AND owner_id = v_uid
      ) THEN
        RAISE EXCEPTION 'REVIEW_EVIDENCE_REQUIRED';
      END IF;
    END IF;
  END IF;

  RETURN private.debit_devbridge_credits(
    v_uid,
    p_project_id,
    p_task_id,
    p_credits,
    p_idempotency_key,
    p_source,
    p_provider_name,
    p_provider_input_tokens,
    p_provider_cached_tokens,
    p_provider_output_tokens
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.debit_project_credits_safe(uuid, uuid, bigint, text, text, text, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.debit_project_credits_safe(uuid, uuid, bigint, text, text, text, integer, integer, integer) TO authenticated;

