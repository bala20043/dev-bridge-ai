import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCommStorePaths } from '../storage/shared-store.js';

export interface RuntimeLockRecord {
  ownerId: string;
  pid: number;
  hostKind: 'native-messaging' | 'authoritative-runtime' | 'mcp-adapter' | 'test';
  pipePath: string;
  startedAt: string;
  heartbeatAt: string;
  expiresAtMs: number;
}

export interface ProjectLockRecord {
  lockId: string;
  pid: number;
  userId: string;
  projectId: string;
  acquiredAt: string;
  expiresAtMs: number;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Returns the OS-native, per-user IPC endpoint path.
 * Uses a Windows named pipe (no TCP port) or a 0600 Unix domain socket on POSIX.
 * Never binds to localhost or any TCP port.
 */
export function resolveRuntimeIpcPath(
  env: Record<string, string | undefined> = process.env
): string {
  const override = env.DEVBRIDGE_RUNTIME_PIPE?.trim();
  if (override) {
    if (process.platform === 'win32' && !override.startsWith('\\\\.\\pipe\\')) {
      throw new Error('DEVBRIDGE_RUNTIME_PIPE on Windows must be a named pipe path.');
    }
    return override;
  }
  const userSeed = [
    os.homedir(),
    process.env.USERNAME || process.env.USER || '',
    env.DEVBRIDGE_STORE_DIR || ''
  ].join('|');
  const hash = crypto.createHash('sha256').update(userSeed).digest('hex').slice(0, 16);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\devbridge-ai-${hash}`;
  }
  const paths = getCommStorePaths(env);
  return path.join(paths.commDir, `runtime-${hash}.sock`);
}

function getRuntimeLockFilePath(env: Record<string, string | undefined> = process.env): string {
  const paths = getCommStorePaths(env);
  fs.mkdirSync(paths.commDir, { recursive: true });
  return path.join(paths.commDir, 'authoritative-runtime.lock.json');
}

function getProjectLockFilePath(
  userId: string,
  projectId: string,
  env: Record<string, string | undefined> = process.env
): string {
  const safeUid = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safePid = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const paths = getCommStorePaths(env);
  const locksDir = path.join(paths.commDir, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });
  return path.join(locksDir, `scheduler.${safePid}.${safeUid}.lock.json`);
}

export function readRuntimeLock(
  env: Record<string, string | undefined> = process.env
): RuntimeLockRecord | null {
  const lockPath = getRuntimeLockFilePath(env);
  if (!fs.existsSync(lockPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<RuntimeLockRecord>;
    if (
      typeof raw.ownerId === 'string' &&
      typeof raw.pid === 'number' &&
      typeof raw.pipePath === 'string' &&
      typeof raw.expiresAtMs === 'number'
    ) {
      return raw as RuntimeLockRecord;
    }
    return null;
  } catch {
    return null;
  }
}

export function isRuntimeLockActive(
  record: RuntimeLockRecord | null,
  nowMs: number = Date.now()
): boolean {
  if (!record) return false;
  if (nowMs > record.expiresAtMs) return false;
  return isProcessAlive(record.pid);
}

/**
 * Single-owner OS-level runtime lease using atomic O_EXCL file creation.
 * Only one process may act as the authoritative DevBridge runtime for a given store.
 */
export class RuntimeOwnerLock {
  public readonly ownerId: string;
  public readonly pipePath: string;
  private readonly lockPath: string;
  private readonly hostKind: RuntimeLockRecord['hostKind'];
  private readonly leaseMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private held = false;

  public constructor(options: {
    env?: Record<string, string | undefined>;
    hostKind?: RuntimeLockRecord['hostKind'];
    leaseMs?: number;
    pipePath?: string;
  } = {}) {
    const env = options.env ?? process.env;
    this.ownerId = crypto.randomUUID();
    this.lockPath = getRuntimeLockFilePath(env);
    this.hostKind = options.hostKind ?? 'authoritative-runtime';
    this.leaseMs = Math.max(5_000, options.leaseMs ?? 20_000);
    this.pipePath = options.pipePath ?? resolveRuntimeIpcPath(env);
  }

  public isHeld(): boolean {
    return this.held;
  }

  public tryAcquire(): { acquired: boolean; existingOwner: RuntimeLockRecord | null } {
    if (this.held) {
      return { acquired: true, existingOwner: this.buildRecord() };
    }
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const record = this.buildRecord();
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        this.held = true;
        this.startHeartbeat();
        return { acquired: true, existingOwner: record };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw err;

        const existing = this.readCurrent();
        const now = Date.now();
        if (!existing) {
          try {
            const stat = fs.statSync(this.lockPath);
            if (now - stat.mtimeMs > 1_500) {
              fs.unlinkSync(this.lockPath);
              continue;
            }
          } catch {
            continue;
          }
          return { acquired: false, existingOwner: null };
        }
        if (now > existing.expiresAtMs || !isProcessAlive(existing.pid)) {
          try {
            fs.unlinkSync(this.lockPath);
            continue;
          } catch {
            continue;
          }
        }
        return { acquired: false, existingOwner: existing };
      }
    }

    return { acquired: false, existingOwner: this.readCurrent() };
  }

  public renew(): boolean {
    if (!this.held) return false;
    const current = this.readCurrent();
    if (!current || current.ownerId !== this.ownerId) {
      this.held = false;
      this.stopHeartbeat();
      return false;
    }
    const next = this.buildRecord(current.startedAt);
    const tmp = `${this.lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tmp, this.lockPath);
    return true;
  }

  public release(): void {
    this.stopHeartbeat();
    if (!this.held) return;
    this.held = false;
    try {
      const current = this.readCurrent();
      if (current && current.ownerId === this.ownerId) {
        fs.unlinkSync(this.lockPath);
      }
    } catch {
      // Lock file already removed or replaced
    }
  }

  private readCurrent(): RuntimeLockRecord | null {
    if (!fs.existsSync(this.lockPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')) as Partial<RuntimeLockRecord>;
      if (
        typeof raw.ownerId === 'string' &&
        typeof raw.pid === 'number' &&
        typeof raw.pipePath === 'string' &&
        typeof raw.expiresAtMs === 'number'
      ) {
        return raw as RuntimeLockRecord;
      }
      return null;
    } catch {
      return null;
    }
  }

  private buildRecord(startedAt?: string): RuntimeLockRecord {
    const now = Date.now();
    const iso = new Date(now).toISOString();
    return {
      ownerId: this.ownerId,
      pid: process.pid,
      hostKind: this.hostKind,
      pipePath: this.pipePath,
      startedAt: startedAt ?? iso,
      heartbeatAt: iso,
      expiresAtMs: now + this.leaseMs
    };
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const intervalMs = Math.max(1_000, Math.floor(this.leaseMs / 3));
    this.heartbeatTimer = setInterval(() => {
      this.renew();
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

/**
 * Cross-process single-scheduler lock for a specific user/project pair.
 * Prevents two MCP processes, native hosts, or tabs from scheduling duplicate work.
 */
export function acquireProjectSchedulerLock(
  userId: string,
  projectId: string,
  env: Record<string, string | undefined> = process.env,
  leaseMs: number = 60_000
): { acquired: boolean; release: () => void; renew: () => boolean; holder: ProjectLockRecord | null } {
  const lockPath = getProjectLockFilePath(userId, projectId, env);
  const lockId = crypto.randomUUID();
  const acquiredAt = new Date().toISOString();

  const writeRecord = (): ProjectLockRecord => ({
    lockId,
    pid: process.pid,
    userId,
    projectId,
    acquiredAt,
    expiresAtMs: Date.now() + leaseMs
  });

  const noop = () => {};
  let acquired = false;
  let holder: ProjectLockRecord | null = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rec = writeRecord();
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(rec)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      holder = rec;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<ProjectLockRecord>;
        const now = Date.now();
        if (
          typeof existing.pid === 'number' &&
          typeof existing.expiresAtMs === 'number' &&
          (now > existing.expiresAtMs || !isProcessAlive(existing.pid))
        ) {
          fs.unlinkSync(lockPath);
          continue;
        }
        holder = existing as ProjectLockRecord;
      } catch {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 1_500) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue;
        }
      }
      break;
    }
  }

  if (!acquired) {
    return { acquired: false, release: noop, renew: () => false, holder };
  }

  let released = false;
  return {
    acquired: true,
    holder,
    renew: () => {
      if (released) return false;
      try {
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<ProjectLockRecord>;
        if (cur.lockId !== lockId) {
          released = true;
          return false;
        }
        const next = writeRecord();
        const tmp = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600, encoding: 'utf8' });
        fs.renameSync(tmp, lockPath);
        return true;
      } catch {
        return false;
      }
    },
    release: () => {
      if (released) return;
      released = true;
      try {
        const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<ProjectLockRecord>;
        if (cur.lockId === lockId) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // already cleaned up
      }
    }
  };
}

