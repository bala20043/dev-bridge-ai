import { createHash } from 'node:crypto';
import path from 'node:path';
import type { StderrLogger } from '../common/logger.js';
import {
  AutoReviewDispatcher,
  type AutoReviewContext,
  type AutoReviewRunOutcome,
  type ReviewDecisionResult
} from '../watcher/auto-review-dispatcher.js';
import {
  ProductionReviewBridge,
  STAGE_CREDIT_COSTS,
  type CommitTaskReviewTxResult,
  type ProductionReviewBridgeDeps
} from './production-review-bridge.js';

export interface HostReviewCoordinatorOptions {
  env: Record<string, string | undefined>;
  storeDir: string;
  workspaceDir: string;
  isAuthoritativeOwner: boolean;
  logger: StderrLogger;
  bridgeDeps: ProductionReviewBridgeDeps;
  /** Optional reviewer override for offline tests. Defaults to restrictedReview inside AutoReviewDispatcher. */
  reviewFn?: (ctx: AutoReviewContext) => Promise<ReviewDecisionResult>;
  codexExecutable?: string;
  debounceMs?: number;
  maxSweepIntervalMs?: number;
  notifyOnStartup?: boolean;
  onOutcome?: (outcome: AutoReviewRunOutcome) => void | Promise<void>;
  onCommitResult?: (ctx: AutoReviewContext, commit: CommitTaskReviewTxResult) => void | Promise<void>;
}

/**
 * Authoritative runtime owner coordinator binding ProductionReviewBridge to
 * AutoReviewDispatcher inside the authenticated Native Messaging host.
 *
 * Guarantees:
 * - Only the process holding the runtime owner lock may start production automatic review.
 * - Secondary MCP/host processes cannot spawn duplicate review schedulers.
 * - Every review passes pre-flight authorization & ledger checks before invoking the reviewer.
 * - prepareReviewCharge() never pre-debits; commitReview() commits the single atomic -300 tx.
 * - Denied or OUTCOME_UNKNOWN transactions halt cleanly without duplicate debits or false success.
 * - Access tokens are never passed into MCP tool arguments, prompts, logs, or durable records.
 */
export class HostReviewCoordinator {
  public readonly bridge: ProductionReviewBridge;
  private readonly dispatcher: AutoReviewDispatcher | null;
  private readonly isAuthoritativeOwner: boolean;
  private readonly logger: StderrLogger;
  private started = false;

  public constructor(options: HostReviewCoordinatorOptions) {
    this.isAuthoritativeOwner = options.isAuthoritativeOwner;
    this.logger = options.logger;
    this.bridge = new ProductionReviewBridge(options.bridgeDeps);

    if (!this.isAuthoritativeOwner) {
      this.dispatcher = null;
      this.logger.info('host_review_coordinator_standby', {
        reason: 'NOT_AUTHORITATIVE_OWNER',
        stageReviewCostCredits: STAGE_CREDIT_COSTS.review
      });
      return;
    }

    const baseReviewFn = options.reviewFn;
    this.dispatcher = new AutoReviewDispatcher({
      env: options.env,
      workspaceDir: path.resolve(options.workspaceDir),
      codexExecutable: options.codexExecutable,
      debounceMs: options.debounceMs,
      maxSweepIntervalMs: options.maxSweepIntervalMs,
      notifyOnStartup: options.notifyOnStartup ?? false,
      logger: options.logger,
      allowUnbilledLocalTest: false,
      isAuthorized: async (ctx) => {
        return await this.bridge.isAuthorized(ctx);
      },
      chargeReview: async (ctx, idempotencyKey) => {
        // Authorization + durable PREPARED record only — zero separate pre-debit!
        return await this.bridge.prepareReviewCharge(ctx, idempotencyKey);
      },
      reviewFn: baseReviewFn
        ? async (ctx) => {
            const decision = await baseReviewFn(ctx);
            const idempotencyKey = computeKeyForCtx(ctx);
            const commit = await this.bridge.commitReview(ctx, decision, idempotencyKey);
            await options.onCommitResult?.(ctx, commit);
            if (commit.status !== 'COMMITTED') {
              throw new Error(
                commit.status === 'OUTCOME_UNKNOWN'
                  ? `RECONCILIATION_REQUIRED:${commit.code}`
                  : `REVIEW_COMMIT_DENIED:${commit.code}`
              );
            }
            return decision;
          }
        : undefined,
      onOutcome: options.onOutcome
    });
  }

  public start(): boolean {
    if (!this.isAuthoritativeOwner || !this.dispatcher || this.started) return false;
    this.dispatcher.start();
    this.started = true;
    this.logger.info('host_review_coordinator_started', {
      ownerLockHeld: true,
      allowUnbilledLocalTest: false,
      stageReviewCostCredits: STAGE_CREDIT_COSTS.review
    });
    return true;
  }

  public stop(): void {
    if (!this.dispatcher || !this.started) return;
    this.dispatcher.stop();
    this.started = false;
    this.logger.info('host_review_coordinator_stopped', {});
  }

  public async awaitIdle(): Promise<void> {
    if (!this.dispatcher) return;
    await this.dispatcher.awaitIdle();
  }

  public async handleNotification(
    notification: Parameters<AutoReviewDispatcher['handleNotification']>[0]
  ): Promise<AutoReviewRunOutcome | null> {
    if (!this.isAuthoritativeOwner || !this.dispatcher) {
      return null;
    }
    return await this.dispatcher.handleNotification(notification);
  }

  public getStatus() {
    return {
      isAuthoritativeOwner: this.isAuthoritativeOwner,
      started: this.started,
      active: Boolean(this.dispatcher && this.started),
      allowUnbilledLocalTest: false,
      stageReviewCostCredits: STAGE_CREDIT_COSTS.review
    };
  }
}

function computeKeyForCtx(ctx: AutoReviewContext): string {
  const dedupKey = `${ctx.taskId}:${ctx.reportId}`;
  return `rev_tx_${sha256Hex(`${ctx.projectId}:${dedupKey}:${ctx.attemptNumber}`)}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
