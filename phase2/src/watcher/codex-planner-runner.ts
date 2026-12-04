import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { getProject } from '../communication/project-service.js';
import {
  type CodexMcpCallRecord,
  type CodexTokenUsage,
  PersistentDedupStore,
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
  codexArgsPrefix?: readonly string[];
  mcpServerName?: string;
  storeDirOverride?: string;
  isolatedCwd?: string;
  dedupStatePath?: string;
  timeoutMs?: number;
  logger?: StderrLogger;
  onRunCompleted?: (result: CodexPlannerRunResult) => void | Promise<void>;
}

/**
 * Event-triggered non-interactive Codex planner and task creator.
 * Triggered only by explicit planning events, prevents duplicate plans/tasks
 * via persistent dedup + store pre-check + idempotency keys, recovers partial
 * plans (plan_count > 0 && task_count === 0) without duplicating plans, and
 * restricts Codex to read-only sandbox + [get_project, submit_plan, create_task].
 */
export class CodexPlannerRunner {
  private readonly codexExe: string;
  private readonly codexArgsPrefix?: readonly string[];
  private readonly mcpServerName: string;
  private readonly storeDirOverride?: string;
  private readonly isolatedCwd: string;
  private readonly timeoutMs: number;
  private readonly logger: StderrLogger;
  private readonly onRunCompleted?: (result: CodexPlannerRunResult) => void | Promise<void>;

  private readonly handledPlanKeys: PersistentDedupStore;
  private readonly inFlightKeys = new Set<string>();

  public constructor(options: CodexPlannerRunnerOptions = {}) {
    this.codexExe = options.codexExecutable ?? resolveCodexExecutable();
    this.codexArgsPrefix = options.codexArgsPrefix;
    this.mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
    this.storeDirOverride = options.storeDirOverride;
    this.isolatedCwd =
      options.isolatedCwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-codex-plan-cwd-'));
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.logger = options.logger ?? createStderrLogger('devbridge-codex-planner-runner');
    this.onRunCompleted = options.onRunCompleted;
    this.handledPlanKeys = new PersistentDedupStore(options.dedupStatePath);
  }

  public async handlePlanningEvent(
    event: PlanningTriggerEvent
  ): Promise<CodexPlannerRunResult | null> {
    const dedupKey = `${event.project_id}:${event.request_id}`;
    if (this.handledPlanKeys.has(dedupKey) || this.inFlightKeys.has(dedupKey)) {
      this.logger.info('codex_planner_duplicate_suppressed', { dedup_key: dedupKey });
      return null;
    }

    // Zero-token pre-check: avoid invoking Codex if both plan and task already exist;
    // if plan_count > 0 && task_count === 0, recover the partial plan by creating only the READY task.
    const env = this.storeDirOverride
      ? { ...process.env, DEVBRIDGE_STORE_DIR: this.storeDirOverride }
      : process.env;
    const projectInfo = getProject('chatgpt', { project_id: event.project_id }, env);
    if (projectInfo.summary.plan_count > 0 && projectInfo.summary.task_count > 0) {
      this.logger.info('codex_planner_skipped_existing_plan', {
        project_id: event.project_id,
        plan_count: projectInfo.summary.plan_count,
        task_count: projectInfo.summary.task_count
      });
      this.handledPlanKeys.add(dedupKey);
      return null;
    }

    const isPartialPlanRecovery =
      projectInfo.summary.plan_count > 0 && projectInfo.summary.task_count === 0;
    const existingPlanId = projectInfo.summary.latest_plan_id;

    this.inFlightKeys.add(dedupKey);
    try {
      const planKey = `plan_${event.request_id}`;
      const taskKey = `task_${event.request_id}`;
      const prompt = isPartialPlanRecovery
        ? [
            `Recover partial plan for DevBridge project_id="${event.project_id}": plan_id="${existingPlanId}" already exists with 0 tasks.`,
            event.goal_summary ? `Goal: ${event.goal_summary}` : '',
            `Use ONLY ${this.mcpServerName} tools: call get_project(project_id="${event.project_id}") then create_task(project_id="${event.project_id}", plan_id="${existingPlanId}", title, instructions, acceptance_criteria, priority="HIGH", initial_status="READY", idempotency_key="${taskKey}").`,
            'Do NOT call submit_plan. Do not run shell commands or use other MCP servers, and reply with a 1-line JSON summary of plan_id, task_id, and status.'
          ]
            .filter(Boolean)
            .join(' ')
        : [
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

      const enabledTools = isPartialPlanRecovery
        ? ['get_project', 'create_task']
        : ['get_project', 'submit_plan', 'create_task'];

      const execRes = await runCodexMcpExec({
        codexExe: this.codexExe,
        codexArgsPrefix: this.codexArgsPrefix,
        mcpServerName: this.mcpServerName,
        enabledTools,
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

