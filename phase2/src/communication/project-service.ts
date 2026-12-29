import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';
import { appendEvent, CommStoreSnapshot, mutateCommStore, readCommStoreSnapshot } from '../storage/shared-store.js';
import {
  DEFAULT_PROJECT_ID,
  DevBridgeDomainError,
  ProjectRecord,
  safeIdSchema,
  safeRelativeFilePathSchema
} from './schemas.js';

export const AUTHORIZED_TEST_WORKSPACE_ROOT = 'phase2/test-workspace/';
export const MAX_AUTHORIZED_PROJECTS = 20;

export const getProjectInputSchema = z
  .object({
    project_id: safeIdSchema
      .optional()
      .describe('Authorized project ID (defaults to the DevBridge Communication Test project)')
  })
  .strict();

export const registerProjectInputSchema = z
  .object({
    project_id: safeIdSchema,
    project_name: z.string().trim().min(1).max(160),
    project_description: z.string().trim().min(1).max(128000),
    requirements: z.array(z.string().trim().min(1).max(2000)).min(1).max(1000),
    approved_workspace_ref: z.string().trim().min(1).max(260),
    raw_features: z.string().max(128000).optional(),
    instructions: z.string().max(128000).optional(),
    languages: z.string().max(500).optional(),
    project_types: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    target_duration_minutes: z.number().int().min(0).optional(),
    brief_revision: z.number().int().positive().optional(),
    brief_hash: z.string().trim().max(128).optional(),
    brief_spec: z.record(z.string(), z.unknown()).optional()
  })
  .strict();

export function normalizeWorkspaceRef(rawRef: string): string {
  const safe = safeRelativeFilePathSchema.parse(rawRef);
  const posix = safe.replace(/\\/g, '/').replace(/\/+$/, '');
  return `${posix}/`;
}

export function assertApprovedTestWorkspaceRef(rawRef: string): string {
  let normalized: string;
  try {
    normalized = normalizeWorkspaceRef(rawRef);
  } catch (err) {
    throw new DevBridgeDomainError(
      'WORKSPACE_ISOLATION_VIOLATION',
      err instanceof Error ? err.message : 'Invalid approved workspace reference.'
    );
  }
  if (
    !normalized.startsWith(AUTHORIZED_TEST_WORKSPACE_ROOT) ||
    normalized === AUTHORIZED_TEST_WORKSPACE_ROOT
  ) {
    throw new DevBridgeDomainError(
      'WORKSPACE_ISOLATION_VIOLATION',
      `Approved workspace "${rawRef}" must reside in a dedicated subdirectory under "${AUTHORIZED_TEST_WORKSPACE_ROOT}".`
    );
  }
  return normalized;
}

export function assertPathWithinProjectWorkspace(
  project: Pick<ProjectRecord, 'project_id' | 'approved_workspace_ref'>,
  candidatePath: string
): string {
  let safeCandidate: string;
  try {
    safeCandidate = safeRelativeFilePathSchema.parse(candidatePath).replace(/\\/g, '/');
  } catch (err) {
    throw new DevBridgeDomainError(
      'WORKSPACE_ISOLATION_VIOLATION',
      err instanceof Error ? err.message : 'Invalid workspace-relative file path.'
    );
  }

  let baseDir = project.approved_workspace_ref.replace(/\\/g, '/').replace(/\/+$/, '');
  if (baseDir.startsWith('devbridge-ai/')) {
    baseDir = baseDir.slice('devbridge-ai/'.length);
  }
  const requiredPrefix = `${baseDir}/`;
  if (!safeCandidate.startsWith(requiredPrefix) || safeCandidate.length <= requiredPrefix.length) {
    throw new DevBridgeDomainError(
      'WORKSPACE_ISOLATION_VIOLATION',
      `Path "${candidatePath}" escapes approved workspace "${project.approved_workspace_ref}" for project "${project.project_id}".`
    );
  }
  return safeCandidate;
}

export function resolveAuthorizedProject(
  snapshot: CommStoreSnapshot,
  requestedProjectId?: string,
  options: { allowCompleted?: boolean } = {}
): ProjectRecord {
  const targetId = requestedProjectId ?? DEFAULT_PROJECT_ID;
  const project = snapshot.projects.find((p) => p.project_id === targetId);
  if (!project) {
    throw new DevBridgeDomainError(
      'PROJECT_NOT_FOUND',
      `Unknown or unauthorized project ID "${targetId}".`
    );
  }
  const allowed =
    project.project_status === 'ACTIVE' ||
    (options.allowCompleted === true && project.project_status === 'COMPLETED');
  if (!allowed) {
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
  const project = resolveAuthorizedProject(snapshot, input.project_id, { allowCompleted: true });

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

function normalizeExistingWorkspaceForCompare(rawRef: string): string {
  const posix = rawRef.replace(/\\/g, '/').replace(/\/+$/, '');
  const trimmed = posix.startsWith('devbridge-ai/') ? posix.slice('devbridge-ai/'.length) : posix;
  return `${trimmed}/`;
}

/**
 * Controlled non-destructive registration for additional authorized test projects.
 * Never overwrites existing project records and enforces disjoint test-workspace paths.
 */
export function registerAuthorizedProject(
  input: z.infer<typeof registerProjectInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  const parsed = registerProjectInputSchema.parse(input);
  const normalizedWorkspace = assertApprovedTestWorkspaceRef(parsed.approved_workspace_ref);

  const { result, storeScope } = mutateCommStore('chatgpt', env, (snapshot, markDirty) => {
    const existingById = snapshot.projects.find((p) => p.project_id === parsed.project_id);
    if (existingById) {
      const matchesMetadata =
        existingById.project_name === parsed.project_name &&
        existingById.project_description === parsed.project_description &&
        existingById.approved_workspace_ref === normalizedWorkspace &&
        existingById.project_status === 'ACTIVE' &&
        existingById.requirements.length === parsed.requirements.length &&
        existingById.requirements.every((req, idx) => req === parsed.requirements[idx]);

      if (matchesMetadata) {
        return { project: existingById, idempotent_replay: true };
      }

      throw new DevBridgeDomainError(
        'PROJECT_ALREADY_EXISTS',
        `Authorized project "${parsed.project_id}" already exists and cannot be overwritten.`
      );
    }

    const nameCollision = snapshot.projects.find(
      (p) => p.project_name.toLowerCase() === parsed.project_name.toLowerCase()
    );
    if (nameCollision) {
      throw new DevBridgeDomainError(
        'PROJECT_ALREADY_EXISTS',
        `Project name "${parsed.project_name}" is already registered under "${nameCollision.project_id}".`
      );
    }

    const workspaceConflict = snapshot.projects.find((p) => {
      const existingWs = normalizeExistingWorkspaceForCompare(p.approved_workspace_ref);
      // Step 2.5 diagnostic project uses the parent placeholder; dedicated project folders remain disjoint from each other.
      if (existingWs === AUTHORIZED_TEST_WORKSPACE_ROOT) {
        return false;
      }
      return (
        existingWs === normalizedWorkspace ||
        existingWs.startsWith(normalizedWorkspace) ||
        normalizedWorkspace.startsWith(existingWs)
      );
    });
    if (workspaceConflict) {
      throw new DevBridgeDomainError(
        'PROJECT_WORKSPACE_CONFLICT',
        `Workspace "${normalizedWorkspace}" overlaps existing project "${workspaceConflict.project_id}" (${workspaceConflict.approved_workspace_ref}).`
      );
    }

    if (snapshot.projects.length >= MAX_AUTHORIZED_PROJECTS) {
      throw new DevBridgeDomainError(
        'STORE_LIMIT_REACHED',
        `Maximum authorized test project limit (${MAX_AUTHORIZED_PROJECTS}) reached.`
      );
    }

    const now = new Date().toISOString();
    const project: ProjectRecord = {
      project_id: parsed.project_id,
      project_name: parsed.project_name,
      project_description: parsed.project_description,
      requirements: parsed.requirements,
      approved_workspace_ref: normalizedWorkspace,
      project_status: 'ACTIVE',
      ...(parsed.raw_features !== undefined ? { raw_features: parsed.raw_features } : {}),
      ...(parsed.instructions !== undefined ? { instructions: parsed.instructions } : {}),
      ...(parsed.languages !== undefined ? { languages: parsed.languages } : {}),
      ...(parsed.project_types !== undefined ? { project_types: parsed.project_types } : {}),
      ...(parsed.target_duration_minutes !== undefined ? { target_duration_minutes: parsed.target_duration_minutes } : {}),
      ...(parsed.brief_revision !== undefined ? { brief_revision: parsed.brief_revision } : {}),
      ...(parsed.brief_hash !== undefined ? { brief_hash: parsed.brief_hash } : {}),
      ...(parsed.brief_spec !== undefined ? { brief_spec: parsed.brief_spec } : {}),
      created_at: now,
      updated_at: now
    };

    snapshot.projects.push(project);
    appendEvent(
      snapshot,
      {
        event_type: 'PROJECT_REGISTERED',
        project_id: project.project_id,
        task_id: null,
        actor_role: 'system',
        summary: `Registered authorized test project "${project.project_name}" (${project.approved_workspace_ref}).`
      },
      now
    );
    markDirty('projects', 'events');

    return { project, idempotent_replay: false };
  });

  return {
    ok: true as const,
    store_scope: storeScope,
    ...result
  };
}


