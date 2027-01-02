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
import fs from 'node:fs';
import path from 'node:path';
import { compileVerificationContractFromPlan } from './fullstack-application-contract.mjs';
import { computeManifestFingerprint } from './dynamic-project-manifest.mjs';

/**
 * P01: Always independently recomputes the authoritative manifest fingerprint.
 * Uses computeManifestFingerprint() from dynamic-project-manifest.mjs for v2 manifests
 * and NEVER trusts a caller-supplied manifest.manifestFingerprint string.
 */
export function computeAuthoritativeManifestFingerprint(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  if (manifest.manifestVersion === 2 || Array.isArray(manifest.entryPoints) || Array.isArray(manifest.tasks) || manifest.projectKind) {
    return computeManifestFingerprint(manifest);
  }
  const files = [...(manifest.files || [])]
    .map((f) => ({
      path: String(f?.relativePath || '').replace(/\\/g, '/'),
      type: f?.fileType || null,
      role: f?.role || f?.fileType || null,
      required: Boolean(f?.required),
      assignedTaskId: f?.assignedTaskId || null,
      requirementIds: [...(f?.requirementIds || [])].sort(),
      dependencies: [...(f?.dependencies || [])].sort()
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return canonicalSha({ files });
}

/**
 * P05: Trusted internal observer factory measuring genuine runtime operations.
 */
export function createVerificationOperationObserver() {
  const counters = {
    candidateRuntimeSetups: 0,
    applicationWorkerLaunches: 0,
    databaseInitializations: 0,
    candidateBrokerStarts: 0,
    apiOperations: 0,
    authenticationOperations: 0,
    authorizationOperations: 0,
    reviewDispatches: 0,
    deliveryAttempts: 0,
    aiTransportAttempts: 0,
    mockAiTransportCalls: 0,
    liveAiRequests: 0
  };
  const hooks = {
    onRuntimeSetup: () => { counters.candidateRuntimeSetups += 1; },
    onWorkerLaunch: () => { counters.applicationWorkerLaunches += 1; },
    onDatabaseInit: () => { counters.databaseInitializations += 1; },
    onBrokerStart: () => { counters.candidateBrokerStarts += 1; },
    onApiOperations: (n = 1) => { counters.apiOperations += Number(n) || 0; },
    onApiOperation: () => { counters.apiOperations += 1; },
    onAuthenticationOperations: (n = 1) => { counters.authenticationOperations += Number(n) || 0; },
    onAuthenticationOperation: () => { counters.authenticationOperations += 1; },
    onAuthorizationOperation: () => { counters.authorizationOperations += 1; },
    onReviewDispatch: () => { counters.reviewDispatches += 1; },
    onDeliveryAttempt: () => { counters.deliveryAttempts += 1; },
    onAiTransportAttempt: ({ isMock = false } = {}) => {
      counters.aiTransportAttempts += 1;
      if (isMock) counters.mockAiTransportCalls += 1;
      else counters.liveAiRequests += 1;
    }
  };
  return {
    counters,
    hooks,
    snapshot: () => ({ ...counters })
  };
}

const SUPPORTED_INDEPENDENT_ASSERTIONS = new Set([
  'statusEquals',
  'contentTypeEquals',
  'equals',
  'exists',
  'type',
  'contains',
  'arrayLength',
  'numericEquals',
  'numericWithinTolerance',
  'fieldEquals'
]);

/**
 * Phase 4I.3.6A.21B (A03) — Generic, backend-controlled independent behavioural test suite.
 * Never relies on metadata-only route counts. Derives deterministic executable checks
 * strictly from approved applicationContract & architecture metadata.
 * Fails closed with explicit codes when business semantics are missing or unsupported.
 */
export function resolveTrustedBackendTestSuite({
  projectId,
  architecture = {},
  applicationContract = null,
  manifest = null
} = {}) {
  if (!architecture?.backendRequired) {
    return { ok: true, required: false, trustedTestFilesMap: null, provenance: null, checkIds: [], coveredRequirementIds: [] };
  }
  const routes = Array.isArray(applicationContract?.api?.routes) ? applicationContract.api.routes : [];
  if (routes.length === 0) {
    return {
      ok: false,
      required: true,
      code: 'INDEPENDENT_BEHAVIOR_CONTRACT_MISSING',
      reason: 'No approved API routes available to derive independent behavioural verification.'
    };
  }

  const workerEntry = architecture?.backendEntry
    ? String(architecture.backendEntry).replace(/\\/g, '/')
    : (manifest ? (resolveBackendWorker(manifest, architecture).path || 'backend/worker.cjs') : 'backend/worker.cjs');

  const checks = [];
  const coveredRequirementIds = new Set();

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    if (!r || typeof r !== 'object' || !r.path || !r.method) continue;
    const method = String(r.method).toUpperCase();
    const routePath = String(r.path);
    const reqId = r.requirementId || r.requirementIds?.[0] || `ROUTE-${i + 1}`;
    const assertions = Array.isArray(r.assertions) ? r.assertions : [];

    // Reject unsupported assertion operators instead of silently skipping them
    for (const a of assertions) {
      if (!a || typeof a !== 'object' || !SUPPORTED_INDEPENDENT_ASSERTIONS.has(a.op)) {
        return {
          ok: false,
          required: true,
          code: 'INDEPENDENT_ASSERTION_UNSUPPORTED',
          reason: `Unsupported independent assertion operator: ${a?.op || 'UNKNOWN'}`
        };
      }
    }

    if (r.sampleBody !== undefined && assertions.length > 0) {
      checks.push({
        checkId: `IND-${i + 1}-SAMPLE`,
        requirementId: reqId,
        method,
        path: routePath,
        body: r.sampleBody,
        expectStatus: Number.isInteger(r.expectStatus) ? r.expectStatus : (method === 'POST' ? 201 : 200),
        assertions
      });
      coveredRequirementIds.add(reqId);
    } else if ((method === 'GET' || method === 'DELETE') && assertions.length > 0) {
      checks.push({
        checkId: `IND-${i + 1}-QUERY`,
        requirementId: reqId,
        method,
        path: routePath,
        body: null,
        expectStatus: Number.isInteger(r.expectStatus) ? r.expectStatus : 200,
        assertions
      });
      coveredRequirementIds.add(reqId);
    }

    if (r.invalidBody !== undefined) {
      checks.push({
        checkId: `IND-${i + 1}-INVALID`,
        requirementId: reqId,
        method,
        path: routePath,
        body: r.invalidBody,
        expectStatus: Number.isInteger(r.invalidExpectStatus) ? r.invalidExpectStatus : 400,
        assertions: []
      });
      coveredRequirementIds.add(reqId);
    }
  }

  // Auth / RBAC checks from approved contract
  if (architecture.authenticationRequired && applicationContract?.authentication?.protectedRoute) {
    checks.push({
      checkId: 'IND-AUTH-UNAUTH',
      requirementId: 'AUTH-UNAUTH',
      method: 'GET',
      path: String(applicationContract.authentication.protectedRoute),
      body: null,
      expectStatus: 401,
      assertions: []
    });
    coveredRequirementIds.add('AUTH-UNAUTH');
  }

  // Metadata-only contracts (no behavioural assertions, no invalidBody, no auth rule) MUST fail closed.
  if (checks.length === 0) {
    return {
      ok: false,
      required: true,
      code: 'INDEPENDENT_BEHAVIOR_CONTRACT_MISSING',
      reason: 'Approved contract contains route metadata only without verifiable business behaviour or assertions.'
    };
  }

  const probePayload = JSON.stringify({
    projectId: String(projectId || ''),
    workerEntry,
    checks
  });

  const testCode = [
    "const assert = require('node:assert/strict');",
    "const { execFileSync } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const os = require('node:os');",
    "const path = require('node:path');",
    "const test = require('node:test');",
    `const PROBE = ${probePayload};`,
    "function getAtPath(obj, dotPath) {",
    "  if (!dotPath) return obj;",
    "  return String(dotPath).split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj);",
    "}",
    "function runWorker(chk) {",
    "  const baseTmp = process.argv[2] || os.tmpdir();",
    "  const reqFile = path.join(baseTmp, 'ind-req-' + Math.random().toString(36).slice(2) + '.json');",
    "  const dataDir = fs.mkdtempSync(path.join(baseTmp, 'ind-data-'));",
    "  fs.writeFileSync(reqFile, JSON.stringify({ method: chk.method, path: chk.path, headers: {}, body: chk.body }), 'utf8');",
    "  try {",
    "    const workerPath = path.join(process.cwd(), PROBE.workerEntry);",
    "    const stdout = execFileSync(process.execPath, [workerPath, dataDir, reqFile], { encoding: 'utf8', timeout: 8000 });",
    "    const line = String(stdout).split(/\\r?\\n/).find((l) => l.startsWith('BROKER_RESPONSE='));",
    "    if (!line) throw new Error('MISSING_BROKER_RESPONSE');",
    "    return JSON.parse(line.slice('BROKER_RESPONSE='.length));",
    "  } finally {",
    "    try { fs.unlinkSync(reqFile); } catch {}",
    "    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}",
    "  }",
    "}",
    "function verifyAssertion(a, res) {",
    "  const val = getAtPath(res.body, a.path);",
    "  if (a.op === 'numericEquals') { assert.equal(typeof val, 'number'); assert.equal(val, a.value); }",
    "  else if (a.op === 'numericWithinTolerance') { assert.equal(typeof val, 'number'); assert.equal(Math.abs(val - a.value) <= (a.tolerance ?? 1e-6), true); }",
    "  else if (a.op === 'equals' || a.op === 'fieldEquals') { assert.deepEqual(val, a.value); }",
    "  else if (a.op === 'exists') { assert.notEqual(val, undefined); }",
    "  else if (a.op === 'type') { assert.equal(typeof val, a.value); }",
    "  else if (a.op === 'contains') { assert.equal(String(val).includes(String(a.value)), true); }",
    "  else if (a.op === 'arrayLength') { assert.equal(Array.isArray(val) && val.length === a.value, true); }",
    "  else if (a.op === 'statusEquals') { assert.equal(res.status, a.value); }",
    "  else { throw new Error('UNSUPPORTED_ASSERTION:' + a.op); }",
    "}",
    "for (const chk of PROBE.checks) {",
    "  test(`${chk.checkId}: ${chk.method} ${chk.path} (req=${chk.requirementId})`, () => {",
    "    const res = runWorker(chk);",
    "    assert.equal(res.status, chk.expectStatus, `Expected status ${chk.expectStatus}, got ${res.status}`);",
    "    for (const a of chk.assertions || []) verifyAssertion(a, res);",
    "  });",
    "}"
  ].join('\n');

  return {
    ok: true,
    required: true,
    trustedTestFilesMap: { 'trusted/independent-behavior.test.cjs': testCode },
    provenance: 'backend-behavioral-contract-suite',
    checkIds: checks.map((c) => c.checkId),
    coveredRequirementIds: [...coveredRequirementIds].sort(),
    checkCount: checks.length
  };
}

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

export function computeArchitectureFingerprint(architecture = {}) {
  return canonicalSha({
    classification: architecture?.architectureClassification || null,
    backendRequired: Boolean(architecture?.backendRequired),
    databaseRequired: Boolean(architecture?.databaseRequired),
    authenticationRequired: Boolean(architecture?.authenticationRequired),
    authorizationRequired: Boolean(architecture?.authorizationRequired),
    frontendRequired: Boolean(architecture?.frontendRequired),
    roles: Array.isArray(architecture?.roles) ? architecture.roles.slice().sort() : []
  });
}

export function computeRequirementsFingerprint(requirements = []) {
  const arr = Array.isArray(requirements) ? requirements : [];
  return canonicalSha(arr);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function hasUnsafePathSegments(rel) {
  if (!rel || path.isAbsolute(rel) || rel.includes('\0')) return true;
  const parts = rel.split('/');
  return parts.some((seg) => seg === '' || seg === '.' || seg === '..' || /^[A-Za-z]:/.test(seg));
}

function walkDirectoryFiles(rootDir, curDir = rootDir, out = []) {
  if (!fs.existsSync(curDir)) return out;
  for (const entry of fs.readdirSync(curDir)) {
    const full = path.join(curDir, entry);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      out.push({ full, rel: normalizeRelPath(path.relative(rootDir, full)), isSymlink: true });
      continue;
    }
    if (st.isDirectory()) {
      walkDirectoryFiles(rootDir, full, out);
    } else if (st.isFile()) {
      out.push({ full, rel: normalizeRelPath(path.relative(rootDir, full)), isSymlink: false });
    }
  }
  return out;
}

/**
 * Reads actual approved candidate file bytes from disk and checks:
 * - No symlinks/junctions
 * - No path escapes outside candidateDir
 * - No missing required files
 * - No unapproved extra files
 * - Actual disk SHA-256 matches expectedHashes (and caller filesMap if supplied)
 */
export function verifyCandidateDirectoryBytes({
  candidateDir,
  approvedFiles = [],
  expectedHashes = null,
  filesMap = null,
  allowExtraFiles = false
} = {}) {
  if (!candidateDir || !fs.existsSync(candidateDir)) {
    return { ok: false, code: 'MISSING_REQUIRED_FILE', reason: 'Candidate directory does not exist.' };
  }
  let realRoot;
  try {
    realRoot = fs.realpathSync.native(candidateDir);
  } catch {
    return { ok: false, code: 'MISSING_REQUIRED_FILE', reason: 'Candidate directory cannot be resolved.' };
  }

  const seenNorm = new Set();
  const approvedList = [];
  for (const raw of approvedFiles) {
    const rel = normalizeRelPath(raw);
    if (hasUnsafePathSegments(rel)) {
      return { ok: false, code: 'UNAPPROVED_FILE', reason: `Unsafe path in approvedFiles: ${rel}` };
    }
    const key = rel.toLowerCase();
    if (seenNorm.has(key)) {
      return { ok: false, code: 'UNAPPROVED_FILE', reason: `Duplicate normalized path: ${rel}` };
    }
    seenNorm.add(key);
    approvedList.push(rel);
  }

  const diskEntries = walkDirectoryFiles(realRoot);
  for (const entry of diskEntries) {
    if (entry.isSymlink) {
      return { ok: false, code: 'UNAPPROVED_FILE', reason: `Symlink/junction rejected: ${entry.rel}` };
    }
    if (!allowExtraFiles && !seenNorm.has(entry.rel.toLowerCase())) {
      return { ok: false, code: 'UNAPPROVED_FILE', reason: `Unapproved extra file in candidate workspace: ${entry.rel}` };
    }
  }

  const actualHashes = {};
  for (const rel of approvedList.slice().sort()) {
    const abs = path.join(realRoot, rel);
    if (!fs.existsSync(abs)) {
      return { ok: false, code: 'MISSING_REQUIRED_FILE', reason: `Missing required file: ${rel}` };
    }
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, code: 'UNAPPROVED_FILE', reason: `Expected regular file: ${rel}` };
    }
    const resolved = fs.realpathSync.native(abs);
    const relCheck = path.relative(realRoot, resolved);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return { ok: false, code: 'UNAPPROVED_FILE', reason: `File escapes candidate directory: ${rel}` };
    }
    const buf = fs.readFileSync(resolved);
    const h = sha256Buffer(buf);
    actualHashes[rel] = h;
    if (expectedHashes && typeof expectedHashes[rel] === 'string' && expectedHashes[rel] !== h) {
      return { ok: false, code: 'APPLICATION_FINGERPRINT_MISMATCH', reason: `Disk bytes changed for ${rel}` };
    }
    if (filesMap && Object.prototype.hasOwnProperty.call(filesMap, rel)) {
      const memHash = sha256Buffer(Buffer.from(String(filesMap[rel] ?? ''), 'utf8'));
      if (memHash !== h) {
        return { ok: false, code: 'APPLICATION_FINGERPRINT_MISMATCH', reason: `Caller filesMap disagrees with disk bytes for ${rel}` };
      }
    }
  }

  return { ok: true, actualHashes };
}

function hashFileMapCanonical(hashesObj) {
  const entries = Object.keys(hashesObj || {})
    .sort()
    .map((k) => `${k}:${hashesObj[k]}`);
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
}

/**
 * Independently constructs a trusted backend execution context from approved
 * backend-owned project state and actual candidate bytes on disk.
 * NEVER copies expected fingerprints from an incoming verificationSpec.
 */
export function buildTrustedBackendExecutionContext({
  projectId,
  candidateId,
  candidateRevision,
  approvedArchitecture,
  approvedApplicationContract = null,
  approvedManifest,
  approvedRequirements = [],
  candidateDir = null,
  filesMap = null,
  trustedTestFilesMap = null,
  trustedTestSuiteRequired = false,
  trustedTestProvenance = null,
  approvedWorkerEntryPoint = null,
  expectedVerificationSpecFingerprint = null
} = {}) {
  if (!projectId || !candidateId || !Number.isInteger(candidateRevision) || candidateRevision < 1) {
    throw Object.assign(new Error('CANDIDATE_IDENTITY_MISSING'), { code: 'CANDIDATE_IDENTITY_MISSING' });
  }
  if (!approvedArchitecture || typeof approvedArchitecture !== 'object') {
    throw Object.assign(new Error('TRUSTED_EXECUTION_CONTEXT_INVALID'), { code: 'TRUSTED_EXECUTION_CONTEXT_INVALID', reason: 'approvedArchitecture is required.' });
  }
  if (!approvedManifest || !Array.isArray(approvedManifest.files)) {
    throw Object.assign(new Error('TRUSTED_EXECUTION_CONTEXT_INVALID'), { code: 'TRUSTED_EXECUTION_CONTEXT_INVALID', reason: 'approvedManifest with files array is required.' });
  }

  const approvedAll = approvedManifest.files.map((f) => normalizeRelPath(f.relativePath)).sort();
  const approvedApplicationTestFiles = approvedAll.filter((f) => /^test\/[A-Za-z0-9_.-]+\.test\.cjs$/i.test(f));
  const approvedSourceFiles = approvedAll.filter((f) => !approvedApplicationTestFiles.includes(f));

  // Separate independently trusted tests from application-generated tests.
  const trustedTestsObj = trustedTestFilesMap && typeof trustedTestFilesMap === 'object' ? trustedTestFilesMap : {};
  const approvedTrustedTestFiles = Object.keys(trustedTestsObj).map(normalizeRelPath).sort();

  const sourceHashes = {};
  const appTestHashes = {};
  const trustedTestHashes = {};

  for (const rel of approvedAll) {
    let h = null;
    if (candidateDir && fs.existsSync(path.join(candidateDir, rel))) {
      const st = fs.lstatSync(path.join(candidateDir, rel));
      if (!st.isSymbolicLink() && st.isFile()) {
        h = sha256Buffer(fs.readFileSync(path.join(candidateDir, rel)));
      }
    } else if (filesMap && Object.prototype.hasOwnProperty.call(filesMap, rel)) {
      h = sha256Buffer(Buffer.from(String(filesMap[rel] ?? ''), 'utf8'));
    }
    if (h) {
      if (approvedApplicationTestFiles.includes(rel)) appTestHashes[rel] = h;
      else sourceHashes[rel] = h;
    }
  }
  for (const rel of approvedTrustedTestFiles) {
    const val = trustedTestsObj[rel] ?? trustedTestsObj[rel.replace(/\//g, '\\')];
    trustedTestHashes[rel] = sha256Buffer(Buffer.from(String(val ?? ''), 'utf8'));
  }

  const workerRes = approvedArchitecture.backendRequired
    ? (approvedWorkerEntryPoint
      ? (() => {
          const norm = normalizeRelPath(approvedWorkerEntryPoint);
          if (!approvedAll.includes(norm)) return { ok: false, code: 'UNAUTHORIZED_WORKER_ENTRYPOINT', path: norm };
          const ext = path.posix.extname(norm).toLowerCase();
          if (!SUPPORTED_WORKER_EXTENSIONS.has(ext)) return { ok: false, code: 'UNSUPPORTED_WORKER_EXTENSION', path: norm };
          return { ok: true, path: norm };
        })()
      : resolveBackendWorker(approvedManifest, approvedArchitecture))
    : { ok: true, path: null };

  let contractFp = null;
  if (approvedApplicationContract) {
    const compiled = compileVerificationContractFromPlan(approvedApplicationContract, approvedArchitecture);
    if (compiled.ok) contractFp = compiled.contractFingerprint;
  }

  const archFp = computeArchitectureFingerprint(approvedArchitecture);
  // P01: Always independently recompute canonical manifest fingerprint & snapshot defensively
  const manifestSnapshot = JSON.parse(JSON.stringify(approvedManifest));
  const manifestFp = computeAuthoritativeManifestFingerprint(manifestSnapshot);
  manifestSnapshot.manifestFingerprint = manifestFp;
  const reqFp = computeRequirementsFingerprint(approvedRequirements);
  const allAppHashes = { ...sourceHashes, ...appTestHashes };
  const applicationFingerprint = hashFileMapCanonical(sourceHashes);
  const applicationTestFingerprint = hashFileMapCanonical(appTestHashes);

  // R02: NEVER fall back to application-generated tests as trustedTestSuiteFingerprint.
  const appTestSet = new Set(approvedApplicationTestFiles.map((f) => f.toLowerCase()));
  const overlappingTrusted = approvedTrustedTestFiles.filter((f) => appTestSet.has(f.toLowerCase()));
  const trustedTestSuiteProvenanceError = overlappingTrusted.length > 0
    ? `TRUSTED_TEST_PROVENANCE_INVALID: overlap with generated tests: ${overlappingTrusted.join(', ')}`
    : null;
  const trustedTestSuitePresent = approvedTrustedTestFiles.length > 0 && !trustedTestSuiteProvenanceError;
  const trustedTestSuiteFingerprint = trustedTestSuitePresent
    ? hashFileMapCanonical(trustedTestHashes)
    : null;
  const trustedTestSuiteStatus = trustedTestSuiteProvenanceError
    ? 'INVALID'
    : (trustedTestSuitePresent
      ? 'PRESENT'
      : (trustedTestSuiteRequired ? 'MISSING' : 'NOT_REQUIRED'));
  const trustedTestRecords = trustedTestSuitePresent
    ? approvedTrustedTestFiles.map((rel) => ({
        relativePath: rel,
        sha256: trustedTestHashes[rel],
        provenance: trustedTestProvenance || 'backend-approved-independent-suite'
      }))
    : [];
  const verificationWorkspaceFingerprint = hashFileMapCanonical({
    ...allAppHashes,
    ...(trustedTestSuitePresent
      ? Object.fromEntries(Object.entries(trustedTestHashes).map(([k, v]) => [`__trusted__/${k}`, v]))
      : {})
  });

  const ctx = {
    stage: 'execution',
    projectId,
    candidateId,
    candidateRevision,
    approvedArchitecture: JSON.parse(JSON.stringify(approvedArchitecture)),
    approvedApplicationContract: approvedApplicationContract ? JSON.parse(JSON.stringify(approvedApplicationContract)) : null,
    approvedManifest: manifestSnapshot,
    approvedRequirements: Array.isArray(approvedRequirements) ? approvedRequirements : [],
    approvedWorkerEntryPoint: workerRes.ok ? workerRes.path : null,
    approvedWorkerError: workerRes.ok ? null : workerRes.code,
    approvedSourceFiles,
    approvedApplicationTestFiles,
    approvedTrustedTestFiles,
    trustedTestSuiteRequired: Boolean(trustedTestSuiteRequired),
    trustedTestSuitePresent,
    trustedTestSuiteStatus,
    trustedTestSuiteProvenance: trustedTestSuitePresent ? (trustedTestProvenance || 'backend-approved-independent-suite') : null,
    trustedTestSuiteProvenanceError,
    trustedTestRecords,
    approvedFileHashes: allAppHashes,
    approvedSourceHashes: sourceHashes,
    approvedApplicationTestHashes: appTestHashes,
    approvedTrustedTestHashes: trustedTestHashes,
    applicationContractFingerprint: contractFp,
    manifestFingerprint: manifestFp,
    architectureFingerprint: archFp,
    requirementsFingerprint: reqFp,
    applicationFingerprint,
    applicationTestFingerprint,
    trustedTestSuiteFingerprint,
    verificationWorkspaceFingerprint,
    expectedVerificationSpecFingerprint: expectedVerificationSpecFingerprint || null
  };

  // Independently compile expected verificationSpecFingerprint if contract is available
  if (!ctx.expectedVerificationSpecFingerprint && approvedApplicationContract && approvedArchitecture.backendRequired) {
    const compiledSpec = buildBackendVerificationSpec({
      projectId,
      candidateId,
      candidateRevision,
      architecture: approvedArchitecture,
      manifest: approvedManifest,
      applicationContract: approvedApplicationContract,
      applicationFingerprint,
      trustedTestSuiteFingerprint
    });
    if (compiledSpec.ok) {
      ctx.expectedVerificationSpecFingerprint = compiledSpec.spec.verificationSpecFingerprint;
    }
  }
  return ctx;
}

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

  const manifestFp = computeAuthoritativeManifestFingerprint(manifest);
  const archFp = computeArchitectureFingerprint(architecture);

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

/**
 * Phase 4I.3.6A.18 (Step 1A) — Strict execution-stage trusted specification validator.
 * Rejects self-consistent recomputed specs that disagree with independently derived
 * backend trusted context or actual candidate file bytes on disk.
 * ZERO bypass flags are supported.
 */
export function validateTrustedBackendExecutionSpec(spec, trustedContext, { candidateDir = null, filesMap = null, allowExtraFiles = false } = {}) {
  // 1-2: Presence & non-empty
  if (!spec || typeof spec !== 'object') {
    return { ok: false, code: 'VERIFICATION_SPEC_MISSING', reason: 'Verification specification is required.' };
  }
  if (Object.keys(spec).length === 0) {
    return { ok: false, code: 'VERIFICATION_SPEC_EMPTY', reason: 'Verification specification must not be empty.' };
  }
  // 3: Schema version
  if (spec.schemaVersion !== 1) {
    return { ok: false, code: 'VERIFICATION_SPEC_INVALID', reason: 'Unsupported or missing verification spec schemaVersion.' };
  }
  // 4-5: Fingerprint presence & internal integrity
  if (!spec.verificationSpecFingerprint || typeof spec.verificationSpecFingerprint !== 'string') {
    return { ok: false, code: 'VERIFICATION_SPEC_FINGERPRINT_MISSING', reason: 'verificationSpecFingerprint is required.' };
  }
  if (computeVerificationSpecFingerprint(spec) !== spec.verificationSpecFingerprint) {
    return { ok: false, code: 'VERIFICATION_SPEC_FINGERPRINT_MISMATCH', reason: 'verificationSpecFingerprint does not match canonical spec content.' };
  }
  // 6: Trusted execution context presence
  if (!trustedContext || typeof trustedContext !== 'object') {
    return { ok: false, code: 'TRUSTED_EXECUTION_CONTEXT_MISSING', reason: 'Trusted backend execution context is required.' };
  }
  if (!trustedContext.approvedArchitecture || typeof trustedContext.approvedArchitecture !== 'object' || !trustedContext.approvedManifest) {
    return { ok: false, code: 'TRUSTED_EXECUTION_CONTEXT_INVALID', reason: 'Trusted context missing approvedArchitecture or approvedManifest.' };
  }
  // 7-9: Identity checks
  if (!trustedContext.projectId || !spec.projectId || spec.projectId !== trustedContext.projectId) {
    return { ok: false, code: 'PROJECT_IDENTITY_MISMATCH', reason: 'Specification projectId does not match trusted context.' };
  }
  if (!trustedContext.candidateId || !spec.candidateId || spec.candidateId !== trustedContext.candidateId) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISMATCH', reason: 'Specification candidateId does not match trusted context.' };
  }
  if (!Number.isInteger(spec.candidateRevision) || spec.candidateRevision < 1 || spec.candidateRevision !== trustedContext.candidateRevision) {
    return { ok: false, code: 'CANDIDATE_REVISION_MISMATCH', reason: 'Specification candidateRevision does not match trusted context.' };
  }
  // 10: Approved architecture identity & no weakening of mandatory flags
  const arch = trustedContext.approvedArchitecture;
  if (!spec.architectureFingerprint || spec.architectureFingerprint !== trustedContext.architectureFingerprint) {
    return { ok: false, code: 'ARCHITECTURE_FINGERPRINT_MISMATCH', reason: 'Specification architectureFingerprint does not match approved architecture.' };
  }
  if (Boolean(arch.backendRequired) !== Boolean(spec.backendRequired) ||
      Boolean(arch.databaseRequired) !== Boolean(spec.databaseRequired) ||
      Boolean(arch.authenticationRequired) !== Boolean(spec.authenticationRequired) ||
      Boolean(arch.authorizationRequired) !== Boolean(spec.authorizationRequired)) {
    return { ok: false, code: 'ARCHITECTURE_FINGERPRINT_MISMATCH', reason: 'Specification cannot weaken approved architecture requirements.' };
  }
  // 11: Approved application contract identity
  if (arch.backendRequired && !trustedContext.applicationContractFingerprint) {
    return { ok: false, code: 'APPLICATION_CONTRACT_MISSING', reason: 'Trusted applicationContractFingerprint is required for backend verification.' };
  }
  if (trustedContext.applicationContractFingerprint && spec.applicationContractFingerprint !== trustedContext.applicationContractFingerprint) {
    return { ok: false, code: 'CONTRACT_FINGERPRINT_MISMATCH', reason: 'Specification applicationContractFingerprint does not match approved contract.' };
  }
  // 12: Approved manifest identity
  if (!spec.manifestFingerprint || spec.manifestFingerprint !== trustedContext.manifestFingerprint) {
    return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: 'Specification manifestFingerprint does not match approved manifest.' };
  }
  // 13: Requirement identity (when present in spec or context)
  if (trustedContext.requirementsFingerprint && spec.requirementsFingerprint && spec.requirementsFingerprint !== trustedContext.requirementsFingerprint) {
    return { ok: false, code: 'REQUIREMENTS_FINGERPRINT_MISMATCH', reason: 'Specification requirementsFingerprint does not match approved requirements.' };
  }
  // 14-16: Application source, app test & independent trusted test fingerprints
  if (!spec.applicationFingerprint || spec.applicationFingerprint !== trustedContext.applicationFingerprint) {
    return { ok: false, code: 'APPLICATION_FINGERPRINT_MISMATCH', reason: 'Specification applicationFingerprint does not match trusted source fingerprint.' };
  }
  if (spec.applicationTestFingerprint && trustedContext.applicationTestFingerprint && spec.applicationTestFingerprint !== trustedContext.applicationTestFingerprint) {
    return { ok: false, code: 'APPLICATION_TEST_FINGERPRINT_MISMATCH', reason: 'Specification applicationTestFingerprint mismatch.' };
  }
  // R02: Enforce independent trusted test suite provenance without falling back to app tests.
  if (trustedContext.trustedTestSuiteProvenanceError) {
    return { ok: false, code: 'TRUSTED_TEST_PROVENANCE_INVALID', reason: trustedContext.trustedTestSuiteProvenanceError };
  }
  if (trustedContext.trustedTestSuiteRequired && !trustedContext.trustedTestSuitePresent) {
    return { ok: false, code: 'TRUSTED_TEST_SUITE_MISSING', reason: 'Independently trusted test suite is required by approved contract.' };
  }
  if (trustedContext.trustedTestSuitePresent) {
    if (!spec.trustedTestSuiteFingerprint || spec.trustedTestSuiteFingerprint !== trustedContext.trustedTestSuiteFingerprint) {
      return { ok: false, code: 'TEST_FINGERPRINT_MISMATCH', reason: 'Specification trustedTestSuiteFingerprint does not match trusted test suite.' };
    }
    if (trustedContext.applicationTestFingerprint && spec.trustedTestSuiteFingerprint === trustedContext.applicationTestFingerprint) {
      return { ok: false, code: 'TRUSTED_TEST_PROVENANCE_INVALID', reason: 'Application-generated test fingerprint cannot substitute for trusted test suite.' };
    }
  } else if (spec.trustedTestSuiteFingerprint) {
    // Reject unauthorized claim of a trusted test suite when none is approved in trustedContext
    if (trustedContext.applicationTestFingerprint && spec.trustedTestSuiteFingerprint === trustedContext.applicationTestFingerprint) {
      return { ok: false, code: 'TRUSTED_TEST_PROVENANCE_INVALID', reason: 'Application-generated test fingerprint cannot be labeled as trusted test suite.' };
    }
    return { ok: false, code: 'TEST_FINGERPRINT_MISMATCH', reason: 'Unexpected trustedTestSuiteFingerprint when no trusted suite is approved.' };
  }
  if (spec.verificationWorkspaceFingerprint && trustedContext.verificationWorkspaceFingerprint && spec.verificationWorkspaceFingerprint !== trustedContext.verificationWorkspaceFingerprint) {
    return { ok: false, code: 'WORKSPACE_FINGERPRINT_MISMATCH', reason: 'Specification verificationWorkspaceFingerprint mismatch.' };
  }
  // 17: Real disk byte verification (source + app tests + trusted tests)
  if (candidateDir) {
    const approvedFiles = (trustedContext.approvedManifest.files || []).map((f) => f.relativePath);
    const byteCheck = verifyCandidateDirectoryBytes({
      candidateDir,
      approvedFiles,
      expectedHashes: trustedContext.approvedFileHashes || null,
      filesMap,
      allowExtraFiles
    });
    if (!byteCheck.ok) {
      return byteCheck;
    }
    if (trustedContext.approvedSourceHashes && Object.keys(trustedContext.approvedSourceHashes).length > 0) {
      const actualSrcHashes = {};
      for (const rel of Object.keys(trustedContext.approvedSourceHashes)) {
        if (byteCheck.actualHashes[rel]) actualSrcHashes[rel] = byteCheck.actualHashes[rel];
      }
      if (hashFileMapCanonical(actualSrcHashes) !== trustedContext.applicationFingerprint) {
        return { ok: false, code: 'APPLICATION_FINGERPRINT_MISMATCH', reason: 'Actual candidate source bytes do not match approved applicationFingerprint.' };
      }
    }
    if (trustedContext.approvedApplicationTestHashes && Object.keys(trustedContext.approvedApplicationTestHashes).length > 0) {
      const actualTestHashes = {};
      for (const rel of Object.keys(trustedContext.approvedApplicationTestHashes)) {
        if (byteCheck.actualHashes[rel]) actualTestHashes[rel] = byteCheck.actualHashes[rel];
      }
      if (hashFileMapCanonical(actualTestHashes) !== trustedContext.applicationTestFingerprint) {
        return { ok: false, code: 'APPLICATION_TEST_FINGERPRINT_MISMATCH', reason: 'Actual application test file bytes do not match approved applicationTestFingerprint.' };
      }
    }
  }
  // 18: Approved worker entry point
  if (arch.backendRequired) {
    if (trustedContext.approvedWorkerError) {
      return { ok: false, code: trustedContext.approvedWorkerError, reason: 'Approved worker resolution failed.' };
    }
    if (!spec.workerScriptPath) {
      return { ok: false, code: 'BACKEND_ENTRYPOINT_MISSING', reason: 'workerScriptPath is required.' };
    }
    const normSpecWorker = normalizeRelPath(spec.workerScriptPath);
    const ext = path.posix.extname(normSpecWorker).toLowerCase();
    if (!SUPPORTED_WORKER_EXTENSIONS.has(ext)) {
      return { ok: false, code: 'UNSUPPORTED_WORKER_EXTENSION', reason: `Unsupported worker extension: ${ext}` };
    }
    if (normSpecWorker !== normalizeRelPath(trustedContext.approvedWorkerEntryPoint)) {
      return { ok: false, code: 'UNAUTHORIZED_WORKER_ENTRYPOINT', reason: `Worker ${normSpecWorker} does not match approved worker ${trustedContext.approvedWorkerEntryPoint}.` };
    }
  }
  // 19: Required operation plans
  if (arch.backendRequired && (!Array.isArray(spec.apiChecks) || spec.apiChecks.length === 0)) {
    return { ok: false, code: 'API_VERIFICATION_PLAN_EMPTY', reason: 'Backend verification spec requires non-empty apiChecks.' };
  }
  if (arch.databaseRequired && (!Array.isArray(spec.schemaFiles) || spec.schemaFiles.length === 0)) {
    return { ok: false, code: 'REQUIRED_DATABASE_IMPLEMENTATION_MISSING', reason: 'Database verification requires schema files.' };
  }
  if (arch.databaseRequired && !spec.dbProbe) {
    return { ok: false, code: 'DATABASE_CONTRACT_MISSING', reason: 'Database verification requires dbProbe.' };
  }
  if (arch.authenticationRequired) {
    if (!spec.authChecks || typeof spec.authChecks !== 'object' || !spec.authChecks.loginPath || !spec.authChecks.logoutPath) {
      return { ok: false, code: 'AUTH_CONTRACT_MISSING', reason: 'Authentication verification requires authChecks.' };
    }
  }
  if (arch.authorizationRequired) {
    if (!Array.isArray(spec.rbacChecks) || spec.rbacChecks.length === 0) {
      return { ok: false, code: 'RBAC_CONTRACT_MISSING', reason: 'Authorization verification requires rbacChecks.' };
    }
  }
  // 20: Compare against independently compiled expected verification spec fingerprint
  if (trustedContext.expectedVerificationSpecFingerprint &&
      spec.verificationSpecFingerprint !== trustedContext.expectedVerificationSpecFingerprint) {
    return { ok: false, code: 'VERIFICATION_SPEC_FINGERPRINT_MISMATCH', reason: 'Specification fingerprint does not match independently expected verification spec.' };
  }
  return { ok: true };
}

/**
 * Phase 4I.3.6A.19 (Step 1A.1 — R01) — Authoritative outer execution argument validator.
 * Runs BEFORE deciding which verification layers are required, preventing caller-supplied
 * outer projectId, candidateId, candidateRevision, architecture, manifest, or filesMap
 * from bypassing or weakening trustedContext validation.
 */
export function validateBackendExecutionArguments({
  projectId,
  candidateId,
  candidateRevision,
  architecture,
  manifest,
  candidateDir = null,
  filesMap = null,
  verificationSpec = null,
  trustedContext = null,
  trustedTestFilesMap = null,
  allowExtraFiles = false
} = {}) {
  // 1. Trusted context presence & structural validity MUST precede architecture checks
  if (!trustedContext || typeof trustedContext !== 'object') {
    return { ok: false, code: 'TRUSTED_EXECUTION_CONTEXT_MISSING', reason: 'Trusted backend execution context is required before execution.' };
  }
  if (!trustedContext.projectId || !trustedContext.candidateId ||
      !Number.isSafeInteger(trustedContext.candidateRevision) || trustedContext.candidateRevision < 1 ||
      !trustedContext.approvedArchitecture || typeof trustedContext.approvedArchitecture !== 'object' ||
      !trustedContext.approvedManifest || !Array.isArray(trustedContext.approvedManifest.files)) {
    return { ok: false, code: 'TRUSTED_EXECUTION_CONTEXT_INVALID', reason: 'Trusted execution context is missing mandatory approved fields.' };
  }

  // 2. Outer identity validation (projectId, candidateId, candidateRevision)
  if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISSING', reason: 'Execution projectId is missing or invalid.' };
  }
  if (!candidateId || typeof candidateId !== 'string' || !candidateId.trim()) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISSING', reason: 'Execution candidateId is missing or invalid.' };
  }
  if (!Number.isSafeInteger(candidateRevision) || candidateRevision < 1) {
    return { ok: false, code: 'CANDIDATE_REVISION_MISMATCH', reason: 'Execution candidateRevision must be a positive safe integer.' };
  }
  if (projectId !== trustedContext.projectId) {
    return { ok: false, code: 'PROJECT_IDENTITY_MISMATCH', reason: 'Execution projectId does not match trusted context.' };
  }
  if (candidateId !== trustedContext.candidateId) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISMATCH', reason: 'Execution candidateId does not match trusted context.' };
  }
  if (candidateRevision !== trustedContext.candidateRevision) {
    return { ok: false, code: 'CANDIDATE_REVISION_MISMATCH', reason: 'Execution candidateRevision does not match trusted context.' };
  }

  // 3. Outer architecture validation (MUST NOT trust caller backendRequired to skip checks)
  if (!architecture || typeof architecture !== 'object') {
    return { ok: false, code: 'ARCHITECTURE_MISSING', reason: 'Execution architecture is required.' };
  }
  const outerArchFp = computeArchitectureFingerprint(architecture);
  const approvedArch = trustedContext.approvedArchitecture;
  if (typeof architecture.backendRequired !== 'boolean' ||
      Boolean(architecture.backendRequired) !== Boolean(approvedArch.backendRequired) ||
      Boolean(architecture.databaseRequired) !== Boolean(approvedArch.databaseRequired) ||
      Boolean(architecture.authenticationRequired) !== Boolean(approvedArch.authenticationRequired) ||
      Boolean(architecture.authorizationRequired) !== Boolean(approvedArch.authorizationRequired) ||
      Boolean(architecture.frontendRequired) !== Boolean(approvedArch.frontendRequired) ||
      outerArchFp !== trustedContext.architectureFingerprint) {
    return { ok: false, code: 'ARCHITECTURE_FINGERPRINT_MISMATCH', reason: 'Execution architecture does not match approved architecture.' };
  }

  // 4. Outer manifest validation (P01: ALWAYS independently recompute canonical fingerprint; NEVER trust supplied string)
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || !Array.isArray(manifest.files)) {
    return { ok: false, code: 'MANIFEST_MISSING', reason: 'Execution manifest is required.' };
  }
  if (manifest.files.length === 0) {
    return { ok: false, code: 'MANIFEST_EMPTY', reason: 'Execution manifest files array must not be empty.' };
  }
  const seenOuter = new Set();
  const outerEntries = [];
  for (const f of manifest.files) {
    const rel = normalizeRelPath(f?.relativePath);
    if (hasUnsafePathSegments(rel)) {
      return { ok: false, code: 'UNAUTHORIZED_FILE', reason: `Invalid path in execution manifest: ${rel}` };
    }
    const key = rel.toLowerCase();
    if (seenOuter.has(key)) {
      return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: `Duplicate path in execution manifest: ${rel}` };
    }
    seenOuter.add(key);
    outerEntries.push({ rel, role: f?.role || null });
  }
  const approvedEntries = trustedContext.approvedManifest.files
    .map((f) => ({ rel: normalizeRelPath(f?.relativePath), role: f?.role || null }));
  const approvedMap = new Map(approvedEntries.map((e) => [e.rel.toLowerCase(), e]));
  const outerMap = new Map(outerEntries.map((e) => [e.rel.toLowerCase(), e]));
  for (const [k, appr] of approvedMap.entries()) {
    if (!outerMap.has(k)) {
      return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: `Execution manifest missing approved file: ${appr.rel}` };
    }
    const got = outerMap.get(k);
    if ((appr.role || null) !== (got.role || null)) {
      return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: `Execution manifest changed role for ${appr.rel}` };
    }
  }
  for (const [k, got] of outerMap.entries()) {
    if (!approvedMap.has(k)) {
      return { ok: false, code: 'UNAUTHORIZED_FILE', reason: `Execution manifest contains unapproved file: ${got.rel}` };
    }
  }
  const recomputedApprovedFp = computeAuthoritativeManifestFingerprint(trustedContext.approvedManifest);
  const recomputedOuterFp = computeAuthoritativeManifestFingerprint(manifest);
  if (recomputedApprovedFp !== trustedContext.manifestFingerprint) {
    return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: 'Trusted approved manifest fingerprint does not match its canonical contents.' };
  }
  if (recomputedOuterFp !== recomputedApprovedFp) {
    return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: 'Recomputed execution manifest fingerprint does not match approved manifest.' };
  }
  if (manifest.manifestFingerprint && manifest.manifestFingerprint !== recomputedOuterFp) {
    return { ok: false, code: 'MANIFEST_FINGERPRINT_MISMATCH', reason: 'Supplied execution manifestFingerprint does not match recomputed contents.' };
  }

  // 5. P02: Mandatory candidateDir and filesMap validation at backend execution stage
  if (approvedArch.backendRequired) {
    if (typeof candidateDir !== 'string' || !candidateDir.trim()) {
      return { ok: false, code: 'CANDIDATE_DIRECTORY_MISSING', reason: 'candidateDir is required for backend execution.' };
    }
    if (!fs.existsSync(candidateDir)) {
      return { ok: false, code: 'CANDIDATE_DIRECTORY_INVALID', reason: 'candidateDir does not exist.' };
    }
    let dirStat;
    try {
      dirStat = fs.lstatSync(candidateDir);
    } catch {
      return { ok: false, code: 'CANDIDATE_DIRECTORY_INVALID', reason: 'candidateDir cannot be inspected.' };
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, code: 'CANDIDATE_DIRECTORY_INVALID', reason: 'candidateDir must be a real directory (not a file or symlink).' };
    }
    if (filesMap === null || filesMap === undefined) {
      return { ok: false, code: 'FILES_MAP_MISSING', reason: 'filesMap is required for backend execution.' };
    }
    if (typeof filesMap !== 'object' || Array.isArray(filesMap)) {
      return { ok: false, code: 'FILES_MAP_INVALID', reason: 'filesMap must be a plain object mapping relative paths to string contents.' };
    }
    const fmEntries = Object.entries(filesMap);
    if (fmEntries.length === 0) {
      return { ok: false, code: 'FILES_MAP_INVALID', reason: 'filesMap must not be empty for an executable candidate.' };
    }
    for (const [k, v] of fmEntries) {
      const normKey = normalizeRelPath(k);
      if (!approvedMap.has(normKey.toLowerCase())) {
        return { ok: false, code: 'UNAUTHORIZED_FILE', reason: `filesMap contains unapproved file: ${normKey}` };
      }
      if (typeof v !== 'string') {
        return { ok: false, code: 'FILES_MAP_INVALID', reason: `filesMap content for ${normKey} must be a string.` };
      }
    }
    const fmLowerKeys = new Set(fmEntries.map(([k]) => normalizeRelPath(k).toLowerCase()));
    for (const [k, appr] of approvedMap.entries()) {
      if (!fmLowerKeys.has(k)) {
        return { ok: false, code: 'MISSING_REQUIRED_FILE', reason: `filesMap missing approved file: ${appr.rel}` };
      }
    }
  }

  // 6. P03: Mandatory independent trusted test suite execution-map validation
  if (trustedContext.trustedTestSuiteProvenanceError) {
    return { ok: false, code: 'TRUSTED_TEST_PROVENANCE_INVALID', reason: trustedContext.trustedTestSuiteProvenanceError };
  }
  if (trustedContext.trustedTestSuiteRequired) {
    if (!trustedContext.trustedTestSuitePresent) {
      return { ok: false, code: 'TRUSTED_TEST_SUITE_MISSING', reason: 'Approved independent trusted test suite is missing.' };
    }
    if (trustedTestFilesMap === undefined || trustedTestFilesMap === null) {
      return { ok: false, code: 'TRUSTED_TEST_SUITE_MISSING', reason: 'Required trustedTestFilesMap is omitted at execution stage.' };
    }
    if (typeof trustedTestFilesMap !== 'object' || Array.isArray(trustedTestFilesMap)) {
      return { ok: false, code: 'TRUSTED_TEST_SUITE_INVALID', reason: 'trustedTestFilesMap must be a plain object.' };
    }
    if (Object.keys(trustedTestFilesMap).length === 0) {
      return { ok: false, code: 'TRUSTED_TEST_SUITE_MISSING', reason: 'Required trustedTestFilesMap must not be empty.' };
    }
  }
  if (trustedTestFilesMap !== null && trustedTestFilesMap !== undefined) {
    if (typeof trustedTestFilesMap !== 'object' || Array.isArray(trustedTestFilesMap)) {
      return { ok: false, code: 'TRUSTED_TEST_SUITE_INVALID', reason: 'trustedTestFilesMap must be a plain object.' };
    }
    const liveTrustedKeys = Object.keys(trustedTestFilesMap).map(normalizeRelPath).sort();
    const apprTrusted = (trustedContext.approvedTrustedTestFiles || []).slice().sort();
    if (liveTrustedKeys.length !== apprTrusted.length || liveTrustedKeys.some((k, i) => k !== apprTrusted[i])) {
      return { ok: false, code: 'TRUSTED_TEST_SUITE_MISMATCH', reason: 'Supplied trusted test suite file list does not match approved trusted tests.' };
    }
    for (const rel of liveTrustedKeys) {
      const val = trustedTestFilesMap[rel] ?? trustedTestFilesMap[rel.replace(/\//g, '\\')];
      if (typeof val !== 'string') {
        return { ok: false, code: 'TRUSTED_TEST_SUITE_INVALID', reason: `Trusted test content for ${rel} must be a string.` };
      }
      const h = sha256Buffer(Buffer.from(val, 'utf8'));
      if (trustedContext.approvedTrustedTestHashes?.[rel] !== h) {
        return { ok: false, code: 'TEST_FINGERPRINT_MISMATCH', reason: `Trusted test bytes modified for ${rel}` };
      }
    }
  }

  // 7. Delegate to strict spec + disk byte validator
  if (approvedArch.backendRequired) {
    return validateTrustedBackendExecutionSpec(verificationSpec, trustedContext, {
      candidateDir,
      filesMap,
      allowExtraFiles
    });
  }
  return { ok: true, nonBackend: true };
}
