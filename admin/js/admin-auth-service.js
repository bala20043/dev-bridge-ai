(function (global) {
  'use strict';

  const DevBridgeAdmin = (global.DevBridgeAdmin = global.DevBridgeAdmin || {});

  /**
   * Fail-closed admin authentication placeholder for Phase 1.
   * Security rules:
   * - Never hardcode admin emails or passwords.
   * - Never perform client-side password comparisons.
   * - Never store admin passwords in memory, JS, HTML, JSON, or browser storage.
   */
  DevBridgeAdmin.AuthService = {
    async signIn(email, _passwordAttempt) {
      const cleanEmail = String(email || '').trim();
      await new Promise((resolve) => global.setTimeout(resolve, 450));

      if (!cleanEmail || !cleanEmail.includes('@')) {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          title: 'Invalid Email Format',
          message: 'Please enter a valid administrator email address.'
        };
      }

      return {
        ok: false,
        code: 'AUTH_BACKEND_NOT_CONFIGURED',
        title: 'Authentication Backend Not Configured',
        message:
          'Sign-in failed closed: Phase 1 does not include backend administrator authentication. Phase 2 will enforce Supabase email/password auth, server-verified admin role checks, rate limiting, and RLS.'
      };
    },

    isDesignPreviewEnabled() {
      const params = new URLSearchParams(global.location.search);
      return params.get('preview') === 'phase1-design';
    }
  };
})(window);

