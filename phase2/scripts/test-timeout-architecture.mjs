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

const {
  allocateStageTimeBudget,
  computeElapsedSecondsGraceBuffer,
  computeRemainingProjectMs,
  isProjectBudgetExceeded
} = await import('../dist/src/bridge/elapsed-time.js');
const { EngineOrchestrator, WorkerPartialTimeoutError } = await import(
  '../dist/src/bridge/orchestrator.js'
);
const {
  CLI_PROVIDER_CAPABILITIES,
  buildAntigravityCliArgs,
  computeWorkerPrintTimeoutSeconds,
  createRealEngineAdapters
} = await import('../dist/src/bridge/real-engine-adapters.js');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-timeout-arch-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const storeDir = path.join(tempRoot, 'store');
const wsPartialResume = path.join(allowedRoot, 'partial-resume-ws');
const wsZeroAiRecover = path.join(allowedRoot, 'zero-ai-recover-ws');
const wsConvFallback = path.join(allowedRoot, 'conv-fallback-ws');
const wsHardFail = path.join(allowedRoot, 'hard-fail-ws');
const wsBudgetExpire = path.join(allowedRoot, 'budget-expire-ws');
const wsEarlyDone = path.join(allowedRoot, 'early-done-ws');

for (const d of [
  storeDir,
  wsPartialResume,
  wsZeroAiRecover,
  wsConvFallback,
  wsHardFail,
  wsBudgetExpire,
  wsEarlyDone
]) {
  fs.mkdirSync(d, { recursive: true });
}

function createMockDb(initialBalance = 100000) {
  return {
    projects: new Map(),
    plans: [],
    tasks: [],
    reports: [],
    reviews: [],
    planningRequests: [],
    events: [],
    ledger: [],
    walletBalance: initialBalance,
    lifetimeConsumed: 0
  };
}

function createBackendFetch(db) {
  return async function mockServer(url, init = {}) {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const reviewResponse = await reviewFixture(db, u, method, body, mockServer);
    if (reviewResponse) return reviewResponse;

    if (u.includes('/rest/v1/token_wallets')) {
      return new Response(
        JSON.stringify([{ balance: db.walletBalance, lifetime_consumed: db.lifetimeConsumed }]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      if (db.ledger.some((l) => l.idempotency_key === body.p_idempotency_key)) {
        return new Response(JSON.stringify({ ok: true, balance: db.walletBalance, idempotent_replay: true }), {
          status: 200
        });
      }
      const charge = Number(({plan:500,work:1500,review:300})[body.p_stage] || 0);
      if (db.walletBalance < charge) {
        return new Response(JSON.stringify({ message: 'INSUFFICIENT_DEVBRIDGE_CREDITS' }), { status: 400 });
      }
      db.walletBalance -= charge;
      db.lifetimeConsumed += charge;
      db.ledger.unshift({
        id: `led-${db.ledger.length + 1}`,
        project_id: body.p_project_id,
        task_id: body.p_task_id,
        delta_tokens: -charge,
        idempotency_key: body.p_idempotency_key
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
      return new Response(JSON.stringify([p]), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/planning_requests')) {
      const pidm = u.match(/project_id=eq\.([^&]+)/);
      return new Response(
        JSON.stringify(
          db.planningRequests.filter((r) => !pidm || r.project_id === decodeURIComponent(pidm[1]))
        ),
        { status: 200 }
      );
    }
    if (method === 'PATCH' && u.includes('/rest/v1/planning_requests')) {
      const idm = u.match(/[?&]id=eq\.([^&]+)/);
      const r = db.planningRequests.find((x) => x.id === decodeURIComponent(idm[1]));
      if (!r) return new Response(JSON.stringify([]), { status: 200 });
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
        created_at: new Date().toISOString(),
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
      return new Response(JSON.stringify(db.reviews), { status: 200 });
    }
    if (method === 'POST' && (u.includes('/rest/v1/communication_events') || u.includes('/rest/v1/project_events'))) {
      const row = { id: `evt-${db.events.length + 1}`, ...body };
      db.events.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    return new Response('[]', { status: 200 });
  };
}

try {
  const now = Date.now();

  // 1. Dynamic time budget calculation & stage allocation (no hardcoded 300s / 600s development limits)
  {
    const rem60 = computeRemainingProjectMs(
      { status: 'RUNNING', target_duration_minutes: 60, elapsed_seconds: 0, last_started_at: null },
      now
    );
    assert.equal(rem60, 3_600_000);

    const planBudget = allocateStageTimeBudget({
      project: { status: 'RUNNING', target_duration_minutes: 60, elapsed_seconds: 0, last_started_at: null },
      stage: 'plan',
      remainingTaskCount: 1,
      nowMs: now
    });
    const devBudget = allocateStageTimeBudget({
      project: { status: 'RUNNING', target_duration_minutes: 60, elapsed_seconds: 0, last_started_at: null },
      stage: 'develop',
      remainingTaskCount: 1,
      nowMs: now
    });
    const devBudgetShort = allocateStageTimeBudget({
      project: { status: 'RUNNING', target_duration_minutes: 15, elapsed_seconds: 600, last_started_at: null },
      stage: 'develop',
      remainingTaskCount: 2,
      nowMs: now
    });
    const aiRecommend = allocateStageTimeBudget({
      project: { status: 'RUNNING', target_duration_minutes: 0, elapsed_seconds: 500, last_started_at: null },
      stage: 'develop',
      remainingTaskCount: 1,
      nowMs: now
    });
    const expired = allocateStageTimeBudget({
      project: {
        status: 'RUNNING',
        target_duration_minutes: 10,
        elapsed_seconds: 590,
        last_started_at: new Date(now - 20_000).toISOString()
      },
      stage: 'develop',
      remainingTaskCount: 1,
      nowMs: now
    });
    const dividedCap = allocateStageTimeBudget({
      project: { status: 'RUNNING', target_duration_minutes: 60, elapsed_seconds: 0, last_started_at: null },
      stage: 'develop',
      remainingTaskCount: 1,
      cliMaxTurnTimeoutMs: 120_000,
      nowMs: now
    });

    assert.equal(planBudget.expired, false);
    assert.ok((planBudget.allocatedMs ?? 0) > 180_000, 'Planning scales with user duration');
    assert.ok((devBudget.allocatedMs ?? 0) > 2_000_000, '60m dev step scales well past 600s');
    assert.ok(
      (devBudgetShort.allocatedMs ?? 0) < 300_000 && (devBudgetShort.allocatedMs ?? 0) > 60_000,
      '15m with 10m elapsed allocates portion of remaining 5m across 2 tasks'
    );
    assert.equal(aiRecommend.remainingProjectMs, null);
    assert.equal(aiRecommend.allocatedMs, null);
    assert.equal(computeWorkerPrintTimeoutSeconds(null), 0);
    assert.equal(computeElapsedSecondsGraceBuffer(null), 0);
    assert.equal(expired.expired, true);
    assert.equal(expired.remainingProjectMs, 0);
    assert.equal(dividedCap.allocatedMs, 120_000);
    assert.equal(dividedCap.divideRecommended, true);
    assert.equal(isProjectBudgetExceeded({ target_duration_minutes: 0, elapsed_seconds: 99999 }), false);
    assert.equal(isProjectBudgetExceeded({ target_duration_minutes: 10, elapsed_seconds: 600 }), true);
    console.log('✓ Test 1 passed: dynamic user duration & stage time budget allocation');
  }

  // 2. Real CLI partial-output timeout recovery with mock Antigravity CLI process:
  //    - Attempt 1 hits exit code 3 DEADLINE_EXCEEDED after writing partial app file & returns conversation_id
  //    - Attempt 2 receives --conversation <id>, preserves partial file, completes app + test, passes review
  {
    const mockCliStatePath = path.join(tempRoot, 'mock-agy-state.json');
    const mockCliPath = path.join(tempRoot, 'mock-agy-cli.mjs');
    fs.writeFileSync(
      mockCliPath,
      `
import fs from 'node:fs';
import path from 'node:path';

const stateFile = ${JSON.stringify(mockCliStatePath)};
const args = process.argv.slice(2);
const idxWs = args.indexOf('--add-dir');
const ws = idxWs >= 0 ? args[idxWs + 1] : process.cwd();
const idxConv = args.indexOf('--conversation');
const convArg = idxConv >= 0 ? args[idxConv + 1] : null;
const idxPt = args.indexOf('--print-timeout');
const ptArg = idxPt >= 0 ? args[idxPt + 1] : null;
const idxPrompt = args.indexOf('-p');
const promptArg = idxPrompt >= 0 ? args[idxPrompt + 1] : '';

let state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { calls: [] };
state.calls.push({ ws, convArg, ptArg, promptSnippet: promptArg.slice(0, 300) });
fs.writeFileSync(stateFile, JSON.stringify(state));

const mode = path.basename(ws);
if (mode === 'partial-resume-ws') {
  const callCount = state.calls.filter((c) => path.basename(c.ws) === 'partial-resume-ws').length;
  if (callCount === 1) {
    fs.writeFileSync(path.join(ws, 'savoria-header.js'), 'export const brand = "Savoria";\\n', 'utf8');
    console.log(JSON.stringify({
      status: 'DEADLINE_EXCEEDED',
      conversation_id: 'conv_savoria_turn_1',
      response: 'Created savoria-header.js, need next turn for menu and tests',
      usage: { input_tokens: 1200, cache_read_tokens: 200, output_tokens: 450 }
    }));
    console.error('DEADLINE_EXCEEDED: print_timeout exceeded');
    process.exit(3);
  }
  // Turn 2: verify existing file preserved & conversation ID passed cleanly
  if (!fs.existsSync(path.join(ws, 'savoria-header.js'))) {
    console.error('Expected partial file savoria-header.js to be preserved!');
    process.exit(2);
  }
  fs.writeFileSync(
    path.join(ws, 'savoria.test.mjs'),
    'import assert from "node:assert/strict"; import { brand } from "./savoria-header.js"; assert.equal(brand, "Savoria"); console.log("1 passed, 0 failed");\\n',
    'utf8'
  );
  console.log(JSON.stringify({
    status: 'SUCCESS',
    conversation_id: 'conv_savoria_turn_1',
    response: JSON.stringify({
      summary: 'Preserved savoria-header.js and added verified Savoria tests',
      modifiedFiles: ['savoria-header.js', 'savoria.test.mjs'],
      commandsExecuted: ['node savoria.test.mjs'],
      testResults: '1 passed, 0 failed',
      passedTests: 1,
      failedTests: 0
    }),
    usage: { input_tokens: 800, cache_read_tokens: 400, output_tokens: 300 }
  }));
  process.exit(0);
}

if (mode === 'zero-ai-recover-ws') {
  // Timed out at exit code 3 AFTER already writing working code and passing test!
  fs.writeFileSync(path.join(ws, 'app.js'), 'export const add = (a, b) => a + b;\\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'app.test.mjs'),
    'import assert from "node:assert/strict"; import { add } from "./app.js"; assert.equal(add(2, 3), 5); console.log("1 passed, 0 failed");\\n',
    'utf8'
  );
  console.log(JSON.stringify({
    status: 'DEADLINE_EXCEEDED',
    conversation_id: 'conv_zero_ai',
    response: 'Finished writing tests right as deadline fired',
    usage: { input_tokens: 900, cache_read_tokens: 0, output_tokens: 500 }
  }));
  process.exit(3);
}

if (mode === 'conv-fallback-ws') {
  const callCount = state.calls.filter((c) => path.basename(c.ws) === 'conv-fallback-ws').length;
  if (callCount === 1 && convArg) {
    console.error('Error: conversation id not found in registry');
    process.exit(1);
  }
  fs.writeFileSync(path.join(ws, 'index.js'), 'export const ok = true;\\n', 'utf8');
  console.log(JSON.stringify({
    status: 'SUCCESS',
    response: JSON.stringify({
      summary: 'Recovered cleanly after conversation resume fallback',
      modifiedFiles: ['index.js'],
      commandsExecuted: ['node -e "console.log(1)"'],
      testResults: '1 passed, 0 failed',
      passedTests: 1,
      failedTests: 0
    }),
    usage: { input_tokens: 400, cache_read_tokens: 0, output_tokens: 150 }
  }));
  process.exit(0);
}

if (mode === 'hard-fail-ws') {
  console.error('SyntaxError: unrecoverable parse crash in prompt fixture');
  process.exit(1);
}
`,
      'utf8'
    );

    const adapters = createRealEngineAdapters({
      storeDir,
      allowExplicitLegacyAntigravityRecovery: true,
      antigravityExecutable: process.execPath,
      antigravityArgsPrefix: [mockCliPath],
      enableVerificationOnlyRecovery: false,
      workspaceGuard: { allowedRoots: [allowedRoot] }
    });

    // 2a: Partial timeout -> WorkerPartialTimeoutError with conversationId & changedFiles
    let partialErr = null;
    try {
      await adapters.runWorker({
        userId: 'user-a',
        projectId: 'proj-partial-1',
        task: { id: 't-p1', task_key: 'task_partial_1', title: 'Build Savoria header and tests' },
        workspacePath: wsPartialResume,
        attemptNumber: 1,
        workspaceApproved: true,
        stepTimeoutMs: 420_000
      });
    } catch (e) {
      partialErr = e;
    }
    assert.ok(partialErr instanceof WorkerPartialTimeoutError, 'Exit code 3 must raise WorkerPartialTimeoutError');
    assert.equal(partialErr.diagnostics.isDeadlineExceeded, true);
    assert.equal(partialErr.diagnostics.exitCode, 3);
    assert.equal(partialErr.diagnostics.conversationId, 'conv_savoria_turn_1');
    assert.equal(partialErr.diagnostics.conversationSupportedForResume, true);
    assert.ok(partialErr.diagnostics.changedFiles.includes('savoria-header.js'));
    assert.ok(fs.existsSync(path.join(wsPartialResume, 'savoria-header.js')));

    // 2b: Continuation turn passes --conversation conv_savoria_turn_1 and preserves savoria-header.js
    const turn2Res = await adapters.runWorker({
      userId: 'user-a',
      projectId: 'proj-partial-1',
      task: { id: 't-p1', task_key: 'task_partial_1', title: 'Build Savoria header and tests' },
      workspacePath: wsPartialResume,
      attemptNumber: 2,
      workspaceApproved: true,
      stepTimeoutMs: 420_000,
      conversationId: partialErr.diagnostics.conversationId,
      changedFilesHint: partialErr.diagnostics.changedFiles,
      partialSummaryHint: partialErr.diagnostics.partialSummary,
      divideRecommended: true
    });
    assert.equal(turn2Res.passedTests, 1);
    assert.equal(turn2Res.failedTests, 0);
    assert.equal(turn2Res.conversationId, 'conv_savoria_turn_1');

    const cliState = JSON.parse(fs.readFileSync(mockCliStatePath, 'utf8'));
    const partialCalls = cliState.calls.filter((c) => path.basename(c.ws) === 'partial-resume-ws');
    assert.equal(partialCalls.length, 2);
    assert.equal(partialCalls[0].ptArg, '405s', 'Grace buffer subtracted proportionally from 420s -> 405s');
    assert.equal(partialCalls[1].convArg, 'conv_savoria_turn_1', 'Attempt 2 resumes with captured conversation_id');
    assert.ok(partialCalls[1].promptSnippet.length > 0);

    // 2c: Timeout AFTER writing valid working code + passing tests -> recovers directly without extra AI turn!
    const zeroAiRes = await adapters.runWorker({
      userId: 'user-a',
      projectId: 'proj-zero-ai',
      task: { id: 't-z1', task_key: 'task_zero_1', title: 'Math helper' },
      workspacePath: wsZeroAiRecover,
      attemptNumber: 1,
      workspaceApproved: true,
      stepTimeoutMs: null
    });
    assert.equal(zeroAiRes.passedTests, 1);
    assert.equal(zeroAiRes.failedTests, 0);
    assert.ok(zeroAiRes.implementationSummary.includes('Recovered directly after turn deadline'));
    const zeroCalls = JSON.parse(fs.readFileSync(mockCliStatePath, 'utf8')).calls.filter(
      (c) => path.basename(c.ws) === 'zero-ai-recover-ws'
    );
    assert.equal(zeroCalls.length, 1);
    assert.equal(zeroCalls[0].ptArg, '0s', 'Null step timeout must pass --print-timeout 0s');

    // 2d: Fallback when CLI rejects conversationId -> cleanly retries once without --conversation
    const fallbackRes = await adapters.runWorker({
      userId: 'user-a',
      projectId: 'proj-fallback',
      task: { id: 't-fb', task_key: 'task_fb', title: 'Fallback check' },
      workspacePath: wsConvFallback,
      attemptNumber: 1,
      workspaceApproved: true,
      stepTimeoutMs: 120_000,
      conversationId: 'stale_conv_id'
    });
    assert.equal(fallbackRes.passedTests, 1);

    // 2e: Hard non-timeout coding crash (exit code 1) must NOT emit WorkerPartialTimeoutError
    await assert.rejects(
      () =>
        adapters.runWorker({
          userId: 'user-a',
          projectId: 'proj-hard-fail',
          task: { id: 't-hf', task_key: 'task_hf', title: 'Crash check' },
          workspacePath: wsHardFail,
          attemptNumber: 1,
          workspaceApproved: true,
          stepTimeoutMs: 120_000
        }),
      (err) => !(err instanceof WorkerPartialTimeoutError) && /exited with code 1/.test(String(err.message))
    );

    console.log('✓ Test 2 passed: CLI exit code 3 partial timeout capture, 0-AI recovery, conversation resume & fallback, hard fail distinction');
  }

  // 3. Full EngineOrchestrator tests:
  //    3a. Simulated partial timeout continuation inside orchestrator -> completes cleanly & early
  //    3b. Budget expiration -> pauses project safely (PAUSED / BUDGET_EXCEEDED), preserves files, no extra AI call
  //    3c. Savoria preservation + approval control enforcement + non-ephemeral codex resume disabled
  {
    assert.equal(CLI_PROVIDER_CAPABILITIES.codex.supportsConversationResumeWhenEphemeral, false);
    const db = createMockDb(50000);
    const nowIso = new Date().toISOString();
    db.projects.set('proj-orch-resume', {
      id: 'proj-orch-resume',
      owner_id: 'user-a',
      name: 'Savoria Menu App',
      description: 'Test dynamic continuation without fixed cap',
      requirements: ['Menu UI'],
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 10,
      last_started_at: nowIso,
      workspace_approved: true,
      workspace_path: wsPartialResume,
      version: 1
    });
    db.tasks.push({
      id: 'task-orch-1',
      task_key: 'task_orch_1',
      project_id: 'proj-orch-resume',
      owner_id: 'user-a',
      title: 'Generate Savoria site',
      instructions: 'Build and test Savoria site',
      status: 'READY',
      priority: 'HIGH',
      requires_review: true,
      attempt_number: 0,
      version: 1
    });

    const orchestrator = new EngineOrchestrator({
      supabaseUrl: 'https://mock.supabase.co',
      publishableKey: 'sb_publishable_mock',
      fetchFn: createBackendFetch(db),
      maxAiCallsPerCycle: 1,
      maxTimeoutContinuations: 3
    });

    let workerCalls = 0;
    const seenStepTimeouts = [];
    const seenConvIds = [];
    let reviewCalls = 0;
    const adapters = {
      async runPlanner() {
        throw new Error('Should not re-plan when READY task already exists');
      },
      async runWorker(ctx) {
        workerCalls += 1;
        seenStepTimeouts.push(ctx.stepTimeoutMs);
        seenConvIds.push(ctx.conversationId ?? null);
        if (workerCalls === 1) {
          fs.writeFileSync(path.join(wsPartialResume, 'menu.json'), '{"items":["Pasta"]}', 'utf8');
          throw new WorkerPartialTimeoutError('Turn hit deadline after creating menu.json', {
            isTimeout: true,
            isDeadlineExceeded: true,
            exitCode: 3,
            conversationId: 'conv_orch_1',
            conversationSupportedForResume: true,
            changedFiles: ['menu.json'],
            partialSummary: 'Wrote menu.json',
            partialStdoutBytes: 180,
            elapsedMs: 120000,
            inputTokens: 500,
            cachedTokens: 0,
            outputTokens: 200
          });
        }
        assert.equal(ctx.conversationId, 'conv_orch_1');
        assert.ok(ctx.changedFilesHint?.includes('menu.json'));
        assert.ok(fs.existsSync(path.join(wsPartialResume, 'menu.json')));
        return {
          reportKey: 'rep-orch-1',
          implementationSummary: 'Completed Savoria site after partial continuation',
          modifiedFiles: ['menu.json', 'savoria-header.js'],
          commandsExecuted: ['node savoria.test.mjs'],
          testResults: '2 passed, 0 failed',
          passedTests: 2,
          failedTests: 0,
          completionStatus: 'READY_FOR_REVIEW',
          providerInputTokens: 600,
          providerOutputTokens: 250
        };
      },
      async runReviewer(ctx) {
        reviewCalls += 1;
        seenStepTimeouts.push(ctx.stepTimeoutMs);
        return {
          reviewKey: 'rev-orch-1',
          reviewSummary: 'Accepted cleanly',
          reviewDecision: 'ACCEPTED',
          providerInputTokens: 200,
          providerOutputTokens: 80
        };
      }
    };

    // Cycle 1: executes attempt 1 -> catches WorkerPartialTimeoutError -> preserves menu.json -> sets READY for continuation
    const c1 = await orchestrator.runProjectCycle({
      userId: 'user-a',
      accessToken: 'jwt-a',
      projectId: 'proj-orch-resume',
      workspacePath: wsPartialResume,
      workspaceApproved: true,
      adapters
    });
    assert.equal(c1.partialTimeoutContinuations, 1);
    assert.equal(c1.hasMoreRunnableWork, true);
    assert.equal(db.projects.get('proj-orch-resume').status, 'RUNNING');
    assert.equal(db.tasks[0].status, 'READY');
    assert.ok(
      db.events.some((e) => e.event_type === 'WORKER_PARTIAL_TIMEOUT'),
      'WORKER_PARTIAL_TIMEOUT event should be recorded'
    );

    // Cycle 2: resumes with conv_orch_1 -> completes worker step -> WAITING_FOR_REVIEW
    const c2 = await orchestrator.runProjectCycle({
      userId: 'user-a',
      accessToken: 'jwt-a',
      projectId: 'proj-orch-resume',
      workspacePath: wsPartialResume,
      workspaceApproved: true,
      adapters
    });
    assert.equal(c2.executedTasks, 1);
    assert.equal(c2.hasMoreRunnableWork, true);

    // Cycle 3: runs Codex review -> accepts -> completes early!
    const c3 = await orchestrator.runProjectCycle({
      userId: 'user-a',
      accessToken: 'jwt-a',
      projectId: 'proj-orch-resume',
      workspacePath: wsPartialResume,
      workspaceApproved: true,
      adapters
    });
    assert.equal(c3.completedProject, true);
    assert.equal(db.projects.get('proj-orch-resume').status, 'COMPLETED');
    assert.equal(workerCalls, 2);
    assert.equal(reviewCalls, 1);
    assert.equal(seenConvIds[0], null);
    assert.equal(seenConvIds[1], 'conv_orch_1');
    assert.ok((seenStepTimeouts[0] ?? 0) > 600_000, '30m project development step not capped at 300s/600s');

    // 3b. Budget expiration test -> pauses safely (PAUSED, BUDGET_EXCEEDED) & skips further AI calls
    fs.writeFileSync(path.join(wsBudgetExpire, 'partial-draft.html'), '<h1>Savoria</h1>', 'utf8');
    db.projects.set('proj-expired', {
      id: 'proj-expired',
      owner_id: 'user-a',
      name: 'Savoria Budget Check',
      description: 'Should pause when user time expires',
      requirements: ['Site'],
      status: 'RUNNING',
      target_duration_minutes: 10,
      elapsed_seconds: 605,
      last_started_at: new Date().toISOString(),
      workspace_approved: true,
      workspace_path: wsBudgetExpire,
      version: 1
    });
    db.tasks.push({
      id: 'task-exp-1',
      task_key: 'task_exp_1',
      project_id: 'proj-expired',
      title: 'Work task',
      instructions: 'Do work',
      status: 'READY',
      priority: 'MEDIUM',
      requires_review: true,
      attempt_number: 0,
      version: 1
    });

    let aiCalledAfterExpiry = 0;
    const expCycle = await orchestrator.runProjectCycle({
      userId: 'user-a',
      accessToken: 'jwt-a',
      projectId: 'proj-expired',
      workspacePath: wsBudgetExpire,
      workspaceApproved: true,
      adapters: {
        async runPlanner() {
          aiCalledAfterExpiry += 1;
          throw new Error('Should not call planner after expiry');
        },
        async runWorker() {
          aiCalledAfterExpiry += 1;
          throw new Error('Should not call worker after expiry');
        },
        async runReviewer() {
          aiCalledAfterExpiry += 1;
          throw new Error('Should not call reviewer after expiry');
        }
      }
    });
    assert.equal(aiCalledAfterExpiry, 0, 'Must never spawn AI call once user budget expires');
    assert.equal(expCycle.pausedReason, 'BUDGET_EXCEEDED');
    assert.equal(expCycle.hasMoreRunnableWork, false);
    assert.equal(db.projects.get('proj-expired').status, 'PAUSED');
    assert.equal(db.projects.get('proj-expired').last_started_at, null, 'Project clock stops on pause');
    assert.ok(fs.existsSync(path.join(wsBudgetExpire, 'partial-draft.html')), 'Existing workspace files preserved');

    // 3c. Explicit workspace approval enforcement remains intact
    await assert.rejects(
      () =>
        createRealEngineAdapters({
          storeDir,
          workspaceGuard: { allowedRoots: [allowedRoot] }
        }).runWorker({
          userId: 'user-a',
          projectId: 'proj-unapproved',
          task: { id: 't-u', task_key: 't_u', title: 'Blocked' },
          workspacePath: wsEarlyDone,
          attemptNumber: 1,
          workspaceApproved: false
        }),
      (err) => err?.code === 'WORKSPACE_APPROVAL_REQUIRED'
    );

    console.log('✓ Test 3 passed: orchestrator partial continuation, early completion, safe budget-expiry pause, & security preserved');
  }

  console.log('ALL TIMEOUT ARCHITECTURE REGRESSION TESTS PASSED.');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
