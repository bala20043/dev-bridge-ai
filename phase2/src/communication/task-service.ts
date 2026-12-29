import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';
import { appendEvent, mutateCommStore } from '../storage/shared-store.js';
import { resolveAuthorizedProject } from './project-service.js';
import {
  DEFAULT_PROJECT_ID,
  DevBridgeDomainError,
  MAX_TASKS,
  MAX_TEXT_LEN,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TaskPriority,
  TaskRecord,
  safeIdSchema,
  safeRelativeFilePathSchema
} from './schemas.js';
import {
  assertAuthorizedTransition,
  expireStaleTaskClaims,
  recordTaskTransition
} from './task-state-machine.js';

const PRIORITY_WEIGHT: Record<TaskPriority, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1
};

export interface TaskResponseOptions {
  compact?: boolean;
  include_history?: boolean;
}

export function formatTaskResponse(task: TaskRecord, opts: TaskResponseOptions = {}) {
  if (opts.compact === true) {
    return {
      task_id: task.task_id,
      project_id: task.project_id,
      plan_id: task.plan_id,
      title: task.title,
      status: task.status,
      priority: task.priority,
      requires_review: task.requires_review,
      attempt_number: task.attempt_number,
      claim_owner: task.claim_owner,
      claim_session_id: task.claim_session_id,
      claim_expiry: task.claim_expiry,
      related_report_id: task.related_report_id,
      latest_review_id: task.latest_review_id,
      updated_at: task.updated_at,
      history_count: task.status_history.length,
      ...(opts.include_history === true ? { status_history: task.status_history } : {})
    };
  }
  if (opts.include_history === false) {
    const { status_history, ...rest } = task;
    return {
      ...rest,
      history_count: status_history.length
    };
  }
  return task;
}

export const createTaskInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    plan_id: safeIdSchema.optional().describe('Optional associated plan ID within the same project'),
    title: z.string().trim().min(1).max(160),
    instructions: z.string().trim().min(1).max(MAX_TEXT_LEN),
    acceptance_criteria: z.array(z.string().trim().min(1).max(2000)).min(1).max(200),
    requirement_ids: z.array(safeIdSchema).max(1000).optional(),
    verification_method: z.string().trim().min(1).max(120).optional(),
    artifacts: z.array(z.string().trim().min(1).max(260)).max(50).optional(),
    target_files: z.array(safeRelativeFilePathSchema).max(50).optional(),
    depends_on: z.array(safeIdSchema).max(50).optional(),
    brief_revision: z.number().int().positive().optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    initial_status: z.enum(['CREATED', 'READY']).optional(),
    requires_review: z.boolean().optional(),
    idempotency_key: safeIdSchema.optional()
  })
  .strict();

export const getTaskInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema.optional().describe('Specific task ID; omit to list tasks for the project'),
    status: z.enum(TASK_STATUSES).optional().describe('Optional status filter when listing tasks'),
    limit: z.number().int().min(1).max(50).optional(),
    include_history: z
      .boolean()
      .optional()
      .describe('Include full status_history array (default true unless compact=true)'),
    compact: z
      .boolean()
      .optional()
      .describe('Return compact task metadata omitting instructions, acceptance_criteria, and status_history')
  })
  .strict();

export const claimTaskInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema
      .optional()
      .describe('Specific READY task ID to claim; omit to claim next highest-priority READY task'),
    lease_seconds: z.number().int().min(1).max(3600).optional(),
    include_history: z
      .boolean()
      .optional()
      .describe('Include full status_history array (default true unless compact=true)'),
    compact: z
      .boolean()
      .optional()
      .describe('Return compact task metadata omitting instructions, acceptance_criteria, and status_history')
  })
  .strict();

export const updateStatusInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema,
    status: z
      .enum(['IN_PROGRESS', 'TESTING', 'BLOCKED', 'FAILED'])
      .describe('Target execution status for claimed task'),
    note: z.string().trim().max(500).optional(),
    include_history: z
      .boolean()
      .optional()
      .describe('Include full status_history array (default true unless compact=true)'),
    compact: z
      .boolean()
      .optional()
      .describe('Return compact task state confirmation omitting instructions, acceptance_criteria, and status_history')
  })
  .strict();

export const getQueueSummaryInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    limit: z.number().int().min(1).max(50).optional()
  })
  .strict();

export const renewLeaseInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema.describe('Actively claimed task ID owned by this Antigravity session'),
    lease_seconds: z.number().int().min(60).max(3600).optional(),
    compact: z
      .boolean()
      .optional()
      .describe('Return compact lease renewal confirmation (default true)')
  })
  .strict();

export const recoverTaskInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema.describe('Expired/BLOCKED task ID to recover to READY'),
    owner_authorized: z
      .literal(true)
      .describe('Explicit owner authorization confirmation (must be true)'),
    recovery_reason: z.string().trim().min(5).max(500),
    idempotency_key: safeIdSchema.optional()
  })
  .strict();

export function createTask(
  callerRole: DevBridgeRole,
  input: z.infer<typeof createTaskInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only ChatGPT role may create development tasks.'
    );
  }

  const parsed = createTaskInputSchema.parse(input);

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID);

    if (parsed.plan_id) {
      const plan = snapshot.plans.find((p) => p.plan_id === parsed.plan_id);
      if (!plan || plan.project_id !== project.project_id) {
        throw new DevBridgeDomainError(
          'PROJECT_ISOLATION_VIOLATION',
          `Plan "${parsed.plan_id}" does not exist in authorized project "${project.project_id}".`
        );
      }
    }

    const idempKey = parsed.idempotency_key ?? `task_key_${randomUUID()}`;
    const existing = snapshot.tasks.find(
      (t) => t.project_id === project.project_id && t.idempotency_key === idempKey
    );
    if (existing) {
      if (existing.title !== parsed.title || existing.instructions !== parsed.instructions) {
        throw new DevBridgeDomainError(
          'IDEMPOTENCY_CONFLICT',
          `Task idempotency_key "${idempKey}" already used with different content.`
        );
      }
      return { task: existing, idempotent_replay: true };
    }

    if (snapshot.tasks.length >= MAX_TASKS) {
      throw new DevBridgeDomainError(
        'STORE_LIMIT_REACHED',
        `Task limit (${MAX_TASKS}) reached in temporary shared test store.`
      );
    }

    const now = new Date().toISOString();
    const targetInitial = parsed.initial_status ?? 'READY';
    const task: TaskRecord = {
      task_id: `task_${randomUUID()}`,
      project_id: project.project_id,
      plan_id: parsed.plan_id ?? null,
      title: parsed.title,
      instructions: parsed.instructions,
      acceptance_criteria: parsed.acceptance_criteria,
      ...(parsed.requirement_ids !== undefined ? { requirement_ids: parsed.requirement_ids } : {}),
      ...(parsed.verification_method !== undefined ? { verification_method: parsed.verification_method } : {}),
      ...(parsed.artifacts !== undefined ? { artifacts: parsed.artifacts } : {}),
      ...(parsed.target_files !== undefined ? { target_files: parsed.target_files } : {}),
      ...(parsed.depends_on !== undefined ? { depends_on: parsed.depends_on } : {}),
      ...(parsed.brief_revision !== undefined ? { brief_revision: parsed.brief_revision } : {}),
      assigned_role: 'antigravity',
      created_by_role: 'chatgpt',
      status: 'CREATED',
      priority: parsed.priority ?? 'MEDIUM',
      requires_review: parsed.requires_review ?? true,
      created_at: now,
      updated_at: now,
      attempt_number: 0,
      claim_owner: null,
      claim_session_id: null,
      claim_expiry: null,
      idempotency_key: idempKey,
      related_report_id: null,
      latest_review_id: null,
      status_history: [
        {
          from_status: null,
          to_status: 'CREATED',
          changed_by_role: 'chatgpt',
          changed_at: now,
          note: 'Task created by ChatGPT.'
        }
      ]
    };

    if (targetInitial === 'READY') {
      assertAuthorizedTransition(task.status, 'READY', callerRole, task.requires_review);
      recordTaskTransition(task, 'READY', 'chatgpt', now, 'Task released to READY queue.');
    }

    snapshot.tasks.push(task);
    appendEvent(
      snapshot,
      {
        event_type: 'TASK_CREATED',
        project_id: project.project_id,
        task_id: task.task_id,
        actor_role: 'chatgpt',
        summary: `ChatGPT created task "${task.title}" (${task.status}, priority=${task.priority}).`
      },
      now
    );
    markDirty('tasks', 'events');

    return { task, idempotent_replay: false };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

export function releaseTaskToReady(
  callerRole: DevBridgeRole,
  taskId: string,
  projectId: string | undefined,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new DevBridgeDomainError('UNAUTHORIZED_ROLE', 'Only ChatGPT role may release tasks.');
  }

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const project = resolveAuthorizedProject(snapshot, projectId ?? DEFAULT_PROJECT_ID);
    const task = snapshot.tasks.find(
      (t) => t.task_id === taskId && t.project_id === project.project_id
    );
    if (!task) {
      throw new DevBridgeDomainError('TASK_NOT_FOUND', `Task "${taskId}" not found in project.`);
    }
    assertAuthorizedTransition(task.status, 'READY', callerRole, task.requires_review);
    const now = new Date().toISOString();
    recordTaskTransition(task, 'READY', callerRole, now, 'Task transitioned to READY.');
    appendEvent(
      snapshot,
      {
        event_type: 'TASK_READY',
        project_id: project.project_id,
        task_id: task.task_id,
        actor_role: callerRole,
        summary: `Task "${task.title}" moved to READY.`
      },
      now
    );
    markDirty('tasks', 'events');
    return task;
  });

  return { ok: true as const, role: callerRole, store_scope: storeScope, task: result };
}

export function getTask(
  callerRole: DevBridgeRole,
  input: z.infer<typeof getTaskInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  const parsed = getTaskInputSchema.parse(input);

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    expireStaleTaskClaims(snapshot, Date.now(), markDirty);
    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID, { allowCompleted: true });

    if (parsed.task_id) {
      const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
      if (!task || task.project_id !== project.project_id) {
        throw new DevBridgeDomainError(
          'TASK_NOT_FOUND',
          `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
        );
      }
      return {
        mode: 'single' as const,
        task: formatTaskResponse(task, {
          compact: parsed.compact,
          include_history: parsed.include_history
        })
      };
    }

    const filtered = snapshot.tasks
      .filter((t) => t.project_id === project.project_id)
      .filter((t) => (!parsed.status ? true : t.status === parsed.status))
      .slice(-(parsed.limit ?? 20))
      .map((t) =>
        formatTaskResponse(t, {
          compact: parsed.compact,
          include_history: parsed.include_history
        })
      );

    return { mode: 'list' as const, tasks: filtered, count: filtered.length };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

export function claimTask(
  callerRole: DevBridgeRole,
  sessionId: string,
  input: z.infer<typeof claimTaskInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'antigravity') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only Antigravity role may claim development tasks.'
    );
  }

  const parsed = claimTaskInputSchema.parse(input);
  const leaseSeconds = parsed.lease_seconds ?? 900;

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const nowMs = Date.now();
    expireStaleTaskClaims(snapshot, nowMs, markDirty);

    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID);
    let target: TaskRecord | undefined;

    if (parsed.task_id) {
      target = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
      if (!target || target.project_id !== project.project_id) {
        throw new DevBridgeDomainError(
          'TASK_NOT_FOUND',
          `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
        );
      }
      if (target.status === 'CLAIMED' || target.status === 'IN_PROGRESS' || target.status === 'TESTING') {
        throw new DevBridgeDomainError(
          'CONFLICT_ALREADY_CLAIMED',
          `Task "${target.task_id}" is already claimed (status=${target.status}, attempt=${target.attempt_number}).`
        );
      }
      if (target.status !== 'READY') {
        throw new DevBridgeDomainError(
          'INVALID_STATE_TRANSITION',
          `Task "${target.task_id}" cannot be claimed from status "${target.status}".`
        );
      }
    } else {
      const readyTasks = snapshot.tasks
        .filter((t) => t.project_id === project.project_id && t.status === 'READY')
        .sort((a, b) => {
          const prioDiff = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
          if (prioDiff !== 0) return prioDiff;
          return Date.parse(a.created_at) - Date.parse(b.created_at);
        });
      target = readyTasks[0];
      if (!target) {
        throw new DevBridgeDomainError(
          'NO_READY_TASKS',
          `No READY tasks available to claim in project "${project.project_id}".`
        );
      }
    }

    assertAuthorizedTransition(target.status, 'CLAIMED', callerRole, target.requires_review);

    const nowIso = new Date(nowMs).toISOString();
    const expiryIso = new Date(nowMs + leaseSeconds * 1000).toISOString();
    target.attempt_number += 1;
    target.claim_owner = 'antigravity';
    target.claim_session_id = sessionId;
    target.claim_expiry = expiryIso;
    recordTaskTransition(
      target,
      'CLAIMED',
      callerRole,
      nowIso,
      `Claimed attempt ${target.attempt_number} (lease ${leaseSeconds}s).`
    );

    appendEvent(
      snapshot,
      {
        event_type: 'TASK_CLAIMED',
        project_id: project.project_id,
        task_id: target.task_id,
        actor_role: callerRole,
        summary: `Antigravity claimed task "${target.title}" (attempt ${target.attempt_number}).`
      },
      nowIso
    );
    markDirty('tasks', 'events');

    return formatTaskResponse(target, {
      compact: parsed.compact,
      include_history: parsed.include_history
    });
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    task: result
  };
}

export function updateTaskStatus(
  callerRole: DevBridgeRole,
  sessionId: string,
  input: z.infer<typeof updateStatusInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'antigravity') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only Antigravity role may update execution status via update_status.'
    );
  }

  const parsed = updateStatusInputSchema.parse(input);

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const nowMs = Date.now();
    expireStaleTaskClaims(snapshot, nowMs, markDirty);

    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID, { allowCompleted: true });
    const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
    if (!task || task.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'TASK_NOT_FOUND',
        `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
      );
    }

    if (task.claim_owner !== 'antigravity' || !task.claim_session_id) {
      throw new DevBridgeDomainError(
        'CLAIM_REQUIRED',
        `Task "${task.task_id}" does not have an active Antigravity claim (current status=${task.status}).`
      );
    }

    if (task.claim_session_id !== sessionId) {
      throw new DevBridgeDomainError(
        'CLAIM_OWNERSHIP_MISMATCH',
        `Task "${task.task_id}" is actively claimed by a different Antigravity session.`
      );
    }

    assertAuthorizedTransition(task.status, parsed.status, callerRole, task.requires_review);

    const nowIso = new Date(nowMs).toISOString();
    recordTaskTransition(task, parsed.status, callerRole, nowIso, parsed.note);

    if (parsed.status === 'BLOCKED' || parsed.status === 'FAILED') {
      task.claim_owner = null;
      task.claim_session_id = null;
      task.claim_expiry = null;
    }

    appendEvent(
      snapshot,
      {
        event_type: 'TASK_STATUS_UPDATED',
        project_id: project.project_id,
        task_id: task.task_id,
        actor_role: callerRole,
        summary: `Antigravity moved task "${task.title}" to ${parsed.status}.`
      },
      nowIso
    );
    markDirty('tasks', 'events');
    return formatTaskResponse(task, {
      compact: parsed.compact,
      include_history: parsed.include_history
    });
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    task: result
  };
}

/**
 * Owner-authorized recovery of an expired/BLOCKED task back to READY without
 * bypassing active claim leases, overwriting prior reports/reviews, or forging sessions.
 */
export function recoverTask(
  callerRole: DevBridgeRole,
  input: z.infer<typeof recoverTaskInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only ChatGPT role with explicit owner authorization may recover a blocked task.'
    );
  }

  const parsed = recoverTaskInputSchema.parse(input);
  if (parsed.owner_authorized !== true) {
    throw new DevBridgeDomainError(
      'OWNER_AUTHORIZATION_REQUIRED',
      'Explicit owner_authorized=true confirmation is required for task recovery.'
    );
  }

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const nowMs = Date.now();
    expireStaleTaskClaims(snapshot, nowMs, markDirty);

    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID, { allowCompleted: true });
    const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
    if (!task || task.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'TASK_NOT_FOUND',
        `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
      );
    }

    if (parsed.idempotency_key) {
      const idempTag = `[key:${parsed.idempotency_key}]`;
      const priorIdempotent = snapshot.events.find(
        (ev) =>
          ev.event_type === 'TASK_RECOVERED' &&
          ev.project_id === project.project_id &&
          ev.task_id === task.task_id &&
          ev.summary.includes(idempTag)
      );
      if (priorIdempotent) {
        throw new DevBridgeDomainError(
          'DUPLICATE_RECOVERY',
          `Recovery idempotency_key "${parsed.idempotency_key}" was already applied to task "${task.task_id}".`
        );
      }
    }

    if (task.status === 'READY') {
      throw new DevBridgeDomainError(
        'DUPLICATE_RECOVERY',
        `Task "${task.task_id}" is already READY and does not need duplicate recovery.`
      );
    }

    if (task.status === 'COMPLETED') {
      throw new DevBridgeDomainError(
        'INVALID_STATE_TRANSITION',
        `Completed task "${task.task_id}" cannot be recovered.`
      );
    }

    if (
      (task.status === 'CLAIMED' || task.status === 'IN_PROGRESS' || task.status === 'TESTING') &&
      task.claim_expiry &&
      nowMs < Date.parse(task.claim_expiry)
    ) {
      throw new DevBridgeDomainError(
        'ACTIVE_CLAIM_LEASE',
        `Task "${task.task_id}" has an active claim lease until ${task.claim_expiry} and cannot be recovered before expiry.`
      );
    }

    if (task.status !== 'BLOCKED') {
      throw new DevBridgeDomainError(
        'INVALID_STATE_TRANSITION',
        `Task "${task.task_id}" cannot be recovered from status "${task.status}". Only expired BLOCKED tasks are eligible.`
      );
    }

    assertAuthorizedTransition('BLOCKED', 'READY', callerRole, task.requires_review);

    const nowIso = new Date(nowMs).toISOString();
    task.claim_owner = null;
    task.claim_session_id = null;
    task.claim_expiry = null;

    const note = `Owner-authorized recovery to READY: ${parsed.recovery_reason}`.slice(0, 500);
    recordTaskTransition(task, 'READY', callerRole, nowIso, note);

    const idempTag = parsed.idempotency_key ? ` [key:${parsed.idempotency_key}]` : '';
    const eventSummary = `Owner-authorized recovery moved task "${task.title}" (attempt ${task.attempt_number}) from BLOCKED to READY: ${parsed.recovery_reason}${idempTag}`.slice(
      0,
      500
    );
    appendEvent(
      snapshot,
      {
        event_type: 'TASK_RECOVERED',
        project_id: project.project_id,
        task_id: task.task_id,
        actor_role: callerRole,
        summary: eventSummary
      },
      nowIso
    );
    markDirty('tasks', 'events');

    return {
      task,
      recovered_from: 'BLOCKED' as const,
      recovered_at: nowIso,
      recovery_reason: parsed.recovery_reason,
      preserved_attempt_number: task.attempt_number,
      preserved_report_id: task.related_report_id,
      preserved_review_id: task.latest_review_id
    };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

/**
 * Role-scoped compact queue summary for low-token polling/discovery without exposing
 * full instructions, acceptance_criteria, status_history, or other sessions' IDs.
 */
export function getQueueSummary(
  callerRole: DevBridgeRole,
  sessionId: string,
  input: z.infer<typeof getQueueSummaryInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt' && callerRole !== 'antigravity') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only authorized ChatGPT or Antigravity roles may query queue summary.'
    );
  }

  const parsed = getQueueSummaryInputSchema.parse(input);
  const limit = parsed.limit ?? 20;

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    expireStaleTaskClaims(snapshot, Date.now(), markDirty);
    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID, { allowCompleted: true });
    const projectTasks = snapshot.tasks.filter((t) => t.project_id === project.project_id);

    const statusCounts: Record<string, number> = {};
    for (const task of projectTasks) {
      statusCounts[task.status] = (statusCounts[task.status] ?? 0) + 1;
    }

    const actionable =
      callerRole === 'antigravity'
        ? projectTasks
            .filter(
              (t) =>
                t.status === 'READY' ||
                t.status === 'CLAIMED' ||
                t.status === 'IN_PROGRESS' ||
                t.status === 'TESTING'
            )
            .sort((a, b) => {
              const prioDiff = PRIORITY_WEIGHT[b.priority] - PRIORITY_WEIGHT[a.priority];
              if (prioDiff !== 0) return prioDiff;
              return Date.parse(a.created_at) - Date.parse(b.created_at);
            })
            .slice(0, limit)
            .map((t) => ({
              task_id: t.task_id,
              title: t.title,
              status: t.status,
              priority: t.priority,
              attempt_number: t.attempt_number,
              updated_at: t.updated_at,
              claim_expiry: t.claim_expiry,
              latest_review_id: t.latest_review_id,
              owned_by_current_session:
                t.claim_owner === 'antigravity' && t.claim_session_id === sessionId
            }))
        : projectTasks
            .filter((t) => t.status === 'WAITING_FOR_REVIEW' || t.status === 'BLOCKED')
            .slice(0, limit)
            .map((t) => ({
              task_id: t.task_id,
              title: t.title,
              status: t.status,
              priority: t.priority,
              attempt_number: t.attempt_number,
              updated_at: t.updated_at,
              related_report_id: t.related_report_id,
              latest_review_id: t.latest_review_id
            }));

    return {
      project_id: project.project_id,
      status_counts: statusCounts,
      actionable_count: actionable.length,
      actionable_tasks: actionable
    };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

/**
 * Extends the active claim lease for the exact Antigravity session that owns the claim.
 */
export function renewLease(
  callerRole: DevBridgeRole,
  sessionId: string,
  input: z.infer<typeof renewLeaseInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'antigravity') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only Antigravity role may renew an active claim lease.'
    );
  }

  const parsed = renewLeaseInputSchema.parse(input);
  const leaseSeconds = parsed.lease_seconds ?? 900;
  const compact = parsed.compact ?? true;

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const nowMs = Date.now();
    expireStaleTaskClaims(snapshot, nowMs, markDirty);

    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID, { allowCompleted: true });
    const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
    if (!task || task.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'TASK_NOT_FOUND',
        `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
      );
    }

    if (task.status !== 'CLAIMED' && task.status !== 'IN_PROGRESS' && task.status !== 'TESTING') {
      throw new DevBridgeDomainError(
        'CLAIM_REQUIRED',
        `Task "${task.task_id}" cannot renew lease in status "${task.status}".`
      );
    }

    if (task.claim_owner !== 'antigravity' || !task.claim_session_id) {
      throw new DevBridgeDomainError(
        'CLAIM_REQUIRED',
        `Task "${task.task_id}" does not have an active Antigravity claim.`
      );
    }

    if (task.claim_session_id !== sessionId) {
      throw new DevBridgeDomainError(
        'CLAIM_OWNERSHIP_MISMATCH',
        `Task "${task.task_id}" is actively claimed by a different Antigravity session.`
      );
    }

    const nowIso = new Date(nowMs).toISOString();
    const expiryIso = new Date(nowMs + leaseSeconds * 1000).toISOString();
    task.claim_expiry = expiryIso;
    task.updated_at = nowIso;

    appendEvent(
      snapshot,
      {
        event_type: 'TASK_LEASE_RENEWED',
        project_id: project.project_id,
        task_id: task.task_id,
        actor_role: callerRole,
        summary: `Antigravity renewed claim lease on "${task.title}" (attempt ${task.attempt_number}, +${leaseSeconds}s).`
      },
      nowIso
    );
    markDirty('tasks', 'events');

    return {
      task_id: task.task_id,
      project_id: task.project_id,
      status: task.status,
      attempt_number: task.attempt_number,
      claim_expiry: task.claim_expiry,
      lease_seconds: leaseSeconds,
      ...(compact ? {} : { task })
    };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

