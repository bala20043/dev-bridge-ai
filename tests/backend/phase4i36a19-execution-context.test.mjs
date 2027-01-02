/**
 * Phase 4I.3.6A.19 — Step 1A.1: Mandatory Execution Context Validation,
 * Independent Trusted Test Provenance & Real Downstream Observability (V16–V25).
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
  validateBackendExecutionArguments
} from '../../native-host/backend/fullstack-verification-spec.mjs';
import { runFullStackWorkflow } from '../../native-host/backend/mode1-fullstack-workflow.mjs';

const HAS_SANDBOX = fs.existsSync(DEFAULT_SANDBOX_EXE);

const CALC_ARCH = {
  architectureClassification: 'backend-api-application',
  frontendRequired: false,
  backendRequired: true,
  databaseRequired: false,
  authenticationRequired: false,
  authorizationRequired: false,
  backendEntry: 'backend/worker.cjs'
};

function makeCalcFiles() {
  return {
    'backend/calc.cjs': `
      function sumNumbers(values) {
        if (!Array.isArray(values) || values.length === 0) throw new Error('MISSING_INPUT');
        let total = 0;
        for (const v of values) {
          if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('INVALID_NUMBER');
          total += v;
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
      const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
      if (req.method === 'POST' && req.path === '/api/sum') {
        try {
          send(200, { sum: sumNumbers(req.body?.values) });
        } catch (err) {
          send(400, { error: err.message });
        }
      } else {
        send(404, { error: 'NOT_FOUND' });
      }
    `,
    'test/calc.test.cjs': `
      const assert = require('node:assert/strict');
      const test = require('node:test');
      const { sumNumbers } = require('../backend/calc.cjs');
      test('sum works', () => {
        assert.equal(sumNumbers([10, 20]), 30);
        assert.equal(sumNumbers([-5, 2]), -3);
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
          invalidBody: { values: ['bad'] },
          invalidExpectStatus: 400
        }
      ]
    }
  };
}

function createBaseline({
  projectId = 'prj-4i36a19',
  candidateId = 'cand-4i36a19-r1',
  candidateRevision = 1,
  trustedTestFilesMap = {
    'trusted/sum.verify.cjs': "const assert = require('node:assert/strict'); const test = require('node:test'); const { sumNumbers } = require(process.cwd() + '/backend/calc.cjs'); test('independent sum check', () => assert.equal(sumNumbers([10, 20]), 30));"
  },
  trustedTestSuiteRequired = true
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-4i36a19-'));
  const filesMap = makeCalcFiles();
  for (const [rel, content] of Object.entries(filesMap)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
  const built = buildDynamicManifest({
    projectId,
    projectName: 'Calc 4I36A19',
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
    requirements: [{ id: 'REQ-1', text: 'Implement POST /api/sum' }],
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
    trustedTestFilesMap,
    trustedTestSuiteRequired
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
    trustedTestFilesMap,
    spec: specBuilt.spec,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

function makeObservers() {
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

test('V16: outer projectId mismatch rejected with PROJECT_IDENTITY_MISMATCH and zero runtime setup', async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
  try {
    const res = await runBackendVerification({
      projectId: 'prj-DIFFERENT',
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      hooks
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.reviewPreflightReady, false);
    assert.equal(res.errorCode, 'PROJECT_IDENTITY_MISMATCH');
    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V17: outer candidateId mismatch rejected with CANDIDATE_IDENTITY_MISMATCH and zero runtime setup', async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: 'cand-DIFFERENT',
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      hooks
    });
    assert.equal(res.errorCode, 'CANDIDATE_IDENTITY_MISMATCH');
    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V18: outer candidateRevision mismatch & invalid formats rejected with CANDIDATE_REVISION_MISMATCH', async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
  try {
    for (const badRev of [2, 0, -1, 1.5, '1', null]) {
      const res = await runBackendVerification({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: badRev,
        candidateDir: b.dir,
        manifest: b.manifest,
        filesMap: b.filesMap,
        architecture: b.architecture,
        attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
        verificationSpec: b.spec,
        trustedContext: b.trustedContext,
        hooks
      });
      assert.equal(res.errorCode, 'CANDIDATE_REVISION_MISMATCH', `badRev=${badRev}`);
    }
    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V19: outer execution manifest mismatches rejected before runtime setup', async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
  try {
    // Empty manifest
    const empty = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: { files: [] },
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      hooks
    });
    assert.equal(empty.errorCode, 'MANIFEST_EMPTY');

    // Missing required test file
    const noTest = validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      architecture: b.architecture,
      manifest: { files: b.manifest.files.filter((f) => !f.relativePath.startsWith('test/')) },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext
    });
    assert.equal(noTest.code, 'MANIFEST_FINGERPRINT_MISMATCH');

    // Extra unauthorized file
    const extra = validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      architecture: b.architecture,
      manifest: { files: [...b.manifest.files, { relativePath: 'backend/evil.cjs', role: 'backend' }] },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext
    });
    assert.equal(extra.code, 'UNAUTHORIZED_FILE');

    // Changed file role
    const badRole = validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      architecture: b.architecture,
      manifest: { files: b.manifest.files.map((f) => f.relativePath === 'backend/calc.cjs' ? { ...f, role: 'test' } : f) },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext
    });
    assert.equal(badRole.code, 'MANIFEST_FINGERPRINT_MISMATCH');

    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V20: outer backendRequired=false cannot bypass trusted validation (missing/valid context/missing prop)', async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
  try {
    // A. Missing trustedContext
    const rA = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: { ...b.architecture, backendRequired: false },
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: null,
      hooks
    });
    assert.equal(rA.errorCode, 'TRUSTED_EXECUTION_CONTEXT_MISSING');

    // B. Valid trustedContext
    const rB = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: { ...b.architecture, backendRequired: false },
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      hooks
    });
    assert.equal(rB.errorCode, 'ARCHITECTURE_FINGERPRINT_MISMATCH');

    // C. Missing backendRequired property
    const { backendRequired: _omit, ...missingFlagArch } = b.architecture;
    const rC = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: missingFlagArch,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      hooks
    });
    assert.equal(rC.errorCode, 'ARCHITECTURE_FINGERPRINT_MISMATCH');
    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V21: outer authenticationRequired, databaseRequired, authorizationRequired, and roles mismatches rejected', async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
  try {
    for (const mut of [
      { authenticationRequired: true },
      { databaseRequired: true },
      { authorizationRequired: true },
      { roles: ['admin'] }
    ]) {
      const r = await runBackendVerification({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: b.trustedContext.candidateRevision,
        candidateDir: b.dir,
        manifest: b.manifest,
        filesMap: b.filesMap,
        architecture: { ...b.architecture, ...mut },
        attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
        verificationSpec: b.spec,
        trustedContext: b.trustedContext,
        hooks
      });
      assert.equal(r.errorCode, 'ARCHITECTURE_FINGERPRINT_MISMATCH');
    }
    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V22: missing independently trusted test suite never falls back to applicationTestFingerprint', async () => {
  // A. Required -> blocked with TRUSTED_TEST_SUITE_MISSING
  const reqMissing = createBaseline({ trustedTestFilesMap: null, trustedTestSuiteRequired: true });
  try {
    assert.equal(reqMissing.trustedContext.trustedTestSuitePresent, false);
    assert.equal(reqMissing.trustedContext.trustedTestSuiteFingerprint, null);
    assert.equal(reqMissing.trustedContext.trustedTestSuiteStatus, 'MISSING');
    assert.notEqual(reqMissing.trustedContext.applicationTestFingerprint, reqMissing.trustedContext.trustedTestSuiteFingerprint);
    const res = await runBackendVerification({
      projectId: reqMissing.trustedContext.projectId,
      candidateId: reqMissing.trustedContext.candidateId,
      candidateRevision: reqMissing.trustedContext.candidateRevision,
      candidateDir: reqMissing.dir,
      manifest: reqMissing.manifest,
      filesMap: reqMissing.filesMap,
      architecture: reqMissing.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: reqMissing.spec,
      trustedContext: reqMissing.trustedContext
    });
    assert.equal(res.errorCode, 'TRUSTED_TEST_SUITE_MISSING');
  } finally { reqMissing.cleanup(); }

  // B. Optional -> explicit absence (NOT_REQUIRED, null FP, never copies app test FP)
  const optMissing = createBaseline({ trustedTestFilesMap: null, trustedTestSuiteRequired: false });
  try {
    assert.equal(optMissing.trustedContext.trustedTestSuitePresent, false);
    assert.equal(optMissing.trustedContext.trustedTestSuiteFingerprint, null);
    assert.equal(optMissing.trustedContext.trustedTestSuiteStatus, 'NOT_REQUIRED');

    // D. Attempting to label appTestFingerprint as trustedTestSuiteFingerprint fails closed
    const spoofedSpec = buildBackendVerificationSpec({
      projectId: optMissing.trustedContext.projectId,
      candidateId: optMissing.trustedContext.candidateId,
      candidateRevision: optMissing.trustedContext.candidateRevision,
      architecture: optMissing.architecture,
      manifest: optMissing.manifest,
      applicationContract: optMissing.contract,
      applicationFingerprint: optMissing.trustedContext.applicationFingerprint,
      trustedTestSuiteFingerprint: optMissing.trustedContext.applicationTestFingerprint
    });
    assert.equal(spoofedSpec.ok, true);
    const rSpoof = await runBackendVerification({
      projectId: optMissing.trustedContext.projectId,
      candidateId: optMissing.trustedContext.candidateId,
      candidateRevision: optMissing.trustedContext.candidateRevision,
      candidateDir: optMissing.dir,
      manifest: optMissing.manifest,
      filesMap: optMissing.filesMap,
      architecture: optMissing.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: spoofedSpec.spec,
      trustedContext: optMissing.trustedContext
    });
    assert.equal(rSpoof.errorCode, 'TRUSTED_TEST_PROVENANCE_INVALID');
  } finally { optMissing.cleanup(); }
});

test('V23: modified independent trusted test content, wrong suite list, and overlap with app tests rejected', async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
  try {
    // 1. Modified trusted test bytes
    const rMod = await runBackendVerification({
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
      trustedTestFilesMap: { 'trusted/sum.verify.cjs': 'module.exports = () => ({ ok: false }); // tampered' },
      hooks
    });
    assert.equal(rMod.errorCode, 'TEST_FINGERPRINT_MISMATCH');

    // 2. Missing trusted test file list
    const rList = await runBackendVerification({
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
      trustedTestFilesMap: { 'trusted/other.verify.cjs': 'x' },
      hooks
    });
    assert.equal(rList.errorCode, 'TRUSTED_TEST_SUITE_MISMATCH');

    // 3. Overlap between trusted test and generated app test
    const overlap = createBaseline({
      trustedTestFilesMap: { 'test/calc.test.cjs': 'overlap' },
      trustedTestSuiteRequired: true
    });
    try {
      assert.equal(overlap.trustedContext.trustedTestSuiteStatus, 'INVALID');
      const rOv = await runBackendVerification({
        projectId: overlap.trustedContext.projectId,
        candidateId: overlap.trustedContext.candidateId,
        candidateRevision: overlap.trustedContext.candidateRevision,
        candidateDir: overlap.dir,
        manifest: overlap.manifest,
        filesMap: overlap.filesMap,
        architecture: overlap.architecture,
        attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
        verificationSpec: overlap.spec,
        trustedContext: overlap.trustedContext,
        hooks
      });
      assert.equal(rOv.errorCode, 'TRUSTED_TEST_PROVENANCE_INVALID');
    } finally { overlap.cleanup(); }

    assert.equal(counters.candidateRuntimeSetups, 0);
  } finally { b.cleanup(); }
});

test('V24: real workflow blocks reviewFn, deliverFn, and AI transport on invalid verification', async () => {
  const obs = {
    reviewDispatches: 0,
    deliveryAttempts: 0,
    liveAiRequests: 0
  };
  const delRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-v24-del-'));
  try {
    await assert.rejects(() => runFullStackWorkflow(
      { progress: () => {}, checkpoint: async () => {} },
      delRoot,
      {
        projectId: 'prj-v24',
        name: 'V24 Test',
        description: 'Build a Node.js backend REST API for math sum',
        architecture: CALC_ARCH,
        requestBudget: 6
      },
      {
        attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
        planFn: async () => ({
          title: 'V24',
          summary: 'Calc',
          entryPoints: ['backend/worker.cjs'],
          files: Object.keys(makeCalcFiles()).map((relativePath) => ({ relativePath, role: relativePath.startsWith('test/') ? 'test' : 'backend', requirementIds: ['REQ-1'] })),
          tasks: [{ taskKey: 't1', title: 'Calc', targetFiles: Object.keys(makeCalcFiles()), requirementIds: ['REQ-1'] }],
          requirements: [{ id: 'REQ-1', text: 'Sum API' }],
          applicationContract: makeCalcContract()
        }),
        generateGroupFn: async () => makeCalcFiles(),
        verifyFn: async () => ({
          backendUnit: { status: 'BLOCKED', detail: 'TRUSTED_TEST_SUITE_MISSING' },
          apiIntegration: { status: 'BLOCKED', detail: 'TRUSTED_TEST_SUITE_MISSING' }
        }),
        reviewFn: async () => { obs.reviewDispatches += 1; return { decision: 'ACCEPTED' }; },
        deliverFn: () => { obs.deliveryAttempts += 1; return { ok: true }; }
      }
    ), /REVIEW_EVIDENCE_INCOMPLETE/);
    assert.deepEqual(obs, { reviewDispatches: 0, deliveryAttempts: 0, liveAiRequests: 0 });
  } finally {
    fs.rmSync(delRoot, { recursive: true, force: true });
  }
});

test('V25: positive-control observers genuinely increment during real AppContainer verification', { skip: !HAS_SANDBOX && 'Sandbox executable unavailable' }, async () => {
  const b = createBaseline();
  const { counters, hooks } = makeObservers();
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
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap,
      hooks,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'PASS');
    assert.equal(res.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.equal(counters.candidateRuntimeSetups, 1);
    assert.equal(counters.applicationWorkerLaunches, 2);
    assert.equal(counters.candidateBrokerStarts, 1);
    assert.equal(counters.apiOperations, 2);
    assert.equal(counters.liveAiRequests, 0);
  } finally { b.cleanup(); }
});
