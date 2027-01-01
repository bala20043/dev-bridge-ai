import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  providerOfModel,
  stripMarkdownJsonFence,
  validateProposalPath
} from './gateway-client.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const SECRET_RE =
  /-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----|\b(?:sk-|sb_secret_|AIza|ghp_|github_pat_|gsk_|xai-)[A-Za-z0-9_-]{12,}|\bBearer\s+[A-Za-z0-9._-]{12,}|(?:password|api[_-]?key|secret|access[_-]?token)\s*[:=]\s*['"][^'"]{8,}['"]/i;

export const MAX_SINGLE_FILE_BYTES = 96 * 1024;
export const CHECKPOINT_DIR_NAME = '.mode3-checkpoints';

/**
 * Dynamic budget recommendation profiles (user-approvable maximums; never auto-increases an approved budget).
 */
export function recommendBudgets(fileCount) {
  const n = Math.max(1, Number(fileCount) || 1);
  if (n <= 2) {
    return { profile: 'SMALL', codexMax: 3, gatewayMax: 6, reason: 'Small 1–2 file module (plan, code, reserve, review).' };
  }
  if (n <= 4) {
    return { profile: 'MEDIUM_WEB', codexMax: 3, gatewayMax: 10, reason: '4-file web app (4 files + 2 recovery + 2 test fix + 2 review fix).' };
  }
  return { profile: 'LARGE_WEB', codexMax: 4, gatewayMax: 15, reason: 'Larger multi-file project with correction and fallback reserve.' };
}

/**
 * Dynamic output-token allocation by file type and retry/complexity state.
 */
export function allocateOutputTokens({ filePath, isRetry = false, isLarge = false, approvedMaxTokens = null }) {
  const p = String(filePath || '').toLowerCase();
  let target = 3072;
  if (p.endsWith('.html')) target = isRetry ? 3500 : 2500;
  else if (p.endsWith('.css')) target = isRetry ? 4500 : 3200;
  else if (p.endsWith('.test.cjs') || p.includes('test/')) target = isRetry ? 3800 : 2800;
  else if (p.endsWith('.js') || p.endsWith('.mjs') || p.endsWith('.cjs')) {
    target = isLarge ? 7000 : isRetry ? 6000 : 4800;
  }
  if (Number.isInteger(approvedMaxTokens) && approvedMaxTokens >= 512) {
    return Math.min(target, approvedMaxTokens);
  }
  return target;
}

export const MODE3_TIMEOUT_PROFILES = Object.freeze({
  html: Object.freeze({ attemptSeconds: 90, gatewayDeadlineSeconds: 110, nativeHttpSeconds: 125, dashboardDeadlineSeconds: 145 }),
  css: Object.freeze({ attemptSeconds: 120, gatewayDeadlineSeconds: 140, nativeHttpSeconds: 155, dashboardDeadlineSeconds: 175 }),
  javascript: Object.freeze({ attemptSeconds: 180, gatewayDeadlineSeconds: 205, nativeHttpSeconds: 220, dashboardDeadlineSeconds: 240 }),
  tests: Object.freeze({ attemptSeconds: 90, gatewayDeadlineSeconds: 110, nativeHttpSeconds: 125, dashboardDeadlineSeconds: 145 }),
  debugging: Object.freeze({ attemptSeconds: 120, gatewayDeadlineSeconds: 140, nativeHttpSeconds: 155, dashboardDeadlineSeconds: 175 }),
  review_correction: Object.freeze({ attemptSeconds: 150, gatewayDeadlineSeconds: 175, nativeHttpSeconds: 190, dashboardDeadlineSeconds: 210 })
});

export function resolveTaskType(filePath, taskCategory = 'code_generation') {
  if (taskCategory === 'code_debugging') return 'debugging';
  if (taskCategory === 'review_correction') return 'review_correction';
  const p = String(filePath || '').toLowerCase();
  if (p.endsWith('.html')) return 'html';
  if (p.endsWith('.css')) return 'css';
  if (p.endsWith('.test.cjs') || p.includes('test/')) return 'tests';
  return 'javascript';
}

/**
 * Adaptive aligned native HTTP timeout (ms) — exceeds gateway total deadline by 15s transport allowance.
 */
export function getAttemptTimeoutMs({ filePath, taskCategory = 'code_generation', isRetry = false }) {
  const tt = resolveTaskType(filePath, taskCategory);
  const prof = MODE3_TIMEOUT_PROFILES[tt] || MODE3_TIMEOUT_PROFILES.javascript;
  return (isRetry && tt === 'debugging' ? MODE3_TIMEOUT_PROFILES.javascript.nativeHttpSeconds : prof.nativeHttpSeconds) * 1000;
}

/**
 * Builds deterministic dependency-ordered file manifest for Mode 3 file-by-file development.
 */
export function buildFileManifest(kind, targets) {
  const list = Array.isArray(targets) ? targets.map((t) => String(t).replace(/\\/g, '/')) : [];
  if (kind === 'web' && list.includes('index.html')) {
    const order = ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'];
    const ordered = [...order.filter((f) => list.includes(f)), ...list.filter((f) => !order.includes(f))];
    return ordered.map((filePath) => {
      if (filePath === 'index.html') return { id: 'html', path: filePath, purpose: 'Semantic HTML UI with local asset links', dependencies: [] };
      if (filePath === 'style.css') return { id: 'css', path: filePath, purpose: 'Responsive CSS styling (dark/light themes)', dependencies: ['index.html'] };
      if (filePath === 'app.js') return { id: 'javascript', path: filePath, purpose: 'Core logic, calculations, state, storage, UI & charts', dependencies: ['index.html'] };
      if (filePath.startsWith('test/')) return { id: 'tests', path: filePath, purpose: 'Node.js built-in automated acceptance tests', dependencies: ['app.js'] };
      return { id: filePath.replace(/[^a-z0-9]+/gi, '_'), path: filePath, purpose: 'Project source file', dependencies: [] };
    });
  }
  return list.map((filePath) => ({
    id: filePath.replace(/[^a-z0-9]+/gi, '_'),
    path: filePath,
    purpose: filePath.startsWith('test/') ? 'Node.js built-in automated tests' : 'CommonJS module implementation',
    dependencies: filePath.startsWith('test/') ? list.filter((x) => !x.startsWith('test/')) : []
  }));
}

/**
 * Validates a single-file structured JSON proposal returned by Alpha X Gateway.
 * Accepts ONLY {"schemaVersion": 1, "path": "<expectedPath>", "content": "..."}.
 */
export function parseSingleFileProposal(rawText, expectedPath, finishReason = 'stop') {
  const normExpected = String(expectedPath || '').replace(/\\/g, '/');
  if (typeof finishReason === 'string' && finishReason.toLowerCase() === 'length') {
    return { ok: false, code: 'TRUNCATED_RESPONSE', reason: `Output limit reached while generating ${normExpected} (finish_reason=length).` };
  }
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, code: 'EMPTY_RESPONSE', reason: `Gateway returned empty output for ${normExpected}.` };
  }
  let parsed;
  try {
    parsed = JSON.parse(stripMarkdownJsonFence(rawText));
  } catch {
    return { ok: false, code: 'INCOMPLETE_JSON', reason: `Response for ${normExpected} was malformed or incomplete JSON.` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'INVALID_PROPOSAL', reason: 'Single-file proposal root must be a JSON object.' };
  }
  if (parsed.schemaVersion !== 1) {
    return { ok: false, code: 'UNSUPPORTED_SCHEMA_VERSION', reason: 'schemaVersion must be 1.' };
  }
  // Never accept multi-file payloads when requesting one file
  if (Array.isArray(parsed.files)) {
    if (parsed.files.length !== 1) {
      return { ok: false, code: 'UNEXPECTED_FILE_PATH', reason: `Expected 1 file (${normExpected}), received ${parsed.files.length}.` };
    }
    parsed = { schemaVersion: 1, path: parsed.files[0]?.path, content: parsed.files[0]?.content };
  }
  const pathCheck = validateProposalPath(parsed.path);
  if (!pathCheck.ok) return pathCheck;
  if (pathCheck.path !== normExpected) {
    return { ok: false, code: 'UNEXPECTED_FILE_PATH', reason: `Expected ${normExpected}, received ${pathCheck.path}.` };
  }
  if (typeof parsed.content !== 'string' || !parsed.content.trim()) {
    return { ok: false, code: 'EMPTY_FILE_CONTENT', reason: `Empty file content for ${normExpected}.` };
  }
  if (Buffer.byteLength(parsed.content, 'utf8') > MAX_SINGLE_FILE_BYTES) {
    return { ok: false, code: 'RESPONSE_SIZE_LIMIT', reason: `${normExpected} exceeds 96 KiB limit.` };
  }
  if (SECRET_RE.test(parsed.content)) {
    return { ok: false, code: 'POSSIBLE_SECRET', reason: `Potential secret pattern detected in ${normExpected}.` };
  }
  return {
    ok: true,
    file: { path: normExpected, operation: 'write', content: parsed.content }
  };
}

/**
 * Deterministic cross-file consistency check before AppContainer testing.
 */
export function validateCrossFileConsistency(fileMap, kind) {
  const issues = [];
  const get = (p) => String(fileMap[p] || '');
  if (kind === 'web') {
    const html = get('index.html');
    const css = get('style.css');
    const js = get('app.js');
    const testSrc = get('test/app.test.cjs');
    if (!html.trim()) issues.push('index.html is missing or empty.');
    else {
      if (!/<link[^>]+href=["'](?:\.\/)?style\.css["']/i.test(html)) issues.push('index.html does not link style.css.');
      if (!/<script[^>]+src=["'](?:\.\/)?app\.js["']/i.test(html)) issues.push('index.html does not load app.js.');
      if (/(?:src|href)=["']https?:\/\//i.test(html)) issues.push('index.html contains external CDN/network references.');
    }
    if (!css.trim()) issues.push('style.css is missing or empty.');
    if (!js.trim()) issues.push('app.js is missing or empty.');
    else if (!/module\.exports/i.test(js)) issues.push('app.js must export testable logic conditionally via module.exports.');
    if (!testSrc.trim()) issues.push('test/app.test.cjs is missing or empty.');
    else if (!/node:test/.test(testSrc)) issues.push('test/app.test.cjs must use built-in node:test.');
  } else {
    const keys = Object.keys(fileMap);
    const srcKey = keys.find((k) => !k.startsWith('test/'));
    const testKey = keys.find((k) => k.startsWith('test/'));
    if (!srcKey || !get(srcKey).trim()) issues.push('Source module file is missing or empty.');
    else if (!/module\.exports/.test(get(srcKey))) issues.push(`${srcKey} must use module.exports.`);
    if (!testKey || !get(testKey).trim()) issues.push('Test file is missing or empty.');
    else if (!/node:test/.test(get(testKey))) issues.push(`${testKey} must use built-in node:test.`);
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Bounded provider & model health tracker with monotonic cooldown circuit breaker.
 */
export class ProviderHealthTracker {
  constructor(options = {}) {
    this.now = options.now || (() => Date.now());
    this.modelTimeoutCooldownMs = options.modelTimeoutCooldownMs ?? 120_000;
    this.providerTimeoutCooldownMs = options.providerTimeoutCooldownMs ?? 180_000;
    this.rateLimitDefaultMs = options.rateLimitDefaultMs ?? 60_000;
    this.models = new Map();
    this.providers = new Map();
  }

  _m(id) {
    if (!this.models.has(id)) {
      this.models.set(id, {
        attempts: 0, successes: 0, timeouts: 0, rateLimits: 0, truncations: 0,
        invalidOutputs: 0, consecutiveFailures: 0, totalLatencyMs: 0,
        lastSuccessAt: 0, cooldownUntil: 0
      });
    }
    return this.models.get(id);
  }

  _p(id) {
    if (!this.providers.has(id)) {
      this.providers.set(id, {
        attempts: 0, successes: 0, timeouts: 0, rateLimits: 0,
        consecutiveFailures: 0, cooldownUntil: 0
      });
    }
    return this.providers.get(id);
  }

  recordSuccess(modelId, latencyMs = 0) {
    const prov = providerOfModel(modelId);
    const m = this._m(modelId);
    const p = this._p(prov);
    const t = this.now();
    m.attempts++; m.successes++; m.consecutiveFailures = 0; m.totalLatencyMs += latencyMs; m.lastSuccessAt = t; m.cooldownUntil = 0;
    p.attempts++; p.successes++; p.consecutiveFailures = 0; p.cooldownUntil = 0;
  }

  recordFailure(modelId, errorCode, retryAfterSeconds = null) {
    const prov = providerOfModel(modelId);
    const m = this._m(modelId);
    const p = this._p(prov);
    const t = this.now();
    const code = String(errorCode || '').toUpperCase();
    m.attempts++; m.consecutiveFailures++;
    p.attempts++; p.consecutiveFailures++;

    if (code.includes('TIMEOUT') || code === 'HTTP_504' || code === 'HTTP_408') {
      m.timeouts++; p.timeouts++;
      if (m.timeouts >= 2) m.cooldownUntil = t + this.modelTimeoutCooldownMs;
      if (p.timeouts >= 2) p.cooldownUntil = t + this.providerTimeoutCooldownMs;
    } else if (code.includes('RATE_LIMIT') || code === 'HTTP_429') {
      m.rateLimits++; p.rateLimits++;
      const waitMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? retryAfterSeconds * 1000
        : this.rateLimitDefaultMs;
      m.cooldownUntil = t + waitMs;
    } else if (code.includes('TRUNCATED') || code.includes('OUTPUT_TOKEN_LIMIT')) {
      m.truncations++;
      if (m.truncations >= 2) m.cooldownUntil = t + 60_000;
    } else {
      m.invalidOutputs++;
      if (m.consecutiveFailures >= 3) m.cooldownUntil = t + 60_000;
    }
  }

  isEligible(modelId) {
    const t = this.now();
    const m = this._m(modelId);
    const p = this._p(providerOfModel(modelId));
    return t >= m.cooldownUntil && t >= p.cooldownUntil;
  }

  /**
   * Ranks candidate models favoring healthy, non-timed-out, diverse providers.
   */
  selectRanked(candidates, preferExcludeModels = new Set()) {
    const t = this.now();
    const scored = candidates.map((c) => {
      const m = this._m(c.id);
      const p = this._p(c.provider);
      const cooling = t < m.cooldownUntil || t < p.cooldownUntil;
      let penalty = 0;
      if (m.timeouts > 0) penalty += m.timeouts * 35;
      if (p.timeouts > 0) penalty += p.timeouts * 20;
      if (m.truncations > 0) penalty += m.truncations * 25;
      if (m.rateLimits > 0) penalty += m.rateLimits * 20;
      if (preferExcludeModels.has(c.id)) penalty += 40;
      const bonus = m.successes > 0 ? Math.min(15, m.successes * 5) : 0;
      return { ...c, cooling, adjustedScore: (c.score || 60) + bonus - penalty };
    });
    const healthy = scored.filter((s) => !s.cooling);
    const pool = healthy.length > 0 ? healthy : [];
    pool.sort((a, b) => b.adjustedScore - a.adjustedScore || a.id.localeCompare(b.id));
    return pool;
  }

  snapshot() {
    return {
      models: Object.fromEntries(this.models.entries()),
      providers: Object.fromEntries(this.providers.entries())
    };
  }
}

/**
 * Atomic persistent checkpoint store (never stores credentials or secrets).
 */
export function getCheckpointDir(deliveryRoot, projectId) {
  return path.join(deliveryRoot, CHECKPOINT_DIR_NAME, String(projectId).replace(/[^a-zA-Z0-9_-]/g, ''));
}

export function saveCheckpoint(deliveryRoot, projectId, data, fileContents = {}) {
  const dir = getCheckpointDir(deliveryRoot, projectId);
  const filesDir = path.join(dir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  const hashes = {};
  for (const [relPath, content] of Object.entries(fileContents)) {
    const check = validateProposalPath(relPath);
    if (!check.ok) throw Error(check.code);
    const dest = path.join(filesDir, check.path);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.tmp';
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, dest);
    hashes[check.path] = sha(content);
  }
  const cpPath = path.join(dir, 'checkpoint.json');
  const tmpCp = cpPath + '.tmp';
  const payload = { ...data, fileHashes: { ...(data.fileHashes || {}), ...hashes }, updatedAt: new Date().toISOString() };
  fs.writeFileSync(tmpCp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpCp, cpPath);
  return { checkpointPath: cpPath, fileHashes: payload.fileHashes };
}

export function loadCheckpoint(deliveryRoot, projectId) {
  const dir = getCheckpointDir(deliveryRoot, projectId);
  const cpPath = path.join(dir, 'checkpoint.json');
  if (!fs.existsSync(cpPath)) return { ok: false, code: 'CHECKPOINT_NOT_FOUND' };
  let cp;
  try {
    cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
  } catch {
    return { ok: false, code: 'CHECKPOINT_CORRUPTED' };
  }
  if (!cp || cp.projectId !== projectId || cp.executionMode !== 'gateway' || !cp.fileHashes) {
    return { ok: false, code: 'CHECKPOINT_INVALID' };
  }
  const files = {};
  for (const relPath of Object.keys(cp.completedFiles || {})) {
    const check = validateProposalPath(relPath);
    if (!check.ok) return { ok: false, code: 'CHECKPOINT_INVALID_PATH' };
    const full = path.join(dir, 'files', check.path);
    if (!fs.existsSync(full)) return { ok: false, code: 'CHECKPOINT_FILE_MISSING' };
    const content = fs.readFileSync(full, 'utf8');
    if (sha(content) !== cp.fileHashes[check.path]) {
      return { ok: false, code: 'CHECKPOINT_HASH_MISMATCH', file: check.path };
    }
    files[check.path] = content;
  }
  return { ok: true, checkpoint: cp, files };
}

/**
 * Parses node:test runner output from either verification_output (pass) or feedback (fail).
 */
export function parseNodeTestOutput(rawText) {
  const text = String(rawText || '');
  if (!text.trim()) {
    return { discovered: 0, passed: 0, failed: 0, skipped: 0, status: 'TESTS_NOT_STARTED' };
  }
  const testsM = /\btests\s+(\d+)/i.exec(text);
  const passM = /\bpass\s+(\d+)/i.exec(text);
  const failM = /\bfail\s+(\d+)/i.exec(text);
  const skipM = /\bskipped\s+(\d+)/i.exec(text);
  const discovered = testsM ? Number(testsM[1]) : 0;
  const passed = passM ? Number(passM[1]) : 0;
  const failed = failM ? Number(failM[1]) : 0;
  const skipped = skipM ? Number(skipM[1]) : 0;

  if (/MODULE_NOT_FOUND|Cannot find module|ReferenceError:\s*(?:document|window|localStorage) is not defined|SyntaxError:/i.test(text)) {
    return { discovered, passed, failed, skipped, status: 'MODULE_LOAD_FAILED' };
  }
  if (/sandbox.*failed|AppContainer.*error/i.test(text)) {
    return { discovered, passed, failed, skipped, status: 'SANDBOX_START_FAILED' };
  }
  if (discovered === 0 && !passM && !failM) {
    return { discovered: 0, passed: 0, failed: 0, skipped: 0, status: 'NO_TESTS_FOUND' };
  }
  if (failed > 0) {
    return { discovered, passed, failed, skipped, status: 'TEST_ASSERTION_FAILED' };
  }
  if (passed > 0 && failed === 0) {
    return { discovered, passed, failed, skipped, status: 'TESTS_PASSED' };
  }
  return { discovered, passed, failed, skipped, status: 'REPORT_PARSE_FAILED' };
}

/**
 * Normalizes a sandbox failure log for repeated-failure detection (ignores temp dirs, PIDs, timestamps).
 */
export function normalizeFailureFingerprint(rawText) {
  const cleaned = String(rawText || '')
    .replace(/[A-Za-z]:\\[^\s'"]*?devbridge-[^\s'"]*?\\ws\\/gi, '<WS>/')
    .replace(/\b\d+(?:\.\d+)?ms\b/g, '<MS>')
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '<TS>')
    .replace(/\bpid\s*\d+/gi, '<PID>')
    .trim();
  return sha(cleaned.slice(0, 2000));
}

/**
 * Evidence-based root-cause diagnosis distinguishing app defects, test defects, and infrastructure failures.
 */
export function diagnoseFailure(feedbackText, targets, kind) {
  const text = String(feedbackText || '');
  const stats = parseNodeTestOutput(text);

  if (stats.status === 'SANDBOX_START_FAILED') {
    return {
      category: 'SANDBOX_START_FAILED',
      affectedComponent: 'infrastructure',
      affectedFiles: [],
      confidence: 'high',
      recommendedAction: 'Inspect Windows AppContainer launcher; do NOT spend AI correction requests.',
      needsAiCorrection: false,
      stats
    };
  }
  if (/ReferenceError:\s*(?:document|window|localStorage) is not defined/i.test(text) && targets.includes('app.js')) {
    return {
      category: 'MODULE_LOAD_FAILED',
      affectedComponent: 'application',
      affectedFiles: ['app.js'],
      confidence: 'high',
      recommendedAction: 'Guard browser-only DOM/localStorage access with typeof document !== "undefined".',
      needsAiCorrection: true,
      stats
    };
  }
  if (/is not a function/i.test(text) && targets.includes('app.js')) {
    return {
      category: 'MODULE_LOAD_FAILED',
      affectedComponent: 'application',
      affectedFiles: ['app.js'],
      confidence: 'high',
      recommendedAction: 'Verify app.js module.exports matches required contract.',
      needsAiCorrection: true,
      stats
    };
  }
  // AssertionError with + 0 / - -0 strictly inside test file is a test assertion bug
  if (/\+\s*0\s*\n\s*-\s*-0/.test(text) && /test[\\/]app\.test\.cjs/i.test(text)) {
    return {
      category: 'TEST_ASSERTION_FAILED',
      affectedComponent: 'test',
      affectedFiles: ['test/app.test.cjs'],
      confidence: 'high',
      recommendedAction: 'Fix -0 assertion in test/app.test.cjs (use 0 instead of -monthlyBudget when 0).',
      needsAiCorrection: true,
      stats
    };
  }
  const affectedFiles = identifyAffectedFiles(text, targets, kind);
  return {
    category: stats.status,
    affectedComponent: affectedFiles.every((f) => f.startsWith('test/')) ? 'test' : 'application',
    affectedFiles,
    confidence: 'medium',
    recommendedAction: `Targeted correction for ${affectedFiles.join(', ')}.`,
    needsAiCorrection: true,
    stats
  };
}

/**
 * Validates AI-generated tests actually import the real application module instead of mocking business logic.
 */
export function validateTestIntegrity(testSource, appEntryPath = 'app.js') {
  const src = String(testSource || '');
  const base = path.basename(appEntryPath);
  const issues = [];
  if (!/node:test/.test(src)) issues.push('Test file must use built-in node:test.');
  if (!new RegExp(`require\\(['"]\\.\\.?\\/(?:src\\/)?${base.replace('.', '\\.')}['"]\\)`).test(src)) {
    issues.push(`Test file must import the real application module (${appEntryPath}) instead of duplicating logic.`);
  }
  if (/\/\/\s*mocking\s+the\s+app\.js/i.test(src)) {
    issues.push('Detected duplicate mock business logic instead of testing real exports.');
  }
  if (/assert(?:\.ok)?\(\s*true\s*\)/.test(src) && !/strictEqual|deepEqual|deepStrictEqual|throws|match/.test(src)) {
    issues.push('Test contains only trivial assert(true) checks.');
  }
  return { ok: issues.length === 0, issues };
}

/**
 * Classifies Codex CHANGES_REQUIRED feedback so evidence/infrastructure defects NEVER trigger code regeneration.
 */
export function classifyReviewIssues(summary = '', corrections = []) {
  const text = [summary, ...(Array.isArray(corrections) ? corrections : [])].join('\n');
  const buckets = {
    evidenceInfrastructure: [],
    uiCss: [],
    applicationLogic: [],
    tests: []
  };
  const items = Array.isArray(corrections) && corrections.length ? corrections : [summary];
  for (const item of items) {
    const s = String(item || '');
    if (/authoritative.*evidence|playwright.*narrative|source fingerprint|verification envelope/i.test(s)) {
      buckets.evidenceInfrastructure.push(s);
    } else if (/css|layout|overflow|grid|reduced-motion|touch target|label|chart.*height/i.test(s)) {
      buckets.uiCss.push(s);
    } else if (/test|assertion|mock/i.test(s)) {
      buckets.tests.push(s);
    } else if (s.trim()) {
      buckets.applicationLogic.push(s);
    }
  }
  const requiresAppRegeneration = buckets.applicationLogic.length > 0 || buckets.uiCss.length > 0 || buckets.tests.length > 0;
  return { buckets, requiresAppRegeneration, raw: text.slice(0, 1000) };
}

/**
 * Preserves the best verified candidate revision across correction attempts so regressions never overwrite good work.
 */
export class RevisionHistoryStore {
  constructor() {
    this.revisions = [];
  }

  record({ revision, candidateId, files, passed, failed, mandatoryOk, failureFingerprint = null, correctionOutputHash = null }) {
    const entry = {
      revision,
      candidateId,
      files: { ...files },
      passed: Number(passed) || 0,
      failed: Number(failed) || 0,
      mandatoryOk: Boolean(mandatoryOk),
      failureFingerprint,
      correctionOutputHash,
      recordedAt: new Date().toISOString()
    };
    const isDuplicateOutput = Boolean(
      correctionOutputHash && this.revisions.some((r) => r.correctionOutputHash === correctionOutputHash)
    );
    const isRepeatedFailure = Boolean(
      failureFingerprint && this.revisions.some((r) => r.failureFingerprint === failureFingerprint)
    );
    this.revisions.push(entry);
    return { entry, isDuplicateOutput, isRepeatedFailure };
  }

  getBestCandidate() {
    if (this.revisions.length === 0) return null;
    const sorted = [...this.revisions].sort((a, b) => {
      if (a.mandatoryOk !== b.mandatoryOk) return a.mandatoryOk ? -1 : 1;
      if (a.failed !== b.failed) return a.failed - b.failed;
      return b.passed - a.passed;
    });
    return sorted[0];
  }
}

/**
 * Identifies which file(s) need correction from sandbox failure text or review feedback.
 */
export function identifyAffectedFiles(feedbackText, targets, kind) {
  const text = String(feedbackText || '').toLowerCase();
  const hits = targets.filter((t) => text.includes(t.toLowerCase()) || text.includes(path.basename(t).toLowerCase()));
  if (hits.length > 0) return hits;
  if (kind === 'web' && /css|layout|responsive|overflow|theme|color|style/i.test(text) && targets.includes('style.css')) {
    return ['style.css'];
  }
  if (kind === 'web' && /html|markup|link|script|element|id=/i.test(text) && targets.includes('index.html')) {
    return ['index.html'];
  }
  const primary = targets.find((t) => !t.startsWith('test/'));
  return primary ? [primary] : targets.slice(0, 1);
}
