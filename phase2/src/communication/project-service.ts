import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';
import { CommStoreSnapshot, readCommStoreSnapshot } from '../storage/shared-store.js';
import {
  DEFAULT_PROJECT_ID,
  DevBridgeDomainError,
  ProjectRecord,
  safeIdSchema
} from './schemas.js';

export const getProjectInputSchema = z
  .object({
    project_id: safeIdSchema
      .optional()
      .describe('Authorized project ID (defaults to the DevBridge Communication Test project)')
  })
  .strict();

export function resolveAuthorizedProject(
  snapshot: CommStoreSnapshot,
  requestedProjectId?: string
): ProjectRecord {
  const targetId = requestedProjectId ?? DEFAULT_PROJECT_ID;
  const project = snapshot.projects.find((p) => p.project_id === targetId);
  if (!project) {
    throw new DevBridgeDomainError(
      'PROJECT_NOT_FOUND',
      `Unknown or unauthorized project ID "${targetId}".`
    );
  }
  if (project.project_status !== 'ACTIVE') {
    throw new DevBridgeDomainError(
      'PROJECT_NOT_ACTIVE',
      `Project "${targetId}" is not active (status=${project.project_status}).`
    );
  }
  return project;
}

export function getProject(
  callerRole: DevBridgeRole,
  input: z.infer<typeof getProjectInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  const { snapshot, storeScope } = readCommStoreSnapshot(callerRole, env);
  const project = resolveAuthorizedProject(snapshot, input.project_id);

  const projectPlans = snapshot.plans.filter((p) => p.project_id === project.project_id);
  const projectTasks = snapshot.tasks.filter((t) => t.project_id === project.project_id);
  const projectReports = snapshot.reports.filter((r) => r.project_id === project.project_id);
  const projectReviews = snapshot.reviews.filter((r) => r.project_id === project.project_id);

  const statusCounts: Record<string, number> = {};
  for (const task of projectTasks) {
    statusCounts[task.status] = (statusCounts[task.status] ?? 0) + 1;
  }

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    project,
    summary: {
      plan_count: projectPlans.length,
      latest_plan_id: projectPlans.at(-1)?.plan_id ?? null,
      task_count: projectTasks.length,
      report_count: projectReports.length,
      review_count: projectReviews.length,
      task_status_counts: statusCounts
    }
  };
}

