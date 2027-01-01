import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { migrateAssistedProjectType, WEB_TARGETS } from '../../DevBridge-Custom-Codex/backend/hybrid-project-migration.mjs';
import { getVerifiedBackendProject } from '../../DevBridge-Custom-Codex/backend/project-sync.mjs';

function makeDisposableProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-mig-'));
  const deliveryRoot = path.join(root, 'delivery');
  const storeDir = path.join(root, 'store');
  const commDir = path.join(storeDir, 'comm');
  const workspaceDir = path.join(root, 'workspace');
  const pid = 'prj-m2a-fixture-1';
  const cpDir = path.join(deliveryRoot, '.mode3-checkpoints', pid);
  fs.mkdirSync(cpDir, { recursive: true });
  fs.mkdirSync(commDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const cp = {
    projectId: pid,
    executionMode: 'hybrid',
    subMode: 'assisted',
    automationLevel: 3,
    status: 'WAITING_FOR_ANTIGRAVITY',
    name: 'Student Grade Calculator',
    kind: 'node',
    briefHash: 'a'.repeat(64),
    taskId: 'task_fix_1',
    planId: 'plan_fix_1',
    targets: ['src/app.js', 'test/app.test.cjs'],
    codexUsed: 1,
    codexLimit: 3,
    antigravityUsed: 0,
    antigravityLimit: 4,
    createdAt: '2026-12-31T10:00:00.000Z',
    savedPlan: { summary: 'Original plan', tasks: [] }
  };
  fs.writeFileSync(path.join(cpDir, 'checkpoint.json'), JSON.stringify(cp, null, 2));
  fs.writeFileSync(
    path.join(commDir, 'projects.json'),
    JSON.stringify({
      schema_version: 1,
      projects: [{ project_id: pid, project_name: 'Student Grade Calculator', project_description: 'Old node desc', requirements: ['Build GradeFlow website'], approved_workspace_ref: 'phase2/test-workspace/m2', project_status: 'ACTIVE', brief_revision: 1, brief_hash: 'a'.repeat(64), created_at: '2026-12-31T10:00:00.000Z', updated_at: '2026-12-31T10:00:00.000Z' }]
    }, null, 2)
  );
  fs.writeFileSync(
    path.join(commDir, 'plans.json'),
    JSON.stringify({
      schema_version: 1,
      plans: [{ plan_id: 'plan_fix_1', project_id: pid, title: 'Old plan', summary: 'Original plan', steps: ['step1'], acceptance_criteria: ['c1'], requirement_ids: ['REQ-1'] }]
    }, null, 2)
  );
  fs.writeFileSync(
    path.join(commDir, 'tasks.json'),
    JSON.stringify({
      schema_version: 1,
      tasks: [{ task_id: 'task_fix_1', project_id: pid, plan_id: 'plan_fix_1', title: 'Old task', instructions: 'Old node instructions', acceptance_criteria: ['Old criterion'], requirement_ids: ['REQ-1'], target_files: ['src/app.js', 'test/app.test.cjs'], brief_revision: 1, assigned_role: 'antigravity', created_by_role: 'chatgpt', status: 'READY', priority: 'HIGH', requires_review: true, created_at: '2026-12-31T10:00:00.000Z', updated_at: '2026-12-31T10:00:00.000Z', attempt_number: 0, claim_owner: null, claim_session_id: null, claim_expiry: null, status_history: [] }]
    }, null, 2)
  );
  return { root, deliveryRoot, storeDir, commDir, workspaceDir, cpDir, pid };
}

test('1. node-to-web migration preserves IDs, budgets, archives old spec, and is idempotent', () => {
  const fx = makeDisposableProject();
  try {
    const r1 = migrateAssistedProjectType({ ...fx, projectId: fx.pid, targetKind: 'web' });
    assert.equal(r1.ok, true);
    assert.equal(r1.migrated, true);
    assert.equal(r1.projectId, fx.pid);
    assert.equal(r1.taskId, 'task_fix_1');
    assert.equal(r1.planId, 'plan_fix_1');
    assert.deepEqual(r1.targets, [...WEB_TARGETS]);
    assert.equal(r1.codexUsed, 1);
    assert.equal(r1.antigravityUsed, 0);

    const tasks = JSON.parse(fs.readFileSync(path.join(fx.commDir, 'tasks.json'), 'utf8')).tasks;
    assert.equal(tasks.length, 1);
    assert.deepEqual(tasks[0].target_files, [...WEB_TARGETS]);
    const cp = JSON.parse(fs.readFileSync(path.join(fx.cpDir, 'checkpoint.json'), 'utf8'));
    assert.equal(cp.kind, 'web');
    assert.equal(cp.migrationHistory.length, 1);
    assert.deepEqual(cp.migrationHistory[0].archivedTaskSpec.previous_target_files, ['src/app.js', 'test/app.test.cjs']);

    const r2 = migrateAssistedProjectType({ ...fx, projectId: fx.pid, targetKind: 'web' });
    assert.equal(r2.ok, true);
    assert.equal(r2.idempotentNoOp, true);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('2. injected failure triggers full rollback with zero partial state', () => {
  const fx = makeDisposableProject();
  try {
    const r = migrateAssistedProjectType({ ...fx, projectId: fx.pid, targetKind: 'web', injectFailureAfter: 'tasks' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'MIGRATION_ROLLED_BACK');
    const tasks = JSON.parse(fs.readFileSync(path.join(fx.commDir, 'tasks.json'), 'utf8')).tasks;
    assert.deepEqual(tasks[0].target_files, ['src/app.js', 'test/app.test.cjs']);
    const cp = JSON.parse(fs.readFileSync(path.join(fx.cpDir, 'checkpoint.json'), 'utf8'));
    assert.equal(cp.kind, 'node');
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('3. active claim lease and existing workspace files block unsafe migration', () => {
  const fx1 = makeDisposableProject();
  const fx2 = makeDisposableProject();
  try {
    const tPath = path.join(fx1.commDir, 'tasks.json');
    const td = JSON.parse(fs.readFileSync(tPath, 'utf8'));
    td.tasks[0].status = 'CLAIMED';
    td.tasks[0].claim_owner = 'antigravity';
    fs.writeFileSync(tPath, JSON.stringify(td, null, 2));
    const r1 = migrateAssistedProjectType({ ...fx1, projectId: fx1.pid, targetKind: 'web' });
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'ACTIVE_TASK_CONFLICT');

    fs.writeFileSync(path.join(fx2.workspaceDir, 'existing.js'), '// do not overwrite');
    const r2 = migrateAssistedProjectType({ ...fx2, projectId: fx2.pid, targetKind: 'web' });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'EXISTING_WORKSPACE_FILES');
  } finally {
    fs.rmSync(fx1.root, { recursive: true, force: true });
    fs.rmSync(fx2.root, { recursive: true, force: true });
  }
});

test('4. real migrated GradeFlow checkpoint and BudgetFlow COMPLETED remain verified', () => {
  const deliveryRoot = 'C:\\Users\\balam\\DevBridge-Projects';
  const gf = getVerifiedBackendProject(deliveryRoot, 'prj-m2a-81c5a097-63c3-4212-9e5f-e8750efd0b68', { modeFilter: 'hybrid' });
  assert.equal(gf.ok, true);
  assert.equal(gf.project.kind, 'web');
  assert.deepEqual(gf.project.files, [...WEB_TARGETS]);
  assert.ok(['WAITING_FOR_ANTIGRAVITY', 'WAITING_FOR_REVIEW', 'CHANGES_REQUIRED', 'COMPLETED'].includes(gf.project.status));
  assert.ok(gf.project.codexRequestsUsed >= 1);

  const bf = getVerifiedBackendProject(deliveryRoot, 'prj-m3-c576bf85-053e-4f7e-959a-18dc0764cc99', { modeFilter: 'gateway' });
  assert.equal(bf.ok, true);
  assert.equal(bf.project.status, 'COMPLETED');
  assert.equal(bf.project.deliveryVerified, true);
});
