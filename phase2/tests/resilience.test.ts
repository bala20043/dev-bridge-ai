import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { submitPlan } from '../src/communication/plan-service.js';
import { registerAuthorizedProject } from '../src/communication/project-service.js';
import { submitReport } from '../src/communication/report-service.js';
import { claimTask, createTask, getTask, updateTaskStatus } from '../src/communication/task-service.js';
import { safeRemoveDirWithRetries } from '../src/watcher/codex-exec-helper.js';
import { CodexPlannerRunner } from '../src/watcher/codex-planner-runner.js';
import { CodexReviewRunner, type CodexReviewRunResult } from '../src/watcher/codex-review-runner.js';
import { DevBridgeStoreWatcher } from '../src/watcher/store-watcher.js';

function createTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-resilience-'));
  const storeDir = path.join(root, 'store');
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(cwd, { recursive: true });
  return {
    root,
    storeDir,
    cwd,
    env: { DEVBRIDGE_STORE_DIR: storeDir },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
}

function writeMockCodexScript(dir: string, scriptBodyJs: string): string {
  const jsPath = path.join(dir, 'mock-codex.mjs');
  fs.writeFileSync(jsPath, scriptBodyJs, 'utf8');
  return jsPath;
}

test('Partial plan recovery, persistent deduplication across restarts, quota failure handling, and security flags', async () => {
  const tmp = createTempEnv();
  const dedupFile = path.join(tmp.root, 'runner-dedup.json');
  const argsLog = path.join(tmp.root, 'codex-args.jsonl');

  try {
    const proj = registerAuthorizedProject(
      {
        project_id: 'proj_resilience_test',
        project_name: 'Resilience Test',
        project_description: 'Verify partial plan recovery, persistent dedup, quota failures, and security.',
        requirements: ['Isolated check'],
        approved_workspace_ref: 'phase2/test-workspace/resilience-test/'
      },
      tmp.env
    );

    // Seed partial plan (plan_count=1, task_count=0)
    const plan = submitPlan(
      'chatgpt',
      {
        project_id: proj.project.project_id,
        title: 'Partial Plan',
        summary: 'Plan exists before crash',
        steps: ['Step 1']
      },
      tmp.env
    );

    const mockJs = writeMockCodexScript(
      tmp.root,
      `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
      if (process.env.MOCK_QUOTA_FAIL === '1') {
        console.error('error: usage quota exceeded');
        process.exit(1);
      }
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 } }));
      `
    );

    // 1. Quota failure does NOT mark dedup key as handled
    process.env.MOCK_QUOTA_FAIL = '1';
    const plannerFail = new CodexPlannerRunner({
      codexExecutable: process.execPath,
      codexArgsPrefix: [mockJs],
      storeDirOverride: tmp.storeDir,
      isolatedCwd: tmp.cwd,
      dedupStatePath: dedupFile
    });
    const failedRun = await plannerFail.handlePlanningEvent({
      request_id: 'req_partial_1',
      project_id: proj.project.project_id
    });
    assert.equal(failedRun?.exit_code, 1);
    delete process.env.MOCK_QUOTA_FAIL;

    // 2. Retry after quota recovery -> partial plan recovery runs with restricted tools [get_project, create_task] (NO submit_plan) and NO --ignore-rules
    const plannerRecover = new CodexPlannerRunner({
      codexExecutable: process.execPath,
      codexArgsPrefix: [mockJs],
      storeDirOverride: tmp.storeDir,
      isolatedCwd: tmp.cwd,
      dedupStatePath: dedupFile
    });
    const recRun = await plannerRecover.handlePlanningEvent({
      request_id: 'req_partial_1',
      project_id: proj.project.project_id
    });
    assert.equal(recRun?.exit_code, 0);

    const recordedCalls = fs
      .readFileSync(argsLog, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as string[]);
    const lastArgs = recordedCalls[recordedCalls.length - 1];
    assert.equal(lastArgs.includes('--ignore-rules'), false, 'Must not bypass execpolicy rules');
    assert.equal(lastArgs.includes('--dangerously-bypass-approvals-and-sandbox'), false);
    assert.equal(lastArgs.includes('-s') && lastArgs.includes('read-only'), true);
    assert.equal(
      lastArgs.some((a) => a.includes('enabled_tools=["get_project","create_task"]')),
      true,
      `Partial plan recovery must omit submit_plan; got: ${JSON.stringify(lastArgs)}`
    );
    assert.equal(
      lastArgs.some((a) => a.includes(plan.plan.plan_id)),
      true,
      'Partial plan prompt must reference existing plan_id'
    );

    // 3. Persistent deduplication across simulated restart
    const plannerRestarted = new CodexPlannerRunner({
      codexExecutable: process.execPath,
      codexArgsPrefix: [mockJs],
      storeDirOverride: tmp.storeDir,
      isolatedCwd: tmp.cwd,
      dedupStatePath: dedupFile
    });
    const dupAfterRestart = await plannerRestarted.handlePlanningEvent({
      request_id: 'req_partial_1',
      project_id: proj.project.project_id
    });
    assert.equal(dupAfterRestart, null, 'Persistent dedup must suppress replay after restart');

    // 4. Review runner persistent dedup + quota failure isolation
    const t = createTask(
      'chatgpt',
      {
        project_id: proj.project.project_id,
        plan_id: plan.plan.plan_id,
        title: 'Review Dedup Task',
        instructions: 'Test review runner dedup',
        acceptance_criteria: ['AC1']
      },
      tmp.env
    );
    claimTask('antigravity', 's1', { project_id: proj.project.project_id, task_id: t.task.task_id }, tmp.env);
    updateTaskStatus('antigravity', 's1', { project_id: proj.project.project_id, task_id: t.task.task_id, status: 'IN_PROGRESS' }, tmp.env);
    updateTaskStatus('antigravity', 's1', { project_id: proj.project.project_id, task_id: t.task.task_id, status: 'TESTING' }, tmp.env);
    const rep = submitReport(
      'antigravity',
      's1',
      { project_id: proj.project.project_id, task_id: t.task.task_id, implementation_summary: 'Done', passed_tests: 1, failed_tests: 0 },
      tmp.env
    );

    const revDedupFile = path.join(tmp.root, 'review-dedup.json');
    const reviewCallsBefore = recordedCalls.length;
    const reviewRunner1 = new CodexReviewRunner({
      codexExecutable: process.execPath,
      codexArgsPrefix: [mockJs],
      storeDirOverride: tmp.storeDir,
      isolatedCwd: tmp.cwd,
      dedupStatePath: revDedupFile
    });
    const watcher1 = new DevBridgeStoreWatcher({
      env: tmp.env,
      debounceMs: 30,
      notifyOnStartup: true,
      onNotification: async (n) => {
        await reviewRunner1.handleNotification(n);
      }
    });
    await watcher1.start();
    await watcher1.stop();

    const afterFirstWatch = fs.readFileSync(argsLog, 'utf8').trim().split(/\r?\n/).length;
    assert.equal(afterFirstWatch, reviewCallsBefore + 1);

    // Restart watcher + reviewRunner with same revDedupFile -> 0 duplicate Codex invocations
    const reviewRunner2 = new CodexReviewRunner({
      codexExecutable: process.execPath,
      codexArgsPrefix: [mockJs],
      storeDirOverride: tmp.storeDir,
      isolatedCwd: tmp.cwd,
      dedupStatePath: revDedupFile
    });
    const watcher2 = new DevBridgeStoreWatcher({
      env: tmp.env,
      debounceMs: 30,
      notifyOnStartup: true,
      onNotification: async (n) => {
        await reviewRunner2.handleNotification(n);
      }
    });
    await watcher2.start();
    await watcher2.stop();

    const afterRestartWatch = fs.readFileSync(argsLog, 'utf8').trim().split(/\r?\n/).length;
    assert.equal(afterRestartWatch, afterFirstWatch, 'Restarted watcher + runner must not re-invoke Codex for already-reviewed report');
    assert.equal(getTask('chatgpt', { project_id: proj.project.project_id, task_id: t.task.task_id }, tmp.env).task?.status, 'WAITING_FOR_REVIEW');

    // 5. Verify watcher.stop() awaits in-flight async handler + reviewRunner.awaitIdle() + safeRemoveDirWithRetries()
    let slowFinished = false;
    const slowWatcher = new DevBridgeStoreWatcher({
      env: tmp.env,
      debounceMs: 20,
      notifyOnStartup: true,
      onNotification: async () => {
        await new Promise((r) => setTimeout(r, 120));
        slowFinished = true;
      }
    });
    const startPromise = slowWatcher.start();
    await new Promise((r) => setTimeout(r, 30));
    await slowWatcher.stop();
    await startPromise;
    await reviewRunner2.awaitIdle();
    assert.equal(slowFinished, true, 'watcher.stop() must await active scan/notification handler before resolving');

    // 6. Verify active CodexReviewRunner shutdown awaits onRunCompleted & token usage log flush
    const delayedMockJs = writeMockCodexScript(
      tmp.root,
      `
      setTimeout(() => {
        console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 250, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 25, reasoning_output_tokens: 0 } }));
      }, 150);
      `
    );
    const flushedLogs: CodexReviewRunResult[] = [];
    const activeReviewer = new CodexReviewRunner({
      codexExecutable: process.execPath,
      codexArgsPrefix: [delayedMockJs],
      storeDirOverride: tmp.storeDir,
      isolatedCwd: tmp.cwd,
      onRunCompleted: (res) => {
        flushedLogs.push(res);
      }
    });
    const activeWatcher = new DevBridgeStoreWatcher({
      env: tmp.env,
      debounceMs: 20,
      notifyOnStartup: true,
      onNotification: async (n) => {
        await activeReviewer.handleNotification(n);
      }
    });
    const activeStart = activeWatcher.start();
    await new Promise((r) => setTimeout(r, 30));
    await activeWatcher.stop();
    await activeStart;
    await activeReviewer.awaitIdle();
    assert.equal(flushedLogs.length, 1, 'Active Codex run must flush onRunCompleted before shutdown completes');
    assert.equal(flushedLogs[0].usage?.input_tokens, 250);

    const cleanTarget = path.join(tmp.root, 'cleanup-dir');
    fs.mkdirSync(cleanTarget, { recursive: true });
    fs.writeFileSync(path.join(cleanTarget, 'a.txt'), 'ok', 'utf8');
    assert.equal(await safeRemoveDirWithRetries(cleanTarget), true);
    assert.equal(fs.existsSync(cleanTarget), false);
  } finally {
    delete process.env.MOCK_QUOTA_FAIL;
    tmp.cleanup();
  }
});

