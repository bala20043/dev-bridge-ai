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

/**
 * Commits data to primaryPath and maintains a rolling backup snapshot at backupPath
 * so an interrupted write never destroys both copies.
 */
export function writeJsonAtomicWithBackup(
  primaryPath: string,
  backupPath: string,
  data: unknown
): void {
  if (fs.existsSync(primaryPath)) {
    try {
      const priorRaw = fs.readFileSync(primaryPath, 'utf8');
      JSON.parse(priorRaw);
      writeJsonAtomic(backupPath, JSON.parse(priorRaw));
    } catch {
      // If current primary is already invalid/unreadable, skip overwriting good backup
    }
  }
  writeJsonAtomic(primaryPath, data);
  writeJsonAtomic(backupPath, data);
}

/**
 * Cleans orphaned .tmp files older than maxAgeMs left by interrupted writers.
 */
export function cleanupStaleTempFiles(dirPath: string, maxAgeMs = 60_000): number {
  if (!fs.existsSync(dirPath)) return 0;
  let removed = 0;
  const cutoff = Date.now() - maxAgeMs;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue;
    const full = path.join(dirPath, entry.name);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs < cutoff) {
        fs.unlinkSync(full);
        removed += 1;
      }
    } catch {
      // Ignore concurrent deletion
    }
  }
  return removed;
}

export type RecoveredReadResult<T> =
  | { status: 'found'; data: T }
  | { status: 'recovered'; data: T; quarantineFile?: string }
  | { status: 'missing' }
  | { status: 'corrupted'; reason: string }
  | { status: 'access_error'; code: string; message: string };

/**
 * Reads primaryPath with schema validation, automatically recovering from backupPath
 * if primaryPath was truncated, missing after rename failure, or schema-corrupted.
 */
export function readJsonWithRecovery<T>(
  primaryPath: string,
  backupPath: string,
  schema: ZodType<T>,
  onRecover?: (info: { reason: string; quarantineFile?: string }) => void
): RecoveredReadResult<T> {
  const primary = readJsonSafe(primaryPath, schema);
  if (primary.status === 'found') {
    return primary;
  }
  if (primary.status === 'access_error') {
    return primary;
  }

  const backup = readJsonSafe(backupPath, schema);
  if (backup.status === 'found') {
    let quarantineFile: string | undefined;
    if (primary.status === 'corrupted' && fs.existsSync(primaryPath)) {
      quarantineFile = path.join(
        path.dirname(backupPath),
        `${path.basename(primaryPath)}.corrupt.${Date.now()}.json`
      );
      try {
        fs.renameSync(primaryPath, quarantineFile);
      } catch {
        quarantineFile = undefined;
      }
    }
    writeJsonAtomic(primaryPath, backup.data);
    onRecover?.({
      reason: primary.status === 'corrupted' ? primary.reason : 'Primary file missing while backup existed',
      quarantineFile
    });
    return { status: 'recovered', data: backup.data, quarantineFile };
  }

  return primary;
}

