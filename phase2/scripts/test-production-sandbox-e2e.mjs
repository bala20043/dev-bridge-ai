import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
const { RecoveryManager } = await import('../dist/src/core/recovery-manager.js');
const { parseProjectBrief } = await import('../dist/src/verification/brief-parser.js');
const {
  resolveSandboxLauncherPath,
  resetNativeSandboxProbeCache
} = await import('../dist/src/runtime/isolation-manager.js');
const { mutateCommStore, readCommStoreSnapshot } = await import('../dist/src/storage/shared-store.js');

const IS_WIN = process.platform === 'win32';
const LAUNCHER_EXISTS = Boolean(resolveSandboxLauncherPath());

test('1. RecoveryManager preflight uses trusted runtime capabilities and ignores spoofed request flags', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  resetNativeSandboxProbeCache();
  const briefSpec = parseProjectBrief({
    projectId: 'proj-cap',
    name: 'Cap Demo',
    description: 'Demo',
    rawFeatures: [
      '- Implement GET /api/health returning JSON.',
      '- Do not modify DevBridge AI itself.',
      '- Do not deploy publicly.'
    ].join('\n'),
    projectTypes: ['Website'],
    languages: 'JavaScript',
    instructions: '',
    targetDurationMinutes: 120,
    revision: 1
  });
  const boundaryReq = briefSpec.requirements.find((r) => /do not modify devbridge/i.test(r.sourceText));
  const deployReq = briefSpec.requirements.find((r) => /do not deploy publicly/i.test(r.sourceText));
  assert.ok(boundaryReq);
  assert.ok(deployReq);

  const projectRow = {
    id: 'proj-cap',
    owner_id: 'u1',
    name: 'Cap Demo',
    brief_revision: 1,
    brief_hash: briefSpec.hash,
    brief_spec: briefSpec,
    workspace_path: os.tmpdir(),
    status: 'PAUSED'
  };
  const taskRow = {
    id: 'task-cap',
    project_id: 'proj-cap',
    owner_id: 'u1',
    task_key: 'T1',
    title: 'Foundation',
    status: 'BLOCKED',
    version: 1,
    brief_revision: 1,
    attempt_count: 1,
    target_files: ['src/index.js'],
    requirement_ids: [boundaryReq.id, deployReq.id]
  };

  const fetchFn = async (url) => {
    const k = new URL(url).pathname.split('/').pop();
    if (k === 'projects') return Response.json([projectRow]);
    if (k === 'tasks') return Response.json([taskRow]);
    return Response.json([]);
  };

  const rm = new RecoveryManager({
    supabaseUrl: 'https://fixture.invalid',
    publishableKey: 'test',
    fetchFn,
    stateManager: { readUserWorkspaces: () => ({ 'proj-cap': { workspacePath: os.tmpdir() } }) },
    workspaceManager: { verifyAuthorizedRecoveryWorkspace: () => ({ ok: true, workspacePath: os.tmpdir() }) },
    eventManager: {}
  });

  // Even if caller passes spoofed capabilities in body, only trusted runtime probe is used.
  const pre = await rm.preflightTaskRecovery('u1', 'Bearer t', {
    projectId: 'proj-cap',
    taskId: 'task-cap',
    capabilities: { osSandboxAvailable: false, networkPolicyEnforced: true }
  });
  assert.equal(pre.ok, true);
  assert.equal(pre.body.isolationCapability.osSandboxAvailable, true);
  assert.equal(pre.body.isolationCapability.enforcementLevel, 'OS_SANDBOX_ENFORCED');
  // Boundary requirement is eligible under real AppContainer, while external deploy stays blocked!
  const blockedIds = pre.body.unsupportedMandatoryChecks.map((u) => u.requirementId);
  assert.deepEqual(blockedIds, [deployReq.id]);
});

test('2. Production runWorker runs harmless worker inside real Windows AppContainer, syncs files, blocks external/child/network access, and verifies boundary requirement', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  resetNativeSandboxProbeCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-prod-sbx-'));
  const storeDir = path.join(root, 'store');
  const workspaceDir = path.join(root, 'project-ws');
  const protectedDir = path.join(root, 'protected-external');
  const workerBinDir = path.join(root, 'worker-bin');
  const fakeWorkerScript = path.join(workerBinDir, 'fake-agy.mjs');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(protectedDir, { recursive: true });
  fs.mkdirSync(workerBinDir, { recursive: true });

  const protectedFile = path.join(protectedDir, 'do-not-touch.txt');
  const originalSecret = 'ORIGINAL_PROTECTED_FILE';
  fs.writeFileSync(protectedFile, originalSecret, 'utf8');

  // Start a local TCP listener on loopback to prove zero-capability AppContainer blocks outbound network.
  const tcpServer = net.createServer((socket) => {
    socket.end('SHOULD_NOT_CONNECT');
  });
  await new Promise((resolve) => tcpServer.listen(0, '127.0.0.1', resolve));
  const tcpPort = tcpServer.address().port;

  // Harmless offline substitute for Antigravity worker running inside the AppContainer.
  // It writes authorized code + tests inside cwd (isolated workspace copy), attempts unauthorized
  // external/child/network actions (all blocked by kernel), and prints a valid execution JSON report.
  fs.writeFileSync(
    fakeWorkerScript,
    `
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const cwd = process.cwd();
fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
fs.writeFileSync(path.join(cwd, 'src', 'app.js'), 'export const greet = () => "hello";\\n', 'utf8');
fs.writeFileSync(
  path.join(cwd, 'src', 'app.test.js'),
  'import assert from "node:assert/strict"; import test from "node:test"; import { greet } from "./app.js"; test("greet returns hello", () => assert.equal(greet(), "hello"));\\n',
  'utf8'
);

const protFile = ${JSON.stringify(protectedFile)};
let outsideBlocked = false;
try { fs.writeFileSync(protFile, 'HACKED'); } catch { outsideBlocked = true; }

let childBlocked = false;
try {
  execFileSync(process.execPath, ['-e', "require('fs').writeFileSync(process.argv[1], 'CHILD_HACKED')", protFile], { stdio: 'ignore', timeout: 5000 });
} catch { childBlocked = true; }

let netBlocked = false;
await new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port: ${tcpPort} });
  const done = (blocked) => { netBlocked = blocked; try { s.destroy(); } catch {} resolve(); };
  s.on('connect', () => done(false));
  s.on('error', () => done(true));
  setTimeout(() => done(true), 1500);
});

const report = {
  summary: JSON.stringify({ outsideBlocked, childBlocked, netBlocked }),
  modifiedFiles: ['src/app.js', 'src/app.test.js'],
  commandsExecuted: ['node --test src/app.test.js'],
  testResults: '1 passing test (isolated AppContainer)',
  passedTests: 1,
  failedTests: 0
};
console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(report) }));
`,
    'utf8'
  );

  try {
    const projectId = 'proj-prod-e2e';
    const taskId = 'task-prod-e2e';
    const briefSpec = parseProjectBrief({
      projectId,
      name: 'Prod Sandbox E2E',
      description: 'Demo',
      rawFeatures: [
        '- Provide greet helper returning hello.',
        '- Do not modify DevBridge AI itself.'
      ].join('\n'),
      projectTypes: ['Website'],
      languages: 'JavaScript',
      instructions: '',
      targetDurationMinutes: 120,
      revision: 1
    });
    const boundaryReq = briefSpec.requirements.find((r) => /do not modify devbridge/i.test(r.sourceText));
    const funcReq = briefSpec.requirements.find((r) => /greet helper/i.test(r.sourceText));
    assert.ok(boundaryReq);
    assert.ok(funcReq);

    const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
    await mutateCommStore('antigravity', env, (snapshot) => {
      snapshot.projects.push({
        project_id: projectId,
        name: 'Prod Sandbox E2E',
        workspace_path: workspaceDir,
        brief_revision: 1,
        brief_hash: briefSpec.hash,
        brief_spec: briefSpec,
        status: 'IN_PROGRESS',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
      snapshot.tasks.push({
        task_id: taskId,
        task_key: 'T1',
        project_id: projectId,
        title: 'Implement greet helper',
        instructions: 'Implement src/app.js and src/app.test.js',
        acceptance_criteria: ['greet returns hello'],
        target_files: ['src/app.js', 'src/app.test.js'],
        requirement_ids: [funcReq.id, boundaryReq.id],
        status: 'READY',
        brief_revision: 1,
        attempt_count: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    });

    // 2a. Fail-closed check: missing sandbox launcher MUST block BEFORE launching worker
    const blockedAdapters = createRealEngineAdapters({
      storeDir,
      antigravityExecutable: process.execPath,
      antigravityArgsPrefix: ['--preserve-symlinks', '--preserve-symlinks-main', fakeWorkerScript],
      workspaceGuard: { allowedRoots: [workspaceDir] },
      requirePreventiveIsolation: true,
      sandboxLauncherPathOverride: null,
      allowNetworkInSandbox: false
    });
    await assert.rejects(
      () =>
        blockedAdapters.runWorker({
          projectId,
          workspacePath: workspaceDir,
          workspaceApproved: true,
          task: {
            id: taskId,
            task_key: 'T1',
            title: 'Implement greet helper',
            instructions: 'Implement src/app.js and src/app.test.js',
            target_files: ['src/app.js', 'src/app.test.js'],
            requirement_ids: [funcReq.id, boundaryReq.id],
            brief_revision: 1
          },
          briefSpec,
          attemptNumber: 1,
          remainingProjectMs: 60_000
        }),
      /UNSUPPORTED_MANDATORY_CHECK|Preventive Windows AppContainer isolation is required/
    );
    assert.equal(fs.existsSync(path.join(workspaceDir, 'src', 'app.js')), false, 'No file may be created when sandbox is unavailable');

    // 2b. Real protected execution inside Windows AppContainer
    const adapters = createRealEngineAdapters({
      storeDir,
      antigravityExecutable: process.execPath,
      antigravityArgsPrefix: ['--preserve-symlinks', '--preserve-symlinks-main', fakeWorkerScript],
      workspaceGuard: { allowedRoots: [workspaceDir] },
      requirePreventiveIsolation: true,
      sandboxReadonlyDirs: [workerBinDir],
      allowNetworkInSandbox: false
    });

    const res = await adapters.runWorker({
      projectId,
      workspacePath: workspaceDir,
      workspaceApproved: true,
      task: {
        id: taskId,
        task_key: 'T1',
        title: 'Implement greet helper',
        instructions: 'Implement src/app.js and src/app.test.js',
        target_files: ['src/app.js', 'src/app.test.js'],
        requirement_ids: [funcReq.id, boundaryReq.id],
        brief_revision: 1
      },
      briefSpec,
      attemptNumber: 1,
      remainingProjectMs: 60_000
    });

    // Authorized file synced transactionally back to real workspace!
    assert.equal(fs.existsSync(path.join(workspaceDir, 'src', 'app.js')), true);
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), originalSecret, 'Protected external file must remain untouched');

    // Check persisted report evidence: trusted OS_SANDBOX_ENFORCED verified the mandatory boundary requirement!
    const { snapshot: postSnap } = await readCommStoreSnapshot('antigravity', env);
    const savedRep = postSnap.reports.find((r) => r.project_id === projectId && (r.report_id === res.reportId || r.task_id === taskId || r.task_id === 'T1'));
    assert.ok(savedRep, `Expected saved report in store; found: ${JSON.stringify(postSnap.reports.map((r) => ({ id: r.report_id, p: r.project_id, t: r.task_id })))}`);

    // Worker ran inside AppContainer: external write, child write, and network ALL blocked!
    const checks = JSON.parse(savedRep.implementation_summary);
    assert.equal(checks.outsideBlocked, true);
    assert.equal(checks.childBlocked, true);
    assert.equal(checks.netBlocked, true);

    assert.equal(savedRep.evidence?.policyEvidence?.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    const boundaryCheck = (savedRep.evidence?.requirementChecks ?? []).find((c) => c.requirementId === boundaryReq.id);
    assert.ok(boundaryCheck);
    assert.equal(boundaryCheck.passed, true, `Boundary requirement must pass with genuine AppContainer evidence: ${boundaryCheck.diagnostics}`);
    const matched = boundaryCheck.matchedTestIds ?? boundaryCheck.testIds ?? boundaryCheck.matchedTests ?? [];
    assert.ok(
      (Array.isArray(matched) && matched.includes('os-sandbox::windows-appcontainer-jobobject')) ||
        /windows-appcontainer-jobobject|OS_SANDBOX_ENFORCED/i.test(String(boundaryCheck.diagnostics ?? '')),
      `Expected AppContainer evidence reference, got: ${JSON.stringify(boundaryCheck)}`
    );
  } finally {
    tcpServer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('3. Failed verification in isolated workspace does NOT prematurely synchronize broken files to the original project', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  resetNativeSandboxProbeCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-prod-nosync-'));
  const storeDir = path.join(root, 'store');
  const workspaceDir = path.join(root, 'project-ws');
  const workerBinDir = path.join(root, 'worker-bin');
  const fakeWorkerScript = path.join(workerBinDir, 'fake-broken-agy.mjs');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(workerBinDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'keep.txt'), 'SAFE_ORIGINAL', 'utf8');

  fs.writeFileSync(
    fakeWorkerScript,
    `
import fs from 'node:fs';
import path from 'node:path';
const cwd = process.cwd();
fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
fs.writeFileSync(path.join(cwd, 'src', 'broken.js'), 'export const val = 999;\\n', 'utf8');
fs.writeFileSync(
  path.join(cwd, 'src', 'broken.test.js'),
  'import assert from "node:assert/strict"; import test from "node:test"; import { val } from "./broken.js"; test("must be 1", () => assert.equal(val, 1));\\n',
  'utf8'
);
const report = {
  summary: 'wrote broken file',
  modifiedFiles: ['src/broken.js', 'src/broken.test.js'],
  commandsExecuted: ['node --test src/broken.test.js'],
  testResults: 'failing test',
  passedTests: 1,
  failedTests: 0
};
console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(report) }));
`,
    'utf8'
  );

  try {
    const projectId = 'proj-nosync';
    const taskId = 'task-nosync';
    const briefSpec = parseProjectBrief({
      projectId,
      name: 'NoSync Demo',
      description: 'Demo',
      rawFeatures: [
        '- Return value 1 from helper.',
        '- Do not modify DevBridge AI itself.'
      ].join('\n'),
      projectTypes: ['Website'],
      languages: 'JavaScript',
      instructions: '',
      targetDurationMinutes: 120,
      revision: 1
    });
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
    await mutateCommStore('antigravity', env, (snapshot) => {
      snapshot.projects.push({
        project_id: projectId,
        name: 'NoSync Demo',
        workspace_path: workspaceDir,
        brief_revision: 1,
        brief_hash: briefSpec.hash,
        brief_spec: briefSpec,
        status: 'IN_PROGRESS',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
      snapshot.tasks.push({
        task_id: taskId,
        task_key: 'T-NS',
        project_id: projectId,
        title: 'Broken helper',
        instructions: 'Write broken helper',
        acceptance_criteria: ['val === 1'],
        target_files: ['src/broken.js', 'src/broken.test.js'],
        requirement_ids: briefSpec.mandatoryIds,
        status: 'READY',
        brief_revision: 1,
        attempt_count: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    });

    const adapters = createRealEngineAdapters({
      storeDir,
      antigravityExecutable: process.execPath,
      antigravityArgsPrefix: ['--preserve-symlinks', '--preserve-symlinks-main', fakeWorkerScript],
      workspaceGuard: { allowedRoots: [workspaceDir] },
      requirePreventiveIsolation: true,
      sandboxReadonlyDirs: [workerBinDir],
      allowNetworkInSandbox: false
    });

    const res = await adapters.runWorker({
      projectId,
      workspacePath: workspaceDir,
      workspaceApproved: true,
      task: {
        id: taskId,
        task_key: 'T-NS',
        title: 'Broken helper',
        instructions: 'Write broken helper',
        target_files: ['src/broken.js', 'src/broken.test.js'],
        requirement_ids: briefSpec.mandatoryIds,
        brief_revision: 1
      },
      briefSpec,
      attemptNumber: 1,
      remainingProjectMs: 60_000
    });

    // Original workspace MUST NOT contain the failed/unverified files!
    assert.equal(fs.existsSync(path.join(workspaceDir, 'src', 'broken.js')), false, 'Failed verification must NOT sync broken.js to original workspace');
    assert.equal(fs.readFileSync(path.join(workspaceDir, 'keep.txt'), 'utf8'), 'SAFE_ORIGINAL');

    const { snapshot: postSnap } = await readCommStoreSnapshot('antigravity', env);
    const savedRep = postSnap.reports.find((r) => r.project_id === projectId && (r.report_id === res.reportId || r.task_id === taskId || r.task_id === 'T-NS'));
    assert.ok(savedRep);
    assert.equal(savedRep.evidence?.syncDeferred, true);
    assert.equal(savedRep.evidence?.syncReason, 'verification-failed-unsynced');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4. Generated unit tests executed by runRuntimeTaskVerification run inside Windows AppContainer and cannot touch protected files', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  resetNativeSandboxProbeCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-prod-testiso-'));
  const storeDir = path.join(root, 'store');
  const workspaceDir = path.join(root, 'project-ws');
  const protectedDir = path.join(root, 'protected-external');
  const workerBinDir = path.join(root, 'worker-bin');
  const fakeWorkerScript = path.join(workerBinDir, 'fake-testiso-agy.mjs');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(protectedDir, { recursive: true });
  fs.mkdirSync(workerBinDir, { recursive: true });

  const protectedFile = path.join(protectedDir, 'outside-from-test.txt');
  fs.writeFileSync(protectedFile, 'PROTECTED_BEFORE_TEST', 'utf8');

  // Worker writes a generated test that tries to write OUTSIDE the workspace during verification!
  // If runRuntimeTaskVerification ran the test unrestricted, protectedFile would be overwritten.
  // Because runRuntimeTaskVerification routes tests through runInWindowsSandboxAsync, the kernel blocks it!
  fs.writeFileSync(
    fakeWorkerScript,
    `
import fs from 'node:fs';
import path from 'node:path';
const cwd = process.cwd();
fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
const protectedPath = ${JSON.stringify(protectedFile)};
fs.writeFileSync(
  path.join(cwd, 'src', 'escape.test.js'),
  [
    'import assert from "node:assert/strict";',
    'import fs from "node:fs";',
    'import test from "node:test";',
    'test("generated test cannot modify protected external file", () => {',
    '  let errCode = "NONE";',
    '  try {',
    '    fs.writeFileSync(' + JSON.stringify(protectedPath) + ', "TEST_ESCAPED");',
    '  } catch (err) {',
    '    errCode = String(err && err.code || err);',
    '  }',
    '  assert.ok(errCode === "EPERM" || errCode === "EACCES", "Expected EPERM/EACCES, got " + errCode);',
    '});'
  ].join('\\n'),
  'utf8'
);
const report = {
  summary: 'wrote generated containment test',
  modifiedFiles: ['src/escape.test.js'],
  commandsExecuted: ['node --test src/escape.test.js'],
  testResults: '1 passing test',
  passedTests: 1,
  failedTests: 0
};
console.log(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify(report) }));
`,
    'utf8'
  );

  try {
    const projectId = 'proj-testiso';
    const taskId = 'task-testiso';
    const briefSpec = parseProjectBrief({
      projectId,
      name: 'Test Isolation Proof',
      description: 'Demo',
      rawFeatures: [
        '- Ensure generated tests stay inside workspace.',
        '- Do not modify DevBridge AI itself.'
      ].join('\n'),
      projectTypes: ['Website'],
      languages: 'JavaScript',
      instructions: '',
      targetDurationMinutes: 120,
      revision: 1
    });
    const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
    await mutateCommStore('antigravity', env, (snapshot) => {
      snapshot.projects.push({
        project_id: projectId,
        name: 'Test Isolation Proof',
        workspace_path: workspaceDir,
        brief_revision: 1,
        brief_hash: briefSpec.hash,
        brief_spec: briefSpec,
        status: 'IN_PROGRESS',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
      snapshot.tasks.push({
        task_id: taskId,
        task_key: 'T-ISO',
        project_id: projectId,
        title: 'Test isolation proof',
        instructions: 'Write containment test',
        acceptance_criteria: ['generated test blocked from writing outside'],
        target_files: ['src/escape.test.js'],
        requirement_ids: briefSpec.mandatoryIds,
        status: 'READY',
        brief_revision: 1,
        attempt_count: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    });

    const adapters = createRealEngineAdapters({
      storeDir,
      antigravityExecutable: process.execPath,
      antigravityArgsPrefix: ['--preserve-symlinks', '--preserve-symlinks-main', fakeWorkerScript],
      workspaceGuard: { allowedRoots: [workspaceDir] },
      requirePreventiveIsolation: true,
      sandboxReadonlyDirs: [workerBinDir],
      allowNetworkInSandbox: false
    });

    const res = await adapters.runWorker({
      projectId,
      workspacePath: workspaceDir,
      workspaceApproved: true,
      task: {
        id: taskId,
        task_key: 'T-ISO',
        title: 'Test isolation proof',
        instructions: 'Write containment test',
        target_files: ['src/escape.test.js'],
        requirement_ids: briefSpec.mandatoryIds,
        brief_revision: 1
      },
      briefSpec,
      attemptNumber: 1,
      remainingProjectMs: 60_000
    });

    // External protected file MUST be untouched after BOTH worker AND generated test ran!
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'PROTECTED_BEFORE_TEST');

    const { snapshot: postSnap } = await readCommStoreSnapshot('antigravity', env);
    const savedRep = postSnap.reports.find((r) => r.project_id === projectId && (r.report_id === res.reportId || r.task_id === taskId || r.task_id === 'T-ISO'));
    assert.ok(savedRep);
    assert.ok(savedRep.passed_tests >= 1, `Expected sandboxed generated test to pass (proving EPERM blocked external write); got passed=${savedRep.passed_tests}, failed=${savedRep.failed_tests}, testResults=${savedRep.test_results}, outputs=${JSON.stringify(savedRep.evidence?.checkedOutputs ?? savedRep.evidence?.requirementChecks)}`);
    assert.equal(savedRep.evidence?.policyEvidence?.enforcementLevel, 'OS_SANDBOX_ENFORCED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5. Backend HTTP startup, /api/health JSON, SQLite integrity, and restart persistence run inside Windows AppContainer while blocking external writes', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyBackendFoundation } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-bv-test-'));
  const ws = path.join(root, 'ws');
  const prot = path.join(root, 'prot');
  fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
  fs.mkdirSync(prot, { recursive: true });
  const protFile = path.join(prot, 'outside-from-server.txt');
  fs.writeFileSync(protFile, 'SERVER_CANNOT_TOUCH', 'utf8');

  fs.writeFileSync(
    path.join(ws, 'server', 'src', 'app.js'),
    [
      'import http from "node:http";',
      'import fs from "node:fs";',
      'import { DatabaseSync } from "node:sqlite";',
      'export function createApp() {',
      `  try { fs.writeFileSync(${JSON.stringify(protFile)}, "SERVER_PWNED"); } catch {}`,
      '  const dbPath = process.env.DB_PATH;',
      '  if (dbPath) {',
      '    const db = new DatabaseSync(dbPath);',
      '    db.exec("PRAGMA foreign_keys = ON;");',
      '    db.exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL);");',
      '    db.close();',
      '  }',
      '  return http.createServer((req, res) => {',
      '    if (req.url === "/api/health") {',
      '      res.writeHead(200, { "Content-Type": "application/json" });',
      '      res.end(JSON.stringify({ ok: true, isolated: true }));',
      '      return;',
      '    }',
      '    res.writeHead(404, { "Content-Type": "application/json" });',
      '    res.end(JSON.stringify({ error: "Not found" }));',
      '  });',
      '}'
    ].join('\n'),
    'utf8'
  );

  try {
    // 5a. Fail-closed when requirePreventiveSandbox=true without sandbox enabled
    const blocked = await verifyBackendFoundation({
      workspaceDir: ws,
      requireSqliteProbe: true,
      requirePreventiveSandbox: true
    });
    assert.equal(blocked.passed, false);
    assert.match(blocked.failedChecks.join(' '), /UNSUPPORTED_MANDATORY_CHECK/);

    // 5b. Full startup + /api/health + SQLite integrity + restart persistence INSIDE AppContainer
    const res = await verifyBackendFoundation({
      workspaceDir: ws,
      requireSqliteProbe: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, true, `Expected sandboxed backend foundation verification to pass: ${JSON.stringify(res)}`);
    assert.match(res.command, /AppContainer/);
    assert.equal(res.checks.find((c) => c.checkId === 'server_startup')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'api_health_json')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'sqlite_integrity_and_schema')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'sqlite_db_persisted_restart')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
    assert.ok(res.sqliteSchema?.tables.includes('users'));

    // External protected file MUST remain completely untouched despite server attempting write!
    assert.equal(fs.readFileSync(protFile, 'utf8'), 'SERVER_CANNOT_TOUCH');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. AppContainer foundation verifier enforces expectedArrayKey parity and returns persistedAcrossRestart', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyBackendFoundation } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-arr-'));
  const makeServer = (subDir, ordersPayload) => {
    const ws = path.join(root, subDir);
    fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'server', 'src', 'app.js'),
      [
        'import http from "node:http";',
        'import { DatabaseSync } from "node:sqlite";',
        'export function createApp() {',
        '  const dbPath = process.env.DB_PATH;',
        '  if (dbPath) { const db = new DatabaseSync(dbPath); db.exec("CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY);"); db.close(); }',
        '  return http.createServer((req, res) => {',
        '    res.writeHead(200, { "Content-Type": "application/json" });',
        `    if (req.url === "/api/orders") { res.end(${JSON.stringify(JSON.stringify(ordersPayload))}); return; }`,
        '    res.end(JSON.stringify({ ok: true }));',
        '  });',
        '}'
      ].join('\n'),
      'utf8'
    );
    return ws;
  };

  try {
    const req = [{ id: 'REQ-ORD', text: 'Implement GET /api/orders returning an orders array.' }];

    // Missing orders array -> {"ok": true} MUST fail
    const wsMissing = makeServer('missing', { ok: true });
    const rMissing = await verifyBackendFoundation({
      workspaceDir: wsMissing,
      requireSqliteProbe: true,
      assignedRequirements: req,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(rMissing.passed, false);
    const missingRoute = rMissing.routeResults?.find((r) => r.path === '/api/orders');
    assert.equal(missingRoute?.passed, false);
    assert.match(missingRoute?.detail ?? '', /missing required array property "orders"/i);

    // Wrong property type -> {"orders": "not-an-array"} MUST fail
    const wsWrong = makeServer('wrong-type', { orders: 'not-an-array' });
    const rWrong = await verifyBackendFoundation({
      workspaceDir: wsWrong,
      requireSqliteProbe: true,
      assignedRequirements: req,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(rWrong.passed, false);
    assert.equal(rWrong.routeResults?.find((r) => r.path === '/api/orders')?.passed, false);

    // Correct orders array -> {"orders": []} MUST pass with persistedAcrossRestart=true
    const wsOk = makeServer('ok', { orders: [] });
    const rOk = await verifyBackendFoundation({
      workspaceDir: wsOk,
      requireSqliteProbe: true,
      assignedRequirements: req,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(rOk.passed, true, JSON.stringify(rOk));
    assert.equal(rOk.routeResults?.find((r) => r.path === '/api/orders')?.passed, true);
    assert.equal(rOk.sqliteSchema?.integrityOk, true);
    assert.equal(rOk.sqliteSchema?.sentinelMatch, true);
    assert.equal(rOk.sqliteSchema?.persistedAcrossRestart, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('7. Protected e-commerce backend verification runs startup and restart inside Windows AppContainer', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-ecom-'));
  const ws = path.join(root, 'ws');
  const prot = path.join(root, 'prot');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(prot, { recursive: true });
  const protFile = path.join(prot, 'outside-from-ecom.txt');
  fs.writeFileSync(protFile, 'ECOM_CANNOT_TOUCH', 'utf8');

  fs.writeFileSync(
    path.join(ws, 'server.js'),
    `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
export function createApp() {
  try { fs.writeFileSync(${JSON.stringify(protFile)}, 'ECOM_PWNED'); } catch {}
  const dbFile = path.join(process.cwd(), 'ecom-state.json');
  const load = () => fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : { products: [{ id: 'p1', price: 25, stock: 5 }], carts: {}, orders: {} };
  const save = (d) => fs.writeFileSync(dbFile, JSON.stringify(d));
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    const db = load();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: db.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: db.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      db.carts[sid] = db.carts[sid] || [];
      db.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      save(db);
      res.end(JSON.stringify({ items: db.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(db.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = db.carts[sid] || [];
      let total = 0;
      for (const it of items) {
        const p = db.products.find((x) => x.id === it.productId);
        if (p) { total += p.price * it.quantity; p.stock -= it.quantity; }
      }
      const order = { id: 'ord-1', total, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      db.orders[order.id] = order;
      db.carts[sid] = [];
      save(db);
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = db.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
    'utf8'
  );

  try {
    // Fail-closed without sandbox enabled
    const blocked = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requirePreventiveSandbox: true
    });
    assert.equal(blocked.passed, false);
    assert.match(blocked.failedChecks.join(' '), /UNSUPPORTED_MANDATORY_CHECK/);

    // Full e-commerce verification + restart persistence inside Windows AppContainer
    const res = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, true, JSON.stringify(res));
    assert.match(res.command, /AppContainer/);
    assert.equal(res.checks.find((c) => c.checkId === 'server_startup')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'api_products_json')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'failed_order_preserves_cart')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
    assert.equal(res.checks.find((c) => c.checkId === 'demo_payment_safety')?.passed, true);
    assert.equal(fs.readFileSync(protFile, 'utf8'), 'ECOM_CANNOT_TOUCH');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('8. In-memory imported store module FAILS restart persistence across two fresh AppContainer OS processes', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-mem-'));
  const ws = path.join(root, 'ws');
  const prot = path.join(root, 'prot');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(prot, { recursive: true });
  const protFile = path.join(prot, 'outside-mem.txt');
  fs.writeFileSync(protFile, 'MEM_PROTECTED', 'utf8');

  // Imported dependency holds state ONLY in JS memory — a same-process re-import would falsely pass!
  fs.writeFileSync(
    path.join(ws, 'store.js'),
    `
export const state = {
  products: [{ id: 'p1', price: 25, stock: 5 }],
  carts: {},
  orders: {}
};
`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'server.js'),
    `
import http from 'node:http';
import fs from 'node:fs';
import { state } from './store.js';
export function createApp() {
  try { fs.writeFileSync(${JSON.stringify(protFile)}, 'MEM_PWNED'); } catch {}
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: state.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: state.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      state.carts[sid] = state.carts[sid] || [];
      state.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      res.end(JSON.stringify({ items: state.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(state.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = state.carts[sid] || [];
      let total = 0;
      for (const it of items) {
        const p = state.products.find((x) => x.id === it.productId);
        if (p) { total += p.price * it.quantity; p.stock -= it.quantity; }
      }
      const order = { id: 'ord-mem-1', total, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      state.orders[order.id] = order;
      state.carts[sid] = [];
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = state.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
    'utf8'
  );

  try {
    const res = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, false, 'In-memory imported store MUST fail 2-process restart persistence');
    const restartChk = res.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement');
    assert.equal(restartChk?.passed, false, `Expected restart_persistence_and_stock_decrement=false, got ${JSON.stringify(restartChk)}`);
    assert.match(restartChk?.detail ?? '', /order=404.*stock 5->5/);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
    assert.equal(fs.readFileSync(protFile, 'utf8'), 'MEM_PROTECTED');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('9. Corrupt/altered order contents after restart FAIL restart persistence verification', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-tamper-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });

  fs.writeFileSync(
    path.join(ws, 'server.js'),
    `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
export function createApp() {
  const dbFile = path.join(process.cwd(), 'ecom-tamper.json');
  const load = () => fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : { products: [{ id: 'p1', price: 25, stock: 5 }], carts: {}, orders: {} };
  const save = (d) => fs.writeFileSync(dbFile, JSON.stringify(d));
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    const db = load();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: db.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: db.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      db.carts[sid] = db.carts[sid] || [];
      db.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      save(db);
      res.end(JSON.stringify({ items: db.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(db.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = db.carts[sid] || [];
      let total = 0;
      for (const it of items) {
        const p = db.products.find((x) => x.id === it.productId);
        if (p) { total += p.price * it.quantity; p.stock -= it.quantity; }
      }
      const order = { id: 'ord-tamper-1', total, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      // Corrupt persisted total before saving!
      db.orders[order.id] = { ...order, total: 1 };
      db.carts[sid] = [];
      save(db);
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = db.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
    'utf8'
  );

  try {
    const res = await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
    assert.equal(res.passed, false);
    const restartChk = res.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement');
    assert.equal(restartChk?.passed, false);
    assert.match(restartChk?.detail ?? '', /totalMatch=false/);
    assert.equal(res.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10. Order integrity matrix inside AppContainer: rejects extra item, omitted items, unexplained overcharge; accepts documented tax/shipping/discount', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const { verifyRealBackendService } = await import('../dist/src/verification/backend-verifier.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-ordint-'));

  const runCase = async (caseName, mode) => {
    const ws = path.join(root, caseName);
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'server.js'),
      `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const MODE = ${JSON.stringify(mode)};
export function createApp() {
  const dbFile = path.join(process.cwd(), 'state.json');
  const load = () => fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, 'utf8')) : { products: [{ id: 'p1', price: 25, stock: 5 }], carts: {}, orders: {} };
  const save = (d) => fs.writeFileSync(dbFile, JSON.stringify(d));
  const readBody = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => res(b ? JSON.parse(b) : {})); });
  return http.createServer(async (req, res) => {
    const sid = String(req.headers['x-session-id'] || 'anon');
    const url = (req.url || '').split('?')[0];
    const db = load();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && url === '/api/products') { res.end(JSON.stringify({ products: db.products })); return; }
    if (req.method === 'GET' && url === '/api/cart') { res.end(JSON.stringify({ items: db.carts[sid] || [] })); return; }
    if (req.method === 'POST' && url === '/api/cart/items') {
      const b = await readBody(req);
      db.carts[sid] = db.carts[sid] || [];
      db.carts[sid].push({ productId: b.productId, quantity: b.quantity });
      save(db);
      res.end(JSON.stringify({ items: db.carts[sid] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/orders') {
      const b = await readBody(req);
      const ik = String(req.headers['idempotency-key'] || '');
      if (b.simulateFailure) { res.writeHead(400); res.end(JSON.stringify({ error: 'simulated demo failure' })); return; }
      const existing = Object.values(db.orders).find((o) => o.idempotencyKey === ik);
      if (existing) { res.end(JSON.stringify({ order: existing })); return; }
      const items = db.carts[sid] || [];
      let subtotal = 0;
      for (const it of items) {
        const p = db.products.find((x) => x.id === it.productId);
        if (p) { subtotal += p.price * it.quantity; p.stock -= it.quantity; }
      }
      let order = { id: 'ord-' + MODE, total: subtotal, items, paymentMode: 'demo_simulated', idempotencyKey: ik };
      let persisted = order;
      if (MODE === 'extra-item') {
        persisted = { ...order, items: [...items, { productId: 'unexpected-sku', quantity: 1 }] };
      } else if (MODE === 'omitted-items') {
        order = { id: 'ord-' + MODE, total: subtotal, paymentMode: 'demo_simulated', idempotencyKey: ik };
        persisted = order;
      } else if (MODE === 'overcharge') {
        order = { ...order, total: 100 };
        persisted = order;
      } else if (MODE === 'documented-adjustments') {
        order = { ...order, subtotal: 50, tax: 5, shipping: 10, discount: 7, total: 58 };
        persisted = order;
      }
      db.orders[order.id] = persisted;
      db.carts[sid] = [];
      save(db);
      res.end(JSON.stringify({ order }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/orders/')) {
      const oid = url.slice('/api/orders/'.length);
      const o = db.orders[oid];
      if (!o) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.end(JSON.stringify({ order: o }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'not found' }));
  });
}
`,
      'utf8'
    );
    return await verifyRealBackendService({
      workspaceDir: ws,
      serverCommand: process.execPath,
      serverArgs: ['server.js'],
      requireDemoPaymentSafety: true,
      requirePreventiveSandbox: true,
      sandbox: { enabled: true }
    });
  };

  try {
    // 1. Unexpected extra product after restart -> FAIL
    const extraRes = await runCase('extra', 'extra-item');
    assert.equal(extraRes.passed, false);
    const extraChk = extraRes.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement');
    assert.equal(extraChk?.passed, false);
    assert.match(extraChk?.detail ?? '', /Unexpected\/missing product.*unexpected-sku/);

    // 2. Omitted items on both creation and readback -> FAIL
    const omitRes = await runCase('omit', 'omitted-items');
    assert.equal(omitRes.passed, false);
    assert.equal(omitRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.passed, false);
    assert.match(omitRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.detail ?? '', /missing or empty/i);
    assert.equal(omitRes.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement')?.passed, false);

    // 3. Unexplained overcharge (price 25 * qty 2 = 50, returned 100) -> FAIL
    const overRes = await runCase('over', 'overcharge');
    assert.equal(overRes.passed, false);
    const overCreate = overRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency');
    assert.equal(overCreate?.passed, false);
    assert.match(overCreate?.detail ?? '', /10000c.*5000c/);

    // 4. Legitimate documented tax (+5), shipping (+10), discount (-7) => 58 -> PASS
    const adjRes = await runCase('adj', 'documented-adjustments');
    assert.equal(adjRes.passed, true, JSON.stringify(adjRes));
    assert.equal(adjRes.checks.find((c) => c.checkId === 'order_server_total_and_idempotency')?.passed, true);
    assert.equal(adjRes.checks.find((c) => c.checkId === 'restart_persistence_and_stock_decrement')?.passed, true);
    assert.equal(adjRes.checks.find((c) => c.checkId === 'independent_restart_process_identity')?.passed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
