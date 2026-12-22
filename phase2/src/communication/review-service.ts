import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';
import { appendEvent, mutateCommStore, readCommStoreSnapshot } from '../storage/shared-store.js';
import { normalizeRequirementCheckResult } from '../core/execution-readiness.js';
import { resolveAuthorizedProject } from './project-service.js';
import {
  DEFAULT_PROJECT_ID,
  DevBridgeDomainError,
  MAX_RECORDS,
  MAX_SUMMARY_LEN,
  REVIEW_DECISIONS,
  ReviewRecord,
  TaskStatus,
  safeIdSchema
} from './schemas.js';
import { assertAuthorizedTransition, recordTaskTransition } from './task-state-machine.js';

export const submitReviewInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema,
    report_id: safeIdSchema,
    review_decision: z.enum(REVIEW_DECISIONS),
    review_summary: z.string().trim().min(1).max(MAX_SUMMARY_LEN),
    identified_problems: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
    requested_corrections: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
    reopen_ready: z
      .boolean()
      .optional()
      .describe('When decision is CHANGES_REQUIRED, move task to READY (default true) or BLOCKED'),
    idempotency_key: safeIdSchema.optional()
  })
  .strict();

export function submitReview(
  callerRole: DevBridgeRole,
  input: z.infer<typeof submitReviewInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only ChatGPT role may submit implementation reviews.'
    );
  }

  const parsed = submitReviewInputSchema.parse(input);

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID);

    const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
    if (!task || task.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'TASK_NOT_FOUND',
        `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
      );
    }

    const report = snapshot.reports.find((r) => r.report_id === parsed.report_id);
    if (!report || report.project_id !== project.project_id || report.task_id !== task.task_id) {
      throw new DevBridgeDomainError(
        'REPORT_NOT_FOUND',
        `Report "${parsed.report_id}" does not belong to task "${task.task_id}".`
      );
    }

    if (task.status !== 'WAITING_FOR_REVIEW') {
      throw new DevBridgeDomainError(
        'INVALID_STATE_TRANSITION',
        `Task "${task.task_id}" is not waiting for review (current status=${task.status}).`
      );
    }

    const existingForReport = snapshot.reviews.find(
      (rv) => rv.task_id === task.task_id && rv.report_id === report.report_id
    );
    if (existingForReport) {
      throw new DevBridgeDomainError(
        'DUPLICATE_REVIEW',
        `Report "${report.report_id}" has already been reviewed (${existingForReport.review_id}).`
      );
    }

    if (snapshot.reviews.length >= MAX_RECORDS) {
      throw new DevBridgeDomainError(
        'STORE_LIMIT_REACHED',
        `Review limit (${MAX_RECORDS}) reached in temporary shared test store.`
      );
    }

    let nextStatus: TaskStatus;
    if (parsed.review_decision === 'ACCEPTED') {
      const taskReqIds = Array.isArray((task as unknown as Record<string, unknown>).requirement_ids)
        ? ((task as unknown as Record<string, unknown>).requirement_ids as unknown[])
            .map((id) => String(id ?? '').trim())
            .filter(Boolean)
        : [];
      const repEvidence = report.evidence as Record<string, unknown> | undefined;
      const repChecks = repEvidence && Array.isArray(repEvidence.requirementChecks)
        ? repEvidence.requirementChecks
        : null;
      if (taskReqIds.length > 0 && (!repChecks || repChecks.length === 0)) {
        throw new DevBridgeDomainError(
          'INVALID_REVIEW_EVIDENCE',
          'Cannot accept review for requirement-linked task when requirementChecks evidence is missing or empty.'
        );
      }
      if (repChecks) {
        for (const rawChk of repChecks) {
          if (!rawChk || typeof rawChk !== 'object' || Array.isArray(rawChk)) {
            throw new DevBridgeDomainError('INVALID_REVIEW_EVIDENCE', 'Malformed requirementChecks entry.');
          }
          const norm = normalizeRequirementCheckResult(rawChk as Record<string, unknown>);
          if (!norm.ok || norm.status !== 'PASS') {
            throw new DevBridgeDomainError(
              'INVALID_REVIEW_EVIDENCE',
              norm.ok
                ? `Cannot accept review when requirement check status is ${norm.status}.`
                : norm.reason
            );
          }
        }
      }
      nextStatus = 'COMPLETED';
    } else if (parsed.review_decision === 'CHANGES_REQUIRED') {
      nextStatus = parsed.reopen_ready === false ? 'BLOCKED' : 'READY';
    } else {
      nextStatus = 'FAILED';
    }

    assertAuthorizedTransition(task.status, nextStatus, callerRole, task.requires_review);

    const now = new Date().toISOString();
    const review: ReviewRecord = {
      review_id: `rev_${randomUUID()}`,
      project_id: project.project_id,
      task_id: task.task_id,
      report_id: report.report_id,
      reviewed_by_role: 'chatgpt',
      idempotency_key: parsed.idempotency_key ?? `rev_key_${randomUUID()}`,
      review_summary: parsed.review_summary,
      identified_problems: parsed.identified_problems ?? [],
      requested_corrections: parsed.requested_corrections ?? [],
      review_decision: parsed.review_decision,
      review_timestamp: now
    };

    snapshot.reviews.push(review);
    task.latest_review_id = review.review_id;
    recordTaskTransition(
      task,
      nextStatus,
      callerRole,
      now,
      `Review ${review.review_id} decision=${review.review_decision}.`
    );

    appendEvent(
      snapshot,
      {
        event_type: 'REVIEW_SUBMITTED',
        project_id: project.project_id,
        task_id: task.task_id,
        actor_role: callerRole,
        summary: `ChatGPT reviewed report ${report.report_id} (${review.review_decision}); task is now ${nextStatus}.`
      },
      now
    );
    markDirty('reviews', 'tasks', 'events');

    return { review, task, preserved_report_id: report.report_id };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

export const getReviewInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema.optional().describe('Retrieve review(s) associated with this task ID'),
    review_id: safeIdSchema.optional().describe('Specific review ID to retrieve'),
    include_history: z
      .boolean()
      .optional()
      .describe('Include full reviews[] history array (default true; set false for compact response)'),
    compact: z
      .boolean()
      .optional()
      .describe('Return compact response omitting redundant reviews[] array unless include_history=true')
  })
  .strict();

export function getReview(
  callerRole: DevBridgeRole,
  input: z.infer<typeof getReviewInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt' && callerRole !== 'antigravity') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only authorized ChatGPT or Antigravity roles may retrieve reviews via get_review.'
    );
  }

  const parsed = getReviewInputSchema.parse(input);
  const includeHistory = parsed.include_history ?? !(parsed.compact === true);
  const { snapshot, storeScope } = readCommStoreSnapshot(callerRole, env);
  const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID);

  if (parsed.review_id) {
    const review = snapshot.reviews.find((r) => r.review_id === parsed.review_id);
    if (
      !review ||
      review.project_id !== project.project_id ||
      (parsed.task_id && review.task_id !== parsed.task_id)
    ) {
      throw new DevBridgeDomainError(
        'REVIEW_NOT_FOUND',
        `Review "${parsed.review_id}" not found in authorized project "${project.project_id}".`
      );
    }
    return {
      ok: true as const,
      role: callerRole,
      store_scope: storeScope,
      latest_review: review,
      ...(parsed.compact ? {} : { review }),
      ...(includeHistory ? { reviews: [review] } : {}),
      review_count: 1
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
    const reviews = snapshot.reviews.filter(
      (r) => r.project_id === project.project_id && r.task_id === parsed.task_id
    );
    if (reviews.length === 0) {
      throw new DevBridgeDomainError(
        'REVIEW_NOT_FOUND',
        `No reviews found for task "${parsed.task_id}".`
      );
    }
    return {
      ok: true as const,
      role: callerRole,
      store_scope: storeScope,
      latest_review: reviews[reviews.length - 1],
      ...(includeHistory ? { reviews } : {}),
      review_count: reviews.length
    };
  }

  const projectReviews = snapshot.reviews
    .filter((r) => r.project_id === project.project_id)
    .slice(-20);

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    latest_review: projectReviews.at(-1) ?? null,
    ...(includeHistory ? { reviews: projectReviews } : {}),
    review_count: projectReviews.length
  };
}

