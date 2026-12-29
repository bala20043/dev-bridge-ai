import { preflightRestrictedProvider } from './provider-capabilities.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildRecoveryScopeDigest } from '../bridge/orchestrator.js';
import { computeRemainingProjectMs } from '../bridge/elapsed-time.js';
import {
  runDeterministicWorkspaceVerification,
  validateWorkerCommandBudgetForTask
} from '../bridge/real-engine-adapters.js';
import { probeWindowsIsolationCapability } from '../runtime/execution-policy.js';
import { resolveSandboxLauncherPath } from '../runtime/isolation-manager.js';
import {
  cleanupIsolatedWorkspace,
  createIsolatedWorkspaceCopy
} from '../runtime/workspace-sandbox.js';
import { verifyBackendFoundation } from '../verification/backend-verifier.js';
import { computeWorkspaceSourceFingerprint } from '../verification/evidence-verifier.js';
import {
  evaluateExecutionReadiness,
  findEligibleUnreviewedReport,
  resolveAuthoritativeBriefIdentity
} from './execution-readiness.js';
import {
  detectUnsupportedMandatoryChecks,
  parseProjectBrief,
  reconcileBackendTargetLayout,
  reconcileBriefVersions,
  suggestReconciledTargetFiles,
  validateProposedTargetFiles,
  type BriefReconciliationPreview
} from '../verification/index.js';

export interface RecoveryBriefEligibilityResult {
  briefReconciliation: BriefReconciliationPreview | null;
  eligible: boolean;
  code?: string;
  message?: string;
}

/**
 * Shared server-side eligibility check for recovery preflight and authorization.
 * Uses stored brief_spec.rawFeatures when project.raw_features is absent so valid large
 * briefs with one-line summaries do not false-positive, while rejecting real contradictions,
 * unresolved mandatory IDs, and ambiguous matches before any grant/claim/worker/charge.
 */
export function evaluateRecoveryBriefEligibility(params: {
  projectId: string;
  project: Record<string, unknown>;
  briefRevision: number;
  explicitLegacyRequirements?: ReadonlyArray<{ id: string; section?: string; sourceText: string; mandatory?: boolean }> | null;
}): RecoveryBriefEligibilityResult {
  const { project, projectId, briefRevision, explicitLegacyRequirements } = params;
  const storedSpec =
    project.brief_spec && typeof project.brief_spec === 'object'
      ? (project.brief_spec as Record<string, unknown>)
      : null;
  const storedSpecReqs =
    storedSpec && Array.isArray(storedSpec.requirements)
      ? (storedSpec.requirements as Array<{ id: string; section?: string; sourceText: string; mandatory?: boolean }>)
      : null;
  const projectRawFeatures = String(project.raw_features ?? '').trim();
  const storedRawFeatures = String(storedSpec?.rawFeatures ?? '').trim();
  const projectReqList = Array.isArray(project.requirements)
    ? (project.requirements as unknown[]).map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];

  // Detect real contradiction between project.requirements and storedBriefSpec when project.raw_features is missing
  const hasStoredSpec = Boolean(storedSpecReqs && storedSpecReqs.length > 0);
  const storedNormTexts = new Set(
    (storedSpecReqs ?? []).map((r) => String(r.sourceText ?? '').toLowerCase().replace(/\s+/g, ' ').trim())
  );
  const hasContradictoryProjectReq =
    hasStoredSpec &&
    !projectRawFeatures &&
    projectReqList.length > 0 &&
    projectReqList.some((line) => !storedNormTexts.has(line.toLowerCase().replace(/\s+/g, ' ').trim()));

  // Use the authoritative raw source: explicit project.raw_features when present;
  // otherwise project.requirements when it contradicts storedSpec; otherwise storedSpec.rawFeatures.
  const effectiveRawFeatures =
    projectRawFeatures || (hasContradictoryProjectReq ? projectReqList.join('\n') : storedRawFeatures);
  // Avoid duplicating lines that already appear in project.raw_features (which would create false ambiguous matches).
  const rawLinesLower = new Set(
    effectiveRawFeatures
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').toLowerCase().replace(/\s+/g, ' ').trim())
      .filter(Boolean)
  );
  const uniqueExtraFeatures = projectRawFeatures
    ? projectReqList.filter((line) => !rawLinesLower.has(line.toLowerCase().replace(/\s+/g, ' ').trim()))
    : [];

  const freshCurrentSpec = parseProjectBrief({
    projectId,
    name: String(project.name ?? ''),
    description: String(project.description ?? ''),
    rawFeatures: effectiveRawFeatures,
    featuresList: hasStoredSpec && !projectRawFeatures && !hasContradictoryProjectReq ? [] : uniqueExtraFeatures,
    instructions: String(project.additional_instructions ?? storedSpec?.instructions ?? ''),
    targetDurationMinutes: Number(project.target_duration_minutes ?? 0),
    revision: briefRevision
  });

  const legacySourceReqs = explicitLegacyRequirements ?? storedSpecReqs;
  const needsCheck =
    Boolean(explicitLegacyRequirements && explicitLegacyRequirements.length > 0) ||
    hasContradictoryProjectReq ||
    Boolean(
      legacySourceReqs &&
        legacySourceReqs.length > 0 &&
        effectiveRawFeatures &&
        legacySourceReqs.some((r) => !freshCurrentSpec.requirements.some((cr) => cr.id === r.id))
    );

  const briefReconciliation =
    needsCheck && legacySourceReqs && legacySourceReqs.length > 0
      ? reconcileBriefVersions(legacySourceReqs, freshCurrentSpec)
      : null;

  if (
    briefReconciliation &&
    (!briefReconciliation.safeToApply ||
      briefReconciliation.missingMandatoryLegacyIds.length > 0 ||
      briefReconciliation.ambiguousLegacyIds.length > 0)
  ) {
    return {
      briefReconciliation,
      eligible: false,
      code: 'BRIEF_RECONCILIATION_UNRESOLVED',
      message: `Recovery blocked: brief reconciliation has ${briefReconciliation.missingMandatoryLegacyIds.length} unresolved mandatory requirement(s) and ${briefReconciliation.ambiguousLegacyIds.length} ambiguous match(es).`
    };
  }

  return { briefReconciliation, eligible: true };
}
import type { ConnectionManager } from './connection-manager.js';
import type { EventManager } from './event-manager.js';
import {
  isTaskLeaseActive,
  readAuthoritativeWalletBalance
} from './execution-readiness.js';
import type { StateManager } from './state-manager.js';
import type { CoreResponse } from './types.js';
import type { WorkspaceManager } from './workspace-manager.js';

export class RecoveryManager {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly stateManager: StateManager;
  private readonly workspaceManager: WorkspaceManager;
  private readonly eventManager: EventManager;
  private readonly connectionManager?: ConnectionManager;

  public constructor(options: {
    supabaseUrl: string;
    publishableKey: string;
    fetchFn: typeof fetch;
    stateManager: StateManager;
    workspaceManager: WorkspaceManager;
    eventManager: EventManager;
    connectionManager?: ConnectionManager;
  }) {
    this.supabaseUrl = options.supabaseUrl.replace(/\/+$/, '');
    this.publishableKey = options.publishableKey;
    this.fetchFn = options.fetchFn;
    this.stateManager = options.stateManager;
    this.workspaceManager = options.workspaceManager;
    this.eventManager = options.eventManager;
    this.connectionManager = options.connectionManager;
  }

  public async runRecovery(
    userId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const projectId =
      typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
    const rpcRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/recover_stale_task_leases`, {
      method: 'POST',
      headers: {
        apikey: this.publishableKey,
        Authorization: bearer,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_project_id: projectId })
    });
    const recoveredLeases = await rpcRes.json().catch(() => 0);
    const interruptedWorkersCleaned = this.stateManager.clearUserInflightMarkers(userId);
    if (projectId) {
      this.eventManager.appendProjectLog(userId, projectId, {
        eventType: 'RESTART_RECOVERY',
        summary: `Recovered ${Number(recoveredLeases || 0)} stale lease(s) and cleaned ${interruptedWorkersCleaned} interrupted worker marker(s).`,
        metadata: { recoveredLeases, interruptedWorkersCleaned }
      });
    }
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        recoveredLeases: Number(recoveredLeases || 0),
        interruptedWorkersCleaned
      }
    };
  }

  public async preflightTaskRecovery(
    verifiedUserId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const userId = String(body.userId ?? verifiedUserId ?? '').trim();
    const projectId = String(body.projectId ?? '').trim();
    const taskId = String(body.taskId ?? '').trim();
    if (!bearer || !projectId || !taskId) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', message: 'Authorization, projectId, and taskId are required.' }
      };
    }
    const pairedPreWs = this.stateManager.readUserWorkspaces(verifiedUserId)[projectId];
    if (!pairedPreWs || !String(pairedPreWs.workspacePath ?? '').trim()) {
      return {
        ok: false,
        status: 403,
        body: {
          ok: false,
          code: 'WORKSPACE_NOT_AUTHORIZED',
          message:
            'Local workspace folder must be explicitly authorized for this signed-in account and project before recovery.'
        }
      };
    }

    const headers = { apikey: this.publishableKey, Authorization: bearer };
    const [projRes, taskRes, repRes, revRes] = await Promise.all([
      this.fetchFn(`${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=attempt_number.desc`, { headers }),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=review_timestamp.desc,id.desc`, { headers })
    ]);
    const projectsRaw = await projRes.json().catch(() => null);
    const tasksRaw = await taskRes.json().catch(() => null);
    const reportsRaw = await repRes.json().catch(() => null);
    const reviewsRaw = await revRes.json().catch(() => null);

    if (!projRes.ok || !Array.isArray(projectsRaw) || !taskRes.ok || !Array.isArray(tasksRaw)) {
      const detail =
        (projectsRaw && typeof projectsRaw === 'object' && 'message' in projectsRaw && String((projectsRaw as Record<string, unknown>).message)) ||
        (tasksRaw && typeof tasksRaw === 'object' && 'message' in tasksRaw && String((tasksRaw as Record<string, unknown>).message)) ||
        `HTTP ${projRes.status}/${taskRes.status}`;
      return {
        ok: false,
        status: projRes.ok && taskRes.ok ? 404 : 502,
        body: {
          ok: false,
          code: projRes.ok && taskRes.ok ? 'TASK_NOT_FOUND_OR_UNAUTHORIZED' : 'CLOUD_READ_FAILED',
          message: 'Failed to load task or project details from Supabase.',
          technicalDetails: detail
        }
      };
    }
    if (!repRes.ok || !Array.isArray(reportsRaw) || !revRes.ok || !Array.isArray(reviewsRaw)) {
      const detail =
        (reportsRaw && typeof reportsRaw === 'object' && 'message' in reportsRaw && String((reportsRaw as Record<string, unknown>).message)) ||
        (reviewsRaw && typeof reviewsRaw === 'object' && 'message' in reviewsRaw && String((reviewsRaw as Record<string, unknown>).message)) ||
        `HTTP ${repRes.status}/${revRes.status}`;
      return {
        ok: false,
        status: 502,
        body: {
          ok: false,
          code: 'CLOUD_READ_FAILED',
          message: 'Failed to load task reports or reviews from Supabase before recovery preflight.',
          technicalDetails: detail
        }
      };
    }

    const projects = projectsRaw as Array<Record<string, unknown>>;
    const tasks = tasksRaw as Array<Record<string, unknown>>;
    const reports = reportsRaw as Array<Record<string, unknown>>;
    const reviews = reviewsRaw as Array<Record<string, unknown>>;
    if (!projects[0] || !tasks[0]) {
      return {
        ok: false,
        status: 404,
        body: {
          ok: false,
          code: 'TASK_NOT_FOUND_OR_UNAUTHORIZED',
          message: 'Task or project not found for the signed-in account.'
        }
      };
    }
    const project = projects[0];
    if (userId && String(project.owner_id ?? '') !== userId) {
      return {
        ok: false,
        status: 403,
        body: { ok: false, code: 'WRONG_ACCOUNT', message: 'Project belongs to a different account.' }
      };
    }

    const task = tasks[0];
    const currentTargets = Array.isArray(task.target_files)
      ? (task.target_files as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
      : [];
    const hasExplicitProposed = Array.isArray(body.proposedTargetFiles) && body.proposedTargetFiles.length > 0;
    const rawProposedTargets = hasExplicitProposed
      ? (body.proposedTargetFiles as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
      : currentTargets;
    const briefRevision = Math.max(1, Number(task.brief_revision ?? project.brief_revision ?? 1));
    const currentAttempt = Math.max(0, Number(task.attempt_number ?? 0));
    const preBriefId = resolveAuthoritativeBriefIdentity({
      project,
      task,
      expectedProjectId: projectId,
      expectedOwnerId: verifiedUserId,
      requireHash: false
    });
    const reviewedIds = new Set(reviews.map((rv) => String(rv.report_id ?? '')).filter(Boolean));
    const unreviewedSavedReport = preBriefId.ok
      ? findEligibleUnreviewedReport(reports, {
          taskId,
          projectId,
          ownerId: verifiedUserId,
          currentAttempt,
          currentBriefRevision: preBriefId.briefRevision,
          currentBriefHash: preBriefId.briefHash || undefined,
          requiredRequirementIds: Array.isArray(task.requirement_ids)
            ? task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
            : [],
          reviewedReportIds: reviewedIds
        })
      : null;

    const wsCheck = this.workspaceManager.verifyAuthorizedRecoveryWorkspace(
      verifiedUserId,
      projectId,
      project,
      body.workspacePath
    );
    if (!wsCheck.ok) return wsCheck.response;
    const wsPath = wsCheck.canonicalPath;

    if (hasExplicitProposed || currentTargets.length > 0) {
      const targetsToValidate = hasExplicitProposed ? rawProposedTargets : currentTargets;
      const targetCheck = validateProposedTargetFiles(wsPath, targetsToValidate);
      if (
        !targetCheck.ok &&
        (hasExplicitProposed || targetCheck.rejected.some((r) => /unsafe|traversal|data\//i.test(r.reason)))
      ) {
        if (hasExplicitProposed) {
          return {
            ok: false,
            status: 400,
            body: {
              ok: false,
              code: targetCheck.rejected.some((r) => /data\//i.test(r.reason))
                ? 'RUNTIME_DATA_TARGET_FORBIDDEN'
                : 'INVALID_TARGET_FILES',
              message:
                targetCheck.rejected.map((r) => `${r.pattern}: ${r.reason}`).join('; ') ||
                'Invalid proposed target_files.'
            }
          };
        }
      }
    }

    const currentLayoutCheck =
      wsPath && fs.existsSync(wsPath) && currentTargets.length > 0
        ? reconcileBackendTargetLayout(wsPath, currentTargets)
        : null;
    const proposedTargetFiles =
      !hasExplicitProposed &&
      wsPath &&
      currentLayoutCheck &&
      !currentLayoutCheck.ok &&
      currentLayoutCheck.mode === 'reconciled_mismatch'
        ? suggestReconciledTargetFiles(wsPath, currentTargets, currentLayoutCheck)
        : rawProposedTargets;
    const layoutCheck =
      wsPath && fs.existsSync(wsPath) && proposedTargetFiles.length > 0
        ? reconcileBackendTargetLayout(wsPath, proposedTargetFiles)
        : null;

    const briefSpec =
      project.brief_spec && typeof project.brief_spec === 'object'
        ? (project.brief_spec as ReturnType<typeof parseProjectBrief>)
        : parseProjectBrief({
            projectId,
            name: String(project.name ?? ''),
            description: String(project.description ?? ''),
            rawFeatures: String(project.raw_features ?? ''),
            featuresList: Array.isArray(project.requirements)
              ? (project.requirements as unknown[]).map(String)
              : [],
            instructions: String(project.additional_instructions ?? ''),
            targetDurationMinutes: Number(project.target_duration_minutes ?? 0),
            revision: briefRevision
          });
    const budgetEval = validateWorkerCommandBudgetForTask({
      task: { ...task, target_files: proposedTargetFiles },
      briefSpec,
      workspacePath: wsPath || 'local',
      attemptNumber: currentAttempt + 1,
      reviewSummary: reviews[0] ? String(reviews[0].review_summary ?? '') : undefined,
      requestedCorrections:
        reviews[0] && Array.isArray(reviews[0].requested_corrections)
          ? (reviews[0].requested_corrections as unknown[]).map(String)
          : undefined,
      stepTimeoutMs: 600_000,
      antigravityExecutable: process.env.DEVBRIDGE_AGY_PATH
    });
    const reqCtx = {
      valid: budgetEval.contextValid,
      missingRequirementIds: budgetEval.missingRequirementIds,
      overflow: budgetEval.contextOverflow
    };
    const commandBudget = {
      ok: budgetEval.ok,
      estimatedLength: budgetEval.estimatedLength,
      limit: budgetEval.limit,
      hardLimit: budgetEval.hardLimit,
      reason: budgetEval.reason,
      cliAvailable: budgetEval.cliAvailable
    };
    const scopeDigest = buildRecoveryScopeDigest({
      projectId,
      taskId,
      briefRevision,
      lastReviewedAttempt: currentAttempt,
      targetFiles: proposedTargetFiles
    });

    // Read-only brief reconciliation preview & eligibility check (zero mutation, zero debit, zero retry).
    const explicitLegacyReqs = Array.isArray(body.legacyRequirements)
      ? (body.legacyRequirements as Array<{ id: string; section?: string; sourceText: string; mandatory?: boolean }>)
      : null;
    const briefEligibility = evaluateRecoveryBriefEligibility({
      projectId,
      project,
      briefRevision,
      explicitLegacyRequirements: explicitLegacyReqs
    });
    const briefReconciliation = briefEligibility.briefReconciliation;
    const isolationCapability = probeWindowsIsolationCapability();
    const unsupportedMandatoryChecks = detectUnsupportedMandatoryChecks(task, briefSpec, {
      osSandboxAvailable: isolationCapability.osSandboxAvailable
    });
    const [walletRead, providerCheck] = await Promise.all([
      readAuthoritativeWalletBalance(this.fetchFn, this.supabaseUrl, headers, verifiedUserId),
      this.connectionManager
        ? this.connectionManager.verifyProviderRespectingPreference('antigravity', verifiedUserId, { explicitConnect: false })
        : Promise.resolve(null)
    ]);
    const manuallyDisconnected = this.connectionManager
      ? this.connectionManager.getPreferences(verifiedUserId).antigravity.manuallyDisconnected
      : false;
    await preflightRestrictedProvider(providerCheck);
    const readiness = evaluateExecutionReadiness({
      userId: verifiedUserId,
      sessionValid: true,
      isAuthoritative: true,
      projectId,
      projectRequired: true,
      projectFound: true,
      ownershipValid: true,
      projectStatus: typeof project.status === 'string' ? project.status : undefined,
      remainingProjectMs: computeRemainingProjectMs(project, Date.now()),
      taskId,
      taskFound: true,
      taskStatus: typeof task.status === 'string' ? task.status : undefined,
      attemptNumber: currentAttempt,
      hasActiveCompetingLease: isTaskLeaseActive(task, Date.now()),
      hasUnreviewedSavedReport: Boolean(unreviewedSavedReport),
      executionMode: 'billable_recovery',
      provider: 'antigravity',
      providerCheck,
      manuallyDisconnected,
      workspacePath: wsPath,
      workspaceAuthorized: Boolean(wsPath && fs.existsSync(wsPath)),
      briefSpec,
      briefValid: briefEligibility.eligible,
      requirementsResolved: reqCtx.valid && briefEligibility.eligible,
      task,
      commandBudgetValid: commandBudget.ok,
      creditBalanceReadOk: walletRead.creditBalanceReadOk,
      availableCredits: walletRead.availableCredits,
      verificationOnlyCandidate: true,
      requirePreventiveSandbox: true
    });
    const devbridgeFilesTag = `[devbridge:files=${proposedTargetFiles.join(',')}]`;
    const normCurrent = currentTargets.map((f) => f.replace(/\\/g, '/')).filter(Boolean);
    const normProposed = proposedTargetFiles.map((f) => f.replace(/\\/g, '/')).filter(Boolean);
    const targetReconciliationRequired =
      JSON.stringify([...normCurrent].sort()) !== JSON.stringify([...normProposed].sort());

    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        noCharge: true,
        zeroWorkers: true,
        projectId,
        taskId,
        workspacePath: wsPath || null,
        taskVersion: Number(task.version ?? 1),
        currentStatus: String(task.status ?? ''),
        currentAttempt,
        nextAuthorizedAttempt: currentAttempt + 1,
        briefRevision,
        currentTargetFiles: currentTargets,
        proposedTargetFiles,
        devbridgeFilesTag,
        isolationCapability,
        readiness,
        canAuthorizeRecovery: readiness.canAuthorizeRecovery,
        targetReconciliationRequired,
        scopeDigest,
        hasUnreviewedSavedReport: Boolean(unreviewedSavedReport),
        unreviewedReport: unreviewedSavedReport,
        latestReview: reviews[0] ?? null,
        latestReport: reports[0] ?? null,
        currentLayoutCheck,
        layoutCheck,
        missingRequirementIds: reqCtx.missingRequirementIds,
        briefReconciliation,
        unsupportedMandatoryChecks,
        blockedByUnsupportedChecks: unsupportedMandatoryChecks.length > 0,
        contextOverflow: reqCtx.overflow,
        commandBudget,
        requiresExplicitGrant: !unreviewedSavedReport && unsupportedMandatoryChecks.length === 0 && currentAttempt >= 2,
        recommendedAction: unreviewedSavedReport
          ? 'Review the saved unreviewed report before spending credits on a new worker call.'
          : unsupportedMandatoryChecks.length > 0
            ? `Recovery blocked: ${unsupportedMandatoryChecks.length} mandatory requirement(s) cannot be independently verified right now (${unsupportedMandatoryChecks.map((u) => u.requirementId).join(', ')}). Task remains blocked with no billable attempt authorized.`
            : briefReconciliation &&
                (briefReconciliation.missingMandatoryLegacyIds.length > 0 ||
                  briefReconciliation.ambiguousLegacyIds.length > 0)
              ? 'Review the read-only brief reconciliation preview; unresolved or ambiguous requirements require explicit approval before changing bindings.'
              : !reqCtx.valid
                ? 'Restore missing canonical brief requirement context before authorizing recovery.'
            : !commandBudget.ok
              ? commandBudget.reason
              : targetReconciliationRequired
                ? `Approve reconciled target_files (${normProposed.join(', ')}) and confirm one potentially billable attempt (${currentAttempt + 1}), then click Resume separately.`
                : currentLayoutCheck && !currentLayoutCheck.ok
                  ? currentLayoutCheck.recommendedAction
                  : currentAttempt >= 2
                    ? `Confirm one potentially billable attempt (${currentAttempt + 1}), then click Resume separately.`
                    : 'Resume normally once connections are ready.'
      }
    };
  }

  public async authorizeTaskRecovery(
    verifiedUserId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    if (!bearer) {
      return {
        ok: false,
        status: 401,
        body: { ok: false, code: 'AUTHENTICATION_REQUIRED', message: 'Authentication required.' }
      };
    }
    if (body.userConfirmedBillableAttempt !== true) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          code: 'EXPLICIT_CONSENT_REQUIRED',
          message: 'Explicit user consent for one potentially billable attempt is required.'
        }
      };
    }
    const projectId = String(body.projectId ?? '').trim();
    const taskId = String(body.taskId ?? '').trim();
    const briefRevision = Number(body.briefRevision ?? 0);
    const expectedVersion = Number(body.expectedVersion ?? 0);
    const lastReviewedAttempt = Number(body.lastReviewedAttempt ?? -1);
    const scopeDigest = String(body.scopeDigest ?? '').trim();
    const proposedTargetFiles = Array.isArray(body.proposedTargetFiles)
      ? (body.proposedTargetFiles as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
      : [];
    if (
      !projectId ||
      !taskId ||
      briefRevision < 1 ||
      expectedVersion < 1 ||
      lastReviewedAttempt < 0 ||
      scopeDigest.length < 16
    ) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          code: 'INVALID_REQUEST',
          message:
            'Missing authoritative recovery metadata (projectId, taskId, expectedVersion, briefRevision, lastReviewedAttempt, scopeDigest).'
        }
      };
    }

    const pairedAuthWs = this.stateManager.readUserWorkspaces(verifiedUserId)[projectId];
    if (!pairedAuthWs || !String(pairedAuthWs.workspacePath ?? '').trim()) {
      return {
        ok: false,
        status: 403,
        body: {
          ok: false,
          code: 'WORKSPACE_NOT_AUTHORIZED',
          message:
            'Local workspace folder must be explicitly authorized for this signed-in account and project before recovery.'
        }
      };
    }

    const headers = {
      apikey: this.publishableKey,
      Authorization: bearer,
      'Content-Type': 'application/json'
    };
    const [authProjRes, authTaskRes, authRepRes, authRevRes] = await Promise.all([
      this.fetchFn(`${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=attempt_number.desc`, { headers }),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=review_timestamp.desc,id.desc`, { headers })
    ]);
    const authProjRows = await authProjRes.json().catch(() => null);
    const authTaskRows = await authTaskRes.json().catch(() => null);
    const authRepRows = await authRepRes.json().catch(() => null);
    const authRevRows = await authRevRes.json().catch(() => null);
    if (
      !authProjRes.ok ||
      !Array.isArray(authProjRows) ||
      !authProjRows[0] ||
      !authTaskRes.ok ||
      !Array.isArray(authTaskRows) ||
      !authTaskRows[0] ||
      !authRepRes.ok ||
      !Array.isArray(authRepRows) ||
      !authRevRes.ok ||
      !Array.isArray(authRevRows)
    ) {
      return {
        ok: false,
        status: 502,
        body: {
          ok: false,
          code: 'CLOUD_READ_FAILED',
          message:
            'Could not verify authoritative task state, reports, and reviews before recovery authorization.'
        }
      };
    }

    const authProj = authProjRows[0] as Record<string, unknown>;
    if (String(authProj.owner_id ?? '') !== verifiedUserId) {
      return {
        ok: false,
        status: 403,
        body: { ok: false, code: 'WRONG_ACCOUNT', message: 'Project belongs to a different account.' }
      };
    }
    const authTask = authTaskRows[0] as Record<string, unknown>;
    const authReports = authRepRows as Array<Record<string, unknown>>;
    const authReviews = authRevRows as Array<Record<string, unknown>>;

    const wsCheck = this.workspaceManager.verifyAuthorizedRecoveryWorkspace(
      verifiedUserId,
      projectId,
      authProj,
      body.workspacePath
    );
    if (!wsCheck.ok) return wsCheck.response;
    const wsPath = wsCheck.canonicalPath;

    const dbBriefRev = Math.max(1, Number(authTask.brief_revision ?? authProj.brief_revision ?? 1));
    const dbAttempt = Math.max(0, Number(authTask.attempt_number ?? 0));
    if (dbBriefRev !== briefRevision) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'STALE_BRIEF_REVISION',
          message: `Stale briefRevision: expected ${dbBriefRev}, got ${briefRevision}.`
        }
      };
    }
    if (dbAttempt !== lastReviewedAttempt) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'STALE_RECOVERY_ATTEMPT',
          message: `Stale attempt: expected ${dbAttempt}, got ${lastReviewedAttempt}.`
        }
      };
    }

    // Re-evaluate brief reconciliation eligibility at authorization time before issuing any grant or charge.
    const authLegacyReqs = Array.isArray(body.legacyRequirements)
      ? (body.legacyRequirements as Array<{ id: string; section?: string; sourceText: string; mandatory?: boolean }>)
      : null;
    const authBriefEligibility = evaluateRecoveryBriefEligibility({
      projectId,
      project: authProj,
      briefRevision: dbBriefRev,
      explicitLegacyRequirements: authLegacyReqs
    });
    if (!authBriefEligibility.eligible) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: authBriefEligibility.code ?? 'BRIEF_RECONCILIATION_UNRESOLVED',
          message: authBriefEligibility.message ?? 'Recovery blocked by unresolved brief reconciliation.',
          briefReconciliation: authBriefEligibility.briefReconciliation
        }
      };
    }

    // Re-evaluate unsupported mandatory checks at authorization time before issuing any grant or charge.
    const unsupportedBriefSpec =
      authProj.brief_spec && typeof authProj.brief_spec === 'object'
        ? (authProj.brief_spec as ReturnType<typeof parseProjectBrief>)
        : null;
    const authIsolationCap = probeWindowsIsolationCapability();
    const authUnsupported = detectUnsupportedMandatoryChecks(authTask, unsupportedBriefSpec, {
      osSandboxAvailable: authIsolationCap.osSandboxAvailable
    });
    if (authUnsupported.length > 0) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'UNSUPPORTED_MANDATORY_CHECK',
          message: `Cannot authorize billable recovery: ${authUnsupported.length} mandatory requirement(s) cannot be independently verified (${authUnsupported.map((u) => u.requirementId).join(', ')}).`,
          unsupportedMandatoryChecks: authUnsupported
        }
      };
    }

    // Check authoritative project lifecycle and duration before issuing any recovery grant.
    const authProjectStatus = String(authProj.status ?? '').toUpperCase();
    if (authProjectStatus === 'COMPLETED' || authProjectStatus === 'VERIFIED_COMPLETE' || authProjectStatus === 'CANCELLED') {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: `PROJECT_${authProjectStatus}`,
          message: `Cannot authorize recovery: project is ${authProjectStatus.toLowerCase()}.`
        }
      };
    }
    const authRemainingMs = computeRemainingProjectMs(authProj, Date.now());
    if (authRemainingMs !== null && authRemainingMs <= 0) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'PROJECT_TIME_EXHAUSTED',
          message: 'Cannot authorize recovery: the selected project development duration has elapsed.'
        }
      };
    }

    const currentTaskTargets = Array.isArray(authTask.target_files)
      ? (authTask.target_files as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
      : [];
    const effectiveTargetsRaw =
      proposedTargetFiles.length > 0 ? proposedTargetFiles : currentTaskTargets;
    const targetCheck = validateProposedTargetFiles(wsPath, effectiveTargetsRaw);
    if (!targetCheck.ok) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          code: targetCheck.rejected.some((r) => /data\//i.test(r.reason))
            ? 'RUNTIME_DATA_TARGET_FORBIDDEN'
            : 'INVALID_TARGET_FILES',
          message:
            targetCheck.rejected.map((r) => `${r.pattern}: ${r.reason}`).join('; ') ||
            'Invalid or unsafe target_files.'
        }
      };
    }
    const effectiveTargets = targetCheck.normalized;

    const computedScopeDigest = buildRecoveryScopeDigest({
      projectId,
      taskId,
      briefRevision: dbBriefRev,
      lastReviewedAttempt: dbAttempt,
      targetFiles: effectiveTargets
    });
    if (scopeDigest !== computedScopeDigest) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'RECOVERY_SCOPE_MISMATCH',
          message:
            'Recovery scope digest does not match validated targets, brief revision, or attempt state. Re-run preflight.'
        }
      };
    }

    const normSet = (arr: string[]) =>
      Array.from(
        new Set(
          arr
            .map((f) => f.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
            .filter(Boolean)
        )
      ).sort();
    const targetsDiffer =
      JSON.stringify(normSet(currentTaskTargets)) !== JSON.stringify(normSet(effectiveTargets));
    if (targetsDiffer && body.approveTargetReconciliation !== true) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          code: 'TARGET_RECONCILIATION_APPROVAL_REQUIRED',
          message: 'Changing target_files requires explicit approveTargetReconciliation=true.'
        }
      };
    }
    if (effectiveTargets.length > 0 && targetsDiffer) {
      const postLayout = reconcileBackendTargetLayout(wsPath, effectiveTargets);
      if (!postLayout.ok) {
        return {
          ok: false,
          status: 409,
          body: { ok: false, code: 'UNRESOLVED_TARGET_LAYOUT', message: postLayout.reason }
        };
      }
    }

    const authBriefSpec =
      authProj.brief_spec && typeof authProj.brief_spec === 'object'
        ? (authProj.brief_spec as ReturnType<typeof parseProjectBrief>)
        : parseProjectBrief({
            projectId,
            name: String(authProj.name ?? ''),
            description: String(authProj.description ?? ''),
            rawFeatures: String(authProj.raw_features ?? ''),
            featuresList: Array.isArray(authProj.requirements)
              ? (authProj.requirements as unknown[]).map(String)
              : [],
            instructions: String(authProj.additional_instructions ?? ''),
            targetDurationMinutes: Number(authProj.target_duration_minutes ?? 0),
            revision: dbBriefRev
          });
    const authBudget = validateWorkerCommandBudgetForTask({
      task: { ...authTask, target_files: effectiveTargets },
      briefSpec: authBriefSpec,
      workspacePath: wsPath,
      attemptNumber: dbAttempt + 1,
      reviewSummary: authReviews[0] ? String(authReviews[0].review_summary ?? '') : undefined,
      requestedCorrections:
        authReviews[0] && Array.isArray(authReviews[0].requested_corrections)
          ? (authReviews[0].requested_corrections as unknown[]).map(String)
          : undefined,
      stepTimeoutMs: 600_000,
      antigravityExecutable: process.env.DEVBRIDGE_AGY_PATH
    });
    if (!authBudget.contextValid) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'MISSING_BRIEF_CONTEXT',
          message: `Canonical brief context missing requirement IDs: ${authBudget.missingRequirementIds.join(', ')}`
        }
      };
    }
    if (!authBudget.ok) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'WORKER_COMMAND_LINE_TOO_LONG',
          message: authBudget.reason ?? 'Recovery prompt exceeds Windows command-line limit.'
        }
      };
    }

    const authBriefId = resolveAuthoritativeBriefIdentity({
      project: authProj,
      task: authTask,
      expectedProjectId: projectId,
      expectedOwnerId: verifiedUserId,
      requireHash: false
    });
    if (!authBriefId.ok) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: authBriefId.code,
          message: authBriefId.message,
          grantIssued: false,
          chargedCredits: 0
        }
      };
    }
    const reviewedIds = new Set(authReviews.map((rv) => String(rv.report_id ?? '')).filter(Boolean));
    const hasUnreviewed = Boolean(
      findEligibleUnreviewedReport(authReports, {
        taskId,
        projectId,
        ownerId: verifiedUserId,
        currentAttempt: dbAttempt,
        currentBriefRevision: authBriefId.briefRevision,
        currentBriefHash: authBriefId.briefHash || undefined,
        requiredRequirementIds: Array.isArray(authTask.requirement_ids)
          ? authTask.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
          : [],
        reviewedReportIds: reviewedIds
      })
    );
    if (hasUnreviewed) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'UNREVIEWED_REPORT_EXISTS',
          message: 'A saved report is awaiting review. Review it before authorizing another billable attempt.'
        }
      };
    }

    const idemKey =
      String(body.idempotencyKey ?? '').trim() ||
      `recovery:${taskId}:r${dbBriefRev}:a${dbAttempt + 1}:${computedScopeDigest.slice(0, 12)}:${crypto.randomUUID()}`;

    // Authoritative pre-grant readiness enforcement: NEVER invoke authorize_task_recovery_tx
    // (or reconcile target_files / bump task version) when canAuthorizeRecovery !== true.
    const [authWalletRead, authProviderCheck] = await Promise.all([
      readAuthoritativeWalletBalance(this.fetchFn, this.supabaseUrl, headers, verifiedUserId),
      this.connectionManager
        ? this.connectionManager.verifyProviderRespectingPreference('antigravity', verifiedUserId, { explicitConnect: false })
        : Promise.resolve(null)
    ]);
    const authManualDisconnect = this.connectionManager
      ? this.connectionManager.getPreferences(verifiedUserId).antigravity.manuallyDisconnected
      : false;
    await preflightRestrictedProvider(authProviderCheck);
    const authReadiness = evaluateExecutionReadiness({
      userId: verifiedUserId,
      sessionValid: true,
      isAuthoritative: true,
      projectId,
      projectRequired: true,
      projectFound: true,
      ownershipValid: true,
      projectStatus: typeof authProj.status === 'string' ? authProj.status : undefined,
      remainingProjectMs: computeRemainingProjectMs(authProj, Date.now()),
      taskId,
      taskFound: true,
      taskStatus: typeof authTask.status === 'string' ? authTask.status : undefined,
      attemptNumber: dbAttempt,
      hasActiveCompetingLease: isTaskLeaseActive(authTask, Date.now()),
      hasUnreviewedSavedReport: hasUnreviewed,
      executionMode: 'billable_recovery',
      provider: 'antigravity',
      providerCheck: authProviderCheck,
      manuallyDisconnected: authManualDisconnect,
      workspacePath: wsPath,
      workspaceAuthorized: Boolean(wsPath && fs.existsSync(wsPath)),
      briefSpec: authBriefSpec,
      briefValid: authBriefEligibility.eligible,
      requirementsResolved: authBudget.contextValid && authBriefEligibility.eligible,
      task: { ...authTask, target_files: effectiveTargets },
      commandBudgetValid: authBudget.ok,
      creditBalanceReadOk: authWalletRead.creditBalanceReadOk,
      availableCredits: authWalletRead.availableCredits,
      requirePreventiveSandbox: true
    });
    if (!authReadiness.canAuthorizeRecovery) {
      const primary = authReadiness.blockingReasons[0];
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: primary?.code ?? 'EXECUTION_NOT_READY',
          message:
            primary?.message ??
            'Recovery authorization blocked: execution readiness requirements are not satisfied.',
          blockingReasons: authReadiness.blockingReasons,
          recommendedActions: authReadiness.recommendedActions,
          readiness: authReadiness,
          grantIssued: false,
          grantConsumed: false,
          chargedCredits: 0
        }
      };
    }

    const grantCheckRes = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/task_recovery_grants?project_id=eq.${encodeURIComponent(projectId)}&task_id=eq.${encodeURIComponent(taskId)}&select=*`,
      { headers }
    ).catch(() => null);
    if (grantCheckRes && grantCheckRes.ok) {
      const grantRowsRaw = await grantCheckRes.json().catch(() => null);
      if (Array.isArray(grantRowsRaw)) {
        const grantRows = grantRowsRaw as Array<Record<string, unknown>>;
        const existingByKey = grantRows.find((g) => String(g.idempotency_key ?? '') === idemKey);
        if (existingByKey) {
          const st = String(existingByKey.status ?? '');
          const exp = existingByKey.expires_at
            ? Date.parse(String(existingByKey.expires_at)) <= Date.now()
            : false;
          if (st === 'EXPIRED' || (st === 'AUTHORIZED' && exp)) {
            return { ok: false, status: 409, body: { ok: false, code: 'RECOVERY_GRANT_EXPIRED', message: 'RECOVERY_GRANT_EXPIRED' } };
          }
          if (st === 'CANCELLED') {
            return { ok: false, status: 409, body: { ok: false, code: 'RECOVERY_GRANT_CANCELLED', message: 'RECOVERY_GRANT_CANCELLED' } };
          }
          if (st === 'CONSUMED') {
            return { ok: false, status: 409, body: { ok: false, code: 'RECOVERY_GRANT_ALREADY_CONSUMED', message: 'RECOVERY_GRANT_ALREADY_CONSUMED' } };
          }
          const approvedVer =
            existingByKey.approved_task_version === null ||
            existingByKey.approved_task_version === undefined
              ? NaN
              : Number(existingByKey.approved_task_version);
          if (!Number.isFinite(approvedVer) || approvedVer !== Number(authTask.version ?? -1)) {
            return { ok: false, status: 409, body: { ok: false, code: 'STALE_APPROVED_TASK_VERSION', message: 'STALE_APPROVED_TASK_VERSION' } };
          }
          if (
            String(existingByKey.scope_digest ?? '') !== computedScopeDigest ||
            Number(existingByKey.brief_revision ?? 0) !== dbBriefRev ||
            Number(existingByKey.last_reviewed_attempt ?? -1) !== dbAttempt
          ) {
            return { ok: false, status: 409, body: { ok: false, code: 'RECOVERY_GRANT_MISMATCH', message: 'RECOVERY_GRANT_MISMATCH' } };
          }
        } else {
          const activeDup = grantRows.find(
            (g) =>
              Number(g.authorized_attempt ?? 0) === dbAttempt + 1 &&
              String(g.status ?? '') === 'AUTHORIZED' &&
              (!g.expires_at || Date.parse(String(g.expires_at)) > Date.now()) &&
              g.approved_task_version !== null &&
              g.approved_task_version !== undefined &&
              Number(g.approved_task_version) === Number(authTask.version ?? -1)
          );
          if (activeDup) {
            return { ok: false, status: 409, body: { ok: false, code: 'RECOVERY_GRANT_ALREADY_ACTIVE', message: 'RECOVERY_GRANT_ALREADY_ACTIVE' } };
          }
        }
      }
    }

    const txRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/authorize_task_recovery_tx`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_project_id: projectId,
        p_task_id: taskId,
        p_expected_version: expectedVersion,
        p_brief_revision: dbBriefRev,
        p_last_reviewed_attempt: dbAttempt,
        p_scope_digest: computedScopeDigest,
        p_reason: String(body.reason ?? 'User-authorized recovery attempt after preflight'),
        p_idempotency_key: idemKey,
        p_target_files: effectiveTargets,
        p_approve_target_reconciliation: Boolean(body.approveTargetReconciliation),
        p_ttl_seconds: Number(body.ttlSeconds ?? 900)
      })
    });
    const txData = (await txRes.json().catch(() => ({}))) as {
      grant?: Record<string, unknown>;
      task?: Record<string, unknown>;
      idempotentReplay?: boolean;
      message?: string;
    };
    if (!txRes.ok || !txData || !txData.grant) {
      const msg = String(txData?.message ?? 'Recovery authorization rejected.');
      const isMissing = txRes.status === 404 || /does not exist|schema cache/i.test(msg);
      return {
        ok: false,
        status: isMissing ? 503 : 409,
        body: {
          ok: false,
          code: isMissing
            ? 'RECOVERY_MIGRATION_REQUIRED'
            : /TARGET_RECONCILIATION|UNSAFE_TARGET|RUNTIME_DATA_TARGET|INVALID_TARGET/i.test(msg)
              ? 'TARGET_RECONCILIATION_FAILED'
              : 'RECOVERY_GRANT_REJECTED',
          message: msg
        }
      };
    }
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        grant: txData.grant,
        task: txData.task ?? authTask,
        idempotentReplay: Boolean(txData.idempotentReplay),
        requiresManualResume: true
      }
    };
  }

  public async cancelTaskRecovery(
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const grantId = String(body.grantId ?? '').trim();
    if (!bearer || !grantId) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', message: 'Authorization and grantId are required.' }
      };
    }
    const cancelRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/cancel_task_recovery_grant`, {
      method: 'POST',
      headers: {
        apikey: this.publishableKey,
        Authorization: bearer,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_grant_id: grantId })
    });
    const cancelData = (await cancelRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!cancelRes.ok) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'RECOVERY_CANCEL_FAILED',
          message: String(cancelData.message ?? 'Could not cancel recovery grant.')
        }
      };
    }
    return { ok: true, status: 200, body: { ok: true, grant: cancelData } };
  }

  /**
   * Read-only brief reconciliation preview (zero DB writes, zero workers, zero credit charges).
   */
  public async previewBriefReconciliation(
    verifiedUserId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const projectId = String(body.projectId ?? '').trim();
    if (!bearer || !projectId) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', message: 'Authorization and projectId are required.' }
      };
    }
    const headers = { apikey: this.publishableKey, Authorization: bearer };
    const [projRes, taskRes] = await Promise.all([
      this.fetchFn(`${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/tasks?project_id=eq.${encodeURIComponent(projectId)}&select=*`, { headers })
    ]);
    const projRows = await projRes.json().catch(() => null);
    const taskRows = await taskRes.json().catch(() => null);
    const project = Array.isArray(projRows) ? (projRows[0] as Record<string, unknown> | undefined) : undefined;
    if (!projRes.ok || !project) {
      return { ok: false, status: 404, body: { ok: false, code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } };
    }
    if (String(project.owner_id ?? '') && String(project.owner_id ?? '') !== verifiedUserId) {
      return { ok: false, status: 403, body: { ok: false, code: 'ACCOUNT_MISMATCH', message: 'Project ownership mismatch.' } };
    }
    const tasks = Array.isArray(taskRows) ? (taskRows as Array<Record<string, unknown>>) : [];
    const briefRevision = Math.max(1, Number(project.brief_revision ?? 1));
    const eligibility = evaluateRecoveryBriefEligibility({
      projectId,
      project,
      briefRevision,
      explicitLegacyRequirements: Array.isArray(body.legacyRequirements)
        ? (body.legacyRequirements as Array<{ id: string; section?: string; sourceText: string; mandatory?: boolean }>)
        : null
    });
    const preview = eligibility.briefReconciliation;
    const mapByLegacy = new Map((preview?.mappings ?? []).map((m) => [m.legacyId, m]));
    const affectedTasks = tasks
      .map((t) => {
        const oldIds = Array.isArray(t.requirement_ids) ? (t.requirement_ids as unknown[]).map(String) : [];
        const newIds = oldIds
          .map((id) => {
            const m = mapByLegacy.get(id);
            if (!m) return id;
            if (m.status === 'heading-reclassified') return null;
            return m.currentId ?? id;
          })
          .filter((id): id is string => Boolean(id));
        const changed = JSON.stringify(oldIds) !== JSON.stringify(newIds);
        return changed ? { taskId: String(t.id ?? ''), title: String(t.title ?? ''), previousRequirementIds: oldIds, proposedRequirementIds: newIds } : null;
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));

    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        noCharge: true,
        zeroWorkers: true,
        readOnly: true,
        requiresApproval: true,
        projectId,
        currentBriefRevision: briefRevision,
        proposedBriefRevision: preview ? briefRevision + 1 : briefRevision,
        reconciliation: preview,
        affectedTasks,
        eligibleToApprove: Boolean(preview && preview.safeToApply && eligibility.eligible)
      }
    };
  }

  /**
   * Applies a user-approved brief reconciliation atomically with a reversible snapshot.
   * Preserves all historical reports/reviews/evidence and invalidates stale checks by bumping brief_revision.
   */
  public async applyBriefReconciliation(
    verifiedUserId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    if (body.approvedByUser !== true) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, code: 'EXPLICIT_APPROVAL_REQUIRED', message: 'Explicit user approval is required to apply brief reconciliation.' }
      };
    }
    const projectId = String(body.projectId ?? '').trim();
    if (!bearer || !projectId) {
      return { ok: false, status: 400, body: { ok: false, code: 'INVALID_REQUEST', message: 'Authorization and projectId are required.' } };
    }
    const previewRes = await this.previewBriefReconciliation(verifiedUserId, bearer, body);
    if (!previewRes.ok) return previewRes;
    const pBody = previewRes.body as Record<string, unknown>;
    const recon = pBody.reconciliation as ReturnType<typeof reconcileBriefVersions> | null;
    if (!recon || !recon.safeToApply || pBody.eligibleToApprove !== true) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'BRIEF_RECONCILIATION_UNRESOLVED',
          message: 'Cannot apply brief reconciliation while unresolved or ambiguous mandatory requirements remain.',
          reconciliation: recon
        }
      };
    }

    const headers = { apikey: this.publishableKey, Authorization: bearer, 'Content-Type': 'application/json' };
    const projGet = await this.fetchFn(`${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`, { headers });
    const projRows = await projGet.json().catch(() => null);
    const project = Array.isArray(projRows) ? (projRows[0] as Record<string, unknown> | undefined) : undefined;
    if (!project) {
      return { ok: false, status: 404, body: { ok: false, code: 'PROJECT_NOT_FOUND', message: 'Project not found.' } };
    }

    const prevRevision = Math.max(1, Number(project.brief_revision ?? 1));
    if (body.expectedBriefRevision !== undefined && Number(body.expectedBriefRevision) !== prevRevision) {
      return {
        ok: false,
        status: 409,
        body: { ok: false, code: 'STALE_BRIEF_REVISION', message: `Stale briefRevision: expected ${prevRevision}, got ${body.expectedBriefRevision}.` }
      };
    }
    const nextRevision = prevRevision + 1;
    const storedSpec = project.brief_spec && typeof project.brief_spec === 'object' ? (project.brief_spec as Record<string, unknown>) : null;
    const rawFeatures = String(project.raw_features ?? storedSpec?.rawFeatures ?? '').trim();
    const instructions = String(project.additional_instructions ?? storedSpec?.instructions ?? '').trim();
    const projectTypes = Array.isArray(project.project_types)
      ? (project.project_types as unknown[]).map(String).filter(Boolean)
      : Array.isArray(storedSpec?.projectTypes)
        ? (storedSpec.projectTypes as unknown[]).map(String).filter(Boolean)
        : [];
    const languages = String(project.preferred_languages ?? storedSpec?.languages ?? '').trim();
    const newBriefSpec = parseProjectBrief({
      projectId,
      name: String(project.name ?? storedSpec?.name ?? ''),
      description: String(project.description ?? storedSpec?.description ?? ''),
      rawFeatures,
      projectTypes,
      languages,
      instructions,
      targetDurationMinutes: Number(project.target_duration_minutes ?? storedSpec?.targetDurationMinutes ?? 0),
      revision: nextRevision
    });

    const affectedTasks = Array.isArray(pBody.affectedTasks)
      ? (pBody.affectedTasks as Array<{ taskId: string; previousRequirementIds: string[]; proposedRequirementIds: string[] }>)
      : [];
    const idempotencyKey =
      String(body.idempotencyKey ?? '').trim() ||
      `reconcile:${projectId}:r${prevRevision}:${newBriefSpec.hash.slice(0, 12)}:${crypto.randomUUID().slice(0, 8)}`;

    const rpcRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/apply_brief_reconciliation_tx`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_project_id: projectId,
        p_expected_brief_revision: prevRevision,
        p_idempotency_key: idempotencyKey,
        p_new_brief_spec: newBriefSpec,
        p_new_brief_hash: newBriefSpec.hash,
        p_task_updates: affectedTasks.map((t) => ({
          taskId: t.taskId,
          newRequirementIds: t.proposedRequirementIds
        }))
      })
    });
    const rpcData = (await rpcRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!rpcRes.ok) {
      return {
        ok: false,
        status: rpcRes.status >= 400 ? rpcRes.status : 409,
        body: {
          ok: false,
          code: String(
            rpcData.code ??
              (/IDEMPOTENCY_PAYLOAD_MISMATCH/i.test(String(rpcData.message ?? ''))
                ? 'IDEMPOTENCY_PAYLOAD_MISMATCH'
                : /STALE_RECONCILIATION_REPLAY/i.test(String(rpcData.message ?? ''))
                  ? 'STALE_RECONCILIATION_REPLAY'
                  : /ROLLED_BACK/i.test(String(rpcData.message ?? ''))
                    ? 'IDEMPOTENCY_KEY_ROLLED_BACK'
                    : /DUPLICATE_TASK_MAPPING/i.test(String(rpcData.message ?? ''))
                      ? 'DUPLICATE_TASK_MAPPING'
                      : 'RECONCILIATION_TX_FAILED')
          ),
          message: String(rpcData.message ?? 'Transactional brief reconciliation failed; no partial changes were saved.')
        }
      };
    }
    if (String(rpcData.status ?? '') === 'ROLLED_BACK') {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'IDEMPOTENCY_KEY_ROLLED_BACK',
          message: 'This reconciliation approval key was previously rolled back. Submit a fresh explicit approval to re-apply.'
        }
      };
    }

    const expectedHash = newBriefSpec.hash.toLowerCase();
    const expectedRevision = nextRevision;

    // Require a well-formed, positive RPC response (never trust HTTP 200 alone!).
    const rpcOk =
      rpcData &&
      typeof rpcData === 'object' &&
      rpcData.ok === true &&
      typeof rpcData.snapshotId === 'string' &&
      rpcData.snapshotId.trim().length > 0 &&
      (rpcData.projectId === undefined || String(rpcData.projectId) === projectId) &&
      String(rpcData.status ?? '') === 'APPLIED' &&
      Number(rpcData.briefRevision) === expectedRevision &&
      typeof rpcData.briefHash === 'string' &&
      rpcData.briefHash.trim().toLowerCase() === expectedHash;
    if (!rpcOk) {
      return {
        ok: false,
        status: 502,
        body: {
          ok: false,
          code: 'RECONCILIATION_CONFIRMATION_PENDING',
          confirmationPending: true,
          originalIdempotencyKey: idempotencyKey,
          noCharge: true,
          zeroWorkers: true,
          requiresManualResume: true,
          message: 'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.',
          technicalDetails: `Malformed or negative RPC response from apply_brief_reconciliation_tx (ok=${String(rpcData?.ok)}, status=${String(rpcData?.status)}).`
        }
      };
    }

    // Strict fail-closed authoritative confirmation readback (NO optimistic fallbacks!).
    const confirm = await this.confirmAuthoritativeReconciliationState({
      verifiedUserId,
      projectId,
      headers,
      expectedRevision,
      expectedHash,
      expectedTasks: affectedTasks.map((t) => ({
        taskId: t.taskId,
        requirementIds: t.proposedRequirementIds
      })),
      originalIdempotencyKey: idempotencyKey,
      operation: 'apply'
    });
    if (!confirm.ok) {
      return confirm.response;
    }

    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        noCharge: true,
        zeroWorkers: true,
        confirmed: true,
        projectId,
        snapshotId: rpcData.snapshotId ?? null,
        idempotentReplay: Boolean(rpcData.idempotentReplay),
        previousBriefRevision: Number(rpcData.previousBriefRevision ?? prevRevision),
        briefRevision: confirm.briefRevision,
        briefHash: confirm.briefHash,
        briefSpec: newBriefSpec,
        reboundTasks: affectedTasks.length,
        invalidatedGrantIds: Array.isArray(rpcData.invalidatedGrantIds) ? rpcData.invalidatedGrantIds : [],
        historicalEvidencePreserved: true,
        staleEvidenceInvalidatedByRevision: true,
        requiresManualResume: true
      }
    };
  }

  /**
   * Strict fail-closed authoritative readback for both apply and rollback.
   * Zero optimistic fallbacks: rejects HTTP errors, empty/invalid JSON, empty/multiple rows,
   * ownership mismatches, invalid SHA-256 hashes, mismatched hashes, mismatched revisions,
   * and stale/missing/unexpected task requirement mappings.
   */
  private async confirmAuthoritativeReconciliationState(params: {
    verifiedUserId: string;
    projectId: string;
    headers: Record<string, string>;
    expectedRevision: number;
    expectedHash: string;
    expectedTasks: ReadonlyArray<{ taskId: string; requirementIds: readonly string[]; expectedRevision?: number }>;
    originalIdempotencyKey?: string;
    operation: 'apply' | 'rollback';
  }): Promise<
    | { ok: true; briefRevision: number; briefHash: string }
    | { ok: false; response: CoreResponse }
  > {
    const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
    const pendingMsg =
      'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.';

    const fetchWithBoundedRetry = async (url: string): Promise<{ ok: true; rows: unknown[] } | { ok: false; status: number; code: string; detail: string }> => {
      const maxAttempts = 3;
      let lastStatus = 503;
      let lastCode = 'AUTHORITATIVE_READBACK_FAILED';
      let lastDetail = 'Confirmation readback failed.';
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 5000);
          let res: Response;
          try {
            res = await this.fetchFn(url, { headers: params.headers, signal: controller.signal });
          } finally {
            clearTimeout(timer);
          }
          if (!res.ok) {
            lastStatus = res.status;
            lastCode = 'AUTHORITATIVE_READBACK_FAILED';
            lastDetail = `Authoritative readback returned HTTP ${res.status}.`;
            if ((res.status === 429 || res.status === 503 || res.status === 500) && attempt < maxAttempts) {
              await new Promise((r) => setTimeout(r, 80 * attempt));
              continue;
            }
            return { ok: false, status: lastStatus, code: lastCode, detail: lastDetail };
          }
          const rawText = await res.text();
          if (!rawText || !rawText.trim()) {
            return { ok: false, status: 502, code: 'AUTHORITATIVE_READBACK_INVALID', detail: 'Empty authoritative readback response.' };
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            return { ok: false, status: 502, code: 'AUTHORITATIVE_READBACK_INVALID', detail: 'Invalid JSON in authoritative readback response.' };
          }
          if (!Array.isArray(parsed)) {
            return { ok: false, status: 502, code: 'AUTHORITATIVE_READBACK_INVALID', detail: 'Authoritative readback did not return a JSON array.' };
          }
          return { ok: true, rows: parsed };
        } catch (err) {
          lastStatus = 503;
          lastCode = 'AUTHORITATIVE_READBACK_FAILED';
          lastDetail = err instanceof Error ? err.message : String(err);
          if (attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 80 * attempt));
            continue;
          }
        }
      }
      return { ok: false, status: lastStatus, code: lastCode, detail: lastDetail };
    };

    const failPending = (code: string, detail: string, status = 503): { ok: false; response: CoreResponse } => ({
      ok: false,
      response: {
        ok: false,
        status,
        body: {
          ok: false,
          code: code === 'AUTHORITATIVE_READBACK_FAILED' || code === 'AUTHORITATIVE_READBACK_INVALID' ? 'RECONCILIATION_CONFIRMATION_PENDING' : code,
          readbackCode: code,
          confirmationPending: true,
          noCharge: true,
          zeroWorkers: true,
          requiresManualResume: true,
          ...(params.originalIdempotencyKey ? { originalIdempotencyKey: params.originalIdempotencyKey } : {}),
          message: pendingMsg,
          technicalDetails: detail
        }
      }
    });

    const projRead = await fetchWithBoundedRetry(
      `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&select=id,owner_id,brief_revision,brief_hash,brief_spec`
    );
    if (!projRead.ok) {
      return failPending(projRead.code, projRead.detail, projRead.status >= 400 ? projRead.status : 503);
    }
    if (projRead.rows.length === 0) {
      return failPending('AUTHORITATIVE_READBACK_INVALID', 'No matching project row found during confirmation readback.', 502);
    }
    if (projRead.rows.length > 1) {
      return failPending('AUTHORITATIVE_READBACK_INVALID', 'Multiple project rows returned during confirmation readback.', 502);
    }

    const row = projRead.rows[0] as Record<string, unknown>;
    if (String(row.id ?? '') !== params.projectId) {
      return failPending('AUTHORITATIVE_READBACK_INVALID', 'Returned project ID did not match requested project.', 502);
    }
    if (row.owner_id !== undefined && String(row.owner_id ?? '') !== params.verifiedUserId) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 403,
          body: { ok: false, code: 'ACCOUNT_MISMATCH', message: 'Project ownership mismatch during confirmation readback.' }
        }
      };
    }

    const rawRev = row.brief_revision;
    if (typeof rawRev !== 'number' || !Number.isInteger(rawRev) || rawRev < 1) {
      return failPending('AUTHORITATIVE_READBACK_INVALID', 'Missing or invalid positive integer brief_revision in confirmation readback.', 502);
    }
    if (rawRev !== params.expectedRevision) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_REVISION_MISMATCH',
            confirmationPending: false,
            message: `Database confirmation failed: expected brief_revision ${params.expectedRevision}, observed ${rawRev}.`
          }
        }
      };
    }

    const rawHash = typeof row.brief_hash === 'string' ? row.brief_hash.trim().toLowerCase() : '';
    if (!SHA256_HEX_RE.test(rawHash)) {
      return failPending('AUTHORITATIVE_READBACK_INVALID', 'Missing or malformed SHA-256 brief_hash in confirmation readback.', 502);
    }
    if (rawHash !== params.expectedHash.toLowerCase()) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_HASH_MISMATCH',
            confirmationPending: false,
            message: `Database confirmation failed: stored brief_hash does not match the approved canonical brief hash.`
          }
        }
      };
    }

    const storedSpec = row.brief_spec && typeof row.brief_spec === 'object' && !Array.isArray(row.brief_spec)
      ? (row.brief_spec as Record<string, unknown>)
      : null;
    if (!storedSpec) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_READBACK_INVALID',
            confirmationPending: false,
            message: 'Database confirmation failed: missing or invalid brief_spec object.'
          }
        }
      };
    }
    const storedSpecHash = typeof storedSpec.hash === 'string' ? storedSpec.hash.trim().toLowerCase() : '';
    if (!SHA256_HEX_RE.test(storedSpecHash) || storedSpecHash !== params.expectedHash.toLowerCase()) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_HASH_MISMATCH',
            confirmationPending: false,
            message: 'Database confirmation failed: stored brief_spec.hash does not match the approved canonical brief hash.'
          }
        }
      };
    }
    // Recompute canonical brief hash from stored brief_spec content so tampered content with a copied hash is rejected!
    const recomputedSpec = parseProjectBrief({
      projectId: params.projectId,
      name: String(storedSpec.name ?? ''),
      description: String(storedSpec.description ?? ''),
      rawFeatures: String(storedSpec.rawFeatures ?? ''),
      projectTypes: Array.isArray(storedSpec.projectTypes)
        ? (storedSpec.projectTypes as unknown[]).map(String)
        : [],
      languages: String(storedSpec.languages ?? ''),
      instructions: String(storedSpec.instructions ?? ''),
      targetDurationMinutes: Number(storedSpec.targetDurationMinutes ?? 0),
      revision: rawRev
    });
    if (recomputedSpec.hash.toLowerCase() !== params.expectedHash.toLowerCase()) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_HASH_MISMATCH',
            confirmationPending: false,
            message: 'Database confirmation failed: stored brief_spec content does not match its approved SHA-256 hash.'
          }
        }
      };
    }
    if (typeof storedSpec.revision !== 'number' || !Number.isInteger(storedSpec.revision) || storedSpec.revision !== rawRev) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_REVISION_MISMATCH',
            confirmationPending: false,
            message: `Database confirmation failed: stored brief_spec.revision (${String(storedSpec.revision)}) does not match projects.brief_revision (${rawRev}).`
          }
        }
      };
    }
    // Validate stored requirements and mandatoryIds strictly match recomputed canonical brief!
    const storedReqs = Array.isArray(storedSpec.requirements) ? storedSpec.requirements : null;
    const storedMandIds = Array.isArray(storedSpec.mandatoryIds) ? storedSpec.mandatoryIds : null;
    if (!storedReqs || !storedMandIds) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_READBACK_INVALID',
            confirmationPending: false,
            message: 'Database confirmation failed: stored brief_spec missing requirements or mandatoryIds arrays.'
          }
        }
      };
    }
    const normReqIds = (list: unknown[]) =>
      list.map((r) => (r && typeof r === 'object' ? String((r as Record<string, unknown>).id ?? '') : String(r ?? '')).trim()).sort().join(',');
    if (
      params.operation === 'apply' &&
      (storedReqs.length !== recomputedSpec.requirements.length ||
        normReqIds(storedReqs) !== normReqIds(recomputedSpec.requirements) ||
        normReqIds(storedMandIds) !== normReqIds(recomputedSpec.mandatoryIds))
    ) {
      return {
        ok: false,
        response: {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_READBACK_INVALID',
            confirmationPending: false,
            message: 'Database confirmation failed: stored brief_spec requirements or mandatoryIds do not match canonical approved brief.'
          }
        }
      };
    }

    // Validate affected tasks when provided
    if (params.expectedTasks.length > 0) {
      const taskRead = await fetchWithBoundedRetry(
        `${this.supabaseUrl}/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&select=id,owner_id,project_id,brief_revision,requirement_ids`
      );
      if (!taskRead.ok) {
        return failPending(taskRead.code, taskRead.detail, taskRead.status >= 400 ? taskRead.status : 503);
      }
      const dbTasksById = new Map(
        taskRead.rows.map((t) => {
          const rec = t as Record<string, unknown>;
          return [String(rec.id ?? ''), rec] as const;
        })
      );
      const parseStrictIds = (arr: unknown): { ok: true; canonical: string } | { ok: false; reason: string } => {
        if (!Array.isArray(arr)) return { ok: false, reason: 'requirement_ids is not an array.' };
        const cleaned = arr.map((x) => String(x ?? '').trim());
        if (cleaned.some((x) => !x)) return { ok: false, reason: 'requirement_ids contains an empty entry.' };
        if (new Set(cleaned).size !== cleaned.length) {
          return { ok: false, reason: 'requirement_ids contains duplicate requirement IDs.' };
        }
        return { ok: true, canonical: [...cleaned].sort().join(',') };
      };
      for (const expTask of params.expectedTasks) {
        const dbTask = dbTasksById.get(expTask.taskId);
        if (!dbTask) {
          return {
            ok: false,
            response: {
              ok: false,
              status: 409,
              body: { ok: false, code: 'AUTHORITATIVE_READBACK_INVALID', message: `Expected task ${expTask.taskId} missing after ${params.operation}.` }
            }
          };
        }
        if (String(dbTask.project_id ?? '') !== params.projectId) {
          return {
            ok: false,
            response: {
              ok: false,
              status: 409,
              body: { ok: false, code: 'AUTHORITATIVE_READBACK_INVALID', message: `Task ${expTask.taskId} project_id mismatch.` }
            }
          };
        }
        if (String(dbTask.owner_id ?? '') !== params.verifiedUserId) {
          return {
            ok: false,
            response: {
              ok: false,
              status: 403,
              body: { ok: false, code: 'ACCOUNT_MISMATCH', message: `Task ${expTask.taskId} owner_id does not match authenticated user.` }
            }
          };
        }
        const expTaskRevision = expTask.expectedRevision ?? params.expectedRevision;
        if (Number(dbTask.brief_revision ?? 0) !== expTaskRevision) {
          return {
            ok: false,
            response: {
              ok: false,
              status: 409,
              body: { ok: false, code: 'AUTHORITATIVE_REVISION_MISMATCH', message: `Task ${expTask.taskId} revision (${dbTask.brief_revision}) does not match expected revision ${expTaskRevision}.` }
            }
          };
        }
        const dbIdsParsed = parseStrictIds(dbTask.requirement_ids);
        if (!dbIdsParsed.ok) {
          return {
            ok: false,
            response: {
              ok: false,
              status: 409,
              body: { ok: false, code: 'AUTHORITATIVE_READBACK_INVALID', message: `Task ${expTask.taskId}: ${dbIdsParsed.reason}` }
            }
          };
        }
        const expIdsParsed = parseStrictIds(expTask.requirementIds);
        if (!expIdsParsed.ok || dbIdsParsed.canonical !== expIdsParsed.canonical) {
          return {
            ok: false,
            response: {
              ok: false,
              status: 409,
              body: { ok: false, code: 'AUTHORITATIVE_READBACK_INVALID', message: `Task ${expTask.taskId} requirement_ids do not match approved mapping.` }
            }
          };
        }
      }
    }

    return { ok: true, briefRevision: rawRev, briefHash: rawHash };
  }

  /**
   * Reverts a previously applied brief reconciliation via the authoritative server-side
   * transactional RPC. Never trusts a client-supplied snapshot object.
   */
  public async rollbackBriefReconciliation(
    verifiedUserId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const projectId = String(body.projectId ?? '').trim();
    const snapshotId = String(body.snapshotId ?? '').trim();
    if (!bearer || !projectId || !snapshotId) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', message: 'Authorization, projectId, and authoritative snapshotId are required.' }
      };
    }
    const headers = { apikey: this.publishableKey, Authorization: bearer, 'Content-Type': 'application/json' };
    const rpcRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/rollback_brief_reconciliation_tx`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        p_project_id: projectId,
        p_snapshot_id: snapshotId
      })
    });
    const rpcData = (await rpcRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!rpcRes.ok) {
      const errMsg = String(rpcData.message ?? 'Transactional rollback failed.');
      const mappedCode = (() => {
        if (/STALE_ROLLBACK_REPLAY/i.test(errMsg)) return 'STALE_ROLLBACK_REPLAY';
        if (/INTERVENING_PROJECT_MODIFICATION/i.test(errMsg)) return 'INTERVENING_PROJECT_MODIFICATION';
        if (/INTERVENING_TASK_MODIFICATION/i.test(errMsg)) return 'INTERVENING_TASK_MODIFICATION';
        if (/STALE_BRIEF_REVISION/i.test(errMsg)) return 'STALE_BRIEF_REVISION';
        return String(rpcData.code ?? 'RECONCILIATION_ROLLBACK_FAILED');
      })();
      const isConflict =
        mappedCode === 'STALE_ROLLBACK_REPLAY' ||
        mappedCode === 'INTERVENING_PROJECT_MODIFICATION' ||
        mappedCode === 'INTERVENING_TASK_MODIFICATION' ||
        mappedCode === 'STALE_BRIEF_REVISION';
      return {
        ok: false,
        status: isConflict ? 409 : rpcRes.status >= 400 ? rpcRes.status : 409,
        body: {
          ok: false,
          code: mappedCode,
          message: errMsg
        }
      };
    }

    const expectedRev = Number(rpcData.briefRevision ?? 0);
    const expectedHash = typeof rpcData.briefHash === 'string' ? rpcData.briefHash.trim().toLowerCase() : '';
    const rpcSnapshotId = typeof rpcData.snapshotId === 'string' ? rpcData.snapshotId.trim() : '';
    const rpcProjectId = typeof rpcData.projectId === 'string' ? rpcData.projectId.trim() : '';
    const rollbackRpcOk =
      rpcData &&
      typeof rpcData === 'object' &&
      rpcData.ok === true &&
      rpcData.rolledBack === true &&
      rpcSnapshotId === snapshotId &&
      rpcProjectId === projectId &&
      Number.isInteger(expectedRev) &&
      expectedRev >= 1 &&
      /^[0-9a-f]{64}$/.test(expectedHash);
    if (!rollbackRpcOk) {
      return {
        ok: false,
        status: 503,
        body: {
          ok: false,
          code: 'RECONCILIATION_CONFIRMATION_PENDING',
          confirmationPending: true,
          message: 'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.'
        }
      };
    }

    // Confirm authoritative snapshot identity, owner, ROLLED_BACK status, and affected task prior bindings.
    let expectedTasks: Array<{ taskId: string; requirementIds: readonly string[]; expectedRevision?: number }> = [];
    try {
      const snapRes = await this.fetchFn(
        `${this.supabaseUrl}/rest/v1/brief_reconciliation_snapshots?id=eq.${encodeURIComponent(snapshotId)}&project_id=eq.${encodeURIComponent(projectId)}&select=id,project_id,owner_id,status,previous_brief_revision,previous_brief_hash,task_snapshots`,
        { headers }
      );
      if (!snapRes.ok) {
        return {
          ok: false,
          status: 503,
          body: {
            ok: false,
            code: 'RECONCILIATION_CONFIRMATION_PENDING',
            confirmationPending: true,
            noCharge: true,
            zeroWorkers: true,
            requiresManualResume: true,
            message: 'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.'
          }
        };
      }
      const snapRows = (await snapRes.json().catch(() => null)) as unknown;
      if (!Array.isArray(snapRows) || snapRows.length !== 1) {
        return {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'AUTHORITATIVE_READBACK_INVALID',
            message: `Rollback confirmation failed: expected exactly 1 snapshot row for ${snapshotId}.`
          }
        };
      }
      const snapRow = snapRows[0] as Record<string, unknown>;
      if (
        String(snapRow.id ?? '') !== snapshotId ||
        String(snapRow.project_id ?? '') !== projectId ||
        String(snapRow.owner_id ?? '') !== verifiedUserId ||
        String(snapRow.status ?? '') !== 'ROLLED_BACK' ||
        Number(snapRow.previous_brief_revision ?? 0) !== expectedRev ||
        String(snapRow.previous_brief_hash ?? '').trim().toLowerCase() !== expectedHash
      ) {
        return {
          ok: false,
          status: 409,
          body: {
            ok: false,
            code: 'STALE_ROLLBACK_REPLAY',
            message: 'Rollback confirmation failed: snapshot identity or restored brief bindings no longer match.'
          }
        };
      }
      if (Array.isArray(snapRow.task_snapshots)) {
        expectedTasks = (snapRow.task_snapshots as Array<Record<string, unknown>>).map((entry) => ({
          taskId: String(entry.taskId ?? '').trim(),
          requirementIds: Array.isArray(entry.previousRequirementIds)
            ? (entry.previousRequirementIds as unknown[]).map((x) => String(x ?? '').trim())
            : [],
          expectedRevision:
            typeof entry.previousBriefRevision === 'number' && Number.isInteger(entry.previousBriefRevision)
              ? entry.previousBriefRevision
              : expectedRev
        }));
      }
    } catch {
      return {
        ok: false,
        status: 503,
        body: {
          ok: false,
          code: 'RECONCILIATION_CONFIRMATION_PENDING',
          confirmationPending: true,
          noCharge: true,
          zeroWorkers: true,
          requiresManualResume: true,
          message: 'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.'
        }
      };
    }

    const confirm = await this.confirmAuthoritativeReconciliationState({
      verifiedUserId,
      projectId,
      headers,
      expectedRevision: expectedRev,
      expectedHash,
      expectedTasks,
      operation: 'rollback'
    });
    if (!confirm.ok) {
      return confirm.response;
    }

    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        noCharge: true,
        confirmed: true,
        rolledBack: true,
        snapshotId,
        idempotentReplay: Boolean(rpcData.idempotentReplay),
        projectId,
        briefRevision: confirm.briefRevision,
        briefHash: confirm.briefHash,
        restoredTasks: Number(rpcData.restoredTasks ?? 0)
      }
    };
  }

  /**
   * User-triggered zero-credit diagnostic reassessment of existing workspace files.
   * Runs purely local deterministic checks (plus HTTP foundation check when applicable)
   * inside an isolated Windows AppContainer snapshot copy.
   *
   * Guarantees:
   * - ZERO AI development or review worker calls
   * - ZERO recovery grants issued or consumed
   * - ZERO credits debited (no positive wallet or provider login required)
   * - ZERO edits to original workspace files
   * - Preserves prior CHANGES_REQUIRED reviews and historical reports honestly
   * - Never auto-promotes task status or resumes project execution
   */
  public async verifyExistingWork(
    verifiedUserId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const projectId = String(body.projectId ?? '').trim();
    const taskId = String(body.taskId ?? '').trim();
    if (!bearer || !projectId || !taskId) {
      return {
        ok: false,
        status: 400,
        body: { ok: false, code: 'INVALID_REQUEST', message: 'Authorization, projectId, and taskId are required.' }
      };
    }

    const headers = { apikey: this.publishableKey, Authorization: bearer };
    const [projRes, taskRes, repRes, revRes] = await Promise.all([
      this.fetchFn(`${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }).catch(() => null),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }).catch(() => null),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=attempt_number.desc`, { headers }).catch(() => null),
      this.fetchFn(`${this.supabaseUrl}/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=review_timestamp.desc,id.desc`, { headers }).catch(() => null)
    ]);

    const projectsRaw = projRes && projRes.ok ? await projRes.json().catch(() => null) : null;
    const tasksRaw = taskRes && taskRes.ok ? await taskRes.json().catch(() => null) : null;
    const reportsRaw = repRes && repRes.ok ? await repRes.json().catch(() => null) : null;
    const reviewsRaw = revRes && revRes.ok ? await revRes.json().catch(() => null) : null;

    if (
      !projRes || !projRes.ok || !Array.isArray(projectsRaw) || projectsRaw.length !== 1 ||
      !taskRes || !taskRes.ok || !Array.isArray(tasksRaw) || tasksRaw.length !== 1
    ) {
      return {
        ok: false,
        status: projRes && projRes.ok && taskRes && taskRes.ok ? 404 : 502,
        body: {
          ok: false,
          code: projRes && projRes.ok && taskRes && taskRes.ok ? 'TASK_NOT_FOUND_OR_UNAUTHORIZED' : 'CLOUD_READ_FAILED',
          message: 'Could not load project or task for verification-only reassessment.'
        }
      };
    }

    if (!repRes || !repRes.ok || !Array.isArray(reportsRaw) || !revRes || !revRes.ok || !Array.isArray(reviewsRaw)) {
      return {
        ok: false,
        status: 502,
        body: {
          ok: false,
          code: 'CLOUD_EVIDENCE_READ_FAILED',
          message: 'Could not verify historical reports or reviews before reassessment.'
        }
      };
    }

    const project = projectsRaw[0] as Record<string, unknown>;
    if (String(project.owner_id ?? '') !== verifiedUserId) {
      return {
        ok: false,
        status: 403,
        body: { ok: false, code: 'WRONG_ACCOUNT', message: 'Project belongs to a different account.' }
      };
    }

    const task = tasksRaw[0] as Record<string, unknown>;
    const wsCheck = this.workspaceManager.verifyAuthorizedRecoveryWorkspace(
      verifiedUserId,
      projectId,
      project,
      body.workspacePath
    );
    if (!wsCheck.ok) return wsCheck.response;
    const wsPath = wsCheck.canonicalPath;

    const isoCap = probeWindowsIsolationCapability();
    const briefSpec =
      project.brief_spec && typeof project.brief_spec === 'object'
        ? (project.brief_spec as ReturnType<typeof parseProjectBrief>)
        : null;
    const briefEligibility = evaluateRecoveryBriefEligibility({
      projectId,
      project,
      briefRevision: Math.max(1, Number(task.brief_revision ?? project.brief_revision ?? 1))
    });
    const readiness = evaluateExecutionReadiness({
      userId: verifiedUserId,
      sessionValid: true,
      isAuthoritative: true,
      projectId,
      projectRequired: true,
      projectFound: true,
      ownershipValid: true,
      projectStatus: typeof project.status === 'string' ? project.status : undefined,
      remainingProjectMs: computeRemainingProjectMs(project, Date.now()),
      taskId,
      taskFound: true,
      taskStatus: typeof task.status === 'string' ? task.status : undefined,
      attemptNumber: Math.max(0, Number(task.attempt_number ?? 0)),
      hasActiveCompetingLease: isTaskLeaseActive(task, Date.now()),
      hasUnreviewedSavedReport: false,
      evidenceReadOk: true,
      executionMode: 'verification_only',
      provider: 'none',
      workspacePath: wsPath,
      workspaceAuthorized: Boolean(wsPath && fs.existsSync(wsPath)),
      briefSpec,
      briefValid: briefEligibility.eligible,
      requirementsResolved: briefEligibility.eligible,
      task,
      verificationOnlyCandidate: true,
      requirePreventiveSandbox: true
    });

    if (!isoCap.osSandboxAvailable) {
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: 'SANDBOX_UNAVAILABLE',
          message: 'Windows AppContainer sandbox is required for isolated verification-only reassessment.',
          readiness,
          chargedCredits: 0,
          aiWorkersStarted: 0,
          grantConsumed: false,
          originalWorkspaceModified: false
        }
      };
    }

    if (!readiness.eligibleForVerificationOnly) {
      const primary = readiness.blockingReasons[0];
      return {
        ok: false,
        status: 409,
        body: {
          ok: false,
          code: primary?.code ?? 'VERIFICATION_ONLY_NOT_ELIGIBLE',
          message: primary?.message ?? 'Workspace is not eligible for verification-only reassessment.',
          blockingReasons: readiness.blockingReasons,
          recommendedActions: readiness.recommendedActions,
          readiness,
          chargedCredits: 0,
          aiWorkersStarted: 0,
          grantConsumed: false,
          originalWorkspaceModified: false
        }
      };
    }

    const latestReview = (reviewsRaw as Array<Record<string, unknown>>)[0] ?? null;
    const targetFiles = Array.isArray(task.target_files)
      ? task.target_files.map((f) => String(f ?? '').trim()).filter(Boolean)
      : [];
    const assignedReqIds = Array.isArray(task.requirement_ids)
      ? task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    const assignedRequirements: Array<{ id: string; text: string }> = [];
    if (briefSpec && Array.isArray(briefSpec.requirements) && assignedReqIds.length > 0) {
      const reqById = new Map(briefSpec.requirements.map((r) => [String(r.id), r]));
      for (const id of assignedReqIds) {
        const match = reqById.get(id);
        if (match && typeof match.sourceText === 'string' && match.sourceText.trim()) {
          assignedRequirements.push({ id, text: match.sourceText.trim() });
        }
      }
    }
    if (assignedRequirements.length === 0) {
      const fallbackCriteria = Array.isArray(task.acceptance_criteria)
        ? task.acceptance_criteria.map((c) => String(c ?? '').trim()).filter(Boolean)
        : [];
      fallbackCriteria.forEach((text, i) => {
        assignedRequirements.push({ id: `AC-${i + 1}`, text });
      });
      if (assignedRequirements.length === 0 && typeof task.instructions === 'string' && task.instructions.trim()) {
        assignedRequirements.push({ id: 'TASK-INSTRUCTIONS', text: task.instructions.trim() });
      }
    }
    const combinedReqText = assignedRequirements.map((r) => r.text).join('\n');
    const requireSqliteProbe = /\b(?:sqlite|sql\b|database|db\b|schema|tables?|foreign[\s_-]?keys?|unique(?:ness)?|persist(?:ence|ed|s)?|restart|migrat(?:ion|e)|seed)\b/i.test(
      combinedReqText
    );
    const computeSafeFingerprint = (dir: string): string => {
      try {
        return computeWorkspaceSourceFingerprint(dir, targetFiles.length > 0 ? targetFiles : undefined);
      } catch {
        return computeWorkspaceSourceFingerprint(dir);
      }
    };
    const sourceFingerprintBefore = computeSafeFingerprint(wsPath);

    const launcherPath = resolveSandboxLauncherPath();
    const copy = createIsolatedWorkspaceCopy(wsPath, { includeNodeModules: true });
    let foundationResult: Awaited<ReturnType<typeof verifyBackendFoundation>> | null = null;
    let deterministicResult: ReturnType<typeof runDeterministicWorkspaceVerification> | null = null;
    const startedAt = new Date().toISOString();
    try {
      foundationResult = await verifyBackendFoundation({
        workspaceDir: copy.isolatedWorkspace,
        startupTimeoutMs: 25_000,
        requireSqliteProbe,
        assignedRequirements,
        sandbox: { enabled: true, launcherPathOverride: launcherPath }
      });
      const existingFiles = Array.isArray(copy.copiedFiles) ? copy.copiedFiles : [];
      deterministicResult = runDeterministicWorkspaceVerification(
        copy.isolatedWorkspace,
        existingFiles,
        25_000,
        {
          targetFiles,
          verificationMethod: typeof task.verification_method === 'string' ? task.verification_method : undefined,
          acceptanceCriteria: Array.isArray(task.acceptance_criteria) ? task.acceptance_criteria.map(String) : undefined,
          instructions: typeof task.instructions === 'string' ? task.instructions : undefined
        },
        { enabled: true, launcherPathOverride: launcherPath }
      );
    } finally {
      cleanupIsolatedWorkspace(copy.isolatedRoot);
    }
    const endedAt = new Date().toISOString();
    const sourceFingerprintAfter = computeSafeFingerprint(wsPath);
    const originalWorkspaceModified = sourceFingerprintBefore !== sourceFingerprintAfter;

    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        noCharge: true,
        chargedCredits: 0,
        zeroWorkers: true,
        aiWorkersStarted: 0,
        grantIssued: false,
        grantConsumed: false,
        originalWorkspaceModified,
        autoAccepted: false,
        projectResumed: false,
        provenance: 'verification_only_diagnostic_appcontainer',
        startedAt,
        endedAt,
        sourceFingerprint: sourceFingerprintAfter,
        sourceFingerprintBefore,
        sourceFingerprintAfter,
        assignedRequirementIds: assignedRequirements.map((r) => r.id),
        assignedRequirementsCount: assignedRequirements.length,
        requireSqliteProbe,
        priorReviewPreserved: Boolean(latestReview),
        priorReviewDecision: latestReview ? String(latestReview.review_decision ?? '') : null,
        requiresIndependentReviewBeforeAcceptance: Boolean(
          latestReview && String(latestReview.review_decision ?? '').toUpperCase() === 'CHANGES_REQUIRED'
        ),
        estimatedSeparateReviewCredits: 300,
        foundationCheck: foundationResult,
        deterministicTests: deterministicResult,
        readiness
      }
    };
  }
}

