import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { TaskRecord } from '../communication/schemas.js';
import { expireStaleTaskClaims } from '../communication/task-state-machine.js';
import {
  getCommStorePaths,
  mutateCommStore,
  readCommStoreSnapshot
} from '../storage/shared-store.js';

export type WatcherNotificationType =
  | 'TASK_READY'
  | 'TASK_WAITING_FOR_REVIEW'
  | 'TASK_BLOCKED';

export interface WatcherNotification {
  notification_id: string;
  notification_type: WatcherNotificationType;
  target_role: 'antigravity' | 'chatgpt';
  project_id: string;
  task_id: string;
  title: string;
  status: 'READY' | 'WAITING_FOR_REVIEW' | 'BLOCKED';
  priority: TaskRecord['priority'];
  attempt_number: number;
  related_report_id: string | null;
  latest_review_id: string | null;
  updated_at: string;
  detected_at: string;
  dedup_key: string;
}

export interface StoreWatcherOptions {
  env?: Record<string, string | undefined>;
  debounceMs?: number;
  maxSweepIntervalMs?: number;
  maxDedupEntries?: number;
  notifyOnStartup?: boolean;
  logger?: StderrLogger;
  onNotification?: (notification: WatcherNotification) => void | Promise<void>;
  onError?: (error: Error) => void;
}

const RELEVANT_STORE_FILES = new Set(['tasks.json', 'reports.json', 'reviews.json']);
const ACTIVE_CLAIM_STATUSES = new Set(['CLAIMED', 'IN_PROGRESS', 'TESTING']);

function toNotificationType(
  status: TaskRecord['status']
): { type: WatcherNotificationType; targetRole: 'antigravity' | 'chatgpt' } | null {
  if (status === 'READY') {
    return { type: 'TASK_READY', targetRole: 'antigravity' };
  }
  if (status === 'WAITING_FOR_REVIEW') {
    return { type: 'TASK_WAITING_FOR_REVIEW', targetRole: 'chatgpt' };
  }
  if (status === 'BLOCKED') {
    return { type: 'TASK_BLOCKED', targetRole: 'chatgpt' };
  }
  return null;
}

function buildDedupKey(task: TaskRecord): string {
  return `${task.task_id}:${task.status}:${task.attempt_number}:${task.updated_at}`;
}

export function hasExpiredActiveClaim(tasks: readonly TaskRecord[], nowMs: number): boolean {
  return tasks.some(
    (t) =>
      ACTIVE_CLAIM_STATUSES.has(t.status) &&
      typeof t.claim_expiry === 'string' &&
      !Number.isNaN(Date.parse(t.claim_expiry)) &&
      nowMs >= Date.parse(t.claim_expiry)
  );
}

export function findEarliestActiveClaimExpiryMs(tasks: readonly TaskRecord[]): number | null {
  let earliest: number | null = null;
  for (const t of tasks) {
    if (!ACTIVE_CLAIM_STATUSES.has(t.status) || !t.claim_expiry) continue;
    const expiryMs = Date.parse(t.claim_expiry);
    if (!Number.isNaN(expiryMs) && (earliest === null || expiryMs < earliest)) {
      earliest = expiryMs;
    }
  }
  return earliest;
}

/**
 * Lightweight, debounced local shared-store watcher.
 * Uses fs.watch + adaptive next-expiry timer (no tight polling loops),
 * preserves file locking via readCommStoreSnapshot/mutateCommStore,
 * and deduplicates READY / WAITING_FOR_REVIEW / BLOCKED notifications.
 */
export class DevBridgeStoreWatcher {
  private readonly env: Record<string, string | undefined>;
  private readonly debounceMs: number;
  private readonly maxSweepIntervalMs: number;
  private readonly maxDedupEntries: number;
  private readonly notifyOnStartup: boolean;
  private readonly logger: StderrLogger;
  private readonly onNotification?: (notification: WatcherNotification) => void | Promise<void>;
  private readonly onError?: (error: Error) => void;

  private readonly emittedKeys = new Set<string>();
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;
  private scanning = false;
  private rescanRequested = false;
  private activeScanPromise: Promise<WatcherNotification[]> | null = null;

  public constructor(options: StoreWatcherOptions = {}) {
    this.env = options.env ?? process.env;
    this.debounceMs = Math.max(20, options.debounceMs ?? 150);
    this.maxSweepIntervalMs = Math.max(250, options.maxSweepIntervalMs ?? 30_000);
    this.maxDedupEntries = Math.max(50, options.maxDedupEntries ?? 1000);
    this.notifyOnStartup = options.notifyOnStartup ?? true;
    this.logger = options.logger ?? createStderrLogger('devbridge-store-watcher');
    this.onNotification = options.onNotification;
    this.onError = options.onError;
  }

  public async start(): Promise<WatcherNotification[]> {
    if (this.started) {
      return [];
    }
    this.started = true;
    this.stopped = false;

    const initial = await this.scanOnce({ suppressNotifications: !this.notifyOnStartup });
    if (this.stopped) {
      return initial;
    }

    const { commDir } = getCommStorePaths(this.env);
    this.watcher = fs.watch(commDir, { persistent: false }, (_eventType, filename) => {
      if (this.stopped) return;
      if (filename && !RELEVANT_STORE_FILES.has(String(filename))) {
        return;
      }
      this.scheduleDebouncedScan();
    });
    this.watcher.on('error', (err) => {
      this.reportError(err instanceof Error ? err : new Error(String(err)));
    });

    this.logger.info('watcher_started', {
      debounce_ms: this.debounceMs,
      max_sweep_interval_ms: this.maxSweepIntervalMs
    });

    return initial;
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.activeScanPromise) {
      await this.activeScanPromise.catch(() => {});
    }
    this.logger.info('watcher_stopped', { dedup_cache_size: this.emittedKeys.size });
  }

  public getDedupCacheSize(): number {
    return this.emittedKeys.size;
  }

  private scheduleDebouncedScan(): void {
    if (this.stopped) return;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.scanOnce().catch((err) => {
        this.reportError(err instanceof Error ? err : new Error(String(err)));
      });
    }, this.debounceMs);
    this.debounceTimer.unref();
  }

  private scheduleNextSweep(tasks: readonly TaskRecord[], nowMs: number): void {
    if (this.stopped) return;
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }

    const earliestExpiry = findEarliestActiveClaimExpiryMs(tasks);
    const delayMs =
      earliestExpiry !== null
        ? Math.max(25, Math.min(this.maxSweepIntervalMs, earliestExpiry - nowMs + 25))
        : this.maxSweepIntervalMs;

    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      void this.scanOnce().catch((err) => {
        this.reportError(err instanceof Error ? err : new Error(String(err)));
      });
    }, delayMs);
    this.sweepTimer.unref();
  }

  public async scanOnce(
    opts: { suppressNotifications?: boolean } = {}
  ): Promise<WatcherNotification[]> {
    if (this.stopped) return [];
    if (this.scanning) {
      this.rescanRequested = true;
      return [];
    }

    this.scanning = true;
    const scanPromise = this.runScanOnce(opts);
    this.activeScanPromise = scanPromise;
    try {
      return await scanPromise;
    } finally {
      if (this.activeScanPromise === scanPromise) {
        this.activeScanPromise = null;
      }
      this.scanning = false;
      if (this.rescanRequested && !this.stopped) {
        this.rescanRequested = false;
        this.scheduleDebouncedScan();
      }
    }
  }

  private async runScanOnce(
    opts: { suppressNotifications?: boolean } = {}
  ): Promise<WatcherNotification[]> {
    const emitted: WatcherNotification[] = [];
      const nowMs = Date.now();
      let { snapshot } = readCommStoreSnapshot('antigravity', this.env);

      // Only acquire a write lock when an active lease has actually expired.
      if (hasExpiredActiveClaim(snapshot.tasks, nowMs)) {
        const mutated = mutateCommStore('antigravity', this.env, (liveSnapshot, markDirty) => {
          const expiredCount = expireStaleTaskClaims(liveSnapshot, Date.now(), markDirty);
          return { liveSnapshot, expiredCount };
        });
        snapshot = mutated.result.liveSnapshot;
        if (mutated.result.expiredCount > 0) {
          this.logger.info('watcher_expired_claims_swept', {
            expired_count: mutated.result.expiredCount
          });
        }
      }

      const detectedAt = new Date().toISOString();
      for (const task of snapshot.tasks) {
        const mapping = toNotificationType(task.status);
        if (!mapping) continue;

        const dedupKey = buildDedupKey(task);
        if (this.emittedKeys.has(dedupKey)) {
          continue;
        }
        this.rememberKey(dedupKey);

        if (opts.suppressNotifications) {
          continue;
        }

        const notification: WatcherNotification = {
          notification_id: `ntf_${randomUUID()}`,
          notification_type: mapping.type,
          target_role: mapping.targetRole,
          project_id: task.project_id,
          task_id: task.task_id,
          title: task.title,
          status: task.status as WatcherNotification['status'],
          priority: task.priority,
          attempt_number: task.attempt_number,
          related_report_id: task.related_report_id,
          latest_review_id: task.latest_review_id,
          updated_at: task.updated_at,
          detected_at: detectedAt,
          dedup_key: dedupKey
        };

        emitted.push(notification);
        this.logger.info('watcher_notification', {
          notification_type: notification.notification_type,
          target_role: notification.target_role,
          project_id: notification.project_id,
          task_id: notification.task_id,
          attempt_number: notification.attempt_number
        });
        if (this.onNotification) {
          await this.onNotification(notification);
        }
      }

      this.scheduleNextSweep(snapshot.tasks, Date.now());
      return emitted;
  }

  private rememberKey(key: string): void {
    this.emittedKeys.add(key);
    while (this.emittedKeys.size > this.maxDedupEntries) {
      const oldest = this.emittedKeys.values().next().value;
      if (oldest === undefined) break;
      this.emittedKeys.delete(oldest);
    }
  }

  private reportError(err: Error): void {
    this.logger.warn('watcher_error', { message: err.message });
    if (this.onError) {
      this.onError(err);
    }
  }
}

