import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

execFileSync('npm', ['run', 'build'], { cwd: path.join(ROOT, 'phase2'), shell: true, stdio: 'pipe' });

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

// 1. Verify Antigravity CLI executable is resolved (not Codex) and no --dangerously-skip-permissions in source
const agyExe = resolveAntigravityExecutable();
assert.ok(agyExe.toLowerCase().includes('agy'), `Expected agy executable, got ${agyExe}`);
const adaptersSrc = fs.readFileSync(
  path.join(ROOT, 'phase2', 'src', 'bridge', 'real-engine-adapters.ts'),
  'utf8'
);
assert.equal(
  adaptersSrc.includes('--dangerously-skip-permissions'),
  false,
  'Must never pass --dangerously-skip-permissions'
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-agy-rec-'));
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

  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

    if (u.includes('/rest/v1/token_wallets')) {
      return new Response(JSON.stringify([{ balance: db.walletBalance }]), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      db.walletBalance -= Number(body.p_credits || 0);
      creditDebits.push(body);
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

  // 3. Expired TESTING lease recovers legally (TESTING -> BLOCKED -> READY) without decrementing attempt_number
  db.tasks[0].claim_expiry = new Date(Date.now() - 60_000).toISOString();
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
  assert.equal(db.tasks[0].status, 'READY', 'Failed worker must transition IN_PROGRESS -> FAILED -> READY');
  assert.equal(db.tasks[0].attempt_number, 2, 'attempt_number must NEVER be decremented');
  assert.equal(db.tasks[0].claim_owner, null);
  assert.deepEqual(transitionLog, [
    'TESTING->BLOCKED',
    'BLOCKED->READY',
    'READY->CLAIMED',
    'CLAIMED->IN_PROGRESS',
    'IN_PROGRESS->FAILED',
    'FAILED->READY'
  ]);

  // 4. Resume from READY -> full completion + trusted RPC credit accounting
  transitionLog.length = 0;
  const res = await orchestrator.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-1',
    projectId: 'proj-stuck-1',
    workspacePath: ws,
    workspaceApproved: true,
    adapters: {
      async runPlanner() { throw new Error('unused'); },
      async runWorker({ attemptNumber }) {
        assert.equal(attemptNumber, 3);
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
  assert.equal(res.executedTasks, 1);
  assert.equal(res.reviewedTasks, 1);
  assert.equal(res.completedProject, true);
  assert.equal(db.tasks[0].status, 'COMPLETED');
  assert.equal(db.project.status, 'COMPLETED');
  assert.equal(creditDebits.length, 2, 'Both worker and reviewer debits must call trusted RPC');
  assert.equal(db.walletBalance, 50000 - 250);
  assert.deepEqual(transitionLog, [
    'READY->CLAIMED',
    'CLAIMED->IN_PROGRESS',
    'IN_PROGRESS->TESTING',
    'TESTING->WAITING_FOR_REVIEW',
    'WAITING_FOR_REVIEW->COMPLETED'
  ]);

  // 5. Real adapter enforces workspaceApproved !== false
  const realAdapters = createRealEngineAdapters({ storeDir, workspaceGuard: { allowedRoots: [tempRoot] } });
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

  console.log(JSON.stringify({ agyExe, supabaseTransitionRulesAndRecovery: 'PASS', trustedCreditDebits: creditDebits.length }));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
