import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const distPath = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\phase2\\dist\\src\\runtime\\restricted-actions.js';
const mod = await import(pathToFileURL(distPath).href);
const {
  MODE3_REVIEW_ENGINE_CAPABILITIES,
  prepareReviewPayload
} = mod;

function makeFixture() {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-env-test-'));
  fs.writeFileSync(path.join(ws, 'index.html'), '<!doctype html><html></html>', 'utf8');
  fs.writeFileSync(path.join(ws, 'app.js'), 'module.exports = { add: (a,b) => a+b };', 'utf8');
  const task = {
    project_id: 'prj-m3-test',
    task_id: 'task-1',
    attempt_number: 1,
    brief_revision: 1,
    brief_hash: 'h1',
    title: 'Test App',
    instructions: 'Implement app',
    acceptance_criteria: ['add works'],
    requirement_ids: ['REQ-1'],
    target_files: ['index.html', 'app.js']
  };
  const report = {
    project_id: 'prj-m3-test',
    task_id: 'task-1',
    attempt_number: 1,
    brief_revision: 1,
    brief_hash: 'h1',
    source_fingerprint: 'legacy-fp',
    implementation_summary: 'done',
    passed_tests: 13,
    failed_tests: 0,
    test_results: 'pass 13 fail 0',
    evidence: { requirementChecks: [] }
  };
  return { ws, task, report };
}

test('rebuilt production restricted-actions.js exposes MODE3_REVIEW_ENGINE_CAPABILITIES v2', () => {
  assert.equal(MODE3_REVIEW_ENGINE_CAPABILITIES.reviewEngineVersion, '2.0.0');
  assert.equal(MODE3_REVIEW_ENGINE_CAPABILITIES.reviewEnvelopeVersion, 2);
  assert.equal(MODE3_REVIEW_ENGINE_CAPABILITIES.candidateIdentitySupported, true);
  assert.equal(MODE3_REVIEW_ENGINE_CAPABILITIES.browserEvidenceSupported, true);
  assert.equal(MODE3_REVIEW_ENGINE_CAPABILITIES.requirementEvidenceSupported, true);
  assert.equal(MODE3_REVIEW_ENGINE_CAPABILITIES.finalPayloadValidationSupported, true);
});

test('Mode 3 schemaVersion 2 envelope binds authoritative browser, sandbox, sourceIdentity, and distinct counts', () => {
  const { ws, task, report } = makeFixture();
  try {
    const appFp = 'app_fp_abc123';
    const payload = prepareReviewPayload(task, report, ws, {
      mode3Envelope: {
        schemaVersion: 2,
        executionMode: 'gateway',
        candidateId: 'cand_1',
        candidateRevision: 1,
        sourceIdentity: {
          baselineFingerprint: 'base_fp_000',
          applicationFingerprint: appFp,
          verificationWorkspaceFingerprint: 'ws_fp_with_independent_test',
          trustedTestSuiteFingerprint: 'suite_fp_999'
        },
        browserVerification: {
          runner: 'playwright',
          browser: 'chromium',
          candidateId: 'cand_1',
          sourceFingerprint: appFp,
          passed: 37,
          failed: 0,
          skipped: 0,
          viewports: { '390x844': { overflowPx: 0 }, '1366x768': { overflowPx: 0 } },
          consoleErrorCount: 0,
          externalRequestCount: 0,
          integrityVerified: true,
          keyVersion: 1
        },
        acceptanceCheckSummary: {
          nodeTestGroupsExecuted: 13,
          nodeTestGroupsPassed: 13,
          mandatoryRequirementsTotal: 25,
          mandatoryRequirementsVerified: 25,
          browserChecksPassed: 37,
          browserChecksFailed: 0
        },
        requirementResults: [
          { id: 'BF-001', status: 'VERIFIED', method: 'node-test' },
          { id: 'BF-025', status: 'VERIFIED', method: 'node-test' }
        ],
        evidenceIntegrity: {
          authority: 'devbridge-trusted-backend',
          algorithm: 'hmac-sha256',
          keyVersion: 1,
          verified: true
        }
      }
    });

    assert.equal(payload.schemaVersion, 2);
    assert.equal(payload.sourceFingerprint, appFp);
    assert.equal(payload.sourceIdentity.baselineFingerprint, 'base_fp_000');
    assert.equal(payload.sourceIdentity.verificationWorkspaceFingerprint, 'ws_fp_with_independent_test');
    assert.equal(payload.authoritativeVerification.browserVerification.passed, 37);
    assert.equal(payload.authoritativeVerification.acceptanceCheckSummary.nodeTestGroupsExecuted, 13);
    assert.equal(payload.authoritativeVerification.acceptanceCheckSummary.mandatoryRequirementsVerified, 25);
    assert.equal(payload.authoritativeVerification.evidenceIntegrity.verified, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Mode 3 envelope rejects mismatched browser sourceFingerprint and unverified integrity', () => {
  const { ws, task, report } = makeFixture();
  try {
    assert.throws(
      () =>
        prepareReviewPayload(task, report, ws, {
          mode3Envelope: {
            schemaVersion: 2,
            executionMode: 'gateway',
            candidateId: 'cand_1',
            candidateRevision: 1,
            sourceIdentity: { applicationFingerprint: 'fp_A' },
            browserVerification: {
              runner: 'playwright', browser: 'chromium', candidateId: 'cand_1', sourceFingerprint: 'fp_B',
              passed: 37, failed: 0, skipped: 0, viewports: {}, consoleErrorCount: 0, externalRequestCount: 0,
              integrityVerified: true, keyVersion: 1
            },
            acceptanceCheckSummary: { nodeTestGroupsExecuted: 13, nodeTestGroupsPassed: 13, mandatoryRequirementsTotal: 25, mandatoryRequirementsVerified: 25, browserChecksPassed: 37, browserChecksFailed: 0 },
            requirementResults: [],
            evidenceIntegrity: { authority: 'devbridge-trusted-backend', algorithm: 'hmac-sha256', keyVersion: 1, verified: true }
          }
        }),
      /sourceFingerprint/
    );

    assert.throws(
      () =>
        prepareReviewPayload(task, report, ws, {
          mode3Envelope: {
            schemaVersion: 2,
            executionMode: 'gateway',
            candidateId: 'cand_1',
            candidateRevision: 1,
            sourceIdentity: { applicationFingerprint: 'fp_A' },
            browserVerification: {
              runner: 'playwright', browser: 'chromium', candidateId: 'cand_1', sourceFingerprint: 'fp_A',
              passed: 37, failed: 0, skipped: 0, viewports: {}, consoleErrorCount: 0, externalRequestCount: 0,
              integrityVerified: false, keyVersion: 1
            },
            acceptanceCheckSummary: { nodeTestGroupsExecuted: 13, nodeTestGroupsPassed: 13, mandatoryRequirementsTotal: 25, mandatoryRequirementsVerified: 25, browserChecksPassed: 37, browserChecksFailed: 0 },
            requirementResults: [],
            evidenceIntegrity: { authority: 'devbridge-trusted-backend', algorithm: 'hmac-sha256', keyVersion: 1, verified: false }
          }
        }),
      /integrity/
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Legacy Mode 1 caller (without mode3Envelope) keeps exact backward-compatible payload', () => {
  const { ws, task, report } = makeFixture();
  try {
    const legacy = prepareReviewPayload(task, report, ws, {});
    assert.equal(legacy.schemaVersion, undefined);
    assert.equal(legacy.sourceFingerprint, 'legacy-fp');
    assert.equal(legacy.authoritativeVerification, undefined);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
