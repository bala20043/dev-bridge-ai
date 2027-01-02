/**
 * Phase 4I.3.6A.13 — Atomic Checkpoint Recovery & Multi-Task Shared-File Traceability Tests.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { mapTasksToManifestFiles } from '../../native-host/backend/mode1-fullstack-adapters.mjs';
import {
  loadFullStackCheckpoint,
  saveFullStackCheckpointAtomic
} from '../../native-host/backend/mode1-fullstack-workflow.mjs';

test('F03: saveFullStackCheckpointAtomic and loadFullStackCheckpoint preserve candidateRevision r2/r3 and detect corruption', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-a13-cp-'));
  const cpPath = path.join(dir, 'checkpoint.json');
  try {
    // Missing checkpoint
    assert.equal(loadFullStackCheckpoint(cpPath).code, 'CHECKPOINT_MISSING');

    // Save r2 atomically
    saveFullStackCheckpointAtomic(cpPath, {
      projectId: 'prj-a13-cp',
      candidateId: 'cand-prj-a13-cp-r2',
      candidateRevision: 2,
      codexUsed: 3,
      codexLimit: 8,
      status: 'REVIEW_PENDING'
    });
    const loaded2 = loadFullStackCheckpoint(cpPath);
    assert.equal(loaded2.ok, true);
    assert.equal(loaded2.checkpoint.candidateRevision, 2);
    assert.equal(loaded2.checkpoint.candidateId, 'cand-prj-a13-cp-r2');
    assert.equal(loaded2.checkpoint.codexUsed, 3);

    // Advance to r3 atomically
    saveFullStackCheckpointAtomic(cpPath, {
      ...loaded2.checkpoint,
      candidateId: 'cand-prj-a13-cp-r3',
      candidateRevision: 3,
      codexUsed: 4
    });
    const loaded3 = loadFullStackCheckpoint(cpPath);
    assert.equal(loaded3.ok, true);
    assert.equal(loaded3.checkpoint.candidateRevision, 3);
    assert.equal(loaded3.checkpoint.codexUsed, 4);

    // Corrupt checkpoint rejected cleanly
    fs.writeFileSync(cpPath, '{not valid json', 'utf8');
    assert.equal(loadFullStackCheckpoint(cpPath).code, 'CHECKPOINT_CORRUPT');

    // Invalid schema (revision 0) rejected cleanly
    fs.writeFileSync(cpPath, JSON.stringify({ projectId: 'p', candidateId: 'c', candidateRevision: 0, codexUsed: 1 }), 'utf8');
    assert.equal(loadFullStackCheckpoint(cpPath).code, 'CHECKPOINT_INVALID');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('F01/F04: mapTasksToManifestFiles preserves ALL tasks, requirements, and dependencies for shared files', () => {
  const files = mapTasksToManifestFiles([
    {
      taskKey: 'task-db',
      title: 'Database Schema',
      targetFiles: ['database/schema.sql'],
      requirementIds: ['REQ-1'],
      dependsOn: []
    },
    {
      taskKey: 'task-api-a',
      title: 'Student Routes',
      targetFiles: ['backend/worker.cjs'],
      requirementIds: ['REQ-2', 'REQ-3'],
      dependsOn: ['task-db']
    },
    {
      taskKey: 'task-api-b',
      title: 'Report Routes',
      targetFiles: ['backend/worker.cjs', 'test/api.test.cjs'],
      requirementIds: ['REQ-3', 'REQ-4'],
      dependsOn: ['task-db']
    }
  ]);

  const worker = files.find((f) => f.relativePath === 'backend/worker.cjs');
  assert.ok(worker);
  assert.deepEqual(worker.taskIds, ['task-api-a', 'task-api-b'], 'both tasks touching shared file must be preserved');
  assert.deepEqual(worker.requirementIds, ['REQ-2', 'REQ-3', 'REQ-4'], 'deduplicated union of all requirements');
  assert.deepEqual(worker.dependencies, ['database/schema.sql']);
});
