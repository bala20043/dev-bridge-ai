(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});
  const HOST_NAME = 'com.devbridge.custom_v1';
  const STORAGE_KEY = 'devbridge_local_codex_projects_v1';
  const MAX_HISTORY = 50;
  const CHECK_TIMEOUT_MS = 25000;
  const STALL_TIMEOUT_MS = 180000;
  const RESUME_RE = /RESUME-REVIEW\s+([a-f0-9]{64})/i;
  const REQ_RE = /Codex\s+(\d+)\/(\d+)\s*-\s*(.+)/i;
  const PASS_RE = /Sandbox passed\s*•\s*(\d+)\s*tests/i;
  const REVIEW_RE = /Review:\s*(ACCEPTED|CHANGES_REQUIRED|REJECTED)/i;

  let activePort = null;
  let activeProjectId = null;
  let activeNonce = null;
  let activeRunState = 'idle'; // idle | checking | running | paused
  let checkTimer = null;
  let stallTimer = null;
  let selectedLocalProjectId = null;
  let cachedProjects = null;
  let transportFactory = null;
  const listeners = new Set();

  function genId() {
    if (global.crypto && typeof global.crypto.randomUUID === 'function') {
      return 'lc_' + global.crypto.randomUUID();
    }
    return 'lc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function hasChromeStorage() {
    return Boolean(global.chrome && global.chrome.storage && global.chrome.storage.local);
  }

  function hasNativeConnect() {
    return Boolean(
      transportFactory ||
        (global.chrome && global.chrome.runtime && typeof global.chrome.runtime.connectNative === 'function')
    );
  }

  function emit(event) {
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        // keep listeners isolated
      }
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
      } catch {
        // fallback to localStorage cache
      }
    }
    return loadProjectsSync();
  }

  async function saveProjects(list) {
    const trimmed = list.slice(0, MAX_HISTORY);
    cachedProjects = trimmed;
    if (hasChromeStorage()) {
      try {
        await global.chrome.storage.local.set({ [STORAGE_KEY]: trimmed });
      } catch {
        // ignore storage quota errors
      }
    }
    try {
      if (global.localStorage) {
        global.localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
      }
    } catch {
      // ignore
    }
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

  function openPort() {
    if (transportFactory) return transportFactory(HOST_NAME);
    return global.chrome.runtime.connectNative(HOST_NAME);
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
      try {
        p.disconnect();
      } catch {
        // ignore
      }
    }
  }

  function mapPhase(msg, current) {
    const low = String(msg || '').toLowerCase();
    if (low.includes('planning') || low.startsWith('plan •')) return 'planning';
    if (low.includes('coding')) return 'coding';
    if (low.includes('test correction') || low.includes('review correction')) return 'correction';
    if (low.includes('testing') || low.includes('sandbox passed')) return 'testing';
    if (low.includes('review:') || low.includes('verified the report')) return 'review';
    if (low.includes('delivery') || low.includes('project-')) return 'delivery';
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

  function expectedTargetsForKind(kind) {
    return kind === 'web'
      ? ['index.html', 'style.css', 'app.js', 'test/app.test.cjs']
      : ['src/app.js', 'test/app.test.cjs'];
  }

  function defaultBudget(kind, repair, isResume) {
    const base = repair ? 4 : 3;
    return isResume ? Math.max(2, base - 1) : base;
  }

  async function startSessionInternal(project, payloadForCheck, isResume) {
    if (activeRunState === 'checking' || activeRunState === 'running' || activeRunState === 'paused') {
      return { ok: false, code: 'BUILD_IN_PROGRESS', message: 'A Local Codex build is already running.' };
    }
    if (!hasNativeConnect()) {
      return {
        ok: false,
        code: 'NATIVE_HOST_UNAVAILABLE',
        message: 'Native messaging backend com.devbridge.custom_v1 is unavailable in this browser context.'
      };
    }

    const totalBudget = Number.isInteger(project.requestBudget) && project.requestBudget > 0
      ? project.requestBudget
      : defaultBudget(project.kind, Boolean(project.repair), isResume);

    if (isResume && project.requestsUsed >= totalBudget) {
      await upsertProject({
        ...project,
        status: 'PAUSED',
        phase: 'review',
        lastError: 'REQUEST_BUDGET_EXHAUSTED'
      });
      return {
        ok: false,
        code: 'REQUEST_BUDGET_EXHAUSTED',
        message: `Approved request budget (${totalBudget}) exhausted. Increase budget before continuing.`
      };
    }

    let port;
    try {
      port = openPort();
    } catch (err) {
      return {
        ok: false,
        code: 'HOST_CONNECT_FAILED',
        message: (err && err.message) || 'Failed to connect to com.devbridge.custom_v1.'
      };
    }

    activePort = port;
    activeProjectId = project.id;
    activeRunState = 'checking';
    selectedLocalProjectId = project.id;

    const nowIso = new Date().toISOString();
    let current = await upsertProject({
      ...project,
      status: 'CHECKING',
      phase: 'checking',
      requestBudget: totalBudget,
      startedAt: nowIso,
      lastActivityAt: nowIso,
      stalled: false,
      stallReason: '',
      lastError: '',
      logs: [...(project.logs || []), isResume ? 'Starting automatic review recovery...' : 'Starting Automatic Codex...']
    });
    emit({ type: 'state', project: current, runState: activeRunState });

    const finishWith = async (patch, nextRunState) => {
      closeActivePort();
      current = await upsertProject({ ...current, lastActivityAt: new Date().toISOString(), stalled: false, stallReason: '', ...patch });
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
        const logs = [...(current.logs || []), text].slice(-80);
        const phase = mapPhase(text, current.phase);
        const patch = { phase, logs, lastActivityAt: activityIso, stalled: false, stallReason: '', status: activeRunState === 'paused' ? 'PAUSED' : 'RUNNING' };

        const reqMatch = REQ_RE.exec(text);
        if (reqMatch) {
          const turnNum = Number(reqMatch[1]);
          patch.requestsUsed = isResume ? Math.max(current.requestsUsed || 0, (project.requestsUsed || 0) + turnNum) : turnNum;
          if (patch.requestsUsed > totalBudget) {
            try { port.postMessage({ action: 'stop' }); } catch {}
            await finishWith({ ...patch, status: 'PAUSED', lastError: 'REQUEST_BUDGET_EXHAUSTED' });
            return;
          }
        }
        const passMatch = PASS_RE.exec(text);
        if (passMatch) patch.testsPassed = Number(passMatch[1]);
        const revMatch = REVIEW_RE.exec(text);
        if (revMatch) {
          const decision = revMatch[1];
          patch.reviewDecision = decision;
          const prevHistory = Array.isArray(current.reviewHistory) ? current.reviewHistory : [];
          if (decision === 'CHANGES_REQUIRED') {
            patch.status = 'CHANGES_REQUIRED';
          } else if (decision === 'ACCEPTED') {
            // Clear stale blocking feedback from earlier review cycles when authoritatively ACCEPTED.
            patch.resumeHash = null;
            patch.reviewSummary = '';
            patch.requestedCorrections = [];
            patch.lastError = '';
          }
          patch.reviewHistory = [
            ...prevHistory,
            { decision, summary: current.reviewSummary || '', recordedAt: activityIso }
          ].slice(-12);
        }
        const resumeMatch = RESUME_RE.exec(text);
        if (resumeMatch) {
          patch.resumeHash = resumeMatch[1];
          patch.status = 'CHANGES_REQUIRED';
        }
        if (text.startsWith('Reviewer summary:')) {
          patch.reviewSummary = text.replace(/^Reviewer summary:\s*/i, '');
        }
        if (text.startsWith('Requested change:')) {
          const c = text.replace(/^Requested change:\s*/i, '');
          patch.requestedCorrections = [...(current.requestedCorrections || []), c];
        }
        if (text.startsWith('Plan • ')) {
          const step = text.slice('Plan • '.length);
          patch.planSteps = [...(current.planSteps || []), step];
        }
        current = await upsertProject({ ...current, ...patch });
        emit({ type: 'state', project: current, runState: activeRunState });
        return;
      }

      if (msg.type === 'ready' && msg.nonce) {
        if (checkTimer) { clearTimeout(checkTimer); checkTimer = null; }
        // Prevent duplicate ready messages from starting two executions
        if (activeNonce) {
          return;
        }
        // Strict check-to-start budget binding (P08: missing or mismatched budget MUST block start)
        if (
          Number.isInteger(current.requestBudget) &&
          (!Number.isInteger(Number(msg.requestBudget)) ||
            msg.requestBudget === undefined ||
            msg.requestBudget === null ||
            Number(msg.requestBudget) !== current.requestBudget)
        ) {
          await finishWith({
            status: 'FAILED',
            lastError: 'READY_APPROVAL_MISMATCH',
            logs: [...(current.logs || []), `Stopped: Backend budget (${msg.requestBudget === undefined || msg.requestBudget === null ? 'missing' : msg.requestBudget}) does not match approved budget (${current.requestBudget}).`].slice(-80)
          });
          return;
        }
        // Phase 4I.3.5 (Problem 6): Strict architecture contract binding on automatic mode
        if (current.architectureMode === 'automatic') {
          const archClass = msg.architecture && typeof msg.architecture === 'object'
            ? String(msg.architecture.architectureClassification || '')
            : '';
          if (!archClass) {
            await finishWith({
              status: 'FAILED',
              lastError: 'ARCHITECTURE_CONTRACT_MISSING',
              logs: [...(current.logs || []), 'Stopped: Backend ready response omitted architecture classification.'].slice(-80)
            });
            return;
          }
          const desc = String(current.description || '');
          const wantsFullStack = /\b(?:full-?stack|rest api|sqlite|database|backend)\b/i.test(desc);
          const wantsFrontend = /\b(?:website|html|browser|dashboard|frontend)\b/i.test(desc);
          if (archClass === 'nodejs-application' && (wantsFrontend || wantsFullStack)) {
            await finishWith({
              status: 'FAILED',
              lastError: 'ARCHITECTURE_DOWNGRADE_BLOCKED',
              logs: [...(current.logs || []), 'Stopped: Architecture downgrade to nodejs-application blocked before start.'].slice(-80)
            });
            return;
          }
          if (archClass === 'static-website' && wantsFullStack) {
            await finishWith({
              status: 'FAILED',
              lastError: 'ARCHITECTURE_DOWNGRADE_BLOCKED',
              logs: [...(current.logs || []), 'Stopped: Architecture downgrade from full-stack to static-website blocked before start.'].slice(-80)
            });
            return;
          }
        }
        activeNonce = msg.nonce;
        activeRunState = 'running';
        armStallTimer();
        current = await upsertProject({
          ...current,
          status: 'RUNNING',
          phase: 'planning',
          ...(msg.architecture ? { architecture: msg.architecture } : {}),
          lastActivityAt: activityIso,
          stalled: false,
          stallReason: '',
          logs: [...(current.logs || []), String(msg.message || 'Ready.')].slice(-80)
        });
        emit({ type: 'state', project: current, runState: activeRunState });
        try {
          port.postMessage({ action: 'start', nonce: activeNonce, approved: true });
        } catch (err) {
          await finishWith({ status: 'FAILED', lastError: (err && err.message) || 'START_POST_FAILED' });
        }
        return;
      }

      if (msg.type === 'done') {
        const resObj = msg.result && typeof msg.result === 'object' ? msg.result : null;
        if (msg.schemaVersion === 2) {
          const accepted = resObj && (resObj.reviewDecision === 'ACCEPTED' || (resObj.review && resObj.review.decision === 'ACCEPTED'));
          const validV2 = Boolean(
            resObj &&
            resObj.ok === true &&
            resObj.status === 'COMPLETED' &&
            typeof resObj.projectId === 'string' && resObj.projectId.trim() &&
            typeof resObj.outputDir === 'string' && resObj.outputDir.trim() &&
            Array.isArray(resObj.files) && resObj.files.length > 0 &&
            accepted
          );
          if (!validV2) {
            await finishWith({
              status: 'FAILED',
              lastError: 'INCOMPLETE_DELIVERY_RESPONSE',
              logs: [...(current.logs || []), 'Stopped: schemaVersion 2 delivery payload failed completeness verification.'].slice(-80)
            });
            return;
          }
        }
        if (resObj && (resObj.ok === false || (resObj.status && resObj.status !== 'COMPLETED'))) {
          await finishWith({
            status: 'FAILED',
            lastError: resObj.status || 'INCOMPLETE_DELIVERY_RESPONSE',
            logs: [...(current.logs || []), `Stopped: Backend reported ${resObj.status || 'delivery failure'}.`].slice(-80)
          });
          return;
        }
        const outputFolder = resObj && resObj.outputDir
          ? String(resObj.outputDir).trim()
          : (typeof msg.message === 'string' && msg.message !== 'Project delivered successfully' ? msg.message.trim() : '');
        if (!outputFolder) {
          await finishWith({
            status: 'FAILED',
            lastError: 'INCOMPLETE_DELIVERY_RESPONSE',
            logs: [...(current.logs || []), 'Stopped: Incomplete delivery response received.'].slice(-80)
          });
          return;
        }
        const deliveredFiles = resObj && Array.isArray(resObj.files) && resObj.files.length > 0
          ? resObj.files
          : (Array.isArray(msg.files) && msg.files.length > 0 ? msg.files : current.files || expectedTargetsForKind(current.kind));
        await finishWith({
          status: 'COMPLETED',
          phase: 'delivery',
          outputFolder,
          reviewDecision: 'ACCEPTED',
          reviewSummary: '',
          requestedCorrections: [],
          resumeHash: null,
          lastError: '',
          files: deliveredFiles,
          deliveryReport: {
            outputFolder,
            reviewDecision: 'ACCEPTED',
            testsPassed: current.testsPassed || 0,
            requestsUsed: current.requestsUsed || 0,
            completedAt: new Date().toISOString()
          },
          logs: [...(current.logs || []), 'Completed: ' + outputFolder].slice(-80)
        });
        return;
      }

      if (msg.type === 'stop') {
        const reason = String(msg.message || 'STOPPED');
        const keepReview = reason === 'REVIEW_SAVED' && Boolean(current.resumeHash);
        await finishWith({
          status: keepReview ? 'CHANGES_REQUIRED' : reason === 'STOPPED' ? 'STOPPED' : 'FAILED',
          lastError: keepReview ? '' : reason,
          logs: [...(current.logs || []), keepReview ? 'Saved review feedback. Ready for one-click continuation.' : 'Stopped: ' + reason].slice(-80)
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
        action: 'check',
        name: payloadForCheck.name,
        kind: payloadForCheck.kind,
        description: payloadForCheck.description,
        repair: Boolean(payloadForCheck.repair),
        requestBudget: totalBudget,
        ...(payloadForCheck.architectureMode ? { architectureMode: payloadForCheck.architectureMode } : {}),
        ...(payloadForCheck.preferredTechnologies ? { preferredTechnologies: payloadForCheck.preferredTechnologies } : {})
      });
    } catch (err) {
      await finishWith({ status: 'FAILED', lastError: (err && err.message) || 'CHECK_POST_FAILED' });
      return { ok: false, code: 'CHECK_POST_FAILED', message: (err && err.message) || 'Failed to send check request.' };
    }

    return { ok: true, project: current };
  }

  DevBridge.LocalCodexService = {
    HOST_NAME,
    STORAGE_KEY,
    SUPPORTED_KINDS: {
      web: 'Static Browser App (HTML/CSS/JS)',
      node: 'Node.js CommonJS Module'
    },

    setTransportForTests(factory) {
      transportFactory = typeof factory === 'function' ? factory : null;
    },

    resetForTests() {
      closeActivePort();
      selectedLocalProjectId = null;
      cachedProjects = [];
    },

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    getRunState() {
      return {
        runState: activeRunState,
        activeProjectId,
        selectedLocalProjectId
      };
    },

    selectProject(id) {
      selectedLocalProjectId = id || null;
      emit({ type: 'selection', selectedLocalProjectId });
    },

    async listProjects() {
      return await loadProjects();
    },

    async getProject(id) {
      const list = await loadProjects();
      return list.find((p) => p.id === id) || null;
    },

    async getActiveProject() {
      const list = await loadProjects();
      if (selectedLocalProjectId) {
        const hit = list.find((p) => p.id === selectedLocalProjectId);
        if (hit) return hit;
      }
      if (activeProjectId) {
        const hit = list.find((p) => p.id === activeProjectId);
        if (hit) return hit;
      }
      return list[0] || null;
    },

    async deleteProject(id) {
      if (activeProjectId === id && activePort) {
        return { ok: false, code: 'BUILD_IN_PROGRESS', message: 'Stop the running build before removing it.' };
      }
      const list = (await loadProjects()).filter((p) => p.id !== id);
      if (selectedLocalProjectId === id) selectedLocalProjectId = null;
      await saveProjects(list);
      return { ok: true };
    },

    async startProject(input) {
      const name = String(input.name || '').trim();
      const architectureMode = input.architectureMode === 'automatic' || !input.kind ? 'automatic' : 'explicit';
      const kind = architectureMode === 'automatic'
        ? (input.kind === 'web' || input.kind === 'node' ? input.kind : '')
        : (input.kind === 'web' ? 'web' : 'node');
      const preferredTechnologies = typeof input.preferredTechnologies === 'string'
        ? input.preferredTechnologies.trim()
        : '';
      const repair = input.repair !== false;
      const combined = buildCombinedDescription(input);
      if (!name || name.length > 80) {
        return { ok: false, code: 'INVALID_NAME', message: 'Project name must be 1–80 characters.' };
      }
      if (combined.length < 12 || combined.length > 3800) {
        return { ok: false, code: 'INVALID_DESCRIPTION', message: 'Combined description must be 12–3,800 characters.' };
      }
      if (input.requestBudget !== undefined && input.requestBudget !== null) {
        if (!Number.isInteger(input.requestBudget) || input.requestBudget < 1 || input.requestBudget > 12) {
          return { ok: false, code: 'INVALID_REQUEST_BUDGET', message: 'Request budget must be an integer between 1 and 12.' };
        }
      }
      const budget = Number.isInteger(input.requestBudget)
        ? input.requestBudget
        : defaultBudget(kind || 'web', repair, false);

      const record = {
        id: genId(),
        name,
        kind: kind || 'auto',
        architectureMode,
        ...(preferredTechnologies ? { preferredTechnologies } : {}),
        executionMode: 'local_codex',
        billingMode: 'LOCAL_ZERO_CREDITS',
        description: combined,
        repair,
        status: 'CHECKING',
        phase: 'checking',
        requestsUsed: 0,
        requestBudget: budget,
        testsPassed: 0,
        reviewDecision: null,
        reviewSummary: '',
        requestedCorrections: [],
        resumeHash: null,
        planSteps: [],
        files: architectureMode === 'automatic' ? [] : expectedTargetsForKind(kind),
        outputFolder: '',
        deliveryReport: null,
        lastError: '',
        logs: [],
        createdAt: new Date().toISOString()
      };
      return await startSessionInternal(
        record,
        {
          name,
          ...(kind ? { kind } : {}),
          architectureMode,
          ...(preferredTechnologies ? { preferredTechnologies } : {}),
          description: combined,
          repair
        },
        false
      );
    },

    async previewRecovery(draftHash, projectId) {
      if (!draftHash && !projectId) {
        return { ok: false, code: 'RECOVERY_IDENTITY_MISMATCH', message: 'Missing recovery draft hash or project id.' };
      }
      return await new Promise((resolve) => {
        let port = null;
        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          try { if (port) port.disconnect(); } catch {}
          resolve(val);
        };
        const timer = setTimeout(() => {
          done({ ok: false, code: 'RECOVERY_PREVIEW_TIMEOUT', message: 'Recovery preview timed out. Execution blocked.' });
        }, 5000);
        try {
          port = transportFactory
            ? transportFactory()
            : (global.chrome && global.chrome.runtime && global.chrome.runtime.connectNative
                ? global.chrome.runtime.connectNative(HOST_NAME)
                : null);
          if (!port) {
            clearTimeout(timer);
            done({ ok: false, code: 'RECOVERY_PREVIEW_UNAVAILABLE', message: 'Native messaging host is unavailable. Execution blocked.' });
            return;
          }
          port.onMessage.addListener((msg) => {
            if (msg && msg.type === 'mode1_recovery_preview') {
              clearTimeout(timer);
              done(msg);
            }
          });
          port.onDisconnect.addListener(() => {
            clearTimeout(timer);
            done({ ok: false, code: 'RECOVERY_NATIVE_HOST_DISCONNECTED', message: 'Native host disconnected during recovery preview. Execution blocked.' });
          });
          port.postMessage({ action: 'mode1_recovery_preview', ...(draftHash ? { draftHash } : {}), ...(projectId ? { projectId } : {}) });
        } catch {
          clearTimeout(timer);
          done({ ok: false, code: 'RECOVERY_PREVIEW_UNAVAILABLE', message: 'Unable to query recovery preview. Execution blocked.' });
        }
      });
    },

    async previewAndRouteRecovery(projectId, extraBudget) {
      const project = await this.getProject(projectId);
      if (!project) return { ok: false, code: 'NOT_FOUND', message: 'Local project not found.' };
      if (!project.resumeHash) {
        return { ok: false, code: 'NO_RESUME_DRAFT', message: 'No saved review draft is available to continue.' };
      }
      const preview = await this.previewRecovery(project.resumeHash, project.id);
      // Fail closed: missing, timed-out, disconnected, or malformed preview MUST block legacy recovery.
      if (!preview || typeof preview.route !== 'string') {
        return {
          ok: false,
          code: (preview && preview.code) || 'RECOVERY_INVALID_RESPONSE',
          message: (preview && preview.message) || 'Recovery preview failed. Legacy execution blocked.'
        };
      }
      if (preview.route === 'ARCHITECTURE_MIGRATION_RECOVERY') {
        return {
          ok: false,
          code: 'RECOVERY_APPROVAL_REQUIRED',
          route: preview.route,
          preview,
          message: `Full-Stack Recovery Ready (${preview.status}): historical ${preview.historicalCodexAttempted}/${preview.historicalApprovedLimit}, 0 new requests authorized. Explicit approval required.`
        };
      }
      if (preview.route !== 'CLASSIC_REVIEW_RECOVERY') {
        return {
          ok: false,
          code: preview.code || 'RECOVERY_BLOCKED',
          route: preview.route,
          preview,
          message: `Recovery route ${preview.route} requires explicit handling (${preview.code || 'RECOVERY_BLOCKED'}).`
        };
      }
      return await this.continueReviewRecovery(projectId, extraBudget);
    },

    async continueReviewRecovery(projectId, extraBudget) {
      const project = await this.getProject(projectId);
      if (!project) return { ok: false, code: 'NOT_FOUND', message: 'Local project not found.' };
      if (!project.resumeHash) {
        return { ok: false, code: 'NO_RESUME_DRAFT', message: 'No saved review draft is available to continue.' };
      }
      // NEVER automatically increase the approved request budget during recovery.
      if (extraBudget !== undefined && extraBudget !== null) {
        if (!Number.isInteger(extraBudget) || extraBudget < 1 || extraBudget > 12) {
          return { ok: false, code: 'INVALID_REQUEST_BUDGET', message: 'Additional recovery budget must be an integer between 1 and 12.' };
        }
      }
      const approvedLimit = Number.isInteger(extraBudget)
        ? (project.requestsUsed || 0) + extraBudget
        : (project.requestBudget || 0);
      if (approvedLimit > 0 && (project.requestsUsed || 0) >= approvedLimit) {
        return {
          ok: false,
          code: 'RECOVERY_BUDGET_EXHAUSTED',
          message: `Request budget exhausted (${project.requestsUsed || 0}/${approvedLimit}). Explicit additional budget authorization is required.`
        };
      }
      return await startSessionInternal(
        { ...project, requestBudget: approvedLimit, requestedCorrections: [] },
        {
          name: project.name,
          kind: project.kind,
          description: 'RESUME-REVIEW ' + project.resumeHash,
          repair: Boolean(project.repair)
        },
        true
      );
    },

    pause() {
      if (!activePort || activeRunState !== 'running') return { ok: false, code: 'NOT_RUNNING' };
      activeRunState = 'paused';
      activePort.postMessage({ action: 'pause' });
      emit({ type: 'runState', runState: 'paused' });
      return { ok: true, runState: 'paused' };
    },

    resume() {
      if (!activePort || activeRunState !== 'paused') return { ok: false, code: 'NOT_PAUSED' };
      activeRunState = 'running';
      activePort.postMessage({ action: 'resume' });
      emit({ type: 'runState', runState: 'running' });
      return { ok: true, runState: 'running' };
    },

    stop() {
      if (!activePort) return { ok: false, code: 'NOT_RUNNING' };
      try {
        activePort.postMessage({ action: 'stop' });
      } catch {
        // ignore
      }
      return { ok: true };
    },

    /**
     * Harmless check-only probe against com.devbridge.custom_v1.
     * Never sends start/approved:true and disconnects immediately on ready/stop.
     */
    async probeConnections() {
      const checkedAt = new Date().toISOString();
      if (!hasNativeConnect()) {
        return {
          ok: false,
          hostConnected: false,
          codexReady: false,
          sandboxReady: false,
          antigravityRequired: false,
          message: 'Native messaging unavailable in this context.',
          checkedAt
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
          resolve({ ...res, antigravityRequired: false, checkedAt });
        };
        const timer = setTimeout(() => {
          finish({
            ok: false,
            hostConnected: false,
            codexReady: false,
            sandboxReady: false,
            message: 'Probe timed out waiting for com.devbridge.custom_v1.'
          });
        }, 12000);
        try {
          port = openPort();
          port.onMessage.addListener((msg) => {
            if (msg && msg.type === 'ready') {
              finish({
                ok: true,
                hostConnected: true,
                codexReady: true,
                sandboxReady: true,
                message: 'Automatic Codex backend and Windows sandbox verified.'
              });
            } else if (msg && msg.type === 'stop') {
              finish({
                ok: false,
                hostConnected: true,
                codexReady: false,
                sandboxReady: false,
                message: String(msg.message || 'Check failed.')
              });
            }
          });
          port.onDisconnect.addListener(() => {
            const err =
              (global.chrome && global.chrome.runtime && global.chrome.runtime.lastError && global.chrome.runtime.lastError.message) ||
              'com.devbridge.custom_v1 disconnected.';
            finish({
              ok: false,
              hostConnected: false,
              codexReady: false,
              sandboxReady: false,
              message: err
            });
          });
          port.postMessage({
            action: 'check',
            name: 'ConnectionProbe',
            kind: 'node',
            description: 'Harmless read-only probe checking Codex login and Windows sandbox availability.',
            repair: false
          });
        } catch (err) {
          finish({
            ok: false,
            hostConnected: false,
            codexReady: false,
            sandboxReady: false,
            message: (err && err.message) || 'Failed to connect to com.devbridge.custom_v1.'
          });
        }
      });
    }
  };
})(window);
