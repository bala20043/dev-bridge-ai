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
  ADD COLUMN IF NOT EXISTS heartbeat_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS project_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS elapsed_ms_remainder integer NOT NULL DEFAULT 0 CHECK (elapsed_ms_remainder >= 0 AND elapsed_ms_remainder < 1000);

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

-- Pure server-time computation of effective elapsed seconds without mutating stored rows,
-- bounded by the earlier of heartbeat_expires_at and remaining user target_duration_minutes,
-- while preserving historical base elapsed seconds and sub-second millisecond remainder.
DROP FUNCTION IF EXISTS public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz, integer, integer);
CREATE OR REPLACE FUNCTION public.compute_project_effective_elapsed_seconds(
  p_status text,
  p_elapsed_seconds bigint,
  p_last_started_at timestamptz,
  p_at timestamptz DEFAULT now(),
  p_heartbeat_expires_at timestamptz DEFAULT NULL,
  p_target_duration_minutes integer DEFAULT 0,
  p_elapsed_ms_remainder integer DEFAULT 0
)
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN upper(COALESCE(p_status, '')) = 'RUNNING' AND p_last_started_at IS NOT NULL THEN
      CASE
        WHEN COALESCE(p_target_duration_minutes, 0) > 0 THEN
          GREATEST(
            GREATEST(0, COALESCE(p_elapsed_seconds, 0)),
            LEAST(
              p_target_duration_minutes::bigint * 60,
              floor((
                GREATEST(0, COALESCE(p_elapsed_seconds, 0)) * 1000
                + LEAST(999, GREATEST(0, COALESCE(p_elapsed_ms_remainder, 0)))
                + GREATEST(
                    0,
                    floor(
                      extract(
                        epoch FROM (
                          LEAST(COALESCE(p_at, now()), COALESCE(p_heartbeat_expires_at, COALESCE(p_at, now())))
                          - p_last_started_at
                        )
                      ) * 1000
                    )::bigint
                  )
              ) / 1000)::bigint
            )
          )
        ELSE
          floor((
            GREATEST(0, COALESCE(p_elapsed_seconds, 0)) * 1000
            + LEAST(999, GREATEST(0, COALESCE(p_elapsed_ms_remainder, 0)))
            + GREATEST(
                0,
                floor(
                  extract(
                    epoch FROM (
                      LEAST(COALESCE(p_at, now()), COALESCE(p_heartbeat_expires_at, COALESCE(p_at, now())))
                      - p_last_started_at
                    )
                  ) * 1000
                )::bigint
              )
          ) / 1000)::bigint
      END
    ELSE
      GREATEST(0, COALESCE(p_elapsed_seconds, 0))
  END;
$$;

REVOKE ALL ON FUNCTION public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz, integer, integer) TO authenticated;

-- Computes effective runtime status when offline/idle clients have not yet flushed PAUSED to DB
DROP FUNCTION IF EXISTS public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz, timestamptz);
DROP FUNCTION IF EXISTS public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz, timestamptz, integer);
CREATE OR REPLACE FUNCTION public.compute_project_effective_status(
  p_status text,
  p_target_duration_minutes integer,
  p_elapsed_seconds bigint,
  p_last_started_at timestamptz,
  p_at timestamptz DEFAULT now(),
  p_heartbeat_expires_at timestamptz DEFAULT NULL,
  p_elapsed_ms_remainder integer DEFAULT 0
)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN upper(COALESCE(p_status, '')) = 'RUNNING' AND (
      (p_heartbeat_expires_at IS NOT NULL AND COALESCE(p_at, now()) >= p_heartbeat_expires_at)
      OR (
        COALESCE(p_target_duration_minutes, 0) > 0
        AND public.compute_project_effective_elapsed_seconds(
              p_status, p_elapsed_seconds, p_last_started_at, p_at, p_heartbeat_expires_at,
              p_target_duration_minutes, p_elapsed_ms_remainder
            ) >= (p_target_duration_minutes::bigint * 60)
      )
    )
    THEN 'PAUSED'
    ELSE upper(COALESCE(p_status, 'ACTIVE'))
  END;
$$;

REVOKE ALL ON FUNCTION public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz, timestamptz, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz, timestamptz, integer) TO authenticated;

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
  v_base_ms bigint := 0;
  v_delta_ms bigint := 0;
  v_total_ms bigint := 0;
  v_effective_elapsed bigint := 0;
  v_clock_end timestamptz;
  v_brief_version integer := 1;
  v_old_brief_version integer := 1;
  v_total_mandatory integer := 0;
  v_verified_mandatory integer := 0;
  v_open_tasks integer := 0;
  v_total_tasks integer := 0;
  v_delivery_id text := '';
  v_missing_req text;
  v_tx_finalizing text := '';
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

    -- Prevent silent downgrade of Phase 5 structured brief back to legacy or forged VERIFIED_COMPLETE
    v_old_brief_version := COALESCE((OLD.brief_spec->>'version')::integer, 1);
    v_brief_version := COALESCE((NEW.brief_spec->>'version')::integer, 1);
    IF v_old_brief_version >= 2 AND v_brief_version < 2 THEN
      RAISE EXCEPTION 'BRIEF_VERSION_DOWNGRADE_FORBIDDEN';
    END IF;

    BEGIN
      v_tx_finalizing := COALESCE(current_setting('app.devbridge_tx_finalizing', true), '');
    EXCEPTION WHEN OTHERS THEN
      v_tx_finalizing := '';
    END;
    IF (SELECT auth.uid()) IS NOT NULL AND NOT private.is_admin() AND v_tx_finalizing <> 'true' THEN
      IF NEW.verification_summary IS DISTINCT FROM OLD.verification_summary
         AND COALESCE(NEW.verification_summary->>'releaseStatus', '') = 'VERIFIED_COMPLETE'
         AND OLD.status IS DISTINCT FROM 'COMPLETED' THEN
        RAISE EXCEPTION 'VERIFICATION_SUMMARY_FORGERY_FORBIDDEN';
      END IF;
    END IF;

    -- Single authoritative server clock calculation:
    -- 1. Staying RUNNING on heartbeats/meta updates does NOT round/reset last_started_at unless budget expired.
    -- 2. Transitions out of RUNNING flush millisecond-accurate delta capped at min(heartbeat_expires_at, target_duration_minutes * 60).
    IF OLD.status = 'RUNNING' AND OLD.last_started_at IS NOT NULL THEN
      v_effective_elapsed := public.compute_project_effective_elapsed_seconds(
        OLD.status,
        OLD.elapsed_seconds,
        OLD.last_started_at,
        now(),
        OLD.heartbeat_expires_at,
        NEW.target_duration_minutes,
        OLD.elapsed_ms_remainder
      );
      IF NEW.status IS DISTINCT FROM 'RUNNING'
         OR (NEW.target_duration_minutes > 0 AND v_effective_elapsed >= (NEW.target_duration_minutes::bigint * 60)) THEN
        v_clock_end := LEAST(now(), COALESCE(OLD.heartbeat_expires_at, now()));
        v_delta_ms := GREATEST(0, floor(extract(epoch FROM (v_clock_end - OLD.last_started_at)) * 1000)::bigint);
        v_base_ms := GREATEST(0, COALESCE(OLD.elapsed_seconds, 0)) * 1000
                   + LEAST(999, GREATEST(0, COALESCE(OLD.elapsed_ms_remainder, 0)));
        v_total_ms := v_base_ms + v_delta_ms;
        IF NEW.target_duration_minutes > 0 THEN
          v_total_ms := GREATEST(v_base_ms, LEAST(NEW.target_duration_minutes::bigint * 60000, v_total_ms));
        END IF;
        NEW.elapsed_seconds := floor(v_total_ms / 1000)::bigint;
        NEW.elapsed_ms_remainder := mod(v_total_ms, 1000)::integer;
        IF NEW.status = 'RUNNING' AND NEW.target_duration_minutes > 0
           AND NEW.elapsed_seconds >= (NEW.target_duration_minutes::bigint * 60) THEN
          NEW.status := 'PAUSED';
        END IF;
      ELSE
        NEW.elapsed_seconds := OLD.elapsed_seconds;
        NEW.elapsed_ms_remainder := OLD.elapsed_ms_remainder;
      END IF;
    ELSE
      NEW.elapsed_seconds := GREATEST(OLD.elapsed_seconds, NEW.elapsed_seconds);
      IF NEW.elapsed_ms_remainder IS NULL OR NEW.elapsed_ms_remainder < 0 OR NEW.elapsed_ms_remainder >= 1000 THEN
        NEW.elapsed_ms_remainder := COALESCE(OLD.elapsed_ms_remainder, 0);
      END IF;
    END IF;

    -- Sync brief_revision without bumping 1->2 on initial post-create hash write; reset stale verification on edit
    IF COALESCE(NEW.brief_hash, '') <> '' AND NEW.brief_hash IS DISTINCT FROM OLD.brief_hash THEN
      IF COALESCE(OLD.brief_hash, '') = '' THEN
        NEW.brief_revision := GREATEST(1, COALESCE(NEW.brief_revision, OLD.brief_revision, 1));
      ELSE
        NEW.brief_revision := GREATEST(1, OLD.brief_revision) + 1;
        NEW.verification_summary := '{}'::jsonb;
      END IF;
      NEW.brief_spec := jsonb_set(COALESCE(NEW.brief_spec, '{}'::jsonb), '{revision}', to_jsonb(NEW.brief_revision), true);
    END IF;

    -- Authoritative completion verification gate verified directly against relational reports, reviews, and delivery events
    IF NEW.status = 'COMPLETED' AND OLD.status IS DISTINCT FROM 'COMPLETED' THEN
      v_brief_version := COALESCE((NEW.brief_spec->>'version')::integer, 1);
      IF v_brief_version >= 2 THEN
        IF COALESCE((NEW.brief_spec->>'sourceComplete')::boolean, false) IS NOT TRUE THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: BRIEF_SOURCE_INCOMPLETE';
        END IF;

        IF jsonb_typeof(NEW.brief_spec->'mandatoryIds') IS DISTINCT FROM 'array'
           OR jsonb_array_length(NEW.brief_spec->'mandatoryIds') = 0 THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: MANDATORY_REQUIREMENTS_MISSING';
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

        IF COALESCE(NEW.verification_summary->>'releaseStatus', '') <> 'VERIFIED_COMPLETE' THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: RELEASE_STATUS_NOT_VERIFIED';
        END IF;

        v_delivery_id := trim(COALESCE(NEW.verification_summary->>'deliveryReportId', ''));
        IF length(v_delivery_id) = 0 THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: DELIVERY_REPORT_MISSING';
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM public.communication_events ce
          WHERE ce.project_id = NEW.id
            AND ce.event_type = 'FINAL_DELIVERY_REPORT'
            AND COALESCE(ce.metadata->>'deliveryReportId', '') = v_delivery_id
        ) THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: FINAL_DELIVERY_EVENT_NOT_PERSISTED (%)', v_delivery_id;
        END IF;

        -- Verify every mandatory requirement directly against completed tasks, current-attempt/revision reports,
        -- passing requirementChecks evidence (with zero FAIL/SKIP/UNRUN testCases), and accepted review on latest report.
        SELECT req_id
        INTO v_missing_req
        FROM jsonb_array_elements_text(NEW.brief_spec->'mandatoryIds') AS req_id
        WHERE NOT EXISTS (
          SELECT 1
          FROM public.tasks t
          JOIN public.reports r
            ON r.project_id = t.project_id
           AND r.task_id = t.id
           AND r.attempt_number = t.attempt_number
           AND r.failed_tests = 0
           AND r.completion_status = 'READY_FOR_REVIEW'
          WHERE t.project_id = NEW.id
            AND t.status = 'COMPLETED'
            AND t.requirement_ids @> to_jsonb(req_id)
            AND jsonb_typeof(r.evidence->'requirementChecks') = 'array'
            AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(r.evidence->'requirementChecks') AS chk
              WHERE chk->>'requirementId' = req_id
                AND jsonb_typeof(chk->'passed') = 'boolean'
                AND (chk->'passed') = 'true'::jsonb
                AND jsonb_typeof(chk->'briefRevision') = 'number'
                AND (chk->>'briefRevision')::integer = COALESCE(NEW.brief_revision, 1)
                AND COALESCE(trim(NEW.brief_hash), '') <> ''
                AND trim(COALESCE(chk->>'briefHash', '')) = trim(NEW.brief_hash)
                AND jsonb_typeof(chk->'attemptNumber') = 'number'
                AND (chk->>'attemptNumber')::integer = t.attempt_number
                AND (chk->>'taskId' = t.id::text OR chk->>'taskId' = COALESCE(t.task_key, ''))
                AND (chk->>'executionMode') IN ('real-browser', 'http-integration', 'node-test', 'static-check', 'command-check')
                AND length(trim(COALESCE(NULLIF(chk->>'sourceFingerprint', ''), NULLIF(r.source_fingerprint, ''), ''))) >= 16
                AND lower(trim(COALESCE(NULLIF(chk->>'sourceFingerprint', ''), NULLIF(r.source_fingerprint, ''), ''))) <> 'no-workspace'
                AND NOT (chk ? 'exitCode' AND jsonb_typeof(chk->'exitCode') = 'number' AND (chk->>'exitCode')::integer <> 0)
                AND (
                  (jsonb_typeof(chk->'testCases') = 'array' AND jsonb_array_length(chk->'testCases') > 0)
                  OR (jsonb_typeof(r.evidence->'testCases') = 'array' AND jsonb_array_length(r.evidence->'testCases') > 0)
                  OR (
                    (chk->>'executionMode') = 'static-check'
                    AND jsonb_typeof(chk->'checkedOutputs') = 'array'
                    AND jsonb_array_length(chk->'checkedOutputs') > 0
                  )
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(chk->'testCases') = 'array' THEN chk->'testCases' ELSE '[]'::jsonb END
                  ) AS tc
                  WHERE jsonb_typeof(tc) IS DISTINCT FROM 'object'
                     OR length(trim(COALESCE(tc->>'test', ''))) = 0
                     OR upper(COALESCE(tc->>'status', '')) NOT IN ('PASS')
                )
                AND NOT EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(r.evidence->'testCases') = 'array' THEN r.evidence->'testCases' ELSE '[]'::jsonb END
                  ) AS tc_rep
                  WHERE jsonb_typeof(tc_rep) IS DISTINCT FROM 'object'
                     OR length(trim(COALESCE(tc_rep->>'test', ''))) = 0
                     OR upper(COALESCE(tc_rep->>'status', '')) NOT IN ('PASS')
                )
            )
            AND (
              t.requires_review IS NOT TRUE
              OR EXISTS (
                SELECT 1
                FROM public.reviews rv
                WHERE rv.project_id = NEW.id
                  AND rv.task_id = t.id
                  AND rv.report_id = r.id
                  AND rv.review_decision = 'ACCEPTED'
              )
            )
        )
        LIMIT 1;

        IF v_missing_req IS NOT NULL THEN
          RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: REQUIREMENT_UNVERIFIED_IN_DB (%)', v_missing_req;
        END IF;
      END IF;
    END IF;

    IF NEW.status = 'RUNNING' THEN
      IF NEW.target_duration_minutes > 0 AND NEW.elapsed_seconds >= (NEW.target_duration_minutes::bigint * 60) THEN
        NEW.status := 'PAUSED';
        NEW.last_started_at := NULL;
        NEW.last_heartbeat_at := NULL;
        NEW.heartbeat_expires_at := NULL;
        NEW.project_expires_at := NULL;
        NEW.budget_exceeded_at := COALESCE(OLD.budget_exceeded_at, now());
      ELSE
        IF OLD.status IS DISTINCT FROM 'RUNNING' OR OLD.last_started_at IS NULL THEN
          NEW.last_started_at := now();
        ELSE
          NEW.last_started_at := OLD.last_started_at;
        END IF;
        NEW.last_heartbeat_at := now();
        IF OLD.status IS DISTINCT FROM 'RUNNING' OR NEW.heartbeat_expires_at IS NULL THEN
          NEW.heartbeat_expires_at := now() + interval '15 minutes';
        END IF;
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
      NEW.heartbeat_expires_at := NULL;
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
    NEW.elapsed_ms_remainder := 0;
    NEW.last_started_at := NULL;
    NEW.last_heartbeat_at := NULL;
    NEW.heartbeat_expires_at := NULL;
    NEW.project_expires_at := NULL;
    NEW.budget_exceeded_at := NULL;
    NEW.verification_summary := '{}'::jsonb;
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

-- Reconciles overdue or heartbeat-expired RUNNING project clocks for an authorized owner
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
  v_hb_expired boolean := false;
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
    v_hb_expired := v_row.heartbeat_expires_at IS NOT NULL AND v_row.heartbeat_expires_at <= now();
    v_effective_elapsed := public.compute_project_effective_elapsed_seconds(
      v_row.status,
      v_row.elapsed_seconds,
      v_row.last_started_at,
      now(),
      v_row.heartbeat_expires_at,
      v_row.target_duration_minutes,
      v_row.elapsed_ms_remainder
    );

    IF v_row.target_duration_minutes > 0 AND v_effective_elapsed >= (v_row.target_duration_minutes::bigint * 60) THEN
      UPDATE public.projects
      SET status = 'PAUSED',
          budget_exceeded_at = COALESCE(budget_exceeded_at, now())
      WHERE id = p_project_id
        AND owner_id = v_uid
      RETURNING * INTO v_row;
    ELSIF v_hb_expired THEN
      UPDATE public.projects
      SET status = 'PAUSED'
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

-- Extends the active server heartbeat lease safely while online & before expiration
CREATE OR REPLACE FUNCTION public.renew_project_heartbeat_safe(
  p_project_id uuid,
  p_lease_seconds integer DEFAULT 900
)
RETURNS public.projects
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_row public.projects;
  v_lease integer := LEAST(1800, GREATEST(60, COALESCE(p_lease_seconds, 900)));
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

  IF v_row.status <> 'RUNNING' THEN
    RETURN v_row;
  END IF;

  IF v_row.heartbeat_expires_at IS NOT NULL AND v_row.heartbeat_expires_at <= now() THEN
    UPDATE public.projects
    SET status = 'PAUSED'
    WHERE id = p_project_id
      AND owner_id = v_uid
    RETURNING * INTO v_row;
    RETURN v_row;
  END IF;

  v_effective_elapsed := public.compute_project_effective_elapsed_seconds(
    v_row.status,
    v_row.elapsed_seconds,
    v_row.last_started_at,
    now(),
    v_row.heartbeat_expires_at,
    v_row.target_duration_minutes,
    v_row.elapsed_ms_remainder
  );

  IF v_row.target_duration_minutes > 0 AND v_effective_elapsed >= (v_row.target_duration_minutes::bigint * 60) THEN
    UPDATE public.projects
    SET status = 'PAUSED',
        budget_exceeded_at = COALESCE(budget_exceeded_at, now())
    WHERE id = p_project_id
      AND owner_id = v_uid
    RETURNING * INTO v_row;
    RETURN v_row;
  END IF;

  UPDATE public.projects
  SET last_heartbeat_at = now(),
      heartbeat_expires_at = now() + make_interval(secs => v_lease)
  WHERE id = p_project_id
    AND owner_id = v_uid
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.renew_project_heartbeat_safe(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.renew_project_heartbeat_safe(uuid, integer) TO authenticated;

-- Owner-scoped, idempotent database transaction that derives verification totals server-side,
-- persists the durable FINAL_DELIVERY_REPORT event, and marks the project COMPLETED in one unit of work.
CREATE OR REPLACE FUNCTION public.finalize_project_verified_tx(
  p_project_id uuid,
  p_delivery_report jsonb DEFAULT '{}'::jsonb
)
RETURNS public.projects
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_proj public.projects;
  v_brief_version integer := 1;
  v_total_mandatory integer := 0;
  v_verified_mandatory integer := 0;
  v_total_tasks integer := 0;
  v_open_tasks integer := 0;
  v_delivery_id text;
  v_missing_req text;
  v_passed_tests integer := 0;
  v_failed_tests integer := 0;
  v_unique_final_tests integer := NULL;
  v_test_identities_known boolean := false;
  v_summary jsonb;
  v_report jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  SELECT *
  INTO v_proj
  FROM public.projects
  WHERE id = p_project_id
    AND owner_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND';
  END IF;

  v_delivery_id := COALESCE(
    NULLIF(trim(COALESCE(p_delivery_report->>'deliveryReportId', '')), ''),
    'deliv-' || v_proj.id::text || '-r' || COALESCE(v_proj.brief_revision, 1)::text
  );

  -- Idempotent return when already verified and durably completed
  IF v_proj.status = 'COMPLETED'
     AND EXISTS (
       SELECT 1
       FROM public.communication_events ce
       WHERE ce.project_id = v_proj.id
         AND ce.event_type = 'FINAL_DELIVERY_REPORT'
     ) THEN
    RETURN v_proj;
  END IF;

  v_brief_version := COALESCE((v_proj.brief_spec->>'version')::integer, 1);
  SELECT
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE t.status <> 'COMPLETED')::integer
  INTO v_total_tasks, v_open_tasks
  FROM public.tasks t
  WHERE t.project_id = v_proj.id;

  IF v_total_tasks = 0 OR v_open_tasks > 0 THEN
    RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: TASKS_NOT_COMPLETED (%/% open)',
      v_open_tasks, v_total_tasks;
  END IF;

  IF v_brief_version >= 2 THEN
    IF COALESCE((v_proj.brief_spec->>'sourceComplete')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: BRIEF_SOURCE_INCOMPLETE';
    END IF;

    IF jsonb_typeof(v_proj.brief_spec->'mandatoryIds') IS DISTINCT FROM 'array'
       OR jsonb_array_length(v_proj.brief_spec->'mandatoryIds') = 0 THEN
      RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: MANDATORY_REQUIREMENTS_MISSING';
    END IF;

    v_total_mandatory := jsonb_array_length(v_proj.brief_spec->'mandatoryIds');

    SELECT COUNT(*)::integer
    INTO v_verified_mandatory
    FROM jsonb_array_elements_text(v_proj.brief_spec->'mandatoryIds') AS req_id
    WHERE EXISTS (
      SELECT 1
      FROM public.tasks t
      JOIN public.reports r
        ON r.project_id = t.project_id
       AND r.task_id = t.id
       AND r.attempt_number = t.attempt_number
       AND r.failed_tests = 0
       AND r.completion_status = 'READY_FOR_REVIEW'
      WHERE t.project_id = v_proj.id
        AND t.status = 'COMPLETED'
        AND t.requirement_ids @> to_jsonb(req_id)
        AND jsonb_typeof(r.evidence->'requirementChecks') = 'array'
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(r.evidence->'requirementChecks') AS chk
          WHERE chk->>'requirementId' = req_id
            AND jsonb_typeof(chk->'passed') = 'boolean'
            AND (chk->'passed') = 'true'::jsonb
            AND jsonb_typeof(chk->'briefRevision') = 'number'
            AND (chk->>'briefRevision')::integer = COALESCE(v_proj.brief_revision, 1)
            AND COALESCE(trim(v_proj.brief_hash), '') <> ''
            AND trim(COALESCE(chk->>'briefHash', '')) = trim(v_proj.brief_hash)
            AND jsonb_typeof(chk->'attemptNumber') = 'number'
            AND (chk->>'attemptNumber')::integer = t.attempt_number
            AND (chk->>'taskId' = t.id::text OR chk->>'taskId' = COALESCE(t.task_key, ''))
            AND (chk->>'executionMode') IN ('real-browser', 'http-integration', 'node-test', 'static-check', 'command-check')
            AND length(trim(COALESCE(NULLIF(chk->>'sourceFingerprint', ''), NULLIF(r.source_fingerprint, ''), ''))) >= 16
            AND lower(trim(COALESCE(NULLIF(chk->>'sourceFingerprint', ''), NULLIF(r.source_fingerprint, ''), ''))) <> 'no-workspace'
            AND NOT (chk ? 'exitCode' AND jsonb_typeof(chk->'exitCode') = 'number' AND (chk->>'exitCode')::integer <> 0)
            AND (
              (jsonb_typeof(chk->'testCases') = 'array' AND jsonb_array_length(chk->'testCases') > 0)
              OR (jsonb_typeof(r.evidence->'testCases') = 'array' AND jsonb_array_length(r.evidence->'testCases') > 0)
              OR (
                (chk->>'executionMode') = 'static-check'
                AND jsonb_typeof(chk->'checkedOutputs') = 'array'
                AND jsonb_array_length(chk->'checkedOutputs') > 0
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(chk->'testCases') = 'array' THEN chk->'testCases' ELSE '[]'::jsonb END
              ) AS tc
              WHERE jsonb_typeof(tc) IS DISTINCT FROM 'object'
                 OR length(trim(COALESCE(tc->>'test', ''))) = 0
                 OR upper(COALESCE(tc->>'status', '')) NOT IN ('PASS')
            )
            AND NOT EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(r.evidence->'testCases') = 'array' THEN r.evidence->'testCases' ELSE '[]'::jsonb END
              ) AS tc_rep
              WHERE jsonb_typeof(tc_rep) IS DISTINCT FROM 'object'
                 OR length(trim(COALESCE(tc_rep->>'test', ''))) = 0
                 OR upper(COALESCE(tc_rep->>'status', '')) NOT IN ('PASS')
            )
        )
        AND (
          t.requires_review IS NOT TRUE
          OR EXISTS (
            SELECT 1
            FROM public.reviews rv
            WHERE rv.project_id = v_proj.id
              AND rv.task_id = t.id
              AND rv.report_id = r.id
              AND rv.review_decision = 'ACCEPTED'
          )
        )
    );

    IF v_verified_mandatory <> v_total_mandatory THEN
      SELECT req_id
      INTO v_missing_req
      FROM jsonb_array_elements_text(v_proj.brief_spec->'mandatoryIds') AS req_id
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.tasks t
        JOIN public.reports r
          ON r.project_id = t.project_id
         AND r.task_id = t.id
         AND r.attempt_number = t.attempt_number
         AND r.failed_tests = 0
         AND r.completion_status = 'READY_FOR_REVIEW'
        WHERE t.project_id = v_proj.id
          AND t.status = 'COMPLETED'
          AND t.requirement_ids @> to_jsonb(req_id)
          AND jsonb_typeof(r.evidence->'requirementChecks') = 'array'
          AND EXISTS (
            SELECT 1
            FROM jsonb_array_elements(r.evidence->'requirementChecks') AS chk
            WHERE chk->>'requirementId' = req_id
              AND jsonb_typeof(chk->'passed') = 'boolean'
              AND (chk->'passed') = 'true'::jsonb
              AND jsonb_typeof(chk->'briefRevision') = 'number'
              AND (chk->>'briefRevision')::integer = COALESCE(v_proj.brief_revision, 1)
              AND COALESCE(trim(v_proj.brief_hash), '') <> ''
              AND trim(COALESCE(chk->>'briefHash', '')) = trim(v_proj.brief_hash)
              AND jsonb_typeof(chk->'attemptNumber') = 'number'
              AND (chk->>'attemptNumber')::integer = t.attempt_number
              AND (chk->>'taskId' = t.id::text OR chk->>'taskId' = COALESCE(t.task_key, ''))
              AND (chk->>'executionMode') IN ('real-browser', 'http-integration', 'node-test', 'static-check', 'command-check')
              AND length(trim(COALESCE(NULLIF(chk->>'sourceFingerprint', ''), NULLIF(r.source_fingerprint, ''), ''))) >= 16
              AND lower(trim(COALESCE(NULLIF(chk->>'sourceFingerprint', ''), NULLIF(r.source_fingerprint, ''), ''))) <> 'no-workspace'
              AND NOT (chk ? 'exitCode' AND jsonb_typeof(chk->'exitCode') = 'number' AND (chk->>'exitCode')::integer <> 0)
              AND (
                (jsonb_typeof(chk->'testCases') = 'array' AND jsonb_array_length(chk->'testCases') > 0)
                OR (jsonb_typeof(r.evidence->'testCases') = 'array' AND jsonb_array_length(r.evidence->'testCases') > 0)
                OR (
                  (chk->>'executionMode') = 'static-check'
                  AND jsonb_typeof(chk->'checkedOutputs') = 'array'
                  AND jsonb_array_length(chk->'checkedOutputs') > 0
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(chk->'testCases') = 'array' THEN chk->'testCases' ELSE '[]'::jsonb END
                ) AS tc
                WHERE jsonb_typeof(tc) IS DISTINCT FROM 'object'
                   OR length(trim(COALESCE(tc->>'test', ''))) = 0
                   OR upper(COALESCE(tc->>'status', '')) NOT IN ('PASS')
              )
              AND NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(r.evidence->'testCases') = 'array' THEN r.evidence->'testCases' ELSE '[]'::jsonb END
                ) AS tc_rep
                WHERE jsonb_typeof(tc_rep) IS DISTINCT FROM 'object'
                   OR length(trim(COALESCE(tc_rep->>'test', ''))) = 0
                   OR upper(COALESCE(tc_rep->>'status', '')) NOT IN ('PASS')
              )
          )
          AND (
            t.requires_review IS NOT TRUE
            OR EXISTS (
              SELECT 1
              FROM public.reviews rv
              WHERE rv.project_id = v_proj.id
                AND rv.task_id = t.id
                AND rv.report_id = r.id
                AND rv.review_decision = 'ACCEPTED'
            )
          )
      )
      LIMIT 1;
      RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: MANDATORY_REQUIREMENTS_UNVERIFIED (%/% missing %)',
        v_verified_mandatory, v_total_mandatory, COALESCE(v_missing_req, 'unknown');
    END IF;
  END IF;

  -- Derive unique/passed/failed test counts server-side from validated current-attempt reports ONLY (never trust client counts)
  WITH current_reports AS (
    SELECT r.id, r.passed_tests, r.failed_tests, r.evidence
    FROM public.tasks t
    JOIN public.reports r
      ON r.project_id = t.project_id
     AND r.task_id = t.id
     AND r.attempt_number = t.attempt_number
    WHERE t.project_id = v_proj.id
      AND t.status = 'COMPLETED'
      AND (
        v_brief_version < 2
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(r.evidence->'requirementChecks') = 'array' THEN r.evidence->'requirementChecks' ELSE '[]'::jsonb END
          ) AS chk_cur
          WHERE jsonb_typeof(chk_cur->'briefRevision') = 'number'
            AND (chk_cur->>'briefRevision')::integer = COALESCE(v_proj.brief_revision, 1)
        )
      )
      AND (
        t.requires_review IS NOT TRUE
        OR EXISTS (
          SELECT 1
          FROM public.reviews rv
          WHERE rv.project_id = v_proj.id
            AND rv.task_id = t.id
            AND rv.report_id = r.id
            AND rv.review_decision = 'ACCEPTED'
        )
      )
  ),
  raw_identities AS (
    SELECT
      trim(COALESCE(tc->>'file', '')) AS f,
      COALESCE(NULLIF(trim(COALESCE(tc->>'suite', '')), ''), 'default') AS s,
      trim(COALESCE(tc->>'test', '')) AS tname,
      trim(COALESCE(tc->>'paramCase', '')) AS pcase,
      upper(COALESCE(tc->>'status', '')) AS st
    FROM current_reports cr
    CROSS JOIN LATERAL (
      SELECT elem AS tc
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(cr.evidence->'testCases') = 'array' THEN cr.evidence->'testCases' ELSE '[]'::jsonb END
      ) AS elem
      UNION ALL
      SELECT elem AS tc
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(cr.evidence->'requirementChecks') = 'array' THEN cr.evidence->'requirementChecks' ELSE '[]'::jsonb END
      ) AS chk_elem
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(chk_elem->'testCases') = 'array' THEN chk_elem->'testCases' ELSE '[]'::jsonb END
      ) AS elem
    ) sub
    WHERE length(trim(COALESCE(tc->>'test', ''))) > 0
  ),
  dedup_identities AS (
    SELECT f, s, tname, pcase,
      CASE
        WHEN bool_or(st IN ('FAIL', 'FAILED', 'ERROR', 'TIMED_OUT', 'UNRUN')) THEN 'FAIL'
        WHEN bool_or(st IN ('SKIP', 'SKIPPED')) AND NOT bool_or(st = 'PASS') THEN 'SKIP'
        WHEN bool_or(st = 'PASS') THEN 'PASS'
        ELSE 'UNKNOWN'
      END AS final_status
    FROM raw_identities
    GROUP BY f, s, tname, pcase
  ),
  report_flags AS (
    SELECT
      COUNT(*)::integer AS total_reports,
      bool_or(
        (COALESCE(passed_tests, 0) + COALESCE(failed_tests, 0)) > 0
        AND (
          jsonb_typeof(evidence->'testCases') IS DISTINCT FROM 'array'
          OR jsonb_array_length(evidence->'testCases') = 0
        )
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(evidence->'requirementChecks') = 'array' THEN evidence->'requirementChecks' ELSE '[]'::jsonb END
          ) AS chk_elem
          WHERE jsonb_typeof(chk_elem->'testCases') = 'array' AND jsonb_array_length(chk_elem->'testCases') > 0
        )
      ) AS has_unidentified_tests
    FROM current_reports
  )
  SELECT
    CASE WHEN (SELECT total_reports FROM report_flags) > 0
              AND NOT COALESCE((SELECT has_unidentified_tests FROM report_flags), false)
              AND (SELECT COUNT(*) FROM dedup_identities) > 0
         THEN true ELSE false END,
    CASE WHEN (SELECT total_reports FROM report_flags) > 0
              AND NOT COALESCE((SELECT has_unidentified_tests FROM report_flags), false)
              AND (SELECT COUNT(*) FROM dedup_identities) > 0
         THEN (SELECT COUNT(*)::integer FROM dedup_identities)
         ELSE NULL END,
    CASE WHEN (SELECT COUNT(*) FROM dedup_identities) > 0
         THEN (SELECT COUNT(*) FILTER (WHERE final_status = 'PASS')::integer FROM dedup_identities)
         ELSE (SELECT COALESCE(SUM(GREATEST(0, COALESCE(passed_tests, 0))), 0)::integer FROM current_reports) END,
    CASE WHEN (SELECT COUNT(*) FROM dedup_identities) > 0
         THEN (SELECT COUNT(*) FILTER (WHERE final_status IN ('FAIL', 'SKIP'))::integer FROM dedup_identities)
         ELSE (SELECT COALESCE(SUM(GREATEST(0, COALESCE(failed_tests, 0))), 0)::integer FROM current_reports) END
  INTO v_test_identities_known, v_unique_final_tests, v_passed_tests, v_failed_tests;

  IF v_brief_version >= 2 AND COALESCE(v_failed_tests, 0) > 0 THEN
    RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: CONTRADICTORY_REPORT_TEST_FAILURE (% failed/skipped test case(s) in current reports)',
      v_failed_tests;
  END IF;

  IF v_brief_version >= 2 AND EXISTS (
    SELECT 1
    FROM public.tasks t
    JOIN public.reports r
      ON r.project_id = t.project_id
     AND r.task_id = t.id
     AND r.attempt_number = t.attempt_number
    WHERE t.project_id = v_proj.id
      AND t.status = 'COMPLETED'
      AND (
        r.failed_tests > 0
        OR r.completion_status IS DISTINCT FROM 'READY_FOR_REVIEW'
      )
      AND (
        EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(r.evidence->'requirementChecks') = 'array' THEN r.evidence->'requirementChecks' ELSE '[]'::jsonb END
          ) AS chk_cur
          WHERE jsonb_typeof(chk_cur->'briefRevision') = 'number'
            AND (chk_cur->>'briefRevision')::integer = COALESCE(v_proj.brief_revision, 1)
        )
        OR jsonb_typeof(r.evidence->'requirementChecks') IS DISTINCT FROM 'array'
        OR jsonb_array_length(r.evidence->'requirementChecks') = 0
      )
  ) THEN
    RAISE EXCEPTION 'VERIFICATION_INCOMPLETE_FOR_COMPLETION: REPORT_FAILED_OR_NOT_READY';
  END IF;

  v_summary := jsonb_build_object(
    'briefRevision', COALESCE(v_proj.brief_revision, 1),
    'briefHash', COALESCE(v_proj.brief_hash, ''),
    'totalMandatory', v_total_mandatory,
    'verifiedMandatory', v_verified_mandatory,
    'partialCount', 0,
    'missingCount', 0,
    'failedCount', 0,
    'blockedCount', 0,
    'unverifiedCount', 0,
    'completedTasks', v_total_tasks,
    'totalTasks', v_total_tasks,
    'releaseStatus', CASE WHEN v_brief_version >= 2 THEN 'VERIFIED_COMPLETE' ELSE 'LEGACY_COMPLETE' END,
    'canMarkCompleted', true,
    'deliveryReportId', v_delivery_id,
    'serverDerived', true
  );

  v_report := (COALESCE(p_delivery_report, '{}'::jsonb)
    - 'passedTests' - 'failedTests' - 'uniqueFinalTests' - 'testIdentitiesKnown'
    - 'completedTasks' - 'totalTasks' - 'verificationSummary' - 'status')
    || jsonb_build_object(
      'projectId', v_proj.id::text,
      'projectName', v_proj.name,
      'status', 'COMPLETED',
      'completedTasks', v_total_tasks,
      'totalTasks', v_total_tasks,
      'passedTests', v_passed_tests,
      'failedTests', v_failed_tests,
      'uniqueFinalTests', CASE WHEN v_test_identities_known THEN to_jsonb(v_unique_final_tests) ELSE 'null'::jsonb END,
      'testIdentitiesKnown', v_test_identities_known,
      'deliveryReportId', v_delivery_id,
      'serverDerived', true,
      'verificationSummary', v_summary
    );

  INSERT INTO public.communication_events (
    project_id,
    owner_id,
    task_id,
    event_type,
    actor_role,
    summary,
    metadata
  )
  VALUES (
    v_proj.id,
    v_proj.owner_id,
    NULL,
    'FINAL_DELIVERY_REPORT',
    'system',
    format('Project "%s" verified and completed (%s/%s mandatory requirements verified).',
      v_proj.name, v_verified_mandatory, v_total_mandatory),
    v_report
  );

  PERFORM set_config('app.devbridge_tx_finalizing', 'true', true);

  UPDATE public.projects
  SET status = 'COMPLETED',
      verification_summary = v_summary
  WHERE id = v_proj.id
    AND owner_id = v_uid
  RETURNING * INTO v_proj;

  RETURN v_proj;
END;
$$;

REVOKE ALL ON FUNCTION public.finalize_project_verified_tx(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalize_project_verified_tx(uuid, jsonb) TO authenticated;

