import { reviewFixture } from './atomic-review-fixture.mjs';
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
  validatePlanAgainstBrief,
  summarizeDeduplicatedTests,
  verifyRealBackendService,
  verifyInRealBrowser,
  computeWorkspaceSourceFingerprint,
  evaluateProjectVerification,
  analyzeLegacyProjectRequirements
} = await import('../dist/src/verification/index.js');

const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
const {
  ensureLocalProjectRegistration,
  runDeterministicWorkspaceVerification
} = await import('../dist/src/bridge/real-engine-adapters.js');

function loadExtensionBriefParser() {
  const code = fs.readFileSync(
    path.join(REPO_ROOT, 'extension', 'js', 'services', 'brief-parser.js'),
    'utf8'
  );
  const context = { window: {} };
  context.globalThis = context.window;
  vm.runInNewContext(code, context, { filename: 'brief-parser.js' });
  return context.window.DevBridge.BriefParser;
}

function createStatefulSupabaseMock(initialProject, initialWalletBalance = 97200) {
  const state = {
    projects: [{ ...initialProject }],
    planning_requests: [{ id: 'preq-1', project_id: initialProject.id, owner_id: initialProject.owner_id, status: 'PENDING', goal_summary: initialProject.description }],
    plans: [],
    tasks: [],
    reports: [],
    reviews: [],
    token_ledger: [],
    communication_events: [],
    token_wallets: [{ user_id: initialProject.owner_id, balance: initialWalletBalance }],
    wallet: { balance: initialWalletBalance }
  };

  function sqlGateCheckCompleted(projRow) {
    const v = Number(projRow.brief_spec?.version ?? 1);
    if (v < 2) return null;
    if (projRow.brief_spec?.sourceComplete !== true) return 'BRIEF_SOURCE_INCOMPLETE';
    const vs = projRow.verification_summary || {};
    if (Number(vs.totalMandatory ?? 0) <= 0 || Number(vs.verifiedMandatory ?? 0) !== Number(vs.totalMandatory ?? 0)) {
      return `MANDATORY_REQUIREMENTS_UNVERIFIED (${vs.verifiedMandatory ?? 0}/${vs.totalMandatory ?? 0})`;
    }
    if (
      Number(vs.partialCount ?? 0) > 0 ||
      Number(vs.missingCount ?? 0) > 0 ||
      Number(vs.failedCount ?? 0) > 0 ||
      Number(vs.blockedCount ?? 0) > 0 ||
      Number(vs.unverifiedCount ?? 0) > 0
    ) {
      return 'UNRESOLVED_REQUIREMENT_GAPS';
    }
    if (vs.releaseStatus !== 'VERIFIED_COMPLETE' || !vs.deliveryReportId) {
      return 'RELEASE_STATUS_NOT_VERIFIED';
    }
    if (state.tasks.length === 0 || state.tasks.some((t) => t.status !== 'COMPLETED')) {
      return 'TASKS_NOT_COMPLETED';
    }
    return null;
  }

  function filterRows(rows, query) {
    let out = [...rows];
    for (const [k, rawVal] of query.entries()) {
      if (k === 'order' || k === 'limit' || k === 'select' || k === 'on_conflict') continue;
      if (rawVal.startsWith('eq.')) {
        const expected = rawVal.slice(3);
        out = out.filter((r) => String(r[k] ?? '') === expected);
      } else if (rawVal.startsWith('in.(')) {
        const vals = rawVal.slice(4, -1).split(',');
        out = out.filter((r) => vals.includes(String(r[k] ?? '')));
      }
    }
    const order = query.get('order');
    if (order && order.endsWith('.desc')) {
      const col = order.slice(0, -5);
      out.sort((a, b) => String(b[col] ?? '').localeCompare(String(a[col] ?? '')));
    } else if (order && order.endsWith('.asc')) {
      const col = order.slice(0, -4);
      out.sort((a, b) => String(a[col] ?? '').localeCompare(String(b[col] ?? '')));
    }
    const limit = query.get('limit');
    if (limit) out = out.slice(0, Number(limit));
    return out;
  }

  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const table = u.pathname.split('/rest/v1/')[1] || '';
    const body = init.body ? JSON.parse(String(init.body)) : {};

    const jsonRes = (status, data) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'content-type': 'application/json' }
      });

    if (table === 'rpc/commit_task_review_tx') return reviewFixture(state,u,method,body,fetchFn);
    if (table === 'rpc/claim_task_safe') {
      const task = state.tasks.find((t) => t.id === body.p_task_id);
      if (!task) return jsonRes(404, { message: 'TASK_NOT_FOUND' });
      task.status = 'CLAIMED';
      task.claim_owner = 'antigravity';
      task.claim_session_id = body.p_claim_session_id;
      task.claim_expiry = new Date(Date.now() + Number(body.p_lease_seconds || 300) * 1000).toISOString();
      task.version = Number(task.version || 1) + 1;
      return jsonRes(200, task);
    }

    if (table === 'rpc/renew_task_lease_safe') {
      const task = state.tasks.find((t) => t.id === body.p_task_id);
      if (!task) return jsonRes(404, { message: 'TASK_NOT_FOUND' });
      task.claim_expiry = new Date(Date.now() + Number(body.p_lease_seconds || 300) * 1000).toISOString();
      task.version = Number(task.version || 1) + 1;
      return jsonRes(200, task);
    }

    if (table === 'rpc/finalize_project_verified_tx') {
      const proj = state.projects.find((p) => p.id === body.p_project_id);
      if (!proj) return jsonRes(404, { message: 'PROJECT_NOT_FOUND' });
      const gateErr = sqlGateCheckCompleted({
        ...proj,
        status: 'COMPLETED',
        verification_summary: body.p_delivery_report?.verificationSummary ?? proj.verification_summary
      });
      if (gateErr) {
        return jsonRes(400, { message: `VERIFICATION_INCOMPLETE_FOR_COMPLETION: ${gateErr}` });
      }
      const deliveryReport = body.p_delivery_report ?? {};
      state.communication_events.push({
        id: `cev-${state.communication_events.length + 1}`,
        project_id: proj.id,
        owner_id: proj.owner_id,
        task_id: null,
        event_type: 'FINAL_DELIVERY_REPORT',
        actor_role: 'system',
        summary: `Verified completion for ${proj.name}`,
        metadata: deliveryReport,
        created_at: new Date().toISOString()
      });
      proj.status = 'COMPLETED';
      if (deliveryReport.verificationSummary) {
        proj.verification_summary = deliveryReport.verificationSummary;
      }
      proj.version = Number(proj.version || 1) + 1;
      return jsonRes(200, proj);
    }

    if (table === 'rpc/debit_project_credits_safe') {
      const dup = state.token_ledger.find((l) => l.idempotency_key === body.p_idempotency_key);
      if (dup) {
        return jsonRes(200, { ok: true, idempotent: true, balance: state.wallet.balance });
      }
      const amt = Math.max(0, Number(body.p_credits || 0));
      state.wallet.balance -= amt;
      state.token_wallets[0].balance = state.wallet.balance;
      state.token_ledger.push({
        id: `led-${state.token_ledger.length + 1}`,
        project_id: body.p_project_id,
        user_id: state.projects[0].owner_id,
        idempotency_key: body.p_idempotency_key,
        delta_tokens: -amt
      });
      return jsonRes(200, { ok: true, balance: state.wallet.balance });
    }

    const rows = state[table];
    if (!rows) return jsonRes(404, { message: `Unknown table ${table}` });

    if (method === 'GET') {
      return jsonRes(200, filterRows(rows, u.searchParams));
    }

    if (method === 'POST') {
      const conflictCol = u.searchParams.get('on_conflict');
      if (conflictCol && body.idempotency_key) {
        const existing = rows.find((r) => r.idempotency_key === body.idempotency_key);
        if (existing) return jsonRes(200, [existing]);
      }
      const row = {
        id: `${table.slice(0, 3)}-${rows.length + 1}`,
        version: 1,
        created_at: new Date().toISOString(),
        submitted_at: new Date().toISOString(),
        ...body
      };
      rows.push(row);
      return jsonRes(201, [row]);
    }

    if (method === 'PATCH') {
      const targets = filterRows(rows, u.searchParams);
      for (const row of targets) {
        if (table === 'projects' && body.status === 'COMPLETED' && row.status !== 'COMPLETED') {
          const candidate = { ...row, ...body };
          const gateErr = sqlGateCheckCompleted(candidate);
          if (gateErr) {
            return jsonRes(400, { message: `VERIFICATION_INCOMPLETE_FOR_COMPLETION: ${gateErr}` });
          }
        }
        Object.assign(row, body, { version: Number(row.version || 1) + 1 });
      }
      return jsonRes(200, targets);
    }

    return jsonRes(405, { message: 'Method not allowed' });
  };

  return { state, fetchFn };
}

function buildNovaXSyntheticBrief() {
  const longFeatures = [
    'Module 1 - Homepage & Navigation:',
    '- Responsive hero showcase, featured categories grid, and sticky search header.',
    'Module 2 - Authentication & Roles:',
    '- Synthetic user registration, login/logout, session persistence, and admin role guards.',
    'Module 3 - Catalog (50+ products, 6+ categories):',
    '- Seed at least 52 electronics products across 6 categories with price, stock count, and specs.',
    'Module 4 - Product Detail & Comparison:',
    '- Product specification view plus side-by-side comparison tray for up to 3 items.',
    'Module 5 - Cart & Wishlist:',
    '- Add, remove and update quantities without losing persisted state or wishlist saves.',
    'Module 6 - Simulated Checkout & Orders:',
    '- Server-calculated order totals, atomic SQLite stock decrement, duplicate order idempotency, and demo confirmation.',
    'Module 7 - Local Assistant:',
    '- Rule-based local shopping assistant operating cleanly without external API keys.',
    'Module 8 - Admin Dashboard:',
    '- Role-restricted admin stock management and order overview endpoint.',
    'Module 9 - Animation & Accessibility:',
    '- Keyboard navigation, semantic ARIA controls, mobile viewport support, and prefers-reduced-motion compliance.',
    'Module 10 - REST Backend & SQLite Database:',
    '- Serve real REST JSON APIs and SQLite persistence across server restarts with local fallback disabled.',
    'Module 11 - Quality Tests:',
    '- Automated unit, integration, concurrency, and browser tests covering checkout and UI flows.',
    'Module 12 - Final Delivery:',
    '- Generate verified delivery summary, startup instructions, and final ZIP manifest.',
    'Optional Integration:',
    '- Optional: Export order webhook payload if an external CRM endpoint is configured by the user.'
  ].join('\n');

  const instructions = [
    'Constraints:',
    '- Safety Constraint: Never request real card credentials, CVV, or claim live payment charges.',
    '- Must work offline on Windows local host without third-party SaaS keys.'
  ].join('\n');

  return {
    name: 'SynthElectro Store',
    description: 'Build a full-stack Windows-local electronics e-commerce storefront with REST APIs, SQLite persistence, role-based admin controls, accessible animated UI, and verified automated tests across all 12 modules.',
    rawFeatures: longFeatures,
    instructions,
    projectTypes: ['Full-Stack Web App', 'REST API + SQLite'],
    languages: 'HTML, CSS, JavaScript, Node.js, SQLite',
    targetDurationMinutes: 180
  };
}

// ============================================================================
// TEST 1: Full Brief Preservation, Commas Intact, Optional/Constraint Split & Chunk Manifest
// ============================================================================
{
  const extParser = loadExtensionBriefParser();
  const input = buildNovaXSyntheticBrief();
  assert.ok(input.rawFeatures.length > 1000, 'Synthetic 12-module brief should exceed legacy 500-char summary');

  const tsBrief = parseProjectBrief(input);
  const extBrief = await extParser.parseProjectBrief(input);

  assert.equal(tsBrief.requirements.length, 15, 'Should parse all 12 modules + 1 optional + 2 constraints cleanly');
  assert.equal(extBrief.requirements.length, tsBrief.requirements.length, 'Extension and Phase 2 parsers must agree on requirement counts');

  const commaReq = tsBrief.requirements.find((r) => r.sourceText.includes('Add, remove and update quantities'));
  assert.ok(commaReq, 'Commas inside requirement bullets must NOT be split apart');
  assert.equal(commaReq.mandatory, true);

  const optionalReq = tsBrief.requirements.find((r) => /CRM endpoint/i.test(r.sourceText));
  assert.ok(optionalReq, 'Optional external integration preserved');
  assert.equal(optionalReq.optional, true);
  assert.equal(optionalReq.mandatory, false);

  const safetyConstraint = tsBrief.requirements.find((r) => /Never request real card credentials/i.test(r.sourceText));
  assert.ok(safetyConstraint, 'Last safety constraint preserved through pipeline');
  assert.equal(safetyConstraint.mandatory, true);
  assert.equal(safetyConstraint.isConstraint, true);

  const manifest = buildBoundedBriefChunks(tsBrief, 650);
  assert.ok(manifest.chunks.length >= 2, 'Long prompt chunks by bounded section boundaries');
  const allCovered = manifest.chunks.flatMap((c) => c.requirementIds);
  const fullCheck = verifyManifestCompleteness(tsBrief, allCovered);
  assert.equal(fullCheck.complete, true);
  assert.equal(fullCheck.missingMandatoryIds.length, 0);

  // Omitted last requirement must fail manifest verification
  const truncatedCovered = allCovered.slice(0, allCovered.length - 1);
  const incompleteCheck = verifyManifestCompleteness(tsBrief, truncatedCovered);
  assert.equal(incompleteCheck.complete, false);
  assert.ok(incompleteCheck.missingMandatoryIds.length >= 1, 'Omitted constraint/module detected cleanly');

  console.log('PASS TEST 1: Full brief, comma preservation, optional/constraint separation & bounded manifest verified.');
}

// ============================================================================
// TEST 2: Invalid Plan Gate Blocks Empty Criteria, Missing Req, Cycles & Catch-Alls
// ============================================================================
{
  const input = buildNovaXSyntheticBrief();
  const brief = parseProjectBrief(input);

  const invalidPlan = [
    {
      taskKey: 'T1',
      title: 'Storefront',
      instructions: 'Build frontend',
      acceptanceCriteria: [], // invalid empty criteria
      requirementIds: [brief.mandatoryIds[0]],
      verificationMethod: 'browser_dom_and_a11y',
      targetFiles: ['public/index.html'],
      dependsOn: ['T2']
    },
    {
      taskKey: 'T2',
      title: 'Backend',
      instructions: 'Build backend',
      acceptanceCriteria: ['Works'], // invalid generic catch-all
      requirementIds: ['REQ-999'], // unknown ID
      verificationMethod: 'http_api_and_db_restart',
      targetFiles: ['server.js'],
      dependsOn: ['T1'] // cycle T1 <-> T2
    }
  ];
  const valRes = validatePlanAgainstBrief(brief, invalidPlan);
  assert.equal(valRes.valid, false);
  assert.ok(valRes.errors.some((e) => /empty acceptance criteria/i.test(e)));
  assert.ok(valRes.errors.some((e) => /generic catch-all/i.test(e)));
  assert.ok(valRes.errors.some((e) => /unknown requirement ID/i.test(e)));
  assert.ok(valRes.errors.some((e) => /Dependency cycle detected/i.test(e)));
  assert.ok(valRes.missingMandatoryIds.length >= 10, 'Detects missing mandatory requirement IDs');

  // Verify orchestrator refuses executing workers or charging when plan validation fails
  const tmpStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-invalidplan-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-ws-'));
  const mockDb = createStatefulSupabaseMock({
    id: 'proj-invalid-plan',
    owner_id: 'user-1',
    name: brief.name,
    description: brief.description,
    requirements: brief.requirements.map((r) => r.sourceText),
    brief_spec: brief,
    brief_revision: 1,
    status: 'RUNNING',
    target_duration_minutes: 180,
    elapsed_seconds: 0
  });
  let workerCalls = 0;
  const orch = new EngineOrchestrator({ fetchFn: mockDb.fetchFn, env: { DEVBRIDGE_STORE_DIR: tmpStore } });
  const cycleRes = await orch.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-test',
    projectId: 'proj-invalid-plan',
    workspacePath: tmpWs,
    workspaceApproved: true,
    adapters: {
      runPlanner: async () => ({
        planKey: 'plan-bad',
        title: 'Bad Plan',
        summary: 'Incomplete',
        briefSpec: brief,
        tasks: invalidPlan
      }),
      runWorker: async () => {
        workerCalls += 1;
        throw new Error('Worker should never run on invalid plan');
      },
      runReviewer: async () => {
        throw new Error('Reviewer should never run');
      }
    }
  });
  assert.equal(cycleRes.ok, false);
  assert.equal(cycleRes.pausedReason, 'INVALID_PLAN');
  assert.equal(workerCalls, 0, 'No worker calls on invalid plan');
  assert.equal(mockDb.state.wallet.balance, 97200, 'No credit debits on invalid plan');

  fs.rmSync(tmpStore, { recursive: true, force: true });
  fs.rmSync(tmpWs, { recursive: true, force: true });
  console.log('PASS TEST 2: Invalid plan gate blocks empty criteria, cycles, unknown/missing IDs with 0 worker calls & 0 debits.');
}

// ============================================================================
// TEST 3: Broken 2-Task SPA/404 Fixture Refused COMPLETED; Real SQLite+HTTP+Browser Fixture Passes
// ============================================================================
{
  const input = buildNovaXSyntheticBrief();
  const brief = parseProjectBrief(input);

  // 3A. Broken fixture reproducing NOVA X failure (SPA HTML on /api/products & /api/cart, 404 on POST /api/orders, stock unchanged at 28)
  const brokenWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-broken-ws-'));
  const brokenStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-broken-store-'));
  fs.writeFileSync(
    path.join(brokenWs, 'index.html'),
    '<!doctype html><html><title>SynthElectro</title><body><div id="toast">Order Confirmed</div><span id="stock">28</span></body></html>',
    'utf8'
  );
  fs.writeFileSync(
    path.join(brokenWs, 'broken-server.mjs'),
    `import http from 'node:http';
     import fs from 'node:fs';
     const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
     const srv = http.createServer((req, res) => {
       if (req.method === 'POST' && req.url?.startsWith('/api/orders')) {
         res.writeHead(404, { 'content-type': 'application/json' });
         return res.end(JSON.stringify({ error: 'Not found' }));
       }
       // Buggy SPA fallback returning HTML for GET /api/*
       res.writeHead(200, { 'content-type': 'text/html' });
       res.end(html);
     });
     srv.listen(Number(process.env.PORT || 0), '127.0.0.1');
    `,
    'utf8'
  );
  fs.writeFileSync(
    path.join(brokenWs, 'storefront.test.mjs'),
    `import test from 'node:test'; import assert from 'node:assert/strict';
     for (let i = 1; i <= 7; i++) { test('ui smoke ' + i, () => { assert.equal(1, 1); }); }
    `,
    'utf8'
  );

  // Confirm broken backend fails independent verification
  const brokenBackendRes = await verifyRealBackendService({
    workspaceDir: brokenWs,
    serverCommand: process.execPath,
    serverArgs: ['broken-server.mjs']
  });
  assert.equal(brokenBackendRes.passed, false);
  assert.ok(brokenBackendRes.failedChecks.some((c) => c.startsWith('api_products_json:')));
  assert.ok(brokenBackendRes.failedChecks.some((c) => c.startsWith('order_server_total_and_idempotency:')));

  // Confirm verification-only skip refuses to skip Task 2 (missing server/order route files)
  const verSkipAttempt = runDeterministicWorkspaceVerification(
    brokenWs,
    ['index.html', 'storefront.test.mjs'],
    10_000,
    {
      targetFiles: ['api/orders.mjs'],
      verificationMethod: 'http_api_and_db_restart',
      acceptanceCriteria: ['POST /api/orders writes SQLite order and decrements stock']
    }
  );
  assert.equal(verSkipAttempt.verified, false, 'Old storefront tests cannot skip missing backend target task');

  // Test unique vs historical test deduplication (7 unique cases run across 2 reports -> 5 + 7 = 12 historical)
  const shared7Cases = Array.from({ length: 7 }, (_, i) => ({
    file: 'storefront.test.mjs',
    suite: 'storefront',
    test: `ui smoke ${i + 1}`,
    status: 'PASS',
    executionMode: 'node-test'
  }));
  const dedup = summarizeDeduplicatedTests(
    [
      { runId: 'r1', taskId: 'T1', attemptNumber: 1, passedCount: 5, failedCount: 0, skippedCount: 0, testCases: shared7Cases.slice(0, 5) },
      { runId: 'r2', taskId: 'T2', attemptNumber: 1, passedCount: 7, failedCount: 0, skippedCount: 0, testCases: shared7Cases }
    ]
  );
  assert.equal(dedup.uniqueFinalTests, 7);
  assert.equal(dedup.historicalTestPasses, 12);
  assert.equal(dedup.historicalRunCount, 2);

  // Run orchestrator with invalid 2-task completion attempt -> MUST refuse COMPLETED!
  const brokenDb = createStatefulSupabaseMock({
    id: 'proj-novax-broken',
    owner_id: 'user-1',
    name: brief.name,
    description: brief.description,
    requirements: brief.requirements.map((r) => r.sourceText),
    brief_spec: brief,
    brief_revision: 1,
    status: 'RUNNING',
    target_duration_minutes: 180,
    elapsed_seconds: 0
  });
  brokenDb.state.planning_requests = [];
  const brokenUiReqs = brief.requirements.filter((r) => r.mandatory && r.category !== 'backend').map((r) => r.id);
  const brokenBackendReqs = brief.requirements.filter((r) => r.mandatory && r.category === 'backend').map((r) => r.id);
  brokenDb.state.tasks = [
    {
      id: 'task-1',
      task_key: 'T1',
      project_id: 'proj-novax-broken',
      owner_id: 'user-1',
      title: 'Storefront UI',
      instructions: 'Build storefront',
      requirement_ids: brokenUiReqs.slice(0, 3),
      verification_method: 'browser_dom_and_a11y',
      acceptance_criteria: ['Homepage renders catalog grid'],
      status: 'COMPLETED',
      requires_review: true,
      attempt_number: 1
    },
    {
      id: 'task-2',
      task_key: 'T2',
      project_id: 'proj-novax-broken',
      owner_id: 'user-1',
      title: 'Client adapter claims API',
      instructions: 'Claim backend',
      requirement_ids: brokenBackendReqs.slice(0, 2), // REST + Orders mapped
      verification_method: 'http_api_and_db_restart',
      acceptance_criteria: ['Order API returns 200 and saves SQLite'],
      status: 'COMPLETED',
      requires_review: true,
      attempt_number: 1
    }
  ];
  const brokenFp = computeWorkspaceSourceFingerprint(brokenWs);
  brokenDb.state.reports = [
    {
      id: 'rep-1',
      project_id: 'proj-novax-broken',
      owner_id: 'user-1',
      task_id: 'task-1',
      attempt_number: 1,
      passed_tests: 5,
      failed_tests: 0,
      source_fingerprint: brokenFp,
      evidence: {
        briefRevision: 1,
        briefHash: brief.hash,
        testCases: shared7Cases.slice(0, 5),
        requirementChecks: brokenUiReqs.slice(0, 3).map((rid) => ({
          requirementId: rid,
          taskId: 'task-1',
          attemptNumber: 1,
          briefRevision: 1,
          briefHash: brief.hash,
          sourceFingerprint: brokenFp,
          executionMode: 'real-browser',
          command: 'verifyInRealBrowser',
          exitCode: 0,
          passed: true,
          timestamp: new Date().toISOString()
        }))
      }
    },
    {
      id: 'rep-2',
      project_id: 'proj-novax-broken',
      owner_id: 'user-1',
      task_id: 'task-2',
      attempt_number: 1,
      passed_tests: 7,
      failed_tests: 0,
      source_fingerprint: brokenFp,
      evidence: {
        briefRevision: 1,
        briefHash: brief.hash,
        testCases: shared7Cases,
        requirementChecks: brokenBackendReqs.slice(0, 2).map((rid) => ({
          requirementId: rid,
          taskId: 'task-2',
          attemptNumber: 1,
          briefRevision: 1,
          briefHash: brief.hash,
          sourceFingerprint: brokenFp,
          executionMode: 'mock',
          command: 'node --test mock.test.mjs',
          exitCode: 0,
          passed: true,
          timestamp: new Date().toISOString()
        }))
      }
    }
  ];
  brokenDb.state.reviews = [
    { id: 'rev-1', project_id: 'proj-novax-broken', owner_id: 'user-1', task_id: 'task-1', report_id: 'rep-1', review_decision: 'ACCEPTED' },
    { id: 'rev-2', project_id: 'proj-novax-broken', owner_id: 'user-1', task_id: 'task-2', report_id: 'rep-2', review_decision: 'ACCEPTED' }
  ];

  const brokenOrch = new EngineOrchestrator({ fetchFn: brokenDb.fetchFn, env: { DEVBRIDGE_STORE_DIR: brokenStore } });
  const brokenCycle = await brokenOrch.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-test',
    projectId: 'proj-novax-broken',
    workspacePath: brokenWs,
    workspaceApproved: true,
    adapters: {
      runPlanner: async () => { throw new Error('unexpected planner'); },
      runWorker: async () => { throw new Error('unexpected worker'); },
      runReviewer: async () => { throw new Error('unexpected reviewer'); }
    }
  });
  assert.equal(brokenCycle.completedProject, false, 'Invalid 2-task mock build MUST NOT reach COMPLETED');
  assert.equal(brokenCycle.pausedReason, 'VERIFICATION_INCOMPLETE');
  assert.ok(brokenCycle.verificationSummary);
  assert.equal(brokenCycle.verificationSummary.uniqueFinalTests, 7);
  assert.equal(brokenCycle.verificationSummary.historicalTestPasses, 12);
  assert.ok(brokenCycle.verificationSummary.verifiedMandatoryPercent < 100);
  assert.match(brokenCycle.verificationSummary.userMessage, /storefront works.*order saving/i);
  assert.equal(brokenDb.state.projects[0].status, 'PAUSED', 'Project clock stopped safely instead of falsely COMPLETED');
  assert.equal(brokenDb.state.communication_events.some((e) => e.event_type === 'FINAL_DELIVERY_REPORT'), false);

  // Also test DB gate directly if someone tries a shortcut PATCH status: 'COMPLETED'
  const directBypass = await brokenDb.fetchFn('http://localhost/rest/v1/projects?id=eq.proj-novax-broken', {
    method: 'PATCH',
    body: JSON.stringify({ status: 'COMPLETED' })
  });
  assert.equal(directBypass.status, 400, 'Authoritative backend gate blocks premature shortcut COMPLETED');

  fs.rmSync(brokenWs, { recursive: true, force: true });
  fs.rmSync(brokenStore, { recursive: true, force: true });

  // 3B. Fully Evidenced Real Full-Stack SQLite + HTTP + Browser Store Fixture PASSES
  const goodWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-good-ws-'));
  const goodStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-good-store-'));
  fs.writeFileSync(
    path.join(goodWs, 'index.html'),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>SynthElectro Real Store</title>
    <style>@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}} body{margin:0;font-family:sans-serif}</style></head>
    <body>
      <main><h1>SynthElectro Real Store</h1>
      <p>Local Demo Simulated Checkout (No real payment card details requested).</p>
      <button id="buy-btn" type="button">Simulated Checkout</button>
      <div id="catalog-count">52 products</div></main>
    </body></html>`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(goodWs, 'server.mjs'),
    `import http from 'node:http';
     import fs from 'node:fs';
     import { DatabaseSync } from 'node:sqlite';
     import path from 'node:path';
     const dbPath = path.join(process.cwd(), 'store.sqlite');
     const db = new DatabaseSync(dbPath);
     db.exec(\`
       CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, name TEXT, category TEXT, price REAL, stock INTEGER);
       CREATE TABLE IF NOT EXISTS cart_items (session_id TEXT, product_id TEXT, qty INTEGER, PRIMARY KEY(session_id, product_id));
       CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, session_id TEXT, idempotency_key TEXT UNIQUE, total REAL, items_json TEXT);
     \`);
     const cnt = db.prepare('SELECT COUNT(*) AS c FROM products').get().c;
     if (cnt === 0) {
       const ins = db.prepare('INSERT INTO products (id, name, category, price, stock) VALUES (?, ?, ?, ?, ?)');
       const cats = ['Laptops','Audio','Phones','Monitors','Keyboards','Storage'];
       for (let i = 1; i <= 52; i++) {
         const id = 'p' + i;
         const stock = i === 1 ? 28 : i === 52 ? 1 : 10;
         ins.run(id, 'Device ' + i, cats[(i - 1) % cats.length], 100 + i, stock);
       }
     }
     const html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
     function readBody(req) {
       return new Promise((res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch { res({}); } }); });
     }
     const srv = http.createServer(async (req, res) => {
       const u = new URL(req.url || '/', 'http://127.0.0.1');
       const sid = String(req.headers['x-session-id'] || 'anon');
       if (req.method === 'GET' && u.pathname === '/') {
         res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html);
       }
       if (req.method === 'GET' && u.pathname === '/api/products') {
         res.writeHead(200, { 'content-type': 'application/json' });
         return res.end(JSON.stringify({ products: db.prepare('SELECT * FROM products').all() }));
       }
       if (req.method === 'GET' && u.pathname === '/api/cart') {
         const items = db.prepare('SELECT c.product_id, c.qty, p.price FROM cart_items c JOIN products p ON p.id=c.product_id WHERE c.session_id=?').all(sid);
         res.writeHead(200, { 'content-type': 'application/json' });
         return res.end(JSON.stringify({ items }));
       }
       if (req.method === 'POST' && u.pathname === '/api/cart/items') {
         const b = await readBody(req);
         db.prepare('INSERT INTO cart_items (session_id, product_id, qty) VALUES (?, ?, ?) ON CONFLICT(session_id, product_id) DO UPDATE SET qty = excluded.qty').run(sid, String(b.productId), Math.max(1, Number(b.quantity || 1)));
         res.writeHead(200, { 'content-type': 'application/json' });
         return res.end(JSON.stringify({ ok: true }));
       }
       if (req.method === 'POST' && u.pathname === '/api/orders') {
         const b = await readBody(req);
         const idemp = String(req.headers['idempotency-key'] || '');
         if (idemp) {
           const existing = db.prepare('SELECT * FROM orders WHERE idempotency_key=?').get(idemp);
           if (existing) {
             const existingItems = existing.items_json ? JSON.parse(existing.items_json) : [];
             res.writeHead(200, { 'content-type': 'application/json' });
             return res.end(JSON.stringify({ order: { id: existing.id, session_id: existing.session_id, total: existing.total, items: existingItems }, idempotent: true }));
           }
         }
         if (b.simulateFailure) {
           res.writeHead(400, { 'content-type': 'application/json' });
           return res.end(JSON.stringify({ error: 'Simulated checkout validation failed; cart kept intact.' }));
         }
         const items = db.prepare('SELECT c.product_id, c.qty, p.price, p.stock FROM cart_items c JOIN products p ON p.id=c.product_id WHERE c.session_id=?').all(sid);
         if (!items.length) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Empty cart' })); }
         db.exec('BEGIN IMMEDIATE');
         try {
           let total = 0;
           for (const it of items) {
             const upd = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?').run(it.qty, it.product_id, it.qty);
             if (upd.changes !== 1) throw new Error('OUT_OF_STOCK');
             total += it.price * it.qty;
           }
           const oid = 'ord-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
           const orderItems = items.map((it) => ({ product_id: it.product_id, qty: it.qty, price: it.price }));
           db.prepare('INSERT INTO orders (id, session_id, idempotency_key, total, items_json) VALUES (?, ?, ?, ?, ?)').run(oid, sid, idemp || oid, total, JSON.stringify(orderItems));
           db.prepare('DELETE FROM cart_items WHERE session_id=?').run(sid);
           db.exec('COMMIT');
           res.writeHead(201, { 'content-type': 'application/json' });
           return res.end(JSON.stringify({ order: { id: oid, total, items: orderItems } }));
         } catch (err) {
           db.exec('ROLLBACK');
           res.writeHead(409, { 'content-type': 'application/json' });
           return res.end(JSON.stringify({ error: err.message }));
         }
       }
       if (req.method === 'GET' && u.pathname.startsWith('/api/orders/')) {
         const oid = u.pathname.slice('/api/orders/'.length);
         const ord = db.prepare('SELECT * FROM orders WHERE id=?').get(oid);
         if (!ord) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Not found' })); }
         const ordItems = ord.items_json ? JSON.parse(ord.items_json) : [];
         res.writeHead(200, { 'content-type': 'application/json' });
         return res.end(JSON.stringify({ order: { id: ord.id, session_id: ord.session_id, total: ord.total, items: ordItems } }));
       }
       if (req.method === 'GET' && u.pathname === '/api/admin/summary') {
         if (req.headers['x-role'] !== 'admin') { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Forbidden' })); }
         const count = db.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
         res.writeHead(200, { 'content-type': 'application/json' });
         return res.end(JSON.stringify({ orders: count }));
       }
       res.writeHead(404, { 'content-type': 'application/json' });
       res.end(JSON.stringify({ error: 'Not found' }));
     });
     srv.listen(Number(process.env.PORT || 0), '127.0.0.1');
    `,
    'utf8'
  );

  // Run genuine isolated backend verification (HTTP JSON, restart read-back 28->26, concurrency race on p52, failed order cart intact, idempotency, RBAC, demo card scan)
  const goodBackend = await verifyRealBackendService({
    workspaceDir: goodWs,
    serverCommand: process.execPath,
    serverArgs: ['--experimental-sqlite', 'server.mjs'],
    productIdForStockTest: 'p1',
    lastUnitProductId: 'p52',
    initialExpectedStock: 28,
    purchaseQuantity: 2,
    requireDemoPaymentSafety: true
  });
  assert.equal(goodBackend.passed, true, `Expected real backend checks to pass: ${goodBackend.failedChecks.join('; ')}`);

  // Run real headless browser check against index.html
  const fileUrl = new URL(`file:///${goodWs.replace(/\\/g, '/')}/index.html`).toString();
  const realBrowserRes = await verifyInRealBrowser({
    url: fileUrl,
    viewport: { width: 375, height: 812 },
    reducedMotion: true,
    evaluateExpression: `(() => ({ ok: document.querySelectorAll('h1').length === 1 && document.documentElement.scrollWidth <= window.innerWidth && getComputedStyle(document.body).fontFamily.length > 0, title: document.title }))()`
  });
  assert.ok(realBrowserRes.passed || realBrowserRes.unsupportedEnvironment, `Unexpected real browser failure: ${realBrowserRes.reason}`);

  // Clean up runtime sqlite file before computing final fingerprint
  for (const extra of ['store.sqlite', 'store.sqlite-wal', 'store.sqlite-shm']) {
    try { fs.rmSync(path.join(goodWs, extra), { force: true }); } catch {}
  }
  const goodFp = computeWorkspaceSourceFingerprint(goodWs);

  const uniqueGoodCases = Array.from({ length: 9 }, (_, i) => ({
    file: 'integration.test.mjs',
    suite: 'store',
    test: `verified case ${i + 1}`,
    status: 'PASS',
    executionMode: i < 5 ? 'http-integration' : realBrowserRes.passed ? 'real-browser' : 'node-test'
  }));
  const gt1ReqIds = brief.requirements.filter((r) => r.mandatory && r.category !== 'backend').map((r) => r.id);
  const gt2ReqIds = brief.requirements.filter((r) => r.mandatory && r.category === 'backend').map((r) => r.id);
  const buildCheck = (rid, taskId) => {
    const reqObj = brief.requirements.find((r) => r.id === rid);
    const mode =
      reqObj.category === 'backend'
        ? 'http-integration'
        : reqObj.category === 'ui'
          ? (realBrowserRes.passed ? 'real-browser' : 'node-test')
          : 'node-test';
    return {
      requirementId: rid,
      taskId,
      attemptNumber: 1,
      briefRevision: 1,
      briefHash: brief.hash,
      sourceFingerprint: goodFp,
      executionMode: mode,
      command: 'node --experimental-sqlite server.mjs + browser/integration checks',
      exitCode: 0,
      passed: true,
      timestamp: new Date().toISOString()
    };
  };
  const gt1Checks = gt1ReqIds.map((rid) => buildCheck(rid, 'gt-1'));
  const gt2Checks = gt2ReqIds.map((rid) => buildCheck(rid, 'gt-2'));

  const goodDb = createStatefulSupabaseMock({
    id: 'proj-novax-good',
    owner_id: 'user-1',
    name: brief.name,
    description: brief.description,
    requirements: brief.requirements.map((r) => r.sourceText),
    brief_spec: brief,
    brief_revision: 1,
    status: 'RUNNING',
    target_duration_minutes: 180,
    elapsed_seconds: 0
  });
  goodDb.state.planning_requests = [];
  goodDb.state.tasks = [
    {
      id: 'gt-1',
      task_key: 'GT1',
      project_id: 'proj-novax-good',
      owner_id: 'user-1',
      title: 'Frontend + UI + Accessibility',
      instructions: 'Implement accessible UI',
      requirement_ids: gt1ReqIds,
      verification_method: 'browser_dom_and_a11y',
      acceptance_criteria: ['UI renders 52 items cleanly across mobile & reduced motion'],
      status: 'COMPLETED',
      requires_review: true,
      attempt_number: 1
    },
    {
      id: 'gt-2',
      task_key: 'GT2',
      project_id: 'proj-novax-good',
      owner_id: 'user-1',
      title: 'SQLite REST Backend & Checkout',
      instructions: 'Implement REST API and SQLite persistence',
      requirement_ids: gt2ReqIds,
      verification_method: 'http_api_and_db_restart',
      acceptance_criteria: ['POST /api/orders decrements SQLite stock atomically across restart'],
      status: 'COMPLETED',
      requires_review: true,
      attempt_number: 1
    }
  ];
  goodDb.state.reports = [
    {
      id: 'grep-1',
      project_id: 'proj-novax-good',
      owner_id: 'user-1',
      task_id: 'gt-1',
      attempt_number: 1,
      passed_tests: 4,
      failed_tests: 0,
      modified_files: ['index.html'],
      commands_executed: ['headless browser responsive & reduced-motion check'],
      source_fingerprint: goodFp,
      evidence: { briefRevision: 1, briefHash: brief.hash, testCases: uniqueGoodCases.slice(5), requirementChecks: gt1Checks }
    },
    {
      id: 'grep-2',
      project_id: 'proj-novax-good',
      owner_id: 'user-1',
      task_id: 'gt-2',
      attempt_number: 1,
      passed_tests: 5,
      failed_tests: 0,
      modified_files: ['server.mjs'],
      commands_executed: ['verifyRealBackendService (restart + concurrency + RBAC)'],
      source_fingerprint: goodFp,
      evidence: { briefRevision: 1, briefHash: brief.hash, testCases: uniqueGoodCases.slice(0, 5), requirementChecks: gt2Checks }
    }
  ];
  goodDb.state.reviews = [
    { id: 'grev-1', project_id: 'proj-novax-good', owner_id: 'user-1', task_id: 'gt-1', report_id: 'grep-1', review_decision: 'ACCEPTED', review_summary: 'Verified storefront UI.' },
    { id: 'grev-2', project_id: 'proj-novax-good', owner_id: 'user-1', task_id: 'gt-2', report_id: 'grep-2', review_decision: 'ACCEPTED', review_summary: 'Verified SQLite order persistence & stock decrements.' }
  ];

  // Note: if real browser didn't launch (only when unsupportedEnvironment), manually skip UI or use node-test; here Edge/Chrome IS on Windows!
  if (!realBrowserRes.unsupportedEnvironment) {
    const goodOrch = new EngineOrchestrator({ fetchFn: goodDb.fetchFn, env: { DEVBRIDGE_STORE_DIR: goodStore } });
    const goodCycle = await goodOrch.runProjectCycle({
      userId: 'user-1',
      accessToken: 'tok-test',
      projectId: 'proj-novax-good',
      workspacePath: goodWs,
      workspaceApproved: true,
      adapters: {
        runPlanner: async () => { throw new Error('unexpected'); },
        runWorker: async () => { throw new Error('unexpected'); },
        runReviewer: async () => { throw new Error('unexpected'); }
      }
    });
    assert.equal(goodCycle.completedProject, true, `Expected full evidenced store to complete: ${goodCycle.message}`);
    assert.equal(goodCycle.verificationSummary.verifiedMandatory, brief.mandatoryIds.length);
    assert.equal(goodCycle.verificationSummary.verifiedMandatoryPercent, 100);
    assert.equal(goodCycle.verificationSummary.uniqueFinalTests, 9);
    assert.equal(goodDb.state.projects[0].status, 'COMPLETED');
  }

  fs.rmSync(goodWs, { recursive: true, force: true });
  fs.rmSync(goodStore, { recursive: true, force: true });
  console.log(`PASS TEST 3: Invalid 2-task SPA fixture refused COMPLETED; real SQLite + HTTP + Browser (${realBrowserRes.passed ? 'real-browser' : 'unsupported-env'}) verified.`);
}

// ============================================================================
// TEST 4: Small Fast Offline HTML Calculator Still Completes Quickly in 1 Task
// ============================================================================
{
  const calcWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-calc-ws-'));
  const calcStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-calc-store-'));
  const calcBrief = parseProjectBrief({
    name: 'Offline Calculator',
    description: 'Build a simple offline HTML calculator with clean arithmetic buttons.',
    rawFeatures: '- Support addition, subtraction, multiplication, and division\n- Interactive HTML calculator display and clear button',
    targetDurationMinutes: 15
  });
  const calcDb = createStatefulSupabaseMock({
    id: 'proj-calc-fast',
    owner_id: 'user-1',
    name: calcBrief.name,
    description: calcBrief.description,
    requirements: calcBrief.requirements.map((r) => r.sourceText),
    brief_spec: calcBrief,
    brief_revision: 1,
    status: 'RUNNING',
    target_duration_minutes: 15,
    elapsed_seconds: 0
  });

  const calcOrch = new EngineOrchestrator({ fetchFn: calcDb.fetchFn, env: { DEVBRIDGE_STORE_DIR: calcStore } });
  const tStart = Date.now();
  const calcRes = await calcOrch.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-test',
    projectId: 'proj-calc-fast',
    workspacePath: calcWs,
    workspaceApproved: true,
    adapters: {
      runPlanner: async () => ({
        planKey: 'plan-calc',
        title: '1-Task Calculator Plan',
        summary: 'Implement offline HTML calculator + unit tests',
        briefSpec: calcBrief,
        tasks: [
          {
            taskKey: 'CALC-1',
            title: 'Offline HTML Calculator',
            instructions: 'Create index.html calculator and arithmetic unit tests.',
            requirementIds: calcBrief.mandatoryIds,
            verificationMethod: 'node-test',
            acceptanceCriteria: ['All four arithmetic operations pass automated tests in index.html'],
            targetFiles: ['index.html', 'calc.test.mjs']
          }
        ]
      }),
      runWorker: async ({ task, attemptNumber }) => {
        fs.writeFileSync(path.join(calcWs, 'index.html'), '<!doctype html><html><body>Calculator</body></html>', 'utf8');
        fs.writeFileSync(path.join(calcWs, 'calc.test.mjs'), '// unit test', 'utf8');
        const fp = computeWorkspaceSourceFingerprint(calcWs);
        const tid = String(task.id ?? task.task_id ?? 'CALC-1');
        return {
          reportKey: 'rep-calc-1',
          implementationSummary: 'Built offline calculator',
          modifiedFiles: ['index.html', 'calc.test.mjs'],
          commandsExecuted: ['node --test calc.test.mjs'],
          testResults: '4 passed, 0 failed',
          passedTests: 4,
          failedTests: 0,
          completionStatus: 'READY_FOR_REVIEW',
          sourceFingerprint: fp,
          evidence: {
            briefRevision: 1,
            briefHash: calcBrief.hash,
            testCases: [
              { file: 'calc.test.mjs', suite: 'arith', test: 'add', status: 'PASS', executionMode: 'node-test' },
              { file: 'calc.test.mjs', suite: 'arith', test: 'sub', status: 'PASS', executionMode: 'node-test' },
              { file: 'calc.test.mjs', suite: 'arith', test: 'mul', status: 'PASS', executionMode: 'node-test' },
              { file: 'calc.test.mjs', suite: 'arith', test: 'div', status: 'PASS', executionMode: 'node-test' }
            ],
            requirementChecks: calcBrief.mandatoryIds.map((rid) => ({
              requirementId: rid,
              taskId: tid,
              attemptNumber: Number(attemptNumber ?? 1),
              briefRevision: 1,
              briefHash: calcBrief.hash,
              sourceFingerprint: fp,
              executionMode: 'node-test',
              command: 'node --test calc.test.mjs',
              exitCode: 0,
              passed: true
            }))
          }
        };
      },
      runReviewer: async () => ({
        reviewKey: 'rev-calc-1',
        reviewSummary: 'Calculator verified.',
        reviewDecision: 'ACCEPTED'
      })
    }
  });

  assert.equal(calcRes.completedProject, true);
  assert.equal(calcRes.verificationSummary.verifiedMandatory, 2);
  assert.equal(calcRes.verificationSummary.uniqueFinalTests, 4);
  assert.ok(Date.now() - tStart < 5000, 'Small offline HTML calculator stays fast');

  fs.rmSync(calcWs, { recursive: true, force: true });
  fs.rmSync(calcStore, { recursive: true, force: true });
  console.log('PASS TEST 4: Simple 1-task offline HTML calculator completes fast with verified evidence.');
}

// ============================================================================
// TEST 5: Legacy Build Read-Only Check Preserves Old Project, Tasks & Credits
// ============================================================================
{
  const legacyProject = {
    id: 'legacy-proj-99',
    name: 'Legacy Storefront',
    description: 'Build online electronics shop with backend database',
    requirements: ['Homepage grid', 'SQLite backend orders API'],
    status: 'COMPLETED',
    target_duration_minutes: 60
  };
  const legacyTasks = [{ id: 'lt-1', title: 'Storefront UI', status: 'COMPLETED' }];
  const legacyReports = [{ id: 'lr-1', task_id: 'lt-1', passed_tests: 4, failed_tests: 0 }];
  const walletSnapshotBefore = { balance: 97200 };
  const snapshotJsonBefore = JSON.stringify({ legacyProject, legacyTasks, legacyReports, walletSnapshotBefore });

  const tsAudit = analyzeLegacyProjectRequirements({
    project: legacyProject,
    tasks: legacyTasks,
    reports: legacyReports,
    reviews: []
  });
  const extParser = loadExtensionBriefParser();
  const extAudit = extParser.analyzeLegacyProjectRequirements(legacyProject, legacyTasks, legacyReports);

  assert.equal(tsAudit.readOnly, true);
  assert.equal(tsAudit.coverageStatus, 'UNKNOWN_COVERAGE');
  assert.ok(tsAudit.proposedGapTasks.length === 2);
  assert.equal(tsAudit.requiresExplicitConfirmationToContinue, true);
  assert.equal(extAudit.coverageStatus, 'UNKNOWN_COVERAGE');
  assert.equal(extAudit.requiresExplicitConfirmation, true);

  assert.equal(
    JSON.stringify({ legacyProject, legacyTasks, legacyReports, walletSnapshotBefore }),
    snapshotJsonBefore,
    'Legacy records and wallet balance must remain 100% untouched'
  );
  console.log('PASS TEST 5: Legacy read-only original-requirements audit proposes gap plan without mutating records or wallet.');
}

// ============================================================================
// TEST 6: Incomplete Requirements Cannot Reach 100% Through Any Path (Orchestrator, Budget, Zero Reqs, UI)
// ============================================================================
{
  const tmpStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-no100-store-'));
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-p5-no100-ws-'));
  fs.writeFileSync(path.join(tmpWs, 'app.js'), 'console.log("partial");\n', 'utf8');
  const brief = parseProjectBrief(buildNovaXSyntheticBrief());

  // 6a. Floor cap prevents rounding 99.6% up to 100% on tasks or requirements
  const partialSummary = evaluateProjectVerification({
    brief: {
      ...brief,
      requirements: Array.from({ length: 250 }, (_, idx) => ({
        ...brief.requirements[0],
        id: `REQ-${String(idx + 1).padStart(3, '0')}`,
        category: 'general',
        verificationMethod: 'node-test'
      })),
      mandatoryIds: Array.from({ length: 250 }, (_, idx) => `REQ-${String(idx + 1).padStart(3, '0')}`)
    },
    tasks: Array.from({ length: 201 }, (_, i) => ({
      id: `t-${i}`,
      task_key: `T${i}`,
      status: i < 200 ? 'COMPLETED' : 'READY',
      requirement_ids: i === 0 ? Array.from({ length: 249 }, (_, idx) => `REQ-${String(idx + 1).padStart(3, '0')}`) : ['REQ-250'],
      requires_review: false
    })),
    reports: [],
    reviews: []
  });
  assert.ok(partialSummary.taskProgressPercent <= 99, '200/201 tasks must never round up to 100%');
  assert.equal(partialSummary.canMarkCompleted, false);

  // 6b. Zero requirements / incomplete sourceComplete can never reach 100%
  const zeroSummary = evaluateProjectVerification({
    brief: { ...brief, sourceComplete: false, requirements: [], mandatoryIds: [] },
    tasks: [{ id: 't1', status: 'COMPLETED', requires_review: false }],
    reports: [],
    reviews: [],
    deliveryReportId: 'deliv-zero'
  });
  assert.equal(zeroSummary.verifiedMandatoryPercent, 0);
  assert.equal(zeroSummary.canMarkCompleted, false);

  // 6c. Orchestrator budget boundary / early exit cannot mark incomplete project COMPLETED
  const mockDb = createStatefulSupabaseMock({
    id: 'proj-budget-no100',
    owner_id: 'user-1',
    name: brief.name,
    description: brief.description,
    requirements: brief.requirements.map((r) => r.sourceText),
    brief_spec: brief,
    brief_revision: 1,
    status: 'RUNNING',
    target_duration_minutes: 60,
    elapsed_seconds: 3700 // exceeded budget
  });
  mockDb.state.planning_requests = [];
  mockDb.state.tasks = [
    { id: 'bt-1', task_key: 'B1', project_id: 'proj-budget-no100', owner_id: 'user-1', status: 'COMPLETED', requirement_ids: [brief.mandatoryIds[0]], requires_review: true }
  ];
  const orch = new EngineOrchestrator({ fetchFn: mockDb.fetchFn, env: { DEVBRIDGE_STORE_DIR: tmpStore } });
  const budgetCycle = await orch.runProjectCycle({
    userId: 'user-1',
    accessToken: 'tok-test',
    projectId: 'proj-budget-no100',
    workspacePath: tmpWs,
    workspaceApproved: true,
    adapters: {
      runPlanner: async () => { throw new Error('unexpected'); },
      runWorker: async () => { throw new Error('unexpected'); },
      runReviewer: async () => { throw new Error('unexpected'); }
    }
  });
  assert.equal(budgetCycle.completedProject, false);
  assert.equal(mockDb.state.projects[0].status, 'PAUSED');

  // 6d. Extension UI services (ProjectService.syncFromSupabase & TaskService.updateTaskStatus) block 100%/Completed on incomplete reqs
  const uiCtx = {
    window: null,
    chrome: undefined,
    localStorage: (() => {
      const m = new Map();
      return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
    })(),
    fetch: mockDb.fetchFn
  };
  uiCtx.window = uiCtx;
  uiCtx.globalThis = uiCtx;
  vm.createContext(uiCtx);
  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/validation.js',
    'extension/js/state.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/token-service.js',
    'extension/js/services/brief-parser.js',
    'extension/js/services/task-service.js',
    'extension/js/services/project-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'), uiCtx);
  }
  const origProjectsRes = {
    ok: true,
    data: [{
      id: 'proj-ui-partial',
      project_key: 'P-UI',
      owner_id: 'user-1',
      name: 'Partial Store',
      description: brief.description,
      requirements: brief.requirements.map((r) => r.sourceText),
      brief_spec: brief,
      verification_summary: {
        totalMandatory: brief.mandatoryIds.length,
        verifiedMandatory: 2,
        partialCount: 1,
        missingCount: brief.mandatoryIds.length - 3,
        failedCount: 0,
        blockedCount: 0,
        unverifiedCount: 0,
        releaseStatus: 'PARTIAL'
      },
      status: 'PAUSED',
      target_duration_minutes: 180,
      elapsed_seconds: 120,
      version: 1,
      approved_workspace_ref: tmpWs,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }]
  };
  await uiCtx.DevBridge.State.init();
  await uiCtx.DevBridge.State.update((d) => {
    d.auth = { status: 'signed_in', userId: 'user-1', user: { id: 'user-1', email: 'u@example.com' }, accessToken: 'tok-1' };
  });
  // Inject 201 tasks where 200 are Completed to test TaskService floor cap
  await uiCtx.DevBridge.State.update((d) => {
    d.projects = [{
      id: 'proj-ui-floor',
      name: 'Floor Test',
      totalTasks: 201,
      completedTasks: 199,
      progress: 99,
      totalMandatory: 12,
      verifiedMandatory: 2,
      verificationProgress: 16,
      status: 'Paused'
    }];
    d.tasks = Array.from({ length: 201 }, (_, i) => ({
      id: `ut-${i}`,
      projectId: 'proj-ui-floor',
      status: i < 199 ? 'Completed' : 'Ready',
      version: 1
    }));
  });
  // Transition task #199 -> Completed (still 200/201 completed): must NEVER round 99.5% up to 100%
  await uiCtx.DevBridge.State.update((d) => { d.auth.status = 'preview'; });
  await uiCtx.DevBridge.TaskService.updateTaskStatus('ut-199', 'Completed');
  const afterFloorProj = uiCtx.DevBridge.State.get().projects.find((p) => p.id === 'proj-ui-floor');
  assert.equal(afterFloorProj.completedTasks, 200);
  assert.equal(afterFloorProj.progress, 99, 'UI TaskService must never round 200/201 up to 100%');
  assert.notEqual(afterFloorProj.status, 'Completed');

  // Verify brief-parser releaseStatus stays < 100% even if synced directly when tasks=1/1 COMPLETED & reqs incomplete
  const syncFetch = async (url) => {
    const p = new URL(url).pathname;
    if (p.endsWith('/rest/v1/projects')) return new Response(JSON.stringify(origProjectsRes.data), { status: 200, headers: { 'content-type': 'application/json' } });
    if (p.endsWith('/rest/v1/tasks')) return new Response(JSON.stringify([{ id: 't1', project_id: 'proj-ui-partial', status: 'COMPLETED', title: 'UI', instructions: 'UI', version: 1 }]), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  uiCtx.fetch = syncFetch;
  await uiCtx.DevBridge.State.update((d) => { d.auth.status = 'signed_in'; });
  uiCtx.DevBridge.AuthService.ensureValidSession = async () => ({ ok: true, userId: 'user-1', accessToken: 'tok-1' });
  await uiCtx.DevBridge.ProjectService.syncFromSupabase();
  const syncedPartial = uiCtx.DevBridge.State.get().projects.find((p) => p.id === 'proj-ui-partial');
  assert.ok(syncedPartial);
  assert.equal(syncedPartial.status, 'Paused');
  assert.ok(syncedPartial.currentStageIndex < 5, 'Paused incomplete build must never show stage 5 Delivery Complete');
  assert.equal(syncedPartial.milestones.deliveryComplete, false);
  assert.ok(syncedPartial.verificationProgress < 100);

  fs.rmSync(tmpStore, { recursive: true, force: true });
  fs.rmSync(tmpWs, { recursive: true, force: true });
  console.log('PASS TEST 6: Incomplete requirements prevented from reaching 100% or COMPLETED across every path.');
}
