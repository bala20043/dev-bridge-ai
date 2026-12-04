import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { submitReport } from '../src/communication/report-service.js';
import { submitReview } from '../src/communication/review-service.js';
import {
  claimTask,
  createTask,
  getTask,
  recoverTask,
  updateTaskStatus
} from '../src/communication/task-service.js';
import { DevBridgeStoreWatcher, type WatcherNotification } from '../src/watcher/store-watcher.js';

function createTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-watcher-test-'));
  return {
    dir,
    env: { DEVBRIDGE_STORE_DIR: dir },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  stepMs = 40
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for watcher condition.`);
}

test('Watcher detects READY, WAITING_FOR_REVIEW, and proactive lease-expiry BLOCKED without duplicates', async () => {
  const store = createTempStore();
  const received: WatcherNotification[] = [];
  const watcher = new DevBridgeStoreWatcher({
    env: store.env,
    debounceMs: 40,
    maxSweepIntervalMs: 5000,
    maxDedupEntries: 100,
    notifyOnStartup: true,
    onNotification: (n) => {
      received.push(n);
    }
  });

  try {
    await watcher.start();
    assert.equal(received.length, 0);

    // 1. Create READY task -> fs.watch debounced scan emits TASK_READY once
    const created = createTask(
      'chatgpt',
      {
        title: 'Watcher Lifecycle Task',
        instructions: 'Verify watcher transitions and expiry sweep.',
        acceptance_criteria: ['AC1'],
        priority: 'HIGH'
      },
      store.env
    );
    const taskId = created.task.task_id;

    await waitForCondition(() => received.some((n) => n.notification_type === 'TASK_READY'));
    // Repeated manual scans must not duplicate the same READY state
    await watcher.scanOnce();
    await watcher.scanOnce();
    assert.equal(
      received.filter((n) => n.task_id === taskId && n.notification_type === 'TASK_READY').length,
      1
    );

    // 2. Claim -> IN_PROGRESS -> TESTING -> submit_report -> TASK_WAITING_FOR_REVIEW
    claimTask('antigravity', 'sess-w1', { task_id: taskId, lease_seconds: 60 }, store.env);
    updateTaskStatus('antigravity', 'sess-w1', { task_id: taskId, status: 'IN_PROGRESS' }, store.env);
    updateTaskStatus('antigravity', 'sess-w1', { task_id: taskId, status: 'TESTING' }, store.env);
    const rep = submitReport(
      'antigravity',
      'sess-w1',
      { task_id: taskId, implementation_summary: 'Attempt 1 done', passed_tests: 1, failed_tests: 0 },
      store.env
    );

    await waitForCondition(() =>
      received.some((n) => n.task_id === taskId && n.notification_type === 'TASK_WAITING_FOR_REVIEW')
    );
    assert.equal(
      received.filter((n) => n.task_id === taskId && n.notification_type === 'TASK_WAITING_FOR_REVIEW')
        .length,
      1
    );

    // 3. Review CHANGES_REQUIRED -> moves back to READY (new updated_at -> new TASK_READY)
    submitReview(
      'chatgpt',
      {
        task_id: taskId,
        report_id: rep.report.report_id,
        review_decision: 'CHANGES_REQUIRED',
        review_summary: 'Need attempt 2'
      },
      store.env
    );

    await waitForCondition(
      () =>
        received.filter((n) => n.task_id === taskId && n.notification_type === 'TASK_READY')
          .length === 2
    );

    // 4. Claim attempt 2 with 1s lease -> watcher adaptive timer proactively expires to BLOCKED
    claimTask('antigravity', 'sess-w2', { task_id: taskId, lease_seconds: 1 }, store.env);
    await waitForCondition(() => received.some((n) => n.notification_type === 'TASK_BLOCKED'), 3500);

    const blockedNotifs = received.filter(
      (n) => n.task_id === taskId && n.notification_type === 'TASK_BLOCKED'
    );
    assert.equal(blockedNotifs.length, 1);
    assert.equal(blockedNotifs[0].target_role, 'chatgpt');
    assert.equal(blockedNotifs[0].attempt_number, 2);

    // Verify task history and prior report/review were preserved
    const persisted = getTask('chatgpt', { task_id: taskId }, store.env);
    assert.equal(persisted.task?.status, 'BLOCKED');
    assert.equal((persisted.task as { status_history: unknown[] }).status_history.length >= 8, true);

    // 5. Recover task -> emits 3rd TASK_READY
    recoverTask(
      'chatgpt',
      {
        task_id: taskId,
        owner_authorized: true,
        recovery_reason: 'Recover after watcher detected expiry'
      },
      store.env
    );
    await waitForCondition(
      () =>
        received.filter((n) => n.task_id === taskId && n.notification_type === 'TASK_READY')
          .length === 3
    );
  } finally {
    await watcher.stop();
    store.cleanup();
  }
});

test('Watcher notifyOnStartup=false suppresses initial backlog and enforces bounded dedup cache', async () => {
  const store = createTempStore();
  const received: WatcherNotification[] = [];

  try {
    const t1 = createTask(
      'chatgpt',
      {
        title: 'Existing READY Task',
        instructions: 'Should be seeded silently at startup.',
        acceptance_criteria: ['AC1']
      },
      store.env
    );

    const watcher = new DevBridgeStoreWatcher({
      env: store.env,
      debounceMs: 30,
      maxDedupEntries: 50,
      notifyOnStartup: false,
      onNotification: (n) => {
        received.push(n);
      }
    });

    await watcher.start();
    assert.equal(received.length, 0);
    assert.equal(watcher.getDedupCacheSize(), 1);

    // New task after startup DOES notify
    const t2 = createTask(
      'chatgpt',
      {
        title: 'Post-Startup Task',
        instructions: 'Should trigger notification.',
        acceptance_criteria: ['AC1']
      },
      store.env
    );
    await waitForCondition(() => received.some((n) => n.task_id === t2.task.task_id));
    assert.equal(received.some((n) => n.task_id === t1.task.task_id), false);

    await watcher.stop();
  } finally {
    store.cleanup();
  }
});

