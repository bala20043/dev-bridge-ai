import test from 'node:test';
import assert from 'node:assert/strict';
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

    const orch = new EngineOrchestrator({ fetchFn: mockFetch, env: { DEVBRIDGE_STORE_DIR: tmpStore } });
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
