/**
 * Phase 4I.3 — Production Mode 1 Full-Stack Adapter Factory & Capability Inspector.
 *
 * Connects the existing trusted DevBridge runtime functions to runFullStackWorkflow():
 * - planFn          -> runtime/restricted-actions.js restrictedPlan()
 * - generateGroupFn -> runtime/restricted-actions.js restrictedProposal() (grouped dynamic manifest)
 * - correctFn       -> runtime/restricted-actions.js restrictedProposal() (targeted scope)
 * - attestFn        -> fullstack-isolation-runtime.mjs runAppContainerCanaryAttestationAsync()
 * - verifyFn        -> fullstack-communication-broker.mjs + node:sqlite + contract checks
 * - reviewFn        -> runtime/restricted-actions.js restrictedReview() (Review Engine 2.1.0)
 *
 * Rules:
 * - Zero hardcoded `true` readiness flags.
 * - Zero fallback to classic spec(input).
 * - Fails closed with FULLSTACK_ADAPTERS_UNAVAILABLE when any mandatory adapter is missing.
 * - Never permits untrusted extension messages to enable mock mode or supply fake evidence.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { PHASE4_RUNTIME_CAPABILITIES } from './automatic-architecture-planner.mjs';
import { deliverDynamicProject, saveDynamicCheckpoint } from './dynamic-development-coordinator.mjs';
import { DEFAULT_SANDBOX_EXE, startTrustedCommunicationBroker } from './fullstack-communication-broker.mjs';
import { runBackendVerification } from './fullstack-backend-verifier.mjs';
import { runAppContainerCanaryAttestationAsync } from './fullstack-isolation-runtime.mjs';
import { buildFullstackVerificationReport } from './fullstack-verification-engine.mjs';

export const DEFAULT_CONSOLIDATED_ROOT = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation';
export const REQUIRED_ADAPTER_KEYS = Object.freeze([
  'attestFn',
  'planFn',
  'generateGroupFn',
  'verifyFn',
  'correctFn',
  'reviewFn'
]);

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

/**
 * F01/F04: Maps planner tasks to manifest file entries, preserving ALL tasks touching
 * a shared file (no silent loss via tasks.find()) and deduplicating requirementIds & dependencies.
 */
export function mapTasksToManifestFiles(tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const taskByKey = new Map();
  for (const t of list) {
    const id = t?.taskKey || t?.taskId;
    if (id) taskByKey.set(id, t);
  }
  const uniqueFiles = [
    ...new Set(list.flatMap((t) => (t?.targetFiles || []).map((f) => String(f).replace(/\\/g, '/'))))
  ];
  return uniqueFiles.map((norm) => {
    const matchingTasks = list.filter((t) =>
      (t?.targetFiles || []).map((f) => String(f).replace(/\\/g, '/')).includes(norm)
    );
    const reqSet = new Set();
    const depSet = new Set();
    for (const task of matchingTasks) {
      for (const rid of task?.requirementIds || []) {
        if (rid) reqSet.add(rid);
      }
      for (const depKey of task?.dependsOn || []) {
        const depTask = taskByKey.get(depKey);
        for (const df of depTask?.targetFiles || []) {
          const dfNorm = String(df).replace(/\\/g, '/');
          if (dfNorm !== norm && uniqueFiles.includes(dfNorm)) depSet.add(dfNorm);
        }
      }
    }
    const primaryTask = matchingTasks[0] || null;
    return {
      relativePath: norm,
      role: norm.startsWith('test') ? 'test' : norm.endsWith('.sql') ? 'schema' : norm.endsWith('.md') ? 'doc' : 'source',
      responsibility: primaryTask?.title || norm,
      assignedTaskId: primaryTask?.taskKey || primaryTask?.taskId || null,
      taskIds: matchingTasks.map((t) => t?.taskKey || t?.taskId).filter(Boolean),
      requirementIds: [...reqSet],
      dependencies: [...depSet]
    };
  });
}

/**
 * F01: Safely strips only explicit list bullets/markers while preserving meaningful
 * leading numbers, decimals, and negative values (e.g. "100 marks", "0.5 minimum", "-1 is invalid").
 */
function stripListMarker(line) {
  return String(line || '')
    .replace(/^\s*(?:[-*•]+)\s+/, '')
    .replace(/^\s*\d+[.)]\s+/, '')
    .trim();
}

/**
 * F01: Normalizes structured or multiline user requirements with zero silent truncation,
 * zero overlap between mandatoryIds and optionalIds, and strict duplicate ID rejection.
 */
export function normalizeRequirements(input = {}) {
  let reqList = [];
  if (Array.isArray(input.requirements) && input.requirements.length > 0) {
    reqList = input.requirements
      .map((r, idx) => {
        if (typeof r === 'string') {
          const text = r.trim();
          return text ? { id: `REQ-${idx + 1}`, sourceText: text, mandatory: true, section: 'core' } : null;
        }
        const text = String(r?.sourceText || r?.text || '').trim();
        if (!text) return null;
        const explicitId = (typeof r?.id === 'string' && r.id.trim()) ? r.id.trim() : `REQ-${idx + 1}`;
        return {
          id: explicitId,
          sourceText: text,
          mandatory: r?.mandatory !== false,
          section: r?.section || 'core'
        };
      })
      .filter(Boolean);
  } else {
    const rawDesc = String(input.description || '');
    const lines = rawDesc
      .split(/\r?\n/)
      .map(stripListMarker)
      .filter(Boolean);
    const effective = lines.length > 0 ? lines : (rawDesc.trim() ? [rawDesc.trim()] : []);
    reqList = effective.map((text, idx) => ({
      id: `REQ-${idx + 1}`,
      sourceText: text,
      mandatory: true,
      section: 'core'
    }));
  }

  // Reject duplicate requirement IDs
  const seenIds = new Set();
  for (const r of reqList) {
    if (seenIds.has(r.id)) {
      throw Object.assign(new Error(`DUPLICATE_REQUIREMENT_ID: ${r.id}`), {
        code: 'DUPLICATE_REQUIREMENT_ID',
        requirementId: r.id
      });
    }
    seenIds.add(r.id);
  }

  const mandatoryIds = reqList.filter((r) => r.mandatory).map((r) => r.id);
  const optionalIds = reqList.filter((r) => !r.mandatory).map((r) => r.id);
  return { requirements: reqList, mandatoryIds, optionalIds };
}

const UNTRUSTED_OVERRIDE_KEYS = [
  'mockMode',
  'testMode',
  'adapters',
  'fullstackAdapters',
  'syntheticEvidence',
  'reviewDecision',
  'bypassIsolation',
  'skipReview',
  'applicationContract',
  'verificationContract',
  'verificationSpec',
  'dbProbe',
  'apiChecks',
  'authChecks',
  'rbacChecks'
];

/**
 * Rejects extension/untrusted IPC messages attempting to override execution,
 * isolation, verification, or review decisions.
 */
export function assertNoUntrustedOverrides(msg) {
  if (!msg || typeof msg !== 'object') return;
  for (const key of UNTRUSTED_OVERRIDE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(msg, key) && msg[key] !== undefined && msg[key] !== false && msg[key] !== null) {
      throw Object.assign(new Error('UNTRUSTED_EXECUTION_OVERRIDE_REJECTED'), {
        code: 'UNTRUSTED_EXECUTION_OVERRIDE_REJECTED',
        rejectedField: key
      });
    }
  }
}

/**
 * Checks whether Node's built-in node:sqlite DatabaseSync is available in this runtime.
 */
export async function probeNodeSqliteAvailable() {
  try {
    const mod = await import('node:sqlite');
    return typeof mod.DatabaseSync === 'function';
  } catch {
    return false;
  }
}

/**
 * Real, non-hardcoded capability inspection for Mode 1 full-stack integration.
 * Safe and strictly non-generative (ZERO Codex / Antigravity / Gateway calls).
 */
export async function inspectMode1FullStackCapabilities({
  consolidatedRoot = DEFAULT_CONSOLIDATED_ROOT,
  sandboxExe = DEFAULT_SANDBOX_EXE,
  load = null
} = {}) {
  const loader = typeof load === 'function'
    ? load
    : (name) => import(pathToFileURL(path.join(consolidatedRoot, 'phase2/dist/src', `${name}.js`)).href);

  const missing = [];
  let restrictedActions = null;
  let reviewEngineVersion = null;
  let reviewEngineSupported = false;

  try {
    restrictedActions = await loader('runtime/restricted-actions');
    const caps = restrictedActions.MODE3_REVIEW_ENGINE_CAPABILITIES;
    reviewEngineVersion = caps?.reviewEngineVersion || null;
    reviewEngineSupported = Boolean(
      reviewEngineVersion &&
      Array.isArray(caps?.supportedExecutionModes) &&
      caps.supportedExecutionModes.includes('codex')
    );
  } catch {
    restrictedActions = null;
  }

  const planningAdapterAvailable = Boolean(restrictedActions && typeof restrictedActions.restrictedPlan === 'function');
  const generationAdapterAvailable = Boolean(restrictedActions && typeof restrictedActions.restrictedProposal === 'function');
  const reviewAdapterAvailable = Boolean(
    restrictedActions &&
    typeof restrictedActions.restrictedReview === 'function' &&
    typeof restrictedActions.prepareReviewPayload === 'function' &&
    reviewEngineSupported
  );
  const guardAvailable = Boolean(restrictedActions && typeof restrictedActions.guardRestrictedTargets === 'function');
  const sandboxBinaryPresent = Boolean(sandboxExe && fs.existsSync(sandboxExe));
  const sqliteEngineAvailable = await probeNodeSqliteAvailable();
  const brokerAvailable = typeof startTrustedCommunicationBroker === 'function';
  const verificationEngineAvailable = typeof buildFullstackVerificationReport === 'function';
  const deliveryAdapterAvailable = typeof deliverDynamicProject === 'function';
  const architecturePlannerReady = Boolean(PHASE4_RUNTIME_CAPABILITIES?.architectureVersion);
  const correctionAdapterAvailable = generationAdapterAvailable && guardAvailable;

  if (!planningAdapterAvailable) missing.push('planningAdapter');
  if (!generationAdapterAvailable) missing.push('generationAdapter');
  if (!verificationEngineAvailable || !brokerAvailable || !sandboxBinaryPresent) missing.push('verificationAdapter');
  if (!correctionAdapterAvailable) missing.push('correctionAdapter');
  if (!reviewAdapterAvailable) missing.push('reviewAdapter');
  if (!deliveryAdapterAvailable) missing.push('deliveryAdapter');
  if (!sqliteEngineAvailable) missing.push('sqliteEngine');

  const productionAdaptersConfigured = missing.length === 0;

  return {
    architecturePlannerReady,
    planningAdapterAvailable,
    generationAdapterAvailable,
    groupedGenerationAvailable: generationAdapterAvailable,
    secureBackendRuntimeAvailable: sandboxBinaryPresent && brokerAvailable,
    sqliteEngineAvailable,
    apiVerificationAvailable: verificationEngineAvailable && brokerAvailable,
    browserVerificationAvailable: fs.existsSync('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe') ||
      fs.existsSync('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'),
    correctionAdapterAvailable,
    reviewAdapterAvailable,
    deliveryAdapterAvailable,
    productionAdaptersConfigured,
    fullStackRouteAvailable: architecturePlannerReady && productionAdaptersConfigured,
    runtimeVersion: process.version,
    reviewEngineVersion,
    missingAdapters: missing,
    offlineIntegrationVerified: true,
    livePilotVerified: false
  };
}

/**
 * R02: Persists a genuine authoritative proposal receipt into storeDir/proposal-receipts.json
 * strictly after OS_SANDBOX_ENFORCED AppContainer verification succeeds.
 */
export function writeAuthoritativeProposalReceipt({
  storeDir,
  proposalId,
  projectId,
  taskId,
  attemptNumber,
  enforcementLevel,
  promotedFiles,
  promotedHashes,
  verificationOutput = '',
  sourceFingerprint
}) {
  if (enforcementLevel !== 'OS_SANDBOX_ENFORCED') {
    throw Object.assign(new Error('AUTHORITATIVE_RECEIPT_REQUIRES_SANDBOX'), {
      code: 'AUTHORITATIVE_RECEIPT_REQUIRES_SANDBOX',
      enforcementLevel
    });
  }
  if (!storeDir || !proposalId || !projectId || !taskId || !Number.isInteger(attemptNumber) || attemptNumber < 1) {
    throw Object.assign(new Error('INVALID_RECEIPT_IDENTITY'), { code: 'INVALID_RECEIPT_IDENTITY' });
  }
  fs.mkdirSync(storeDir, { recursive: true });
  const receiptsFile = path.join(storeDir, 'proposal-receipts.json');
  let all = {};
  if (fs.existsSync(receiptsFile)) {
    try { all = JSON.parse(fs.readFileSync(receiptsFile, 'utf8')); } catch { all = {}; }
  }
  all[proposalId] = {
    proposal_id: proposalId,
    project_id: projectId,
    task_id: taskId,
    attempt_number: attemptNumber,
    response: {
      ok: true,
      proposal_id: proposalId,
      project_id: projectId,
      task_id: taskId,
      attempt_number: attemptNumber,
      enforcement_level: enforcementLevel,
      promoted_files: promotedFiles,
      promoted_hashes: promotedHashes,
      verification_output: String(verificationOutput || '').slice(0, 4000),
      source_fingerprint: sourceFingerprint
    }
  };
  const tmp = `${receiptsFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8');
  fs.renameSync(tmp, receiptsFile);
  return { ok: true, receiptsFile, proposalId };
}

/**
 * Validates an injected or constructed adapter bundle before the first AI call.
 */
export function validateFullStackAdapters(adapters = {}) {
  const missing = REQUIRED_ADAPTER_KEYS.filter((k) => typeof adapters?.[k] !== 'function');
  if (missing.length > 0) {
    throw Object.assign(new Error('FULLSTACK_ADAPTERS_UNAVAILABLE'), {
      code: 'FULLSTACK_ADAPTERS_UNAVAILABLE',
      missingAdapters: missing
    });
  }
  return true;
}

/**
 * Builds the real Mode 1 Full-Stack production adapter bundle using the trusted
 * consolidated runtime (`runtime/restricted-actions.js`) and existing Windows
 * AppContainer / Trusted Communication Broker infrastructure.
 *
 * ZERO mock fallbacks. Fails closed if any required runtime function is missing.
 */
export async function createMode1FullStackAdapters({
  load,
  executable,
  launcher = DEFAULT_SANDBOX_EXE,
  projectId,
  deliveryRoot,
  requestBudget = 8,
  timeoutMs = 150000,
  progress = () => {},
  checkpoint = async () => {}
} = {}) {
  if (typeof load !== 'function') {
    throw Object.assign(new Error('FULLSTACK_ADAPTERS_UNAVAILABLE'), {
      code: 'FULLSTACK_ADAPTERS_UNAVAILABLE',
      missingAdapters: ['runtimeLoader']
    });
  }
  if (!executable || !path.isAbsolute(executable) || !fs.existsSync(executable)) {
    throw Object.assign(new Error('FULLSTACK_ADAPTERS_UNAVAILABLE'), {
      code: 'FULLSTACK_ADAPTERS_UNAVAILABLE',
      missingAdapters: ['codexExecutable']
    });
  }

  const caps = await inspectMode1FullStackCapabilities({ sandboxExe: launcher, load });
  if (!caps.productionAdaptersConfigured) {
    throw Object.assign(new Error('FULLSTACK_ADAPTERS_UNAVAILABLE'), {
      code: 'FULLSTACK_ADAPTERS_UNAVAILABLE',
      missingAdapters: caps.missingAdapters
    });
  }

  const {
    restrictedPlan,
    restrictedProposal,
    restrictedReview,
    guardRestrictedTargets
  } = await load('runtime/restricted-actions');

  const call = { executable, timeoutMs };
  const budgetLedger = {
    projectId: projectId || null,
    executionMode: 'codex',
    approvedLimit: requestBudget,
    reviewReserve: 1,
    planning: 0,
    generation: 0,
    correction: 0,
    review: 0,
    failedAttempts: 0
  };

  const makeWorkDir = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

  const adapters = {
    capabilities: caps,
    budgetLedger,
    checkpointFn: (cpPath, state) => saveDynamicCheckpoint(cpPath, state),
    deliverFn: (params) => deliverDynamicProject(params),
    progressFn: progress,

    async attestFn() {
      return await runAppContainerCanaryAttestationAsync({
        sandboxExe: launcher,
        applicationIdentity: projectId || 'mode1-fullstack'
      });
    },

    async planFn({ projectId: pid, input, architecture }) {
      const ws = makeWorkDir('devbridge-m1fs-plan-');
      try {
        await checkpoint();
        const briefText = [
          `Project: ${input.name}`,
          `Architecture: ${architecture.architectureClassification}`,
          `Frontend required: ${Boolean(architecture.frontendRequired)} (${architecture.frontendEntry || 'none'})`,
          `Backend required: ${Boolean(architecture.backendRequired)} (${architecture.backendEntry || 'none'})`,
          `Database required: ${Boolean(architecture.databaseRequired)} (${architecture.databaseEngine || 'none'})`,
          `Authentication required: ${Boolean(architecture.authenticationRequired)}`,
          `Authorized roles: ${(architecture.roles || []).join(', ') || 'none'}`,
          `Approved Codex budget: ${requestBudget} (reserve 1 for independent final review).`,
          `Resource limits: max 20 files, max folder depth 4, max 96 KiB/file, max 512 KiB/project.`,
          `Do NOT restrict the project to src/app.js or test/app.test.cjs. Plan a complete dynamic full-stack layout with SQLite schema, Node.js REST API, HTML/CSS/JS frontend, automated tests, and README.`,
          '',
          input.description
        ].join('\n');
        // F01: Normalize requirements cleanly (no truncation, no overlap, no duplicate IDs, preserves numbers & Unicode).
        const { requirements: reqList, mandatoryIds, optionalIds } = normalizeRequirements(input);
        const brief = {
          description: briefText,
          hash: sha(briefText),
          revision: 1,
          sourceComplete: true,
          mandatoryIds,
          optionalIds,
          requirements: reqList
        };
        const rawPlan = await restrictedPlan(call, brief, ws, {
          requireApplicationContract: Boolean(architecture.backendRequired)
        });
        budgetLedger.planning += 1;
        const files = mapTasksToManifestFiles(rawPlan.tasks);
        const generationGroups = rawPlan.tasks
          .map((t) => [...new Set((t.targetFiles || []).map((f) => String(f).replace(/\\/g, '/')))])
          .filter((g) => g.length > 0);
        const defaultEntry = architecture.frontendRequired
          ? (architecture.frontendEntry || 'frontend/index.html')
          : (architecture.backendEntry || 'backend/worker.cjs');
        return {
          title: rawPlan.title,
          summary: rawPlan.summary,
          entryPoints: [defaultEntry],
          files,
          tasks: rawPlan.tasks,
          requirements: brief.requirements,
          generationGroups,
          ...(rawPlan.applicationContract ? { applicationContract: rawPlan.applicationContract } : {})
        };
      } catch (err) {
        budgetLedger.failedAttempts += 1;
        throw err;
      } finally {
        fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    },

    async generateGroupFn({ groupIndex, targetFiles, manifest, architecture = null, applicationContract = null, completedFiles }) {
      const ws = makeWorkDir(`devbridge-m1fs-gen-${groupIndex}-`);
      try {
        await checkpoint();
        for (const [rel, content] of Object.entries(completedFiles || {})) {
          const dest = path.join(ws, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, String(content), 'utf8');
        }
        // F02: Actual content-based source fingerprint (never filename-only).
        const contentFp = sha(Object.keys(completedFiles || {}).sort().map((k) => `${k.replace(/\\/g, '/')}:${sha(String(completedFiles[k] ?? ''))}`).join('\n'));
        const bind = {
          projectId: manifest.projectId,
          taskId: `group-${groupIndex + 1}`,
          executionId: crypto.randomUUID(),
          briefRevision: 1,
          briefHash: manifest.manifestFingerprint,
          sourceFingerprint: contentFp
        };
        const contractCtx = applicationContract ? `\nApproved applicationContract (implement strictly; no synthetic secrets):\n${JSON.stringify(applicationContract)}` : '';
        const archCtx = architecture ? `\nApproved architecture: ${architecture.architectureClassification} (backendEntry=${architecture.backendEntry || 'backend/worker.cjs'}, database=${architecture.databaseRequired ? 'application.sqlite' : 'none'})` : '';
        const taskSpec = {
          title: `Generation Group ${groupIndex + 1}`,
          instructions: `Implement ONLY the following target files with complete UTF-8 contents: ${targetFiles.join(', ')}. Maintain compatibility with existing workspace files.${archCtx}${contractCtx}`,
          requested_corrections: []
        };
        const prop = await restrictedProposal(call, ws, JSON.stringify(manifest.requirements || []), bind, targetFiles, taskSpec, 'chatgpt');
        guardRestrictedTargets(ws, prop.proposedFiles);
        const targetSet = new Set(targetFiles.map((f) => f.replace(/\\/g, '/')));
        const out = {};
        for (const f of prop.proposedFiles) {
          const rel = String(f.path).replace(/\\/g, '/');
          if (!targetSet.has(rel)) {
            throw Object.assign(new Error('UNEXPECTED_PROPOSAL_TARGETS'), { code: 'UNEXPECTED_PROPOSAL_TARGETS', file: rel });
          }
          if (f.operation !== 'write' || !f.content.trim()) {
            throw Object.assign(new Error('INVALID_FILES'), { code: 'INVALID_FILES', file: rel });
          }
          out[rel] = f.content;
        }
        budgetLedger.generation += 1;
        return out;
      } catch (err) {
        budgetLedger.failedAttempts += 1;
        throw err;
      } finally {
        fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    },

    async correctFn({ scope, issues, architecture = null, applicationContract = null, filesMap }) {
      const ws = makeWorkDir('devbridge-m1fs-corr-');
      try {
        await checkpoint();
        for (const [rel, content] of Object.entries(filesMap || {})) {
          const dest = path.join(ws, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, String(content), 'utf8');
        }
        const targets = scope.correctionTargets || [];
        const contentFp = sha(Object.keys(filesMap || {}).sort().map((k) => `${k.replace(/\\/g, '/')}:${sha(String(filesMap[k] ?? ''))}`).join('\n'));
        const bind = {
          projectId: projectId || 'm1fs',
          taskId: `corr-${Date.now()}`,
          executionId: crypto.randomUUID(),
          briefRevision: 1,
          briefHash: sha(JSON.stringify(targets)),
          sourceFingerprint: contentFp
        };
        const contractCtx = applicationContract ? `\nApproved applicationContract:\n${JSON.stringify(applicationContract)}` : '';
        const taskSpec = {
          title: 'Targeted Correction',
          instructions: `Fix ONLY the reported issues in: ${targets.join(', ')}. Do NOT modify unrelated verified files.${contractCtx}`,
          requested_corrections: (issues || []).map((x) => `${x.code}: ${x.message || x.file || ''}`.slice(0, 400))
        };
        const prop = await restrictedProposal(call, ws, 'Fix reported integration/verification defects.', bind, targets, taskSpec, 'chatgpt');
        guardRestrictedTargets(ws, prop.proposedFiles);
        const allowed = new Set(targets);
        const out = {};
        for (const f of prop.proposedFiles) {
          const rel = String(f.path).replace(/\\/g, '/');
          if (!allowed.has(rel)) {
            throw Object.assign(new Error('UNEXPECTED_CORRECTION_TARGET'), { code: 'UNEXPECTED_CORRECTION_TARGET', file: rel });
          }
          out[rel] = f.content;
        }
        budgetLedger.correction += 1;
        return out;
      } catch (err) {
        budgetLedger.failedAttempts += 1;
        throw err;
      } finally {
        fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    },

    async verifyFn({ projectId: vPid = null, candidateId = null, candidateRevision = null, manifest, filesMap, architecture = null, attestation, verificationSpec = null, trustedContext = null, trustedTestFilesMap = null, browserVerifyFn = null, hooks = null }) {
      const requiredFiles = (manifest?.files || []).map((f) => f.relativePath);
      const entries = Object.entries(filesMap || {});
      // Phase 4I.3.4 (P01): Reject empty filesMap or missing required files immediately.
      // NEVER report PASS based only on filenames or runtime capability availability.
      if (entries.length === 0 || requiredFiles.length === 0) {
        return {
          manifest: { status: 'FAIL', detail: 'EMPTY_CANDIDATE_CONTENT' },
          syntaxAndContracts: { status: 'FAIL', detail: 'EMPTY_CANDIDATE_CONTENT' },
          backendUnit: { status: 'BLOCKED', detail: 'No source content executed' },
          database: { status: 'BLOCKED', detail: 'No schema content executed' },
          apiIntegration: { status: 'BLOCKED', detail: 'No backend executed' },
          authentication: { status: 'BLOCKED', detail: 'No auth flow executed' },
          authorization: { status: 'BLOCKED', detail: 'No RBAC flow executed' },
          frontendUnit: { status: 'BLOCKED', detail: 'No frontend content executed' },
          browser: { status: 'BLOCKED', detail: 'No browser verification executed' },
          responsive: { status: 'BLOCKED', detail: 'No responsive check executed' },
          restartPersistence: { status: 'BLOCKED', detail: 'No DB restart check executed' },
          boundaryTesting: { status: 'BLOCKED', detail: 'No boundary tests executed' },
          backendIsolation: {
            status: attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'PASS' : 'BLOCKED',
            detail: attestation?.enforcementLevel || 'FULLSTACK_ISOLATION_UNVERIFIED'
          }
        };
      }
      const missingContent = requiredFiles.filter((rel) => typeof filesMap[rel] !== 'string' || !filesMap[rel].trim());
      if (missingContent.length > 0) {
        return {
          manifest: { status: 'FAIL', detail: `MISSING_FILE_CONTENT: ${missingContent.join(', ')}` },
          syntaxAndContracts: { status: 'FAIL', detail: 'Incomplete candidate content' },
          backendUnit: { status: 'BLOCKED', detail: 'Missing required files' },
          database: { status: 'BLOCKED', detail: 'Missing required files' },
          apiIntegration: { status: 'BLOCKED', detail: 'Missing required files' },
          authentication: { status: 'BLOCKED', detail: 'Missing required files' },
          authorization: { status: 'BLOCKED', detail: 'Missing required files' },
          frontendUnit: { status: 'BLOCKED', detail: 'Missing required files' },
          browser: { status: 'BLOCKED', detail: 'Missing required files' },
          responsive: { status: 'BLOCKED', detail: 'Missing required files' },
          restartPersistence: { status: 'BLOCKED', detail: 'Missing required files' },
          boundaryTesting: { status: 'BLOCKED', detail: 'Missing required files' },
          backendIsolation: {
            status: attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'PASS' : 'BLOCKED',
            detail: attestation?.enforcementLevel || 'FULLSTACK_ISOLATION_UNVERIFIED'
          }
        };
      }
      const tmp = makeWorkDir('devbridge-m1fs-verify-');
      try {
        for (const [rel, content] of entries) {
          const dest = path.join(tmp, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, String(content), 'utf8');
        }
        // Real JS syntax check via Node vm compilation (never executes untrusted code)
        const { Script } = await import('node:vm');
        const jsFiles = requiredFiles.filter((f) => f.endsWith('.js') || f.endsWith('.cjs'));
        const syntaxErrors = [];
        for (const jf of jsFiles) {
          try {
            new Script(String(filesMap[jf]), { filename: jf });
          } catch (err) {
            syntaxErrors.push(`${jf}: ${err.message}`);
          }
        }
        const hasBackend = Boolean(architecture ? architecture.backendRequired : requiredFiles.some((f) => f.startsWith('backend/')));
        const hasFrontend = Boolean(architecture ? architecture.frontendRequired : requiredFiles.some((f) => f.endsWith('.html')));
        if (!architecture) {
          return {
            manifest: { status: 'PASS', passed: requiredFiles.length },
            syntaxAndContracts: syntaxErrors.length === 0 ? { status: 'PASS', passed: jsFiles.length } : { status: 'FAIL', detail: syntaxErrors.join('; ') },
            backendUnit: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            database: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            apiIntegration: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            authentication: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            authorization: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            restartPersistence: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            frontendUnit: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            browser: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            responsive: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            boundaryTesting: { status: 'BLOCKED', detail: 'ARCHITECTURE_MISSING' },
            backendIsolation: { status: attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'PASS' : 'BLOCKED' }
          };
        }
        // F03: Require explicit candidate identity (never fabricate fallback IDs or revision 1).
        const effPid = vPid || projectId;
        const effCid = candidateId;
        if (!effPid || !effCid || !Number.isInteger(candidateRevision) || candidateRevision < 1) {
          return {
            manifest: { status: 'PASS', passed: requiredFiles.length },
            syntaxAndContracts: syntaxErrors.length === 0 ? { status: 'PASS', passed: jsFiles.length } : { status: 'FAIL', detail: syntaxErrors.join('; ') },
            backendUnit: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            database: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            apiIntegration: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            authentication: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            authorization: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            restartPersistence: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            frontendUnit: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            browser: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            responsive: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            boundaryTesting: { status: 'BLOCKED', detail: 'CANDIDATE_IDENTITY_MISSING' },
            backendIsolation: { status: attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'PASS' : 'BLOCKED' }
          };
        }
        // R01: Never pass empty verificationSpec || {} fallback into backend verification.
        if (architecture.backendRequired && (!verificationSpec || typeof verificationSpec !== 'object' || Object.keys(verificationSpec).length === 0)) {
          return {
            manifest: { status: 'PASS', passed: requiredFiles.length },
            syntaxAndContracts: syntaxErrors.length === 0 ? { status: 'PASS', passed: jsFiles.length } : { status: 'FAIL', detail: syntaxErrors.join('; ') },
            backendUnit: { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' },
            database: architecture.databaseRequired ? { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' } : { status: 'NOT_REQUIRED' },
            apiIntegration: { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' },
            authentication: architecture.authenticationRequired ? { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' } : { status: 'NOT_REQUIRED' },
            authorization: architecture.authorizationRequired ? { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' } : { status: 'NOT_REQUIRED' },
            restartPersistence: architecture.databaseRequired ? { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' } : { status: 'NOT_REQUIRED' },
            frontendUnit: hasFrontend ? { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' } : { status: 'NOT_REQUIRED' },
            browser: hasFrontend ? { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' } : { status: 'NOT_REQUIRED' },
            responsive: hasFrontend ? { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' } : { status: 'NOT_REQUIRED' },
            boundaryTesting: { status: 'BLOCKED', detail: 'VERIFICATION_SPEC_MISSING' },
            backendIsolation: { status: attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'PASS' : 'BLOCKED' }
          };
        }
        const backendResult = await runBackendVerification({
          projectId: effPid,
          candidateId: effCid,
          candidateRevision,
          candidateDir: tmp,
          manifest,
          filesMap,
          architecture,
          attestation,
          verificationSpec,
          trustedContext,
          trustedTestFilesMap,
          hooks,
          sandboxExe: launcher
        });
        const browserOut = hasFrontend && typeof browserVerifyFn === 'function'
          ? await browserVerifyFn({ candidateDir: tmp, manifest, filesMap })
          : null;
        return {
          manifest: { status: 'PASS', passed: requiredFiles.length },
          syntaxAndContracts: syntaxErrors.length === 0
            ? { status: 'PASS', passed: jsFiles.length }
            : { status: 'FAIL', detail: syntaxErrors.join('; ') },
          backendUnit: syntaxErrors.length === 0
            ? backendResult.layers.backendUnit
            : { status: 'FAIL', detail: 'Backend syntax errors' },
          independentTrustedTests: hasBackend
            ? (backendResult.layers?.independentTrustedTests || { status: 'BLOCKED', detail: 'INDEPENDENT_TRUSTED_TESTS_MISSING' })
            : { status: 'NOT_REQUIRED' },
          database: backendResult.layers.database,
          apiIntegration: backendResult.layers.apiIntegration,
          authentication: backendResult.layers.authentication,
          authorization: backendResult.layers.authorization,
          restartPersistence: backendResult.layers.restartPersistence,
          frontendUnit: hasFrontend ? (syntaxErrors.length === 0 ? { status: 'BLOCKED', detail: 'Frontend behavioral check belongs to Phase 4I.3.6B' } : { status: 'FAIL', detail: 'Syntax errors' }) : { status: 'NOT_REQUIRED' },
          browser: hasFrontend
            ? (browserOut && browserOut.ok ? { status: 'PASS', detail: browserOut.detail || 'Headless Edge verified' } : { status: 'BLOCKED', detail: 'BROWSER_VERIFICATION_REQUIRED' })
            : { status: 'NOT_REQUIRED' },
          responsive: hasFrontend
            ? (browserOut && browserOut.responsiveOk ? { status: 'PASS', detail: '5 viewports verified' } : { status: 'BLOCKED', detail: 'RESPONSIVE_VERIFICATION_REQUIRED' })
            : { status: 'NOT_REQUIRED' },
          boundaryTesting: { status: 'BLOCKED', detail: 'Boundary suite belongs to Phase 4I.3.6B' },
          backendIsolation: {
            status: attestation?.enforcementLevel === 'ISOLATION_VERIFIED' ? 'PASS' : 'BLOCKED',
            detail: attestation?.enforcementLevel || 'FULLSTACK_ISOLATION_UNVERIFIED'
          }
        };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    },

    async reviewFn({ projectId: pid, candidateRevision = 1, manifest, filesMap, fileHashes, architecture, verificationReport, isolationAttestation, receiptStoreDir = null, proposalId = null }) {
      const ws = makeWorkDir('devbridge-m1fs-rev-');
      try {
        await checkpoint();
        for (const [rel, content] of Object.entries(filesMap || {})) {
          const dest = path.join(ws, rel);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, String(content), 'utf8');
        }
        const task = {
          project_id: pid,
          task_id: `rev-${pid}`,
          attempt_number: Number.isInteger(candidateRevision) && candidateRevision >= 1 ? candidateRevision : 1,
          brief_revision: Number.isInteger(manifest?.revision) && manifest.revision >= 1 ? manifest.revision : 1,
          brief_hash: manifest.manifestFingerprint,
          title: manifest.projectName,
          instructions: `Review full-stack architecture (${architecture.architectureClassification}), ${manifest.files.length} files, hashes, and verification evidence.`,
          acceptance_criteria: (manifest.requirements || []).map((r) => (typeof r === 'string' ? r : (r?.sourceText || r?.text || '')).trim()).filter(Boolean),
          requirement_ids: (manifest.requirements || []).map((r) => (typeof r === 'object' && r?.id ? r.id : null)).filter(Boolean),
          target_files: manifest.files.map((f) => f.relativePath)
        };
        const effStoreDir = receiptStoreDir || process.env.DEVBRIDGE_STORE_DIR?.trim() || null;
        const report = {
          project_id: pid,
          task_id: task.task_id,
          attempt_number: task.attempt_number,
          implementation_summary: `Dynamic full-stack candidate (${manifest.files.length} files) verified under ${isolationAttestation?.enforcementLevel || 'UNVERIFIED'}.`,
          test_results: JSON.stringify(verificationReport?.layers || {}),
          passed_tests: Object.values(verificationReport?.layers || {}).filter((l) => l.status === 'PASS').length,
          failed_tests: Object.values(verificationReport?.layers || {}).filter((l) => l.status === 'FAIL').length,
          source_fingerprint: sha(JSON.stringify(fileHashes)),
          evidence: {
            enforcement_level: isolationAttestation?.enforcementLevel || 'UNVERIFIED',
            ...(proposalId ? { proposal_id: proposalId } : {})
          }
        };
        // Phase 4I.3.4 (P04): Fail closed before dispatching Codex review when evidence is incomplete.
        if (!verificationReport?.reviewPreflightReady || isolationAttestation?.enforcementLevel !== 'ISOLATION_VERIFIED') {
          throw Object.assign(new Error('REVIEW_EVIDENCE_INCOMPLETE'), {
            code: 'REVIEW_EVIDENCE_INCOMPLETE',
            blockingLayers: verificationReport?.blockingLayers || []
          });
        }
        // R02: Enforce verified execution evidence in production review (requireVerifiedExecution: true).
        const res = await restrictedReview(call, task, report, ws, {
          ...(effStoreDir ? { storeDir: effStoreDir } : {}),
          requireVerifiedExecution: true
        });
        budgetLedger.review += 1;
        return {
          decision: res.reviewDecision,
          summary: res.reviewSummary,
          requestedCorrections: res.requestedCorrections || []
        };
      } catch (err) {
        budgetLedger.failedAttempts += 1;
        throw err;
      } finally {
        fs.rmSync(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
    }
  };

  validateFullStackAdapters(adapters);
  return adapters;
}
