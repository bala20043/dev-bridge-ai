import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface IsolatedWorkspaceManifest {
  executionId: string;
  sourceRoot: string;
  isolatedRoot: string;
  isolatedWorkspace: string;
  copiedFiles: string[];
  skippedSensitiveFiles: string[];
  originalHashes: Record<string, string>;
  createdAt: string;
}

export interface SyncWorkspaceResult {
  ok: boolean;
  code?: 'CONCURRENT_USER_EDIT' | 'UNSAFE_PATH' | 'SYNC_FAILED';
  message?: string;
  added: string[];
  modified: string[];
  deleted: string[];
  skippedProtected: string[];
  rolledBack: boolean;
  postSyncHashes: Record<string, string>;
}

const DEFAULT_EXCLUDED_DIRS = new Set(['.git', '.cache', '.devbridge']);
const SENSITIVE_FILE_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^\.npmrc$/i,
  /credentials.*\.json$/i,
  /secrets?\.(json|ya?ml|toml|env)$/i
];
const LIVE_DB_RE = /\.(sqlite|sqlite3|db|db-wal|db-shm)$/i;

function isSensitiveOrProtectedRelPath(relPath: string, allowLiveDbCopy: boolean): boolean {
  const norm = relPath.replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  for (const part of parts) {
    if (DEFAULT_EXCLUDED_DIRS.has(part.toLowerCase())) return true;
  }
  const base = parts[parts.length - 1] ?? '';
  if (SENSITIVE_FILE_PATTERNS.some((re) => re.test(base))) return true;
  if (!allowLiveDbCopy && LIVE_DB_RE.test(base)) return true;
  return false;
}

export function isUnsafeWindowsPathSyntax(inputPath: string): string | null {
  if (!inputPath || inputPath.includes('\0')) return 'Path is empty or contains null byte.';
  if (/^\\\\[?.]\\/.test(inputPath)) return 'Device namespace path is not allowed.';
  if (/^\\\\[^\\]/.test(inputPath)) return 'UNC network path is not allowed.';
  // Allow single drive letter prefix like C:\ on Windows, reject any later colon (NTFS ADS).
  const withoutDrive = inputPath.replace(/^[A-Za-z]:[\\/]/, '');
  if (withoutDrive.includes(':')) return 'NTFS alternate data stream syntax is not allowed.';
  return null;
}

export function assertContainedRealPath(rootDir: string, candidatePath: string): string {
  const syntaxErr = isUnsafeWindowsPathSyntax(candidatePath);
  if (syntaxErr) {
    throw new Error(`UNSAFE_PATH: ${syntaxErr}`);
  }
  const realRoot = fs.realpathSync(rootDir);
  const abs = path.resolve(candidatePath);
  const relFromRoot = path.relative(realRoot, abs);
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`UNSAFE_PATH: Path escapes authorized root (${relFromRoot}).`);
  }
  // Check every existing ancestor for symlinks/junctions/reparse points.
  let cur = realRoot;
  for (const part of relFromRoot.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    if (fs.existsSync(cur)) {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`UNSAFE_PATH: Symbolic link or junction rejected at ${part}.`);
      }
      const realCur = fs.realpathSync(cur);
      const checkRel = path.relative(realRoot, realCur);
      if (checkRel.startsWith('..') || path.isAbsolute(checkRel)) {
        throw new Error(`UNSAFE_PATH: Reparse point escapes authorized root at ${part}.`);
      }
    }
  }
  return abs;
}

function sha256File(filePath: string): string {
  const h = createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

export function createIsolatedWorkspaceCopy(
  sourceRoot: string,
  options: {
    executionId?: string;
    tempBaseDir?: string;
    includeNodeModules?: boolean;
    allowLiveDbCopy?: boolean;
    maxFileBytes?: number;
  } = {}
): IsolatedWorkspaceManifest {
  const syntaxErr = isUnsafeWindowsPathSyntax(sourceRoot);
  if (syntaxErr) throw new Error(`UNSAFE_PATH: ${syntaxErr}`);
  const realSource = fs.realpathSync(sourceRoot);
  const executionId = options.executionId ?? `sbx-${randomUUID()}`;
  const tempBase = options.tempBaseDir ?? os.tmpdir();
  const isolatedRoot = path.join(tempBase, `devbridge-${executionId}`);
  const isolatedWorkspace = path.join(isolatedRoot, 'ws');
  fs.mkdirSync(isolatedWorkspace, { recursive: true });

  const copiedFiles: string[] = [];
  const skippedSensitiveFiles: string[] = [];
  const originalHashes: Record<string, string> = {};
  const maxBytes = options.maxFileBytes ?? 25 * 1024 * 1024;
  const includeNodeModules = Boolean(options.includeNodeModules);
  const allowLiveDbCopy = Boolean(options.allowLiveDbCopy);

  const walkCopy = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullSrc = path.join(dir, entry.name);
      const rel = path.relative(realSource, fullSrc).replace(/\\/g, '/');
      if (!includeNodeModules && entry.isDirectory() && entry.name.toLowerCase() === 'node_modules') {
        continue;
      }
      if (isSensitiveOrProtectedRelPath(rel, allowLiveDbCopy)) {
        skippedSensitiveFiles.push(rel);
        continue;
      }
      const lst = fs.lstatSync(fullSrc);
      if (lst.isSymbolicLink()) {
        skippedSensitiveFiles.push(rel);
        continue;
      }
      if (lst.isDirectory()) {
        const dstDir = path.join(isolatedWorkspace, rel);
        fs.mkdirSync(dstDir, { recursive: true });
        walkCopy(fullSrc);
      } else if (lst.isFile()) {
        if (lst.nlink > 1) {
          skippedSensitiveFiles.push(rel);
          continue;
        }
        if (lst.size > maxBytes) {
          skippedSensitiveFiles.push(rel);
          continue;
        }
        const dstFile = path.join(isolatedWorkspace, rel);
        fs.mkdirSync(path.dirname(dstFile), { recursive: true });
        fs.copyFileSync(fullSrc, dstFile);
        const h = sha256File(fullSrc);
        originalHashes[rel] = h;
        copiedFiles.push(rel);
      }
    }
  };

  walkCopy(realSource);

  return {
    executionId,
    sourceRoot: realSource,
    isolatedRoot,
    isolatedWorkspace,
    copiedFiles: copiedFiles.sort(),
    skippedSensitiveFiles: skippedSensitiveFiles.sort(),
    originalHashes,
    createdAt: new Date().toISOString()
  };
}

function collectSafeFiles(rootDir: string): { files: Record<string, string>; skippedProtected: string[] } {
  const realRoot = fs.realpathSync(rootDir);
  const files: Record<string, string> = {};
  const skippedProtected: string[] = [];

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(realRoot, full).replace(/\\/g, '/');
      if (entry.isDirectory() && entry.name.toLowerCase() === 'node_modules') continue;
      if (isSensitiveOrProtectedRelPath(rel, false)) {
        skippedProtected.push(rel);
        continue;
      }
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        skippedProtected.push(rel);
        continue;
      }
      if (lst.isDirectory()) {
        walk(full);
      } else if (lst.isFile()) {
        if (lst.nlink > 1) {
          skippedProtected.push(rel);
          continue;
        }
        files[rel] = sha256File(full);
      }
    }
  };

  walk(realRoot);
  return { files, skippedProtected };
}

/**
 * Transactionally synchronizes approved changes from the isolated workspace back to the
 * authorized project folder. Detects concurrent user edits and rolls back all changes
 * made by this operation if any step fails.
 */
export function syncIsolatedWorkspaceBack(
  manifest: IsolatedWorkspaceManifest,
  options: {
    allowDeletes?: boolean;
    failAfterWritesForTest?: number;
  } = {}
): SyncWorkspaceResult {
  const { files: isoFiles, skippedProtected } = collectSafeFiles(manifest.isolatedWorkspace);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  for (const [rel, isoHash] of Object.entries(isoFiles)) {
    if (!(rel in manifest.originalHashes)) {
      added.push(rel);
    } else if (manifest.originalHashes[rel] !== isoHash) {
      modified.push(rel);
    }
  }
  if (options.allowDeletes) {
    for (const rel of Object.keys(manifest.originalHashes)) {
      if (!(rel in isoFiles)) {
        deleted.push(rel);
      }
    }
  }

  // Detect unsafe target paths & concurrent user edits BEFORE mutating anything.
  for (const rel of [...added, ...modified, ...deleted]) {
    let targetPath: string;
    try {
      targetPath = assertContainedRealPath(manifest.sourceRoot, path.join(manifest.sourceRoot, rel));
    } catch (err) {
      return {
        ok: false,
        code: 'UNSAFE_PATH',
        message: err instanceof Error ? err.message : String(err),
        added,
        modified,
        deleted,
        skippedProtected,
        rolledBack: false,
        postSyncHashes: {}
      };
    }

    if (added.includes(rel) && fs.existsSync(targetPath)) {
      return {
        ok: false,
        code: 'CONCURRENT_USER_EDIT',
        message: `File ${rel} was created in the project folder during isolated execution.`,
        added,
        modified,
        deleted,
        skippedProtected,
        rolledBack: false,
        postSyncHashes: {}
      };
    }
    if (modified.includes(rel) || deleted.includes(rel)) {
      const expectedPrev = manifest.originalHashes[rel];
      const currentHash = fs.existsSync(targetPath) ? sha256File(targetPath) : null;
      if (currentHash !== expectedPrev) {
        return {
          ok: false,
          code: 'CONCURRENT_USER_EDIT',
          message: `File ${rel} was modified or deleted in the project folder during isolated execution.`,
          added,
          modified,
          deleted,
          skippedProtected,
          rolledBack: false,
          postSyncHashes: {}
        };
      }
    }
  }

  // Backup originals before writing so we can roll back atomically on error.
  const backups = new Map<string, Buffer | null>();
  const touched: string[] = [];
  let writes = 0;

  try {
    for (const rel of [...added, ...modified]) {
      const src = assertContainedRealPath(manifest.isolatedWorkspace, path.join(manifest.isolatedWorkspace, rel));
      const dst = assertContainedRealPath(manifest.sourceRoot, path.join(manifest.sourceRoot, rel));
      backups.set(dst, fs.existsSync(dst) ? fs.readFileSync(dst) : null);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      touched.push(dst);
      writes++;
      if (typeof options.failAfterWritesForTest === 'number' && writes >= options.failAfterWritesForTest) {
        throw new Error('Injected sync failure for transactional rollback test.');
      }
    }
    for (const rel of deleted) {
      const dst = assertContainedRealPath(manifest.sourceRoot, path.join(manifest.sourceRoot, rel));
      backups.set(dst, fs.existsSync(dst) ? fs.readFileSync(dst) : null);
      if (fs.existsSync(dst)) fs.unlinkSync(dst);
      touched.push(dst);
    }

    const postSyncHashes: Record<string, string> = {};
    for (const rel of [...added, ...modified]) {
      const dst = path.join(manifest.sourceRoot, rel);
      if (fs.existsSync(dst)) postSyncHashes[rel] = sha256File(dst);
    }
    return {
      ok: true,
      added: added.sort(),
      modified: modified.sort(),
      deleted: deleted.sort(),
      skippedProtected: skippedProtected.sort(),
      rolledBack: false,
      postSyncHashes
    };
  } catch (err) {
    // Roll back only files touched by this operation.
    for (let i = touched.length - 1; i >= 0; i--) {
      const dst = touched[i];
      const prev = backups.get(dst);
      try {
        if (prev === null || prev === undefined) {
          if (fs.existsSync(dst)) fs.unlinkSync(dst);
        } else {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, prev);
        }
      } catch {
        // best-effort rollback
      }
    }
    return {
      ok: false,
      code: 'SYNC_FAILED',
      message: err instanceof Error ? err.message : String(err),
      added,
      modified,
      deleted,
      skippedProtected,
      rolledBack: true,
      postSyncHashes: {}
    };
  }
}

export function cleanupIsolatedWorkspace(isolatedRoot: string): boolean {
  try {
    if (isolatedRoot && fs.existsSync(isolatedRoot)) {
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}

