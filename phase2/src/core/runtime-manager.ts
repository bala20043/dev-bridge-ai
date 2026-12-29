import type { StderrLogger } from '../common/logger.js';
import {
  buildRuntimeHealthSnapshot,
  type RuntimeHealthSnapshot
} from '../runtime/runtime-health.js';
import { RuntimeOwnerLock } from '../runtime/runtime-lock.js';
import { runVersionedStoreMigration } from '../runtime/runtime-recovery.js';
import type { ExecutionManager } from './execution-manager.js';
import type { ProcessManager } from './process-manager.js';
import type { Scheduler } from './scheduler.js';
import type { SessionManager } from './session-manager.js';
import type { TrustedTransport } from './types.js';

export class RuntimeManager {
  public readonly ownerLock: RuntimeOwnerLock;
  private readonly env: Record<string, string | undefined>;
  private readonly transport: TrustedTransport;
  private readonly executionManager: ExecutionManager;
  private readonly processManager: ProcessManager;
  private readonly scheduler: Scheduler;
  private readonly sessionManager: SessionManager;
  private readonly logger: StderrLogger;
  private startedAtMs = Date.now();
  private running = false;

  public constructor(options: {
    env: Record<string, string | undefined>;
    transport: TrustedTransport;
    executionManager: ExecutionManager;
    processManager: ProcessManager;
    scheduler: Scheduler;
    sessionManager: SessionManager;
    logger: StderrLogger;
    hostKind?: 'native-messaging' | 'authoritative-runtime' | 'mcp-adapter' | 'test';
  }) {
    this.env = options.env;
    this.transport = options.transport;
    this.executionManager = options.executionManager;
    this.processManager = options.processManager;
    this.scheduler = options.scheduler;
    this.sessionManager = options.sessionManager;
    this.logger = options.logger;
    this.ownerLock = new RuntimeOwnerLock({
      env: options.env,
      hostKind: options.hostKind ?? (options.transport === 'native-messaging' ? 'native-messaging' : 'test')
    });
  }

  public start(options: { requireOwnerLock?: boolean; runMigration?: boolean } = {}): {
    acquiredOwnerLock: boolean;
    health: RuntimeHealthSnapshot;
  } {
    if (this.running) {
      return {
        acquiredOwnerLock: this.ownerLock.isHeld(),
        health: this.getHealth()
      };
    }
    this.startedAtMs = Date.now();

    if (options.runMigration !== false) {
      const mig = runVersionedStoreMigration(this.env);
      if (mig.migratedFiles.length > 0 || mig.cleanedDeadMarkers > 0) {
        this.logger.info('runtime_store_migration_checked', {
          fromVersion: mig.fromVersion,
          toVersion: mig.toVersion,
          migratedFiles: mig.migratedFiles.length,
          cleanedDeadMarkers: mig.cleanedDeadMarkers,
          skipped: mig.skippedAlreadyMigrated
        });
      }
    }

    const lockRes = this.ownerLock.tryAcquire();
    if (options.requireOwnerLock && !lockRes.acquired) {
      throw new Error(
        `Another DevBridge authoritative runtime is already active (PID ${lockRes.existingOwner?.pid ?? 'unknown'}).`
      );
    }

    if (lockRes.acquired) {
      this.processManager.cleanupDeadInflightMarkersOnStartup();
    }

    this.running = true;
    this.executionManager.setActive(true);
    this.logger.info('devbridge_core_started', {
      transport: this.transport,
      ownerLockHeld: lockRes.acquired,
      ownerId: lockRes.acquired ? this.ownerLock.ownerId : lockRes.existingOwner?.ownerId ?? null
    });
    return { acquiredOwnerLock: lockRes.acquired, health: this.getHealth() };
  }

  public stop(): void {
    if (!this.running) return;
    this.running = false;
    this.executionManager.setActive(false);
    this.scheduler.cancelAll();
    this.processManager.terminateAll();
    this.sessionManager.clearAll();
    this.ownerLock.release();
    this.logger.info('devbridge_core_stopped', { transport: this.transport });
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getHealth(): RuntimeHealthSnapshot {
    return buildRuntimeHealthSnapshot({
      env: this.env,
      transport: this.transport,
      startedAtMs: this.startedAtMs
    });
  }
}

