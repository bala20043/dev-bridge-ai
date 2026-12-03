(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  /**
   * AuthService interface prepared for future Phase 2 Supabase Google OAuth.
   * Phase 1 strictly forbids collecting Google passwords or faking real login.
   */
  DevBridge.AuthService = {
    async initiateGoogleOAuth() {
      // Simulate realistic network wait for loading-state UI inspection
      await new Promise((resolve) => global.setTimeout(resolve, 650));
      return {
        ok: false,
        code: 'OAUTH_BACKEND_UNCONFIGURED',
        message:
          'Google Sign-In is not connected yet in Phase 1. Real Supabase Google OAuth will be connected in Phase 2. Please use Preview Mode below to test the workspace.'
      };
    },

    async enterPreviewMode() {
      await DevBridge.State.update((draft) => {
        draft.auth = {
          status: 'preview',
          displayName: draft.settings?.profileName || 'Preview User',
          email: 'preview-demo@devbridge.local',
          signedInAt: new Date().toISOString()
        };
      });
      return { ok: true };
    },

    async signOut() {
      await DevBridge.State.update((draft) => {
        draft.auth.status = 'signed_out';
      });
    },

    async requestAccountDeletion() {
      await DevBridge.State.resetDemoData();
      await DevBridge.State.update((draft) => {
        draft.auth.status = 'signed_out';
      });
      return {
        ok: true,
        message: 'Local demo data has been cleared. Real account deletion will connect to Supabase in Phase 2.'
      };
    }
  };
})(window);

