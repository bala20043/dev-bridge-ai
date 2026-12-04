import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { getProject, registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { getReview } from '../dist/src/communication/review-service.js';
import { getTask } from '../dist/src/communication/task-service.js';
import { CodexPlannerRunner } from '../dist/src/watcher/codex-planner-runner.js';
import { CodexReviewRunner } from '../dist/src/watcher/codex-review-runner.js';
import { DevBridgeStoreWatcher } from '../dist/src/watcher/store-watcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '..');
const AGY_BUNDLE = path.join(PHASE2_ROOT, 'plugins', 'antigravity', 'server', 'devbridge-antigravity.mjs');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-e2e-full-'));
const tempStore = path.join(tempRoot, 'store');
const isolatedCwd = path.join(tempRoot, 'empty-cwd');
const planDedupFile = path.join(tempRoot, 'plan-dedup.json');
const reviewDedupFile = path.join(tempRoot, 'review-dedup.json');
const workDir = path.join(PHASE2_ROOT, 'test-workspace', 'e2e-auto-proto');
fs.mkdirSync(isolatedCwd, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });

const env = { DEVBRIDGE_STORE_DIR: tempStore };
const e2eStartMs = Date.now();

async function callMcp(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  const txt = res.content.find((c) => c.type === 'text')?.text ?? '{}';
  return { isError: Boolean(res.isError), payload: JSON.parse(txt) };
}

let agyClient;
let watcher;

try {
  // 1. Project request
  const proj = registerAuthorizedProject(
    {
      project_id: 'proj_devbridge_e2e_proto',
      project_name: 'DevBridge E2E Automation Prototype',
      project_description: 'Isolated end-to-end automated lifecycle with correction cycle.',
      requirements: [
        'Write a harmless greeting module strictly inside phase2/test-workspace/e2e-auto-proto/hello.txt.',
        'Report exact passed_tests and failed_tests counts.'
      ],
      approved_workspace_ref: 'phase2/test-workspace/e2e-auto-proto/'
    },
    env
  );

  const codexRuns = [];

  // 2. Codex planning -> READY task
  const planner1 = new CodexPlannerRunner({
    storeDirOverride: tempStore,
    isolatedCwd,
    dedupStatePath: planDedupFile,
    onRunCompleted: (r) => codexRuns.push({ stage: 'plan', ...r })
  });
  const planRes = await planner1.handlePlanningEvent({
    request_id: 'e2e_req_1',
    project_id: proj.project.project_id,
    goal_summary: 'Create 1 plan and 1 READY task strictly within phase2/test-workspace/e2e-auto-proto/.'
  });
  assert.equal(planRes?.exit_code, 0);

  const tasksAfterPlan = getTask('chatgpt', { project_id: proj.project.project_id, compact: true }, env);
  assert.equal(tasksAfterPlan.count, 1);
  const taskId = tasksAfterPlan.tasks[0].task_id;
  assert.equal(tasksAfterPlan.tasks[0].status, 'READY');

  // Connect Antigravity v0.2.2 stdio MCP client pointed at isolated tempStore
  agyClient = new Client({ name: 'e2e-agy-worker', version: '0.2.2' });
  await agyClient.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [AGY_BUNDLE],
      env: { ...process.env, DEVBRIDGE_STORE_DIR: tempStore },
      stderr: 'pipe'
    })
  );

  async function runAntigravityAttempt(attemptExpected) {
    const q = await callMcp(agyClient, 'get_queue_summary', { project_id: proj.project.project_id });
    assert.equal(q.isError, false);
    assert.equal(q.payload.actionable_count, 1);

    const claim = await callMcp(agyClient, 'claim_task', {
      project_id: proj.project.project_id,
      task_id: taskId,
      lease_seconds: 120,
      compact: true
    });
    assert.equal(claim.isError, false);
    assert.equal(claim.payload.task.attempt_number, attemptExpected);

    await callMcp(agyClient, 'update_status', {
      project_id: proj.project.project_id,
      task_id: taskId,
      status: 'IN_PROGRESS',
      compact: true
    });
    await callMcp(agyClient, 'renew_lease', {
      project_id: proj.project.project_id,
      task_id: taskId,
      lease_seconds: 300
    });

    if (attemptExpected === 1) {
      // Intentional failing check on attempt 1 to trigger CHANGES_REQUIRED from Codex review
      fs.writeFileSync(path.join(workDir, 'hello.txt'), 'INCOMPLETE\n', 'utf8');
      await callMcp(agyClient, 'update_status', {
        project_id: proj.project.project_id,
        task_id: taskId,
        status: 'TESTING',
        compact: true
      });
      await callMcp(agyClient, 'submit_report', {
        project_id: proj.project.project_id,
        task_id: taskId,
        implementation_summary: 'Attempt 1 incomplete: validation check failed (failed_tests=1).',
        modified_files: ['phase2/test-workspace/e2e-auto-proto/hello.txt'],
        commands_executed: ['node --check'],
        test_results: '0 passed, 1 failed (incomplete greeting)',
        passed_tests: 0,
        failed_tests: 1,
        completion_status: 'READY_FOR_REVIEW',
        compact: true
      });
    } else {
      // Attempt 2: retrieve review via get_review, fix file, pass tests, submit revised report
      const rev = await callMcp(agyClient, 'get_review', {
        project_id: proj.project.project_id,
        task_id: taskId,
        compact: true
      });
      assert.equal(rev.isError, false);
      assert.equal(rev.payload.latest_review.review_decision, 'CHANGES_REQUIRED');

      fs.writeFileSync(path.join(workDir, 'hello.txt'), 'Hello from DevBridge Step 2.7 E2E\n', 'utf8');
      await callMcp(agyClient, 'update_status', {
        project_id: proj.project.project_id,
        task_id: taskId,
        status: 'TESTING',
        compact: true
      });
      await callMcp(agyClient, 'submit_report', {
        project_id: proj.project.project_id,
        task_id: taskId,
        implementation_summary: 'Attempt 2 fixed per get_review feedback: hello.txt updated and verified (2/2 passed).',
        modified_files: ['phase2/test-workspace/e2e-auto-proto/hello.txt'],
        commands_executed: ['node --check'],
        test_results: '2 passed, 0 failed',
        passed_tests: 2,
        failed_tests: 0,
        completion_status: 'READY_FOR_REVIEW',
        compact: true
      });
    }
  }

  let handledAttempt1Review = false;
  let handledAttempt2Review = false;

  const startWatcherLoop = async (reviewRunner, onReady) => {
    const w = new DevBridgeStoreWatcher({
      env,
      debounceMs: 40,
      notifyOnStartup: true,
      onNotification: async (n) => {
        if (n.notification_type === 'TASK_WAITING_FOR_REVIEW') {
          await reviewRunner.handleNotification(n);
        } else if (n.notification_type === 'TASK_READY' && onReady) {
          await onReady(n);
        }
      }
    });
    await w.start();
    return w;
  };

  // 3-4. Watcher #1: Antigravity attempt 1 -> Codex review #1 (CHANGES_REQUIRED)
  const reviewer1 = new CodexReviewRunner({
    storeDirOverride: tempStore,
    isolatedCwd,
    dedupStatePath: reviewDedupFile,
    onRunCompleted: (r) => {
      codexRuns.push({ stage: 'review_1', ...r });
      handledAttempt1Review = true;
    }
  });

  let ranAttempt1 = false;
  watcher = await startWatcherLoop(reviewer1, async () => {
    if (!ranAttempt1) {
      ranAttempt1 = true;
      await runAntigravityAttempt(1);
    }
  });

  const deadline1 = Date.now() + 90_000;
  while (Date.now() < deadline1 && !handledAttempt1Review) {
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(handledAttempt1Review, true, 'Expected Codex review #1 to complete');
  await watcher.stop();
  watcher = undefined;

  const afterRev1 = getTask('chatgpt', { project_id: proj.project.project_id, task_id: taskId, compact: true }, env);
  assert.equal(afterRev1.task.status, 'READY', 'Attempt 1 CHANGES_REQUIRED must reopen task to READY');

  // 5. Simulate process restart: fresh Planner + Reviewer + Watcher with persistent dedup files
  const plannerAfterRestart = new CodexPlannerRunner({
    storeDirOverride: tempStore,
    isolatedCwd,
    dedupStatePath: planDedupFile
  });
  const dupPlanCheck = await plannerAfterRestart.handlePlanningEvent({
    request_id: 'e2e_req_1',
    project_id: proj.project.project_id
  });
  assert.equal(dupPlanCheck, null, 'Restarted planner must not duplicate existing plan/task');

  const reviewer2 = new CodexReviewRunner({
    storeDirOverride: tempStore,
    isolatedCwd,
    dedupStatePath: reviewDedupFile,
    onRunCompleted: (r) => {
      codexRuns.push({ stage: 'review_2', ...r });
      handledAttempt2Review = true;
    }
  });

  let ranAttempt2 = false;
  watcher = await startWatcherLoop(reviewer2, async () => {
    if (!ranAttempt2) {
      ranAttempt2 = true;
      await runAntigravityAttempt(2);
    }
  });

  const deadline2 = Date.now() + 90_000;
  while (Date.now() < deadline2 && !handledAttempt2Review) {
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(handledAttempt2Review, true, 'Expected Codex review #2 to complete');
  await watcher.stop();
  watcher = undefined;

  const finalTask = getTask('chatgpt', { project_id: proj.project.project_id, task_id: taskId }, env);
  const finalReviews = getReview('chatgpt', { project_id: proj.project.project_id, task_id: taskId }, env);
  const finalProj = getProject('chatgpt', { project_id: proj.project.project_id }, env);

  assert.equal(finalTask.task.status, 'COMPLETED');
  assert.equal(finalTask.task.attempt_number, 2);
  assert.equal(finalReviews.review_count, 2);
  assert.equal(finalReviews.latest_review.review_decision, 'ACCEPTED');

  const totalUsage = codexRuns.reduce(
    (acc, r) => {
      if (r.usage) {
        acc.input_tokens += r.usage.input_tokens;
        acc.cached_input_tokens += r.usage.cached_input_tokens;
        acc.output_tokens += r.usage.output_tokens;
      }
      return acc;
    },
    { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }
  );

  console.log(
    'E2E_FULL_AUTOMATION_RESULT:',
    JSON.stringify({
      project_id: proj.project.project_id,
      plan_count: finalProj.summary.plan_count,
      task_id: taskId,
      final_status: finalTask.task.status,
      attempt_number: finalTask.task.attempt_number,
      report_count: finalProj.summary.report_count,
      review_count: finalReviews.review_count,
      review_decisions: finalReviews.reviews.map((r) => r.review_decision),
      total_duration_ms: Date.now() - e2eStartMs,
      total_codex_usage: totalUsage,
      codex_runs: codexRuns.map((r) => ({
        stage: r.stage,
        exit_code: r.exit_code,
        duration_ms: r.duration_ms,
        mcp_calls: r.mcp_calls,
        usage: r.usage
      }))
    })
  );
} finally {
  await watcher?.stop().catch(() => {});
  await agyClient?.close().catch(() => {});
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.rmSync(workDir, { recursive: true, force: true });
}

