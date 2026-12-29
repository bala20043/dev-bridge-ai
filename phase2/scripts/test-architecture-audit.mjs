import { reviewFixture } from './atomic-review-fixture.mjs';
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

const tscBin = path.join(ROOT, 'phase2', 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin], { cwd: path.join(ROOT, 'phase2'), stdio: 'pipe' });

const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');
const { EngineOrchestrator, selectRunnableTaskBatch } = await import(
  '../dist/src/bridge/orchestrator.js'
);
const {
  buildAntigravityWorkerPrompt,
  buildCompactWorkspaceManifest,
  createRealEngineAdapters,
  runDeterministicWorkspaceVerification,
  validateExecutionReportFields
} = await import('../dist/src/bridge/real-engine-adapters.js');

const EXT_ORIGIN = 'chrome-extension://bmndbpfdmeefbikdhmdgdmkimjmngjba';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-audit-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const wsAuto = path.join(allowedRoot, 'auto-sched-ws');
const wsParallel = path.join(allowedRoot, 'parallel-ws');
const wsVerify = path.join(allowedRoot, 'verify-only-ws');
const wsZombie = path.join(allowedRoot, 'zombie-ws');
const storeDir = path.join(tempRoot, 'store');
for (const d of [wsAuto, wsParallel, wsVerify, wsZombie, storeDir]) {
  fs.mkdirSync(d, { recursive: true });
}

const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };

function createProjectDb() {
  return {
    projects: new Map(),
    plans: [],
    tasks: [],
    reports: [],
    reviews: [],
    planningRequests: [],
    events: [],
    ledger: [],
    walletBalance: 100000,
    lifetimeConsumed: 0
  };
}

const db = createProjectDb();

const backendFetch = async function mockServer(url, init = {}) {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const reviewResponse = await reviewFixture(db, u, method, body, mockServer);
    if (reviewResponse) return reviewResponse;

  if (u.includes('/auth/v1/user')) {
    const auth = String((init.headers && init.headers.Authorization) || '');
    if (auth === 'Bearer jwt-user-a') {
      return new Response(JSON.stringify({ id: 'user-a', email: 'a@example.com' }), { status: 200 });
    }
    return new Response('{}', { status: 401 });
  }
  if (u.includes('/rest/v1/rpc/register_active_session')) {
    return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), {
      status: 200
    });
  }
  if (u.includes('/rest/v1/token_wallets')) {
    return new Response(
      JSON.stringify([{ balance: db.walletBalance, lifetime_consumed: db.lifetimeConsumed }]),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/token_ledger')) {
    const pidm = u.match(/project_id=eq\.([^&]+)/);
    const rows = pidm ? db.ledger.filter((l) => l.project_id === decodeURIComponent(pidm[1])) : db.ledger;
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
    if (db.ledger.some((l) => l.idempotency_key === body.p_idempotency_key)) {
      return new Response(JSON.stringify({ ok: true, balance: db.walletBalance, idempotent_replay: true }), {
        status: 200
      });
    }
    const charge = body.p_stage === 'plan' ? 500 : body.p_stage === 'work' ? 1500 : 300;
    if (db.walletBalance < charge) {
      return new Response(JSON.stringify({ message: 'INSUFFICIENT_DEVBRIDGE_CREDITS' }), { status: 400 });
    }
    db.walletBalance -= charge;
    db.lifetimeConsumed += charge;
    db.ledger.unshift({
      id: `led-${db.ledger.length + 1}`,
      user_id: body.p_user_id || 'user-a',
      owner_id: body.p_owner_id || 'user-a',
      project_id: body.p_project_id,
      task_id: body.p_task_id,
      source: body.p_stage === 'work' ? 'antigravity_run' : 'codex_exec',
      delta_tokens: -charge,
      idempotency_key: body.p_idempotency_key,
      created_at: new Date().toISOString()
    });
    return new Response(JSON.stringify({ ok: true, balance: db.walletBalance }), { status: 200 });
  }
  if (method === 'GET' && u.includes('/rest/v1/projects')) {
    const idm = u.match(/[?&]id=eq\.([^&]+)/);
    if (idm) {
      const p = db.projects.get(decodeURIComponent(idm[1]));
      return new Response(JSON.stringify(p ? [p] : []), { status: 200 });
    }
    return new Response(JSON.stringify(Array.from(db.projects.values())), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
    const idm = u.match(/[?&]id=eq\.([^&]+)/);
    const pid = idm ? decodeURIComponent(idm[1]) : '';
    const p = db.projects.get(pid);
    if (!p) return new Response(JSON.stringify([]), { status: 200 });
    if (p.status === 'RUNNING' && p.last_started_at) {
      p.elapsed_seconds += Math.max(
        0,
        Math.floor((Date.now() - Date.parse(p.last_started_at)) / 1000)
      );
    }
    Object.assign(p, body);
    p.version += 1;
    p.last_started_at = p.status === 'RUNNING' ? new Date().toISOString() : null;
    p.updated_at = new Date().toISOString();
    return new Response(JSON.stringify([p]), { status: 200 });
  }
  if (method === 'GET' && u.includes('/rest/v1/planning_requests')) {
    const pidm = u.match(/project_id=eq\.([^&]+)/);
    const rows = db.planningRequests.filter(
      (r) => !pidm || r.project_id === decodeURIComponent(pidm[1])
    );
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/planning_requests')) {
    const idm = u.match(/[?&]id=eq\.([^&]+)/);
    const r = db.planningRequests.find((x) => x.id === decodeURIComponent(idm[1]));
    if (!r) return new Response(JSON.stringify([]), { status: 200 });
    if (u.includes('status=eq.PENDING') && r.status !== 'PENDING') {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    Object.assign(r, body);
    return new Response(JSON.stringify([r]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/plans')) {
    const row = { id: `plan-${db.plans.length + 1}`, ...body };
    db.plans.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/plans')) {
    return new Response(JSON.stringify(db.plans), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/tasks')) {
    const existing = db.tasks.find(
      (t) => t.project_id === body.project_id && t.idempotency_key === body.idempotency_key
    );
    if (existing) return new Response(JSON.stringify([existing]), { status: 200 });
    const row = {
      id: `task-${db.tasks.length + 1}`,
      attempt_number: 0,
      version: 1,
      created_at: new Date(Date.now() + db.tasks.length * 10).toISOString(),
      updated_at: new Date().toISOString(),
      ...body
    };
    db.tasks.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/tasks')) {
    const pidm = u.match(/project_id=eq\.([^&]+)/);
    let rows = db.tasks.filter((t) => !pidm || t.project_id === decodeURIComponent(pidm[1]));
    const sm = u.match(/status=eq\.([^&]+)/);
    if (sm) rows = rows.filter((t) => t.status === decodeURIComponent(sm[1]));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/tasks')) {
    const idm = u.match(/[?&]id=eq\.([^&]+)/);
    const t = db.tasks.find((x) => x.id === decodeURIComponent(idm[1]));
    if (!t) return new Response(JSON.stringify([]), { status: 200 });
    const vm = u.match(/version=eq\.(\d+)/);
    if (vm && Number(vm[1]) !== t.version) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    Object.assign(t, body);
    t.version += 1;
    t.updated_at = new Date().toISOString();
    return new Response(JSON.stringify([t]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/reports')) {
    const row = { id: `rep-${db.reports.length + 1}`, submitted_at: new Date().toISOString(), ...body };
    db.reports.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/reports')) {
    const tidm = u.match(/task_id=eq\.([^&]+)/);
    const pidm = u.match(/project_id=eq\.([^&]+)/);
    let rows = db.reports;
    if (tidm) rows = rows.filter((r) => r.task_id === decodeURIComponent(tidm[1]));
    if (pidm) rows = rows.filter((r) => r.project_id === decodeURIComponent(pidm[1]));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/reviews')) {
    const row = { id: `rev-${db.reviews.length + 1}`, created_at: new Date().toISOString(), ...body };
    db.reviews.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/reviews')) {
    const tidm = u.match(/task_id=eq\.([^&]+)/);
    const pidm = u.match(/project_id=eq\.([^&]+)/);
    let rows = db.reviews;
    if (tidm) rows = rows.filter((r) => r.task_id === decodeURIComponent(tidm[1]));
    if (pidm) rows = rows.filter((r) => r.project_id === decodeURIComponent(pidm[1]));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/communication_events')) {
    const ev = { id: `ev-${db.events.length + 1}`, created_at: new Date().toISOString(), ...body };
    db.events.unshift(ev);
    return new Response(JSON.stringify([ev]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/communication_events')) {
    return new Response(JSON.stringify(db.events), { status: 200 });
  }
  return new Response(JSON.stringify([]), { status: 200 });
};

// Track parallel execution order & max concurrency
let activeParallelWorkers = 0;
let peakParallelWorkers = 0;
const completedKeysOrder = [];
const capturedRetryTasks = [];

const parallelAwareAdapters = {
  async runPlanner({ projectId, goalSummary }) {
    if (projectId === 'proj-parallel') {
      return {
        planKey: 'PLAN-PAR-1',
        title: 'Parallel Calc Architecture',
        summary: goalSummary,
        tasks: [
          {
            taskKey: 'T-ENGINE',
            title: 'Build Calculator Engine',
            instructions: 'Implement pure math ops',
            priority: 'HIGH',
            targetFiles: ['calc-engine.js']
          },
          {
            taskKey: 'T-UI',
            title: 'Build Calculator UI',
            instructions: 'Implement accessible HTML/CSS UI',
            priority: 'HIGH',
            targetFiles: ['index.html', 'styles.css']
          },
          {
            taskKey: 'T-SHARED-A',
            title: 'Format Config A',
            instructions: 'Edit config.js',
            priority: 'MEDIUM',
            targetFiles: ['config.js']
          },
          {
            taskKey: 'T-SHARED-B',
            title: 'Format Config B',
            instructions: 'Also edits config.js (must serialize with Config A)',
            priority: 'MEDIUM',
            targetFiles: ['config.js']
          },
          {
            taskKey: 'T-E2E',
            title: 'Run End-to-End Integration Tests',
            instructions: 'Verify engine + UI + config integration',
            priority: 'CRITICAL',
            dependsOn: ['T-ENGINE', 'T-UI', 'T-SHARED-A', 'T-SHARED-B'],
            targetFiles: ['e2e.test.js']
          }
        ],
        creditsUsed: 500,
        providerInputTokens: 400,
        providerOutputTokens: 120
      };
    }
    return {
      planKey: 'PLAN-AUTO-1',
      title: 'Auto Plan',
      summary: goalSummary,
      tasks: [
        {
          taskKey: 'T-AUTO-1',
          title: 'Build Feature A',
          instructions: 'Implement feature A and test',
          targetFiles: ['a.js']
        },
        {
          taskKey: 'T-AUTO-2',
          title: 'Build Feature B',
          instructions: 'Implement feature B and test',
          targetFiles: ['b.js']
        }
      ],
      creditsUsed: 500,
      providerInputTokens: 350,
      providerOutputTokens: 100
    };
  },

  async runWorker({ task, attemptNumber }) {
    if (attemptNumber > 1) {
      capturedRetryTasks.push(task);
    }
    activeParallelWorkers += 1;
    if (activeParallelWorkers > peakParallelWorkers) {
      peakParallelWorkers = activeParallelWorkers;
    }
    try {
      await new Promise((r) => setTimeout(r, 35));
      completedKeysOrder.push(String(task.task_key));
      return {
        reportKey: `REP-${task.task_key}-${attemptNumber}`,
        implementationSummary: `Implemented ${task.title}`,
        modifiedFiles: ['calc.js'],
        commandsExecuted: ['node --test'],
        testResults: '3 passed, 0 failed',
        passedTests: 3,
        failedTests: 0,
        completionStatus: 'READY_FOR_REVIEW',
        creditsUsed: 1500,
        providerInputTokens: 900,
        providerOutputTokens: 250
      };
    } finally {
      activeParallelWorkers -= 1;
    }
  },

  async runReviewer({ task }) {
    return {
      reviewKey: `REV-${task.task_key}-${task.attempt_number || 1}`,
      reviewSummary: `Verified ${task.title} passes tests.`,
      reviewDecision: 'ACCEPTED',
      creditsUsed: 300,
      providerInputTokens: 300,
      providerOutputTokens: 80
    };
  }
};

const bridge = new CoreTestFixture({
  port: 0,
  fetchFn: backendFetch,
  workspaceGuard: { allowedRoots: [allowedRoot] },
  env,
  verifyProviderOverride: async (provider) => ({
    ok: true,
    provider,
    installed: true,
    authVerified: true,
    authStatus: 'verified',
    mcpInstalled: true,
    mcpReachable: true,
    executionReady: true,
    connected: true,
    status: 'Connected',
    version: `${provider} test-only 0.2.2`,
    error: ''
  }),
  engineAdapters: parallelAwareAdapters,
  autoOrchestrateDelayMs: 40,
  maxParallelWorkers: 3
});
const addr = await bridge.start();

try {
  const extFetch = async (url, init = {}) => {
    if (String(url).startsWith(addr.url)) {
      return globalThis.fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Origin: EXT_ORIGIN }
      });
    }
    return backendFetch(url, init);
  };

  function createStorageMock() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k)
    };
  }

  const sandbox = {
    window: null,
    fetch: extFetch,
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    localStorage: createStorageMock()
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/validation.js',
    'extension/js/state.js',
    'extension/js/services/native-messaging-service.js',
    'extension/js/services/backend-service.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js',
    'extension/js/services/token-service.js',
    'extension/js/services/project-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox);
  }
  await sandbox.DevBridge.State.init();
  sandbox.DevBridge.NativeMessagingService.setTransportForTests((env) =>
    bridge.sendNative({ ...env, auth: { ...(env.auth || {}), origin: EXT_ORIGIN } })
  );
  await sandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.user = { id: 'user-a', email: 'a@example.com' };
  });
  sandbox.DevBridge.AuthService.ensureValidSession = async () => ({
    ok: true,
    accessToken: 'jwt-user-a',
    userId: 'user-a',
    email: 'a@example.com'
  });

  await sandbox.DevBridge.ConnectionService.testConnection('antigravity');

  // TEST 1: Extension-closed background continuation!
  // Start project via lifecycle ONLY (never call runOrchestrationCycle!) -> bridge scheduler completes all tasks automatically.
  db.projects.set('proj-auto', {
    id: 'proj-auto',
    project_key: 'PRJ-AUTO',
    owner_id: 'user-a',
    name: 'Auto Scheduler Project',
    description: 'Auto advance without UI',
    requirements: ['Feature A', 'Feature B'],
    approved_workspace_ref: wsAuto,
    status: 'PAUSED',
    target_duration_minutes: 30,
    elapsed_seconds: 0,
    last_started_at: null,
    version: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  });
  db.planningRequests.push({
    id: 'preq-auto-stuck',
    project_id: 'proj-auto',
    owner_id: 'user-a',
    status: 'IN_PROGRESS', // simulate crashed mid-plan! Must auto-recover to PENDING!
    goal_summary: 'Build Feature A and B',
    updated_at: new Date(Date.now() - 300_000).toISOString()
  });

  await sandbox.DevBridge.ConnectionService.authorizeWorkspace('proj-auto', wsAuto, true);
  const startRes = await sandbox.DevBridge.ProjectService.startProject('proj-auto');
  assert.equal(startRes.ok, true);

  // Poll until background bridge scheduler completes the whole pipeline automatically
  const deadlineAuto = Date.now() + 5000;
  while (Date.now() < deadlineAuto && db.projects.get('proj-auto').status !== 'COMPLETED') {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(
    db.projects.get('proj-auto').status,
    'COMPLETED',
    'Bridge scheduler must recover stuck plan and auto-complete project without extension calls'
  );
  assert.ok(
    db.events.some((e) => e.event_type === 'FINAL_DELIVERY_REPORT'),
    'Verified completion must auto-persist FINAL_DELIVERY_REPORT event'
  );

  // TEST 2: Dependency-aware parallel execution + conflict serialization + delivery report sync in extension
  db.projects.set('proj-parallel', {
    id: 'proj-parallel',
    project_key: 'PRJ-PAR',
    owner_id: 'user-a',
    name: 'Parallel Calc Project',
    description: 'Dependency graph parallel build',
    requirements: ['Engine', 'UI', 'E2E'],
    approved_workspace_ref: wsParallel,
    status: 'PAUSED',
    target_duration_minutes: 30,
    elapsed_seconds: 0,
    last_started_at: null,
    version: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  });
  db.planningRequests.push({
    id: 'preq-par',
    project_id: 'proj-parallel',
    owner_id: 'user-a',
    status: 'PENDING',
    goal_summary: 'Parallel calculator with DAG deps'
  });

  peakParallelWorkers = 0;
  completedKeysOrder.length = 0;
  await sandbox.DevBridge.ConnectionService.authorizeWorkspace('proj-parallel', wsParallel, true);
  await sandbox.DevBridge.ProjectService.startProject('proj-parallel');

  const deadlinePar = Date.now() + 6000;
  while (Date.now() < deadlinePar && db.projects.get('proj-parallel').status !== 'COMPLETED') {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(db.projects.get('proj-parallel').status, 'COMPLETED');
  assert.ok(peakParallelWorkers >= 2, `Expected parallel batch >=2 workers, saw ${peakParallelWorkers}`);
  assert.equal(
    completedKeysOrder[completedKeysOrder.length - 1],
    'T-E2E',
    'Dependent integration task T-E2E must execute ONLY after prerequisite tasks complete'
  );

  // Verify extension sync populates task dependencies, project memory, milestones, and delivery report
  await sandbox.DevBridge.ProjectService.syncFromSupabase();
  const extState = sandbox.DevBridge.State.get();
  const parProjUi = extState.projects.find((p) => p.id === 'proj-parallel');
  const e2eTaskUi = extState.tasks.find((t) => t.taskKey === 'T-E2E');
  assert.equal(parProjUi.progress, 100);
  assert.equal(parProjUi.milestones.deliveryComplete, true);
  assert.ok(parProjUi.deliveryReport && parProjUi.deliveryReport.acceptedReviews >= 5);
  assert.ok(String(e2eTaskUi.dependencies).includes('T-ENGINE'));
  assert.ok(extState.memoryByProject['proj-parallel'].completedWork.includes('Integration Tests'));

  // Assert overlapping targetFiles never co-scheduled by selectRunnableTaskBatch
  const conflictCheck = selectRunnableTaskBatch(
    [
      { id: '1', task_key: 'A', status: 'READY', priority: 'HIGH', targetFiles: ['shared.js'] },
      { id: '2', task_key: 'B', status: 'READY', priority: 'HIGH', targetFiles: ['shared.js'] },
      { id: '3', task_key: 'C', status: 'READY', priority: 'MEDIUM', targetFiles: ['other.js'] }
    ],
    3
  );
  assert.deepEqual(
    conflictCheck.batch.map((t) => t.task_key),
    ['A', 'C'],
    'Conflicting shared.js must serialize while disjoint other.js runs in parallel'
  );

  // TEST 3: Zombie RUNNING elimination + clock pause + dependency deadlock protection
  db.projects.set('proj-zombie', {
    id: 'proj-zombie',
    project_key: 'PRJ-ZMB',
    owner_id: 'user-a',
    name: 'Zombie Clock Test',
    description: 'Blocked project must pause',
    requirements: ['Fix'],
    approved_workspace_ref: wsZombie,
    status: 'RUNNING',
    target_duration_minutes: 30,
    elapsed_seconds: 50,
    last_started_at: new Date(Date.now() - 5000).toISOString(),
    version: 1,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString()
  });
  db.tasks.push(
    {
      id: 'task-zmb-1',
      task_key: 'Z1',
      project_id: 'proj-zombie',
      owner_id: 'user-a',
      title: 'Failed base',
      instructions: 'Base failed',
      status: 'FAILED',
      attempt_number: 1,
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    },
    {
      id: 'task-zmb-2',
      task_key: 'Z2',
      project_id: 'proj-zombie',
      owner_id: 'user-a',
      title: 'Blocked child',
      instructions: 'Depends on Z1',
      acceptance_criteria: ['[devbridge:deps=Z1]'],
      status: 'READY',
      attempt_number: 0,
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }
  );
  const zombieOrch = new EngineOrchestrator({ fetchFn: backendFetch, env });
  const zmbRes = await zombieOrch.runProjectCycle({
    userId: 'user-a',
    accessToken: 'jwt-user-a',
    projectId: 'proj-zombie',
    workspacePath: wsZombie,
    workspaceApproved: true,
    adapters: parallelAwareAdapters
  });
  assert.equal(zmbRes.pausedReason, 'EXECUTION_BLOCKED');
  assert.equal(db.projects.get('proj-zombie').status, 'PAUSED', 'Stalled/deadlocked project must not remain RUNNING');
  assert.equal(db.projects.get('proj-zombie').last_started_at, null, 'Clock must stop when PAUSED');
  assert.equal(db.tasks.find((t) => t.id === 'task-zmb-2').status, 'BLOCKED');

  // TEST 4: Zero-AI deterministic verification-only recovery preserving existing working files!
  fs.writeFileSync(path.join(wsVerify, 'calc.js'), 'export const mul = (a, b) => a * b;\n', 'utf8');
  fs.writeFileSync(
    path.join(wsVerify, 'calc.test.js'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { mul } from './calc.js';\n" +
      "test('mul works', () => { assert.equal(mul(3, 4), 12); });\n",
    'utf8'
  );
  const beforeMtime = fs.statSync(path.join(wsVerify, 'calc.js')).mtimeMs;

  const precheck = runDeterministicWorkspaceVerification(wsVerify, ['calc.js', 'calc.test.js']);
  assert.equal(precheck.verified, true);
  assert.equal(precheck.passedTests, 1);
  assert.equal(precheck.failedTests, 0);

  // Full real-adapter verification-only retry end-to-end with nonexistent agy binary (proving 0 AI process spawn!)
  const zeroAiAdapters = createRealEngineAdapters({
    storeDir,
    antigravityExecutable: path.join(tempRoot, 'must-not-spawn-agy.exe'),
    workspaceGuard: { allowedRoots: [allowedRoot] }
  });
  const walletBeforeVerify = db.walletBalance;
  const verifyWorkOut = await zeroAiAdapters.runWorker({
    userId: 'user-a',
    projectId: 'proj-verify-only',
    task: {
      id: 'task-ver-1',
      task_key: 'task_ver_1',
      title: 'Verify existing calculator',
      instructions: 'Verify calc.js'
    },
    workspacePath: wsVerify,
    attemptNumber: 2,
    workspaceApproved: true
  });
  assert.deepEqual(verifyWorkOut.modifiedFiles, []);
  assert.equal(verifyWorkOut.passedTests, 1);
  assert.equal(verifyWorkOut.failedTests, 0);
  assert.equal(verifyWorkOut.creditsUsed, 0, 'Verification-only recovery must spend 0 AI credits');
  assert.equal(verifyWorkOut.providerInputTokens, 0);
  assert.equal(fs.statSync(path.join(wsVerify, 'calc.js')).mtimeMs, beforeMtime, 'Existing file untouched');
  assert.equal(db.walletBalance, walletBeforeVerify);

  // TEST 5: Prompt optimization + evidence strictness
  const compactManifest = buildCompactWorkspaceManifest(wsVerify);
  assert.ok(compactManifest.some((m) => m.startsWith('calc.js (')));
  const retryPrompt = buildAntigravityWorkerPrompt({
    title: 'Fix bug',
    instructions: 'Fix mul',
    workspacePath: wsVerify,
    attemptNumber: 2,
    existingFiles: ['calc.js', 'calc.test.js'],
    compactManifest,
    reviewSummary: 'Missing zero case test',
    requestedCorrections: ['Add mul(0, 5) test'],
    verificationFailureHint: '1 failed'
  });
  assert.ok(retryPrompt.includes('Add mul(0, 5) test'));
  assert.ok(retryPrompt.includes('1 failed'));

  assert.throws(
    () =>
      validateExecutionReportFields(
        {
          summary: 'N/A',
          modifiedFiles: ['calc.js'],
          commandsExecuted: ['node --test'],
          testResults: '1 passed',
          passedTests: 1,
          failedTests: 0
        },
        ['calc.js']
      ),
    { code: 'MISSING_EXECUTION_EVIDENCE' }
  );

  // Verify Pause via extension calls bridge and cancels active scheduler cleanly
  db.projects.get('proj-auto').status = 'RUNNING';
  const pauseOut = await sandbox.DevBridge.ProjectService.pauseProject('proj-auto');
  assert.equal(pauseOut.ok, true);
  assert.equal(db.projects.get('proj-auto').status, 'PAUSED');

  console.log(
    JSON.stringify({
      architectureAuditTests: 'PASS',
      backgroundSchedulerAutoCompleted: true,
      stuckPlanRecovered: true,
      parallelExecutionPeakWorkers: peakParallelWorkers,
      dependencyOrderAndDeadlockEnforced: true,
      zombieRunningEliminatedAndClockStopped: true,
      verificationOnlyZeroAiCreditsSaved: true,
      promptOptimizationAndStrictEvidenceVerified: true,
      finalDeliveryReportPersistedAndSynced: true
    })
  );
} finally {
  await bridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
