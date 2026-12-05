export interface ElapsedTimeProjectLike {
  status?: unknown;
  elapsed_seconds?: unknown;
  last_started_at?: unknown;
  target_duration_minutes?: unknown;
}

/**
 * Single authoritative elapsed-seconds calculation shared by bridge and orchestrator.
 * Adds live delta only while status === 'RUNNING' with a valid last_started_at timestamp.
 */
export function computeAuthoritativeElapsedSeconds(
  project: ElapsedTimeProjectLike,
  nowMs = Date.now()
): number {
  const base = Math.max(0, Math.floor(Number(project.elapsed_seconds ?? 0) || 0));
  if (String(project.status ?? '').toUpperCase() !== 'RUNNING' || !project.last_started_at) {
    return base;
  }
  const startedMs = Date.parse(String(project.last_started_at));
  if (!Number.isFinite(startedMs)) {
    return base;
  }
  return base + Math.max(0, Math.floor((nowMs - startedMs) / 1000));
}

export function isProjectBudgetExceeded(
  project: ElapsedTimeProjectLike,
  nowMs = Date.now()
): boolean {
  const targetMinutes = Number(project.target_duration_minutes ?? 0);
  if (targetMinutes <= 0) return false;
  return computeAuthoritativeElapsedSeconds(project, nowMs) >= targetMinutes * 60;
}

