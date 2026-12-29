import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { DevBridgeRole } from '../common/config.js';
import { workspaceMatchesProject } from './workspace-binding.js';
import { guardRestrictedTargets } from '../runtime/restricted-actions.js';
import { runInWindowsSandboxAsync } from '../runtime/isolation-manager.js';
import {
  isUnsafeProposalPath,
  MAX_PROPOSAL_FILE_BYTES,
  MAX_PROPOSAL_FILES,
  PROPOSAL_SCHEMA_VERSION,
  validateAndPromoteProposal
} from '../runtime/proposal-pipeline.js';
import { resolveSharedStoreLocation } from '../storage/shared-store-path.js';
import { appendEvent, mutateCommStore, readCommStoreSnapshot } from '../storage/shared-store.js';
import { computeWorkspaceSourceFingerprint } from '../verification/index.js';
import { resolveAuthorizedProject } from './project-service.js';
import {
  DEFAULT_PROJECT_ID,
  DevBridgeDomainError,
  MAX_TEXT_LEN,
  safeIdSchema,
  safeRelativeFilePathSchema
} from './schemas.js';
import { expireStaleTaskClaims } from './task-state-machine.js';

export const proposalFileChangeSchema = z
  .object({
    path: safeRelativeFilePathSchema,
    operation: z.enum(['write', 'delete']),
    content: z.string().max(MAX_PROPOSAL_FILE_BYTES).optional(),
    expected_original_hash: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{64}$/, 'expected_original_hash must be a 64-character SHA-256 hex digest.')
      .optional()
  })
  .strict();

export const submitCodeProposalInputSchema = z
  .object({
    project_id: safeIdSchema.optional().describe('Target authorized project ID'),
    task_id: safeIdSchema,
    proposal_id: safeIdSchema.describe('Unique idempotency identifier for this proposal'),
    brief_revision: z.number().int().positive(),
    brief_hash: z.string().trim().min(1).max(128),
    source_fingerprint: z.string().trim().min(1).max(128),
    requirement_ids: z.array(safeIdSchema).max(200).optional(),
    implementation_summary: z.string().trim().min(1).max(MAX_TEXT_LEN),
    proposed_files: z.array(proposalFileChangeSchema).min(1).max(MAX_PROPOSAL_FILES),
    test_file: safeRelativeFilePathSchema
      .optional()
      .describe('Optional workspace-relative .test.cjs/.test.js file executed by node inside Windows AppContainer')
  })
  .strict();

export type SubmitCodeProposalInput = z.infer<typeof submitCodeProposalInputSchema>;

interface StoredProposalReceipt {
  proposal_id: string;
  project_id: string;
  task_id: string;
  attempt_number: number;
  payload_hash: string;
  response: Record<string, unknown>;
  recorded_at: string;
}

const RECEIPTS_FILENAME = 'proposal-receipts.json';

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function computeWorkspaceFingerprint(dir: string): string {
  return computeWorkspaceSourceFingerprint(dir);
}

function loadProposalReceipts(storeDir: string): Record<string, StoredProposalReceipt> {
  const file = path.join(storeDir, RECEIPTS_FILENAME);
  if (!fs.existsSync(file)) return Object.create(null);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error();
    return Object.assign(Object.create(null), raw);
  } catch {
    throw new DevBridgeDomainError('CORRUPTED_STORE', 'Preserving unreadable proposal receipts.');
  }
}

function saveProposalReceipt(storeDir: string, receipt: StoredProposalReceipt): void {
  fs.mkdirSync(storeDir, { recursive: true });
  const file = path.join(storeDir, RECEIPTS_FILENAME);
  const all = loadProposalReceipts(storeDir);
  all[receipt.proposal_id] = receipt;
  const keys = Object.keys(all);
  if (keys.length > 500) {
    for (const old of keys.slice(0, keys.length - 500)) delete all[old];
  }
  const tmp = `${file}.tmp-${randomUUID()}`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function sanitizeFeedback(text: string): string {
  return text
    .replace(/(sk-|axg_|ghp_|AIza)[A-Za-z0-9._-]{8,}/g, '[REDACTED]')
    .slice(0, 2000)
    .trim();
}

function isProtectedOrCredentialFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  return (
    /(^|\/)\.env($|\.)/.test(norm) ||
    /(^|\/)(\.ssh|\.gemini|\.codex|\.git)(\/|$)/.test(norm) ||
    /(^|\/)(id_rsa|id_ed25519|credentials\.json|settings\.json|mcp_config\.json)$/.test(norm) ||
    /\.(pem|key|pfx|p12|exe|dll|ps1|bat|cmd|vbs)$/.test(norm) ||
    /(^|\/)\.devbridge-promotion-journal\.json$/.test(norm) ||
    norm.includes(':')
  );
}

function resolveAuthoritativeWorkspace(
  approvedWorkspaceRef: string,
  env: Record<string, string | undefined>
): string {
  const candidate = env.DEVBRIDGE_PROPOSAL_WORKSPACE?.trim() || approvedWorkspaceRef;
  if (!candidate || !path.isAbsolute(candidate)) {
    throw new DevBridgeDomainError(
      'WORKSPACE_UNAVAILABLE',
      'Authoritative workspace directory is not configured as an approved absolute path.'
    );
  }
  const resolved = path.resolve(candidate);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new DevBridgeDomainError(
      'WORKSPACE_UNAVAILABLE',
      'Authoritative approved workspace directory does not exist.'
    );
  }
  return resolved;
}

export interface SubmitCodeProposalOptions {
  sandboxLauncherPathOverride?: string | null;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  /** Optional explicit override used only by offline unit/integration fixtures. */
  workspaceDirOverride?: string;
}

export async function submitCodeProposal(
  callerRole: DevBridgeRole,
  sessionId: string,
  input: SubmitCodeProposalInput,
  env: Record<string, string | undefined> = process.env,
  options: SubmitCodeProposalOptions = {}
): Promise<Record<string, unknown>> {
  if (callerRole !== 'antigravity') {
    throw new DevBridgeDomainError(
      'UNAUTHORIZED_ROLE',
      'Only the Antigravity role may submit code proposals.'
    );
  }

  const parsed = submitCodeProposalInputSchema.parse(input);
  const storeDir = resolveSharedStoreLocation(env).storeRoot;
  const payloadHash = sha256Text(JSON.stringify(parsed));

  // Cache hits must still be bound to the current project, session and lease.
  const existingReceipt = loadProposalReceipts(storeDir)[parsed.proposal_id];
  if (existingReceipt) {
    if (
      existingReceipt.payload_hash !== payloadHash ||
      existingReceipt.task_id !== parsed.task_id ||
      existingReceipt.project_id !== (parsed.project_id ?? DEFAULT_PROJECT_ID)
    ) {
      throw new DevBridgeDomainError(
        'DUPLICATE_PROPOSAL_CONFLICT',
        `Proposal ID "${parsed.proposal_id}" was already used with different content or task binding.`
      );
    }
  }

  // Validate authoritative project, task, claim, lease, brief revision/hash, and targets under store lock.
  const authContext = mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    const nowMs = Date.now();
    expireStaleTaskClaims(snapshot, nowMs, markDirty);

    const project = resolveAuthorizedProject(snapshot, parsed.project_id ?? DEFAULT_PROJECT_ID);
    const task = snapshot.tasks.find((t) => t.task_id === parsed.task_id);
    if (!task || task.project_id !== project.project_id) {
      throw new DevBridgeDomainError(
        'TASK_NOT_FOUND',
        `Task "${parsed.task_id}" not found in authorized project "${project.project_id}".`
      );
    }
    if (task.status === 'CANCELLED') {
      throw new DevBridgeDomainError('TASK_CANCELLED', `Task "${task.task_id}" has been cancelled.`);
    }
    if (task.status === 'COMPLETED') {
      throw new DevBridgeDomainError('TASK_COMPLETED', `Task "${task.task_id}" is already completed.`);
    }
    if (task.claim_owner !== 'antigravity' || !task.claim_session_id) {
      throw new DevBridgeDomainError(
        'CLAIM_REQUIRED',
        `Task "${task.task_id}" requires an active Antigravity claim before submitting a code proposal.`
      );
    }
    if (task.claim_session_id !== sessionId) {
      throw new DevBridgeDomainError(
        'CLAIM_OWNERSHIP_MISMATCH',
        `Task "${task.task_id}" is claimed by another Antigravity session.`
      );
    }
    if (task.claim_expiry && Date.parse(task.claim_expiry) <= nowMs) {
      throw new DevBridgeDomainError('LEASE_EXPIRED', `Lease for task "${task.task_id}" has expired.`);
    }
    if (task.status !== 'CLAIMED' && task.status !== 'IN_PROGRESS' && task.status !== 'TESTING') {
      throw new DevBridgeDomainError(
        'INVALID_TASK_STATE',
        `Task "${task.task_id}" cannot accept code proposals in status "${task.status}".`
      );
    }

    const expectedBriefRev = task.brief_revision ?? project.brief_revision ?? 1;
    if (parsed.brief_revision !== expectedBriefRev) {
      throw new DevBridgeDomainError(
        'STALE_BRIEF_REVISION',
        `Proposal brief_revision (${parsed.brief_revision}) does not match authoritative revision (${expectedBriefRev}).`
      );
    }
    const expectedBriefHash = project.brief_hash;
    if (expectedBriefHash && parsed.brief_hash.toLowerCase() !== expectedBriefHash.toLowerCase()) {
      throw new DevBridgeDomainError(
        'BRIEF_HASH_MISMATCH',
        'Proposal brief_hash does not match authoritative project brief hash.'
      );
    }

    if (!task.target_files?.length) {
      throw new DevBridgeDomainError('UNAUTHORIZED_TARGET_FILE', 'An approved target list is required.');
    }
    const approvedTargets = task.target_files;

    if (task.target_files && task.target_files.length > 0) {
      const allowedSet = new Set(task.target_files.map((p) => p.replace(/\\/g, '/').toLowerCase()));
      for (const f of parsed.proposed_files) {
        const norm = f.path.replace(/\\/g, '/').toLowerCase();
        if (!allowedSet.has(norm)) {
          throw new DevBridgeDomainError(
            'UNAUTHORIZED_TARGET_FILE',
            `Proposed file "${f.path}" is outside the task's approved target_files.`
          );
        }
      }
    }

    return {
      projectId: project.project_id,
      approvedWorkspaceRef: project.approved_workspace_ref,
      taskId: task.task_id,
      attemptNumber: task.attempt_number,
      briefRevision: expectedBriefRev,
      briefHash: expectedBriefHash ?? parsed.brief_hash,
      approvedTargets
    };
  }).result;

  const workspaceDir = options.workspaceDirOverride
    ? path.resolve(options.workspaceDirOverride)
    : resolveAuthoritativeWorkspace(authContext.approvedWorkspaceRef, env);

  const binding = readCommStoreSnapshot(callerRole, env).snapshot;
  const project = resolveAuthorizedProject(binding, authContext.projectId);
  if (!workspaceMatchesProject(env, workspaceDir, project, binding.projects)) {
    throw new DevBridgeDomainError('WORKSPACE_BINDING_REQUIRED', 'Check the approved project and workspace mapping.');
  }
  if (existingReceipt) {
    if (existingReceipt.attempt_number !== authContext.attemptNumber) {
      throw new DevBridgeDomainError('DUPLICATE_PROPOSAL_CONFLICT', 'Use a new proposal ID for a new attempt.');
    }
    return { ...existingReceipt.response, idempotent_replay: true };
  }

  // Reject unsafe paths, protected/credential files, ADS, symlink escapes, and concurrent edits.
  for (const op of parsed.proposed_files) {
    const unsafe = isUnsafeProposalPath(op.path);
    if (unsafe.unsafe) {
      throw new DevBridgeDomainError('UNSAFE_PROPOSAL_PATH', unsafe.reason ?? `Unsafe path: ${op.path}`);
    }
    if (isProtectedOrCredentialFile(op.path)) {
      throw new DevBridgeDomainError(
        'PROTECTED_FILE_REJECTED',
        `Modification of protected or credential file "${op.path}" is prohibited.`
      );
    }
    if (op.operation === 'delete') {
      throw new DevBridgeDomainError(
        'UNAUTHORIZED_DELETE',
        `Destructive delete of "${op.path}" is not permitted via submit_code_proposal.`
      );
    }
    guardRestrictedTargets(workspaceDir, [{path:op.path,operation:'write',content:op.content ?? ''}]);
    const livePath = path.resolve(workspaceDir, op.path);
    const relCheck = path.relative(workspaceDir, livePath);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new DevBridgeDomainError('WORKSPACE_ESCAPE', `Path "${op.path}" escapes the approved workspace.`);
    }
    if (op.expected_original_hash && !fs.existsSync(livePath)) {
      throw new DevBridgeDomainError('CONCURRENT_EDIT_DETECTED', 'The expected original file is missing.');
    }
    if (fs.existsSync(livePath)) {
      const stat = fs.lstatSync(livePath);
      if (stat.isSymbolicLink()) {
        throw new DevBridgeDomainError('SYMLINK_REJECTED', `Target "${op.path}" is a symbolic link or junction.`);
      }
      if (op.expected_original_hash) {
        const liveHash = sha256File(livePath);
        if (liveHash.toLowerCase() !== op.expected_original_hash.toLowerCase()) {
          throw new DevBridgeDomainError(
            'CONCURRENT_EDIT_DETECTED',
            `File "${op.path}" changed on disk since the proposal was prepared.`
          );
        }
      }
    }
  }

  // Check before spending test time. The pipeline repeats this immediately before promotion.
  if (computeWorkspaceFingerprint(workspaceDir) !== parsed.source_fingerprint) {
    return { ok:false, proposal_id:parsed.proposal_id, error_code:'CONCURRENT_WORKSPACE_EDIT',
      enforcement_level:'UNVERIFIED', promoted_files:[], feedback:'Workspace changed. Refresh get_task before retrying.' };
  }

  // Pick approved test file strictly from proposed/approved relative .test.cjs/.test.js paths (never shell).
  const candidateTestFile =
    parsed.test_file ??
    parsed.proposed_files.find((f) => /\.test\.(cjs|js)$/i.test(f.path))?.path ??
    authContext.approvedTargets.find(f => /\.test\.(cjs|js)$/i.test(f) && !isUnsafeProposalPath(f).unsafe && fs.existsSync(path.resolve(workspaceDir,f)));

  if (candidateTestFile) {
    const unsafeTest = isUnsafeProposalPath(candidateTestFile);
    if (unsafeTest.unsafe || isProtectedOrCredentialFile(candidateTestFile) ||
        !/\.test\.(cjs|js)$/i.test(candidateTestFile) ||
        !authContext.approvedTargets.some(f => path.normalize(f) === path.normalize(candidateTestFile))) {
      throw new DevBridgeDomainError('UNSAFE_TEST_FILE', `Test file "${candidateTestFile}" is rejected.`);
    }
    guardRestrictedTargets(workspaceDir, [{path:candidateTestFile,operation:'write',content:''}]);
  }

  let enforcementLevel: string = 'UNVERIFIED';
  let verificationOutput = '';

  const promotion = await validateAndPromoteProposal({
    proposal: {
      schemaVersion: PROPOSAL_SCHEMA_VERSION,
      projectId: authContext.projectId,
      taskId: authContext.taskId,
      executionId: parsed.proposal_id,
      briefRevision: authContext.briefRevision,
      briefHash: authContext.briefHash,
      sourceFingerprint: parsed.source_fingerprint,
      implementationSummary: parsed.implementation_summary,
      proposedFiles: parsed.proposed_files.map((f) => ({
        path: f.path,
        operation: f.operation,
        content: f.content
      }))
    },
    validationContext: {
      projectId: authContext.projectId,
      taskId: authContext.taskId,
      executionId: parsed.proposal_id,
      briefRevision: authContext.briefRevision,
      briefHash: authContext.briefHash,
      sourceFingerprint: parsed.source_fingerprint,
      approvedTargets: authContext.approvedTargets,
      workspaceDir
    },
    computeFingerprint: computeWorkspaceFingerprint,
    requireGuard: true,
    onBeforePromote: () => {
      if (options.abortSignal?.aborted) {
        return { ok: false, code: 'CANCELLED', reason: 'Proposal cancelled before promotion.' };
      }
      const snap = readCommStoreSnapshot(callerRole, env).snapshot;
      const current = resolveAuthorizedProject(snap, authContext.projectId);
      if (!workspaceMatchesProject(env,workspaceDir,current,snap.projects) ||
          current.approved_workspace_ref !== authContext.approvedWorkspaceRef ||
          current.brief_hash !== project.brief_hash || current.brief_revision !== project.brief_revision) {
        return {ok:false,code:'STALE_PROJECT',reason:'Project binding changed during validation.'};
      }
      guardRestrictedTargets(workspaceDir, parsed.proposed_files);
      const t = snap.tasks.find((x) => x.task_id === authContext.taskId);
      if (!t || t.project_id !== authContext.projectId) {
        return { ok: false, code: 'TASK_NOT_FOUND', reason: 'Task no longer exists.' };
      }
      if (t.status === 'CANCELLED') {
        return { ok: false, code: 'TASK_CANCELLED', reason: 'Task cancelled before promotion.' };
      }
      if (t.claim_session_id !== sessionId || t.attempt_number !== authContext.attemptNumber ||
          (t.brief_revision ?? current.brief_revision ?? 1) !== authContext.briefRevision ||
          JSON.stringify(t.target_files) !== JSON.stringify(authContext.approvedTargets)) {
        return { ok: false, code: 'STALE_CLAIM_GUARD', reason: 'Task claim or attempt changed before promotion.' };
      }
      if (t.claim_expiry && Date.parse(t.claim_expiry) <= Date.now()) {
        return { ok: false, code: 'LEASE_EXPIRED', reason: 'Task lease expired before promotion.' };
      }
      return { ok: true };
    },
    validateIsolatedWorkspace: async (isolatedDir: string) => {
      if (!candidateTestFile) {
        if (parsed.proposed_files.every(f => /\.(md|txt)$/i.test(f.path))) {
          return { ok: true, reason: 'Documentation only. Manual review required.' };
        }
        return { ok: false, reason: 'An approved .test.cjs or .test.js is required for code promotion.' };
      }
      const testRes = await runInWindowsSandboxAsync({
        executable: process.execPath,
        args: ['--preserve-symlinks', '--preserve-symlinks-main', '--', candidateTestFile],
        cwd: isolatedDir,
        writableDirs: [isolatedDir],
        allowNetwork: false,
        timeoutMs: Math.max(500, Math.min(60_000, options.timeoutMs ?? 20_000)),
        launcherPathOverride: options.sandboxLauncherPathOverride,
        abortSignal: options.abortSignal
      });
      enforcementLevel = testRes.enforcementLevel;
      verificationOutput = sanitizeFeedback(`${testRes.stdout}\n${testRes.stderr}`);
      if (testRes.timedOut) {
        return { ok: false, reason: 'Independent AppContainer verification timed out.' };
      }
      if (testRes.enforcementLevel !== 'OS_SANDBOX_ENFORCED') {
        return {
          ok: false,
          reason: `Windows AppContainer enforcement unavailable (${testRes.enforcementLevel}): ${sanitizeFeedback(testRes.error ?? '')}`
        };
      }
      if (!testRes.ok || testRes.exitCode !== 0) {
        return { ok: false, reason: verificationOutput || `Verification exited with code ${testRes.exitCode}.` };
      }
      return { ok: true, reason: verificationOutput || 'AppContainer verification passed.' };
    }
  });

  if (!promotion.ok) {
    const response: Record<string, unknown> = {
      ok: false,
      mode: 'interactive_mcp',
      proposal_id: parsed.proposal_id,
      project_id: authContext.projectId,
      task_id: authContext.taskId,
      attempt_number: authContext.attemptNumber,
      error_code: promotion.code ?? 'PROPOSAL_REJECTED',
      feedback: sanitizeFeedback(promotion.reason ?? 'Proposal validation failed.'),
      enforcement_level: enforcementLevel,
      promoted_files: [],
      rolled_back: promotion.rolledBack,
      idempotent_replay: false
    };
    saveProposalReceipt(storeDir, {
      proposal_id: parsed.proposal_id,
      project_id: authContext.projectId,
      task_id: authContext.taskId,
      attempt_number: authContext.attemptNumber,
      payload_hash: payloadHash,
      response,
      recorded_at: new Date().toISOString()
    });
    return response;
  }

  // Record audit event without altering billing or falsely completing the task.
  mutateCommStore(callerRole, env, (snapshot, markDirty) => {
    appendEvent(snapshot, {
      project_id: authContext.projectId,
      task_id: authContext.taskId,
      event_type: 'CODE_PROPOSAL_PROMOTED',
      actor_role: 'antigravity',
      summary: `Verified proposal ${parsed.proposal_id} promoted (${promotion.promotedFiles.length} file(s)) via ${enforcementLevel}.`
    });
    markDirty('events');
  });

  const response: Record<string, unknown> = {
    ok: true,
    mode: 'interactive_mcp',
    proposal_id: parsed.proposal_id,
    project_id: authContext.projectId,
    task_id: authContext.taskId,
    attempt_number: authContext.attemptNumber,
    brief_revision: authContext.briefRevision,
    brief_hash: authContext.briefHash,
    source_fingerprint: parsed.source_fingerprint,
    test_file: candidateTestFile,
    promoted_files: promotion.promotedFiles,
    promoted_hashes: promotion.promotedHashes,
    enforcement_level: enforcementLevel,
    verification_output: verificationOutput,
    next_step: 'Submit implementation report via submit_report so ChatGPT review can run.',
    idempotent_replay: false
  };
  saveProposalReceipt(storeDir, {
    proposal_id: parsed.proposal_id,
    project_id: authContext.projectId,
    task_id: authContext.taskId,
    attempt_number: authContext.attemptNumber,
    payload_hash: payloadHash,
    response,
    recorded_at: new Date().toISOString()
  });
  return response;
}

// Only the session that owns the current lease can request proposal metadata.
// Keep raw workspace paths and source contents out of the MCP response.
export function claimedProposalContext(sessionId: string, projectId: string, taskId: string,
  env: Record<string, string | undefined> = process.env) {
  if (!env.DEVBRIDGE_PROPOSAL_WORKSPACE?.trim()) return undefined;
  const { snapshot } = readCommStoreSnapshot('antigravity', env);
  const task = snapshot.tasks.find(t => t.project_id === projectId && t.task_id === taskId);
  if (!task || task.claim_session_id !== sessionId || task.claim_owner !== 'antigravity' ||
      !task.claim_expiry || !(Date.parse(task.claim_expiry) > Date.now())) return undefined;
  const project = resolveAuthorizedProject(snapshot, projectId);
  const ws = resolveAuthoritativeWorkspace(project.approved_workspace_ref, env);
  if (!workspaceMatchesProject(env,ws,project,snapshot.projects)) {
    throw new DevBridgeDomainError('WORKSPACE_BINDING_REQUIRED','Check the approved project and workspace mapping.');
  }
  const hashes: Record<string,string> = Object.create(null);
  for (const file of task.target_files ?? []) {
    if (isProtectedOrCredentialFile(file) || isUnsafeProposalPath(file).unsafe) continue;
    guardRestrictedTargets(ws,[{path:file,operation:'write',content:''}]);
    const full = path.resolve(ws,file);
    if (fs.existsSync(full)) hashes[file] = sha256File(full);
  }
  return {
    brief_revision: task.brief_revision ?? project.brief_revision ?? 1,
    brief_hash: project.brief_hash ?? null,
    source_fingerprint: computeWorkspaceFingerprint(ws),
    original_hashes: hashes
  };
}
