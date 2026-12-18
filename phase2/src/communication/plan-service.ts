import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';
import { appendEvent, mutateCommStore } from '../storage/shared-store.js';
import { resolveAuthorizedProject } from './project-service.js';
import {
  DEFAULT_PROJECT_ID,
  DevBridgeDomainError,
  MAX_RECORDS,
  MAX_SUMMARY_LEN,
  PlanRecord,
  safeIdSchema
} from './schemas.js';

export const submitPlanInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    title: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(MAX_SUMMARY_LEN),
    steps: z.array(z.string().trim().min(1).max(2000)).min(1).max(250),
    acceptance_criteria: z.array(z.string().trim().min(1).max(2000)).min(1).max(200).optional(),
    requirement_ids: z.array(safeIdSchema).max(1000).optional(),
    validation_summary: z.record(z.string(), z.unknown()).optional(),
    idempotency_key: safeIdSchema.optional()
  })
  .strict();

export function submitPlan(
  callerRole: DevBridgeRole,
  input: z.infer<typeof submitPlanInputSchema>,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only ChatGPT role may submit development plans.'
    );
  }

  const parsed = submitPlanInputSchema.parse(input);

  const { result, storeScope } = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID);
    const idempKey = parsed.idempotency_key ?? `plan_key_${randomUUID()}`;

    const existing = snapshot.plans.find(
      (p) => p.project_id === project.project_id && p.idempotency_key === idempKey
    );
    if (existing) {
      if (existing.title !== parsed.title || existing.summary !== parsed.summary) {
        throw new DevBridgeDomainError(
          'IDEMPOTENCY_CONFLICT',
          `Plan idempotency_key "${idempKey}" already used with different plan content.`
        );
      }
      return { plan: existing, idempotent_replay: true };
    }

    if (snapshot.plans.length >= MAX_RECORDS) {
      throw new DevBridgeDomainError(
        'STORE_LIMIT_REACHED',
        `Plan limit (${MAX_RECORDS}) reached in temporary shared test store.`
      );
    }

    const projectPlans = snapshot.plans.filter((p) => p.project_id === project.project_id);
    const now = new Date().toISOString();
    const plan: PlanRecord = {
      plan_id: `plan_${randomUUID()}`,
      project_id: project.project_id,
      version: projectPlans.length + 1,
      title: parsed.title,
      summary: parsed.summary,
      steps: parsed.steps,
      acceptance_criteria: parsed.acceptance_criteria ?? ['Plan reviewed and converted into tasks.'],
      ...(parsed.requirement_ids !== undefined ? { requirement_ids: parsed.requirement_ids } : {}),
      ...(parsed.validation_summary !== undefined ? { validation_summary: parsed.validation_summary } : {}),
      created_by_role: 'chatgpt',
      idempotency_key: idempKey,
      created_at: now
    };

    snapshot.plans.push(plan);
    appendEvent(
      snapshot,
      {
        event_type: 'PLAN_SUBMITTED',
        project_id: project.project_id,
        task_id: null,
        actor_role: 'chatgpt',
        summary: `ChatGPT submitted development plan v${plan.version}: "${plan.title}".`
      },
      now
    );
    markDirty('plans', 'events');

    return { plan, idempotent_replay: false };
  });

  return {
    ok: true as const,
    role: callerRole,
    store_scope: storeScope,
    ...result
  };
}

