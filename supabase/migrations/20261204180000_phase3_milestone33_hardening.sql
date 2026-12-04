-- Milestone 3.3 Hardening:
-- 1. Move debit_devbridge_credits to private schema (service_role only; zero client access),
--    lock token_wallets FOR UPDATE before idempotency check, and validate task_id ownership.
-- 2. Make release_active_session and submit_upi_payment SECURITY INVOKER with strict RLS.
-- 3. Enforce monotonic monthly Premium project counter (immune to project deletion).
-- 4. Harden active_sessions (check subscription active & profile not suspended, return boolean FOUND).
-- 5. Create private 'upi-proofs' storage bucket with user-folder + admin RLS and validate proof paths.

-- 1. Monotonic monthly Premium project counter on subscriptions
ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS premium_projects_created_in_period integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION private.enforce_project_limits_and_ownership()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sub public.subscriptions%ROWTYPE;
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

-- 2. Hardened register_active_session (checks active subscription & non-suspended profile)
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
  v_profile_status text;
  v_active_count integer;
  v_exists boolean;
  v_ttl integer := GREATEST(60, LEAST(COALESCE(p_ttl_seconds, 1800), 86400));
  v_key text := trim(COALESCE(p_session_key, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  IF length(v_key) < 4 OR length(v_key) > 128 THEN
    RAISE EXCEPTION 'INVALID_SESSION_KEY';
  END IF;
  IF p_client_type NOT IN ('extension', 'admin', 'mcp') THEN
    RAISE EXCEPTION 'INVALID_CLIENT_TYPE';
  END IF;

  SELECT status INTO v_profile_status
  FROM public.profiles
  WHERE id = v_uid;

  IF NOT FOUND OR v_profile_status <> 'active' THEN
    RAISE EXCEPTION 'ACCOUNT_SUSPENDED_OR_MISSING';
  END IF;

  SELECT *
  INTO v_sub
  FROM public.subscriptions
  WHERE user_id = v_uid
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
    WHERE user_id = v_uid
    RETURNING * INTO v_sub;
  END IF;

  DELETE FROM public.active_sessions
  WHERE user_id = v_uid AND expires_at <= now();

  SELECT EXISTS (
    SELECT 1 FROM public.active_sessions
    WHERE user_id = v_uid AND session_key = v_key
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
  VALUES (v_uid, v_key, p_client_type, now(), now() + make_interval(secs => v_ttl))
  ON CONFLICT (user_id, session_key)
  DO UPDATE SET
    client_type = EXCLUDED.client_type,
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

-- 3. Convert release_active_session to SECURITY INVOKER + narrow DELETE RLS
GRANT DELETE ON public.active_sessions TO authenticated;

DROP POLICY IF EXISTS "active_sessions_delete_own" ON public.active_sessions;
CREATE POLICY "active_sessions_delete_own"
  ON public.active_sessions FOR DELETE TO authenticated
  USING (user_id = (SELECT auth.uid()));

CREATE OR REPLACE FUNCTION public.release_active_session(p_session_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_deleted integer := 0;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'AUTHENTICATION_REQUIRED';
  END IF;
  DELETE FROM public.active_sessions
  WHERE user_id = v_uid AND session_key = trim(COALESCE(p_session_key, ''));
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted > 0;
END;
$$;

-- 4. Private UPI proof storage bucket & RLS
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'upi-proofs',
  'upi-proofs',
  false,
  5242880,
  ARRAY['image/png', 'image/jpeg', 'image/webp', 'application/pdf']
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = 5242880,
  allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

DROP POLICY IF EXISTS "upi_proofs_insert_own" ON storage.objects;
CREATE POLICY "upi_proofs_insert_own"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'upi-proofs'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

DROP POLICY IF EXISTS "upi_proofs_select_own_or_admin" ON storage.objects;
CREATE POLICY "upi_proofs_select_own_or_admin"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'upi-proofs'
    AND (
      (storage.foldername(name))[1] = (SELECT auth.uid())::text
      OR private.is_admin()
    )
  );

DROP POLICY IF EXISTS "upi_proofs_delete_own" ON storage.objects;
CREATE POLICY "upi_proofs_delete_own"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'upi-proofs'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

-- 5. Convert submit_upi_payment to SECURITY INVOKER with strict INSERT RLS & path validation
GRANT INSERT ON public.upi_payments TO authenticated;

DROP POLICY IF EXISTS "upi_payments_insert_own_pending" ON public.upi_payments;
CREATE POLICY "upi_payments_insert_own_pending"
  ON public.upi_payments FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND status = 'pending'
    AND amount_inr = 199
    AND tokens_requested = 1000000
    AND plan_tier = 'premium'
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND admin_note IS NULL
    AND payment_date IS NOT NULL
    AND payment_date <= CURRENT_DATE
    AND (
      proof_storage_path IS NULL
      OR proof_storage_path ~ ('^' || (SELECT auth.uid())::text || '/[A-Za-z0-9._-]{1,128}$')
    )
  );

CREATE OR REPLACE FUNCTION public.submit_upi_payment(
  p_utr_reference text,
  p_amount_inr integer,
  p_payment_date date,
  p_proof_storage_path text DEFAULT NULL
)
RETURNS public.upi_payments
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_utr text := upper(trim(COALESCE(p_utr_reference, '')));
  v_proof text := NULLIF(trim(COALESCE(p_proof_storage_path, '')), '');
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
  IF v_proof IS NOT NULL THEN
    IF v_proof LIKE '%..%' OR v_proof LIKE '%://%' OR v_proof !~ ('^' || v_uid::text || '/[A-Za-z0-9._-]{1,128}$') THEN
      RAISE EXCEPTION 'INVALID_PROOF_STORAGE_PATH';
    END IF;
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
    v_proof,
    'pending'
  )
  RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

-- 6. Reset monthly project counter on new Premium approval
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
        premium_projects_created_in_period = 0,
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

-- 7. Remove public.debit_devbridge_credits and replace with trusted private.debit_devbridge_credits (service_role only)
DROP FUNCTION IF EXISTS public.debit_devbridge_credits(uuid, uuid, bigint, text, text, text, integer, integer, integer);

CREATE OR REPLACE FUNCTION private.debit_devbridge_credits(
  p_user_id uuid,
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
  v_wallet public.token_wallets%ROWTYPE;
  v_existing public.token_ledger%ROWTYPE;
  v_key text := trim(COALESCE(p_idempotency_key, ''));
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'USER_ID_REQUIRED';
  END IF;
  IF p_project_id IS NULL THEN
    RAISE EXCEPTION 'PROJECT_ID_REQUIRED';
  END IF;
  IF p_credits IS NULL OR p_credits <= 0 THEN
    RAISE EXCEPTION 'INVALID_CREDIT_AMOUNT';
  END IF;
  IF length(v_key) < 4 OR length(v_key) > 128 THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY';
  END IF;
  IF p_source NOT IN ('codex_exec', 'antigravity_run') THEN
    RAISE EXCEPTION 'INVALID_DEBIT_SOURCE';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.projects WHERE id = p_project_id AND owner_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND_OR_FORBIDDEN';
  END IF;

  IF p_task_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.tasks
      WHERE id = p_task_id AND project_id = p_project_id AND owner_id = p_user_id
    ) THEN
      RAISE EXCEPTION 'TASK_NOT_FOUND_OR_FORBIDDEN';
    END IF;
  END IF;

  -- Lock wallet BEFORE checking idempotency_key so concurrent replays serialize cleanly
  SELECT *
  INTO v_wallet
  FROM public.token_wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'WALLET_NOT_FOUND';
  END IF;

  SELECT * INTO v_existing
  FROM public.token_ledger
  WHERE idempotency_key = v_key;

  IF FOUND THEN
    IF v_existing.user_id <> p_user_id THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT';
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent_replay', true,
      'balance', v_wallet.balance,
      'lifetime_consumed', v_wallet.lifetime_consumed
    );
  END IF;

  IF v_wallet.balance < p_credits THEN
    RAISE EXCEPTION 'INSUFFICIENT_DEVBRIDGE_CREDITS';
  END IF;

  UPDATE public.token_wallets
  SET balance = balance - p_credits,
      lifetime_consumed = lifetime_consumed + p_credits,
      updated_at = now()
  WHERE user_id = p_user_id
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
    p_user_id,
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

REVOKE ALL ON FUNCTION private.debit_devbridge_credits(uuid, uuid, uuid, bigint, text, text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.debit_devbridge_credits(uuid, uuid, uuid, bigint, text, text, text, integer, integer, integer) TO service_role;

