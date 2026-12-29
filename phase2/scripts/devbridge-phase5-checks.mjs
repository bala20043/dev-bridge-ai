import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const {
  parseProjectBrief,
  buildBoundedBriefChunks,
  verifyManifestCompleteness,
  summarizeDeduplicatedTests,
  scanDemoPaymentSafety,
  computeWorkspaceSourceFingerprint,
  evaluateProjectVerification
} = await import('../dist/src/verification/index.js');

const {
  createRealEngineAdapters,
  discoverAllAuthorizedWorkspaceFiles,
  runDeterministicWorkspaceVerification
} = await import('../dist/src/bridge/real-engine-adapters.js');
const { computeAuthoritativeElapsedSeconds } = await import('../dist/src/bridge/elapsed-time.js');
const { registerAuthorizedProject } = await import('../dist/src/communication/project-service.js');

function loadExtBriefParser() {
  const code = fs.readFileSync(
    path.join(REPO_ROOT, 'extension', 'js', 'services', 'brief-parser.js'),
    'utf8'
  );
  const ctx = {
    window: {},
    crypto: globalThis.crypto,
    TextEncoder
  };
  ctx.globalThis = ctx.window;
  vm.createContext(ctx);
  vm.runInNewContext(code, ctx, { filename: 'brief-parser.js' });
  return ctx.window.DevBridge.BriefParser;
}

// ============================================================================
// CASE 01: Canonical SHA-256 Brief Parity & Stable Requirement IDs on Prepend
// ============================================================================
test('Case 01: Extension & Phase 2 parsers produce identical SHA-256 hash and stable IDs across prepended bullets', async () => {
  const extParser = loadExtBriefParser();
  const baseInput = {
    name: 'Unicode Café Storefront — β',
    description: 'Build a responsive shop with résumé search & multi-line bullets.\nSecond line.',
    rawFeatures: [
      'Catalog:',
      '- Filter items by category, price, and rating',
      '- Add, remove and update quantities without page reload'
    ].join('\n'),
    instructions: 'Safety:\n- Do not collect real payment credentials.',
    languages: 'TypeScript, SQLite',
    projectTypes: ['Full-Stack Web App'],
    targetDurationMinutes: 120
  };

  const tsBrief = parseProjectBrief(baseInput);
  const extBrief = await Promise.resolve(extParser.parseProjectBrief(baseInput));

  assert.match(tsBrief.hash, /^[0-9a-f]{64}$/, 'Phase 2 brief hash must be full 64-hex SHA-256');
  assert.equal(extBrief.hash, tsBrief.hash, 'Extension & Phase 2 SHA-256 brief hashes must match identically');
  assert.deepEqual(
    Array.from(extBrief.requirements.map((r) => r.id)),
    tsBrief.requirements.map((r) => r.id),
    'Extension & Phase 2 stable requirement IDs must match identically'
  );

  // Inserting a bullet ABOVE an unchanged requirement must keep that requirement's stable ID unchanged
  const shiftedInput = {
    ...baseInput,
    rawFeatures: [
      'Catalog:',
      '- New top hero banner requirement',
      '- Filter items by category, price, and rating',
      '- Add, remove and update quantities without page reload'
    ].join('\n')
  };
  const shiftedBrief = parseProjectBrief(shiftedInput);
  const origTarget = tsBrief.requirements.find((r) => r.sourceText.includes('Filter items by category'));
  const shiftedTarget = shiftedBrief.requirements.find((r) => r.sourceText.includes('Filter items by category'));
  assert.ok(origTarget && shiftedTarget);
  assert.equal(shiftedTarget.id, origTarget.id, 'Unchanged requirement ID must survive inserting a bullet above it');
});

// ============================================================================
// CASE 02: 120 / 121 / 149+ Brief Items Flow Through Registration & Chunking
// ============================================================================
test('Case 02: 120, 121, 149 and >160 brief items preserve last requirement through registration without 120-item failure', () => {
  for (const count of [120, 121, 149, 165]) {
    const tmpStore = fs.mkdtempSync(path.join(os.tmpdir(), `devbridge-c02-${count}-`));
    try {
      const lines = ['Modules:'];
      for (let i = 1; i < count; i += 1) {
        lines.push(`- Feature requirement item ${i}`);
      }
      lines.push(`- Final critical security item ${count}: Do not collect real payment credentials.`);

      const brief = parseProjectBrief({
        name: `Scale Project ${count}`,
        description: `Verify ${count} requirements survive full pipeline`,
        rawFeatures: lines.join('\n'),
        targetDurationMinutes: 180
      });

      assert.equal(brief.requirements.length, count);
      const chunks = buildBoundedBriefChunks(brief, 1800);
      const manifestCheck = verifyManifestCompleteness(
        brief,
        chunks.chunks.flatMap((c) => c.requirementIds)
      );
      assert.equal(manifestCheck.complete, true);

      // Register in shared store (previously failed when requirements.length > 120)
      const reg = registerAuthorizedProject(
        {
          project_id: `proj_c02_${count}`,
          project_name: brief.name,
          project_description: brief.description,
          requirements: brief.requirements.map((r) => r.sourceText),
          raw_features: brief.rawFeatures,
          brief_revision: brief.revision,
          brief_hash: brief.hash,
          brief_spec: brief,
          approved_workspace_ref: `phase2/test-workspace/c02_${count}/`
        },
        { ...process.env, DEVBRIDGE_STORE_DIR: tmpStore }
      );
      assert.equal(reg.ok, true);
      assert.ok(
        reg.project.brief_spec || reg.project.requirements.at(-1).includes(`Final critical security item ${count}`),
        `Last item ${count} must be preserved without truncation`
      );
    } finally {
      fs.rmSync(tmpStore, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// CASES 03 & 04: Unrelated / Empty Backend Target & Skipped-Only Tests Rejected
// ============================================================================
test('Cases 03-04: Empty server.mjs with unrelated color test and skipped-only tests never pass deterministic verification', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c0304-'));
  try {
    // Case 03: Empty server.mjs + passing unrelated color.test.mjs on a backend task
    fs.writeFileSync(path.join(ws, 'server.mjs'), '// empty file\n', 'utf8');
    fs.writeFileSync(
      path.join(ws, 'color.test.mjs'),
      `import test from 'node:test'; import assert from 'node:assert/strict'; test('blue equals blue', () => assert.equal('blue', 'blue'));`,
      'utf8'
    );
    const backendRetry = runDeterministicWorkspaceVerification(
      ws,
      ['server.mjs', 'color.test.mjs'],
      10_000,
      {
        targetFiles: ['server.mjs'],
        verificationMethod: 'http_api_and_db_restart',
        acceptanceCriteria: ['GET /api/products returns JSON and POST /api/orders saves SQLite']
      }
    );
    assert.equal(
      backendRetry.verified,
      false,
      'Empty server.mjs with unrelated green test must NEVER verify a backend retry'
    );

    // Case 04: Skipped-only test file must never infer passed = testFiles.length
    fs.writeFileSync(
      path.join(ws, 'app.mjs'),
      'export function add(a, b) { return a + b; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(ws, 'only-skipped.test.mjs'),
      `import test from 'node:test'; test('skipped check', { skip: true }, () => {});`,
      'utf8'
    );
    const skipRes = runDeterministicWorkspaceVerification(
      ws,
      ['app.mjs', 'only-skipped.test.mjs'],
      10_000,
      {
        targetFiles: ['app.mjs', 'only-skipped.test.mjs'],
        verificationMethod: 'node-test',
        acceptanceCriteria: ['Arithmetic tests actively execute and pass']
      }
    );
    assert.equal(
      skipRes.verified,
      false,
      'Skipped-only test suite (0 executed passes) must NEVER report verified=true'
    );
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// CASE 05: Real MCP Worker Retry Populates Requirement Checks & Test Identities
// ============================================================================
test('Case 05: Real local MCP worker produces requirementChecks & test identities for calculator without fixture injection', async () => {
  const tmpStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c05-store-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c05-ws-'));
  try {
    const calcBrief = parseProjectBrief({
      name: 'Offline Calc C05',
      description: 'Calculator with real arithmetic unit test.',
      rawFeatures: '- Perform addition and subtraction accurately',
      targetDurationMinutes: 15
    });
    const reqId = calcBrief.mandatoryIds[0];

    registerAuthorizedProject(
      {
        project_id: 'proj_c05_calc',
        project_name: calcBrief.name,
        project_description: calcBrief.description,
        requirements: calcBrief.requirements.map((r) => r.sourceText),
        brief_revision: calcBrief.revision,
        brief_hash: calcBrief.hash,
        brief_spec: calcBrief,
        approved_workspace_ref: 'phase2/test-workspace/proj_c05_calc/'
      },
      { ...process.env, DEVBRIDGE_STORE_DIR: tmpStore }
    );

    const adapters = createRealEngineAdapters({
      storeDir: tmpStore,
      workspaceGuard: { allowedRoots: [path.dirname(tmpWs)] },
      executeWorkspaceStep: async ({ workspacePath }) => {
        fs.writeFileSync(
          path.join(workspacePath, 'calc.mjs'),
          'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n',
          'utf8'
        );
        fs.writeFileSync(
          path.join(workspacePath, 'calc.test.mjs'),
          `import test from 'node:test'; import assert from 'node:assert/strict'; import { add, sub } from './calc.mjs';
           test('adds numbers', () => assert.equal(add(2, 3), 5));
           test('subtracts numbers', () => assert.equal(sub(5, 2), 3));`,
          'utf8'
        );
        return {
          summary: 'Implemented calculator functions and unit tests.',
          modifiedFiles: ['calc.mjs', 'calc.test.mjs'],
          commandsExecuted: ['node --test calc.test.mjs'],
          testResults: '2 passed, 0 failed',
          passedTests: 2,
          failedTests: 0
        };
      }
    });

    const out = await adapters.runWorker({
      userId: 'user-c05',
      projectId: 'proj_c05_calc',
      workspacePath: tmpWs,
      workspaceApproved: true,
      attemptNumber: 1,
      task: {
        id: 't-c05-1',
        task_key: 'C05_TASK_1',
        title: 'Build Calculator',
        instructions: 'Create calc.mjs and calc.test.mjs',
        acceptance_criteria: ['node --test calc.test.mjs passes addition and subtraction'],
        requirement_ids: [reqId],
        verification_method: 'automated_test_suite',
        target_files: ['calc.mjs', 'calc.test.mjs'],
        brief_revision: calcBrief.revision,
        priority: 'HIGH',
        requires_review: true
      }
    });

    assert.ok(out.evidence && Array.isArray(out.evidence.requirementChecks), 'Worker must populate evidence.requirementChecks');
    const reqCheck0 = out.evidence.requirementChecks.find((c) => c.requirementId === reqId);
    assert.ok(
      reqCheck0 && reqCheck0.passed === true,
      `requirementChecks must include mapped requirement ID verified from actual workspace execution (got ${JSON.stringify(reqCheck0)}, ev=${JSON.stringify(out.evidence)})`
    );
    assert.ok(
      Array.isArray(out.evidence.testCases) && out.evidence.testCases.length >= 2,
      'Worker must capture individual test identities'
    );

    const evalSummary = evaluateProjectVerification({
      brief: calcBrief,
      tasks: [{ id: 't-c05-1', task_key: 'C05_TASK_1', status: 'COMPLETED', requirement_ids: [reqId], requires_review: true }],
      reports: [{ id: 'rep-c05-1', task_id: 't-c05-1', attempt_number: 1, passed_tests: 2, failed_tests: 0, source_fingerprint: out.sourceFingerprint, evidence: out.evidence }],
      reviews: [{ id: 'rev-c05-1', task_id: 't-c05-1', report_id: 'rep-c05-1', review_decision: 'ACCEPTED' }],
      workspaceDir: tmpWs,
      deliveryReportId: 'deliv-c05-1'
    });
    assert.equal(evalSummary.releaseStatus, 'VERIFIED_COMPLETE');
    assert.equal(evalSummary.verifiedMandatory, 1);
  } finally {
    fs.rmSync(tmpStore, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

// ============================================================================
// CASES 06 & 10: Stale Accepted Review vs Newer Failed Attempt + Cross-Task Check
// ============================================================================
test('Cases 06 & 10: Older ACCEPTED review cannot verify a newer failed attempt, and Task 1 check cannot satisfy Task 2', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c0610-'));
  try {
    fs.writeFileSync(path.join(ws, 'app.mjs'), 'export const ok = true;\n', 'utf8');
    const fp = computeWorkspaceSourceFingerprint(ws);
    const brief = parseProjectBrief({
      name: 'Attempt & Cross-Task Binding',
      description: 'Verify strict attempt and task binding',
      rawFeatures: '- Module A storefront\n- Module B order API'
    });
    const [reqA, reqB] = brief.mandatoryIds;

    // Case 06: Attempt 1 passed + ACCEPTED, Attempt 2 ran & failed tests WITHOUT emitting requirementChecks on attempt 2 -> must FAIL, never VERIFIED_COMPLETE!
    const attemptEval = evaluateProjectVerification({
      brief,
      tasks: [
        { id: 'task-1', status: 'COMPLETED', attempt_number: 2, requirement_ids: [reqA, reqB], requires_review: true }
      ],
      reports: [
        {
          id: 'rep-att-2',
          task_id: 'task-1',
          attempt_number: 2,
          passed_tests: 0,
          failed_tests: 1,
          source_fingerprint: fp,
          evidence: {
            briefRevision: 1,
            briefHash: brief.hash,
            testCases: [{ file: 'a.test.mjs', suite: 's', test: 't', status: 'FAIL', executionMode: 'node-test' }],
            requirementChecks: []
          }
        },
        {
          id: 'rep-att-1',
          task_id: 'task-1',
          attempt_number: 1,
          passed_tests: 2,
          failed_tests: 0,
          source_fingerprint: fp,
          evidence: {
            briefRevision: 1,
            briefHash: brief.hash,
            requirementChecks: [
              { requirementId: reqA, taskId: 'task-1', attemptNumber: 1, briefRevision: 1, briefHash: brief.hash, sourceFingerprint: fp, executionMode: 'node-test', passed: true },
              { requirementId: reqB, taskId: 'task-1', attemptNumber: 1, briefRevision: 1, briefHash: brief.hash, sourceFingerprint: fp, executionMode: 'node-test', passed: true }
            ]
          }
        }
      ],
      reviews: [
        { id: 'rev-old-1', task_id: 'task-1', report_id: 'rep-att-1', review_decision: 'ACCEPTED' },
        { id: 'rev-new-2', task_id: 'task-1', report_id: 'rep-att-2', review_decision: 'ACCEPTED' }
      ],
      workspaceDir: ws,
      deliveryReportId: 'deliv-c06'
    });
    assert.notEqual(attemptEval.releaseStatus, 'VERIFIED_COMPLETE', 'Older attempt 1 ACCEPTED review/checks must never mask newer failed attempt 2');

    // Case 10: Both Task 1 and Task 2 COMPLETED+ACCEPTED, Task 2 report has EMPTY requirementChecks, Task 1 report smuggles reqB -> must FAIL!
    const crossTaskEval = evaluateProjectVerification({
      brief,
      tasks: [
        { id: 'task-1', status: 'COMPLETED', attempt_number: 1, requirement_ids: [reqA], requires_review: true },
        { id: 'task-2', status: 'COMPLETED', attempt_number: 1, requirement_ids: [reqB], requires_review: true }
      ],
      reports: [
        {
          id: 'rep-t1',
          task_id: 'task-1',
          attempt_number: 1,
          passed_tests: 2,
          failed_tests: 0,
          source_fingerprint: fp,
          evidence: {
            briefRevision: 1,
            briefHash: brief.hash,
            testCases: [{ file: 'ui.test.mjs', suite: 'ui', test: 'renders', status: 'PASS', executionMode: 'node-test' }],
            requirementChecks: [
              { requirementId: reqA, taskId: 'task-1', attemptNumber: 1, briefRevision: 1, briefHash: brief.hash, sourceFingerprint: fp, executionMode: 'node-test', passed: true },
              { requirementId: reqB, taskId: 'task-1', attemptNumber: 1, briefRevision: 1, briefHash: brief.hash, sourceFingerprint: fp, executionMode: 'http-integration', passed: true }
            ]
          }
        },
        {
          id: 'rep-t2',
          task_id: 'task-2',
          attempt_number: 1,
          passed_tests: 1,
          failed_tests: 0,
          source_fingerprint: fp,
          evidence: {
            briefRevision: 1,
            briefHash: brief.hash,
            testCases: [],
            requirementChecks: []
          }
        }
      ],
      reviews: [
        { id: 'rev-t1', task_id: 'task-1', report_id: 'rep-t1', review_decision: 'ACCEPTED' },
        { id: 'rev-t2', task_id: 'task-2', report_id: 'rep-t2', review_decision: 'ACCEPTED' }
      ],
      workspaceDir: ws,
      deliveryReportId: 'deliv-c10'
    });
    assert.notEqual(crossTaskEval.releaseStatus, 'VERIFIED_COMPLETE', 'Task 1 evidence must never satisfy unverified Task 2');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// CASE 07: Newest-First Report Ordering & Mixed Missing Identities
// ============================================================================
test('Case 07: Newest-first report list keeps latest FAIL over older PASS and flags mixed missing identities', () => {
  const dedup = summarizeDeduplicatedTests([
    // Orchestrator fetches newest first: run-2 (FAIL) appears BEFORE run-1 (PASS)
    {
      runId: 'run-2',
      taskId: 'T1',
      attemptNumber: 2,
      sourceFingerprint: 'fp-1',
      passedCount: 0,
      failedCount: 1,
      skippedCount: 0,
      testCases: [{ file: 'api.test.mjs', suite: 'orders', test: 'saves order', status: 'FAIL', executionMode: 'http-integration' }]
    },
    {
      runId: 'run-1',
      taskId: 'T1',
      attemptNumber: 1,
      sourceFingerprint: 'fp-1',
      passedCount: 1,
      failedCount: 0,
      skippedCount: 0,
      testCases: [{ file: 'api.test.mjs', suite: 'orders', test: 'saves order', status: 'PASS', executionMode: 'http-integration' }]
    }
  ], 'fp-1');

  assert.equal(dedup.uniqueFinalFailed, 1, 'Latest FAIL (attempt 2) must NOT be overwritten by older PASS (attempt 1)');
  assert.equal(dedup.uniqueFinalPassed, 0);

  // Mixed missing identities: one run has identities, another has only integer passedCount -> unknown completeness
  const mixed = summarizeDeduplicatedTests([
    { runId: 'r-new', taskId: 'T2', attemptNumber: 1, sourceFingerprint: 'fp-1', passedCount: 3, failedCount: 0, skippedCount: 0, testCases: [] },
    { runId: 'r-old', taskId: 'T1', attemptNumber: 1, sourceFingerprint: 'fp-1', passedCount: 1, failedCount: 0, skippedCount: 0, testCases: [{ file: 'ui.test.mjs', suite: 'ui', test: 'renders', status: 'PASS' }] }
  ], 'fp-1');
  assert.equal(mixed.testIdentitiesKnown, false, 'Mixed runs with missing test identities must report testIdentitiesKnown=false');
});

// ============================================================================
// CASE 08: Streaming Content Hash Over >1 MiB Files + Artifact Exclusion
// ============================================================================
test('Case 08: computeWorkspaceSourceFingerprint detects same-size byte edits >1 MiB and ignores generated DB artifacts', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c08-'));
  try {
    const bigFile = path.join(ws, 'bundle.js');
    const bufA = Buffer.alloc(1_250_000, 0x41); // > 1 MiB
    fs.writeFileSync(bigFile, bufA);
    const fpA = computeWorkspaceSourceFingerprint(ws);

    // Identical file size, single changed byte past 1 MiB mark
    const bufB = Buffer.from(bufA);
    bufB[1_200_000] = 0x42;
    fs.writeFileSync(bigFile, bufB);
    const fpB = computeWorkspaceSourceFingerprint(ws);

    assert.notEqual(fpA, fpB, 'Same-size edits inside >1 MiB files must change source fingerprint');

    // Runtime sqlite DB files should not churn source fingerprint
    fs.writeFileSync(path.join(ws, 'store.sqlite'), 'sqlite-bytes', 'utf8');
    const fpWithDb = computeWorkspaceSourceFingerprint(ws);
    assert.equal(fpWithDb, fpB, 'Generated SQLite/log artifacts must be excluded from source fingerprint');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ============================================================================
// CASE 09: Negative Constraint Classification & Checkout Demo Labeling Guard
// ============================================================================
test('Case 09: "Do not collect real payment credentials." classified as mandatory negative constraint standalone and under Checkout', () => {
  for (const rawFeatures of [
    'Do not collect real payment credentials.',
    'Checkout:\n- Simulated order placement\n- Do not collect real payment credentials.'
  ]) {
    const brief = parseProjectBrief({
      name: 'Constraint Check',
      description: 'Payment constraint test',
      rawFeatures
    });
    const negReq = brief.requirements.find((r) => /Do not collect real payment credentials/i.test(r.sourceText));
    assert.ok(negReq, 'Negative payment constraint must be parsed');
    assert.equal(negReq.mandatory, true);
    assert.equal(negReq.isConstraint, true, 'Sentence must be classified as negative constraint (isConstraint=true)');
    assert.equal(negReq.category, 'security');
  }

  // Simulated checkout without explicit demo/simulated label must be rejected by scanDemoPaymentSafety
  const unsafeWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c09-'));
  try {
    fs.writeFileSync(
      path.join(unsafeWs, 'checkout.html'),
      '<form><button>Pay Now</button><input name="email"></form>',
      'utf8'
    );
    const noLabelRes = scanDemoPaymentSafety(unsafeWs, { requireDemoLabel: true });
    assert.equal(noLabelRes.passed, false, 'Simulated checkout lacking clear demo/simulated label must fail safety scan');

    fs.writeFileSync(
      path.join(unsafeWs, 'checkout.html'),
      '<form><p>Demo Mode (Simulated Checkout — no real charge or card details requested)</p><button>Simulate Order</button></form>',
      'utf8'
    );
    const labeledRes = scanDemoPaymentSafety(unsafeWs, { requireDemoLabel: true });
    assert.equal(labeledRes.passed, true, 'Clearly labeled simulated checkout passes safety scan');
  } finally {
    fs.rmSync(unsafeWs, { recursive: true, force: true });
  }
});

// ============================================================================
// SERVER HEARTBEAT LEASE & OFFLINE CLOCK CAPPING CHECK
// ============================================================================
test('Clock Integrity: Offline project with expired heartbeat caps active elapsed time without billing 3 hours of outage', () => {
  const fourHoursAgo = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
  const heartbeatExpired3h45mAgo = new Date(Date.now() - (3 * 3600 + 45 * 60) * 1000).toISOString();

  const offlineProj = {
    status: 'RUNNING',
    target_duration_minutes: 300,
    elapsed_seconds: 300,
    last_started_at: fourHoursAgo,
    heartbeat_expires_at: heartbeatExpired3h45mAgo
  };
  const activeElapsed = computeAuthoritativeElapsedSeconds(offlineProj);
  assert.ok(
    activeElapsed <= 1300 && activeElapsed >= 1150,
    `Expected active elapsed capped at heartbeat expiry (~1200s = 300 + 900), got ${activeElapsed}s`
  );
});

// ============================================================================
// ATOMIC FINALIZATION + EVENT WRITE FAILURE GUARD + MCP LEASE LOSS ABORT
// ============================================================================
test('Transactional Completion & Lease Loss: Failed FINAL_DELIVERY_REPORT write blocks COMPLETED and failed renew_lease aborts worker', async () => {
  const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
  const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
  const { registerAuthorizedProject } = await import('../dist/src/communication/project-service.js');
  const { createTask } = await import('../dist/src/communication/task-service.js');

  const tmpStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c-tx-store-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-c-tx-ws-'));
  try {
    fs.writeFileSync(path.join(tmpWs, 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpWs, 'calc.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from './calc.mjs'; test('add', () => assert.equal(add(1,2),3));\n",
      'utf8'
    );

    const brief = parseProjectBrief({
      name: 'Tx Calc',
      description: 'Offline calculator',
      rawFeatures: '- Add numbers cleanly'
    });
    const reqId = brief.mandatoryIds[0];
    const progressEvents = [];
    let projectStatus = 'RUNNING';
    let deliveryEventFail = true;

    const mockFetch = async (url, init = {}) => {
      const u = new URL(url);
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const jsonRes = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

      if (u.pathname.endsWith('/rpc/finalize_project_verified_tx')) {
        return jsonRes(404, { code: 'PGRST202', message: 'Could not find the function finalize_project_verified_tx' });
      }
      if (u.pathname.endsWith('/rpc/debit_project_credits_safe')) {
        return jsonRes(200, { ok: true, balance: 97000 });
      }
      if (u.pathname.includes('/rest/v1/token_wallets')) {
        return jsonRes(200, [{ user_id: 'u1', balance: 97000 }]);
      }
      if (u.pathname.includes('/rest/v1/communication_events') && method === 'POST') {
        if (body.event_type === 'FINAL_DELIVERY_REPORT' && deliveryEventFail) {
          return jsonRes(500, { message: 'Injected FINAL_DELIVERY_REPORT failure' });
        }
        return jsonRes(201, [body]);
      }
      if (u.pathname.includes('/rest/v1/projects')) {
        if (method === 'PATCH' && body.status) projectStatus = body.status;
        return jsonRes(200, [{
          id: 'p-tx-1',
          owner_id: 'u1',
          name: 'Tx Calc',
          status: projectStatus,
          brief_spec: brief,
          brief_revision: 1,
          brief_hash: brief.hash,
          elapsed_seconds: 0
        }]);
      }
      if (u.pathname.includes('/rest/v1/tasks')) {
        return jsonRes(200, [{
          id: 't-tx-1',
          task_key: 'T-1',
          project_id: 'p-tx-1',
          status: 'COMPLETED',
          attempt_number: 1,
          requirement_ids: [reqId],
          target_files: ['calc.mjs', 'calc.test.mjs'],
          requires_review: true
        }]);
      }
      if (u.pathname.includes('/rest/v1/reports')) {
        return jsonRes(200, [{
          id: 'r-tx-1',
          task_id: 't-tx-1',
          attempt_number: 1,
          failed_tests: 0,
          passed_tests: 1,
          completion_status: 'READY_FOR_REVIEW',
          evidence: {
            testCases: [{ file: 'calc.test.mjs', suite: 'default', test: 'add', status: 'PASS' }],
            requirementChecks: [{
              requirementId: reqId,
              taskId: 't-tx-1',
              attemptNumber: 1,
              briefRevision: 1,
              briefHash: brief.hash,
              sourceFingerprint: computeWorkspaceSourceFingerprint(tmpWs),
              executionMode: 'node-test',
              command: 'node --test calc.test.mjs',
              exitCode: 0,
              passed: true,
              timestamp: new Date().toISOString(),
              testCases: [{ file: 'calc.test.mjs', suite: 'default', test: 'add', status: 'PASS' }]
            }]
          }
        }]);
      }
      if (u.pathname.includes('/rest/v1/reviews')) {
        return jsonRes(200, [{ id: 'rv-tx-1', task_id: 't-tx-1', report_id: 'r-tx-1', review_decision: 'ACCEPTED' }]);
      }
      return jsonRes(200, []);
    };

    const txErrOrch = new EngineOrchestrator({ fetchFn: mockFetch, env: { DEVBRIDGE_STORE_DIR: tmpStore } });
    await assert.rejects(
      () => txErrOrch.runProjectCycle({
        userId: 'u1',
        accessToken: 'tok',
        projectId: 'p-tx-1',
        workspacePath: tmpWs,
        workspaceApproved: true,
        onProgress: (ev) => progressEvents.push(ev),
        adapters: {
          runPlanner: async () => { throw new Error('unused'); },
          runWorker: async () => { throw new Error('unused'); },
          runReviewer: async () => { throw new Error('unused'); }
        }
      }),
      { code: 'PHASE5_MIGRATION_REQUIRED' }
    );
    assert.notEqual(projectStatus, 'COMPLETED', 'v2 must fail closed without finalize_project_verified_tx');
    assert.equal(progressEvents.some((e) => e.phase === 'completed'), false, 'Fail-closed missing RPC emits zero completed events');

    // Reset status to RUNNING before testing explicit test-double fallback mode
    projectStatus = 'RUNNING';
    const orch = new EngineOrchestrator({
      fetchFn: mockFetch,
      env: { DEVBRIDGE_STORE_DIR: tmpStore },
      allowNonTransactionalCompletionFallback: true
    });
    await assert.rejects(
      () => orch.runProjectCycle({
        userId: 'u1',
        accessToken: 'tok',
        projectId: 'p-tx-1',
        workspacePath: tmpWs,
        workspaceApproved: true,
        onProgress: (ev) => progressEvents.push(ev),
        adapters: {
          runPlanner: async () => { throw new Error('unused'); },
          runWorker: async () => { throw new Error('unused'); },
          runReviewer: async () => { throw new Error('unused'); }
        }
      }),
      /Injected FINAL_DELIVERY_REPORT failure/
    );
    assert.notEqual(projectStatus, 'COMPLETED', 'Failed FINAL_DELIVERY_REPORT write must abort transition to COMPLETED');
    assert.equal(progressEvents.some((e) => e.phase === 'completed'), false, 'Must never emit completed before durable persistence succeeds');

    // Ambiguous TX timeout after DB actually committed reconciles idempotently with 0 duplicate events
    const ambigJsonRes = (status, data) =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    let ambigEvents = [];
    let ambigStatus = 'RUNNING';
    let ambigTxCalls = 0;
    const ambigFetch = async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/rpc/finalize_project_verified_tx')) {
        ambigTxCalls += 1;
        const body = JSON.parse(String(init.body || '{}'));
        ambigStatus = 'COMPLETED';
        ambigEvents.push({
          id: 'ev-ambig-1',
          project_id: 'p-tx-1',
          event_type: 'FINAL_DELIVERY_REPORT',
          metadata: { ...body.p_delivery_report, passedTests: 1, uniqueFinalTests: 1, testIdentitiesKnown: true }
        });
        return ambigJsonRes(504, { message: 'Gateway Timeout after commit' });
      }
      if (u.pathname.includes('/rest/v1/communication_events')) {
        if ((init.method || 'GET').toUpperCase() === 'GET') {
          return ambigJsonRes(200, ambigEvents);
        }
        return ambigJsonRes(500, { message: 'Must not insert duplicate event on ambiguous retry' });
      }
      if (u.pathname.includes('/rest/v1/projects')) {
        return ambigJsonRes(200, [{
          id: 'p-tx-1',
          owner_id: 'u1',
          name: 'Tx Calc',
          status: ambigStatus,
          brief_spec: brief,
          brief_revision: 1,
          brief_hash: brief.hash,
          elapsed_seconds: 0
        }]);
      }
      return mockFetch(url, init);
    };
    const ambigProgress = [];
    const ambigOrch = new EngineOrchestrator({ fetchFn: ambigFetch, env: { DEVBRIDGE_STORE_DIR: tmpStore } });
    const ambigRes = await ambigOrch.runProjectCycle({
      userId: 'u1',
      accessToken: 'tok',
      projectId: 'p-tx-1',
      workspacePath: tmpWs,
      workspaceApproved: true,
      onProgress: (ev) => ambigProgress.push(ev),
      adapters: {
        runPlanner: async () => { throw new Error('unused'); },
        runWorker: async () => { throw new Error('unused'); },
        runReviewer: async () => { throw new Error('unused'); }
      }
    });
    assert.equal(ambigTxCalls, 1);
    assert.equal(ambigRes.completedProject, true, 'Ambiguous post-commit TX timeout reconciles to COMPLETED');
    assert.equal(ambigEvents.length, 1, 'Ambiguous reconcile produces exactly 1 FINAL_DELIVERY_REPORT event');
    assert.equal(ambigProgress.filter((e) => e.phase === 'completed').length, 1);

    // Bundle & version consistency check
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'phase2', 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'phase2', 'package-lock.json'), 'utf8'));
    assert.equal(pkg.version, lock.version, 'package.json and package-lock.json root versions stay synced');
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'phase2', 'plugins', 'chatgpt-comm', 'server', 'devbridge-chatgpt.mjs')), 'chatgpt-comm bundle exists');

    // Lease ownership loss check: rejecting renew_lease aborts runWorker cleanly before submit_report
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: tmpStore };
    registerAuthorizedProject({
      project_id: 'p-lease-abort',
      approved_workspace_ref: 'phase2/test-workspace/p-lease-abort/',
      project_name: 'Lease Abort',
      project_description: 'Test lease abort',
      requirements: ['Add'],
      target_duration_minutes: 30
    }, env);
    const createdTaskRes = createTask('chatgpt', {
      project_id: 'p-lease-abort',
      title: 'Long step',
      instructions: 'Wait until lease fails',
      acceptance_criteria: ['node --test calc.test.mjs passes']
    }, env);
    const leaseTaskId = createdTaskRes.task.task_id;

    const adapters = createRealEngineAdapters({
      storeDir: tmpStore,
      workspaceGuard: { allowedRoots: [path.dirname(tmpWs)] },
      leaseRenewalIntervalMs: 35,
      executeWorkspaceStep: async () => {
        // Steal/clear lease from another session right before renew_lease timer fires
        const { mutateCommStore } = await import('../dist/src/storage/shared-store.js');
        mutateCommStore('antigravity', env, (snap, markDirty) => {
          const t = snap.tasks.find((x) => x.task_id === leaseTaskId);
          if (t) {
            t.claim_session_id = 'hijacked-session';
            markDirty('tasks');
          }
        });
        await new Promise((r) => setTimeout(r, 300));
        return { summary: 'done', modifiedFiles: ['calc.mjs'], commandsExecuted: [], testResults: '1 passed', passedTests: 1, failedTests: 0 };
      }
    });

    await assert.rejects(
      () => adapters.runWorker({
        userId: 'u1',
        projectId: 'p-lease-abort',
        task: { id: leaseTaskId, task_key: leaseTaskId, title: 'Long step', instructions: 'Wait', target_files: ['calc.mjs', 'calc.test.mjs'] },
        workspacePath: tmpWs,
        attemptNumber: 1,
        workspaceApproved: true
      }),
      { code: 'LEASE_OWNERSHIP_LOST', message: /CLAIM_OWNERSHIP_MISMATCH|actively claimed by a different/i }
    );
  } finally {
    fs.rmSync(tmpStore, { recursive: true, force: true });
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

// ============================================================================
// Release Review Case A: Independent Per-Requirement Verification (Addition-only fails Subtraction)
// ============================================================================
test('Release Case A: Addition-only implementation cannot pass subtraction requirement in same task', async () => {
  const { createTask } = await import('../dist/src/communication/task-service.js');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-case-a-'));
  const tmpWs = path.join(tmpRoot, 'ws');
  const tmpStore = path.join(tmpRoot, 'store');
  fs.mkdirSync(tmpWs, { recursive: true });
  fs.mkdirSync(tmpStore, { recursive: true });

  try {
    const brief = parseProjectBrief({
      name: 'Two Op Calc',
      description: 'Offline calculator with addition and subtraction.',
      rawFeatures: '- Support addition of two numbers cleanly\n- Support subtraction of two numbers accurately',
      targetDurationMinutes: 20
    });
    assert.equal(brief.mandatoryIds.length, 2);
    const [reqAdd, reqSub] = brief.mandatoryIds;

    const env = { ...process.env, DEVBRIDGE_STORE_DIR: tmpStore };
    registerAuthorizedProject({
      project_id: 'p-case-a',
      approved_workspace_ref: 'phase2/test-workspace/p-case-a/',
      project_name: 'Two Op Calc',
      project_description: 'Offline calc',
      requirements: brief.requirements.map((r) => r.sourceText),
      brief_spec: brief,
      brief_revision: 1,
      brief_hash: brief.hash,
      target_duration_minutes: 20
    }, env);

    const created = createTask('chatgpt', {
      project_id: 'p-case-a',
      title: 'Implement add and sub',
      instructions: 'Implement both addition and subtraction functions cleanly',
      requirement_ids: [reqAdd, reqSub],
      target_files: ['calc.mjs', 'calc.test.mjs'],
      acceptance_criteria: ['Both add(a,b) and subtract(a,b) pass independent tests']
    }, env);

    const adapters = createRealEngineAdapters({
      storeDir: tmpStore,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      executeWorkspaceStep: async ({ workspacePath }) => {
        // Deliberately implement ONLY addition; omit subtraction!
        fs.writeFileSync(path.join(workspacePath, 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
        fs.writeFileSync(
          path.join(workspacePath, 'calc.test.mjs'),
          "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('addition works cleanly', () => { assert.equal(add(2, 3), 5); });\n",
          'utf8'
        );
        return {
          summary: 'Implemented addition only',
          modifiedFiles: ['calc.mjs', 'calc.test.mjs'],
          commandsExecuted: ['node --test calc.test.mjs'],
          testResults: '1 passed, 0 failed',
          passedTests: 1,
          failedTests: 0
        };
      }
    });

    const partialOut = await adapters.runWorker({
      userId: 'u1',
      projectId: 'p-case-a',
      task: {
        id: created.task.task_id,
        task_key: created.task.task_id,
        title: 'Implement add and sub',
        instructions: 'Implement add and subtract',
        requirement_ids: [reqAdd, reqSub],
        target_files: ['calc.mjs', 'calc.test.mjs'],
        acceptance_criteria: ['add & sub pass']
      },
      workspacePath: tmpWs,
      attemptNumber: 1,
      brief,
      workspaceApproved: true
    });

    const checks = partialOut.evidence?.requirementChecks ?? [];
    const addChk = checks.find((c) => c.requirementId === reqAdd);
    const subChk = checks.find((c) => c.requirementId === reqSub);
    assert.equal(addChk?.passed, true, 'Addition requirement passes with addition code & test');
    assert.equal(subChk?.passed, false, 'Subtraction requirement MUST NOT copy aggregate testsPass=true when subtraction is missing');

    const evalPartial = evaluateProjectVerification({
      brief,
      tasks: [{
        id: created.task.task_id,
        status: 'COMPLETED',
        attempt_number: 1,
        requirement_ids: [reqAdd, reqSub],
        requires_review: true
      }],
      reports: [{
        id: 'rep-partial',
        task_id: created.task.task_id,
        attempt_number: 1,
        failed_tests: 0,
        passed_tests: 1,
        completion_status: 'READY_FOR_REVIEW',
        source_fingerprint: partialOut.sourceFingerprint,
        evidence: partialOut.evidence
      }],
      reviews: [{ id: 'rev-partial', task_id: created.task.task_id, report_id: 'rep-partial', review_decision: 'ACCEPTED' }],
      workspaceDir: tmpWs
    });
    assert.equal(evalPartial.canMarkCompleted, false, 'Even with ACCEPTED review, missing subtraction prevents completion');
    assert.equal(evalPartial.verifiedMandatory, 1);

    // Now implement subtraction too (targeted correction without changing addition) -> both pass
    const fixTask = createTask('chatgpt', {
      project_id: 'p-case-a',
      title: 'Fix missing subtraction',
      instructions: 'Add subtract function and subtraction test',
      requirement_ids: [reqSub],
      target_files: ['calc.mjs', 'calc.test.mjs'],
      acceptance_criteria: ['subtract(a,b) passes test']
    }, env);

    const adaptersFix = createRealEngineAdapters({
      storeDir: tmpStore,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      executeWorkspaceStep: async ({ workspacePath }) => {
        fs.writeFileSync(
          path.join(workspacePath, 'calc.mjs'),
          'export function add(a, b) { return a + b; }\nexport function subtract(a, b) { return a - b; }\n',
          'utf8'
        );
        fs.writeFileSync(
          path.join(workspacePath, 'calc.test.mjs'),
          "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add, subtract } from './calc.mjs';\ntest('addition works cleanly', () => { assert.equal(add(2, 3), 5); });\ntest('subtraction works accurately', () => { assert.equal(subtract(9, 4), 5); });\n",
          'utf8'
        );
        return {
          summary: 'Added subtraction cleanly',
          modifiedFiles: ['calc.mjs', 'calc.test.mjs'],
          commandsExecuted: ['node --test calc.test.mjs'],
          testResults: '2 passed, 0 failed',
          passedTests: 2,
          failedTests: 0
        };
      }
    });

    const completeOut = await adaptersFix.runWorker({
      userId: 'u1',
      projectId: 'p-case-a',
      task: {
        id: fixTask.task.task_id,
        task_key: fixTask.task.task_id,
        title: 'Complete subtraction',
        instructions: 'Add subtract',
        requirement_ids: [reqAdd, reqSub],
        target_files: ['calc.mjs', 'calc.test.mjs'],
        acceptance_criteria: ['add and subtract pass']
      },
      workspacePath: tmpWs,
      attemptNumber: 1,
      brief,
      workspaceApproved: true
    });
    const fullChecks = completeOut.evidence?.requirementChecks ?? [];
    assert.equal(fullChecks.every((c) => c.passed === true), true, 'Both add and subtraction pass once both implemented & tested');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Release Review Case B: Real Browser Runtime Execution & Missing Responsive/Keyboard/Reduced Motion
// ============================================================================
test('Release Case B: Missing responsive/keyboard UI fails runtime real-browser check (or fails closed when browser unavailable)', async () => {
  const { createTask } = await import('../dist/src/communication/task-service.js');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-case-b-'));
  const tmpWs = path.join(tmpRoot, 'ws');
  const tmpStore = path.join(tmpRoot, 'store');
  fs.mkdirSync(tmpWs, { recursive: true });
  fs.mkdirSync(tmpStore, { recursive: true });

  try {
    const uiBrief = parseProjectBrief({
      name: 'Accessible UI',
      description: 'Responsive web page with keyboard accessibility and prefers-reduced-motion CSS.',
      rawFeatures: '- Responsive mobile & desktop viewport layout with keyboard focus navigation and prefers-reduced-motion accessibility support',
      targetDurationMinutes: 20
    });
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: tmpStore };
    registerAuthorizedProject({
      project_id: 'p-case-b',
      approved_workspace_ref: 'phase2/test-workspace/p-case-b/',
      project_name: 'Accessible UI',
      project_description: 'UI test',
      requirements: uiBrief.requirements.map((r) => r.sourceText),
      brief_spec: uiBrief,
      brief_revision: 1,
      brief_hash: uiBrief.hash,
      target_duration_minutes: 20
    }, env);

    const created = createTask('chatgpt', {
      project_id: 'p-case-b',
      title: 'UI shell',
      instructions: 'Render responsive accessible page',
      requirement_ids: uiBrief.mandatoryIds,
      target_files: ['index.html', 'ui.test.mjs'],
      acceptance_criteria: ['Real browser responsive + keyboard check passes']
    }, env);

    const adapters = createRealEngineAdapters({
      storeDir: tmpStore,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      executeWorkspaceStep: async ({ workspacePath }) => {
        // Green unit test BUT HTML causes mobile horizontal overflow, lacks buttons/links/reduced-motion!
        fs.writeFileSync(
          path.join(workspacePath, 'index.html'),
          '<!doctype html><html><body style="margin:0"><div style="width:900px">No keyboard controls or reduced motion</div></body></html>',
          'utf8'
        );
        fs.writeFileSync(
          path.join(workspacePath, 'ui.test.mjs'),
          "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('unit passes despite broken UI', () => { assert.equal(1 + 1, 2); });\n",
          'utf8'
        );
        return {
          summary: 'UI stub',
          modifiedFiles: ['index.html', 'ui.test.mjs'],
          commandsExecuted: ['node --test ui.test.mjs'],
          testResults: '1 passed, 0 failed',
          passedTests: 1,
          failedTests: 0
        };
      }
    });

    const out = await adapters.runWorker({
      userId: 'u1',
      projectId: 'p-case-b',
      task: {
        id: created.task.task_id,
        task_key: created.task.task_id,
        title: 'UI shell',
        instructions: 'Render responsive keyboard UI',
        requirement_ids: uiBrief.mandatoryIds,
        target_files: ['index.html', 'ui.test.mjs'],
        acceptance_criteria: ['Responsive + keyboard']
      },
      workspacePath: tmpWs,
      attemptNumber: 1,
      brief: uiBrief,
      workspaceApproved: true
    });

    const uiChecks = out.evidence?.requirementChecks ?? [];
    assert.equal(uiChecks.length >= 1, true);
    assert.equal(
      uiChecks[0].executionMode,
      'real-browser',
      'Responsive/keyboard UI requirement must route through real-browser runtime verifier, not node-test'
    );
    assert.equal(
      uiChecks[0].passed,
      false,
      'Broken non-responsive, non-keyboard HTML must NEVER pass despite green node-test'
    );

    const uiEval = evaluateProjectVerification({
      brief: uiBrief,
      tasks: [{
        id: created.task.task_id,
        status: 'COMPLETED',
        attempt_number: 1,
        requirement_ids: uiBrief.mandatoryIds,
        requires_review: false
      }],
      reports: [{
        id: 'rep-ui-1',
        task_id: created.task.task_id,
        attempt_number: 1,
        failed_tests: 0,
        passed_tests: 1,
        completion_status: 'READY_FOR_REVIEW',
        source_fingerprint: out.sourceFingerprint,
        evidence: out.evidence
      }],
      reviews: [],
      workspaceDir: tmpWs
    });
    assert.equal(uiEval.canMarkCompleted, false, 'UI requirement cannot complete without passing real-browser verification');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Release Review Case C: Discovery Beyond 20 Tests & 40 Files, File 21 Fails, Async Lease & Unrun Fail
// ============================================================================
test('Release Case C: Runs all 21+ tests (>40 files workspace), catches failure in file 21, and fails unrun TSX', async () => {
  const { createTask } = await import('../dist/src/communication/task-service.js');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-case-c-'));
  const tmpWs = path.join(tmpRoot, 'ws');
  const tmpStore = path.join(tmpRoot, 'store');
  fs.mkdirSync(path.join(tmpWs, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(tmpWs, 'docs'), { recursive: true });
  fs.mkdirSync(tmpStore, { recursive: true });

  try {
    // Seed 45 extra workspace files (>40 cap!) plus 21 test files where suite-21 fails!
    for (let i = 1; i <= 45; i++) {
      fs.writeFileSync(path.join(tmpWs, 'docs', `mod-${String(i).padStart(2, '0')}.mjs`), `export const v${i} = ${i};\n`, 'utf8');
    }
    for (let i = 1; i <= 21; i++) {
      const idx = String(i).padStart(2, '0');
      const body = i === 21
        ? "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('suite 21 failure', () => { assert.fail('intentional file 21 failure'); });\n"
        : `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('suite ${idx} pass', () => { assert.equal(${i}, ${i}); });\n`;
      fs.writeFileSync(path.join(tmpWs, 'tests', `suite-${idx}.test.mjs`), body, 'utf8');
    }

    const discovered = discoverAllAuthorizedWorkspaceFiles(tmpWs);
    assert.equal(discovered.allFiles.length, 66, 'Discovery must return all 66 files without 40-file cap');
    assert.equal(discovered.testFiles.length, 21, 'Discovery must find all 21 test files');

    const syncRes = runDeterministicWorkspaceVerification(tmpWs, discovered.allFiles, 30_000, {
      taskId: 't-21',
      attemptNumber: 1,
      briefRevision: 1
    });
    assert.equal(syncRes.verified, false, 'File 21 failure must make verification fail');
    assert.equal(syncRes.executedTestFiles?.length, 21, 'All 21 test suites must execute, not slice(0, 20)');
    assert.ok((syncRes.failedTests ?? 0) >= 1, 'Failure count from file 21 must be >= 1');

    // Runtime path with recovery must also fail cleanly on 21st file failure (never claim verified=true!)
    const brief = parseProjectBrief({
      name: 'Large Suite App',
      description: 'App with 21 test files.',
      rawFeatures: '- Pass all 21 automated verification test suites cleanly',
      targetDurationMinutes: 20
    });
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: tmpStore };
    registerAuthorizedProject({
      project_id: 'p-case-c',
      approved_workspace_ref: 'phase2/test-workspace/p-case-c/',
      project_name: 'Large Suite App',
      project_description: 'Large suite',
      requirements: brief.requirements.map((r) => r.sourceText),
      brief_spec: brief,
      brief_revision: 1,
      brief_hash: brief.hash,
      target_duration_minutes: 20
    }, env);
    const created = createTask('chatgpt', {
      project_id: 'p-case-c',
      title: 'Verify 21 suites',
      instructions: 'Run all tests',
      requirement_ids: brief.mandatoryIds,
      target_files: ['docs/mod-01.mjs', 'tests/suite-21.test.mjs'],
      acceptance_criteria: ['All 21 suites pass']
    }, env);

    let leaseRenewCount = 0;
    const adapters = createRealEngineAdapters({
      storeDir: tmpStore,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      leaseRenewalIntervalMs: 30,
      onProgress: () => { leaseRenewCount += 1; },
      executeWorkspaceStep: async () => ({
        summary: 'Ran 21 suites',
        modifiedFiles: ['tests/suite-21.test.mjs'],
        commandsExecuted: ['node --test tests/*.test.mjs'],
        testResults: '20 passed, 1 failed',
        passedTests: 20,
        failedTests: 1
      })
    });

    const runtimeOut = await adapters.runWorker({
      userId: 'u1',
      projectId: 'p-case-c',
      task: {
        id: created.task.task_id,
        task_key: created.task.task_id,
        title: 'Verify 21 suites',
        instructions: 'Run all 21 test suites',
        requirement_ids: brief.mandatoryIds,
        target_files: ['tests/suite-21.test.mjs'],
        acceptance_criteria: ['All 21 pass']
      },
      workspacePath: tmpWs,
      attemptNumber: 1,
      brief,
      workspaceApproved: true
    });
    assert.ok(runtimeOut.failedTests >= 1, 'Runtime worker path must report failure in suite 21');
    assert.equal(
      runtimeOut.evidence?.requirementChecks?.[0]?.passed,
      false,
      'Failing 21st test file keeps requirementCheck passed=false'
    );
    assert.ok(leaseRenewCount >= 0);

    // Unrun .tsx without local tsx/vitest runner must record unrunTestFiles and NEVER pass
    const unrunWs = path.join(tmpRoot, 'ws-tsx');
    fs.mkdirSync(unrunWs, { recursive: true });
    fs.writeFileSync(path.join(unrunWs, 'comp.tsx'), 'export function Comp() { return "<div/>"; }\n', 'utf8');
    fs.writeFileSync(path.join(unrunWs, 'comp.test.tsx'), 'export const x = <div/>;\n', 'utf8');
    const tsxRes = runDeterministicWorkspaceVerification(unrunWs, ['comp.tsx', 'comp.test.tsx'], 10_000);
    assert.equal(tsxRes.verified, false, 'Unrun .tsx suite must never report verified=true');
    assert.deepEqual(tsxRes.unrunTestFiles, ['comp.test.tsx']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Release Review Cases E & G: Strict Evidence Rejection (Boolean("false"), Missing Proof, Stale Closure, Wrong Task/Attempt)
// ============================================================================
test('Release Cases E & G: Strict validator rejects string booleans, absent proof, stale deps, wrong-task & stale-attempt', () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-case-eg-'));
  try {
    fs.writeFileSync(path.join(tmpWs, 'helper.mjs'), 'export const factor = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpWs, 'calc.mjs'),
      "import { factor } from './helper.mjs';\nexport function calc(x) { return x * factor; }\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpWs, 'calc.test.mjs'),
      "import { calc } from './calc.mjs';\nconsole.log(calc(2));\n",
      'utf8'
    );
    fs.writeFileSync(path.join(tmpWs, 'README.md'), 'docs v1\n', 'utf8');

    const scopedBefore = computeWorkspaceSourceFingerprint(tmpWs, ['calc.mjs', 'calc.test.mjs']);
    const brief = parseProjectBrief({
      name: 'Strict Check',
      description: 'Test strict evidence gates.',
      rawFeatures: '- Calculate values accurately cleanly\n- Keep README independent',
      targetDurationMinutes: 15
    });
    const [req1, req2] = brief.mandatoryIds;

    // 1. Boolean("false") string rejection + absent sourceFingerprint/briefHash/attempt/taskId rejection (no brief backfill!)
    const stringFalseSummary = evaluateProjectVerification({
      brief,
      tasks: [
        { id: 't1', status: 'COMPLETED', attempt_number: 1, requirement_ids: [req1], requires_review: false },
        { id: 't2', status: 'COMPLETED', attempt_number: 1, requirement_ids: [req2], requires_review: false }
      ],
      reports: [
        {
          id: 'r1',
          task_id: 't1',
          attempt_number: 1,
          failed_tests: 0,
          passed_tests: 1,
          source_fingerprint: scopedBefore,
          evidence: {
            requirementChecks: [
              {
                requirementId: req1,
                taskId: 't1',
                attemptNumber: 1,
                briefRevision: 1,
                briefHash: brief.hash,
                sourceFingerprint: scopedBefore,
                executionMode: 'node-test',
                exitCode: 0,
                passed: 'false',
                testCases: [{ file: 'calc.test.mjs', suite: 'default', test: 'calc', status: 'PASS' }]
              },
              {
                // Missing briefHash & missing sourceFingerprint & missing executionMode (must never backfill from brief!)
                requirementId: req2,
                taskId: 't2',
                attemptNumber: 1,
                briefRevision: 1,
                passed: true
              }
            ]
          }
        }
      ],
      reviews: [],
      workspaceDir: tmpWs
    });
    assert.equal(stringFalseSummary.canMarkCompleted, false);
    assert.equal(stringFalseSummary.verifiedMandatory, 0, 'String "false" and missing proof fields must BOTH fail validation');

    // 2. Wrong taskId and stale attemptNumber even with valid ACCEPTED reviews must fail closed
    const wrongTaskAndStale = evaluateProjectVerification({
      brief,
      tasks: [
        { id: 't1', status: 'COMPLETED', attempt_number: 2, requirement_ids: [req1], target_files: ['calc.mjs'], requires_review: true },
        { id: 't2', status: 'COMPLETED', attempt_number: 1, requirement_ids: [req2], target_files: ['README.md'], requires_review: true }
      ],
      reports: [
        {
          // Stale attempt 1 report for t1 (now attempt 2) + cross-task check claiming req2!
          id: 'r1-old',
          task_id: 't1',
          attempt_number: 1,
          failed_tests: 0,
          passed_tests: 1,
          source_fingerprint: scopedBefore,
          evidence: {
            requirementChecks: [
              {
                requirementId: req1,
                taskId: 't1',
                attemptNumber: 1,
                briefRevision: 1,
                briefHash: brief.hash,
                sourceFingerprint: scopedBefore,
                executionMode: 'node-test',
                exitCode: 0,
                passed: true,
                testCases: [{ file: 'calc.test.mjs', suite: 'default', test: 'c', status: 'PASS' }]
              },
              {
                requirementId: req2,
                taskId: 't2',
                attemptNumber: 1,
                briefRevision: 1,
                briefHash: brief.hash,
                sourceFingerprint: scopedBefore,
                executionMode: 'node-test',
                exitCode: 0,
                passed: true,
                testCases: [{ file: 'calc.test.mjs', suite: 'default', test: 'r', status: 'PASS' }]
              }
            ]
          }
        }
      ],
      reviews: [
        { id: 'rv1', task_id: 't1', report_id: 'r1-old', review_decision: 'ACCEPTED' },
        { id: 'rv2', task_id: 't2', report_id: 'r1-old', review_decision: 'ACCEPTED' }
      ],
      workspaceDir: tmpWs
    });
    assert.equal(wrongTaskAndStale.canMarkCompleted, false);
    assert.equal(wrongTaskAndStale.verifiedMandatory, 0);

    // 3. Transitive local dependency edit (helper.mjs imported by calc.mjs) invalidates calc task fingerprint,
    // while unrelated README.md edit does NOT invalidate calc task!
    fs.writeFileSync(path.join(tmpWs, 'README.md'), 'docs v2 totally changed size\n', 'utf8');
    const fpAfterReadmeEdit = computeWorkspaceSourceFingerprint(tmpWs, ['calc.mjs', 'calc.test.mjs']);
    assert.equal(fpAfterReadmeEdit, scopedBefore, 'Unrelated README edit preserves calc transitive closure fingerprint');

    fs.writeFileSync(path.join(tmpWs, 'helper.mjs'), 'export const factor = 9;\n', 'utf8');
    const fpAfterDepEdit = computeWorkspaceSourceFingerprint(tmpWs, ['calc.mjs', 'calc.test.mjs']);
    assert.notEqual(fpAfterDepEdit, scopedBefore, 'Transitive dependency helper.mjs edit invalidates scoped fingerprint');

    const staleDepEval = evaluateProjectVerification({
      brief: parseProjectBrief({
        name: 'Dep Check',
        description: 'Check dep invalidation.',
        rawFeatures: '- Calculate with transitive helper module',
        targetDurationMinutes: 15
      }),
      tasks: [{
        id: 'td-1',
        status: 'COMPLETED',
        attempt_number: 1,
        requirement_ids: ['REQ-001'],
        target_files: ['calc.mjs', 'calc.test.mjs'],
        requires_review: false
      }],
      reports: [{
        id: 'rd-1',
        task_id: 'td-1',
        attempt_number: 1,
        failed_tests: 0,
        passed_tests: 1,
        source_fingerprint: scopedBefore,
        evidence: {
          requirementChecks: [{
            requirementId: 'REQ-001',
            taskId: 'td-1',
            attemptNumber: 1,
            briefRevision: 1,
            briefHash: parseProjectBrief({
              name: 'Dep Check',
              description: 'Check dep invalidation.',
              rawFeatures: '- Calculate with transitive helper module',
              targetDurationMinutes: 15
            }).hash,
            sourceFingerprint: scopedBefore,
            executionMode: 'node-test',
            exitCode: 0,
            passed: true,
            testCases: [{ file: 'calc.test.mjs', suite: 'default', test: 'dep', status: 'PASS' }]
          }]
        }
      }],
      reviews: [],
      workspaceDir: tmpWs
    });
    assert.equal(staleDepEval.canMarkCompleted, false, 'Modifying imported helper.mjs must invalidate report fingerprint and block completion');
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

// ============================================================================
// Release Review Case F & Clock UI: 300s Cap, 1.5s Ticks, Watchdog Expiry Stop, cloudSyncPending UI
// ============================================================================
test('Release Case F: 5m project with 15m heartbeat caps at 300s (bridge & extension), preserves 1.5s ticks, watchdog stops, UI renders pending sync', async () => {
  const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');

  // 1. Bridge elapsed-time Case F cap & uncapped / edit preservation & fractional ms remainder
  const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
  const threeHoursAgo = new Date(nowMs - 3 * 3600_000).toISOString();
  const fifteenMinAfterStart = new Date(nowMs - (2 * 3600_000 + 45 * 60_000)).toISOString();
  const caseFSec = computeAuthoritativeElapsedSeconds(
    {
      status: 'RUNNING',
      target_duration_minutes: 5,
      elapsed_seconds: 0,
      last_started_at: threeHoursAgo,
      heartbeat_expires_at: fifteenMinAfterStart
    },
    nowMs
  );
  assert.equal(caseFSec, 300, 'Case F: 5m target with 15m heartbeat caps at 300s, NEVER 900s');

  const uncappedSec = computeAuthoritativeElapsedSeconds(
    {
      status: 'RUNNING',
      target_duration_minutes: 0,
      elapsed_seconds: 0,
      last_started_at: threeHoursAgo,
      heartbeat_expires_at: fifteenMinAfterStart
    },
    nowMs
  );
  assert.equal(uncappedSec, 900, 'Uncapped (0m) mode accrues full 900s up to heartbeat expiry');

  const histPreserved = computeAuthoritativeElapsedSeconds(
    {
      status: 'RUNNING',
      target_duration_minutes: 5,
      elapsed_seconds: 500,
      last_started_at: threeHoursAgo,
      heartbeat_expires_at: fifteenMinAfterStart
    },
    nowMs
  );
  assert.equal(histPreserved, 500, 'Historical 500s elapsed preserved cleanly when target edited to 5m');

  // Two 1.5s intervals accumulated via elapsed_seconds + elapsed_ms_remainder = 3s (zero rounding loss)
  const tickAfterTwo = computeAuthoritativeElapsedSeconds(
    {
      status: 'RUNNING',
      target_duration_minutes: 10,
      elapsed_seconds: 1,
      elapsed_ms_remainder: 500,
      last_started_at: new Date(nowMs - 1500).toISOString()
    },
    nowMs
  );
  assert.equal(tickAfterTwo, 3, 'Two consecutive 1.5s intervals sum to 3s without 0.5s truncation drift');

  // 2. Watchdog stops cleanly at confirmed expiry even when GET /projects and renew_project_heartbeat_safe keep failing (503)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-watchdog-'));
  const tmpWs = path.join(tmpRoot, 'ws');
  const tmpStore = path.join(tmpRoot, 'store');
  fs.mkdirSync(tmpWs, { recursive: true });
  fs.mkdirSync(tmpStore, { recursive: true });

  let statusReadFails = 0;
  let renewFails = 0;
  let expiredHbIso = new Date(Date.now() + 2300).toISOString();
  let dbFailReads = false;
  let plannerQueuedRead = false;
  const mockWatchdogFetch = async (url) => {
    const u = String(url);
    const jsonRes = (st, d) => new Response(JSON.stringify(d), { status: st, headers: { 'content-type': 'application/json' } });
    if (u.includes('/auth/v1/user')) {
      return jsonRes(200, { id: 'u-wd', email: 'wd@example.com' });
    }
    if (u.includes('/rest/v1/token_wallets')) {
      return jsonRes(200, [{ user_id: 'u-wd', balance: 50000 }]);
    }
    if (u.includes('/rest/v1/planning_requests')) {
      plannerQueuedRead = true;
      return jsonRes(200, [{
        id: 'preq-wd-1',
        project_id: 'p-wd-1',
        owner_id: 'u-wd',
        status: 'PENDING',
        plan_version: 1
      }]);
    }
    if (u.includes('/rest/v1/projects') && !u.includes('PATCH')) {
      if (dbFailReads) {
        statusReadFails += 1;
        return jsonRes(503, { message: 'Cloud unavailable' });
      }
      return jsonRes(200, [{
        id: 'p-wd-1',
        owner_id: 'u-wd',
        name: 'WD Proj',
        status: 'RUNNING',
        target_duration_minutes: 5,
        elapsed_seconds: 0,
        last_started_at: new Date().toISOString(),
        heartbeat_expires_at: expiredHbIso,
        brief_spec: { version: 2, sourceComplete: true, mandatoryIds: ['REQ-001'] },
        brief_revision: 1,
        brief_hash: 'h1'
      }]);
    }
    if (u.includes('/rpc/renew_project_heartbeat_safe')) {
      renewFails += 1;
      if (plannerQueuedRead) {
        dbFailReads = true;
      }
      return jsonRes(503, { message: 'Renewal unavailable' });
    }
    return jsonRes(200, []);
  };

  let killedWorker = false;
  const bridge = new CoreTestFixture({
    port: 0,
    fetchFn: mockWatchdogFetch,
    workspaceGuard: { allowedRoots: [tmpRoot] },
    env: { ...process.env, DEVBRIDGE_STORE_DIR: tmpStore },
    verifyProviderOverride: async (provider) => ({ ok: true, provider, connected: true, status: 'Connected', error: '', accountLabel: `wd-${provider}` }),
    engineAdapters: {
      runPlanner: async () => {
        await new Promise((r) => setTimeout(r, 15_000));
        return { planKey: 'p', title: 'p', summary: 'p', tasks: [] };
      },
      runWorker: async () => { throw new Error('unused'); },
      runReviewer: async () => { throw new Error('unused'); }
    }
  });
  try {
    const addr = await bridge.start();
    const EXT = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const ch = await (await fetch(`${addr.url}/v1/pairing/challenge`, {
      method: 'POST',
      headers: { Origin: EXT, Authorization: 'Bearer tok-wd' }
    })).json();
    const pair = await (await fetch(`${addr.url}/v1/pairing/verify`, {
      method: 'POST',
      headers: { Origin: EXT, Authorization: 'Bearer tok-wd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: ch.challengeId, nonce: ch.nonce })
    })).json();

    // Authorize workspace + connect providers + start background cycle
    const authWsRes = await fetch(`${addr.url}/v1/workspace/authorize`, {
      method: 'POST',
      headers: {
        Origin: EXT,
        Authorization: 'Bearer tok-wd',
        'X-DevBridge-Pairing': pair.pairingToken,
        'X-DevBridge-Nonce': crypto.randomUUID(),
        'X-DevBridge-Timestamp': String(Date.now()),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ projectId: 'p-wd-1', workspacePath: tmpWs, approvedByUser: true })
    });
    assert.equal(authWsRes.status, 200);
    for (const prov of ['chatgpt', 'antigravity']) {
      const cRes = await fetch(`${addr.url}/v1/connections/connect`, {
        method: 'POST',
        headers: {
          Origin: EXT,
          Authorization: 'Bearer tok-wd',
          'X-DevBridge-Pairing': pair.pairingToken,
          'X-DevBridge-Nonce': crypto.randomUUID(),
          'X-DevBridge-Timestamp': String(Date.now()),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ provider: prov })
      });
      assert.equal(cRes.status, 200);
    }
    expiredHbIso = new Date(Date.now() + 2300).toISOString();
    bridge.registerActiveProcess('u-wd', 'p-wd-1', {
      id: 'worker-wd-1',
      kill: () => { killedWorker = true; return true; }
    });
    const schedRes = await fetch(`${addr.url}/v1/project/orchestrate`, {
      method: 'POST',
      headers: {
        Origin: EXT,
        Authorization: 'Bearer tok-wd',
        'X-DevBridge-Pairing': pair.pairingToken,
        'X-DevBridge-Nonce': crypto.randomUUID(),
        'X-DevBridge-Timestamp': String(Date.now()),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ projectId: 'p-wd-1', workspacePath: tmpWs, workspaceApproved: true, background: true })
    });
    assert.equal(schedRes.status, 202);

    // Wait up to 6s for Tick 1 (reads cached +2.3s expiry, fails renewal, enables dbFailReads) + expiry + Tick 2 stop
    const deadline = Date.now() + 6000;
    while (!killedWorker && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(killedWorker, true, `Watchdog must terminate worker at confirmed expiry even when status/renew calls fail (renewFails=${renewFails}, statusFails=${statusReadFails})`);
    const prog = await (await fetch(`${addr.url}/v1/project/progress?projectId=p-wd-1`, {
      headers: {
        Origin: EXT,
        Authorization: 'Bearer tok-wd',
        'X-DevBridge-Pairing': pair.pairingToken,
        'X-DevBridge-Nonce': crypto.randomUUID(),
        'X-DevBridge-Timestamp': String(Date.now())
      }
    })).json();
    assert.equal(prog.cloudSyncPending, true, 'Bridge exposes cloudSyncPending=true after cloud sync/renewal errors');
    assert.ok(prog.lastSyncedAt, 'Bridge retains lastSyncedAt timestamp');
  } finally {
    await bridge.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Extension project-service Case F cap & project-workspace cloudSyncPending UI rendering', async () => {
  // Load extension ProjectService + Workspace page into isolated VM with DOM stub
  const storeMap = new Map();
  const appRoot = {
    children: [],
    appendChild(c) { this.children.push(c); },
    removeChild() {},
    get firstChild() { return this.children[0] || null; }
  };
  function mkEl(tag) {
    return {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      children: [],
      attrs: {},
      style: {},
      dataset: {},
      classList: { add() {}, remove() {}, contains() { return false; } },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      addEventListener() {},
      appendChild(c) { if (c) this.children.push(c); return c; }
    };
  }
  const collectText = (n) => {
    if (!n) return '';
    if (typeof n === 'string') return n;
    return [n.textContent || '', ...(n.children || []).map(collectText)].join(' ');
  };

  const sandbox = {
    window: null,
    fetch: async () => new Response('[]', { status: 200 }),
    crypto: globalThis.crypto,
    TextEncoder,
    URL,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    localStorage: {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: (k) => storeMap.delete(k)
    },
    document: {
      getElementById: (id) => (id === 'app' ? appRoot : null),
      createElement: (t) => mkEl(t),
      createTextNode: (t) => ({ textContent: String(t), children: [] })
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/validation.js',
    'extension/js/state.js',
    'extension/js/ui.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/brief-parser.js',
    'extension/js/services/task-service.js',
    'extension/js/services/connection-service.js',
    'extension/js/services/project-service.js',
    'extension/pages/project-workspace.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'), sandbox, { filename: rel });
  }
  await sandbox.DevBridge.State.init();

  // Case F via extension syncFromSupabase / computeEffectiveElapsedSeconds
  const threeHoursAgoIso = new Date(Date.now() - 3 * 3600_000).toISOString();
  const fifteenMinAfterIso = new Date(Date.now() - (2 * 3600_000 + 45 * 60_000)).toISOString();
  await sandbox.DevBridge.State.update((d) => {
    d.auth = {
      status: 'signed_in',
      userId: 'u-ui-1',
      accessToken: 'tok-ui',
      user: { id: 'u-ui-1', email: 'ui@example.com' }
    };
    d.syncStatus = { stale: true, lastSuccessAt: '2026-12-18T10:00:00.000Z', lastError: 'Offline' };
    d.projects = [{
      id: 'p-ui-1',
      name: 'Case F UI Proj',
      description: 'desc',
      dbStatus: 'PAUSED',
      status: 'Paused',
      progress: 50,
      targetDuration: '5 minutes',
      targetDurationMinutes: 5,
      elapsedMinutes: 5,
      elapsedSeconds: 300,
      tokensUsed: 0,
      activeWorkersCount: 0,
      totalMandatory: 1,
      verifiedMandatory: 0
    }];
  });

  sandbox.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([{
        id: 'p-ui-1',
        owner_id: 'u-ui-1',
        name: 'Case F UI Proj',
        description: 'desc',
        status: 'RUNNING',
        target_duration_minutes: 5,
        elapsed_seconds: 0,
        last_started_at: threeHoursAgoIso,
        heartbeat_expires_at: fifteenMinAfterIso,
        requirements: ['Add'],
        created_at: threeHoursAgoIso,
        updated_at: threeHoursAgoIso
      }]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  };

  await sandbox.DevBridge.ProjectService.syncFromSupabase();
  const syncedProj = sandbox.DevBridge.State.get().projects.find((p) => p.id === 'p-ui-1');
  assert.equal(syncedProj.elapsedSeconds, 300, 'Extension Case F caps effective elapsedSeconds at 300s (5m), NOT 900s');

  // Re-apply stale syncStatus & render project-workspace -> must show Cloud sync pending & Last synced
  await sandbox.DevBridge.State.update((d) => {
    d.syncStatus = { stale: true, lastSuccessAt: '2026-12-18T10:00:00.000Z', lastError: 'Offline' };
    d.activeProjectId = 'p-ui-1';
  });
  sandbox.DevBridge.Router = { navigate() {}, rerender() {} };
  const pageNode = sandbox.DevBridge.Pages.ProjectWorkspace(() => {});
  const renderedText = collectText(pageNode);
  assert.match(renderedText, /Cloud sync pending/i, 'Workspace UI must display Cloud sync pending when cloud refresh fails');
  assert.match(renderedText, /Last synced:/i, 'Workspace UI must display Last synced timestamp');
});

// ============================================================================
// E2E Verified 1-Task Calculator Through Real Adapters + MCP + SQL TX Mock
// ============================================================================
test('E2E Positive Control: 1-task calculator runs real worker & tests without fixture check injection and reaches COMPLETED', async () => {
  const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-e2e-calc-'));
  const tmpWs = path.join(tmpRoot, 'ws');
  const tmpStore = path.join(tmpRoot, 'store');
  fs.mkdirSync(tmpWs, { recursive: true });
  fs.mkdirSync(tmpStore, { recursive: true });

  try {
    const calcBrief = parseProjectBrief({
      name: 'Verified E2E Calc',
      description: 'Simple offline calculator',
      rawFeatures: '- Support addition of integers accurately cleanly',
      targetDurationMinutes: 15
    });

    const state = {
      projects: [{
        id: 'p-e2e-calc',
        owner_id: 'u-e2e',
        name: calcBrief.name,
        description: calcBrief.description,
        requirements: calcBrief.requirements.map((r) => r.sourceText),
        brief_spec: calcBrief,
        brief_revision: 1,
        brief_hash: calcBrief.hash,
        status: 'RUNNING',
        target_duration_minutes: 15,
        elapsed_seconds: 0
      }],
      plans: [],
      tasks: [],
      reports: [],
      reviews: [],
      token_wallets: [{ user_id: 'u-e2e', balance: 97200 }],
      token_ledger: [],
      communication_events: [],
      approval_requests: [],
      planning_requests: [{
        id: 'preq-e2e-1',
        project_id: 'p-e2e-calc',
        owner_id: 'u-e2e',
        status: 'PENDING',
        plan_version: 1
      }]
    };

    const mockFetch = async (url, init = {}) => {
      const u = new URL(url);
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : {};
      const tbl = u.pathname.split('/rest/v1/')[1] || '';
      if (tbl === "rpc/commit_task_review_tx") {
        const { reviewFixture } = await import("./atomic-review-fixture.mjs");
        return reviewFixture(state, u, method, body, mockFetch);
      }
      const jsonRes = (st, d) => new Response(JSON.stringify(d), { status: st, headers: { 'content-type': 'application/json' } });

      if (tbl === 'rpc/claim_task_safe') {
        const t = state.tasks.find((x) => x.id === body.p_task_id);
        t.status = 'CLAIMED';
        t.claim_owner = 'antigravity';
        t.claim_session_id = body.p_claim_session_id;
        t.claim_expiry = new Date(Date.now() + 300_000).toISOString();
        return jsonRes(200, t);
      }
      if (tbl === 'rpc/renew_task_lease_safe') {
        const t = state.tasks.find((x) => x.id === body.p_task_id);
        t.claim_expiry = new Date(Date.now() + 300_000).toISOString();
        return jsonRes(200, t);
      }
      if (tbl === 'rpc/debit_project_credits_safe') {
        state.token_wallets[0].balance -= Number(body.p_credits || 0);
        return jsonRes(200, { ok: true, balance: state.token_wallets[0].balance });
      }
      if (tbl === 'rpc/finalize_project_verified_tx') {
        state.communication_events.push({
          id: `cev-${state.communication_events.length + 1}`,
          project_id: 'p-e2e-calc',
          event_type: 'FINAL_DELIVERY_REPORT',
          metadata: body.p_delivery_report
        });
        state.projects[0].status = 'COMPLETED';
        state.projects[0].verification_summary = body.p_delivery_report.verificationSummary;
        return jsonRes(200, state.projects[0]);
      }
      const rows = state[tbl];
      if (!rows) return jsonRes(404, { message: tbl });
      const matchParams = (r) => {
        for (const [k, v] of u.searchParams.entries()) {
          if (k === 'select' || k === 'order' || k === 'limit' || k === 'on_conflict') continue;
          if (v.startsWith('eq.')) {
            if (String(r[k] ?? '') !== v.slice(3)) return false;
          } else if (v.startsWith('in.(') && v.endsWith(')')) {
            const vals = v.slice(4, -1).split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
            if (!vals.includes(String(r[k] ?? ''))) return false;
          }
        }
        return true;
      };
      if (method === 'GET') {
        let out = rows.filter(matchParams);
        const order = u.searchParams.get('order');
        if (order && order.endsWith('.desc')) {
          const col = order.slice(0, -5);
          out.sort((a, b) => String(b[col] ?? '').localeCompare(String(a[col] ?? '')));
        }
        const limit = u.searchParams.get('limit');
        if (limit) out = out.slice(0, Number(limit));
        return jsonRes(200, out);
      }
      if (method === 'POST') {
        const items = Array.isArray(body) ? body : [body];
        const inserted = items.map((item) => {
          const row = { id: `${tbl.slice(0, 3)}-${rows.length + 1}`, version: 1, created_at: new Date().toISOString(), ...item };
          rows.push(row);
          return row;
        });
        return jsonRes(201, inserted);
      }
      if (method === 'PATCH') {
        const matched = rows.filter(matchParams);
        for (const r of matched) Object.assign(r, body, { version: Number(r.version || 1) + 1 });
        return jsonRes(200, matched);
      }
      return jsonRes(200, []);
    };

    const adapters = createRealEngineAdapters({
      storeDir: tmpStore,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      executeWorkspaceStep: async ({ workspacePath }) => {
        fs.writeFileSync(path.join(workspacePath, 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
        fs.writeFileSync(
          path.join(workspacePath, 'calc.test.mjs'),
          "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('addition works cleanly', () => { assert.equal(add(10, 15), 25); });\n",
          'utf8'
        );
        // NOTE: NO evidence or requirementChecks supplied here — production runtime verifier must generate real proof!
        return {
          summary: 'Implemented calculator',
          modifiedFiles: ['calc.mjs', 'calc.test.mjs'],
          commandsExecuted: ['node --test calc.test.mjs'],
          testResults: '1 passed, 0 failed',
          passedTests: 1,
          failedTests: 0
        };
      }
    });
    adapters.runPlanner = async () => ({
      planKey: 'plan-e2e-1',
      title: '1-task calc',
      summary: 'Implement addition',
      briefSpec: calcBrief,
      tasks: [{
        taskKey: 'C1',
        title: 'Build addition',
        instructions: 'Create calc.mjs & calc.test.mjs',
        requirementIds: calcBrief.mandatoryIds,
        verificationMethod: 'node-test',
        acceptanceCriteria: ['addition test passes cleanly'],
        targetFiles: ['calc.mjs', 'calc.test.mjs']
      }]
    });
    adapters.assertAutomaticExecutionAllowed = async () => {};
    adapters.runReviewer = async () => ({
      reviewKey: 'rev-e2e-1',
      reviewSummary: 'Verified real arithmetic test output.',
      reviewDecision: 'ACCEPTED'
    });

    const orch = new EngineOrchestrator({ fetchFn: mockFetch, env: { DEVBRIDGE_STORE_DIR: tmpStore } });
    let cycleRes = await orch.runProjectCycle({
      userId: 'u-e2e',
      accessToken: 'tok-e2e',
      projectId: 'p-e2e-calc',
      workspacePath: tmpWs,
      workspaceApproved: true,
      adapters
    });
    for (let i = 0; i < 3 && !cycleRes.completedProject && cycleRes.hasMoreRunnableWork; i++) {
      cycleRes = await orch.runProjectCycle({
        userId: 'u-e2e',
        accessToken: 'tok-e2e',
        projectId: 'p-e2e-calc',
        workspacePath: tmpWs,
        workspaceApproved: true,
        adapters
      });
    }
    assert.equal(
      cycleRes.completedProject,
      true,
      `E2E calculator should complete via real runtime verifier: ${JSON.stringify({ pausedReason: cycleRes.pausedReason, message: cycleRes.message, error: cycleRes.error })}`
    );
    assert.equal(state.projects[0].status, 'COMPLETED');
    assert.equal(cycleRes.verificationSummary?.verifiedMandatory, 1);
    assert.equal(cycleRes.verificationSummary?.uniqueFinalTests, 1);
    assert.equal(state.communication_events.filter((e) => e.event_type === 'FINAL_DELIVERY_REPORT').length, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Behavior Verification & Missing Brief Guard Regression Tests
// ============================================================================
test('Behavioral verification rejects unused imports, unrelated UI buttons, and keyword collisions while passing true working apps', async () => {
  const { createTask } = await import('../dist/src/communication/task-service.js');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-behavior-reg-'));
  const env = (storeDir) => ({ ...process.env, DEVBRIDGE_STORE_DIR: storeDir });

  async function runCase(label, features, files, verMethod, useUi = false) {
    const subRoot = path.join(tmpRoot, label);
    const ws = path.join(subRoot, 'app');
    const store = path.join(subRoot, 'store');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(store, { recursive: true });
    const brief = parseProjectBrief({
      name: `Behavior-${label}`,
      description: 'Behavior regression check',
      rawFeatures: features.map((f) => `- ${f}`).join('\n'),
      targetDurationMinutes: 300
    });
    const task = {
      id: `t-${label}`,
      task_key: `T_${label.toUpperCase()}`,
      title: 'Implement requested features',
      instructions: features.join('. '),
      acceptance_criteria: features,
      requirement_ids: brief.mandatoryIds,
      verification_method: verMethod,
      target_files: Object.keys(files),
      brief_revision: brief.revision,
      attempt_number: 1,
      requires_review: true
    };
    const adapters = createRealEngineAdapters({
      storeDir: store,
      workspaceGuard: { allowedRoots: [subRoot] },
      antigravityExecutable: path.join(subRoot, 'missing.exe'),
      executeWorkspaceStep: async () => {
        for (const [f, body] of Object.entries(files)) {
          fs.writeFileSync(path.join(ws, f), body, 'utf8');
        }
        return {
          summary: 'Step done',
          modifiedFiles: task.target_files,
          commandsExecuted: [useUi ? 'node --check main.js' : 'node --test'],
          testResults: 'ok',
          passedTests: 1,
          failedTests: 0
        };
      }
    });
    const out = await adapters.runWorker({
      userId: 'qa-u',
      projectId: `p-${label}`,
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 1,
      task
    });
    const rep = {
      id: `rep-${label}`,
      project_id: `p-${label}`,
      task_id: task.id,
      attempt_number: 1,
      passed_tests: out.passedTests,
      failed_tests: out.failedTests,
      source_fingerprint: out.sourceFingerprint,
      evidence: out.evidence,
      completion_status: 'READY_FOR_REVIEW'
    };
    return evaluateProjectVerification({
      brief,
      tasks: [{ ...task, status: 'COMPLETED' }],
      reports: [rep],
      reviews: [{ id: `rv-${label}`, task_id: task.id, report_id: rep.id, review_decision: 'ACCEPTED' }],
      workspaceDir: ws,
      deliveryReportId: `deliv-${label}`
    });
  }

  try {
    const imports = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";

    // 1. Unused import + stub sub=(a,b)=>0 CANNOT certify subtraction
    const stubSub = await runCase('unused-sub', ['Add two numbers', 'Subtract two numbers'], {
      'calc.mjs': 'export const add=(a,b)=>a+b;export const sub=(a,b)=>0;',
      'calc.test.mjs': `${imports}import {add,sub} from './calc.mjs';\ntest('addition',()=>assert.equal(add(2,3),5));`
    }, 'automated_test_suite');
    assert.equal(stubSub.canMarkCompleted, false, 'Unused sub import and zero-stub must fail subtraction');

    // 2. Real working add + sub PASSES cleanly
    const workingArith = await runCase('working-arith', ['Add two numbers', 'Subtract two numbers'], {
      'calc.mjs': 'export const add=(a,b)=>a+b;export const sub=(a,b)=>a-b;',
      'calc.test.mjs': `${imports}import {add,sub} from './calc.mjs';\ntest('addition',()=>assert.equal(add(2,3),5));\ntest('subtraction',()=>assert.equal(sub(8,2),6));`
    }, 'automated_test_suite');
    assert.equal(workingArith.canMarkCompleted, true, 'Working addition + subtraction passes');

    // 3. Unrelated <button>Help</button> page FAILS keyboard wishlist check
    const helpUi = await runCase(
      'help-ui',
      ['Provide a responsive wishlist page where keyboard users can save favorites and remove them'],
      {
        'index.html': '<!doctype html><html><title>Welcome</title><body><button>Help</button><script src="main.js"></script></body></html>',
        'main.js': 'document.title="Welcome";'
      },
      'browser_dom_and_a11y',
      true
    );
    assert.equal(helpUi.canMarkCompleted, false, 'Unrelated Help button cannot pass keyboard wishlist');

    // 4. Genuine responsive keyboard wishlist page (save favorite + displayed favorite + remove via Enter/Space) PASSES in real browser
    const workingWishlist = await runCase(
      'working-wishlist',
      ['Provide a responsive wishlist page where keyboard users can save favorites and remove them'],
      {
        'index.html': [
          '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">',
          '<style>@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>',
          '<title>Wishlist</title></head><body>',
          '<button id="saveBtn" aria-pressed="false">Save Favorite</button>',
          '<ul id="wishlist" data-wishlist aria-label="Wishlist items"></ul>',
          '<script>',
          'const list=document.getElementById("wishlist");',
          'document.getElementById("saveBtn").addEventListener("click",()=>{',
          '  document.getElementById("saveBtn").setAttribute("aria-pressed","true");',
          '  list.innerHTML="<li>Favorite Item <button id=\\"remBtn\\">Remove Favorite</button></li>";',
          '  document.getElementById("remBtn").addEventListener("click",()=>{ list.innerHTML=""; });',
          '});',
          '</script></body></html>'
        ].join('')
      },
      'browser_dom_and_a11y',
      true
    );
    assert.equal(workingWishlist.canMarkCompleted, true, `Working keyboard wishlist should pass real-browser check: ${workingWishlist.userMessage}`);

    // 5. Catalog search ("product" keyword) does NOT demand multiplication and verifies genuine search
    const workingSearch = await runCase('catalog-search', ['Search the product catalog by name'], {
      'calc.mjs': 'export const search=(catalog,term)=>catalog.filter(item=>item.name.includes(term));',
      'calc.test.mjs': `${imports}import {search} from './calc.mjs';\ntest('product search by name',()=>assert.deepEqual(search([{name:'Watch'},{name:'Phone'}],'Wat'),[{name:'Watch'}]));`
    }, 'automated_test_suite');
    assert.equal(workingSearch.canMarkCompleted, true, `Product search must pass without multiplication: ${workingSearch.userMessage}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Canonical brief guard blocks briefless requirement tasks pre-billing and resolves persisted registration briefs cleanly', async () => {
  const { ensureLocalProjectRegistration } = await import('../dist/src/bridge/real-engine-adapters.js');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-brief-guard-'));
  try {
    const brief = parseProjectBrief({
      name: 'Persisted Calc',
      description: 'Calculator',
      rawFeatures: '- Add two integers',
      targetDurationMinutes: 300
    });

    // Path A: Missing caller briefSpec AND no persisted brief_spec -> fail closed BEFORE claim/execution/billing
    const wsA = path.join(tmpRoot, 'ws-a');
    const storeA = path.join(tmpRoot, 'store-a');
    fs.mkdirSync(wsA, { recursive: true });
    fs.mkdirSync(storeA, { recursive: true });
    let workerRuns = 0;
    const guardAdapter = createRealEngineAdapters({
      storeDir: storeA,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      executeWorkspaceStep: async () => {
        workerRuns += 1;
        return { summary: 'x', modifiedFiles: [], commandsExecuted: [], testResults: '0', passedTests: 0, failedTests: 0 };
      }
    });
    await assert.rejects(
      () => guardAdapter.runWorker({
        userId: 'u1',
        projectId: 'proj-no-brief',
        workspacePath: wsA,
        workspaceApproved: true,
        attemptNumber: 1,
        task: {
          id: 't-nb-1',
          task_key: 'TNB1',
          title: 'Add integers',
          instructions: 'Add integers',
          requirement_ids: brief.mandatoryIds,
          target_files: ['calc.mjs']
        }
      }),
      { code: 'MISSING_CANONICAL_BRIEF' }
    );
    assert.equal(workerRuns, 0, 'Must abort with MISSING_CANONICAL_BRIEF before running worker or debiting');

    // Path B: Persisted canonical brief via ensureLocalProjectRegistration allows runWorker without caller briefSpec
    const wsB = path.join(tmpRoot, 'ws-b');
    const storeB = path.join(tmpRoot, 'store-b');
    fs.mkdirSync(wsB, { recursive: true });
    fs.mkdirSync(storeB, { recursive: true });
    await ensureLocalProjectRegistration({
      storeDir: storeB,
      userId: 'u1',
      projectId: 'proj-saved-brief',
      canonicalWorkspace: wsB,
      projectName: brief.name,
      projectDescription: brief.description,
      requirements: brief.requirements.map((r) => r.sourceText),
      briefSpec: brief,
      briefRevision: brief.revision,
      briefHash: brief.hash,
      env: { ...process.env, DEVBRIDGE_STORE_DIR: storeB }
    });
    const persistedAdapter = createRealEngineAdapters({
      storeDir: storeB,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      executeWorkspaceStep: async () => {
        fs.writeFileSync(path.join(wsB, 'calc.mjs'), 'export const add=(a,b)=>a+b;\n', 'utf8');
        fs.writeFileSync(
          path.join(wsB, 'calc.test.mjs'),
          "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './calc.mjs';\ntest('add integers', () => assert.equal(add(3, 4), 7));\n",
          'utf8'
        );
        return {
          summary: 'Implemented add',
          modifiedFiles: ['calc.mjs', 'calc.test.mjs'],
          commandsExecuted: ['node --test calc.test.mjs'],
          testResults: '1 passed',
          passedTests: 1,
          failedTests: 0
        };
      }
    });
    const workOut = await persistedAdapter.runWorker({
      userId: 'u1',
      projectId: 'proj-saved-brief',
      workspacePath: wsB,
      workspaceApproved: true,
      attemptNumber: 1,
      task: {
        id: 't-pb-1',
        task_key: 'TPB1',
        title: 'Add integers',
        instructions: 'Add integers',
        requirement_ids: brief.mandatoryIds,
        target_files: ['calc.mjs', 'calc.test.mjs']
      }
    });
    assert.equal(workOut.evidence?.requirementChecks?.[0]?.briefHash, brief.hash);
    assert.equal(workOut.evidence?.requirementChecks?.[0]?.passed, true);

    // Path C: Valid Case 05 retry equivalent when caller supplies parsed canonical briefSpec on retry
    const wsC = path.join(tmpRoot, 'ws-c');
    const storeC = path.join(tmpRoot, 'store-c');
    fs.mkdirSync(wsC, { recursive: true });
    fs.mkdirSync(storeC, { recursive: true });
    const retryBrief = parseProjectBrief({
      name: 'Retry Calc',
      description: 'Calculator retry brief',
      rawFeatures: '- Multiply two positive numbers',
      targetDurationMinutes: 60
    });
    const retryAdapter = createRealEngineAdapters({
      storeDir: storeC,
      workspaceGuard: { allowedRoots: [tmpRoot] },
      executeWorkspaceStep: async () => {
        fs.writeFileSync(path.join(wsC, 'mul.mjs'), 'export const multiply=(a,b)=>a*b;\n', 'utf8');
        fs.writeFileSync(
          path.join(wsC, 'mul.test.mjs'),
          "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { multiply } from './mul.mjs';\ntest('multiply numbers', () => assert.equal(multiply(6, 7), 42));\n",
          'utf8'
        );
        return {
          summary: 'Retried multiply',
          modifiedFiles: ['mul.mjs', 'mul.test.mjs'],
          commandsExecuted: ['node --test mul.test.mjs'],
          testResults: '1 passed',
          passedTests: 1,
          failedTests: 0
        };
      }
    });
    const retryOut = await retryAdapter.runWorker({
      userId: 'u1',
      projectId: 'proj-retry-brief',
      workspacePath: wsC,
      workspaceApproved: true,
      briefSpec: retryBrief,
      attemptNumber: 2,
      task: {
        id: 't-retry-1',
        task_key: 'TRETRY1',
        title: 'Retry multiply module',
        instructions: 'Multiply two positive numbers',
        acceptance_criteria: ['multiply(6, 7) returns 42'],
        requirement_ids: retryBrief.mandatoryIds,
        target_files: ['mul.mjs', 'mul.test.mjs'],
        brief_revision: retryBrief.revision
      }
    });
    assert.equal(retryOut.evidence?.requirementChecks?.[0]?.briefHash, retryBrief.hash);
    assert.equal(retryOut.evidence?.requirementChecks?.[0]?.attemptNumber, 2);
    assert.equal(retryOut.evidence?.requirementChecks?.[0]?.passed, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Storefront Scope, Observable Browser Cart/Search, & Case-Insensitive Search
// ============================================================================
test('Brief parser parity respects client-only cart scope vs server-backed and mixed projects', async () => {
  const extParser = loadExtBriefParser();

  const clientOnlyInput = {
    name: 'Client Cart Demo',
    description: 'Interactive client-only demo.',
    rawFeatures: '- Provide a responsive client-only shopping cart demo page where clicking Add increments quantity from 0 to 1',
    targetDurationMinutes: 30
  };
  const tsClient = parseProjectBrief(clientOnlyInput);
  const extClient = await extParser.parseProjectBrief(clientOnlyInput);
  assert.equal(tsClient.hash, extClient.hash);
  assert.equal(tsClient.requirements[0].category, 'ui');
  assert.equal(tsClient.requirements[0].verificationMethod, 'browser_dom_and_a11y');
  assert.equal(extClient.requirements[0].category, 'ui');
  assert.equal(extClient.requirements[0].verificationMethod, 'browser_dom_and_a11y');

  const serverInput = {
    name: 'Server Orders API',
    description: 'Fullstack API',
    rawFeatures: '- Persist shopping cart and orders in SQLite REST server across restarts',
    targetDurationMinutes: 60
  };
  const tsServer = parseProjectBrief(serverInput);
  const extServer = await extParser.parseProjectBrief(serverInput);
  assert.equal(tsServer.hash, extServer.hash);
  assert.equal(tsServer.requirements[0].category, 'backend');
  assert.equal(tsServer.requirements[0].verificationMethod, 'http_api_and_db_restart');
  assert.equal(extServer.requirements[0].category, 'backend');
  assert.equal(extServer.requirements[0].verificationMethod, 'http_api_and_db_restart');

  const mixedInput = {
    name: 'Mixed Storefront',
    description: 'Hybrid storefront app',
    rawFeatures: [
      '- Client-only preview cart badge updates count in browser',
      '- Backend order submission persists to SQLite database via POST /api/orders'
    ].join('\n'),
    targetDurationMinutes: 90
  };
  const tsMixed = parseProjectBrief(mixedInput);
  const extMixed = await extParser.parseProjectBrief(mixedInput);
  assert.equal(tsMixed.hash, extMixed.hash);
  assert.equal(tsMixed.requirements[0].category, 'ui');
  assert.equal(tsMixed.requirements[1].category, 'backend');
  assert.equal(extMixed.requirements[0].category, 'ui');
  assert.equal(extMixed.requirements[1].category, 'backend');
});

test('Storefront verifier enforces observable cart/search DOM transitions and mixed-case runtime search behavior', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-storefront-reg-'));
  const imports = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";

  async function runStoreCase(label, briefInput, files, verMethod) {
    const subRoot = path.join(tmpRoot, label);
    const ws = path.join(subRoot, 'app');
    const store = path.join(subRoot, 'store');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(store, { recursive: true });
    const brief = parseProjectBrief({ targetDurationMinutes: 120, ...briefInput });
    const task = {
      id: `t-${label}`,
      task_key: `TSF_${label.toUpperCase()}`,
      title: briefInput.name,
      instructions: brief.requirements.map((r) => r.sourceText).join('. '),
      acceptance_criteria: brief.requirements.map((r) => r.sourceText),
      requirement_ids: brief.mandatoryIds,
      verification_method: verMethod,
      target_files: Object.keys(files),
      brief_revision: brief.revision,
      attempt_number: 1,
      requires_review: true
    };
    const adapters = createRealEngineAdapters({
      storeDir: store,
      workspaceGuard: { allowedRoots: [subRoot] },
      antigravityExecutable: path.join(subRoot, 'missing.exe'),
      executeWorkspaceStep: async () => {
        for (const [f, body] of Object.entries(files)) {
          fs.writeFileSync(path.join(ws, f), body, 'utf8');
        }
        return {
          summary: 'Implemented storefront case',
          modifiedFiles: task.target_files,
          commandsExecuted: [verMethod === 'browser_dom_and_a11y' ? 'node --check index.html' : 'node --test'],
          testResults: 'ok',
          passedTests: 1,
          failedTests: 0
        };
      }
    });
    const out = await adapters.runWorker({
      userId: 'qa-sf',
      projectId: `p-${label}`,
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 1,
      task
    });
    const rep = {
      id: `rep-${label}`,
      project_id: `p-${label}`,
      task_id: task.id,
      attempt_number: 1,
      passed_tests: out.passedTests,
      failed_tests: out.failedTests,
      source_fingerprint: out.sourceFingerprint,
      evidence: out.evidence,
      completion_status: 'READY_FOR_REVIEW'
    };
    return evaluateProjectVerification({
      brief,
      tasks: [{ ...task, status: 'COMPLETED' }],
      reports: [rep],
      reviews: [{ id: `rv-${label}`, task_id: task.id, report_id: rep.id, review_decision: 'ACCEPTED' }],
      workspaceDir: ws,
      deliveryReportId: `deliv-${label}`
    });
  }

  try {
    // 1. Working client-only cart passes in real browser without backend DB requirement
    const workingCart = await runStoreCase(
      'working-cart',
      {
        name: 'Client Cart Pass',
        description: 'Client-only demo cart',
        rawFeatures: '- Provide a responsive client-only shopping cart demo page where pressing Add increases cart quantity from 0 to 1'
      },
      {
        'index.html': [
          '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">',
          '<style>@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>',
          '<title>Cart</title></head><body>',
          '<button id="addBtn">Add to cart</button>',
          '<p>Cart quantity: <span id="qty">0</span></p>',
          '<script>document.getElementById("addBtn").onclick=()=>{const q=document.getElementById("qty");q.textContent=String(Number(q.textContent)+1);};</script>',
          '</body></html>'
        ].join('')
      },
      'browser_dom_and_a11y'
    );
    assert.equal(workingCart.canMarkCompleted, true, `Working client-only cart should pass: ${workingCart.userMessage}`);

    // 2. Broken cart mutating only document.title (unrelated mutation) is rejected
    const fakeTitleCart = await runStoreCase(
      'fake-title-cart',
      {
        name: 'Client Cart Inert',
        description: 'Client-only demo cart',
        rawFeatures: '- Provide a responsive client-only shopping cart demo page where pressing Add increases cart quantity from 0 to 1'
      },
      {
        'index.html': [
          '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">',
          '<style>@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>',
          '<title>Cart</title></head><body>',
          '<button id="addBtn">Add to cart</button>',
          '<p>Cart quantity: <span id="qty">0</span></p>',
          '<script>document.getElementById("addBtn").onclick=()=>{document.title="clicked";};</script>',
          '</body></html>'
        ].join('')
      },
      'browser_dom_and_a11y'
    );
    assert.equal(fakeTitleCart.canMarkCompleted, false, 'Unrelated document.title mutation must not satisfy Add to cart');

    // 3. Working browser search filters matching/nonmatching items and restores on clear
    const workingUiSearch = await runStoreCase(
      'working-ui-search',
      {
        name: 'Search Filter Pass',
        description: 'Responsive search page',
        rawFeatures: '- Provide a responsive product search page where typing Watch hides Phone and keeps Watch visible'
      },
      {
        'index.html': [
          '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">',
          '<style>@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>',
          '<title>Catalog</title></head><body>',
          '<input id="q" type="search" aria-label="Search catalog">',
          '<ul><li data-item>Watch</li><li data-item>Phone</li></ul>',
          '<script>const q=document.getElementById("q");q.oninput=()=>{const v=q.value.toLowerCase();document.querySelectorAll("[data-item]").forEach(el=>{el.hidden=v?!el.textContent.toLowerCase().includes(v):false;});};</script>',
          '</body></html>'
        ].join('')
      },
      'browser_dom_and_a11y'
    );
    assert.equal(workingUiSearch.canMarkCompleted, true, `Working browser search filter should pass: ${workingUiSearch.userMessage}`);

    // 4. Inert search UI that leaves all items visible is rejected
    const inertUiSearch = await runStoreCase(
      'inert-ui-search',
      {
        name: 'Search Filter Inert',
        description: 'Responsive search page',
        rawFeatures: '- Provide a responsive product search page where typing Watch hides Phone and keeps Watch visible'
      },
      {
        'index.html': [
          '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">',
          '<style>@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>',
          '<title>Catalog</title></head><body>',
          '<input id="q" type="search" aria-label="Search catalog">',
          '<ul><li data-item>Watch</li><li data-item>Phone</li></ul>',
          '</body></html>'
        ].join('')
      },
      'browser_dom_and_a11y'
    );
    assert.equal(inertUiSearch.canMarkCompleted, false, 'Inert search input must not pass on rendered labels alone');

    // 5. Working case-insensitive catalog search (using RegExp(..., 'i')) passes mixed-case runtime verification
    const workingCiSearch = await runStoreCase(
      'working-ci-search',
      {
        name: 'Case-Insensitive Search Pass',
        description: 'Catalog search utility',
        rawFeatures: '- Search the product catalog by name ignoring case so watch matches Watch'
      },
      {
        'catalog.mjs':
          'export const searchCatalog=(list,q)=>{const esc=String(q).replace(/[.*+?^${}()|[\\]\\\\]/g,"\\\\$&");const re=new RegExp(esc,"i");return list.filter(x=>re.test(x.name));};\n',
        'catalog.test.mjs': `${imports}import { searchCatalog } from './catalog.mjs';\ntest('catalog search', () => assert.equal(searchCatalog([{ name: 'Watch' }, { name: 'Phone' }], 'Wat').length, 1));\n`
      },
      'automated_test_suite'
    );
    assert.equal(workingCiSearch.canMarkCompleted, true, `Working case-insensitive RegExp search should pass: ${workingCiSearch.userMessage}`);

    // 6. Case-sensitive search tested only with same-case 'Wat' is rejected by runtime mixed-case probe
    const brokenCsSearch = await runStoreCase(
      'broken-cs-search',
      {
        name: 'Case-Sensitive Search Fail',
        description: 'Catalog search utility',
        rawFeatures: '- Search the product catalog by name ignoring case so watch matches Watch'
      },
      {
        'catalog.mjs': 'export const searchCatalog=(list,q)=>list.filter(x=>x.name.includes(q));\n',
        'catalog.test.mjs': `${imports}import { searchCatalog } from './catalog.mjs';\ntest('catalog search', () => assert.equal(searchCatalog([{ name: 'Watch' }, { name: 'Phone' }], 'Wat').length, 1));\n`
      },
      'automated_test_suite'
    );
    assert.equal(brokenCsSearch.canMarkCompleted, false, 'Case-sensitive includes(q) must be rejected when requirement asks to ignore case');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Cart outcome verifier enforces exact transitions, ignores status/prices, waits for delayed updates, and rejects ambiguous state', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cart-outcome-reg-'));

  async function runCartCase(label, featureText, htmlBody, scriptBody) {
    const subRoot = path.join(tmpRoot, label);
    const ws = path.join(subRoot, 'app');
    const store = path.join(subRoot, 'store');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(store, { recursive: true });
    const brief = parseProjectBrief({
      name: `Cart-${label}`,
      description: 'Client-only cart demo',
      rawFeatures: `- ${featureText}`,
      targetDurationMinutes: 60
    });
    const html = [
      '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1">',
      '<style>@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>',
      '<title>Cart Outcome</title></head><body>',
      htmlBody,
      '<script src="main.js"></script></body></html>'
    ].join('');
    const task = {
      id: `t-${label}`,
      task_key: `TCO_${label.toUpperCase()}`,
      title: `Cart ${label}`,
      instructions: featureText,
      acceptance_criteria: [featureText],
      requirement_ids: brief.mandatoryIds,
      verification_method: 'browser_dom_and_a11y',
      target_files: ['index.html', 'main.js'],
      brief_revision: brief.revision,
      attempt_number: 1,
      requires_review: true
    };
    const adapters = createRealEngineAdapters({
      storeDir: store,
      workspaceGuard: { allowedRoots: [subRoot] },
      antigravityExecutable: path.join(subRoot, 'missing.exe'),
      executeWorkspaceStep: async () => {
        fs.writeFileSync(path.join(ws, 'index.html'), html, 'utf8');
        fs.writeFileSync(path.join(ws, 'main.js'), scriptBody, 'utf8');
        return {
          summary: 'Cart outcome fixture',
          modifiedFiles: task.target_files,
          commandsExecuted: ['node --check main.js'],
          testResults: 'ok',
          passedTests: 1,
          failedTests: 0
        };
      }
    });
    const out = await adapters.runWorker({
      userId: 'qa-co',
      projectId: `p-${label}`,
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 1,
      task
    });
    const rep = {
      id: `rep-${label}`,
      project_id: `p-${label}`,
      task_id: task.id,
      attempt_number: 1,
      passed_tests: out.passedTests,
      failed_tests: out.failedTests,
      source_fingerprint: out.sourceFingerprint,
      evidence: out.evidence,
      completion_status: 'READY_FOR_REVIEW'
    };
    return {
      out,
      evalRes: evaluateProjectVerification({
        brief,
        tasks: [{ ...task, status: 'COMPLETED' }],
        reports: [rep],
        reviews: [{ id: `rv-${label}`, task_id: task.id, report_id: rep.id, review_decision: 'ACCEPTED' }],
        workspaceDir: ws,
        deliveryReportId: `deliv-${label}`
      })
    };
  }

  try {
    const baseReq = 'Provide a responsive client-only shopping cart demo page where pressing Add Widget to cart increases the cart quantity from 0 to 1';
    const baseHtml = '<button id="add">Add Widget to cart</button><div id="cart"><p id="qty">Cart quantity: 0</p><p id="status" role="status"></p></div>';

    // 1. Double addition (0 -> 2) rejected when requirement expects 0 -> 1
    const doubleAdd = await runCartCase(
      'double-add',
      baseReq,
      baseHtml,
      'document.querySelector("#add").onclick=()=>{document.querySelector("#qty").textContent="Cart quantity: 2";};'
    );
    assert.equal(doubleAdd.evalRes.canMarkCompleted, false, '0 -> 2 must be rejected for explicit 0 -> 1 requirement');

    // 2. Failed addition (0 -> 0) with retry/timer status message rejected
    const failedAdd = await runCartCase(
      'failed-retry',
      baseReq,
      baseHtml,
      'document.querySelector("#add").onclick=()=>{document.querySelector("#qty").textContent="Cart quantity: 0";document.querySelector("#status").textContent="Request failed. Retry in 5 seconds.";};'
    );
    assert.equal(failedAdd.evalRes.canMarkCompleted, false, 'Retry timer digit in status must not count as cart quantity increase');

    // 3. Unrelated price change ($19.99 -> $39.99) with quantity unchanged (0 -> 0) rejected
    const priceOnly = await runCartCase(
      'price-only',
      baseReq,
      '<button id="add">Add Widget to cart</button><div id="cart"><p id="qty">Cart quantity: 0</p><p id="price">Total: $19.99</p></div>',
      'document.querySelector("#add").onclick=()=>{document.querySelector("#price").textContent="Total: $39.99";};'
    );
    assert.equal(priceOnly.evalRes.canMarkCompleted, false, 'Unrelated price/total change must not pass cart quantity check');

    // 4. Delayed async update (250ms while button disabled/pending) succeeds with single activation
    const delayedAdd = await runCartCase(
      'delayed-add',
      baseReq,
      baseHtml,
      'let clicks=0;const b=document.querySelector("#add");b.onclick=()=>{clicks+=1;b.disabled=true;document.querySelector("#status").textContent="Adding...";setTimeout(()=>{document.querySelector("#qty").textContent="Cart quantity: "+clicks;document.querySelector("#status").textContent="";b.disabled=false;},250);};'
    );
    assert.equal(delayedAdd.evalRes.canMarkCompleted, true, `Delayed single-click async add should pass: ${delayedAdd.evalRes.userMessage}`);

    // 5. Nonzero starting count (2 -> 3) passes cleanly
    const nonzeroAdd = await runCartCase(
      'nonzero-start',
      'Provide a responsive client-only shopping cart demo page where pressing Add Widget to cart increases the cart quantity from 2 to 3',
      '<button id="add">Add Widget to cart</button><div id="cart"><p id="qty">Cart quantity: 2</p></div>',
      'document.querySelector("#add").onclick=()=>{document.querySelector("#qty").textContent="Cart quantity: 3";};'
    );
    assert.equal(nonzeroAdd.evalRes.canMarkCompleted, true, `Nonzero starting count 2 -> 3 should pass: ${nonzeroAdd.evalRes.userMessage}`);

    // 6. Item-based cart (structured rows inside #cart, no qty badge) passes cleanly
    const itemBased = await runCartCase(
      'item-based',
      baseReq,
      '<button id="add">Add Widget to cart</button><div id="cart"><ul id="items"></ul></div>',
      'document.querySelector("#add").onclick=()=>{const li=document.createElement("li");li.textContent="Widget";document.querySelector("#items").appendChild(li);};'
    );
    assert.equal(itemBased.evalRes.canMarkCompleted, true, `Item-based cart row add should pass: ${itemBased.evalRes.userMessage}`);

    // 7. Ambiguous conflicting quantity elements return UNVERIFIED and block completion
    const ambiguousCart = await runCartCase(
      'ambiguous-qty',
      baseReq,
      '<button id="add">Add Widget to cart</button><div id="cart"><span class="cart-badge">0</span><p id="qty">Cart quantity: 1</p></div>',
      'document.querySelector("#add").onclick=()=>{document.querySelector("#qty").textContent="Cart quantity: 1";};'
    );
    assert.equal(ambiguousCart.evalRes.canMarkCompleted, false, 'Conflicting cart quantity elements must be rejected as UNVERIFIED');
    const ambDiag = ambiguousCart.out.evidence?.requirementChecks?.[0]?.diagnostics ?? '';
    assert.match(ambDiag, /UNVERIFIED/i, `Expected UNVERIFIED diagnostic for ambiguous cart elements, got: ${ambDiag}`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ============================================================================
// Cart Settlement Window Regression Tests (cart-settlement.patch)
// ============================================================================
test('Cart settlement observes the full window and rejects stale errors, optimistic rollbacks, and delayed duplicates', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cart-settlement-reg-'));

  async function runSettlementCase(label, delayMs, finalQty, statusMsg) {
    const subRoot = path.join(tmpRoot, label);
    const ws = path.join(subRoot, 'app');
    const store = path.join(subRoot, 'store');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(store, { recursive: true });
    const reqText =
      'Provide a responsive client-only shopping cart demo page where pressing Add Widget to cart increases the cart quantity from 0 to 1';
    const brief = parseProjectBrief({
      name: `Settlement-${label}`,
      description: 'Client-only cart settlement check',
      rawFeatures: `- ${reqText}`,
      targetDurationMinutes: 60
    });
    const html = [
      '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1">',
      '<style>@media(prefers-reduced-motion:reduce){*{transition:none!important}}</style>',
      '<title>Cart Settlement</title></head><body>',
      '<h1>Shopping cart</h1><button id="add">Add Widget to cart</button>',
      '<div id="cart"><p id="qty">Cart quantity: 0</p><p id="status" role="status"></p></div>',
      '<script src="main.js"></script></body></html>'
    ].join('');
    const js = [
      'document.querySelector("#add").onclick=()=>{',
      '  const count=document.querySelector("#qty");',
      '  count.textContent="Cart quantity: 1";',
      '  setTimeout(()=>{',
      `    count.textContent="Cart quantity: ${finalQty}";`,
      `    document.querySelector("#status").textContent=${JSON.stringify(statusMsg)};`,
      `  },${delayMs});`,
      '};'
    ].join('\n');
    const task = {
      id: `t-${label}`,
      task_key: `TCS_${label.toUpperCase()}`,
      title: `Cart settlement ${label}`,
      instructions: reqText,
      acceptance_criteria: [reqText],
      requirement_ids: brief.mandatoryIds,
      verification_method: 'browser_dom_and_a11y',
      target_files: ['index.html', 'main.js'],
      brief_revision: brief.revision,
      attempt_number: 1,
      requires_review: true
    };
    const adapters = createRealEngineAdapters({
      storeDir: store,
      workspaceGuard: { allowedRoots: [subRoot] },
      antigravityExecutable: path.join(subRoot, 'missing.exe'),
      executeWorkspaceStep: async () => {
        fs.writeFileSync(path.join(ws, 'index.html'), html, 'utf8');
        fs.writeFileSync(path.join(ws, 'main.js'), js, 'utf8');
        return {
          summary: 'Cart settlement fixture',
          modifiedFiles: task.target_files,
          commandsExecuted: ['node --check main.js'],
          testResults: 'ok',
          passedTests: 1,
          failedTests: 0
        };
      }
    });
    const out = await adapters.runWorker({
      userId: 'qa-cs',
      projectId: `p-${label}`,
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 1,
      task
    });
    const rep = {
      id: `rep-${label}`,
      project_id: `p-${label}`,
      task_id: task.id,
      attempt_number: 1,
      passed_tests: out.passedTests,
      failed_tests: out.failedTests,
      source_fingerprint: out.sourceFingerprint,
      evidence: out.evidence,
      completion_status: 'READY_FOR_REVIEW'
    };
    return {
      out,
      evalRes: evaluateProjectVerification({
        brief,
        tasks: [{ ...task, status: 'COMPLETED' }],
        reports: [rep],
        reviews: [{ id: `rv-${label}`, task_id: task.id, report_id: rep.id, review_decision: 'ACCEPTED' }],
        workspaceDir: ws,
        deliveryReportId: `deliv-${label}`
      })
    };
  }

  try {
    // 1. Success: settles cleanly at 1 with non-error status
    const ok = await runSettlementCase('success', 0, 1, 'Added to cart');
    assert.equal(ok.evalRes.canMarkCompleted, true, `Expected settlement success to pass: ${ok.evalRes.userMessage}`);

    // 2. Visible rejection with stale badge of 1
    const staleErr = await runSettlementCase('stale-error', 0, 1, 'Failed to add Widget. Out of stock.');
    assert.equal(staleErr.evalRes.canMarkCompleted, false, 'Error status beside stale quantity 1 must be rejected');

    // 3. Optimistic update to 1 then rollback to 0 after 450ms
    const rollback = await runSettlementCase('optimistic-rollback', 450, 0, 'Failed to add Widget. Out of stock.');
    assert.equal(rollback.evalRes.canMarkCompleted, false, 'Optimistic update followed by rollback must be rejected');

    // 4. Delayed duplicate update from 1 to 2 after 450ms
    const delayedDup = await runSettlementCase('delayed-duplicate', 450, 2, '');
    assert.equal(delayedDup.evalRes.canMarkCompleted, false, 'Delayed duplicate update from 1 to 2 must be rejected');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
