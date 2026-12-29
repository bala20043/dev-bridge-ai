import path from 'node:path';
import * as z from 'zod';

export const DEFAULT_PROJECT_ID = 'proj_devbridge_comm_test';
export const DEFAULT_PROJECT_NAME = 'DevBridge Communication Test';
export const DEFAULT_APPROVED_WORKSPACE_REF = 'devbridge-ai/phase2/test-workspace';

export const MAX_TEXT_LEN = 128000;
export const MAX_SUMMARY_LEN = 16000;
export const MAX_EVENTS = 500;
export const MAX_TASKS = 500;
export const MAX_RECORDS = 500;

export const TASK_STATUSES = [
  'CREATED',
  'READY',
  'CLAIMED',
  'IN_PROGRESS',
  'TESTING',
  'WAITING_FOR_REVIEW',
  'COMPLETED',
  'FAILED',
  'BLOCKED',
  'CANCELLED'
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const REVIEW_DECISIONS = ['ACCEPTED', 'CHANGES_REQUIRED', 'REJECTED'] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

export const safeIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._-]+$/, 'Identifier may only contain letters, digits, ".", "_", and "-".');

export const safeRelativeFilePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(260)
  .refine(
    (val) =>
      !val.includes('\0') &&
      !path.isAbsolute(val) &&
      !/^[A-Za-z]:/.test(val) &&
      !val.startsWith('\\') &&
      !val.split(/[\\/]+/).includes('..'),
    'File path must be a safe workspace-relative path without traversal ("..") or drive prefixes.'
  );

export const projectRecordSchema = z
  .object({
    project_id: safeIdSchema,
    project_name: z.string().trim().min(1).max(160),
    project_description: z.string().trim().min(1).max(MAX_TEXT_LEN),
    requirements: z.array(z.string().trim().min(1).max(2000)).min(1).max(1000),
    approved_workspace_ref: z.string().trim().min(1).max(260),
    project_status: z.enum(['ACTIVE', 'COMPLETED', 'ARCHIVED']),
    raw_features: z.string().max(MAX_TEXT_LEN).optional(),
    instructions: z.string().max(MAX_TEXT_LEN).optional(),
    languages: z.string().max(500).optional(),
    project_types: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    target_duration_minutes: z.number().int().min(0).optional(),
    brief_revision: z.number().int().positive().optional(),
    brief_hash: z.string().trim().max(128).optional(),
    brief_spec: z.record(z.string(), z.unknown()).optional(),
    created_at: z.string(),
    updated_at: z.string()
  })
  .strict();
export type ProjectRecord = z.infer<typeof projectRecordSchema>;

export const planRecordSchema = z
  .object({
    plan_id: safeIdSchema,
    project_id: safeIdSchema,
    version: z.number().int().positive(),
    title: z.string().trim().min(1).max(160),
    summary: z.string().trim().min(1).max(MAX_SUMMARY_LEN),
    steps: z.array(z.string().trim().min(1).max(2000)).min(1).max(250),
    acceptance_criteria: z.array(z.string().trim().min(1).max(2000)).min(1).max(200),
    requirement_ids: z.array(safeIdSchema).max(1000).optional(),
    validation_summary: z.record(z.string(), z.unknown()).optional(),
    created_by_role: z.literal('chatgpt'),
    idempotency_key: safeIdSchema,
    created_at: z.string()
  })
  .strict();
export type PlanRecord = z.infer<typeof planRecordSchema>;

export const taskStatusHistoryEntrySchema = z
  .object({
    from_status: z.enum(TASK_STATUSES).nullable(),
    to_status: z.enum(TASK_STATUSES),
    changed_by_role: z.enum(['chatgpt', 'antigravity', 'system']),
    changed_at: z.string(),
    note: z.string().trim().max(500).optional()
  })
  .strict();

export const taskRecordSchema = z
  .object({
    task_id: safeIdSchema,
    project_id: safeIdSchema,
    plan_id: safeIdSchema.nullable(),
    title: z.string().trim().min(1).max(160),
    instructions: z.string().trim().min(1).max(MAX_TEXT_LEN),
    acceptance_criteria: z.array(z.string().trim().min(1).max(2000)).min(1).max(200),
    requirement_ids: z.array(safeIdSchema).max(1000).optional(),
    verification_method: z.string().trim().min(1).max(120).optional(),
    artifacts: z.array(z.string().trim().min(1).max(260)).max(50).optional(),
    target_files: z.array(safeRelativeFilePathSchema).max(50).optional(),
    depends_on: z.array(safeIdSchema).max(50).optional(),
    brief_revision: z.number().int().positive().optional(),
    assigned_role: z.literal('antigravity'),
    created_by_role: z.literal('chatgpt'),
    status: z.enum(TASK_STATUSES),
    priority: z.enum(TASK_PRIORITIES),
    requires_review: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    attempt_number: z.number().int().min(0),
    claim_owner: z.literal('antigravity').nullable(),
    claim_session_id: z.string().nullable(),
    claim_expiry: z.string().nullable(),
    idempotency_key: safeIdSchema,
    related_report_id: safeIdSchema.nullable(),
    latest_review_id: safeIdSchema.nullable(),
    status_history: z.array(taskStatusHistoryEntrySchema).max(100)
  })
  .strict();
export type TaskRecord = z.infer<typeof taskRecordSchema>;

export const reportRecordSchema = z
  .object({
    report_id: safeIdSchema,
    project_id: safeIdSchema,
    task_id: safeIdSchema,
    attempt_number: z.number().int().positive(),
    submitted_by_role: z.literal('antigravity'),
    idempotency_key: safeIdSchema,
    implementation_summary: z.string().trim().min(1).max(MAX_TEXT_LEN),
    modified_files: z.array(safeRelativeFilePathSchema).max(500),
    commands_executed: z.array(z.string().trim().min(1).max(500)).max(200),
    test_results: z.string().trim().min(1).max(MAX_SUMMARY_LEN),
    passed_tests: z.number().int().min(0),
    failed_tests: z.number().int().min(0),
    known_issues: z.array(z.string().trim().min(1).max(500)).max(20),
    completion_status: z.enum(['READY_FOR_REVIEW', 'BLOCKED', 'FAILED']),
    evidence: z.record(z.string(), z.unknown()).optional(),
    verification_run_id: safeIdSchema.optional(),
    source_fingerprint: z.string().trim().max(128).optional(),
    submitted_at: z.string()
  })
  .strict();
export type ReportRecord = z.infer<typeof reportRecordSchema>;

export const reviewRecordSchema = z
  .object({
    review_id: safeIdSchema,
    project_id: safeIdSchema,
    task_id: safeIdSchema,
    report_id: safeIdSchema,
    reviewed_by_role: z.literal('chatgpt'),
    idempotency_key: safeIdSchema,
    review_summary: z.string().trim().min(1).max(MAX_SUMMARY_LEN),
    identified_problems: z.array(z.string().trim().min(1).max(500)).max(20),
    requested_corrections: z.array(z.string().trim().min(1).max(500)).max(20),
    review_decision: z.enum(REVIEW_DECISIONS),
    review_timestamp: z.string()
  })
  .strict();
export type ReviewRecord = z.infer<typeof reviewRecordSchema>;

export const communicationEventSchema = z
  .object({
    event_id: safeIdSchema,
    event_type: z.string().trim().min(1).max(64),
    project_id: safeIdSchema,
    task_id: safeIdSchema.nullable(),
    actor_role: z.enum(['chatgpt', 'antigravity', 'system']),
    timestamp: z.string(),
    summary: z.string().trim().min(1).max(500)
  })
  .strict();
export type CommunicationEvent = z.infer<typeof communicationEventSchema>;

export const projectsFileSchema = z.object({
  schema_version: z.literal(1),
  projects: z.array(projectRecordSchema).max(20)
});

export const plansFileSchema = z.object({
  schema_version: z.literal(1),
  plans: z.array(planRecordSchema).max(MAX_RECORDS)
});

export const tasksFileSchema = z.object({
  schema_version: z.literal(1),
  tasks: z.array(taskRecordSchema).max(MAX_TASKS)
});

export const reportsFileSchema = z.object({
  schema_version: z.literal(1),
  reports: z.array(reportRecordSchema).max(MAX_RECORDS)
});

export const reviewsFileSchema = z.object({
  schema_version: z.literal(1),
  reviews: z.array(reviewRecordSchema).max(MAX_RECORDS)
});

export const eventsFileSchema = z.object({
  schema_version: z.literal(1),
  events: z.array(communicationEventSchema).max(MAX_EVENTS)
});

export class DevBridgeDomainError extends Error {
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DevBridgeDomainError';
    this.code = code;
    this.details = details;
  }
}

