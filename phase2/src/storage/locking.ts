import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';

const lockFileSchema = z.object({
  lock_id: z.string().uuid(),
  pid: z.number().int().positive(),
  role: z.enum(['chatgpt', 'antigravity']),
  acquired_at: z.string(),
  expires_at_ms: z.number().int().positive()
});

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export interface StoreLockOptions {
  leaseMs?: number;
  timeoutMs?: number;
}

/**
 * Provides cross-process mutual exclusion on the shared store using OS-level
 * exclusive O_EXCL file creation ('wx'), bounded retries, and stale-lock recovery.
 */
export function withStoreLock<T>(
  lockFilePath: string,
  role: DevBridgeRole,
  fn: () => T,
  options: StoreLockOptions = {}
): T {
  const leaseMs = options.leaseMs ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 6_000;
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });

  const lockId = randomUUID();
  const startMs = Date.now();
  let acquired = false;

  while (Date.now() - startMs <= timeoutMs) {
    const now = Date.now();
    const record = {
      lock_id: lockId,
      pid: process.pid,
      role,
      acquired_at: new Date(now).toISOString(),
      expires_at_ms: now + leaseMs
    };

    try {
      const fd = fs.openSync(lockFilePath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      // Check if an existing lock is expired or belongs to a terminated process.
      try {
        const raw = fs.readFileSync(lockFilePath, 'utf8');
        const parsed = lockFileSchema.safeParse(JSON.parse(raw));
        const ageCheckMs = Date.now();
        if (!parsed.success) {
          const stat = fs.statSync(lockFilePath);
          if (ageCheckMs - stat.mtimeMs > 1_500) {
            fs.unlinkSync(lockFilePath);
            continue;
          }
        } else if (
          ageCheckMs > parsed.data.expires_at_ms ||
          (!isProcessAlive(parsed.data.pid) && ageCheckMs - Date.parse(parsed.data.acquired_at) > 500)
        ) {
          fs.unlinkSync(lockFilePath);
          continue;
        }
      } catch {
        // Ignore transient read/unlink races while competing cleanly
      }

      sleepSync(25);
    }
  }

  if (!acquired) {
    const err = new Error('Timed out waiting for shared-store lock.');
    (err as Error & { code: string }).code = 'STORE_LOCK_TIMEOUT';
    throw err;
  }

  try {
    return fn();
  } finally {
    try {
      const raw = fs.readFileSync(lockFilePath, 'utf8');
      const parsed = lockFileSchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.lock_id === lockId) {
        fs.unlinkSync(lockFilePath);
      }
    } catch {
      // Ignore cleanup race if lock already released or expired
    }
  }
}

