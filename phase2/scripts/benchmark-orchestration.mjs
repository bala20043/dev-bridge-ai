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
const {
  buildAntigravityWorkerPrompt,
  buildCompactWorkspaceManifest,
  createRealEngineAdapters
} = await import('../dist/src/bridge/real-engine-adapters.js');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-bench-'));
const wsBench = path.join(tempRoot, 'bench-ws');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(wsBench, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

const SIMULATED_WORKER_LATENCY_MS = 120;
const SIMULATED_REVIEW_LATENCY_MS = 60;
const SIMULATED_PLAN_LATENCY_MS = 40;

function createBenchDb(projectId) {
  return {
    project: {
      id: projectId,
      owner_id: 'bench-user',
      name: `Bench ${projectId}`,
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 0,
      last_started_at: new Date().toISOString(),
      version: 1
    },
    plans: [],
    tasks: [],
    reports: [],
    reviews: [],
    planningRequests: [
      {
        id: `preq-${projectId}`,
        project_id: projectId,
        owner_id: 'bench-user',
        status: 'PENDING',
        goal_summary: 'Modular calculator with engine, UI, styling, and integration tests'
      }
    ],
    events: [],
    walletBalance: 100000
  };
}

function makeBenchFetch(db) {
  return async function mockServer(url, init = {}) {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const reviewResponse = await reviewFixture(db, u, method, body, mockServer);
    if (reviewResponse) return reviewResponse;

    if (u.includes('/rest/v1/token_wallets')) {
      return new Response(JSON.stringify([{ balance: db.walletBalance }]), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      const charge = body.p_stage === 'plan' ? 500 : body.p_stage === 'work' ? 1500 : 300;
      db.walletBalance -= charge;
      return new Response(JSON.stringify({ ok: true, balance: db.walletBalance }), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
      Object.assign(db.project, body);
      db.project.version += 1;
      db.project.last_started_at = db.project.status === 'RUNNING' ? new Date().toISOString() : null;
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/planning_requests')) {
      return new Response(JSON.stringify(db.planningRequests), { status: 200 });
    }
    if (method === 'PATCH' && u.includes('/rest/v1/planning_requests')) {
      Object.assign(db.planningRequests[0], body);
      return new Response(JSON.stringify([db.planningRequests[0]]), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/plans')) {
      const row = { id: 'plan-1', ...body };
      db.plans.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'POST' && u.includes('/rest/v1/tasks')) {
      const row = {
        id: `t-${db.tasks.length + 1}`,
        attempt_number: 0,
        version: 1,
        created_at: new Date(Date.now() + db.tasks.length).toISOString(),
        ...body
      };
      db.tasks.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/tasks')) {
      return new Response(JSON.stringify(db.tasks), { status: 200 });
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
      const tidm = u.match(/task_id=eq\.([^&]+)/);
      return new Response(
        JSON.stringify(tidm ? db.reports.filter((r) => r.task_id === decodeURIComponent(tidm[1])) : db.reports),
        { status: 200 }
      );
    }
    if (method === 'POST' && u.includes('/rest/v1/reviews')) {
      const row = { id: `rev-${db.reviews.length + 1}`, ...body };
      db.reviews.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (method === 'GET' && u.includes('/rest/v1/reviews')) {
      return new Response(JSON.stringify(db.reviews), { status: 200 });
    }
    if (method === 'POST' && u.includes('/rest/v1/communication_events')) {
      const ev = { id: `ev-${db.events.length + 1}`, ...body };
      db.events.push(ev);
      return new Response(JSON.stringify([ev]), { status: 201 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };
}

const benchAdapters = {
  async runPlanner({ goalSummary }) {
    await new Promise((r) => setTimeout(r, SIMULATED_PLAN_LATENCY_MS));
    return {
      planKey: 'PLAN-BENCH',
      title: 'Calculator Plan',
      summary: goalSummary,
      tasks: [
        { taskKey: 'T1', title: 'Math Engine', instructions: 'Build engine.js', targetFiles: ['engine.js'] },
        { taskKey: 'T2', title: 'UI Markup', instructions: 'Build index.html', targetFiles: ['index.html'] },
        { taskKey: 'T3', title: 'Styling', instructions: 'Build styles.css', targetFiles: ['styles.css'] },
        {
          taskKey: 'T4',
          title: 'Integration Suite',
          instructions: 'Test all modules',
          dependsOn: ['T1', 'T2', 'T3'],
          targetFiles: ['app.test.js']
        }
      ],
      creditsUsed: 500,
      providerInputTokens: 400,
      providerOutputTokens: 120
    };
  },
  async runWorker({ task, attemptNumber }) {
    await new Promise((r) => setTimeout(r, SIMULATED_WORKER_LATENCY_MS));
    return {
      reportKey: `REP-${task.task_key}-${attemptNumber}`,
      implementationSummary: `Built ${task.title}`,
      modifiedFiles: ['engine.js'],
      commandsExecuted: ['node --test'],
      testResults: '4 passed, 0 failed',
      passedTests: 4,
      failedTests: 0,
      completionStatus: 'READY_FOR_REVIEW',
      creditsUsed: 1500,
      providerInputTokens: 800,
      providerOutputTokens: 200
    };
  },
  async runReviewer({ task }) {
    await new Promise((r) => setTimeout(r, SIMULATED_REVIEW_LATENCY_MS));
    return {
      reviewKey: `REV-${task.task_key}`,
      reviewSummary: 'Accepted',
      reviewDecision: 'ACCEPTED',
      creditsUsed: 300,
      providerInputTokens: 250,
      providerOutputTokens: 60
    };
  }
};

try {
  // 1. Sequential baseline (maxParallelWorkers=1)
  const seqDb = createBenchDb('bench-seq');
  const seqOrch = new EngineOrchestrator({
    fetchFn: makeBenchFetch(seqDb),
    maxParallelWorkers: 1,
    maxAiCallsPerCycle: 20,
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
  });
  const tSeq0 = performance.now();
  const seqRes = await seqOrch.runProjectCycle({
    userId: 'bench-user',
    accessToken: 'tok-bench',
    projectId: 'bench-seq',
    workspacePath: wsBench,
    workspaceApproved: true,
    maxIterations: 12,
    adapters: benchAdapters
  });
  const seqDurationMs = Number((performance.now() - tSeq0).toFixed(2));
  assert.equal(seqRes.completedProject, true);

  // 2. Parallel dependency-aware orchestration (maxParallelWorkers=3)
  const parDb = createBenchDb('bench-par');
  const parOrch = new EngineOrchestrator({
    fetchFn: makeBenchFetch(parDb),
    maxParallelWorkers: 3,
    maxAiCallsPerCycle: 20,
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
  });
  const tPar0 = performance.now();
  const parRes = await parOrch.runProjectCycle({
    userId: 'bench-user',
    accessToken: 'tok-bench',
    projectId: 'bench-par',
    workspacePath: wsBench,
    workspaceApproved: true,
    maxIterations: 12,
    adapters: benchAdapters
  });
  const parDurationMs = Number((performance.now() - tPar0).toFixed(2));
  assert.equal(parRes.completedProject, true);
  assert.ok(parDurationMs < seqDurationMs, 'Parallel DAG execution must be faster than sequential baseline');

  // 3. Full Retry vs Verification-Only Recovery benchmark
  fs.writeFileSync(path.join(wsBench, 'engine.js'), 'export const sub = (a, b) => a - b;\n', 'utf8');
  fs.writeFileSync(
    path.join(wsBench, 'engine.test.js'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { sub } from './engine.js'; test('sub', () => assert.equal(sub(5,2), 3));\n",
    'utf8'
  );
  const recoveryAdapters = createRealEngineAdapters({
    storeDir,
    antigravityExecutable: path.join(tempRoot, 'no-spawn.exe'),
    workspaceGuard: { allowedRoots: [tempRoot] }
  });
  const tVer0 = performance.now();
  const verOut = await recoveryAdapters.runWorker({
    userId: 'bench-user',
    projectId: 'bench-ver',
    task: { id: 'tv-1', task_key: 'tv_1', title: 'Verify engine', instructions: 'Verify' },
    workspacePath: wsBench,
    attemptNumber: 2,
    workspaceApproved: true
  });
  const verifyRecoveryMs = Number((performance.now() - tVer0).toFixed(2));
  assert.equal(verOut.creditsUsed, 0);

  // 4. Prompt compaction vs raw source-dumping baseline
  const manifest = buildCompactWorkspaceManifest(wsBench);
  const compactPrompt = buildAntigravityWorkerPrompt({
    title: 'Implement calculator tests',
    instructions: 'Verify engine.js operations',
    workspacePath: wsBench,
    attemptNumber: 2,
    existingFiles: ['engine.js', 'engine.test.js'],
    compactManifest: manifest,
    requestedCorrections: ['Check sub() edge case']
  });
  const simulatedRawDumpPrompt =
    compactPrompt +
    ' FileContents: ' +
    fs.readFileSync(path.join(wsBench, 'engine.js'), 'utf8').repeat(12);

  const speedupPct = Number((((seqDurationMs - parDurationMs) / seqDurationMs) * 100).toFixed(1));
  const promptReductionPct = Number(
    (((simulatedRawDumpPrompt.length - compactPrompt.length) / simulatedRawDumpPrompt.length) * 100).toFixed(1)
  );

  console.log(
    JSON.stringify(
      {
        benchmark: 'PASS',
        simulatedStepLatenciesMs: {
          plan: SIMULATED_PLAN_LATENCY_MS,
          worker: SIMULATED_WORKER_LATENCY_MS,
          review: SIMULATED_REVIEW_LATENCY_MS
        },
        sequentialPipelineMs: seqDurationMs,
        parallelDagPipelineMs: parDurationMs,
        parallelSpeedupPct: speedupPct,
        parallelBatches: parRes.parallelBatches,
        verificationOnlyRecoveryMs: verifyRecoveryMs,
        verificationOnlyCreditsSaved: 1500,
        compactPromptChars: compactPrompt.length,
        verboseBaselineChars: simulatedRawDumpPrompt.length,
        promptContextReductionPct: promptReductionPct,
        deliveryReportGenerated: Boolean(parRes.deliveryReport)
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

