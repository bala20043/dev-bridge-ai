import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getProject, registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { getQueueSummary, getTask } from '../dist/src/communication/task-service.js';
import { CodexPlannerRunner } from '../dist/src/watcher/codex-planner-runner.js';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-codex-plan-proto-'));
const tempStore = path.join(tempRoot, 'store');
const isolatedCwd = path.join(tempRoot, 'empty-cwd');
fs.mkdirSync(isolatedCwd, { recursive: true });
const env = { DEVBRIDGE_STORE_DIR: tempStore };

const runs = [];
const planner = new CodexPlannerRunner({
  storeDirOverride: tempStore,
  isolatedCwd,
  onRunCompleted: (res) => {
    runs.push(res);
  }
});

try {
  const proj = registerAuthorizedProject(
    {
      project_id: 'proj_devbridge_codex_plan_proto',
      project_name: 'Codex Event Planning Prototype',
      project_description: 'Isolated prototype store for event-triggered Codex planning and task creation.',
      requirements: [
        'Create a minimal offline diagnostic script strictly inside phase2/test-workspace/codex-plan-proto/.',
        'Verify output without external dependencies.'
      ],
      approved_workspace_ref: 'phase2/test-workspace/codex-plan-proto/'
    },
    env
  );

  assert.equal(runs.length, 0, 'Zero idle AI calls before planning trigger');

  // Trigger planning event once
  const firstRun = await planner.handlePlanningEvent({
    request_id: 'req_plan_proto_1',
    project_id: proj.project.project_id,
    goal_summary: 'Create one concise plan and one READY implementation task strictly inside phase2/test-workspace/codex-plan-proto/.'
  });
  assert.ok(firstRun, 'Expected planning run to execute');
  assert.equal(firstRun.exit_code, 0);
  assert.equal(runs.length, 1);

  // Duplicate event with same OR different request_id must be suppressed (0 AI calls)
  const dupSame = await planner.handlePlanningEvent({
    request_id: 'req_plan_proto_1',
    project_id: proj.project.project_id
  });
  const dupNewReq = await planner.handlePlanningEvent({
    request_id: 'req_plan_proto_2',
    project_id: proj.project.project_id
  });
  assert.equal(dupSame, null, 'Duplicate request_id must be suppressed');
  assert.equal(dupNewReq, null, 'Existing plan/task must suppress redundant planning with 0 AI calls');
  assert.equal(runs.length, 1);

  assert.deepEqual(
    firstRun.mcp_calls.map((c) => c.tool).sort(),
    ['create_task', 'get_project', 'submit_plan']
  );

  const projState = getProject('chatgpt', { project_id: proj.project.project_id }, env);
  assert.equal(projState.summary.plan_count, 1);
  assert.equal(projState.summary.task_count, 1);

  const tasks = getTask('chatgpt', { project_id: proj.project.project_id, compact: true }, env);
  assert.equal(tasks.count, 1);
  assert.equal(tasks.tasks?.[0].status, 'READY');

  const agyQueue = getQueueSummary('antigravity', 'proto-agy', { project_id: proj.project.project_id }, env);
  assert.equal(agyQueue.actionable_count, 1);

  console.log(
    'CODEX_PLANNER_PROTO_RESULT:',
    JSON.stringify({
      project_id: proj.project.project_id,
      plan_count: projState.summary.plan_count,
      latest_plan_id: projState.summary.latest_plan_id,
      task_id: tasks.tasks?.[0].task_id,
      task_status: tasks.tasks?.[0].status,
      agy_actionable_count: agyQueue.actionable_count,
      exit_code: firstRun.exit_code,
      duration_ms: firstRun.duration_ms,
      mcp_calls: firstRun.mcp_calls,
      usage: firstRun.usage,
      agent_message: firstRun.agent_message
    })
  );
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

