import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  assembleHybridCandidate,
  validateHybridReviewReadiness
} from '../../DevBridge-Custom-Codex/backend/hybrid-candidate-engine.mjs';

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const REQUIRED = ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'];
const BASE_FILES = {
  'index.html': '<!DOCTYPE html><html><head><link rel="stylesheet" href="./style.css"></head><body><script src="./app.js"></script></body></html>',
  'style.css': 'body { margin: 0; }',
  'app.js': 'module.exports = { v: 1 };',
  'test/app.test.cjs': 'const assert = require("node:assert"); assert.ok(true);'
};
const BASE_HASHES = Object.fromEntries(Object.entries(BASE_FILES).map(([k, v]) => [k, sha(v)]));

test('1. partial 1-file correction assembles complete 4-file candidate with separate changed & inherited lists', () => {
  const res = assembleHybridCandidate({
    projectId: 'prj-m2-test',
    taskId: 'task-1',
    revision: 2,
    requiredFiles: REQUIRED,
    previousFiles: BASE_FILES,
    previousHashes: BASE_HASHES,
    proposedFiles: [{ path: 'app.js', content: 'module.exports = { v: 2 };' }]
  });
  assert.equal(res.ok, true);
  assert.equal(res.manifest.requiredFileCount, 4);
  assert.equal(res.manifest.verifiedFileCount, 4);
  assert.deepEqual(res.manifest.changedFiles, ['app.js']);
  assert.deepEqual(res.manifest.inheritedFiles, ['index.html', 'style.css', 'test/app.test.cjs']);
  assert.notEqual(res.candidate.fileHashes['app.js'], BASE_HASHES['app.js']);
  assert.equal(res.candidate.fileHashes['index.html'], BASE_HASHES['index.html']);
});

test('2. rejects missing required file, tampered inherited file, and unauthorized file', () => {
  const missing = assembleHybridCandidate({
    projectId: 'prj-m2-test',
    taskId: 'task-1',
    requiredFiles: REQUIRED,
    previousFiles: { 'app.js': BASE_FILES['app.js'], 'test/app.test.cjs': BASE_FILES['test/app.test.cjs'] },
    proposedFiles: [{ path: 'app.js', content: 'module.exports = { v: 2 };' }]
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'MISSING_REQUIRED_FILE');

  const tampered = assembleHybridCandidate({
    projectId: 'prj-m2-test',
    taskId: 'task-1',
    requiredFiles: REQUIRED,
    previousFiles: { ...BASE_FILES, 'index.html': '<h1>TAMPERED</h1>' },
    previousHashes: BASE_HASHES,
    proposedFiles: [{ path: 'app.js', content: 'module.exports = { v: 2 };' }]
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'INHERITED_FILE_HASH_MISMATCH');

  const unauth = assembleHybridCandidate({
    projectId: 'prj-m2-test',
    taskId: 'task-1',
    requiredFiles: REQUIRED,
    previousFiles: BASE_FILES,
    previousHashes: BASE_HASHES,
    proposedFiles: [{ path: 'evil.sh', content: 'echo hi' }]
  });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.code, 'UNAUTHORIZED_FILE');
});

test('3. validateHybridReviewReadiness blocks partial receipt, missing browser evidence, duplicate run, and exhausted budget', () => {
  const assembled = assembleHybridCandidate({
    projectId: 'prj-m2-test',
    taskId: 'task-1',
    requiredFiles: REQUIRED,
    previousFiles: BASE_FILES,
    previousHashes: BASE_HASHES,
    proposedFiles: REQUIRED.map((f) => ({ path: f, content: BASE_FILES[f] }))
  });
  const goodSandbox = { enforcementLevel: 'OS_SANDBOX_ENFORCED', passedCount: 8, failed: 0 };
  const goodBrowser = {
    candidateId: assembled.candidate.candidateId,
    sourceFingerprint: assembled.candidate.sourceFingerprint,
    status: 'PASSED',
    failed: 0,
    integrity: { authority: 'devbridge-trusted-backend', algorithm: 'hmac-sha256' }
  };

  // Partial receipt promoting only 2 of 4 files -> BLOCKED
  const partialReceipt = validateHybridReviewReadiness({
    candidate: assembled.candidate,
    requiredFiles: REQUIRED,
    promotedHashes: { 'app.js': assembled.candidate.fileHashes['app.js'], 'test/app.test.cjs': assembled.candidate.fileHashes['test/app.test.cjs'] },
    sandboxEvidence: goodSandbox,
    browserEvidence: goodBrowser,
    codexUsed: 3,
    codexLimit: 4
  });
  assert.equal(partialReceipt.ok, false);
  assert.equal(partialReceipt.code, 'INCOMPLETE_CANDIDATE_MANIFEST');

  // Missing browser evidence -> BLOCKED
  const noBrowser = validateHybridReviewReadiness({
    candidate: assembled.candidate,
    requiredFiles: REQUIRED,
    promotedHashes: assembled.candidate.fileHashes,
    sandboxEvidence: goodSandbox,
    browserEvidence: null,
    codexUsed: 3,
    codexLimit: 4
  });
  assert.equal(noBrowser.ok, false);
  assert.equal(noBrowser.code, 'BROWSER_EVIDENCE_MISSING');

  // Already running -> BLOCKED
  const dupRun = validateHybridReviewReadiness({
    candidate: assembled.candidate,
    requiredFiles: REQUIRED,
    promotedHashes: assembled.candidate.fileHashes,
    sandboxEvidence: goodSandbox,
    browserEvidence: goodBrowser,
    codexUsed: 3,
    codexLimit: 4,
    reviewInProgress: true
  });
  assert.equal(dupRun.ok, false);
  assert.equal(dupRun.code, 'REVIEW_ALREADY_RUNNING');

  // Budget exhausted -> BLOCKED
  const noBudget = validateHybridReviewReadiness({
    candidate: assembled.candidate,
    requiredFiles: REQUIRED,
    promotedHashes: assembled.candidate.fileHashes,
    sandboxEvidence: goodSandbox,
    browserEvidence: goodBrowser,
    codexUsed: 4,
    codexLimit: 4
  });
  assert.equal(noBudget.ok, false);
  assert.equal(noBudget.code, 'REVIEW_BUDGET_EXHAUSTED');

  // Complete 4-file candidate with all evidence -> PASSED
  const ok = validateHybridReviewReadiness({
    candidate: assembled.candidate,
    requiredFiles: REQUIRED,
    promotedHashes: assembled.candidate.fileHashes,
    sandboxEvidence: goodSandbox,
    browserEvidence: goodBrowser,
    codexUsed: 3,
    codexLimit: 4
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'REVIEW_PREFLIGHT_PASSED');
});
