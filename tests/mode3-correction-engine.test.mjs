import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BestCandidateTracker,
  CorrectionLoopGuard,
  buildSharedContract,
  buildTargetedCorrectionPrompt,
  classifyFailureDetailed,
  validateGeneratedTestsQuality
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/correction-engine.mjs';

const WEB_TARGETS = ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'];

test('classifyFailureDetailed covers logic, test, browser init, exports, CSS, storage, and infrastructure accurately', () => {
  assert.equal(classifyFailureDetailed('ReferenceError: document is not defined', WEB_TARGETS, 'web').category, 'BROWSER_COMPATIBILITY_ERROR');
  assert.deepEqual(classifyFailureDetailed('ReferenceError: document is not defined', WEB_TARGETS, 'web').affectedFiles, ['app.js']);

  assert.equal(classifyFailureDetailed('TypeError: api.calculateTotals is not a function', WEB_TARGETS, 'web').category, 'CROSS_FILE_INTERFACE_ERROR');
  assert.equal(classifyFailureDetailed('Expected ₹7,500 but received ₹12,500 AssertionError', WEB_TARGETS, 'web').category, 'APPLICATION_LOGIC_ERROR');
  assert.equal(classifyFailureDetailed('Mobile dashboard horizontal overflow at 390px', WEB_TARGETS, 'web').category, 'CSS_LAYOUT_ERROR');
  assert.deepEqual(classifyFailureDetailed('Mobile dashboard horizontal overflow at 390px', WEB_TARGETS, 'web').affectedFiles, ['style.css']);

  assert.equal(classifyFailureDetailed('AssertionError in test/app.test.cjs\n+ 0\n- -0', WEB_TARGETS, 'web').category, 'TEST_IMPLEMENTATION_ERROR');
  assert.equal(classifyFailureDetailed('Cannot find module ../wrong.js in test/app.test.cjs', WEB_TARGETS, 'web').category, 'MODULE_IMPORT_ERROR');

  // Infrastructure defects MUST NOT trigger AI code regeneration
  const infra1 = classifyFailureDetailed('SANDBOX_START_FAILED AppContainer error', WEB_TARGETS, 'web');
  assert.equal(infra1.category, 'SANDBOX_INFRASTRUCTURE_ERROR');
  assert.equal(infra1.needsAiCorrection, false);

  const infra2 = classifyFailureDetailed('SOURCE_FINGERPRINT_MISMATCH', WEB_TARGETS, 'web');
  assert.equal(infra2.category, 'EVIDENCE_MISMATCH');
  assert.equal(infra2.needsAiCorrection, false);

  const infra3 = classifyFailureDetailed('BROWSER_EVIDENCE_MISSING', WEB_TARGETS, 'web');
  assert.equal(infra3.category, 'REVIEW_METADATA_ERROR');
  assert.equal(infra3.needsAiCorrection, false);

  assert.equal(classifyFailureDetailed('GATEWAY_TIMEOUT HTTP_504', WEB_TARGETS, 'web').needsAiCorrection, false);
  assert.equal(classifyFailureDetailed('localStorage QuotaExceededError', WEB_TARGETS, 'web').category, 'STORAGE_ERROR');
});

test('CorrectionLoopGuard detects unchanged output, repeated ineffective corrections, and regressions', () => {
  const guard = new CorrectionLoopGuard({ maxSameError: 2, maxTotalRounds: 4 });
  guard.recordAttempt({
    errorFingerprint: 'err-a',
    sourceFingerprint: 'src-1',
    targetedFiles: ['app.js'],
    provider: 'groq',
    model: 'groq/openai/gpt-oss-120b',
    passedBefore: 5,
    passedAfter: 4,
    failedIdsBefore: ['t1'],
    failedIdsAfter: ['t1', 't2']
  });
  const unchanged = guard.evaluateNext({ errorFingerprint: 'err-a', proposedSourceHash: 'src-1', previousSourceHash: 'src-1' });
  assert.equal(unchanged.shouldStop, true);
  assert.ok(unchanged.reasons.includes('UNCHANGED_SOURCE_OUTPUT'));
  assert.equal(unchanged.introducedRegression, true);
  assert.equal(unchanged.recommendModelSwitch, true);

  guard.recordAttempt({
    errorFingerprint: 'err-a',
    sourceFingerprint: 'src-2',
    targetedFiles: ['app.js'],
    provider: 'cloudflare',
    model: 'cloudflare/@cf/qwen/qwen2.5-coder-32b-instruct',
    passedBefore: 4,
    passedAfter: 4
  });
  const repeated = guard.evaluateNext({ errorFingerprint: 'err-a', proposedSourceHash: 'src-3', previousSourceHash: 'src-2' });
  assert.equal(repeated.shouldStop, true);
  assert.equal(repeated.stopCode, 'REPEATED_INEFFECTIVE_CORRECTION');
});

test('BestCandidateTracker preserves stable verified revision when a correction introduces regressions', () => {
  const tracker = new BestCandidateTracker();
  tracker.consider({ candidate: { id: 'c1' }, fileContents: { 'app.js': 'good' }, mandatoryPassed: 1, mandatoryTotal: 1, testsPassed: 10, securityOk: true, browserOk: true });
  const reg = tracker.consider({ candidate: { id: 'c2' }, fileContents: { 'app.js': 'bad' }, mandatoryPassed: 0, mandatoryTotal: 1, testsPassed: 12, securityOk: true, browserOk: false });
  assert.equal(reg.kept, 'previous');
  assert.equal(reg.regressed, true);
  assert.equal(tracker.getBest().candidate.id, 'c1');
});

test('validateGeneratedTestsQuality rejects mocked local business logic, missing imports, and skipped tests', () => {
  const mocked = `
    const test = require('node:test');
    const assert = require('node:assert/strict');
    function calculateTotals(txs) { return txs.length; }
    test('fake', () => { assert.equal(calculateTotals([1]), 1); assert.ok(true); });
  `;
  const r1 = validateGeneratedTestsQuality(mocked, 'app.js');
  assert.equal(r1.ok, false);
  assert.ok(r1.issues.some((i) => i.includes('does not import')));
  assert.ok(r1.issues.some((i) => i.includes('duplicates application business logic')));

  const good = `
    const test = require('node:test');
    const assert = require('node:assert/strict');
    const { add } = require('../app.js');
    test('add', () => { assert.equal(add(2, 3), 5); assert.equal(add(0, 0), 0); });
  `;
  assert.equal(validateGeneratedTestsQuality(good, 'app.js').ok, true);
});

test('buildSharedContract and buildTargetedCorrectionPrompt include required contract and avoid repeating ineffective fixes', () => {
  const contract = buildSharedContract({
    kind: 'web',
    targets: WEB_TARGETS,
    fileContents: {
      'index.html': '<input id="amount" class="field" />',
      'app.js': 'module.exports = { calculateTotals, addTransaction };'
    }
  });
  assert.deepEqual(contract.domIds, ['amount']);
  assert.deepEqual(contract.exportedSymbols, ['calculateTotals', 'addTransaction']);

  const prompt = buildTargetedCorrectionPrompt({
    requirementText: 'Calculate INR totals accurately',
    diagnosis: classifyFailureDetailed('Expected 7500 received 12500 AssertionError', WEB_TARGETS, 'web'),
    fileSpec: { path: 'app.js' },
    currentSource: 'module.exports = {};',
    contract,
    previousIneffective: ['Do not hardcode 0'],
    remainingTokens: 3200
  });
  assert.ok(prompt.includes('calculateTotals'));
  assert.ok(prompt.includes('Do not hardcode 0'));
  assert.ok(prompt.includes('3200'));
});
