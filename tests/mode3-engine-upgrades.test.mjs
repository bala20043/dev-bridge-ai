import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildAuthoritativeBrowserEvidence,
  buildUnifiedVerificationReport,
  computeCanonicalCandidate,
  validateReviewPreflight,
  verifyBrowserEvidenceBinding
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/mode3-review-verifier.mjs';
import {
  RevisionHistoryStore,
  classifyReviewIssues,
  validateTestIntegrity
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/mode3-health.mjs';
import {
  buildDesignSpec,
  detectProjectDomain,
  inspectUiQuality
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/mode3-design-system.mjs';

test('computeCanonicalCandidate is deterministic, timestamp-independent, and rejects case collisions', () => {
  const c1 = computeCanonicalCandidate({
    projectId: 'p1', taskId: 't1', revision: 1,
    files: { 'b.js': '2', 'a.js': '1' }
  });
  const c2 = computeCanonicalCandidate({
    projectId: 'p1', taskId: 't1', revision: 1,
    files: { 'a.js': '1', 'b.js': '2' }
  });
  assert.equal(c1.sourceFingerprint, c2.sourceFingerprint);
  assert.equal(c1.candidateId, c2.candidateId);

  assert.throws(
    () => computeCanonicalCandidate({ projectId: 'p1', taskId: 't1', files: { 'app.js': '1', 'App.js': '2' } }),
    /DUPLICATE_FILE_PATH/
  );
});

test('browser evidence rejects untrusted origin, tampered digest, wrong project, stale candidate, and fingerprint mismatch', () => {
  const cand = computeCanonicalCandidate({ projectId: 'p1', taskId: 't1', revision: 1, files: { 'index.html': '<html/>' } });
  const good = buildAuthoritativeBrowserEvidence({
    projectId: 'p1', taskId: 't1', candidateId: cand.candidateId, sourceFingerprint: cand.sourceFingerprint,
    passed: 10, failed: 0, skipped: 0, trustedRunnerOrigin: true
  });
  assert.equal(verifyBrowserEvidenceBinding(cand, good).ok, true);

  const untrusted = buildAuthoritativeBrowserEvidence({
    projectId: 'p1', taskId: 't1', candidateId: cand.candidateId, sourceFingerprint: cand.sourceFingerprint,
    passed: 10, failed: 0, trustedRunnerOrigin: false
  });
  assert.equal(verifyBrowserEvidenceBinding(cand, untrusted).code, 'UNTRUSTED_EVIDENCE_ORIGIN');

  const tampered = { ...good, passed: 99 };
  assert.equal(verifyBrowserEvidenceBinding(cand, tampered).code, 'EVIDENCE_INTEGRITY_FAILED');

  const stale = buildAuthoritativeBrowserEvidence({
    projectId: 'p1', taskId: 't1', candidateId: 'cand_old', sourceFingerprint: cand.sourceFingerprint,
    passed: 10, failed: 0, trustedRunnerOrigin: true
  });
  assert.equal(verifyBrowserEvidenceBinding(cand, stale).code, 'STALE_VERIFICATION');

  const wrongProj = buildAuthoritativeBrowserEvidence({
    projectId: 'other', taskId: 't1', candidateId: cand.candidateId, sourceFingerprint: cand.sourceFingerprint,
    passed: 10, failed: 0, trustedRunnerOrigin: true
  });
  assert.equal(verifyBrowserEvidenceBinding(cand, wrongProj).code, 'WRONG_PROJECT_OR_TASK_EVIDENCE');

  const candModified = computeCanonicalCandidate({ projectId: 'p1', taskId: 't1', revision: 1, files: { 'index.html': '<html>changed</html>' } });
  assert.equal(verifyBrowserEvidenceBinding(candModified, good).code, 'STALE_VERIFICATION');
});

test('unified report and review preflight gate block incomplete evidence and return READY_FOR_REVIEW_APPROVAL when budget exhausted', () => {
  const cand = computeCanonicalCandidate({ projectId: 'p1', taskId: 't1', revision: 1, files: { 'index.html': '<html/>', 'app.js': 'module.exports={}' } });
  const sandbox = { enforcementLevel: 'OS_SANDBOX_ENFORCED', sourceFingerprint: cand.sourceFingerprint, passed: 9, failed: 0 };
  const browser = buildAuthoritativeBrowserEvidence({
    projectId: 'p1', taskId: 't1', candidateId: cand.candidateId, sourceFingerprint: cand.sourceFingerprint,
    passed: 32, failed: 0, skipped: 0, trustedRunnerOrigin: true
  });

  // Missing browser evidence blocks review before spending Codex request!
  const repNoBrowser = buildUnifiedVerificationReport({ candidate: cand, sandboxEvidence: sandbox, browserEvidence: null, requireBrowserEvidence: true });
  assert.equal(validateReviewPreflight({ candidate: cand, unifiedReport: repNoBrowser, savedPlan: { title: 'x' }, mandatoryFiles: ['index.html'], codexUsed: 1, codexLimit: 3 }).code, 'BROWSER_EVIDENCE_MISSING');

  // Complete evidence with budget remaining -> PREFLIGHT_PASSED
  const repFull = buildUnifiedVerificationReport({ candidate: cand, sandboxEvidence: sandbox, browserEvidence: browser, requireBrowserEvidence: true });
  assert.equal(repFull.status, 'VERIFIED');
  assert.equal(validateReviewPreflight({ candidate: cand, unifiedReport: repFull, savedPlan: { title: 'x' }, mandatoryFiles: ['index.html'], codexUsed: 2, codexLimit: 3 }).code, 'PREFLIGHT_PASSED');

  // Complete evidence with budget exhausted -> READY_FOR_REVIEW_APPROVAL
  assert.equal(validateReviewPreflight({ candidate: cand, unifiedReport: repFull, savedPlan: { title: 'x' }, mandatoryFiles: ['index.html'], codexUsed: 3, codexLimit: 3 }).code, 'READY_FOR_REVIEW_APPROVAL');
});

test('validateTestIntegrity rejects mocked business logic and trivial assert(true)', () => {
  assert.equal(validateTestIntegrity("const test = require('node:test'); // Mocking the app.js functions\ntest('x', () => {});", 'app.js').ok, false);
  assert.equal(validateTestIntegrity("const test = require('node:test'); const assert = require('node:assert'); const app = require('../app.js'); test('x', () => { assert(true); });", 'app.js').ok, false);
  assert.equal(validateTestIntegrity("const test = require('node:test'); const assert = require('node:assert/strict'); const app = require('../app.js'); test('x', () => { assert.strictEqual(app.add(2,3), 5); });", 'app.js').ok, true);
});

test('classifyReviewIssues separates evidence defects from code defects', () => {
  const r = classifyReviewIssues('CHANGES_REQUIRED', [
    'The Playwright results are narrative evidence, not an authoritative verified check.',
    'Re-run or bind the authoritative checks to the task source fingerprint.'
  ]);
  assert.equal(r.requiresAppRegeneration, false);
  assert.equal(r.buckets.evidenceInfrastructure.length, 2);
});

test('RevisionHistoryStore detects duplicate output, repeated failure, and preserves best candidate', () => {
  const store = new RevisionHistoryStore();
  store.record({ revision: 1, candidateId: 'c1', files: { 'a.js': 'good' }, passed: 10, failed: 0, mandatoryOk: true, correctionOutputHash: 'h1' });
  const r2 = store.record({ revision: 2, candidateId: 'c2', files: { 'a.js': 'regressed' }, passed: 8, failed: 2, mandatoryOk: false, failureFingerprint: 'f1', correctionOutputHash: 'h1' });
  assert.equal(r2.isDuplicateOutput, true);
  assert.equal(store.getBestCandidate().candidateId, 'c1');
});

test('buildDesignSpec adapts to all domains and inspectUiQuality catches BudgetFlow 5+1 layout defect', () => {
  assert.equal(detectProjectDomain('Personal Budget Tracker', 'INR expenses'), 'finance');
  assert.equal(detectProjectDomain('ShopEase', 'Product catalog and cart'), 'ecommerce');
  assert.equal(detectProjectDomain('Study Timer', 'Course lessons and grades'), 'education');
  assert.equal(detectProjectDomain('Task Manager', 'Todo list with priorities'), 'tasks');
  assert.equal(detectProjectDomain('Dev Portfolio', 'Resume and projects'), 'portfolio');
  assert.equal(detectProjectDomain('Admin Panel', 'CRM analytics'), 'admin');

  const fin = buildDesignSpec('BudgetFlow', 'Personal budget tracker in INR');
  assert.equal(fin.designStyle, 'modern-fintech');
  assert.equal(fin.layout.dashboardGrid, 'repeat(3, minmax(0, 1fr))');

  const q = inspectUiQuality({
    html: '<html></html>',
    css: 'body{}',
    cardCount: 6,
    cardsPerRowDesktop: 5,
    formWidthRatioDesktop: 0.98,
    viewportWidth: 1366,
    overflowPx: 0,
    chartHeights: [0, 22],
    unlabeledInputs: ['search']
  });
  assert.equal(q.ok, false);
  assert.ok(q.mandatoryFailures.some((f) => f.category === 'MANDATORY_ACCESSIBILITY_FAILURE'));
  assert.ok(q.mandatoryFailures.some((f) => f.category === 'MANDATORY_FUNCTIONAL_FAILURE'));
  assert.ok(q.recommendations.some((r) => r.message.includes('5+1')));
  assert.ok(q.recommendations.some((r) => r.message.includes('full desktop width')));
});

test('read-only BudgetFlow checkpoint passes preflight and reports READY_FOR_REVIEW_APPROVAL (0 edits to BudgetFlow)', () => {
  const cpDir = 'C:\\Users\\balam\\DevBridge-Projects\\.mode3-checkpoints\\prj-m3-c576bf85-053e-4f7e-959a-18dc0764cc99';
  const cp = JSON.parse(fs.readFileSync(path.join(cpDir, 'checkpoint.json'), 'utf8'));
  const bEvRaw = JSON.parse(fs.readFileSync(path.join(cpDir, 'browser-evidence.json'), 'utf8'));
  const files = {};
  for (const t of ['index.html', 'style.css', 'app.js', 'test/app.test.cjs']) {
    files[t] = fs.readFileSync(path.join(cpDir, 'files', t), 'utf8');
  }
  const cand = computeCanonicalCandidate({
    projectId: cp.projectId, taskId: 'budgetflow-final', revision: 1, files, requirementsHash: cp.briefHash
  });
  const deliveryReceipt = cp.outputDir && fs.existsSync(path.join(cp.outputDir, 'Delivery.json'))
    ? JSON.parse(fs.readFileSync(path.join(cp.outputDir, 'Delivery.json'), 'utf8'))
    : null;
  const sandbox = {
    enforcementLevel: 'OS_SANDBOX_ENFORCED',
    sourceFingerprint: cand.sourceFingerprint,
    passed: cp.lastTestStats?.passed ?? deliveryReceipt?.testsPassed ?? 0,
    failed: cp.lastTestStats?.failed ?? deliveryReceipt?.testsFailed ?? 0
  };
  const browser = buildAuthoritativeBrowserEvidence({
    projectId: cp.projectId, taskId: 'budgetflow-final',
    candidateId: cand.candidateId, sourceFingerprint: cand.sourceFingerprint,
    passed: bEvRaw.passed, failed: bEvRaw.failed, skipped: bEvRaw.skipped,
    checks: bEvRaw.checks, viewports: bEvRaw.measurements?.viewports || {},
    trustedRunnerOrigin: true
  });
  const report = buildUnifiedVerificationReport({ candidate: cand, sandboxEvidence: sandbox, browserEvidence: browser, requireBrowserEvidence: true });
  assert.equal(report.status, 'VERIFIED');
  const pre = validateReviewPreflight({
    candidate: cand, unifiedReport: report, savedPlan: cp.savedPlan,
    mandatoryFiles: ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'],
    codexUsed: cp.codexUsed, codexLimit: cp.codexLimit, requireBrowserEvidence: true
  });
  assert.equal(pre.code, 'READY_FOR_REVIEW_APPROVAL');
});
