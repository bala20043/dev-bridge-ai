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

      // Signed-in recovery uses the paired local bridge preflight for authoritative DB + workspace checks.
      if (isSignedIn() && !(options && options.localOnly)) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          return { ok: false, code: session.code || 'SESSION_EXPIRED', message: 'Please sign in again before running recovery preflight.' };
        }
        const pairing =
          DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getActivePairing === 'function'
            ? DevBridge.ConnectionService.getActivePairing()
            : null;
        if (!pairing || !pairing.pairingToken || (pairing.userId && pairing.userId !== session.userId)) {
          return {
            ok: false,
            code: 'BRIDGE_PAIRING_REQUIRED',
            message: 'Pair with the DevBridge Local Bridge for the signed-in account before running recovery preflight.'
          };
        }
        const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
        const nonce = `rec-pre-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        try {
          const res = await global.fetch(`${bridgeUrl}/v1/task/recovery/preflight`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${session.accessToken}`,
              'X-DevBridge-Pairing': pairing.pairingToken,
              'X-DevBridge-Nonce': nonce,
              'X-DevBridge-Timestamp': String(Date.now()),
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              userId: session.userId,
              projectId: task.projectId,
              taskId: task.id,
              workspacePath:
                (options && options.workspacePath) ||
                (parentProject &&
                  (parentProject.workspacePath || parentProject.folderRef || parentProject.approvedWorkspaceRef)) ||
                undefined,
              proposedTargetFiles: options && Array.isArray(options.proposedTargetFiles) ? options.proposedTargetFiles : undefined
            })
          });
          const data = await res.json().catch(() => ({}));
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
            code: 'NETWORK_ERROR',
            message: err instanceof Error ? err.message : 'Network error calling local bridge recovery preflight.'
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

      const pairing =
        DevBridge.ConnectionService && typeof DevBridge.ConnectionService.getActivePairing === 'function'
          ? DevBridge.ConnectionService.getActivePairing()
          : null;
      if (!pairing || !pairing.pairingToken || (pairing.userId && pairing.userId !== session.userId)) {
        return {
          ok: false,
          code: 'BRIDGE_PAIRING_REQUIRED',
          message: 'Pair with the DevBridge Local Bridge for the signed-in account before authorizing recovery.'
        };
      }
      const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
      // Each fresh explicit user confirmation uses a fresh consent key; callers pass options.idempotencyKey
      // only for retrying/deduplicating that exact confirmation request.
      const idemKey =
        (options && typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()) ||
        this._mintRecoveryConsentKey(preflight);
      const nonce = `rec-auth-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      let res;
      let data = {};
      try {
        res = await global.fetch(`${bridgeUrl}/v1/task/recovery/authorize`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            'X-DevBridge-Pairing': pairing.pairingToken,
            'X-DevBridge-Nonce': nonce,
            'X-DevBridge-Timestamp': String(Date.now()),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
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
          })
        });
        data = await res.json().catch(() => ({}));
      } catch (err) {
        return {
          ok: false,
          code: 'NETWORK_ERROR',
          message: err instanceof Error ? err.message : 'Network error authorizing recovery via local bridge.'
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
        const blockedByPreflight =
          preflight.hasUnreviewedSavedReport || cmdBad || missingReqs.length > 0 || unresolvedLayout;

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
              btnAuthorize.disabled = true;
              const authRes = await DevBridge.TaskService.authorizeTaskRecovery(taskId, {
                preflight,
                approveTargetReconciliation: approveReconcile,
                userConfirmedBillableAttempt: consentBillable,
                idempotencyKey: consentSessionKey,
                reason: 'User-confirmed recovery attempt after preflight review'
              });
              if (!authRes || !authRes.ok) {
                if (
                  authRes &&
                  /RECOVERY_GRANT_(?:EXPIRED|CANCELLED)/i.test(String(authRes.message || authRes.code || ''))
                ) {
                  consentSessionKey = DevBridge.TaskService._mintRecoveryConsentKey(preflight);
                }
                btnAuthorize.disabled = false;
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
            blockedByPreflight ||
            !consentBillable ||
            (Boolean(preflight.targetReconciliationRequired) && !approveReconcile);
        };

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
          !blockedByPreflight
            ? el('label', { className: 'checkbox-row' }, [
                el('input', {
                  type: 'checkbox',
                  onChange: (e) => {
                    consentBillable = Boolean(e.target.checked);
                    syncBtn();
                  }
                }),
                el('span', {
                  className: 'text-sm',
                  text: `I consent to authorizing exactly one potentially billable correction attempt (attempt ${preflight.nextAuthorizedAttempt}). Resume must be clicked separately.`
                })
              ])
            : null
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
