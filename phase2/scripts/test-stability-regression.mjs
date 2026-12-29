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
const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
const {
  allocateStageTimeBudget,
  computeAuthoritativeElapsedSeconds,
  computeRemainingProjectMs
} = await import('../dist/src/bridge/elapsed-time.js');
const {
  CLI_PROVIDER_CAPABILITIES,
  buildAntigravityCliArgs,
  buildAntigravityWorkerPrompt,
  computeWorkerPrintTimeoutSeconds,
  createRealEngineAdapters,
  ensureLocalProjectRegistration,
  listWorkspaceFilesSummary,
  parseAntigravityCliJson,
  parseExecutionReportJson,
  validateExecutionReportFields
} = await import('../dist/src/bridge/real-engine-adapters.js');
const { registerAuthorizedProject } = await import('../dist/src/communication/project-service.js');
const { readCommStoreSnapshot } = await import('../dist/src/storage/shared-store.js');

const EXT_ORIGIN = 'chrome-extension://bmndbpfdmeefbikdhmdgdmkimjmngjba';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-stability-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const wsA = path.join(allowedRoot, 'calc-ws');
const wsOther = path.join(allowedRoot, 'other-ws');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(wsA, { recursive: true });
fs.mkdirSync(wsOther, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

try {
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };

  // 1. Reproduce exact duplicate-registration error on registerAuthorizedProject,
  //    then verify ensureLocalProjectRegistration reuses same account+project+folder
  //    and rejects different account, project, or folder.
  await ensureLocalProjectRegistration({
    storeDir,
    userId: 'user-a',
    projectId: 'proj-calc-1',
    canonicalWorkspace: wsA,
    projectName: 'Project proj-calc-1',
    projectDescription: 'Planner goal summary',
    requirements: ['Planner goal summary'],
    env
  });

  assert.throws(
    () =>
      registerAuthorizedProject(
        {
          project_id: 'proj-calc-1',
          project_name: 'Project proj-calc-1',
          project_description: 'Task title differs from planner summary',
          requirements: ['Task instructions differ'],
          approved_workspace_ref: 'phase2/test-workspace/proj-calc-1/'
        },
        env
      ),
    /already exists and cannot be overwritten/
  );

  const reused = await ensureLocalProjectRegistration({
    storeDir,
    userId: 'user-a',
    projectId: 'proj-calc-1',
    canonicalWorkspace: wsA,
    projectName: 'Project proj-calc-1',
    projectDescription: 'Task title differs from planner summary',
    requirements: ['Task instructions differ'],
    env
  });
  assert.equal(reused.reused, true, 'Same account + project + folder must reuse registration');

  await assert.rejects(
    () =>
      ensureLocalProjectRegistration({
        storeDir,
        userId: 'user-b',
        projectId: 'proj-calc-1',
        canonicalWorkspace: wsA,
        projectName: 'Project proj-calc-1',
        projectDescription: 'Cross-account attempt',
        requirements: ['Cross-account attempt'],
        env
      }),
    { code: 'PROJECT_ACCOUNT_MISMATCH' }
  );

  await assert.rejects(
    () =>
      ensureLocalProjectRegistration({
        storeDir,
        userId: 'user-a',
        projectId: 'proj-calc-1',
        canonicalWorkspace: wsOther,
        projectName: 'Project proj-calc-1',
        projectDescription: 'Different folder attempt',
        requirements: ['Different folder attempt'],
        env
      }),
    { code: 'PROJECT_WORKSPACE_CONFLICT' }
  );

  await assert.rejects(
    () =>
      ensureLocalProjectRegistration({
        storeDir,
        userId: 'user-a',
        projectId: 'proj-calc-2',
        canonicalWorkspace: wsA,
        projectName: 'Project proj-calc-2',
        projectDescription: 'Different project reusing same folder',
        requirements: ['Different project'],
        env
      }),
    { code: 'PROJECT_WORKSPACE_CONFLICT' }
  );

  // 2. Test planner-to-worker handoff with real local store & deterministic worker:
  //    resuming one READY task reuses authorized project, does not create a 2nd plan/task/worker/debit,
  //    duplicate Resume does not pause healthy worker or start another, and blocking failure pauses clock.
  const db = {
    project: {
      id: 'proj-calc-1',
      project_key: 'PRJ-CALC-1',
      owner_id: 'user-a',
      name: 'DevBridge Calculator Test',
      description: 'Calculator app',
      requirements: ['Add', 'Sub'],
      approved_workspace_ref: wsA,
      status: 'PAUSED',
      target_duration_minutes: 30,
      elapsed_seconds: 120,
      last_started_at: null,
      version: 1,
      created_at: '2026-12-05T03:00:00Z',
      updated_at: '2026-12-05T03:00:00Z'
    },
    plans: [{ id: 'plan-db-1', plan_key: 'plan-1', project_id: 'proj-calc-1', owner_id: 'user-a', title: 'Calc Plan' }],
    tasks: [
      {
        id: 'task-db-1',
        task_key: 'task_calc_1',
        project_id: 'proj-calc-1',
        owner_id: 'user-a',
        title: 'Implement calculator',
        instructions: 'Create calc.js and test it',
        priority: 'HIGH',
        requires_review: true,
        status: 'READY',
        assigned_role: 'antigravity',
        attempt_number: 0,
        version: 1,
        created_at: '2026-12-05T03:01:00Z',
        updated_at: '2026-12-05T03:01:00Z'
      }
    ],
    reports: [],
    reviews: [],
    events: [],
    planningRequests: [
      {
        id: 'preq-1',
        project_id: 'proj-calc-1',
        owner_id: 'user-a',
        status: 'COMPLETED',
        goal_summary: 'Calculator app'
      }
    ],
    ledger: [],
    walletBalance: 100000,
    lifetimeConsumed: 0
  };

  let workerCalls = 0;
  let releaseWorkerGate = null;
  const workerStartedPromise = new Promise((resolve) => {
    releaseWorkerGate = resolve;
  });
  let finishWorkerNow = null;
  const workerHoldPromise = new Promise((resolve) => {
    finishWorkerNow = resolve;
  });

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
      if (auth === 'Bearer jwt-user-b') {
        return new Response(JSON.stringify({ id: 'user-b', email: 'b@example.com' }), { status: 200 });
      }
      return new Response('{}', { status: 401 });
    }
    if (u.includes('/rest/v1/token_wallets')) {
      return new Response(
        JSON.stringify([{ balance: db.walletBalance, lifetime_consumed: db.lifetimeConsumed }]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/subscriptions')) {
      return new Response(
        JSON.stringify([
          {
            plan_tier: 'free',
            status: 'active',
            monthly_token_limit: 100000,
            free_projects_created: 1
          }
        ]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/token_ledger')) {
      return new Response(JSON.stringify(db.ledger), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      const charge = body.p_stage === 'plan' ? 500 : body.p_stage === 'work' ? 1500 : 300;
      db.walletBalance -= charge;
      db.lifetimeConsumed += charge;
      db.ledger.unshift({
        id: `led-${db.ledger.length + 1}`,
        project_id: body.p_project_id,
        task_id: body.p_task_id,
        source: body.p_stage === 'work' ? 'antigravity_run' : 'codex_exec',
        delta_tokens: -charge,
        input_tokens: body.p_provider_input_tokens || 0,
        cached_input_tokens: 0,
        output_tokens: body.p_provider_output_tokens || 0,
        provider_name: body.p_stage === 'work' ? 'antigravity_ide' : 'codex_subscription',
        created_at: new Date().toISOString()
      });
      return new Response(JSON.stringify({ ok: true, balance: db.walletBalance }), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/projects')) {
      if (u.includes('owner_id=eq.user-b')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
      if (db.project.status === 'RUNNING' && db.project.last_started_at) {
        db.project.elapsed_seconds += Math.max(
          0,
          Math.floor((Date.now() - Date.parse(db.project.last_started_at)) / 1000)
        );
      }
      Object.assign(db.project, body);
      const p = db.project;
      const { parseProjectBrief } = await import("../dist/src/verification/brief-parser.js");
      p.brief_hash = parseProjectBrief({projectId:p.id, name:p.name, description:p.description, featuresList:p.requirements, rawFeatures:p.raw_features ?? "", languages:p.preferred_languages ?? "", instructions:p.additional_instructions ?? "", targetDurationMinutes:p.target_duration_minutes, revision:1}).hash;
      db.project.version += 1;
      if (db.project.status === 'RUNNING') {
        db.project.last_started_at = new Date().toISOString();
      } else {
        db.project.last_started_at = null;
      }
      db.project.updated_at = new Date().toISOString();
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (u.includes('/rest/v1/planning_requests')) {
      return new Response(
        JSON.stringify(db.planningRequests.filter((r) => !u.includes('status=eq.PENDING') || r.status === 'PENDING')),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/plans')) {
      return new Response(JSON.stringify(db.plans), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/communication_events')) {
      const evRow = { id: `ev-${db.events.length + 1}`, created_at: new Date().toISOString(), ...body };
      db.events.unshift(evRow);
      return new Response(JSON.stringify([evRow]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/communication_events')) {
      if (u.includes('owner_id=eq.user-b')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify(db.events), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/tasks')) {
      if (u.includes('owner_id=eq.user-b')) return new Response(JSON.stringify([]), { status: 200 });
      let rows = db.tasks;
      if (u.includes('status=in.(')) {
        rows = rows.filter((t) => ['CLAIMED', 'IN_PROGRESS', 'TESTING'].includes(t.status));
      } else {
        const sm = u.match(/status=eq\.([^&]+)/);
        if (sm) rows = rows.filter((t) => t.status === decodeURIComponent(sm[1]));
      }
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (method === 'PATCH' && u.includes('/rest/v1/tasks')) {
      const t = db.tasks[0];
      Object.assign(t, body);
      t.version += 1;
      t.updated_at = new Date().toISOString();
      return new Response(JSON.stringify([t]), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/reports')) {
      const row = { id: `rep-db-${db.reports.length + 1}`, submitted_at: new Date().toISOString(), ...body };
      db.reports.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/reports')) {
      return new Response(JSON.stringify(db.reports), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/reviews')) {
      const row = { id: `rev-db-${db.reviews.length + 1}`, created_at: new Date().toISOString(), ...body };
      db.reviews.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/reviews')) {
      return new Response(JSON.stringify(db.reviews), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const adapters = createRealEngineAdapters({
    storeDir,
    workspaceGuard: { allowedRoots: [allowedRoot] },
    async executeWorkspaceStep({ workspacePath }) {
      workerCalls += 1;
      releaseWorkerGate?.();
      await workerHoldPromise;
      const outPath = path.join(workspacePath, 'calc.js');
      fs.writeFileSync(outPath, 'export const add = (a, b) => a + b;\n', 'utf8');
      return {
        summary: 'Implemented calculator and tests',
        modifiedFiles: ['calc.js'],
        commandsExecuted: ['node --test'],
        testResults: '2 passed, 0 failed',
        passedTests: 2,
        failedTests: 0,
        providerInputTokens: 1200,
        providerOutputTokens: 300
      };
    }
  });
  // Override planner/reviewer deterministically (0 live AI calls)
  adapters.assertAutomaticExecutionAllowed = async () => {};
  adapters.runPlanner = async () => {
    throw new Error('Planner must not run when plan & task already exist');
  };
  adapters.runReviewer = async () => ({
    reviewKey: 'rev-calc-1',
    reviewSummary: 'Calculator verified.',
    reviewDecision: 'ACCEPTED',
    providerInputTokens: 500,
    providerOutputTokens: 200,
    creditsUsed: 300
  });

  const bridge = new CoreTestFixture({
    port: 0,
    fetchFn: backendFetch,
    workspaceGuard: { allowedRoots: [allowedRoot] },
    env,
    engineAdapters: adapters,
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
      error: '',
      accountLabel: `offline-${provider}`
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

    const appRoot = {
      tagName: 'DIV',
      children: [],
      appendChild(c) { this.children.push(c); },
      removeChild() {},
      get firstChild() { return this.children[0] || null; }
    };
    function makeNode(t) {
      return {
        tagName: String(t).toUpperCase(),
        className: '',
        dataset: {},
        attrs: {},
        listeners: {},
        children: [],
        classList: { add() {}, remove() {}, contains() { return false; } },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
        appendChild(c) { if (c) this.children.push(c); return c; },
        removeChild(c) { this.children = this.children.filter((x) => x !== c); },
        get firstChild() { return this.children[0] || null; }
      };
    }

    const sandbox = {
      window: null,
      document: {
        documentElement: makeNode('html'),
        body: makeNode('body'),
        createElement: makeNode,
        createElementNS: (_ns, t) => makeNode(t),
        createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
        getElementById: (id) => (id === 'app-root' ? appRoot : null)
      },
      location: { hash: '#project-workspace' },
      scrollTo: () => {},
      addEventListener: () => {},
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
      'extension/js/ui.js',
      'extension/js/services/native-messaging-service.js',
      'extension/js/services/backend-service.js',
      'extension/js/services/auth-service.js',
      'extension/js/services/connection-service.js',
      'extension/js/services/token-service.js',
      'extension/js/services/project-service.js',
      'extension/pages/projects.js',
      'extension/pages/project-workspace.js',
      'extension/pages/tasks.js',
      'extension/pages/activity-reports.js',
      'extension/pages/usage-upgrade.js'
    ]) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox);
    }

    await sandbox.DevBridge.State.init();
    sandbox.DevBridge.NativeMessagingService.setTransportForTests((env) =>
      bridge.sendNative({ ...env, auth: { ...(env.auth || {}), origin: EXT_ORIGIN } })
    );
    let activeUser = { id: 'user-a', email: 'a@example.com' };
    await sandbox.DevBridge.State.update((d) => {
      d.auth.status = 'signed_in';
      d.auth.user = activeUser;
    });
    sandbox.DevBridge.AuthService.ensureValidSession = async () => ({
      ok: true,
      accessToken: activeUser.id === 'user-a' ? 'jwt-user-a' : 'jwt-user-b',
      userId: activeUser.id,
      email: activeUser.email
    });

    // A. Initial sync of READY 0/1 task -> 0% progress, 'Ready', 'Not reported yet', Stage 2
    const s1 = await sandbox.DevBridge.ProjectService.syncFromSupabase();
    assert.equal(s1.ok, true);
    let st = sandbox.DevBridge.State.get();
    assert.equal(st.projects[0].progress, 0);
    assert.equal(st.projects[0].currentStageIndex, 1);
    assert.equal(st.tasks[0].status, 'Ready');
    assert.equal(st.tasks[0].testResult, 'Not reported yet');

    // B. Save Changes persists target_duration_minutes, description, and features (and stays saved across re-sync!)
    const updRes = await sandbox.DevBridge.ProjectService.updateProject('proj-calc-1', {
      name: 'DevBridge Calculator Test',
      folderRef: wsA,
      description: 'Updated calc description',
      features: 'Add, Sub, Mul, Div',
      projectType: 'Website',
      targetDuration: '1 hour'
    });
    assert.equal(updRes.ok, true);
    assert.equal(db.project.target_duration_minutes, 60);
    assert.equal(sandbox.DevBridge.State.get().projects[0].targetDurationMinutes, 60);
    assert.equal(sandbox.DevBridge.State.get().projects[0].description, 'Updated calc description');

    // C. Resume once -> start orchestration; duplicate Resume must return alreadyRunning without starting 2nd worker or pausing!
    await sandbox.DevBridge.ConnectionService.testConnection('antigravity');
    await sandbox.DevBridge.ConnectionService.authorizeWorkspace('proj-calc-1', wsA, true);
    const res1 = await sandbox.DevBridge.ProjectService.resumeProject('proj-calc-1');
    assert.equal(res1.ok, true);
    assert.equal(db.project.status, 'RUNNING');

    const cyclePromise = sandbox.DevBridge.ProjectService.runOrchestrationCycle('proj-calc-1');
    await workerStartedPromise;

    const dupLifecycle = await sandbox.DevBridge.ProjectService.resumeProject('proj-calc-1');
    assert.equal(dupLifecycle.ok, true);
    assert.equal(dupLifecycle.alreadyRunning, true);
    assert.equal(db.project.status, 'RUNNING', 'Duplicate Resume must NOT pause a healthy running worker');

    const dupCycle = await sandbox.DevBridge.ProjectService.runOrchestrationCycle('proj-calc-1');
    assert.equal(dupCycle.ok, true);
    assert.equal(dupCycle.alreadyRunning, true);

    finishWorkerNow?.();
    const cycleOut = await cyclePromise;
    assert.equal(cycleOut.ok, true);
    assert.equal(cycleOut.completedProject, true);
    assert.equal(workerCalls, 1, 'Resuming one READY task must invoke exactly 1 worker');
    assert.equal(db.plans.length, 1, 'Must not create a 2nd plan');
    assert.equal(db.tasks.length, 1, 'Must not create a 2nd task');
    assert.equal(db.ledger.length, 3, 'Exactly 1 reconciled planning debit (500) + 1 work debit (1500) + 1 review debit (300)');
    assert.deepEqual(
      db.ledger.map((l) => l.delta_tokens).sort((a, b) => a - b),
      [-1500, -500, -300]
    );
    assert.equal(db.walletBalance, 100000 - 2300);

    await sandbox.DevBridge.TokenService.syncWalletAndLedger();
    await sandbox.DevBridge.ProjectService.syncFromSupabase();
    st = sandbox.DevBridge.State.get();
    assert.equal(st.projects[0].progress, 100);
    assert.equal(st.projects[0].tokensUsed, 2300);
    assert.equal(st.projects[0].currentStageIndex, 5);
    assert.equal(st.tasks[0].status, 'Completed');
    assert.equal(st.tasks[0].reviewDecision, 'ACCEPTED');

    // D. Failed refresh keeps last valid data and marks stale
    sandbox.fetch = async (url, init) => {
      if (String(url).includes('/rest/v1/projects')) {
        return new Response(JSON.stringify({ message: 'Simulated offline network' }), { status: 503 });
      }
      return extFetch(url, init);
    };
    const staleRes = await sandbox.DevBridge.ProjectService.syncFromSupabase();
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.stale, true);
    assert.equal(sandbox.DevBridge.State.get().syncStatus.stale, true);
    assert.equal(sandbox.DevBridge.State.get().projects.length, 1, 'Last valid data preserved');

    // E. Account switch discards late response from previous account
    let unblockLateA = null;
    const lateAPromise = new Promise((r) => {
      unblockLateA = r;
    });
    sandbox.fetch = async (url, init) => {
      if (String(url).includes('owner_id=eq.user-a')) {
        await lateAPromise;
      }
      return extFetch(url, init);
    };
    const inFlightA = sandbox.DevBridge.ProjectService.syncFromSupabase();
    activeUser = { id: 'user-b', email: 'b@example.com' };
    await sandbox.DevBridge.State.resetForAuthBoundary({
      status: 'signed_in',
      userId: 'user-b',
      user: activeUser,
      email: 'b@example.com'
    });
    unblockLateA?.();
    const lateOut = await inFlightA;
    assert.equal(lateOut.code, 'STALE_ACCOUNT_RESPONSE');
    assert.equal(sandbox.DevBridge.State.get().projects.length, 0, 'Late user-a response must not appear in user-b state');

    // F. Blocking failure stops project clock (PAUSED)
    const elapsedBefore = computeAuthoritativeElapsedSeconds({
      status: 'RUNNING',
      elapsed_seconds: 100,
      last_started_at: new Date(Date.now() - 10_000).toISOString()
    });
    assert.ok(elapsedBefore >= 110);

    const orch = new EngineOrchestrator({ fetchFn: backendFetch, env });
    db.project.status = 'RUNNING';
    db.project.last_started_at = new Date().toISOString();
    db.tasks[0].status = 'READY';
    db.tasks[0].attempt_number = 0;
  db.reports.length = 0; db.reviews.length = 0; // Independent retry scenario.
    db.reports.length = 0;
    db.reviews.length = 0;
    await assert.rejects(
      () =>
        orch.runProjectCycle({
          userId: 'user-a',
          accessToken: 'jwt-user-a',
          projectId: 'proj-calc-1',
          workspacePath: wsA,
          workspaceApproved: true,
          adapters: {
            async runPlanner() { throw new Error('unused'); },
            async runWorker() { throw new Error('Blocking test failure'); },
            async runReviewer() { throw new Error('unused'); }
          }
        }),
      { code: 'WORKER_FAILED' }
    );
    assert.equal(db.project.status, 'PAUSED', 'Blocking failure must stop project clock by pausing project');
    assert.ok(
      db.events.some((e) => e.event_type === 'EXECUTION_BLOCKED' && e.summary.includes('Blocking test failure')),
      'Blocking failure must persist EXECUTION_BLOCKED event for dashboard'
    );

    // Verify dashboard sync reads persisted lastBlockingError for user-a
    activeUser = { id: 'user-a', email: 'a@example.com' };
    await sandbox.DevBridge.State.resetForAuthBoundary({
      status: 'signed_in',
      userId: 'user-a',
      user: activeUser,
      email: 'a@example.com'
    });
    sandbox.fetch = extFetch;
    const errSyncRes = await sandbox.DevBridge.ProjectService.syncFromSupabase();
    assert.equal(errSyncRes.ok, true);
    assert.ok(
      String(sandbox.DevBridge.State.get().projects[0].lastBlockingError || '').includes('Blocking test failure'),
      'Dashboard must display persisted actual execution failure reason'
    );

    // G. Dynamic user-duration timeout allocation, print-timeout grace buffer, uncapped 0s mode,
    //    removed --mode auto, retry-inspect prompt, and multiline JSON report parsing
    const dynAlloc60m = allocateStageTimeBudget({
      project: {
        status: 'RUNNING',
        target_duration_minutes: 60,
        elapsed_seconds: 0,
        last_started_at: null
      },
      stage: 'develop',
      remainingTaskCount: 1,
      nowMs: Date.now()
    });
    assert.equal(dynAlloc60m.expired, false);
    assert.ok(
      (dynAlloc60m.allocatedMs ?? 0) > 600_000,
      `60m project development allocation (${dynAlloc60m.allocatedMs}ms) must not be clamped to arbitrary 600000ms`
    );
    assert.equal(computeWorkerPrintTimeoutSeconds(300_000), 285);
    assert.equal(computeWorkerPrintTimeoutSeconds(null), 0);
    assert.equal(
      computeRemainingProjectMs({ target_duration_minutes: 0, elapsed_seconds: 120 }),
      null
    );
    assert.equal(CLI_PROVIDER_CAPABILITIES.antigravity.deadlineExitCode, 3);
    assert.equal(CLI_PROVIDER_CAPABILITIES.codex.supportsConversationResumeWhenEphemeral, false);

    const cliArgs = buildAntigravityCliArgs({
      prompt: 'test',
      workspacePath: wsA,
      printTimeoutSec: computeWorkerPrintTimeoutSeconds(null),
      conversationId: 'conv_abc_123'
    });
    assert.equal(cliArgs.includes('--mode'), false, 'Unsupported --mode auto must be removed');
    assert.equal(cliArgs.includes('auto'), false, 'Unsupported --mode auto must be removed');
    assert.equal(cliArgs.includes('--dangerously-skip-permissions'), false);
    assert.equal(cliArgs[cliArgs.indexOf('--print-timeout') + 1], '0s');
    assert.equal(cliArgs[cliArgs.indexOf('--conversation') + 1], 'conv_abc_123');

    fs.writeFileSync(path.join(wsA, 'index.html'), '<h1>Calculator { }</h1>', 'utf8');
    const existingFiles = listWorkspaceFilesSummary(wsA);
    assert.ok(existingFiles.includes('index.html'));
    const retryPrompt = buildAntigravityWorkerPrompt({
      title: 'Verify calculator',
      instructions: 'Inspect calculator',
      workspacePath: wsA,
      attemptNumber: 2,
      existingFiles
    });
    assert.ok(retryPrompt.includes('index.html'));
    assert.ok(retryPrompt.includes('Do NOT rewrite working application files unnecessarily'));

    const multilineCliStdout = `{
  "status": "SUCCESS",
  "response": "\`\`\`json\\n{\\n  \\"summary\\": \\"Verified calc.js and index.html {ok}\\",\\n  \\"modifiedFiles\\": [\\n    \\"calc.js\\",\\n    \\"index.html\\"\\n  ],\\n  \\"commandsExecuted\\": [\\n    \\"node --test\\"\\n  ],\\n  \\"testResults\\": \\"4 passed, 0 failed\\",\\n  \\"passedTests\\": 4,\\n  \\"failedTests\\": 0\\n}\\n\`\`\`",
  "usage": {
    "input_tokens": 1200,
    "cache_read_tokens": 0,
    "output_tokens": 300
  }
}`;
    const parsedCli = parseAntigravityCliJson(multilineCliStdout);
    assert.equal(parsedCli.status, 'SUCCESS');
    const parsedRep = parseExecutionReportJson(parsedCli.response);
    assert.equal(parsedRep.passedTests, 4);
    assert.equal(parsedRep.failedTests, 0);
    assert.deepEqual(parsedRep.modifiedFiles, ['calc.js', 'index.html']);
    // A verification-only retry may report zero changed files, but not zero tests.
    assert.ok(retryPrompt.includes('return modifiedFiles: []'));
    const verificationOnly = { ...parsedRep, modifiedFiles: [] };
    assert.deepEqual(validateExecutionReportFields(verificationOnly, existingFiles).modifiedFiles, []);
    assert.deepEqual(validateExecutionReportFields(parsedRep, []).modifiedFiles, ['calc.js', 'index.html']);
    for (const rejected of [
      { report: verificationOnly, files: [] },
      { report: { ...verificationOnly, modifiedFiles: undefined }, files: existingFiles },
      { report: { ...verificationOnly, modifiedFiles: ['   '] }, files: existingFiles },
      { report: { ...verificationOnly, modifiedFiles: [42] }, files: existingFiles },
      { report: { ...verificationOnly, commandsExecuted: [] }, files: existingFiles },
      { report: { ...verificationOnly, passedTests: 0, failedTests: 0 }, files: existingFiles },
      { report: { ...verificationOnly, summary: '' }, files: existingFiles },
      { report: { ...verificationOnly, testResults: '' }, files: existingFiles }
    ]) {
      assert.throws(
        () => validateExecutionReportFields(rejected.report, rejected.files),
        { code: 'MISSING_EXECUTION_EVIDENCE' }
      );
    }
    assert.deepEqual(validateExecutionReportFields(verificationOnly, existingFiles).commandsExecuted, ['node --test']);


    console.log(
      JSON.stringify({
        stabilityRegression: 'PASS',
        duplicateRegistrationReproducedAndFixed: true,
        handoffReusedSingleTask: true,
        duplicateResumeSafe: true,
        editTargetDurationPersisted: true,
        staleDataAndAccountSwitchProtected: true,
        clockStoppedOnBlockingFailure: true,
        workerTimeout300sAnd285sPrint: true,
        multilineJsonAccepted: true,
        retryPreservesExistingFiles: true,
        verificationOnlyReportAccepted: true,
        incompleteEvidenceStillRejected: true,
        persistedFailureReasonLoaded: true
      })
    );
  } finally {
    await bridge.stop();
  }
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

