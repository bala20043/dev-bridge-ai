import fs from 'node:fs';
import path from 'node:path';

export interface ProtectedSensitivePath {
  label: string;
  path: string;
  required: boolean;
}

export interface WorkerRollbackRecord {
  version: 1;
  createdAt: string;
  accountName: string;
  workerSid: string | null;
  accountCreatedByDevBridge: boolean;
  modifiedPaths: Array<{
    path: string;
    previousSddl: string;
    action: 'added_deny_ace' | 'created_workspace';
  }>;
  firewallRulesCreated: string[];
  notes: string[];
}

export interface WorkerIsolationEvaluation {
  personalFilesProtected: boolean;
  credentialProtectionVerified: boolean;
  networkLoopbackBlocked: boolean;
  mcpIsolated: boolean;
  unprotectedPaths: string[];
  limitations: string[];
}

/**
 * Returns the narrowly scoped sensitive paths under the main user profile
 * that must be protected from the dedicated worker SID — avoiding blind
 * recursive Deny rules across unrelated system folders.
 */
export function buildNarrowProtectedPaths(params: {
  mainUserProfile: string;
  devBridgeSourceDir?: string;
  devBridgeInstallDir?: string;
  extraProjectDirs?: readonly string[];
}): ProtectedSensitivePath[] {
  const home = path.resolve(params.mainUserProfile);
  const paths: ProtectedSensitivePath[] = [
    { label: 'Documents', path: path.join(home, 'Documents'), required: true },
    { label: 'Downloads', path: path.join(home, 'Downloads'), required: true },
    { label: 'Desktop', path: path.join(home, 'Desktop'), required: true },
    { label: 'Edge User Data', path: path.join(home, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'), required: true },
    { label: 'Chrome User Data', path: path.join(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'), required: false },
    { label: 'Personal .gemini', path: path.join(home, '.gemini'), required: true },
    { label: 'Personal .codex', path: path.join(home, '.codex'), required: true },
    { label: 'Personal .ssh', path: path.join(home, '.ssh'), required: false }
  ];
  if (params.devBridgeSourceDir) {
    paths.push({ label: 'DevBridge Source', path: path.resolve(params.devBridgeSourceDir), required: true });
  }
  if (params.devBridgeInstallDir) {
    paths.push({ label: 'DevBridge Install', path: path.resolve(params.devBridgeInstallDir), required: true });
  }
  for (const extra of params.extraProjectDirs ?? []) {
    paths.push({ label: `Project (${path.basename(extra)})`, path: path.resolve(extra), required: true });
  }
  return paths;
}

/**
 * Rejects symlink, junction, traversal, drive-escape, and ADS paths inside a
 * worker disposable workspace.
 */
export function isWorkerWorkspacePathSafe(workspaceRoot: string, candidatePath: string): {
  safe: boolean;
  reason?: string;
} {
  if (!candidatePath || candidatePath.includes('\0')) {
    return { safe: false, reason: 'Empty or NUL-containing path.' };
  }
  if (candidatePath.includes(':') && !/^[A-Za-z]:[\\/]/.test(candidatePath)) {
    return { safe: false, reason: 'Windows Alternate Data Stream syntax rejected.' };
  }
  const absRoot = path.resolve(workspaceRoot);
  const absCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(absRoot, candidatePath);
  const rel = path.relative(absRoot, absCandidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { safe: false, reason: 'Path escapes disposable worker workspace.' };
  }
  try {
    const realRoot = fs.realpathSync(absRoot);
    let cur = realRoot;
    for (const part of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, part);
      if (!fs.existsSync(cur)) break;
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return { safe: false, reason: `Symbolic link or junction rejected at "${part}".` };
      }
      const realCur = fs.realpathSync(cur);
      const realRel = path.relative(realRoot, realCur);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        return { safe: false, reason: `Reparse target escapes workspace at "${part}".` };
      }
    }
  } catch {
    return { safe: false, reason: 'Unable to verify real path containment.' };
  }
  return { safe: true };
}

/**
 * Honest evaluator of dedicated worker isolation.
 * Never claims credentialProtectionVerified=true solely because a separate
 * Windows user account exists, because agy.exe tools inside the worker profile
 * still share the worker's own OS user token.
 */
export function evaluateWorkerIsolationStatus(params: {
  workerInstalled: boolean;
  workerIsStandardUser: boolean;
  verifiedBlockedPaths: readonly string[];
  requiredProtectedPaths: readonly string[];
  loopbackFirewallVerified: boolean;
  workerMcpServerCount: number;
  agySelfCredentialIsolationProven: boolean;
}): WorkerIsolationEvaluation {
  const blockedSet = new Set(params.verifiedBlockedPaths.map((p) => path.resolve(p).toLowerCase()));
  const unprotectedPaths = params.requiredProtectedPaths.filter(
    (p) => !blockedSet.has(path.resolve(p).toLowerCase())
  );
  const personalFilesProtected =
    params.workerInstalled && params.workerIsStandardUser && unprotectedPaths.length === 0;
  const mcpIsolated = params.workerInstalled && params.workerMcpServerCount === 0;
  const credentialProtectionVerified =
    params.workerInstalled && params.agySelfCredentialIsolationProven === true;

  const limitations: string[] = [];
  if (!params.workerInstalled) {
    limitations.push('DevBridgeWorker standard Windows account is not provisioned yet.');
  }
  if (unprotectedPaths.length > 0) {
    limitations.push(`${unprotectedPaths.length} sensitive main-user path(s) have not been verified as denied to the worker SID.`);
  }
  if (!params.loopbackFirewallVerified) {
    limitations.push('Outbound loopback/LAN firewall restriction for the worker SID is not yet verified.');
  }
  if (!params.agySelfCredentialIsolationProven) {
    limitations.push(
      'agy.exe 1.6.4 tools inside the worker profile share the worker OS user token; self-credential isolation cannot be guaranteed by a separate Windows account alone.'
    );
  }
  limitations.push('Official Google OAuth/generation requires outbound HTTPS connectivity to Google endpoints.');

  return {
    personalFilesProtected,
    credentialProtectionVerified,
    networkLoopbackBlocked: params.loopbackFirewallVerified,
    mcpIsolated,
    unprotectedPaths,
    limitations
  };
}

export function createEmptyRollbackRecord(accountName = 'DevBridgeWorker'): WorkerRollbackRecord {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    accountName,
    workerSid: null,
    accountCreatedByDevBridge: false,
    modifiedPaths: [],
    firewallRulesCreated: [],
    notes: ['Rollback record created prior to any Windows modification.']
  };
}

