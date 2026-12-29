import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { isolatedTestPair, workspaceMatchesProject } from '../communication/workspace-binding.js';
import { submitReview, validateReviewEvidence } from '../communication/review-service.js';
import type { ReviewDecision } from '../communication/schemas.js';
import { loadAuthoritativeProposalEvidence, prepareReviewPayload, restrictedReview } from '../runtime/restricted-actions.js';
import { resolveSharedStoreLocation } from '../storage/shared-store-path.js';
import { readCommStoreSnapshot } from '../storage/shared-store.js';
import { PersistentDedupStore, resolveCodexExecutable } from './codex-exec-helper.js';
import { DevBridgeStoreWatcher, type WatcherNotification } from './store-watcher.js';

export interface ReviewDecisionResult {
  reviewDecision: ReviewDecision;
  reviewSummary: string;
  requestedCorrections?: string[];
  reviewKey?: string;
}

export interface AutoReviewContext {
  projectId: string;
  taskId: string;
  reportId: string;
  attemptNumber: number;
  storeDir: string;
  workspaceDir: string;
  task: Record<string, unknown>;
  report: Record<string, unknown>;
}

export interface AutoReviewRunOutcome {
  status: 'REVIEWED' | 'SKIPPED' | 'ERROR';
  reason?: string;
  projectId: string;
  taskId: string;
  reportId: string;
  decision?: ReviewDecision;
  taskStatus?: string;
  projectCompleted?: boolean;
  projectStatus?: string;
}

export interface AutoReviewDispatcherOptions {
  env?: Record<string, string | undefined>;
  workspaceDir: string;
  codexExecutable?: string;
  timeoutMs?: number;
  debounceMs?: number;
  maxSweepIntervalMs?: number;
  dedupStatePath?: string;
  notifyOnStartup?: boolean;
  logger?: StderrLogger;
  /**
   * Explicitly permits running in an isolated local custom-test-store without
   * production billing/approval callbacks. Never set this in production.
   */
  allowUnbilledLocalTest?: boolean;
  /** Optional authorization gate (project approval, budget, ownership). Fail-closed when omitted unless allowUnbilledLocalTest is true. */
  isAuthorized?: (ctx: AutoReviewContext) => boolean | Promise<boolean>;
  /** Optional idempotent billing hook (300 credits review stage). Fail-closed when omitted unless allowUnbilledLocalTest is true. */
  chargeReview?: (ctx: AutoReviewContext, idempotencyKey: string) => boolean | Promise<boolean>;
  /** Optional reviewer implementation override (tests/doubles). Defaults to restrictedReview(). */
  reviewFn?: (ctx: AutoReviewContext) => Promise<ReviewDecisionResult>;
  onOutcome?: (outcome: AutoReviewRunOutcome) => void | Promise<void>;
}

/**
 * Event-driven automatic ChatGPT review dispatcher wired to DevBridgeStoreWatcher.
 * - Zero AI calls when no WAITING_FOR_REVIEW eligible report exists.
 * - Persistent deduplication (task_id:report_id) prevents duplicate reviews and billing across restarts.
 * - Reuses restrictedReview() with authoritative proposal-receipts.json evidence and storeDir.
 * - Commits decisions through submitReview(), unlocking dependent work or auto-completing the project.
 */
export class AutoReviewDispatcher {
  private readonly env: Record<string, string | undefined>;
  private readonly storeDir: string;
  private readonly workspaceDir: string;
  private readonly codexExecutable?: string;
  private readonly timeoutMs: number;
  private readonly logger: StderrLogger;
  private readonly dedup: PersistentDedupStore;
  private readonly isAuthorized?: AutoReviewDispatcherOptions['isAuthorized'];
  private readonly chargeReview?: AutoReviewDispatcherOptions['chargeReview'];
  private readonly allowUnbilledLocalTest: boolean;
  private readonly reviewFn?: AutoReviewDispatcherOptions['reviewFn'];
  private readonly onOutcome?: AutoReviewDispatcherOptions['onOutcome'];
  private readonly watcher: DevBridgeStoreWatcher;
  private readonly lockDir: string;
  private readonly inFlightKeys = new Set<string>();
  private readonly inFlightPromises = new Set<Promise<unknown>>();

  public constructor(options: AutoReviewDispatcherOptions) {
    this.env = { ...(options.env ?? process.env) };
    const loc = resolveSharedStoreLocation(this.env);
    this.storeDir = loc.storeRoot;
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.codexExecutable = options.codexExecutable;
    this.timeoutMs = Math.max(5_000, Math.min(300_000, options.timeoutMs ?? 120_000));
    this.logger = options.logger ?? createStderrLogger('devbridge-auto-review');
    this.dedup = new PersistentDedupStore(
      options.dedupStatePath ?? path.join(this.storeDir, 'review-dedup.json')
    );
    this.lockDir = path.join(this.storeDir, 'review-locks');
    this.allowUnbilledLocalTest = Boolean(
      options.allowUnbilledLocalTest === true && !options.isAuthorized && !options.chargeReview &&
      isolatedTestPair(this.env, this.workspaceDir)
    );
    this.isAuthorized = options.isAuthorized;
    this.chargeReview = options.chargeReview;
    this.reviewFn = options.reviewFn;
    this.onOutcome = options.onOutcome;

    this.watcher = new DevBridgeStoreWatcher({
      env: this.env,
      debounceMs: options.debounceMs ?? 100,
      maxSweepIntervalMs: options.maxSweepIntervalMs ?? 30_000,
      notifyOnStartup: options.notifyOnStartup ?? true,
      logger: this.logger,
      onNotification: (n) => {
        void this.handleNotification(n);
      },
      onError: (err) => this.logger.warn('auto_review_watcher_error', { message: err.message })
    });
  }

  public start(): void {
    void this.watcher.start().catch(() => this.logger.warn('auto_review_start_failed', {}));
  }

  public stop(): void {
    this.watcher.stop();
  }

  public async awaitIdle(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightPromises));
    }
  }

  public async handleNotification(
    notification: WatcherNotification
  ): Promise<AutoReviewRunOutcome | null> {
    if (notification.notification_type !== 'TASK_WAITING_FOR_REVIEW') return null;
    if (!notification.related_report_id) return null;

    const dedupKey = `${notification.task_id}:${notification.related_report_id}`;
    if (this.dedup.has(dedupKey) || this.inFlightKeys.has(dedupKey)) {
      return null;
    }

    this.inFlightKeys.add(dedupKey);
    const run = this.executeReview(notification, dedupKey);
    this.inFlightPromises.add(run);
    try {
      return await run;
    } finally {
      this.inFlightKeys.delete(dedupKey);
      this.inFlightPromises.delete(run);
    }
  }

  private async emit(outcome: AutoReviewRunOutcome): Promise<AutoReviewRunOutcome> {
    if (outcome.status !== 'REVIEWED') this.logger.warn('auto_review_deferred', { ...outcome });
    try { await this.onOutcome?.(outcome); }
    catch { this.logger.warn('auto_review_notification_failed', {}); }
    return outcome;
  }

  private async executeReview(
    n: WatcherNotification,
    dedupKey: string
  ): Promise<AutoReviewRunOutcome> {
    const base = {
      projectId: n.project_id,
      taskId: n.task_id,
      reportId: n.related_report_id!
    };
    const defer = (reason:string) => this.emit({ ...base, status:'SKIPPED', reason });
    const digest = createHash('sha256').update(dedupKey).digest('hex');
    const lockPath = path.join(this.lockDir, digest + '.lock');
    let fd: number | undefined;
    let unresolved = false;
    try {
      if ((!this.isAuthorized || !this.chargeReview) && !this.allowUnbilledLocalTest)
        return await defer('AUTHORIZATION_OR_BILLING_REQUIRED');
      fs.mkdirSync(this.lockDir, { recursive: true });
      try { fd = fs.openSync(lockPath, 'wx', 0o600); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return await defer('CONCURRENT_REVIEW_LOCKED');
        throw err;
      }
      const key = 'rev_auto_' + digest;
      fs.writeFileSync(fd,JSON.stringify({pid:process.pid,dedupKey,idempotencyKey:key,startedAt:new Date().toISOString()}));
      fs.fsyncSync(fd);

      // Resolve task, project and report from ONE snapshot after obtaining the exclusive lock.
      const load = () => {
        const snap = readCommStoreSnapshot('chatgpt',this.env).snapshot;
        const project = snap.projects.find(p => p.project_id === base.projectId);
        const task = snap.tasks.find(t => t.project_id === base.projectId && t.task_id === base.taskId);
        const report = snap.reports.find(r => r.project_id === base.projectId &&
          r.task_id === base.taskId && r.report_id === base.reportId);
        if (!project || project.project_status !== 'ACTIVE' || !task || !report ||
            task.status !== 'WAITING_FOR_REVIEW' || task.related_report_id !== report.report_id ||
            task.attempt_number !== n.attempt_number || report.attempt_number !== task.attempt_number ||
            report.completion_status !== 'READY_FOR_REVIEW' ||
            snap.reviews.some(r => r.report_id === base.reportId && r.task_id === base.taskId) ||
            !workspaceMatchesProject(this.env,this.workspaceDir,project,snap.projects) ||
            (this.allowUnbilledLocalTest && !isolatedTestPair(this.env,this.workspaceDir))) return null;
        return {project,task,report};
      };
      const current = load();
      if (!current) return await defer('STALE_OR_UNBOUND_REVIEW');
      const {project,task,report} = current;
      const ctx: AutoReviewContext = { ...base, attemptNumber: task.attempt_number,
        storeDir: this.storeDir, workspaceDir: this.workspaceDir,
        task: {...task,brief_hash:project.brief_hash,brief_revision:task.brief_revision ?? project.brief_revision ?? 1},
        report };
      const evidence = () => {
        const id = report.evidence?.proposal_id;
        if (typeof id !== 'string' || report.failed_tests !== 0 || report.passed_tests < 1) return null;
        const ev = loadAuthoritativeProposalEvidence({ ...base, attemptNumber:task.attempt_number,
          proposalId:id,storeDir:this.storeDir,workspace:this.workspaceDir });
        const targets = new Set(task.target_files?.map(f => path.normalize(f)));
        if (!ev.authoritative || !ev.verificationOutput?.trim() ||
            !ev.promotedFiles?.every(f => targets.has(path.normalize(f))) ||
            (ev.testFile && !targets.has(path.normalize(ev.testFile))) ||
            (project.brief_hash && project.brief_hash !== ev.briefHash) ||
            (ev.briefRevision !== undefined && ev.briefRevision !== ctx.task.brief_revision) ||
            (report.source_fingerprint && ev.sourceFingerprint !== report.source_fingerprint) ||
            (project.brief_revision && task.brief_revision && project.brief_revision !== task.brief_revision)) return null;
        return ev;
      };
      const snapshot = JSON.stringify(current);
      if (this.isAuthorized && await this.isAuthorized(structuredClone(ctx)) !== true)
        return await defer('NOT_AUTHORIZED_OR_BUDGET');
      try { validateReviewEvidence(project,task,report); }
      catch { return await defer('INVALID_REVIEW_EVIDENCE'); }
      const verified = evidence();
      if (!verified) return await defer('VERIFIED_EXECUTION_REQUIRED');
      try {
        prepareReviewPayload(ctx.task,report,this.workspaceDir,{storeDir:this.storeDir,requireVerifiedExecution:true});
      } catch { return await defer('REVIEW_INPUT_UNAVAILABLE'); }
      const stable = () => JSON.stringify(load()) === snapshot && JSON.stringify(evidence()) === JSON.stringify(verified);
      if (!stable()) return await defer('STALE_OR_UNBOUND_REVIEW');

      // A definitive denial is safe to retry. After an uncertain external side
      // effect preserve the lock for reconciliation instead of paying twice.
      if (this.chargeReview) {
        unresolved = true;
        const billed = await this.chargeReview(structuredClone(ctx),key);
        if (billed !== true) {
          unresolved = billed !== false;
          return await defer('BILLING_REJECTED');
        }
        if (!stable()) return await defer('RECONCILIATION_REQUIRED');
      }
      unresolved = true;
      const decision = this.reviewFn ? await this.reviewFn(structuredClone(ctx))
        : await restrictedReview({executable:this.codexExecutable ?? resolveCodexExecutable(),timeoutMs:this.timeoutMs},
            ctx.task,report,this.workspaceDir,{storeDir:this.storeDir,requireVerifiedExecution:true});
      if (!stable()) return await defer('RECONCILIATION_REQUIRED');
      const submitted = submitReview('chatgpt',{
        project_id:base.projectId,task_id:base.taskId,report_id:base.reportId,
        review_decision:decision.reviewDecision,review_summary:decision.reviewSummary,
        requested_corrections:decision.requestedCorrections ?? [],idempotency_key:key
      }, this.env);
      unresolved = false;
      // Committed review records remain authoritative if the dedup cache cannot be saved.
      try { this.dedup.add(dedupKey); } catch { this.logger.warn('review_cache_write_failed',base); }
      return await this.emit({...base,status:'REVIEWED',decision:decision.reviewDecision,
        taskStatus:String(submitted.task?.status ?? ''),projectCompleted:Boolean(submitted.project_completed),
        projectStatus:String(submitted.project_status ?? '')});
    } catch {
      return await this.emit({...base,status:'ERROR',reason:unresolved ? 'RECONCILIATION_REQUIRED' : 'REVIEW_PREFLIGHT_FAILED'});
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { this.logger.warn('review_lock_close_failed',base); }
        if (!unresolved) {
          try { fs.unlinkSync(lockPath); } catch { this.logger.warn('review_lock_release_failed',base); }
        }
      }
    }
  }
}
