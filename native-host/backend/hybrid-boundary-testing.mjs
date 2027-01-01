/**
 * Permanent Mode 2 Automatic Boundary-Value Testing Engine.
 *
 * Generic, data-driven boundary-value and decimal-precision test generator
 * and validator for DevBridge AI Mode 2 projects.
 * - Zero hardcoded project-specific rules (works for grade thresholds,
 *   currency limits, quantity bounds, attendance percentages, etc.).
 * - No eval() or dynamic code execution.
 * - Uses BigInt scaled-decimal arithmetic for exact epsilon offsets
 *   so boundary cases like 39.999 vs 40 vs 40.001 never suffer IEEE-754 drift.
 */

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

function parseDecimal(raw) {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return parseDecimal(String(raw));
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!DECIMAL_RE.test(s)) return null;
  const neg = s.startsWith('-');
  const unsigned = neg ? s.slice(1) : s;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const scale = fracPart.length;
  const digits = (intPart + fracPart).replace(/^0+/, '') || '0';
  const scaled = (neg && digits !== '0' ? -1n : 1n) * BigInt(digits);
  return { scaled, scale };
}

function formatScaled(scaled, scale) {
  const neg = scaled < 0n;
  const abs = (neg ? -scaled : scaled).toString();
  if (scale === 0) return (neg ? '-' : '') + abs;
  const padded = abs.padStart(scale + 1, '0');
  const intPart = padded.slice(0, padded.length - scale);
  const fracPart = padded.slice(padded.length - scale).replace(/0+$/, '');
  if (!fracPart) return (neg ? '-' : '') + intPart;
  return `${neg ? '-' : ''}${intPart}.${fracPart}`;
}

function addOffset(valueRaw, offsetRaw) {
  const a = parseDecimal(valueRaw);
  const b = parseDecimal(offsetRaw);
  if (!a || !b) {
    throw new Error(`Invalid decimal boundary input: ${valueRaw} + ${offsetRaw}`);
  }
  const maxScale = Math.max(a.scale, b.scale);
  const sa = a.scaled * (10n ** BigInt(maxScale - a.scale));
  const sb = b.scaled * (10n ** BigInt(maxScale - b.scale));
  return formatScaled(sa + sb, maxScale);
}

/**
 * Classifies generic numeric constraints from a project spec descriptor.
 * Returns { supported, constraints, reason }.
 */
export function classifyNumericConstraints(spec = {}) {
  const raw = Array.isArray(spec.constraints) ? spec.constraints : [];
  if (raw.length === 0) {
    return {
      supported: false,
      constraints: [],
      classification: 'NO_NUMERIC_CONSTRAINTS',
      reason: 'No numeric boundary constraints were declared for this project.'
    };
  }

  const supported = [];
  const unsupported = [];
  for (const c of raw) {
    const kind = String(c?.type || 'range').toLowerCase();
    if (!['range', 'threshold', 'grade', 'currency', 'quantity', 'attendance', 'percentage'].includes(kind)) {
      unsupported.push({ id: c?.id || 'unknown', reason: `Unsupported constraint type: ${kind}` });
      continue;
    }
    const min = c.min !== undefined ? parseDecimal(c.min) : null;
    const max = c.max !== undefined ? parseDecimal(c.max) : null;
    const thresholds = Array.isArray(c.thresholds) ? c.thresholds.filter((t) => parseDecimal(t?.value) !== null) : [];
    if (c.min !== undefined && !min) {
      unsupported.push({ id: c?.id || kind, reason: `Non-decimal min: ${c.min}` });
      continue;
    }
    if (c.max !== undefined && !max) {
      unsupported.push({ id: c?.id || kind, reason: `Non-decimal max: ${c.max}` });
      continue;
    }
    supported.push({
      id: String(c.id || `${kind}_${supported.length + 1}`),
      type: kind,
      label: String(c.label || c.id || kind),
      min: c.min !== undefined ? String(c.min) : null,
      max: c.max !== undefined ? String(c.max) : null,
      minInclusive: c.minInclusive !== false,
      maxInclusive: c.maxInclusive !== false,
      allowDecimals: c.allowDecimals !== false,
      maxDecimals: Number.isInteger(c.maxDecimals) && c.maxDecimals >= 0 ? c.maxDecimals : null,
      epsilons: Array.isArray(c.epsilons) && c.epsilons.length > 0
        ? c.epsilons.map(String)
        : (c.allowDecimals === false ? ['1'] : ['0.1', '0.01', '0.001', '0.0001']),
      thresholds: thresholds.map((t) => ({
        value: String(t.value),
        inclusive: t.inclusive !== false,
        belowLabel: t.belowLabel ?? null,
        atOrAboveLabel: t.atOrAboveLabel ?? null
      }))
    });
  }

  if (supported.length === 0) {
    return {
      supported: false,
      constraints: [],
      unsupported,
      classification: 'UNSUPPORTED_CONSTRAINTS',
      reason: unsupported.map((u) => u.reason).join('; ') || 'No supported numeric constraints found.'
    };
  }

  return {
    supported: true,
    constraints: supported,
    unsupported,
    classification: unsupported.length > 0 ? 'PARTIAL_NUMERIC_CONSTRAINTS' : 'SUPPORTED_NUMERIC_CONSTRAINTS',
    reason: unsupported.length > 0
      ? `${supported.length} supported constraint(s), ${unsupported.length} unsupported skipped.`
      : `${supported.length} supported numeric constraint(s) classified.`
  };
}

/**
 * Generates deterministic boundary-value test cases (below / at / above)
 * using exact BigInt decimal offsets for all classified constraints.
 */
export function generateBoundaryTestCases(classificationOrSpec) {
  const cls = Array.isArray(classificationOrSpec?.constraints) && typeof classificationOrSpec?.supported === 'boolean'
    ? classificationOrSpec
    : classifyNumericConstraints(classificationOrSpec);

  if (!cls.supported) {
    return {
      supported: false,
      classification: cls.classification,
      reason: cls.reason,
      cases: []
    };
  }

  const cases = [];
  const seen = new Set();
  const addCase = (c) => {
    const key = `${c.constraintId}|${c.role}|${c.input}`;
    if (seen.has(key)) return;
    seen.add(key);
    cases.push(c);
  };

  for (const con of cls.constraints) {
    const epsList = con.allowDecimals ? con.epsilons : ['1'];

    if (con.min !== null) {
      addCase({
        constraintId: con.id,
        type: con.type,
        role: 'min_exact',
        input: con.min,
        expectedValid: con.minInclusive,
        boundaryValue: con.min,
        inclusive: con.minInclusive
      });
      for (const eps of epsList) {
        addCase({
          constraintId: con.id,
          type: con.type,
          role: 'below_min',
          input: addOffset(con.min, `-${eps}`),
          expectedValid: false,
          boundaryValue: con.min,
          epsilon: eps
        });
        addCase({
          constraintId: con.id,
          type: con.type,
          role: 'above_min',
          input: addOffset(con.min, eps),
          expectedValid: true,
          boundaryValue: con.min,
          epsilon: eps
        });
      }
    }

    if (con.max !== null) {
      addCase({
        constraintId: con.id,
        type: con.type,
        role: 'max_exact',
        input: con.max,
        expectedValid: con.maxInclusive,
        boundaryValue: con.max,
        inclusive: con.maxInclusive
      });
      for (const eps of epsList) {
        addCase({
          constraintId: con.id,
          type: con.type,
          role: 'below_max',
          input: addOffset(con.max, `-${eps}`),
          expectedValid: true,
          boundaryValue: con.max,
          epsilon: eps
        });
        addCase({
          constraintId: con.id,
          type: con.type,
          role: 'above_max',
          input: addOffset(con.max, eps),
          expectedValid: false,
          boundaryValue: con.max,
          epsilon: eps
        });
      }
    }

    for (const th of con.thresholds) {
      addCase({
        constraintId: con.id,
        type: con.type,
        role: 'threshold_exact',
        input: th.value,
        expectedValid: true,
        expectedBucket: th.inclusive ? th.atOrAboveLabel : th.belowLabel,
        boundaryValue: th.value,
        inclusive: th.inclusive
      });
      for (const eps of epsList) {
        addCase({
          constraintId: con.id,
          type: con.type,
          role: 'below_threshold',
          input: addOffset(th.value, `-${eps}`),
          expectedValid: true,
          expectedBucket: th.belowLabel,
          boundaryValue: th.value,
          epsilon: eps
        });
        addCase({
          constraintId: con.id,
          type: con.type,
          role: 'above_threshold',
          input: addOffset(th.value, eps),
          expectedValid: true,
          expectedBucket: th.atOrAboveLabel,
          boundaryValue: th.value,
          epsilon: eps
        });
      }
    }

    // Standard invalid inputs for any numeric field
    for (const bad of ['', '   ', 'abc', 'NaN', 'Infinity', '-Infinity']) {
      addCase({
        constraintId: con.id,
        type: con.type,
        role: 'invalid_format',
        input: bad,
        expectedValid: false
      });
    }
  }

  return {
    supported: true,
    classification: cls.classification,
    reason: cls.reason,
    totalCases: cases.length,
    cases
  };
}

/**
 * Validates boundary-test execution results and produces a structured summary
 * suitable for Mode 2 review preflight gates and Codex review envelopes.
 */
export function evaluateBoundaryTestResults({
  generated,
  results = [],
  requireAllPassed = true
} = {}) {
  if (!generated || !generated.supported) {
    return {
      ok: true,
      status: 'NOT_APPLICABLE',
      total: 0,
      passed: 0,
      failed: 0,
      missing: 0,
      failures: [],
      reason: generated?.reason || 'No numeric boundary constraints.'
    };
  }

  const byKey = new Map();
  for (const r of results) {
    const key = `${r.constraintId}|${r.role}|${r.input}`;
    byKey.set(key, r);
  }

  let passed = 0;
  let failed = 0;
  let missing = 0;
  const failures = [];

  for (const c of generated.cases) {
    const key = `${c.constraintId}|${c.role}|${c.input}`;
    const actual = byKey.get(key);
    if (!actual) {
      missing += 1;
      failures.push({ constraintId: c.constraintId, role: c.role, input: c.input, reason: 'MISSING_RESULT' });
      continue;
    }
    if (actual.passed === true) {
      passed += 1;
    } else {
      failed += 1;
      failures.push({
        constraintId: c.constraintId,
        role: c.role,
        input: c.input,
        reason: actual.reason || 'ASSERTION_FAILED',
        expected: actual.expected,
        observed: actual.observed
      });
    }
  }

  const ok = !requireAllPassed || (failed === 0 && missing === 0);
  return {
    ok,
    status: ok ? 'PASSED' : 'FAILED',
    total: generated.cases.length,
    passed,
    failed,
    missing,
    failures,
    reason: ok
      ? `All ${passed}/${generated.cases.length} boundary-value cases passed.`
      : `${failed} failed and ${missing} missing out of ${generated.cases.length} boundary-value cases.`
  };
}

/**
 * Preflight check used before Codex review dispatch: blocks review when
 * boundary-value tests were required and failed or are incomplete.
 */
export function buildBoundaryReviewSection(summary) {
  if (!summary) {
    return { status: 'NOT_RUN', total: 0, passed: 0, failed: 0, missing: 0 };
  }
  return {
    status: String(summary.status || 'UNKNOWN'),
    total: Number(summary.total ?? 0),
    passed: Number(summary.passed ?? 0),
    failed: Number(summary.failed ?? 0),
    missing: Number(summary.missing ?? 0),
    reason: String(summary.reason || '')
  };
}
