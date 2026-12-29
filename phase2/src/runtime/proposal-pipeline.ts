import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  cleanupIsolatedWorkspace,
  createIsolatedWorkspaceCopy
} from './workspace-sandbox.js';

export const PROPOSAL_SCHEMA_VERSION = '1.0' as const;
export const MAX_PROPOSAL_FILES = 50;
export const MAX_PROPOSAL_FILE_BYTES = 256 * 1024;
export const MAX_PROPOSAL_TOTAL_BYTES = 1024 * 1024;
export const PROMOTION_JOURNAL_FILENAME = '.devbridge-promotion-journal.json';

const RESERVED_WIN_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const DISALLOWED_EXECUTABLE_EXT_RE = /\.(?:exe|dll|sys|msi|bat|cmd|ps1|vbs|scr|com|pif)$/i;
const ALLOWED_DECLARATIVE_ACTIONS = new Set(['run_tests', 'verify_foundation', 'verify_http', 'verify_sqlite']);
const SHA256_RE = /^[0-9a-f]{64}$/i;

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'schemaVersion',
  'taskId',
  'projectId',
  'executionId',
  'briefRevision',
  'briefHash',
  'sourceFingerprint',
  'proposedFiles',
  'proposedPatches',
  'requestedActions',
  'testPlan',
  'implementationSummary'
]);

const ALLOWED_FILE_OP_KEYS = new Set(['path', 'operation', 'content', 'encoding']);

export interface ProposedFileOperation {
  path: string;
  operation: 'write' | 'delete';
  content?: string;
}

export interface StructuredProposal {
  schemaVersion: typeof PROPOSAL_SCHEMA_VERSION;
  taskId: string;
  projectId: string;
  executionId: string;
  briefRevision: number;
  briefHash: string;
  sourceFingerprint: string;
  proposedFiles: ProposedFileOperation[];
  proposedPatches?: unknown[];
  requestedActions?: string[];
  testPlan?: string[];
  implementationSummary: string;
}

export interface ProposalValidationContext {
  projectId: string;
  taskId: string;
  executionId?: string;
  briefRevision: number;
  briefHash: string;
  sourceFingerprint: string;
  approvedTargets: readonly string[];
  workspaceDir: string;
  allowDestructiveDeletes?: boolean;
  allowExecutables?: boolean;
}

export interface ProposalValidationResult {
  ok: boolean;
  code?: string;
  reason?: string;
  proposal?: StructuredProposal;
  normalizedFiles?: ProposedFileOperation[];
}

export interface PromotionJournalEntry {
  relPath: string;
  existed: boolean;
  prevBase64: string | null;
}

export interface PromotionJournal {
  version: 1;
  executionId: string;
  createdAt: string;
  entries: PromotionJournalEntry[];
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

export function isUnsafeProposalPath(rawPath: string): { unsafe: boolean; reason?: string } {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { unsafe: true, reason: 'Empty file path.' };
  }
  if (rawPath.includes('\0')) {
    return { unsafe: true, reason: 'Path contains NUL byte.' };
  }
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return { unsafe: true, reason: `Absolute or drive-prefixed path rejected: "${trimmed}".` };
  }
  if (trimmed.includes(':')) {
    return { unsafe: true, reason: `Windows Alternate Data Stream (:) rejected: "${trimmed}".` };
  }
  const segments = trimmed.split(/[\\/]+/);
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      return { unsafe: true, reason: `Parent-directory traversal rejected: "${trimmed}".` };
    }
    if (RESERVED_WIN_DEVICE_RE.test(seg)) {
      return { unsafe: true, reason: `Reserved Windows device name rejected: "${trimmed}".` };
    }
  }
  return { unsafe: false };
}

function matchesApprovedTarget(relPath: string, approvedTargets: readonly string[]): boolean {
  const normFile = normalizeRelPath(relPath).toLowerCase();
  if (!approvedTargets.length) return false;
  for (const rawTarget of approvedTargets) {
    const t = normalizeRelPath(rawTarget).toLowerCase();
    if (!t) continue;
    if (t === normFile) return true;
    if (t.endsWith('/**')) {
      const prefix = t.slice(0, -3);
      if (normFile.startsWith(prefix + '/') || normFile === prefix) return true;
    } else if (t.includes('*')) {
      const reStr = '^' + t.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$';
      if (new RegExp(reStr, 'i').test(normFile)) return true;
    }
  }
  return false;
}

function hasSymlinkEscape(workspaceDir: string, relPath: string): boolean {
  try {
    const canonicalRoot = fs.realpathSync(workspaceDir);
    const full = path.resolve(canonicalRoot, relPath);
    const relCheck = path.relative(canonicalRoot, full);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return true;
    let cur = canonicalRoot;
    const parts = normalizeRelPath(relPath).split('/').filter(Boolean);
    for (const part of parts) {
      cur = path.join(cur, part);
      if (!fs.existsSync(cur)) break;
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return true;
      const resolved = fs.realpathSync(cur);
      const rRel = path.relative(canonicalRoot, resolved);
      if (rRel.startsWith('..') || path.isAbsolute(rRel)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Validates an untrusted structured AI proposal against strict project, task, brief,
 * fingerprint, target, path, size, unknown-field, and action policies.
 * Never executes provider commands.
 */
export function validateStructuredProposal(
  raw: unknown,
  ctx: ProposalValidationContext
): ProposalValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'PROPOSAL_INVALID_SCHEMA', reason: 'Proposal must be a JSON object.' };
  }
  const p = raw as Record<string, unknown>;

  for (const key of Object.keys(p)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return {
        ok: false,
        code: 'PROPOSAL_UNKNOWN_FIELD',
        reason: `Unknown top-level proposal field rejected: "${key}".`
      };
    }
  }

  if (p.schemaVersion !== PROPOSAL_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'PROPOSAL_INVALID_SCHEMA',
      reason: `Unsupported schemaVersion "${String(p.schemaVersion ?? '')}". Expected "${PROPOSAL_SCHEMA_VERSION}".`
    };
  }
  if (typeof p.projectId !== 'string' || p.projectId.trim() !== ctx.projectId) {
    return { ok: false, code: 'PROPOSAL_PROJECT_MISMATCH', reason: 'Proposal projectId does not match authorized project.' };
  }
  if (typeof p.taskId !== 'string' || p.taskId.trim() !== ctx.taskId) {
    return { ok: false, code: 'PROPOSAL_TASK_MISMATCH', reason: 'Proposal taskId does not match authorized task.' };
  }
  if (typeof p.executionId !== 'string' || !p.executionId.trim()) {
    return { ok: false, code: 'PROPOSAL_INVALID_SCHEMA', reason: 'Proposal executionId is required.' };
  }
  if (ctx.executionId && p.executionId.trim() !== ctx.executionId) {
    return { ok: false, code: 'PROPOSAL_EXECUTION_MISMATCH', reason: 'Proposal executionId does not match current execution.' };
  }
  if (typeof p.briefRevision !== 'number' || !Number.isSafeInteger(p.briefRevision) || p.briefRevision !== ctx.briefRevision) {
    return { ok: false, code: 'PROPOSAL_BRIEF_REVISION_MISMATCH', reason: 'Proposal briefRevision does not match authoritative brief.' };
  }
  if (
    typeof p.briefHash !== 'string' ||
    !SHA256_RE.test(p.briefHash.trim()) ||
    p.briefHash.trim().toLowerCase() !== ctx.briefHash.trim().toLowerCase()
  ) {
    return { ok: false, code: 'PROPOSAL_BRIEF_HASH_MISMATCH', reason: 'Proposal briefHash does not match authoritative brief hash.' };
  }
  if (typeof p.sourceFingerprint !== 'string' || p.sourceFingerprint.trim() !== ctx.sourceFingerprint.trim()) {
    return { ok: false, code: 'PROPOSAL_STALE_FINGERPRINT', reason: 'Proposal sourceFingerprint is stale.' };
  }
  if (typeof p.implementationSummary !== 'string' || !p.implementationSummary.trim()) {
    return { ok: false, code: 'PROPOSAL_INVALID_SCHEMA', reason: 'Proposal implementationSummary is required.' };
  }

  // Reject arbitrary shell commands in requestedActions
  if (p.requestedActions !== undefined) {
    if (!Array.isArray(p.requestedActions)) {
      return { ok: false, code: 'PROPOSAL_INVALID_ACTION', reason: 'requestedActions must be an array of declarative action IDs.' };
    }
    for (const act of p.requestedActions) {
      if (typeof act !== 'string' || !ALLOWED_DECLARATIVE_ACTIONS.has(act.trim())) {
        return {
          ok: false,
          code: 'PROPOSAL_UNAUTHORIZED_COMMAND',
          reason: `Unauthorized action or shell command rejected: "${String(act ?? '')}".`
        };
      }
    }
  }

  if (!Array.isArray(p.proposedFiles) || p.proposedFiles.length === 0) {
    return { ok: false, code: 'PROPOSAL_EMPTY_FILES', reason: 'Proposal must contain at least one proposed file operation.' };
  }
  if (p.proposedFiles.length > MAX_PROPOSAL_FILES) {
    return { ok: false, code: 'PROPOSAL_TOO_LARGE', reason: `Proposal exceeds max file count (${MAX_PROPOSAL_FILES}).` };
  }

  const seenPaths = new Set<string>();
  const normalizedFiles: ProposedFileOperation[] = [];
  let totalBytes = 0;

  for (const rawOp of p.proposedFiles) {
    if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
      return { ok: false, code: 'PROPOSAL_INVALID_SCHEMA', reason: 'Each proposedFiles entry must be an object.' };
    }
    const op = rawOp as Record<string, unknown>;
    for (const k of Object.keys(op)) {
      if (!ALLOWED_FILE_OP_KEYS.has(k)) {
        return {
          ok: false,
          code: 'PROPOSAL_UNKNOWN_FIELD',
          reason: `Unknown field rejected in proposedFiles entry: "${k}".`
        };
      }
    }
    if ('encoding' in op && op.encoding !== undefined && op.encoding !== 'utf8') {
      return { ok: false, code: 'PROPOSAL_BINARY_REJECTED', reason: 'Binary or non-UTF8 payloads are not allowed.' };
    }
    const unsafe = isUnsafeProposalPath(String(op.path ?? ''));
    if (unsafe.unsafe) {
      return { ok: false, code: 'PROPOSAL_UNSAFE_PATH', reason: unsafe.reason };
    }
    const relPath = normalizeRelPath(String(op.path));
    const lowerKey = relPath.toLowerCase();
    if (seenPaths.has(lowerKey)) {
      return { ok: false, code: 'PROPOSAL_DUPLICATE_PATH', reason: `Duplicate or conflicting file operation for "${relPath}".` };
    }
    seenPaths.add(lowerKey);

    if (!matchesApprovedTarget(relPath, ctx.approvedTargets)) {
      return { ok: false, code: 'PROPOSAL_UNAUTHORIZED_TARGET', reason: `Target file "${relPath}" is outside approved task targets.` };
    }
    if (!ctx.allowExecutables && DISALLOWED_EXECUTABLE_EXT_RE.test(relPath)) {
      return { ok: false, code: 'PROPOSAL_EXECUTABLE_REJECTED', reason: `Executable file modification rejected: "${relPath}".` };
    }
    if (fs.existsSync(ctx.workspaceDir) && hasSymlinkEscape(ctx.workspaceDir, relPath)) {
      return { ok: false, code: 'PROPOSAL_SYMLINK_ESCAPE', reason: `Symlink/junction escape detected at "${relPath}".` };
    }

    const operation = op.operation;
    if (operation !== 'write' && operation !== 'delete') {
      return { ok: false, code: 'PROPOSAL_INVALID_SCHEMA', reason: `Invalid file operation "${String(operation ?? '')}".` };
    }
    if (operation === 'delete' && !ctx.allowDestructiveDeletes) {
      return { ok: false, code: 'PROPOSAL_DESTRUCTIVE_DELETE_REJECTED', reason: `Unapproved delete rejected for "${relPath}".` };
    }
    if (operation === 'write') {
      if (typeof op.content !== 'string') {
        return { ok: false, code: 'PROPOSAL_INVALID_SCHEMA', reason: `Write operation for "${relPath}" requires string content.` };
      }
      if (op.content.includes('\0')) {
        return { ok: false, code: 'PROPOSAL_BINARY_REJECTED', reason: `NUL byte detected in content for "${relPath}".` };
      }
      const bytes = Buffer.byteLength(op.content, 'utf8');
      if (bytes > MAX_PROPOSAL_FILE_BYTES) {
        return { ok: false, code: 'PROPOSAL_TOO_LARGE', reason: `File "${relPath}" exceeds max size (${MAX_PROPOSAL_FILE_BYTES} bytes).` };
      }
      totalBytes += bytes;
      if (totalBytes > MAX_PROPOSAL_TOTAL_BYTES) {
        return { ok: false, code: 'PROPOSAL_TOO_LARGE', reason: `Total proposal exceeds max size (${MAX_PROPOSAL_TOTAL_BYTES} bytes).` };
      }
      normalizedFiles.push({ path: relPath, operation: 'write', content: op.content });
    } else {
      normalizedFiles.push({ path: relPath, operation: 'delete' });
    }
  }

  return {
    ok: true,
    proposal: {
      schemaVersion: PROPOSAL_SCHEMA_VERSION,
      taskId: p.taskId.trim(),
      projectId: p.projectId.trim(),
      executionId: p.executionId.trim(),
      briefRevision: p.briefRevision,
      briefHash: p.briefHash.trim().toLowerCase(),
      sourceFingerprint: p.sourceFingerprint.trim(),
      proposedFiles: normalizedFiles,
      requestedActions: Array.isArray(p.requestedActions) ? p.requestedActions.map((a) => String(a).trim()) : undefined,
      testPlan: Array.isArray(p.testPlan) ? p.testPlan.map((t) => String(t)) : undefined,
      implementationSummary: p.implementationSummary.trim()
    },
    normalizedFiles
  };
}

/**
 * Recovers an interrupted promotion from a persisted journal file on disk.
 * Safe to invoke on restart before resuming any workspace operations.
 */
export function recoverInterruptedPromotion(workspaceDir: string): {
  recovered: boolean;
  restoredFiles: string[];
} {
  const journalPath = path.join(workspaceDir, PROMOTION_JOURNAL_FILENAME);
  if (!fs.existsSync(journalPath)) {
    return { recovered: false, restoredFiles: [] };
  }
  const restoredFiles: string[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as PromotionJournal;
    const entries = Array.isArray(raw.entries) ? raw.entries : [];
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e || typeof e.relPath !== 'string') continue;
      if (isUnsafeProposalPath(e.relPath).unsafe) continue;
      const absPath = path.resolve(workspaceDir, e.relPath);
      if (e.existed && typeof e.prevBase64 === 'string') {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        fs.writeFileSync(absPath, Buffer.from(e.prevBase64, 'base64'));
        restoredFiles.push(e.relPath);
      } else if (!e.existed && fs.existsSync(absPath)) {
        fs.rmSync(absPath, { force: true });
        restoredFiles.push(e.relPath);
      }
    }
  } finally {
    fs.rmSync(journalPath, { force: true });
  }
  return { recovered: true, restoredFiles };
}

export interface ControlledPromotionResult {
  ok: boolean;
  code?: string;
  reason?: string;
  promotedFiles: string[];
  promotedHashes: Record<string, string>;
  rolledBack: boolean;
}

/**
 * Applies validated proposal files into a disposable isolated copy, verifies exact bytes,
 * runs independent validation, rechecks the live source fingerprint and optional lease/brief
 * guard, writes a crash-recoverable journal, and promotes exact tested bytes transactionally.
 */
export async function validateAndPromoteProposal(params: {
  proposal: StructuredProposal;
  validationContext: ProposalValidationContext;
  computeFingerprint: (dir: string) => string;
  validateIsolatedWorkspace: (isolatedWorkspace: string) => Promise<{ ok: boolean; reason?: string }>;
  onBeforePromote?: () => Promise<{ ok: boolean; code?: string; reason?: string }> | { ok: boolean; code?: string; reason?: string };
  requireGuard?: boolean;
  injectPromotionFailureAfter?: number;
}): Promise<ControlledPromotionResult> {
  const { proposal, validationContext, computeFingerprint, validateIsolatedWorkspace } = params;
  const check = validateStructuredProposal(proposal, validationContext);
  if (!check.ok || !check.normalizedFiles) {
    return { ok: false, code: check.code, reason: check.reason, promotedFiles: [], promotedHashes: {}, rolledBack: false };
  }

  // Recover any prior interrupted promotion before touching workspace
  recoverInterruptedPromotion(validationContext.workspaceDir);

  const copy = createIsolatedWorkspaceCopy(validationContext.workspaceDir, { includeNodeModules: true });
  const expectedHashes = new Map<string, string>();
  try {
    // 1. Apply proposed operations strictly inside the isolated copy and record tested byte hashes
    for (const op of check.normalizedFiles) {
      const target = path.resolve(copy.isolatedWorkspace, op.path);
      if (op.operation === 'write') {
        const buf = Buffer.from(op.content ?? '', 'utf8');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, buf);
        expectedHashes.set(op.path, sha256Buffer(buf));
      } else if (fs.existsSync(target)) {
        fs.rmSync(target, { force: true });
      }
    }

    // 2. Run independent validation inside isolated copy (never touches original workspace)
    const valRes = await validateIsolatedWorkspace(copy.isolatedWorkspace);
    if (!valRes.ok) {
      return {
        ok: false,
        code: 'ISOLATED_VALIDATION_FAILED',
        reason: valRes.reason ?? 'Isolated validation failed; original workspace left untouched.',
        promotedFiles: [],
        promotedHashes: {},
        rolledBack: false
      };
    }

    // 3. Reverify exact bytes tested in isolated copy were not unexpectedly mutated during validation
    for (const op of check.normalizedFiles) {
      if (op.operation === 'write') {
        const target = path.resolve(copy.isolatedWorkspace, op.path);
        const expected = expectedHashes.get(op.path);
        if (!fs.existsSync(target) || sha256Buffer(fs.readFileSync(target)) !== expected) {
          return {
            ok: false,
            code: 'ISOLATED_BYTES_MUTATED',
            reason: `File "${op.path}" changed unexpectedly during isolated validation; promotion aborted.`,
            promotedFiles: [],
            promotedHashes: {},
            rolledBack: false
          };
        }
      }
    }

    // 4. Authoritative brief/lease/approval recheck immediately before promotion
    if (params.requireGuard && !params.onBeforePromote) {
      return {
        ok: false,
        code: 'PROMOTION_GUARD_MISSING',
        reason: 'Authoritative promotion authorization guard is required but missing; promotion aborted.',
        promotedFiles: [],
        promotedHashes: {},
        rolledBack: false
      };
    }
    if (params.onBeforePromote) {
      let guard: { ok: boolean; code?: string; reason?: string };
      try {
        guard = await params.onBeforePromote();
      } catch (guardErr) {
        return {
          ok: false,
          code: 'PROMOTION_GUARD_ERROR',
          reason: `Promotion authorization guard failed: ${guardErr instanceof Error ? guardErr.message : String(guardErr)}`,
          promotedFiles: [],
          promotedHashes: {},
          rolledBack: false
        };
      }
      if (!guard || guard.ok !== true) {
        return {
          ok: false,
          code: guard?.code ?? 'PROMOTION_GUARD_REJECTED',
          reason: guard?.reason ?? 'Authoritative guard rejected promotion.',
          promotedFiles: [],
          promotedHashes: {},
          rolledBack: false
        };
      }
    }

    // 5. Recheck live original workspace fingerprint to detect concurrent user edits
    const liveFp = computeFingerprint(validationContext.workspaceDir);
    if (liveFp !== validationContext.sourceFingerprint) {
      return {
        ok: false,
        code: 'CONCURRENT_WORKSPACE_EDIT',
        reason: 'Original workspace changed during isolated validation; promotion aborted to preserve user edits.',
        promotedFiles: [],
        promotedHashes: {},
        rolledBack: false
      };
    }

    // 6. Persist crash-recoverable promotion journal before mutating original workspace
    const backups: Array<{ absPath: string; relPath: string; existed: boolean; prevBytes: Buffer | null }> = [];
    for (const op of check.normalizedFiles) {
      const absPath = path.resolve(validationContext.workspaceDir, op.path);
      const existed = fs.existsSync(absPath);
      backups.push({
        absPath,
        relPath: op.path,
        existed,
        prevBytes: existed ? fs.readFileSync(absPath) : null
      });
    }
    const journalPath = path.join(validationContext.workspaceDir, PROMOTION_JOURNAL_FILENAME);
    const journal: PromotionJournal = {
      version: 1,
      executionId: proposal.executionId,
      createdAt: new Date().toISOString(),
      entries: backups.map((b) => ({
        relPath: b.relPath,
        existed: b.existed,
        prevBase64: b.prevBytes ? b.prevBytes.toString('base64') : null
      }))
    };
    fs.writeFileSync(journalPath, JSON.stringify(journal), 'utf8');

    // 7. Transactional promotion of the exact tested bytes with rollback on error
    const promotedFiles: string[] = [];
    const promotedHashes: Record<string, string> = {};
    try {
      for (let i = 0; i < check.normalizedFiles.length; i++) {
        const op = check.normalizedFiles[i];
        if (params.injectPromotionFailureAfter !== undefined && i === params.injectPromotionFailureAfter) {
          throw new Error('Simulated promotion failure for rollback verification.');
        }
        const absPath = backups[i].absPath;
        if (op.operation === 'write') {
          const buf = Buffer.from(op.content ?? '', 'utf8');
          const hash = sha256Buffer(buf);
          if (hash !== expectedHashes.get(op.path)) {
            throw new Error(`Byte integrity mismatch promoting "${op.path}".`);
          }
          fs.mkdirSync(path.dirname(absPath), { recursive: true });
          fs.writeFileSync(absPath, buf);
          promotedHashes[op.path] = hash;
        } else if (backups[i].existed) {
          fs.rmSync(absPath, { force: true });
        }
        promotedFiles.push(op.path);
      }
      fs.rmSync(journalPath, { force: true });
      return { ok: true, promotedFiles, promotedHashes, rolledBack: false };
    } catch (err) {
      recoverInterruptedPromotion(validationContext.workspaceDir);
      return {
        ok: false,
        code: 'PROMOTION_FAILED_ROLLED_BACK',
        reason: err instanceof Error ? err.message : String(err),
        promotedFiles: [],
        promotedHashes: {},
        rolledBack: true
      };
    }
  } finally {
    cleanupIsolatedWorkspace(copy.isolatedRoot);
  }
}
