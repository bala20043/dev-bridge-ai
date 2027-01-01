import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildCanonicalSourceManifest,
  createCandidateRevision,
  deriveRoleRevision,
  isEvidenceValidForCandidate,
  normalizeCanonicalPaths,
  verifyCandidateIntegrity
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/candidate-identity.mjs';
import {
  sealBrowserEvidence,
  verifyAuthoritativeBrowserEvidence
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/browser-evidence.mjs';
import {
  buildUnifiedVerificationReport,
  classifyReviewDecision,
  constructCodexReviewInput,
  runReviewPreflight
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/review-pipeline.mjs';

const FILES_V1 = {
  'index.html': '<!doctype html><html><head><title>App</title><link rel="stylesheet" href="./style.css"></head><body><script src="./app.js"></script></body></html>',
  'style.css': 'body{margin:0}@media (prefers-reduced-motion:reduce){*{transition:none}}',
  'app.js': 'function add(a,b){return a+b;}if(typeof module!=="undefined"){module.exports={add};}',
  'test/app.test.cjs': "const test=require('node:test');const assert=require('node:assert/strict');const {add}=require('../app.js');test('add',()=>{assert.equal(add(1,2),3);assert.equal(add(0,0),0);});"
};

const FILES_V2 = {
  ...FILES_V1,
  'app.js': 'function add(a,b){return a+b+1;}if(typeof module!=="undefined"){module.exports={add};}'
};

const PLAN = { summary: 'Test plan', tasks: [{ taskKey: 'main' }] };
const SIGNING_KEY = crypto.randomBytes(32);

function makeSandbox(cand, overrides = {}) {
  return {
    verificationType: 'sandbox',
    projectId: cand.projectId,
    taskId: cand.taskId,
    candidateId: cand.candidateId,
    sourceFingerprint: cand.sourceFingerprint,
    proposalId: 'prop_test_1',
    enforcementLevel: 'OS_SANDBOX_ENFORCED',
    passed: true,
    passedCount: 4,
    failed: 0,
    skipped: 0,
    ...overrides
  };
}

function makeBrowser(cand, overrides = {}) {
  return sealBrowserEvidence({
    verificationType: 'browser',
    projectId: cand.projectId,
    taskId: cand.taskId,
    candidateId: cand.candidateId,
    sourceFingerprint: cand.sourceFingerprint,
    runner: 'devbridge-cdp',
    browser: 'msedge.exe',
    passed: 10,
    failed: 0,
    skipped: 0,
    checks: [],
    uiFindings: [],
    externalRequests: [],
    status: 'PASSED',
    ...overrides
  }, SIGNING_KEY);
}

test('Candidate identity: deterministic canonical ordering, duplicate and case-collision rejection', () => {
  const m1 = buildCanonicalSourceManifest({ 'style.css': 'a', 'app.js': 'b', 'index.html': 'c' });
  const m2 = buildCanonicalSourceManifest({ 'index.html': 'c', 'app.js': 'b', 'style.css': 'a' });
  assert.equal(m1.sourceFingerprint, m2.sourceFingerprint);
  assert.deepEqual(m1.canonicalOrder, ['app.js', 'index.html', 'style.css']);

  assert.throws(() => normalizeCanonicalPaths(['app.js', 'APP.JS']), /CASE_COLLISION_PATH/);
  assert.throws(() => normalizeCanonicalPaths(['app.js', 'app.js']), /DUPLICATE_CANDIDATE_PATH/);
});

test('Candidate identity: baseline vs candidate lineage and byte-change detection', () => {
  const base = createCandidateRevision({ projectId: 'prj-1', taskId: 'tsk-1', revision: 0, role: 'baseline', fileContents: { 'index.html': '' } });
  const gen = createCandidateRevision({ projectId: 'prj-1', taskId: 'tsk-1', revision: 1, role: 'generated', parentCandidateId: base.candidateId, parentSourceFingerprint: base.sourceFingerprint, fileContents: FILES_V1 });
  const tested = deriveRoleRevision(gen, 'tested', 'SANDBOX_VERIFIED');
  assert.equal(Object.isFrozen(gen), true);
  assert.equal(tested.parentCandidateId, gen.candidateId);
  assert.equal(tested.sourceFingerprint, gen.sourceFingerprint);
  assert.notEqual(base.sourceFingerprint, gen.sourceFingerprint);

  assert.equal(verifyCandidateIntegrity(gen, FILES_V1).ok, true);
  const changed = verifyCandidateIntegrity(gen, FILES_V2);
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'SOURCE_FINGERPRINT_MISMATCH');
});

test('Authoritative browser evidence: rejects untrusted JSON, tampered signatures, wrong project/task, and stale candidate', () => {
  const c1 = createCandidateRevision({ projectId: 'prj-1', taskId: 'tsk-1', revision: 1, role: 'tested', fileContents: FILES_V1 });
  const c2 = createCandidateRevision({ projectId: 'prj-1', taskId: 'tsk-1', revision: 2, role: 'tested', fileContents: FILES_V2 });
  const valid = makeBrowser(c1);
  assert.equal(verifyAuthoritativeBrowserEvidence(valid, c1, SIGNING_KEY).ok, true);

  // Untrusted AI-generated report without backend signature
  const fake = { ...valid };
  delete fake.integrity;
  assert.equal(verifyAuthoritativeBrowserEvidence(fake, c1, SIGNING_KEY).code, 'UNTRUSTED_BROWSER_EVIDENCE');

  // Tampered passed count after signing
  const tampered = { ...valid, passed: 99 };
  assert.equal(verifyAuthoritativeBrowserEvidence(tampered, c1, SIGNING_KEY).code, 'INVALID_EVIDENCE_SIGNATURE');

  // Stale evidence from c1 used against c2
  assert.equal(verifyAuthoritativeBrowserEvidence(valid, c2, SIGNING_KEY).code, 'STALE_VERIFICATION');

  // Wrong project / task evidence
  const wrongProj = makeBrowser(c1, { projectId: 'prj-other' });
  assert.equal(verifyAuthoritativeBrowserEvidence(wrongProj, c1, SIGNING_KEY).code, 'WRONG_PROJECT_EVIDENCE');
  const wrongTask = makeBrowser(c1, { taskId: 'tsk-other' });
  assert.equal(verifyAuthoritativeBrowserEvidence(wrongTask, c1, SIGNING_KEY).code, 'WRONG_TASK_EVIDENCE');
});

test('Review preflight: passes valid candidate, rejects missing/mismatched evidence, returns READY_FOR_REVIEW_APPROVAL when budget exhausted', () => {
  const cand = createCandidateRevision({ projectId: 'prj-1', taskId: 'tsk-1', revision: 1, role: 'tested', fileContents: FILES_V1 });
  const sandbox = makeSandbox(cand);
  const browser = makeBrowser(cand);
  const unified = buildUnifiedVerificationReport({
    candidate: cand,
    kind: 'web',
    requiredFiles: Object.keys(FILES_V1),
    sandboxEvidence: sandbox,
    browserEvidence: browser,
    uiQualityReport: { ok: true, findings: [] },
    testQualityReport: { ok: true, issues: [] },
    requirements: [{ id: 'REQ-1', mandatory: true }],
    integrityCheck: verifyCandidateIntegrity(cand, FILES_V1)
  });
  assert.equal(unified.allMandatoryVerified, true);

  // Full pass
  const okRes = runReviewPreflight({
    candidate: cand, fileContents: FILES_V1, savedPlan: PLAN, requiredFiles: Object.keys(FILES_V1),
    sandboxEvidence: sandbox, browserEvidence: browser, unifiedReport: unified,
    requireBrowserEvidence: true, codexUsed: 2, codexLimit: 3, signingKey: SIGNING_KEY
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'PREFLIGHT_PASSED');

  // Missing browser evidence
  const noBrowser = runReviewPreflight({
    candidate: cand, fileContents: FILES_V1, savedPlan: PLAN, requiredFiles: Object.keys(FILES_V1),
    sandboxEvidence: sandbox, browserEvidence: null, unifiedReport: unified,
    requireBrowserEvidence: true, codexUsed: 1, codexLimit: 3, signingKey: SIGNING_KEY
  });
  assert.equal(noBrowser.ok, false);
  assert.equal(noBrowser.status, 'BROWSER_EVIDENCE_MISSING');

  // Missing sandbox evidence
  const noSandbox = runReviewPreflight({
    candidate: cand, fileContents: FILES_V1, savedPlan: PLAN, requiredFiles: Object.keys(FILES_V1),
    sandboxEvidence: null, browserEvidence: browser, unifiedReport: unified,
    requireBrowserEvidence: true, codexUsed: 1, codexLimit: 3, signingKey: SIGNING_KEY
  });
  assert.equal(noSandbox.ok, false);
  assert.equal(noSandbox.status, 'EVIDENCE_INCOMPLETE');

  // Exhausted Codex budget after all technical checks pass -> READY_FOR_REVIEW_APPROVAL
  const budgetEx = runReviewPreflight({
    candidate: cand, fileContents: FILES_V1, savedPlan: PLAN, requiredFiles: Object.keys(FILES_V1),
    sandboxEvidence: sandbox, browserEvidence: browser, unifiedReport: unified,
    requireBrowserEvidence: true, codexUsed: 3, codexLimit: 3, signingKey: SIGNING_KEY
  });
  assert.equal(budgetEx.ok, false);
  assert.equal(budgetEx.status, 'READY_FOR_REVIEW_APPROVAL');
  assert.equal(budgetEx.preflightTechnicalPass, true);
});

test('Codex review input separates trusted evidence from untrusted app text and decision handling never forces ACCEPTED', () => {
  const cand = createCandidateRevision({ projectId: 'prj-1', taskId: 'tsk-1', revision: 1, role: 'tested', fileContents: FILES_V1 });
  const payload = constructCodexReviewInput({
    candidate: cand,
    requirements: [{ id: 'REQ-1', sourceText: 'Test' }],
    savedPlan: PLAN,
    fileContents: FILES_V1,
    sandboxEvidence: makeSandbox(cand),
    browserEvidence: makeBrowser(cand),
    unifiedReport: null
  });
  assert.equal(payload.trustedVerificationEvidence.authoritative, true);
  assert.ok(payload.untrustedApplicationContent.sources.length === 4);

  assert.equal(classifyReviewDecision('ACCEPTED').canDeliver, true);
  assert.equal(classifyReviewDecision('CHANGES_REQUIRED').canDeliver, false);
  assert.equal(classifyReviewDecision('CHANGES_REQUIRED').canCorrect, true);
  assert.equal(classifyReviewDecision('REJECTED').canDeliver, false);
  assert.equal(classifyReviewDecision('WEIRD_VALUE').decision, 'OUTCOME_UNKNOWN');
});
