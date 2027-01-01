/**
 * Phase 4I.3.6A.4 — Automatic Production Backend Verification Specification Builder (R03).
 *
 * Constructs a strict, deterministic, canonically fingerprinted, data-only verification
 * spec from approved architecture, manifest, and candidate identity.
 * - Never guesses auth/RBAC from filenames.
 * - Never defaults candidateRevision silently to 1.
 * - Rejects empty apiChecks, missing auth credentials, missing RBAC roles, and
 *   mismatched fingerprints against trusted independent context.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { compileVerificationContractFromPlan } from './fullstack-application-contract.mjs';

export function canonicalize(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalize(value[k]);
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function canonicalSha(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

const SUPPORTED_WORKER_EXTENSIONS = new Set(['.cjs', '.js']);

/**
 * Resolves the approved backend worker entry point inside the manifest.
 * Never guesses by picking an arbitrary JS file.
 */
export function resolveBackendWorker(manifest, architecture = {}) {
  const files = (manifest?.files || []).map((f) => String(f.relativePath).replace(/\\/g, '/'));
  const explicit = architecture?.backendEntry ? String(architecture.backendEntry).replace(/\\/g, '/') : null;
  if (explicit && files.includes(explicit)) {
    const ext = path.posix.extname(explicit).toLowerCase();
    if (!SUPPORTED_WORKER_EXTENSIONS.has(ext)) {
      return { ok: false, code: 'UNSUPPORTED_WORKER_EXTENSION', path: explicit };
    }
    return { ok: true, path: explicit };
  }
  const candidates = files.filter((f) => /^backend\/worker\.(?:cjs|js)$/i.test(f));
  if (candidates.length === 1) {
    return { ok: true, path: candidates[0] };
  }
  if (candidates.length > 1) {
    return { ok: false, code: 'BACKEND_ENTRYPOINT_AMBIGUOUS', candidates };
  }
  const unsupported = files.filter((f) => /^backend\/worker\.[^/]+$/i.test(f));
  if (unsupported.length > 0) {
    return { ok: false, code: 'UNSUPPORTED_WORKER_EXTENSION', path: unsupported[0] };
  }
  return { ok: false, code: 'BACKEND_ENTRYPOINT_MISSING' };
}

/**
 * Computes the canonical verificationSpecFingerprint excluding the fingerprint field itself.
 */
export function computeVerificationSpecFingerprint(spec) {
  const { verificationSpecFingerprint: _omit, ...rest } = spec || {};
  return canonicalSha(rest);
}

/**
 * Builds the deterministic, candidate-bound verification specification automatically
 * from approved architecture + manifest + trusted applicationContract.
 * R03: candidateRevision MUST be an explicit positive integer (never silently defaulted).
 */
export function buildBackendVerificationSpec({
  projectId,
  candidateId,
  candidateRevision,
  architecture,
  manifest,
  applicationContract = null,
  applicationFingerprint = null,
  trustedTestSuiteFingerprint = null,
  contract = {}
} = {}) {
  if (!architecture || typeof architecture !== 'object') {
    return { ok: false, code: 'BACKEND_CONTRACT_MISSING', reason: 'Approved architecture is required.' };
  }
  if (!projectId || !candidateId || !Number.isInteger(candidateRevision) || candidateRevision < 1) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISSING', reason: 'Explicit projectId, candidateId, and integer candidateRevision >= 1 are required.' };
  }

  let effectiveContract = contract && Object.keys(contract).length > 0 ? contract : {};
  let contractFingerprint = null;
  if (applicationContract) {
    const compiled = compileVerificationContractFromPlan(applicationContract, architecture);
    if (!compiled.ok) return compiled;
    contractFingerprint = compiled.contractFingerprint;
    effectiveContract = {
      dbProbe: effectiveContract.dbProbe || compiled.contract.dbProbe,
      apiChecks: Array.isArray(effectiveContract.apiChecks) && effectiveContract.apiChecks.length > 0
        ? effectiveContract.apiChecks
        : compiled.contract.apiChecks,
      authChecks: effectiveContract.authChecks || compiled.contract.authChecks,
      rbacChecks: Array.isArray(effectiveContract.rbacChecks) && effectiveContract.rbacChecks.length > 0
        ? effectiveContract.rbacChecks
        : compiled.contract.rbacChecks
    };
  }

  const files = (manifest?.files || []).map((f) => String(f.relativePath).replace(/\\/g, '/'));
  const testFiles = [...new Set(files.filter((f) => /^test\/[A-Za-z0-9_.-]+\.test\.cjs$/i.test(f)))].sort();
  const schemaFiles = [...new Set(files.filter((f) => f.endsWith('.sql')))].sort();

  const backendRequired = Boolean(architecture.backendRequired);
  const databaseRequired = Boolean(architecture.databaseRequired);
  const authenticationRequired = Boolean(architecture.authenticationRequired);
  const authorizationRequired = Boolean(architecture.authorizationRequired);

  const worker = backendRequired ? resolveBackendWorker(manifest, architecture) : { ok: true, path: null };
  const requiredLayers = [
    ...(backendRequired ? ['backendUnit', 'apiIntegration'] : []),
    ...(databaseRequired ? ['database', 'restartPersistence'] : []),
    ...(authenticationRequired ? ['authentication'] : []),
    ...(authorizationRequired ? ['authorization'] : [])
  ];

  const manifestFp = manifest?.manifestFingerprint || canonicalSha(files.slice().sort());
  const archFp = canonicalSha({
    classification: architecture.architectureClassification || null,
    backendRequired,
    databaseRequired,
    authenticationRequired,
    authorizationRequired,
    frontendRequired: Boolean(architecture.frontendRequired),
    roles: Array.isArray(architecture.roles) ? architecture.roles.slice().sort() : []
  });

  const spec = {
    schemaVersion: 1,
    projectId,
    candidateId,
    candidateRevision,
    backendRequired,
    databaseRequired,
    authenticationRequired,
    authorizationRequired,
    workerScriptPath: worker.ok ? worker.path : null,
    workerResolutionError: worker.ok ? null : worker.code,
    architectureFingerprint: archFp,
    manifestFingerprint: manifestFp,
    applicationContractFingerprint: contractFingerprint,
    ...(applicationFingerprint ? { applicationFingerprint } : {}),
    ...(trustedTestSuiteFingerprint ? { trustedTestSuiteFingerprint } : {}),
    approvedRoles: Array.isArray(architecture.roles) ? architecture.roles.slice().sort() : [],
    testFiles,
    schemaFiles,
    dbProbe: effectiveContract.dbProbe || null,
    apiChecks: Array.isArray(effectiveContract.apiChecks) ? effectiveContract.apiChecks : [],
    authChecks: effectiveContract.authChecks || null,
    rbacChecks: Array.isArray(effectiveContract.rbacChecks) ? effectiveContract.rbacChecks : null,
    requiredLayers
  };
  spec.verificationSpecFingerprint = computeVerificationSpecFingerprint(spec);
  return { ok: true, spec };
}

/**
 * R03: Independently validates a data-only verification spec BEFORE execution.
 * Never self-compares caller fingerprints; verifies against trustedContext when supplied.
 */
export function validateBackendVerificationSpec(spec, trustedContext = null) {
  if (!spec || typeof spec !== 'object' || spec.schemaVersion !== 1) {
    return { ok: false, code: 'VERIFICATION_SPEC_INVALID', reason: 'Invalid schemaVersion.' };
  }
  if (!spec.projectId || !spec.candidateId || !Number.isInteger(spec.candidateRevision) || spec.candidateRevision < 1) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISSING', reason: 'Missing candidate identity or revision.' };
  }

  // Verify verificationSpecFingerprint integrity (never trust arbitrary string)
  if (spec.verificationSpecFingerprint) {
    const recomputed = computeVerificationSpecFingerprint(spec);
    if (recomputed !== spec.verificationSpecFingerprint) {
      return { ok: false, code: 'VERIFICATION_SPEC_FINGERPRINT_MISMATCH', reason: 'Verification spec fingerprint does not match canonical spec content.' };
    }
  } else {
    return { ok: false, code: 'VERIFICATION_SPEC_FINGERPRINT_MISMATCH', reason: 'verificationSpecFingerprint is required.' };
  }

  // Independent trusted context binding checks (F02: never skip missing required fingerprints at execution stage)
  if (trustedContext && typeof trustedContext === 'object') {
    const isExecStage = trustedContext.stage === 'execution';
    if (trustedContext.projectId && spec.projectId !== trustedContext.projectId) {
      return { ok: false, code: 'PROJECT_IDENTITY_MISMATCH', reason: `Expected projectId ${trustedContext.projectId}, got ${spec.projectId}.` };
    }
    if (trustedContext.candidateId && spec.candidateId !== trustedContext.candidateId) {
      return { ok: false, code: 'STALE_VERIFICATION_EVIDENCE', reason: `Expected candidateId ${trustedContext.candidateId}, got ${spec.candidateId}.` };
    }
    if (Number.isInteger(trustedContext.candidateRevision) && spec.candidateRevision !== trustedContext.candidateRevision) {
      return { ok: false, code: 'CANDIDATE_REVISION_MISMATCH', reason: `Expected revision ${trustedContext.candidateRevision}, got ${spec.candidateRevision}.` };
    }
    if (isExecStage) {
      if (!spec.applicationContractFingerprint && spec.backendRequired) {
        return { ok: false, code: 'REQUIRED_FINGERPRINT_MISSING', reason: 'applicationContractFingerprint is required at execution stage.' };
      }
      if (!spec.manifestFingerprint) {
        return { ok: false, code: 'REQUIRED_FINGERPRINT_MISSING', reason: 'manifestFingerprint is required at execution stage.' };
      }
      if (!spec.architectureFingerprint) {
        return { ok: false, code: 'REQUIRED_FINGERPRINT_MISSING', reason: 'architectureFingerprint is required at execution stage.' };
      }
      if (!spec.applicationFingerprint) {
        return { ok: false, code: 'REQUIRED_FINGERPRINT_MISSING', reason: 'applicationFingerprint is required at execution stage.' };
      }
      if (!spec.trustedTestSuiteFingerprint) {
        return { ok: false, code: 'REQUIRED_FINGERPRINT_MISSING', reason: 'trustedTestSuiteFingerprint is required at execution stage.' };
      }
    }
    if (trustedContext.applicationContractFingerprint && spec.applicationContractFingerprint !== trustedContext.applicationContractFingerprint) {
      return { ok: false, code: 'CONTRACT_FINGERPRINT_MISMATCH', reason: 'applicationContractFingerprint mismatch.' };
    }
    if (trustedContext.manifestFingerprint && spec.manifestFingerprint !== trustedContext.manifestFingerprint) {
      return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: 'manifestFingerprint mismatch.' };
    }
    if (trustedContext.architectureFingerprint && spec.architectureFingerprint !== trustedContext.architectureFingerprint) {
      return { ok: false, code: 'ARCHITECTURE_FINGERPRINT_MISMATCH', reason: 'architectureFingerprint mismatch.' };
    }
    if (trustedContext.applicationFingerprint && spec.applicationFingerprint && spec.applicationFingerprint !== trustedContext.applicationFingerprint) {
      return { ok: false, code: 'APPLICATION_FINGERPRINT_MISMATCH', reason: 'applicationFingerprint mismatch.' };
    }
    if (trustedContext.trustedTestSuiteFingerprint && spec.trustedTestSuiteFingerprint && spec.trustedTestSuiteFingerprint !== trustedContext.trustedTestSuiteFingerprint) {
      return { ok: false, code: 'TEST_FINGERPRINT_MISMATCH', reason: 'trustedTestSuiteFingerprint mismatch.' };
    }
  }

  if (spec.backendRequired && !spec.workerScriptPath) {
    return { ok: false, code: spec.workerResolutionError || 'BACKEND_ENTRYPOINT_MISSING' };
  }
  if (spec.backendRequired && (!Array.isArray(spec.apiChecks) || spec.apiChecks.length === 0)) {
    return { ok: false, code: 'API_VERIFICATION_PLAN_EMPTY', reason: 'Backend-required verification spec must declare at least one API check.' };
  }
  if (spec.databaseRequired && (!Array.isArray(spec.schemaFiles) || spec.schemaFiles.length === 0)) {
    return { ok: false, code: 'REQUIRED_DATABASE_IMPLEMENTATION_MISSING' };
  }
  if (spec.databaseRequired && !spec.dbProbe) {
    return { ok: false, code: 'DATABASE_CONTRACT_MISSING' };
  }
  if (spec.authenticationRequired) {
    if (!spec.authChecks || typeof spec.authChecks !== 'object' || !spec.authChecks.loginPath || !spec.authChecks.logoutPath) {
      return { ok: false, code: 'AUTH_CONTRACT_MISSING' };
    }
    const logins = spec.authChecks.logins;
    if (!logins || typeof logins !== 'object' || Object.keys(logins).length === 0) {
      return { ok: false, code: 'AUTH_VERIFICATION_CREDENTIALS_MISSING', reason: 'Authentication verification requires at least one synthetic login identity.' };
    }
  }
  if (spec.authorizationRequired) {
    if (!Array.isArray(spec.rbacChecks) || spec.rbacChecks.length === 0) {
      return { ok: false, code: 'RBAC_CONTRACT_MISSING' };
    }
    const approvedRoles = Array.isArray(spec.approvedRoles) && spec.approvedRoles.length > 0
      ? spec.approvedRoles
      : (Array.isArray(trustedContext?.architecture?.roles) ? trustedContext.architecture.roles : []);
    if (approvedRoles.length > 0) {
      const coveredRoles = new Set(spec.rbacChecks.map((r) => r.role).filter(Boolean));
      const missingRoles = approvedRoles.filter((role) => !coveredRoles.has(role));
      if (missingRoles.length > 0) {
        return { ok: false, code: 'RBAC_ROLE_COVERAGE_MISSING', reason: `RBAC checks missing approved roles: ${missingRoles.join(', ')}` };
      }
    }
  }
  return { ok: true };
}
