import { ProjectBriefSpec } from './brief-parser.js';

export interface StructuredPlanTaskInput {
  taskKey: string;
  title: string;
  instructions: string;
  priority?: string;
  requiresReview?: boolean;
  acceptanceCriteria: string[];
  requirementIds: string[];
  verificationMethod?: string;
  artifacts?: string[];
  dependsOn?: string[];
  targetFiles?: string[];
  parallelSafe?: boolean;
}

export interface PlanValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  moduleCoverage: Array<{ section: string; totalMandatory: number; coveredMandatory: number; missingIds: string[] }>;
  coveredRequirementIds: string[];
  missingMandatoryIds: string[];
  optionalRequirementIds: string[];
  testExpectations: string[];
}

const INTERNAL_TAG_RE = /^\[devbridge:(?:deps|files|parallel|req|method)=[^\]]+\]$/i;
const GENERIC_CRITERIA_RE =
  /^(?:works?|done|complete[sd]?|implement(?:ed)?|feature works?|all tests? pass(?:ed)?|ok|n\/a|tbd|verify everything)$/i;

export function stripInternalPlanTags(criteria: readonly string[]): string[] {
  return criteria
    .map((c) => String(c ?? '').trim())
    .filter((c) => c.length > 0 && !INTERNAL_TAG_RE.test(c));
}

function detectDependencyCycles(tasks: readonly StructuredPlanTaskInput[]): string[] {
  const graph = new Map<string, string[]>();
  for (const t of tasks) {
    graph.set(t.taskKey, Array.isArray(t.dependsOn) ? t.dependsOn : []);
  }

  const state = new Map<string, 'visiting' | 'visited'>();
  const cycleErrors: string[] = [];

  const dfs = (node: string, stack: string[]) => {
    const cur = state.get(node);
    if (cur === 'visited') return;
    if (cur === 'visiting') {
      const cycleStart = stack.indexOf(node);
      cycleErrors.push(`Dependency cycle detected: ${stack.slice(cycleStart).concat(node).join(' -> ')}`);
      return;
    }
    state.set(node, 'visiting');
    for (const dep of graph.get(node) ?? []) {
      if (graph.has(dep)) {
        dfs(dep, [...stack, dep]);
      }
    }
    state.set(node, 'visited');
  };

  for (const key of graph.keys()) {
    if (!state.has(key)) dfs(key, [key]);
  }
  return cycleErrors;
}

/**
 * Validates that a plan covers all mandatory requirements with concrete criteria, valid requirement references,
 * verification methods, artifacts/targetFiles, and acyclic dependencies.
 */
export function validatePlanAgainstBrief(
  brief: ProjectBriefSpec,
  tasks: readonly StructuredPlanTaskInput[]
): PlanValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!brief.sourceComplete) {
    errors.push('Project brief source content is incomplete or empty.');
  }

  if (!Array.isArray(tasks) || tasks.length === 0) {
    errors.push('Plan must contain at least one concrete task.');
  }

  const knownReqIds = new Set(brief.requirements.map((r) => r.id));
  const taskKeys = new Set<string>();
  const duplicateKeys = new Set<string>();
  const coveredReqs = new Set<string>();
  const testExpectations = new Set<string>();

  for (const task of tasks) {
    const key = String(task.taskKey ?? '').trim();
    if (!key) {
      errors.push('Every planned task must include a non-empty taskKey.');
    } else if (taskKeys.has(key)) {
      duplicateKeys.add(key);
    } else {
      taskKeys.add(key);
    }

    const reqIds = Array.isArray(task.requirementIds)
      ? task.requirementIds.map((r) => String(r ?? '').trim()).filter(Boolean)
      : [];
    if (reqIds.length === 0) {
      errors.push(`Task "${key || task.title}" must reference at least one requirement_id from the project brief.`);
    }
    for (const rid of reqIds) {
      if (!knownReqIds.has(rid)) {
        errors.push(`Task "${key || task.title}" references unknown requirement ID "${rid}".`);
      } else {
        coveredReqs.add(rid);
      }
    }

    const cleanCriteria = stripInternalPlanTags(Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : []);
    if (cleanCriteria.length === 0) {
      errors.push(`Task "${key || task.title}" has empty acceptance criteria.`);
    } else if (cleanCriteria.every((c) => GENERIC_CRITERIA_RE.test(c))) {
      errors.push(`Task "${key || task.title}" uses generic catch-all acceptance criteria without specific checks.`);
    } else {
      for (const c of cleanCriteria) {
        testExpectations.add(c);
      }
    }

    const vMethod = String(task.verificationMethod ?? '').trim();
    if (!vMethod) {
      errors.push(`Task "${key || task.title}" must declare a verification_method.`);
    }

    const artifacts = Array.isArray(task.artifacts) ? task.artifacts.filter((a) => String(a ?? '').trim()) : [];
    const targets = Array.isArray(task.targetFiles) ? task.targetFiles.filter((f) => String(f ?? '').trim()) : [];
    if (artifacts.length === 0 && targets.length === 0) {
      errors.push(`Task "${key || task.title}" must list expected artifacts or target_files.`);
    }
  }

  for (const dup of duplicateKeys) {
    errors.push(`Duplicate task ID "${dup}" in plan.`);
  }

  for (const task of tasks) {
    for (const dep of Array.isArray(task.dependsOn) ? task.dependsOn : []) {
      const cleanDep = String(dep ?? '').trim();
      if (!cleanDep) continue;
      if (cleanDep === task.taskKey) {
        errors.push(`Task "${task.taskKey}" cannot depend on itself.`);
      } else if (!taskKeys.has(cleanDep)) {
        errors.push(`Task "${task.taskKey}" depends on unknown task ID "${cleanDep}".`);
      }
    }
  }

  errors.push(...detectDependencyCycles(tasks));

  const missingMandatoryIds = brief.mandatoryIds.filter((id) => !coveredReqs.has(id));
  if (missingMandatoryIds.length > 0) {
    errors.push(
      `Plan omits ${missingMandatoryIds.length} mandatory requirement(s): ${missingMandatoryIds.join(', ')}.`
    );
  }

  const missingOptionalIds = brief.optionalIds.filter((id) => !coveredReqs.has(id));
  if (missingOptionalIds.length > 0) {
    warnings.push(`Optional requirement(s) excluded from plan: ${missingOptionalIds.join(', ')}.`);
  }

  const bySection = new Map<string, { section: string; totalMandatory: number; coveredMandatory: number; missingIds: string[] }>();
  for (const req of brief.requirements) {
    if (!req.mandatory) continue;
    const entry = bySection.get(req.section) ?? {
      section: req.section,
      totalMandatory: 0,
      coveredMandatory: 0,
      missingIds: []
    };
    entry.totalMandatory += 1;
    if (coveredReqs.has(req.id)) {
      entry.coveredMandatory += 1;
    } else {
      entry.missingIds.push(req.id);
    }
    bySection.set(req.section, entry);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    moduleCoverage: Array.from(bySection.values()),
    coveredRequirementIds: Array.from(coveredReqs),
    missingMandatoryIds,
    optionalRequirementIds: [...brief.optionalIds],
    testExpectations: Array.from(testExpectations)
  };
}

