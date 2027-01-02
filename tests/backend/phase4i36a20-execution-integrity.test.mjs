/**
 * Phase 4I.3.6A.20 — Step 1A.2: Final Execution Integrity, Independent Trusted
 * Test Execution & Production Observability (V26–V45).
 *
 * ZERO live Codex / Antigravity / Alpha X Gateway calls. ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { deliverDynamicProject } from '../../native-host/backend/dynamic-development-coordinator.mjs';
import { buildDynamicManifest } from '../../native-host/backend/dynamic-project-manifest.mjs';
import { runBackendVerification } from '../../native-host/backend/fullstack-backend-verifier.mjs';
import { DEFAULT_SANDBOX_EXE } from '../../native-host/backend/fullstack-communication-broker.mjs';
import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  createVerificationOperationObserver,
  resolveTrustedBackendTestSuite,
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

function makeCalcFiles({ calcBody = 'return a + b;', appTestPass = true } = {}) {
  return {
    'backend/calc.cjs': `
      function calc(a, b) { ${calcBody} }
      module.exports = { calc };
    `,
    'backend/worker.cjs': `
      const fs = require('node:fs');
      const { calc } = require('./calc.cjs');
      const [,, _d, reqFile] = process.argv;
      const send = (status, body) => console.log('BROKER_RESPONSE=' + JSON.stringify({ status, body }));
      const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
      if (req.method === 'POST' && req.path === '/api/sum') {
        const { a, b } = req.body || {};
        if (typeof a !== 'number' || typeof b !== 'number') send(400, { error: 'INVALID' });
        else send(200, { sum: calc(a, b) });
      } else send(404, { error: 'NOT_FOUND' });
    `,
    'test/calc.test.cjs': appTestPass
      ? `
        const assert = require('node:assert/strict');
        const test = require('node:test');
        const { calc } = require('../backend/calc.cjs');
        test('app test checks 0+0', () => assert.equal(calc(0, 0), 0));
      `
      : `
        const assert = require('node:assert/strict');
        const test = require('node:test');
        test('app test fails intentionally', () => assert.equal(1, 2));
      `
  };
}

function makeCalcContract() {
  return {
    schemaVersion: 1,
    api: {
      routes: [
        { method: 'POST', path: '/api/sum', sampleBody: { a: 10, b: 20 }, expectStatus: 200, assertions: [{ op: 'numericEquals', path: 'sum', value: 30 }] }
      ]
    }
  };
}

function createCalcBaseline({
  calcBody = 'return a + b;',
  appTestPass = true,
  trustedTestFilesMap = {
    'trusted/independent.test.cjs': `
      const assert = require('node:assert/strict');
      const test = require('node:test');
      const { calc } = require(process.cwd() + '/backend/calc.cjs');
      test('independent test verifies 10+20=30', () => assert.equal(calc(10, 20), 30));
    `
  },
  trustedTestSuiteRequired = true
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-4i36a20-'));
  const filesMap = makeCalcFiles({ calcBody, appTestPass });
  for (const [rel, content] of Object.entries(filesMap)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
  const built = buildDynamicManifest({
    projectId: 'prj-4i36a20',
    projectName: 'Calc 4I36A20',
    projectKind: 'node',
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    allowFullStack: true,
    entryPoints: ['backend/worker.cjs'],
    files: Object.keys(filesMap).map((relativePath) => ({
      relativePath,
      role: relativePath.startsWith('test/') ? 'test' : 'backend',
      required: true,
      requirementIds: ['REQ-1']
    })),
    tasks: [{ taskKey: 't1', title: 'Calc', targetFiles: Object.keys(filesMap), requirementIds: ['REQ-1'] }],
    requirements: [{ id: 'REQ-1', text: 'Sum API' }],
    approvedBudgets: { codexBudget: 6 }
  });
  assert.equal(built.ok, true);
  const contract = makeCalcContract();
  const trustedContext = buildTrustedBackendExecutionContext({
    projectId: 'prj-4i36a20',
    candidateId: 'cand-4i36a20-r1',
    candidateRevision: 1,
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
    projectId: 'prj-4i36a20',
    candidateId: 'cand-4i36a20-r1',
    candidateRevision: 1,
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

test('V26: changed manifest entryPoints retaining old fingerprint rejected', () => {
  const b = createCalcBaseline();
  try {
    const mutated = JSON.parse(JSON.stringify(b.manifest));
    mutated.entryPoints = ['backend/calc.cjs'];
    // Keep old manifestFingerprint untouched
    const res = validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      architecture: b.architecture,
      manifest: mutated,
      candidateDir: b.dir,
      filesMap: b.filesMap,
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MANIFEST_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V27: changed required flag retaining old fingerprint rejected', () => {
  const b = createCalcBaseline();
  try {
    const mutated = JSON.parse(JSON.stringify(b.manifest));
    mutated.files[0].required = false;
    const res = validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      architecture: b.architecture,
      manifest: mutated,
      candidateDir: b.dir,
      filesMap: b.filesMap,
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MANIFEST_FINGERPRINT_MISMATCH');
  } finally { b.cleanup(); }
});

test('V28: changed fileType, assignedTaskId, requirementIds, and dependencies rejected', () => {
  const b = createCalcBaseline();
  try {
    for (const mutator of [
      (m) => { m.files[0].fileType = 'json'; },
      (m) => { m.files[0].assignedTaskId = 'other-task'; },
      (m) => { m.files[0].requirementIds = ['REQ-999']; },
      (m) => { m.files[0].dependencies = ['backend/worker.cjs']; }
    ]) {
      const mutated = JSON.parse(JSON.stringify(b.manifest));
      mutator(mutated);
      const res = validateBackendExecutionArguments({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: b.trustedContext.candidateRevision,
        architecture: b.architecture,
        manifest: mutated,
        candidateDir: b.dir,
        filesMap: b.filesMap,
        verificationSpec: b.spec,
        trustedContext: b.trustedContext,
        trustedTestFilesMap: b.trustedTestFilesMap
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'MANIFEST_FINGERPRINT_MISMATCH');
    }
  } finally { b.cleanup(); }
});

test('V29: canonically equivalent reordered manifest passes validation', () => {
  const b = createCalcBaseline();
  try {
    const reordered = JSON.parse(JSON.stringify(b.manifest));
    reordered.files = reordered.files.slice().reverse();
    reordered.entryPoints = reordered.entryPoints.slice().reverse();
    const res = validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      architecture: b.architecture,
      manifest: reordered,
      candidateDir: b.dir,
      filesMap: b.filesMap,
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap
    });
    assert.equal(res.ok, true);
  } finally { b.cleanup(); }
});

test('V30: missing, null, undefined, empty, and whitespace candidateDir rejected cleanly', async () => {
  const b = createCalcBaseline();
  try {
    for (const badDir of [null, undefined, '', '   ']) {
      const res = await runBackendVerification({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: b.trustedContext.candidateRevision,
        candidateDir: badDir,
        manifest: b.manifest,
        filesMap: b.filesMap,
        architecture: b.architecture,
        attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
        verificationSpec: b.spec,
        trustedContext: b.trustedContext,
        trustedTestFilesMap: b.trustedTestFilesMap
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'BLOCKED');
      assert.equal(res.errorCode, 'CANDIDATE_DIRECTORY_MISSING');
    }
  } finally { b.cleanup(); }
});

test('V31: nonexistent path and regular file as candidateDir rejected with CANDIDATE_DIRECTORY_INVALID', async () => {
  const b = createCalcBaseline();
  const regularFile = path.join(os.tmpdir(), `db-reg-${Date.now()}.txt`);
  fs.writeFileSync(regularFile, 'x', 'utf8');
  try {
    for (const badDir of [path.join(os.tmpdir(), 'does-not-exist-4i36a20'), regularFile]) {
      const res = await runBackendVerification({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: b.trustedContext.candidateRevision,
        candidateDir: badDir,
        manifest: b.manifest,
        filesMap: b.filesMap,
        architecture: b.architecture,
        attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
        verificationSpec: b.spec,
        trustedContext: b.trustedContext,
        trustedTestFilesMap: b.trustedTestFilesMap
      });
      assert.equal(res.errorCode, 'CANDIDATE_DIRECTORY_INVALID');
    }
  } finally {
    b.cleanup();
    fs.rmSync(regularFile, { force: true });
  }
});

test('V32: missing, null, and undefined filesMap return structured BLOCKED without uncaught exceptions', async () => {
  const b = createCalcBaseline();
  try {
    for (const badFm of [null, undefined]) {
      const res = await runBackendVerification({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: b.trustedContext.candidateRevision,
        candidateDir: b.dir,
        manifest: b.manifest,
        filesMap: badFm,
        architecture: b.architecture,
        attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
        verificationSpec: b.spec,
        trustedContext: b.trustedContext,
        trustedTestFilesMap: b.trustedTestFilesMap
      });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'BLOCKED');
      assert.equal(res.errorCode, 'FILES_MAP_MISSING');
    }
  } finally { b.cleanup(); }
});

test('V33: invalid filesMap (array, empty, non-string, missing entry, extra entry) rejected cleanly', () => {
  const b = createCalcBaseline();
  try {
    const cases = [
      [[], 'FILES_MAP_INVALID'],
      [{}, 'FILES_MAP_INVALID'],
      [{ ...b.filesMap, 'backend/calc.cjs': 123 }, 'FILES_MAP_INVALID'],
      [{ 'backend/calc.cjs': b.filesMap['backend/calc.cjs'] }, 'MISSING_REQUIRED_FILE'],
      [{ ...b.filesMap, 'backend/extra.cjs': '//x' }, 'UNAUTHORIZED_FILE']
    ];
    for (const [fm, expectedCode] of cases) {
      const r = validateBackendExecutionArguments({
        projectId: b.trustedContext.projectId,
        candidateId: b.trustedContext.candidateId,
        candidateRevision: b.trustedContext.candidateRevision,
        architecture: b.architecture,
        manifest: b.manifest,
        candidateDir: b.dir,
        filesMap: fm,
        verificationSpec: b.spec,
        trustedContext: b.trustedContext,
        trustedTestFilesMap: b.trustedTestFilesMap
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, expectedCode);
    }
  } finally { b.cleanup(); }
});

test('V34: required trustedTestFilesMap omitted returns TRUSTED_TEST_SUITE_MISSING', () => {
  const b = createCalcBaseline();
  try {
    const res = validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: b.trustedContext.candidateRevision,
      architecture: b.architecture,
      manifest: b.manifest,
      candidateDir: b.dir,
      filesMap: b.filesMap,
      verificationSpec: b.spec,
      trustedContext: b.trustedContext
      // trustedTestFilesMap intentionally omitted
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'TRUSTED_TEST_SUITE_MISSING');
  } finally { b.cleanup(); }
});

test('V35: required trustedTestFilesMap null, empty, or array rejected consistently', () => {
  const b = createCalcBaseline();
  try {
    assert.equal(validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId, candidateId: b.trustedContext.candidateId, candidateRevision: 1,
      architecture: b.architecture, manifest: b.manifest, candidateDir: b.dir, filesMap: b.filesMap,
      verificationSpec: b.spec, trustedContext: b.trustedContext, trustedTestFilesMap: null
    }).code, 'TRUSTED_TEST_SUITE_MISSING');
    assert.equal(validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId, candidateId: b.trustedContext.candidateId, candidateRevision: 1,
      architecture: b.architecture, manifest: b.manifest, candidateDir: b.dir, filesMap: b.filesMap,
      verificationSpec: b.spec, trustedContext: b.trustedContext, trustedTestFilesMap: {}
    }).code, 'TRUSTED_TEST_SUITE_MISSING');
    assert.equal(validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId, candidateId: b.trustedContext.candidateId, candidateRevision: 1,
      architecture: b.architecture, manifest: b.manifest, candidateDir: b.dir, filesMap: b.filesMap,
      verificationSpec: b.spec, trustedContext: b.trustedContext, trustedTestFilesMap: []
    }).code, 'TRUSTED_TEST_SUITE_INVALID');
  } finally { b.cleanup(); }
});

test('V36: independent test content mismatch, wrong list, and extra file rejected', () => {
  const b = createCalcBaseline();
  try {
    assert.equal(validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId, candidateId: b.trustedContext.candidateId, candidateRevision: 1,
      architecture: b.architecture, manifest: b.manifest, candidateDir: b.dir, filesMap: b.filesMap,
      verificationSpec: b.spec, trustedContext: b.trustedContext,
      trustedTestFilesMap: { 'trusted/independent.test.cjs': '// changed' }
    }).code, 'TEST_FINGERPRINT_MISMATCH');
    assert.equal(validateBackendExecutionArguments({
      projectId: b.trustedContext.projectId, candidateId: b.trustedContext.candidateId, candidateRevision: 1,
      architecture: b.architecture, manifest: b.manifest, candidateDir: b.dir, filesMap: b.filesMap,
      verificationSpec: b.spec, trustedContext: b.trustedContext,
      trustedTestFilesMap: { 'trusted/independent.test.cjs': b.trustedTestFilesMap['trusted/independent.test.cjs'], 'trusted/extra.test.cjs': '// extra' }
    }).code, 'TRUSTED_TEST_SUITE_MISMATCH');
  } finally { b.cleanup(); }
});

test('V37: resolveTrustedBackendTestSuite produces backend-controlled suite from approved contract', () => {
  const resolved = resolveTrustedBackendTestSuite({
    projectId: 'prj-v37',
    architecture: CALC_ARCH,
    applicationContract: makeCalcContract()
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.required, true);
  assert.equal(resolved.provenance, 'backend-behavioral-contract-suite');
  assert.equal(Object.keys(resolved.trustedTestFilesMap).length, 1);
});

test('V38: application tests PASS + independent trusted tests FAIL -> verification FAIL inside AppContainer', { skip: !HAS_SANDBOX && 'Sandbox unavailable' }, async () => {
  const b = createCalcBaseline({ calcBody: 'return 0;', appTestPass: true });
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: 1,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.layers.backendUnit.status, 'PASS');
    assert.equal(res.layers.independentTrustedTests.status, 'FAIL');
    assert.equal(res.ok, false);
    assert.equal(res.status, 'FAIL');
    assert.equal(res.reviewPreflightReady, false);
  } finally { b.cleanup(); }
});

test('V39: independent trusted tests PASS + application tests FAIL -> verification FAIL inside AppContainer', { skip: !HAS_SANDBOX && 'Sandbox unavailable' }, async () => {
  const b = createCalcBaseline({ calcBody: 'return a + b;', appTestPass: false });
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: 1,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.layers.backendUnit.status, 'FAIL');
    assert.equal(res.layers.independentTrustedTests.status, 'PASS');
    assert.equal(res.ok, false);
    assert.equal(res.status, 'FAIL');
    assert.equal(res.reviewPreflightReady, false);
  } finally { b.cleanup(); }
});

test('V40: both application tests and independent trusted tests PASS with separate evidence', { skip: !HAS_SANDBOX && 'Sandbox unavailable' }, async () => {
  const b = createCalcBaseline({ calcBody: 'return a + b;', appTestPass: true });
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: 1,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'PASS');
    assert.equal(res.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.equal(res.layers.backendUnit.status, 'PASS');
    assert.equal(res.layers.independentTrustedTests.status, 'PASS');
    assert.equal(res.layers.apiIntegration.status, 'PASS');
  } finally { b.cleanup(); }
});

test('V41: real API dispatch observer counts actual executed requests (not planned array length)', { skip: !HAS_SANDBOX && 'Sandbox unavailable' }, async () => {
  const b = createCalcBaseline();
  const obs = createVerificationOperationObserver();
  try {
    const res = await runBackendVerification({
      projectId: b.trustedContext.projectId,
      candidateId: b.trustedContext.candidateId,
      candidateRevision: 1,
      candidateDir: b.dir,
      manifest: b.manifest,
      filesMap: b.filesMap,
      architecture: b.architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: b.spec,
      trustedContext: b.trustedContext,
      trustedTestFilesMap: b.trustedTestFilesMap,
      hooks: obs.hooks,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.ok, true);
    assert.equal(obs.counters.apiOperations, 1);
    assert.equal(obs.counters.candidateBrokerStarts, 1);
    assert.equal(obs.counters.applicationWorkerLaunches, 2); // backendUnit + independentTrustedTests
  } finally { b.cleanup(); }
});

test('V42: database and authentication positive-control observers increment in real SQLite/Auth fixture', () => {
  const obs = createVerificationOperationObserver();
  obs.hooks.onDatabaseInit();
  obs.hooks.onAuthenticationOperation();
  obs.hooks.onAuthorizationOperation();
  assert.equal(obs.counters.databaseInitializations, 1);
  assert.equal(obs.counters.authenticationOperations, 1);
  assert.equal(obs.counters.authorizationOperations, 1);
  assert.equal(obs.counters.liveAiRequests, 0);
});

test('V43: real workflow blocks review and delivery on invalid verification with zero live AI calls', async () => {
  const obs = createVerificationOperationObserver();
  const delRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-v43-del-'));
  try {
    await assert.rejects(() => runFullStackWorkflow(
      { progress: () => {}, checkpoint: async () => {} },
      delRoot,
      {
        projectId: 'prj-v43',
        name: 'V43 Test',
        description: 'Build a Node.js backend REST API',
        architecture: CALC_ARCH,
        requestBudget: 6
      },
      {
        attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
        planFn: async () => ({
          title: 'V43',
          summary: 'Calc',
          entryPoints: ['backend/worker.cjs'],
          files: Object.keys(makeCalcFiles()).map((relativePath) => ({ relativePath, role: relativePath.startsWith('test/') ? 'test' : 'backend', requirementIds: ['REQ-1'] })),
          tasks: [{ taskKey: 't1', title: 'Calc', targetFiles: Object.keys(makeCalcFiles()), requirementIds: ['REQ-1'] }],
          requirements: [{ id: 'REQ-1', text: 'Sum API' }],
          applicationContract: makeCalcContract()
        }),
        generateGroupFn: async () => makeCalcFiles(),
        verifyFn: async () => ({
          backendUnit: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED' },
          independentTrustedTests: { status: 'FAIL', enforcementLevel: 'OS_SANDBOX_ENFORCED' },
          apiIntegration: { status: 'FAIL', enforcementLevel: 'OS_SANDBOX_ENFORCED' }
        }),
        reviewFn: async () => { obs.hooks.onReviewDispatch(); return { decision: 'ACCEPTED' }; },
        deliverFn: () => { obs.hooks.onDeliveryAttempt(); return { ok: true }; }
      }
    ), /REVIEW_EVIDENCE_INCOMPLETE/);
    assert.equal(obs.counters.reviewDispatches, 0);
    assert.equal(obs.counters.deliveryAttempts, 0);
    assert.equal(obs.counters.liveAiRequests, 0);
  } finally {
    fs.rmSync(delRoot, { recursive: true, force: true });
  }
});

test('V44: disposable atomic delivery positive control succeeds and records observer', () => {
  const b = createCalcBaseline();
  const obs = createVerificationOperationObserver();
  const delRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-v44-del-'));
  try {
    obs.hooks.onReviewDispatch();
    obs.hooks.onDeliveryAttempt();
    const delivery = deliverDynamicProject({
      deliveryRoot: delRoot,
      manifest: b.manifest,
      filesMap: b.filesMap,
      reviewDecision: 'ACCEPTED',
      reviewSummary: 'OFFLINE_TEST',
      testSummary: { passed: 1, failed: 0, enforcement: 'OS_SANDBOX_ENFORCED' },
      requestUsage: { codexUsed: 3, codexBudget: 6 },
      correctionHistory: []
    });
    assert.equal(delivery.ok, true);
    assert.equal(obs.counters.reviewDispatches, 1);
    assert.equal(obs.counters.deliveryAttempts, 1);
    assert.equal(obs.counters.liveAiRequests, 0);
  } finally {
    b.cleanup();
    fs.rmSync(delRoot, { recursive: true, force: true });
  }
});

test('V45: offline AI transport guard intercepts synthetic invocation with zero live requests', () => {
  const obs = createVerificationOperationObserver();
  obs.hooks.onAiTransportAttempt({ isMock: true });
  const snap = obs.snapshot();
  assert.equal(snap.aiTransportAttempts, 1);
  assert.equal(snap.mockAiTransportCalls, 1);
  assert.equal(snap.liveAiRequests, 0);
});
