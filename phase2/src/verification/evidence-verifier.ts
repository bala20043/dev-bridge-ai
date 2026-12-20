import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as z from 'zod';
import {
  isStructuralHeadingText,
  ParsedRequirement,
  ProjectBriefSpec,
  parseProjectBrief
} from './brief-parser.js';
import {
  DeduplicatedTestSummary,
  TestCaseIdentity,
  TestRunSummary,
  summarizeDeduplicatedTests
} from './test-identity.js';
import { scanDemoPaymentSafety } from './backend-verifier.js';
import { isGlobPattern, isUnsafeTargetPath, resolveSafeTargetPatterns } from './target-resolver.js';

export type RequirementVerificationStatus =
  | 'VERIFIED'
  | 'PARTIAL'
  | 'MISSING'
  | 'FAILED'
  | 'BLOCKED'
  | 'UNVERIFIED';

export type ReleaseVerificationStatus =
  | 'VERIFIED_COMPLETE'
  | 'PARTIAL'
  | 'BLOCKED'
  | 'FAILED'
  | 'UNVERIFIED';

export interface RequirementEvidenceRecord {
  requirementId: string;
  taskId: string;
  projectId?: string;
  attemptNumber: number;
  briefRevision: number;
  briefHash?: string;
  sourceFingerprint?: string;
  taskSourceFingerprint?: string;
  reportId?: string;
  verifierIdentity?: string;
  testMapping?: {
    matchedTestIds: string[];
    missingCapabilities?: string[];
  };
  executionMode:
    | 'real-browser'
    | 'http-integration'
    | 'node-test'
    | 'jsdom'
    | 'mock'
    | 'static-check'
    | 'command-check'
    | 'unknown';
  command?: string;
  exitCode?: number;
  passed: boolean;
  validationError?: string;
  checkedOutputs?: string[];
  diagnostics?: string;
  timestamp: string;
  testCases?: TestCaseIdentity[];
}

export const strictTestCaseIdentitySchema = z
  .object({
    file: z.string().trim().min(1),
    suite: z.string().trim().min(1),
    test: z.string().trim().min(1),
    paramCase: z.string().trim().optional(),
    status: z.enum(['PASS', 'FAIL', 'SKIP', 'UNAVAILABLE']),
    executionMode: z
      .enum(['real-browser', 'node-test', 'http-integration', 'jsdom', 'mock', 'static-check', 'unknown'])
      .optional(),
    durationMs: z.number().nonnegative().optional()
  })
  .strict();

export const strictRequirementCheckSchema = z
  .object({
    requirementId: z.string().trim().min(1),
    taskId: z.string().trim().min(1),
    projectId: z.string().trim().min(1).optional(),
    attemptNumber: z.number().int().positive(),
    briefRevision: z.number().int().positive(),
    briefHash: z.string().trim().min(16),
    sourceFingerprint: z.string().trim().min(16),
    taskSourceFingerprint: z.string().trim().min(16).optional(),
    reportId: z.string().trim().min(1).optional(),
    verifierIdentity: z.string().trim().min(1).optional(),
    testMapping: z
      .object({
        matchedTestIds: z.array(z.string()),
        missingCapabilities: z.array(z.string()).optional()
      })
      .optional(),
    executionMode: z.enum([
      'real-browser',
      'http-integration',
      'node-test',
      'jsdom',
      'mock',
      'static-check',
      'command-check',
      'unknown'
    ]),
    command: z.string().trim().min(1),
    exitCode: z.number().int(),
    passed: z.boolean(),
    checkedOutputs: z.array(z.string()).optional(),
    diagnostics: z.string().optional(),
    timestamp: z.string().refine((s) => Number.isFinite(Date.parse(s)), 'Invalid ISO timestamp'),
    testCases: z.array(strictTestCaseIdentitySchema).optional()
  })
  .superRefine((val, ctx) => {
    if (val.sourceFingerprint === 'no-workspace') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'sourceFingerprint cannot be no-workspace on verified checks'
      });
    }
    if (val.passed && val.exitCode !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Contradictory check: passed=true requires exitCode === 0'
      });
    }
    if (
      val.passed &&
      Array.isArray(val.testCases) &&
      val.testCases.some((tc) => tc.status === 'FAIL' || tc.status === 'SKIP' || tc.status === 'UNAVAILABLE')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Contradictory check: passed=true with FAIL/SKIP/UNAVAILABLE test case'
      });
    }
    if (
      val.passed &&
      val.testMapping &&
      Array.isArray(val.testMapping.missingCapabilities) &&
      val.testMapping.missingCapabilities.length > 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Contradictory check: passed=true despite missingCapabilities (${val.testMapping.missingCapabilities.join(', ')})`
      });
    }
  });

export interface RequirementEvaluation {
  id: string;
  title: string;
  section: string;
  mandatory: boolean;
  optional: boolean;
  category: string;
  verificationMethod: string;
  status: RequirementVerificationStatus;
  reason: string;
  nextAction: string;
  evidenceRefs: string[];
}

export interface ProjectVerificationSummary {
  version: number;
  briefRevision: number;
  briefHash: string;
  sourceComplete: boolean;
  sourceFingerprint: string;
  totalTasks: number;
  completedTasks: number;
  taskProgressPercent: number;
  totalMandatory: number;
  verifiedMandatory: number;
  verifiedMandatoryPercent: number;
  partialCount: number;
  missingCount: number;
  failedCount: number;
  blockedCount: number;
  unverifiedCount: number;
  optionalTotal: number;
  optionalVerified: number;
  uniqueFinalTests: number | null;
  historicalTestPasses: number;
  historicalRunCount: number;
  testIdentitiesKnown: boolean;
  testSummaryNote: string;
  unresolvedGaps: string[];
  requirements: RequirementEvaluation[];
  releaseStatus: ReleaseVerificationStatus;
  canMarkCompleted: boolean;
  userMessage: string;
  evaluatedAt: string;
  deliveryReportId?: string;
}

const GENERATED_DIR_NAMES = new Set(['.git', 'node_modules', 'dist', 'coverage', '.next', 'build']);
const GENERATED_FILE_RE = /(?:\.sqlite(?:-(?:wal|shm))?|\.db(?:-journal)?|\.log|\.tsbuildinfo|^\.DS_Store)$/i;

function streamFileIntoHash(filePath: string, hasher: ReturnType<typeof createHash>): void {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(65_536);
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hasher.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Computes a deterministic workspace fingerprint by streaming all relevant workspace source/test files
 * in chunks (detecting same-size edits in >1 MiB files), excluding generated artifacts, and enforcing
 * workspace containment & symlink rejection.
 */
const SOURCE_EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '/index.js', '/index.mjs', '/index.ts'];
const LOCAL_IMPORT_RE = /(?:import\s+(?:[^'"]+?\s+from\s+)?|import\s*\(|require\s*\(|export\s+[^'"]*?\s+from\s+)['"](\.[^'"]+)['"]/g;

/**
 * Resolves the workspace-relative dependency closure starting from seed files so edits to any imported
 * helper or test file invalidate scoped task fingerprints cleanly.
 */
export function collectWorkspaceDependencyClosure(
  workspaceDir: string,
  seedRelativeFiles: readonly string[]
): string[] {
  if (!workspaceDir || !existsSync(workspaceDir)) return [];
  const canonicalRoot = realpathSync(workspaceDir);
  const visited = new Set<string>();
  const queue: string[] = [];
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const sep = process.platform === 'win32' ? '\\' : '/';

  const enqueueRel = (rawRel: string) => {
    const cleanRel = String(rawRel ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleanRel || visited.has(cleanRel.toLowerCase())) return;
    const abs = resolve(canonicalRoot, cleanRel);
    if (!existsSync(abs)) return;
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile()) return;
    const real = realpathSync(abs);
    const nReal = process.platform === 'win32' ? real.toLowerCase() : real;
    if (nReal !== normRoot && !nReal.startsWith(`${normRoot}${sep}`)) return;
    visited.add(cleanRel.toLowerCase());
    queue.push(cleanRel);
  };

  // Validate and expand wildcard/directory seeds safely BEFORE collecting import closures.
  const hasUnsafeSeed = seedRelativeFiles.some((s) => isUnsafeTargetPath(s));
  if (hasUnsafeSeed) {
    throw new Error(
      `UNSAFE_TARGET_PATH: Traversal or absolute path rejected in seed targets (${seedRelativeFiles.filter(isUnsafeTargetPath).join(', ')}).`
    );
  }
  const hasGlobOrDirSeed = seedRelativeFiles.some((s) => {
    const clean = String(s ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) return false;
    if (isGlobPattern(clean)) return true;
    const abs = resolve(canonicalRoot, clean);
    return existsSync(abs) && lstatSync(abs).isDirectory();
  });
  const seedsToWalk = hasGlobOrDirSeed
    ? (() => {
        const resolved = resolveSafeTargetPatterns(canonicalRoot, seedRelativeFiles);
        if (resolved.rejectedUnsafePaths.length > 0) {
          throw new Error(
            `WORKSPACE_ESCAPE_OR_SYMLINK: Rejected unsafe target(s): ${resolved.rejectedUnsafePaths.join(', ')}`
          );
        }
        return resolved.expandedFiles;
      })()
    : seedRelativeFiles;

  for (const s of seedsToWalk) enqueueRel(s);

  while (queue.length > 0) {
    const rel = queue.shift()!;
    const abs = resolve(canonicalRoot, rel);
    try {
      const content = readFileSync(abs, 'utf8');
      let match: RegExpExecArray | null;
      LOCAL_IMPORT_RE.lastIndex = 0;
      while ((match = LOCAL_IMPORT_RE.exec(content)) !== null) {
        const spec = match[1];
        const baseDir = dirname(abs);
        for (const ext of SOURCE_EXTENSIONS) {
          const candidate = resolve(baseDir, `${spec}${ext}`);
          if (existsSync(candidate) && !lstatSync(candidate).isDirectory()) {
            const relCand = relative(canonicalRoot, candidate).replace(/\\/g, '/');
            enqueueRel(relCand);
            break;
          }
        }
      }
    } catch {
      // ignore non-UTF8 / unreadable content during dependency scan
    }
  }

  return Array.from(visited).sort();
}

export function computeWorkspaceSourceFingerprint(
  workspaceDir: string,
  targetRelativeFiles?: readonly string[]
): string {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return 'no-workspace';
  }
  const canonicalRoot = realpathSync(workspaceDir);
  const hasScopedTargets = Array.isArray(targetRelativeFiles) && targetRelativeFiles.length > 0;
  let unmatchedTargetPatterns: string[] = [];
  let expandedTargets: string[] = [];

  if (hasScopedTargets) {
    const unsafeInputs = targetRelativeFiles.filter((f) => isUnsafeTargetPath(f));
    if (unsafeInputs.length > 0) {
      throw new Error(
        `UNSAFE_TARGET_PATH: Traversal or absolute path rejected in fingerprint targets (${unsafeInputs.join(', ')}).`
      );
    }
    const targetResolution = resolveSafeTargetPatterns(canonicalRoot, targetRelativeFiles);
    if (targetResolution.rejectedUnsafePaths.length > 0) {
      throw new Error(
        `SYMLINK_OR_ESCAPE_DETECTED: Unsafe target(s) rejected during fingerprinting: ${targetResolution.rejectedUnsafePaths.join(', ')}`
      );
    }
    unmatchedTargetPatterns = [...targetResolution.unmatchedPatterns, ...targetResolution.missingLiteralFiles].sort();
    expandedTargets =
      targetResolution.expandedFiles.length > 0
        ? collectWorkspaceDependencyClosure(canonicalRoot, targetResolution.expandedFiles)
        : [];
  }

  const targetFilter = hasScopedTargets
    ? new Set(
        (expandedTargets.length > 0 ? expandedTargets : targetRelativeFiles)
          .map((f) => String(f ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
          .filter(Boolean)
      )
    : null;

  const hasher = createHash('sha256');
  if (unmatchedTargetPatterns.length > 0) {
    // Bind unmatched/missing patterns into the digest so unverifiable globs never collapse to package.json alone.
    hasher.update(`UNMATCHED_TARGETS:${unmatchedTargetPatterns.join('|')}\n`);
  }
  const fileEntries: Array<{ full: string; rel: string; size: number }> = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (GENERATED_DIR_NAMES.has(entry.name) || entry.name.startsWith('.devbridge-verify')) {
        continue;
      }
      const full = join(dir, entry.name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new Error(`SYMLINK_FORBIDDEN_IN_WORKSPACE: Symbolic link detected at "${full}".`);
      }
      const realFull = realpathSync(full);
      const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
      const normFull = process.platform === 'win32' ? realFull.toLowerCase() : realFull;
      if (normFull !== normRoot && !normFull.startsWith(`${normRoot}${process.platform === 'win32' ? '\\' : '/'}`)) {
        throw new Error(`WORKSPACE_ESCAPE_DETECTED: "${full}" resolves outside "${workspaceDir}".`);
      }
      if (entry.isDirectory()) {
        walk(full);
      } else {
        if (GENERATED_FILE_RE.test(entry.name)) continue;
        const rel = relative(canonicalRoot, full).replace(/\\/g, '/');
        if (targetFilter && !targetFilter.has(rel.toLowerCase())) continue;
        fileEntries.push({ full, rel, size: lst.size });
      }
    }
  };

  walk(canonicalRoot);
  fileEntries.sort((a, b) => a.rel.localeCompare(b.rel));

  for (const file of fileEntries) {
    hasher.update(`${file.rel}:${file.size}:`);
    streamFileIntoHash(file.full, hasher);
    hasher.update('\n');
  }
  return hasher.digest('hex');
}

function summarizeHonestUserMessage(
  requirements: readonly RequirementEvaluation[],
  sourceComplete: boolean
): string {
  if (!sourceComplete) {
    return 'Original project brief details are missing or truncated. Review the brief before marking complete.';
  }
  const verifiedUi = requirements.some(
    (r) => r.mandatory && r.category === 'ui' && r.status === 'VERIFIED'
  );
  const brokenBackend = requirements.find(
    (r) =>
      r.mandatory &&
      r.category === 'backend' &&
      r.status !== 'VERIFIED'
  );
  if (verifiedUi && brokenBackend) {
    return 'The storefront works. Order saving and backend persistence still need verification.';
  }
  const missingOrFailed = requirements.filter((r) => r.mandatory && r.status !== 'VERIFIED');
  if (missingOrFailed.length === 0) {
    return 'All mandatory requirements passed independent verification.';
  }
  const first = missingOrFailed[0];
  return `${missingOrFailed.length} mandatory requirement(s) still need verification (next: ${first.id} — ${first.title}).`;
}

function evaluateSingleRequirement(params: {
  req: ParsedRequirement;
  brief: ProjectBriefSpec;
  currentFingerprint: string;
  workspaceDir?: string;
  tasks: readonly Record<string, unknown>[];
  reportsByTask: ReadonlyMap<string, Record<string, unknown>[]>;
  acceptedReviewByReport: ReadonlyMap<string, Record<string, unknown>>;
  evidenceList: readonly RequirementEvidenceRecord[];
  paymentSafetyFindings: readonly string[];
}): RequirementEvaluation {
  const {
    req,
    brief,
    currentFingerprint,
    workspaceDir,
    tasks,
    reportsByTask,
    acceptedReviewByReport,
    evidenceList,
    paymentSafetyFindings
  } = params;

  const matchingTasks = tasks.filter((t) => {
    const refs = Array.isArray(t.requirement_ids) ? t.requirement_ids.map(String) : [];
    return refs.includes(req.id);
  });

  if (matchingTasks.length === 0) {
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: 'MISSING',
      reason: 'No task in the current plan maps to this requirement.',
      nextAction: `Create or repair a task referencing ${req.id} with concrete acceptance criteria.`,
      evidenceRefs: []
    };
  }

  const failedTask = matchingTasks.find((t) => String(t.status ?? '') === 'FAILED');
  if (failedTask) {
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: 'FAILED',
      reason: `Assigned task ${String(failedTask.task_id ?? failedTask.task_key)} failed.`,
      nextAction: `Repair and re-verify task ${String(failedTask.task_id ?? failedTask.task_key)}.`,
      evidenceRefs: []
    };
  }

  const blockedTask = matchingTasks.find((t) => String(t.status ?? '') === 'BLOCKED');
  if (blockedTask) {
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: 'BLOCKED',
      reason: `Assigned task ${String(blockedTask.task_id ?? blockedTask.task_key)} is blocked.`,
      nextAction: `Resolve blocker on task ${String(blockedTask.task_id ?? blockedTask.task_key)}.`,
      evidenceRefs: []
    };
  }

  if (
    req.isConstraint &&
    /\b(?:card|cvv|cvc|payment)\b/i.test(req.sourceText) &&
    paymentSafetyFindings.length > 0
  ) {
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: 'FAILED',
      reason: `Constraint violated: ${paymentSafetyFindings[0]}`,
      nextAction: 'Remove real card/CVC collection and label checkout clearly as a local simulated demo.',
      evidenceRefs: []
    };
  }

  // Bind every mapped task strictly to its LATEST attempt, latest report, and scoped source digest
  const latestReportByTaskId = new Map<string, Record<string, unknown>>();
  const latestAttemptByTaskId = new Map<string, number>();
  const scopedFpByTaskId = new Map<string, string>();
  const matchingTaskIds = new Set<string>();

  for (const t of matchingTasks) {
    const tid = String(t.id ?? t.task_id ?? '');
    if (!tid) continue;
    matchingTaskIds.add(tid);
    const reps = reportsByTask.get(tid) ?? [];
    let latestAttempt = Number(t.attempt_number ?? 0);
    for (const r of reps) {
      latestAttempt = Math.max(latestAttempt, Number(r.attempt_number ?? 0));
    }
    latestAttemptByTaskId.set(tid, latestAttempt);

    const latestRep =
      reps
        .filter((r) => Number(r.attempt_number ?? 0) === latestAttempt)
        .slice(-1)[0] ?? reps[0];

    if (latestRep) {
      latestReportByTaskId.set(tid, latestRep);
      if (
        Number(latestRep.failed_tests ?? 0) > 0 ||
        ['FAILED', 'BLOCKED'].includes(String(latestRep.completion_status ?? ''))
      ) {
        return {
          id: req.id,
          title: req.title,
          section: req.section,
          mandatory: req.mandatory,
          optional: req.optional,
          category: req.category,
          verificationMethod: req.verificationMethod,
          status: 'FAILED',
          reason: `Latest report for task ${String(t.task_key ?? tid)} (attempt ${latestAttempt}) failed tests (${latestRep.failed_tests ?? 0} failed).`,
          nextAction: `Fix failing checks in attempt ${latestAttempt} and submit a new passing report.`,
          evidenceRefs: [tid]
        };
      }
    }

    if (workspaceDir && Array.isArray(t.target_files) && t.target_files.length > 0) {
      try {
        const closure = collectWorkspaceDependencyClosure(
          workspaceDir,
          (t.target_files as unknown[]).map(String)
        );
        if (closure.length > 0) {
          scopedFpByTaskId.set(tid, computeWorkspaceSourceFingerprint(workspaceDir, closure));
        }
      } catch {
        // leave unset so full workspace fingerprint comparison applies
      }
    }
  }

  const hasConcreteProof = (ev: RequirementEvidenceRecord): boolean =>
    (Array.isArray(ev.testCases) && ev.testCases.length > 0) ||
    (Array.isArray(ev.checkedOutputs) && ev.checkedOutputs.length > 0) ||
    (Boolean(ev.command) && typeof ev.exitCode === 'number');

  // Inspect fresh evidence bound strictly to owning project, mapped task, latest attempt, brief hash/revision, and workspace digest
  const invalidEvidenceDiagnostics: string[] = [];
  const matchingEvidence = evidenceList.filter((ev) => {
    if (ev.requirementId !== req.id) return false;
    if (!matchingTaskIds.has(ev.taskId)) return false;
    if (ev.validationError) {
      invalidEvidenceDiagnostics.push(ev.validationError);
      return false;
    }
    if (brief.projectId && ev.projectId && ev.projectId !== brief.projectId) {
      invalidEvidenceDiagnostics.push(`Evidence projectId "${ev.projectId}" does not match "${brief.projectId}".`);
      return false;
    }
    const expectedAttempt = latestAttemptByTaskId.get(ev.taskId);
    if (!expectedAttempt || ev.attemptNumber !== expectedAttempt) return false;
    if (!Number.isInteger(ev.briefRevision) || ev.briefRevision !== brief.revision) return false;
    if (brief.hash && (!ev.briefHash || ev.briefHash !== brief.hash)) {
      invalidEvidenceDiagnostics.push(`Evidence for ${ev.taskId} is missing or mismatched briefHash.`);
      return false;
    }
    if (!Number.isFinite(Date.parse(ev.timestamp))) {
      invalidEvidenceDiagnostics.push(`Evidence for ${ev.taskId} lacks a valid timestamp.`);
      return false;
    }
    if (ev.executionMode === 'unknown') {
      invalidEvidenceDiagnostics.push(`Evidence for ${ev.taskId} has unknown executionMode.`);
      return false;
    }
    if (currentFingerprint !== 'no-workspace') {
      if (!ev.sourceFingerprint || ev.sourceFingerprint === 'no-workspace') {
        invalidEvidenceDiagnostics.push(`Evidence for ${ev.taskId} is missing a sourceFingerprint digest.`);
        return false;
      }
      const scopedFp = scopedFpByTaskId.get(ev.taskId);
      const matchesFull = ev.sourceFingerprint === currentFingerprint;
      const matchesScoped = Boolean(scopedFp && ev.taskSourceFingerprint && ev.taskSourceFingerprint === scopedFp);
      if (!matchesFull && !matchesScoped) {
        invalidEvidenceDiagnostics.push(`Evidence for ${ev.taskId} is stale relative to current source/test dependencies.`);
        return false;
      }
    }
    const latestRep = latestReportByTaskId.get(ev.taskId);
    if (!latestRep) {
      invalidEvidenceDiagnostics.push(`No latest report found for task ${ev.taskId}.`);
      return false;
    }
    if (ev.reportId) {
      const latestRepId = String(latestRep.id ?? latestRep.report_id ?? '');
      if (latestRepId && ev.reportId !== latestRepId) {
        invalidEvidenceDiagnostics.push(`Evidence reportId "${ev.reportId}" does not match latest report "${latestRepId}".`);
        return false;
      }
    }
    const repEv = (latestRep?.evidence as Record<string, unknown> | undefined) ?? {};
    const repHasTestCases = Array.isArray(repEv.testCases) && repEv.testCases.length > 0;
    if (!hasConcreteProof(ev) && !repHasTestCases) return false;
    return true;
  });

  if (matchingEvidence.length === 0) {
    const completedLinked = matchingTasks.some((t) => String(t.status ?? '') === 'COMPLETED');
    const anyTaskReports = matchingTasks.some(
      (t) => (reportsByTask.get(String(t.id ?? t.task_id ?? ''))?.length ?? 0) > 0
    );
    const diagSuffix = invalidEvidenceDiagnostics.length > 0 ? ` (${invalidEvidenceDiagnostics[0]})` : '';
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: completedLinked || anyTaskReports ? 'UNVERIFIED' : 'MISSING',
      reason: completedLinked
        ? `Task closed without valid requirement-bound verification evidence${diagSuffix}.`
        : invalidEvidenceDiagnostics.length > 0
          ? `Verification evidence rejected${diagSuffix}.`
          : 'Task has not produced current verification evidence yet.',
      nextAction: `Run ${req.verificationMethod} checks for ${req.id} against the current workspace.`,
      evidenceRefs: []
    };
  }

  const failingEv = matchingEvidence.find((ev) => !ev.passed || (typeof ev.exitCode === 'number' && ev.exitCode !== 0));
  if (failingEv) {
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: 'FAILED',
      reason: failingEv.diagnostics || `Verification check failed (${failingEv.executionMode}).`,
      nextAction: `Fix failing ${req.verificationMethod} check for ${req.id} and rerun.`,
      evidenceRefs: [failingEv.taskId]
    };
  }

  // Enforce execution mode fidelity for backend & browser requirements, honoring explicit client-only demo scope
  const isExplicitClientOnlyReq =
    /\b(?:client[- ]only|browser[- ]only|frontend[- ]only|ui[- ]only|static\s+(?:page|demo|site|html|app)|in[- ]memory(?:\s+only)?|local[- ]?storage(?:\s+only)?|no\s+(?:backend|server|database)|without\s+(?:a\s+)?(?:backend|server|database))\b/i.test(
      req.sourceText
    ) &&
    !/\b(?:rest|api|endpoint|route|routes|sqlite|sql|database|db|server|backend|postgres|express|fastify|migration|server[- ]backed)\b/i.test(
      req.sourceText
    );
  const effectiveCategory = isExplicitClientOnlyReq && req.category === 'backend' ? 'ui' : req.category;

  if (effectiveCategory === 'backend') {
    const hasRealBackendProof = matchingEvidence.some(
      (ev) => ev.passed && ev.executionMode === 'http-integration'
    );
    if (!hasRealBackendProof) {
      return {
        id: req.id,
        title: req.title,
        section: req.section,
        mandatory: req.mandatory,
        optional: req.optional,
        category: req.category,
        verificationMethod: req.verificationMethod,
        status: 'PARTIAL',
        reason:
          'Only client/mock/unit evidence found; backend requirement lacks real isolated HTTP + DB persistence verification.',
        nextAction: `Run real isolated backend startup, HTTP content-type, restart persistence, and atomic stock checks for ${req.id}.`,
        evidenceRefs: matchingEvidence.map((e) => e.taskId)
      };
    }
  }

  if (effectiveCategory === 'ui') {
    const needsRealBrowser =
      req.verificationMethod === 'browser_dom_and_a11y' ||
      /\b(?:responsive|keyboard|reduced[- ]motion|prefers-reduced-motion|accessibility|a11y|wcag|aria|animation|browser)\b/i.test(
        req.sourceText
      );
    const hasRealBrowserProof = matchingEvidence.some(
      (ev) => ev.passed && ev.executionMode === 'real-browser'
    );
    const hasDirectTestProof = matchingEvidence.some(
      (ev) =>
        ev.passed &&
        (ev.executionMode === 'real-browser' ||
          ev.executionMode === 'node-test' ||
          ev.executionMode === 'command-check' ||
          ev.executionMode === 'http-integration')
    );
    const hasMockOrJsdomOnly =
      matchingEvidence.some((ev) => ev.executionMode === 'jsdom' || ev.executionMode === 'mock') &&
      !hasRealBrowserProof;

    if (!hasDirectTestProof || hasMockOrJsdomOnly || (needsRealBrowser && !hasRealBrowserProof)) {
      return {
        id: req.id,
        title: req.title,
        section: req.section,
        mandatory: req.mandatory,
        optional: req.optional,
        category: req.category,
        verificationMethod: req.verificationMethod,
        status: 'UNVERIFIED',
        reason:
          needsRealBrowser && !hasRealBrowserProof
            ? 'UI requirement requires real headless browser verification (DOM, responsive viewport, keyboard focus/a11y, reduced-motion); no passing real-browser proof recorded.'
            : 'Browser/UI verification used simulated DOM/mocks or lacks executable test proof.',
        nextAction: `Run real headless browser DOM, keyboard, responsive, and reduced-motion verification for ${req.id}.`,
        evidenceRefs: matchingEvidence.map((e) => e.taskId)
      };
    }
  }

  // Ensure every linked task needing review has an ACCEPTED review specifically on its LATEST report
  const missingReviewTask = matchingTasks.find((t) => {
    if (t.requires_review === false) return false;
    const tid = String(t.id ?? t.task_id ?? '');
    const latestRep = latestReportByTaskId.get(tid);
    if (!latestRep) return true;
    const latestRepId = String(latestRep.id ?? latestRep.report_id ?? '');
    return !acceptedReviewByReport.has(latestRepId);
  });
  if (missingReviewTask) {
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: 'UNVERIFIED',
      reason: `Task ${String(missingReviewTask.task_key ?? missingReviewTask.task_id ?? missingReviewTask.id)} lacks an ACCEPTED review on its latest attempt report.`,
      nextAction: 'Submit or update independent Codex review after requirement checks pass.',
      evidenceRefs: matchingEvidence.map((e) => e.taskId)
    };
  }

  const allCompleted = matchingTasks.every((t) => String(t.status ?? '') === 'COMPLETED');
  if (!allCompleted) {
    return {
      id: req.id,
      title: req.title,
      section: req.section,
      mandatory: req.mandatory,
      optional: req.optional,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: 'PARTIAL',
      reason: 'Supporting evidence exists, but one or more mapped tasks are still open.',
      nextAction: 'Complete remaining tasks mapped to this requirement.',
      evidenceRefs: matchingEvidence.map((e) => e.taskId)
    };
  }

  return {
    id: req.id,
    title: req.title,
    section: req.section,
    mandatory: req.mandatory,
    optional: req.optional,
    category: req.category,
    verificationMethod: req.verificationMethod,
    status: 'VERIFIED',
    reason: `Verified via ${Array.from(new Set(matchingEvidence.map((e) => e.executionMode))).join(', ')}.`,
    nextAction: 'None.',
    evidenceRefs: Array.from(new Set(matchingEvidence.map((e) => e.taskId)))
  };
}

export function evaluateProjectVerification(params: {
  brief: ProjectBriefSpec;
  tasks: readonly Record<string, unknown>[];
  reports: readonly Record<string, unknown>[];
  reviews: readonly Record<string, unknown>[];
  workspaceDir?: string;
  explicitEvidence?: readonly RequirementEvidenceRecord[];
  testRuns?: readonly TestRunSummary[];
  deliveryReportId?: string;
}): ProjectVerificationSummary {
  const currentFingerprint = params.workspaceDir
    ? computeWorkspaceSourceFingerprint(params.workspaceDir)
    : 'no-workspace';

  const reportsByTask = new Map<string, Record<string, unknown>[]>();
  const evidenceList: RequirementEvidenceRecord[] = [...(params.explicitEvidence ?? [])];
  const derivedRuns: TestRunSummary[] = [...(params.testRuns ?? [])];

  for (const rep of params.reports) {
    const taskId = String(rep.task_id ?? '');
    if (!taskId) continue;
    const arr = reportsByTask.get(taskId) ?? [];
    arr.push(rep);
    reportsByTask.set(taskId, arr);

    const rawEvidence = rep.evidence as Record<string, unknown> | undefined;
    if (rawEvidence && Array.isArray(rawEvidence.requirementChecks)) {
      for (const rawItem of rawEvidence.requirementChecks as unknown[]) {
        const item = rawItem && typeof rawItem === 'object' ? (rawItem as Record<string, unknown>) : {};
        const reqIdVal = typeof item.requirementId === 'string' ? item.requirementId.trim() : '';
        const itemTaskId = typeof item.taskId === 'string' ? item.taskId.trim() : '';
        const itemProjectId =
          typeof item.projectId === 'string'
            ? item.projectId.trim()
            : typeof rawEvidence.projectId === 'string'
              ? String(rawEvidence.projectId).trim()
              : typeof rep.project_id === 'string'
                ? String(rep.project_id).trim()
                : undefined;
        const itemAttempt =
          typeof item.attemptNumber === 'number' && Number.isInteger(item.attemptNumber) && item.attemptNumber > 0
            ? item.attemptNumber
            : NaN;
        const itemBriefRev =
          typeof item.briefRevision === 'number' && Number.isInteger(item.briefRevision) && item.briefRevision > 0
            ? item.briefRevision
            : NaN;
        const itemBriefHash =
          typeof item.briefHash === 'string' && item.briefHash.trim()
            ? item.briefHash.trim()
            : typeof rawEvidence.briefHash === 'string' && String(rawEvidence.briefHash).trim()
              ? String(rawEvidence.briefHash).trim()
              : undefined;
        const itemSourceFp =
          typeof item.sourceFingerprint === 'string' && item.sourceFingerprint.trim()
            ? item.sourceFingerprint.trim()
            : typeof rawEvidence.sourceFingerprint === 'string' && String(rawEvidence.sourceFingerprint).trim()
              ? String(rawEvidence.sourceFingerprint).trim()
              : typeof rep.source_fingerprint === 'string' && String(rep.source_fingerprint).trim()
                ? String(rep.source_fingerprint).trim()
                : undefined;
        const itemTaskFp =
          typeof item.taskSourceFingerprint === 'string' && item.taskSourceFingerprint.trim()
            ? item.taskSourceFingerprint.trim()
            : typeof rawEvidence.taskSourceFingerprint === 'string' && String(rawEvidence.taskSourceFingerprint).trim()
              ? String(rawEvidence.taskSourceFingerprint).trim()
              : undefined;

        const strictBooleanPassed = typeof item.passed === 'boolean' ? item.passed : false;
        const strictExitCode = typeof item.exitCode === 'number' && Number.isInteger(item.exitCode) ? item.exitCode : undefined;
        const repCases: TestCaseIdentity[] | undefined = Array.isArray(item.testCases)
          ? (item.testCases as TestCaseIdentity[])
          : Array.isArray(rawEvidence.testCases)
            ? (rawEvidence.testCases as TestCaseIdentity[])
            : undefined;
        const contradictoryTestFailure = Boolean(
          repCases && repCases.some((tc) => tc && (tc.status === 'FAIL' || tc.status === 'SKIP' || tc.status === 'UNAVAILABLE'))
        );
        const contradictoryReportFail =
          Number(rep.failed_tests ?? 0) > 0 ||
          ['FAILED', 'BLOCKED'].includes(String(rep.completion_status ?? ''));
        const contradictoryExitCode = strictBooleanPassed && typeof strictExitCode === 'number' && strictExitCode !== 0;

        let validationError: string | undefined;
        if (!reqIdVal || !itemTaskId) {
          validationError = 'Evidence item omitted required requirementId or taskId identity.';
        } else if (itemTaskId !== taskId) {
          validationError = `Evidence item taskId "${itemTaskId}" does not match owning report task "${taskId}".`;
        } else if (!Number.isInteger(itemAttempt)) {
          validationError = 'Evidence item omitted valid integer attemptNumber.';
        } else if (!Number.isInteger(itemBriefRev)) {
          validationError = 'Evidence item omitted valid integer briefRevision.';
        } else if (typeof item.passed !== 'boolean') {
          validationError = `Invalid passed field type (${typeof item.passed}); expected strict boolean.`;
        } else if (item.passed === true && (contradictoryExitCode || contradictoryTestFailure || contradictoryReportFail)) {
          validationError = 'Contradictory check: passed=true alongside non-zero exitCode or failed/skipped test cases.';
        } else if (
          item.testMapping &&
          typeof item.testMapping === 'object' &&
          Array.isArray((item.testMapping as { missingCapabilities?: unknown[] }).missingCapabilities) &&
          (item.testMapping as { missingCapabilities: unknown[] }).missingCapabilities.length > 0 &&
          item.passed === true
        ) {
          validationError = 'Contradictory check: passed=true despite missingCapabilities.';
        }

        const rawTimestamp = typeof item.timestamp === 'string' && item.timestamp.trim() ? item.timestamp.trim() : '';

        evidenceList.push({
          requirementId: reqIdVal,
          taskId: itemTaskId || taskId,
          projectId: itemProjectId,
          attemptNumber: Number.isInteger(itemAttempt) ? itemAttempt : -1,
          briefRevision: Number.isInteger(itemBriefRev) ? itemBriefRev : -1,
          briefHash: itemBriefHash,
          sourceFingerprint: itemSourceFp,
          taskSourceFingerprint: itemTaskFp,
          reportId: String(rep.id ?? rep.report_id ?? ''),
          verifierIdentity: typeof item.verifierIdentity === 'string' ? item.verifierIdentity : undefined,
          testMapping:
            item.testMapping && typeof item.testMapping === 'object'
              ? (item.testMapping as RequirementEvidenceRecord['testMapping'])
              : undefined,
          executionMode: (typeof item.executionMode === 'string' && item.executionMode
            ? item.executionMode
            : typeof rawEvidence.executionMode === 'string' && rawEvidence.executionMode
              ? rawEvidence.executionMode
              : 'unknown') as RequirementEvidenceRecord['executionMode'],
          command: typeof item.command === 'string' ? item.command : undefined,
          exitCode: strictExitCode,
          passed: validationError ? false : strictBooleanPassed,
          validationError,
          checkedOutputs: Array.isArray(item.checkedOutputs) ? item.checkedOutputs.map(String) : undefined,
          diagnostics:
            validationError ??
            (typeof item.diagnostics === 'string' ? item.diagnostics : undefined),
          timestamp: rawTimestamp || String(rep.submitted_at ?? ''),
          testCases: repCases
        });
      }
    }

    if (!params.testRuns) {
      const testCases =
        rawEvidence && Array.isArray(rawEvidence.testCases) ? (rawEvidence.testCases as TestCaseIdentity[]) : [];
      derivedRuns.push({
        runId: String(rep.verification_run_id ?? rep.report_key ?? rep.report_id ?? rep.id ?? `${taskId}#${rep.attempt_number ?? 1}`),
        taskId,
        attemptNumber: Number(rep.attempt_number ?? 1),
        sourceFingerprint: rep.source_fingerprint ? String(rep.source_fingerprint) : undefined,
        submittedAtMs: rep.submitted_at ? Date.parse(String(rep.submitted_at)) : 0,
        passedCount: Number(rep.passed_tests ?? 0),
        failedCount: Number(rep.failed_tests ?? 0),
        skippedCount: 0,
        testCases
      });
    }
  }

  const acceptedReviewByReport = new Map<string, Record<string, unknown>>();
  for (const rv of params.reviews) {
    if (String(rv.review_decision ?? '') === 'ACCEPTED') {
      acceptedReviewByReport.set(String(rv.report_id ?? ''), rv);
    }
  }

  const paymentSafetyFindings =
    params.workspaceDir &&
    params.brief.constraints.some((c) => /\b(?:card|cvv|cvc|payment)\b/i.test(c))
      ? scanDemoPaymentSafety(params.workspaceDir, { requireDemoLabel: true }).findings
      : [];

  const requirements: RequirementEvaluation[] = params.brief.requirements.map((req) => {
    if (isStructuralHeadingText(req.sourceText)) {
      return {
        id: req.id,
        title: req.title,
        section: req.section,
        sourceText: req.sourceText,
        mandatory: req.mandatory,
        optional: req.optional,
        category: req.category,
        verificationMethod: req.verificationMethod,
        status: 'UNVERIFIED' as const,
        reason:
          'Structural heading was reclassified as section metadata; approved brief reconciliation is required before completion.',
        nextAction: 'Approve read-only brief reconciliation to reclassify this heading before final completion.',
        linkedTaskIds: [],
        evidenceRefs: []
      };
    }
    return evaluateSingleRequirement({
      req,
      brief: params.brief,
      currentFingerprint,
      workspaceDir: params.workspaceDir,
      tasks: params.tasks,
      reportsByTask,
      acceptedReviewByReport,
      evidenceList,
      paymentSafetyFindings
    });
  });

  const mandatoryReqs = requirements.filter((r) => r.mandatory);
  const optionalReqs = requirements.filter((r) => !r.mandatory);

  const totalMandatory = mandatoryReqs.length;
  const verifiedMandatory = mandatoryReqs.filter((r) => r.status === 'VERIFIED').length;
  const partialCount = mandatoryReqs.filter((r) => r.status === 'PARTIAL').length;
  const missingCount = mandatoryReqs.filter((r) => r.status === 'MISSING').length;
  const failedCount = mandatoryReqs.filter((r) => r.status === 'FAILED').length;
  const blockedCount = mandatoryReqs.filter((r) => r.status === 'BLOCKED').length;
  const unverifiedCount = mandatoryReqs.filter((r) => r.status === 'UNVERIFIED').length;

  const totalTasks = params.tasks.length;
  const completedTasks = params.tasks.filter((t) => String(t.status ?? '') === 'COMPLETED').length;
  // Never round incomplete work up to 100%
  const rawTaskPct = totalTasks > 0 ? Math.floor((completedTasks / totalTasks) * 100) : 0;
  const taskProgressPercent = completedTasks < totalTasks && rawTaskPct >= 100 ? 99 : rawTaskPct;

  const rawMandPct = totalMandatory > 0 ? Math.floor((verifiedMandatory / totalMandatory) * 100) : 0;
  const verifiedMandatoryPercent =
    totalMandatory === 0
      ? 0
      : verifiedMandatory < totalMandatory && rawMandPct >= 100
        ? 99
        : verifiedMandatory === totalMandatory
          ? 100
          : rawMandPct;

  const dedupTests: DeduplicatedTestSummary = summarizeDeduplicatedTests(derivedRuns, currentFingerprint === 'no-workspace' ? undefined : currentFingerprint);

  const unresolvedGaps = mandatoryReqs
    .filter((r) => r.status !== 'VERIFIED')
    .map((r) => `${r.id} [${r.status}] (${r.title}): ${r.reason}`);

  let releaseStatus: ReleaseVerificationStatus;
  if (!params.brief.sourceComplete || totalMandatory === 0) {
    releaseStatus = 'UNVERIFIED';
  } else if (failedCount > 0) {
    releaseStatus = 'FAILED';
  } else if (blockedCount > 0) {
    releaseStatus = 'BLOCKED';
  } else if (verifiedMandatory === totalMandatory && completedTasks === totalTasks && totalTasks > 0) {
    releaseStatus = 'VERIFIED_COMPLETE';
  } else if (verifiedMandatory > 0 || partialCount > 0) {
    releaseStatus = 'PARTIAL';
  } else if (unverifiedCount > 0) {
    releaseStatus = 'UNVERIFIED';
  } else {
    releaseStatus = 'PARTIAL';
  }

  const canMarkCompleted =
    releaseStatus === 'VERIFIED_COMPLETE' &&
    Boolean(params.deliveryReportId) &&
    verifiedMandatory === totalMandatory &&
    totalMandatory > 0 &&
    partialCount === 0 &&
    missingCount === 0 &&
    failedCount === 0 &&
    blockedCount === 0 &&
    unverifiedCount === 0;

  return {
    version: 2,
    briefRevision: params.brief.revision,
    briefHash: params.brief.hash,
    sourceComplete: params.brief.sourceComplete,
    sourceFingerprint: currentFingerprint,
    totalTasks,
    completedTasks,
    taskProgressPercent,
    totalMandatory,
    verifiedMandatory,
    verifiedMandatoryPercent,
    partialCount,
    missingCount,
    failedCount,
    blockedCount,
    unverifiedCount,
    optionalTotal: optionalReqs.length,
    optionalVerified: optionalReqs.filter((r) => r.status === 'VERIFIED').length,
    uniqueFinalTests: dedupTests.uniqueFinalTests,
    historicalTestPasses: dedupTests.historicalTestPasses,
    historicalRunCount: dedupTests.historicalRunCount,
    testIdentitiesKnown: dedupTests.testIdentitiesKnown,
    testSummaryNote: dedupTests.note,
    unresolvedGaps,
    requirements,
    releaseStatus,
    canMarkCompleted,
    userMessage: summarizeHonestUserMessage(requirements, params.brief.sourceComplete),
    evaluatedAt: new Date().toISOString(),
    deliveryReportId: params.deliveryReportId
  };
}

export interface LegacyGapAnalysisResult {
  readOnly: true;
  projectId: string;
  projectName: string;
  coverageStatus: 'UNKNOWN_COVERAGE' | 'GAPS_FOUND' | 'VERIFIED_COMPLETE';
  summary: ProjectVerificationSummary;
  proposedGapTasks: Array<{
    suggestedTaskKey: string;
    title: string;
    requirementIds: string[];
    verificationMethod: string;
    reason: string;
  }>;
  requiresExplicitConfirmationToContinue: boolean;
}

/**
 * Read-only audit of a legacy completed build against its original description/requirements.
 * Never mutates the existing project, tasks, reports, or wallet balances.
 */
export function analyzeLegacyProjectRequirements(params: {
  project: Record<string, unknown>;
  tasks: readonly Record<string, unknown>[];
  reports: readonly Record<string, unknown>[];
  reviews: readonly Record<string, unknown>[];
  workspaceDir?: string;
}): LegacyGapAnalysisResult {
  const project = params.project;
  const rawReqs = Array.isArray(project.requirements) ? project.requirements.map(String) : [];
  const brief = parseProjectBrief({
    projectId: String(project.id ?? project.project_id ?? ''),
    name: String(project.name ?? 'Legacy Project'),
    description: String(project.description ?? ''),
    rawFeatures: String(project.raw_features ?? project.features ?? ''),
    featuresList: rawReqs,
    instructions: String(project.additional_instructions ?? project.instructions ?? ''),
    targetDurationMinutes: Number(project.target_duration_minutes ?? 0),
    revision: Number(project.brief_revision ?? 1)
  });

  const summary = evaluateProjectVerification({
    brief,
    tasks: params.tasks,
    reports: params.reports,
    reviews: params.reviews,
    workspaceDir: params.workspaceDir
  });

  const gapReqs = summary.requirements.filter((r) => r.mandatory && r.status !== 'VERIFIED');
  const proposedGapTasks = gapReqs.map((r, idx) => ({
    suggestedTaskKey: `GAP-${String(idx + 1).padStart(3, '0')}`,
    title: `Verify / Complete ${r.id}: ${r.title}`,
    requirementIds: [r.id],
    verificationMethod: r.verificationMethod,
    reason: `${r.status}: ${r.reason}`
  }));

  const hasStructuredEvidence = params.reports.some(
    (rep) => Boolean(rep.evidence && Array.isArray((rep.evidence as any).requirementChecks))
  );

  return {
    readOnly: true,
    projectId: String(project.id ?? project.project_id ?? ''),
    projectName: String(project.name ?? 'Legacy Project'),
    coverageStatus: !hasStructuredEvidence
      ? 'UNKNOWN_COVERAGE'
      : gapReqs.length > 0
        ? 'GAPS_FOUND'
        : 'VERIFIED_COMPLETE',
    summary,
    proposedGapTasks,
    requiresExplicitConfirmationToContinue: true
  };
}
