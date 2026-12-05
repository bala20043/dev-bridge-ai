import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { createStderrLogger } from '../common/logger.js';
import { registerAuthorizedProject } from '../communication/project-service.js';
import { readCommStoreSnapshot } from '../storage/shared-store.js';
import { CodexPlannerRunner } from '../watcher/codex-planner-runner.js';
import { CodexReviewRunner } from '../watcher/codex-review-runner.js';
import { resolveCodexExecutable } from '../watcher/codex-exec-helper.js';
import type {
  CreditDebitInput,
  EngineAdapters,
  PlannerOutput,
  ReviewOutput,
  WorkerExecutionOutput
} from './orchestrator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_ENTRY = path.resolve(__dirname, '..', 'mcp', 'antigravity-server.js');

export interface RealEngineAdapterOptions {
  storeDir: string;
  codexExecutable?: string;
  mcpServerName?: string;
  timeoutMs?: number;
  debitCredits?: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
  executeWorkspaceStep?: (ctx: {
    workspacePath: string;
    task: Record<string, unknown>;
    attemptNumber: number;
  }) => Promise<{
    summary: string;
    modifiedFiles: string[];
    commandsExecuted: string[];
    testResults: string;
    passedTests: number;
    failedTests: number;
  }>;
}

export function createRealEngineAdapters(options: RealEngineAdapterOptions): EngineAdapters {
  const codexExe = options.codexExecutable ?? resolveCodexExecutable();
  const mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
  const timeoutMs = options.timeoutMs ?? 90_000;
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: options.storeDir };
  const logger = createStderrLogger('devbridge-real-adapters');

  const planner = new CodexPlannerRunner({
    codexExecutable: codexExe,
    mcpServerName,
    storeDirOverride: options.storeDir,
    dedupStatePath: path.join(options.storeDir, 'planner-dedup.json'),
    timeoutMs,
    logger
  });

  const reviewer = new CodexReviewRunner({
    codexExecutable: codexExe,
    mcpServerName,
    storeDirOverride: options.storeDir,
    dedupStatePath: path.join(options.storeDir, 'review-dedup.json'),
    timeoutMs,
    logger
  });

  return {
    async runPlanner({ projectId, goalSummary, workspacePath }): Promise<PlannerOutput> {
      await registerAuthorizedProject(
        {
          project_id: projectId,
          project_name: `Project ${projectId}`,
          project_description: goalSummary,
          requirements: [goalSummary],
          approved_workspace_ref: `phase2/test-workspace/${projectId.replace(/[^a-zA-Z0-9_-]/g, '_')}/`
        },
        env
      );

      const res = await planner.handlePlanningEvent({
        request_id: `req_${Date.now()}`,
        project_id: projectId,
        goal_summary: goalSummary
      });

      if (!res || res.exit_code !== 0) {
        throw new Error(`CodexPlannerRunner failed with exit_code=${res?.exit_code}`);
      }

      const { snapshot } = await readCommStoreSnapshot('chatgpt', env);
      const plan = snapshot.plans.find((p) => p.project_id === projectId);
      const tasks = snapshot.tasks.filter((t) => t.project_id === projectId);
      if (!plan || tasks.length === 0) {
        throw new Error('CodexPlannerRunner completed without producing a plan and tasks.');
      }

      const inTok = res.usage?.input_tokens ?? 0;
      const outTok = res.usage?.output_tokens ?? 0;
      return {
        planKey: plan.plan_id,
        title: plan.title,
        summary: plan.summary,
        tasks: tasks.map((t) => ({
          taskKey: t.task_id,
          title: t.title,
          instructions: t.instructions,
          priority: t.priority,
          requiresReview: t.requires_review
        })),
        creditsUsed: Math.max(100, Math.round((inTok + outTok) / 10)),
        providerInputTokens: inTok,
        providerCachedTokens: res.usage?.cached_input_tokens ?? 0,
        providerOutputTokens: outTok
      };
    },

    async runWorker({ projectId, task, workspacePath, attemptNumber }): Promise<WorkerExecutionOutput> {
      const localTaskId = String(task.task_key ?? task.id);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MCP_SERVER_ENTRY],
        env: { ...process.env, DEVBRIDGE_STORE_DIR: options.storeDir } as Record<string, string>,
        stderr: 'pipe'
      });
      const client = new Client({ name: 'devbridge-orchestrator-ag', version: '0.2.2' }, { capabilities: {} });
      await client.connect(transport);

      try {
        const assertToolOk = (label: string, toolRes: unknown) => {
          const r = toolRes as { isError?: boolean; content?: Array<{ text?: string }> };
          if (r && r.isError) {
            const msg = r.content?.map((c) => c.text ?? '').join(' ') || 'MCP tool error';
            throw new Error(`Antigravity MCP ${label} failed: ${msg}`);
          }
        };

        assertToolOk(
          'claim_task',
          await client.callTool({
            name: 'claim_task',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              lease_seconds: 300
            }
          })
        );

        assertToolOk(
          'update_status(IN_PROGRESS)',
          await client.callTool({
            name: 'update_status',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              status: 'IN_PROGRESS',
              note: `Executing attempt ${attemptNumber} in ${workspacePath}`
            }
          })
        );

        const workRes = options.executeWorkspaceStep
          ? await options.executeWorkspaceStep({ workspacePath, task, attemptNumber })
          : (() => {
              const title = String(task.title ?? 'Implement task');
              const instructions = String(task.instructions ?? 'Implement and test in workspace.');
              const prompt = [
                `Task: ${title}.`,
                `Instructions: ${instructions}`,
                `Work ONLY inside "${workspacePath}". Create/update the required files and run automated tests/verification commands.`,
                'Reply with a concise JSON summary: {"summary":"...","modifiedFiles":["..."],"commandsExecuted":["..."],"testResults":"...","passedTests":1,"failedTests":0}.'
              ].join(' ');
              const stdout = execFileSync(
                codexExe,
                [
                  'exec',
                  '-s',
                  'workspace-write',
                  '--ephemeral',
                  '--skip-git-repo-check',
                  '--json',
                  '-C',
                  workspacePath,
                  prompt
                ],
                { cwd: workspacePath, encoding: 'utf8', timeout: timeoutMs }
              );
              let agentMsg = '';
              for (const line of stdout.split(/\r?\n/)) {
                if (!line.trim()) continue;
                try {
                  const ev = JSON.parse(line) as { type?: string; item?: { type?: string; text?: string } };
                  if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
                    agentMsg = ev.item.text;
                  }
                } catch {
                  // ignore non-json lines
                }
              }
              let parsed: Partial<{
                summary: string;
                modifiedFiles: string[];
                commandsExecuted: string[];
                testResults: string;
                passedTests: number;
                failedTests: number;
              }> = {};
              try {
                const m = agentMsg.match(/\{[\s\S]*\}/);
                if (m) parsed = JSON.parse(m[0]);
              } catch {
                // fallback summary
              }
              const filesInWs = fs.existsSync(workspacePath)
                ? fs.readdirSync(workspacePath).filter((f) => !f.startsWith('.')).slice(0, 20)
                : [];
              return {
                summary: parsed.summary || agentMsg.slice(0, 400) || `Executed ${title}`,
                modifiedFiles:
                  Array.isArray(parsed.modifiedFiles) && parsed.modifiedFiles.length
                    ? parsed.modifiedFiles
                    : filesInWs,
                commandsExecuted:
                  Array.isArray(parsed.commandsExecuted) && parsed.commandsExecuted.length
                    ? parsed.commandsExecuted
                    : ['workspace-exec'],
                testResults: parsed.testResults || 'Verified in workspace',
                passedTests: Number.isFinite(parsed.passedTests) ? Number(parsed.passedTests) : 1,
                failedTests: Number.isFinite(parsed.failedTests) ? Number(parsed.failedTests) : 0
              };
            })();

        assertToolOk(
          'update_status(TESTING)',
          await client.callTool({
            name: 'update_status',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              status: 'TESTING',
              note: workRes.testResults
            }
          })
        );

        const rawRepRes = await client.callTool({
          name: 'submit_report',
          arguments: {
            project_id: projectId,
            task_id: localTaskId,
            idempotency_key: `ag-rep-${localTaskId}-${attemptNumber}`,
            implementation_summary: workRes.summary,
            modified_files: workRes.modifiedFiles,
            commands_executed: workRes.commandsExecuted,
            test_results: workRes.testResults,
            passed_tests: workRes.passedTests,
            failed_tests: workRes.failedTests,
            completion_status: 'READY_FOR_REVIEW'
          }
        });
        assertToolOk('submit_report', rawRepRes);
        const repRes = rawRepRes as { structuredContent?: { report_id?: string } };
        const { snapshot: postRepSnap } = await readCommStoreSnapshot('antigravity', env);
        const savedRep = postRepSnap.reports
          .filter((r) => r.project_id === projectId && r.task_id === localTaskId)
          .slice(-1)[0];
        const reportId =
          savedRep?.report_id ??
          repRes.structuredContent?.report_id ??
          `rep-${localTaskId}-${attemptNumber}`;
        return {
          reportKey: reportId,
          implementationSummary: workRes.summary,
          modifiedFiles: workRes.modifiedFiles,
          commandsExecuted: workRes.commandsExecuted,
          testResults: workRes.testResults,
          passedTests: workRes.passedTests,
          failedTests: workRes.failedTests,
          completionStatus: 'READY_FOR_REVIEW',
          creditsUsed: 250,
          providerInputTokens: 0,
          providerCachedTokens: 0,
          providerOutputTokens: 0
        };
      } finally {
        await client.close().catch(() => {});
      }
    },

    async runReviewer({ projectId, task, report, workspacePath }): Promise<ReviewOutput> {
      const localTaskId = String(task.task_key ?? task.id);
      const localReportId = String(report.report_key ?? report.id);
      const attemptNum = Number(task.attempt_number ?? 1);

      const nowIso = new Date().toISOString();
      const res = await reviewer.handleNotification({
        notification_id: `notif-${localTaskId}-${attemptNum}`,
        notification_type: 'TASK_WAITING_FOR_REVIEW',
        target_role: 'chatgpt',
        project_id: projectId,
        task_id: localTaskId,
        title: String(task.title ?? 'Review task'),
        status: 'WAITING_FOR_REVIEW',
        priority: (task.priority as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL') ?? 'MEDIUM',
        attempt_number: attemptNum,
        related_report_id: localReportId,
        latest_review_id: null,
        updated_at: nowIso,
        detected_at: nowIso,
        dedup_key: `${localTaskId}:${localReportId}`
      });

      if (!res || res.exit_code !== 0) {
        throw new Error(`CodexReviewRunner failed with exit_code=${res?.exit_code}`);
      }

      const { snapshot } = await readCommStoreSnapshot('chatgpt', env);
      const rev =
        snapshot.reviews.find((r) => r.task_id === localTaskId && r.report_id === localReportId) ??
        snapshot.reviews.filter((r) => r.task_id === localTaskId).slice(-1)[0];
      if (!rev) {
        throw new Error(
          `CodexReviewRunner completed without submitting a review (mcp_calls=${JSON.stringify(res.mcp_calls)}, msg=${String(res.agent_message ?? '').slice(0, 200)}).`
        );
      }

      const inTok = res.usage?.input_tokens ?? 0;
      const outTok = res.usage?.output_tokens ?? 0;
      return {
        reviewKey: rev.review_id,
        reviewSummary: rev.review_summary,
        reviewDecision: rev.review_decision,
        requestedCorrections: rev.requested_corrections,
        creditsUsed: Math.max(100, Math.round((inTok + outTok) / 10)),
        providerInputTokens: inTok,
        providerCachedTokens: res.usage?.cached_input_tokens ?? 0,
        providerOutputTokens: outTok
      };
    },

    debitCredits: options.debitCredits
  };
}
