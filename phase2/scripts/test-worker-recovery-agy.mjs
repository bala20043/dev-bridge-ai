import { reviewFixture } from './atomic-review-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

const tscBin = path.join(ROOT, 'phase2', 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin], { cwd: path.join(ROOT, 'phase2'), stdio: 'pipe' });

const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
const { createRealEngineAdapters, resolveAntigravityExecutable } = await import(
  '../dist/src/bridge/real-engine-adapters.js'
);

const ALLOWED_TRANSITIONS = {
  CREATED: ['READY', 'CANCELLED'],
  READY: ['CLAIMED', 'BLOCKED', 'CANCELLED'],
  CLAIMED: ['IN_PROGRESS', 'BLOCKED', 'FAILED', 'CANCELLED'],
  IN_PROGRESS: ['TESTING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  TESTING: ['WAITING_FOR_REVIEW', 'BLOCKED', 'FAILED', 'CANCELLED'],
  WAITING_FOR_REVIEW: ['COMPLETED', 'READY', 'BLOCKED', 'FAILED'],
  COMPLETED: [],
  FAILED: ['READY', 'CANCELLED'],
  BLOCKED: ['READY', 'CANCELLED'],
  CANCELLED: []
};

// 1. Cross-platform Antigravity executable resolution + no --dangerously-skip-permissions in source
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-agy-rec-'));
const fakeAgy = path.join(tempRoot, process.platform === 'win32' ? 'agy.exe' : 'agy');
fs.writeFileSync(fakeAgy, '');
const agyExe = resolveAntigravityExecutable(fakeAgy);
assert.equal(agyExe, fakeAgy);
const adaptersSrc = fs.readFileSync(
  path.join(ROOT, 'phase2', 'src', 'bridge', 'real-engine-adapters.ts'),
  'utf8'
);
assert.equal(
  adaptersSrc.includes('--dangerously-skip-permissions'),
  false,
  'Must never pass --dangerously-skip-permissions'
);

const ws = path.join(tempRoot, 'ws');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

try {
  const transitionLog = [];
  const creditDebits = [];
  const db = {
    project: {
      id: 'proj-stuck-1',
      owner_id: 'user-1',
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 100,
      last_started_at: new Date().toISOString()
    },
    walletBalance: 50000,
    tasks: [
      {
        id: 'task-stuck-1',
        task_key: 'task_key_stuck_1',
        project_id: 'proj-stuck-1',
        owner_id: 'user-1',
        title: 'Build Calculator',
        instructions: 'Implement calculator',
        requires_review: true,
        status: 'TESTING',
        attempt_number: 1,
        claim_owner: 'antigravity',
        claim_session_id: 'orch-active',
        claim_expiry: new Date(Date.now() + 120_000).toISOString(),
        version: 4
      }
    ],
    reports: [],
    reviews: []
  };

  const fetchFn = async function mockServer(url, init = {}) {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const reviewResponse = await reviewFixture(db, u, method, body, mockServer);
    if (reviewResponse) return reviewResponse;

    if (u.includes('/rest/v1/token_wallets')) {
      return new Response(JSON.stringify([{ balance: db.walletBalance }]), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      assert.equal('p_credits' in body, false, 'Client/bridge must NEVER send p_credits');
      assert.ok(['plan', 'work', 'review'].includes(body.p_stage), 'Must send canonical p_stage');
      const stageCharges = { plan: 500, work: 1500, review: 300 };
      const charge = stageCharges[body.p_stage];
      db.walletBalance -= charge;
      creditDebits.push({ ...body, serverCharge: charge });
      return new Response(JSON.stringify({ ok: true, balance: db.walletBalance }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects')) {
      if (method === 'PATCH') Object.assign(db.project, body);
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (u.includes('/rest/v1/planning_requests')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/tasks')) {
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
      const vm = u.match(/version=eq\.(\d+)/);
      if (vm && Number(vm[1]) !== t.version) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (body.status && body.status !== t.status) {
        const allowed = ALLOWED_TRANSITIONS[t.status] || [];
        if (!allowed.includes(body.status)) {
          return new Response(
            JSON.stringify({ message: `INVALID_STATE_TRANSITION: ${t.status} -> ${body.status}` }),
            { status: 400 }
          );
        }
        if (body.status === 'COMPLETED' && t.requires_review) {
          const accepted = db.reviews.some(
            (r) => r.task_id === t.id && r.review_decision === 'ACCEPTED'
          );
          if (!accepted) {
            return new Response(JSON.stringify({ message: 'REVIEW_ACCEPTANCE_REQUIRED' }), {
              status: 400
            });
          }
        }
        transitionLog.push(`${t.status}->${body.status}`);
      }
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
      const am = u.match(/attempt_number=eq\.(\d+)/);
      const rows = am
        ? db.reports.filter((r) => r.attempt_number === Number(am[1]))
        : db.reports;
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/reviews')) {
      const row = { id: `rev-${db.reviews.length + 1}`, ...body };
      db.reviews.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const orchestrator = new EngineOrchestrator({
    fetchFn,
    maxCorrectionAttempts: 3,
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
  });

  // 2. Active non-expired claim MUST NOT be recovered!
  const activeRes = await orchestrator.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-1',
    projectId: 'proj-stuck-1',
    workspacePath: ws,
    workspaceApproved: true,
    adapters: {
      async runPlanner() { throw new Error('unused'); },
      async runWorker() { throw new Error('must not run on active claim'); },
      async runReviewer() { throw new Error('unused'); }
    }
  });
  assert.equal(activeRes.idle, true);
  assert.equal(activeRes.recoveredTasks, 0);
  assert.equal(db.tasks[0].status, 'TESTING', 'Active non-expired claim must not be touched');

  // 3. Expired TESTING lease transitions legally TESTING -> BLOCKED without auto-retry loop
  db.tasks[0].claim_expiry = new Date(Date.now() - 60_000).toISOString();
  const expiredRes = await orchestrator.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-1',
    projectId: 'proj-stuck-1',
    workspacePath: ws,
    workspaceApproved: true,
    adapters: {
      async runPlanner() { throw new Error('unused'); },
      async runWorker() { throw new Error('must not auto-retry expired lease'); },
      async runReviewer() { throw new Error('unused'); }
    }
  });
  assert.equal(expiredRes.recoveredTasks, 1);
  assert.equal(expiredRes.aiCalls, 0, 'Expired lease recovery must not auto-launch AI');
  assert.equal(db.tasks[0].status, 'BLOCKED');
  assert.equal(db.project.status, 'PAUSED', 'Clock must pause when zero runnable tasks remain after BLOCKED recovery');
  assert.deepEqual(transitionLog, ['TESTING->BLOCKED']);

  // 3b. Explicit user retry to READY + resume RUNNING, then worker failure -> IN_PROGRESS -> FAILED (no automatic retry!)
  transitionLog.length = 0;
  db.project.status = 'RUNNING';
  db.tasks[0].status = 'READY';
  await assert.rejects(
    () =>
      orchestrator.runProjectCycle({
        userId: 'user-1',
        accessToken: 'tok-1',
        projectId: 'proj-stuck-1',
        workspacePath: ws,
        workspaceApproved: true,
        adapters: {
          async runPlanner() { throw new Error('unused'); },
          async runWorker() { throw new Error('Simulated worker failure'); },
          async runReviewer() { throw new Error('unused'); }
        }
      }),
    { code: 'WORKER_FAILED' }
  );
  assert.equal(db.tasks[0].status, 'FAILED', 'Failed worker must stay FAILED (no automatic retry)');
  assert.equal(db.tasks[0].attempt_number, 2, 'attempt_number must NEVER be decremented');
  assert.equal(db.tasks[0].claim_owner, null);
  assert.deepEqual(transitionLog, [
    'READY->CLAIMED',
    'CLAIMED->IN_PROGRESS',
    'IN_PROGRESS->FAILED'
  ]);

  // 4. Explicit retry -> token budget cap pauses before reviewer if cycle token budget exceeded
  transitionLog.length = 0;
  db.project.status = 'RUNNING';
  db.tasks[0].status = 'READY';
  db.tasks[0].attempt_number = 0;
  db.reports.length = 0; db.reviews.length = 0; // Independent retry scenario.
  const progressEvents = [];
  const budgetCapRes = await orchestrator.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-1',
    projectId: 'proj-stuck-1',
    workspacePath: ws,
    workspaceApproved: true,
    maxTokensPerCycle: 1200,
    onProgress: (ev) => progressEvents.push(ev.phase),
    adapters: {
      async runPlanner() { throw new Error('unused'); },
      async runWorker({ attemptNumber }) {
        return {
          reportKey: `REP-${attemptNumber}`,
          implementationSummary: 'Built by Antigravity AI',
          modifiedFiles: ['index.html'],
          commandsExecuted: ['node --test'],
          testResults: '4 passed, 0 failed',
          passedTests: 4,
          failedTests: 0,
          completionStatus: 'READY_FOR_REVIEW',
          creditsUsed: 150,
          providerInputTokens: 1000,
          providerOutputTokens: 500
        };
      },
      async runReviewer() {
        throw new Error('Reviewer must not run when cycle token budget is exceeded');
      }
    }
  });
  assert.equal(budgetCapRes.pausedReason, 'TOKEN_BUDGET_REACHED');
  assert.equal(budgetCapRes.tokensUsedThisCycle, 1500);
  assert.ok(progressEvents.includes('claiming') && progressEvents.includes('starting'));

  // 4b. Next cycle reviews WAITING_FOR_REVIEW -> COMPLETED + trusted RPC credit accounting, then idle=0 tokens
  const res = await orchestrator.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-1',
    projectId: 'proj-stuck-1',
    workspacePath: ws,
    workspaceApproved: true,
    adapters: {
      async runPlanner() { throw new Error('unused'); },
      async runWorker() { throw new Error('unused'); },
      async runReviewer() {
        return {
          reviewKey: 'REV-1',
          reviewSummary: 'Accepted',
          reviewDecision: 'ACCEPTED',
          creditsUsed: 100,
          providerInputTokens: 600,
          providerOutputTokens: 400
        };
      }
    }
  });

  assert.equal(res.ok, true);
  assert.equal(res.executedTasks, 0);
  assert.equal(res.reviewedTasks, 1);
  assert.equal(res.completedProject, true);
  assert.equal(db.tasks[0].status, 'COMPLETED');
  assert.equal(db.project.status, 'COMPLETED');
  assert.equal(creditDebits.length, 2, 'Both worker and reviewer debits must call trusted RPC');
  assert.equal(db.walletBalance, 50000 - (1500 + 300));
  const migSql = fs.readFileSync(
    path.join(ROOT, 'supabase', 'migrations', '20261205061500_phase4_trusted_credit_calculation.sql'),
    'utf8'
  );
  assert.ok(migSql.includes('DROP FUNCTION IF EXISTS public.debit_project_credits_safe'));
  assert.ok(migSql.includes('v_stage_charge := 500'));
  assert.ok(migSql.includes('v_stage_charge := 1500'));
  assert.ok(migSql.includes('v_stage_charge := 300'));
  assert.ok(!migSql.includes('p_credits bigint'), 'New RPC must not accept p_credits');
  assert.deepEqual(transitionLog, [
    'READY->CLAIMED',
    'CLAIMED->IN_PROGRESS',
    'IN_PROGRESS->TESTING',
    'TESTING->WAITING_FOR_REVIEW',
    'WAITING_FOR_REVIEW->COMPLETED'
  ]);

  const idleRes = await orchestrator.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-1',
    projectId: 'proj-stuck-1',
    workspacePath: ws,
    workspaceApproved: true,
    adapters: {
      async runPlanner() { throw new Error('idle must not call planner'); },
      async runWorker() { throw new Error('idle must not call worker'); },
      async runReviewer() { throw new Error('idle must not call reviewer'); }
    }
  });
  assert.equal(idleRes.idle, true);
  assert.equal(idleRes.aiCalls, 0);

  // 5. Real adapter enforces workspaceApproved === true (rejects false & undefined),
  //    releases local MCP lease to FAILED on worker failure, and blocks active local lease bypass
  const realAdapters = createRealEngineAdapters({
    storeDir,
    workspaceGuard: { allowedRoots: [tempRoot] },
    async executeWorkspaceStep() {
      throw new Error('Offline worker failure');
    }
  });
  await assert.rejects(
    () =>
      realAdapters.runWorker({
        userId: 'user-1',
        projectId: 'proj-ws-check',
        workspacePath: ws,
        attemptNumber: 1,
        workspaceApproved: false,
        task: { task_key: 't1', title: 'T1', instructions: 'I1' }
      }),
    { code: 'WORKSPACE_APPROVAL_REQUIRED' }
  );
  await assert.rejects(
    () =>
      realAdapters.runWorker({
        userId: 'user-1',
        projectId: 'proj-ws-check',
        workspacePath: ws,
        attemptNumber: 1,
        task: { task_key: 't1', title: 'T1', instructions: 'I1' }
      }),
    { code: 'WORKSPACE_APPROVAL_REQUIRED' }
  );
  await assert.rejects(
    () =>
      realAdapters.runWorker({
        userId: 'user-1',
        projectId: 'proj-ws-check',
        workspacePath: ws,
        workspaceApproved: true,
        attemptNumber: 1,
        task: { task_key: 't1', title: 'T1', instructions: 'I1' }
      }),
    /Offline worker failure/
  );
  const { readCommStoreSnapshot, mutateCommStore } = await import('../dist/src/storage/shared-store.js');
  const afterFailSnap = (await readCommStoreSnapshot('antigravity', { ...process.env, DEVBRIDGE_STORE_DIR: storeDir })).snapshot;
  const localTask = afterFailSnap.tasks.find((t) => t.task_id === 't1');
  assert.equal(localTask?.status, 'FAILED', 'Failed worker must move local MCP task to FAILED');

  // Active local lease must NEVER be bypassed
  mutateCommStore('antigravity', { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }, (snap, markDirty) => {
    const t = snap.tasks.find((x) => x.task_id === 't1');
    if (t) {
      t.status = 'IN_PROGRESS';
      t.claim_expiry = new Date(Date.now() + 120_000).toISOString();
      markDirty('tasks');
    }
    return true;
  });
  await assert.rejects(
    () =>
      realAdapters.runWorker({
        userId: 'user-1',
        projectId: 'proj-ws-check',
        workspacePath: ws,
        workspaceApproved: true,
        attemptNumber: 2,
        task: { task_key: 't1', title: 'T1', instructions: 'I1' }
      }),
    { code: 'TASK_ACTIVE_LEASE_CONFLICT' }
  );

  console.log(JSON.stringify({ agyExe, supabaseTransitionRulesAndRecovery: 'PASS', trustedCreditDebits: creditDebits.length }));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
