/**
 * Phase 3B — Dependency-Aware Task Graph, Interface Contracts & Budget Preflight.
 */

export function buildTaskGraph(manifest) {
  const tasks = Array.isArray(manifest?.tasks) ? manifest.tasks : [];
  const errors = [];
  const taskMap = new Map();
  const ownership = new Map();

  for (const t of tasks) {
    if (!t?.taskId) {
      errors.push({ code: 'INVALID_TASK_ID', message: 'Task missing taskId.' });
      continue;
    }
    if (taskMap.has(t.taskId)) {
      errors.push({ code: 'DUPLICATE_TASK_ID', message: `Duplicate taskId: ${t.taskId}` });
      continue;
    }
    taskMap.set(t.taskId, t);
    for (const f of t.targetFiles || []) {
      const lower = String(f).toLowerCase();
      if (ownership.has(lower)) {
        errors.push({
          code: 'DUPLICATE_TASK_OWNERSHIP',
          message: `File ${f} is owned by both ${ownership.get(lower)} and ${t.taskId}.`
        });
      } else {
        ownership.set(lower, t.taskId);
      }
    }
  }

  for (const t of taskMap.values()) {
    for (const dep of t.dependsOn || []) {
      if (!taskMap.has(dep)) {
        errors.push({
          code: 'MISSING_TASK_DEPENDENCY',
          message: `Task ${t.taskId} depends on missing task ${dep}.`
        });
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, code: errors[0].code, errors, order: [], waves: [] };
  }

  // Topological sort detecting circular dependencies
  const remaining = new Map([...taskMap.entries()]);
  const completed = new Set();
  const order = [];
  const waves = [];

  while (remaining.size > 0) {
    const ready = [];
    for (const [id, t] of remaining.entries()) {
      const deps = Array.isArray(t.dependsOn) ? t.dependsOn : [];
      if (deps.every((d) => completed.has(d))) {
        ready.push(id);
      }
    }
    if (ready.length === 0) {
      const cycleIds = [...remaining.keys()];
      return {
        valid: false,
        code: 'CIRCULAR_DEPENDENCY',
        errors: [{ code: 'CIRCULAR_DEPENDENCY', message: `Circular dependency among tasks: ${cycleIds.join(', ')}` }],
        order: [],
        waves: []
      };
    }
    ready.sort();
    waves.push(ready);
    for (const id of ready) {
      order.push(id);
      completed.add(id);
      remaining.delete(id);
    }
  }

  return {
    valid: true,
    code: 'TASK_GRAPH_READY',
    errors: [],
    order,
    waves,
    tasks: Object.fromEntries(taskMap.entries())
  };
}

export function getNextEligibleTask(graph, completedTaskIds = new Set()) {
  if (!graph?.valid) return null;
  const done = completedTaskIds instanceof Set ? completedTaskIds : new Set(completedTaskIds);
  for (const id of graph.order) {
    if (done.has(id)) continue;
    const t = graph.tasks[id];
    const deps = Array.isArray(t?.dependsOn) ? t.dependsOn : [];
    if (deps.every((d) => done.has(d))) return t;
  }
  return null;
}

/**
 * F04: Strictly validates generationGroups against the approved manifest BEFORE budget calculation.
 * Rejects empty groups, empty filenames, duplicate targets, unknown manifest files, and incomplete coverage.
 */
export function validateGenerationGroups(groups, manifest) {
  if (!Array.isArray(groups) || groups.length === 0) {
    return { ok: false, code: 'EMPTY_GENERATION_GROUP', reason: 'generationGroups must be a non-empty array.' };
  }
  const manifestFilesArr = Array.isArray(manifest?.files) ? manifest.files : [];
  if (manifestFilesArr.length === 0) {
    return { ok: false, code: 'EMPTY_MANIFEST', reason: 'Manifest must declare at least one file.' };
  }
  const manifestFiles = new Set();
  for (const f of manifestFilesArr) {
    const norm = String(f.relativePath).replace(/\\/g, '/');
    if (manifestFiles.has(norm)) {
      return { ok: false, code: 'DUPLICATE_MANIFEST_FILE', reason: `Duplicate manifest file entry: ${norm}` };
    }
    manifestFiles.add(norm);
  }
  const depsByFile = new Map(
    manifestFilesArr.map((f) => [
      String(f.relativePath).replace(/\\/g, '/'),
      Array.isArray(f.dependencies) ? f.dependencies.map((d) => String(d).replace(/\\/g, '/')) : []
    ])
  );
  for (const [rel, deps] of depsByFile.entries()) {
    for (const dep of deps) {
      if (dep === rel) {
        return { ok: false, code: 'SELF_DEPENDENCY', reason: `File cannot depend on itself: ${rel}` };
      }
      if (!manifestFiles.has(dep)) {
        return { ok: false, code: 'MISSING_MANIFEST_DEPENDENCY', reason: `${rel} declares missing dependency: ${dep}` };
      }
    }
  }
  // F04: Detect any cycle (2-file, 3-file, longer, same-group, or cross-group) via 3-color DFS.
  const color = new Map(); // 0=unvisited, 1=visiting, 2=visited
  const stack = [];
  const detectCycle = (node) => {
    color.set(node, 1);
    stack.push(node);
    for (const dep of depsByFile.get(node) || []) {
      const c = color.get(dep) || 0;
      if (c === 1) {
        const cycleStart = stack.indexOf(dep);
        const cyclePath = [...stack.slice(cycleStart), dep].join(' -> ');
        return { ok: false, code: 'CIRCULAR_MANIFEST_DEPENDENCY', reason: `Circular dependency detected: ${cyclePath}` };
      }
      if (c === 0) {
        const sub = detectCycle(dep);
        if (!sub.ok) return sub;
      }
    }
    stack.pop();
    color.set(node, 2);
    return { ok: true };
  };
  for (const rel of manifestFiles) {
    if ((color.get(rel) || 0) === 0) {
      const res = detectCycle(rel);
      if (!res.ok) return res;
    }
  }
  const groupIndexByFile = new Map();
  const seen = new Set();
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (!Array.isArray(g) || g.length === 0) {
      return { ok: false, code: 'EMPTY_GENERATION_GROUP', reason: `Generation group ${i + 1} is empty.` };
    }
    for (const raw of g) {
      const rel = typeof raw === 'string' ? raw.trim().replace(/\\/g, '/') : '';
      if (!rel) {
        return { ok: false, code: 'EMPTY_GENERATION_TARGET', reason: `Group ${i + 1} contains an empty target path.` };
      }
      if (!manifestFiles.has(rel)) {
        return { ok: false, code: 'UNKNOWN_MANIFEST_FILE', reason: `Target not in approved manifest: ${rel}` };
      }
      if (seen.has(rel)) {
        return { ok: false, code: 'DUPLICATE_GENERATION_TARGET', reason: `Duplicate generation target: ${rel}` };
      }
      seen.add(rel);
      groupIndexByFile.set(rel, i);
    }
  }
  const missing = [...manifestFiles].filter((f) => !seen.has(f));
  if (missing.length > 0) {
    return { ok: false, code: 'INCOMPLETE_GENERATION_COVERAGE', reason: `Manifest files missing from generationGroups: ${missing.join(', ')}` };
  }
  // Enforce dependency ordering: every declared dependency must appear in the same or an earlier group.
  for (const [rel, deps] of depsByFile.entries()) {
    const targetIdx = groupIndexByFile.get(rel);
    for (const dep of deps) {
      if (!groupIndexByFile.has(dep)) continue;
      if (groupIndexByFile.get(dep) > targetIdx) {
        return { ok: false, code: 'INVALID_GROUP_DEPENDENCY_ORDER', reason: `${rel} (group ${targetIdx + 1}) depends on ${dep} (group ${groupIndexByFile.get(dep) + 1}).` };
      }
    }
  }
  return { ok: true, groupCount: groups.length, targetCount: seen.size };
}

export function calculateBudgetPreflight(manifest, approvedBudgets = {}) {
  const fileCount = Array.isArray(manifest?.files) ? manifest.files.length : 0;
  const taskCount = Array.isArray(manifest?.tasks) ? manifest.tasks.length : fileCount;
  const mode = manifest?.executionMode || 'gateway';

  const estGeneration = mode === 'codex'
    ? Math.max(1, Math.ceil(fileCount / 4))
    : Math.max(1, fileCount);
  const estCorrectionReserve = Math.min(4, Math.max(1, Math.ceil(fileCount / 5)));
  const estReviewReserve = 1;
  const recommendedTotal = estGeneration + estCorrectionReserve + estReviewReserve;
  const estimatedContextBytes = fileCount * 4096;

  if (mode === 'gateway') {
    const gwBudget = Number(approvedBudgets.gatewayBudget ?? manifest?.approvedBudgets?.gatewayBudget ?? 10);
    const codexBudget = Number(approvedBudgets.codexBudget ?? manifest?.approvedBudgets?.codexBudget ?? 3);
    const ok = gwBudget >= estGeneration && codexBudget >= 2;
    return {
      ok,
      code: ok ? 'BUDGET_PREFLIGHT_PASSED' : 'PROJECT_SCOPE_EXCEEDS_BUDGET',
      fileCount,
      taskCount,
      estimatedGenerationRequests: estGeneration,
      estimatedCorrectionReserve: estCorrectionReserve,
      estimatedReviewReserve: estReviewReserve,
      recommendedGatewayBudget: estGeneration + estCorrectionReserve,
      recommendedCodexBudget: 3,
      availableGatewayBudget: gwBudget,
      availableCodexBudget: codexBudget,
      estimatedContextBytes
    };
  }

  if (mode === 'hybrid') {
    const agyBudget = Number(approvedBudgets.antigravityBudget ?? manifest?.approvedBudgets?.antigravityBudget ?? 6);
    const codexBudget = Number(approvedBudgets.codexBudget ?? manifest?.approvedBudgets?.codexBudget ?? 3);
    const ok = agyBudget >= Math.max(1, taskCount) && codexBudget >= 2;
    return {
      ok,
      code: ok ? 'BUDGET_PREFLIGHT_PASSED' : 'ADDITIONAL_BUDGET_APPROVAL_REQUIRED',
      fileCount,
      taskCount,
      estimatedGenerationRequests: taskCount,
      estimatedCorrectionReserve: estCorrectionReserve,
      estimatedReviewReserve: estReviewReserve,
      recommendedAntigravityBudget: taskCount + estCorrectionReserve,
      recommendedCodexBudget: 3,
      availableAntigravityBudget: agyBudget,
      availableCodexBudget: codexBudget,
      estimatedContextBytes
    };
  }

  const codexBudget = Number(approvedBudgets.codexBudget ?? manifest?.approvedBudgets?.codexBudget ?? 4);
  const rawGroups = Array.isArray(approvedBudgets.generationGroups)
    ? approvedBudgets.generationGroups
    : (Array.isArray(manifest?.generationGroups) ? manifest.generationGroups : null);
  if (rawGroups !== null) {
    const grpValid = validateGenerationGroups(rawGroups, manifest);
    if (!grpValid.ok) {
      return {
        ok: false,
        code: grpValid.code,
        reason: grpValid.reason,
        fileCount,
        taskCount,
        availableCodexBudget: codexBudget,
        estimatedContextBytes
      };
    }
    const planningRequests = Number(approvedBudgets.planningRequests ?? 1);
    const remainingGenerationGroups = grpValid.groupCount;
    const reservedReviewRequests = 1;
    const minimumRequired = planningRequests + remainingGenerationGroups + reservedReviewRequests;
    const optionalCorrectionReserve = Math.max(0, codexBudget - minimumRequired);
    const ok = codexBudget >= minimumRequired;
    return {
      ok,
      code: ok ? 'BUDGET_PREFLIGHT_PASSED' : 'PROJECT_SCOPE_EXCEEDS_BUDGET',
      fileCount,
      taskCount,
      planningRequests,
      remainingGenerationGroups,
      estimatedGenerationRequests: remainingGenerationGroups,
      estimatedCorrectionReserve: optionalCorrectionReserve,
      optionalCorrectionReserve,
      estimatedReviewReserve: reservedReviewRequests,
      reservedReviewRequests,
      minimumRequired,
      recommendedCodexBudget: minimumRequired,
      availableCodexBudget: codexBudget,
      estimatedContextBytes
    };
  }
  const ok = codexBudget >= recommendedTotal;
  return {
    ok,
    code: ok ? 'BUDGET_PREFLIGHT_PASSED' : 'PROJECT_SCOPE_EXCEEDS_BUDGET',
    fileCount,
    taskCount,
    estimatedGenerationRequests: estGeneration,
    estimatedCorrectionReserve: estCorrectionReserve,
    estimatedReviewReserve: estReviewReserve,
    recommendedCodexBudget: recommendedTotal,
    availableCodexBudget: codexBudget,
    estimatedContextBytes
  };
}

/**
 * Deterministic interface contract extractor (zero AI calls).
 * Extracts HTML element IDs/links/scripts, CommonJS exports, and CSS tokens.
 */
export function extractInterfaceContracts(fileMap = {}) {
  const html = {};
  const js = {};
  const css = {};

  for (const [rel, raw] of Object.entries(fileMap)) {
    const content = String(raw || '');
    const lower = rel.toLowerCase();
    if (lower.endsWith('.html')) {
      const ids = [...content.matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]);
      const links = [...content.matchAll(/<link[^>]+href=["']([^"']+)["']/gi)].map((m) => m[1]);
      const scripts = [...content.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map((m) => m[1]);
      const navs = [...content.matchAll(/<a[^>]+href=["']([^"']+)["']/gi)].map((m) => m[1]);
      html[rel] = { ids: [...new Set(ids)], links, scripts, navs };
    } else if (lower.endsWith('.js') || lower.endsWith('.cjs')) {
      const exportsFound = new Set();
      for (const m of content.matchAll(/module\.exports\s*=\s*\{([^}]+)\}/g)) {
        m[1].split(',').forEach((s) => {
          const name = s.trim().split(':')[0].trim();
          if (/^[a-zA-Z_$][\w$]*$/.test(name)) exportsFound.add(name);
        });
      }
      for (const m of content.matchAll(/exports\.([a-zA-Z_$][\w$]*)\s*=/g)) {
        exportsFound.add(m[1]);
      }
      const requires = [...content.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
      js[rel] = { exports: [...exportsFound], requires: [...new Set(requires)] };
    } else if (lower.endsWith('.css')) {
      const vars = [...new Set([...content.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]))];
      css[rel] = { customProperties: vars };
    }
  }
  return { html, js, css };
}
