/**
 * Phase 4I.3.6A.12 — Manifest Requirement Traceability & Audit Runner Guard Tests.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildDynamicManifest } from '../../native-host/backend/dynamic-project-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('F01: buildDynamicManifest does NOT fabricate REQ-1 when requirementIds are omitted', () => {
  const built = buildDynamicManifest({
    projectId: 'prj-a12-trace',
    projectName: 'Traceability Probe',
    projectKind: 'web',
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    allowFullStack: true,
    entryPoints: ['backend/worker.cjs'],
    files: [
      { relativePath: 'backend/worker.cjs', requirementIds: ['REQ-2', 'REQ-5'] },
      { relativePath: 'test/api.test.cjs' }
    ],
    tasks: [
      { taskId: 't1', title: 'Worker', targetFiles: ['backend/worker.cjs'], requirementIds: ['REQ-2', 'REQ-5'] },
      { taskId: 't2', title: 'Tests', targetFiles: ['test/api.test.cjs'] }
    ],
    requirements: [
      { id: 'REQ-2', sourceText: '40.001 must pass', mandatory: true },
      { id: 'REQ-5', sourceText: 'மாணவர் பட்டியல்', mandatory: true }
    ]
  });
  assert.equal(built.ok, true, JSON.stringify(built.validation?.errors));
  assert.deepEqual(built.manifest.files[0].requirementIds, ['REQ-2', 'REQ-5']);
  assert.deepEqual(built.manifest.files[1].requirementIds, [], 'must NOT fabricate REQ-1');
  assert.deepEqual(built.manifest.tasks[0].requirementIds, ['REQ-2', 'REQ-5']);
  assert.deepEqual(built.manifest.tasks[1].requirementIds, [], 'must NOT fabricate REQ-1');
});

test('F12: verify-devbridge-offline.mjs fails closed without explicit --offline flag', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'verify-devbridge-offline.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(r.status, 2);
  assert.ok((r.stderr || '').includes('--offline'));
});
