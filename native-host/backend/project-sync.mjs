/**
 * Read-only, sanitized backend history synchronization for Mode 2 (Assisted Hybrid)
 * and Mode 3 (Automatic Gateway).
 *
 * - ZERO AI generation requests, ZERO Gateway calls, ZERO hosted billing.
 * - Strictly confined to approved DevBridge project roots (rejects traversal/symlinks).
 * - Verifies Delivery.json identity AND SHA-256 hashes of every delivered file before
 *   ever reporting COMPLETED (deliveryVerified: true).
 * - Never modifies existing checkpoints, delivery receipts, or application files.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MODE2_ASSISTED_STORE_DIR } from './hybrid-workflow.mjs';

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{3,128}$/;
const sha256File = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

function isInsideRoot(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeReadJson(filePath) {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Verifies a Delivery.json receipt and every listed file hash against disk.
 */
export function verifyDeliveryReceipt(deliveryRoot, outputDir, expectedProjectId) {
  if (!outputDir || typeof outputDir !== 'string') {
    return { verified: false, reason: 'MISSING_OUTPUT_DIR', receipt: null };
  }
  const absDir = path.resolve(outputDir);
  if (!isInsideRoot(deliveryRoot, absDir) || !fs.existsSync(absDir)) {
    return { verified: false, reason: 'OUTPUT_DIR_INVALID', receipt: null };
  }
  try {
    const st = fs.lstatSync(absDir);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return { verified: false, reason: 'OUTPUT_DIR_UNSAFE', receipt: null };
    }
  } catch {
    return { verified: false, reason: 'OUTPUT_DIR_UNREADABLE', receipt: null };
  }

  const receiptPath = path.join(absDir, 'Delivery.json');
  const receipt = safeReadJson(receiptPath);
  if (!receipt || typeof receipt !== 'object') {
    return { verified: false, reason: 'DELIVERY_JSON_MISSING', receipt: null };
  }
  // Verify Delivery.json identity matches when expectedProjectId is provided and receipt carries projectId
  if (expectedProjectId && receipt.projectId && receipt.projectId !== expectedProjectId) {
    return { verified: false, reason: 'DELIVERY_PROJECT_ID_MISMATCH', receipt: null };
  }
  if (receipt.review !== 'ACCEPTED') {
    return { verified: false, reason: 'DELIVERY_NOT_ACCEPTED', receipt };
  }
  const hashes = receipt.hashes && typeof receipt.hashes === 'object' ? receipt.hashes : null;
  if (!hashes || Object.keys(hashes).length === 0) {
    return { verified: false, reason: 'DELIVERY_HASHES_MISSING', receipt };
  }

  for (const [relFile, expectedHash] of Object.entries(hashes)) {
    if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
      return { verified: false, reason: 'DELIVERY_HASH_INVALID', receipt };
    }
    const normRel = String(relFile).replace(/\\/g, '/');
    if (normRel.startsWith('/') || normRel.split('/').includes('..') || normRel.includes(':')) {
      return { verified: false, reason: 'DELIVERY_FILE_PATH_UNSAFE', receipt };
    }
    const absFile = path.join(absDir, normRel);
    if (!isInsideRoot(absDir, absFile) || !fs.existsSync(absFile)) {
      return { verified: false, reason: `DELIVERY_FILE_MISSING:${normRel}`, receipt };
    }
    try {
      const fStat = fs.lstatSync(absFile);
      if (!fStat.isFile() || fStat.isSymbolicLink()) {
        return { verified: false, reason: `DELIVERY_FILE_UNSAFE:${normRel}`, receipt };
      }
      const actualHash = sha256File(absFile);
      if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
        return { verified: false, reason: `DELIVERY_HASH_MISMATCH:${normRel}`, receipt };
      }
    } catch {
      return { verified: false, reason: `DELIVERY_FILE_READ_ERROR:${normRel}`, receipt };
    }
  }

  return { verified: true, reason: null, receiptPath, receipt };
}

function loadTasksMap(storeDir) {
  const tasksFile = path.join(storeDir, 'comm', 'tasks.json');
  const data = safeReadJson(tasksFile);
  const byProject = new Map();
  if (data && Array.isArray(data.tasks)) {
    for (const t of data.tasks) {
      if (!t || !t.project_id) continue;
      const list = byProject.get(t.project_id) || [];
      list.push({
        taskId: t.task_id,
        title: t.title,
        status: t.status,
        targetFiles: Array.isArray(t.target_files) ? t.target_files : [],
        updatedAt: t.updated_at || t.created_at || null
      });
      byProject.set(t.project_id, list);
    }
  }
  return byProject;
}

function sanitizeRecord(deliveryRoot, cp, tasksByProject) {
  const id = String(cp.projectId || '').trim();
  if (!SAFE_ID_RE.test(id)) return null;
  const mode = cp.executionMode === 'hybrid' ? 'hybrid' : 'gateway';
  const subMode = mode === 'hybrid' ? (cp.subMode === 'assisted' ? 'assisted' : 'automatic') : null;
  const rawStatus = String(cp.status || 'UNKNOWN');

  let deliveryVerified = false;
  let deliveryReason = null;
  let deliveryReceipt = null;
  if (cp.outputDir) {
    const check = verifyDeliveryReceipt(deliveryRoot, cp.outputDir, id);
    deliveryVerified = check.verified;
    deliveryReason = check.reason;
    deliveryReceipt = check.receipt;
  }

  // NEVER report COMPLETED unless verified Delivery.json + matching hashes exist on disk.
  let effectiveStatus = rawStatus;
  if (rawStatus === 'COMPLETED' && !deliveryVerified) {
    effectiveStatus = 'DELIVERY_VERIFICATION_FAILED';
  }

  const latestReview = Array.isArray(cp.reviewHistory) && cp.reviewHistory.length
    ? cp.reviewHistory[cp.reviewHistory.length - 1]
    : null;
  const projectTasks = mode === 'hybrid' ? (tasksByProject.get(id) || []) : [];

  return {
    id,
    projectId: id,
    name: String(cp.name || id).trim(),
    executionMode: mode,
    ...(subMode ? { subMode } : {}),
    automationLevel: cp.automationLevel ?? (mode === 'hybrid' ? (subMode === 'assisted' ? 3 : 0) : 4),
    kind: cp.kind === 'web' ? 'web' : 'node',
    status: effectiveStatus,
    rawStatus,
    phase: cp.phase || (effectiveStatus === 'WAITING_FOR_ANTIGRAVITY' ? 'waiting_for_antigravity' : effectiveStatus === 'COMPLETED' ? 'delivery' : 'unknown'),
    command: cp.command || (subMode === 'assisted' ? '/devbridge-run' : null),
    taskId: cp.taskId || (projectTasks[0] ? projectTasks[0].taskId : null),
    planId: cp.planId || null,
    tasks: projectTasks,
    files: Array.isArray(cp.targets)
      ? cp.targets
      : Array.isArray(cp.manifest)
        ? cp.manifest.map((m) => m.path)
        : Array.isArray(deliveryReceipt?.files)
          ? deliveryReceipt.files
          : [],
    codexRequestsUsed: Number(cp.codexUsed ?? deliveryReceipt?.codexRequestsUsed ?? 0),
    codexBudget: Number(cp.codexLimit ?? 3),
    gatewayAttemptsUsed: Number(cp.gatewayAttemptsUsed ?? deliveryReceipt?.gatewayUpstreamAttempts ?? 0),
    gatewayBudget: Number(cp.gatewayLimit ?? 10),
    antigravityTasksUsed: Number(cp.antigravityUsed ?? deliveryReceipt?.antigravityTasksUsed ?? 0),
    antigravityBudget: Number(cp.antigravityLimit ?? 6),
    testsPassed: Number(cp.lastTestStats?.passed ?? deliveryReceipt?.testsPassed ?? 0),
    testsFailed: Number(cp.lastTestStats?.failed ?? deliveryReceipt?.testsFailed ?? 0),
    reviewDecision: latestReview?.decision || cp.reviewDecision || deliveryReceipt?.review || null,
    reviewSummary: latestReview?.summary || cp.reviewSummary || deliveryReceipt?.summary || null,
    outputFolder: deliveryVerified ? cp.outputDir : (cp.outputDir || null),
    deliveryVerified,
    deliveryReason,
    deliveryReceipt: deliveryVerified && deliveryReceipt
      ? {
          reviewDecision: deliveryReceipt.review,
          enforcement: deliveryReceipt.enforcement,
          testsPassed: deliveryReceipt.testsPassed,
          testsFailed: deliveryReceipt.testsFailed,
          hashes: deliveryReceipt.hashes,
          completedAt: deliveryReceipt.completedAt
        }
      : null,
    lastFailureCode: cp.lastFailureCode || null,
    hostedCreditsSpent: 0,
    createdAt: cp.createdAt || cp.updatedAt || null,
    updatedAt: cp.updatedAt || cp.createdAt || null
  };
}

/**
 * Lists sanitized Mode 2 (hybrid) and Mode 3 (gateway) project snapshots directly
 * from authoritative checkpoints under <deliveryRoot>/.mode3-checkpoints.
 */
export function listVerifiedBackendProjects(deliveryRoot, { modeFilter = null, assistedStoreDir = MODE2_ASSISTED_STORE_DIR } = {}) {
  const cpRoot = path.join(deliveryRoot, '.mode3-checkpoints');
  const tasksByProject = loadTasksMap(assistedStoreDir);
  const items = [];
  if (!fs.existsSync(cpRoot)) {
    return { ok: true, items, syncedAt: new Date().toISOString() };
  }
  const entries = fs.readdirSync(cpRoot, { withFileTypes: true });
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.includes('.backup-')) continue;
    if (!SAFE_ID_RE.test(ent.name)) continue;
    const cpPath = path.join(cpRoot, ent.name, 'checkpoint.json');
    const cp = safeReadJson(cpPath);
    if (!cp || typeof cp !== 'object') continue;
    const rec = sanitizeRecord(deliveryRoot, cp, tasksByProject);
    if (!rec) continue;
    if (modeFilter && rec.executionMode !== modeFilter) continue;
    items.push(rec);
  }
  items.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return { ok: true, items, syncedAt: new Date().toISOString() };
}

export function getVerifiedBackendProject(deliveryRoot, projectId, { modeFilter = null, assistedStoreDir = MODE2_ASSISTED_STORE_DIR } = {}) {
  const id = String(projectId || '').trim();
  if (!SAFE_ID_RE.test(id)) {
    return { ok: false, code: 'INVALID_PROJECT_ID', project: null };
  }
  const res = listVerifiedBackendProjects(deliveryRoot, { modeFilter, assistedStoreDir });
  const match = res.items.find((p) => p.projectId === id);
  if (!match) {
    return { ok: false, code: 'PROJECT_NOT_FOUND', project: null };
  }
  return { ok: true, project: match, syncedAt: res.syncedAt };
}

function buildLegacyDeliveryRecord(deliveryRoot, dirName) {
  const absDir = path.join(deliveryRoot, dirName);
  const receiptPath = path.join(absDir, 'Delivery.json');
  const receipt = safeReadJson(receiptPath);
  if (!receipt || typeof receipt !== 'object') return null;

  const hasExplicitId = typeof receipt.projectId === 'string' && SAFE_ID_RE.test(receipt.projectId.trim());
  const projectId = hasExplicitId ? receipt.projectId.trim() : `legacy-dir-${dirName}`;
  const rawMode = receipt.executionMode === 'hybrid'
    ? 'hybrid'
    : receipt.executionMode === 'gateway' || /^Project-Mode3-/i.test(dirName)
      ? 'gateway'
      : 'codex';
  const check = verifyDeliveryReceipt(deliveryRoot, absDir, hasExplicitId ? projectId : null);
  const deliveryVerified = check.verified;
  const accepted = receipt.review === 'ACCEPTED';
  const status = deliveryVerified && accepted
    ? 'COMPLETED'
    : check.reason === 'DELIVERY_HASHES_MISSING' || check.reason === 'DELIVERY_JSON_MISSING'
      ? 'VERIFICATION_UNAVAILABLE'
      : 'DELIVERY_VERIFICATION_FAILED';
  const deliveryStatus = !hasExplicitId && deliveryVerified
    ? 'LEGACY_DELIVERY'
    : deliveryVerified
      ? 'VERIFIED'
      : status;

  const stat = (() => {
    try { return fs.statSync(receiptPath); } catch { return null; }
  })();
  const updatedAt = receipt.completedAt || receipt.createdAt || (stat ? stat.mtime.toISOString() : null);

  return {
    id: projectId,
    projectId,
    runId: receipt.proposal || null,
    name: String(receipt.name || dirName).trim(),
    projectName: String(receipt.name || dirName).trim(),
    executionMode: rawMode,
    subMode: rawMode === 'hybrid' ? (receipt.subMode === 'assisted' ? 'assisted' : 'automatic') : null,
    projectType: receipt.kind === 'web' ? 'web' : 'node',
    kind: receipt.kind === 'web' ? 'web' : 'node',
    status,
    projectStatus: status,
    deliveryStatus,
    currentStage: status === 'COMPLETED' ? 'delivery' : 'verification',
    phase: status === 'COMPLETED' ? 'delivery' : 'verification',
    createdAt: receipt.startedAt || receipt.createdAt || updatedAt,
    updatedAt,
    completedAt: status === 'COMPLETED' ? (receipt.completedAt || updatedAt) : null,
    projectDirectory: absDir,
    outputDirectory: absDir,
    outputFolder: absDir,
    entryFile: receipt.kind === 'web' ? 'index.html' : 'src/app.js',
    files: Array.isArray(receipt.files) ? receipt.files : Object.keys(receipt.hashes || {}),
    codexRequestsUsed: Number(receipt.codexRequestsUsed ?? receipt.requests ?? 0),
    codexBudget: Number(receipt.codexBudget ?? 6),
    gatewayAttemptsUsed: Number(receipt.gatewayUpstreamAttempts ?? 0),
    gatewayBudget: Number(receipt.gatewayBudget ?? 10),
    antigravityTasksUsed: Number(receipt.antigravityTasksUsed ?? 0),
    antigravityBudget: Number(receipt.antigravityBudget ?? 6),
    testsPassed: Number(receipt.testsPassed ?? 0),
    testsFailed: Number(receipt.testsFailed ?? 0),
    reviewDecision: receipt.review || null,
    reviewSummary: receipt.summary || null,
    tokenUsage: receipt.tokenUsage ?? 'Unknown',
    deliveryVerified,
    deliveryReason: check.reason,
    isLegacyAdapter: !hasExplicitId,
    recoveryAvailable: false,
    lastError: check.reason,
    hostedCreditsSpent: 0,
    schemaVersion: 2
  };
}

/**
 * Unified read-only project list spanning Mode 1 (codex), Mode 2 (hybrid), and Mode 3 (gateway).
 * Deduplicates by canonical outputDirectory and projectId. Supports bounded pagination for the
 * 32,000-byte native messaging frame limit.
 */
export function listUnifiedProjects(
  deliveryRoot,
  { modeFilter = null, page = 1, pageSize = 20, assistedStoreDir = MODE2_ASSISTED_STORE_DIR } = {}
) {
  const safePage = Math.max(1, Number.isInteger(Number(page)) ? Number(page) : 1);
  const safePageSize = Math.max(1, Math.min(50, Number.isInteger(Number(pageSize)) ? Number(pageSize) : 20));
  const checkpointed = listVerifiedBackendProjects(deliveryRoot, { assistedStoreDir }).items;
  const seenIds = new Set(checkpointed.map((i) => i.projectId));
  const seenDirs = new Set(
    checkpointed.filter((i) => i.outputFolder).map((i) => path.resolve(i.outputFolder).toLowerCase())
  );

  const normalizedCheckpointed = checkpointed.map((item) => ({
    ...item,
    projectName: item.name,
    projectType: item.kind,
    projectStatus: item.status,
    currentStage: item.phase,
    deliveryStatus: item.deliveryVerified ? 'VERIFIED' : (item.status === 'COMPLETED' ? 'DELIVERY_VERIFICATION_FAILED' : 'PENDING'),
    projectDirectory: item.outputFolder || null,
    outputDirectory: item.outputFolder || null,
    entryFile: item.kind === 'web' ? 'index.html' : 'src/app.js',
    isLegacyAdapter: false,
    recoveryAvailable: ['PAUSED', 'STOPPED', 'FAILED', 'CHANGES_REQUIRED', 'WAITING_FOR_ANTIGRAVITY', 'RECOVERY_AVAILABLE'].includes(item.status),
    lastError: item.lastFailureCode || item.deliveryReason || null,
    schemaVersion: 2
  }));

  const legacyItems = [];
  if (fs.existsSync(deliveryRoot)) {
    for (const ent of fs.readdirSync(deliveryRoot, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith('Project-')) continue;
      if (ent.name.includes('.backup-')) continue;
      const absDir = path.resolve(path.join(deliveryRoot, ent.name));
      if (seenDirs.has(absDir.toLowerCase())) continue;
      const rec = buildLegacyDeliveryRecord(deliveryRoot, ent.name);
      if (!rec) continue;
      if (seenIds.has(rec.projectId)) continue;
      seenIds.add(rec.projectId);
      seenDirs.add(absDir.toLowerCase());
      legacyItems.push(rec);
    }
  }

  let all = [...normalizedCheckpointed, ...legacyItems];
  if (modeFilter && ['codex', 'hybrid', 'gateway'].includes(modeFilter)) {
    all = all.filter((p) => p.executionMode === modeFilter);
  }
  all.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));

  const total = all.length;
  const start = (safePage - 1) * safePageSize;
  const items = all.slice(start, start + safePageSize);
  const hasMore = start + items.length < total;

  return {
    ok: true,
    items,
    total,
    page: safePage,
    pageSize: safePageSize,
    hasMore,
    syncedAt: new Date().toISOString()
  };
}

export function getUnifiedProject(deliveryRoot, projectId, { modeFilter = null, assistedStoreDir = MODE2_ASSISTED_STORE_DIR } = {}) {
  const id = String(projectId || '').trim();
  if (!SAFE_ID_RE.test(id)) {
    return { ok: false, code: 'INVALID_PROJECT_ID', project: null };
  }
  const all = listUnifiedProjects(deliveryRoot, { modeFilter, page: 1, pageSize: 50, assistedStoreDir });
  const match = all.items.find((p) => p.projectId === id);
  if (!match) {
    return { ok: false, code: 'PROJECT_NOT_FOUND', project: null };
  }
  return { ok: true, project: match, syncedAt: all.syncedAt };
}

export function getUnifiedDelivery(deliveryRoot, projectId, { assistedStoreDir = MODE2_ASSISTED_STORE_DIR } = {}) {
  const found = getUnifiedProject(deliveryRoot, projectId, { assistedStoreDir });
  if (!found.ok) return { ok: false, code: found.code, delivery: null };
  const dir = found.project.outputDirectory;
  if (!dir) return { ok: false, code: 'NO_DELIVERY_FOLDER', delivery: null };
  const check = verifyDeliveryReceipt(deliveryRoot, dir, found.project.isLegacyAdapter ? null : found.project.projectId);
  return {
    ok: true,
    projectId: found.project.projectId,
    deliveryVerified: check.verified,
    reason: check.reason,
    delivery: check.receipt
      ? {
          name: check.receipt.name,
          kind: check.receipt.kind,
          review: check.receipt.review,
          summary: check.receipt.summary,
          enforcement: check.receipt.enforcement,
          testsPassed: check.receipt.testsPassed,
          testsFailed: check.receipt.testsFailed,
          files: check.receipt.files,
          hashes: check.receipt.hashes,
          completedAt: check.receipt.completedAt || null
        }
      : null,
    syncedAt: new Date().toISOString()
  };
}

export function getUnifiedVerificationSummary(deliveryRoot, projectId, { assistedStoreDir = MODE2_ASSISTED_STORE_DIR } = {}) {
  const found = getUnifiedProject(deliveryRoot, projectId, { assistedStoreDir });
  if (!found.ok) return { ok: false, code: found.code, summary: null };
  const p = found.project;
  return {
    ok: true,
    projectId: p.projectId,
    summary: {
      executionMode: p.executionMode,
      subMode: p.subMode || null,
      status: p.projectStatus,
      deliveryVerified: p.deliveryVerified,
      deliveryStatus: p.deliveryStatus,
      reviewDecision: p.reviewDecision,
      testsPassed: p.testsPassed,
      testsFailed: p.testsFailed,
      codexRequestsUsed: p.codexRequestsUsed,
      codexBudget: p.codexBudget,
      gatewayAttemptsUsed: p.gatewayAttemptsUsed,
      gatewayBudget: p.gatewayBudget,
      antigravityTasksUsed: p.antigravityTasksUsed,
      antigravityBudget: p.antigravityBudget,
      hostedCreditsSpent: 0,
      lastError: p.lastError || null
    },
    syncedAt: new Date().toISOString()
  };
}

/**
 * Bounded, read-only, approved-manifest-only source preview for the Project Workspace.
 * Respects the 32,000-byte native messaging frame limit and rejects traversal/symlinks/secrets.
 */
export function getSafeFilePreview(
  deliveryRoot,
  projectId,
  relativePath,
  { offset = 0, maxBytes = 12000, assistedStoreDir = MODE2_ASSISTED_STORE_DIR } = {}
) {
  const found = getUnifiedProject(deliveryRoot, projectId, { assistedStoreDir });
  if (!found.ok) return { ok: false, code: found.code };
  const dir = found.project.outputDirectory;
  if (!dir) return { ok: false, code: 'NO_DELIVERY_FOLDER' };

  const normRel = String(relativePath || '').replace(/\\/g, '/').trim();
  if (!normRel || normRel.startsWith('/') || normRel.includes('..') || normRel.includes(':') || normRel.includes('\0')) {
    return { ok: false, code: 'INVALID_PATH' };
  }
  const allowedFiles = new Set((found.project.files || []).map((f) => String(f).replace(/\\/g, '/')));
  if (!allowedFiles.has(normRel)) {
    return { ok: false, code: 'FILE_NOT_IN_MANIFEST' };
  }

  const absDir = path.resolve(dir);
  const absFile = path.resolve(absDir, normRel);
  if (!isInsideRoot(deliveryRoot, absDir) || !isInsideRoot(absDir, absFile) || !fs.existsSync(absFile)) {
    return { ok: false, code: 'FILE_NOT_FOUND' };
  }
  const st = fs.lstatSync(absFile);
  if (!st.isFile() || st.isSymbolicLink()) {
    return { ok: false, code: 'UNSAFE_FILE' };
  }

  const safeOffset = Math.max(0, Number.isInteger(Number(offset)) ? Number(offset) : 0);
  const safeMax = Math.max(256, Math.min(20000, Number.isInteger(Number(maxBytes)) ? Number(maxBytes) : 12000));
  const full = fs.readFileSync(absFile);
  const totalBytes = full.byteLength;
  const slice = full.subarray(safeOffset, Math.min(totalBytes, safeOffset + safeMax));
  const content = slice.toString('utf8');
  return {
    ok: true,
    projectId: found.project.projectId,
    relativePath: normRel,
    offset: safeOffset,
    returnedBytes: slice.byteLength,
    totalBytes,
    hasMore: safeOffset + slice.byteLength < totalBytes,
    content
  };
}
