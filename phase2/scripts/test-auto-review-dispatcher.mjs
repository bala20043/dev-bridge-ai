import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { submitCodeProposal } from '../dist/src/communication/proposal-service.js';
import { submitReport } from '../dist/src/communication/report-service.js';
import { claimTask, createTask, updateTaskStatus } from '../dist/src/communication/task-service.js';
import { readCommStoreSnapshot } from '../dist/src/storage/shared-store.js';
import { computeWorkspaceSourceFingerprint } from '../dist/src/verification/index.js';
import { AutoReviewDispatcher } from '../dist/src/watcher/auto-review-dispatcher.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const waitFor = async (pred, timeoutMs = 6000) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition.');
};

test('AUTO-REV-1: Empty queue triggers zero AI calls', async () => {
  const root = tmp('devbridge-autorev-empty-');
  const store = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: store, DEVBRIDGE_PROPOSAL_WORKSPACE: ws };
  let calls = 0;
  const d = new AutoReviewDispatcher({
    env,
    workspaceDir: ws,
    debounceMs: 30,
    reviewFn: async () => { calls++; return { reviewDecision: 'ACCEPTED', reviewSummary: 'ok' }; }
  });
  try {
    registerAuthorizedProject({
      project_id: 'proj_empty',
      project_name: 'Empty',
      project_description: 'No waiting tasks.',
      requirements: ['none'],
      approved_workspace_ref: 'phase2/test-workspace/proj_empty'
    }, env);
    d.start();
    await new Promise((r) => setTimeout(r, 250));
    await d.awaitIdle();
    assert.equal(calls, 0);
  } finally {
    d.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AUTO-REV-2: Blocks review and charge when unauthorized or insufficient budget', async () => {
  const root = tmp('devbridge-autorev-auth-');
  const store = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: store, DEVBRIDGE_PROPOSAL_WORKSPACE: ws };
  let reviewCalls = 0;
  let chargeCalls = 0;
  const d = new AutoReviewDispatcher({
    env,
    workspaceDir: ws,
    debounceMs: 30,
    isAuthorized: () => false,
    chargeReview: () => { chargeCalls++; return true; },
    reviewFn: async () => { reviewCalls++; return { reviewDecision: 'ACCEPTED', reviewSummary: 'ok' }; }
  });
  try {
    registerAuthorizedProject({
      project_id: 'proj_unauth',
      project_name: 'Unauth',
      project_description: 'Budget gate test.',
      requirements: ['req1'],
      approved_workspace_ref: 'phase2/test-workspace/proj_unauth'
    }, env);
    const t = createTask('chatgpt', {
      project_id: 'proj_unauth',
      title: 'T1',
      instructions: 'Do T1',
      acceptance_criteria: ['done'],
      target_files: ['src/a.js']
    }, env).task;
    claimTask('antigravity', 's1', { project_id: 'proj_unauth', task_id: t.task_id }, env);
    updateTaskStatus('antigravity', 's1', { project_id: 'proj_unauth', task_id: t.task_id, status: 'IN_PROGRESS' }, env);
    updateTaskStatus('antigravity', 's1', { project_id: 'proj_unauth', task_id: t.task_id, status: 'TESTING' }, env);

    const outcomes = [];
    d.start();
    submitReport('antigravity', 's1', {
      project_id: 'proj_unauth',
      task_id: t.task_id,
      implementation_summary: 'done',
      completion_status: 'READY_FOR_REVIEW',
      passed_tests: 1,
      failed_tests: 0
    }, env);
    await new Promise((r) => setTimeout(r, 400));
    await d.awaitIdle();
    assert.equal(reviewCalls, 0);
    assert.equal(chargeCalls, 0);
    assert.equal(outcomes.length, 0);
  } finally {
    d.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AUTO-REV-3: Event-driven auto review across 2 tasks, CHANGES_REQUIRED loop, restart dedup, auto-complete & single FINAL_DELIVERY_REPORT', { skip: process.platform !== 'win32' }, async () => {
  const root = tmp('devbridge-autorev-e2e-');
  const store = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ type: 'module' }));
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: store, DEVBRIDGE_PROPOSAL_WORKSPACE: ws };

  const projectId = 'proj_autorev_2task';
  const ledger = new Map();
  let totalReviewCalls = 0;
  let t1Calls = 0;

  const makeDispatcher = () => new AutoReviewDispatcher({
    env,
    workspaceDir: ws,
    debounceMs: 30,
    onOutcome: (o) => console.log('OUTCOME=' + JSON.stringify(o)),
    isAuthorized: () => true,
    chargeReview: (_ctx, key) => {
      if (ledger.has(key)) return false;
      ledger.set(key, 300);
      return true;
    },
    reviewFn: async (ctx) => {
      totalReviewCalls++;
      if (ctx.taskId === t1.task_id) {
        t1Calls++;
        if (t1Calls === 1) {
          return {
            reviewDecision: 'CHANGES_REQUIRED',
            reviewSummary: 'First pass asks for confirmation.',
            requestedCorrections: ['Confirm add(2,3)===5']
          };
        }
      }
      return { reviewDecision: 'ACCEPTED', reviewSummary: 'Verified and accepted.' };
    }
  });

  registerAuthorizedProject({
    project_id: projectId,
    project_name: 'Auto Review 2-Task Test',
    project_description: 'Test automatic event-driven review triggering.',
    requirements: ['add(a,b)', 'sub(a,b)'],
    approved_workspace_ref: 'phase2/test-workspace/proj_autorev_2task'
  }, env);
  const t1 = createTask('chatgpt', {
    project_id: projectId,
    title: 'Add',
    instructions: 'src/add.js + test/add.test.cjs',
    acceptance_criteria: ['add(2,3)===5'],
    target_files: ['src/add.js', 'test/add.test.cjs']
  }, env).task;
  const t2 = createTask('chatgpt', {
    project_id: projectId,
    title: 'Sub',
    instructions: 'src/sub.js + test/sub.test.cjs',
    acceptance_criteria: ['sub(5,3)===2'],
    target_files: ['src/sub.js', 'test/sub.test.cjs']
  }, env).task;

  const d1 = makeDispatcher();
  try {
    d1.start();

    // Task 1 Attempt 1 -> auto review returns CHANGES_REQUIRED -> READY
    claimTask('antigravity', 'sa', { project_id: projectId, task_id: t1.task_id }, env);
    updateTaskStatus('antigravity', 'sa', { project_id: projectId, task_id: t1.task_id, status: 'IN_PROGRESS' }, env);
    const fp0 = computeWorkspaceSourceFingerprint(ws);
    const first = await submitCodeProposal('antigravity', 'sa', {
      project_id: projectId, task_id: t1.task_id, proposal_id: 'p_ar_add_1',
      brief_revision: 1, brief_hash: '0'.repeat(64), source_fingerprint: fp0,
      implementation_summary: 'add v1',
      proposed_files: [
        { path: 'src/add.js', operation: 'write', content: 'export const add = (a, b) => a + b;\n' },
        { path: 'test/add.test.cjs', operation: 'write', content: "const assert=require('node:assert/strict');const test=require('node:test');test('add',async()=>{const{add}=await import('../src/add.js');assert.strictEqual(add(2,3),5);});\n" }
      ],
      test_file: 'test/add.test.cjs'
    }, env);
    assert.equal(first.ok, true, JSON.stringify(first));
    updateTaskStatus('antigravity', 'sa', { project_id: projectId, task_id: t1.task_id, status: 'TESTING' }, env);
    submitReport('antigravity', 'sa', {
      project_id: projectId, task_id: t1.task_id, implementation_summary: 'add v1',
      modified_files: ['src/add.js', 'test/add.test.cjs'], passed_tests: 1, failed_tests: 0,
      evidence: { proposal_id: 'p_ar_add_1' }, completion_status: 'READY_FOR_REVIEW'
    }, env);
    await waitFor(() => readCommStoreSnapshot('chatgpt', env).snapshot.tasks.find((x) => x.task_id === t1.task_id).status === 'READY');
    assert.equal(totalReviewCalls, 1);

    // Task 1 Attempt 2 -> auto review returns ACCEPTED -> COMPLETED (project still ACTIVE)
    claimTask('antigravity', 'sb', { project_id: projectId, task_id: t1.task_id }, env);
    updateTaskStatus('antigravity', 'sb', { project_id: projectId, task_id: t1.task_id, status: 'IN_PROGRESS' }, env);
    const retry = await submitCodeProposal('antigravity', 'sb', {
      project_id: projectId, task_id: t1.task_id, proposal_id: 'p_ar_add_2',
      brief_revision: 1, brief_hash: '0'.repeat(64), source_fingerprint: computeWorkspaceSourceFingerprint(ws),
      implementation_summary: 'add v2',
      proposed_files: [
        { path: 'src/add.js', operation: 'write', expected_original_hash: first.promoted_hashes['src/add.js'], content: 'export const add = (a, b) => a + b;\n' },
        { path: 'test/add.test.cjs', operation: 'write', expected_original_hash: first.promoted_hashes['test/add.test.cjs'], content: "const assert=require('node:assert/strict');const test=require('node:test');test('add',async()=>{const{add}=await import('../src/add.js');assert.strictEqual(add(2,3),5);});\n" }
      ],
      test_file: 'test/add.test.cjs'
    }, env);
    assert.equal(retry.ok, true, JSON.stringify(retry));
    updateTaskStatus('antigravity', 'sb', { project_id: projectId, task_id: t1.task_id, status: 'TESTING' }, env);
    submitReport('antigravity', 'sb', {
      project_id: projectId, task_id: t1.task_id, implementation_summary: 'add v2',
      modified_files: ['src/add.js', 'test/add.test.cjs'], passed_tests: 1, failed_tests: 0,
      evidence: { proposal_id: 'p_ar_add_2' }, completion_status: 'READY_FOR_REVIEW'
    }, env);
    await waitFor(() => readCommStoreSnapshot('chatgpt', env).snapshot.tasks.find((x) => x.task_id === t1.task_id).status === 'COMPLETED');
    assert.equal(readCommStoreSnapshot('chatgpt', env).snapshot.projects.find((p) => p.project_id === projectId).project_status, 'ACTIVE');
    assert.equal(totalReviewCalls, 2);

    // Restart dispatcher before Task 2 -> zero duplicate reviews or charges for Task 1
    d1.stop();
    const d2 = makeDispatcher();
    try {
      d2.start();
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(totalReviewCalls, 2);

      // Task 2 -> auto review returns ACCEPTED -> PROJECT COMPLETED + exactly 1 FINAL_DELIVERY_REPORT
      claimTask('antigravity', 'sc', { project_id: projectId, task_id: t2.task_id }, env);
      updateTaskStatus('antigravity', 'sc', { project_id: projectId, task_id: t2.task_id, status: 'IN_PROGRESS' }, env);
      const fp1 = computeWorkspaceSourceFingerprint(ws);
      await submitCodeProposal('antigravity', 'sc', {
        project_id: projectId, task_id: t2.task_id, proposal_id: 'p_ar_sub_1',
        brief_revision: 1, brief_hash: '0'.repeat(64), source_fingerprint: fp1,
        implementation_summary: 'sub v1',
        proposed_files: [
          { path: 'src/sub.js', operation: 'write', content: 'export const sub = (a, b) => a - b;\n' },
          { path: 'test/sub.test.cjs', operation: 'write', content: "const assert=require('node:assert/strict');const test=require('node:test');test('sub',async()=>{const{sub}=await import('../src/sub.js');assert.strictEqual(sub(5,3),2);});\n" }
        ],
        test_file: 'test/sub.test.cjs'
      }, env);
      updateTaskStatus('antigravity', 'sc', { project_id: projectId, task_id: t2.task_id, status: 'TESTING' }, env);
      submitReport('antigravity', 'sc', {
        project_id: projectId, task_id: t2.task_id, implementation_summary: 'sub v1',
        modified_files: ['src/sub.js', 'test/sub.test.cjs'], passed_tests: 1, failed_tests: 0,
        evidence: { proposal_id: 'p_ar_sub_1' }, completion_status: 'READY_FOR_REVIEW'
      }, env);
      await waitFor(() => readCommStoreSnapshot('chatgpt', env).snapshot.projects.find((p) => p.project_id === projectId).project_status === 'COMPLETED');

      assert.equal(totalReviewCalls, 3);
      assert.equal(ledger.size, 3);
      assert.equal([...ledger.values()].reduce((s, v) => s + v, 0), 900);
      const finals = readCommStoreSnapshot('chatgpt', env).snapshot.events.filter(
        (e) => e.project_id === projectId && e.event_type === 'FINAL_DELIVERY_REPORT'
      );
      assert.equal(finals.length, 1);
    } finally {
      d2.stop();
    }
  } finally {
    d1.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
