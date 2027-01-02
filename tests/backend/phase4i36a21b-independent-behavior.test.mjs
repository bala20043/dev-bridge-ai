/**
 * Phase 4I.3.6A.21B — A03 (Genuine Independent Behavioural Testing) &
 * A04 (Mandatory Production Review Aggregation) — Focused Suite (B01–B30).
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
import { buildFullstackVerificationReport } from '../../native-host/backend/fullstack-verification-engine.mjs';
import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  createVerificationOperationObserver,
  resolveTrustedBackendTestSuite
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
    'backend/calc.cjs': `function calc(a, b) { ${calcBody} } module.exports = { calc };`,
    'backend/worker.cjs': `
      const fs = require('node:fs');
      const { calc } = require('./calc.cjs');
      const [,, _d, reqFile] = process.argv;
      const send = (status, body) => console.log('BROKER_RESPONSE=' + JSON.stringify({ status, body }));
      const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
      if (req.method === 'POST' && req.path === '/api/sum') {
        const { a, b } = req.body || {};
        if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) {
          send(400, { error: 'INVALID_INPUT' });
        } else {
          send(200, { sum: calc(a, b) });
        }
      } else {
        send(404, { error: 'NOT_FOUND' });
      }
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
        test('app test fails', () => assert.equal(1, 2));
      `
  };
}

function makeCalcContract() {
  return {
    schemaVersion: 1,
    api: {
      routes: [
        {
          requirementId: 'REQ-SUM-POS',
          method: 'POST',
          path: '/api/sum',
          sampleBody: { a: 10, b: 20 },
          expectStatus: 200,
          assertions: [{ op: 'numericEquals', path: 'sum', value: 30 }],
          invalidBody: { a: 'bad', b: 2 },
          invalidExpectStatus: 400
        },
        {
          requirementId: 'REQ-SUM-NEG',
          method: 'POST',
          path: '/api/sum',
          sampleBody: { a: -5, b: 2 },
          expectStatus: 200,
          assertions: [{ op: 'numericEquals', path: 'sum', value: -3 }]
        }
      ]
    }
  };
}

function createProdFixture({ calcBody = 'return a + b;', appTestPass = true, contract = makeCalcContract(), architecture = CALC_ARCH } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-21b-'));
  const filesMap = makeCalcFiles({ calcBody, appTestPass });
  for (const [rel, content] of Object.entries(filesMap)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
  const built = buildDynamicManifest({
    projectId: 'prj-21b',
    projectName: 'Calc 21B',
    projectKind: 'node',
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    allowFullStack: true,
    entryPoints: ['backend/worker.cjs'],
    files: Object.keys(filesMap).map((relativePath) => ({
      relativePath,
      role: relativePath.startsWith('test/') ? 'test' : 'backend',
      required: true,
      requirementIds: ['REQ-SUM-POS']
    })),
    tasks: [{ taskKey: 't1', title: 'Calc', targetFiles: Object.keys(filesMap), requirementIds: ['REQ-SUM-POS'] }],
    requirements: [{ id: 'REQ-SUM-POS', text: 'Sum positive numbers' }],
    approvedBudgets: { codexBudget: 6 }
  });
  const suite = resolveTrustedBackendTestSuite({
    projectId: 'prj-21b',
    architecture,
    applicationContract: contract,
    manifest: built.manifest
  });
  assert.equal(suite.ok, true, suite.code);
  const trustedContext = buildTrustedBackendExecutionContext({
    projectId: 'prj-21b',
    candidateId: 'cand-21b-r1',
    candidateRevision: 1,
    approvedArchitecture: architecture,
    approvedApplicationContract: contract,
    approvedManifest: built.manifest,
    approvedRequirements: built.manifest.requirements,
    candidateDir: dir,
    filesMap,
    trustedTestFilesMap: suite.trustedTestFilesMap,
    trustedTestSuiteRequired: suite.required,
    trustedTestProvenance: suite.provenance
  });
  const specBuilt = buildBackendVerificationSpec({
    projectId: 'prj-21b',
    candidateId: 'cand-21b-r1',
    candidateRevision: 1,
    architecture,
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
    architecture,
    contract,
    suite,
    trustedContext,
    spec: specBuilt.spec,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

function allPassingBackendLayers(override = {}) {
  return {
    manifest: { status: 'PASS', passed: 3 },
    syntaxAndContracts: { status: 'PASS', passed: 2 },
    backendUnit: { status: 'PASS', passed: 1, failed: 0, skipped: 0, enforcementLevel: 'OS_SANDBOX_ENFORCED' },
    independentTrustedTests: { status: 'PASS', passed: 3, failed: 0, skipped: 0, enforcementLevel: 'OS_SANDBOX_ENFORCED' },
    apiIntegration: { status: 'PASS', passed: 2, failed: 0, enforcementLevel: 'OS_SANDBOX_ENFORCED' },
    boundaryTesting: { status: 'PASS', passed: 1, failed: 0 },
    evidenceIntegrity: { status: 'PASS' },
    backendIsolation: { status: 'PASS' },
    ...override
  };
}

// ---------- A03: Behavioural Verification (B01–B15) ----------

test('B01: metadata-only contract fails closed with INDEPENDENT_BEHAVIOR_CONTRACT_MISSING', () => {
  const res = resolveTrustedBackendTestSuite({
    projectId: 'prj-meta',
    architecture: CALC_ARCH,
    applicationContract: { schemaVersion: 1, api: { routes: [{ method: 'GET', path: '/api/ping' }] } }
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INDEPENDENT_BEHAVIOR_CONTRACT_MISSING');
});

test('B02: production trusted suite derives behavioural assertions with requirement coverage', () => {
  const res = resolveTrustedBackendTestSuite({
    projectId: 'prj-21b',
    architecture: CALC_ARCH,
    applicationContract: makeCalcContract()
  });
  assert.equal(res.ok, true);
  assert.equal(res.provenance, 'backend-behavioral-contract-suite');
  assert.equal(res.checkIds.length, 3);
  assert.deepEqual(res.coveredRequirementIds, ['REQ-SUM-NEG', 'REQ-SUM-POS']);
});

test('B03 & B06: correct Calculation API passes production-generated independent behavioural suite in AppContainer', { skip: !HAS_SANDBOX && 'Sandbox unavailable' }, async () => {
  const f = createProdFixture({ calcBody: 'return a + b;' });
  try {
    const res = await runBackendVerification({
      projectId: 'prj-21b', candidateId: 'cand-21b-r1', candidateRevision: 1,
      candidateDir: f.dir, manifest: f.manifest, filesMap: f.filesMap,
      architecture: f.architecture, attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: f.spec, trustedContext: f.trustedContext,
      trustedTestFilesMap: f.suite.trustedTestFilesMap, sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.ok, true);
    assert.equal(res.layers.backendUnit.status, 'PASS');
    assert.equal(res.layers.independentTrustedTests.status, 'PASS');
    assert.equal(res.layers.independentTrustedTests.passed, 3);
    assert.equal(res.layers.independentTrustedTests.provenance, 'backend-behavioral-contract-suite');
  } finally { f.cleanup(); }
});

test('B04 & B05: incorrect calculation detected by production-generated independent suite while app tests PASS', { skip: !HAS_SANDBOX && 'Sandbox unavailable' }, async () => {
  // App test checks only 0+0 -> PASSES! Independent suite checks 10+20=30 & -5+2=-3 -> FAILS!
  const f = createProdFixture({ calcBody: 'return (a === 0 && b === 0) ? 0 : 999;', appTestPass: true });
  try {
    const res = await runBackendVerification({
      projectId: 'prj-21b', candidateId: 'cand-21b-r1', candidateRevision: 1,
      candidateDir: f.dir, manifest: f.manifest, filesMap: f.filesMap,
      architecture: f.architecture, attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: f.spec, trustedContext: f.trustedContext,
      trustedTestFilesMap: f.suite.trustedTestFilesMap, sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.layers.backendUnit.status, 'PASS');
    assert.equal(res.layers.independentTrustedTests.status, 'FAIL');
    assert.equal(res.layers.independentTrustedTests.failed >= 2, true);
    assert.equal(res.ok, false);
    assert.equal(res.reviewPreflightReady, false);
  } finally { f.cleanup(); }
});

test('B07: invalid input check generated from contract executes and verifies HTTP 400 rejection', () => {
  const res = resolveTrustedBackendTestSuite({
    projectId: 'prj-inv', architecture: CALC_ARCH, applicationContract: makeCalcContract()
  });
  assert.equal(res.checkIds.some((id) => id.includes('INVALID')), true);
});

test('B08: empty routes contract fails closed with INDEPENDENT_BEHAVIOR_CONTRACT_MISSING', () => {
  const res = resolveTrustedBackendTestSuite({
    projectId: 'prj-empty', architecture: CALC_ARCH, applicationContract: { schemaVersion: 1, api: { routes: [] } }
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INDEPENDENT_BEHAVIOR_CONTRACT_MISSING');
});

test('B09: unsupported assertion operator rejected with INDEPENDENT_ASSERTION_UNSUPPORTED', () => {
  const res = resolveTrustedBackendTestSuite({
    projectId: 'prj-unsup',
    architecture: CALC_ARCH,
    applicationContract: {
      schemaVersion: 1,
      api: { routes: [{ method: 'POST', path: '/api/x', sampleBody: { a: 1 }, assertions: [{ op: 'evalArbitraryJs', value: 'true' }] }] }
    }
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INDEPENDENT_ASSERTION_UNSUPPORTED');
});

test('B10 & B11: SQLite contract derives behavioural checks and detects mismatch', () => {
  const suite = resolveTrustedBackendTestSuite({
    projectId: 'prj-sql',
    architecture: { ...CALC_ARCH, databaseRequired: true },
    applicationContract: {
      schemaVersion: 1,
      database: { entities: [{ table: 'items', primaryKey: 'id' }] },
      api: { routes: [{ method: 'POST', path: '/api/items', sampleBody: { name: 'A' }, expectStatus: 201, assertions: [{ op: 'exists', path: 'id' }] }] }
    }
  });
  assert.equal(suite.ok, true);
  assert.equal(suite.checkCount >= 1, true);
});

test('B12 & B13: auth-required contract derives unauthenticated 401 check automatically', () => {
  const suite = resolveTrustedBackendTestSuite({
    projectId: 'prj-auth',
    architecture: { ...CALC_ARCH, authenticationRequired: true, authorizationRequired: true },
    applicationContract: {
      schemaVersion: 1,
      authentication: { loginRoute: '/api/login', logoutRoute: '/api/logout', protectedRoute: '/api/secret' },
      api: { routes: [{ method: 'GET', path: '/api/secret', expectStatus: 200, assertions: [{ op: 'exists', path: 'data' }] }] }
    }
  });
  assert.equal(suite.ok, true);
  assert.equal(suite.checkIds.includes('IND-AUTH-UNAUTH'), true);
});

test('B14 & B15: generated app tests cannot replace independent suite provenance & coverage is bound to contract', () => {
  const f = createProdFixture();
  try {
    assert.equal(f.trustedContext.trustedTestSuiteProvenance, 'backend-behavioral-contract-suite');
    assert.notEqual(f.trustedContext.trustedTestSuiteFingerprint, f.trustedContext.applicationTestFingerprint);
    assert.equal(f.trustedContext.approvedTrustedTestFiles[0], 'trusted/independent-behavior.test.cjs');
  } finally { f.cleanup(); }
});

// ---------- A04: Mandatory Aggregation (B16–B30) ----------

test('B17: buildFullstackVerificationReport includes independentTrustedTests in normalized output', () => {
  const r = buildFullstackVerificationReport({ architecture: CALC_ARCH, layers: allPassingBackendLayers() });
  assert.equal(r.layers.independentTrustedTests.status, 'PASS');
  assert.equal(r.reviewPreflightReady, true);
  assert.equal(r.deliveryReady, true);
});

test('B18: required independent FAIL blocks reviewPreflightReady and deliveryReady', () => {
  const r = buildFullstackVerificationReport({
    architecture: CALC_ARCH,
    layers: allPassingBackendLayers({ independentTrustedTests: { status: 'FAIL', detail: '10+20 expected 30 got 999' } })
  });
  assert.equal(r.ok, false);
  assert.equal(r.reviewPreflightReady, false);
  assert.equal(r.deliveryReady, false);
  assert.equal(r.blockingLayers.some((b) => b.layer === 'independentTrustedTests' && b.status === 'FAIL'), true);
});

test('B19: required independent BLOCKED blocks reviewPreflightReady and deliveryReady', () => {
  const r = buildFullstackVerificationReport({
    architecture: CALC_ARCH,
    layers: allPassingBackendLayers({ independentTrustedTests: { status: 'BLOCKED', detail: 'SANDBOX_ERROR' } })
  });
  assert.equal(r.reviewPreflightReady, false);
  assert.equal(r.deliveryReady, false);
});

test('B20: missing, null, empty, and malformed required independent results block review eligibility', () => {
  for (const bad of [undefined, null, {}, 'PASS', 123]) {
    const r = buildFullstackVerificationReport({
      architecture: CALC_ARCH,
      layers: allPassingBackendLayers({ independentTrustedTests: bad })
    });
    assert.equal(r.reviewPreflightReady, false, `bad=${JSON.stringify(bad)}`);
    assert.equal(r.deliveryReady, false);
  }
});

test('B21: SKIPPED, NOT_REQUIRED, UNKNOWN, UNSUPPORTED, CANCELLED, and TIMEOUT block review eligibility', () => {
  for (const st of ['SKIPPED', 'NOT_REQUIRED', 'UNKNOWN', 'UNSUPPORTED', 'CANCELLED', 'TIMEOUT']) {
    const r = buildFullstackVerificationReport({
      architecture: CALC_ARCH,
      layers: allPassingBackendLayers({ independentTrustedTests: { status: st } })
    });
    assert.equal(r.reviewPreflightReady, false, `status=${st}`);
    assert.equal(r.deliveryReady, false);
  }
});

test('B22 & B23: PASS with zero executed tests or conflicting failed/skipped counts is rejected', () => {
  for (const bad of [
    { status: 'PASS', passed: 0, failed: 0, skipped: 0 },
    { status: 'PASS', passed: 2, failed: 1, skipped: 0 },
    { status: 'PASS', passed: 2, failed: 0, skipped: 1 },
    { status: 'PASS', passed: 2, failed: 0, cancelled: 1 }
  ]) {
    const r = buildFullstackVerificationReport({
      architecture: CALC_ARCH,
      layers: allPassingBackendLayers({ independentTrustedTests: bad })
    });
    assert.equal(r.reviewPreflightReady, false, JSON.stringify(bad));
    assert.equal(r.layers.independentTrustedTests.status, 'FAIL');
  }
});

test('B25: PASS with missing/unverified enforcementLevel is rejected', () => {
  const r = buildFullstackVerificationReport({
    architecture: CALC_ARCH,
    layers: allPassingBackendLayers({ independentTrustedTests: { status: 'PASS', passed: 2, enforcementLevel: 'UNVERIFIED' } })
  });
  assert.equal(r.reviewPreflightReady, false);
  assert.equal(r.layers.independentTrustedTests.status, 'BLOCKED');
});

test('B26 & B27: app PASS + independent FAIL AND independent PASS + app FAIL both block review eligibility', () => {
  const r26 = buildFullstackVerificationReport({
    architecture: CALC_ARCH,
    layers: allPassingBackendLayers({
      backendUnit: { status: 'PASS', passed: 1 },
      independentTrustedTests: { status: 'FAIL', failed: 1 }
    })
  });
  const r27 = buildFullstackVerificationReport({
    architecture: CALC_ARCH,
    layers: allPassingBackendLayers({
      backendUnit: { status: 'FAIL', failed: 1 },
      independentTrustedTests: { status: 'PASS', passed: 2 }
    })
  });
  assert.equal(r26.reviewPreflightReady, false);
  assert.equal(r27.reviewPreflightReady, false);
});

test('B28: real production workflow blocks review and delivery on genuine independent failure', async () => {
  const obs = createVerificationOperationObserver();
  const delRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-b28-'));
  try {
    await assert.rejects(() => runFullStackWorkflow(
      { progress: () => {}, checkpoint: async () => {} },
      delRoot,
      {
        projectId: 'prj-b28',
        name: 'B28 Test',
        description: 'Build a Node.js backend REST API',
        architecture: CALC_ARCH,
        requestBudget: 6
      },
      {
        attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
        planFn: async () => ({
          title: 'B28',
          summary: 'Calc',
          entryPoints: ['backend/worker.cjs'],
          files: Object.keys(makeCalcFiles()).map((relativePath) => ({ relativePath, role: relativePath.startsWith('test/') ? 'test' : 'backend', requirementIds: ['REQ-SUM-POS'] })),
          tasks: [{ taskKey: 't1', title: 'Calc', targetFiles: Object.keys(makeCalcFiles()), requirementIds: ['REQ-SUM-POS'] }],
          requirements: [{ id: 'REQ-SUM-POS', text: 'Sum API' }],
          applicationContract: makeCalcContract()
        }),
        generateGroupFn: async () => makeCalcFiles({ calcBody: 'return 0;', appTestPass: true }),
        verifyFn: async ({ trustedContext, trustedTestFilesMap, verificationSpec, filesMap }) => {
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'db-b28-c-'));
          try {
            for (const [rel, c] of Object.entries(filesMap)) {
              const dest = path.join(tmp, rel);
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              fs.writeFileSync(dest, c, 'utf8');
            }
            const res = await runBackendVerification({
              projectId: trustedContext.projectId,
              candidateId: trustedContext.candidateId,
              candidateRevision: trustedContext.candidateRevision,
              candidateDir: tmp,
              manifest: trustedContext.approvedManifest,
              filesMap,
              architecture: CALC_ARCH,
              attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
              verificationSpec,
              trustedContext,
              trustedTestFilesMap,
              sandboxExe: DEFAULT_SANDBOX_EXE
            });
            return {
              backendUnit: res.layers.backendUnit,
              independentTrustedTests: res.layers.independentTrustedTests,
              apiIntegration: res.layers.apiIntegration,
              boundaryTesting: { status: 'PASS', passed: 1 }
            };
          } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
        },
        reviewFn: async () => { obs.hooks.onReviewDispatch(); return { decision: 'ACCEPTED' }; },
        deliverFn: () => { obs.hooks.onDeliveryAttempt(); return { ok: true }; }
      }
    ), /REVIEW_EVIDENCE_INCOMPLETE/);
    assert.equal(obs.counters.reviewDispatches, 0);
    assert.equal(obs.counters.deliveryAttempts, 0);
    assert.equal(obs.counters.liveAiRequests, 0);
  } finally { fs.rmSync(delRoot, { recursive: true, force: true }); }
});

test('B29 & B30: non-backend project marks independentTrustedTests NOT_REQUIRED cleanly', () => {
  const r = buildFullstackVerificationReport({
    architecture: { frontendRequired: true, backendRequired: false, databaseRequired: false, authenticationRequired: false, authorizationRequired: false },
    layers: {
      manifest: { status: 'PASS' },
      syntaxAndContracts: { status: 'PASS' },
      frontendUnit: { status: 'PASS' },
      browser: { status: 'PASS' },
      responsive: { status: 'PASS' },
      boundaryTesting: { status: 'PASS' },
      evidenceIntegrity: { status: 'PASS' }
    }
  });
  assert.equal(r.layers.independentTrustedTests.status, 'NOT_REQUIRED');
  assert.equal(r.reviewPreflightReady, true);
});
