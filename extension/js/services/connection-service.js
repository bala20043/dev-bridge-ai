(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  let activePairing = null;

  function getSupabaseConfig() {
    return (DevBridge.Config && DevBridge.Config.SUPABASE) || null;
  }

  function getBridgeUrl() {
    return (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
  }

  function randomNonce() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return global.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function buildPairedHeaders(accessToken, pairingToken) {
    return {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'X-DevBridge-Pairing': pairingToken,
      'X-DevBridge-Nonce': randomNonce(),
      'X-DevBridge-Timestamp': String(Date.now())
    };
  }

  async function pairWithLocalBridge(accessToken, userId) {
    const base = getBridgeUrl();
    const healthRes = await global.fetch(`${base}/v1/health`, { method: 'GET' });
    if (!healthRes.ok) {
      return { ok: false, code: 'BRIDGE_UNHEALTHY', message: `Bridge returned ${healthRes.status}` };
    }

    const chalRes = await global.fetch(`${base}/v1/pairing/challenge`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });
    const chalData = await chalRes.json().catch(() => ({}));
    if (!chalRes.ok || !chalData.challengeId || !chalData.nonce) {
      return { ok: false, code: chalData.code || 'CHALLENGE_FAILED', message: chalData.message || 'Pairing challenge failed.' };
    }

    const verifyRes = await global.fetch(`${base}/v1/pairing/verify`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        challengeId: chalData.challengeId,
        nonce: chalData.nonce
      })
    });
    const verifyData = await verifyRes.json().catch(() => ({}));
    if (!verifyRes.ok || !verifyData.pairingToken) {
      return { ok: false, code: verifyData.code || 'VERIFY_FAILED', message: verifyData.message || 'Pairing verification failed.' };
    }

    const statusRes = await global.fetch(`${base}/v1/status`, {
      method: 'GET',
      headers: buildPairedHeaders(accessToken, verifyData.pairingToken)
    });
    const statusData = await statusRes.json().catch(() => ({}));
    if (!statusRes.ok) {
      return { ok: false, code: statusData.code || 'STATUS_FAILED', message: statusData.message || 'Paired status check failed.' };
    }

    activePairing = {
      userId,
      pairingId: verifyData.pairingId,
      pairingToken: verifyData.pairingToken,
      expiresAt: verifyData.expiresAt
    };

    return { ok: true, pairing: activePairing, status: statusData };
  }

  DevBridge.ConnectionService = {
    getActivePairing() {
      return activePairing ? { ...activePairing } : null;
    },

    clearLocalPairing() {
      activePairing = null;
    },

    async testConnection(provider) {
      const now = new Date().toISOString();
      const s = DevBridge.State.get();
      const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';

      if (s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          activePairing = null;
          await DevBridge.State.update((draft) => {
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].status = 'Not Connected';
            draft.connections[provider].error = session.message || 'Sign in again to verify pairing.';
          });
          return { ok: false, code: session.code || 'SESSION_EXPIRED' };
        }

        if (activePairing && activePairing.userId !== session.userId) {
          activePairing = null;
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
          const msg = (data && data.message) || `${label} pairing rejected by Supabase.`;
          await DevBridge.State.update((draft) => {
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].status = 'Not Connected';
            draft.connections[provider].error = msg;
          });
          return { ok: false, message: msg };
        }

        let bridgeRes;
        try {
          bridgeRes = await pairWithLocalBridge(session.accessToken, session.userId);
        } catch (err) {
          bridgeRes = {
            ok: false,
            code: 'BRIDGE_OFFLINE',
            message: err && err.message ? err.message : 'Local loopback bridge is not running on 127.0.0.1:43117.'
          };
        }

        if (!bridgeRes.ok) {
          await DevBridge.State.update((draft) => {
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].status = 'Supabase Active; Local Bridge Offline';
            draft.connections[provider].error = bridgeRes.message;
          });
          return {
            ok: false,
            code: bridgeRes.code,
            supabaseConnected: true,
            pairedLocalBridge: false,
            message: bridgeRes.message
          };
        }

        await DevBridge.State.update((draft) => {
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Connected (Paired Local Bridge + Supabase)';
          draft.connections[provider].error = '';
          if (provider === 'antigravity') {
            draft.connections[provider].version = 'v0.2.2 (Paired Local Bridge)';
          }
        });
        return {
          ok: true,
          supabaseConnected: true,
          pairedLocalBridge: true,
          pairingId: bridgeRes.pairing.pairingId,
          activeSessions: data.active_sessions,
          limit: data.active_sessions_limit
        };
      }

      await new Promise((resolve) => global.setTimeout(resolve, 150));
      const msg = `${label} cloud sync and local pairing require signing in first.`;

      await DevBridge.State.update((draft) => {
        draft.connections[provider].lastVerified = now;
        draft.connections[provider].error = msg;
        draft.connections[provider].status = 'Not Connected';
        draft.connections[provider].previewConnected = false;
      });

      return { ok: false, message: msg };
    },

    async authorizeWorkspace(projectId, workspacePath, approvedByUser) {
      if (approvedByUser !== true) {
        return { ok: false, code: 'EXPLICIT_APPROVAL_REQUIRED', message: 'Explicit user approval is required.' };
      }
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        return { ok: false, code: 'NOT_SIGNED_IN' };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED' };
      }
      if (!activePairing || activePairing.userId !== session.userId) {
        return { ok: false, code: 'NOT_PAIRED', message: 'Pair with local bridge before authorizing a folder.' };
      }

      const res = await global.fetch(`${getBridgeUrl()}/v1/workspace/authorize`, {
        method: 'POST',
        headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken),
        body: JSON.stringify({
          projectId,
          workspacePath,
          approvedByUser: true
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, code: data.code || 'WORKSPACE_REJECTED', message: data.message || 'Workspace rejected.' };
      }
      return { ok: true, authorizedPath: data.authorizedPath };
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
          if (activePairing && activePairing.userId === session.userId) {
            await global.fetch(`${getBridgeUrl()}/v1/pairing/revoke`, {
              method: 'POST',
              headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken),
              body: JSON.stringify({})
            }).catch(() => {});
          }
          activePairing = null;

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
      activePairing = null;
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
