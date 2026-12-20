(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const MIN_CREDITS_TO_CREATE = 500;
  const inFlightCreatesByKey = new Map();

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
    if (String(dbStatus || '').toUpperCase() === 'COMPLETED') {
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
    const base = Math.max(0, Math.floor(Number(p.elapsed_seconds || 0)));
    const remainderMs = Math.max(0, Math.min(999, Math.floor(Number(p.elapsed_ms_remainder || 0))));
    if (String(p.status || '').toUpperCase() === 'RUNNING' && p.last_started_at) {
      const startedMs = Date.parse(p.last_started_at);
      if (Number.isFinite(startedMs)) {
        let effectiveEndMs = Date.now();
        if (p.heartbeat_expires_at) {
          const hbMs = Date.parse(p.heartbeat_expires_at);
          if (Number.isFinite(hbMs)) {
            effectiveEndMs = Math.min(effectiveEndMs, hbMs);
          }
        }
        const deltaMs = Math.max(0, Math.floor(effectiveEndMs - startedMs));
        const rawSec = Math.floor((base * 1000 + remainderMs + deltaMs) / 1000);
        const targetMinutes = Number(p.target_duration_minutes || 0);
        if (Number.isFinite(targetMinutes) && targetMinutes > 0) {
          const capSec = Math.round(targetMinutes * 60);
          return Math.max(base, Math.min(capSec, rawSec));
        }
        return rawSec;
      }
    }
    return base;
  }

  function isHeartbeatExpiredProject(p) {
    if (String(p.status || '').toUpperCase() !== 'RUNNING' || !p.heartbeat_expires_at) {
      return false;
    }
    const hbMs = Date.parse(p.heartbeat_expires_at);
    return Number.isFinite(hbMs) && hbMs <= Date.now();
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
    const controller =
      options && options.timeoutMs && typeof AbortController !== 'undefined'
        ? new AbortController()
        : null;
    const timer =
      controller && options && options.timeoutMs
        ? global.setTimeout(() => controller.abort(), options.timeoutMs)
        : null;
    try {
      const res = await global.fetch(`${cfg.URL}${path}`, {
        method: (options && options.method) || 'GET',
        headers,
        body: options && options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller ? controller.signal : undefined
      });
      const text = await res.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { message: text };
      }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      const isAbort = Boolean(err && err.name === 'AbortError');
      return {
        ok: false,
        status: 0,
        networkError: true,
        timedOut: isAbort,
        data: {
          message: isAbort
            ? 'Request timed out while waiting for Supabase response.'
            : (err && err.message) || 'Network connection error while contacting Supabase.'
        }
      };
    } finally {
      if (timer) global.clearTimeout(timer);
    }
  }

  DevBridge.ProjectService = {
    MIN_CREDITS_TO_CREATE,

    checkCreationEligibility() {
      const s = DevBridge.State.get();
      const remainingCredits =
        typeof s.tokens.remaining === 'number'
          ? Math.max(0, Number(s.tokens.remaining || 0))
          : Math.max(0, Number(s.tokens.allocated || 0) - Number(s.tokens.used || 0));
      if (remainingCredits < MIN_CREDITS_TO_CREATE) {
        return {
          allowed: false,
          reason: 'INSUFFICIENT_DEVBRIDGE_CREDITS',
          remainingCredits,
          requiredCredits: MIN_CREDITS_TO_CREATE,
          message: `You have ${remainingCredits.toLocaleString('en-US')} DevBridge credits remaining. At least ${MIN_CREDITS_TO_CREATE} DevBridge credits are required to create and plan a project.`
        };
      }
      const planCfg = DevBridge.Config.PLANS[s.plan] || DevBridge.Config.PLANS.free;
      if (s.plan === 'premium' && (s.monthlyProjectsCreated || 0) >= (planCfg.projectsLimit || 10)) {
        return {
          allowed: false,
          reason: 'MONTHLY_PROJECT_LIMIT_REACHED',
          monthlyProjectsCreated: s.monthlyProjectsCreated || 0,
          projectsLimit: planCfg.projectsLimit || 10,
          message: `You have created ${s.monthlyProjectsCreated || 0} of ${planCfg.projectsLimit || 10} monthly projects allowed on Premium.`
        };
      }
      return { allowed: true, reason: null, remainingCredits };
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
          supabaseRequest(`/rest/v1/reviews?owner_id=eq.${uid}&order=review_timestamp.desc,id.desc`, session.accessToken),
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
      const failedSyncRes = [
        { name: 'tasks', res: taskRes },
        { name: 'reports', res: repRes },
        { name: 'reviews', res: revRes }
      ].find((entry) => !entry.res || !entry.res.ok || !Array.isArray(entry.res.data));
      if (failedSyncRes) {
        const errPayload = failedSyncRes.res && failedSyncRes.res.data;
        const detailMsg =
          (errPayload && typeof errPayload === 'object' && errPayload.message) ||
          `HTTP ${failedSyncRes.res ? failedSyncRes.res.status : 'error'} loading ${failedSyncRes.name}`;
        await markStale(`Could not load ${failedSyncRes.name} from Supabase.`);
        return {
          ok: false,
          stale: true,
          code: 'PROJECT_SYNC_FAILED',
          message: `Could not load ${failedSyncRes.name} from Supabase. Refresh and retry.`,
          technicalDetails: String(detailMsg)
        };
      }

      const rawTasks = taskRes.data;
      const rawReports = repRes.data;
      const rawReviews = revRes.data;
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
          evidence: r.evidence && typeof r.evidence === 'object' ? r.evidence : null,
          verificationRunId: r.verification_run_id || null,
          sourceFingerprint: r.source_fingerprint || null,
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
        const rawCriteria = Array.isArray(t.acceptance_criteria) ? t.acceptance_criteria : [];
        let tagFiles = [];
        for (const c of rawCriteria) {
          const fm = /^\[devbridge:files=([^\]]+)\]$/i.exec(String(c || '').trim());
          if (fm) {
            tagFiles.push(...fm[1].split(',').map((f) => f.trim()).filter(Boolean));
          }
        }
        const hydratedTargets =
          Array.isArray(t.target_files) && t.target_files.length > 0
            ? t.target_files.map((f) => String(f || '').trim()).filter(Boolean)
            : tagFiles;
        const parentProj = projRes.data.find((p) => p.id === t.project_id);
        const taskRevision =
          t.brief_revision !== undefined && t.brief_revision !== null
            ? Number(t.brief_revision)
            : parentProj && parentProj.brief_revision !== undefined && parentProj.brief_revision !== null
              ? Number(parentProj.brief_revision)
              : null;
        return {
          id: t.id,
          taskKey: t.task_key,
          projectId: t.project_id,
          title: t.title,
          description: t.instructions || '',
          requirementIds: Array.isArray(t.requirement_ids) ? t.requirement_ids : [],
          verificationMethod: t.verification_method || '',
          targetFiles: hydratedTargets,
          rawAcceptanceCriteria: rawCriteria,
          acceptanceCriteria: rawCriteria.filter((c) => !/^\[devbridge:/i.test(String(c || '').trim())),
          briefRevision: taskRevision,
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
          requestedCorrections:
            latestRev && Array.isArray(latestRev.requested_corrections) ? latestRev.requested_corrections : [],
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
        const rawTaskPct = pTasks.length ? Math.floor((completed / pTasks.length) * 100) : 0;
        const progress = completed < pTasks.length && rawTaskPct >= 100 ? 99 : rawTaskPct;
        const reqList = Array.isArray(p.requirements) ? p.requirements : [];
        const dbBriefSpec = p.brief_spec && typeof p.brief_spec === 'object' ? p.brief_spec : null;
        const dbVerSummary =
          p.verification_summary && typeof p.verification_summary === 'object'
            ? p.verification_summary
            : null;
        const derivedBrief =
          dbBriefSpec && Array.isArray(dbBriefSpec.requirements)
            ? dbBriefSpec
            : DevBridge.BriefParser
              ? (DevBridge.BriefParser.parseProjectBriefSync || DevBridge.BriefParser.parseProjectBrief)({
                  name: p.name,
                  description: p.description || '',
                  featuresList: reqList,
                  instructions: p.additional_instructions || '',
                  languages: p.preferred_languages || '',
                  projectTypes: Array.isArray(p.project_types) ? p.project_types : [],
                  targetDurationMinutes: Number(p.target_duration_minutes || 0),
                  revision: Number(p.brief_revision || 1)
                })
              : null;
        const totalMandatory =
          dbVerSummary && typeof dbVerSummary.totalMandatory === 'number'
            ? dbVerSummary.totalMandatory
            : derivedBrief && Array.isArray(derivedBrief.mandatoryIds)
              ? derivedBrief.mandatoryIds.length
              : reqList.length;
        const verifiedMandatory =
          dbVerSummary && typeof dbVerSummary.verifiedMandatory === 'number'
            ? dbVerSummary.verifiedMandatory
            : 0;
        const rawReqPct = totalMandatory > 0 ? Math.floor((verifiedMandatory / totalMandatory) * 100) : 0;
        const verificationProgress =
          totalMandatory === 0
            ? 0
            : verifiedMandatory < totalMandatory && rawReqPct >= 100
              ? 99
              : verifiedMandatory === totalMandatory
                ? 100
                : rawReqPct;
        const optionalTotal =
          dbVerSummary && typeof dbVerSummary.optionalTotal === 'number'
            ? dbVerSummary.optionalTotal
            : derivedBrief && Array.isArray(derivedBrief.optionalIds)
              ? derivedBrief.optionalIds.length
              : 0;
        const optionalVerified =
          dbVerSummary && typeof dbVerSummary.optionalVerified === 'number'
            ? dbVerSummary.optionalVerified
            : 0;
        const releaseStatus =
          (dbVerSummary && dbVerSummary.releaseStatus) ||
          (p.status === 'COMPLETED'
            ? dbBriefSpec && Number(dbBriefSpec.version || 1) >= 2
              ? 'VERIFIED_COMPLETE'
              : 'LEGACY_COMPLETE'
            : p.status === 'PAUSED'
              ? 'PARTIAL'
              : 'UNVERIFIED');
        const effectiveSeconds = computeEffectiveElapsedSeconds(p);
        const heartbeatExpired = isHeartbeatExpiredProject(p);
        const targetMins = Number(p.target_duration_minutes || 0);
        const serverExpiredStatus =
          String(p.status || '').toUpperCase() === 'RUNNING' &&
          (heartbeatExpired || (targetMins > 0 && effectiveSeconds >= targetMins * 60))
            ? 'PAUSED'
            : p.status;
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
        const lastBlockingTechnicalDetails =
          lastBlockingError && latestErrEv && latestErrEv.metadata && latestErrEv.metadata.technicalDetails
            ? String(latestErrEv.metadata.technicalDetails)
            : '';
        const lastBlockingCode =
          lastBlockingError && latestErrEv && latestErrEv.metadata && latestErrEv.metadata.code
            ? String(latestErrEv.metadata.code)
            : '';
        const deliveryEv = pEvents.find((ev) => String(ev.event_type || '') === 'FINAL_DELIVERY_REPORT');
        const deliveryReport = deliveryEv && deliveryEv.metadata && typeof deliveryEv.metadata === 'object'
          ? deliveryEv.metadata
          : null;
        const milestones = {
          planReady: pPlans.length > 0 || pTasks.length > 0,
          codeExecuted: pTasks.some((t) => Number(t.attemptNumber || 0) > 0) || pReports.length > 0,
          testsReported: pReports.some((r) => (r.passedTests + r.failedTests) > 0),
          reviewAccepted: pReviews.some((rv) => rv.review_decision === 'ACCEPTED'),
          deliveryComplete:
            p.status === 'COMPLETED' &&
            pTasks.length > 0 &&
            completed === pTasks.length &&
            (!(dbBriefSpec && Number(dbBriefSpec.version || 1) >= 2) ||
              (totalMandatory > 0 && verifiedMandatory === totalMandatory))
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
          features: (dbBriefSpec && dbBriefSpec.rawFeatures) || reqList.join('\n'),
          projectType:
            (Array.isArray(p.project_types) && p.project_types[0]) ||
            (derivedBrief && Array.isArray(derivedBrief.projectTypes) && derivedBrief.projectTypes[0]) ||
            'Connected Supabase Project',
          projectTypes:
            Array.isArray(p.project_types) && p.project_types.length
              ? p.project_types
              : (derivedBrief && derivedBrief.projectTypes) || [],
          languages:
            p.preferred_languages ||
            (derivedBrief && derivedBrief.languages) ||
            'Detected by MCP',
          targetDuration: targetMins > 0 ? `${targetMins} minutes` : 'Let AI recommend',
          targetDurationMinutes: targetMins,
          instructions:
            p.additional_instructions ||
            (derivedBrief && derivedBrief.instructions) ||
            '',
          briefSpec: dbBriefSpec || derivedBrief,
          briefVersion: dbBriefSpec ? Number(dbBriefSpec.version || 1) : 1,
          briefRevision: Number(p.brief_revision || 1),
          briefHash: p.brief_hash || (derivedBrief && derivedBrief.hash) || null,
          verificationSummary: dbVerSummary,
          totalMandatory,
          verifiedMandatory,
          verificationProgress,
          optionalTotal,
          optionalVerified,
          releaseStatus,
          status: mapDbProjectStatusToUi(serverExpiredStatus),
          dbStatus: serverExpiredStatus,
          rawDbStatus: p.status,
          heartbeatExpired,
          heartbeatExpiresAt: p.heartbeat_expires_at || null,
          lastHeartbeatAt: p.last_heartbeat_at || null,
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
          lastBlockingTechnicalDetails,
          lastBlockingCode,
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

    async createProject(details, options) {
      const eligibility = this.checkCreationEligibility();
      if (!eligibility.allowed) {
        return { ok: false, reason: eligibility.reason, message: eligibility.message };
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
        if (!details._pendingProjectKey) {
          const suffix =
            global.crypto && typeof global.crypto.randomUUID === 'function'
              ? global.crypto.randomUUID().slice(0, 8).toUpperCase()
              : Math.random().toString(36).slice(2, 10).toUpperCase();
          details._pendingProjectKey = `PRJ-${Date.now().toString(36).toUpperCase()}-${suffix}`;
        }
        const projectKey = details._pendingProjectKey;
        if (inFlightCreatesByKey.has(projectKey)) {
          return inFlightCreatesByKey.get(projectKey);
        }

        const runCreate = (async () => {
          const session = await DevBridge.AuthService.ensureValidSession();
          if (!session.ok) {
            return {
              ok: false,
              reason: session.code || 'SESSION_EXPIRED',
              message: session.message || 'Your sign-in session expired. Sign in again to continue.'
            };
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

          const reqs =
            DevBridge.BriefParser && typeof DevBridge.BriefParser.extractRequirementStrings === 'function'
              ? DevBridge.BriefParser.extractRequirementStrings(details.features)
              : String(details.features || '')
                  .split(/\n+/)
                  .map((item) => item.trim())
                  .filter(Boolean);
          const targetMinutesForBrief = parseTargetDurationMinutes(durationLabel);
          const briefSpec =
            DevBridge.BriefParser && typeof DevBridge.BriefParser.parseProjectBrief === 'function'
              ? await DevBridge.BriefParser.parseProjectBrief({
                  name: details.name.trim(),
                  description: details.description.trim(),
                  rawFeatures: String(details.features || '').trim(),
                  featuresList: reqs,
                  projectTypes: Array.isArray(details.projectTypes)
                    ? details.projectTypes
                    : details.projectType
                      ? [details.projectType]
                      : [],
                  projectType: details.projectType,
                  languages: (details.languages || '').trim(),
                  instructions: (details.instructions || '').trim(),
                  targetDurationMinutes: targetMinutesForBrief,
                  revision: 1
                })
              : null;
          const timeoutMs = (options && options.timeoutMs) || 20000;

          let createdRow = details._recoveredProjectRow && details._recoveredProjectRow.id ? details._recoveredProjectRow : null;
          let recoveredExisting = Boolean(createdRow);

          if (!createdRow) {
            const rpcRes = await supabaseRequest('/rest/v1/rpc/create_project_safe', session.accessToken, {
              method: 'POST',
              timeoutMs,
              body: {
                p_project_key: projectKey,
                p_name: details.name.trim(),
                p_description: details.description.trim(),
                p_requirements: reqs,
                p_approved_workspace_ref: validatedFolder
              }
            });

            if (rpcRes.networkError || rpcRes.timedOut) {
              const lookupRes = await supabaseRequest(
                `/rest/v1/projects?owner_id=eq.${encodeURIComponent(session.userId)}&project_key=eq.${encodeURIComponent(projectKey)}&limit=1`,
                session.accessToken,
                { method: 'GET', timeoutMs: 10000 }
              );
              const existingRow = lookupRes.ok && Array.isArray(lookupRes.data) ? lookupRes.data[0] : null;
              if (existingRow && existingRow.id) {
                createdRow = existingRow;
                details._recoveredProjectRow = existingRow;
                recoveredExisting = true;
              } else {
                return {
                  ok: false,
                  reason: rpcRes.timedOut ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
                  canRetry: true,
                  message: rpcRes.data.message || 'Network or timeout error while creating project. Retry safely without duplicating.'
                };
              }
            } else if (!rpcRes.ok || !rpcRes.data || !rpcRes.data.id) {
              const rawMsg = (rpcRes.data && rpcRes.data.message) || 'Project creation failed.';
              if (rpcRes.status === 401 || /AUTHENTICATION_REQUIRED|JWT/i.test(rawMsg)) {
                return {
                  ok: false,
                  reason: 'SESSION_EXPIRED',
                  message: 'Your sign-in session expired. Sign in again to continue.'
                };
              }
              if (/INSUFFICIENT_DEVBRIDGE_CREDITS/i.test(rawMsg)) {
                return {
                  ok: false,
                  reason: 'INSUFFICIENT_DEVBRIDGE_CREDITS',
                  message: 'Insufficient DevBridge credits (at least 500 DevBridge credits required to create and plan a project).'
                };
              }
              if (/PREMIUM_PROJECT_LIMIT_REACHED/i.test(rawMsg)) {
                return {
                  ok: false,
                  reason: 'MONTHLY_PROJECT_LIMIT_REACHED',
                  message: 'You have reached your monthly Premium project limit.'
                };
              }
              if (/FREE_LIFETIME_PROJECT_LIMIT_REACHED/i.test(rawMsg)) {
                return {
                  ok: false,
                  reason: 'FREE_ENTITLEMENT_MIGRATION_REQUIRED',
                  message: 'The server database still enforces the legacy Free 1-project limit. Apply forward migration 20261205190000_free_plan_credits_based_creation.sql.'
                };
              }
              if (/INVALID_WORKSPACE_REF/i.test(rawMsg)) {
                return { ok: false, reason: 'INVALID_WORKSPACE_REF', message: rawMsg };
              }
              return {
                ok: false,
                reason: rpcRes.status >= 500 || rpcRes.status === 0 ? 'SERVER_ERROR' : 'PROJECT_CREATE_FAILED',
                canRetry: rpcRes.status >= 500 || rpcRes.status === 0,
                message: rawMsg
              };
            } else {
              createdRow = rpcRes.data;
              details._recoveredProjectRow = createdRow;
            }
          }

          const targetMinutes = parseTargetDurationMinutes(durationLabel);
          const fullMetaPatch = {
            ...(targetMinutes > 0 ? { target_duration_minutes: targetMinutes } : {}),
            ...(briefSpec
              ? {
                  brief_spec: briefSpec,
                  brief_hash: briefSpec.hash,
                  brief_revision: briefSpec.revision,
                  project_types: briefSpec.projectTypes,
                  preferred_languages: briefSpec.languages,
                  additional_instructions: briefSpec.instructions
                }
              : {})
          };
          if (Object.keys(fullMetaPatch).length > 0) {
            const patchRes = await supabaseRequest(
              `/rest/v1/projects?id=eq.${encodeURIComponent(createdRow.id)}&owner_id=eq.${encodeURIComponent(session.userId)}`,
              session.accessToken,
              {
                method: 'PATCH',
                prefer: 'return=representation',
                timeoutMs,
                body: fullMetaPatch
              }
            );
            // Do NOT silently downgrade to legacy creation when Phase 5 SQL migration is absent
            if (
              !patchRes.ok &&
              patchRes.status === 400 &&
              /column|PGRST204|42703/i.test(String((patchRes.data && patchRes.data.message) || ''))
            ) {
              return {
                ok: false,
                reason: 'PHASE5_MIGRATION_REQUIRED',
                canRetry: false,
                projectCreated: false,
                message: 'Server database is missing Phase 5 brief verification columns. Apply migration 20261218140000_phase5_brief_verification_and_completion_gate.sql.'
              };
            }
            if (!patchRes.ok && (patchRes.networkError || patchRes.status >= 500 || patchRes.status === 400)) {
              return {
                ok: false,
                reason: patchRes.timedOut ? 'REQUEST_TIMEOUT' : patchRes.networkError ? 'NETWORK_ERROR' : 'SERVER_ERROR',
                canRetry: true,
                projectCreated: true,
                projectId: createdRow.id,
                message: 'Project saved, but updating target duration/brief metadata failed. Click Retry Creating Project to finish without duplicating.'
              };
            }
            if (Array.isArray(patchRes.data) && patchRes.data[0]) {
              createdRow = patchRes.data[0];
              details._recoveredProjectRow = createdRow;
            }
          }

          const planReqIdempotency = `plan-req:${createdRow.id}`;
          const planReqRes = await supabaseRequest('/rest/v1/planning_requests?on_conflict=project_id,idempotency_key', session.accessToken, {
            method: 'POST',
            prefer: 'resolution=ignore-duplicates,return=representation',
            timeoutMs,
            body: {
              project_id: createdRow.id,
              owner_id: session.userId,
              request_key: `REQ-${String(createdRow.id).slice(0, 8).toUpperCase()}`,
              goal_summary: `${details.name.trim()}: ${details.description.trim()}`.slice(0, 500),
              status: 'PENDING',
              idempotency_key: planReqIdempotency
            }
          });
          if (!planReqRes.ok) {
            const planMsg = (planReqRes.data && planReqRes.data.message) || 'Could not queue MCP planning request.';
            return {
              ok: false,
              reason: planReqRes.timedOut
                ? 'REQUEST_TIMEOUT'
                : planReqRes.networkError
                  ? 'NETWORK_ERROR'
                  : planReqRes.status === 401
                    ? 'SESSION_EXPIRED'
                    : 'PLANNING_QUEUE_FAILED',
              canRetry: true,
              projectCreated: true,
              projectId: createdRow.id,
              message: `Project record saved, but server did not confirm planning queue: ${planMsg}`
            };
          }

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
            targetDurationMinutes: targetMinutes,
            instructions: (details.instructions || '').trim() || 'None provided',
            briefSpec,
            totalMandatory: briefSpec ? briefSpec.mandatoryIds.length : reqs.length,
            verifiedMandatory: 0,
            verificationProgress: 0,
            optionalTotal: briefSpec ? briefSpec.optionalIds.length : 0,
            optionalVerified: 0,
            releaseStatus: 'UNVERIFIED',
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
            if (!draft.projects.some((p) => p.id === project.id)) {
              draft.projects.unshift(project);
              if (draft.plan === 'premium') {
                draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
              } else {
                draft.lifetimeProjectsCreated += 1;
              }
            }
            draft.activeProjectId = project.id;
            draft.createDraft = null;
            draft.memoryByProject[project.id] = {
              originalRequirements: `${project.description}\n\nRequired features: ${project.features}`,
              architectureDecisions: 'Queued for local MCP ChatGPT planning.',
              selectedTechnologies: project.languages,
              completedWork: 'Project registered in Supabase and planning request queued.',
              pendingWork: 'Local MCP planner will generate plan and tasks.',
              importantDecisions: `Workspace: ${project.folderRef}.`,
              knownProblems: 'None.',
              testingSummaries: 'Not reported yet.',
              previousReviewSummaries: 'No reviews yet.'
            };
            draft.activities.unshift({
              id: `ACT-${Date.now()}`,
              projectId: project.id,
              category: 'Project Creation',
              tone: 'info',
              actor: session.email || 'Owner',
              message: `${recoveredExisting ? 'Recovered' : 'Created'} "${project.name}" and queued MCP planning request.`,
              timestamp: now
            });
          });

          return { ok: true, project, planningQueued: true, recoveredExisting };
        })();

        inFlightCreatesByKey.set(projectKey, runCreate);
        try {
          return await runCreate;
        } finally {
          inFlightCreatesByKey.delete(projectKey);
        }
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
        if (draft.plan === 'premium') {
          draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
        }
        draft.createDraft = null;
        draft.memoryByProject[id] = {
          originalRequirements: `${project.description}\n\nRequired features: ${project.features}`,
          architectureDecisions: 'Queued for Codex planning.',
          selectedTechnologies: project.languages,
          completedWork: 'Project specification created.',
          pendingWork: 'Start project to run Codex planning and Antigravity execution.',
          importantDecisions: `Project type: ${project.projectType}. Target duration (estimate only): ${project.targetDuration}.`,
          knownProblems: 'None.',
          testingSummaries: 'Not reported yet.',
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
        return { ok: false, reason: eligibility.reason, message: eligibility.message };
      }

      const now = new Date().toISOString();
      const id = `PRJ-${Date.now().toString(36).toUpperCase()}`;
      const project = {
        id,
        name: data.name.trim(),
        folderRef: data.folderRef.trim(),
        description: (data.description || 'Imported existing project reference.').trim(),
        features: 'Existing repository improvement and review',
        projectType: 'Existing project improvement',
        languages: (data.languages || '').trim() || 'Auto-detected on local check',
        targetDuration: 'Let AI recommend',
        instructions: 'Imported project reference.',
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
        draft.lifetimeProjectsCreated += 1;
        if (draft.plan === 'premium') {
          draft.monthlyProjectsCreated = (draft.monthlyProjectsCreated || 0) + 1;
        }
        draft.memoryByProject[id] = {
          originalRequirements: project.description,
          architectureDecisions: 'Existing folder reference attached for local authorization.',
          selectedTechnologies: project.languages,
          completedWork: 'Project reference imported.',
          pendingWork: 'Authorize folder and start orchestration to inspect local files.',
          importantDecisions: 'Local disk access requires explicit user folder authorization.',
          knownProblems: 'None recorded.',
          testingSummaries: 'Not reported yet.',
          previousReviewSummaries: 'No reviews yet.'
        };
        draft.activities.unshift({
          id: `ACT-${Date.now()}`,
          projectId: id,
          category: 'Project Creation',
          tone: 'info',
          actor: 'User',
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
      const sCur = DevBridge.State.get();
      const targetProj = sCur && Array.isArray(sCur.projects) ? sCur.projects.find((p) => p.id === projectId) : null;
      if (
        (action === 'start' || action === 'resume') &&
        targetProj &&
        (targetProj.dbStatus === 'COMPLETED' || targetProj.status === 'Completed')
      ) {
        return {
          ok: false,
          code: 'PROJECT_ALREADY_COMPLETED',
          message: 'Completed projects cannot be started or resumed.'
        };
      }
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
            message: data.message || `Could not ${action} project.`,
            technicalDetails: data.technicalDetails || '',
            missingProviders: Array.isArray(data.missingProviders) ? data.missingProviders : []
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
        const reqs =
          DevBridge.BriefParser && typeof DevBridge.BriefParser.extractRequirementStrings === 'function'
            ? DevBridge.BriefParser.extractRequirementStrings(details.features)
            : String(details.features || '')
                .split(/\n+/)
                .map((item) => item.trim())
                .filter(Boolean);
        const existingPrj = (DevBridge.State.get().projects || []).find((p) => p.id === projectId);
        const isLegacyV1Project = Boolean(
          existingPrj &&
          Number(existingPrj.briefVersion || (existingPrj.briefHash ? 2 : 1)) < 2
        );
        const currentRev = existingPrj ? Math.max(1, Number(existingPrj.briefRevision || 1)) : 1;
        const editBrief =
          !isLegacyV1Project &&
          DevBridge.BriefParser &&
          typeof DevBridge.BriefParser.parseProjectBrief === 'function'
            ? await DevBridge.BriefParser.parseProjectBrief({
                name: details.name.trim(),
                description: details.description.trim(),
                rawFeatures: String(details.features || '').trim(),
                featuresList: reqs,
                projectType: details.projectType,
                languages: (details.languages || '').trim(),
                instructions: (details.instructions || '').trim(),
                targetDurationMinutes: targetMinutes,
                revision: currentRev
              })
            : null;
        const briefHashChanged = Boolean(
          editBrief && existingPrj && existingPrj.briefHash && editBrief.hash !== existingPrj.briefHash
        );
        const targetRev = briefHashChanged ? currentRev + 1 : currentRev;
        if (editBrief) {
          editBrief.revision = targetRev;
        }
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
              target_duration_minutes: targetMinutes,
              ...(editBrief
                ? {
                    brief_spec: editBrief,
                    brief_hash: editBrief.hash,
                    brief_revision: targetRev,
                    ...(briefHashChanged ? { verification_summary: {} } : {}),
                    project_types: editBrief.projectTypes,
                    preferred_languages: editBrief.languages,
                    additional_instructions: editBrief.instructions
                  }
                : {})
            }
          }
        );
        if (
          !patchRes.ok &&
          patchRes.status === 400 &&
          /column|PGRST204|42703/i.test(String((patchRes.data && patchRes.data.message) || ''))
        ) {
          return {
            ok: false,
            reason: 'PHASE5_MIGRATION_REQUIRED',
            message: 'Server database is missing Phase 5 brief verification columns. Apply migration 20261218140000_phase5_brief_verification_and_completion_gate.sql.'
          };
        }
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
        return {
          ok: false,
          code: data.code || 'ORCHESTRATION_FAILED',
          message: data.message,
          technicalDetails: data.technicalDetails || '',
          missingProviders: Array.isArray(data.missingProviders) ? data.missingProviders : []
        };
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

    async checkOriginalRequirements(projectId) {
      const s = DevBridge.State.get();
      const prj = s.projects.find((p) => p.id === projectId);
      if (!prj) {
        return { ok: false, message: 'Project not found.' };
      }

      if (isSignedIn()) {
        const session = await DevBridge.AuthService.ensureValidSession();
        const pairing =
          DevBridge.ConnectionService &&
          typeof DevBridge.ConnectionService.getActivePairing === 'function'
            ? DevBridge.ConnectionService.getActivePairing()
            : null;
        if (session.ok && pairing && pairing.userId === session.userId) {
          try {
            const bridgeUrl = (DevBridge.Config && DevBridge.Config.LOCAL_BRIDGE_URL) || 'http://127.0.0.1:43117';
            const nonce =
              global.crypto && typeof global.crypto.randomUUID === 'function'
                ? global.crypto.randomUUID()
                : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            const res = await global.fetch(
              `${bridgeUrl}/v1/project/legacy-audit?projectId=${encodeURIComponent(projectId)}`,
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
            const data = await res.json().catch(() => null);
            if (res.ok && data && data.audit) {
              return { ok: true, readOnly: true, source: 'bridge', audit: data.audit };
            }
          } catch {
            // Fall through cleanly to local read-only analyzer without mutating state
          }
        }
      }

      if (!DevBridge.BriefParser || typeof DevBridge.BriefParser.analyzeLegacyProjectRequirements !== 'function') {
        return { ok: false, message: 'Brief analyzer not loaded.' };
      }
      const pTasks = s.tasks.filter((t) => t.projectId === projectId);
      const pReports = s.reports.filter((r) => r.projectId === projectId);
      const audit = DevBridge.BriefParser.analyzeLegacyProjectRequirements(prj, pTasks, pReports);
      return { ok: true, readOnly: true, source: 'local-readonly', audit };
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
