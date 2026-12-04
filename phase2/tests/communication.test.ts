import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { submitPlan } from '../src/communication/plan-service.js';
import { getProject } from '../src/communication/project-service.js';
import { getReport, submitReport } from '../src/communication/report-service.js';
import { submitReview } from '../src/communication/review-service.js';
import { DEFAULT_PROJECT_ID, DevBridgeDomainError } from '../src/communication/schemas.js';
import {
  claimTask,
  createTask,
  getTask,
  releaseTaskToReady,
  updateTaskStatus
} from '../src/communication/task-service.js';
import { assertAuthorizedTransition } from '../src/communication/task-state-machine.js';
import { readCommStoreSnapshot } from '../src/storage/shared-store.js';

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-comm-unit-'));
  return {
    dir,
    env: { DEVBRIDGE_STORE_DIR: dir },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

function assertDomainError(fn: () => unknown, expectedCode: string) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof DevBridgeDomainError, `Expected DevBridgeDomainError(${expectedCode}), got ${caught}`);
  assert.equal(caught.code, expectedCode);
}

test('Shared store initializes authorized project idempotently and blocks unauthorized project IDs', () => {
  const store = createTempStore();
  try {
    const p1 = getProject('chatgpt', {}, store.env);
    assert.equal(p1.project.project_id, DEFAULT_PROJECT_ID);
    assert.equal(p1.project.project_name, 'DevBridge Communication Test');
    assert.equal(p1.summary.task_count, 0);

    const p2 = getProject('antigravity', { project_id: DEFAULT_PROJECT_ID }, store.env);
    assert.equal(p2.project.created_at, p1.project.created_at);

    assertDomainError(() => getProject('chatgpt', { project_id: 'unauthorized-proj' }, store.env), 'PROJECT_NOT_FOUND');
    assertDomainError(
      () =>
        createTask(
          'chatgpt',
          {
            project_id: 'unauthorized-proj',
            title: 'Bad',
            instructions: 'Should fail',
            acceptance_criteria: ['Reject']
          },
          store.env
        ),
      'PROJECT_NOT_FOUND'
    );
  } finally {
    store.cleanup();
  }
});

test('Full plan, task lifecycle, correction loop, report history preservation, and unauthorized role rejection', () => {
  const store = createTempStore();
  try {
    // Unauthorized role rejections
    assertDomainError(
      () =>
        submitPlan(
          'antigravity',
          { title: 'Plan', summary: 'x', steps: ['a'] },
          store.env
        ),
      'UNAUTHORIZED_ROLE'
    );
    assertDomainError(
      () =>
        createTask(
          'antigravity',
          { title: 'T', instructions: 'I', acceptance_criteria: ['A'] },
          store.env
        ),
      'UNAUTHORIZED_ROLE'
    );
    assertDomainError(() => claimTask('chatgpt', 'sess-1', {}, store.env), 'UNAUTHORIZED_ROLE');

    // ChatGPT submits plan idempotently
    const plan1 = submitPlan(
      'chatgpt',
      {
        title: 'Communication Plan',
        summary: 'Verify full DevBridge lifecycle',
        steps: ['Create task', 'Claim and implement', 'Review'],
        idempotency_key: 'plan-k1'
      },
      store.env
    );
    assert.equal(plan1.idempotent_replay, false);
    assert.equal(plan1.plan.version, 1);

    const plan1Replay = submitPlan(
      'chatgpt',
      {
        title: 'Communication Plan',
        summary: 'Verify full DevBridge lifecycle',
        steps: ['Create task', 'Claim and implement', 'Review'],
        idempotency_key: 'plan-k1'
      },
      store.env
    );
    assert.equal(plan1Replay.idempotent_replay, true);
    assert.equal(plan1Replay.plan.plan_id, plan1.plan.plan_id);

    // Create task in CREATED then release to READY
    const created = createTask(
      'chatgpt',
      {
        plan_id: plan1.plan.plan_id,
        title: 'Diagnostic Check',
        instructions: 'Execute lifecycle checks',
        acceptance_criteria: ['Valid transitions only'],
        priority: 'HIGH',
        initial_status: 'CREATED',
        idempotency_key: 'task-k1'
      },
      store.env
    );
    assert.equal(created.task.status, 'CREATED');

    // Cannot claim CREATED task before READY
    assertDomainError(
      () => claimTask('antigravity', 'sess-agy-1', { task_id: created.task.task_id }, store.env),
      'INVALID_STATE_TRANSITION'
    );

    const released = releaseTaskToReady('chatgpt', created.task.task_id, undefined, store.env);
    assert.equal(released.task.status, 'READY');

    // Attempt 1: Antigravity claims, executes invalid skip check, then valid steps
    const claimed1 = claimTask('antigravity', 'sess-agy-1', { task_id: created.task.task_id }, store.env);
    assert.equal(claimed1.task.status, 'CLAIMED');
    assert.equal(claimed1.task.attempt_number, 1);

    // Concurrent claim attempt rejected
    assertDomainError(
      () => claimTask('antigravity', 'sess-agy-2', { task_id: created.task.task_id }, store.env),
      'CONFLICT_ALREADY_CLAIMED'
    );

    // Non-owner session cannot mutate claimed task
    assertDomainError(
      () =>
        updateTaskStatus(
          'antigravity',
          'sess-agy-2',
          { task_id: created.task.task_id, status: 'IN_PROGRESS' },
          store.env
        ),
      'CLAIM_OWNERSHIP_MISMATCH'
    );

    // Invalid jump CLAIMED -> TESTING rejected; CLAIMED -> COMPLETED rejected
    assertDomainError(
      () =>
        updateTaskStatus(
          'antigravity',
          'sess-agy-1',
          { task_id: created.task.task_id, status: 'TESTING' },
          store.env
        ),
      'INVALID_STATE_TRANSITION'
    );
    assert.throws(
      () =>
        updateTaskStatus(
          'antigravity',
          'sess-agy-1',
          { task_id: created.task.task_id, status: 'COMPLETED' as never },
          store.env
        ),
      /Invalid option/
    );
    assertDomainError(
      () => assertAuthorizedTransition('CLAIMED', 'COMPLETED', 'antigravity', true),
      'INVALID_STATE_TRANSITION'
    );
    assertDomainError(
      () => assertAuthorizedTransition('WAITING_FOR_REVIEW', 'COMPLETED', 'antigravity', true),
      'UNAUTHORIZED_COMPLETION'
    );

    const inProg1 = updateTaskStatus(
      'antigravity',
      'sess-agy-1',
      { task_id: created.task.task_id, status: 'IN_PROGRESS' },
      store.env
    );
    assert.equal(inProg1.task.status, 'IN_PROGRESS');

    const testing1 = updateTaskStatus(
      'antigravity',
      'sess-agy-1',
      { task_id: created.task.task_id, status: 'TESTING' },
      store.env
    );
    assert.equal(testing1.task.status, 'TESTING');

    // Submit report #1
    const rep1 = submitReport(
      'antigravity',
      'sess-agy-1',
      {
        task_id: created.task.task_id,
        implementation_summary: 'First pass complete',
        modified_files: ['phase2/test-workspace/sample.txt'],
        commands_executed: ['npm test'],
        test_results: '1 minor gap',
        passed_tests: 4,
        failed_tests: 1,
        known_issues: ['Needs adjustment'],
        completion_status: 'READY_FOR_REVIEW'
      },
      store.env
    );
    assert.equal(rep1.task.status, 'WAITING_FOR_REVIEW');

    // Duplicate report for same attempt rejected
    assertDomainError(
      () =>
        submitReport(
          'antigravity',
          'sess-agy-1',
          {
            task_id: created.task.task_id,
            implementation_summary: 'Duplicate overwrite attempt'
          },
          store.env
        ),
      'DUPLICATE_REPORT'
    );

    // Antigravity blocked from reading report or reviewing
    assertDomainError(() => getReport('antigravity', { task_id: created.task.task_id }, store.env), 'UNAUTHORIZED_ROLE');
    assertDomainError(
      () =>
        submitReview(
          'antigravity',
          {
            task_id: created.task.task_id,
            report_id: rep1.report.report_id,
            review_decision: 'ACCEPTED',
            review_summary: 'Self approve'
          },
          store.env
        ),
      'UNAUTHORIZED_ROLE'
    );

    // ChatGPT retrieves report & submits CHANGES_REQUIRED
    const fetchedRep1 = getReport('chatgpt', { task_id: created.task.task_id }, store.env);
    assert.equal(fetchedRep1.latest_report?.report_id, rep1.report.report_id);

    const rev1 = submitReview(
      'chatgpt',
      {
        task_id: created.task.task_id,
        report_id: rep1.report.report_id,
        review_decision: 'CHANGES_REQUIRED',
        review_summary: 'Fix remaining failing assertion',
        identified_problems: ['Assertion #5 failed'],
        requested_corrections: ['Update logic and rerun']
      },
      store.env
    );
    assert.equal(rev1.task.status, 'READY');

    // Attempt 2: Antigravity re-claims, submits report #2, ChatGPT accepts -> COMPLETED
    const claimed2 = claimTask('antigravity', 'sess-agy-3', { task_id: created.task.task_id }, store.env);
    assert.equal(claimed2.task.attempt_number, 2);
    updateTaskStatus('antigravity', 'sess-agy-3', { task_id: created.task.task_id, status: 'IN_PROGRESS' }, store.env);
    updateTaskStatus('antigravity', 'sess-agy-3', { task_id: created.task.task_id, status: 'TESTING' }, store.env);

    const rep2 = submitReport(
      'antigravity',
      'sess-agy-3',
      {
        task_id: created.task.task_id,
        implementation_summary: 'Fixed remaining issue',
        passed_tests: 5,
        failed_tests: 0,
        completion_status: 'READY_FOR_REVIEW'
      },
      store.env
    );

    const rev2 = submitReview(
      'chatgpt',
      {
        task_id: created.task.task_id,
        report_id: rep2.report.report_id,
        review_decision: 'ACCEPTED',
        review_summary: 'All checks pass cleanly'
      },
      store.env
    );
    assert.equal(rev2.task.status, 'COMPLETED');

    // Original report #1 and review #1 must still be preserved intact!
    const allReports = getReport('chatgpt', { task_id: created.task.task_id }, store.env);
    assert.equal(allReports.reports?.length, 2);
    assert.equal(allReports.reports?.[0].report_id, rep1.report.report_id);
    assert.equal(allReports.reports?.[0].implementation_summary, 'First pass complete');
    assert.equal(allReports.reports?.[1].report_id, rep2.report.report_id);
  } finally {
    store.cleanup();
  }
});

test('Claim expiry moves stale in-flight task safely to BLOCKED without auto-requeue', async () => {
  const store = createTempStore();
  try {
    const t = createTask(
      'chatgpt',
      {
        title: 'Expiry Check',
        instructions: 'Test 1s lease expiry',
        acceptance_criteria: ['Moves to BLOCKED on expiry']
      },
      store.env
    );
    claimTask('antigravity', 'sess-expire', { task_id: t.task.task_id, lease_seconds: 1 }, store.env);

    await new Promise((r) => setTimeout(r, 1150));

    // Checking task triggers safe expiry sweep -> BLOCKED
    const inspect = getTask('chatgpt', { task_id: t.task.task_id }, store.env);
    assert.equal(inspect.mode, 'single');
    if (inspect.mode !== 'single') assert.fail('Expected single task');
    assert.equal(inspect.task.status, 'BLOCKED');
    assert.equal(inspect.task.claim_owner, null);

    // Original expired worker cannot continue updating
    assertDomainError(
      () =>
        updateTaskStatus(
          'antigravity',
          'sess-expire',
          { task_id: t.task.task_id, status: 'IN_PROGRESS' },
          store.env
        ),
      'CLAIM_REQUIRED'
    );
  } finally {
    store.cleanup();
  }
});

test('Interrupted-write recovery cleans orphaned .tmp files and restores corrupted primary from backup', () => {
  const store = createTempStore();
  try {
    const t = createTask(
      'chatgpt',
      {
        title: 'Crash Recovery Task',
        instructions: 'Verify backup restoration',
        acceptance_criteria: ['Survives truncated tasks.json']
      },
      store.env
    );

    const commDir = path.join(store.dir, 'comm');
    const tasksFile = path.join(commDir, 'tasks.json');
    const staleTmp = path.join(commDir, 'tasks.json.9999.fake.tmp');
    fs.writeFileSync(staleTmp, '{"partial":', 'utf8');
    const pastTime = new Date(Date.now() - 120_000);
    fs.utimesSync(staleTmp, pastTime, pastTime);

    // Corrupt primary tasks.json (simulating partial write / crash)
    fs.writeFileSync(tasksFile, '{corrupted_json', 'utf8');

    const recovered = getTask('antigravity', { task_id: t.task.task_id }, store.env);
    assert.equal(recovered.mode, 'single');
    if (recovered.mode !== 'single') assert.fail('Expected recovered task');
    assert.equal(recovered.task.title, 'Crash Recovery Task');
    assert.equal(fs.existsSync(staleTmp), false, 'Stale temp file should be cleaned');

    // If BOTH primary and backup are corrupted, fail closed with CORRUPTED_STORE
    fs.writeFileSync(tasksFile, '{corrupted_both', 'utf8');
    fs.writeFileSync(path.join(commDir, 'backups', 'tasks.bak.json'), '{corrupted_both', 'utf8');
    assertDomainError(() => readCommStoreSnapshot('chatgpt', store.env), 'CORRUPTED_STORE');
  } finally {
    store.cleanup();
  }
});
