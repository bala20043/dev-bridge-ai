/**
 * Phase 4I.3.6A.15 — Independent Audit Findings E01-E06 Regression Suite.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { computeManifestFingerprint } from '../../native-host/backend/dynamic-project-manifest.mjs';
import {
  runFullStackWorkflow,
  saveFullStackCheckpointAtomic,
  validateFullStackCheckpoint
} from '../../native-host/backend/mode1-fullstack-workflow.mjs';

test('E01: validateFullStackCheckpoint rejects checkpoint missing codexLimit', () => {
  const res = validateFullStackCheckpoint({
    projectId: 'audit',
    candidateId: 'cand-audit-r2',
    candidateRevision: 2,
    codexUsed: 4
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CHECKPOINT_LIMIT_MISSING');
});

test('E02: recovery rejects unauthorized budget expansion (4/4 saved, 8 requested) before planning', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-e02-'));
  let planCalled = false;
  try {
    const cpPath = path.join(deliveryRoot, '.mode3-checkpoints', 'audit', 'checkpoint.json');
    saveFullStackCheckpointAtomic(cpPath, {
      projectId: 'audit',
      candidateId: 'cand-audit-r2',
      candidateRevision: 2,
      codexUsed: 4,
      codexLimit: 4,
      status: 'REVIEW_PENDING'
    });
    await assert.rejects(
      () => runFullStackWorkflow(
        {},
        deliveryRoot,
        {
          projectId: 'audit',
          name: 'Budget Expansion Probe',
          description: 'Must reject budget expansion',
          requestBudget: 8,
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
      (err) => err.code === 'UNAUTHORIZED_BUDGET_EXPANSION'
    );
    assert.equal(planCalled, false, 'planFn must NOT be called when budget expansion is unauthorized');
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});

test('E03: recovering REVIEW_PENDING checkpoint restores candidate without replanning or regenerating', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-e03-'));
  let planCalled = false;
  let genCalled = false;
  try {
    const cpPath = path.join(deliveryRoot, '.mode3-checkpoints', 'audit-rp', 'checkpoint.json');
    saveFullStackCheckpointAtomic(cpPath, {
      projectId: 'audit-rp',
      candidateId: 'cand-audit-rp-r2',
      candidateRevision: 2,
      codexUsed: 3,
      codexLimit: 6,
      status: 'REVIEW_PENDING'
    });
    const out = await runFullStackWorkflow(
      {},
      deliveryRoot,
      {
        projectId: 'audit-rp',
        name: 'Review Pending Restore',
        description: 'Must restore without replanning',
        requestBudget: 6,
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
        generateGroupFn: async () => { genCalled = true; return {}; },
        reviewFn: async () => ({ decision: 'ACCEPTED' })
      }
    );
    assert.equal(out.ok, true);
    assert.equal(out.restored, true);
    assert.equal(out.status, 'REVIEW_PENDING');
    assert.equal(out.candidateRevision, 2);
    assert.equal(out.codexUsed, 3);
    assert.equal(planCalled, false);
    assert.equal(genCalled, false);
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});

test('E04/E05/E06: manifest fingerprint invalidates on requirements, acceptanceChecks, and file role mutations', () => {
  const base = {
    manifestVersion: 2,
    projectKind: 'web',
    developmentStrategy: 'dynamic',
    entryPoints: ['backend/worker.cjs'],
    files: [{ relativePath: 'backend/worker.cjs', fileType: 'js', role: 'source', required: true, assignedTaskId: 't1', requirementIds: ['REQ-1'], dependencies: [] }],
    tasks: [{ taskId: 't1', dependsOn: [], targetFiles: ['backend/worker.cjs'], requirementIds: ['REQ-1'] }],
    requirements: [{ id: 'REQ-1', sourceText: 'Original requirement', mandatory: true }],
    acceptanceChecks: [{ id: 'CHK-1', expect: 200 }]
  };
  const baseFp = computeManifestFingerprint(base);

  // E04: mandatory requirement text mutation
  const reqMutFp = computeManifestFingerprint({
    ...base,
    requirements: [{ id: 'REQ-1', sourceText: 'Changed requirement', mandatory: true }]
  });
  assert.notEqual(baseFp, reqMutFp, 'E04: requirement modification must change manifestFingerprint');

  // E05: acceptanceChecks mutation
  const accMutFp = computeManifestFingerprint({
    ...base,
    acceptanceChecks: [{ id: 'CHK-1', expect: 404 }]
  });
  assert.notEqual(baseFp, accMutFp, 'E05: acceptanceChecks modification must change manifestFingerprint');

  // E06: file role mutation
  const roleMutFp = computeManifestFingerprint({
    ...base,
    files: [{ ...base.files[0], role: 'test' }]
  });
  assert.notEqual(baseFp, roleMutFp, 'E06: file role modification must change manifestFingerprint');
});
