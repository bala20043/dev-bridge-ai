/**
 * Phase 4I.3.1 — Mode 1 Canonical Source Fingerprints & Mandatory Review Preflight.
 *
 * Separates:
 * - baselineFingerprint (pre-promotion workspace)
 * - applicationFingerprint (promoted deliverable files)
 * - verificationWorkspaceFingerprint (application + trusted test harness)
 * - trustedTestSuiteFingerprint (trusted independent test assets only)
 *
 * Prevents ANY review request from being dispatched when fingerprints, promoted
 * file hashes, or required verification evidence do not agree.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

/**
 * Computes a deterministic, case-collision-safe SHA-256 fingerprint across an
 * explicit list of relative file paths inside `rootDir`.
 */
export function computeCanonicalFingerprint(rootDir, relativePaths, { algorithmVersion = 'm1-sha256-v1' } = {}) {
  const seenLower = new Set();
  const normalized = [];
  for (const raw of relativePaths || []) {
    const norm = String(raw).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm || norm.includes('..') || /^[a-zA-Z]:/.test(norm)) {
      throw Object.assign(new Error('INVALID_FINGERPRINT_PATH'), { code: 'INVALID_FINGERPRINT_PATH', path: raw });
    }
    const lower = norm.toLowerCase();
    if (seenLower.has(lower)) {
      throw Object.assign(new Error('DUPLICATE_OR_CASE_COLLISION_PATH'), { code: 'DUPLICATE_OR_CASE_COLLISION_PATH', path: norm });
    }
    seenLower.add(lower);
    normalized.push(norm);
  }
  normalized.sort();

  const fileHashes = {};
  const parts = [`ALG=${algorithmVersion}`];
  for (const rel of normalized) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) {
      throw Object.assign(new Error('FINGERPRINT_FILE_MISSING'), { code: 'FINGERPRINT_FILE_MISSING', path: rel });
    }
    const h = sha(fs.readFileSync(abs));
    fileHashes[rel] = h;
    parts.push(`${rel}:${h}`);
  }
  return {
    algorithmVersion,
    fingerprint: sha(parts.join('\n')),
    fileHashes,
    files: normalized
  };
}

/**
 * Mandatory Mode 1 review preflight executed BEFORE any Codex review request is
 * reserved or dispatched. Guarantees 0 AI calls on any mismatch or missing evidence.
 */
export function validateMode1ReviewReadiness({
  candidateRevision = 1,
  taskSourceFingerprint = null,
  checkSourceFingerprint = null,
  verifiedExecutionFingerprint = null,
  applicationFingerprint = null,
  promotedHashes = {},
  diskHashes = {},
  requiredFiles = [],
  requireFullStackLayers = false,
  verificationLayers = {},
  reviewAlreadyRunning = false,
  remainingReviewBudget = 1
} = {}) {
  if (reviewAlreadyRunning) {
    return { ok: false, code: 'REVIEW_ALREADY_RUNNING', reason: 'A review is already in flight for this candidate.' };
  }
  if (!(remainingReviewBudget >= 1)) {
    return { ok: false, code: 'REVIEW_BUDGET_EXHAUSTED', reason: 'No reserved review request capacity remains.' };
  }
  if (!Array.isArray(requiredFiles) || requiredFiles.length === 0) {
    return { ok: false, code: 'INCOMPLETE_CANDIDATE_MANIFEST', reason: 'No required files supplied.' };
  }

  // Verify every required file has matching promoted and disk SHA-256 hashes
  for (const rel of requiredFiles) {
    const norm = String(rel).replace(/\\/g, '/');
    const pHash = promotedHashes[norm];
    const dHash = diskHashes[norm];
    if (!pHash || !dHash) {
      return { ok: false, code: 'INCOMPLETE_CANDIDATE_MANIFEST', reason: `Missing hash for ${norm}.` };
    }
    if (String(pHash).toLowerCase() !== String(dHash).toLowerCase()) {
      return { ok: false, code: 'PROMOTED_FILE_HASH_MISMATCH', reason: `Hash mismatch for ${norm}.` };
    }
  }

  // Verify canonical application fingerprint parity across task, check, and verifiedExecution
  const ref = applicationFingerprint || taskSourceFingerprint;
  if (!ref) {
    return { ok: false, code: 'SOURCE_FINGERPRINT_MISMATCH', reason: 'Missing canonical application fingerprint.' };
  }
  if (taskSourceFingerprint && taskSourceFingerprint !== ref) {
    return { ok: false, code: 'TASK_SOURCE_FINGERPRINT_MISMATCH', reason: 'task.sourceFingerprint differs from candidate applicationFingerprint.' };
  }
  if (checkSourceFingerprint && checkSourceFingerprint !== ref) {
    return { ok: false, code: 'CHECK_SOURCE_FINGERPRINT_MISMATCH', reason: 'check.sourceFingerprint differs from candidate applicationFingerprint.' };
  }
  if (verifiedExecutionFingerprint && verifiedExecutionFingerprint !== ref) {
    return { ok: false, code: 'VERIFIED_EXECUTION_FINGERPRINT_MISMATCH', reason: 'verifiedExecution.sourceFingerprint differs from candidate applicationFingerprint.' };
  }

  if (requireFullStackLayers) {
    const mandatory = ['backendUnit', 'database', 'apiIntegration', 'authentication', 'browser', 'backendIsolation'];
    for (const key of mandatory) {
      const st = verificationLayers?.[key]?.status;
      if (st !== 'PASS') {
        const codeMap = {
          backendUnit: 'BACKEND_EVIDENCE_MISSING',
          apiIntegration: 'BACKEND_EVIDENCE_MISSING',
          database: 'DATABASE_EVIDENCE_MISSING',
          authentication: 'AUTH_EVIDENCE_MISSING',
          browser: 'BROWSER_EVIDENCE_MISSING',
          backendIsolation: 'BACKEND_EVIDENCE_MISSING'
        };
        return { ok: false, code: codeMap[key] || 'STALE_VERIFICATION_EVIDENCE', reason: `Layer ${key} status is ${st || 'MISSING'}.` };
      }
    }
  }

  return {
    ok: true,
    code: 'REVIEW_PREFLIGHT_PASSED',
    candidateRevision,
    applicationFingerprint: ref
  };
}
