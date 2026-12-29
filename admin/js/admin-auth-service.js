(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});
  const SUPABASE_URL = 'https://szupymtumvpuujqzdvaa.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_py1EAH_XlYfDfUUAuORDCw_adBXunfj';
  const ADMIN_SESSION_KEY = 'devbridge_admin_supabase_session_v1';

  async function supabaseRequest(path, options) {
    const headers = Object.assign(
      {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        'Content-Type': 'application/json'
      },
      (options && options.headers) || {}
    );
    const res = await global.fetch(`${SUPABASE_URL}${path}`, {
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

  function readStoredSession() {
    try {
      const raw = global.sessionStorage.getItem(ADMIN_SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeStoredSession(session) {
    try {
      if (!session) {
        global.sessionStorage.removeItem(ADMIN_SESSION_KEY);
      } else {
        global.sessionStorage.setItem(ADMIN_SESSION_KEY, JSON.stringify(session));
      }
    } catch {
      // Ignore storage failure
    }
  }

  async function verifyAdminRoleFromServer(accessToken, userId) {
    const res = await supabaseRequest(
      `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id,email,display_name,role`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
      return { ok: false, role: null };
    }
    const profile = res.data[0];
    return { ok: profile.role === 'admin', profile };
  }

  DevBridgeAdmin.AuthService = {
    async signIn(email, password) {
      const cleanEmail = String(email || '').trim();
      if (!cleanEmail || !cleanEmail.includes('@') || !password) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          title: 'Invalid Input',
          message: 'Please enter a valid administrator email address and password.'
        };
      }

      const authRes = await supabaseRequest('/auth/v1/token?grant_type=password', {
        method: 'POST',
        body: { email: cleanEmail, password: String(password) }
      });

      if (!authRes.ok || !authRes.data.access_token || !authRes.data.user) {
        const msg =
          authRes.data.error_description || authRes.data.msg || 'Invalid email address or password.';
        return {
          ok: false,
          code: authRes.data.error_code || 'INVALID_CREDENTIALS',
          title: 'Sign-In Failed',
          message: msg
        };
      }

      const roleCheck = await verifyAdminRoleFromServer(
        authRes.data.access_token,
        authRes.data.user.id
      );

      if (!roleCheck.ok) {
        // Immediately revoke non-admin token and fail closed
        await supabaseRequest('/auth/v1/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${authRes.data.access_token}` }
        }).catch(() => {});
        writeStoredSession(null);
        return {
          ok: false,
          code: 'FORBIDDEN_NOT_ADMIN',
          title: 'Access Denied',
          message:
            'Your account does not hold the server-verified Administrator role required to access DevBridge Admin.'
        };
      }

      const expiresAt = Date.now() + Number(authRes.data.expires_in || 3600) * 1000;
      const session = {
        userId: authRes.data.user.id,
        email: roleCheck.profile.email || authRes.data.user.email,
        displayName: roleCheck.profile.display_name || 'Administrator',
        role: roleCheck.profile.role,
        accessToken: authRes.data.access_token,
        refreshToken: authRes.data.refresh_token,
        expiresAt
      };
      writeStoredSession(session);
      return { ok: true, session };
    },

    async sendPasswordReset(email) {
      const cleanEmail = String(email || '').trim();
      if (!cleanEmail || !cleanEmail.includes('@')) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          title: 'Email Required',
          message: 'Enter your administrator email address to receive a password reset link.'
        };
      }
      const res = await supabaseRequest('/auth/v1/recover', {
        method: 'POST',
        body: { email: cleanEmail }
      });
      if (!res.ok) {
        return {
          ok: false,
          code: 'RECOVER_FAILED',
          title: 'Reset Failed',
          message: res.data.msg || res.data.error_description || 'Unable to send password reset email.'
        };
      }
      return {
        ok: true,
        title: 'Password Reset Sent',
        message: 'If an administrator account matches that email, a reset link has been sent.'
      };
    },

    async verifyActiveAdminSession() {
      let session = readStoredSession();
      if (!session || !session.accessToken || !session.userId) {
        return { ok: false, expired: false };
      }

      if (!session.expiresAt || Date.now() >= session.expiresAt - 60_000) {
        if (!session.refreshToken) {
          writeStoredSession(null);
          return { ok: false, expired: true };
        }
        const refreshRes = await supabaseRequest('/auth/v1/token?grant_type=refresh_token', {
          method: 'POST',
          body: { refresh_token: session.refreshToken }
        });
        if (!refreshRes.ok || !refreshRes.data.access_token) {
          writeStoredSession(null);
          return { ok: false, expired: true };
        }
        session = Object.assign({}, session, {
          accessToken: refreshRes.data.access_token,
          refreshToken: refreshRes.data.refresh_token,
          expiresAt: Date.now() + Number(refreshRes.data.expires_in || 3600) * 1000
        });
        writeStoredSession(session);
      }

      const roleCheck = await verifyAdminRoleFromServer(session.accessToken, session.userId);
      if (!roleCheck.ok) {
        writeStoredSession(null);
        return { ok: false, expired: false };
      }
      return { ok: true, session };
    },

    async signOut() {
      const session = readStoredSession();
      if (session && session.accessToken) {
        await supabaseRequest('/auth/v1/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${session.accessToken}` }
        }).catch(() => {});
      }
      writeStoredSession(null);
    }
  };
})(window);
