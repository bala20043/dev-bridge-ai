/**
 * Phase 4I.3.6A.16 — Manifest Role/Canonicalization (R07) & Stage-Aware Recovery (R03) Tests.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildDynamicManifest, computeManifestFingerprint } from '../../native-host/backend/dynamic-project-manifest.mjs';
import {
  runFullStackWorkflow,
  saveFullStackCheckpointAtomic
} from '../../native-host/backend/mode1-fullstack-workflow.mjs';

test('R07: buildDynamicManifest preserves role and produces distinct fingerprints for source vs test', () => {
  const make = (role) => buildDynamicManifest({
    projectId: 'prj-r07',
    projectName: 'Role Probe',
    projectKind: 'web',
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    allowFullStack: true,
    entryPoints: ['backend/worker.cjs'],
    files: [{ relativePath: 'backend/worker.cjs', role }],
    tasks: [{ taskId: 't1', title: 'Worker', targetFiles: ['backend/worker.cjs'], requirementIds: ['REQ-1'] }],
    requirements: [{ id: 'REQ-1', sourceText: 'Worker API', mandatory: true }]
  });
  const mSource = make('source');
  const mTest = make('test');
  assert.equal(mSource.manifest.files[0].role, 'source');
  assert.equal(mTest.manifest.files[0].role, 'test');
  assert.notEqual(
    mSource.manifest.manifestFingerprint,
    mTest.manifest.manifestFingerprint,
    'role: source vs role: test must produce distinct manifestFingerprints'
  );
});

test('R07: computeManifestFingerprint canonicalizes acceptanceChecks object key ordering', () => {
  const base = {
    manifestVersion: 2,
    projectKind: 'web',
    developmentStrategy: 'dynamic',
    entryPoints: ['backend/worker.cjs'],
    files: [{ relativePath: 'backend/worker.cjs', fileType: 'js', role: 'source', required: true, assignedTaskId: 't1', requirementIds: ['REQ-1'], dependencies: [] }],
    tasks: [{ taskId: 't1', dependsOn: [], targetFiles: ['backend/worker.cjs'], requirementIds: ['REQ-1'] }],
    requirements: [{ id: 'REQ-1', sourceText: 'API', mandatory: true }]
  };
  const fpA = computeManifestFingerprint({ ...base, acceptanceChecks: [{ a: 1, b: 2 }] });
  const fpB = computeManifestFingerprint({ ...base, acceptanceChecks: [{ b: 2, a: 1 }] });
  assert.equal(fpA, fpB, 'equivalent acceptanceChecks objects with different key order must match');
});

test('R03: stage-aware recovery handles COMPLETED/GENERATING/PLANNED without replanning and rejects UNKNOWN', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-r03-'));
  const arch = {
    architectureClassification: 'backend-api-application',
    frontendRequired: false,
    backendRequired: true,
    databaseRequired: false,
    authenticationRequired: false,
    authorizationRequired: false,
    backendEntry: 'backend/worker.cjs'
  };
  try {
    for (const stage of ['PLANNED', 'GENERATING', 'REVIEW_PENDING', 'COMPLETED']) {
      let planCalled = false;
      const pid = `prj-stage-${stage.toLowerCase()}`;
      const cpPath = path.join(deliveryRoot, '.mode3-checkpoints', pid, 'checkpoint.json');
      saveFullStackCheckpointAtomic(cpPath, {
        projectId: pid,
        candidateId: `cand-${pid}-r2`,
        candidateRevision: 2,
        codexUsed: 3,
        codexLimit: 6,
        status: stage
      });
      const out = await runFullStackWorkflow(
        {},
        deliveryRoot,
        { projectId: pid, name: stage, description: 'Stage test', requestBudget: 6, resumeFromCheckpoint: true, architecture: arch },
        {
          attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
          planFn: async () => { planCalled = true; return {}; },
          generateGroupFn: async () => ({}),
          reviewFn: async () => ({ decision: 'ACCEPTED' })
        }
      );
      assert.equal(out.restored, true);
      assert.equal(out.status, stage);
      assert.equal(out.candidateRevision, 2);
      assert.equal(out.callCounts.planningAttempts, 0);
      assert.equal(planCalled, false, `${stage} must NEVER call planFn`);
      if (stage === 'COMPLETED') assert.equal(out.idempotent, true);
    }

    // UNKNOWN stage MUST be rejected immediately with INVALID_CHECKPOINT_STAGE
    let unknownPlanCalled = false;
    const unkPid = 'prj-stage-unknown';
    saveFullStackCheckpointAtomic(path.join(deliveryRoot, '.mode3-checkpoints', unkPid, 'checkpoint.json'), {
      projectId: unkPid,
      candidateId: `cand-${unkPid}-r2`,
      candidateRevision: 2,
      codexUsed: 2,
      codexLimit: 6,
      status: 'UNKNOWN'
    });
    await assert.rejects(
      () => runFullStackWorkflow(
        {},
        deliveryRoot,
        { projectId: unkPid, name: 'UNK', description: 'Unknown stage', requestBudget: 6, resumeFromCheckpoint: true, architecture: arch },
        {
          attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
          planFn: async () => { unknownPlanCalled = true; return {}; },
          generateGroupFn: async () => ({}),
          reviewFn: async () => ({ decision: 'ACCEPTED' })
        }
      ),
      (err) => err.code === 'INVALID_CHECKPOINT_STAGE'
    );
    assert.equal(unknownPlanCalled, false, 'UNKNOWN stage must NEVER fall through into planning');
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});
