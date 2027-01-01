/**
 * Phase 4I.3.6A.6 — Exact Budget Preflight (20 files / 4 groups / 8 budget)
 * and Execution-Stage Mandatory Fingerprint Regression Suite.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { calculateBudgetPreflight } from '../../native-host/backend/dynamic-task-graph.mjs';
import {
  buildBackendVerificationSpec,
  canonicalSha,
  computeVerificationSpecFingerprint,
  validateBackendVerificationSpec
} from '../../native-host/backend/fullstack-verification-spec.mjs';

test('F04: exact grouped-generation budget permits 20 files / 4 groups / 8 budget and enforces minimumRequired across budgets 1-12', () => {
  const files = Array.from({ length: 20 }, (_, i) => ({ relativePath: `src/f${i}.js` }));
  const groups = [
    files.slice(0, 5).map((f) => f.relativePath),
    files.slice(5, 10).map((f) => f.relativePath),
    files.slice(10, 15).map((f) => f.relativePath),
    files.slice(15, 20).map((f) => f.relativePath)
  ];
  const manifest = { executionMode: 'codex', files, tasks: [{}, {}, {}, {}] };

  // 1 planning + 4 generation + 1 review = 6 minimum; with budget 8, 2 optional corrections remain.
  const b8 = calculateBudgetPreflight(manifest, { codexBudget: 8, generationGroups: groups, planningRequests: 1 });
  assert.equal(b8.ok, true);
  assert.equal(b8.minimumRequired, 6);
  assert.equal(b8.optionalCorrectionReserve, 2);
  assert.equal(b8.reservedReviewRequests, 1);

  // 1 planning + 6 valid generation groups covering all 20 manifest files + 1 review = 8 exact fit
  const sixGroups = [
    files.slice(0, 4).map((f) => f.relativePath),
    files.slice(4, 8).map((f) => f.relativePath),
    files.slice(8, 12).map((f) => f.relativePath),
    files.slice(12, 16).map((f) => f.relativePath),
    files.slice(16, 18).map((f) => f.relativePath),
    files.slice(18, 20).map((f) => f.relativePath)
  ];
  const b6exact = calculateBudgetPreflight(manifest, { codexBudget: 8, generationGroups: sixGroups, planningRequests: 1 });
  assert.equal(b6exact.ok, true);
  assert.equal(b6exact.minimumRequired, 8);
  assert.equal(b6exact.optionalCorrectionReserve, 0);

  // Verify budgets 1 through 12 against 4-group plan (minimumRequired = 6)
  for (let budget = 1; budget <= 12; budget++) {
    const res = calculateBudgetPreflight(manifest, { codexBudget: budget, generationGroups: groups, planningRequests: 1 });
    assert.equal(res.ok, budget >= 6, `budget=${budget} expected ok=${budget >= 6}`);
  }
});

test('F02: execution-stage validation REJECTS missing applicationFingerprint and missing trustedTestSuiteFingerprint', () => {
  const arch = {
    architectureClassification: 'backend-api-application',
    backendRequired: true,
    databaseRequired: false,
    authenticationRequired: false,
    authorizationRequired: false,
    backendEntry: 'backend/worker.cjs'
  };
  const manifest = {
    projectId: 'prj-f02-a6',
    manifestFingerprint: canonicalSha(['backend/worker.cjs', 'test/api.test.cjs']),
    files: [{ relativePath: 'backend/worker.cjs' }, { relativePath: 'test/api.test.cjs' }]
  };
  const base = buildBackendVerificationSpec({
    projectId: 'prj-f02-a6',
    candidateId: 'cand-f02-a6-r1',
    candidateRevision: 1,
    architecture: arch,
    manifest,
    applicationContract: {
      schemaVersion: 1,
      api: { routes: [{ method: 'GET', path: '/api/ping', expectStatus: 200 }] }
    }
  });
  assert.equal(base.ok, true);

  // Missing applicationFingerprint MUST fail at execution stage
  const execMissingApp = validateBackendVerificationSpec(base.spec, { stage: 'execution', projectId: 'prj-f02-a6' });
  assert.equal(execMissingApp.ok, false);
  assert.equal(execMissingApp.code, 'REQUIRED_FINGERPRINT_MISSING');

  // With applicationFingerprint but missing trustedTestSuiteFingerprint MUST still fail
  const withAppOnly = { ...base.spec, applicationFingerprint: canonicalSha({ a: 1 }) };
  withAppOnly.verificationSpecFingerprint = computeVerificationSpecFingerprint(withAppOnly);
  const execMissingTest = validateBackendVerificationSpec(withAppOnly, { stage: 'execution', projectId: 'prj-f02-a6' });
  assert.equal(execMissingTest.ok, false);
  assert.equal(execMissingTest.code, 'REQUIRED_FINGERPRINT_MISSING');

  // With ALL required fingerprints present -> PASS
  const complete = buildBackendVerificationSpec({
    projectId: 'prj-f02-a6',
    candidateId: 'cand-f02-a6-r1',
    candidateRevision: 1,
    architecture: arch,
    manifest,
    applicationFingerprint: canonicalSha({ a: 1 }),
    trustedTestSuiteFingerprint: canonicalSha({ t: 1 }),
    applicationContract: {
      schemaVersion: 1,
      api: { routes: [{ method: 'GET', path: '/api/ping', expectStatus: 200 }] }
    }
  });
  assert.equal(complete.ok, true);
  const execOk = validateBackendVerificationSpec(complete.spec, {
    stage: 'execution',
    projectId: 'prj-f02-a6',
    candidateId: 'cand-f02-a6-r1',
    candidateRevision: 1
  });
  assert.equal(execOk.ok, true, execOk.code);
});
