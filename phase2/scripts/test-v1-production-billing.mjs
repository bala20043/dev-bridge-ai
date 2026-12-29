/**
 * Permanent zero-real-credit regression suite for DevBridge AI v1.0
 * Production Billing Bridge, Review Reconciliation, Ownership, Replay,
 * Multi-Task Ledger, FINAL_DELIVERY_REPORT, and Release Version Consistency.
 *
 * Uses strictly synthetic wallets, disposable temp directories, and mock RPCs.
 * ZERO hosted Supabase calls. ZERO live AI calls. ZERO real credit deductions.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const PHASE2 = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const ROOT = path.resolve(PHASE2, '..');
const DIST = path.join(PHASE2, 'dist', 'src');

const {
  ProductionReviewBridge,
  STAGE_CREDIT_COSTS,
  buildReviewIdempotencyKey
} = await import(pathToFileURL(path.join(DIST, 'billing', 'production-review-bridge.js')).href);

function sha256(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function makeFakeLedger(initialBalance = 10_000) {
  let balance = initialBalance;
  const entries = new Map(); // idempotencyKey -> entry
  return {
    get balance() { return balance; },
    get entries() { return [...entries.values()]; },
    readByKey: (key) => entries.get(key) ?? null,
    debitStage({ idempotencyKey, ownerId, projectId, taskId, reportId = '', stage, amount, attemptNumber = 1, briefRevision = 1, briefHash = '' }) {
      if (entries.has(idempotencyKey)) return { ok: true, replayed: true, balance, entry: entries.get(idempotencyKey) };
      if (amount < 0) return { ok: false, code: 'INVALID_AMOUNT', balance };
      if (balance < amount) return { ok: false, code: 'INSUFFICIENT_CREDITS', balance };
      balance -= amount;
      const entry = {
        ledgerId: 'led_' + randomUUID().slice(0, 8),
        idempotencyKey,
        ownerId,
        projectId,
        taskId,
        reportId,
        stage,
        amountCredits: amount,
        attemptNumber,
        briefRevision,
        briefHash,
        createdAt: new Date().toISOString()
      };
      entries.set(idempotencyKey, entry);
      return { ok: true, replayed: false, balance, entry };
    }
  };
}

function makeCtx(wsDir, overrides = {}) {
  const briefHash = sha256('brief-v1');
  return {
    projectId: 'proj_local_1',
    taskId: 'task_1',
    reportId: 'rep_1',
    attemptNumber: 1,
    storeDir: wsDir,
    workspaceDir: wsDir,
    task: { task_id: 'task_1', brief_revision: 1, brief_hash: briefHash },
    report: {
      report_id: 'rep_1',
      source_fingerprint: sha256('fp-1'),
      evidence: { proposal_id: 'prop_1' }
    },
    ...overrides
  };
}

test('Stage costs match exact specification (500 / 1500 / 300 / 0)', () => {
  assert.equal(STAGE_CREDIT_COSTS.planning, 500);
  assert.equal(STAGE_CREDIT_COSTS.development, 1500);
  assert.equal(STAGE_CREDIT_COSTS.review, 300);
  assert.equal(STAGE_CREDIT_COSTS.verificationOnly, 0);
});

test('Single-task simulated wallet: 10,000 -> 9,500 -> 8,000 -> 8,000 -> 7,700 + idempotent replay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-v1-bill-single-'));
  try {
    const ledger = makeFakeLedger(10_000);
    const briefHash = sha256('brief-v1');
    const binding = {
      userId: 'usr_1',
      ownerId: 'usr_1',
      productionProjectId: 'proj_prod_1',
      localProjectId: 'proj_local_1',
      approvedWorkspaceDir: dir,
      briefRevision: 1,
      briefHash,
      projectApproved: true,
      projectStatus: 'ACTIVE'
    };
    const auth = () => ({
      authenticated: true,
      tokenValid: true,
      userId: 'usr_1',
      ownerId: 'usr_1',
      balanceCredits: ledger.balance
    });

    const bridge = new ProductionReviewBridge({
      txStorePath: path.join(dir, 'review-tx.json'),
      getBinding: (id) => (id === 'proj_local_1' ? binding : null),
      getAuthState: auth,
      readLedgerByKey: ledger.readByKey,
      commitTaskReviewTx: async (inp) => {
        const res = ledger.debitStage({
          idempotencyKey: inp.idempotencyKey,
          ownerId: inp.ownerId,
          projectId: inp.productionProjectId,
          taskId: inp.taskId,
          reportId: inp.reportId,
          stage: 'review',
          amount: inp.expectedDebitCredits,
          attemptNumber: inp.attemptNumber,
          briefRevision: inp.briefRevision,
          briefHash: inp.briefHash
        });
        if (!res.ok) return { status: 'DENIED', code: res.code, reason: res.code };
        return {
          status: 'COMMITTED',
          ledgerId: res.entry.ledgerId,
          newBalanceCredits: res.balance,
          taskStatus: inp.reviewDecision === 'ACCEPTED' ? 'COMPLETED' : 'READY',
          reviewId: 'rvw_1',
          replayed: res.replayed
        };
      }
    });

    assert.equal(ledger.balance, 10_000);
    // Planning (-500)
    ledger.debitStage({ idempotencyKey: 'plan_1', ownerId: 'usr_1', projectId: 'proj_prod_1', taskId: 't_plan', stage: 'planning', amount: 500 });
    assert.equal(ledger.balance, 9_500);
    // Development (-1500)
    ledger.debitStage({ idempotencyKey: 'dev_1', ownerId: 'usr_1', projectId: 'proj_prod_1', taskId: 'task_1', stage: 'development', amount: 1500 });
    assert.equal(ledger.balance, 8_000);
    // Verification-only (0)
    ledger.debitStage({ idempotencyKey: 'ver_1', ownerId: 'usr_1', projectId: 'proj_prod_1', taskId: 'task_1', stage: 'verification_only', amount: 0 });
    assert.equal(ledger.balance, 8_000);

    // Review authorize + prepare (MUST NOT pre-debit!)
    const ctx = makeCtx(dir);
    const key = buildReviewIdempotencyKey({ productionProjectId: 'proj_prod_1', taskId: 'task_1', reportId: 'rep_1', attemptNumber: 1 });
    assert.equal(await bridge.isAuthorized(ctx), true);
    assert.equal(await bridge.prepareReviewCharge(ctx, key), true);
    assert.equal(ledger.balance, 8_000, 'prepareReviewCharge must NOT pre-debit 300 credits');

    // Single authoritative commit_task_review_tx (-300)
    const c1 = await bridge.commitReview(ctx, { reviewDecision: 'ACCEPTED', reviewSummary: 'OK' }, key);
    assert.equal(c1.status, 'COMMITTED');
    assert.equal(ledger.balance, 7_700);

    // Replay same transaction -> balance MUST stay 7,700
    const c2 = await bridge.commitReview(ctx, { reviewDecision: 'ACCEPTED', reviewSummary: 'OK' }, key);
    assert.equal(c2.status, 'COMMITTED');
    assert.equal(c2.replayed, true);
    assert.equal(ledger.balance, 7_700);

    // Exactly one FINAL_DELIVERY_REPORT
    const r1 = bridge.getOrCreateFinalDeliveryReport({
      productionProjectId: 'proj_prod_1',
      localProjectId: 'proj_local_1',
      ownerId: 'usr_1',
      completedTaskIds: ['task_1'],
      totalDebitedCredits: 2_300
    });
    const r2 = bridge.getOrCreateFinalDeliveryReport({
      productionProjectId: 'proj_prod_1',
      localProjectId: 'proj_local_1',
      ownerId: 'usr_1',
      completedTaskIds: ['task_1'],
      totalDebitedCredits: 2_300
    });
    assert.equal(r1.reportId, r2.reportId);
    assert.equal(r1.digest, r2.digest);
    assert.equal(r1.reportType, 'FINAL_DELIVERY_REPORT');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Authorization rejects wrong owner, missing approval, expired auth, low credits, and workspace mismatch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-v1-bill-auth-'));
  try {
    const briefHash = sha256('brief-v1');
    const makeBridge = (bindingPatch = {}, authPatch = {}) =>
      new ProductionReviewBridge({
        txStorePath: path.join(dir, 'tx-' + randomUUID() + '.json'),
        getBinding: () => ({
          userId: 'usr_1', ownerId: 'usr_1',
          productionProjectId: 'proj_prod_1', localProjectId: 'proj_local_1',
          approvedWorkspaceDir: dir, briefRevision: 1, briefHash,
          projectApproved: true, projectStatus: 'ACTIVE',
          ...bindingPatch
        }),
        getAuthState: () => ({
          authenticated: true, tokenValid: true,
          userId: 'usr_1', ownerId: 'usr_1', balanceCredits: 1000,
          ...authPatch
        }),
        readLedgerByKey: () => null,
        commitTaskReviewTx: async () => ({ status: 'DENIED', code: 'SHOULD_NOT_CALL', reason: '' })
      });

    const ctx = makeCtx(dir);
    assert.equal(await makeBridge({}, { ownerId: 'usr_other' }).isAuthorized(ctx), false);
    assert.equal(await makeBridge({ projectApproved: false }).isAuthorized(ctx), false);
    assert.equal(await makeBridge({}, { tokenValid: false }).isAuthorized(ctx), false);
    assert.equal(await makeBridge({}, { balanceCredits: 299 }).isAuthorized(ctx), false);
    assert.equal(await makeBridge({ approvedWorkspaceDir: path.join(dir, 'other') }).isAuthorized(ctx), false);
    assert.equal(await makeBridge({ localProjectId: 'proj_mismatch' }).isAuthorized(ctx), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Lost RPC response enters OUTCOME_UNKNOWN, blocks duplicate debit, and reconciles read-only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-v1-bill-rec-'));
  try {
    const ledger = makeFakeLedger(1000);
    const briefHash = sha256('brief-v1');
    const binding = {
      userId: 'usr_1', ownerId: 'usr_1',
      productionProjectId: 'proj_prod_1', localProjectId: 'proj_local_1',
      approvedWorkspaceDir: dir, briefRevision: 1, briefHash,
      projectApproved: true, projectStatus: 'ACTIVE'
    };
    const key = buildReviewIdempotencyKey({ productionProjectId: 'proj_prod_1', taskId: 'task_1', reportId: 'rep_1', attemptNumber: 1 });
    let callCount = 0;

    const bridge = new ProductionReviewBridge({
      txStorePath: path.join(dir, 'review-tx.json'),
      getBinding: () => binding,
      getAuthState: () => ({ authenticated: true, tokenValid: true, userId: 'usr_1', ownerId: 'usr_1', balanceCredits: ledger.balance }),
      readLedgerByKey: ledger.readByKey,
      commitTaskReviewTx: async (inp) => {
        callCount++;
        // Simulate server committing debit then dropping HTTP response!
        ledger.debitStage({
          idempotencyKey: inp.idempotencyKey, ownerId: inp.ownerId,
          projectId: inp.productionProjectId, taskId: inp.taskId,
          reportId: inp.reportId, stage: 'review', amount: 300
        });
        throw new Error('socket hang up');
      }
    });

    const ctx = makeCtx(dir);
    assert.equal(await bridge.prepareReviewCharge(ctx, key), true);
    const res1 = await bridge.commitReview(ctx, { reviewDecision: 'ACCEPTED', reviewSummary: 'OK' }, key);
    assert.equal(res1.status, 'OUTCOME_UNKNOWN');
    assert.equal(ledger.balance, 700);

    // Retry MUST be blocked (no second RPC call, no second debit!)
    await assert.rejects(() => bridge.prepareReviewCharge(ctx, key), /RECONCILIATION_REQUIRED/);
    const res2 = await bridge.commitReview(ctx, { reviewDecision: 'ACCEPTED', reviewSummary: 'OK' }, key);
    assert.equal(res2.status, 'OUTCOME_UNKNOWN');
    assert.equal(callCount, 1);

    // Read-only reconciliation resolves state from authoritative ledger
    assert.equal(await bridge.reconcileTransaction(key), 'COMMITTED');
    assert.equal(ledger.balance, 700);
    const after = await bridge.commitReview(ctx, { reviewDecision: 'ACCEPTED', reviewSummary: 'OK' }, key);
    assert.equal(after.status, 'COMMITTED');
    assert.equal(after.replayed, true);
    assert.equal(callCount, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Multi-task project ledger integrity (planning 500 + 2×dev 1500 + 2×review 300 = 4,100)', async () => {
  const ledger = makeFakeLedger(10_000);
  ledger.debitStage({ idempotencyKey: 'p1', ownerId: 'u1', projectId: 'pr1', taskId: 'plan', stage: 'planning', amount: 500 });
  ledger.debitStage({ idempotencyKey: 'd1', ownerId: 'u1', projectId: 'pr1', taskId: 't1', stage: 'development', amount: 1500 });
  ledger.debitStage({ idempotencyKey: 'r1', ownerId: 'u1', projectId: 'pr1', taskId: 't1', stage: 'review', amount: 300 });
  ledger.debitStage({ idempotencyKey: 'd2', ownerId: 'u1', projectId: 'pr1', taskId: 't2', stage: 'development', amount: 1500 });
  ledger.debitStage({ idempotencyKey: 'r2', ownerId: 'u1', projectId: 'pr1', taskId: 't2', stage: 'review', amount: 300 });
  // Replay d1 -> zero extra debit
  ledger.debitStage({ idempotencyKey: 'd1', ownerId: 'u1', projectId: 'pr1', taskId: 't1', stage: 'development', amount: 1500 });
  assert.equal(ledger.entries.length, 5);
  assert.equal(ledger.balance, 5_900);
});

test('Release version consistency (1.0.0) and DEP0190 fix verified', () => {
  const setupCs = fs.readFileSync(path.join(ROOT, 'installer', 'windows', 'DevBridgeSetup.cs'), 'utf8');
  assert.match(setupCs, /public const string AppVersion = "1\.0\.0";/);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '2.2.0');
  assert.equal(manifest.version_name, '1.0.0');
  assert.equal(manifest.action.default_title, 'DevBridge AI v1.0');
  const buildMjs = fs.readFileSync(path.join(ROOT, 'installer', 'windows', 'build-installer.mjs'), 'utf8');
  assert.ok(!buildMjs.includes("shell: process.platform === 'win32'"), 'DEP0190 shell:true must be removed');
});
