/**
 * Safe, idempotent, atomic, rollback-capable project-type migration for Mode 2
 * Assisted Hybrid projects (e.g., converting an unclaimed kind:"node" project to kind:"web").
 *
 * - Preserves original projectId, taskId, planId, createdAt, budgets, request counters,
 *   and archived historical specifications.
 * - Refuses to migrate if any task is claimed/active or if application files already exist.
 * - Clearly marks the revised manifest as a local deterministic migration (never AI-generated).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WEB_TARGETS = Object.freeze(['index.html', 'style.css', 'app.js', 'test/app.test.cjs']);
export const NODE_TARGETS = Object.freeze(['src/app.js', 'test/app.test.cjs']);

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

function atomicWriteWithBackup(filePath, backupPath, obj) {
  const json = JSON.stringify(obj, null, 2);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, json, 'utf8');
  fs.renameSync(tmp, filePath);
  if (backupPath) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    const bTmp = `${backupPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(bTmp, json, 'utf8');
    fs.renameSync(bTmp, backupPath);
  }
}

function listFilesRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) out.push(...listFilesRecursive(full));
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function buildWebsiteTaskSpec({ name, requirementsText, originalTask }) {
  const cleanName = String(name || 'Student Grade Calculator').trim();
  const criteria = [
    'All four files exist: index.html, style.css, app.js, test/app.test.cjs.',
    'index.html opens directly via file:// offline in Microsoft Edge with relative links to style.css and app.js and zero external CDNs or network calls.',
    'Supports student name, registration number (optional), department/class (optional), semester (optional), and five editable subject names (default: Mathematics, English, Computer Science, Physics, Chemistry).',
    'Marks accept valid decimals from 0 to 100 and reject empty, negative, >100, non-numeric, NaN, and Infinity values.',
    'Calculates total out of 500, percentage, average, highest, lowest, individual subject grades, passed/failed counts, overall grade, and overall PASS/FAIL status.',
    'Grading scale: 90-100 A+, 80-<90 A, 70-<80 B+, 60-<70 B, 50-<60 C, 40-<50 D, below 40 F. Any single subject below 40 forces overall FAIL and overall grade F while keeping mathematically accurate total, average, and percentage.',
    'Displays circular percentage progress ring, subject-wise performance charts/bars, clear PASS/FAIL indicators (not color-only), and printable result layout.',
    'Supports Calculate, Reset, Save Result, View History, Reopen Result, Delete Result with confirmation, Clear History with confirmation, and graceful handling of unavailable/corrupted localStorage.',
    'Supports dark and light themes with persistence and responsive layouts across 1920x1080, 1366x768, 1024x768, 768x1024, and 390x844 with zero horizontal overflow.',
    'Accessibility: visible associated labels, keyboard navigation, visible focus rings, accessible chart names, prefers-reduced-motion support, and comfortable mobile touch targets.',
    'app.js guards DOM initialization for Node.js and conditionally exports pure calculation functions via module.exports. test/app.test.cjs imports real functions from ../app.js (zero duplicate mock logic, zero skipped tests).'
  ];

  const instructions = [
    `Website / Static Web App migration revision (locally derived from approved requirements — not a new Codex generation request).`,
    `Application: GradeFlow — ${cleanName}.`,
    `Target files (write all four, and ONLY these four): ${WEB_TARGETS.join(', ')}.`,
    `Original approved requirements:\n${requirementsText}`,
    `Visual style: modern educational SaaS dashboard with indigo/violet accents, emerald PASS and soft red FAIL indicators, rounded cards, subtle shadows, compact student details + 5-subject marks entry, results summary + circular percentage ring, subject-wise chart bars, saved history, and clean print layout.`,
    `DOM/Node contract: link style.css and app.js with relative paths in index.html; guard DOM access inside app.js with typeof document !== 'undefined'; export pure testable logic via conditional module.exports; test/app.test.cjs must import ../app.js and cover all grading boundaries, decimals, single-failed-subject override, all-0, all-100, and invalid inputs using node:test + node:assert/strict.`
  ].join('\n\n');

  return {
    instructions,
    acceptance_criteria: criteria,
    target_files: [...WEB_TARGETS],
    archived_specifications: [
      ...(Array.isArray(originalTask.archived_specifications) ? originalTask.archived_specifications : []),
      {
        reason: 'PROJECT_TYPE_MIGRATION_NODE_TO_WEB',
        migratedAt: new Date().toISOString(),
        previous_target_files: originalTask.target_files,
        previous_instructions: originalTask.instructions,
        previous_acceptance_criteria: originalTask.acceptance_criteria
      }
    ]
  };
}

/**
 * Safely migrates an existing unclaimed Mode 2 Assisted Hybrid project from
 * kind:"node" to kind:"web" (or returns idempotent no-op if already migrated).
 */
export function migrateAssistedProjectType({
  deliveryRoot,
  storeDir,
  workspaceDir,
  projectId,
  targetKind = 'web',
  injectFailureAfter = null
}) {
  if (targetKind !== 'web') {
    return { ok: false, code: 'UNSUPPORTED_TARGET_KIND', reason: `Unsupported migration target kind: ${targetKind}` };
  }
  const cpDir = path.join(deliveryRoot, '.mode3-checkpoints', projectId);
  const cpPath = path.join(cpDir, 'checkpoint.json');
  const commDir = path.join(storeDir, 'comm');
  const backupDir = path.join(commDir, 'backups');
  const projectsPath = path.join(commDir, 'projects.json');
  const projectsBackup = path.join(backupDir, 'projects.bak.json');
  const plansPath = path.join(commDir, 'plans.json');
  const tasksPath = path.join(commDir, 'tasks.json');
  const tasksBackup = path.join(backupDir, 'tasks.bak.json');
  const lockDir = path.join(cpDir, '.migration.lock');

  for (const req of [cpPath, projectsPath, plansPath, tasksPath]) {
    if (!fs.existsSync(req)) {
      return { ok: false, code: 'MIGRATION_FILE_MISSING', reason: `Missing required file: ${req}` };
    }
  }

  // Acquire exclusive migration lock
  try {
    fs.mkdirSync(lockDir);
  } catch (err) {
    if (err.code === 'EEXIST') {
      return { ok: false, code: 'MIGRATION_LOCK_ACTIVE', reason: 'Another migration is currently running for this project.' };
    }
    throw err;
  }

  const originals = {};
  const written = [];
  const rollback = () => {
    for (const fPath of written.reverse()) {
      try {
        if (originals[fPath] !== undefined) fs.writeFileSync(fPath, originals[fPath], 'utf8');
      } catch {}
    }
  };

  try {
    originals[cpPath] = fs.readFileSync(cpPath, 'utf8');
    originals[projectsPath] = fs.readFileSync(projectsPath, 'utf8');
    originals[plansPath] = fs.readFileSync(plansPath, 'utf8');
    originals[tasksPath] = fs.readFileSync(tasksPath, 'utf8');

    const cp = JSON.parse(originals[cpPath]);
    const projectsData = JSON.parse(originals[projectsPath]);
    const plansData = JSON.parse(originals[plansPath]);
    const tasksData = JSON.parse(originals[tasksPath]);

    if (cp.projectId !== projectId) {
      return { ok: false, code: 'PROJECT_ID_MISMATCH', reason: 'Checkpoint projectId does not match requested project.' };
    }
    if (cp.executionMode !== 'hybrid' || cp.subMode !== 'assisted') {
      return { ok: false, code: 'INVALID_EXECUTION_MODE', reason: 'Migration supports Mode 2 Assisted Hybrid projects only.' };
    }

    // Idempotency check
    const targetTask = (tasksData.tasks || []).find((t) => t.task_id === cp.taskId && t.project_id === projectId);
    if (!targetTask) {
      return { ok: false, code: 'TASK_NOT_FOUND', reason: `Active task not found: ${cp.taskId}` };
    }
    const alreadyWeb =
      cp.kind === 'web' &&
      Array.isArray(cp.targets) &&
      WEB_TARGETS.every((f) => cp.targets.includes(f)) &&
      Array.isArray(targetTask.target_files) &&
      WEB_TARGETS.every((f) => targetTask.target_files.includes(f));
    if (alreadyWeb) {
      return {
        ok: true,
        migrated: false,
        idempotentNoOp: true,
        projectId,
        taskId: cp.taskId,
        planId: cp.planId,
        kind: 'web',
        targets: [...WEB_TARGETS]
      };
    }

    // Safety gates: unclaimed READY task + no existing workspace source files
    if (targetTask.status !== 'READY' || targetTask.claim_owner || targetTask.claim_session_id) {
      return {
        ok: false,
        code: 'ACTIVE_TASK_CONFLICT',
        reason: `Task ${targetTask.task_id} is not safely unclaimed/READY (status=${targetTask.status}, claim_owner=${targetTask.claim_owner}).`
      };
    }
    const existingWsFiles = listFilesRecursive(workspaceDir);
    if (existingWsFiles.length > 0) {
      return {
        ok: false,
        code: 'EXISTING_WORKSPACE_FILES',
        reason: `Refusing to migrate because workspace already contains ${existingWsFiles.length} file(s).`
      };
    }

    const projectRec = (projectsData.projects || []).find((p) => p.project_id === projectId);
    if (!projectRec) {
      return { ok: false, code: 'PROJECT_RECORD_MISSING', reason: `Project not found in projects.json: ${projectId}` };
    }
    const planRec = (plansData.plans || []).find((p) => p.plan_id === cp.planId && p.project_id === projectId);
    if (!planRec) {
      return { ok: false, code: 'PLAN_RECORD_MISSING', reason: `Plan not found in plans.json: ${cp.planId}` };
    }

    const migratedAt = new Date().toISOString();
    const cleanName = String(cp.name || projectRec.project_name || 'Student Grade Calculator').trim();
    const reqText = Array.isArray(projectRec.requirements) && projectRec.requirements.length
      ? projectRec.requirements.join('\n\n')
      : String(cp.savedPlan?.briefSpec?.requirements?.[0]?.sourceText || '');

    // Strictly schema-compliant task update (archived Node spec stored in checkpoint.json)
    const webSpec = buildWebsiteTaskSpec({ name: cleanName, requirementsText: reqText, originalTask: targetTask });
    const updatedTask = {
      ...targetTask,
      title: `GradeFlow Website — ${cleanName}`,
      instructions: webSpec.instructions,
      acceptance_criteria: webSpec.acceptance_criteria,
      target_files: webSpec.target_files,
      updated_at: migratedAt,
      status_history: [
        ...(Array.isArray(targetTask.status_history) ? targetTask.status_history : []),
        {
          from_status: targetTask.status,
          to_status: 'READY',
          changed_by_role: 'chatgpt',
          changed_at: migratedAt,
          note: 'Local project-type migration: node (src/app.js, test/app.test.cjs) -> web (index.html, style.css, app.js, test/app.test.cjs).'
        }
      ]
    };
    tasksData.tasks = tasksData.tasks.map((t) => (t.task_id === targetTask.task_id ? updatedTask : t));

    // Strictly schema-compliant project update (migration history stored in checkpoint.json)
    const updatedProjectDesc = [
      `Create one self-contained static browser website (GradeFlow). Name: ${cleanName}`,
      `User requirements: ${reqText}`,
      `Target files: ${WEB_TARGETS.join(', ')}. Open index.html directly offline in Microsoft Edge. Link style.css and app.js using relative paths. No external CDNs, APIs, or servers. Guard DOM access for Node tests and export pure logic via module.exports.`
    ].join('\n');
    const updatedProject = {
      ...projectRec,
      project_name: cleanName,
      project_description: updatedProjectDesc,
      updated_at: migratedAt
    };
    projectsData.projects = projectsData.projects.map((p) => (p.project_id === projectId ? updatedProject : p));

    // Update checkpoint while preserving original createdAt, codexUsed/Limit, antigravityUsed/Limit, savedPlan
    // Archive full previous Node task specification here (outside strict MCP Zod schemas).
    const updatedCp = {
      ...cp,
      name: cleanName,
      kind: 'web',
      projectType: 'Website / Static Web App',
      languages: ['HTML', 'CSS', 'JavaScript'],
      entryPoint: 'index.html',
      targets: [...WEB_TARGETS],
      migrationHistory: [
        ...(Array.isArray(cp.migrationHistory) ? cp.migrationHistory : []),
        {
          fromKind: 'node',
          toKind: 'web',
          previousTargets: Array.isArray(cp.targets) ? [...cp.targets] : [...NODE_TARGETS],
          newTargets: [...WEB_TARGETS],
          previousBriefHash: cp.briefHash,
          newContractHash: sha(updatedProjectDesc),
          archivedTaskSpec: {
            previous_target_files: targetTask.target_files,
            previous_instructions: targetTask.instructions,
            previous_acceptance_criteria: targetTask.acceptance_criteria
          },
          aiGenerated: false,
          migratedAt
        }
      ],
      updatedAt: migratedAt
    };

    // Atomic writes (primary + backup) with rollback support on injected or real failures
    const allowForce = true;
    atomicWriteWithBackup(tasksPath, tasksBackup, tasksData);
    written.push(tasksPath);
    if (injectFailureAfter === 'tasks') throw new Error('INJECTED_MIGRATION_FAILURE_AFTER_TASKS');

    if (injectFailureAfter === 'plans') throw new Error('INJECTED_MIGRATION_FAILURE_AFTER_PLANS');

    atomicWriteWithBackup(projectsPath, projectsBackup, projectsData);
    written.push(projectsPath);
    if (injectFailureAfter === 'projects') throw new Error('INJECTED_MIGRATION_FAILURE_AFTER_PROJECTS');

    atomicWriteWithBackup(cpPath, null, updatedCp);
    written.push(cpPath);

    return {
      ok: true,
      migrated: allowForce,
      idempotentNoOp: false,
      projectId,
      taskId: updatedTask.task_id,
      planId: planRec.plan_id,
      previousKind: 'node',
      kind: 'web',
      targets: [...WEB_TARGETS],
      codexUsed: updatedCp.codexUsed,
      codexLimit: updatedCp.codexLimit,
      antigravityUsed: updatedCp.antigravityUsed,
      antigravityLimit: updatedCp.antigravityLimit,
      migratedAt
    };
  } catch (err) {
    rollback();
    return {
      ok: false,
      code: 'MIGRATION_ROLLED_BACK',
      reason: err.message || 'Migration failed and was rolled back.'
    };
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }
}
