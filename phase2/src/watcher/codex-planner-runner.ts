import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { getProject } from '../communication/project-service.js';
import {
  buildBoundedBriefChunks,
  parseProjectBrief,
  verifyManifestCompleteness
} from '../verification/brief-parser.js';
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
  brief_revision?: number;
  timeoutMs?: number | null;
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
  timeoutMs?: number | null;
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
  private readonly timeoutMs: number | null;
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
    this.timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 90_000;
    this.logger = options.logger ?? createStderrLogger('devbridge-codex-planner-runner');
    this.onRunCompleted = options.onRunCompleted;
    this.handledPlanKeys = new PersistentDedupStore(options.dedupStatePath);
  }

  public async handlePlanningEvent(
    event: PlanningTriggerEvent
  ): Promise<CodexPlannerRunResult | null> {
    const env = this.storeDirOverride
      ? { ...process.env, DEVBRIDGE_STORE_DIR: this.storeDirOverride }
      : process.env;
    const projectInfo = getProject('chatgpt', { project_id: event.project_id }, env);
    const activeRevision = Number(
      event.brief_revision ?? projectInfo.project.brief_revision ?? 1
    );
    const dedupKey = `${event.project_id}:r${activeRevision}:${event.request_id}`;
    if (this.handledPlanKeys.has(dedupKey) || this.inFlightKeys.has(dedupKey)) {
      this.logger.info('codex_planner_duplicate_suppressed', { dedup_key: dedupKey });
      return null;
    }

    // Zero-token pre-check: avoid invoking Codex if both plan and task for current revision already exist;
    // if plan_count > 0 && task_count === 0, recover the partial plan by creating only the READY task.
    const tasksAtCurrentRevision = projectInfo.summary.task_count > 0;
    if (projectInfo.summary.plan_count > 0 && tasksAtCurrentRevision && activeRevision <= Number(projectInfo.project.brief_revision ?? 1)) {
      // Only skip if existing tasks match current revision (or legacy 1)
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
      const planKey = `plan_${event.request_id}_r${activeRevision}`;
      const taskKey = `task_${event.request_id}_r${activeRevision}`;
      const parsedBrief = parseProjectBrief({
        projectId: event.project_id,
        name: projectInfo.project.project_name,
        description: projectInfo.project.project_description,
        rawFeatures: projectInfo.project.raw_features,
        featuresList: projectInfo.project.requirements,
        instructions: projectInfo.project.instructions,
        languages: projectInfo.project.languages,
        projectTypes: projectInfo.project.project_types,
        targetDurationMinutes: projectInfo.project.target_duration_minutes,
        revision: activeRevision
      });
      const chunkManifest = buildBoundedBriefChunks(parsedBrief, 2500);
      const completenessCheck = verifyManifestCompleteness(
        parsedBrief,
        chunkManifest.chunks.flatMap((c) => c.requirementIds)
      );
      if (!completenessCheck.complete) {
        throw new Error(
          `Bounded brief manifest incomplete before planning: missing ${completenessCheck.missingMandatoryIds.join(', ')}`
        );
      }
      const chunkSummaryText = chunkManifest.chunks
        .map((ch) => `[Chunk ${ch.index}/${chunkManifest.chunks.length} · ${ch.sectionTitle}]: ${ch.text}`)
        .join('\n')
        .slice(0, 12000);
      const briefSummaryBlock = [
        projectInfo.project.project_description
          ? `Full Description (rev ${activeRevision}, hash ${parsedBrief.hash.slice(0, 12)}): ${projectInfo.project.project_description}`
          : '',
        chunkSummaryText
          ? `Bounded Brief Sections (${parsedBrief.requirements.length} reqs, ${chunkManifest.chunks.length} chunks):\n${chunkSummaryText}`
          : '',
        projectInfo.project.instructions ? `Constraints & Instructions: ${projectInfo.project.instructions}` : ''
      ]
        .filter(Boolean)
        .join('\n');
      const prompt = isPartialPlanRecovery
        ? [
            `Recover partial plan for project_id="${event.project_id}" (plan_id="${existingPlanId}", 0 tasks).`,
            briefSummaryBlock || (event.goal_summary ? `Goal: ${event.goal_summary}` : ''),
            `Call get_project(project_id="${event.project_id}") then create_task(project_id="${event.project_id}", plan_id="${existingPlanId}", title, instructions, acceptance_criteria, requirement_ids, verification_method, artifacts, target_files, priority="HIGH", initial_status="READY", idempotency_key="${taskKey}").`,
            'Cover every mandatory requirement and do NOT leave acceptance_criteria empty or generic. Do NOT call submit_plan or shell tools. Reply with 1-line JSON.'
          ]
            .filter(Boolean)
            .join(' ')
        : [
            `Plan project_id="${event.project_id}" covering ALL mandatory requirements and constraints.`,
            briefSummaryBlock || (event.goal_summary ? `Goal: ${event.goal_summary}` : ''),
            `Call ${this.mcpServerName} tools in order:`,
            `1) get_project(project_id="${event.project_id}")`,
            `2) submit_plan(project_id="${event.project_id}", title, summary, steps, acceptance_criteria, requirement_ids, idempotency_key="${planKey}")`,
            `3) create_task(project_id="${event.project_id}", plan_id=<returned>, title, instructions, acceptance_criteria, requirement_ids, verification_method, artifacts, target_files, depends_on, priority="HIGH", initial_status="READY", idempotency_key="${taskKey}" plus concise independent subtasks when modules are disjoint).`,
            'DECOMPOSITION RULES: Never lump 100+ requirements into a single foundation task. Separate database infrastructure, authentication, API foundation, security, and unrelated feature modules into manageable dependency-aware tasks (aim for ~10-25 requirements per task on large briefs). Agree on ONE consistent workspace directory structure in target_files (inspect existing workspace layout first; prefer concrete paths over broad wildcards when possible).',
            'Every task MUST specify requirement_ids, concrete acceptance_criteria, verification_method, artifacts/target_files, and exact test commands. Preserve constraints (e.g. demo payment safety). No shell tools. Reply ONLY with 1-line JSON.'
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
        timeoutMs: event.timeoutMs !== undefined ? event.timeoutMs : this.timeoutMs,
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

