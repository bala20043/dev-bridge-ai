/**
 * Phase 3D — Smart Task-Scoped Context Manager & Project Memory Index.
 *
 * Keeps generation and review prompts bounded for 6 GB RAM laptops without
 * silently dropping mandatory requirements or necessary direct dependencies.
 */
import crypto from 'node:crypto';
import { DYNAMIC_RESOURCE_LIMITS } from './dynamic-project-manifest.mjs';
import { extractInterfaceContracts } from './dynamic-task-graph.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

export function buildTaskContext({
  manifest,
  targetFile,
  completedFiles = {},
  contracts = null,
  correctionFeedback = null,
  maxPromptBytes = DYNAMIC_RESOURCE_LIMITS.maxPromptBytes
}) {
  const fileSpec = (manifest.files || []).find((f) => f.relativePath === targetFile);
  if (!fileSpec) {
    return { ok: false, code: 'TARGET_NOT_IN_MANIFEST', reason: `Target not found in manifest: ${targetFile}` };
  }
  const activeContracts = contracts || extractInterfaceContracts(completedFiles);
  const directDeps = {};
  for (const dep of fileSpec.dependencies || []) {
    if (typeof completedFiles[dep] === 'string') {
      directDeps[dep] = completedFiles[dep];
    }
  }

  const rawProjectBytes = Object.values(completedFiles).reduce((n, v) => n + Buffer.byteLength(String(v || ''), 'utf8'), 0);
  const payload = {
    projectName: manifest.projectName,
    projectKind: manifest.projectKind,
    targetFile: fileSpec.relativePath,
    purpose: fileSpec.purpose,
    requirementIds: fileSpec.requirementIds || ['REQ-1'],
    requirements: (manifest.requirements || []).filter((r) =>
      !r?.id || !fileSpec.requirementIds?.length || fileSpec.requirementIds.includes(r.id)
    ),
    directDependencies: directDeps,
    dependencyContracts: {
      html: Object.fromEntries(Object.entries(activeContracts.html || {}).filter(([k]) => (fileSpec.dependencies || []).includes(k))),
      js: Object.fromEntries(Object.entries(activeContracts.js || {}).filter(([k]) => (fileSpec.dependencies || []).includes(k))),
      css: Object.fromEntries(Object.entries(activeContracts.css || {}).filter(([k]) => (fileSpec.dependencies || []).includes(k)))
    },
    ...(correctionFeedback ? { correctionFeedback } : {})
  };

  const serialized = JSON.stringify(payload);
  const contextBytes = Buffer.byteLength(serialized, 'utf8');
  if (contextBytes > maxPromptBytes) {
    return {
      ok: false,
      code: 'CONTEXT_BUDGET_EXCEEDED',
      reason: `Task context for ${targetFile} is ${contextBytes} bytes, exceeding limit ${maxPromptBytes}.`,
      contextBytes,
      maxPromptBytes
    };
  }

  return {
    ok: true,
    targetFile,
    payload,
    serialized,
    rawProjectBytes,
    contextBytes,
    reductionBytes: Math.max(0, rawProjectBytes - contextBytes),
    directDependencyCount: Object.keys(directDeps).length
  };
}

export function buildProjectMemoryIndex({ manifest, completedFiles = {}, verificationSummary = null, candidateRevision = 0 }) {
  const contracts = extractInterfaceContracts(completedFiles);
  const fileHashes = {};
  for (const [rel, content] of Object.entries(completedFiles)) {
    fileHashes[rel] = sha(String(content));
  }
  return {
    projectId: manifest.projectId,
    manifestVersion: manifest.manifestVersion,
    manifestFingerprint: manifest.manifestFingerprint,
    candidateRevision,
    totalFiles: (manifest.files || []).length,
    completedFileCount: Object.keys(completedFiles).length,
    fileHashes,
    contracts,
    verificationSummary,
    updatedAt: new Date().toISOString()
  };
}

export function planReviewBatches({ manifest, files = {}, maxReviewBytes = DYNAMIC_RESOURCE_LIMITS.maxPromptBytes, availableReviewBudget = 1 }) {
  const entries = Object.entries(files).map(([rel, content]) => ({
    path: rel,
    bytes: Buffer.byteLength(String(content || ''), 'utf8')
  }));
  const totalBytes = entries.reduce((s, e) => s + e.bytes, 0);
  if (totalBytes <= maxReviewBytes) {
    return {
      ok: true,
      mode: 'single',
      batchCount: 1,
      totalBytes,
      batches: [entries.map((e) => e.path)]
    };
  }
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const e of entries) {
    if (cur.length > 0 && curBytes + e.bytes > maxReviewBytes) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(e.path);
    curBytes += e.bytes;
  }
  if (cur.length > 0) batches.push(cur);

  if (batches.length > availableReviewBudget) {
    return {
      ok: false,
      code: 'REVIEW_SCOPE_EXCEEDS_BUDGET',
      mode: 'batched',
      batchCount: batches.length,
      availableReviewBudget,
      totalBytes,
      batches
    };
  }
  return {
    ok: true,
    mode: 'batched',
    batchCount: batches.length,
    totalBytes,
    batches
  };
}
