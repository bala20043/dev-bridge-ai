export interface ElapsedTimeProjectLike {
  status?: unknown;
  elapsed_seconds?: unknown;
  elapsed_ms_remainder?: unknown;
  last_started_at?: unknown;
  target_duration_minutes?: unknown;
  heartbeat_expires_at?: unknown;
}

export const DEFAULT_HEARTBEAT_LEASE_SECONDS = 900;

/**
 * Returns true if the project is marked RUNNING but its server-authoritative heartbeat lease has expired.
 */
export function isHeartbeatLeaseExpired(
  project: ElapsedTimeProjectLike,
  nowMs = Date.now()
): boolean {
  if (String(project.status ?? '').toUpperCase() !== 'RUNNING' || !project.heartbeat_expires_at) {
    return false;
  }
  const hbMs = Date.parse(String(project.heartbeat_expires_at));
  return Number.isFinite(hbMs) && hbMs <= nowMs;
}

/**
 * Single authoritative elapsed-seconds calculation shared by bridge and orchestrator.
 * Adds live delta only while status === 'RUNNING' with a valid last_started_at timestamp,
 * bounded by heartbeat_expires_at so offline/disconnected intervals never drain user time budget.
 */
export function computeAuthoritativeElapsedSeconds(
  project: ElapsedTimeProjectLike,
  nowMs = Date.now()
): number {
  const base = Math.max(0, Math.floor(Number(project.elapsed_seconds ?? 0) || 0));
  const remainderMs = Math.max(0, Math.min(999, Math.floor(Number(project.elapsed_ms_remainder ?? 0) || 0)));
  if (String(project.status ?? '').toUpperCase() !== 'RUNNING' || !project.last_started_at) {
    return base;
  }
  const startedMs = Date.parse(String(project.last_started_at));
  if (!Number.isFinite(startedMs)) {
    return base;
  }
  let effectiveEndMs = nowMs;
  if (project.heartbeat_expires_at) {
    const hbMs = Date.parse(String(project.heartbeat_expires_at));
    if (Number.isFinite(hbMs)) {
      effectiveEndMs = Math.min(nowMs, hbMs);
    }
  }
  const deltaMs = Math.max(0, Math.floor(effectiveEndMs - startedMs));
  const rawSec = Math.floor((base * 1000 + remainderMs + deltaMs) / 1000);
  const targetMinutes = Number(project.target_duration_minutes ?? 0);
  if (Number.isFinite(targetMinutes) && targetMinutes > 0) {
    const capSec = Math.round(targetMinutes * 60);
    return Math.max(base, Math.min(capSec, rawSec));
  }
  return rawSec;
}

export type BudgetStage = 'plan' | 'develop' | 'test' | 'review';

export interface StageTimeAllocation {
  expired: boolean;
  remainingProjectMs: number | null;
  allocatedMs: number | null;
  printTimeoutSec: number;
  divideRecommended: boolean;
  reservedReviewMs: number;
}

const MIN_PRINT_BUFFER_SEC = 15;

export function computeElapsedSecondsGraceBuffer(allocatedMs: number | null): number {
  if (allocatedMs === null || allocatedMs <= 0) return 0;
  const totalSec = Math.ceil(allocatedMs / 1000);
  if (totalSec >= 30) {
    return totalSec - MIN_PRINT_BUFFER_SEC;
  }
  return Math.max(1, Math.floor(totalSec * 0.85));
}

/**
 * Returns remaining user-selected development budget in milliseconds, or null when uncapped (0 min).
 */
export function computeRemainingProjectMs(
  project: ElapsedTimeProjectLike,
  nowMs = Date.now()
): number | null {
  const targetMinutes = Number(project.target_duration_minutes ?? 0);
  if (!Number.isFinite(targetMinutes) || targetMinutes <= 0) {
    return null;
  }
  const totalMs = Math.round(targetMinutes * 60_000);
  const elapsedMs = computeAuthoritativeElapsedSeconds(project, nowMs) * 1000;
  return Math.max(0, totalMs - elapsedMs);
}

/**
 * Dynamically allocates planning, development, testing, or review time strictly within the
 * user's remaining project duration (never substituting an arbitrary fixed development limit).
 */
export function allocateStageTimeBudget(params: {
  project: ElapsedTimeProjectLike;
  stage: BudgetStage;
  remainingTaskCount?: number;
  nowMs?: number;
  cliMaxTurnTimeoutMs?: number | null;
}): StageTimeAllocation {
  const remainingProjectMs = computeRemainingProjectMs(params.project, params.nowMs ?? Date.now());
  const cliCapMs =
    params.cliMaxTurnTimeoutMs !== undefined &&
    params.cliMaxTurnTimeoutMs !== null &&
    Number.isFinite(params.cliMaxTurnTimeoutMs) &&
    params.cliMaxTurnTimeoutMs > 0
      ? Math.round(params.cliMaxTurnTimeoutMs)
      : null;

  if (remainingProjectMs !== null && remainingProjectMs <= 0) {
    return {
      expired: true,
      remainingProjectMs: 0,
      allocatedMs: 0,
      printTimeoutSec: 0,
      divideRecommended: false,
      reservedReviewMs: 0
    };
  }

  if (remainingProjectMs === null) {
    const allocatedMs = cliCapMs;
    return {
      expired: false,
      remainingProjectMs: null,
      allocatedMs,
      printTimeoutSec: computeElapsedSecondsGraceBuffer(allocatedMs),
      divideRecommended: false,
      reservedReviewMs: 0
    };
  }

  const tasks = Math.max(1, Math.floor(params.remainingTaskCount ?? 1));
  let idealMs: number;
  let reservedReviewMs = 0;

  if (params.stage === 'plan') {
    const minPlanFloor = Math.min(remainingProjectMs, 10_000);
    idealMs = Math.max(minPlanFloor, Math.round(remainingProjectMs * 0.15));
    reservedReviewMs = Math.max(0, remainingProjectMs - idealMs);
  } else if (params.stage === 'review') {
    const reviewShare = tasks <= 1 ? 1.0 : Math.max(0.2, 1 / (tasks + 1));
    const minReviewFloor = Math.min(remainingProjectMs, 10_000);
    idealMs = Math.min(
      remainingProjectMs,
      Math.max(minReviewFloor, Math.round(remainingProjectMs * reviewShare))
    );
    reservedReviewMs = 0;
  } else {
    reservedReviewMs =
      remainingProjectMs > 15_000
        ? Math.min(remainingProjectMs - 10_000, Math.max(10_000, Math.round(remainingProjectMs * 0.2)))
        : 0;
    const devPoolMs = Math.max(1, remainingProjectMs - reservedReviewMs);
    const waveDivisor = Math.max(1, Math.min(tasks, 4));
    idealMs = Math.max(1, Math.round(devPoolMs / waveDivisor));
  }

  const divideRecommended = Boolean(cliCapMs !== null && idealMs > cliCapMs);
  const allocatedMs = cliCapMs !== null ? Math.min(idealMs, cliCapMs) : idealMs;
  return {
    expired: false,
    remainingProjectMs,
    allocatedMs,
    printTimeoutSec: computeElapsedSecondsGraceBuffer(allocatedMs),
    divideRecommended,
    reservedReviewMs
  };
}

export function isProjectBudgetExceeded(
  project: ElapsedTimeProjectLike,
  nowMs = Date.now()
): boolean {
  const remaining = computeRemainingProjectMs(project, nowMs);
  return remaining !== null && remaining <= 0;
}

