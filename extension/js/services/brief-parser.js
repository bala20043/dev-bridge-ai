(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const SECTION_HEADING_RE = /^(?:#{1,4}\s*(.+)|([A-Za-z0-9 &/+_(),.-]{2,96}):\s*)$/;
  const BULLET_PREFIX_RE = /^\s*(?:[-*+•]|\d+[.)]|\[[ xX]?\])\s+(.*)$/;
  const INLINE_NUMBERED_SPLIT_RE = /(?=(?:^|\s)\d+[.)]\s+)/;
  const OPTIONAL_SIGNAL_RE = /\b(?:optional|nice[- ]to[- ]have|if supported|stretch goal|if time permits|bonus feature)\b/i;
  const CONSTRAINT_SIGNAL_RE = /\b(?:never request real|must never|must not|do not ask for|do not store|never store|prohibit|exclude|without external api keys|no external api key|local-only|offline-only|simulated only|demo mode only|must remain safe)\b/i;
  const BACKEND_SIGNAL_RE = /\b(?:rest|api|endpoint|route|routes|sqlite|sql|database|db|server|backend|postgres|order|orders|cart|checkout|stock|inventory|auth|authentication|login|role|rbac|admin|session|migration|persist)\b/i;
  const UI_SIGNAL_RE = /\b(?:ui|page|pages|homepage|storefront|product detail|comparison|wishlist|responsive|mobile|animation|accessibility|a11y|wcag|aria|keyboard|reduced[- ]motion|prefers-reduced-motion|browser|dom|layout|modal|wizard)\b/i;
  const SECURITY_SIGNAL_RE = /\b(?:card credentials|credit card|cvv|pci|security|xss|csrf|rbac|role boundary|unauthorized|sanitize|rls|permission|auth boundary)\b/i;

  function parseRawEntries(rawText, defaultSection) {
    const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
    if (!normalized) return [];
    const lines = normalized.split('\n');
    const entries = [];
    let currentSection = defaultSection || 'Features';
    let pending = null;

    const flush = () => {
      if (pending && pending.text.trim()) {
        entries.push({ section: pending.section, text: pending.text.replace(/\s+/g, ' ').trim() });
      }
      pending = null;
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        flush();
        continue;
      }

      const headingMatch = SECTION_HEADING_RE.exec(trimmed);
      if (headingMatch && !BULLET_PREFIX_RE.test(trimmed)) {
        flush();
        currentSection = (headingMatch[1] || headingMatch[2] || currentSection).trim();
        continue;
      }

      const bulletMatch = BULLET_PREFIX_RE.exec(rawLine);
      if (bulletMatch) {
        flush();
        pending = { section: currentSection, text: bulletMatch[1].trim() };
        continue;
      }

      const isIndented = /^\s{2,}/.test(rawLine);
      const startsContinuation = /^[,.;:)\]]|^(?:and|or|with|including|without)\b/i.test(trimmed);
      if (pending && (isIndented || startsContinuation)) {
        pending.text = `${pending.text} ${trimmed}`;
        continue;
      }

      flush();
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
    flush();
    return entries;
  }

  function simpleStableHash(str) {
    // Synchronous FNV-1a 64-bit hex fallback + length marker when async subtle digest is not awaited
    let h1 = 0x811c9dc5;
    let h2 = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= c ^ (i & 0xff);
      h2 = Math.imul(h2, 0x01000193);
    }
    return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${str.length}`;
  }

  function classifyEntry(text, section) {
    const combined = `${section} ${text}`;
    const isConstraint =
      CONSTRAINT_SIGNAL_RE.test(combined) || /\b(?:constraints?|exclusions?|rules?|safety)\b/i.test(section);
    const optional = !isConstraint && (OPTIONAL_SIGNAL_RE.test(text) || /^optional\b/i.test(section));
    let category = 'general';
    let verificationMethod = 'deterministic_or_review';
    if (SECURITY_SIGNAL_RE.test(combined) || isConstraint) {
      category = 'security';
      verificationMethod = 'security_static_and_runtime';
    } else if (BACKEND_SIGNAL_RE.test(combined)) {
      category = 'backend';
      verificationMethod = 'http_api_and_db_restart';
    } else if (UI_SIGNAL_RE.test(combined)) {
      category = 'ui';
      verificationMethod = 'browser_dom_and_a11y';
    }
    return { category, verificationMethod, isConstraint, optional };
  }

  function parseProjectBrief(input) {
    const name = String(input && input.name ? input.name : '').trim() || 'Untitled Project';
    const description = String(input && input.description ? input.description : '').trim();
    const featuresArray = Array.isArray(input && input.featuresList)
      ? input.featuresList.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const rawFeatures =
      String(input && input.rawFeatures ? input.rawFeatures : '').trim() ||
      (featuresArray.length ? featuresArray.map((x) => `- ${x}`).join('\n') : '');
    const instructions = String(input && input.instructions ? input.instructions : '').trim();
    const languages = String(input && input.languages ? input.languages : '').trim();
    const projectTypes = Array.from(
      new Set(
        []
          .concat(Array.isArray(input && input.projectTypes) ? input.projectTypes : [])
          .concat(input && input.projectType ? [input.projectType] : [])
          .map((x) => String(x || '').trim())
          .filter(Boolean)
      )
    );
    const targetDurationMinutes = Math.max(0, Math.round(Number((input && input.targetDurationMinutes) || 0)));

    const entries = rawFeatures
      ? parseRawEntries(rawFeatures, 'Features')
      : featuresArray.map((item) => ({ section: 'Features', text: item }));
    if (instructions) {
      for (const inst of parseRawEntries(instructions, 'Constraints & Instructions')) {
        if (!entries.some((e) => e.text === inst.text)) entries.push(inst);
      }
    }
    if (!entries.length && description) {
      entries.push({ section: 'Core Goal', text: description });
    }

    const requirements = entries.map((entry, idx) => {
      const cls = classifyEntry(entry.text, entry.section);
      const sourceText = entry.text;
      return {
        id: `REQ-${String(idx + 1).padStart(3, '0')}`,
        title: sourceText.length <= 96 ? sourceText : `${sourceText.slice(0, 93).trimEnd()}...`,
        sourceText,
        section: entry.section,
        mandatory: !cls.optional,
        optional: cls.optional,
        isConstraint: cls.isConstraint,
        category: cls.category,
        verificationMethod: cls.verificationMethod
      };
    });

    const hash = simpleStableHash(
      JSON.stringify({ name, description, rawFeatures, projectTypes, languages, instructions, targetDurationMinutes })
    );

    return {
      version: 2,
      name,
      goalSummary: `${name}: ${description || rawFeatures}`.replace(/\s+/g, ' ').trim().slice(0, 500),
      description,
      rawFeatures,
      projectTypes,
      languages,
      instructions,
      targetDurationMinutes,
      revision: Math.max(1, Number((input && input.revision) || 1)),
      hash,
      sourceComplete: Boolean(name && (description || requirements.length) && requirements.length > 0),
      requirements,
      mandatoryIds: requirements.filter((r) => r.mandatory).map((r) => r.id),
      optionalIds: requirements.filter((r) => r.optional).map((r) => r.id),
      constraints: requirements.filter((r) => r.isConstraint).map((r) => r.sourceText)
    };
  }

  /**
   * Preserves commas inside requirements (unlike legacy `.split(/[\n,;]+/)`).
   */
  function extractRequirementStrings(rawFeatures) {
    return parseRawEntries(rawFeatures, 'Features').map((e) => e.text);
  }

  function analyzeLegacyProjectRequirements(project, tasks, reports) {
    const prjTasks = Array.isArray(tasks) ? tasks : [];
    const prjReports = Array.isArray(reports) ? reports : [];
    const brief = parseProjectBrief({
      name: project && project.name,
      description: project && project.description,
      rawFeatures: (project && (project.rawFeatures || project.features)) || '',
      featuresList: Array.isArray(project && project.requirements) ? project.requirements : [],
      instructions: project && project.instructions,
      projectTypes: project && project.projectTypes,
      projectType: project && project.projectType,
      languages: project && project.languages,
      targetDurationMinutes: project && project.targetDurationMinutes
    });

    const hasStructuredEvidence = prjReports.some(
      (r) => r && r.evidence && Array.isArray(r.evidence.requirementChecks)
    );
    const gaps = brief.requirements.filter((r) => r.mandatory).map((req) => ({
      id: req.id,
      title: req.title,
      section: req.section,
      category: req.category,
      verificationMethod: req.verificationMethod,
      status: hasStructuredEvidence ? 'UNVERIFIED' : 'UNKNOWN',
      reason: hasStructuredEvidence
        ? 'No current requirement-bound verification record found for this requirement.'
        : 'Legacy build lacks requirement-level evidence records; coverage is Unknown without touching original files.'
    }));

    return {
      readOnly: true,
      projectId: project && project.id,
      projectName: project && project.name,
      coverageStatus: hasStructuredEvidence ? 'GAPS_FOUND' : 'UNKNOWN_COVERAGE',
      totalMandatory: brief.mandatoryIds.length,
      totalTasks: prjTasks.length,
      gaps,
      proposedGapPlan: gaps.map((g, i) => ({
        taskKey: `GAP-${String(i + 1).padStart(3, '0')}`,
        title: `Verify ${g.id}: ${g.title}`,
        requirementIds: [g.id],
        verificationMethod: g.verificationMethod
      })),
      requiresExplicitConfirmation: true
    };
  }

  DevBridge.BriefParser = {
    parseRawEntries,
    parseProjectBrief,
    extractRequirementStrings,
    analyzeLegacyProjectRequirements
  };
})(window);
