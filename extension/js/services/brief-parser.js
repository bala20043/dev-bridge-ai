(function (global) {
  'use strict';

  const DevBridge = (global.DevBridge = global.DevBridge || {});

  const SECTION_HEADING_RE = /^(?:#{1,4}\s*(.+)|([A-Za-z0-9 &/+_(),.-]{2,96}):\s*)$/;
  const MODULE_HEADING_RE = /^(?:MODULE|SECTION|PHASE|PART|CHAPTER)\s+\d+\s*[—–\-:]\s*(.+)$/i;
  const STRUCTURAL_UPPER_HEADING_RE =
    /^(?:DEVELOPMENT INSTRUCTIONS|DESIGN REQUIREMENTS|BUSINESS RULES|DEMONSTRATION DATA|DEMO DATA|PLANNING AND VERIFICATION|SECURITY REQUIREMENTS|NON-FUNCTIONAL REQUIREMENTS|FUNCTIONAL REQUIREMENTS|ACCEPTANCE CRITERIA|CORE FEATURES|USER ROLES|DATABASE SCHEMA|API ENDPOINTS|TECH STACK|TECHNOLOGY STACK|PROJECT OVERVIEW|ARCHITECTURE|CONSTRAINTS|NEGATIVE CONSTRAINTS|OPTIONAL FEATURES|TESTING REQUIREMENTS|DEPLOYMENT NOTES|GETTING STARTED)\s*:?\s*$/i;
  const BULLET_PREFIX_RE = /^\s*(?:[-*+•]|\d+[.)]|\[[ xX]?\])\s+(.*)$/;
  const INLINE_NUMBERED_SPLIT_RE = /(?=(?:^|\s)\d+[.)]\s+)/;
  const OPTIONAL_SIGNAL_RE = /\b(?:optional|nice[- ]to[- ]have|if supported|stretch goal|if time permits|bonus feature)\b/i;
  const CONSTRAINT_SIGNAL_RE = /\b(?:never request real|never collect|never ask for|never store|must never|must not|do not (?:ask|collect|store|request|send|charge|use|persist|expose|accept)|cannot request|prohibit(?:ed)?|forbid(?:den)?|exclude|without external api keys?|no external api keys?|local-only|offline-only|simulated only|demo mode only|must remain safe)\b/i;
  const EXPLICIT_CLIENT_ONLY_RE = /\b(?:client[- ]only|browser[- ]only|frontend[- ]only|ui[- ]only|static\s+(?:page|demo|site|html|app)|in[- ]memory(?:\s+only)?|local[- ]?storage(?:\s+only)?|session[- ]?storage(?:\s+only)?|no\s+(?:backend|server|database)|without\s+(?:a\s+)?(?:backend|server|database))\b/i;
  const CORE_BACKEND_SIGNAL_RE = /\b(?:rest|api|endpoint|route|routes|sqlite|sql|database|db|server|backend|postgres|express|fastify|migration|persist(?:ence|ent)?\s+across\s+restart|server[- ]backed|server[- ]calculated)\b/i;
  const IMPLICIT_STATEFUL_BACKEND_RE = /\b(?:order|orders|cart|checkout|stock|inventory|auth|authentication|login|role|rbac|admin|session|persist)\b/i;
  const UI_SIGNAL_RE = /\b(?:ui|page|pages|homepage|storefront|product detail|comparison|wishlist|responsive|mobile|animation|accessibility|a11y|wcag|aria|keyboard|reduced[- ]motion|prefers-reduced-motion|browser|dom|layout|modal|wizard)\b/i;
  const SECURITY_SIGNAL_RE = /\b(?:card credentials?|payment credentials?|credit card|cvv|cvc|pci|security|xss|csrf|rbac|role boundary|unauthorized|sanitize|rls|permission|auth boundary)\b/i;
  const TEST_SIGNAL_RE = /\b(?:quality tests?|unit tests?|integration tests?|e2e|end-to-end|playwright|vitest|jest|node --test|test suite|automated tests?|regression tests?)\b/i;
  const DELIVERY_SIGNAL_RE = /\b(?:final delivery|delivery report|zip|startup instructions|readme|handoff)\b/i;

  function normalizeText(raw) {
    return String(raw == null ? '' : raw).replace(/\r\n?/g, '\n').trim();
  }

  function encodeUtf8(str) {
    const s = String(str);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(s);
    }
    const out = [];
    for (let i = 0; i < s.length; i += 1) {
      let c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const next = s.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          c = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
          out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        } else {
          out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
        }
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  // Standard FIPS 180-4 UTF-8 SHA-256 (synchronous fallback & parity helper when sync preview is needed)
  function sha256HexSync(str) {
    const bytes = encodeUtf8(str);
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    const H = [
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ];
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
    dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

    const w = new Uint32Array(64);
    const rotr = (n, x) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < paddedLen; off += 64) {
      for (let i = 0; i < 16; i += 1) w[i] = dv.getUint32(off + i * 4, false);
      for (let i = 16; i < 64; i += 1) {
        const s0 = rotr(7, w[i - 15]) ^ rotr(18, w[i - 15]) ^ (w[i - 15] >>> 3);
        const s1 = rotr(17, w[i - 2]) ^ rotr(19, w[i - 2]) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i += 1) {
        const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0;
        d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map((x) => x.toString(16).padStart(8, '0')).join('');
  }

  async function sha256HexAsync(str) {
    if (global.crypto && global.crypto.subtle && typeof global.crypto.subtle.digest === 'function') {
      const buf = await global.crypto.subtle.digest('SHA-256', encodeUtf8(str));
      return Array.from(new Uint8Array(buf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
    return sha256HexSync(str);
  }

  function parseRawEntries(rawText, defaultSection) {
    const normalized = normalizeText(rawText);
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

      // Skip formatting dividers, code fences, and punctuation-only fragments.
      if (/^(?:[-=_*~`]{3,}|```.*)$/.test(trimmed) || !/[A-Za-z0-9]/.test(trimmed)) {
        flush();
        continue;
      }

      const boldHeadingMatch = /^(?:\*\*|__)([A-Za-z0-9 &/+_(),.:—–-]{2,96}?)(?:\*\*|__)\s*:?\s*$/.exec(trimmed);
      if (boldHeadingMatch) {
        flush();
        currentSection = boldHeadingMatch[1].replace(/:\s*$/, '').trim() || currentSection;
        continue;
      }

      const moduleHeadingMatch = MODULE_HEADING_RE.exec(trimmed);
      if (moduleHeadingMatch && !BULLET_PREFIX_RE.test(trimmed)) {
        flush();
        currentSection = trimmed.replace(/:\s*$/, '').trim() || defaultSection;
        continue;
      }

      if (STRUCTURAL_UPPER_HEADING_RE.test(trimmed) && !BULLET_PREFIX_RE.test(trimmed)) {
        flush();
        currentSection = trimmed.replace(/:\s*$/, '').trim() || defaultSection;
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

  function classifyEntry(text, section, projectWideClientOnly) {
    const combined = `${section} ${text}`;
    const isConstraint =
      CONSTRAINT_SIGNAL_RE.test(combined) || /\b(?:constraints?|exclusions?|rules?|safety)\b/i.test(section);
    const optional = !isConstraint && (OPTIONAL_SIGNAL_RE.test(text) || /^optional\b/i.test(section));
    let category = 'general';
    let verificationMethod = 'deterministic_or_review';
    const hasExplicitBackend = CORE_BACKEND_SIGNAL_RE.test(combined);
    const isExplicitClientOnly =
      EXPLICIT_CLIENT_ONLY_RE.test(combined) || (Boolean(projectWideClientOnly) && !hasExplicitBackend);
    if (SECURITY_SIGNAL_RE.test(combined) || isConstraint) {
      category = 'security';
      verificationMethod = 'security_static_and_runtime';
    } else if (hasExplicitBackend || (!isExplicitClientOnly && IMPLICIT_STATEFUL_BACKEND_RE.test(combined))) {
      category = 'backend';
      verificationMethod = 'http_api_and_db_restart';
    } else if (TEST_SIGNAL_RE.test(combined)) {
      category = 'tests';
      verificationMethod = 'automated_test_suite';
    } else if (DELIVERY_SIGNAL_RE.test(combined)) {
      category = 'delivery';
      verificationMethod = 'artifact_and_command';
    } else if (UI_SIGNAL_RE.test(combined) || (isExplicitClientOnly && IMPLICIT_STATEFUL_BACKEND_RE.test(combined))) {
      category = 'ui';
      verificationMethod = 'browser_dom_and_a11y';
    }
    return { category, verificationMethod, isConstraint, optional };
  }

  function buildCanonicalBriefStructure(input) {
    const name = normalizeText(input && input.name) || 'Untitled Project';
    const description = normalizeText(input && input.description);
    const featuresArray = Array.isArray(input && input.featuresList)
      ? input.featuresList.map((x) => normalizeText(x)).filter(Boolean)
      : [];
    const rawFeatures =
      normalizeText(input && input.rawFeatures) ||
      (featuresArray.length ? featuresArray.map((x) => `- ${x}`).join('\n') : '');
    const instructions = normalizeText(input && input.instructions);
    const languages = normalizeText(input && input.languages);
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

    const projectScopeText = `${description}\n${instructions}`;
    const projectWideClientOnly =
      EXPLICIT_CLIENT_ONLY_RE.test(projectScopeText) && !CORE_BACKEND_SIGNAL_RE.test(projectScopeText);

    const seenIdCounts = new Map();
    const requirements = entries.map((entry) => {
      const cls = classifyEntry(entry.text, entry.section, projectWideClientOnly);
      const sourceText = entry.text;
      const normKey = `${entry.section.trim().toLowerCase()}\n${sourceText.replace(/\s+/g, ' ').trim().toLowerCase()}`;
      const baseId = `REQ-${sha256HexSync(normKey).slice(0, 8)}`;
      const prev = seenIdCounts.get(baseId) || 0;
      seenIdCounts.set(baseId, prev + 1);
      const id = prev === 0 ? baseId : `${baseId}-${prev + 1}`;
      return {
        id,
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

    const canonicalPayload = JSON.stringify({
      name,
      description,
      rawFeatures,
      projectTypes,
      languages,
      instructions,
      targetDurationMinutes
    });

    return {
      canonicalPayload,
      spec: {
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
        hash: '',
        sourceComplete: Boolean(name && (description || requirements.length) && requirements.length > 0),
        requirements,
        mandatoryIds: requirements.filter((r) => r.mandatory).map((r) => r.id),
        optionalIds: requirements.filter((r) => r.optional).map((r) => r.id),
        constraints: requirements.filter((r) => r.isConstraint).map((r) => r.sourceText)
      }
    };
  }

  function parseProjectBriefSync(input) {
    const built = buildCanonicalBriefStructure(input);
    built.spec.hash = sha256HexSync(built.canonicalPayload);
    return built.spec;
  }

  async function parseProjectBrief(input) {
    const built = buildCanonicalBriefStructure(input);
    built.spec.hash = await sha256HexAsync(built.canonicalPayload);
    return built.spec;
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
    const brief = parseProjectBriefSync({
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
    parseProjectBriefSync,
    extractRequirementStrings,
    analyzeLegacyProjectRequirements
  };
})(window);
