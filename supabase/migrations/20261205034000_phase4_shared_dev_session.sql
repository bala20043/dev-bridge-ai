-- Milestone 4.5 fix: Clean up legacy per-provider extension session keys (ext-chatgpt-*, ext-antigravity-*)
-- when registering a unified extension development session (ext-dev-*), while preserving
-- Free (1) and Premium (3) active session limits across distinct clients/devices.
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

  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = v_uid) THEN
    RAISE EXCEPTION 'ACCOUNT_MISSING';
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
  WHERE user_id = v_uid
    AND (
      expires_at <= now()
      OR (v_key LIKE 'ext-dev-%' AND (session_key LIKE 'ext-chatgpt-%' OR session_key LIKE 'ext-antigravity-%'))
    );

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

