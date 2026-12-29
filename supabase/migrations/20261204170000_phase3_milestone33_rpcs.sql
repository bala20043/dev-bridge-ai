-- Milestone 3.3: Active-session tracking, subscription expiry + monthly project limits,
-- UPI payment submission & admin approval RPCs, and atomic DevBridge credit debit RPC.

CREATE TABLE IF NOT EXISTS public.active_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  session_key text NOT NULL,
  client_type text NOT NULL CHECK (client_type IN ('extension', 'admin', 'mcp')),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (user_id, session_key)
);

CREATE INDEX IF NOT EXISTS idx_active_sessions_user_exp
  ON public.active_sessions(user_id, expires_at);

REVOKE ALL ON public.active_sessions FROM PUBLIC, anon;
GRANT SELECT ON public.active_sessions TO authenticated;
ALTER TABLE public.active_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "active_sessions_select_own_or_admin"
  ON public.active_sessions FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR private.is_admin());

ALTER TABLE public.upi_payments
  ADD COLUMN IF NOT EXISTS plan_tier text NOT NULL DEFAULT 'premium' CHECK (plan_tier = 'premium'),
  ADD COLUMN IF NOT EXISTS payment_date date,
  ADD COLUMN IF NOT EXISTS admin_note text;

ALTER TABLE public.token_ledger
  ADD COLUMN IF NOT EXISTS provider_name text;

-- Harden subscription expiry & Premium monthly project allowance
CREATE OR REPLACE FUNCTION private.enforce_project_limits_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
  v_monthly_count integer;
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

  -- Auto-downgrade expired Premium subscriptions before checking project creation
  IF v_sub.plan_tier = 'premium' AND v_sub.period_end IS NOT NULL AND v_sub.period_end <= now() THEN
    UPDATE public.subscriptions
    SET plan_tier = 'free',
        price_inr = 0,
        monthly_token_limit = 100000,
        project_limit = 1,
        active_sessions_limit = 1,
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
    SELECT COUNT(*)
    INTO v_monthly_count
    FROM public.projects
    WHERE owner_id = NEW.owner_id
      AND created_at >= v_sub.period_start
      AND (v_sub.period_end IS NULL OR created_at < v_sub.period_end);

    IF v_monthly_count >= v_sub.project_limit THEN
      RAISE EXCEPTION 'PREMIUM_PROJECT_LIMIT_REACHED';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Active session registration & release RPCs
CREATE OR REPLACE FUNCTION public.register_active_session(
  p_session_key text,
  p_client_type text DEFAULT 'extension',
  p_ttl_seconds integer DEFAULT 1800
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sub public.subscriptions%ROWTYPE;
  v_active_count integer;
  v_exists boolean;
  v_ttl integer := GREATEST(60, LEAST(COALESCE(p_ttl_seconds, 1800), 86400));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF p_session_key IS NULL OR length(trim(p_session_key)) < 4 THEN
    RAISE EXCEPTION 'INVALID_SESSION_KEY';
  END IF;

  SELECT *
  INTO v_sub
  FROM public.subscriptions
  WHERE user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SUBSCRIPTION_NOT_FOUND';
  END IF;

  IF v_sub.plan_tier = 'premium' AND v_sub.period_end IS NOT NULL AND v_sub.period_end <= now() THEN
    UPDATE public.subscriptions
    SET plan_tier = 'free',
        price_inr = 0,
        monthly_token_limit = 100000,
        project_limit = 1,
        active_sessions_limit = 1,
        updated_at = now()
    WHERE user_id = v_uid
    RETURNING * INTO v_sub;
  END IF;

  DELETE FROM public.active_sessions
  WHERE user_id = v_uid AND expires_at <= now();

  SELECT EXISTS (
    SELECT 1 FROM public.active_sessions
    WHERE user_id = v_uid AND session_key = trim(p_session_key)
  ) INTO v_exists;

  IF NOT v_exists THEN
    SELECT COUNT(*) INTO v_active_count
    FROM public.active_sessions
    WHERE user_id = v_uid AND expires_at > now();

    IF v_active_count >= v_sub.active_sessions_limit THEN
      RAISE EXCEPTION 'ACTIVE_SESSION_LIMIT_REACHED';
    END IF;
  END IF;

  INSERT INTO public.active_sessions (user_id, session_key, client_type, last_seen_at, expires_at)
  VALUES (v_uid, trim(p_session_key), p_client_type, now(), now() + make_interval(secs => v_ttl))
  ON CONFLICT (user_id, session_key)
  DO UPDATE SET
    last_seen_at = now(),
    expires_at = now() + make_interval(secs => v_ttl);

  SELECT COUNT(*) INTO v_active_count
  FROM public.active_sessions
  WHERE user_id = v_uid AND expires_at > now();

  RETURN jsonb_build_object(
    'ok', true,
    'active_sessions', v_active_count,
    'active_sessions_limit', v_sub.active_sessions_limit,
    'plan_tier', v_sub.plan_tier
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.release_active_session(p_session_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  DELETE FROM public.active_sessions
  WHERE user_id = v_uid AND session_key = trim(COALESCE(p_session_key, ''));
  RETURN true;
END;
$$;

-- Secure UPI payment submission (server controls amount=199 and tokens=1000000)
CREATE OR REPLACE FUNCTION public.submit_upi_payment(
  p_utr_reference text,
  p_amount_inr integer,
  p_payment_date date,
  p_proof_storage_path text DEFAULT NULL
)
RETURNS public.upi_payments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_utr text := upper(trim(COALESCE(p_utr_reference, '')));
  v_row public.upi_payments;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF length(v_utr) < 6 OR v_utr !~ '^[A-Z0-9_-]{6,64}$' THEN
    RAISE EXCEPTION 'INVALID_UTR_REFERENCE';
  END IF;
  IF p_amount_inr IS DISTINCT FROM 199 THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_AMOUNT';
  END IF;
  IF p_payment_date IS NULL OR p_payment_date > CURRENT_DATE THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_DATE';
  END IF;

  INSERT INTO public.upi_payments (
    user_id,
    utr_reference,
    amount_inr,
    tokens_requested,
    plan_tier,
    payment_date,
    proof_storage_path,
    status
  )
  VALUES (
    v_uid,
    v_utr,
    199,
    1000000,
    'premium',
    p_payment_date,
    NULLIF(trim(COALESCE(p_proof_storage_path, '')), ''),
    'pending'
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

-- Server-verified Admin-only UPI review RPC (prevents self-approval & duplicate credits)
CREATE OR REPLACE FUNCTION public.review_upi_payment(
  p_payment_id uuid,
  p_decision text,
  p_admin_note text DEFAULT ''
)
RETURNS public.upi_payments
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_admin_uid uuid := (SELECT auth.uid());
  v_pay public.upi_payments;
  v_decision text := lower(trim(COALESCE(p_decision, '')));
BEGIN
  IF v_admin_uid IS NULL OR NOT private.is_admin() THEN
    RAISE EXCEPTION 'ADMIN_REQUIRED';
  END IF;

  IF v_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_DECISION';
  END IF;

  SELECT *
  INTO v_pay
  FROM public.upi_payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PAYMENT_NOT_FOUND';
  END IF;

  IF v_pay.user_id = v_admin_uid THEN
    RAISE EXCEPTION 'SELF_APPROVAL_FORBIDDEN';
  END IF;

  IF v_pay.status <> 'pending' THEN
    RAISE EXCEPTION 'PAYMENT_ALREADY_REVIEWED';
  END IF;

  UPDATE public.upi_payments
  SET status = v_decision,
      reviewed_by = v_admin_uid,
      reviewed_at = now(),
      admin_note = NULLIF(trim(COALESCE(p_admin_note, '')), '')
  WHERE id = p_payment_id
  RETURNING * INTO v_pay;

  IF v_decision = 'approved' THEN
    UPDATE public.subscriptions
    SET plan_tier = 'premium',
        status = 'active',
        price_inr = 199,
        monthly_token_limit = 1000000,
        project_limit = 10,
        active_sessions_limit = 3,
        period_start = now(),
        period_end = now() + interval '30 days',
        updated_at = now()
    WHERE user_id = v_pay.user_id;

    UPDATE public.token_wallets
    SET balance = balance + 1000000,
        lifetime_granted = lifetime_granted + 1000000,
        updated_at = now()
    WHERE user_id = v_pay.user_id;

    INSERT INTO public.token_ledger (
      user_id,
      source,
      delta_tokens,
      provider_name,
      idempotency_key
    )
    VALUES (
      v_pay.user_id,
      'upi_topup',
      1000000,
      'devbridge_system',
      'upi_topup:' || p_payment_id::text
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  RETURN v_pay;
END;
$$;

-- Atomic DevBridge credit debit RPC (separates DevBridge credits from provider tokens)
CREATE OR REPLACE FUNCTION public.debit_devbridge_credits(
  p_project_id uuid,
  p_task_id uuid,
  p_credits bigint,
  p_idempotency_key text,
  p_source text DEFAULT 'codex_exec',
  p_provider_name text DEFAULT 'codex_subscription',
  p_provider_input_tokens integer DEFAULT 0,
  p_provider_cached_tokens integer DEFAULT 0,
  p_provider_output_tokens integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_wallet public.token_wallets%ROWTYPE;
  v_existing public.token_ledger%ROWTYPE;
  v_key text := trim(COALESCE(p_idempotency_key, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF p_credits IS NULL OR p_credits <= 0 THEN
    RAISE EXCEPTION 'INVALID_CREDIT_AMOUNT';
  END IF;
  IF length(v_key) < 4 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY';
  END IF;
  IF p_source NOT IN ('codex_exec', 'antigravity_run') THEN
    RAISE EXCEPTION 'INVALID_DEBIT_SOURCE';
  END IF;

  IF p_project_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.projects WHERE id = p_project_id AND owner_id = v_uid
    ) THEN
      RAISE EXCEPTION 'PROJECT_NOT_FOUND_OR_FORBIDDEN';
    END IF;
  END IF;

  SELECT * INTO v_existing
  FROM public.token_ledger
  WHERE idempotency_key = v_key;

  IF FOUND THEN
    IF v_existing.user_id <> v_uid THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT';
    END IF;
    SELECT * INTO v_wallet FROM public.token_wallets WHERE user_id = v_uid;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'balance', v_wallet.balance,
      'lifetime_consumed', v_wallet.lifetime_consumed
    );
  END IF;

  SELECT *
  INTO v_wallet
  FROM public.token_wallets
  WHERE user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  IF v_wallet.balance < p_credits THEN
    RAISE EXCEPTION 'INSUFFICIENT_DEVBRIDGE_CREDITS';
  END IF;

  UPDATE public.token_wallets
  SET balance = balance - p_credits,
      lifetime_consumed = lifetime_consumed + p_credits,
      updated_at = now()
  WHERE user_id = v_uid
  RETURNING * INTO v_wallet;

  INSERT INTO public.token_ledger (
    user_id,
    project_id,
    task_id,
    source,
    delta_tokens,
    input_tokens,
    cached_input_tokens,
    output_tokens,
    provider_name,
    idempotency_key
  )
  VALUES (
    v_uid,
    p_project_id,
    p_task_id,
    p_source,
    -p_credits,
    GREATEST(0, COALESCE(p_provider_input_tokens, 0)),
    GREATEST(0, COALESCE(p_provider_cached_tokens, 0)),
    GREATEST(0, COALESCE(p_provider_output_tokens, 0)),
    NULLIF(trim(COALESCE(p_provider_name, '')), ''),
    v_key
  );

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent_replay', false,
    'balance', v_wallet.balance,
    'lifetime_consumed', v_wallet.lifetime_consumed
  );
END;
$$;

REVOKE ALL ON FUNCTION public.register_active_session(text, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_active_session(text, text, integer) TO authenticated;

REVOKE ALL ON FUNCTION public.release_active_session(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_active_session(text) TO authenticated;

REVOKE ALL ON FUNCTION public.submit_upi_payment(text, integer, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_upi_payment(text, integer, date, text) TO authenticated;

REVOKE ALL ON FUNCTION public.review_upi_payment(uuid, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_upi_payment(uuid, text, text) TO authenticated;

REVOKE ALL ON FUNCTION public.debit_devbridge_credits(uuid, uuid, bigint, text, text, text, integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.debit_devbridge_credits(uuid, uuid, bigint, text, text, text, integer, integer, integer) TO authenticated;

