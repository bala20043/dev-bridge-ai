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

execFileSync('npm', ['run', 'build'], { cwd: path.join(ROOT, 'phase2'), shell: true, stdio: 'pipe' });

const { SupabaseStoreSync, authorizeLocalWorkspace } = await import(
  '../dist/src/storage/supabase-store-sync.js'
);

// 1. Actual workspace authorization
const realWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m35-ws-'));
const tempFile = path.join(realWorkspace, 'README.md');
fs.writeFileSync(tempFile, '# Test');

assert.throws(() => authorizeLocalWorkspace('../escape'), { code: 'INVALID_WORKSPACE_REF' });
assert.throws(() => authorizeLocalWorkspace(path.join(realWorkspace, 'missing-dir')), {
  code: 'WORKSPACE_NOT_FOUND'
});
assert.throws(() => authorizeLocalWorkspace(tempFile), { code: 'WORKSPACE_NOT_DIRECTORY' });
const authorizedPath = authorizeLocalWorkspace(realWorkspace);
assert.equal(fs.statSync(authorizedPath).isDirectory(), true);

// 2. Shared in-memory Supabase simulation enforcing atomic claims, reviews, and RLS isolation
const tempStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m35-store-'));
const env = { ...process.env, DEVBRIDGE_STORE_DIR: tempStoreDir };

const db = {
  projects: [],
  plans: [],
  tasks: [],
  reports: [],
  reviews: [],
  planningRequests: [],
  activeSessions: new Set()
};

function createBackendFetch(actorUid) {
  return async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

    if (u.includes('/v1/health')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.includes('/v1/pairing/challenge')) {
      return new Response(JSON.stringify({ ok: true, challengeId: 'chal-1', nonce: 'n-1' }), { status: 200 });
    }
    if (u.includes('/v1/pairing/verify')) {
      return new Response(JSON.stringify({ ok: true, pairingId: 'pair-1', pairingToken: 'ptok-1', expiresAt: Date.now() + 60000 }), { status: 200 });
    }
    if (u.includes('/v1/status')) {
      return new Response(JSON.stringify({ ok: true, userId: actorUid, pairingId: 'pair-1' }), { status: 200 });
    }
    if (u.includes('/v1/connections/verify')) {
      return new Response(JSON.stringify({ ok: true, connected: true, status: 'Connected', version: 'v0.2.2', checks: { bridgeHealthy: true, mcpInstalled: true, mcpReachable: true, ideDetected: true } }), { status: 200 });
    }
    if (u.includes('/v1/workspace/validate')) {
      return new Response(JSON.stringify({ ok: true, valid: true, canonicalPath: body?.workspacePath || '', created: false }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/register_active_session')) {
      db.activeSessions.add(`${actorUid}:${body.p_session_key}`);
      return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), {
        status: 200
      });
    }
    if (u.includes('/rest/v1/rpc/release_active_session')) {
      db.activeSessions.delete(`${actorUid}:${body.p_session_key}`);
      return new Response(JSON.stringify(true), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/create_project_safe')) {
      const proj = {
        id: 'proj-m35-1',
        project_key: body.p_project_key,
        owner_id: actorUid,
        name: body.p_name,
        description: body.p_description,
        requirements: body.p_requirements || [],
        approved_workspace_ref: body.p_approved_workspace_ref,
        status: 'ACTIVE',
        version: 1,
        created_at: '2026-12-04T12:00:00Z',
        updated_at: '2026-12-04T12:00:00Z'
      };
      db.projects.push(proj);
      return new Response(JSON.stringify(proj), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/planning_requests')) {
      const exists = db.planningRequests.find(
        (r) => r.project_id === body.project_id && r.idempotency_key === body.idempotency_key
      );
      if (exists) return new Response(JSON.stringify([]), { status: 201 });
      const row = { id: 'preq-m35-1', ...body, created_at: '2026-12-04T12:00:00Z' };
      db.planningRequests.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/planning_requests')) {
      const rows = db.planningRequests.filter((r) => r.owner_id === actorUid && r.status === 'PENDING');
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (method === 'PATCH' && u.includes('/rest/v1/planning_requests')) {
      const idMatch = u.match(/id=eq\.([^&]+)/);
      const statusMatch = u.match(/status=eq\.([^&]+)/);
      const row = db.planningRequests.find(
        (r) =>
          r.id === decodeURIComponent(idMatch[1]) &&
          r.owner_id === actorUid &&
          (!statusMatch || r.status === decodeURIComponent(statusMatch[1]))
      );
      if (!row) return new Response(JSON.stringify([]), { status: 200 });
      row.status = body.status;
      return new Response(JSON.stringify([row]), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/plans')) {
      const row = { id: 'plan-m35-1', ...body };
      db.plans.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'POST' && u.includes('/rest/v1/tasks')) {
      const row = { id: 'task-m35-1', status: 'READY', version: 1, requires_review: true, ...body };
      db.tasks.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'PATCH' && u.includes('/rest/v1/tasks')) {
      const idMatch = u.match(/id=eq\.([^&]+)/);
      const statusMatch = u.match(/status=eq\.([^&]+)/);
      const verMatch = u.match(/version=eq\.(\d+)/);
      const task = db.tasks.find(
        (t) =>
          t.id === decodeURIComponent(idMatch[1]) &&
          t.owner_id === actorUid &&
          (!statusMatch || t.status === decodeURIComponent(statusMatch[1])) &&
          (!verMatch || t.version === Number(verMatch[1]))
      );
      if (!task) return new Response(JSON.stringify([]), { status: 200 });
      if (body.status === 'COMPLETED' && task.requires_review) {
        const accepted = db.reviews.some(
          (r) => r.task_id === task.id && r.review_decision === 'ACCEPTED'
        );
        if (!accepted) {
          return new Response(JSON.stringify({ message: 'REVIEW_ACCEPTANCE_REQUIRED' }), { status: 400 });
        }
      }
      Object.assign(task, body);
      task.version += 1;
      return new Response(JSON.stringify([task]), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/reports')) {
      const row = { id: 'rep-m35-1', ...body, submitted_at: '2026-12-04T12:05:00Z' };
      db.reports.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'POST' && u.includes('/rest/v1/reviews')) {
      const row = { id: 'rev-m35-1', ...body, review_timestamp: '2026-12-04T12:06:00Z' };
      db.reviews.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify(db.projects.filter((p) => p.owner_id === actorUid)), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/tasks')) {
      return new Response(JSON.stringify(db.tasks.filter((t) => t.owner_id === actorUid)), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/reports')) {
      return new Response(JSON.stringify(db.reports.filter((r) => r.owner_id === actorUid)), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/reviews')) {
      return new Response(JSON.stringify(db.reviews.filter((r) => r.owner_id === actorUid)), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };
}

// 3. Boot extension services in VM as User A
function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const userAFetch = createBackendFetch('user-a');
const extSandbox = {
  window: null,
  fetch: userAFetch,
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
  'extension/js/services/native-messaging-service.js',
  'extension/js/services/backend-service.js',
  'extension/js/services/connection-service.js',
  'extension/js/services/project-service.js',
  'extension/js/services/task-service.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
}
extSandbox.DevBridge.NativeMessagingService.setTransportForTests(async ({action, params}) => {
  const response = await userAFetch('https://mock.invalid/v1/'+action.replaceAll('.','/'),
    {method:'POST', body:JSON.stringify(params || {})});
  return {ok:response.ok,status:response.status,body:await response.json()};
});
await extSandbox.DevBridge.State.init();
extSandbox.DevBridge.State.update((d) => {
  d.auth.status = 'signed_in';
  d.auth.user = { id: 'user-a', email: 'owner@example.com', role: 'owner' };
  d.tokens = { allocated: 100000, used: 0, remaining: 100000 };
  d.plan = 'free';
  d.lifetimeProjectsCreated = 0;
});
extSandbox.DevBridge.AuthService.ensureValidSession = async () => ({
  ok: true,
  accessToken: 'tok-a',
  userId: 'user-a',
  email: 'owner@example.com'
});

// Secure local pairing check
const pairRes = await extSandbox.DevBridge.ConnectionService.testConnection('antigravity');
assert.equal(pairRes.ok, true);
assert.equal(
  extSandbox.DevBridge.State.get().connections.antigravity.status,
  'Connected'
);
assert.equal(typeof extSandbox.DevBridge.ConnectionService.togglePreviewState, 'undefined');

// Extension creates project -> Supabase -> planning_request queued
const created = await extSandbox.DevBridge.ProjectService.createProject({
  name: 'E2E App',
  folderRef: authorizedPath,
  description: 'End-to-end project',
  features: 'Auth, Sync',
  projectType: 'New app'
});
assert.equal(created.ok, true);
assert.equal(created.planningQueued, true);

// 4. Two concurrent CodexPlannerRunners poll planning_requests -> atomic claim ensures only 1 plans
const sync1 = new SupabaseStoreSync({ fetchFn: userAFetch, env });
const sync2 = new SupabaseStoreSync({ fetchFn: userAFetch, env });
sync1.setSession({ userId: 'user-a', accessToken: 'tok-a' });
sync2.setSession({ userId: 'user-a', accessToken: 'tok-a' });

let plannerInvocations = 0;
const runner = {
  async handlePlanningEvent(ev) {
    plannerInvocations += 1;
    sync1.enqueueOperation({
      idempotencyKey: `plan:${ev.project_id}:1`,
      type: 'upsert_plan',
      projectId: ev.project_id,
      payload: { plan_key: 'PLAN-1', title: 'E2E Plan', summary: 'Plan summary' }
    });
    sync1.enqueueOperation({
      idempotencyKey: `task:${ev.project_id}:1`,
      type: 'upsert_task',
      projectId: ev.project_id,
      payload: { task_key: 'T-1', title: 'Implement E2E', instructions: 'Build & test', status: 'READY' }
    });
    await sync1.syncNow();
    return { exit_code: 0 };
  }
};

const [pRes1, pRes2] = await Promise.all([
  sync1.processPendingPlanningRequests(runner),
  sync2.processPendingPlanningRequests(runner)
]);
assert.equal(plannerInvocations, 1, 'Atomic planning request claim must prevent double planning');
assert.equal(pRes1.processed + pRes2.processed, 1);

// 5. Concurrent Antigravity task claims -> only 1 wins
const [claimA, claimB] = await Promise.all([
  sync1.claimTask('task-m35-1', 1, 'ag-sess-1'),
  sync2.claimTask('task-m35-1', 1, 'ag-sess-2')
]);
const wins = [claimA, claimB].filter((c) => c.ok);
const losses = [claimA, claimB].filter((c) => !c.ok);
assert.equal(wins.length, 1);
assert.equal(losses.length, 1);
assert.equal(losses[0].code, 'CONFLICT_CLAIM_LOST');

// 6. Antigravity execution -> report -> review guard -> ChatGPT review -> Dashboard completion
sync1.enqueueOperation({
  idempotencyKey: 't-prog',
  type: 'update_task_status',
  projectId: 'proj-m35-1',
  entityId: 'task-m35-1',
  expectedVersion: 2,
  payload: { status: 'IN_PROGRESS' }
});
await sync1.syncNow();

sync1.enqueueOperation({
  idempotencyKey: 't-test',
  type: 'update_task_status',
  projectId: 'proj-m35-1',
  entityId: 'task-m35-1',
  expectedVersion: 3,
  payload: { status: 'TESTING' }
});
await sync1.syncNow();

sync1.enqueueOperation({
  idempotencyKey: 't-wfr',
  type: 'update_task_status',
  projectId: 'proj-m35-1',
  entityId: 'task-m35-1',
  expectedVersion: 4,
  payload: { status: 'WAITING_FOR_REVIEW' }
});
sync1.enqueueOperation({
  idempotencyKey: 'rep-m35-1',
  type: 'upsert_report',
  projectId: 'proj-m35-1',
  payload: {
    report_key: 'R-1',
    task_id: 'task-m35-1',
    attempt_number: 1,
    implementation_summary: 'Implemented and tested E2E',
    passed_tests: 4,
    failed_tests: 0,
    completion_status: 'READY_FOR_REVIEW'
  }
});
await sync1.syncNow();

// Sync dashboard before review: trying to mark COMPLETED must fail REVIEW_ACCEPTANCE_REQUIRED
await extSandbox.DevBridge.ProjectService.syncFromSupabase();
const prematureComplete = await extSandbox.DevBridge.TaskService.updateTaskStatus('task-m35-1', 'Completed');
assert.equal(prematureComplete.ok, false);

// Submit ACCEPTED review, then complete task -> dashboard shows 100% completion
sync1.enqueueOperation({
  idempotencyKey: 'rev-m35-1',
  type: 'upsert_review',
  projectId: 'proj-m35-1',
  payload: {
    review_key: 'REV-1',
    task_id: 'task-m35-1',
    report_id: 'rep-m35-1',
    review_summary: 'All checks passed',
    review_decision: 'ACCEPTED'
  }
});
await sync1.syncNow();

const finalComplete = await extSandbox.DevBridge.TaskService.updateTaskStatus('task-m35-1', 'Completed');
assert.equal(finalComplete.ok, true);

await extSandbox.DevBridge.ProjectService.syncFromSupabase();
const finalState = extSandbox.DevBridge.State.get();
assert.equal(finalState.projects[0].progress, 100);
assert.equal(finalState.projects[0].completedTasks, 1);
assert.equal(finalState.reports.length, 1);

// 7. Account isolation check: User B sees zero projects/tasks/reports
sync1.setSession({ userId: 'user-b', accessToken: 'tok-b' });
assert.equal(sync1.getLastPulledSnapshot(), null);

fs.rmSync(realWorkspace, { recursive: true, force: true });
fs.rmSync(tempStoreDir, { recursive: true, force: true });

console.log(
  JSON.stringify({
    milestone35E2E: 'PASS',
    workspaceAuthorized: true,
    atomicPlanningClaim: true,
    concurrentTaskClaimResolved: true,
    reviewAcceptanceEnforced: true,
    dashboardProgressPct: finalState.projects[0].progress
  })
);

