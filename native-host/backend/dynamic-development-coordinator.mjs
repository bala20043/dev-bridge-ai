/**
 * Phase 3C & 3E — Shared Dynamic Multi-File Development Coordinator.
 *
 * Provides:
 * - Stage A (single-file), Stage B (partial integration), Stage C (complete integration) verification.
 * - Targeted dependency-aware correction scoping (preserves unrelated verified files).
 * - Atomic checkpoint persistence & hash-verified resume without regenerating completed files.
 * - Atomic multi-file delivery supporting nested directories & Delivery.json (manifestVersion: 2).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DYNAMIC_RESOURCE_LIMITS,
  validateDynamicRelativePath
} from './dynamic-project-manifest.mjs';
import { extractInterfaceContracts } from './dynamic-task-graph.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

export const DYNAMIC_LIFECYCLE_STAGES = Object.freeze([
  'REQUIREMENTS_VALIDATED',
  'PROJECT_PLANNING',
  'MANIFEST_VALIDATION',
  'CONTRACT_VALIDATION',
  'BUDGET_PREFLIGHT',
  'TASK_GRAPH_READY',
  'FILE_GENERATION',
  'FILE_VALIDATION',
  'CHECKPOINT_SAVED',
  'CROSS_FILE_VERIFICATION',
  'SANDBOX_TESTING',
  'BROWSER_VERIFICATION',
  'AUTOMATIC_CORRECTION',
  'EVIDENCE_VERIFICATION',
  'INDEPENDENT_REVIEW',
  'FINAL_DELIVERY'
]);

/** Conservative low-memory guard for 6 GB RAM laptops. Never auto-loops or kills user processes. */
export function checkMemoryAvailability({ minFreeBytes = 256 * 1024 * 1024 } = {}) {
  const freeBytes = os.freemem();
  const totalBytes = os.totalmem();
  const ok = freeBytes >= minFreeBytes;
  return {
    ok,
    status: ok ? 'MEMORY_OK' : 'RESOURCE_WAITING_FOR_MEMORY',
    freeMB: Math.round(freeBytes / (1024 * 1024)),
    totalMB: Math.round(totalBytes / (1024 * 1024)),
    thresholdMB: Math.round(minFreeBytes / (1024 * 1024))
  };
}

/** Stage A — Validates one generated file before adding it to candidate state. */
export function validateSingleFile(manifest, relativePath, content) {
  const pathCheck = validateDynamicRelativePath(relativePath, manifest.projectKind, { allowFullStack: Boolean(manifest.allowFullStack) });
  if (!pathCheck.ok) return { ok: false, stage: 'FILE_VALIDATION', code: pathCheck.code, reason: pathCheck.reason };
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, stage: 'FILE_VALIDATION', code: 'EMPTY_FILE', reason: `Empty content for ${relativePath}` };
  }
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > DYNAMIC_RESOURCE_LIMITS.maxSingleFileBytes) {
    return {
      ok: false,
      stage: 'FILE_VALIDATION',
      code: 'FILE_TOO_LARGE',
      reason: `${relativePath} is ${bytes} bytes (max ${DYNAMIC_RESOURCE_LIMITS.maxSingleFileBytes}).`
    };
  }
  if (pathCheck.ext === '.json') {
    try { JSON.parse(content); } catch {
      return { ok: false, stage: 'FILE_VALIDATION', code: 'INVALID_JSON', reason: `Invalid JSON in ${relativePath}` };
    }
  }
  return { ok: true, stage: 'FILE_VALIDATION', path: pathCheck.path, bytes, hash: sha(content) };
}

function checkLocalRefs(manifest, filesMap, { strictAllRequired }) {
  const manifestPaths = new Set((manifest.files || []).map((f) => f.relativePath));
  const presentPaths = new Set(Object.keys(filesMap));
  const issues = [];
  const pendingPlanned = [];
  const contracts = extractInterfaceContracts(filesMap);

  const resolveRel = (fromFile, ref) => {
    if (!ref || /^(?:https?:|data:|mailto:|tel:|#|javascript:)/i.test(ref)) return null;
    const clean = ref.split('#')[0].split('?')[0];
    if (!clean) return null;
    const fromDir = path.posix.dirname(fromFile);
    return path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, clean));
  };

  for (const [rel, htmlInfo] of Object.entries(contracts.html)) {
    const refs = [...htmlInfo.links, ...htmlInfo.scripts, ...htmlInfo.navs];
    for (const r of refs) {
      const target = resolveRel(rel, r);
      if (!target) continue;
      if (!presentPaths.has(target)) {
        if (manifestPaths.has(target) && !strictAllRequired) {
          pendingPlanned.push({ from: rel, target, status: 'PLANNED_PENDING' });
        } else {
          issues.push({ code: 'BROKEN_LOCAL_REFERENCE', file: rel, target, message: `Missing local reference "${r}" -> "${target}"` });
        }
      }
    }
    const idCounts = new Map();
    for (const m of String(filesMap[rel] || '').matchAll(/\bid=["']([^"']+)["']/gi)) {
      idCounts.set(m[1], (idCounts.get(m[1]) || 0) + 1);
    }
    for (const [id, count] of idCounts.entries()) {
      if (count > 1) issues.push({ code: 'DUPLICATE_ELEMENT_ID', file: rel, id, message: `Duplicate HTML id="${id}" (${count}x)` });
    }
  }

  for (const [rel, jsInfo] of Object.entries(contracts.js)) {
    for (const req of jsInfo.requires) {
      if (!req.startsWith('.')) continue;
      let target = resolveRel(rel, req);
      if (!target) continue;
      if (!presentPaths.has(target) && presentPaths.has(`${target}.js`)) target = `${target}.js`;
      if (!presentPaths.has(target) && presentPaths.has(`${target}.cjs`)) target = `${target}.cjs`;
      if (!presentPaths.has(target)) {
        const plannedMatch = manifestPaths.has(target) || manifestPaths.has(`${target}.js`) || manifestPaths.has(`${target}.cjs`);
        if (plannedMatch && !strictAllRequired) {
          pendingPlanned.push({ from: rel, target, status: 'PLANNED_PENDING' });
        } else {
          issues.push({ code: 'BROKEN_MODULE_REQUIRE', file: rel, target, message: `Missing relative require("${req}")` });
        }
      }
    }
  }

  if (strictAllRequired) {
    for (const f of manifest.files || []) {
      if (f.required !== false && !presentPaths.has(f.relativePath)) {
        issues.push({ code: 'MISSING_REQUIRED_FILE', file: f.relativePath, message: `Required file missing: ${f.relativePath}` });
      }
    }
  }

  return { ok: issues.length === 0, issues, pendingPlanned, contracts };
}

/** Stage B — Partial integration check (planned future files reported as PLANNED_PENDING). */
export function validatePartialIntegration(manifest, filesMap) {
  return { stage: 'PARTIAL_INTEGRATION', ...checkLocalRefs(manifest, filesMap, { strictAllRequired: false }) };
}

/** Stage C — Complete integration check (every required file & ref must exist). */
export function validateCompleteIntegration(manifest, filesMap) {
  return { stage: 'COMPLETE_INTEGRATION', ...checkLocalRefs(manifest, filesMap, { strictAllRequired: true }) };
}

/**
 * Identifies minimal correction scope (failing file + direct dependents),
 * preserving all unrelated verified files.
 */
export function identifyCorrectionScope(manifest, failingFiles = []) {
  const failSet = new Set(failingFiles.map((f) => String(f).replace(/\\/g, '/')));
  const impacted = new Set(failSet);
  for (const f of manifest.files || []) {
    if ((f.dependencies || []).some((d) => failSet.has(d))) {
      impacted.add(f.relativePath);
    }
  }
  const preserved = (manifest.files || [])
    .map((f) => f.relativePath)
    .filter((p) => !impacted.has(p));
  return {
    failingFiles: [...failSet].sort(),
    correctionTargets: [...impacted].sort(),
    preservedFiles: preserved.sort()
  };
}

/** Atomic checkpoint write (temp + rename). */
export function saveDynamicCheckpoint(checkpointPath, state) {
  fs.mkdirSync(path.dirname(checkpointPath), { recursive: true });
  const payload = {
    ...state,
    updatedAt: new Date().toISOString()
  };
  const tmp = `${checkpointPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, checkpointPath);
  return payload;
}

/** Loads checkpoint and verifies SHA-256 hashes of completed files for idempotent resume. */
export function loadDynamicCheckpoint(checkpointPath) {
  if (!fs.existsSync(checkpointPath)) {
    return { ok: false, code: 'CHECKPOINT_NOT_FOUND', checkpoint: null };
  }
  const cp = JSON.parse(fs.readFileSync(checkpointPath, 'utf8'));
  const verifiedFiles = {};
  const invalidatedFiles = [];
  const hashes = cp.fileHashes || {};
  for (const [rel, content] of Object.entries(cp.completedFiles || {})) {
    const actualHash = sha(String(content));
    if (hashes[rel] && hashes[rel].toLowerCase() !== actualHash.toLowerCase()) {
      invalidatedFiles.push(rel);
    } else {
      verifiedFiles[rel] = content;
    }
  }
  return {
    ok: true,
    checkpoint: cp,
    verifiedFiles,
    invalidatedFiles,
    remainingFiles: (cp.manifest?.files || [])
      .map((f) => f.relativePath)
      .filter((p) => !(p in verifiedFiles))
  };
}

/** Atomic multi-file delivery supporting nested directories and Delivery.json (manifestVersion: 2). */
export function deliverDynamicProject({
  deliveryRoot,
  manifest,
  filesMap,
  reviewDecision,
  reviewSummary = '',
  testSummary = {},
  browserSummary = null,
  boundarySummary = null,
  requestUsage = {},
  tokenUsage = 'Unknown',
  correctionHistory = []
}) {
  if (reviewDecision !== 'ACCEPTED') {
    return { ok: false, code: 'DELIVERY_NOT_ACCEPTED', reason: `Review decision is ${reviewDecision}.` };
  }
  const integration = validateCompleteIntegration(manifest, filesMap);
  if (!integration.ok) {
    return { ok: false, code: 'INTEGRATION_INCOMPLETE', issues: integration.issues };
  }
  const totalBytes = Object.values(filesMap).reduce((n, v) => n + Buffer.byteLength(String(v), 'utf8'), 0);
  if (totalBytes > DYNAMIC_RESOURCE_LIMITS.maxTotalProjectBytes) {
    return { ok: false, code: 'PROJECT_TOO_LARGE', reason: `Total project size ${totalBytes} exceeds ${DYNAMIC_RESOURCE_LIMITS.maxTotalProjectBytes}.` };
  }

  const slug = String(manifest.projectName || 'Dynamic-Project').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40);
  const outDir = path.join(deliveryRoot, `Project-Dynamic-${slug}-${String(manifest.projectId).slice(0, 12)}`);
  const stageDir = fs.mkdtempSync(path.join(deliveryRoot, 'building-dyn-'));
  try {
    const hashes = {};
    for (const f of manifest.files) {
      const rel = f.relativePath;
      const content = String(filesMap[rel]);
      const dest = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf8');
      hashes[rel] = sha(fs.readFileSync(dest));
    }
    const receipt = {
      projectId: manifest.projectId,
      runId: manifest.runId,
      name: manifest.projectName,
      kind: manifest.projectKind,
      executionMode: manifest.executionMode,
      ...(manifest.subMode ? { subMode: manifest.subMode } : {}),
      developmentStrategy: 'dynamic',
      manifestVersion: manifest.manifestVersion,
      manifestFingerprint: manifest.manifestFingerprint,
      entryPoints: manifest.entryPoints,
      folders: manifest.folders,
      files: manifest.files.map((f) => f.relativePath),
      hashes,
      totalBytes,
      review: reviewDecision,
      summary: reviewSummary,
      testsPassed: Number(testSummary.passed ?? 0),
      testsFailed: Number(testSummary.failed ?? 0),
      enforcement: testSummary.enforcement || 'OS_SANDBOX_ENFORCED',
      ...(browserSummary ? { browserVerification: browserSummary } : {}),
      ...(boundarySummary ? { boundaryVerification: boundarySummary } : {}),
      requestUsage,
      tokenUsage,
      correctionHistory,
      outputDir: outDir,
      completedAt: new Date().toISOString(),
      status: 'COMPLETED'
    };
    fs.writeFileSync(path.join(stageDir, 'Delivery.json'), JSON.stringify(receipt, null, 2), 'utf8');
    if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(stageDir, outDir);
    return { ok: true, outputDir: outDir, hashes, totalBytes, fileCount: manifest.files.length, receipt };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}
