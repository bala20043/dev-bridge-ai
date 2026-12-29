import { guardRestrictedTargets, restrictedPlan, restrictedProposal, restrictedReview } from '../runtime/restricted-actions.js';
import { DedicatedWorkerPipelineAdapter, type DedicatedWorkerRuntimeEvidence } from '../worker/worker-adapter.js';
import { restrictedSession } from '../runtime/restricted-session.js';
import type { SandboxExecutionOptions } from '../runtime/isolation-manager.js';
import { assertSecureCliExecution } from '../core/provider-capabilities.js';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStderrLogger } from '../common/logger.js';
import { registerAuthorizedProject } from '../communication/project-service.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
import { mutateCommStore, readCommStoreSnapshot } from '../storage/shared-store.js';
import { CodexPlannerRunner } from '../watcher/codex-planner-runner.js';
import { CodexReviewRunner } from '../watcher/codex-review-runner.js';
import { resolveCodexExecutable } from '../watcher/codex-exec-helper.js';
import { computeElapsedSecondsGraceBuffer } from './elapsed-time.js';
import { normalizeProviderTokenTelemetry, type RawProviderUsage } from './token-telemetry.js';
import {
  buildBoundedBriefChunks,
  collectWorkspaceDependencyClosure,
  computeWorkspaceSourceFingerprint,
  discoverBackendEntrypoint,
  extractHttpRoutesFromRequirement,
  extractRequestedSchemaExpectations,
  isStructuralHeadingText,
  parseProjectBrief,
  reconcileBackendTargetLayout,
  resolveSafeTargetPatterns,
  scanDemoPaymentSafety,
  verifyBackendFoundation,
  verifyInRealBrowser,
  verifyManifestCompleteness,
  verifyRealBackendService,
  type BrowserBehavioralCase,
  type BrowserInteractionFlow,
  type BrowserVerificationResult,
  type ProjectBriefSpec,
  type RequirementEvidenceRecord,
  type TestCaseIdentity
} from '../verification/index.js';
import {
  WorkerPartialTimeoutError,
  type CreditDebitInput,
  type EngineAdapters,
  type PlannerOutput,
  type ProcessSpawnTracker,
  type ReviewOutput,
  type WorkerDiagnostics,
  type WorkerExecutionOutput,
  type WorkerProgressEvent
} from './orchestrator.js';
import { validateAndAuthorizeWorkspacePath, type WorkspaceGuardOptions } from './workspace-guard.js';

import { resolveRuntimePaths } from '../runtime/runtime-paths.js';
import {
  captureProtectedPathSnapshot,
  createTrustedPolicyEvidence,
  probeWindowsIsolationCapability,
  validateTrustedPolicyEvidence,
  verifyProtectedPathSnapshot,
  type ExecutionPolicyAuditResult,
  type ExecutionPolicyEvidence
} from '../runtime/execution-policy.js';
import { runInWindowsSandbox, runInWindowsSandboxAsync } from '../runtime/isolation-manager.js';
import {
  validateAndPromoteProposal,
  validateStructuredProposal,
  type StructuredProposal
} from '../runtime/proposal-pipeline.js';
import {
  cleanupIsolatedWorkspace,
  createIsolatedWorkspaceCopy,
  syncIsolatedWorkspaceBack,
  type IsolatedWorkspaceManifest
} from '../runtime/workspace-sandbox.js';

function getMcpServerConfig(env: Record<string, string | undefined> = process.env): {
  command: string;
  entry: string;
} {
  const paths = resolveRuntimePaths({ env });
  return {
    command: paths.nodeExecutable,
    entry: paths.antigravityMcpEntry
  };
}

export interface RealEngineAdapterOptions {
  /** Only the native host opts into the authenticated JSON-only transport. */
  restrictedAutomatic?: boolean;
  /** Optional Windows named pipe path for the dedicated DevBridgeWorker broker (no TCP/HTTP). */
  dedicatedWorkerPipePath?: string;
  /** Optional explicit override path for devbridge-worker-broker.exe (tests/diagnostics). */
  dedicatedWorkerBrokerPath?: string | null;
  /** Optional authoritative runtime evidence callback for dedicated worker readiness. */
  getDedicatedWorkerEvidence?: () => DedicatedWorkerRuntimeEvidence;
  readWorkerConnections?: (userId:string) => Promise<DedicatedWorkerRuntimeEvidence>;
  /** Optional test/integration injection for DedicatedWorkerPipelineAdapter. */
  dedicatedWorkerAdapter?: DedicatedWorkerPipelineAdapter;
  /**
   * Explicit, non-default opt-in to recover the pre-185cb22 direct Antigravity CLI
   * worker path (runs on an isolated workspace copy with SHA-256 protected-path
   * auditing and Windows AppContainer verification for generated code/tests).
   *
   * SECURITY WARNING: Default is false (fail-closed). Enabling this does NOT
   * prevent the host-authenticated `agy.exe` process itself from accessing host
   * files, credentials, or network using the user's Windows token.
   */
  allowExplicitLegacyAntigravityRecovery?: boolean;
  storeDir: string;
  codexExecutable?: string;
  antigravityExecutable?: string;
  antigravityArgsPrefix?: readonly string[];
  mcpServerName?: string;
  timeoutMs?: number | null;
  workerTimeoutMs?: number | null;
  cliMaxTurnTimeoutMs?: number | null;
  leaseRenewalIntervalMs?: number | null;
  enableVerificationOnlyRecovery?: boolean;
  workspaceGuard?: WorkspaceGuardOptions;
  /** Optional protected roots monitored via independent SHA-256 pre/post integrity audit during worker execution. */
  protectedRoots?: readonly string[];
  /** Force Windows AppContainer preventive workspace isolation for worker execution (fail-closed if unavailable). */
  requirePreventiveIsolation?: boolean;
  /** Allow outbound network inside sandboxed worker (default: false / zero AppContainer capabilities). */
  allowNetworkInSandbox?: boolean;
  /** Optional explicit override path for devbridge-sandbox.exe (tests/diagnostics). */
  sandboxLauncherPathOverride?: string | null;
  /** Optional approved read-only directories exposed inside the Windows AppContainer. */
  sandboxReadonlyDirs?: readonly string[];
  debitCredits?: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
  executeWorkspaceStep?: (ctx: {
    workspacePath: string;
    task: Record<string, unknown>;
    attemptNumber: number;
  }) => Promise<{
    summary: string;
    modifiedFiles: string[];
    commandsExecuted: string[];
    testResults: string;
    passedTests: number;
    failedTests: number;
    providerInputTokens?: number;
    providerCachedTokens?: number;
    providerOutputTokens?: number;
  }>;
  /** Optional trusted proposal-only provider callback routed through proposal-pipeline.ts. */
  executeProposalStep?: (ctx: {
    projectId: string;
    taskId: string;
    executionId: string;
    briefRevision: number;
    briefHash: string;
    sourceFingerprint: string;
    approvedTargets: string[];
    task: Record<string, unknown>;
    attemptNumber: number;
  }) => Promise<StructuredProposal>;
  /** Optional authoritative guard rechecked immediately before promoting validated proposal bytes. */
  onBeforeProposalPromote?: () =>
    | Promise<{ ok: boolean; code?: string; reason?: string }>
    | { ok: boolean; code?: string; reason?: string };
}

export function resolveAntigravityExecutable(explicitPath?: string): string {
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (process.env.DEVBRIDGE_AGY_PATH?.trim()) candidates.push(process.env.DEVBRIDGE_AGY_PATH.trim());
  const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  candidates.push(path.join(os.homedir(), '.gemini', 'bin', binName));

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, [binName], { encoding: 'utf8', timeout: 5000 }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // ignore lookup failure
  }

  throw new Error(
    `Antigravity CLI (${binName}) was not found. Checked DEVBRIDGE_AGY_PATH, ~/.gemini/bin/${binName}, and PATH.`
  );
}

/**
 * Non-throwing lookup for offline preflight, connection probing, and verification-only recovery.
 * Provides a deterministic canonical fallback executable path so Windows command-line budget checks
 * still run accurately when `agy` is absent on disk (e.g. CI/Linux containers).
 */
export function tryResolveAntigravityExecutable(explicitPath?: string): {
  path: string | null;
  found: boolean;
  fallbackBudgetPath: string;
} {
  try {
    const resolved = resolveAntigravityExecutable(explicitPath);
    return { path: resolved, found: true, fallbackBudgetPath: resolved };
  } catch {
    const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
    const trimmed = explicitPath?.trim();
    const fallbackBudgetPath = trimmed || path.join(os.homedir(), '.gemini', 'bin', binName);
    return { path: null, found: false, fallbackBudgetPath };
  }
}

export const MAX_VERIFICATION_FAILURE_HINT_CHARS = 320;
const WORST_CASE_DIAGNOSTIC_HINT = 'X'.repeat(MAX_VERIFICATION_FAILURE_HINT_CHARS);

/**
 * Shared builder for the final Antigravity CLI launch command and CreateProcessW length check.
 * Reserves worst-case optional verification diagnostic space during pre-claim sizing when
 * `verificationFailureHint` is not yet known, so post-claim diagnostics never blow past the limit.
 */
export function buildAntigravityWorkerLaunchCommand(params: {
  agyExe: string;
  agyArgsPrefix?: readonly string[];
  title: string;
  instructions: string;
  workspacePath: string;
  attemptNumber: number;
  existingFiles: string[];
  compactManifest?: string[];
  reviewSummary?: string;
  requestedCorrections?: readonly string[];
  verificationFailureHint?: string;
  reserveDiagnosticSpace?: boolean;
  conversationId?: string | null;
  changedFilesHint?: readonly string[];
  partialSummaryHint?: string;
  divideRecommended?: boolean;
  stepTimeoutMs?: number | null;
  requirementContext?: WorkerRequirementContextResult | null;
  platform?: NodeJS.Platform;
  safeLimit?: number;
}): {
  prompt: string;
  cliArgs: string[];
  args: string[];
  printTimeoutSec: number;
  omittedOptionalDiagnostic: boolean;
  ok: boolean;
  estimatedLength: number;
  limit: number;
  hardLimit: number;
  reason?: string;
} {
  const buildForDiag = (diagHint: string | undefined) => {
    const prompt = buildAntigravityWorkerPrompt({
      title: params.title,
      instructions: params.instructions,
      workspacePath: params.workspacePath,
      attemptNumber: params.attemptNumber,
      existingFiles: params.existingFiles,
      compactManifest: params.compactManifest,
      reviewSummary: params.reviewSummary,
      requestedCorrections: params.requestedCorrections?.map(String),
      verificationFailureHint: diagHint,
      conversationId: params.conversationId,
      changedFilesHint: params.changedFilesHint ? [...params.changedFilesHint] : undefined,
      partialSummaryHint: params.partialSummaryHint,
      divideRecommended: params.divideRecommended,
      stepTimeoutMs: params.stepTimeoutMs,
      requirementContext: params.requirementContext
    });
    const printTimeoutSec = computeWorkerPrintTimeoutSeconds(
      params.stepTimeoutMs === undefined ? 600_000 : params.stepTimeoutMs
    );
    const budget = checkAntigravityCliCommandBudget({
      agyExe: params.agyExe,
      agyArgsPrefix: params.agyArgsPrefix,
      prompt,
      workspacePath: params.workspacePath,
      printTimeoutSec,
      conversationId: params.conversationId,
      platform: params.platform,
      safeLimit: params.safeLimit
    });
    const cliArgs = buildAntigravityCliArgs({
      prompt,
      workspacePath: params.workspacePath,
      printTimeoutSec,
      conversationId: params.conversationId
    });
    return {
      prompt,
      cliArgs,
      args: [...(params.agyArgsPrefix ?? []), ...cliArgs],
      printTimeoutSec,
      ...budget
    };
  };

  if (params.verificationFailureHint) {
    const withDiag = buildForDiag(params.verificationFailureHint);
    if (withDiag.ok) {
      return { ...withDiag, omittedOptionalDiagnostic: false };
    }
    // Optional pre-check diagnostic must never cause an already-budgeted task to fail;
    // omit ONLY the optional diagnostic while keeping every required correction intact.
    const withoutDiag = buildForDiag(undefined);
    if (withoutDiag.ok) {
      return { ...withoutDiag, omittedOptionalDiagnostic: true };
    }
    return { ...withoutDiag, omittedOptionalDiagnostic: true };
  }

  const base = buildForDiag(undefined);
  if (params.reserveDiagnosticSpace !== false) {
    const reserved = buildForDiag(WORST_CASE_DIAGNOSTIC_HINT);
    return {
      ...base,
      ok: reserved.ok,
      estimatedLength: reserved.estimatedLength,
      reason: reserved.reason,
      omittedOptionalDiagnostic: false
    };
  }
  return { ...base, omittedOptionalDiagnostic: false };
}

/**
 * Single authoritative builder/validator for the complete Antigravity worker prompt and
 * Windows CreateProcessW command-line budget (including workspace manifest, review corrections,
 * canonical requirement context, executable path, quoting, escaping, flags, worst-case optional
 * verification diagnostic headroom, and NUL).
 * Shared by /v1/task/recovery/preflight, /v1/task/recovery/authorize, orchestrator pre-claim, and runWorker.
 */
export function validateWorkerCommandBudgetForTask(params: {
  task: Record<string, unknown>;
  briefSpec?: ProjectBriefSpec | null;
  workspacePath: string;
  attemptNumber: number;
  reviewSummary?: string;
  requestedCorrections?: readonly string[];
  verificationFailureHint?: string;
  reserveDiagnosticSpace?: boolean;
  stepTimeoutMs?: number | null;
  antigravityExecutable?: string;
  agyArgsPrefix?: readonly string[];
  conversationId?: string | null;
  changedFilesHint?: readonly string[];
  partialSummaryHint?: string;
  divideRecommended?: boolean;
  platform?: NodeJS.Platform;
  safeLimit?: number;
}): {
  ok: boolean;
  estimatedLength: number;
  limit: number;
  hardLimit: number;
  reason?: string;
  cliAvailable: boolean;
  resolvedAgyExe: string | null;
  missingRequirementIds: string[];
  contextValid: boolean;
  contextOverflow: boolean;
  prompt: string;
} {
  const reqCtx = buildWorkerRequirementContext(params.task, params.briefSpec ?? undefined);
  const wsReady = Boolean(params.workspacePath && fs.existsSync(params.workspacePath));
  const existingFiles = wsReady ? listWorkspaceFilesSummary(params.workspacePath) : [];
  const compactManifest = wsReady ? buildCompactWorkspaceManifest(params.workspacePath) : undefined;
  const exeInfo = tryResolveAntigravityExecutable(params.antigravityExecutable);
  const launch = buildAntigravityWorkerLaunchCommand({
    agyExe: exeInfo.fallbackBudgetPath,
    agyArgsPrefix: params.agyArgsPrefix,
    title: String(params.task.title ?? 'Implement task'),
    instructions: String(params.task.instructions ?? 'Implement and test in workspace.'),
    workspacePath: params.workspacePath || 'local',
    attemptNumber: Math.max(1, Number(params.attemptNumber || 1)),
    existingFiles,
    compactManifest,
    reviewSummary:
      params.reviewSummary ??
      (typeof params.task.latest_review_summary === 'string'
        ? params.task.latest_review_summary
        : undefined),
    requestedCorrections:
      params.requestedCorrections?.map(String) ??
      (Array.isArray(params.task.requested_corrections)
        ? params.task.requested_corrections.map(String)
        : undefined),
    verificationFailureHint: params.verificationFailureHint,
    reserveDiagnosticSpace: params.reserveDiagnosticSpace,
    conversationId: params.conversationId,
    changedFilesHint: params.changedFilesHint ? [...params.changedFilesHint] : undefined,
    partialSummaryHint: params.partialSummaryHint,
    divideRecommended: params.divideRecommended,
    stepTimeoutMs: params.stepTimeoutMs,
    requirementContext: reqCtx,
    platform: params.platform,
    safeLimit: params.safeLimit
  });
  return {
    ok: launch.ok,
    estimatedLength: launch.estimatedLength,
    limit: launch.limit,
    hardLimit: launch.hardLimit,
    reason: launch.reason,
    cliAvailable: exeInfo.found,
    resolvedAgyExe: exeInfo.path,
    missingRequirementIds: reqCtx.missingRequirementIds,
    contextValid: reqCtx.valid,
    contextOverflow: reqCtx.overflow,
    prompt: launch.prompt
  };
}

function normalizeCanonicalForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeRefForCompare(ref: string): string {
  return ref.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
}

const projectLockQueues = new Map<string, Promise<unknown>>();

function withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectLockQueues.get(projectId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  projectLockQueues.set(projectId, next);
  return next.finally(() => {
    if (projectLockQueues.get(projectId) === next) {
      projectLockQueues.delete(projectId);
    }
  });
}

function readProjectBindings(storeDir: string): Record<string, { userId: string; canonicalWorkspace: string }> {
  const file = path.join(storeDir, 'project-bindings.json');
  if (!fs.existsSync(file)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeProjectBinding(
  storeDir: string,
  projectId: string,
  binding: { userId: string; canonicalWorkspace: string }
): void {
  fs.mkdirSync(storeDir, { recursive: true });
  const file = path.join(storeDir, 'project-bindings.json');
  const bindings = readProjectBindings(storeDir);
  bindings[projectId] = binding;
  fs.writeFileSync(file, JSON.stringify(bindings, null, 2), 'utf8');
}

export async function ensureLocalProjectRegistration(params: {
  storeDir: string;
  userId: string;
  projectId: string;
  canonicalWorkspace: string;
  projectName: string;
  projectDescription: string;
  requirements: string[];
  rawFeatures?: string;
  instructions?: string;
  languages?: string;
  projectTypes?: string[];
  targetDurationMinutes?: number;
  briefRevision?: number;
  briefHash?: string;
  briefSpec?: Record<string, unknown>;
  env: Record<string, string | undefined>;
}): Promise<{ reused: boolean }> {
  const targetRef = `phase2/test-workspace/${params.projectId.replace(/[^a-zA-Z0-9_-]/g, '_')}/`;
  const normalizedTargetRef = normalizeRefForCompare(targetRef);
  const normWs = normalizeCanonicalForCompare(params.canonicalWorkspace);

  const bindings = readProjectBindings(params.storeDir);
  const existingBinding = bindings[params.projectId];
  if (existingBinding) {
    if (existingBinding.userId !== params.userId) {
      throw new DevBridgeDomainError(
        'PROJECT_ACCOUNT_MISMATCH',
        `Project "${params.projectId}" is bound to a different account.`
      );
    }
    if (normalizeCanonicalForCompare(existingBinding.canonicalWorkspace) !== normWs) {
      throw new DevBridgeDomainError(
        'PROJECT_WORKSPACE_CONFLICT',
        `Project "${params.projectId}" is already bound to a different local workspace folder.`
      );
    }
  }

  for (const [otherProjId, b] of Object.entries(bindings)) {
    if (otherProjId !== params.projectId && normalizeCanonicalForCompare(b.canonicalWorkspace) === normWs) {
      throw new DevBridgeDomainError(
        'PROJECT_WORKSPACE_CONFLICT',
        `Local workspace "${params.canonicalWorkspace}" is already bound to project "${otherProjId}".`
      );
    }
  }

  const { snapshot } = await readCommStoreSnapshot('chatgpt', params.env);
  const existing = snapshot.projects.find((p) => p.project_id === params.projectId);
  if (existing) {
    if (normalizeRefForCompare(existing.approved_workspace_ref) !== normalizedTargetRef) {
      throw new DevBridgeDomainError(
        'PROJECT_WORKSPACE_CONFLICT',
        `Authorized project "${params.projectId}" has a conflicting workspace reference.`
      );
    }
    if (existing.project_status !== 'ACTIVE') {
      throw new DevBridgeDomainError(
        'PROJECT_NOT_ACTIVE',
        `Authorized project "${params.projectId}" is not ACTIVE.`
      );
    }
    if (!existingBinding) {
      writeProjectBinding(params.storeDir, params.projectId, {
        userId: params.userId,
        canonicalWorkspace: params.canonicalWorkspace
      });
    }
    const existingRev = Number(existing.brief_revision ?? 1);
    const nextRev = Number(params.briefRevision ?? 1);
    const needsBriefHydration =
      (params.briefHash && existing.brief_hash !== params.briefHash && nextRev >= existingRev) ||
      (!existing.raw_features && Boolean(params.rawFeatures)) ||
      (params.requirements.length > existing.requirements.length);
    if (needsBriefHydration) {
      mutateCommStore('chatgpt', params.env, (mutSnap, markDirty) => {
        const target = mutSnap.projects.find((p) => p.project_id === params.projectId);
        if (!target) return;
        target.project_name = params.projectName || target.project_name;
        target.project_description = params.projectDescription || target.project_description;
        target.requirements = params.requirements.length > 0 ? params.requirements : target.requirements;
        if (params.rawFeatures !== undefined) target.raw_features = params.rawFeatures;
        if (params.instructions !== undefined) target.instructions = params.instructions;
        if (params.languages !== undefined) target.languages = params.languages;
        if (params.projectTypes !== undefined) target.project_types = params.projectTypes;
        if (params.targetDurationMinutes !== undefined) {
          target.target_duration_minutes = params.targetDurationMinutes;
        }
        if (params.briefRevision !== undefined) target.brief_revision = params.briefRevision;
        if (params.briefHash !== undefined) target.brief_hash = params.briefHash;
        if (params.briefSpec !== undefined) target.brief_spec = params.briefSpec;
        target.updated_at = new Date().toISOString();
        markDirty('projects');
      });
    }
    return { reused: true };
  }

  await registerAuthorizedProject(
    {
      project_id: params.projectId,
      project_name: params.projectName,
      project_description: params.projectDescription,
      requirements: params.requirements,
      approved_workspace_ref: targetRef,
      ...(params.rawFeatures !== undefined ? { raw_features: params.rawFeatures } : {}),
      ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
      ...(params.languages !== undefined ? { languages: params.languages } : {}),
      ...(params.projectTypes !== undefined ? { project_types: params.projectTypes } : {}),
      ...(params.targetDurationMinutes !== undefined
        ? { target_duration_minutes: params.targetDurationMinutes }
        : {}),
      ...(params.briefRevision !== undefined ? { brief_revision: params.briefRevision } : {}),
      ...(params.briefHash !== undefined ? { brief_hash: params.briefHash } : {}),
      ...(params.briefSpec !== undefined ? { brief_spec: params.briefSpec } : {})
    },
    params.env
  );
  writeProjectBinding(params.storeDir, params.projectId, {
    userId: params.userId,
    canonicalWorkspace: params.canonicalWorkspace
  });
  return { reused: false };
}

async function ensureLocalTaskReadyForWorker(
  storeDir: string,
  userId: string,
  projectId: string,
  canonicalWorkspace: string,
  task: Record<string, unknown>,
  localTaskId: string,
  env: Record<string, string | undefined>,
  briefSpec?: ProjectBriefSpec
): Promise<void> {
  return withProjectLock(`${storeDir}:${projectId}`, async () => {
    await ensureLocalProjectRegistration({
      storeDir,
      userId,
      projectId,
      canonicalWorkspace,
      projectName: briefSpec?.name || `Project ${projectId}`,
      projectDescription: briefSpec?.description || String(task.title ?? 'DevBridge Project'),
      requirements:
        briefSpec && briefSpec.requirements.length > 0
          ? briefSpec.requirements.map((r) => r.sourceText)
          : [String(task.instructions ?? 'Implement and test task')],
      ...(briefSpec
        ? {
            rawFeatures: briefSpec.rawFeatures,
            instructions: briefSpec.instructions,
            languages: briefSpec.languages,
            projectTypes: briefSpec.projectTypes,
            targetDurationMinutes: briefSpec.targetDurationMinutes,
            briefRevision: briefSpec.revision,
            briefHash: briefSpec.hash,
            briefSpec: briefSpec as unknown as Record<string, unknown>
          }
        : {}),
      env
    });

    mutateCommStore('chatgpt', env, (snapshot, markDirty) => {
    const existing = snapshot.tasks.find(
      (t) => t.project_id === projectId && t.task_id === localTaskId
    );
    const nowIso = new Date().toISOString();
    if (!existing) {
      snapshot.tasks.push({
        task_id: localTaskId,
        project_id: projectId,
        plan_id: String(task.plan_id ?? 'plan_synced'),
        title: String(task.title ?? 'Implement task'),
        instructions: String(task.instructions ?? 'Implement and test in workspace.'),
        acceptance_criteria: Array.isArray(task.acceptance_criteria)
          ? (task.acceptance_criteria as string[])
          : ['Implement requested functionality and verify with tests'],
        assigned_role: 'antigravity',
        created_by_role: 'chatgpt',
        status: 'READY',
        priority: (task.priority as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL') ?? 'MEDIUM',
        requires_review: task.requires_review !== false,
        attempt_number: Math.max(0, Number(task.attempt_number ?? 1) - 1),
        claim_owner: null,
        claim_session_id: null,
        claim_expiry: null,
        related_report_id: null,
        latest_review_id: null,
        idempotency_key: `synced_${projectId}_${localTaskId}`.replace(/[^a-zA-Z0-9._-]/g, '_'),
        status_history: [
          {
            from_status: null,
            to_status: 'READY',
            changed_by_role: 'chatgpt',
            changed_at: nowIso,
            note: 'Synced READY task for Antigravity worker'
          }
        ],
        created_at: nowIso,
        updated_at: nowIso
      });
      markDirty('tasks');
      return true;
    }

    if (
      existing.status === 'CLAIMED' ||
      existing.status === 'IN_PROGRESS' ||
      existing.status === 'TESTING'
    ) {
      const leaseExpMs = existing.claim_expiry ? Date.parse(existing.claim_expiry) : NaN;
      if (Number.isFinite(leaseExpMs) && leaseExpMs > Date.now()) {
        throw new DevBridgeDomainError(
          'TASK_ACTIVE_LEASE_CONFLICT',
          `Local task "${localTaskId}" still has an active lease until ${existing.claim_expiry}.`
        );
      }
      const prev = existing.status;
      existing.status = 'READY';
      existing.claim_owner = null;
      existing.claim_session_id = null;
      existing.claim_expiry = null;
      existing.updated_at = nowIso;
      existing.status_history.push({
        from_status: prev,
        to_status: 'BLOCKED',
        changed_by_role: 'system',
        changed_at: nowIso,
        note: 'Expired local lease moved to BLOCKED before retry'
      });
      existing.status_history.push({
        from_status: 'BLOCKED',
        to_status: 'READY',
        changed_by_role: 'chatgpt',
        changed_at: nowIso,
        note: 'Recovered expired local task to READY before worker execution'
      });
      markDirty('tasks');
    } else if (existing.status === 'FAILED' || existing.status === 'BLOCKED') {
      const prev = existing.status;
      existing.status = 'READY';
      existing.claim_owner = null;
      existing.claim_session_id = null;
      existing.claim_expiry = null;
      existing.updated_at = nowIso;
      existing.status_history.push({
        from_status: prev,
        to_status: 'READY',
        changed_by_role: 'chatgpt',
        changed_at: nowIso,
        note: 'User-initiated retry moved local task to READY'
      });
      markDirty('tasks');
    }
    return true;
  });
  });
}

/**
 * Verified against installed CLI `--help` output:
 * - agy.exe: `--print-timeout` accepts Go duration (`0s` disables turn cap); `--conversation` resumes by ID; exit code 3 = DEADLINE_EXCEEDED.
 * - codex.exe exec: uses `--ephemeral` (no saved session persistence).
 */
export const CLI_PROVIDER_CAPABILITIES = {
  antigravity: {
    supportsPrintTimeout: true,
    supportsUncappedPrintTimeoutZero: true,
    supportsConversationResume: true,
    deadlineExitCode: 3
  },
  codex: {
    supportsPrintTimeout: false,
    supportsConversationResumeWhenEphemeral: false
  }
} as const;

export const PRINT_TIMEOUT_BUFFER_SEC = 15;

export function computeWorkerPrintTimeoutSeconds(workerTimeoutMs: number | null): number {
  return computeElapsedSecondsGraceBuffer(workerTimeoutMs);
}

export function isValidConversationId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9._:-]{4,128}$/.test(id.trim());
}

export const MAX_WINDOWS_COMMAND_LINE_CHARS = 32_767;
export const SAFE_WINDOWS_COMMAND_LINE_LIMIT = 30_000;

/**
 * Exact Windows CRT CommandLineToArgvW quoting for accurate CreateProcessW length accounting.
 */
export function quoteWindowsArg(arg: string): string {
  const s = String(arg ?? '');
  if (s.length > 0 && !/[\s"]/.test(s)) {
    return s;
  }
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) out += '\\'.repeat(backslashes);
      backslashes = 0;
      out += ch;
    }
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2);
  out += '"';
  return out;
}

/**
 * Estimates full Windows CreateProcessW command-line length in UTF-16 code units:
 * quoted executable + spaces + quoted/escaped arguments + terminating NUL character.
 */
export function estimateWindowsCommandLineLength(
  exePath: string,
  args: readonly string[]
): number {
  const full = [quoteWindowsArg(exePath), ...args.map(quoteWindowsArg)].join(' ');
  return full.length + 1;
}

export function checkAntigravityCliCommandBudget(params: {
  agyExe: string;
  agyArgsPrefix?: readonly string[];
  prompt: string;
  workspacePath: string;
  printTimeoutSec: number;
  conversationId?: string | null;
  platform?: NodeJS.Platform;
  safeLimit?: number;
}): { ok: boolean; estimatedLength: number; limit: number; hardLimit: number; reason?: string } {
  const cliArgs = buildAntigravityCliArgs({
    prompt: params.prompt,
    workspacePath: params.workspacePath,
    printTimeoutSec: params.printTimeoutSec,
    conversationId: params.conversationId
  });
  const allArgs = [...(params.agyArgsPrefix ?? []), ...cliArgs];
  const estimatedLength = estimateWindowsCommandLineLength(params.agyExe, allArgs);
  const limit = params.safeLimit ?? SAFE_WINDOWS_COMMAND_LINE_LIMIT;
  const hardLimit = MAX_WINDOWS_COMMAND_LINE_CHARS;
  const platform = params.platform ?? process.platform;
  if (platform === 'win32' && estimatedLength > limit) {
    return {
      ok: false,
      estimatedLength,
      limit,
      hardLimit,
      reason: `Estimated Windows command line (${estimatedLength} UTF-16 chars including exe, quoting, escaping, args, and NUL) exceeds safe limit ${limit} (hard OS limit ${hardLimit}). Split this task into smaller requirement batches instead of truncating mandatory context.`
    };
  }
  if (estimatedLength > hardLimit) {
    return {
      ok: false,
      estimatedLength,
      limit,
      hardLimit,
      reason: `Estimated command line (${estimatedLength} chars) exceeds maximum portable limit ${hardLimit}. Split this task into smaller requirement batches instead of truncating mandatory context.`
    };
  }
  return { ok: true, estimatedLength, limit, hardLimit };
}

export function buildAntigravityCliArgs(params: {
  prompt: string;
  workspacePath: string;
  printTimeoutSec: number;
  conversationId?: string | null;
}): string[] {
  const args = [
    '-p',
    params.prompt,
    '--add-dir',
    params.workspacePath,
    '--output-format',
    'json',
    '--print-timeout',
    `${Math.max(0, Math.floor(params.printTimeoutSec))}s`,
    '--disable-slash-commands'
  ];
  if (
    CLI_PROVIDER_CAPABILITIES.antigravity.supportsConversationResume &&
    isValidConversationId(params.conversationId)
  ) {
    args.push('--conversation', params.conversationId.trim());
  }
  return args;
}

export function snapshotWorkspaceState(
  workspacePath: string,
  limit = 200
): Map<string, { size: number; mtimeMs: number }> {
  const snap = new Map<string, { size: number; mtimeMs: number }>();
  if (!fs.existsSync(workspacePath)) return snap;
  const walk = (dir: string, relBase: string) => {
    if (snap.size >= limit) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (snap.size >= limit) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else {
        try {
          const st = fs.statSync(full);
          snap.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore unreadable entry
        }
      }
    }
  };
  walk(workspacePath, '');
  return snap;
}

export function diffWorkspaceSnapshots(
  before: ReadonlyMap<string, { size: number; mtimeMs: number }>,
  after: ReadonlyMap<string, { size: number; mtimeMs: number }>
): string[] {
  const changed: string[] = [];
  for (const [rel, meta] of after.entries()) {
    const prev = before.get(rel);
    if (!prev || prev.size !== meta.size || Math.abs(prev.mtimeMs - meta.mtimeMs) > 1) {
      changed.push(rel);
    }
  }
  return changed.sort();
}

export const TEST_FILE_PATTERN_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.(?:js|mjs|cjs|ts|mts|cts|jsx|tsx)$/i;
const NODE_RUNNABLE_TEST_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.(?:js|mjs|cjs|ts|mts|cts)$/i;
const TSX_TEST_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.(?:jsx|tsx)$/i;
const DISCOVERY_EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.next', 'build']);

/**
 * Discovers ALL authorized workspace files (no arbitrary 40-file cap), rejecting symlinks and escapes.
 * Prompt formatting uses compact/truncated lists separately so verification never misses test file 21+.
 */
export function discoverAllAuthorizedWorkspaceFiles(workspacePath: string): {
  allFiles: string[];
  sourceFiles: string[];
  testFiles: string[];
} {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    return { allFiles: [], sourceFiles: [], testFiles: [] };
  }
  const canonicalRoot = fs.realpathSync(workspacePath);
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const allFiles: string[] = [];

  const walk = (dir: string, relBase: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (DISCOVERY_EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith('.devbridge-verify')) {
        continue;
      }
      if (entry.name.startsWith('.')) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new DevBridgeDomainError(
          'SYMLINK_FORBIDDEN_IN_WORKSPACE',
          `Symbolic link detected inside authorized workspace at "${full}".`
        );
      }
      const realFull = fs.realpathSync(full);
      const normFull = process.platform === 'win32' ? realFull.toLowerCase() : realFull;
      if (normFull !== normRoot && !normFull.startsWith(`${normRoot}${sep}`)) {
        throw new DevBridgeDomainError(
          'WORKSPACE_ESCAPE_DETECTED',
          `Path "${full}" resolves outside authorized workspace.`
        );
      }
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else {
        allFiles.push(rel);
      }
    }
  };

  walk(canonicalRoot, '');
  allFiles.sort();
  const testFiles = allFiles.filter((rel) => TEST_FILE_PATTERN_RE.test(rel));
  const testSet = new Set(testFiles);
  const sourceFiles = allFiles.filter((rel) => !testSet.has(rel));
  return { allFiles, sourceFiles, testFiles };
}

export function listWorkspaceFilesSummary(workspacePath: string, limit = 40): string[] {
  if (!fs.existsSync(workspacePath)) return [];
  const results: string[] = [];
  const walk = (dir: string, relBase: string) => {
    if (results.length >= limit) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else {
        results.push(rel);
      }
    }
  };
  walk(workspacePath, '');
  return results;
}

export function buildCompactWorkspaceManifest(workspacePath: string, limit = 25): string[] {
  if (!fs.existsSync(workspacePath)) return [];
  const results: string[] = [];
  const walk = (dir: string, relBase: string) => {
    if (results.length >= limit) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else {
        try {
          const st = fs.statSync(full);
          const sizeLabel = st.size >= 1024 ? `${(st.size / 1024).toFixed(1)}KB` : `${st.size}B`;
          results.push(`${rel} (${sizeLabel})`);
        } catch {
          results.push(rel);
        }
      }
    }
  };
  walk(workspacePath, '');
  return results;
}

export interface WorkerRequirementContextResult {
  valid: boolean;
  missingRequirementIds: string[];
  assignedRequirementIds: string[];
  assignedRequirements: Array<{
    id: string;
    sourceText: string;
    section: string;
    category: string;
    verificationMethod: string;
    isConstraint: boolean;
  }>;
  constraints: string[];
  acceptanceCriteria: string[];
  verificationMethod: string | null;
  targetFiles: string[];
  dependsOn: string[];
  briefRevision: number | null;
  briefHash: string | null;
  contextDigest: string;
  truncated: boolean;
  overflow: boolean;
  deliveredRequirementCount: number;
  deliveredConstraintCount: number;
  deliveredCriteriaCount: number;
  contextChunks: string[];
  summaryBlock: string;
}

/**
 * Resolves and validates complete assigned requirement context for a worker task.
 * Ensures every assigned requirement ID, full requirement text, acceptance criterion,
 * and mandatory constraint is delivered verbatim without silent truncation.
 * If the complete context exceeds maxContextChars, it partitions cleanly into
 * ordered contextChunks and sets overflow=true (never silently dropping items).
 */
export function buildWorkerRequirementContext(
  task: Record<string, unknown>,
  briefSpec?: ProjectBriefSpec | null,
  maxContextChars = 128_000
): WorkerRequirementContextResult {
  const assignedRequirementIds = Array.isArray(task.requirement_ids)
    ? Array.from(new Set(task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)))
    : [];
  const acceptanceCriteria = Array.isArray(task.acceptance_criteria)
    ? task.acceptance_criteria.map((c) => String(c ?? '').trim()).filter(Boolean)
    : [];
  const targetFiles = Array.isArray(task.target_files)
    ? task.target_files.map((f) => String(f ?? '').trim()).filter(Boolean)
    : [];
  const dependsOn = Array.isArray(task.depends_on)
    ? task.depends_on.map((d) => String(d ?? '').trim()).filter(Boolean)
    : [];
  const verificationMethod =
    typeof task.verification_method === 'string' && task.verification_method.trim()
      ? task.verification_method.trim()
      : null;

  const reqById = new Map((briefSpec?.requirements ?? []).map((r) => [r.id, r]));
  const missingRequirementIds: string[] = [];
  const assignedRequirements: WorkerRequirementContextResult['assignedRequirements'] = [];
  for (const rid of assignedRequirementIds) {
    const found = reqById.get(rid);
    if (!found) {
      missingRequirementIds.push(rid);
      continue;
    }
    assignedRequirements.push({
      id: found.id,
      sourceText: found.sourceText,
      section: found.section,
      category: found.category,
      verificationMethod: found.verificationMethod,
      isConstraint: found.isConstraint
    });
  }

  const constraints = Array.isArray(briefSpec?.constraints)
    ? briefSpec.constraints.map((c) => String(c ?? '').trim()).filter(Boolean)
    : [];
  const briefRevision = briefSpec ? Number(briefSpec.revision ?? 1) : null;
  const briefHash = briefSpec?.hash ? String(briefSpec.hash) : null;

  const headerLines: string[] = [];
  if (briefRevision !== null || briefHash) {
    headerLines.push(
      `Brief: rev ${briefRevision ?? 1}${briefHash ? `, hash ${briefHash.slice(0, 16)}` : ''}.`
    );
  }
  if (targetFiles.length > 0) {
    headerLines.push(`Target files: ${targetFiles.join(', ')}.`);
  }
  if (dependsOn.length > 0) {
    headerLines.push(`Dependencies: ${dependsOn.join(', ')}.`);
  }
  if (verificationMethod) {
    headerLines.push(`Verification method: ${verificationMethod}.`);
  }
  if (acceptanceCriteria.length > 0) {
    headerLines.push(`Acceptance criteria (${acceptanceCriteria.length}): ${acceptanceCriteria.join(' | ')}.`);
  }
  if (constraints.length > 0) {
    headerLines.push(`Mandatory constraints: ${constraints.join(' | ')}.`);
  }
  if (assignedRequirementIds.length > 0) {
    headerLines.push(`Assigned requirement IDs (${assignedRequirementIds.length}): ${assignedRequirementIds.join(', ')}.`);
  }

  const detailLines = assignedRequirements.map(
    (req) => `- [${req.id}] (${req.section}/${req.category}) ${req.sourceText}`
  );
  const fullBlock = [
    ...headerLines,
    ...(detailLines.length > 0 ? [`Assigned requirements (${detailLines.length}):\n${detailLines.join('\n')}`] : [])
  ].join('\n');

  const contextDigest = createHash('sha256').update(fullBlock, 'utf8').digest('hex');

  // Partition into complete ordered chunks without dropping any requirement, criterion, or constraint.
  const contextChunks: string[] = [];
  if (fullBlock.length <= maxContextChars) {
    if (fullBlock) contextChunks.push(fullBlock);
  } else {
    const chunkCap = Math.max(512, maxContextChars);
    let offset = 0;
    while (offset < fullBlock.length) {
      contextChunks.push(fullBlock.slice(offset, offset + chunkCap));
      offset += chunkCap;
    }
  }

  const overflow = fullBlock.length > maxContextChars;
  const integrityComplete =
    missingRequirementIds.length === 0 &&
    (assignedRequirementIds.length === 0 || Boolean(briefSpec)) &&
    assignedRequirements.length === assignedRequirementIds.length &&
    constraints.every((c) => fullBlock.includes(c)) &&
    acceptanceCriteria.every((a) => fullBlock.includes(a)) &&
    assignedRequirementIds.every((id) => fullBlock.includes(id));

  return {
    valid: integrityComplete,
    missingRequirementIds,
    assignedRequirementIds,
    assignedRequirements,
    constraints,
    acceptanceCriteria,
    verificationMethod,
    targetFiles,
    dependsOn,
    briefRevision,
    briefHash,
    contextDigest,
    truncated: false,
    overflow,
    deliveredRequirementCount: assignedRequirements.length,
    deliveredConstraintCount: constraints.length,
    deliveredCriteriaCount: acceptanceCriteria.length,
    contextChunks,
    summaryBlock: fullBlock
  };
}

export function buildAntigravityWorkerPrompt(params: {
  title: string;
  instructions: string;
  workspacePath: string;
  attemptNumber: number;
  existingFiles: string[];
  compactManifest?: string[];
  reviewSummary?: string;
  requestedCorrections?: string[];
  verificationFailureHint?: string;
  conversationId?: string | null;
  changedFilesHint?: string[];
  partialSummaryHint?: string;
  divideRecommended?: boolean;
  stepTimeoutMs?: number | null;
  requirementContext?: WorkerRequirementContextResult | null;
}): string {
  const hasExisting = params.existingFiles.length > 0;
  const manifest = params.compactManifest?.length ? params.compactManifest : params.existingFiles;
  const retryOrExistingGuidance =
    params.attemptNumber > 1 || hasExisting
      ? [
          hasExisting
            ? `Existing files: ${manifest.slice(0, 25).join(', ')}.`
            : 'Retry attempt.',
          'FIRST inspect and test existing files before generating new code.',
          'Do NOT rewrite working application files unnecessarily—preserve verified working files and only create/update files where tests or requirements fail.'
        ].join(' ')
      : '';

  const correctionsList = Array.isArray(params.requestedCorrections)
    ? params.requestedCorrections.map((c) => String(c ?? '').trim()).filter(Boolean)
    : [];
  const reviewHint =
    params.attemptNumber > 1 && (params.reviewSummary || correctionsList.length > 0)
      ? [
          params.reviewSummary ? `Prior review: ${String(params.reviewSummary).slice(0, 400)}` : '',
          correctionsList.length ? `Required fixes: ${correctionsList.join('; ')}` : ''
        ]
          .filter(Boolean)
          .join(' ')
      : '';

  const partialHint =
    params.changedFilesHint?.length || params.partialSummaryHint
      ? [
          params.changedFilesHint?.length
            ? `Previous turn already created/updated: ${params.changedFilesHint.join(', ')}. Keep them and continue unfinished work.`
            : '',
          params.partialSummaryHint
            ? `Prior turn progress: ${params.partialSummaryHint.slice(0, 200)}`
            : ''
        ]
          .filter(Boolean)
          .join(' ')
      : '';

  const timeGuidance =
    params.divideRecommended && params.stepTimeoutMs
      ? `Turn time slice ~${Math.round(params.stepTimeoutMs / 1000)}s: focus cleanly on the next runnable increment, write tests, and deliver early if complete.`
      : 'Complete and test early once requirements pass.';

  const precheckHint = params.verificationFailureHint
    ? `Pre-check failure: ${params.verificationFailureHint.slice(0, MAX_VERIFICATION_FAILURE_HINT_CHARS)}`
    : '';

  const reqBlock = params.requirementContext?.summaryBlock ?? '';

  return [
    `Task: ${params.title}.`,
    `Instructions: ${params.instructions}`,
    reqBlock,
    retryOrExistingGuidance,
    partialHint,
    reviewHint,
    precheckHint,
    `Scope: "${params.workspacePath}". ${timeGuidance} Run real automated tests.`,
    'List only genuinely modified files in modifiedFiles. If existing files pass without edits, return modifiedFiles: [] and name verified files in summary.',
    'Reply ONLY with JSON (single-line or multiline): {"summary":"...","modifiedFiles":["relative/path"],"commandsExecuted":["..."],"testResults":"...","passedTests":<int>,"failedTests":<int>}.'
  ]
    .filter(Boolean)
    .join('\n');
}

function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escapeNext = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === '\\') {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          candidates.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return candidates;
}

export function parseAntigravityCliJson(stdout: string): {
  status?: string;
  response?: string;
  error?: string;
  conversation_id?: string;
  conversationId?: string;
  session_id?: string;
  sessionId?: string;
  usage?: RawProviderUsage;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('Antigravity CLI returned empty output.');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const objects = extractBalancedJsonObjects(trimmed);
    for (let i = objects.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(objects[i]);
      } catch {
        // continue scanning
      }
    }
    throw new Error(`Antigravity CLI returned non-JSON output: ${stdout.slice(0, 400)}`);
  }
}

export function extractConversationIdFromOutput(
  cliResult: ReturnType<typeof parseAntigravityCliJson> | null,
  stdout: string,
  stderr: string
): string | null {
  const directCandidates = [
    cliResult?.conversation_id,
    cliResult?.conversationId,
    cliResult?.session_id,
    cliResult?.sessionId
  ];
  for (const c of directCandidates) {
    if (isValidConversationId(c)) return c.trim();
  }
  const combined = `${stdout}\n${stderr}`;
  const m = /(?:conversation[_\s-]*id|session[_\s-]*id)["':=\s]+([a-zA-Z0-9._:-]{4,128})/i.exec(combined);
  if (m && isValidConversationId(m[1])) {
    return m[1].trim();
  }
  return null;
}

export function parseExecutionReportJson(responseText: string): Partial<{
  summary: string;
  modifiedFiles: string[];
  commandsExecuted: string[];
  testResults: string;
  passedTests: number;
  failedTests: number;
}> {
  const stripped = responseText
    .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
    .trim();
  if (stripped) {
    try {
      const direct = JSON.parse(stripped);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
        return direct;
      }
    } catch {
      // fall through to balanced scan
    }
  }
  const objects = extractBalancedJsonObjects(responseText);
  for (let i = objects.length - 1; i >= 0; i -= 1) {
    try {
      const candidate = JSON.parse(objects[i]);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        return candidate;
      }
    } catch {
      // keep trying
    }
  }
  throw new DevBridgeDomainError(
    'MISSING_EXECUTION_EVIDENCE',
    `Antigravity AI response did not include valid structured JSON execution evidence: ${responseText.slice(0, 240)}`
  );
}

const PLACEHOLDER_EVIDENCE_RE = /^(none|n\/a|na|todo|tbd|skipped|not run|unknown)$/i;

/** Parse TAP / node:test pass, fail, skip counts and per-test identities cleanly. */
function parseNodeTestSummary(output: string): {
  passed: number;
  failed: number;
  skipped: number;
  totalTests: number;
  testCases: Omit<TestCaseIdentity, 'file'>[];
} | null {
  const passMatch = /(?:^|\n)(?:ℹ|#)\s+pass\s+(\d+)/m.exec(output);
  const failMatch = /(?:^|\n)(?:ℹ|#)\s+fail\s+(\d+)/m.exec(output);
  const skipMatch = /(?:^|\n)(?:ℹ|#)\s+skipped\s+(\d+)/m.exec(output);
  const todoMatch = /(?:^|\n)(?:ℹ|#)\s+todo\s+(\d+)/m.exec(output);
  const testsMatch = /(?:^|\n)(?:ℹ|#)\s+tests\s+(\d+)/m.exec(output);

  const testCases: Omit<TestCaseIdentity, 'file'>[] = [];
  let currentSuite = 'default';
  const lines = output.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const subMatch = /^\s*#\s+Subtest:\s+(.+?)\s*$/i.exec(line);
    if (subMatch) {
      currentSuite = subMatch[1].trim() || currentSuite;
      continue;
    }
    const tapMatch = /^(\s*)(not\s+)?ok\s+\d+\s+-\s+(.+?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/i.exec(line);
    if (tapMatch) {
      const indent = tapMatch[1] ?? '';
      const isNotOk = Boolean(tapMatch[2]);
      const rawName = tapMatch[3].trim();
      const directive = tapMatch[4]?.toUpperCase();
      const prevTrim = idx > 0 ? lines[idx - 1].trim() : '';
      const isGroupSummary = indent.length === 0 && (prevTrim === '}' || /\{\s*$/.test(prevTrim));
      if (isGroupSummary && testCases.length > 0) {
        continue;
      }
      if (!/\.m?js$|\.cjs$/i.test(rawName) || !isGroupSummary) {
        testCases.push({
          suite: currentSuite,
          test: rawName,
          status: directive === 'SKIP' || directive === 'TODO' ? 'SKIP' : isNotOk ? 'FAIL' : 'PASS',
          executionMode: 'node-test'
        });
      }
    }
  }

  if (passMatch || failMatch || skipMatch || testsMatch) {
    const passed = passMatch ? Number(passMatch[1]) : 0;
    const failed = failMatch ? Number(failMatch[1]) : 0;
    const skipped = (skipMatch ? Number(skipMatch[1]) : 0) + (todoMatch ? Number(todoMatch[1]) : 0);
    const totalTests = testsMatch ? Number(testsMatch[1]) : passed + failed + skipped;
    return { passed, failed, skipped, totalTests, testCases };
  }

  const tickCount = (output.match(/^✔\s+/gm) ?? []).length;
  const crossCount = (output.match(/^✖\s+/gm) ?? []).length;
  if (tickCount + crossCount > 0) {
    return { passed: tickCount, failed: crossCount, skipped: 0, totalTests: tickCount + crossCount, testCases };
  }

  if (testCases.length > 0) {
    const passed = testCases.filter((c) => c.status === 'PASS').length;
    const failed = testCases.filter((c) => c.status === 'FAIL').length;
    const skipped = testCases.filter((c) => c.status === 'SKIP').length;
    return { passed, failed, skipped, totalTests: testCases.length, testCases };
  }
  return null;
}

function buildTaskVerificationMeta(task: Record<string, unknown>) {
  return {
    targetFiles: Array.isArray(task.target_files)
      ? (task.target_files as unknown[]).map(String)
      : undefined,
    verificationMethod:
      typeof task.verification_method === 'string' ? task.verification_method : undefined,
    acceptanceCriteria: Array.isArray(task.acceptance_criteria)
      ? (task.acceptance_criteria as unknown[]).map(String)
      : undefined,
    instructions: String(task.instructions ?? '')
  };
}

function isSubstantiveBackendFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 40) return false;
    const body = fs.readFileSync(filePath, 'utf8').trim();
    if (body.length < 40) return false;
    return /\b(?:createServer|listen|http|https|express|fastify|hono|koa|DatabaseSync|better-sqlite3|sqlite|fetch|req|res|router|routes?)\b/i.test(
      body
    );
  } catch {
    return false;
  }
}

function testsExerciseBackendTargets(
  workspacePath: string,
  testFiles: readonly string[],
  requiredTargets: readonly string[]
): boolean {
  const nonTestTargets = requiredTargets.filter(
    (rel) => !/(?:^|\/)[^/]+\.(?:test|spec)\.(?:js|mjs|cjs|ts)$/i.test(rel)
  );
  const targetBasenames = nonTestTargets.map((t) => path.basename(t).toLowerCase());
  for (const rel of testFiles) {
    try {
      const text = fs.readFileSync(path.join(workspacePath, rel), 'utf8');
      const referencesTarget =
        targetBasenames.length === 0 || targetBasenames.some((base) => text.toLowerCase().includes(base));
      const invokesHttpOrServer = /\b(?:fetch\(|http\.request|http\.get|createServer|listen\(|127\.0\.0\.1|localhost|spawn\(|DatabaseSync|sqlite|\/api\/)\b/i.test(
        text
      );
      if (referencesTarget && invokesHttpOrServer) {
        return true;
      }
    } catch {
      // ignore unreadable test file
    }
  }
  return false;
}

function resolveFrameworkTestCommand(
  workspaceRoot: string,
  relTestFile: string
): { supported: boolean; command?: string; args?: string[]; displayCmd: string; reason?: string } {
  if (NODE_RUNNABLE_TEST_RE.test(relTestFile)) {
    const args = ['--test', '--test-reporter=tap', relTestFile];
    return {
      supported: true,
      command: process.execPath,
      args,
      displayCmd: `node ${args.join(' ')}`
    };
  }
  if (TSX_TEST_RE.test(relTestFile)) {
    const binExt = process.platform === 'win32' ? '.cmd' : '';
    const localVitest = path.join(workspaceRoot, 'node_modules', '.bin', `vitest${binExt}`);
    if (fs.existsSync(localVitest)) {
      const args = ['run', relTestFile];
      return {
        supported: true,
        command: localVitest,
        args,
        displayCmd: `vitest ${args.join(' ')}`
      };
    }
    const localTsx = path.join(workspaceRoot, 'node_modules', '.bin', `tsx${binExt}`);
    if (fs.existsSync(localTsx)) {
      const args = ['--test', '--test-reporter=tap', relTestFile];
      return {
        supported: true,
        command: localTsx,
        args,
        displayCmd: `tsx ${args.join(' ')}`
      };
    }
    return {
      supported: false,
      displayCmd: `unrun ${relTestFile}`,
      reason: `TSX/JSX test "${relTestFile}" requires a local vitest or tsx runner in workspace node_modules.`
    };
  }
  return {
    supported: false,
    displayCmd: `unrun ${relTestFile}`,
    reason: `No supported local test runner found for "${relTestFile}".`
  };
}

interface SingleSuiteRunOutcome {
  file: string;
  command: string;
  ran: boolean;
  timedOut: boolean;
  passed: number;
  failed: number;
  skipped: number;
  testCases: TestCaseIdentity[];
  outputSummary: string;
  errorReason?: string;
  sandboxRunMeta?: {
    ok: boolean;
    timedOut: boolean;
    exitCode: number | null;
    cleanupConfirmed: boolean;
    error?: string | null;
  };
}

function runSingleTestSuiteSync(
  resolvedRoot: string,
  tf: string,
  timeoutMs: number,
  sandbox?: { enabled: boolean; launcherPathOverride?: string | null; readonlyDirs?: string[] }
): SingleSuiteRunOutcome {
  const spec = resolveFrameworkTestCommand(resolvedRoot, tf);
  if (!spec.supported || !spec.command || !spec.args) {
    return {
      file: tf,
      command: spec.displayCmd,
      ran: false,
      timedOut: false,
      passed: 0,
      failed: 0,
      skipped: 0,
      testCases: [],
      outputSummary: spec.reason ?? `Skipped unsupported runner for ${tf}`,
      errorReason: spec.reason
    };
  }
  const cleanTestEnv = { ...process.env };
  delete cleanTestEnv.NODE_TEST_CONTEXT;
  delete cleanTestEnv.NODE_CHANNEL_FD;
  if (sandbox?.enabled) {
    const isNodeExe = path.basename(spec.command).toLowerCase() === 'node.exe' || path.basename(spec.command).toLowerCase() === 'node';
    const hasTestFlag = spec.args.includes('--test');
    const sbArgs = isNodeExe
      ? [
          '--preserve-symlinks',
          '--preserve-symlinks-main',
          ...(hasTestFlag && !spec.args.some((a) => a.startsWith('--test-isolation')) ? ['--test-isolation=none'] : []),
          ...spec.args
        ]
      : spec.args;
    const sbRes = runInWindowsSandbox({
      executable: spec.command,
      args: sbArgs,
      cwd: resolvedRoot,
      writableDirs: [resolvedRoot],
      readonlyDirs: sandbox.readonlyDirs,
      allowNetwork: false,
      timeoutMs,
      launcherPathOverride: sandbox.launcherPathOverride
    });
    const sandboxRunMeta = {
      ok: sbRes.ok,
      timedOut: sbRes.timedOut,
      exitCode: sbRes.exitCode,
      cleanupConfirmed: Boolean(sbRes.ok && !sbRes.timedOut),
      error: sbRes.error
    };
    if (!sbRes.ok) {
      return {
        file: tf,
        command: spec.displayCmd,
        ran: false,
        timedOut: sbRes.timedOut,
        passed: 0,
        failed: 1,
        skipped: 0,
        testCases: [],
        outputSummary: `${tf}: sandbox execution failed (${sbRes.error ?? 'unknown error'})`,
        errorReason: `Sandboxed test execution failed in ${tf}: ${sbRes.error ?? 'unknown error'}`,
        sandboxRunMeta
      };
    }
    const counts = parseNodeTestSummary(sbRes.stdout);
    if (!counts) {
      return {
        file: tf,
        command: spec.displayCmd,
        ran: true,
        timedOut: sbRes.timedOut,
        passed: 0,
        failed: 1,
        skipped: 0,
        testCases: [],
        outputSummary: `${tf}: no parseable TAP/test output`,
        errorReason: `Test file ${tf} emitted no parseable TAP/node:test counts.`,
        sandboxRunMeta
      };
    }
    return {
      file: tf,
      command: spec.displayCmd,
      ran: true,
      timedOut: sbRes.timedOut,
      passed: counts.passed,
      failed: counts.failed,
      skipped: counts.skipped,
      testCases: counts.testCases.map((c) => ({ ...c, file: tf })),
      outputSummary: `${tf}: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped (AppContainer)`,
      sandboxRunMeta
    };
  }
  try {
    const stdout = execFileSync(spec.command, spec.args, {
      cwd: resolvedRoot,
      env: cleanTestEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: spec.command.endsWith('.cmd'),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const counts = parseNodeTestSummary(stdout);
    if (!counts) {
      return {
        file: tf,
        command: spec.displayCmd,
        ran: true,
        timedOut: false,
        passed: 0,
        failed: 1,
        skipped: 0,
        testCases: [],
        outputSummary: `${tf}: no parseable TAP/test output`,
        errorReason: `Test file ${tf} emitted no parseable TAP/node:test counts.`
      };
    }
    return {
      file: tf,
      command: spec.displayCmd,
      ran: true,
      timedOut: false,
      passed: counts.passed,
      failed: counts.failed,
      skipped: counts.skipped,
      testCases: counts.testCases.map((c) => ({ ...c, file: tf })),
      outputSummary: `${tf}: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean; signal?: string };
    const timedOut = Boolean(e?.killed || /ETIMEDOUT|timed out/i.test(String(e?.message ?? '')));
    const rawOut = `${String(e?.stdout ?? '')}\n${String(e?.stderr ?? '')}`;
    const counts = parseNodeTestSummary(rawOut);
    if (counts && !timedOut) {
      return {
        file: tf,
        command: spec.displayCmd,
        ran: true,
        timedOut: false,
        passed: counts.passed,
        failed: Math.max(1, counts.failed),
        skipped: counts.skipped,
        testCases: counts.testCases.map((c) => ({ ...c, file: tf })),
        outputSummary: `${tf} failed (${counts.passed} passed, ${Math.max(1, counts.failed)} failed)`,
        errorReason: `Tests failed in ${tf}`
      };
    }
    return {
      file: tf,
      command: spec.displayCmd,
      ran: !timedOut,
      timedOut,
      passed: 0,
      failed: timedOut ? 0 : 1,
      skipped: 0,
      testCases: [],
      outputSummary: `${tf} ${timedOut ? 'timed out' : 'failed'}: ${String(e?.message ?? err).slice(0, 180)}`,
      errorReason: `${timedOut ? 'Timed out' : 'Failed'} in ${tf}: ${String(e?.message ?? err).slice(0, 180)}`
    };
  }
}

type VerificationSandbox = {
  enabled: boolean;
  launcherPathOverride?: string | null;
  readonlyDirs?: string[];
  evidenceContext?: SandboxExecutionOptions['evidenceContext'];
  onEvidence?: (evidence: ExecutionPolicyEvidence) => void;
};

async function runSingleTestSuiteAsync(
  resolvedRoot: string,
  tf: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
  sandbox?: VerificationSandbox
): Promise<SingleSuiteRunOutcome> {
  const spec = resolveFrameworkTestCommand(resolvedRoot, tf);
  if (!spec.supported || !spec.command || !spec.args) {
    return {
      file: tf,
      command: spec.displayCmd,
      ran: false,
      timedOut: false,
      passed: 0,
      failed: 0,
      skipped: 0,
      testCases: [],
      outputSummary: spec.reason ?? `Unsupported runner for ${tf}`,
      errorReason: spec.reason
    };
  }
  if (abortSignal?.aborted) {
    return {
      file: tf,
      command: spec.displayCmd,
      ran: false,
      timedOut: true,
      passed: 0,
      failed: 0,
      skipped: 0,
      testCases: [],
      outputSummary: `${tf}: cancelled before execution`,
      errorReason: `Cancelled before running ${tf}`
    };
  }

  const cleanTestEnv = { ...process.env };
  delete cleanTestEnv.NODE_TEST_CONTEXT;
  delete cleanTestEnv.NODE_CHANNEL_FD;

  if (sandbox?.enabled) {
    const isNodeExe =
      path.basename(spec.command!).toLowerCase() === 'node.exe' ||
      path.basename(spec.command!).toLowerCase() === 'node';
    const hasTestFlag = spec.args!.includes('--test');
    const sbArgs = isNodeExe
      ? [
          '--preserve-symlinks',
          '--preserve-symlinks-main',
          ...(hasTestFlag && !spec.args!.some((a) => a.startsWith('--test-isolation')) ? ['--test-isolation=none'] : []),
          ...spec.args!
        ]
      : spec.args!;
    const sbRes = await runInWindowsSandboxAsync({
      executable: spec.command!,
      args: sbArgs,
      cwd: resolvedRoot,
      writableDirs: [resolvedRoot],
      readonlyDirs: sandbox.readonlyDirs,
      allowNetwork: false,
      timeoutMs: Math.max(1000, timeoutMs),
      abortSignal,
      launcherPathOverride: sandbox.launcherPathOverride,
      evidenceContext: sandbox.evidenceContext
    });
    if (sbRes.ok && sbRes.evidence && sbRes.jobObjectEnforced && !sbRes.networkAllowed &&
        sbRes.cleanupOk && sbRes.processTreeKilledOnClose) sandbox.onEvidence?.(sbRes.evidence);
    if (!sbRes.ok) {
      return {
        file: tf,
        command: spec.displayCmd,
        ran: false,
        timedOut: sbRes.timedOut,
        passed: 0,
        failed: 1,
        skipped: 0,
        testCases: [],
        outputSummary: `${tf}: sandbox execution failed (${sbRes.error ?? 'unknown error'})`,
        errorReason: `Sandboxed test execution failed in ${tf}: ${sbRes.error ?? 'unknown error'}`
      };
    }
    const counts = parseNodeTestSummary(sbRes.stdout);
    if (!counts) {
      const detail = (sbRes.stderr || sbRes.stdout || 'no parseable TAP/test output').trim().slice(0, 160);
      return {
        file: tf,
        command: spec.displayCmd,
        ran: true,
        timedOut: sbRes.timedOut,
        passed: 0,
        failed: 1,
        skipped: 0,
        testCases: [],
        outputSummary: `${tf} failed (${detail})`,
        errorReason: `Tests failed or produced unparseable output in ${tf}: ${detail}`
      };
    }
    return {
      file: tf,
      command: spec.displayCmd,
      ran: true,
      timedOut: sbRes.timedOut,
      passed: counts.passed,
      failed: counts.failed,
      skipped: counts.skipped,
      testCases: counts.testCases.map((c) => ({ ...c, file: tf })),
      outputSummary: `${tf}: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped (AppContainer)`,
      sandboxRunMeta: {
        ok: sbRes.ok,
        timedOut: sbRes.timedOut,
        exitCode: sbRes.exitCode,
        cleanupConfirmed: Boolean(sbRes.ok && !sbRes.timedOut),
        error: sbRes.error
      }
    };
  }

  return await new Promise<SingleSuiteRunOutcome>((resolvePromise) => {
    const child = spawn(spec.command!, spec.args!, {
      cwd: resolvedRoot,
      env: cleanTestEnv,
      shell: spec.command!.endsWith('.cmd'),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const killChild = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore kill error
      }
    };

    const onAbort = () => {
      timedOut = true;
      killChild();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, Math.max(1000, timeoutMs));
    timer.unref?.();

    child.stdout?.on('data', (d) => {
      stdout += Buffer.isBuffer(d) ? d.toString('utf8') : String(d);
    });
    child.stderr?.on('data', (d) => {
      stderr += Buffer.isBuffer(d) ? d.toString('utf8') : String(d);
    });

    const finalize = (code: number | null, errObj?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      const rawOut = `${stdout}\n${stderr}`;
      const counts = parseNodeTestSummary(rawOut);
      if (timedOut) {
        resolvePromise({
          file: tf,
          command: spec.displayCmd,
          ran: true,
          timedOut: true,
          passed: 0,
          failed: 0,
          skipped: 0,
          testCases: [],
          outputSummary: `${tf}: timed out/cancelled after ${timeoutMs}ms`,
          errorReason: `${tf} timed out or cancelled before completion.`
        });
        return;
      }
      if (code === 0 && counts) {
        resolvePromise({
          file: tf,
          command: spec.displayCmd,
          ran: true,
          timedOut: false,
          passed: counts.passed,
          failed: counts.failed,
          skipped: counts.skipped,
          testCases: counts.testCases.map((c) => ({ ...c, file: tf })),
          outputSummary: `${tf}: ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`
        });
        return;
      }
      if (counts) {
        resolvePromise({
          file: tf,
          command: spec.displayCmd,
          ran: true,
          timedOut: false,
          passed: counts.passed,
          failed: Math.max(code === 0 ? 0 : 1, counts.failed),
          skipped: counts.skipped,
          testCases: counts.testCases.map((c) => ({ ...c, file: tf })),
          outputSummary: `${tf}: ${counts.passed} passed, ${Math.max(1, counts.failed)} failed`,
          errorReason: `Tests failed in ${tf}`
        });
        return;
      }
      const errDetail = errObj?.message ?? (stderr.trim() || `exit code ${code}`);
      resolvePromise({
        file: tf,
        command: spec.displayCmd,
        ran: true,
        timedOut: false,
        passed: 0,
        failed: 1,
        skipped: 0,
        testCases: [],
        outputSummary: `${tf} failed (${errDetail.slice(0, 160)})`,
        errorReason: `Tests failed or produced unparseable output in ${tf}: ${errDetail.slice(0, 160)}`
      });
    };

    child.on('error', (err) => finalize(1, err));
    child.on('close', (code) => finalize(code));
  });
}

async function runAllWorkspaceTestSuitesAsync(params: {
  resolvedRoot: string;
  testFiles: readonly string[];
  perSuiteTimeoutMs: number;
  overallBudgetMs: number;
  concurrency?: number;
  /** Explicit opt-in required to bypass assertSecureCliExecution('antigravity'). */
  allowExplicitLegacyRecovery?: boolean;
  abortSignal?: AbortSignal;
  sandbox?: VerificationSandbox;
}): Promise<{
  executedTestFiles: string[];
  unrunTestFiles: string[];
  timedOutTestFiles: string[];
  commandsExecuted: string[];
  checkedOutputs: string[];
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  testCases: TestCaseIdentity[];
}> {
  const deadlineMs = Date.now() + Math.max(2_000, params.overallBudgetMs);
  const maxConc = Math.max(1, Math.min(4, params.concurrency ?? 4));
  const outcomes: Array<SingleSuiteRunOutcome | null> = new Array(params.testFiles.length).fill(null);
  let nextIdx = 0;

  const worker = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= params.testFiles.length) break;
      const tf = params.testFiles[idx];
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs < 500 || params.abortSignal?.aborted) {
        outcomes[idx] = {
          file: tf,
          command: `unrun ${tf}`,
          ran: false,
          timedOut: true,
          passed: 0,
          failed: 0,
          skipped: 0,
          testCases: [],
          outputSummary: `${tf}: unrun (overall verification budget exhausted or cancelled)`,
          errorReason: `Overall verification budget exhausted before running ${tf}`
        };
        continue;
      }
      const suiteBudget = Math.min(params.perSuiteTimeoutMs, remainingMs);
      outcomes[idx] = await runSingleTestSuiteAsync(
        params.resolvedRoot,
        tf,
        suiteBudget,
        params.abortSignal,
        params.sandbox
      );
    }
  };

  await Promise.all(Array.from({ length: Math.min(maxConc, Math.max(1, params.testFiles.length)) }, () => worker()));

  const executedTestFiles: string[] = [];
  const unrunTestFiles: string[] = [];
  const timedOutTestFiles: string[] = [];
  const commandsExecuted: string[] = [];
  const checkedOutputs: string[] = [];
  const testCases: TestCaseIdentity[] = [];
  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  for (const out of outcomes) {
    if (!out) continue;
    checkedOutputs.push(out.outputSummary);
    if (out.ran) {
      executedTestFiles.push(out.file);
      commandsExecuted.push(out.command);
    }
    if (out.timedOut) {
      timedOutTestFiles.push(out.file);
    }
    if (!out.ran) {
      unrunTestFiles.push(out.file);
    }
    passedCount += out.passed;
    failedCount += out.failed;
    skippedCount += out.skipped;
    for (const tc of out.testCases) {
      testCases.push(tc);
    }
  }

  return {
    executedTestFiles,
    unrunTestFiles,
    timedOutTestFiles,
    commandsExecuted,
    checkedOutputs,
    passedCount,
    failedCount,
    skippedCount,
    testCases
  };
}

/**
 * Zero-token deterministic local test verification for retries/recovery when working app + test files already exist.
 * Discovers ALL workspace files without 40-entry or 20-test-file truncation and enforces exact ran coverage.
 */
export function runDeterministicWorkspaceVerification(
  workspacePath: string,
  existingFiles: readonly string[],
  timeoutMs = 15_000,
  taskMeta?: {
    targetFiles?: readonly string[];
    verificationMethod?: string;
    acceptanceCriteria?: readonly string[];
    instructions?: string;
  },
  sandbox?: { enabled: boolean; launcherPathOverride?: string | null; readonlyDirs?: string[] }
): {
  verified: boolean;
  summary?: string;
  commandsExecuted?: string[];
  executedTestFiles?: string[];
  unrunTestFiles?: string[];
  timedOutTestFiles?: string[];
  testResults?: string;
  passedTests?: number;
  failedTests?: number;
  skippedTests?: number;
  testCases?: TestCaseIdentity[];
  failureHint?: string;
  sandboxTelemetry?: {
    startedAt: string;
    endedAt: string;
    sandboxRunCount: number;
    allRunsOk: boolean;
    allCleanupConfirmed: boolean;
    isolationInitResult: 'ok' | 'failed';
    processTreeEnforcementResult: 'ok' | 'failed';
    violationCount: number;
    violationDetails: string[];
  };
} {
  const resolvedRoot = fs.realpathSync(workspacePath);
  const discovered = discoverAllAuthorizedWorkspaceFiles(resolvedRoot);
  const effectiveFiles = discovered.allFiles.length > 0 ? discovered.allFiles : existingFiles;
  const requiredTargets = Array.isArray(taskMeta?.targetFiles)
    ? taskMeta.targetFiles.map((f) => String(f ?? '').replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean)
    : [];
  const targetRes =
    requiredTargets.length > 0
      ? resolveSafeTargetPatterns(resolvedRoot, requiredTargets, effectiveFiles)
      : null;
  if (targetRes) {
    if (targetRes.rejectedUnsafePaths.length > 0) {
      return {
        verified: false,
        failureHint: `Unsafe target path(s) rejected (traversal or external symlink): ${targetRes.rejectedUnsafePaths.join(', ')}`
      };
    }
    if (targetRes.missingLiteralFiles.length > 0) {
      return {
        verified: false,
        failureHint: `Required target file "${targetRes.missingLiteralFiles[0]}" does not exist yet in workspace.`
      };
    }
    if (targetRes.emptyLiteralFiles.length > 0) {
      return {
        verified: false,
        failureHint: `Required target file "${targetRes.emptyLiteralFiles[0]}" is empty (0 non-whitespace bytes).`
      };
    }
    if (targetRes.unmatchedPatterns.length > 0) {
      return {
        verified: false,
        failureHint: `Wildcard target pattern(s) matched no workspace files: ${targetRes.unmatchedPatterns.join(', ')}.`
      };
    }
  }

  const combinedTaskContext = [
    taskMeta?.verificationMethod ?? '',
    taskMeta?.instructions ?? '',
    ...(Array.isArray(taskMeta?.acceptanceCriteria) ? taskMeta.acceptanceCriteria : [])
  ].join(' ');
  const requiresBackendVerification =
    taskMeta?.verificationMethod === 'http_api_and_db_restart' ||
    (taskMeta?.verificationMethod !== 'browser_dom_and_a11y' &&
      /\b(?:rest|sqlite|database|api|server|orders?|stock|persist)\b/i.test(combinedTaskContext));
  if (requiresBackendVerification && requiredTargets.length === 0) {
    return {
      verified: false,
      failureHint: 'Backend/persistence task requires target_files and full API verification rather than generic existing-test skip.'
    };
  }

  const testFiles = effectiveFiles.filter((rel) => TEST_FILE_PATTERN_RE.test(rel));
  const appFiles = effectiveFiles.filter((rel) => !TEST_FILE_PATTERN_RE.test(rel));
  if (testFiles.length === 0 || appFiles.length === 0) {
    return { verified: false };
  }

  if (requiresBackendVerification) {
    const layoutCheck = reconcileBackendTargetLayout(resolvedRoot, requiredTargets, effectiveFiles);
    if (!layoutCheck.ok) {
      return {
        verified: false,
        failureHint: layoutCheck.reason
      };
    }
    const resolvedForTests = targetRes && targetRes.expandedFiles.length > 0 ? targetRes.expandedFiles : requiredTargets;
    if (!testsExerciseBackendTargets(resolvedRoot, testFiles, resolvedForTests)) {
      return {
        verified: false,
        failureHint: `Existing tests (${testFiles.join(', ')}) do not exercise backend targets or HTTP/persistence endpoints (${requiredTargets.join(', ')}).`
      };
    }
  }

  let totalPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  const collectedCases: TestCaseIdentity[] = [];
  const commandsExecuted: string[] = [];
  const executedTestFiles: string[] = [];
  const unrunTestFiles: string[] = [];
  const timedOutTestFiles: string[] = [];
  const failureHints: string[] = [];
  const sbStartedAt = new Date().toISOString();
  let sandboxRunCount = 0;
  let allSandboxRunsOk = true;
  let allSandboxCleanupConfirmed = true;
  const sandboxViolations: string[] = [];

  for (const tf of testFiles) {
    const res = runSingleTestSuiteSync(resolvedRoot, tf, timeoutMs, sandbox);
    if (res.sandboxRunMeta) {
      sandboxRunCount += 1;
      if (!res.sandboxRunMeta.ok) {
        allSandboxRunsOk = false;
        sandboxViolations.push(`${tf}: ${res.sandboxRunMeta.error ?? 'sandbox_run_failed'}`);
      }
      if (!res.sandboxRunMeta.cleanupConfirmed) {
        allSandboxCleanupConfirmed = false;
      }
    }
    if (res.ran) {
      executedTestFiles.push(tf);
      commandsExecuted.push(res.command);
    } else {
      unrunTestFiles.push(tf);
    }
    if (res.timedOut) {
      timedOutTestFiles.push(tf);
    }
    totalPassed += res.passed;
    totalFailed += res.failed;
    totalSkipped += res.skipped;
    for (const c of res.testCases) {
      collectedCases.push(c);
    }
    if (res.errorReason) {
      failureHints.push(res.errorReason);
    }
  }

  const allFilesVerified =
    unrunTestFiles.length === 0 &&
    timedOutTestFiles.length === 0 &&
    failureHints.length === 0 &&
    executedTestFiles.length === testFiles.length &&
    totalFailed === 0 &&
    totalPassed > 0 &&
    totalSkipped === 0;

  if (allFilesVerified) {
    const sbEndedAt = new Date().toISOString();
    return {
      verified: true,
      summary: `Verification-only recovery passed across all ${executedTestFiles.length} test file(s) (${appFiles.slice(0, 8).join(', ')}) without modifying code.`,
      commandsExecuted,
      executedTestFiles,
      unrunTestFiles: [],
      timedOutTestFiles: [],
      testResults: `${totalPassed} passed, 0 failed across ${executedTestFiles.length} executed file(s): ${executedTestFiles.join(', ')}`,
      passedTests: totalPassed,
      failedTests: 0,
      skippedTests: 0,
      testCases: collectedCases,
      sandboxTelemetry:
        sandbox?.enabled && sandboxRunCount > 0
          ? {
              startedAt: sbStartedAt,
              endedAt: sbEndedAt,
              sandboxRunCount,
              allRunsOk: allSandboxRunsOk,
              allCleanupConfirmed: allSandboxCleanupConfirmed,
              isolationInitResult: allSandboxRunsOk ? 'ok' : 'failed',
              processTreeEnforcementResult: allSandboxRunsOk && allSandboxCleanupConfirmed ? 'ok' : 'failed',
              violationCount: sandboxViolations.length,
              violationDetails: sandboxViolations
            }
          : undefined
    };
  }
  return {
    verified: false,
    commandsExecuted,
    executedTestFiles,
    unrunTestFiles,
    timedOutTestFiles,
    passedTests: totalPassed,
    failedTests: totalFailed,
    skippedTests: totalSkipped,
    testCases: collectedCases,
    failureHint:
      failureHints[0] ??
      (totalPassed === 0 && totalSkipped > 0
        ? `Existing test run only skipped tests (${totalSkipped} skipped, 0 passed); skipped tests cannot satisfy verification.`
        : `Incomplete or failing test coverage (${executedTestFiles.length}/${testFiles.length} ran, ${totalPassed} passed, ${totalFailed} failed, ${totalSkipped} skipped).`)
  };
}

const CASE_INSENSITIVE_REQ_RE = /\b(?:ignor(?:e|ing)\s+case|case[- ]insensitive|regardless\s+of\s+case)\b/i;

function extractRelativeImportTargets(rawCode: string): string[] {
  const specs = new Set<string>();
  const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawCode)) !== null) {
    specs.add(m[1]);
  }
  return Array.from(specs);
}

function extractCandidateObjectKeys(rawCode: string): string[] {
  const stripped = stripImportsAndComments(rawCode);
  const keys = new Set<string>();
  const propRe = /\b([A-Za-z_][A-Za-z0-9_]{1,24})\s*:/g;
  let m: RegExpExecArray | null;
  while ((m = propRe.exec(stripped)) !== null) {
    const k = m[1];
    if (k !== 'default' && k !== 'function' && k !== 'return' && k !== 'type') keys.add(k);
  }
  for (const fallback of ['name', 'title', 'label', 'text', 'heading', 'category', 'description']) {
    keys.add(fallback);
  }
  return Array.from(keys).slice(0, 24);
}

async function runIsolatedCaseSensitivitySearchProbe(params: {
  workspacePath: string;
  candidateFiles: Array<{ relTestFile: string; rawTestFile: string; preferredFns: string[] }>;
  sandbox?: { enabled: boolean; launcherPathOverride?: string | null; readonlyDirs?: string[] };
}): Promise<{ status: 'passed' | 'failed' | 'unavailable'; fnName?: string; reason?: string }> {
  let canonicalRoot: string;
  try {
    canonicalRoot = fs.realpathSync(params.workspacePath);
  } catch {
    return { status: 'unavailable', reason: 'Workspace root unavailable for isolated runtime search probe.' };
  }

  const probeScript = `
    const spec = JSON.parse(process.env.DEVBRIDGE_SEARCH_PROBE_SPEC || '{}');
    const mod = await import(spec.moduleUrl);
    const callables = [];
    const seen = new Set();
    const pushFn = (name, fn) => {
      if (typeof fn === 'function' && !seen.has(fn)) {
        seen.add(fn);
        callables.push({ name, fn });
      }
    };
    const roots = [mod];
    if (mod && typeof mod.default === 'object' && mod.default !== null) roots.push(mod.default);
    for (const pref of (spec.preferredFns || [])) {
      for (const r of roots) pushFn(pref, r?.[pref]);
    }
    for (const r of roots) {
      for (const [k, v] of Object.entries(r || {})) {
        if (/search|query|find|lookup|filter/i.test(k)) pushFn(k, v);
      }
    }
    if (typeof mod?.default === 'function') pushFn('default', mod.default);
    for (const r of roots) {
      for (const [k, v] of Object.entries(r || {})) pushFn(k, v);
    }

    const numericKeys = new Set(['id', 'price', 'cost', 'stock', 'qty', 'quantity', 'count', 'index', 'rating', 'year']);
    const stringKeys = (spec.candidateKeys || []).filter((k) => !numericKeys.has(k.toLowerCase()));
    const makeObj = (idVal, textVal) => {
      const o = { id: idVal, price: idVal * 10, stock: 5, inStock: true };
      for (const k of stringKeys) o[k] = textVal;
      if (!o.name) o.name = textVal;
      if (!o.title) o.title = textVal;
      return o;
    };
    const objAlpha = makeObj(1, 'DevAlphaProbe');
    const objBeta = makeObj(2, 'DevBetaProbe');
    const strAlpha = 'DevAlphaProbe';
    const strBeta = 'DevBetaProbe';

    const evalRes = (res) => {
      const list = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : Array.isArray(res?.results) ? res.results : null;
      if (!list) return null;
      const serialized = list.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)));
      return {
        count: list.length,
        hasAlpha: serialized.some((s) => s.includes('DevAlphaProbe')),
        hasBeta: serialized.some((s) => s.includes('DevBetaProbe'))
      };
    };

    const flipCase = (s) => s.split('').map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c.toLowerCase())).join('');
    const invokeSets = [
      { dataset: [objAlpha, objBeta], call: (fn, q) => fn([objAlpha, objBeta], q) },
      { dataset: [objAlpha, objBeta], call: (fn, q) => fn(q, [objAlpha, objBeta]) },
      { dataset: [objAlpha, objBeta], call: (fn, q) => fn([objAlpha, objBeta], { query: q }) },
      { dataset: [objAlpha, objBeta], call: (fn, q) => fn([objAlpha, objBeta], { q }) },
      { dataset: [strAlpha, strBeta], call: (fn, q) => fn([strAlpha, strBeta], q) },
      { dataset: [strAlpha, strBeta], call: (fn, q) => fn(q, [strAlpha, strBeta]) }
    ];

    let foundFailedCandidate = null;
    for (const { name, fn } of callables) {
      for (const inv of invokeSets) {
        for (const baseQ of ['DevAlpha', 'DevAlphaProbe']) {
          let baseOut = null;
          let negOut = null;
          try {
            baseOut = evalRes(await Promise.resolve(inv.call(fn, baseQ)));
            negOut = evalRes(await Promise.resolve(inv.call(fn, 'DevGammaProbe')));
          } catch {
            continue;
          }
          if (!baseOut || !negOut) continue;
          if (baseOut.count < 1 || !baseOut.hasAlpha || baseOut.hasBeta || negOut.count !== 0) continue;

          // Baseline search signature confirmed! Now probe lowercase, uppercase, and mixed case queries.
          const variants = [baseQ.toLowerCase(), baseQ.toUpperCase(), flipCase(baseQ)];
          let allVariantMatch = true;
          for (const vq of variants) {
            try {
              const out = evalRes(await Promise.resolve(inv.call(fn, vq)));
              if (!out || out.count !== baseOut.count || !out.hasAlpha || out.hasBeta) {
                allVariantMatch = false;
                break;
              }
            } catch {
              allVariantMatch = false;
              break;
            }
          }
          if (allVariantMatch) {
            console.log(JSON.stringify({ status: 'passed', fnName: name }));
            process.exit(0);
          }
          foundFailedCandidate = {
            status: 'failed',
            fnName: name,
            reason: 'Runtime search implementation ' + name + ' matched same-case query "' + baseQ + '" but failed case-varied probes.'
          };
          break;
        }
        if (foundFailedCandidate) break;
      }
      if (foundFailedCandidate) break;
    }

    if (foundFailedCandidate) {
      console.log(JSON.stringify(foundFailedCandidate));
    } else {
      console.log(JSON.stringify({ status: 'unavailable', reason: 'No matching exported search callable responded to baseline synthetic probe.' }));
    }
  `;

  const resolvedTargets = new Set<string>();
  let lastUnavailable = 'No locally imported search module found in test file.';

  for (const cand of params.candidateFiles) {
    const testAbs = path.resolve(canonicalRoot, cand.relTestFile);
    const imports = extractRelativeImportTargets(cand.rawTestFile);
    const candidateKeys = extractCandidateObjectKeys(cand.rawTestFile);
    for (const relSpec of imports) {
      const targetAbs = path.resolve(path.dirname(testAbs), relSpec);
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(targetAbs);
      } catch {
        continue;
      }
      if (realTarget !== canonicalRoot && !realTarget.startsWith(canonicalRoot + path.sep)) continue;
      if (!fs.statSync(realTarget).isFile() || resolvedTargets.has(realTarget)) continue;
      resolvedTargets.add(realTarget);

      const probeSpecJson = JSON.stringify({
        moduleUrl: pathToFileURL(realTarget).href,
        preferredFns: cand.preferredFns,
        candidateKeys
      });
      const res = params.sandbox?.enabled
        ? await (async () => {
            const sbRes = await runInWindowsSandboxAsync({
              executable: process.execPath,
              args: ['--preserve-symlinks', '--preserve-symlinks-main', '--input-type=module', '-e', probeScript],
              cwd: canonicalRoot,
              writableDirs: [canonicalRoot],
              readonlyDirs: params.sandbox?.readonlyDirs,
              allowNetwork: false,
              timeoutMs: 8000,
              launcherPathOverride: params.sandbox?.launcherPathOverride,
              env: { DEVBRIDGE_SEARCH_PROBE_SPEC: probeSpecJson }
            });
            if (!sbRes.ok) {
              return { status: 'unavailable' as const, reason: `Sandboxed module probe failed: ${sbRes.error ?? 'unknown error'}` };
            }
            const lines = sbRes.stdout.trim().split(/\r?\n/).filter(Boolean);
            for (let i = lines.length - 1; i >= 0; i -= 1) {
              try {
                const parsed = JSON.parse(lines[i]) as { status?: string; fnName?: string; reason?: string };
                if (parsed.status === 'passed' || parsed.status === 'failed' || parsed.status === 'unavailable') {
                  return { status: parsed.status as 'passed' | 'failed' | 'unavailable', fnName: parsed.fnName, reason: parsed.reason };
                }
              } catch {
                // ignore non-json
              }
            }
            return { status: 'unavailable' as const, reason: 'No JSON result from sandboxed module probe.' };
          })()
        : await new Promise<{ status: 'passed' | 'failed' | 'unavailable'; fnName?: string; reason?: string }>((resolve) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', probeScript], {
              cwd: canonicalRoot,
              stdio: ['ignore', 'pipe', 'pipe'],
              env: {
                PATH: process.env.PATH ?? '',
                ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
                DEVBRIDGE_SEARCH_PROBE_SPEC: probeSpecJson
              }
            });
        let stdout = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            try { child.kill(); } catch { /* ignore */ }
            resolve({ status: 'unavailable', reason: 'Runtime case-sensitivity search probe timed out.' });
          }
        }, 3000);
        child.stdout?.on('data', (d) => { stdout += String(d); });
        child.on('error', (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ status: 'unavailable', reason: err.message });
          }
        });
        child.on('close', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            try {
              const parsed = JSON.parse(lines[i]) as { status?: string; fnName?: string; reason?: string };
              if (parsed.status === 'passed' || parsed.status === 'failed' || parsed.status === 'unavailable') {
                resolve({ status: parsed.status, fnName: parsed.fnName, reason: parsed.reason });
                return;
              }
            } catch {
              // skip non-JSON line
            }
          }
          resolve({ status: 'unavailable', reason: 'Runtime search probe produced no parseable JSON output.' });
        });
      });

      if (res.status === 'passed') return res;
      if (res.status === 'failed') return res;
      if (res.reason) lastUnavailable = res.reason;
    }
  }

  return { status: 'unavailable', reason: lastUnavailable };
}

interface DomainCapabilityMatcher {
  name: string;
  reqRe: RegExp;
  testRe: RegExp;
  implRe: RegExp;
  verifyBehavior?: (ctx: {
    executedBlock: string;
    testTitle: string;
    sourceText: string;
  }) => { ok: boolean; reason?: string };
}

function stripImportsAndComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/^\s*import\s+[\s\S]*?\bfrom\s+['"][^'"]+['"]\s*;?/gm, ' ')
    .replace(/^\s*import\s+['"][^'"]+['"]\s*;?/gm, ' ')
    .replace(/\bimport\s*\(\s*['"][^'"]+['"]\s*\)/g, ' ');
}

function extractExecutedTestBlock(rawTestFile: string, testTitle: string): string {
  const cleanTitle = testTitle.trim();
  if (!rawTestFile) return '';
  if (cleanTitle) {
    const escaped = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const startRe = new RegExp(`\\b(?:test|it)(?:\\.(?:only|todo))?\\s*\\(\\s*(['"\`])${escaped}\\1`, 'm');
    const m = startRe.exec(rawTestFile);
    if (m) {
      let idx = m.index;
      let parenDepth = 0;
      let inStr: string | null = null;
      let escapedChar = false;
      for (; idx < rawTestFile.length; idx++) {
        const ch = rawTestFile[idx];
        if (inStr) {
          if (escapedChar) {
            escapedChar = false;
          } else if (ch === '\\') {
            escapedChar = true;
          } else if (ch === inStr) {
            inStr = null;
          }
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          inStr = ch;
          continue;
        }
        if (ch === '(') parenDepth += 1;
        else if (ch === ')') {
          parenDepth -= 1;
          if (parenDepth === 0) {
            return stripImportsAndComments(rawTestFile.slice(m.index, idx + 1));
          }
        }
      }
      return stripImportsAndComments(rawTestFile.slice(m.index));
    }
  }
  return stripImportsAndComments(rawTestFile);
}

const BUILTIN_ASSERTION_CALLEES = new Set([
  'test', 'it', 'describe', 'before', 'after', 'beforeEach', 'afterEach',
  'assert', 'equal', 'strictEqual', 'deepEqual', 'deepStrictEqual', 'notEqual',
  'ok', 'fail', 'match', 'rejects', 'throws', 'expect', 'toBe', 'toEqual',
  'Console', 'log', 'error', 'Number', 'String', 'Boolean', 'Array', 'Object'
]);

function extractInvokedCallees(code: string): string[] {
  const callees = new Set<string>();
  const re = /(?:^|[^.\w$])([a-zA-Z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const fn = m[1];
    if (!BUILTIN_ASSERTION_CALLEES.has(fn)) {
      callees.add(fn);
    }
  }
  return Array.from(callees);
}

function extractFunctionDefinitionBody(sourceText: string, fnName: string): string | null {
  const cleanSrc = stripImportsAndComments(sourceText);
  const esc = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockFnRe = new RegExp(`(?:function\\s+${esc}|const\\s+${esc}\\s*=|let\\s+${esc}\\s*=)[^;{=]*?(?:=>|\\))\\s*\\{`, 'm');
  const blockMatch = blockFnRe.exec(cleanSrc);
  if (blockMatch) {
    let i = blockMatch.index + blockMatch[0].length - 1;
    let depth = 0;
    for (; i < cleanSrc.length; i++) {
      if (cleanSrc[i] === '{') depth += 1;
      else if (cleanSrc[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          return cleanSrc.slice(blockMatch.index, i + 1);
        }
      }
    }
  }
  const exprFnRe = new RegExp(`(?:const|let|var)\\s+${esc}\\s*=\\s*(?:\\([^)]*\\)|[a-zA-Z_$][\\w$]*)\\s*=>\\s*([^;\\n}]+)`, 'm');
  const exprMatch = exprFnRe.exec(cleanSrc);
  if (exprMatch) {
    return exprMatch[0];
  }
  return null;
}

function hasExecutableAssertion(executedBlock: string): boolean {
  return /\b(?:assert(?:\.[a-zA-Z_$][\w$]*)?|expect|should|strictEqual|deepEqual|deepStrictEqual|notEqual|toEqual|toBe|toContain|toMatch)\b/i.test(
    executedBlock
  );
}

const CAPABILITY_MATCHERS: DomainCapabilityMatcher[] = [
  {
    name: 'addition',
    // Require arithmetic context and exclude e-commerce cart/wishlist/product item additions
    reqRe: /^(?!.*\b(?:cart|wishlist|favorite|comparison|compare)\b).*\b(?:add(?:ition|s|ing)?\s+(?:two|numbers?|integers?|values?)|(?:addition|arithmetic\s+sum|sum\s+of)\b|\badd\b(?![^.\n]*(?:cart|wishlist|favorite|product|item|address|additional)))/i,
    testRe: /\b(?:add(?:ition|s|ing)?|sum|plus)\b|\+/i,
    implRe: /\b(?:add(?:ition|s)?|sum|plus)\b[^;{]*\+|=>[^;\n]*\+|return\s+[^;\n]*\+/i,
    verifyBehavior: ({ executedBlock, sourceText }) => {
      if (!hasExecutableAssertion(executedBlock)) {
        return { ok: false, reason: 'Addition test block contains no executable assertion.' };
      }
      const callees = extractInvokedCallees(executedBlock);
      const inlinePlus = /\+\s*[a-zA-Z0-9_(]/.test(executedBlock);
      const calledAddBody = callees
        .map((fn) => extractFunctionDefinitionBody(sourceText, fn))
        .find((body) => body && /\+/.test(body) && !/=>\s*0\s*$/.test(body));
      if (!calledAddBody && !inlinePlus) {
        return { ok: false, reason: 'Passing addition test never invokes a non-stub addition implementation.' };
      }
      return { ok: true };
    }
  },
  {
    name: 'subtraction',
    reqRe: /\b(?:subtract(?:ion|s|ing)?|minus|arithmetic\s+difference)\b/i,
    testRe: /\b(?:sub(?:tract(?:ion|s|ing)?)?|minus|difference)\b|(?:\s-\s|[a-zA-Z0-9_)]\s*-\s*[a-zA-Z0-9_(])/i,
    implRe: /\b(?:sub(?:tract(?:ion)?)?|minus|difference)\b|=>[^;\n]*-|return\s+[^;\n]*-/i,
    verifyBehavior: ({ executedBlock, sourceText }) => {
      if (!hasExecutableAssertion(executedBlock)) {
        return { ok: false, reason: 'Subtraction test block contains no executable assertion.' };
      }
      const callees = extractInvokedCallees(executedBlock);
      const calledBodies = callees
        .map((fn) => ({ fn, body: extractFunctionDefinitionBody(sourceText, fn) }))
        .filter((x): x is { fn: string; body: string } => Boolean(x.body));
      const genuineSubImpl = calledBodies.some(
        ({ body }) => /-\s*[a-zA-Z0-9_(]/.test(body) && !/=>\s*0\s*$/.test(body) && !/return\s+0\s*;/.test(body)
      );
      const inlineSubExpr = /(?:assert|expect)[^;\n]*[a-zA-Z0-9_)]\s*-\s*[a-zA-Z0-9_(]/i.test(executedBlock);
      if (!genuineSubImpl && !inlineSubExpr) {
        return { ok: false, reason: 'Passing test never executes a real subtraction implementation (unused import or constant zero stub detected).' };
      }
      const assertsZeroOnly =
        /assert\.(?:equal|strictEqual)\s*\([^,]+,\s*0\s*\)/i.test(executedBlock) &&
        !/assert\.(?:equal|strictEqual)\s*\([^,]+,\s*-?[1-9][0-9]*\s*\)/i.test(executedBlock);
      if (assertsZeroOnly) {
        return { ok: false, reason: 'Subtraction assertion only checked zero output; verify a non-zero difference.' };
      }
      return { ok: true };
    }
  },
  {
    name: 'multiplication',
    // Avoid matching e-commerce "product catalog" / "product search" / "shipping times" / "real-time"
    reqRe: /\b(?:multipl(?:y|ication|ies|ying)|arithmetic\s+product|product\s+of\s+(?:two|numbers?|integers?|values?)|times\s+table)\b/i,
    testRe: /\b(?:mul(?:tipl(?:y|ication|ies|ying))?|arithmetic\s+product)\b|\*/i,
    implRe: /\b(?:mul(?:tiply)?)\b[^;{]*\*|=>[^;\n]*\*|return\s+[^;\n]*\*/i,
    verifyBehavior: ({ executedBlock, sourceText }) => {
      if (!hasExecutableAssertion(executedBlock)) {
        return { ok: false, reason: 'Multiplication test block contains no executable assertion.' };
      }
      const callees = extractInvokedCallees(executedBlock);
      const genuineMul = callees
        .map((fn) => extractFunctionDefinitionBody(sourceText, fn))
        .some((body) => Boolean(body && /\*/.test(body) && !/=>\s*0\s*$/.test(body)));
      if (!genuineMul && !/(?:assert|expect)[^;\n]*\*/i.test(executedBlock)) {
        return { ok: false, reason: 'Passing test never invokes a real multiplication implementation.' };
      }
      return { ok: true };
    }
  },
  {
    name: 'division',
    reqRe: /\b(?:divi(?:de|sion|ding)|quotient)\b/i,
    testRe: /\b(?:div(?:i(?:de|sion|ding))?|quotient)\b|(?:\s\/\s|[a-zA-Z0-9_)]\s*\/\s*[1-9a-zA-Z_(])/i,
    implRe: /\b(?:div(?:ide|ision)?|quotient)\b[^;{]*\/|=>[^;\n]*\//i,
    verifyBehavior: ({ executedBlock, sourceText }) => {
      if (!hasExecutableAssertion(executedBlock)) {
        return { ok: false, reason: 'Division test block contains no executable assertion.' };
      }
      const callees = extractInvokedCallees(executedBlock);
      const genuineDiv = callees
        .map((fn) => extractFunctionDefinitionBody(sourceText, fn))
        .some((body) => Boolean(body && /\/(?![/*])/.test(body)));
      if (!genuineDiv && !/(?:assert|expect)[^;\n]*\/(?![/*])/i.test(executedBlock)) {
        return { ok: false, reason: 'Passing test never invokes a real division implementation.' };
      }
      return { ok: true };
    }
  },
  {
    name: 'clear_reset',
    reqRe: /\b(?:clear button|reset button|\bclear\b.*\bdisplay\b)\b/i,
    testRe: /\b(?:clear|reset)\b/i,
    implRe: /\b(?:clear|reset)\b/i
  },
  {
    name: 'search',
    reqRe: /\b(?:search(?:ing)?|query|lookup)\b/i,
    testRe: /\b(?:search|query|find|lookup)\b/i,
    implRe: /\b(?:search|query|filter|includes|indexOf|match|toLowerCase)\b/i,
    verifyBehavior: ({ executedBlock, sourceText }) => {
      if (!hasExecutableAssertion(executedBlock)) {
        return { ok: false, reason: 'Search test block contains no executable assertion.' };
      }
      const callees = extractInvokedCallees(executedBlock);
      const invokedImpl = callees
        .map((fn) => extractFunctionDefinitionBody(sourceText, fn))
        .some((body) =>
          Boolean(body && /(?:\.filter\s*\(|includes\s*\(|indexOf\s*\(|match\s*\(|RegExp|\.test\s*\(|WHERE\s+)/i.test(body))
        );
      if (!invokedImpl && !/(?:\.filter\s*\(|includes\s*\()/i.test(sourceText)) {
        return { ok: false, reason: 'Search requirement lacks invoked filtering/query implementation.' };
      }
      // Require test assertion verifies filtering (either multiple candidate items or explicit match/exclude assertion)
      const assertsCollection = /(?:deepEqual|deepStrictEqual|toEqual|length|includes|not\.|!)/i.test(executedBlock);
      if (!assertsCollection) {
        return { ok: false, reason: 'Search assertion must verify matching item(s) and exclusion of non-matches.' };
      }
      return { ok: true };
    }
  },
  {
    name: 'filter',
    reqRe: /\b(?:filter(?:ing)?)\b/i,
    testRe: /\b(?:filter)\b/i,
    implRe: /\b(?:\.filter\(|category|minPrice|maxPrice)\b/i
  },
  {
    name: 'wishlist',
    reqRe: /\b(?:wishlist|favorites?|saved\s+items?)\b/i,
    testRe: /\b(?:wishlist|favorite|saved)\b/i,
    implRe: /\b(?:wishlist|favorite|saved)\b/i
  },
  {
    name: 'comparison',
    reqRe: /\b(?:compar(?:e|ison))\b/i,
    testRe: /\b(?:compar(?:e|ison))\b/i,
    implRe: /\b(?:compar(?:e|ison))\b/i
  },
  {
    name: 'cart',
    reqRe: /\b(?:shopping cart|add\s+to\s+cart|\bcart\b)\b/i,
    testRe: /\b(?:cart|cart_items|\/api\/cart)\b/i,
    implRe: /\b(?:cart|cart_items|\/api\/cart)\b/i
  },
  {
    name: 'checkout_orders',
    reqRe: /\b(?:checkout|place orders?|order history|\border\b)\b/i,
    testRe: /\b(?:checkout|orders?|\/api\/orders)\b/i,
    implRe: /\b(?:checkout|orders?|\/api\/orders)\b/i
  },
  {
    name: 'admin',
    reqRe: /\b(?:admin)\b/i,
    testRe: /\b(?:admin|rbac|role)\b/i,
    implRe: /\b(?:admin|rbac|x-role)\b/i
  }
];

const SIGNIFICANT_WORD_STOPWORDS = new Set([
  'the', 'and', 'with', 'from', 'that', 'this', 'must', 'should', 'will', 'into', 'across',
  'without', 'accurately', 'cleanly', 'properly', 'support', 'provide', 'implement', 'build',
  'create', 'user', 'users', 'system', 'feature', 'features', 'requirement', 'requirements',
  'module', 'using', 'local', 'only', 'real', 'demo', 'mode', 'make', 'sure', 'have', 'also',
  'when', 'each', 'every', 'both', 'all', 'any', 'over', 'under', 'after', 'before'
]);

function extractDistinguishingTokens(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !SIGNIFICANT_WORD_STOPWORDS.has(w));
  return Array.from(new Set(words)).slice(0, 6);
}

function readWorkspaceTextMap(workspacePath: string, relFiles: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of relFiles) {
    try {
      const full = path.join(workspacePath, rel);
      const st = fs.statSync(full);
      if (st.isFile() && st.size <= 512_000) {
        out.set(rel, fs.readFileSync(full, 'utf8'));
      }
    } catch {
      // ignore unreadable/binary file
    }
  }
  return out;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

async function startEphemeralWorkspaceStaticServer(
  workspacePath: string,
  entryHtmlRel: string
): Promise<{ url: string; close: () => Promise<void> }> {
  const canonicalRoot = fs.realpathSync(workspacePath);
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const server = http.createServer((req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      let reqRel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      if (!reqRel) reqRel = entryHtmlRel;
      const targetAbs = path.resolve(canonicalRoot, reqRel);
      const normTarget = process.platform === 'win32' ? targetAbs.toLowerCase() : targetAbs;
      if (normTarget !== normRoot && !normTarget.startsWith(`${normRoot}${sep}`)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (!fs.existsSync(targetAbs) || fs.statSync(targetAbs).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(targetAbs).toLowerCase();
      res.writeHead(200, { 'content-type': MIME_BY_EXT[ext] ?? 'application/octet-stream' });
      res.end(fs.readFileSync(targetAbs));
    } catch {
      res.writeHead(500);
      res.end('Server error');
    }
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/${entryHtmlRel.replace(/^\/+/, '')}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose()))
  };
}

function isEcommerceStoreBackendContext(
  workspacePath: string,
  task: Record<string, unknown>,
  briefSpec?: ProjectBriefSpec
): boolean {
  // Stage-aware scoping: only inspect requirements owned by THIS task (never project-wide future modules).
  const taskReqIds = new Set(
    Array.isArray(task.requirement_ids) ? task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean) : []
  );
  const ownedReqTexts =
    taskReqIds.size > 0
      ? (briefSpec?.requirements ?? []).filter((r) => taskReqIds.has(r.id)).map((r) => r.sourceText)
      : [];
  const combined = [
    String(task.title ?? ''),
    String(task.instructions ?? ''),
    ...ownedReqTexts
  ].join(' ');
  const mentionsEcommerce =
    /\b(?:\/api\/products|\/api\/cart|\/api\/orders|products?\b.*\bcart\b.*\border|e-?commerce|storefront)\b/i.test(
      combined
    );
  const serverFile = ['server.mjs', 'server.js', 'src/server.mjs', 'src/server.js', 'backend/src/server.mjs', 'backend/src/server.js']
    .map((f) => path.join(workspacePath, f))
    .find((p) => fs.existsSync(p));
  if (!mentionsEcommerce || !serverFile) return false;
  try {
    const body = fs.readFileSync(serverFile, 'utf8');
    return body.includes('/api/products') && body.includes('/api/orders');
  } catch {
    return false;
  }
}

function validateBackendTargetAndTests(
  workspacePath: string,
  targetFiles: readonly string[],
  testFiles: readonly string[]
): { ok: boolean; reason: string } {
  const layoutCheck = reconcileBackendTargetLayout(workspacePath, targetFiles);
  if (!layoutCheck.ok) {
    return { ok: false, reason: layoutCheck.reason };
  }
  const resolved = resolveSafeTargetPatterns(workspacePath, targetFiles);
  const expandedTargets = resolved.expandedFiles.length > 0 ? resolved.expandedFiles : targetFiles;
  if (!testsExerciseBackendTargets(workspacePath, testFiles, expandedTargets)) {
    return { ok: false, reason: 'Workspace tests do not exercise backend endpoints or persistence targets.' };
  }
  return { ok: true, reason: 'ok' };
}

async function runRuntimeTaskVerification(params: {
  workspacePath: string;
  task: Record<string, unknown>;
  briefSpec?: ProjectBriefSpec;
  attemptNumber: number;
  projectId: string;
  briefRevision: number;
  briefHash: string;
  commandsExecuted: string[];
  remainingBudgetMs?: number | null;
  /** Explicit opt-in required to bypass assertSecureCliExecution('antigravity'). */
  allowExplicitLegacyRecovery?: boolean;
  abortSignal?: AbortSignal;
  policyEvidence?: ExecutionPolicyEvidence | null;
  /** Authoritative project workspace ID when verification executes inside an isolated temp copy. */
  authorizedWorkspaceId?: string;
  /** Optional Windows AppContainer sandbox config for generated test & probe subprocesses. */
  sandbox?: VerificationSandbox;
  workRes: {
    passedTests: number;
    failedTests: number;
    testResults: string;
    modifiedFiles: string[];
  };
}): Promise<{
  evidence: Record<string, unknown>;
  verificationRunId: string;
  sourceFingerprint: string;
  runtimePassed: number;
  runtimeFailed: number;
  runtimeCommands: string[];
  runtimeTestResults: string;
}> {
  const discovered = discoverAllAuthorizedWorkspaceFiles(params.workspacePath);
  const testFiles = discovered.testFiles;
  const sourceFiles = discovered.sourceFiles;
  const fullFingerprint = computeWorkspaceSourceFingerprint(params.workspacePath);
  const targetFiles = Array.isArray(params.task.target_files)
    ? (params.task.target_files as unknown[]).map(String).filter(Boolean)
    : [];
  const taskClosure =
    targetFiles.length > 0
      ? collectWorkspaceDependencyClosure(params.workspacePath, targetFiles)
      : [];
  const taskFingerprint =
    taskClosure.length > 0
      ? computeWorkspaceSourceFingerprint(params.workspacePath, taskClosure)
      : fullFingerprint;
  const reqIds = Array.isArray(params.task.requirement_ids)
    ? (params.task.requirement_ids as unknown[]).map(String).filter(Boolean)
    : [];
  const localTaskId = String(params.task.id ?? params.task.task_id ?? params.task.task_key ?? '');
  const nowIso = new Date().toISOString();
  const verificationRunId = `vrun-${String(params.task.task_key ?? localTaskId)}-${params.attemptNumber}-${Date.now()}`;

  const overallBudgetMs =
    params.remainingBudgetMs !== undefined && params.remainingBudgetMs !== null && params.remainingBudgetMs > 0
      ? Math.min(180_000, params.remainingBudgetMs)
      : 90_000;

  const suiteRun = await runAllWorkspaceTestSuitesAsync({
    resolvedRoot: params.workspacePath,
    testFiles,
    perSuiteTimeoutMs: 15_000,
    overallBudgetMs,
    concurrency: 4,
    abortSignal: params.abortSignal,
    sandbox: params.sandbox
  });

  const collectedCases: TestCaseIdentity[] = [...suiteRun.testCases];
  const executedCommands: string[] = [...suiteRun.commandsExecuted];
  const checkedOutputs: string[] = [...suiteRun.checkedOutputs];
  let passedCount = suiteRun.passedCount;
  let failedCount = suiteRun.failedCount;
  const skippedCount = suiteRun.skippedCount;

  const testTexts = readWorkspaceTextMap(params.workspacePath, testFiles);
  const sourceTexts = readWorkspaceTextMap(params.workspacePath, sourceFiles);
  const combinedSourceText = Array.from(sourceTexts.values()).join('\n');

  let backendVerifiedResult: Awaited<ReturnType<typeof verifyRealBackendService>> | null = null;
  let foundationVerifiedResult: Awaited<ReturnType<typeof verifyBackendFoundation>> | null = null;
  const verMethod = String(params.task.verification_method ?? '');
  const taskNeedsBackend =
    verMethod === 'http_api_and_db_restart' ||
    reqIds.some((rid) => params.briefSpec?.requirements.find((r) => r.id === rid)?.category === 'backend');

  if (taskNeedsBackend && isEcommerceStoreBackendContext(params.workspacePath, params.task, params.briefSpec)) {
    const serverEntry = ['server.mjs', 'server.js', 'src/server.mjs', 'src/server.js'].find((f) =>
      fs.existsSync(path.join(params.workspacePath, f))
    );
    if (serverEntry) {
      backendVerifiedResult = await verifyRealBackendService({
        workspaceDir: params.workspacePath,
        serverCommand: process.execPath,
        serverArgs: [serverEntry],
        requireDemoPaymentSafety: true,
        sandbox: params.sandbox,
        requirePreventiveSandbox: Boolean(params.sandbox?.enabled)
      }).catch((err) => ({
        passed: false,
        executionMode: 'http-integration' as const,
        command: `node ${serverEntry}`,
        checks: [],
        failedChecks: ['backend_startup'],
        diagnostics: [err instanceof Error ? err.message : String(err)]
      }));
      executedCommands.push(backendVerifiedResult.command);
      for (const ch of backendVerifiedResult.checks) {
        collectedCases.push({
          file: serverEntry,
          suite: 'http-integration',
          test: ch.checkId,
          status: ch.passed ? 'PASS' : 'FAIL',
          executionMode: 'http-integration'
        });
        checkedOutputs.push(ch.detail);
      }
      if (!backendVerifiedResult.passed) {
        failedCount += Math.max(1, backendVerifiedResult.failedChecks.length);
      } else {
        passedCount += Math.max(1, backendVerifiedResult.checks.length);
      }
    }
  } else if (taskNeedsBackend) {
    const discoveredEntry = discoverBackendEntrypoint(params.workspacePath);
    if (discoveredEntry) {
      const assignedBackendReqs = reqIds
        .map((rid) => params.briefSpec?.requirements.find((r) => r.id === rid))
        .filter((r): r is NonNullable<typeof r> => Boolean(r && !r.isConstraint && (r.category === 'backend' || verMethod === 'http_api_and_db_restart')))
        .map((r) => ({ id: r.id, text: r.sourceText }));
      foundationVerifiedResult = await verifyBackendFoundation({
        workspaceDir: params.workspacePath,
        entrypoint: discoveredEntry,
        requireSqliteProbe: true,
        assignedRequirements: assignedBackendReqs,
        sandbox: params.sandbox,
        requirePreventiveSandbox: Boolean(params.sandbox?.enabled)
      }).catch((err) => ({
        passed: false,
        executionMode: 'http-integration' as const,
        command: `node ${discoveredEntry.file}`,
        checks: [],
        failedChecks: ['server_startup'],
        diagnostics: [err instanceof Error ? err.message : String(err)],
        routeResults: [],
        sqliteSchema: null
      }));
      executedCommands.push(foundationVerifiedResult.command);
      for (const ch of foundationVerifiedResult.checks) {
        collectedCases.push({
          file: discoveredEntry.file,
          suite: 'http-foundation',
          test: ch.checkId,
          status: ch.passed ? 'PASS' : 'FAIL',
          executionMode: 'http-integration'
        });
        checkedOutputs.push(ch.detail);
      }
      if (!foundationVerifiedResult.passed) {
        failedCount += Math.max(1, foundationVerifiedResult.failedChecks.length);
      } else {
        passedCount += Math.max(1, foundationVerifiedResult.checks.length);
      }
    }
  }

  // Real headless browser verification for applicable UI requirements (using isolated local HTTP server & temp profile)
  const uiReqTexts = reqIds
    .map((rid) => params.briefSpec?.requirements.find((r) => r.id === rid))
    .filter((r): r is NonNullable<typeof r> =>
      Boolean(r && (r.category === 'ui' || r.verificationMethod === 'browser_dom_and_a11y' || verMethod === 'browser_dom_and_a11y'))
    );
  const taskNeedsRealBrowser =
    verMethod === 'browser_dom_and_a11y' ||
    uiReqTexts.some(
      (r) =>
        r.verificationMethod === 'browser_dom_and_a11y' ||
        /\b(?:responsive|keyboard|reduced[- ]motion|prefers-reduced-motion|accessibility|a11y|wcag|aria|animation|browser|wishlist|favorites?)\b/i.test(
          r.sourceText
        )
    );

  let browserVerifiedResult: BrowserVerificationResult | null = null;
  if (taskNeedsRealBrowser) {
    const htmlEntry = ['index.html', 'public/index.html', 'src/index.html'].find((f) =>
      fs.existsSync(path.join(params.workspacePath, f))
    ) ?? discovered.allFiles.find((f) => /\.html?$/i.test(f));
    if (!htmlEntry) {
      browserVerifiedResult = {
        passed: false,
        executionMode: 'real-browser',
        unsupportedEnvironment: false,
        consoleErrors: [],
        pageErrors: [],
        reason: 'UI requirement requires real-browser verification, but no HTML entrypoint exists in workspace.'
      };
    } else {
      const combinedUiText = uiReqTexts.map((r) => r.sourceText).join(' ');
      const interactionFlows: BrowserInteractionFlow[] = uiReqTexts.map((r) => {
        const txt = r.sourceText;
        const kind: BrowserInteractionFlow['kind'] = /\b(?:wishlist|favorites?|saved\s+items?)\b/i.test(txt)
          ? 'wishlist'
          : /\b(?:shopping\s+cart|add\s+to\s+cart|\bcart\b)\b/i.test(txt)
            ? 'cart'
            : /\b(?:search|query)\b/i.test(txt)
              ? 'search'
              : 'general';
        return {
          requirementId: r.id,
          kind,
          keywords: extractDistinguishingTokens(txt),
          requireRemove: /\b(?:remove|unsave|delete|clear)\b/i.test(txt),
          caseInsensitive: CASE_INSENSITIVE_REQ_RE.test(txt),
          requirementText: txt
        };
      });
      const srv = await startEphemeralWorkspaceStaticServer(params.workspacePath, htmlEntry);
      try {
        browserVerifiedResult = await verifyInRealBrowser({
          url: srv.url,
          viewport: { width: 1280, height: 800 },
          responsiveViewports: /\b(?:responsive|mobile|viewport)\b/i.test(combinedUiText)
            ? [{ width: 1280, height: 800 }, { width: 375, height: 812 }]
            : undefined,
          reducedMotion: /\b(?:reduced[- ]motion|prefers-reduced-motion|animation|a11y|accessibility)\b/i.test(combinedUiText),
          checkKeyboardAccessibility: /\b(?:keyboard|tab|focus|aria|a11y|wcag|accessibility)\b/i.test(combinedUiText),
          interactionFlows,
          timeoutMs: 15_000
        });
      } finally {
        await srv.close();
      }
      executedCommands.push(`verifyInRealBrowser ${htmlEntry}`);
      checkedOutputs.push(`browser(${htmlEntry}): ${browserVerifiedResult.reason}`);
      const behavioralCases: BrowserBehavioralCase[] = browserVerifiedResult.behavioralCases ?? [];
      for (const bc of behavioralCases) {
        collectedCases.push({
          file: htmlEntry,
          suite: 'real-browser',
          test: bc.id,
          status: bc.passed ? 'PASS' : 'FAIL',
          executionMode: 'real-browser'
        });
        checkedOutputs.push(bc.observedOutput ? `${bc.id}: ${bc.observedOutput}` : bc.detail);
      }
      if (behavioralCases.length === 0) {
        collectedCases.push({
          file: htmlEntry,
          suite: 'real-browser',
          test: browserVerifiedResult.unsupportedEnvironment ? 'browser_unavailable' : 'dom_responsive_keyboard_a11y',
          status: browserVerifiedResult.unsupportedEnvironment
            ? 'UNAVAILABLE'
            : browserVerifiedResult.passed
              ? 'PASS'
              : 'FAIL',
          executionMode: browserVerifiedResult.unsupportedEnvironment ? 'unknown' : 'real-browser'
        });
      }
      if (!browserVerifiedResult.passed && !browserVerifiedResult.unsupportedEnvironment) {
        failedCount += Math.max(1, behavioralCases.filter((b) => !b.passed).length);
      } else if (browserVerifiedResult.passed) {
        passedCount += Math.max(1, behavioralCases.filter((b) => b.passed).length);
      }
    }
  }

  const safetyFinding = scanDemoPaymentSafety(params.workspacePath, { requireDemoLabel: true });
  const incompleteCoverageReasons: string[] = [];
  if (suiteRun.unrunTestFiles.length > 0) {
    incompleteCoverageReasons.push(`Unrun test file(s): ${suiteRun.unrunTestFiles.join(', ')}`);
  }
  if (suiteRun.timedOutTestFiles.length > 0) {
    incompleteCoverageReasons.push(`Timed out test file(s): ${suiteRun.timedOutTestFiles.join(', ')}`);
  }
  if (skippedCount > 0) {
    incompleteCoverageReasons.push(`${skippedCount} skipped test(s)`);
  }

  const allSuitesRanAndPassed =
    failedCount === 0 &&
    passedCount > 0 &&
    incompleteCoverageReasons.length === 0 &&
    (backendVerifiedResult === null || backendVerifiedResult.passed);

  const passingCases = collectedCases.filter((tc) => tc.status === 'PASS');

  const verifyFeatureRequirements = async (
    reqText: string,
    opts?: { browserVerifiedCaseInsensitiveSearch?: boolean }
  ): Promise<{
    passed: boolean;
    matchedTestIds: string[];
    missingCapabilities: string[];
    diagnostics: string;
  }> => {
    if (!allSuitesRanAndPassed) {
      return {
        passed: false,
        matchedTestIds: [],
        missingCapabilities: ['incomplete_or_failing_suite'],
        diagnostics: incompleteCoverageReasons[0] ?? 'Workspace test suites failed or had unrun/skipped tests.'
      };
    }

    const matchedCaps = CAPABILITY_MATCHERS.filter((cap) => cap.reqRe.test(reqText));
    const missingCapabilities: string[] = [];
    const matchedTestIds = new Set<string>();
    const requiresCaseInsensitiveSearch = CASE_INSENSITIVE_REQ_RE.test(reqText);

    if (matchedCaps.length > 0) {
      const behaviorFailureDetails: string[] = [];
      for (const cap of matchedCaps) {
        const capPassingCases = passingCases.filter((tc) => {
          const rawFile = testTexts.get(tc.file) ?? '';
          const executedBlock = extractExecutedTestBlock(rawFile, tc.test);
          const caseMatched = cap.testRe.test(tc.test) || cap.testRe.test(executedBlock);
          if (!caseMatched) return false;
          if (cap.verifyBehavior && tc.suite !== 'real-browser' && tc.suite !== 'http-integration') {
            const beh = cap.verifyBehavior({
              executedBlock,
              testTitle: tc.test,
              sourceText: combinedSourceText
            });
            if (!beh.ok) {
              if (beh.reason) behaviorFailureDetails.push(beh.reason);
              return false;
            }
          }
          return true;
        });

        let caseInsensitiveVerified = true;
        if (cap.name === 'search' && requiresCaseInsensitiveSearch && capPassingCases.length > 0) {
          const byFile = new Map<string, { rawTestFile: string; preferredFns: Set<string> }>();
          for (const tc of capPassingCases) {
            if (tc.suite === 'real-browser' || tc.suite === 'http-integration') continue;
            const rawTestFile = testTexts.get(tc.file) ?? '';
            if (!rawTestFile) continue;
            const entry = byFile.get(tc.file) ?? { rawTestFile, preferredFns: new Set<string>() };
            const block = extractExecutedTestBlock(rawTestFile, tc.test);
            for (const fn of extractInvokedCallees(block)) entry.preferredFns.add(fn);
            byFile.set(tc.file, entry);
          }

          if (byFile.size > 0) {
            const probeResult = await runIsolatedCaseSensitivitySearchProbe({
              workspacePath: params.workspacePath,
              sandbox: params.sandbox,
              candidateFiles: Array.from(byFile.entries()).map(([relTestFile, info]) => ({
                relTestFile,
                rawTestFile: info.rawTestFile,
                preferredFns: Array.from(info.preferredFns)
              }))
            });
            if (probeResult.status === 'failed') {
              caseInsensitiveVerified = false;
              behaviorFailureDetails.push(
                probeResult.reason ?? 'Case-insensitive search requirement failed mixed-case runtime verification.'
              );
            } else if (probeResult.status === 'unavailable' && !opts?.browserVerifiedCaseInsensitiveSearch) {
              caseInsensitiveVerified = false;
              behaviorFailureDetails.push(
                probeResult.reason ??
                  'Case-insensitive search runtime probe could not verify exported search implementation; mixed-case evidence is missing.'
              );
            }
          } else if (!opts?.browserVerifiedCaseInsensitiveSearch) {
            caseInsensitiveVerified = false;
            behaviorFailureDetails.push(
              'Case-insensitive search lacks safe runtime or browser verification across mixed-case queries.'
            );
          }
        }

        const implFound = cap.implRe.test(combinedSourceText);
        if (capPassingCases.length === 0 || !implFound || !caseInsensitiveVerified) {
          missingCapabilities.push(cap.name);
        } else {
          for (const c of capPassingCases) {
            matchedTestIds.add(`${c.file}::${c.suite}::${c.test}`);
          }
        }
      }
      return {
        passed: missingCapabilities.length === 0,
        matchedTestIds: Array.from(matchedTestIds),
        missingCapabilities,
        diagnostics:
          missingCapabilities.length === 0
            ? `Verified capabilities (${matchedCaps.map((c) => c.name).join(', ')}) with matching passing assertions and source implementation.`
            : behaviorFailureDetails[0] ??
              `Requirement missing verified test & implementation coverage for: ${missingCapabilities.join(', ')}`
      };
    }

    // General requirement fallback: require relevant executed test block assertions touching distinguishing requirement terms
    const keywords = extractDistinguishingTokens(reqText);
    const matchingGeneralCases = passingCases.filter((tc) => {
      if (keywords.length === 0) return true;
      const rawFile = testTexts.get(tc.file) ?? '';
      const executedBlock = extractExecutedTestBlock(rawFile, tc.test).toLowerCase();
      if (!hasExecutableAssertion(executedBlock) && tc.suite !== 'http-integration' && tc.suite !== 'real-browser') {
        return false;
      }
      const caseLabel = `${tc.file} ${tc.suite} ${tc.test}`.toLowerCase();
      return keywords.some((kw) => caseLabel.includes(kw) || executedBlock.includes(kw));
    });

    if (matchingGeneralCases.length === 0) {
      return {
        passed: false,
        matchedTestIds: [],
        missingCapabilities: keywords.slice(0, 3),
        diagnostics: `No executed passing test assertion matched requirement keywords (${keywords.slice(0, 4).join(', ')}).`
      };
    }

    for (const c of matchingGeneralCases) {
      matchedTestIds.add(`${c.file}::${c.suite}::${c.test}`);
    }
    return {
      passed: true,
      matchedTestIds: Array.from(matchedTestIds),
      missingCapabilities: [],
      diagnostics: `Verified via ${matchingGeneralCases.length} matching passing test case(s).`
    };
  };

  const requirementChecks: RequirementEvidenceRecord[] = [];
  for (const rid of reqIds) {
    const reqObj = params.briefSpec?.requirements.find((r) => r.id === rid);
    const reqText = reqObj?.sourceText ?? String(params.task.title ?? '');
    const isPaymentReq =
      Boolean(reqObj?.isConstraint && /\b(?:card|cvv|cvc|payment|credential)\b/i.test(reqObj.sourceText)) ||
      verMethod === 'security_and_payment_safety';
    const isEnvConstraintReq =
      /\b(?:do not modify devbridge|never modify devbridge|devbridge supabase|unrelated project folders?|do not deploy publicly|never deploy publicly|do not store secrets|never store secrets)\b/i.test(
        reqText
      );
    const isBackendReq =
      !isEnvConstraintReq &&
      !reqObj?.isConstraint &&
      (reqObj?.category === 'backend' || verMethod === 'http_api_and_db_restart');
    const isUiReq = reqObj?.category === 'ui' || reqObj?.verificationMethod === 'browser_dom_and_a11y' || verMethod === 'browser_dom_and_a11y';
    const needsBrowserForReq =
      verMethod === 'browser_dom_and_a11y' ||
      reqObj?.verificationMethod === 'browser_dom_and_a11y' ||
      /\b(?:responsive|keyboard|reduced[- ]motion|prefers-reduced-motion|accessibility|a11y|wcag|aria|animation|browser)\b/i.test(
        reqText
      );

    let reqPassed = false;
    let execMode: RequirementEvidenceRecord['executionMode'] = 'node-test';
    let verifierIdentity = 'devbridge-runtime-verifier/0.2.2';
    let diagnostics = checkedOutputs.join(' | ');
    let outputsForReq = [...checkedOutputs];
    let matchedTestIds: string[] = [];
    let missingCapabilities: string[] = [];
    let cmdUsed = executedCommands[0] ?? 'node --test --test-reporter=tap';

    if (isStructuralHeadingText(reqText)) {
      verifierIdentity = 'devbridge-brief-reconciler/0.2.2';
      execMode = 'static-check';
      cmdUsed = 'devbridge-brief-reconciler';
      reqPassed = false;
      missingCapabilities = ['structural-heading-requires-reconciliation'];
      diagnostics =
        'UNVERIFIED: Structural heading was reclassified as section metadata and cannot be counted as a verified requirement until approved brief reconciliation completes.';
    } else if (isPaymentReq) {
      execMode = 'static-check';
      verifierIdentity = 'devbridge-payment-safety-verifier/0.2.2';
      reqPassed = safetyFinding.passed && (testFiles.length === 0 ? true : allSuitesRanAndPassed);
      outputsForReq = safetyFinding.passed
        ? ['scanDemoPaymentSafety: 0 real credential inputs; simulated checkout demo verified.', ...checkedOutputs]
        : safetyFinding.findings;
      diagnostics = safetyFinding.passed ? 'Demo payment safety scan passed.' : safetyFinding.findings.join('; ');
    } else if (isUiReq && needsBrowserForReq) {
      verifierIdentity = 'devbridge-browser-verifier/0.2.2';
      cmdUsed = executedCommands.find((c) => c.startsWith('verifyInRealBrowser')) ?? 'verifyInRealBrowser';
      if (!browserVerifiedResult || browserVerifiedResult.unsupportedEnvironment) {
        execMode = 'unknown';
        reqPassed = false;
        missingCapabilities = ['real-browser-unavailable'];
        diagnostics = browserVerifiedResult?.reason ?? 'Headless browser unavailable; real-browser verification required.';
      } else {
        execMode = 'real-browser';
        const reqBehaviorCases = (browserVerifiedResult.behavioralCases ?? []).filter((bc) => bc.requirementId === rid);
        const browserFlowsOk =
          testFiles.length > 0
            ? reqBehaviorCases.every((bc) => bc.passed)
            : reqBehaviorCases.length > 0 && reqBehaviorCases.every((bc) => bc.passed);
        const browserVerifiedCaseInsensitiveSearch =
          CASE_INSENSITIVE_REQ_RE.test(reqText) &&
          reqBehaviorCases.some((bc) => bc.id === 'browser_search_filter' && bc.passed);
        const featCheck =
          testFiles.length > 0
            ? await verifyFeatureRequirements(reqText, { browserVerifiedCaseInsensitiveSearch })
            : null;
        reqPassed =
          browserVerifiedResult.passed &&
          incompleteCoverageReasons.length === 0 &&
          browserFlowsOk &&
          (featCheck ? featCheck.passed : true);
        const browserCaseIds = reqBehaviorCases
          .filter((bc) => bc.passed)
          .map((bc) => {
            const matching = collectedCases.find((tc) => tc.suite === 'real-browser' && tc.test === bc.id);
            return matching ? `${matching.file}::real-browser::${bc.id}` : `real-browser::${bc.id}`;
          });
        matchedTestIds = [...browserCaseIds, ...(featCheck?.matchedTestIds ?? [])];
        missingCapabilities = [
          ...reqBehaviorCases.filter((bc) => !bc.passed).map((bc) => bc.id),
          ...(featCheck?.missingCapabilities ?? []),
          ...(!browserFlowsOk && reqBehaviorCases.length === 0 ? ['missing-browser-interaction-proof'] : [])
        ];
        diagnostics = reqPassed
          ? reqBehaviorCases.map((b) => b.detail).join(' | ') || browserVerifiedResult.reason
          : [
              browserVerifiedResult.passed ? '' : browserVerifiedResult.reason,
              ...reqBehaviorCases.filter((b) => !b.passed).map((b) => b.detail),
              featCheck?.diagnostics ?? ''
            ]
              .filter(Boolean)
              .join(' | ');
      }
    } else if (isBackendReq) {
      verifierIdentity = 'devbridge-http-verifier/0.2.2';
      const activeBackendResult = backendVerifiedResult ?? foundationVerifiedResult;
      execMode = activeBackendResult ? 'http-integration' : 'node-test';
      if (backendVerifiedResult) {
        cmdUsed = backendVerifiedResult.command;
        const featCheck =
          testFiles.length > 0
            ? await verifyFeatureRequirements(reqText)
            : { passed: true, matchedTestIds: ['http-integration'], missingCapabilities: [], diagnostics: '' };
        reqPassed = backendVerifiedResult.passed && allSuitesRanAndPassed && featCheck.passed;
        matchedTestIds = backendVerifiedResult.checks.filter((c) => c.passed).map((c) => `http-integration::${c.checkId}`);
        missingCapabilities = [...backendVerifiedResult.failedChecks, ...featCheck.missingCapabilities];
        diagnostics = reqPassed
          ? `Isolated HTTP + restart persistence passed (${backendVerifiedResult.checks.length} checks).`
          : `Backend verification incomplete/failed: ${missingCapabilities.join(', ')}`;
      } else if (foundationVerifiedResult) {
        cmdUsed = foundationVerifiedResult.command;
        const suiteOk = testFiles.length === 0 ? true : allSuitesRanAndPassed;
        const routeExpectations = extractHttpRoutesFromRequirement(reqText);
        const schemaExpectations = extractRequestedSchemaExpectations(reqText);
        const hasHealthMention = /\/api\/health\b/i.test(reqText);
        const hasSchemaIntent =
          schemaExpectations.tables.length > 0 ||
          schemaExpectations.requiresForeignKeys ||
          schemaExpectations.requiresUnique ||
          /\b(?:sqlite|table|tables|schema|database)\b/i.test(reqText);

        const reqSpecificMatched: string[] = [];
        const reqSpecificMissing: string[] = [];
        const reqSpecificDetails: string[] = [];
        let evaluatedSpecific = false;

        // 1. Per-route HTTP verification (never inherit /api/health pass for /api/orders!)
        if (routeExpectations.length > 0 || hasHealthMention) {
          evaluatedSpecific = true;
          const routes = foundationVerifiedResult.routeResults ?? [];
          for (const exp of routeExpectations) {
            const match = routes.find((rr) => rr.method === exp.method && rr.path === exp.path);
            if (!match) {
              reqSpecificMissing.push(`route-unprobed:${exp.method}:${exp.path}`);
              reqSpecificDetails.push(`UNVERIFIED: Route ${exp.method} ${exp.path} was not probed.`);
            } else if (!match.passed) {
              reqSpecificMissing.push(`route:${exp.method}:${exp.path}`);
              reqSpecificDetails.push(match.detail);
            } else {
              reqSpecificMatched.push(`http-foundation::route:${exp.method}:${exp.path}`);
              reqSpecificDetails.push(match.detail);
            }
          }
          if (routeExpectations.length === 0 && hasHealthMention) {
            const h = foundationVerifiedResult.checks.find((c) => c.checkId === 'api_health_json');
            if (h && h.passed) {
              reqSpecificMatched.push('http-foundation::api_health_json');
              reqSpecificDetails.push(h.detail);
            } else {
              reqSpecificMissing.push('api_health_json');
              reqSpecificDetails.push(h?.detail ?? 'GET /api/health verification failed.');
            }
          }
        }

        // 2. Per-requirement SQLite schema, table, FK, uniqueness & restart persistence checks
        if (hasSchemaIntent) {
          evaluatedSpecific = true;
          const schema = foundationVerifiedResult.sqliteSchema;
          if (!schema || !schema.integrityOk) {
            reqSpecificMissing.push('sqlite_integrity_and_schema');
            reqSpecificDetails.push('SQLite database integrity verification failed or DB not initialized.');
          } else {
            const lowerTables = new Set(schema.tables.map((t) => t.toLowerCase()));
            for (const tbl of schemaExpectations.tables) {
              if (!lowerTables.has(tbl.toLowerCase())) {
                reqSpecificMissing.push(`missing-table:${tbl}`);
                reqSpecificDetails.push(`Required SQLite table "${tbl}" not found (found: ${schema.tables.join(', ') || 'none'}).`);
              } else {
                reqSpecificMatched.push(`sqlite::table:${tbl}`);
              }
            }
            if (schemaExpectations.tables.length === 0 && schema.tables.length === 0) {
              reqSpecificMissing.push('sqlite_empty_schema');
              reqSpecificDetails.push('SQLite database contains zero application tables.');
            }
            if (schemaExpectations.expectedForeignKeys.length > 0) {
              for (const expFk of schemaExpectations.expectedForeignKeys) {
                const foundFk = (schema.foreignKeys ?? []).some(
                  (fk) =>
                    fk.fromTable === expFk.fromTable &&
                    fk.fromColumn === expFk.fromColumn &&
                    fk.toTable === expFk.toTable &&
                    fk.toColumn === expFk.toColumn
                );
                if (!foundFk) {
                  reqSpecificMissing.push(`missing-fk:${expFk.fromTable}.${expFk.fromColumn}->${expFk.toTable}.${expFk.toColumn}`);
                  reqSpecificDetails.push(
                    `Required foreign key ${expFk.fromTable}.${expFk.fromColumn} -> ${expFk.toTable}.${expFk.toColumn} not found in SQLite PRAGMA foreign_key_list.`
                  );
                } else {
                  reqSpecificMatched.push(`sqlite::fk:${expFk.fromTable}.${expFk.fromColumn}->${expFk.toTable}.${expFk.toColumn}`);
                }
              }
            } else if (schemaExpectations.requiresForeignKeys && schema.foreignKeyTables.length === 0) {
              reqSpecificMissing.push('missing-foreign-keys');
              reqSpecificDetails.push('Required foreign key relationships not found in SQLite PRAGMA foreign_key_list.');
            } else if (schemaExpectations.requiresForeignKeys) {
              reqSpecificMatched.push('sqlite::foreign-keys');
            }

            if (schemaExpectations.expectedUniqueColumns.length > 0) {
              for (const expUq of schemaExpectations.expectedUniqueColumns) {
                const wantSorted = [...expUq.columns].sort().join(',');
                const foundUq = (schema.uniqueColumnSets ?? []).some((uq) => {
                  if (expUq.table && uq.table !== expUq.table) return false;
                  const haveSorted = [...uq.columns].sort().join(',');
                  return haveSorted === wantSorted;
                });
                if (!foundUq) {
                  reqSpecificMissing.push(`missing-unique:${expUq.table ?? '*'}(${wantSorted})`);
                  reqSpecificDetails.push(
                    `Required UNIQUE constraint on ${expUq.table ? `${expUq.table}.` : ''}(${expUq.columns.join(', ')}) not found in SQLite PRAGMA index_list/index_info.`
                  );
                } else {
                  reqSpecificMatched.push(`sqlite::unique:${expUq.table ?? '*'}(${wantSorted})`);
                }
              }
            } else if (schemaExpectations.requiresUnique && schema.uniqueConstraintTables.length === 0) {
              reqSpecificMissing.push('missing-unique-constraints');
              reqSpecificDetails.push('Required unique constraints not found in SQLite schema.');
            } else if (schemaExpectations.requiresUnique) {
              reqSpecificMatched.push('sqlite::unique-constraints');
            }
            if (schemaExpectations.requiresPersistence && !schema.persistedAcrossRestart) {
              reqSpecificMissing.push('sqlite_db_persisted_restart');
              reqSpecificDetails.push('SQLite database failed post-restart sentinel persistence check.');
            } else if (schemaExpectations.requiresPersistence) {
              reqSpecificMatched.push('sqlite::restart-persistence');
            }
          }
        }

        if (!suiteOk) reqSpecificMissing.push('workspace-unit-tests-failed');

        if (!evaluatedSpecific) {
          reqPassed = false;
          matchedTestIds = [];
          missingCapabilities = ['backend-requirement-unverified'];
          diagnostics = 'UNVERIFIED: No route-specific or schema-specific evidence matched this backend requirement.';
        } else {
          reqPassed = reqSpecificMissing.length === 0 && suiteOk;
          matchedTestIds = reqSpecificMatched;
          missingCapabilities = reqSpecificMissing;
          diagnostics = reqPassed
            ? reqSpecificDetails.join(' | ') || 'Requirement-specific backend verification passed.'
            : reqSpecificDetails.join(' | ') || `Backend requirement failed: ${reqSpecificMissing.join(', ')}`;
        }
      } else {
        const metaCheck = validateBackendTargetAndTests(params.workspacePath, targetFiles, testFiles);
        reqPassed = false; // Without real HTTP integration runner, cannot certify backend HTTP+DB persistence
        diagnostics = metaCheck.ok
          ? 'Backend test suite ran as unit tests only; isolated HTTP + restart persistence proof required.'
          : metaCheck.reason;
      }
    } else if (
      /\b(?:do not modify devbridge|never modify devbridge|devbridge supabase|unrelated project folders?|do not deploy publicly|never deploy publicly|do not store secrets|never store secrets)\b/i.test(
        reqText
      )
    ) {
      verifierIdentity = 'devbridge-constraint-auditor/0.2.2';
      execMode = 'static-check';
      cmdUsed = 'devbridge-constraint-auditor';

      const resolvedRoot = path.resolve(params.workspacePath);
      const modified = Array.isArray(params.workRes.modifiedFiles) ? params.workRes.modifiedFiles : [];
      const escapedPaths: string[] = [];
      for (const mf of modified) {
        const candidate = path.resolve(resolvedRoot, mf);
        const rel = path.relative(resolvedRoot, candidate);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          escapedPaths.push(mf);
        }
      }

      const isWorkspaceBoundaryConstraint =
        /\b(?:do not modify devbridge|never modify devbridge|unrelated project folders?)\b/i.test(reqText);
      const isSecretConstraint = /\b(?:do not store secrets|never store secrets|real payment credentials?)\b/i.test(reqText);
      const isExternalPolicyConstraint =
        /\b(?:devbridge supabase|do not deploy publicly|never deploy publicly)\b/i.test(reqText);

      const secretHits: string[] = [];
      if (isSecretConstraint) {
        for (const [relFile, text] of sourceTexts.entries()) {
          if (/\b(?:sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|SUPABASE_SERVICE_ROLE_KEY\s*=\s*['"][^'"]+['"])\b/.test(text)) {
            secretHits.push(relFile);
          }
        }
      }

      if (escapedPaths.length > 0) {
        reqPassed = false;
        missingCapabilities = ['workspace-containment-violated'];
        diagnostics = `Constraint violated: modified file(s) escaped authorized workspace root: ${escapedPaths.join(', ')}.`;
      } else if (secretHits.length > 0) {
        reqPassed = false;
        missingCapabilities = ['hardcoded-secret-detected'];
        diagnostics = `Constraint violated: potential hardcoded secret(s) detected in: ${secretHits.join(', ')}.`;
      } else if (isExternalPolicyConstraint) {
        reqPassed = false;
        missingCapabilities = ['policy-audit-unverified'];
        diagnostics =
          'UNVERIFIED: External environment policy constraint (deployment/Supabase) requires external audit evidence not available inside the local workspace.';
      } else if (isWorkspaceBoundaryConstraint) {
        // Worker-returned flags (e.g., workspaceContainmentAudit.verified=true / source='worker-assertion')
        // are strictly self-attestation and MUST NEVER certify workspace confinement.
        // Only genuine process-local backend-minted OS_SANDBOX_ENFORCED evidence bound to this
        // exact project, task, attempt, brief revision, brief hash, and workspace can pass!
        const evCheck = validateTrustedPolicyEvidence(params.policyEvidence ?? null, {
          projectId: params.projectId,
          taskId: localTaskId,
          attemptNumber: params.attemptNumber,
          briefRevision: params.briefRevision,
          briefHash: params.briefHash,
          authorizedWorkspaceId: params.authorizedWorkspaceId ?? path.resolve(params.workspacePath),
          requirePreventiveSandbox: true
        });
        if (evCheck.valid && evCheck.level === 'OS_SANDBOX_ENFORCED') {
          reqPassed = true;
          matchedTestIds = ['os-sandbox::windows-appcontainer-jobobject'];
          outputsForReq = [
            `Verified by Windows AppContainer + Job Object preventive isolation (${params.policyEvidence?.enforcementMechanism ?? 'windows-appcontainer-jobobject'}, executionId=${params.policyEvidence?.executionId ?? 'unknown'}).`
          ];
          diagnostics = 'Preventive OS-level workspace isolation (OS_SANDBOX_ENFORCED) verified with trusted runtime provenance.';
        } else {
          reqPassed = false;
          missingCapabilities = [
            evCheck.level === 'VIOLATION' ? 'workspace-containment-violated' : 'policy-audit-unverified'
          ];
          diagnostics = /^UNVERIFIED:/i.test(evCheck.reason)
            ? evCheck.reason
            : `UNVERIFIED: ${evCheck.reason}`;
        }
      } else if (isSecretConstraint && sourceFiles.length > 0) {
        reqPassed = true;
        matchedTestIds = ['static-check::secret-scan'];
        outputsForReq = [
          `Secret scan: 0 hardcoded secret patterns across ${sourceFiles.length} source file(s).`
        ];
        diagnostics = 'Verified via static secret-pattern scan across workspace source files.';
      } else {
        reqPassed = false;
        missingCapabilities = ['policy-audit-unverified'];
        diagnostics =
          'UNVERIFIED: Insufficient workspace audit evidence to verify negative environment constraint.';
      }
    } else if (testFiles.length === 0) {
      reqPassed = false;
      missingCapabilities = ['no-test-files'];
      diagnostics = 'No real workspace test files executed for this requirement.';
    } else {
      const featCheck = await verifyFeatureRequirements(reqText);
      reqPassed = featCheck.passed;
      matchedTestIds = featCheck.matchedTestIds;
      missingCapabilities = featCheck.missingCapabilities;
      diagnostics = featCheck.diagnostics;
    }

    const mappedCases =
      matchedTestIds.length > 0
        ? collectedCases.filter((tc) => matchedTestIds.includes(`${tc.file}::${tc.suite}::${tc.test}`))
        : collectedCases;

    requirementChecks.push({
      requirementId: rid,
      projectId: params.projectId,
      taskId: localTaskId,
      attemptNumber: params.attemptNumber,
      briefRevision: params.briefRevision,
      briefHash: params.briefHash,
      verifierIdentity,
      testMapping: {
        matchedTestIds,
        ...(missingCapabilities.length > 0 ? { missingCapabilities } : {})
      },
      executionMode: execMode,
      passed: reqPassed,
      sourceFingerprint: fullFingerprint,
      taskSourceFingerprint: taskFingerprint,
      timestamp: nowIso,
      command: cmdUsed,
      exitCode: reqPassed ? 0 : 1,
      checkedOutputs: outputsForReq.slice(0, 25),
      testCases: mappedCases,
      diagnostics
    });
  }

  const evidence: Record<string, unknown> = {
    projectId: params.projectId,
    briefRevision: params.briefRevision,
    briefHash: params.briefHash,
    verificationRunId,
    executionMode: backendVerifiedResult || foundationVerifiedResult
      ? 'http-integration'
      : browserVerifiedResult && !browserVerifiedResult.unsupportedEnvironment
        ? 'real-browser'
        : 'node-test',
    timestamp: nowIso,
    sourceFingerprint: fullFingerprint,
    taskSourceFingerprint: taskFingerprint,
    executedTestFiles: suiteRun.executedTestFiles,
    unrunTestFiles: suiteRun.unrunTestFiles,
    timedOutTestFiles: suiteRun.timedOutTestFiles,
    testCases: collectedCases,
    checkedOutputs: checkedOutputs.slice(0, 40),
    requirementChecks
  };

  const finalPassed = testFiles.length > 0 || backendVerifiedResult || foundationVerifiedResult || browserVerifiedResult ? passedCount : params.workRes.passedTests;
  const finalFailed =
    (testFiles.length > 0 || backendVerifiedResult || foundationVerifiedResult || browserVerifiedResult ? failedCount : params.workRes.failedTests) +
    (incompleteCoverageReasons.length > 0 ? incompleteCoverageReasons.length : 0);

  return {
    evidence,
    verificationRunId,
    sourceFingerprint: fullFingerprint,
    runtimePassed: finalPassed,
    runtimeFailed: finalFailed,
    runtimeCommands: executedCommands.length > 0 ? executedCommands : params.commandsExecuted,
    runtimeTestResults:
      executedCommands.length > 0 || incompleteCoverageReasons.length > 0
        ? `${finalPassed} passed, ${finalFailed} failed${skippedCount > 0 ? `, ${skippedCount} skipped` : ''}; ran ${suiteRun.executedTestFiles.length}/${testFiles.length} test file(s): ${suiteRun.executedTestFiles.join(', ')}${incompleteCoverageReasons.length ? ` (${incompleteCoverageReasons.join('; ')})` : ''}`
        : params.workRes.testResults
  };
}

/** Validate report fields before checking workspace containment and submitting evidence. */
export function validateExecutionReportFields(
  parsed: ReturnType<typeof parseExecutionReportJson>,
  existingFiles: readonly string[]
) {
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  const testResults = typeof parsed.testResults === 'string' ? parsed.testResults.trim() : '';
  const modifiedFiles = Array.isArray(parsed.modifiedFiles)
    ? parsed.modifiedFiles.map((f) => String(f).trim()).filter(Boolean)
    : [];
  const commandsExecuted = Array.isArray(parsed.commandsExecuted)
    ? parsed.commandsExecuted.map((c) => String(c).trim()).filter(Boolean)
    : [];
  const passedTests = parsed.passedTests;
  const failedTests = parsed.failedTests;

  if (
    !summary ||
    summary.length < 4 ||
    PLACEHOLDER_EVIDENCE_RE.test(summary) ||
    !testResults ||
    PLACEHOLDER_EVIDENCE_RE.test(testResults) ||
    !Array.isArray(parsed.modifiedFiles) ||
    parsed.modifiedFiles.some((f) => typeof f !== 'string' || !f.trim()) ||
    (modifiedFiles.length === 0 && existingFiles.length === 0) ||
    commandsExecuted.length === 0 ||
    commandsExecuted.some((c) => PLACEHOLDER_EVIDENCE_RE.test(c)) ||
    typeof passedTests !== 'number' ||
    !Number.isInteger(passedTests) ||
    passedTests < 0 ||
    typeof failedTests !== 'number' ||
    !Number.isInteger(failedTests) ||
    failedTests < 0 ||
    passedTests + failedTests === 0
  ) {
    throw new DevBridgeDomainError(
      'MISSING_EXECUTION_EVIDENCE',
      'Antigravity AI did not return complete verified execution and test evidence (summary, modifiedFiles, commandsExecuted, testResults, passedTests, failedTests with >= 1 executed test).'
    );
  }

  return { summary, modifiedFiles, commandsExecuted, testResults, passedTests, failedTests };
}

async function runAntigravityCliStep(params: {
  agyExe: string;
  agyArgsPrefix?: readonly string[];
  projectId: string;
  taskId?: string;
  workspacePath: string;
  task: Record<string, unknown>;
  briefSpec?: ProjectBriefSpec | null;
  attemptNumber: number;
  timeoutMs: number | null;
  verificationFailureHint?: string;
  conversationId?: string | null;
  changedFilesHint?: string[];
  partialSummaryHint?: string;
  divideRecommended?: boolean;
  logger: ReturnType<typeof createStderrLogger>;
  onProcessSpawned?: ProcessSpawnTracker;
  onProgress?: (event: WorkerProgressEvent) => void;
  /** Explicit opt-in required to bypass assertSecureCliExecution('antigravity'). */
  allowExplicitLegacyRecovery?: boolean;
  abortSignal?: AbortSignal;
  sandbox?: {
    enabled: boolean;
    writableDirs: string[];
    readonlyDirs?: string[];
    allowNetwork?: boolean;
    launcherPathOverride?: string | null;
    evidenceContext: {
      projectId: string;
      taskId: string;
      attemptNumber: number;
      briefRevision: number;
      briefHash: string;
      authorizedWorkspaceId: string;
    };
  };
}): Promise<{
  summary: string;
  modifiedFiles: string[];
  commandsExecuted: string[];
  testResults: string;
  passedTests: number;
  failedTests: number;
  providerInputTokens: number;
  providerCachedTokens: number;
  providerOutputTokens: number;
  conversationId?: string | null;
  policyEvidence?: ExecutionPolicyEvidence | null;
}> {
  if (params.allowExplicitLegacyRecovery === true) {
    params.logger.warn('antigravity_legacy_recovery_active', {
      projectId: params.projectId,
      taskId: params.taskId ?? null,
      workspacePath: params.workspacePath,
      securityLimitation:
        'Host-authenticated agy.exe runs outside AppContainer under the user Windows token; personal files, credentials, and network are NOT preventively isolated during generation. Isolated copy, SHA-256 protected-path audit, and AppContainer verification remain active.'
    });
  } else {
    assertSecureCliExecution('antigravity');
  }
  const title = String(params.task.title ?? 'Implement task');
  const instructions = String(params.task.instructions ?? 'Implement and test in workspace.');
  const requirementContext = buildWorkerRequirementContext(params.task, params.briefSpec);
  if (!requirementContext.valid) {
    throw new DevBridgeDomainError(
      'MISSING_REQUIREMENT_CONTEXT',
      `Worker task "${params.taskId ?? title}" cannot start with missing requirement context: ${requirementContext.missingRequirementIds.join(', ')}`
    );
  }
  if (requirementContext.overflow) {
    throw new DevBridgeDomainError(
      'WORKER_CONTEXT_OVERFLOW',
      `Worker task "${params.taskId ?? title}" complete context (${requirementContext.summaryBlock.length} chars across ${requirementContext.contextChunks.length} chunks, digest=${requirementContext.contextDigest.slice(0, 12)}) exceeds single-turn CLI limit without truncating mandatory items.`
    );
  }
  const beforeSnapshot = snapshotWorkspaceState(params.workspacePath);
  const existingFiles = listWorkspaceFilesSummary(params.workspacePath);
  const compactManifest = buildCompactWorkspaceManifest(params.workspacePath);
  const requestedCorrections = Array.isArray(params.task.requested_corrections)
    ? params.task.requested_corrections.map((c) => String(c))
    : undefined;
  const launch = buildAntigravityWorkerLaunchCommand({
    agyExe: params.agyExe,
    agyArgsPrefix: params.agyArgsPrefix,
    title,
    instructions,
    workspacePath: params.workspacePath,
    attemptNumber: params.attemptNumber,
    existingFiles,
    compactManifest,
    reviewSummary:
      typeof params.task.latest_review_summary === 'string'
        ? params.task.latest_review_summary
        : undefined,
    requestedCorrections,
    verificationFailureHint: params.verificationFailureHint,
    reserveDiagnosticSpace: false,
    conversationId: params.conversationId,
    changedFilesHint: params.changedFilesHint ? [...params.changedFilesHint] : undefined,
    partialSummaryHint: params.partialSummaryHint,
    divideRecommended: params.divideRecommended,
    stepTimeoutMs: params.timeoutMs,
    requirementContext
  });
  if (launch.omittedOptionalDiagnostic) {
    params.logger.warn('antigravity_optional_diagnostic_omitted', {
      workspacePath: params.workspacePath,
      attemptNumber: params.attemptNumber,
      estimatedLength: launch.estimatedLength,
      limit: launch.limit
    });
  }
  if (!launch.ok) {
    throw new DevBridgeDomainError(
      'WORKER_COMMAND_LINE_TOO_LONG',
      launch.reason ?? 'Task prompt exceeds Windows command-line limit; split the task into smaller batches.'
    );
  }
  const { prompt, printTimeoutSec, args } = launch;

  params.logger.info('antigravity_worker_spawn', {
    agyExe: params.agyExe,
    workspacePath: params.workspacePath,
    attemptNumber: params.attemptNumber,
    timeoutMs: params.timeoutMs,
    printTimeoutSec,
    conversationId: params.conversationId ?? null,
    existingFilesCount: existingFiles.length
  });

  let capturedPolicyEvidence: ExecutionPolicyEvidence | null = null;
  const { stdout, stderr, exitCode, nodeTimedOut, elapsedMs } = params.sandbox?.enabled
    ? await (async () => {
        const startedAt = Date.now();
        const sbRes = await runInWindowsSandboxAsync({
          executable: params.agyExe,
          args,
          cwd: params.workspacePath,
          writableDirs: params.sandbox!.writableDirs,
          readonlyDirs: params.sandbox!.readonlyDirs,
          allowNetwork: Boolean(params.sandbox!.allowNetwork),
          timeoutMs: params.timeoutMs && params.timeoutMs > 0 ? params.timeoutMs : 60_000,
          launcherPathOverride: params.sandbox!.launcherPathOverride,
          abortSignal: params.abortSignal,
          evidenceContext: params.sandbox!.evidenceContext
        });
        capturedPolicyEvidence = sbRes.evidence;
        if (!sbRes.ok) {
          throw new DevBridgeDomainError(
            'UNSUPPORTED_MANDATORY_CHECK',
            `Preventive Windows AppContainer sandbox failed to initialize or execute: ${sbRes.error ?? 'unknown error'}`
          );
        }
        return {
          stdout: sbRes.stdout,
          stderr: sbRes.stderr,
          exitCode: sbRes.exitCode,
          nodeTimedOut: sbRes.timedOut,
          elapsedMs: Date.now() - startedAt
        };
      })()
    : await new Promise<{
        stdout: string;
        stderr: string;
        exitCode: number | null;
        nodeTimedOut: boolean;
        elapsedMs: number;
      }>((resolve, reject) => {
        const child = spawn(params.agyExe, args, {
          cwd: params.workspacePath,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });

    const killChildTree = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try { child.kill('SIGKILL'); } catch { /* ignore kill error */ }
      }
    };

    const unregister = params.onProcessSpawned?.({
      id: `agy-${Date.now()}-${child.pid ?? 'unknown'}`,
      pid: child.pid,
      kill: () => killChildTree()
    });

    let out = '';
    let err = '';
    let settled = false;
    const startedAt = Date.now();
    let lastProgressAt = 0;

    const emitRunning = (force = false) => {
      const now = Date.now();
      if (!force && now - lastProgressAt < 5000) return;
      lastProgressAt = now;
      params.onProgress?.({
        projectId: params.projectId,
        taskId: params.taskId,
        phase: 'running',
        message: `Antigravity AI running (pid=${child.pid ?? 'unknown'}, ${Math.round((now - startedAt) / 1000)}s, ${out.length}B stdout${params.timeoutMs ? `, budget ${Math.round(params.timeoutMs / 1000)}s` : ''})`,
        pid: child.pid,
        elapsedMs: now - startedAt,
        stdoutBytes: out.length,
        stderrBytes: err.length
      });
    };
    emitRunning(true);
    const progressTimer = setInterval(() => emitRunning(true), 5000);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      killChildTree();
      cleanup();
      reject(new DevBridgeDomainError('EXECUTION_CANCELLED', 'Antigravity worker cancelled.'));
    };
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      params.abortSignal?.removeEventListener('abort', onAbort);
      clearInterval(progressTimer);
      if (unregister) unregister();
    };
    if (params.abortSignal) {
      if (params.abortSignal.aborted) {
        onAbort();
        return;
      }
      params.abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    if (params.timeoutMs !== null && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChildTree();
        cleanup();
        resolve({
          stdout: out,
          stderr: err,
          exitCode: null,
          nodeTimedOut: true,
          elapsedMs: Date.now() - startedAt
        });
      }, params.timeoutMs);
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      emitRunning();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
      emitRunning();
    });
    child.on('error', (spawnErr) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(spawnErr);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: out,
        stderr: err,
        exitCode: code,
        nodeTimedOut: false,
        elapsedMs: Date.now() - startedAt
      });
    });
  });

  const afterSnapshot = snapshotWorkspaceState(params.workspacePath);
  const changedFiles = diffWorkspaceSnapshots(beforeSnapshot, afterSnapshot);
  const afterDiscovered = discoverAllAuthorizedWorkspaceFiles(params.workspacePath);
  const afterFiles = afterDiscovered.allFiles;

  let cliResult: ReturnType<typeof parseAntigravityCliJson> | null = null;
  let cliParseErr: unknown = null;
  if (stdout.trim()) {
    try {
      cliResult = parseAntigravityCliJson(stdout);
    } catch (err) {
      cliParseErr = err;
    }
  }

  const capturedConversationId =
    extractConversationIdFromOutput(cliResult, stdout, stderr) ??
    (isValidConversationId(params.conversationId) ? params.conversationId.trim() : null);

  const normalizedUsage = normalizeProviderTokenTelemetry(cliResult?.usage, 'antigravity');
  if (normalizedUsage.status === 'inconsistent') {
    params.logger.warn('antigravity_inconsistent_token_telemetry', {
      taskId: params.taskId ?? null,
      reason: normalizedUsage.reason ?? 'unknown'
    });
  }

  params.logger.info('antigravity_worker_exit', {
    exitCode,
    nodeTimedOut,
    elapsedMs,
    stdoutBytes: stdout.length,
    stderrBytes: stderr.length,
    changedFilesCount: changedFiles.length,
    conversationId: capturedConversationId,
    telemetryStatus: normalizedUsage.status
  });

  const isDeadlineExceeded =
    nodeTimedOut ||
    exitCode === CLI_PROVIDER_CAPABILITIES.antigravity.deadlineExitCode ||
    /DEADLINE_EXCEEDED|print_timeout/i.test(stderr) ||
    /DEADLINE_EXCEEDED|print_timeout/i.test(String(cliResult?.error ?? '')) ||
    /^(TIMEOUT|DEADLINE_EXCEEDED)$/i.test(String(cliResult?.status ?? ''));

  const resolvedRoot = fs.realpathSync(params.workspacePath);
  const validateReport = (responseText: string) => {
    const parsed = parseExecutionReportJson(responseText);
    const validated = validateExecutionReportFields(parsed, afterFiles);
    const invalidOrMissing = validated.modifiedFiles.filter((rel) => {
      const candidate = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(resolvedRoot, rel);
      const cNorm = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
      const rNorm = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
      if (cNorm !== rNorm && !cNorm.startsWith(`${rNorm}${path.sep}`)) {
        return true;
      }
      if (!fs.existsSync(candidate)) {
        return true;
      }
      try {
        const realCandidate = fs.realpathSync(candidate);
        const rcNorm = process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
        return rcNorm !== rNorm && !rcNorm.startsWith(`${rNorm}${path.sep}`);
      } catch {
        return true;
      }
    });
    if (invalidOrMissing.length > 0) {
      throw new DevBridgeDomainError(
        'MISSING_EXECUTION_EVIDENCE',
        `Reported modifiedFiles missing or outside workspace ${params.workspacePath}: ${invalidOrMissing.join(', ')}`
      );
    }
    return validated;
  };

  if (isDeadlineExceeded) {
    // 1. Check whether partial response already contains a complete, valid report before timing out.
    if (cliResult?.response) {
      try {
        const validated = validateReport(String(cliResult.response));
        return {
          ...validated,
          providerInputTokens: normalizedUsage.inputTokens,
          providerCachedTokens: normalizedUsage.cachedTokens,
          providerOutputTokens: normalizedUsage.outputTokens,
          conversationId: capturedConversationId,
          policyEvidence: capturedPolicyEvidence
        };
      } catch {
        // continue to deterministic file verification / partial timeout recovery
      }
    }

    // 2. If generated/updated workspace files already pass deterministic verification, recover without another AI call.
    if (changedFiles.length > 0 || (existingFiles.length === 0 && afterFiles.length > 0)) {
      const recovery = runDeterministicWorkspaceVerification(
        params.workspacePath,
        afterFiles,
        15_000,
        buildTaskVerificationMeta(params.task),
        params.sandbox?.enabled
          ? {
              enabled: true,
              launcherPathOverride: params.sandbox.launcherPathOverride,
              readonlyDirs: params.sandbox.readonlyDirs
            }
          : undefined
      );
      if (recovery.verified) {
        params.onProgress?.({
          projectId: params.projectId,
          taskId: params.taskId,
          phase: 'testing',
          message: `Recovered completed workspace after CLI timeout (${recovery.testResults}).`
        });
        return {
          summary: `${recovery.summary} Recovered directly after turn deadline (${Math.round(elapsedMs / 1000)}s).`,
          modifiedFiles: (changedFiles.length > 0 ? changedFiles : afterFiles).slice(0, 500),
          commandsExecuted: recovery.commandsExecuted!,
          testResults: recovery.testResults!,
          passedTests: recovery.passedTests!,
          failedTests: recovery.failedTests!,
          providerInputTokens: normalizedUsage.inputTokens,
          providerCachedTokens: normalizedUsage.cachedTokens,
          providerOutputTokens: normalizedUsage.outputTokens,
          conversationId: capturedConversationId,
          policyEvidence: capturedPolicyEvidence
        };
      }
    }

    const partialResponseSnippet = cliResult?.response
      ? String(cliResult.response).slice(0, 600)
      : stdout.slice(-400);

    const diagnostics: WorkerDiagnostics = {
      isTimeout: true,
      isDeadlineExceeded: true,
      exitCode,
      conversationId: capturedConversationId,
      conversationSupportedForResume: Boolean(
        capturedConversationId && CLI_PROVIDER_CAPABILITIES.antigravity.supportsConversationResume
      ),
      changedFiles,
      partialSummary: partialResponseSnippet,
      partialStdoutBytes: stdout.length,
      elapsedMs,
      inputTokens: normalizedUsage.inputTokens,
      cachedTokens: normalizedUsage.cachedTokens,
      outputTokens: normalizedUsage.outputTokens
    };

    const budgetDesc =
      params.timeoutMs !== null ? `${Math.round(params.timeoutMs / 1000)}s step budget` : 'turn';
    const fileDesc =
      changedFiles.length > 0
        ? ` Preserved ${changedFiles.length} file(s): ${changedFiles.slice(0, 6).join(', ')}.`
        : '';
    throw new WorkerPartialTimeoutError(
      `Antigravity CLI hit ${cliResult?.status ?? 'DEADLINE_EXCEEDED'} (exit=${exitCode ?? 'SIGKILL'}, ${Math.round(elapsedMs / 1000)}s/${budgetDesc}).${fileDesc}`,
      diagnostics
    );
  }

  if (exitCode !== 0) {
    throw new Error(
      `Antigravity CLI exited with code ${exitCode}. stderr=${stderr.slice(0, 400)} stdout=${stdout.slice(0, 400)}`
    );
  }

  if (!cliResult) {
    throw cliParseErr instanceof Error
      ? cliParseErr
      : new Error('Antigravity CLI returned invalid JSON output.');
  }

  if (cliResult.status && cliResult.status !== 'SUCCESS') {
    throw new Error(
      `Antigravity CLI returned status=${cliResult.status}: ${cliResult.error || cliResult.response || ''}`
    );
  }

  const responseText = String(cliResult.response ?? '');
  const { summary, modifiedFiles, commandsExecuted, testResults, passedTests, failedTests } =
    validateReport(responseText);

  return {
    summary,
    modifiedFiles,
    commandsExecuted,
    testResults,
    passedTests,
    failedTests,
    providerInputTokens: normalizedUsage.inputTokens,
    providerCachedTokens: normalizedUsage.cachedTokens,
    providerOutputTokens: normalizedUsage.outputTokens,
    conversationId: capturedConversationId,
    policyEvidence: capturedPolicyEvidence
  };
}

export function createRealEngineAdapters(options: RealEngineAdapterOptions): EngineAdapters {
  const mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
  const defaultPlannerReviewerTimeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs !== null && Number.isFinite(options.timeoutMs)
      ? Math.max(5_000, Math.round(options.timeoutMs))
      : null;
  const defaultWorkerTimeoutMs =
    options.workerTimeoutMs !== undefined &&
    options.workerTimeoutMs !== null &&
    Number.isFinite(options.workerTimeoutMs)
      ? Math.max(5_000, Math.round(options.workerTimeoutMs))
      : null;
  const cliMaxTurnTimeoutMs =
    options.cliMaxTurnTimeoutMs !== undefined &&
    options.cliMaxTurnTimeoutMs !== null &&
    Number.isFinite(options.cliMaxTurnTimeoutMs) &&
    options.cliMaxTurnTimeoutMs > 0
      ? Math.round(options.cliMaxTurnTimeoutMs)
      : null;

  const resolveEffectiveStepTimeout = (
    stepTimeoutMs: number | null | undefined,
    fallback: number | null
  ): number | null => {
    const raw = stepTimeoutMs !== undefined ? stepTimeoutMs : fallback;
    if (raw === null || raw === undefined || !Number.isFinite(raw) || raw <= 0) {
      return null;
    }
    const clampedToTurnCap =
      cliMaxTurnTimeoutMs !== null ? Math.min(raw, cliMaxTurnTimeoutMs) : raw;
    return Math.max(5_000, Math.round(clampedToTurnCap));
  };

  const env = { ...process.env, DEVBRIDGE_STORE_DIR: options.storeDir };
  const logger = createStderrLogger('devbridge-real-adapters');

  let cachedPlanner: CodexPlannerRunner | null = null;
  let cachedReviewer: CodexReviewRunner | null = null;
  const getPlanner = () => {
    if (!cachedPlanner) {
      const codexExe = options.codexExecutable ?? resolveCodexExecutable();
      cachedPlanner = new CodexPlannerRunner({
        codexExecutable: codexExe,
        mcpServerName,
        storeDirOverride: options.storeDir,
        dedupStatePath: path.join(options.storeDir, 'planner-dedup.json'),
        timeoutMs: defaultPlannerReviewerTimeoutMs,
        logger
      });
    }
    return cachedPlanner;
  };
  const getReviewer = () => {
    if (!cachedReviewer) {
      const codexExe = options.codexExecutable ?? resolveCodexExecutable();
      cachedReviewer = new CodexReviewRunner({
        codexExecutable: codexExe,
        mcpServerName,
        storeDirOverride: options.storeDir,
        dedupStatePath: path.join(options.storeDir, 'review-dedup.json'),
        timeoutMs: defaultPlannerReviewerTimeoutMs,
        logger
      });
    }
    return cachedReviewer;
  };

  const restricted = options.restrictedAutomatic === true;
  const allowLegacyAg = options.allowExplicitLegacyAntigravityRecovery === true;
  const dedicatedWorker = options.dedicatedWorkerAdapter
    ? options.dedicatedWorkerAdapter
    : options.dedicatedWorkerPipePath
      ? new DedicatedWorkerPipelineAdapter({
          pipePath: options.dedicatedWorkerPipePath,
          brokerPathOverride: options.dedicatedWorkerBrokerPath,
          sandboxLauncherPathOverride: options.sandboxLauncherPathOverride,
          getEvidence: options.getDedicatedWorkerEvidence
        })
      : null;
  function ensureSandbox() {
    if (!restricted || !options.requirePreventiveIsolation || options.allowNetworkInSandbox ||
        !probeWindowsIsolationCapability({ launcherPathOverride: options.sandboxLauncherPathOverride }).osSandboxAvailable) {
      throw new DevBridgeDomainError('SECURE_PROVIDER_EXECUTION_UNAVAILABLE', 'Restricted execution requires the Windows AppContainer launcher.');
    }
  }
  const executableFor = (provider: 'chatgpt'|'antigravity') => provider === 'chatgpt'
    ? options.codexExecutable ?? resolveCodexExecutable()
    : resolveAntigravityExecutable(options.antigravityExecutable);
  const verifyLegacyAgyOAuth = () => {
    const agyExe = executableFor('antigravity');
    const cleanEnv: NodeJS.ProcessEnv = {};
    for (const k of ['SystemRoot','WINDIR','COMSPEC','USERPROFILE','HOME','LOCALAPPDATA',
      'APPDATA','HOMEDRIVE','HOMEPATH','USERNAME','TEMP','TMP','TMPDIR','LANG','USER','PATH']) {
      if (process.env[k]) cleanEnv[k] = process.env[k];
    }
    const raw = execFileSync(agyExe, [...(options.antigravityArgsPrefix ?? []), 'login', '--status'], {
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true
    });
    if (!/signed in as .+\(Google OAuth\)/i.test(raw) || /not signed|signed out|api[ _-]?key/i.test(raw)) {
      throw new DevBridgeDomainError('PROVIDER_AUTH_MISSING', 'Google OAuth login could not be confirmed for Antigravity recovery.');
    }
  };

  return {
    async assertAutomaticExecutionAllowed(stage, userId) {
      if (dedicatedWorker && stage !== 'chatgpt') {
        const evidence = userId ? await options.readWorkerConnections?.(userId) : undefined;
        const wReadiness = dedicatedWorker.getReadiness(evidence);
        if (!wReadiness.automaticExecutionReady) {
          throw new DevBridgeDomainError(
            'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
            `Dedicated worker blocked: ${wReadiness.blockingReasons.join(' ')}`
          );
        }
      }
      if (dedicatedWorker) {
        ensureSandbox();
        if (stage !== 'antigravity') await restrictedSession('chatgpt', executableFor('chatgpt'));
        return;
      }
      if (allowLegacyAg && (!restricted || stage === 'antigravity')) {
        if (!probeWindowsIsolationCapability({ launcherPathOverride: options.sandboxLauncherPathOverride }).osSandboxAvailable) {
          throw new DevBridgeDomainError('SANDBOX_UNAVAILABLE', 'Legacy Antigravity recovery still requires devbridge-sandbox.exe to verify generated code.');
        }
        verifyLegacyAgyOAuth();
        if (stage === 'antigravity') return;
      }
      ensureSandbox();
      const providers = stage
        ? [stage]
        : (allowLegacyAg ? (['chatgpt'] as const) : (['chatgpt', 'antigravity'] as const));
      await Promise.all(providers.map((provider) => restrictedSession(provider, executableFor(provider))));
      if (allowLegacyAg && !stage) verifyLegacyAgyOAuth();
    },
    async runPlanner({
      userId,
      projectId,
      goalSummary,
      onProcessSpawned,
      project,
      briefSpec,
      workspacePath,
      stepTimeoutMs
    }): Promise<PlannerOutput> {
      if (restricted) ensureSandbox(); else assertSecureCliExecution('chatgpt');
      const canonicalWorkspace = validateAndAuthorizeWorkspacePath(workspacePath, options.workspaceGuard);
      const effectiveBrief =
        briefSpec ??
        parseProjectBrief({
          projectId,
          name: String(project?.name ?? `Project ${projectId}`),
          description: String(project?.description ?? goalSummary),
          rawFeatures: String(project?.raw_features ?? ''),
          featuresList: Array.isArray(project?.requirements)
            ? (project?.requirements as unknown[]).map(String)
            : [],
          projectTypes: Array.isArray(project?.project_types)
            ? (project?.project_types as unknown[]).map(String)
            : undefined,
          languages: String(project?.preferred_languages ?? ''),
          instructions: String(project?.additional_instructions ?? ''),
          targetDurationMinutes: Number(project?.target_duration_minutes ?? 0),
          revision: Number(project?.brief_revision ?? 1)
        });
      if (restricted) {
        return restrictedPlan({executable:executableFor('chatgpt'),timeoutMs:stepTimeoutMs,track:onProcessSpawned},
          effectiveBrief,canonicalWorkspace);
      }
      const fullRequirements =
        effectiveBrief.requirements.length > 0
          ? effectiveBrief.requirements.map((r) => r.sourceText)
          : [goalSummary];
      const briefChunks = buildBoundedBriefChunks(effectiveBrief, 12_000);
      const manifestCheck = verifyManifestCompleteness(
        effectiveBrief,
        briefChunks.chunks.flatMap((c) => c.requirementIds)
      );
      if (!manifestCheck.complete) {
        throw new DevBridgeDomainError(
          'BRIEF_CHUNK_MANIFEST_INCOMPLETE',
          `Bounded brief partition omitted requirement(s): ${manifestCheck.missingMandatoryIds.join(', ')}`
        );
      }

      await ensureLocalProjectRegistration({
        storeDir: options.storeDir,
        userId,
        projectId,
        canonicalWorkspace,
        projectName: effectiveBrief.name || `Project ${projectId}`,
        projectDescription: effectiveBrief.description || goalSummary,
        requirements: fullRequirements,
        rawFeatures: effectiveBrief.rawFeatures,
        instructions: effectiveBrief.instructions,
        languages: effectiveBrief.languages,
        projectTypes: effectiveBrief.projectTypes,
        targetDurationMinutes: effectiveBrief.targetDurationMinutes,
        briefRevision: effectiveBrief.revision,
        briefHash: effectiveBrief.hash,
        briefSpec: effectiveBrief as unknown as Record<string, unknown>,
        env
      });

      const effectiveTimeoutMs = resolveEffectiveStepTimeout(
        stepTimeoutMs,
        defaultPlannerReviewerTimeoutMs
      );
      const res = await getPlanner().handlePlanningEvent({
        request_id: `req_${Date.now()}`,
        project_id: projectId,
        goal_summary: effectiveBrief.description || goalSummary,
        timeoutMs: effectiveTimeoutMs
      });

      if (!res || res.exit_code !== 0) {
        throw new Error(`CodexPlannerRunner failed with exit_code=${res?.exit_code}`);
      }

      const { snapshot } = await readCommStoreSnapshot('chatgpt', env);
      const plan = snapshot.plans.find((p) => p.project_id === projectId);
      const tasks = snapshot.tasks.filter((t) => t.project_id === projectId);
      if (!plan || tasks.length === 0) {
        throw new Error('CodexPlannerRunner completed without producing a plan and tasks.');
      }

      const normalizedPlanUsage = normalizeProviderTokenTelemetry(res.usage, 'codex');
      if (normalizedPlanUsage.status === 'inconsistent') {
        logger.warn('codex_planner_inconsistent_token_telemetry', {
          projectId,
          reason: normalizedPlanUsage.reason ?? 'unknown'
        });
      }
      return {
        planKey: plan.plan_id,
        title: plan.title,
        summary: plan.summary,
        briefSpec: effectiveBrief,
        tasks: tasks.map((t) => ({
          taskKey: t.task_id,
          title: t.title,
          instructions: t.instructions,
          acceptanceCriteria: t.acceptance_criteria,
          requirementIds: t.requirement_ids,
          verificationMethod: t.verification_method,
          artifacts: t.artifacts,
          targetFiles: t.target_files,
          dependsOn: t.depends_on,
          priority: t.priority,
          requiresReview: t.requires_review
        })),
        creditsUsed: Math.max(
          100,
          Math.round((normalizedPlanUsage.inputTokens + normalizedPlanUsage.outputTokens) / 10)
        ),
        providerInputTokens: normalizedPlanUsage.inputTokens,
        providerCachedTokens: normalizedPlanUsage.cachedTokens,
        providerOutputTokens: normalizedPlanUsage.outputTokens
      };
    },

    async runWorker({
      userId,
      projectId,
      task,
      briefSpec: passedBriefSpec,
      workspacePath,
      attemptNumber,
      workspaceApproved,
      stepTimeoutMs,
      conversationId,
      changedFilesHint,
      partialSummaryHint,
      divideRecommended,
      onProcessSpawned,
      onProgress,
      onBeforePromote
    }): Promise<WorkerExecutionOutput> {
      if (workspaceApproved !== true) {
        throw new DevBridgeDomainError(
          'WORKSPACE_APPROVAL_REQUIRED',
          'Explicit user workspace approval is required before AI execution.'
        );
      }
      const canonicalWorkspace = validateAndAuthorizeWorkspacePath(workspacePath, options.workspaceGuard);
      const localTaskId = String(task.task_key ?? task.id);

      const isValidBriefSpec = (candidate: unknown): candidate is ProjectBriefSpec => {
        if (!candidate || typeof candidate !== 'object') return false;
        const b = candidate as Record<string, unknown>;
        return (
          b.sourceComplete === true &&
          typeof b.hash === 'string' &&
          b.hash.trim().length >= 16 &&
          Array.isArray(b.mandatoryIds)
        );
      };

      let resolvedBrief: ProjectBriefSpec | undefined = isValidBriefSpec(passedBriefSpec)
        ? passedBriefSpec
        : isValidBriefSpec((task as Record<string, unknown>).brief_spec)
          ? ((task as Record<string, unknown>).brief_spec as ProjectBriefSpec)
          : undefined;

      if (!resolvedBrief) {
        for (const role of ['chatgpt', 'antigravity'] as const) {
          const { snapshot } = await readCommStoreSnapshot(role, env);
          const proj = snapshot.projects.find((p) => p.project_id === projectId);
          if (proj && isValidBriefSpec(proj.brief_spec)) {
            const hash = String(proj.brief_hash ?? proj.brief_spec.hash ?? '');
            if (hash.trim().length >= 16) {
              resolvedBrief = {
                ...proj.brief_spec,
                hash: hash.trim(),
                revision: Number(proj.brief_revision ?? proj.brief_spec.revision ?? 1)
              };
              break;
            }
          }
        }
      }

      const taskReqIds = Array.isArray(task.requirement_ids)
        ? (task.requirement_ids as unknown[]).map(String).filter(Boolean)
        : [];
      if (taskReqIds.length > 0 && !resolvedBrief) {
        throw new DevBridgeDomainError(
          'MISSING_CANONICAL_BRIEF',
          `Canonical project brief with SHA-256 hash is required before executing requirement-linked task "${localTaskId}". Pass briefSpec or register the project brief first.`
        );
      }

      if (dedicatedWorker && !restricted) throw new DevBridgeDomainError('SECURE_PROVIDER_EXECUTION_UNAVAILABLE','Dedicated worker requires restricted execution.');
      if (dedicatedWorker || (restricted && !allowLegacyAg) || options.executeProposalStep) {
        if (restricted) ensureSandbox();
        const executionId = `prop-${localTaskId}-a${attemptNumber}-${Date.now()}`;
        const approvedTargets = Array.isArray(task.target_files)
          ? task.target_files.map((f) => String(f ?? '').trim()).filter(Boolean)
          : [];
        const briefRev = Number(resolvedBrief?.revision ?? task.brief_revision ?? 1);
        const briefHash = String(resolvedBrief?.hash ?? '').trim().toLowerCase();
        const fingerprintTargets = !restricted && approvedTargets.length ? approvedTargets : undefined;
        const fpBefore = computeWorkspaceSourceFingerprint(canonicalWorkspace, fingerprintTargets);
        const binding = { projectId,taskId:String(task.id ?? localTaskId),executionId,
          briefRevision:briefRev,briefHash,sourceFingerprint:fpBefore };
        const context = buildWorkerRequirementContext(task,resolvedBrief);
        if (restricted && (!context.valid || context.overflow || !briefHash || !taskReqIds.length)) {
          throw new DevBridgeDomainError('MISSING_REQUIREMENT_CONTEXT','Complete task bindings are required.');
        }
        const proposal = dedicatedWorker
          ? await (async () => {
              let cancelled = false;
              const cancelHook = onProcessSpawned?.({
                id: executionId,
                kill: () => {
                  cancelled = true;
                  void dedicatedWorker.cancelTask(projectId, binding.taskId, attemptNumber).catch(() => undefined);
                }
              });
              try {
                if (cancelled) throw new DevBridgeDomainError('JOB_CANCELLED','Cancelled before dispatch.');
                const resp = await dedicatedWorker.requestProposal({
                  projectId,
                  taskId: binding.taskId,
                  payload: {
                    prompt: JSON.stringify({
                      requirements: context.summaryBlock,
                      targets: approvedTargets,
                      title: task.title,
                      instructions: task.instructions,
                      corrections: task.requested_corrections
                    }),
                    attemptNumber,
                    briefRevision: briefRev,
                    briefHash,
                    sourceFingerprint: fpBefore,
                    timeoutMs: stepTimeoutMs ?? 120_000
                  }
                });
                if (cancelled) throw new DevBridgeDomainError('JOB_CANCELLED','Discarded cancelled worker response.');
                if (!resp.ok || !resp.data) {
                  throw new DevBridgeDomainError(
                    resp.code ?? 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
                    resp.message ?? 'Dedicated worker proposal generation failed.'
                  );
                }
                const data = resp.data as Record<string, unknown>;
                return {
                  schemaVersion: '1.0' as const,
                  ...binding,
                  implementationSummary: String(data.implementationSummary ?? ''),
                  proposedFiles: Array.isArray(data.proposedFiles)
                    ? (data.proposedFiles as StructuredProposal['proposedFiles'])
                    : []
                };
              } finally {
                cancelHook?.();
              }
            })()
          : restricted
            ? await restrictedProposal({executable:executableFor('antigravity'),timeoutMs:stepTimeoutMs,track:onProcessSpawned},
                canonicalWorkspace,context.summaryBlock,binding,approvedTargets,task)
            : await options.executeProposalStep!({...binding,approvedTargets,task,attemptNumber});

        const validationContext = {
          projectId,
          taskId: String(task.id ?? localTaskId),
          executionId,
          briefRevision: briefRev,
          briefHash,
          sourceFingerprint: fpBefore,
          approvedTargets,
          workspaceDir: canonicalWorkspace
        };

        const preCheck = validateStructuredProposal(proposal, validationContext);
        if (!preCheck.ok) {
          throw new DevBridgeDomainError(
            preCheck.code ?? 'PROPOSAL_INVALID',
            preCheck.reason ?? 'Structured provider proposal failed validation.'
          );
        }

        const sandboxCfg = options.requirePreventiveIsolation
          ? {
              enabled: true,
              launcherPathOverride: options.sandboxLauncherPathOverride,
              readonlyDirs: options.sandboxReadonlyDirs ? [...options.sandboxReadonlyDirs] : undefined
            }
          : undefined;

        type VerifiedRun = Awaited<ReturnType<typeof runRuntimeTaskVerification>>;
        const verified: {run?:VerifiedRun} = {};
        let detVerify: ReturnType<typeof runDeterministicWorkspaceVerification> | null = null;
        if (restricted) guardRestrictedTargets(canonicalWorkspace,preCheck.normalizedFiles!);
        const promoRes = await validateAndPromoteProposal({
          proposal: preCheck.proposal!,
          validationContext,
          requireGuard: restricted,
          computeFingerprint: (dir) =>
            computeWorkspaceSourceFingerprint(
              dir,
              fingerprintTargets
            ),
          onBeforePromote: async () => {
            const effectiveGuard = onBeforePromote ?? options.onBeforeProposalPromote;
            if (!effectiveGuard) {
              if (restricted) {
                return {
                  ok: false,
                  code: 'PROMOTION_GUARD_MISSING',
                  reason: 'Mandatory per-execution promotion authorization guard is missing.'
                };
              }
              return { ok: true };
            }
            const guard = await effectiveGuard();
            if (!guard || guard.ok !== true) {
              return guard ?? { ok: false, code: 'PROMOTION_GUARD_REJECTED', reason: 'Promotion guard rejected write.' };
            }
            if (restricted) guardRestrictedTargets(canonicalWorkspace, preCheck.normalizedFiles!);
            return guard;
          },
          validateIsolatedWorkspace: async (isoDir) => {
            if (restricted) {
              const evidenceContext = {
                executionId,projectId,taskId:binding.taskId,attemptNumber,briefRevision:briefRev,
                briefHash,authorizedWorkspaceId:path.resolve(canonicalWorkspace)
              };
              const params: Parameters<typeof runRuntimeTaskVerification>[0] = {
                ...evidenceContext,workspacePath:isoDir,task,briefSpec:resolvedBrief,commandsExecuted:[],
                remainingBudgetMs:stepTimeoutMs,
                workRes:{passedTests:0,failedTests:0,testResults:'',modifiedFiles:proposal.proposedFiles.map(f=>f.path)},
                sandbox:{enabled:true,launcherPathOverride:options.sandboxLauncherPathOverride,
                  evidenceContext,onEvidence:evidence=>{params.policyEvidence=evidence;}}
              };
              const run=await runRuntimeTaskVerification(params);
              const checks=run.evidence.requirementChecks as RequirementEvidenceRecord[];
              if (!validateTrustedPolicyEvidence(params.policyEvidence ?? null,
                    {...evidenceContext,requirePreventiveSandbox:true}).valid ||
                  run.runtimeFailed || !run.runtimePassed || !checks.length ||
                  !taskReqIds.every(id=>checks.some(c=>c.requirementId===id && c.passed===true))) {
                return {ok:false,reason:'AppContainer test evidence or requirement verification incomplete. No changes promoted.'};
              }
              run.evidence.policyEvidence=params.policyEvidence;
              verified.run=run;
              return {ok:true};
            }
            detVerify = runDeterministicWorkspaceVerification(
              isoDir,
              approvedTargets,
              resolveEffectiveStepTimeout(stepTimeoutMs, defaultWorkerTimeoutMs) ?? 25_000,
              {
                targetFiles: approvedTargets,
                verificationMethod:
                  typeof task.verification_method === 'string' ? task.verification_method : undefined,
                acceptanceCriteria: Array.isArray(task.acceptance_criteria)
                  ? task.acceptance_criteria.map(String)
                  : undefined,
                instructions: typeof task.instructions === 'string' ? task.instructions : undefined
              },
              sandboxCfg
            );
            return detVerify.verified
              ? { ok: true }
              : { ok: false, reason: detVerify.summary || 'Isolated deterministic verification failed.' };
          }
        });

        if (!promoRes.ok) {
          throw new DevBridgeDomainError(
            promoRes.code ?? 'PROPOSAL_PROMOTION_FAILED',
            promoRes.reason ?? 'Controlled proposal promotion failed; original workspace preserved.'
          );
        }

        if (restricted) {
          const run=verified.run;
          if (!run || computeWorkspaceSourceFingerprint(canonicalWorkspace)!==run.sourceFingerprint)
            throw new DevBridgeDomainError('SOURCE_FINGERPRINT_MISMATCH','Promoted workspace needs re-verification.');
          return {
            reportKey: `RPT-${localTaskId}-A${attemptNumber}`,
            implementationSummary:proposal.implementationSummary,modifiedFiles:promoRes.promotedFiles,
            commandsExecuted:run.runtimeCommands,testResults:run.runtimeTestResults,
            passedTests:run.runtimePassed,failedTests:run.runtimeFailed,completionStatus:'READY_FOR_REVIEW',
            evidence:run.evidence,verificationRunId:run.verificationRunId,sourceFingerprint:run.sourceFingerprint,
            creditsUsed:1500
          };
        }
        const finalDet = detVerify as ReturnType<typeof runDeterministicWorkspaceVerification> | null;
        return {
          reportKey: `RPT-${localTaskId}-A${attemptNumber}`,
          implementationSummary: preCheck.proposal!.implementationSummary,
          modifiedFiles: promoRes.promotedFiles,
          commandsExecuted: ['proposal-pipeline:validateAndPromoteProposal'],
          testResults: finalDet?.summary || 'Verified inside isolated workspace.',
          passedTests: finalDet?.passedTests ?? 0,
          failedTests: finalDet?.failedTests ?? 0,
          completionStatus: 'READY_FOR_REVIEW',
          creditsUsed: 1500
        };
      }

      // Fail early BEFORE claiming or spending recovery authorization if CLI command line would overflow on Windows.
      if (!options.executeWorkspaceStep) {
        const preCtx = buildWorkerRequirementContext(task, resolvedBrief);
        if (!preCtx.valid) {
          throw new DevBridgeDomainError(
            'MISSING_REQUIREMENT_CONTEXT',
            `Worker task "${localTaskId}" cannot start with missing requirement context: ${preCtx.missingRequirementIds.join(', ')}`
          );
        }
        if (preCtx.overflow) {
          throw new DevBridgeDomainError(
            'WORKER_CONTEXT_OVERFLOW',
            `Worker task "${localTaskId}" complete context (${preCtx.summaryBlock.length} chars) exceeds single-turn limit without truncating mandatory items.`
          );
        }
        const previewBudget = validateWorkerCommandBudgetForTask({
          task,
          briefSpec: resolvedBrief,
          workspacePath: canonicalWorkspace,
          attemptNumber,
          stepTimeoutMs: resolveEffectiveStepTimeout(stepTimeoutMs, defaultWorkerTimeoutMs),
          antigravityExecutable: options.antigravityExecutable,
          agyArgsPrefix: options.antigravityArgsPrefix,
          conversationId,
          changedFilesHint,
          partialSummaryHint,
          divideRecommended
        });
        if (!previewBudget.ok) {
          throw new DevBridgeDomainError(
            'WORKER_COMMAND_LINE_TOO_LONG',
            previewBudget.reason ?? 'Task prompt exceeds Windows command-line limit; split the task into smaller batches.'
          );
        }
      }

      const preLaunchTaskRec = task as Record<string, unknown>;
      const preLaunchReqIds = Array.isArray(preLaunchTaskRec.requirement_ids)
        ? (preLaunchTaskRec.requirement_ids as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
        : [];
      const preLaunchHasBoundaryReq = Boolean(
        resolvedBrief &&
          preLaunchReqIds.some((rid) => {
            const r = resolvedBrief.requirements.find((item) => item.id === rid);
            return (
              r &&
              r.mandatory !== false &&
              /\b(?:do not modify devbridge|never modify devbridge|unrelated project folders?)\b/i.test(
                String(r.sourceText ?? '')
              )
            );
          })
      );
      const requireSandbox = Boolean(options.requirePreventiveIsolation || preLaunchHasBoundaryReq);
      if (requireSandbox) {
        // Fail closed BEFORE claiming any task lease, consuming any grant, or launching any worker!
        const isoCap = probeWindowsIsolationCapability({
          launcherPathOverride: options.sandboxLauncherPathOverride
        });
        if (!isoCap.osSandboxAvailable) {
          throw new DevBridgeDomainError(
            'UNSUPPORTED_MANDATORY_CHECK',
            `Preventive Windows AppContainer isolation is required but unavailable: ${isoCap.reason}`
          );
        }
      }

      await ensureLocalTaskReadyForWorker(
        options.storeDir,
        userId,
        projectId,
        canonicalWorkspace,
        task,
        localTaskId,
        env,
        resolvedBrief
      );

      const mcpCfg = getMcpServerConfig(env);
      const transport = new StdioClientTransport({
        command: mcpCfg.command,
        args: [mcpCfg.entry],
        env: { ...process.env, DEVBRIDGE_STORE_DIR: options.storeDir } as Record<string, string>,
        stderr: 'pipe'
      });
      const client = new Client({ name: 'devbridge-orchestrator-ag', version: '0.2.2' }, { capabilities: {} });
      await client.connect(transport);

      const effectiveWorkerTimeoutMs = resolveEffectiveStepTimeout(
        stepTimeoutMs,
        defaultWorkerTimeoutMs
      );
      // MCP limits each claim and renewal to one hour. The renewal timer below
      // keeps longer workers covered without shortening the execution budget.
      const leaseSec =
        effectiveWorkerTimeoutMs !== null
          ? Math.min(3600, Math.max(120, Math.ceil(effectiveWorkerTimeoutMs / 1000) + 60))
          : 600;

      const activeWorkerProcs = new Set<{ kill: (sig?: NodeJS.Signals | number) => boolean | void }>();
      const trackedOnProcessSpawned: ProcessSpawnTracker | undefined = (proc) => {
        activeWorkerProcs.add(proc);
        const outerUnreg = onProcessSpawned?.(proc);
        return () => {
          activeWorkerProcs.delete(proc);
          outerUnreg?.();
        };
      };
      const abortController = new AbortController();
      let leaseOwnershipError: Error | null = null;
      let rejectOnLeaseLoss: ((err: Error) => void) | null = null;

      let leaseTimer: ReturnType<typeof setInterval> | null = null;
      try {
        const assertToolOk = (label: string, toolRes: unknown) => {
          const r = toolRes as { isError?: boolean; content?: Array<{ text?: string }> };
          if (r && r.isError) {
            const msg = r.content?.map((c) => c.text ?? '').join(' ') || 'MCP tool error';
            throw new Error(`Antigravity MCP ${label} failed: ${msg}`);
          }
        };

        assertToolOk(
          'claim_task',
          await client.callTool({
            name: 'claim_task',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              lease_seconds: leaseSec
            }
          })
        );

        assertToolOk(
          'update_status(IN_PROGRESS)',
          await client.callTool({
            name: 'update_status',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              status: 'IN_PROGRESS',
              note: `Antigravity AI executing attempt ${attemptNumber} in ${workspacePath}`
            }
          })
        );

        const renewEveryMs = Math.max(
          25,
          Number(options.leaseRenewalIntervalMs ?? 60_000) || 60_000
        );
        leaseTimer = setInterval(() => {
          void client
            .callTool({
              name: 'renew_lease',
              arguments: {
                project_id: projectId,
                task_id: localTaskId,
                lease_seconds: leaseSec
              }
            })
            .then((toolRes) => {
              const r = toolRes as { isError?: boolean; content?: Array<{ text?: string }> };
              if (r && r.isError) {
                const msg = r.content?.map((c) => c.text ?? '').join(' ') || 'renew_lease rejected';
                throw new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `MCP renew_lease rejected: ${msg}`);
              }
            })
            .catch((err) => {
              if (leaseOwnershipError) return;
              leaseOwnershipError =
                err instanceof Error
                  ? new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `Task lease renewal failed: ${err.message}`)
                  : new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `Task lease renewal failed: ${String(err)}`);
              abortController.abort();
              if (leaseTimer) {
                clearInterval(leaseTimer);
                leaseTimer = null;
              }
              for (const proc of activeWorkerProcs) {
                try {
                  proc.kill('SIGKILL');
                } catch {
                  // ignore kill error
                }
              }
              rejectOnLeaseLoss?.(leaseOwnershipError);
            });
        }, renewEveryMs);
        leaseTimer.unref?.();

        let workRes: {
          summary: string;
          modifiedFiles: string[];
          commandsExecuted: string[];
          testResults: string;
          passedTests: number;
          failedTests: number;
          providerInputTokens?: number;
          providerCachedTokens?: number;
          providerOutputTokens?: number;
          verificationOnly?: boolean;
          conversationId?: string | null;
          policyEvidence?: ExecutionPolicyEvidence | null;
        };
        let isoManifest: IsolatedWorkspaceManifest | null = null;
        let executionWorkspace = canonicalWorkspace;
        let activePolicyEvidence: ExecutionPolicyEvidence | null = null;
        if (requireSandbox) {
          isoManifest = createIsolatedWorkspaceCopy(canonicalWorkspace);
          executionWorkspace = isoManifest.isolatedWorkspace;
        }
        const effectiveProtectedRoots: string[] = (() => {
          if (Array.isArray(options.protectedRoots) && options.protectedRoots.length > 0) {
            return options.protectedRoots;
          }
          const roots: string[] = [];
          const appRoot = path.resolve(process.cwd());
          if (appRoot && appRoot.toLowerCase() !== canonicalWorkspace.toLowerCase()) {
            roots.push(appRoot);
          }
          return roots;
        })();
        let policyBaseline =
          effectiveProtectedRoots.length > 0
            ? captureProtectedPathSnapshot({
                authorizedWorkspaceRoot: canonicalWorkspace,
                protectedRoots: effectiveProtectedRoots
              })
            : null;
        let policyAudit: ExecutionPolicyAuditResult | null = null;
        try {
          const leaseAbortPromise = new Promise<never>((_, reject) => {
            rejectOnLeaseLoss = reject;
            if (leaseOwnershipError) {
              reject(leaseOwnershipError);
            }
          });
          const executeStepPromise = (async () => {
            if (options.executeWorkspaceStep) {
              return await options.executeWorkspaceStep({
                workspacePath: executionWorkspace,
                task,
                attemptNumber
              });
            }
            const existingFiles = discoverAllAuthorizedWorkspaceFiles(executionWorkspace).allFiles;
            const taskRec = task as Record<string, unknown>;
            const taskCorrections = Array.isArray(taskRec.requested_corrections)
              ? (taskRec.requested_corrections as unknown[]).filter((c) => String(c ?? '').trim().length > 0)
              : [];
            const hasUnresolvedCorrections =
              taskCorrections.length > 0 ||
              String(taskRec.latest_review_decision ?? '').toUpperCase() === 'CHANGES_REQUIRED' ||
              Boolean(partialSummaryHint && /CHANGES_REQUIRED|requested correction/i.test(partialSummaryHint));
            const allowPrecheck =
              options.enableVerificationOnlyRecovery !== false && !hasUnresolvedCorrections;
            const workerBriefRevision = Number(task.brief_revision ?? resolvedBrief?.revision ?? 1);
            const workerBriefHash = String(resolvedBrief?.hash ?? '');
            const sandboxCfg = requireSandbox && isoManifest
              ? {
                  enabled: true,
                  writableDirs: [isoManifest.isolatedWorkspace],
                  readonlyDirs: options.sandboxReadonlyDirs ? [...options.sandboxReadonlyDirs] : undefined,
                  allowNetwork: Boolean(options.allowNetworkInSandbox),
                  launcherPathOverride: options.sandboxLauncherPathOverride,
                  evidenceContext: {
                    projectId,
                    taskId: String(task.id ?? task.task_id ?? task.task_key ?? localTaskId),
                    attemptNumber,
                    briefRevision: workerBriefRevision,
                    briefHash: workerBriefHash,
                    authorizedWorkspaceId: path.resolve(canonicalWorkspace)
                  }
                }
              : undefined;
            const precheck =
              allowPrecheck && existingFiles.length > 0 && attemptNumber > 1
                ? runDeterministicWorkspaceVerification(
                    executionWorkspace,
                    existingFiles,
                    15_000,
                    buildTaskVerificationMeta(task),
                    sandboxCfg
                      ? {
                          enabled: true,
                          launcherPathOverride: sandboxCfg.launcherPathOverride,
                          readonlyDirs: sandboxCfg.readonlyDirs
                        }
                      : undefined
                  )
                : { verified: false };

            if (precheck.verified) {
              onProgress?.({
                projectId,
                taskId: String(task.id ?? localTaskId),
                phase: 'testing',
                message: `Verification-only recovery passed (${precheck.testResults}); skipping redundant AI execution.`
              });
              return {
                summary: precheck.summary!,
                modifiedFiles: [],
                commandsExecuted: precheck.commandsExecuted!,
                testResults: precheck.testResults!,
                passedTests: precheck.passedTests!,
                failedTests: precheck.failedTests!,
                providerInputTokens: 0,
                providerCachedTokens: 0,
                providerOutputTokens: 0,
                verificationOnly: true,
                conversationId: conversationId ?? null,
                policyEvidence:
                  sandboxCfg && precheck.sandboxTelemetry && precheck.sandboxTelemetry.sandboxRunCount > 0 && precheck.sandboxTelemetry.allRunsOk && precheck.sandboxTelemetry.allCleanupConfirmed
                    ? createTrustedPolicyEvidence({
                        enforcementMechanism: 'windows-appcontainer-jobobject-verification-only',
                        enforcementLevel: 'OS_SANDBOX_ENFORCED',
                        executionId: `verify-only-${sandboxCfg.evidenceContext.taskId}-a${attemptNumber}-${Date.now()}`,
                        projectId: sandboxCfg.evidenceContext.projectId,
                        taskId: sandboxCfg.evidenceContext.taskId,
                        attemptNumber: sandboxCfg.evidenceContext.attemptNumber,
                        briefRevision: sandboxCfg.evidenceContext.briefRevision,
                        briefHash: sandboxCfg.evidenceContext.briefHash,
                        authorizedWorkspaceId: sandboxCfg.evidenceContext.authorizedWorkspaceId,
                        protectedRootIds: ['devbridge-backend', 'devbridge-extension', 'runtime-stores'],
                        isolationInitResult: precheck.sandboxTelemetry.isolationInitResult,
                        processTreeEnforcementResult: precheck.sandboxTelemetry.processTreeEnforcementResult,
                        startedAt: precheck.sandboxTelemetry.startedAt,
                        endedAt: precheck.sandboxTelemetry.endedAt,
                        postExecAudit: null,
                        violationCount: precheck.sandboxTelemetry.violationCount,
                        violationDetails: precheck.sandboxTelemetry.violationDetails,
                        cleanupConfirmed: precheck.sandboxTelemetry.allCleanupConfirmed
                      })
                    : null
              };
            }
            const agyLookup = tryResolveAntigravityExecutable(options.antigravityExecutable);
            if (!agyLookup.found || !agyLookup.path) {
              throw new DevBridgeDomainError(
                'ANTIGRAVITY_CLI_UNAVAILABLE',
                `Antigravity CLI is unavailable on this host (${agyLookup.fallbackBudgetPath}). Install agy or configure DEVBRIDGE_AGY_PATH before executing a live worker step.`
              );
            }
            const agyExe = agyLookup.path;
            const safeConvId =
              CLI_PROVIDER_CAPABILITIES.antigravity.supportsConversationResume &&
              isValidConversationId(conversationId)
                ? conversationId.trim()
                : null;
            try {
              return await runAntigravityCliStep({
                agyExe,
                agyArgsPrefix: options.antigravityArgsPrefix,
                projectId,
                taskId: String(task.id ?? localTaskId),
                workspacePath: executionWorkspace,
                task,
                briefSpec: resolvedBrief,
                attemptNumber,
                timeoutMs: effectiveWorkerTimeoutMs,
                verificationFailureHint: precheck.failureHint,
                conversationId: safeConvId,
                changedFilesHint,
                partialSummaryHint,
                divideRecommended,
                logger,
                onProcessSpawned: trackedOnProcessSpawned,
                onProgress,
                abortSignal: abortController.signal,
                allowExplicitLegacyRecovery: allowLegacyAg,
                sandbox: allowLegacyAg ? undefined : sandboxCfg
              });
            } catch (cliErr) {
              const msg = cliErr instanceof Error ? cliErr.message : String(cliErr);
              if (
                safeConvId &&
                !(cliErr instanceof WorkerPartialTimeoutError) &&
                !(cliErr instanceof DevBridgeDomainError && cliErr.code === 'UNSUPPORTED_MANDATORY_CHECK') &&
                /conversation|session|not found|invalid.*flag|unknown flag/i.test(msg)
              ) {
                logger.warn('antigravity_conversation_resume_fallback', {
                  taskId: localTaskId,
                  conversationId: safeConvId,
                  reason: msg.slice(0, 200)
                });
                return await runAntigravityCliStep({
                  agyExe,
                  agyArgsPrefix: options.antigravityArgsPrefix,
                  projectId,
                  taskId: String(task.id ?? localTaskId),
                  workspacePath: executionWorkspace,
                  task,
                  briefSpec: resolvedBrief,
                  attemptNumber,
                  timeoutMs: effectiveWorkerTimeoutMs,
                  verificationFailureHint: precheck.failureHint,
                  conversationId: null,
                  changedFilesHint,
                  partialSummaryHint,
                  divideRecommended,
                  logger,
                  onProcessSpawned: trackedOnProcessSpawned,
                  onProgress,
                  abortSignal: abortController.signal,
                  allowExplicitLegacyRecovery: allowLegacyAg,
                  sandbox: allowLegacyAg ? undefined : sandboxCfg
                });
              }
              throw cliErr;
            }
          })();
          workRes = await Promise.race([executeStepPromise, leaseAbortPromise]);
        } catch (workerErr) {
          if (isoManifest) {
            cleanupIsolatedWorkspace(isoManifest.isolatedRoot);
            isoManifest = null;
          }
          if (leaseTimer) {
            clearInterval(leaseTimer);
            leaseTimer = null;
          }
          const localStatus =
            workerErr instanceof WorkerPartialTimeoutError ||
            (workerErr instanceof DevBridgeDomainError && workerErr.code === 'LEASE_OWNERSHIP_LOST')
              ? 'BLOCKED'
              : 'FAILED';
          await client
            .callTool({
              name: 'update_status',
              arguments: {
                project_id: projectId,
                task_id: localTaskId,
                status: localStatus,
                note: workerErr instanceof Error ? workerErr.message : String(workerErr)
              }
            })
            .catch(() => {});
          throw workerErr;
        }

        if (leaseTimer) {
          clearInterval(leaseTimer);
          leaseTimer = null;
        }
        if (leaseOwnershipError) {
          throw leaseOwnershipError;
        }
        if (policyBaseline) {
          policyAudit = verifyProtectedPathSnapshot(policyBaseline);
          policyBaseline = null;
        }
        activePolicyEvidence = workRes.policyEvidence ?? null;
        if (policyAudit?.violated && isoManifest) {
          cleanupIsolatedWorkspace(isoManifest.isolatedRoot);
          isoManifest = null;
          throw new DevBridgeDomainError(
            'WORKSPACE_CONTAINMENT_VIOLATED',
            `Unsafe output sync aborted: protected file(s) changed outside workspace: ${policyAudit.violatedPaths.join(', ')}`
          );
        }

        let runtimeVer: Awaited<ReturnType<typeof runRuntimeTaskVerification>>;
        try {
          assertToolOk(
            'update_status(TESTING)',
            await client.callTool({
              name: 'update_status',
              arguments: {
                project_id: projectId,
                task_id: localTaskId,
                status: 'TESTING',
                note: workRes.testResults
              }
            })
          );

          const { snapshot: preRepSnap } = await readCommStoreSnapshot('antigravity', env);
          const localProj = preRepSnap.projects.find((p) => p.project_id === projectId);
          const storedBriefSpec =
            resolvedBrief ??
            passedBriefSpec ??
            (localProj?.brief_spec && typeof localProj.brief_spec === 'object'
              ? (localProj.brief_spec as unknown as ProjectBriefSpec)
              : undefined);
          const effectiveBriefRevision = Number(task.brief_revision ?? storedBriefSpec?.revision ?? localProj?.brief_revision ?? 1);
          const effectiveBriefHash = String(storedBriefSpec?.hash ?? localProj?.brief_hash ?? '');

          // Keep isolated workspace alive throughout runtime verification so failed/unsafe
          // changes are NEVER prematurely synchronized into the user's real project folder.
          runtimeVer = await runRuntimeTaskVerification({
            workspacePath: executionWorkspace,
            authorizedWorkspaceId: path.resolve(canonicalWorkspace),
            sandbox: requireSandbox
              ? {
                  enabled: true,
                  launcherPathOverride: options.sandboxLauncherPathOverride,
                  readonlyDirs: options.sandboxReadonlyDirs ? [...options.sandboxReadonlyDirs] : undefined
                }
              : undefined,
            task,
            briefSpec: storedBriefSpec,
            attemptNumber,
            projectId,
            briefRevision: effectiveBriefRevision,
            briefHash: effectiveBriefHash,
            commandsExecuted: workRes.commandsExecuted,
            remainingBudgetMs: effectiveWorkerTimeoutMs,
            abortSignal: abortController.signal,
            policyEvidence: activePolicyEvidence,
            workRes
          });
          if (activePolicyEvidence) {
            runtimeVer.evidence.policyEvidence = activePolicyEvidence;
          }
          if (policyAudit) {
            runtimeVer.evidence.policyAudit = policyAudit;
            if (policyAudit.violated) {
              runtimeVer.runtimeFailed = Math.max(1, runtimeVer.runtimeFailed + 1);
              runtimeVer.runtimeTestResults = `${runtimeVer.runtimeTestResults}\nPOLICY VIOLATION: Protected file(s) modified outside authorized workspace: ${policyAudit.violatedPaths.join(', ')}`;
            }
          }

          if (isoManifest) {
            if (leaseOwnershipError) {
              throw leaseOwnershipError;
            }
            if (policyAudit?.violated) {
              runtimeVer.evidence.syncDeferred = true;
              runtimeVer.evidence.syncReason = 'policy-violation-unsynced';
            } else if (runtimeVer.runtimeFailed > 0) {
              // Do NOT overwrite working project files when verification failed!
              runtimeVer.evidence.syncDeferred = true;
              runtimeVer.evidence.syncReason = 'verification-failed-unsynced';
            } else {
              const syncRes = syncIsolatedWorkspaceBack(isoManifest);
              if (!syncRes.ok) {
                throw new DevBridgeDomainError(
                  syncRes.code ?? 'SYNC_FAILED',
                  syncRes.message ?? 'Transactional isolated workspace synchronization failed.'
                );
              }
              runtimeVer.evidence.syncResult = {
                ok: true,
                added: syncRes.added,
                modified: syncRes.modified,
                deleted: syncRes.deleted
              };
              // Recompute authoritative source fingerprint against the committed original workspace.
              runtimeVer.sourceFingerprint = computeWorkspaceSourceFingerprint(canonicalWorkspace);
            }
          }
        } finally {
          if (isoManifest) {
            cleanupIsolatedWorkspace(isoManifest.isolatedRoot);
            isoManifest = null;
          }
        }

        const rawRepRes = await client.callTool({
          name: 'submit_report',
          arguments: {
            project_id: projectId,
            task_id: localTaskId,
            idempotency_key: `ag-rep-${localTaskId}-${attemptNumber}`,
            implementation_summary: workRes.summary,
            modified_files: workRes.modifiedFiles,
            commands_executed: runtimeVer.runtimeCommands,
            test_results: runtimeVer.runtimeTestResults,
            passed_tests: runtimeVer.runtimePassed,
            failed_tests: runtimeVer.runtimeFailed,
            evidence: runtimeVer.evidence,
            verification_run_id: runtimeVer.verificationRunId,
            source_fingerprint: runtimeVer.sourceFingerprint,
            completion_status: runtimeVer.runtimeFailed > 0 ? 'FAILED' : 'READY_FOR_REVIEW'
          }
        });
        assertToolOk('submit_report', rawRepRes);
        const repRes = rawRepRes as { structuredContent?: { report_id?: string } };
        const { snapshot: postRepSnap } = await readCommStoreSnapshot('antigravity', env);
        const savedRep = postRepSnap.reports
          .filter((r) => r.project_id === projectId && r.task_id === localTaskId)
          .slice(-1)[0];
        const reportId =
          savedRep?.report_id ??
          repRes.structuredContent?.report_id ??
          `rep-${localTaskId}-${attemptNumber}`;
        const inTok = Number(workRes.providerInputTokens ?? 0);
        const cachedTok = Number(workRes.providerCachedTokens ?? 0);
        const outTok = Number(workRes.providerOutputTokens ?? 0);
        const computedCredits = workRes.verificationOnly
          ? 0
          : inTok + outTok > 0
            ? Math.max(100, Math.round((inTok + outTok) / 10))
            : 250;
        return {
          reportKey: reportId,
          implementationSummary: workRes.summary,
          modifiedFiles: workRes.modifiedFiles,
          commandsExecuted: runtimeVer.runtimeCommands,
          testResults: runtimeVer.runtimeTestResults,
          passedTests: runtimeVer.runtimePassed,
          failedTests: runtimeVer.runtimeFailed,
          completionStatus: runtimeVer.runtimeFailed > 0 ? 'FAILED' : 'READY_FOR_REVIEW',
          evidence: runtimeVer.evidence,
          verificationRunId: runtimeVer.verificationRunId,
          sourceFingerprint: runtimeVer.sourceFingerprint,
          creditsUsed: computedCredits,
          providerInputTokens: inTok,
          providerCachedTokens: cachedTok,
          providerOutputTokens: outTok,
          conversationId: workRes.conversationId ?? conversationId ?? null
        };
      } finally {
        if (leaseTimer) clearInterval(leaseTimer);
        await client.close().catch(() => {});
      }
    },

    async runReviewer({
      projectId,
      task,
      report,
      workspacePath,
      onProcessSpawned,
      stepTimeoutMs
    }): Promise<ReviewOutput> {
      if (restricted) {
        ensureSandbox();
        const root=validateAndAuthorizeWorkspacePath(workspacePath,options.workspaceGuard);
        return restrictedReview({executable:executableFor('chatgpt'),timeoutMs:stepTimeoutMs,track:onProcessSpawned},task,report,root);
      }
      assertSecureCliExecution('chatgpt');
      const localTaskId = String(task.task_key ?? task.id);
      const localReportId = String(report.report_key ?? report.id);
      const attemptNum = Number(task.attempt_number ?? 1);
      const effectiveTimeoutMs = resolveEffectiveStepTimeout(
        stepTimeoutMs,
        defaultPlannerReviewerTimeoutMs
      );

      const nowIso = new Date().toISOString();
      const res = await getReviewer().handleNotification(
        {
          notification_id: `notif-${localTaskId}-${attemptNum}`,
          notification_type: 'TASK_WAITING_FOR_REVIEW',
          target_role: 'chatgpt',
          project_id: projectId,
          task_id: localTaskId,
          title: String(task.title ?? 'Review task'),
          status: 'WAITING_FOR_REVIEW',
          priority: (task.priority as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL') ?? 'MEDIUM',
          attempt_number: attemptNum,
          related_report_id: localReportId,
          latest_review_id: null,
          updated_at: nowIso,
          detected_at: nowIso,
          dedup_key: `${localTaskId}:${localReportId}`
        },
        { timeoutMs: effectiveTimeoutMs }
      );

      if (!res || res.exit_code !== 0) {
        throw new Error(`CodexReviewRunner failed with exit_code=${res?.exit_code}`);
      }

      const { snapshot } = await readCommStoreSnapshot('chatgpt', env);
      const rev =
        snapshot.reviews.find((r) => r.task_id === localTaskId && r.report_id === localReportId) ??
        snapshot.reviews.filter((r) => r.task_id === localTaskId).slice(-1)[0];
      if (!rev) {
        throw new Error(
          `CodexReviewRunner completed without submitting a review (mcp_calls=${JSON.stringify(res.mcp_calls)}, msg=${String(res.agent_message ?? '').slice(0, 200)}).`
        );
      }

      const normalizedReviewUsage = normalizeProviderTokenTelemetry(res.usage, 'codex');
      if (normalizedReviewUsage.status === 'inconsistent') {
        logger.warn('codex_review_inconsistent_token_telemetry', {
          projectId,
          taskId: localTaskId,
          reason: normalizedReviewUsage.reason ?? 'unknown'
        });
      }
      return {
        reviewKey: rev.review_id,
        reviewSummary: rev.review_summary,
        reviewDecision: rev.review_decision,
        requestedCorrections: rev.requested_corrections,
        creditsUsed: Math.max(
          100,
          Math.round((normalizedReviewUsage.inputTokens + normalizedReviewUsage.outputTokens) / 10)
        ),
        providerInputTokens: normalizedReviewUsage.inputTokens,
        providerCachedTokens: normalizedReviewUsage.cachedTokens,
        providerOutputTokens: normalizedReviewUsage.outputTokens
      };
    },

    debitCredits: options.debitCredits
  };
}
