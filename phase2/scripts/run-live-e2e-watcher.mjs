import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { getTask } from '../dist/src/communication/task-service.js';
import { safeRemoveDirWithRetries } from '../dist/src/watcher/codex-exec-helper.js';
import { CodexPlannerRunner } from '../dist/src/watcher/codex-planner-runner.js';
import { CodexReviewRunner } from '../dist/src/watcher/codex-review-runner.js';
import { DevBridgeStoreWatcher } from '../dist/src/watcher/store-watcher.js';

const PROJECT_ID = 'proj_devbridge_live_e2e';
const WORKSPACE_REF = 'phase2/test-workspace/live-e2e-mini/';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-live-e2e-'));
const isolatedCwd = path.join(tempRoot, 'empty-cwd');
const planDedupFile = path.join(tempRoot, 'plan-dedup.json');
const reviewDedupFile = path.join(tempRoot, 'review-dedup.json');
fs.mkdirSync(isolatedCwd, { recursive: true });

const codexRuns = [];

const proj = registerAuthorizedProject({
  project_id: PROJECT_ID,
  project_name: 'DevBridge Live E2E Mini-Project',
  project_description: 'Isolated live IDE + Codex CLI end-to-end automation verification.',
  requirements: [
    'Create phase2/test-workspace/live-e2e-mini/sum.js and sum.test.js strictly inside phase2/test-workspace/live-e2e-mini/.',
    'Verify sum(2, 3) === 5 and decimal precision sum(0.1, 0.2) === 0.3 using node --test or node assert.'
  ],
  approved_workspace_ref: WORKSPACE_REF
});

console.log('LIVE_E2E_PROJECT_REGISTERED:', JSON.stringify({ project_id: proj.project.project_id, created: proj.created }));

const planner = new CodexPlannerRunner({
  isolatedCwd,
  dedupStatePath: planDedupFile,
  onRunCompleted: (r) => {
    codexRuns.push({ stage: 'plan', ...r });
    console.log('LIVE_E2E_PLAN_COMPLETED:', JSON.stringify({ exit_code: r.exit_code, duration_ms: r.duration_ms, mcp_calls: r.mcp_calls, usage: r.usage }));
  }
});

const planRes = await planner.handlePlanningEvent({
  request_id: 'live_e2e_req_1',
  project_id: PROJECT_ID,
  goal_summary: 'Create 1 plan and 1 READY task to implement sum.js (with 0.1+0.2=0.3 precision) and sum.test.js strictly in phase2/test-workspace/live-e2e-mini/.'
});

if (!planRes) {
  console.log('LIVE_E2E_PLAN_SKIPPED_EXISTING');
}

// Test restart recovery on planner (must suppress duplicate)
const plannerRestarted = new CodexPlannerRunner({
  isolatedCwd,
  dedupStatePath: planDedupFile
});
const dupCheck = await plannerRestarted.handlePlanningEvent({
  request_id: 'live_e2e_req_1',
  project_id: PROJECT_ID
});
console.log('LIVE_E2E_PLANNER_RESTART_DEDUP:', dupCheck === null ? 'SUPPRESSED' : 'UNEXPECTED_RUN');

let completed = false;
const reviewer = new CodexReviewRunner({
  isolatedCwd,
  dedupStatePath: reviewDedupFile,
  onRunCompleted: (r) => {
    codexRuns.push({ stage: `review_${codexRuns.length}`, ...r });
    console.log('LIVE_E2E_REVIEW_COMPLETED:', JSON.stringify({ task_id: r.task_id, report_id: r.report_id, exit_code: r.exit_code, duration_ms: r.duration_ms, mcp_calls: r.mcp_calls, usage: r.usage, agent_message: r.agent_message }));
    const t = getTask('chatgpt', { project_id: PROJECT_ID, task_id: r.task_id, compact: true });
    if (t.task?.status === 'COMPLETED') {
      completed = true;
    }
  }
});

const watcher = new DevBridgeStoreWatcher({
  debounceMs: 60,
  notifyOnStartup: true,
  onNotification: async (n) => {
    if (n.project_id !== PROJECT_ID) return;
    if (n.notification_type === 'TASK_WAITING_FOR_REVIEW') {
      await reviewer.handleNotification(n);
    }
  }
});

await watcher.start();
console.log('LIVE_E2E_WATCHER_LISTENING');

const deadline = Date.now() + 180_000;
while (!completed && Date.now() < deadline) {
  const tasks = getTask('chatgpt', { project_id: PROJECT_ID, compact: true });
  if (tasks.tasks?.some((t) => t.status === 'COMPLETED')) {
    completed = true;
    break;
  }
  await new Promise((r) => setTimeout(r, 500));
}

await watcher.stop();
await reviewer.awaitIdle();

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

const cleanedUp = await safeRemoveDirWithRetries(tempRoot);
console.log(
  'LIVE_E2E_WATCHER_SUMMARY:',
  JSON.stringify({ completed, total_usage: totalUsage, codex_runs: codexRuns.length, cleaned_up: cleanedUp })
);

