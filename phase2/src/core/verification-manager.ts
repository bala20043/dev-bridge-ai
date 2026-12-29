import { DevBridgeDomainError } from '../communication/schemas.js';
import { analyzeLegacyProjectRequirements } from '../verification/index.js';
import type { StateManager } from './state-manager.js';
import type { CoreResponse } from './types.js';

export class VerificationManager {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly stateManager: StateManager;

  public constructor(options: {
    supabaseUrl: string;
    publishableKey: string;
    fetchFn: typeof fetch;
    stateManager: StateManager;
  }) {
    this.supabaseUrl = options.supabaseUrl.replace(/\/+$/, '');
    this.publishableKey = options.publishableKey;
    this.fetchFn = options.fetchFn;
    this.stateManager = options.stateManager;
  }

  public async auditLegacyProject(
    userId: string,
    bearer: string,
    projectId: string
  ): Promise<CoreResponse> {
    const cleanId = String(projectId ?? '').trim();
    if (!cleanId) {
      throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
    }
    const headers = { apikey: this.publishableKey, Authorization: bearer };
    const [pRes, tRes, rRes, vRes] = await Promise.all([
      this.fetchFn(
        `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(cleanId)}&owner_id=eq.${encodeURIComponent(userId)}`,
        { method: 'GET', headers }
      ),
      this.fetchFn(
        `${this.supabaseUrl}/rest/v1/tasks?project_id=eq.${encodeURIComponent(cleanId)}&owner_id=eq.${encodeURIComponent(userId)}&order=created_at.asc`,
        { method: 'GET', headers }
      ),
      this.fetchFn(
        `${this.supabaseUrl}/rest/v1/reports?project_id=eq.${encodeURIComponent(cleanId)}&owner_id=eq.${encodeURIComponent(userId)}&order=submitted_at.desc`,
        { method: 'GET', headers }
      ),
      this.fetchFn(
        `${this.supabaseUrl}/rest/v1/reviews?project_id=eq.${encodeURIComponent(cleanId)}&owner_id=eq.${encodeURIComponent(userId)}&order=review_timestamp.desc,id.desc`,
        { method: 'GET', headers }
      )
    ]);
    const pRows = pRes.ok ? ((await pRes.json().catch(() => [])) as Record<string, unknown>[]) : [];
    if (!pRes.ok || !Array.isArray(pRows) || pRows.length === 0) {
      throw new DevBridgeDomainError('PROJECT_NOT_FOUND', 'Project not found for this account.');
    }
    const tasks = tRes.ok ? ((await tRes.json().catch(() => [])) as Record<string, unknown>[]) : [];
    const reports = rRes.ok ? ((await rRes.json().catch(() => [])) as Record<string, unknown>[]) : [];
    const reviews = vRes.ok ? ((await vRes.json().catch(() => [])) as Record<string, unknown>[]) : [];
    const authorizedEntry = this.stateManager.readUserWorkspaces(userId)[cleanId];
    const audit = analyzeLegacyProjectRequirements({
      project: pRows[0],
      tasks,
      reports,
      reviews,
      workspaceDir: authorizedEntry?.workspacePath
    });
    return { ok: true, status: 200, body: { ok: true, readOnly: true, audit } };
  }
}

