import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { WatcherNotification } from './store-watcher.js';

export interface CodexTokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export interface CodexReviewRunResult {
  dedup_key: string;
  task_id: string;
  report_id: string;
  exit_code: number;
  duration_ms: number;
  usage: CodexTokenUsage | null;
  agent_message: string | null;
  mcp_calls: Array<{ server: string; tool: string; status: string }>;
}

export interface CodexReviewRunnerOptions {
  codexExecutable?: string;
  mcpServerName?: string;
  storeDirOverride?: string;
  isolatedCwd?: string;
  timeoutMs?: number;
  logger?: StderrLogger;
  onRunCompleted?: (result: CodexReviewRunResult) => void | Promise<void>;
}

export function resolveCodexExecutable(): string {
  const fromEnv = process.env.CODEX_CLI_PATH?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }

  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "$p = (Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1).InstallLocation; if ($p) { Join-Path $p 'app\\resources\\codex.exe' }"
      ],
      { encoding: 'utf8', timeout: 10_000 }
    ).trim();
    if (out && fs.existsSync(out)) {
      return out;
    }
  } catch {
    // Fall back to PATH
  }

  return 'codex';
}

function toTomlBasicString(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Event-triggered non-interactive Codex review runner.
 * Only executes on TASK_WAITING_FOR_REVIEW notifications, deduplicates by
 * task_id:report_id, restricts Codex to read-only sandbox + minimal MCP tools,
 * and disables unrelated built-in features to minimize startup token overhead.
 */
export class CodexReviewRunner {
  private readonly codexExe: string;
  private readonly mcpServerName: string;
  private readonly storeDirOverride?: string;
  private readonly isolatedCwd: string;
  private readonly timeoutMs: number;
  private readonly logger: StderrLogger;
  private readonly onRunCompleted?: (result: CodexReviewRunResult) => void | Promise<void>;

  private readonly handledReportKeys = new Set<string>();
  private readonly inFlightKeys = new Set<string>();

  public constructor(options: CodexReviewRunnerOptions = {}) {
    this.codexExe = options.codexExecutable ?? resolveCodexExecutable();
    this.mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
    this.storeDirOverride = options.storeDirOverride;
    this.isolatedCwd =
      options.isolatedCwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-codex-cwd-'));
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.logger = options.logger ?? createStderrLogger('devbridge-codex-review-runner');
    this.onRunCompleted = options.onRunCompleted;
  }

  public async handleNotification(
    notification: WatcherNotification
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
    try {
      const result = await this.runCodexReview(
        notification.project_id,
        notification.task_id,
        notification.related_report_id,
        reportKey
      );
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
  }

  private runCodexReview(
    projectId: string,
    taskId: string,
    reportId: string,
    reportKey: string
  ): Promise<CodexReviewRunResult> {
    const startMs = Date.now();
    const prompt = [
      `Review DevBridge report_id="${reportId}" for project_id="${projectId}", task_id="${taskId}".`,
      `Use ONLY ${this.mcpServerName} tools: first call get_report (project_id="${projectId}", report_id="${reportId}"),`,
      `then call submit_review (project_id="${projectId}", task_id="${taskId}", report_id="${reportId}", review_decision="ACCEPTED" if passed_tests>0 and failed_tests===0 else "CHANGES_REQUIRED", concise review_summary).`,
      'Do not run shell commands, do not use other MCP servers, and reply with a 1-line JSON summary.'
    ].join(' ');

    const args = [
      'exec',
      '-s',
      'read-only',
      '--ephemeral',
      '--skip-git-repo-check',
      '--ignore-rules',
      '--json',
      '-C',
      this.isolatedCwd,
      '--disable',
      'apps',
      '--disable',
      'browser_use',
      '-c',
      `mcp_servers.${this.mcpServerName}.enabled_tools=["get_report","submit_review"]`
    ];

    if (this.storeDirOverride) {
      args.push(
        '-c',
        `mcp_servers.${this.mcpServerName}.env.DEVBRIDGE_STORE_DIR=${toTomlBasicString(this.storeDirOverride)}`
      );
    }

    args.push(prompt);

    return new Promise((resolve, reject) => {
      const child = spawn(this.codexExe, args, {
        cwd: this.isolatedCwd,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let stdoutBuf = '';
      let stderrBuf = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderrBuf += chunk;
      });

      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Codex review timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        let usage: CodexTokenUsage | null = null;
        let agentMessage: string | null = null;
        const mcpCalls: Array<{ server: string; tool: string; status: string }> = [];

        for (const line of stdoutBuf.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            const ev = JSON.parse(trimmed) as {
              type?: string;
              usage?: CodexTokenUsage;
              item?: {
                type?: string;
                server?: string;
                tool?: string;
                status?: string;
                text?: string;
              };
            };
            if (ev.type === 'turn.completed' && ev.usage) {
              usage = ev.usage;
            } else if (ev.type === 'item.completed' && ev.item) {
              if (ev.item.type === 'mcp_tool_call' && ev.item.tool) {
                mcpCalls.push({
                  server: ev.item.server ?? this.mcpServerName,
                  tool: ev.item.tool,
                  status: ev.item.status ?? 'completed'
                });
              } else if (ev.item.type === 'agent_message' && ev.item.text) {
                agentMessage = ev.item.text;
              }
            }
          } catch {
            // Ignore non-JSON diagnostic lines
          }
        }

        if (code !== 0) {
          this.logger.warn('codex_review_nonzero_exit', {
            code,
            stderr: stderrBuf.slice(0, 300)
          });
        }

        resolve({
          dedup_key: reportKey,
          task_id: taskId,
          report_id: reportId,
          exit_code: code ?? 1,
          duration_ms: Date.now() - startMs,
          usage,
          agent_message: agentMessage,
          mcp_calls: mcpCalls
        });
      });
    });
  }
}

