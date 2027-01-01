/**
 * Phase 4I.3.1 — Generic Mode 1 Recovery Router.
 *
 * Evaluates authoritative checkpoint / migration records BEFORE any legacy
 * RESUME-REVIEW behavior executes. Zero project-name hardcoding.
 * Prevents architecture downgrades across check, approval, start, correction,
 * and browser reload.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RECOVERY_ROUTES = Object.freeze({
  CLASSIC_REVIEW_RECOVERY: 'CLASSIC_REVIEW_RECOVERY',
  DYNAMIC_PROJECT_RECOVERY: 'DYNAMIC_PROJECT_RECOVERY',
  FULLSTACK_PROJECT_RECOVERY: 'FULLSTACK_PROJECT_RECOVERY',
  ARCHITECTURE_MIGRATION_RECOVERY: 'ARCHITECTURE_MIGRATION_RECOVERY',
  EVIDENCE_ONLY_RECOVERY: 'EVIDENCE_ONLY_RECOVERY',
  RECOVERY_BLOCKED: 'RECOVERY_BLOCKED'
});

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Loads all Mode 1 recovery/migration checkpoints from `<folder>/.mode3-checkpoints/`.
 */
export function listRecoveryCheckpoints(folder) {
  const cpRoot = path.join(folder, '.mode3-checkpoints');
  if (!fs.existsSync(cpRoot)) return [];
  const out = [];
  for (const entry of fs.readdirSync(cpRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const cpPath = path.join(cpRoot, entry.name, 'checkpoint.json');
    if (!fs.existsSync(cpPath)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
      out.push({ cpPath, dirName: entry.name, data });
    } catch {
      // Ignore unreadable unrelated checkpoints safely
    }
  }
  return out;
}

/**
 * Finds a pending architecture-migration or recovery checkpoint matching a
 * historical review draft SHA-256 hash or projectId.
 */
export function findRecoveryCheckpoint(folder, { draftHash = null, projectId = null } = {}) {
  const normHash = typeof draftHash === 'string' ? draftHash.trim().toLowerCase() : null;
  const normPid = typeof projectId === 'string' ? projectId.trim() : null;
  const matches = [];
  for (const item of listRecoveryCheckpoints(folder)) {
    const d = item.data || {};
    const hashes = new Set(
      [
        d.originalDraftSha256,
        d.latestDraftSha256,
        ...(Array.isArray(d.linkedDraftHashes) ? d.linkedDraftHashes : [])
      ]
        .filter((x) => typeof x === 'string')
        .map((x) => x.toLowerCase())
    );
    const hashMatch = Boolean(normHash && hashes.has(normHash));
    const pidMatch = Boolean(normPid && d.projectId === normPid);
    if (hashMatch || pidMatch) {
      matches.push(item);
    }
  }
  if (matches.length > 1) {
    return { ok: false, code: 'RECOVERY_IDENTITY_AMBIGUOUS', matches };
  }
  if (matches.length === 0) {
    return { ok: true, found: false, checkpoint: null, cpPath: null };
  }
  return { ok: true, found: true, checkpoint: matches[0].data, cpPath: matches[0].cpPath };
}

/**
 * Determines the authoritative recovery route for a Mode 1 resume/recovery request.
 */
export function resolveMode1RecoveryRoute({ folder, draftHash = null, projectId = null, checkpoint = null } = {}) {
  let cp = checkpoint;
  if (!cp) {
    const lookup = findRecoveryCheckpoint(folder, { draftHash, projectId });
    if (!lookup.ok) {
      return { route: RECOVERY_ROUTES.RECOVERY_BLOCKED, code: lookup.code, checkpoint: null };
    }
    cp = lookup.checkpoint;
  }

  if (cp) {
    const prev = cp.previousArchitecture || null;
    const prop = cp.proposedArchitecture || null;
    if (
      cp.status === 'RECOVERY_READY_AWAITING_APPROVAL' &&
      prop &&
      prop !== prev &&
      (prop === 'unified-fullstack-application' || prop === 'backend-api-application')
    ) {
      return {
        route: RECOVERY_ROUTES.ARCHITECTURE_MIGRATION_RECOVERY,
        code: 'RECOVERY_ARCHITECTURE_MIGRATION_REQUIRED',
        checkpoint: cp
      };
    }
    if (cp.status === 'EVIDENCE_REVERIFICATION_REQUIRED') {
      return {
        route: RECOVERY_ROUTES.EVIDENCE_ONLY_RECOVERY,
        code: 'EVIDENCE_ONLY_RECOVERY',
        checkpoint: cp
      };
    }
    if (cp.developmentStrategy === 'dynamic') {
      const isFs = cp.architecture?.architectureClassification === 'unified-fullstack-application' ||
        cp.architecture?.architectureClassification === 'backend-api-application';
      return {
        route: isFs ? RECOVERY_ROUTES.FULLSTACK_PROJECT_RECOVERY : RECOVERY_ROUTES.DYNAMIC_PROJECT_RECOVERY,
        code: isFs ? 'FULLSTACK_PROJECT_RECOVERY' : 'DYNAMIC_PROJECT_RECOVERY',
        checkpoint: cp
      };
    }
  }

  if (draftHash) {
    const draftPath = path.join(folder, `Review-${draftHash}.json`);
    if (!fs.existsSync(draftPath)) {
      return { route: RECOVERY_ROUTES.RECOVERY_BLOCKED, code: 'DRAFT_MISSING', checkpoint: null };
    }
    const raw = fs.readFileSync(draftPath);
    if (sha(raw) !== draftHash.toLowerCase()) {
      return { route: RECOVERY_ROUTES.RECOVERY_BLOCKED, code: 'DRAFT_CHANGED', checkpoint: null };
    }
    return { route: RECOVERY_ROUTES.CLASSIC_REVIEW_RECOVERY, code: 'CLASSIC_REVIEW_RECOVERY', checkpoint: null };
  }

  return { route: RECOVERY_ROUTES.RECOVERY_BLOCKED, code: 'RECOVERY_RECORD_NOT_FOUND', checkpoint: null };
}

/**
 * Builds a read-only recovery preview (ZERO AI calls, ZERO mutations).
 */
export function buildRecoveryPreview(folder, { draftHash = null, projectId = null } = {}) {
  const lookup = findRecoveryCheckpoint(folder, { draftHash, projectId });
  if (!lookup.ok) {
    return { ok: false, code: lookup.code, route: RECOVERY_ROUTES.RECOVERY_BLOCKED };
  }
  const routeInfo = resolveMode1RecoveryRoute({
    folder,
    draftHash,
    projectId,
    checkpoint: lookup.checkpoint
  });
  const cp = routeInfo.checkpoint;
  if (!cp) {
    return {
      ok: routeInfo.route === RECOVERY_ROUTES.CLASSIC_REVIEW_RECOVERY,
      route: routeInfo.route,
      code: routeInfo.code
    };
  }

  const verifyDraft = (hash) => {
    if (!hash) return false;
    const p = path.join(folder, `Review-${hash}.json`);
    if (!fs.existsSync(p)) return false;
    return sha(fs.readFileSync(p)) === String(hash).toLowerCase();
  };

  const historicalUsed = Number(cp.historicalCodexAttempted ?? cp.codexUsed ?? 0);
  const previousLimit = Number(cp.historicalApprovedLimit ?? cp.codexLimit ?? 0);
  const recommendedAdditional = Number(cp.recommendedAdditionalCodexBudget ?? 8);
  const maxPolicyPerExecution = 12;

  return {
    ok: true,
    route: routeInfo.route,
    code: routeInfo.code,
    projectId: cp.projectId,
    name: cp.name,
    status: cp.status,
    previousArchitecture: cp.previousArchitecture,
    proposedArchitecture: cp.proposedArchitecture,
    historicalCodexAttempted: historicalUsed,
    historicalApprovedLimit: previousLimit,
    historicalUnusedAllowance: Math.max(0, previousLimit - historicalUsed),
    historicalReviewCount: Array.isArray(cp.linkedDraftHashes) ? cp.linkedDraftHashes.length : (cp.originalDraftSha256 ? 1 : 0),
    latestReviewDecision: cp.latestReviewDecision || 'CHANGES_REQUIRED',
    recommendedAdditionalCodexBudget: recommendedAdditional,
    projectedCumulativeUsage: historicalUsed + recommendedAdditional,
    maxSingleExecutionLimit: maxPolicyPerExecution,
    feasibleWithinSixNewRequests: recommendedAdditional >= 6,
    newRequestsAuthorized: Number(cp.newRequestsAuthorized ?? 0),
    additionalRequestsConsumed: Number(cp.additionalRequestsConsumed ?? 0),
    hostedCreditsSpent: Number(cp.hostedCreditsSpent ?? 0),
    originalDraftSha256: cp.originalDraftSha256 || null,
    originalDraftIntegrityVerified: verifyDraft(cp.originalDraftSha256),
    latestDraftSha256: cp.latestDraftSha256 || cp.originalDraftSha256 || null,
    latestDraftIntegrityVerified: verifyDraft(cp.latestDraftSha256 || cp.originalDraftSha256),
    linkedDraftHashes: cp.linkedDraftHashes || (cp.originalDraftSha256 ? [cp.originalDraftSha256] : []),
    architecture: cp.architecture || null,
    requiresExplicitApproval: true
  };
}

/**
 * Validates an explicit user recovery approval against the authoritative checkpoint.
 */
export function validateRecoveryApproval(approval, checkpoint) {
  if (!approval || approval.approved !== true) {
    return { ok: false, code: 'RECOVERY_APPROVAL_REQUIRED' };
  }
  if (!checkpoint || approval.projectId !== checkpoint.projectId) {
    return { ok: false, code: 'RECOVERY_PROJECT_MISMATCH' };
  }
  if (approval.proposedArchitecture !== checkpoint.proposedArchitecture) {
    return { ok: false, code: 'RECOVERY_ARCHITECTURE_MISMATCH' };
  }
  if (
    approval.originalDraftSha256 &&
    checkpoint.originalDraftSha256 &&
    String(approval.originalDraftSha256).toLowerCase() !== String(checkpoint.originalDraftSha256).toLowerCase()
  ) {
    return { ok: false, code: 'RECOVERY_DRAFT_MISMATCH' };
  }
  const budget = Number(approval.additionalBudget);
  if (!Number.isInteger(budget) || budget < 2 || budget > 12) {
    return { ok: false, code: 'INVALID_RECOVERY_BUDGET' };
  }
  return { ok: true, approvedBudget: budget };
}
