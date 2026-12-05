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

  function mapDbTaskStatusToUi(status) {
    switch (String(status || '').toUpperCase()) {
      case 'READY':
      case 'CREATED':
        return 'Ready';
      case 'CLAIMED':
      case 'IN_PROGRESS':
        return 'Running';
      case 'TESTING':
        return 'Testing';
      case 'WAITING_FOR_REVIEW':
        return 'Waiting for Review';
      case 'COMPLETED':
        return 'Completed';
      case 'BLOCKED':
        return 'Blocked';
      case 'FAILED':
        return 'Failed';
      case 'CANCELLED':
        return 'Cancelled';
      default:
        return 'Ready';
    }
  }

  function deriveProjectStageIndex(dbStatus, pPlans, pTasks, pReports, pReviews) {
    const allCompleted = pTasks.length > 0 && pTasks.every((t) => t.dbStatus === 'COMPLETED');
    if (String(dbStatus || '').toUpperCase() === 'COMPLETED' || allCompleted) {
      return 5;
    }
    if (pTasks.some((t) => t.dbStatus === 'WAITING_FOR_REVIEW') || pReviews.length > 0) {
      return 4;
    }
    if (pTasks.some((t) => t.dbStatus === 'TESTING') || pReports.length > 0) {
      return 3;
    }
    if (pTasks.some((t) => ['CLAIMED', 'IN_PROGRESS', 'FAILED', 'BLOCKED'].includes(t.dbStatus))) {
      return 2;
    }
    if (pTasks.length > 0 || pPlans.length > 0) {
      return 1;
    }
    return 0;
  }

  function parseTargetDurationMinutes(label) {
    const m = String(label || '').match(/(\d+)\s*min/i);
    if (m) return Math.max(0, Number(m[1]));
    const h = String(label || '').match(/(\d+)\s*hour/i);
    if (h) return Math.max(0, Number(h[1]) * 60);
    return 0;
  }

  function mapDbProjectStatusToUi(status) {
    switch (String(status || '').toUpperCase()) {
      case 'RUNNING':
        return 'In Progress';
      case 'PAUSED':
        return 'Paused';
      case 'COMPLETED':
        return 'Completed';
      case 'ARCHIVED':
        return 'Archived';
      case 'CANCELLED':
        return 'Cancelled';
      default:
        return 'Active (Cloud Synced)';
    }
  }

  function computeEffectiveElapsedSeconds(p) {
    const base = Number(p.elapsed_seconds || 0);
    if (String(p.status || '').toUpperCase() === 'RUNNING' && p.last_started_at) {
      const startedMs = Date.parse(p.last_started_at);
      if (Number.isFinite(startedMs)) {
        return base + Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
      }
    }
    return base;
  }

  async function supabaseRequest(path, accessToken, options) {
    const cfg = getSupabaseConfig();
    if (!cfg || !cfg.URL || !cfg.PUBLISHABLE_KEY) {
      return { ok: false, status: 500, data: { message: 'Supabase configuration missing.' } };
    }
    const headers = {
      apikey: cfg.PUBLISHABLE_KEY,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    };
    if (options && options.prefer) {
      headers.Prefer = options.prefer;
    }
    const res = await global.fetch(`${cfg.URL}${path}`, {
      method: (options && options.method) || 'GET',
      headers,
      body: options && options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { message: text };
    }
    return { ok: res.ok, status: res.status, data };
  }

  DevBridge.ProjectService = {
    checkCreationEligibility() {
      const s = DevBridge.State.get();
      const remainingTokens = Math.max(0, (s.tokens.allocated || 0) - (s.tokens.used || 0));
      if (remainingTokens <= 0) {
        return { allowed: false, reason: 'TOKEN_LIMIT_REACHED' };
      }
      const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;
      if (s.plan === 'free' && s.lifetimeProjectsCreated >= planCfg.projectsLimit) {
        return { allowed: false, reason: 'FREE_PROJECT_LIMIT_REACHED' };
      }
      if (s.plan === 'premium' && (s.monthlyProjectsCreated || 0) >= planCfg.projectsLimit) {
        return { allowed: false, reason: 'MONTHLY_PROJECT_LIMIT_REACHED' };
      }
      return { allowed: true, reason: null };
    },

    async syncFromSupabase() {
      if (!isSignedIn()) {
        return { ok: false, code: 'NOT_SIGNED_IN' };
      }
      const myGen =
        DevBridge.State && typeof DevBridge.State.getAuthGeneration === 'function'
          ? DevBridge.State.getAuthGeneration()
          : 0;
      const preAuth = DevBridge.State.get().auth;
      const expectedUid = preAuth && ((preAuth.user && preAuth.user.id) || preAuth.userId);
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED' };
      }
      const activeUid = session.userId || expectedUid;
      const nowIso = new Date().toISOString();
      const isSameAccountSession = () => {
        const cur = DevBridge.State.get();
        const curGen =
          DevBridge.State && typeof DevBridge.State.getAuthGeneration === 'function'
            ? DevBridge.State.getAuthGeneration()
            : myGen;
        const curUid = cur && cur.auth && ((cur.auth.user && cur.auth.user.id) || cur.auth.userId);
        return cur && cur.auth && cur.auth.status === 'signed_in' && curUid === activeUid && curGen === myGen;
      };
      const markStale = async (message) => {
        if (!isSameAccountSession()) return;
        await DevBridge.State.update((draft) => {
          const prevSuccess = draft.syncStatus && draft.syncStatus.lastSuccessAt ? draft.syncStatus.lastSuccessAt : null;
          draft.syncStatus = {
            stale: true,
            lastError: message || 'Cloud refresh failed',
            lastAttemptAt: nowIso,
            lastSuccessAt: prevSuccess
          };
        });
      };

      const uid = encodeURIComponent(session.userId);
      let projRes, taskRes, repRes, revRes, planRes, eventRes, apRes, ledgerRes;
      try {
        [projRes, taskRes, repRes, revRes, planRes, eventRes, apRes, ledgerRes] = await Promise.all([
          supabaseRequest(`/rest/v1/projects?owner_id=eq.${uid}&order=created_at.desc`, session.accessToken),
          supabaseRequest(`/rest/v1/tasks?owner_id=eq.${uid}&order=created_at.desc`, session.accessToken),
          supabaseRequest(`/rest/v1/reports?owner_id=eq.${uid}&order=submitted_at.desc`, session.accessToken),
          supabaseRequest(`/rest/v1/reviews?owner_id=eq.${uid}&order=created_at.desc`, session.accessToken),
          supabaseRequest(`/rest/v1/plans?owner_id=eq.${uid}&order=created_at.desc`, session.accessToken),
          supabaseRequest(`/rest/v1/communication_events?owner_id=eq.${uid}&order=created_at.desc&limit=50`, session.accessToken),
          supabaseRequest(`/rest/v1/approval_requests?owner_id=eq.${uid}&order=created_at.desc`, session.accessToken),
          supabaseRequest(`/rest/v1/token_ledger?user_id=eq.${uid}&select=project_id,delta_tokens`, session.accessToken)
        ]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Network error refreshing Supabase state';
        await markStale(msg);
        return { ok: false, stale: true, code: 'PROJECT_SYNC_FAILED', message: msg };
      }

      if (!isSameAccountSession()) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE' };
      }

      if (!projRes.ok || !Array.isArray(projRes.data)) {
        const msg = (projRes.data && projRes.data.message) || 'Could not load projects from Supabase.';
        await markStale(msg);
        return { ok: false, stale: true, code: 'PROJECT_SYNC_FAILED', message: msg };
      }

      const rawTasks = Array.isArray(taskRes.data) ? taskRes.data : [];
      const rawReports = Array.isArray(repRes.data) ? repRes.data : [];
      const rawReviews = Array.isArray(revRes.data) ? revRes.data : [];
      const rawPlans = Array.isArray(planRes.data) ? planRes.data : [];
      const rawEvents = Array.isArray(eventRes.data) ? eventRes.data : [];
      const rawApprovals = Array.isArray(apRes.data) ? apRes.data : [];
      const rawLedger = Array.isArray(ledgerRes.data) ? ledgerRes.data : [];

      const creditsByProject = {};
      for (const row of rawLedger) {
        if (!row || !row.project_id) continue;
        const delta = Number(row.delta_tokens || 0);
        if (delta < 0) {
          creditsByProject[row.project_id] = (creditsByProject[row.project_id] || 0) + Math.abs(delta);
        }
      }

      const uiReports = rawReports.map((r) => {
        const matchedTask = rawTasks.find((t) => t.id === r.task_id);
        return {
          id: r.id,
          reportKey: r.report_key,
          projectId: r.project_id,
          taskId: r.task_id,
          title: matchedTask ? `${matchedTask.title} (Attempt ${Number(r.attempt_number || 1)})` : `Execution Report ${r.report_key || r.id}`,
          attemptNumber: Number(r.attempt_number || 1),
          summary: r.implementation_summary || 'Implementation report recorded.',
          modifiedFiles: Array.isArray(r.modified_files) ? r.modified_files : [],
          commandsExecuted: Array.isArray(r.commands_executed) ? r.commands_executed : [],
          testResults: r.test_results || '',
          testEvidence: r.test_results || 'Not reported yet',
          passedTests: Number(r.passed_tests || 0),
          failedTests: Number(r.failed_tests || 0),
          completionStatus: r.completion_status,
          knownIssues: [],
          nextSteps: [],
          submittedAt: r.submitted_at,
          createdAt: r.submitted_at
        };
      });

      const uiTasks = rawTasks.map((t) => {
        const latestRep = uiReports.find((r) => r.taskId === t.id) || null;
        const latestRev = rawReviews.find((rv) => rv.task_id === t.id) || null;
        const testSummary = latestRep
          ? `${latestRep.passedTests} passed, ${latestRep.failedTests} failed${latestRep.testResults ? ` — ${latestRep.testResults}` : ''}`
          : 'Not reported yet';
        const depList = [];
        if (Array.isArray(t.depends_on)) {
          depList.push(...t.depends_on.map((d) => String(d).trim()).filter(Boolean));
        }
        if (Array.isArray(t.acceptance_criteria)) {
          for (const entry of t.acceptance_criteria) {
            const m = /^\[devbridge:deps=([^\]]+)\]$/i.exec(String(entry || '').trim());
            if (m) {
              depList.push(...m[1].split(',').map((d) => d.trim()).filter(Boolean));
            }
          }
        }
        return {
          id: t.id,
          taskKey: t.task_key,
          projectId: t.project_id,
          title: t.title,
          description: t.instructions || '',
          dependencies: depList.length ? Array.from(new Set(depList)).join(', ') : '',
          status: mapDbTaskStatusToUi(t.status),
          dbStatus: t.status,
          version: Number(t.version || 1),
          priority: t.priority || 'MEDIUM',
          assignedAi: t.assigned_role === 'antigravity' ? 'Google Antigravity' : 'ChatGPT',
          attemptNumber: Number(t.attempt_number || 0),
          testResult: testSummary,
          reviewDecision: latestRev ? latestRev.review_decision : null,
          reviewSummary: latestRev ? latestRev.review_summary : null,
          completedAt: t.status === 'COMPLETED' ? t.updated_at : null,
          createdAt: t.created_at,
          updatedAt: t.updated_at
        };
      });

      const memoryByProject = {};
      const uiProjects = projRes.data.map((p) => {
        const pTasks = uiTasks.filter((t) => t.projectId === p.id);
        const pReports = uiReports.filter((r) => r.projectId === p.id);
        const pReviews = rawReviews.filter((rv) => rv.project_id === p.id);
        const pPlans = rawPlans.filter((pl) => pl.project_id === p.id);
        const completed = pTasks.filter((t) => t.status === 'Completed').length;
        const activeWorkersCount = pTasks.filter((t) =>
          ['CLAIMED', 'IN_PROGRESS', 'TESTING'].includes(String(t.dbStatus || ''))
        ).length;
        const progress = pTasks.length ? Math.round((completed / pTasks.length) * 100) : 0;
        const reqList = Array.isArray(p.requirements) ? p.requirements : [];
        const effectiveSeconds = computeEffectiveElapsedSeconds(p);
        const targetMins = Number(p.target_duration_minutes || 0);
        const pEvents = rawEvents.filter((ev) => ev.project_id === p.id);
        const latestErrEv = pEvents.find((ev) =>
          /EXECUTION_BLOCKED|WORKER_FAILED|BUDGET_AUTO_PAUSE/i.test(String(ev.event_type || ''))
        );
        const latestRecoveryEv = pEvents.find((ev) =>
          /PROJECT_COMPLETED|FINAL_DELIVERY_REPORT|REVIEW_SUBMITTED|PROJECT_RESUME|PROJECT_START/i.test(String(ev.event_type || ''))
        );
        const errMoreRecent =
          Boolean(latestErrEv) &&
          (!latestRecoveryEv ||
            Date.parse(String(latestErrEv.created_at || 0)) >=
              Date.parse(String(latestRecoveryEv.created_at || 0)));
        const hasFailedOrBlockedTask = pTasks.some((t) => ['Failed', 'Blocked'].includes(t.status));
        const lastBlockingError =
          p.status !== 'COMPLETED' && (p.status === 'PAUSED' || hasFailedOrBlockedTask) && errMoreRecent
            ? latestErrEv.summary || (latestErrEv.metadata && latestErrEv.metadata.errorMessage) || null
            : null;
        const deliveryEv = pEvents.find((ev) => String(ev.event_type || '') === 'FINAL_DELIVERY_REPORT');
        const deliveryReport = deliveryEv && deliveryEv.metadata && typeof deliveryEv.metadata === 'object'
          ? deliveryEv.metadata
          : null;
        const milestones = {
          planReady: pPlans.length > 0 || pTasks.length > 0,
          codeExecuted: pTasks.some((t) => Number(t.attemptNumber || 0) > 0) || pReports.length > 0,
          testsReported: pReports.some((r) => (r.passedTests + r.failedTests) > 0),
          reviewAccepted: pReviews.some((rv) => rv.review_decision === 'ACCEPTED'),
          deliveryComplete: p.status === 'COMPLETED' && pTasks.length > 0 && completed === pTasks.length
        };

        const latestPlan = pPlans[0] || null;
        const latestReport = pReports[0] || null;
        const latestReview = pReviews[0] || null;
        memoryByProject[p.id] = {
          originalRequirements: `${p.description || ''}${reqList.length ? `\n\nRequired features: ${reqList.join(', ')}` : ''}`.trim() || 'No requirements stored.',
          architectureDecisions: latestPlan ? `${latestPlan.title}: ${latestPlan.summary || ''}` : 'Awaiting Codex planner.',
          selectedTechnologies: 'Detected via local workspace inspection',
          completedWork: completed
            ? pTasks.filter((t) => t.status === 'Completed').map((t) => t.title).join(', ')
            : 'No completed tasks yet.',
          pendingWork: pTasks.filter((t) => t.status !== 'Completed' && t.status !== 'Cancelled').length
            ? pTasks.filter((t) => t.status !== 'Completed' && t.status !== 'Cancelled').map((t) => `${t.title} (${t.status})`).join(', ')
            : pTasks.length
              ? 'All tasks completed.'
              : 'Planning pending.',
          importantDecisions: `Workspace: ${p.approved_workspace_ref || 'Not set'} · Target: ${targetMins > 0 ? `${targetMins} min` : 'Let AI recommend'}`,
          knownProblems: lastBlockingError || (hasFailedOrBlockedTask ? 'Blocked/Failed task requires attention.' : 'None.'),
          testingSummaries: latestReport
            ? `${latestReport.passedTests} passed, ${latestReport.failedTests} failed — ${latestReport.testEvidence}`
            : 'Not reported yet.',
          previousReviewSummaries: latestReview
            ? `${latestReview.review_decision}: ${latestReview.review_summary || ''}`
            : 'No reviews yet.'
        };

        return {
          id: p.id,
          projectKey: p.project_key,
          name: p.name,
          folderRef: p.approved_workspace_ref || '',
          description: p.description || '',
          features: reqList.join(', '),
          projectType: 'Connected Supabase Project',
          languages: 'Detected by MCP',
          targetDuration: targetMins > 0 ? `${targetMins} minutes` : 'Let AI recommend',
          targetDurationMinutes: targetMins,
          instructions: '',
          status: mapDbProjectStatusToUi(p.status),
          dbStatus: p.status,
          version: Number(p.version || 1),
          progress,
          completedTasks: completed,
          totalTasks: pTasks.length,
          activeWorkersCount,
          milestones,
          deliveryReport,
          elapsedMinutes: Math.floor(effectiveSeconds / 60),
          elapsedSeconds: effectiveSeconds,
          lastStartedAt: p.last_started_at || null,
          budgetExceededAt: p.budget_exceeded_at || null,
          tokensUsed: Number(creditsByProject[p.id] || 0),
          currentStageIndex: deriveProjectStageIndex(p.status, pPlans, pTasks, pReports, pReviews),
          lastBlockingError,
          createdAt: p.created_at,
          updatedAt: p.updated_at,
          archived: p.status === 'ARCHIVED'
        };
      });

      const uiActivities = rawEvents.map((ev) => ({
        id: ev.id,
        projectId: ev.project_id,
        category: ev.event_type || 'Sync Event',
        tone: /BUDGET|ERROR|FAIL/i.test(String(ev.event_type || '')) ? 'warning' : 'info',
        actor: ev.actor_role || 'system',
        message: ev.summary || '',
        metadata: ev.metadata || {},
        timestamp: ev.created_at
      }));

      const uiApprovals = rawApprovals.map((ap) => {
        const proj = uiProjects.find((p) => p.id === ap.project_id);
        return {
          id: ap.id,
          projectId: ap.project_id,
          projectName: proj ? proj.name : ap.project_id,
          taskId: ap.task_id,
          attemptNumber: Number(ap.attempt_number || 0),
          actionType: ap.action_type,
          actionDigest: ap.action_digest,
          operation: ap.operation_label,
          riskLevel: ap.risk_level || 'Medium',
          requestingAi: 'Google Antigravity',
          affectedResource: ap.affected_resource || '',
          reason: ap.reason || '',
          consequences: `Bound to task ${ap.task_id} (attempt #${ap.attempt_number}).`,
          status:
            ap.status === 'APPROVED'
              ? 'Approved'
              : ap.status === 'REJECTED'
                ? 'Rejected'
                : ap.status === 'PENDING'
                  ? 'Pending'
                  : ap.status,
          requestedAt: ap.created_at,
          decidedAt: ap.decided_at || null,
          decisionNote: ap.decision_note || ''
        };
      });

      if (!isSameAccountSession()) {
        return { ok: false, code: 'STALE_ACCOUNT_RESPONSE' };
      }

      await DevBridge.State.update((draft) => {
        draft.projects = uiProjects;
        draft.tasks = uiTasks;
        draft.reports = uiReports;
        draft.activities = uiActivities;
        draft.approvals = uiApprovals;
        draft.memoryByProject = Object.assign({}, draft.memoryByProject || {}, memoryByProject);
        draft.syncStatus = {
          stale: false,
          lastError: null,
          lastAttemptAt: nowIso,
          lastSuccessAt: nowIso
        };
        if (!draft.activeProjectId || !uiProjects.some((p) => p.id === draft.activeProjectId)) {
          draft.activeProjectId = uiProjects[0] ? uiProjects[0].id : null;
        }
      });

      return { ok: true, projects: uiProjects.length, tasks: uiTasks.length, reports: uiReports.length };
    },

    async createProject(details) {
      const eligibility = this.checkCreationEligibility();
      if (!eligibility.allowed) {
        return { ok: false, reason: eligibility.reason };
      }

      const folderRef = String(details.folderRef || '').trim();
      if (folderRef.includes('..') || folderRef.length < 2) {
        return { ok: false, reason: 'INVALID_WORKSPACE_REF', message: 'Workspace path must be valid and cannot contain "..".' };
      }

      const now = new Date().toISOString();
      const durationLabel =
        details.targetDuration === 'Custom duration'
          ? `${details.customDuration} minutes (Custom target)`
          : details.targetDuration || 'Let AI recommend';

      if (isSignedIn()) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          return { ok: false, reason: session.code || 'SESSION_EXPIRED' };
        }

        let validatedFolder = folderRef;
        if (
          DevBridge.ConnectionService &&
          typeof DevBridge.ConnectionService.validateWorkspaceFolder === 'function'
        ) {
          const valRes = await DevBridge.ConnectionService.validateWorkspaceFolder(folderRef, {
            createIfMissing: Boolean(details.createFolderIfMissing),
            approvedByUser: details.folderApproved !== false
          });
          if (!valRes.ok) {
            return {
              ok: false,
              reason: valRes.code || 'INVALID_WORKSPACE_REF',
              message: valRes.message || 'Invalid local workspace folder.'
            };
          }
          if (valRes.canonicalPath) {
            validatedFolder = valRes.canonicalPath;
          }
        }

        const projectKey = `PRJ-${Date.now().toString(36).toUpperCase()}`;
        const reqs = String(details.features || '')
          .split(/[\n,;]+/)
          .map((item) => item.trim())
          .filter(Boolean);

        const rpcRes = await supabaseRequest('/rest/v1/rpc/create_project_safe', session.accessToken, {
          method: 'POST',
          body: {
            p_project_key: projectKey,
            p_name: details.name.trim(),
            p_description: details.description.trim(),
            p_requirements: reqs,
            p_approved_workspace_ref: validatedFolder
          }
        });
        if (!rpcRes.ok || !rpcRes.data || !rpcRes.data.id) {
          const msg = (rpcRes.data && rpcRes.data.message) || 'Project creation failed.';
          const reason = /FREE_LIFETIME_PROJECT_LIMIT_REACHED/i.test(msg)
            ? 'FREE_PROJECT_LIMIT_REACHED'
            : /PREMIUM_PROJECT_LIMIT_REACHED/i.test(msg)
              ? 'MONTHLY_PROJECT_LIMIT_REACHED'
              : 'PROJECT_CREATE_FAILED';
          return { ok: false, reason, message: msg };
        }

        const createdRow = rpcRes.data;
        const targetMinutes = parseTargetDurationMinutes(durationLabel);
        if (targetMinutes > 0) {
          await supabaseRequest(
            `/rest/v1/projects?id=eq.${encodeURIComponent(createdRow.id)}&owner_id=eq.${encodeURIComponent(session.userId)}`,
            session.accessToken,
            {
              method: 'PATCH',
              body: { target_duration_minutes: targetMinutes }
            }
          );
        }
        const planReqIdempotency = `plan-req:${createdRow.id}`;
        await supabaseRequest('/rest/v1/planning_requests?on_conflict=project_id,idempotency_key', session.accessToken, {
          method: 'POST',
          prefer: 'resolution=ignore-duplicates,return=representation',
          body: {
            project_id: createdRow.id,
            owner_id: session.userId,
            request_key: `REQ-${Date.now().toString(36).toUpperCase()}`,
            goal_summary: `${details.name.trim()}: ${details.description.trim()}`.slice(0, 500),
            status: 'PENDING',
            idempotency_key: planReqIdempotency
          }
        });

        const project = {
          id: createdRow.id,
          projectKey: createdRow.project_key,
          name: createdRow.name,
          folderRef: createdRow.approved_workspace_ref,
          description: createdRow.description || '',
          features: details.features.trim(),
          projectType: details.projectType,
          languages: (details.languages || '').trim() || 'Not specified (AI may suggest)',
          targetDuration: durationLabel,
          instructions: (details.instructions || '').trim() || 'None provided',
          status: 'Planning Queued (MCP)',
          version: Number(createdRow.version || 1),
          progress: 0,
          completedTasks: 0,
          totalTasks: 0,
          elapsedMinutes: 0,
          tokensUsed: 0,
          currentStageIndex: 0,
          createdAt: createdRow.created_at || now,
          updatedAt: createdRow.updated_at || now,
          archived: false
        };

        await DevBridge.State.update((draft) => {
          draft.projects.unshift(project);
          draft.activeProjectId = project.id;
          draft.lifetimeProjectsCreated += 1;
          draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
          draft.createDraft = null;
          draft.memoryByProject[project.id] = {
            originalRequirements: `${project.description}\n\nRequired features: ${project.features}`,
            architectureDecisions: 'Queued for local MCP ChatGPT planning.',
            selectedTechnologies: project.languages,
            completedWork: 'Project registered in Supabase and planning request queued.',
            pendingWork: 'Local MCP planner will generate plan and tasks.',
            importantDecisions: `Workspace: ${project.folderRef}.`,
            knownProblems: 'None.',
            testingSummaries: 'No tests executed yet.',
            previousReviewSummaries: 'No reviews yet.'
          };
          draft.activities.unshift({
            id: `ACT-${Date.now()}`,
            projectId: project.id,
            category: 'Project Creation',
            tone: 'info',
            actor: session.email || 'Owner',
            message: `Created "${project.name}" and queued MCP planning request.`,
            timestamp: now
          });
        });

        return { ok: true, project, planningQueued: true };
      }

      const id = `PRJ-${Date.now().toString(36).toUpperCase()}`;
      const project = {
        id,
        name: details.name.trim(),
        folderRef,
        description: details.description.trim(),
        features: details.features.trim(),
        projectType: details.projectType,
        languages: (details.languages || '').trim() || 'Not specified (AI may suggest)',
        targetDuration: durationLabel,
        instructions: (details.instructions || '').trim() || 'None provided',
        status: 'Ready to Start',
        progress: 0,
        completedTasks: 0,
        totalTasks: 0,
        elapsedMinutes: 0,
        tokensUsed: 0,
        currentStageIndex: 0,
        createdAt: now,
        updatedAt: now,
        archived: false
      };

      await DevBridge.State.update((draft) => {
        draft.projects.unshift(project);
        draft.activeProjectId = id;
        // Both lifetime and monthly creation counters are monotonic and never reset on delete/archive
        draft.lifetimeProjectsCreated += 1;
        draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
        draft.createDraft = null;
        draft.memoryByProject[id] = {
          originalRequirements: `${project.description}\n\nRequired features: ${project.features}`,
          architectureDecisions: 'Queued for Codex planning.',
          selectedTechnologies: project.languages,
          completedWork: 'Project specification created.',
          pendingWork: 'Start project to run Codex planning and Antigravity execution.',
          importantDecisions: `Project type: ${project.projectType}. Target duration (estimate only): ${project.targetDuration}.`,
          knownProblems: 'None.',
          testingSummaries: 'No tests executed yet.',
          previousReviewSummaries: 'No reviews yet.'
        };
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: id,
          category: 'Project Creation',
          tone: 'info',
          actor: 'User',
          message: `Created project "${project.name}".`,
          timestamp: now
        });
      });

      return { ok: true, project };
    },

    async importProject(data) {
      const eligibility = this.checkCreationEligibility();
      if (!eligibility.allowed) {
        return { ok: false, reason: eligibility.reason };
      }

      const now = new Date().toISOString();
      const id = `PRJ-${Date.now().toString(36).toUpperCase()}`;
      const project = {
        id,
        name: data.name.trim(),
        folderRef: data.folderRef.trim(),
        description: (data.description || 'Imported existing project reference for Phase 1 UI preview.').trim(),
        features: 'Existing repository improvement and review',
        projectType: 'Existing project improvement',
        languages: (data.languages || '').trim() || 'Detected in Phase 2',
        targetDuration: 'Let AI recommend',
        instructions: 'Imported project reference.',
        status: 'Ready to Start (Phase 1)',
        progress: 0,
        completedTasks: 0,
        totalTasks: 0,
        elapsedMinutes: 0,
        tokensUsed: 0,
        currentStageIndex: 0,
        createdAt: now,
        updatedAt: now,
        archived: false
      };

      await DevBridge.State.update((draft) => {
        draft.projects.unshift(project);
        draft.activeProjectId = id;
        draft.lifetimeProjectsCreated += 1;
        draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
        draft.memoryByProject[id] = {
          originalRequirements: project.description,
          architectureDecisions: 'Existing folder reference attached for future local authorization.',
          selectedTechnologies: project.languages,
          completedWork: 'Project imported to demo workspace.',
          pendingWork: 'Connect Antigravity local integration in Phase 2 to inspect actual files.',
          importantDecisions: 'Extension does not read local disk folders directly in Phase 1.',
          knownProblems: 'None recorded.',
          testingSummaries: 'Not yet analyzed.',
          previousReviewSummaries: 'None yet.'
        };
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: id,
          category: 'Project Creation',
          tone: 'info',
          actor: 'User (Demo)',
          message: `Imported project reference "${project.name}" (${project.folderRef}).`,
          timestamp: now
        });
      });

      return { ok: true, project };
    },

    async setActiveProject(projectId) {
      await DevBridge.State.update((draft) => {
        draft.activeProjectId = projectId;
      });
    },

    async updateProjectStatus(projectId, nextStatus, activityNote) {
      const now = new Date().toISOString();
      await DevBridge.State.update((draft) => {
        const prj = draft.projects.find((p) => p.id === projectId);
        if (!prj) return;
        prj.status = nextStatus;
        prj.updatedAt = now;
        if (activityNote) {
          draft.activities.unshift({
            id: `ACT-${Date.now()}`,
            projectId,
            category: 'Status Change',
            tone: 'info',
            actor: 'User',
            message: activityNote,
            timestamp: now
          });
        }
      });
    },

    async controlLifecycle(projectId, action) {
      if (!isSignedIn()) {
        const nextStatus = action === 'pause' ? 'Paused (Demo)' : 'In Progress (Demo UI)';
        await this.updateProjectStatus(projectId, nextStatus, `Project ${action} (Demo UI)`);
        return { ok: true, status: nextStatus };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED', message: session.message || 'Sign in again.' };
      }

      const pairing =
        DevBridge.ConnectionService &&
        typeof DevBridge.ConnectionService.getActivePairing === 'function'
          ? DevBridge.ConnectionService.getActivePairing()
          : null;

      if (action === 'start' || action === 'resume') {
        if (!pairing || pairing.userId !== session.userId) {
          return {
            ok: false,
            code: 'BRIDGE_PAIRING_REQUIRED',
            message: 'Pair with the local bridge and authorize the workspace folder before starting.'
          };
        }
        const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
        const nonce =
          global.crypto && typeof global.crypto.randomUUID === 'function'
            ? global.crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const res = await global.fetch(`${bridgeUrl}/v1/project/lifecycle`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            'Content-Type': 'application/json',
            'X-DevBridge-Pairing': pairing.pairingToken,
            'X-DevBridge-Nonce': nonce,
            'X-DevBridge-Timestamp': String(Date.now())
          },
          body: JSON.stringify({ projectId, action })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return {
            ok: false,
            code: data.code || 'LIFECYCLE_FAILED',
            message: data.message || `Could not ${action} project.`
          };
        }
        await this.syncFromSupabase();
        return {
          ok: true,
          project: data.project,
          budgetExceeded: Boolean(data.budgetExceeded),
          alreadyRunning: Boolean(data.alreadyRunning)
        };
      }

      if (action === 'pause') {
        if (pairing && pairing.userId === session.userId) {
          const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
          const nonce =
            global.crypto && typeof global.crypto.randomUUID === 'function'
              ? global.crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
          try {
            const bridgePause = await global.fetch(`${bridgeUrl}/v1/project/lifecycle`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${session.accessToken}`,
                'Content-Type': 'application/json',
                'X-DevBridge-Pairing': pairing.pairingToken,
                'X-DevBridge-Nonce': nonce,
                'X-DevBridge-Timestamp': String(Date.now())
              },
              body: JSON.stringify({ projectId, action: 'pause' })
            });
            if (bridgePause.ok) {
              await this.syncFromSupabase();
              return { ok: true };
            }
          } catch {
            // Fall through to Supabase direct PATCH if bridge is offline
          }
        }
        const s = DevBridge.State.get();
        const prj = s.projects.find((p) => p.id === projectId);
        const versionFilter = prj && typeof prj.version === 'number' ? `&version=eq.${prj.version}` : '';
        const patchRes = await supabaseRequest(
          `/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(session.userId)}${versionFilter}`,
          session.accessToken,
          {
            method: 'PATCH',
            prefer: 'return=representation',
            body: { status: 'PAUSED' }
          }
        );
        if (!patchRes.ok) {
          return {
            ok: false,
            code: 'LIFECYCLE_FAILED',
            message: (patchRes.data && patchRes.data.message) || 'Failed to pause project.'
          };
        }
        await this.syncFromSupabase();
        return { ok: true };
      }

      return { ok: false, code: 'INVALID_ACTION' };
    },

    startProject(projectId) {
      return this.controlLifecycle(projectId, 'start');
    },

    pauseProject(projectId) {
      return this.controlLifecycle(projectId, 'pause');
    },

    resumeProject(projectId) {
      return this.controlLifecycle(projectId, 'resume');
    },

    async cancelProject(projectId, reason) {
      if (!isSignedIn()) {
        await this.updateProjectStatus(projectId, 'Cancelled (Demo)', reason || 'Cancelled in demo UI.');
        return { ok: true };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED' };
      }
      const pairing =
        DevBridge.ConnectionService &&
        typeof DevBridge.ConnectionService.getActivePairing === 'function'
          ? DevBridge.ConnectionService.getActivePairing()
          : null;

      if (pairing && pairing.userId === session.userId) {
        const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
        const nonce =
          global.crypto && typeof global.crypto.randomUUID === 'function'
            ? global.crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const res = await global.fetch(`${bridgeUrl}/v1/project/cancel`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            'Content-Type': 'application/json',
            'X-DevBridge-Pairing': pairing.pairingToken,
            'X-DevBridge-Nonce': nonce,
            'X-DevBridge-Timestamp': String(Date.now())
          },
          body: JSON.stringify({ projectId, reason: reason || 'Cancelled by user' })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          return { ok: false, code: data.code || 'CANCEL_FAILED', message: data.message };
        }
        await this.syncFromSupabase();
        return { ok: true, ...data };
      }

      const rpcRes = await supabaseRequest('/rest/v1/rpc/cancel_project_safe', session.accessToken, {
        method: 'POST',
        body: { p_project_id: projectId, p_reason: reason || 'Cancelled by user' }
      });
      if (!rpcRes.ok) {
        return {
          ok: false,
          code: 'CANCEL_FAILED',
          message: (rpcRes.data && rpcRes.data.message) || 'Cancellation failed.'
        };
      }
      await this.syncFromSupabase();
      return { ok: true, ...rpcRes.data };
    },

    async decideApproval(approvalId, decision, note) {
      if (!isSignedIn()) {
        return { ok: false, code: 'NOT_SIGNED_IN' };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED' };
      }
      const dbStatus = String(decision).toUpperCase() === 'APPROVED' ? 'APPROVED' : 'REJECTED';
      const patchRes = await supabaseRequest(
        `/rest/v1/approval_requests?id=eq.${encodeURIComponent(approvalId)}&owner_id=eq.${encodeURIComponent(session.userId)}&status=eq.PENDING`,
        session.accessToken,
        {
          method: 'PATCH',
          prefer: 'return=representation',
          body: {
            status: dbStatus,
            decision_note: note || `User selected ${dbStatus}.`
          }
        }
      );
      if (!patchRes.ok || !Array.isArray(patchRes.data) || patchRes.data.length === 0) {
        return {
          ok: false,
          code: 'APPROVAL_DECISION_FAILED',
          message: (patchRes.data && patchRes.data.message) || 'Could not update approval request.'
        };
      }
      await this.syncFromSupabase();
      return { ok: true, approval: patchRes.data[0] };
    },

    async updateProject(projectId, details) {
      const now = new Date().toISOString();
      const durationLabel =
        details.targetDuration === 'Custom duration'
          ? `${details.customDuration} minutes (Custom target)`
          : details.targetDuration || 'Let AI recommend';
      const targetMinutes = parseTargetDurationMinutes(durationLabel);

      if (isSignedIn()) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (!session.ok) {
          return { ok: false, message: session.message || 'Please sign in again before saving changes.' };
        }
        const reqs = String(details.features || '')
          .split(/[\n,;]+/)
          .map((item) => item.trim())
          .filter(Boolean);
        const patchRes = await supabaseRequest(
          `/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(session.userId)}`,
          session.accessToken,
          {
            method: 'PATCH',
            prefer: 'return=representation',
            body: {
              name: details.name.trim(),
              description: details.description.trim(),
              requirements: reqs,
              approved_workspace_ref: details.folderRef.trim(),
              target_duration_minutes: targetMinutes
            }
          }
        );
        if (!patchRes.ok || !Array.isArray(patchRes.data) || patchRes.data.length === 0) {
          return {
            ok: false,
            message: (patchRes.data && patchRes.data.message) || 'Could not save project changes to Supabase.'
          };
        }
        await this.syncFromSupabase();
        const refreshed = DevBridge.State.get().projects.find((p) => p.id === projectId) || null;
        return { ok: true, project: refreshed };
      }

      let updatedProject = null;
      await DevBridge.State.update((draft) => {
        const prj = draft.projects.find((p) => p.id === projectId);
        if (!prj) return;
        prj.name = details.name.trim();
        prj.folderRef = details.folderRef.trim();
        prj.description = details.description.trim();
        prj.features = details.features.trim();
        prj.projectType = details.projectType;
        prj.languages = (details.languages || '').trim() || 'Not specified (AI may suggest)';
        prj.targetDuration = durationLabel;
        prj.targetDurationMinutes = targetMinutes;
        prj.instructions = (details.instructions || '').trim() || 'None provided';
        prj.updatedAt = now;
        updatedProject = prj;

        const existingMem = draft.memoryByProject[projectId] || {};
        draft.memoryByProject[projectId] = Object.assign(existingMem, {
          originalRequirements: `${prj.description}\n\nRequired features: ${prj.features}`,
          selectedTechnologies: prj.languages,
          importantDecisions: `Project type: ${prj.projectType}. Target duration (estimate only): ${prj.targetDuration}.`
        });

        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId,
          category: 'Project Updated',
          tone: 'info',
          actor: 'User',
          message: `Updated details for "${prj.name}".`,
          timestamp: now
        });
      });

      return { ok: Boolean(updatedProject), project: updatedProject };
    },

    async toggleArchive(projectId) {
      const now = new Date().toISOString();
      const s = DevBridge.State.get();
      const target = s.projects.find((p) => p.id === projectId);
      if (!target) return;
      const nextArchived = !target.archived;

      if (isSignedIn()) {
        const session = await DevBridge.AuthService.ensureValidSession();
        if (session.ok) {
          const patchRes = await supabaseRequest(
            `/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(session.userId)}`,
            session.accessToken,
            {
              method: 'PATCH',
              body: { status: nextArchived ? 'ARCHIVED' : 'ACTIVE' }
            }
          );
          if (!patchRes.ok) return;
        }
      }

      await DevBridge.State.update((draft) => {
        const prj = draft.projects.find((p) => p.id === projectId);
        if (!prj) return;
        prj.archived = nextArchived;
        prj.status = nextArchived ? 'Archived' : 'Active (Cloud Synced)';
        prj.updatedAt = now;
      });
    },

    async runOrchestrationCycle(projectId) {
      if (!isSignedIn()) {
        return { ok: false, code: 'NOT_SIGNED_IN' };
      }
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) {
        return { ok: false, code: session.code || 'SESSION_EXPIRED' };
      }
      const pairing =
        DevBridge.ConnectionService &&
        typeof DevBridge.ConnectionService.getActivePairing === 'function'
          ? DevBridge.ConnectionService.getActivePairing()
          : null;
      if (!pairing || pairing.userId !== session.userId) {
        return { ok: false, code: 'BRIDGE_PAIRING_REQUIRED', message: 'Pair local bridge before orchestration.' };
      }
      const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
      const nonce =
        global.crypto && typeof global.crypto.randomUUID === 'function'
          ? global.crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const res = await global.fetch(`${bridgeUrl}/v1/project/orchestrate`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          'Content-Type': 'application/json',
          'X-DevBridge-Pairing': pairing.pairingToken,
          'X-DevBridge-Nonce': nonce,
          'X-DevBridge-Timestamp': String(Date.now())
        },
        body: JSON.stringify({ projectId })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, code: data.code || 'ORCHESTRATION_FAILED', message: data.message };
      }
      await this.syncFromSupabase();
      if (DevBridge.TokenService && typeof DevBridge.TokenService.syncWalletAndLedger === 'function') {
        await DevBridge.TokenService.syncWalletAndLedger();
      }
      return data;
    },

    async getWorkerProgress(projectId) {
      if (!isSignedIn()) return { ok: false, progress: null };
      const session = await DevBridge.AuthService.ensureValidSession();
      if (!session.ok) return { ok: false, progress: null };
      const pairing =
        DevBridge.ConnectionService &&
        typeof DevBridge.ConnectionService.getActivePairing === 'function'
          ? DevBridge.ConnectionService.getActivePairing()
          : null;
      if (!pairing || pairing.userId !== session.userId) {
        return { ok: false, progress: null };
      }
      const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
      const nonce =
        global.crypto && typeof global.crypto.randomUUID === 'function'
          ? global.crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const res = await global.fetch(
        `${bridgeUrl}/v1/project/progress?projectId=${encodeURIComponent(projectId)}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${session.accessToken}`,
            'X-DevBridge-Pairing': pairing.pairingToken,
            'X-DevBridge-Nonce': nonce,
            'X-DevBridge-Timestamp': String(Date.now())
          }
        }
      );
      if (!res.ok) return { ok: false, progress: null };
      return res.json().catch(() => ({ ok: false, progress: null }));
    },

    async deleteProject(projectId) {
      await DevBridge.State.update((draft) => {
        draft.projects = draft.projects.filter((p) => p.id !== projectId);
        draft.tasks = draft.tasks.filter((t) => t.projectId !== projectId);
        draft.activities = draft.activities.filter((a) => a.projectId !== projectId);
        draft.reports = draft.reports.filter((r) => r.projectId !== projectId);
        draft.approvals = draft.approvals.filter((ap) => ap.projectId !== projectId);
        draft.tokenHistory = draft.tokenHistory.filter((th) => th.projectId !== projectId);
        delete draft.memoryByProject[projectId];
        if (draft.activeProjectId === projectId) {
          draft.activeProjectId = draft.projects[0] ? draft.projects[0].id : null;
        }
      });
    }
  };
})(window);
