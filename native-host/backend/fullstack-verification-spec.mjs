/**
 * Phase 4I.3.6A.1 — Automatic Production Backend Verification Specification Builder (A01/A03/A06).
 *
 * Constructs a strict, deterministic, data-only verification spec from the
 * approved architecture, manifest, and candidate identity.
 * - Never guesses auth/RBAC from filenames.
 * - Enforces approved CommonJS worker format (`backend/worker.cjs`).
 * - Rejects missing, ambiguous, or out-of-manifest backend entry points.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { compileVerificationContractFromPlan } from './fullstack-application-contract.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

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
 * Builds the deterministic, candidate-bound verification specification automatically
 * from approved architecture + manifest + optional trusted contract overrides.
 */
export function buildBackendVerificationSpec({
  projectId,
  candidateId,
  candidateRevision = 1,
  architecture,
  manifest,
  applicationContract = null,
  contract = {}
} = {}) {
  if (!architecture || typeof architecture !== 'object') {
    return { ok: false, code: 'BACKEND_CONTRACT_MISSING', reason: 'Approved architecture is required.' };
  }
  if (!projectId || !candidateId) {
    return { ok: false, code: 'VERIFICATION_SPEC_INVALID', reason: 'projectId and candidateId are required.' };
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

  const spec = {
    schemaVersion: 1,
    projectId,
    candidateId,
    candidateRevision: Number(candidateRevision) || 1,
    backendRequired,
    databaseRequired,
    authenticationRequired,
    authorizationRequired,
    workerScriptPath: worker.ok ? worker.path : null,
    workerResolutionError: worker.ok ? null : worker.code,
    applicationContractFingerprint: contractFingerprint,
    testFiles,
    schemaFiles,
    dbProbe: effectiveContract.dbProbe || null,
    apiChecks: Array.isArray(effectiveContract.apiChecks) ? effectiveContract.apiChecks : [],
    authChecks: effectiveContract.authChecks || null,
    rbacChecks: Array.isArray(effectiveContract.rbacChecks) ? effectiveContract.rbacChecks : null,
    requiredLayers
  };
  spec.verificationSpecFingerprint = sha(JSON.stringify(spec));
  return { ok: true, spec };
}

/**
 * Validates a data-only verification spec before executing backend checks.
 */
export function validateBackendVerificationSpec(spec) {
  if (!spec || typeof spec !== 'object' || spec.schemaVersion !== 1) {
    return { ok: false, code: 'VERIFICATION_SPEC_INVALID', reason: 'Invalid schemaVersion.' };
  }
  if (!spec.projectId || !spec.candidateId || !Number.isInteger(spec.candidateRevision) || spec.candidateRevision < 1) {
    return { ok: false, code: 'VERIFICATION_SPEC_INVALID', reason: 'Missing candidate identity or revision.' };
  }
  if (spec.backendRequired && !spec.workerScriptPath) {
    return { ok: false, code: spec.workerResolutionError || 'BACKEND_ENTRYPOINT_MISSING' };
  }
  if (spec.databaseRequired && (!Array.isArray(spec.schemaFiles) || spec.schemaFiles.length === 0)) {
    return { ok: false, code: 'REQUIRED_DATABASE_IMPLEMENTATION_MISSING' };
  }
  if (spec.databaseRequired && !spec.dbProbe) {
    return { ok: false, code: 'DATABASE_CONTRACT_MISSING' };
  }
  if (spec.authenticationRequired && !spec.authChecks) {
    return { ok: false, code: 'AUTH_CONTRACT_MISSING' };
  }
  if (spec.authorizationRequired && (!Array.isArray(spec.rbacChecks) || spec.rbacChecks.length === 0)) {
    return { ok: false, code: 'RBAC_CONTRACT_MISSING' };
  }
  return { ok: true };
}
