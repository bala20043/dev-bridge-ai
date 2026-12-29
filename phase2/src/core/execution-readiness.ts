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
import {
  evaluateProviderRuntimeCapabilities,
  type ProviderCliHelpProbe
} from './provider-capabilities.js';
import {
  evaluateExecutionPolicy11,
  type ExecutionCapabilities11,
  type ExecutionUiStatus
} from './execution-policy-evaluator.js';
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
  secureProposalTransportSupported: boolean;
  interactiveDevelopmentAvailable: boolean;
  automaticDevelopmentAvailable: boolean;
  verificationOnlyAvailable: boolean;
  windowsTerminalSandboxSupported: boolean;
  readinessLabel:
    | 'Login Required'
    | 'Connected'
    | 'Sandbox Available'
    | 'Secure Execution Ready'
    | 'Approval Required'
    | 'Secure Execution Unavailable';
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
  /** Structured 11-capability breakdown from the single authoritative policy evaluator. */
  capabilities?: ExecutionCapabilities11;
  /** User-facing status badges separating auth, MCP, interactive, automatic, and verification-only modes. */
  uiStatuses?: ExecutionUiStatus[];
  /** Smallest supported corrective action when execution is blocked. */
  correctiveAction?: string | null;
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
  /** @deprecated Ignored. A caller cannot attest provider isolation. */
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

export interface ProviderExecutionCapability {
  provider: ProviderName;
  installed: boolean;
  version: string | null;
  authenticated: boolean;
  structuredOutputSupported: boolean;
  proposalOnlySupported: boolean;
  toolRestrictionsVerified: boolean;
  credentialIsolationVerified: boolean;
  sandboxAvailable: boolean;
  windowsTerminalSandboxSupported: boolean;
  workspaceContainmentVerified: boolean;
  interactiveMcpSupported: boolean;
  productionExecutionSupported: boolean;
  readinessLabel:
    | 'Login Required'
    | 'Connected'
    | 'Sandbox Available'
    | 'Secure Execution Ready'
    | 'Approval Required'
    | 'Secure Execution Unavailable';
  bindingDigest: string;
  investigatedTransports: string[];
  failureCode?: string;
  failureReason?: string;
}

/**
 * Authoritative internal capability evaluator for authenticated AI providers.
 * Delegates to evidence-based runtime capability detection bound to executable,
 * version, effective config, OS build, and Windows AppContainer availability.
 * Caller/UI/model inputs can never forge `productionExecutionSupported = true`.
 */
export function evaluateProviderExecutionCapability(params: {
  provider: ProviderName;
  providerCheck: ProviderVerificationResult | null | undefined;
  executablePath?: string | null;
  configDigest?: string;
  workspaceAuthorized?: boolean;
  sandboxLauncherPathOverride?: string | null;
  cliProbeOverride?: ProviderCliHelpProbe | null;
}): ProviderExecutionCapability {
  const report = evaluateProviderRuntimeCapabilities({
    provider: params.provider,
    providerCheck: params.providerCheck,
    executablePath: params.executablePath,
    configDigest: params.configDigest,
    workspaceAuthorized: params.workspaceAuthorized,
    sandboxLauncherPathOverride: params.sandboxLauncherPathOverride,
    cliProbeOverride: params.cliProbeOverride
  });

  return {
    provider: report.provider,
    installed: report.installed,
    version: report.version,
    authenticated: report.authenticated,
    structuredOutputSupported: report.structuredOutputSupported,
    proposalOnlySupported: report.proposalOnlySupported,
    toolRestrictionsVerified: report.toolRestrictionsVerified,
    credentialIsolationVerified: report.credentialIsolationVerified,
    sandboxAvailable: report.sandboxAvailable,
    windowsTerminalSandboxSupported: report.windowsTerminalSandboxSupported,
    workspaceContainmentVerified: report.workspaceContainmentVerified,
    interactiveMcpSupported: report.interactiveMcpSupported,
    productionExecutionSupported: report.productionExecutionSupported,
    readinessLabel: report.readinessLabel,
    bindingDigest: report.bindingDigest,
    investigatedTransports: report.investigatedTransports,
    failureCode: report.failureCode,
    failureReason: report.failureReason
  };
}

export function resolveRequiredProviderForMode(
  mode: ReadinessExecutionMode
): ProviderName | 'none' {
  if (mode === 'verification_only') return 'none';
  if (mode === 'planning' || mode === 'review') return 'chatgpt';
  return 'antigravity';
}

export type BriefIdentityErrorCode =
  | 'INVALID_BRIEF_IDENTITY'
  | 'MISSING_AUTHORITATIVE_BRIEF_HASH'
  | 'INVALID_BRIEF_HASH'
  | 'BRIEF_HASH_CONFLICT'
  | 'STALE_BRIEF_REVISION';

export interface AuthoritativeBriefIdentity {
  ok: true;
  projectId: string;
  ownerId?: string;
  briefRevision: number;
  briefHash: string;
  source: 'both_matched' | 'top_level_only' | 'nested_spec_only' | 'missing_optional';
  normalizedFromUppercase: boolean;
}

export interface AuthoritativeBriefIdentityError {
  ok: false;
  code: BriefIdentityErrorCode;
  message: string;
  topLevelHash?: string | null;
  nestedHash?: string | null;
  projectBriefRevision?: number | null;
  taskBriefRevision?: number | null;
}

export type BriefIdentityResult = AuthoritativeBriefIdentity | AuthoritativeBriefIdentityError;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function parsePositiveSafeInt(v: unknown): number | null {
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) && v >= 1 ? v : null;
  }
  return null;
}

/**
 * Single authoritative resolver for project brief identity (project_id, owner_id,
 * brief_revision, and SHA-256 brief_hash).
 *
 * Compares BOTH `project.brief_hash` (top-level DB column) and `project.brief_spec.hash`
 * (nested JSON spec). Rejects conflicting hashes, malformed hashes, revision contradictions,
 * and missing required hashes. Normalizes valid uppercase hex SHA-256 to lowercase.
 */
export function resolveAuthoritativeBriefIdentity(params: {
  project: Record<string, unknown> | null | undefined;
  task?: Record<string, unknown> | null | undefined;
  expectedProjectId?: string;
  expectedOwnerId?: string;
  requireHash?: boolean;
}): BriefIdentityResult {
  const { project, task, expectedProjectId, expectedOwnerId, requireHash = true } = params;
  if (!isPlainObject(project)) {
    return {
      ok: false,
      code: 'INVALID_BRIEF_IDENTITY',
      message: 'Authoritative project record is missing or malformed.'
    };
  }

  const projectId = typeof project.id === 'string' ? project.id.trim() : '';
  if (expectedProjectId && projectId !== expectedProjectId.trim()) {
    return {
      ok: false,
      code: 'INVALID_BRIEF_IDENTITY',
      message: `Project ID mismatch: expected "${expectedProjectId.trim()}", got "${projectId || '(missing)'}".`
    };
  }

  const ownerId = typeof project.owner_id === 'string' ? project.owner_id.trim() : undefined;
  if (expectedOwnerId && ownerId && ownerId !== expectedOwnerId.trim()) {
    return {
      ok: false,
      code: 'INVALID_BRIEF_IDENTITY',
      message: `Project owner mismatch for project "${projectId}".`
    };
  }

  const specObj = isPlainObject(project.brief_spec) ? project.brief_spec : null;

  // Validate brief revisions across project, brief_spec, and task
  const hasProjRev = project.brief_revision !== undefined && project.brief_revision !== null;
  const projectRev = hasProjRev ? parsePositiveSafeInt(project.brief_revision) : null;
  if (hasProjRev && projectRev === null) {
    return {
      ok: false,
      code: 'STALE_BRIEF_REVISION',
      message: 'project.brief_revision must be a positive safe integer.',
      projectBriefRevision: null
    };
  }

  const hasSpecRev = Boolean(specObj && specObj.revision !== undefined && specObj.revision !== null);
  const specRev = hasSpecRev ? parsePositiveSafeInt(specObj!.revision) : null;
  if (hasSpecRev && specRev === null) {
    return {
      ok: false,
      code: 'STALE_BRIEF_REVISION',
      message: 'project.brief_spec.revision must be a positive safe integer.',
      projectBriefRevision: projectRev
    };
  }
  if (projectRev !== null && specRev !== null && specRev !== projectRev) {
    return {
      ok: false,
      code: 'STALE_BRIEF_REVISION',
      message: `project.brief_revision (${projectRev}) conflicts with project.brief_spec.revision (${specRev}).`,
      projectBriefRevision: projectRev
    };
  }

  const hasTaskRev = Boolean(task && task.brief_revision !== undefined && task.brief_revision !== null);
  const taskRev = hasTaskRev ? parsePositiveSafeInt(task!.brief_revision) : null;
  if (hasTaskRev && taskRev === null) {
    return {
      ok: false,
      code: 'STALE_BRIEF_REVISION',
      message: 'task.brief_revision must be a positive safe integer.',
      projectBriefRevision: projectRev,
      taskBriefRevision: null
    };
  }
  const effectiveProjectRev = projectRev ?? specRev;
  if (effectiveProjectRev !== null && taskRev !== null && taskRev !== effectiveProjectRev) {
    return {
      ok: false,
      code: 'STALE_BRIEF_REVISION',
      message: `task.brief_revision (${taskRev}) does not match authoritative project brief revision (${effectiveProjectRev}).`,
      projectBriefRevision: effectiveProjectRev,
      taskBriefRevision: taskRev
    };
  }

  const briefRevision = effectiveProjectRev ?? taskRev ?? 1;

  // Validate SHA-256 hashes at BOTH top-level project.brief_hash and nested project.brief_spec.hash
  const hasTopHash = project.brief_hash !== undefined && project.brief_hash !== null;
  const hasNestedHash = Boolean(specObj && specObj.hash !== undefined && specObj.hash !== null);

  let topNorm: string | null = null;
  let nestedNorm: string | null = null;
  let normalizedFromUppercase = false;

  if (hasTopHash) {
    if (typeof project.brief_hash !== 'string' || !SHA256_HEX_RE.test(project.brief_hash.trim())) {
      return {
        ok: false,
        code: 'INVALID_BRIEF_HASH',
        message: 'project.brief_hash is malformed; expected a 64-character hexadecimal SHA-256 string.',
        topLevelHash: typeof project.brief_hash === 'string' ? project.brief_hash : String(project.brief_hash)
      };
    }
    const trimmed = project.brief_hash.trim();
    if (trimmed !== trimmed.toLowerCase()) normalizedFromUppercase = true;
    topNorm = trimmed.toLowerCase();
  }

  if (hasNestedHash) {
    const rawNested = specObj!.hash;
    if (typeof rawNested !== 'string' || !SHA256_HEX_RE.test(rawNested.trim())) {
      return {
        ok: false,
        code: 'INVALID_BRIEF_HASH',
        message: 'project.brief_spec.hash is malformed; expected a 64-character hexadecimal SHA-256 string.',
        nestedHash: typeof rawNested === 'string' ? rawNested : String(rawNested)
      };
    }
    const trimmed = rawNested.trim();
    if (trimmed !== trimmed.toLowerCase()) normalizedFromUppercase = true;
    nestedNorm = trimmed.toLowerCase();
  }

  if (topNorm && nestedNorm && topNorm !== nestedNorm) {
    return {
      ok: false,
      code: 'BRIEF_HASH_CONFLICT',
      message: `Conflicting authoritative brief hashes: project.brief_hash (${topNorm.slice(0, 12)}…) differs from project.brief_spec.hash (${nestedNorm.slice(0, 12)}…).`,
      topLevelHash: topNorm,
      nestedHash: nestedNorm,
      projectBriefRevision: briefRevision
    };
  }

  if (!topNorm && !nestedNorm) {
    if (requireHash) {
      return {
        ok: false,
        code: 'MISSING_AUTHORITATIVE_BRIEF_HASH',
        message: 'Neither project.brief_hash nor project.brief_spec.hash is present on the authoritative project record.',
        projectBriefRevision: briefRevision
      };
    }
    return {
      ok: true,
      projectId,
      ownerId,
      briefRevision,
      briefHash: '',
      source: 'missing_optional',
      normalizedFromUppercase: false
    };
  }

  return {
    ok: true,
    projectId,
    ownerId,
    briefRevision,
    briefHash: (topNorm ?? nestedNorm)!,
    source: topNorm && nestedNorm ? 'both_matched' : topNorm ? 'top_level_only' : 'nested_spec_only',
    normalizedFromUppercase
  };
}

export interface ReportEligibilityContext {
  taskId: string;
  projectId?: string;
  ownerId?: string;
  currentAttempt: number;
  currentBriefRevision: number;
  currentBriefHash?: string;
  requiredRequirementIds?: ReadonlyArray<string>;
  /**
   * When true (required for paid review execution and billing eligibility),
   * requirement-linked tasks MUST carry non-empty evidence.requirementChecks
   * with all mandatory binding fields present and matching.
   */
  requireBoundEvidence?: boolean;
  reviewedReportIds?: ReadonlySet<string>;
  reviewedAttemptKeys?: ReadonlySet<string>;
}

export type NormalizedRequirementCheckResult =
  | { ok: true; status: 'PASS' | 'FAIL' | 'UNVERIFIED' }
  | {
      ok: false;
      code:
        | 'INVALID_EVIDENCE_RESULT'
        | 'EVIDENCE_CONTRADICTORY_RESULT'
        | 'EVIDENCE_CHECK_INVALID_STATUS';
      reason: string;
    };

/**
 * Canonical strict verification-result normalizer for requirementChecks items.
 * - Never defaults a missing result to PASS.
 * - Never coerces strings/numbers with Boolean().
 * - Validates strict boolean `passed` and documented `status` values.
 * - Requires consistency when both `status` and `passed` (or `exitCode` / `testCases`) exist.
 * - Preserves `UNVERIFIED` as unverified and `FAIL` as failure.
 */
export function normalizeRequirementCheckResult(
  chk: Record<string, unknown>
): NormalizedRequirementCheckResult {
  const hasStatus = Object.prototype.hasOwnProperty.call(chk, 'status') && chk.status !== undefined;
  const hasPassed = Object.prototype.hasOwnProperty.call(chk, 'passed') && chk.passed !== undefined;

  let normStatus: 'PASS' | 'FAIL' | 'UNVERIFIED' | null = null;
  if (hasStatus) {
    if (typeof chk.status !== 'string' || !chk.status.trim()) {
      return {
        ok: false,
        code: 'EVIDENCE_CHECK_INVALID_STATUS',
        reason: `Requirement check status must be a non-empty string, got ${chk.status === null ? 'null' : typeof chk.status}.`
      };
    }
    const upper = chk.status.trim().toUpperCase();
    if (upper === 'PASS' || upper === 'PASSED') {
      normStatus = 'PASS';
    } else if (upper === 'FAIL' || upper === 'FAILED') {
      normStatus = 'FAIL';
    } else if (upper === 'UNVERIFIED') {
      normStatus = 'UNVERIFIED';
    } else {
      return {
        ok: false,
        code: 'EVIDENCE_CHECK_INVALID_STATUS',
        reason: `Unsupported requirement check status "${chk.status}".`
      };
    }
  }

  let strictPassed: boolean | null = null;
  if (hasPassed) {
    if (typeof chk.passed !== 'boolean') {
      return {
        ok: false,
        code: 'INVALID_EVIDENCE_RESULT',
        reason: `Requirement check "passed" must be a strict boolean, got ${chk.passed === null ? 'null' : typeof chk.passed}.`
      };
    }
    strictPassed = chk.passed;
  }

  if (normStatus === null && strictPassed === null) {
    return {
      ok: false,
      code: 'INVALID_EVIDENCE_RESULT',
      reason: 'Requirement check is missing both status and passed result fields.'
    };
  }

  if (normStatus !== null && strictPassed !== null) {
    if (normStatus === 'PASS' && strictPassed !== true) {
      return {
        ok: false,
        code: 'EVIDENCE_CONTRADICTORY_RESULT',
        reason: 'Contradictory requirement check: status=PASS with passed=false.'
      };
    }
    if (normStatus === 'FAIL' && strictPassed !== false) {
      return {
        ok: false,
        code: 'EVIDENCE_CONTRADICTORY_RESULT',
        reason: 'Contradictory requirement check: status=FAIL with passed=true.'
      };
    }
    if (normStatus === 'UNVERIFIED' && strictPassed === true) {
      return {
        ok: false,
        code: 'EVIDENCE_CONTRADICTORY_RESULT',
        reason: 'Contradictory requirement check: status=UNVERIFIED with passed=true.'
      };
    }
  }

  const finalStatus: 'PASS' | 'FAIL' | 'UNVERIFIED' =
    normStatus ?? (strictPassed === true ? 'PASS' : 'FAIL');

  if (finalStatus === 'PASS') {
    if (
      Object.prototype.hasOwnProperty.call(chk, 'exitCode') &&
      chk.exitCode !== undefined &&
      chk.exitCode !== 0
    ) {
      return {
        ok: false,
        code: 'EVIDENCE_CONTRADICTORY_RESULT',
        reason: `Contradictory requirement check: PASS result with non-zero exitCode (${String(chk.exitCode)}).`
      };
    }
    if (Array.isArray(chk.testCases)) {
      const badCase = chk.testCases.find(
        (tc) =>
          tc &&
          typeof tc === 'object' &&
          ['FAIL', 'SKIP', 'UNAVAILABLE'].includes(
            String((tc as Record<string, unknown>).status ?? '').toUpperCase()
          )
      );
      if (badCase) {
        return {
          ok: false,
          code: 'EVIDENCE_CONTRADICTORY_RESULT',
          reason: 'Contradictory requirement check: PASS result alongside FAIL/SKIP/UNAVAILABLE test case.'
        };
      }
    }
  }

  return { ok: true, status: finalStatus };
}

/**
 * Strictly validates whether a persisted report row is eligible for review of the
 * CURRENT task attempt and brief revision. Rejects malformed rows, wrong task/project/owner,
 * wrong attempt (past OR future), wrong brief revision, wrong brief hash, and
 * (when requireBoundEvidence is set or evidence is present) missing/empty/unbound/mismatched
 * requirementChecks.
 */
export function isReportEligibleForTaskReview(
  report: unknown,
  ctx: ReportEligibilityContext
): boolean {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return false;
  const r = report as Record<string, unknown>;

  const reportId = typeof r.id === 'string' ? r.id.trim() : '';
  if (!reportId) return false;

  const taskId = typeof r.task_id === 'string' ? r.task_id.trim() : '';
  if (!taskId || taskId !== ctx.taskId) return false;

  if (ctx.projectId && r.project_id !== undefined && r.project_id !== null) {
    if (String(r.project_id).trim() !== ctx.projectId) return false;
  }
  if (ctx.ownerId && r.owner_id !== undefined && r.owner_id !== null) {
    if (String(r.owner_id).trim() !== ctx.ownerId) return false;
  }

  // Never default malformed/missing completion_status to READY_FOR_REVIEW
  if (String(r.completion_status ?? '') !== 'READY_FOR_REVIEW') return false;

  // Attempt number must be a positive safe integer matching currentAttempt EXACTLY
  if (
    typeof ctx.currentAttempt !== 'number' ||
    !Number.isSafeInteger(ctx.currentAttempt) ||
    ctx.currentAttempt < 1
  ) {
    return false;
  }
  const repAttempt = r.attempt_number;
  if (typeof repAttempt !== 'number' || !Number.isSafeInteger(repAttempt) || repAttempt !== ctx.currentAttempt) {
    return false;
  }

  // Already reviewed?
  if (ctx.reviewedReportIds?.has(reportId)) return false;
  if (ctx.reviewedAttemptKeys?.has(`${ctx.taskId}:${repAttempt}`)) return false;

  // Report-level brief_revision must match currentBriefRevision exactly when present
  if (r.brief_revision !== undefined && r.brief_revision !== null) {
    const repRev = r.brief_revision;
    if (typeof repRev !== 'number' || !Number.isSafeInteger(repRev) || repRev !== ctx.currentBriefRevision) {
      return false;
    }
  }

  // Normalize expected brief hash for case-insensitive SHA-256 comparison
  const expectedBriefHash =
    typeof ctx.currentBriefHash === 'string' && ctx.currentBriefHash.trim()
      ? ctx.currentBriefHash.trim().toLowerCase()
      : undefined;

  // Report-level brief_hash must match expectedBriefHash when both are present
  if (expectedBriefHash && r.brief_hash !== undefined && r.brief_hash !== null) {
    if (typeof r.brief_hash !== 'string' || r.brief_hash.trim().toLowerCase() !== expectedBriefHash) {
      return false;
    }
  }

  const requiredIds = Array.isArray(ctx.requiredRequirementIds)
    ? ctx.requiredRequirementIds.map((id) => String(id ?? '').trim()).filter(Boolean)
    : [];
  const hasEvidenceProp = Object.prototype.hasOwnProperty.call(r, 'evidence') && r.evidence !== undefined;

  if (ctx.requireBoundEvidence && requiredIds.length > 0 && !hasEvidenceProp) {
    return false;
  }

  if (hasEvidenceProp) {
    if (!r.evidence || typeof r.evidence !== 'object' || Array.isArray(r.evidence)) {
      return false;
    }
    const evidence = r.evidence as Record<string, unknown>;
    if (evidence.briefRevision !== undefined && evidence.briefRevision !== null) {
      const evRev = evidence.briefRevision;
      if (typeof evRev !== 'number' || !Number.isSafeInteger(evRev) || evRev !== ctx.currentBriefRevision) {
        return false;
      }
    }
    if (expectedBriefHash && evidence.briefHash !== undefined && evidence.briefHash !== null) {
      if (typeof evidence.briefHash !== 'string' || evidence.briefHash.trim().toLowerCase() !== expectedBriefHash) {
        return false;
      }
    }

    const hasChecksProp =
      Object.prototype.hasOwnProperty.call(evidence, 'requirementChecks') &&
      evidence.requirementChecks !== undefined;

    if (ctx.requireBoundEvidence && requiredIds.length > 0 && !hasChecksProp) {
      return false;
    }

    if (hasChecksProp) {
      if (!Array.isArray(evidence.requirementChecks)) return false;
      if (requiredIds.length > 0 && evidence.requirementChecks.length === 0) return false;
      const coveredReqIds = new Set<string>();
      for (const rawCheck of evidence.requirementChecks) {
        if (!rawCheck || typeof rawCheck !== 'object' || Array.isArray(rawCheck)) return false;
        const chk = rawCheck as Record<string, unknown>;
        const chkReqId = typeof chk.requirementId === 'string' ? chk.requirementId.trim() : '';
        if (!chkReqId) return false;
        const chkTaskId = typeof chk.taskId === 'string' ? chk.taskId.trim() : '';
        if (!chkTaskId || chkTaskId !== ctx.taskId) return false;
        const chkAttempt = chk.attemptNumber;
        if (
          typeof chkAttempt !== 'number' ||
          !Number.isSafeInteger(chkAttempt) ||
          chkAttempt !== ctx.currentAttempt
        ) {
          return false;
        }
        const chkRev = chk.briefRevision;
        if (
          typeof chkRev !== 'number' ||
          !Number.isSafeInteger(chkRev) ||
          chkRev !== ctx.currentBriefRevision
        ) {
          return false;
        }
        if (expectedBriefHash) {
          const chkHash = typeof chk.briefHash === 'string' ? chk.briefHash.trim().toLowerCase() : '';
          if (!chkHash || chkHash !== expectedBriefHash) return false;
        }
        const normRes = normalizeRequirementCheckResult(chk);
        if (!normRes.ok) return false;
        coveredReqIds.add(chkReqId);
      }
      if (requiredIds.length > 0) {
        for (const reqId of requiredIds) {
          if (!coveredReqIds.has(reqId)) return false;
        }
      }
    }
  }

  return true;
}

export function findEligibleUnreviewedReport(
  reports: ReadonlyArray<unknown>,
  ctx: ReportEligibilityContext
): Record<string, unknown> | null {
  for (const r of reports) {
    if (isReportEligibleForTaskReview(r, ctx)) {
      return r as Record<string, unknown>;
    }
  }
  return null;
}

export interface CommittedReportEvidenceContext {
  taskId: string;
  projectId: string;
  ownerId: string;
  reportId: string;
  currentAttempt: number;
  currentBriefRevision: number;
  currentBriefHash: string;
  expectedSourceFingerprint?: string | null;
  requiredRequirementIds: ReadonlyArray<string>;
  reviewDecision?: 'ACCEPTED' | 'CHANGES_REQUIRED' | 'REJECTED';
}

export interface CommittedReportEvidenceResult {
  ok: boolean;
  code?: string;
  reason?: string;
  coveredRequirementIds: string[];
}

/**
 * Authoritative fail-closed validator for committed/reconciled report evidence.
 * Unlike isReportEligibleForTaskReview(), does NOT reject already-reviewed reports,
 * because a committed review row is expected during reconciliation.
 * Rejects missing evidence, empty requirementChecks, unrelated requirement IDs,
 * incomplete requirement coverage, duplicate contradictory results, and stale bindings.
 */
export function validateCommittedReportEvidence(
  report: unknown,
  ctx: CommittedReportEvidenceContext
): CommittedReportEvidenceResult {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { ok: false, code: 'REPORT_MALFORMED', reason: 'Report row is missing or malformed.', coveredRequirementIds: [] };
  }
  const r = report as Record<string, unknown>;

  if (String(r.id ?? '').trim() !== ctx.reportId) {
    return { ok: false, code: 'REPORT_ID_MISMATCH', reason: 'Report ID does not match expected reportId.', coveredRequirementIds: [] };
  }
  if (String(r.task_id ?? '').trim() !== ctx.taskId) {
    return { ok: false, code: 'REPORT_TASK_MISMATCH', reason: 'Report task_id does not match expected taskId.', coveredRequirementIds: [] };
  }
  if (String(r.project_id ?? '').trim() !== ctx.projectId) {
    return { ok: false, code: 'REPORT_PROJECT_MISMATCH', reason: 'Report project_id does not match expected projectId.', coveredRequirementIds: [] };
  }
  if (String(r.owner_id ?? '').trim() !== ctx.ownerId) {
    return { ok: false, code: 'REPORT_OWNER_MISMATCH', reason: 'Report owner_id does not match authenticated owner.', coveredRequirementIds: [] };
  }
  if (String(r.completion_status ?? '') !== 'READY_FOR_REVIEW') {
    return { ok: false, code: 'REPORT_STATUS_INVALID', reason: `Report completion_status "${String(r.completion_status ?? '')}" is not READY_FOR_REVIEW.`, coveredRequirementIds: [] };
  }
  if (typeof r.attempt_number !== 'number' || !Number.isSafeInteger(r.attempt_number) || r.attempt_number !== ctx.currentAttempt) {
    return { ok: false, code: 'REPORT_ATTEMPT_MISMATCH', reason: 'Report attempt_number does not match current attempt.', coveredRequirementIds: [] };
  }

  if (ctx.expectedSourceFingerprint !== undefined && ctx.expectedSourceFingerprint !== null) {
    const repFp = typeof r.source_fingerprint === 'string' && r.source_fingerprint.trim() ? r.source_fingerprint.trim() : null;
    if (repFp !== ctx.expectedSourceFingerprint.trim()) {
      return { ok: false, code: 'REPORT_FINGERPRINT_MISMATCH', reason: 'Report source_fingerprint does not match expected fingerprint.', coveredRequirementIds: [] };
    }
  }

  if (r.brief_revision !== undefined && r.brief_revision !== null) {
    if (typeof r.brief_revision !== 'number' || !Number.isSafeInteger(r.brief_revision) || r.brief_revision !== ctx.currentBriefRevision) {
      return { ok: false, code: 'REPORT_BRIEF_REVISION_MISMATCH', reason: 'Report brief_revision does not match current brief revision.', coveredRequirementIds: [] };
    }
  }
  const expectedHash = ctx.currentBriefHash.trim().toLowerCase();
  if (r.brief_hash !== undefined && r.brief_hash !== null) {
    if (typeof r.brief_hash !== 'string' || r.brief_hash.trim().toLowerCase() !== expectedHash) {
      return { ok: false, code: 'REPORT_BRIEF_HASH_MISMATCH', reason: 'Report brief_hash does not match canonical brief hash.', coveredRequirementIds: [] };
    }
  }

  const requiredIds = ctx.requiredRequirementIds.map((id) => String(id ?? '').trim()).filter(Boolean);
  const requiredSet = new Set(requiredIds);
  const hasEvidence = Object.prototype.hasOwnProperty.call(r, 'evidence') && r.evidence !== undefined && r.evidence !== null;

  if (requiredIds.length > 0 && !hasEvidence) {
    return {
      ok: false,
      code: 'EVIDENCE_MISSING',
      reason: 'Task has assigned mandatory requirements, but report.evidence is missing or null.',
      coveredRequirementIds: []
    };
  }

  if (!hasEvidence) {
    // Legitimate task with no assigned requirement IDs and no evidence payload
    return { ok: true, coveredRequirementIds: [] };
  }

  if (typeof r.evidence !== 'object' || Array.isArray(r.evidence)) {
    return { ok: false, code: 'EVIDENCE_MALFORMED', reason: 'report.evidence must be a plain object.', coveredRequirementIds: [] };
  }
  const ev = r.evidence as Record<string, unknown>;
  if (Object.keys(ev).length === 0 && requiredIds.length > 0) {
    return { ok: false, code: 'EVIDENCE_EMPTY', reason: 'report.evidence is empty for a requirement-linked task.', coveredRequirementIds: [] };
  }

  if (ev.briefRevision !== undefined && ev.briefRevision !== null) {
    if (typeof ev.briefRevision !== 'number' || !Number.isSafeInteger(ev.briefRevision) || ev.briefRevision !== ctx.currentBriefRevision) {
      return { ok: false, code: 'EVIDENCE_BRIEF_REVISION_MISMATCH', reason: 'evidence.briefRevision does not match current brief revision.', coveredRequirementIds: [] };
    }
  }
  if (ev.briefHash !== undefined && ev.briefHash !== null) {
    if (typeof ev.briefHash !== 'string' || ev.briefHash.trim().toLowerCase() !== expectedHash) {
      return { ok: false, code: 'EVIDENCE_BRIEF_HASH_MISMATCH', reason: 'evidence.briefHash does not match canonical brief hash.', coveredRequirementIds: [] };
    }
  }

  const hasChecks = Object.prototype.hasOwnProperty.call(ev, 'requirementChecks') && ev.requirementChecks !== undefined;
  if (requiredIds.length > 0 && !hasChecks) {
    return { ok: false, code: 'EVIDENCE_CHECKS_MISSING', reason: 'evidence.requirementChecks is missing for a requirement-linked task.', coveredRequirementIds: [] };
  }

  if (!hasChecks) {
    return { ok: true, coveredRequirementIds: [] };
  }

  if (!Array.isArray(ev.requirementChecks)) {
    return { ok: false, code: 'EVIDENCE_CHECKS_MALFORMED', reason: 'evidence.requirementChecks must be an array.', coveredRequirementIds: [] };
  }
  if (requiredIds.length > 0 && ev.requirementChecks.length === 0) {
    return { ok: false, code: 'EVIDENCE_CHECKS_EMPTY', reason: 'evidence.requirementChecks is empty for a requirement-linked task.', coveredRequirementIds: [] };
  }

  const statusByReq = new Map<string, string>();
  for (const rawChk of ev.requirementChecks) {
    if (!rawChk || typeof rawChk !== 'object' || Array.isArray(rawChk)) {
      return { ok: false, code: 'EVIDENCE_CHECK_MALFORMED', reason: 'Each requirementChecks entry must be a plain object.', coveredRequirementIds: [] };
    }
    const chk = rawChk as Record<string, unknown>;
    const reqId = typeof chk.requirementId === 'string' ? chk.requirementId.trim() : '';
    if (!reqId) {
      return { ok: false, code: 'EVIDENCE_CHECK_MISSING_REQ_ID', reason: 'requirementChecks entry is missing requirementId.', coveredRequirementIds: [] };
    }
    if (requiredSet.size > 0 && !requiredSet.has(reqId)) {
      return {
        ok: false,
        code: 'EVIDENCE_UNRELATED_REQUIREMENT',
        reason: `requirementChecks contains unrelated or unknown requirementId "${reqId}".`,
        coveredRequirementIds: []
      };
    }
    const chkTaskId = typeof chk.taskId === 'string' ? chk.taskId.trim() : '';
    if (!chkTaskId || chkTaskId !== ctx.taskId) {
      return { ok: false, code: 'EVIDENCE_CHECK_TASK_MISMATCH', reason: `requirementChecks "${reqId}" has missing or wrong taskId.`, coveredRequirementIds: [] };
    }
    if (typeof chk.attemptNumber !== 'number' || !Number.isSafeInteger(chk.attemptNumber) || chk.attemptNumber !== ctx.currentAttempt) {
      return { ok: false, code: 'EVIDENCE_CHECK_ATTEMPT_MISMATCH', reason: `requirementChecks "${reqId}" has missing or wrong attemptNumber.`, coveredRequirementIds: [] };
    }
    if (typeof chk.briefRevision !== 'number' || !Number.isSafeInteger(chk.briefRevision) || chk.briefRevision !== ctx.currentBriefRevision) {
      return { ok: false, code: 'EVIDENCE_CHECK_REVISION_MISMATCH', reason: `requirementChecks "${reqId}" has missing or wrong briefRevision.`, coveredRequirementIds: [] };
    }
    const chkHash = typeof chk.briefHash === 'string' ? chk.briefHash.trim().toLowerCase() : '';
    if (!chkHash || chkHash !== expectedHash) {
      return { ok: false, code: 'EVIDENCE_CHECK_HASH_MISMATCH', reason: `requirementChecks "${reqId}" has missing or wrong briefHash.`, coveredRequirementIds: [] };
    }

    const normRes = normalizeRequirementCheckResult(chk);
    if (!normRes.ok) {
      return { ok: false, code: normRes.code, reason: normRes.reason, coveredRequirementIds: [] };
    }
    const normStatus = normRes.status;
    const prevStatus = statusByReq.get(reqId);
    if (prevStatus && prevStatus !== normStatus) {
      return {
        ok: false,
        code: 'EVIDENCE_CONTRADICTORY_CHECKS',
        reason: `Contradictory requirementChecks statuses for "${reqId}".`,
        coveredRequirementIds: []
      };
    }
    statusByReq.set(reqId, normStatus);
  }

  for (const reqId of requiredIds) {
    if (!statusByReq.has(reqId)) {
      return {
        ok: false,
        code: 'EVIDENCE_INCOMPLETE_COVERAGE',
        reason: `Missing requirementChecks coverage for mandatory requirement "${reqId}".`,
        coveredRequirementIds: Array.from(statusByReq.keys())
      };
    }
    const reqStatus = statusByReq.get(reqId);
    if (ctx.reviewDecision === 'ACCEPTED' && reqStatus !== 'PASS') {
      return {
        ok: false,
        code: reqStatus === 'UNVERIFIED' ? 'EVIDENCE_UNVERIFIED_REQUIREMENT' : 'EVIDENCE_ACCEPTED_WITH_FAILED_CHECK',
        reason: `ACCEPTED review cannot complete with ${reqStatus} check for "${reqId}".`,
        coveredRequirementIds: Array.from(statusByReq.keys())
      };
    }
  }

  return { ok: true, coveredRequirementIds: Array.from(statusByReq.keys()) };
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
  const requiredProvider = resolveRequiredProviderForMode(mode);
  const incompatibleProvider =
    Boolean(input.incompatibleProvider) ||
    (input.provider !== undefined && input.provider !== requiredProvider);
  const provider = requiredProvider;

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

  const capEval =
    provider === 'none' || incompatibleProvider
      ? null
      : evaluateProviderExecutionCapability({
          provider,
          providerCheck: input.providerCheck,
          workspaceAuthorized: input.workspaceAuthorized === true && workspaceAuthorized && !input.workspaceBindingMismatch,
          sandboxLauncherPathOverride: input.sandboxLauncherPathOverride
        });
  const secureProposalTransportSupported = Boolean(capEval?.productionExecutionSupported);
  const windowsTerminalSandboxSupported = Boolean(capEval?.windowsTerminalSandboxSupported);

  if (incompatibleProvider) {
    block(
      'INCOMPATIBLE_PROVIDER',
      `Execution mode "${mode}" requires provider "${requiredProvider}" and cannot run with provider "${String(input.provider ?? 'none')}".`,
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

    // Connection and login alone cannot authorize an automatic step. Apply
    // the capability decision before computing readiness or any grant flags.
    providerExecutionSupported = secureProposalTransportSupported && !manuallyDisconnected;
    if (!providerExecutionSupported) {
      networkPolicyCompatible = false;
      block(
        'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
        capEval?.failureReason ?? 'Secure provider execution is unavailable.',
        'isolation',
        'Use interactive MCP with approval or verify existing work.'
      );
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
      input.taskFound !== false &&
      !input.workspaceBindingMismatch &&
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

  const policy11 = evaluateExecutionPolicy11({
    provider,
    requiresLiveProvider,
    isDevelopmentMode: isDevelopmentRecoveryMode,
    installed,
    authenticated,
    mcpConfigured,
    mcpReachable,
    manuallyDisconnected,
    sessionHandshakeVerified: Boolean(capEval?.toolRestrictionsVerified && capEval?.proposalOnlySupported),
    effectiveToolRestrictionsProven: Boolean(capEval?.toolRestrictionsVerified),
    credentialIsolationProven: Boolean(capEval?.credentialIsolationVerified),
    hasUnenforcedAdvertisedTools: Boolean(
      capEval?.failureReason && /advertised \d+ tools?/i.test(capEval.failureReason)
    ),
    advertisedToolCount: (() => {
      const m = capEval?.failureReason?.match(/advertised (\d+) tools?/i);
      return m ? Number(m[1]) : undefined;
    })(),
    sandboxAvailable,
    workspaceAuthorized: input.workspaceAuthorized === true && workspaceAuthorized && !input.workspaceBindingMismatch,
    workspaceBindingMismatch: Boolean(input.workspaceBindingMismatch),
    verificationOnlyCandidate: eligibleForVerificationOnly,
    allCoreGuardsReady: ready && providerExecutionSupported && secureProposalTransportSupported
  });

  const interactiveDevelopmentAvailable = policy11.capabilities.interactiveExecutionAvailable;
  const automaticDevelopmentAvailable = policy11.capabilities.secureAutomaticExecutionAvailable;
  const readinessLabel: ExecutionReadinessSnapshot['readinessLabel'] =
    provider === 'none'
      ? sandboxAvailable
        ? 'Sandbox Available'
        : 'Secure Execution Unavailable'
      : capEval
        ? ready
          ? 'Secure Execution Ready'
          : capEval.readinessLabel === 'Secure Execution Ready' ? 'Connected' : capEval.readinessLabel
        : 'Login Required';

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
    secureProposalTransportSupported,
    interactiveDevelopmentAvailable,
    automaticDevelopmentAvailable,
    verificationOnlyAvailable: eligibleForVerificationOnly,
    windowsTerminalSandboxSupported,
    readinessLabel,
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
    capabilities: policy11.capabilities,
    uiStatuses: policy11.uiStatuses,
    correctiveAction: policy11.correctiveAction,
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

