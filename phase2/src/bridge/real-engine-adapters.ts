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
import { validateAndAuthorizeWorkspacePath, type WorkspaceGuardOptions } from './workspace-guard.js';
import type {
  CreditDebitInput,
  EngineAdapters,
  PlannerOutput,
  ProcessSpawnTracker,
  ReviewOutput,
  WorkerExecutionOutput,
  WorkerProgressEvent
} from './orchestrator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_ENTRY = path.resolve(__dirname, '..', 'mcp', 'antigravity-server.js');

export interface RealEngineAdapterOptions {
  storeDir: string;
  codexExecutable?: string;
  antigravityExecutable?: string;
  mcpServerName?: string;
  timeoutMs?: number;
  workerTimeoutMs?: number;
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
    return { reused: true };
  }

  await registerAuthorizedProject(
    {
      project_id: params.projectId,
      project_name: params.projectName,
      project_description: params.projectDescription,
      requirements: params.requirements,
      approved_workspace_ref: targetRef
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

export const DEFAULT_WORKER_TIMEOUT_MS = 300_000;
export const PRINT_TIMEOUT_BUFFER_SEC = 15;

export function computeWorkerPrintTimeoutSeconds(workerTimeoutMs: number): number {
  const totalSec = Math.ceil(workerTimeoutMs / 1000);
  return totalSec > PRINT_TIMEOUT_BUFFER_SEC
    ? totalSec - PRINT_TIMEOUT_BUFFER_SEC
    : Math.max(5, totalSec);
}

export function buildAntigravityCliArgs(params: {
  prompt: string;
  workspacePath: string;
  printTimeoutSec: number;
}): string[] {
  return [
    '-p',
    params.prompt,
    '--add-dir',
    params.workspacePath,
    '--output-format',
    'json',
    '--print-timeout',
    `${params.printTimeoutSec}s`,
    '--disable-slash-commands'
  ];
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

  const precheckHint = params.verificationFailureHint
    ? `Pre-check failure: ${params.verificationFailureHint.slice(0, 240)}`
    : '';

  return [
    `Task: ${params.title}.`,
    `Instructions: ${params.instructions}`,
    retryOrExistingGuidance,
    reviewHint,
    precheckHint,
    `Scope: "${params.workspacePath}". Run real automated tests.`,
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
  usage?: {
    input_tokens?: number;
    cache_read_tokens?: number;
    output_tokens?: number;
  };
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

/** Parse TAP/node:test pass/fail summary from deterministic test output. */
function parseNodeTestSummary(output: string): { passed: number; failed: number } | null {
  const passMatch = /(?:^|\n)ℹ\s+pass\s+(\d+)/m.exec(output) ?? /(?:^|\n)#\s+pass\s+(\d+)/m.exec(output);
  const failMatch = /(?:^|\n)ℹ\s+fail\s+(\d+)/m.exec(output) ?? /(?:^|\n)#\s+fail\s+(\d+)/m.exec(output);
  if (passMatch || failMatch) {
    return {
      passed: passMatch ? Number(passMatch[1]) : 0,
      failed: failMatch ? Number(failMatch[1]) : 0
    };
  }
  const tickCount = (output.match(/^✔\s+/gm) ?? []).length;
  const crossCount = (output.match(/^✖\s+/gm) ?? []).length;
  if (tickCount + crossCount > 0) {
    return { passed: tickCount, failed: crossCount };
  }
  return null;
}

/**
 * Zero-token deterministic local test verification for retries/recovery when working app + test files already exist.
 */
export function runDeterministicWorkspaceVerification(
  workspacePath: string,
  existingFiles: readonly string[],
  timeoutMs = 15_000
): {
  verified: boolean;
  summary?: string;
  commandsExecuted?: string[];
  testResults?: string;
  passedTests?: number;
  failedTests?: number;
  failureHint?: string;
} {
  const testFiles = existingFiles.filter(
    (rel) => /(?:^|\/)[^/]+\.(?:test|spec)\.(?:js|mjs|cjs)$/i.test(rel)
  );
  const appFiles = existingFiles.filter((rel) => !testFiles.includes(rel));
  if (testFiles.length === 0 || appFiles.length === 0) {
    return { verified: false };
  }

  const cmdArgs = ['--test', ...testFiles.slice(0, 10)];
  try {
    const stdout = execFileSync(process.execPath, cmdArgs, {
      cwd: workspacePath,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const counts = parseNodeTestSummary(stdout);
    const passed = counts && counts.passed > 0 ? counts.passed : testFiles.length;
    const failed = counts ? counts.failed : 0;
    if (failed === 0 && passed > 0) {
      return {
        verified: true,
        summary: `Verification-only recovery passed on existing workspace files (${appFiles.slice(0, 8).join(', ')}) without modifying code.`,
        commandsExecuted: [`node ${cmdArgs.join(' ')}`],
        testResults: `${passed} passed, 0 failed (${testFiles.join(', ')})`,
        passedTests: passed,
        failedTests: 0
      };
    }
    return {
      verified: false,
      failureHint: `Existing test run reported ${passed} passed, ${failed} failed.`
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      verified: false,
      failureHint: `Existing tests failed (${msg.slice(0, 200)}).`
    };
  }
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
  projectId: string;
  taskId?: string;
  workspacePath: string;
  task: Record<string, unknown>;
  attemptNumber: number;
  timeoutMs: number;
  verificationFailureHint?: string;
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
}> {
  const title = String(params.task.title ?? 'Implement task');
  const instructions = String(params.task.instructions ?? 'Implement and test in workspace.');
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
    verificationFailureHint: params.verificationFailureHint
  });

  const printTimeoutSec = computeWorkerPrintTimeoutSeconds(params.timeoutMs);
  const args = buildAntigravityCliArgs({
    prompt,
    workspacePath: params.workspacePath,
    printTimeoutSec
  });

  params.logger.info('antigravity_worker_spawn', {
    agyExe: params.agyExe,
    workspacePath: params.workspacePath,
    attemptNumber: params.attemptNumber,
    timeoutMs: params.timeoutMs,
    printTimeoutSec,
    existingFilesCount: existingFiles.length
  });

  const { stdout, stderr, exitCode } = await new Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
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
        message: `Antigravity AI running (pid=${child.pid ?? 'unknown'}, ${Math.round((now - startedAt) / 1000)}s, ${out.length}B stdout)`,
        pid: child.pid,
        elapsedMs: now - startedAt,
        stdoutBytes: out.length,
        stderrBytes: err.length
      });
    };
    emitRunning(true);
    const progressTimer = setInterval(() => emitRunning(true), 5000);

    const cleanup = () => {
      clearInterval(progressTimer);
      if (unregister) unregister();
    };

    const timer = setTimeout(() => {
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
      reject(
        new Error(
          `Antigravity CLI timed out after ${params.timeoutMs}ms in ${params.workspacePath}. stderr=${err.slice(-300)}`
        )
      );
    }, params.timeoutMs);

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
      clearTimeout(timer);
      cleanup();
      reject(spawnErr);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve({ stdout: out, stderr: err, exitCode: code });
    });
  });

  params.logger.info('antigravity_worker_exit', {
    exitCode,
    stdoutBytes: stdout.length,
    stderrBytes: stderr.length
  });

  if (exitCode !== 0) {
    throw new Error(
      `Antigravity CLI exited with code ${exitCode}. stderr=${stderr.slice(0, 400)} stdout=${stdout.slice(0, 400)}`
    );
  }

  const cliResult = parseAntigravityCliJson(stdout);

  if (cliResult.status && cliResult.status !== 'SUCCESS') {
    throw new Error(
      `Antigravity CLI returned status=${cliResult.status}: ${cliResult.error || cliResult.response || ''}`
    );
  }

  const responseText = String(cliResult.response ?? '');
  const parsed = parseExecutionReportJson(responseText);

  const { summary, modifiedFiles, commandsExecuted, testResults, passedTests, failedTests } =
    validateExecutionReportFields(parsed, existingFiles);

  const resolvedRoot = fs.realpathSync(params.workspacePath);
  const invalidOrMissing = modifiedFiles.filter((rel) => {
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

  return {
    summary,
    modifiedFiles,
    commandsExecuted,
    testResults,
    passedTests,
    failedTests,
    providerInputTokens: Number(cliResult.usage?.input_tokens ?? 0),
    providerCachedTokens: Number(cliResult.usage?.cache_read_tokens ?? 0),
    providerOutputTokens: Number(cliResult.usage?.output_tokens ?? 0)
  };
}

export function createRealEngineAdapters(options: RealEngineAdapterOptions): EngineAdapters {
  const mcpServerName = options.mcpServerName ?? 'devbridge_chatgpt';
  const timeoutMs = Math.min(180_000, Math.max(10_000, options.timeoutMs ?? 90_000));
  const workerTimeoutMs = Math.min(
    600_000,
    Math.max(15_000, options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS)
  );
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
        timeoutMs,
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
        timeoutMs,
        logger
      });
    }
    return cachedReviewer;
  };

  return {
    async runPlanner({ userId, projectId, goalSummary, workspacePath }): Promise<PlannerOutput> {
      const canonicalWorkspace = validateAndAuthorizeWorkspacePath(workspacePath, options.workspaceGuard);
      await ensureLocalProjectRegistration({
        storeDir: options.storeDir,
        userId,
        projectId,
        canonicalWorkspace,
        projectName: `Project ${projectId}`,
        projectDescription: goalSummary,
        requirements: [goalSummary],
        env
      });

      const res = await getPlanner().handlePlanningEvent({
        request_id: `req_${Date.now()}`,
        project_id: projectId,
        goal_summary: goalSummary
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

      const inTok = res.usage?.input_tokens ?? 0;
      const outTok = res.usage?.output_tokens ?? 0;
      return {
        planKey: plan.plan_id,
        title: plan.title,
        summary: plan.summary,
        tasks: tasks.map((t) => ({
          taskKey: t.task_id,
          title: t.title,
          instructions: t.instructions,
          priority: t.priority,
          requiresReview: t.requires_review
        })),
        creditsUsed: Math.max(100, Math.round((inTok + outTok) / 10)),
        providerInputTokens: inTok,
        providerCachedTokens: res.usage?.cached_input_tokens ?? 0,
        providerOutputTokens: outTok
      };
    },

    async runWorker({
      userId,
      projectId,
      task,
      workspacePath,
      attemptNumber,
      workspaceApproved,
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
              lease_seconds: 300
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

        leaseTimer = setInterval(() => {
          void client
            .callTool({
              name: 'renew_lease',
              arguments: {
                project_id: projectId,
                task_id: localTaskId,
                lease_seconds: 300
              }
            })
            .catch(() => {});
        }, 60_000);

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
        };
        try {
          if (options.executeWorkspaceStep) {
            workRes = await options.executeWorkspaceStep({
              workspacePath: canonicalWorkspace,
              task,
              attemptNumber
            });
          } else {
            const existingFiles = listWorkspaceFilesSummary(canonicalWorkspace);
            const allowPrecheck = options.enableVerificationOnlyRecovery !== false;
            const precheck =
              allowPrecheck && existingFiles.length > 0 && attemptNumber > 1
                ? runDeterministicWorkspaceVerification(canonicalWorkspace, existingFiles)
                : { verified: false };

            if (precheck.verified) {
              onProgress?.({
                projectId,
                taskId: String(task.id ?? localTaskId),
                phase: 'testing',
                message: `Verification-only recovery passed (${precheck.testResults}); skipping redundant AI execution.`
              });
              workRes = {
                summary: precheck.summary!,
                modifiedFiles: [],
                commandsExecuted: precheck.commandsExecuted!,
                testResults: precheck.testResults!,
                passedTests: precheck.passedTests!,
                failedTests: precheck.failedTests!,
                providerInputTokens: 0,
                providerCachedTokens: 0,
                providerOutputTokens: 0,
                verificationOnly: true
              };
            } else {
              workRes = await runAntigravityCliStep({
                agyExe: resolveAntigravityExecutable(options.antigravityExecutable),
                projectId,
                taskId: String(task.id ?? localTaskId),
                workspacePath: canonicalWorkspace,
                task,
                attemptNumber,
                timeoutMs: workerTimeoutMs,
                verificationFailureHint: precheck.failureHint,
                logger,
                onProcessSpawned,
                onProgress
              });
            }
          }
        } catch (workerErr) {
          if (leaseTimer) {
            clearInterval(leaseTimer);
            leaseTimer = null;
          }
          await client
            .callTool({
              name: 'update_status',
              arguments: {
                project_id: projectId,
                task_id: localTaskId,
                status: 'FAILED',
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

        const rawRepRes = await client.callTool({
          name: 'submit_report',
          arguments: {
            project_id: projectId,
            task_id: localTaskId,
            idempotency_key: `ag-rep-${localTaskId}-${attemptNumber}`,
            implementation_summary: workRes.summary,
            modified_files: workRes.modifiedFiles,
            commands_executed: workRes.commandsExecuted,
            test_results: workRes.testResults,
            passed_tests: workRes.passedTests,
            failed_tests: workRes.failedTests,
            completion_status: 'READY_FOR_REVIEW'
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
          commandsExecuted: workRes.commandsExecuted,
          testResults: workRes.testResults,
          passedTests: workRes.passedTests,
          failedTests: workRes.failedTests,
          completionStatus: 'READY_FOR_REVIEW',
          creditsUsed: computedCredits,
          providerInputTokens: inTok,
          providerCachedTokens: cachedTok,
          providerOutputTokens: outTok
        };
      } finally {
        if (leaseTimer) clearInterval(leaseTimer);
        await client.close().catch(() => {});
      }
    },

    async runReviewer({ projectId, task, report, workspacePath }): Promise<ReviewOutput> {
      const localTaskId = String(task.task_key ?? task.id);
      const localReportId = String(report.report_key ?? report.id);
      const attemptNum = Number(task.attempt_number ?? 1);

      const nowIso = new Date().toISOString();
      const res = await getReviewer().handleNotification({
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
      });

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

      const inTok = res.usage?.input_tokens ?? 0;
      const outTok = res.usage?.output_tokens ?? 0;
      return {
        reviewKey: rev.review_id,
        reviewSummary: rev.review_summary,
        reviewDecision: rev.review_decision,
        requestedCorrections: rev.requested_corrections,
        creditsUsed: Math.max(100, Math.round((inTok + outTok) / 10)),
        providerInputTokens: inTok,
        providerCachedTokens: res.usage?.cached_input_tokens ?? 0,
        providerOutputTokens: outTok
      };
    },

    debitCredits: options.debitCredits
  };
}
