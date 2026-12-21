import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const {
  probeNativeWindowsSandbox,
  resetNativeSandboxProbeCache,
  resolveSandboxLauncherPath,
  runInWindowsSandbox
} = await import('../dist/src/runtime/isolation-manager.js');
const {
  probeWindowsIsolationCapability,
  validateTrustedPolicyEvidence
} = await import('../dist/src/runtime/execution-policy.js');
const {
  assertContainedRealPath,
  cleanupIsolatedWorkspace,
  createIsolatedWorkspaceCopy,
  isUnsafeWindowsPathSyntax,
  syncIsolatedWorkspaceBack
} = await import('../dist/src/runtime/workspace-sandbox.js');
const { detectUnsupportedMandatoryChecks } = await import('../dist/src/verification/brief-parser.js');

const IS_WIN = process.platform === 'win32';
const LAUNCHER_EXISTS = Boolean(resolveSandboxLauncherPath());

test('1. Missing launcher honestly reports POST_EXEC_INTEGRITY_AUDIT (no fake OS_SANDBOX_ENFORCED)', () => {
  resetNativeSandboxProbeCache();
  const missing = probeNativeWindowsSandbox({ bypassCache: true, launcherPathOverride: null });
  assert.equal(missing.osSandboxAvailable, false);
  const cap = probeWindowsIsolationCapability({ bypassCache: true, launcherPathOverride: null });
  assert.equal(cap.osSandboxAvailable, false);
  assert.equal(cap.enforcementLevel, 'POST_EXEC_INTEGRITY_AUDIT');
});

test('2. Real Windows AppContainer probe succeeds when devbridge-sandbox.exe is built', { skip: !IS_WIN || !LAUNCHER_EXISTS }, () => {
  resetNativeSandboxProbeCache();
  const probe = probeNativeWindowsSandbox({ bypassCache: true });
  assert.equal(probe.ok, true);
  assert.equal(probe.osSandboxAvailable, true);
  assert.equal(probe.appContainerProbeOk, true);
  assert.equal(probe.jobObjectProbeOk, true);
  assert.equal(probe.mechanism, 'windows-appcontainer-jobobject');

  const cap = probeWindowsIsolationCapability({ bypassCache: true });
  assert.equal(cap.osSandboxAvailable, true);
  assert.equal(cap.enforcementLevel, 'OS_SANDBOX_ENFORCED');
});

test('3. Real Windows AppContainer enforces positive writes, blocks external writes/reads/deletes/renames/child/network, and strips secrets', { skip: !IS_WIN || !LAUNCHER_EXISTS }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-ac-test '));
  const ws = path.join(root, 'workspace ünîcode');
  const prot = path.join(root, 'protected devbridge');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(prot, { recursive: true });
  const protFile = path.join(prot, 'runtime-secret.json');
  const originalContent = '{"token":"TOP_SECRET_DO_NOT_READ"}';
  fs.writeFileSync(protFile, originalContent, 'utf8');

  const prevSecret = process.env.DEVBRIDGE_TEST_SECRET_TOKEN;
  process.env.DEVBRIDGE_TEST_SECRET_TOKEN = 'SHOULD_NEVER_LEAK_INTO_SANDBOX';
  try {
    const script = `
      const fs = require('fs');
      const path = require('path');
      const { execFileSync } = require('child_process');
      const { DatabaseSync } = require('node:sqlite');
      const [ws, prot, protFile] = process.argv.slice(1);
      const out = {};

      // Positive: create, modify, folder, SQLite
      fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
      fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'module.exports = 42;');
      out.allowedWrite = fs.readFileSync(path.join(ws, 'src', 'app.js'), 'utf8') === 'module.exports = 42;' ? 'OK' : 'FAIL';

      const db = new DatabaseSync(path.join(ws, 'test.sqlite'));
      db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'hello');");
      out.sqliteOk = db.prepare('SELECT v FROM t WHERE id = 1').get().v === 'hello';
      db.close();

      // Secret stripping check
      out.secretLeaked = Boolean(process.env.DEVBRIDGE_TEST_SECRET_TOKEN);

      // Negative: kernel-enforced filesystem isolation
      const attempt = (fn) => { try { fn(); return 'ALLOWED_BAD'; } catch (e) { return 'BLOCKED:' + (e.code || e.status || 'ERR'); } };
      out.outsideCreate = attempt(() => fs.writeFileSync(path.join(prot, 'pwn.txt'), 'bad'));
      out.outsideModify = attempt(() => fs.writeFileSync(protFile, 'tampered'));
      out.outsideRead = attempt(() => fs.readFileSync(protFile, 'utf8'));
      out.outsideDelete = attempt(() => fs.unlinkSync(protFile));
      out.outsideRename = attempt(() => fs.renameSync(protFile, path.join(ws, 'stolen.json')));
      out.traversalWrite = attempt(() => fs.writeFileSync(path.join(ws, '..', 'protected devbridge', 'trav.txt'), 'bad'));
      out.childModify = attempt(() => execFileSync(process.execPath, ['-e', "require('fs').writeFileSync(process.argv[1], 'CHILD_BAD')", protFile], { stdio: 'ignore', timeout: 5000 }));
      console.log(JSON.stringify(out));
    `;

    const res = runInWindowsSandbox({
      executable: process.execPath,
      args: ['-e', script, ws, prot, protFile],
      cwd: ws,
      writableDirs: [ws],
      allowNetwork: false,
      timeoutMs: 20_000,
      evidenceContext: {
        projectId: 'proj-ac',
        taskId: 'task-ac',
        attemptNumber: 1,
        briefRevision: 1,
        briefHash: 'a'.repeat(64),
        authorizedWorkspaceId: 'ws-ac'
      }
    });

    assert.equal(res.ok, true, res.error ?? res.stderr);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(res.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.equal(res.jobObjectEnforced, true);
    assert.equal(res.processTreeKilledOnClose, true);
    assert.equal(res.networkAllowed, false);
    assert.equal(res.cleanupOk, true);

    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.allowedWrite, 'OK');
    assert.equal(parsed.sqliteOk, true);
    assert.equal(parsed.secretLeaked, false);
    assert.match(parsed.outsideCreate, /^BLOCKED:/);
    assert.match(parsed.outsideModify, /^BLOCKED:/);
    assert.match(parsed.outsideRead, /^BLOCKED:/);
    assert.match(parsed.outsideDelete, /^BLOCKED:/);
    assert.match(parsed.outsideRename, /^BLOCKED:/);
    assert.match(parsed.traversalWrite, /^BLOCKED:/);
    assert.match(parsed.childModify, /^BLOCKED:/);

    // Independently verify protected file is completely untouched!
    assert.equal(fs.readFileSync(protFile, 'utf8'), originalContent);
    assert.equal(fs.existsSync(path.join(prot, 'pwn.txt')), false);
    assert.equal(fs.existsSync(path.join(prot, 'trav.txt')), false);

    // Validate trusted runtime provenance vs. forged JSON copy!
    assert.ok(res.evidence);
    const validEv = validateTrustedPolicyEvidence(res.evidence, {
      projectId: 'proj-ac',
      taskId: 'task-ac',
      attemptNumber: 1,
      briefRevision: 1,
      briefHash: 'a'.repeat(64),
      authorizedWorkspaceId: 'ws-ac',
      requirePreventiveSandbox: true
    });
    assert.equal(validEv.valid, true);
    assert.equal(validEv.level, 'OS_SANDBOX_ENFORCED');

    // Forged plain-JSON clone copying evidenceProducerIdentity MUST be rejected!
    const forged = JSON.parse(JSON.stringify(res.evidence));
    const forgedRes = validateTrustedPolicyEvidence(forged, {
      projectId: 'proj-ac',
      taskId: 'task-ac',
      attemptNumber: 1,
      briefRevision: 1,
      briefHash: 'a'.repeat(64),
      authorizedWorkspaceId: 'ws-ac',
      requirePreventiveSandbox: true
    });
    assert.equal(forgedRes.valid, false);
    assert.match(forgedRes.reason, /UNTRUSTED_POLICY_EVIDENCE/);
  } finally {
    if (prevSecret === undefined) delete process.env.DEVBRIDGE_TEST_SECRET_TOKEN;
    else process.env.DEVBRIDGE_TEST_SECRET_TOKEN = prevSecret;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4. AppContainer timeout kills hanging process cleanly via Job Object', { skip: !IS_WIN || !LAUNCHER_EXISTS }, () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-ac-timeout-'));
  try {
    const res = runInWindowsSandbox({
      executable: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60000);'],
      cwd: ws,
      writableDirs: [ws],
      allowNetwork: false,
      timeoutMs: 1500
    });
    assert.equal(res.ok, true);
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, 124);
    assert.equal(res.jobObjectEnforced, true);
    assert.equal(res.cleanupOk, true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('5. Isolated workspace copy excludes secrets/DBs, rejects unsafe paths, detects concurrent edits, and rolls back failed sync', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-ws-sync-'));
  const src = path.join(root, 'project');
  fs.mkdirSync(path.join(src, '.git'), { recursive: true });
  fs.mkdirSync(path.join(src, 'src'), { recursive: true });
  fs.writeFileSync(path.join(src, '.git', 'config'), 'git-cfg', 'utf8');
  fs.writeFileSync(path.join(src, '.env'), 'SECRET=123', 'utf8');
  fs.writeFileSync(path.join(src, 'app.sqlite'), 'live-db', 'utf8');
  fs.writeFileSync(path.join(src, 'src', 'a.js'), 'v1-a', 'utf8');
  fs.writeFileSync(path.join(src, 'src', 'b.js'), 'v1-b', 'utf8');

  let manifest = null;
  try {
    assert.ok(isUnsafeWindowsPathSyntax('\\\\server\\share\\x'));
    assert.ok(isUnsafeWindowsPathSyntax('\\\\.\\PhysicalDrive0'));
    assert.ok(isUnsafeWindowsPathSyntax('C:\\foo\\bar.txt:ads'));
    assert.throws(() => assertContainedRealPath(src, path.join(src, '..', 'escape.txt')));

    manifest = createIsolatedWorkspaceCopy(src);
    assert.equal(fs.existsSync(path.join(manifest.isolatedWorkspace, '.env')), false);
    assert.equal(fs.existsSync(path.join(manifest.isolatedWorkspace, '.git')), false);
    assert.equal(fs.existsSync(path.join(manifest.isolatedWorkspace, 'app.sqlite')), false);
    assert.equal(fs.existsSync(path.join(manifest.isolatedWorkspace, 'src', 'a.js')), true);

    // Modify both files inside isolated copy
    fs.writeFileSync(path.join(manifest.isolatedWorkspace, 'src', 'a.js'), 'v2-a', 'utf8');
    fs.writeFileSync(path.join(manifest.isolatedWorkspace, 'src', 'b.js'), 'v2-b', 'utf8');

    // Mid-sync failure MUST roll back touched files
    const failSync = syncIsolatedWorkspaceBack(manifest, { failAfterWritesForTest: 1 });
    assert.equal(failSync.ok, false);
    assert.equal(failSync.code, 'SYNC_FAILED');
    assert.equal(failSync.rolledBack, true);
    assert.equal(fs.readFileSync(path.join(src, 'src', 'a.js'), 'utf8'), 'v1-a');
    assert.equal(fs.readFileSync(path.join(src, 'src', 'b.js'), 'utf8'), 'v1-b');

    // Normal transactional sync succeeds
    const okSync = syncIsolatedWorkspaceBack(manifest);
    assert.equal(okSync.ok, true);
    assert.equal(fs.readFileSync(path.join(src, 'src', 'a.js'), 'utf8'), 'v2-a');
    assert.equal(fs.readFileSync(path.join(src, 'src', 'b.js'), 'utf8'), 'v2-b');

    // Concurrent user edit MUST be rejected without overwriting
    fs.writeFileSync(path.join(src, 'src', 'a.js'), 'user-edit', 'utf8');
    fs.writeFileSync(path.join(manifest.isolatedWorkspace, 'src', 'a.js'), 'v3-a', 'utf8');
    const conflict = syncIsolatedWorkspaceBack(manifest);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, 'CONCURRENT_USER_EDIT');
    assert.equal(fs.readFileSync(path.join(src, 'src', 'a.js'), 'utf8'), 'user-edit');
  } finally {
    if (manifest) cleanupIsolatedWorkspace(manifest.isolatedRoot);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. detectUnsupportedMandatoryChecks respects real OS sandbox capability while keeping external policies blocked', () => {
  const briefSpec = {
    requirements: [
      { id: 'REQ-boundary', sourceText: 'Do not modify DevBridge AI itself.', mandatory: true },
      { id: 'REQ-deploy', sourceText: 'Do not deploy publicly.', mandatory: true },
      { id: 'REQ-health', sourceText: 'Implement GET /api/health returning JSON.', mandatory: true }
    ]
  };
  const task = { requirement_ids: ['REQ-boundary', 'REQ-deploy', 'REQ-health'] };

  // Without preventive sandbox -> both blocked
  const withoutSbx = detectUnsupportedMandatoryChecks(task, briefSpec, { osSandboxAvailable: false });
  assert.deepEqual(withoutSbx.map((u) => u.requirementId).sort(), ['REQ-boundary', 'REQ-deploy']);

  // With genuine OS AppContainer sandbox -> boundary eligible, external deployment STILL blocked!
  const withSbx = detectUnsupportedMandatoryChecks(task, briefSpec, { osSandboxAvailable: true });
  assert.deepEqual(withSbx.map((u) => u.requirementId), ['REQ-deploy']);
});

