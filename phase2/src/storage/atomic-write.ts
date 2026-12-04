import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ZodType } from 'zod';

const RETRYABLE_WIN_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Atomically writes JSON to disk using write + fsync + close + rename.
 * Ensures an interrupted write leaves either the prior file or a valid new file.
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = path.join(
    dir,
    `${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`
  );
  const encoded = `${JSON.stringify(data, null, 2)}\n`;

  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, encoded, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (attempt < maxAttempts && code && RETRYABLE_WIN_CODES.has(code)) {
          sleepSync(attempt * 20);
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close cleanup failure
      }
    }
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore temp unlink failure
      }
    }
  }
}

export type SafeReadResult<T> =
  | { status: 'found'; data: T }
  | { status: 'missing' }
  | { status: 'corrupted'; reason: string }
  | { status: 'access_error'; code: string; message: string };

/**
 * Safely reads and schema-validates a JSON file without leaking raw IO errors silently.
 */
export function readJsonSafe<T>(filePath: string, schema: ZodType<T>): SafeReadResult<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return {
      status: 'access_error',
      code: nodeErr.code || 'IO_ERROR',
      message: nodeErr.message || 'Failed to read JSON file'
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    return {
      status: 'corrupted',
      reason: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    return {
      status: 'corrupted',
      reason: `Schema validation failed: ${validated.error.issues.map((i) => i.message).join('; ')}`
    };
  }

  return { status: 'found', data: validated.data };
}

