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
import { resolveCodexExecutable } from '../watcher/codex-exec-helper.js';
import { computeAuthoritativeElapsedSeconds, isProjectBudgetExceeded } from './elapsed-time.js';
import { resolveAntigravityExecutable } from './real-engine-adapters.js';
import {
  EngineOrchestrator,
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
  status: string;
  version: string;
  error: string;
  checks: Record<string, boolean | string>;
}

export interface LocalBridgeOptions {
  port?: number;
  supabaseUrl?: string;
  publishableKey?: string;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
  workspaceGuard?: WorkspaceGuardOptions;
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
    this.workspaceGuard = options.workspaceGuard ?? {};
    this.env = options.env ?? process.env;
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
  ): Promise<void> {
    if (!accessToken) return;
    await this.fetchFn(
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
    ).catch(() => {});
    this.appendProjectLog(userId, projectId, {
      eventType: 'SCHEDULER_FAILURE_PAUSED',
      summary: reason.slice(0, 500),
      metadata: { reason: reason.slice(0, 500) }
    });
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

    job.state = 'running';
    let budgetAborted = false;
    job.watchdogTimer = setInterval(() => {
      if (!job.accessToken || budgetAborted) return;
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
          if (!r.ok) return;
          const rows = (await r.json().catch(() => [])) as Record<string, unknown>[];
          const p = rows[0];
          if (!p) return;
          if (p.status !== 'RUNNING') {
            this.cancelProjectScheduler(job.userId, job.projectId, p.status === 'COMPLETED' ? 'completed' : 'paused');
            this.terminateProjectProcesses(job.userId, job.projectId);
            return;
          }
          if (isProjectBudgetExceeded(p)) {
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
          }
        })
        .catch(() => {});
    }, 5000);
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
          'EXECUTION_BLOCKED'
        ]);
        if (result.completedProject) {
          job.state = 'completed';
          job.accessToken = '';
        } else if (result.pausedReason && blockingStopReasons.has(result.pausedReason)) {
          job.state = 'paused';
          job.accessToken = '';
        } else if (result.hasMoreRunnableWork && job.accessToken && this.server) {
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

  public async checkExecutionReadiness(userId: string): Promise<{
    ok: boolean;
    missingProviders: Array<'chatgpt' | 'antigravity'>;
    message: string;
    checks: {
      chatgpt: ProviderVerificationResult;
      antigravity: ProviderVerificationResult;
    };
  }> {
    const verify = (provider: 'chatgpt' | 'antigravity') =>
      this.verifyProviderOverride
        ? this.verifyProviderOverride(provider, userId)
        : this.verifyProviderLive(provider, userId);
    const [chatgpt, antigravity] = await Promise.all([verify('chatgpt'), verify('antigravity')]);
    const missingProviders: Array<'chatgpt' | 'antigravity'> = [];
    const details: string[] = [];
    if (!chatgpt.ok || !chatgpt.connected) {
      missingProviders.push('chatgpt');
      details.push(`ChatGPT / Codex: ${chatgpt.error || chatgpt.status || 'Not connected'}`);
    }
    if (!antigravity.ok || !antigravity.connected) {
      missingProviders.push('antigravity');
      details.push(`Google Antigravity: ${antigravity.error || antigravity.status || 'Not connected'}`);
    }
    return {
      ok: missingProviders.length === 0,
      missingProviders,
      message:
        missingProviders.length === 0
          ? 'Both ChatGPT / Codex and Google Antigravity are verified and ready.'
          : `Cannot start execution until AI connections are ready: ${details.join(' | ')}`,
      checks: { chatgpt, antigravity }
    };
  }

  private async verifyProviderLive(
    provider: 'chatgpt' | 'antigravity',
    userId: string
  ): Promise<ProviderVerificationResult> {
    if (provider === 'chatgpt') {
      let codexExe = '';
      let codexInstalled = false;
      let codexVersion = 'Not found';
      let codexAuthenticated = false;
      let authDetail = 'Not logged in';

      try {
        codexExe = resolveCodexExecutable();
        codexInstalled = Boolean(codexExe && fs.existsSync(codexExe));
      } catch {
        codexInstalled = false;
      }

      if (codexInstalled) {
        try {
          codexVersion = execFileSync(codexExe, ['--version'], {
            encoding: 'utf8',
            timeout: 8000
          }).trim() || 'Installed';
        } catch {
          codexVersion = 'Installed (version check failed)';
        }
        const loginRes = spawnSync(codexExe, ['login', 'status'], {
          encoding: 'utf8',
          timeout: 8000
        });
        const loginOut = `${loginRes.stdout ?? ''} ${loginRes.stderr ?? ''}`.trim();
        codexAuthenticated = /logged in/i.test(loginOut);
        authDetail = loginOut || 'Not logged in';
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
          codexAuthenticated,
          mcpInstalled,
          mcpReachable
        }
      };
    }

    // Antigravity verification: MCP v0.2.2 binary + real stdio devbridge_ping + CLI/IDE detection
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

    const agHomeDir = path.join(os.homedir(), '.gemini', 'antigravity');
    const agyExe = resolveAntigravityExecutable();
    const cliInstalled = Boolean(agyExe && fs.existsSync(agyExe));
    const ideDetected = fs.existsSync(agHomeDir);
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
        mcpReachable,
        cliInstalled,
        ideDetected,
        authorizedWorkspaces: String(authorizedWorkspaces)
      }
    };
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
        const effectiveElapsed = computeAuthoritativeElapsedSeconds(currentProj);
        const budgetExceeded = targetMinutes > 0 && effectiveElapsed >= targetMinutes * 60;

        const key = `${verified.userId}:${projectId}`;
        if (
          (action === 'start' || action === 'resume') &&
          currentStatus === 'RUNNING' &&
          !budgetExceeded &&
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
              missingProviders: readiness.missingProviders
            });
          }
        }

        let nextStatus = currentStatus;
        if (action === 'pause' || budgetExceeded) {
          nextStatus = 'PAUSED';
        } else if (action === 'start' || action === 'resume') {
          nextStatus = 'RUNNING';
        }

        // Let the database trigger accumulate delta when leaving RUNNING so elapsed_seconds is never double-counted.
        const patchBody: Record<string, unknown> =
          currentStatus === 'RUNNING'
            ? { status: nextStatus }
            : { status: nextStatus, elapsed_seconds: effectiveElapsed };

        const patchRes = await this.fetchFn(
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
        const updatedRows = (await patchRes.json().catch(() => [])) as Record<string, unknown>[];
        if (!patchRes.ok) {
          const msg =
            updatedRows && typeof updatedRows === 'object' && 'message' in updatedRows
              ? String((updatedRows as { message: unknown }).message)
              : 'Lifecycle transition rejected.';
          throw new DevBridgeDomainError('INVALID_PROJECT_STATE_TRANSITION', msg);
        }
        const updatedProj = Array.isArray(updatedRows) && updatedRows[0] ? updatedRows[0] : currentProj;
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
            missingProviders: readiness.missingProviders
          });
        }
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
            schedulerState: orchestratorActive ? 'running' : job?.state ?? 'idle',
            nextScheduledAt: job?.nextScheduledAt ?? null,
            activeTaskIds,
            deliveryReport: job?.lastDeliveryReport ?? null
          },
          origin
        );
        return;
      }

      if (req.method === 'GET' && urlPath === '/v1/connections/verify') {
        const u = new URL(req.url ?? '/', `http://${DEFAULT_BRIDGE_HOST}:${this.boundPort}`);
        const provider = String(u.searchParams.get('provider') ?? '').trim().toLowerCase();
        if (provider !== 'chatgpt' && provider !== 'antigravity') {
          throw new DevBridgeDomainError('INVALID_PROVIDER', 'provider must be chatgpt or antigravity.');
        }
        const verification = this.verifyProviderOverride
          ? await this.verifyProviderOverride(provider, verified.userId)
          : await this.verifyProviderLive(provider, verified.userId);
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

