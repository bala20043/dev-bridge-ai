/**
 * Phase 4I.3.6A.18 — Step 1A: Mandatory Trusted Backend Verification Specification (V01–V15).
 *
 * Exercises REAL production functions:
 *   buildDynamicManifest -> buildTrustedBackendExecutionContext -> buildBackendVerificationSpec
 *   -> validateTrustedBackendExecutionSpec -> runBackendVerification -> real Windows AppContainer + Broker
 *
 * ZERO live Codex / Antigravity / Alpha X Gateway calls. ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildDynamicManifest } from '../../native-host/backend/dynamic-project-manifest.mjs';
import { runBackendVerification } from '../../native-host/backend/fullstack-backend-verifier.mjs';
import { DEFAULT_SANDBOX_EXE } from '../../native-host/backend/fullstack-communication-broker.mjs';
import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  canonicalSha,
  computeVerificationSpecFingerprint,
  validateTrustedBackendExecutionSpec
} from '../../native-host/backend/fullstack-verification-spec.mjs';

const HAS_SANDBOX = fs.existsSync(DEFAULT_SANDBOX_EXE);

function makeCalcFiles(sumBody = 'return a + b;') {
  return {
    'backend/calc.cjs': `
      function sumNumbers(values) {
        if (!Array.isArray(values) || values.length === 0) {
          throw new Error('MISSING_INPUT');
        }
        let total = 0;
        for (const v of values) {
          if (typeof v !== 'number' || !Number.isFinite(v)) {
            throw new Error('INVALID_NUMBER');
          }
          total = ((a, b) => { ${sumBody} })(total, v);
        }
        return total;
      }
      module.exports = { sumNumbers };
    `,
    'backend/worker.cjs': `
      const fs = require('node:fs');
      const { sumNumbers } = require('./calc.cjs');
      const [,, _dataDir, reqFile] = process.argv;
      const send = (status, body) => console.log('BROKER_RESPONSE=' + JSON.stringify({ status, body }));
      let req;
      try {
        req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
      } catch {
        send(400, { error: 'MALFORMED_BODY' });
        process.exit(0);
      }
      if (req.method === 'POST' && req.path === '/api/sum') {
        if (!req.body || typeof req.body !== 'object' || !Object.prototype.hasOwnProperty.call(req.body, 'values')) {
          send(400, { error: 'MISSING_INPUT' });
        } else {
          try {
            const sum = sumNumbers(req.body.values);
            send(200, { sum });
          } catch (err) {
            send(400, { error: err.message || 'INVALID_INPUT' });
          }
        }
      } else {
        send(404, { error: 'NOT_FOUND' });
      }
    `,
    'test/calc.test.cjs': `
      const assert = require('node:assert/strict');
      const test = require('node:test');
      const { sumNumbers } = require('../backend/calc.cjs');
      test('sums positive, negative, zero, and decimal numbers', () => {
        assert.equal(sumNumbers([10, 20]), 30);
        assert.equal(sumNumbers([-5, 2]), -3);
        assert.equal(sumNumbers([0, 0]), 0);
        assert.equal(sumNumbers([1.25, 2.75]), 4);
      });
      test('rejects missing and non-numeric inputs', () => {
        assert.throws(() => sumNumbers([]), /MISSING_INPUT/);
        assert.throws(() => sumNumbers(['bad', 1]), /INVALID_NUMBER/);
        assert.throws(() => sumNumbers(null), /MISSING_INPUT/);
      });
    `
  };
}

function makeCalcContract() {
  return {
    schemaVersion: 1,
    api: {
      routes: [
        {
          method: 'POST',
          path: '/api/sum',
          sampleBody: { values: [10, 20] },
          expectStatus: 200,
          assertions: [{ op: 'numericEquals', path: 'sum', value: 30 }]
        },
        {
          method: 'POST',
          path: '/api/sum',
          sampleBody: { values: [-5, 2] },
          expectStatus: 200,
          assertions: [{ op: 'numericEquals', path: 'sum', value: -3 }]
        },
        {
          method: 'POST',
          path: '/api/sum',
          sampleBody: { values: [0, 0] },
          expectStatus: 200,
          assertions: [{ op: 'numericEquals', path: 'sum', value: 0 }]
        },
        {
          method: 'POST',
          path: '/api/sum',
          sampleBody: { values: [1.25, 2.75] },
          expectStatus: 200,
          assertions: [{ op: 'numericEquals', path: 'sum', value: 4 }]
        },
        {
          method: 'POST',
          path: '/api/sum',
          invalidBody: {},
          invalidExpectStatus: 400
        },
        {
          method: 'POST',
          path: '/api/sum',
          invalidBody: { values: ['invalid'] },
          invalidExpectStatus: 400
        },
        {
          method: 'POST',
          path: '/api/sum',
          invalidBody: null,
          invalidExpectStatus: 400
        }
      ]
    }
  };
}

const CALC_ARCH = {
  architectureClassification: 'backend-api-application',
  frontendRequired: false,
  backendRequired: true,
  databaseRequired: false,
  authenticationRequired: false,
  authorizationRequired: false,
  backendEntry: 'backend/worker.cjs'
};

function createCalcBaseline({
  projectId = 'prj-calc-4i36a18',
  candidateId = 'cand-calc-r1',
  candidateRevision = 1,
  sumBody = 'return a + b;',
  trustedTestFilesMap = null
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-4i36a18-'));
  const filesMap = makeCalcFiles(sumBody);
  for (const [rel, content] of Object.entries(filesMap)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
  const built = buildDynamicManifest({
    projectId,
    projectName: 'Calc API',
    projectKind: 'node',
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    allowFullStack: true,
    entryPoints: ['backend/worker.cjs'],
    files: Object.keys(filesMap).map((relativePath) => ({
      relativePath,
      role: relativePath.startsWith('test/') ? 'test' : 'backend'
    })),
    tasks: [{ id: 't1', targetFiles: Object.keys(filesMap), requirementIds: ['REQ-1'] }],
    requirements: [{ id: 'REQ-1', text: 'Implement POST /api/sum calculation API' }],
    approvedBudgets: { codexBudget: 6 }
  });
  assert.equal(built.ok, true);
  const contract = makeCalcContract();
  const trustedContext = buildTrustedBackendExecutionContext({
    projectId,
    candidateId,
    candidateRevision,
    approvedArchitecture: CALC_ARCH,
    approvedApplicationContract: contract,
    approvedManifest: built.manifest,
    approvedRequirements: built.manifest.requirements,
    candidateDir: dir,
    filesMap,
    trustedTestFilesMap
  });
  const specBuilt = buildBackendVerificationSpec({
    projectId,
    candidateId,
    candidateRevision,
    architecture: CALC_ARCH,
    manifest: built.manifest,
    applicationContract: contract,
    applicationFingerprint: trustedContext.applicationFingerprint,
    trustedTestSuiteFingerprint: trustedContext.trustedTestSuiteFingerprint
  });
  assert.equal(specBuilt.ok, true);
  return {
    dir,
    filesMap,
    manifest: built.manifest,
    architecture: CALC_ARCH,
    contract,
    trustedContext,
    spec: specBuilt.spec,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

function recompute(spec) {
  const copy = { ...spec };
  delete copy.verificationSpecFingerprint;
  copy.verificationSpecFingerprint = computeVerificationSpecFingerprint(copy);
  return copy;
}

function makeCounterHooks() {
  const counters = {
    applicationWorkerLaunches: 0,
    candidateRuntimeSetups: 0,
    databaseInitializations: 0,
    candidateBrokerStarts: 0,
    apiOperations: 0,
    authenticationOperations: 0,
    reviewDispatches: 0,
    deliveryAttempts: 0,
    liveAiRequests: 0
  };
  const hooks = {
    onRuntimeSetup: () => { counters.candidateRuntimeSetups += 1; },
    onWorkerLaunch: () => { counters.applicationWorkerLaunches += 1; },
    onDatabaseInit: () => { counters.databaseInitializations += 1; },
    onBrokerStart: () => { counters.candidateBrokerStarts += 1; },
    onApiOperations: (n) => { counters.apiOperations += n; },
    onAuthenticationOperations: () => { counters.authenticationOperations += 1; }
  };
  return { counters, hooks };
}

test('V01: missing verification specification rejected with VERIFICATION_SPEC_MISSING', async () => {
  const b = createCalcBaseline();
  const { counters, hooks } = makeCounterHooks();
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: null,
      trustedContext: b.trustedContext,
      hooks
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.errorCode, 'VERIFICATION_SPEC_MISSING');
    assert.equal(res.isolationVerified, false);
    assert.equal(res.enforcementLevel, 'UNVERIFIED');
    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V02: empty verification specification {} rejected with VERIFICATION_SPEC_EMPTY', async () => {
  const b = createCalcBaseline();
  const { counters, hooks } = makeCounterHooks();
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: {},
      trustedContext: b.trustedContext,
      hooks
    });
    assert.equal(res.errorCode, 'VERIFICATION_SPEC_EMPTY');
    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V03: missing specification fingerprint rejected with VERIFICATION_SPEC_FINGERPRINT_MISSING', async () => {
  const b = createCalcBaseline();
  try {
    const { verificationSpecFingerprint: _omit, ...noFp } = b.spec;
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: noFp,
      trustedContext: b.trustedContext
    });
    assert.equal(res.errorCode, 'VERIFICATION_SPEC_FINGERPRINT_MISSING');
  } finally { b.cleanup(); }
});

test('V04: modified specification fingerprint rejected with VERIFICATION_SPEC_FINGERPRINT_MISMATCH', async () => {
  const b = createCalcBaseline();
  try {
    const tampered = { ...b.spec, verificationSpecFingerprint: '0'.repeat(64) };
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: tampered,
      trustedContext: b.trustedContext
    });
    assert.equal(res.errorCode, 'VERIFICATION_SPEC_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V05: recomputed spec with modified applicationContractFingerprint rejected with CONTRACT_FINGERPRINT_MISMATCH', async () => {
  const b = createCalcBaseline();
  try {
    const forged = recompute({ ...b.spec, applicationContractFingerprint: canonicalSha({ forged: true }) });
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: forged,
      trustedContext: b.trustedContext
    });
    assert.equal(res.errorCode, 'CONTRACT_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V06: recomputed spec with modified manifestFingerprint rejected with MANIFEST_FINGERPRINT_MISMATCH', async () => {
  const b = createCalcBaseline();
  try {
    const forged = recompute({ ...b.spec, manifestFingerprint: canonicalSha({ forgedManifest: true }) });
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: forged,
      trustedContext: b.trustedContext
    });
    assert.equal(res.errorCode, 'MANIFEST_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V07: recomputed spec with modified architectureFingerprint or weakened databaseRequired rejected', async () => {
  const b = createCalcBaseline();
  try {
    const forgedFp = recompute({ ...b.spec, architectureFingerprint: canonicalSha({ forgedArch: true }) });
    const r1 = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: forgedFp,
      trustedContext: b.trustedContext
    });
    assert.equal(r1.errorCode, 'ARCHITECTURE_FINGERPRINT_MISMATCH');

    // Attempt weakening databaseRequired: true -> false
    const dbArch = { ...CALC_ARCH, databaseRequired: true };
    const dbCtx = {
      ...b.trustedContext,
      approvedArchitecture: dbArch
    };
    const weakened = recompute({ ...b.spec, databaseRequired: false });
    const r2 = validateTrustedBackendExecutionSpec(weakened, dbCtx, { candidateDir: b.dir, filesMap: b.filesMap });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'ARCHITECTURE_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V08: valid spec from another project rejected with PROJECT_IDENTITY_MISMATCH', async () => {
  const b = createCalcBaseline({ projectId: 'prj-legit' });
  const other = createCalcBaseline({ projectId: 'prj-other' });
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: other.spec,
      trustedContext: b.trustedContext
    });
    assert.equal(res.errorCode, 'PROJECT_IDENTITY_MISMATCH');
  } finally { b.cleanup(); other.cleanup(); }
});

test('V09: valid spec for different candidate in same project rejected with CANDIDATE_IDENTITY_MISMATCH', async () => {
  const b = createCalcBaseline({ projectId: 'prj-same', candidateId: 'cand-2' });
  const other = createCalcBaseline({ projectId: 'prj-same', candidateId: 'cand-1' });
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: other.spec,
      trustedContext: b.trustedContext
    });
    assert.equal(res.errorCode, 'CANDIDATE_IDENTITY_MISMATCH');
  } finally { b.cleanup(); other.cleanup(); }
});

test('V10: stale candidate revision spec rejected with CANDIDATE_REVISION_MISMATCH', async () => {
  const r2 = createCalcBaseline({ projectId: 'prj-rev', candidateId: 'cand-rev', candidateRevision: 2 });
  const r1 = createCalcBaseline({ projectId: 'prj-rev', candidateId: 'cand-rev', candidateRevision: 1 });
  try {
    const res = await runBackendVerification({
      projectId: r2.trustedContext.projectId,
      candidateId: r2.trustedContext.candidateId,
      candidateRevision: r2.trustedContext.candidateRevision,
      candidateDir: r2.dir,
      manifest: r2.manifest,
      filesMap: r2.filesMap,
      architecture: r2.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: r1.spec,
      trustedContext: r2.trustedContext
    });
    assert.equal(res.errorCode, 'CANDIDATE_REVISION_MISMATCH');
  } finally { r2.cleanup(); r1.cleanup(); }
});

test('V11: changed application source bytes on disk and filesMap mismatch rejected with APPLICATION_FINGERPRINT_MISMATCH', async () => {
  const b = createCalcBaseline();
  try {
    // 1. Caller filesMap disagrees with disk bytes
    const badMap = { ...b.filesMap, 'backend/calc.cjs': b.filesMap['backend/calc.cjs'] + '\n// tampered mem' };
    const rMem = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: badMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext
    });
    assert.equal(rMem.errorCode, 'APPLICATION_FINGERPRINT_MISMATCH');

    // 2. Actual disk bytes mutated after approval
    fs.writeFileSync(path.join(b.dir, 'backend/calc.cjs'), b.filesMap['backend/calc.cjs'] + '\n// tampered disk', 'utf8');
    const rDisk = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext
    });
    assert.equal(rDisk.errorCode, 'APPLICATION_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V12: modified trusted test suite fingerprint & provenance separation rejected with TEST_FINGERPRINT_MISMATCH', async () => {
  const b = createCalcBaseline({
    trustedTestFilesMap: { 'trusted/sum.verify.cjs': 'module.exports = () => true;' }
  });
  try {
    assert.deepEqual(b.trustedContext.approvedTrustedTestFiles, ['trusted/sum.verify.cjs']);
    assert.deepEqual(b.trustedContext.approvedApplicationTestFiles, ['test/calc.test.cjs']);
    assert.notEqual(b.trustedContext.trustedTestSuiteFingerprint, b.trustedContext.applicationTestFingerprint);

    const forged = recompute({ ...b.spec, trustedTestSuiteFingerprint: canonicalSha({ forgedTest: true }) });
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: forged,
      trustedContext: b.trustedContext
    });
    assert.equal(res.errorCode, 'TEST_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V13: missing, unauthorized, and unsupported worker entry points are rejected', async () => {
  const b = createCalcBaseline();
  try {
    // Missing workerScriptPath
    const noWorker = recompute({ ...b.spec, workerScriptPath: null });
    assert.equal(validateTrustedBackendExecutionSpec(noWorker, b.trustedContext).code, 'BACKEND_ENTRYPOINT_MISSING');

    // Unsupported extension (.mjs)
    const badExt = recompute({ ...b.spec, workerScriptPath: 'backend/worker.mjs' });
    assert.equal(validateTrustedBackendExecutionSpec(badExt, b.trustedContext).code, 'UNSUPPORTED_WORKER_EXTENSION');

    // Unauthorized worker outside approved worker entry
    const wrongWorker = recompute({ ...b.spec, workerScriptPath: 'backend/calc.cjs' });
    assert.equal(validateTrustedBackendExecutionSpec(wrongWorker, b.trustedContext).code, 'UNAUTHORIZED_WORKER_ENTRYPOINT');

    // Missing trusted context completely rejected
    const noCtx = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: null
    });
    assert.equal(noCtx.errorCode, 'TRUSTED_EXECUTION_CONTEXT_MISSING');
  } finally { b.cleanup(); }
});

test('V14: invalid V01-V13 cases produce ZERO downstream runtime/worker/DB/broker/API/auth operations', async () => {
  const b = createCalcBaseline();
  const { counters, hooks } = makeCounterHooks();
  try {
    const cases = [
      null,
      {},
      (() => { const { verificationSpecFingerprint: _, ...x } = b.spec; return x; })(),
      { ...b.spec, verificationSpecFingerprint: 'f'.repeat(64) },
      recompute({ ...b.spec, applicationContractFingerprint: canonicalSha({ bad: 1 }) }),
      recompute({ ...b.spec, manifestFingerprint: canonicalSha({ bad: 2 }) }),
      recompute({ ...b.spec, architectureFingerprint: canonicalSha({ bad: 3 }) }),
      recompute({ ...b.spec, projectId: 'prj-wrong' }),
      recompute({ ...b.spec, candidateId: 'cand-wrong' }),
      recompute({ ...b.spec, candidateRevision: 99 }),
      recompute({ ...b.spec, applicationFingerprint: canonicalSha({ bad: 4 }) }),
      recompute({ ...b.spec, trustedTestSuiteFingerprint: canonicalSha({ bad: 5 }) }),
      recompute({ ...b.spec, workerScriptPath: 'backend/other.cjs' })
    ];
    for (const badSpec of cases) {
      const r = await runBackendVerification({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: b.trustedContext.candidateRevision,
        candidateDir: b.dir,
        manifest: b.manifest,
        filesMap: b.filesMap,
        architecture: b.architecture,
        attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
        verificationSpec: badSpec,
        trustedContext: b.trustedContext,
        hooks
      });
      assert.equal(r.ok, false);
      assert.equal(r.status, 'BLOCKED');
      assert.equal(r.isolationVerified, false);
    }
    assert.deepEqual(counters, {
      applicationWorkerLaunches: 0,
      candidateRuntimeSetups: 0,
      databaseInitializations: 0,
      candidateBrokerStarts: 0,
      apiOperations: 0,
      authenticationOperations: 0,
      reviewDispatches: 0,
      deliveryAttempts: 0,
      liveAiRequests: 0
    });
  } finally { b.cleanup(); }
});

test('V15: genuine valid Calculation API passes in real Windows AppContainer + Broker AND detects mutation', { skip: !HAS_SANDBOX && 'Sandbox executable unavailable' }, async () => {
  const b = createCalcBaseline();
  const mutated = createCalcBaseline({
    projectId: 'prj-calc-4i36a18-mut',
    candidateId: 'cand-calc-mut-r1',
    candidateRevision: 1,
    sumBody: 'return a + b + 1;'
  });
  try {
    const okRes = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'PASS');
    assert.equal(okRes.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.equal(okRes.isolationVerified, true);
    assert.equal(okRes.layers.backendUnit.status, 'PASS');
    assert.equal(okRes.layers.apiIntegration.status, 'PASS');
    assert.equal(okRes.layers.database.status, 'NOT_REQUIRED');
    assert.equal(okRes.layers.authentication.status, 'NOT_REQUIRED');
    assert.equal(okRes.layers.authorization.status, 'NOT_REQUIRED');
    assert.equal(okRes.layers.restartPersistence.status, 'NOT_REQUIRED');

    // Separate validly approved mutated candidate MUST fail functional unit & API checks
    const mutRes = await runBackendVerification({
      projectId: mutated.trustedContext.projectId,
      candidateId: mutated.trustedContext.candidateId,
      candidateRevision: mutated.trustedContext.candidateRevision,
      candidateDir: mutated.dir,
      manifest: mutated.manifest,
      filesMap: mutated.filesMap,
      architecture: mutated.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: mutated.spec,
      trustedContext: mutated.trustedContext,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(mutRes.ok, false);
    assert.equal(mutRes.status, 'FAIL');
    assert.equal(mutRes.layers.backendUnit.status, 'FAIL');
    assert.equal(mutRes.layers.apiIntegration.status, 'FAIL');
  } finally {
    b.cleanup();
    mutated.cleanup();
  }
});
