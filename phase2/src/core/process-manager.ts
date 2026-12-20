import { execFileSync } from 'node:child_process';
import { writeJsonAtomicWithBackup } from '../storage/atomic-write.js';
import { cleanupDeadInflightMarkers } from '../runtime/runtime-recovery.js';
import type { StderrLogger } from '../common/logger.js';
import type { StateManager } from './state-manager.js';
import type { ManagedWorkerProcess } from './types.js';

export class ProcessManager {
  private readonly activeProcesses = new Map<string, Set<ManagedWorkerProcess>>();
  private readonly stateManager: StateManager;
  private readonly logger: StderrLogger;

  public constructor(stateManager: StateManager, logger: StderrLogger) {
    this.stateManager = stateManager;
    this.logger = logger;
  }

  public cleanupDeadInflightMarkersOnStartup(): number {
    const cleaned = cleanupDeadInflightMarkers(this.stateManager.env);
    if (cleaned > 0) {
      this.logger.info('runtime_startup_cleaned_dead_markers', { cleaned });
    }
    return cleaned;
  }

  public hasActiveProcesses(userId: string, projectId: string): boolean {
    const set = this.activeProcesses.get(`${userId}:${projectId}`);
    return Boolean(set && set.size > 0);
  }

  public getActiveProcessCount(userId: string, projectId: string): number {
    return this.activeProcesses.get(`${userId}:${projectId}`)?.size ?? 0;
  }

  public getActiveProjectKeys(): string[] {
    return Array.from(this.activeProcesses.keys());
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

    const marker = this.stateManager.getInflightMarkerPath(userId, projectId);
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
        this.stateManager.clearInflightMarker(userId, projectId);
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
    this.stateManager.clearInflightMarker(userId, projectId);
    return killed;
  }

  public terminateAll(): number {
    let total = 0;
    for (const key of Array.from(this.activeProcesses.keys())) {
      const idx = key.indexOf(':');
      if (idx > 0) {
        total += this.terminateProjectProcesses(key.slice(0, idx), key.slice(idx + 1));
      }
    }
    return total;
  }
}

