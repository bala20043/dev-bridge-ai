import { acquireProjectSchedulerLock } from '../runtime/runtime-lock.js';
import type {
  FinalDeliveryReportSummary,
  OrchestrationCycleResult
} from '../bridge/orchestrator.js';

export interface ScheduledProjectJob {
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

/**
 * Authoritative single-owner scheduler registry.
 * Combines in-process job tracking with cross-process OS-level lock acquisition
 * so multiple extension tabs, Native Messaging hosts, or MCP processes cannot
 * schedule duplicate execution for the same project.
 */
export class Scheduler {
  private readonly jobs = new Map<string, ScheduledProjectJob>();
  private readonly env: Record<string, string | undefined>;

  public constructor(env: Record<string, string | undefined> = process.env) {
    this.env = env;
  }

  public key(userId: string, projectId: string): string {
    return `${userId}:${projectId}`;
  }

  public get(userId: string, projectId: string): ScheduledProjectJob | undefined {
    return this.jobs.get(this.key(userId, projectId));
  }

  public getOrCreate(params: {
    userId: string;
    projectId: string;
    accessToken: string;
    workspacePath: string;
  }): ScheduledProjectJob {
    const k = this.key(params.userId, params.projectId);
    let job = this.jobs.get(k);
    if (!job) {
      job = {
        userId: params.userId,
        projectId: params.projectId,
        accessToken: params.accessToken,
        workspacePath: params.workspacePath,
        state: 'idle',
        timer: null,
        watchdogTimer: null,
        nextScheduledAt: null,
        inFlightPromise: null,
        lastResult: null,
        lastDeliveryReport: null
      };
      this.jobs.set(k, job);
    } else {
      job.accessToken = params.accessToken;
      job.workspacePath = params.workspacePath;
    }
    return job;
  }

  public listJobsForUser(userId: string): ScheduledProjectJob[] {
    const out: ScheduledProjectJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.userId === userId) out.push(job);
    }
    return out;
  }

  public acquireCrossProcessLock(userId: string, projectId: string, leaseMs: number = 60_000) {
    return acquireProjectSchedulerLock(userId, projectId, this.env, leaseMs);
  }

  public cancel(
    userId: string,
    projectId: string,
    nextState: ScheduledProjectJob['state'] = 'paused'
  ): void {
    const job = this.jobs.get(this.key(userId, projectId));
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

  public cancelAll(): void {
    for (const job of this.jobs.values()) {
      this.cancel(job.userId, job.projectId, 'paused');
    }
    this.jobs.clear();
  }
}

