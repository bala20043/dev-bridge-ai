// Run after npm run build. Real local MCP with an isolated store and no AI calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRealEngineAdapters } from '../dist/src/bridge/real-engine-adapters.js';
import { readCommStoreSnapshot } from '../dist/src/storage/shared-store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-lease-'));
const storeDir = path.join(root, 'store');
const workspacePath = path.join(root, 'workspace');
try {
  fs.mkdirSync(storeDir);
  fs.mkdirSync(workspacePath);
  const cases = [[14_400_000, 3600], [3_540_001, 3600], [3_540_000, 3600],
                 [420_000, 480], [5_000, 120], [null, 600]];
  for (const [index, [stepTimeoutMs, expected]] of cases.entries()) {
    const id = 'lease-task-' + index;
    let runs = 0;
    const adapters = createRealEngineAdapters({
      storeDir, workspaceGuard: { allowedRoots: [root] },
      async executeWorkspaceStep() {
        ++runs;
        const { snapshot } = await readCommStoreSnapshot('antigravity', {
          ...process.env, DEVBRIDGE_STORE_DIR: storeDir
        });
        const task = snapshot.tasks.find(t => t.task_id === id);
        assert.equal(task?.status, 'IN_PROGRESS');
        const remaining = Date.parse(task.claim_expiry) - Date.now();
        assert.ok(remaining <= expected * 1000 && remaining > expected * 1000 - 15000,
          'Unexpected lease duration in ms: ' + remaining);
        return { summary: 'Checked local task lease', modifiedFiles: [],
          commandsExecuted: ['node scripts/test-long-worker-lease.mjs'],
          testResults: 'Active lease length verified', passedTests: 1, failedTests: 0 };
      }
    });
    const result = await adapters.runWorker({
      userId: 'lease-user', projectId: 'lease-project',
      task: { id, task_key: id, title: 'Check task lease duration' },
      workspacePath, workspaceApproved: true, attemptNumber: 1, stepTimeoutMs
    });
    assert.equal(runs, 1);
    assert.equal(result.completionStatus, 'READY_FOR_REVIEW');
    console.log('PASS', stepTimeoutMs, 'ms -> lease', expected, 'seconds');
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
