import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';
import { appendEvent, mutateCommStore, readCommStoreSnapshot } from '../storage/shared-store.js';
import { resolveAuthorizedProject } from './project-service.js';
import { formatTaskResponse } from './task-service.js';
import {
  DEFAULT_PROJECT_ID,
  DevBridgeDomainError,
  MAX_RECORDS,
  MAX_SUMMARY_LEN,
  MAX_TEXT_LEN,
  ReportRecord,
  safeIdSchema,
  safeRelativeFilePathSchema
} from './schemas.js';
import {
  assertAuthorizedTransition,
  expireStaleTaskClaims,
  recordTaskTransition
} from './task-state-machine.js';
import { strictRequirementCheckSchema } from '../verification/evidence-verifier.js';

export const submitReportInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema,
    implementation_summary: z.string().trim().min(1).max(MAX_TEXT_LEN),
    modified_files: z.array(safeRelativeFilePathSchema).max(500).optional(),
    commands_executed: z.array(z.string().trim().min(1).max(500)).max(200).optional(),
    test_results: z.string().trim().min(1).max(MAX_SUMMARY_LEN).optional(),
    passed_tests: z.number().int().min(0).optional(),
    failed_tests: z.number().int().min(0).optional(),
    known_issues: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
    completion_status: z.enum(['READY_FOR_REVIEW', 'BLOCKED', 'FAILED']).optional(),
    evidence: z.record(z.string(), z.unknown()).optional(),
    verification_run_id: safeIdSchema.optional(),
    source_fingerprint: z.string().trim().max(128).optional(),
    idempotency_key: safeIdSchema.optional(),
    compact: z
      .boolean()
      .optional()
      .describe('Return compact confirmation omitting full implementation_summary and status_history')
  })
  .strict();

export const getReportInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    report_id: safeIdSchema.optional().describe('Specific report ID to retrieve'),
    task_id: safeIdSchema.optional().describe('Retrieve reports associated with this task ID'),
    include_history: z
      .boolean()
      .optional()
      .describe('Include full reports[] array when querying by task_id (default true unless compact=true)'),
    compact: z
      .boolean()
      .optional()
      .describe('Return compact response omitting redundant reports[] array unless include_history=true')
  })
  .strict();

export function submitReport(
  callerRole: DevBridgeRole,
  sessionId: string,
  input: z.infer<typeof submitReportInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'antigravity') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only Antigravity role may submit implementation reports.'
    );
  }

  const parsed = submitReportInputSchema.parse(input);

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const nowMs = Date.now();
    expireStaleTaskClaims(snapshot, nowMs, markDirty);

    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID);
    const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
    if (!task || task.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'TASK_NOT_FOUND',
        `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
      );
    }

    const idempKey = parsed.idempotency_key ?? `rep_key_${randomUUID()}`;
    const existingForAttempt = snapshot.reports.find(
      (r) =>
        (r.task_id === task.task_id && r.attempt_number === task.attempt_number) ||
        (r.project_id === project.project_id && r.idempotency_key === idempKey)
    );
    if (existingForAttempt) {
      throw new DevBridgeDomainError(
        'DUPLICATE_REPORT',
        `A report (${existingForAttempt.report_id}) has already been submitted for task "${task.task_id}" attempt ${task.attempt_number}.`
      );
    }

    if (task.claim_owner !== 'antigravity' || !task.claim_session_id) {
      throw new DevBridgeDomainError(
        'CLAIM_REQUIRED',
        `Task "${task.task_id}" requires an active Antigravity claim before submitting a report (status=${task.status}).`
      );
    }

    if (task.claim_session_id !== sessionId) {
      throw new DevBridgeDomainError(
        'CLAIM_OWNERSHIP_MISMATCH',
        `Task "${task.task_id}" is claimed by another Antigravity session.`
      );
    }

    const completionStatus = parsed.completion_status ?? 'READY_FOR_REVIEW';
    const nextTaskStatus =
      completionStatus === 'READY_FOR_REVIEW'
        ? 'WAITING_FOR_REVIEW'
        : completionStatus === 'BLOCKED'
          ? 'BLOCKED'
          : 'FAILED';

    assertAuthorizedTransition(task.status, nextTaskStatus, callerRole, task.requires_review);

    if (parsed.evidence && Array.isArray((parsed.evidence as { requirementChecks?: unknown[] }).requirementChecks)) {
      const checks = (parsed.evidence as { requirementChecks: unknown[] }).requirementChecks;
      for (const chk of checks) {
        const res = strictRequirementCheckSchema.safeParse(chk);
        if (!res.success) {
          throw new DevBridgeDomainError(
            'INVALID_EVIDENCE_SCHEMA',
            `Report evidence.requirementChecks failed strict validation: ${res.error.issues.map((i) => i.message).join('; ')}`
          );
        }
      }
    }

    if (snapshot.reports.length >= MAX_RECORDS) {
      throw new DevBridgeDomainError(
        'STORE_LIMIT_REACHED',
        `Report limit (${MAX_RECORDS}) reached in temporary shared test store.`
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const report: ReportRecord = {
      report_id: `rep_${randomUUID()}`,
      project_id: project.project_id,
      task_id: task.task_id,
      attempt_number: task.attempt_number,
      submitted_by_role: 'antigravity',
      idempotency_key: idempKey,
      implementation_summary: parsed.implementation_summary,
      modified_files: parsed.modified_files ?? [],
      commands_executed: parsed.commands_executed ?? [],
      test_results: parsed.test_results ?? 'Not separately specified.',
      passed_tests: parsed.passed_tests ?? 0,
      failed_tests: parsed.failed_tests ?? 0,
      known_issues: parsed.known_issues ?? [],
      completion_status: completionStatus,
      ...(parsed.evidence !== undefined ? { evidence: parsed.evidence } : {}),
      ...(parsed.verification_run_id !== undefined ? { verification_run_id: parsed.verification_run_id } : {}),
      ...(parsed.source_fingerprint !== undefined ? { source_fingerprint: parsed.source_fingerprint } : {}),
      submitted_at: nowIso
    };

    snapshot.reports.push(report);
    task.related_report_id = report.report_id;
    task.claim_owner = null;
    task.claim_session_id = null;
    task.claim_expiry = null;

    recordTaskTransition(
      task,
      nextTaskStatus,
      callerRole,
      nowIso,
      `Report ${report.report_id} submitted (${completionStatus}).`
    );

    appendEvent(
      snapshot,
      {
        event_type: 'REPORT_SUBMITTED',
        project_id: project.project_id,
        task_id: task.task_id,
        actor_role: callerRole,
        summary: `Antigravity submitted report ${report.report_id} for "${task.title}" (${nextTaskStatus}).`
      },
      nowIso
    );
    markDirty('reports', 'tasks', 'events');

    if (parsed.compact === true) {
      return {
        report: {
          report_id: report.report_id,
          project_id: report.project_id,
          task_id: report.task_id,
          attempt_number: report.attempt_number,
          completion_status: report.completion_status,
          passed_tests: report.passed_tests,
          failed_tests: report.failed_tests,
          submitted_at: report.submitted_at
        },
        task: formatTaskResponse(task, { compact: true })
      };
    }

    return { report, task };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

export function getReport(
  callerRole: DevBridgeRole,
  input: z.infer<typeof getReportInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only ChatGPT role may retrieve review reports via get_report.'
    );
  }

  const parsed = getReportInputSchema.parse(input);
  const includeHistory = parsed.include_history ?? !(parsed.compact === true);
  const { snapshot, storeScope } = readCommStoreSnapshot(callerRole, env);
  const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID, { allowCompleted: true });

  if (parsed.report_id) {
    const report = snapshot.reports.find((r) => r.report_id === parsed.report_id);
    if (!report || report.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'REPORT_NOT_FOUND',
        `Report "${parsed.report_id}" not found in authorized project "${project.project_id}".`
      );
    }
    return {
      ok: true as const,
      role: callerRole,
      store_scope: storeScope,
      report
    };
  }

  if (parsed.task_id) {
    const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
    if (!task || task.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'TASK_NOT_FOUND',
        `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
      );
    }
    const reports = snapshot.reports.filter(
      (r) => r.project_id === project.project_id && r.task_id === parsed.task_id
    );
    if (reports.length === 0) {
      throw new DevBridgeDomainError(
        'REPORT_NOT_FOUND',
        `No reports found for task "${parsed.task_id}".`
      );
    }
    return {
      ok: true as const,
      role: callerRole,
      store_scope: storeScope,
      latest_report: reports[reports.length - 1],
      ...(includeHistory ? { reports } : {}),
      report_count: reports.length
    };
  }

  const projectReports = snapshot.reports
    .filter((r) => r.project_id === project.project_id)
    .slice(-20);

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    reports: projectReports,
    report_count: projectReports.length
  };
}

