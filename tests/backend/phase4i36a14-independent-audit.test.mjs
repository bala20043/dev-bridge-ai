/**
 * Phase 4I.3.6A.14 — Independent GitHub Audit Defect Regression Suite (D01-D08, D12).
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildDynamicManifest, computeManifestFingerprint } from '../../native-host/backend/dynamic-project-manifest.mjs';
import { mapTasksToManifestFiles } from '../../native-host/backend/mode1-fullstack-adapters.mjs';
import {
  runFullStackWorkflow,
  validateFullStackCheckpoint
} from '../../native-host/backend/mode1-fullstack-workflow.mjs';

test('D01: planner-shaped taskKey tasks build a valid dynamic manifest with zero INVALID_TASK_REFERENCE', () => {
  const plannerTasks = [
    { taskKey: 'make-worker', title: 'Worker', targetFiles: ['backend/worker.cjs'], requirementIds: ['R1'] },
    { taskKey: 'tests', title: 'Tests', targetFiles: ['test/api.test.cjs'], requirementIds: ['R1'] }
  ];
  const files = mapTasksToManifestFiles(plannerTasks);
  const built = buildDynamicManifest({
    projectId: 'prj-d01',
    projectName: 'D01 Probe',
    projectKind: 'web',
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    allowFullStack: true,
    entryPoints: ['backend/worker.cjs'],
    files,
    tasks: plannerTasks,
    requirements: [{ id: 'R1', sourceText: 'Worker API', mandatory: true }]
  });
  assert.equal(built.ok, true, JSON.stringify(built.validation?.errors));
  assert.equal(built.manifest.tasks[0].taskId, 'make-worker');
  assert.equal(built.manifest.tasks[1].taskId, 'tests');
  assert.equal(built.manifest.files[0].assignedTaskId, 'make-worker');
  assert.equal(built.manifest.files[1].assignedTaskId, 'tests');
});

test('D02: removing file requirementIds invalidates computeManifestFingerprint', () => {
  const baseManifest = {
    manifestVersion: 2,
    projectKind: 'web',
    developmentStrategy: 'dynamic',
    entryPoints: ['backend/worker.cjs'],
    files: [{ relativePath: 'backend/worker.cjs', fileType: 'js', required: true, assignedTaskId: 't1', requirementIds: ['REQ-1', 'REQ-2'], dependencies: [] }],
    tasks: [{ taskId: 't1', dependsOn: [], targetFiles: ['backend/worker.cjs'], requirementIds: ['REQ-1', 'REQ-2'] }]
  };
  const mutatedManifest = {
    ...baseManifest,
    files: [{ ...baseManifest.files[0], requirementIds: ['REQ-1'] }]
  };
  const fp1 = computeManifestFingerprint(baseManifest);
  const fp2 = computeManifestFingerprint(mutatedManifest);
  assert.notEqual(fp1, fp2, 'removing file requirementIds must change manifestFingerprint');
});

test('D03: validateFullStackCheckpoint rejects wrong candidateId, fractional codexUsed, and over-budget usage', () => {
  const bad = validateFullStackCheckpoint({
    projectId: 'prj-test',
    candidateId: 'wrong',
    candidateRevision: 2,
    codexUsed: 8.5,
    codexLimit: 1
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'CANDIDATE_IDENTITY_MISMATCH');

  const fractional = validateFullStackCheckpoint({
    projectId: 'prj-test',
    candidateId: 'cand-prj-test-r2',
    candidateRevision: 2,
    codexUsed: 1.5,
    codexLimit: 8
  });
  assert.equal(fractional.ok, false);
  assert.equal(fractional.code, 'CHECKPOINT_INVALID');

  const overBudget = validateFullStackCheckpoint({
    projectId: 'prj-test',
    candidateId: 'cand-prj-test-r2',
    candidateRevision: 2,
    codexUsed: 9,
    codexLimit: 8
  });
  assert.equal(overBudget.ok, false);
  assert.equal(overBudget.code, 'CHECKPOINT_BUDGET_EXCEEDED');
});

test('D04/D05/D06: requested recovery with missing checkpoint fails closed BEFORE planning (0 requests spent)', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-d06-'));
  let planCalled = false;
  try {
    await assert.rejects(
      () => runFullStackWorkflow(
        {},
        deliveryRoot,
        {
          projectId: 'prj-d06',
          name: 'Missing Recovery',
          description: 'Must fail closed without calling planFn',
          requestBudget: 5,
          resumeFromCheckpoint: true,
          architecture: {
            architectureClassification: 'backend-api-application',
            frontendRequired: false,
            backendRequired: true,
            databaseRequired: false,
            authenticationRequired: false,
            authorizationRequired: false,
            backendEntry: 'backend/worker.cjs'
          }
        },
        {
          attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
          planFn: async () => { planCalled = true; return {}; },
          generateGroupFn: async () => ({}),
          reviewFn: async () => ({ decision: 'ACCEPTED' })
        }
      ),
      (err) => err.code === 'CHECKPOINT_MISSING' && err.codexUsed === 0
    );
    assert.equal(planCalled, false, 'planFn must NEVER be called when recovery checkpoint is missing');
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});

test('D07: runFullStackWorkflow passes explicit candidateId and candidateRevision into reviewFn', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-d07-'));
  let capturedReviewArgs = null;
  try {
    const out = await runFullStackWorkflow(
      {},
      deliveryRoot,
      {
        projectId: 'prj-d07',
        name: 'D07 Calc',
        description: 'Sum API',
        requestBudget: 5,
        architecture: {
          architectureClassification: 'backend-api-application',
          frontendRequired: false,
          backendRequired: true,
          databaseRequired: false,
          authenticationRequired: false,
          authorizationRequired: false,
          backendEntry: 'backend/worker.cjs'
        }
      },
      {
        attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
        planFn: async () => ({
          title: 'Plan',
          summary: 's',
          files: [
            { relativePath: 'backend/worker.cjs', role: 'source', responsibility: 'w', dependencies: [] },
            { relativePath: 'test/api.test.cjs', role: 'test', responsibility: 't', dependencies: [] }
          ],
          tasks: [{ taskKey: 't1', title: 'w', instructions: 'i', acceptanceCriteria: ['ok'], requirementIds: ['REQ-1'], verificationMethod: 'test', targetFiles: ['backend/worker.cjs', 'test/api.test.cjs'], dependsOn: [], priority: 'HIGH' }],
          requirements: [{ id: 'REQ-1', sourceText: 'Sum API', mandatory: true }],
          generationGroups: [['backend/worker.cjs', 'test/api.test.cjs']],
          applicationContract: {
            schemaVersion: 1,
            api: { routes: [{ method: 'POST', path: '/api/sum', sampleBody: { a: 1, b: 2 }, expectStatus: 200, assertions: [{ op: 'numericEquals', path: 'sum', value: 3 }] }] }
          }
        }),
        generateGroupFn: async () => ({
          'backend/worker.cjs': 'module.exports = () => ({ sum: 3 });\n',
          'test/api.test.cjs': 'const assert = require("node:assert/strict"); assert.equal(1+2, 3);\n'
        }),
        verifyFn: async () => ({
          backendUnit: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
          independentTrustedTests: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
          apiIntegration: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
          boundaryTesting: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 }
        }),
        reviewFn: async (args) => {
          capturedReviewArgs = args;
          return { decision: 'ACCEPTED', summary: 'ok' };
        }
      }
    );
    assert.equal(out.ok, true);
    assert.equal(capturedReviewArgs.candidateRevision, 1);
    assert.equal(capturedReviewArgs.candidateId, 'cand-prj-d07-r1');
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});
