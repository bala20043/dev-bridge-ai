import {
  computeAuthoritativeElapsedSeconds,
  computeRemainingProjectMs,
  DEFAULT_HEARTBEAT_LEASE_SECONDS,
  isHeartbeatLeaseExpired,
  isProjectBudgetExceeded
} from '../bridge/elapsed-time.js';
import {
  EngineOrchestrator,
  type ConnectionCheckOutcome,
  type EngineAdapters,
  type OrchestrationCycleResult,
  type WorkerProgressEvent
} from '../bridge/orchestrator.js';
import { validateAndAuthorizeWorkspacePath } from '../bridge/workspace-guard.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
import type { StderrLogger } from '../common/logger.js';
import type { ConnectionManager } from './connection-manager.js';
import type { EventManager } from './event-manager.js';
import type { ProcessManager } from './process-manager.js';
import type { Scheduler, ScheduledProjectJob } from './scheduler.js';
import type { CoreResponse, ProviderName } from './types.js';
import type { WorkspaceManager } from './workspace-manager.js';

export class ExecutionManager {
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly orchestrator: EngineOrchestrator;
  private readonly engineAdapters?: EngineAdapters;
  private readonly autoOrchestrateDelayMs: number;
  private readonly scheduler: Scheduler;
  private readonly processManager: ProcessManager;
  private readonly workspaceManager: WorkspaceManager;
  private readonly connectionManager: ConnectionManager;
  private readonly eventManager: EventManager;
  private readonly logger: StderrLogger;
  private readonly hasManualDisconnectOverride?: boolean;

  private readonly liveProgress = new Map<string, WorkerProgressEvent & { updatedAt: string }>();
  private readonly activeConnectionAbort = new Map<string, ConnectionCheckOutcome>();
  private readonly lastCloudSyncAtByProject = new Map<string, string>();
  private readonly cloudSyncPendingByProject = new Map<string, boolean>();
  private active = false;

  public constructor(options: {
    supabaseUrl: string;
    publishableKey: string;
    fetchFn: typeof fetch;
    orchestrator: EngineOrchestrator;
    engineAdapters?: EngineAdapters;
    autoOrchestrateDelayMs: number;
    scheduler: Scheduler;
    processManager: ProcessManager;
    workspaceManager: WorkspaceManager;
    connectionManager: ConnectionManager;
    eventManager: EventManager;
    logger: StderrLogger;
  }) {
    this.supabaseUrl = options.supabaseUrl.replace(/\/+$/, '');
    this.publishableKey = options.publishableKey;
    this.fetchFn = options.fetchFn;
    this.orchestrator = options.orchestrator;
    this.engineAdapters = options.engineAdapters;
    this.autoOrchestrateDelayMs = Math.max(20, options.autoOrchestrateDelayMs);
    this.scheduler = options.scheduler;
    this.processManager = options.processManager;
    this.workspaceManager = options.workspaceManager;
    this.connectionManager = options.connectionManager;
    this.eventManager = options.eventManager;
    this.logger = options.logger;
    void this.hasManualDisconnectOverride;
  }

  public setActive(active: boolean): void {
    this.active = active;
  }

  public isActive(): boolean {
    return this.active;
  }

  public isCycleActive(userId: string, projectId: string): boolean {
    return this.orchestrator.isCycleActive(userId, projectId);
  }

  public scheduleProjectOrchestration(params: {
    userId: string;
    projectId: string;
    accessToken: string;
    workspacePath: string;
    delayMs?: number;
  }): void {
    if (!this.engineAdapters || !this.active) return;
    const job = this.scheduler.getOrCreate(params);
    if (job.inFlightPromise || this.orchestrator.isCycleActive(params.userId, params.projectId)) {
      return;
    }
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const delay = Math.max(0, params.delayMs ?? this.autoOrchestrateDelayMs);
    job.state = 'scheduled';
    job.nextScheduledAt = new Date(Date.now() + delay).toISOString();
    job.timer = setTimeout(() => {
      job.timer = null;
      job.nextScheduledAt = null;
      void this.executeScheduledCycle(job).catch(() => {});
    }, delay);
    job.timer.unref?.();
  }

  public async pauseDatabaseProjectOnSchedulerFailure(
    userId: string,
    projectId: string,
    accessToken: string,
    reason: string
  ): Promise<boolean> {
    if (!accessToken) return false;
    const key = this.scheduler.key(userId, projectId);
    const res = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}&status=eq.RUNNING`,
      {
        method: 'PATCH',
        headers: {
          apikey: this.publishableKey,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ status: 'PAUSED' })
      }
    ).catch(() => null);
    const cloudSynced = Boolean(res && res.ok);
    if (cloudSynced) {
      this.lastCloudSyncAtByProject.set(key, new Date().toISOString());
      this.cloudSyncPendingByProject.set(key, false);
    } else {
      this.cloudSyncPendingByProject.set(key, true);
    }
    this.eventManager.appendProjectLog(userId, projectId, {
      eventType: cloudSynced ? 'SCHEDULER_FAILURE_PAUSED' : 'SCHEDULER_PAUSE_CLOUD_PENDING',
      summary: reason.slice(0, 500),
      metadata: { reason: reason.slice(0, 500), cloudSynced }
    });
    this.eventManager.emit({
      type: 'project.paused',
      userId,
      projectId,
      payload: { reason: reason.slice(0, 500), cloudSynced }
    });
    return cloudSynced;
  }

  public async abortRunningProjectForConnectionLoss(
    userId: string,
    projectId: string,
    accessToken: string,
    outcome: ConnectionCheckOutcome
  ): Promise<boolean> {
    const key = this.scheduler.key(userId, projectId);
    this.activeConnectionAbort.set(key, outcome);
    this.liveProgress.set(key, {
      projectId,
      phase: 'paused',
      message: outcome.message,
      updatedAt: new Date().toISOString()
    });
    this.scheduler.cancel(userId, projectId, 'paused');
    this.processManager.terminateProjectProcesses(userId, projectId);
    if (!accessToken) return false;

    const pausedOk = await this.pauseDatabaseProjectOnSchedulerFailure(
      userId,
      projectId,
      accessToken,
      outcome.message
    );
    await this.fetchFn(`${this.supabaseUrl}/rest/v1/communication_events`, {
      method: 'POST',
      headers: {
        apikey: this.publishableKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        project_id: projectId,
        owner_id: userId,
        task_id: null,
        event_type: 'EXECUTION_BLOCKED',
        actor_role: 'system',
        summary: outcome.message.slice(0, 500),
        metadata: {
          code: outcome.code ?? 'PROVIDER_NOT_READY',
          missingProviders: outcome.missingProviders ?? [],
          authExpiredProviders: outcome.authExpiredProviders ?? [],
          technicalDetails: outcome.technicalDetails ?? ''
        }
      })
    }).catch(() => {});
    return pausedOk;
  }

  public async pauseUserRunningProjectsOnDisconnect(
    userId: string,
    provider: ProviderName,
    bearer: string
  ): Promise<{
    pausedProjects: string[];
    failedProjects: string[];
    stopConfirmed: boolean;
    cloudPausePending: boolean;
  }> {
    const pausedIds: string[] = [];
    const failedIds: string[] = [];
    let queryFailed = false;
    const readiness = await this.connectionManager.checkExecutionReadiness(userId);
    const outcome: ConnectionCheckOutcome = {
      ok: false,
      code: 'PROVIDER_NOT_READY',
      message: readiness.message,
      missingProviders: readiness.missingProviders,
      authExpiredProviders: readiness.authExpiredProviders,
      technicalDetails: readiness.technicalDetails
    };
    const rawAccessToken = bearer.toLowerCase().startsWith('bearer ') ? bearer.slice(7).trim() : '';

    // 1) Stop active scheduled jobs & worker processes immediately
    for (const job of this.scheduler.listJobsForUser(userId)) {
      if (
        job.state === 'running' ||
        job.state === 'scheduled' ||
        this.processManager.hasActiveProcesses(userId, job.projectId)
      ) {
        const tok = job.accessToken || rawAccessToken;
        const ok = await this.abortRunningProjectForConnectionLoss(userId, job.projectId, tok, outcome);
        if (ok) {
          if (!pausedIds.includes(job.projectId)) pausedIds.push(job.projectId);
        } else if (!failedIds.includes(job.projectId)) {
          failedIds.push(job.projectId);
        }
      }
    }

    // 2) Any active processes whose scheduledJob might not exist yet
    for (const key of this.processManager.getActiveProjectKeys()) {
      if (!key.startsWith(`${userId}:`)) continue;
      const pid = key.slice(userId.length + 1);
      if (pausedIds.includes(pid) || failedIds.includes(pid)) continue;
      const ok = await this.abortRunningProjectForConnectionLoss(userId, pid, rawAccessToken, outcome);
      if (ok) pausedIds.push(pid);
      else failedIds.push(pid);
    }

    // 3) Check Supabase for any other RUNNING projects owned by this user and pause them
    if (rawAccessToken) {
      const runningRes = await this.fetchFn(
        `${this.supabaseUrl}/rest/v1/projects?owner_id=eq.${encodeURIComponent(userId)}&status=eq.RUNNING`,
        {
          method: 'GET',
          headers: {
            apikey: this.publishableKey,
            Authorization: bearer
          }
        }
      ).catch(() => null);
      if (!runningRes || !runningRes.ok) {
        queryFailed = true;
      } else {
        const rows = (await runningRes.json().catch(() => null)) as Record<string, unknown>[] | null;
        if (!Array.isArray(rows)) {
          queryFailed = true;
        } else {
          for (const r of rows) {
            const pid = String(r.id ?? '').trim();
            if (!pid) continue;
            const ok = await this.abortRunningProjectForConnectionLoss(userId, pid, rawAccessToken, outcome);
            if (ok) {
              if (!pausedIds.includes(pid)) pausedIds.push(pid);
            } else if (!failedIds.includes(pid)) {
              failedIds.push(pid);
            }
          }
        }
      }
    } else if (
      this.scheduler.listJobsForUser(userId).length > 0 ||
      this.processManager.getActiveProjectKeys().some((k) => k.startsWith(`${userId}:`))
    ) {
      queryFailed = true;
    }

    const stopConfirmed = failedIds.length === 0 && !queryFailed;
    this.logger.info('provider_manually_disconnected', {
      userId,
      provider,
      pausedProjects: pausedIds,
      failedProjects: failedIds,
      stopConfirmed
    });
    return {
      pausedProjects: pausedIds,
      failedProjects: failedIds,
      stopConfirmed,
      cloudPausePending: !stopConfirmed
    };
  }

  public async executeScheduledCycle(job: ScheduledProjectJob): Promise<OrchestrationCycleResult> {
    if (!this.engineAdapters) {
      throw new DevBridgeDomainError(
        'ENGINE_ADAPTERS_NOT_CONFIGURED',
        'No AI execution adapters configured on DevBridge backend.'
      );
    }
    const key = this.scheduler.key(job.userId, job.projectId);
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
      job.nextScheduledAt = null;
    }
    if (job.inFlightPromise) {
      return job.inFlightPromise;
    }

    // Block scheduled restarts before acquiring a lease or starting the project clock.
    await this.engineAdapters.assertAutomaticExecutionAllowed?.(undefined, job.userId);
    // Cross-process authoritative scheduler lock
    const xprocLock = this.scheduler.acquireCrossProcessLock(job.userId, job.projectId, 120_000);
    if (!xprocLock.acquired) {
      throw new DevBridgeDomainError(
        'ORCHESTRATION_IN_PROGRESS',
        'Another DevBridge runtime process already owns scheduling for this project.'
      );
    }

    let canonicalWorkspace: string;
    try {
      canonicalWorkspace = validateAndAuthorizeWorkspacePath(
        job.workspacePath,
        this.workspaceManager.workspaceGuard
      );
    } catch (wsErr) {
      xprocLock.release();
      const wsMsg = wsErr instanceof Error ? wsErr.message : String(wsErr);
      this.liveProgress.set(key, {
        projectId: job.projectId,
        phase: 'failed',
        message: wsMsg,
        updatedAt: new Date().toISOString()
      });
      if (job.accessToken) {
        await this.pauseDatabaseProjectOnSchedulerFailure(job.userId, job.projectId, job.accessToken, wsMsg);
      }
      job.state = 'paused';
      job.accessToken = '';
      throw wsErr;
    }

    this.activeConnectionAbort.delete(key);
    let budgetAborted = false;
    let lastLiveHealthCheckMs = 0;
    let lastConfirmedHeartbeatExpiresAtMs: number | null =
      Date.now() + DEFAULT_HEARTBEAT_LEASE_SECONDS * 1000;
    let lastConfirmedProjectExpiresAtMs: number | null = null;
    let consecutiveRenewalFailures = 0;

    const triggerConfirmedExpiryStop = (reason: string) => {
      if (budgetAborted) return;
      budgetAborted = true;
      this.cloudSyncPendingByProject.set(key, true);
      this.liveProgress.set(key, {
        projectId: job.projectId,
        phase: 'paused',
        message: reason,
        updatedAt: new Date().toISOString()
      });
      this.processManager.terminateProjectProcesses(job.userId, job.projectId);
      if (job.accessToken) {
        void this.pauseDatabaseProjectOnSchedulerFailure(job.userId, job.projectId, job.accessToken, reason).catch(() => {});
      }
      this.scheduler.cancel(job.userId, job.projectId, 'paused');
    };

    const getEffectiveConfirmedExpiryMs = (): number | null => {
      if (lastConfirmedHeartbeatExpiresAtMs !== null && lastConfirmedProjectExpiresAtMs !== null) {
        return Math.min(lastConfirmedHeartbeatExpiresAtMs, lastConfirmedProjectExpiresAtMs);
      }
      return lastConfirmedHeartbeatExpiresAtMs ?? lastConfirmedProjectExpiresAtMs;
    };

    job.watchdogTimer = setInterval(() => {
      xprocLock.renew();
      if (!job.accessToken || budgetAborted) return;
      const tickNowMs = Date.now();
      const confirmedExpiryMs = getEffectiveConfirmedExpiryMs();
      if (confirmedExpiryMs !== null && tickNowMs >= confirmedExpiryMs) {
        const expiredReason =
          lastConfirmedProjectExpiresAtMs !== null && tickNowMs >= lastConfirmedProjectExpiresAtMs
            ? 'User-selected project duration expired.'
            : 'Confirmed server heartbeat lease expired before cloud renewal could be confirmed.';
        triggerConfirmedExpiryStop(expiredReason);
        return;
      }
      if (this.connectionManager.hasManualDisconnect(job.userId)) {
        budgetAborted = true;
        void (async () => {
          const readiness = await this.connectionManager.checkExecutionReadiness(job.userId);
          await this.abortRunningProjectForConnectionLoss(job.userId, job.projectId, job.accessToken, {
            ok: false,
            code: 'PROVIDER_NOT_READY',
            message: readiness.message,
            missingProviders: readiness.missingProviders,
            authExpiredProviders: readiness.authExpiredProviders,
            technicalDetails: readiness.technicalDetails
          });
        })();
        return;
      }
      const nowMs = Date.now();
      if (nowMs - lastLiveHealthCheckMs >= 10_000) {
        lastLiveHealthCheckMs = nowMs;
        void this.connectionManager
          .checkExecutionReadiness(job.userId, { maxLiveCacheMs: 12_000 })
          .then(async (readiness) => {
            if (!readiness.ok && !budgetAborted) {
              budgetAborted = true;
              await this.abortRunningProjectForConnectionLoss(job.userId, job.projectId, job.accessToken, {
                ok: false,
                code: 'PROVIDER_NOT_READY',
                message: readiness.message,
                missingProviders: readiness.missingProviders,
                authExpiredProviders: readiness.authExpiredProviders,
                technicalDetails: readiness.technicalDetails
              });
            }
          })
          .catch(() => {});
      }
      void this.fetchFn(
        `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(job.projectId)}&owner_id=eq.${encodeURIComponent(job.userId)}`,
        {
          method: 'GET',
          headers: {
            apikey: this.publishableKey,
            Authorization: `Bearer ${job.accessToken}`
          }
        }
      )
        .then(async (r) => {
          if (!r.ok) {
            this.cloudSyncPendingByProject.set(key, true);
            consecutiveRenewalFailures += 1;
            const expiryMs = getEffectiveConfirmedExpiryMs();
            if (expiryMs !== null && Date.now() >= expiryMs) {
              triggerConfirmedExpiryStop(
                `Project status read failed (HTTP ${r.status}) and confirmed expiry deadline elapsed.`
              );
            }
            return;
          }
          this.lastCloudSyncAtByProject.set(key, new Date().toISOString());
          this.cloudSyncPendingByProject.set(key, false);
          const rows = (await r.json().catch(() => [])) as Record<string, unknown>[];
          const p = rows[0];
          if (!p) return;
          if (p.status !== 'RUNNING') {
            this.scheduler.cancel(job.userId, job.projectId, p.status === 'COMPLETED' ? 'completed' : 'paused');
            this.processManager.terminateProjectProcesses(job.userId, job.projectId);
            return;
          }
          if (p.heartbeat_expires_at) {
            const hbMs = Date.parse(String(p.heartbeat_expires_at));
            if (Number.isFinite(hbMs)) {
              lastConfirmedHeartbeatExpiresAtMs = hbMs;
            }
          }
          const readNowMs = Date.now();
          const remainingMs = computeRemainingProjectMs(p, readNowMs);
          lastConfirmedProjectExpiresAtMs = remainingMs !== null ? readNowMs + remainingMs : null;

          if (isHeartbeatLeaseExpired(p, readNowMs)) {
            budgetAborted = true;
            this.processManager.terminateProjectProcesses(job.userId, job.projectId);
            await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/reconcile_project_clock`, {
              method: 'POST',
              headers: {
                apikey: this.publishableKey,
                Authorization: `Bearer ${job.accessToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ p_project_id: job.projectId })
            }).catch(() => {});
            await this.pauseDatabaseProjectOnSchedulerFailure(
              job.userId,
              job.projectId,
              job.accessToken,
              'Server heartbeat lease expired while disconnected.'
            );
            this.scheduler.cancel(job.userId, job.projectId, 'paused');
            return;
          }
          if (isProjectBudgetExceeded(p, readNowMs)) {
            budgetAborted = true;
            this.processManager.terminateProjectProcesses(job.userId, job.projectId);
            await this.fetchFn(
              `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(job.projectId)}&owner_id=eq.${encodeURIComponent(job.userId)}&status=eq.RUNNING`,
              {
                method: 'PATCH',
                headers: {
                  apikey: this.publishableKey,
                  Authorization: `Bearer ${job.accessToken}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ status: 'PAUSED' })
              }
            ).catch(() => {});
            this.scheduler.cancel(job.userId, job.projectId, 'paused');
            return;
          }
          try {
            const hbRes = await this.fetchFn(
              `${this.supabaseUrl}/rest/v1/rpc/renew_project_heartbeat_safe`,
              {
                method: 'POST',
                headers: {
                  apikey: this.publishableKey,
                  Authorization: `Bearer ${job.accessToken}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                  p_project_id: job.projectId,
                  p_lease_seconds: DEFAULT_HEARTBEAT_LEASE_SECONDS
                })
              }
            );
            if (!hbRes.ok) {
              this.cloudSyncPendingByProject.set(key, true);
              consecutiveRenewalFailures += 1;
              const expiryMs = getEffectiveConfirmedExpiryMs();
              if (
                (expiryMs !== null && Date.now() >= expiryMs) ||
                hbRes.status === 401 ||
                hbRes.status === 403 ||
                hbRes.status === 409
              ) {
                triggerConfirmedExpiryStop(
                  `Project heartbeat renewal rejected (HTTP ${hbRes.status}); stopped safely to prevent unconfirmed run.`
                );
              }
              return;
            }
            const hbData = (await hbRes.json().catch(() => null)) as
              | Record<string, unknown>
              | Array<Record<string, unknown>>
              | null;
            const hbRow = Array.isArray(hbData) ? hbData[0] : hbData;
            if (hbRow && typeof hbRow === 'object' && hbRow.status && String(hbRow.status) !== 'RUNNING') {
              budgetAborted = true;
              this.processManager.terminateProjectProcesses(job.userId, job.projectId);
              this.scheduler.cancel(
                job.userId,
                job.projectId,
                String(hbRow.status) === 'COMPLETED' ? 'completed' : 'paused'
              );
              return;
            }
            consecutiveRenewalFailures = 0;
            this.lastCloudSyncAtByProject.set(key, new Date().toISOString());
            this.cloudSyncPendingByProject.set(key, false);
            if (hbRow && typeof hbRow === 'object' && hbRow.heartbeat_expires_at) {
              const nextHbMs = Date.parse(String(hbRow.heartbeat_expires_at));
              if (Number.isFinite(nextHbMs)) {
                lastConfirmedHeartbeatExpiresAtMs = nextHbMs;
              }
            } else {
              lastConfirmedHeartbeatExpiresAtMs = Date.now() + DEFAULT_HEARTBEAT_LEASE_SECONDS * 1000;
            }
          } catch {
            this.cloudSyncPendingByProject.set(key, true);
            consecutiveRenewalFailures += 1;
            const expiryMs = getEffectiveConfirmedExpiryMs();
            if (expiryMs !== null && Date.now() >= expiryMs) {
              triggerConfirmedExpiryStop(
                `Project heartbeat renewal failed (${consecutiveRenewalFailures}x) and confirmed lease expired.`
              );
            }
          }
        })
        .catch(() => {
          this.cloudSyncPendingByProject.set(key, true);
          consecutiveRenewalFailures += 1;
          const expiryMs = getEffectiveConfirmedExpiryMs();
          if (expiryMs !== null && Date.now() >= expiryMs) {
            triggerConfirmedExpiryStop(
              `Status polling failed (${consecutiveRenewalFailures}x) and confirmed deadline expired.`
            );
          }
        });
    }, 1500);
    job.watchdogTimer.unref?.();

    const runPromise = (async () => {
      try {
        job.state = 'running';
        const result = await this.orchestrator.runProjectCycle({
          userId: job.userId,
          accessToken: job.accessToken,
          projectId: job.projectId,
          workspacePath: canonicalWorkspace,
          workspaceApproved: true,
          adapters: this.engineAdapters!,
          onProcessSpawned: (proc) =>
            this.processManager.registerActiveProcess(job.userId, job.projectId, proc),
          assertConnectionsReady: async () => {
            const r = await this.connectionManager.checkExecutionReadiness(job.userId, {
              maxLiveCacheMs: 12_000
            });
            return {
              ok: r.ok,
              code: r.ok ? undefined : 'PROVIDER_NOT_READY',
              message: r.message,
              missingProviders: r.missingProviders,
              authExpiredProviders: r.authExpiredProviders,
              technicalDetails: r.technicalDetails
            };
          },
          isConnectionAborted: () =>
            this.activeConnectionAbort.has(key) ||
            this.connectionManager.hasManualDisconnect(job.userId),
          connectionAbortMessage: () => this.activeConnectionAbort.get(key) ?? null,
          onProgress: (ev) => {
            const progressEntry = { ...ev, updatedAt: new Date().toISOString() };
            this.liveProgress.set(key, progressEntry);
            this.eventManager.emit({
              type: 'project.progress',
              userId: job.userId,
              projectId: job.projectId,
              payload: progressEntry as unknown as Record<string, unknown>
            });
          }
        });
        job.lastResult = result;
        if (result.deliveryReport) {
          job.lastDeliveryReport = result.deliveryReport;
        }
        const phase = result.completedProject
          ? 'completed'
          : result.hasMoreRunnableWork
            ? 'running'
            : result.pausedReason
              ? 'paused'
              : result.idle
                ? 'idle'
                : 'paused';
        this.liveProgress.set(key, {
          projectId: job.projectId,
          phase,
          message: result.completedProject
            ? `Completed (${result.deliveryReport?.completedTasks ?? 0} tasks verified).`
            : result.hasMoreRunnableWork
              ? `Scheduling next automatic cycle (${result.pausedReason || 'continuing'})...`
              : result.pausedReason
                ? `Paused safely (${result.pausedReason}). Preserved workspace files and progress.`
                : result.idle
                  ? 'Backend idle (0 AI calls, 0 tokens).'
                  : `Cycle finished: aiCalls=${result.aiCalls}, tokens=${result.tokensUsedThisCycle ?? 0}, completed=${result.completedProject}.`,
          updatedAt: new Date().toISOString()
        });
        this.eventManager.appendProjectLog(job.userId, job.projectId, {
          eventType: result.idle ? 'ORCHESTRATION_IDLE' : 'ORCHESTRATION_CYCLE',
          summary: `Orchestration cycle finished (aiCalls=${result.aiCalls}, completed=${result.completedProject}).`,
          metadata: result as unknown as Record<string, unknown>
        });

        const blockingStopReasons = new Set([
          'CREDIT_EXHAUSTED',
          'BUDGET_EXCEEDED',
          'PAUSED',
          'CANCELLED',
          'EXECUTION_BLOCKED',
          'PROVIDER_NOT_READY'
        ]);
        if (result.completedProject) {
          job.state = 'completed';
          job.accessToken = '';
          this.eventManager.emit({
            type: 'project.completed',
            userId: job.userId,
            projectId: job.projectId,
            payload: { deliveryReport: result.deliveryReport ?? null }
          });
        } else if (result.pausedReason && blockingStopReasons.has(result.pausedReason)) {
          job.state = 'paused';
          job.accessToken = '';
        } else if (
          result.hasMoreRunnableWork &&
          job.accessToken &&
          this.active &&
          !this.connectionManager.hasManualDisconnect(job.userId)
        ) {
          job.inFlightPromise = null;
          xprocLock.release();
          this.scheduleProjectOrchestration({
            userId: job.userId,
            projectId: job.projectId,
            accessToken: job.accessToken,
            workspacePath: canonicalWorkspace,
            delayMs: 50
          });
          return result;
        } else {
          job.state = 'idle';
          job.accessToken = '';
        }
        return result;
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.liveProgress.set(key, {
          projectId: job.projectId,
          phase: 'failed',
          message: errMsg,
          updatedAt: new Date().toISOString()
        });
        const isLockConflict =
          err instanceof DevBridgeDomainError && err.code === 'ORCHESTRATION_IN_PROGRESS';
        if (!isLockConflict && job.accessToken) {
          await this.pauseDatabaseProjectOnSchedulerFailure(
            job.userId,
            job.projectId,
            job.accessToken,
            errMsg
          );
        }
        job.state = 'paused';
        job.accessToken = '';
        throw err;
      } finally {
        if (job.watchdogTimer) {
          clearInterval(job.watchdogTimer);
          job.watchdogTimer = null;
        }
        job.inFlightPromise = null;
        xprocLock.release();
      }
    })();

    job.inFlightPromise = runPromise;
    return runPromise;
  }

  public async handleLifecycle(
    userId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const projectId = String(body.projectId ?? '').trim();
    const action = String(body.action ?? '').trim().toLowerCase();
    if (!projectId) {
      throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
    }
    if (!['start', 'pause', 'resume', 'tick'].includes(action)) {
      throw new DevBridgeDomainError('INVALID_ACTION', 'action must be start, pause, resume, or tick.');
    }

    let authorizedWorkspace: string | undefined;
    if (action === 'start' || action === 'resume') {
      authorizedWorkspace = this.workspaceManager.requireAuthorizedWorkspace(userId, projectId);
    }

    const projGet = await this.fetchFn(
      `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}`,
      {
        method: 'GET',
        headers: {
          apikey: this.publishableKey,
          Authorization: bearer
        }
      }
    );
    const projRows = (await projGet.json().catch(() => [])) as Record<string, unknown>[];
    if (!projGet.ok || !Array.isArray(projRows) || projRows.length === 0) {
      throw new DevBridgeDomainError('PROJECT_NOT_FOUND', 'Project not found for this account.');
    }
    const currentProj = projRows[0];
    const currentStatus = String(currentProj.status ?? 'ACTIVE');
    const targetMinutes = Number(currentProj.target_duration_minutes ?? 0);
    const heartbeatExpired = isHeartbeatLeaseExpired(currentProj);
    const effectiveElapsed = computeAuthoritativeElapsedSeconds(currentProj);
    const budgetExceeded = targetMinutes > 0 && effectiveElapsed >= targetMinutes * 60;
    const key = this.scheduler.key(userId, projectId);

    if (
      (action === 'start' || action === 'resume') &&
      currentStatus === 'RUNNING' &&
      !budgetExceeded &&
      !heartbeatExpired &&
      (this.processManager.hasActiveProcesses(userId, projectId) ||
        this.orchestrator.isCycleActive(userId, projectId))
    ) {
      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          alreadyRunning: true,
          project: currentProj,
          budgetExceeded: false,
          heartbeatExpired: false,
          terminatedProcesses: 0
        }
      };
    }

    if ((action === 'start' || action === 'resume') && !budgetExceeded) {
      const readiness = await this.connectionManager.checkExecutionReadiness(userId);
      if (!readiness.ok) {
        throw new DevBridgeDomainError('PROVIDER_NOT_READY', readiness.message, {
          missingProviders: readiness.missingProviders,
          manuallyDisconnectedProviders: readiness.manuallyDisconnectedProviders,
          authExpiredProviders: readiness.authExpiredProviders,
          technicalDetails: readiness.technicalDetails
        });
      }
      await this.engineAdapters?.assertAutomaticExecutionAllowed?.(undefined, userId);
      this.activeConnectionAbort.delete(key);
    }

    let nextStatus = currentStatus;
    if (action === 'pause' || budgetExceeded || (action === 'tick' && heartbeatExpired)) {
      nextStatus = 'PAUSED';
    } else if (action === 'start' || action === 'resume') {
      nextStatus = 'RUNNING';
    }

    const patchBody: Record<string, unknown> =
      currentStatus === 'RUNNING' && !heartbeatExpired
        ? { status: nextStatus }
        : { status: nextStatus, elapsed_seconds: effectiveElapsed };

    let patchRes: Response;
    try {
      patchRes = await this.fetchFn(
        `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(userId)}&version=eq.${Number(currentProj.version ?? 1)}`,
        {
          method: 'PATCH',
          headers: {
            apikey: this.publishableKey,
            Authorization: bearer,
            'Content-Type': 'application/json',
            Prefer: 'return=representation'
          },
          body: JSON.stringify(patchBody)
        }
      );
    } catch (netErr) {
      this.cloudSyncPendingByProject.set(key, true);
      throw new DevBridgeDomainError(
        'CLOUD_SYNC_PENDING',
        `Cloud ${action} sync failed offline; local state preserved and cloud sync is pending.`,
        {
          cloudSyncPending: true,
          lastSyncedAt: this.lastCloudSyncAtByProject.get(key) ?? null,
          technicalDetails: netErr instanceof Error ? netErr.message : String(netErr)
        }
      );
    }
    const updatedRows = (await patchRes.json().catch(() => [])) as Record<string, unknown>[];
    if (!patchRes.ok) {
      this.cloudSyncPendingByProject.set(key, true);
      const msg =
        updatedRows && typeof updatedRows === 'object' && 'message' in updatedRows
          ? String((updatedRows as { message: unknown }).message)
          : 'Lifecycle transition rejected.';
      throw new DevBridgeDomainError('INVALID_PROJECT_STATE_TRANSITION', msg);
    }
    this.lastCloudSyncAtByProject.set(key, new Date().toISOString());
    this.cloudSyncPendingByProject.set(key, false);
    const updatedProj =
      Array.isArray(updatedRows) && updatedRows[0] ? updatedRows[0] : currentProj;

    if (
      updatedProj.status === 'RUNNING' &&
      (action === 'start' || action === 'resume' || action === 'tick')
    ) {
      await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/renew_project_heartbeat_safe`, {
        method: 'POST',
        headers: {
          apikey: this.publishableKey,
          Authorization: bearer,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          p_project_id: projectId,
          p_lease_seconds: DEFAULT_HEARTBEAT_LEASE_SECONDS
        })
      }).catch(() => {});
    }

    let terminatedProcesses = 0;
    if (nextStatus === 'PAUSED' || budgetExceeded) {
      this.scheduler.cancel(userId, projectId, 'paused');
      terminatedProcesses = this.processManager.terminateProjectProcesses(userId, projectId);
    } else if (
      updatedProj.status === 'RUNNING' &&
      (action === 'start' || action === 'resume') &&
      authorizedWorkspace &&
      this.engineAdapters &&
      body.autoOrchestrate !== false
    ) {
      const rawAccessToken = bearer.toLowerCase().startsWith('bearer ') ? bearer.slice(7).trim() : '';
      if (rawAccessToken) {
        this.scheduleProjectOrchestration({
          userId,
          projectId,
          accessToken: rawAccessToken,
          workspacePath: authorizedWorkspace
        });
      }
    }

    const eventType = budgetExceeded ? 'BUDGET_AUTO_PAUSE' : `PROJECT_${action.toUpperCase()}`;
    const summary = budgetExceeded
      ? `Auto-paused project after reaching ${targetMinutes} min budget (stopped ${terminatedProcesses} active worker(s)).`
      : `Project ${action} -> ${updatedProj.status}.`;
    const metadata = {
      action,
      status: updatedProj.status,
      elapsedSeconds: Number(updatedProj.elapsed_seconds ?? effectiveElapsed),
      targetDurationMinutes: targetMinutes,
      budgetExceeded,
      terminatedProcesses
    };

    this.eventManager.appendProjectLog(userId, projectId, { eventType, summary, metadata });
    this.eventManager.emit({ type: 'project.lifecycle', userId, projectId, payload: metadata });

    await this.fetchFn(`${this.supabaseUrl}/rest/v1/communication_events`, {
      method: 'POST',
      headers: {
        apikey: this.publishableKey,
        Authorization: bearer,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        project_id: projectId,
        owner_id: userId,
        event_type: eventType,
        actor_role: 'system',
        summary,
        metadata
      })
    }).catch(() => {});

    return {
      ok: true,
      status: 200,
      body: { ok: true, project: updatedProj, budgetExceeded, terminatedProcesses }
    };
  }

  public async handleOrchestrate(
    userId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const projectId = String(body.projectId ?? '').trim();
    if (!projectId) {
      throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
    }
    const canonicalWorkspace = this.workspaceManager.requireAuthorizedWorkspace(userId, projectId);
    if (!this.engineAdapters) {
      throw new DevBridgeDomainError(
        'ENGINE_ADAPTERS_NOT_CONFIGURED',
        'No AI execution adapters configured on DevBridge backend.'
      );
    }
    if (this.orchestrator.isCycleActive(userId, projectId)) {
      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          alreadyRunning: true,
          idle: true,
          aiCalls: 0,
          plannedTasks: 0,
          executedTasks: 0,
          reviewedTasks: 0,
          completedProject: false,
          blockedTasks: []
        }
      };
    }

    const accessToken = bearer.toLowerCase().startsWith('bearer ') ? bearer.slice(7).trim() : '';
    const key = this.scheduler.key(userId, projectId);
    const existingJob = this.scheduler.get(userId, projectId);
    if (existingJob?.timer) {
      clearTimeout(existingJob.timer);
      existingJob.timer = null;
      existingJob.nextScheduledAt = null;
    }
    if (existingJob?.inFlightPromise) {
      const inFlightResult = await existingJob.inFlightPromise;
      return { ok: true, status: 200, body: inFlightResult as unknown as Record<string, unknown> };
    }

    const readiness = await this.connectionManager.checkExecutionReadiness(userId);
    if (!readiness.ok) {
      await this.pauseDatabaseProjectOnSchedulerFailure(userId, projectId, accessToken, readiness.message);
      throw new DevBridgeDomainError('PROVIDER_NOT_READY', readiness.message, {
        missingProviders: readiness.missingProviders,
        manuallyDisconnectedProviders: readiness.manuallyDisconnectedProviders,
        authExpiredProviders: readiness.authExpiredProviders,
        technicalDetails: readiness.technicalDetails
      });
    }

    await this.engineAdapters.assertAutomaticExecutionAllowed?.(undefined, userId);
    this.activeConnectionAbort.delete(key);
    const job = this.scheduler.getOrCreate({
      userId,
      projectId,
      accessToken,
      workspacePath: canonicalWorkspace
    });

    if (body.background === true) {
      this.scheduleProjectOrchestration({
        userId,
        projectId,
        accessToken,
        workspacePath: canonicalWorkspace,
        delayMs: 0
      });
      return { ok: true, status: 202, body: { ok: true, scheduled: true, projectId } };
    }

    const result = await this.executeScheduledCycle(job);
    return { ok: true, status: 200, body: result as unknown as Record<string, unknown> };
  }

  public async handleCancel(
    userId: string,
    bearer: string,
    body: Record<string, unknown>
  ): Promise<CoreResponse> {
    const projectId = String(body.projectId ?? '').trim();
    const reason = String(body.reason ?? 'Cancelled by user').trim();
    if (!projectId) {
      throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
    }
    this.scheduler.cancel(userId, projectId, 'paused');
    const terminatedProcesses = this.processManager.terminateProjectProcesses(userId, projectId);
    const rpcRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/cancel_project_safe`, {
      method: 'POST',
      headers: {
        apikey: this.publishableKey,
        Authorization: bearer,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ p_project_id: projectId, p_reason: reason })
    });
    const rpcData = (await rpcRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!rpcRes.ok) {
      throw new DevBridgeDomainError(
        'CANCEL_FAILED',
        String(rpcData.message ?? 'Project cancellation failed.')
      );
    }
    this.eventManager.appendProjectLog(userId, projectId, {
      eventType: 'PROJECT_CANCELLED',
      summary: `${reason} (terminated ${terminatedProcesses} active worker(s)).`,
      metadata: { terminatedProcesses, ...rpcData }
    });
    this.eventManager.emit({
      type: 'project.cancelled',
      userId,
      projectId,
      payload: { reason, terminatedProcesses }
    });
    return { ok: true, status: 200, body: { ok: true, ...rpcData, terminatedProcesses } };
  }

  public getProgress(userId: string, projectId: string): CoreResponse {
    const cleanId = String(projectId ?? '').trim();
    if (!cleanId) {
      throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
    }
    const key = this.scheduler.key(userId, cleanId);
    const activeCount = this.processManager.getActiveProcessCount(userId, cleanId);
    const job = this.scheduler.get(userId, cleanId);
    const orchestratorActive = this.orchestrator.isCycleActive(userId, cleanId);
    const activeTaskIds = this.orchestrator.getActiveTaskIds(userId, cleanId);
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        progress: this.liveProgress.get(key) ?? null,
        activeProcessCount: activeCount,
        orchestratorActive,
        cloudSyncPending: Boolean(this.cloudSyncPendingByProject.get(key)),
        lastSyncedAt: this.lastCloudSyncAtByProject.get(key) ?? null,
        schedulerState: orchestratorActive ? 'running' : job?.state ?? 'idle',
        nextScheduledAt: job?.nextScheduledAt ?? null,
        activeTaskIds,
        deliveryReport: job?.lastDeliveryReport ?? null,
        verificationSummary: job?.lastResult?.verificationSummary ?? null,
        planValidation: job?.lastResult?.planValidation ?? null
      }
    };
  }
}

