import crypto from 'node:crypto';
import { validateProposalPath } from './gateway-client.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

/**
 * Computes an immutable canonical candidate identity bound strictly to exact file bytes.
 * Timestamps and unrelated metadata are NEVER mixed into sourceFingerprint.
 */
export function computeCanonicalCandidate({
  projectId,
  taskId,
  revision = 1,
  parentRevision = null,
  baselineFingerprint = null,
  files = {},
  requirementsHash = null,
  planHash = null
}) {
  if (!projectId || !taskId) {
    throw Object.assign(new Error('INVALID_CANDIDATE_IDENTITY'), { code: 'INVALID_CANDIDATE_IDENTITY' });
  }
  const seenLower = new Set();
  const normalizedEntries = [];
  for (const [rawPath, content] of Object.entries(files)) {
    const check = validateProposalPath(rawPath);
    if (!check.ok) throw Object.assign(new Error(check.code), { code: check.code });
    const lower = check.path.toLowerCase();
    if (seenLower.has(lower)) {
      throw Object.assign(new Error('DUPLICATE_FILE_PATH'), { code: 'DUPLICATE_FILE_PATH' });
    }
    seenLower.add(lower);
    const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    normalizedEntries.push([check.path, sha(bytes), bytes.byteLength]);
  }
  normalizedEntries.sort((a, b) => a[0].localeCompare(b[0]));

  const fileHashes = {};
  const fileSizes = {};
  const manifestLines = [];
  for (const [relPath, hash, size] of normalizedEntries) {
    fileHashes[relPath] = hash;
    fileSizes[relPath] = size;
    manifestLines.push(`${relPath}:${hash}`);
  }
  const sourceFingerprint = sha(manifestLines.join('\n'));
  const candidateId = `cand_${sha(`${projectId}:${taskId}:${revision}:${sourceFingerprint}`).slice(0, 16)}`;

  return Object.freeze({
    projectId,
    taskId,
    candidateId,
    revision,
    parentRevision,
    baselineFingerprint,
    requirementsHash,
    planHash,
    sourceFingerprint,
    fileCount: normalizedEntries.length,
    fileHashes: Object.freeze(fileHashes),
    fileSizes: Object.freeze(fileSizes),
    createdAt: new Date().toISOString()
  });
}

/**
 * Constructs backend-owned authoritative browser verification evidence bound to exact candidateId & sourceFingerprint.
 */
export function buildAuthoritativeBrowserEvidence({
  projectId,
  taskId,
  candidateId,
  sourceFingerprint,
  runner = 'playwright',
  browser = 'chromium',
  passed = 0,
  failed = 0,
  skipped = 0,
  checks = [],
  viewports = {},
  consoleErrors = [],
  externalRequests = [],
  startedAt = new Date().toISOString(),
  completedAt = new Date().toISOString(),
  trustedRunnerOrigin = false
}) {
  const status = !trustedRunnerOrigin
    ? 'UNVERIFIED'
    : failed > 0
      ? 'FAILED'
      : passed > 0 && skipped === 0
        ? 'PASSED'
        : passed > 0
          ? 'PARTIAL'
          : 'UNVERIFIED';

  const core = {
    verificationType: 'browser',
    projectId,
    taskId,
    candidateId,
    sourceFingerprint,
    runner,
    browser,
    passed: Number(passed) || 0,
    failed: Number(failed) || 0,
    skipped: Number(skipped) || 0,
    checks: Array.isArray(checks) ? checks : [],
    viewports: viewports || {},
    consoleErrors: Array.isArray(consoleErrors) ? consoleErrors : [],
    externalRequests: Array.isArray(externalRequests) ? externalRequests : [],
    trustedRunnerOrigin: Boolean(trustedRunnerOrigin),
    startedAt,
    completedAt,
    status
  };
  const evidenceDigest = sha(JSON.stringify(core));
  return Object.freeze({ ...core, evidenceDigest });
}

/**
 * Verifies integrity digest and exact binding of browser evidence against a candidate.
 */
export function verifyBrowserEvidenceBinding(candidate, browserEvidence) {
  if (!browserEvidence || typeof browserEvidence !== 'object') {
    return { ok: false, code: 'BROWSER_EVIDENCE_MISSING' };
  }
  if (!browserEvidence.trustedRunnerOrigin) {
    return { ok: false, code: 'UNTRUSTED_EVIDENCE_ORIGIN' };
  }
  const { evidenceDigest, integrity: _integrity, ...core } = browserEvidence;
  if (!evidenceDigest || sha(JSON.stringify(core)) !== evidenceDigest) {
    return { ok: false, code: 'EVIDENCE_INTEGRITY_FAILED' };
  }
  if (browserEvidence.projectId !== candidate.projectId || browserEvidence.taskId !== candidate.taskId) {
    return { ok: false, code: 'WRONG_PROJECT_OR_TASK_EVIDENCE' };
  }
  if (browserEvidence.candidateId !== candidate.candidateId) {
    return { ok: false, code: 'STALE_VERIFICATION' };
  }
  if (browserEvidence.sourceFingerprint !== candidate.sourceFingerprint) {
    return { ok: false, code: 'SOURCE_FINGERPRINT_MISMATCH' };
  }
  if (browserEvidence.failed > 0 || browserEvidence.status !== 'PASSED') {
    return { ok: false, code: 'MANDATORY_CHECK_FAILED' };
  }
  return { ok: true };
}

/**
 * Builds a unified verification report combining static, cross-file, sandbox, and browser evidence.
 */
export function buildUnifiedVerificationReport({
  candidate,
  staticValidation = { ok: true },
  crossFileValidation = { ok: true, issues: [] },
  sandboxEvidence = null,
  browserEvidence = null,
  uiQualityReport = null,
  requireBrowserEvidence = true
}) {
  const sections = {};
  const issues = [];

  sections.staticValidation = staticValidation?.ok ? 'VERIFIED' : 'FAILED';
  if (!staticValidation?.ok) issues.push({ code: 'STATIC_VALIDATION_FAILED', detail: staticValidation?.reason || 'Static validation failed.' });

  sections.crossFileValidation = crossFileValidation?.ok ? 'VERIFIED' : 'FAILED';
  if (!crossFileValidation?.ok) issues.push({ code: 'CROSS_FILE_VALIDATION_FAILED', detail: (crossFileValidation?.issues || []).join(' ') });

  if (!sandboxEvidence) {
    sections.sandboxTesting = 'UNVERIFIED';
    issues.push({ code: 'SANDBOX_EVIDENCE_MISSING', detail: 'Missing Windows AppContainer evidence.' });
  } else if (sandboxEvidence.enforcementLevel !== 'OS_SANDBOX_ENFORCED') {
    sections.sandboxTesting = 'FAILED';
    issues.push({ code: 'SANDBOX_NOT_ENFORCED', detail: `Unexpected enforcement level: ${sandboxEvidence.enforcementLevel}` });
  } else if (sandboxEvidence.sourceFingerprint !== candidate.sourceFingerprint) {
    sections.sandboxTesting = 'FAILED';
    issues.push({ code: 'SOURCE_FINGERPRINT_MISMATCH', detail: 'Sandbox sourceFingerprint does not match candidate.' });
  } else if (sandboxEvidence.passed > 0 && sandboxEvidence.failed === 0) {
    sections.sandboxTesting = 'VERIFIED';
  } else {
    sections.sandboxTesting = 'FAILED';
    issues.push({ code: 'MANDATORY_CHECK_FAILED', detail: `Sandbox tests failed (${sandboxEvidence.passed} passed, ${sandboxEvidence.failed} failed).` });
  }

  if (requireBrowserEvidence) {
    const bCheck = verifyBrowserEvidenceBinding(candidate, browserEvidence);
    if (bCheck.ok) {
      sections.browserVerification = 'VERIFIED';
    } else {
      sections.browserVerification = bCheck.code === 'BROWSER_EVIDENCE_MISSING' ? 'UNVERIFIED' : 'FAILED';
      issues.push({ code: bCheck.code, detail: `Browser evidence rejected: ${bCheck.code}` });
    }
  } else {
    sections.browserVerification = 'NOT_APPLICABLE';
  }

  sections.uiQuality = uiQualityReport
    ? (uiQualityReport.mandatoryFailures.length === 0 ? 'VERIFIED' : 'FAILED')
    : 'UNVERIFIED';
  if (uiQualityReport && uiQualityReport.mandatoryFailures.length > 0) {
    issues.push({ code: 'UI_MANDATORY_FAILURE', detail: uiQualityReport.mandatoryFailures.map((f) => f.message).join(' ') });
  }

  const allOk =
    sections.staticValidation === 'VERIFIED' &&
    sections.crossFileValidation === 'VERIFIED' &&
    sections.sandboxTesting === 'VERIFIED' &&
    (sections.browserVerification === 'VERIFIED' || sections.browserVerification === 'NOT_APPLICABLE') &&
    (sections.uiQuality !== 'FAILED');

  return Object.freeze({
    candidateId: candidate.candidateId,
    projectId: candidate.projectId,
    taskId: candidate.taskId,
    sourceFingerprint: candidate.sourceFingerprint,
    fileHashes: candidate.fileHashes,
    sections,
    issues,
    status: allOk ? 'VERIFIED' : 'INCOMPLETE',
    generatedAt: new Date().toISOString()
  });
}

/**
 * Deterministic review preflight gate executed BEFORE consuming any live Codex review request.
 */
export function validateReviewPreflight({
  candidate,
  unifiedReport,
  savedPlan,
  mandatoryFiles = [],
  codexUsed = 0,
  codexLimit = 3,
  requireBrowserEvidence = true
}) {
  if (!candidate || !candidate.candidateId || !candidate.sourceFingerprint) {
    return { ok: false, code: 'REVIEW_PREFLIGHT_FAILED', reason: 'Missing canonical candidate identity.' };
  }
  if (!savedPlan) {
    return { ok: false, code: 'EVIDENCE_INCOMPLETE', reason: 'Saved Codex development plan is missing.' };
  }
  for (const f of mandatoryFiles) {
    if (!candidate.fileHashes[f]) {
      return { ok: false, code: 'EVIDENCE_INCOMPLETE', reason: `Mandatory file missing from candidate: ${f}` };
    }
  }
  if (!unifiedReport || unifiedReport.sourceFingerprint !== candidate.sourceFingerprint) {
    return { ok: false, code: 'SOURCE_FINGERPRINT_MISMATCH', reason: 'Unified verification report does not match candidate fingerprint.' };
  }
  if (unifiedReport.candidateId !== candidate.candidateId) {
    return { ok: false, code: 'STALE_VERIFICATION', reason: 'Verification report belongs to a different candidate revision.' };
  }
  if (unifiedReport.sections.sandboxTesting !== 'VERIFIED') {
    return { ok: false, code: 'MANDATORY_CHECK_FAILED', reason: 'Windows AppContainer testing is not verified.' };
  }
  if (requireBrowserEvidence && unifiedReport.sections.browserVerification !== 'VERIFIED') {
    const bIssue = unifiedReport.issues.find((i) => /BROWSER|EVIDENCE|STALE|FINGERPRINT|WRONG_PROJECT|UNTRUSTED/.test(i.code));
    return { ok: false, code: bIssue?.code || 'BROWSER_EVIDENCE_MISSING', reason: bIssue?.detail || 'Authoritative browser evidence is missing.' };
  }
  if (unifiedReport.status !== 'VERIFIED') {
    return { ok: false, code: 'REVIEW_PREFLIGHT_FAILED', reason: unifiedReport.issues.map((i) => i.code).join(', ') };
  }
  if (codexUsed >= codexLimit) {
    return { ok: false, code: 'READY_FOR_REVIEW_APPROVAL', reason: `All checks verified, but Codex review budget (${codexUsed}/${codexLimit}) is exhausted.` };
  }
  return { ok: true, code: 'PREFLIGHT_PASSED', reason: 'Candidate and authoritative evidence ready for Codex review.' };
}
