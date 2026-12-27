(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  let activeSessionState = null;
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

  async function bestEffortPauseRunningProjectsInSupabase(accessToken, userId) {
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
    const sLower = String(status || '').toLowerCase();
    if (sLower.includes('unverified')) {
      const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
      return `${label} is installed, but authentication could not be verified offline. Open ${label} to confirm sign-in, then select Check Again.`;
    }
    if (isAuthExpiredError(status, err)) {
      return provider === 'chatgpt'
        ? 'Please sign in to ChatGPT again.'
        : 'Please sign in to Google Antigravity and reconnect to continue.';
    }
    return provider === 'chatgpt'
      ? 'ChatGPT is disconnected. Please reconnect to continue.'
      : 'Google Antigravity is disconnected. Please reconnect to continue.';
  }

  function formatDisplayStatus(rawStatus, manuallyDisconnected) {
    if (manuallyDisconnected) return 'Disconnected';
    const raw = rawStatus || 'Unknown';
    if (raw === 'Checking...' || raw === 'Checking') return 'Checking';
    if (raw === 'Auth Required' || raw === 'Authentication Required') return 'Authentication Required';
    if (raw === 'Auth Unverified') return 'Auth Unverified';
    if (raw === 'Not Connected' || raw === 'Disconnected') return 'Disconnected';
    return raw;
  }

  function getSupabaseConfig() {
    return (DevBridge.Config && DevBridge.Config.SUPABASE) || null;
  }

  function isSetupFailureCode(code) {
    return code === 'SETUP_REQUIRED' || code === 'HOST_DISCONNECTED' || code === 'HOST_CONNECT_FAILED';
  }

  DevBridge.ConnectionService = {
    getActivePairing() {
      return activeSessionState ? { ...activeSessionState } : null;
    },

    clearLocalPairing() {
      activeSessionState = null;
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
          error: 'Account changed. Checking status required.',
          technicalDetails: '',
          checks: null,
          manuallyDisconnected: false,
          verifiedUserId: null
        };
      }

      const manualDis = Boolean(entry.manuallyDisconnected);
      let normalizedStatus = manualDis ? 'Disconnected' : (entry.status || 'Unknown');
      if (normalizedStatus === 'Not Connected') {
        normalizedStatus = 'Disconnected';
      }
      const displayStatus = formatDisplayStatus(normalizedStatus, manualDis);
      const effectiveError =
        manualDis && (key === 'chatgpt' || key === 'antigravity')
          ? getFriendlyProviderError(key, 'Disconnected', '')
          : entry.error || '';
      const checks = entry.checks && typeof entry.checks === 'object' ? entry.checks : null;
      const automaticExecutionReady =
        !manualDis &&
        normalizedStatus === 'Connected' &&
        Boolean(checks && checks.automaticDevelopmentAvailable === true);
      const readinessLabel =
        manualDis
          ? 'Disconnected'
          : (checks && checks.readinessLabel) ||
            (normalizedStatus === 'Connected'
              ? automaticExecutionReady
                ? 'Secure Execution Ready'
                : 'Connected (Interactive Only)'
              : displayStatus);
      return {
        ...entry,
        manuallyDisconnected: manualDis,
        status: normalizedStatus,
        displayStatus,
        readinessLabel,
        automaticExecutionReady,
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
        options.setupRequired ||
        (cgRes && !cgRes.manuallyDisconnected && isSetupFailureCode(cgRes.code)) ||
        (agRes && !agRes.manuallyDisconnected && isSetupFailureCode(agRes.code))
      ) {
        const rawTech = (cgRes && (cgRes.technicalDetails || cgRes.message)) || (agRes && (agRes.technicalDetails || agRes.message)) || 'Native Messaging host unavailable';
        const isReconnecting =
          (cgRes && cgRes.code === 'HOST_DISCONNECTED') || (agRes && agRes.code === 'HOST_DISCONNECTED');
        return {
          reason: isReconnecting ? 'RECONNECTING' : 'SETUP_REQUIRED',
          missingProviders: ['chatgpt', 'antigravity'],
          authExpiredProviders: [],
          message: isReconnecting
            ? 'DevBridge is reconnecting automatically.'
            : 'DevBridge setup is incomplete. Select Repair Setup to continue.',
          technicalDetails: rawTech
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

      const cgAutoBlocked = Boolean(
        cgRes &&
          cgRes.status === 'Connected' &&
          cgRes.checks &&
          (cgRes.checks.automaticDevelopmentAvailable === false ||
            cgRes.checks.readinessLabel === 'Secure Execution Unavailable')
      );
      const agAutoBlocked = Boolean(
        agRes &&
          agRes.status === 'Connected' &&
          agRes.checks &&
          (agRes.checks.automaticDevelopmentAvailable === false ||
            agRes.checks.readinessLabel === 'Secure Execution Unavailable')
      );

      let message = 'Both AI applications are connected. Automatic execution requires verified sandbox readiness.';
      if (cgAuth && agAuth) {
        message = 'ChatGPT and Google Antigravity authentication has expired. Please sign in again and reconnect.';
      } else if (cgAuth && agDown) {
        message = 'Please sign in to ChatGPT again. Google Antigravity is disconnected.';
      } else if (agAuth && cgDown) {
        message = 'Google Antigravity authentication has expired. ChatGPT is disconnected.';
      } else if (cgAuth) {
        message = 'Please sign in to ChatGPT again.';
      } else if (agAuth) {
        message = 'Google Antigravity authentication has expired. Please sign in again and reconnect.';
      } else if (cgDown && agDown) {
        message = 'Both AI applications are disconnected. Please reconnect them to continue.';
      } else if (cgDown) {
        message = 'ChatGPT is disconnected. Please reconnect to continue.';
      } else if (agDown) {
        message = 'Google Antigravity is disconnected. Please reconnect to continue.';
      } else if (agAutoBlocked && cgAutoBlocked) {
        message = 'Both AI applications are signed in, but unattended automatic execution is currently blocked (SECURE_PROVIDER_EXECUTION_UNAVAILABLE). Interactive MCP and free verification remain available.';
      } else if (agAutoBlocked) {
        message = 'Google Antigravity is signed in, but unattended automatic coding is blocked (SECURE_PROVIDER_EXECUTION_UNAVAILABLE). Interactive MCP, review, and free verification remain available.';
      } else if (cgAutoBlocked) {
        message = 'ChatGPT is signed in, but unattended automatic execution is blocked (SECURE_PROVIDER_EXECUTION_UNAVAILABLE). Interactive MCP and free verification remain available.';
      }

      if (!missingProviders.length && (cgAutoBlocked || agAutoBlocked)) {
        return {
          reason: 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
          missingProviders: [],
          authExpiredProviders: [],
          blockedAutomaticProviders: [
            ...(cgAutoBlocked ? ['chatgpt'] : []),
            ...(agAutoBlocked ? ['antigravity'] : [])
          ],
          message,
          technicalDetails: techParts.join(' | ') || 'Provider login succeeded, but restricted automatic tool enforcement is unverified.'
        };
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
      if (provider === 'chatgpt') {
        return {
          title: 'ChatGPT / Codex Setup',
          summary: 'DevBridge automatically connects through Microsoft Edge Native Messaging and verifies your OpenAI Codex CLI login.',
          steps: [
            'If DevBridge setup is incomplete, run DevBridge-AI-Setup.exe and select Repair Setup.',
            'Sign in to OpenAI Codex CLI with your ChatGPT account (codex login).',
            'Click Connect ChatGPT or Check Again in DevBridge.'
          ],
          command: 'codex login'
        };
      }
      return {
        title: 'Google Antigravity Setup',
        summary: 'DevBridge automatically connects through Microsoft Edge Native Messaging and checks your Antigravity installation.',
        steps: [
          'If DevBridge setup is incomplete, run DevBridge-AI-Setup.exe and select Repair Setup.',
          'Install and sign in to Google Antigravity IDE on this computer.',
          'Click Connect Antigravity or Check Again in DevBridge.'
        ],
        command: ''
      };
    },

    async ensureBackendReady() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        return { ok: false, code: 'NOT_SIGNED_IN', message: 'Sign in before connecting your AI applications.' };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED', message: session.message || 'Sign in again.' };
      }
      if (!DevBridge.BackendService) {
        return {
          ok: false,
          code: 'SETUP_REQUIRED',
          message: 'DevBridge setup is incomplete. Select Repair Setup to continue.'
        };
      }
      const healthRes = await DevBridge.BackendService.health();
      if (!healthRes.ok) {
        const code = (healthRes.body && healthRes.body.code) || 'SETUP_REQUIRED';
        const message =
          code === 'HOST_DISCONNECTED'
            ? 'DevBridge is reconnecting automatically.'
            : 'DevBridge setup is incomplete. Select Repair Setup to continue.';
        return {
          ok: false,
          code,
          message,
          technicalDetails: (healthRes.body && (healthRes.body.technicalDetails || healthRes.body.message)) || ''
        };
      }
      activeSessionState = {
        userId: session.userId,
        transport: 'native-messaging',
        connectedAt: new Date().toISOString()
      };
      await this.reconcilePendingDisconnects().catch(() => null);
      return { ok: true, session, pairing: activeSessionState };
    },

    async ensureBridgePairing() {
      return this.ensureBackendReady();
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
        const msg = `Sign in before connecting ${label}.`;
        await DevBridge.State.update((draft) => {
          draft.connections = draft.connections || {};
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
          draft.connections[provider].checks = { backendHealthy: true, manualConnectionEnabled: false };
          draft.connections[provider].verifiedUserId = startUid;
        });
        return {
          ok: false,
          code: 'MANUALLY_DISCONNECTED',
          connected: false,
          manuallyDisconnected: true,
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
        draft.connections[provider].status = 'Checking';
        draft.connections[provider].verifiedUserId = startUid;
        draft.connections[provider].error = '';
      });

      const ready = await this.ensureBackendReady();
      if (!ready.ok) {
        if (ready.code === 'SESSION_EXPIRED') {
          activeSessionState = null;
        }
        const isSetup = isSetupFailureCode(ready.code);
        const uiStatus = isSetup ? 'Setup Required' : 'Disconnected';
        if (!startUid || isSameSession(startUid)) {
          const prefsCurrent = await readManualPrefs(startUid);
          await DevBridge.State.update((draft) => {
            draft.connections = draft.connections || {};
            draft.connections.bridge = {
              status: uiStatus,
              lastVerified: now,
              error: ready.message,
              technicalDetails: ready.technicalDetails || '',
              verifiedUserId: startUid
            };
            const keepManual = Boolean(prefsCurrent[provider] || draft.connections[provider].manuallyDisconnected);
            draft.connections[provider].lastVerified = now;
            draft.connections[provider].manuallyDisconnected = keepManual;
            draft.connections[provider].status = keepManual ? 'Disconnected' : uiStatus;
            draft.connections[provider].error = keepManual
              ? getFriendlyProviderError(provider, 'Disconnected', '')
              : ready.message;
            draft.connections[provider].technicalDetails = ready.technicalDetails || '';
            draft.connections[provider].checks = { backendHealthy: false };
            draft.connections[provider].verifiedUserId = startUid;
          });
        }
        return {
          ok: false,
          code: ready.code || 'SETUP_REQUIRED',
          message: ready.message,
          technicalDetails: ready.technicalDetails || ''
        };
      }

      const session = ready.session;
      if (!isSameSession(session.userId)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed during connection check.' };
      }

      const verifyRes = await DevBridge.BackendService.connectionsVerify(
        session.accessToken,
        provider,
        explicitConnect
      );

      if (!isSameSession(session.userId)) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE', message: 'Account changed during provider check.' };
      }

      const verifyData = (verifyRes && verifyRes.body) || {};
      const backendManual = Boolean(verifyData.manuallyDisconnected);
      if (backendManual && !explicitConnect) {
        prefsBefore[provider] = true;
        await writeManualPrefs(session.userId, prefsBefore);
      }

      if (!verifyRes.ok || !verifyData.connected || (backendManual && !explicitConnect)) {
        const rawErr =
          verifyData.technicalDetails || verifyData.error || verifyData.message || `${label} verification failed.`;
        const nextStatus = backendManual ? 'Disconnected' : (verifyData.status || 'Disconnected');
        const friendlyErr = backendManual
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
          draft.connections[provider].manuallyDisconnected = backendManual;
          draft.connections[provider].status = nextStatus;
          draft.connections[provider].version = verifyData.version || 'Not detected';
          draft.connections[provider].error = friendlyErr;
          draft.connections[provider].technicalDetails = rawErr;
          draft.connections[provider].checks = verifyData.checks || { backendHealthy: true };
          draft.connections[provider].verifiedUserId = session.userId;
        });
        return {
          ok: false,
          code: backendManual ? 'MANUALLY_DISCONNECTED' : (verifyData.code || 'PROVIDER_NOT_READY'),
          connected: false,
          manuallyDisconnected: backendManual,
          status: nextStatus,
          version: verifyData.version,
          checks: verifyData.checks,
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
        draft.connections[provider].checks = verifyData.checks || { backendHealthy: true };
        draft.connections[provider].verifiedUserId = session.userId;
      });

      return {
        ok: true,
        connected: true,
        status: 'Connected',
        version: verifyData.version,
        checks: verifyData.checks,
        message: `${label} is connected and ready.`
      };
    },

    async verifyAllConnectionsReady() {
      const s = DevBridge.State.get();
      if (!s || !s.auth || s.auth.status !== 'signed_in' || !DevBridge.AuthService) {
        return {
          ok: false,
          reason: 'SESSION_EXPIRED',
          missingProviders: ['chatgpt', 'antigravity'],
          message: 'Please sign in before starting a project.'
        };
      }

      await this.hydrateManualPreferences();
      await this.reconcilePendingDisconnects().catch(() => null);
      const [cgRes, agRes] = await Promise.all([
        this.testConnection('chatgpt', { explicitConnect: false }),
        this.testConnection('antigravity', { explicitConnect: false })
      ]);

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
        message: 'Both AI applications are connected and ready.',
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
      return this.testConnection(provider, { explicitConnect: true });
    },

    async validateWorkspaceFolder(workspacePath, options) {
      const opts = options || {};
      if (opts.approvedByUser !== true) {
        return { ok: false, code: 'EXPLICIT_APPROVAL_REQUIRED', message: 'Explicit user approval is required.' };
      }
      const ready = await this.ensureBackendReady();
      if (!ready.ok) return ready;
      const res = await DevBridge.BackendService.workspaceValidate(ready.session.accessToken, {
        workspacePath,
        createIfMissing: Boolean(opts.createIfMissing),
        approvedByUser: true
      });
      const data = res.body || {};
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
      const ready = await this.ensureBackendReady();
      if (!ready.ok) return ready;
      const res = await DevBridge.BackendService.workspaceBrowse(ready.session.accessToken);
      const data = res.body || {};
      if (!res.ok) {
        return { ok: false, code: data.code || 'BROWSE_FAILED', message: data.message || 'Folder selection failed.' };
      }
      return data;
    },

    async authorizeWorkspace(projectId, workspacePath, approvedByUser) {
      if (approvedByUser !== true) {
        return { ok: false, code: 'EXPLICIT_APPROVAL_REQUIRED', message: 'Explicit user approval is required.' };
      }
      const ready = await this.ensureBackendReady();
      if (!ready.ok) return ready;
      const res = await DevBridge.BackendService.workspaceAuthorize(ready.session.accessToken, {
        projectId,
        workspacePath,
        approvedByUser: true
      });
      const data = res.body || {};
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
      if (!DevBridge.BackendService) {
        return { ok: false, reconciled: [], remainingPending: pending };
      }

      const reconciled = [];
      const remaining = [];
      for (const provider of pending) {
        let confirmed = false;
        try {
          const disRes = await DevBridge.BackendService.connectionsDisconnect(
            session.accessToken,
            provider,
            { timeoutMs: DISCONNECT_TIMEOUT_MS }
          );
          const disData = (disRes && disRes.body) || {};
          confirmed = Boolean(disRes && disRes.ok && disData.ok === true && disData.stopConfirmed === true);
        } catch {
          confirmed = false;
        }
        if (confirmed) reconciled.push(provider);
        else remaining.push(provider);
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
        draft.connections[provider].checks = { backendHealthy: true, manualConnectionEnabled: false };
        draft.connections[provider].verifiedUserId = uid;
      });

      const s = DevBridge.State.get();
      let pausedProjects = [];
      let stopConfirmed = false;
      let syncErrorDetail = '';

      if (s && s.auth && s.auth.status === 'signed_in' && DevBridge.AuthService) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (session.ok) {
          if (DevBridge.BackendService) {
            try {
              const disRes = await DevBridge.BackendService.connectionsDisconnect(
                session.accessToken,
                provider,
                { timeoutMs: DISCONNECT_TIMEOUT_MS }
              );
              const disData = (disRes && disRes.body) || {};
              if (disRes && disRes.ok && disData.ok === true && disData.stopConfirmed === true) {
                stopConfirmed = true;
                if (Array.isArray(disData.pausedProjects)) {
                  pausedProjects = disData.pausedProjects;
                }
              } else {
                syncErrorDetail = disData.message || 'Backend did not confirm execution stop yet.';
              }
            } catch (err) {
              syncErrorDetail = (err && err.message) || 'Disconnect request lost connection.';
            }
          }

          if (!stopConfirmed) {
            const curPending = await readPendingDisconnects(session.userId);
            if (!curPending.includes(provider)) curPending.push(provider);
            await writePendingDisconnects(session.userId, curPending);
            await bestEffortPauseRunningProjectsInSupabase(session.accessToken, session.userId);
          } else {
            const curPending = await readPendingDisconnects(session.userId);
            await writePendingDisconnects(
              session.userId,
              curPending.filter((p) => p !== provider)
            );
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
        stopConfirmed = true;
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
          message: `${friendlyMsg} Execution stop has not been confirmed yet and will be reconciled automatically.`,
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
