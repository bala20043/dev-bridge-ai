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
const { resolveAntigravityExecutable } = await import('../dist/src/bridge/real-engine-adapters.js');

// 1. Verify Antigravity CLI executable is resolved (not Codex)
const agyExe = resolveAntigravityExecutable();
assert.ok(agyExe.toLowerCase().includes('agy'), `Expected agy executable, got ${agyExe}`);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-agy-rec-'));
const ws = path.join(tempRoot, 'ws');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

try {
  const db = {
    project: {
      id: 'proj-stuck-1',
      owner_id: 'user-1',
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 100,
      last_started_at: new Date().toISOString()
    },
    tasks: [
      {
        id: 'task-stuck-1',
        task_key: 'task_key_stuck_1',
        project_id: 'proj-stuck-1',
        owner_id: 'user-1',
        title: 'Build Calculator',
        instructions: 'Implement calculator',
        status: 'TESTING',
        attempt_number: 1,
        claim_owner: 'antigravity',
        claim_session_id: 'orch-old',
        claim_expiry: new Date(Date.now() - 60_000).toISOString(),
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
      return new Response(JSON.stringify([{ balance: 50000 }]), { status: 200 });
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
      Object.assign(t, body);
      t.version += 1;
      return new Response(JSON.stringify([t]), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/reports')) {
      const row = { id: 'rep-1', submitted_at: new Date().toISOString(), ...body };
      db.reports.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/reports')) {
      return new Response(JSON.stringify(db.reports), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/reviews')) {
      const row = { id: 'rev-1', ...body };
      db.reviews.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const orchestrator = new EngineOrchestrator({
    fetchFn,
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
  });

  // 2. Worker failure must NOT leave task stuck in TESTING; must revert to READY and throw WORKER_FAILED
  await assert.rejects(
    () =>
      orchestrator.runProjectCycle({
        userId: 'user-1',
        accessToken: 'tok-1',
        projectId: 'proj-stuck-1',
        workspacePath: ws,
        adapters: {
          async runPlanner() { throw new Error('unused'); },
          async runWorker() { throw new Error('Simulated worker failure'); },
          async runReviewer() { throw new Error('unused'); }
        }
      }),
    { code: 'WORKER_FAILED' }
  );
  assert.equal(db.tasks[0].status, 'READY', 'Failed worker must revert task to READY');
  assert.equal(db.tasks[0].claim_owner, null, 'Failed worker must release claim_owner');

  // 3. Re-put task in stuck TESTING state and verify recovery -> worker -> review -> COMPLETED
  db.tasks[0].status = 'TESTING';
  db.tasks[0].attempt_number = 1;
  db.tasks[0].claim_owner = 'antigravity';
  db.tasks[0].claim_expiry = new Date(Date.now() - 60_000).toISOString();

  const res = await orchestrator.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-1',
    projectId: 'proj-stuck-1',
    workspacePath: ws,
    adapters: {
      async runPlanner() { throw new Error('unused'); },
      async runWorker({ attemptNumber }) {
        return {
          reportKey: `REP-${attemptNumber}`,
          implementationSummary: 'Built by Antigravity AI',
          passedTests: 4,
          failedTests: 0,
          completionStatus: 'READY_FOR_REVIEW',
          creditsUsed: 150
        };
      },
      async runReviewer() {
        return {
          reviewKey: 'REV-1',
          reviewSummary: 'Accepted',
          reviewDecision: 'ACCEPTED',
          creditsUsed: 100
        };
      }
    }
  });

  assert.equal(res.ok, true);
  assert.equal(res.recoveredTasks, 1);
  assert.equal(res.executedTasks, 1);
  assert.equal(res.reviewedTasks, 1);
  assert.equal(res.completedProject, true);
  assert.equal(db.tasks[0].status, 'COMPLETED');
  assert.equal(db.project.status, 'COMPLETED');

  console.log(JSON.stringify({ agyExe, workerRecoveryAndAgyResolution: 'PASS' }));
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

