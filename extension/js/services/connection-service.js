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

    activePairing = {
      userId,
      pairingId: verifyData.pairingId,
      pairingToken: verifyData.pairingToken,
      expiresAt: verifyData.expiresAt
    };

    return { ok: true, pairing: activePairing };
  }

  DevBridge.ConnectionService = {
    getActivePairing() {
      return activePairing ? { ...activePairing } : null;
    },

    clearLocalPairing() {
      activePairing = null;
    },

    getSetupInfo(provider) {
      const bridgeCmd = 'node "c:\\Users\\balam\\Downloads\\devbridge ai\\phase2\\dist\\src\\bridge\\cli.js"';
      if (provider === 'chatgpt') {
        return {
          title: 'ChatGPT & Codex Setup (MCP v0.2.2)',
          summary: 'DevBridge verifies your OpenAI Codex CLI subscription login and the devbridge_chatgpt MCP v0.2.2 server.',
          steps: [
            'Sign in to OpenAI Codex CLI using your ChatGPT subscription: codex login',
            'Ensure [mcp_servers.devbridge_chatgpt] is configured in ~/.codex/config.toml pointing to phase2/plugins/chatgpt-automation/server/devbridge-chatgpt.mjs.',
            `Start the local DevBridge bridge: ${bridgeCmd}`,
            'Click Test Connection or Reconnect to run independent Codex auth & MCP checks.'
          ],
          command: bridgeCmd
        };
      }
      return {
        title: 'Google Antigravity Setup (MCP v0.2.2)',
        summary: 'DevBridge verifies the local Antigravity MCP v0.2.2 server via stdio ping and detects your Antigravity IDE configuration.',
        steps: [
          'Ensure phase2 is built (npm run build) so dist/src/mcp/antigravity-server.js (v0.2.2) is available.',
          'Ensure Google Antigravity IDE (~/.gemini/antigravity) is installed on this machine.',
          `Start the local DevBridge bridge: ${bridgeCmd}`,
          'Click Test Connection or Reconnect to verify Antigravity MCP ping and IDE connectivity.'
        ],
        command: bridgeCmd
      };
    },

    async testConnection(provider) {
      const now = new Date().toISOString();
      const s = DevBridge.State.get();
      const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';

      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        const msg = `Sign in with Google or Email before connecting ${label}.`;
        await DevBridge.State.update((draft) => {
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Not Connected';
          draft.connections[provider].error = msg;
          draft.connections[provider].checks = null;
        });
        return { ok: false, code: 'NOT_SIGNED_IN', message: msg };
      }

      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        activePairing = null;
        const msg = session.message || 'Session expired. Sign in again.';
        await DevBridge.State.update((draft) => {
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Not Connected';
          draft.connections[provider].error = msg;
          draft.connections[provider].checks = null;
        });
        return { ok: false, code: session.code || 'SESSION_EXPIRED', message: msg };
      }

      if (activePairing && activePairing.userId !== session.userId) {
        activePairing = null;
      }

      const cfg = getSupabaseConfig();
      const sessionKey = `ext-dev-${session.userId.slice(0, 8)}`;
      const regRes = await global.fetch(`${cfg.URL}/rest/v1/rpc/register_active_session`, {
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
      const regData = await regRes.json().catch(() => ({}));
      if (!regRes.ok) {
        const msg = (regData && regData.message) || `${label} session registration failed.`;
        await DevBridge.State.update((draft) => {
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Not Connected';
          draft.connections[provider].error = msg;
        });
        return { ok: false, message: msg };
      }

      let bridgeRes;
      try {
        if (activePairing && activePairing.userId === session.userId && activePairing.expiresAt > Date.now() + 10_000) {
          bridgeRes = { ok: true, pairing: activePairing };
        } else {
          bridgeRes = await pairWithLocalBridge(session.accessToken, session.userId);
        }
      } catch (err) {
        bridgeRes = {
          ok: false,
          code: 'BRIDGE_OFFLINE',
          message:
            (err && err.message) ||
            'Local bridge is offline on 127.0.0.1:43117. Start: node phase2/dist/src/bridge/cli.js'
        };
      }

      if (!bridgeRes.ok) {
        await DevBridge.State.update((draft) => {
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Bridge Offline';
          draft.connections[provider].error = bridgeRes.message;
          draft.connections[provider].checks = { bridgeHealthy: false };
        });
        return {
          ok: false,
          code: bridgeRes.code,
          supabaseConnected: true,
          pairedLocalBridge: false,
          message: bridgeRes.message
        };
      }

      // Independent verification of Codex auth / MCP / Antigravity IDE (never assume connected from pairing alone)
      let verifyRes = await global.fetch(
        `${getBridgeUrl()}/v1/connections/verify?provider=${encodeURIComponent(provider)}`,
        {
          method: 'GET',
          headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken)
        }
      );
      if (verifyRes.status === 401) {
        // Stale bridge pairing (e.g. bridge restarted): re-pair once idempotently
        activePairing = null;
        bridgeRes = await pairWithLocalBridge(session.accessToken, session.userId);
        if (bridgeRes.ok) {
          verifyRes = await global.fetch(
            `${getBridgeUrl()}/v1/connections/verify?provider=${encodeURIComponent(provider)}`,
            {
              method: 'GET',
              headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken)
            }
          );
        }
      }
      const verifyData = await verifyRes.json().catch(() => ({}));

      if (!verifyRes.ok || !verifyData.connected) {
        const errMsg =
          (verifyData && verifyData.error) ||
          (verifyData && verifyData.message) ||
          `${label} verification failed.`;
        const nextStatus = (verifyData && verifyData.status) || 'Not Connected';
        await DevBridge.State.update((draft) => {
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = nextStatus;
          draft.connections[provider].version = (verifyData && verifyData.version) || 'Not detected';
          draft.connections[provider].error = errMsg;
          draft.connections[provider].checks = (verifyData && verifyData.checks) || { bridgeHealthy: true };
        });
        return {
          ok: false,
          connected: false,
          pairedLocalBridge: true,
          status: nextStatus,
          version: verifyData && verifyData.version,
          checks: verifyData && verifyData.checks,
          message: errMsg
        };
      }

      await DevBridge.State.update((draft) => {
        draft.connections[provider].lastVerified = now;
        draft.connections[provider].status = 'Connected';
        draft.connections[provider].version = verifyData.version || 'v0.2.2';
        draft.connections[provider].error = '';
        draft.connections[provider].checks = verifyData.checks || { bridgeHealthy: true };
      });

      return {
        ok: true,
        connected: true,
        pairedLocalBridge: true,
        status: 'Connected',
        version: verifyData.version,
        checks: verifyData.checks,
        pairingId: activePairing.pairingId,
        message: `${label} verified and connected (${verifyData.version}).`
      };
    },

    reconnect(provider) {
      activePairing = null;
      return this.testConnection(provider);
    },

    async ensureBridgePairing() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        return { ok: false, code: 'NOT_SIGNED_IN', message: 'Sign in before accessing local workspace folders.' };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED', message: session.message || 'Sign in again.' };
      }
      if (activePairing && activePairing.userId === session.userId && activePairing.expiresAt > Date.now() + 10_000) {
        return { ok: true, session, pairing: activePairing };
      }
      try {
        const res = await pairWithLocalBridge(session.accessToken, session.userId);
        if (!res.ok) {
          return { ok: false, code: res.code, message: res.message };
        }
        return { ok: true, session, pairing: res.pairing };
      } catch (err) {
        return {
          ok: false,
          code: 'BRIDGE_OFFLINE',
          message:
            (err && err.message) ||
            'Local bridge is offline on 127.0.0.1:43117. Start: node phase2/dist/src/bridge/cli.js'
        };
      }
    },

    async validateWorkspaceFolder(workspacePath, options) {
      const opts = options || {};
      if (opts.approvedByUser !== true) {
        return { ok: false, code: 'EXPLICIT_APPROVAL_REQUIRED', message: 'Explicit user approval is required.' };
      }
      const paired = await this.ensureBridgePairing();
      if (!paired.ok) {
        return paired;
      }
      const res = await global.fetch(`${getBridgeUrl()}/v1/workspace/validate`, {
        method: 'POST',
        headers: buildPairedHeaders(paired.session.accessToken, paired.pairing.pairingToken),
        body: JSON.stringify({
          workspacePath,
          createIfMissing: Boolean(opts.createIfMissing),
          approvedByUser: true
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        return {
          ok: false,
          code: data.code || 'WORKSPACE_INVALID',
          message: data.message || 'Local workspace folder validation failed.'
        };
      }
      return {
        ok: true,
        valid: true,
        canonicalPath: data.canonicalPath,
        created: Boolean(data.created)
      };
    },

    async browseWorkspaceFolder() {
      const paired = await this.ensureBridgePairing();
      if (!paired.ok) {
        return paired;
      }
      const res = await global.fetch(`${getBridgeUrl()}/v1/workspace/browse`, {
        method: 'POST',
        headers: buildPairedHeaders(paired.session.accessToken, paired.pairing.pairingToken),
        body: JSON.stringify({ approvedByUser: true })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, code: data.code || 'BROWSE_FAILED', message: data.message || 'Folder selection failed.' };
      }
      return data;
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

    async disconnect(provider) {
      await DevBridge.State.update((draft) => {
        draft.connections[provider].previewConnected = false;
        draft.connections[provider].status = 'Disconnected';
        draft.connections[provider].error = '';
        draft.connections[provider].checks = null;
      });

      const s = DevBridge.State.get();
      const otherProvider = provider === 'chatgpt' ? 'antigravity' : 'chatgpt';
      const otherStillConnected = Boolean(
        s && s.connections && s.connections[otherProvider] && s.connections[otherProvider].status === 'Connected'
      );

      if (!otherStillConnected && s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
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
          const sessionKey = `ext-dev-${session.userId.slice(0, 8)}`;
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
      if (!otherStillConnected) {
        activePairing = null;
      }
    }
  };
})(window);
