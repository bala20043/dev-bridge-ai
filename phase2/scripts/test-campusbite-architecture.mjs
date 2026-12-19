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
  runDeterministicWorkspaceVerification
} = await import('../dist/src/bridge/real-engine-adapters.js');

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

  console.log('CAMPUSBITE_ARCH_REGRESSION: ALL 4 GROUPS PASSED');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

