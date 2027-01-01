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
import { buildBackendVerificationSpec, validateBackendVerificationSpec, canonicalSha } from './fullstack-verification-spec.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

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
  let codexUsed = 0;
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
    requirements: plan.requirements || [{ id: 'REQ-1', text: input.description }],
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
  let candidateRevision = 1;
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

  const budgetCheck = calculateBudgetPreflight(built.manifest, { codexBudget: maxBudget });
  progress(`MANIFEST_VALIDATED • ${built.manifest.files.length} files • ${built.manifest.tasks.length} tasks`);

  // 3. Grouped generation requests (respects reserved review slot)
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
      completedFiles: { ...filesMap }
    });
    for (const [rel, content] of Object.entries(generated || {})) {
      const check = validateSingleFile(built.manifest, rel, content);
      if (!check.ok) throw Object.assign(new Error(check.code), { code: check.code, reason: check.reason, codexUsed, callCounts });
      filesMap[rel] = content;
    }
  }

  // 4. Complete integration check + optional targeted correction
  let integration = validateCompleteIntegration(built.manifest, filesMap);
  const correctionHistory = [];
  if (!integration.ok && input.repair !== false && typeof adapters.correctFn === 'function' && codexUsed < maxBudget - reviewReserve) {
    const failingFiles = [...new Set(integration.issues.map((x) => x.file).filter(Boolean))];
    const scope = identifyCorrectionScope(built.manifest, failingFiles);
    await checkpoint();
    spend('targeted_correction');
    callCounts.correctionAttempts += 1;
    const fixed = await adapters.correctFn({ scope, issues: integration.issues, filesMap: { ...filesMap } });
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

  // 5. R01/R03: Recompile & validate final candidate-bound verification spec from trusted plan.applicationContract ONLY.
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
  const specBuilt = buildBackendVerificationSpec({
    projectId: pid,
    candidateId,
    candidateRevision,
    architecture: arch,
    manifest: built.manifest,
    applicationContract
  });
  const specValid = specBuilt.ok
    ? validateBackendVerificationSpec(specBuilt.spec, {
        projectId: pid,
        candidateId,
        candidateRevision,
        manifestFingerprint: built.manifest.manifestFingerprint,
        architecture: arch
      })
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
        attestation,
        verificationSpec: specBuilt.ok ? specBuilt.spec : null
      })
    : {};
  const allRequiredBackendEnforced = arch.backendRequired
    ? ['backendUnit', 'apiIntegration'].every((k) => runtimeLayers[k]?.enforcementLevel === 'OS_SANDBOX_ENFORCED')
    : true;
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

  // 6. Save checkpoint prior to final review
  const cpDir = path.join(deliveryRoot, '.mode3-checkpoints', pid);
  const fileHashes = Object.fromEntries(Object.entries(filesMap).map(([k, v]) => [k, sha(String(v))]));
  saveDynamicCheckpoint(path.join(cpDir, 'checkpoint.json'), {
    projectId: pid,
    executionMode: 'codex',
    developmentStrategy: 'dynamic',
    architecture: arch,
    manifest: built.manifest,
    completedFiles: filesMap,
    fileHashes,
    codexUsed,
    codexLimit: maxBudget,
    budgetCheck,
    status: 'REVIEW_PENDING'
  });

  // 7. Independent Codex Review (uses reserved final slot)
  await checkpoint();
  spend('review');
  const review = await adapters.reviewFn({
    projectId: pid,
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
      codexUsed,
      codexBudget: maxBudget,
      review,
      correctionHistory
    };
  }

  // 8. Atomic delivery (P06: never fabricate OS_SANDBOX_ENFORCED fallback)
  const actualEnforcement =
    runtimeLayers.database?.enforcementLevel ||
    runtimeLayers.apiIntegration?.enforcementLevel ||
    runtimeLayers.backendUnit?.enforcementLevel ||
    (attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'OS_SANDBOX_ENFORCED' : 'UNVERIFIED');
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
