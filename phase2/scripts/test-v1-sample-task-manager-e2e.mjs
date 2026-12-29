import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { submitCodeProposal } from '../dist/src/communication/proposal-service.js';
import { submitReport } from '../dist/src/communication/report-service.js';
import { submitReview } from '../dist/src/communication/review-service.js';
import { claimTask, createTask, updateTaskStatus } from '../dist/src/communication/task-service.js';
import { loadAuthoritativeProposalEvidence } from '../dist/src/runtime/restricted-actions.js';
import { readCommStoreSnapshot } from '../dist/src/storage/shared-store.js';
import { computeWorkspaceSourceFingerprint } from '../dist/src/verification/index.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const BUGGY_STORE = `export class TaskStore {
  constructor() { this.tasks = []; }
  create(title) { this.tasks.push({ id: '1', title, completed: false }); return this.tasks[0]; }
  edit() { throw new Error('not implemented'); }
  delete() { return false; }
  toggle() {}
  filter() { return this.tasks; }
}
`;

const FIXED_STORE = `export class TaskStore {
  constructor(initial = []) {
    if (!Array.isArray(initial)) throw new TypeError('Initial state must be an array.');
    this.tasks = initial.map((t) => ({ ...t }));
    this.nextId = this.tasks.length + 1;
  }
  _validateTitle(title) {
    if (typeof title !== 'string' || !title.trim()) throw new Error('Task title is required.');
    return title.trim();
  }
  create(title) {
    const clean = this._validateTitle(title);
    const item = { id: 't' + this.nextId++, title: clean, completed: false };
    this.tasks.push(item);
    return { ...item };
  }
  edit(id, title) {
    const clean = this._validateTitle(title);
    const item = this.tasks.find((t) => t.id === id);
    if (!item) throw new Error('Task not found.');
    item.title = clean;
    return { ...item };
  }
  toggle(id) {
    const item = this.tasks.find((t) => t.id === id);
    if (!item) throw new Error('Task not found.');
    item.completed = !item.completed;
    return { ...item };
  }
  delete(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return false;
    this.tasks.splice(idx, 1);
    return true;
  }
  filter(status = 'all') {
    if (status === 'completed') return this.tasks.filter((t) => t.completed).map((t) => ({ ...t }));
    if (status === 'active') return this.tasks.filter((t) => !t.completed).map((t) => ({ ...t }));
    return this.tasks.map((t) => ({ ...t }));
  }
  serialize() {
    return JSON.stringify(this.tasks);
  }
  static restore(raw) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('Corrupted task storage.');
    return new TaskStore(parsed);
  }
}
`;

const STORE_TEST = `const assert = require('node:assert/strict');
const test = require('node:test');

test('TaskStore CRUD, filter, validation, and persistence', async () => {
  const { TaskStore } = await import('../src/task-store.js');
  const s = new TaskStore();
  assert.throws(() => s.create('   '), /required/);
  const a = s.create('Plan v1');
  const b = s.create('Ship v1');
  s.edit(a.id, 'Plan v1.0');
  assert.equal(s.filter('all').length, 2);
  s.toggle(a.id);
  assert.equal(s.filter('completed').length, 1);
  assert.equal(s.filter('active').length, 1);
  assert.equal(s.delete(b.id), true);
  assert.equal(s.delete('missing'), false);
  const restored = TaskStore.restore(s.serialize());
  assert.equal(restored.filter('all')[0].title, 'Plan v1.0');
});
`;

const UI_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DevBridge Sample Task Manager</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; }
    .container { max-width: 640px; margin: 0 auto; }
    @media (max-width: 600px) { .container { padding: 8px; } }
  </style>
</head>
<body>
  <main class="container">
    <h1>Task Manager</h1>
    <form id="task-form"><input id="task-input" required /><button type="submit">Add</button></form>
    <div id="filters"><button data-filter="all">All</button><button data-filter="active">Active</button><button data-filter="completed">Completed</button></div>
    <ul id="task-list" aria-live="polite"></ul>
    <p id="error-banner" role="alert"></p>
  </main>
</body>
</html>
`;

const UI_TEST = `const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('Responsive Task Manager UI contains required controls and error banner', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.html'), 'utf8');
  assert.match(html, /viewport/);
  assert.match(html, /@media/);
  assert.match(html, /id="task-form"/);
  assert.match(html, /id="filters"/);
  assert.match(html, /id="task-list"/);
  assert.match(html, /role="alert"/);
});
`;

test('V1-E2E: Multi-task DevBridge Sample Task Manager with AppContainer, correction loop, receipt check, and project completion', { skip: process.platform !== 'win32' }, async () => {
  const root = tmp('devbridge-v1-sample-');
  const store = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'sample-task-manager', type: 'module' }));
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: store, DEVBRIDGE_PROPOSAL_WORKSPACE: ws };

  try {
    const projectId = 'proj_sample_task_mgr';
    registerAuthorizedProject({
      project_id: projectId,
      project_name: 'DevBridge Sample Task Manager',
      project_description: 'Disposable multi-task v1 E2E test project.',
      requirements: ['CRUD tasks with validation and persistence', 'Responsive task manager UI with error handling'],
      approved_workspace_ref: 'phase2/test-workspace/proj_sample_task_mgr'
    }, env);

    const t1 = createTask('chatgpt', {
      project_id: projectId,
      title: 'Implement TaskStore CRUD and persistence',
      instructions: 'Implement src/task-store.js and test/task-store.test.cjs.',
      acceptance_criteria: ['Create, edit, toggle, delete, filter, validation, persistence pass'],
      target_files: ['src/task-store.js', 'test/task-store.test.cjs'],
      priority: 'HIGH'
    }, env).task;

    const t2 = createTask('chatgpt', {
      project_id: projectId,
      title: 'Implement responsive Task Manager UI',
      instructions: 'Implement src/app.html and test/task-ui.test.cjs.',
      acceptance_criteria: ['Responsive viewport, form, filters, list, and alert banner exist'],
      target_files: ['src/app.html', 'test/task-ui.test.cjs'],
      priority: 'MEDIUM'
    }, env).task;

    const sess1 = 'sess-v1-a';
    // Task 1: Claim -> buggy proposal rejected in AppContainer -> corrected proposal promoted
    claimTask('antigravity', sess1, { project_id: projectId, task_id: t1.task_id }, env);
    updateTaskStatus('antigravity', sess1, { project_id: projectId, task_id: t1.task_id, status: 'IN_PROGRESS' }, env);

    const fp0 = computeWorkspaceSourceFingerprint(ws);
    const badRes = await submitCodeProposal('antigravity', sess1, {
      project_id: projectId,
      task_id: t1.task_id,
      proposal_id: 'prop_tm_bad_1',
      brief_revision: 1,
      brief_hash: '0'.repeat(64),
      source_fingerprint: fp0,
      implementation_summary: 'Intentional buggy store',
      proposed_files: [
        { path: 'src/task-store.js', operation: 'write', content: BUGGY_STORE },
        { path: 'test/task-store.test.cjs', operation: 'write', content: STORE_TEST }
      ],
      test_file: 'test/task-store.test.cjs'
    }, env);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error_code, 'ISOLATED_VALIDATION_FAILED');
    assert.equal(fs.existsSync(path.join(ws, 'src', 'task-store.js')), false);

    const goodRes1 = await submitCodeProposal('antigravity', sess1, {
      project_id: projectId,
      task_id: t1.task_id,
      proposal_id: 'prop_tm_good_1',
      brief_revision: 1,
      brief_hash: '0'.repeat(64),
      source_fingerprint: fp0,
      implementation_summary: 'Complete validated TaskStore',
      proposed_files: [
        { path: 'src/task-store.js', operation: 'write', content: FIXED_STORE },
        { path: 'test/task-store.test.cjs', operation: 'write', content: STORE_TEST }
      ],
      test_file: 'test/task-store.test.cjs'
    }, env);
    assert.equal(goodRes1.ok, true);
    assert.equal(goodRes1.enforcement_level, 'OS_SANDBOX_ENFORCED');

    // Submit report #1 -> CHANGES_REQUIRED -> task returns to READY, project stays ACTIVE
    updateTaskStatus('antigravity', sess1, { project_id: projectId, task_id: t1.task_id, status: 'TESTING' }, env);
    const rep1 = submitReport('antigravity', sess1, {
      project_id: projectId,
      task_id: t1.task_id,
      implementation_summary: 'TaskStore implemented.',
      modified_files: ['src/task-store.js', 'test/task-store.test.cjs'],
      test_results: 'pass 1 | fail 0',
      passed_tests: 1,
      failed_tests: 0,
      source_fingerprint: fp0,
      evidence: { proposal_id: 'prop_tm_good_1', enforcement_level: 'OS_SANDBOX_ENFORCED' }
    }, env).report;

    const rev1 = submitReview('chatgpt', {
      project_id: projectId,
      task_id: t1.task_id,
      report_id: rep1.report_id,
      review_decision: 'CHANGES_REQUIRED',
      review_summary: 'Re-verify TaskStore with final receipt binding.',
      requested_corrections: ['Confirm receipt binding']
    }, env);
    assert.equal(rev1.task.status, 'READY');
    assert.equal(rev1.project_status, 'ACTIVE');
    assert.equal(rev1.project_completed, false);

    // Task 1 Attempt 2 -> ACCEPTED -> task COMPLETED, project STILL ACTIVE (Task 2 pending!)
    const sess2 = 'sess-v1-b';
    claimTask('antigravity', sess2, { project_id: projectId, task_id: t1.task_id }, env);
    updateTaskStatus('antigravity', sess2, { project_id: projectId, task_id: t1.task_id, status: 'IN_PROGRESS' }, env);
    const fp1 = computeWorkspaceSourceFingerprint(ws);
    const goodRes1b = await submitCodeProposal('antigravity', sess2, {
      project_id: projectId,
      task_id: t1.task_id,
      proposal_id: 'prop_tm_good_1b',
      brief_revision: 1,
      brief_hash: '0'.repeat(64),
      source_fingerprint: fp1,
      implementation_summary: 'Re-verified TaskStore for attempt 2',
      proposed_files: [
        { path: 'src/task-store.js', operation: 'write', content: FIXED_STORE },
        { path: 'test/task-store.test.cjs', operation: 'write', content: STORE_TEST }
      ],
      test_file: 'test/task-store.test.cjs'
    }, env);
    assert.equal(goodRes1b.ok, true);
    const ev1 = loadAuthoritativeProposalEvidence({
      storeDir: store, projectId, taskId: t1.task_id, attemptNumber: 2, proposalId: 'prop_tm_good_1b', workspace: ws
    });
    assert.equal(ev1.authoritative, true);
    updateTaskStatus('antigravity', sess2, { project_id: projectId, task_id: t1.task_id, status: 'TESTING' }, env);
    const rep1b = submitReport('antigravity', sess2, {
      project_id: projectId,
      task_id: t1.task_id,
      implementation_summary: 'TaskStore re-verified.',
      modified_files: ['src/task-store.js', 'test/task-store.test.cjs'],
      test_results: 'pass 1 | fail 0',
      passed_tests: 1,
      failed_tests: 0,
      source_fingerprint: fp1,
      evidence: { proposal_id: 'prop_tm_good_1b', enforcement_level: 'OS_SANDBOX_ENFORCED' }
    }, env).report;
    const rev1b = submitReview('chatgpt', {
      project_id: projectId,
      task_id: t1.task_id,
      report_id: rep1b.report_id,
      review_decision: 'ACCEPTED',
      review_summary: 'TaskStore verified and accepted.'
    }, env);
    assert.equal(rev1b.task.status, 'COMPLETED');
    assert.equal(rev1b.project_status, 'ACTIVE');
    assert.equal(rev1b.project_completed, false);

    // Task 2: UI -> AppContainer PASS -> ACCEPTED -> PROJECT AUTOMATICALLY COMPLETED + FINAL_DELIVERY_REPORT!
    const sess3 = 'sess-v1-c';
    claimTask('antigravity', sess3, { project_id: projectId, task_id: t2.task_id }, env);
    updateTaskStatus('antigravity', sess3, { project_id: projectId, task_id: t2.task_id, status: 'IN_PROGRESS' }, env);
    const fp2 = computeWorkspaceSourceFingerprint(ws);
    const goodRes2 = await submitCodeProposal('antigravity', sess3, {
      project_id: projectId,
      task_id: t2.task_id,
      proposal_id: 'prop_tm_good_2',
      brief_revision: 1,
      brief_hash: '0'.repeat(64),
      source_fingerprint: fp2,
      implementation_summary: 'Responsive Task Manager UI',
      proposed_files: [
        { path: 'src/app.html', operation: 'write', content: UI_HTML },
        { path: 'test/task-ui.test.cjs', operation: 'write', content: UI_TEST }
      ],
      test_file: 'test/task-ui.test.cjs'
    }, env);
    assert.equal(goodRes2.ok, true);
    updateTaskStatus('antigravity', sess3, { project_id: projectId, task_id: t2.task_id, status: 'TESTING' }, env);
    const rep2 = submitReport('antigravity', sess3, {
      project_id: projectId,
      task_id: t2.task_id,
      implementation_summary: 'Task Manager UI implemented and verified.',
      modified_files: ['src/app.html', 'test/task-ui.test.cjs'],
      test_results: 'pass 1 | fail 0',
      passed_tests: 1,
      failed_tests: 0,
      source_fingerprint: fp2,
      evidence: { proposal_id: 'prop_tm_good_2', enforcement_level: 'OS_SANDBOX_ENFORCED' }
    }, env).report;
    const rev2 = submitReview('chatgpt', {
      project_id: projectId,
      task_id: t2.task_id,
      report_id: rep2.report_id,
      review_decision: 'ACCEPTED',
      review_summary: 'UI verified and accepted.'
    }, env);
    assert.equal(rev2.task.status, 'COMPLETED');
    assert.equal(rev2.project_completed, true);
    assert.equal(rev2.project_status, 'COMPLETED');

    // Duplicate review rejected
    assert.throws(() => submitReview('chatgpt', {
      project_id: projectId,
      task_id: t2.task_id,
      report_id: rep2.report_id,
      review_decision: 'ACCEPTED',
      review_summary: 'duplicate'
    }, env), /is not active \(status=COMPLETED\)|INVALID_STATE_TRANSITION|DUPLICATE_REVIEW/);

    // Verify FINAL_DELIVERY_REPORT event exists exactly once
    const snap = readCommStoreSnapshot('chatgpt', env).snapshot;
    const finalEvents = snap.events.filter((e) => e.project_id === projectId && e.event_type === 'FINAL_DELIVERY_REPORT');
    assert.equal(finalEvents.length, 1);
    assert.match(finalEvents[0].summary, /COMPLETED: 2\/2 task\(s\) accepted and verified/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
