import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ZodType } from 'zod';
import { DevBridgeRole } from '../common/config.js';
import {
  CommunicationEvent,
  DEFAULT_APPROVED_WORKSPACE_REF,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_NAME,
  DevBridgeDomainError,
  MAX_EVENTS,
  PlanRecord,
  ProjectRecord,
  ReportRecord,
  ReviewRecord,
  TaskRecord,
  eventsFileSchema,
  plansFileSchema,
  projectsFileSchema,
  reportsFileSchema,
  reviewsFileSchema,
  tasksFileSchema
} from '../communication/schemas.js';
import {
  cleanupStaleTempFiles,
  readJsonWithRecovery,
  writeJsonAtomicWithBackup
} from './atomic-write.js';
import { withStoreLock } from './locking.js';
import {
  resolveSafeStorePath,
  resolveSharedStoreLocation,
  sanitizeDiagnosticMessage
} from './shared-store-path.js';

export interface CommStoreSnapshot {
  projects: ProjectRecord[];
  plans: PlanRecord[];
  tasks: TaskRecord[];
  reports: ReportRecord[];
  reviews: ReviewRecord[];
  events: CommunicationEvent[];
}

export interface StorePaths {
  commDir: string;
  backupDir: string;
  lockFile: string;
  projectsFile: string;
  plansFile: string;
  tasksFile: string;
  reportsFile: string;
  reviewsFile: string;
  eventsFile: string;
  projectsBackup: string;
  plansBackup: string;
  tasksBackup: string;
  reportsBackup: string;
  reviewsBackup: string;
  eventsBackup: string;
  storeScope: 'user-home-shared-store' | 'custom-test-store';
}

export function getCommStorePaths(
  env: Record<string, string | undefined> = process.env
): StorePaths {
  const { storeRoot, storeScope } = resolveSharedStoreLocation(env);
  const commDir = resolveSafeStorePath(storeRoot, 'comm');
  const backupDir = resolveSafeStorePath(commDir, 'backups');
  const lockFile = resolveSafeStorePath(commDir, 'locks', 'store.lock');
  return {
    commDir,
    backupDir,
    lockFile,
    projectsFile: resolveSafeStorePath(commDir, 'projects.json'),
    plansFile: resolveSafeStorePath(commDir, 'plans.json'),
    tasksFile: resolveSafeStorePath(commDir, 'tasks.json'),
    reportsFile: resolveSafeStorePath(commDir, 'reports.json'),
    reviewsFile: resolveSafeStorePath(commDir, 'reviews.json'),
    eventsFile: resolveSafeStorePath(commDir, 'events.json'),
    projectsBackup: resolveSafeStorePath(backupDir, 'projects.bak.json'),
    plansBackup: resolveSafeStorePath(backupDir, 'plans.bak.json'),
    tasksBackup: resolveSafeStorePath(backupDir, 'tasks.bak.json'),
    reportsBackup: resolveSafeStorePath(backupDir, 'reports.bak.json'),
    reviewsBackup: resolveSafeStorePath(backupDir, 'reviews.bak.json'),
    eventsBackup: resolveSafeStorePath(backupDir, 'events.bak.json'),
    storeScope
  };
}

const KNOWN_RECORD_KEYS: Record<string, Set<string>> = {
  projects: new Set([
    'project_id', 'project_name', 'project_description', 'requirements',
    'approved_workspace_ref', 'project_status', 'raw_features', 'instructions',
    'languages', 'project_types', 'target_duration_minutes', 'brief_revision',
    'brief_hash', 'brief_spec', 'created_at', 'updated_at'
  ]),
  plans: new Set([
    'plan_id', 'project_id', 'version', 'title', 'summary', 'steps',
    'acceptance_criteria', 'requirement_ids', 'validation_summary',
    'created_by_role', 'idempotency_key', 'created_at'
  ]),
  tasks: new Set([
    'task_id', 'project_id', 'plan_id', 'title', 'instructions',
    'acceptance_criteria', 'requirement_ids', 'verification_method',
    'artifacts', 'target_files', 'depends_on', 'brief_revision',
    'assigned_role', 'created_by_role', 'status', 'priority',
    'requires_review', 'created_at', 'updated_at', 'attempt_number',
    'claim_owner', 'claim_session_id', 'claim_expiry', 'idempotency_key',
    'related_report_id', 'latest_review_id', 'status_history'
  ]),
  reports: new Set([
    'report_id', 'project_id', 'task_id', 'attempt_number',
    'submitted_by_role', 'idempotency_key', 'implementation_summary',
    'modified_files', 'commands_executed', 'test_results', 'passed_tests',
    'failed_tests', 'known_issues', 'completion_status', 'evidence',
    'verification_run_id', 'source_fingerprint', 'submitted_at'
  ]),
  reviews: new Set([
    'review_id', 'project_id', 'task_id', 'report_id', 'reviewed_by_role',
    'idempotency_key', 'review_summary', 'review_decision',
    'requested_corrections', 'reviewed_at'
  ]),
  events: new Set([
    'event_id', 'event_type', 'project_id', 'task_id', 'actor_role',
    'summary', 'created_at'
  ])
};

function tryMigrateStoreFile<T>(
  primaryPath: string,
  backupPath: string,
  schema: ZodType<T>,
  entityName: string
): { migrated: true; data: T; backupFile: string } | { migrated: false } {
  const knownKeys = KNOWN_RECORD_KEYS[entityName];
  if (!knownKeys) return { migrated: false };
  const candidatePath = fs.existsSync(primaryPath) ? primaryPath : fs.existsSync(backupPath) ? backupPath : null;
  if (!candidatePath) return { migrated: false };

  let rawText: string;
  let parsed: unknown;
  try {
    rawText = fs.readFileSync(candidatePath, 'utf8');
    parsed = JSON.parse(rawText);
  } catch {
    return { migrated: false };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { migrated: false };
  }

  const obj = parsed as Record<string, unknown>;
  const listKey = entityName;
  const rawRecords = Array.isArray(obj[listKey]) ? (obj[listKey] as unknown[]) : null;
  if (!rawRecords) return { migrated: false };

  const migratedRecords = rawRecords.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
      if (knownKeys.has(k)) cleaned[k] = v;
    }
    return cleaned;
  });

  const normalizedPayload: Record<string, unknown> = {
    schema_version: 1,
    [listKey]: migratedRecords
  };
  const validated = schema.safeParse(normalizedPayload);
  if (!validated.success) {
    return { migrated: false };
  }

  // Always preserve an untouched timestamped backup BEFORE writing migrated data.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const preMigrateBackup = path.join(
    path.dirname(backupPath),
    `${entityName}.pre-migrate.${stamp}.bak.json`
  );
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.writeFileSync(preMigrateBackup, rawText, 'utf8');
  writeJsonAtomicWithBackup(primaryPath, backupPath, validated.data);
  return { migrated: true, data: validated.data, backupFile: preMigrateBackup };
}

function readEntityFile<T>(
  primaryPath: string,
  backupPath: string,
  schema: ZodType<T>,
  entityName: string
): { existed: boolean; data?: T } {
  const res = readJsonWithRecovery(primaryPath, backupPath, schema);
  if (res.status === 'found' || res.status === 'recovered') {
    return { existed: true, data: res.data };
  }
  if (res.status === 'missing') {
    return { existed: false };
  }
  if (res.status === 'corrupted') {
    const migrated = tryMigrateStoreFile(primaryPath, backupPath, schema, entityName);
    if (migrated.migrated) {
      return { existed: true, data: migrated.data };
    }
  }
  throw new DevBridgeDomainError(
    res.status === 'corrupted' ? 'CORRUPTED_STORE' : 'STORE_IO_ERROR',
    sanitizeDiagnosticMessage(
      res.status === 'corrupted'
        ? `Corrupted ${entityName} store: ${res.reason}. Original file preserved; inspect backups directory before retrying.`
        : `Failed reading ${entityName}: ${res.message}`
    )
  );
}

function createInitialProject(now: string): ProjectRecord {
  return {
    project_id: DEFAULT_PROJECT_ID,
    project_name: DEFAULT_PROJECT_NAME,
    project_description:
      'Authorized Step 2.5 diagnostic project for bidirectional ChatGPT and Antigravity task/report/review coordination.',
    requirements: [
      'Maintain cross-process persistent state under the verified canonical shared store.',
      'Enforce strict role permissions, task lifecycle state transitions, duplicate prevention, and review-gated completion.'
    ],
    approved_workspace_ref: DEFAULT_APPROVED_WORKSPACE_REF,
    project_status: 'ACTIVE',
    created_at: now,
    updated_at: now
  };
}

function loadOrBootstrapSnapshotLocked(paths: StorePaths): CommStoreSnapshot {
  cleanupStaleTempFiles(paths.commDir);
  cleanupStaleTempFiles(paths.backupDir);

  const now = new Date().toISOString();

  const pRes = readEntityFile(paths.projectsFile, paths.projectsBackup, projectsFileSchema, 'projects');
  let projects: ProjectRecord[];
  let initialized = false;
  if (!pRes.existed) {
    projects = [createInitialProject(now)];
    writeJsonAtomicWithBackup(paths.projectsFile, paths.projectsBackup, {
      schema_version: 1,
      projects
    });
    initialized = true;
  } else {
    projects = pRes.data!.projects;
  }

  const plRes = readEntityFile(paths.plansFile, paths.plansBackup, plansFileSchema, 'plans');
  const plans = plRes.existed ? plRes.data!.plans : [];
  if (!plRes.existed) {
    writeJsonAtomicWithBackup(paths.plansFile, paths.plansBackup, { schema_version: 1, plans });
  }

  const tRes = readEntityFile(paths.tasksFile, paths.tasksBackup, tasksFileSchema, 'tasks');
  const tasks = tRes.existed ? tRes.data!.tasks : [];
  if (!tRes.existed) {
    writeJsonAtomicWithBackup(paths.tasksFile, paths.tasksBackup, { schema_version: 1, tasks });
  }

  const rpRes = readEntityFile(paths.reportsFile, paths.reportsBackup, reportsFileSchema, 'reports');
  const reports = rpRes.existed ? rpRes.data!.reports : [];
  if (!rpRes.existed) {
    writeJsonAtomicWithBackup(paths.reportsFile, paths.reportsBackup, { schema_version: 1, reports });
  }

  const rvRes = readEntityFile(paths.reviewsFile, paths.reviewsBackup, reviewsFileSchema, 'reviews');
  const reviews = rvRes.existed ? rvRes.data!.reviews : [];
  if (!rvRes.existed) {
    writeJsonAtomicWithBackup(paths.reviewsFile, paths.reviewsBackup, { schema_version: 1, reviews });
  }

  const evRes = readEntityFile(paths.eventsFile, paths.eventsBackup, eventsFileSchema, 'events');
  const events = evRes.existed ? evRes.data!.events : [];
  if (initialized && events.length === 0) {
    events.push({
      event_id: `evt_${randomUUID()}`,
      event_type: 'STORE_INITIALIZED',
      project_id: DEFAULT_PROJECT_ID,
      task_id: null,
      actor_role: 'system',
      timestamp: now,
      summary: 'Initialized shared communication store with authorized test project.'
    });
    writeJsonAtomicWithBackup(paths.eventsFile, paths.eventsBackup, { schema_version: 1, events });
  } else if (!evRes.existed) {
    writeJsonAtomicWithBackup(paths.eventsFile, paths.eventsBackup, { schema_version: 1, events });
  }

  return { projects, plans, tasks, reports, reviews, events };
}

export function appendEvent(
  snapshot: CommStoreSnapshot,
  entry: Omit<CommunicationEvent, 'event_id' | 'timestamp'>,
  timestamp = new Date().toISOString()
): void {
  snapshot.events.push({
    event_id: `evt_${randomUUID()}`,
    timestamp,
    ...entry
  });
  if (snapshot.events.length > MAX_EVENTS) {
    snapshot.events = snapshot.events.slice(-MAX_EVENTS);
  }
}

export function readCommStoreSnapshot(
  actorRole: DevBridgeRole,
  env: Record<string, string | undefined> = process.env
): { snapshot: CommStoreSnapshot; storeScope: StorePaths['storeScope'] } {
  const paths = getCommStorePaths(env);
  fs.mkdirSync(paths.commDir, { recursive: true });
  return withStoreLock(paths.lockFile, actorRole, () => ({
    snapshot: loadOrBootstrapSnapshotLocked(paths),
    storeScope: paths.storeScope
  }));
}

export type DirtyCollectionKey = 'projects' | 'plans' | 'tasks' | 'reports' | 'reviews' | 'events';

export function mutateCommStore<T>(
  actorRole: DevBridgeRole,
  env: Record<string, string | undefined>,
  fn: (
    snapshot: CommStoreSnapshot,
    markDirty: (...keys: DirtyCollectionKey[]) => void
  ) => T
): { result: T; storeScope: StorePaths['storeScope'] } {
  const paths = getCommStorePaths(env);
  fs.mkdirSync(paths.commDir, { recursive: true });

  return withStoreLock(paths.lockFile, actorRole, () => {
    const snapshot = loadOrBootstrapSnapshotLocked(paths);
    const dirty = new Set<DirtyCollectionKey>();
    const markDirty = (...keys: DirtyCollectionKey[]) => {
      for (const k of keys) dirty.add(k);
    };

    const result = fn(snapshot, markDirty);

    if (dirty.has('projects')) {
      writeJsonAtomicWithBackup(paths.projectsFile, paths.projectsBackup, {
        schema_version: 1,
        projects: snapshot.projects
      });
    }
    if (dirty.has('plans')) {
      writeJsonAtomicWithBackup(paths.plansFile, paths.plansBackup, {
        schema_version: 1,
        plans: snapshot.plans
      });
    }
    if (dirty.has('tasks')) {
      writeJsonAtomicWithBackup(paths.tasksFile, paths.tasksBackup, {
        schema_version: 1,
        tasks: snapshot.tasks
      });
    }
    if (dirty.has('reports')) {
      writeJsonAtomicWithBackup(paths.reportsFile, paths.reportsBackup, {
        schema_version: 1,
        reports: snapshot.reports
      });
    }
    if (dirty.has('reviews')) {
      writeJsonAtomicWithBackup(paths.reviewsFile, paths.reviewsBackup, {
        schema_version: 1,
        reviews: snapshot.reviews
      });
    }
    if (dirty.has('events')) {
      writeJsonAtomicWithBackup(paths.eventsFile, paths.eventsBackup, {
        schema_version: 1,
        events: snapshot.events
      });
    }

    return { result, storeScope: paths.storeScope };
  });
}

