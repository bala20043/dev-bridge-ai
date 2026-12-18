import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { createStderrLogger } from '../common/logger.js';
import { registerAuthorizedProject } from '../communication/project-service.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
import { mutateCommStore, readCommStoreSnapshot } from '../storage/shared-store.js';
import { CodexPlannerRunner } from '../watcher/codex-planner-runner.js';
import { CodexReviewRunner } from '../watcher/codex-review-runner.js';
import { resolveCodexExecutable } from '../watcher/codex-exec-helper.js';
import { computeElapsedSecondsGraceBuffer } from './elapsed-time.js';
import { normalizeProviderTokenTelemetry, type RawProviderUsage } from './token-telemetry.js';
import {
  buildBoundedBriefChunks,
  computeWorkspaceSourceFingerprint,
  parseProjectBrief,
  scanDemoPaymentSafety,
  verifyManifestCompleteness,
  verifyRealBackendService,
  type ProjectBriefSpec,
  type RequirementEvidenceRecord,
  type TestCaseIdentity
} from '../verification/index.js';
import {
  WorkerPartialTimeoutError,
  type CreditDebitInput,
  type EngineAdapters,
  type PlannerOutput,
  type ProcessSpawnTracker,
  type ReviewOutput,
  type WorkerDiagnostics,
  type WorkerExecutionOutput,
  type WorkerProgressEvent
} from './orchestrator.js';
import { validateAndAuthorizeWorkspacePath, type WorkspaceGuardOptions } from './workspace-guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_ENTRY = path.resolve(__dirname, '..', 'mcp', 'antigravity-server.js');

export interface RealEngineAdapterOptions {
  storeDir: string;
  codexExecutable?: string;
  antigravityExecutable?: string;
  antigravityArgsPrefix?: readonly string[];
  mcpServerName?: string;
  timeoutMs?: number | null;
  workerTimeoutMs?: number | null;
  cliMaxTurnTimeoutMs?: number | null;
  leaseRenewalIntervalMs?: number | null;
  enableVerificationOnlyRecovery?: boolean;
  workspaceGuard?: WorkspaceGuardOptions;
  debitCredits?: (input: CreditDebitInput) => Promise<{ ok: boolean; balance: number }>;
  executeWorkspaceStep?: (ctx: {
    workspacePath: string;
    task: Record<string, unknown>;
    attemptNumber: number;
  }) => Promise<{
    summary: string;
    modifiedFiles: string[];
    commandsExecuted: string[];
    testResults: string;
    passedTests: number;
    failedTests: number;
    providerInputTokens?: number;
    providerCachedTokens?: number;
    providerOutputTokens?: number;
  }>;
}

export function resolveAntigravityExecutable(explicitPath?: string): string {
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(explicitPath.trim());
  if (process.env.DEVBRIDGE_AGY_PATH?.trim()) candidates.push(process.env.DEVBRIDGE_AGY_PATH.trim());
  const binName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  candidates.push(path.join(os.homedir(), '.gemini', 'bin', binName));

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(cmd, [binName], { encoding: 'utf8', timeout: 5000 }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
  } catch {
    // ignore lookup failure
  }

  throw new Error(
    `Antigravity CLI (${binName}) was not found. Checked DEVBRIDGE_AGY_PATH, ~/.gemini/bin/${binName}, and PATH.`
  );
}

function normalizeCanonicalForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeRefForCompare(ref: string): string {
  return ref.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
}

const projectLockQueues = new Map<string, Promise<unknown>>();

function withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectLockQueues.get(projectId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  projectLockQueues.set(projectId, next);
  return next.finally(() => {
    if (projectLockQueues.get(projectId) === next) {
      projectLockQueues.delete(projectId);
    }
  });
}

function readProjectBindings(storeDir: string): Record<string, { userId: string; canonicalWorkspace: string }> {
  const file = path.join(storeDir, 'project-bindings.json');
  if (!fs.existsSync(file)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeProjectBinding(
  storeDir: string,
  projectId: string,
  binding: { userId: string; canonicalWorkspace: string }
): void {
  fs.mkdirSync(storeDir, { recursive: true });
  const file = path.join(storeDir, 'project-bindings.json');
  const bindings = readProjectBindings(storeDir);
  bindings[projectId] = binding;
  fs.writeFileSync(file, JSON.stringify(bindings, null, 2), 'utf8');
}

export async function ensureLocalProjectRegistration(params: {
  storeDir: string;
  userId: string;
  projectId: string;
  canonicalWorkspace: string;
  projectName: string;
  projectDescription: string;
  requirements: string[];
  rawFeatures?: string;
  instructions?: string;
  languages?: string;
  projectTypes?: string[];
  targetDurationMinutes?: number;
  briefRevision?: number;
  briefHash?: string;
  briefSpec?: Record<string, unknown>;
  env: Record<string, string | undefined>;
}): Promise<{ reused: boolean }> {
  const targetRef = `phase2/test-workspace/${params.projectId.replace(/[^a-zA-Z0-9_-]/g, '_')}/`;
  const normalizedTargetRef = normalizeRefForCompare(targetRef);
  const normWs = normalizeCanonicalForCompare(params.canonicalWorkspace);

  const bindings = readProjectBindings(params.storeDir);
  const existingBinding = bindings[params.projectId];
  if (existingBinding) {
    if (existingBinding.userId !== params.userId) {
      throw new DevBridgeDomainError(
        'PROJECT_ACCOUNT_MISMATCH',
        `Project "${params.projectId}" is bound to a different account.`
      );
    }
    if (normalizeCanonicalForCompare(existingBinding.canonicalWorkspace) !== normWs) {
      throw new DevBridgeDomainError(
        'PROJECT_WORKSPACE_CONFLICT',
        `Project "${params.projectId}" is already bound to a different local workspace folder.`
      );
    }
  }

  for (const [otherProjId, b] of Object.entries(bindings)) {
    if (otherProjId !== params.projectId && normalizeCanonicalForCompare(b.canonicalWorkspace) === normWs) {
      throw new DevBridgeDomainError(
        'PROJECT_WORKSPACE_CONFLICT',
        `Local workspace "${params.canonicalWorkspace}" is already bound to project "${otherProjId}".`
      );
    }
  }

  const { snapshot } = await readCommStoreSnapshot('chatgpt', params.env);
  const existing = snapshot.projects.find((p) => p.project_id === params.projectId);
  if (existing) {
    if (normalizeRefForCompare(existing.approved_workspace_ref) !== normalizedTargetRef) {
      throw new DevBridgeDomainError(
        'PROJECT_WORKSPACE_CONFLICT',
        `Authorized project "${params.projectId}" has a conflicting workspace reference.`
      );
    }
    if (existing.project_status !== 'ACTIVE') {
      throw new DevBridgeDomainError(
        'PROJECT_NOT_ACTIVE',
        `Authorized project "${params.projectId}" is not ACTIVE.`
      );
    }
    if (!existingBinding) {
      writeProjectBinding(params.storeDir, params.projectId, {
        userId: params.userId,
        canonicalWorkspace: params.canonicalWorkspace
      });
    }
    const existingRev = Number(existing.brief_revision ?? 1);
    const nextRev = Number(params.briefRevision ?? 1);
    const needsBriefHydration =
      (params.briefHash && existing.brief_hash !== params.briefHash && nextRev >= existingRev) ||
      (!existing.raw_features && Boolean(params.rawFeatures)) ||
      (params.requirements.length > existing.requirements.length);
    if (needsBriefHydration) {
      mutateCommStore('chatgpt', params.env, (mutSnap, markDirty) => {
        const target = mutSnap.projects.find((p) => p.project_id === params.projectId);
        if (!target) return;
        target.project_name = params.projectName || target.project_name;
        target.project_description = params.projectDescription || target.project_description;
        target.requirements = params.requirements.length > 0 ? params.requirements : target.requirements;
        if (params.rawFeatures !== undefined) target.raw_features = params.rawFeatures;
        if (params.instructions !== undefined) target.instructions = params.instructions;
        if (params.languages !== undefined) target.languages = params.languages;
        if (params.projectTypes !== undefined) target.project_types = params.projectTypes;
        if (params.targetDurationMinutes !== undefined) {
          target.target_duration_minutes = params.targetDurationMinutes;
        }
        if (params.briefRevision !== undefined) target.brief_revision = params.briefRevision;
        if (params.briefHash !== undefined) target.brief_hash = params.briefHash;
        if (params.briefSpec !== undefined) target.brief_spec = params.briefSpec;
        target.updated_at = new Date().toISOString();
        markDirty('projects');
      });
    }
    return { reused: true };
  }

  await registerAuthorizedProject(
    {
      project_id: params.projectId,
      project_name: params.projectName,
      project_description: params.projectDescription,
      requirements: params.requirements,
      approved_workspace_ref: targetRef,
      ...(params.rawFeatures !== undefined ? { raw_features: params.rawFeatures } : {}),
      ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
      ...(params.languages !== undefined ? { languages: params.languages } : {}),
      ...(params.projectTypes !== undefined ? { project_types: params.projectTypes } : {}),
      ...(params.targetDurationMinutes !== undefined
        ? { target_duration_minutes: params.targetDurationMinutes }
        : {}),
      ...(params.briefRevision !== undefined ? { brief_revision: params.briefRevision } : {}),
      ...(params.briefHash !== undefined ? { brief_hash: params.briefHash } : {}),
      ...(params.briefSpec !== undefined ? { brief_spec: params.briefSpec } : {})
    },
    params.env
  );
  writeProjectBinding(params.storeDir, params.projectId, {
    userId: params.userId,
    canonicalWorkspace: params.canonicalWorkspace
  });
  return { reused: false };
}

async function ensureLocalTaskReadyForWorker(
  storeDir: string,
  userId: string,
  projectId: string,
  canonicalWorkspace: string,
  task: Record<string, unknown>,
  localTaskId: string,
  env: Record<string, string | undefined>
): Promise<void> {
  return withProjectLock(`${storeDir}:${projectId}`, async () => {
    await ensureLocalProjectRegistration({
      storeDir,
      userId,
      projectId,
      canonicalWorkspace,
      projectName: `Project ${projectId}`,
      projectDescription: String(task.title ?? 'DevBridge Project'),
      requirements: [String(task.instructions ?? 'Implement and test task')],
      env
    });

    mutateCommStore('chatgpt', env, (snapshot, markDirty) => {
    const existing = snapshot.tasks.find(
      (t) => t.project_id === projectId && t.task_id === localTaskId
    );
    const nowIso = new Date().toISOString();
    if (!existing) {
      snapshot.tasks.push({
        task_id: localTaskId,
        project_id: projectId,
        plan_id: String(task.plan_id ?? 'plan_synced'),
        title: String(task.title ?? 'Implement task'),
        instructions: String(task.instructions ?? 'Implement and test in workspace.'),
        acceptance_criteria: Array.isArray(task.acceptance_criteria)
          ? (task.acceptance_criteria as string[])
          : ['Implement requested functionality and verify with tests'],
        assigned_role: 'antigravity',
        created_by_role: 'chatgpt',
        status: 'READY',
        priority: (task.priority as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL') ?? 'MEDIUM',
        requires_review: task.requires_review !== false,
        attempt_number: Math.max(0, Number(task.attempt_number ?? 1) - 1),
        claim_owner: null,
        claim_session_id: null,
        claim_expiry: null,
        related_report_id: null,
        latest_review_id: null,
        idempotency_key: `synced_${projectId}_${localTaskId}`.replace(/[^a-zA-Z0-9._-]/g, '_'),
        status_history: [
          {
            from_status: null,
            to_status: 'READY',
            changed_by_role: 'chatgpt',
            changed_at: nowIso,
            note: 'Synced READY task for Antigravity worker'
          }
        ],
        created_at: nowIso,
        updated_at: nowIso
      });
      markDirty('tasks');
      return true;
    }

    if (
      existing.status === 'CLAIMED' ||
      existing.status === 'IN_PROGRESS' ||
      existing.status === 'TESTING'
    ) {
      const leaseExpMs = existing.claim_expiry ? Date.parse(existing.claim_expiry) : NaN;
      if (Number.isFinite(leaseExpMs) && leaseExpMs > Date.now()) {
        throw new DevBridgeDomainError(
          'TASK_ACTIVE_LEASE_CONFLICT',
          `Local task "${localTaskId}" still has an active lease until ${existing.claim_expiry}.`
        );
      }
      const prev = existing.status;
      existing.status = 'READY';
      existing.claim_owner = null;
      existing.claim_session_id = null;
      existing.claim_expiry = null;
      existing.updated_at = nowIso;
      existing.status_history.push({
        from_status: prev,
        to_status: 'BLOCKED',
        changed_by_role: 'system',
        changed_at: nowIso,
        note: 'Expired local lease moved to BLOCKED before retry'
      });
      existing.status_history.push({
        from_status: 'BLOCKED',
        to_status: 'READY',
        changed_by_role: 'chatgpt',
        changed_at: nowIso,
        note: 'Recovered expired local task to READY before worker execution'
      });
      markDirty('tasks');
    } else if (existing.status === 'FAILED' || existing.status === 'BLOCKED') {
      const prev = existing.status;
      existing.status = 'READY';
      existing.claim_owner = null;
      existing.claim_session_id = null;
      existing.claim_expiry = null;
      existing.updated_at = nowIso;
      existing.status_history.push({
        from_status: prev,
        to_status: 'READY',
        changed_by_role: 'chatgpt',
        changed_at: nowIso,
        note: 'User-initiated retry moved local task to READY'
      });
      markDirty('tasks');
    }
    return true;
  });
  });
}

/**
 * Verified against installed CLI `--help` output:
 * - agy.exe: `--print-timeout` accepts Go duration (`0s` disables turn cap); `--conversation` resumes by ID; exit code 3 = DEADLINE_EXCEEDED.
 * - codex.exe exec: uses `--ephemeral` (no saved session persistence).
 */
export const CLI_PROVIDER_CAPABILITIES = {
  antigravity: {
    supportsPrintTimeout: true,
    supportsUncappedPrintTimeoutZero: true,
    supportsConversationResume: true,
    deadlineExitCode: 3
  },
  codex: {
    supportsPrintTimeout: false,
    supportsConversationResumeWhenEphemeral: false
  }
} as const;

export const PRINT_TIMEOUT_BUFFER_SEC = 15;

export function computeWorkerPrintTimeoutSeconds(workerTimeoutMs: number | null): number {
  return computeElapsedSecondsGraceBuffer(workerTimeoutMs);
}

export function isValidConversationId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9._:-]{4,128}$/.test(id.trim());
}

export function buildAntigravityCliArgs(params: {
  prompt: string;
  workspacePath: string;
  printTimeoutSec: number;
  conversationId?: string | null;
}): string[] {
  const args = [
    '-p',
    params.prompt,
    '--add-dir',
    params.workspacePath,
    '--output-format',
    'json',
    '--print-timeout',
    `${Math.max(0, Math.floor(params.printTimeoutSec))}s`,
    '--disable-slash-commands'
  ];
  if (
    CLI_PROVIDER_CAPABILITIES.antigravity.supportsConversationResume &&
    isValidConversationId(params.conversationId)
  ) {
    args.push('--conversation', params.conversationId.trim());
  }
  return args;
}

export function snapshotWorkspaceState(
  workspacePath: string,
  limit = 200
): Map<string, { size: number; mtimeMs: number }> {
  const snap = new Map<string, { size: number; mtimeMs: number }>();
  if (!fs.existsSync(workspacePath)) return snap;
  const walk = (dir: string, relBase: string) => {
    if (snap.size >= limit) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (snap.size >= limit) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else {
        try {
          const st = fs.statSync(full);
          snap.set(rel, { size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore unreadable entry
        }
      }
    }
  };
  walk(workspacePath, '');
  return snap;
}

export function diffWorkspaceSnapshots(
  before: ReadonlyMap<string, { size: number; mtimeMs: number }>,
  after: ReadonlyMap<string, { size: number; mtimeMs: number }>
): string[] {
  const changed: string[] = [];
  for (const [rel, meta] of after.entries()) {
    const prev = before.get(rel);
    if (!prev || prev.size !== meta.size || Math.abs(prev.mtimeMs - meta.mtimeMs) > 1) {
      changed.push(rel);
    }
  }
  return changed.sort();
}

export function listWorkspaceFilesSummary(workspacePath: string, limit = 40): string[] {
  if (!fs.existsSync(workspacePath)) return [];
  const results: string[] = [];
  const walk = (dir: string, relBase: string) => {
    if (results.length >= limit) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else {
        results.push(rel);
      }
    }
  };
  walk(workspacePath, '');
  return results;
}

export function buildCompactWorkspaceManifest(workspacePath: string, limit = 25): string[] {
  if (!fs.existsSync(workspacePath)) return [];
  const results: string[] = [];
  const walk = (dir: string, relBase: string) => {
    if (results.length >= limit) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else {
        try {
          const st = fs.statSync(full);
          const sizeLabel = st.size >= 1024 ? `${(st.size / 1024).toFixed(1)}KB` : `${st.size}B`;
          results.push(`${rel} (${sizeLabel})`);
        } catch {
          results.push(rel);
        }
      }
    }
  };
  walk(workspacePath, '');
  return results;
}

export function buildAntigravityWorkerPrompt(params: {
  title: string;
  instructions: string;
  workspacePath: string;
  attemptNumber: number;
  existingFiles: string[];
  compactManifest?: string[];
  reviewSummary?: string;
  requestedCorrections?: string[];
  verificationFailureHint?: string;
  conversationId?: string | null;
  changedFilesHint?: string[];
  partialSummaryHint?: string;
  divideRecommended?: boolean;
  stepTimeoutMs?: number | null;
}): string {
  const hasExisting = params.existingFiles.length > 0;
  const manifest = params.compactManifest?.length ? params.compactManifest : params.existingFiles;
  const retryOrExistingGuidance =
    params.attemptNumber > 1 || hasExisting
      ? [
          hasExisting
            ? `Existing files: ${manifest.slice(0, 25).join(', ')}.`
            : 'Retry attempt.',
          'FIRST inspect and test existing files before generating new code.',
          'Do NOT rewrite working application files unnecessarily—preserve verified working files and only create/update files where tests or requirements fail.'
        ].join(' ')
      : '';

  const correctionsList = Array.isArray(params.requestedCorrections)
    ? params.requestedCorrections.map((c) => c.trim()).filter(Boolean).slice(0, 5)
    : [];
  const reviewHint =
    params.attemptNumber > 1 && (params.reviewSummary || correctionsList.length > 0)
      ? [
          params.reviewSummary ? `Prior review: ${String(params.reviewSummary).slice(0, 240)}` : '',
          correctionsList.length ? `Required fixes: ${correctionsList.join('; ')}` : ''
        ]
          .filter(Boolean)
          .join(' ')
      : '';

  const partialHint =
    params.changedFilesHint?.length || params.partialSummaryHint
      ? [
          params.changedFilesHint?.length
            ? `Previous turn already created/updated: ${params.changedFilesHint.join(', ')}. Keep them and continue unfinished work.`
            : '',
          params.partialSummaryHint
            ? `Prior turn progress: ${params.partialSummaryHint.slice(0, 200)}`
            : ''
        ]
          .filter(Boolean)
          .join(' ')
      : '';

  const timeGuidance =
    params.divideRecommended && params.stepTimeoutMs
      ? `Turn time slice ~${Math.round(params.stepTimeoutMs / 1000)}s: focus cleanly on the next runnable increment, write tests, and deliver early if complete.`
      : 'Complete and test early once requirements pass.';

  const precheckHint = params.verificationFailureHint
    ? `Pre-check failure: ${params.verificationFailureHint.slice(0, 240)}`
    : '';

  return [
    `Task: ${params.title}.`,
    `Instructions: ${params.instructions}`,
    retryOrExistingGuidance,
    partialHint,
    reviewHint,
    precheckHint,
    `Scope: "${params.workspacePath}". ${timeGuidance} Run real automated tests.`,
    'List only genuinely modified files in modifiedFiles. If existing files pass without edits, return modifiedFiles: [] and name verified files in summary.',
    'Reply ONLY with JSON (single-line or multiline): {"summary":"...","modifiedFiles":["relative/path"],"commandsExecuted":["..."],"testResults":"...","passedTests":<int>,"failedTests":<int>}.'
  ]
    .filter(Boolean)
    .join(' ');
}

function extractBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escapeNext = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === '\\') {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          candidates.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return candidates;
}

export function parseAntigravityCliJson(stdout: string): {
  status?: string;
  response?: string;
  error?: string;
  conversation_id?: string;
  conversationId?: string;
  session_id?: string;
  sessionId?: string;
  usage?: RawProviderUsage;
} {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error('Antigravity CLI returned empty output.');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const objects = extractBalancedJsonObjects(trimmed);
    for (let i = objects.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(objects[i]);
      } catch {
        // continue scanning
      }
    }
    throw new Error(`Antigravity CLI returned non-JSON output: ${stdout.slice(0, 400)}`);
  }
}

export function extractConversationIdFromOutput(
  cliResult: ReturnType<typeof parseAntigravityCliJson> | null,
  stdout: string,
  stderr: string
): string | null {
  const directCandidates = [
    cliResult?.conversation_id,
    cliResult?.conversationId,
    cliResult?.session_id,
    cliResult?.sessionId
  ];
  for (const c of directCandidates) {
    if (isValidConversationId(c)) return c.trim();
  }
  const combined = `${stdout}\n${stderr}`;
  const m = /(?:conversation[_\s-]*id|session[_\s-]*id)["':=\s]+([a-zA-Z0-9._:-]{4,128})/i.exec(combined);
  if (m && isValidConversationId(m[1])) {
    return m[1].trim();
  }
  return null;
}

export function parseExecutionReportJson(responseText: string): Partial<{
  summary: string;
  modifiedFiles: string[];
  commandsExecuted: string[];
  testResults: string;
  passedTests: number;
  failedTests: number;
}> {
  const stripped = responseText
    .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
    .trim();
  if (stripped) {
    try {
      const direct = JSON.parse(stripped);
      if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
        return direct;
      }
    } catch {
      // fall through to balanced scan
    }
  }
  const objects = extractBalancedJsonObjects(responseText);
  for (let i = objects.length - 1; i >= 0; i -= 1) {
    try {
      const candidate = JSON.parse(objects[i]);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        return candidate;
      }
    } catch {
      // keep trying
    }
  }
  throw new DevBridgeDomainError(
    'MISSING_EXECUTION_EVIDENCE',
    `Antigravity AI response did not include valid structured JSON execution evidence: ${responseText.slice(0, 240)}`
  );
}

const PLACEHOLDER_EVIDENCE_RE = /^(none|n\/a|na|todo|tbd|skipped|not run|unknown)$/i;

/** Parse TAP / node:test pass, fail, skip counts and per-test identities cleanly. */
function parseNodeTestSummary(output: string): {
  passed: number;
  failed: number;
  skipped: number;
  totalTests: number;
  testCases: Omit<TestCaseIdentity, 'file'>[];
} | null {
  const passMatch = /(?:^|\n)(?:ℹ|#)\s+pass\s+(\d+)/m.exec(output);
  const failMatch = /(?:^|\n)(?:ℹ|#)\s+fail\s+(\d+)/m.exec(output);
  const skipMatch = /(?:^|\n)(?:ℹ|#)\s+skipped\s+(\d+)/m.exec(output);
  const todoMatch = /(?:^|\n)(?:ℹ|#)\s+todo\s+(\d+)/m.exec(output);
  const testsMatch = /(?:^|\n)(?:ℹ|#)\s+tests\s+(\d+)/m.exec(output);

  const testCases: Omit<TestCaseIdentity, 'file'>[] = [];
  let currentSuite = 'default';
  const lines = output.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const subMatch = /^\s*#\s+Subtest:\s+(.+?)\s*$/i.exec(line);
    if (subMatch) {
      currentSuite = subMatch[1].trim() || currentSuite;
      continue;
    }
    const tapMatch = /^(\s*)(not\s+)?ok\s+\d+\s+-\s+(.+?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/i.exec(line);
    if (tapMatch) {
      const indent = tapMatch[1] ?? '';
      const isNotOk = Boolean(tapMatch[2]);
      const rawName = tapMatch[3].trim();
      const directive = tapMatch[4]?.toUpperCase();
      const prevTrim = idx > 0 ? lines[idx - 1].trim() : '';
      const isGroupSummary = indent.length === 0 && (prevTrim === '}' || /\{\s*$/.test(prevTrim));
      if (isGroupSummary && testCases.length > 0) {
        continue;
      }
      if (!/\.m?js$|\.cjs$/i.test(rawName) || !isGroupSummary) {
        testCases.push({
          suite: currentSuite,
          test: rawName,
          status: directive === 'SKIP' || directive === 'TODO' ? 'SKIP' : isNotOk ? 'FAIL' : 'PASS',
          executionMode: 'node-test'
        });
      }
    }
  }

  if (passMatch || failMatch || skipMatch || testsMatch) {
    const passed = passMatch ? Number(passMatch[1]) : 0;
    const failed = failMatch ? Number(failMatch[1]) : 0;
    const skipped = (skipMatch ? Number(skipMatch[1]) : 0) + (todoMatch ? Number(todoMatch[1]) : 0);
    const totalTests = testsMatch ? Number(testsMatch[1]) : passed + failed + skipped;
    return { passed, failed, skipped, totalTests, testCases };
  }

  const tickCount = (output.match(/^✔\s+/gm) ?? []).length;
  const crossCount = (output.match(/^✖\s+/gm) ?? []).length;
  if (tickCount + crossCount > 0) {
    return { passed: tickCount, failed: crossCount, skipped: 0, totalTests: tickCount + crossCount, testCases };
  }

  if (testCases.length > 0) {
    const passed = testCases.filter((c) => c.status === 'PASS').length;
    const failed = testCases.filter((c) => c.status === 'FAIL').length;
    const skipped = testCases.filter((c) => c.status === 'SKIP').length;
    return { passed, failed, skipped, totalTests: testCases.length, testCases };
  }
  return null;
}

function buildTaskVerificationMeta(task: Record<string, unknown>) {
  return {
    targetFiles: Array.isArray(task.target_files)
      ? (task.target_files as unknown[]).map(String)
      : undefined,
    verificationMethod:
      typeof task.verification_method === 'string' ? task.verification_method : undefined,
    acceptanceCriteria: Array.isArray(task.acceptance_criteria)
      ? (task.acceptance_criteria as unknown[]).map(String)
      : undefined,
    instructions: String(task.instructions ?? '')
  };
}

function isSubstantiveBackendFile(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 40) return false;
    const body = fs.readFileSync(filePath, 'utf8').trim();
    if (body.length < 40) return false;
    return /\b(?:createServer|listen|http|https|express|fastify|hono|koa|DatabaseSync|better-sqlite3|sqlite|fetch|req|res|router|routes?)\b/i.test(
      body
    );
  } catch {
    return false;
  }
}

function testsExerciseBackendTargets(
  workspacePath: string,
  testFiles: readonly string[],
  requiredTargets: readonly string[]
): boolean {
  const nonTestTargets = requiredTargets.filter(
    (rel) => !/(?:^|\/)[^/]+\.(?:test|spec)\.(?:js|mjs|cjs|ts)$/i.test(rel)
  );
  const targetBasenames = nonTestTargets.map((t) => path.basename(t).toLowerCase());
  for (const rel of testFiles) {
    try {
      const text = fs.readFileSync(path.join(workspacePath, rel), 'utf8');
      const referencesTarget =
        targetBasenames.length === 0 || targetBasenames.some((base) => text.toLowerCase().includes(base));
      const invokesHttpOrServer = /\b(?:fetch\(|http\.request|http\.get|createServer|listen\(|127\.0\.0\.1|localhost|spawn\(|DatabaseSync|sqlite|\/api\/)\b/i.test(
        text
      );
      if (referencesTarget && invokesHttpOrServer) {
        return true;
      }
    } catch {
      // ignore unreadable test file
    }
  }
  return false;
}

/**
 * Zero-token deterministic local test verification for retries/recovery when working app + test files already exist.
 */
export function runDeterministicWorkspaceVerification(
  workspacePath: string,
  existingFiles: readonly string[],
  timeoutMs = 15_000,
  taskMeta?: {
    targetFiles?: readonly string[];
    verificationMethod?: string;
    acceptanceCriteria?: readonly string[];
    instructions?: string;
  }
): {
  verified: boolean;
  summary?: string;
  commandsExecuted?: string[];
  testResults?: string;
  passedTests?: number;
  failedTests?: number;
  skippedTests?: number;
  testCases?: TestCaseIdentity[];
  failureHint?: string;
} {
  const resolvedRoot = fs.realpathSync(workspacePath);
  const existingSet = new Set(existingFiles.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()));
  const requiredTargets = Array.isArray(taskMeta?.targetFiles)
    ? taskMeta.targetFiles.map((f) => String(f ?? '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()).filter(Boolean)
    : [];
  const missingTarget = requiredTargets.find((target) => !existingSet.has(target));
  if (missingTarget) {
    return {
      verified: false,
      failureHint: `Required target file "${missingTarget}" does not exist yet in workspace.`
    };
  }

  for (const relTarget of requiredTargets) {
    const absTarget = path.resolve(resolvedRoot, relTarget);
    if (!fs.existsSync(absTarget)) {
      return { verified: false, failureHint: `Target file "${relTarget}" is missing.` };
    }
    const content = fs.readFileSync(absTarget, 'utf8').trim();
    if (!content) {
      return {
        verified: false,
        failureHint: `Required target file "${relTarget}" is empty (0 non-whitespace bytes).`
      };
    }
  }

  const combinedTaskContext = [
    taskMeta?.verificationMethod ?? '',
    taskMeta?.instructions ?? '',
    ...(Array.isArray(taskMeta?.acceptanceCriteria) ? taskMeta.acceptanceCriteria : [])
  ].join(' ');
  const requiresBackendVerification =
    taskMeta?.verificationMethod === 'http_api_and_db_restart' ||
    /\b(?:rest|sqlite|database|api|server|orders?|stock|persist)\b/i.test(combinedTaskContext);
  if (requiresBackendVerification && requiredTargets.length === 0) {
    return {
      verified: false,
      failureHint: 'Backend/persistence task requires target_files and full API verification rather than generic existing-test skip.'
    };
  }

  const testFiles = existingFiles.filter(
    (rel) => /(?:^|\/)[^/]+\.(?:test|spec)\.(?:js|mjs|cjs)$/i.test(rel)
  );
  const appFiles = existingFiles.filter((rel) => !testFiles.includes(rel));
  if (testFiles.length === 0 || appFiles.length === 0) {
    return { verified: false };
  }

  if (requiresBackendVerification) {
    const serverTargets = requiredTargets.filter(
      (t) =>
        /(?:server|api|app|db|store|backend)/i.test(t) &&
        !/(?:^|\/)[^/]+\.(?:test|spec)\./i.test(t)
    );
    const substantiveTarget =
      serverTargets.length === 0 ||
      serverTargets.every((t) => isSubstantiveBackendFile(path.resolve(resolvedRoot, t)));
    if (!substantiveTarget) {
      return {
        verified: false,
        failureHint: `Backend target file (${serverTargets.join(', ')}) lacks runnable server/API/persistence implementation.`
      };
    }
    if (!testsExerciseBackendTargets(resolvedRoot, testFiles, requiredTargets)) {
      return {
        verified: false,
        failureHint: `Existing tests (${testFiles.join(', ')}) do not exercise backend targets or HTTP/persistence endpoints (${requiredTargets.join(', ')}).`
      };
    }
  }

  let totalPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  const collectedCases: TestCaseIdentity[] = [];
  const commandsExecuted: string[] = [];

  for (const tf of testFiles.slice(0, 20)) {
    const cmdArgs = ['--test', '--test-reporter=tap', tf];
    commandsExecuted.push(`node ${cmdArgs.join(' ')}`);
    const cleanTestEnv = { ...process.env };
    delete cleanTestEnv.NODE_TEST_CONTEXT;
    delete cleanTestEnv.NODE_CHANNEL_FD;
    try {
      const stdout = execFileSync(process.execPath, cmdArgs, {
        cwd: resolvedRoot,
        env: cleanTestEnv,
        encoding: 'utf8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const counts = parseNodeTestSummary(stdout);
      if (!counts) {
        return {
          verified: false,
          failureHint: `Test file ${tf} emitted no parseable TAP/node:test counts.`
        };
      }
      totalPassed += counts.passed;
      totalFailed += counts.failed;
      totalSkipped += counts.skipped;
      for (const c of counts.testCases) {
        collectedCases.push({ ...c, file: tf });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        verified: false,
        failureHint: `Existing tests failed in ${tf} (${msg.slice(0, 200)}).`
      };
    }
  }

  if (totalFailed === 0 && totalPassed > 0 && totalSkipped === 0) {
    return {
      verified: true,
      summary: `Verification-only recovery passed on existing workspace files (${appFiles.slice(0, 8).join(', ')}) without modifying code.`,
      commandsExecuted,
      testResults: `${totalPassed} passed, 0 failed (${testFiles.join(', ')})`,
      passedTests: totalPassed,
      failedTests: 0,
      skippedTests: 0,
      testCases: collectedCases
    };
  }
  return {
    verified: false,
    passedTests: totalPassed,
    failedTests: totalFailed,
    skippedTests: totalSkipped,
    testCases: collectedCases,
    failureHint:
      totalPassed === 0 && totalSkipped > 0
        ? `Existing test run only skipped tests (${totalSkipped} skipped, 0 passed); skipped tests cannot satisfy verification.`
        : `Existing test run did not pass (${totalPassed} passed, ${totalFailed} failed, ${totalSkipped} skipped).`
  };
}

function isEcommerceStoreBackendContext(
  workspacePath: string,
  task: Record<string, unknown>,
  briefSpec?: ProjectBriefSpec
): boolean {
  const combined = [
    String(task.title ?? ''),
    String(task.instructions ?? ''),
    String(briefSpec?.description ?? ''),
    ...(briefSpec?.requirements.map((r) => r.sourceText) ?? [])
  ].join(' ');
  const mentionsEcommerce =
    /\b(?:\/api\/products|\/api\/cart|\/api\/orders|products?\b.*\bcart\b.*\border|e-?commerce|storefront)\b/i.test(
      combined
    );
  const serverFile = ['server.mjs', 'server.js', 'src/server.mjs', 'src/server.js']
    .map((f) => path.join(workspacePath, f))
    .find((p) => fs.existsSync(p));
  if (!mentionsEcommerce || !serverFile) return false;
  try {
    const body = fs.readFileSync(serverFile, 'utf8');
    return body.includes('/api/products') && body.includes('/api/orders');
  } catch {
    return false;
  }
}

function validateBackendTargetAndTests(
  workspacePath: string,
  targetFiles: readonly string[],
  testFiles: readonly string[]
): { ok: boolean; reason: string } {
  const backendTargets = targetFiles.filter(
    (t) =>
      /(?:server|api|app|db|store|backend)/i.test(t) &&
      !/(?:^|\/)[^/]+\.(?:test|spec)\./i.test(t)
  );
  for (const bt of backendTargets) {
    if (!isSubstantiveBackendFile(path.join(workspacePath, bt))) {
      return { ok: false, reason: `Backend target ${bt} is empty or lacks runnable HTTP/DB handler logic.` };
    }
  }
  if (!testsExerciseBackendTargets(workspacePath, testFiles, targetFiles)) {
    return { ok: false, reason: 'Workspace tests do not exercise backend endpoints or persistence targets.' };
  }
  return { ok: true, reason: 'ok' };
}

async function runRuntimeTaskVerification(params: {
  workspacePath: string;
  task: Record<string, unknown>;
  briefSpec?: ProjectBriefSpec;
  attemptNumber: number;
  projectId: string;
  briefRevision: number;
  briefHash: string;
  commandsExecuted: string[];
  workRes: {
    passedTests: number;
    failedTests: number;
    testResults: string;
    modifiedFiles: string[];
  };
}): Promise<{
  evidence: Record<string, unknown>;
  verificationRunId: string;
  sourceFingerprint: string;
  runtimePassed: number;
  runtimeFailed: number;
  runtimeCommands: string[];
  runtimeTestResults: string;
}> {
  const existingFiles = listWorkspaceFilesSummary(params.workspacePath);
  const testFiles = existingFiles.filter((rel) => /(?:^|\/)[^/]+\.(?:test|spec)\.(?:js|mjs|cjs)$/i.test(rel));
  const fullFingerprint = computeWorkspaceSourceFingerprint(params.workspacePath);
  const targetFiles = Array.isArray(params.task.target_files)
    ? (params.task.target_files as unknown[]).map(String).filter(Boolean)
    : [];
  const taskFingerprint =
    targetFiles.length > 0
      ? computeWorkspaceSourceFingerprint(params.workspacePath, targetFiles)
      : fullFingerprint;
  const reqIds = Array.isArray(params.task.requirement_ids)
    ? (params.task.requirement_ids as unknown[]).map(String).filter(Boolean)
    : [];
  const localTaskId = String(params.task.id ?? params.task.task_id ?? params.task.task_key ?? '');
  const nowIso = new Date().toISOString();
  const verificationRunId = `vrun-${String(params.task.task_key ?? localTaskId)}-${params.attemptNumber}-${Date.now()}`;

  const collectedCases: TestCaseIdentity[] = [];
  const executedCommands: string[] = [];
  const checkedOutputs: string[] = [];
  let passedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  for (const tf of testFiles.slice(0, 20)) {
    const cmdArgs = ['--test', '--test-reporter=tap', tf];
    executedCommands.push(`node ${cmdArgs.join(' ')}`);
    const cleanTestEnv = { ...process.env };
    delete cleanTestEnv.NODE_TEST_CONTEXT;
    delete cleanTestEnv.NODE_CHANNEL_FD;
    try {
      const stdout = execFileSync(process.execPath, cmdArgs, {
        cwd: params.workspacePath,
        env: cleanTestEnv,
        encoding: 'utf8',
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const parsed = parseNodeTestSummary(stdout);
      if (parsed) {
        passedCount += parsed.passed;
        failedCount += parsed.failed;
        skippedCount += parsed.skipped;
        for (const tc of parsed.testCases) {
          collectedCases.push({ ...tc, file: tf });
        }
        checkedOutputs.push(`${tf}: ${parsed.passed} passed, ${parsed.failed} failed, ${parsed.skipped} skipped`);
      } else {
        failedCount += 1;
        checkedOutputs.push(`${tf}: no TAP test results parsed`);
      }
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const rawOut = `${String(e?.stdout ?? '')}\n${String(e?.stderr ?? '')}`;
      const parsed = parseNodeTestSummary(rawOut);
      if (parsed) {
        passedCount += parsed.passed;
        failedCount += Math.max(1, parsed.failed);
        skippedCount += parsed.skipped;
        for (const tc of parsed.testCases) {
          collectedCases.push({ ...tc, file: tf });
        }
      } else {
        failedCount += 1;
      }
      checkedOutputs.push(`${tf} failed: ${String(e?.message ?? err).slice(0, 180)}`);
    }
  }

  let backendVerifiedResult: Awaited<ReturnType<typeof verifyRealBackendService>> | null = null;
  const verMethod = String(params.task.verification_method ?? '');
  const taskNeedsBackend =
    verMethod === 'http_api_and_db_restart' ||
    reqIds.some((rid) => params.briefSpec?.requirements.find((r) => r.id === rid)?.category === 'backend');

  if (taskNeedsBackend && isEcommerceStoreBackendContext(params.workspacePath, params.task, params.briefSpec)) {
    const serverEntry = ['server.mjs', 'server.js', 'src/server.mjs', 'src/server.js'].find((f) =>
      fs.existsSync(path.join(params.workspacePath, f))
    );
    if (serverEntry) {
      backendVerifiedResult = await verifyRealBackendService({
        workspaceDir: params.workspacePath,
        serverCommand: process.execPath,
        serverArgs: [serverEntry],
        requireDemoPaymentSafety: true
      }).catch((err) => ({
        passed: false,
        executionMode: 'http-integration' as const,
        command: `node ${serverEntry}`,
        checks: [],
        failedChecks: ['backend_startup'],
        diagnostics: [err instanceof Error ? err.message : String(err)]
      }));
      executedCommands.push(backendVerifiedResult.command);
      for (const ch of backendVerifiedResult.checks) {
        collectedCases.push({
          file: serverEntry,
          suite: 'http-integration',
          test: ch.checkId,
          status: ch.passed ? 'PASS' : 'FAIL',
          executionMode: 'http-integration'
        });
        checkedOutputs.push(ch.detail);
      }
      if (!backendVerifiedResult.passed) {
        failedCount += Math.max(1, backendVerifiedResult.failedChecks.length);
      } else {
        passedCount += Math.max(1, backendVerifiedResult.checks.length);
      }
    }
  }

  const safetyFinding = scanDemoPaymentSafety(params.workspacePath, { requireDemoLabel: true });
  const testsPass =
    failedCount === 0 &&
    passedCount > 0 &&
    skippedCount === 0 &&
    (backendVerifiedResult === null || backendVerifiedResult.passed);

  const requirementChecks: RequirementEvidenceRecord[] = reqIds.map((rid) => {
    const reqObj = params.briefSpec?.requirements.find((r) => r.id === rid);
    const isPaymentReq =
      Boolean(reqObj?.isConstraint && /\b(?:card|cvv|cvc|payment|credential)\b/i.test(reqObj.sourceText)) ||
      verMethod === 'security_and_payment_safety';
    const isBackendReq = reqObj?.category === 'backend' || verMethod === 'http_api_and_db_restart';

    let reqPassed = testsPass;
    let execMode: RequirementEvidenceRecord['executionMode'] = 'node-test';
    let diagnostics = checkedOutputs.join(' | ');
    let outputsForReq = [...checkedOutputs];

    if (isPaymentReq) {
      execMode = 'static-check';
      reqPassed = safetyFinding.passed && (testFiles.length === 0 ? true : testsPass);
      outputsForReq = safetyFinding.passed
        ? ['scanDemoPaymentSafety: 0 real credential inputs; simulated checkout demo verified.', ...checkedOutputs]
        : safetyFinding.findings;
      diagnostics = safetyFinding.passed ? 'Demo payment safety scan passed.' : safetyFinding.findings.join('; ');
    } else if (isBackendReq) {
      execMode = backendVerifiedResult ? 'http-integration' : 'node-test';
      if (backendVerifiedResult) {
        reqPassed = backendVerifiedResult.passed && failedCount === 0;
        diagnostics = backendVerifiedResult.passed
          ? `Isolated HTTP + restart persistence passed (${backendVerifiedResult.checks.length} checks).`
          : `Backend verification failed: ${backendVerifiedResult.failedChecks.join(', ')}`;
      } else {
        const metaCheck = validateBackendTargetAndTests(params.workspacePath, targetFiles, testFiles);
        if (!metaCheck.ok) {
          reqPassed = false;
          diagnostics = metaCheck.reason;
        }
      }
    } else if (testFiles.length === 0) {
      reqPassed = false;
      diagnostics = 'No real workspace test files executed for this requirement.';
    }

    return {
      requirementId: rid,
      taskId: localTaskId,
      attemptNumber: params.attemptNumber,
      briefRevision: params.briefRevision,
      briefHash: params.briefHash,
      executionMode: execMode,
      passed: reqPassed,
      sourceFingerprint: fullFingerprint,
      taskSourceFingerprint: taskFingerprint,
      timestamp: nowIso,
      command: executedCommands[0] ?? 'node --test --test-reporter=tap',
      exitCode: reqPassed ? 0 : 1,
      checkedOutputs: outputsForReq.slice(0, 12),
      testCases: collectedCases,
      diagnostics
    };
  });

  const evidence: Record<string, unknown> = {
    projectId: params.projectId,
    briefRevision: params.briefRevision,
    briefHash: params.briefHash,
    verificationRunId,
    executionMode: backendVerifiedResult ? 'http-integration' : 'node-test',
    timestamp: nowIso,
    sourceFingerprint: fullFingerprint,
    taskSourceFingerprint: taskFingerprint,
    testCases: collectedCases,
    checkedOutputs: checkedOutputs.slice(0, 20),
    requirementChecks
  };

  const finalPassed = testFiles.length > 0 || backendVerifiedResult ? passedCount : params.workRes.passedTests;
  const finalFailed = testFiles.length > 0 || backendVerifiedResult ? failedCount : params.workRes.failedTests;
  return {
    evidence,
    verificationRunId,
    sourceFingerprint: fullFingerprint,
    runtimePassed: finalPassed,
    runtimeFailed: finalFailed,
    runtimeCommands: executedCommands.length > 0 ? executedCommands : params.commandsExecuted,
    runtimeTestResults:
      executedCommands.length > 0
        ? `${finalPassed} passed, ${finalFailed} failed${skippedCount > 0 ? `, ${skippedCount} skipped` : ''} (${testFiles.join(', ')})`
        : params.workRes.testResults
  };
}

/** Validate report fields before checking workspace containment and submitting evidence. */
export function validateExecutionReportFields(
  parsed: ReturnType<typeof parseExecutionReportJson>,
  existingFiles: readonly string[]
) {
  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
  const testResults = typeof parsed.testResults === 'string' ? parsed.testResults.trim() : '';
  const modifiedFiles = Array.isArray(parsed.modifiedFiles)
    ? parsed.modifiedFiles.map((f) => String(f).trim()).filter(Boolean)
    : [];
  const commandsExecuted = Array.isArray(parsed.commandsExecuted)
    ? parsed.commandsExecuted.map((c) => String(c).trim()).filter(Boolean)
    : [];
  const passedTests = parsed.passedTests;
  const failedTests = parsed.failedTests;

  if (
    !summary ||
    summary.length < 4 ||
    PLACEHOLDER_EVIDENCE_RE.test(summary) ||
    !testResults ||
    PLACEHOLDER_EVIDENCE_RE.test(testResults) ||
    !Array.isArray(parsed.modifiedFiles) ||
    parsed.modifiedFiles.some((f) => typeof f !== 'string' || !f.trim()) ||
    (modifiedFiles.length === 0 && existingFiles.length === 0) ||
    commandsExecuted.length === 0 ||
    commandsExecuted.some((c) => PLACEHOLDER_EVIDENCE_RE.test(c)) ||
    typeof passedTests !== 'number' ||
    !Number.isInteger(passedTests) ||
    passedTests < 0 ||
    typeof failedTests !== 'number' ||
    !Number.isInteger(failedTests) ||
    failedTests < 0 ||
    passedTests + failedTests === 0
  ) {
    throw new DevBridgeDomainError(
      'MISSING_EXECUTION_EVIDENCE',
      'Antigravity AI did not return complete verified execution and test evidence (summary, modifiedFiles, commandsExecuted, testResults, passedTests, failedTests with >= 1 executed test).'
    );
  }

  return { summary, modifiedFiles, commandsExecuted, testResults, passedTests, failedTests };
}

async function runAntigravityCliStep(params: {
  agyExe: string;
  agyArgsPrefix?: readonly string[];
  projectId: string;
  taskId?: string;
  workspacePath: string;
  task: Record<string, unknown>;
  attemptNumber: number;
  timeoutMs: number | null;
  verificationFailureHint?: string;
  conversationId?: string | null;
  changedFilesHint?: string[];
  partialSummaryHint?: string;
  divideRecommended?: boolean;
  logger: ReturnType<typeof createStderrLogger>;
  onProcessSpawned?: ProcessSpawnTracker;
  onProgress?: (event: WorkerProgressEvent) => void;
}): Promise<{
  summary: string;
  modifiedFiles: string[];
  commandsExecuted: string[];
  testResults: string;
  passedTests: number;
  failedTests: number;
  providerInputTokens: number;
  providerCachedTokens: number;
  providerOutputTokens: number;
  conversationId?: string | null;
}> {
  const title = String(params.task.title ?? 'Implement task');
  const instructions = String(params.task.instructions ?? 'Implement and test in workspace.');
  const beforeSnapshot = snapshotWorkspaceState(params.workspacePath);
  const existingFiles = listWorkspaceFilesSummary(params.workspacePath);
  const compactManifest = buildCompactWorkspaceManifest(params.workspacePath);
  const requestedCorrections = Array.isArray(params.task.requested_corrections)
    ? params.task.requested_corrections.map((c) => String(c))
    : undefined;
  const prompt = buildAntigravityWorkerPrompt({
    title,
    instructions,
    workspacePath: params.workspacePath,
    attemptNumber: params.attemptNumber,
    existingFiles,
    compactManifest,
    reviewSummary:
      typeof params.task.latest_review_summary === 'string'
        ? params.task.latest_review_summary
        : undefined,
    requestedCorrections,
    verificationFailureHint: params.verificationFailureHint,
    conversationId: params.conversationId,
    changedFilesHint: params.changedFilesHint,
    partialSummaryHint: params.partialSummaryHint,
    divideRecommended: params.divideRecommended,
    stepTimeoutMs: params.timeoutMs
  });

  const printTimeoutSec = computeWorkerPrintTimeoutSeconds(params.timeoutMs);
  const cliArgs = buildAntigravityCliArgs({
    prompt,
    workspacePath: params.workspacePath,
    printTimeoutSec,
    conversationId: params.conversationId
  });
  const args = [...(params.agyArgsPrefix ?? []), ...cliArgs];

  params.logger.info('antigravity_worker_spawn', {
    agyExe: params.agyExe,
    workspacePath: params.workspacePath,
    attemptNumber: params.attemptNumber,
    timeoutMs: params.timeoutMs,
    printTimeoutSec,
    conversationId: params.conversationId ?? null,
    existingFilesCount: existingFiles.length
  });

  const { stdout, stderr, exitCode, nodeTimedOut, elapsedMs } = await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    nodeTimedOut: boolean;
    elapsedMs: number;
  }>((resolve, reject) => {
    const child = spawn(params.agyExe, args, {
      cwd: params.workspacePath,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    const unregister = params.onProcessSpawned?.({
      id: `agy-${Date.now()}-${child.pid ?? 'unknown'}`,
      pid: child.pid,
      kill: (sig) => child.kill(sig)
    });

    let out = '';
    let err = '';
    let settled = false;
    const startedAt = Date.now();
    let lastProgressAt = 0;

    const emitRunning = (force = false) => {
      const now = Date.now();
      if (!force && now - lastProgressAt < 5000) return;
      lastProgressAt = now;
      params.onProgress?.({
        projectId: params.projectId,
        taskId: params.taskId,
        phase: 'running',
        message: `Antigravity AI running (pid=${child.pid ?? 'unknown'}, ${Math.round((now - startedAt) / 1000)}s, ${out.length}B stdout${params.timeoutMs ? `, budget ${Math.round(params.timeoutMs / 1000)}s` : ''})`,
        pid: child.pid,
        elapsedMs: now - startedAt,
        stdoutBytes: out.length,
        stderrBytes: err.length
      });
    };
    emitRunning(true);
    const progressTimer = setInterval(() => emitRunning(true), 5000);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearInterval(progressTimer);
      if (unregister) unregister();
    };

    if (params.timeoutMs !== null && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          if (process.platform === 'win32' && child.pid) {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
          } else {
            child.kill('SIGKILL');
          }
        } catch {
          // ignore kill error
        }
        cleanup();
        resolve({
          stdout: out,
          stderr: err,
          exitCode: null,
          nodeTimedOut: true,
          elapsedMs: Date.now() - startedAt
        });
      }, params.timeoutMs);
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      emitRunning();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
      emitRunning();
    });
    child.on('error', (spawnErr) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(spawnErr);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: out,
        stderr: err,
        exitCode: code,
        nodeTimedOut: false,
        elapsedMs: Date.now() - startedAt
      });
    });
  });

  const afterSnapshot = snapshotWorkspaceState(params.workspacePath);
  const changedFiles = diffWorkspaceSnapshots(beforeSnapshot, afterSnapshot);
  const afterFiles = listWorkspaceFilesSummary(params.workspacePath);

  let cliResult: ReturnType<typeof parseAntigravityCliJson> | null = null;
  let cliParseErr: unknown = null;
  if (stdout.trim()) {
    try {
      cliResult = parseAntigravityCliJson(stdout);
    } catch (err) {
      cliParseErr = err;
    }
  }

  const capturedConversationId =
    extractConversationIdFromOutput(cliResult, stdout, stderr) ??
    (isValidConversationId(params.conversationId) ? params.conversationId.trim() : null);

  const normalizedUsage = normalizeProviderTokenTelemetry(cliResult?.usage, 'antigravity');
  if (normalizedUsage.status === 'inconsistent') {
    params.logger.warn('antigravity_inconsistent_token_telemetry', {
      taskId: params.taskId ?? null,
      reason: normalizedUsage.reason ?? 'unknown'
    });
  }

  params.logger.info('antigravity_worker_exit', {
    exitCode,
    nodeTimedOut,
    elapsedMs,
    stdoutBytes: stdout.length,
    stderrBytes: stderr.length,
    changedFilesCount: changedFiles.length,
    conversationId: capturedConversationId,
    telemetryStatus: normalizedUsage.status
  });

  const isDeadlineExceeded =
    nodeTimedOut ||
    exitCode === CLI_PROVIDER_CAPABILITIES.antigravity.deadlineExitCode ||
    /DEADLINE_EXCEEDED|print_timeout/i.test(stderr) ||
    /DEADLINE_EXCEEDED|print_timeout/i.test(String(cliResult?.error ?? '')) ||
    /^(TIMEOUT|DEADLINE_EXCEEDED)$/i.test(String(cliResult?.status ?? ''));

  const resolvedRoot = fs.realpathSync(params.workspacePath);
  const validateReport = (responseText: string) => {
    const parsed = parseExecutionReportJson(responseText);
    const validated = validateExecutionReportFields(parsed, afterFiles);
    const invalidOrMissing = validated.modifiedFiles.filter((rel) => {
      const candidate = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(resolvedRoot, rel);
      const cNorm = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
      const rNorm = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
      if (cNorm !== rNorm && !cNorm.startsWith(`${rNorm}${path.sep}`)) {
        return true;
      }
      if (!fs.existsSync(candidate)) {
        return true;
      }
      try {
        const realCandidate = fs.realpathSync(candidate);
        const rcNorm = process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate;
        return rcNorm !== rNorm && !rcNorm.startsWith(`${rNorm}${path.sep}`);
      } catch {
        return true;
      }
    });
    if (invalidOrMissing.length > 0) {
      throw new DevBridgeDomainError(
        'MISSING_EXECUTION_EVIDENCE',
        `Reported modifiedFiles missing or outside workspace ${params.workspacePath}: ${invalidOrMissing.join(', ')}`
      );
    }
    return validated;
  };

  if (isDeadlineExceeded) {
    // 1. Check whether partial response already contains a complete, valid report before timing out.
    if (cliResult?.response) {
      try {
        const validated = validateReport(String(cliResult.response));
        return {
          ...validated,
          providerInputTokens: normalizedUsage.inputTokens,
          providerCachedTokens: normalizedUsage.cachedTokens,
          providerOutputTokens: normalizedUsage.outputTokens,
          conversationId: capturedConversationId
        };
      } catch {
        // continue to deterministic file verification / partial timeout recovery
      }
    }

    // 2. If generated/updated workspace files already pass deterministic verification, recover without another AI call.
    if (changedFiles.length > 0 || (existingFiles.length === 0 && afterFiles.length > 0)) {
      const recovery = runDeterministicWorkspaceVerification(
        params.workspacePath,
        afterFiles,
        15_000,
        buildTaskVerificationMeta(params.task)
      );
      if (recovery.verified) {
        params.onProgress?.({
          projectId: params.projectId,
          taskId: params.taskId,
          phase: 'testing',
          message: `Recovered completed workspace after CLI timeout (${recovery.testResults}).`
        });
        return {
          summary: `${recovery.summary} Recovered directly after turn deadline (${Math.round(elapsedMs / 1000)}s).`,
          modifiedFiles: changedFiles.length > 0 ? changedFiles : afterFiles.slice(0, 20),
          commandsExecuted: recovery.commandsExecuted!,
          testResults: recovery.testResults!,
          passedTests: recovery.passedTests!,
          failedTests: recovery.failedTests!,
          providerInputTokens: normalizedUsage.inputTokens,
          providerCachedTokens: normalizedUsage.cachedTokens,
          providerOutputTokens: normalizedUsage.outputTokens,
          conversationId: capturedConversationId
        };
      }
    }

    const partialResponseSnippet = cliResult?.response
      ? String(cliResult.response).slice(0, 600)
      : stdout.slice(-400);

    const diagnostics: WorkerDiagnostics = {
      isTimeout: true,
      isDeadlineExceeded: true,
      exitCode,
      conversationId: capturedConversationId,
      conversationSupportedForResume: Boolean(
        capturedConversationId && CLI_PROVIDER_CAPABILITIES.antigravity.supportsConversationResume
      ),
      changedFiles,
      partialSummary: partialResponseSnippet,
      partialStdoutBytes: stdout.length,
      elapsedMs,
      inputTokens: normalizedUsage.inputTokens,
      cachedTokens: normalizedUsage.cachedTokens,
      outputTokens: normalizedUsage.outputTokens
    };

    const budgetDesc =
      params.timeoutMs !== null ? `${Math.round(params.timeoutMs / 1000)}s step budget` : 'turn';
    const fileDesc =
      changedFiles.length > 0
        ? ` Preserved ${changedFiles.length} file(s): ${changedFiles.slice(0, 6).join(', ')}.`
        : '';
    throw new WorkerPartialTimeoutError(
      `Antigravity CLI hit ${cliResult?.status ?? 'DEADLINE_EXCEEDED'} (exit=${exitCode ?? 'SIGKILL'}, ${Math.round(elapsedMs / 1000)}s/${budgetDesc}).${fileDesc}`,
      diagnostics
    );
  }

  if (exitCode !== 0) {
    throw new Error(
      `Antigravity CLI exited with code ${exitCode}. stderr=${stderr.slice(0, 400)} stdout=${stdout.slice(0, 400)}`
    );
  }

  if (!cliResult) {
    throw cliParseErr instanceof Error
      ? cliParseErr
      : new Error('Antigravity CLI returned invalid JSON output.');
  }

  if (cliResult.status && cliResult.status !== 'SUCCESS') {
    throw new Error(
      `Antigravity CLI returned status=${cliResult.status}: ${cliResult.error || cliResult.response || ''}`
    );
  }

  const responseText = String(cliResult.response ?? '');
  const { summary, modifiedFiles, commandsExecuted, testResults, passedTests, failedTests } =
    validateReport(responseText);

  return {
    summary,
    modifiedFiles,
    commandsExecuted,
    testResults,
    passedTests,
    failedTests,
    providerInputTokens: normalizedUsage.inputTokens,
    providerCachedTokens: normalizedUsage.cachedTokens,
    providerOutputTokens: normalizedUsage.outputTokens,
    conversationId: capturedConversationId
  };
}

export function createRealEngineAdapters(options: RealEngineAdapterOptions): EngineAdapters {
  const mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
  const defaultPlannerReviewerTimeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs !== null && Number.isFinite(options.timeoutMs)
      ? Math.max(5_000, Math.round(options.timeoutMs))
      : null;
  const defaultWorkerTimeoutMs =
    options.workerTimeoutMs !== undefined &&
    options.workerTimeoutMs !== null &&
    Number.isFinite(options.workerTimeoutMs)
      ? Math.max(5_000, Math.round(options.workerTimeoutMs))
      : null;
  const cliMaxTurnTimeoutMs =
    options.cliMaxTurnTimeoutMs !== undefined &&
    options.cliMaxTurnTimeoutMs !== null &&
    Number.isFinite(options.cliMaxTurnTimeoutMs) &&
    options.cliMaxTurnTimeoutMs > 0
      ? Math.round(options.cliMaxTurnTimeoutMs)
      : null;

  const resolveEffectiveStepTimeout = (
    stepTimeoutMs: number | null | undefined,
    fallback: number | null
  ): number | null => {
    const raw = stepTimeoutMs !== undefined ? stepTimeoutMs : fallback;
    if (raw === null || raw === undefined || !Number.isFinite(raw) || raw <= 0) {
      return null;
    }
    const clampedToTurnCap =
      cliMaxTurnTimeoutMs !== null ? Math.min(raw, cliMaxTurnTimeoutMs) : raw;
    return Math.max(5_000, Math.round(clampedToTurnCap));
  };

  const env = { ...process.env, DEVBRIDGE_STORE_DIR: options.storeDir };
  const logger = createStderrLogger('devbridge-real-adapters');

  let cachedPlanner: CodexPlannerRunner | null = null;
  let cachedReviewer: CodexReviewRunner | null = null;
  const getPlanner = () => {
    if (!cachedPlanner) {
      const codexExe = options.codexExecutable ?? resolveCodexExecutable();
      cachedPlanner = new CodexPlannerRunner({
        codexExecutable: codexExe,
        mcpServerName,
        storeDirOverride: options.storeDir,
        dedupStatePath: path.join(options.storeDir, 'planner-dedup.json'),
        timeoutMs: defaultPlannerReviewerTimeoutMs,
        logger
      });
    }
    return cachedPlanner;
  };
  const getReviewer = () => {
    if (!cachedReviewer) {
      const codexExe = options.codexExecutable ?? resolveCodexExecutable();
      cachedReviewer = new CodexReviewRunner({
        codexExecutable: codexExe,
        mcpServerName,
        storeDirOverride: options.storeDir,
        dedupStatePath: path.join(options.storeDir, 'review-dedup.json'),
        timeoutMs: defaultPlannerReviewerTimeoutMs,
        logger
      });
    }
    return cachedReviewer;
  };

  return {
    async runPlanner({
      userId,
      projectId,
      goalSummary,
      project,
      briefSpec,
      workspacePath,
      stepTimeoutMs
    }): Promise<PlannerOutput> {
      const canonicalWorkspace = validateAndAuthorizeWorkspacePath(workspacePath, options.workspaceGuard);
      const effectiveBrief =
        briefSpec ??
        parseProjectBrief({
          projectId,
          name: String(project?.name ?? `Project ${projectId}`),
          description: String(project?.description ?? goalSummary),
          rawFeatures: String(project?.raw_features ?? ''),
          featuresList: Array.isArray(project?.requirements)
            ? (project?.requirements as unknown[]).map(String)
            : [],
          projectTypes: Array.isArray(project?.project_types)
            ? (project?.project_types as unknown[]).map(String)
            : undefined,
          languages: String(project?.preferred_languages ?? ''),
          instructions: String(project?.additional_instructions ?? ''),
          targetDurationMinutes: Number(project?.target_duration_minutes ?? 0),
          revision: Number(project?.brief_revision ?? 1)
        });
      const fullRequirements =
        effectiveBrief.requirements.length > 0
          ? effectiveBrief.requirements.map((r) => r.sourceText)
          : [goalSummary];
      const briefChunks = buildBoundedBriefChunks(effectiveBrief, 12_000);
      const manifestCheck = verifyManifestCompleteness(
        effectiveBrief,
        briefChunks.chunks.flatMap((c) => c.requirementIds)
      );
      if (!manifestCheck.complete) {
        throw new DevBridgeDomainError(
          'BRIEF_CHUNK_MANIFEST_INCOMPLETE',
          `Bounded brief partition omitted requirement(s): ${manifestCheck.missingMandatoryIds.join(', ')}`
        );
      }

      await ensureLocalProjectRegistration({
        storeDir: options.storeDir,
        userId,
        projectId,
        canonicalWorkspace,
        projectName: effectiveBrief.name || `Project ${projectId}`,
        projectDescription: effectiveBrief.description || goalSummary,
        requirements: fullRequirements,
        rawFeatures: effectiveBrief.rawFeatures,
        instructions: effectiveBrief.instructions,
        languages: effectiveBrief.languages,
        projectTypes: effectiveBrief.projectTypes,
        targetDurationMinutes: effectiveBrief.targetDurationMinutes,
        briefRevision: effectiveBrief.revision,
        briefHash: effectiveBrief.hash,
        briefSpec: effectiveBrief as unknown as Record<string, unknown>,
        env
      });

      const effectiveTimeoutMs = resolveEffectiveStepTimeout(
        stepTimeoutMs,
        defaultPlannerReviewerTimeoutMs
      );
      const res = await getPlanner().handlePlanningEvent({
        request_id: `req_${Date.now()}`,
        project_id: projectId,
        goal_summary: effectiveBrief.description || goalSummary,
        timeoutMs: effectiveTimeoutMs
      });

      if (!res || res.exit_code !== 0) {
        throw new Error(`CodexPlannerRunner failed with exit_code=${res?.exit_code}`);
      }

      const { snapshot } = await readCommStoreSnapshot('chatgpt', env);
      const plan = snapshot.plans.find((p) => p.project_id === projectId);
      const tasks = snapshot.tasks.filter((t) => t.project_id === projectId);
      if (!plan || tasks.length === 0) {
        throw new Error('CodexPlannerRunner completed without producing a plan and tasks.');
      }

      const normalizedPlanUsage = normalizeProviderTokenTelemetry(res.usage, 'codex');
      if (normalizedPlanUsage.status === 'inconsistent') {
        logger.warn('codex_planner_inconsistent_token_telemetry', {
          projectId,
          reason: normalizedPlanUsage.reason ?? 'unknown'
        });
      }
      return {
        planKey: plan.plan_id,
        title: plan.title,
        summary: plan.summary,
        briefSpec: effectiveBrief,
        tasks: tasks.map((t) => ({
          taskKey: t.task_id,
          title: t.title,
          instructions: t.instructions,
          acceptanceCriteria: t.acceptance_criteria,
          requirementIds: t.requirement_ids,
          verificationMethod: t.verification_method,
          artifacts: t.artifacts,
          targetFiles: t.target_files,
          dependsOn: t.depends_on,
          priority: t.priority,
          requiresReview: t.requires_review
        })),
        creditsUsed: Math.max(
          100,
          Math.round((normalizedPlanUsage.inputTokens + normalizedPlanUsage.outputTokens) / 10)
        ),
        providerInputTokens: normalizedPlanUsage.inputTokens,
        providerCachedTokens: normalizedPlanUsage.cachedTokens,
        providerOutputTokens: normalizedPlanUsage.outputTokens
      };
    },

    async runWorker({
      userId,
      projectId,
      task,
      briefSpec: passedBriefSpec,
      workspacePath,
      attemptNumber,
      workspaceApproved,
      stepTimeoutMs,
      conversationId,
      changedFilesHint,
      partialSummaryHint,
      divideRecommended,
      onProcessSpawned,
      onProgress
    }): Promise<WorkerExecutionOutput> {
      if (workspaceApproved !== true) {
        throw new DevBridgeDomainError(
          'WORKSPACE_APPROVAL_REQUIRED',
          'Explicit user workspace approval is required before AI execution.'
        );
      }
      const canonicalWorkspace = validateAndAuthorizeWorkspacePath(workspacePath, options.workspaceGuard);
      const localTaskId = String(task.task_key ?? task.id);
      await ensureLocalTaskReadyForWorker(
        options.storeDir,
        userId,
        projectId,
        canonicalWorkspace,
        task,
        localTaskId,
        env
      );

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [MCP_SERVER_ENTRY],
        env: { ...process.env, DEVBRIDGE_STORE_DIR: options.storeDir } as Record<string, string>,
        stderr: 'pipe'
      });
      const client = new Client({ name: 'devbridge-orchestrator-ag', version: '0.2.2' }, { capabilities: {} });
      await client.connect(transport);

      const effectiveWorkerTimeoutMs = resolveEffectiveStepTimeout(
        stepTimeoutMs,
        defaultWorkerTimeoutMs
      );
      // MCP limits each claim and renewal to one hour. The renewal timer below
      // keeps longer workers covered without shortening the execution budget.
      const leaseSec =
        effectiveWorkerTimeoutMs !== null
          ? Math.min(3600, Math.max(120, Math.ceil(effectiveWorkerTimeoutMs / 1000) + 60))
          : 600;

      const activeWorkerProcs = new Set<{ kill: (sig?: NodeJS.Signals | number) => boolean | void }>();
      const trackedOnProcessSpawned: ProcessSpawnTracker | undefined = (proc) => {
        activeWorkerProcs.add(proc);
        const outerUnreg = onProcessSpawned?.(proc);
        return () => {
          activeWorkerProcs.delete(proc);
          outerUnreg?.();
        };
      };
      let leaseOwnershipError: Error | null = null;
      let rejectOnLeaseLoss: ((err: Error) => void) | null = null;

      let leaseTimer: ReturnType<typeof setInterval> | null = null;
      try {
        const assertToolOk = (label: string, toolRes: unknown) => {
          const r = toolRes as { isError?: boolean; content?: Array<{ text?: string }> };
          if (r && r.isError) {
            const msg = r.content?.map((c) => c.text ?? '').join(' ') || 'MCP tool error';
            throw new Error(`Antigravity MCP ${label} failed: ${msg}`);
          }
        };

        assertToolOk(
          'claim_task',
          await client.callTool({
            name: 'claim_task',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              lease_seconds: leaseSec
            }
          })
        );

        assertToolOk(
          'update_status(IN_PROGRESS)',
          await client.callTool({
            name: 'update_status',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              status: 'IN_PROGRESS',
              note: `Antigravity AI executing attempt ${attemptNumber} in ${workspacePath}`
            }
          })
        );

        const renewEveryMs = Math.max(
          25,
          Number(options.leaseRenewalIntervalMs ?? 60_000) || 60_000
        );
        leaseTimer = setInterval(() => {
          void client
            .callTool({
              name: 'renew_lease',
              arguments: {
                project_id: projectId,
                task_id: localTaskId,
                lease_seconds: leaseSec
              }
            })
            .then((toolRes) => {
              const r = toolRes as { isError?: boolean; content?: Array<{ text?: string }> };
              if (r && r.isError) {
                const msg = r.content?.map((c) => c.text ?? '').join(' ') || 'renew_lease rejected';
                throw new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `MCP renew_lease rejected: ${msg}`);
              }
            })
            .catch((err) => {
              if (leaseOwnershipError) return;
              leaseOwnershipError =
                err instanceof Error
                  ? new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `Task lease renewal failed: ${err.message}`)
                  : new DevBridgeDomainError('LEASE_OWNERSHIP_LOST', `Task lease renewal failed: ${String(err)}`);
              if (leaseTimer) {
                clearInterval(leaseTimer);
                leaseTimer = null;
              }
              for (const proc of activeWorkerProcs) {
                try {
                  proc.kill('SIGKILL');
                } catch {
                  // ignore kill error
                }
              }
              rejectOnLeaseLoss?.(leaseOwnershipError);
            });
        }, renewEveryMs);
        leaseTimer.unref?.();

        let workRes: {
          summary: string;
          modifiedFiles: string[];
          commandsExecuted: string[];
          testResults: string;
          passedTests: number;
          failedTests: number;
          providerInputTokens?: number;
          providerCachedTokens?: number;
          providerOutputTokens?: number;
          verificationOnly?: boolean;
          conversationId?: string | null;
        };
        try {
          const leaseAbortPromise = new Promise<never>((_, reject) => {
            rejectOnLeaseLoss = reject;
            if (leaseOwnershipError) {
              reject(leaseOwnershipError);
            }
          });
          const executeStepPromise = (async () => {
            if (options.executeWorkspaceStep) {
              return await options.executeWorkspaceStep({
                workspacePath: canonicalWorkspace,
                task,
                attemptNumber
              });
            }
            const existingFiles = listWorkspaceFilesSummary(canonicalWorkspace);
            const allowPrecheck = options.enableVerificationOnlyRecovery !== false;
            const precheck =
              allowPrecheck && existingFiles.length > 0 && attemptNumber > 1
                ? runDeterministicWorkspaceVerification(
                    canonicalWorkspace,
                    existingFiles,
                    15_000,
                    buildTaskVerificationMeta(task)
                  )
                : { verified: false };

            if (precheck.verified) {
              onProgress?.({
                projectId,
                taskId: String(task.id ?? localTaskId),
                phase: 'testing',
                message: `Verification-only recovery passed (${precheck.testResults}); skipping redundant AI execution.`
              });
              return {
                summary: precheck.summary!,
                modifiedFiles: [],
                commandsExecuted: precheck.commandsExecuted!,
                testResults: precheck.testResults!,
                passedTests: precheck.passedTests!,
                failedTests: precheck.failedTests!,
                providerInputTokens: 0,
                providerCachedTokens: 0,
                providerOutputTokens: 0,
                verificationOnly: true,
                conversationId: conversationId ?? null
              };
            }
            const agyExe = resolveAntigravityExecutable(options.antigravityExecutable);
            const safeConvId =
              CLI_PROVIDER_CAPABILITIES.antigravity.supportsConversationResume &&
              isValidConversationId(conversationId)
                ? conversationId.trim()
                : null;
            try {
              return await runAntigravityCliStep({
                agyExe,
                agyArgsPrefix: options.antigravityArgsPrefix,
                projectId,
                taskId: String(task.id ?? localTaskId),
                workspacePath: canonicalWorkspace,
                task,
                attemptNumber,
                timeoutMs: effectiveWorkerTimeoutMs,
                verificationFailureHint: precheck.failureHint,
                conversationId: safeConvId,
                changedFilesHint,
                partialSummaryHint,
                divideRecommended,
                logger,
                onProcessSpawned: trackedOnProcessSpawned,
                onProgress
              });
            } catch (cliErr) {
              const msg = cliErr instanceof Error ? cliErr.message : String(cliErr);
              if (
                safeConvId &&
                !(cliErr instanceof WorkerPartialTimeoutError) &&
                /conversation|session|not found|invalid.*flag|unknown flag/i.test(msg)
              ) {
                logger.warn('antigravity_conversation_resume_fallback', {
                  taskId: localTaskId,
                  conversationId: safeConvId,
                  reason: msg.slice(0, 200)
                });
                return await runAntigravityCliStep({
                  agyExe,
                  agyArgsPrefix: options.antigravityArgsPrefix,
                  projectId,
                  taskId: String(task.id ?? localTaskId),
                  workspacePath: canonicalWorkspace,
                  task,
                  attemptNumber,
                  timeoutMs: effectiveWorkerTimeoutMs,
                  verificationFailureHint: precheck.failureHint,
                  conversationId: null,
                  changedFilesHint,
                  partialSummaryHint,
                  divideRecommended,
                  logger,
                  onProcessSpawned: trackedOnProcessSpawned,
                  onProgress
                });
              }
              throw cliErr;
            }
          })();
          workRes = await Promise.race([executeStepPromise, leaseAbortPromise]);
        } catch (workerErr) {
          if (leaseTimer) {
            clearInterval(leaseTimer);
            leaseTimer = null;
          }
          const localStatus =
            workerErr instanceof WorkerPartialTimeoutError ||
            (workerErr instanceof DevBridgeDomainError && workerErr.code === 'LEASE_OWNERSHIP_LOST')
              ? 'BLOCKED'
              : 'FAILED';
          await client
            .callTool({
              name: 'update_status',
              arguments: {
                project_id: projectId,
                task_id: localTaskId,
                status: localStatus,
                note: workerErr instanceof Error ? workerErr.message : String(workerErr)
              }
            })
            .catch(() => {});
          throw workerErr;
        }

        if (leaseTimer) {
          clearInterval(leaseTimer);
          leaseTimer = null;
        }
        if (leaseOwnershipError) {
          throw leaseOwnershipError;
        }

        assertToolOk(
          'update_status(TESTING)',
          await client.callTool({
            name: 'update_status',
            arguments: {
              project_id: projectId,
              task_id: localTaskId,
              status: 'TESTING',
              note: workRes.testResults
            }
          })
        );

        const { snapshot: preRepSnap } = await readCommStoreSnapshot('antigravity', env);
        const localProj = preRepSnap.projects.find((p) => p.project_id === projectId);
        const storedBriefSpec =
          passedBriefSpec ??
          (localProj?.brief_spec && typeof localProj.brief_spec === 'object'
            ? (localProj.brief_spec as unknown as ProjectBriefSpec)
            : undefined);
        const effectiveBriefRevision = Number(task.brief_revision ?? localProj?.brief_revision ?? 1);
        const effectiveBriefHash = String(localProj?.brief_hash ?? storedBriefSpec?.hash ?? '');

        const runtimeVer = await runRuntimeTaskVerification({
          workspacePath: canonicalWorkspace,
          task,
          briefSpec: storedBriefSpec,
          attemptNumber,
          projectId,
          briefRevision: effectiveBriefRevision,
          briefHash: effectiveBriefHash,
          commandsExecuted: workRes.commandsExecuted,
          workRes
        });

        const rawRepRes = await client.callTool({
          name: 'submit_report',
          arguments: {
            project_id: projectId,
            task_id: localTaskId,
            idempotency_key: `ag-rep-${localTaskId}-${attemptNumber}`,
            implementation_summary: workRes.summary,
            modified_files: workRes.modifiedFiles,
            commands_executed: runtimeVer.runtimeCommands,
            test_results: runtimeVer.runtimeTestResults,
            passed_tests: runtimeVer.runtimePassed,
            failed_tests: runtimeVer.runtimeFailed,
            evidence: runtimeVer.evidence,
            verification_run_id: runtimeVer.verificationRunId,
            source_fingerprint: runtimeVer.sourceFingerprint,
            completion_status: runtimeVer.runtimeFailed > 0 ? 'FAILED' : 'READY_FOR_REVIEW'
          }
        });
        assertToolOk('submit_report', rawRepRes);
        const repRes = rawRepRes as { structuredContent?: { report_id?: string } };
        const { snapshot: postRepSnap } = await readCommStoreSnapshot('antigravity', env);
        const savedRep = postRepSnap.reports
          .filter((r) => r.project_id === projectId && r.task_id === localTaskId)
          .slice(-1)[0];
        const reportId =
          savedRep?.report_id ??
          repRes.structuredContent?.report_id ??
          `rep-${localTaskId}-${attemptNumber}`;
        const inTok = Number(workRes.providerInputTokens ?? 0);
        const cachedTok = Number(workRes.providerCachedTokens ?? 0);
        const outTok = Number(workRes.providerOutputTokens ?? 0);
        const computedCredits = workRes.verificationOnly
          ? 0
          : inTok + outTok > 0
            ? Math.max(100, Math.round((inTok + outTok) / 10))
            : 250;
        return {
          reportKey: reportId,
          implementationSummary: workRes.summary,
          modifiedFiles: workRes.modifiedFiles,
          commandsExecuted: runtimeVer.runtimeCommands,
          testResults: runtimeVer.runtimeTestResults,
          passedTests: runtimeVer.runtimePassed,
          failedTests: runtimeVer.runtimeFailed,
          completionStatus: runtimeVer.runtimeFailed > 0 ? 'FAILED' : 'READY_FOR_REVIEW',
          evidence: runtimeVer.evidence,
          verificationRunId: runtimeVer.verificationRunId,
          sourceFingerprint: runtimeVer.sourceFingerprint,
          creditsUsed: computedCredits,
          providerInputTokens: inTok,
          providerCachedTokens: cachedTok,
          providerOutputTokens: outTok,
          conversationId: workRes.conversationId ?? conversationId ?? null
        };
      } finally {
        if (leaseTimer) clearInterval(leaseTimer);
        await client.close().catch(() => {});
      }
    },

    async runReviewer({
      projectId,
      task,
      report,
      workspacePath,
      stepTimeoutMs
    }): Promise<ReviewOutput> {
      const localTaskId = String(task.task_key ?? task.id);
      const localReportId = String(report.report_key ?? report.id);
      const attemptNum = Number(task.attempt_number ?? 1);
      const effectiveTimeoutMs = resolveEffectiveStepTimeout(
        stepTimeoutMs,
        defaultPlannerReviewerTimeoutMs
      );

      const nowIso = new Date().toISOString();
      const res = await getReviewer().handleNotification(
        {
          notification_id: `notif-${localTaskId}-${attemptNum}`,
          notification_type: 'TASK_WAITING_FOR_REVIEW',
          target_role: 'chatgpt',
          project_id: projectId,
          task_id: localTaskId,
          title: String(task.title ?? 'Review task'),
          status: 'WAITING_FOR_REVIEW',
          priority: (task.priority as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL') ?? 'MEDIUM',
          attempt_number: attemptNum,
          related_report_id: localReportId,
          latest_review_id: null,
          updated_at: nowIso,
          detected_at: nowIso,
          dedup_key: `${localTaskId}:${localReportId}`
        },
        { timeoutMs: effectiveTimeoutMs }
      );

      if (!res || res.exit_code !== 0) {
        throw new Error(`CodexReviewRunner failed with exit_code=${res?.exit_code}`);
      }

      const { snapshot } = await readCommStoreSnapshot('chatgpt', env);
      const rev =
        snapshot.reviews.find((r) => r.task_id === localTaskId && r.report_id === localReportId) ??
        snapshot.reviews.filter((r) => r.task_id === localTaskId).slice(-1)[0];
      if (!rev) {
        throw new Error(
          `CodexReviewRunner completed without submitting a review (mcp_calls=${JSON.stringify(res.mcp_calls)}, msg=${String(res.agent_message ?? '').slice(0, 200)}).`
        );
      }

      const normalizedReviewUsage = normalizeProviderTokenTelemetry(res.usage, 'codex');
      if (normalizedReviewUsage.status === 'inconsistent') {
        logger.warn('codex_review_inconsistent_token_telemetry', {
          projectId,
          taskId: localTaskId,
          reason: normalizedReviewUsage.reason ?? 'unknown'
        });
      }
      return {
        reviewKey: rev.review_id,
        reviewSummary: rev.review_summary,
        reviewDecision: rev.review_decision,
        requestedCorrections: rev.requested_corrections,
        creditsUsed: Math.max(
          100,
          Math.round((normalizedReviewUsage.inputTokens + normalizedReviewUsage.outputTokens) / 10)
        ),
        providerInputTokens: normalizedReviewUsage.inputTokens,
        providerCachedTokens: normalizedReviewUsage.cachedTokens,
        providerOutputTokens: normalizedReviewUsage.outputTokens
      };
    },

    debitCredits: options.debitCredits
  };
}
