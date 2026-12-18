import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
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
  attemptNumber: number;
  briefRevision: number;
  briefHash?: string;
  sourceFingerprint?: string;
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
  checkedOutputs?: string[];
  diagnostics?: string;
  timestamp: string;
  testCases?: TestCaseIdentity[];
}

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

/**
 * Computes a deterministic workspace fingerprint over source and test files (excluding .git, node_modules, dist).
 */
export function computeWorkspaceSourceFingerprint(workspaceDir: string): string {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    return 'no-workspace';
  }
  const hasher = createHash('sha256');
  const fileEntries: string[] = [];

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === '.git' ||
        entry.name === 'node_modules' ||
        entry.name === 'dist' ||
        entry.name.startsWith('.devbridge-verify')
      ) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        fileEntries.push(full);
      }
    }
  };

  walk(workspaceDir);
  fileEntries.sort();

  for (const file of fileEntries) {
    const rel = relative(workspaceDir, file).replace(/\\/g, '/');
    const st = statSync(file);
    hasher.update(`${rel}:${st.size}:`);
    if (st.size <= 1_048_576) {
      hasher.update(readFileSync(file));
    }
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

  // Check if any linked task is FAILED or BLOCKED or unfinished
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

  // Constraint check: never ask for real card credentials
  if (
    req.isConstraint &&
    /\b(?:card credentials|credit card|cvv|real payment)\b/i.test(req.sourceText) &&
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
      nextAction: 'Remove real card/CVV collection and label checkout clearly as a local simulated demo.',
      evidenceRefs: []
    };
  }

  // Inspect fresh evidence bound to current revision & workspace fingerprint
  const matchingEvidence = evidenceList.filter((ev) => {
    if (ev.requirementId !== req.id) return false;
    if (ev.briefRevision !== brief.revision) return false;
    if (ev.briefHash && ev.briefHash !== brief.hash) return false;
    if (
      ev.sourceFingerprint &&
      currentFingerprint !== 'no-workspace' &&
      ev.sourceFingerprint !== currentFingerprint
    ) {
      return false;
    }
    return true;
  });

  if (matchingEvidence.length === 0) {
    const completedLinked = matchingTasks.some((t) => String(t.status ?? '') === 'COMPLETED');
    const anyTaskReports = matchingTasks.some(
      (t) => (reportsByTask.get(String(t.task_id ?? t.id ?? ''))?.length ?? 0) > 0
    );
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
        ? 'Task closed without current requirement-bound verification evidence matching the workspace files and brief revision.'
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

  // Enforce execution mode fidelity for backend & browser requirements
  if (req.category === 'backend') {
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

  if (req.category === 'ui') {
    const needsRealBrowser =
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

    if (!hasDirectTestProof || hasMockOrJsdomOnly || (needsRealBrowser && !hasRealBrowserProof && hasMockOrJsdomOnly)) {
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
          'Browser/UI verification used simulated DOM/mocks or lacks real browser verification.',
        nextAction: `Run real headless browser DOM, keyboard, responsive, and reduced-motion verification for ${req.id}.`,
        evidenceRefs: matchingEvidence.map((e) => e.taskId)
      };
    }
  }

  // Ensure every linked task needing review has an ACCEPTED review
  const missingReviewTask = matchingTasks.find((t) => {
    if (t.requires_review === false) return false;
    const tid = String(t.task_id ?? t.id ?? '');
    const reps = reportsByTask.get(tid) ?? [];
    return !reps.some((r) => acceptedReviewByReport.has(String(r.report_id ?? r.id ?? '')));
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
      reason: `Task ${String(missingReviewTask.task_id ?? missingReviewTask.task_key)} still lacks an ACCEPTED independent review.`,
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
    reason: `Verified via ${matchingEvidence.map((e) => e.executionMode).join(', ')}.`,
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
      for (const item of rawEvidence.requirementChecks as any[]) {
        evidenceList.push({
          requirementId: String(item.requirementId ?? ''),
          taskId,
          attemptNumber: Number(rep.attempt_number ?? 1),
          briefRevision: Number(item.briefRevision ?? rawEvidence.briefRevision ?? params.brief.revision),
          briefHash: item.briefHash ? String(item.briefHash) : (rawEvidence.briefHash ? String(rawEvidence.briefHash) : undefined),
          sourceFingerprint: item.sourceFingerprint
            ? String(item.sourceFingerprint)
            : (rep.source_fingerprint ? String(rep.source_fingerprint) : undefined),
          executionMode: (item.executionMode || rawEvidence.executionMode || 'unknown') as RequirementEvidenceRecord['executionMode'],
          command: item.command ? String(item.command) : undefined,
          exitCode: typeof item.exitCode === 'number' ? item.exitCode : undefined,
          passed: Boolean(item.passed),
          checkedOutputs: Array.isArray(item.checkedOutputs) ? item.checkedOutputs.map(String) : undefined,
          diagnostics: item.diagnostics ? String(item.diagnostics) : undefined,
          timestamp: String(item.timestamp ?? rep.submitted_at ?? new Date().toISOString()),
          testCases: Array.isArray(item.testCases) ? item.testCases : undefined
        });
      }
    }

    if (!params.testRuns) {
      const testCases =
        rawEvidence && Array.isArray(rawEvidence.testCases) ? (rawEvidence.testCases as TestCaseIdentity[]) : [];
      derivedRuns.push({
        runId: String(rep.verification_run_id ?? rep.report_id ?? `${taskId}#${rep.attempt_number ?? 1}`),
        taskId,
        attemptNumber: Number(rep.attempt_number ?? 1),
        sourceFingerprint: rep.source_fingerprint ? String(rep.source_fingerprint) : undefined,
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
    params.brief.constraints.some((c) => /\b(?:card|cvv|payment)\b/i.test(c))
      ? scanDemoPaymentSafety(params.workspaceDir).findings
      : [];

  const requirements: RequirementEvaluation[] = params.brief.requirements.map((req) =>
    evaluateSingleRequirement({
      req,
      brief: params.brief,
      currentFingerprint,
      tasks: params.tasks,
      reportsByTask,
      acceptedReviewByReport,
      evidenceList,
      paymentSafetyFindings
    })
  );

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
