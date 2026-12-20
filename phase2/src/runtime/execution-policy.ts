import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type PolicyEnforcementLevel =
  | 'os-sandbox-enforced'
  | 'post-exec-integrity-audit'
  | 'unavailable';

export interface ProtectedPathSnapshot {
  capturedAt: string;
  authorizedWorkspaceRoot: string;
  protectedRoots: string[];
  fileHashes: Record<string, string>;
  skippedLargeOrMissing: string[];
  totalFilesHashed: number;
}

export interface ExecutionPolicyAuditResult {
  enforcementLevel: PolicyEnforcementLevel;
  enforced: boolean;
  violated: boolean;
  checkedProtectedFiles: number;
  violatedPaths: string[];
  modifiedInsideWorkspace: string[];
  addedInsideWorkspace: string[];
  removedInsideWorkspace: string[];
  limitation: string;
  timestamp: string;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cache', 'tmp']);
const MAX_HASH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES_PER_ROOT = 500;

function hashFileSha256(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_HASH_FILE_BYTES) return null;
    const h = createHash('sha256');
    h.update(fs.readFileSync(filePath));
    return h.digest('hex');
  } catch {
    return null;
  }
}

function collectDirectoryHashes(
  rootDir: string,
  outHashes: Record<string, string>,
  skipped: string[],
  maxFiles = MAX_FILES_PER_ROOT
): void {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) {
    skipped.push(resolvedRoot);
    return;
  }
  const stat = fs.lstatSync(resolvedRoot);
  if (stat.isFile()) {
    const h = hashFileSha256(resolvedRoot);
    if (h) outHashes[resolvedRoot] = h;
    else skipped.push(resolvedRoot);
    return;
  }

  let count = 0;
  const walk = (dir: string) => {
    if (count >= maxFiles) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= maxFiles) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const full = path.join(dir, entry.name);
        const h = hashFileSha256(full);
        if (h) {
          outHashes[full] = h;
          count++;
        } else {
          skipped.push(full);
        }
      }
    }
  };

  walk(resolvedRoot);
}

/**
 * Captures an independent pre-execution SHA-256 baseline of protected paths
 * (DevBridge source/install dir, sibling project roots, sensitive config files)
 * and optionally the authorized workspace. Never relies on worker self-attestation.
 */
export function captureProtectedPathSnapshot(params: {
  authorizedWorkspaceRoot: string;
  protectedRoots: readonly string[];
  maxFilesPerRoot?: number;
}): ProtectedPathSnapshot {
  const resolvedWs = path.resolve(params.authorizedWorkspaceRoot);
  const resolvedProtected = params.protectedRoots
    .map((p) => path.resolve(p))
    .filter((p) => p.toLowerCase() !== resolvedWs.toLowerCase());

  const fileHashes: Record<string, string> = {};
  const skippedLargeOrMissing: string[] = [];
  for (const root of resolvedProtected) {
    collectDirectoryHashes(root, fileHashes, skippedLargeOrMissing, params.maxFilesPerRoot ?? MAX_FILES_PER_ROOT);
  }

  return {
    capturedAt: new Date().toISOString(),
    authorizedWorkspaceRoot: resolvedWs,
    protectedRoots: resolvedProtected,
    fileHashes,
    skippedLargeOrMissing,
    totalFilesHashed: Object.keys(fileHashes).length
  };
}

/**
 * Verifies post-execution integrity of all protected paths independently from disk.
 * Reports exact modified/added/removed paths outside the authorized workspace.
 *
 * NOTE: On Windows without an elevated AppContainer / separate OS user / container sandbox,
 * this provides independent **post-execution tamper detection** (`post-exec-integrity-audit`),
 * NOT kernel-level pre-execution write prevention (`os-sandbox-enforced`).
 */
export function verifyProtectedPathSnapshot(
  baseline: ProtectedPathSnapshot,
  workspaceBeforeHashes?: Record<string, string>
): ExecutionPolicyAuditResult {
  const currentProtectedHashes: Record<string, string> = {};
  const skipped: string[] = [];
  for (const root of baseline.protectedRoots) {
    collectDirectoryHashes(root, currentProtectedHashes, skipped);
  }

  const violatedPaths: string[] = [];
  for (const [file, prevHash] of Object.entries(baseline.fileHashes)) {
    const nextHash = currentProtectedHashes[file];
    if (nextHash !== prevHash) {
      violatedPaths.push(file);
    }
  }
  for (const file of Object.keys(currentProtectedHashes)) {
    if (!(file in baseline.fileHashes)) {
      violatedPaths.push(file);
    }
  }

  const modifiedInsideWorkspace: string[] = [];
  const addedInsideWorkspace: string[] = [];
  const removedInsideWorkspace: string[] = [];
  if (workspaceBeforeHashes) {
    const wsAfter: Record<string, string> = {};
    const wsSkipped: string[] = [];
    collectDirectoryHashes(baseline.authorizedWorkspaceRoot, wsAfter, wsSkipped, 1000);
    for (const [file, prevHash] of Object.entries(workspaceBeforeHashes)) {
      if (!(file in wsAfter)) {
        removedInsideWorkspace.push(path.relative(baseline.authorizedWorkspaceRoot, file).replace(/\\/g, '/'));
      } else if (wsAfter[file] !== prevHash) {
        modifiedInsideWorkspace.push(path.relative(baseline.authorizedWorkspaceRoot, file).replace(/\\/g, '/'));
      }
    }
    for (const file of Object.keys(wsAfter)) {
      if (!(file in workspaceBeforeHashes)) {
        addedInsideWorkspace.push(path.relative(baseline.authorizedWorkspaceRoot, file).replace(/\\/g, '/'));
      }
    }
  }

  const hasBaselineCoverage = baseline.totalFilesHashed > 0;
  return {
    enforcementLevel: hasBaselineCoverage ? 'post-exec-integrity-audit' : 'unavailable',
    enforced: hasBaselineCoverage && violatedPaths.length === 0,
    violated: violatedPaths.length > 0,
    checkedProtectedFiles: baseline.totalFilesHashed,
    violatedPaths: violatedPaths.sort(),
    modifiedInsideWorkspace: modifiedInsideWorkspace.sort(),
    addedInsideWorkspace: addedInsideWorkspace.sort(),
    removedInsideWorkspace: removedInsideWorkspace.sort(),
    limitation:
      'Windows user-level Node processes share the same OS user token; this audit provides independent SHA-256 tamper detection, NOT kernel-level write prevention (AppContainer/separate OS user sandbox required for preventive OS isolation).',
    timestamp: new Date().toISOString()
  };
}

