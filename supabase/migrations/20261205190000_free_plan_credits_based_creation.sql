-- Forward migration: Replace Free 1-lifetime-project block with credit-based eligibility
-- (preserving lifetime free_projects_created history, Premium monthly quotas, ownership checks,
-- server-controlled stage charges, and making create_project_safe idempotent per owner + project_key).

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

  SELECT *
  INTO v_wallet
  FROM public.token_wallets
  WHERE user_id = NEW.owner_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  -- Minimum planning stage cost in debit_project_credits_safe is 500 DevBridge credits
  IF COALESCE(v_wallet.balance, 0) < 500 THEN
    RAISE EXCEPTION 'INSUFFICIENT_DEVBRIDGE_CREDITS';
  END IF;

  IF v_sub.plan_tier = 'free' THEN
    -- Free users may create additional projects while sufficient DevBridge credits remain;
    -- free_projects_created is preserved monotonically as lifetime history.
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

-- Idempotent project creation wrapper: double clicks and retries with the same p_project_key
-- recover and return the single owner project without duplicating rows or incrementing counters.
CREATE OR REPLACE FUNCTION public.create_project_safe(
  p_project_key text,
  p_name text,
  p_description text,
  p_requirements jsonb,
  p_approved_workspace_ref text
)
RETURNS public.projects
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_created public.projects;
  v_clean_key text := trim(COALESCE(p_project_key, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  IF length(v_clean_key) < 2 OR length(v_clean_key) > 128 THEN
    RAISE EXCEPTION 'INVALID_PROJECT_KEY';
  END IF;

  SELECT *
  INTO v_created
  FROM public.projects
  WHERE project_key = v_clean_key
    AND owner_id = v_uid;

  IF FOUND THEN
    RETURN v_created;
  END IF;

  BEGIN
    INSERT INTO public.projects (
      project_key,
      owner_id,
      name,
      description,
      requirements,
      approved_workspace_ref
    )
    VALUES (
      v_clean_key,
      v_uid,
      p_name,
      COALESCE(p_description, ''),
      COALESCE(p_requirements, '[]'::jsonb),
      p_approved_workspace_ref
    )
    RETURNING * INTO v_created;

    RETURN v_created;
  EXCEPTION
    WHEN unique_violation THEN
      SELECT *
      INTO v_created
      FROM public.projects
      WHERE project_key = v_clean_key
        AND owner_id = v_uid;
      IF FOUND THEN
        RETURN v_created;
      END IF;
      RAISE;
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.create_project_safe(text, text, text, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_project_safe(text, text, text, jsonb, text) TO authenticated;

