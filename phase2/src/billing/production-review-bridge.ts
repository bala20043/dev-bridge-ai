import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AutoReviewContext, ReviewDecisionResult } from '../watcher/auto-review-dispatcher.js';
import type { ReviewDecision } from '../communication/schemas.js';

export const STAGE_CREDIT_COSTS = Object.freeze({
  planning: 500,
  development: 1500,
  review: 300,
  verificationOnly: 0
});

export type ProductionTxState =
  | 'PREPARED'
  | 'SUBMITTING'
  | 'COMMITTED'
  | 'DENIED'
  | 'OUTCOME_UNKNOWN';

export interface ProductionProjectBinding {
  userId: string;
  ownerId: string;
  productionProjectId: string;
  localProjectId: string;
  approvedWorkspaceDir: string;
  briefRevision: number;
  briefHash: string;
  projectApproved: boolean;
  projectStatus: 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'ARCHIVED';
}

export interface ProductionAuthState {
  authenticated: boolean;
  tokenValid: boolean;
  userId: string;
  ownerId: string;
  balanceCredits: number;
}

export interface ProductionLedgerEntry {
  ledgerId: string;
  idempotencyKey: string;
  ownerId: string;
  projectId: string;
  taskId: string;
  reportId: string;
  stage: 'planning' | 'development' | 'review' | 'verification_only';
  amountCredits: number;
  attemptNumber: number;
  briefRevision: number;
  briefHash: string;
  createdAt: string;
}

export interface CommitTaskReviewTxInput {
  ownerId: string;
  productionProjectId: string;
  taskId: string;
  reportId: string;
  attemptNumber: number;
  briefRevision: number;
  briefHash: string;
  workspaceFingerprint: string;
  proposalId: string;
  reviewDecision: ReviewDecision;
  reviewSummary: string;
  requestedCorrections: string[];
  idempotencyKey: string;
  expectedDebitCredits: 300;
}

export type CommitTaskReviewTxResult =
  | {
      status: 'COMMITTED';
      ledgerId: string;
      newBalanceCredits: number;
      taskStatus: string;
      reviewId: string;
      replayed?: boolean;
    }
  | {
      status: 'DENIED';
      code: string;
      reason: string;
    }
  | {
      status: 'OUTCOME_UNKNOWN';
      code: string;
      reason: string;
    };

export interface PendingReviewTxRecord {
  idempotencyKey: string;
  state: ProductionTxState;
  ownerId: string;
  productionProjectId: string;
  localProjectId: string;
  taskId: string;
  reportId: string;
  attemptNumber: number;
  briefRevision: number;
  briefHash: string;
  expectedDebitCredits: number;
  ledgerId?: string;
  reviewId?: string;
  errorCode?: string;
  updatedAt: string;
}

export class DurableReviewTxStore {
  private readonly filePath: string;

  public constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  public loadAll(): Record<string, PendingReviewTxRecord> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  public get(idempotencyKey: string): PendingReviewTxRecord | null {
    return this.loadAll()[idempotencyKey] ?? null;
  }

  public upsert(record: PendingReviewTxRecord): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const all = this.loadAll();
    all[record.idempotencyKey] = record;
    const tmp = `${this.filePath}.tmp-${randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }
}

export interface FinalDeliveryReport {
  reportType: 'FINAL_DELIVERY_REPORT';
  reportId: string;
  productionProjectId: string;
  localProjectId: string;
  ownerId: string;
  completedTaskIds: string[];
  totalDebitedCredits: number;
  generatedAt: string;
  digest: string;
}

export interface ProductionReviewBridgeDeps {
  txStorePath: string;
  getBinding: (localProjectId: string) => ProductionProjectBinding | null | Promise<ProductionProjectBinding | null>;
  getAuthState: () => ProductionAuthState | null | Promise<ProductionAuthState | null>;
  readLedgerByKey: (idempotencyKey: string) => ProductionLedgerEntry | null | Promise<ProductionLedgerEntry | null>;
  commitTaskReviewTx: (input: CommitTaskReviewTxInput) => Promise<CommitTaskReviewTxResult>;
}

/**
 * Computes a collision-free idempotency key for a specific project/task/report/attempt.
 */
export function buildReviewIdempotencyKey(params: {
  productionProjectId: string;
  taskId: string;
  reportId: string;
  attemptNumber: number;
}): string {
  const digest = createHash('sha256')
    .update(
      `${params.productionProjectId}:${params.taskId}:${params.reportId}:${params.attemptNumber}`,
      'utf8'
    )
    .digest('hex');
  return `rev_tx_${digest}`;
}

/**
 * Production billing & authorization bridge for AutoReviewDispatcher.
 *
 * Key guarantees:
 * 1. Never trusts matching project names — requires explicit ProductionProjectBinding.
 * 2. Validates user ownership, approval, project status, auth freshness, and balance >= 300
 *    BEFORE any billable provider call.
 * 3. NEVER pre-debits 300 credits separately from commit_task_review_tx (zero double debit).
 * 4. Writes durable PREPARED -> SUBMITTING -> COMMITTED | DENIED | OUTCOME_UNKNOWN records.
 * 5. On OUTCOME_UNKNOWN (lost response / crash / 5xx), blocks automatic retry until read-only
 *    reconciliation resolves the outcome.
 * 6. Emits exactly one FINAL_DELIVERY_REPORT once every required task is COMPLETED.
 */
export class ProductionReviewBridge {
  private readonly deps: ProductionReviewBridgeDeps;
  private readonly txStore: DurableReviewTxStore;
  private readonly deliveryReports = new Map<string, FinalDeliveryReport>();

  public constructor(deps: ProductionReviewBridgeDeps) {
    this.deps = deps;
    this.txStore = new DurableReviewTxStore(deps.txStorePath);
  }

  public async isAuthorized(ctx: AutoReviewContext): Promise<boolean> {
    const binding = await this.deps.getBinding(ctx.projectId);
    if (!binding) return false;
    if (binding.localProjectId !== ctx.projectId) return false;
    if (!binding.projectApproved || binding.projectStatus !== 'ACTIVE') return false;
    if (path.resolve(binding.approvedWorkspaceDir) !== path.resolve(ctx.workspaceDir)) return false;

    const auth = await this.deps.getAuthState();
    if (!auth || !auth.authenticated || !auth.tokenValid) return false;
    if (auth.userId !== binding.userId || auth.ownerId !== binding.ownerId) return false;
    if (!Number.isInteger(auth.balanceCredits) || auth.balanceCredits < STAGE_CREDIT_COSTS.review) {
      return false;
    }

    const expectedRev = Number(ctx.task.brief_revision ?? binding.briefRevision);
    if (expectedRev !== binding.briefRevision) return false;
    const expectedHash = typeof ctx.task.brief_hash === 'string' ? ctx.task.brief_hash : binding.briefHash;
    if (expectedHash.toLowerCase() !== binding.briefHash.toLowerCase()) return false;

    return true;
  }

  /**
   * Reservation/pre-flight check for AutoReviewDispatcher.chargeReview().
   * Intentionally does NOT debit credits directly so commit_task_review_tx performs
   * the SINGLE authoritative atomic -300 debit.
   */
  public async prepareReviewCharge(ctx: AutoReviewContext, idempotencyKey: string): Promise<boolean> {
    const existing = this.txStore.get(idempotencyKey);
    if (existing) {
      if (existing.state === 'COMMITTED') return true;
      if (existing.state === 'SUBMITTING' || existing.state === 'OUTCOME_UNKNOWN') {
        throw new Error(`RECONCILIATION_REQUIRED: Transaction ${idempotencyKey} is ${existing.state}.`);
      }
      if (existing.state === 'DENIED') return false;
    }

    const binding = await this.deps.getBinding(ctx.projectId);
    const auth = await this.deps.getAuthState();
    if (!binding || !auth || !auth.authenticated || !auth.tokenValid) return false;
    if (auth.userId !== binding.userId || auth.ownerId !== binding.ownerId) return false;
    if (!binding.projectApproved || binding.projectStatus !== 'ACTIVE') return false;
    if (auth.balanceCredits < STAGE_CREDIT_COSTS.review) return false;

    // Check authoritative ledger for prior debit or owner mismatch.
    const priorLedger = await this.deps.readLedgerByKey(idempotencyKey);
    if (priorLedger) {
      if (priorLedger.ownerId !== binding.ownerId || priorLedger.projectId !== binding.productionProjectId) {
        this.txStore.upsert({
          idempotencyKey,
          state: 'DENIED',
          ownerId: binding.ownerId,
          productionProjectId: binding.productionProjectId,
          localProjectId: binding.localProjectId,
          taskId: ctx.taskId,
          reportId: ctx.reportId,
          attemptNumber: ctx.attemptNumber,
          briefRevision: binding.briefRevision,
          briefHash: binding.briefHash,
          expectedDebitCredits: STAGE_CREDIT_COSTS.review,
          errorCode: 'LEDGER_OWNER_MISMATCH',
          updatedAt: new Date().toISOString()
        });
        return false;
      }
      this.txStore.upsert({
        idempotencyKey,
        state: 'COMMITTED',
        ownerId: binding.ownerId,
        productionProjectId: binding.productionProjectId,
        localProjectId: binding.localProjectId,
        taskId: ctx.taskId,
        reportId: ctx.reportId,
        attemptNumber: ctx.attemptNumber,
        briefRevision: binding.briefRevision,
        briefHash: binding.briefHash,
        expectedDebitCredits: STAGE_CREDIT_COSTS.review,
        ledgerId: priorLedger.ledgerId,
        updatedAt: new Date().toISOString()
      });
      return true;
    }

    this.txStore.upsert({
      idempotencyKey,
      state: 'PREPARED',
      ownerId: binding.ownerId,
      productionProjectId: binding.productionProjectId,
      localProjectId: binding.localProjectId,
      taskId: ctx.taskId,
      reportId: ctx.reportId,
      attemptNumber: ctx.attemptNumber,
      briefRevision: binding.briefRevision,
      briefHash: binding.briefHash,
      expectedDebitCredits: STAGE_CREDIT_COSTS.review,
      updatedAt: new Date().toISOString()
    });
    return true;
  }

  public async commitReview(
    ctx: AutoReviewContext,
    decision: ReviewDecisionResult,
    idempotencyKey: string
  ): Promise<CommitTaskReviewTxResult> {
    const binding = await this.deps.getBinding(ctx.projectId);
    if (!binding) {
      return { status: 'DENIED', code: 'BINDING_MISSING', reason: 'Missing production project binding.' };
    }
    const existing = this.txStore.get(idempotencyKey);
    if (existing?.state === 'COMMITTED') {
      return {
        status: 'COMMITTED',
        ledgerId: existing.ledgerId ?? '',
        newBalanceCredits: -1,
        taskStatus: decision.reviewDecision === 'ACCEPTED' ? 'COMPLETED' : 'READY',
        reviewId: existing.reviewId ?? '',
        replayed: true
      };
    }
    if (existing?.state === 'OUTCOME_UNKNOWN' || existing?.state === 'SUBMITTING') {
      return {
        status: 'OUTCOME_UNKNOWN',
        code: 'RECONCILIATION_REQUIRED',
        reason: `Transaction ${idempotencyKey} requires read-only reconciliation before retry.`
      };
    }

    const baseRecord: PendingReviewTxRecord = {
      idempotencyKey,
      state: 'SUBMITTING',
      ownerId: binding.ownerId,
      productionProjectId: binding.productionProjectId,
      localProjectId: binding.localProjectId,
      taskId: ctx.taskId,
      reportId: ctx.reportId,
      attemptNumber: ctx.attemptNumber,
      briefRevision: binding.briefRevision,
      briefHash: binding.briefHash,
      expectedDebitCredits: STAGE_CREDIT_COSTS.review,
      updatedAt: new Date().toISOString()
    };
    this.txStore.upsert(baseRecord);

    const ev = (ctx.report.evidence ?? {}) as Record<string, unknown>;
    const proposalId = typeof ev.proposal_id === 'string' ? ev.proposal_id : '';
    const workspaceFingerprint =
      typeof ctx.report.source_fingerprint === 'string' ? ctx.report.source_fingerprint : '';

    let res: CommitTaskReviewTxResult;
    try {
      res = await this.deps.commitTaskReviewTx({
        ownerId: binding.ownerId,
        productionProjectId: binding.productionProjectId,
        taskId: ctx.taskId,
        reportId: ctx.reportId,
        attemptNumber: ctx.attemptNumber,
        briefRevision: binding.briefRevision,
        briefHash: binding.briefHash,
        workspaceFingerprint,
        proposalId,
        reviewDecision: decision.reviewDecision,
        reviewSummary: decision.reviewSummary,
        requestedCorrections: decision.requestedCorrections ?? [],
        idempotencyKey,
        expectedDebitCredits: STAGE_CREDIT_COSTS.review
      });
    } catch (err) {
      res = {
        status: 'OUTCOME_UNKNOWN',
        code: 'RPC_TRANSPORT_ERROR',
        reason: err instanceof Error ? err.message : String(err)
      };
    }

    if (res.status === 'COMMITTED') {
      this.txStore.upsert({
        ...baseRecord,
        state: 'COMMITTED',
        ledgerId: res.ledgerId,
        reviewId: res.reviewId,
        updatedAt: new Date().toISOString()
      });
    } else if (res.status === 'DENIED') {
      this.txStore.upsert({
        ...baseRecord,
        state: 'DENIED',
        errorCode: res.code,
        updatedAt: new Date().toISOString()
      });
    } else {
      this.txStore.upsert({
        ...baseRecord,
        state: 'OUTCOME_UNKNOWN',
        errorCode: res.code,
        updatedAt: new Date().toISOString()
      });
    }
    return res;
  }

  public async reconcileTransaction(idempotencyKey: string): Promise<'COMMITTED' | 'NOT_FOUND' | 'OWNER_MISMATCH'> {
    const rec = this.txStore.get(idempotencyKey);
    const ledger = await this.deps.readLedgerByKey(idempotencyKey);
    if (!ledger) return 'NOT_FOUND';
    if (rec && (ledger.ownerId !== rec.ownerId || ledger.projectId !== rec.productionProjectId)) {
      return 'OWNER_MISMATCH';
    }
    this.txStore.upsert({
      idempotencyKey,
      state: 'COMMITTED',
      ownerId: ledger.ownerId,
      productionProjectId: ledger.projectId,
      localProjectId: rec?.localProjectId ?? ledger.projectId,
      taskId: ledger.taskId,
      reportId: ledger.reportId,
      attemptNumber: ledger.attemptNumber,
      briefRevision: ledger.briefRevision,
      briefHash: ledger.briefHash,
      expectedDebitCredits: STAGE_CREDIT_COSTS.review,
      ledgerId: ledger.ledgerId,
      updatedAt: new Date().toISOString()
    });
    return 'COMMITTED';
  }

  public getOrCreateFinalDeliveryReport(params: {
    productionProjectId: string;
    localProjectId: string;
    ownerId: string;
    completedTaskIds: string[];
    totalDebitedCredits: number;
  }): FinalDeliveryReport {
    const existing = this.deliveryReports.get(params.productionProjectId);
    if (existing) return existing;
    const sorted = [...params.completedTaskIds].sort();
    const digest = createHash('sha256')
      .update(`${params.productionProjectId}:${params.ownerId}:${sorted.join(',')}:${params.totalDebitedCredits}`)
      .digest('hex');
    const report: FinalDeliveryReport = {
      reportType: 'FINAL_DELIVERY_REPORT',
      reportId: `fdr_${digest.slice(0, 16)}`,
      productionProjectId: params.productionProjectId,
      localProjectId: params.localProjectId,
      ownerId: params.ownerId,
      completedTaskIds: sorted,
      totalDebitedCredits: params.totalDebitedCredits,
      generatedAt: new Date().toISOString(),
      digest
    };
    this.deliveryReports.set(params.productionProjectId, report);
    return report;
  }
}
