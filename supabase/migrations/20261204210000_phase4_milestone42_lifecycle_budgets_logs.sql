-- Milestone 4.2: Persistent project lifecycle, execution time budgets,
-- automatic budget pause, unforgeable local workspace flag, and structured activity logs.

ALTER TABLE public.projects
  DROP CONSTRAINT IF EXISTS projects_status_check;

ALTER TABLE public.projects
  ADD CONSTRAINT projects_status_check
  CHECK (status IN ('ACTIVE', 'READY', 'RUNNING', 'PAUSED', 'COMPLETED', 'ARCHIVED', 'CANCELLED'));

ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS target_duration_minutes integer NOT NULL DEFAULT 0 CHECK (target_duration_minutes >= 0),
  ADD COLUMN IF NOT EXISTS elapsed_seconds bigint NOT NULL DEFAULT 0 CHECK (elapsed_seconds >= 0),
  ADD COLUMN IF NOT EXISTS last_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS budget_exceeded_at timestamptz,
  ADD COLUMN IF NOT EXISTS local_workspace_verified boolean NOT NULL DEFAULT false;

ALTER TABLE public.communication_events
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_comm_events_project_created
  ON public.communication_events(project_id, created_at DESC);

CREATE OR REPLACE FUNCTION private.enforce_project_limits_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_ref text := trim(COALESCE(NEW.approved_workspace_ref, ''));
  v_allowed boolean := false;
  v_delta bigint := 0;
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

    -- Accumulate restart-safe elapsed seconds whenever leaving or heartbeating RUNNING
    IF OLD.status = 'RUNNING' AND OLD.last_started_at IS NOT NULL THEN
      v_delta := GREATEST(0, floor(extract(epoch FROM (now() - OLD.last_started_at)))::bigint);
      NEW.elapsed_seconds := GREATEST(OLD.elapsed_seconds, NEW.elapsed_seconds) + v_delta;
    END IF;

    IF NEW.status = 'RUNNING' THEN
      NEW.last_started_at := now();
      IF NEW.target_duration_minutes > 0 AND NEW.elapsed_seconds >= (NEW.target_duration_minutes * 60) THEN
        NEW.status := 'PAUSED';
        NEW.last_started_at := NULL;
        NEW.budget_exceeded_at := COALESCE(OLD.budget_exceeded_at, now());
      END IF;
    ELSE
      NEW.last_started_at := NULL;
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

  IF v_sub.plan_tier = 'free' THEN
    IF v_sub.free_projects_created >= 1 THEN
      RAISE EXCEPTION 'FREE_LIFETIME_PROJECT_LIMIT_REACHED';
    END IF;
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

