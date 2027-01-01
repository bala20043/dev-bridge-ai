import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateProposalPath } from './gateway-client.mjs';

export const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

export const REVISION_ROLES = Object.freeze([
  'baseline',
  'generated',
  'corrected',
  'tested',
  'reviewed',
  'delivered'
]);

/**
 * Normalizes and validates a set of relative paths, rejecting duplicates and
 * case-insensitive collisions (critical on Windows filesystems).
 */
export function normalizeCanonicalPaths(rawPaths) {
  const seenExact = new Set();
  const seenLower = new Set();
  const normalized = [];
  for (const raw of Array.isArray(rawPaths) ? rawPaths : []) {
    const check = validateProposalPath(raw);
    if (!check.ok) {
      throw Object.assign(new Error(check.code || 'INVALID_PATH'), {
        code: check.code || 'INVALID_PATH',
        detail: check.reason
      });
    }
    const p = check.path;
    const lower = p.toLowerCase();
    if (seenExact.has(p)) {
      throw Object.assign(new Error('DUPLICATE_CANDIDATE_PATH'), {
        code: 'DUPLICATE_CANDIDATE_PATH',
        detail: `Duplicate path in candidate manifest: ${p}`
      });
    }
    if (seenLower.has(lower)) {
      throw Object.assign(new Error('CASE_COLLISION_PATH'), {
        code: 'CASE_COLLISION_PATH',
        detail: `Case-insensitive path collision detected: ${p}`
      });
    }
    seenExact.add(p);
    seenLower.add(lower);
    normalized.push(p);
  }
  normalized.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return normalized;
}

/**
 * Builds a deterministic canonical source manifest and SHA-256 fingerprint from
 * exact file bytes (never includes timestamps or volatile metadata).
 */
export function buildCanonicalSourceManifest(fileContents) {
  if (!fileContents || typeof fileContents !== 'object' || Array.isArray(fileContents)) {
    throw Object.assign(new Error('INVALID_SOURCE_MAP'), { code: 'INVALID_SOURCE_MAP' });
  }
  const paths = normalizeCanonicalPaths(Object.keys(fileContents));
  const files = [];
  const hashes = {};
  for (const relPath of paths) {
    const raw = fileContents[relPath];
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
    const hash = sha256Hex(buf);
    hashes[relPath] = hash;
    files.push({
      path: relPath,
      bytes: buf.byteLength,
      sha256: hash
    });
  }
  const fingerprintInput = files.map((f) => `${f.path}\0${f.bytes}\0${f.sha256}`).join('\n');
  const sourceFingerprint = sha256Hex(fingerprintInput);
  return {
    canonicalOrder: paths,
    files,
    hashes,
    sourceFingerprint
  };
}

/**
 * Reads exact file bytes from a workspace directory for a validated list of relative paths.
 */
export function readWorkspaceSourceMap(workspaceDir, relativePaths) {
  const paths = normalizeCanonicalPaths(relativePaths);
  const map = {};
  for (const relPath of paths) {
    const full = path.join(workspaceDir, relPath);
    if (!fs.existsSync(full)) {
      throw Object.assign(new Error('CANDIDATE_FILE_MISSING'), {
        code: 'CANDIDATE_FILE_MISSING',
        detail: `Missing workspace file: ${relPath}`
      });
    }
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw Object.assign(new Error('INVALID_WORKSPACE_FILE'), {
        code: 'INVALID_WORKSPACE_FILE',
        detail: `Non-regular or symlinked file rejected: ${relPath}`
      });
    }
    map[relPath] = fs.readFileSync(full);
  }
  return map;
}

/**
 * Creates an immutable (deep-frozen) candidate revision record linking baseline,
 * generated, corrected, tested, reviewed, and delivered states explicitly.
 */
export function createCandidateRevision({
  projectId,
  taskId,
  revision,
  role = 'generated',
  parentCandidateId = null,
  parentSourceFingerprint = null,
  requirementsFingerprint = null,
  planFingerprint = null,
  fileContents,
  verificationStatus = 'UNVERIFIED',
  createdAt = new Date().toISOString()
}) {
  if (!projectId || typeof projectId !== 'string') {
    throw Object.assign(new Error('INVALID_PROJECT_ID'), { code: 'INVALID_PROJECT_ID' });
  }
  if (!taskId || typeof taskId !== 'string') {
    throw Object.assign(new Error('INVALID_TASK_ID'), { code: 'INVALID_TASK_ID' });
  }
  if (!Number.isInteger(revision) || revision < 0) {
    throw Object.assign(new Error('INVALID_REVISION_NUMBER'), { code: 'INVALID_REVISION_NUMBER' });
  }
  if (!REVISION_ROLES.includes(role)) {
    throw Object.assign(new Error('INVALID_REVISION_ROLE'), { code: 'INVALID_REVISION_ROLE' });
  }

  const manifest = buildCanonicalSourceManifest(fileContents);
  const candidateId = `cand-${projectId.slice(-8)}-r${revision}-${manifest.sourceFingerprint.slice(0, 12)}`;

  const record = {
    schemaVersion: 1,
    projectId,
    taskId,
    candidateId,
    revision,
    role,
    parentCandidateId,
    parentSourceFingerprint,
    requirementsFingerprint,
    planFingerprint,
    sourceManifest: manifest.files,
    fileHashes: Object.freeze({ ...manifest.hashes }),
    sourceFingerprint: manifest.sourceFingerprint,
    verificationStatus,
    createdAt
  };
  return Object.freeze(record);
}

/**
 * Verifies that a workspace directory or file map still matches an expected candidate revision
 * byte-for-byte. Rejects any modification, missing file, or hash mismatch.
 */
export function verifyCandidateIntegrity(candidate, fileContentsOrWorkspace) {
  if (!candidate || typeof candidate !== 'object' || !candidate.sourceFingerprint || !candidate.fileHashes) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISSING', mismatches: ['Candidate revision identity is missing.'] };
  }
  let actualMap;
  try {
    const expectedPaths = Object.keys(candidate.fileHashes);
    actualMap = typeof fileContentsOrWorkspace === 'string'
      ? readWorkspaceSourceMap(fileContentsOrWorkspace, expectedPaths)
      : fileContentsOrWorkspace;
  } catch (err) {
    return {
      ok: false,
      code: err.code || 'CANDIDATE_READ_FAILED',
      mismatches: [err.detail || err.message]
    };
  }

  let actualManifest;
  try {
    actualManifest = buildCanonicalSourceManifest(actualMap);
  } catch (err) {
    return {
      ok: false,
      code: err.code || 'CANDIDATE_MANIFEST_FAILED',
      mismatches: [err.detail || err.message]
    };
  }

  const mismatches = [];
  const expectedKeys = Object.keys(candidate.fileHashes).sort();
  const actualKeys = actualManifest.canonicalOrder;
  for (const k of expectedKeys) {
    if (!(k in actualManifest.hashes)) {
      mismatches.push(`Missing file: ${k}`);
    } else if (actualManifest.hashes[k] !== candidate.fileHashes[k]) {
      mismatches.push(`Hash mismatch for ${k}: expected ${candidate.fileHashes[k].slice(0, 12)}, got ${actualManifest.hashes[k].slice(0, 12)}`);
    }
  }
  for (const k of actualKeys) {
    if (!(k in candidate.fileHashes)) {
      mismatches.push(`Unexpected extra file: ${k}`);
    }
  }
  if (mismatches.length === 0 && actualManifest.sourceFingerprint !== candidate.sourceFingerprint) {
    mismatches.push(`Aggregate source fingerprint mismatch: expected ${candidate.sourceFingerprint}, got ${actualManifest.sourceFingerprint}`);
  }
  return {
    ok: mismatches.length === 0,
    code: mismatches.length === 0 ? 'CANDIDATE_INTEGRITY_VERIFIED' : 'SOURCE_FINGERPRINT_MISMATCH',
    actualSourceFingerprint: actualManifest.sourceFingerprint,
    actualFileHashes: actualManifest.hashes,
    mismatches
  };
}

/**
 * Checks whether a verification evidence record is strictly bound to the current
 * project, task, candidate revision, and source fingerprint (zero stale reuse).
 */
export function isEvidenceValidForCandidate(evidence, candidate) {
  if (!evidence || typeof evidence !== 'object') {
    return { ok: false, code: 'EVIDENCE_MISSING', reason: 'Verification evidence record is missing.' };
  }
  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISSING', reason: 'Candidate identity is missing.' };
  }
  if (evidence.projectId !== candidate.projectId) {
    return { ok: false, code: 'WRONG_PROJECT_EVIDENCE', reason: `Evidence projectId (${evidence.projectId}) != candidate (${candidate.projectId}).` };
  }
  if (evidence.taskId !== candidate.taskId) {
    return { ok: false, code: 'WRONG_TASK_EVIDENCE', reason: `Evidence taskId (${evidence.taskId}) != candidate (${candidate.taskId}).` };
  }
  if (evidence.candidateId && evidence.candidateId !== candidate.candidateId) {
    return { ok: false, code: 'STALE_VERIFICATION', reason: `Evidence candidateId (${evidence.candidateId}) != current (${candidate.candidateId}).` };
  }
  if (evidence.sourceFingerprint !== candidate.sourceFingerprint) {
    return { ok: false, code: 'SOURCE_FINGERPRINT_MISMATCH', reason: `Evidence fingerprint (${String(evidence.sourceFingerprint).slice(0, 12)}) != candidate (${candidate.sourceFingerprint.slice(0, 12)}).` };
  }
  return { ok: true, code: 'EVIDENCE_BOUND_TO_CANDIDATE' };
}

/**
 * Transitions a verified candidate to the next lifecycle role (e.g. tested -> reviewed -> delivered)
 * while preserving the exact source fingerprint and explicit parent lineage.
 */
export function deriveRoleRevision(parentCandidate, nextRole, verificationStatus = parentCandidate.verificationStatus) {
  if (!REVISION_ROLES.includes(nextRole)) {
    throw Object.assign(new Error('INVALID_REVISION_ROLE'), { code: 'INVALID_REVISION_ROLE' });
  }
  const record = {
    ...parentCandidate,
    role: nextRole,
    parentCandidateId: parentCandidate.candidateId,
    parentSourceFingerprint: parentCandidate.sourceFingerprint,
    verificationStatus,
    transitionedAt: new Date().toISOString()
  };
  return Object.freeze(record);
}
