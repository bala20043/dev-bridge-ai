-- Phase 5 additive migration: Preserve full project brief, record requirement evidence,
-- enforce server-authoritative completion verification gate, and track server clock expiry.
-- Additive and backwards-compatible with legacy Phase 1-4 projects (brief_spec version < 2).

ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS brief_spec jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS brief_hash text,
  ADD COLUMN IF NOT EXISTS brief_revision integer NOT NULL DEFAULT 1 CHECK (brief_revision > 0),
  ADD COLUMN IF NOT EXISTS project_types jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS preferred_languages text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS additional_instructions text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS verification_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS last_heartbeat_at timestamptz,
  ADD COLUMN IF NOT EXISTS project_expires_at timestamptz;

ALTER TABLE public.tasks
  ADD COLUMN IF NOT EXISTS requirement_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS verification_method text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS artifacts jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS target_files jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS depends_on jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS brief_revision integer NOT NULL DEFAULT 1;

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS verification_run_id text,
  ADD COLUMN IF NOT EXISTS source_fingerprint text;

-- Pure server-time computation of effective elapsed seconds without mutating stored rows
CREATE OR REPLACE FUNCTION public.compute_project_effective_elapsed_seconds(
  p_status text,
  p_elapsed_seconds bigint,
  p_last_started_at timestamptz,
  p_at timestamptz DEFAULT now()
)
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN upper(COALESCE(p_status, '')) = 'RUNNING' AND p_last_started_at IS NOT NULL THEN
      GREATEST(0, COALESCE(p_elapsed_seconds, 0)) +
      GREATEST(0, floor(extract(epoch FROM (COALESCE(p_at, now()) - p_last_started_at)))::bigint)
    ELSE
      GREATEST(0, COALESCE(p_elapsed_seconds, 0))
  END;
$$;

REVOKE ALL ON FUNCTION public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz) TO authenticated;

-- Computes effective runtime status when offline/idle clients have not yet flushed PAUSED to DB
CREATE OR REPLACE FUNCTION public.compute_project_effective_status(
  p_status text,
  p_target_duration_minutes integer,
  p_elapsed_seconds bigint,
  p_last_started_at timestamptz,
  p_at timestamptz DEFAULT now()
)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN upper(COALESCE(p_status, '')) = 'RUNNING'
     AND COALESCE(p_target_duration_minutes, 0) > 0
     AND public.compute_project_effective_elapsed_seconds(
           p_status, p_elapsed_seconds, p_last_started_at, p_at
         ) >= (p_target_duration_minutes::bigint * 60)
    THEN 'PAUSED'
    ELSE upper(COALESCE(p_status, 'ACTIVE'))
  END;
$$;

REVOKE ALL ON FUNCTION public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz) TO authenticated;

-- Enforce ownership, credit-based Free creation, single-clock elapsed time, and Phase 5 COMPLETED verification gate
CREATE OR REPLACE FUNCTION private.enforce_project_limits_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_wallet public.token_wallets%ROWTYPE;
  v_ref text := trim(COALESCE(NEW.approved_workspace_ref, ''));
  v_allowed boolean := false;
  v_delta bigint := 0;
  v_brief_version integer := 1;
  v_total_mandatory integer := 0;
  v_verified_mandatory integer := 0;
  v_partial_cnt integer := 0;
  v_missing_cnt integer := 0;
  v_failed_cnt integer := 0;
  v_blocked_cnt integer := 0;
  v_unverified_cnt integer := 0;
  v_open_tasks integer := 0;
  v_total_tasks integer := 0;
BEGIN
  IF length(v_ref) < 2 OR v_ref LIKE '%..%' OR v_ref ~ '[\x00-\x1F]' THEN
    RAISE EXCEPTION 'INVALID_WORKSPACE_REF';
  END IF;
  NEW.approved_workspace_ref = v_ref;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      RAISE EXCEPTION 'PROJECT_OWNERSHIP_IMMUTABLE';
    END IF;

    IF (SELECT auth.uid()) IS NOT NULL AND NOT private.is_admin() THEN
      IF NEW.local_workspace_verified IS DISTINCT FROM OLD.local_workspace_verified
         AND NEW.local_workspace_verified = true THEN
        RAISE EXCEPTION 'LOCAL_WORKSPACE_APPROVAL_UNFORGEABLE';
      END IF;
      IF NEW.elapsed_seconds < OLD.elapsed_seconds THEN
        RAISE EXCEPTION 'ELAPSED_TIME_IMMUTABLE';
      END IF;
    END IF;

    -- Prevent silent mutation of completed historical projects (release transition to COMPLETED is one-way except Archive)
    IF OLD.status = 'COMPLETED' AND NEW.status IS DISTINCT FROM 'ARCHIVED' AND NEW.status IS DISTINCT FROM 'COMPLETED' THEN
      RAISE EXCEPTION 'INVALID_PROJECT_STATE_TRANSITION: % -> %', OLD.status, NEW.status;
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
      v_allowed := CASE OLD.status
        WHEN 'ACTIVE' THEN NEW.status IN ('RUNNING', 'PAUSED', 'ARCHIVED', 'CANCELLED')
        WHEN 'READY' THEN NEW.status IN ('RUNNING', 'PAUSED', 'ARCHIVED', 'CANCELLED')
        WHEN 'RUNNING' THEN NEW.status IN ('PAUSED', 'COMPLETED', 'ARCHIVED', 'CANCELLED')
        WHEN 'PAUSED' THEN NEW.status IN ('RUNNING', 'COMPLETED', 'ARCHIVED', 'CANCELLED')
        WHEN 'COMPLETED' THEN NEW.status IN ('ARCHIVED')
        WHEN 'CANCELLED' THEN NEW.status IN ('ARCHIVED')
        WHEN 'ARCHIVED' THEN NEW.status IN ('PAUSED', 'ACTIVE', 'READY')
        ELSE false
      END;

      IF NOT v_allowed THEN
        RAISE EXCEPTION 'INVALID_PROJECT_STATE_TRANSITION: % -> %', OLD.status, NEW.status;
      END IF;
    END IF;

    -- Single authoritative server clock calculation to avoid double counting when clients reconnect
    IF OLD.status = 'RUNNING' AND OLD.last_started_at IS NOT NULL THEN
      v_delta := GREATEST(0, floor(extract(epoch FROM (now() - OLD.last_started_at)))::bigint);
      NEW.elapsed_seconds := GREATEST(0, OLD.elapsed_seconds) + v_delta;
    ELSE
      NEW.elapsed_seconds := GREATEST(OLD.elapsed_seconds, NEW.elapsed_seconds);
    END IF;

    -- Bump brief_revision automatically if structured brief hash changed before completion
    IF COALESCE(NEW.brief_hash, '') <> '' AND NEW.brief_hash IS DISTINCT FROM OLD.brief_hash THEN
      NEW.brief_revision := GREATEST(OLD.brief_revision + 1, COALESCE(NEW.brief_revision, 1));
    END IF;

    -- Authoritative completion verification gate for Phase 5 structured briefs (brief_spec.version >= 2)
    IF NEW.status = 'COMPLETED' AND OLD.status IS DISTINCT FROM 'COMPLETED' THEN
      v_brief_version := COALESCE((NEW.brief_spec->>'version')::integer, 1);
      IF v_brief_version >= 2 THEN
        IF COALESCE((NEW.brief_spec->>'sourceComplete')::boolean, false) IS NOT TRUE THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: BRIEF_SOURCE_INCOMPLETE';
        END IF;

        v_total_mandatory := COALESCE((NEW.verification_summary->>'totalMandatory')::integer, 0);
        v_verified_mandatory := COALESCE((NEW.verification_summary->>'verifiedMandatory')::integer, 0);
        v_partial_cnt := COALESCE((NEW.verification_summary->>'partialCount')::integer, 0);
        v_missing_cnt := COALESCE((NEW.verification_summary->>'missingCount')::integer, 0);
        v_failed_cnt := COALESCE((NEW.verification_summary->>'failedCount')::integer, 0);
        v_blocked_cnt := COALESCE((NEW.verification_summary->>'blockedCount')::integer, 0);
        v_unverified_cnt := COALESCE((NEW.verification_summary->>'unverifiedCount')::integer, 0);

        IF v_total_mandatory <= 0 OR v_verified_mandatory <> v_total_mandatory THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: MANDATORY_REQUIREMENTS_UNVERIFIED (%/%)',
            v_verified_mandatory, v_total_mandatory;
        END IF;

        IF v_partial_cnt > 0 OR v_missing_cnt > 0 OR v_failed_cnt > 0 OR v_blocked_cnt > 0 OR v_unverified_cnt > 0 THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: UNRESOLVED_REQUIREMENT_GAPS';
        END IF;

        IF COALESCE(NEW.verification_summary->>'releaseStatus', '') <> 'VERIFIED_COMPLETE' THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: RELEASE_STATUS_NOT_VERIFIED';
        END IF;

        IF length(trim(COALESCE(NEW.verification_summary->>'deliveryReportId', ''))) = 0 THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: DELIVERY_REPORT_MISSING';
        END IF;

        SELECT
          COUNT(*)::integer,
          COUNT(*) FILTER (WHERE t.status <> 'COMPLETED')::integer
        INTO v_total_tasks, v_open_tasks
        FROM public.tasks t
        WHERE t.project_id = NEW.id;

        IF v_total_tasks = 0 OR v_open_tasks > 0 THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: TASKS_NOT_COMPLETED (%/% open)',
            v_open_tasks, v_total_tasks;
        END IF;
      END IF;
    END IF;

    IF NEW.status = 'RUNNING' THEN
      IF NEW.target_duration_minutes > 0 AND NEW.elapsed_seconds >= (NEW.target_duration_minutes::bigint * 60) THEN
        NEW.status := 'PAUSED';
        NEW.last_started_at := NULL;
        NEW.last_heartbeat_at := NULL;
        NEW.project_expires_at := NULL;
        NEW.budget_exceeded_at := COALESCE(OLD.budget_exceeded_at, now());
      ELSE
        NEW.last_started_at := now();
        NEW.last_heartbeat_at := now();
        IF NEW.target_duration_minutes > 0 THEN
          NEW.project_expires_at := now() + make_interval(
            secs => GREATEST(0, (NEW.target_duration_minutes * 60) - NEW.elapsed_seconds)::double precision
          );
        ELSE
          NEW.project_expires_at := NULL;
        END IF;
      END IF;
    ELSE
      NEW.last_started_at := NULL;
      NEW.project_expires_at := NULL;
    END IF;

    NEW.version = OLD.version + 1;
    NEW.updated_at = now();
    RETURN NEW;
  END IF;

  -- INSERT path
  IF (SELECT auth.uid()) IS NOT NULL AND NOT private.is_admin() THEN
    NEW.local_workspace_verified := false;
    NEW.elapsed_seconds := 0;
    NEW.last_started_at := NULL;
    NEW.last_heartbeat_at := NULL;
    NEW.project_expires_at := NULL;
    NEW.budget_exceeded_at := NULL;
  END IF;

  SELECT *
  INTO v_sub
  FROM public.subscriptions
  WHERE user_id = NEW.owner_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SUBSCRIPTION_NOT_FOUND';
  END IF;

  IF v_sub.status <> 'active' THEN
    RAISE EXCEPTION 'SUBSCRIPTION_INACTIVE';
  END IF;

  IF v_sub.plan_tier = 'premium' AND v_sub.period_end IS NOT NULL AND v_sub.period_end <= now() THEN
    UPDATE public.subscriptions
    SET plan_tier = 'free',
        price_inr = 0,
        monthly_token_limit = 100000,
        project_limit = 1,
        active_sessions_limit = 1,
        premium_projects_created_in_period = 0,
        updated_at = now()
    WHERE user_id = NEW.owner_id
    RETURNING * INTO v_sub;
  END IF;

  SELECT *
  INTO v_wallet
  FROM public.token_wallets
  WHERE user_id = NEW.owner_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  IF COALESCE(v_wallet.balance, 0) < 500 THEN
    RAISE EXCEPTION 'INSUFFICIENT_DEVBRIDGE_CREDITS';
  END IF;

  IF v_sub.plan_tier = 'free' THEN
    UPDATE public.subscriptions
    SET free_projects_created = free_projects_created + 1,
        updated_at = now()
    WHERE user_id = NEW.owner_id;
  ELSE
    IF v_sub.premium_projects_created_in_period >= v_sub.project_limit THEN
      RAISE EXCEPTION 'PREMIUM_PROJECT_LIMIT_REACHED';
    END IF;
    UPDATE public.subscriptions
    SET premium_projects_created_in_period = premium_projects_created_in_period + 1,
        updated_at = now()
    WHERE user_id = NEW.owner_id;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_project_limits_and_ownership() FROM PUBLIC, anon, authenticated;

-- Reconciles overdue RUNNING project clocks for an authorized project or owner without client open
CREATE OR REPLACE FUNCTION public.reconcile_project_clock(p_project_id uuid)
RETURNS public.projects
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_row public.projects;
  v_effective_elapsed bigint;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  SELECT *
  INTO v_row
  FROM public.projects
  WHERE id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND';
  END IF;

  IF v_row.status = 'RUNNING' THEN
    v_effective_elapsed := public.compute_project_effective_elapsed_seconds(
      v_row.status,
      v_row.elapsed_seconds,
      v_row.last_started_at,
      now()
    );

    IF v_row.target_duration_minutes > 0 AND v_effective_elapsed >= (v_row.target_duration_minutes::bigint * 60) THEN
      UPDATE public.projects
      SET status = 'PAUSED',
          budget_exceeded_at = COALESCE(budget_exceeded_at, now())
      WHERE id = p_project_id
        AND owner_id = v_uid
      RETURNING * INTO v_row;
    ELSE
      UPDATE public.projects
      SET last_heartbeat_at = now()
      WHERE id = p_project_id
        AND owner_id = v_uid
      RETURNING * INTO v_row;
    END IF;
  END IF;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_project_clock(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_project_clock(uuid) TO authenticated;

