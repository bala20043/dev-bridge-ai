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
  resolveSafeTargetPatterns,
  reconcileBackendTargetLayout,
  isGlobPattern
} = await import('../dist/src/verification/index.js');

const {
  buildWorkerRequirementContext,
  buildAntigravityWorkerPrompt,
  checkAntigravityCliCommandBudget,
  estimateWindowsCommandLineLength,
  quoteWindowsArg,
  runDeterministicWorkspaceVerification,
  validateWorkerCommandBudgetForTask
} = await import('../dist/src/bridge/real-engine-adapters.js');
const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');

const {
  selectRunnableTaskBatch,
  EngineOrchestrator,
  buildRecoveryScopeDigest
} = await import('../dist/src/bridge/orchestrator.js');

const {
  collectWorkspaceDependencyClosure,
  computeWorkspaceSourceFingerprint
} = await import('../dist/src/verification/index.js');

const { registerAuthorizedProject } = await import('../dist/src/communication/project-service.js');
const { readCommStoreSnapshot, getCommStorePaths } = await import('../dist/src/storage/shared-store.js');

function loadExtBriefParser() {
  const code = fs.readFileSync(
    path.join(REPO_ROOT, 'extension', 'js', 'services', 'brief-parser.js'),
    'utf8'
  );
  const ctx = { window: {}, crypto: globalThis.crypto, TextEncoder };
  ctx.globalThis = ctx.window;
  vm.createContext(ctx);
  vm.runInNewContext(code, ctx, { filename: 'brief-parser.js' });
  return ctx.window.DevBridge.BriefParser;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-campusbite-arch-'));
try {
  // ---------------------------------------------------------------------------
  // 1. 347 mandatory requirements + heading/fragment filtering + TS/JS parity
  // ---------------------------------------------------------------------------
  const featureLines = [];
  featureLines.push('**Module 1: Foundation & Infrastructure**');
  featureLines.push('---');
  featureLines.push('```');
  featureLines.push('```');
  for (let i = 1; i <= 347; i += 1) {
    if (i === 107) {
      featureLines.push('**Module 2: Authentication**');
      featureLines.push('===');
    }
    if (i === 200) {
      featureLines.push('***');
    }
    featureLines.push(`- Support CampusBite capability #${i} with automated verification`);
  }
  const rawFeatures = featureLines.join('\n');
  const briefInput = {
    name: 'CampusBite AI',
    description: 'Campus food ordering platform with REST API, SQLite database, and web UI.',
    rawFeatures,
    instructions: 'Safety:\n- Do not collect real payment credentials.',
    targetDurationMinutes: 300
  };
  const tsBrief = parseProjectBrief(briefInput);
  const extParser = loadExtBriefParser();
  const extBrief = await extParser.parseProjectBrief(briefInput);

  assert.equal(tsBrief.hash, extBrief.hash, 'Extension and Phase 2 brief hashes must stay identical');
  assert.equal(tsBrief.requirements.length, 348, '347 features + 1 safety constraint; zero headings/dividers counted');
  assert.equal(extBrief.requirements.length, 348, 'Extension parser must also filter headings and formatting dividers');
  assert.ok(
    !tsBrief.requirements.some((r) => /^(?:---|===|\*\*\*|Module 1)/i.test(r.sourceText)),
    'Formatting fragments and bold headings must never become standalone requirements'
  );
  console.log('PASS 1: 347-requirement CampusBite brief parsed cleanly with heading/fragment filtering & TS/JS SHA-256 parity.');

  // ---------------------------------------------------------------------------
  // 2. Complete worker prompt delivery (106 assigned requirements on task 1 of 11)
  // ---------------------------------------------------------------------------
  const task1ReqIds = tsBrief.mandatoryIds.slice(0, 106);
  const task1 = {
    id: 'cd8f339f-9ed1-4f21-9868-745d033c153d',
    title: 'Foundation, DB & Auth Setup',
    instructions: 'Implement runnable backend foundation and database schema.',
    requirement_ids: task1ReqIds,
    acceptance_criteria: ['Server starts cleanly', 'SQLite migrations apply idempotently'],
    verification_method: 'http_api_and_db_restart',
    target_files: ['package.json', 'backend/src/**', 'database/**'],
    depends_on: ['plan-init'],
    requested_corrections: ['Align target_files with actual src/server.js layout', 'Add integration test coverage']
  };
  const reqCtx = buildWorkerRequirementContext(task1, tsBrief, 8000);
  assert.equal(reqCtx.valid, true, 'All 106 assigned requirement IDs must resolve');
  assert.equal(reqCtx.missingRequirementIds.length, 0);
  assert.equal(reqCtx.assignedRequirementIds.length, 106);

  const workerPrompt = buildAntigravityWorkerPrompt({
    title: task1.title,
    instructions: task1.instructions,
    workspacePath: 'C:/tmp/synthetic-campusbite',
    attemptNumber: 2,
    existingFiles: ['package.json', 'src/server.js', 'src/app.js', 'src/db/database.js'],
    reviewSummary: 'CHANGES_REQUIRED: missing requirement IDs and handler mismatch.',
    requestedCorrections: task1.requested_corrections,
    requirementContext: reqCtx
  });
  for (const rid of task1ReqIds) {
    assert.ok(workerPrompt.includes(rid), `Worker prompt must include assigned requirement ID ${rid}`);
  }
  assert.ok(workerPrompt.includes('backend/src/**'), 'Worker prompt must include target files');
  assert.ok(workerPrompt.includes('database/**'), 'Worker prompt must include database target');
  assert.ok(workerPrompt.includes('http_api_and_db_restart'), 'Worker prompt must include verification method');
  assert.ok(workerPrompt.includes('Do not collect real payment credentials.'), 'Worker prompt must include constraints');
  assert.ok(workerPrompt.includes('Align target_files with actual src/server.js layout'), 'Worker prompt must include prior review corrections');

  // Missing requirement ID must fail validation cleanly
  const badCtx = buildWorkerRequirementContext({ ...task1, requirement_ids: ['REQ-DOES-NOT-EXIST'] }, tsBrief);
  assert.equal(badCtx.valid, false);
  assert.deepEqual(badCtx.missingRequirementIds, ['REQ-DOES-NOT-EXIST']);
  console.log('PASS 2: Complete worker prompt delivery verified for 106 assigned requirements, constraints, target files, and corrections.');

  // ---------------------------------------------------------------------------
  // 3. MCP store compatibility, migration with timestamped backup, and large brief registration
  // ---------------------------------------------------------------------------
  const storeDir = path.join(tmpRoot, 'store');
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
  const paths = getCommStorePaths(env);
  fs.mkdirSync(path.dirname(paths.projectsFile), { recursive: true });
  fs.mkdirSync(paths.backupDir, { recursive: true });

  // Simulate legacy store missing schema_version and carrying unknown additive metadata key
  const legacyProjects = {
    projects: [
      {
        project_id: 'legacy-campusbite-01',
        project_name: 'Legacy CampusBite',
        project_description: 'Preserved project record',
        requirements: ['Preserve wallet and report history'],
        approved_workspace_ref: 'phase2/test-workspace/legacy-cb/',
        project_status: 'ACTIVE',
        extra_future_field: { note: 'should be stripped safely during migration after backup' },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }
    ]
  };
  fs.writeFileSync(paths.projectsFile, JSON.stringify(legacyProjects, null, 2), 'utf8');

  const migratedSnap = readCommStoreSnapshot('chatgpt', env);
  assert.equal(migratedSnap.snapshot.projects.length, 1, 'Migration must preserve existing project record');
  assert.equal(migratedSnap.snapshot.projects[0].project_id, 'legacy-campusbite-01');
  const preMigrateBackups = fs
    .readdirSync(paths.backupDir)
    .filter((f) => f.startsWith('projects.pre-migrate.') && f.endsWith('.bak.json'));
  assert.ok(preMigrateBackups.length >= 1, 'Pre-migration timestamped backup must be saved before rewriting store');

  // Verify large brief (>32KB raw_features) registers cleanly
  const largeFeatures = Array.from({ length: 347 }, (_, i) => `- CampusBite requirement ${i + 1}: ${'detail '.repeat(14)}`).join('\n');
  assert.ok(largeFeatures.length > 32000, 'Synthetic raw_features exceeds old 32KB cap');
  const regRes = registerAuthorizedProject(
    {
      project_id: 'cb-large-reg',
      project_name: 'CampusBite Large Brief',
      project_description: briefInput.description,
      requirements: tsBrief.requirements.map((r) => r.sourceText),
      raw_features: largeFeatures,
      approved_workspace_ref: 'phase2/test-workspace/cb-large/',
      brief_revision: 1,
      brief_hash: tsBrief.hash
    },
    env
  );
  assert.equal(regRes.ok, true);
  console.log('PASS 3: Legacy MCP store migrated safely with timestamped backup; >32KB brief registered cleanly.');

  // ---------------------------------------------------------------------------
  // 4. Wildcard target resolution, traversal/symlink rejection & directory-level backend check
  // ---------------------------------------------------------------------------
  assert.equal(isGlobPattern('backend/src/**'), true);
  assert.equal(isGlobPattern('database/**'), true);
  assert.equal(isGlobPattern('src/**/*.ts'), true);
  assert.equal(isGlobPattern('package.json'), false);

  const wsWorking = path.join(tmpRoot, 'ws-working');
  fs.mkdirSync(path.join(wsWorking, 'backend', 'src', 'utils'), { recursive: true });
  fs.mkdirSync(path.join(wsWorking, 'database'), { recursive: true });
  fs.mkdirSync(path.join(wsWorking, 'test'), { recursive: true });
  fs.writeFileSync(path.join(wsWorking, 'package.json'), JSON.stringify({ name: 'cb', type: 'module' }), 'utf8');
  // Helper file with NO HTTP/DB keywords — must NOT be rejected independently!
  fs.writeFileSync(path.join(wsWorking, 'backend', 'src', 'utils', 'logger.js'), 'export const log = (msg) => console.log(msg);\n', 'utf8');
  // Real runnable server file
  fs.writeFileSync(
    path.join(wsWorking, 'backend', 'src', 'server.js'),
    "import http from 'node:http';\nexport const server = http.createServer((req, res) => { res.end('ok'); });\n",
    'utf8'
  );
  fs.writeFileSync(path.join(wsWorking, 'database', 'schema.sql'), 'CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY);\n', 'utf8');
  fs.writeFileSync(
    path.join(wsWorking, 'test', 'health.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { server } from '../backend/src/server.js';",
      "test('health', async () => {",
      "  await new Promise((r) => server.listen(0, '127.0.0.1', r));",
      "  try {",
      "    const addr = server.address();",
      "    const res = await fetch(`http://127.0.0.1:${addr.port}/health`);",
      "    assert.equal(res.status, 200);",
      "  } finally {",
      "    await new Promise((r) => server.close(r));",
      "  }",
      "});"
    ].join('\n'),
    'utf8'
  );

  const resolvedGood = resolveSafeTargetPatterns(wsWorking, ['package.json', 'backend/src/**', 'database/**', '../secret.env']);
  assert.ok(resolvedGood.expandedFiles.includes('backend/src/server.js'));
  assert.ok(resolvedGood.expandedFiles.includes('backend/src/utils/logger.js'));
  assert.ok(resolvedGood.expandedFiles.includes('database/schema.sql'));
  assert.ok(resolvedGood.rejectedUnsafePaths.includes('../secret.env'), 'Traversal pattern must be rejected');

  const workingLayout = reconcileBackendTargetLayout(wsWorking, ['package.json', 'backend/src/**', 'database/**']);
  assert.equal(workingLayout.ok, true, 'Working backend directory with helper files must pass layout reconciliation');
  assert.equal(workingLayout.mode, 'matched');

  // Architecture mismatch case: planned backend/src/** vs actual src/server.js
  const wsMismatch = path.join(tmpRoot, 'ws-mismatch');
  fs.mkdirSync(path.join(wsMismatch, 'src', 'db'), { recursive: true });
  fs.writeFileSync(path.join(wsMismatch, 'package.json'), JSON.stringify({ name: 'cb-mm' }), 'utf8');
  fs.writeFileSync(
    path.join(wsMismatch, 'src', 'server.js'),
    "import http from 'node:http';\nexport const server = http.createServer((req, res) => { res.end('ok'); });\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsMismatch, 'src', 'db', 'database.js'),
    "import { DatabaseSync } from 'node:sqlite';\nexport const openDb = () => new DatabaseSync(':memory:');\n",
    'utf8'
  );
  const mismatchLayout = reconcileBackendTargetLayout(wsMismatch, ['package.json', 'backend/src/**', 'database/**']);
  assert.equal(mismatchLayout.ok, false);
  assert.equal(mismatchLayout.mode, 'reconciled_mismatch');
  assert.ok(mismatchLayout.actualPaths.includes('src/server.js'));
  assert.ok(mismatchLayout.expectedPaths.includes('backend/src/**'));

  // Missing backend case: empty / non-runnable files only
  const wsEmpty = path.join(tmpRoot, 'ws-empty');
  fs.mkdirSync(path.join(wsEmpty, 'backend', 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsEmpty, 'package.json'), '{}', 'utf8');
  fs.writeFileSync(path.join(wsEmpty, 'backend', 'src', 'readme.js'), '// placeholder comment\n', 'utf8');
  const missingLayout = reconcileBackendTargetLayout(wsEmpty, ['package.json', 'backend/src/**']);
  assert.equal(missingLayout.ok, false);
  assert.equal(missingLayout.mode, 'missing_runnable_handler');

  // Stage-aware deterministic workspace check: wildcard target expansion succeeds on wsWorking
  const stageCheck = runDeterministicWorkspaceVerification(
    wsWorking,
    ['package.json', 'backend/src/server.js', 'backend/src/utils/logger.js', 'database/schema.sql', 'test/health.test.mjs'],
    15_000,
    {
      targetFiles: ['package.json', 'backend/src/**', 'database/**'],
      verificationMethod: 'http_api_and_db_restart',
      instructions: 'Implement runnable health server and schema foundation.'
    }
  );
  assert.equal(stageCheck.verified, true, `Expected wildcard backend foundation task to verify cleanly: ${stageCheck.failureHint ?? ''}`);
  console.log('PASS 4: Wildcard expansion, traversal rejection, helper-file tolerance, mismatch detection, missing backend rejection, and stage-aware verification passed.');

  // ---------------------------------------------------------------------------
  // 5. Complete non-truncating context delivery (106 reqs, 75 constraints, >20 criteria)
  // ---------------------------------------------------------------------------
  const exactConstraints = Array.from({ length: 75 }, (_, i) => `Constraint-${i + 1}: ${'Z'.repeat(30)}`);
  const manyCriteria = Array.from({ length: 28 }, (_, i) => `Criterion-${i + 1}: verify contract #${i + 1}`);
  const longReqText = `LongRequirement: ${'R'.repeat(340)}`;
  const overflowBrief = {
    hash: 'b'.repeat(64),
    revision: 1,
    requirements: [
      { id: 'REQ-LONG-001', sourceText: longReqText, section: 'Foundation', category: 'backend', verificationMethod: 'unit', isConstraint: false },
      ...task1ReqIds.slice(1).map((id, i) => ({
        id,
        sourceText: `Req ${i + 2} detail`,
        section: 'Core',
        category: 'backend',
        verificationMethod: 'unit',
        isConstraint: false
      }))
    ],
    constraints: exactConstraints
  };
  const fullTask = {
    ...task1,
    requirement_ids: overflowBrief.requirements.map((r) => r.id),
    acceptance_criteria: manyCriteria
  };
  const fullCtx = buildWorkerRequirementContext(fullTask, overflowBrief);
  assert.equal(fullCtx.valid, true);
  assert.equal(fullCtx.truncated, false);
  assert.equal(fullCtx.overflow, false);
  assert.equal(fullCtx.deliveredConstraintCount, 75);
  assert.equal(fullCtx.deliveredCriteriaCount, 28);
  assert.equal(fullCtx.deliveredRequirementCount, 106);
  assert.match(fullCtx.contextDigest, /^[a-f0-9]{64}$/);
  assert.ok(fullCtx.summaryBlock.includes(longReqText), 'Full requirement text >260 chars must not be truncated');
  for (const c of exactConstraints) assert.ok(fullCtx.summaryBlock.includes(c), `Missing constraint: ${c}`);
  for (const a of manyCriteria) assert.ok(fullCtx.summaryBlock.includes(a), `Missing criterion: ${a}`);

  // When explicit maxContextChars is smaller than fullBlock, partition cleanly without losing bytes
  const chunkedCtx = buildWorkerRequirementContext(fullTask, overflowBrief, 1500);
  assert.equal(chunkedCtx.truncated, false);
  assert.equal(chunkedCtx.overflow, true);
  assert.ok(chunkedCtx.contextChunks.length > 1);
  assert.equal(chunkedCtx.contextChunks.join(''), chunkedCtx.summaryBlock, 'Ordered chunks must reconstruct full context losslessly');
  console.log('PASS 5: Complete non-truncating worker context delivery (75 constraints, 28 criteria, >260-char lines, lossless chunking) verified.');

  // ---------------------------------------------------------------------------
  // 6. Conservative glob overlap detection in selectRunnableTaskBatch
  // ---------------------------------------------------------------------------
  const mkTask = (id, targets) => ({
    id,
    task_key: id,
    status: 'READY',
    priority: 'HIGH',
    target_files: targets,
    acceptance_criteria: [],
    depends_on: []
  });
  assert.equal(
    selectRunnableTaskBatch([mkTask('a', ['backend/src/**']), mkTask('b', ['backend/src/server.js'])], 2).batch.length,
    1,
    'backend/src/** and backend/src/server.js must not run concurrently'
  );
  assert.equal(
    selectRunnableTaskBatch([mkTask('a', ['backend\\src\\**']), mkTask('b', ['BACKEND/SRC/sub/app.js'])], 2).batch.length,
    1,
    'Windows separator and case-variant overlapping globs must serialize'
  );
  assert.equal(
    selectRunnableTaskBatch([mkTask('a', ['backend/**']), mkTask('b', ['backend/src/**/*.ts'])], 2).batch.length,
    1,
    'Nested globs must serialize'
  );
  assert.equal(
    selectRunnableTaskBatch([mkTask('a', ['package.json']), mkTask('b', ['backend/src/**'])], 2).batch.length,
    2,
    'Disjoint package.json and backend/src/** should remain parallel'
  );
  assert.equal(
    selectRunnableTaskBatch([mkTask('a', ['frontend/src/**']), mkTask('b', ['backend/src/**'])], 2).batch.length,
    2,
    'Disjoint frontend/src/** and backend/src/** should remain parallel'
  );
  assert.equal(
    selectRunnableTaskBatch([mkTask('a', ['src/**/*.ts']), mkTask('b', ['src/**/*.css'])], 2).batch.length,
    2,
    'Disjoint extension globs src/**/*.ts and src/**/*.css should remain parallel'
  );
  console.log('PASS 6: Conservative glob overlap detection verified (Windows separators, case, nested globs, disjoint parallelism).');

  // ---------------------------------------------------------------------------
  // 7. Glob resolution in collectWorkspaceDependencyClosure & computeWorkspaceSourceFingerprint
  // ---------------------------------------------------------------------------
  const fpRoot = fs.mkdtempSync(path.join(tmpRoot, 'fp-glob-'));
  fs.mkdirSync(path.join(fpRoot, 'backend', 'src'), { recursive: true });
  fs.writeFileSync(path.join(fpRoot, 'package.json'), '{"name":"fp"}', 'utf8');
  const serverTarget = path.join(fpRoot, 'backend', 'src', 'server.js');
  fs.writeFileSync(serverTarget, 'export const v = 1;\n', 'utf8');

  const targets = ['package.json', 'backend/src/**'];
  const closure1 = collectWorkspaceDependencyClosure(fpRoot, targets);
  assert.ok(closure1.includes('backend/src/server.js'), 'Dependency closure must expand glob targets');
  assert.ok(closure1.includes('package.json'));
  const fp1 = computeWorkspaceSourceFingerprint(fpRoot, targets);

  // Edit matched file
  fs.writeFileSync(serverTarget, 'export const v = 2;\n', 'utf8');
  const fp2 = computeWorkspaceSourceFingerprint(fpRoot, targets);
  assert.notEqual(fp1, fp2, 'Editing backend/src/server.js must invalidate scoped fingerprint');

  // Add file inside glob
  const extraTarget = path.join(fpRoot, 'backend', 'src', 'helper.js');
  fs.writeFileSync(extraTarget, 'export const h = 1;\n', 'utf8');
  const fp3 = computeWorkspaceSourceFingerprint(fpRoot, targets);
  assert.notEqual(fp2, fp3, 'Adding a file matching backend/src/** must invalidate scoped fingerprint');

  // Remove all matched files inside glob -> must NOT silently match package.json alone
  fs.rmSync(serverTarget);
  fs.rmSync(extraTarget);
  const fp4 = computeWorkspaceSourceFingerprint(fpRoot, targets);
  assert.notEqual(fp3, fp4, 'Removing matched glob files must invalidate scoped fingerprint');
  const fpPkgOnly = computeWorkspaceSourceFingerprint(fpRoot, ['package.json']);
  assert.notEqual(fp4, fpPkgOnly, 'Unmatched backend/src/** must not collapse to package.json fingerprint alone');

  // Unsafe traversal target rejected
  assert.throws(
    () => collectWorkspaceDependencyClosure(fpRoot, ['../escape.js']),
    /UNSAFE_TARGET_PATH/
  );
  console.log('PASS 7: Dependency closure & scoped fingerprints expand globs and invalidate on edits, additions, removals, and unmatched patterns.');

  // ---------------------------------------------------------------------------
  // 8. Explicit single-use recovery authorization path (no auto-grant on READY/Resume)
  // ---------------------------------------------------------------------------
  const grantStore = new Map();
  let debitCalls = 0;
  let workerCalls = 0;
  const mockEvents = [];
  const mockTasks = new Map();
  const recTask = {
    id: 'task-rec-1',
    project_id: 'proj-rec-1',
    owner_id: 'user-owner',
    title: 'Foundation',
    status: 'READY',
    version: 5,
    attempt_number: 2,
    brief_revision: 1,
    requirement_ids: [tsBrief.mandatoryIds[0]],
    target_files: ['package.json', 'backend/src/**']
  };
  mockTasks.set(recTask.id, { ...recTask });
  let mockReports = [];
  let mockReviews = [{ id: 'rv-2', report_id: 'rep-2', task_id: recTask.id, review_decision: 'CHANGES_REQUIRED' }];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.includes('/rest/v1/reports')) {
      return new Response(JSON.stringify(mockReports), { status: 200 });
    }
    if (u.includes('/rest/v1/reviews')) {
      return new Response(JSON.stringify(mockReviews), { status: 200 });
    }
    if (u.includes('/rest/v1/communication_events')) {
      mockEvents.push(body);
      return new Response(JSON.stringify([body]), { status: 201 });
    }
    if (u.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([{ id: 'proj-rec-1', status: 'PAUSED' }]), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/authorize_task_recovery_tx')) {
      const k = `${body.p_task_id}:${body.p_last_reviewed_attempt + 1}`;
      const existingByKey = Array.from(grantStore.values()).find((g) => g.idempotency_key === body.p_idempotency_key);
      if (existingByKey) {
        if (existingByKey.status === 'CONSUMED') return new Response(JSON.stringify({ message: 'RECOVERY_GRANT_ALREADY_CONSUMED' }), { status: 409 });
        if (existingByKey.status === 'CANCELLED') return new Response(JSON.stringify({ message: 'RECOVERY_GRANT_CANCELLED' }), { status: 409 });
        if (existingByKey.status === 'EXPIRED') return new Response(JSON.stringify({ message: 'RECOVERY_GRANT_EXPIRED' }), { status: 409 });
        return new Response(JSON.stringify({ grant: existingByKey, task: { ...recTask, target_files: body.p_target_files } }), { status: 200 });
      }
      if (grantStore.has(k) && grantStore.get(k).status === 'AUTHORIZED') {
        return new Response(JSON.stringify({ message: 'RECOVERY_GRANT_ALREADY_ACTIVE' }), { status: 409 });
      }
      const row = {
        id: `grant-${k}`,
        owner_id: body._uid || 'user-owner',
        project_id: body.p_project_id,
        task_id: body.p_task_id,
        brief_revision: body.p_brief_revision,
        last_reviewed_attempt: body.p_last_reviewed_attempt,
        authorized_attempt: body.p_last_reviewed_attempt + 1,
        scope_digest: body.p_scope_digest,
        proposed_target_files: body.p_target_files,
        idempotency_key: body.p_idempotency_key,
        status: 'AUTHORIZED'
      };
      grantStore.set(k, row);
      return new Response(JSON.stringify({ grant: row, task: { ...recTask, version: 6, target_files: body.p_target_files } }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/issue_task_recovery_grant')) {
      const k = `${body.p_task_id}:${body.p_last_reviewed_attempt + 1}`;
      if (grantStore.has(k) && grantStore.get(k).idempotency_key !== body.p_idempotency_key) {
        return new Response(JSON.stringify({ message: 'RECOVERY_GRANT_ALREADY_ACTIVE' }), { status: 409 });
      }
      if (!grantStore.has(k)) {
        grantStore.set(k, {
          id: `grant-${k}`,
          owner_id: body._uid || 'user-owner',
          project_id: body.p_project_id,
          task_id: body.p_task_id,
          brief_revision: body.p_brief_revision,
          last_reviewed_attempt: body.p_last_reviewed_attempt,
          authorized_attempt: body.p_last_reviewed_attempt + 1,
          scope_digest: body.p_scope_digest,
          idempotency_key: body.p_idempotency_key,
          status: 'AUTHORIZED'
        });
      }
      return new Response(JSON.stringify(grantStore.get(k)), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/consume_task_recovery_grant')) {
      const k = `${body.p_task_id}:${body.p_authorized_attempt}`;
      const g = grantStore.get(k);
      if (
        !g ||
        g.status !== 'AUTHORIZED' ||
        g.project_id !== body.p_project_id ||
        g.brief_revision !== body.p_brief_revision ||
        g.last_reviewed_attempt !== body.p_last_reviewed_attempt ||
        g.scope_digest !== body.p_scope_digest ||
        (init.headers && String(init.headers.Authorization || '').includes('wrong-user'))
      ) {
        return new Response(JSON.stringify({ message: 'RECOVERY_GRANT_NOT_FOUND_OR_REPLAYED_OR_MISMATCH' }), { status: 400 });
      }
      g.status = 'CONSUMED';
      return new Response(JSON.stringify(g), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks')) {
      return new Response(JSON.stringify([{ ...recTask, version: 6 }]), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const orch = new EngineOrchestrator({ fetchFn: mockFetch });
  const fakeSync = {
    claimTask: async (tid, ver) => ({ ok: true, task: { ...mockTasks.get(tid), version: ver + 1 } })
  };

  // (a) READY / Resume alone at attempt 2 without grant MUST block with 0 tokens / 0 debits
  const blockedRes = await orch.executeSingleTask({
    task: { ...recTask },
    lockKey: 'local',
    projectId: 'proj-rec-1',
    userId: 'user-owner',
    accessToken: 'tok-owner',
    sync: fakeSync,
    emitProgress: () => {},
    workspacePath: wsWorking,
    workspaceApproved: true,
    adapters: {
      runWorker: async () => { workerCalls += 1; throw new Error('Should not run without grant'); }
    },
    debitCreditsFn: async () => { debitCalls += 1; return { ok: true }; }
  });
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.ranWorker, false);
  assert.equal(blockedRes.tokensUsed, 0);
  assert.equal(workerCalls, 0);
  assert.equal(debitCalls, 0);
  assert.ok(mockEvents.some((e) => e.event_type === 'EXECUTION_BLOCKED'), 'EXECUTION_BLOCKED event must persist on max attempts');

  // (b) Saved unreviewed report at attempt 2 MUST be recovered BEFORE correction limit blocks!
  mockReports = [{ id: 'rep-unrev', task_id: recTask.id, attempt_number: 2, completion_status: 'READY_FOR_REVIEW', modified_files: [], implementation_summary: 'Verification-only recovery passed' }];
  const recoveredRes = await orch.executeSingleTask({
    task: { ...recTask },
    lockKey: 'local',
    projectId: 'proj-rec-1',
    userId: 'user-owner',
    accessToken: 'tok-owner',
    sync: fakeSync,
    emitProgress: () => {},
    workspacePath: wsWorking,
    workspaceApproved: true,
    adapters: {
      runWorker: async () => { workerCalls += 1; throw new Error('Should not rerun worker on saved report'); }
    },
    debitCreditsFn: async () => { debitCalls += 1; return { ok: true }; }
  });
  assert.equal(recoveredRes.blocked, false, 'Saved unreviewed report must reconcile before correction limit blocks');
  assert.equal(workerCalls, 0);
  mockReports = [];

  // (c) No-charge preflight + authorizeSingleRecoveryAttempt + replay/stale/unauthorized checks
  const preflight = await orch.preflightTaskRecovery({
    accessToken: 'tok-owner',
    userId: 'user-owner',
    projectId: 'proj-rec-1',
    task: recTask,
    briefSpec: tsBrief,
    workspacePath: wsWorking
  });
  assert.equal(preflight.requiresExplicitGrant, true);
  assert.equal(preflight.nextAuthorizedAttempt, 3);
  assert.equal(preflight.missingRequirementIds.length, 0);
  assert.equal(debitCalls, 0, 'Preflight must never charge credits');

  const authRes = await orch.authorizeSingleRecoveryAttempt({
    accessToken: 'tok-owner',
    userId: 'user-owner',
    projectId: 'proj-rec-1',
    task: recTask,
    briefSpec: tsBrief,
    workspacePath: wsWorking,
    reason: 'Scope reconciled after review'
  });
  assert.equal(authRes.ok, true);

  // Wrong-user consume attempt rejected (grant stays AUTHORIZED)
  const wrongUserConsume = await mockFetch('http://local/rest/v1/rpc/consume_task_recovery_grant', {
    method: 'POST',
    headers: { Authorization: 'Bearer wrong-user' },
    body: JSON.stringify({
      p_project_id: 'proj-rec-1',
      p_task_id: recTask.id,
      p_brief_revision: 1,
      p_last_reviewed_attempt: 2,
      p_authorized_attempt: 3,
      p_scope_digest: preflight.scopeDigest,
      p_execution_id: 'exec-wrong'
    })
  });
  assert.equal(wrongUserConsume.ok, false, 'Unauthorized user must not consume recovery grant');

  // Valid single consume succeeds once; replay fails immediately
  const validConsume = await mockFetch('http://local/rest/v1/rpc/consume_task_recovery_grant', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-owner' },
    body: JSON.stringify({
      p_project_id: 'proj-rec-1',
      p_task_id: recTask.id,
      p_brief_revision: 1,
      p_last_reviewed_attempt: 2,
      p_authorized_attempt: 3,
      p_scope_digest: preflight.scopeDigest,
      p_execution_id: 'exec-ok-1'
    })
  });
  assert.equal(validConsume.ok, true, 'Matching authorized grant must consume once');

  const replayConsume = await mockFetch('http://local/rest/v1/rpc/consume_task_recovery_grant', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-owner' },
    body: JSON.stringify({
      p_project_id: 'proj-rec-1',
      p_task_id: recTask.id,
      p_brief_revision: 1,
      p_last_reviewed_attempt: 2,
      p_authorized_attempt: 3,
      p_scope_digest: preflight.scopeDigest,
      p_execution_id: 'exec-replay'
    })
  });
  assert.equal(replayConsume.ok, false, 'Replayed consume of spent recovery grant must be rejected');

  // Verify scope digest changes on revision/attempt/target edits (stale request protection)
  const alteredDigest = buildRecoveryScopeDigest({
    projectId: 'proj-rec-1',
    taskId: recTask.id,
    briefRevision: 2,
    lastReviewedAttempt: 2,
    targetFiles: ['package.json', 'backend/src/**']
  });
  assert.notEqual(alteredDigest, preflight.scopeDigest, 'Scope digest must change when brief revision changes');
  console.log('PASS 8: Explicit single-use recovery authorization, unreviewed-report-first recovery, no-charge preflight, and replay/unauthorized guards passed.');

  // ---------------------------------------------------------------------------
  // 9. Windows command-line length guard + UI refusal honesty + Bridge preflight/authorize flow
  // ---------------------------------------------------------------------------
  assert.equal(quoteWindowsArg('simple'), 'simple');
  assert.equal(quoteWindowsArg('a b\\'), '"a b\\\\"');
  const hugePrompt = 'P'.repeat(50_301);
  const cmdEst = estimateWindowsCommandLineLength('C:\\Program Files\\Antigravity\\agy.exe', ['-p', hugePrompt, '--add-dir', 'C:\\tmp\\app']);
  assert.ok(cmdEst > 50_301, 'Command-line estimate must include exe, quoting, args, and NUL');
  const overBudget = checkAntigravityCliCommandBudget({
    agyExe: 'C:\\Program Files\\Antigravity\\agy.exe',
    prompt: hugePrompt,
    workspacePath: 'C:\\tmp\\app',
    printTimeoutSec: 60,
    platform: 'win32'
  });
  assert.equal(overBudget.ok, false, '50,301-char prompt must fail Windows command-line budget');
  assert.match(overBudget.reason || '', /Split this task/i);

  const okBudget = checkAntigravityCliCommandBudget({
    agyExe: 'C:\\Program Files\\Antigravity\\agy.exe',
    prompt: 'Short task prompt',
    workspacePath: 'C:\\tmp\\app',
    printTimeoutSec: 60,
    platform: 'win32'
  });
  assert.equal(okBudget.ok, true);

  // Verify project-workspace.js retry handler NEVER shows fake success when retryFailedTask refuses
  const uiTask = { id: 't-ui-blk', projectId: 'p-ui', attemptNumber: 2, status: 'Blocked', briefRevision: 2, targetFiles: ['package.json', 'backend/src/**'] };
  const uiState = { auth: { status: 'signed_in' }, tasks: [uiTask], projects: [{ id: 'p-ui', briefRevision: 2, folderRef: wsMismatch, approvedWorkspaceRef: wsMismatch }], activities: [] };
  const modalOpened = [];
  const toasts = [];
  const DevBridgeUi = {
    State: { get: () => uiState, update: async (fn) => fn(uiState) },
    AuthService: { ensureValidSession: async () => ({ ok: true, accessToken: 'tok-ui', userId: 'u-ui' }) },
    ConnectionService: { getBridgeUrl: () => null },
    UI: {
      toast: (msg, tone) => toasts.push({ msg, tone }),
      el: (tag, attrs, children) => ({ tag, attrs, children }),
      openModal: (cfg) => modalOpened.push(cfg),
      closeModal: () => {}
    }
  };
  const taskSvcCode = fs.readFileSync(path.join(REPO_ROOT, 'extension', 'js', 'services', 'task-service.js'), 'utf8');
  vm.runInNewContext(taskSvcCode, { window: { DevBridge: DevBridgeUi, crypto: globalThis.crypto, fetch: globalThis.fetch }, TextEncoder });
  const wsPageSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension', 'pages', 'project-workspace.js'), 'utf8');
  const retryBtnIdx = wsPageSrc.indexOf('disabled: failedTasks.length === 0');
  const onClickStart = wsPageSrc.indexOf('onClick:', retryBtnIdx);
  const onClickEnd = wsPageSrc.indexOf("'Retry / Recover Task'", onClickStart);
  assert.ok(onClickStart > 0 && onClickEnd > onClickStart, 'Workspace retry handler must exist');
  const retryBlock = wsPageSrc.slice(onClickStart, wsPageSrc.lastIndexOf('}', onClickEnd));
  const handler = vm.runInNewContext(`({${retryBlock}})`, {
    DevBridge: DevBridgeUi,
    failedTasks: [uiTask],
    toast: (msg, tone) => toasts.push({ msg, tone })
  });
  await handler.onClick();
  assert.equal(uiTask.status, 'Blocked', 'Refused retry must leave Blocked task untouched');
  assert.ok(!toasts.some((t) => /Marked .* Ready/i.test(t.msg)), 'Workspace handler must NEVER announce Ready when refused');

  // Verify LocalBridgeServer /v1/task/recovery/preflight + /authorize end-to-end with stubbed Supabase RPCs
  const bridgeStoreDir = path.join(tmpRoot, 'bridge-store');
  fs.mkdirSync(bridgeStoreDir, { recursive: true });
  const bridgeAuthCalls = [];
  const bridgeGrants = new Map();
  let bridgeTaskVersion = 5;
  let bridgeTargets = ['package.json', 'backend/src/**', 'database/**'];
  const bridgeFetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'u-e2e', email: 'e2e@example.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects?')) {
      return new Response(JSON.stringify([{ id: 'p-e2e', owner_id: 'u-e2e', name: 'E2E', description: 'Test', raw_features: tsBrief.rawFeatures, requirements: ['Build server'], brief_spec: tsBrief, brief_revision: 2, approved_workspace_ref: wsMismatch }]), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks?')) {
      return new Response(JSON.stringify([{ id: 't-e2e', project_id: 'p-e2e', owner_id: 'u-e2e', title: 'Foundation', instructions: 'Build server', status: 'BLOCKED', version: bridgeTaskVersion, attempt_number: 2, brief_revision: 2, target_files: bridgeTargets, requirement_ids: [tsBrief.mandatoryIds[0]] }]), { status: 200 });
    }
    if (u.includes('/rest/v1/reports?')) return new Response('[]', { status: 200 });
    if (u.includes('/rest/v1/reviews?')) {
      return new Response(JSON.stringify([{ id: 'rv-e2e', report_id: 'rep-2', review_decision: 'CHANGES_REQUIRED', review_summary: 'Mismatch layout' }]), { status: 200 });
    }
    if (u.includes('/rest/v1/task_recovery_grants?')) {
      return new Response(JSON.stringify(Array.from(bridgeGrants.values())), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/authorize_task_recovery_tx')) {
      if (body.p_expected_version !== bridgeTaskVersion) return new Response(JSON.stringify({ message: 'TASK_VERSION_CONFLICT' }), { status: 409 });
      if (body.p_approve_target_reconciliation) {
        bridgeTargets = body.p_target_files;
        bridgeTaskVersion += 1;
      }
      bridgeAuthCalls.push(body);
      const row = { id: 'g-e2e-1', status: 'AUTHORIZED', authorized_attempt: body.p_last_reviewed_attempt + 1, scope_digest: body.p_scope_digest, idempotency_key: body.p_idempotency_key };
      bridgeGrants.set(row.id, row);
      return new Response(JSON.stringify({ grant: row, task: { id: 't-e2e', version: bridgeTaskVersion, target_files: bridgeTargets } }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/cancel_task_recovery_grant')) {
      const row = bridgeGrants.get(body.p_grant_id);
      if (!row) return new Response(JSON.stringify({ message: 'NOT_FOUND' }), { status: 404 });
      row.status = 'CANCELLED';
      return new Response(JSON.stringify(row), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };
  const bridge = new CoreTestFixture({
    port: 0,
    storeDir: bridgeStoreDir,
    supabaseUrl: 'http://supabase.local',
    publishableKey: 'pub-local',
    fetchFn: bridgeFetch,
    allowedRoots: [tmpRoot]
  });
  const started = await bridge.start();
  try {
    const baseUrl = started.url;
    const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const chalRes = await fetch(`${baseUrl}/v1/pairing/challenge`, {
      method: 'POST',
      headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-e2e' }
    });
    const chal = await chalRes.json();
    assert.equal(chal.ok, true);
    const verRes = await fetch(`${baseUrl}/v1/pairing/verify`, {
      method: 'POST',
      headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-e2e', 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: chal.challengeId, nonce: chal.nonce })
    });
    const paired = await verRes.json();
    assert.equal(paired.ok, true);
    const pairedHeaders = (label) => ({
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer tok-e2e',
      'X-DevBridge-Pairing': paired.pairingToken,
      'X-DevBridge-Nonce': `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      'X-DevBridge-Timestamp': String(Date.now()),
      'Content-Type': 'application/json'
    });

    // Authorize project workspace before preflight cleanly (works cross-platform on Windows & Linux)
    const wsAuth9 = await fetch(`${baseUrl}/v1/workspace/authorize`, {
      method: 'POST',
      headers: pairedHeaders('ws9'),
      body: JSON.stringify({ approvedByUser: true, projectId: 'p-e2e', workspacePath: wsMismatch })
    });
    assert.equal(wsAuth9.status, 200);

    const preRes = await fetch(`${baseUrl}/v1/task/recovery/preflight`, {
      method: 'POST',
      headers: pairedHeaders('pre'),
      body: JSON.stringify({
        userId: 'u-e2e',
        projectId: 'p-e2e',
        taskId: 't-e2e',
        workspacePath: wsMismatch,
        proposedTargetFiles: ['package.json', 'src/**', 'backend/src/**']
      })
    });
    const preData = await preRes.json();
    assert.equal(preRes.status, 200);
    assert.equal(preData.noCharge, true);
    assert.equal(preData.zeroWorkers, true);
    assert.equal(preData.targetReconciliationRequired, true);
    assert.equal(preData.currentLayoutCheck.mode, 'reconciled_mismatch');
    assert.equal(bridgeAuthCalls.length, 0, 'Preflight must never issue grants');

    // Authorize WITHOUT explicit consent must fail 400
    const noConsentRes = await fetch(`${baseUrl}/v1/task/recovery/authorize`, {
      method: 'POST',
      headers: pairedHeaders('noconsent'),
      body: JSON.stringify({
        projectId: 'p-e2e',
        taskId: 't-e2e',
        expectedVersion: preData.taskVersion,
        briefRevision: preData.briefRevision,
        lastReviewedAttempt: preData.currentAttempt,
        scopeDigest: preData.scopeDigest,
        userConfirmedBillableAttempt: false
      })
    });
    assert.equal(noConsentRes.status, 400);

    // Authorize WITH consent and approved target reconciliation succeeds and requires manual Resume
    const okAuthRes = await fetch(`${baseUrl}/v1/task/recovery/authorize`, {
      method: 'POST',
      headers: pairedHeaders('auth'),
      body: JSON.stringify({
        projectId: 'p-e2e',
        taskId: 't-e2e',
        expectedVersion: preData.taskVersion,
        briefRevision: preData.briefRevision,
        lastReviewedAttempt: preData.currentAttempt,
        scopeDigest: preData.scopeDigest,
        proposedTargetFiles: ['package.json', 'src/**', 'backend/src/**'],
        approveTargetReconciliation: true,
        userConfirmedBillableAttempt: true
      })
    });
    const okAuthData = await okAuthRes.json();
    assert.equal(okAuthRes.status, 200);
    assert.equal(okAuthData.requiresManualResume, true);
    assert.deepEqual(bridgeTargets, ['package.json', 'src/**', 'backend/src/**']);

    // Cancel grant cleanly
    const cancelRes = await fetch(`${baseUrl}/v1/task/recovery/cancel`, {
      method: 'POST',
      headers: pairedHeaders('cancel'),
      body: JSON.stringify({ grantId: okAuthData.grant.id })
    });
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json()).grant.status, 'CANCELLED');
  } finally {
    await bridge.stop();
  }
  console.log('PASS 9: Windows command-line budget guard, UI refusal honesty, and end-to-end bridge recovery workflow passed.');

  // 10. All 6 CampusBite-0262e6e recovery regressions:
  // (a) reviews ordered by review_timestamp.desc,id.desc + error payloads rejected cleanly (never .map on error object)
  // (b) folderRef / approved_workspace_ref resolution + auto-suggested reconciled targets (excluding data/**)
  // (c) BLOCKED/FAILED tasks selected by scheduler ONLY when active grant or unreviewed report exists; children wait without false deadlock
  // (d) fresh per-confirmation consent keys on modal re-open / expiry while deduplicating double-click inside modal
  // (e) pre-claim Windows command-line manifest check prevents atomic grant consumption on overflow
  fs.mkdirSync(path.join(wsMismatch, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(wsMismatch, 'scripts', 'build.js'), 'console.log("build");\n', 'utf8');
  fs.mkdirSync(path.join(wsMismatch, 'test'), { recursive: true });
  fs.writeFileSync(path.join(wsMismatch, 'test', 'app.test.js'), 'console.log("ok");\n', 'utf8');
  fs.mkdirSync(path.join(wsMismatch, 'data'), { recursive: true });
  fs.writeFileSync(path.join(wsMismatch, 'data', 'app.sqlite'), 'SQLite format 3', 'utf8');

  // 10a: Scheduler selection rules (never auto-grants BLOCKED/FAILED without active grant or unreviewed report)
  const blkNoGrant = { id: 'blk-1', task_key: 'T_BLK', status: 'BLOCKED', attempt_number: 2 };
  const fldNoGrant = { id: 'fld-1', task_key: 'T_FLD', status: 'FAILED', attempt_number: 2 };
  const childOfBlk = { id: 'child-1', task_key: 'T_CHILD', status: 'READY', depends_on: ['T_BLK'] };
  const schedWithoutGrant = selectRunnableTaskBatch([blkNoGrant, fldNoGrant, childOfBlk], 2);
  assert.equal(schedWithoutGrant.batch.length, 0, 'Must never auto-run BLOCKED or FAILED without active grant/unreviewed report');
  assert.equal(schedWithoutGrant.deadlockedTasks.length, 0, 'Dependent of BLOCKED task must wait cleanly without premature deadlock');
  assert.equal(schedWithoutGrant.waitingOnDependencies.length, 1);

  const schedWithGrant = selectRunnableTaskBatch([blkNoGrant, childOfBlk], 2, {
    authorizedRecoveryTaskIds: new Set(['blk-1'])
  });
  assert.deepEqual(schedWithGrant.batch.map((t) => t.id), ['blk-1'], 'Authorized recovery grant makes BLOCKED task runnable');
  assert.equal(schedWithGrant.deadlockedTasks.length, 0);
  assert.equal(schedWithGrant.waitingOnDependencies.length, 1);

  const schedWithUnreviewed = selectRunnableTaskBatch([fldNoGrant, childOfBlk], 2, {
    unreviewedReportTaskIds: new Set(['fld-1'])
  });
  assert.deepEqual(schedWithUnreviewed.batch.map((t) => t.id), ['fld-1'], 'Unreviewed report makes FAILED task runnable for verification/review reuse');

  // 10b: Pre-claim Windows command-line budget check with manifest runs BEFORE atomic grant consumption
  const wsManifestOverflow = path.join(tmpRoot, 'ws-manifest-overflow');
  fs.mkdirSync(path.join(wsManifestOverflow, 'src', 'components'), { recursive: true });
  for (let i = 0; i < 30; i += 1) {
    fs.writeFileSync(
      path.join(wsManifestOverflow, 'src', 'components', `${'feature_module_'.repeat(3)}${i}.js`),
      `export const mod${i} = ${i};\n`,
      'utf8'
    );
  }
  const largeBrief = parseProjectBrief({
    projectId: 'proj-over',
    name: 'Overflow',
    description: 'Large manifest overflow check',
    rawFeatures: `- ${'R'.repeat(27500)}`,
    revision: 2
  });
  const bigTask = {
    id: 'task-over-1',
    project_id: 'proj-over',
    title: 'Big manifest task',
    instructions: 'Implement all modules safely',
    status: 'BLOCKED',
    version: 3,
    attempt_number: 2,
    brief_revision: 2,
    target_files: ['src/**'],
    requirement_ids: [largeBrief.mandatoryIds[0]]
  };
  let preClaimAtomicCalls = 0;
  let pausedPayload = null;
  const overOrch = new EngineOrchestrator({
    fetchFn: async () => {
      throw new Error('offline fixture only');
    }
  });
  overOrch.rest = async (_tok, route) => {
    if (String(route).includes('claim_task_with_recovery_grant')) {
      preClaimAtomicCalls += 1;
      return { ok: true, data: { task: { ...bigTask, status: 'CLAIMED', version: 4 } } };
    }
    if (String(route).includes('/rest/v1/reviews?')) {
      if (String(route).includes('order=')) {
        assert.ok(String(route).includes('order=review_timestamp.desc,id.desc'), `Unexpected reviews ordering: ${route}`);
        return { ok: true, data: [{ review_summary: 'Needs fix', requested_corrections: ['C'.repeat(400)] }] };
      }
      return { ok: true, data: [] };
    }
    return { ok: true, data: [] };
  };
  overOrch.pauseProjectOnBlockingFailure = async (_t, _u, _p, msg, _tid, meta) => {
    pausedPayload = { msg, meta };
  };
  const noCliBudgetCheck = validateWorkerCommandBudgetForTask({
    task: bigTask,
    briefSpec: largeBrief,
    workspacePath: wsManifestOverflow,
    attemptNumber: 3,
    antigravityExecutable: path.join(tmpRoot, 'nonexistent-agy.exe')
  });
  assert.equal(typeof noCliBudgetCheck.cliAvailable, 'boolean', 'Budget helper reports cliAvailable without throwing');
  if (process.platform === 'win32') {
    assert.equal(noCliBudgetCheck.ok, false, 'Manifest + large brief must fail Windows CLI budget before claim');
    const preClaimOut = await overOrch.executeSingleTask({
      lockKey: 'u:proj-over',
      userId: 'u',
      accessToken: 'tok',
      projectId: 'proj-over',
      project: {
        id: 'proj-over',
        name: 'Overflow',
        description: 'Large manifest overflow check',
        brief_spec: largeBrief,
        brief_revision: 2
      },
      workspacePath: wsManifestOverflow,
      task: bigTask,
      stepTimeoutMs: 600_000,
      remainingProjectMs: 600_000,
      sync: {},
      debitCreditsFn: async () => ({ ok: true, balance: 1000 }),
      emitProgress: () => {},
      adapters: {
        runWorker: async () => {
          throw new Error('must never spawn worker when pre-claim budget overflows');
        }
      }
    });
    assert.equal(preClaimOut.blocked, true);
    assert.equal(preClaimAtomicCalls, 0, 'Pre-claim budget failure MUST NOT consume recovery grant');
    assert.equal(pausedPayload?.meta?.reasonCode, 'WORKER_COMMAND_LINE_TOO_LONG');
  }

  // 10c: Bridge preflight auto-suggests layout targets using folderRef/approved_workspace_ref, excludes data/**,
  // rejects unsafe/data/** targets, rejects reviews HTTP error payloads cleanly, and UI mints fresh consent keys!
  const store10c = path.join(tmpRoot, 'bridge-store-10c');
  fs.mkdirSync(store10c, { recursive: true });
  const observedReviewsQueries = [];
  let simulateReviewsColumnError = true;
  let b10cTargets = ['package.json', 'backend/src/**', 'database/**'];
  let b10cVersion = 1;
  const authKeysSeen = [];
  const fetch10c = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'u-10c', email: '10c@example.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects?')) {
      return new Response(
        JSON.stringify([
          {
            id: 'p-10c',
            owner_id: 'u-10c',
            name: '10c App',
            description: 'Layout mismatch app',
            raw_features: tsBrief.rawFeatures,
            requirements: ['Build server'],
            brief_spec: tsBrief,
            brief_revision: 2,
            approved_workspace_ref: wsMismatch
          }
        ]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/tasks?')) {
      return new Response(
        JSON.stringify([
          {
            id: 't-10c',
            project_id: 'p-10c',
            owner_id: 'u-10c',
            title: 'Foundation',
            instructions: 'Build server',
            status: 'BLOCKED',
            version: b10cVersion,
            attempt_number: 2,
            brief_revision: 2,
            target_files: b10cTargets,
            requirement_ids: [tsBrief.mandatoryIds[0]]
          }
        ]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/reports?')) {
      return new Response(
        JSON.stringify([
          {
            id: 'rep-10c-2',
            task_id: 't-10c',
            attempt_number: 2,
            completion_status: 'READY_FOR_REVIEW',
            passed_tests: 17,
            failed_tests: 0
          }
        ]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/reviews?')) {
      observedReviewsQueries.push(u);
      assert.ok(!u.includes('created_at'), `reviews query must never order by created_at: ${u}`);
      if (simulateReviewsColumnError) {
        return new Response(JSON.stringify({ code: '42703', message: 'column reviews.broken does not exist' }), { status: 400 });
      }
      return new Response(
        JSON.stringify([
          {
            id: 'rv-10c-2',
            report_id: 'rep-10c-2',
            review_decision: 'CHANGES_REQUIRED',
            review_summary: 'Layout mismatch',
            review_timestamp: new Date().toISOString()
          }
        ]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/task_recovery_grants')) {
      return new Response('[]', { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/authorize_task_recovery_tx')) {
      if (body.p_approve_target_reconciliation) {
        b10cTargets = body.p_target_files;
        b10cVersion += 1;
      }
      authKeysSeen.push(body.p_idempotency_key);
      const row = { id: 'g-10c-1', status: 'AUTHORIZED', authorized_attempt: 3, scope_digest: body.p_scope_digest, idempotency_key: body.p_idempotency_key };
      return new Response(JSON.stringify({ grant: row, task: { id: 't-10c', version: b10cVersion, target_files: b10cTargets } }), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };
  const bridge10c = new CoreTestFixture({
    port: 0,
    storeDir: store10c,
    supabaseUrl: 'http://supabase.local',
    publishableKey: 'pub-local',
    fetchFn: fetch10c,
    allowedRoots: [tmpRoot]
  });
  const started10c = await bridge10c.start();
  try {
    const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const pairChal = await (await fetch(`${started10c.url}/v1/pairing/challenge`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-10c' } })).json();
    const pairOk = await (await fetch(`${started10c.url}/v1/pairing/verify`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-10c', 'Content-Type': 'application/json' }, body: JSON.stringify({ challengeId: pairChal.challengeId, nonce: pairChal.nonce }) })).json();
    const hdrs10c = (lbl) => ({
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer tok-10c',
      'X-DevBridge-Pairing': pairOk.pairingToken,
      'X-DevBridge-Nonce': `${lbl}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      'X-DevBridge-Timestamp': String(Date.now()),
      'Content-Type': 'application/json'
    });

    // Preflight BEFORE workspace authorization must fail 403 WORKSPACE_NOT_AUTHORIZED
    const unauthPre = await fetch(`${started10c.url}/v1/task/recovery/preflight`, {
      method: 'POST',
      headers: hdrs10c('unauthpre'),
      body: JSON.stringify({ userId: 'u-10c', projectId: 'p-10c', taskId: 't-10c', workspacePath: wsMismatch })
    });
    assert.equal(unauthPre.status, 403);
    assert.equal((await unauthPre.json()).code, 'WORKSPACE_NOT_AUTHORIZED');

    // Authorize project workspace cleanly for paired user before preflight
    const authWs10c = await fetch(`${started10c.url}/v1/workspace/authorize`, {
      method: 'POST',
      headers: hdrs10c('ws10c'),
      body: JSON.stringify({ approvedByUser: true, projectId: 'p-10c', workspacePath: wsMismatch })
    });
    assert.equal(authWs10c.status, 200);

    // Load extension ProjectService + TaskService inside VM sandbox
    const uiNodes = [];
    let currentModal = null;
    const toasts = [];
    const extState = {
      auth: { status: 'signed_in', user: { id: 'u-10c', email: '10c@example.com' } },
      projects: [
        {
          id: 'p-10c',
          name: '10c App',
          folderRef: wsMismatch,
          briefRevision: 2
        }
      ],
      tasks: [
        {
          id: 't-10c',
          projectId: 'p-10c',
          title: 'Foundation',
          status: 'Blocked',
          attemptNumber: 2,
          briefRevision: 2,
          version: 1,
          targetFiles: ['package.json', 'backend/src/**', 'database/**']
        }
      ],
      activities: []
    };
    const sandbox = {
      window: null,
      fetch: (u, init = {}) =>
        fetch(u, {
          ...init,
          headers: { Origin: EXT_ORIGIN, ...(init.headers || {}) }
        }),
      crypto: globalThis.crypto,
      TextEncoder: globalThis.TextEncoder,
      DevBridge: {
        Config: {
          NATIVE_HOST_NAME: 'com.devbridge.ai.host',
          SUPABASE: { URL: 'http://supabase.local', PUBLISHABLE_KEY: 'pub-local' }
        },
        BackendService: {
          taskRecoveryPreflight: async (token, params) => {
            const res = await bridge10c.dispatch('task.recovery.preflight', params, {
              transport: 'native-messaging',
              accessToken: token,
              origin: EXT_ORIGIN
            });
            return res;
          },
          taskRecoveryAuthorize: async (token, params) => {
            const res = await bridge10c.dispatch('task.recovery.authorize', params, {
              transport: 'native-messaging',
              accessToken: token,
              origin: EXT_ORIGIN
            });
            return res;
          }
        },
        State: {
          get: () => extState,
          update: async (fn) => {
            fn(extState);
            return extState;
          }
        },
        AuthService: {
          ensureValidSession: async () => ({ ok: true, userId: 'u-10c', accessToken: 'tok-10c', email: '10c@example.com' })
        },
        ConnectionService: {
          getActivePairing: () => ({ pairingToken: pairOk.pairingToken, userId: 'u-10c' })
        },
        UI: {
          el: (tag, props = {}, children = []) => {
            const node = { tag, ...props, children: Array.isArray(children) ? children : [children] };
            uiNodes.push(node);
            return node;
          },
          openModal: (m) => {
            currentModal = m;
          },
          closeModal: () => {
            currentModal = null;
          },
          toast: (msg, type) => {
            toasts.push({ msg, type });
          }
        }
      }
    };
    sandbox.window = sandbox;
    vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, 'extension', 'js', 'services', 'task-service.js'), 'utf8'), sandbox);

    // 1. Reviews HTTP 400 error MUST fail closed cleanly (NEVER .map on error payload)
    const errPre = await sandbox.DevBridge.TaskService.preflightTaskRecovery('t-10c');
    assert.equal(errPre.ok, false);
    assert.equal(errPre.code, 'CLOUD_READ_FAILED');
    assert.ok(observedReviewsQueries.some((q) => q.includes('order=review_timestamp.desc,id.desc')));

    // 2. Healthy reviews response: default preflight uses folderRef/approved_workspace_ref, detects mismatch,
    // suggests dynamic target_files excluding data/**, AND enforces WORKSPACE_BINDING_MISMATCH + modal Re-run Preflight!
    simulateReviewsColumnError = false;
    const badWsPre = await fetch(`${started10c.url}/v1/task/recovery/preflight`, {
      method: 'POST',
      headers: hdrs10c('badbind'),
      body: JSON.stringify({ userId: 'u-10c', projectId: 'p-10c', taskId: 't-10c', workspacePath: wsManifestOverflow })
    });
    assert.equal(badWsPre.status, 409);
    assert.equal((await badWsPre.json()).code, 'WORKSPACE_BINDING_MISMATCH');

    const modalOpen1 = await sandbox.DevBridge.TaskService.openRecoveryModal('t-10c', sandbox.DevBridge.UI);
    assert.equal(modalOpen1.ok, true);
    assert.equal(modalOpen1.preflight.currentLayoutCheck.mode, 'reconciled_mismatch');
    assert.equal(modalOpen1.preflight.targetReconciliationRequired, true);
    assert.ok(modalOpen1.preflight.proposedTargetFiles.includes('src/**'));
    assert.ok(!modalOpen1.preflight.proposedTargetFiles.some((p) => /(?:^|\/)data(?:\/|$)/i.test(p)), 'Must exclude runtime data/**');

    // Editing targets to include runtime data/** is rejected cleanly via bridge preflight
    const badDataPre = await fetch(`${started10c.url}/v1/task/recovery/preflight`, {
      method: 'POST',
      headers: hdrs10c('baddata'),
      body: JSON.stringify({
        userId: 'u-10c',
        projectId: 'p-10c',
        taskId: 't-10c',
        proposedTargetFiles: ['package.json', 'data/**']
      })
    });
    assert.equal(badDataPre.status, 400);
    assert.equal((await badDataPre.json()).code, 'RUNTIME_DATA_TARGET_FORBIDDEN');

    // Double-clicking inside modal sends same idempotency key; re-opening modal mints a FRESH key.
    // First confirm blocked/unverified readiness honestly keeps Authorize disabled.
    for (const box of uiNodes.filter((n) => n.type === 'checkbox')) {
      box.onChange({ target: { checked: true } });
    }
    const authBtnBlocked = currentModal.footerButtons[1];
    assert.equal(authBtnBlocked.disabled, true, 'Authorize must stay disabled when readiness is blocked or unverified');

    // Now simulate verified readiness on the test modal fixture to verify idempotency key minting.
    const origPreflightFn = sandbox.DevBridge.TaskService.preflightTaskRecovery.bind(sandbox.DevBridge.TaskService);
    sandbox.DevBridge.TaskService.preflightTaskRecovery = async (tid, opts) => {
      const res = await origPreflightFn(tid, opts);
      if (res && res.ok) {
        return { ...res, readiness: { ...(res.readiness || {}), ready: true, canAuthorizeRecovery: true, blockingReasons: [], recommendedActions: [] } };
      }
      return res;
    };
    uiNodes.length = 0;
    await sandbox.DevBridge.TaskService.openRecoveryModal('t-10c', sandbox.DevBridge.UI);
    for (const box of uiNodes.filter((n) => n.type === 'checkbox')) {
      box.onChange({ target: { checked: true } });
    }
    const authBtn1 = currentModal.footerButtons[1];
    assert.equal(authBtn1.disabled, false);
    await authBtn1.onClick();
    assert.equal(authKeysSeen.length, 1);

    uiNodes.length = 0;
    await sandbox.DevBridge.TaskService.openRecoveryModal('t-10c', sandbox.DevBridge.UI);
    for (const box of uiNodes.filter((n) => n.type === 'checkbox')) {
      box.onChange({ target: { checked: true } });
    }
    await currentModal.footerButtons[1].onClick();
    assert.equal(authKeysSeen.length, 2);
    assert.notEqual(authKeysSeen[0], authKeysSeen[1], 'Fresh modal confirmation must mint a fresh consent idempotency key');
  } finally {
    await bridge10c.stop();
  }
  console.log('PASS 10: Complete recovery regressions (ordering, folderRef, manifest budget, scheduler grant reachability, fresh consent keys) passed.');

  // 11. Additional Priority 3 & 4 offline regressions:
  // (a) Failed/malformed evidence reads in executeSingleTask stop immediately without claim or worker
  const failReadOrch = new EngineOrchestrator({
    fetchFn: async () => {
      throw new Error('offline fixture');
    }
  });
  let pausedEvidenceCode = null;
  let workerRanOnBadRead = false;
  failReadOrch.rest = async (_t, route) => {
    if (String(route).includes('/rest/v1/reports?')) return { ok: false, status: 500, data: { message: 'db timeout' } };
    if (String(route).includes('/rest/v1/reviews?')) return { ok: true, data: [] };
    return { ok: true, data: [] };
  };
  failReadOrch.pauseProjectOnBlockingFailure = async (_t, _u, _p, _m, _tid, meta) => {
    pausedEvidenceCode = meta?.reasonCode;
  };
  const badReadOut = await failReadOrch.executeSingleTask({
    lockKey: 'u:p-badread',
    userId: 'u',
    accessToken: 'tok',
    projectId: 'p-badread',
    workspacePath: wsMismatch,
    task: { id: 't-br', title: 'Read fail', status: 'BLOCKED', version: 2, attempt_number: 2, brief_revision: 2 },
    stepTimeoutMs: 600_000,
    remainingProjectMs: 600_000,
    sync: {},
    debitCreditsFn: async () => ({ ok: true, balance: 1000 }),
    emitProgress: () => {},
    adapters: {
      runWorker: async () => {
        workerRanOnBadRead = true;
        throw new Error('must not run');
      }
    }
  });
  assert.equal(badReadOut.blocked, true);
  assert.equal(workerRanOnBadRead, false);
  assert.equal(pausedEvidenceCode, 'CLOUD_EVIDENCE_READ_FAILED');

  // (b) Unavailable CLI for real worker throws structured ANTIGRAVITY_CLI_UNAVAILABLE while preserving verification-only recovery
  const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
  const wsNoCli = path.join(tmpRoot, 'ws-no-cli');
  fs.mkdirSync(wsNoCli, { recursive: true });
  fs.writeFileSync(path.join(wsNoCli, 'calc.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
  const missingCliPath = path.join(tmpRoot, 'missing-agy-dir', 'agy-none.exe');
  const origAgyEnv = process.env.DEVBRIDGE_AGY_PATH;
  delete process.env.DEVBRIDGE_AGY_PATH;
  try {
    const adapterMissingCli = createRealEngineAdapters({
      storeDir: path.join(tmpRoot, 'store-nocli'),
      antigravityExecutable: missingCliPath,
      workspaceGuard: { allowedRoots: [tmpRoot] }
    });
    const baseContBudget = validateWorkerCommandBudgetForTask({
      task: { id: 't-cont', title: 'Continuation', instructions: 'Resume work', target_files: ['calc.js'] },
      workspacePath: wsNoCli,
      attemptNumber: 2,
      antigravityExecutable: missingCliPath
    });
    const contBudget = validateWorkerCommandBudgetForTask({
      task: { id: 't-cont', title: 'Continuation', instructions: 'Resume work', target_files: ['calc.js'] },
      workspacePath: wsNoCli,
      attemptNumber: 2,
      conversationId: 'conv-1234-5678',
      changedFilesHint: ['calc.js'],
      partialSummaryHint: 'H'.repeat(80),
      divideRecommended: true,
      stepTimeoutMs: 120_000,
      antigravityExecutable: missingCliPath
    });
    assert.ok(contBudget.prompt.includes('H'.repeat(80)));
    assert.ok(contBudget.prompt.includes('Previous turn already created/updated: calc.js'));
    assert.ok(contBudget.prompt.includes('Turn time slice ~120s'));
    assert.ok(contBudget.estimatedLength > baseContBudget.estimatedLength, 'Continuation & diagnostic flags must count toward command budget');

    if (!contBudget.cliAvailable) {
      await assert.rejects(
        () =>
          adapterMissingCli.runWorker({
            userId: 'u-nocli',
            projectId: 'p-nocli',
            task: { id: 't-nocli', task_key: 'TNC', title: 'Build', instructions: 'Build calc' },
            workspacePath: wsNoCli,
            attemptNumber: 1,
            workspaceApproved: true
          }),
        (err) => err && err.code === 'ANTIGRAVITY_CLI_UNAVAILABLE'
      );
    }
  } finally {
    if (origAgyEnv !== undefined) process.env.DEVBRIDGE_AGY_PATH = origAgyEnv;
  }

  console.log('PASS 11: Evidence-read fail-closed, continuation budget overhead, workspace auth guards & unavailable CLI passed.');

  // 12. b88e8e7 Review Regressions: approved_task_version binding, diagnostic headroom & optional omission,
  // all 12 corrections preserved in exact order, and CLOUD_EVIDENCE_READ_FAILED vs empty 200 [].
  const { buildAntigravityWorkerLaunchCommand, MAX_VERIFICATION_FAILURE_HINT_CHARS } = await import('../dist/src/bridge/real-engine-adapters.js');
  const twelveCorr = Array.from({ length: 12 }, (_, i) => `Correction-${i + 1}!`);
  const launchBaseTask = {
    title: 'Recovery Launch Check',
    instructions: 'x',
    requested_corrections: twelveCorr
  };
  const baseLaunchCheck = validateWorkerCommandBudgetForTask({
    task: launchBaseTask,
    workspacePath: wsNoCli,
    attemptNumber: 3,
    stepTimeoutMs: 600_000,
    antigravityExecutable: process.execPath,
    platform: 'win32'
  });
  launchBaseTask.instructions += 'y'.repeat(Math.max(0, 29990 - baseLaunchCheck.estimatedLength));
  const reservedCheck = validateWorkerCommandBudgetForTask({
    task: launchBaseTask,
    workspacePath: wsNoCli,
    attemptNumber: 3,
    stepTimeoutMs: 600_000,
    antigravityExecutable: process.execPath,
    platform: 'win32'
  });
  assert.equal(reservedCheck.ok, true);
  let prevIdx = -1;
  for (const c of twelveCorr) {
    const idx = reservedCheck.prompt.indexOf(c);
    assert.ok(idx > prevIdx, `Expected ${c} in order in worker prompt`);
    prevIdx = idx;
  }
  // Real diagnostic with quotes/backslashes that exceeds 320-char unescaped headroom omits ONLY optional diagnostic
  const heavyDiag = ('\\"').repeat(MAX_VERIFICATION_FAILURE_HINT_CHARS);
  const launchedWithHeavyDiag = buildAntigravityWorkerLaunchCommand({
    agyExe: process.execPath,
    title: launchBaseTask.title,
    instructions: launchBaseTask.instructions,
    workspacePath: wsNoCli,
    attemptNumber: 3,
    existingFiles: [],
    requestedCorrections: twelveCorr,
    verificationFailureHint: heavyDiag,
    reserveDiagnosticSpace: false,
    stepTimeoutMs: 600_000,
    platform: 'win32'
  });
  assert.equal(launchedWithHeavyDiag.ok, true, 'Escaped optional diagnostic must omit only itself and keep command valid');
  for (const c of twelveCorr) {
    assert.ok(launchedWithHeavyDiag.prompt.includes(c), `All 12 required corrections preserved even if optional diagnostic omitted: ${c}`);
  }
  console.log('PASS 12: 12-correction order preservation, reserved diagnostic headroom, and optional diagnostic omission passed.');
  console.log('CAMPUSBITE_ARCH_REGRESSION: ALL 12 GROUPS PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

