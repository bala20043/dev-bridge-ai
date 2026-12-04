import { DevBridgeRole } from '../common/config.js';
import { CommStoreSnapshot, DirtyCollectionKey, appendEvent } from '../storage/shared-store.js';
import { DevBridgeDomainError, TaskRecord, TaskStatus } from './schemas.js';

const ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  CREATED: ['READY', 'CANCELLED'],
  READY: ['CLAIMED', 'BLOCKED', 'CANCELLED'],
  CLAIMED: ['IN_PROGRESS', 'BLOCKED', 'FAILED', 'CANCELLED'],
  IN_PROGRESS: ['TESTING', 'BLOCKED', 'FAILED', 'CANCELLED'],
  TESTING: ['WAITING_FOR_REVIEW', 'BLOCKED', 'FAILED', 'CANCELLED'],
  WAITING_FOR_REVIEW: ['COMPLETED', 'READY', 'BLOCKED', 'FAILED'],
  COMPLETED: [],
  FAILED: ['READY', 'CANCELLED'],
  BLOCKED: ['READY', 'CANCELLED'],
  CANCELLED: []
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertAuthorizedTransition(
  from: TaskStatus,
  to: TaskStatus,
  actorRole: DevBridgeRole,
  requiresReview: boolean
): void {
  if (!canTransition(from, to)) {
    throw new DevBridgeDomainError(
      'INVALID_STATE_TRANSITION',
      `Transition from "${from}" to "${to}" is not allowed.`
    );
  }

  if (to === 'COMPLETED' && requiresReview && actorRole !== 'chatgpt') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_COMPLETION',
      'Tasks requiring review can only be marked COMPLETED through an authorized ChatGPT review acceptance.'
    );
  }

  if (actorRole === 'antigravity') {
    const allowedTargets = new Set<TaskStatus>([
      'CLAIMED',
      'IN_PROGRESS',
      'TESTING',
      'WAITING_FOR_REVIEW',
      'BLOCKED',
      'FAILED'
    ]);
    if (!allowedTargets.has(to)) {
      throw new DevBridgeDomainError(
        'UNAUTHORIZED_TRANSITION',
        `Antigravity role cannot transition tasks to "${to}".`
      );
    }
  }
}

export function recordTaskTransition(
  task: TaskRecord,
  to: TaskStatus,
  actorRole: DevBridgeRole | 'system',
  timestamp: string,
  note?: string
): void {
  const from = task.status;
  task.status = to;
  task.updated_at = timestamp;
  task.status_history.push({
    from_status: from,
    to_status: to,
    changed_by_role: actorRole,
    changed_at: timestamp,
    ...(note ? { note } : {})
  });
  if (task.status_history.length > 100) {
    task.status_history = task.status_history.slice(-100);
  }
}

const EXPIRABLE_CLAIM_STATES = new Set<TaskStatus>(['CLAIMED', 'IN_PROGRESS', 'TESTING']);

/**
 * Safely expires overdue task claims by moving them to BLOCKED without
 * automatically re-queuing potentially destructive work to READY.
 */
export function expireStaleTaskClaims(
  snapshot: CommStoreSnapshot,
  nowMs: number,
  markDirty: (...keys: DirtyCollectionKey[]) => void
): number {
  let expiredCount = 0;
  const nowIso = new Date(nowMs).toISOString();

  for (const task of snapshot.tasks) {
    if (!EXPIRABLE_CLAIM_STATES.has(task.status) || !task.claim_expiry) {
      continue;
    }
    const expiryMs = Date.parse(task.claim_expiry);
    if (Number.isNaN(expiryMs) || nowMs < expiryMs) {
      continue;
    }

    task.claim_owner = null;
    task.claim_session_id = null;
    task.claim_expiry = null;
    recordTaskTransition(
      task,
      'BLOCKED',
      'system',
      nowIso,
      `Claim lease expired on attempt ${task.attempt_number}; task moved safely to BLOCKED pending explicit review.`
    );
    appendEvent(
      snapshot,
      {
        event_type: 'TASK_CLAIM_EXPIRED',
        project_id: task.project_id,
        task_id: task.task_id,
        actor_role: 'system',
        summary: `Claim expired for task "${task.title}" (attempt ${task.attempt_number}); transitioned to BLOCKED.`
      },
      nowIso
    );
    expiredCount += 1;
  }

  if (expiredCount > 0) {
    markDirty('tasks', 'events');
  }
  return expiredCount;
}

