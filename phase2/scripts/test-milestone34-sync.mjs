import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

// Build phase2 first so dist/storage/supabase-store-sync.js is fresh
execFileSync('npm', ['run', 'build'], { cwd: path.join(ROOT, 'phase2'), shell: true, stdio: 'pipe' });

const { SupabaseStoreSync, validateApprovedWorkspaceRef } = await import(
  '../dist/src/storage/supabase-store-sync.js'
);

// 1. Key & workspace path validation
assert.throws(
  () => new SupabaseStoreSync({ publishableKey: 'sb_secret_forbidden' }),
  { code: 'FORBIDDEN_KEY_TYPE' }
);
assert.throws(() => validateApprovedWorkspaceRef('../escape'), {
  code: 'INVALID_WORKSPACE_REF'
});
assert.equal(validateApprovedWorkspaceRef('C:/workspaces/demo-app'), 'C:/workspaces/demo-app');

// 2. Two-user isolation, offline outbox recovery, duplicate prevention, conflict handling, planning requests
const tempStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m34-sync-'));
const env = { ...process.env, DEVBRIDGE_STORE_DIR: tempStoreDir };

let networkOnline = false;
let simulateConflict = false;
const pushedPayloads = [];
const planningStatusUpdates = [];

const syncMockFetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

  if (!networkOnline) {
    throw new Error('ECONNREFUSED: offline');
  }

  if (method === 'POST' && u.includes('/rest/v1/tasks')) {
    pushedPayloads.push({ table: 'tasks', body, url: u });
    return new Response(JSON.stringify([{ id: 'task-1', version: 1 }]), { status: 201 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/tasks')) {
    if (simulateConflict) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response(JSON.stringify([{ id: 'task-1', version: 2, status: 'IN_PROGRESS' }]), {
      status: 200
    });
  }
  if (method === 'GET' && u.includes('/rest/v1/projects?owner_id=eq.user-a')) {
    return new Response(
      JSON.stringify([
        {
          id: 'proj-a1',
          project_key: 'PRJ-A1',
          owner_id: 'user-a',
          name: 'Alpha App',
          approved_workspace_ref: 'C:/workspaces/alpha',
          status: 'ACTIVE',
          version: 1
        },
        {
          id: 'proj-bad-path',
          project_key: 'PRJ-BAD',
          owner_id: 'user-a',
          name: 'Evil',
          approved_workspace_ref: '../../etc/passwd',
          status: 'ACTIVE',
          version: 1
        }
      ]),
      { status: 200 }
    );
  }
  if (method === 'GET' && u.includes('/rest/v1/tasks?owner_id=eq.user-a')) {
    return new Response(
      JSON.stringify([
        { id: 'task-1', project_id: 'proj-a1', owner_id: 'user-a', status: 'READY', version: 1 }
      ]),
      { status: 200 }
    );
  }
  if (method === 'GET' && u.includes('/rest/v1/reports?owner_id=eq.user-a')) {
    return new Response(
      JSON.stringify([
        { id: 'rep-1', project_id: 'proj-a1', owner_id: 'user-a', task_id: 'task-1', completion_status: 'READY_FOR_REVIEW' }
      ]),
      { status: 200 }
    );
  }
  if (method === 'GET' && u.includes('/rest/v1/planning_requests?owner_id=eq.user-a&status=eq.PENDING')) {
    return new Response(
      JSON.stringify([
        {
          id: 'preq-1',
          project_id: 'proj-a1',
          owner_id: 'user-a',
          request_key: 'REQ-1',
          goal_summary: 'Build Alpha App',
          status: 'PENDING',
          idempotency_key: 'plan-req:proj-a1',
          created_at: '2026-12-04T12:00:00Z'
        }
      ]),
      { status: 200 }
    );
  }
  if (method === 'PATCH' && u.includes('/rest/v1/planning_requests')) {
    planningStatusUpdates.push(body.status);
    return new Response(JSON.stringify([{ id: 'preq-1', status: body.status }]), { status: 200 });
  }
  return new Response(JSON.stringify([]), { status: 200 });
};

const sync = new SupabaseStoreSync({ fetchFn: syncMockFetch, env });
sync.setSession({ userId: 'user-a', accessToken: 'tok-a' });

// Enqueue duplicate key twice while offline -> only 1 queued
sync.enqueueOperation({
  idempotencyKey: 'idem-task-a1',
  type: 'upsert_task',
  projectId: 'proj-a1',
  payload: { task_key: 'T-1', title: 'Task 1', instructions: 'Implement' }
});
sync.enqueueOperation({
  idempotencyKey: 'idem-task-a1',
  type: 'upsert_task',
  projectId: 'proj-a1',
  payload: { task_key: 'T-1', title: 'Task 1', instructions: 'Implement' }
});
assert.equal(sync.readOutbox('user-a').length, 1);

// Offline sync attempt preserves outbox item
const offlineRes = await sync.syncNow();
assert.equal(offlineRes.pushed, 0);
assert.equal(offlineRes.queued, 1);
assert.equal(sync.readOutbox('user-a').length, 1);

// Reconnect -> flushes outbox, pulls valid projects (filters out traversal path), tasks, reports
networkOnline = true;
const onlineRes = await sync.syncNow();
assert.equal(onlineRes.pushed, 1);
assert.equal(onlineRes.queued, 0);
assert.equal(onlineRes.pulledProjects, 1); // traversal path project filtered out
assert.equal(onlineRes.pulledTasks, 1);
assert.equal(onlineRes.pulledReports, 1);
assert.equal(pushedPayloads[0].url.includes('on_conflict=project_id,idempotency_key'), true);

// Optimistic version conflict handling
simulateConflict = true;
sync.enqueueOperation({
  idempotencyKey: 'idem-conflict-1',
  type: 'update_task_status',
  projectId: 'proj-a1',
  entityId: 'task-1',
  expectedVersion: 1,
  payload: { status: 'CLAIMED' }
});
const conflictRes = await sync.syncNow();
assert.equal(conflictRes.conflicts.length, 1);
assert.equal(conflictRes.conflicts[0].reason, 'CONFLICT_VERSION_MISMATCH');
simulateConflict = false;

// Planning request bridge
const plannerEvents = [];
const planRes = await sync.processPendingPlanningRequests({
  async handlePlanningEvent(ev) {
    plannerEvents.push(ev);
    return { exit_code: 0 };
  }
});
assert.equal(planRes.processed, 1);
assert.equal(plannerEvents[0].project_id, 'proj-a1');
assert.deepEqual(planningStatusUpdates, ['IN_PROGRESS', 'COMPLETED']);

// Account switch wipes User A snapshot and isolates User B outbox
sync.setSession({ userId: 'user-b', accessToken: 'tok-b' });
assert.equal(sync.getLastPulledSnapshot(), null);
assert.equal(sync.readOutbox('user-b').length, 0);

// 3. Extension ProjectService & TaskService integration
function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

let extServerRejectTransition = false;
const extFetchLog = [];
const extFetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
  extFetchLog.push({ u, method, body });

  if (u.includes('/rest/v1/rpc/create_project_safe')) {
    return new Response(
      JSON.stringify({
        id: 'uuid-proj-1',
        project_key: body.p_project_key,
        name: body.p_name,
        description: body.p_description,
        approved_workspace_ref: body.p_approved_workspace_ref,
        version: 1,
        created_at: '2026-12-04T12:00:00Z',
        updated_at: '2026-12-04T12:00:00Z'
      }),
      { status: 200 }
    );
  }
  if (method === 'POST' && u.includes('/rest/v1/planning_requests')) {
    return new Response(JSON.stringify([{ id: 'uuid-preq-1', status: 'PENDING' }]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/projects')) {
    return new Response(
      JSON.stringify([
        {
          id: 'uuid-proj-1',
          project_key: 'PRJ-1',
          name: 'Cloud Project',
          approved_workspace_ref: 'C:/workspaces/cloud',
          description: 'Desc',
          requirements: ['Req1'],
          status: 'ACTIVE',
          version: 1
        }
      ]),
      { status: 200 }
    );
  }
  if (method === 'GET' && u.includes('/rest/v1/tasks')) {
    return new Response(
      JSON.stringify([
        {
          id: 'uuid-task-1',
          task_key: 'T-1',
          project_id: 'uuid-proj-1',
          title: 'Setup Auth',
          instructions: 'Implement auth',
          status: 'READY',
          version: 1,
          priority: 'HIGH',
          assigned_role: 'antigravity',
          attempt_number: 1
        }
      ]),
      { status: 200 }
    );
  }
  if (method === 'GET' && u.includes('/rest/v1/reports')) {
    return new Response(
      JSON.stringify([
        {
          id: 'uuid-rep-1',
          report_key: 'R-1',
          project_id: 'uuid-proj-1',
          task_id: 'uuid-task-1',
          attempt_number: 1,
          implementation_summary: 'Done',
          completion_status: 'READY_FOR_REVIEW',
          passed_tests: 5,
          failed_tests: 0
        }
      ]),
      { status: 200 }
    );
  }
  if (method === 'PATCH' && u.includes('/rest/v1/tasks')) {
    if (extServerRejectTransition) {
      return new Response(
        JSON.stringify({ message: 'INVALID_STATE_TRANSITION: READY -> COMPLETED' }),
        { status: 400 }
      );
    }
    return new Response(JSON.stringify([{ id: 'uuid-task-1', version: 2, status: body.status }]), {
      status: 200
    });
  }
  return new Response(JSON.stringify([]), { status: 200 });
};

const extSandbox = {
  window: null,
  fetch: extFetch,
  crypto: crypto.webcrypto,
  TextEncoder,
  URL,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  setTimeout,
  clearTimeout,
  localStorage: createStorageMock()
};
extSandbox.window = extSandbox;
vm.createContext(extSandbox);
for (const rel of [
  'extension/js/config.js',
  'extension/js/storage.js',
  'extension/demo/demo-data.js',
  'extension/js/validation.js',
  'extension/js/state.js',
  'extension/js/services/auth-service.js',
  'extension/js/services/project-service.js',
  'extension/js/services/task-service.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
}
await extSandbox.DevBridge.State.init();

extSandbox.DevBridge.State.update((d) => {
  d.auth.status = 'signed_in';
  d.auth.user = { id: 'user-a', email: 'a@example.com', role: 'owner' };
  d.tokens = { allocated: 100000, used: 0, remaining: 100000 };
  d.plan = 'free';
  d.lifetimeProjectsCreated = 0;
});
extSandbox.DevBridge.AuthService.ensureValidSession = async () => ({
  ok: true,
  accessToken: 'tok-a',
  userId: 'user-a',
  email: 'a@example.com'
});

const createRes = await extSandbox.DevBridge.ProjectService.createProject({
  name: 'Cloud Project',
  folderRef: 'C:/workspaces/cloud',
  description: 'Build cloud sync',
  features: 'Sync, Auth',
  projectType: 'New app'
});
assert.equal(createRes.ok, true);
assert.equal(createRes.planningQueued, true);
assert.equal(createRes.project.id, 'uuid-proj-1');
assert.ok(extFetchLog.some((c) => c.u.includes('/rest/v1/planning_requests')));

const syncExtRes = await extSandbox.DevBridge.ProjectService.syncFromSupabase();
assert.equal(syncExtRes.ok, true);
assert.equal(syncExtRes.projects, 1);
assert.equal(syncExtRes.tasks, 1);
assert.equal(syncExtRes.reports, 1);

extServerRejectTransition = true;
const badTransition = await extSandbox.DevBridge.TaskService.updateTaskStatus('uuid-task-1', 'Completed');
assert.equal(badTransition.ok, false);
assert.equal(badTransition.code, 'INVALID_STATE_TRANSITION');
assert.equal(extSandbox.DevBridge.State.get().tasks[0].status, 'Ready');

fs.rmSync(tempStoreDir, { recursive: true, force: true });

console.log(
  JSON.stringify({
    milestone34SyncTests: 'PASS',
    offlineRecoveryVerified: true,
    conflictHandlingVerified: true,
    planningRequestBridgeVerified: true,
    twoUserIsolationVerified: true
  })
);

