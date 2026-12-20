import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { SERVICE_VERSION } from '../common/config.js';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  readJsonWithRecovery,
  writeJsonAtomicWithBackup
} from '../storage/atomic-write.js';
import { getCommStorePaths } from '../storage/shared-store.js';
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL
} from '../storage/supabase-store-sync.js';
import {
  evaluateCodexLoginStatus,
  tryResolveCodexExecutable
} from '../watcher/codex-exec-helper.js';
import {
  computeAuthoritativeElapsedSeconds,
  computeRemainingProjectMs,
  DEFAULT_HEARTBEAT_LEASE_SECONDS,
  isHeartbeatLeaseExpired,
  isProjectBudgetExceeded
} from './elapsed-time.js';
import {
  buildAntigravityWorkerPrompt,
  buildWorkerRequirementContext,
  checkAntigravityCliCommandBudget,
  computeWorkerPrintTimeoutSeconds,
  resolveAntigravityExecutable,
  tryResolveAntigravityExecutable,
  validateWorkerCommandBudgetForTask
} from './real-engine-adapters.js';
import {
  analyzeLegacyProjectRequirements,
  parseProjectBrief,
  reconcileBackendTargetLayout,
  suggestReconciledTargetFiles,
  validateProposedTargetFiles
} from '../verification/index.js';
import {
  buildRecoveryScopeDigest,
  EngineOrchestrator,
  type ConnectionCheckOutcome,
  type EngineAdapters,
  type FinalDeliveryReportSummary,
  type OrchestrationCycleResult,
  type WorkerProgressEvent
} from './orchestrator.js';
import {
  validateAndAuthorizeWorkspacePath,
  validateOrCreateWorkspacePath,
  type WorkspaceGuardOptions
} from './workspace-guard.js';

const __bridgeDirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_DIST_ROOT = path.resolve(__bridgeDirname, '..');
const PHASE2_PROJECT_ROOT = path.resolve(__bridgeDirname, '..', '..', '..');

export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 43117;
const MAX_BODY_BYTES = 64 * 1024;
const CHALLENGE_TTL_MS = 120_000;
const PAIRING_TTL_MS = 30 * 60_000;
const REPLAY_WINDOW_MS = 60_000;
const JWT_CACHE_TTL_MS = 30_000;

const EXTENSION_ORIGIN_RE = /^(chrome-extension|extension):\/\/[a-p]{32}$/i;

const pairedWorkspacesSchema = z.object({
  userId: z.string().min(1),
  workspaces: z.record(
    z.string(),
    z.object({
      projectId: z.string().min(1),
      workspacePath: z.string().min(1),
      authorizedAt: z.string().min(1)
    })
  )
});

const connectionPrefsSchema = z.object({
  userId: z.string().min(1),
  chatgpt: z.object({
    manuallyDisconnected: z.boolean(),
    updatedAt: z.string()
  }),
  antigravity: z.object({
    manuallyDisconnected: z.boolean(),
    updatedAt: z.string()
  })
});

export interface UserConnectionPreferences {
  userId: string;
  chatgpt: { manuallyDisconnected: boolean; updatedAt: string };
  antigravity: { manuallyDisconnected: boolean; updatedAt: string };
}

interface PairingChallenge {
  challengeId: string;
  nonce: string;
  userId: string;
  origin: string;
  expiresAt: number;
  consumed: boolean;
}

interface PairingSession {
  pairingId: string;
  pairingToken: string;
  userId: string;
  origin: string;
  expiresAt: number;
  revoked: boolean;
}

interface VerifiedJwt {
  userId: string;
  email: string;
  cachedUntil: number;
}

export interface ProviderVerificationResult {
  ok: boolean;
  provider: 'chatgpt' | 'antigravity';
  connected: boolean;
  manuallyDisconnected?: boolean;
  status: string;
  version: string;
  error: string;
  technicalDetails?: string;
  checks: Record<string, boolean | string>;
}

export interface LocalBridgeOptions {
  port?: number;
  supabaseUrl?: string;
  publishableKey?: string;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
  workspaceGuard?: WorkspaceGuardOptions;
  allowedRoots?: readonly string[];
  storeDir?: string;
  env?: Record<string, string | undefined>;
  logger?: StderrLogger;
  engineAdapters?: EngineAdapters;
  autoOrchestrateDelayMs?: number;
  maxParallelWorkers?: number;
  cliMaxTurnTimeoutMs?: number | null;
  verifyProviderOverride?: (
    provider: 'chatgpt' | 'antigravity',
    userId: string
  ) => Promise<ProviderVerificationResult>;
}

export interface ManagedWorkerProcess {
  id: string;
  pid?: number;
  kill: (signal?: NodeJS.Signals) => boolean | void;
}

interface ScheduledProjectJob {
  userId: string;
  projectId: string;
  accessToken: string;
  workspacePath: string;
  state: 'scheduled' | 'running' | 'idle' | 'paused' | 'completed';
  timer: NodeJS.Timeout | null;
  watchdogTimer: NodeJS.Timeout | null;
  nextScheduledAt: string | null;
  inFlightPromise: Promise<OrchestrationCycleResult> | null;
  lastResult: OrchestrationCycleResult | null;
  lastDeliveryReport: FinalDeliveryReportSummary | null;
}

export class LocalBridgeServer {
  private readonly requestedPort: number;
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;
  private readonly allowedOrigins: ReadonlySet<string> | null;
  private readonly workspaceGuard: WorkspaceGuardOptions;
  private readonly env: Record<string, string | undefined>;
  private readonly logger: StderrLogger;
  private readonly orchestrator: EngineOrchestrator;
  private readonly engineAdapters?: EngineAdapters;
  private readonly autoOrchestrateDelayMs: number;
  private readonly verifyProviderOverride?: LocalBridgeOptions['verifyProviderOverride'];

  private server: http.Server | null = null;
  private boundPort = 0;

  private readonly challenges = new Map<string, PairingChallenge>();
  private readonly pairingSessions = new Map<string, PairingSession>();
  private readonly seenNonces = new Map<string, number>();
  private readonly jwtCache = new Map<string, VerifiedJwt>();
  private readonly activeProcesses = new Map<string, Set<ManagedWorkerProcess>>();
  private readonly liveProgress = new Map<string, WorkerProgressEvent & { updatedAt: string }>();
  private readonly scheduledJobs = new Map<string, ScheduledProjectJob>();
  private readonly activeConnectionAbort = new Map<string, ConnectionCheckOutcome>();
  private readonly liveProviderCache = new Map<string, { checkedAtMs: number; result: ProviderVerificationResult }>();
  private readonly lastCloudSyncAtByProject = new Map<string, string>();
  private readonly cloudSyncPendingByProject = new Map<string, boolean>();

  public constructor(options: LocalBridgeOptions = {}) {
    this.requestedPort = options.port ?? DEFAULT_BRIDGE_PORT;
    this.supabaseUrl = (options.supabaseUrl ?? DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
    this.publishableKey = options.publishableKey ?? DEFAULT_SUPABASE_PUBLISHABLE_KEY;
    if (/service_role/i.test(this.publishableKey) || this.publishableKey.startsWith('sb_secret_')) {
      throw new DevBridgeDomainError(
        'FORBIDDEN_KEY_TYPE',
        'LocalBridgeServer must never use a service_role or secret key.'
      );
    }
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.allowedOrigins = options.allowedOrigins ? new Set(options.allowedOrigins) : null;
    this.workspaceGuard =
      options.workspaceGuard ??
      (options.allowedRoots ? { allowedRoots: options.allowedRoots } : {});
    const baseEnv = options.env ?? process.env;
    this.env = options.storeDir
      ? { ...baseEnv, DEVBRIDGE_STORE_DIR: options.storeDir }
      : baseEnv;
    this.logger = options.logger ?? createStderrLogger('devbridge-local-bridge');
    this.engineAdapters = options.engineAdapters;
    this.autoOrchestrateDelayMs = Math.max(20, options.autoOrchestrateDelayMs ?? 250);
    this.verifyProviderOverride = options.verifyProviderOverride;
    this.orchestrator = new EngineOrchestrator({
      supabaseUrl: this.supabaseUrl,
      publishableKey: this.publishableKey,
      fetchFn: this.fetchFn,
      maxParallelWorkers: options.maxParallelWorkers,
      cliMaxTurnTimeoutMs: options.cliMaxTurnTimeoutMs,
      env: this.env
    });
  }

  public getAddress(): { host: string; port: number; url: string } {
    return {
      host: DEFAULT_BRIDGE_HOST,
      port: this.boundPort,
      url: `http://${DEFAULT_BRIDGE_HOST}:${this.boundPort}`
    };
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server) {
      return this.getAddress();
    }
    this.cleanupDeadInflightMarkersOnStartup();
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.requestedPort, DEFAULT_BRIDGE_HOST, () => {
        const addr = this.server!.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
        resolve();
      });
    });
    this.logger.info('local_bridge_started', {
      host: DEFAULT_BRIDGE_HOST,
      port: this.boundPort
    });
    return this.getAddress();
  }

  private cleanupDeadInflightMarkersOnStartup(): void {
    const paths = getCommStorePaths(this.env);
    if (!fs.existsSync(paths.commDir)) return;
    let cleaned = 0;
    for (const entry of fs.readdirSync(paths.commDir)) {
      if (!entry.startsWith('inflight.') || !entry.endsWith('.json')) continue;
      const full = path.join(paths.commDir, entry);
      try {
        const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as { pid?: number };
        if (typeof raw.pid === 'number' && raw.pid > 0) {
          let alive = true;
          try {
            process.kill(raw.pid, 0);
          } catch {
            alive = false;
          }
          if (!alive) {
            fs.rmSync(full, { force: true });
            cleaned += 1;
          }
        }
      } catch {
        // leave unparseable marker alone for explicit recovery
      }
    }
    if (cleaned > 0) {
      this.logger.info('bridge_startup_cleaned_dead_markers', { cleaned });
    }
  }

  public registerActiveProcess(
    userId: string,
    projectId: string,
    proc: ManagedWorkerProcess
  ): () => void {
    const key = `${userId}:${projectId}`;
    let set = this.activeProcesses.get(key);
    if (!set) {
      set = new Set();
      this.activeProcesses.set(key, set);
    }
    set.add(proc);

    const marker = this.getInflightMarkerPath(userId, projectId);
    writeJsonAtomicWithBackup(marker.primary, marker.backup, {
      userId,
      projectId,
      processId: proc.id,
      pid: proc.pid ?? null,
      startedAt: new Date().toISOString()
    });

    return () => {
      set?.delete(proc);
      if (set && set.size === 0) {
        this.activeProcesses.delete(key);
        this.clearInflightMarker(userId, projectId);
      }
    };
  }

  public terminateProjectProcesses(userId: string, projectId: string): number {
    const key = `${userId}:${projectId}`;
    const set = this.activeProcesses.get(key);
    let killed = 0;
    if (set) {
      for (const proc of set) {
        try {
          if (typeof proc.pid === 'number' && proc.pid > 0) {
            if (process.platform === 'win32') {
              try {
                execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
                  stdio: 'ignore'
                });
              } catch {
                // process tree may have already exited
              }
            } else {
              try {
                process.kill(-proc.pid, 'SIGTERM');
              } catch {
                // fallback to direct kill
              }
            }
          }
          proc.kill('SIGTERM');
          killed += 1;
        } catch {
          // ignore already-exited process
        }
      }
      set.clear();
      this.activeProcesses.delete(key);
    }
    this.clearInflightMarker(userId, projectId);
    return killed;
  }

  private getInflightMarkerPath(userId: string, projectId: string): { primary: string; backup: string } {
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safePid = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `inflight.${safePid}.${safeUid}.json`),
      backup: path.join(paths.backupDir, `inflight.${safePid}.${safeUid}.bak.json`)
    };
  }

  private clearInflightMarker(userId: string, projectId: string): void {
    const marker = this.getInflightMarkerPath(userId, projectId);
    for (const f of [marker.primary, marker.backup]) {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { force: true });
      }
    }
  }

  private cancelProjectScheduler(
    userId: string,
    projectId: string,
    nextState: ScheduledProjectJob['state'] = 'paused'
  ): void {
    const key = `${userId}:${projectId}`;
    const job = this.scheduledJobs.get(key);
    if (!job) return;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    if (job.watchdogTimer) {
      clearInterval(job.watchdogTimer);
      job.watchdogTimer = null;
    }
    job.nextScheduledAt = null;
    job.state = nextState;
    job.accessToken = '';
  }

  private scheduleProjectOrchestration(params: {
    userId: string;
    projectId: string;
    accessToken: string;
    workspacePath: string;
    delayMs?: number;
  }): void {
    if (!this.engineAdapters || !this.server) return;
    const key = `${params.userId}:${params.projectId}`;
    let job = this.scheduledJobs.get(key);
    if (!job) {
      job = {
        userId: params.userId,
        projectId: params.projectId,
        accessToken: params.accessToken,
        workspacePath: params.workspacePath,
        state: 'scheduled',
        timer: null,
        watchdogTimer: null,
        nextScheduledAt: null,
        inFlightPromise: null,
        lastResult: null,
        lastDeliveryReport: null
      };
      this.scheduledJobs.set(key, job);
    }
    job.accessToken = params.accessToken;
    job.workspacePath = params.workspacePath;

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
      job!.timer = null;
      job!.nextScheduledAt = null;
      void this.executeScheduledCycle(job!).catch(() => {});
    }, delay);
    job.timer.unref?.();
  }

  private async pauseDatabaseProjectOnSchedulerFailure(
    userId: string,
    projectId: string,
    accessToken: string,
    reason: string
  ): Promise<boolean> {
    if (!accessToken) return false;
    const key = `${userId}:${projectId}`;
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
    this.appendProjectLog(userId, projectId, {
      eventType: cloudSynced ? 'SCHEDULER_FAILURE_PAUSED' : 'SCHEDULER_PAUSE_CLOUD_PENDING',
      summary: reason.slice(0, 500),
      metadata: { reason: reason.slice(0, 500), cloudSynced }
    });
    return cloudSynced;
  }

  private async executeScheduledCycle(job: ScheduledProjectJob): Promise<OrchestrationCycleResult> {
    if (!this.engineAdapters) {
      throw new DevBridgeDomainError(
        'ENGINE_ADAPTERS_NOT_CONFIGURED',
        'No AI execution adapters configured on local bridge.'
      );
    }
    const key = `${job.userId}:${job.projectId}`;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
      job.nextScheduledAt = null;
    }
    if (job.inFlightPromise) {
      return job.inFlightPromise;
    }

    let canonicalWorkspace: string;
    try {
      canonicalWorkspace = validateAndAuthorizeWorkspacePath(job.workspacePath, this.workspaceGuard);
    } catch (wsErr) {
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

    job.inFlightPromise = null;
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
      this.terminateProjectProcesses(job.userId, job.projectId);
      if (job.accessToken) {
        void this.pauseDatabaseProjectOnSchedulerFailure(job.userId, job.projectId, job.accessToken, reason).catch(() => {});
      }
      this.cancelProjectScheduler(job.userId, job.projectId, 'paused');
    };

    const getEffectiveConfirmedExpiryMs = (): number | null => {
      if (lastConfirmedHeartbeatExpiresAtMs !== null && lastConfirmedProjectExpiresAtMs !== null) {
        return Math.min(lastConfirmedHeartbeatExpiresAtMs, lastConfirmedProjectExpiresAtMs);
      }
      return lastConfirmedHeartbeatExpiresAtMs ?? lastConfirmedProjectExpiresAtMs;
    };

    job.watchdogTimer = setInterval(() => {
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
      if (this.hasManualDisconnect(job.userId)) {
        budgetAborted = true;
        void (async () => {
          const readiness = await this.checkExecutionReadiness(job.userId);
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
      const shouldProbeHealth = Boolean(this.verifyProviderOverride) || nowMs - lastLiveHealthCheckMs >= 10_000;
      if (shouldProbeHealth) {
        lastLiveHealthCheckMs = nowMs;
        void this.checkExecutionReadiness(job.userId)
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
            this.cancelProjectScheduler(job.userId, job.projectId, p.status === 'COMPLETED' ? 'completed' : 'paused');
            this.terminateProjectProcesses(job.userId, job.projectId);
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
          if (remainingMs !== null) {
            lastConfirmedProjectExpiresAtMs = readNowMs + remainingMs;
          } else {
            lastConfirmedProjectExpiresAtMs = null;
          }
          if (isHeartbeatLeaseExpired(p, readNowMs)) {
            budgetAborted = true;
            this.terminateProjectProcesses(job.userId, job.projectId);
            await this.fetchFn(
              `${this.supabaseUrl}/rest/v1/rpc/reconcile_project_clock`,
              {
                method: 'POST',
                headers: {
                  apikey: this.publishableKey,
                  Authorization: `Bearer ${job.accessToken}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify({ p_project_id: job.projectId })
              }
            ).catch(() => {});
            await this.pauseDatabaseProjectOnSchedulerFailure(
              job.userId,
              job.projectId,
              job.accessToken,
              'Server heartbeat lease expired while disconnected.'
            );
            this.cancelProjectScheduler(job.userId, job.projectId, 'paused');
            return;
          }
          if (isProjectBudgetExceeded(p, readNowMs)) {
            budgetAborted = true;
            this.terminateProjectProcesses(job.userId, job.projectId);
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
            this.cancelProjectScheduler(job.userId, job.projectId, 'paused');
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
              this.terminateProjectProcesses(job.userId, job.projectId);
              this.cancelProjectScheduler(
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
        const result = await this.orchestrator.runProjectCycle({
          userId: job.userId,
          accessToken: job.accessToken,
          projectId: job.projectId,
          workspacePath: canonicalWorkspace,
          workspaceApproved: true,
          adapters: this.engineAdapters!,
          onProcessSpawned: (proc) => this.registerActiveProcess(job.userId, job.projectId, proc),
          assertConnectionsReady: async () => {
            const r = await this.checkExecutionReadiness(job.userId, { maxLiveCacheMs: 12_000 });
            return {
              ok: r.ok,
              code: r.ok ? undefined : 'PROVIDER_NOT_READY',
              message: r.message,
              missingProviders: r.missingProviders,
              authExpiredProviders: r.authExpiredProviders,
              technicalDetails: r.technicalDetails
            };
          },
          isConnectionAborted: () => this.activeConnectionAbort.has(key) || this.hasManualDisconnect(job.userId),
          connectionAbortMessage: () => this.activeConnectionAbort.get(key) ?? null,
          onProgress: (ev) => {
            this.liveProgress.set(key, {
              ...ev,
              updatedAt: new Date().toISOString()
            });
          }
        });
        job.lastResult = result;
        if (result.deliveryReport) {
          job.lastDeliveryReport = result.deliveryReport;
        }
        this.liveProgress.set(key, {
          projectId: job.projectId,
          phase: result.completedProject
            ? 'completed'
            : result.hasMoreRunnableWork
              ? 'running'
              : result.pausedReason
                ? 'paused'
                : result.idle
                  ? 'idle'
                  : 'paused',
          message: result.completedProject
            ? `Completed (${result.deliveryReport?.completedTasks ?? 0} tasks verified).`
            : result.hasMoreRunnableWork
              ? `Scheduling next automatic cycle (${result.pausedReason || 'continuing'})...`
              : result.pausedReason
                ? `Paused safely (${result.pausedReason}). Preserved workspace files and progress.`
                : result.idle
                  ? 'Bridge idle (0 AI calls, 0 tokens).'
                  : `Cycle finished: aiCalls=${result.aiCalls}, tokens=${result.tokensUsedThisCycle ?? 0}, completed=${result.completedProject}.`,
          updatedAt: new Date().toISOString()
        });
        this.appendProjectLog(job.userId, job.projectId, {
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
        } else if (result.pausedReason && blockingStopReasons.has(result.pausedReason)) {
          job.state = 'paused';
          job.accessToken = '';
        } else if (result.hasMoreRunnableWork && job.accessToken && this.server && !this.hasManualDisconnect(job.userId)) {
          // Schedule continuation cycle automatically even if extension UI closed
          job.inFlightPromise = null;
          this.scheduleProjectOrchestration({
            userId: job.userId,
            projectId: job.projectId,
            accessToken: job.accessToken,
            workspacePath: canonicalWorkspace,
            delayMs: 50
          });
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
      }
    })();

    job.inFlightPromise = runPromise;
    return runPromise;
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    for (const key of Array.from(this.scheduledJobs.keys())) {
      const [uid, pid] = key.split(':');
      if (uid && pid) {
        this.cancelProjectScheduler(uid, pid, 'paused');
      }
    }
    this.scheduledJobs.clear();
    for (const key of Array.from(this.activeProcesses.keys())) {
      const [uid, pid] = key.split(':');
      if (uid && pid) {
        this.terminateProjectProcesses(uid, pid);
      }
    }
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    this.challenges.clear();
    this.pairingSessions.clear();
    this.seenNonces.clear();
    this.jwtCache.clear();
    this.logger.info('local_bridge_stopped', {});
  }

  private isAllowedOrigin(originHeader: string | undefined): boolean {
    if (!originHeader) return false;
    if (this.allowedOrigins && this.allowedOrigins.has(originHeader)) {
      return true;
    }
    return EXTENSION_ORIGIN_RE.test(originHeader);
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader) return false;
    return (
      hostHeader === `${DEFAULT_BRIDGE_HOST}:${this.boundPort}` ||
      hostHeader === `localhost:${this.boundPort}`
    );
  }

  private writeJson(
    res: http.ServerResponse,
    status: number,
    payload: Record<string, unknown>,
    origin?: string
  ): void {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Origin'
    };
    if (origin && this.isAllowedOrigin(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] =
        'Authorization, Content-Type, X-DevBridge-Pairing, X-DevBridge-Nonce, X-DevBridge-Timestamp';
    }
    res.writeHead(status, headers);
    res.end(JSON.stringify(payload));
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        throw new DevBridgeDomainError('PAYLOAD_TOO_LARGE', 'Request body exceeds 64KB limit.');
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DevBridgeDomainError('INVALID_JSON', 'JSON object body required.');
    }
    return parsed as Record<string, unknown>;
  }

  private async verifySupabaseJwt(authHeader: string | undefined): Promise<VerifiedJwt> {
    const raw = String(authHeader ?? '').trim();
    if (!raw.toLowerCase().startsWith('bearer ')) {
      throw new DevBridgeDomainError('UNAUTHORIZED', 'Bearer access token is required.');
    }
    const token = raw.slice(7).trim();
    if (!token || token.length > 8192) {
      throw new DevBridgeDomainError('UNAUTHORIZED', 'Invalid Bearer token.');
    }

    const now = Date.now();
    const cached = this.jwtCache.get(token);
    if (cached && cached.cachedUntil > now) {
      return cached;
    }

    const res = await this.fetchFn(`${this.supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      headers: {
        apikey: this.publishableKey,
        Authorization: `Bearer ${token}`
      }
    });
    if (!res.ok) {
      this.jwtCache.delete(token);
      throw new DevBridgeDomainError('INVALID_JWT', 'Supabase JWT verification failed.');
    }
    const user = (await res.json()) as { id?: string; email?: string };
    if (!user || typeof user.id !== 'string' || !user.id) {
      throw new DevBridgeDomainError('INVALID_JWT', 'Verified JWT did not return user id.');
    }
    const verified: VerifiedJwt = {
      userId: user.id,
      email: typeof user.email === 'string' ? user.email : '',
      cachedUntil: now + JWT_CACHE_TTL_MS
    };
    this.jwtCache.set(token, verified);
    return verified;
  }

  private verifyReplayAndPairing(
    req: http.IncomingMessage,
    verified: VerifiedJwt,
    origin: string
  ): PairingSession {
    const pairingToken = String(req.headers['x-devbridge-pairing'] ?? '').trim();
    const nonce = String(req.headers['x-devbridge-nonce'] ?? '').trim();
    const tsRaw = String(req.headers['x-devbridge-timestamp'] ?? '').trim();

    if (!pairingToken || !nonce || !tsRaw) {
      throw new DevBridgeDomainError(
        'PAIRING_HEADERS_REQUIRED',
        'Missing pairing token, nonce, or timestamp headers.'
      );
    }

    const ts = Number(tsRaw);
    const now = Date.now();
    if (!Number.isFinite(ts) || Math.abs(now - ts) > REPLAY_WINDOW_MS) {
      throw new DevBridgeDomainError('STALE_TIMESTAMP', 'Request timestamp outside replay window.');
    }

    for (const [k, exp] of this.seenNonces.entries()) {
      if (exp <= now) this.seenNonces.delete(k);
    }
    const nonceKey = `${pairingToken}:${nonce}`;
    if (this.seenNonces.has(nonceKey)) {
      throw new DevBridgeDomainError('REPLAY_DETECTED', 'Request nonce has already been used.');
    }
    if (this.seenNonces.size > 10_000) {
      this.seenNonces.clear();
    }
    this.seenNonces.set(nonceKey, now + REPLAY_WINDOW_MS);

    const session = this.pairingSessions.get(pairingToken);
    if (!session || session.revoked || session.expiresAt <= now) {
      throw new DevBridgeDomainError('PAIRING_INVALID_OR_REVOKED', 'Pairing session is invalid or revoked.');
    }
    if (session.userId !== verified.userId) {
      throw new DevBridgeDomainError('ACCOUNT_MISMATCH', 'Pairing session belongs to a different account.');
    }
    if (session.origin !== origin) {
      throw new DevBridgeDomainError('ORIGIN_MISMATCH', 'Pairing session bound to another origin.');
    }
    return session;
  }

  private getWorkspaceStorePaths(userId: string): { primary: string; backup: string } {
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `paired-workspaces.${safeUid}.json`),
      backup: path.join(paths.backupDir, `paired-workspaces.${safeUid}.bak.json`)
    };
  }

  private readUserWorkspaces(userId: string): Record<
    string,
    { projectId: string; workspacePath: string; authorizedAt: string }
  > {
    const { primary, backup } = this.getWorkspaceStorePaths(userId);
    const res = readJsonWithRecovery(primary, backup, pairedWorkspacesSchema);
    if ((res.status === 'found' || res.status === 'recovered') && res.data.userId === userId) {
      return res.data.workspaces;
    }
    return {};
  }

  private getLogFilePath(userId: string, projectId: string): string {
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safePid = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paths = getCommStorePaths(this.env);
    const logsDir = path.join(paths.commDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    return path.join(logsDir, `project-${safePid}.${safeUid}.ndjson`);
  }

  private appendProjectLog(
    userId: string,
    projectId: string,
    entry: { eventType: string; summary: string; metadata?: Record<string, unknown> }
  ): void {
    const file = this.getLogFilePath(userId, projectId);
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      userId,
      projectId,
      eventType: entry.eventType,
      summary: entry.summary,
      metadata: entry.metadata ?? {}
    });
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  }

  private readProjectLogs(userId: string, projectId: string): Record<string, unknown>[] {
    const file = this.getLogFilePath(userId, projectId);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const out: Record<string, unknown>[] = [];
    for (const line of lines.slice(-200)) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.userId === userId && parsed.projectId === projectId) {
          out.push(parsed);
        }
      } catch {
        // skip malformed line
      }
    }
    return out;
  }

  private writeUserWorkspace(userId: string, projectId: string, workspacePath: string): void {
    const { primary, backup } = this.getWorkspaceStorePaths(userId);
    const current = this.readUserWorkspaces(userId);
    current[projectId] = {
      projectId,
      workspacePath,
      authorizedAt: new Date().toISOString()
    };
    writeJsonAtomicWithBackup(primary, backup, { userId, workspaces: current });
  }

  private async pingMcpRoleServer(
    serverEntry: string
  ): Promise<{ reachable: boolean; version: string; error: string }> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: { ...this.env } as Record<string, string>,
      stderr: 'pipe'
    });
    const client = new Client({ name: 'devbridge-bridge-verify', version: SERVICE_VERSION }, { capabilities: {} });
    try {
      await client.connect(transport);
      const pingRes = (await client.callTool({
        name: 'devbridge_ping',
        arguments: { note: 'bridge-verify' }
      })) as { isError?: boolean; structuredContent?: { server_version?: string } };
      return {
        reachable: !pingRes.isError,
        version: pingRes.structuredContent?.server_version ?? SERVICE_VERSION,
        error: ''
      };
    } catch (err) {
      return {
        reachable: false,
        version: SERVICE_VERSION,
        error: err instanceof Error ? err.message : String(err)
      };
    } finally {
      await client.close().catch(() => {});
    }
  }

  private getConnectionPrefsStorePaths(userId: string): { primary: string; backup: string } {
    const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const paths = getCommStorePaths(this.env);
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    return {
      primary: path.join(paths.commDir, `connection-prefs.${safeUid}.json`),
      backup: path.join(paths.backupDir, `connection-prefs.${safeUid}.bak.json`)
    };
  }

  private readUserConnectionPrefs(userId: string): UserConnectionPreferences {
    const { primary, backup } = this.getConnectionPrefsStorePaths(userId);
    const res = readJsonWithRecovery(primary, backup, connectionPrefsSchema);
    if ((res.status === 'found' || res.status === 'recovered') && res.data.userId === userId) {
      return res.data;
    }
    const now = new Date().toISOString();
    return {
      userId,
      chatgpt: { manuallyDisconnected: false, updatedAt: now },
      antigravity: { manuallyDisconnected: false, updatedAt: now }
    };
  }

  private setProviderManualDisconnect(
    userId: string,
    provider: 'chatgpt' | 'antigravity',
    manuallyDisconnected: boolean
  ): UserConnectionPreferences {
    const { primary, backup } = this.getConnectionPrefsStorePaths(userId);
    const cur = this.readUserConnectionPrefs(userId);
    cur[provider] = { manuallyDisconnected, updatedAt: new Date().toISOString() };
    writeJsonAtomicWithBackup(primary, backup, cur);
    this.liveProviderCache.delete(`${userId}:${provider}`);
    return cur;
  }

  private hasManualDisconnect(userId: string): boolean {
    const prefs = this.readUserConnectionPrefs(userId);
    return Boolean(prefs.chatgpt.manuallyDisconnected || prefs.antigravity.manuallyDisconnected);
  }

  private async abortRunningProjectForConnectionLoss(
    userId: string,
    projectId: string,
    accessToken: string,
    outcome: ConnectionCheckOutcome
  ): Promise<boolean> {
    const key = `${userId}:${projectId}`;
    this.activeConnectionAbort.set(key, outcome);
    this.liveProgress.set(key, {
      projectId,
      phase: 'paused',
      message: outcome.message,
      updatedAt: new Date().toISOString()
    });
    this.cancelProjectScheduler(userId, projectId, 'paused');
    this.terminateProjectProcesses(userId, projectId);
    if (!accessToken) {
      return false;
    }
    const pausedOk = await this.pauseDatabaseProjectOnSchedulerFailure(userId, projectId, accessToken, outcome.message);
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

  private async pauseUserRunningProjectsOnDisconnect(
    userId: string,
    provider: 'chatgpt' | 'antigravity',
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
    const readiness = await this.checkExecutionReadiness(userId);
    const outcome: ConnectionCheckOutcome = {
      ok: false,
      code: 'PROVIDER_NOT_READY',
      message: readiness.message,
      missingProviders: readiness.missingProviders,
      authExpiredProviders: readiness.authExpiredProviders,
      technicalDetails: readiness.technicalDetails
    };
    const rawAccessToken = bearer.toLowerCase().startsWith('bearer ') ? bearer.slice(7).trim() : '';

    // 1) Immediately stop active scheduled jobs & worker processes for this user
    for (const [key, job] of this.scheduledJobs.entries()) {
      if (job.userId !== userId) continue;
      if (job.state === 'running' || job.state === 'scheduled' || this.activeProcesses.has(key)) {
        const tok = job.accessToken || rawAccessToken;
        const ok = await this.abortRunningProjectForConnectionLoss(userId, job.projectId, tok, outcome);
        if (ok) {
          if (!pausedIds.includes(job.projectId)) pausedIds.push(job.projectId);
        } else {
          if (!failedIds.includes(job.projectId)) failedIds.push(job.projectId);
        }
      }
    }

    // 2) Also check any active processes whose scheduledJob might not exist yet
    for (const key of Array.from(this.activeProcesses.keys())) {
      if (!key.startsWith(`${userId}:`)) continue;
      const pid = key.slice(userId.length + 1);
      if (pausedIds.includes(pid) || failedIds.includes(pid)) continue;
      const ok = await this.abortRunningProjectForConnectionLoss(userId, pid, rawAccessToken, outcome);
      if (ok) pausedIds.push(pid);
      else failedIds.push(pid);
    }

    // 3) Check Supabase for any other RUNNING projects owned by this user and pause them cleanly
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
            } else {
              if (!failedIds.includes(pid)) failedIds.push(pid);
            }
          }
        }
      }
    } else if (this.scheduledJobs.size > 0 || this.activeProcesses.size > 0) {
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

  public async checkExecutionReadiness(
    userId: string,
    options: { maxLiveCacheMs?: number } = {}
  ): Promise<{
    ok: boolean;
    missingProviders: Array<'chatgpt' | 'antigravity'>;
    manuallyDisconnectedProviders: Array<'chatgpt' | 'antigravity'>;
    authExpiredProviders: Array<'chatgpt' | 'antigravity'>;
    message: string;
    technicalDetails: string;
    checks: {
      chatgpt: ProviderVerificationResult;
      antigravity: ProviderVerificationResult;
    };
  }> {
    const [chatgpt, antigravity] = await Promise.all([
      this.verifyProviderRespectingPreference('chatgpt', userId, {
        explicitConnect: false,
        maxLiveCacheMs: options.maxLiveCacheMs
      }),
      this.verifyProviderRespectingPreference('antigravity', userId, {
        explicitConnect: false,
        maxLiveCacheMs: options.maxLiveCacheMs
      })
    ]);
    const missingProviders: Array<'chatgpt' | 'antigravity'> = [];
    const manuallyDisconnectedProviders: Array<'chatgpt' | 'antigravity'> = [];
    const authExpiredProviders: Array<'chatgpt' | 'antigravity'> = [];
    const techParts: string[] = [];

    const classifyProvider = (key: 'chatgpt' | 'antigravity', res: ProviderVerificationResult) => {
      if (res.ok && res.connected && !res.manuallyDisconnected) return;
      missingProviders.push(key);
      if (res.manuallyDisconnected) {
        manuallyDisconnectedProviders.push(key);
      }
      const statusLower = String(res.status ?? '').toLowerCase();
      const errLower = String(res.error ?? '').toLowerCase();
      if (
        !res.manuallyDisconnected &&
        (statusLower.includes('auth') ||
          errLower.includes('logged in') ||
          errLower.includes('authenticated') ||
          errLower.includes('expired') ||
          errLower.includes('codex login'))
      ) {
        authExpiredProviders.push(key);
      }
      const rawTech = res.technicalDetails || res.error || res.status || 'Disconnected';
      techParts.push(`${key === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'}: ${rawTech}`);
    };

    classifyProvider('chatgpt', chatgpt);
    classifyProvider('antigravity', antigravity);

    let message = 'Both ChatGPT and Google Antigravity are connected and ready.';
    const cgDown = missingProviders.includes('chatgpt');
    const agDown = missingProviders.includes('antigravity');
    const cgAuth = authExpiredProviders.includes('chatgpt');
    const agAuth = authExpiredProviders.includes('antigravity');

    if (cgAuth && agAuth) {
      message = 'ChatGPT and Google Antigravity authentication has expired. Please sign in again and reconnect to continue.';
    } else if (cgAuth && agDown) {
      message = 'ChatGPT authentication has expired and Google Antigravity is disconnected. Please sign in again and reconnect to continue.';
    } else if (agAuth && cgDown) {
      message = 'Google Antigravity authentication has expired and ChatGPT is disconnected. Please sign in again and reconnect to continue.';
    } else if (cgAuth) {
      message = 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.';
    } else if (agAuth) {
      message = 'Google Antigravity authentication has expired. Please sign in again and reconnect to continue.';
    } else if (cgDown && agDown) {
      message = 'Both AI applications are disconnected. Please reconnect them to continue.';
    } else if (cgDown) {
      message = 'ChatGPT is disconnected. Please reconnect to continue your project.';
    } else if (agDown) {
      message = 'Google Antigravity is disconnected. Please reconnect to continue your project.';
    }

    return {
      ok: missingProviders.length === 0,
      missingProviders,
      manuallyDisconnectedProviders,
      authExpiredProviders,
      message,
      technicalDetails: techParts.join(' | '),
      checks: { chatgpt, antigravity }
    };
  }

  public async verifyProviderRespectingPreference(
    provider: 'chatgpt' | 'antigravity',
    userId: string,
    options: { explicitConnect?: boolean; maxLiveCacheMs?: number } = {}
  ): Promise<ProviderVerificationResult> {
    if (options.explicitConnect === true) {
      this.setProviderManualDisconnect(userId, provider, false);
    }
    const prefs = this.readUserConnectionPrefs(userId);
    if (prefs[provider].manuallyDisconnected && options.explicitConnect !== true) {
      const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
      return {
        ok: false,
        provider,
        connected: false,
        manuallyDisconnected: true,
        status: 'Disconnected',
        version: 'Paused by user',
        error: `${label} is disconnected. Please reconnect to continue your project.`,
        technicalDetails: `User manually disconnected ${label} at ${prefs[provider].updatedAt}. Passive checks will not auto-reconnect it.`,
        checks: {
          bridgeHealthy: true,
          manualConnectionEnabled: false
        }
      };
    }

    const cacheKey = `${userId}:${provider}`;
    if (
      options.explicitConnect !== true &&
      !this.verifyProviderOverride &&
      typeof options.maxLiveCacheMs === 'number' &&
      options.maxLiveCacheMs > 0
    ) {
      const cached = this.liveProviderCache.get(cacheKey);
      if (
        cached &&
        cached.result.ok &&
        cached.result.connected &&
        Date.now() - cached.checkedAtMs <= options.maxLiveCacheMs
      ) {
        return cached.result;
      }
    }

    const res = this.verifyProviderOverride
      ? await this.verifyProviderOverride(provider, userId)
      : await this.verifyProviderLive(provider, userId);

    const statusLower = String(res.status ?? '').toLowerCase();
    const errLower = String(res.error ?? '').toLowerCase();
    const isAuthIssue =
      !res.connected &&
      (statusLower.includes('auth') ||
        errLower.includes('logged in') ||
        errLower.includes('authenticated') ||
        errLower.includes('expired') ||
        errLower.includes('codex login'));

    const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
    const rawDetail = res.technicalDetails || res.error || '';
    const friendlyError =
      res.ok && res.connected
        ? ''
        : isAuthIssue
          ? provider === 'chatgpt'
            ? 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.'
            : 'Google Antigravity authentication has expired. Please sign in again and reconnect to continue.'
          : `${label} is disconnected. Please reconnect to continue your project.`;

    const formatted: ProviderVerificationResult = {
      ...res,
      manuallyDisconnected: false,
      error: friendlyError,
      technicalDetails: rawDetail,
      checks: {
        ...(res.checks ?? {}),
        manualConnectionEnabled: true
      }
    };
    if (formatted.ok && formatted.connected && !this.verifyProviderOverride) {
      this.liveProviderCache.set(cacheKey, { checkedAtMs: Date.now(), result: formatted });
    } else {
      this.liveProviderCache.delete(cacheKey);
    }
    return formatted;
  }

  private async verifyProviderLive(
    provider: 'chatgpt' | 'antigravity',
    userId: string
  ): Promise<ProviderVerificationResult> {
    if (provider === 'chatgpt') {
      let codexExe = '';
      let codexInstalled = false;
      let codexSource = 'missing';
      let codexVersion = 'Not found';
      let codexAuthenticated = false;
      let authDetail = 'Not logged in';
      let authReason = 'UNAUTHENTICATED_TEXT';

      try {
        const lookup = tryResolveCodexExecutable({ env: this.env });
        codexExe = lookup.path ?? '';
        codexSource = lookup.source;
        codexInstalled = Boolean(lookup.found && codexExe && fs.existsSync(codexExe));
      } catch {
        codexInstalled = false;
      }

      const spawnCli = (exe: string, args: string[]) => {
        if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
          return spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', exe, ...args], {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true
          });
        }
        return spawnSync(exe, args, {
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true
        });
      };

      if (codexInstalled) {
        const verRes = spawnCli(codexExe, ['--version']);
        codexVersion =
          verRes.status === 0 && (verRes.stdout ?? '').trim()
            ? String(verRes.stdout).trim()
            : 'Installed (version check failed)';

        const loginRes = spawnCli(codexExe, ['login', 'status']);
        const loginEval = evaluateCodexLoginStatus(loginRes.status, loginRes.stdout, loginRes.stderr);
        codexAuthenticated = loginEval.authenticated;
        authDetail = loginEval.detail;
        authReason = loginEval.reason;
      }

      const codexConfigPath = path.join(os.homedir(), '.codex', 'config.toml');
      const configHasMcp =
        fs.existsSync(codexConfigPath) &&
        /\[mcp_servers\.devbridge_chatgpt\]/.test(fs.readFileSync(codexConfigPath, 'utf8'));
      const chatgptBundlePath = path.join(
        PHASE2_PROJECT_ROOT,
        'plugins',
        'chatgpt',
        'server',
        'devbridge-chatgpt.mjs'
      );
      const legacyChatgptBundlePath = path.join(
        PHASE2_PROJECT_ROOT,
        'plugins',
        'chatgpt-automation',
        'server',
        'devbridge-chatgpt.mjs'
      );
      const chatgptDistEntry = path.join(PHASE2_DIST_ROOT, 'mcp', 'chatgpt-server.js');
      const hasServerBundle =
        fs.existsSync(chatgptBundlePath) || fs.existsSync(legacyChatgptBundlePath) || fs.existsSync(chatgptDistEntry);
      const mcpInstalled = configHasMcp && hasServerBundle;
      let mcpReachable = false;
      let pingError = '';
      if (mcpInstalled && fs.existsSync(chatgptDistEntry)) {
        const ping = await this.pingMcpRoleServer(chatgptDistEntry);
        mcpReachable = ping.reachable;
        pingError = ping.error;
      } else {
        mcpReachable = mcpInstalled;
      }

      const connected = codexInstalled && codexAuthenticated && mcpInstalled && mcpReachable;
      const error = !codexInstalled
        ? 'Codex CLI (codex.exe) was not found. Install OpenAI Codex or set CODEX_CLI_PATH.'
        : !codexAuthenticated
          ? `Codex CLI is not authenticated (${authDetail}). Run: codex login`
          : !mcpInstalled
            ? 'devbridge_chatgpt MCP v0.2.2 is missing from ~/.codex/config.toml or plugin build.'
            : !mcpReachable
              ? `ChatGPT MCP v${SERVICE_VERSION} ping failed: ${pingError || 'no response'}`
              : '';

      return {
        ok: connected,
        provider: 'chatgpt',
        connected,
        status: connected ? 'Connected' : !codexAuthenticated && codexInstalled ? 'Auth Required' : 'Disconnected',
        version: `${codexVersion} · MCP v${SERVICE_VERSION}`,
        error,
        checks: {
          bridgeHealthy: true,
          codexInstalled,
          codexSource,
          codexAuthenticated,
          authReason,
          mcpInstalled,
          mcpReachable
        }
      };
    }

    // Antigravity verification: distinguish IDE/CLI installation, MCP availability, and auth state
    const agServerEntry = path.join(PHASE2_DIST_ROOT, 'mcp', 'antigravity-server.js');
    const mcpInstalled = fs.existsSync(agServerEntry);
    let mcpReachable = false;
    let mcpVersion = SERVICE_VERSION;
    let pingError = '';

    if (mcpInstalled) {
      const ping = await this.pingMcpRoleServer(agServerEntry);
      mcpReachable = ping.reachable;
      mcpVersion = ping.version;
      pingError = ping.error;
    }

    const geminiRoot = path.join(os.homedir(), '.gemini');
    const agHomeDir = path.join(geminiRoot, 'antigravity');
    const agyLookup = tryResolveAntigravityExecutable();
    const cliInstalled = Boolean(agyLookup.found && agyLookup.path && fs.existsSync(agyLookup.path));
    const ideDetected = fs.existsSync(agHomeDir);
    const hasNonEmptyFile = (filePath: string) => {
      try {
        return fs.existsSync(filePath) && fs.statSync(filePath).size > 2;
      } catch {
        return false;
      }
    };
    const authArtifactDetected =
      hasNonEmptyFile(path.join(geminiRoot, 'oauth_creds.json')) ||
      hasNonEmptyFile(path.join(agHomeDir, 'auth.json'));
    // Without reading secret tokens or launching a paid AI turn, we only distinguish presence vs missing/unverified.
    const authStatus: 'verified' | 'unverified' | 'missing' = !ideDetected && !cliInstalled
      ? 'missing'
      : authArtifactDetected
        ? 'unverified'
        : 'missing';
    const authorizedWorkspaces = Object.keys(this.readUserWorkspaces(userId)).length;
    const connected = mcpInstalled && mcpReachable && ideDetected && cliInstalled;
    const error = !mcpInstalled
      ? 'Antigravity MCP server build missing (phase2/dist/src/mcp/antigravity-server.js). Run: npm run build'
      : !mcpReachable
        ? `Antigravity MCP v${mcpVersion} ping failed: ${pingError || 'no response'}`
        : !cliInstalled
          ? 'Antigravity CLI (agy) was not found in ~/.gemini/bin or DEVBRIDGE_AGY_PATH.'
          : !ideDetected
            ? 'Google Antigravity IDE directory (~/.gemini/antigravity) was not detected on this device.'
            : '';

    return {
      ok: connected,
      provider: 'antigravity',
      connected,
      status: connected ? 'Connected' : mcpReachable ? 'IDE Not Detected' : 'Disconnected',
      version: `Antigravity MCP v${mcpVersion}`,
      error,
      checks: {
        bridgeHealthy: true,
        mcpInstalled,
        mcpAvailable: mcpInstalled && mcpReachable,
        mcpReachable,
        cliInstalled,
        ideDetected,
        authStatus,
        authVerified: false,
        authorizedWorkspaces: String(authorizedWorkspaces)
      }
    };
  }

  private verifyAuthorizedRecoveryWorkspace(
    userId: string,
    projectId: string,
    project: Record<string, unknown>,
    bodyWorkspacePath: unknown,
    origin: string | undefined,
    res: http.ServerResponse
  ): string | null {
    const authorizedEntry = this.readUserWorkspaces(userId)[projectId];
    if (!authorizedEntry || !String(authorizedEntry.workspacePath ?? '').trim()) {
      this.writeJson(
        res,
        403,
        {
          ok: false,
          code: 'WORKSPACE_NOT_AUTHORIZED',
          message: 'Local workspace folder must be explicitly authorized for this signed-in account and project before recovery.'
        },
        origin
      );
      return null;
    }

    let authorizedCanonical: string;
    try {
      authorizedCanonical = validateAndAuthorizeWorkspacePath(authorizedEntry.workspacePath, this.workspaceGuard);
    } catch (err) {
      const code = err instanceof DevBridgeDomainError ? err.code : 'WORKSPACE_NOT_FOUND';
      const msg = err instanceof Error ? err.message : 'Authorized workspace directory is invalid or missing.';
      this.writeJson(res, 403, { ok: false, code, message: msg }, origin);
      return null;
    }

    const normCmp = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const dbRefs = [project.approved_workspace_ref, project.workspace_path, project.folder_ref]
      .map((r) => String(r ?? '').trim())
      .filter(Boolean);
    for (const ref of dbRefs) {
      let refCanonical: string;
      try {
        refCanonical = validateAndAuthorizeWorkspacePath(ref, this.workspaceGuard);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Project approved workspace reference is invalid or inaccessible.';
        this.writeJson(res, 409, { ok: false, code: 'WORKSPACE_BINDING_MISMATCH', message: msg }, origin);
        return null;
      }
      if (normCmp(refCanonical) !== normCmp(authorizedCanonical)) {
        this.writeJson(
          res,
          409,
          {
            ok: false,
            code: 'WORKSPACE_BINDING_MISMATCH',
            message: 'Paired authorized workspace directory does not match the project approved workspace reference.'
          },
          origin
        );
        return null;
      }
    }

    const bodyWs = String(bodyWorkspacePath ?? '').trim();
    if (bodyWs) {
      let bodyCanonical: string;
      try {
        bodyCanonical = validateAndAuthorizeWorkspacePath(bodyWs, this.workspaceGuard);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Selected workspace folderRef is invalid or inaccessible.';
        this.writeJson(res, 409, { ok: false, code: 'WORKSPACE_BINDING_MISMATCH', message: msg }, origin);
        return null;
      }
      if (normCmp(bodyCanonical) !== normCmp(authorizedCanonical)) {
        this.writeJson(
          res,
          409,
          {
            ok: false,
            code: 'WORKSPACE_BINDING_MISMATCH',
            message: 'Selected folderRef does not match the paired authorized workspace directory.'
          },
          origin
        );
        return null;
      }
    }

    return authorizedCanonical;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = req.headers.host;
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

    if (!this.isAllowedHost(host)) {
      this.writeJson(res, 403, { ok: false, code: 'HOST_FORBIDDEN', message: 'Invalid Host header.' });
      return;
    }

    if (!this.isAllowedOrigin(origin)) {
      this.writeJson(res, 403, {
        ok: false,
        code: 'ORIGIN_FORBIDDEN',
        message: 'Origin is not an authorized extension.'
      });
      return;
    }

    if (req.method === 'OPTIONS') {
      this.writeJson(res, 204, {}, origin);
      return;
    }

    const urlPath = (req.url ?? '/').split('?')[0];

    try {
      if (req.method === 'GET' && urlPath === '/v1/health') {
        this.writeJson(
          res,
          200,
          { ok: true, service: 'devbridge-local-bridge', version: '0.2.2' },
          origin
        );
        return;
      }

      const verified = await this.verifySupabaseJwt(req.headers.authorization);

      if (req.method === 'POST' && urlPath === '/v1/pairing/challenge') {
        const challengeId = crypto.randomUUID();
        const nonce = crypto.randomBytes(32).toString('hex');
        const expiresAt = Date.now() + CHALLENGE_TTL_MS;
        this.challenges.set(challengeId, {
          challengeId,
          nonce,
          userId: verified.userId,
          origin: origin!,
          expiresAt,
          consumed: false
        });
        this.writeJson(res, 200, { ok: true, challengeId, nonce, expiresAt }, origin);
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/pairing/verify') {
        const body = await this.readJsonBody(req);
        const challengeId = String(body.challengeId ?? '');
        const nonce = String(body.nonce ?? '');
        const challenge = this.challenges.get(challengeId);
        if (!challenge) {
          this.writeJson(res, 401, { ok: false, code: 'CHALLENGE_NOT_FOUND' }, origin);
          return;
        }
        if (challenge.consumed) {
          this.writeJson(res, 401, { ok: false, code: 'CHALLENGE_ALREADY_USED' }, origin);
          return;
        }
        challenge.consumed = true;
        this.challenges.delete(challengeId);

        if (challenge.expiresAt <= Date.now()) {
          this.writeJson(res, 401, { ok: false, code: 'CHALLENGE_EXPIRED' }, origin);
          return;
        }
        if (
          challenge.userId !== verified.userId ||
          challenge.origin !== origin ||
          !crypto.timingSafeEqual(Buffer.from(challenge.nonce), Buffer.from(nonce))
        ) {
          this.writeJson(res, 403, { ok: false, code: 'CHALLENGE_MISMATCH' }, origin);
          return;
        }

        const pairingId = crypto.randomUUID();
        const pairingToken = crypto.randomBytes(32).toString('hex');
        const expiresAt = Date.now() + PAIRING_TTL_MS;
        this.pairingSessions.set(pairingToken, {
          pairingId,
          pairingToken,
          userId: verified.userId,
          origin: origin!,
          expiresAt,
          revoked: false
        });
        this.writeJson(res, 200, { ok: true, pairingId, pairingToken, expiresAt }, origin);
        return;
      }

      const pairingSession = this.verifyReplayAndPairing(req, verified, origin!);

      if (req.method === 'POST' && urlPath === '/v1/pairing/revoke') {
        pairingSession.revoked = true;
        this.pairingSessions.delete(pairingSession.pairingToken);
        this.writeJson(res, 200, { ok: true, revoked: true }, origin);
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/status') {
        const workspaces = this.readUserWorkspaces(verified.userId);
        this.writeJson(
          res,
          200,
          {
            ok: true,
            userId: verified.userId,
            pairingId: pairingSession.pairingId,
            authorizedWorkspacesCount: Object.keys(workspaces).length
          },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/workspace/validate') {
        const body = await this.readJsonBody(req);
        if (body.approvedByUser !== true) {
          throw new DevBridgeDomainError(
            'EXPLICIT_APPROVAL_REQUIRED',
            'Explicit user approval (approvedByUser=true) is required.'
          );
        }
        const rawWorkspace = String(body.workspacePath ?? '');
        const createIfMissing = body.createIfMissing === true;
        const result = validateOrCreateWorkspacePath(rawWorkspace, {
          ...this.workspaceGuard,
          createIfMissing
        });
        this.writeJson(
          res,
          200,
          { ok: true, valid: true, canonicalPath: result.canonicalPath, created: result.created },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/workspace/browse') {
        const body = await this.readJsonBody(req);
        if (body.approvedByUser !== true) {
          throw new DevBridgeDomainError(
            'EXPLICIT_APPROVAL_REQUIRED',
            'Explicit user approval (approvedByUser=true) is required.'
          );
        }
        if (process.platform !== 'win32') {
          throw new DevBridgeDomainError(
            'BROWSE_UNSUPPORTED',
            'Native folder picker is only supported on Windows hosts; enter an absolute path.'
          );
        }
        const psScript = [
          'Add-Type -AssemblyName System.Windows.Forms;',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
          "$d.Description = 'Select DevBridge Project Workspace Folder';",
          '$d.ShowNewFolderButton = $true;',
          'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }'
        ].join(' ');
        const chosen = execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
          encoding: 'utf8',
          timeout: 120_000
        }).trim();
        if (!chosen) {
          this.writeJson(res, 200, { ok: false, cancelled: true }, origin);
          return;
        }
        const canonical = validateAndAuthorizeWorkspacePath(chosen, this.workspaceGuard);
        this.writeJson(res, 200, { ok: true, selectedPath: canonical }, origin);
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/workspace/authorize') {
        const body = await this.readJsonBody(req);
        if (body.approvedByUser !== true) {
          throw new DevBridgeDomainError(
            'EXPLICIT_APPROVAL_REQUIRED',
            'Explicit user approval (approvedByUser=true) is required.'
          );
        }
        const projectId = String(body.projectId ?? '').trim();
        const rawWorkspace = String(body.workspacePath ?? '');
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        const canonical = validateAndAuthorizeWorkspacePath(rawWorkspace, this.workspaceGuard);
        this.writeUserWorkspace(verified.userId, projectId, canonical);
        this.appendProjectLog(verified.userId, projectId, {
          eventType: 'WORKSPACE_AUTHORIZED',
          summary: `Authorized local workspace folder.`,
          metadata: { authorizedPath: canonical }
        });
        this.writeJson(
          res,
          200,
          { ok: true, projectId, authorizedPath: canonical },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/project/lifecycle') {
        const body = await this.readJsonBody(req);
        const projectId = String(body.projectId ?? '').trim();
        const action = String(body.action ?? '').trim().toLowerCase();
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        if (!['start', 'pause', 'resume', 'tick'].includes(action)) {
          throw new DevBridgeDomainError('INVALID_ACTION', 'action must be start, pause, resume, or tick.');
        }

        let authorizedEntry: { projectId: string; workspacePath: string; authorizedAt: string } | undefined;
        if (action === 'start' || action === 'resume') {
          authorizedEntry = this.readUserWorkspaces(verified.userId)[projectId];
          if (!authorizedEntry) {
            throw new DevBridgeDomainError(
              'WORKSPACE_NOT_AUTHORIZED',
              'Local workspace folder must be explicitly authorized before starting execution.'
            );
          }
          validateAndAuthorizeWorkspacePath(authorizedEntry.workspacePath, this.workspaceGuard);
        }

        const bearer = String(req.headers.authorization ?? '');
        const projGet = await this.fetchFn(
          `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(verified.userId)}`,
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

        const key = `${verified.userId}:${projectId}`;
        if (
          (action === 'start' || action === 'resume') &&
          currentStatus === 'RUNNING' &&
          !budgetExceeded &&
          !heartbeatExpired &&
          (this.activeProcesses.has(key) || this.orchestrator.isCycleActive(verified.userId, projectId))
        ) {
          this.writeJson(
            res,
            200,
            {
              ok: true,
              alreadyRunning: true,
              project: currentProj,
              budgetExceeded: false,
              heartbeatExpired: false,
              terminatedProcesses: 0
            },
            origin
          );
          return;
        }

        if ((action === 'start' || action === 'resume') && !budgetExceeded) {
          const readiness = await this.checkExecutionReadiness(verified.userId);
          if (!readiness.ok) {
            throw new DevBridgeDomainError('PROVIDER_NOT_READY', readiness.message, {
              missingProviders: readiness.missingProviders,
              manuallyDisconnectedProviders: readiness.manuallyDisconnectedProviders,
              authExpiredProviders: readiness.authExpiredProviders,
              technicalDetails: readiness.technicalDetails
            });
          }
          this.activeConnectionAbort.delete(key);
        }

        let nextStatus = currentStatus;
        if (action === 'pause' || budgetExceeded || (action === 'tick' && heartbeatExpired)) {
          nextStatus = 'PAUSED';
        } else if (action === 'start' || action === 'resume') {
          nextStatus = 'RUNNING';
        }

        // Let the database trigger accumulate delta when leaving RUNNING so elapsed_seconds is never double-counted,
        // except when heartbeat already expired offline (cap strictly at authoritative effectiveElapsed).
        const patchBody: Record<string, unknown> =
          currentStatus === 'RUNNING' && !heartbeatExpired
            ? { status: nextStatus }
            : { status: nextStatus, elapsed_seconds: effectiveElapsed };

        let patchRes: Response;
        try {
          patchRes = await this.fetchFn(
            `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(verified.userId)}&version=eq.${Number(currentProj.version ?? 1)}`,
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
        const updatedProj = Array.isArray(updatedRows) && updatedRows[0] ? updatedRows[0] : currentProj;
        if (updatedProj.status === 'RUNNING' && (action === 'start' || action === 'resume' || action === 'tick')) {
          await this.fetchFn(
            `${this.supabaseUrl}/rest/v1/rpc/renew_project_heartbeat_safe`,
            {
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
            }
          ).catch(() => {});
        }
        let terminatedProcesses = 0;
        if (nextStatus === 'PAUSED' || budgetExceeded) {
          this.cancelProjectScheduler(verified.userId, projectId, 'paused');
          terminatedProcesses = this.terminateProjectProcesses(verified.userId, projectId);
        } else if (
          updatedProj.status === 'RUNNING' &&
          (action === 'start' || action === 'resume') &&
          authorizedEntry &&
          this.engineAdapters &&
          body.autoOrchestrate !== false
        ) {
          const rawAccessToken = bearer.toLowerCase().startsWith('bearer ')
            ? bearer.slice(7).trim()
            : '';
          if (rawAccessToken) {
            this.scheduleProjectOrchestration({
              userId: verified.userId,
              projectId,
              accessToken: rawAccessToken,
              workspacePath: authorizedEntry.workspacePath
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

        this.appendProjectLog(verified.userId, projectId, { eventType, summary, metadata });
        await this.fetchFn(`${this.supabaseUrl}/rest/v1/communication_events`, {
          method: 'POST',
          headers: {
            apikey: this.publishableKey,
            Authorization: bearer,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            project_id: projectId,
            owner_id: verified.userId,
            event_type: eventType,
            actor_role: 'system',
            summary,
            metadata
          })
        }).catch(() => {});

        this.writeJson(
          res,
          200,
          { ok: true, project: updatedProj, budgetExceeded, terminatedProcesses },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/project/cancel') {
        const body = await this.readJsonBody(req);
        const projectId = String(body.projectId ?? '').trim();
        const reason = String(body.reason ?? 'Cancelled by user').trim();
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        this.cancelProjectScheduler(verified.userId, projectId, 'paused');
        const terminatedProcesses = this.terminateProjectProcesses(verified.userId, projectId);
        const bearer = String(req.headers.authorization ?? '');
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
        this.appendProjectLog(verified.userId, projectId, {
          eventType: 'PROJECT_CANCELLED',
          summary: `${reason} (terminated ${terminatedProcesses} active worker(s)).`,
          metadata: { terminatedProcesses, ...rpcData }
        });
        this.writeJson(
          res,
          200,
          { ok: true, ...rpcData, terminatedProcesses },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/approval/consume') {
        const body = await this.readJsonBody(req);
        const bearer = String(req.headers.authorization ?? '');
        const rpcRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/consume_action_approval`, {
          method: 'POST',
          headers: {
            apikey: this.publishableKey,
            Authorization: bearer,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            p_approval_id: body.approvalId,
            p_project_id: body.projectId,
            p_task_id: body.taskId,
            p_attempt_number: body.attemptNumber,
            p_action_type: body.actionType,
            p_action_digest: body.actionDigest,
            p_execution_id: body.executionId
          })
        });
        const rpcData = (await rpcRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!rpcRes.ok) {
          this.writeJson(
            res,
            403,
            {
              ok: false,
              code: 'APPROVAL_REJECTED',
              message: String(rpcData.message ?? 'Approval invalid, expired, replayed, or mismatched.')
            },
            origin
          );
          return;
        }
        this.writeJson(res, 200, { ok: true, approval: rpcData }, origin);
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/task/recovery/preflight') {
        const body = await this.readJsonBody(req);
        const bearer = String(req.headers.authorization ?? '');
        const userId = String(body.userId ?? verified.userId ?? '').trim();
        const projectId = String(body.projectId ?? '').trim();
        const taskId = String(body.taskId ?? '').trim();
        if (!bearer || !projectId || !taskId) {
          this.writeJson(res, 400, { ok: false, code: 'INVALID_REQUEST', message: 'Authorization, projectId, and taskId are required.' }, origin);
          return;
        }
        const pairedPreWs = this.readUserWorkspaces(verified.userId)[projectId];
        if (!pairedPreWs || !String(pairedPreWs.workspacePath ?? '').trim()) {
          this.writeJson(res, 403, { ok: false, code: 'WORKSPACE_NOT_AUTHORIZED', message: 'Local workspace folder must be explicitly authorized for this signed-in account and project before recovery.' }, origin);
          return;
        }
        const headers = { apikey: this.publishableKey, Authorization: bearer };
        const [projRes, taskRes, repRes, revRes] = await Promise.all([
          this.fetchFn(`${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
          this.fetchFn(`${this.supabaseUrl}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
          this.fetchFn(`${this.supabaseUrl}/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=attempt_number.desc&limit=5`, { headers }),
          this.fetchFn(`${this.supabaseUrl}/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=review_timestamp.desc,id.desc&limit=5`, { headers })
        ]);
        const projectsRaw = await projRes.json().catch(() => null);
        const tasksRaw = await taskRes.json().catch(() => null);
        const reportsRaw = await repRes.json().catch(() => null);
        const reviewsRaw = await revRes.json().catch(() => null);

        if (!projRes.ok || !Array.isArray(projectsRaw) || !taskRes.ok || !Array.isArray(tasksRaw)) {
          const detail =
            (projectsRaw && typeof projectsRaw === 'object' && 'message' in projectsRaw && String((projectsRaw as Record<string, unknown>).message)) ||
            (tasksRaw && typeof tasksRaw === 'object' && 'message' in tasksRaw && String((tasksRaw as Record<string, unknown>).message)) ||
            `HTTP ${projRes.status}/${taskRes.status}`;
          this.writeJson(
            res,
            projRes.ok && taskRes.ok ? 404 : 502,
            {
              ok: false,
              code: projRes.ok && taskRes.ok ? 'TASK_NOT_FOUND_OR_UNAUTHORIZED' : 'CLOUD_READ_FAILED',
              message: 'Failed to load task or project details from Supabase.',
              technicalDetails: detail
            },
            origin
          );
          return;
        }
        if (!repRes.ok || !Array.isArray(reportsRaw) || !revRes.ok || !Array.isArray(reviewsRaw)) {
          const detail =
            (reportsRaw && typeof reportsRaw === 'object' && 'message' in reportsRaw && String((reportsRaw as Record<string, unknown>).message)) ||
            (reviewsRaw && typeof reviewsRaw === 'object' && 'message' in reviewsRaw && String((reviewsRaw as Record<string, unknown>).message)) ||
            `HTTP ${repRes.status}/${revRes.status}`;
          this.writeJson(
            res,
            502,
            {
              ok: false,
              code: 'CLOUD_READ_FAILED',
              message: 'Failed to load task reports or reviews from Supabase before recovery preflight.',
              technicalDetails: detail
            },
            origin
          );
          return;
        }

        const projects = projectsRaw as Array<Record<string, unknown>>;
        const tasks = tasksRaw as Array<Record<string, unknown>>;
        const reports = reportsRaw as Array<Record<string, unknown>>;
        const reviews = reviewsRaw as Array<Record<string, unknown>>;
        if (!projects[0] || !tasks[0]) {
          this.writeJson(res, 404, { ok: false, code: 'TASK_NOT_FOUND_OR_UNAUTHORIZED', message: 'Task or project not found for the signed-in account.' }, origin);
          return;
        }
        const project = projects[0];
        if (userId && String(project.owner_id ?? '') !== userId) {
          this.writeJson(res, 403, { ok: false, code: 'WRONG_ACCOUNT', message: 'Project belongs to a different account.' }, origin);
          return;
        }
        const task = tasks[0];
        const currentTargets = Array.isArray(task.target_files)
          ? (task.target_files as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
          : [];
        const hasExplicitProposed = Array.isArray(body.proposedTargetFiles) && body.proposedTargetFiles.length > 0;
        const rawProposedTargets = hasExplicitProposed
          ? (body.proposedTargetFiles as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
          : currentTargets;
        const briefRevision = Math.max(1, Number(task.brief_revision ?? project.brief_revision ?? 1));
        const currentAttempt = Math.max(0, Number(task.attempt_number ?? 0));
        const reviewedIds = new Set(reviews.map((rv) => String(rv.report_id ?? '')).filter(Boolean));
        const unreviewedSavedReport = reports.find(
          (r) =>
            String(r.completion_status ?? 'READY_FOR_REVIEW') === 'READY_FOR_REVIEW' &&
            Number(r.attempt_number ?? 0) >= Math.max(1, currentAttempt) &&
            !reviewedIds.has(String(r.id ?? ''))
        ) ?? null;

        const wsPath = this.verifyAuthorizedRecoveryWorkspace(
          verified.userId,
          projectId,
          project,
          body.workspacePath,
          origin,
          res
        );
        if (!wsPath) return;

        // Validate BOTH proposed targets AND unchanged currentTargets against unsafe/data/** rules.
        if (hasExplicitProposed || currentTargets.length > 0) {
          const targetsToValidate = hasExplicitProposed ? rawProposedTargets : currentTargets;
          const targetCheck = validateProposedTargetFiles(wsPath, targetsToValidate);
          if (!targetCheck.ok && (hasExplicitProposed || targetCheck.rejected.some((r) => /unsafe|traversal|data\//i.test(r.reason)))) {
            if (hasExplicitProposed) {
              this.writeJson(
                res,
                400,
                {
                  ok: false,
                  code: targetCheck.rejected.some((r) => /data\//i.test(r.reason))
                    ? 'RUNTIME_DATA_TARGET_FORBIDDEN'
                    : 'INVALID_TARGET_FILES',
                  message: targetCheck.rejected.map((r) => `${r.pattern}: ${r.reason}`).join('; ') || 'Invalid proposed target_files.'
                },
                origin
              );
              return;
            }
          }
        }

        const currentLayoutCheck =
          wsPath && fs.existsSync(wsPath) && currentTargets.length > 0
            ? reconcileBackendTargetLayout(wsPath, currentTargets)
            : null;
        const proposedTargetFiles =
          !hasExplicitProposed &&
          wsPath &&
          currentLayoutCheck &&
          !currentLayoutCheck.ok &&
          currentLayoutCheck.mode === 'reconciled_mismatch'
            ? suggestReconciledTargetFiles(wsPath, currentTargets, currentLayoutCheck)
            : rawProposedTargets;
        const layoutCheck =
          wsPath && fs.existsSync(wsPath) && proposedTargetFiles.length > 0
            ? reconcileBackendTargetLayout(wsPath, proposedTargetFiles)
            : null;

        const briefSpec =
          project.brief_spec && typeof project.brief_spec === 'object'
            ? (project.brief_spec as ReturnType<typeof parseProjectBrief>)
            : parseProjectBrief({
                projectId,
                name: String(project.name ?? ''),
                description: String(project.description ?? ''),
                rawFeatures: String(project.raw_features ?? ''),
                featuresList: Array.isArray(project.requirements) ? (project.requirements as unknown[]).map(String) : [],
                instructions: String(project.additional_instructions ?? ''),
                targetDurationMinutes: Number(project.target_duration_minutes ?? 0),
                revision: briefRevision
              });
        const budgetEval = validateWorkerCommandBudgetForTask({
          task: { ...task, target_files: proposedTargetFiles },
          briefSpec,
          workspacePath: wsPath || 'local',
          attemptNumber: currentAttempt + 1,
          reviewSummary: reviews[0] ? String(reviews[0].review_summary ?? '') : undefined,
          requestedCorrections:
            reviews[0] && Array.isArray(reviews[0].requested_corrections)
              ? (reviews[0].requested_corrections as unknown[]).map(String)
              : undefined,
          stepTimeoutMs: 600_000,
          antigravityExecutable: process.env.DEVBRIDGE_AGY_PATH
        });
        const reqCtx = {
          valid: budgetEval.contextValid,
          missingRequirementIds: budgetEval.missingRequirementIds,
          overflow: budgetEval.contextOverflow
        };
        const commandBudget = {
          ok: budgetEval.ok,
          estimatedLength: budgetEval.estimatedLength,
          limit: budgetEval.limit,
          hardLimit: budgetEval.hardLimit,
          reason: budgetEval.reason,
          cliAvailable: budgetEval.cliAvailable
        };
        const scopeDigest = buildRecoveryScopeDigest({
          projectId,
          taskId,
          briefRevision,
          lastReviewedAttempt: currentAttempt,
          targetFiles: proposedTargetFiles
        });
        const devbridgeFilesTag = `[devbridge:files=${proposedTargetFiles.join(',')}]`;
        const normCurrent = currentTargets.map((f) => f.replace(/\\/g, '/')).filter(Boolean);
        const normProposed = proposedTargetFiles.map((f) => f.replace(/\\/g, '/')).filter(Boolean);
        const targetReconciliationRequired =
          JSON.stringify([...normCurrent].sort()) !== JSON.stringify([...normProposed].sort());

        this.writeJson(
          res,
          200,
          {
            ok: true,
            noCharge: true,
            zeroWorkers: true,
            projectId,
            taskId,
            workspacePath: wsPath || null,
            taskVersion: Number(task.version ?? 1),
            currentStatus: String(task.status ?? ''),
            currentAttempt,
            nextAuthorizedAttempt: currentAttempt + 1,
            briefRevision,
            currentTargetFiles: currentTargets,
            proposedTargetFiles,
            devbridgeFilesTag,
            targetReconciliationRequired,
            scopeDigest,
            hasUnreviewedSavedReport: Boolean(unreviewedSavedReport),
            unreviewedReport: unreviewedSavedReport,
            latestReview: reviews[0] ?? null,
            latestReport: reports[0] ?? null,
            currentLayoutCheck,
            layoutCheck,
            missingRequirementIds: reqCtx.missingRequirementIds,
            contextOverflow: reqCtx.overflow,
            commandBudget,
            requiresExplicitGrant: !unreviewedSavedReport && currentAttempt >= 2,
            recommendedAction: unreviewedSavedReport
              ? 'Review the saved unreviewed report before spending credits on a new worker call.'
              : !reqCtx.valid
                ? 'Restore missing canonical brief requirement context before authorizing recovery.'
                : !commandBudget.ok
                  ? commandBudget.reason
                  : targetReconciliationRequired
                    ? `Approve reconciled target_files (${normProposed.join(', ')}) and confirm one potentially billable attempt (${currentAttempt + 1}), then click Resume separately.`
                    : currentLayoutCheck && !currentLayoutCheck.ok
                      ? currentLayoutCheck.recommendedAction
                      : currentAttempt >= 2
                        ? `Confirm one potentially billable attempt (${currentAttempt + 1}), then click Resume separately.`
                        : 'Resume normally once connections are ready.'
          },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/task/recovery/authorize') {
        const body = await this.readJsonBody(req);
        const bearer = String(req.headers.authorization ?? '');
        if (!bearer) {
          this.writeJson(res, 401, { ok: false, code: 'AUTHENTICATION_REQUIRED', message: 'Authentication required.' }, origin);
          return;
        }
        if (body.userConfirmedBillableAttempt !== true) {
          this.writeJson(res, 400, { ok: false, code: 'EXPLICIT_CONSENT_REQUIRED', message: 'Explicit user consent for one potentially billable attempt is required.' }, origin);
          return;
        }
        const projectId = String(body.projectId ?? '').trim();
        const taskId = String(body.taskId ?? '').trim();
        const briefRevision = Number(body.briefRevision ?? 0);
        const expectedVersion = Number(body.expectedVersion ?? 0);
        const lastReviewedAttempt = Number(body.lastReviewedAttempt ?? -1);
        const scopeDigest = String(body.scopeDigest ?? '').trim();
        const proposedTargetFiles = Array.isArray(body.proposedTargetFiles)
          ? (body.proposedTargetFiles as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
          : [];
        if (!projectId || !taskId || briefRevision < 1 || expectedVersion < 1 || lastReviewedAttempt < 0 || scopeDigest.length < 16) {
          this.writeJson(res, 400, { ok: false, code: 'INVALID_REQUEST', message: 'Missing authoritative recovery metadata (projectId, taskId, expectedVersion, briefRevision, lastReviewedAttempt, scopeDigest).' }, origin);
          return;
        }
        const pairedAuthWs = this.readUserWorkspaces(verified.userId)[projectId];
        if (!pairedAuthWs || !String(pairedAuthWs.workspacePath ?? '').trim()) {
          this.writeJson(res, 403, { ok: false, code: 'WORKSPACE_NOT_AUTHORIZED', message: 'Local workspace folder must be explicitly authorized for this signed-in account and project before recovery.' }, origin);
          return;
        }
        const headers = {
          apikey: this.publishableKey,
          Authorization: bearer,
          'Content-Type': 'application/json'
        };
        const [authProjRes, authTaskRes, authRepRes, authRevRes] = await Promise.all([
          this.fetchFn(`${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
          this.fetchFn(`${this.supabaseUrl}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&select=*`, { headers }),
          this.fetchFn(`${this.supabaseUrl}/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=attempt_number.desc&limit=5`, { headers }),
          this.fetchFn(`${this.supabaseUrl}/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=review_timestamp.desc,id.desc&limit=5`, { headers })
        ]);
        const authProjRows = await authProjRes.json().catch(() => null);
        const authTaskRows = await authTaskRes.json().catch(() => null);
        const authRepRows = await authRepRes.json().catch(() => null);
        const authRevRows = await authRevRes.json().catch(() => null);
        if (
          !authProjRes.ok ||
          !Array.isArray(authProjRows) ||
          !authProjRows[0] ||
          !authTaskRes.ok ||
          !Array.isArray(authTaskRows) ||
          !authTaskRows[0] ||
          !authRepRes.ok ||
          !Array.isArray(authRepRows) ||
          !authRevRes.ok ||
          !Array.isArray(authRevRows)
        ) {
          this.writeJson(
            res,
            502,
            { ok: false, code: 'CLOUD_READ_FAILED', message: 'Could not verify authoritative task state, reports, and reviews before recovery authorization.' },
            origin
          );
          return;
        }
        const authProj = authProjRows[0] as Record<string, unknown>;
        if (String(authProj.owner_id ?? '') !== verified.userId) {
          this.writeJson(res, 403, { ok: false, code: 'WRONG_ACCOUNT', message: 'Project belongs to a different account.' }, origin);
          return;
        }
        const authTask = authTaskRows[0] as Record<string, unknown>;
        const authReports = authRepRows as Array<Record<string, unknown>>;
        const authReviews = authRevRows as Array<Record<string, unknown>>;

        const wsPath = this.verifyAuthorizedRecoveryWorkspace(
          verified.userId,
          projectId,
          authProj,
          body.workspacePath,
          origin,
          res
        );
        if (!wsPath) return;

        const dbBriefRev = Math.max(1, Number(authTask.brief_revision ?? authProj.brief_revision ?? 1));
        const dbAttempt = Math.max(0, Number(authTask.attempt_number ?? 0));
        if (dbBriefRev !== briefRevision) {
          this.writeJson(res, 409, { ok: false, code: 'STALE_BRIEF_REVISION', message: `Stale briefRevision: expected ${dbBriefRev}, got ${briefRevision}.` }, origin);
          return;
        }
        if (dbAttempt !== lastReviewedAttempt) {
          this.writeJson(res, 409, { ok: false, code: 'STALE_RECOVERY_ATTEMPT', message: `Stale attempt: expected ${dbAttempt}, got ${lastReviewedAttempt}.` }, origin);
          return;
        }

        const currentTaskTargets = Array.isArray(authTask.target_files)
          ? (authTask.target_files as unknown[]).map((f) => String(f ?? '').trim()).filter(Boolean)
          : [];
        const effectiveTargetsRaw = proposedTargetFiles.length > 0 ? proposedTargetFiles : currentTaskTargets;
        const targetCheck = validateProposedTargetFiles(wsPath, effectiveTargetsRaw);
        if (!targetCheck.ok) {
          this.writeJson(
            res,
            400,
            {
              ok: false,
              code: targetCheck.rejected.some((r) => /data\//i.test(r.reason))
                ? 'RUNTIME_DATA_TARGET_FORBIDDEN'
                : 'INVALID_TARGET_FILES',
              message: targetCheck.rejected.map((r) => `${r.pattern}: ${r.reason}`).join('; ') || 'Invalid or unsafe target_files.'
            },
            origin
          );
          return;
        }
        const effectiveTargets = targetCheck.normalized;

        // Always recompute scopeDigest authoritatively from validated paths & DB state — never trust submitted digest blindly.
        const computedScopeDigest = buildRecoveryScopeDigest({
          projectId,
          taskId,
          briefRevision: dbBriefRev,
          lastReviewedAttempt: dbAttempt,
          targetFiles: effectiveTargets
        });
        if (scopeDigest !== computedScopeDigest) {
          this.writeJson(
            res,
            409,
            {
              ok: false,
              code: 'RECOVERY_SCOPE_MISMATCH',
              message: 'Recovery scope digest does not match validated targets, brief revision, or attempt state. Re-run preflight.'
            },
            origin
          );
          return;
        }

        const normSet = (arr: string[]) =>
          Array.from(new Set(arr.map((f) => f.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()).filter(Boolean))).sort();
        const targetsDiffer = JSON.stringify(normSet(currentTaskTargets)) !== JSON.stringify(normSet(effectiveTargets));
        if (targetsDiffer && body.approveTargetReconciliation !== true) {
          this.writeJson(
            res,
            400,
            { ok: false, code: 'TARGET_RECONCILIATION_APPROVAL_REQUIRED', message: 'Changing target_files requires explicit approveTargetReconciliation=true.' },
            origin
          );
          return;
        }
        if (effectiveTargets.length > 0 && targetsDiffer) {
          const postLayout = reconcileBackendTargetLayout(wsPath, effectiveTargets);
          if (!postLayout.ok) {
            this.writeJson(
              res,
              409,
              { ok: false, code: 'UNRESOLVED_TARGET_LAYOUT', message: postLayout.reason },
              origin
            );
            return;
          }
        }

        const authBriefSpec =
          authProj.brief_spec && typeof authProj.brief_spec === 'object'
            ? (authProj.brief_spec as ReturnType<typeof parseProjectBrief>)
            : parseProjectBrief({
                projectId,
                name: String(authProj.name ?? ''),
                description: String(authProj.description ?? ''),
                rawFeatures: String(authProj.raw_features ?? ''),
                featuresList: Array.isArray(authProj.requirements) ? (authProj.requirements as unknown[]).map(String) : [],
                instructions: String(authProj.additional_instructions ?? ''),
                targetDurationMinutes: Number(authProj.target_duration_minutes ?? 0),
                revision: dbBriefRev
              });
        const authBudget = validateWorkerCommandBudgetForTask({
          task: { ...authTask, target_files: effectiveTargets },
          briefSpec: authBriefSpec,
          workspacePath: wsPath,
          attemptNumber: dbAttempt + 1,
          reviewSummary: authReviews[0] ? String(authReviews[0].review_summary ?? '') : undefined,
          requestedCorrections:
            authReviews[0] && Array.isArray(authReviews[0].requested_corrections)
              ? (authReviews[0].requested_corrections as unknown[]).map(String)
              : undefined,
          stepTimeoutMs: 600_000,
          antigravityExecutable: process.env.DEVBRIDGE_AGY_PATH
        });
        if (!authBudget.contextValid) {
          this.writeJson(
            res,
            409,
            {
              ok: false,
              code: 'MISSING_BRIEF_CONTEXT',
              message: `Canonical brief context missing requirement IDs: ${authBudget.missingRequirementIds.join(', ')}`
            },
            origin
          );
          return;
        }
        if (!authBudget.ok) {
          this.writeJson(
            res,
            409,
            {
              ok: false,
              code: 'WORKER_COMMAND_LINE_TOO_LONG',
              message: authBudget.reason ?? 'Recovery prompt exceeds Windows command-line limit.'
            },
            origin
          );
          return;
        }

        const reviewedIds = new Set(authReviews.map((rv) => String(rv.report_id ?? '')).filter(Boolean));
        const hasUnreviewed = authReports.some(
          (r) =>
            String(r.completion_status ?? 'READY_FOR_REVIEW') === 'READY_FOR_REVIEW' &&
            Number(r.attempt_number ?? 0) >= Math.max(1, dbAttempt) &&
            !reviewedIds.has(String(r.id ?? ''))
        );
        if (hasUnreviewed) {
          this.writeJson(
            res,
            409,
            { ok: false, code: 'UNREVIEWED_REPORT_EXISTS', message: 'A saved report is awaiting review. Review it before authorizing another billable attempt.' },
            origin
          );
          return;
        }

        const idemKey =
          String(body.idempotencyKey ?? '').trim() ||
          `recovery:${taskId}:r${dbBriefRev}:a${dbAttempt + 1}:${computedScopeDigest.slice(0, 12)}:${crypto.randomUUID()}`;

        const grantCheckRes = await this.fetchFn(
          `${this.supabaseUrl}/rest/v1/task_recovery_grants?project_id=eq.${encodeURIComponent(projectId)}&task_id=eq.${encodeURIComponent(taskId)}&select=*`,
          { headers }
        ).catch(() => null);
        if (grantCheckRes && grantCheckRes.ok) {
          const grantRowsRaw = await grantCheckRes.json().catch(() => null);
          if (Array.isArray(grantRowsRaw)) {
            const grantRows = grantRowsRaw as Array<Record<string, unknown>>;
            const existingByKey = grantRows.find((g) => String(g.idempotency_key ?? '') === idemKey);
            if (existingByKey) {
              const st = String(existingByKey.status ?? '');
              const exp = existingByKey.expires_at ? Date.parse(String(existingByKey.expires_at)) <= Date.now() : false;
              if (st === 'EXPIRED' || (st === 'AUTHORIZED' && exp)) {
                this.writeJson(res, 409, { ok: false, code: 'RECOVERY_GRANT_EXPIRED', message: 'RECOVERY_GRANT_EXPIRED' }, origin);
                return;
              }
              if (st === 'CANCELLED') {
                this.writeJson(res, 409, { ok: false, code: 'RECOVERY_GRANT_CANCELLED', message: 'RECOVERY_GRANT_CANCELLED' }, origin);
                return;
              }
              if (st === 'CONSUMED') {
                this.writeJson(res, 409, { ok: false, code: 'RECOVERY_GRANT_ALREADY_CONSUMED', message: 'RECOVERY_GRANT_ALREADY_CONSUMED' }, origin);
                return;
              }
              const approvedVer =
                existingByKey.approved_task_version === null || existingByKey.approved_task_version === undefined
                  ? NaN
                  : Number(existingByKey.approved_task_version);
              if (!Number.isFinite(approvedVer) || approvedVer !== Number(authTask.version ?? -1)) {
                this.writeJson(res, 409, { ok: false, code: 'STALE_APPROVED_TASK_VERSION', message: 'STALE_APPROVED_TASK_VERSION' }, origin);
                return;
              }
              if (
                String(existingByKey.scope_digest ?? '') !== computedScopeDigest ||
                Number(existingByKey.brief_revision ?? 0) !== dbBriefRev ||
                Number(existingByKey.last_reviewed_attempt ?? -1) !== dbAttempt
              ) {
                this.writeJson(res, 409, { ok: false, code: 'RECOVERY_GRANT_MISMATCH', message: 'RECOVERY_GRANT_MISMATCH' }, origin);
                return;
              }
            } else {
              const activeDup = grantRows.find(
                (g) =>
                  Number(g.authorized_attempt ?? 0) === dbAttempt + 1 &&
                  String(g.status ?? '') === 'AUTHORIZED' &&
                  (!g.expires_at || Date.parse(String(g.expires_at)) > Date.now()) &&
                  g.approved_task_version !== null &&
                  g.approved_task_version !== undefined &&
                  Number(g.approved_task_version) === Number(authTask.version ?? -1)
              );
              if (activeDup) {
                this.writeJson(res, 409, { ok: false, code: 'RECOVERY_GRANT_ALREADY_ACTIVE', message: 'RECOVERY_GRANT_ALREADY_ACTIVE' }, origin);
                return;
              }
            }
          }
        }

        // Single atomic PostgreSQL transaction: reconciles targets AND issues the grant together.
        // If issuance or transport fails before commit, task version & targets remain unchanged.
        const txRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/authorize_task_recovery_tx`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            p_project_id: projectId,
            p_task_id: taskId,
            p_expected_version: expectedVersion,
            p_brief_revision: dbBriefRev,
            p_last_reviewed_attempt: dbAttempt,
            p_scope_digest: computedScopeDigest,
            p_reason: String(body.reason ?? 'User-authorized recovery attempt after preflight'),
            p_idempotency_key: idemKey,
            p_target_files: effectiveTargets,
            p_approve_target_reconciliation: Boolean(body.approveTargetReconciliation),
            p_ttl_seconds: Number(body.ttlSeconds ?? 900)
          })
        });
        const txData = (await txRes.json().catch(() => ({}))) as {
          grant?: Record<string, unknown>;
          task?: Record<string, unknown>;
          idempotentReplay?: boolean;
          message?: string;
        };
        if (!txRes.ok || !txData || !txData.grant) {
          const msg = String(txData?.message ?? 'Recovery authorization rejected.');
          const isMissing = txRes.status === 404 || /does not exist|schema cache/i.test(msg);
          this.writeJson(
            res,
            isMissing ? 503 : 409,
            {
              ok: false,
              code: isMissing
                ? 'RECOVERY_MIGRATION_REQUIRED'
                : /TARGET_RECONCILIATION|UNSAFE_TARGET|RUNTIME_DATA_TARGET|INVALID_TARGET/i.test(msg)
                  ? 'TARGET_RECONCILIATION_FAILED'
                  : 'RECOVERY_GRANT_REJECTED',
              message: msg
            },
            origin
          );
          return;
        }
        this.writeJson(
          res,
          200,
          {
            ok: true,
            grant: txData.grant,
            task: txData.task ?? authTask,
            idempotentReplay: Boolean(txData.idempotentReplay),
            requiresManualResume: true
          },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/task/recovery/cancel') {
        const body = await this.readJsonBody(req);
        const bearer = String(req.headers.authorization ?? '');
        const grantId = String(body.grantId ?? '').trim();
        if (!bearer || !grantId) {
          this.writeJson(res, 400, { ok: false, code: 'INVALID_REQUEST', message: 'Authorization and grantId are required.' }, origin);
          return;
        }
        const cancelRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/cancel_task_recovery_grant`, {
          method: 'POST',
          headers: {
            apikey: this.publishableKey,
            Authorization: bearer,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ p_grant_id: grantId })
        });
        const cancelData = (await cancelRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!cancelRes.ok) {
          this.writeJson(res, 409, { ok: false, code: 'RECOVERY_CANCEL_FAILED', message: String(cancelData.message ?? 'Could not cancel recovery grant.') }, origin);
          return;
        }
        this.writeJson(res, 200, { ok: true, grant: cancelData }, origin);
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/recovery/run') {
        const body = await this.readJsonBody(req);
        const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
        const bearer = String(req.headers.authorization ?? '');
        const rpcRes = await this.fetchFn(`${this.supabaseUrl}/rest/v1/rpc/recover_stale_task_leases`, {
          method: 'POST',
          headers: {
            apikey: this.publishableKey,
            Authorization: bearer,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ p_project_id: projectId })
        });
        const recoveredLeases = await rpcRes.json().catch(() => 0);

        const paths = getCommStorePaths(this.env);
        const safeUid = verified.userId.replace(/[^a-zA-Z0-9_-]/g, '_');
        let interruptedWorkersCleaned = 0;
        if (fs.existsSync(paths.commDir)) {
          for (const entry of fs.readdirSync(paths.commDir)) {
            if (entry.startsWith('inflight.') && entry.endsWith(`.${safeUid}.json`)) {
              fs.rmSync(path.join(paths.commDir, entry), { force: true });
              interruptedWorkersCleaned += 1;
            }
          }
        }
        if (projectId) {
          this.appendProjectLog(verified.userId, projectId, {
            eventType: 'RESTART_RECOVERY',
            summary: `Recovered ${Number(recoveredLeases || 0)} stale lease(s) and cleaned ${interruptedWorkersCleaned} interrupted worker marker(s).`,
            metadata: { recoveredLeases, interruptedWorkersCleaned }
          });
        }
        this.writeJson(
          res,
          200,
          {
            ok: true,
            recoveredLeases: Number(recoveredLeases || 0),
            interruptedWorkersCleaned
          },
          origin
        );
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/project/logs') {
        const u = new URL(req.url ?? '/', `http://${DEFAULT_BRIDGE_HOST}:${this.boundPort}`);
        const projectId = String(u.searchParams.get('projectId') ?? '').trim();
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId query parameter is required.');
        }
        const logs = this.readProjectLogs(verified.userId, projectId);
        this.writeJson(res, 200, { ok: true, projectId, logs }, origin);
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/project/orchestrate') {
        const body = await this.readJsonBody(req);
        const projectId = String(body.projectId ?? '').trim();
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        const authEntry = this.readUserWorkspaces(verified.userId)[projectId];
        if (!authEntry) {
          throw new DevBridgeDomainError(
            'WORKSPACE_NOT_AUTHORIZED',
            'Local workspace folder must be authorized before orchestration.'
          );
        }
        const canonicalWorkspace = validateAndAuthorizeWorkspacePath(
          authEntry.workspacePath,
          this.workspaceGuard
        );
        if (!this.engineAdapters) {
          throw new DevBridgeDomainError(
            'ENGINE_ADAPTERS_NOT_CONFIGURED',
            'No AI execution adapters configured on local bridge.'
          );
        }
        if (this.orchestrator.isCycleActive(verified.userId, projectId)) {
          this.writeJson(
            res,
            200,
            {
              ok: true,
              alreadyRunning: true,
              idle: true,
              aiCalls: 0,
              plannedTasks: 0,
              executedTasks: 0,
              reviewedTasks: 0,
              completedProject: false,
              blockedTasks: []
            },
            origin
          );
          return;
        }
        const rawBearer = String(req.headers.authorization ?? '').trim();
        const accessToken = rawBearer.slice(7).trim();
        const key = `${verified.userId}:${projectId}`;
        const existingJob = this.scheduledJobs.get(key);
        if (existingJob?.timer) {
          clearTimeout(existingJob.timer);
          existingJob.timer = null;
          existingJob.nextScheduledAt = null;
        }
        if (existingJob?.inFlightPromise) {
          const inFlightResult = await existingJob.inFlightPromise;
          this.writeJson(res, 200, inFlightResult as unknown as Record<string, unknown>, origin);
          return;
        }
        const readiness = await this.checkExecutionReadiness(verified.userId);
        if (!readiness.ok) {
          await this.pauseDatabaseProjectOnSchedulerFailure(
            verified.userId,
            projectId,
            accessToken,
            readiness.message
          );
          throw new DevBridgeDomainError('PROVIDER_NOT_READY', readiness.message, {
            missingProviders: readiness.missingProviders,
            manuallyDisconnectedProviders: readiness.manuallyDisconnectedProviders,
            authExpiredProviders: readiness.authExpiredProviders,
            technicalDetails: readiness.technicalDetails
          });
        }
        this.activeConnectionAbort.delete(key);
        let job = this.scheduledJobs.get(key);
        if (!job) {
          job = {
            userId: verified.userId,
            projectId,
            accessToken,
            workspacePath: canonicalWorkspace,
            state: 'idle',
            timer: null,
            watchdogTimer: null,
            nextScheduledAt: null,
            inFlightPromise: null,
            lastResult: null,
            lastDeliveryReport: null
          };
          this.scheduledJobs.set(key, job);
        } else {
          job.accessToken = accessToken;
          job.workspacePath = canonicalWorkspace;
        }
        if (body.background === true) {
          this.scheduleProjectOrchestration({
            userId: verified.userId,
            projectId,
            accessToken,
            workspacePath: canonicalWorkspace,
            delayMs: 0
          });
          this.writeJson(res, 202, { ok: true, scheduled: true, projectId }, origin);
          return;
        }
        const result = await this.executeScheduledCycle(job);
        this.writeJson(res, 200, result as unknown as Record<string, unknown>, origin);
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/project/progress') {
        const u = new URL(req.url ?? '/', `http://${DEFAULT_BRIDGE_HOST}:${this.boundPort}`);
        const projectId = String(u.searchParams.get('projectId') ?? '').trim();
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        const key = `${verified.userId}:${projectId}`;
        const activeCount = this.activeProcesses.get(key)?.size ?? 0;
        const job = this.scheduledJobs.get(key);
        const orchestratorActive = this.orchestrator.isCycleActive(verified.userId, projectId);
        const activeTaskIds = this.orchestrator.getActiveTaskIds(verified.userId, projectId);
        this.writeJson(
          res,
          200,
          {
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
          },
          origin
        );
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/project/legacy-audit') {
        const u = new URL(req.url ?? '/', `http://${DEFAULT_BRIDGE_HOST}:${this.boundPort}`);
        const projectId = String(u.searchParams.get('projectId') ?? '').trim();
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        const bearer = String(req.headers.authorization ?? '');
        const headers = { apikey: this.publishableKey, Authorization: bearer };
        const [pRes, tRes, rRes, vRes] = await Promise.all([
          this.fetchFn(
            `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(verified.userId)}`,
            { method: 'GET', headers }
          ),
          this.fetchFn(
            `${this.supabaseUrl}/rest/v1/tasks?project_id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(verified.userId)}&order=created_at.asc`,
            { method: 'GET', headers }
          ),
          this.fetchFn(
            `${this.supabaseUrl}/rest/v1/reports?project_id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(verified.userId)}&order=submitted_at.desc`,
            { method: 'GET', headers }
          ),
          this.fetchFn(
            `${this.supabaseUrl}/rest/v1/reviews?project_id=eq.${encodeURIComponent(projectId)}&owner_id=eq.${encodeURIComponent(verified.userId)}&order=review_timestamp.desc,id.desc`,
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
        const authorizedEntry = this.readUserWorkspaces(verified.userId)[projectId];
        const audit = analyzeLegacyProjectRequirements({
          project: pRows[0],
          tasks,
          reports,
          reviews,
          workspaceDir: authorizedEntry?.workspacePath
        });
        this.writeJson(res, 200, { ok: true, readOnly: true, audit }, origin);
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/connections/status') {
        const preferences = this.readUserConnectionPrefs(verified.userId);
        this.writeJson(
          res,
          200,
          { ok: true, bridge: 'Connected', preferences },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/connections/disconnect') {
        const body = await this.readJsonBody(req);
        const provider = String(body.provider ?? '').trim().toLowerCase();
        if (provider !== 'chatgpt' && provider !== 'antigravity') {
          throw new DevBridgeDomainError('INVALID_PROVIDER', 'provider must be chatgpt or antigravity.');
        }
        const preferences = this.setProviderManualDisconnect(verified.userId, provider, true);
        const pauseOutcome = await this.pauseUserRunningProjectsOnDisconnect(
          verified.userId,
          provider,
          String(req.headers.authorization ?? '')
        );
        const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
        const statusCode = pauseOutcome.stopConfirmed ? 200 : 503;
        this.writeJson(
          res,
          statusCode,
          {
            ok: pauseOutcome.stopConfirmed,
            code: pauseOutcome.stopConfirmed ? undefined : 'DISCONNECT_STOP_UNCONFIRMED',
            provider,
            connected: false,
            manuallyDisconnected: true,
            stopConfirmed: pauseOutcome.stopConfirmed,
            cloudPausePending: pauseOutcome.cloudPausePending,
            status: 'Disconnected',
            message: pauseOutcome.stopConfirmed
              ? `${label} is disconnected. Please reconnect to continue your project.`
              : `${label} was marked disconnected locally, but stopping running project execution in the cloud could not be confirmed yet. Keep the bridge connected to reconcile.`,
            preferences,
            pausedProjects: pauseOutcome.pausedProjects,
            failedProjects: pauseOutcome.failedProjects
          },
          origin
        );
        return;
      }

      if (req.method === 'POST' && urlPath === '/v1/connections/connect') {
        const body = await this.readJsonBody(req);
        const provider = String(body.provider ?? '').trim().toLowerCase();
        if (provider !== 'chatgpt' && provider !== 'antigravity') {
          throw new DevBridgeDomainError('INVALID_PROVIDER', 'provider must be chatgpt or antigravity.');
        }
        const verification = await this.verifyProviderRespectingPreference(provider, verified.userId, {
          explicitConnect: true
        });
        this.writeJson(res, 200, verification as unknown as Record<string, unknown>, origin);
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/connections/verify') {
        const u = new URL(req.url ?? '/', `http://${DEFAULT_BRIDGE_HOST}:${this.boundPort}`);
        const provider = String(u.searchParams.get('provider') ?? '').trim().toLowerCase();
        const explicitConnect = u.searchParams.get('explicitConnect') === 'true';
        if (provider !== 'chatgpt' && provider !== 'antigravity') {
          throw new DevBridgeDomainError('INVALID_PROVIDER', 'provider must be chatgpt or antigravity.');
        }
        const verification = await this.verifyProviderRespectingPreference(provider, verified.userId, {
          explicitConnect
        });
        this.writeJson(res, 200, verification as unknown as Record<string, unknown>, origin);
        return;
      }

      this.writeJson(res, 404, { ok: false, code: 'NOT_FOUND' }, origin);
    } catch (err) {
      if (err instanceof DevBridgeDomainError) {
        const status =
          err.code === 'UNAUTHORIZED' ||
          err.code === 'INVALID_JWT' ||
          err.code === 'PAIRING_INVALID_OR_REVOKED' ||
          err.code === 'REPLAY_DETECTED' ||
          err.code === 'STALE_TIMESTAMP' ||
          err.code === 'PAIRING_HEADERS_REQUIRED'
            ? 401
            : err.code === 'ACCOUNT_MISMATCH' ||
                err.code === 'ORIGIN_MISMATCH' ||
                err.code === 'SYMLINK_OR_JUNCTION_FORBIDDEN' ||
                err.code === 'SENSITIVE_PATH_FORBIDDEN' ||
                err.code === 'OUTSIDE_ALLOWED_ROOT' ||
                err.code === 'WORKSPACE_NOT_AUTHORIZED'
              ? 403
            : err.code === 'PROVIDER_NOT_READY'
              ? 424
              : 400;
        this.writeJson(
          res,
          status,
          {
            ok: false,
            code: err.code,
            message: err.message,
            ...(err.details ? err.details : {})
          },
          origin
        );
        return;
      }
      this.logger.error('local_bridge_internal_error', {
        message: err instanceof Error ? err.message : String(err)
      });
      this.writeJson(
        res,
        500,
        { ok: false, code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Unexpected bridge error.' },
        origin
      );
    }
  }
}

