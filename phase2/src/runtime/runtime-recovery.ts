import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getCommStorePaths } from '../storage/shared-store.js';
import { isProcessAlive } from './runtime-lock.js';

export const STORE_SCHEMA_VERSION = 2;

export interface MigrationReport {
  ok: boolean;
  fromVersion: number;
  toVersion: number;
  backupDir: string | null;
  migratedFiles: string[];
  preservedUnknownFiles: string[];
  cleanedDeadMarkers: number;
  skippedAlreadyMigrated: boolean;
  errors: string[];
}

interface MigrationMeta {
  schemaVersion: number;
  migratedAt: string;
  migratedFromVersion: number;
  backupDir: string | null;
  sourceFiles: string[];
  checksum: string;
}

/**
 * Cleans inflight worker marker files whose owning PID is no longer alive.
 * Leaves active markers and unparseable files intact for explicit recovery.
 */
export function cleanupDeadInflightMarkers(
  env: Record<string, string | undefined> = process.env
): number {
  const paths = getCommStorePaths(env);
  if (!fs.existsSync(paths.commDir)) return 0;
  let cleaned = 0;
  for (const entry of fs.readdirSync(paths.commDir)) {
    if (!entry.startsWith('inflight.') || !entry.endsWith('.json')) continue;
    const full = path.join(paths.commDir, entry);
    try {
      const raw = JSON.parse(fs.readFileSync(full, 'utf8')) as { pid?: number };
      if (typeof raw.pid === 'number' && raw.pid > 0 && !isProcessAlive(raw.pid)) {
        fs.rmSync(full, { force: true });
        cleaned += 1;
      }
    } catch {
      // Leave corrupt marker for explicit recovery inspection
    }
  }
  return cleaned;
}

/**
 * Versioned, atomic, idempotent migration from legacy LocalBridgeServer stores
 * (v1 JSON files in DEVBRIDGE_STORE_DIR/comm) to unified backend store format (v2).
 *
 * Guarantees:
 * - Creates a protected timestamped backup before making any change.
 * - Preserves all existing workspaces, connection preferences, logs, and unknown files/fields.
 * - Validates every migrated JSON file before committing the migration marker.
 * - Never deletes or resets user project data.
 */
export function runVersionedStoreMigration(
  env: Record<string, string | undefined> = process.env
): MigrationReport {
  const paths = getCommStorePaths(env);
  const report: MigrationReport = {
    ok: true,
    fromVersion: 1,
    toVersion: STORE_SCHEMA_VERSION,
    backupDir: null,
    migratedFiles: [],
    preservedUnknownFiles: [],
    cleanedDeadMarkers: 0,
    skippedAlreadyMigrated: false,
    errors: []
  };

  if (!fs.existsSync(paths.commDir)) {
    fs.mkdirSync(paths.commDir, { recursive: true });
    fs.mkdirSync(paths.backupDir, { recursive: true });
    const meta: MigrationMeta = {
      schemaVersion: STORE_SCHEMA_VERSION,
      migratedAt: new Date().toISOString(),
      migratedFromVersion: 0,
      backupDir: null,
      sourceFiles: [],
      checksum: crypto.createHash('sha256').update('empty-v2').digest('hex')
    };
    fs.writeFileSync(
      path.join(paths.commDir, 'store-meta.json'),
      `${JSON.stringify(meta, null, 2)}\n`,
      { mode: 0o600, encoding: 'utf8' }
    );
    return report;
  }

  const metaPath = path.join(paths.commDir, 'store-meta.json');
  if (fs.existsSync(metaPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<MigrationMeta>;
      if (typeof existing.schemaVersion === 'number' && existing.schemaVersion >= STORE_SCHEMA_VERSION) {
        report.fromVersion = existing.schemaVersion;
        report.skippedAlreadyMigrated = true;
        report.cleanedDeadMarkers = cleanupDeadInflightMarkers(env);
        return report;
      }
      if (typeof existing.schemaVersion === 'number') {
        report.fromVersion = existing.schemaVersion;
      }
    } catch {
      // Proceed cautiously with backup
    }
  }

  const entries = fs.readdirSync(paths.commDir, { withFileTypes: true });
  const jsonFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.json') && e.name !== 'store-meta.json');

  // Step 1: Protected backup before touching anything
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(paths.backupDir, `migration-v${report.fromVersion}-to-v${STORE_SCHEMA_VERSION}-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true });
  report.backupDir = backupDir;

  const checksum = crypto.createHash('sha256');
  const knownPrefixes = ['paired-workspaces.', 'connection-prefs.', 'inflight.'];

  for (const file of jsonFiles) {
    const src = path.join(paths.commDir, file.name);
    const dst = path.join(backupDir, file.name);
    try {
      const raw = fs.readFileSync(src);
      fs.writeFileSync(dst, raw, { mode: 0o600 });
      checksum.update(file.name);
      checksum.update(raw);

      // Validate JSON readability without altering or discarding unknown fields
      const parsed = JSON.parse(raw.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        report.errors.push(`Non-object JSON preserved without modification: ${file.name}`);
        report.preservedUnknownFiles.push(file.name);
        continue;
      }
      const isKnown = knownPrefixes.some((p) => file.name.startsWith(p));
      if (!isKnown) {
        report.preservedUnknownFiles.push(file.name);
      } else {
        // Add non-destructive schema metadata only if absent, preserving all unknown keys verbatim
        const record = parsed as Record<string, unknown>;
        if (!('schemaVersion' in record)) {
          const next = { ...record, schemaVersion: STORE_SCHEMA_VERSION, migratedFrom: 'legacy-http-bridge-v1' };
          const tmp = `${src}.${process.pid}.${crypto.randomUUID()}.tmp`;
          fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, encoding: 'utf8' });
          fs.renameSync(tmp, src);
        }
        report.migratedFiles.push(file.name);
      }
    } catch (err) {
      report.errors.push(`Failed validating ${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Backup existing logs directory metadata check (never modify NDJSON history)
  const logsDir = path.join(paths.commDir, 'logs');
  if (fs.existsSync(logsDir)) {
    const logBackupDir = path.join(backupDir, 'logs');
    fs.mkdirSync(logBackupDir, { recursive: true });
    for (const logFile of fs.readdirSync(logsDir)) {
      const src = path.join(logsDir, logFile);
      if (fs.statSync(src).isFile()) {
        fs.copyFileSync(src, path.join(logBackupDir, logFile));
      }
    }
  }

  report.cleanedDeadMarkers = cleanupDeadInflightMarkers(env);

  // Step 2: Commit migration metadata atomically
  if (report.errors.length === 0) {
    const meta: MigrationMeta = {
      schemaVersion: STORE_SCHEMA_VERSION,
      migratedAt: new Date().toISOString(),
      migratedFromVersion: report.fromVersion,
      backupDir,
      sourceFiles: jsonFiles.map((f) => f.name),
      checksum: checksum.digest('hex')
    };
    const tmpMeta = `${metaPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpMeta, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tmpMeta, metaPath);
  } else {
    report.ok = false;
  }

  return report;
}

