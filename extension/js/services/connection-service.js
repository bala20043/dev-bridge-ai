(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function getSupabaseConfig() {
    return (DevBridge.Config && DevBridge.Config.SUPABASE) || null;
  }

  DevBridge.ConnectionService = {
    async testConnection(provider) {
      const now = new Date().toISOString();
      const s = DevBridge.State.get();
      const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';

      if (s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          await DevBridge.State.update((draft) => {
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].status = 'Not Connected';
            draft.connections[provider].error = session.message || 'Sign in again to verify pairing.';
          });
          return { ok: false, code: session.code || 'SESSION_EXPIRED' };
        }
        const cfg = getSupabaseConfig();
        const sessionKey = `ext-${provider}-${session.userId.slice(0, 8)}`;
        const res = await global.fetch(`${cfg.URL}/rest/v1/rpc/register_active_session`, {
          method: 'POST',
          headers: {
            apikey: cfg.PUBLISHABLE_KEY,
            Authorization: `Bearer ${session.accessToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            p_session_key: sessionKey,
            p_client_type: 'extension',
            p_ttl_seconds: 1800
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = (data && data.message) || `${label} pairing rejected by server.`;
          await DevBridge.State.update((draft) => {
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].status = 'Not Connected';
            draft.connections[provider].error = msg;
          });
          return { ok: false, message: msg };
        }
        await DevBridge.State.update((draft) => {
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Connected (Supabase Sync)';
          draft.connections[provider].error = '';
          if (provider === 'antigravity') {
            draft.connections[provider].version = 'v0.2.2 (Cloud Synced)';
          }
        });
        return { ok: true, activeSessions: data.active_sessions, limit: data.active_sessions_limit };
      }

      await new Promise((resolve) => global.setTimeout(resolve, 150));
      const msg = `${label} cloud sync requires signing in first.`;

      await DevBridge.State.update((draft) => {
        draft.connections[provider].lastVerified = now;
        draft.connections[provider].error = msg;
        draft.connections[provider].status = 'Not Connected';
        draft.connections[provider].previewConnected = false;
      });

      return { ok: false, message: msg };
    },

    async togglePreviewState(provider) {
      const s = DevBridge.State.get();
      if (s && s.auth && s.auth.status === 'signed_in') {
        return { ok: false, code: 'DEMO_DISABLED_WHEN_SIGNED_IN' };
      }
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        const current = draft.connections[provider];
        const nextPreview = !current.previewConnected;
        current.previewConnected = nextPreview;
        current.status = nextPreview ? 'Preview Connected (Demo)' : 'Not Connected';
        current.lastVerified = nextPreview ? now : current.lastVerified;
        current.error = nextPreview
          ? 'UI Preview Mode only — no live AI connection is open.'
          : 'Disconnected in demo UI.';
        if (provider === 'antigravity') {
          current.version = nextPreview ? 'Preview UI (Demo)' : 'Not detected (Phase 1)';
        }
      });
    },

    async disconnect(provider) {
      const s = DevBridge.State.get();
      if (s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (session.ok) {
          const cfg = getSupabaseConfig();
          const sessionKey = `ext-${provider}-${session.userId.slice(0, 8)}`;
          await global.fetch(`${cfg.URL}/rest/v1/rpc/release_active_session`, {
            method: 'POST',
            headers: {
              apikey: cfg.PUBLISHABLE_KEY,
              Authorization: `Bearer ${session.accessToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ p_session_key: sessionKey })
          }).catch(() => {});
        }
      }
      await DevBridge.State.update((draft) => {
        draft.connections[provider].previewConnected = false;
        draft.connections[provider].status = 'Not Connected';
        draft.connections[provider].error = 'Disconnected by user.';
        if (provider === 'antigravity') {
          draft.connections[provider].version = 'Not detected';
        }
      });
    }
  };
})(window);
