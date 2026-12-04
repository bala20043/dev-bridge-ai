import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { submitReport } from '../dist/src/communication/report-service.js';
import { getReview } from '../dist/src/communication/review-service.js';
import { claimTask, createTask, getTask, updateTaskStatus } from '../dist/src/communication/task-service.js';
import { CodexReviewRunner } from '../dist/src/watcher/codex-review-runner.js';
import { DevBridgeStoreWatcher } from '../dist/src/watcher/store-watcher.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-codex-proto-'));
const tempStore = path.join(tempRoot, 'store');
const isolatedCwd = path.join(tempRoot, 'empty-cwd');
fs.mkdirSync(isolatedCwd, { recursive: true });
const env = { DEVBRIDGE_STORE_DIR: tempStore };

const runs = [];
const runner = new CodexReviewRunner({
  storeDirOverride: tempStore,
  isolatedCwd,
  onRunCompleted: (res) => {
    runs.push(res);
  }
});

const watcher = new DevBridgeStoreWatcher({
  env,
  debounceMs: 50,
  notifyOnStartup: false,
  onNotification: async (notification) => {
    await runner.handleNotification(notification);
  }
});

try {
  const proj = registerAuthorizedProject(
    {
      project_id: 'proj_devbridge_codex_proto',
      project_name: 'Codex Event Review Prototype',
      project_description: 'Isolated prototype store for event-triggered Codex review.',
      requirements: ['Verify report review and completion with restricted MCP tools.'],
      approved_workspace_ref: 'phase2/test-workspace/codex-proto/'
    },
    env
  );

  const created = createTask(
    'chatgpt',
    {
      project_id: proj.project.project_id,
      title: 'Isolated Prototype Diagnostic Task',
      instructions: 'Simulated worker output for Codex review prototype.',
      acceptance_criteria: ['All checks passed'],
      priority: 'HIGH'
    },
    env
  );
  const taskId = created.task.task_id;

  // Start watcher BEFORE report arrives -> 0 idle AI calls during READY/CLAIMED/IN_PROGRESS/TESTING
  await watcher.start();

  claimTask('antigravity', 'proto-sess', { project_id: proj.project.project_id, task_id: taskId }, env);
  updateTaskStatus('antigravity', 'proto-sess', { project_id: proj.project.project_id, task_id: taskId, status: 'IN_PROGRESS' }, env);
  updateTaskStatus('antigravity', 'proto-sess', { project_id: proj.project.project_id, task_id: taskId, status: 'TESTING' }, env);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(runs.length, 0, 'Zero idle AI calls before WAITING_FOR_REVIEW');

  const rep = submitReport(
    'antigravity',
    'proto-sess',
    {
      project_id: proj.project.project_id,
      task_id: taskId,
      implementation_summary: 'Isolated prototype checks completed cleanly.',
      modified_files: ['phase2/test-workspace/codex-proto/result.txt'],
      commands_executed: ['node --test'],
      test_results: '5/5 prototype checks passed',
      passed_tests: 5,
      failed_tests: 0,
      completion_status: 'READY_FOR_REVIEW'
    },
    env
  );

  // Wait for watcher -> CodexReviewRunner -> COMPLETED
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && runs.length === 0) {
    await new Promise((r) => setTimeout(r, 250));
  }

  assert.equal(runs.length, 1, 'Expected exactly 1 Codex review execution');
  // Trigger duplicate scans to verify duplicate prevention
  await watcher.scanOnce();
  await watcher.scanOnce();
  assert.equal(runs.length, 1, 'Duplicate scans must not trigger duplicate Codex reviews');

  const run = runs[0];
  assert.equal(run.exit_code, 0);
  assert.deepEqual(
    run.mcp_calls.map((c) => c.tool).sort(),
    ['get_report', 'submit_review']
  );

  const finalTask = getTask('chatgpt', { project_id: proj.project.project_id, task_id: taskId }, env);
  const finalReview = getReview('chatgpt', { project_id: proj.project.project_id, task_id: taskId }, env);
  assert.equal(finalTask.task?.status, 'COMPLETED');
  assert.equal(finalReview.latest_review?.review_decision, 'ACCEPTED');

  console.log(
    'CODEX_PROTO_RESULT:',
    JSON.stringify({
      project_id: proj.project.project_id,
      task_id: taskId,
      report_id: rep.report.report_id,
      review_id: finalReview.latest_review?.review_id,
      review_decision: finalReview.latest_review?.review_decision,
      final_task_status: finalTask.task?.status,
      exit_code: run.exit_code,
      duration_ms: run.duration_ms,
      mcp_calls: run.mcp_calls,
      usage: run.usage,
      agent_message: run.agent_message
    })
  );
} finally {
  await watcher.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

