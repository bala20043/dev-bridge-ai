-- Milestone 3.4: Server-validated task state transitions, approved workspace path validation,
-- optimistic version conflict detection, immutable child ownership, and planning_requests table.

-- 1. Optimistic version columns on projects & tasks
ALTER TABLE public.projects
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

ALTER TABLE public.tasks
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

-- 2. Harden project trigger: workspace path validation + version increment + monotonic limits
CREATE OR REPLACE FUNCTION private.enforce_project_limits_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_ref text := trim(COALESCE(NEW.approved_workspace_ref, ''));
BEGIN
  IF length(v_ref) < 2 OR v_ref LIKE '%..%' OR v_ref ~ '[\x00-\x1F]' THEN
    RAISE EXCEPTION 'INVALID_WORKSPACE_REF';
  END IF;
  NEW.approved_workspace_ref = v_ref;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      RAISE EXCEPTION 'PROJECT_OWNERSHIP_IMMUTABLE';
    END IF;
    NEW.version = OLD.version + 1;
    NEW.updated_at = now();
    RETURN NEW;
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

-- 3. Server-validated task state transitions & immutable ownership
CREATE OR REPLACE FUNCTION private.enforce_task_state_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_allowed boolean := false;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'TASK_OWNERSHIP_IMMUTABLE';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_allowed := CASE OLD.status
      WHEN 'CREATED' THEN NEW.status IN ('READY', 'CANCELLED')
      WHEN 'READY' THEN NEW.status IN ('CLAIMED', 'BLOCKED', 'CANCELLED')
      WHEN 'CLAIMED' THEN NEW.status IN ('IN_PROGRESS', 'BLOCKED', 'FAILED', 'CANCELLED')
      WHEN 'IN_PROGRESS' THEN NEW.status IN ('TESTING', 'BLOCKED', 'FAILED', 'CANCELLED')
      WHEN 'TESTING' THEN NEW.status IN ('WAITING_FOR_REVIEW', 'BLOCKED', 'FAILED', 'CANCELLED')
      WHEN 'WAITING_FOR_REVIEW' THEN NEW.status IN ('COMPLETED', 'READY', 'BLOCKED', 'FAILED')
      WHEN 'COMPLETED' THEN false
      WHEN 'FAILED' THEN NEW.status IN ('READY', 'CANCELLED')
      WHEN 'BLOCKED' THEN NEW.status IN ('READY', 'CANCELLED')
      WHEN 'CANCELLED' THEN false
      ELSE false
    END;

    IF NOT v_allowed THEN
      RAISE EXCEPTION 'INVALID_STATE_TRANSITION: % -> %', OLD.status, NEW.status;
    END IF;
  END IF;

  NEW.version = OLD.version + 1;
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_task_state_and_ownership() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_enforce_task_state_and_ownership ON public.tasks;
CREATE TRIGGER trg_enforce_task_state_and_ownership
  BEFORE UPDATE ON public.tasks
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_task_state_and_ownership();

-- 4. Immutable ownership on plans, reports, reviews
CREATE OR REPLACE FUNCTION private.enforce_child_ownership_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    RAISE EXCEPTION 'CHILD_OWNERSHIP_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_child_ownership_immutable() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_plans_immutable ON public.plans;
CREATE TRIGGER trg_plans_immutable
  BEFORE UPDATE ON public.plans
  FOR EACH ROW EXECUTE FUNCTION private.enforce_child_ownership_immutable();

DROP TRIGGER IF EXISTS trg_reports_immutable ON public.reports;
CREATE TRIGGER trg_reports_immutable
  BEFORE UPDATE ON public.reports
  FOR EACH ROW EXECUTE FUNCTION private.enforce_child_ownership_immutable();

DROP TRIGGER IF EXISTS trg_reviews_immutable ON public.reviews;
CREATE TRIGGER trg_reviews_immutable
  BEFORE UPDATE ON public.reviews
  FOR EACH ROW EXECUTE FUNCTION private.enforce_child_ownership_immutable();

-- 5. Planning requests table connecting extension project creation to local MCP planning
CREATE TABLE IF NOT EXISTS public.planning_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  request_key text NOT NULL,
  goal_summary text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED')),
  idempotency_key text NOT NULL,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (project_id, owner_id) REFERENCES public.projects(id, owner_id) ON DELETE CASCADE,
  UNIQUE (project_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_planning_requests_project_owner
  ON public.planning_requests(project_id, owner_id, status);

REVOKE ALL ON public.planning_requests FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON public.planning_requests TO authenticated;
ALTER TABLE public.planning_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "planning_requests_select_own_or_admin" ON public.planning_requests;
CREATE POLICY "planning_requests_select_own_or_admin"
  ON public.planning_requests FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

DROP POLICY IF EXISTS "planning_requests_insert_own" ON public.planning_requests;
CREATE POLICY "planning_requests_insert_own"
  ON public.planning_requests FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()) AND status = 'PENDING');

DROP POLICY IF EXISTS "planning_requests_update_own" ON public.planning_requests;
CREATE POLICY "planning_requests_update_own"
  ON public.planning_requests FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

