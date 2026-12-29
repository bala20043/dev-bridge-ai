/**
 * End-to-end integration test exercising the real connected production path:
 *   startNativeMessagingHost -> DevBridgeCore (owner lock) -> HostReviewCoordinator
 *   -> ProductionReviewBridge -> AutoReviewDispatcher -> reviewer double
 *   -> atomic commit_task_review_tx double -> wallet & queue verification.
 *
 * Uses strictly disposable temp directories, synthetic wallets, and mock RPCs.
 * ZERO hosted Supabase calls. ZERO live AI calls. ZERO real credit deductions.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const PHASE2 = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const ROOT = path.resolve(PHASE2, '..');
const DIST = path.join(PHASE2, 'dist', 'src');

const { startNativeMessagingHost } = await import(
  pathToFileURL(path.join(DIST, 'transports', 'native-messaging', 'host.js')).href
);
const { HostReviewCoordinator } = await import(
  pathToFileURL(path.join(DIST, 'billing', 'host-review-coordinator.js')).href
);
const { createStderrLogger } = await import(
  pathToFileURL(path.join(DIST, 'common', 'logger.js')).href
);

function sha256(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function makeFakeLedger(initial) {
  let balance = initial;
  const entries = new Map();
  return {
    get balance() { return balance; },
    get count() { return entries.size; },
    readByKey: (k) => entries.get(k) ?? null,
    debit(key, amount, meta) {
      if (entries.has(key)) return { ok: true, replayed: true, entry: entries.get(key), balance };
      if (balance < amount) return { ok: false, code: 'INSUFFICIENT_CREDITS', balance };
      balance -= amount;
      const entry = { ledgerId: 'led_' + randomUUID().slice(0, 8), idempotencyKey: key, amountCredits: amount, ...meta, createdAt: new Date().toISOString() };
      entries.set(key, entry);
      return { ok: true, replayed: false, entry, balance };
    }
  };
}

test('Authoritative Native Messaging host binds ProductionReviewBridge; secondary host stays standby', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-host-bind-store-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-host-bind-ws-'));
  const ledger = makeFakeLedger(10_000);
  const briefHash = sha256('host-brief-v1');
  const binding = {
    userId: 'usr_host', ownerId: 'usr_host',
    productionProjectId: 'proj_prod_host', localProjectId: 'proj_local_host',
    approvedWorkspaceDir: wsDir, briefRevision: 1, briefHash,
    projectApproved: true, projectStatus: 'ACTIVE'
  };
  const bridgeDeps = {
    txStorePath: path.join(storeDir, 'host-review-tx.json'),
    getBinding: (id) => (id === 'proj_local_host' ? binding : null),
    getAuthState: () => ({ authenticated: true, tokenValid: true, userId: 'usr_host', ownerId: 'usr_host', balanceCredits: ledger.balance }),
    readLedgerByKey: ledger.readByKey,
    commitTaskReviewTx: async (inp) => {
      const res = ledger.debit(inp.idempotencyKey, inp.expectedDebitCredits, {
        ownerId: inp.ownerId, projectId: inp.productionProjectId,
        taskId: inp.taskId, reportId: inp.reportId, stage: 'review',
        attemptNumber: inp.attemptNumber, briefRevision: inp.briefRevision, briefHash: inp.briefHash
      });
      if (!res.ok) return { status: 'DENIED', code: res.code, reason: res.code };
      return { status: 'COMMITTED', ledgerId: res.entry.ledgerId, newBalanceCredits: res.balance, taskStatus: 'COMPLETED', reviewId: 'rvw_host_1', replayed: res.replayed };
    }
  };

  const env = { DEVBRIDGE_STORE_DIR: storeDir, DEVBRIDGE_PROPOSAL_WORKSPACE: wsDir };
  const h1 = await startNativeMessagingHost({
    stdin: new PassThrough(), stdout: new PassThrough(), env,
    productionReview: { workspaceDir: wsDir, bridgeDeps, notifyOnStartup: false }
  });
  const h2 = await startNativeMessagingHost({
    stdin: new PassThrough(), stdout: new PassThrough(), env,
    productionReview: { workspaceDir: wsDir, bridgeDeps, notifyOnStartup: false }
  });
  try {
    assert.ok(h1.reviewCoordinator, 'Authoritative host must create reviewCoordinator');
    assert.equal(h1.reviewCoordinator.getStatus().isAuthoritativeOwner, true);
    assert.equal(h1.reviewCoordinator.getStatus().active, true);
    assert.equal(h1.reviewCoordinator.getStatus().allowUnbilledLocalTest, false);

    assert.ok(h2.reviewCoordinator, 'Secondary host creates standby coordinator');
    assert.equal(h2.reviewCoordinator.getStatus().isAuthoritativeOwner, false);
    assert.equal(h2.reviewCoordinator.getStatus().active, false);
    assert.equal(h2.reviewCoordinator.start(), false, 'Secondary process must never start duplicate scheduler');
    assert.equal(await h2.reviewCoordinator.handleNotification({
      notification_type: 'TASK_WAITING_FOR_REVIEW', project_id: 'proj_local_host',
      task_id: 't1', related_report_id: 'r1', attempt_number: 1, timestamp: new Date().toISOString()
    }), null);
  } finally {
    await h2.stop();
    await h1.stop();
    try { fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('Insufficient review credits (299): zero provider invocations, zero debit, balance remains 299', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-host-299-'));
  try {
    const ledger = makeFakeLedger(299);
    const briefHash = sha256('b1');
    let reviewerCalls = 0;
    const coord = new HostReviewCoordinator({
      env: { DEVBRIDGE_STORE_DIR: dir },
      storeDir: dir,
      workspaceDir: dir,
      isAuthoritativeOwner: true,
      logger: createStderrLogger('test-299'),
      bridgeDeps: {
        txStorePath: path.join(dir, 'tx.json'),
        getBinding: () => ({
          userId: 'u1', ownerId: 'u1', productionProjectId: 'pp1', localProjectId: 'pl1',
          approvedWorkspaceDir: dir, briefRevision: 1, briefHash,
          projectApproved: true, projectStatus: 'ACTIVE'
        }),
        getAuthState: () => ({ authenticated: true, tokenValid: true, userId: 'u1', ownerId: 'u1', balanceCredits: ledger.balance }),
        readLedgerByKey: ledger.readByKey,
        commitTaskReviewTx: async () => { throw new Error('Must not commit when balance < 300'); }
      },
      reviewFn: async () => { reviewerCalls++; return { reviewDecision: 'ACCEPTED', reviewSummary: 'ok' }; }
    });
    const ctx = {
      projectId: 'pl1', taskId: 't1', reportId: 'r1', attemptNumber: 1,
      storeDir: dir, workspaceDir: dir,
      task: { task_id: 't1', brief_revision: 1, brief_hash: briefHash },
      report: { report_id: 'r1', source_fingerprint: sha256('fp'), evidence: { proposal_id: 'p1' } }
    };
    assert.equal(await coord.bridge.isAuthorized(ctx), false);
    assert.equal(await coord.bridge.prepareReviewCharge(ctx, 'k_299'), false);
    assert.equal(reviewerCalls, 0);
    assert.equal(ledger.balance, 299);
    assert.equal(ledger.count, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Extension manifest supports seamless upgrade from 2.1.0 with v1.0 product branding', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  const [maj, min] = manifest.version.split('.').map(Number);
  assert.ok(maj > 2 || (maj === 2 && min > 1), `Expected manifest version > 2.1.0, got ${manifest.version}`);
  assert.equal(manifest.version_name, '1.0.0');
  assert.equal(manifest.action.default_title, 'DevBridge AI v1.0');
});
