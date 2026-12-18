import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import {
  type CodexMcpCallRecord,
  type CodexTokenUsage,
  PersistentDedupStore,
  resolveCodexExecutable,
  runCodexMcpExec
} from './codex-exec-helper.js';
import { WatcherNotification } from './store-watcher.js';

export type { CodexTokenUsage };

export interface CodexReviewRunResult {
  dedup_key: string;
  task_id: string;
  report_id: string;
  exit_code: number;
  duration_ms: number;
  usage: CodexTokenUsage | null;
  agent_message: string | null;
  mcp_calls: CodexMcpCallRecord[];
}

export interface CodexReviewRunnerOptions {
  codexExecutable?: string;
  codexArgsPrefix?: readonly string[];
  mcpServerName?: string;
  storeDirOverride?: string;
  isolatedCwd?: string;
  dedupStatePath?: string;
  timeoutMs?: number | null;
  logger?: StderrLogger;
  onRunCompleted?: (result: CodexReviewRunResult) => void | Promise<void>;
}

/**
 * Event-triggered non-interactive Codex review runner.
 * Only executes on TASK_WAITING_FOR_REVIEW notifications, deduplicates by
 * task_id:report_id (with optional persistent disk store across restarts),
 * and restricts Codex to read-only sandbox + minimal MCP tools.
 */
export class CodexReviewRunner {
  private readonly codexExe: string;
  private readonly codexArgsPrefix?: readonly string[];
  private readonly mcpServerName: string;
  private readonly storeDirOverride?: string;
  private readonly isolatedCwd: string;
  private readonly timeoutMs: number | null;
  private readonly logger: StderrLogger;
  private readonly onRunCompleted?: (result: CodexReviewRunResult) => void | Promise<void>;

  private readonly handledReportKeys: PersistentDedupStore;
  private readonly inFlightKeys = new Set<string>();
  private readonly inFlightPromises = new Set<Promise<unknown>>();

  public constructor(options: CodexReviewRunnerOptions = {}) {
    this.codexExe = options.codexExecutable ?? resolveCodexExecutable();
    this.codexArgsPrefix = options.codexArgsPrefix;
    this.mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
    this.storeDirOverride = options.storeDirOverride;
    this.isolatedCwd =
      options.isolatedCwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-codex-cwd-'));
    this.timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 90_000;
    this.logger = options.logger ?? createStderrLogger('devbridge-codex-review-runner');
    this.onRunCompleted = options.onRunCompleted;
    this.handledReportKeys = new PersistentDedupStore(options.dedupStatePath);
  }

  public async awaitIdle(): Promise<void> {
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightPromises));
    }
  }

  public async handleNotification(
    notification: WatcherNotification,
    options: { timeoutMs?: number | null } = {}
  ): Promise<CodexReviewRunResult | null> {
    if (notification.notification_type !== 'TASK_WAITING_FOR_REVIEW') {
      return null;
    }
    if (!notification.related_report_id) {
      this.logger.warn('codex_review_skipped_missing_report', {
        task_id: notification.task_id
      });
      return null;
    }

    const reportKey = `${notification.task_id}:${notification.related_report_id}`;
    if (this.handledReportKeys.has(reportKey) || this.inFlightKeys.has(reportKey)) {
      this.logger.info('codex_review_duplicate_suppressed', { report_key: reportKey });
      return null;
    }

    this.inFlightKeys.add(reportKey);
    const runPromise = (async () => {
      try {
        const prompt = [
          `Review report_id="${notification.related_report_id}" (project_id="${notification.project_id}", task_id="${notification.task_id}").`,
          `Call ONLY ${this.mcpServerName}: 1) get_project(project_id="${notification.project_id}"), 2) get_task(project_id="${notification.project_id}", task_id="${notification.task_id}"), 3) get_report(project_id="${notification.project_id}", report_id="${notification.related_report_id}", compact=false, include_history=false),`,
          `4) submit_review(project_id="${notification.project_id}", task_id="${notification.task_id}", report_id="${notification.related_report_id}", review_decision="ACCEPTED" only if EVERY assigned requirement_id and acceptance criterion has matching verified evidence without mocked/HTML/404 fallbacks and failed_tests===0, otherwise "CHANGES_REQUIRED", review_summary, identified_problems, requested_corrections).`,
          'Never accept an API/DB task that only changed a frontend adapter or lacks verified persistence evidence. Be concise. No shell tools. Reply ONLY with 1-line JSON.'
        ].join(' ');

        const execRes = await runCodexMcpExec({
          codexExe: this.codexExe,
          codexArgsPrefix: this.codexArgsPrefix,
          mcpServerName: this.mcpServerName,
          enabledTools: ['get_project', 'get_task', 'get_report', 'submit_review'],
          isolatedCwd: this.isolatedCwd,
          prompt,
          storeDirOverride: this.storeDirOverride,
          timeoutMs: options.timeoutMs !== undefined ? options.timeoutMs : this.timeoutMs,
          logger: this.logger
        });

        const result: CodexReviewRunResult = {
          dedup_key: reportKey,
          task_id: notification.task_id,
          report_id: notification.related_report_id!,
          ...execRes
        };

        if (result.exit_code === 0) {
          this.handledReportKeys.add(reportKey);
        }
        if (this.onRunCompleted) {
          await this.onRunCompleted(result);
        }
        return result;
      } finally {
        this.inFlightKeys.delete(reportKey);
      }
    })();

    this.inFlightPromises.add(runPromise);
    try {
      return await runPromise;
    } finally {
      this.inFlightPromises.delete(runPromise);
    }
  }
}
