import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL,
  SupabaseStoreSync
} from '../storage/supabase-store-sync.js';

export const DEFAULT_MAX_CORRECTION_ATTEMPTS = 3;

export interface CreditDebitInput {
  userId: string;
  projectId: string;
  taskId: string | null;
  credits: number;
  idempotencyKey: string;
  source: 'codex_exec' | 'antigravity_run';
  providerName: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

export interface PlannerOutput {
  planKey: string;
  title: string;
  summary: string;
  tasks: Array<{
    taskKey: string;
    title: string;
    instructions: string;
    priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
    requiresReview?: boolean;
  }>;
  creditsUsed?: number;
  providerInputTokens?: number;
  providerCachedTokens?: number;
  providerOutputTokens?: number;
}

export interface WorkerExecutionOutput {
  reportKey: string;
  implementationSummary: string;
  modifiedFiles?: string[];
  commandsExecuted?: string[];
  testResults?: string;
  passedTests: number;
  failedTests: number;
  completionStatus: 'READY_FOR_REVIEW' | 'BLOCKED' | 'FAILED';
  creditsUsed?: number;
  providerInputTokens?: number;
  providerCachedTokens?: number;
  providerOutputTokens?: number;
}

export interface ReviewOutput {
  reviewKey: string;
  reviewSummary: string;
  reviewDecision: 'ACCEPTED' | 'CHANGES_REQUIRED' | 'REJECTED';
  requestedCorrections?: string[];
  creditsUsed?: number;
  providerInputTokens?: number;
  providerCachedTokens?: number;
  providerOutputTokens?: number;
}

export interface EngineAdapters {
  runPlanner: (ctx: {
    userId: string;
    projectId: string;
    goalSummary: string;
    workspacePath: string;
  }) => Promise<PlannerOutput>;
  runWorker: (ctx: {
    userId: string;
    projectId: string;
    task: Record<string, unknown>;
    workspacePath: string;
    attemptNumber: number;
  }) => Promise<WorkerExecutionOutput>;
  runReviewer: (ctx: {
    userId: string;
    projectId: string;
    task: Record<string, unknown>;
    report: Record<string, unknown>;
    workspacePath: string;
  }) => Promise<ReviewOutput>;
  debitCredits?: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
}

export interface OrchestrationCycleResult {
  ok: boolean;
  idle: boolean;
  aiCalls: number;
  plannedTasks: number;
  executedTasks: number;
  reviewedTasks: number;
  recoveredTasks?: number;
  completedProject: boolean;
  pausedReason?: string;
  error?: string;
  blockedTasks: string[];
}

export interface OrchestratorOptions {
  supabaseUrl?: string;
  publishableKey?: string;
  fetchFn?: typeof fetch;
  maxCorrectionAttempts?: number;
  env?: Record<string, string | undefined>;
}

export class EngineOrchestrator {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly maxCorrectionAttempts: number;
  private readonly env: Record<string, string | undefined>;
  private readonly activeCycles = new Set<string>();

  public constructor(options: OrchestratorOptions = {}) {
    this.supabaseUrl = (options.supabaseUrl ?? DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
    this.publishableKey = options.publishableKey ?? DEFAULT_SUPABASE_PUBLISHABLE_KEY;
    if (/service_role/i.test(this.publishableKey) || this.publishableKey.startsWith('sb_secret_')) {
      throw new DevBridgeDomainError(
        'FORBIDDEN_KEY_TYPE',
        'EngineOrchestrator must never use a service_role or secret key.'
      );
    }
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.maxCorrectionAttempts =
      options.maxCorrectionAttempts ?? DEFAULT_MAX_CORRECTION_ATTEMPTS;
    this.env = options.env ?? process.env;
  }

  private async rest(
    accessToken: string,
    pathAndQuery: string,
    init: { method?: string; body?: unknown; prefer?: string } = {}
  ): Promise<{ ok: boolean; status: number; data: unknown }> {
    const headers: Record<string, string> = {
      apikey: this.publishableKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    };
    if (init.prefer) headers.Prefer = init.prefer;
    const res = await this.fetchFn(`${this.supabaseUrl}${pathAndQuery}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    return { ok: res.ok, status: res.status, data };
  }

  private async checkCredits(userId: string, accessToken: string): Promise<number> {
    const res = await this.rest(
      accessToken,
      `/rest/v1/token_wallets?user_id=eq.${encodeURIComponent(userId)}&select=balance`
    );
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
      return 0;
    }
    return Number((res.data[0] as { balance?: number }).balance ?? 0);
  }

  private async getProject(
    userId: string,
    projectId: string,
    accessToken: string
  ): Promise<Record<string, unknown> | null> {
    const res = await this.rest(
      accessToken,
      `/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}`
    );
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
      return null;
    }
    return res.data[0] as Record<string, unknown>;
  }

  private isBudgetExceeded(project: Record<string, unknown>): boolean {
    const targetMins = Number(project.target_duration_minutes ?? 0);
    if (targetMins <= 0) return false;
    const baseElapsed = Number(project.elapsed_seconds ?? 0);
    const lastStart = project.last_started_at ? Date.parse(String(project.last_started_at)) : NaN;
    const delta =
      project.status === 'RUNNING' && Number.isFinite(lastStart)
        ? Math.max(0, Math.floor((Date.now() - lastStart) / 1000))
        : 0;
    return baseElapsed + delta >= targetMins * 60;
  }

  public async runProjectCycle(params: {
    userId: string;
    accessToken: string;
    projectId: string;
    workspacePath: string;
    adapters: EngineAdapters;
    maxIterations?: number;
  }): Promise<OrchestrationCycleResult> {
    const lockKey = `${params.userId}:${params.projectId}`;
    if (this.activeCycles.has(lockKey)) {
      throw new DevBridgeDomainError(
        'ORCHESTRATION_IN_PROGRESS',
        'An orchestration cycle is already running for this project.'
      );
    }
    this.activeCycles.add(lockKey);

    let aiCalls = 0;
    let plannedTasks = 0;
    let executedTasks = 0;
    let reviewedTasks = 0;
    let recoveredTasks = 0;
    const blockedTasks: string[] = [];

    try {
      const sync = new SupabaseStoreSync({
        supabaseUrl: this.supabaseUrl,
        publishableKey: this.publishableKey,
        fetchFn: this.fetchFn,
        env: this.env
      });
      sync.setSession({ userId: params.userId, accessToken: params.accessToken });

      const maxIter = params.maxIterations ?? 10;

      for (let iter = 0; iter < maxIter; iter += 1) {
        const project = await this.getProject(params.userId, params.projectId, params.accessToken);
        if (!project) {
          throw new DevBridgeDomainError('PROJECT_NOT_FOUND', 'Project not found for this account.');
        }
        if (project.status !== 'RUNNING') {
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            completedProject: project.status === 'COMPLETED',
            pausedReason: String(project.status),
            blockedTasks
          };
        }
        if (this.isBudgetExceeded(project)) {
          await this.rest(
            params.accessToken,
            `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
            { method: 'PATCH', body: { status: 'PAUSED' } }
          );
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            completedProject: false,
            pausedReason: 'BUDGET_EXCEEDED',
            blockedTasks
          };
        }

        const balance = await this.checkCredits(params.userId, params.accessToken);
        if (balance <= 0) {
          await this.rest(
            params.accessToken,
            `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
            { method: 'PATCH', body: { status: 'PAUSED' } }
          );
          return {
            ok: false,
            idle: aiCalls === 0,
            aiCalls,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            completedProject: false,
            pausedReason: 'CREDIT_EXHAUSTED',
            blockedTasks
          };
        }

        // Step A: Check for PENDING planning_requests (atomic claim)
        const planReqRes = await this.rest(
          params.accessToken,
          `/rest/v1/planning_requests?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&status=eq.PENDING&order=created_at.asc&limit=1`
        );
        const pendingPlans = Array.isArray(planReqRes.data)
          ? (planReqRes.data as Record<string, unknown>[])
          : [];
        if (pendingPlans.length > 0) {
          const preq = pendingPlans[0];
          const claimPlan = await this.rest(
            params.accessToken,
            `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}&status=eq.PENDING`,
            {
              method: 'PATCH',
              prefer: 'return=representation',
              body: { status: 'IN_PROGRESS', updated_at: new Date().toISOString() }
            }
          );
          if (claimPlan.ok && Array.isArray(claimPlan.data) && claimPlan.data.length === 1) {
            aiCalls += 1;
            let planOut: PlannerOutput;
            try {
              planOut = await params.adapters.runPlanner({
                userId: params.userId,
                projectId: params.projectId,
                goalSummary: String(preq.goal_summary ?? ''),
                workspacePath: params.workspacePath
              });
            } catch (err) {
              await this.rest(
                params.accessToken,
                `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}`,
                { method: 'PATCH', body: { status: 'PENDING', updated_at: new Date().toISOString() } }
              );
              throw err;
            }
            await this.rest(
              params.accessToken,
              `/rest/v1/plans?on_conflict=project_id,idempotency_key`,
              {
                method: 'POST',
                prefer: 'resolution=ignore-duplicates,return=representation',
                body: {
                  plan_key: planOut.planKey,
                  project_id: params.projectId,
                  owner_id: params.userId,
                  title: planOut.title,
                  summary: planOut.summary,
                  idempotency_key: `plan:${params.projectId}:${planOut.planKey}`
                }
              }
            );
            for (const t of planOut.tasks) {
              await this.rest(
                params.accessToken,
                `/rest/v1/tasks?on_conflict=project_id,idempotency_key`,
                {
                  method: 'POST',
                  prefer: 'resolution=ignore-duplicates,return=representation',
                  body: {
                    task_key: t.taskKey,
                    project_id: params.projectId,
                    owner_id: params.userId,
                    title: t.title,
                    instructions: t.instructions,
                    priority: t.priority ?? 'MEDIUM',
                    requires_review: t.requiresReview ?? true,
                    status: 'READY',
                    idempotency_key: `task:${params.projectId}:${t.taskKey}`
                  }
                }
              );
              plannedTasks += 1;
            }
            await this.rest(
              params.accessToken,
              `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}`,
              { method: 'PATCH', body: { status: 'COMPLETED', updated_at: new Date().toISOString() } }
            );
            if (params.adapters.debitCredits && (planOut.creditsUsed ?? 0) > 0) {
              await params.adapters.debitCredits({
                userId: params.userId,
                projectId: params.projectId,
                taskId: null,
                credits: planOut.creditsUsed!,
                idempotencyKey: `debit:plan:${preq.id}`,
                source: 'codex_exec',
                providerName: 'codex_subscription',
                inputTokens: planOut.providerInputTokens ?? 0,
                cachedTokens: planOut.providerCachedTokens ?? 0,
                outputTokens: planOut.providerOutputTokens ?? 0
              });
            }
            continue;
          }
        }

        // Step B: Check for WAITING_FOR_REVIEW tasks first
        const reviewTaskRes = await this.rest(
          params.accessToken,
          `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&status=eq.WAITING_FOR_REVIEW&order=created_at.asc&limit=1`
        );
        const wfrTasks = Array.isArray(reviewTaskRes.data)
          ? (reviewTaskRes.data as Record<string, unknown>[])
          : [];
        if (wfrTasks.length > 0) {
          const task = wfrTasks[0];
          const taskId = String(task.id);
          const attemptNum = Number(task.attempt_number ?? 1);
          const repRes = await this.rest(
            params.accessToken,
            `/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&order=submitted_at.desc&limit=1`
          );
          const report =
            Array.isArray(repRes.data) && repRes.data[0]
              ? (repRes.data[0] as Record<string, unknown>)
              : { id: `rep-missing-${taskId}`, implementation_summary: '' };

          aiCalls += 1;
          reviewedTasks += 1;
          const revOut = await params.adapters.runReviewer({
            userId: params.userId,
            projectId: params.projectId,
            task,
            report,
            workspacePath: params.workspacePath
          });

          await this.rest(
            params.accessToken,
            `/rest/v1/reviews?on_conflict=project_id,idempotency_key`,
            {
              method: 'POST',
              prefer: 'resolution=ignore-duplicates,return=representation',
              body: {
                review_key: revOut.reviewKey,
                project_id: params.projectId,
                owner_id: params.userId,
                task_id: taskId,
                report_id: report.id,
                review_summary: revOut.reviewSummary,
                requested_corrections: revOut.requestedCorrections ?? [],
                review_decision: revOut.reviewDecision,
                idempotency_key: `rev:${taskId}:${attemptNum}:${revOut.reviewKey}`
              }
            }
          );

          if (revOut.reviewDecision === 'ACCEPTED') {
            await this.rest(
              params.accessToken,
              `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${Number(task.version ?? 1)}`,
              { method: 'PATCH', body: { status: 'COMPLETED' } }
            );
          } else if (
            revOut.reviewDecision === 'CHANGES_REQUIRED' &&
            attemptNum < this.maxCorrectionAttempts
          ) {
            await this.rest(
              params.accessToken,
              `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${Number(task.version ?? 1)}`,
              { method: 'PATCH', body: { status: 'READY' } }
            );
          } else {
            // Prevent unlimited correction loops by escalating to BLOCKED
            await this.rest(
              params.accessToken,
              `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${Number(task.version ?? 1)}`,
              { method: 'PATCH', body: { status: 'BLOCKED' } }
            );
            blockedTasks.push(taskId);
          }

          if (params.adapters.debitCredits && (revOut.creditsUsed ?? 0) > 0) {
            await params.adapters.debitCredits({
              userId: params.userId,
              projectId: params.projectId,
              taskId,
              credits: revOut.creditsUsed!,
              idempotencyKey: `debit:rev:${taskId}:${attemptNum}`,
              source: 'codex_exec',
              providerName: 'codex_subscription',
              inputTokens: revOut.providerInputTokens ?? 0,
              cachedTokens: revOut.providerCachedTokens ?? 0,
              outputTokens: revOut.providerOutputTokens ?? 0
            });
          }
          continue;
        }

        // Step B.5: Recover stale or orphaned CLAIMED/IN_PROGRESS/TESTING tasks
        const inFlightRes = await this.rest(
          params.accessToken,
          `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&status=in.(CLAIMED,IN_PROGRESS,TESTING)&order=created_at.asc`
        );
        const rawInFlight = Array.isArray(inFlightRes.data)
          ? (inFlightRes.data as Record<string, unknown>[])
          : [];
        const inFlightTasks = rawInFlight.filter((t) =>
          ['CLAIMED', 'IN_PROGRESS', 'TESTING'].includes(String(t.status ?? ''))
        );
        let recoveredAny = false;
        for (const stuck of inFlightTasks) {
          const leaseExpMs = stuck.claim_expiry ? Date.parse(String(stuck.claim_expiry)) : 0;
          const isExpired = !Number.isFinite(leaseExpMs) || leaseExpMs <= Date.now();
          // Since activeCycles guarantees no other worker is running in this bridge for this project,
          // any task stuck in CLAIMED/IN_PROGRESS/TESTING on iter===0 or with an expired lease is orphaned.
          if (iter === 0 || isExpired) {
            const stuckId = String(stuck.id);
            const stuckVer = Number(stuck.version ?? 1);
            const stuckAttempt = Number(stuck.attempt_number ?? 1);
            const repCheck = await this.rest(
              params.accessToken,
              `/rest/v1/reports?task_id=eq.${encodeURIComponent(stuckId)}&project_id=eq.${encodeURIComponent(params.projectId)}&attempt_number=eq.${stuckAttempt}&limit=1`
            );
            const hasReport = Array.isArray(repCheck.data) && repCheck.data.length > 0;
            if (hasReport) {
              await this.rest(
                params.accessToken,
                `/rest/v1/tasks?id=eq.${encodeURIComponent(stuckId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${stuckVer}`,
                {
                  method: 'PATCH',
                  body: {
                    status: 'WAITING_FOR_REVIEW',
                    claim_owner: null,
                    claim_session_id: null,
                    claim_expiry: null
                  }
                }
              );
            } else {
              const recoveredAttempt = Math.max(0, stuckAttempt - 1);
              const nextStatus =
                recoveredAttempt >= this.maxCorrectionAttempts ? 'BLOCKED' : 'READY';
              await this.rest(
                params.accessToken,
                `/rest/v1/tasks?id=eq.${encodeURIComponent(stuckId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${stuckVer}`,
                {
                  method: 'PATCH',
                  body: {
                    status: nextStatus,
                    attempt_number: recoveredAttempt,
                    claim_owner: null,
                    claim_session_id: null,
                    claim_expiry: null
                  }
                }
              );
              if (nextStatus === 'BLOCKED') blockedTasks.push(stuckId);
            }
            recoveredTasks += 1;
            recoveredAny = true;
          }
        }
        if (recoveredAny) {
          continue;
        }

        // Step C: Claim and execute next READY task
        const readyRes = await this.rest(
          params.accessToken,
          `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&status=eq.READY&order=created_at.asc&limit=1`
        );
        const readyTasks = Array.isArray(readyRes.data)
          ? (readyRes.data as Record<string, unknown>[])
          : [];
        if (readyTasks.length > 0) {
          const task = readyTasks[0];
          const taskId = String(task.id);
          const nextAttempt = Number(task.attempt_number ?? 0) + 1;
          const claim = await sync.claimTask(
            taskId,
            Number(task.version ?? 1),
            `orch-${Date.now()}`
          );
          if (!claim.ok) {
            continue;
          }

          let curVer = Number(claim.task.version ?? 2);
          const patchInProgress = await this.rest(
            params.accessToken,
            `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${curVer}`,
            {
              method: 'PATCH',
              prefer: 'return=representation',
              body: { status: 'IN_PROGRESS', attempt_number: nextAttempt }
            }
          );
          if (patchInProgress.ok && Array.isArray(patchInProgress.data) && patchInProgress.data[0]) {
            curVer = Number((patchInProgress.data[0] as { version: number }).version);
          }

          const leaseRenewTimer = setInterval(() => {
            const newExpiry = new Date(Date.now() + 15 * 60 * 1000).toISOString();
            void this.rest(
              params.accessToken,
              `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
              { method: 'PATCH', body: { claim_expiry: newExpiry } }
            ).catch(() => {});
          }, 60_000);

          aiCalls += 1;
          executedTasks += 1;
          let workOut: WorkerExecutionOutput;
          try {
            workOut = await params.adapters.runWorker({
              userId: params.userId,
              projectId: params.projectId,
              task: claim.task,
              workspacePath: params.workspacePath,
              attemptNumber: nextAttempt
            });
          } catch (err) {
            clearInterval(leaseRenewTimer);
            const revertAttempt = Math.max(0, nextAttempt - 1);
            const revertStatus =
              revertAttempt >= this.maxCorrectionAttempts ? 'BLOCKED' : 'READY';
            await this.rest(
              params.accessToken,
              `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${curVer}`,
              {
                method: 'PATCH',
                body: {
                  status: revertStatus,
                  attempt_number: revertAttempt,
                  claim_owner: null,
                  claim_session_id: null,
                  claim_expiry: null
                }
              }
            );
            throw new DevBridgeDomainError(
              'WORKER_FAILED',
              err instanceof Error ? err.message : String(err)
            );
          } finally {
            clearInterval(leaseRenewTimer);
          }

          const patchTesting = await this.rest(
            params.accessToken,
            `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${curVer}`,
            {
              method: 'PATCH',
              prefer: 'return=representation',
              body: { status: 'TESTING' }
            }
          );
          if (patchTesting.ok && Array.isArray(patchTesting.data) && patchTesting.data[0]) {
            curVer = Number((patchTesting.data[0] as { version: number }).version);
          }

          await this.rest(
            params.accessToken,
            `/rest/v1/reports?on_conflict=project_id,idempotency_key`,
            {
              method: 'POST',
              prefer: 'resolution=ignore-duplicates,return=representation',
              body: {
                report_key: workOut.reportKey,
                project_id: params.projectId,
                owner_id: params.userId,
                task_id: taskId,
                attempt_number: nextAttempt,
                implementation_summary: workOut.implementationSummary,
                modified_files: workOut.modifiedFiles ?? [],
                commands_executed: workOut.commandsExecuted ?? [],
                test_results: workOut.testResults ?? '',
                passed_tests: workOut.passedTests,
                failed_tests: workOut.failedTests,
                completion_status: workOut.completionStatus,
                idempotency_key: `rep:${taskId}:${nextAttempt}:${workOut.reportKey}`
              }
            }
          );

          const targetTaskStatus =
            workOut.completionStatus === 'READY_FOR_REVIEW'
              ? 'WAITING_FOR_REVIEW'
              : workOut.completionStatus;
          await this.rest(
            params.accessToken,
            `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(params.userId)}&version=eq.${curVer}`,
            {
              method: 'PATCH',
              body: {
                status: targetTaskStatus,
                claim_owner: null,
                claim_session_id: null,
                claim_expiry: null
              }
            }
          );

          if (params.adapters.debitCredits && (workOut.creditsUsed ?? 0) > 0) {
            await params.adapters.debitCredits({
              userId: params.userId,
              projectId: params.projectId,
              taskId,
              credits: workOut.creditsUsed!,
              idempotencyKey: `debit:work:${taskId}:${nextAttempt}`,
              source: 'antigravity_run',
              providerName: 'antigravity_ide',
              inputTokens: workOut.providerInputTokens ?? 0,
              cachedTokens: workOut.providerCachedTokens ?? 0,
              outputTokens: workOut.providerOutputTokens ?? 0
            });
          }
          continue;
        }

        // Step D: No pending plans, no WFR, no READY tasks -> check completion or idle!
        const allTasksRes = await this.rest(
          params.accessToken,
          `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&select=id,status`
        );
        const allTasks = Array.isArray(allTasksRes.data)
          ? (allTasksRes.data as Array<{ id: string; status: string }>)
          : [];
        const allCompleted =
          allTasks.length > 0 && allTasks.every((t) => t.status === 'COMPLETED');
        if (allCompleted) {
          await this.rest(
            params.accessToken,
            `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
            { method: 'PATCH', body: { status: 'COMPLETED' } }
          );
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            completedProject: true,
            blockedTasks
          };
        }

        return {
          ok: true,
          idle: aiCalls === 0,
          aiCalls,
          plannedTasks,
          executedTasks,
          reviewedTasks,
          recoveredTasks,
          completedProject: false,
          blockedTasks
        };
      }

      return {
        ok: true,
        idle: aiCalls === 0,
        aiCalls,
        plannedTasks,
        executedTasks,
        reviewedTasks,
        recoveredTasks,
        completedProject: false,
        blockedTasks
      };
    } finally {
      this.activeCycles.delete(lockKey);
    }
  }
}

