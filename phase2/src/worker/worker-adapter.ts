import { randomUUID } from 'node:crypto';
import { DevBridgeDomainError } from '../communication/schemas.js';
import { probeWindowsIsolationCapability } from '../runtime/execution-policy.js';
import { probeWorkerBroker, sendWorkerPipeRequest } from './worker-client.js';
import { evaluateDedicatedWorkerReadiness, type WorkerReadinessIndicators } from './worker-readiness.js';
import type { WorkerResponse } from './worker-protocol.js';

export interface DedicatedWorkerRuntimeEvidence {
  chatgptConnected: boolean;
  antigravityConnected: boolean;
  mcpConnected: boolean;
  workerAuthVerified?: boolean;
  personalFilesProtected?: boolean;
  credentialProtectionVerified?: boolean;
}

export interface DedicatedWorkerPipelineOptions {
  pipePath: string;
  brokerPathOverride?: string | null;
  sandboxLauncherPathOverride?: string | null;
  /**
   * Authoritative runtime evidence provider. Unknown, missing, or contradictory
   * evidence always evaluates to false (fail-closed).
   */
  getEvidence?: () => DedicatedWorkerRuntimeEvidence;
  timeoutMs?: number;
}

export class DedicatedWorkerPipelineAdapter {
  private readonly opts: DedicatedWorkerPipelineOptions;

  public constructor(opts: DedicatedWorkerPipelineOptions) {
    this.opts = opts;
  }

  public getReadiness(evidence?: DedicatedWorkerRuntimeEvidence): WorkerReadinessIndicators {
    const broker = probeWorkerBroker({ brokerPathOverride: this.opts.brokerPathOverride });
    const sandbox = probeWindowsIsolationCapability({
      launcherPathOverride: this.opts.sandboxLauncherPathOverride
    });
    const ev = evidence ?? this.opts.getEvidence?.();
    return evaluateDedicatedWorkerReadiness({
      chatgptConnected: ev?.chatgptConnected === true,
      antigravityConnected: ev?.antigravityConnected === true,
      mcpConnected: ev?.mcpConnected === true,
      secureWorkerInstalled: ev?.workerAuthVerified === true && broker.ok && broker.brokerFound && broker.jobObjectSupported,
      workerAuthVerified: ev?.workerAuthVerified === true,
      personalFilesProtected: ev?.personalFilesProtected === true,
      // Never forge or auto-promote credential self-isolation from broker probe alone.
      credentialProtectionVerified:
        ev?.credentialProtectionVerified === true && broker.credentialSelfIsolationVerified === true,
      windowsSandboxAvailable: sandbox.osSandboxAvailable
    });
  }

  public async requestProposal(params: {
    projectId: string;
    taskId: string;
    payload: Record<string, unknown>;
    requestId?: string;
    skipReadinessCheck?: false;
  }): Promise<WorkerResponse> {
    const readiness = this.getReadiness();
    if (!readiness.automaticExecutionReady) {
      throw new DevBridgeDomainError(
        'SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
        `Dedicated worker is not ready: ${readiness.blockingReasons.join(' ')}`
      );
    }
    return await sendWorkerPipeRequest({
      pipePath: this.opts.pipePath,
      op: 'generate_proposal',
      projectId: params.projectId,
      taskId: params.taskId,
      requestId: params.requestId ?? `req-${randomUUID()}`,
      payload: params.payload,
      timeoutMs: this.opts.timeoutMs ?? 120_000
    });
  }

  public async cancelTask(projectId: string, taskId: string, attemptNumber?: number): Promise<WorkerResponse> {
    return await sendWorkerPipeRequest({
      pipePath: this.opts.pipePath,
      op: 'cancel',
      projectId,
      taskId,
      requestId: `cancel-${randomUUID()}`,
      payload: attemptNumber !== undefined ? { attemptNumber } : undefined,
      timeoutMs: 5_000
    });
  }

  public async checkBrokerSecurity(): Promise<WorkerResponse> {
    return await sendWorkerPipeRequest({
      pipePath: this.opts.pipePath,
      op: 'security_check',
      requestId: `sec-${randomUUID()}`,
      timeoutMs: 5_000
    });
  }
}
