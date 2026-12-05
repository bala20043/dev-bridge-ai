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

    getDisplayState(stateSnapshot, key) {
      const s = stateSnapshot || DevBridge.State.get();
      const auth = (s && s.auth) || {};
      const currentUid =
        auth.status === 'signed_in' ? ((auth.user && auth.user.id) || auth.userId || null) : null;
      const conns = (s && s.connections) || {};
      const entry = conns[key] || {
        status: 'Unknown',
        version: 'Not checked yet',
        lastVerified: null,
        error: 'Not checked yet.',
        checks: null,
        verifiedUserId: null
      };

      if (auth.status === 'signed_in' && entry.verifiedUserId && currentUid && entry.verifiedUserId !== currentUid) {
        return {
          status: 'Unknown',
          version: 'Not checked yet',
          lastVerified: null,
          error: 'Account changed. Checking live status required.',
          checks: null,
          verifiedUserId: null
        };
      }

      let normalizedStatus = entry.status || 'Unknown';
      if (normalizedStatus === 'Not Connected' || normalizedStatus === 'Bridge Offline') {
        normalizedStatus = 'Disconnected';
      }
      return {
        ...entry,
        status: normalizedStatus,
        rawStatus: entry.status || 'Unknown'
      };
    },

    getSetupInfo(provider) {
      const bridgeCmd = 'node "c:\\Users\\balam\\Downloads\\devbridge ai\\phase2\\dist\\src\\bridge\\cli.js"';
      if (provider === 'chatgpt') {
        return {
          title: 'ChatGPT & Codex Setup (MCP v0.2.2)',
          summary: 'DevBridge verifies your OpenAI Codex CLI subscription login and the devbridge_chatgpt MCP v0.2.2 server.',
          steps: [
            'Sign in to OpenAI Codex CLI using your ChatGPT subscription: codex login',
            'Ensure [mcp_servers.devbridge_chatgpt] is configured in ~/.codex/config.toml pointing to phase2/plugins/chatgpt/server/devbridge-chatgpt.mjs.',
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
          'Ensure Google Antigravity IDE (~/.gemini/antigravity) and CLI (agy) are installed on this device.',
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
      const startGen =
        DevBridge.State && typeof DevBridge.State.getAuthGeneration === 'function'
          ? DevBridge.State.getAuthGeneration()
          : 0;
      const startUid = s && s.auth && ((s.auth.user && s.auth.user.id) || s.auth.userId || null);

      const isSameSession = (expectedUid) => {
        const cur = DevBridge.State.get();
        const curGen =
          DevBridge.State && typeof DevBridge.State.getAuthGeneration === 'function'
            ? DevBridge.State.getAuthGeneration()
            : startGen;
        const curUid = cur && cur.auth && ((cur.auth.user && cur.auth.user.id) || cur.auth.userId || null);
        return cur && cur.auth && cur.auth.status === 'signed_in' && curUid === expectedUid && curGen === startGen;
      };

      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        const msg = `Sign in with Google or Email before connecting ${label}.`;
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections.bridge = draft.connections.bridge || {};
          draft.connections.bridge.status = 'Disconnected';
          draft.connections.bridge.lastVerified = now;
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Disconnected';
          draft.connections[provider].error = msg;
          draft.connections[provider].checks = null;
          draft.connections[provider].verifiedUserId = null;
        });
        return { ok: false, code: 'NOT_SIGNED_IN', message: msg };
      }

      await DevBridge.State.update((draft) => {
        draft.connections = draft.connections || {};
        draft.connections.bridge = draft.connections.bridge || {};
        draft.connections.bridge.status = 'Checking...';
        draft.connections[provider].status = 'Checking...';
        draft.connections[provider].error = '';
      });

      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        activePairing = null;
        const msg = session.message || 'Session expired. Sign in again.';
        if (!startUid || isSameSession(startUid)) {
          await DevBridge.State.update((draft) => {
            draft.connections = draft.connections || {};
            draft.connections.bridge = draft.connections.bridge || {};
            draft.connections.bridge.status = 'Disconnected';
            draft.connections.bridge.lastVerified = now;
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].status = 'Disconnected';
            draft.connections[provider].error = msg;
            draft.connections[provider].checks = null;
            draft.connections[provider].verifiedUserId = null;
          });
        }
        return { ok: false, code: session.code || 'SESSION_EXPIRED', message: msg };
      }

      if (!isSameSession(session.userId)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed during connection check.' };
      }

      if (activePairing && activePairing.userId !== session.userId) {
        activePairing = null;
      }

      const cfg = getSupabaseConfig();
      const sessionKey = `ext-dev-${session.userId.slice(0, 8)}`;
      let regRes;
      try {
        regRes = await global.fetch(`${cfg.URL}/rest/v1/rpc/register_active_session`, {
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
      } catch (err) {
        const msg = (err && err.message) || 'Network error registering active session.';
        if (isSameSession(session.userId)) {
          await DevBridge.State.update((draft) => {
            draft.connections = draft.connections || {};
            draft.connections.bridge = draft.connections.bridge || {};
            draft.connections.bridge.status = 'Disconnected';
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].status = 'Disconnected';
            draft.connections[provider].error = msg;
            draft.connections[provider].verifiedUserId = session.userId;
          });
        }
        return { ok: false, code: 'NETWORK_ERROR', message: msg };
      }

      if (!isSameSession(session.userId)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed during session registration.' };
      }

      const regData = await regRes.json().catch(() => ({}));
      if (!regRes.ok) {
        const msg = (regData && regData.message) || `${label} session registration failed.`;
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections.bridge = draft.connections.bridge || {};
          draft.connections.bridge.status = 'Disconnected';
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = 'Disconnected';
          draft.connections[provider].error = msg;
          draft.connections[provider].verifiedUserId = session.userId;
        });
        return {
          ok: false,
          code: regRes.status === 401 ? 'SESSION_EXPIRED' : 'SESSION_REGISTRATION_FAILED',
          message: msg
        };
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

      if (!isSameSession(session.userId)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed during bridge pairing.' };
      }

      if (!bridgeRes.ok) {
        activePairing = null;
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections.bridge = {
            status: 'Disconnected',
            lastVerified: now,
            error: bridgeRes.message,
            verifiedUserId: session.userId
          };
          for (const pk of ['chatgpt', 'antigravity']) {
            if (!draft.connections[pk]) draft.connections[pk] = {};
            draft.connections[pk].lastVerified = now;
            draft.connections[pk].status = 'Disconnected';
            draft.connections[pk].error = bridgeRes.message;
            draft.connections[pk].checks = { bridgeHealthy: false };
            draft.connections[pk].verifiedUserId = session.userId;
          }
        });
        return {
          ok: false,
          code: bridgeRes.code || 'BRIDGE_OFFLINE',
          supabaseConnected: true,
          pairedLocalBridge: false,
          message: bridgeRes.message
        };
      }

      let verifyRes;
      try {
        verifyRes = await global.fetch(
          `${getBridgeUrl()}/v1/connections/verify?provider=${encodeURIComponent(provider)}`,
          {
            method: 'GET',
            headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken)
          }
        );
        if (verifyRes.status === 401) {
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
      } catch (err) {
        activePairing = null;
        const offlineMsg =
          (err && err.message) ||
          'Local bridge stopped responding on 127.0.0.1:43117. Restart the bridge and check again.';
        if (isSameSession(session.userId)) {
          await DevBridge.State.update((draft) => {
            draft.connections = draft.connections || {};
            draft.connections.bridge = {
              status: 'Disconnected',
              lastVerified: now,
              error: offlineMsg,
              verifiedUserId: session.userId
            };
            for (const pk of ['chatgpt', 'antigravity']) {
              if (!draft.connections[pk]) draft.connections[pk] = {};
              draft.connections[pk].lastVerified = now;
              draft.connections[pk].status = 'Disconnected';
              draft.connections[pk].error = offlineMsg;
              draft.connections[pk].checks = { bridgeHealthy: false };
              draft.connections[pk].verifiedUserId = session.userId;
            }
          });
        }
        return { ok: false, code: 'BRIDGE_OFFLINE', pairedLocalBridge: false, message: offlineMsg };
      }

      if (!isSameSession(session.userId)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed during provider check.' };
      }

      const verifyData = await verifyRes.json().catch(() => ({}));

      if (!verifyRes.ok || !verifyData.connected) {
        const errMsg =
          (verifyData && verifyData.error) ||
          (verifyData && verifyData.message) ||
          `${label} verification failed.`;
        const nextStatus = (verifyData && verifyData.status) || 'Disconnected';
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections.bridge = {
            status: 'Connected',
            lastVerified: now,
            error: '',
            verifiedUserId: session.userId
          };
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].status = nextStatus;
          draft.connections[provider].version = (verifyData && verifyData.version) || 'Not detected';
          draft.connections[provider].error = errMsg;
          draft.connections[provider].checks = (verifyData && verifyData.checks) || { bridgeHealthy: true };
          draft.connections[provider].verifiedUserId = session.userId;
        });
        return {
          ok: false,
          code: 'PROVIDER_NOT_READY',
          connected: false,
          pairedLocalBridge: true,
          status: nextStatus,
          version: verifyData && verifyData.version,
          checks: verifyData && verifyData.checks,
          message: errMsg
        };
      }

      await DevBridge.State.update((draft) => {
        draft.connections = draft.connections || {};
        draft.connections.bridge = {
          status: 'Connected',
          lastVerified: now,
          error: '',
          verifiedUserId: session.userId
        };
        draft.connections[provider].lastVerified = now;
        draft.connections[provider].status = 'Connected';
        draft.connections[provider].version = verifyData.version || 'v0.2.2';
        draft.connections[provider].error = '';
        draft.connections[provider].checks = verifyData.checks || { bridgeHealthy: true };
        draft.connections[provider].verifiedUserId = session.userId;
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

    async verifyAllConnectionsReady() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        return {
          ok: false,
          reason: 'SESSION_EXPIRED',
          missingProviders: ['bridge', 'chatgpt', 'antigravity'],
          message: 'Sign in with Google or Email before starting a live project.'
        };
      }

      const [cgRes, agRes] = await Promise.all([
        this.testConnection('chatgpt'),
        this.testConnection('antigravity')
      ]);

      if (cgRes.code === 'STALE_ACCOUNT_RESPONSE' || agRes.code === 'STALE_ACCOUNT_RESPONSE') {
        return {
          ok: false,
          reason: 'STALE_ACCOUNT_RESPONSE',
          missingProviders: [],
          message: 'Account changed while verifying connections.'
        };
      }

      if (cgRes.code === 'SESSION_EXPIRED' || agRes.code === 'SESSION_EXPIRED') {
        return {
          ok: false,
          reason: 'SESSION_EXPIRED',
          missingProviders: [],
          message: cgRes.message || agRes.message || 'Your sign-in session expired. Sign in again to continue.'
        };
      }

      if (cgRes.code === 'BRIDGE_OFFLINE' || agRes.code === 'BRIDGE_OFFLINE' || cgRes.pairedLocalBridge === false || agRes.pairedLocalBridge === false) {
        return {
          ok: false,
          reason: 'BRIDGE_OFFLINE',
          missingProviders: ['bridge', 'chatgpt', 'antigravity'],
          message:
            cgRes.message ||
            agRes.message ||
            'Local bridge is disconnected on 127.0.0.1:43117. Start the bridge and click Check Again.'
        };
      }

      const missingProviders = [];
      const issues = [];
      if (!cgRes.ok) {
        missingProviders.push('chatgpt');
        issues.push(`ChatGPT / Codex: ${cgRes.message || cgRes.status || 'Not connected'}`);
      }
      if (!agRes.ok) {
        missingProviders.push('antigravity');
        issues.push(`Google Antigravity: ${agRes.message || agRes.status || 'Not connected'}`);
      }

      if (missingProviders.length > 0) {
        return {
          ok: false,
          reason: 'PROVIDER_NOT_READY',
          missingProviders,
          details: { chatgpt: cgRes, antigravity: agRes },
          message: `Connection attention needed before building — ${issues.join(' | ')}`
        };
      }

      return {
        ok: true,
        reason: null,
        missingProviders: [],
        details: { chatgpt: cgRes, antigravity: agRes },
        message: 'Paired local bridge, ChatGPT / Codex, and Google Antigravity are ready.'
      };
    },

    refreshAllConnections() {
      return this.verifyAllConnectionsReady();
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
        draft.connections = draft.connections || {};
        draft.connections[provider].previewConnected = false;
        draft.connections[provider].status = 'Disconnected';
        draft.connections[provider].error = '';
        draft.connections[provider].checks = null;
        const otherKey = provider === 'chatgpt' ? 'antigravity' : 'chatgpt';
        const otherConnected = Boolean(
          draft.connections[otherKey] && draft.connections[otherKey].status === 'Connected'
        );
        if (!draft.connections.bridge) draft.connections.bridge = {};
        if (!otherConnected) {
          draft.connections.bridge.status = 'Disconnected';
        }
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
