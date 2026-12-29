import { createHash } from 'node:crypto';
import path from 'node:path';
import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL,
  SupabaseStoreSync
} from '../storage/supabase-store-sync.js';
import {
  allocateStageTimeBudget,
  computeRemainingProjectMs,
  DEFAULT_HEARTBEAT_LEASE_SECONDS,
  isHeartbeatLeaseExpired,
  isProjectBudgetExceeded
} from './elapsed-time.js';
import { normalizeTelemetryForDebitRpc } from './token-telemetry.js';
import {
  computeWorkspaceSourceFingerprint,
  detectUnsupportedMandatoryChecks,
  evaluateProjectVerification,
  parseProjectBrief,
  reconcileBackendTargetLayout,
  reconcileBriefVersions,
  targetPatternsOverlap,
  validatePlanAgainstBrief,
  type BriefReconciliationPreview,
  type ProjectBriefSpec,
  type ProjectVerificationSummary,
  type StructuredPlanTaskInput,
  type UnsupportedMandatoryCheck
} from '../verification/index.js';
import { summarizeDeduplicatedTests } from '../verification/test-identity.js';
import { validateWorkerCommandBudgetForTask } from './real-engine-adapters.js';
import { probeWindowsIsolationCapability } from '../runtime/execution-policy.js';
import {
  findEligibleUnreviewedReport,
  isReportEligibleForTaskReview,
  resolveAuthoritativeBriefIdentity,
  validateCommittedReportEvidence
} from '../core/execution-readiness.js';
import {
  classifyStageLedgerEntry,
  validateLedgerDebitEntry
} from './debit-validation.js';
import {
  DurableReviewTransactionStore,
  REVIEW_TX_STORE_SCHEMA_VERSION,
  ReviewTransactionStoreError,
  type ReviewTransactionRecord
} from './review-transaction-store.js';
import '../runtime/isolation-manager.js';

export const DEFAULT_MAX_CORRECTION_ATTEMPTS = 2;
export const DEFAULT_MAX_TIMEOUT_CONTINUATIONS = 3;
export const DEFAULT_MAX_AI_CALLS_PER_CYCLE = 6;
export const DEFAULT_MAX_TOKENS_PER_CYCLE = 120_000;
export const DEFAULT_MAX_PARALLEL_WORKERS = 2;
export const STALE_PLANNING_MS = 120_000;
export const STAGE_CREDIT_COSTS = {
  planning: 500,
  development: 1500,
  review: 300
} as const;

export type ReviewCommitState =
  | 'BLOCKED_BEFORE_COMMIT'
  | 'COMMIT_CONFIRMED'
  | 'COMMIT_REJECTED'
  | 'COMMIT_OUTCOME_UNKNOWN'
  | 'COMMIT_RECONCILED'
  | 'MANUAL_REVIEW_REQUIRED';

export const REVIEW_COMMIT_MESSAGES = {
  blockedBeforeCommit:
    'Review stopped before submission. No review credits were charged for this operation.',
  unknownOutcome:
    'Review confirmation was interrupted. DevBridge is checking whether the review and credits were recorded. No automatic retry will occur until confirmed.',
  reconciled:
    'Review and existing credit transaction confirmed. No additional credits were charged.',
  staleHistoricalBilling:
    'Historical review charge is confirmed and preserved (no refund and no duplicate charge), but the brief or task evidence changed after commit. Stale evidence cannot complete the current revision; manual review is required.',
  storeUnavailable:
    'Durable review transaction storage is unavailable or corrupt. DevBridge stopped before starting additional billable work.',
  rpcUnavailable:
    'Atomic review unavailable. Check migration 20261221160000 and the schema cache. Review stopped before submission. No review credits were charged for this operation.'
} as const;

export interface PendingReviewReconciliation {
  projectId: string;
  taskId: string;
  ownerId: string;
  reportId: string;
  attemptNumber: number;
  taskVersion: number;
  briefRevision: number;
  briefHash: string;
  sourceFingerprint?: string | null;
  requiredRequirementIds?: string[];
  reviewIdentity?: string;
  reviewIdempotencyKey: string;
  debitIdempotencyKey: string;
  expectedDebitAmount?: number;
  reviewDecision: string;
  nextTaskStatus: 'COMPLETED' | 'READY' | 'BLOCKED';
  recordedAt: string;
}

export interface WorkerDiagnostics {
  isTimeout: boolean;
  isDeadlineExceeded: boolean;
  exitCode: number | null;
  conversationId: string | null;
  conversationSupportedForResume: boolean;
  changedFiles: string[];
  partialSummary: string;
  partialStdoutBytes: number;
  elapsedMs: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

export class WorkerPartialTimeoutError extends DevBridgeDomainError {
  public readonly diagnostics: WorkerDiagnostics;

  public constructor(message: string, diagnostics: WorkerDiagnostics) {
    super('WORKER_PARTIAL_TIMEOUT', message, diagnostics as unknown as Record<string, unknown>);
    this.name = 'WorkerPartialTimeoutError';
    this.diagnostics = diagnostics;
  }
}

export interface FinalDeliveryReportSummary {
  projectId: string;
  projectName: string;
  status: 'COMPLETED';
  completedAt: string;
  completedTasks: number;
  totalTasks: number;
  passedTests: number;
  failedTests: number;
  uniqueFinalTests?: number | null;
  historicalTestPasses?: number;
  historicalRunCount?: number;
  testIdentitiesKnown?: boolean;
  modifiedFiles: string[];
  commandsExecuted: string[];
  acceptedReviews: number;
  reviewSummaries: string[];
  elapsedSeconds: number;
  creditsUsed: number;
  deliveryReportId?: string;
  verificationSummary?: ProjectVerificationSummary;
  unresolvedGaps?: string[];
  instructions?: string;
  knownLimitations?: string[];
}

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
  briefSpec?: ProjectBriefSpec;
  planValidation?: Record<string, unknown>;
  tasks: Array<{
    taskKey: string;
    title: string;
    instructions: string;
    acceptanceCriteria?: string[];
    requirementIds?: string[];
    verificationMethod?: string;
    artifacts?: string[];
    priority?: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
    requiresReview?: boolean;
    dependsOn?: string[];
    targetFiles?: string[];
    parallelSafe?: boolean;
  }>;
  creditsUsed?: number;
  providerInputTokens?: number;
  providerCachedTokens?: number;
  providerOutputTokens?: number;
  conversationId?: string | null;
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
  evidence?: Record<string, unknown>;
  verificationRunId?: string;
  sourceFingerprint?: string;
  creditsUsed?: number;
  providerInputTokens?: number;
  providerCachedTokens?: number;
  providerOutputTokens?: number;
  conversationId?: string | null;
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
  conversationId?: string | null;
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
  /** External CLI adapters must reject unsupported automatic cycles before any side effects. */
  assertAutomaticExecutionAllowed?: (stage?: 'chatgpt' | 'antigravity', userId?: string) => void | Promise<void>;
  runPlanner: (ctx: {
    userId: string;
    projectId: string;
    goalSummary: string;
    project?: Record<string, unknown> | null;
    briefSpec?: ProjectBriefSpec;
    workspacePath: string;
    stepTimeoutMs?: number | null;
    remainingProjectMs?: number | null;
    onProcessSpawned?: ProcessSpawnTracker;
  }) => Promise<PlannerOutput>;
  runWorker: (ctx: {
    userId: string;
    projectId: string;
    task: Record<string, unknown>;
    briefSpec?: ProjectBriefSpec;
    workspacePath: string;
    attemptNumber: number;
    workspaceApproved?: boolean;
    stepTimeoutMs?: number | null;
    remainingProjectMs?: number | null;
    conversationId?: string | null;
    changedFilesHint?: string[];
    partialSummaryHint?: string;
    divideRecommended?: boolean;
    onProcessSpawned?: ProcessSpawnTracker;
    onProgress?: (event: WorkerProgressEvent) => void;
    onBeforePromote?: () => Promise<{ ok: boolean; code?: string; reason?: string }>;
  }) => Promise<WorkerExecutionOutput>;
  runReviewer: (ctx: {
    userId: string;
    projectId: string;
    task: Record<string, unknown>;
    report: Record<string, unknown>;
    workspacePath: string;
    stepTimeoutMs?: number | null;
    remainingProjectMs?: number | null;
    onProcessSpawned?: ProcessSpawnTracker;
  }) => Promise<ReviewOutput>;
  debitCredits?: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
}

export interface ConnectionCheckOutcome {
  ok: boolean;
  code?: string;
  message: string;
  missingProviders?: string[];
  authExpiredProviders?: string[];
  technicalDetails?: string;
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
  parallelBatches?: number;
  verificationOnlyRecoveries?: number;
  partialTimeoutContinuations?: number;
  completedProject: boolean;
  hasMoreRunnableWork?: boolean;
  pausedReason?: string;
  error?: string;
  message?: string;
  technicalDetails?: string;
  missingProviders?: string[];
  blockedTasks: string[];
  deliveryReport?: FinalDeliveryReportSummary;
  verificationSummary?: ProjectVerificationSummary;
  planValidation?: Record<string, unknown>;
}

export interface OrchestratorOptions {
  supabaseUrl?: string;
  publishableKey?: string;
  fetchFn?: typeof fetch;
  maxCorrectionAttempts?: number;
  maxTimeoutContinuations?: number;
  maxAiCallsPerCycle?: number;
  maxTokensPerCycle?: number;
  maxParallelWorkers?: number;
  cliMaxTurnTimeoutMs?: number | null;
  autoRetryOnFailure?: boolean;
  /** Explicit test-double opt-in ONLY: allow event-then-PATCH completion if transactional RPC is absent. Production leaves false (fail-closed). */
  allowNonTransactionalCompletionFallback?: boolean;
  env?: Record<string, string | undefined>;
}

const PRIORITY_WEIGHT: Record<string, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1
};

export interface TaskSchedulingMeta {
  dependsOn: string[];
  targetFiles: string[];
  parallelSafe: boolean;
}

/**
 * Extracts dependency keys and disjoint file hints from task fields or structured acceptance_criteria tags.
 */
export function extractTaskSchedulingMeta(task: Record<string, unknown>): TaskSchedulingMeta {
  const deps = new Set<string>();
  const files = new Set<string>();
  let parallelSafe = task.parallelSafe === true || task.parallel_safe === true;

  const pushCsv = (raw: string, out: Set<string>) => {
    for (const part of raw.split(',')) {
      const cleaned = part.trim();
      if (cleaned) out.add(cleaned);
    }
  };

  for (const candidate of [task.depends_on, task.dependsOn]) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        const s = String(item ?? '').trim();
        if (s) deps.add(s);
      }
    } else if (typeof candidate === 'string' && candidate.trim()) {
      pushCsv(candidate, deps);
    }
  }

  for (const candidate of [task.target_files, task.targetFiles]) {
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        const s = String(item ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        if (s) files.add(s);
      }
    }
  }

  if (Array.isArray(task.acceptance_criteria)) {
    for (const entry of task.acceptance_criteria) {
      const str = String(entry ?? '').trim();
      const depMatch = /^\[devbridge:deps=([^\]]+)\]$/i.exec(str);
      if (depMatch) {
        pushCsv(depMatch[1], deps);
      }
      const fileMatch = /^\[devbridge:files=([^\]]+)\]$/i.exec(str);
      if (fileMatch) {
        for (const p of fileMatch[1].split(',')) {
          const norm = p.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
          if (norm) files.add(norm);
        }
      }
      if (/^\[devbridge:parallel=true\]$/i.test(str)) {
        parallelSafe = true;
      }
    }
  }

  return {
    dependsOn: Array.from(deps),
    targetFiles: Array.from(files),
    parallelSafe
  };
}

export interface RunnableTaskSelectionOptions {
  authorizedRecoveryTaskIds?: ReadonlySet<string>;
  unreviewedReportTaskIds?: ReadonlySet<string>;
}

/**
 * Selects dependency-satisfied READY tasks (and BLOCKED/FAILED tasks backed by an active
 * single-use recovery grant or unreviewed saved report) without overlapping targetFiles.
 */
export function selectRunnableTaskBatch(
  allTasks: readonly Record<string, unknown>[],
  maxBatchSize: number,
  options?: RunnableTaskSelectionOptions
): {
  batch: Record<string, unknown>[];
  waitingOnDependencies: Record<string, unknown>[];
  deadlockedTasks: Record<string, unknown>[];
} {
  const completedKeys = new Set<string>();
  const terminalFailedKeys = new Set<string>();
  const allKeys = new Set<string>();

  const hasActiveRecoveryOrUnreviewed = (t: Record<string, unknown>): boolean => {
    const id = String(t.id ?? '');
    const status = String(t.status ?? '');
    if (status !== 'BLOCKED' && status !== 'FAILED') return false;
    return Boolean(
      (id && options?.authorizedRecoveryTaskIds?.has(id)) ||
        (id && options?.unreviewedReportTaskIds?.has(id)) ||
        t.has_active_recovery_grant === true ||
        t.recovery_grant_active === true ||
        (t.recovery_grant &&
          typeof t.recovery_grant === 'object' &&
          String((t.recovery_grant as Record<string, unknown>).status ?? '') === 'AUTHORIZED') ||
        t.has_unreviewed_saved_report === true
    );
  };

  for (const t of allTasks) {
    const id = String(t.id ?? '');
    const key = String(t.task_key ?? '');
    const status = String(t.status ?? '');
    if (id) allKeys.add(id);
    if (key) allKeys.add(key);
    if (status === 'COMPLETED') {
      if (id) completedKeys.add(id);
      if (key) completedKeys.add(key);
    } else if (
      (status === 'FAILED' && !hasActiveRecoveryOrUnreviewed(t)) ||
      status === 'CANCELLED'
    ) {
      if (id) terminalFailedKeys.add(id);
      if (key) terminalFailedKeys.add(key);
    }
  }

  const readyTasks = allTasks
    .filter((t) => String(t.status ?? '') === 'READY' || hasActiveRecoveryOrUnreviewed(t))
    .sort((a, b) => {
      const pw = (PRIORITY_WEIGHT[String(b.priority ?? 'MEDIUM')] ?? 2) -
        (PRIORITY_WEIGHT[String(a.priority ?? 'MEDIUM')] ?? 2);
      if (pw !== 0) return pw;
      return Date.parse(String(a.created_at ?? 0)) - Date.parse(String(b.created_at ?? 0));
    });

  const eligible: Array<{ task: Record<string, unknown>; meta: TaskSchedulingMeta }> = [];
  const waitingOnDependencies: Record<string, unknown>[] = [];
  const deadlockedTasks: Record<string, unknown>[] = [];

  for (const t of readyTasks) {
    const meta = extractTaskSchedulingMeta(t);
    const unmet = meta.dependsOn.filter((dep) => !completedKeys.has(dep));
    if (unmet.length === 0) {
      eligible.push({ task: t, meta });
    } else if (unmet.some((dep) => terminalFailedKeys.has(dep) || !allKeys.has(dep))) {
      deadlockedTasks.push(t);
    } else {
      waitingOnDependencies.push(t);
    }
  }

  if (eligible.length === 0 || maxBatchSize <= 1) {
    return {
      batch: eligible.slice(0, Math.max(0, maxBatchSize)).map((e) => e.task),
      waitingOnDependencies,
      deadlockedTasks
    };
  }

  const chosen: Record<string, unknown>[] = [];
  const claimedFiles: string[] = [];
  let batchHasUnscopedTask = false;

  for (const candidate of eligible) {
    if (chosen.length >= maxBatchSize) break;
    const files = candidate.meta.targetFiles;
    if (chosen.length === 0) {
      chosen.push(candidate.task);
      for (const f of files) claimedFiles.push(f);
      if (files.length === 0 && !candidate.meta.parallelSafe) {
        batchHasUnscopedTask = true;
      }
      continue;
    }

    // Only co-schedule additional tasks when targetFiles are known & conservatively disjoint (or explicitly parallelSafe).
    if (batchHasUnscopedTask || (files.length === 0 && !candidate.meta.parallelSafe)) {
      continue;
    }
    const overlaps = files.some((f) => claimedFiles.some((existing) => targetPatternsOverlap(existing, f)));
    if (overlaps) continue;

    chosen.push(candidate.task);
    for (const f of files) claimedFiles.push(f);
  }

  return { batch: chosen, waitingOnDependencies, deadlockedTasks };
}

export function buildRecoveryScopeDigest(params: {
  projectId: string;
  taskId: string;
  briefRevision: number;
  lastReviewedAttempt: number;
  targetFiles: readonly string[];
}): string {
  const normalizedFiles = Array.from(
    new Set(
      params.targetFiles
        .map((f) => String(f ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
        .filter(Boolean)
    )
  ).sort();
  const payload = JSON.stringify({
    projectId: String(params.projectId).trim(),
    taskId: String(params.taskId).trim(),
    briefRevision: Math.max(1, Number(params.briefRevision ?? 1)),
    lastReviewedAttempt: Math.max(0, Number(params.lastReviewedAttempt ?? 0)),
    targetFiles: normalizedFiles
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export interface TaskRecoveryPreflightResult {
  projectId: string;
  taskId: string;
  currentStatus: string;
  currentAttempt: number;
  nextAuthorizedAttempt: number;
  briefRevision: number;
  scopeDigest: string;
  targetFiles: string[];
  hasUnreviewedSavedReport: boolean;
  latestReviewDecision: string | null;
  layoutCheck: ReturnType<typeof reconcileBackendTargetLayout> | null;
  missingRequirementIds: string[];
  briefReconciliation?: BriefReconciliationPreview | null;
  unsupportedMandatoryChecks?: UnsupportedMandatoryCheck[];
  requiresExplicitGrant: boolean;
  recommendedAction: string;
}

export class EngineOrchestrator {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly maxCorrectionAttempts: number;
  private readonly maxTimeoutContinuations: number;
  private readonly maxAiCallsPerCycle: number;
  private readonly maxTokensPerCycle: number;
  private readonly maxParallelWorkers: number;
  private readonly cliMaxTurnTimeoutMs: number | null;
  private readonly autoRetryOnFailure: boolean;
  private readonly allowNonTransactionalCompletionFallback: boolean;
  private readonly env: Record<string, string | undefined>;
  private readonly reviewTxStore: DurableReviewTransactionStore;
  private readonly activeCycles = new Set<string>();
  private readonly activeTaskIdsByProject = new Map<string, Set<string>>();
  private readonly settledDebitKeys = new Set<string>();
  private readonly reviewedAttemptKeys = new Set<string>();
  private readonly pendingReviewReconciliations = new Map<string, PendingReviewReconciliation>();
  private readonly activeReviewReconciliations = new Map<
    string,
    Promise<{
      state: 'COMMIT_RECONCILED' | 'COMMIT_OUTCOME_UNKNOWN' | 'MANUAL_REVIEW_REQUIRED';
      reviewId?: string;
      billingConfirmed?: boolean;
      currentEvidenceEligible?: boolean;
      message: string;
    }>
  >();
  private readonly partialContinuations = new Map<
    string,
    {
      count: number;
      conversationId: string | null;
      changedFiles: string[];
      partialSummary: string;
    }
  >();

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
    this.maxTimeoutContinuations = Math.min(
      6,
      Math.max(0, options.maxTimeoutContinuations ?? DEFAULT_MAX_TIMEOUT_CONTINUATIONS)
    );
    this.maxAiCallsPerCycle = Math.min(
      20,
      Math.max(1, options.maxAiCallsPerCycle ?? DEFAULT_MAX_AI_CALLS_PER_CYCLE)
    );
    this.maxTokensPerCycle = Math.max(
      1000,
      options.maxTokensPerCycle ?? DEFAULT_MAX_TOKENS_PER_CYCLE
    );
    this.maxParallelWorkers = Math.min(
      4,
      Math.max(1, options.maxParallelWorkers ?? DEFAULT_MAX_PARALLEL_WORKERS)
    );
    this.cliMaxTurnTimeoutMs =
      options.cliMaxTurnTimeoutMs !== undefined ? options.cliMaxTurnTimeoutMs : null;
    this.autoRetryOnFailure = options.autoRetryOnFailure ?? false;
    this.allowNonTransactionalCompletionFallback = options.allowNonTransactionalCompletionFallback === true;
    this.env = options.env ?? process.env;
    this.reviewTxStore = new DurableReviewTransactionStore(this.env);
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
    label: string,
    options?: {
      expectedClaimSessionId?: string | null;
      normalizeOwnershipLoss?: boolean;
    }
  ): Promise<Record<string, unknown>> {
    const sidFilter = options?.expectedClaimSessionId
      ? `&claim_session_id=eq.${encodeURIComponent(options.expectedClaimSessionId)}`
      : '';
    const res = await this.rest(
      accessToken,
      `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(userId)}&version=eq.${expectedVersion}${sidFilter}`,
      {
        method: 'PATCH',
        prefer: 'return=representation',
        body
      }
    );
    const shouldNormalizeLoss = Boolean(options?.expectedClaimSessionId || options?.normalizeOwnershipLoss);
    if (!res.ok) {
      const msg =
        res.data && typeof res.data === 'object' && 'message' in res.data
          ? String((res.data as { message: unknown }).message)
          : `HTTP ${res.status}`;
      if (shouldNormalizeLoss && (res.status === 409 || res.status === 412 || /version|conflict|ownership|lease/i.test(msg))) {
        throw new DevBridgeDomainError(
          'LEASE_OWNERSHIP_LOST',
          `Task ${taskId} lease ownership lost during ${label}: ${msg}`
        );
      }
      throw new DevBridgeDomainError(
        'SUPABASE_MUTATION_FAILED',
        `Supabase mutation failed (${label}): ${msg}`
      );
    }
    const data = res.data;
    if (!Array.isArray(data) || data.length !== 1) {
      if (shouldNormalizeLoss) {
        throw new DevBridgeDomainError(
          'LEASE_OWNERSHIP_LOST',
          `Task ${taskId} lease ownership lost at v${expectedVersion} during ${label}.`
        );
      }
      throw new DevBridgeDomainError(
        'TASK_VERSION_CONFLICT',
        `Task ${taskId} version conflict at v${expectedVersion} during ${label}.`
      );
    }
    return data[0] as Record<string, unknown>;
  }

  private recordSettledDebitKey(key: string): void {
    const norm = key.trim().toLowerCase();
    if (!norm) return;
    if (this.settledDebitKeys.size >= 2000) {
      const oldest = this.settledDebitKeys.values().next().value;
      if (oldest !== undefined) this.settledDebitKeys.delete(oldest);
    }
    this.settledDebitKeys.add(norm);
  }

  private hasSettledDebitKey(key: string): boolean {
    const norm = key.trim().toLowerCase();
    return Boolean(norm && this.settledDebitKeys.has(norm));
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
    const telemetry = normalizeTelemetryForDebitRpc({
      inputTokens: input.inputTokens,
      cachedTokens: input.cachedTokens,
      outputTokens: input.outputTokens
    });
    if (telemetry.status === 'inconsistent') {
      console.error(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: 'warn',
          component: 'devbridge-orchestrator',
          event: 'credit_debit_inconsistent_telemetry',
          data: {
            projectId: input.projectId,
            taskId: input.taskId,
            idempotencyKey: input.idempotencyKey,
            reason: telemetry.reason ?? 'inconsistent'
          }
        })
      );
    }
    const res = await this.rest(accessToken, '/rest/v1/rpc/debit_project_credits_safe', {
      method: 'POST',
      body: {
        p_project_id: input.projectId,
        p_task_id: input.taskId,
        p_stage: stage,
        p_idempotency_key: input.idempotencyKey,
        p_provider_input_tokens: telemetry.inputTokens,
        p_provider_cached_tokens: telemetry.cachedTokens,
        p_provider_output_tokens: telemetry.outputTokens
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

  private async readWalletBalance(
    userId: string,
    accessToken: string
  ): Promise<{ ok: true; balance: number } | { ok: false; error: string }> {
    const res = await this.rest(
      accessToken,
      `/rest/v1/token_wallets?user_id=eq.${encodeURIComponent(userId)}&select=balance`
    ).catch((err) => ({
      ok: false,
      status: 0,
      data: { message: err instanceof Error ? err.message : String(err) }
    }));
    if (!res.ok || !Array.isArray(res.data)) {
      const msg =
        res.data && typeof res.data === 'object' && 'message' in res.data
          ? String((res.data as { message: unknown }).message)
          : `HTTP ${res.status}`;
      return { ok: false, error: msg };
    }
    if (res.data.length === 0) {
      return { ok: true, balance: 0 };
    }
    if (res.data.length !== 1) {
      return { ok: false, error: 'Ambiguous wallet rows returned from database.' };
    }
    const raw = (res.data[0] as { balance?: unknown }).balance;
    if (typeof raw === 'number') {
      if (!Number.isSafeInteger(raw) || raw < 0) {
        return { ok: false, error: 'Wallet balance must be a nonnegative safe integer.' };
      }
      return { ok: true, balance: raw };
    }
    if (typeof raw === 'string' && /^(?:0|[1-9]\d*)$/.test(raw)) {
      const bal = Number(raw);
      if (!Number.isSafeInteger(bal) || bal < 0) {
        return { ok: false, error: 'Wallet balance integer string overflowed safe range.' };
      }
      return { ok: true, balance: bal };
    }
    return { ok: false, error: 'Invalid wallet balance schema type returned from database.' };
  }

  private async checkCredits(userId: string, accessToken: string): Promise<number> {
    const res = await this.readWalletBalance(userId, accessToken);
    return res.ok ? res.balance : 0;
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

  public getActiveTaskIds(userId: string, projectId: string): string[] {
    const set = this.activeTaskIdsByProject.get(`${userId}:${projectId}`);
    return set ? Array.from(set) : [];
  }

  private setTaskActive(lockKey: string, taskId: string, active: boolean): void {
    let set = this.activeTaskIdsByProject.get(lockKey);
    if (active) {
      if (!set) {
        set = new Set();
        this.activeTaskIdsByProject.set(lockKey, set);
      }
      set.add(taskId);
    } else if (set) {
      set.delete(taskId);
      if (set.size === 0) {
        this.activeTaskIdsByProject.delete(lockKey);
      }
    }
  }

  public async preflightTaskRecovery(params: {
    accessToken: string;
    userId: string;
    projectId: string;
    task: Record<string, unknown>;
    briefSpec?: ProjectBriefSpec | null;
    legacyRequirements?: ReadonlyArray<{ id: string; section?: string; sourceText: string; mandatory?: boolean }>;
    workspacePath?: string | null;
    proposedTargetFiles?: readonly string[];
  }): Promise<TaskRecoveryPreflightResult> {
    const taskId = String(params.task.id ?? '');
    const currentStatus = String(params.task.status ?? '');
    const currentAttempt = Math.max(0, Number(params.task.attempt_number ?? 0));
    const briefRevision = Math.max(1, Number(params.task.brief_revision ?? params.briefSpec?.revision ?? 1));
    const metaTargets = extractTaskSchedulingMeta(params.task).targetFiles;
    const targetFiles =
      Array.isArray(params.proposedTargetFiles) && params.proposedTargetFiles.length > 0
        ? params.proposedTargetFiles.map((f) => String(f ?? '').trim()).filter(Boolean)
        : metaTargets;

    const [repRes, revRes] = await Promise.all([
      this.rest(
        params.accessToken,
        `/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&order=attempt_number.desc&limit=5`
      ).catch(() => ({ ok: false, data: [] })),
      this.rest(
        params.accessToken,
        `/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&order=review_timestamp.desc,id.desc&limit=5`
      ).catch(() => ({ ok: false, data: [] }))
    ]);
    if (!repRes.ok || !Array.isArray(repRes.data) || !revRes.ok || !Array.isArray(revRes.data)) {
      throw new DevBridgeDomainError(
        'CLOUD_READ_FAILED',
        'Failed to load task reports or reviews for recovery preflight.'
      );
    }
    const reports = repRes.data as Array<Record<string, unknown>>;
    const reviews = revRes.data as Array<Record<string, unknown>>;
    const reviewedIds = new Set(reviews.map((rv) => String(rv.report_id ?? '')).filter(Boolean));
    const hasUnreviewedSavedReport = Boolean(
      findEligibleUnreviewedReport(reports, {
        taskId,
        projectId: params.projectId,
        ownerId: params.userId,
        currentAttempt,
        currentBriefRevision: briefRevision,
        currentBriefHash: params.briefSpec?.hash,
        reviewedReportIds: reviewedIds
      })
    );
    const latestReviewDecision = reviews[0] ? String(reviews[0].review_decision ?? '') || null : null;

    const reqIds = Array.isArray(params.task.requirement_ids)
      ? params.task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    const knownReqIds = new Set((params.briefSpec?.requirements ?? []).map((r) => r.id));
    const missingRequirementIds =
      params.briefSpec ? reqIds.filter((id) => !knownReqIds.has(id)) : reqIds.length > 0 ? reqIds : [];

    // Read-only brief compatibility reconciliation preview (zero DB mutation, zero debit, zero retry)
    const legacyCandidate = Array.isArray(params.legacyRequirements)
      ? params.legacyRequirements
      : Array.isArray(params.task.legacy_requirements)
        ? (params.task.legacy_requirements as Array<{ id: string; section?: string; sourceText: string; mandatory?: boolean }>)
        : null;
    const briefReconciliation =
      params.briefSpec && legacyCandidate && legacyCandidate.length > 0
        ? reconcileBriefVersions(legacyCandidate, params.briefSpec)
        : null;
    const isolationCapability = probeWindowsIsolationCapability();
    const unsupportedMandatoryChecks = detectUnsupportedMandatoryChecks(params.task, params.briefSpec, {
      osSandboxAvailable: isolationCapability.osSandboxAvailable
    });

    const layoutCheck =
      params.workspacePath && targetFiles.length > 0
        ? reconcileBackendTargetLayout(params.workspacePath, targetFiles)
        : null;

    const requiresExplicitGrant = !hasUnreviewedSavedReport && currentAttempt >= this.maxCorrectionAttempts;
    const scopeDigest = buildRecoveryScopeDigest({
      projectId: params.projectId,
      taskId,
      briefRevision,
      lastReviewedAttempt: currentAttempt,
      targetFiles
    });

    const hasUnresolvedReconciliation = Boolean(
      briefReconciliation &&
        (briefReconciliation.missingMandatoryLegacyIds.length > 0 ||
          briefReconciliation.ambiguousLegacyIds.length > 0)
    );

    const recommendedAction = hasUnreviewedSavedReport
      ? 'Review the saved unreviewed report without spending credits on a new worker call.'
      : unsupportedMandatoryChecks.length > 0
        ? `Recovery blocked: ${unsupportedMandatoryChecks.length} mandatory requirement(s) cannot be independently verified (${unsupportedMandatoryChecks.map((u) => u.requirementId).join(', ')}).`
        : hasUnresolvedReconciliation
        ? 'Review read-only brief reconciliation preview; unresolved or ambiguous requirements require explicit approval before changing bindings.'
        : missingRequirementIds.length > 0
          ? 'Restore canonical brief context before authorizing any recovery attempt.'
          : layoutCheck && !layoutCheck.ok
            ? layoutCheck.recommendedAction
            : requiresExplicitGrant
              ? `Authorize exactly one recovery attempt (attempt ${currentAttempt + 1}) bound to scope digest ${scopeDigest.slice(0, 12)}.`
              : 'Resume normally once connections are ready.';

    return {
      projectId: params.projectId,
      taskId,
      currentStatus,
      currentAttempt,
      nextAuthorizedAttempt: currentAttempt + 1,
      briefRevision,
      scopeDigest,
      targetFiles,
      hasUnreviewedSavedReport,
      latestReviewDecision,
      layoutCheck,
      missingRequirementIds,
      briefReconciliation,
      unsupportedMandatoryChecks,
      requiresExplicitGrant,
      recommendedAction
    };
  }

  private async pauseProjectOnBlockingFailure(
    accessToken: string,
    userId: string,
    projectId: string,
    reason?: string,
    taskId?: string | null,
    extraMetadata?: Record<string, unknown>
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
            errorMessage: reason.trim().slice(0, 500),
            ...(extraMetadata ?? {})
          }
        }
      }).catch(() => {});
    }
  }

  private isBudgetExceeded(project: Record<string, unknown>): boolean {
    return isProjectBudgetExceeded(project);
  }

  private async chargeStageCredits(params: {
    accessToken: string;
    userId: string;
    projectId: string;
    taskId: string | null;
    creditsUsed?: number;
    idempotencyKey: string;
    source: 'codex_exec' | 'antigravity_run';
    providerName: string;
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    debitCreditsFn: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
  }): Promise<{ ok: boolean }> {
    if ((params.creditsUsed ?? 0) <= 0) {
      return { ok: true };
    }
    if (this.hasSettledDebitKey(params.idempotencyKey)) {
      return { ok: true };
    }
    const telemetry = normalizeTelemetryForDebitRpc({
      inputTokens: params.inputTokens,
      cachedTokens: params.cachedTokens,
      outputTokens: params.outputTokens
    });
    const debitRes = await params.debitCreditsFn({
      userId: params.userId,
      projectId: params.projectId,
      taskId: params.taskId,
      credits: params.creditsUsed!,
      idempotencyKey: params.idempotencyKey,
      source: params.source,
      providerName: params.providerName,
      inputTokens: telemetry.inputTokens,
      cachedTokens: telemetry.cachedTokens,
      outputTokens: telemetry.outputTokens
    });
    if (!debitRes.ok) {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        'Insufficient DevBridge credits remaining.',
        params.taskId
      );
      return { ok: false };
    }
    this.recordSettledDebitKey(params.idempotencyKey);
    return { ok: true };
  }

  /**
   * Reconciles missing stage credit debits from persisted reports/reviews/plans using canonical
   * idempotency keys and explicit zeroed telemetry for unrecorded historical runs (never fabricating tokens).
   */
  private async reconcileMissingStageDebits(params: {
    accessToken: string;
    userId: string;
    projectId: string;
    debitCreditsFn: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
  }): Promise<{
    ok: boolean;
    reconciledCount: number;
    reason?: 'LEDGER_READ_FAILED' | 'CREDIT_EXHAUSTED' | 'INVALID_LEDGER_DEBIT' | 'AMBIGUOUS_LEDGER_DEBIT';
    invalidDebits?: Array<{ key: string; status: string; code?: string; reason?: string }>;
  }> {
    const [ledRes, repRes, revRes, planRes, planReqRes] = await Promise.all([
      this.rest(
        params.accessToken,
        `/rest/v1/token_ledger?project_id=eq.${encodeURIComponent(params.projectId)}&user_id=eq.${encodeURIComponent(params.userId)}&select=id,user_id,project_id,task_id,idempotency_key,source,delta_tokens`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/reports?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&order=submitted_at.asc`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/reviews?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/plans?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/planning_requests?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`
      ).catch(() => ({ ok: false, data: null }))
    ]);

    if (
      !ledRes.ok ||
      !Array.isArray(ledRes.data) ||
      !repRes.ok ||
      !Array.isArray(repRes.data) ||
      !revRes.ok ||
      !Array.isArray(revRes.data) ||
      !planRes.ok ||
      !Array.isArray(planRes.data) ||
      !planReqRes.ok ||
      !Array.isArray(planReqRes.data)
    ) {
      return { ok: false, reconciledCount: 0, reason: 'LEDGER_READ_FAILED' };
    }

    const ledgerRows = ledRes.data as Array<Record<string, unknown>>;
    const invalidDebits: Array<{ key: string; status: string; code?: string; reason?: string }> = [];
    const reports = repRes.data as Array<Record<string, unknown>>;
    const reportById = new Map<string, Record<string, unknown>>();
    let reconciledCount = 0;

    // Pre-scan ALL existing ledger keys for planning, development, and review BEFORE issuing
    // any debits, so an invalid or ambiguous entry pauses safely with ZERO debits across all stages.
    const plans = planRes.data as Array<Record<string, unknown>>;
    const completedPlanReqs = (planReqRes.data as Array<Record<string, unknown>>)
      .filter((r) => String(r.status ?? '') === 'COMPLETED')
      .sort((a, b) => {
        const ta = Date.parse(String(a.created_at ?? ''));
        const tb = Date.parse(String(b.created_at ?? ''));
        if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
        return String(a.id ?? '').localeCompare(String(b.id ?? ''));
      });
    for (const preq of completedPlanReqs) {
      const preqId = String(preq.id ?? '').trim();
      if (!preqId) continue;
      const planKey = `debit:plan:${preqId}`;
      const cls = classifyStageLedgerEntry(ledgerRows, {
        userId: params.userId,
        projectId: params.projectId,
        taskId: null,
        idempotencyKey: planKey,
        expectedSource: 'codex_exec',
        expectedSignedDelta: -STAGE_CREDIT_COSTS.planning,
        stage: 'planning'
      });
      if (cls.status === 'INVALID_EXISTING_DEBIT' || cls.status === 'AMBIGUOUS_DEBIT') {
        invalidDebits.push({ key: planKey, status: cls.status, code: cls.code, reason: cls.reason });
      }
    }
    for (const rep of reports) {
      const repId = String(rep.id ?? '');
      if (repId) reportById.set(repId, rep);
      const taskId = String(rep.task_id ?? '').trim();
      const attempt = Number(rep.attempt_number ?? 0);
      if (!taskId || !Number.isInteger(attempt) || attempt < 1) continue;
      const isVerificationOnlyZeroCost =
        Array.isArray(rep.modified_files) &&
        rep.modified_files.length === 0 &&
        /^Verification-only recovery passed/i.test(String(rep.implementation_summary ?? ''));
      if (isVerificationOnlyZeroCost) continue;
      const workKey = `debit:work:${taskId}:${attempt}`;
      const cls = classifyStageLedgerEntry(ledgerRows, {
        userId: params.userId,
        projectId: params.projectId,
        taskId,
        idempotencyKey: workKey,
        expectedSource: 'antigravity_run',
        expectedSignedDelta: -STAGE_CREDIT_COSTS.development,
        stage: 'development'
      });
      if (cls.status === 'INVALID_EXISTING_DEBIT' || cls.status === 'AMBIGUOUS_DEBIT') {
        invalidDebits.push({ key: workKey, status: cls.status, code: cls.code, reason: cls.reason });
      }
    }
    for (const rev of revRes.data as Array<Record<string, unknown>>) {
      const taskId = String(rev.task_id ?? '').trim();
      const reportId = String(rev.report_id ?? '').trim();
      const linkedRep = reportId ? reportById.get(reportId) : undefined;
      if (!linkedRep || String(linkedRep.task_id ?? '').trim() !== taskId) continue;
      const repStatus = String(linkedRep.completion_status ?? '').toUpperCase();
      if (repStatus === 'STALE' || repStatus === 'REJECTED') continue;
      const attempt = Number(linkedRep.attempt_number ?? 0);
      if (!taskId || !Number.isInteger(attempt) || attempt < 1) continue;
      const revKey = `debit:rev:${taskId}:${attempt}`;
      const cls = classifyStageLedgerEntry(ledgerRows, {
        userId: params.userId,
        projectId: params.projectId,
        taskId,
        idempotencyKey: revKey,
        expectedSource: 'codex_exec',
        expectedSignedDelta: -STAGE_CREDIT_COSTS.review,
        stage: 'review'
      });
      if (cls.status === 'INVALID_EXISTING_DEBIT' || cls.status === 'AMBIGUOUS_DEBIT') {
        invalidDebits.push({ key: revKey, status: cls.status, code: cls.code, reason: cls.reason });
      }
    }

    if (invalidDebits.length > 0) {
      const hasAmbiguous = invalidDebits.some((d) => d.status === 'AMBIGUOUS_DEBIT');
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `Stage debit reconciliation detected ${invalidDebits.length} invalid or ambiguous ledger entry/entries (${invalidDebits.map((d) => `${d.key}:${d.code ?? d.status}`).join(', ')}). Paused safely with zero replacement charges.`,
        undefined,
        { reasonCode: hasAmbiguous ? 'AMBIGUOUS_LEDGER_DEBIT' : 'INVALID_LEDGER_DEBIT' }
      );
      return {
        ok: false,
        reconciledCount: 0,
        reason: hasAmbiguous ? 'AMBIGUOUS_LEDGER_DEBIT' : 'INVALID_LEDGER_DEBIT',
        invalidDebits
      };
    }

    // 1) Reconcile missing legitimate planning debits (-500 credits) bound strictly to actual plan rows.
    // Never charge duplicate planning requests that were completed without generating a new plan.
    // Never classify an invalid or ambiguous ledger entry as missing.
    if (plans.length > 0) {
      const planReqs = completedPlanReqs;

      const linkedPlanReqIds = new Set<string>();
      let unlinkedPlanCount = 0;
      for (const p of plans) {
        const linkedId = String(p.planning_request_id ?? '').trim().toLowerCase();
        if (linkedId) {
          linkedPlanReqIds.add(linkedId);
        } else {
          unlinkedPlanCount += 1;
        }
      }

      const billedPlanReqIds = new Set<string>();
      for (const preq of planReqs) {
        const preqId = String(preq.id ?? '').trim();
        const preqNorm = preqId.toLowerCase();
        if (!preqNorm) continue;
        const planKey = `debit:plan:${preqId}`;
        const cls = classifyStageLedgerEntry(ledgerRows, {
          userId: params.userId,
          projectId: params.projectId,
          taskId: null,
          idempotencyKey: planKey,
          expectedSource: 'codex_exec',
          expectedSignedDelta: -STAGE_CREDIT_COSTS.planning,
          stage: 'planning'
        });
        if (cls.status === 'VALID_EXISTING_DEBIT') {
          this.recordSettledDebitKey(planKey);
          billedPlanReqIds.add(preqNorm);
        } else if (cls.status === 'INVALID_EXISTING_DEBIT' || cls.status === 'AMBIGUOUS_DEBIT') {
          invalidDebits.push({ key: planKey, status: cls.status, code: cls.code, reason: cls.reason });
          billedPlanReqIds.add(preqNorm); // Do NOT treat as missing or replace
        }
      }

      let unlinkedBilledCount = 0;
      for (const reqId of billedPlanReqIds) {
        if (!linkedPlanReqIds.has(reqId)) {
          unlinkedBilledCount += 1;
        }
      }

      const reconcileOnePlanReq = async (preq: Record<string, unknown>, isLinked: boolean): Promise<'ok' | 'credit_exhausted' | 'invalid'> => {
        const preqId = String(preq.id ?? '').trim();
        const preqNorm = preqId.toLowerCase();
        if (!preqId) return 'ok';
        const planKey = `debit:plan:${preqId}`;
        if (billedPlanReqIds.has(preqNorm)) {
          return invalidDebits.some((d) => d.key === planKey) ? 'invalid' : 'ok';
        }
        const cls = classifyStageLedgerEntry(ledgerRows, {
          userId: params.userId,
          projectId: params.projectId,
          taskId: null,
          idempotencyKey: planKey,
          expectedSource: 'codex_exec',
          expectedSignedDelta: -STAGE_CREDIT_COSTS.planning,
          stage: 'planning'
        });
        if (cls.status === 'VALID_EXISTING_DEBIT') {
          this.recordSettledDebitKey(planKey);
          billedPlanReqIds.add(preqNorm);
          return 'ok';
        }
        if (cls.status !== 'MISSING_DEBIT') {
          invalidDebits.push({ key: planKey, status: cls.status, code: cls.code, reason: cls.reason });
          return 'invalid';
        }
        const debitRes = await this.chargeStageCredits({
          accessToken: params.accessToken,
          userId: params.userId,
          projectId: params.projectId,
          taskId: null,
          creditsUsed: STAGE_CREDIT_COSTS.planning,
          idempotencyKey: planKey,
          source: 'codex_exec',
          providerName: 'codex_subscription',
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          debitCreditsFn: params.debitCreditsFn
        });
        if (!debitRes.ok) {
          return 'credit_exhausted';
        }
        ledgerRows.push({
          id: `reconciled-${planKey}`,
          user_id: params.userId,
          project_id: params.projectId,
          task_id: null,
          idempotency_key: planKey,
          source: 'codex_exec',
          delta_tokens: -STAGE_CREDIT_COSTS.planning
        });
        billedPlanReqIds.add(preqNorm);
        if (!isLinked) {
          unlinkedBilledCount += 1;
        }
        reconciledCount += 1;
        await this.rest(params.accessToken, '/rest/v1/communication_events', {
          method: 'POST',
          body: {
            project_id: params.projectId,
            owner_id: params.userId,
            task_id: null,
            event_type: 'CREDIT_DEBIT_RECONCILED',
            actor_role: 'system',
            summary: `Reconciled missing planning debit from completed planning request (${preqId}).`,
            metadata: { planningRequestId: preqId, credits: STAGE_CREDIT_COSTS.planning, idempotencyKey: planKey }
          }
        }).catch(() => {});
        return 'ok';
      };

      // First reconcile requests explicitly linked 1:1 to generated plan rows (preserves brief-revision replanning)
      for (const preq of planReqs) {
        const preqNorm = String(preq.id ?? '').trim().toLowerCase();
        if (!preqNorm || !linkedPlanReqIds.has(preqNorm)) continue;
        const r = await reconcileOnePlanReq(preq, true);
        if (r === 'credit_exhausted') {
          return { ok: false, reconciledCount, reason: 'CREDIT_EXHAUSTED' };
        }
      }

      // Then reconcile historical unlinked plans only up to the exact number of unlinked plan rows
      for (const preq of planReqs) {
        const preqNorm = String(preq.id ?? '').trim().toLowerCase();
        if (!preqNorm || linkedPlanReqIds.has(preqNorm)) continue;
        if (billedPlanReqIds.has(preqNorm)) {
          continue;
        }
        if (unlinkedBilledCount >= unlinkedPlanCount) {
          continue;
        }
        const r = await reconcileOnePlanReq(preq, false);
        if (r === 'credit_exhausted') {
          return { ok: false, reconciledCount, reason: 'CREDIT_EXHAUSTED' };
        }
      }
    }

    for (const rep of reports) {
      const repId = String(rep.id ?? '');
      if (repId) reportById.set(repId, rep);

      const taskId = String(rep.task_id ?? '').trim();
      const attempt = Number(rep.attempt_number ?? 0);
      if (!taskId || !Number.isInteger(attempt) || attempt < 1) continue;

      const isVerificationOnlyZeroCost =
        Array.isArray(rep.modified_files) &&
        rep.modified_files.length === 0 &&
        /^Verification-only recovery passed/i.test(String(rep.implementation_summary ?? ''));
      if (isVerificationOnlyZeroCost) continue;

      const workKey = `debit:work:${taskId}:${attempt}`;
      const cls = classifyStageLedgerEntry(ledgerRows, {
        userId: params.userId,
        projectId: params.projectId,
        taskId,
        idempotencyKey: workKey,
        expectedSource: 'antigravity_run',
        expectedSignedDelta: -STAGE_CREDIT_COSTS.development,
        stage: 'development'
      });
      if (cls.status === 'VALID_EXISTING_DEBIT') {
        this.recordSettledDebitKey(workKey);
        continue;
      }
      if (cls.status !== 'MISSING_DEBIT') {
        invalidDebits.push({ key: workKey, status: cls.status, code: cls.code, reason: cls.reason });
        continue;
      }

      const debitRes = await this.chargeStageCredits({
        accessToken: params.accessToken,
        userId: params.userId,
        projectId: params.projectId,
        taskId,
        creditsUsed: STAGE_CREDIT_COSTS.development,
        idempotencyKey: workKey,
        source: 'antigravity_run',
        providerName: 'antigravity_ide',
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        debitCreditsFn: params.debitCreditsFn
      });
      if (!debitRes.ok) {
        return { ok: false, reconciledCount, reason: 'CREDIT_EXHAUSTED' };
      }
      ledgerRows.push({
        id: `reconciled-${workKey}`,
        user_id: params.userId,
        project_id: params.projectId,
        task_id: taskId,
        idempotency_key: workKey,
        source: 'antigravity_run',
        delta_tokens: -STAGE_CREDIT_COSTS.development
      });
      reconciledCount += 1;
      await this.rest(params.accessToken, '/rest/v1/communication_events', {
        method: 'POST',
        body: {
          project_id: params.projectId,
          owner_id: params.userId,
          task_id: taskId,
          event_type: 'CREDIT_DEBIT_RECONCILED',
          actor_role: 'system',
          summary: `Reconciled missing worker debit from persisted report (attempt ${attempt}, telemetry=0 unrecorded).`,
          metadata: { taskId, attempt, idempotencyKey: workKey }
        }
      }).catch(() => {});
    }

    for (const rev of revRes.data as Array<Record<string, unknown>>) {
      const taskId = String(rev.task_id ?? '').trim();
      const reportId = String(rev.report_id ?? '').trim();
      const linkedRep = reportId ? reportById.get(reportId) : undefined;
      if (!linkedRep || String(linkedRep.task_id ?? '').trim() !== taskId) continue;
      const repStatus = String(linkedRep.completion_status ?? '').toUpperCase();
      if (repStatus === 'STALE' || repStatus === 'REJECTED') continue;
      const attempt = Number(linkedRep.attempt_number ?? 0);
      if (!taskId || !Number.isInteger(attempt) || attempt < 1) continue;

      const revKey = `debit:rev:${taskId}:${attempt}`;
      // Never independently debit an uncertain review transaction or bypass commit_task_review_tx.
      const hasPendingInMem = Array.from(this.pendingReviewReconciliations.values()).some(
        (p) =>
          p.ownerId === params.userId &&
          p.projectId === params.projectId &&
          p.debitIdempotencyKey.trim().toLowerCase() === revKey.toLowerCase()
      );
      let hasPendingDurable = false;
      try {
        hasPendingDurable = this.reviewTxStore.hasUnresolvedForDebitKey(
          params.userId,
          params.projectId,
          revKey
        );
      } catch {
        invalidDebits.push({
          key: revKey,
          status: 'UNRESOLVED_TRANSACTION',
          code: 'REVIEW_STORE_UNAVAILABLE',
          reason: 'Durable review transaction store unavailable; cannot safely reconcile review debit.'
        });
        continue;
      }

      const cls = classifyStageLedgerEntry(
        ledgerRows,
        {
          userId: params.userId,
          projectId: params.projectId,
          taskId,
          idempotencyKey: revKey,
          expectedSource: 'codex_exec',
          expectedSignedDelta: -STAGE_CREDIT_COSTS.review,
          stage: 'review'
        },
        { isUnresolvedTransaction: hasPendingInMem || hasPendingDurable }
      );
      if (cls.status === 'VALID_EXISTING_DEBIT') {
        this.recordSettledDebitKey(revKey);
        continue;
      }
      if (cls.status !== 'MISSING_DEBIT') {
        if (cls.status === 'INVALID_EXISTING_DEBIT' || cls.status === 'AMBIGUOUS_DEBIT') {
          invalidDebits.push({ key: revKey, status: cls.status, code: cls.code, reason: cls.reason });
        }
        continue;
      }
      const debitRes = await this.chargeStageCredits({
        accessToken: params.accessToken,
        userId: params.userId,
        projectId: params.projectId,
        taskId,
        creditsUsed: STAGE_CREDIT_COSTS.review,
        idempotencyKey: revKey,
        source: 'codex_exec',
        providerName: 'codex_subscription',
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        debitCreditsFn: params.debitCreditsFn
      });
      if (!debitRes.ok) {
        return { ok: false, reconciledCount, reason: 'CREDIT_EXHAUSTED' };
      }
      ledgerRows.push({
        id: `reconciled-${revKey}`,
        user_id: params.userId,
        project_id: params.projectId,
        task_id: taskId,
        idempotency_key: revKey,
        source: 'codex_exec',
        delta_tokens: -STAGE_CREDIT_COSTS.review
      });
      reconciledCount += 1;
    }

    if (invalidDebits.length > 0) {
      const hasAmbiguous = invalidDebits.some((d) => d.status === 'AMBIGUOUS_DEBIT');
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `Stage debit reconciliation detected ${invalidDebits.length} invalid or ambiguous ledger entry/entries (${invalidDebits.map((d) => `${d.key}:${d.code ?? d.status}`).join(', ')}). Paused safely with zero replacement charges.`,
        undefined,
        { reasonCode: hasAmbiguous ? 'AMBIGUOUS_LEDGER_DEBIT' : 'INVALID_LEDGER_DEBIT' }
      );
      return {
        ok: false,
        reconciledCount,
        reason: hasAmbiguous ? 'AMBIGUOUS_LEDGER_DEBIT' : 'INVALID_LEDGER_DEBIT',
        invalidDebits
      };
    }

    return { ok: true, reconciledCount };
  }

  private buildProjectBriefSpec(project: Record<string, unknown>): ProjectBriefSpec {
    const rawBrief = project.brief_spec as Record<string, unknown> | undefined;
    if (
      rawBrief &&
      Number(rawBrief.version ?? 0) >= 2 &&
      Array.isArray(rawBrief.requirements) &&
      (rawBrief.requirements as unknown[]).length > 0 &&
      rawBrief.sourceComplete === true
    ) {
      return rawBrief as unknown as ProjectBriefSpec;
    }
    const reqList = Array.isArray(project.requirements)
      ? (project.requirements as unknown[]).map((r) => String(r ?? '').trim()).filter(Boolean)
      : [];
    return parseProjectBrief({
      projectId: String(project.id ?? project.project_id ?? ''),
      name: String(project.name ?? 'Untitled Project'),
      description: String(project.description ?? ''),
      rawFeatures: String(project.raw_features ?? ''),
      featuresList: reqList,
      projectTypes: Array.isArray(project.project_types)
        ? (project.project_types as unknown[]).map(String)
        : undefined,
      languages: String(project.preferred_languages ?? project.languages ?? ''),
      instructions: String(project.additional_instructions ?? project.instructions ?? ''),
      targetDurationMinutes: Number(project.target_duration_minutes ?? 0),
      revision: Number(project.brief_revision ?? 1)
    });
  }

  private async buildAndPersistDeliveryReport(params: {
    accessToken: string;
    userId: string;
    projectId: string;
    project: Record<string, unknown>;
    allTasks: readonly Record<string, unknown>[];
    knownReports?: readonly Record<string, unknown>[];
    knownReviews?: readonly Record<string, unknown>[];
    verificationSummary?: ProjectVerificationSummary;
    deliveryReportId?: string;
    emitEvent?: boolean;
  }): Promise<FinalDeliveryReportSummary> {
    const completedAt = new Date().toISOString();
    const [repRes, revRes, ledRes] = await Promise.all([
      params.knownReports
        ? Promise.resolve({ ok: true, data: params.knownReports })
        : this.rest(
            params.accessToken,
            `/rest/v1/reports?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&order=submitted_at.desc`
          ).catch(() => ({ ok: false, data: [] })),
      params.knownReviews
        ? Promise.resolve({ ok: true, data: params.knownReviews })
        : this.rest(
            params.accessToken,
            `/rest/v1/reviews?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&order=review_timestamp.desc,id.desc`
          ).catch(() => ({ ok: false, data: [] })),
      this.rest(
        params.accessToken,
        `/rest/v1/token_ledger?project_id=eq.${encodeURIComponent(params.projectId)}&user_id=eq.${encodeURIComponent(params.userId)}&select=delta_tokens`
      ).catch(() => ({ ok: false, data: [] }))
    ]);

    const reports = Array.isArray(repRes.data) ? (repRes.data as Record<string, unknown>[]) : [];
    const reviews = Array.isArray(revRes.data) ? (revRes.data as Record<string, unknown>[]) : [];
    const ledger = Array.isArray(ledRes.data) ? (ledRes.data as Record<string, unknown>[]) : [];

    // Aggregate latest report per task to avoid double-counting failed earlier attempts
    const latestReportByTask = new Map<string, Record<string, unknown>>();
    for (const r of reports) {
      const tid = String(r.task_id ?? '');
      if (tid && !latestReportByTask.has(tid)) {
        latestReportByTask.set(tid, r);
      }
    }

    const dedup = summarizeDeduplicatedTests(
      reports.map((rep) => {
        const ev = (rep.evidence as Record<string, unknown> | undefined) ?? {};
        return {
          runId: String(rep.verification_run_id ?? rep.report_key ?? rep.id ?? ''),
          taskId: String(rep.task_id ?? ''),
          attemptNumber: Number(rep.attempt_number ?? 1),
          sourceFingerprint: rep.source_fingerprint ? String(rep.source_fingerprint) : undefined,
          passedCount: Number(rep.passed_tests ?? 0),
          failedCount: Number(rep.failed_tests ?? 0),
          skippedCount: 0,
          testCases: Array.isArray(ev.testCases) ? (ev.testCases as any[]) : []
        };
      }),
      params.verificationSummary?.sourceFingerprint !== 'no-workspace'
        ? params.verificationSummary?.sourceFingerprint
        : undefined
    );

    const modifiedFiles = new Set<string>();
    const commandsExecuted = new Set<string>();
    let passedTests = 0;
    let failedTests = 0;

    for (const rep of latestReportByTask.values()) {
      passedTests += Math.max(0, Number(rep.passed_tests ?? 0));
      failedTests += Math.max(0, Number(rep.failed_tests ?? 0));
      if (Array.isArray(rep.modified_files)) {
        for (const f of rep.modified_files) {
          const s = String(f ?? '').trim();
          if (s) modifiedFiles.add(s);
        }
      }
      if (Array.isArray(rep.commands_executed)) {
        for (const c of rep.commands_executed) {
          const s = String(c ?? '').trim();
          if (s) commandsExecuted.add(s);
        }
      }
    }

    const acceptedReviews = reviews.filter((rv) => String(rv.review_decision ?? '') === 'ACCEPTED');
    const reviewSummaries = acceptedReviews
      .map((rv) => String(rv.review_summary ?? '').trim())
      .filter(Boolean)
      .slice(0, 10);

    const creditsUsed = ledger.reduce((sum, row) => {
      const d = Number(row.delta_tokens ?? 0);
      return d < 0 ? sum + Math.abs(d) : sum;
    }, 0);

    const refreshedProject =
      (await this.getProject(params.userId, params.projectId, params.accessToken).catch(() => null)) ??
      params.project;

    const reportId = params.deliveryReportId ?? `deliv-${params.projectId}-${Date.now()}`;
    const report: FinalDeliveryReportSummary = {
      projectId: params.projectId,
      projectName: String(refreshedProject.name ?? params.projectId),
      status: 'COMPLETED',
      completedAt,
      completedTasks: params.allTasks.filter((t) => String(t.status ?? '') === 'COMPLETED').length,
      totalTasks: params.allTasks.length,
      passedTests:
        dedup.testIdentitiesKnown && dedup.uniqueFinalPassed !== null
          ? dedup.uniqueFinalPassed
          : passedTests,
      failedTests:
        dedup.testIdentitiesKnown && dedup.uniqueFinalFailed !== null
          ? dedup.uniqueFinalFailed
          : failedTests,
      uniqueFinalTests: dedup.uniqueFinalTests,
      historicalTestPasses: dedup.historicalTestPasses,
      historicalRunCount: dedup.historicalRunCount,
      testIdentitiesKnown: dedup.testIdentitiesKnown,
      modifiedFiles: Array.from(modifiedFiles),
      commandsExecuted: Array.from(commandsExecuted),
      acceptedReviews: acceptedReviews.length,
      reviewSummaries,
      elapsedSeconds: Math.max(0, Number(refreshedProject.elapsed_seconds ?? 0)),
      creditsUsed,
      deliveryReportId: reportId,
      verificationSummary: params.verificationSummary,
      unresolvedGaps: params.verificationSummary?.unresolvedGaps ?? [],
      knownLimitations: dedup.testIdentitiesKnown ? [] : [dedup.note]
    };

    if (params.emitEvent !== false) {
      await this.mustRest(
        accessTokenSafe(params.accessToken),
        '/rest/v1/communication_events',
        {
          method: 'POST',
          body: {
            project_id: params.projectId,
            owner_id: params.userId,
            task_id: null,
            event_type: 'FINAL_DELIVERY_REPORT',
            actor_role: 'system',
            summary: `Project "${report.projectName}" verified and completed (${report.completedTasks}/${report.totalTasks} tasks, ${report.passedTests} verified tests).`,
            metadata: report
          }
        },
        'persist_final_delivery_report'
      );
    }

    return report;
  }

  private async hasRunnableWorkRemaining(
    accessToken: string,
    userId: string,
    projectId: string
  ): Promise<boolean> {
    const [planRes, tasksRes] = await Promise.all([
      this.rest(
        accessToken,
        `/rest/v1/planning_requests?project_id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}`
      ),
      this.rest(
        accessToken,
        `/rest/v1/tasks?project_id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}&order=created_at.asc`
      )
    ]);
    const planRows = Array.isArray(planRes.data) ? (planRes.data as Record<string, unknown>[]) : [];
    const tasks = Array.isArray(tasksRes.data) ? (tasksRes.data as Record<string, unknown>[]) : [];
    if (planRows.some((r) => String(r.status ?? '') === 'PENDING')) return true;
    if (tasks.some((t) => String(t.status ?? '') === 'WAITING_FOR_REVIEW')) return true;
    if (tasks.some((t) => {
      const s = String(t.status ?? '');
      if (!['CLAIMED', 'IN_PROGRESS', 'TESTING'].includes(s)) return false;
      const exp = t.claim_expiry ? Date.parse(String(t.claim_expiry)) : NaN;
      return Number.isFinite(exp) && exp <= Date.now();
    })) return true;
    const recoverySets = await this.loadRecoveryEligibilitySets(
      accessToken,
      userId,
      projectId,
      1,
      tasks
    );
    return selectRunnableTaskBatch(tasks, 1, recoverySets).batch.length > 0;
  }

  private async loadRecoveryEligibilitySets(
    accessToken: string,
    userId: string,
    projectId: string,
    projectBriefRevision: number,
    tasks: readonly Record<string, unknown>[],
    projectBriefHash?: string
  ): Promise<RunnableTaskSelectionOptions> {
    const authorizedRecoveryTaskIds = new Set<string>();
    const unreviewedReportTaskIds = new Set<string>();
    const blockedOrFailed = tasks.filter((t) =>
      ['BLOCKED', 'FAILED'].includes(String(t.status ?? ''))
    );
    if (blockedOrFailed.length === 0) {
      return { authorizedRecoveryTaskIds, unreviewedReportTaskIds };
    }

    const byId = new Map<string, Record<string, unknown>>();
    for (const t of blockedOrFailed) {
      const id = String(t.id ?? '');
      if (id) byId.set(id, t);
    }

    const [grantsRes, repRes, revRes] = await Promise.all([
      this.rest(
        accessToken,
        `/rest/v1/task_recovery_grants?project_id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}&status=eq.AUTHORIZED`
      ).catch((err) => ({ ok: false, status: 0, data: null, error: err })),
      this.rest(
        accessToken,
        `/rest/v1/reports?project_id=eq.${encodeURIComponent(projectId)}&completion_status=eq.READY_FOR_REVIEW&order=attempt_number.desc`
      ).catch((err) => ({ ok: false, status: 0, data: null, error: err })),
      this.rest(
        accessToken,
        `/rest/v1/reviews?project_id=eq.${encodeURIComponent(projectId)}&order=review_timestamp.desc,id.desc`
      ).catch((err) => ({ ok: false, status: 0, data: null, error: err }))
    ]);

    const assertValidArrayRead = (
      label: string,
      res: { ok: boolean; status?: number; data: unknown }
    ): Array<Record<string, unknown>> => {
      if (!res || !res.ok) {
        throw new DevBridgeDomainError(
          'CLOUD_EVIDENCE_READ_FAILED',
          `Failed to load ${label} (${res?.status ? `HTTP ${res.status}` : 'network error'}); keeping dependent tasks unchanged.`,
          { source: label, retryable: true, status: res?.status ?? 0 }
        );
      }
      if (!Array.isArray(res.data)) {
        throw new DevBridgeDomainError(
          'CLOUD_EVIDENCE_READ_FAILED',
          `Malformed ${label} response (expected JSON array); keeping dependent tasks unchanged.`,
          { source: label, retryable: true }
        );
      }
      for (const item of res.data) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new DevBridgeDomainError(
            'CLOUD_EVIDENCE_READ_FAILED',
            `Malformed ${label} row in recovery response; keeping dependent tasks unchanged.`,
            { source: label, retryable: true }
          );
        }
      }
      return res.data as Array<Record<string, unknown>>;
    };

    const grants = assertValidArrayRead('task_recovery_grants', grantsRes);
    const reports = assertValidArrayRead('reports', repRes);
    const reviews = assertValidArrayRead('reviews', revRes);

    const nowMs = Date.now();
    for (const rawGrant of grants) {
      const tid = String(rawGrant.task_id ?? '');
      const t = byId.get(tid);
      if (!t) continue;
      if (String(rawGrant.status ?? '') !== 'AUTHORIZED') continue;
      if (rawGrant.expires_at) {
        const expMs = Date.parse(String(rawGrant.expires_at));
        if (Number.isFinite(expMs) && expMs <= nowMs) continue;
      }
      // Require immutable approved_task_version binding matching the current task version.
      const approvedVer =
        rawGrant.approved_task_version === null || rawGrant.approved_task_version === undefined
          ? NaN
          : Number(rawGrant.approved_task_version);
      if (!Number.isFinite(approvedVer) || approvedVer !== Number(t.version ?? -1)) {
        continue;
      }
      const taskAttempt = Math.max(0, Number(t.attempt_number ?? 0));
      const taskRev = Math.max(1, Number(t.brief_revision ?? projectBriefRevision ?? 1));
      if (
        Number(rawGrant.last_reviewed_attempt ?? -1) === taskAttempt &&
        Number(rawGrant.brief_revision ?? 0) === taskRev
      ) {
        authorizedRecoveryTaskIds.add(tid);
      }
    }

    const reviewedReportIds = new Set<string>(
      reviews.map((rv) => String(rv.report_id ?? '')).filter(Boolean)
    );
    const briefHashForProject = projectBriefHash?.trim() || undefined;
    for (const rep of reports) {
      const tid = String(rep.task_id ?? '');
      const t = byId.get(tid);
      if (!t) continue;
      const taskAttempt = Math.max(0, Number(t.attempt_number ?? 0));
      const taskRev = Math.max(1, Number(t.brief_revision ?? projectBriefRevision ?? 1));
      if (
        isReportEligibleForTaskReview(rep, {
          taskId: tid,
          projectId,
          currentAttempt: taskAttempt,
          currentBriefRevision: taskRev,
          currentBriefHash: briefHashForProject,
          reviewedReportIds,
          reviewedAttemptKeys: this.reviewedAttemptKeys
        })
      ) {
        unreviewedReportTaskIds.add(tid);
      }
    }

    return { authorizedRecoveryTaskIds, unreviewedReportTaskIds };
  }

  public getPendingReviewReconciliations(projectId?: string, ownerId?: string): PendingReviewReconciliation[] {
    const byKey = new Map<string, PendingReviewReconciliation>();
    for (const p of this.pendingReviewReconciliations.values()) {
      if (ownerId && p.ownerId !== ownerId) continue;
      if (projectId && p.projectId !== projectId) continue;
      byKey.set(`${p.ownerId}:${p.projectId}:${p.reviewIdempotencyKey}`, p);
    }
    if (ownerId) {
      const durable = this.reviewTxStore.listUnresolved(ownerId, { projectId });
      for (const r of durable) {
        const key = `${r.ownerId}:${r.projectId}:${r.reviewIdempotencyKey}`;
        if (!byKey.has(key)) {
          byKey.set(key, {
            projectId: r.projectId,
            taskId: r.taskId,
            ownerId: r.ownerId,
            reportId: r.reportId,
            attemptNumber: r.attemptNumber,
            taskVersion: r.taskVersion,
            briefRevision: r.briefRevision,
            briefHash: r.briefHash,
            sourceFingerprint: r.sourceFingerprint,
            requiredRequirementIds: r.requiredRequirementIds,
            reviewIdentity: r.reviewIdentity,
            reviewIdempotencyKey: r.reviewIdempotencyKey,
            debitIdempotencyKey: r.debitIdempotencyKey,
            expectedDebitAmount: r.expectedDebitAmount,
            reviewDecision: r.reviewDecision,
            nextTaskStatus: r.expectedResultingTaskStatus,
            recordedAt: r.createdAt
          });
        }
      }
    }
    return Array.from(byKey.values());
  }

  /**
   * Performs bounded, authenticated read-only reconciliation against projects, tasks, reports,
   * reviews, and token_ledger when a commit_task_review_tx response is lost, timed out, malformed,
   * or returns HTTP 5xx. Deduplicates concurrent calls for the same idempotency key.
   * Enforces exact signed debit (-300), full brief revision/hash identity, and strict task/report
   * bindings. Separates historical billing confirmation from current-evidence eligibility.
   */
  public async reconcileReviewCommitOutcome(
    accessToken: string,
    pending: PendingReviewReconciliation,
    opts?: { maxAttempts?: number; retryDelayMs?: number }
  ): Promise<{
    state: 'COMMIT_RECONCILED' | 'COMMIT_OUTCOME_UNKNOWN' | 'MANUAL_REVIEW_REQUIRED';
    reviewId?: string;
    billingConfirmed?: boolean;
    currentEvidenceEligible?: boolean;
    message: string;
  }> {
    const inflightKey = `${pending.ownerId}:${pending.projectId}:${pending.reviewIdempotencyKey}`;
    const existing = this.activeReviewReconciliations.get(inflightKey);
    if (existing) return existing;

    const maxAttempts = Math.max(1, Math.min(3, opts?.maxAttempts ?? 2));
    const retryDelayMs = Math.max(0, Math.min(500, opts?.retryDelayMs ?? 100));

    const persistOutcome = (
      state: ReviewTransactionRecord['state'],
      patch: {
        billingConfirmed?: boolean;
        currentEvidenceEligible?: boolean;
        reviewId?: string;
        ledgerId?: string;
        reasonCode?: string;
        message?: string;
      }
    ) => {
      try {
        const updated = this.reviewTxStore.updateState(
          pending.ownerId,
          pending.projectId,
          pending.reviewIdempotencyKey,
          {
            state,
            billingConfirmed: patch.billingConfirmed,
            currentEvidenceEligible: patch.currentEvidenceEligible,
            reviewId: patch.reviewId,
            ledgerId: patch.ledgerId,
            lastReasonCode: patch.reasonCode,
            lastMessage: patch.message,
            lastReconciliationAt: new Date().toISOString()
          }
        );
        if (!updated) {
          this.reviewTxStore.upsert({
            schemaVersion: REVIEW_TX_STORE_SCHEMA_VERSION,
            ownerId: pending.ownerId,
            projectId: pending.projectId,
            taskId: pending.taskId,
            reportId: pending.reportId,
            attemptNumber: pending.attemptNumber,
            taskVersion: pending.taskVersion,
            briefRevision: pending.briefRevision,
            briefHash: pending.briefHash,
            sourceFingerprint: pending.sourceFingerprint ?? null,
            requiredRequirementIds: [...(pending.requiredRequirementIds ?? [])].sort(),
            reviewIdentity: pending.reviewIdentity ?? pending.reviewIdempotencyKey,
            reviewDecision: pending.reviewDecision as 'ACCEPTED' | 'CHANGES_REQUIRED' | 'REJECTED',
            reviewIdempotencyKey: pending.reviewIdempotencyKey,
            debitIdempotencyKey: pending.debitIdempotencyKey,
            expectedDebitAmount: -STAGE_CREDIT_COSTS.review,
            expectedResultingTaskStatus: pending.nextTaskStatus,
            state,
            billingConfirmed: patch.billingConfirmed ?? false,
            currentEvidenceEligible: patch.currentEvidenceEligible ?? true,
            reviewId: patch.reviewId,
            ledgerId: patch.ledgerId,
            lastReasonCode: patch.reasonCode,
            lastMessage: patch.message,
            createdAt: pending.recordedAt,
            lastReconciliationAt: new Date().toISOString()
          });
        }
      } catch {
        // Store write failure is surfaced on next read/check; keep in-memory entry intact.
      }
    };

    const run = (async (): Promise<{
      state: 'COMMIT_RECONCILED' | 'COMMIT_OUTCOME_UNKNOWN' | 'MANUAL_REVIEW_REQUIRED';
      reviewId?: string;
      billingConfirmed?: boolean;
      currentEvidenceEligible?: boolean;
      message: string;
    }> => {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const [projRes, revRes, ledRes, taskRes, repRes] = await Promise.all([
            this.rest(
              accessToken,
              `/rest/v1/projects?id=eq.${encodeURIComponent(pending.projectId)}&select=*`
            ).catch(() => ({ ok: false, data: null })),
            this.rest(
              accessToken,
              `/rest/v1/reviews?project_id=eq.${encodeURIComponent(pending.projectId)}&idempotency_key=eq.${encodeURIComponent(pending.reviewIdempotencyKey)}`
            ).catch(() => ({ ok: false, data: null })),
            this.rest(
              accessToken,
              `/rest/v1/token_ledger?project_id=eq.${encodeURIComponent(pending.projectId)}&user_id=eq.${encodeURIComponent(pending.ownerId)}&idempotency_key=eq.${encodeURIComponent(pending.debitIdempotencyKey)}`
            ).catch(() => ({ ok: false, data: null })),
            this.rest(
              accessToken,
              `/rest/v1/tasks?id=eq.${encodeURIComponent(pending.taskId)}&project_id=eq.${encodeURIComponent(pending.projectId)}&select=*`
            ).catch(() => ({ ok: false, data: null })),
            this.rest(
              accessToken,
              `/rest/v1/reports?id=eq.${encodeURIComponent(pending.reportId)}&task_id=eq.${encodeURIComponent(pending.taskId)}&project_id=eq.${encodeURIComponent(pending.projectId)}`
            ).catch(() => ({ ok: false, data: null }))
          ]);

          const haveReviewAndLedgerAndReport =
            revRes.ok &&
            Array.isArray(revRes.data) &&
            revRes.data.length === 1 &&
            ledRes.ok &&
            Array.isArray(ledRes.data) &&
            repRes.ok &&
            Array.isArray(repRes.data) &&
            repRes.data.length === 1;

          if (haveReviewAndLedgerAndReport) {
            const rev = (revRes.data as Array<Record<string, unknown>>)[0];
            const repRow = (repRes.data as Array<Record<string, unknown>>)[0];

            const revId = typeof rev.id === 'string' ? rev.id.trim() : '';
            const revMatches =
              Boolean(revId) &&
              String(rev.owner_id ?? '') === pending.ownerId &&
              String(rev.project_id ?? '') === pending.projectId &&
              String(rev.task_id ?? '') === pending.taskId &&
              String(rev.report_id ?? '') === pending.reportId &&
              String(rev.idempotency_key ?? '') === pending.reviewIdempotencyKey &&
              String(rev.review_decision ?? '') === pending.reviewDecision;

            const expectedSignedReviewDebit = -STAGE_CREDIT_COSTS.review;
            const ledCheck = validateLedgerDebitEntry(ledRes.data, {
              userId: pending.ownerId,
              projectId: pending.projectId,
              taskId: pending.taskId,
              idempotencyKey: pending.debitIdempotencyKey,
              expectedSource: 'codex_exec',
              expectedSignedDelta: expectedSignedReviewDebit,
              stage: 'review'
            });

            const repIdentityMatches =
              String(repRow.id ?? '') === pending.reportId &&
              String(repRow.task_id ?? '') === pending.taskId &&
              String(repRow.project_id ?? '') === pending.projectId &&
              String(repRow.owner_id ?? '') === pending.ownerId &&
              String(repRow.completion_status ?? '') === 'READY_FOR_REVIEW' &&
              Number(repRow.attempt_number ?? -1) === pending.attemptNumber;

            if (revMatches && ledCheck.ok && repIdentityMatches) {
              // Historical billing is confirmed (exact -300 debit + matching review + report identity).
              // Now verify authoritative current project, task, and full requirement evidence before
              // accepting as eligible for current-revision completion.
              if (
                projRes.ok &&
                Array.isArray(projRes.data) &&
                projRes.data.length === 1 &&
                taskRes.ok &&
                Array.isArray(taskRes.data) &&
                taskRes.data.length === 1
              ) {
                const projRow = projRes.data[0] as Record<string, unknown>;
                const taskRow = taskRes.data[0] as Record<string, unknown>;

                const briefIdentity = resolveAuthoritativeBriefIdentity({
                  project: projRow,
                  task: taskRow,
                  expectedProjectId: pending.projectId,
                  expectedOwnerId: pending.ownerId,
                  requireHash: true
                });

                const briefMatchesPending =
                  briefIdentity.ok &&
                  briefIdentity.briefRevision === pending.briefRevision &&
                  briefIdentity.briefHash.toLowerCase() === pending.briefHash.trim().toLowerCase();

                const taskReqIds = Array.isArray(taskRow.requirement_ids)
                  ? taskRow.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
                  : [];
                const pendingReqIds = pending.requiredRequirementIds
                  ? pending.requiredRequirementIds.map((id) => id.trim()).filter(Boolean)
                  : null;
                const taskReqKey = [...taskReqIds].sort().join(',');
                const pendingReqKey = pendingReqIds ? [...pendingReqIds].sort().join(',') : null;
                const taskReqOk = pendingReqKey === null || taskReqKey === pendingReqKey;

                const effectiveRequiredReqIds =
                  pendingReqIds && pendingReqIds.length > 0 ? pendingReqIds : taskReqIds;

                const evidenceCheck = validateCommittedReportEvidence(repRow, {
                  taskId: pending.taskId,
                  projectId: pending.projectId,
                  ownerId: pending.ownerId,
                  reportId: pending.reportId,
                  currentAttempt: pending.attemptNumber,
                  currentBriefRevision: pending.briefRevision,
                  currentBriefHash: pending.briefHash,
                  expectedSourceFingerprint: pending.sourceFingerprint,
                  requiredRequirementIds: effectiveRequiredReqIds,
                  reviewDecision: pending.reviewDecision as 'ACCEPTED' | 'CHANGES_REQUIRED' | 'REJECTED'
                });

                const taskMatches =
                  String(taskRow.id ?? '') === pending.taskId &&
                  String(taskRow.project_id ?? '') === pending.projectId &&
                  String(taskRow.owner_id ?? '') === pending.ownerId &&
                  Number(taskRow.attempt_number ?? -1) === pending.attemptNumber &&
                  Number(taskRow.brief_revision ?? -1) === pending.briefRevision &&
                  String(taskRow.status ?? '') === pending.nextTaskStatus &&
                  Number(taskRow.version ?? -1) === pending.taskVersion + 1 &&
                  taskReqOk;

                if (briefMatchesPending && taskMatches && evidenceCheck.ok) {
                  this.reviewedAttemptKeys.add(`${pending.taskId}:${pending.attemptNumber}`);
                  this.recordSettledDebitKey(pending.debitIdempotencyKey);
                  this.pendingReviewReconciliations.delete(inflightKey);
                  persistOutcome('COMMIT_RECONCILED', {
                    billingConfirmed: true,
                    currentEvidenceEligible: true,
                    reviewId: revId,
                    ledgerId: ledCheck.ledgerId,
                    message: REVIEW_COMMIT_MESSAGES.reconciled
                  });
                  return {
                    state: 'COMMIT_RECONCILED',
                    reviewId: revId,
                    billingConfirmed: true,
                    currentEvidenceEligible: true,
                    message: REVIEW_COMMIT_MESSAGES.reconciled
                  };
                }

                // Historical review charge IS confirmed, but current brief/task/evidence is invalid or stale!
                // Preserve the historical charge (no refund, no re-charge) and refuse to apply incomplete/stale evidence.
                this.recordSettledDebitKey(pending.debitIdempotencyKey);
                this.pendingReviewReconciliations.set(inflightKey, pending);
                const reasonCode = !evidenceCheck.ok
                  ? (evidenceCheck.code ?? 'INVALID_REPORT_EVIDENCE')
                  : !briefMatchesPending
                    ? (briefIdentity.ok ? 'STALE_BRIEF_REVISION' : briefIdentity.code)
                    : 'STALE_REVIEW_CONTEXT';
                persistOutcome('MANUAL_REVIEW_REQUIRED', {
                  billingConfirmed: true,
                  currentEvidenceEligible: false,
                  reviewId: revId,
                  ledgerId: ledCheck.ledgerId,
                  reasonCode,
                  message: REVIEW_COMMIT_MESSAGES.staleHistoricalBilling
                });
                return {
                  state: 'MANUAL_REVIEW_REQUIRED',
                  reviewId: revId,
                  billingConfirmed: true,
                  currentEvidenceEligible: false,
                  message: REVIEW_COMMIT_MESSAGES.staleHistoricalBilling
                };
              }
            }
          }
        } catch {
          // Bounded retry on transient read failure
        }
        if (attempt < maxAttempts && retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
      }

      this.pendingReviewReconciliations.set(inflightKey, pending);
      persistOutcome('COMMIT_OUTCOME_UNKNOWN', {
        billingConfirmed: false,
        currentEvidenceEligible: false,
        reasonCode: 'REVIEW_COMMIT_OUTCOME_UNKNOWN',
        message: REVIEW_COMMIT_MESSAGES.unknownOutcome
      });
      return {
        state: 'COMMIT_OUTCOME_UNKNOWN',
        billingConfirmed: false,
        currentEvidenceEligible: false,
        message: REVIEW_COMMIT_MESSAGES.unknownOutcome
      };
    })();

    this.activeReviewReconciliations.set(inflightKey, run);
    try {
      return await run;
    } finally {
      this.activeReviewReconciliations.delete(inflightKey);
    }
  }

  private async reviewSingleTask(params: {
    userId: string;
    accessToken: string;
    projectId: string;
    project?: Record<string, unknown> | null;
    workspacePath: string;
    task: Record<string, unknown>;
    stepTimeoutMs: number | null;
    remainingProjectMs: number | null;
    adapters: EngineAdapters;
    debitCreditsFn: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
    onProcessSpawned?: ProcessSpawnTracker;
    isConnectionAborted?: () => boolean;
    connectionAbortMessage?: () => ConnectionCheckOutcome | null;
    emitProgress: (event: Omit<WorkerProgressEvent, 'projectId'>) => void;
  }): Promise<{
    taskId: string;
    tokensUsed: number;
    blocked: boolean;
    creditExhausted: boolean;
    reviewCommitState?: ReviewCommitState;
    pendingReconciliation?: boolean;
    connectionPaused?: ConnectionCheckOutcome;
  }> {
    const task = params.task;
    const taskId = String(task.id);
    const attemptNum = Math.max(0, Number(task.attempt_number ?? 0));

    // 0) Fail closed if durable review transaction store is corrupt or unavailable,
    //    then restore and reconcile any unresolved record for this exact owner/project/task/attempt
    //    BEFORE invoking the AI reviewer again (zero duplicate calls or debits across restarts).
    let candidatePendings: PendingReviewReconciliation[] = [];
    try {
      candidatePendings = this.getPendingReviewReconciliations(params.projectId, params.userId).filter(
        (p) =>
          p.ownerId === params.userId &&
          p.projectId === params.projectId &&
          p.taskId === taskId &&
          p.attemptNumber === attemptNum
      );
    } catch (storeErr) {
      const msg =
        storeErr instanceof ReviewTransactionStoreError
          ? `${storeErr.message} ${REVIEW_COMMIT_MESSAGES.storeUnavailable}`
          : REVIEW_COMMIT_MESSAGES.storeUnavailable;
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        msg,
        taskId,
        {
          reasonCode:
            storeErr instanceof ReviewTransactionStoreError ? storeErr.code : 'REVIEW_STORE_UNAVAILABLE'
        }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false,
        reviewCommitState: 'BLOCKED_BEFORE_COMMIT',
        pendingReconciliation: true
      };
    }

    for (const pending of candidatePendings) {
      const rec = await this.reconcileReviewCommitOutcome(params.accessToken, pending);
      if (rec.state === 'COMMIT_RECONCILED') {
        params.emitProgress({ taskId, phase: 'reviewing', message: rec.message });
        return {
          taskId,
          tokensUsed: 0,
          blocked: pending.nextTaskStatus === 'BLOCKED',
          creditExhausted: false,
          reviewCommitState: 'COMMIT_RECONCILED',
          pendingReconciliation: false
        };
      }
      if (rec.state === 'MANUAL_REVIEW_REQUIRED') {
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          rec.message,
          taskId,
          { reasonCode: 'MANUAL_REVIEW_REQUIRED' }
        );
        return {
          taskId,
          tokensUsed: 0,
          blocked: true,
          creditExhausted: false,
          reviewCommitState: 'MANUAL_REVIEW_REQUIRED',
          pendingReconciliation: true
        };
      }
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        rec.message,
        taskId,
        { reasonCode: 'REVIEW_COMMIT_OUTCOME_UNKNOWN' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false,
        reviewCommitState: 'COMMIT_OUTCOME_UNKNOWN',
        pendingReconciliation: true
      };
    }
    const requiredRequirementIds = Array.isArray(task.requirement_ids)
      ? task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    // Authoritatively resolve brief identity from BOTH project.brief_hash and project.brief_spec.hash
    // BEFORE fetching reports or calling reviewer / billing.
    const briefIdentity = params.project
      ? resolveAuthoritativeBriefIdentity({
          project: params.project,
          task,
          expectedProjectId: params.projectId,
          expectedOwnerId: params.userId,
          requireHash: true
        })
      : null;
    if (briefIdentity && !briefIdentity.ok) {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `${briefIdentity.message} Review skipped with 0 credits charged.`,
        taskId,
        { reasonCode: briefIdentity.code }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false
      };
    }
    const taskBriefRev = briefIdentity && briefIdentity.ok
      ? briefIdentity.briefRevision
      : Math.max(1, Number(task.brief_revision ?? 1));
    const projectBriefHash = briefIdentity && briefIdentity.ok
      ? briefIdentity.briefHash
      : undefined;
    const [repRes, revCheckRes] = await Promise.all([
      this.rest(
        params.accessToken,
        `/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&order=submitted_at.desc`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&select=report_id`
      ).catch(() => ({ ok: false, data: null }))
    ]);
    if (!repRes.ok || !Array.isArray(repRes.data) || !revCheckRes.ok || !Array.isArray(revCheckRes.data)) {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `Could not verify reports or reviews for "${String(task.title ?? taskId)}" before review; paused safely with 0 review charges.`,
        taskId,
        { reasonCode: 'CLOUD_EVIDENCE_READ_FAILED' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false
      };
    }
    const reviewedIds = new Set(
      (revCheckRes.data as Array<Record<string, unknown>>)
        .map((rv) => String(rv.report_id ?? ''))
        .filter(Boolean)
    );
    const report = findEligibleUnreviewedReport(repRes.data, {
      taskId,
      projectId: params.projectId,
      ownerId: params.userId,
      currentAttempt: attemptNum,
      currentBriefRevision: taskBriefRev,
      currentBriefHash: projectBriefHash,
      requiredRequirementIds,
      requireBoundEvidence: true,
      reviewedReportIds: reviewedIds,
      reviewedAttemptKeys: this.reviewedAttemptKeys
    });
    if (!report) {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `No eligible unreviewed report matches task "${String(task.title ?? taskId)}" attempt ${attemptNum} and brief revision ${taskBriefRev}; review skipped with 0 credits charged.`,
        taskId,
        { reasonCode: 'NO_REPORT_PENDING_REVIEW' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false
      };
    }

    params.emitProgress({
      taskId,
      phase: 'reviewing',
      message: `Codex reviewing attempt ${attemptNum} for "${String(task.title ?? taskId)}"...`
    });

    // Capture immutable review execution identity BEFORE invoking reviewer (never hold DB lock during AI call)
    const reviewSnapshot = Object.freeze({
      ownerId: params.userId,
      projectId: params.projectId,
      taskId,
      taskVersion: Number(task.version ?? 1),
      attemptNumber: attemptNum,
      reportId: String(report.id ?? ''),
      briefRevision: taskBriefRev,
      briefHash: projectBriefHash ?? '',
      requiredRequirementIdsKey: [...requiredRequirementIds].sort().join(','),
      claimSessionId: task.claim_session_id ? String(task.claim_session_id) : null,
      reportSourceFingerprint:
        typeof report.source_fingerprint === 'string' && report.source_fingerprint.trim()
          ? report.source_fingerprint.trim()
          : null,
      reportEvidenceDigest:
        report.evidence !== undefined ? JSON.stringify(report.evidence) : null
    });

    let revOut: ReviewOutput;
    try {
      revOut = await params.adapters.runReviewer({
        userId: params.userId,
        projectId: params.projectId,
        task,
        report,
        workspacePath: params.workspacePath,
        stepTimeoutMs: params.stepTimeoutMs,
        remainingProjectMs: params.remainingProjectMs,
        onProcessSpawned: params.onProcessSpawned
      });
    } catch (err) {
      if (
        params.isConnectionAborted?.() ||
        (err instanceof DevBridgeDomainError &&
          (err.code === 'PROVIDER_NOT_READY' || err.code === 'ANTIGRAVITY_CLI_UNAVAILABLE'))
      ) {
        const abortInfo: ConnectionCheckOutcome = params.connectionAbortMessage?.() ?? {
          ok: false,
          code: 'PROVIDER_NOT_READY',
          message: err instanceof Error ? err.message : String(err)
        };
        params.emitProgress({ taskId, phase: 'paused', message: abortInfo.message });
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          abortInfo.message,
          taskId
        );
        return {
          taskId,
          tokensUsed: 0,
          blocked: false,
          creditExhausted: false,
          connectionPaused: abortInfo
        };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      params.emitProgress({ taskId, phase: 'failed', message: errMsg });
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        errMsg,
        taskId
      );
      throw err;
    }

    // Separate pre-submission rejections from post-submission uncertain outcomes.
    // Never claim "0 credits charged" when the RPC outcome is unknown.
    const abortStaleReview = async (reasonCode: string, message: string) => {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `${message} ${REVIEW_COMMIT_MESSAGES.blockedBeforeCommit}`,
        taskId,
        { reasonCode }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false,
        reviewCommitState: 'BLOCKED_BEFORE_COMMIT' as ReviewCommitState,
        pendingReconciliation: false
      };
    };

    const [freshProjRes, freshTaskRes, freshRepRes, freshRevRes] = await Promise.all([
      this.rest(
        params.accessToken,
        `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&select=*`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&select=*`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/reports?id=eq.${encodeURIComponent(reviewSnapshot.reportId)}&task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&select=id,report_id`
      ).catch(() => ({ ok: false, data: null }))
    ]);

    if (
      !freshProjRes.ok ||
      !Array.isArray(freshProjRes.data) ||
      freshProjRes.data.length !== 1 ||
      !freshTaskRes.ok ||
      !Array.isArray(freshTaskRes.data) ||
      freshTaskRes.data.length !== 1 ||
      !freshRepRes.ok ||
      !Array.isArray(freshRepRes.data) ||
      freshRepRes.data.length !== 1 ||
      !freshRevRes.ok ||
      !Array.isArray(freshRevRes.data)
    ) {
      return await abortStaleReview(
        'STALE_REVIEW_CONTEXT',
        `Authoritative readback failed or returned malformed/missing state after reviewer completed for "${String(task.title ?? taskId)}".`
      );
    }

    const freshProject = freshProjRes.data[0] as Record<string, unknown>;
    const freshTask = freshTaskRes.data[0] as Record<string, unknown>;
    const freshReport = freshRepRes.data[0] as Record<string, unknown>;
    const freshReviews = freshRevRes.data as Array<Record<string, unknown>>;

    if (String(freshProject.owner_id ?? '') !== reviewSnapshot.ownerId) {
      return await abortStaleReview('STALE_REVIEW_CONTEXT', 'Project owner changed during active review.');
    }
    if (String(freshProject.status ?? '').toUpperCase() !== 'RUNNING') {
      return await abortStaleReview(
        'STALE_REVIEW_CONTEXT',
        `Project status changed to "${String(freshProject.status ?? '')}" during active review.`
      );
    }

    const freshBriefId = resolveAuthoritativeBriefIdentity({
      project: freshProject,
      task: freshTask,
      expectedProjectId: reviewSnapshot.projectId,
      expectedOwnerId: reviewSnapshot.ownerId,
      requireHash: true
    });
    if (!freshBriefId.ok) {
      return await abortStaleReview('STALE_REVIEW_CONTEXT', `Brief identity invalidated during review: ${freshBriefId.message}`);
    }
    if (
      freshBriefId.briefRevision !== reviewSnapshot.briefRevision ||
      freshBriefId.briefHash !== reviewSnapshot.briefHash
    ) {
      return await abortStaleReview(
        'STALE_REVIEW_CONTEXT',
        'Project brief revision or hash changed during active review.'
      );
    }

    const freshTaskReqKey = (
      Array.isArray(freshTask.requirement_ids)
        ? freshTask.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
        : []
    )
      .sort()
      .join(',');
    if (
      String(freshTask.owner_id ?? '') !== reviewSnapshot.ownerId ||
      Number(freshTask.version ?? -1) !== reviewSnapshot.taskVersion ||
      Number(freshTask.attempt_number ?? -1) !== reviewSnapshot.attemptNumber ||
      String(freshTask.status ?? '') !== 'WAITING_FOR_REVIEW' ||
      freshTaskReqKey !== reviewSnapshot.requiredRequirementIdsKey
    ) {
      return await abortStaleReview('STALE_REVIEW_CONTEXT', 'Task status, version, attempt, owner, or requirements changed during active review.');
    }

    if (
      reviewSnapshot.claimSessionId !== null &&
      String(freshTask.claim_session_id ?? '') !== reviewSnapshot.claimSessionId
    ) {
      return await abortStaleReview('LEASE_OWNERSHIP_LOST', 'Task claim lease changed during active review.');
    }

    if (
      String(freshReport.id ?? '') !== reviewSnapshot.reportId ||
      String(freshReport.completion_status ?? '') !== 'READY_FOR_REVIEW' ||
      Number(freshReport.attempt_number ?? -1) !== reviewSnapshot.attemptNumber
    ) {
      return await abortStaleReview('STALE_REVIEW_CONTEXT', 'Report identity or status changed during active review.');
    }

    const freshEvidenceDigest =
      freshReport.evidence !== undefined ? JSON.stringify(freshReport.evidence) : null;
    if (freshEvidenceDigest !== reviewSnapshot.reportEvidenceDigest) {
      return await abortStaleReview('STALE_REVIEW_CONTEXT', 'Report evidence changed during active review.');
    }
    const freshFingerprint =
      typeof freshReport.source_fingerprint === 'string' && freshReport.source_fingerprint.trim()
        ? freshReport.source_fingerprint.trim()
        : null;
    if (
      reviewSnapshot.reportSourceFingerprint !== null &&
      freshFingerprint !== reviewSnapshot.reportSourceFingerprint
    ) {
      return await abortStaleReview('STALE_REVIEW_CONTEXT', 'Report source fingerprint changed during active review.');
    }

    const freshReviewedIds = new Set(
      freshReviews.map((rv) => String(rv.report_id ?? '')).filter(Boolean)
    );
    if (freshReviewedIds.has(reviewSnapshot.reportId)) {
      return await abortStaleReview('STALE_REVIEW_CONTEXT', 'Report was already reviewed by another execution.');
    }

    // Mandatory independent evidence gate BEFORE committing an ACCEPTED review.
    // Never trust AI reviewer ACCEPTED when mandatory requirement evidence is missing,
    // failed (passed: false / status: FAIL), UNVERIFIED, contradictory, or incomplete.
    if (revOut.reviewDecision === 'ACCEPTED') {
      const evidenceGate = validateCommittedReportEvidence(freshReport, {
        taskId,
        projectId: params.projectId,
        ownerId: params.userId,
        reportId: reviewSnapshot.reportId,
        currentAttempt: reviewSnapshot.attemptNumber,
        currentBriefRevision: freshBriefId.briefRevision,
        currentBriefHash: freshBriefId.briefHash,
        expectedSourceFingerprint: reviewSnapshot.reportSourceFingerprint,
        requiredRequirementIds,
        reviewDecision: 'ACCEPTED'
      });
      if (!evidenceGate.ok) {
        return await abortStaleReview(
          evidenceGate.code ?? 'INVALID_ACCEPTED_EVIDENCE',
          evidenceGate.reason ??
            'Cannot transition task to COMPLETED: authoritative report evidence failed validation.'
        );
      }
    }

    const tokensUsed =
      Number(revOut.providerInputTokens ?? 0) + Number(revOut.providerOutputTokens ?? 0);
    const nextTaskStatus: 'COMPLETED' | 'READY' | 'BLOCKED' =
      revOut.reviewDecision === 'ACCEPTED'
        ? 'COMPLETED'
        : revOut.reviewDecision === 'CHANGES_REQUIRED' && attemptNum < this.maxCorrectionAttempts
          ? 'READY'
          : 'BLOCKED';
    const reviewIdempotencyKey = `rev:${taskId}:${attemptNum}:${revOut.reviewKey}`;
    const debitIdempotencyKey = `debit:rev:${taskId}:${attemptNum}`;
    const pendingRecordedAt = new Date().toISOString();

    const pending: PendingReviewReconciliation = {
      projectId: params.projectId,
      taskId,
      ownerId: params.userId,
      reportId: reviewSnapshot.reportId,
      attemptNumber: reviewSnapshot.attemptNumber,
      taskVersion: reviewSnapshot.taskVersion,
      briefRevision: reviewSnapshot.briefRevision,
      briefHash: reviewSnapshot.briefHash,
      sourceFingerprint: reviewSnapshot.reportSourceFingerprint,
      requiredRequirementIds: [...requiredRequirementIds].sort(),
      reviewIdentity: revOut.reviewKey,
      reviewIdempotencyKey,
      debitIdempotencyKey,
      expectedDebitAmount: -STAGE_CREDIT_COSTS.review,
      reviewDecision: revOut.reviewDecision,
      nextTaskStatus,
      recordedAt: pendingRecordedAt
    };

    // Write-ahead durable record (PREPARED -> SUBMITTING) BEFORE submitting commit_task_review_tx.
    // If durable storage fails, fail closed before calling the billable RPC.
    try {
      this.reviewTxStore.upsert({
        schemaVersion: REVIEW_TX_STORE_SCHEMA_VERSION,
        ownerId: params.userId,
        projectId: params.projectId,
        taskId,
        reportId: reviewSnapshot.reportId,
        attemptNumber: reviewSnapshot.attemptNumber,
        taskVersion: reviewSnapshot.taskVersion,
        briefRevision: reviewSnapshot.briefRevision,
        briefHash: reviewSnapshot.briefHash,
        sourceFingerprint: reviewSnapshot.reportSourceFingerprint,
        requiredRequirementIds: [...requiredRequirementIds].sort(),
        reviewIdentity: revOut.reviewKey,
        reviewDecision: revOut.reviewDecision,
        reviewIdempotencyKey,
        debitIdempotencyKey,
        expectedDebitAmount: -STAGE_CREDIT_COSTS.review,
        expectedResultingTaskStatus: nextTaskStatus,
        state: 'SUBMITTING',
        billingConfirmed: false,
        currentEvidenceEligible: true,
        createdAt: pendingRecordedAt,
        lastReconciliationAt: pendingRecordedAt
      });
    } catch (storeErr) {
      const msg =
        storeErr instanceof ReviewTransactionStoreError
          ? `${storeErr.message} ${REVIEW_COMMIT_MESSAGES.blockedBeforeCommit}`
          : `${REVIEW_COMMIT_MESSAGES.storeUnavailable} ${REVIEW_COMMIT_MESSAGES.blockedBeforeCommit}`;
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        msg,
        taskId,
        { reasonCode: 'REVIEW_STORE_UNAVAILABLE' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false,
        reviewCommitState: 'BLOCKED_BEFORE_COMMIT',
        pendingReconciliation: false
      };
    }

    // Prefer atomic transactional PostgreSQL RPC commit_task_review_tx (closes TOCTOU at DB boundary)
    const rpcRes = await this.rest(params.accessToken, '/rest/v1/rpc/commit_task_review_tx', {
      method: 'POST',
      body: {
        p_project_id: params.projectId,
        p_task_id: taskId,
        p_report_id: reviewSnapshot.reportId,
        p_expected_brief_revision: reviewSnapshot.briefRevision,
        p_expected_brief_hash: reviewSnapshot.briefHash,
        p_expected_task_version: reviewSnapshot.taskVersion,
        p_expected_attempt: reviewSnapshot.attemptNumber,
        p_expected_source_fingerprint: reviewSnapshot.reportSourceFingerprint,
        p_expected_claim_session_id: reviewSnapshot.claimSessionId,
        p_review_key: revOut.reviewKey,
        p_idempotency_key: reviewIdempotencyKey,
        p_review_summary: revOut.reviewSummary,
        p_requested_corrections: revOut.requestedCorrections ?? [],
        p_review_decision: revOut.reviewDecision,
        p_next_task_status: nextTaskStatus,
        p_debit_idempotency_key: debitIdempotencyKey,
        p_provider_input_tokens: revOut.providerInputTokens ?? 0,
        p_provider_cached_tokens: revOut.providerCachedTokens ?? 0,
        p_provider_output_tokens: revOut.providerOutputTokens ?? 0
      }
    }).catch(() => ({ ok: false, status: 0, data: null }));

    const rpcData = rpcRes.data as Record<string, unknown> | null;
    const rpcDebitOk = Boolean(
      rpcData?.debit &&
        typeof rpcData.debit === 'object' &&
        (rpcData.debit as Record<string, unknown>).ok === true
    );
    if (rpcRes.ok && rpcData?.ok === true && rpcDebitOk) {
      this.reviewedAttemptKeys.add(`${taskId}:${attemptNum}`);
      this.recordSettledDebitKey(debitIdempotencyKey);
      try {
        this.reviewTxStore.updateState(params.userId, params.projectId, reviewIdempotencyKey, {
          state: 'COMMIT_CONFIRMED',
          billingConfirmed: true,
          currentEvidenceEligible: true,
          reviewId: typeof rpcData.reviewId === 'string' ? rpcData.reviewId : undefined
        });
      } catch {
        // DB commit already confirmed; in-memory settled key guards this session.
      }
      return {
        taskId,
        tokensUsed,
        blocked: nextTaskStatus === 'BLOCKED',
        creditExhausted: false,
        reviewCommitState: 'COMMIT_CONFIRMED',
        pendingReconciliation: false
      };
    }

    // Confirmed missing RPC (HTTP 404 or PGRST202): never fall back to independent writes.
    const missing = rpcRes.status === 404 || rpcData?.code === 'PGRST202';
    if (missing) {
      try {
        this.reviewTxStore.updateState(params.userId, params.projectId, reviewIdempotencyKey, {
          state: 'COMMIT_REJECTED',
          billingConfirmed: false,
          currentEvidenceEligible: false,
          lastReasonCode: 'REVIEW_COMMIT_UNAVAILABLE',
          lastMessage: REVIEW_COMMIT_MESSAGES.rpcUnavailable
        });
      } catch {
        // Ignore store update failure after confirmed missing RPC
      }
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        REVIEW_COMMIT_MESSAGES.rpcUnavailable,
        taskId,
        { reasonCode: 'REVIEW_COMMIT_UNAVAILABLE' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false,
        reviewCommitState: 'BLOCKED_BEFORE_COMMIT',
        pendingReconciliation: false
      };
    }

    // Explicit debit failure inside RPC response (never claim 0 writes or auto-retry).
    if (
      rpcRes.ok &&
      rpcData?.ok === true &&
      rpcData.debit &&
      typeof rpcData.debit === 'object' &&
      (rpcData.debit as Record<string, unknown>).ok === false
    ) {
      const debitErr = String((rpcData.debit as Record<string, unknown>).error ?? 'INSUFFICIENT_CREDITS');
      try {
        this.reviewTxStore.updateState(params.userId, params.projectId, reviewIdempotencyKey, {
          state: 'COMMIT_REJECTED',
          billingConfirmed: false,
          currentEvidenceEligible: false,
          lastReasonCode: 'REVIEW_DEBIT_REJECTED',
          lastMessage: debitErr
        });
      } catch {
        // Ignore store update error
      }
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `Atomic review debit was rejected (${debitErr}). No automatic retry will occur.`,
        taskId,
        { reasonCode: 'REVIEW_DEBIT_REJECTED' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: true,
        reviewCommitState: 'COMMIT_REJECTED',
        pendingReconciliation: false
      };
    }

    // Explicit transactional SQL guard rejection (4xx non-404/408/429 with known error code)
    const rpcErrText = String(rpcData?.message ?? rpcData?.code ?? '');
    const explicitReject =
      rpcRes.status >= 400 &&
      rpcRes.status < 500 &&
      rpcRes.status !== 408 &&
      rpcRes.status !== 429 &&
      /(STALE_REVIEW_CONTEXT|STALE_BRIEF_REVISION|BRIEF_HASH_CONFLICT|INVALID_BRIEF_HASH|LEASE_OWNERSHIP_LOST|REVIEW_IDEMPOTENCY_CONFLICT|REVIEW_DEBIT_KEY_MISMATCH|PROJECT_NOT_FOUND_OR_FORBIDDEN|TASK_NOT_FOUND_OR_FORBIDDEN|AUTHENTICATION_REQUIRED|INVALID_REVIEW_DECISION|INVALID_NEXT_TASK_STATUS)/.test(
        rpcErrText
      );
    if (explicitReject) {
      try {
        this.reviewTxStore.updateState(params.userId, params.projectId, reviewIdempotencyKey, {
          state: 'COMMIT_REJECTED',
          billingConfirmed: false,
          currentEvidenceEligible: false,
          lastReasonCode: 'STALE_REVIEW_CONTEXT',
          lastMessage: rpcErrText
        });
      } catch {
        // Ignore store update error
      }
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `Transactional review commit rejected (${rpcErrText}). ${REVIEW_COMMIT_MESSAGES.blockedBeforeCommit}`,
        taskId,
        { reasonCode: 'STALE_REVIEW_CONTEXT' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false,
        reviewCommitState: 'COMMIT_REJECTED',
        pendingReconciliation: false
      };
    }

    // Lost/timed-out/HTTP-5xx/malformed/unconfirmed response: perform bounded read-only reconciliation.
    const reconciled = await this.reconcileReviewCommitOutcome(params.accessToken, pending);
    if (reconciled.state === 'COMMIT_RECONCILED') {
      params.emitProgress({ taskId, phase: 'reviewing', message: reconciled.message });
      return {
        taskId,
        tokensUsed,
        blocked: nextTaskStatus === 'BLOCKED',
        creditExhausted: false,
        reviewCommitState: 'COMMIT_RECONCILED',
        pendingReconciliation: false
      };
    }

    if (reconciled.state === 'MANUAL_REVIEW_REQUIRED') {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        reconciled.message,
        taskId,
        { reasonCode: 'MANUAL_REVIEW_REQUIRED' }
      );
      return {
        taskId,
        tokensUsed: 0,
        blocked: true,
        creditExhausted: false,
        reviewCommitState: 'MANUAL_REVIEW_REQUIRED',
        pendingReconciliation: true
      };
    }

    await this.pauseProjectOnBlockingFailure(
      params.accessToken,
      params.userId,
      params.projectId,
      reconciled.message,
      taskId,
      { reasonCode: 'REVIEW_COMMIT_OUTCOME_UNKNOWN' }
    );
    return {
      taskId,
      tokensUsed: 0,
      blocked: true,
      creditExhausted: false,
      reviewCommitState: 'COMMIT_OUTCOME_UNKNOWN',
      pendingReconciliation: true
    };
  }

  private async executeSingleTask(params: {
    lockKey: string;
    userId: string;
    accessToken: string;
    projectId: string;
    project?: Record<string, unknown> | null;
    workspacePath: string;
    workspaceApproved?: boolean;
    task: Record<string, unknown>;
    stepTimeoutMs: number | null;
    remainingProjectMs: number | null;
    divideRecommended?: boolean;
    sync: SupabaseStoreSync;
    adapters: EngineAdapters;
    debitCreditsFn: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
    onProcessSpawned?: ProcessSpawnTracker;
    onProgress?: (event: WorkerProgressEvent) => void;
    isConnectionAborted?: () => boolean;
    connectionAbortMessage?: () => ConnectionCheckOutcome | null;
    emitProgress: (event: Omit<WorkerProgressEvent, 'projectId'>) => void;
  }): Promise<{
    ranWorker: boolean;
    blocked: boolean;
    partialTimedOut?: boolean;
    budgetExpired?: boolean;
    connectionPaused?: ConnectionCheckOutcome;
    tokensUsed: number;
    verificationOnlyRecovery: boolean;
    creditExhausted: boolean;
  }> {
    const task = params.task;
    const taskId = String(task.id);
    const contKey = `${params.lockKey}:${taskId}`;
    const priorContinuation = this.partialContinuations.get(contKey);
    const contCount = priorContinuation?.count ?? 0;
    const currentAttempt = Number(task.attempt_number ?? 0);
    const nextAttempt = currentAttempt + 1;
    const nonTimeoutAttempt = nextAttempt - contCount;

    // FIRST check for saved unreviewed reports BEFORE applying the correction limit so existing
    // completed work is always reconciled/reviewed without charging or discarding saved output.
    // Fail closed immediately if report or review evidence reads fail or return malformed payloads.
    const [dupRepCheck, existingRevCheck] = await Promise.all([
      this.rest(
        params.accessToken,
        `/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&order=attempt_number.desc&limit=5`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&select=report_id`
      ).catch(() => ({ ok: false, data: null }))
    ]);
    if (
      !dupRepCheck.ok ||
      !Array.isArray(dupRepCheck.data) ||
      !existingRevCheck.ok ||
      !Array.isArray(existingRevCheck.data)
    ) {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `Could not read task reports or reviews for "${String(task.title ?? taskId)}" before execution; paused safely.`,
        taskId,
        { reasonCode: 'CLOUD_EVIDENCE_READ_FAILED' }
      );
      return {
        ranWorker: false,
        blocked: true,
        tokensUsed: 0,
        verificationOnlyRecovery: false,
        creditExhausted: false
      };
    }
    const reviewedReportIds = new Set<string>(
      (existingRevCheck.data as Array<Record<string, unknown>>)
        .map((rv) => String(rv.report_id ?? ''))
        .filter(Boolean)
    );
    const execBriefId = params.project
      ? resolveAuthoritativeBriefIdentity({
          project: params.project,
          task,
          expectedProjectId: params.projectId,
          expectedOwnerId: params.userId,
          requireHash: false
        })
      : null;
    if (execBriefId && !execBriefId.ok) {
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        `${execBriefId.message} Task execution paused safely with 0 credits charged.`,
        taskId,
        { reasonCode: execBriefId.code }
      );
      return {
        ranWorker: false,
        blocked: true,
        tokensUsed: 0,
        verificationOnlyRecovery: false,
        creditExhausted: false
      };
    }
    const taskBriefRev = execBriefId && execBriefId.ok
      ? execBriefId.briefRevision
      : Math.max(1, Number(task.brief_revision ?? params.project?.brief_revision ?? 1));
    const projectBriefHash = execBriefId && execBriefId.ok && execBriefId.briefHash
      ? execBriefId.briefHash
      : undefined;
    const execReqIds = Array.isArray(task.requirement_ids)
      ? task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    const unreviewedPersistedReport =
      findEligibleUnreviewedReport(dupRepCheck.data, {
        taskId,
        projectId: params.projectId,
        ownerId: params.userId,
        currentAttempt: nextAttempt,
        currentBriefRevision: taskBriefRev,
        currentBriefHash: projectBriefHash,
        requiredRequirementIds: execReqIds,
        reviewedReportIds,
        reviewedAttemptKeys: this.reviewedAttemptKeys
      }) ??
      (currentAttempt >= 1
        ? findEligibleUnreviewedReport(dupRepCheck.data, {
            taskId,
            projectId: params.projectId,
            ownerId: params.userId,
            currentAttempt,
            currentBriefRevision: taskBriefRev,
            currentBriefHash: projectBriefHash,
            requiredRequirementIds: execReqIds,
            reviewedReportIds,
            reviewedAttemptKeys: this.reviewedAttemptKeys
          })
        : null);

    const taskStatus = String(task.status ?? '');
    let priorReviewSummary: string | undefined;
    let priorRequestedCorrections: string[] | undefined;
    if (!unreviewedPersistedReport && nextAttempt > 1) {
      const priorRevRes = await this.rest(
        params.accessToken,
        `/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&order=review_timestamp.desc,id.desc&limit=1`
      ).catch(() => ({ ok: false, data: null }));
      if (!priorRevRes.ok || !Array.isArray(priorRevRes.data)) {
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          `Could not verify prior review corrections for "${String(task.title ?? taskId)}"; paused safely.`,
          taskId,
          { reasonCode: 'CLOUD_EVIDENCE_READ_FAILED' }
        );
        return {
          ranWorker: false,
          blocked: true,
          tokensUsed: 0,
          verificationOnlyRecovery: false,
          creditExhausted: false
        };
      }
      if (priorRevRes.data[0]) {
        const rev = priorRevRes.data[0] as Record<string, unknown>;
        priorReviewSummary = typeof rev.review_summary === 'string' ? rev.review_summary : '';
        priorRequestedCorrections = Array.isArray(rev.requested_corrections)
          ? rev.requested_corrections.map(String)
          : [];
      }
    }

    // Validate complete prompt context AND Windows CreateProcessW budget (with prior review, workspace manifest,
    // CLI path, flags, continuation metadata, and diagnostic overhead) BEFORE claiming or spending a recovery grant.
    if (!unreviewedPersistedReport) {
      const briefSpecForBudget = params.project
        ? this.buildProjectBriefSpec(params.project)
        : task.project_brief_spec && typeof task.project_brief_spec === 'object'
          ? (task.project_brief_spec as ProjectBriefSpec)
          : null;
      await params.adapters.assertAutomaticExecutionAllowed?.('antigravity', params.userId);
      const preClaimBudget = validateWorkerCommandBudgetForTask({
        task,
        briefSpec: briefSpecForBudget,
        workspacePath: params.workspacePath ?? 'local',
        attemptNumber: nextAttempt,
        reviewSummary: priorReviewSummary,
        requestedCorrections: priorRequestedCorrections,
        stepTimeoutMs: params.stepTimeoutMs ?? 600_000,
        antigravityExecutable: process.env.DEVBRIDGE_AGY_PATH,
        conversationId: priorContinuation?.conversationId ?? null,
        changedFilesHint: priorContinuation?.changedFiles,
        partialSummaryHint: priorContinuation?.partialSummary,
        divideRecommended: params.divideRecommended
      });
      const enforceContext = Boolean(briefSpecForBudget);
      if ((enforceContext && !preClaimBudget.contextValid) || !preClaimBudget.ok) {
        const reasonCode = !preClaimBudget.contextValid
          ? 'WORKER_CONTEXT_INCOMPLETE'
          : 'WORKER_COMMAND_LINE_TOO_LONG';
        const reasonMsg = !preClaimBudget.contextValid
          ? `Canonical brief context missing requirement IDs: ${preClaimBudget.missingRequirementIds.join(', ')}`
          : (preClaimBudget.reason ?? 'Worker command line exceeds Windows limit.');
        if (taskStatus === 'READY') {
          await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            Number(task.version ?? 1),
            { status: 'BLOCKED' },
            'READY->BLOCKED(preClaimBudget)'
          ).catch(() => {});
        }
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          reasonMsg,
          taskId,
          {
            reasonCode,
            estimatedCommandLength: preClaimBudget.estimatedLength,
            safeLimit: preClaimBudget.limit,
            missingRequirementIds: preClaimBudget.missingRequirementIds.slice(0, 50)
          }
        );
        return {
          ranWorker: false,
          blocked: true,
          tokensUsed: 0,
          verificationOnlyRecovery: false,
          creditExhausted: false
        };
      }
    }

    let atomicClaimedTask: Record<string, unknown> | null = null;
    if (
      !unreviewedPersistedReport &&
      (nonTimeoutAttempt > this.maxCorrectionAttempts || taskStatus === 'BLOCKED' || taskStatus === 'FAILED')
    ) {
      // Re-validate execution readiness IMMEDIATELY before calling claim_task_with_recovery_grant.
      // If isolation, lifecycle, duration, workspace, wallet, or mandatory checks fail here,
      // the authorized recovery grant stays UNCONSUMED, the task attempt is NOT incremented,
      // and ZERO credits are charged.
      const preClaimIsoCap = probeWindowsIsolationCapability();
      const preClaimBriefSpec =
        params.project?.brief_spec && typeof params.project.brief_spec === 'object'
          ? (params.project.brief_spec as unknown as ProjectBriefSpec)
          : undefined;
      const preClaimUnsupported = detectUnsupportedMandatoryChecks(task, preClaimBriefSpec, {
        osSandboxAvailable: preClaimIsoCap.osSandboxAvailable
      });
      if (preClaimUnsupported.length > 0) {
        const reasonMsg = `Pre-claim readiness failed: ${preClaimUnsupported.length} mandatory requirement(s) cannot be independently verified (${preClaimUnsupported.map((u) => u.requirementId).join(', ')}). Recovery grant was NOT consumed and no credits were charged.`;
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          reasonMsg,
          taskId,
          {
            reasonCode: 'UNSUPPORTED_MANDATORY_CHECK',
            grantConsumed: false,
            unsupportedMandatoryChecks: preClaimUnsupported
          }
        );
        return {
          ranWorker: false,
          blocked: true,
          tokensUsed: 0,
          verificationOnlyRecovery: false,
          creditExhausted: false
        };
      }
      if (params.project) {
        const pStatus = String(params.project.status ?? '').toUpperCase();
        if (pStatus === 'COMPLETED' || pStatus === 'VERIFIED_COMPLETE' || pStatus === 'CANCELLED') {
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            `Pre-claim readiness failed: project is ${pStatus.toLowerCase()}. Recovery grant was NOT consumed.`,
            taskId,
            { reasonCode: `PROJECT_${pStatus}`, grantConsumed: false }
          );
          return {
            ranWorker: false,
            blocked: true,
            tokensUsed: 0,
            verificationOnlyRecovery: false,
            creditExhausted: false
          };
        }
        const remMs = computeRemainingProjectMs(params.project, Date.now());
        if (remMs !== null && remMs <= 0) {
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            'Pre-claim readiness failed: selected project development duration has elapsed. Recovery grant was NOT consumed.',
            taskId,
            { reasonCode: 'PROJECT_TIME_EXHAUSTED', grantConsumed: false }
          );
          return {
            ranWorker: false,
            blocked: true,
            tokensUsed: 0,
            verificationOnlyRecovery: false,
            creditExhausted: false
          };
        }
      }
      // Authoritative pre-claim wallet balance check (never consume a grant when wallet read fails or credits are insufficient)
      const preClaimWallet = await this.readWalletBalance(params.userId, params.accessToken);
      if (!preClaimWallet.ok || preClaimWallet.balance < STAGE_CREDIT_COSTS.development) {
        const walletCode = !preClaimWallet.ok ? 'LEDGER_READ_FAILED' : 'INSUFFICIENT_CREDITS';
        const walletMsg = !preClaimWallet.ok
          ? `Pre-claim readiness failed: could not verify wallet balance (${preClaimWallet.error}). Recovery grant was NOT consumed.`
          : `Pre-claim readiness failed: insufficient DevBridge credits (requires ${STAGE_CREDIT_COSTS.development}, available ${preClaimWallet.balance}). Recovery grant was NOT consumed.`;
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          walletMsg,
          taskId,
          { reasonCode: walletCode, grantConsumed: false, chargedCredits: 0 }
        );
        return {
          ranWorker: false,
          blocked: true,
          tokensUsed: 0,
          verificationOnlyRecovery: false,
          creditExhausted: preClaimWallet.ok
        };
      }

      // READY or Resume alone NEVER grants a new billable attempt beyond the correction limit.
      // Atomically consume the single-use recovery grant AND claim the task inside ONE Postgres
      // transaction (claim_task_with_recovery_grant) so a rejected claim NEVER burns authorization.
      const briefRevision = Math.max(1, Number(task.brief_revision ?? params.project?.brief_revision ?? 1));
      const scopeTargets = extractTaskSchedulingMeta(task).targetFiles;
      const scopeDigest = buildRecoveryScopeDigest({
        projectId: params.projectId,
        taskId,
        briefRevision,
        lastReviewedAttempt: currentAttempt,
        targetFiles: scopeTargets
      });
      const executionId = `orch-recovery-${taskId}-a${nextAttempt}-${Date.now()}`;
      const claimSessionId = `orch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const expectedClaimVersion = Number(task.version ?? 1);
      const atomicRes = await this.rest(
        params.accessToken,
        '/rest/v1/rpc/claim_task_with_recovery_grant',
        {
          method: 'POST',
          body: {
            p_project_id: params.projectId,
            p_task_id: taskId,
            p_expected_version: expectedClaimVersion,
            p_brief_revision: briefRevision,
            p_last_reviewed_attempt: currentAttempt,
            p_authorized_attempt: nextAttempt,
            p_scope_digest: scopeDigest,
            p_execution_id: executionId,
            p_claim_session_id: claimSessionId,
            p_lease_seconds: 900
          }
        }
      ).catch(() => ({ ok: false, status: 500, data: null }));

      const atomicData = atomicRes.data as { task?: Record<string, unknown>; grant?: Record<string, unknown>; message?: string } | null;
      let reconciledLostClaim: Record<string, unknown> | null = null;
      let heldByAnotherLiveSession = false;
      if (!atomicRes.ok || !atomicData || !atomicData.task) {
        // Reconcile a possible lost HTTP response after commit ONLY when exact owner, project, task,
        // session, bumped version, attempt, live lease, AND consumed grant execution ID all match.
        const [chkTaskRes, chkGrantRes] = await Promise.all([
          this.rest(
            params.accessToken,
            `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}`
          ).catch(() => ({ ok: false, data: null })),
          this.rest(
            params.accessToken,
            `/rest/v1/task_recovery_grants?project_id=eq.${encodeURIComponent(params.projectId)}&task_id=eq.${encodeURIComponent(taskId)}`
          ).catch(() => ({ ok: false, data: null }))
        ]);
        if (chkTaskRes.ok && Array.isArray(chkTaskRes.data) && chkGrantRes.ok && Array.isArray(chkGrantRes.data)) {
          const tRow = (chkTaskRes.data as Array<Record<string, unknown>>).find(
            (r) => String(r.id ?? '') === taskId && String(r.project_id ?? '') === params.projectId
          );
          const gRow = (chkGrantRes.data as Array<Record<string, unknown>>).find(
            (g) => String(g.consumed_by_execution_id ?? '') === executionId
          );
          const leaseMs = tRow?.claim_expiry ? Date.parse(String(tRow.claim_expiry)) : NaN;
          if (
            tRow &&
            gRow &&
            String(tRow.owner_id ?? '') === params.userId &&
            String(tRow.status ?? '') === 'CLAIMED' &&
            String(tRow.claim_owner ?? '') === 'antigravity' &&
            String(tRow.claim_session_id ?? '') === claimSessionId &&
            Number(tRow.version ?? 0) > expectedClaimVersion &&
            Number(tRow.attempt_number ?? 0) === currentAttempt &&
            Number.isFinite(leaseMs) &&
            leaseMs > Date.now() &&
            String(gRow.owner_id ?? '') === params.userId &&
            String(gRow.project_id ?? '') === params.projectId &&
            String(gRow.task_id ?? '') === taskId &&
            String(gRow.status ?? '') === 'CONSUMED' &&
            Number(gRow.brief_revision ?? 0) === briefRevision &&
            Number(gRow.last_reviewed_attempt ?? -1) === currentAttempt &&
            Number(gRow.authorized_attempt ?? 0) === nextAttempt &&
            Number(gRow.approved_task_version ?? -1) === expectedClaimVersion &&
            String(gRow.scope_digest ?? '') === scopeDigest
          ) {
            reconciledLostClaim = tRow;
          } else if (
            tRow &&
            (['WAITING_FOR_REVIEW', 'COMPLETED'].includes(String(tRow.status ?? '')) ||
              (['CLAIMED', 'IN_PROGRESS', 'TESTING'].includes(String(tRow.status ?? '')) &&
                Number.isFinite(leaseMs) &&
                leaseMs > Date.now()))
          ) {
            // Another worker holds a live lease or already advanced the task; do NOT adopt or pause it.
            heldByAnotherLiveSession = true;
          }
        }
      }

      if (reconciledLostClaim) {
        atomicClaimedTask = reconciledLostClaim;
      } else if (heldByAnotherLiveSession) {
        return {
          ranWorker: false,
          blocked: false,
          tokensUsed: 0,
          verificationOnlyRecovery: false,
          creditExhausted: false
        };
      } else if (!atomicRes.ok || !atomicData || !atomicData.task) {
        const affectedRequirements = Array.isArray(task.requirement_ids)
          ? task.requirement_ids.map(String).filter(Boolean)
          : [];
        const expectedPaths = Array.isArray(task.target_files)
          ? task.target_files.map(String).filter(Boolean)
          : [];
        const rpcReason = String(atomicData?.message ?? '');
        const isMissingMigration = atomicRes.status === 404 || /does not exist|not found in the schema/i.test(rpcReason);
        const blockReason = isMissingMigration
          ? `Task "${String(task.title ?? taskId)}" requires the Phase 5 recovery grant migration before authorizing another attempt.`
          : `Task "${String(task.title ?? taskId)}" reached the correction limit (${this.maxCorrectionAttempts}) and was paused for review.`;
        if (taskStatus === 'READY') {
          await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            expectedClaimVersion,
            { status: 'BLOCKED' },
            'READY->BLOCKED(maxAttempts)'
          );
        }
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          blockReason,
          taskId,
          {
            reasonCode: isMissingMigration ? 'RECOVERY_MIGRATION_REQUIRED' : 'MAX_CORRECTION_ATTEMPTS_REACHED',
            maxCorrectionAttempts: this.maxCorrectionAttempts,
            affectedRequirements: affectedRequirements.slice(0, 50),
            expectedPaths: expectedPaths.slice(0, 30),
            rpcError: rpcReason.slice(0, 240) || undefined,
            recommendedAction: isMissingMigration
              ? 'Apply migration 20261219150000_phase5_task_recovery_grant.sql before authorizing recovery.'
              : 'Run recovery preflight, reconcile target_files if needed, and authorize exactly one recovery attempt before resuming.'
          }
        );
        return {
          ranWorker: false,
          blocked: true,
          tokensUsed: 0,
          verificationOnlyRecovery: false,
          creditExhausted: false
        };
      } else {
        atomicClaimedTask = atomicData.task;
      }
    }
    if (unreviewedPersistedReport) {
      const recoveredAttempt = Math.max(1, Number(unreviewedPersistedReport.attempt_number ?? nextAttempt));
      const claimDup = await params.sync.claimTask(
        taskId,
        Number(task.version ?? 1),
        `orch-dup-${Date.now()}`
      );
      if (claimDup.ok) {
        let dv = Number(claimDup.task.version ?? 2);
        const ip = await this.patchTaskChecked(
          params.accessToken,
          params.userId,
          taskId,
          dv,
          { status: 'IN_PROGRESS', attempt_number: recoveredAttempt },
          'dup CLA->IP'
        );
        dv = Number(ip.version ?? dv + 1);
        const ts = await this.patchTaskChecked(
          params.accessToken,
          params.userId,
          taskId,
          dv,
          { status: 'TESTING' },
          'dup IP->TEST'
        );
        dv = Number(ts.version ?? dv + 1);
        await this.patchTaskChecked(
          params.accessToken,
          params.userId,
          taskId,
          dv,
          { status: 'WAITING_FOR_REVIEW', claim_owner: null, claim_session_id: null, claim_expiry: null },
          'dup TEST->WFR'
        );
      }
      const isVerOnly =
        Array.isArray(unreviewedPersistedReport.modified_files) &&
        unreviewedPersistedReport.modified_files.length === 0 &&
        /^Verification-only recovery passed/i.test(
          String(unreviewedPersistedReport.implementation_summary ?? '')
        );
      let dupCreditExhausted = false;
      if (!isVerOnly) {
        const recDebit = await this.chargeStageCredits({
          accessToken: params.accessToken,
          userId: params.userId,
          projectId: params.projectId,
          taskId,
          creditsUsed: 1500,
          idempotencyKey: `debit:work:${taskId}:${recoveredAttempt}`,
          source: 'antigravity_run',
          providerName: 'antigravity_ide',
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          debitCreditsFn: params.debitCreditsFn
        });
        dupCreditExhausted = !recDebit.ok;
      }
      return {
        ranWorker: false,
        blocked: false,
        tokensUsed: 0,
        verificationOnlyRecovery: false,
        creditExhausted: dupCreditExhausted
      };
    }

    params.emitProgress({
      taskId,
      phase: 'claiming',
      message: `Claiming "${String(task.title ?? taskId)}" (attempt ${nextAttempt})...`
    });
    const claim = atomicClaimedTask
      ? { ok: true as const, task: atomicClaimedTask }
      : await params.sync.claimTask(
          taskId,
          Number(task.version ?? 1),
          `orch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
        );
    if (!claim.ok) {
      return {
        ranWorker: false,
        blocked: false,
        tokensUsed: 0,
        verificationOnlyRecovery: false,
        creditExhausted: false
      };
    }

    this.setTaskActive(params.lockKey, taskId, true);
    let curVer = Number(claim.task.version ?? 2);
    const claimSessionId = String(claim.task.claim_session_id ?? '').trim() || null;
    const leaseOpts = { expectedClaimSessionId: claimSessionId, normalizeOwnershipLoss: true };
    const inProgressRow = await this.patchTaskChecked(
      params.accessToken,
      params.userId,
      taskId,
      curVer,
      { status: 'IN_PROGRESS', attempt_number: nextAttempt },
      'CLAIMED->IN_PROGRESS',
      leaseOpts
    );
    curVer = Number(inProgressRow.version ?? curVer + 1);

    // On retry attempts, inject compact prior review corrections so the worker fixes exact defects immediately
    const taskForWorker: Record<string, unknown> = {
      ...inProgressRow,
      ...(params.project ? { project_brief_spec: this.buildProjectBriefSpec(params.project) } : {})
    };
    if (nextAttempt > 1) {
      if (priorReviewSummary !== undefined || priorRequestedCorrections !== undefined) {
        taskForWorker.latest_review_summary = priorReviewSummary ?? '';
        taskForWorker.requested_corrections = priorRequestedCorrections ?? [];
      } else {
        const priorRevRes = await this.rest(
          params.accessToken,
          `/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&order=review_timestamp.desc,id.desc&limit=1`
        ).catch(() => ({ ok: false, data: [] }));
        if (priorRevRes.ok && Array.isArray(priorRevRes.data) && priorRevRes.data[0]) {
          const rev = priorRevRes.data[0] as Record<string, unknown>;
          taskForWorker.latest_review_summary = rev.review_summary ?? '';
          taskForWorker.requested_corrections = Array.isArray(rev.requested_corrections)
            ? rev.requested_corrections
            : [];
        }
      }
    }

    let leaseQueue: Promise<void> = Promise.resolve();
    let leaseRenewError: Error | null = null;
    const leaseRenewTimer = setInterval(() => {
      leaseQueue = leaseQueue
        .then(async () => {
          if (leaseRenewError) return;
          const newExpiry = new Date(Date.now() + 15 * 60 * 1000).toISOString();
          const renewed = await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            { claim_expiry: newExpiry },
            'renew_lease',
            leaseOpts
          );
          curVer = Number(renewed.version ?? curVer + 1);
        })
        .catch((err) => {
          leaseRenewError =
            err instanceof Error
              ? new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `Lease renewal rejected: ${err.message}`)
              : new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `Lease renewal rejected: ${String(err)}`);
        });
    }, 60_000);
    leaseRenewTimer.unref?.();

    const initialBriefIdentity = params.project
      ? resolveAuthoritativeBriefIdentity({
          project: params.project,
          task: inProgressRow,
          expectedProjectId: params.projectId,
          expectedOwnerId: params.userId,
          requireHash: false
        })
      : null;
    const initialWorkspaceResolved = params.workspacePath ? path.resolve(params.workspacePath) : '';

    // Per-execution authoritative promotion guard synchronized with pending lease renewals.
    // Re-reads live project, task, lease, brief, cancellation, budget, and workspace state
    // immediately before any promoted file write occurs.
    const authorizeProposalPromote = async (): Promise<{ ok: boolean; code?: string; reason?: string }> => {
      await leaseQueue;
      if (leaseRenewError) {
        return { ok: false, code: 'LEASE_OWNERSHIP_LOST', reason: leaseRenewError.message };
      }
      if (!this.getActiveTaskIds(params.userId, params.projectId).includes(taskId)) {
        return { ok: false, code: 'EXECUTION_CANCELLED', reason: 'Task execution is no longer active.' };
      }
      if (params.workspaceApproved !== true) {
        return { ok: false, code: 'WORKSPACE_APPROVAL_REQUIRED', reason: 'Workspace approval is no longer active.' };
      }

      let freshProj: Record<string, unknown> | null = null;
      let freshTaskRes: { ok: boolean; status: number; data: unknown };
      try {
        freshProj = await this.getProject(params.userId, params.projectId, params.accessToken);
        freshTaskRes = await this.rest(
          params.accessToken,
          `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&limit=1`
        );
      } catch (err) {
        return {
          ok: false,
          code: 'PROMOTION_GUARD_READ_ERROR',
          reason: `Failed to verify authoritative execution state: ${err instanceof Error ? err.message : String(err)}`
        };
      }

      if (!freshProj) {
        return { ok: false, code: 'PROJECT_NOT_FOUND', reason: 'Project row missing or inaccessible during promotion guard.' };
      }
      if (String(freshProj.owner_id ?? '') !== params.userId) {
        return { ok: false, code: 'OWNER_MISMATCH', reason: 'Project owner mismatch during promotion guard.' };
      }
      if (String(freshProj.status ?? '') !== 'RUNNING') {
        return {
          ok: false,
          code: 'PROJECT_NOT_RUNNING',
          reason: `Project status is "${String(freshProj.status ?? '')}" instead of RUNNING.`
        };
      }
      const remainingBudget = computeRemainingProjectMs(freshProj);
      if (remainingBudget !== null && remainingBudget <= 0) {
        return { ok: false, code: 'PROJECT_TIME_EXHAUSTED', reason: 'Project execution budget is exhausted.' };
      }
      if (initialWorkspaceResolved && freshProj.workspace_path) {
        const currentWs = path.resolve(String(freshProj.workspace_path));
        if (currentWs.toLowerCase() !== initialWorkspaceResolved.toLowerCase()) {
          return { ok: false, code: 'WORKSPACE_MISMATCH', reason: 'Project workspace changed during execution.' };
        }
      }

      const freshTask =
        freshTaskRes.ok && Array.isArray(freshTaskRes.data) && freshTaskRes.data[0]
          ? (freshTaskRes.data[0] as Record<string, unknown>)
          : null;
      if (!freshTask) {
        return { ok: false, code: 'TASK_NOT_FOUND', reason: 'Task row missing or inaccessible during promotion guard.' };
      }
      if (initialBriefIdentity?.ok) {
        const freshBrief = resolveAuthoritativeBriefIdentity({
          project: freshProj,
          task: freshTask,
          expectedProjectId: params.projectId,
          expectedOwnerId: params.userId,
          requireHash: Boolean(initialBriefIdentity.briefHash)
        });
        if (!freshBrief.ok) {
          return { ok: false, code: 'STALE_BRIEF_IDENTITY', reason: freshBrief.message };
        }
        if (freshBrief.briefRevision !== initialBriefIdentity.briefRevision) {
          return { ok: false, code: 'STALE_BRIEF_REVISION', reason: 'Project brief revision changed during execution.' };
        }
        if (initialBriefIdentity.briefHash && freshBrief.briefHash !== initialBriefIdentity.briefHash) {
          return { ok: false, code: 'STALE_BRIEF_HASH', reason: 'Project brief hash changed during execution.' };
        }
      }
      if (String(freshTask.owner_id ?? '') !== params.userId || String(freshTask.project_id ?? '') !== params.projectId) {
        return { ok: false, code: 'TASK_IDENTITY_MISMATCH', reason: 'Task ownership/project mismatch during promotion guard.' };
      }
      if (String(freshTask.status ?? '') !== 'IN_PROGRESS') {
        return {
          ok: false,
          code: 'TASK_NOT_IN_PROGRESS',
          reason: `Task status is "${String(freshTask.status ?? '')}" instead of IN_PROGRESS.`
        };
      }
      if (claimSessionId && String(freshTask.claim_session_id ?? '').trim() !== claimSessionId) {
        return { ok: false, code: 'LEASE_OWNERSHIP_LOST', reason: 'Task claim session ID changed during execution.' };
      }
      if (freshTask.claim_expiry) {
        const expMs = Date.parse(String(freshTask.claim_expiry));
        if (Number.isFinite(expMs) && expMs <= Date.now()) {
          return { ok: false, code: 'LEASE_EXPIRED', reason: 'Task execution lease expired before promotion.' };
        }
      }
      if (Number(freshTask.attempt_number ?? 0) !== nextAttempt) {
        return { ok: false, code: 'STALE_ATTEMPT', reason: 'Task attempt number changed during execution.' };
      }
      if (Number(freshTask.version ?? 0) !== curVer) {
        return { ok: false, code: 'STALE_TASK_VERSION', reason: 'Task version changed outside this worker lease.' };
      }
      if (
        initialBriefIdentity?.ok &&
        freshTask.brief_revision !== undefined &&
        freshTask.brief_revision !== null &&
        Number(freshTask.brief_revision) !== initialBriefIdentity.briefRevision
      ) {
        return { ok: false, code: 'STALE_BRIEF_REVISION', reason: 'Task brief revision changed during execution.' };
      }

      return { ok: true };
    };

    params.emitProgress({
      taskId,
      phase: 'starting',
      message: `Starting Antigravity AI for "${String(task.title ?? taskId)}" (attempt ${nextAttempt})...`
    });
    let workOut: WorkerExecutionOutput;
    try {
      workOut = await params.adapters.runWorker({
        userId: params.userId,
        projectId: params.projectId,
        task: taskForWorker,
        briefSpec: params.project ? this.buildProjectBriefSpec(params.project) : undefined,
        workspacePath: params.workspacePath,
        attemptNumber: nextAttempt,
        workspaceApproved: params.workspaceApproved,
        stepTimeoutMs: params.stepTimeoutMs,
        remainingProjectMs: params.remainingProjectMs,
        conversationId: priorContinuation?.conversationId ?? null,
        changedFilesHint: priorContinuation?.changedFiles,
        partialSummaryHint: priorContinuation?.partialSummary,
        divideRecommended: params.divideRecommended,
        onProcessSpawned: params.onProcessSpawned,
        onProgress: params.onProgress,
        onBeforePromote: authorizeProposalPromote
      });
    } catch (err) {
      clearInterval(leaseRenewTimer);
      await leaseQueue;
      if (leaseRenewError) {
        throw leaseRenewError;
      }
      this.setTaskActive(params.lockKey, taskId, false);
      if (err instanceof DevBridgeDomainError && err.code === 'LEASE_OWNERSHIP_LOST') {
        throw err;
      }

      if (err instanceof WorkerPartialTimeoutError) {
        const diag = err.diagnostics;
        const freshProject = await this.getProject(
          params.userId,
          params.projectId,
          params.accessToken
        ).catch(() => null);
        const remainingAfterMs = freshProject ? computeRemainingProjectMs(freshProject) : null;
        const nextContCount = contCount + 1;
        const mergedFiles = Array.from(
          new Set([...(priorContinuation?.changedFiles ?? []), ...diag.changedFiles])
        );
        const canContinueSafely =
          nextContCount <= this.maxTimeoutContinuations &&
          (remainingAfterMs === null || remainingAfterMs >= 15_000) &&
          (mergedFiles.length > 0 || Boolean(diag.conversationId) || Boolean(diag.partialSummary));

        await this.rest(params.accessToken, '/rest/v1/communication_events', {
          method: 'POST',
          body: {
            project_id: params.projectId,
            owner_id: params.userId,
            task_id: taskId,
            event_type: 'WORKER_PARTIAL_TIMEOUT',
            actor_role: 'system',
            summary: `${err.message} (preserved ${mergedFiles.length} file(s), remaining=${remainingAfterMs !== null ? `${Math.round(remainingAfterMs / 1000)}s` : 'uncapped'})`.slice(0, 500),
            metadata: {
              taskId,
              conversationId: diag.conversationId,
              conversationSupportedForResume: diag.conversationSupportedForResume,
              changedFiles: mergedFiles,
              elapsedMs: diag.elapsedMs,
              remainingProjectMs: remainingAfterMs,
              continuationAttempt: nextContCount,
              willContinue: canContinueSafely
            }
          }
        }).catch(() => {});

        if (canContinueSafely) {
          this.partialContinuations.set(contKey, {
            count: nextContCount,
            conversationId: diag.conversationSupportedForResume ? diag.conversationId : null,
            changedFiles: mergedFiles,
            partialSummary: diag.partialSummary
          });
          const blockedCheckpoint = await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            {
              status: 'BLOCKED',
              claim_owner: null,
              claim_session_id: null,
              claim_expiry: null
            },
            'IN_PROGRESS->BLOCKED(partial-timeout-checkpoint)',
            leaseOpts
          );
          curVer = Number(blockedCheckpoint.version ?? curVer + 1);
          await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            { status: 'READY' },
            'BLOCKED->READY(resumable-continuation)',
            { normalizeOwnershipLoss: true }
          );
          params.emitProgress({
            taskId,
            phase: 'running',
            message: `Turn timed out with partial progress (${mergedFiles.length} file(s) preserved); resuming next slice...`
          });
          return {
            ranWorker: true,
            blocked: false,
            partialTimedOut: true,
            tokensUsed: diag.inputTokens + diag.outputTokens,
            verificationOnlyRecovery: false,
            creditExhausted: false
          };
        }

        const budgetExpiredAfterTimeout = remainingAfterMs !== null && remainingAfterMs < 15_000;
        if (budgetExpiredAfterTimeout || mergedFiles.length > 0 || diag.conversationId) {
          await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            {
              status: 'BLOCKED',
              claim_owner: null,
              claim_session_id: null,
              claim_expiry: null
            },
            'IN_PROGRESS->BLOCKED(timeout-paused-preserving-files)',
            leaseOpts
          );
          const pauseReason = budgetExpiredAfterTimeout
            ? `User-selected development time budget exhausted after ${Math.round(diag.elapsedMs / 1000)}s; preserved ${mergedFiles.length} file(s).`
            : err.message;
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            pauseReason,
            taskId
          );
          params.emitProgress({ taskId, phase: 'paused', message: pauseReason });
          return {
            ranWorker: true,
            blocked: true,
            partialTimedOut: true,
            budgetExpired: budgetExpiredAfterTimeout,
            tokensUsed: diag.inputTokens + diag.outputTokens,
            verificationOnlyRecovery: false,
            creditExhausted: false
          };
        }
      }

      if (
        params.isConnectionAborted?.() ||
        (err instanceof DevBridgeDomainError &&
          (err.code === 'PROVIDER_NOT_READY' || err.code === 'ANTIGRAVITY_CLI_UNAVAILABLE'))
      ) {
        const abortInfo: ConnectionCheckOutcome = params.connectionAbortMessage?.() ?? {
          ok: false,
          code: err instanceof DevBridgeDomainError ? err.code : 'PROVIDER_NOT_READY',
          message: err instanceof Error ? err.message : String(err)
        };
        const repCheck = await this.rest(
          params.accessToken,
          `/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(params.projectId)}&attempt_number=eq.${nextAttempt}&limit=1`
        ).catch(() => ({ ok: false, data: [] }));
        const hasAttemptReport = Array.isArray(repCheck.data) && repCheck.data.length > 0;
        if (hasAttemptReport) {
          const tsRow = await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            { status: 'TESTING' },
            'disconnect IN_PROGRESS->TESTING(report-preserved)',
            leaseOpts
          );
          curVer = Number(tsRow.version ?? curVer + 1);
          await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            {
              status: 'WAITING_FOR_REVIEW',
              claim_owner: null,
              claim_session_id: null,
              claim_expiry: null
            },
            'disconnect TESTING->WAITING_FOR_REVIEW',
            leaseOpts
          );
        } else {
          const blkRow = await this.patchTaskChecked(
            params.accessToken,
            params.userId,
            taskId,
            curVer,
            {
              status: 'BLOCKED',
              claim_owner: null,
              claim_session_id: null,
              claim_expiry: null
            },
            'disconnect IN_PROGRESS->BLOCKED',
            leaseOpts
          );
          curVer = Number(blkRow.version ?? curVer + 1);
          if (nonTimeoutAttempt <= this.maxCorrectionAttempts) {
            await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              taskId,
              curVer,
              { status: 'READY' },
              'disconnect BLOCKED->READY(checkpoint-preserved)',
              { normalizeOwnershipLoss: true }
            );
          }
        }
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          abortInfo.message,
          taskId
        );
        params.emitProgress({ taskId, phase: 'paused', message: abortInfo.message });
        return {
          ranWorker: false,
          blocked: false,
          connectionPaused: abortInfo,
          tokensUsed: 0,
          verificationOnlyRecovery: false,
          creditExhausted: false
        };
      }

      const errMsg = err instanceof Error ? err.message : String(err);
      params.emitProgress({ taskId, phase: 'failed', message: errMsg });
      if (this.autoRetryOnFailure && nonTimeoutAttempt < this.maxCorrectionAttempts) {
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
          'IN_PROGRESS->FAILED',
          leaseOpts
        );
        curVer = Number(failedRow.version ?? curVer + 1);
        await this.patchTaskChecked(
          params.accessToken,
          params.userId,
          taskId,
          curVer,
          { status: 'READY' },
          'FAILED->READY',
          { normalizeOwnershipLoss: true }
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
          'IN_PROGRESS->FAILED(no-auto-retry)',
          leaseOpts
        );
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
      this.setTaskActive(params.lockKey, taskId, false);
    }

    this.partialContinuations.delete(contKey);

    const tokensUsed =
      Number(workOut.providerInputTokens ?? 0) + Number(workOut.providerOutputTokens ?? 0);
    const verificationOnlyRecovery =
      Array.isArray(workOut.modifiedFiles) &&
      workOut.modifiedFiles.length === 0 &&
      tokensUsed === 0 &&
      workOut.passedTests > 0;

    await leaseQueue;
    if (leaseRenewError) {
      throw leaseRenewError;
    }
    // Confirm lease ownership BEFORE submitting any report or debiting credits
    const testingRow = await this.patchTaskChecked(
      params.accessToken,
      params.userId,
      taskId,
      curVer,
      { status: 'TESTING' },
      'IN_PROGRESS->TESTING',
      leaseOpts
    );
    curVer = Number(testingRow.version ?? curVer + 1);

    const computedFingerprint =
      workOut.sourceFingerprint ??
      (params.workspacePath ? computeWorkspaceSourceFingerprint(params.workspacePath) : undefined);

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
          ...(workOut.evidence !== undefined ? { evidence: workOut.evidence } : {}),
          ...(workOut.verificationRunId !== undefined ? { verification_run_id: workOut.verificationRunId } : {}),
          ...(computedFingerprint !== undefined ? { source_fingerprint: computedFingerprint } : {}),
          idempotency_key: `rep:${taskId}:${nextAttempt}:${workOut.reportKey}`
        }
      },
      'upsert_report'
    );

    const targetTaskStatus =
      workOut.completionStatus === 'READY_FOR_REVIEW' ? 'WAITING_FOR_REVIEW' : workOut.completionStatus;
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
      `TESTING->${targetTaskStatus}`,
      leaseOpts
    );

    const creditRes = await this.chargeStageCredits({
      accessToken: params.accessToken,
      userId: params.userId,
      projectId: params.projectId,
      taskId,
      creditsUsed: workOut.creditsUsed,
      idempotencyKey: `debit:work:${taskId}:${nextAttempt}`,
      source: 'antigravity_run',
      providerName: 'antigravity_ide',
      inputTokens: workOut.providerInputTokens,
      cachedTokens: workOut.providerCachedTokens,
      outputTokens: workOut.providerOutputTokens,
      debitCreditsFn: params.debitCreditsFn
    });

    return {
      ranWorker: true,
      blocked: targetTaskStatus === 'BLOCKED' || targetTaskStatus === 'FAILED',
      tokensUsed,
      verificationOnlyRecovery,
      creditExhausted: !creditRes.ok
    };
  }

  private async evaluateAndFinalizeProject(params: {
    accessToken: string;
    userId: string;
    projectId: string;
    workspacePath?: string;
    knownProject?: Record<string, unknown> | null;
    knownTasks?: Array<Record<string, unknown>> | null;
    emitProgress: (event: Omit<WorkerProgressEvent, 'projectId'>) => void;
  }): Promise<{
    deliveryReport: FinalDeliveryReportSummary | null;
    verificationSummary?: ProjectVerificationSummary;
  }> {
    const tasks =
      params.knownTasks ??
      (await (async () => {
        const res = await this.rest(
          params.accessToken,
          `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&order=created_at.asc`
        );
        if (!res.ok || !Array.isArray(res.data)) {
          throw new DevBridgeDomainError(
            'CLOUD_READ_FAILED',
            `Could not read tasks for completion evaluation (HTTP ${res.status}).`
          );
        }
        return res.data as Array<Record<string, unknown>>;
      })());
    if (tasks.length === 0 || !tasks.every((t) => String(t.status ?? '') === 'COMPLETED')) {
      return { deliveryReport: null };
    }
    const project =
      params.knownProject ??
      (await this.getProject(params.userId, params.projectId, params.accessToken).catch(() => null));
    if (!project) return { deliveryReport: null };

    const [repRes, revRes] = await Promise.all([
      this.rest(
        params.accessToken,
        `/rest/v1/reports?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&order=submitted_at.desc`
      ).catch(() => ({ ok: false, data: null })),
      this.rest(
        params.accessToken,
        `/rest/v1/reviews?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&order=review_timestamp.desc,id.desc`
      ).catch(() => ({ ok: false, data: null }))
    ]);
    if (!repRes.ok || !Array.isArray(repRes.data) || !revRes.ok || !Array.isArray(revRes.data)) {
      throw new DevBridgeDomainError(
        'CLOUD_READ_FAILED',
        'Could not read reports or reviews during completion evaluation.'
      );
    }
    const reports = repRes.data as Record<string, unknown>[];
    const reviews = revRes.data as Record<string, unknown>[];

    const briefObj = project.brief_spec as Record<string, unknown> | undefined;
    const isPhase5Verification =
      Boolean(briefObj && Number(briefObj.version ?? 1) >= 2) ||
      tasks.some((t) => Array.isArray(t.requirement_ids) && (t.requirement_ids as unknown[]).length > 0) ||
      reports.some(
        (r) =>
          Boolean(
            r.evidence &&
              Array.isArray((r.evidence as any).requirementChecks) &&
              (r.evidence as any).requirementChecks.length > 0
          )
      );

    if (!isPhase5Verification) {
      await this.mustRest(
        params.accessToken,
        `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
        { method: 'PATCH', body: { status: 'COMPLETED' } },
        'complete_project'
      );
      const deliveryReport = await this.buildAndPersistDeliveryReport({
        accessToken: params.accessToken,
        userId: params.userId,
        projectId: params.projectId,
        project,
        allTasks: tasks,
        knownReports: reports,
        knownReviews: reviews
      });
      params.emitProgress({
        phase: 'completed',
        message: `Project verified and completed (${deliveryReport.completedTasks}/${deliveryReport.totalTasks} tasks).`
      });
      return { deliveryReport };
    }

    const brief = this.buildProjectBriefSpec(project);
    const deliveryReportId = `deliv-${params.projectId}-r${brief.revision}`;
    const verificationSummary = evaluateProjectVerification({
      brief,
      tasks,
      reports,
      reviews,
      workspaceDir: params.workspacePath,
      deliveryReportId
    });

    if (!verificationSummary.canMarkCompleted) {
      await this.rest(
        params.accessToken,
        `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
        {
          method: 'PATCH',
          body: {
            verification_summary: verificationSummary
          }
        }
      ).catch(() => {});
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        verificationSummary.userMessage,
        null
      );
      params.emitProgress({
        phase: 'paused',
        message: verificationSummary.userMessage
      });
      return { deliveryReport: null, verificationSummary };
    }

    // Build delivery payload without emitting first, then execute atomic PostgreSQL transaction.
    // v2 requires transactional completion in production; ambiguous failures reconcile against committed DB state.
    let deliveryReport = await this.buildAndPersistDeliveryReport({
      accessToken: params.accessToken,
      userId: params.userId,
      projectId: params.projectId,
      project,
      allTasks: tasks,
      knownReports: reports,
      knownReviews: reviews,
      verificationSummary,
      deliveryReportId,
      emitEvent: false
    });

    const txRes = await this.rest(
      params.accessToken,
      '/rest/v1/rpc/finalize_project_verified_tx',
      {
        method: 'POST',
        body: {
          p_project_id: params.projectId,
          p_delivery_report: deliveryReport
        }
      }
    ).catch((err) => ({
      ok: false,
      status: 0,
      data: { message: err instanceof Error ? err.message : String(err) }
    }));

    const mergeServerDeliverySummary = (rowOrMeta: Record<string, unknown> | null | undefined) => {
      if (!rowOrMeta || typeof rowOrMeta !== 'object') return;
      const targetReport = deliveryReport as unknown as Record<string, unknown>;
      const meta =
        rowOrMeta.delivery_report && typeof rowOrMeta.delivery_report === 'object'
          ? (rowOrMeta.delivery_report as Record<string, unknown>)
          : rowOrMeta;
      if (typeof meta.passedTests === 'number') {
        deliveryReport.passedTests = meta.passedTests;
      }
      if (typeof meta.failedTests === 'number') deliveryReport.failedTests = meta.failedTests;
      if (typeof meta.uniqueFinalTests === 'number' || meta.uniqueFinalTests === null) {
        targetReport.uniqueFinalTests = meta.uniqueFinalTests;
      }
      if (typeof meta.testIdentitiesKnown === 'boolean') {
        targetReport.testIdentitiesKnown = meta.testIdentitiesKnown;
      }
      const rowPassed = rowOrMeta.passed_tests ?? rowOrMeta.passedTests;
      const rowFailed = rowOrMeta.failed_tests ?? rowOrMeta.failedTests;
      const rowUnique = rowOrMeta.unique_final_tests ?? rowOrMeta.uniqueFinalTests;
      if (typeof rowPassed === 'number') deliveryReport.passedTests = rowPassed;
      if (typeof rowFailed === 'number') deliveryReport.failedTests = rowFailed;
      if (typeof rowUnique === 'number') targetReport.uniqueFinalTests = rowUnique;
    };

    const txErrMsg =
      txRes.data && typeof txRes.data === 'object' && 'message' in txRes.data
        ? String((txRes.data as { message: unknown }).message)
        : '';
    const rpcMissing =
      !txRes.ok &&
      (txRes.status === 404 || /PGRST202|Could not find the function|finalize_project_verified_tx/i.test(txErrMsg));

    if (txRes.ok) {
      const firstRow = Array.isArray(txRes.data)
        ? (txRes.data[0] as Record<string, unknown> | undefined)
        : (txRes.data as Record<string, unknown> | null);
      mergeServerDeliverySummary(firstRow);
    } else {
      // Reconcile ambiguous network/timeout/retry: check if server already committed atomically.
      const [projCheckRes, eventCheckRes] = await Promise.all([
        this.rest(
          params.accessToken,
          `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&select=id,status,brief_revision,verification_summary`
        ).catch(() => ({ ok: false, status: 0, data: null })),
        this.rest(
          params.accessToken,
          `/rest/v1/communication_events?project_id=eq.${encodeURIComponent(params.projectId)}&event_type=eq.FINAL_DELIVERY_REPORT&order=created_at.desc&limit=3`
        ).catch(() => ({ ok: false, status: 0, data: null }))
      ]);
      const projRow =
        projCheckRes.ok && Array.isArray(projCheckRes.data) ? (projCheckRes.data[0] as Record<string, unknown> | undefined) : undefined;
      const eventRows =
        eventCheckRes.ok && Array.isArray(eventCheckRes.data) ? (eventCheckRes.data as Array<Record<string, unknown>>) : [];
      const matchingEvent = eventRows.find((ev) => {
        const meta = ev.metadata && typeof ev.metadata === 'object' ? (ev.metadata as Record<string, unknown>) : null;
        return (
          meta &&
          (meta.deliveryReportId === deliveryReportId || Number(meta.briefRevision ?? 0) === brief.revision)
        );
      });

      if (String(projRow?.status ?? '') === 'COMPLETED' && matchingEvent) {
        mergeServerDeliverySummary(
          matchingEvent.metadata && typeof matchingEvent.metadata === 'object'
            ? (matchingEvent.metadata as Record<string, unknown>)
            : null
        );
        params.emitProgress({
          phase: 'completed',
          message: `Project verified and completed (${verificationSummary.verifiedMandatory}/${verificationSummary.totalMandatory} mandatory requirements verified).`
        });
        return { deliveryReport, verificationSummary };
      }

      if (rpcMissing) {
        if (!this.allowNonTransactionalCompletionFallback) {
          throw new DevBridgeDomainError(
            'PHASE5_MIGRATION_REQUIRED',
            'Transactional completion RPC finalize_project_verified_tx is unavailable. Apply the Phase 5 database migration before completing projects.'
          );
        }
        // Explicit test-double opt-in only: persist FINAL_DELIVERY_REPORT first (must succeed),
        // then transition project to COMPLETED, never emitting success before commit.
        await this.mustRest(
          params.accessToken,
          '/rest/v1/communication_events',
          {
            method: 'POST',
            body: {
              project_id: params.projectId,
              owner_id: params.userId,
              task_id: null,
              event_type: 'FINAL_DELIVERY_REPORT',
              actor_role: 'system',
              summary: `Project "${deliveryReport.projectName}" verified and completed (${deliveryReport.completedTasks}/${deliveryReport.totalTasks} tasks, ${deliveryReport.passedTests} verified tests).`,
              metadata: deliveryReport
            }
          },
          'persist_final_delivery_report'
        );
        await this.mustRest(
          params.accessToken,
          `/rest/v1/projects?id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}`,
          {
            method: 'PATCH',
            body: {
              status: 'COMPLETED',
              verification_summary: verificationSummary
            }
          },
          'complete_project'
        );
      } else {
        throw new DevBridgeDomainError(
          'COMPLETION_TRANSACTION_FAILED',
          `Project completion transaction failed: ${txErrMsg || `HTTP ${txRes.status}`}`
        );
      }
    }
    params.emitProgress({
      phase: 'completed',
      message: `Project verified and completed (${verificationSummary.verifiedMandatory}/${verificationSummary.totalMandatory} mandatory requirements verified).`
    });
    return { deliveryReport, verificationSummary };
  }

  private async tryFinalizeCompletedProject(params: {
    accessToken: string;
    userId: string;
    projectId: string;
    workspacePath?: string;
    knownProject?: Record<string, unknown> | null;
    knownTasks?: Array<Record<string, unknown>> | null;
    emitProgress: (event: Omit<WorkerProgressEvent, 'projectId'>) => void;
  }): Promise<FinalDeliveryReportSummary | null> {
    const out = await this.evaluateAndFinalizeProject(params);
    return out.deliveryReport;
  }

  public async runProjectCycle(params: {
    userId: string;
    accessToken: string;
    projectId: string;
    project?: Record<string, unknown> | null;
    workspacePath: string;
    workspaceApproved?: boolean;
    adapters: EngineAdapters;
    maxIterations?: number;
    maxAiCallsPerCycle?: number;
    maxTokensPerCycle?: number;
    maxParallelWorkers?: number;
    cliMaxTurnTimeoutMs?: number | null;
    onProcessSpawned?: ProcessSpawnTracker;
    onProgress?: (event: WorkerProgressEvent) => void;
    assertConnectionsReady?: (stage: 'plan' | 'code' | 'test' | 'review') => Promise<ConnectionCheckOutcome>;
    isConnectionAborted?: () => boolean;
    connectionAbortMessage?: () => ConnectionCheckOutcome | null;
  }): Promise<OrchestrationCycleResult> {
    await params.adapters.assertAutomaticExecutionAllowed?.(undefined, params.userId);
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
    let parallelBatches = 0;
    let verificationOnlyRecoveries = 0;
    let partialTimeoutContinuations = 0;
    const blockedTasks: string[] = [];
    const maxAiCalls = Math.min(20, Math.max(1, params.maxAiCallsPerCycle ?? this.maxAiCallsPerCycle));
    const maxTokens = Math.max(1000, params.maxTokensPerCycle ?? this.maxTokensPerCycle);
    const maxParallel = Math.min(4, Math.max(1, params.maxParallelWorkers ?? this.maxParallelWorkers));
    const cliMaxTurnTimeoutMs =
      params.cliMaxTurnTimeoutMs !== undefined ? params.cliMaxTurnTimeoutMs : this.cliMaxTurnTimeoutMs;

    const emitProgress = (event: Omit<WorkerProgressEvent, 'projectId'>) => {
      params.onProgress?.({ projectId: params.projectId, ...event });
    };

    try {
      // Fail closed before starting any billable planning/worker/review step if the durable
      // review transaction store is corrupt or unavailable.
      try {
        this.reviewTxStore.ensureStoreHealthy(params.userId);
      } catch (storeErr) {
        const msg =
          storeErr instanceof ReviewTransactionStoreError
            ? `${storeErr.message} ${REVIEW_COMMIT_MESSAGES.storeUnavailable}`
            : REVIEW_COMMIT_MESSAGES.storeUnavailable;
        emitProgress({ phase: 'paused', message: msg });
        return {
          ok: false,
          idle: true,
          aiCalls: 0,
          plannedTasks: 0,
          executedTasks: 0,
          reviewedTasks: 0,
          completedProject: false,
          pausedReason: storeErr instanceof ReviewTransactionStoreError ? storeErr.code : 'REVIEW_STORE_UNAVAILABLE',
          error: storeErr instanceof ReviewTransactionStoreError ? storeErr.code : 'REVIEW_STORE_UNAVAILABLE',
          message: msg,
          blockedTasks: []
        };
      }

      const sync = new SupabaseStoreSync({
        supabaseUrl: this.supabaseUrl,
        publishableKey: this.publishableKey,
        fetchFn: this.fetchFn,
        env: this.env
      });
      sync.setSession({ userId: params.userId, accessToken: params.accessToken });

      const maxIter = Math.min(12, Math.max(1, params.maxIterations ?? 8));

      for (let iter = 0; iter < maxIter; iter += 1) {
        if (aiCalls >= maxAiCalls) {
          const deliveryReport = await this.tryFinalizeCompletedProject({
            accessToken: params.accessToken,
            userId: params.userId,
            projectId: params.projectId,
            workspacePath: params.workspacePath,
            emitProgress
          });
          if (deliveryReport) {
            return {
              ok: true,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: true,
              hasMoreRunnableWork: false,
              blockedTasks,
              deliveryReport
            };
          }
          const hasMore = await this.hasRunnableWorkRemaining(
            params.accessToken,
            params.userId,
            params.projectId
          ).catch(() => false);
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
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: hasMore,
            pausedReason: 'MAX_AI_CALLS_REACHED',
            blockedTasks
          };
        }
        if (tokensUsedThisCycle >= maxTokens) {
          const deliveryReport = await this.tryFinalizeCompletedProject({
            accessToken: params.accessToken,
            userId: params.userId,
            projectId: params.projectId,
            workspacePath: params.workspacePath,
            emitProgress
          });
          if (deliveryReport) {
            return {
              ok: true,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: true,
              hasMoreRunnableWork: false,
              blockedTasks,
              deliveryReport
            };
          }
          const hasMore = await this.hasRunnableWorkRemaining(
            params.accessToken,
            params.userId,
            params.projectId
          ).catch(() => false);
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
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: hasMore,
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
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: project.status === 'COMPLETED',
            hasMoreRunnableWork: false,
            pausedReason: String(project.status),
            blockedTasks
          };
        }
        if (isHeartbeatLeaseExpired(project)) {
          await this.rest(params.accessToken, '/rest/v1/rpc/reconcile_project_clock', {
            method: 'POST',
            body: { p_project_id: params.projectId }
          }).catch(() => {});
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            'Server heartbeat lease expired while offline; resume explicitly after reconnecting.',
            null
          );
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'HEARTBEAT_EXPIRED',
            blockedTasks
          };
        }
        // Renew server-authoritative heartbeat lease cleanly on active cycle entry
        await this.rest(params.accessToken, '/rest/v1/rpc/renew_project_heartbeat_safe', {
          method: 'POST',
          body: {
            p_project_id: params.projectId,
            p_lease_seconds: DEFAULT_HEARTBEAT_LEASE_SECONDS
          }
        }).catch(() => {});
        if (this.isBudgetExceeded(project)) {
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            'Target duration time budget exceeded; project auto-paused.',
            null
          );
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'BUDGET_EXCEEDED',
            blockedTasks
          };
        }

        const walletRes = await this.readWalletBalance(params.userId, params.accessToken);
        if (!walletRes.ok) {
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            `Wallet read failed (${walletRes.error}); pausing billable execution.`,
            null
          );
          return {
            ok: false,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'LEDGER_READ_FAILED',
            error: walletRes.error,
            blockedTasks
          };
        }
        let balance = walletRes.balance;
        if (balance <= 0) {
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            'Credit balance exhausted; project paused.',
            null
          );
          return {
            ok: false,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'CREDIT_EXHAUSTED',
            blockedTasks
          };
        }

        if (iter === 0) {
          const recRes = await this.reconcileMissingStageDebits({
            accessToken: params.accessToken,
            userId: params.userId,
            projectId: params.projectId,
            debitCreditsFn
          });
          if (!recRes.ok) {
            const failReason = recRes.reason ?? 'CREDIT_EXHAUSTED';
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              failReason === 'LEDGER_READ_FAILED'
                ? 'Ledger read failed; pausing billable execution.'
                : 'Credit balance exhausted during debit reconciliation; project paused.',
              null
            );
            return {
              ok: false,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: failReason,
              blockedTasks
            };
          }
          if (recRes.reconciledCount > 0) {
            const refreshedWallet = await this.readWalletBalance(params.userId, params.accessToken);
            if (!refreshedWallet.ok) {
              await this.pauseProjectOnBlockingFailure(
                params.accessToken,
                params.userId,
                params.projectId,
                `Wallet refresh failed after reconciliation (${refreshedWallet.error}).`,
                null
              );
              return {
                ok: false,
                idle: aiCalls === 0,
                aiCalls,
                tokensUsedThisCycle,
                plannedTasks,
                executedTasks,
                reviewedTasks,
                recoveredTasks,
                parallelBatches,
                verificationOnlyRecoveries,
                partialTimeoutContinuations,
                completedProject: false,
                hasMoreRunnableWork: false,
                pausedReason: 'LEDGER_READ_FAILED',
                error: refreshedWallet.error,
                blockedTasks
              };
            }
            balance = refreshedWallet.balance;
          }
        }

        // Single consolidated fetch of planning_requests and project tasks per iteration
        const [planReqRes, allTasksRes] = await Promise.all([
          this.rest(
            params.accessToken,
            `/rest/v1/planning_requests?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&order=created_at.asc`
          ),
          this.rest(
            params.accessToken,
            `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&owner_id=eq.${encodeURIComponent(params.userId)}&order=created_at.asc`
          )
        ]);
        if (
          !planReqRes.ok ||
          !Array.isArray(planReqRes.data) ||
          !allTasksRes.ok ||
          !Array.isArray(allTasksRes.data)
        ) {
          const readErrMsg = 'Could not read planning requests or tasks from database; pausing safely without creating duplicate planning.';
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            readErrMsg,
            null
          );
          emitProgress({ phase: 'paused', message: readErrMsg });
          return {
            ok: false,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'CLOUD_READ_FAILED',
            error: readErrMsg,
            message: readErrMsg,
            blockedTasks
          };
        }
        const allPlanReqs = planReqRes.data as Record<string, unknown>[];
        const allTasks = allTasksRes.data as Record<string, unknown>[];

        // Step A: Recover ONLY truly stale IN_PROGRESS planning_requests atomically (never fresh ones on restart)
        if (allTasks.length === 0) {
          const staleInProgress = allPlanReqs.find((r) => {
            if (String(r.status ?? '') !== 'IN_PROGRESS') return false;
            const rawTs = r.updated_at ?? r.created_at;
            const updMs = rawTs ? Date.parse(String(rawTs)) : NaN;
            return Number.isFinite(updMs) && Date.now() - updMs > STALE_PLANNING_MS;
          });
          if (staleInProgress) {
            const origUpdatedAt = staleInProgress.updated_at ? String(staleInProgress.updated_at) : '';
            const tsFilter = origUpdatedAt
              ? `&updated_at=eq.${encodeURIComponent(origUpdatedAt)}`
              : '&updated_at=is.null';
            const reclaimRes = await this.rest(
              params.accessToken,
              `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(staleInProgress.id))}&owner_id=eq.${encodeURIComponent(params.userId)}&status=eq.IN_PROGRESS${tsFilter}`,
              {
                method: 'PATCH',
                prefer: 'return=representation',
                body: { status: 'PENDING', updated_at: new Date().toISOString() }
              }
            );
            if (reclaimRes.ok && Array.isArray(reclaimRes.data) && reclaimRes.data.length === 1) {
              staleInProgress.status = 'PENDING';
              recoveredTasks += 1;
            }
          }
        }

        const pendingPlans = allPlanReqs.filter((r) => String(r.status ?? '') === 'PENDING');
        if (pendingPlans.length > 0) {
          if (allTasks.length === 0 && balance < STAGE_CREDIT_COSTS.planning) {
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              `Insufficient DevBridge credits for planning (requires ${STAGE_CREDIT_COSTS.planning}, available ${balance}).`,
              null
            );
            return {
              ok: false,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'CREDIT_EXHAUSTED',
              blockedTasks
            };
          }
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
            if (allTasks.length > 0) {
              await this.mustRest(
                params.accessToken,
                `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}`,
                { method: 'PATCH', body: { status: 'COMPLETED', updated_at: new Date().toISOString() } },
                'complete_duplicate_planning_request'
              );
              continue;
            }
            const planBudget = allocateStageTimeBudget({
              project,
              stage: 'plan',
              remainingTaskCount: 1,
              cliMaxTurnTimeoutMs
            });
            if (planBudget.expired) {
              await this.pauseProjectOnBlockingFailure(
                params.accessToken,
                params.userId,
                params.projectId,
                'Target duration time budget expired before planning.',
                null
              );
              return {
                ok: true,
                idle: aiCalls === 0,
                aiCalls,
                tokensUsedThisCycle,
                plannedTasks,
                executedTasks,
                reviewedTasks,
                recoveredTasks,
                parallelBatches,
                verificationOnlyRecoveries,
                partialTimeoutContinuations,
                completedProject: false,
                hasMoreRunnableWork: false,
                pausedReason: 'BUDGET_EXCEEDED',
                blockedTasks
              };
            }
            if (params.assertConnectionsReady) {
              const planReady = await params.assertConnectionsReady('plan');
              if (!planReady.ok) {
                await this.rest(
                  params.accessToken,
                  `/rest/v1/planning_requests?id=eq.${encodeURIComponent(String(preq.id))}&owner_id=eq.${encodeURIComponent(params.userId)}`,
                  { method: 'PATCH', body: { status: 'PENDING', updated_at: new Date().toISOString() } }
                ).catch(() => {});
                await this.pauseProjectOnBlockingFailure(
                  params.accessToken,
                  params.userId,
                  params.projectId,
                  planReady.message,
                  null
                );
                emitProgress({ phase: 'paused', message: planReady.message });
                return {
                  ok: false,
                  idle: aiCalls === 0,
                  aiCalls,
                  tokensUsedThisCycle,
                  plannedTasks,
                  executedTasks,
                  reviewedTasks,
                  recoveredTasks,
                  parallelBatches,
                  verificationOnlyRecoveries,
                  partialTimeoutContinuations,
                  completedProject: false,
                  hasMoreRunnableWork: false,
                  pausedReason: 'PROVIDER_NOT_READY',
                  error: planReady.message,
                  message: planReady.message,
                  technicalDetails: planReady.technicalDetails,
                  missingProviders: planReady.missingProviders,
                  blockedTasks
                };
              }
            }
            aiCalls += 1;
            emitProgress({ phase: 'planning', message: 'Codex planner generating tasks...' });
            const projectForPlan =
              (await this.getProject(params.userId, params.projectId, params.accessToken).catch(() => null)) ??
              {};
            const planBriefSpec = this.buildProjectBriefSpec(projectForPlan);
            let planOut: PlannerOutput;
            try {
              planOut = await params.adapters.runPlanner({
                userId: params.userId,
                projectId: params.projectId,
                goalSummary: String(preq.goal_summary || planBriefSpec.description || planBriefSpec.goalSummary || ''),
                project: projectForPlan,
                briefSpec: planBriefSpec,
                workspacePath: params.workspacePath,
                stepTimeoutMs: planBudget.allocatedMs,
                remainingProjectMs: planBudget.remainingProjectMs,
                onProcessSpawned: params.onProcessSpawned
              });
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err);
              emitProgress({ phase: 'failed', message: errMsg });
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
            const effectiveBrief = planOut.briefSpec ?? planBriefSpec;
            const hasStructuredBrief = Boolean(
              (projectForPlan.brief_spec && Number((projectForPlan.brief_spec as any).version ?? 1) >= 2) ||
                planOut.tasks.some((t) => Array.isArray(t.requirementIds) || Array.isArray(t.acceptanceCriteria))
            );
            if (hasStructuredBrief && effectiveBrief.requirements.length > 0) {
              const structuredInputs: StructuredPlanTaskInput[] = planOut.tasks.map((t) => ({
                taskKey: t.taskKey,
                title: t.title,
                instructions: t.instructions,
                priority: t.priority,
                requiresReview: t.requiresReview,
                acceptanceCriteria: Array.isArray(t.acceptanceCriteria) ? t.acceptanceCriteria : [],
                requirementIds: Array.isArray(t.requirementIds) ? t.requirementIds : [],
                verificationMethod: t.verificationMethod,
                artifacts: Array.isArray(t.artifacts) ? t.artifacts : [],
                dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
                targetFiles: Array.isArray(t.targetFiles) ? t.targetFiles : [],
                parallelSafe: t.parallelSafe
              }));
              const planCheck = validatePlanAgainstBrief(effectiveBrief, structuredInputs);
              if (!planCheck.valid) {
                const invalidMsg = `Plan validation failed before execution: ${planCheck.errors.join(' ')}`;
                await this.pauseProjectOnBlockingFailure(
                  params.accessToken,
                  params.userId,
                  params.projectId,
                  invalidMsg,
                  null
                );
                emitProgress({ phase: 'paused', message: invalidMsg });
                return {
                  ok: false,
                  idle: aiCalls === 0,
                  aiCalls,
                  tokensUsedThisCycle,
                  plannedTasks,
                  executedTasks,
                  reviewedTasks,
                  recoveredTasks,
                  parallelBatches,
                  verificationOnlyRecoveries,
                  partialTimeoutContinuations,
                  completedProject: false,
                  hasMoreRunnableWork: false,
                  pausedReason: 'INVALID_PLAN',
                  error: invalidMsg,
                  message: invalidMsg,
                  planValidation: planCheck as unknown as Record<string, unknown>,
                  blockedTasks
                };
              }
            }
            tokensUsedThisCycle +=
              Number(planOut.providerInputTokens ?? 0) + Number(planOut.providerOutputTokens ?? 0);
            const revSuffix = effectiveBrief.revision > 1 ? `:r${effectiveBrief.revision}` : '';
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
                  planning_request_id: String(preq.id),
                  brief_revision: effectiveBrief.revision,
                  idempotency_key: `plan:${params.projectId}${revSuffix}:${planOut.planKey}`
                }
              },
              'upsert_plan'
            );
            for (const t of planOut.tasks) {
              const criteriaList: string[] = Array.isArray(t.acceptanceCriteria)
                ? [...t.acceptanceCriteria]
                : [];
              if (Array.isArray(t.dependsOn) && t.dependsOn.length > 0) {
                criteriaList.push(`[devbridge:deps=${t.dependsOn.join(',')}]`);
              }
              if (Array.isArray(t.targetFiles) && t.targetFiles.length > 0) {
                criteriaList.push(`[devbridge:files=${t.targetFiles.join(',')}]`);
              }
              if (t.parallelSafe === true) {
                criteriaList.push('[devbridge:parallel=true]');
              }
              const taskBody: Record<string, unknown> = {
                task_key: t.taskKey,
                project_id: params.projectId,
                owner_id: params.userId,
                title: t.title,
                instructions: t.instructions,
                priority: t.priority ?? 'MEDIUM',
                requires_review: t.requiresReview ?? true,
                status: 'READY',
                idempotency_key: `task:${params.projectId}${revSuffix}:${t.taskKey}`,
                ...(criteriaList.length > 0 ? { acceptance_criteria: criteriaList } : {}),
                ...(Array.isArray(t.requirementIds) && t.requirementIds.length > 0
                  ? { requirement_ids: t.requirementIds }
                  : {}),
                ...(t.verificationMethod ? { verification_method: t.verificationMethod } : {}),
                ...(Array.isArray(t.artifacts) && t.artifacts.length > 0 ? { artifacts: t.artifacts } : {}),
                ...(Array.isArray(t.targetFiles) && t.targetFiles.length > 0
                  ? { target_files: t.targetFiles }
                  : {}),
                ...(Array.isArray(t.dependsOn) && t.dependsOn.length > 0 ? { depends_on: t.dependsOn } : {}),
                ...(effectiveBrief.revision ? { brief_revision: effectiveBrief.revision } : {})
              };
              await this.mustRest(
                params.accessToken,
                `/rest/v1/tasks?on_conflict=project_id,idempotency_key`,
                {
                  method: 'POST',
                  prefer: 'resolution=ignore-duplicates,return=representation',
                  body: taskBody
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
            const planDebit = await this.chargeStageCredits({
              accessToken: params.accessToken,
              userId: params.userId,
              projectId: params.projectId,
              taskId: null,
              creditsUsed: planOut.creditsUsed,
              idempotencyKey: `debit:plan:${preq.id}`,
              source: 'codex_exec',
              providerName: 'codex_subscription',
              inputTokens: planOut.providerInputTokens,
              cachedTokens: planOut.providerCachedTokens,
              outputTokens: planOut.providerOutputTokens,
              debitCreditsFn
            });
            if (!planDebit.ok) {
              return {
                ok: false,
                idle: false,
                aiCalls,
                tokensUsedThisCycle,
                plannedTasks,
                executedTasks,
                reviewedTasks,
                recoveredTasks,
                parallelBatches,
                verificationOnlyRecoveries,
                partialTimeoutContinuations,
                completedProject: false,
                hasMoreRunnableWork: false,
                pausedReason: 'CREDIT_EXHAUSTED',
                blockedTasks
              };
            }
            continue;
          }
        }

        // Step B: Review WAITING_FOR_REVIEW tasks (up to maxParallel / remaining AI call budget)
        const wfrTasks = allTasks.filter((t) => String(t.status ?? '') === 'WAITING_FOR_REVIEW');
        if (wfrTasks.length > 0) {
          const remainingIncompleteCount = allTasks.filter((t) =>
            !['COMPLETED', 'CANCELLED', 'WAITING_FOR_REVIEW'].includes(String(t.status ?? ''))
          ).length;
          const reviewBudget = allocateStageTimeBudget({
            project,
            stage: 'review',
            remainingTaskCount: remainingIncompleteCount + wfrTasks.length,
            cliMaxTurnTimeoutMs
          });
          if (reviewBudget.expired) {
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              'Target duration time budget expired before review.',
              String(wfrTasks[0].id)
            );
            return {
              ok: true,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'BUDGET_EXCEEDED',
              blockedTasks
            };
          }
          if (params.assertConnectionsReady) {
            const revReady = await params.assertConnectionsReady('review');
            if (!revReady.ok) {
              await this.reconcileMissingStageDebits({
                accessToken: params.accessToken,
                userId: params.userId,
                projectId: params.projectId,
                debitCreditsFn
              }).catch(() => {});
              await this.pauseProjectOnBlockingFailure(
                params.accessToken,
                params.userId,
                params.projectId,
                revReady.message,
                String(wfrTasks[0].id)
              );
              emitProgress({ phase: 'paused', message: revReady.message });
              return {
                ok: false,
                idle: aiCalls === 0,
                aiCalls,
                tokensUsedThisCycle,
                plannedTasks,
                executedTasks,
                reviewedTasks,
                recoveredTasks,
                parallelBatches,
                verificationOnlyRecoveries,
                partialTimeoutContinuations,
                completedProject: false,
                hasMoreRunnableWork: false,
                pausedReason: 'PROVIDER_NOT_READY',
                error: revReady.message,
                message: revReady.message,
                technicalDetails: revReady.technicalDetails,
                missingProviders: revReady.missingProviders,
                blockedTasks
              };
            }
          }
          const affordableReviews = Math.floor(balance / STAGE_CREDIT_COSTS.review);
          if (affordableReviews < 1) {
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              `Insufficient DevBridge credits for review (requires ${STAGE_CREDIT_COSTS.review}, available ${balance}).`,
              String(wfrTasks[0].id)
            );
            return {
              ok: false,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'CREDIT_EXHAUSTED',
              blockedTasks
            };
          }
          const revCap = Math.max(1, Math.min(maxParallel, maxAiCalls - aiCalls, wfrTasks.length, affordableReviews));
          const revBatch = wfrTasks.slice(0, revCap);
          aiCalls += revBatch.length;
          reviewedTasks += revBatch.length;
          const settledReviews = await Promise.allSettled(
            revBatch.map((task) =>
              this.reviewSingleTask({
                userId: params.userId,
                accessToken: params.accessToken,
                projectId: params.projectId,
                project,
                workspacePath: params.workspacePath,
                task,
                stepTimeoutMs: reviewBudget.allocatedMs,
                remainingProjectMs: reviewBudget.remainingProjectMs,
                adapters: params.adapters,
                debitCreditsFn,
                onProcessSpawned: params.onProcessSpawned,
                isConnectionAborted: params.isConnectionAborted,
                connectionAbortMessage: params.connectionAbortMessage,
                emitProgress
              })
            )
          );
          let firstRevErr: unknown = null;
          let creditExhausted = false;
          let reviewConnectionPaused: ConnectionCheckOutcome | undefined;
          for (const outcome of settledReviews) {
            if (outcome.status === 'fulfilled') {
              tokensUsedThisCycle += outcome.value.tokensUsed;
              if (outcome.value.blocked) blockedTasks.push(outcome.value.taskId);
              if (outcome.value.creditExhausted) creditExhausted = true;
              if (outcome.value.connectionPaused && !reviewConnectionPaused) {
                reviewConnectionPaused = outcome.value.connectionPaused;
              }
            } else if (!firstRevErr) {
              firstRevErr = outcome.reason;
            }
          }
          if (firstRevErr) throw firstRevErr;
          if (reviewConnectionPaused) {
            return {
              ok: false,
              idle: false,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'PROVIDER_NOT_READY',
              error: reviewConnectionPaused.message,
              message: reviewConnectionPaused.message,
              technicalDetails: reviewConnectionPaused.technicalDetails,
              missingProviders: reviewConnectionPaused.missingProviders,
              blockedTasks
            };
          }
          if (creditExhausted) {
            return {
              ok: false,
              idle: false,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'CREDIT_EXHAUSTED',
              blockedTasks
            };
          }
          continue;
        }

        // Step B.5: Recover ONLY expired CLAIMED/IN_PROGRESS/TESTING task leases
        const inFlightTasks = allTasks.filter((t) =>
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
          if (hasReport) {
            // Legally advance through IN_PROGRESS -> TESTING -> WAITING_FOR_REVIEW without re-running AI
            if (stuckStatus === 'CLAIMED') {
              const r1 = await this.patchTaskChecked(
                params.accessToken,
                params.userId,
                stuckId,
                stuckVer,
                { status: 'IN_PROGRESS' },
                'expired CLAIMED->IN_PROGRESS'
              );
              stuckVer = Number(r1.version ?? stuckVer + 1);
            }
            if (stuckStatus === 'CLAIMED' || stuckStatus === 'IN_PROGRESS') {
              const r2 = await this.patchTaskChecked(
                params.accessToken,
                params.userId,
                stuckId,
                stuckVer,
                { status: 'TESTING' },
                'expired IN_PROGRESS->TESTING'
              );
              stuckVer = Number(r2.version ?? stuckVer + 1);
            }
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

        // Step C: Dependency-aware parallel selection and execution of READY tasks
        // plus BLOCKED/FAILED tasks backed by an active recovery grant or unreviewed saved report.
        // If recovery metadata cannot be read, pause safely without marking dependent tasks deadlocked.
        const remainingCallBudget = Math.max(1, maxAiCalls - aiCalls);
        let recoverySets: RunnableTaskSelectionOptions;
        try {
          const schedBriefId = resolveAuthoritativeBriefIdentity({
            project,
            expectedProjectId: params.projectId,
            expectedOwnerId: params.userId,
            requireHash: false
          });
          if (!schedBriefId.ok) {
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              `${schedBriefId.message} Scheduler paused safely with 0 credits charged.`,
              undefined,
              { reasonCode: schedBriefId.code }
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
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: schedBriefId.code,
              blockedTasks
            };
          }
          recoverySets = await this.loadRecoveryEligibilitySets(
            params.accessToken,
            params.userId,
            params.projectId,
            schedBriefId.briefRevision,
            allTasks,
            schedBriefId.briefHash || undefined
          );
        } catch (readErr) {
          const readMsg =
            readErr instanceof Error
              ? readErr.message
              : 'Recovery evidence lookup failed; retry once connectivity is restored.';
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            readMsg,
            null,
            { reasonCode: 'CLOUD_EVIDENCE_READ_FAILED', retryable: true }
          );
          emitProgress({ phase: 'paused', message: readMsg });
          return {
            ok: false,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'CLOUD_EVIDENCE_READ_FAILED',
            error: readMsg,
            message: readMsg,
            blockedTasks
          };
        }
        const affordableWorkers = Math.floor(balance / STAGE_CREDIT_COSTS.development);
        const { batch: selectedBatch, deadlockedTasks } = selectRunnableTaskBatch(
          allTasks,
          Math.min(maxParallel, remainingCallBudget, Math.max(1, affordableWorkers)),
          recoverySets
        );
        const batch =
          affordableWorkers >= 1
            ? selectedBatch
            : selectedBatch.filter((t) => recoverySets.unreviewedReportTaskIds?.has(String(t.id)));
        if (selectedBatch.length > 0 && batch.length === 0 && affordableWorkers < 1) {
          await this.pauseProjectOnBlockingFailure(
            params.accessToken,
            params.userId,
            params.projectId,
            `Insufficient DevBridge credits for development (requires ${STAGE_CREDIT_COSTS.development}, available ${balance}).`,
            String(selectedBatch[0].id)
          );
          return {
            ok: false,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'CREDIT_EXHAUSTED',
            blockedTasks
          };
        }
        if (deadlockedTasks.length > 0 && batch.length === 0) {
          for (const dt of deadlockedTasks) {
            const dtId = String(dt.id);
            await this.patchTaskChecked(
              params.accessToken,
              params.userId,
              dtId,
              Number(dt.version ?? 1),
              { status: 'BLOCKED' },
              'READY->BLOCKED(unmet-dependency)'
            );
            blockedTasks.push(dtId);
          }
          const deadlockMsg = `Task dependency deadlock: ${deadlockedTasks.length} task(s) blocked on failed or missing prerequisite.`;
          const activeLeaseRunning = inFlightTasks.some((t) => {
            const exp = t.claim_expiry ? Date.parse(String(t.claim_expiry)) : NaN;
            return Number.isFinite(exp) && exp > Date.now();
          });
          if (!activeLeaseRunning) {
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              deadlockMsg,
              String(deadlockedTasks[0].id)
            );
            emitProgress({ phase: 'paused', message: deadlockMsg });
            return {
              ok: true,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'EXECUTION_BLOCKED',
              blockedTasks
            };
          }
          continue;
        }

        if (batch.length > 0) {
          const incompleteDevCount = allTasks.filter(
            (t) => !['COMPLETED', 'CANCELLED'].includes(String(t.status ?? ''))
          ).length;
          const devBudget = allocateStageTimeBudget({
            project,
            stage: 'develop',
            remainingTaskCount: Math.max(batch.length, incompleteDevCount),
            cliMaxTurnTimeoutMs
          });
          if (devBudget.expired) {
            await this.pauseProjectOnBlockingFailure(
              params.accessToken,
              params.userId,
              params.projectId,
              'Target duration time budget expired before worker execution.',
              String(batch[0].id)
            );
            return {
              ok: true,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'BUDGET_EXCEEDED',
              blockedTasks
            };
          }
          if (params.assertConnectionsReady) {
            const devReady = await params.assertConnectionsReady('code');
            if (!devReady.ok) {
              await this.reconcileMissingStageDebits({
                accessToken: params.accessToken,
                userId: params.userId,
                projectId: params.projectId,
                debitCreditsFn
              }).catch(() => {});
              await this.pauseProjectOnBlockingFailure(
                params.accessToken,
                params.userId,
                params.projectId,
                devReady.message,
                String(batch[0].id)
              );
              emitProgress({ phase: 'paused', message: devReady.message });
              return {
                ok: false,
                idle: aiCalls === 0,
                aiCalls,
                tokensUsedThisCycle,
                plannedTasks,
                executedTasks,
                reviewedTasks,
                recoveredTasks,
                parallelBatches,
                verificationOnlyRecoveries,
                partialTimeoutContinuations,
                completedProject: false,
                hasMoreRunnableWork: false,
                pausedReason: 'PROVIDER_NOT_READY',
                error: devReady.message,
                message: devReady.message,
                technicalDetails: devReady.technicalDetails,
                missingProviders: devReady.missingProviders,
                blockedTasks
              };
            }
          }
          if (batch.length > 1) {
            parallelBatches += 1;
            emitProgress({
              phase: 'running',
              message: `Running ${batch.length} independent tasks in parallel...`
            });
          }
          const settledWorkers = await Promise.allSettled(
            batch.map((task) =>
              this.executeSingleTask({
                lockKey,
                userId: params.userId,
                accessToken: params.accessToken,
                projectId: params.projectId,
                project,
                workspacePath: params.workspacePath,
                workspaceApproved: params.workspaceApproved,
                task,
                stepTimeoutMs: devBudget.allocatedMs,
                remainingProjectMs: devBudget.remainingProjectMs,
                divideRecommended: devBudget.divideRecommended,
                sync,
                adapters: params.adapters,
                debitCreditsFn,
                onProcessSpawned: params.onProcessSpawned,
                onProgress: params.onProgress,
                isConnectionAborted: params.isConnectionAborted,
                connectionAbortMessage: params.connectionAbortMessage,
                emitProgress
              })
            )
          );

          let firstWorkerErr: unknown = null;
          let creditExhausted = false;
          let budgetExpiredInBatch = false;
          let devConnectionPaused: ConnectionCheckOutcome | undefined;
          for (const outcome of settledWorkers) {
            if (outcome.status === 'fulfilled') {
              if (outcome.value.ranWorker) {
                executedTasks += 1;
                if (outcome.value.partialTimedOut) {
                  aiCalls += 1;
                  partialTimeoutContinuations += 1;
                } else if (!outcome.value.verificationOnlyRecovery) {
                  aiCalls += 1;
                } else {
                  verificationOnlyRecoveries += 1;
                }
              }
              tokensUsedThisCycle += outcome.value.tokensUsed;
              if (outcome.value.blocked) {
                blockedTasks.push('blocked-in-batch');
              }
              if (outcome.value.creditExhausted) {
                creditExhausted = true;
              }
              if (outcome.value.budgetExpired) {
                budgetExpiredInBatch = true;
              }
              if (outcome.value.connectionPaused && !devConnectionPaused) {
                devConnectionPaused = outcome.value.connectionPaused;
              }
            } else if (!firstWorkerErr) {
              firstWorkerErr = outcome.reason;
            }
          }
          if (firstWorkerErr) throw firstWorkerErr;
          if (devConnectionPaused) {
            return {
              ok: false,
              idle: aiCalls === 0,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'PROVIDER_NOT_READY',
              error: devConnectionPaused.message,
              message: devConnectionPaused.message,
              technicalDetails: devConnectionPaused.technicalDetails,
              missingProviders: devConnectionPaused.missingProviders,
              blockedTasks
            };
          }
          if (budgetExpiredInBatch) {
            return {
              ok: true,
              idle: false,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'BUDGET_EXCEEDED',
              blockedTasks
            };
          }
          if (creditExhausted) {
            return {
              ok: false,
              idle: false,
              aiCalls,
              tokensUsedThisCycle,
              plannedTasks,
              executedTasks,
              reviewedTasks,
              recoveredTasks,
              parallelBatches,
              verificationOnlyRecoveries,
              partialTimeoutContinuations,
              completedProject: false,
              hasMoreRunnableWork: false,
              pausedReason: 'CREDIT_EXHAUSTED',
              blockedTasks
            };
          }
          continue;
        }

        // Step D: Check completion, active non-expired remote leases, or eliminate zombie RUNNING state
        const finalizeOut = await this.evaluateAndFinalizeProject({
          accessToken: params.accessToken,
          userId: params.userId,
          projectId: params.projectId,
          workspacePath: params.workspacePath,
          knownProject: project,
          knownTasks: allTasks,
          emitProgress
        });
        if (finalizeOut.deliveryReport) {
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: true,
            hasMoreRunnableWork: false,
            blockedTasks,
            deliveryReport: finalizeOut.deliveryReport,
            verificationSummary: finalizeOut.verificationSummary
          };
        }
        if (finalizeOut.verificationSummary && !finalizeOut.verificationSummary.canMarkCompleted) {
          return {
            ok: false,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            pausedReason: 'VERIFICATION_INCOMPLETE',
            message: finalizeOut.verificationSummary.userMessage,
            verificationSummary: finalizeOut.verificationSummary,
            blockedTasks
          };
        }

        // Active non-expired claim exists -> worker/claim still in flight externally; stay RUNNING cleanly
        let hasActiveLease = inFlightTasks.some((t) => {
          const exp = t.claim_expiry ? Date.parse(String(t.claim_expiry)) : NaN;
          return Number.isFinite(exp) && exp > Date.now();
        });
        if (!hasActiveLease && allTasks.length > 0) {
          // Re-verify fresh task & recovery state before pausing so read-skew across concurrent
          // claim_task_with_recovery_grant commits never pauses a live worker in another session.
          const freshTasksRes = await this.rest(
            params.accessToken,
            `/rest/v1/tasks?project_id=eq.${encodeURIComponent(params.projectId)}&order=created_at.asc`
          ).catch(() => ({ ok: false, data: [] }));
          if (freshTasksRes.ok && Array.isArray(freshTasksRes.data)) {
            const freshTasks = freshTasksRes.data as Array<Record<string, unknown>>;
            const freshActiveLease = freshTasks.some((t) => {
              if (!['CLAIMED', 'IN_PROGRESS', 'TESTING'].includes(String(t.status ?? ''))) return false;
              const exp = t.claim_expiry ? Date.parse(String(t.claim_expiry)) : NaN;
              return Number.isFinite(exp) && exp > Date.now();
            });
            const freshWfr = freshTasks.some((t) => String(t.status ?? '') === 'WAITING_FOR_REVIEW');
            let freshRunnable = false;
            try {
              const freshBriefId = resolveAuthoritativeBriefIdentity({
                project,
                expectedProjectId: params.projectId,
                expectedOwnerId: params.userId,
                requireHash: false
              });
              const freshRecoverySets = await this.loadRecoveryEligibilitySets(
                params.accessToken,
                params.userId,
                params.projectId,
                freshBriefId.ok ? freshBriefId.briefRevision : Number(project.brief_revision ?? 1),
                freshTasks,
                freshBriefId.ok && freshBriefId.briefHash ? freshBriefId.briefHash : undefined
              );
              freshRunnable =
                selectRunnableTaskBatch(freshTasks, 1, freshRecoverySets).batch.length > 0;
            } catch {
              // Recovery metadata outage during final double-check: never falsely deadlock or pause while live state is unknown
              hasActiveLease = true;
            }
            if (freshActiveLease || freshWfr || freshRunnable) {
              hasActiveLease = true;
            }
          }
        }
        if (hasActiveLease) {
          return {
            ok: true,
            idle: aiCalls === 0,
            aiCalls,
            tokensUsedThisCycle,
            plannedTasks,
            executedTasks,
            reviewedTasks,
            recoveredTasks,
            parallelBatches,
            verificationOnlyRecoveries,
            partialTimeoutContinuations,
            completedProject: false,
            hasMoreRunnableWork: false,
            blockedTasks
          };
        }

        // Zero active leases & zero runnable work (blocked/failed/deadlocked/failed-plan): pause clock!
        const nonCompleteSummary = allTasks.length
          ? `${allTasks.filter((t) => ['BLOCKED', 'FAILED'].includes(String(t.status ?? ''))).length} task(s) require attention (BLOCKED/FAILED); pausing execution clock.`
          : 'No runnable tasks or pending plans found; pausing execution clock.';
        await this.pauseProjectOnBlockingFailure(
          params.accessToken,
          params.userId,
          params.projectId,
          nonCompleteSummary,
          allTasks[0] ? String(allTasks[0].id) : null
        );
        emitProgress({ phase: 'paused', message: nonCompleteSummary });
        return {
          ok: true,
          idle: aiCalls === 0,
          aiCalls,
          tokensUsedThisCycle,
          plannedTasks,
          executedTasks,
          reviewedTasks,
          recoveredTasks,
          parallelBatches,
          verificationOnlyRecoveries,
          partialTimeoutContinuations,
          completedProject: false,
          hasMoreRunnableWork: false,
          pausedReason: 'EXECUTION_BLOCKED',
          blockedTasks
        };
      }

      const finalDeliveryReport = await this.tryFinalizeCompletedProject({
        accessToken: params.accessToken,
        userId: params.userId,
        projectId: params.projectId,
        workspacePath: params.workspacePath,
        emitProgress
      });
      if (finalDeliveryReport) {
        return {
          ok: true,
          idle: aiCalls === 0,
          aiCalls,
          tokensUsedThisCycle,
          plannedTasks,
          executedTasks,
          reviewedTasks,
          recoveredTasks,
          parallelBatches,
          verificationOnlyRecoveries,
          partialTimeoutContinuations,
          completedProject: true,
          hasMoreRunnableWork: false,
          blockedTasks,
          deliveryReport: finalDeliveryReport
        };
      }
      const hasMoreAfterMaxIter = await this.hasRunnableWorkRemaining(
        params.accessToken,
        params.userId,
        params.projectId
      ).catch(() => false);
      return {
        ok: true,
        idle: aiCalls === 0,
        aiCalls,
        tokensUsedThisCycle,
        plannedTasks,
        executedTasks,
        reviewedTasks,
        recoveredTasks,
        parallelBatches,
        verificationOnlyRecoveries,
        partialTimeoutContinuations,
        completedProject: false,
        hasMoreRunnableWork: hasMoreAfterMaxIter,
        blockedTasks
      };
    } catch (cycleErr) {
      const msg = cycleErr instanceof Error ? cycleErr.message : String(cycleErr);
      emitProgress({ phase: 'failed', message: msg });
      await this.pauseProjectOnBlockingFailure(
        params.accessToken,
        params.userId,
        params.projectId,
        msg,
        null
      );
      throw cycleErr;
    } finally {
      this.activeCycles.delete(lockKey);
      this.activeTaskIdsByProject.delete(lockKey);
    }
  }
}

function accessTokenSafe(tok: string): string {
  return tok;
}

