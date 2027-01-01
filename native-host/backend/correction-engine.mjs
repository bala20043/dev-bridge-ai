/**
 * Phase B — Intelligent Failure Diagnosis, Loop Prevention, Best Candidate Preservation,
 * Cross-File Interface Contracts & Generated Test Quality Validation.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { normalizeFailureFingerprint, parseNodeTestOutput } from './mode3-health.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

export const FAILURE_CATEGORIES = Object.freeze([
  'APPLICATION_LOGIC_ERROR',
  'TEST_IMPLEMENTATION_ERROR',
  'MODULE_IMPORT_ERROR',
  'BROWSER_COMPATIBILITY_ERROR',
  'CROSS_FILE_INTERFACE_ERROR',
  'MISSING_REQUIREMENT',
  'HTML_ERROR',
  'CSS_LAYOUT_ERROR',
  'JS_RUNTIME_ERROR',
  'ACCESSIBILITY_ERROR',
  'STORAGE_ERROR',
  'SANDBOX_INFRASTRUCTURE_ERROR',
  'BROWSER_VERIFICATION_INFRASTRUCTURE_ERROR',
  'GATEWAY_TIMEOUT',
  'PROVIDER_FAILURE',
  'INCOMPLETE_GENERATION',
  'EVIDENCE_MISMATCH',
  'REVIEW_METADATA_ERROR'
]);

/**
 * Rich, structured failure classifier covering all 18 diagnostic categories.
 */
export function classifyFailureDetailed(feedbackText, targets = [], kind = 'web') {
  const text = String(feedbackText || '');
  const stats = parseNodeTestOutput(text);
  const has = (p) => targets.includes(p);

  const mk = (category, component, affectedFiles, confidence, recommendedAction, needsAiCorrection) => ({
    category,
    affectedComponent: component,
    affectedFiles,
    confidence,
    recommendedAction,
    needsAiCorrection,
    evidenceExcerpt: text.slice(0, 600),
    fingerprint: normalizeFailureFingerprint(text),
    stats
  });

  if (/SOURCE_FINGERPRINT_MISMATCH|STALE_VERIFICATION|WRONG_PROJECT_EVIDENCE|WRONG_TASK_EVIDENCE/i.test(text)) {
    return mk('EVIDENCE_MISMATCH', 'infrastructure', [], 'high', 'Re-bind verification evidence to current candidate revision; do NOT regenerate app files.', false);
  }
  if (/BROWSER_EVIDENCE_MISSING|EVIDENCE_INCOMPLETE|REVIEW_PREFLIGHT_FAILED|REVIEW_METADATA/i.test(text)) {
    return mk('REVIEW_METADATA_ERROR', 'infrastructure', [], 'high', 'Rebuild authoritative verification report locally before consuming Codex review.', false);
  }
  if (/sandbox.*failed|AppContainer.*error|SANDBOX_START_FAILED/i.test(text)) {
    return mk('SANDBOX_INFRASTRUCTURE_ERROR', 'infrastructure', [], 'high', 'Inspect Windows AppContainer launcher; do NOT spend AI correction requests.', false);
  }
  if (/playwright.*(?:not found|executable|launch)|DevTools target was unavailable/i.test(text)) {
    return mk('BROWSER_VERIFICATION_INFRASTRUCTURE_ERROR', 'infrastructure', [], 'high', 'Verify local Edge/Chromium or Playwright runner availability; do NOT regenerate app files.', false);
  }
  if (/GATEWAY_TIMEOUT|HTTP_504|ETIMEDOUT|AbortError/i.test(text)) {
    return mk('GATEWAY_TIMEOUT', 'provider', [], 'high', 'Apply model cooldown and retry on an eligible alternate free model.', false);
  }
  if (/HTTP_429|RATE_LIMIT|HTTP_503|HTTP_502|PROVIDER_FAILURE/i.test(text)) {
    return mk('PROVIDER_FAILURE', 'provider', [], 'high', 'Respect Retry-After cooldown and select an alternate healthy free model.', false);
  }
  if (/TRUNCATED_RESPONSE|INCOMPLETE_JSON|EMPTY_RESPONSE/i.test(text)) {
    return mk('INCOMPLETE_GENERATION', 'generation', targets.slice(0, 1), 'high', 'Retry generation with elevated dynamic output-token allocation.', true);
  }
  if (/ReferenceError:\s*(?:document|window|localStorage|navigator) is not defined/i.test(text) && has('app.js')) {
    return mk('BROWSER_COMPATIBILITY_ERROR', 'application', ['app.js'], 'high', 'Guard browser-only globals with typeof document !== "undefined" before initializing UI.', true);
  }
  if (/MODULE_NOT_FOUND|Cannot find module|ERR_MODULE_NOT_FOUND/i.test(text)) {
    const importsWrongTest = /test[\\/]app\.test\.cjs/i.test(text);
    const affected = importsWrongTest && has('test/app.test.cjs') ? ['test/app.test.cjs'] : (has('app.js') ? ['app.js'] : targets.slice(0, 1));
    return mk('MODULE_IMPORT_ERROR', importsWrongTest ? 'test' : 'application', affected, 'high', 'Fix relative require() path and ensure application exports match test imports.', true);
  }
  if (/\bis not a function\b/i.test(text) && has('app.js')) {
    return mk('CROSS_FILE_INTERFACE_ERROR', 'application', ['app.js'], 'high', 'Ensure app.js module.exports exposes all functions required by the shared contract and tests.', true);
  }
  if (/\+\s*0\s*\n\s*-\s*-0/.test(text) && /test[\\/]app\.test\.cjs/i.test(text)) {
    return mk('TEST_IMPLEMENTATION_ERROR', 'test', ['test/app.test.cjs'], 'high', 'Fix negative-zero (-0) assertion in test/app.test.cjs; preserve genuine application math.', true);
  }
  if (/mocked business logic|duplicates? application logic|always passes|no import from/i.test(text) && has('test/app.test.cjs')) {
    return mk('TEST_IMPLEMENTATION_ERROR', 'test', ['test/app.test.cjs'], 'high', 'Replace locally duplicated mock calculations in test/app.test.cjs with real imports from app.js.', true);
  }
  if (/localStorage|QuotaExceededError|JSON\.parse/i.test(text) && has('app.js')) {
    return mk('STORAGE_ERROR', 'application', ['app.js'], 'high', 'Wrap localStorage reads/writes in try/catch and surface visible corrupted-storage warning.', true);
  }
  if (/missing label|aria-label|prefers-reduced-motion|focus-visible|touch target/i.test(text)) {
    const files = [];
    if (/label|aria-/i.test(text) && has('index.html')) files.push('index.html');
    if (/reduced-motion|focus|touch/i.test(text) && has('style.css')) files.push('style.css');
    if (files.length === 0 && has('index.html')) files.push('index.html');
    return mk('ACCESSIBILITY_ERROR', 'application', files, 'high', 'Add associated visible labels, accessible chart roles, focus rings, and reduced-motion rules.', true);
  }
  if (/overflow|chart.*height|zero.*height|responsive|grid|5\+1|unbounded.*form|clipped/i.test(text) && kind === 'web') {
    const files = [];
    if (has('style.css')) files.push('style.css');
    if (/chart/i.test(text) && has('app.js')) files.push('app.js');
    return mk('CSS_LAYOUT_ERROR', 'application', files, 'high', 'Fix CSS layout/grid/chart dimensions in style.css (and chart rendering in app.js if zero-height).', true);
  }
  if (/index\.html.*does not link|external.*CDN|missing.*id=/i.test(text) && has('index.html')) {
    return mk('HTML_ERROR', 'application', ['index.html'], 'high', 'Fix semantic HTML structure, local asset links, and required element IDs in index.html.', true);
  }
  if (/(?:TypeError|RangeError|SyntaxError|ReferenceError):/i.test(text) && has('app.js')) {
    return mk('JS_RUNTIME_ERROR', 'application', ['app.js'], 'medium', 'Fix JavaScript runtime/syntax error in app.js.', true);
  }
  if (/AssertionError|Expected .* received|balance|expense|income|budget|savings|NaN|Infinity|invalid date/i.test(text)) {
    const appTarget = targets.find((t) => !t.startsWith('test/')) || targets[0];
    return mk('APPLICATION_LOGIC_ERROR', 'application', appTarget ? [appTarget] : [], 'medium', `Fix genuine application calculation/validation logic in ${appTarget} — do NOT weaken valid assertions.`, true);
  }
  const hits = targets.filter((t) => text.toLowerCase().includes(t.toLowerCase()) || text.toLowerCase().includes(path.basename(t).toLowerCase()));
  const primary = hits.length > 0 ? hits : [targets.find((t) => !t.startsWith('test/')) || targets[0]].filter(Boolean);
  return mk('MISSING_REQUIREMENT', 'application', primary, 'low', `Inspect and fix ${primary.join(', ')} against the original requirement.`, true);
}

/**
 * Tracks correction attempts to prevent loops, unchanged outputs, alternating revisions,
 * and regressions across repeated retries.
 */
export class CorrectionLoopGuard {
  constructor({ maxSameError = 2, maxTotalRounds = 4 } = {}) {
    this.maxSameError = maxSameError;
    this.maxTotalRounds = maxTotalRounds;
    this.history = [];
    this.seenSourceHashes = new Map();
    this.errorCounts = new Map();
  }

  recordAttempt({ errorFingerprint, sourceFingerprint, targetedFiles, provider, model, passedBefore, passedAfter, failedIdsBefore = [], failedIdsAfter = [] }) {
    const beforeSet = new Set(failedIdsBefore);
    const afterSet = new Set(failedIdsAfter);
    const resolved = [...beforeSet].filter((id) => !afterSet.has(id));
    const regressions = [...afterSet].filter((id) => !beforeSet.has(id));
    const entry = {
      round: this.history.length + 1,
      errorFingerprint,
      sourceFingerprint,
      targetedFiles: [...(targetedFiles || [])],
      provider: provider || null,
      model: model || null,
      passedBefore: Number(passedBefore || 0),
      passedAfter: Number(passedAfter || 0),
      resolved,
      regressions,
      at: new Date().toISOString()
    };
    this.history.push(entry);
    this.errorCounts.set(errorFingerprint, (this.errorCounts.get(errorFingerprint) || 0) + 1);
    this.seenSourceHashes.set(sourceFingerprint, (this.seenSourceHashes.get(sourceFingerprint) || 0) + 1);
    return entry;
  }

  evaluateNext({ errorFingerprint, proposedSourceHash, previousSourceHash, targetedFiles = [] }) {
    const reasons = [];
    if (this.history.length >= this.maxTotalRounds) {
      reasons.push('CORRECTION_LIMIT_REACHED');
    }
    if (previousSourceHash && proposedSourceHash && proposedSourceHash === previousSourceHash) {
      reasons.push('UNCHANGED_SOURCE_OUTPUT');
    }
    if (proposedSourceHash && (this.seenSourceHashes.get(proposedSourceHash) || 0) >= 1) {
      reasons.push('ALTERNATING_BROKEN_REVISION');
    }
    if (errorFingerprint && (this.errorCounts.get(errorFingerprint) || 0) >= this.maxSameError) {
      reasons.push('REPEATED_INEFFECTIVE_CORRECTION');
    }
    const last = this.history[this.history.length - 1];
    const introducedRegression = Boolean(last && last.regressions.length > 0);
    const recommendModelSwitch = Boolean(
      reasons.includes('REPEATED_INEFFECTIVE_CORRECTION') ||
      reasons.includes('UNCHANGED_SOURCE_OUTPUT') ||
      introducedRegression
    );
    const shouldStop = reasons.length > 0 && !reasons.includes('REPEATED_INEFFECTIVE_CORRECTION')
      ? true
      : (this.history.length >= this.maxTotalRounds || (this.errorCounts.get(errorFingerprint) || 0) >= this.maxSameError);

    return {
      shouldStop,
      stopCode: shouldStop ? (reasons[0] || 'REPEATED_FAILURE') : null,
      reasons,
      introducedRegression,
      recommendModelSwitch,
      lastFailedModel: last?.model || null,
      targetedFiles
    };
  }
}

/**
 * Preserves the best verified candidate revision so regressions never overwrite working code.
 */
export class BestCandidateTracker {
  constructor() {
    this.best = null;
  }

  consider({ candidate, fileContents, mandatoryPassed = 0, mandatoryTotal = 0, testsPassed = 0, securityOk = true, browserOk = false }) {
    const snapshot = {
      candidate,
      fileContents: { ...fileContents },
      mandatoryPassed,
      mandatoryTotal,
      testsPassed,
      securityOk,
      browserOk,
      recordedAt: new Date().toISOString()
    };
    if (!this.best) {
      this.best = snapshot;
      return { kept: 'new', regressed: false, best: this.best };
    }
    // Security beats raw test count; mandatory passed beats total tests; browser verification breaks ties.
    const score = (s) => [
      s.securityOk ? 1 : 0,
      s.mandatoryPassed,
      s.browserOk ? 1 : 0,
      s.testsPassed
    ];
    const cur = score(this.best);
    const nxt = score(snapshot);
    let cmp = 0;
    for (let i = 0; i < cur.length; i++) {
      if (nxt[i] !== cur[i]) { cmp = nxt[i] > cur[i] ? 1 : -1; break; }
    }
    if (cmp >= 0) {
      this.best = snapshot;
      return { kept: 'new', regressed: false, best: this.best };
    }
    return { kept: 'previous', regressed: true, best: this.best };
  }

  getBest() {
    return this.best;
  }
}

/**
 * Builds a shared cross-file contract injected into every file-by-file generation prompt.
 */
export function buildSharedContract({ kind, targets, fileContents = {}, designSpec = null }) {
  const html = String(fileContents['index.html'] || '');
  const js = String(fileContents['app.js'] || '');
  const domIds = [...new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]))].slice(0, 60);
  const cssClasses = [...new Set([...html.matchAll(/\bclass=["']([^"']+)["']/g)].flatMap((m) => m[1].split(/\s+/)))].filter(Boolean).slice(0, 60);
  const exportsList = [];
  for (const m of js.matchAll(/module\.exports\s*=\s*\{([^}]+)\}/gs)) {
    for (const part of m[1].split(',')) {
      const name = part.split(':')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) exportsList.push(name);
    }
  }
  return {
    schemaVersion: 1,
    kind,
    requiredFiles: [...targets],
    domIds,
    cssClasses,
    exportedSymbols: [...new Set(exportsList)],
    designArchetype: designSpec?.archetype || null,
    rules: kind === 'web'
      ? [
          'index.html links local ./style.css and ./app.js with zero external URLs.',
          'Every input/select has a visible <label for="id">.',
          'app.js guards browser DOM access with typeof document !== "undefined".',
          'app.js exports pure logic conditionally via module.exports.',
          'test/app.test.cjs imports ../app.js directly using node:test and node:assert/strict.'
        ]
      : [
          'Main module exports public API via module.exports.',
          'test/*.test.cjs imports the module directly using node:test and node:assert/strict.'
        ]
  };
}

/**
 * Validates that generated test files genuinely import and exercise the actual application module
 * instead of duplicating mocked business logic locally.
 */
export function validateGeneratedTestsQuality(testSource, appModuleFile = 'app.js') {
  const src = String(testSource || '');
  const issues = [];
  const baseName = path.basename(appModuleFile, path.extname(appModuleFile));

  if (!src.trim()) {
    return { ok: false, issues: ['Test file is empty.'] };
  }
  if (!/node:test/.test(src)) {
    issues.push('Test file must use Node.js built-in node:test.');
  }
  if (!/node:assert/.test(src)) {
    issues.push('Test file must use node:assert or node:assert/strict.');
  }
  const importRe = new RegExp(`require\\s*\\(\\s*['"]\\.\\.?\\/(?:src\\/)?${baseName}(?:\\.js|\\.cjs|\\.mjs)?['"]\\s*\\)`);
  if (!importRe.test(src)) {
    issues.push(`Test file does not import the real application module (${appModuleFile}).`);
  }
  if (/\bskip\s*:\s*true\b|\btest\.skip\b|\bit\.skip\b/i.test(src)) {
    issues.push('Test file contains skipped tests.');
  }
  const assertCount = (src.match(/\bassert\./g) || []).length;
  if (assertCount < 2) {
    issues.push('Test file has fewer than 2 meaningful assert.* checks.');
  }
  if (/assert\.ok\(\s*true\s*\)|assert\.strictEqual\(\s*1\s*,\s*1\s*\)/.test(src)) {
    issues.push('Test file contains trivial always-passing assertions.');
  }
  // Detect locally re-declared calculation helpers instead of importing app logic
  if (/\bfunction\s+(?:calculateTotals|calculateBalance|computeSummary|calculateMonthlyBudget|filterTransactions)\s*\(/.test(src)) {
    issues.push('Test file duplicates application business logic locally instead of testing exported app functions.');
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Builds a concise, high-signal targeted correction prompt for gateway debugging calls.
 */
export function buildTargetedCorrectionPrompt({
  requirementText,
  diagnosis,
  fileSpec,
  currentSource,
  contract,
  previousIneffective = [],
  remainingTokens = null
}) {
  const parts = [
    `Fix ONLY file: ${fileSpec.path}`,
    `Diagnosis: ${diagnosis.category} (${diagnosis.confidence} confidence) — ${diagnosis.recommendedAction}`,
    `Relevant requirement:\n${String(requirementText || '').slice(0, 1200)}`,
    `Failed check / sanitized error:\n${String(diagnosis.evidenceExcerpt || '').slice(0, 1200)}`,
    `Shared contract: files=[${(contract?.requiredFiles || []).join(', ')}]; domIds=[${(contract?.domIds || []).slice(0, 30).join(', ')}]; exports=[${(contract?.exportedSymbols || []).slice(0, 30).join(', ')}]`,
    currentSource ? `Current ${fileSpec.path} (preserve working parts):\n${String(currentSource).slice(0, 4000)}` : ''
  ].filter(Boolean);

  if (previousIneffective.length > 0) {
    parts.push(`Avoid repeating these ineffective prior corrections:\n- ${previousIneffective.slice(-3).join('\n- ')}`);
  }
  if (Number.isFinite(remainingTokens)) {
    parts.push(`Output budget reminder: keep complete response within ${remainingTokens} tokens.`);
  }
  parts.push('Return ONLY valid JSON: {"schemaVersion":1,"path":"' + fileSpec.path + '","content":"complete updated file"}');
  return parts.join('\n\n');
}
