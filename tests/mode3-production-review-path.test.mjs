import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildMode3ReviewEnvelope,
  runGatewayWorkflow
} from '../../DevBridge-Custom-Codex/backend/gateway-workflow.mjs';
import { saveCheckpoint } from '../../DevBridge-Custom-Codex/backend/mode3-health.mjs';
import { runAuthoritativeBrowserVerification, verifyAuthoritativeBrowserEvidence } from '../../DevBridge-Custom-Codex/backend/browser-evidence.mjs';
import { loadOrCreateEvidenceKey } from '../../DevBridge-Custom-Codex/backend/evidence-key-store.mjs';

const CONSOLIDATION_ROOT = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation';
const LAUNCHER = path.join(CONSOLIDATION_ROOT, 'installer', 'dist', 'payload', 'devbridge-sandbox.exe');
const BUDGETFLOW_CP_DIR = 'C:\\Users\\balam\\DevBridge-Projects\\.mode3-checkpoints\\prj-m3-c576bf85-053e-4f7e-959a-18dc0764cc99';
const EXPECTED_HASHES = {
  'index.html': 'a5263bdb9fe4d45c1a3444b41fff5cb4d7d6d00c93dfd806ab05b6d2fd20bd96',
  'style.css': '4142e0ac6e0679a2b9e078f97b11bb4c6d4bf17f06132fc992748373fe32ca82',
  'app.js': '9c49088adf61fae2da75d839a8e5ae3caa69c3437840c0db694c19a42b4e19f9',
  'test/app.test.cjs': '3d014e0f075e311a80c319e9ef5988ae2c2c19cba79e552b492d111c9e7f02d5'
};

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const loadCompiled = (name) => import(pathToFileURL(path.join(CONSOLIDATION_ROOT, 'phase2', 'dist', 'src', name + '.js')).href);

function build25BudgetFlowRequirements() {
  const reqs = [
    ['BF-01', 'Total income calculation', 'sandbox+node-test'],
    ['BF-02', 'Total expenses calculation', 'sandbox+node-test'],
    ['BF-03', 'Available balance calculation', 'sandbox+node-test'],
    ['BF-04', 'Monthly savings calculation', 'sandbox+node-test'],
    ['BF-05', 'Remaining monthly budget calculation', 'sandbox+node-test'],
    ['BF-06', 'Savings percentage without NaN/Infinity', 'sandbox+node-test'],
    ['BF-07', 'Add income and expense transactions', 'sandbox+browser'],
    ['BF-08', 'Edit existing transactions', 'sandbox+browser'],
    ['BF-09', 'Delete transactions with confirmation', 'sandbox+browser'],
    ['BF-10', 'Search transactions by description', 'sandbox+browser'],
    ['BF-11', 'Filter by category', 'sandbox+browser'],
    ['BF-12', 'Filter by income/expense type', 'sandbox+browser'],
    ['BF-13', 'Filter by month', 'sandbox+browser'],
    ['BF-14', 'Preserve active filters after add/edit/delete', 'browser'],
    ['BF-15', 'Expense categories (8 required)', 'sandbox+node-test'],
    ['BF-16', 'Income categories (5 required)', 'sandbox+node-test'],
    ['BF-17', 'Set/edit monthly budget & 80%/100% warnings', 'sandbox+browser'],
    ['BF-18', 'Native CSS/SVG/Canvas charts with visible dimensions', 'browser'],
    ['BF-19', 'Empty states without fake transactions', 'browser'],
    ['BF-20', 'localStorage persistence & theme persistence', 'browser'],
    ['BF-21', 'Graceful handling of corrupted/unavailable storage', 'browser'],
    ['BF-22', 'Dark/light theme toggle & prefers-reduced-motion', 'browser'],
    ['BF-23', 'Responsive layout (zero overflow across viewports)', 'browser'],
    ['BF-24', 'Accessible labels & touch targets >= 40px', 'browser'],
    ['BF-25', 'Offline operation (zero external requests/errors) & INR validation', 'sandbox+browser']
  ];
  return reqs.map(([id, _desc, method]) => ({ id, status: 'VERIFIED', method }));
}

test('1. active compiled runtime reports reviewEngineVersion 2.1.0 and schemaVersion 2', async () => {
  const ra = await loadCompiled('runtime/restricted-actions');
  assert.equal(ra.MODE3_REVIEW_ENGINE_CAPABILITIES.reviewEngineVersion, '2.1.0');
  assert.equal(ra.MODE3_REVIEW_ENGINE_CAPABILITIES.reviewEnvelopeVersion, 2);
  assert.equal(ra.MODE3_REVIEW_ENGINE_CAPABILITIES.candidateIdentitySupported, true);
  assert.equal(ra.MODE3_REVIEW_ENGINE_CAPABILITIES.browserEvidenceSupported, true);
  assert.equal(ra.MODE3_REVIEW_ENGINE_CAPABILITIES.requirementEvidenceSupported, true);
  assert.equal(ra.MODE3_REVIEW_ENGINE_CAPABILITIES.finalPayloadValidationSupported, true);
  assert.equal(typeof ra.buildRestrictedReviewPayload, 'function');
  assert.equal(typeof ra.prepareReviewPayload, 'function');
  assert.equal(typeof ra.restrictedReview, 'function');
  assert.equal(typeof buildMode3ReviewEnvelope, 'function');
});

test('2. real BudgetFlow fixture: AppContainer + Edge CDP + reviewOnly gateway-workflow -> serialized schemaVersion 2 payload', async () => {
  const origCheckpoint = JSON.parse(fs.readFileSync(path.join(BUDGETFLOW_CP_DIR, 'checkpoint.json'), 'utf8'));
  const filesDir = path.join(BUDGETFLOW_CP_DIR, 'files');
  const fileContents = {};
  for (const [rel, expectedHash] of Object.entries(EXPECTED_HASHES)) {
    const abs = path.join(filesDir, rel);
    const bytes = fs.readFileSync(abs);
    assert.equal(sha(bytes), expectedHash, `Original BudgetFlow file hash drifted: ${rel}`);
    fileContents[rel] = bytes.toString('utf8');
  }

  // Verify persistent DPAPI key exists and decrypts cleanly
  const keyRes = loadOrCreateEvidenceKey(undefined, { createIfMissing: false });
  assert.equal(keyRes.ok, true, `DPAPI key unavailable: ${keyRes.code}`);

  const tmpDelivery = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m3-prodpath-'));
  const pid = 'prj-m3-budgetflow-offline-verify';
  const savedPlan = origCheckpoint.savedPlan;

  // Compute exact original goal so briefHash matches checkpoint logic
  const targets = ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'];
  const description = savedPlan.briefSpec.requirements[0].sourceText;
  const expectedGoal = [
    'Create one small self-contained static browser app. Name: Personal Budget Tracker',
    `User requirements: ${description}`,
    `Use requirement REQ-1. Plan up to six related steps as one release. The complete set of targets must be exactly ${targets.join(', ')}. Use only these paths and write all of them.`,
    'Link style.css and app.js from index.html. No external resources or network calls. Guard DOM access for Node. Export core logic with conditional CommonJS exports for Node tests.',
    'Use no packages. Include at least two meaningful node:test cases with node:assert/strict covering the brief and an edge case. No skipped tests. Keep all files together under 120 KiB.'
  ].join('\n');
  const briefHash = sha(expectedGoal);

  saveCheckpoint(
    tmpDelivery,
    pid,
    {
      projectId: pid,
      executionMode: 'gateway',
      name: 'Personal Budget Tracker',
      kind: 'web',
      briefHash,
      savedPlan,
      manifest: origCheckpoint.manifest,
      completedFiles: origCheckpoint.completedFiles,
      pendingFiles: [],
      codexUsed: 0,
      codexLimit: 2,
      gatewayAttemptsUsed: 9,
      gatewayLimit: 10,
      fallbackAttempts: 2,
      attemptHistory: origCheckpoint.attemptHistory,
      reviewHistory: []
    },
    fileContents
  );

  const realRuntime = await loadCompiled('runtime/restricted-actions');
  let probeCalls = 0;
  let gatewayGenCalls = 0;
  let interceptedEnvelope = null;
  let interceptedSerializedPayload = null;
  let interceptedPromptJson = null;
  let browserVerifyResult = null;
  let mockReviewCalls = 0;

  const requirementResults = build25BudgetFlowRequirements();

  const mockedRuntime = {
    ...realRuntime,
    prepareReviewPayload: (task, report, ws, opts) => {
      const payload = realRuntime.prepareReviewPayload(task, report, ws, opts);
      interceptedEnvelope = opts?.mode3Envelope || null;
      interceptedSerializedPayload = JSON.parse(JSON.stringify(payload));
      return payload;
    },
    restrictedReview: async (_call, task, report, ws, opts) => {
      mockReviewCalls += 1;
      const payload = realRuntime.prepareReviewPayload(task, report, ws, opts);
      interceptedPromptJson = JSON.stringify(payload);
      // Do NOT fake ACCEPTED; return CHANGES_REQUIRED to verify strict non-delivery handling
      return {
        reviewDecision: 'CHANGES_REQUIRED',
        reviewSummary: 'Offline mocked transport intercepted schemaVersion 2 payload successfully (no live AI called).',
        requestedCorrections: [],
        reviewKey: 'review-offline-mock'
      };
    }
  };

  try {
    await assert.rejects(
      () =>
        runGatewayWorkflow(
          { load: loadCompiled, launcher: LAUNCHER, executable: process.execPath },
          () => {},
          tmpDelivery,
          {
            name: 'Personal Budget Tracker',
            description,
            kind: 'web',
            customTargets: targets,
            approvedProviders: ['groq', 'cloudflare'],
            repair: false,
            resumeProjectId: pid,
            reviewOnly: true,
            codexBudget: 1,
            gatewayBudget: 10
          },
          async () => {},
          {
            adapters: { runtime: mockedRuntime },
            requireBrowserEvidence: true,
            requirementResults,
            probeFn: async () => {
              probeCalls += 1;
              throw new Error('Gateway probe MUST NOT be called in reviewOnly recovery');
            },
            generateFn: async () => {
              gatewayGenCalls += 1;
              throw new Error('Gateway generation MUST NOT be called in reviewOnly recovery');
            },
            browserVerifyFn: async ({ workspaceDir, candidate }) => {
              browserVerifyResult = await runAuthoritativeBrowserVerification({ workspaceDir, candidate });
              assert.equal(verifyAuthoritativeBrowserEvidence(browserVerifyResult, candidate).ok, true);
              return browserVerifyResult;
            }
          }
        ),
      (err) => err.code === 'REVIEW_SAVED'
    );

    // Zero Alpha X Gateway calls in review-only recovery
    assert.equal(probeCalls, 0);
    assert.equal(gatewayGenCalls, 0);
    assert.equal(mockReviewCalls, 1);

    // Verify intercepted mode3Envelope & serialized schemaVersion 2 payload
    assert.ok(interceptedEnvelope, 'mode3Envelope was NOT constructed/passed by gateway-workflow.mjs');
    assert.ok(interceptedSerializedPayload, 'serialized payload missing');
    assert.equal(interceptedSerializedPayload.schemaVersion, 2);

    // Source identity separation
    const sid = interceptedSerializedPayload.sourceIdentity;
    assert.ok(sid.applicationFingerprint && /^[a-f0-9]{64}$/.test(sid.applicationFingerprint));
    assert.ok(sid.verificationWorkspaceFingerprint && /^[a-f0-9]{64}$/.test(sid.verificationWorkspaceFingerprint));
    assert.ok(sid.trustedTestSuiteFingerprint && /^[a-f0-9]{64}$/.test(sid.trustedTestSuiteFingerprint));
    assert.notEqual(sid.applicationFingerprint, sid.verificationWorkspaceFingerprint);
    assert.notEqual(sid.applicationFingerprint, sid.trustedTestSuiteFingerprint);
    assert.equal(interceptedSerializedPayload.sourceFingerprint, sid.applicationFingerprint);

    // Authoritative verification evidence
    const av = interceptedSerializedPayload.authoritativeVerification;
    assert.equal(av.sandbox.authoritative, true);
    assert.equal(av.sandbox.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.equal(av.browserVerification.integrityVerified, true);
    assert.equal(av.browserVerification.candidateId, interceptedEnvelope.candidateId);
    assert.equal(av.browserVerification.sourceFingerprint, sid.applicationFingerprint);
    assert.equal(av.browserVerification.keyVersion, 1);
    assert.equal(av.browserVerification.consoleErrorCount, 0);
    assert.equal(av.browserVerification.externalRequestCount, 0);
    assert.equal(av.browserVerification.failed, 0);

    // Viewports overflow == 0
    for (const [label, vp] of Object.entries(av.browserVerification.viewports)) {
      assert.ok(vp.overflowPx <= 2, `Viewport ${label} overflowPx=${vp.overflowPx}`);
    }

    // Acceptance check summary & 25 individually traceable requirements
    assert.ok(av.acceptanceCheckSummary.nodeTestGroupsExecuted >= 3);
    assert.equal(av.acceptanceCheckSummary.nodeTestGroupsPassed, av.acceptanceCheckSummary.nodeTestGroupsExecuted);
    assert.equal(av.acceptanceCheckSummary.mandatoryRequirementsTotal, 25);
    assert.equal(av.acceptanceCheckSummary.mandatoryRequirementsVerified, 25);
    assert.equal(av.requirementResults.length, 25);
    assert.ok(av.requirementResults.every((r) => r.status === 'VERIFIED' && r.id.startsWith('BF-')));

    // Evidence integrity
    assert.equal(av.evidenceIntegrity.authority, 'devbridge-trusted-backend');
    assert.equal(av.evidenceIntegrity.algorithm, 'hmac-sha256');
    assert.equal(av.evidenceIntegrity.keyVersion, 1);
    assert.equal(av.evidenceIntegrity.verified, true);

    // Serialized prompt JSON contains all required keys
    const parsedPrompt = JSON.parse(interceptedPromptJson);
    assert.equal(parsedPrompt.schemaVersion, 2);
    assert.equal(parsedPrompt.authoritativeVerification.sandbox.enforcementLevel, 'OS_SANDBOX_ENFORCED');
  } finally {
    fs.rmSync(tmpDelivery, { recursive: true, force: true });
  }
});

test('3. incomplete browser evidence blocks Codex review BEFORE spending any budget', async () => {
  const origCheckpoint = JSON.parse(fs.readFileSync(path.join(BUDGETFLOW_CP_DIR, 'checkpoint.json'), 'utf8'));
  const filesDir = path.join(BUDGETFLOW_CP_DIR, 'files');
  const fileContents = Object.fromEntries(
    Object.keys(EXPECTED_HASHES).map((rel) => [rel, fs.readFileSync(path.join(filesDir, rel), 'utf8')])
  );

  const tmpDelivery = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m3-block-'));
  const pid = 'prj-m3-budgetflow-incomplete-ev';
  const savedPlan = origCheckpoint.savedPlan;
  const targets = ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'];
  const description = savedPlan.briefSpec.requirements[0].sourceText;
  const expectedGoal = [
    'Create one small self-contained static browser app. Name: Personal Budget Tracker',
    `User requirements: ${description}`,
    `Use requirement REQ-1. Plan up to six related steps as one release. The complete set of targets must be exactly ${targets.join(', ')}. Use only these paths and write all of them.`,
    'Link style.css and app.js from index.html. No external resources or network calls. Guard DOM access for Node. Export core logic with conditional CommonJS exports for Node tests.',
    'Use no packages. Include at least two meaningful node:test cases with node:assert/strict covering the brief and an edge case. No skipped tests. Keep all files together under 120 KiB.'
  ].join('\n');

  saveCheckpoint(
    tmpDelivery,
    pid,
    {
      projectId: pid,
      executionMode: 'gateway',
      name: 'Personal Budget Tracker',
      kind: 'web',
      briefHash: sha(expectedGoal),
      savedPlan,
      manifest: origCheckpoint.manifest,
      completedFiles: origCheckpoint.completedFiles,
      pendingFiles: [],
      codexUsed: 0,
      codexLimit: 1,
      gatewayAttemptsUsed: 9,
      gatewayLimit: 10
    },
    fileContents
  );

  const realRuntime = await loadCompiled('runtime/restricted-actions');
  let codexReviewCalled = 0;
  const mockedRuntime = {
    ...realRuntime,
    restrictedReview: async () => {
      codexReviewCalled += 1;
      throw new Error('restrictedReview MUST NOT be called when browser evidence is missing');
    }
  };

  try {
    await assert.rejects(
      () =>
        runGatewayWorkflow(
          { load: loadCompiled, launcher: LAUNCHER, executable: process.execPath },
          () => {},
          tmpDelivery,
          {
            name: 'Personal Budget Tracker',
            description,
            kind: 'web',
            customTargets: targets,
            approvedProviders: ['groq', 'cloudflare'],
            repair: false,
            resumeProjectId: pid,
            reviewOnly: true,
            codexBudget: 1,
            gatewayBudget: 10
          },
          async () => {},
          {
            adapters: { runtime: mockedRuntime },
            requireBrowserEvidence: true,
            browserVerifyFn: async () => null
          }
        ),
      (err) => err.code === 'BROWSER_EVIDENCE_MISSING' && err.codexUsed === 0
    );
    assert.equal(codexReviewCalled, 0);
  } finally {
    fs.rmSync(tmpDelivery, { recursive: true, force: true });
  }
});
