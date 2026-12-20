(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  let activePairing = null;
  const CONN_PREFS_PREFIX = 'devbridge.connPrefs.';
  const PENDING_DISCONNECTS_PREFIX = 'devbridge.pendingDisconnects.';
  const DISCONNECT_TIMEOUT_MS = 10_000;

  function getPrefsKey(userId) {
    return userId ? `${CONN_PREFS_PREFIX}${userId}` : `${CONN_PREFS_PREFIX}local`;
  }

  function getPendingDisconnectsKey(userId) {
    return userId ? `${PENDING_DISCONNECTS_PREFIX}${userId}` : `${PENDING_DISCONNECTS_PREFIX}local`;
  }

  async function readPendingDisconnects(userId) {
    if (!DevBridge.Storage || typeof DevBridge.Storage.get !== 'function') return [];
    const raw = await DevBridge.Storage.get(getPendingDisconnectsKey(userId)).catch(() => null);
    if (!Array.isArray(raw)) return [];
    return Array.from(new Set(raw.filter((p) => p === 'chatgpt' || p === 'antigravity')));
  }

  async function writePendingDisconnects(userId, providers) {
    if (!DevBridge.Storage || typeof DevBridge.Storage.set !== 'function') return;
    const clean = Array.from(new Set((providers || []).filter((p) => p === 'chatgpt' || p === 'antigravity')));
    await DevBridge.Storage.set(getPendingDisconnectsKey(userId), clean).catch(() => {});
  }

  async function fetchWithTimeout(url, options, timeoutMs) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    try {
      if (ctrl && timeoutMs > 0) {
        timer = setTimeout(() => ctrl.abort(), timeoutMs);
      }
      return await global.fetch(url, ctrl ? { ...(options || {}), signal: ctrl.signal } : options);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function bestEffortPauseRunningProjectsInSupabase(accessToken, userId, reason) {
    const cfg = getSupabaseConfig();
    if (!cfg || !accessToken || !userId) return false;
    try {
      const res = await fetchWithTimeout(
        `${cfg.URL}/rest/v1/projects?owner_id=eq.${encodeURIComponent(userId)}&status=eq.RUNNING`,
        {
          method: 'PATCH',
          headers: {
            apikey: cfg.PUBLISHABLE_KEY,
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation'
          },
          body: JSON.stringify({ status: 'PAUSED' })
        },
        DISCONNECT_TIMEOUT_MS
      );
      return Boolean(res && res.ok);
    } catch {
      return false;
    }
  }

  async function readManualPrefs(userId) {
    if (!DevBridge.Storage || typeof DevBridge.Storage.get !== 'function') {
      return { chatgpt: false, antigravity: false };
    }
    const raw = await DevBridge.Storage.get(getPrefsKey(userId)).catch(() => null);
    if (raw && typeof raw === 'object') {
      return {
        chatgpt: Boolean(raw.chatgpt),
        antigravity: Boolean(raw.antigravity)
      };
    }
    return { chatgpt: false, antigravity: false };
  }

  async function writeManualPrefs(userId, nextPrefs) {
    if (!DevBridge.Storage || typeof DevBridge.Storage.set !== 'function') return;
    await DevBridge.Storage.set(getPrefsKey(userId), {
      chatgpt: Boolean(nextPrefs && nextPrefs.chatgpt),
      antigravity: Boolean(nextPrefs && nextPrefs.antigravity),
      updatedAt: new Date().toISOString()
    }).catch(() => {});
  }

  function isAuthExpiredError(status, err) {
    const sLower = String(status || '').toLowerCase();
    const eLower = String(err || '').toLowerCase();
    return (
      sLower.includes('auth') ||
      eLower.includes('logged in') ||
      eLower.includes('authenticated') ||
      eLower.includes('expired') ||
      eLower.includes('codex login')
    );
  }

  function getFriendlyProviderError(provider, status, err) {
    if (isAuthExpiredError(status, err)) {
      return provider === 'chatgpt'
        ? 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.'
        : 'Google Antigravity authentication has expired. Please sign in again and reconnect to continue.';
    }
    return provider === 'chatgpt'
      ? 'ChatGPT is disconnected. Please reconnect to continue your project.'
      : 'Google Antigravity is disconnected. Please reconnect to continue your project.';
  }

  function formatDisplayStatus(rawStatus, manuallyDisconnected) {
    if (manuallyDisconnected) return 'Disconnected';
    const raw = rawStatus || 'Unknown';
    if (raw === 'Checking...' || raw === 'Checking') return 'Checking';
    if (raw === 'Auth Required' || raw === 'Authentication Required') return 'Authentication Required';
    if (raw === 'Not Connected' || raw === 'Bridge Offline' || raw === 'Disconnected') return 'Disconnected';
    return raw;
  }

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
        technicalDetails: '',
        checks: null,
        manuallyDisconnected: false,
        verifiedUserId: null
      };

      if (auth.status === 'signed_in' && entry.verifiedUserId && currentUid && entry.verifiedUserId !== currentUid) {
        return {
          status: 'Unknown',
          displayStatus: 'Unknown',
          version: 'Not checked yet',
          lastVerified: null,
          error: 'Account changed. Checking live status required.',
          technicalDetails: '',
          checks: null,
          manuallyDisconnected: false,
          verifiedUserId: null
        };
      }

      const manualDis = Boolean(entry.manuallyDisconnected);
      let normalizedStatus = manualDis ? 'Disconnected' : (entry.status || 'Unknown');
      if (normalizedStatus === 'Not Connected' || normalizedStatus === 'Bridge Offline') {
        normalizedStatus = 'Disconnected';
      }
      const displayStatus = formatDisplayStatus(normalizedStatus, manualDis);
      const effectiveError =
        manualDis && (key === 'chatgpt' || key === 'antigravity')
          ? getFriendlyProviderError(key, 'Disconnected', '')
          : entry.error || '';
      return {
        ...entry,
        manuallyDisconnected: manualDis,
        status: normalizedStatus,
        displayStatus,
        error: effectiveError,
        rawStatus: entry.status || 'Unknown'
      };
    },

    formatConnectionStatus(rawStatus, manuallyDisconnected) {
      return formatDisplayStatus(rawStatus, manuallyDisconnected);
    },

    buildUserFacingReadinessError(cgRes, agRes, opts) {
      const options = opts || {};
      const missingProviders = [];
      const authExpiredProviders = [];
      const techParts = [];

      if (
        options.bridgeOffline ||
        (cgRes && !cgRes.manuallyDisconnected && (cgRes.code === 'BRIDGE_OFFLINE' || cgRes.pairedLocalBridge === false)) ||
        (agRes && !agRes.manuallyDisconnected && (agRes.code === 'BRIDGE_OFFLINE' || agRes.pairedLocalBridge === false))
      ) {
        const rawBridge = (cgRes && (cgRes.technicalDetails || cgRes.message)) || (agRes && (agRes.technicalDetails || agRes.message)) || '127.0.0.1:43117 unreachable';
        return {
          reason: 'BRIDGE_OFFLINE',
          missingProviders: ['bridge', 'chatgpt', 'antigravity'],
          authExpiredProviders: [],
          message: 'DevBridge Local Bridge is offline. Please restart it.',
          technicalDetails: rawBridge
        };
      }

      if (cgRes && !cgRes.ok && cgRes.status !== 'Connected') {
        missingProviders.push('chatgpt');
        if (!cgRes.manuallyDisconnected && isAuthExpiredError(cgRes.status, cgRes.technicalDetails || cgRes.message)) {
          authExpiredProviders.push('chatgpt');
        }
        techParts.push(`ChatGPT / Codex: ${cgRes.technicalDetails || cgRes.message || cgRes.status || 'Disconnected'}`);
      }
      if (agRes && !agRes.ok && agRes.status !== 'Connected') {
        missingProviders.push('antigravity');
        if (!agRes.manuallyDisconnected && isAuthExpiredError(agRes.status, agRes.technicalDetails || agRes.message)) {
          authExpiredProviders.push('antigravity');
        }
        techParts.push(`Google Antigravity: ${agRes.technicalDetails || agRes.message || agRes.status || 'Disconnected'}`);
      }

      const cgDown = missingProviders.includes('chatgpt');
      const agDown = missingProviders.includes('antigravity');
      const cgAuth = authExpiredProviders.includes('chatgpt');
      const agAuth = authExpiredProviders.includes('antigravity');

      let message = 'Both AI applications are connected and ready.';
      if (cgAuth && agAuth) {
        message = 'ChatGPT and Google Antigravity authentication has expired. Please sign in again and reconnect to continue.';
      } else if (cgAuth && agDown) {
        message = 'ChatGPT authentication has expired and Google Antigravity is disconnected. Please sign in again and reconnect to continue.';
      } else if (agAuth && cgDown) {
        message = 'Google Antigravity authentication has expired and ChatGPT is disconnected. Please sign in again and reconnect to continue.';
      } else if (cgAuth) {
        message = 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.';
      } else if (agAuth) {
        message = 'Google Antigravity authentication has expired. Please sign in again and reconnect to continue.';
      } else if (cgDown && agDown) {
        message = 'Both AI applications are disconnected. Please reconnect them to continue.';
      } else if (cgDown) {
        message = 'ChatGPT is disconnected. Please reconnect to continue your project.';
      } else if (agDown) {
        message = 'Google Antigravity is disconnected. Please reconnect to continue your project.';
      }

      return {
        reason: missingProviders.length ? 'PROVIDER_NOT_READY' : null,
        missingProviders,
        authExpiredProviders,
        message,
        technicalDetails: techParts.join(' | ')
      };
    },

    async hydrateManualPreferences() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in') return { chatgpt: false, antigravity: false };
      const uid = (s.auth.user && s.auth.user.id) || s.auth.userId || null;
      if (!uid) return { chatgpt: false, antigravity: false };
      const prefs = await readManualPrefs(uid);
      if (prefs.chatgpt || prefs.antigravity) {
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          for (const pk of ['chatgpt', 'antigravity']) {
            if (!draft.connections[pk]) draft.connections[pk] = {};
            if (prefs[pk]) {
              draft.connections[pk].manuallyDisconnected = true;
              draft.connections[pk].status = 'Disconnected';
              draft.connections[pk].error = getFriendlyProviderError(pk, 'Disconnected', '');
              draft.connections[pk].technicalDetails = draft.connections[pk].technicalDetails || `Manually disconnected (${pk}).`;
              draft.connections[pk].verifiedUserId = uid;
            }
          }
        });
      }
      return prefs;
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

    async testConnection(provider, options) {
      const opts = options || {};
      const explicitConnect = opts.explicitConnect === true;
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

      const prefsBefore = await readManualPrefs(startUid);
      const stateManuallyDis = Boolean(
        s.connections &&
          s.connections[provider] &&
          s.connections[provider].manuallyDisconnected &&
          (!s.connections[provider].verifiedUserId || s.connections[provider].verifiedUserId === startUid)
      );
      if (explicitConnect) {
        prefsBefore[provider] = false;
        await writeManualPrefs(startUid, prefsBefore);
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections[provider] = draft.connections[provider] || {};
          draft.connections[provider].manuallyDisconnected = false;
        });
      } else if (prefsBefore[provider] || stateManuallyDis) {
        if (!prefsBefore[provider]) {
          prefsBefore[provider] = true;
          await writeManualPrefs(startUid, prefsBefore);
        }
        const friendlyMsg = getFriendlyProviderError(provider, 'Disconnected', '');
        const techDetail = `User manually disconnected ${label}. Only an explicit Connect action restores this connection.`;
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections[provider] = draft.connections[provider] || {};
          draft.connections[provider].status = 'Disconnected';
          draft.connections[provider].manuallyDisconnected = true;
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].error = friendlyMsg;
          draft.connections[provider].technicalDetails = techDetail;
          draft.connections[provider].checks = { bridgeHealthy: true, manualConnectionEnabled: false };
          draft.connections[provider].verifiedUserId = startUid;
        });
        return {
          ok: false,
          code: 'MANUALLY_DISCONNECTED',
          connected: false,
          manuallyDisconnected: true,
          pairedLocalBridge: Boolean(activePairing && activePairing.userId === startUid),
          status: 'Disconnected',
          message: friendlyMsg,
          technicalDetails: techDetail
        };
      }

      if (!isSameSession(startUid)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed before checking connections.' };
      }

      await DevBridge.State.update((draft) => {
        draft.connections = draft.connections || {};
        draft.connections.bridge = draft.connections.bridge || {};
        draft.connections.bridge.status = 'Checking...';
        draft.connections.bridge.verifiedUserId = startUid;
        draft.connections[provider].status = 'Checking...';
        draft.connections[provider].verifiedUserId = startUid;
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
        const bridgeOfflineFriendly = 'DevBridge Local Bridge is offline. Please restart it.';
        const bridgeTechDetail = bridgeRes.message || '127.0.0.1:43117 unreachable';
        const prefsCurrent = await readManualPrefs(session.userId);
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections.bridge = {
            status: 'Disconnected',
            lastVerified: now,
            error: bridgeOfflineFriendly,
            technicalDetails: bridgeTechDetail,
            verifiedUserId: session.userId
          };
          for (const pk of ['chatgpt', 'antigravity']) {
            if (!draft.connections[pk]) draft.connections[pk] = {};
            const keepManual = Boolean(prefsCurrent[pk] || draft.connections[pk].manuallyDisconnected);
            draft.connections[pk].lastVerified = now;
            draft.connections[pk].manuallyDisconnected = keepManual;
            draft.connections[pk].status = 'Disconnected';
            draft.connections[pk].error = keepManual
              ? getFriendlyProviderError(pk, 'Disconnected', '')
              : bridgeOfflineFriendly;
            draft.connections[pk].technicalDetails = bridgeTechDetail;
            draft.connections[pk].checks = { bridgeHealthy: false };
            draft.connections[pk].verifiedUserId = session.userId;
          }
        });
        return {
          ok: false,
          code: bridgeRes.code || 'BRIDGE_OFFLINE',
          supabaseConnected: true,
          pairedLocalBridge: false,
          message: bridgeOfflineFriendly,
          technicalDetails: bridgeTechDetail
        };
      }

      let verifyRes;
      const verifyQuery = `${getBridgeUrl()}/v1/connections/verify?provider=${encodeURIComponent(provider)}${explicitConnect ? '&explicitConnect=true' : ''}`;
      try {
        verifyRes = await global.fetch(verifyQuery, {
          method: 'GET',
          headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken)
        });
        if (verifyRes.status === 401) {
          activePairing = null;
          bridgeRes = await pairWithLocalBridge(session.accessToken, session.userId);
          if (bridgeRes.ok) {
            verifyRes = await global.fetch(verifyQuery, {
              method: 'GET',
              headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken)
            });
          }
        }
      } catch (err) {
        activePairing = null;
        const rawErr = (err && err.message) || '127.0.0.1:43117 unreachable';
        const offlineMsg = 'DevBridge Local Bridge is offline. Please restart it.';
        if (isSameSession(session.userId)) {
          const prefsCurrent = await readManualPrefs(session.userId);
          await DevBridge.State.update((draft) => {
            draft.connections = draft.connections || {};
            draft.connections.bridge = {
              status: 'Disconnected',
              lastVerified: now,
              error: offlineMsg,
              technicalDetails: rawErr,
              verifiedUserId: session.userId
            };
            for (const pk of ['chatgpt', 'antigravity']) {
              if (!draft.connections[pk]) draft.connections[pk] = {};
              const keepManual = Boolean(prefsCurrent[pk] || draft.connections[pk].manuallyDisconnected);
              draft.connections[pk].lastVerified = now;
              draft.connections[pk].manuallyDisconnected = keepManual;
              draft.connections[pk].status = 'Disconnected';
              draft.connections[pk].error = keepManual
                ? getFriendlyProviderError(pk, 'Disconnected', '')
                : offlineMsg;
              draft.connections[pk].technicalDetails = rawErr;
              draft.connections[pk].checks = { bridgeHealthy: false };
              draft.connections[pk].verifiedUserId = session.userId;
            }
          });
        }
        return { ok: false, code: 'BRIDGE_OFFLINE', pairedLocalBridge: false, message: offlineMsg, technicalDetails: rawErr };
      }

      if (!isSameSession(session.userId)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed during provider check.' };
      }

      const verifyData = await verifyRes.json().catch(() => ({}));

      // Defense-in-depth: never mark Connected if either bridge or local prefs indicate manual disconnect unless explicitConnect
      const bridgeManual = Boolean(verifyData && verifyData.manuallyDisconnected);
      if (bridgeManual && !explicitConnect) {
        prefsBefore[provider] = true;
        await writeManualPrefs(session.userId, prefsBefore);
      }

      if (!verifyRes.ok || !verifyData.connected || (bridgeManual && !explicitConnect)) {
        const rawErr =
          (verifyData && (verifyData.technicalDetails || verifyData.error || verifyData.message)) ||
          `${label} verification failed.`;
        const nextStatus = bridgeManual ? 'Disconnected' : ((verifyData && verifyData.status) || 'Disconnected');
        const friendlyErr = bridgeManual
          ? getFriendlyProviderError(provider, 'Disconnected', '')
          : getFriendlyProviderError(provider, nextStatus, rawErr);
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections.bridge = {
            status: 'Connected',
            lastVerified: now,
            error: '',
            technicalDetails: '',
            verifiedUserId: session.userId
          };
          draft.connections[provider].lastVerified = now;
          draft.connections[provider].manuallyDisconnected = bridgeManual;
          draft.connections[provider].status = nextStatus;
          draft.connections[provider].version = (verifyData && verifyData.version) || 'Not detected';
          draft.connections[provider].error = friendlyErr;
          draft.connections[provider].technicalDetails = rawErr;
          draft.connections[provider].checks = (verifyData && verifyData.checks) || { bridgeHealthy: true };
          draft.connections[provider].verifiedUserId = session.userId;
        });
        return {
          ok: false,
          code: bridgeManual ? 'MANUALLY_DISCONNECTED' : 'PROVIDER_NOT_READY',
          connected: false,
          manuallyDisconnected: bridgeManual,
          pairedLocalBridge: true,
          status: nextStatus,
          version: verifyData && verifyData.version,
          checks: verifyData && verifyData.checks,
          message: friendlyErr,
          technicalDetails: rawErr
        };
      }

      await DevBridge.State.update((draft) => {
        draft.connections = draft.connections || {};
        draft.connections.bridge = {
          status: 'Connected',
          lastVerified: now,
          error: '',
          technicalDetails: '',
          verifiedUserId: session.userId
        };
        draft.connections[provider].lastVerified = now;
        draft.connections[provider].manuallyDisconnected = false;
        draft.connections[provider].status = 'Connected';
        draft.connections[provider].version = verifyData.version || 'v0.2.2';
        draft.connections[provider].error = '';
        draft.connections[provider].technicalDetails = '';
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

      await this.hydrateManualPreferences();
      await this.reconcilePendingDisconnects().catch(() => null);
      const [cgRes, agRes] = await Promise.all([
        this.testConnection('chatgpt', { explicitConnect: false }),
        this.testConnection('antigravity', { explicitConnect: false })
      ]);

      // Also check bridge reachability lightly when both providers are manually disconnected
      if (
        (cgRes.code === 'MANUALLY_DISCONNECTED' || cgRes.manuallyDisconnected) &&
        (agRes.code === 'MANUALLY_DISCONNECTED' || agRes.manuallyDisconnected)
      ) {
        const paired = await this.ensureBridgePairing().catch(() => ({ ok: false }));
        const now = new Date().toISOString();
        const uid = (s.auth.user && s.auth.user.id) || s.auth.userId || null;
        if (!paired || !paired.ok) {
          await DevBridge.State.update((draft) => {
            draft.connections = draft.connections || {};
            draft.connections.bridge = {
              status: 'Disconnected',
              lastVerified: now,
              error: 'DevBridge Local Bridge is offline. Please restart it.',
              technicalDetails: (paired && paired.message) || '127.0.0.1:43117 unreachable',
              verifiedUserId: uid
            };
          });
          return this.buildUserFacingReadinessError(cgRes, agRes, { bridgeOffline: true });
        }
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
          draft.connections.bridge = {
            status: 'Connected',
            lastVerified: now,
            error: '',
            technicalDetails: '',
            verifiedUserId: uid
          };
        });
      }

      if (cgRes.code === 'STALE_ACCOUNT_RESPONSE' || agRes.code === 'STALE_ACCOUNT_RESPONSE') {
        return {
          ok: false,
          reason: 'STALE_ACCOUNT_RESPONSE',
          missingProviders: [],
          message: 'Account changed while verifying connections.',
          technicalDetails: ''
        };
      }

      if (cgRes.code === 'SESSION_EXPIRED' || agRes.code === 'SESSION_EXPIRED') {
        return {
          ok: false,
          reason: 'SESSION_EXPIRED',
          missingProviders: [],
          message: 'Your sign-in session has expired. Please sign in again to continue.',
          technicalDetails: cgRes.message || agRes.message || ''
        };
      }

      const formatted = this.buildUserFacingReadinessError(cgRes, agRes);
      if (formatted.missingProviders.length > 0) {
        return {
          ok: false,
          reason: formatted.reason,
          missingProviders: formatted.missingProviders,
          authExpiredProviders: formatted.authExpiredProviders,
          details: { chatgpt: cgRes, antigravity: agRes },
          message: formatted.message,
          technicalDetails: formatted.technicalDetails
        };
      }

      return {
        ok: true,
        reason: null,
        missingProviders: [],
        authExpiredProviders: [],
        details: { chatgpt: cgRes, antigravity: agRes },
        message: 'Paired local bridge, ChatGPT, and Google Antigravity are connected and ready.',
        technicalDetails: ''
      };
    },

    refreshAllConnections() {
      return this.verifyAllConnectionsReady();
    },

    connect(provider) {
      return this.testConnection(provider, { explicitConnect: true });
    },

    reconnect(provider) {
      activePairing = null;
      return this.testConnection(provider, { explicitConnect: true });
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
        await this.reconcilePendingDisconnects().catch(() => null);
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

    async reconcilePendingDisconnects() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        return { ok: false, reconciled: [], remainingPending: [] };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        const cur = await readPendingDisconnects(
          (s.auth.user && s.auth.user.id) || s.auth.userId || null
        );
        return { ok: false, reconciled: [], remainingPending: cur };
      }
      const pending = await readPendingDisconnects(session.userId);
      if (pending.length === 0) {
        return { ok: true, reconciled: [], remainingPending: [] };
      }
      if (!activePairing || activePairing.userId !== session.userId) {
        await pairWithLocalBridge(session.accessToken, session.userId).catch(() => null);
      }
      if (!activePairing || activePairing.userId !== session.userId) {
        return { ok: false, reconciled: [], remainingPending: pending };
      }

      const reconciled = [];
      const remaining = [];
      for (const provider of pending) {
        let confirmed = false;
        try {
          const disRes = await fetchWithTimeout(
            `${getBridgeUrl()}/v1/connections/disconnect`,
            {
              method: 'POST',
              headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken),
              body: JSON.stringify({ provider })
            },
            DISCONNECT_TIMEOUT_MS
          );
          if (disRes && disRes.ok) {
            const disData = await disRes.json().catch(() => null);
            confirmed = Boolean(disData && disData.ok === true && disData.stopConfirmed === true);
          }
        } catch {
          confirmed = false;
        }
        if (confirmed) {
          reconciled.push(provider);
        } else {
          remaining.push(provider);
        }
      }
      await writePendingDisconnects(session.userId, remaining);
      if (reconciled.length > 0 && DevBridge.ProjectService && typeof DevBridge.ProjectService.syncFromSupabase === 'function') {
        await DevBridge.ProjectService.syncFromSupabase().catch(() => {});
      }
      return { ok: remaining.length === 0, reconciled, remainingPending: remaining };
    },

    async disconnect(provider) {
      const sBefore = DevBridge.State.get();
      const uid =
        sBefore && sBefore.auth && sBefore.auth.status === 'signed_in'
          ? ((sBefore.auth.user && sBefore.auth.user.id) || sBefore.auth.userId || null)
          : null;
      const friendlyMsg = getFriendlyProviderError(provider, 'Disconnected', '');
      const techMsg = `User manually disconnected ${provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity'}.`;

      if (uid) {
        const curPrefs = await readManualPrefs(uid);
        curPrefs[provider] = true;
        await writeManualPrefs(uid, curPrefs);
      }

      await DevBridge.State.update((draft) => {
        draft.connections = draft.connections || {};
        draft.connections[provider] = draft.connections[provider] || {};
        draft.connections[provider].previewConnected = false;
        draft.connections[provider].manuallyDisconnected = true;
        draft.connections[provider].status = 'Disconnected';
        draft.connections[provider].error = friendlyMsg;
        draft.connections[provider].technicalDetails = techMsg;
        draft.connections[provider].checks = { bridgeHealthy: true, manualConnectionEnabled: false };
        draft.connections[provider].verifiedUserId = uid;
        const otherKey = provider === 'chatgpt' ? 'antigravity' : 'chatgpt';
        const otherConnected = Boolean(
          draft.connections[otherKey] &&
            draft.connections[otherKey].status === 'Connected' &&
            !draft.connections[otherKey].manuallyDisconnected
        );
        if (!draft.connections.bridge) draft.connections.bridge = {};
        if (!otherConnected) {
          draft.connections.bridge.status = 'Disconnected';
        }
      });

      const s = DevBridge.State.get();
      const otherProvider = provider === 'chatgpt' ? 'antigravity' : 'chatgpt';
      const otherStillConnected = Boolean(
        s &&
          s.connections &&
          s.connections[otherProvider] &&
          s.connections[otherProvider].status === 'Connected' &&
          !s.connections[otherProvider].manuallyDisconnected
      );

      let pausedProjects = [];
      let stopConfirmed = false;
      let syncErrorDetail = '';
      if (s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (session.ok) {
          if (!activePairing || activePairing.userId !== session.userId) {
            await pairWithLocalBridge(session.accessToken, session.userId).catch((err) => {
              syncErrorDetail = (err && err.message) || 'Bridge pairing failed during disconnect.';
              return null;
            });
          }
          if (activePairing && activePairing.userId === session.userId) {
            try {
              const disRes = await fetchWithTimeout(
                `${getBridgeUrl()}/v1/connections/disconnect`,
                {
                  method: 'POST',
                  headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken),
                  body: JSON.stringify({ provider })
                },
                DISCONNECT_TIMEOUT_MS
              );
              const disData = await disRes.json().catch(() => null);
              if (disRes && disRes.ok && disData && disData.ok === true && disData.stopConfirmed === true) {
                stopConfirmed = true;
                if (Array.isArray(disData.pausedProjects)) {
                  pausedProjects = disData.pausedProjects;
                }
              } else {
                syncErrorDetail =
                  (disData && disData.message) ||
                  `Execution backend returned HTTP ${disRes ? disRes.status : 'unknown'} without confirming stop.`;
              }
            } catch (err) {
              syncErrorDetail = (err && err.message) || 'Disconnect request timed out or lost connection.';
            }

            if (stopConfirmed && !otherStillConnected) {
              await global
                .fetch(`${getBridgeUrl()}/v1/pairing/revoke`, {
                  method: 'POST',
                  headers: buildPairedHeaders(session.accessToken, activePairing.pairingToken),
                  body: JSON.stringify({})
                })
                .catch(() => {});
            }
          }

          if (!stopConfirmed) {
            const curPending = await readPendingDisconnects(session.userId);
            if (!curPending.includes(provider)) curPending.push(provider);
            await writePendingDisconnects(session.userId, curPending);
            await bestEffortPauseRunningProjectsInSupabase(
              session.accessToken,
              session.userId,
              friendlyMsg
            );
          } else {
            const curPending = await readPendingDisconnects(session.userId);
            await writePendingDisconnects(
              session.userId,
              curPending.filter((p) => p !== provider)
            );
          }

          if (stopConfirmed && !otherStillConnected) {
            activePairing = null;
            const cfg = getSupabaseConfig();
            const sessionKey = `ext-dev-${session.userId.slice(0, 8)}`;
            await global
              .fetch(`${cfg.URL}/rest/v1/rpc/release_active_session`, {
                method: 'POST',
                headers: {
                  apikey: cfg.PUBLISHABLE_KEY,
                  Authorization: `Bearer ${session.accessToken}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ p_session_key: sessionKey })
              })
              .catch(() => {});
          }
          if (pausedProjects.length > 0 && DevBridge.ProjectService && typeof DevBridge.ProjectService.syncFromSupabase === 'function') {
            await DevBridge.ProjectService.syncFromSupabase().catch(() => {});
          }
        } else {
          syncErrorDetail = session.message || 'Sign-in expired before disconnect could be confirmed.';
          if (uid) {
            const curPending = await readPendingDisconnects(uid);
            if (!curPending.includes(provider)) curPending.push(provider);
            await writePendingDisconnects(uid, curPending);
          }
        }
      } else {
        // Demo/signed-out mode has no running backend worker to stop
        stopConfirmed = true;
      }

      if (stopConfirmed && !otherStillConnected) {
        activePairing = null;
      }
      if (!stopConfirmed) {
        return {
          ok: false,
          code: 'DISCONNECT_SYNC_PENDING',
          provider,
          manuallyDisconnected: true,
          stopConfirmed: false,
          pendingDisconnectSync: true,
          pausedProjects,
          message: `${friendlyMsg} Execution stop has not been confirmed by the local bridge yet and will be reconciled automatically on reconnect.`,
          technicalDetails: syncErrorDetail || 'Backend did not confirm stop.'
        };
      }
      return {
        ok: true,
        provider,
        manuallyDisconnected: true,
        stopConfirmed: true,
        pendingDisconnectSync: false,
        pausedProjects,
        message: friendlyMsg
      };
    }
  };
})(window);
