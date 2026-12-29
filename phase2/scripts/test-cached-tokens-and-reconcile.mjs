import { reviewFixture } from './atomic-review-fixture.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

const tscBin = path.join(ROOT, 'phase2', 'node_modules', 'typescript', 'bin', 'tsc');
execFileSync(process.execPath, [tscBin], { cwd: path.join(ROOT, 'phase2'), stdio: 'pipe' });

const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');
const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
const { normalizeProviderTokenTelemetry, normalizeTelemetryForDebitRpc } = await import(
  '../dist/src/bridge/token-telemetry.js'
);

const EXT_ORIGIN = 'chrome-extension://bmndbpfdmeefbikdhmdgdmkimjmngjba';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cached-tok-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const storeDir = path.join(tempRoot, 'store');
const wsWorker = path.join(allowedRoot, 'agy-usage-ws');
const wsSavoria = path.join(allowedRoot, 'savoria-test');
const wsSchedFail = path.join(allowedRoot, 'sched-fail-ws');

for (const d of [storeDir, wsWorker, wsSavoria, wsSchedFail]) {
  fs.mkdirSync(d, { recursive: true });
}

function createStrictSqlMockDb(initialBalance = 10000) {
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
    lifetimeConsumed: 0,
    rpcCalls: []
  };
}

function createStrictSqlFetch(db) {
  return async function mockServer(url, init = {}) {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const reviewResponse = await reviewFixture(db, u, method, body, mockServer);
    if (reviewResponse) return reviewResponse;

    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: '80d7f60e-7397-4460-b532-aceaa211188f', email: 'u@example.com' }), {
        status: 200
      });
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
    // Enforce exact SQL checks from 20261205061500_phase4_trusted_credit_calculation.sql
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      db.rpcCalls.push(body);
      const vIn = Number(body.p_provider_input_tokens ?? 0);
      const vCached = Number(body.p_provider_cached_tokens ?? 0);
      const vOut = Number(body.p_provider_output_tokens ?? 0);
      if (vIn < 0 || vCached < 0 || vOut < 0 || !Number.isInteger(vIn) || !Number.isInteger(vCached) || !Number.isInteger(vOut)) {
        return new Response(JSON.stringify({ message: 'INVALID_USAGE_TELEMETRY' }), { status: 400 });
      }
      if (vCached > vIn) {
        return new Response(JSON.stringify({ message: 'INVALID_CACHED_TOKENS' }), { status: 400 });
      }
      const p = db.projects.get(body.p_project_id);
      if (!p || !['RUNNING', 'COMPLETED'].includes(p.status)) {
        return new Response(JSON.stringify({ message: 'PROJECT_NOT_ACTIVE_FOR_DEBIT' }), { status: 400 });
      }
      const key = String(body.p_idempotency_key || '').trim().toLowerCase();
      if (db.ledger.some((l) => String(l.idempotency_key).toLowerCase() === key)) {
        return new Response(
          JSON.stringify({ ok: true, idempotent_replay: true, balance: db.walletBalance }),
          { status: 200 }
        );
      }
      const stage = String(body.p_stage || '').toLowerCase();
      let charge = 0;
      if (stage === 'plan') charge = 500;
      else if (stage === 'work') {
        const m = key.match(/^debit:work:([^:]+):(\d+)$/);
        assert.ok(m, 'Canonical work debit key expected');
        const att = Number(m[2]);
        const hasRep = db.reports.some(
          (r) => r.project_id === body.p_project_id && r.task_id === body.p_task_id && Number(r.attempt_number) === att
        );
        if (!hasRep) {
          return new Response(JSON.stringify({ message: 'REPORT_EVIDENCE_REQUIRED' }), { status: 400 });
        }
        charge = 1500;
      } else if (stage === 'review') {
        const m = key.match(/^debit:rev:([^:]+):(\d+)$/);
        assert.ok(m, 'Canonical rev debit key expected');
        const att = Number(m[2]);
        const hasRev = db.reviews.some((rev) => {
          if (rev.project_id !== body.p_project_id || rev.task_id !== body.p_task_id) return false;
          const rep = db.reports.find((r) => r.id === rev.report_id);
          return rep && Number(rep.attempt_number) === att;
        });
        if (!hasRev) {
          return new Response(JSON.stringify({ message: 'REVIEW_EVIDENCE_REQUIRED' }), { status: 400 });
        }
        charge = 300;
      } else {
        return new Response(JSON.stringify({ message: 'INVALID_DEBIT_STAGE' }), { status: 400 });
      }

      if (db.walletBalance < charge) {
        return new Response(JSON.stringify({ message: 'INSUFFICIENT_DEVBRIDGE_CREDITS' }), { status: 400 });
      }
      db.walletBalance -= charge;
      db.lifetimeConsumed += charge;
      db.ledger.push({
        id: `led-${db.ledger.length + 1}`,
        user_id: p.owner_id,
        project_id: body.p_project_id,
        task_id: body.p_task_id,
        delta_tokens: -charge,
        input_tokens: vIn,
        cached_input_tokens: vCached,
        output_tokens: vOut,
        idempotency_key: key
      });
      return new Response(
        JSON.stringify({ ok: true, idempotent_replay: false, balance: db.walletBalance }),
        { status: 200 }
      );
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
      if (u.includes('status=eq.RUNNING') && p.status !== 'RUNNING') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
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
      const existing = db.reports.find(
        (r) => r.project_id === body.project_id && r.idempotency_key === body.idempotency_key
      );
      if (existing) return new Response(JSON.stringify([existing]), { status: 200 });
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
      rows = [...rows].sort((a, b) => Number(b.attempt_number ?? 0) - Number(a.attempt_number ?? 0));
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
      const row = { id: `evt-${db.events.length + 1}`, ...body };
      db.events.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    return new Response('[]', { status: 200 });
  };
}

try {
  // 1. Unit tests for Antigravity & Codex usage telemetry semantics + missing/inconsistent handling
  {
    // Antigravity Anthropic-style split counters where cache_read_tokens > input_tokens
    const agySplit = normalizeProviderTokenTelemetry(
      { input_tokens: 1500, cache_read_tokens: 45000, cache_creation_tokens: 500, output_tokens: 800 },
      'antigravity'
    );
    assert.equal(agySplit.status, 'ok');
    assert.equal(agySplit.inputTokens, 47000);
    assert.equal(agySplit.cachedTokens, 45000);
    assert.equal(agySplit.outputTokens, 800);
    assert.ok(agySplit.cachedTokens <= agySplit.inputTokens);

    // Antigravity with explicit total_tokens (avoids double-counting if already inclusive)
    const agyInclusive = normalizeProviderTokenTelemetry(
      { input_tokens: 50000, cache_read_tokens: 30000, output_tokens: 500, total_tokens: 50500 },
      'antigravity'
    );
    assert.equal(agyInclusive.status, 'ok');
    assert.equal(agyInclusive.inputTokens, 50000);
    assert.equal(agyInclusive.cachedTokens, 30000);
    assert.equal(agyInclusive.outputTokens, 500);

    // Codex native inclusive counters (verified against Savoria live ledger)
    const codexOk = normalizeProviderTokenTelemetry(
      {
        input_tokens: 105164,
        cached_input_tokens: 93440,
        cache_write_input_tokens: 0,
        output_tokens: 721,
        reasoning_output_tokens: 120
      },
      'codex'
    );
    assert.equal(codexOk.status, 'ok');
    assert.equal(codexOk.inputTokens, 105164);
    assert.equal(codexOk.cachedTokens, 93440);
    assert.equal(codexOk.outputTokens, 721);

    // Missing usage does NOT fabricate token counts
    const missing = normalizeProviderTokenTelemetry(null, 'antigravity');
    assert.equal(missing.status, 'missing');
    assert.equal(missing.inputTokens, 0);
    assert.equal(missing.cachedTokens, 0);
    assert.equal(missing.outputTokens, 0);

    // Inconsistent usage (negative or Codex cached > input) does NOT fabricate replacement tokens
    const neg = normalizeProviderTokenTelemetry({ input_tokens: -5, output_tokens: 10 }, 'codex');
    assert.equal(neg.status, 'inconsistent');
    assert.equal(neg.inputTokens, 0);
    const badCodex = normalizeProviderTokenTelemetry(
      { input_tokens: 100, cached_input_tokens: 500, output_tokens: 10 },
      'codex'
    );
    assert.equal(badCodex.status, 'inconsistent');
    assert.equal(badCodex.inputTokens, 0);

    // Final RPC guard blocks INVALID_CACHED_TOKENS & INVALID_USAGE_TELEMETRY
    const rpcGuard = normalizeTelemetryForDebitRpc({ inputTokens: 120, cachedTokens: 9000, outputTokens: 50 });
    assert.equal(rpcGuard.status, 'inconsistent');
    assert.equal(rpcGuard.inputTokens, 0);
    assert.equal(rpcGuard.cachedTokens, 0);
    assert.equal(rpcGuard.outputTokens, 0);
    console.log('✓ Test 1 passed: Antigravity & Codex telemetry normalization and missing/inconsistent handling');
  }

  // 2. Real Antigravity adapter + strict SQL RPC debit with cache_read_tokens >> input_tokens
  {
    const mockCli = path.join(tempRoot, 'mock-agy-cached.mjs');
    fs.writeFileSync(
      mockCli,
      `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const ws = args[args.indexOf('--add-dir') + 1];
fs.writeFileSync(path.join(ws, 'calc.js'), 'export const x = 1;\\n', 'utf8');
console.log(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({
    summary: 'Built calc.js with cached context',
    modifiedFiles: ['calc.js'],
    commandsExecuted: ['node -e "console.log(1)"'],
    testResults: '1 passed, 0 failed',
    passedTests: 1,
    failedTests: 0
  }),
  usage: { input_tokens: 1200, cache_read_tokens: 60000, output_tokens: 350 }
}));
`,
      'utf8'
    );

    const db = createStrictSqlMockDb(10000);
    const projId = '11111111-1111-4111-8111-111111111111';
    const taskId = '22222222-2222-4222-8222-222222222222';
    db.projects.set(projId, {
      id: projId,
      owner_id: '80d7f60e-7397-4460-b532-aceaa211188f',
      name: 'Telemetry Cache Check',
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 10,
      last_started_at: new Date().toISOString(),
      version: 1
    });
    db.tasks.push({
      id: taskId,
      task_key: taskId,
      project_id: projId,
      owner_id: '80d7f60e-7397-4460-b532-aceaa211188f',
      title: 'Cache telemetry worker test',
      status: 'READY',
      priority: 'HIGH',
      requires_review: true,
      attempt_number: 0,
      version: 1
    });

    const adapters = createRealEngineAdapters({
      storeDir,
      allowExplicitLegacyAntigravityRecovery: true,
      requirePreventiveIsolation: true,
      antigravityExecutable: process.execPath,
      antigravityArgsPrefix: [mockCli],
      workspaceGuard: { allowedRoots: [allowedRoot] }
    });
    adapters.assertAutomaticExecutionAllowed = async () => {};
    const orch = new EngineOrchestrator({
      fetchFn: createStrictSqlFetch(db),
      maxAiCallsPerCycle: 1
    });

    const c1 = await orch.runProjectCycle({
      userId: '80d7f60e-7397-4460-b532-aceaa211188f',
      accessToken: 'jwt-u',
      projectId: projId,
      workspacePath: wsWorker,
      workspaceApproved: true,
      adapters
    });
    assert.equal(c1.executedTasks, 1);
    assert.equal(db.ledger.length, 1);
    assert.equal(db.ledger[0].input_tokens, 61200, 'Total input normalized to input_tokens + cache_read_tokens');
    assert.equal(db.ledger[0].cached_input_tokens, 60000);
    assert.equal(db.ledger[0].output_tokens, 350);
    assert.equal(db.walletBalance, 10000 - 1500, 'Server stage charge preserved cleanly');
    console.log('✓ Test 2 passed: cache_read_tokens > input_tokens passes strict SQL RPC cleanly');
  }

  // 3. Savoria recovery from WAITING_FOR_REVIEW + reconciling missing worker debit + no duplicate charges
  {
    const db = createStrictSqlMockDb(10000);
    const savoriaId = '0a892752-882d-414e-ac96-a596f289b314';
    const taskId = '2397a169-5022-4e5d-aebb-73567dc0bc2b';
    const userId = '80d7f60e-7397-4460-b532-aceaa211188f';
    const planReqId = '8e8fbc75-31f1-4f4d-a6cf-7a63394ffbb1';

    db.projects.set(savoriaId, {
      id: savoriaId,
      owner_id: userId,
      name: 'Savoria Restaurant',
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 1217,
      last_started_at: new Date().toISOString(),
      version: 5
    });
    db.tasks.push({
      id: taskId,
      task_key: taskId,
      project_id: savoriaId,
      owner_id: userId,
      title: 'Implement Savoria restaurant website',
      status: 'WAITING_FOR_REVIEW',
      priority: 'HIGH',
      requires_review: true,
      attempt_number: 2,
      version: 6
    });
    db.reports.push({
      id: 'e89f4574-d401-4455-aad9-92a52c754b84',
      report_key: 'rep_a08373c2-e19c-4e73-9942-0fedb595aaa7',
      project_id: savoriaId,
      owner_id: userId,
      task_id: taskId,
      attempt_number: 2,
      implementation_summary: 'Verified Savoria files and fixed drawer CSS.',
      modified_files: ['public/styles.css', 'tests/savoria.test.js'],
      commands_executed: ['npm test'],
      test_results: 'node --test tests/*.test.js: 7 passed, 0 failed',
      passed_tests: 7,
      failed_tests: 0,
      completion_status: 'READY_FOR_REVIEW',
      idempotency_key: `rep:${taskId}:2:rep_a08373c2-e19c-4e73-9942-0fedb595aaa7`,
      submitted_at: new Date().toISOString()
    });
    db.ledger.push({
      id: 'led-plan-1',
      user_id: userId,
      project_id: savoriaId,
      task_id: null,
      delta_tokens: -500,
      input_tokens: 105164,
      cached_input_tokens: 93440,
      output_tokens: 721,
      idempotency_key: `debit:plan:${planReqId}`
    });

    let workerCalls = 0;
    let reviewCalls = 0;
    const orchRestarted = new EngineOrchestrator({
      fetchFn: createStrictSqlFetch(db)
    });

    const cycleRes = await orchRestarted.runProjectCycle({
      userId,
      accessToken: 'jwt-u',
      projectId: savoriaId,
      workspacePath: wsSavoria,
      workspaceApproved: true,
      adapters: {
        async runPlanner() { throw new Error('Should not re-plan'); },
        async runWorker() {
          workerCalls += 1;
          throw new Error('Must never rerun successful Savoria coding task!');
        },
        async runReviewer() {
          reviewCalls += 1;
          return {
            reviewKey: 'rev-savoria-2',
            reviewSummary: 'All 7 tests passed and files verified.',
            reviewDecision: 'ACCEPTED',
            creditsUsed: 300,
            providerInputTokens: 2000,
            providerCachedTokens: 1500,
            providerOutputTokens: 250
          };
        }
      }
    });

    assert.equal(workerCalls, 0, 'Must never rerun successful Antigravity coding task');
    assert.equal(reviewCalls, 1, 'Should review Savoria directly from WAITING_FOR_REVIEW');
    assert.equal(cycleRes.completedProject, true);
    assert.equal(db.projects.get(savoriaId).status, 'COMPLETED');
    assert.equal(db.tasks[0].status, 'COMPLETED');

    const workDebit = db.ledger.find((l) => l.idempotency_key === `debit:work:${taskId}:2`);
    const revDebit = db.ledger.find((l) => l.idempotency_key === `debit:rev:${taskId}:2`);
    assert.ok(workDebit, 'Missing worker debit must be reconciled from persisted report');
    assert.equal(workDebit.delta_tokens, -1500);
    assert.equal(workDebit.input_tokens, 0, 'Missing telemetry must stay 0 without fabrication');
    assert.ok(revDebit, 'Review debit recorded cleanly');
    assert.equal(revDebit.delta_tokens, -300);
    assert.equal(db.walletBalance, 10000 - (1500 + 300));
    assert.ok(db.events.some((e) => e.event_type === 'CREDIT_DEBIT_RECONCILED'));

    // Run a brand-new orchestrator instance against the same DB -> zero duplicate charges
    const orchRestarted2 = new EngineOrchestrator({ fetchFn: createStrictSqlFetch(db) });
    db.projects.get(savoriaId).status = 'COMPLETED';
    const ledgerCountBefore = db.ledger.length;
    await orchRestarted2.runProjectCycle({
      userId,
      accessToken: 'jwt-u',
      projectId: savoriaId,
      workspacePath: wsSavoria,
      workspaceApproved: true,
      adapters: {
        async runPlanner() { throw new Error('unused'); },
        async runWorker() { throw new Error('unused'); },
        async runReviewer() { throw new Error('unused'); }
      }
    });
    assert.equal(db.ledger.length, ledgerCountBefore, 'Zero duplicate debits allowed');
    console.log('✓ Test 3 passed: Savoria reconciled from WAITING_FOR_REVIEW, completed, with 0 duplicate charges');
  }

  // 4. READY task with unreviewed persisted report reconciles without rerunning coding worker
  {
    const db = createStrictSqlMockDb(8000);
    const projId = '33333333-3333-4333-8333-333333333333';
    const taskId = '44444444-4444-4444-8444-444444444444';
    const userId = '80d7f60e-7397-4460-b532-aceaa211188f';

    db.projects.set(projId, {
      id: projId,
      owner_id: userId,
      name: 'Ready Report Recovery',
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 50,
      last_started_at: new Date().toISOString(),
      version: 1
    });
    db.tasks.push({
      id: taskId,
      task_key: taskId,
      project_id: projId,
      owner_id: userId,
      title: 'Already coded task',
      status: 'READY',
      priority: 'HIGH',
      requires_review: true,
      attempt_number: 1,
      version: 2
    });
    db.reports.push({
      id: 'rep-persisted-1',
      report_key: 'rep_key_1',
      project_id: projId,
      owner_id: userId,
      task_id: taskId,
      attempt_number: 1,
      implementation_summary: 'Already implemented feature.',
      modified_files: ['app.js'],
      commands_executed: ['node test.js'],
      test_results: '1 passed, 0 failed',
      passed_tests: 1,
      failed_tests: 0,
      completion_status: 'READY_FOR_REVIEW',
      idempotency_key: `rep:${taskId}:1:rep_key_1`,
      submitted_at: new Date().toISOString()
    });

    let workerCalls = 0;
    const orch = new EngineOrchestrator({ fetchFn: createStrictSqlFetch(db) });
    const res = await orch.runProjectCycle({
      userId,
      accessToken: 'jwt-u',
      projectId: projId,
      workspacePath: wsSavoria,
      workspaceApproved: true,
      adapters: {
        async runPlanner() { throw new Error('unused'); },
        async runWorker() { workerCalls += 1; throw new Error('Must not rerun!'); },
        async runReviewer() {
          return {
            reviewKey: 'rev-1',
            reviewSummary: 'Accepted cleanly',
            reviewDecision: 'ACCEPTED',
            creditsUsed: 300,
            providerInputTokens: 400,
            providerCachedTokens: 100,
            providerOutputTokens: 50
          };
        }
      }
    });
    assert.equal(workerCalls, 0);
    assert.equal(res.completedProject, true);
    assert.equal(db.walletBalance, 8000 - (1500 + 300));
    console.log('✓ Test 4 passed: persisted report prevents worker rerun and reconciles debit cleanly');
  }

  // 5. Scheduler failure pauses database project status so project clock stops
  {
    const db = createStrictSqlMockDb(5000);
    const projId = '55555555-5555-4555-8555-555555555555';
    const taskId = '66666666-6666-4666-8666-666666666666';
    const userId = '80d7f60e-7397-4460-b532-aceaa211188f';

    db.projects.set(projId, {
      id: projId,
      owner_id: userId,
      name: 'Scheduler Crash Pause Check',
      status: 'RUNNING',
      target_duration_minutes: 30,
      elapsed_seconds: 100,
      last_started_at: new Date().toISOString(),
      version: 1
    });
    db.tasks.push({
      id: taskId,
      task_key: taskId,
      project_id: projId,
      owner_id: userId,
      title: 'Task that fails scheduler',
      status: 'READY',
      priority: 'MEDIUM',
      requires_review: true,
      attempt_number: 0,
      version: 1
    });

    const backendFetch = createStrictSqlFetch(db);
    const bridge = new CoreTestFixture({
      port: 0,
      allowedOrigins: [EXT_ORIGIN],
      workspaceGuard: { allowedRoots: [allowedRoot] },
      fetchFn: backendFetch,
      env: { ...process.env, DEVBRIDGE_STORE_DIR: path.join(tempRoot, 'sched-fail-store') },
      verifyProviderOverride: async (provider) => ({
        ok: true,
        provider,
        connected: true,
        status: 'Connected',
        version: `${provider} test-only 0.2.2`,
        error: ''
      }),
      autoOrchestrateDelayMs: 25,
      engineAdapters: {
        async runPlanner() { throw new Error('unused'); },
        async runWorker() {
          throw new Error('Simulated fatal scheduler failure during worker');
        },
        async runReviewer() { throw new Error('unused'); }
      }
    });
    const addr = await bridge.start();
    try {
      const chRes = await fetch(`${addr.url}/v1/pairing/challenge`, {
        method: 'POST',
        headers: {
          Origin: EXT_ORIGIN,
          Authorization: 'Bearer jwt-u',
          'Content-Type': 'application/json'
        },
        body: '{}'
      });
      assert.equal(chRes.status, 200);
      const ch = await chRes.json();
      const cfRes = await fetch(`${addr.url}/v1/pairing/verify`, {
        method: 'POST',
        headers: {
          Origin: EXT_ORIGIN,
          Authorization: 'Bearer jwt-u',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ challengeId: ch.challengeId, nonce: ch.nonce })
      });
      assert.equal(cfRes.status, 200);
      const cf = await cfRes.json();

      const signedHeaders = () => {
        const ts = String(Date.now());
        const nonce = crypto.randomBytes(12).toString('hex');
        return {
          Origin: EXT_ORIGIN,
          Authorization: 'Bearer jwt-u',
          'x-devbridge-pairing': cf.pairingToken,
          'x-devbridge-timestamp': ts,
          'x-devbridge-nonce': nonce,
          'Content-Type': 'application/json'
        };
      };

      const authRes = await fetch(`${addr.url}/v1/workspace/authorize`, {
        method: 'POST',
        headers: signedHeaders(),
        body: JSON.stringify({ projectId: projId, workspacePath: wsSchedFail, approvedByUser: true })
      });
      assert.equal(authRes.status, 200);
      await authRes.text();

      const trigRes = await fetch(`${addr.url}/v1/project/orchestrate`, {
        method: 'POST',
        headers: signedHeaders(),
        body: JSON.stringify({ projectId: projId })
      });
      await trigRes.text();
      assert.equal(trigRes.ok, false);

      assert.equal(db.projects.get(projId).status, 'PAUSED', 'DB project must pause when scheduler fails');
      assert.equal(db.projects.get(projId).last_started_at, null, 'DB project clock must stop on scheduler failure');
      console.log('✓ Test 5 passed: scheduler failure pauses database project status & stops project clock');
    } finally {
      await bridge.stop();
    }
  }

  console.log('ALL INVALID_CACHED_TOKENS & CREDIT RECONCILIATION TESTS PASSED.');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

