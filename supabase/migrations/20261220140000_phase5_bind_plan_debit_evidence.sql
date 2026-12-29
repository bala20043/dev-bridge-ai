-- Bind billable planning credit debits to durable evidence of an actual generated plan.
-- Prevents duplicate planning requests (completed without generating a new plan) from
-- charging an extra 500 credits, while preserving:
--   1. Existing idempotency keys and historical ledger/plan records (all columns nullable or defaulted)
--   2. Legitimate replanning for new brief revisions (1:1 plan -> planning_request_id binding)
--   3. Server-controlled stage charges (plan=500, work=1500, review=300) and RLS ownership checks

-- Ensure composite FK target exists on planning_requests
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.planning_requests'::regclass
      AND contype = 'u'
      AND conname = 'planning_requests_id_project_id_key'
  ) THEN
    ALTER TABLE public.planning_requests
      ADD CONSTRAINT planning_requests_id_project_id_key UNIQUE (id, project_id);
  END IF;
END $$;

-- Additive, nullable link from each generated plan back to the planning request that produced it
ALTER TABLE public.plans
  ADD COLUMN IF NOT EXISTS planning_request_id uuid,
  ADD COLUMN IF NOT EXISTS brief_revision integer NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.plans'::regclass
      AND conname = 'plans_brief_revision_positive_chk'
  ) THEN
    ALTER TABLE public.plans
      ADD CONSTRAINT plans_brief_revision_positive_chk CHECK (brief_revision > 0);
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.plans'::regclass
      AND conname = 'plans_planning_request_project_fk'
  ) THEN
    ALTER TABLE public.plans
      ADD CONSTRAINT plans_planning_request_project_fk
      FOREIGN KEY (planning_request_id, project_id)
      REFERENCES public.planning_requests(id, project_id)
      ON DELETE SET NULL (planning_request_id);
  END IF;
END $$;

-- At most one plan row can be linked to the same planning request inside a project
CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_unique_planning_request
  ON public.plans (project_id, planning_request_id)
  WHERE planning_request_id IS NOT NULL;

-- Covering lookup index for plan revision / owner checks
CREATE INDEX IF NOT EXISTS idx_plans_project_owner_rev
  ON public.plans (project_id, owner_id, brief_revision);

-- Replace debit_project_credits_safe with serialized, plan-evidence-bound validation for v_stage = 'plan'
CREATE OR REPLACE FUNCTION public.debit_project_credits_safe(
  p_project_id uuid,
  p_task_id uuid,
  p_stage text,
  p_idempotency_key text,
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
  v_stage text := lower(trim(COALESCE(p_stage, '')));
  v_in integer := COALESCE(p_provider_input_tokens, 0);
  v_cached integer := COALESCE(p_provider_cached_tokens, 0);
  v_out integer := COALESCE(p_provider_output_tokens, 0);
  v_stage_charge bigint;
  v_source text;
  v_provider text;
  v_key text := trim(COALESCE(p_idempotency_key, ''));
  v_parts text[];
  v_ref_uuid uuid;
  v_attempt integer;
  v_plan_count integer;
  v_is_linked boolean;
  v_unlinked_plans integer;
  v_unlinked_billed_debits integer;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  IF v_in < 0 OR v_cached < 0 OR v_out < 0 THEN
    RAISE EXCEPTION 'INVALID_USAGE_TELEMETRY';
  END IF;

  IF v_cached > v_in THEN
    RAISE EXCEPTION 'INVALID_CACHED_TOKENS';
  END IF;

  -- Lock project row to serialize concurrent stage debits and prevent duplicate plan slot races
  SELECT status INTO v_proj_status
  FROM public.projects
  WHERE id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND_OR_FORBIDDEN';
  END IF;

  IF v_proj_status NOT IN ('RUNNING', 'COMPLETED') THEN
    RAISE EXCEPTION 'PROJECT_NOT_ACTIVE_FOR_DEBIT';
  END IF;

  IF v_stage = 'plan' THEN
    IF p_task_id IS NOT NULL OR v_key !~ '^debit:plan:[0-9a-fA-F-]{36}$' THEN
      RAISE EXCEPTION 'INVALID_PLAN_DEBIT_KEY_OR_TASK';
    END IF;
    v_ref_uuid := substring(v_key from '^debit:plan:([0-9a-fA-F-]{36})$')::uuid;
    v_key := 'debit:plan:' || lower(v_ref_uuid::text);

    -- Preserve idempotent replay for already-recorded historical or retry keys
    IF NOT EXISTS (
      SELECT 1
      FROM public.token_ledger
      WHERE user_id = v_uid
        AND project_id = p_project_id
        AND idempotency_key = v_key
    ) THEN
      IF NOT EXISTS (
        SELECT 1 FROM public.planning_requests
        WHERE id = v_ref_uuid
          AND project_id = p_project_id
          AND owner_id = v_uid
          AND status = 'COMPLETED'
      ) THEN
        RAISE EXCEPTION 'PLAN_EVIDENCE_REQUIRED';
      END IF;

      SELECT COUNT(*)::integer INTO v_plan_count
      FROM public.plans
      WHERE project_id = p_project_id
        AND owner_id = v_uid;

      IF v_plan_count = 0 THEN
        RAISE EXCEPTION 'PLAN_EVIDENCE_REQUIRED';
      END IF;

      -- Check if this planning request is explicitly bound 1:1 to a generated plan row
      SELECT EXISTS (
        SELECT 1
        FROM public.plans
        WHERE project_id = p_project_id
          AND owner_id = v_uid
          AND planning_request_id = v_ref_uuid
      ) INTO v_is_linked;

      -- If not explicitly linked (historical or duplicate request), never allow more unlinked
      -- planning debits than actual unlinked plan rows for this project.
      IF NOT v_is_linked THEN
        SELECT COUNT(*)::integer INTO v_unlinked_plans
        FROM public.plans
        WHERE project_id = p_project_id
          AND owner_id = v_uid
          AND planning_request_id IS NULL;

        SELECT COUNT(*)::integer INTO v_unlinked_billed_debits
        FROM public.token_ledger tl
        WHERE tl.user_id = v_uid
          AND tl.project_id = p_project_id
          AND tl.source = 'codex_exec'
          AND tl.delta_tokens < 0
          AND lower(tl.idempotency_key) ~ '^debit:plan:[0-9a-f-]{36}$'
          AND NOT EXISTS (
            SELECT 1
            FROM public.plans p
            WHERE p.project_id = p_project_id
              AND p.owner_id = v_uid
              AND p.planning_request_id = substring(lower(tl.idempotency_key) from '^debit:plan:([0-9a-f-]{36})$')::uuid
          );

        IF v_unlinked_billed_debits >= v_unlinked_plans THEN
          RAISE EXCEPTION 'DUPLICATE_PLAN_DEBIT_BLOCKED';
        END IF;
      END IF;
    END IF;

    v_stage_charge := 500;
    v_source := 'codex_exec';
    v_provider := 'codex_subscription';

  ELSIF v_stage = 'work' THEN
    IF p_task_id IS NULL OR v_key !~ '^debit:work:[0-9a-fA-F-]{36}:[0-9]+$' THEN
      RAISE EXCEPTION 'INVALID_WORKER_DEBIT_KEY';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.tasks
      WHERE id = p_task_id AND project_id = p_project_id AND owner_id = v_uid
    ) THEN
      RAISE EXCEPTION 'TASK_NOT_FOUND_OR_FORBIDDEN';
    END IF;

    v_parts := string_to_array(v_key, ':');
    v_ref_uuid := v_parts[3]::uuid;
    v_attempt := v_parts[4]::integer;
    IF v_ref_uuid <> p_task_id OR v_attempt < 1 THEN
      RAISE EXCEPTION 'WORKER_DEBIT_KEY_MISMATCH';
    END IF;
    v_key := 'debit:work:' || lower(v_ref_uuid::text) || ':' || v_attempt::text;

    IF NOT EXISTS (
      SELECT 1 FROM public.reports
      WHERE task_id = p_task_id
        AND project_id = p_project_id
        AND owner_id = v_uid
        AND attempt_number = v_attempt
    ) THEN
      RAISE EXCEPTION 'REPORT_EVIDENCE_REQUIRED';
    END IF;

    v_stage_charge := 1500;
    v_source := 'antigravity_run';
    v_provider := 'antigravity_ide';

  ELSIF v_stage = 'review' THEN
    IF p_task_id IS NULL OR v_key !~ '^debit:rev:[0-9a-fA-F-]{36}:[0-9]+$' THEN
      RAISE EXCEPTION 'INVALID_REVIEW_DEBIT_KEY';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.tasks
      WHERE id = p_task_id AND project_id = p_project_id AND owner_id = v_uid
    ) THEN
      RAISE EXCEPTION 'TASK_NOT_FOUND_OR_FORBIDDEN';
    END IF;

    v_parts := string_to_array(v_key, ':');
    v_ref_uuid := v_parts[3]::uuid;
    v_attempt := v_parts[4]::integer;
    IF v_ref_uuid <> p_task_id OR v_attempt < 1 THEN
      RAISE EXCEPTION 'REVIEW_DEBIT_KEY_MISMATCH';
    END IF;
    v_key := 'debit:rev:' || lower(v_ref_uuid::text) || ':' || v_attempt::text;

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

    v_stage_charge := 300;
    v_source := 'codex_exec';
    v_provider := 'codex_subscription';

  ELSE
    RAISE EXCEPTION 'INVALID_DEBIT_STAGE';
  END IF;

  RETURN private.debit_devbridge_credits(
    v_uid,
    p_project_id,
    p_task_id,
    v_stage_charge,
    v_key,
    v_source,
    v_provider,
    v_in,
    v_cached,
    v_out
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.debit_project_credits_safe(uuid, uuid, text, text, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.debit_project_credits_safe(uuid, uuid, text, text, integer, integer, integer) TO authenticated;

