import { reviewFixture } from './atomic-review-fixture.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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

const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');
const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m44-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const validWorkspace = path.join(allowedRoot, 'proj-m44');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(validWorkspace, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

const db = {
  projects: [],
  plans: [],
  tasks: [],
  reports: [],
  reviews: [],
  planningRequests: [],
  events: [],
  walletBalance: 100000,
  lifetimeConsumed: 0
};

const backendFetch = async function mockServer(url, init = {}) {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const reviewResponse = await reviewFixture(db, u, method, body, null);
    if (reviewResponse) return reviewResponse;

  if (u.includes('/auth/v1/user')) {
    const auth = String((init.headers && init.headers.Authorization) || '');
    if (auth === 'Bearer jwt-user-a') {
      return new Response(JSON.stringify({ id: 'user-a-uuid', email: 'a@example.com' }), { status: 200 });
    }
    return new Response('{}', { status: 401 });
  }
  if (u.includes('/rest/v1/rpc/register_active_session')) {
    return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/release_active_session')) {
    return new Response(JSON.stringify(true), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/create_project_safe')) {
    const proj = {
      id: 'proj-m44-1',
      project_key: body.p_project_key,
      owner_id: 'user-a-uuid',
      name: body.p_name,
      description: body.p_description,
      requirements: body.p_requirements || [],
      approved_workspace_ref: body.p_approved_workspace_ref,
      status: 'ACTIVE',
      version: 1,
      target_duration_minutes: 30,
      elapsed_seconds: 0,
      last_started_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    db.projects.push(proj);
    return new Response(JSON.stringify(proj), { status: 200 });
  }
  if (u.includes('/rest/v1/token_wallets')) {
    return new Response(
      JSON.stringify([
        {
          user_id: 'user-a-uuid',
          balance: db.walletBalance,
          lifetime_granted: 100000,
          lifetime_consumed: db.lifetimeConsumed
        }
      ]),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/subscriptions')) {
    return new Response(
      JSON.stringify([{ user_id: 'user-a-uuid', plan_tier: 'free', monthly_token_limit: 100000, project_limit: 1 }]),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/token_ledger')) {
    return new Response(JSON.stringify([]), { status: 200 });
  }
  if (method === 'GET' && u.includes('/rest/v1/projects')) {
    return new Response(JSON.stringify(db.projects), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
    const p = db.projects[0];
    Object.assign(p, body);
    p.version += 1;
    p.last_started_at = p.status === 'RUNNING' ? new Date().toISOString() : null;
    return new Response(JSON.stringify([p]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/planning_requests')) {
    const row = { id: 'preq-1', ...body };
    db.planningRequests.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/planning_requests')) {
    const rows = db.planningRequests.filter((r) => r.status === 'PENDING');
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/planning_requests')) {
    const r = db.planningRequests[0];
    if (u.includes('status=eq.PENDING') && r.status !== 'PENDING') {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    Object.assign(r, body);
    return new Response(JSON.stringify([r]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/plans')) {
    const row = { id: 'plan-1', ...body };
    db.plans.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'POST' && u.includes('/rest/v1/tasks')) {
    const row = { id: `task-${db.tasks.length + 1}`, attempt_number: 0, version: 1, ...body };
    db.tasks.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/tasks')) {
    let rows = db.tasks;
    const sm = u.match(/status=eq\.([^&]+)/);
    if (sm) rows = rows.filter((t) => t.status === decodeURIComponent(sm[1]));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/tasks')) {
    const idm = u.match(/id=eq\.([^&]+)/);
    const t = db.tasks.find((x) => x.id === decodeURIComponent(idm[1]));
    if (!t) return new Response(JSON.stringify([]), { status: 200 });
    Object.assign(t, body);
    t.version += 1;
    return new Response(JSON.stringify([t]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/reports')) {
    const row = { id: `rep-${db.reports.length + 1}`, submitted_at: new Date().toISOString(), ...body };
    db.reports.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/reports')) {
    return new Response(JSON.stringify(db.reports), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/reviews')) {
    const row = { id: `rev-${db.reviews.length + 1}`, ...body };
    db.reviews.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  return new Response(JSON.stringify([]), { status: 200 });
};

let reviewCallCount = 0;
const adapters = {
  async runPlanner({ goalSummary }) {
    return {
      planKey: 'PLAN-1',
      title: 'M44 Plan',
      summary: goalSummary,
      tasks: [{ taskKey: 'T-1', title: 'Build Feature', instructions: 'Implement and test' }],
      creditsUsed: 500
    };
  },
  async runWorker({ attemptNumber }) {
    return {
      reportKey: `REP-${attemptNumber}`,
      implementationSummary: `Attempt ${attemptNumber} implementation`,
      passedTests: attemptNumber === 1 ? 2 : 5,
      failedTests: attemptNumber === 1 ? 1 : 0,
      completionStatus: 'READY_FOR_REVIEW',
      creditsUsed: 1000
    };
  },
  async runReviewer() {
    reviewCallCount += 1;
    if (reviewCallCount === 1) {
      return {
        reviewKey: 'REV-1',
        reviewSummary: 'Fix failing test',
        reviewDecision: 'CHANGES_REQUIRED',
        requestedCorrections: ['Fix test 3'],
        creditsUsed: 300
      };
    }
    return {
      reviewKey: 'REV-2',
      reviewSummary: 'All tests passing',
      reviewDecision: 'ACCEPTED',
      creditsUsed: 300
    };
  },
  async debitCredits(input) {
    db.walletBalance -= input.credits;
    db.lifetimeConsumed += input.credits;
    return { ok: true, balance: db.walletBalance };
  }
};

const bridge = new CoreTestFixture({
  port: 0,
  fetchFn: backendFetch,
  workspaceGuard: { allowedRoots: [allowedRoot] },
  env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
  engineAdapters: adapters,
  verifyProviderOverride: async (provider) => ({
    ok: true,
    provider,
    connected: true,
    status: 'Connected',
    version: `${provider} 0.2.2`,
    error: '',
    checks: { bridgeHealthy: true }
  })
});
const addr = await bridge.start();

try {
  function createStorageMock() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k)
    };
  }

  const extFetch = async (url, init = {}) => {
    if (String(url).startsWith(addr.url)) {
      return globalThis.fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Origin: EXT_ORIGIN }
      });
    }
    return backendFetch(url, init);
  };

  const extSandbox = {
    window: null,
    fetch: extFetch,
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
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
    'extension/js/services/native-messaging-service.js',
    'extension/js/services/backend-service.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js',
    'extension/js/services/token-service.js',
    'extension/js/services/project-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
  }
  await extSandbox.DevBridge.State.init();
  extSandbox.DevBridge.NativeMessagingService.setTransportForTests((env) =>
    bridge.sendNative({ ...env, auth: { ...(env.auth || {}), origin: EXT_ORIGIN } })
  );
  extSandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.user = { id: 'user-a-uuid', email: 'a@example.com', role: 'owner' };
    d.tokens = { allocated: 100000, used: 0, remaining: 100000 };
    d.plan = 'free';
    d.lifetimeProjectsCreated = 0;
  });
  extSandbox.DevBridge.AuthService.ensureValidSession = async () => ({
    ok: true,
    accessToken: 'jwt-user-a',
    userId: 'user-a-uuid',
    email: 'a@example.com'
  });

  // 1. Pair, create project, authorize workspace, start, and run full orchestration loop
  await extSandbox.DevBridge.ConnectionService.testConnection('antigravity');
  const created = await extSandbox.DevBridge.ProjectService.createProject({
    name: 'M44 Full App',
    folderRef: validWorkspace,
    description: 'Full orchestration test',
    features: 'Plan, Code, Review',
    projectType: 'New app'
  });
  assert.equal(created.ok, true);
  await extSandbox.DevBridge.ConnectionService.authorizeWorkspace(created.project.id, validWorkspace, true);
  await extSandbox.DevBridge.ProjectService.startProject(created.project.id);

  const orchRes = await extSandbox.DevBridge.ProjectService.runOrchestrationCycle(created.project.id);
  assert.equal(orchRes.ok, true);
  assert.equal(orchRes.completedProject, true);
  assert.equal(orchRes.plannedTasks, 1);
  assert.equal(orchRes.executedTasks, 2); // 1 initial + 1 correction
  assert.equal(orchRes.reviewedTasks, 2); // 1 CHANGES_REQUIRED + 1 ACCEPTED
  assert.equal(extSandbox.DevBridge.State.get().projects[0].progress, 100);
  assert.equal(extSandbox.DevBridge.State.get().tokens.used, 3100); // 500 + 1000 + 300 + 1000 + 300

  // 2. Idle check: no AI calls when no runnable work remains
  const idleRes = await extSandbox.DevBridge.ProjectService.runOrchestrationCycle(created.project.id);
  assert.equal(idleRes.idle, true);
  assert.equal(idleRes.aiCalls, 0);

  // 3. Unlimited correction loop prevention (escalates to BLOCKED at maxCorrectionAttempts=2)
  db.projects[0].status = 'RUNNING';
  db.tasks[0].status = 'READY';
  db.tasks[0].attempt_number = 0;
  db.reports.length = 0; db.reviews.length = 0; // Independent retry scenario.
  const boundedOrch = new EngineOrchestrator({ fetchFn: backendFetch, maxCorrectionAttempts: 2, env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir } });
  const loopRes = await boundedOrch.runProjectCycle({
    userId: 'user-a-uuid',
    accessToken: 'jwt-user-a',
    projectId: created.project.id,
    workspacePath: validWorkspace,
    adapters: {
      ...adapters,
      async runReviewer() {
        return { reviewKey: 'REV-LOOP', reviewSummary: 'Still broken', reviewDecision: 'CHANGES_REQUIRED' };
      }
    }
  });
  assert.equal(loopRes.blockedTasks.length, 1);
  assert.equal(db.tasks[0].status, 'BLOCKED');

  // 4. Credit exhaustion pauses project with 0 AI calls
  db.projects[0].status = 'RUNNING';
  db.walletBalance = 0;
  const exhaustedRes = await boundedOrch.runProjectCycle({
    userId: 'user-a-uuid',
    accessToken: 'jwt-user-a',
    projectId: created.project.id,
    workspacePath: validWorkspace,
    adapters
  });
  assert.equal(exhaustedRes.ok, false);
  assert.equal(exhaustedRes.pausedReason, 'CREDIT_EXHAUSTED');
  assert.equal(exhaustedRes.aiCalls, 0);
  assert.equal(db.projects[0].status, 'PAUSED');

  // 5. Real OS child-process tree termination
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exitedPromise = new Promise((resolve) => child.once('exit', resolve));
  bridge.registerActiveProcess('user-a-uuid', created.project.id, {
    id: 'real-child',
    pid: child.pid,
    kill: (sig) => child.kill(sig)
  });
  const killedCount = bridge.terminateProjectProcesses('user-a-uuid', created.project.id);
  assert.equal(killedCount, 1);
  await exitedPromise;

  console.log(
    JSON.stringify({
      milestone44Orchestration: 'PASS',
      correctionLoopBounded: true,
      idleAiCallsZero: true,
      creditExhaustionPaused: true,
      realProcessTreeTerminated: true
    })
  );
} finally {
  await bridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

