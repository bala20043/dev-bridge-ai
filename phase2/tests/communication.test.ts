import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { submitPlan } from '../src/communication/plan-service.js';
import {
  assertPathWithinProjectWorkspace,
  getProject,
  registerAuthorizedProject
} from '../src/communication/project-service.js';
import { getReport, submitReport } from '../src/communication/report-service.js';
import { getReview, submitReview } from '../src/communication/review-service.js';
import { DEFAULT_PROJECT_ID, DevBridgeDomainError } from '../src/communication/schemas.js';
import {
  claimTask,
  createTask,
  getQueueSummary,
  getTask,
  recoverTask,
  releaseTaskToReady,
  renewLease,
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
    const fetchedRep1 = getReport('chatgpt', { task_id: created.task.task_id }, store.env) as { latest_report?: { report_id: string } };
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

test('Controlled project registration preserves existing records and enforces strict multi-project & workspace isolation', () => {
  const store = createTempStore();
  try {
    // Bootstrap default diagnostic project and record its initial state
    const commInitial = getProject('chatgpt', {}, store.env);
    assert.equal(commInitial.project.project_id, DEFAULT_PROJECT_ID);

    // Unsafe or escaping workspace refs must be rejected
    for (const badWorkspace of [
      '../outside/',
      'extension/',
      'admin/',
      'phase2/test-workspace/',
      'C:\\temp\\calc'
    ]) {
      assertDomainError(
        () =>
          registerAuthorizedProject(
            {
              project_id: 'proj_bad_ws',
              project_name: 'Bad Workspace',
              project_description: 'Must fail workspace confinement check',
              requirements: ['Stay in workspace'],
              approved_workspace_ref: badWorkspace
            },
            store.env
          ),
        'WORKSPACE_ISOLATION_VIOLATION'
      );
    }

    // Register DevBridge Calculator Test cleanly
    const calcInput = {
      project_id: 'proj_devbridge_calc_test',
      project_name: 'DevBridge Calculator Test',
      project_description: 'Isolated HTML5/CSS3/Vanilla JS calculator workspace.',
      requirements: ['Addition, subtraction, multiplication, division, decimal, Clear, Delete, keyboard support'],
      approved_workspace_ref: 'phase2/test-workspace/calculator/'
    };
    const reg1 = registerAuthorizedProject(calcInput, store.env);
    assert.equal(reg1.idempotent_replay, false);
    assert.equal(reg1.project.approved_workspace_ref, 'phase2/test-workspace/calculator/');

    // Idempotent replay succeeds without overwriting
    const regReplay = registerAuthorizedProject(calcInput, store.env);
    assert.equal(regReplay.idempotent_replay, true);
    assert.equal(regReplay.project.created_at, reg1.project.created_at);

    // Conflicting overwrite of default diagnostic project or registered calculator project is rejected
    assertDomainError(
      () =>
        registerAuthorizedProject(
          {
            ...calcInput,
            project_id: DEFAULT_PROJECT_ID,
            project_name: 'Overwrite Attempt'
          },
          store.env
        ),
      'PROJECT_ALREADY_EXISTS'
    );
    assertDomainError(
      () =>
        registerAuthorizedProject(
          {
            ...calcInput,
            project_description: 'Mutated description attempt'
          },
          store.env
        ),
      'PROJECT_ALREADY_EXISTS'
    );

    // Overlapping subdirectory workspace for a second project is rejected
    assertDomainError(
      () =>
        registerAuthorizedProject(
          {
            project_id: 'proj_overlap_ws',
            project_name: 'Overlap Project',
            project_description: 'Cannot overlap calculator folder',
            requirements: ['Overlap'],
            approved_workspace_ref: 'phase2/test-workspace/calculator/nested/'
          },
          store.env
        ),
      'PROJECT_WORKSPACE_CONFLICT'
    );

    // Original diagnostic project stays untouched
    const commAfter = getProject('chatgpt', { project_id: DEFAULT_PROJECT_ID }, store.env);
    assert.deepEqual(commAfter.project, commInitial.project);

    // Workspace path confinement checks
    assert.equal(
      assertPathWithinProjectWorkspace(reg1.project, 'phase2/test-workspace/calculator/index.html'),
      'phase2/test-workspace/calculator/index.html'
    );
    for (const escapedPath of [
      'phase2/test-workspace/calculator',
      'phase2/test-workspace/calculator-evil/app.js',
      'phase2/test-workspace/sample.txt',
      'extension/popup.js',
      'admin/index.html',
      '../secrets.txt'
    ]) {
      assertDomainError(
        () => assertPathWithinProjectWorkspace(reg1.project, escapedPath),
        'WORKSPACE_ISOLATION_VIOLATION'
      );
    }

    // Strict project data isolation between comm_test and calc_test
    const calcPlan = submitPlan(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        title: 'Calculator Plan',
        summary: 'Isolated plan',
        steps: ['Build UI']
      },
      store.env
    );
    const calcTask = createTask(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        plan_id: calcPlan.plan.plan_id,
        title: 'Build Calculator UI',
        instructions: 'Only visible in calc project',
        acceptance_criteria: ['Accessible controls']
      },
      store.env
    );

    // Default project sees zero plans/tasks from calculator project
    const commSummary = getProject('antigravity', {}, store.env);
    assert.equal(commSummary.summary.plan_count, 0);
    assert.equal(commSummary.summary.task_count, 0);

    // Claiming READY task on comm project must fail with NO_READY_TASKS
    assertDomainError(() => claimTask('antigravity', 'sess-calc-iso', {}, store.env), 'NO_READY_TASKS');

    // Cross-project task creation using calc plan ID in comm project must fail with PROJECT_ISOLATION_VIOLATION
    assertDomainError(
      () =>
        createTask(
          'chatgpt',
          {
            project_id: DEFAULT_PROJECT_ID,
            plan_id: calcPlan.plan.plan_id,
            title: 'Cross-project leak',
            instructions: 'Should be blocked',
            acceptance_criteria: ['Blocked']
          },
          store.env
        ),
      'PROJECT_ISOLATION_VIOLATION'
    );

    // Looking up calc task inside comm project must fail
    assertDomainError(
      () => getTask('chatgpt', { project_id: DEFAULT_PROJECT_ID, task_id: calcTask.task.task_id }, store.env),
      'TASK_NOT_FOUND'
    );
  } finally {
    store.cleanup();
  }
});

test('Review retrieval (getReview) preserves history, handles missing reviews, and enforces cross-project isolation', () => {
  const store = createTempStore();
  try {
    registerAuthorizedProject(
      {
        project_id: 'proj_devbridge_calc_test',
        project_name: 'DevBridge Calculator Test',
        project_description: 'Calculator project',
        requirements: ['Vanilla JS calculator'],
        approved_workspace_ref: 'phase2/test-workspace/calculator/'
      },
      store.env
    );

    const task = createTask(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        title: 'Review Retrieval Task',
        instructions: 'Test getReview',
        acceptance_criteria: ['AC1']
      },
      store.env
    );

    // Missing review handling
    assertDomainError(
      () => getReview('antigravity', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id }, store.env),
      'REVIEW_NOT_FOUND'
    );
    assertDomainError(
      () => getReview('antigravity', { project_id: 'proj_devbridge_calc_test', review_id: 'rev_missing' }, store.env),
      'REVIEW_NOT_FOUND'
    );

    // Attempt 1 -> CHANGES_REQUIRED
    claimTask('antigravity', 's1', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id }, store.env);
    updateTaskStatus('antigravity', 's1', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id, status: 'IN_PROGRESS' }, store.env);
    updateTaskStatus('antigravity', 's1', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id, status: 'TESTING' }, store.env);
    const rep1 = submitReport(
      'antigravity',
      's1',
      {
        project_id: 'proj_devbridge_calc_test',
        task_id: task.task.task_id,
        implementation_summary: 'Pass 1',
        passed_tests: 1,
        failed_tests: 0
      },
      store.env
    );
    const rev1 = submitReview(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        task_id: task.task.task_id,
        report_id: rep1.report.report_id,
        review_decision: 'CHANGES_REQUIRED',
        review_summary: 'Fix screenshot hash',
        identified_problems: ['Hash mismatch on desktop.png'],
        requested_corrections: ['Re-run browser test and record final hash']
      },
      store.env
    );

    const fetched1 = getReview('antigravity', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id }, store.env);
    assert.equal(fetched1.latest_review?.review_id, rev1.review.review_id);
    assert.equal(fetched1.latest_review?.review_decision, 'CHANGES_REQUIRED');
    assert.deepEqual(fetched1.latest_review?.identified_problems, ['Hash mismatch on desktop.png']);
    assert.deepEqual(fetched1.latest_review?.requested_corrections, ['Re-run browser test and record final hash']);
    assert.equal(fetched1.review_count, 1);

    // Cross-project isolation
    assertDomainError(
      () => getReview('antigravity', { project_id: DEFAULT_PROJECT_ID, task_id: task.task.task_id }, store.env),
      'TASK_NOT_FOUND'
    );
    assertDomainError(
      () => getReview('antigravity', { project_id: DEFAULT_PROJECT_ID, review_id: rev1.review.review_id }, store.env),
      'REVIEW_NOT_FOUND'
    );

    // Attempt 2 -> ACCEPTED, review history preserved
    claimTask('antigravity', 's2', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id }, store.env);
    updateTaskStatus('antigravity', 's2', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id, status: 'IN_PROGRESS' }, store.env);
    updateTaskStatus('antigravity', 's2', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id, status: 'TESTING' }, store.env);
    const rep2 = submitReport(
      'antigravity',
      's2',
      {
        project_id: 'proj_devbridge_calc_test',
        task_id: task.task.task_id,
        implementation_summary: 'Pass 2',
        passed_tests: 2,
        failed_tests: 0
      },
      store.env
    );
    const rev2 = submitReview(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        task_id: task.task.task_id,
        report_id: rep2.report.report_id,
        review_decision: 'ACCEPTED',
        review_summary: 'Verified and accepted'
      },
      store.env
    );

    const fetched2 = getReview('antigravity', { project_id: 'proj_devbridge_calc_test', task_id: task.task.task_id }, store.env);
    assert.equal(fetched2.review_count, 2);
    assert.equal(fetched2.reviews?.[0].review_id, rev1.review.review_id);
    assert.equal(fetched2.reviews?.[1].review_id, rev2.review.review_id);
    assert.equal(fetched2.latest_review?.review_id, rev2.review.review_id);
  } finally {
    store.cleanup();
  }
});

test('Controlled task recovery enforces authorization, blocks active leases, rejects duplicates/completed, and preserves history', async () => {
  const store = createTempStore();
  try {
    const t = createTask(
      'chatgpt',
      {
        title: 'Recovery Lifecycle Test',
        instructions: 'Test controlled recovery',
        acceptance_criteria: ['AC']
      },
      store.env
    );

    // Attempt 1 -> report -> CHANGES_REQUIRED -> READY
    claimTask('antigravity', 's1', { task_id: t.task.task_id }, store.env);
    updateTaskStatus('antigravity', 's1', { task_id: t.task.task_id, status: 'IN_PROGRESS' }, store.env);
    updateTaskStatus('antigravity', 's1', { task_id: t.task.task_id, status: 'TESTING' }, store.env);
    const rep1 = submitReport(
      'antigravity',
      's1',
      { task_id: t.task.task_id, implementation_summary: 'Attempt 1', passed_tests: 1, failed_tests: 0 },
      store.env
    );
    const rev1 = submitReview(
      'chatgpt',
      {
        task_id: t.task.task_id,
        report_id: rep1.report.report_id,
        review_decision: 'CHANGES_REQUIRED',
        review_summary: 'Needs fix',
        requested_corrections: ['Fix it']
      },
      store.env
    );

    // Attempt 2 claimed with 1s lease, moves to IN_PROGRESS
    claimTask('antigravity', 's2', { task_id: t.task.task_id, lease_seconds: 1 }, store.env);
    updateTaskStatus('antigravity', 's2', { task_id: t.task.task_id, status: 'IN_PROGRESS' }, store.env);

    // Unauthorized role rejected
    assertDomainError(
      () =>
        recoverTask(
          'antigravity',
          {
            task_id: t.task.task_id,
            owner_authorized: true,
            recovery_reason: 'Self recovery'
          },
          store.env
        ),
      'UNAUTHORIZED_ROLE'
    );

    // Missing/false owner_authorized rejected
    assert.throws(() =>
      recoverTask(
        'chatgpt',
        {
          task_id: t.task.task_id,
          owner_authorized: false as never,
          recovery_reason: 'Missing approval'
        },
        store.env
      )
    );

    // Active claim lease cannot be bypassed
    assertDomainError(
      () =>
        recoverTask(
          'chatgpt',
          {
            task_id: t.task.task_id,
            owner_authorized: true,
            recovery_reason: 'Too early'
          },
          store.env
        ),
      'ACTIVE_CLAIM_LEASE'
    );

    // Wait for lease expiry -> recovery moves expired BLOCKED task to READY
    await new Promise((r) => setTimeout(r, 1150));

    const recovered = recoverTask(
      'chatgpt',
      {
        task_id: t.task.task_id,
        owner_authorized: true,
        recovery_reason: 'Owner authorized recovery after attempt 2 interruption',
        idempotency_key: 'rec-key-1'
      },
      store.env
    );
    assert.equal(recovered.task.status, 'READY');
    assert.equal(recovered.preserved_attempt_number, 2);
    assert.equal(recovered.preserved_report_id, rep1.report.report_id);
    assert.equal(recovered.preserved_review_id, rev1.review.review_id);

    // Duplicate recovery rejected
    assertDomainError(
      () =>
        recoverTask(
          'chatgpt',
          {
            task_id: t.task.task_id,
            owner_authorized: true,
            recovery_reason: 'Duplicate',
            idempotency_key: 'rec-key-1'
          },
          store.env
        ),
      'DUPLICATE_RECOVERY'
    );

    // Re-claim increments attempt_number to 3, submit revised report, accept -> COMPLETED
    const claim3 = claimTask('antigravity', 's3', { task_id: t.task.task_id }, store.env);
    assert.equal(claim3.task.attempt_number, 3);
    updateTaskStatus('antigravity', 's3', { task_id: t.task.task_id, status: 'IN_PROGRESS' }, store.env);
    updateTaskStatus('antigravity', 's3', { task_id: t.task.task_id, status: 'TESTING' }, store.env);
    const rep2 = submitReport(
      'antigravity',
      's3',
      { task_id: t.task.task_id, implementation_summary: 'Attempt 3 fixed', passed_tests: 2, failed_tests: 0 },
      store.env
    );
    const rev2 = submitReview(
      'chatgpt',
      {
        task_id: t.task.task_id,
        report_id: rep2.report.report_id,
        review_decision: 'ACCEPTED',
        review_summary: 'Accepted on attempt 3'
      },
      store.env
    );
    assert.equal(rev2.task.status, 'COMPLETED');

    // Completed task recovery rejected
    assertDomainError(
      () =>
        recoverTask(
          'chatgpt',
          {
            task_id: t.task.task_id,
            owner_authorized: true,
            recovery_reason: 'Cannot reopen completed'
          },
          store.env
        ),
      'INVALID_STATE_TRANSITION'
    );
  } finally {
    store.cleanup();
  }
});

test('Step 2.7A v0.2.2: compact responses, optional history, role-scoped getQueueSummary, and secure renewLease', async () => {
  const store = createTempStore();
  try {
    registerAuthorizedProject(
      {
        project_id: 'proj_devbridge_calc_test',
        project_name: 'DevBridge Calculator Test',
        project_description: 'Calculator project',
        requirements: ['Vanilla JS calculator'],
        approved_workspace_ref: 'phase2/test-workspace/calculator/'
      },
      store.env
    );

    const longInstructions = 'Implement calculator strictly in phase2/test-workspace/calculator/. '.repeat(18);
    const created = createTask(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        title: 'Multi-attempt Token & Lease Test',
        instructions: longInstructions,
        acceptance_criteria: ['2 + 3 = 5', '0.1 + 0.2 = 0.3', 'Division by zero handled', 'No eval()'],
        priority: 'HIGH'
      },
      store.env
    );
    const taskId = created.task.task_id;

    // Antigravity queue summary shows READY task without instructions/history
    const agyReadyQ = getQueueSummary('antigravity', 'sess-a', { project_id: 'proj_devbridge_calc_test' }, store.env);
    assert.equal(agyReadyQ.actionable_count, 1);
    assert.equal(agyReadyQ.actionable_tasks[0].task_id, taskId);
    assert.equal('instructions' in agyReadyQ.actionable_tasks[0], false);

    // ChatGPT queue summary shows 0 actionable tasks while task is READY
    const gptReadyQ = getQueueSummary('chatgpt', 'gpt-sess', { project_id: 'proj_devbridge_calc_test' }, store.env);
    assert.equal(gptReadyQ.actionable_count, 0);

    // Build up multi-attempt history (attempt 1 -> CHANGES_REQUIRED -> attempt 2)
    claimTask('antigravity', 'sess-a', { project_id: 'proj_devbridge_calc_test', task_id: taskId }, store.env);
    updateTaskStatus('antigravity', 'sess-a', { project_id: 'proj_devbridge_calc_test', task_id: taskId, status: 'IN_PROGRESS' }, store.env);
    updateTaskStatus('antigravity', 'sess-a', { project_id: 'proj_devbridge_calc_test', task_id: taskId, status: 'TESTING' }, store.env);
    const rep1 = submitReport(
      'antigravity',
      'sess-a',
      {
        project_id: 'proj_devbridge_calc_test',
        task_id: taskId,
        implementation_summary: 'Detailed implementation report for attempt 1. '.repeat(20),
        passed_tests: 12,
        failed_tests: 0
      },
      store.env
    );

    // ChatGPT queue summary now surfaces WAITING_FOR_REVIEW
    const gptWaitQ = getQueueSummary('chatgpt', 'gpt-sess', { project_id: 'proj_devbridge_calc_test' }, store.env);
    assert.equal(gptWaitQ.actionable_count, 1);
    assert.equal(gptWaitQ.actionable_tasks[0].status, 'WAITING_FOR_REVIEW');

    // Antigravity queue summary must NOT surface WAITING_FOR_REVIEW
    const agyWaitQ = getQueueSummary('antigravity', 'sess-a', { project_id: 'proj_devbridge_calc_test' }, store.env);
    assert.equal(agyWaitQ.actionable_count, 0);

    submitReview(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        task_id: taskId,
        report_id: rep1.report.report_id,
        review_decision: 'CHANGES_REQUIRED',
        review_summary: 'Reconcile desktop screenshot hash',
        identified_problems: ['Hash mismatch'],
        requested_corrections: ['Update report hash']
      },
      store.env
    );

    // Attempt 2: test renewLease security + compact responses
    const claimed2 = claimTask(
      'antigravity',
      'sess-b',
      { project_id: 'proj_devbridge_calc_test', task_id: taskId, lease_seconds: 120, compact: true },
      store.env
    );
    assert.equal('instructions' in claimed2.task, false);
    assert.equal('status_history' in claimed2.task, false);

    const updCompact = updateTaskStatus(
      'antigravity',
      'sess-b',
      { project_id: 'proj_devbridge_calc_test', task_id: taskId, status: 'IN_PROGRESS', compact: true },
      store.env
    );
    assert.equal(updCompact.task.status, 'IN_PROGRESS');
    assert.equal('status_history' in updCompact.task, false);

    // Cross-session queue check: sess-other sees owned_by_current_session=false and no raw claim_session_id
    const otherQ = getQueueSummary('antigravity', 'sess-other', { project_id: 'proj_devbridge_calc_test' }, store.env);
    assert.equal(otherQ.actionable_count, 1);
    assert.equal((otherQ.actionable_tasks[0] as { owned_by_current_session?: boolean }).owned_by_current_session, false);
    assert.equal('claim_session_id' in otherQ.actionable_tasks[0], false);

    // renewLease security checks
    assertDomainError(
      () => renewLease('chatgpt', 'gpt-sess', { project_id: 'proj_devbridge_calc_test', task_id: taskId }, store.env),
      'UNAUTHORIZED_ROLE'
    );
    assertDomainError(
      () => renewLease('antigravity', 'sess-other', { project_id: 'proj_devbridge_calc_test', task_id: taskId }, store.env),
      'CLAIM_OWNERSHIP_MISMATCH'
    );
    assertDomainError(
      () => renewLease('antigravity', 'sess-b', { project_id: DEFAULT_PROJECT_ID, task_id: taskId }, store.env),
      'TASK_NOT_FOUND'
    );

    const historyLenBeforeRenew = (getTask('antigravity', { project_id: 'proj_devbridge_calc_test', task_id: taskId }, store.env).task as { status_history: unknown[] }).status_history.length;
    const renewed = renewLease(
      'antigravity',
      'sess-b',
      { project_id: 'proj_devbridge_calc_test', task_id: taskId, lease_seconds: 1800 },
      store.env
    );
    assert.equal(renewed.ok, true);
    assert.equal(renewed.lease_seconds, 1800);
    assert.equal(renewed.status, 'IN_PROGRESS');

    // Measure full vs compact sizes across getTask, getReview, getReport, getQueueSummary
    const fullTask = getTask('antigravity', { project_id: 'proj_devbridge_calc_test', task_id: taskId }, store.env);
    assert.equal((fullTask.task as { status_history: unknown[] }).status_history.length, historyLenBeforeRenew, 'renewLease must not bloat status_history');
    const compactTask = getTask(
      'antigravity',
      { project_id: 'proj_devbridge_calc_test', task_id: taskId, compact: true },
      store.env
    );
    assert.equal('status_history' in (compactTask.task as Record<string, unknown>), false);

    const compactWithHist = getTask(
      'antigravity',
      { project_id: 'proj_devbridge_calc_test', task_id: taskId, compact: true, include_history: true },
      store.env
    );
    assert.equal(Array.isArray((compactWithHist.task as { status_history?: unknown[] }).status_history), true);

    const fullReview = getReview('antigravity', { project_id: 'proj_devbridge_calc_test', task_id: taskId }, store.env);
    const compactReview = getReview(
      'antigravity',
      { project_id: 'proj_devbridge_calc_test', task_id: taskId, compact: true },
      store.env
    );
    assert.equal(Array.isArray(fullReview.reviews), true);
    assert.equal('reviews' in compactReview, false);

    const fullReport = getReport('chatgpt', { project_id: 'proj_devbridge_calc_test', task_id: taskId }, store.env);
    const compactReport = getReport(
      'chatgpt',
      { project_id: 'proj_devbridge_calc_test', task_id: taskId, compact: true },
      store.env
    );
    assert.equal(Array.isArray(fullReport.reports), true);
    assert.equal('reports' in compactReport, false);

    const fullTaskBytes = JSON.stringify(fullTask).length;
    const compactTaskBytes = JSON.stringify(compactTask).length;
    const queueBytes = JSON.stringify(otherQ).length;
    const fullRevBytes = JSON.stringify(fullReview).length;
    const compactRevBytes = JSON.stringify(compactReview).length;
    const fullRepBytes = JSON.stringify(fullReport).length;
    const compactRepBytes = JSON.stringify(compactReport).length;

    assert.ok(compactTaskBytes < fullTaskBytes * 0.5, `Expected >50% reduction on compact getTask (${compactTaskBytes} vs ${fullTaskBytes})`);
    assert.ok(queueBytes < fullTaskBytes * 0.4, `Expected >60% reduction on getQueueSummary (${queueBytes} vs ${fullTaskBytes})`);
    assert.ok(compactRevBytes < fullRevBytes * 0.7, `Expected significant reduction on compact getReview (${compactRevBytes} vs ${fullRevBytes})`);
    assert.ok(compactRepBytes < fullRepBytes * 0.7, `Expected significant reduction on compact getReport (${compactRepBytes} vs ${fullRepBytes})`);

    console.log(
      'TOKEN_REDUCTION_EVIDENCE:',
      JSON.stringify({
        get_task: { full_bytes: fullTaskBytes, compact_bytes: compactTaskBytes, reduction_pct: Number((((fullTaskBytes - compactTaskBytes) / fullTaskBytes) * 100).toFixed(1)) },
        queue_vs_get_task: { full_bytes: fullTaskBytes, queue_bytes: queueBytes, reduction_pct: Number((((fullTaskBytes - queueBytes) / fullTaskBytes) * 100).toFixed(1)) },
        get_review: { full_bytes: fullRevBytes, compact_bytes: compactRevBytes, reduction_pct: Number((((fullRevBytes - compactRevBytes) / fullRevBytes) * 100).toFixed(1)) },
        get_report: { full_bytes: fullRepBytes, compact_bytes: compactRepBytes, reduction_pct: Number((((fullRepBytes - compactRepBytes) / fullRepBytes) * 100).toFixed(1)) }
      })
    );

    // Expired lease cannot be renewed; expires safely to BLOCKED
    updateTaskStatus('antigravity', 'sess-b', { project_id: 'proj_devbridge_calc_test', task_id: taskId, status: 'TESTING' }, store.env);
    renewLease('antigravity', 'sess-b', { project_id: 'proj_devbridge_calc_test', task_id: taskId, lease_seconds: 60 }, store.env);
    // Short-lease task expiration test using claimTask(1s) on a second task
    const shortTask = createTask(
      'chatgpt',
      {
        project_id: 'proj_devbridge_calc_test',
        title: 'Short Lease Expiry Test',
        instructions: 'Expire before renew',
        acceptance_criteria: ['Expires safely']
      },
      store.env
    );
    claimTask('antigravity', 'sess-exp', { project_id: 'proj_devbridge_calc_test', task_id: shortTask.task.task_id, lease_seconds: 1 }, store.env);
    await new Promise((r) => setTimeout(r, 1150));
    assertDomainError(
      () => renewLease('antigravity', 'sess-exp', { project_id: 'proj_devbridge_calc_test', task_id: shortTask.task.task_id }, store.env),
      'CLAIM_REQUIRED'
    );
    const expiredCheck = getTask('chatgpt', { project_id: 'proj_devbridge_calc_test', task_id: shortTask.task.task_id, compact: true }, store.env);
    assert.equal(expiredCheck.task?.status, 'BLOCKED');
  } finally {
    store.cleanup();
  }
});
