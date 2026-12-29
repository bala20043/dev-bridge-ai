(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  function getSupabaseConfig() {
    return (DevBridge.Config && DevBridge.Config.SUPABASE) || null;
  }

  function isSignedIn() {
    const s = DevBridge.State.get();
    return Boolean(s && s.auth && s.auth.status === 'signed_in');
  }

  function mapUiTaskStatusToDb(uiStatus) {
    switch (String(uiStatus || '').trim()) {
      case 'Ready':
        return 'READY';
      case 'In Progress':
        return 'IN_PROGRESS';
      case 'Waiting for Review':
        return 'WAITING_FOR_REVIEW';
      case 'Completed':
        return 'COMPLETED';
      case 'Failed':
        return 'FAILED';
      case 'Blocked':
        return 'BLOCKED';
      case 'Cancelled':
        return 'CANCELLED';
      default:
        return String(uiStatus || '').toUpperCase();
    }
  }

  async function supabasePatchTask(taskId, expectedVersion, accessToken, userId, body) {
    const cfg = getSupabaseConfig();
    if (!cfg || !cfg.URL || !cfg.PUBLISHABLE_KEY) {
      return { ok: false, status: 500, data: { message: 'Supabase configuration missing.' } };
    }
    const versionFilter = typeof expectedVersion === 'number' ? `&version=eq.${expectedVersion}` : '';
    const res = await global.fetch(
      `${cfg.URL}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(userId)}${versionFilter}`,
      {
        method: 'PATCH',
        headers: {
          apikey: cfg.PUBLISHABLE_KEY,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation'
        },
        body: JSON.stringify(body)
      }
    );
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    return { ok: res.ok, status: res.status, data };
  }

  DevBridge.TaskService = {
    getFilteredTasks(filters) {
      const s = DevBridge.State.get();
      const query = String(filters?.query || '').trim().toLowerCase();
      const status = filters?.status || 'ALL';
      const projectId = filters?.projectId || 'ALL';

      return s.tasks.filter((task) => {
        if (status !== 'ALL' && task.status !== status) return false;
        if (projectId !== 'ALL' && task.projectId !== projectId) return false;
        if (query) {
          const hay = `${task.id} ${task.title} ${task.description} ${task.assignedAi}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });
    },

    async syncTasksAndReports() {
      if (DevBridge.ProjectService && typeof DevBridge.ProjectService.syncFromSupabase === 'function') {
        return DevBridge.ProjectService.syncFromSupabase();
      }
      return { ok: false, code: 'PROJECT_SERVICE_UNAVAILABLE' };
    },

    async updateTaskStatus(taskId, nextStatus) {
      const now = new Date().toISOString();
      let nextVersion = null;

      if (isSignedIn()) {
        const s = DevBridge.State.get();
        const existing = s.tasks.find((t) => t.id === taskId);
        if (!existing) {
          return { ok: false, code: 'TASK_NOT_FOUND' };
        }
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          return { ok: false, code: session.code || 'SESSION_EXPIRED' };
        }
        const dbStatus = mapUiTaskStatusToDb(nextStatus);
        const patchRes = await supabasePatchTask(
          taskId,
          existing.version,
          session.accessToken,
          session.userId,
          { status: dbStatus }
        );
        if (!patchRes.ok) {
          const msg = (patchRes.data && patchRes.data.message) || 'Invalid task state transition.';
          return { ok: false, code: 'INVALID_STATE_TRANSITION', message: msg };
        }
        const rows = Array.isArray(patchRes.data) ? patchRes.data : [];
        if (rows.length === 0) {
          await this.syncTasksAndReports();
          return { ok: false, code: 'CONFLICT_DETECTED', message: 'Task was updated elsewhere; synced latest state.' };
        }
        nextVersion = Number(rows[0].version || (existing.version || 1) + 1);
      }

      await DevBridge.State.update((draft) => {
        const task = draft.tasks.find((t) => t.id === taskId);
        if (!task) return;
        task.status = nextStatus;
        if (nextVersion !== null) {
          task.version = nextVersion;
        }
        if (nextStatus === 'Completed') {
          task.completedAt = now;
        }
        const prj = draft.projects.find((p) => p.id === task.projectId);
        if (prj) {
          const projectTasks = draft.tasks.filter((t) => t.projectId === prj.id);
          prj.totalTasks = projectTasks.length;
          prj.completedTasks = projectTasks.filter((t) => t.status === 'Completed').length;
          const rawTaskPct = prj.totalTasks ? Math.floor((prj.completedTasks / prj.totalTasks) * 100) : 0;
          prj.progress = prj.completedTasks < prj.totalTasks && rawTaskPct >= 100 ? 99 : rawTaskPct;
          prj.updatedAt = now;
        }
      });

      return { ok: true };
    },

    async computeRecoveryScopeDigest({ projectId, taskId, briefRevision, lastReviewedAttempt, targetFiles }) {
      const normalizedFiles = Array.from(
        new Set(
          (Array.isArray(targetFiles) ? targetFiles : [])
            .map((f) => String(f || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
            .filter(Boolean)
        )
      ).sort();
      const canonical = JSON.stringify({
        projectId: String(projectId || '').trim(),
        taskId: String(taskId || '').trim(),
        briefRevision: Math.max(1, Number(briefRevision || 1)),
        lastReviewedAttempt: Math.max(0, Number(lastReviewedAttempt || 0)),
        targetFiles: normalizedFiles
      });
      if (global.crypto && global.crypto.subtle && typeof global.crypto.subtle.digest === 'function') {
        const buf = await global.crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
        return Array.from(new Uint8Array(buf))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      }
      return '';
    },

    _mintRecoveryConsentKey(preflight) {
      const nonce =
        global.crypto && typeof global.crypto.randomUUID === 'function'
          ? global.crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      return `recovery:${preflight.taskId}:r${preflight.briefRevision}:a${preflight.nextAuthorizedAttempt}:${String(preflight.scopeDigest || '').slice(0, 12)}:${nonce}`;
    },

    async preflightTaskRecovery(taskId, options) {
      const s = DevBridge.State.get();
      const task = s.tasks.find((t) => t.id === taskId);
      if (!task) return { ok: false, code: 'TASK_NOT_FOUND', message: 'Task not found.' };
      const attemptNumber = Math.max(0, Number(task.attemptNumber ?? task.attempt_number ?? 0));
      const parentProject = Array.isArray(s.projects) ? s.projects.find((p) => p.id === task.projectId) : null;
      const rawRev =
        task.briefRevision !== undefined && task.briefRevision !== null
          ? task.briefRevision
          : task.brief_revision !== undefined && task.brief_revision !== null
            ? task.brief_revision
            : parentProject && parentProject.briefRevision !== undefined && parentProject.briefRevision !== null
              ? parentProject.briefRevision
              : null;
      const rawTargets =
        options && Array.isArray(options.proposedTargetFiles) && options.proposedTargetFiles.length > 0
          ? options.proposedTargetFiles
          : Array.isArray(task.targetFiles)
            ? task.targetFiles
            : Array.isArray(task.target_files)
              ? task.target_files
              : null;

      // Signed-in recovery uses the unified DevBridge backend preflight for authoritative DB + workspace checks.
      if (isSignedIn() && !(options && options.localOnly)) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          return { ok: false, code: session.code || 'SESSION_EXPIRED', message: 'Please sign in again before running recovery preflight.' };
        }
        if (!DevBridge.BackendService) {
          return {
            ok: false,
            code: 'SETUP_REQUIRED',
            message: 'DevBridge setup is incomplete. Select Repair Setup to continue.'
          };
        }
        try {
          const res = await DevBridge.BackendService.taskRecoveryPreflight(session.accessToken, {
            userId: session.userId,
            projectId: task.projectId,
            taskId: task.id,
            workspacePath:
              (options && options.workspacePath) ||
              (parentProject &&
                (parentProject.workspacePath || parentProject.folderRef || parentProject.approvedWorkspaceRef)) ||
              undefined,
            proposedTargetFiles: options && Array.isArray(options.proposedTargetFiles) ? options.proposedTargetFiles : undefined
          });
          const data = (res && res.body) || {};
          if (!res.ok || !data.ok) {
            return {
              ok: false,
              code: data.code || 'PREFLIGHT_FAILED',
              message: data.message || 'Recovery preflight failed.',
              technicalDetails: data.technicalDetails || ''
            };
          }
          return data;
        } catch (err) {
          return {
            ok: false,
            code: 'HOST_DISCONNECTED',
            message: err instanceof Error ? err.message : 'DevBridge is reconnecting automatically.'
          };
        }
      }

      if (rawRev === null || !Array.isArray(rawTargets)) {
        return {
          ok: false,
          code: 'TASK_METADATA_INCOMPLETE',
          message: 'Task is missing authoritative briefRevision or targetFiles; sync from server before recovery.'
        };
      }
      const briefRevision = Math.max(1, Number(rawRev));
      const scopeDigest = await this.computeRecoveryScopeDigest({
        projectId: task.projectId,
        taskId: task.id,
        briefRevision,
        lastReviewedAttempt: attemptNumber,
        targetFiles: rawTargets
      });
      return {
        ok: true,
        noCharge: true,
        projectId: task.projectId,
        taskId: task.id,
        taskVersion: Number(task.version || 1),
        currentStatus: task.status,
        currentAttempt: attemptNumber,
        nextAuthorizedAttempt: attemptNumber + 1,
        briefRevision,
        currentTargetFiles: rawTargets,
        proposedTargetFiles: rawTargets,
        targetFiles: rawTargets,
        scopeDigest,
        requiresExplicitGrant: attemptNumber >= 2
      };
    },

    async authorizeTaskRecovery(taskId, options) {
      const now = new Date().toISOString();
      if (!isSignedIn()) {
        return {
          ok: false,
          code: 'AUTHENTICATION_REQUIRED',
          message: 'Sign in before authorizing a recovery attempt.'
        };
      }
      if (!options || options.userConfirmedBillableAttempt !== true) {
        return {
          ok: false,
          code: 'EXPLICIT_CONSENT_REQUIRED',
          message: 'Explicit confirmation for one potentially billable attempt is required.'
        };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED', message: 'Session expired. Please sign in again.' };
      }
      const s = DevBridge.State.get();
      const task = s.tasks.find((t) => t.id === taskId);
      if (!task) return { ok: false, code: 'TASK_NOT_FOUND', message: 'Task not found.' };
      const preflight = options.preflight || (await this.preflightTaskRecovery(taskId, options));
      if (!preflight.ok) return preflight;
      if (preflight.hasUnreviewedSavedReport) {
        return {
          ok: false,
          code: 'UNREVIEWED_REPORT_EXISTS',
          preflight,
          message: 'A saved report is awaiting review. Review it before authorizing another billable attempt.'
        };
      }
      if (!preflight.scopeDigest || preflight.scopeDigest.length < 16) {
        return {
          ok: false,
          code: 'RECOVERY_SCOPE_DIGEST_UNAVAILABLE',
          message: 'Could not compute SHA-256 recovery scope digest.'
        };
      }

      if (!DevBridge.BackendService) {
        return {
          ok: false,
          code: 'SETUP_REQUIRED',
          message: 'DevBridge setup is incomplete. Select Repair Setup to continue.'
        };
      }
      const idemKey =
        (options && typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()) ||
        this._mintRecoveryConsentKey(preflight);
      let res;
      let data = {};
      try {
        res = await DevBridge.BackendService.taskRecoveryAuthorize(session.accessToken, {
          projectId: preflight.projectId,
          taskId: preflight.taskId,
          expectedVersion: preflight.taskVersion || Number(task.version || 1),
          briefRevision: preflight.briefRevision,
          lastReviewedAttempt: preflight.currentAttempt,
          scopeDigest: preflight.scopeDigest,
          proposedTargetFiles: preflight.proposedTargetFiles || preflight.targetFiles,
          approveTargetReconciliation: Boolean(options.approveTargetReconciliation),
          userConfirmedBillableAttempt: true,
          reason: options.reason || 'User-authorized recovery attempt after preflight',
          idempotencyKey: idemKey,
          ttlSeconds: options.ttlSeconds || 900
        });
        data = (res && res.body) || {};
      } catch (err) {
        return {
          ok: false,
          code: 'HOST_DISCONNECTED',
          message: err instanceof Error ? err.message : 'DevBridge is reconnecting automatically.'
        };
      }
      if (!res.ok || !data.ok) {
        return {
          ok: false,
          code: data.code || 'RECOVERY_GRANT_REJECTED',
          message: data.message || 'Recovery authorization rejected.',
          technicalDetails: data.technicalDetails || ''
        };
      }
      await DevBridge.State.update((draft) => {
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: preflight.projectId,
          category: 'Task Recovery',
          tone: 'info',
          actor: 'User',
          message: `Authorized single recovery attempt ${preflight.nextAuthorizedAttempt} for ${taskId} (scope ${preflight.scopeDigest.slice(0, 12)}). Manual Resume required.`,
          timestamp: now
        });
      });
      return { ok: true, grant: data.grant, preflight, requiresManualResume: true };
    },

    async openRecoveryModal(taskId, ui) {
      const { el, openModal, closeModal, toast } = ui || DevBridge.UI || {};
      const modalOwner = DevBridge.State.get().auth?.userId;
      const sameAccount = () => {
        const current = DevBridge.State.get().auth;
        return modalOwner && current?.status === 'signed_in' && current.userId === modalOwner;
      };
      let currentPreflight = await this.preflightTaskRecovery(taskId);
      if (!currentPreflight || !currentPreflight.ok) {
        const msg = (currentPreflight && currentPreflight.message) || 'Could not run recovery preflight.';
        if (toast) toast(msg, 'error');
        return {
          ok: false,
          code: (currentPreflight && currentPreflight.code) || 'PREFLIGHT_FAILED',
          message: msg,
          technicalDetails: (currentPreflight && currentPreflight.technicalDetails) || ''
        };
      }

      if (!openModal || !el) {
        return { ok: true, preflight: currentPreflight };
      }

      const parseTargetsText = (rawText) =>
        String(rawText || '')
          .split(/[\r\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);

      const renderModal = (preflight) => {
        let consentBillable = false;
        let approveReconcile = !preflight.targetReconciliationRequired;
        let consentSessionKey = this._mintRecoveryConsentKey(preflight);
        const reconcileApprovalNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const latestRev = preflight.latestReview || null;
        const latestRep = preflight.latestReport || null;
        const curTargets = Array.isArray(preflight.currentTargetFiles) ? preflight.currentTargetFiles : [];
        const propTargets = Array.isArray(preflight.proposedTargetFiles) ? preflight.proposedTargetFiles : [];
        const actualPaths =
          preflight.currentLayoutCheck && Array.isArray(preflight.currentLayoutCheck.actualPaths)
            ? preflight.currentLayoutCheck.actualPaths
            : [];
        const cmdBad = Boolean(preflight.commandBudget && preflight.commandBudget.ok === false);
        const missingReqs = Array.isArray(preflight.missingRequirementIds) ? preflight.missingRequirementIds : [];
        const unresolvedLayout = Boolean(
          preflight.targetReconciliationRequired &&
            preflight.layoutCheck &&
            !preflight.layoutCheck.ok
        );
        const unresolvedBriefReconciliation = Boolean(
          preflight.briefReconciliation &&
            (preflight.briefReconciliation.safeToApply === false ||
              (Array.isArray(preflight.briefReconciliation.missingMandatoryLegacyIds) &&
                preflight.briefReconciliation.missingMandatoryLegacyIds.length > 0) ||
              (Array.isArray(preflight.briefReconciliation.ambiguousLegacyIds) &&
                preflight.briefReconciliation.ambiguousLegacyIds.length > 0))
        );
        const unsupportedChecks = Array.isArray(preflight.unsupportedMandatoryChecks)
          ? preflight.unsupportedMandatoryChecks
          : [];
        let readinessSnap = preflight.readiness || null;
        let checking = false;
        let authorizing = false;
        const validSnapshot = snap => snap?.isAuthoritative === true &&
          snap.provider === 'antigravity' && snap.executionMode === 'billable_recovery' &&
          snap.chargedCredits === 0 && Array.isArray(snap.blockingReasons) &&
          snap.blockingReasons.every(r => r && typeof r.code === 'string' && typeof r.message === 'string') &&
          typeof snap.ready === 'boolean' &&
          typeof snap.canAuthorizeRecovery === 'boolean' &&
          (!snap.ready || !snap.blockingReasons.length) && (snap.ready || !snap.canAuthorizeRecovery);
        const readinessBlocked = () => checking || !validSnapshot(readinessSnap) ||
          !readinessSnap.ready || !readinessSnap.canAuthorizeRecovery;
        const blockedByScope =
          preflight.hasUnreviewedSavedReport ||
          cmdBad ||
          missingReqs.length > 0 ||
          unresolvedLayout ||
          unresolvedBriefReconciliation ||
          unsupportedChecks.length > 0;
        const blockedByPreflight = blockedByScope || readinessBlocked();

        const targetInput = el('textarea', {
          rows: 3,
          className: 'input',
          value: propTargets.join('\n')
        });
        if (targetInput && 'value' in targetInput) {
          targetInput.value = propTargets.join('\n');
        }

        const btnAuthorize = el(
          'button',
          {
            type: 'button',
            className: 'btn btn-primary',
            disabled: blockedByPreflight || !consentBillable || (preflight.targetReconciliationRequired && !approveReconcile),
            onClick: async () => {
              if (btnAuthorize.disabled || readinessBlocked() || !consentBillable || authorizing) return;
              if (!sameAccount()) {
                btnAuthorize.disabled = true;
                if (toast) toast('Reopen recovery under the original account.', 'error');
                return;
              }
              authorizing = true;
              btnAuthorize.disabled = true;
              btnCheckReadiness.disabled = btnVerifyExisting.disabled = true;
              let authRes;
              try {
                authRes = await DevBridge.TaskService.authorizeTaskRecovery(taskId, {
                  preflight,
                  approveTargetReconciliation: approveReconcile,
                  userConfirmedBillableAttempt: consentBillable,
                  idempotencyKey: consentSessionKey,
                  reason: 'User-confirmed recovery attempt after preflight review'
                });
              } catch {
                authRes = { ok: false, message: 'Could not confirm recovery authorization. Check task status before retrying.' };
              }
              if (!authRes || !authRes.ok) {
                if (
                  authRes &&
                  /RECOVERY_GRANT_(?:EXPIRED|CANCELLED)/i.test(String(authRes.message || authRes.code || ''))
                ) {
                  consentSessionKey = DevBridge.TaskService._mintRecoveryConsentKey(preflight);
                }
                authorizing = false;
                consentBillable = false;
                consentInput.checked = false;
                btnCheckReadiness.disabled = btnVerifyExisting.disabled = false;
                syncBtn();
                if (toast) toast((authRes && authRes.message) || 'Recovery authorization rejected.', 'error');
                return;
              }
              closeModal();
              if (toast) {
                toast(
                  `Authorized single recovery attempt ${preflight.nextAuthorizedAttempt}. Click Resume separately to start.`,
                  'success'
                );
              }
            }
          },
          `Authorize Attempt ${preflight.nextAuthorizedAttempt}`
        );

        const syncBtn = () => {
          btnAuthorize.disabled =
            authorizing || blockedByScope || readinessBlocked() ||
            !consentBillable ||
            (Boolean(preflight.targetReconciliationRequired) && !approveReconcile);
        };

        // Native Messaging returns {ok, status, body}. Both diagnostics
        // require the current DevBridge session and must never issue a grant.
        const diagnose = async (verify) => {
          if (checking || authorizing) return;
          checking = true;
          btnCheckReadiness.disabled = btnVerifyExisting.disabled = true;
          diagnosticResult.textContent = '';
          consentBillable = false;
          consentInput.checked = false;
          syncBtn();
          const problem = verify ? 'Could not verify the existing work.' : 'Could not check execution readiness.';
          try {
            const session = await DevBridge.AuthService.ensureValidSession();
            if (!sameAccount() || !session?.ok || !session.accessToken || session.userId !== modalOwner) {
              if (toast) toast('Sign in again and reopen recovery for this task.', 'error');
              readinessSnap = null;
              return;
            }
            const params = { projectId: preflight.projectId, taskId, workspacePath: preflight.workspacePath || undefined };
            const res = verify
              ? await DevBridge.BackendService.verifyExistingWork(session.accessToken, params)
              : await DevBridge.BackendService.checkReadiness(session.accessToken, {
                  ...params, executionMode: 'billable_recovery', provider: 'antigravity'
                });
            const data = res?.body;
            if (!sameAccount()) { readinessSnap = null; return; }
            if (!res?.ok || data?.ok !== true || data.noCharge !== true || data.zeroWorkers !== true) {
              readinessSnap = null;
              if (toast) toast(data?.message || problem, 'warning');
              return;
            }
            if (!verify) {
              if (!validSnapshot(data.readiness)) throw new Error('Invalid recovery readiness');
              readinessSnap = data.readiness;
              if (toast) toast(readinessSnap.ready ? 'Execution checks passed. No credits charged.' :
                'Automatic recovery is blocked. See the checks below.', readinessSnap.ready ? 'success' : 'warning');
              return;
            }
            if (data.provenance !== 'verification_only_diagnostic_appcontainer' ||
                data.chargedCredits !== 0 || data.aiWorkersStarted !== 0 || data.grantIssued !== false ||
                data.grantConsumed !== false || data.autoAccepted !== false || data.projectResumed !== false) {
              throw new Error('Incomplete diagnostic evidence');
            }
            const tests = data.deterministicTests;
            const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
            const passed = count(tests?.passedTests);
            const failed = count(tests?.failedTests);
            const skipped = count(tests?.skippedTests ?? 0);
            const foundation = data.foundationCheck?.passed;
            const changed = data.originalWorkspaceModified !== false;
            const success = !changed && foundation === true && tests?.verified === true &&
              passed !== null && passed > 0 && failed === 0 && skipped === 0 &&
              !tests.unrunTestFiles?.length && !tests.timedOutTestFiles?.length;
            if (changed) readinessSnap = null;
            const summary = 'Backend ' + (foundation === true ? 'passed' : foundation === false ? 'failed' : 'unverified') +
              '. Tests ' + (passed ?? 'unknown') + ' passed, ' + (failed ?? 'unknown') + ' failed, ' +
              (skipped ?? 'unknown') + ' skipped. No credits charged.' +
              (changed ? ' Check the original workspace for changes before continuing.' : '') +
              (!success ? ' Verification is incomplete.' : '');
            diagnosticResult.textContent = summary;
            if (toast) toast(summary, success ? 'success' : 'warning');
          } catch {
            readinessSnap = null;
            if (toast) toast(problem, 'error');
          } finally {
            checking = false;
            btnCheckReadiness.disabled = btnVerifyExisting.disabled = false;
            renderReadinessBox(readinessSnap);
            syncBtn();
          }
        };
        const btnCheckReadiness = el('button', {
          type: 'button', className: 'btn btn-outline btn-sm', onClick: () => diagnose(false)
        }, 'Check Readiness');
        const btnVerifyExisting = el('button', {
          type: 'button', className: 'btn btn-outline btn-sm', onClick: () => diagnose(true)
        }, 'Verify Existing Work — 0 credits');
        const diagnosticResult = el('p', { className: 'text-sm', role: 'status' });
        const consentInput = el('input', {
          type: 'checkbox',
          onChange: (e) => {
            consentBillable = !readinessBlocked() && Boolean(e.target.checked);
            syncBtn();
          }
        });
        const consentLabel = el('label', { className: 'checkbox-row' }, [
          consentInput,
          el('span', {
            className: 'text-sm',
            text: `I consent to authorizing exactly one potentially billable correction attempt (attempt ${preflight.nextAuthorizedAttempt}). Resume must be clicked separately.`
          })
        ]);

        const readinessBox = el('div', { className: 'detail-block' });
        const renderReadinessBox = (snap) => {
          const nodes = [el('div', { className: 'detail-label', text: 'Execution Readiness (Zero Credits)' })];
          if (!snap) {
            nodes.push(el('p', { className: 'text-sm text-secondary', text: 'Click Check Readiness to verify authentication, MCP, Windows protection, and credits.' }));
          } else {
            const rows = [
              `Account auth: ${snap.authenticationVerified ? 'Verified' : snap.authenticated ? 'Unverified' : 'Not verified'}`,
              `MCP available: ${snap.mcpConfigured && snap.mcpReachable ? 'Yes' : 'No'}`,
              `Windows protection (AppContainer): ${snap.sandboxAvailable ? 'Available' : 'Unavailable'}`,
              `Secure isolated coding: ${snap.providerExecutionSupported ? 'Ready' : 'Blocked'}`,
              `Verification-only recovery: ${snap.eligibleForVerificationOnly ? 'Eligible (0 dev credits)' : 'Check required'}`,
              `Estimated credits: ${snap.estimatedDevBridgeCredits ?? 0} (charged now: 0)`
            ];
            rows.forEach((line) => nodes.push(el('p', { className: 'text-sm', text: line })));
            if (Array.isArray(snap.blockingReasons) && snap.blockingReasons.length > 0) {
              nodes.push(
                el('p', {
                  className: 'text-sm text-error',
                  text: `Blocking: ${snap.blockingReasons.map((r) => `${r.code}: ${r.message}`).join(' | ')}`
                })
              );
            }
            if (Array.isArray(snap.recommendedActions) && snap.recommendedActions.length > 0) {
              nodes.push(
                el('p', {
                  className: 'text-sm text-secondary',
                  text: `Recommended: ${snap.recommendedActions[0]}`
                })
              );
            }
          }
          nodes.push(btnCheckReadiness);
          nodes.push(btnVerifyExisting, diagnosticResult);
          if (!blockedByScope && !readinessBlocked()) nodes.push(consentLabel);
          if (typeof readinessBox.appendChild === 'function') {
            while (readinessBox.firstChild) readinessBox.removeChild(readinessBox.firstChild);
            nodes.forEach((n) => readinessBox.appendChild(n));
          } else if (Array.isArray(readinessBox.children)) {
            readinessBox.children = nodes;
          }
        };
        renderReadinessBox(validSnapshot(readinessSnap) ? readinessSnap : null);

        const btnRerunPreflight = el(
          'button',
          {
            type: 'button',
            className: 'btn btn-outline btn-sm',
            onClick: async () => {
              const editedTargets = parseTargetsText(targetInput && targetInput.value);
              const nextPreflight = await DevBridge.TaskService.preflightTaskRecovery(taskId, {
                proposedTargetFiles: editedTargets
              });
              if (!nextPreflight || !nextPreflight.ok) {
                if (toast) toast((nextPreflight && nextPreflight.message) || 'Preflight failed for edited targets.', 'error');
                return;
              }
              currentPreflight = nextPreflight;
              renderModal(nextPreflight);
            }
          },
          'Re-run Preflight'
        );

        const bodyChildren = [
          el('p', {
            className: 'text-sm text-secondary',
            text: `Task ${taskId} · Status: ${preflight.currentStatus} · Attempt ${preflight.currentAttempt} · Brief rev ${preflight.briefRevision} (No charge, zero workers run during preflight.)`
          }),
          readinessBox,
          preflight.hasUnreviewedSavedReport
            ? el('div', { className: 'banner banner-warning', role: 'alert' }, [
                el('strong', { text: 'Saved unreviewed report found' }),
                el('p', {
                  className: 'text-sm',
                  text: 'A saved report is awaiting review. Reuse and review it first before authorizing any new billable attempt.'
                })
              ])
            : null,
          latestRev
            ? el('div', { className: 'detail-block' }, [
                el('div', { className: 'detail-label', text: `Latest Review (${latestRev.review_decision || 'REVIEWED'})` }),
                el('p', { className: 'text-sm', text: latestRev.review_summary || 'No summary.' })
              ])
            : null,
          latestRep
            ? el('div', { className: 'detail-block' }, [
                el('div', { className: 'detail-label', text: `Saved Report (Attempt ${latestRep.attempt_number || 1})` }),
                el('p', { className: 'text-sm', text: latestRep.test_results || latestRep.implementation_summary || 'Recorded.' })
              ])
            : null,
          el('div', { className: 'detail-block' }, [
            el('div', { className: 'detail-label', text: 'Expected vs Actual Target Paths' }),
            el('p', { className: 'text-sm', text: `Current target_files: ${curTargets.join(', ') || '(none)'}` }),
            actualPaths.length
              ? el('p', { className: 'text-sm', text: `Detected workspace paths: ${actualPaths.join(', ')}` })
              : null,
            preflight.targetReconciliationRequired
              ? el('p', {
                  className: 'text-sm',
                  text: `Proposed reconciled targets: ${propTargets.join(', ')} (${preflight.devbridgeFilesTag || ''})`
                })
              : null,
            el('div', { className: 'stack-xs' }, [
              el('label', { className: 'detail-label', text: 'Editable target_files (one per line or comma-separated)' }),
              targetInput,
              btnRerunPreflight
            ])
          ]),
          unresolvedLayout
            ? el('div', { className: 'banner banner-error', role: 'alert' }, [
                el('strong', { text: 'Proposed Target Layout Unresolved' }),
                el('p', { className: 'text-sm', text: preflight.layoutCheck.reason || 'Proposed targets do not match runnable implementation.' })
              ])
            : null,
          cmdBad
            ? el('div', { className: 'banner banner-error', role: 'alert' }, [
                el('strong', { text: 'Task Prompt Exceeds Windows Command-Line Limit' }),
                el('p', { className: 'text-sm', text: preflight.commandBudget.reason })
              ])
            : null,
          missingReqs.length > 0
            ? el('div', { className: 'banner banner-error', role: 'alert' }, [
                el('strong', { text: 'Missing Canonical Brief Context' }),
                el('p', { className: 'text-sm', text: `Missing requirement IDs: ${missingReqs.slice(0, 10).join(', ')}` })
              ])
            : null,
          unsupportedChecks.length > 0
            ? el('div', { className: 'banner banner-error', role: 'alert' }, [
                el('strong', { text: `Unverifiable Mandatory Check(s) (${unsupportedChecks.length})` }),
                el('p', {
                  className: 'text-sm',
                  text: 'Billable recovery is blocked because no independent verification mechanism exists for these mandatory requirement(s). Saved reports and diagnostics remain accessible at zero cost.'
                }),
                el(
                  'ul',
                  { className: 'stack-xs' },
                  unsupportedChecks.map((u) =>
                    el('li', {
                      className: 'text-sm',
                      text: `[${u.requirementId}] ${u.sourceText} — ${u.reason}`
                    })
                  )
                )
              ])
            : null,
          preflight.briefReconciliation && Array.isArray(preflight.briefReconciliation.mappings)
            ? el('div', { className: 'detail-block stack-xs' }, [
                el('div', {
                  className: 'detail-label',
                  text: `Brief Reconciliation Preview (Read-Only · ${preflight.briefReconciliation.safeToApply ? 'Ready for explicit approval' : 'Manual review required'})`
                }),
                el('p', {
                  className: 'text-sm',
                  text: 'Original requirement bindings are preserved. No records, retries, or credits are changed during preflight.'
                }),
                el(
                  'ul',
                  { className: 'stack-xs', style: 'max-height:220px;overflow-y:auto;' },
                  preflight.briefReconciliation.mappings.map((m) =>
                    el('li', {
                      className: 'text-sm',
                      text:
                        m.status === 'remapped-by-text'
                          ? `[MAP] ${m.legacyId} -> ${m.currentId} (${m.sourceText})`
                          : m.status === 'heading-reclassified'
                            ? `[HEADING] ${m.legacyId} reclassified as section metadata (${m.sourceText})`
                            : m.status === 'ambiguous-match'
                              ? `[AMBIGUOUS] ${m.legacyId} matched multiple candidates (${(m.candidateCurrentIds || []).join(', ')})`
                              : m.status === 'missing-in-current'
                                ? `[UNRESOLVED] ${m.legacyId} missing in current brief (${m.sourceText})`
                                : `[OK] ${m.legacyId} unchanged`
                    })
                  )
                ),
                el('div', { className: 'row' }, [
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: async () => {
                        const token =
                          (DevBridge.State.get().auth && DevBridge.State.get().auth.accessToken) ||
                          (typeof DevBridge.AuthService?.getSession === 'function' && (await DevBridge.AuthService.getSession())?.accessToken) ||
                          '';
                        if (DevBridge.BackendService && typeof DevBridge.BackendService.briefReconcilePreview === 'function') {
                          const prev = await DevBridge.BackendService.briefReconcilePreview(token, { projectId: preflight.projectId }).catch(() => null);
                          if (prev && prev.ok && prev.body && prev.body.reconciliation) {
                            renderModal({ ...preflight, briefReconciliation: prev.body.reconciliation });
                            return;
                          }
                        }
                        const refreshed = await DevBridge.TaskService.preflightTaskRecovery(taskId);
                        if (refreshed && refreshed.ok) renderModal(refreshed);
                      }
                    },
                    'Preview Changes'
                  ),
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-secondary btn-sm',
                      disabled: !preflight.briefReconciliation.safeToApply,
                      onClick: async () => {
                        const svc = DevBridge.BackendService;
                        if (!svc || typeof svc.briefReconcileApply !== 'function') {
                          if (toast) toast('Backend service unavailable for brief reconciliation.', 'error');
                          return;
                        }
                        const authState = DevBridge.State.get().auth || {};
                        const token =
                          authState.accessToken ||
                          (typeof DevBridge.AuthService?.getSession === 'function' && (await DevBridge.AuthService.getSession())?.accessToken) ||
                          '';
                        const idemKey = `reconcile:${preflight.projectId}:r${preflight.briefRevision || 1}:${(preflight.briefReconciliation.briefHash || '').slice(0, 12)}:${reconcileApprovalNonce}`;
                        let applyRes;
                        try {
                          applyRes = await svc.briefReconcileApply(token, {
                            projectId: preflight.projectId,
                            expectedBriefRevision: preflight.briefRevision || 1,
                            briefHash: preflight.briefReconciliation.briefHash,
                            idempotencyKey: idemKey,
                            approvedByUser: true
                          });
                        } catch (err) {
                          if (toast) toast(err instanceof Error ? err.message : 'Brief reconciliation failed.', 'error');
                          return;
                        }
                        if (!applyRes || applyRes.ok === false || (applyRes.body && applyRes.body.ok === false)) {
                          const code = (applyRes && applyRes.body && applyRes.body.code) || '';
                          const isPending =
                            code === 'RECONCILIATION_CONFIRMATION_PENDING' ||
                            Boolean(applyRes && applyRes.body && applyRes.body.confirmationPending);
                          const msg = isPending
                            ? 'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.'
                            : (applyRes && applyRes.body && applyRes.body.message) || (applyRes && applyRes.message) || 'Brief reconciliation rejected by backend.';
                          if (toast) toast(msg, isPending ? 'warning' : 'error');
                          return;
                        }
                        if (!applyRes.body || applyRes.body.confirmed !== true) {
                          if (toast) {
                            toast(
                              'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.',
                              'warning'
                            );
                          }
                          return;
                        }
                        const confirmedRev = applyRes && applyRes.body && applyRes.body.briefRevision;
                        if (toast) {
                          toast(
                            `Brief reconciliation applied atomically${confirmedRev ? ` (revision ${confirmedRev})` : ''}. Review preflight before resuming.`,
                            'success'
                          );
                        }
                        const refreshed = await DevBridge.TaskService.preflightTaskRecovery(taskId);
                        if (refreshed && refreshed.ok) renderModal(refreshed);
                      }
                    },
                    'Approve Changes'
                  ),
                  el(
                    'button',
                    {
                      type: 'button',
                      className: 'btn btn-outline btn-sm',
                      onClick: closeModal
                    },
                    'Cancel'
                  )
                ])
              ])
            : null,
          preflight.targetReconciliationRequired
            ? el('label', { className: 'checkbox-row' }, [
                el('input', {
                  type: 'checkbox',
                  onChange: (e) => {
                    approveReconcile = Boolean(e.target.checked);
                    syncBtn();
                  }
                }),
                el('span', { className: 'text-sm', text: 'Approve updating task target_files and [devbridge:files=...] tag to the reconciled paths above.' })
              ])
            : null,
        ].filter(Boolean);

        openModal({
          title: `Recovery Preflight — ${taskId}`,
          body: el('div', { className: 'stack-sm' }, bodyChildren),
          footerButtons: [
            el('button', { type: 'button', className: 'btn btn-outline', onClick: closeModal }, 'Cancel'),
            btnAuthorize
          ]
        });
      };

      renderModal(currentPreflight);
      return { ok: true, preflight: currentPreflight };
    },

    async retryFailedTask(taskId) {
      const now = new Date().toISOString();
      if (isSignedIn()) {
        const s = DevBridge.State.get();
        const existing = s.tasks.find((t) => t.id === taskId);
        const attemptNumber = Number(existing && (existing.attemptNumber ?? existing.attempt_number ?? 0));
        if (existing && attemptNumber >= 2) {
          return {
            ok: false,
            code: 'RECOVERY_AUTHORIZATION_REQUIRED',
            message:
              'Correction limit reached (2 attempts). Run preflightTaskRecovery and explicitly authorize one recovery attempt before resuming; setting READY alone does not authorize a new billable attempt.'
          };
        }
        const res = await this.updateTaskStatus(taskId, 'Ready');
        if (!res.ok) return res;
        await DevBridge.State.update((draft) => {
          const task = draft.tasks.find((t) => t.id === taskId);
          if (task) {
            task.testResult = 'Queued for retry in Supabase.';
          }
          draft.activities.unshift({
            id: `ACT-${Date.now()}`,
            projectId: task ? task.projectId : null,
            category: 'Task Retry',
            tone: 'info',
            actor: 'User',
            message: `Marked ${taskId} as Ready for retry.`,
            timestamp: now
          });
        });
        return { ok: true };
      }

      await DevBridge.State.update((draft) => {
        const task = draft.tasks.find((t) => t.id === taskId);
        if (!task) return;
        task.status = 'Ready';
        task.testResult = 'Queued for retry in Phase 1 UI preview (requires Phase 2 AI bridge to execute).';
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: task.projectId,
          category: 'Task Retry',
          tone: 'info',
          actor: 'User (Demo)',
          message: `Marked ${task.id} ("${task.title}") as Ready for retry (demo UI state).`,
          timestamp: now
        });
      });
      return { ok: true };
    }
  };
})(window);
