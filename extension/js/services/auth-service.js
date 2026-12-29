(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function getSupabaseConfig() {
    const cfg = DevBridge.Config && DevBridge.Config.SUPABASE;
    if (!cfg || !cfg.URL || !cfg.PUBLISHABLE_KEY) {
      throw new Error('Supabase publishable configuration missing.');
    }
    return cfg;
  }

  function base64UrlEncode(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function generatePkcePair() {
    const verifierBytes = new Uint8Array(48);
    global.crypto.getRandomValues(verifierBytes);
    const codeVerifier = base64UrlEncode(verifierBytes);
    const encoded = new TextEncoder().encode(codeVerifier);
    const digest = await global.crypto.subtle.digest('SHA-256', encoded);
    const codeChallenge = base64UrlEncode(new Uint8Array(digest));
    return { codeVerifier, codeChallenge };
  }

  async function supabaseRequest(path, options) {
    const { URL, PUBLISHABLE_KEY } = getSupabaseConfig();
    const headers = Object.assign(
      {
        apikey: PUBLISHABLE_KEY,
        'Content-Type': 'application/json'
      },
      (options && options.headers) || {}
    );
    const res = await global.fetch(`${URL}${path}`, {
      method: (options && options.method) || 'GET',
      headers,
      body: options && options.body ? JSON.stringify(options.body) : undefined
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    return { ok: res.ok, status: res.status, data };
  }

  async function fetchOwnerProfileAndWallet(accessToken, userId) {
    const authHeaders = { Authorization: `Bearer ${accessToken}` };
    const [profRes, subRes, walletRes] = await Promise.all([
      supabaseRequest(`/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id,email,display_name,avatar_url,role`, {
        headers: authHeaders
      }),
      supabaseRequest(`/rest/v1/subscriptions?user_id=eq.${encodeURIComponent(userId)}&select=plan_tier,status,project_limit,monthly_token_limit,active_sessions_limit,free_projects_created,premium_projects_created_in_period`, {
        headers: authHeaders
      }),
      supabaseRequest(`/rest/v1/token_wallets?user_id=eq.${encodeURIComponent(userId)}&select=balance,lifetime_granted,lifetime_consumed`, {
        headers: authHeaders
      })
    ]);

    return {
      profile: Array.isArray(profRes.data) ? profRes.data[0] || null : null,
      subscription: Array.isArray(subRes.data) ? subRes.data[0] || null : null,
      wallet: Array.isArray(walletRes.data) ? walletRes.data[0] || null : null
    };
  }

  async function persistSupabaseSession(tokenPayload) {
    const user = tokenPayload.user || {};
    const expiresIn = Number(tokenPayload.expires_in || 3600);
    const expiresAt = Date.now() + expiresIn * 1000;
    const prevState = DevBridge.State.get();
    const prevUserId = prevState && prevState.auth && prevState.auth.userId;

    // Cross-account isolation: wipe cached workspace state and pairing whenever switching accounts
    if (prevUserId && user.id && prevUserId !== user.id) {
      if (DevBridge.ConnectionService && typeof DevBridge.ConnectionService.clearLocalPairing === 'function') {
        DevBridge.ConnectionService.clearLocalPairing();
      }
      if (DevBridge.State.resetForAuthBoundary) {
        await DevBridge.State.resetForAuthBoundary();
      }
    }

    const accountData = user.id
      ? await fetchOwnerProfileAndWallet(tokenPayload.access_token, user.id)
      : { profile: null, subscription: null, wallet: null };

    const displayName =
      (accountData.profile && accountData.profile.display_name) ||
      (user.user_metadata && (user.user_metadata.full_name || user.user_metadata.name)) ||
      (user.email ? user.email.split('@')[0] : 'DevBridge User');
    const avatarUrl =
      (accountData.profile && accountData.profile.avatar_url) ||
      (user.user_metadata && user.user_metadata.avatar_url) ||
      '';

    await DevBridge.State.update((draft) => {
      draft.auth = {
        status: 'signed_in',
        userId: user.id || null,
        email: (accountData.profile && accountData.profile.email) || user.email || '',
        displayName,
        avatarUrl,
        role: (accountData.profile && accountData.profile.role) || 'owner',
        accessToken: tokenPayload.access_token,
        refreshToken: tokenPayload.refresh_token,
        expiresAt,
        signedInAt: new Date().toISOString()
      };
      draft.settings = draft.settings || {};
      draft.settings.profileName = displayName;
      if (accountData.subscription) {
        draft.plan = accountData.subscription.plan_tier || 'free';
        draft.lifetimeProjectsCreated = Number(accountData.subscription.free_projects_created || 0);
        draft.monthlyProjectsCreated = Number(accountData.subscription.premium_projects_created_in_period || 0);
      }
      const allocated =
        (accountData.subscription && Number(accountData.subscription.monthly_token_limit)) ||
        100000;
      const used =
        (accountData.wallet && Number(accountData.wallet.lifetime_consumed)) || 0;
      const remaining =
        accountData.wallet && typeof accountData.wallet.balance === 'number'
          ? accountData.wallet.balance
          : Math.max(0, allocated - used);
      draft.tokens = {
        allocated,
        used,
        remaining
      };
    });

    return { ok: true, user, profile: accountData.profile };
  }

  DevBridge.AuthService = {
    async signUpWithEmail(email, password, displayName) {
      const cleanEmail = String(email || '').trim();
      if (!cleanEmail || !password || String(password).length < 8) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Enter a valid email address and a password of at least 8 characters.'
        };
      }

      const res = await supabaseRequest('/auth/v1/signup', {
        method: 'POST',
        body: {
          email: cleanEmail,
          password: String(password),
          data: displayName ? { full_name: String(displayName).trim() } : undefined
        }
      });

      if (!res.ok) {
        return {
          ok: false,
          code: res.data.error_code || 'SIGNUP_FAILED',
          message: res.data.msg || res.data.error_description || res.data.message || 'Unable to create account.'
        };
      }

      if (res.data.access_token && res.data.refresh_token) {
        await persistSupabaseSession(res.data);
        return { ok: true, needsEmailVerification: false, message: 'Account created and signed in.' };
      }

      return {
        ok: true,
        needsEmailVerification: true,
        message: 'Verification email sent. Confirm your email address, then sign in.'
      };
    },

    async signInWithEmail(email, password) {
      const cleanEmail = String(email || '').trim();
      if (!cleanEmail || !password) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Email and password are required.'
        };
      }

      const res = await supabaseRequest('/auth/v1/token?grant_type=password', {
        method: 'POST',
        body: { email: cleanEmail, password: String(password) }
      });

      if (!res.ok || !res.data.access_token) {
        const msg = res.data.error_description || res.data.msg || res.data.message || 'Invalid credentials.';
        const unverified = res.data.error_code === 'email_not_confirmed' || /not confirmed/i.test(msg);
        return {
          ok: false,
          code: unverified ? 'EMAIL_NOT_CONFIRMED' : (res.data.error_code || 'LOGIN_FAILED'),
          message: unverified
            ? 'Please verify your email address before signing in (or resend the verification email).'
            : msg
        };
      }

      return persistSupabaseSession(res.data);
    },

    async resendVerificationEmail(email) {
      const cleanEmail = String(email || '').trim();
      if (!cleanEmail) {
        return { ok: false, code: 'VALIDATION_ERROR', message: 'Enter your email address first.' };
      }
      const res = await supabaseRequest('/auth/v1/resend', {
        method: 'POST',
        body: { type: 'signup', email: cleanEmail }
      });
      if (!res.ok) {
        return {
          ok: false,
          code: res.data.error_code || 'RESEND_FAILED',
          message: res.data.msg || res.data.error_description || 'Unable to resend verification email.'
        };
      }
      return { ok: true, message: 'Verification email resent. Check your inbox.' };
    },

    async sendPasswordReset(email) {
      const cleanEmail = String(email || '').trim();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return { ok: false, code: 'VALIDATION_ERROR', message: 'Enter a valid email address to reset your password.' };
      }
      const res = await supabaseRequest('/auth/v1/recover', {
        method: 'POST',
        body: { email: cleanEmail }
      });
      if (!res.ok) {
        return {
          ok: false,
          code: res.data.error_code || 'RECOVER_FAILED',
          message: res.data.msg || res.data.error_description || 'Unable to send password reset email.'
        };
      }
      return { ok: true, message: 'Password reset email sent if an account exists for that address.' };
    },

    async updatePassword(newPassword, accessTokenOverride) {
      const cleanPwd = String(newPassword || '');
      if (cleanPwd.length < 8) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'New password must be at least 8 characters.'
        };
      }
      const state = DevBridge.State.get();
      const token = accessTokenOverride || (state && state.auth && state.auth.accessToken);
      if (!token) {
        return { ok: false, code: 'NOT_SIGNED_IN', message: 'Active session required to update password.' };
      }
      const res = await supabaseRequest('/auth/v1/user', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
        body: { password: cleanPwd }
      });
      if (!res.ok) {
        return {
          ok: false,
          code: res.data.error_code || 'PASSWORD_UPDATE_FAILED',
          message: res.data.msg || res.data.error_description || 'Unable to update password.'
        };
      }
      return { ok: true, message: 'Password updated successfully.' };
    },

    async initiateGoogleOAuth() {
      const settings = await supabaseRequest('/auth/v1/settings');
      if (settings.ok && settings.data && settings.data.external && settings.data.external.google === false) {
        return {
          ok: false,
          code: 'GOOGLE_OAUTH_NOT_ENABLED',
          message:
            'Google OAuth is not enabled in Supabase project szupymtumvpuujqzdvaa yet. Configure Google Client ID & Secret in Supabase Dashboard > Authentication > Providers > Google.'
        };
      }

      if (!global.chrome || !global.chrome.identity || typeof global.chrome.identity.launchWebAuthFlow !== 'function') {
        return {
          ok: false,
          code: 'CHROME_IDENTITY_UNAVAILABLE',
          message: 'Google OAuth PKCE requires running inside the Chrome Extension (chrome.identity.launchWebAuthFlow).'
        };
      }

      const { URL } = getSupabaseConfig();
      const { codeVerifier, codeChallenge } = await generatePkcePair();
      const redirectTo = global.chrome.identity.getRedirectURL();
      const authUrl =
        `${URL}/auth/v1/authorize?provider=google` +
        `&redirect_to=${encodeURIComponent(redirectTo)}` +
        `&code_challenge=${encodeURIComponent(codeChallenge)}` +
        '&code_challenge_method=s256';

      const callbackUrl = await new Promise((resolve, reject) => {
        global.chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, (respUrl) => {
          if (global.chrome.runtime && global.chrome.runtime.lastError) {
            reject(new Error(global.chrome.runtime.lastError.message));
            return;
          }
          resolve(respUrl);
        });
      }).catch((err) => ({ error: err.message }));

      if (!callbackUrl || typeof callbackUrl !== 'string') {
        return {
          ok: false,
          code: 'OAUTH_CANCELLED',
          message: (callbackUrl && callbackUrl.error) || 'Google OAuth sign-in was cancelled.'
        };
      }

      const parsed = new global.URL(callbackUrl);
      const authCode = parsed.searchParams.get('code');
      if (!authCode) {
        return {
          ok: false,
          code: 'OAUTH_CODE_MISSING',
          message: parsed.searchParams.get('error_description') || 'Missing PKCE authorization code from Google OAuth callback.'
        };
      }

      const tokenRes = await supabaseRequest('/auth/v1/token?grant_type=pkce', {
        method: 'POST',
        body: { auth_code: authCode, code_verifier: codeVerifier }
      });

      if (!tokenRes.ok || !tokenRes.data.access_token) {
        return {
          ok: false,
          code: 'PKCE_EXCHANGE_FAILED',
          message: tokenRes.data.error_description || tokenRes.data.msg || 'Failed to exchange Google PKCE code.'
        };
      }

      return persistSupabaseSession(tokenRes.data);
    },

    async refreshSession() {
      const state = DevBridge.State.get();
      const refreshToken = state && state.auth && state.auth.refreshToken;
      if (!refreshToken) {
        return { ok: false, code: 'NO_REFRESH_TOKEN', message: 'No active refresh token.' };
      }

      const res = await supabaseRequest('/auth/v1/token?grant_type=refresh_token', {
        method: 'POST',
        body: { refresh_token: refreshToken }
      });

      if (!res.ok || !res.data.access_token) {
        await this.signOut();
        return {
          ok: false,
          code: 'SESSION_EXPIRED',
          message: 'Your session has expired. Please sign in again.'
        };
      }

      return persistSupabaseSession(res.data);
    },

    async ensureValidSession() {
      const state = DevBridge.State.get();
      const auth = state && state.auth;
      if (!auth || auth.status !== 'signed_in' || !auth.accessToken) {
        return { ok: false, code: 'NOT_SIGNED_IN' };
      }
      if (!auth.expiresAt || Date.now() >= auth.expiresAt - 60_000) {
        // refreshSession persists the new token but returns a profile. Keep
        // the same session contract on both sides of an expiry boundary.
        const expectedUser = auth.userId;
        const refreshed = await this.refreshSession();
        if (!refreshed.ok) return refreshed;
        const current = DevBridge.State.get().auth;
        if (!expectedUser || !current || current.status !== 'signed_in' ||
            current.userId !== expectedUser || !current.accessToken) {
          return { ok: false, code: 'SESSION_CHANGED' };
        }
        return { ok: true, accessToken: current.accessToken, userId: current.userId };
      }
      return { ok: true, accessToken: auth.accessToken, userId: auth.userId };
    },

    async signOut() {
      const state = DevBridge.State.get();
      const token = state && state.auth && state.auth.accessToken;
      if (token) {
        await supabaseRequest('/auth/v1/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` }
        }).catch(() => {});
      }
      if (DevBridge.ConnectionService && typeof DevBridge.ConnectionService.clearLocalPairing === 'function') {
        DevBridge.ConnectionService.clearLocalPairing();
      }
      if (DevBridge.State.resetForAuthBoundary) {
        await DevBridge.State.resetForAuthBoundary({
          status: 'signed_out',
          userId: null,
          email: '',
          displayName: '',
          avatarUrl: '',
          role: 'owner',
          accessToken: null,
          refreshToken: null,
          expiresAt: null
        });
      } else {
        await DevBridge.State.update((draft) => {
          draft.auth = {
            status: 'signed_out',
            userId: null,
            email: '',
            displayName: '',
            avatarUrl: '',
            role: 'owner',
            accessToken: null,
            refreshToken: null,
            expiresAt: null
          };
        });
      }
    },

    async requestAccountDeletion() {
      await this.signOut();
      await DevBridge.State.resetDemoData();
      return {
        ok: true,
        message: 'Signed out and cleared local cached session data.'
      };
    }
  };
})(window);
