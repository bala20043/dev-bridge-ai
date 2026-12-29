import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_ORCH = path.resolve(__dirname, '..', 'dist', 'src', 'bridge', 'orchestrator.js');
const DIST_DEBIT = path.resolve(__dirname, '..', 'dist', 'src', 'bridge', 'debit-validation.js');
const DIST_STORE = path.resolve(__dirname, '..', 'dist', 'src', 'bridge', 'review-transaction-store.js');

const { EngineOrchestrator, REVIEW_COMMIT_MESSAGES } = await import(`file:///${DIST_ORCH.replace(/\\/g, '/')}`);
const { parseStrictCanonicalSignedInt, validateLedgerDebitEntry } = await import(`file:///${DIST_DEBIT.replace(/\\/g, '/')}`);
const { DurableReviewTransactionStore, ReviewTransactionStoreError } = await import(`file:///${DIST_STORE.replace(/\\/g, '/')}`);

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '99999999-9999-4999-8999-999999999999';
const PROJ_1 = '22222222-2222-4222-8222-222222222222';
const PROJ_2 = '88888888-8888-4888-8888-888888888888';
const TASK_1 = '33333333-3333-4333-8333-333333333333';
const REP_1 = '44444444-4444-4444-8444-444444444444';

function makeTempStoreDir(prefix = 'devbridge-stab-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFixtures(overrides = {}) {
  return {
    project: {
      id: PROJ_1,
      owner_id: USER_1,
      status: 'RUNNING',
      brief_revision: 1,
      brief_hash: HASH_A,
      brief_spec: { revision: 1, hash: HASH_A },
      ...overrides.project
    },
    task: {
      id: TASK_1,
      project_id: PROJ_1,
      owner_id: USER_1,
      title: 'Foundation',
      status: 'WAITING_FOR_REVIEW',
      version: 1,
      attempt_number: 1,
      brief_revision: 1,
      requirement_ids: ['REQ-1'],
      ...overrides.task
    },
    report: {
      id: REP_1,
      task_id: TASK_1,
      project_id: PROJ_1,
      owner_id: USER_1,
      attempt_number: 1,
      completion_status: 'READY_FOR_REVIEW',
      source_fingerprint: 'fp-123',
      brief_revision: 1,
      brief_hash: HASH_A,
      evidence: {
        briefRevision: 1,
        briefHash: HASH_A,
        requirementChecks: [
          {
            requirementId: 'REQ-1',
            taskId: TASK_1,
            attemptNumber: 1,
            briefRevision: 1,
            briefHash: HASH_A,
            status: 'PASS'
          }
        ]
      },
      ...overrides.report
    }
  };
}

function makeOrch(storeDir, fetchFn) {
  return new EngineOrchestrator({
    supabaseUrl: 'https://mock.supabase.test',
    publishableKey: 'sb_publishable_test_key',
    fetchFn,
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
  });
}

async function runReview(orch, fx, runReviewer) {
  return await orch.reviewSingleTask({
    userId: fx.project.owner_id,
    accessToken: 'tok-test',
    projectId: fx.project.id,
    project: fx.project,
    workspacePath: os.tmpdir(),
    task: fx.task,
    stepTimeoutMs: 5000,
    remainingProjectMs: 60000,
    adapters: { runReviewer },
    debitCreditsFn: async () => {
      throw new Error('Must never call independent debitCreditsFn during atomic review');
    },
    emitProgress: () => {}
  });
}

function okReviewer(callsRef) {
  return async () => {
    callsRef.n += 1;
    return {
      reviewKey: 'REV-1',
      reviewDecision: 'ACCEPTED',
      reviewSummary: 'Verified',
      requestedCorrections: [],
      creditsUsed: 300,
      providerInputTokens: 10,
      providerCachedTokens: 0,
      providerOutputTokens: 5
    };
  };
}

function validLedgerRow(overrides = {}) {
  return {
    id: 'led-1',
    user_id: USER_1,
    project_id: PROJ_1,
    task_id: TASK_1,
    idempotency_key: `debit:rev:${TASK_1}:1`,
    source: 'codex_exec',
    delta_tokens: -300,
    ...overrides
  };
}

// =====================================================================
// PROBLEM 1: DURABLE PENDING RECONCILIATION ACROSS RESTARTS & PROCESSES
// =====================================================================

test('P1.A-C: Lost reply with unavailable DB persists across brand-new orchestrator instance; reviewer runs ONCE', async () => {
  const storeDir = makeTempStoreDir();
  try {
    const fx = makeFixtures();
    const calls = { n: 0 };
    let rpcCalls = 0;

    // Instance 1: RPC reply is lost AND read-only DB check is temporarily unavailable (503)
    const orch1 = makeOrch(storeDir, async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
        rpcCalls += 1;
        throw new Error('connection reset after send');
      }
      if (u.pathname.endsWith('/reviews') && u.searchParams.has('idempotency_key')) {
        return new Response('unavailable', { status: 503 });
      }
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      return Response.json([]);
    });

    const out1 = await runReview(orch1, fx, okReviewer(calls));
    assert.equal(out1.reviewCommitState, 'COMMIT_OUTCOME_UNKNOWN');
    assert.equal(out1.pendingReconciliation, true);
    assert.equal(calls.n, 1);
    assert.equal(rpcCalls, 1);
    assert.equal(orch1.getPendingReviewReconciliations(PROJ_1, USER_1).length, 1);

    // Instance 2: Completely new orchestrator instance (simulated restart)
    const orch2 = makeOrch(storeDir, async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
        rpcCalls += 1;
        throw new Error('MUST NOT resubmit commit_task_review_tx');
      }
      if (u.pathname.endsWith('/reviews') && u.searchParams.has('idempotency_key')) {
        return new Response('still unavailable', { status: 503 });
      }
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      return Response.json([]);
    });

    // Pending record MUST survive restart
    assert.equal(orch2.getPendingReviewReconciliations(PROJ_1, USER_1).length, 1);
    const out2 = await runReview(orch2, fx, okReviewer(calls));
    assert.equal(out2.reviewCommitState, 'COMMIT_OUTCOME_UNKNOWN');
    assert.equal(calls.n, 1, 'Reviewer MUST remain exactly 1 across restart');
    assert.equal(rpcCalls, 1, 'Duplicate RPC submissions MUST remain 0');

    // Instance 3: DB recovers and confirms exact committed review + exact -300 debit + updated task
    const orch3 = makeOrch(storeDir, async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
        rpcCalls += 1;
        throw new Error('MUST NOT resubmit commit_task_review_tx');
      }
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([{ ...fx.task, status: 'COMPLETED', version: 2 }]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      if (u.pathname.endsWith('/reviews')) {
        return Response.json([{
          id: 'rev-committed-1',
          owner_id: USER_1,
          project_id: PROJ_1,
          task_id: TASK_1,
          report_id: REP_1,
          idempotency_key: `rev:${TASK_1}:1:REV-1`,
          review_decision: 'ACCEPTED'
        }]);
      }
      if (u.pathname.endsWith('/token_ledger')) {
        return Response.json([validLedgerRow()]);
      }
      return Response.json([]);
    });

    const out3 = await runReview(orch3, fx, okReviewer(calls));
    assert.equal(out3.reviewCommitState, 'COMMIT_RECONCILED');
    assert.equal(out3.blocked, false);
    assert.equal(out3.pendingReconciliation, false);
    assert.equal(calls.n, 1);
    assert.equal(rpcCalls, 1);
    assert.equal(orch3.getPendingReviewReconciliations(PROJ_1, USER_1).length, 0);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1.D: Actual separate-process restart loads durable pending record and prevents duplicate reviewer call', () => {
  const storeDir = makeTempStoreDir();
  try {
    const store = new DurableReviewTransactionStore({ DEVBRIDGE_STORE_DIR: storeDir });
    store.upsert({
      schemaVersion: 1,
      ownerId: USER_1,
      projectId: PROJ_1,
      taskId: TASK_1,
      reportId: REP_1,
      attemptNumber: 1,
      taskVersion: 1,
      briefRevision: 1,
      briefHash: HASH_A,
      sourceFingerprint: 'fp-123',
      requiredRequirementIds: ['REQ-1'],
      reviewIdentity: 'REV-1',
      reviewDecision: 'ACCEPTED',
      reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
      debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
      expectedDebitAmount: -300,
      expectedResultingTaskStatus: 'COMPLETED',
      state: 'SUBMITTING',
      billingConfirmed: false,
      currentEvidenceEligible: true,
      createdAt: new Date().toISOString(),
      lastReconciliationAt: new Date().toISOString()
    });

    const childCode = `
      import { EngineOrchestrator } from ${JSON.stringify(`file:///${DIST_ORCH.replace(/\\/g, '/')}`)};
      const orch = new EngineOrchestrator({
        supabaseUrl: 'https://mock.supabase.test',
        publishableKey: 'sb_publishable_test_key',
        env: process.env,
        fetchFn: async () => new Response('offline', { status: 503 })
      });
      const pending = orch.getPendingReviewReconciliations(${JSON.stringify(PROJ_1)}, ${JSON.stringify(USER_1)});
      let calls = 0;
      const out = await orch.reviewSingleTask({
        userId: ${JSON.stringify(USER_1)},
        accessToken: 'tok',
        projectId: ${JSON.stringify(PROJ_1)},
        workspacePath: process.cwd(),
        task: { id: ${JSON.stringify(TASK_1)}, attempt_number: 1, brief_revision: 1 },
        stepTimeoutMs: 1000,
        remainingProjectMs: 60000,
        adapters: { runReviewer: async () => { calls++; throw new Error('must not run'); } },
        debitCreditsFn: async () => { throw new Error('must not debit'); },
        emitProgress: () => {}
      });
      console.log(JSON.stringify({ pendingCount: pending.length, calls, state: out.reviewCommitState }));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
      encoding: 'utf8',
      timeout: 10_000
    });
    assert.equal(child.status, 0, child.stderr);
    const parsed = JSON.parse(child.stdout.trim().split('\n').pop());
    assert.equal(parsed.pendingCount, 1);
    assert.equal(parsed.calls, 0);
    assert.equal(parsed.state, 'COMMIT_OUTCOME_UNKNOWN');
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1.E: Write-ahead record is persisted with state SUBMITTING BEFORE RPC executes', async () => {
  const storeDir = makeTempStoreDir();
  try {
    const fx = makeFixtures();
    const calls = { n: 0 };
    let stateDuringRpc = null;
    const store = new DurableReviewTransactionStore({ DEVBRIDGE_STORE_DIR: storeDir });

    const orch = makeOrch(storeDir, async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
        const recs = store.listUnresolved(USER_1, { projectId: PROJ_1 });
        stateDuringRpc = recs[0]?.state ?? null;
        return Response.json({ ok: true, reviewId: 'rev-1', debit: { ok: true, balance: 4700 } });
      }
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      return Response.json([]);
    });

    const out = await runReview(orch, fx, okReviewer(calls));
    assert.equal(stateDuringRpc, 'SUBMITTING');
    assert.equal(out.reviewCommitState, 'COMMIT_CONFIRMED');
    assert.equal(store.listUnresolved(USER_1, { projectId: PROJ_1 }).length, 0);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1.J: Corrupt pending storage fails closed before starting additional billable work', async () => {
  const storeDir = makeTempStoreDir();
  try {
    const store = new DurableReviewTransactionStore({ DEVBRIDGE_STORE_DIR: storeDir });
    const { primaryPath, backupPath } = store.getPathsForDiagnostics(USER_1);
    fs.mkdirSync(path.dirname(primaryPath), { recursive: true });
    fs.writeFileSync(primaryPath, '{not valid json', 'utf8');
    fs.writeFileSync(backupPath, '{also corrupt', 'utf8');

    assert.throws(() => store.ensureStoreHealthy(USER_1), (err) => {
      return err instanceof ReviewTransactionStoreError && err.code === 'REVIEW_STORE_CORRUPT';
    });

    const fx = makeFixtures();
    const calls = { n: 0 };
    const orch = makeOrch(storeDir, async () => Response.json([]));
    const out = await runReview(orch, fx, okReviewer(calls));
    assert.equal(out.reviewCommitState, 'BLOCKED_BEFORE_COMMIT');
    assert.equal(out.blocked, true);
    assert.equal(calls.n, 0, 'Must never invoke AI reviewer when durable store is corrupt');

    const cycleRes = await orch.runProjectCycle({
      userId: USER_1,
      accessToken: 'tok',
      projectId: PROJ_1,
      workspacePath: os.tmpdir(),
      adapters: {
        runPlanner: async () => { throw new Error('must not plan'); },
        runWorker: async () => { throw new Error('must not work'); },
        runReviewer: async () => { throw new Error('must not review'); }
      }
    });
    assert.equal(cycleRes.ok, false);
    assert.equal(cycleRes.error, 'REVIEW_STORE_CORRUPT');
    assert.equal(cycleRes.aiCalls, 0);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P1.L-M: Account and project isolation (same task ID under different owners cannot collide)', () => {
  const storeDir = makeTempStoreDir();
  try {
    const store = new DurableReviewTransactionStore({ DEVBRIDGE_STORE_DIR: storeDir });
    store.upsert({
      schemaVersion: 1,
      ownerId: USER_1,
      projectId: PROJ_1,
      taskId: TASK_1,
      reportId: REP_1,
      attemptNumber: 1,
      taskVersion: 1,
      briefRevision: 1,
      briefHash: HASH_A,
      sourceFingerprint: 'fp-1',
      requiredRequirementIds: [],
      reviewIdentity: 'REV-1',
      reviewDecision: 'ACCEPTED',
      reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
      debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
      expectedDebitAmount: -300,
      expectedResultingTaskStatus: 'COMPLETED',
      state: 'COMMIT_OUTCOME_UNKNOWN',
      billingConfirmed: false,
      currentEvidenceEligible: true,
      createdAt: new Date().toISOString(),
      lastReconciliationAt: new Date().toISOString()
    });
    assert.equal(store.listUnresolved(USER_1, { projectId: PROJ_1 }).length, 1);
    assert.equal(store.listUnresolved(USER_2, { projectId: PROJ_1 }).length, 0);
    assert.equal(store.listUnresolved(USER_1, { projectId: PROJ_2 }).length, 0);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

// =====================================================================
// PROBLEM 2: EXACT SIGNED DEBIT VALIDATION (NO Math.abs, NO +300)
// =====================================================================

test('P2: parseStrictCanonicalSignedInt and validateLedgerDebitEntry reject all invalid amounts and bindings', () => {
  assert.equal(parseStrictCanonicalSignedInt(-300), -300);
  assert.equal(parseStrictCanonicalSignedInt('-300'), -300);
  assert.equal(parseStrictCanonicalSignedInt(0), 0);
  for (const bad of ['+300', '300.0', '-300.0', ' -300 ', '-0', '-0300', '1e2', '0x12c', '', null, undefined, NaN, Infinity, -Infinity, true, false, {}, [], -300.5]) {
    assert.equal(parseStrictCanonicalSignedInt(bad), null, `Expected null for ${String(bad)}`);
  }

  const expected = {
    userId: USER_1,
    projectId: PROJ_1,
    taskId: TASK_1,
    idempotencyKey: `debit:rev:${TASK_1}:1`,
    expectedSource: 'codex_exec',
    expectedSignedDelta: -300,
    stage: 'review'
  };

  // Valid number and PG bigint string pass
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ delta_tokens: -300 })], expected).ok, true);
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ delta_tokens: '-300' })], expected).ok, true);

  // Positive +300, zero, wrong stage amounts, malformed all FAIL
  for (const badDelta of [300, '300', '+300', 0, '0', -299, -301, -1500, -500, null, undefined, NaN, Infinity, true, {}, -300.5]) {
    const r = validateLedgerDebitEntry([validLedgerRow({ delta_tokens: badDelta })], expected);
    assert.equal(r.ok, false, `Expected reject for delta_tokens=${String(badDelta)}`);
  }

  // Wrong bindings fail independently of query filters
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ user_id: USER_2 })], expected).code, 'LEDGER_OWNER_MISMATCH');
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ project_id: PROJ_2 })], expected).code, 'LEDGER_PROJECT_MISMATCH');
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ task_id: 'other-task' })], expected).code, 'LEDGER_TASK_MISMATCH');
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ source: 'antigravity_run' })], expected).code, 'LEDGER_SOURCE_MISMATCH');
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ idempotency_key: 'debit:rev:other:1' })], expected).code, 'LEDGER_KEY_MISMATCH');
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ id: '' })], expected).code, 'LEDGER_ID_MISSING');
  assert.equal(validateLedgerDebitEntry([validLedgerRow({ purpose: 'refund' })], expected).code, 'LEDGER_PURPOSE_MISMATCH');
  assert.equal(validateLedgerDebitEntry([validLedgerRow(), validLedgerRow({ id: 'led-2' })], expected).code, 'LEDGER_DUPLICATE_ENTRIES');
  assert.equal(validateLedgerDebitEntry([], expected).code, 'LEDGER_ENTRY_MISSING');
});

test('P2: reconcileReviewCommitOutcome rejects +300 credit as proof of review debit', async () => {
  const storeDir = makeTempStoreDir();
  try {
    const fx = makeFixtures();
    const orch = makeOrch(storeDir, async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([{ ...fx.task, status: 'COMPLETED', version: 2 }]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      if (u.pathname.endsWith('/reviews')) {
        return Response.json([{
          id: 'rev-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1,
          report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED'
        }]);
      }
      if (u.pathname.endsWith('/token_ledger')) {
        return Response.json([validLedgerRow({ delta_tokens: 300 })]);
      }
      return Response.json([]);
    });
    const res = await orch.reconcileReviewCommitOutcome('tok', {
      projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
      attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
      sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
      reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
      debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
      reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
      recordedAt: new Date().toISOString()
    }, { maxAttempts: 1, retryDelayMs: 0 });
    assert.equal(res.state, 'COMMIT_OUTCOME_UNKNOWN');
    assert.equal(res.billingConfirmed, false);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

// =====================================================================
// PROBLEM 3: STALE BRIEF REVISION & IDENTITY VALIDATION
// =====================================================================

test('P3: Stale brief revision (pending=1, current=2) with valid -300 debit preserves billing but returns MANUAL_REVIEW_REQUIRED', async () => {
  const storeDir = makeTempStoreDir();
  try {
    const fx = makeFixtures({
      project: { brief_revision: 2, brief_hash: HASH_B, brief_spec: { revision: 2, hash: HASH_B } },
      task: { status: 'COMPLETED', version: 2, brief_revision: 2 }
    });
    const orch = makeOrch(storeDir, async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      if (u.pathname.endsWith('/reviews')) {
        return Response.json([{
          id: 'rev-hist-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1,
          report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED'
        }]);
      }
      if (u.pathname.endsWith('/token_ledger')) {
        return Response.json([validLedgerRow({ delta_tokens: -300 })]);
      }
      return Response.json([]);
    });

    const res = await orch.reconcileReviewCommitOutcome('tok', {
      projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
      attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
      sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
      reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
      debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
      reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
      recordedAt: new Date().toISOString()
    }, { maxAttempts: 1, retryDelayMs: 0 });

    assert.equal(res.state, 'MANUAL_REVIEW_REQUIRED');
    assert.equal(res.billingConfirmed, true, 'Historical -300 charge must be preserved');
    assert.equal(res.currentEvidenceEligible, false, 'Stale evidence must NOT satisfy revision 2');
    assert.equal(res.message, REVIEW_COMMIT_MESSAGES.staleHistoricalBilling);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('P3: Conflicting brief hash, changed requirement bindings, and unrelated later task version fail closed', async () => {
  const cases = [
    {
      name: 'conflicting top-level & nested brief hash',
      project: { brief_hash: HASH_A, brief_spec: { revision: 1, hash: HASH_B } },
      task: { status: 'COMPLETED', version: 2 }
    },
    {
      name: 'changed requirement bindings',
      project: {},
      task: { status: 'COMPLETED', version: 2, requirement_ids: ['REQ-1', 'REQ-2'] }
    },
    {
      name: 'unrelated later task version (version=3 when expected 2)',
      project: {},
      task: { status: 'COMPLETED', version: 3 }
    },
    {
      name: 'wrong task status',
      project: {},
      task: { status: 'READY', version: 2 }
    },
    {
      name: 'changed task attempt',
      project: {},
      task: { status: 'COMPLETED', version: 2, attempt_number: 2 }
    }
  ];

  for (const c of cases) {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({ project: c.project, task: c.task });
      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) {
          return Response.json([{
            id: 'rev-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1,
            report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED'
          }]);
        }
        if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
        return Response.json([]);
      });
      const res = await orch.reconcileReviewCommitOutcome('tok', {
        projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
        attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
        sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
        reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
        debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
        reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
        recordedAt: new Date().toISOString()
      }, { maxAttempts: 1, retryDelayMs: 0 });
      assert.equal(res.state, 'MANUAL_REVIEW_REQUIRED', `Expected MANUAL_REVIEW_REQUIRED for ${c.name}`);
      assert.equal(res.currentEvidenceEligible, false, `Expected currentEvidenceEligible=false for ${c.name}`);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }
});

test('P3: Changed source fingerprint or report evidence revision cannot falsely reconcile', async () => {
  const storeDir = makeTempStoreDir();
  try {
    const fx = makeFixtures({
      task: { status: 'COMPLETED', version: 2 },
      report: { source_fingerprint: 'fp-CHANGED' }
    });
    const orch = makeOrch(storeDir, async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      if (u.pathname.endsWith('/reviews')) {
        return Response.json([{
          id: 'rev-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1,
          report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED'
        }]);
      }
      if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
      return Response.json([]);
    });
    const res = await orch.reconcileReviewCommitOutcome('tok', {
      projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
      attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
      sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
      reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
      debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
      reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
      recordedAt: new Date().toISOString()
    }, { maxAttempts: 1, retryDelayMs: 0 });
    assert.equal(res.state, 'MANUAL_REVIEW_REQUIRED');
    assert.equal(res.billingConfirmed, true);
    assert.equal(res.currentEvidenceEligible, false);
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});


// =====================================================================
// PRIORITY 1: HONEST SECURE EXECUTION CAPABILITIES
// =====================================================================

const DIST_READINESS = path.resolve(__dirname, '..', 'dist', 'src', 'core', 'execution-readiness.js');
const {
  evaluateProviderExecutionCapability,
  evaluateExecutionReadiness
} = await import(`file:///${DIST_READINESS.replace(/\\/g, '/')}`);

test('P1-EXEC: Capability & readiness distinguish interactive MCP vs blocked automatic execution', () => {
  const verifiedProvider = {
    ok: true,
    provider: 'antigravity',
    connected: true,
    installed: true,
    mcpInstalled: true,
    mcpReachable: true,
    authStatus: 'verified',
    authVerified: true,
    executionReady: true,
    status: 'Connected',
    version: '1.6.1',
    error: '',
    checks: {}
  };
  const cap = evaluateProviderExecutionCapability({
    provider: 'antigravity',
    providerCheck: verifiedProvider
  });
  assert.equal(cap.installed, true);
  assert.equal(cap.authenticated, true);
  assert.equal(cap.interactiveMcpSupported, true);
  assert.equal(cap.proposalOnlySupported, false);
  assert.equal(cap.credentialIsolationVerified, false);
  assert.equal(cap.productionExecutionSupported, false);
  assert.ok(cap.investigatedTransports.length >= 2);

  const ws = makeTempStoreDir('devbridge-exec-ws-');
  try {
    const snap = evaluateExecutionReadiness({
      userId: USER_1,
      projectId: PROJ_1,
      taskId: TASK_1,
      executionMode: 'development',
      workspacePath: ws,
      providerCheck: verifiedProvider,
      requirePreventiveSandbox: true,
      availableCredits: 5000,
      creditBalanceReadOk: true,
      verificationOnlyCandidate: true
    });
    assert.equal(snap.secureProposalTransportSupported, false);
    assert.equal(snap.automaticDevelopmentAvailable, false);
    assert.equal(snap.interactiveDevelopmentAvailable, snap.sandboxAvailable);
    assert.equal(snap.ready, false);
    assert.ok(snap.blockingReasons.some((r) => r.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// =====================================================================
// PRIORITY 2: COMPLETE REQUIREMENT EVIDENCE VALIDATION
// =====================================================================

test('P2-EVIDENCE: Missing, empty, unrelated, incomplete, contradictory, or unbound requirementChecks fail closed', async () => {
  const invalidEvidenceCases = [
    { name: 'missing evidence property', mutateReport: (r) => { delete r.evidence; } },
    { name: 'null evidence', mutateReport: (r) => { r.evidence = null; } },
    { name: 'empty evidence object', mutateReport: (r) => { r.evidence = {}; } },
    { name: 'empty requirementChecks array', mutateReport: (r) => { r.evidence = { briefRevision: 1, briefHash: HASH_A, requirementChecks: [] }; } },
    {
      name: 'unrelated requirementId',
      mutateReport: (r) => {
        r.evidence = {
          briefRevision: 1,
          briefHash: HASH_A,
          requirementChecks: [{ requirementId: 'REQ-UNRELATED', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS' }]
        };
      }
    },
    {
      name: 'incomplete coverage (REQ-2 missing)',
      requiredReqs: ['REQ-1', 'REQ-2'],
      mutateReport: () => {}
    },
    {
      name: 'contradictory checks for same requirement',
      mutateReport: (r) => {
        r.evidence.requirementChecks.push({
          requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'FAIL'
        });
      }
    },
    {
      name: 'missing taskId in requirementCheck',
      mutateReport: (r) => { delete r.evidence.requirementChecks[0].taskId; }
    },
    {
      name: 'missing attemptNumber in requirementCheck',
      mutateReport: (r) => { delete r.evidence.requirementChecks[0].attemptNumber; }
    },
    {
      name: 'missing briefRevision in requirementCheck',
      mutateReport: (r) => { delete r.evidence.requirementChecks[0].briefRevision; }
    },
    {
      name: 'missing briefHash in requirementCheck',
      mutateReport: (r) => { delete r.evidence.requirementChecks[0].briefHash; }
    }
  ];

  for (const c of invalidEvidenceCases) {
    const storeDir = makeTempStoreDir();
    try {
      const reqs = c.requiredReqs ?? ['REQ-1'];
      const fx = makeFixtures({
        task: { status: 'COMPLETED', version: 2, requirement_ids: reqs }
      });
      c.mutateReport(fx.report);

      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) {
          return Response.json([{
            id: 'rev-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1,
            report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED'
          }]);
        }
        if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
        return Response.json([]);
      });

      const res = await orch.reconcileReviewCommitOutcome('tok', {
        projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
        attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
        sourceFingerprint: 'fp-123', requiredRequirementIds: reqs,
        reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
        debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
        reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
        recordedAt: new Date().toISOString()
      }, { maxAttempts: 1, retryDelayMs: 0 });

      assert.equal(res.state, 'MANUAL_REVIEW_REQUIRED', `Expected MANUAL_REVIEW_REQUIRED for ${c.name}`);
      assert.equal(res.billingConfirmed, true, `Historical -300 billing preserved for ${c.name}`);
      assert.equal(res.currentEvidenceEligible, false, `Expected currentEvidenceEligible=false for ${c.name}`);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }
});

test('P2-EVIDENCE: Positive controls (multi-req, CHANGES_REQUIRED with FAIL check, legacy task without reqs) pass', async () => {
  // 1) Multi-requirement ACCEPTED
  {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { status: 'COMPLETED', version: 2, requirement_ids: ['REQ-1', 'REQ-2'] },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [
              { requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS' },
              { requirementId: 'REQ-2', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS' }
            ]
          }
        }
      });
      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) return Response.json([{ id: 'rev-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1, report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED' }]);
        if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
        return Response.json([]);
      });
      const res = await orch.reconcileReviewCommitOutcome('tok', {
        projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
        attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
        sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1', 'REQ-2'],
        reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`, debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
        reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED', recordedAt: new Date().toISOString()
      }, { maxAttempts: 1, retryDelayMs: 0 });
      assert.equal(res.state, 'COMMIT_RECONCILED');
      assert.equal(res.currentEvidenceEligible, true);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // 2) Legitimate CHANGES_REQUIRED review with FAIL check
  {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { status: 'READY', version: 2, requirement_ids: ['REQ-1'] },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [
              { requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'FAIL' }
            ]
          }
        }
      });
      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) return Response.json([{ id: 'rev-cr', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1, report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-CR`, review_decision: 'CHANGES_REQUIRED' }]);
        if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
        return Response.json([]);
      });
      const res = await orch.reconcileReviewCommitOutcome('tok', {
        projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
        attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
        sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
        reviewIdempotencyKey: `rev:${TASK_1}:1:REV-CR`, debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
        reviewDecision: 'CHANGES_REQUIRED', nextTaskStatus: 'READY', recordedAt: new Date().toISOString()
      }, { maxAttempts: 1, retryDelayMs: 0 });
      assert.equal(res.state, 'COMMIT_RECONCILED');
      assert.equal(res.currentEvidenceEligible, true);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }
});

// =====================================================================
// PRIORITY 3: HISTORICAL STAGE DEBIT INTEGRITY (ALL 3 STAGES)
// =====================================================================

test('P3-BILLING: reconcileMissingStageDebits rejects missing delta_tokens, wrong signed amounts, and duplicates with ZERO replacement debits', async () => {
  const preqId = '55555555-5555-4555-8555-555555555555';
  const badLedgerCases = [
    {
      name: 'missing delta_tokens on planning',
      rows: [{ id: 'l1', user_id: USER_1, project_id: PROJ_1, task_id: null, idempotency_key: `debit:plan:${preqId}`, source: 'codex_exec' }],
      expectedReason: 'INVALID_LEDGER_DEBIT'
    },
    {
      name: 'positive +1500 credit on development',
      rows: [
        { id: 'l1', user_id: USER_1, project_id: PROJ_1, task_id: null, idempotency_key: `debit:plan:${preqId}`, source: 'codex_exec', delta_tokens: -500 },
        { id: 'l2', user_id: USER_1, project_id: PROJ_1, task_id: TASK_1, idempotency_key: `debit:work:${TASK_1}:1`, source: 'antigravity_run', delta_tokens: 1500 }
      ],
      expectedReason: 'INVALID_LEDGER_DEBIT'
    },
    {
      name: 'wrong negative stage amount (-300 instead of -1500) on development',
      rows: [
        { id: 'l1', user_id: USER_1, project_id: PROJ_1, task_id: null, idempotency_key: `debit:plan:${preqId}`, source: 'codex_exec', delta_tokens: -500 },
        { id: 'l2', user_id: USER_1, project_id: PROJ_1, task_id: TASK_1, idempotency_key: `debit:work:${TASK_1}:1`, source: 'antigravity_run', delta_tokens: -300 }
      ],
      expectedReason: 'INVALID_LEDGER_DEBIT'
    },
    {
      name: 'duplicate review debit rows',
      rows: [
        { id: 'l1', user_id: USER_1, project_id: PROJ_1, task_id: null, idempotency_key: `debit:plan:${preqId}`, source: 'codex_exec', delta_tokens: -500 },
        { id: 'l2', user_id: USER_1, project_id: PROJ_1, task_id: TASK_1, idempotency_key: `debit:work:${TASK_1}:1`, source: 'antigravity_run', delta_tokens: -1500 },
        { id: 'l3', user_id: USER_1, project_id: PROJ_1, task_id: TASK_1, idempotency_key: `debit:rev:${TASK_1}:1`, source: 'codex_exec', delta_tokens: -300 },
        { id: 'l4', user_id: USER_1, project_id: PROJ_1, task_id: TASK_1, idempotency_key: `debit:rev:${TASK_1}:1`, source: 'codex_exec', delta_tokens: -300 }
      ],
      expectedReason: 'AMBIGUOUS_LEDGER_DEBIT'
    }
  ];

  for (const c of badLedgerCases) {
    const storeDir = makeTempStoreDir();
    try {
      let debitAttempts = 0;
      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/token_ledger')) return Response.json(c.rows);
        if (u.pathname.endsWith('/plans')) return Response.json([{ id: 'plan-1', project_id: PROJ_1, owner_id: USER_1, planning_request_id: preqId }]);
        if (u.pathname.endsWith('/planning_requests')) return Response.json([{ id: preqId, project_id: PROJ_1, owner_id: USER_1, status: 'COMPLETED', created_at: new Date().toISOString() }]);
        if (u.pathname.endsWith('/reports')) return Response.json([{ id: REP_1, project_id: PROJ_1, owner_id: USER_1, task_id: TASK_1, attempt_number: 1, completion_status: 'READY_FOR_REVIEW' }]);
        if (u.pathname.endsWith('/reviews')) return Response.json([{ id: 'rev-1', project_id: PROJ_1, owner_id: USER_1, task_id: TASK_1, report_id: REP_1 }]);
        return Response.json([]);
      });

      const res = await orch.reconcileMissingStageDebits({
        accessToken: 'tok',
        userId: USER_1,
        projectId: PROJ_1,
        debitCreditsFn: async () => {
          debitAttempts += 1;
          return { ok: true, balance: 1000 };
        }
      });
      assert.equal(res.ok, false, `Expected failure for ${c.name}`);
      assert.equal(res.reason, c.expectedReason, `Expected ${c.expectedReason} for ${c.name}`);
      assert.equal(debitAttempts, 0, `Must issue ZERO replacement debits for ${c.name}`);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }
});

// =====================================================================
// SECOND PRIORITY: CANONICAL VERIFICATION RESULT NORMALIZATION MATRIX
// =====================================================================

const {
  normalizeRequirementCheckResult,
  isReportEligibleForTaskReview
} = await import(`file:///${DIST_READINESS.replace(/\\/g, '/')}`);

test('P2-RESULT: normalizeRequirementCheckResult and reconcileReviewCommitOutcome reject missing, passed=false, and contradictory results', async () => {
  // Direct normalizer unit matrix
  assert.deepEqual(normalizeRequirementCheckResult({ status: 'PASS', passed: true }), { ok: true, status: 'PASS' });
  assert.deepEqual(normalizeRequirementCheckResult({ status: 'FAIL', passed: false }), { ok: true, status: 'FAIL' });
  assert.deepEqual(normalizeRequirementCheckResult({ passed: true }), { ok: true, status: 'PASS' });
  assert.deepEqual(normalizeRequirementCheckResult({ passed: false }), { ok: true, status: 'FAIL' });
  assert.deepEqual(normalizeRequirementCheckResult({ status: 'UNVERIFIED' }), { ok: true, status: 'UNVERIFIED' });

  for (const bad of [
    {},
    { status: null },
    { passed: null },
    { passed: 'false' },
    { passed: 'true' },
    { passed: 0 },
    { passed: 1 },
    { status: 'UNKNOWN' },
    { status: 'SKIP' },
    { status: '' },
    { status: 'PASS', passed: false },
    { status: 'FAIL', passed: true },
    { status: 'UNVERIFIED', passed: true },
    { status: 'PASS', passed: true, exitCode: 1 },
    { status: 'PASS', passed: true, testCases: [{ status: 'FAIL' }] }
  ]) {
    assert.equal(normalizeRequirementCheckResult(bad).ok, false, `Expected reject for ${JSON.stringify(bad)}`);
  }

  // End-to-end reconcileReviewCommitOutcome matrix (Cases A, B, C + all invalid/unverified cases)
  const rejectAcceptedCases = [
    { name: 'Case A: missing status and passed', checkFields: {} },
    { name: 'Case B: passed=false without status', checkFields: { passed: false } },
    { name: 'Case C: status=PASS with passed=false', checkFields: { status: 'PASS', passed: false } },
    { name: 'status=FAIL with passed=true', checkFields: { status: 'FAIL', passed: true } },
    { name: 'null status', checkFields: { status: null } },
    { name: 'null passed', checkFields: { passed: null } },
    { name: 'unknown status', checkFields: { status: 'MAYBE' } },
    { name: 'numeric passed=1', checkFields: { passed: 1 } },
    { name: 'string passed="false"', checkFields: { passed: 'false' } },
    { name: 'UNVERIFIED status', checkFields: { status: 'UNVERIFIED' } },
    { name: 'explicit FAIL status', checkFields: { status: 'FAIL', passed: false } }
  ];

  for (const c of rejectAcceptedCases) {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { status: 'COMPLETED', version: 2, requirement_ids: ['REQ-1'] },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [
              {
                requirementId: 'REQ-1',
                taskId: TASK_1,
                attemptNumber: 1,
                briefRevision: 1,
                briefHash: HASH_A,
                ...c.checkFields
              }
            ]
          }
        }
      });

      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) {
          return Response.json([{
            id: 'rev-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1,
            report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED'
          }]);
        }
        if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
        return Response.json([]);
      });

      const res = await orch.reconcileReviewCommitOutcome('tok', {
        projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
        attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
        sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
        reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`,
        debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
        reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
        recordedAt: new Date().toISOString()
      }, { maxAttempts: 1, retryDelayMs: 0 });

      assert.equal(res.state, 'MANUAL_REVIEW_REQUIRED', `Expected MANUAL_REVIEW_REQUIRED for ${c.name}`);
      assert.equal(res.billingConfirmed, true, `Historical billing preserved for ${c.name}`);
      assert.equal(res.currentEvidenceEligible, false, `Expected currentEvidenceEligible=false for ${c.name}`);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // Positive control: passed=true without status reconciles cleanly
  {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { status: 'COMPLETED', version: 2, requirement_ids: ['REQ-1'] },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [
              { requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: true }
            ]
          }
        }
      });
      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) return Response.json([{ id: 'rev-1', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1, report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-1`, review_decision: 'ACCEPTED' }]);
        if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
        return Response.json([]);
      });
      const res = await orch.reconcileReviewCommitOutcome('tok', {
        projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
        attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
        sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
        reviewIdempotencyKey: `rev:${TASK_1}:1:REV-1`, debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
        reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED', recordedAt: new Date().toISOString()
      }, { maxAttempts: 1, retryDelayMs: 0 });
      assert.equal(res.state, 'COMMIT_RECONCILED');
      assert.equal(res.currentEvidenceEligible, true);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // Positive control: CHANGES_REQUIRED with passed=false (no status) reconciles cleanly
  {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { status: 'READY', version: 2, requirement_ids: ['REQ-1'] },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [
              { requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: false }
            ]
          }
        }
      });
      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) return Response.json([{ id: 'rev-cr', owner_id: USER_1, project_id: PROJ_1, task_id: TASK_1, report_id: REP_1, idempotency_key: `rev:${TASK_1}:1:REV-CR`, review_decision: 'CHANGES_REQUIRED' }]);
        if (u.pathname.endsWith('/token_ledger')) return Response.json([validLedgerRow()]);
        return Response.json([]);
      });
      const res = await orch.reconcileReviewCommitOutcome('tok', {
        projectId: PROJ_1, taskId: TASK_1, ownerId: USER_1, reportId: REP_1,
        attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
        sourceFingerprint: 'fp-123', requiredRequirementIds: ['REQ-1'],
        reviewIdempotencyKey: `rev:${TASK_1}:1:REV-CR`, debitIdempotencyKey: `debit:rev:${TASK_1}:1`,
        reviewDecision: 'CHANGES_REQUIRED', nextTaskStatus: 'READY', recordedAt: new Date().toISOString()
      }, { maxAttempts: 1, retryDelayMs: 0 });
      assert.equal(res.state, 'COMMIT_RECONCILED');
      assert.equal(res.currentEvidenceEligible, true);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // isReportEligibleForTaskReview rejects Case A & Case C before paid review
  assert.equal(
    isReportEligibleForTaskReview(
      makeFixtures({
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A }]
          }
        }
      }).report,
      {
        taskId: TASK_1,
        projectId: PROJ_1,
        ownerId: USER_1,
        currentAttempt: 1,
        currentBriefRevision: 1,
        currentBriefHash: HASH_A,
        requiredRequirementIds: ['REQ-1'],
        requireBoundEvidence: true
      }
    ),
    false,
    'isReportEligibleForTaskReview must reject missing status/passed'
  );
  assert.equal(
    isReportEligibleForTaskReview(
      makeFixtures({
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS', passed: false }]
          }
        }
      }).report,
      {
        taskId: TASK_1,
        projectId: PROJ_1,
        ownerId: USER_1,
        currentAttempt: 1,
        currentBriefRevision: 1,
        currentBriefHash: HASH_A,
        requiredRequirementIds: ['REQ-1'],
        requireBoundEvidence: true
      }
    ),
    false,
    'isReportEligibleForTaskReview must reject contradictory status=PASS + passed=false'
  );
});

// =====================================================================
// TASK 1: DIRECT reviewSingleTask() ACCEPTED EVIDENCE GATE
// =====================================================================

test('TASK1-GATE: reviewSingleTask blocks ACCEPTED on failed, UNVERIFIED, missing, contradictory, incomplete, stale, or mutated evidence', async () => {
  const blockedCases = [
    {
      name: '1. ACCEPTED + passed:false',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1'],
      checks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: false }],
      expectedReviewerCalls: 1
    },
    {
      name: '2. ACCEPTED + UNVERIFIED',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1'],
      checks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'UNVERIFIED' }],
      expectedReviewerCalls: 1
    },
    {
      name: '3. ACCEPTED + missing result',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1'],
      checks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A }],
      expectedReviewerCalls: 0
    },
    {
      name: '4. ACCEPTED + contradictory evidence (PASS + passed:false)',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1'],
      checks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS', passed: false }],
      expectedReviewerCalls: 0
    },
    {
      name: '5. ACCEPTED + incomplete coverage (REQ-2 missing)',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1', 'REQ-2'],
      checks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: true }],
      expectedReviewerCalls: 0
    },
    {
      name: '6. ACCEPTED + stale revision',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1'],
      checks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 0, briefHash: HASH_A, passed: true }],
      expectedReviewerCalls: 0
    },
    {
      name: '9. ACCEPTED + mixed mandatory PASS and FAIL',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1', 'REQ-2'],
      checks: [
        { requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: true },
        { requirementId: 'REQ-2', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: false }
      ],
      expectedReviewerCalls: 1
    },
    {
      name: '10. ACCEPTED + evidence changed during review',
      decision: 'ACCEPTED',
      requiredReqs: ['REQ-1'],
      checks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: true }],
      mutateDuringReview: (rep) => {
        rep.evidence.requirementChecks[0].passed = false;
      },
      expectedReviewerCalls: 1
    }
  ];

  for (const c of blockedCases) {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { requirement_ids: c.requiredReqs },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: c.checks
          }
        }
      });
      let rpcCalls = 0;
      let reviewerCalls = 0;
      let debitCalls = 0;

      const orch = makeOrch(storeDir, async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
          rpcCalls += 1;
          return Response.json({ ok: true, reviewId: 'rev-should-not-happen', debit: { ok: true, balance: 4700 } });
        }
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) return Response.json([]);
        return Response.json([]);
      });

      const out = await orch.reviewSingleTask({
        userId: USER_1,
        accessToken: 'tok-test',
        projectId: PROJ_1,
        project: fx.project,
        workspacePath: os.tmpdir(),
        task: fx.task,
        stepTimeoutMs: 5000,
        remainingProjectMs: 60000,
        adapters: {
          runReviewer: async () => {
            reviewerCalls += 1;
            if (c.mutateDuringReview) c.mutateDuringReview(fx.report);
            return {
              reviewKey: 'REV-GATE',
              reviewDecision: c.decision,
              reviewSummary: 'Attempted accept',
              requestedCorrections: [],
              creditsUsed: 300,
              providerInputTokens: 10,
              providerCachedTokens: 0,
              providerOutputTokens: 5
            };
          }
        },
        debitCreditsFn: async () => {
          debitCalls += 1;
          return { ok: true, balance: 4700 };
        },
        emitProgress: () => {}
      });

      assert.equal(out.blocked, true, `${c.name}: must block completion`);
      assert.equal(rpcCalls, 0, `${c.name}: must make 0 commit_task_review_tx RPC calls`);
      assert.equal(debitCalls, 0, `${c.name}: must make 0 independent debit calls`);
      assert.equal(reviewerCalls, c.expectedReviewerCalls, `${c.name}: unexpected reviewer call count`);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // Positive control 7: ACCEPTED + valid complete evidence -> COMMIT_CONFIRMED
  {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { requirement_ids: ['REQ-1'] },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: true }]
          }
        }
      });
      let rpcCalls = 0;
      let committedStatus = null;
      const orch = makeOrch(storeDir, async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
          rpcCalls += 1;
          committedStatus = JSON.parse(String(init.body)).p_next_task_status;
          return Response.json({ ok: true, reviewId: 'rev-ok', debit: { ok: true, balance: 4700 } });
        }
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) return Response.json([]);
        return Response.json([]);
      });
      const out = await runReview(orch, fx, okReviewer({ n: 0 }));
      assert.equal(out.reviewCommitState, 'COMMIT_CONFIRMED');
      assert.equal(out.blocked, false);
      assert.equal(rpcCalls, 1);
      assert.equal(committedStatus, 'COMPLETED');
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // Positive control 8: CHANGES_REQUIRED + failed evidence (passed:false) -> legitimate review COMMIT_CONFIRMED (READY)
  {
    const storeDir = makeTempStoreDir();
    try {
      const fx = makeFixtures({
        task: { requirement_ids: ['REQ-1'] },
        report: {
          evidence: {
            briefRevision: 1,
            briefHash: HASH_A,
            requirementChecks: [{ requirementId: 'REQ-1', taskId: TASK_1, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, passed: false }]
          }
        }
      });
      let rpcCalls = 0;
      let committedStatus = null;
      const orch = makeOrch(storeDir, async (url, init) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
          rpcCalls += 1;
          committedStatus = JSON.parse(String(init.body)).p_next_task_status;
          return Response.json({ ok: true, reviewId: 'rev-cr', debit: { ok: true, balance: 4700 } });
        }
        if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
        if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
        if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
        if (u.pathname.endsWith('/reviews')) return Response.json([]);
        return Response.json([]);
      });
      const out = await runReview(orch, fx, async () => ({
        reviewKey: 'REV-CR',
        reviewDecision: 'CHANGES_REQUIRED',
        reviewSummary: 'Fix failed check',
        requestedCorrections: ['Fix REQ-1'],
        creditsUsed: 300,
        providerInputTokens: 10,
        providerCachedTokens: 0,
        providerOutputTokens: 5
      }));
      assert.equal(out.reviewCommitState, 'COMMIT_CONFIRMED');
      assert.equal(out.blocked, false);
      assert.equal(rpcCalls, 1);
      assert.equal(committedStatus, 'READY');
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }
});

// =====================================================================
// MCP COMMUNICATION SERVICE: submitReview() REQUIREMENT COVERAGE MATRIX
// =====================================================================

const DIST_COMM_PROJ = path.resolve(__dirname, '..', 'dist', 'src', 'communication', 'project-service.js');
const DIST_COMM_PLAN = path.resolve(__dirname, '..', 'dist', 'src', 'communication', 'plan-service.js');
const DIST_COMM_TASK = path.resolve(__dirname, '..', 'dist', 'src', 'communication', 'task-service.js');
const DIST_COMM_REP = path.resolve(__dirname, '..', 'dist', 'src', 'communication', 'report-service.js');
const DIST_COMM_REV = path.resolve(__dirname, '..', 'dist', 'src', 'communication', 'review-service.js');
const DIST_SHARED_STORE = path.resolve(__dirname, '..', 'dist', 'src', 'storage', 'shared-store.js');

const { registerAuthorizedProject } = await import(`file:///${DIST_COMM_PROJ.replace(/\\/g, '/')}`);
const { submitPlan } = await import(`file:///${DIST_COMM_PLAN.replace(/\\/g, '/')}`);
const { createTask, claimTask, updateTaskStatus } = await import(`file:///${DIST_COMM_TASK.replace(/\\/g, '/')}`);
const { submitReport } = await import(`file:///${DIST_COMM_REP.replace(/\\/g, '/')}`);
const { submitReview } = await import(`file:///${DIST_COMM_REV.replace(/\\/g, '/')}`);
const { readCommStoreSnapshot, mutateCommStore } = await import(`file:///${DIST_SHARED_STORE.replace(/\\/g, '/')}`);

function setupMcpReviewFixture(opts = {}) {
  const storeDir = makeTempStoreDir('devbridge-mcp-cov-');
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
  const projId = opts.projectId ?? 'proj-mcp-cov';
  const reqIds = opts.requirementIds ?? ['REQ-1', 'REQ-2'];

  registerAuthorizedProject(
    {
      project_id: projId,
      project_name: 'MCP Coverage Test',
      project_description: 'Verify submitReview requirement coverage',
      requirements: reqIds.length ? reqIds : ['General task'],
      approved_workspace_ref: 'phase2/test-workspace/mcp-cov-test',
      brief_revision: 1,
      brief_hash: HASH_A,
      brief_spec: { revision: 1, hash: HASH_A }
    },
    env
  );

  const planId = submitPlan('chatgpt', { project_id: projId, title: 'Plan', summary: 'Plan', steps: ['Step 1'] }, env).plan.plan_id;
  const created = createTask(
    'chatgpt',
    {
      project_id: projId,
      plan_id: planId,
      title: 'Implement features',
      instructions: 'Implement and test',
      acceptance_criteria: ['All pass'],
      ...(reqIds.length ? { requirement_ids: reqIds } : {}),
      brief_revision: 1
    },
    env
  );
  const taskId = created.task.task_id;
  claimTask('antigravity', 'sess-ag-1', { project_id: projId, task_id: taskId }, env);
  updateTaskStatus('antigravity', 'sess-ag-1', { project_id: projId, task_id: taskId, status: 'IN_PROGRESS' }, env);
  updateTaskStatus('antigravity', 'sess-ag-1', { project_id: projId, task_id: taskId, status: 'TESTING' }, env);

  const repRes = submitReport(
    'antigravity',
    'sess-ag-1',
    {
      project_id: projId,
      task_id: taskId,
      implementation_summary: 'Implemented',
      test_results: 'Executed',
      passed_tests: opts.passedTests ?? 1,
      failed_tests: opts.failedTests ?? 0,
      completion_status: 'READY_FOR_REVIEW',
      ...(opts.sourceFingerprint ? { source_fingerprint: opts.sourceFingerprint } : {}),
      ...(opts.evidence !== undefined ? { evidence: opts.evidence } : {})
    },
    env
  );

  return { storeDir, env, projId, taskId, reportId: repRes.report.report_id };
}

function makeMcpCheck(taskId, reqId, extra = {}) {
  return {
    requirementId: reqId,
    taskId,
    attemptNumber: 1,
    briefRevision: 1,
    briefHash: HASH_A,
    sourceFingerprint: 'f'.repeat(16),
    executionMode: 'node-test',
    command: 'node --test',
    exitCode: 0,
    passed: true,
    timestamp: new Date().toISOString(),
    ...extra
  };
}

test('MCP-COVERAGE: submitReview enforces complete requirement coverage, bindings, and preserves history on failure', () => {
  // Positive control 1: REQ-1 and REQ-2 both PASS -> COMPLETED
  {
    const storeDir = makeTempStoreDir('devbridge-mcp-pos-');
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
    try {
      registerAuthorizedProject({
        project_id: 'p-pos',
        project_name: 'Pos',
        project_description: 'Pos',
        requirements: ['REQ-1', 'REQ-2'],
        approved_workspace_ref: 'phase2/test-workspace/mcp-cov-test',
        brief_revision: 1,
        brief_hash: HASH_A
      }, env);
      const planIdPos = submitPlan('chatgpt', { project_id: 'p-pos', title: 'Plan', summary: 'Plan', steps: ['Step 1'] }, env).plan.plan_id;
      const t = createTask('chatgpt', {
        project_id: 'p-pos',
        plan_id: planIdPos,
        title: 'Task',
        instructions: 'Do',
        acceptance_criteria: ['Pass'],
        requirement_ids: ['REQ-1', 'REQ-2'],
        brief_revision: 1
      }, env).task;
      claimTask('antigravity', 's1', { project_id: 'p-pos', task_id: t.task_id }, env);
      updateTaskStatus('antigravity', 's1', { project_id: 'p-pos', task_id: t.task_id, status: 'IN_PROGRESS' }, env);
      updateTaskStatus('antigravity', 's1', { project_id: 'p-pos', task_id: t.task_id, status: 'TESTING' }, env);
      const rep = submitReport('antigravity', 's1', {
        project_id: 'p-pos',
        task_id: t.task_id,
        implementation_summary: 'Done',
        test_results: '2 passed',
        passed_tests: 2,
        failed_tests: 0,
        completion_status: 'READY_FOR_REVIEW',
        evidence: {
          briefRevision: 1,
          briefHash: HASH_A,
          requirementChecks: [
            makeMcpCheck(t.task_id, 'REQ-1'),
            makeMcpCheck(t.task_id, 'REQ-2')
          ]
        }
      }, env).report;
      const rev = submitReview('chatgpt', {
        project_id: 'p-pos',
        task_id: t.task_id,
        report_id: rep.report_id,
        review_decision: 'ACCEPTED',
        review_summary: 'All passed'
      }, env);
      assert.equal(rev.task.status, 'COMPLETED');
      assert.equal(rev.review.review_decision, 'ACCEPTED');
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // Negative cases 2-11 & 14: all must throw INVALID_REVIEW_EVIDENCE and leave task/reviews/events unchanged
  const blockedCases = [
    {
      name: '2. REQ-OTHER only (original reproduction)',
      makeEv: (tid) => ({ briefRevision: 1, briefHash: HASH_A, requirementChecks: [makeMcpCheck(tid, 'REQ-OTHER')] })
    },
    {
      name: '3. REQ-1 only (incomplete coverage)',
      makeEv: (tid) => ({ briefRevision: 1, briefHash: HASH_A, requirementChecks: [makeMcpCheck(tid, 'REQ-1')] })
    },
    {
      name: '4. REQ-1 PASS and REQ-2 FAIL',
      makeEv: (tid) => ({
        briefRevision: 1,
        briefHash: HASH_A,
        requirementChecks: [
          makeMcpCheck(tid, 'REQ-1'),
          makeMcpCheck(tid, 'REQ-2', { passed: false, exitCode: 1 })
        ]
      })
    },
    {
      name: '5. REQ-1 PASS and REQ-2 UNVERIFIED',
      directStorePatch: (rep, tid) => {
        rep.evidence = {
          briefRevision: 1,
          briefHash: HASH_A,
          requirementChecks: [
            makeMcpCheck(tid, 'REQ-1'),
            { requirementId: 'REQ-2', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'UNVERIFIED' }
          ]
        };
      },
      makeEv: (tid) => ({
        briefRevision: 1,
        briefHash: HASH_A,
        requirementChecks: [makeMcpCheck(tid, 'REQ-1'), makeMcpCheck(tid, 'REQ-2')]
      })
    },
    {
      name: '6. Missing requirementChecks',
      makeEv: () => ({ briefRevision: 1, briefHash: HASH_A })
    },
    {
      name: '7. Empty requirementChecks',
      makeEv: () => ({ briefRevision: 1, briefHash: HASH_A, requirementChecks: [] })
    },
    {
      name: '8. Duplicate contradictory checks for REQ-1',
      makeEv: (tid) => ({
        briefRevision: 1,
        briefHash: HASH_A,
        requirementChecks: [
          makeMcpCheck(tid, 'REQ-1'),
          makeMcpCheck(tid, 'REQ-1', { passed: false, exitCode: 1 }),
          makeMcpCheck(tid, 'REQ-2')
        ]
      })
    },
    {
      name: '9. Wrong taskId in check',
      makeEv: (tid) => ({
        briefRevision: 1,
        briefHash: HASH_A,
        requirementChecks: [
          makeMcpCheck(tid, 'REQ-1', { taskId: 'wrong-task-id' }),
          makeMcpCheck(tid, 'REQ-2')
        ]
      })
    },
    {
      name: '10. Wrong attemptNumber in check',
      makeEv: (tid) => ({
        briefRevision: 1,
        briefHash: HASH_A,
        requirementChecks: [
          makeMcpCheck(tid, 'REQ-1', { attemptNumber: 2 }),
          makeMcpCheck(tid, 'REQ-2')
        ]
      })
    },
    {
      name: '11. Stale brief binding (briefRevision=0 / wrong briefHash)',
      makeEv: (tid) => ({
        briefRevision: 1,
        briefHash: HASH_A,
        requirementChecks: [
          makeMcpCheck(tid, 'REQ-1', { briefHash: HASH_B }),
          makeMcpCheck(tid, 'REQ-2')
        ]
      })
    }
  ];

  for (const c of blockedCases) {
    const storeDir = makeTempStoreDir('devbridge-mcp-neg-');
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
    try {
      registerAuthorizedProject({
        project_id: 'p-neg',
        project_name: 'Neg',
        project_description: 'Neg',
        requirements: ['REQ-1', 'REQ-2'],
        approved_workspace_ref: 'phase2/test-workspace/mcp-cov-test',
        brief_revision: 1,
        brief_hash: HASH_A
      }, env);
      const planIdNeg = submitPlan('chatgpt', { project_id: 'p-neg', title: 'Plan', summary: 'Plan', steps: ['Step 1'] }, env).plan.plan_id;
      const t = createTask('chatgpt', {
        project_id: 'p-neg',
        plan_id: planIdNeg,
        title: 'Task',
        instructions: 'Do',
        acceptance_criteria: ['Pass'],
        requirement_ids: ['REQ-1', 'REQ-2'],
        brief_revision: 1
      }, env).task;
      claimTask('antigravity', 's1', { project_id: 'p-neg', task_id: t.task_id }, env);
      updateTaskStatus('antigravity', 's1', { project_id: 'p-neg', task_id: t.task_id, status: 'IN_PROGRESS' }, env);
      updateTaskStatus('antigravity', 's1', { project_id: 'p-neg', task_id: t.task_id, status: 'TESTING' }, env);
      const rep = submitReport('antigravity', 's1', {
        project_id: 'p-neg',
        task_id: t.task_id,
        implementation_summary: 'Done',
        test_results: '1 passed',
        passed_tests: 1,
        failed_tests: 0,
        completion_status: 'READY_FOR_REVIEW',
        evidence: c.makeEv(t.task_id)
      }, env).report;
      if (c.directStorePatch) {
        mutateCommStore('antigravity', env, (snap, markDirty) => {
          const targetRep = snap.reports.find((r) => r.report_id === rep.report_id);
          if (targetRep) c.directStorePatch(targetRep, t.task_id);
          markDirty('reports');
        });
      }

      const beforeSnap = readCommStoreSnapshot('chatgpt', env).snapshot;
      const beforeEvents = beforeSnap.events.length;

      assert.throws(
        () =>
          submitReview('chatgpt', {
            project_id: 'p-neg',
            task_id: t.task_id,
            report_id: rep.report_id,
            review_decision: 'ACCEPTED',
            review_summary: 'Should reject'
          }, env),
        (err) => err && err.code === 'INVALID_REVIEW_EVIDENCE',
        `Expected INVALID_REVIEW_EVIDENCE for ${c.name}`
      );

      // 14. Verify task status, review history, and events remain unchanged
      const afterSnap = readCommStoreSnapshot('chatgpt', env).snapshot;
      const afterTask = afterSnap.tasks.find((x) => x.task_id === t.task_id);
      assert.equal(afterTask.status, 'WAITING_FOR_REVIEW', `${c.name}: task status must stay WAITING_FOR_REVIEW`);
      assert.equal(afterSnap.reviews.length, 0, `${c.name}: no review created`);
      assert.equal(afterSnap.events.length, beforeEvents, `${c.name}: no completion event created`);
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // 12. Valid CHANGES_REQUIRED with failed checks -> preserved (READY)
  {
    const storeDir = makeTempStoreDir('devbridge-mcp-cr-');
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
    try {
      registerAuthorizedProject({
        project_id: 'p-cr',
        project_name: 'CR',
        project_description: 'CR',
        requirements: ['REQ-1', 'REQ-2'],
        approved_workspace_ref: 'phase2/test-workspace/mcp-cov-test',
        brief_revision: 1,
        brief_hash: HASH_A
      }, env);
      const planIdCr = submitPlan('chatgpt', { project_id: 'p-cr', title: 'Plan', summary: 'Plan', steps: ['Step 1'] }, env).plan.plan_id;
      const t = createTask('chatgpt', {
        project_id: 'p-cr',
        plan_id: planIdCr,
        title: 'Task',
        instructions: 'Do',
        acceptance_criteria: ['Pass'],
        requirement_ids: ['REQ-1', 'REQ-2'],
        brief_revision: 1
      }, env).task;
      claimTask('antigravity', 's1', { project_id: 'p-cr', task_id: t.task_id }, env);
      updateTaskStatus('antigravity', 's1', { project_id: 'p-cr', task_id: t.task_id, status: 'IN_PROGRESS' }, env);
      updateTaskStatus('antigravity', 's1', { project_id: 'p-cr', task_id: t.task_id, status: 'TESTING' }, env);
      const rep = submitReport('antigravity', 's1', {
        project_id: 'p-cr',
        task_id: t.task_id,
        implementation_summary: 'Partial',
        test_results: '1 failed',
        passed_tests: 1,
        failed_tests: 1,
        completion_status: 'READY_FOR_REVIEW',
        evidence: {
          briefRevision: 1,
          briefHash: HASH_A,
          requirementChecks: [
            makeMcpCheck(t.task_id, 'REQ-1'),
            makeMcpCheck(t.task_id, 'REQ-2', { passed: false, exitCode: 1 })
          ]
        }
      }, env).report;
      const rev = submitReview('chatgpt', {
        project_id: 'p-cr',
        task_id: t.task_id,
        report_id: rep.report_id,
        review_decision: 'CHANGES_REQUIRED',
        review_summary: 'Fix REQ-2',
        requested_corrections: ['Fix REQ-2']
      }, env);
      assert.equal(rev.task.status, 'READY');
      assert.equal(rev.review.review_decision, 'CHANGES_REQUIRED');
    } finally {
      fs.rmSync(storeDir, { recursive: true, force: true });
    }
  }

  // 13. Legitimate legacy task without assigned requirement IDs -> preserved (COMPLETED)
  {
    const fx = setupMcpReviewFixture({ requirementIds: [] });
    try {
      const rev = submitReview('chatgpt', {
        project_id: fx.projId,
        task_id: fx.taskId,
        report_id: fx.reportId,
        review_decision: 'ACCEPTED',
        review_summary: 'Legacy task accepted'
      }, fx.env);
      assert.equal(rev.task.status, 'COMPLETED');
    } finally {
      fs.rmSync(fx.storeDir, { recursive: true, force: true });
    }
  }
});
