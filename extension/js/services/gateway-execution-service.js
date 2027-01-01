(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const STORAGE_KEY = 'devbridge_gateway_projects_v1';
  const GATEWAY_BASE_URL = 'http://127.0.0.1:4000';
  const GATEWAY_MODEL = 'alpha-ai';
  const APPROVED_FREE_PROVIDERS = Object.freeze([
    'cloudflare', 'gemini', 'groq', 'nvidia', 'openrouter', 'zai'
  ]);
  const BLOCKED_PROVIDERS = Object.freeze(['sambanova']);
  const ROUTING_CATEGORIES = Object.freeze({
    newImplementation: 'code_generation',
    bugFix: 'code_debugging',
    architecture: 'software_architecture',
    largeContext: 'long_context',
    explanation: 'code_explanation'
  });

  const DEFAULT_BUDGETS = Object.freeze({
    codex: 3, // 1 plan + 1 initial review + 1 extra review
    gateway: 6, // 1 impl + 2 test corrections + 1 review correction + 2 fallback reserve
    maxTokens: null // optional user-approved token cap
  });

  const MODE_INFO = Object.freeze({
    id: 'gateway',
    label: 'Automatic Gateway',
    description:
      'Codex plans and reviews your project. Alpha X AI Gateway generates and corrects the code. DevBridge tests and delivers verified files.',
    providers: Object.freeze({
      planning: 'codex',
      coding: 'alpha-x-gateway',
      testing: 'devbridge',
      correction: 'alpha-x-gateway',
      review: 'codex',
      delivery: 'devbridge'
    })
  });

  function validateGatewayEndpoint(rawUrl) {
    try {
      const u = new URL(String(rawUrl || GATEWAY_BASE_URL));
      if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || u.port !== '4000') {
        return { ok: false, code: 'INVALID_GATEWAY_ENDPOINT', reason: 'Only http://127.0.0.1:4000 is approved.' };
      }
      if (u.username || u.password || u.search || u.hash) {
        return { ok: false, code: 'INVALID_GATEWAY_ENDPOINT', reason: 'Credentials, queries, and fragments are rejected.' };
      }
      return { ok: true, baseUrl: `${u.protocol}//${u.hostname}:${u.port}` };
    } catch {
      return { ok: false, code: 'INVALID_GATEWAY_ENDPOINT', reason: 'Malformed gateway URL.' };
    }
  }

  function isApprovedProvider(providerName, allowlist) {
    const p = String(providerName || '').trim().toLowerCase();
    if (!p || BLOCKED_PROVIDERS.includes(p)) return false;
    const allowed = new Set((allowlist && allowlist.length ? allowlist : APPROVED_FREE_PROVIDERS).map((x) => String(x).toLowerCase()));
    return allowed.has(p);
  }

  function stripMarkdownJsonFence(raw) {
    const s = String(raw || '').trim();
    const m = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
    return m ? m[1].trim() : s;
  }

  function parseStructuredProposal(rawText, approvedTargets) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
      return { ok: false, code: 'EMPTY_RESPONSE', reason: 'Gateway returned an empty response.' };
    }
    let parsed;
    try {
      parsed = JSON.parse(stripMarkdownJsonFence(rawText));
    } catch {
      return { ok: false, code: 'MALFORMED_JSON', reason: 'Gateway response was not valid structured JSON.' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: 'INVALID_PROPOSAL_SCHEMA', reason: 'Proposal must be a JSON object.' };
    }
    if (!Array.isArray(parsed.proposedFiles) || parsed.proposedFiles.length === 0) {
      return { ok: false, code: 'EMPTY_PROPOSAL', reason: 'Proposal contains no proposedFiles.' };
    }
    const allowed = new Set((approvedTargets || []).map((f) => String(f).replace(/\\/g, '/').toLowerCase()));
    let totalBytes = 0;
    for (const f of parsed.proposedFiles) {
      const p = String((f && f.path) || '').replace(/\\/g, '/');
      if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..') || p.includes(':') || p.includes('\0')) {
        return { ok: false, code: 'UNSAFE_PATH', reason: `Unsafe path rejected: ${p}` };
      }
      if (/(^|\/)\.env($|\.)|\.(pem|key|pfx|p12|exe|dll|ps1|bat|cmd|vbs)$/i.test(p)) {
        return { ok: false, code: 'PROTECTED_FILE', reason: `Protected/executable file rejected: ${p}` };
      }
      if (f.operation !== 'write' || typeof f.content !== 'string' || !f.content.trim()) {
        return { ok: false, code: 'INVALID_OPERATION', reason: `Invalid or incomplete file content for: ${p}` };
      }
      if (/(?:sk-|axg_|sb_secret_|AIza|ghp_)[A-Za-z0-9._-]{12,}/i.test(f.content)) {
        return { ok: false, code: 'SECRET_DETECTED', reason: `Potential credential detected in generated file: ${p}` };
      }
      if (allowed.size > 0 && !allowed.has(p.toLowerCase())) {
        return { ok: false, code: 'UNEXPECTED_FILE', reason: `File outside approved targets: ${p}` };
      }
      totalBytes += f.content.length;
      if (totalBytes > 200 * 1024) {
        return { ok: false, code: 'PROPOSAL_TOO_LARGE', reason: 'Proposal exceeded 200 KiB size limit.' };
      }
    }
    return {
      ok: true,
      proposal: {
        implementationSummary: String(parsed.implementationSummary || 'Gateway implementation proposal').slice(0, 1000),
        proposedFiles: parsed.proposedFiles.map((f) => ({
          path: String(f.path).replace(/\\/g, '/'),
          operation: 'write',
          content: f.content
        }))
      }
    };
  }

  function evaluateGatewayReadiness(state) {
    const s = state || {};
    const ep = validateGatewayEndpoint(s.baseUrl || GATEWAY_BASE_URL);
    if (!ep.ok) {
      return { ready: false, status: 'INVALID_GATEWAY_RESPONSE', reason: ep.reason, freeOnly: false, activeProviders: [], eligibleModels: 0 };
    }
    if (s.nativeHostConnected === false) {
      return { ready: false, status: 'EXECUTION_BLOCKED', reason: 'Native messaging host is unavailable.', freeOnly: s.freeOnly !== false, activeProviders: [], eligibleModels: 0 };
    }
    if (s.codexAuthenticated === false) {
      return { ready: false, status: 'AUTHENTICATION_REQUIRED', reason: 'ChatGPT / Codex authentication is required for planning and review.', freeOnly: s.freeOnly !== false, activeProviders: [], eligibleModels: 0 };
    }
    if (!s.gatewayOnline) {
      return { ready: false, status: 'GATEWAY_OFFLINE', reason: 'Alpha X AI Gateway is not running on http://127.0.0.1:4000.', freeOnly: true, activeProviders: [], eligibleModels: 0 };
    }
    if (s.gatewayAuthenticated === false) {
      return { ready: false, status: 'AUTHENTICATION_REQUIRED', reason: 'Alpha X Gateway client authentication failed.', freeOnly: s.freeOnly !== false, activeProviders: [], eligibleModels: 0 };
    }
    if (s.freeOnly !== true || s.allowPaidModels === true) {
      return { ready: false, status: 'PAID_MODEL_BLOCKED', reason: 'Free-only policy violation: FREE_ONLY=true and ALLOW_PAID_MODELS=false are required.', freeOnly: false, activeProviders: [], eligibleModels: 0 };
    }
    if (s.windowsSandboxAvailable === false) {
      return { ready: false, status: 'SANDBOX_UNAVAILABLE', reason: 'Windows AppContainer sandbox is unavailable.', freeOnly: true, activeProviders: [], eligibleModels: 0 };
    }
    const activeProviders = Array.isArray(s.activeProviders)
      ? s.activeProviders.filter((p) => isApprovedProvider(p, s.approvedProviders))
      : [];
    const eligibleModels = Number(s.eligibleModels || 0);
    if (activeProviders.length === 0 || eligibleModels <= 0) {
      return { ready: false, status: 'NO_ELIGIBLE_MODELS', reason: 'No approved free coding models are currently available.', freeOnly: true, activeProviders, eligibleModels };
    }
    if (s.quotaStatus === 'EXHAUSTED') {
      return { ready: false, status: 'QUOTA_EXHAUSTED', reason: 'All approved free provider quotas are exhausted.', freeOnly: true, activeProviders, eligibleModels };
    }
    return {
      ready: true,
      status: s.quotaStatus === 'UNKNOWN' ? 'QUOTA_UNKNOWN' : 'READY',
      reason: s.quotaStatus === 'UNKNOWN'
        ? 'Gateway ready; one or more providers report unknown remaining quota.'
        : 'Alpha X AI Gateway ready (free-only enforced).',
      freeOnly: true,
      allowPaidModels: false,
      activeProviders,
      eligibleModels
    };
  }

  let nativeTransportFactory = null;
  let activePort = null;
  let activeProjectId = null;
  let activeNonce = null;
  let activeRunState = 'idle'; // idle | checking | running | paused
  let checkTimer = null;
  let stallTimer = null;
  let selectedGatewayProjectId = null;
  let cachedProjects = null;
  const listeners = new Set();
  const MAX_HISTORY = 50;
  const CHECK_TIMEOUT_MS = 35000;
  const STALL_TIMEOUT_MS = 250000; // Exceeds 240s Mode 3 JS hard deadline so valid waits are never falsely flagged stalled
  const CODEX_REQ_RE = /Codex\s+(\d+)\/(\d+)\s*•\s*(.+)/i;
  const GW_REQ_RE = /Gateway\s+(\d+)\/(\d+)\s*•\s*([^•]+?)\s*•\s*([^•]+?)(?:\s*•\s*(.+))?$/i;
  const FILE_DONE_RE = /File completed\s*•\s*(\S+)\s*•\s*(\S+)\s*•\s*([\d.]+s)/i;
  const PASS_RE = /Sandbox passed\s*•\s*(\d+)\s*tests/i;
  const REVIEW_RE = /Review:\s*(ACCEPTED|CHANGES_REQUIRED|REJECTED)/i;

  function genProjectId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return 'gw_' + global.crypto.randomUUID();
    }
    return 'gw_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function hasChromeStorage() {
    return Boolean(global.chrome && global.chrome.storage && global.chrome.storage.local);
  }

  function hasNativeConnect() {
    return Boolean(
      nativeTransportFactory ||
        (global.chrome && global.chrome.runtime && typeof global.chrome.runtime.connectNative === 'function')
    );
  }

  function emit(event) {
    for (const fn of listeners) {
      try { fn(event); } catch {}
    }
  }

  function loadProjectsSync() {
    if (cachedProjects) return cachedProjects;
    try {
      const raw = global.localStorage ? global.localStorage.getItem(STORAGE_KEY) : null;
      const parsed = raw ? JSON.parse(raw) : [];
      cachedProjects = Array.isArray(parsed) ? parsed : [];
    } catch {
      cachedProjects = [];
    }
    return cachedProjects;
  }

  async function loadProjects() {
    if (hasChromeStorage()) {
      try {
        const res = await global.chrome.storage.local.get(STORAGE_KEY);
        if (Array.isArray(res && res[STORAGE_KEY])) {
          cachedProjects = res[STORAGE_KEY];
          return cachedProjects;
        }
      } catch {}
    }
    return loadProjectsSync();
  }

  async function saveProjects(list) {
    const trimmed = list.slice(0, MAX_HISTORY);
    cachedProjects = trimmed;
    if (hasChromeStorage()) {
      try { await global.chrome.storage.local.set({ [STORAGE_KEY]: trimmed }); } catch {}
    }
    try {
      if (global.localStorage) global.localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
    } catch {}
    emit({ type: 'history', projects: trimmed });
  }

  async function upsertProject(record) {
    const list = [...(await loadProjects())];
    const idx = list.findIndex((p) => p.id === record.id);
    if (idx >= 0) list[idx] = { ...list[idx], ...record, updatedAt: new Date().toISOString() };
    else list.unshift({ ...record, updatedAt: new Date().toISOString() });
    await saveProjects(list);
    return idx >= 0 ? list[idx] : list[0];
  }

  function clearTimers() {
    if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
  }

  function closeActivePort() {
    clearTimers();
    const p = activePort;
    activePort = null;
    activeNonce = null;
    activeProjectId = null;
    activeRunState = 'idle';
    if (p && typeof p.disconnect === 'function') {
      try { p.disconnect(); } catch {}
    }
  }

  function mapPhase(msg, current) {
    const low = String(msg || '').toLowerCase();
    if (low.includes('checking chatgpt') || low.includes('gateway ready')) return 'checking';
    if (low.includes('planning') || low.startsWith('plan •')) return 'planning';
    if (low.includes('code_generation')) return 'coding';
    if (low.includes('code_debugging') || low.includes('switching to next approved')) return 'correction';
    if (low.includes('testing') || low.includes('sandbox passed')) return 'testing';
    if (low.includes('review:')) return 'review';
    if (low.includes('project-mode3-') || low.includes('delivery')) return 'delivery';
    return current || 'checking';
  }

  function buildCombinedDescription(input) {
    const parts = [String(input.description || '').trim()];
    if (input.features && String(input.features).trim()) {
      parts.push('Required features: ' + String(input.features).trim());
    }
    if (input.instructions && String(input.instructions).trim()) {
      parts.push('Instructions: ' + String(input.instructions).trim());
    }
    return parts.filter(Boolean).join('\n');
  }

  function setNativeTransportForTests(factory) {
    nativeTransportFactory = typeof factory === 'function' ? factory : null;
  }

  /**
   * Non-generating probe of Alpha X AI Gateway via the trusted native messaging
   * host (com.devbridge.custom_v1). Avoids MV3 CSP connect-src violations and
   * keeps DPAPI GATEWAY_API_KEY strictly inside the native backend.
   * Pass fetchImpl only for isolated offline unit tests.
   */
  async function probeGatewayHealth(fetchImpl) {
    if (fetchImpl) {
      const ep = validateGatewayEndpoint(GATEWAY_BASE_URL);
      if (!ep.ok) return evaluateGatewayReadiness({ gatewayOnline: false });
      try {
        const resp = await fetchImpl(`${ep.baseUrl}/health`, { method: 'GET', redirect: 'error' });
        if (!resp.ok) return evaluateGatewayReadiness({ gatewayOnline: false });
        const data = await resp.json();
        if (!data || data.status !== 'ok' || data.gateway !== 'Alpha X AI Gateway') {
          return { ready: false, status: 'INVALID_GATEWAY_RESPONSE', reason: 'Unexpected service on port 4000.', freeOnly: false, activeProviders: [], eligibleModels: 0 };
        }
        return evaluateGatewayReadiness({
          gatewayOnline: true, gatewayAuthenticated: true,
          freeOnly: data.free_only === true, allowPaidModels: data.allow_paid_models === true,
          activeProviders: data.active_providers || [],
          eligibleModels: Number(data.verified_available_models || 0),
          quotaStatus: data.quota_status || 'UNKNOWN'
        });
      } catch {
        return evaluateGatewayReadiness({ gatewayOnline: false });
      }
    }

    const canNative = Boolean(
      nativeTransportFactory ||
        (global.chrome && global.chrome.runtime && typeof global.chrome.runtime.connectNative === 'function')
    );
    if (!canNative) {
      return {
        ready: false,
        status: 'NATIVE_HOST_UNAVAILABLE',
        nativeHostConnected: false,
        gatewayOnline: false,
        authenticated: false,
        freeOnly: true,
        activeProviders: [],
        configuredProviderCount: 0,
        registeredModels: 0,
        eligibleModels: 0,
        quotaStatus: 'UNAVAILABLE',
        reason: 'Native messaging host com.devbridge.custom_v1 is unavailable in this context.'
      };
    }

    return await new Promise((resolve) => {
      let settled = false;
      let port;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { if (port) port.disconnect(); } catch {}
        resolve(res);
      };
      const timer = setTimeout(() => {
        finish({
          ready: false,
          status: 'NATIVE_HOST_TIMEOUT',
          nativeHostConnected: false,
          gatewayOnline: false,
          authenticated: false,
          freeOnly: true,
          activeProviders: [],
          configuredProviderCount: 0,
          registeredModels: 0,
          eligibleModels: 0,
          quotaStatus: 'UNAVAILABLE',
          reason: 'Timed out waiting for com.devbridge.custom_v1 gateway_probe response.'
        });
      }, 10000);
      try {
        port = nativeTransportFactory
          ? nativeTransportFactory('com.devbridge.custom_v1')
          : global.chrome.runtime.connectNative('com.devbridge.custom_v1');
        port.onMessage.addListener((msg) => {
          if (msg && msg.type === 'gateway_status') {
            finish({ ...msg });
          } else if (msg && msg.type === 'stop') {
            finish({
              ready: false,
              status: 'CONFIGURATION_ERROR',
              nativeHostConnected: true,
              gatewayOnline: false,
              authenticated: false,
              freeOnly: true,
              activeProviders: [],
              configuredProviderCount: 0,
              registeredModels: 0,
              eligibleModels: 0,
              quotaStatus: 'UNAVAILABLE',
              reason: String(msg.message || 'Native gateway probe failed.')
            });
          }
        });
        port.onDisconnect.addListener(() => {
          const err =
            (global.chrome && global.chrome.runtime && global.chrome.runtime.lastError && global.chrome.runtime.lastError.message) ||
            'com.devbridge.custom_v1 disconnected.';
          finish({
            ready: false,
            status: 'NATIVE_HOST_FAILED',
            nativeHostConnected: false,
            gatewayOnline: false,
            authenticated: false,
            freeOnly: true,
            activeProviders: [],
            configuredProviderCount: 0,
            registeredModels: 0,
            eligibleModels: 0,
            quotaStatus: 'UNAVAILABLE',
            reason: err
          });
        });
        port.postMessage({ action: 'gateway_probe' });
      } catch (err) {
        finish({
          ready: false,
          status: 'NATIVE_HOST_FAILED',
          nativeHostConnected: false,
          gatewayOnline: false,
          authenticated: false,
          freeOnly: true,
          activeProviders: [],
          configuredProviderCount: 0,
          registeredModels: 0,
          eligibleModels: 0,
          quotaStatus: 'UNAVAILABLE',
          reason: (err && err.message) || 'Failed to connect to com.devbridge.custom_v1.'
        });
      }
    });
  }

  /**
   * Executes Mode 3 (Codex plans & reviews, Alpha X Gateway codes & corrects,
   * DevBridge tests inside Windows AppContainer). Zero hosted DevBridge credits.
   * Never silently switches to Codex coding, Antigravity, or paid models.
   */
  async function runGatewayWorkflow(input, deps) {
    const supportedKinds = new Set(['node', 'web']);
    if (!supportedKinds.has(input.kind)) {
      return {
        ok: false, status: 'BLOCKED', code: 'UNSUPPORTED_PROJECT_TYPE',
        codexRequestsUsed: 0, gatewayAttemptsUsed: 0, fallbackAttempts: 0, hostedCreditsSpent: 0
      };
    }

    const readiness = evaluateGatewayReadiness(deps.readiness);
    if (!readiness.ready) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: readiness.status,
        reason: readiness.reason,
        codexRequestsUsed: 0,
        gatewayAttemptsUsed: 0,
        fallbackAttempts: 0,
        hostedCreditsSpent: 0
      };
    }

    const budgets = {
      codex: Math.max(1, Math.min(12, Number(input.codexBudget) || DEFAULT_BUDGETS.codex)),
      gateway: Math.max(1, Math.min(20, Number(input.gatewayBudget) || DEFAULT_BUDGETS.gateway)),
      maxTokens: Number.isInteger(input.tokenBudget) && input.tokenBudget > 0 ? input.tokenBudget : null
    };
    const allowlist = (input.approvedProviders && input.approvedProviders.length)
      ? input.approvedProviders.filter((p) => isApprovedProvider(p))
      : [...APPROVED_FREE_PROVIDERS];
    if (!allowlist.length) {
      return {
        ok: false, status: 'BLOCKED', code: 'NO_ELIGIBLE_MODELS',
        reason: 'No approved free providers selected.',
        codexRequestsUsed: 0, gatewayAttemptsUsed: 0, fallbackAttempts: 0, hostedCreditsSpent: 0
      };
    }

    let codexUsed = Number(input.codexUsed || 0);
    let gwAttempts = Number(input.gatewayAttemptsUsed || 0);
    let fallbackAttempts = Number(input.fallbackAttempts || 0);
    let reportedTokens = 0;
    let tokensSeen = false;
    let plan = input.savedPlan || null;
    let lastProvider = null;
    let lastModel = null;
    const attemptHistory = [];
    const reviewHistory = Array.isArray(input.reviewHistory) ? [...input.reviewHistory] : [];
    const approvedTargets = input.approvedTargets || (input.kind === 'web'
      ? ['index.html', 'style.css', 'app.js', 'test/app.test.cjs']
      : ['src/app.js', 'test/app.test.cjs']);

    const checkCancelled = () => {
      if (deps.isCancelled && deps.isCancelled()) {
        throw Object.assign(new Error('STOPPED'), { code: 'STOPPED' });
      }
    };

    const spendCodex = async (stage, fn) => {
      checkCancelled();
      if (codexUsed >= budgets.codex) {
        throw Object.assign(new Error('CODEX_BUDGET_EXHAUSTED'), { code: 'CODEX_BUDGET_EXHAUSTED' });
      }
      codexUsed++;
      deps.onProgress?.({ stage, provider: 'codex', codexUsed, gwAttempts, budgets });
      return await fn();
    };

    const callGatewayWithFallback = async (routingCategory, promptPayload) => {
      let lastErr = null;
      for (let i = 0; i < allowlist.length; i++) {
        checkCancelled();
        if (gwAttempts >= budgets.gateway) {
          throw Object.assign(new Error('REQUEST_BUDGET_EXHAUSTED'), { code: 'REQUEST_BUDGET_EXHAUSTED' });
        }
        if (budgets.maxTokens !== null && reportedTokens >= budgets.maxTokens) {
          throw Object.assign(new Error('TOKEN_BUDGET_EXHAUSTED'), { code: 'TOKEN_BUDGET_EXHAUSTED' });
        }
        const provider = allowlist[i];
        gwAttempts++;
        if (i > 0) fallbackAttempts++;
        deps.onProgress?.({
          stage: routingCategory === ROUTING_CATEGORIES.bugFix ? 'correction' : 'coding',
          provider,
          routingCategory,
          codexUsed,
          gwAttempts,
          fallbackAttempts,
          budgets
        });
        let resp;
        try {
          resp = await deps.gateway.complete({
            provider,
            model: GATEWAY_MODEL,
            routingCategory,
            freeOnly: true,
            allowPaidModels: false,
            payload: promptPayload
          });
        } catch (err) {
          // Ambiguous transport error — do NOT auto-retry blindly.
          throw Object.assign(new Error('OUTCOME_UNKNOWN'), { code: 'OUTCOME_UNKNOWN', cause: err });
        }
        if (resp && resp.paid === true) {
          throw Object.assign(new Error('PAID_MODEL_BLOCKED'), { code: 'PAID_MODEL_BLOCKED' });
        }
        attemptHistory.push({
          provider: resp?.provider || provider,
          model: resp?.model || GATEWAY_MODEL,
          status: resp?.status || (resp?.ok ? 200 : 500),
          routingCategory,
          recordedAt: new Date().toISOString()
        });
        if (resp && resp.usage && Number.isFinite(resp.usage.totalTokens)) {
          reportedTokens += resp.usage.totalTokens;
          tokensSeen = true;
        }
        if (resp && resp.ok) {
          lastProvider = resp.provider || provider;
          lastModel = resp.model || GATEWAY_MODEL;
          return resp;
        }
        const status = Number(resp?.status || 0);
        lastErr = resp?.error || `HTTP_${status}`;
        if (status === 401 || status === 403) {
          throw Object.assign(new Error('AUTHENTICATION_REQUIRED'), { code: 'AUTHENTICATION_REQUIRED' });
        }
        // Only retry on eligible free fallback errors (429, 408, 5xx).
        if (!(status === 429 || status === 408 || status >= 500)) {
          throw Object.assign(new Error(lastErr || 'GATEWAY_ERROR'), { code: 'GATEWAY_ERROR' });
        }
      }
      throw Object.assign(new Error(lastErr || 'QUOTA_EXHAUSTED'), { code: 'QUOTA_EXHAUSTED' });
    };

    try {
      // Reuse saved valid plan — never regenerate unnecessarily.
      if (!plan) {
        plan = await spendCodex('planning', () => deps.codex.generatePlan(input));
      }

      let feedback = input.initialCorrectionFeedback || '';
      let lastProposal = null;
      let lastTest = null;
      let correctionAttempts = 0;

      while (true) {
        const category = feedback ? ROUTING_CATEGORIES.bugFix : ROUTING_CATEGORIES.newImplementation;
        const gwResp = await callGatewayWithFallback(category, {
          name: input.name,
          kind: input.kind,
          plan,
          approvedTargets,
          feedback
        });

        const parsed = parseStructuredProposal(gwResp.content, approvedTargets);
        if (!parsed.ok) {
          return {
            ok: false, status: 'FAILED', code: parsed.code, reason: parsed.reason,
            plan, attemptHistory, reviewHistory,
            codexRequestsUsed: codexUsed, gatewayAttemptsUsed: gwAttempts,
            fallbackAttempts, tokenUsage: tokensSeen ? reportedTokens : 'Unknown',
            hostedCreditsSpent: 0
          };
        }
        lastProposal = parsed.proposal;

        deps.onProgress?.({ stage: 'testing', provider: 'devbridge', codexUsed, gwAttempts, budgets });
        lastTest = await deps.sandbox.verifyProposal(lastProposal, approvedTargets);
        if (!lastTest.ok) {
          if (!input.repair || gwAttempts >= budgets.gateway) {
            return {
              ok: false,
              status: input.repair ? 'PAUSED' : 'FAILED',
              code: input.repair ? 'REQUEST_BUDGET_EXHAUSTED' : 'SANDBOX_FAILED',
              plan, feedback: String(lastTest.feedback || 'Sandbox tests failed.'),
              attemptHistory, reviewHistory,
              codexRequestsUsed: codexUsed, gatewayAttemptsUsed: gwAttempts,
              fallbackAttempts, tokenUsage: tokensSeen ? reportedTokens : 'Unknown',
              hostedCreditsSpent: 0
            };
          }
          correctionAttempts++;
          feedback = String(lastTest.feedback || 'Sandbox tests failed.').slice(0, 2000);
          continue;
        }

        const rev = await spendCodex('review', () =>
          deps.codex.reviewImplementation({ plan, proposal: lastProposal, testResult: lastTest })
        );
        reviewHistory.push({
          decision: rev.decision,
          summary: rev.summary || '',
          corrections: rev.corrections || [],
          recordedAt: new Date().toISOString()
        });

        if (rev.decision === 'ACCEPTED') {
          break;
        }
        if (rev.decision === 'CHANGES_REQUIRED') {
          if (!input.autoReviewCorrection || gwAttempts >= budgets.gateway || codexUsed >= budgets.codex) {
            return {
              ok: false, status: 'CHANGES_REQUIRED', code: 'CHANGES_REQUIRED',
              plan, reviewDecision: 'CHANGES_REQUIRED',
              reviewSummary: rev.summary || '', requestedCorrections: rev.corrections || [],
              reviewHistory, attemptHistory,
              codexRequestsUsed: codexUsed, gatewayAttemptsUsed: gwAttempts,
              fallbackAttempts, tokenUsage: tokensSeen ? reportedTokens : 'Unknown',
              hostedCreditsSpent: 0
            };
          }
          correctionAttempts++;
          feedback = [rev.summary, ...(rev.corrections || [])].filter(Boolean).join('\n').slice(0, 2000);
          continue;
        }
        return {
          ok: false, status: 'FAILED', code: 'REVIEW_REJECTED',
          plan, reviewDecision: rev.decision, reviewSummary: rev.summary || '',
          reviewHistory, attemptHistory,
          codexRequestsUsed: codexUsed, gatewayAttemptsUsed: gwAttempts,
          fallbackAttempts, tokenUsage: tokensSeen ? reportedTokens : 'Unknown',
          hostedCreditsSpent: 0
        };
      }

      return {
        ok: true,
        status: 'COMPLETED',
        executionMode: 'gateway',
        providers: MODE_INFO.providers,
        actualProvider: lastProvider,
        actualModel: lastModel,
        plan,
        files: lastProposal.proposedFiles.map((f) => f.path),
        fileHashes: lastTest.fileHashes || {},
        testsPassed: lastTest.testsPassed || 0,
        correctionAttempts,
        fallbackAttempts,
        reviewDecision: 'ACCEPTED',
        reviewSummary: '',
        requestedCorrections: [],
        reviewHistory,
        attemptHistory,
        codexRequestsUsed: codexUsed,
        gatewayAttemptsUsed: gwAttempts,
        tokenUsage: tokensSeen ? reportedTokens : 'Unknown',
        hostedCreditsSpent: 0,
        deliveryReport: {
          projectName: input.name,
          executionMode: 'gateway',
          providers: MODE_INFO.providers,
          actualProvider: lastProvider,
          actualModel: lastModel,
          files: lastProposal.proposedFiles.map((f) => f.path),
          fileHashes: lastTest.fileHashes || {},
          testsPassed: lastTest.testsPassed || 0,
          testsFailed: 0,
          reviewDecision: 'ACCEPTED',
          correctionAttempts,
          fallbackAttempts,
          codexRequestsUsed: codexUsed,
          gatewayAttemptsUsed: gwAttempts,
          tokenUsage: tokensSeen ? reportedTokens : 'Unknown',
          completedAt: new Date().toISOString()
        }
      };
    } catch (err) {
      const code = (err && err.code) || 'GATEWAY_EXECUTION_ERROR';
      return {
        ok: false,
        status: code === 'STOPPED' ? 'STOPPED' : 'PAUSED',
        code,
        plan,
        attemptHistory,
        reviewHistory,
        codexRequestsUsed: codexUsed,
        gatewayAttemptsUsed: gwAttempts,
        fallbackAttempts,
        tokenUsage: tokensSeen ? reportedTokens : 'Unknown',
        hostedCreditsSpent: 0
      };
    }
  }

  async function startProject(input) {
    if (activeRunState === 'checking' || activeRunState === 'running' || activeRunState === 'paused') {
      return { ok: false, code: 'BUILD_IN_PROGRESS', message: 'A Mode 3 Automatic Gateway build is already running.' };
    }
    if (!hasNativeConnect()) {
      return {
        ok: false,
        code: 'NATIVE_HOST_UNAVAILABLE',
        message: 'Native messaging host com.devbridge.custom_v1 is unavailable in this browser context.'
      };
    }
    const name = String(input.name || '').trim();
    const kind = input.kind === 'web' ? 'web' : 'node';
    const description = buildCombinedDescription(input);
    const repair = input.repair !== false;
    const codexBudget = Number.isInteger(input.codexBudget) && input.codexBudget >= 1 && input.codexBudget <= 6 ? input.codexBudget : 3;
    const gatewayBudget = Number.isInteger(input.gatewayBudget) && input.gatewayBudget >= 1 && input.gatewayBudget <= 12 ? input.gatewayBudget : 6;
    const approvedProviders = Array.isArray(input.approvedProviders) && input.approvedProviders.length
      ? input.approvedProviders.filter((p) => isApprovedProvider(p))
      : [...APPROVED_FREE_PROVIDERS];

    if (!name || name.length > 80) {
      return { ok: false, code: 'INVALID_NAME', message: 'Project name must be 1–80 characters.' };
    }
    if (description.length < 12 || description.length > 3800) {
      return { ok: false, code: 'INVALID_DESCRIPTION', message: 'Combined description must be 12–3,800 characters.' };
    }
    if (!approvedProviders.length) {
      return { ok: false, code: 'NO_APPROVED_PROVIDERS', message: 'Select at least one approved free provider.' };
    }
    if (input.approved !== true) {
      return { ok: false, code: 'APPROVAL_REQUIRED', message: 'Explicit project and provider approval is required.' };
    }

    let port;
    try {
      port = nativeTransportFactory
        ? nativeTransportFactory('com.devbridge.custom_v1')
        : global.chrome.runtime.connectNative('com.devbridge.custom_v1');
    } catch (err) {
      return { ok: false, code: 'NATIVE_HOST_FAILED', message: (err && err.message) || 'Failed to connect to com.devbridge.custom_v1.' };
    }

    const nowIso = new Date().toISOString();
    const record = {
      id: genProjectId(),
      name,
      kind,
      executionMode: 'gateway',
      billingMode: 'LOCAL_FREE_GATEWAY_ZERO_CREDITS',
      description,
      repair,
      approvedProviders,
      status: 'CHECKING',
      phase: 'checking',
      codexRequestsUsed: 0,
      codexBudget,
      gatewayAttemptsUsed: 0,
      gatewayBudget,
      fallbackAttempts: 0,
      tokenUsage: 'Unknown',
      actualProvider: '',
      actualModel: '',
      testsPassed: 0,
      reviewDecision: null,
      reviewSummary: '',
      reviewHistory: [],
      planSteps: [],
      files: kind === 'web' ? ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'] : ['src/app.js', 'test/app.test.cjs'],
      outputFolder: '',
      deliveryJsonPath: '',
      deliveryReport: null,
      hostedCreditsSpent: 0,
      lastError: '',
      stalled: false,
      stallReason: '',
      logs: ['Starting Automatic Gateway (Mode 3)...'],
      startedAt: nowIso,
      lastActivityAt: nowIso,
      createdAt: nowIso
    };

    activePort = port;
    activeProjectId = record.id;
    activeRunState = 'checking';
    selectedGatewayProjectId = record.id;

    let current = await upsertProject(record);
    emit({ type: 'state', project: current, runState: activeRunState });

    const finishWith = async (patch, nextRunState) => {
      closeActivePort();
      current = await upsertProject({
        ...current,
        lastActivityAt: new Date().toISOString(),
        stalled: false,
        stallReason: '',
        ...patch
      });
      emit({ type: 'state', project: current, runState: nextRunState || 'idle' });
    };

    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (activeRunState !== 'running') return;
      stallTimer = setTimeout(() => {
        if (activePort !== port || activeRunState !== 'running') return;
        const msg = 'No activity received for 3 minutes. Build may be stalled (no automatic retry performed).';
        void upsertProject({ ...current, stalled: true, stallReason: msg }).then((updated) => {
          current = updated;
          emit({ type: 'state', project: current, runState: activeRunState });
        });
      }, STALL_TIMEOUT_MS);
    };

    checkTimer = setTimeout(() => {
      if (activePort === port && activeRunState === 'checking') {
        void finishWith({
          status: 'FAILED',
          phase: 'checking',
          lastError: 'CHECK_TIMEOUT: com.devbridge.custom_v1 did not respond within 25 seconds. No requests were sent.'
        });
      }
    }, CHECK_TIMEOUT_MS);

    const handleMsg = async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      const activityIso = new Date().toISOString();
      if (msg.type === 'progress') {
        armStallTimer();
        const text = String(msg.message || '').trim();
        const logs = [...(current.logs || []), text].slice(-100);
        const patch = {
          phase: mapPhase(text, current.phase),
          logs,
          lastActivityAt: activityIso,
          stalled: false,
          stallReason: '',
          status: activeRunState === 'paused' ? 'PAUSED' : 'RUNNING'
        };
        const cm = CODEX_REQ_RE.exec(text);
        if (cm) patch.codexRequestsUsed = Number(cm[1]);
        const gm = GW_REQ_RE.exec(text);
        if (gm) {
          patch.gatewayAttemptsUsed = Number(gm[1]);
          patch.taskCategory = gm[3].trim();
          const modelName = gm[4].trim();
          patch.actualModel = modelName;
          const slashIdx = modelName.indexOf('/');
          patch.actualProvider = slashIdx > 0 ? modelName.slice(0, slashIdx) : '';
          if (gm[5] && gm[5].trim()) {
            const curFile = gm[5].trim();
            patch.currentFile = curFile;
            const prevFiles = { ...(current.fileStatuses || {}) };
            prevFiles[curFile] = { status: 'Generating', provider: patch.actualProvider, model: modelName };
            patch.fileStatuses = prevFiles;
          }
        }
        const fdm = FILE_DONE_RE.exec(text);
        if (fdm) {
          const doneFile = fdm[1].trim();
          const doneModel = fdm[2].trim();
          const slashIdx = doneModel.indexOf('/');
          const prevFiles = { ...(patch.fileStatuses || current.fileStatuses || {}) };
          prevFiles[doneFile] = {
            status: 'Completed',
            provider: slashIdx > 0 ? doneModel.slice(0, slashIdx) : '',
            model: doneModel,
            elapsed: fdm[3]
          };
          patch.fileStatuses = prevFiles;
          patch.currentFile = null;
        }
        const pm = PASS_RE.exec(text);
        if (pm) patch.testsPassed = Number(pm[1]);
        const rm = REVIEW_RE.exec(text);
        if (rm) {
          const decision = rm[1];
          patch.reviewDecision = decision;
          const prevHist = Array.isArray(current.reviewHistory) ? current.reviewHistory : [];
          patch.reviewHistory = [...prevHist, { decision, recordedAt: activityIso }].slice(-12);
          if (decision === 'ACCEPTED') {
            patch.lastError = '';
            patch.reviewSummary = '';
          }
        }
        if (text.startsWith('Plan • ')) {
          patch.planSteps = [...(current.planSteps || []), text.slice('Plan • '.length)];
        }
        current = await upsertProject({ ...current, ...patch });
        emit({ type: 'state', project: current, runState: activeRunState });
        return;
      }

      if (msg.type === 'gateway_ready' && msg.nonce) {
        if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
        activeNonce = msg.nonce;
        activeRunState = 'running';
        armStallTimer();
        current = await upsertProject({
          ...current,
          status: 'RUNNING',
          phase: 'planning',
          lastActivityAt: activityIso,
          stalled: false,
          stallReason: '',
          logs: [...(current.logs || []), String(msg.message || 'Mode 3 ready.')].slice(-100)
        });
        emit({ type: 'state', project: current, runState: activeRunState });
        try {
          port.postMessage({ action: 'gateway_start', nonce: activeNonce, approved: true });
        } catch (err) {
          await finishWith({ status: 'FAILED', lastError: (err && err.message) || 'GATEWAY_START_POST_FAILED' });
        }
        return;
      }

      if (msg.type === 'gateway_done') {
        const res = msg.result || {};
        const receipt = res.receipt || {};
        const outputFolder = String(res.outputDir || msg.message || '').trim();
        await finishWith({
          status: 'COMPLETED',
          phase: 'delivery',
          outputFolder,
          deliveryJsonPath: res.deliveryJsonPath || '',
          actualProvider: receipt.lastProvider || current.actualProvider,
          actualModel: receipt.lastModel || current.actualModel,
          codexRequestsUsed: Number.isFinite(receipt.codexRequestsUsed) ? receipt.codexRequestsUsed : current.codexRequestsUsed,
          gatewayAttemptsUsed: Number.isFinite(receipt.gatewayUpstreamAttempts) ? receipt.gatewayUpstreamAttempts : current.gatewayAttemptsUsed,
          fallbackAttempts: Number.isFinite(receipt.fallbackAttempts) ? receipt.fallbackAttempts : 0,
          tokenUsage: receipt.tokenUsage ?? current.tokenUsage,
          testsPassed: Number.isFinite(receipt.testsPassed) ? receipt.testsPassed : current.testsPassed,
          reviewDecision: receipt.review || 'ACCEPTED',
          reviewSummary: '',
          lastError: '',
          files: Array.isArray(receipt.files) ? receipt.files : current.files,
          deliveryReport: receipt,
          hostedCreditsSpent: 0,
          completedAt: receipt.completedAt || new Date().toISOString(),
          logs: [...(current.logs || []), 'Completed: ' + outputFolder].slice(-100)
        });
        return;
      }

      if (msg.type === 'gateway_stop' || msg.type === 'stop') {
        const reason = String(msg.code || msg.message || 'STOPPED');
        await finishWith({
          status: reason === 'REVIEW_SAVED' ? 'CHANGES_REQUIRED' : reason === 'STOPPED' ? 'STOPPED' : 'FAILED',
          lastError: reason === 'REVIEW_SAVED' ? '' : reason,
          logs: [...(current.logs || []), 'Stopped: ' + reason].slice(-100)
        });
      }
    };

    let msgChain = Promise.resolve();
    port.onMessage.addListener((msg) => {
      msgChain = msgChain.then(() => handleMsg(msg)).catch(() => {});
    });
    port.onDisconnect.addListener(() => {
      const errMsg =
        (global.chrome && global.chrome.runtime && global.chrome.runtime.lastError && global.chrome.runtime.lastError.message) ||
        'Native host disconnected.';
      if (activePort === port) {
        void finishWith({
          status: current.status === 'COMPLETED' || current.status === 'CHANGES_REQUIRED' ? current.status : 'DISCONNECTED',
          lastError: current.status === 'COMPLETED' || current.status === 'CHANGES_REQUIRED' ? current.lastError : errMsg
        });
      }
    });

    try {
      port.postMessage({
        action: 'gateway_check',
        name,
        kind,
        description,
        repair,
        codexBudget,
        gatewayBudget,
        approvedProviders
      });
    } catch (err) {
      await finishWith({ status: 'FAILED', lastError: (err && err.message) || 'GATEWAY_CHECK_POST_FAILED' });
      return { ok: false, code: 'GATEWAY_CHECK_POST_FAILED', message: (err && err.message) || 'Failed to send gateway_check.' };
    }

    return { ok: true, project: current };
  }

  function pause() {
    if (!activePort || activeRunState !== 'running') return { ok: false, code: 'NOT_RUNNING' };
    activeRunState = 'paused';
    activePort.postMessage({ action: 'pause' });
    emit({ type: 'runState', runState: 'paused' });
    return { ok: true, runState: 'paused' };
  }

  function resume() {
    if (!activePort || activeRunState !== 'paused') return { ok: false, code: 'NOT_PAUSED' };
    activeRunState = 'running';
    activePort.postMessage({ action: 'resume' });
    emit({ type: 'runState', runState: 'running' });
    return { ok: true, runState: 'running' };
  }

  function stop() {
    if (!activePort) return { ok: false, code: 'NOT_RUNNING' };
    try { activePort.postMessage({ action: 'stop' }); } catch {}
    return { ok: true };
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function getRunState() {
    return { runState: activeRunState, activeProjectId, selectedGatewayProjectId };
  }

  function selectProject(id) {
    selectedGatewayProjectId = id || null;
    emit({ type: 'selection', selectedGatewayProjectId });
  }

  function resetForTests() {
    closeActivePort();
    selectedGatewayProjectId = null;
    cachedProjects = [];
  }

  function syncFromBackend({ timeoutMs = 10000 } = {}) {
    return new Promise((resolve) => {
      let port;
      try { port = connectNativeHost(); } catch {
        return resolve({ ok: false, code: 'NATIVE_HOST_UNAVAILABLE', items: [] });
      }
      if (!port) {
        return resolve({ ok: false, code: 'NATIVE_HOST_UNAVAILABLE', items: [] });
      }
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { port.disconnect(); } catch {}
        resolve(res);
      };
      const timer = setTimeout(() => done({ ok: false, code: 'SYNC_TIMEOUT', items: [] }), timeoutMs);
      port.onMessage.addListener(async (msg) => {
        if (msg && msg.type === 'gateway_projects' && msg.ok) {
          const incoming = Array.isArray(msg.items) ? msg.items : [];
          const existing = await loadProjects();
          const byId = new Map(existing.map((p) => [p.id, p]));
          for (const rec of incoming) {
            if (!rec || !rec.id) continue;
            // NEVER allow unverified record to claim COMPLETED.
            if (rec.rawStatus === 'COMPLETED' && !rec.deliveryVerified) continue;
            const prev = byId.get(rec.id) || {};
            byId.set(rec.id, {
              ...prev,
              ...rec,
              id: rec.id,
              executionMode: 'gateway',
              createdAt: prev.createdAt || rec.createdAt || new Date().toISOString(),
              updatedAt: rec.updatedAt || prev.updatedAt || new Date().toISOString()
            });
          }
          const merged = Array.from(byId.values()).sort((a, b) =>
            String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
          );
          await saveProjects(merged);
          done({ ok: true, items: merged, syncedAt: msg.syncedAt });
        }
      });
      port.onDisconnect.addListener(() => done({ ok: false, code: 'NATIVE_HOST_DISCONNECTED', items: [] }));
      try { port.postMessage({ action: 'gateway_list_projects' }); } catch {
        done({ ok: false, code: 'SYNC_FAILED', items: [] });
      }
    });
  }

  DevBridge.GatewayExecutionService = {
    STORAGE_KEY,
    GATEWAY_BASE_URL,
    GATEWAY_MODEL,
    APPROVED_FREE_PROVIDERS,
    BLOCKED_PROVIDERS,
    ROUTING_CATEGORIES,
    DEFAULT_BUDGETS,
    MODE_INFO,
    validateGatewayEndpoint,
    isApprovedProvider,
    parseStructuredProposal,
    evaluateGatewayReadiness,
    probeGatewayHealth,
    setNativeTransportForTests,
    runGatewayWorkflow,
    startProject,
    pause,
    resume,
    stop,
    subscribe,
    getRunState,
    selectProject,
    syncFromBackend,
    listProjects: loadProjects,
    getProject: async (id) => (await loadProjects()).find((p) => p.id === id) || null,
    resetForTests
  };
})(window);
