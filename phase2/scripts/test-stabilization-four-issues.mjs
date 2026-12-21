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
    assert.equal(res.state, 'COMMIT_OUTCOME_UNKNOWN');
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

