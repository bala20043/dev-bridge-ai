import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL,
  SupabaseStoreSync
} from '../storage/supabase-store-sync.js';
import { isProjectBudgetExceeded } from './elapsed-time.js';

export const DEFAULT_MAX_CORRECTION_ATTEMPTS = 2;
export const DEFAULT_MAX_AI_CALLS_PER_CYCLE = 6;
export const DEFAULT_MAX_TOKENS_PER_CYCLE = 120_000;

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

export interface TrackedProcessHandle {
  id: string;
  pid?: number;
  kill: (signal?: NodeJS.Signals | number) => boolean | void;
}

export type ProcessSpawnTracker = (proc: TrackedProcessHandle) => () => void;

export interface WorkerProgressEvent {
  projectId: string;
  taskId?: string;
  phase:
    | 'planning'
    | 'claiming'
    | 'starting'
    | 'running'
    | 'testing'
    | 'reporting'
    | 'reviewing'
    | 'completed'
    | 'failed'
    | 'paused'
    | 'idle';
  message: string;
  pid?: number;
  elapsedMs?: number;
  stdoutBytes?: number;
  stderrBytes?: number;
}

export interface EngineAdapters {
  runPlanner: (ctx: {
    userId: string;
    projectId: string;
    goalSummary: string;
    workspacePath: string;
    onProcessSpawned?: ProcessSpawnTracker;
  }) => Promise<PlannerOutput>;
  runWorker: (ctx: {
    userId: string;
    projectId: string;
    task: Record<string, unknown>;
    workspacePath: string;
    attemptNumber: number;
    workspaceApproved?: boolean;
    onProcessSpawned?: ProcessSpawnTracker;
    onProgress?: (event: WorkerProgressEvent) => void;
  }) => Promise<WorkerExecutionOutput>;
  runReviewer: (ctx: {
    userId: string;
    projectId: string;
    task: Record<string, unknown>;
    report: Record<string, unknown>;
    workspacePath: string;
    onProcessSpawned?: ProcessSpawnTracker;
  }) => Promise<ReviewOutput>;
  debitCredits?: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
}

export interface OrchestrationCycleResult {
  ok: boolean;
  idle: boolean;
  aiCalls: number;
  tokensUsedThisCycle?: number;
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
  maxAiCallsPerCycle?: number;
  maxTokensPerCycle?: number;
  autoRetryOnFailure?: boolean;
  env?: Record<string, string | undefined>;
}

export class EngineOrchestrator {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly maxCorrectionAttempts: number;
  private readonly maxAiCallsPerCycle: number;
  private readonly maxTokensPerCycle: number;
  private readonly autoRetryOnFailure: boolean;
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
    this.maxCorrectionAttempts = Math.min(
      3,
      Math.max(1, options.maxCorrectionAttempts ?? DEFAULT_MAX_CORRECTION_ATTEMPTS)
    );
    this.maxAiCallsPerCycle = Math.min(
      10,
      Math.max(1, options.maxAiCallsPerCycle ?? DEFAULT_MAX_AI_CALLS_PER_CYCLE)
    );
    this.maxTokensPerCycle = Math.max(
      1000,
      options.maxTokensPerCycle ?? DEFAULT_MAX_TOKENS_PER_CYCLE
    );
    this.autoRetryOnFailure = options.autoRetryOnFailure ?? false;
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

  private async mustRest(
    accessToken: string,
    pathAndQuery: string,
    init: { method?: string; body?: unknown; prefer?: string } = {},
    label = pathAndQuery
  ): Promise<unknown> {
    const res = await this.rest(accessToken, pathAndQuery, init);
    if (!res.ok) {
      const msg =
        res.data && typeof res.data === 'object' && 'message' in res.data
          ? String((res.data as { message: unknown }).message)
          : `HTTP ${res.status}`;
      throw new DevBridgeDomainError(
        'SUPABASE_MUTATION_FAILED',
        `Supabase mutation failed (${label}): ${msg}`
      );
    }
    return res.data;
  }

  private async patchTaskChecked(
    accessToken: string,
    userId: string,
    taskId: string,
    expectedVersion: number,
    body: Record<string, unknown>,
    label: string
  ): Promise<Record<string, unknown>> {
    const data = await this.mustRest(
      accessToken,
      `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(userId)}&version=eq.${expectedVersion}`,
      {
        method: 'PATCH',
        prefer: 'return=representation',
        body
      },
      label
    );
    if (!Array.isArray(data) || data.length !== 1) {
      throw new DevBridgeDomainError(
        'TASK_VERSION_CONFLICT',
        `Task ${taskId} version conflict at v${expectedVersion} during ${label}.`
      );
    }
    return data[0] as Record<string, unknown>;
  }

  private async debitCreditsViaRpc(
    accessToken: string,
    input: CreditDebitInput
  ): Promise<{ ok: boolean; balance: number }> {
    const stage = input.idempotencyKey.startsWith('debit:plan:')
      ? 'plan'
      : input.idempotencyKey.startsWith('debit:rev:')
        ? 'review'
        : 'work';
    const res = await this.rest(accessToken, '/rest/v1/rpc/debit_project_credits_safe', {
      method: 'POST',
      body: {
        p_project_id: input.projectId,
        p_task_id: input.taskId,
        p_stage: stage,
        p_idempotency_key: input.idempotencyKey,
        p_provider_input_tokens: input.inputTokens,
        p_provider_cached_tokens: input.cachedTokens,
        p_provider_output_tokens: input.outputTokens
      }
    });
    if (!res.ok) {
      const msg =
        res.data && typeof res.data === 'object' && 'message' in res.data
          ? String((res.data as { message: unknown }).message)
          : `HTTP ${res.status}`;
      if (/INSUFFICIENT_DEVBRIDGE_CREDITS/i.test(msg)) {
        return { ok: false, balance: 0 };
      }
      throw new DevBridgeDomainError(
        'SUPABASE_MUTATION_FAILED',
        `Supabase mutation failed (debit_project_credits_safe): ${msg}`
      );
    }
    const out = (res.data && typeof res.data === 'object' ? res.data : {}) as {
      ok?: boolean;
      balance?: number;
    };
    return {
      ok: out.ok !== false,
      balance: Number(out.balance ?? 0)
    };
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

  public isCycleActive(userId: string, projectId: string): boolean {
    return this.activeCycles.has(`${userId}:${projectId}`);
  }

  private async pauseProjectOnBlockingFailure(
    accessToken: string,
    userId: string,
    projectId: string,
    reason?: string,
    taskId?: string | null
  ): Promise<void> {
    await this.rest(
      accessToken,
      `/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}&status=eq.RUNNING`,
      { method: 'PATCH', body: { status: 'PAUSED' } }
    ).catch(() => {});
    if (reason && reason.trim()) {
      await this.rest(accessToken, '/rest/v1/communication_events', {
        method: 'POST',
        body: {
          project_id: projectId,
          owner_id: userId,
          task_id: taskId || null,
          event_type: 'EXECUTION_BLOCKED',
          actor_role: 'system',
          summary: reason.trim().slice(0, 500),
          metadata: {
            taskId: taskId || null,
            errorMessage: reason.trim().slice(0, 500)
          }
        }
      }).catch(() => {});
    }
  }

  private isBudgetExceeded(project: Record<string, unknown>): boolean {
    return isProjectBudgetExceeded(project);
  }

  public async runProjectCycle(params: {
    userId: string;
    accessToken: string;
    projectId: string;
    workspacePath: string;
    workspaceApproved?: boolean;
    adapters: EngineAdapters;
    maxIterations?: number;
    maxAiCallsPerCycle?: number;
    maxTokensPerCycle?: number;
    onProcessSpawned?: ProcessSpawnTracker;
    onProgress?: (event: WorkerProgressEvent) => void;
  }): Promise<OrchestrationCycleResult> {
    const lockKey = `${params.userId}:${params.projectId}`;
    if (this.activeCycles.has(lockKey)) {
      throw new DevBridgeDomainError(
        'ORCHESTRATION_IN_PROGRESS',
        'An orchestration cycle is already running for this project.'
      );
    }
    this.activeCycles.add(lockKey);

    const debitCreditsFn =
      params.adapters.debitCredits ??
      ((input: CreditDebitInput) => this.debitCreditsViaRpc(params.accessToken, input));

    let aiCalls = 0;
    let tokensUsedThisCycle = 0;
    let plannedTasks = 0;
    let executedTasks = 0;
    let reviewedTasks = 0;
    let recoveredTasks = 0;
    const blockedTasks: string[] = [];
    const maxAiCalls = Math.min(10, Math.max(1, params.maxAiCallsPerCycle ?? this.maxAiCallsPerCycle));
    const maxTokens = Math.max(1000, params.maxTokensPerCycle ?? this.maxTokensPerCycle);

    const emitProgress = (event: Omit<WorkerProgressEvent, 'projectId'>) => {
      params.onProgress?.({ projectId: params.projectId, ...event });
    };

    try {
      const sync = new SupabaseStoreSync({
        supabaseUrl: this.supabaseUrl,
        publishableKey: this.publishableKey,
        fetchFn: this.fetchFn,
        env: this.env
      });
      sync.setSession({ userId: params.userId, accessToken: params.accessToken });

      const maxIter = Math.min(10, Math.max(1, params.maxIterations ?? 6));

      for (let iter = 0; iter < maxIter; iter += 1) {
        if (aiCalls >= maxAiCalls) {
          emitProgress({ phase: 'paused', message: `Reached per-cycle AI call cap (${maxAiCalls}).` });
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            completedProject: false,
            pausedReason: 'MAX_AI_CALLS_REACHED',
            blockedTasks
          };
        }
        if (tokensUsedThisCycle >= maxTokens) {
          emitProgress({
            phase: 'paused',
            message: `Reached per-cycle token budget (${tokensUsedThisCycle}/${maxTokens}).`
          });
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            completedProject: false,
            pausedReason: 'TOKEN_BUDGET_REACHED',
            blockedTasks
          };
        }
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
            const existingTasksRes = await this.rest(
              params.accessToken,
              `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&select=id&limit=1`
            );
            if (Array.isArray(existingTasksRes.data) && existingTasksRes.data.length > 0) {
              await this.mustRest(
                params.accessToken,
                `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}`,
                { method: 'PATCH', body: { status: 'COMPLETED', updated_at: new Date().toISOString() } },
                'complete_duplicate_planning_request'
              );
              continue;
            }
            aiCalls += 1;
            emitProgress({ phase: 'planning', message: 'Codex planner generating tasks...' });
            let planOut: PlannerOutput;
            try {
              planOut = await params.adapters.runPlanner({
                userId: params.userId,
                projectId: params.projectId,
                goalSummary: String(preq.goal_summary ?? ''),
                workspacePath: params.workspacePath,
                onProcessSpawned: params.onProcessSpawned
              });
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              emitProgress({
                phase: 'failed',
                message: errMsg
              });
              await this.rest(
                params.accessToken,
                `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}`,
                { method: 'PATCH', body: { status: 'PENDING', updated_at: new Date().toISOString() } }
              );
              await this.pauseProjectOnBlockingFailure(
                params.accessToken,
                params.userId,
                params.projectId,
                errMsg,
                null
              );
              throw err;
            }
            tokensUsedThisCycle +=
              Number(planOut.providerInputTokens ?? 0) + Number(planOut.providerOutputTokens ?? 0);
            await this.mustRest(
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
              },
              'upsert_plan'
            );
            for (const t of planOut.tasks) {
              await this.mustRest(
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
                },
                `upsert_task(${t.taskKey})`
              );
              plannedTasks += 1;
            }
            await this.mustRest(
              params.accessToken,
              `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}`,
              { method: 'PATCH', body: { status: 'COMPLETED', updated_at: new Date().toISOString() } },
              'complete_planning_request'
            );
            if ((planOut.creditsUsed ?? 0) > 0) {
              await debitCreditsFn({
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
          emitProgress({
            taskId,
            phase: 'reviewing',
            message: `Codex reviewing attempt ${attemptNum} for "${String(task.title ?? taskId)}"...`
          });
          let revOut: ReviewOutput;
          try {
            revOut = await params.adapters.runReviewer({
              userId: params.userId,
              projectId: params.projectId,
              task,
              report,
              workspacePath: params.workspacePath,
              onProcessSpawned: params.onProcessSpawned
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            emitProgress({
              taskId,
              phase: 'failed',
              message: errMsg
            });
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              errMsg,
              taskId
            );
            throw err;
          }
          tokensUsedThisCycle +=
            Number(revOut.providerInputTokens ?? 0) + Number(revOut.providerOutputTokens ?? 0);

          await this.mustRest(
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
            },
            'upsert_review'
          );

          const taskVer = Number(task.version ?? 1);
          if (revOut.reviewDecision === 'ACCEPTED') {
            await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              taskId,
              taskVer,
              { status: 'COMPLETED' },
              'WAITING_FOR_REVIEW->COMPLETED'
            );
          } else if (
            revOut.reviewDecision === 'CHANGES_REQUIRED' &&
            attemptNum < this.maxCorrectionAttempts
          ) {
            await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              taskId,
              taskVer,
              { status: 'READY' },
              'WAITING_FOR_REVIEW->READY'
            );
          } else {
            // Prevent unlimited correction loops by escalating to BLOCKED
            await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              taskId,
              taskVer,
              { status: 'BLOCKED' },
              'WAITING_FOR_REVIEW->BLOCKED'
            );
            blockedTasks.push(taskId);
          }

          if ((revOut.creditsUsed ?? 0) > 0) {
            await debitCreditsFn({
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

        // Step B.5: Recover ONLY expired CLAIMED/IN_PROGRESS/TESTING task leases (never active claims, never decrement attempt_number)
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
          const leaseExpMs = stuck.claim_expiry ? Date.parse(String(stuck.claim_expiry)) : NaN;
          const isExpired = Number.isFinite(leaseExpMs) && leaseExpMs <= Date.now();
          if (!isExpired) {
            continue;
          }

          const stuckId = String(stuck.id);
          let stuckVer = Number(stuck.version ?? 1);
          const stuckStatus = String(stuck.status ?? '');
          const stuckAttempt = Number(stuck.attempt_number ?? 1);
          const repCheck = await this.rest(
            params.accessToken,
            `/rest/v1/reports?task_id=eq.${encodeURIComponent(stuckId)}&project_id=eq.${encodeURIComponent(params.projectId)}&attempt_number=eq.${stuckAttempt}&limit=1`
          );
          const hasReport =
            Array.isArray(repCheck.data) &&
            repCheck.data.some(
              (r) =>
                String((r as Record<string, unknown>).task_id ?? stuckId) === stuckId &&
                Number((r as Record<string, unknown>).attempt_number ?? stuckAttempt) === stuckAttempt
            );
          if (stuckStatus === 'TESTING' && hasReport) {
            await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              stuckId,
              stuckVer,
              {
                status: 'WAITING_FOR_REVIEW',
                claim_owner: null,
                claim_session_id: null,
                claim_expiry: null
              },
              'expired TESTING->WAITING_FOR_REVIEW'
            );
          } else {
            const blockedRow = await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              stuckId,
              stuckVer,
              {
                status: 'BLOCKED',
                claim_owner: null,
                claim_session_id: null,
                claim_expiry: null
              },
              `expired ${stuckStatus}->BLOCKED`
            );
            stuckVer = Number(blockedRow.version ?? stuckVer + 1);
            if (this.autoRetryOnFailure && stuckAttempt < this.maxCorrectionAttempts) {
              await this.patchTaskChecked(
                params.accessToken,
                params.userId,
                stuckId,
                stuckVer,
                { status: 'READY' },
                'expired BLOCKED->READY'
              );
            } else {
              blockedTasks.push(stuckId);
            }
          }
          recoveredTasks += 1;
          recoveredAny = true;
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
          if (nextAttempt > this.maxCorrectionAttempts) {
            await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              taskId,
              Number(task.version ?? 1),
              { status: 'BLOCKED' },
              'READY->BLOCKED(maxAttempts)'
            );
            blockedTasks.push(taskId);
            continue;
          }

          // Duplicate execution guard: if a report already exists for (taskId, nextAttempt), move to review instead of re-running AI
          const dupRepCheck = await this.rest(
            params.accessToken,
            `/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&attempt_number=eq.${nextAttempt}&limit=1`
          );
          const hasDupReport =
            Array.isArray(dupRepCheck.data) &&
            dupRepCheck.data.some(
              (r) =>
                String((r as Record<string, unknown>).task_id ?? taskId) === taskId &&
                Number((r as Record<string, unknown>).attempt_number) === nextAttempt
            );
          if (hasDupReport) {
            const claimDup = await sync.claimTask(
              taskId,
              Number(task.version ?? 1),
              `orch-dup-${Date.now()}`
            );
            if (claimDup.ok) {
              let dv = Number(claimDup.task.version ?? 2);
              const ip = await this.patchTaskChecked(params.accessToken, params.userId, taskId, dv, { status: 'IN_PROGRESS', attempt_number: nextAttempt }, 'dup CLA->IP');
              dv = Number(ip.version ?? dv + 1);
              const ts = await this.patchTaskChecked(params.accessToken, params.userId, taskId, dv, { status: 'TESTING' }, 'dup IP->TEST');
              dv = Number(ts.version ?? dv + 1);
              await this.patchTaskChecked(params.accessToken, params.userId, taskId, dv, { status: 'WAITING_FOR_REVIEW', claim_owner: null, claim_session_id: null, claim_expiry: null }, 'dup TEST->WFR');
            }
            continue;
          }

          emitProgress({
            taskId,
            phase: 'claiming',
            message: `Claiming "${String(task.title ?? taskId)}" (attempt ${nextAttempt})...`
          });
          const claim = await sync.claimTask(
            taskId,
            Number(task.version ?? 1),
            `orch-${Date.now()}`
          );
          if (!claim.ok) {
            continue;
          }

          let curVer = Number(claim.task.version ?? 2);
          const inProgressRow = await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            { status: 'IN_PROGRESS', attempt_number: nextAttempt },
            'CLAIMED->IN_PROGRESS'
          );
          curVer = Number(inProgressRow.version ?? curVer + 1);

          let leaseQueue: Promise<void> = Promise.resolve();
          const leaseRenewTimer = setInterval(() => {
            leaseQueue = leaseQueue.then(async () => {
              const newExpiry = new Date(Date.now() + 15 * 60 * 1000).toISOString();
              const renewed = await this.patchTaskChecked(
                params.accessToken,
                params.userId,
                taskId,
                curVer,
                { claim_expiry: newExpiry },
                'renew_lease'
              );
              curVer = Number(renewed.version ?? curVer + 1);
            }).catch(() => {});
          }, 60_000);

          aiCalls += 1;
          executedTasks += 1;
          emitProgress({
            taskId,
            phase: 'starting',
            message: `Starting Antigravity AI for "${String(task.title ?? taskId)}" (attempt ${nextAttempt})...`
          });
          let workOut: WorkerExecutionOutput;
          try {
            workOut = await params.adapters.runWorker({
              userId: params.userId,
              projectId: params.projectId,
              task: inProgressRow,
              workspacePath: params.workspacePath,
              attemptNumber: nextAttempt,
              workspaceApproved: params.workspaceApproved,
              onProcessSpawned: params.onProcessSpawned,
              onProgress: params.onProgress
            });
          } catch (err) {
            clearInterval(leaseRenewTimer);
            await leaseQueue;
            const errMsg = err instanceof Error ? err.message : String(err);
            emitProgress({ taskId, phase: 'failed', message: errMsg });
            if (this.autoRetryOnFailure && nextAttempt < this.maxCorrectionAttempts) {
              const failedRow = await this.patchTaskChecked(
                params.accessToken,
                params.userId,
                taskId,
                curVer,
                {
                  status: 'FAILED',
                  claim_owner: null,
                  claim_session_id: null,
                  claim_expiry: null
                },
                'IN_PROGRESS->FAILED'
              );
              curVer = Number(failedRow.version ?? curVer + 1);
              await this.patchTaskChecked(
                params.accessToken,
                params.userId,
                taskId,
                curVer,
                { status: 'READY' },
                'FAILED->READY'
              );
            } else {
              await this.patchTaskChecked(
                params.accessToken,
                params.userId,
                taskId,
                curVer,
                {
                  status: 'FAILED',
                  claim_owner: null,
                  claim_session_id: null,
                  claim_expiry: null
                },
                'IN_PROGRESS->FAILED(no-auto-retry)'
              );
              blockedTasks.push(taskId);
            }
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              errMsg,
              taskId
            );
            throw new DevBridgeDomainError('WORKER_FAILED', errMsg);
          } finally {
            clearInterval(leaseRenewTimer);
          }

          tokensUsedThisCycle +=
            Number(workOut.providerInputTokens ?? 0) + Number(workOut.providerOutputTokens ?? 0);

          await leaseQueue;
          const testingRow = await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            { status: 'TESTING' },
            'IN_PROGRESS->TESTING'
          );
          curVer = Number(testingRow.version ?? curVer + 1);

          await this.mustRest(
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
            },
            'upsert_report'
          );

          const targetTaskStatus =
            workOut.completionStatus === 'READY_FOR_REVIEW'
              ? 'WAITING_FOR_REVIEW'
              : workOut.completionStatus;
          await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            {
              status: targetTaskStatus,
              claim_owner: null,
              claim_session_id: null,
              claim_expiry: null
            },
            `TESTING->${targetTaskStatus}`
          );

          if ((workOut.creditsUsed ?? 0) > 0) {
            const debitRes = await debitCreditsFn({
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
            if (!debitRes.ok) {
              await this.rest(
                params.accessToken,
                `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
                { method: 'PATCH', body: { status: 'PAUSED' } }
              );
              return {
                ok: false,
                idle: false,
                aiCalls,
                tokensUsedThisCycle,
                plannedTasks,
                executedTasks,
                reviewedTasks,
                recoveredTasks,
                completedProject: false,
                pausedReason: 'CREDIT_EXHAUSTED',
                blockedTasks
              };
            }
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
          await this.mustRest(
            params.accessToken,
            `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
            { method: 'PATCH', body: { status: 'COMPLETED' } },
            'complete_project'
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

