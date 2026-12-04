import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { getProject } from '../communication/project-service.js';
import {
  type CodexMcpCallRecord,
  type CodexTokenUsage,
  resolveCodexExecutable,
  runCodexMcpExec
} from './codex-exec-helper.js';

export interface PlanningTriggerEvent {
  request_id: string;
  project_id: string;
  goal_summary?: string;
}

export interface CodexPlannerRunResult {
  dedup_key: string;
  project_id: string;
  request_id: string;
  exit_code: number;
  duration_ms: number;
  usage: CodexTokenUsage | null;
  agent_message: string | null;
  mcp_calls: CodexMcpCallRecord[];
}

export interface CodexPlannerRunnerOptions {
  codexExecutable?: string;
  mcpServerName?: string;
  storeDirOverride?: string;
  isolatedCwd?: string;
  timeoutMs?: number;
  logger?: StderrLogger;
  onRunCompleted?: (result: CodexPlannerRunResult) => void | Promise<void>;
}

/**
 * Event-triggered non-interactive Codex planner and task creator.
 * Triggered only by explicit planning events, prevents duplicate plans/tasks
 * via local dedup + store pre-check + idempotency keys, and restricts Codex to
 * read-only sandbox + [get_project, submit_plan, create_task].
 */
export class CodexPlannerRunner {
  private readonly codexExe: string;
  private readonly mcpServerName: string;
  private readonly storeDirOverride?: string;
  private readonly isolatedCwd: string;
  private readonly timeoutMs: number;
  private readonly logger: StderrLogger;
  private readonly onRunCompleted?: (result: CodexPlannerRunResult) => void | Promise<void>;

  private readonly handledPlanKeys = new Set<string>();
  private readonly inFlightKeys = new Set<string>();

  public constructor(options: CodexPlannerRunnerOptions = {}) {
    this.codexExe = options.codexExecutable ?? resolveCodexExecutable();
    this.mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
    this.storeDirOverride = options.storeDirOverride;
    this.isolatedCwd =
      options.isolatedCwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-codex-plan-cwd-'));
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.logger = options.logger ?? createStderrLogger('devbridge-codex-planner-runner');
    this.onRunCompleted = options.onRunCompleted;
  }

  public async handlePlanningEvent(
    event: PlanningTriggerEvent
  ): Promise<CodexPlannerRunResult | null> {
    const dedupKey = `${event.project_id}:${event.request_id}`;
    if (this.handledPlanKeys.has(dedupKey) || this.inFlightKeys.has(dedupKey)) {
      this.logger.info('codex_planner_duplicate_suppressed', { dedup_key: dedupKey });
      return null;
    }

    // Zero-token pre-check: avoid invoking Codex if the project already has a plan/task
    const env = this.storeDirOverride
      ? { ...process.env, DEVBRIDGE_STORE_DIR: this.storeDirOverride }
      : process.env;
    const projectInfo = getProject('chatgpt', { project_id: event.project_id }, env);
    if (projectInfo.summary.plan_count > 0 || projectInfo.summary.task_count > 0) {
      this.logger.info('codex_planner_skipped_existing_plan', {
        project_id: event.project_id,
        plan_count: projectInfo.summary.plan_count,
        task_count: projectInfo.summary.task_count
      });
      this.handledPlanKeys.add(dedupKey);
      return null;
    }

    this.inFlightKeys.add(dedupKey);
    try {
      const planKey = `plan_${event.request_id}`;
      const taskKey = `task_${event.request_id}`;
      const prompt = [
        `Plan and queue 1 initial READY task for DevBridge project_id="${event.project_id}".`,
        event.goal_summary ? `Goal: ${event.goal_summary}` : '',
        `Use ONLY ${this.mcpServerName} tools in order:`,
        `1) get_project(project_id="${event.project_id}")`,
        `2) submit_plan(project_id="${event.project_id}", title, summary, steps, acceptance_criteria, idempotency_key="${planKey}")`,
        `3) create_task(project_id="${event.project_id}", plan_id=<returned plan_id>, title, instructions, acceptance_criteria, priority="HIGH", initial_status="READY", idempotency_key="${taskKey}")`,
        'Do not run shell commands, do not use other MCP servers, and reply with a 1-line JSON summary of plan_id, task_id, and status.'
      ]
        .filter(Boolean)
        .join(' ');

      const execRes = await runCodexMcpExec({
        codexExe: this.codexExe,
        mcpServerName: this.mcpServerName,
        enabledTools: ['get_project', 'submit_plan', 'create_task'],
        isolatedCwd: this.isolatedCwd,
        prompt,
        storeDirOverride: this.storeDirOverride,
        timeoutMs: this.timeoutMs,
        logger: this.logger
      });

      const result: CodexPlannerRunResult = {
        dedup_key: dedupKey,
        project_id: event.project_id,
        request_id: event.request_id,
        ...execRes
      };

      if (result.exit_code === 0) {
        this.handledPlanKeys.add(dedupKey);
      }
      if (this.onRunCompleted) {
        await this.onRunCompleted(result);
      }
      return result;
    } finally {
      this.inFlightKeys.delete(dedupKey);
    }
  }
}

