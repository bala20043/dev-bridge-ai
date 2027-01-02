/**
 * Phase 4I.1 — Mode 1 Dynamic Full-Stack Production Workflow.
 *
 * Executed by workflow.mjs run() whenever automatic architecture planning
 * classifies a project as `unified-fullstack-application` or `backend-api-application`.
 * NEVER silently falls back to classic 4-file spec(input).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildDynamicManifest, createApprovedDirectories } from './dynamic-project-manifest.mjs';
import { buildTaskGraph, calculateBudgetPreflight } from './dynamic-task-graph.mjs';
import {
  validateSingleFile,
  validateCompleteIntegration,
  identifyCorrectionScope,
  saveDynamicCheckpoint,
  deliverDynamicProject
} from './dynamic-development-coordinator.mjs';
import { runAppContainerCanaryAttestationAsync } from './fullstack-isolation-runtime.mjs';
import { buildFullstackVerificationReport } from './fullstack-verification-engine.mjs';
import { validateApplicationContract } from './fullstack-application-contract.mjs';
import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  resolveTrustedBackendTestSuite,
  validateBackendVerificationSpec,
  validateTrustedBackendExecutionSpec,
  canonicalSha
} from './fullstack-verification-spec.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

/**
 * F01: Strips any synthetic auth credentials before passing applicationContract
 * into AI generation prompts, checkpoints, or reports.
 */
export function sanitizeContractForPrompt(contract) {
  if (!contract || typeof contract !== 'object') return null;
  const copy = JSON.parse(JSON.stringify(contract));
  if (copy.authentication && typeof copy.authentication === 'object') {
    delete copy.authentication.testCredentials;
  }
  return copy;
}

/**
 * F03: Atomic checkpoint save/load/validation for durable candidate recovery.
 * Never silently resets an existing r2/r3 candidate back to r1.
 */
export function saveFullStackCheckpointAtomic(cpPath, state) {
  fs.mkdirSync(path.dirname(cpPath), { recursive: true });
  const tmpPath = `${cpPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify({ ...state, savedAt: new Date().toISOString() }, null, 2), 'utf8');
  fs.renameSync(tmpPath, cpPath);
  return cpPath;
}

export function validateFullStackCheckpoint(cp, expectedProjectId = null) {
  if (!cp || typeof cp !== 'object') {
    return { ok: false, code: 'CHECKPOINT_INVALID', reason: 'Checkpoint must be a JSON object.' };
  }
  if (!cp.projectId || typeof cp.projectId !== 'string') {
    return { ok: false, code: 'CHECKPOINT_INVALID', reason: 'Missing projectId.' };
  }
  if (expectedProjectId && cp.projectId !== expectedProjectId) {
    return { ok: false, code: 'PROJECT_IDENTITY_MISMATCH', reason: `Checkpoint projectId ${cp.projectId} !== ${expectedProjectId}.` };
  }
  if (!Number.isInteger(cp.candidateRevision) || cp.candidateRevision < 1) {
    return { ok: false, code: 'CHECKPOINT_INVALID', reason: 'candidateRevision must be an integer >= 1.' };
  }
  const expectedCandId = `cand-${cp.projectId}-r${cp.candidateRevision}`;
  if (!cp.candidateId || typeof cp.candidateId !== 'string' || cp.candidateId !== expectedCandId) {
    return { ok: false, code: 'CANDIDATE_IDENTITY_MISMATCH', reason: `Expected candidateId ${expectedCandId}, got ${cp.candidateId}.` };
  }
  if (!Number.isInteger(cp.codexUsed) || cp.codexUsed < 0) {
    return { ok: false, code: 'CHECKPOINT_INVALID', reason: 'codexUsed must be a non-negative integer.' };
  }
  if (!Number.isInteger(cp.codexLimit) || cp.codexLimit < 1 || cp.codexLimit > 12) {
    return {
      ok: false,
      code: cp.codexLimit === undefined ? 'CHECKPOINT_LIMIT_MISSING' : 'CHECKPOINT_INVALID',
      reason: 'codexLimit is required and must be an integer between 1 and 12.'
    };
  }
  if (cp.codexUsed > cp.codexLimit) {
    return { ok: false, code: 'CHECKPOINT_BUDGET_EXCEEDED', reason: `codexUsed (${cp.codexUsed}) exceeds codexLimit (${cp.codexLimit}).` };
  }
  return { ok: true };
}

export function loadFullStackCheckpoint(cpPath) {
  if (!cpPath || !fs.existsSync(cpPath)) {
    return { ok: false, code: 'CHECKPOINT_MISSING', reason: 'Checkpoint file does not exist.' };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
  } catch (err) {
    return { ok: false, code: 'CHECKPOINT_CORRUPT', reason: `Invalid checkpoint JSON: ${err.message}` };
  }
  const valid = validateFullStackCheckpoint(parsed);
  if (!valid.ok) return valid;
  return { ok: true, checkpoint: parsed };
}

/**
 * F02: Computes canonical content-based source fingerprint from actual file bytes.
 * Never hashes filenames alone.
 */
export function computeContentFingerprint(filesMap = {}) {
  const keys = Object.keys(filesMap || {}).sort();
  return sha(keys.map((k) => `${k.replace(/\\/g, '/')}:${sha(String(filesMap[k] ?? ''))}`).join('\n'));
}

/**
 * Resolves the authoritative workflow route from trusted backend input.
 */
export function resolveMode1Route(input) {
  const arch = input?.architecture || null;
  if (arch?.architectureClassification === 'unified-fullstack-application' || arch?.architectureClassification === 'backend-api-application') {
    return { route: 'fullstack', architecture: arch };
  }
  if (input?.developmentStrategy === 'dynamic' || arch?.internalStrategy === 'dynamic') {
    return {
      route: input?.kind === 'node' ? 'dynamic-node' : 'dynamic-web',
      architecture: arch
    };
  }
  return { route: 'classic', architecture: arch };
}

/**
 * Executes the bounded Mode 1 full-stack workflow using injected provider adapters
 * (real Codex in live runs; deterministic mocks in offline verification).
 * Reserves 1 Codex request strictly for independent final review.
 */
export async function runFullStackWorkflow(
  { progress = () => {}, checkpoint = async () => {} },
  deliveryRoot,
  input,
  adapters = {}
) {
  const pid = input.projectId || `prj-m1fs-${crypto.randomUUID()}`;
  const arch = input.architecture;
  if (!arch || !arch.backendRequired) {
    throw Object.assign(new Error('INVALID_FULLSTACK_ARCHITECTURE'), { code: 'INVALID_FULLSTACK_ARCHITECTURE' });
  }
  // Phase 4I.3.4 (P07): NEVER substitute a hidden default budget of 8 for an explicit budget like 1.
  if (!Number.isInteger(input.requestBudget) || input.requestBudget < 1 || input.requestBudget > 12) {
    throw Object.assign(new Error('INVALID_REQUEST_BUDGET'), {
      code: 'INVALID_REQUEST_BUDGET',
      providedBudget: input.requestBudget
    });
  }
  if (input.requestBudget < 2) {
    throw Object.assign(new Error('INSUFFICIENT_APPROVED_BUDGET'), {
      code: 'INSUFFICIENT_APPROVED_BUDGET',
      providedBudget: input.requestBudget,
      minimumRequired: 2
    });
  }
  const maxBudget = input.requestBudget;
  const reviewReserve = 1;
  // D04/D05/D06: Load and strictly validate recovery checkpoint BEFORE spending ANY new request.
  const cpFile = path.join(deliveryRoot, '.mode3-checkpoints', pid, 'checkpoint.json');
  let codexUsed = 0;
  let candidateRevision = 1;
  if (input.resumeFromCheckpoint === true) {
    const loaded = loadFullStackCheckpoint(cpFile);
    if (!loaded.ok) {
      throw Object.assign(new Error(loaded.code), {
        code: loaded.code,
        reason: loaded.reason || 'Recovery checkpoint missing or invalid; refusing silent fallback to r1.',
        codexUsed: 0
      });
    }
    const valid = validateFullStackCheckpoint(loaded.checkpoint, pid);
    if (!valid.ok) {
      throw Object.assign(new Error(valid.code), {
        code: valid.code,
        reason: valid.reason,
        codexUsed: 0
      });
    }
    if (maxBudget > loaded.checkpoint.codexLimit) {
      throw Object.assign(new Error('UNAUTHORIZED_BUDGET_EXPANSION'), {
        code: 'UNAUTHORIZED_BUDGET_EXPANSION',
        savedLimit: loaded.checkpoint.codexLimit,
        requestedBudget: maxBudget,
        codexUsed: loaded.checkpoint.codexUsed
      });
    }
    codexUsed = loaded.checkpoint.codexUsed;
    candidateRevision = loaded.checkpoint.candidateRevision;
    // R03: Explicit stage-aware recovery state machine — NEVER fall through into fresh planning.
    const SUPPORTED_RECOVERY_STAGES = new Set([
      'PLANNED',
      'GENERATING',
      'CANDIDATE_READY',
      'VERIFYING',
      'CORRECTION_REQUIRED',
      'REVIEW_PENDING',
      'REVIEW_RUNNING',
      'ACCEPTED',
      'DELIVERY_PENDING',
      'COMPLETED'
    ]);
    const savedStage = String(loaded.checkpoint.status || '');
    if (!SUPPORTED_RECOVERY_STAGES.has(savedStage)) {
      throw Object.assign(new Error(`INVALID_CHECKPOINT_STAGE: ${savedStage || 'EMPTY'}`), {
        code: 'INVALID_CHECKPOINT_STAGE',
        stage: savedStage || null,
        codexUsed
      });
    }
    return {
      ok: true,
      restored: true,
      idempotent: savedStage === 'COMPLETED',
      status: savedStage,
      projectId: pid,
      candidateId: loaded.checkpoint.candidateId,
      candidateRevision,
      codexUsed,
      codexBudget: loaded.checkpoint.codexLimit,
      callCounts: {
        planningAttempts: 0,
        generationAttempts: 0,
        correctionAttempts: 0,
        reviewAttempts: 0,
        deliveryAttempts: 0
      },
      checkpoint: loaded.checkpoint
    };
  }
  const spend = (stage) => {
    const isReview = stage === 'review';
    const limit = isReview ? maxBudget : maxBudget - reviewReserve;
    if (codexUsed >= limit) {
      throw Object.assign(new Error(isReview ? 'REVIEW_BUDGET_EXHAUSTED' : 'PROJECT_SCOPE_EXCEEDS_BUDGET'), {
        code: isReview ? 'REVIEW_BUDGET_EXHAUSTED' : 'PROJECT_SCOPE_EXCEEDS_BUDGET',
        codexUsed,
        maxBudget
      });
    }
    codexUsed += 1;
    progress(`Codex ${codexUsed}/${maxBudget} • ${stage}`);
  };

  // 1. Isolation preflight BEFORE spending any generation request
  progress('FULLSTACK_CAPABILITY_CHECK • Verifying AppContainer isolation…');
  const attestation = adapters.attestFn
    ? await adapters.attestFn()
    : await runAppContainerCanaryAttestationAsync({ applicationIdentity: pid });
  if (attestation.enforcementLevel !== 'ISOLATION_VERIFIED') {
    throw Object.assign(new Error('FULLSTACK_ISOLATION_UNVERIFIED'), {
      code: 'FULLSTACK_ISOLATION_UNVERIFIED',
      attestation,
      codexUsed
    });
  }

  // 2. Validate mandatory adapters BEFORE spending any generation request
  const missingAdapters = ['planFn', 'generateGroupFn', 'reviewFn'].filter((k) => typeof adapters?.[k] !== 'function');
  if (missingAdapters.length > 0) {
    throw Object.assign(new Error('FULLSTACK_ADAPTERS_UNAVAILABLE'), {
      code: 'FULLSTACK_ADAPTERS_UNAVAILABLE',
      missingAdapters,
      codexUsed
    });
  }
  await checkpoint();
  spend('planning');
  const plan = await adapters.planFn({ projectId: pid, input, architecture: arch });
  const callCounts = {
    planningAttempts: 1,
    generationAttempts: 0,
    correctionAttempts: 0,
    reviewAttempts: 0,
    deliveryAttempts: 0
  };

  // R01: Validate mandatory applicationContract from TRUSTED planning output ONLY
  // BEFORE building manifest or starting ANY generation request.
  if (arch.backendRequired) {
    const contractCheck = validateApplicationContract(plan?.applicationContract, arch);
    if (!contractCheck.ok) {
      throw Object.assign(new Error(contractCheck.code), {
        code: contractCheck.code,
        reason: contractCheck.reason || null,
        codexUsed,
        callCounts
      });
    }
  }

  const defaultEntry = arch.frontendRequired
    ? (arch.frontendEntry || 'frontend/index.html')
    : (arch.backendEntry || 'backend/worker.cjs');
  const built = buildDynamicManifest({
    projectId: pid,
    projectName: input.name,
    projectKind: 'web',
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    allowFullStack: true,
    entryPoints: Array.isArray(plan.entryPoints) && plan.entryPoints.length > 0 ? plan.entryPoints : [defaultEntry],
    files: plan.files,
    tasks: plan.tasks || [],
    requirements: Array.isArray(plan.requirements) ? plan.requirements : [],
    approvedBudgets: { codexBudget: maxBudget }
  });
  if (!built.ok) {
    throw Object.assign(new Error(built.validation.code), {
      code: built.validation.code,
      errors: built.validation.errors,
      codexUsed,
      callCounts
    });
  }
  const graph = buildTaskGraph(built.manifest);
  if (!graph.valid) {
    throw Object.assign(new Error(graph.code), { code: graph.code, errors: graph.errors, codexUsed, callCounts });
  }

  // R01: Validate pre-generation backend verification spec from trusted plan.applicationContract ONLY.
  // Never accept untrusted input.applicationContract or input.verificationContract overrides.
  if (arch.backendRequired) {
    const preSpec = buildBackendVerificationSpec({
      projectId: pid,
      candidateId: `cand-${pid}-r${candidateRevision}`,
      candidateRevision,
      architecture: arch,
      manifest: built.manifest,
      applicationContract: plan.applicationContract
    });
    const preValid = preSpec.ok
      ? validateBackendVerificationSpec(preSpec.spec, {
          projectId: pid,
          candidateId: `cand-${pid}-r${candidateRevision}`,
          candidateRevision,
          manifestFingerprint: built.manifest.manifestFingerprint,
          architecture: arch
        })
      : preSpec;
    if (!preValid.ok) {
      throw Object.assign(new Error(preValid.code), {
        code: preValid.code,
        reason: preValid.reason || null,
        codexUsed,
        callCounts
      });
    }
  }

  const preGroups = Array.isArray(plan.generationGroups) && plan.generationGroups.length > 0
    ? plan.generationGroups
    : [built.manifest.files.map((f) => f.relativePath)];
  const budgetCheck = calculateBudgetPreflight(built.manifest, {
    codexBudget: maxBudget,
    generationGroups: preGroups,
    planningRequests: 1
  });
  // F04: Enforce budgetCheck decision BEFORE starting grouped generation (never informational-only).
  if (budgetCheck && budgetCheck.ok === false) {
    throw Object.assign(new Error(budgetCheck.code || 'PROJECT_SCOPE_EXCEEDS_BUDGET'), {
      code: budgetCheck.code || 'PROJECT_SCOPE_EXCEEDS_BUDGET',
      budgetCheck,
      codexUsed,
      callCounts
    });
  }
  const safePromptContract = sanitizeContractForPrompt(plan.applicationContract);
  progress(`MANIFEST_VALIDATED • ${built.manifest.files.length} files • ${built.manifest.tasks.length} tasks`);

  // 3. Grouped generation requests (respects reserved review slot; F01 propagates sanitized contract)
  const filesMap = {};
  const groups = Array.isArray(plan.generationGroups) && plan.generationGroups.length > 0
    ? plan.generationGroups
    : [built.manifest.files.map((f) => f.relativePath)];

  for (let i = 0; i < groups.length; i++) {
    await checkpoint();
    spend(`generation_group_${i + 1}`);
    callCounts.generationAttempts += 1;
    const generated = await adapters.generateGroupFn({
      groupIndex: i,
      targetFiles: groups[i],
      manifest: built.manifest,
      architecture: arch,
      applicationContract: safePromptContract,
      completedFiles: { ...filesMap }
    });
    for (const [rel, content] of Object.entries(generated || {})) {
      const check = validateSingleFile(built.manifest, rel, content);
      if (!check.ok) throw Object.assign(new Error(check.code), { code: check.code, reason: check.reason, codexUsed, callCounts });
      filesMap[rel] = content;
    }
  }

  // 4. Complete integration check + optional targeted correction (F01/F03)
  let integration = validateCompleteIntegration(built.manifest, filesMap);
  const correctionHistory = [];
  if (!integration.ok && input.repair !== false && typeof adapters.correctFn === 'function' && codexUsed < maxBudget - reviewReserve) {
    const failingFiles = [...new Set(integration.issues.map((x) => x.file).filter(Boolean))];
    const scope = identifyCorrectionScope(built.manifest, failingFiles);
    await checkpoint();
    spend('targeted_correction');
    callCounts.correctionAttempts += 1;
    const fixed = await adapters.correctFn({
      scope,
      issues: integration.issues,
      architecture: arch,
      applicationContract: safePromptContract,
      filesMap: { ...filesMap }
    });
    for (const [rel, content] of Object.entries(fixed || {})) {
      filesMap[rel] = content;
    }
    candidateRevision += 1;
    correctionHistory.push({ scope: scope.correctionTargets, issues: integration.issues.length, candidateRevision });
    integration = validateCompleteIntegration(built.manifest, filesMap);
  }
  if (!integration.ok) {
    throw Object.assign(new Error('INTEGRATION_INCOMPLETE'), {
      code: 'INTEGRATION_INCOMPLETE',
      issues: integration.issues,
      codexUsed,
      callCounts
    });
  }

  // 5. R01/R03/F02: Recompile & validate final candidate-bound verification spec from trusted plan.applicationContract ONLY.
  const candidateId = `cand-${pid}-r${candidateRevision}`;
  const applicationContract = plan.applicationContract || null;
  if (arch.backendRequired && !applicationContract) {
    throw Object.assign(new Error('APPLICATION_CONTRACT_MISSING'), {
      code: 'APPLICATION_CONTRACT_MISSING',
      reason: 'Backend-required project must produce a structured applicationContract before verification.',
      codexUsed,
      callCounts
    });
  }
  const trustedSuite = resolveTrustedBackendTestSuite({
    projectId: pid,
    architecture: arch,
    applicationContract
  });
  const trustedContext = buildTrustedBackendExecutionContext({
    projectId: pid,
    candidateId,
    candidateRevision,
    approvedArchitecture: arch,
    approvedApplicationContract: applicationContract,
    approvedManifest: built.manifest,
    approvedRequirements: built.manifest.requirements || [],
    filesMap,
    trustedTestFilesMap: trustedSuite.ok ? trustedSuite.trustedTestFilesMap : null,
    trustedTestSuiteRequired: Boolean(trustedSuite.required),
    trustedTestProvenance: trustedSuite.provenance || null
  });
  const applicationFingerprint = trustedContext.applicationFingerprint;
  const trustedTestSuiteFingerprint = trustedContext.trustedTestSuiteFingerprint;
  const specBuilt = buildBackendVerificationSpec({
    projectId: pid,
    candidateId,
    candidateRevision,
    architecture: arch,
    manifest: built.manifest,
    applicationContract,
    applicationFingerprint,
    trustedTestSuiteFingerprint
  });
  const specValid = specBuilt.ok
    ? validateTrustedBackendExecutionSpec(specBuilt.spec, trustedContext, { filesMap })
    : specBuilt;
  if (!specValid.ok) {
    throw Object.assign(new Error(specValid.code), {
      code: specValid.code,
      reason: specValid.reason || null,
      codexUsed,
      callCounts
    });
  }
  const runtimeLayers = typeof adapters.verifyFn === 'function'
    ? await adapters.verifyFn({
        projectId: pid,
        candidateId,
        candidateRevision,
        architecture: arch,
        manifest: built.manifest,
        filesMap,
        applicationFingerprint,
        attestation,
        verificationSpec: specBuilt.ok ? specBuilt.spec : null,
        trustedContext,
        trustedTestFilesMap: trustedSuite.ok ? trustedSuite.trustedTestFilesMap : null
      })
    : {};
  // F08: Require OS_SANDBOX_ENFORCED receipts across ALL mandatory applicable layers derived from trusted architecture.
  const mandatoryEnforcementLayers = [
    ...(arch.backendRequired ? ['backendUnit', 'independentTrustedTests', 'apiIntegration'] : []),
    ...(arch.databaseRequired ? ['database', 'restartPersistence'] : []),
    ...(arch.authenticationRequired ? ['authentication'] : []),
    ...(arch.authorizationRequired ? ['authorization'] : [])
  ];
  const allRequiredBackendEnforced = mandatoryEnforcementLayers.every(
    (k) => runtimeLayers[k]?.enforcementLevel === 'OS_SANDBOX_ENFORCED'
  );
  const fsReport = buildFullstackVerificationReport({
    architecture: arch,
    layers: {
      manifest: { status: built.ok ? 'PASS' : 'FAIL' },
      syntaxAndContracts: { status: integration.ok ? 'PASS' : 'FAIL' },
      backendIsolation: {
        status: attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'PASS' : 'BLOCKED',
        detail: attestation?.enforcementLevel || 'FULLSTACK_ISOLATION_UNVERIFIED'
      },
      evidenceIntegrity: {
        status: built.ok && integration.ok && attestation?.enforcementLevel === 'ISOLATION_VERIFIED' && allRequiredBackendEnforced ? 'PASS' : 'BLOCKED',
        detail: allRequiredBackendEnforced ? 'Verified receipts present' : 'MISSING_MANDATORY_SANDBOX_RECEIPT'
      },
      ...runtimeLayers
    }
  });
  if (!fsReport.reviewPreflightReady) {
    throw Object.assign(new Error('REVIEW_EVIDENCE_INCOMPLETE'), {
      code: 'REVIEW_EVIDENCE_INCOMPLETE',
      blockingLayers: fsReport.blockingLayers,
      codexUsed,
      callCounts
    });
  }

  // 6. Save checkpoint prior to final review (F03: persists full identity, contract, hashes, callCounts)
  const cpDir = path.join(deliveryRoot, '.mode3-checkpoints', pid);
  const fileHashes = Object.fromEntries(Object.entries(filesMap).map(([k, v]) => [k, sha(String(v))]));
  saveFullStackCheckpointAtomic(path.join(cpDir, 'checkpoint.json'), {
    projectId: pid,
    candidateId,
    candidateRevision,
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    architecture: arch,
    applicationContract: safePromptContract,
    applicationContractFingerprint: specBuilt.ok ? specBuilt.spec.applicationContractFingerprint : null,
    manifest: built.manifest,
    completedFiles: filesMap,
    fileHashes,
    applicationFingerprint,
    codexUsed,
    codexLimit: maxBudget,
    callCounts,
    correctionHistory,
    budgetCheck,
    status: 'REVIEW_PENDING'
  });

  // 7. Independent Codex Review (uses reserved final slot)
  await checkpoint();
  spend('review');
  callCounts.reviewAttempts += 1;
  const review = await adapters.reviewFn({
    projectId: pid,
    candidateId,
    candidateRevision,
    manifest: built.manifest,
    filesMap,
    fileHashes,
    architecture: arch,
    verificationReport: fsReport,
    isolationAttestation: attestation
  });

  if (review.decision !== 'ACCEPTED') {
    return {
      ok: false,
      status: review.decision,
      projectId: pid,
      candidateId,
      candidateRevision,
      codexUsed,
      codexBudget: maxBudget,
      callCounts,
      review,
      correctionHistory
    };
  }

  // 8. Atomic delivery (P06: never fabricate OS_SANDBOX_ENFORCED fallback)
  callCounts.deliveryAttempts += 1;
  const actualEnforcement = allRequiredBackendEnforced
    ? 'OS_SANDBOX_ENFORCED'
    : 'UNVERIFIED';
  const delivery = deliverDynamicProject({
    deliveryRoot,
    manifest: built.manifest,
    filesMap,
    reviewDecision: review.decision,
    reviewSummary: review.summary || '',
    testSummary: { passed: runtimeLayers.database?.passed || 0, failed: 0, enforcement: actualEnforcement },
    requestUsage: { codexUsed, codexBudget: maxBudget },
    correctionHistory
  });
  return {
    ok: Boolean(delivery.ok),
    status: delivery.ok ? 'COMPLETED' : 'DELIVERY_FAILED',
    projectId: pid,
    route: 'fullstack',
    codexUsed,
    codexBudget: maxBudget,
    outputDir: delivery.outputDir,
    files: built.manifest.files.map((f) => f.relativePath),
    fileCount: delivery.fileCount,
    hashes: delivery.hashes,
    attestation,
    review,
    correctionHistory
  };
}
