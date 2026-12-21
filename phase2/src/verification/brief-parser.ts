import { createHash } from 'node:crypto';

export type RequirementCategory =
  | 'backend'
  | 'ui'
  | 'security'
  | 'tests'
  | 'delivery'
  | 'general';

export type VerificationMethod =
  | 'http_api_and_db_restart'
  | 'browser_dom_and_a11y'
  | 'security_static_and_runtime'
  | 'automated_test_suite'
  | 'artifact_and_command'
  | 'deterministic_or_review';

export type RequirementKind =
  | 'functional'
  | 'technical'
  | 'acceptance'
  | 'environmental'
  | 'security'
  | 'optional'
  | 'structural-heading';

export interface ParsedRequirement {
  id: string;
  title: string;
  sourceText: string;
  section: string;
  mandatory: boolean;
  optional: boolean;
  isConstraint: boolean;
  category: RequirementCategory;
  verificationMethod: VerificationMethod;
  /** Explicit classification separating functional/technical/acceptance from environmental/security policies & headings. */
  requirementKind?: RequirementKind;
}

export interface ProjectBriefInput {
  projectId?: string;
  name: string;
  description: string;
  rawFeatures?: string;
  featuresList?: string[];
  projectTypes?: string[];
  projectType?: string;
  languages?: string;
  instructions?: string;
  targetDurationMinutes?: number;
  revision?: number;
}

export interface ProjectBriefSpec {
  version: number;
  projectId?: string;
  name: string;
  goalSummary: string;
  description: string;
  rawFeatures: string;
  projectTypes: string[];
  languages: string;
  instructions: string;
  targetDurationMinutes: number;
  revision: number;
  hash: string;
  sourceComplete: boolean;
  requirements: ParsedRequirement[];
  mandatoryIds: string[];
  optionalIds: string[];
  constraints: string[];
}

export interface BriefSectionChunk {
  index: number;
  sectionTitle: string;
  requirementIds: string[];
  text: string;
}

export interface BriefChunkManifest {
  briefHash: string;
  revision: number;
  totalMandatoryIds: string[];
  chunks: BriefSectionChunk[];
}

const SECTION_HEADING_RE = /^(?:#{1,4}\s*(.+)|([A-Za-z0-9 &/+_(),.-]{2,96}):\s*)$/;
const MODULE_HEADING_RE = /^(?:MODULE|SECTION|PHASE|PART|CHAPTER)\s+\d+\s*[—–\-:]\s*(.+)$/i;
const STRUCTURAL_UPPER_HEADING_RE =
  /^(?:DEVELOPMENT INSTRUCTIONS|DESIGN REQUIREMENTS|BUSINESS RULES|DEMONSTRATION DATA|DEMO DATA|PLANNING AND VERIFICATION|SECURITY REQUIREMENTS|NON-FUNCTIONAL REQUIREMENTS|FUNCTIONAL REQUIREMENTS|ACCEPTANCE CRITERIA|CORE FEATURES|USER ROLES|DATABASE SCHEMA|API ENDPOINTS|TECH STACK|TECHNOLOGY STACK|PROJECT OVERVIEW|ARCHITECTURE|CONSTRAINTS|NEGATIVE CONSTRAINTS|OPTIONAL FEATURES|TESTING REQUIREMENTS|DEPLOYMENT NOTES|GETTING STARTED)\s*:?\s*$/i;
const BULLET_PREFIX_RE = /^\s*(?:[-*+•]|\d+[.)]|\[[ xX]?\])\s+(.*)$/;
const INLINE_NUMBERED_SPLIT_RE = /(?=(?:^|\s)\d+[.)]\s+)/;

const OPTIONAL_SIGNAL_RE =
  /\b(?:optional|nice[- ]to[- ]have|if supported|stretch goal|if time permits|bonus feature)\b/i;
const CONSTRAINT_SIGNAL_RE =
  /\b(?:never request real|never collect|never ask for|never store|must never|must not|do not (?:ask|collect|store|request|send|charge|use|persist|expose|accept)|cannot request|prohibit(?:ed)?|forbid(?:den)?|exclude|without external api keys?|no external api keys?|local-only|offline-only|simulated only|demo mode only|must remain safe)\b/i;
const EXPLICIT_CLIENT_ONLY_RE =
  /\b(?:client[- ]only|browser[- ]only|frontend[- ]only|ui[- ]only|static\s+(?:page|demo|site|html|app)|in[- ]memory(?:\s+only)?|local[- ]?storage(?:\s+only)?|session[- ]?storage(?:\s+only)?|no\s+(?:backend|server|database)|without\s+(?:a\s+)?(?:backend|server|database))\b/i;
const CORE_BACKEND_SIGNAL_RE =
  /\b(?:rest|api|endpoint|route|routes|sqlite|sql|database|db|server|backend|postgres|express|fastify|migration|persist(?:ence|ent)?\s+across\s+restart|server[- ]backed|server[- ]calculated)\b/i;
const IMPLICIT_STATEFUL_BACKEND_RE =
  /\b(?:order|orders|cart|checkout|stock|inventory|auth|authentication|login|role|rbac|admin|session|persist)\b/i;
const UI_BROWSER_SIGNAL_RE =
  /\b(?:ui|page|pages|homepage|storefront|product detail|comparison|wishlist|responsive|mobile|animation|accessibility|a11y|wcag|aria|keyboard|reduced[- ]motion|prefers-reduced-motion|browser|dom|layout|modal|wizard)\b/i;
const SECURITY_SIGNAL_RE =
  /\b(?:card credentials?|payment credentials?|credit card|cvv|cvc|pci|security|xss|csrf|rbac|role boundary|unauthorized|sanitize|rls|permission|auth boundary)\b/i;
const TEST_SIGNAL_RE =
  /\b(?:quality tests?|unit tests?|integration tests?|e2e|end-to-end|playwright|vitest|jest|node --test|test suite|automated tests?|regression tests?)\b/i;
const DELIVERY_SIGNAL_RE =
  /\b(?:final delivery|delivery report|zip|startup instructions|readme|handoff)\b/i;

function classifyRequirement(
  text: string,
  section: string,
  projectWideClientOnly = false
): { category: RequirementCategory; verificationMethod: VerificationMethod; isConstraint: boolean; optional: boolean } {
  const combined = `${section} ${text}`;
  const isConstraint =
    CONSTRAINT_SIGNAL_RE.test(combined) ||
    /\b(?:constraints?|exclusions?|rules?|safety)\b/i.test(section);
  const optional = !isConstraint && (OPTIONAL_SIGNAL_RE.test(text) || /^optional\b/i.test(section));

  if (SECURITY_SIGNAL_RE.test(combined) || isConstraint) {
    return {
      category: 'security',
      verificationMethod: 'security_static_and_runtime',
      isConstraint,
      optional
    };
  }
  const hasExplicitBackend = CORE_BACKEND_SIGNAL_RE.test(combined);
  const isExplicitClientOnly =
    EXPLICIT_CLIENT_ONLY_RE.test(combined) || (projectWideClientOnly && !hasExplicitBackend);
  if (hasExplicitBackend || (!isExplicitClientOnly && IMPLICIT_STATEFUL_BACKEND_RE.test(combined))) {
    return {
      category: 'backend',
      verificationMethod: 'http_api_and_db_restart',
      isConstraint,
      optional
    };
  }
  if (TEST_SIGNAL_RE.test(combined)) {
    return {
      category: 'tests',
      verificationMethod: 'automated_test_suite',
      isConstraint,
      optional
    };
  }
  if (DELIVERY_SIGNAL_RE.test(combined)) {
    return {
      category: 'delivery',
      verificationMethod: 'artifact_and_command',
      isConstraint,
      optional
    };
  }
  if (
    UI_BROWSER_SIGNAL_RE.test(combined) ||
    (isExplicitClientOnly && IMPLICIT_STATEFUL_BACKEND_RE.test(combined))
  ) {
    return {
      category: 'ui',
      verificationMethod: 'browser_dom_and_a11y',
      isConstraint,
      optional
    };
  }
  return {
    category: 'general',
    verificationMethod: 'deterministic_or_review',
    isConstraint,
    optional
  };
}

function summarizeTitle(text: string): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= 96) return trimmed;
  return `${trimmed.slice(0, 93).trimEnd()}...`;
}

export function normalizeBriefText(raw: unknown): string {
  return String(raw ?? '').replace(/\r\n?/g, '\n').trim();
}

/**
 * Splits multiline project briefs into structured items by sections and bullets,
 * NEVER breaking inside commas (e.g. "Add, remove and update quantities.").
 */
export function parseRawBriefEntries(
  rawText: string,
  defaultSection = 'Requirements'
): Array<{ section: string; text: string }> {
  const normalized = normalizeBriefText(rawText);
  if (!normalized) return [];

  const entries: Array<{ section: string; text: string }> = [];
  const lines = normalized.split('\n');
  let currentSection = defaultSection;
  let pending: { section: string; text: string } | null = null;

  const flushPending = () => {
    if (pending && pending.text.trim()) {
      entries.push({ section: pending.section, text: pending.text.replace(/\s+/g, ' ').trim() });
    }
    pending = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushPending();
      continue;
    }

    // Skip formatting dividers, code fences, and punctuation-only fragments.
    if (/^(?:[-=_*~`]{3,}|```.*)$/.test(trimmed) || !/[A-Za-z0-9]/.test(trimmed)) {
      flushPending();
      continue;
    }

    const boldHeadingMatch = /^(?:\*\*|__)([A-Za-z0-9 &/+_(),.:—–-]{2,96}?)(?:\*\*|__)\s*:?\s*$/.exec(trimmed);
    if (boldHeadingMatch) {
      flushPending();
      currentSection = boldHeadingMatch[1].replace(/:\s*$/, '').trim() || defaultSection;
      continue;
    }

    const moduleHeadingMatch = MODULE_HEADING_RE.exec(trimmed);
    if (moduleHeadingMatch && !BULLET_PREFIX_RE.test(trimmed)) {
      flushPending();
      currentSection = trimmed.replace(/:\s*$/, '').trim() || defaultSection;
      continue;
    }

    if (STRUCTURAL_UPPER_HEADING_RE.test(trimmed) && !BULLET_PREFIX_RE.test(trimmed)) {
      flushPending();
      currentSection = trimmed.replace(/:\s*$/, '').trim() || defaultSection;
      continue;
    }

    const headingMatch = SECTION_HEADING_RE.exec(trimmed);
    if (headingMatch && !BULLET_PREFIX_RE.test(trimmed)) {
      flushPending();
      currentSection = (headingMatch[1] || headingMatch[2] || defaultSection).trim();
      continue;
    }

    const bulletMatch = BULLET_PREFIX_RE.exec(rawLine);
    if (bulletMatch) {
      flushPending();
      pending = { section: currentSection, text: bulletMatch[1].trim() };
      continue;
    }

    const isIndented = /^\s{2,}/.test(rawLine);
    const startsContinuation = /^[,.;:)\]]|^(?:and|or|with|including|without)\b/i.test(trimmed);
    if (pending && (isIndented || startsContinuation)) {
      pending.text = `${pending.text} ${trimmed}`;
      continue;
    }

    flushPending();
    if (/\d+[.)]\s+/.test(trimmed) && INLINE_NUMBERED_SPLIT_RE.test(trimmed)) {
      const parts = trimmed
        .split(INLINE_NUMBERED_SPLIT_RE)
        .map((p) => p.replace(/^\s*\d+[.)]\s+/, '').trim())
        .filter(Boolean);
      for (const p of parts) {
        entries.push({ section: currentSection, text: p });
      }
    } else {
      pending = { section: currentSection, text: trimmed };
    }
  }
  flushPending();
  return entries;
}

export function computeBriefHash(payload: {
  name: string;
  description: string;
  rawFeatures: string;
  projectTypes: string[];
  languages: string;
  instructions: string;
  targetDurationMinutes: number;
}): string {
  const canonical = JSON.stringify({
    name: normalizeBriefText(payload.name),
    description: normalizeBriefText(payload.description),
    rawFeatures: normalizeBriefText(payload.rawFeatures),
    projectTypes: Array.isArray(payload.projectTypes) ? payload.projectTypes.map((p) => String(p).trim()) : [],
    languages: normalizeBriefText(payload.languages),
    instructions: normalizeBriefText(payload.instructions),
    targetDurationMinutes: Math.max(0, Math.round(Number(payload.targetDurationMinutes ?? 0) || 0))
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function buildContentStableReqId(section: string, sourceText: string, seenCounts: Map<string, number>): string {
  const norm = `${section.trim().toLowerCase()}\n${sourceText.replace(/\s+/g, ' ').trim().toLowerCase()}`;
  const digest = createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 8);
  const baseId = `REQ-${digest}`;
  const prevCount = seenCounts.get(baseId) ?? 0;
  seenCounts.set(baseId, prevCount + 1);
  return prevCount === 0 ? baseId : `${baseId}-${prevCount + 1}`;
}

export function parseProjectBrief(input: ProjectBriefInput): ProjectBriefSpec {
  const name = normalizeBriefText(input.name) || 'Untitled Project';
  const description = normalizeBriefText(input.description);
  const explicitList = Array.isArray(input.featuresList)
    ? input.featuresList.map((item) => normalizeBriefText(item)).filter(Boolean)
    : [];
  const rawFeatures =
    normalizeBriefText(input.rawFeatures) ||
    (explicitList.length > 0 ? explicitList.map((item) => `- ${item}`).join('\n') : '');
  const projectTypes = Array.from(
    new Set(
      [
        ...(Array.isArray(input.projectTypes) ? input.projectTypes : []),
        ...(input.projectType ? [input.projectType] : [])
      ]
        .map((t) => String(t ?? '').trim())
        .filter(Boolean)
    )
  );
  const languages = normalizeBriefText(input.languages);
  const instructions = normalizeBriefText(input.instructions);
  const targetDurationMinutes = Math.max(0, Math.round(Number(input.targetDurationMinutes ?? 0) || 0));

  const parsedEntries: Array<{ section: string; text: string }> = [];
  if (rawFeatures) {
    parsedEntries.push(...parseRawBriefEntries(rawFeatures, 'Features'));
  } else if (explicitList.length > 0) {
    for (const item of explicitList) {
      parsedEntries.push({ section: 'Features', text: item });
    }
  }

  if (instructions) {
    const instEntries = parseRawBriefEntries(instructions, 'Constraints & Instructions');
    for (const item of instEntries) {
      if (!parsedEntries.some((existing) => existing.text === item.text)) {
        parsedEntries.push(item);
      }
    }
  }

  if (parsedEntries.length === 0 && description) {
    parsedEntries.push({ section: 'Core Goal', text: description });
  }

  const projectScopeText = `${description}\n${instructions}`;
  const projectWideClientOnly =
    EXPLICIT_CLIENT_ONLY_RE.test(projectScopeText) && !CORE_BACKEND_SIGNAL_RE.test(projectScopeText);

  const seenIdCounts = new Map<string, number>();
  const requirements: ParsedRequirement[] = parsedEntries.map((entry) => {
    const cls = classifyRequirement(entry.text, entry.section, projectWideClientOnly);
    const requirementKind = classifyRequirementKind(entry.text, entry.section, cls);
    return {
      id: buildContentStableReqId(entry.section, entry.text, seenIdCounts),
      title: summarizeTitle(entry.text),
      sourceText: entry.text,
      section: entry.section,
      mandatory: !cls.optional,
      optional: cls.optional,
      isConstraint: cls.isConstraint,
      category: cls.category,
      verificationMethod: cls.verificationMethod,
      requirementKind
    };
  });

  const mandatoryIds = requirements.filter((r) => r.mandatory).map((r) => r.id);
  const optionalIds = requirements.filter((r) => r.optional).map((r) => r.id);
  const constraints = requirements.filter((r) => r.isConstraint).map((r) => r.sourceText);

  const hash = computeBriefHash({
    name,
    description,
    rawFeatures,
    projectTypes,
    languages,
    instructions,
    targetDurationMinutes
  });

  const goalSummary = `${name}: ${description || rawFeatures}`.replace(/\s+/g, ' ').trim().slice(0, 500);
  const sourceComplete = Boolean(name && (description.length > 0 || requirements.length > 0) && requirements.length > 0);

  return {
    version: 2,
    projectId: input.projectId,
    name,
    goalSummary,
    description,
    rawFeatures,
    projectTypes,
    languages,
    instructions,
    targetDurationMinutes,
    revision: Math.max(1, Number(input.revision ?? 1) || 1),
    hash,
    sourceComplete,
    requirements,
    mandatoryIds,
    optionalIds,
    constraints
  };
}

/**
 * Splits a long brief into section-aligned bounded chunks with a manifest of all covered requirement IDs.
 */
export function buildBoundedBriefChunks(
  brief: ProjectBriefSpec,
  maxChunkChars = 3000
): BriefChunkManifest {
  const bySection = new Map<string, ParsedRequirement[]>();
  for (const req of brief.requirements) {
    const list = bySection.get(req.section) ?? [];
    list.push(req);
    bySection.set(req.section, list);
  }

  const chunks: BriefSectionChunk[] = [];
  let idx = 1;
  for (const [sectionTitle, reqs] of bySection.entries()) {
    let currentReqs: ParsedRequirement[] = [];
    let currentText = `## ${sectionTitle}\n`;

    for (const req of reqs) {
      const line = `- [${req.id}] (${req.mandatory ? 'MANDATORY' : 'OPTIONAL'}${req.isConstraint ? ', CONSTRAINT' : ''}) ${req.sourceText}\n`;
      if (currentReqs.length > 0 && currentText.length + line.length > maxChunkChars) {
        chunks.push({
          index: idx++,
          sectionTitle,
          requirementIds: currentReqs.map((r) => r.id),
          text: currentText.trimEnd()
        });
        currentReqs = [];
        currentText = `## ${sectionTitle} (cont.)\n`;
      }
      currentReqs.push(req);
      currentText += line;
    }

    if (currentReqs.length > 0) {
      chunks.push({
        index: idx++,
        sectionTitle,
        requirementIds: currentReqs.map((r) => r.id),
        text: currentText.trimEnd()
      });
    }
  }

  return {
    briefHash: brief.hash,
    revision: brief.revision,
    totalMandatoryIds: [...brief.mandatoryIds],
    chunks
  };
}

export function verifyManifestCompleteness(
  brief: ProjectBriefSpec,
  coveredIds: readonly string[]
): { complete: boolean; missingMandatoryIds: string[]; missingAllIds: string[] } {
  const covered = new Set(coveredIds.map((id) => id.trim()));
  const missingMandatoryIds = brief.mandatoryIds.filter((id) => !covered.has(id));
  const missingAllIds = brief.requirements.map((r) => r.id).filter((id) => !covered.has(id));
  return {
    complete: missingMandatoryIds.length === 0,
    missingMandatoryIds,
    missingAllIds
  };
}

export interface BriefReconciliationMapping {
  legacyId: string;
  currentId: string | null;
  status: 'exact-id-match' | 'remapped-by-text' | 'ambiguous-match' | 'heading-reclassified' | 'missing-in-current';
  legacySection: string;
  currentSection?: string;
  sourceText: string;
  candidateCurrentIds?: string[];
}

export interface BriefReconciliationPreview {
  readOnly: true;
  requiresApproval: true;
  briefHash: string;
  safeToApply: boolean;
  mappings: BriefReconciliationMapping[];
  addedRequirementIds: string[];
  missingMandatoryLegacyIds: string[];
  reclassifiedHeadingLegacyIds: string[];
  ambiguousLegacyIds: string[];
}

function normalizeMatchText(raw: string): string {
  return String(raw ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function isStructuralHeadingText(raw: string): boolean {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || BULLET_PREFIX_RE.test(trimmed)) return false;
  return MODULE_HEADING_RE.test(trimmed) || STRUCTURAL_UPPER_HEADING_RE.test(trimmed);
}

function isLegacyStructuralHeadingText(raw: string): boolean {
  return isStructuralHeadingText(raw);
}

/**
 * Produces a read-only compatibility & reconciliation preview between legacy persisted
 * requirements (e.g., parser v1 where structural headings leaked into requirement lists)
 * and a newly parsed brief spec. Never mutates historical records, tasks, reports, or billing.
 */
export function reconcileBriefVersions(
  legacyRequirements: ReadonlyArray<{ id: string; section?: string; sourceText: string; mandatory?: boolean }>,
  currentBrief: ProjectBriefSpec
): BriefReconciliationPreview {
  const currentById = new Map(currentBrief.requirements.map((r) => [r.id, r]));
  const currentByText = new Map<string, ParsedRequirement[]>();
  for (const req of currentBrief.requirements) {
    const key = normalizeMatchText(req.sourceText);
    const list = currentByText.get(key) ?? [];
    list.push(req);
    currentByText.set(key, list);
  }

  const matchedCurrentIds = new Set<string>();
  const mappings: BriefReconciliationMapping[] = [];
  const missingMandatoryLegacyIds: string[] = [];
  const reclassifiedHeadingLegacyIds: string[] = [];
  const ambiguousLegacyIds: string[] = [];

  for (const legacy of legacyRequirements) {
    const legacySection = String(legacy.section ?? '');
    if (currentById.has(legacy.id)) {
      const cur = currentById.get(legacy.id)!;
      matchedCurrentIds.add(cur.id);
      mappings.push({
        legacyId: legacy.id,
        currentId: cur.id,
        status: 'exact-id-match',
        legacySection,
        currentSection: cur.section,
        sourceText: legacy.sourceText
      });
      continue;
    }

    const candidates = (currentByText.get(normalizeMatchText(legacy.sourceText)) ?? []).filter(
      (c) => !matchedCurrentIds.has(c.id)
    );
    if (candidates.length > 1) {
      ambiguousLegacyIds.push(legacy.id);
      mappings.push({
        legacyId: legacy.id,
        currentId: null,
        status: 'ambiguous-match',
        legacySection,
        sourceText: legacy.sourceText,
        candidateCurrentIds: candidates.map((c) => c.id)
      });
      continue;
    }
    if (candidates.length === 1) {
      const matched = candidates[0];
      matchedCurrentIds.add(matched.id);
      mappings.push({
        legacyId: legacy.id,
        currentId: matched.id,
        status: 'remapped-by-text',
        legacySection,
        currentSection: matched.section,
        sourceText: legacy.sourceText
      });
      continue;
    }

    if (isLegacyStructuralHeadingText(legacy.sourceText)) {
      reclassifiedHeadingLegacyIds.push(legacy.id);
      mappings.push({
        legacyId: legacy.id,
        currentId: null,
        status: 'heading-reclassified',
        legacySection,
        sourceText: legacy.sourceText
      });
      continue;
    }

    if (legacy.mandatory !== false) {
      missingMandatoryLegacyIds.push(legacy.id);
    }
    mappings.push({
      legacyId: legacy.id,
      currentId: null,
      status: 'missing-in-current',
      legacySection,
      sourceText: legacy.sourceText
    });
  }

  const addedRequirementIds = currentBrief.requirements
    .filter((r) => !matchedCurrentIds.has(r.id))
    .map((r) => r.id);

  return {
    readOnly: true,
    requiresApproval: true,
    briefHash: currentBrief.hash,
    safeToApply: missingMandatoryLegacyIds.length === 0 && ambiguousLegacyIds.length === 0,
    mappings,
    addedRequirementIds,
    missingMandatoryLegacyIds,
    reclassifiedHeadingLegacyIds,
    ambiguousLegacyIds
  };
}

export const WORKSPACE_BOUNDARY_CONSTRAINT_RE =
  /\b(?:do not modify devbridge|never modify devbridge|unrelated project folders?)\b/i;

export const EXTERNAL_POLICY_CONSTRAINT_RE =
  /\b(?:devbridge supabase|do not deploy publicly|never deploy publicly)\b/i;

const ACCEPTANCE_SIGNAL_RE =
  /\b(?:acceptance criteria|given\b.+\bwhen\b.+\bthen\b|must pass|verify that|ensure that|assert that|returning json|returns http)\b/i;

export function classifyRequirementKind(
  text: string,
  section: string,
  cls: { optional: boolean; isConstraint: boolean; category: RequirementCategory }
): RequirementKind {
  if (isStructuralHeadingText(text)) return 'structural-heading';
  if (cls.optional) return 'optional';
  if (WORKSPACE_BOUNDARY_CONSTRAINT_RE.test(text) || EXTERNAL_POLICY_CONSTRAINT_RE.test(text)) {
    return 'environmental';
  }
  if (cls.category === 'security' || /\b(?:payment credential|card|cvv|cvc|secret|api key|auth token|rbac|permission|sanitize|parameterized quer)/i.test(text)) {
    return 'security';
  }
  if (/acceptance/i.test(section) || ACCEPTANCE_SIGNAL_RE.test(text)) {
    return 'acceptance';
  }
  if (cls.category === 'backend' || cls.category === 'tests' || cls.category === 'delivery') {
    return 'technical';
  }
  return 'functional';
}

export interface UnsupportedMandatoryCheck {
  requirementId: string;
  sourceText: string;
  kind: 'workspace-containment-unverified' | 'external-policy-unverified';
  reason: string;
}

export interface ExecutionPolicyCapabilities {
  osSandboxAvailable?: boolean;
  networkPolicyEnforced?: boolean;
}

/**
 * Shared eligibility check detecting mandatory task requirements that the local
 * unified backend cannot independently verify right now. Prevents issuing new
 * billable recovery grants or worker claims for unverifiable checks.
 *
 * When genuine OS-level preventive workspace isolation (AppContainer) is verified
 * available (`capabilities.osSandboxAvailable === true`), workspace-boundary
 * requirements are eligible for protected execution instead of being blocked.
 */
export function detectUnsupportedMandatoryChecks(
  task: Record<string, unknown>,
  briefSpec?: ProjectBriefSpec | null,
  capabilities?: ExecutionPolicyCapabilities
): UnsupportedMandatoryCheck[] {
  if (!briefSpec || !Array.isArray(briefSpec.requirements)) return [];
  const reqIds = Array.isArray(task.requirement_ids)
    ? (task.requirement_ids as unknown[]).map((id) => String(id ?? '').trim()).filter(Boolean)
    : [];
  if (reqIds.length === 0) return [];
  const byId = new Map(briefSpec.requirements.map((r) => [r.id, r]));
  const unsupported: UnsupportedMandatoryCheck[] = [];
  for (const rid of reqIds) {
    const req = byId.get(rid);
    if (!req || req.mandatory === false) continue;
    const text = String(req.sourceText ?? '');
    if (EXTERNAL_POLICY_CONSTRAINT_RE.test(text)) {
      if (capabilities?.networkPolicyEnforced === true) continue;
      unsupported.push({
        requirementId: rid,
        sourceText: text,
        kind: 'external-policy-unverified',
        reason:
          'UNVERIFIED: External environment policy constraint (deployment/Supabase) cannot be independently verified inside the local workspace. Task remains blocked to prevent unnecessary charges.'
      });
    } else if (WORKSPACE_BOUNDARY_CONSTRAINT_RE.test(text)) {
      if (capabilities?.osSandboxAvailable === true) continue;
      unsupported.push({
        requirementId: rid,
        sourceText: text,
        kind: 'workspace-containment-unverified',
        reason:
          'UNVERIFIED: No independently enforced OS/sandbox containment audit mechanism is available to certify this mandatory boundary requirement. Worker self-attestation is rejected, so a billable attempt is blocked.'
      });
    }
  }
  return unsupported;
}
