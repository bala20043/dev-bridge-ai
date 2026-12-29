-- Protect plan billing bindings and brief revisions against reassignment, silent detachment,
-- or deletion of billed planning evidence.
-- Preserves:
--   1. Historical unlinked plan rows and canonical debit:plan:<uuid> idempotency keys
--   2. Legitimate replanning for new brief revisions (distinct plan row per request)
--   3. One-time backfill of NULL planning_request_id ONLY when matching an already-billed key
--      or when no unlinked planning debit has consumed the project's unlinked plan slot
--   4. Clean cascading deletion when an entire project is removed
--   5. Existing RLS, ownership checks, server-controlled stage charges, and rollback compatibility

-- 1. Replace ON DELETE SET NULL FK with ON DELETE NO ACTION so planning_requests deletion
--    can never silently detach a plan from its billing binding (while project CASCADE still works).
ALTER TABLE public.plans
  DROP CONSTRAINT IF EXISTS plans_planning_request_project_fk;

ALTER TABLE public.plans
  ADD CONSTRAINT plans_planning_request_project_fk
  FOREIGN KEY (planning_request_id, project_id)
  REFERENCES public.planning_requests(id, project_id)
  ON DELETE NO ACTION;

-- 2. Make plans.planning_request_id (once bound) and plans.brief_revision immutable.
--    Also prevent binding a historical unlinked plan to a NEW request once unlinked debits exist.
CREATE OR REPLACE FUNCTION private.enforce_plan_billing_binding_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_is_existing_billed_backfill boolean := false;
  v_unlinked_billed_debits integer := 0;
BEGIN
  IF NEW.brief_revision IS DISTINCT FROM OLD.brief_revision THEN
    RAISE EXCEPTION 'PLAN_BRIEF_REVISION_IMMUTABLE';
  END IF;

  IF NEW.planning_request_id IS DISTINCT FROM OLD.planning_request_id THEN
    -- Once linked, planning_request_id can never be reassigned or detached to NULL
    IF OLD.planning_request_id IS NOT NULL THEN
      RAISE EXCEPTION 'PLAN_REQUEST_BINDING_IMMUTABLE';
    END IF;

    -- OLD.planning_request_id IS NULL and NEW.planning_request_id IS NOT NULL:
    -- Allow one-time backfill ONLY if it attaches to its own already-billed ledger key
    -- OR if no unlinked planning debit has already consumed an unlinked plan slot.
    SELECT EXISTS (
      SELECT 1
      FROM public.token_ledger tl
      WHERE tl.user_id = OLD.owner_id
        AND tl.project_id = OLD.project_id
        AND tl.source = 'codex_exec'
        AND tl.delta_tokens < 0
        AND lower(tl.idempotency_key) = 'debit:plan:' || lower(NEW.planning_request_id::text)
    ) INTO v_is_existing_billed_backfill;

    IF NOT v_is_existing_billed_backfill THEN
      SELECT COUNT(*)::integer INTO v_unlinked_billed_debits
      FROM public.token_ledger tl
      WHERE tl.user_id = OLD.owner_id
        AND tl.project_id = OLD.project_id
        AND tl.source = 'codex_exec'
        AND tl.delta_tokens < 0
        AND lower(tl.idempotency_key) ~ '^debit:plan:[0-9a-f-]{36}$'
        AND NOT EXISTS (
          SELECT 1
          FROM public.plans p
          WHERE p.project_id = OLD.project_id
            AND p.owner_id = OLD.owner_id
            AND p.planning_request_id = substring(lower(tl.idempotency_key) from '^debit:plan:([0-9a-f-]{36})$')::uuid
        );

      IF v_unlinked_billed_debits > 0 THEN
        RAISE EXCEPTION 'PLAN_REQUEST_BINDING_IMMUTABLE';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.enforce_plan_billing_binding_immutable() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_plans_billing_binding_immutable ON public.plans;
CREATE TRIGGER trg_plans_billing_binding_immutable
  BEFORE UPDATE ON public.plans
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_plan_billing_binding_immutable();

-- 3. Prevent standalone deletion of billed plans (allow cascading deletion when project is deleted).
CREATE OR REPLACE FUNCTION private.prevent_billed_plan_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_total_plans integer := 0;
  v_total_billed_debits integer := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.projects WHERE id = OLD.project_id) THEN
    RETURN OLD;
  END IF;

  IF OLD.planning_request_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.token_ledger tl
    WHERE tl.user_id = OLD.owner_id
      AND tl.project_id = OLD.project_id
      AND tl.source = 'codex_exec'
      AND tl.delta_tokens < 0
      AND lower(tl.idempotency_key) = 'debit:plan:' || lower(OLD.planning_request_id::text)
  ) THEN
    RAISE EXCEPTION 'BILLED_PLAN_IMMUTABLE';
  END IF;

  SELECT COUNT(*)::integer INTO v_total_plans
  FROM public.plans
  WHERE project_id = OLD.project_id
    AND owner_id = OLD.owner_id;

  SELECT COUNT(*)::integer INTO v_total_billed_debits
  FROM public.token_ledger tl
  WHERE tl.user_id = OLD.owner_id
    AND tl.project_id = OLD.project_id
    AND tl.source = 'codex_exec'
    AND tl.delta_tokens < 0
    AND lower(tl.idempotency_key) ~ '^debit:plan:[0-9a-f-]{36}$';

  IF v_total_billed_debits >= v_total_plans THEN
    RAISE EXCEPTION 'BILLED_PLAN_IMMUTABLE';
  END IF;

  RETURN OLD;
END;
$function$;

REVOKE ALL ON FUNCTION private.prevent_billed_plan_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_plans_prevent_billed_delete ON public.plans;
CREATE TRIGGER trg_plans_prevent_billed_delete
  BEFORE DELETE ON public.plans
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_billed_plan_delete();

-- 4. Prevent standalone deletion of planning requests bound to a plan or ledger debit.
CREATE OR REPLACE FUNCTION private.prevent_bound_planning_request_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.projects WHERE id = OLD.project_id) THEN
    RETURN OLD;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.plans p
    WHERE p.project_id = OLD.project_id
      AND p.planning_request_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'PLANNING_REQUEST_BOUND_TO_PLAN';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.token_ledger tl
    WHERE tl.user_id = OLD.owner_id
      AND tl.project_id = OLD.project_id
      AND tl.source = 'codex_exec'
      AND tl.delta_tokens < 0
      AND lower(tl.idempotency_key) = 'debit:plan:' || lower(OLD.id::text)
  ) THEN
    RAISE EXCEPTION 'BILLED_PLANNING_REQUEST_IMMUTABLE';
  END IF;

  RETURN OLD;
END;
$function$;

REVOKE ALL ON FUNCTION private.prevent_bound_planning_request_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_planning_requests_prevent_bound_delete ON public.planning_requests;
CREATE TRIGGER trg_planning_requests_prevent_bound_delete
  BEFORE DELETE ON public.planning_requests
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_bound_planning_request_delete();

-- 5. Defense-in-depth in debit_project_credits_safe: never allow total billed plan debits
--    on a project to exceed total actual public.plans rows (in addition to unlinked slot check).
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
  v_total_billed_plan_debits integer;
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

      -- Global invariant: billed planning debits can never exceed actual generated plans
      SELECT COUNT(*)::integer INTO v_total_billed_plan_debits
      FROM public.token_ledger tl
      WHERE tl.user_id = v_uid
        AND tl.project_id = p_project_id
        AND tl.source = 'codex_exec'
        AND tl.delta_tokens < 0
        AND lower(tl.idempotency_key) ~ '^debit:plan:[0-9a-f-]{36}$';

      IF v_total_billed_plan_debits >= v_plan_count THEN
        RAISE EXCEPTION 'DUPLICATE_PLAN_DEBIT_BLOCKED';
      END IF;

      SELECT EXISTS (
        SELECT 1
        FROM public.plans
        WHERE project_id = p_project_id
          AND owner_id = v_uid
          AND planning_request_id = v_ref_uuid
      ) INTO v_is_linked;

      -- Unlinked requests cannot consume slots reserved for explicitly linked plans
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

