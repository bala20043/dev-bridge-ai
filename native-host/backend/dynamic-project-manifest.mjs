/**
 * Phase 3A — Dynamic Project Manifest Engine.
 *
 * Explicit versioned opt-in contract (manifestVersion: 2, developmentStrategy: 'dynamic').
 * Classic 4-file web / 2-file node projects remain untouched on developmentStrategy: 'classic'.
 * Enforces strict Windows path security, bounded file/folder/task/size limits, and zero
 * unauthorized dependencies or unsupported project types.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateProposalPath } from './gateway-client.mjs';

export const DYNAMIC_RESOURCE_LIMITS = Object.freeze({
  manifestVersion: 2,
  maxFiles: 20,
  maxFolderDepth: 4,
  maxTasks: 20,
  maxSingleFileBytes: 96 * 1024,
  maxTotalProjectBytes: 512 * 1024,
  maxPromptBytes: 150000,
  maxFrameBytes: 32000,
  maxBriefChars: 3800,
  allowedKinds: Object.freeze(['web', 'node']),
  allowedWebExtensions: Object.freeze(['.html', '.css', '.js', '.json', '.cjs']),
  allowedFullStackExtensions: Object.freeze(['.html', '.css', '.js', '.json', '.cjs', '.sql', '.md']),
  allowedNodeExtensions: Object.freeze(['.js', '.cjs', '.json'])
});

export const FILE_STATUSES = Object.freeze([
  'PENDING',
  'GENERATING',
  'GENERATED',
  'VALIDATING',
  'VERIFIED',
  'CORRECTION_REQUIRED',
  'CORRECTING',
  'FAILED',
  'BLOCKED'
]);

const UNSUPPORTED_EXT_RE = /\.(?:exe|dll|bat|cmd|ps1|sh|vbs|msi|com|scr|py|ts|tsx|jsx|vue|svelte|go|rs|java|dart|sqlite|db|pem|key|pfx|p12)$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

export function validateDynamicRelativePath(rawPath, kind = 'web', { allowFullStack = false } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, code: 'INVALID_PATH', reason: 'Empty file path.' };
  }
  if (rawPath.startsWith('\\\\') || /^[a-zA-Z]:[^/\\]/.test(rawPath)) {
    return { ok: false, code: 'INVALID_PATH', reason: `UNC or drive-relative path rejected: ${rawPath}` };
  }
  const baseCheck = validateProposalPath(rawPath);
  if (!baseCheck.ok) return baseCheck;

  const norm = baseCheck.path;
  const parts = norm.split('/');
  for (const part of parts) {
    if (part.endsWith('.') || part.endsWith(' ')) {
      return { ok: false, code: 'INVALID_PATH', reason: `Trailing dot or space rejected: ${rawPath}` };
    }
    if (part.startsWith('.')) {
      return { ok: false, code: 'INVALID_PATH', reason: `Hidden file or directory rejected: ${rawPath}` };
    }
  }
  const folderDepth = Math.max(0, parts.length - 1);
  if (folderDepth > DYNAMIC_RESOURCE_LIMITS.maxFolderDepth) {
    return {
      ok: false,
      code: 'MAX_FOLDER_DEPTH_EXCEEDED',
      reason: `Folder depth ${folderDepth} exceeds max ${DYNAMIC_RESOURCE_LIMITS.maxFolderDepth}: ${norm}`
    };
  }
  const ext = path.posix.extname(norm).toLowerCase();
  if (!ext || UNSUPPORTED_EXT_RE.test(norm)) {
    return { ok: false, code: 'UNSUPPORTED_EXTENSION', reason: `Unsupported file extension: ${norm}` };
  }
  const allowed = allowFullStack
    ? DYNAMIC_RESOURCE_LIMITS.allowedFullStackExtensions
    : kind === 'web'
      ? DYNAMIC_RESOURCE_LIMITS.allowedWebExtensions
      : DYNAMIC_RESOURCE_LIMITS.allowedNodeExtensions;
  if (!allowed.includes(ext)) {
    return {
      ok: false,
      code: 'UNSUPPORTED_EXTENSION',
      reason: `Extension ${ext} is not permitted for project kind "${kind}": ${norm}`
    };
  }
  if (ext === '.sql' && !(norm.startsWith('database/') || norm === 'schema.sql')) {
    return { ok: false, code: 'UNSUPPORTED_EXTENSION', reason: `.sql files are permitted only inside database/: ${norm}` };
  }
  return { ok: true, path: norm, ext, folderDepth };
}

export function inferFileType(filePath) {
  const lower = String(filePath || '').toLowerCase();
  if (lower.endsWith('.test.cjs') || lower.includes('/test/') || lower.startsWith('test/')) return 'test';
  if (lower.endsWith('.html')) return 'html';
  if (lower.endsWith('.css')) return 'css';
  if (lower.endsWith('.json')) return 'json';
  return 'js';
}

function canonicalizeForHash(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalizeForHash(value[k]);
  }
  return out;
}

export function computeManifestFingerprint(manifest) {
  const canonical = {
    manifestVersion: manifest.manifestVersion,
    projectKind: manifest.projectKind,
    developmentStrategy: manifest.developmentStrategy,
    entryPoints: [...(manifest.entryPoints || [])].sort(),
    files: [...(manifest.files || [])]
      .map((f) => ({
        path: f.relativePath,
        type: f.fileType,
        role: f.role || f.fileType || null,
        required: Boolean(f.required),
        assignedTaskId: f.assignedTaskId || null,
        requirementIds: [...(f.requirementIds || [])].sort(),
        dependencies: [...(f.dependencies || [])].sort()
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    tasks: [...(manifest.tasks || [])]
      .map((t) => ({
        taskId: t.taskId || t.taskKey,
        dependsOn: [...(t.dependsOn || [])].sort(),
        files: [...(t.targetFiles || [])].sort(),
        requirementIds: [...(t.requirementIds || [])].sort()
      }))
      .sort((a, b) => String(a.taskId || '').localeCompare(String(b.taskId || ''))),
    requirements: [...(manifest.requirements || [])]
      .map((r) => (typeof r === 'string'
        ? { id: r, text: r, mandatory: true }
        : { id: r?.id || '', text: r?.sourceText || r?.text || '', mandatory: r?.mandatory !== false }))
      .sort((a, b) => String(a.id).localeCompare(String(b.id))),
    acceptanceChecks: [...(manifest.acceptanceChecks || [])]
      .map((c) => JSON.stringify(canonicalizeForHash(c)))
      .sort()
  };
  return sha(JSON.stringify(canonical));
}

export function validateDynamicManifest(manifest, trustedLimits = DYNAMIC_RESOURCE_LIMITS) {
  const errors = [];
  const push = (code, message) => errors.push({ code, message });

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { valid: false, code: 'INVALID_MANIFEST', errors: [{ code: 'INVALID_MANIFEST', message: 'Manifest must be an object.' }] };
  }
  if (manifest.manifestVersion !== 2) {
    push('UNSUPPORTED_MANIFEST_VERSION', `Expected manifestVersion 2, got ${manifest.manifestVersion}.`);
  }
  if (!['classic', 'dynamic'].includes(manifest.developmentStrategy)) {
    push('INVALID_STRATEGY', `Unsupported developmentStrategy: ${manifest.developmentStrategy}`);
  }
  if (!trustedLimits.allowedKinds.includes(manifest.projectKind)) {
    push(
      'UNSUPPORTED_PROJECT_KIND',
      `Project kind "${manifest.projectKind}" is not supported in Phase 3. Supported: web, node.`
    );
    return { valid: false, code: 'UNSUPPORTED_PROJECT_KIND', errors };
  }
  if (!manifest.projectId || !SAFE_ID_RE.test(String(manifest.projectId))) {
    push('INVALID_PROJECT_ID', 'Manifest requires a valid projectId.');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    push('EMPTY_MANIFEST', 'Manifest must include at least one application file.');
    return { valid: false, code: 'EMPTY_MANIFEST', errors };
  }
  if (manifest.files.length > trustedLimits.maxFiles) {
    push(
      'MAX_FILES_EXCEEDED',
      `Proposed ${manifest.files.length} files exceeds Phase 3 limit of ${trustedLimits.maxFiles} files. Reduce scope explicitly; no files were removed silently.`
    );
  }

  // Validate paths, duplicates, and case-insensitive collisions
  const seenLower = new Map();
  const pathSet = new Set();
  for (const f of manifest.files) {
    const check = validateDynamicRelativePath(f?.relativePath, manifest.projectKind, { allowFullStack: Boolean(manifest.allowFullStack) });
    if (!check.ok) {
      push(check.code, check.reason);
      continue;
    }
    const lower = check.path.toLowerCase();
    if (seenLower.has(lower)) {
      push('DUPLICATE_OR_COLLIDING_PATH', `Duplicate or case-colliding path: ${check.path} vs ${seenLower.get(lower)}`);
      continue;
    }
    seenLower.set(lower, check.path);
    pathSet.add(check.path);
  }

  // Validate required entry points
  const entryPoints = Array.isArray(manifest.entryPoints) ? manifest.entryPoints : [];
  if (entryPoints.length === 0) {
    push('MISSING_ENTRY_POINT', 'At least one entry point is required.');
  } else {
    for (const ep of entryPoints) {
      if (!pathSet.has(ep)) {
        push('MISSING_ENTRY_POINT', `Required entry point missing from manifest files: ${ep}`);
      }
    }
  }
  if (manifest.projectKind === 'web' && !manifest.allowFullStack && !pathSet.has('index.html')) {
    push('MISSING_ENTRY_POINT', 'Static web projects must include index.html.');
  }

  // Validate tasks count & references
  const tasks = Array.isArray(manifest.tasks) ? manifest.tasks : [];
  if (tasks.length > trustedLimits.maxTasks) {
    push('MAX_TASKS_EXCEEDED', `Proposed ${tasks.length} tasks exceeds Phase 3 limit of ${trustedLimits.maxTasks}.`);
  }
  const taskIds = new Set(tasks.map((t) => t?.taskId).filter(Boolean));
  for (const f of manifest.files) {
    if (f?.assignedTaskId && !taskIds.has(f.assignedTaskId)) {
      push('INVALID_TASK_REFERENCE', `File ${f.relativePath} references unknown task ${f.assignedTaskId}.`);
    }
    for (const dep of (f?.dependencies || [])) {
      if (!pathSet.has(dep)) {
        push('MISSING_FILE_DEPENDENCY', `File ${f.relativePath} depends on missing file ${dep}.`);
      }
    }
  }

  // External/npm dependencies disallowed in Phase 3 offline contracts
  if (Array.isArray(manifest.dependencies) && manifest.dependencies.length > 0) {
    push('UNAUTHORIZED_DEPENDENCIES', `External npm dependencies are not permitted in Phase 3: ${manifest.dependencies.join(', ')}`);
  }

  const primaryCode = errors.length > 0 ? errors[0].code : 'MANIFEST_VALID';
  return {
    valid: errors.length === 0,
    code: primaryCode,
    errors,
    fileCount: manifest.files.length,
    taskCount: tasks.length
  };
}

export function buildDynamicManifest({
  projectId,
  runId = `run_${crypto.randomUUID().slice(0, 8)}`,
  projectName,
  projectKind,
  executionMode = 'gateway',
  subMode = null,
  developmentStrategy = 'dynamic',
  sizePreference = 'auto',
  entryPoints = null,
  files = [],
  tasks = [],
  requirements = [],
  acceptanceChecks = [],
  dependencies = [],
  approvedBudgets = {},
  allowFullStack = false,
  revision = 1
}) {
  const normFiles = files.map((raw, idx) => {
    const rel = String(typeof raw === 'string' ? raw : raw.relativePath || raw.path || '').replace(/\\/g, '/');
    return {
      fileId: (typeof raw === 'object' && raw.fileId) || `file_${idx + 1}`,
      relativePath: rel,
      fileType: (typeof raw === 'object' && raw.fileType) || inferFileType(rel),
      role: (typeof raw === 'object' && raw.role) || inferFileType(rel),
      purpose: (typeof raw === 'object' && raw.purpose) || `Application file ${rel}`,
      required: typeof raw === 'object' ? raw.required !== false : true,
      dependencies: typeof raw === 'object' && Array.isArray(raw.dependencies)
        ? raw.dependencies.map((d) => String(d).replace(/\\/g, '/'))
        : [],
      assignedTaskId: (typeof raw === 'object' && raw.assignedTaskId) || null,
      requirementIds: (typeof raw === 'object' && Array.isArray(raw.requirementIds)) ? raw.requirementIds : [],
      generationStatus: 'PENDING',
      verificationStatus: 'PENDING',
      contentHash: null,
      revision: 0,
      generatedBy: null,
      estimatedOutputTokens: (typeof raw === 'object' && Number(raw.estimatedOutputTokens)) || 2000
    };
  });

  const folders = [...new Set(
    normFiles
      .map((f) => path.posix.dirname(f.relativePath))
      .filter((d) => d && d !== '.')
  )].sort();

  const resolvedEntry = Array.isArray(entryPoints) && entryPoints.length > 0
    ? entryPoints
    : projectKind === 'web'
      ? (normFiles.some((f) => f.relativePath === 'index.html') ? ['index.html'] : [])
      : (normFiles.some((f) => f.relativePath === 'src/index.js')
          ? ['src/index.js']
          : normFiles.some((f) => f.relativePath === 'src/app.js') ? ['src/app.js'] : []);

  const manifest = {
    manifestVersion: DYNAMIC_RESOURCE_LIMITS.manifestVersion,
    projectId: String(projectId || ''),
    runId,
    projectName: String(projectName || ''),
    projectKind,
    executionMode,
    ...(subMode ? { subMode } : {}),
    developmentStrategy,
    sizePreference,
    entryPoints: resolvedEntry,
    folders,
    files: normFiles,
    dependencies,
    tasks: tasks.map((t, idx) => {
      if (t.taskId && t.taskKey && t.taskId !== t.taskKey) {
        throw Object.assign(new Error(`CONFLICTING_TASK_IDENTITY: taskId=${t.taskId} taskKey=${t.taskKey}`), {
          code: 'CONFLICTING_TASK_IDENTITY'
        });
      }
      return {
        taskId: t.taskId || t.taskKey || `task_${idx + 1}`,
        title: t.title || `Task ${idx + 1}`,
        dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
        targetFiles: Array.isArray(t.targetFiles) ? t.targetFiles.map((x) => String(x).replace(/\\/g, '/')) : [],
        requirementIds: Array.isArray(t.requirementIds) ? t.requirementIds : [],
        status: 'PENDING'
      };
    }),
    requirements,
    acceptanceChecks,
    allowFullStack: Boolean(allowFullStack),
    resourceLimits: { ...DYNAMIC_RESOURCE_LIMITS },
    approvedBudgets,
    createdAt: new Date().toISOString(),
    revision
  };
  manifest.manifestFingerprint = computeManifestFingerprint(manifest);
  const validation = validateDynamicManifest(manifest);
  return { ok: validation.valid, manifest, validation };
}

/**
 * Creates all approved nested subdirectories inside rootDir safely (rejects symlink escapes).
 */
export function createApprovedDirectories(rootDir, manifest) {
  const absRoot = path.resolve(rootDir);
  fs.mkdirSync(absRoot, { recursive: true });
  const rootStat = fs.lstatSync(absRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return { ok: false, code: 'UNSAFE_ROOT_DIR', reason: 'Workspace root is not a real directory.' };
  }
  const created = [];
  for (const folder of manifest.folders || []) {
    const check = validateProposalPath(`${folder}/placeholder.js`);
    if (!check.ok) return { ok: false, code: check.code, reason: check.reason };
    const absFolder = path.resolve(absRoot, folder);
    const rel = path.relative(absRoot, absFolder);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, code: 'PATH_ESCAPE', reason: `Folder escapes root: ${folder}` };
    }
    fs.mkdirSync(absFolder, { recursive: true });
    const fStat = fs.lstatSync(absFolder);
    if (!fStat.isDirectory() || fStat.isSymbolicLink()) {
      return { ok: false, code: 'UNSAFE_DIRECTORY', reason: `Folder is symlink or non-directory: ${folder}` };
    }
    created.push(folder);
  }
  return { ok: true, created };
}
