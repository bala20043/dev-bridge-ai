import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { STAGE_CREDIT_COSTS } from '../bridge/orchestrator.js';
import { probeWindowsIsolationCapability } from '../runtime/execution-policy.js';
import '../runtime/isolation-manager.js';
import {
  detectUnsupportedMandatoryChecks,
  type ProjectBriefSpec,
  type UnsupportedMandatoryCheck
} from '../verification/brief-parser.js';
import type { ProviderName, ProviderVerificationResult } from './types.js';

export type ReadinessExecutionMode =
  | 'planning'
  | 'development'
  | 'review'
  | 'verification_only'
  | 'billable_recovery'
  | 'resume'
  | 'correction'
  | 'post_restart';

export interface ReadinessBlockingReason {
  code: string;
  message: string;
  category:
    | 'auth'
    | 'provider'
    | 'isolation'
    | 'workspace'
    | 'brief'
    | 'credits'
    | 'lifecycle'
    | 'budget'
    | 'verification'
    | 'mcp';
}

export interface ExecutionReadinessSnapshot {
  ready: boolean;
  isAuthoritative: boolean;
  provider: ProviderName | 'none';
  executionMode: ReadinessExecutionMode;
  installed: boolean;
  authenticated: boolean;
  authenticationVerified: boolean;
  mcpConfigured: boolean;
  mcpReachable: boolean;
  workspaceAuthorized: boolean;
  workspaceWritable: boolean;
  sandboxAvailable: boolean;
  sandboxEnforced: boolean;
  providerExecutionSupported: boolean;
  networkPolicyCompatible: boolean;
  briefValid: boolean;
  requirementsResolved: boolean;
  verificationSupported: boolean;
  commandBudgetValid: boolean;
  creditBalanceAvailable: boolean;
  creditBalanceSufficient: boolean;
  requiresLiveProvider: boolean;
  eligibleForVerificationOnly: boolean;
  canAuthorizeRecovery: boolean;
  canConsumeRecoveryGrant: boolean;
  canStartExecution: boolean;
  estimatedDevBridgeCredits: number;
  chargedCredits: 0;
  blockingReasons: ReadinessBlockingReason[];
  recommendedActions: string[];
  unsupportedMandatoryChecks: UnsupportedMandatoryCheck[];
  bindingDigest: string;
  checkedAt: string;
  expiresAt: string;
}

export interface EvaluateExecutionReadinessInput {
  userId?: string;
  sessionValid?: boolean;
  ownershipValid?: boolean;
  isAuthoritative?: boolean;
  projectId?: string;
  projectRequired?: boolean;
  projectFound?: boolean;
  projectStatus?: string;
  remainingProjectMs?: number | null;
  taskId?: string;
  taskFound?: boolean;
  taskStatus?: string;
  attemptNumber?: number;
  hasActiveCompetingLease?: boolean;
  hasUnreviewedSavedReport?: boolean;
  evidenceReadOk?: boolean;
  executionMode: ReadinessExecutionMode;
  provider?: ProviderName | 'none';
  providerCheck?: ProviderVerificationResult | null;
  incompatibleProvider?: boolean;
  manuallyDisconnected?: boolean;
  workspacePath?: string;
  workspaceAuthorized?: boolean;
  workspaceBindingMismatch?: boolean;
  workspaceWritable?: boolean;
  briefSpec?: ProjectBriefSpec | null;
  briefValid?: boolean;
  requirementsResolved?: boolean;
  task?: Record<string, unknown> | null;
  commandBudgetValid?: boolean;
  creditBalanceReadOk?: boolean;
  availableCredits?: number | null;
  requirePreventiveSandbox?: boolean;
  /** True only when a provider is explicitly proven to run inside an isolated/restricted transport. */
  providerSupportsIsolatedExecution?: boolean;
  /** True only when a provider-side network policy guard is genuinely enforced. */
  networkPolicyEnforced?: boolean;
  /** True when the task has existing workspace files & no mandatory unresolved code-change review. */
  verificationOnlyCandidate?: boolean;
  /** Optional explicit override path for devbridge-sandbox.exe (tests/diagnostics). */
  sandboxLauncherPathOverride?: string | null;
  /** Optional cache TTL in ms (default 15s). */
  ttlMs?: number;
}

const DEFAULT_READINESS_TTL_MS = 15_000;

export function computeReadinessBindingDigest(input: {
  userId?: string;
  projectId?: string;
  taskId?: string;
  attemptNumber?: number;
  briefHash?: string;
  briefRevision?: number;
  workspacePath?: string;
  provider?: string;
  executionMode: ReadinessExecutionMode;
  sandboxAvailable: boolean;
}): string {
  const payload = JSON.stringify({
    u: input.userId ?? '',
    p: input.projectId ?? '',
    t: input.taskId ?? '',
    a: input.attemptNumber ?? 0,
    bh: input.briefHash ?? '',
    br: input.briefRevision ?? 0,
    w: (input.workspacePath ?? '').replace(/\\/g, '/').toLowerCase(),
    pr: input.provider ?? 'none',
    m: input.executionMode,
    s: input.sandboxAvailable
  });
  return createHash('sha256').update(payload).digest('hex');
}

export function isReadinessSnapshotFresh(
  snapshot: ExecutionReadinessSnapshot | null | undefined,
  expectedBindingDigest?: string,
  nowMs = Date.now()
): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const expiresMs = Date.parse(snapshot.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) return false;
  if (expectedBindingDigest && snapshot.bindingDigest !== expectedBindingDigest) return false;
  return true;
}

export function estimateStageCredits(mode: ReadinessExecutionMode): number {
  switch (mode) {
    case 'planning':
      return STAGE_CREDIT_COSTS.planning;
    case 'review':
      return STAGE_CREDIT_COSTS.review;
    case 'verification_only':
      return 0;
    case 'development':
    case 'billable_recovery':
    case 'resume':
    case 'correction':
    case 'post_restart':
    default:
      return STAGE_CREDIT_COSTS.development;
  }
}

/**
 * Single authoritative, transport-independent execution readiness evaluator.
 * Never performs live AI generation, never consumes DevBridge credits, never issues
 * or consumes recovery grants, and never trusts client/UI/worker-supplied flags.
 */
export function evaluateExecutionReadiness(
  input: EvaluateExecutionReadinessInput
): ExecutionReadinessSnapshot {
  const now = Date.now();
  const checkedAt = new Date(now).toISOString();
  const ttlMs = Math.max(1_000, Math.min(120_000, input.ttlMs ?? DEFAULT_READINESS_TTL_MS));
  const expiresAt = new Date(now + ttlMs).toISOString();

  const mode = input.executionMode;
  const requiresLiveProvider = mode !== 'verification_only';
  const defaultProvider: ProviderName | 'none' =
    mode === 'verification_only'
      ? 'none'
      : mode === 'planning' || mode === 'review'
        ? 'chatgpt'
        : 'antigravity';
  const provider = input.provider ?? defaultProvider;

  const blockingReasons: ReadinessBlockingReason[] = [];
  const recommendedActions: string[] = [];
  const block = (code: string, message: string, category: ReadinessBlockingReason['category'], action?: string) => {
    blockingReasons.push({ code, message, category });
    if (action && !recommendedActions.includes(action)) recommendedActions.push(action);
  };

  // 1. Session, project existence & ownership
  if (input.sessionValid === false) {
    block('SESSION_INVALID', 'Your DevBridge session has expired. Please sign in again.', 'auth', 'Sign in to DevBridge again.');
  }
  if (input.projectRequired && !String(input.projectId ?? '').trim()) {
    block('PROJECT_REQUIRED', 'A valid projectId is required to check execution readiness.', 'lifecycle', 'Select a project before checking readiness.');
  }
  if (input.projectFound === false) {
    block('PROJECT_NOT_FOUND', 'The requested project was not found or is not accessible to this account.', 'lifecycle', 'Verify the project ID and signed-in account.');
  }
  if (input.ownershipValid === false) {
    block('ACCOUNT_MISMATCH', 'Project ownership could not be verified for the signed-in account.', 'auth', 'Switch to the account that owns this project.');
  }

  // 2. Project lifecycle & duration budget
  const pStatus = String(input.projectStatus ?? '').toUpperCase();
  if (pStatus === 'COMPLETED' || pStatus === 'VERIFIED_COMPLETE' || pStatus === 'CANCELLED') {
    block(
      `PROJECT_${pStatus}`,
      `This project is ${pStatus.toLowerCase()} and cannot start additional execution.`,
      'lifecycle',
      'Open the completed delivery report or create a new project.'
    );
  }
  if (input.remainingProjectMs !== undefined && input.remainingProjectMs !== null && input.remainingProjectMs <= 0) {
    block('PROJECT_TIME_EXHAUSTED', 'The selected project development duration has elapsed.', 'budget', 'Review completed work before choosing next steps.');
  }
  if (input.hasActiveCompetingLease) {
    block('TASK_ACTIVE_LEASE_CONFLICT', 'Another active execution currently owns this task lease.', 'lifecycle', 'Wait for the active task run to finish or pause safely.');
  }
  if (input.taskFound === false) {
    block('TASK_NOT_FOUND', 'The requested task was not found for this project.', 'lifecycle', 'Refresh the project task list and retry.');
  }
  const tStatus = String(input.taskStatus ?? '').toUpperCase();
  if (tStatus === 'COMPLETED' || tStatus === 'DONE' || tStatus === 'VERIFIED_COMPLETE' || tStatus === 'CANCELLED') {
    block(
      `TASK_${tStatus}`,
      `This task is already ${tStatus.toLowerCase()} and cannot start another recovery attempt.`,
      'lifecycle',
      'Inspect the completed task report instead.'
    );
  }
  if (input.evidenceReadOk === false) {
    block(
      'CLOUD_EVIDENCE_READ_FAILED',
      'Could not verify authoritative reports or reviews from the database.',
      'lifecycle',
      'Wait for database connectivity and select Check Readiness.'
    );
  }
  if (mode === 'review') {
    if (input.evidenceReadOk !== false && input.hasUnreviewedSavedReport === false) {
      block(
        'NO_REPORT_PENDING_REVIEW',
        'There is no saved unreviewed report pending review for this task.',
        'lifecycle',
        'Complete a development or verification step before requesting review.'
      );
    }
  } else if (input.hasUnreviewedSavedReport) {
    block(
      'UNREVIEWED_REPORT_PENDING',
      'A saved report is waiting for review and must be processed before launching another worker.',
      'lifecycle',
      'Review the saved report first (no new development charge).'
    );
  }

  // 3. Workspace authorization & writability
  const wsPath = String(input.workspacePath ?? '').trim();
  const wsExists = wsPath ? fs.existsSync(wsPath) : false;
  const workspaceAuthorized = input.workspaceAuthorized !== false && Boolean(wsPath && wsExists);
  const workspaceWritable = input.workspaceWritable !== false && workspaceAuthorized;
  if (input.workspaceBindingMismatch) {
    block(
      'WORKSPACE_BINDING_MISMATCH',
      'The locally paired workspace folder does not match this project\'s approved workspace binding.',
      'workspace',
      'Re-authorize the approved project folder before continuing.'
    );
  } else if (!workspaceAuthorized) {
    block('WORKSPACE_UNAUTHORIZED', 'The authorized project folder is missing or not approved.', 'workspace', 'Authorize a valid local project folder before continuing.');
  } else if (!workspaceWritable) {
    block('WORKSPACE_NOT_WRITABLE', 'The authorized project folder is not writable.', 'workspace', 'Check folder permissions for your user account.');
  }

  // 4. Native Windows isolation probe (trusted runtime only)
  const isoCap = probeWindowsIsolationCapability({
    launcherPathOverride: input.sandboxLauncherPathOverride
  });
  const sandboxAvailable = isoCap.osSandboxAvailable;
  const sandboxEnforced = sandboxAvailable;
  const taskHasBoundaryReq = Boolean(
    input.briefSpec &&
      input.task &&
      Array.isArray(input.task.requirement_ids) &&
      (input.task.requirement_ids as unknown[]).some((rawId) => {
        const rid = String(rawId ?? '').trim();
        const r = input.briefSpec!.requirements.find((item) => item.id === rid);
        return (
          r &&
          r.mandatory !== false &&
          /\b(?:do not modify devbridge|never modify devbridge|unrelated project folders?)\b/i.test(
            String(r.sourceText ?? '')
          )
        );
      })
  );
  const needsSandbox = Boolean(input.requirePreventiveSandbox || taskHasBoundaryReq || mode === 'verification_only');
  if (needsSandbox && !sandboxAvailable) {
    block(
      'SANDBOX_UNAVAILABLE',
      'Windows workspace protection (AppContainer) is unavailable on this machine.',
      'isolation',
      'Use Repair Setup to restore the DevBridge Windows sandbox launcher.'
    );
  }

  // 5. Provider installation, authentication, MCP, and secure execution compatibility
  const pc = input.providerCheck ?? null;
  const manuallyDisconnected = Boolean(input.manuallyDisconnected || pc?.manuallyDisconnected);
  let installed = !requiresLiveProvider;
  let authenticated = !requiresLiveProvider;
  let authenticationVerified = !requiresLiveProvider;
  let mcpConfigured = !requiresLiveProvider;
  let mcpReachable = !requiresLiveProvider;
  let providerExecutionSupported = !requiresLiveProvider;
  let networkPolicyCompatible = true;

  if (input.incompatibleProvider) {
    block(
      'INCOMPATIBLE_PROVIDER',
      `Execution mode "${mode}" requires a live provider and cannot run with provider "none".`,
      'provider',
      'Select the required provider for this operation and re-run Check Readiness.'
    );
  } else if (requiresLiveProvider && provider !== 'none') {
    installed = Boolean(pc?.installed);
    authenticationVerified = Boolean(pc?.authVerified && pc?.authStatus === 'verified');
    authenticated = authenticationVerified;
    mcpConfigured = Boolean(pc?.mcpInstalled);
    mcpReachable = Boolean(pc?.mcpReachable);

    if (manuallyDisconnected) {
      block(
        'PROVIDER_MANUALLY_DISCONNECTED',
        `${provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} is manually disconnected. Reconnect it explicitly to continue.`,
        'provider',
        `Select Connect ${provider === 'chatgpt' ? 'ChatGPT' : 'Antigravity'} in Connections.`
      );
    } else if (!pc) {
      block(
        'PROVIDER_CHECK_MISSING',
        `${provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} readiness has not been checked yet.`,
        'provider',
        'Select Check Readiness before starting execution.'
      );
    } else {
      if (!installed) {
        block('PROVIDER_NOT_INSTALLED', `${provider === 'chatgpt' ? 'Codex CLI' : 'Antigravity CLI'} is not installed.`, 'provider', `Install ${provider === 'chatgpt' ? 'Codex CLI' : 'Google Antigravity CLI'} and re-run Check Readiness.`);
      }
      if (!authenticationVerified) {
        const authCode = pc.authStatus === 'missing' ? 'PROVIDER_AUTH_MISSING' : 'PROVIDER_AUTH_UNVERIFIED';
        block(
          authCode,
          pc.authStatus === 'missing'
            ? `${provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} requires sign-in before execution.`
            : `${provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} sign-in status could not be verified.`,
          'auth',
          `Sign in to ${provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} and select Check Readiness.`
        );
      }
      if (!mcpConfigured || !mcpReachable) {
        block(
          'MCP_UNAVAILABLE',
          `${provider === 'chatgpt' ? 'ChatGPT' : 'Antigravity'} MCP integration is not configured or unreachable.`,
          'mcp',
          'Select Repair Setup in DevBridge to verify MCP configuration.'
        );
      }
    }

    // Honest secure-execution compatibility: external AI CLIs (agy/codex) require their own
    // user-profile auth stores and cloud sockets, so they CANNOT run inside a zero-capability
    // Windows AppContainer without a brokered/restricted execution mode.
    const needsIsolatedCoding =
      Boolean(input.requirePreventiveSandbox || taskHasBoundaryReq) &&
      (mode === 'development' || mode === 'billable_recovery' || mode === 'correction' || mode === 'resume' || mode === 'post_restart');
    if (needsIsolatedCoding && input.providerSupportsIsolatedExecution !== true) {
      providerExecutionSupported = false;
      networkPolicyCompatible = false;
      block(
        'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
        `${provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} is signed in on this host, but secure isolated coding execution inside Windows AppContainer is unavailable for this provider CLI. No credits were used.`,
        'isolation',
        'Use verification-only recovery for existing files when eligible, or await a supported isolated provider transport.'
      );
    } else {
      providerExecutionSupported = Boolean(installed && authenticationVerified && mcpReachable && !manuallyDisconnected);
      networkPolicyCompatible = true;
    }
  }

  // 6. Brief & mandatory requirement checks
  const briefValid = input.briefValid !== false;
  const requirementsResolved = input.requirementsResolved !== false;
  if (!briefValid) {
    block('BRIEF_INVALID', 'The project brief failed validation or reconciliation checks.', 'brief', 'Review and approve brief reconciliation before continuing.');
  }
  if (!requirementsResolved) {
    block('REQUIREMENTS_UNRESOLVED', 'One or more assigned requirement IDs are unresolved.', 'brief', 'Approve brief reconciliation to rebind task requirements.');
  }

  const unsupportedMandatoryChecks =
    input.task && input.briefSpec
      ? detectUnsupportedMandatoryChecks(input.task, input.briefSpec, {
          osSandboxAvailable: sandboxAvailable,
          networkPolicyEnforced: input.networkPolicyEnforced === true
        })
      : [];
  const verificationSupported = unsupportedMandatoryChecks.length === 0;
  if (!verificationSupported) {
    block(
      'UNSUPPORTED_MANDATORY_CHECK',
      `${unsupportedMandatoryChecks.length} mandatory requirement(s) cannot be independently verified (${unsupportedMandatoryChecks.map((u) => u.requirementId).join(', ')}).`,
      'verification',
      'Keep this project paused until the required verification capability is available.'
    );
  }

  // 7. Command-line budget
  const commandBudgetValid = input.commandBudgetValid !== false;
  if (!commandBudgetValid) {
    block('WORKER_COMMAND_LINE_TOO_LONG', 'The task prompt exceeds the Windows command-line budget.', 'budget', 'Split the task into smaller requirement batches.');
  }

  // 8. Credit wallet checks (zero debit!)
  const estimatedDevBridgeCredits = estimateStageCredits(mode);
  const creditBalanceAvailable = input.creditBalanceReadOk === true;
  const available = typeof input.availableCredits === 'number' && Number.isFinite(input.availableCredits)
    ? input.availableCredits
    : null;
  const creditBalanceSufficient =
    estimatedDevBridgeCredits === 0
      ? true
      : creditBalanceAvailable && available !== null && available >= estimatedDevBridgeCredits;

  if (estimatedDevBridgeCredits > 0 && !creditBalanceAvailable) {
    block('WALLET_READ_FAILED', 'DevBridge could not verify your credit balance right now.', 'credits', 'Wait for database connectivity and select Check Readiness.');
  } else if (estimatedDevBridgeCredits > 0 && available === null) {
    block('WALLET_BALANCE_UNKNOWN', 'Your DevBridge credit balance is missing or unreadable. Billable readiness is blocked.', 'credits', 'Refresh your wallet balance and select Check Readiness.');
  } else if (estimatedDevBridgeCredits > 0 && !creditBalanceSufficient) {
    block(
      'INSUFFICIENT_CREDITS',
      `Insufficient DevBridge credits for ${mode} (requires ${estimatedDevBridgeCredits}, available ${available}).`,
      'credits',
      'Add credits or check if verification-only recovery (0 development credits) is eligible.'
    );
  }

  // 9. Determine verification-only eligibility independent of live AI provider
  const isDevelopmentRecoveryMode =
    mode === 'development' ||
    mode === 'billable_recovery' ||
    mode === 'correction' ||
    mode === 'resume' ||
    mode === 'post_restart';
  const eligibleForVerificationOnly = Boolean(
    input.verificationOnlyCandidate &&
      workspaceAuthorized &&
      sandboxAvailable &&
      briefValid &&
      requirementsResolved &&
      verificationSupported &&
      input.sessionValid !== false &&
      input.ownershipValid !== false &&
      input.projectFound !== false &&
      !input.hasActiveCompetingLease
  );

  const ready = blockingReasons.length === 0;
  const canStartExecution = ready;
  // Planning, review, and verification-only readiness must NEVER authorize consuming a development recovery grant.
  const canAuthorizeRecovery =
    ready &&
    isDevelopmentRecoveryMode &&
    !blockingReasons.some((r) => r.code === 'UNREVIEWED_REPORT_PENDING');
  const canConsumeRecoveryGrant = ready && requiresLiveProvider && isDevelopmentRecoveryMode;

  const bindingDigest = computeReadinessBindingDigest({
    userId: input.userId,
    projectId: input.projectId,
    taskId: input.taskId,
    attemptNumber: input.attemptNumber,
    briefHash: input.briefSpec?.hash,
    briefRevision: input.briefSpec?.revision,
    workspacePath: wsPath,
    provider,
    executionMode: mode,
    sandboxAvailable
  });

  return {
    ready,
    isAuthoritative: input.isAuthoritative === true,
    provider,
    executionMode: mode,
    installed,
    authenticated,
    authenticationVerified,
    mcpConfigured,
    mcpReachable,
    workspaceAuthorized,
    workspaceWritable,
    sandboxAvailable,
    sandboxEnforced,
    providerExecutionSupported,
    networkPolicyCompatible,
    briefValid,
    requirementsResolved,
    verificationSupported,
    commandBudgetValid,
    creditBalanceAvailable,
    creditBalanceSufficient,
    requiresLiveProvider,
    eligibleForVerificationOnly,
    canAuthorizeRecovery,
    canConsumeRecoveryGrant,
    canStartExecution,
    estimatedDevBridgeCredits,
    chargedCredits: 0,
    blockingReasons,
    recommendedActions,
    unsupportedMandatoryChecks,
    bindingDigest,
    checkedAt,
    expiresAt
  };
}

export interface AuthoritativeWalletReadResult {
  creditBalanceReadOk: boolean;
  availableCredits: number | null;
  error?: string;
}

/**
 * Shared authoritative wallet balance reader used across readiness.check,
 * RecoveryManager (preflight + authorize), and pre-claim validation.
 * Distinguishes empty wallet (0 credits) from failed read or null/NaN balance.
 */
export async function readAuthoritativeWalletBalance(
  fetchFn: typeof fetch,
  supabaseUrl: string,
  headers: Record<string, string>,
  userId: string
): Promise<AuthoritativeWalletReadResult> {
  const res = await fetchFn(
    `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/token_wallets?user_id=eq.${encodeURIComponent(userId)}&select=balance`,
    { headers }
  ).catch((err) => ({
    ok: false,
    status: 0,
    json: async () => ({ message: err instanceof Error ? err.message : String(err) })
  }));
  if (!res || !res.ok) {
    const errPayload = await (res as Response | null)?.json?.().catch(() => null);
    const msg =
      errPayload && typeof errPayload === 'object' && 'message' in errPayload
        ? String((errPayload as { message?: unknown }).message)
        : `HTTP ${res ? (res as Response).status : 0}`;
    return { creditBalanceReadOk: false, availableCredits: null, error: msg };
  }
  const rows = await (res as Response).json().catch(() => null);
  if (!Array.isArray(rows)) {
    return { creditBalanceReadOk: false, availableCredits: null, error: 'Malformed wallet response.' };
  }
  if (rows.length === 0) {
    return { creditBalanceReadOk: true, availableCredits: 0 };
  }
  if (rows.length !== 1) {
    return { creditBalanceReadOk: false, availableCredits: null, error: 'Ambiguous wallet rows.' };
  }
  const raw = (rows[0] as Record<string, unknown>).balance;
  if (raw === null || raw === undefined || raw === '') {
    return { creditBalanceReadOk: true, availableCredits: null, error: 'Wallet balance is null.' };
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return { creditBalanceReadOk: false, availableCredits: null, error: 'Wallet balance must be a nonnegative safe integer.' };
    }
    return { creditBalanceReadOk: true, availableCredits: raw };
  }
  if (typeof raw === 'string' && /^(?:0|[1-9]\d*)$/.test(raw)) {
    const bal = Number(raw);
    if (!Number.isSafeInteger(bal) || bal < 0) {
      return { creditBalanceReadOk: false, availableCredits: null, error: 'Wallet balance integer string overflowed safe range.' };
    }
    return { creditBalanceReadOk: true, availableCredits: bal };
  }
  return { creditBalanceReadOk: false, availableCredits: null, error: 'Wallet balance has an invalid non-integer schema type.' };
}

/**
 * Checks whether a database task row holds a live competing lease,
 * honoring both `claim_expiry` / `claim_session_id` and `lease_expires_at`.
 */
export function isTaskLeaseActive(
  task: Record<string, unknown> | null | undefined,
  nowMs = Date.now(),
  currentSessionId?: string
): boolean {
  if (!task || typeof task !== 'object') return false;
  const status = String(task.status ?? '').toUpperCase();
  if (status !== 'IN_PROGRESS' && status !== 'CLAIMED' && status !== 'RUNNING') return false;
  const claimSession = String(task.claim_session_id ?? '').trim();
  if (currentSessionId && claimSession && claimSession === currentSessionId) return false;
  const rawExpiry = task.claim_expiry ?? task.lease_expires_at;
  if (!rawExpiry) return false;
  const expMs = Date.parse(String(rawExpiry));
  return Number.isFinite(expMs) && expMs > nowMs;
}

/**
 * Short-lived, explicitly invalidated readiness cache scoped by bindingDigest.
 */
export class ExecutionReadinessCache {
  private readonly entries = new Map<string, ExecutionReadinessSnapshot>();

  public get(bindingDigest: string, nowMs = Date.now()): ExecutionReadinessSnapshot | null {
    const hit = this.entries.get(bindingDigest);
    if (!hit) return null;
    if (!isReadinessSnapshotFresh(hit, bindingDigest, nowMs)) {
      this.entries.delete(bindingDigest);
      return null;
    }
    return hit;
  }

  public set(snapshot: ExecutionReadinessSnapshot): void {
    this.entries.set(snapshot.bindingDigest, snapshot);
  }

  public invalidateAll(): void {
    this.entries.clear();
  }

  public invalidateMatching(predicate: (snapshot: ExecutionReadinessSnapshot) => boolean): void {
    for (const [key, snap] of this.entries.entries()) {
      if (predicate(snap)) this.entries.delete(key);
    }
  }
}

