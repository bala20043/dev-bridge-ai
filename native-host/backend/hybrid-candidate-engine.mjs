/**
 * Permanent Mode 2 Full-Project Candidate Assembly & Review Readiness Engine.
 *
 * Solves partial-proposal verification coverage permanently:
 * - Overlays partial corrections onto the previous verified candidate in memory/staging.
 * - Tracks changed files separately from inherited (hash-verified) files.
 * - Always validates and hashes the COMPLETE required application manifest before
 *   sandbox testing, browser verification, and Codex review dispatch.
 * - Enforces a strict preflight gate blocking premature review calls on incomplete
 *   manifests, missing/mismatched hashes, missing browser evidence, or exhausted budget.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { createCandidateRevision } from './candidate-identity.mjs';
import { validateProposalPath } from './gateway-client.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

/**
 * Builds an immutable complete candidate manifest overlaying newly proposed files
 * onto verified inherited files from the previous candidate.
 * Never claims inherited files were newly generated.
 */
export function assembleHybridCandidate({
  projectId,
  taskId,
  revision = 1,
  requiredFiles = [],
  previousFiles = {},
  previousHashes = {},
  proposedFiles = [],
  requirementsFingerprint = null,
  planFingerprint = null,
  parentCandidateId = null,
  parentSourceFingerprint = null
}) {
  if (!projectId || !taskId) {
    return { ok: false, code: 'INVALID_IDENTITY', reason: 'Missing projectId or taskId.' };
  }
  const required = [...new Set(requiredFiles.map((f) => String(f).replace(/\\/g, '/')))].sort();
  if (required.length === 0) {
    return { ok: false, code: 'INCOMPLETE_CANDIDATE_MANIFEST', reason: 'Required file manifest is empty.' };
  }
  const requiredSet = new Set(required.map((f) => f.toLowerCase()));

  // Validate and verify inherited files against expected hashes
  const assembled = {};
  const inheritedFiles = [];
  for (const [rawPath, content] of Object.entries(previousFiles || {})) {
    const check = validateProposalPath(rawPath);
    if (!check.ok) return { ok: false, code: 'UNAUTHORIZED_FILE', reason: check.reason };
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    if (previousHashes && previousHashes[check.path]) {
      const actual = sha(buf);
      if (actual.toLowerCase() !== String(previousHashes[check.path]).toLowerCase()) {
        return {
          ok: false,
          code: 'INHERITED_FILE_HASH_MISMATCH',
          reason: `Inherited file hash mismatch for ${check.path}.`
        };
      }
    }
    assembled[check.path] = buf;
  }

  // Validate and overlay newly proposed files
  const changedFiles = [];
  const seenLower = new Set();
  for (const pf of proposedFiles || []) {
    const check = validateProposalPath(pf?.path);
    if (!check.ok) return { ok: false, code: 'UNAUTHORIZED_FILE', reason: check.reason };
    const lower = check.path.toLowerCase();
    if (seenLower.has(lower)) {
      return { ok: false, code: 'DUPLICATE_FILE_PATH', reason: `Duplicate file path: ${check.path}` };
    }
    seenLower.add(lower);
    if (!requiredSet.has(lower)) {
      return { ok: false, code: 'UNAUTHORIZED_FILE', reason: `File outside approved manifest: ${check.path}` };
    }
    if (typeof pf.content !== 'string' || !pf.content.trim()) {
      return { ok: false, code: 'EMPTY_FILE_CONTENT', reason: `Empty file content for ${check.path}` };
    }
    assembled[check.path] = Buffer.from(pf.content, 'utf8');
    changedFiles.push(check.path);
  }

  // Ensure EVERY required file is present in the complete candidate
  const missing = required.filter((f) => !(f in assembled));
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'MISSING_REQUIRED_FILE',
      reason: `Complete candidate is missing required file(s): ${missing.join(', ')}`,
      missingFiles: missing
    };
  }

  const changedSet = new Set(changedFiles);
  for (const f of required) {
    if (!changedSet.has(f)) inheritedFiles.push(f);
  }

  // Build strict candidate restricted to required manifest files only
  const exactMap = Object.fromEntries(required.map((f) => [f, assembled[f]]));
  const candidate = createCandidateRevision({
    projectId,
    taskId,
    revision,
    role: 'tested',
    parentCandidateId,
    parentSourceFingerprint,
    requirementsFingerprint,
    planFingerprint,
    fileContents: exactMap,
    verificationStatus: 'ASSEMBLED'
  });

  return {
    ok: true,
    candidate,
    manifest: buildCompleteCandidateManifest({
      candidate,
      requiredFiles: required,
      changedFiles: changedFiles.sort(),
      inheritedFiles: inheritedFiles.sort()
    }),
    files: exactMap
  };
}

export function buildCompleteCandidateManifest({ candidate, requiredFiles, changedFiles = [], inheritedFiles = [] }) {
  return {
    candidateId: candidate.candidateId,
    sourceFingerprint: candidate.sourceFingerprint,
    requiredFileCount: requiredFiles.length,
    verifiedFileCount: Object.keys(candidate.fileHashes).length,
    changedFileCount: changedFiles.length,
    inheritedFileCount: inheritedFiles.length,
    requiredFiles: [...requiredFiles],
    changedFiles: [...changedFiles],
    inheritedFiles: [...inheritedFiles],
    fileHashes: { ...candidate.fileHashes }
  };
}

/**
 * Mandatory preflight gate for AutoReviewDispatcher and manual review recovery.
 * Blocks premature Codex review dispatch unless the COMPLETE candidate manifest,
 * sandbox receipt, browser evidence, integrity signature, and budget all pass.
 */
export function validateHybridReviewReadiness({
  candidate,
  requiredFiles = [],
  promotedHashes = {},
  sandboxEvidence = null,
  browserEvidence = null,
  boundarySummary = null,
  requireBrowserEvidence = true,
  codexUsed = 0,
  codexLimit = 3,
  reviewInProgress = false
} = {}) {
  if (reviewInProgress) {
    return { ok: false, code: 'REVIEW_ALREADY_RUNNING', reason: 'An independent review is already running for this candidate.' };
  }
  if (!candidate || !candidate.candidateId || !candidate.sourceFingerprint) {
    return { ok: false, code: 'INCOMPLETE_CANDIDATE_MANIFEST', reason: 'Missing complete candidate identity.' };
  }
  for (const f of requiredFiles) {
    if (!candidate.fileHashes?.[f]) {
      return { ok: false, code: 'MISSING_REQUIRED_FILE', reason: `Candidate missing required file: ${f}` };
    }
    const pHash = promotedHashes?.[f];
    if (!pHash || pHash.toLowerCase() !== candidate.fileHashes[f].toLowerCase()) {
      return {
        ok: false,
        code: 'INCOMPLETE_CANDIDATE_MANIFEST',
        reason: `Authoritative receipt does not promote and hash-verify required file: ${f}`
      };
    }
  }
  if (!sandboxEvidence || sandboxEvidence.enforcementLevel !== 'OS_SANDBOX_ENFORCED' || sandboxEvidence.failed > 0 || (sandboxEvidence.passedCount || 0) <= 0) {
    return { ok: false, code: 'SANDBOX_EVIDENCE_INCOMPLETE', reason: 'Complete Windows AppContainer sandbox receipt is missing or failed.' };
  }
  if (requireBrowserEvidence) {
    if (!browserEvidence) {
      return { ok: false, code: 'BROWSER_EVIDENCE_MISSING', reason: 'Authoritative browser verification evidence is missing.' };
    }
    if (browserEvidence.candidateId !== candidate.candidateId || browserEvidence.sourceFingerprint !== candidate.sourceFingerprint) {
      return { ok: false, code: 'BROWSER_EVIDENCE_MISMATCH', reason: 'Browser evidence does not match the complete candidate identity.' };
    }
    if (!browserEvidence.integrity || browserEvidence.integrity.authority !== 'devbridge-trusted-backend') {
      return { ok: false, code: 'INVALID_EVIDENCE_SIGNATURE', reason: 'Browser evidence lacks backend-owned integrity signature.' };
    }
    if (browserEvidence.status !== 'PASSED' || Number(browserEvidence.failed || 0) > 0) {
      return { ok: false, code: 'BROWSER_EVIDENCE_MISMATCH', reason: 'Browser verification did not pass.' };
    }
  }
  if (boundarySummary && boundarySummary.status === 'FAILED') {
    return {
      ok: false,
      code: 'BOUNDARY_TESTS_FAILED',
      reason: boundarySummary.reason || 'Mandatory boundary-value tests failed or are incomplete.'
    };
  }
  if (codexUsed >= codexLimit) {
    return { ok: false, code: 'REVIEW_BUDGET_EXHAUSTED', reason: `Codex review budget exhausted (${codexUsed}/${codexLimit}).` };
  }
  return { ok: true, code: 'REVIEW_PREFLIGHT_PASSED', reason: 'Complete candidate manifest and authoritative evidence verified.' };
}
