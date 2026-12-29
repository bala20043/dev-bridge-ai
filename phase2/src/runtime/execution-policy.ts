import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type PolicyEnforcementLevel =
  | 'os-sandbox-enforced'
  | 'post-exec-integrity-audit'
  | 'unavailable';

export type TrustedEnforcementLevel =
  | 'OS_SANDBOX_ENFORCED'
  | 'POST_EXEC_INTEGRITY_AUDIT'
  | 'UNSUPPORTED'
  | 'VIOLATION'
  | 'UNVERIFIED';

export interface ExecutionPolicyEvidence {
  policyVersion: '1.0';
  enforcementMechanism: string;
  enforcementLevel: TrustedEnforcementLevel;
  executionId: string;
  projectId: string;
  taskId: string;
  attemptNumber: number;
  briefRevision: number;
  briefHash: string;
  authorizedWorkspaceId: string;
  protectedRootIds: string[];
  isolationInitResult: 'ok' | 'unsupported' | 'failed';
  processTreeEnforcementResult: 'ok' | 'unsupported' | 'failed';
  startedAt: string;
  endedAt: string;
  postExecAudit: ExecutionPolicyAuditResult | null;
  violationCount: number;
  violationDetails: string[];
  cleanupConfirmed: boolean;
  evidenceProducerIdentity: 'devbridge-backend-policy-engine/1.0';
}

const TRUSTED_POLICY_EVIDENCE_OBJECTS = new WeakSet<object>();

/**
 * Mints a trusted backend-produced ExecutionPolicyEvidence object registered in a
 * process-local WeakSet. Forged JSON objects (even copying evidenceProducerIdentity)
 * cannot forge runtime provenance for OS_SANDBOX_ENFORCED checks.
 */
export function createTrustedPolicyEvidence(
  fields: Omit<ExecutionPolicyEvidence, 'policyVersion' | 'evidenceProducerIdentity'>
): ExecutionPolicyEvidence {
  const ev: ExecutionPolicyEvidence = Object.freeze({
    policyVersion: '1.0' as const,
    ...fields,
    evidenceProducerIdentity: 'devbridge-backend-policy-engine/1.0' as const
  });
  TRUSTED_POLICY_EVIDENCE_OBJECTS.add(ev);
  return ev;
}

export function isTrustedPolicyEvidenceInstance(candidate: unknown): boolean {
  return Boolean(candidate && typeof candidate === 'object' && TRUSTED_POLICY_EVIDENCE_OBJECTS.has(candidate as object));
}

export interface WindowsIsolationCapability {
  platform: string;
  osSandboxAvailable: boolean;
  postExecIntegrityAuditAvailable: boolean;
  enforcementLevel: TrustedEnforcementLevel;
  reason: string;
  mechanism?: string;
  launcherPath?: string | null;
}

let _nativeProbeFn: ((opts?: { bypassCache?: boolean; launcherPathOverride?: string | null }) => {
  osSandboxAvailable: boolean;
  mechanism: string;
  launcherPath: string | null;
  reason: string;
}) | null = null;

export function registerNativeSandboxProbe(
  fn: typeof _nativeProbeFn
): void {
  _nativeProbeFn = fn;
}

export function probeWindowsIsolationCapability(options?: {
  bypassCache?: boolean;
  launcherPathOverride?: string | null;
}): WindowsIsolationCapability {
  const isWin = process.platform === 'win32';
  if (isWin && _nativeProbeFn) {
    const probed = _nativeProbeFn(options);
    if (probed.osSandboxAvailable) {
      return {
        platform: process.platform,
        osSandboxAvailable: true,
        postExecIntegrityAuditAvailable: true,
        enforcementLevel: 'OS_SANDBOX_ENFORCED',
        mechanism: probed.mechanism,
        launcherPath: probed.launcherPath,
        reason: probed.reason
      };
    }
    return {
      platform: process.platform,
      osSandboxAvailable: false,
      postExecIntegrityAuditAvailable: true,
      enforcementLevel: 'POST_EXEC_INTEGRITY_AUDIT',
      mechanism: probed.mechanism,
      launcherPath: probed.launcherPath,
      reason: probed.reason
    };
  }
  return {
    platform: process.platform,
    osSandboxAvailable: false,
    postExecIntegrityAuditAvailable: true,
    enforcementLevel: 'POST_EXEC_INTEGRITY_AUDIT',
    reason: isWin
      ? 'Windows 11 user-level processes share the same user token; independent SHA-256 post-execution integrity auditing is available, but kernel-level preventive write isolation (OS_SANDBOX_ENFORCED) for arbitrary AI CLIs is unsupported without an elevated AppContainer or separate OS user sandbox.'
      : 'Independent SHA-256 post-execution integrity auditing is available; preventive OS sandbox is not configured.'
  };
}

/**
 * Validates trusted backend-produced execution policy evidence bound strictly to the exact
 * execution attempt, task, workspace, brief revision, and brief hash.
 * Never accepts worker self-attestation or evidence from another attempt/workspace/revision.
 */
export function validateTrustedPolicyEvidence(
  candidate: unknown,
  expected: {
    projectId: string;
    taskId: string;
    attemptNumber: number;
    briefRevision: number;
    briefHash: string;
    authorizedWorkspaceId: string;
    requirePreventiveSandbox?: boolean;
  }
): { valid: boolean; reason: string; level: TrustedEnforcementLevel } {
  if (!candidate || typeof candidate !== 'object') {
    return { valid: false, reason: 'Missing execution policy evidence.', level: 'UNVERIFIED' };
  }
  const ev = candidate as Partial<ExecutionPolicyEvidence>;
  if (ev.evidenceProducerIdentity !== 'devbridge-backend-policy-engine/1.0') {
    return { valid: false, reason: 'Untrusted evidence producer identity rejected.', level: 'UNVERIFIED' };
  }
  if (ev.projectId !== expected.projectId || ev.taskId !== expected.taskId) {
    return { valid: false, reason: 'Policy evidence does not match project/task identity.', level: 'UNVERIFIED' };
  }
  if (ev.attemptNumber !== expected.attemptNumber || ev.briefRevision !== expected.briefRevision) {
    return { valid: false, reason: 'Policy evidence does not match current attempt or brief revision.', level: 'UNVERIFIED' };
  }
  if (!ev.briefHash || ev.briefHash.toLowerCase() !== expected.briefHash.toLowerCase()) {
    return { valid: false, reason: 'Policy evidence brief hash mismatch.', level: 'UNVERIFIED' };
  }
  if (ev.authorizedWorkspaceId !== expected.authorizedWorkspaceId) {
    return { valid: false, reason: 'Policy evidence workspace mismatch.', level: 'UNVERIFIED' };
  }
  if (ev.isolationInitResult === 'failed' || ev.violationCount && ev.violationCount > 0 || ev.enforcementLevel === 'VIOLATION') {
    return { valid: false, reason: 'Policy evidence recorded isolation failure or violation.', level: 'VIOLATION' };
  }
  if (expected.requirePreventiveSandbox) {
    if (ev.enforcementLevel !== 'OS_SANDBOX_ENFORCED') {
      return {
        valid: false,
        reason: 'UNSUPPORTED_MANDATORY_CHECK: Preventive OS sandbox enforcement (OS_SANDBOX_ENFORCED) is required; post-execution integrity audit alone cannot prove no unauthorized writes occurred.',
        level: ev.enforcementLevel ?? 'UNSUPPORTED'
      };
    }
    if (!TRUSTED_POLICY_EVIDENCE_OBJECTS.has(candidate as object)) {
      return {
        valid: false,
        reason: 'UNTRUSTED_POLICY_EVIDENCE: OS_SANDBOX_ENFORCED claim lacks process-local trusted runtime provenance (forged/external JSON rejected).',
        level: 'UNVERIFIED'
      };
    }
  }
  return { valid: true, reason: 'Policy evidence validated.', level: ev.enforcementLevel ?? 'UNVERIFIED' };
}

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

