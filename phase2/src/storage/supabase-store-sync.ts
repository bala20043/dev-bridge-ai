import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  readJsonWithRecovery,
  writeJsonAtomicWithBackup
} from './atomic-write.js';
import { getCommStorePaths, type CommStoreSnapshot } from './shared-store.js';

export const DEFAULT_SUPABASE_URL = 'https://szupymtumvpuujqzdvaa.supabase.co';
export const DEFAULT_SUPABASE_PUBLISHABLE_KEY =
  'sb_publishable_py1EAH_XlYfDfUUAuORDCw_adBXunfj';

export interface SupabaseSyncSession {
  userId: string;
  accessToken: string;
}

export type SyncOperationType =
  | 'create_project'
  | 'upsert_plan'
  | 'upsert_task'
  | 'update_task_status'
  | 'upsert_report'
  | 'upsert_review'
  | 'upsert_planning_request';

export interface SyncOutboxItem {
  idempotencyKey: string;
  userId: string;
  type: SyncOperationType;
  projectId: string;
  entityId?: string;
  expectedVersion?: number;
  payload: Record<string, unknown>;
  createdAt: string;
}

const outboxFileSchema = z.object({
  userId: z.string().min(1),
  items: z.array(
    z.object({
      idempotencyKey: z.string().min(1),
      userId: z.string().min(1),
      type: z.enum([
        'create_project',
        'upsert_plan',
        'upsert_task',
        'update_task_status',
        'upsert_report',
        'upsert_review',
        'upsert_planning_request'
      ]),
      projectId: z.string().min(1),
      entityId: z.string().optional(),
      expectedVersion: z.number().int().positive().optional(),
      payload: z.record(z.string(), z.unknown()),
      createdAt: z.string()
    })
  )
});

export interface SyncConflict {
  entityType: 'task' | 'project';
  entityId: string;
  expectedVersion: number;
  reason: string;
}

export interface SyncResult {
  ok: boolean;
  offline?: boolean;
  userId: string;
  pushed: number;
  queued: number;
  pulledProjects: number;
  pulledTasks: number;
  pulledReports: number;
  conflicts: SyncConflict[];
}

export interface PlanningRequestRecord {
  id: string;
  project_id: string;
  owner_id: string;
  request_key: string;
  goal_summary: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';
  idempotency_key: string;
  created_at: string;
}

export interface PlanningRunnerLike {
  handlePlanningEvent(event: {
    request_id: string;
    project_id: string;
    goal_summary?: string;
  }): Promise<{ exit_code: number } | null>;
}

export interface SupabaseStoreSyncOptions {
  supabaseUrl?: string;
  publishableKey?: string;
  fetchFn?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export function validateApprovedWorkspaceRef(workspaceRef: string): string {
  const trimmed = String(workspaceRef ?? '').trim();
  if (
    trimmed.length < 2 ||
    trimmed.includes('..') ||
    /[\x00-\x1f]/.test(trimmed)
  ) {
    throw new DevBridgeDomainError(
      'INVALID_WORKSPACE_REF',
      'Workspace reference must be a valid non-traversal path.'
    );
  }
  return trimmed;
}

export function authorizeLocalWorkspace(workspaceRef: string): string {
  const validated = validateApprovedWorkspaceRef(workspaceRef);
  const resolved = path.resolve(validated);
  if (!fs.existsSync(resolved)) {
    throw new DevBridgeDomainError(
      'WORKSPACE_NOT_FOUND',
      'Approved workspace directory does not exist on disk.'
    );
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new DevBridgeDomainError(
      'WORKSPACE_NOT_DIRECTORY',
      'Approved workspace reference must be a directory.'
    );
  }
  return fs.realpathSync(resolved);
}

export class SupabaseStoreSync {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly env: Record<string, string | undefined>;

  private session: SupabaseSyncSession | null = null;
  private readonly remoteTaskVersions = new Map<string, number>();
  private lastPulledSnapshot: {
    userId: string;
    projects: Record<string, unknown>[];
    plans: Record<string, unknown>[];
    tasks: Record<string, unknown>[];
    reports: Record<string, unknown>[];
    reviews: Record<string, unknown>[];
    planningRequests: PlanningRequestRecord[];
  } | null = null;

  public constructor(options: SupabaseStoreSyncOptions = {}) {
    this.supabaseUrl = (options.supabaseUrl ?? DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
    this.publishableKey = options.publishableKey ?? DEFAULT_SUPABASE_PUBLISHABLE_KEY;
    if (/service_role/i.test(this.publishableKey) || this.publishableKey.startsWith('sb_secret_')) {
      throw new DevBridgeDomainError(
        'FORBIDDEN_KEY_TYPE',
        'SupabaseStoreSync must never use a service_role or secret key.'
      );
    }
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.env = options.env ?? process.env;
  }

  public setSession(session: SupabaseSyncSession | null): void {
    if (!session) {
      this.session = null;
      this.remoteTaskVersions.clear();
      this.lastPulledSnapshot = null;
      return;
    }
    if (!session.userId || !session.accessToken) {
      throw new DevBridgeDomainError('INVALID_SESSION', 'Authenticated userId and accessToken are required.');
    }
    if (this.session && this.session.userId !== session.userId) {
      // Wipe in-memory cross-account state immediately on account switch
      this.remoteTaskVersions.clear();
      this.lastPulledSnapshot = null;
    }
    this.session = { userId: session.userId, accessToken: session.accessToken };
  }

  public getSession(): SupabaseSyncSession | null {
    return this.session;
  }

  public getLastPulledSnapshot() {
    return this.lastPulledSnapshot;
  }

  private getOutboxPaths(userId: string): { primary: string; backup: string } {
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `sync-outbox.${safeUid}.json`),
      backup: path.join(paths.backupDir, `sync-outbox.${safeUid}.bak.json`)
    };
  }

  public readOutbox(userId?: string): SyncOutboxItem[] {
    const uid = userId ?? this.session?.userId;
    if (!uid) return [];
    const { primary, backup } = this.getOutboxPaths(uid);
    const res = readJsonWithRecovery(primary, backup, outboxFileSchema);
    if (res.status === 'found' || res.status === 'recovered') {
      return res.data.items.filter((item) => item.userId === uid);
    }
    return [];
  }

  private writeOutbox(userId: string, items: SyncOutboxItem[]): void {
    const { primary, backup } = this.getOutboxPaths(userId);
    writeJsonAtomicWithBackup(primary, backup, { userId, items });
  }

  public enqueueOperation(
    op: Omit<SyncOutboxItem, 'userId' | 'createdAt'> & { createdAt?: string }
  ): SyncOutboxItem {
    if (!this.session) {
      throw new DevBridgeDomainError('NOT_AUTHENTICATED', 'Sign in before queuing cloud sync operations.');
    }
    if (op.type === 'create_project' && typeof op.payload.p_approved_workspace_ref === 'string') {
      validateApprovedWorkspaceRef(op.payload.p_approved_workspace_ref);
    }

    const existing = this.readOutbox(this.session.userId);
    const dup = existing.find((item) => item.idempotencyKey === op.idempotencyKey);
    if (dup) {
      return dup;
    }
    const item: SyncOutboxItem = {
      ...op,
      userId: this.session.userId,
      createdAt: op.createdAt ?? new Date().toISOString()
    };
    existing.push(item);
    this.writeOutbox(this.session.userId, existing);
    return item;
  }

  private async restRequest(
    pathAndQuery: string,
    init: { method?: string; body?: unknown; prefer?: string } = {}
  ): Promise<{ ok: boolean; status: number; data: unknown }> {
    if (!this.session) {
      throw new DevBridgeDomainError('NOT_AUTHENTICATED', 'Authenticated session required.');
    }
    const headers: Record<string, string> = {
      apikey: this.publishableKey,
      Authorization: `Bearer ${this.session.accessToken}`,
      'Content-Type': 'application/json'
    };
    if (init.prefer) {
      headers.Prefer = init.prefer;
    }
    const res = await this.fetchFn(`${this.supabaseUrl}${pathAndQuery}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { message: text };
    }
    return { ok: res.ok, status: res.status, data };
  }

  public async syncNow(): Promise<SyncResult> {
    if (!this.session) {
      throw new DevBridgeDomainError('NOT_AUTHENTICATED', 'Authenticated session required for sync.');
    }
    const uid = this.session.userId;
    const queue = this.readOutbox(uid);
    const remaining: SyncOutboxItem[] = [];
    const conflicts: SyncConflict[] = [];
    let pushed = 0;
    let offlineError = false;

    for (let i = 0; i < queue.length; i += 1) {
      const item = queue[i];
      if (item.userId !== uid) {
        continue;
      }
      try {
        const res = await this.pushSingleItem(item);
        if (res.conflict) {
          conflicts.push(res.conflict);
        } else if (res.retryableFailure) {
          remaining.push(...queue.slice(i));
          offlineError = true;
          break;
        } else {
          pushed += 1;
        }
      } catch {
        // Offline or network error: preserve current and remaining items for recovery on reconnect
        remaining.push(...queue.slice(i));
        offlineError = true;
        break;
      }
    }

    this.writeOutbox(uid, remaining);

    if (offlineError) {
      return {
        ok: false,
        offline: true,
        userId: uid,
        pushed,
        queued: remaining.length,
        pulledProjects: 0,
        pulledTasks: 0,
        pulledReports: 0,
        conflicts
      };
    }

    // Pull latest server state for this user only
    const encodedUid = encodeURIComponent(uid);
    let projRes, planRes, taskRes, repRes, revRes, reqRes;
    try {
      [projRes, planRes, taskRes, repRes, revRes, reqRes] = await Promise.all([
        this.restRequest(`/rest/v1/projects?owner_id=eq.${encodedUid}&order=created_at.desc`),
        this.restRequest(`/rest/v1/plans?owner_id=eq.${encodedUid}&order=created_at.desc`),
        this.restRequest(`/rest/v1/tasks?owner_id=eq.${encodedUid}&order=created_at.desc`),
        this.restRequest(`/rest/v1/reports?owner_id=eq.${encodedUid}&order=submitted_at.desc`),
        this.restRequest(`/rest/v1/reviews?owner_id=eq.${encodedUid}&order=review_timestamp.desc`),
        this.restRequest(`/rest/v1/planning_requests?owner_id=eq.${encodedUid}&order=created_at.desc`)
      ]);
    } catch {
      return {
        ok: false,
        offline: true,
        userId: uid,
        pushed,
        queued: remaining.length,
        pulledProjects: 0,
        pulledTasks: 0,
        pulledReports: 0,
        conflicts
      };
    }

    const projects = Array.isArray(projRes.data)
      ? (projRes.data as Record<string, unknown>[]).filter((p) => {
          if (p.owner_id !== uid) return false;
          try {
            validateApprovedWorkspaceRef(String(p.approved_workspace_ref ?? ''));
            return true;
          } catch {
            return false;
          }
        })
      : [];
    const plans = Array.isArray(planRes.data)
      ? (planRes.data as Record<string, unknown>[]).filter((r) => r.owner_id === uid)
      : [];
    const tasks = Array.isArray(taskRes.data)
      ? (taskRes.data as Record<string, unknown>[]).filter((r) => r.owner_id === uid)
      : [];
    const reports = Array.isArray(repRes.data)
      ? (repRes.data as Record<string, unknown>[]).filter((r) => r.owner_id === uid)
      : [];
    const reviews = Array.isArray(revRes.data)
      ? (revRes.data as Record<string, unknown>[]).filter((r) => r.owner_id === uid)
      : [];
    const planningRequests = Array.isArray(reqRes.data)
      ? (reqRes.data as PlanningRequestRecord[]).filter((r) => r.owner_id === uid)
      : [];

    for (const t of tasks) {
      if (typeof t.id === 'string' && typeof t.version === 'number') {
        this.remoteTaskVersions.set(t.id, t.version);
      }
    }

    this.lastPulledSnapshot = {
      userId: uid,
      projects,
      plans,
      tasks,
      reports,
      reviews,
      planningRequests
    };

    return {
      ok: true,
      userId: uid,
      pushed,
      queued: remaining.length,
      pulledProjects: projects.length,
      pulledTasks: tasks.length,
      pulledReports: reports.length,
      conflicts
    };
  }

  private async pushSingleItem(
    item: SyncOutboxItem
  ): Promise<{ conflict?: SyncConflict; retryableFailure?: boolean }> {
    const uid = this.session!.userId;
    if (item.type === 'create_project') {
      const res = await this.restRequest('/rest/v1/rpc/create_project_safe', {
        method: 'POST',
        body: item.payload
      });
      if (res.status >= 500) return { retryableFailure: true };
      return {};
    }

    if (item.type === 'update_task_status') {
      const taskId = item.entityId ?? String(item.payload.id ?? '');
      const expectedVersion =
        item.expectedVersion ?? this.remoteTaskVersions.get(taskId) ?? 1;
      const res = await this.restRequest(
        `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(uid)}&version=eq.${expectedVersion}`,
        {
          method: 'PATCH',
          prefer: 'return=representation',
          body: item.payload
        }
      );
      if (res.status >= 500) return { retryableFailure: true };
      if (!res.ok) {
        const msg =
          typeof res.data === 'object' && res.data && 'message' in res.data
            ? String((res.data as { message: unknown }).message)
            : `HTTP_${res.status}`;
        return {
          conflict: {
            entityType: 'task',
            entityId: taskId,
            expectedVersion,
            reason: msg
          }
        };
      }
      const rows = Array.isArray(res.data) ? res.data : [];
      if (rows.length === 0) {
        return {
          conflict: {
            entityType: 'task',
            entityId: taskId,
            expectedVersion,
            reason: 'CONFLICT_VERSION_MISMATCH'
          }
        };
      }
      return {};
    }

    const tableMap: Record<
      Exclude<SyncOperationType, 'create_project' | 'update_task_status'>,
      string
    > = {
      upsert_plan: 'plans',
      upsert_task: 'tasks',
      upsert_report: 'reports',
      upsert_review: 'reviews',
      upsert_planning_request: 'planning_requests'
    };
    const table = tableMap[item.type];
    const body = {
      ...item.payload,
      owner_id: uid,
      project_id: item.projectId,
      idempotency_key: item.idempotencyKey
    };

    const res = await this.restRequest(
      `/rest/v1/${table}?on_conflict=project_id,idempotency_key`,
      {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body
      }
    );
    if (res.status >= 500) return { retryableFailure: true };
    return {};
  }

  public async processPendingPlanningRequests(
    plannerRunner: PlanningRunnerLike
  ): Promise<{ processed: number; failed: number }> {
    if (!this.session) {
      throw new DevBridgeDomainError('NOT_AUTHENTICATED', 'Authenticated session required.');
    }
    const uid = this.session.userId;
    const reqRes = await this.restRequest(
      `/rest/v1/planning_requests?owner_id=eq.${encodeURIComponent(uid)}&status=eq.PENDING&order=created_at.asc`
    );
    if (!reqRes.ok || !Array.isArray(reqRes.data)) {
      return { processed: 0, failed: 0 };
    }

    let processed = 0;
    let failed = 0;
    for (const req of reqRes.data as PlanningRequestRecord[]) {
      if (req.owner_id !== uid) continue;
      const claimRes = await this.restRequest(
        `/rest/v1/planning_requests?id=eq.${encodeURIComponent(req.id)}&owner_id=eq.${encodeURIComponent(uid)}&status=eq.PENDING`,
        {
          method: 'PATCH',
          prefer: 'return=representation',
          body: { status: 'IN_PROGRESS', updated_at: new Date().toISOString() }
        }
      );
      if (!claimRes.ok || !Array.isArray(claimRes.data) || claimRes.data.length !== 1) {
        // Another concurrent worker already claimed this planning request
        continue;
      }

      try {
        const result = await plannerRunner.handlePlanningEvent({
          request_id: req.request_key,
          project_id: req.project_id,
          goal_summary: req.goal_summary
        });
        const ok = !result || result.exit_code === 0;
        await this.restRequest(
          `/rest/v1/planning_requests?id=eq.${encodeURIComponent(req.id)}&owner_id=eq.${encodeURIComponent(uid)}`,
          {
            method: 'PATCH',
            body: {
              status: ok ? 'COMPLETED' : 'FAILED',
              error_message: ok ? null : `Planner exited with code ${result?.exit_code}`,
              updated_at: new Date().toISOString()
            }
          }
        );
        if (ok) processed += 1;
        else failed += 1;
      } catch (err) {
        failed += 1;
        await this.restRequest(
          `/rest/v1/planning_requests?id=eq.${encodeURIComponent(req.id)}&owner_id=eq.${encodeURIComponent(uid)}`,
          {
            method: 'PATCH',
            body: {
              status: 'FAILED',
              error_message: err instanceof Error ? err.message : String(err),
              updated_at: new Date().toISOString()
            }
          }
        );
      }
    }

    return { processed, failed };
  }

  public async claimTask(
    taskId: string,
    expectedVersion: number,
    claimSessionId: string
  ): Promise<{ ok: true; task: Record<string, unknown> } | { ok: false; code: string }> {
    if (!this.session) {
      throw new DevBridgeDomainError('NOT_AUTHENTICATED', 'Authenticated session required.');
    }
    const uid = this.session.userId;
    const res = await this.restRequest(
      `/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&owner_id=eq.${encodeURIComponent(uid)}&status=eq.READY&version=eq.${expectedVersion}`,
      {
        method: 'PATCH',
        prefer: 'return=representation',
        body: {
          status: 'CLAIMED',
          claim_owner: 'antigravity',
          claim_session_id: claimSessionId,
          claim_expiry: new Date(Date.now() + 15 * 60_000).toISOString()
        }
      }
    );
    if (!res.ok) {
      return { ok: false, code: 'CLAIM_REJECTED' };
    }
    const rows = Array.isArray(res.data) ? (res.data as Record<string, unknown>[]) : [];
    if (rows.length !== 1) {
      return { ok: false, code: 'CONFLICT_CLAIM_LOST' };
    }
    if (typeof rows[0].version === 'number') {
      this.remoteTaskVersions.set(taskId, rows[0].version);
    }
    return { ok: true, task: rows[0] };
  }
}

export type { CommStoreSnapshot };

