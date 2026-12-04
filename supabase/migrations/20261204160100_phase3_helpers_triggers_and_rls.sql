-- Milestone 3.1: Private security-definer helpers, auth provisioning trigger,
-- immutable ownership & subscription limit triggers, restricted RPCs, and RLS policies.

-- 1. Private admin check helper (not in exposed public schema)
CREATE OR REPLACE FUNCTION private.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = (SELECT auth.uid())
      AND role = 'admin'
  );
$$;

REVOKE ALL ON FUNCTION private.is_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_admin() FROM anon;
GRANT EXECUTE ON FUNCTION private.is_admin() TO authenticated;

-- 2. Auth provisioning trigger on auth.users (Free: 100K tokens, 1 lifetime project)
CREATE OR REPLACE FUNCTION private.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.profiles (id, email, display_name, avatar_url, role)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', split_part(COALESCE(NEW.email, ''), '@', 1)),
    NEW.raw_user_meta_data->>'avatar_url',
    'owner'
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.subscriptions (
    user_id,
    plan_tier,
    status,
    price_inr,
    monthly_token_limit,
    project_limit,
    active_sessions_limit,
    free_projects_created
  )
  VALUES (NEW.id, 'free', 'active', 0, 100000, 1, 1, 0)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.token_wallets (user_id, balance, lifetime_granted, lifetime_consumed)
  VALUES (NEW.id, 100000, 100000, 0)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.token_ledger (user_id, source, delta_tokens, idempotency_key)
  VALUES (NEW.id, 'signup_grant', 100000, 'signup_grant:' || NEW.id::text)
  ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.handle_new_user() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION private.handle_new_user();

-- 3. Prevent client-side role or identity mutation on profiles
CREATE OR REPLACE FUNCTION private.protect_profile_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF (SELECT auth.uid()) IS NOT NULL AND NOT private.is_admin() THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'PROFILE_ID_IMMUTABLE';
    END IF;
    IF NEW.role IS DISTINCT FROM OLD.role THEN
      RAISE EXCEPTION 'ROLE_ESCALATION_FORBIDDEN';
    END IF;
  END IF;
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.protect_profile_columns() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_protect_profile_columns ON public.profiles;
CREATE TRIGGER trg_protect_profile_columns
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.protect_profile_columns();

-- 4. Atomic subscription project-limit enforcement & immutable project ownership
CREATE OR REPLACE FUNCTION private.enforce_project_limits_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_active_count integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
      RAISE EXCEPTION 'PROJECT_OWNERSHIP_IMMUTABLE';
    END IF;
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

  IF v_sub.plan_tier = 'free' THEN
    IF v_sub.free_projects_created >= 1 THEN
      RAISE EXCEPTION 'FREE_LIFETIME_PROJECT_LIMIT_REACHED';
    END IF;
    UPDATE public.subscriptions
    SET free_projects_created = free_projects_created + 1,
        updated_at = now()
    WHERE user_id = NEW.owner_id;
  ELSE
    SELECT COUNT(*)
    INTO v_active_count
    FROM public.projects
    WHERE owner_id = NEW.owner_id
      AND status = 'ACTIVE';

    IF v_active_count >= v_sub.project_limit THEN
      RAISE EXCEPTION 'PREMIUM_PROJECT_LIMIT_REACHED';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enforce_project_limits_and_ownership() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_enforce_project_limits_and_ownership ON public.projects;
CREATE TRIGGER trg_enforce_project_limits_and_ownership
  BEFORE INSERT OR UPDATE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_project_limits_and_ownership();

-- 5. Restricted authenticated RPC for project creation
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
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;

  INSERT INTO public.projects (
    project_key,
    owner_id,
    name,
    description,
    requirements,
    approved_workspace_ref
  )
  VALUES (
    p_project_key,
    v_uid,
    p_name,
    COALESCE(p_description, ''),
    COALESCE(p_requirements, '[]'::jsonb),
    p_approved_workspace_ref
  )
  RETURNING * INTO v_created;

  RETURN v_created;
END;
$$;

REVOKE ALL ON FUNCTION public.create_project_safe(text, text, text, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_project_safe(text, text, text, jsonb, text) TO authenticated;

-- 6. Enable RLS on all public tables & revoke anon access
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;

GRANT SELECT, UPDATE ON public.profiles TO authenticated;
GRANT SELECT ON public.subscriptions, public.token_wallets, public.token_ledger TO authenticated;
GRANT SELECT, INSERT ON public.upi_payments TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.projects, public.plans, public.tasks, public.reports, public.reviews, public.communication_events TO authenticated;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.token_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.token_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upi_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.communication_events ENABLE ROW LEVEL SECURITY;

-- profiles policies
CREATE POLICY "profiles_select_own_or_admin"
  ON public.profiles FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "profiles_update_own"
  ON public.profiles FOR UPDATE TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));

-- subscriptions, token_wallets, token_ledger (read-only to owner/admin; server-only writes)
CREATE POLICY "subscriptions_select_own_or_admin"
  ON public.subscriptions FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "token_wallets_select_own_or_admin"
  ON public.token_wallets FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "token_ledger_select_own_or_admin"
  ON public.token_ledger FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR private.is_admin());

-- upi_payments (owner can read and submit pending requests only)
CREATE POLICY "upi_payments_select_own_or_admin"
  ON public.upi_payments FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "upi_payments_insert_own_pending"
  ON public.upi_payments FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND status = 'pending'
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
  );

-- projects & child coordination tables (strict owner_id isolation + admin read)
CREATE POLICY "projects_select_own_or_admin"
  ON public.projects FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "projects_insert_own"
  ON public.projects FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "projects_update_own"
  ON public.projects FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "plans_select_own_or_admin"
  ON public.plans FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "plans_insert_own"
  ON public.plans FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "plans_update_own"
  ON public.plans FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "tasks_select_own_or_admin"
  ON public.tasks FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "tasks_insert_own"
  ON public.tasks FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "tasks_update_own"
  ON public.tasks FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "reports_select_own_or_admin"
  ON public.reports FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "reports_insert_own"
  ON public.reports FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "reports_update_own"
  ON public.reports FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "reviews_select_own_or_admin"
  ON public.reviews FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "reviews_insert_own"
  ON public.reviews FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "reviews_update_own"
  ON public.reviews FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "comm_events_select_own_or_admin"
  ON public.communication_events FOR SELECT TO authenticated
  USING (owner_id = (SELECT auth.uid()) OR private.is_admin());

CREATE POLICY "comm_events_insert_own"
  ON public.communication_events FOR INSERT TO authenticated
  WITH CHECK (owner_id = (SELECT auth.uid()));

CREATE POLICY "comm_events_update_own"
  ON public.communication_events FOR UPDATE TO authenticated
  USING (owner_id = (SELECT auth.uid()))
  WITH CHECK (owner_id = (SELECT auth.uid()));

