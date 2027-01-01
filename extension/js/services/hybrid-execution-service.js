(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const EXECUTION_MODES = Object.freeze({
    codex: {
      id: 'codex',
      label: 'Automatic Codex',
      description: 'Codex plans, develops and reviews your project.',
      providers: Object.freeze({
        planning: 'codex',
        coding: 'codex',
        testing: 'devbridge',
        correction: 'codex',
        review: 'codex',
        delivery: 'devbridge'
      })
    },
    hybrid: {
      id: 'hybrid',
      label: 'Automatic Hybrid',
      description: 'Codex plans and reviews. Antigravity develops and corrects your project. DevBridge verifies the results.',
      providers: Object.freeze({
        planning: 'codex',
        coding: 'antigravity',
        testing: 'devbridge',
        correction: 'antigravity',
        review: 'codex',
        delivery: 'devbridge'
      })
    }
  });

  const DEFAULT_HYBRID_BUDGETS = Object.freeze({
    codex: 3, // 1 plan + 1 initial review + 1 extra review
    antigravity: 4 // 1 initial implementation + up to 2 test corrections + 1 review correction
  });

  const AUTOMATION_LEVELS = Object.freeze({
    0: Object.freeze({ level: 0, code: 'UNAVAILABLE', label: 'Unavailable' }),
    1: Object.freeze({ level: 1, code: 'CONNECTED', label: 'Connected (Unverified)' }),
    2: Object.freeze({ level: 2, code: 'ASSISTED_TASK', label: 'Assisted Task Execution' }),
    3: Object.freeze({ level: 3, code: 'ASSISTED_PROJECT', label: 'Assisted Project Execution (One IDE Session)' }),
    4: Object.freeze({ level: 4, code: 'AUTOMATIC_PROJECT', label: 'Automatic Project Execution' })
  });

  const ASSISTED_COMMAND = '/devbridge-run';

  const VERIFIED_MCP_TOOLS = Object.freeze([
    'devbridge_ping',
    'get_project',
    'get_queue_summary',
    'get_review',
    'get_task',
    'claim_task',
    'renew_lease',
    'update_status',
    'submit_code_proposal',
    'submit_report'
  ]);

  function classifyAutomationLevel(state) {
    const s = state || {};
    const agyCaps = classifyAntigravityCapabilities(s.antigravityProbe);
    const ideAvailable = s.ideInstalled !== false;
    const mcpConnected = s.mcpConnected === true;
    const proposalSupported = s.submitProposalSupported !== false;
    const oneSessionSupported = s.oneSessionAssistedSupported !== false;

    if (!agyCaps.installed && !ideAvailable) return AUTOMATION_LEVELS[0];
    if (agyCaps.readyForAutomatic && s.agentInvocationVerified === true) {
      return AUTOMATION_LEVELS[4];
    }
    if (ideAvailable && agyCaps.authenticated && mcpConnected && proposalSupported) {
      return oneSessionSupported ? AUTOMATION_LEVELS[3] : AUTOMATION_LEVELS[2];
    }
    if (ideAvailable || mcpConnected) {
      return AUTOMATION_LEVELS[1];
    }
    return AUTOMATION_LEVELS[0];
  }

  function getMode2DisplayLabel(state) {
    const lvl = classifyAutomationLevel(state);
    if (lvl.level === 4) return 'Automatic Hybrid — Codex + Antigravity';
    if (lvl.level === 3) return 'Assisted Hybrid — One IDE Session Required';
    if (lvl.level === 2) return 'Assisted Hybrid — Manual Task Start';
    return 'Hybrid Execution Unavailable';
  }

  const HOST_NAME = 'com.devbridge.custom_v1';
  const STORAGE_KEY = 'devbridge_hybrid_projects_v1';
  const SELECTED_KEY = 'devbridge_hybrid_selected_v1';
  let memoryProjects = [];
  let memorySelectedId = null;

  function storageGet(key) {
    return new Promise((resolve) => {
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get([key], (res) => resolve(res ? res[key] : undefined));
      } else {
        resolve(key === STORAGE_KEY ? memoryProjects : memorySelectedId);
      }
    });
  }

  function storageSet(obj) {
    return new Promise((resolve) => {
      if (STORAGE_KEY in obj) memoryProjects = Array.isArray(obj[STORAGE_KEY]) ? obj[STORAGE_KEY] : [];
      if (SELECTED_KEY in obj) memorySelectedId = obj[SELECTED_KEY] || null;
      if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set(obj, () => resolve());
      } else {
        resolve();
      }
    });
  }

  async function listProjects() {
    const items = await storageGet(STORAGE_KEY);
    return Array.isArray(items) ? items : [];
  }

  async function getProject(projectId) {
    const id = String(projectId || '').trim();
    if (!id) return null;
    const items = await listProjects();
    return items.find((p) => (p.projectId || p.id) === id) || null;
  }

  async function upsertProject(record) {
    const id = String((record && (record.projectId || record.id)) || '').trim();
    if (!id) return null;
    const items = await listProjects();
    const idx = items.findIndex((p) => (p.projectId || p.id) === id);
    const now = new Date().toISOString();
    const merged = {
      ...(idx >= 0 ? items[idx] : {}),
      ...record,
      id,
      projectId: id,
      executionMode: 'hybrid',
      updatedAt: record.updatedAt || now,
      createdAt: (idx >= 0 && items[idx].createdAt) || record.createdAt || now
    };
    if (idx >= 0) items[idx] = merged;
    else items.unshift(merged);
    await storageSet({ [STORAGE_KEY]: items });
    return merged;
  }

  function selectProject(projectId) {
    const id = projectId ? String(projectId).trim() : null;
    memorySelectedId = id;
    void storageSet({ [SELECTED_KEY]: id });
    return id;
  }

  function getSelectedProjectId() {
    return memorySelectedId;
  }

  async function restoreSelectedProjectId() {
    const id = await storageGet(SELECTED_KEY);
    memorySelectedId = id || null;
    return memorySelectedId;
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
        if (msg && msg.type === 'hybrid_projects' && msg.ok) {
          const incoming = Array.isArray(msg.items) ? msg.items : [];
          for (const rec of incoming) {
            await upsertProject(rec);
          }
          done({ ok: true, items: await listProjects(), syncedAt: msg.syncedAt });
        }
      });
      port.onDisconnect.addListener(() => done({ ok: false, code: 'NATIVE_HOST_DISCONNECTED', items: [] }));
      try { port.postMessage({ action: 'hybrid_list_projects' }); } catch {
        done({ ok: false, code: 'SYNC_FAILED', items: [] });
      }
    });
  }
  const DETECTED_ANTIGRAVITY_BASELINE = Object.freeze({
    installed: true,
    version: '1.6.7',
    authenticated: true,
    authMethod: 'Google OAuth',
    interactiveAvailable: true,
    sandboxSupported: true, // --sandbox terminal commands only
    restrictedExecutionSupported: false,
    automaticExecutionSupported: false,
    preventiveIsolationVerified: false,
    credentialSeparationVerified: false,
    advertisedToolCount: 60,
    hasEffectivePermissionsField: false,
    permissionMode: 'request-review',
    blockingCode: 'AGY_TOOLS_ADVERTISED',
    blockingReason:
      'Antigravity CLI 1.6.7 advertises 60 tools without pre-prompt effective_permissions attestation or OAuth credential separation from model-controlled tools. Unattended Hybrid execution stays blocked (Interactive IDE MCP /devbridge-run remains available).'
  });

  function classifyAntigravityCapabilities(probe) {
    const p = probe || DETECTED_ANTIGRAVITY_BASELINE;
    const labels = [];
    if (p.installed) labels.push('AVAILABLE');
    if (p.authenticated) labels.push('AUTHENTICATED');
    if (p.sandboxSupported) labels.push('SANDBOX_SUPPORTED');
    if (p.interactiveAvailable && !p.automaticExecutionSupported) labels.push('INTERACTIVE_ONLY');
    if (p.restrictedExecutionSupported) labels.push('RESTRICTED_EXECUTION_SUPPORTED');
    if (p.automaticExecutionSupported && p.preventiveIsolationVerified && p.restrictedExecutionSupported) {
      labels.push('AUTOMATIC_EXECUTION_SUPPORTED');
    } else {
      labels.push('BLOCKED');
    }
    const readyForAutomatic = Boolean(
      p.installed &&
        p.authenticated &&
        p.restrictedExecutionSupported &&
        p.preventiveIsolationVerified &&
        p.automaticExecutionSupported
    );
    return {
      ...p,
      labels,
      readyForAutomatic
    };
  }

  function evaluateHybridReadiness(state) {
    const s = state || {};
    const codexReady = Boolean(s.codexAuthenticated !== false && s.codexInstalled !== false);
    const agyCaps = classifyAntigravityCapabilities(s.antigravityProbe);
    const sandboxReady = Boolean(s.windowsSandboxAvailable !== false);
    const nativeHostReady = Boolean(s.nativeHostConnected !== false);
    const reasons = [];
    if (!codexReady) reasons.push('Codex CLI is not available or not authenticated.');
    if (!agyCaps.installed) reasons.push('Antigravity CLI is not installed.');
    if (!agyCaps.authenticated) reasons.push('Antigravity Google OAuth is not authenticated.');
    if (!agyCaps.readyForAutomatic) reasons.push(agyCaps.blockingReason || 'Antigravity automatic execution is not verified.');
    if (!sandboxReady) reasons.push('Windows AppContainer sandbox is unavailable.');
    if (!nativeHostReady) reasons.push('Native messaging host is disconnected.');
    return {
      mode: 'hybrid',
      ready: reasons.length === 0,
      codexReady,
      antigravity: agyCaps,
      sandboxReady,
      nativeHostReady,
      indicators: {
        antigravityCliInstalled: agyCaps.installed ? 'READY' : 'UNAVAILABLE',
        googleAuthentication: agyCaps.authenticated ? 'AUTHENTICATED' : 'SETUP_REQUIRED',
        workerEnvironmentAvailable: s.workerEnvironmentAvailable === true ? 'READY' : 'SETUP_REQUIRED',
        workerIsolationVerified: agyCaps.preventiveIsolationVerified ? 'READY' : 'ISOLATION_UNVERIFIED',
        credentialSeparationVerified: agyCaps.restrictedExecutionSupported ? 'READY' : 'ISOLATION_UNVERIFIED',
        secureTaskExecutionAvailable: agyCaps.readyForAutomatic ? 'READY' : 'BLOCKED',
        proposalCollectionAvailable: agyCaps.interactiveAvailable ? 'ASSISTED_ONLY' : 'UNAVAILABLE',
        windowsSandboxAvailable: sandboxReady ? 'READY' : 'UNAVAILABLE',
        hybridAutomaticExecutionReady: reasons.length === 0 ? 'READY' : 'BLOCKED'
      },
      blockingCode: reasons.length ? agyCaps.blockingCode || 'HYBRID_NOT_READY' : null,
      blockingReasons: reasons
    };
  }

  function validateProposalFiles(proposedFiles, approvedTargets) {
    if (!Array.isArray(proposedFiles) || proposedFiles.length === 0) {
      return { ok: false, code: 'EMPTY_PROPOSAL', reason: 'Proposal contains no files.' };
    }
    const allowed = new Set((approvedTargets || []).map((f) => String(f).replace(/\\/g, '/').toLowerCase()));
    for (const f of proposedFiles) {
      const p = String((f && f.path) || '').replace(/\\/g, '/');
      if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..') || p.includes(':')) {
        return { ok: false, code: 'UNSAFE_PATH', reason: `Unsafe proposal path rejected: ${p}` };
      }
      if (/(^|\/)\.env($|\.)|\.(pem|key|exe|dll|ps1)$/i.test(p)) {
        return { ok: false, code: 'PROTECTED_FILE', reason: `Protected file rejected: ${p}` };
      }
      if (f.operation !== 'write' || typeof f.content !== 'string' || !f.content.trim()) {
        return { ok: false, code: 'INVALID_OPERATION', reason: `Unsupported operation for: ${p}` };
      }
      if (allowed.size > 0 && !allowed.has(p.toLowerCase())) {
        return { ok: false, code: 'UNAUTHORIZED_TARGET', reason: `File outside approved targets: ${p}` };
      }
    }
    return { ok: true };
  }

  /**
   * Executes the Mode 2 Hybrid strategy strictly using injected provider adapters.
   * NEVER falls back silently to Codex when Antigravity is unavailable or blocked.
   * NEVER spends a Codex planning request when preflight fails.
   */
  async function runHybridWorkflow(input, deps) {
    const readiness = evaluateHybridReadiness(deps.readiness);
    if (!readiness.ready) {
      return {
        ok: false,
        status: 'BLOCKED',
        code: readiness.blockingCode || 'HYBRID_NOT_READY',
        reasons: readiness.blockingReasons,
        codexRequestsUsed: 0,
        antigravityRequestsUsed: 0,
        hostedCreditsSpent: 0
      };
    }

    const budgets = {
      codex: Math.max(1, Math.min(12, Number(input.codexBudget) || DEFAULT_HYBRID_BUDGETS.codex)),
      antigravity: Math.max(1, Math.min(12, Number(input.antigravityBudget) || DEFAULT_HYBRID_BUDGETS.antigravity))
    };
    let codexUsed = Number(input.codexUsed || 0);
    let agyUsed = Number(input.antigravityUsed || 0);
    let plan = input.savedPlan || null;
    const reviewHistory = Array.isArray(input.reviewHistory) ? [...input.reviewHistory] : [];
    const approvedTargets = input.approvedTargets || (input.kind === 'web'
      ? ['index.html', 'style.css', 'app.js', 'test/app.test.cjs']
      : ['src/app.js', 'test/app.test.cjs']);

    const checkStopped = () => Boolean(deps.isCancelled && deps.isCancelled());
    const spendCodex = async (stage, fn) => {
      if (checkStopped()) throw Object.assign(new Error('STOPPED'), { code: 'STOPPED' });
      if (codexUsed >= budgets.codex) throw Object.assign(new Error('CODEX_BUDGET_EXHAUSTED'), { code: 'CODEX_BUDGET_EXHAUSTED' });
      codexUsed++;
      deps.onProgress?.({ stage, provider: 'codex', codexUsed, agyUsed, budgets });
      return await fn();
    };
    const spendAgy = async (stage, fn) => {
      if (checkStopped()) throw Object.assign(new Error('STOPPED'), { code: 'STOPPED' });
      if (agyUsed >= budgets.antigravity) throw Object.assign(new Error('ANTIGRAVITY_BUDGET_EXHAUSTED'), { code: 'ANTIGRAVITY_BUDGET_EXHAUSTED' });
      agyUsed++;
      deps.onProgress?.({ stage, provider: 'antigravity', codexUsed, agyUsed, budgets });
      return await fn();
    };

    try {
      // Reuse persisted plan during recovery — never regenerate unnecessarily.
      if (!plan) {
        plan = await spendCodex('planning', () => deps.codex.generatePlan(input));
      }
      let feedback = input.initialCorrectionFeedback || '';
      let lastProposal = null;
      let lastTest = null;
      let correctionAttempts = 0;
      let reviewDecision = null;
      let reviewSummary = '';

      while (true) {
        const isCorrection = Boolean(feedback);
        lastProposal = await spendAgy(
          isCorrection ? 'correction' : 'coding',
          () => isCorrection
            ? deps.antigravity.generateCorrection({ plan, input, feedback })
            : deps.antigravity.generateProposal({ plan, input, approvedTargets })
        );
        const val = validateProposalFiles(lastProposal.proposedFiles, approvedTargets);
        if (!val.ok) {
          return {
            ok: false,
            status: 'FAILED',
            code: val.code,
            reasons: [val.reason],
            plan,
            codexRequestsUsed: codexUsed,
            antigravityRequestsUsed: agyUsed,
            hostedCreditsSpent: 0
          };
        }

        // DevBridge verifies inside sandbox before review.
        deps.onProgress?.({ stage: 'testing', provider: 'devbridge', codexUsed, agyUsed, budgets });
        lastTest = await deps.sandbox.verifyProposal(lastProposal, approvedTargets);
        if (!lastTest.ok) {
          if (!input.repair || agyUsed >= budgets.antigravity) {
            return {
              ok: false,
              status: input.repair ? 'PAUSED' : 'FAILED',
              code: input.repair ? 'ANTIGRAVITY_BUDGET_EXHAUSTED' : 'SANDBOX_FAILED',
              plan,
              feedback: String(lastTest.feedback || 'Sandbox verification failed.'),
              codexRequestsUsed: codexUsed,
              antigravityRequestsUsed: agyUsed,
              hostedCreditsSpent: 0
            };
          }
          correctionAttempts++;
          feedback = String(lastTest.feedback || 'Sandbox verification failed.');
          continue;
        }

        // Codex reviews verified implementation & evidence.
        const rev = await spendCodex('review', () =>
          deps.codex.reviewImplementation({ plan, proposal: lastProposal, testResult: lastTest })
        );
        reviewDecision = rev.decision;
        reviewSummary = rev.summary || '';
        reviewHistory.push({
          decision: reviewDecision,
          summary: reviewSummary,
          corrections: rev.corrections || [],
          recordedAt: new Date().toISOString()
        });

        if (reviewDecision === 'ACCEPTED') {
          break;
        }
        if (reviewDecision === 'CHANGES_REQUIRED') {
          if (!input.autoReviewCorrection || agyUsed >= budgets.antigravity || codexUsed >= budgets.codex) {
            return {
              ok: false,
              status: 'CHANGES_REQUIRED',
              code: 'CHANGES_REQUIRED',
              plan,
              reviewDecision,
              reviewSummary,
              requestedCorrections: rev.corrections || [],
              reviewHistory,
              codexRequestsUsed: codexUsed,
              antigravityRequestsUsed: agyUsed,
              hostedCreditsSpent: 0
            };
          }
          correctionAttempts++;
          feedback = [reviewSummary, ...(rev.corrections || [])].filter(Boolean).join('\n');
          continue;
        }
        return {
          ok: false,
          status: 'FAILED',
          code: 'REVIEW_REJECTED',
          plan,
          reviewDecision,
          reviewSummary,
          reviewHistory,
          codexRequestsUsed: codexUsed,
          antigravityRequestsUsed: agyUsed,
          hostedCreditsSpent: 0
        };
      }

      // Final delivery — clears stale blocking review feedback; keeps reviewHistory!
      return {
        ok: true,
        status: 'COMPLETED',
        executionMode: 'hybrid',
        providers: EXECUTION_MODES.hybrid.providers,
        plan,
        files: lastProposal.proposedFiles.map((f) => f.path),
        fileHashes: lastTest.fileHashes || {},
        testsPassed: lastTest.testsPassed || 0,
        correctionAttempts,
        reviewDecision: 'ACCEPTED',
        reviewSummary,
        requestedCorrections: [],
        reviewHistory,
        codexRequestsUsed: codexUsed,
        antigravityRequestsUsed: agyUsed,
        hostedCreditsSpent: 0,
        deliveryReport: {
          projectName: input.name,
          executionMode: 'hybrid',
          providers: EXECUTION_MODES.hybrid.providers,
          files: lastProposal.proposedFiles.map((f) => f.path),
          fileHashes: lastTest.fileHashes || {},
          testsPassed: lastTest.testsPassed || 0,
          testsFailed: 0,
          reviewDecision: 'ACCEPTED',
          correctionAttempts,
          codexRequestsUsed: codexUsed,
          antigravityRequestsUsed: agyUsed,
          completedAt: new Date().toISOString()
        }
      };
    } catch (err) {
      const code = (err && err.code) || 'HYBRID_EXECUTION_ERROR';
      return {
        ok: false,
        status: code === 'STOPPED' ? 'STOPPED' : 'PAUSED',
        code,
        plan,
        reviewHistory,
        codexRequestsUsed: codexUsed,
        antigravityRequestsUsed: agyUsed,
        hostedCreditsSpent: 0
      };
    }
  }

  let activePort = null;

  function connectNativeHost() {
    if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.connectNative === 'function') {
      return chrome.runtime.connectNative(HOST_NAME);
    }
    return null;
  }

  function probeHybridReadiness({ inspectInit = true, timeoutMs = 15000 } = {}) {
    return new Promise((resolve) => {
      let port;
      try { port = connectNativeHost(); } catch (err) {
        return resolve({ ok: false, ready: false, blockingCode: 'NATIVE_HOST_ERROR', blockingReasons: [err.message || 'Native host unavailable.'] });
      }
      if (!port) {
        const fallback = evaluateHybridReadiness({});
        return resolve({ ok: false, ...fallback, source: 'baseline' });
      }
      let settled = false;
      const done = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { port.disconnect(); } catch {}
        resolve(payload);
      };
      const timer = setTimeout(() => done({ ok: false, ready: false, blockingCode: 'PROBE_TIMEOUT', blockingReasons: ['Antigravity probe timed out.'] }), timeoutMs);
      port.onMessage.addListener((msg) => {
        if (msg && msg.type === 'hybrid_status') {
          done({ ok: true, source: 'native_host', ...msg });
        } else if (msg && msg.type === 'hybrid_stop') {
          done({ ok: false, ready: false, blockingCode: msg.code || 'PROBE_FAILED', blockingReasons: [msg.message || 'Probe failed.'], readiness: msg.readiness });
        }
      });
      port.onDisconnect.addListener(() => {
        done({ ok: false, ready: false, blockingCode: 'NATIVE_HOST_DISCONNECTED', blockingReasons: ['Native host disconnected during Mode 2 probe.'] });
      });
      try { port.postMessage({ action: 'hybrid_probe', inspectInit }); } catch (err) {
        done({ ok: false, ready: false, blockingCode: 'NATIVE_HOST_ERROR', blockingReasons: [err.message || 'Failed to message native host.'] });
      }
    });
  }

  function startHybridProject(input, onProgress) {
    return new Promise((resolve) => {
      let port;
      try { port = connectNativeHost(); } catch (err) {
        return resolve({ ok: false, code: 'NATIVE_HOST_ERROR', message: err.message || 'Native host unavailable.' });
      }
      if (!port) {
        const r = evaluateHybridReadiness({});
        return resolve({ ok: false, code: r.blockingCode || 'HYBRID_NOT_READY', message: r.blockingReasons.join(' ') });
      }
      activePort = port;
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (activePort === port) activePort = null;
        try { port.disconnect(); } catch {}
        resolve(res);
      };
      const timer = setTimeout(() => done({ ok: false, code: 'HYBRID_TIMEOUT', message: 'Mode 2 backend check timed out.' }), 120000);
      port.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.type === 'progress') {
          onProgress?.(msg.message);
        } else if (msg.type === 'hybrid_ready') {
          try {
            port.postMessage({ action: 'hybrid_start', subMode: input.subMode || 'automatic', nonce: msg.nonce, approved: true });
          } catch (err) {
            done({ ok: false, code: 'HYBRID_START_FAILED', message: err.message || 'Failed to start Mode 2 run.' });
          }
        } else if (msg.type === 'hybrid_done') {
          const r = msg.result || {};
          const pid = r.projectId || (r.status === 'WAITING_FOR_ANTIGRAVITY' ? msg.message : null);
          if (pid) {
            void upsertProject({
              id: pid,
              projectId: pid,
              name: input.name,
              kind: input.kind || 'node',
              subMode: r.subMode || input.subMode || 'assisted',
              automationLevel: r.automationLevel || 3,
              status: r.status || 'COMPLETED',
              command: r.command || '/devbridge-run',
              taskId: r.taskId || null,
              planId: r.planId || null,
              codexRequestsUsed: r.codexRequestsUsed || 0,
              codexBudget: Number(input.codexBudget) || DEFAULT_HYBRID_BUDGETS.codex,
              antigravityTasksUsed: r.antigravityTasksUsed || 0,
              antigravityBudget: Number(input.antigravityBudget) || DEFAULT_HYBRID_BUDGETS.antigravity,
              files: r.targets || r.files || [],
              outputFolder: r.status === 'COMPLETED' ? msg.message : null,
              hostedCreditsSpent: 0
            });
            selectProject(pid);
          }
          done({ ok: true, status: r.status || 'COMPLETED', projectId: pid, outputDir: msg.message, result: r });
        } else if (msg.type === 'hybrid_stop') {
          done({
            ok: false,
            code: msg.code || 'HYBRID_BLOCKED',
            message: (msg.readiness && Array.isArray(msg.readiness.blockingReasons) && msg.readiness.blockingReasons.join(' ')) || msg.message || 'Automatic Hybrid execution is blocked.',
            readiness: msg.readiness || null
          });
        }
      });
      port.onDisconnect.addListener(() => {
        done({ ok: false, code: 'NATIVE_HOST_DISCONNECTED', message: 'Native messaging host disconnected.' });
      });
      try {
        port.postMessage({
          action: 'hybrid_check',
          subMode: input.subMode || 'automatic',
          name: input.name,
          kind: input.kind || 'node',
          description: input.description,
          repair: input.repair !== false,
          codexBudget: Number(input.codexBudget) || DEFAULT_HYBRID_BUDGETS.codex,
          antigravityBudget: Number(input.antigravityBudget) || DEFAULT_HYBRID_BUDGETS.antigravity
        });
      } catch (err) {
        done({ ok: false, code: 'HYBRID_CHECK_FAILED', message: err.message || 'Could not send hybrid_check.' });
      }
    });
  }

  function evaluateAssistedReadiness(state) {
    const s = state || {};
    const agyCaps = classifyAntigravityCapabilities(s.antigravityProbe || s.antigravity);
    const shared = (s.sharedStore && typeof s.sharedStore === 'object') ? s.sharedStore : null;
    const ideAvailable = s.ideInstalled !== false;
    const mcpConnected = s.mcpConnected === true || (s.source === 'native_host' && s.ok === true && s.mcpConnected !== false);
    const sharedStoreMatched = shared ? shared.sharedStoreMatched === true : s.sharedStoreMatched === true;
    const workspaceMatched = shared ? shared.workspaceMatched === true : (s.workspaceMatched !== undefined ? s.workspaceMatched === true : sharedStoreMatched);
    const sandboxMatched = shared ? shared.sandboxMatched === true : (s.sandboxMatched !== undefined ? s.sandboxMatched === true : sharedStoreMatched);
    const reasons = [];
    let blockingCode = null;
    const addBlock = (code, msg) => {
      if (!blockingCode) blockingCode = code;
      reasons.push(msg);
    };

    if (s.blockingCode === 'NATIVE_HOST_DISCONNECTED' || s.blockingCode === 'NATIVE_HOST_ERROR') {
      addBlock('NATIVE_HOST_UNAVAILABLE', 'Native messaging host (com.devbridge.custom_v1) is unavailable.');
    } else if (s.blockingCode === 'PROBE_TIMEOUT') {
      addBlock('READINESS_TIMEOUT', 'Mode 2 readiness probe timed out.');
    } else if (s.ok === true && s.source === 'native_host' && !shared) {
      addBlock('OUTDATED_RUNTIME', 'Native backend returned an incomplete readiness response without sharedStore metadata. Reload the extension and native host.');
    }
    if (!ideAvailable) addBlock('IDE_UNAVAILABLE', 'Antigravity IDE is not detected.');
    if (!agyCaps.authenticated) addBlock('AGY_OAUTH_UNVERIFIED', 'Antigravity Google OAuth is not authenticated.');
    if (!mcpConnected) addBlock('MCP_UNAVAILABLE', 'DevBridge MCP server is not connected.');
    if (!sharedStoreMatched) {
      addBlock('SHARED_STORE_MISMATCH', 'MCP plugin DEVBRIDGE_STORE_DIR must point to the shared Mode 2 store before dispatching live assisted tasks.');
    }
    if (shared && !workspaceMatched) {
      addBlock('PROPOSAL_WORKSPACE_MISMATCH', 'MCP plugin DEVBRIDGE_PROPOSAL_WORKSPACE does not match the Mode 2 assisted workspace.');
    }
    if (shared && !sandboxMatched) {
      addBlock('SANDBOX_EXE_MISMATCH', 'MCP plugin DEVBRIDGE_SANDBOX_EXE does not match the active Windows AppContainer binary.');
    }

    return {
      mode: 'assisted_hybrid',
      automationLevel: reasons.length === 0 ? 3 : ideAvailable && agyCaps.authenticated && mcpConnected ? 2 : 1,
      ready: reasons.length === 0,
      blockingCode: reasons.length === 0 ? null : blockingCode,
      command: ASSISTED_COMMAND,
      unattendedCliRequired: false,
      unattendedCliBlockedCode: agyCaps.readyForAutomatic ? null : agyCaps.blockingCode,
      sharedStoreMatched,
      workspaceMatched,
      sandboxMatched,
      mcpConnected,
      sharedStore: shared,
      mcpTools: VERIFIED_MCP_TOOLS,
      blockingReasons: reasons
    };
  }

  async function checkAssistedReadinessLive({ inspectInit = false, timeoutMs = 15000 } = {}) {
    const probe = await probeHybridReadiness({ inspectInit, timeoutMs });
    const evaluated = evaluateAssistedReadiness(probe);
    return {
      ...evaluated,
      probe,
      checkedAt: new Date().toISOString()
    };
  }

  function controlActive(action) {
    if (!activePort) return false;
    try { activePort.postMessage({ action }); return true; } catch { return false; }
  }

  DevBridge.HybridExecutionService = {
    HOST_NAME,
    STORAGE_KEY,
    SELECTED_KEY,
    EXECUTION_MODES,
    DEFAULT_HYBRID_BUDGETS,
    DETECTED_ANTIGRAVITY_BASELINE,
    AUTOMATION_LEVELS,
    ASSISTED_COMMAND,
    VERIFIED_MCP_TOOLS,
    classifyAntigravityCapabilities,
    classifyAutomationLevel,
    getMode2DisplayLabel,
    evaluateHybridReadiness,
    evaluateAssistedReadiness,
    checkAssistedReadinessLive,
    validateProposalFiles,
    runHybridWorkflow,
    probeHybridReadiness,
    startHybridProject,
    listProjects,
    getProject,
    upsertProject,
    selectProject,
    getSelectedProjectId,
    restoreSelectedProjectId,
    syncFromBackend,
    pause: () => controlActive('pause'),
    resume: () => controlActive('resume'),
    stop: () => controlActive('stop')
  };
})(window);
