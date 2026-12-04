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
  throw new DevBridgeDomainError(
    res.status === 'corrupted' ? 'CORRUPTED_STORE' : 'STORE_IO_ERROR',
    sanitizeDiagnosticMessage(
      res.status === 'corrupted'
        ? `Corrupted ${entityName} store: ${res.reason}`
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

