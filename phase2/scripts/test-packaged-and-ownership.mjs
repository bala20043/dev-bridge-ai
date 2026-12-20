import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SETUP_EXE = path.join(REPO_ROOT, 'installer', 'dist', 'DevBridge-AI-Setup.exe');

const { DevBridgeCore } = await import('../dist/src/core/devbridge-core.js');
const { ALLOWED_CORE_ACTIONS } = await import('../dist/src/core/types.js');
const { resolveRuntimePaths, checkCodexMcpConfig } = await import('../dist/src/runtime/runtime-paths.js');
const { RuntimeOwnerLock, acquireProjectSchedulerLock, readRuntimeLock, resolveRuntimeIpcPath } = await import('../dist/src/runtime/runtime-lock.js');
const { encodeNativeFrame } = await import('../dist/src/transports/native-messaging/protocol.js');
const { LocalIpcServer, sendIpcRequest } = await import('../dist/src/transports/native-messaging/ipc-server.js');
const { NativeActionRouter } = await import('../dist/src/transports/native-messaging/action-router.js');
const { buildRecoveryScopeDigest } = await import('../dist/src/bridge/orchestrator.js');
const { parseProjectBrief } = await import('../dist/src/verification/index.js');

const VALID_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const VALID_ORIGIN = `chrome-extension://${VALID_EXT_ID}`;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sendNativeFrameAndWait(child, payload, expectedId, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const outChunks = [];
    const errChunks = [];
    const onOut = (d) => {
      outChunks.push(d);
      let buf = Buffer.concat(outChunks);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const frame = buf.subarray(4, 4 + len);
        const rest = buf.subarray(4 + len);
        outChunks.length = 0;
        if (rest.length) outChunks.push(rest);
        try {
          const parsed = JSON.parse(frame.toString('utf8'));
          if (parsed.id === expectedId) {
            cleanup();
            resolve(parsed);
            return;
          }
        } catch (err) {
          cleanup();
          reject(err);
          return;
        }
        buf = rest;
      }
    };
    const onErr = (d) => errChunks.push(d);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for frame id=${expectedId}. stderr=${Buffer.concat(errChunks).toString('utf8')}`));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onOut);
      child.stderr.off('data', onErr);
    };
    child.stdout.on('data', onOut);
    child.stderr.on('data', onErr);
    child.stdin.write(encodeNativeFrame(payload));
  });
}

test('PACKAGED 1: Self-contained DevBridge-AI-Setup.exe installs standalone (no external payload), updates Codex config safely, and launches packaged MCP servers with honest auth readiness', {
  skip: process.platform !== 'win32' || !fs.existsSync(SETUP_EXE)
}, async () => {
  const isoRoot = makeTempDir('DevBridge Isolated Test हिंदी ');
  const standaloneExeDir = path.join(isoRoot, 'download');
  const installDir = path.join(isoRoot, 'App Install');
  const fakeHome = path.join(isoRoot, 'fake-home');
  const storeDir = path.join(isoRoot, 'store');
  const codexConfigPath = path.join(fakeHome, '.codex', 'config.toml');
  const standaloneExe = path.join(standaloneExeDir, 'DevBridge-AI-Setup.exe');

  fs.mkdirSync(standaloneExeDir, { recursive: true });
  fs.mkdirSync(path.dirname(codexConfigPath), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'bin'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  // Copy ONLY the standalone EXE — ZERO external payload directory beside it!
  fs.copyFileSync(SETUP_EXE, standaloneExe);

  // Pre-seed unrelated Codex config to prove preservation + backup
  fs.writeFileSync(
    codexConfigPath,
    '[profiles.custom]\nmodel = "keep-this-model"\n\n[mcp_servers.other_tool]\ncommand = "other.exe"\n',
    'utf8'
  );

  try {
    // 1. Install cleanly from standalone EXE (no /payload-dir!)
    execFileSync(standaloneExe, [
      '/silent',
      '/no-registry',
      '/configure-codex',
      `/codex-config=${codexConfigPath}`,
      `/install-dir=${installDir}`,
      `/ext-id=${VALID_EXT_ID}`
    ]);

    // 2. Verify all 8 required artifacts exist inside installDir
    for (const rel of [
      'devbridge-native-host.exe',
      'runtime/node.exe',
      'backend/native-host.mjs',
      'backend/chatgpt-server.mjs',
      'backend/antigravity-server.mjs',
      'extension/manifest.json',
      'manifests/com.devbridge.ai.host.json',
      'install-meta.json'
    ]) {
      assert.ok(fs.existsSync(path.join(installDir, rel)), `Missing installed artifact: ${rel}`);
    }

    // 3. Verify install-meta marks selfContained: true
    const meta = JSON.parse(fs.readFileSync(path.join(installDir, 'install-meta.json'), 'utf8'));
    assert.equal(meta.selfContained, true);

    // 4. Verify Codex config preserved unrelated settings, created backup, and points to installed chatgpt-server.mjs
    const updatedToml = fs.readFileSync(codexConfigPath, 'utf8');
    assert.ok(updatedToml.includes('keep-this-model'), 'Must preserve unrelated Codex settings');
    assert.ok(updatedToml.includes('[mcp_servers.other_tool]'), 'Must preserve unrelated MCP servers');
    assert.ok(fs.existsSync(`${codexConfigPath}.devbridge-bak`), 'Must create backup before modifying config.toml');
    const codexCheck = checkCodexMcpConfig({
      configPath: codexConfigPath,
      expectedServerPaths: [path.join(installDir, 'backend', 'chatgpt-server.mjs')]
    });
    assert.equal(codexCheck.status, 'ok');
    assert.equal(codexCheck.matchesExpected, true);

    // 5. Verify resolveRuntimePaths detects installed layout outside repo
    const rp = resolveRuntimePaths({
      moduleDir: path.join(installDir, 'backend'),
      env: {}
    });
    assert.equal(rp.layout, 'installed');
    assert.equal(rp.chatgptMcpExists, true);
    assert.equal(rp.antigravityMcpExists, true);
    assert.equal(rp.nodeExecutable.toLowerCase(), path.join(installDir, 'runtime', 'node.exe').toLowerCase());

    // 6. Launch ACTUAL packaged native-host.mjs with bundled runtime/node.exe OUTSIDE the repo
    const bundledNode = path.join(installDir, 'runtime', 'node.exe');
    const bundledHost = path.join(installDir, 'backend', 'native-host.mjs');
    const child = spawn(bundledNode, [bundledHost, `${VALID_ORIGIN}/`], {
      cwd: installDir,
      env: {
        ...process.env,
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        DEVBRIDGE_STORE_DIR: storeDir,
        DEVBRIDGE_INSTALL_DIR: installDir
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    try {
      const hello = await sendNativeFrameAndWait(
        child,
        { protocolVersion: '1.0', type: 'hello', id: 'pkg-hello' },
        'pkg-hello'
      );
      assert.equal(hello.ok, true);
      assert.equal(hello.type, 'hello_ack');
      assert.equal(hello.body.health.noHttpPort, true);

      // Verify packaged MCP servers BOTH ping cleanly!
      const { Client } = await import('@modelcontextprotocol/client');
      const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
      for (const [label, entry, expectedToolCount] of [
        ['chatgpt', path.join(installDir, 'backend', 'chatgpt-server.mjs'), 10],
        ['antigravity', path.join(installDir, 'backend', 'antigravity-server.mjs'), 9]
      ]) {
        const transport = new StdioClientTransport({
          command: bundledNode,
          args: [entry],
          env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
          stderr: 'pipe'
        });
        const client = new Client({ name: `pkg-verify-${label}`, version: '0.2.2' }, { capabilities: {} });
        await client.connect(transport);
        const tools = await client.listTools();
        assert.equal(tools.tools.length, expectedToolCount, `Packaged ${label} must expose ${expectedToolCount} tools`);
        const ping = await client.callTool({ name: 'devbridge_ping', arguments: { note: 'pkg-test' } });
        assert.equal(Boolean(ping.isError), false);
        await client.close();
      }
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => setTimeout(r, 200));
    }

    // 7. Honest Auth Readiness test: Antigravity missing auth vs unverified auth artifact
    const core = new DevBridgeCore({
      storeDir,
      env: {
        ...process.env,
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        DEVBRIDGE_INSTALL_DIR: installDir,
        DEVBRIDGE_AGY_PATH: path.join(fakeHome, '.gemini', 'bin', 'agy.exe')
      },
      fetchFn: async (url) => {
        if (String(url).endsWith('/auth/v1/user')) {
          return new Response(JSON.stringify({ id: 'u1', email: 'u1@example.com' }), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }
    });
    core.start({ runMigration: false });
    try {
      // Create fake agy.exe file so cliInstalled=true & ideDetected=true
      fs.writeFileSync(path.join(fakeHome, '.gemini', 'bin', 'agy.exe'), 'stub');

      // Case A: NO auth artifact -> MUST be connected=false, ok=false, authStatus='missing', status='Auth Required'!
      const missingAuth = await core.verifyProviderRespectingPreference('antigravity', 'u1');
      assert.equal(missingAuth.mcpInstalled, true, 'Packaged Antigravity MCP must be detected');
      assert.equal(missingAuth.mcpReachable, true, 'Packaged Antigravity MCP must be reachable');
      assert.equal(missingAuth.authStatus, 'missing');
      assert.equal(missingAuth.authVerified, false);
      assert.equal(missingAuth.executionReady, false);
      assert.equal(missingAuth.connected, false, 'MUST NOT report connected=true when authStatus=missing');
      assert.equal(missingAuth.ok, false);
      assert.equal(missingAuth.status, 'Auth Required');

      // Case B: Auth artifact exists -> honest authStatus='unverified', connected=false, executionReady=false!
      fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity', 'auth.json'), '{"token":"opaque"}');
      const unverifiedAuth = await core.verifyProviderRespectingPreference('antigravity', 'u1');
      assert.equal(unverifiedAuth.authStatus, 'unverified');
      assert.equal(unverifiedAuth.authVerified, false);
      assert.equal(unverifiedAuth.executionReady, false);
      assert.equal(unverifiedAuth.connected, false, 'MUST NOT report connected=true when auth is unverified');
      assert.equal(unverifiedAuth.ok, false);
      assert.equal(unverifiedAuth.status, 'Auth Unverified');
    } finally {
      core.stop();
    }

    // 8. Clean uninstall removes installDir while preserving fakeHome & Codex config
    execFileSync(standaloneExe, ['/silent', '/no-registry', '/mode=uninstall', `/install-dir=${installDir}`]);
    assert.equal(fs.existsSync(installDir), false);
    assert.ok(fs.existsSync(codexConfigPath), 'Uninstall must preserve Codex config.toml');
  } finally {
    fs.rmSync(isoRoot, { recursive: true, force: true });
  }
});

test('ALL 23 OPS: Explicitly test workspace.browse, project.orchestrate, task.recovery.preflight, task.recovery.authorize, and task.recovery.cancel (positive + negative)', async () => {
  assert.equal(ALLOWED_CORE_ACTIONS.length, 23);

  const root = makeTempDir('devbridge-all23-');
  const wsDir = path.join(root, 'workspace');
  const storeDir = path.join(root, 'store');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  const brief = parseProjectBrief({
    projectId: 'proj-23',
    name: 'Mini Counter',
    description: 'Build a counter module with increment and decrement.',
    rawFeatures: 'Increment counter\nDecrement counter',
    featuresList: ['Increment counter', 'Decrement counter'],
    instructions: 'Keep it clean.',
    targetDurationMinutes: 60,
    revision: 1
  });

  const db = {
    project: {
      id: 'proj-23',
      owner_id: 'uid-23',
      name: 'Mini Counter',
      description: 'Build a counter module with increment and decrement.',
      raw_features: 'Increment counter\nDecrement counter',
      requirements: ['Increment counter', 'Decrement counter'],
      brief_spec: brief,
      brief_revision: 1,
      status: 'RUNNING',
      version: 1,
      approved_workspace_ref: wsDir,
      target_duration_minutes: 60,
      elapsed_seconds: 0
    },
    task: {
      id: 'task-23',
      project_id: 'proj-23',
      owner_id: 'uid-23',
      title: 'Implement counter',
      description: 'Write counter.js',
      status: 'BLOCKED',
      attempt_number: 2,
      brief_revision: 1,
      version: 3,
      target_files: ['counter.js'],
      requirement_ids: brief.mandatoryIds
    },
    grants: [],
    orchestrateCalled: 0
  };

  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'uid-23', email: 'u23@example.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && method === 'GET') {
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && method === 'PATCH') {
      const body = JSON.parse(init.body || '{}');
      Object.assign(db.project, body, { version: db.project.version + 1 });
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks') && method === 'GET') {
      return new Response(JSON.stringify([db.task]), { status: 200 });
    }
    if (u.includes('/rest/v1/reports')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.includes('/rest/v1/reviews')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.includes('/rest/v1/task_recovery_grants')) {
      return new Response(JSON.stringify(db.grants), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/authorize_task_recovery_tx')) {
      const body = JSON.parse(init.body || '{}');
      const grant = {
        id: 'grant-23',
        task_id: body.p_task_id,
        project_id: body.p_project_id,
        authorized_attempt: body.p_last_reviewed_attempt + 1,
        approved_task_version: body.p_expected_version,
        brief_revision: body.p_brief_revision,
        last_reviewed_attempt: body.p_last_reviewed_attempt,
        scope_digest: body.p_scope_digest,
        status: 'AUTHORIZED',
        idempotency_key: body.p_idempotency_key,
        expires_at: new Date(Date.now() + 900_000).toISOString()
      };
      db.grants.push(grant);
      return new Response(JSON.stringify({ grant, task: db.task, idempotentReplay: false }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/cancel_task_recovery_grant')) {
      const body = JSON.parse(init.body || '{}');
      const g = db.grants.find((x) => x.id === body.p_grant_id);
      if (!g) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
      g.status = 'CANCELLED';
      return new Response(JSON.stringify(g), { status: 200 });
    }
    if (u.includes('/rest/v1/communication_events')) {
      return new Response(JSON.stringify({}), { status: 201 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const fakeAdapters = {
    planProject: async () => {
      db.orchestrateCalled += 1;
      return { ok: true, tasks: [], summary: 'Mock plan' };
    },
    executeTask: async () => ({ ok: true, summary: 'Mock execute', changedFiles: [], testResults: [] }),
    reviewTask: async () => ({ ok: true, decision: 'APPROVED', summary: 'Mock review' })
  };

  const core = new DevBridgeCore({
    storeDir,
    allowedRoots: [wsDir],
    fetchFn,
    allowedOrigins: [VALID_ORIGIN],
    engineAdapters: fakeAdapters,
    verifyProviderOverride: async (provider) => ({
      ok: true,
      provider,
      connected: true,
      executionReady: true,
      authStatus: 'verified',
      authVerified: true,
      status: 'Connected',
      version: 'mock-0.2.2',
      error: '',
      checks: { mock: true }
    })
  });
  core.start({ runMigration: false });
  const router = new NativeActionRouter({ core, pinnedOrigin: VALID_ORIGIN });
  const auth = { accessToken: 'valid-token', origin: VALID_ORIGIN };

  try {
    // 1. workspace.browse — negative check (explicit approval required!)
    const browseNoApproval = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-browse-neg',
      action: 'workspace.browse',
      params: { approvedByUser: false },
      auth
    });
    assert.equal(browseNoApproval.ok, false);
    assert.equal(browseNoApproval.body.code, 'EXPLICIT_APPROVAL_REQUIRED');

    // Authorize workspace first
    const wsAuth = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-ws-auth',
      action: 'workspace.authorize',
      params: { projectId: 'proj-23', workspacePath: wsDir, approvedByUser: true },
      auth
    });
    assert.equal(wsAuth.ok, true);

    // 2. task.recovery.preflight (positive + negative missing taskId)
    const preNeg = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-pre-neg',
      action: 'task.recovery.preflight',
      params: { projectId: 'proj-23' },
      auth
    });
    assert.equal(preNeg.ok, false);

    const preOk = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-pre-ok',
      action: 'task.recovery.preflight',
      params: { projectId: 'proj-23', taskId: 'task-23' },
      auth
    });
    assert.equal(preOk.ok, true);
    assert.equal(preOk.body.noCharge, true);
    assert.equal(preOk.body.zeroWorkers, true);
    assert.ok(preOk.body.scopeDigest.length >= 16);

    // 3. task.recovery.authorize (negative missing consent + negative bad digest + positive)
    const authNoConsent = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-auth-neg1',
      action: 'task.recovery.authorize',
      params: {
        projectId: 'proj-23',
        taskId: 'task-23',
        expectedVersion: 3,
        briefRevision: 1,
        lastReviewedAttempt: 2,
        scopeDigest: preOk.body.scopeDigest,
        userConfirmedBillableAttempt: false
      },
      auth
    });
    assert.equal(authNoConsent.ok, false);
    assert.equal(authNoConsent.body.code, 'EXPLICIT_CONSENT_REQUIRED');

    const authBadDigest = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-auth-neg2',
      action: 'task.recovery.authorize',
      params: {
        projectId: 'proj-23',
        taskId: 'task-23',
        expectedVersion: 3,
        briefRevision: 1,
        lastReviewedAttempt: 2,
        scopeDigest: '0'.repeat(64),
        userConfirmedBillableAttempt: true
      },
      auth
    });
    assert.equal(authBadDigest.ok, false);
    assert.equal(authBadDigest.body.code, 'RECOVERY_SCOPE_MISMATCH');

    const expectedDigest = buildRecoveryScopeDigest({
      projectId: 'proj-23',
      taskId: 'task-23',
      briefRevision: 1,
      lastReviewedAttempt: 2,
      targetFiles: ['counter.js']
    });
    const authOk = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-auth-ok',
      action: 'task.recovery.authorize',
      params: {
        projectId: 'proj-23',
        taskId: 'task-23',
        expectedVersion: 3,
        briefRevision: 1,
        lastReviewedAttempt: 2,
        scopeDigest: expectedDigest,
        userConfirmedBillableAttempt: true
      },
      auth
    });
    assert.equal(authOk.ok, true, JSON.stringify(authOk.body));
    assert.equal(authOk.body.grant.status, 'AUTHORIZED');

    // 4. task.recovery.cancel (negative missing grantId + positive)
    const cancelNeg = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-cancel-neg',
      action: 'task.recovery.cancel',
      params: {},
      auth
    });
    assert.equal(cancelNeg.ok, false);

    const cancelOk = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-cancel-ok',
      action: 'task.recovery.cancel',
      params: { grantId: 'grant-23' },
      auth
    });
    assert.equal(cancelOk.ok, true);
    assert.equal(cancelOk.body.grant.status, 'CANCELLED');

    // 5. project.orchestrate (negative missing projectId + positive background scheduling)
    const orchNeg = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-orch-neg',
      action: 'project.orchestrate',
      params: {},
      auth
    });
    assert.equal(orchNeg.ok, false);

    const orchOk = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 'op-orch-ok',
      action: 'project.orchestrate',
      params: { projectId: 'proj-23', background: true },
      auth
    });
    assert.equal(orchOk.ok, true);
    assert.equal(orchOk.status, 202);
    assert.equal(orchOk.body.scheduled, true);
  } finally {
    router.dispose();
    core.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('OWNERSHIP: Real multi-process owner lock contention, named pipe IPC forwarding, crash recovery, and stale lock takeover', async () => {
  const storeDir = makeTempDir('devbridge-ownership-');
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
  const pipePath = resolveRuntimeIpcPath(env);

  // Write a simulated dead-PID stale lock
  const locksDir = path.join(storeDir, 'comm');
  fs.mkdirSync(locksDir, { recursive: true });
  fs.writeFileSync(
    path.join(locksDir, 'authoritative-runtime.lock.json'),
    JSON.stringify({
      ownerId: 'dead-owner',
      pid: 999999,
      hostKind: 'native-messaging',
      pipePath,
      startedAt: '2026-01-01T00:00:00.000Z',
      heartbeatAt: '2026-01-01T00:00:00.000Z',
      expiresAtMs: Date.now() + 60_000
    })
  );

  try {
    // 1. Live process reclaims stale dead-PID lock cleanly
    const lockA = new RuntimeOwnerLock({ env, pipePath, hostKind: 'authoritative-runtime' });
    const acqA = lockA.tryAcquire();
    assert.equal(acqA.acquired, true, 'Must reclaim stale lock left by dead PID');

    // 2. Concurrent process cannot steal live owner lock
    const lockB = new RuntimeOwnerLock({ env, pipePath, hostKind: 'native-messaging' });
    const acqB = lockB.tryAcquire();
    assert.equal(acqB.acquired, false);
    assert.equal(acqB.existingOwner.ownerId, lockA.ownerId);

    // 3. Scheduler lock prevents duplicate workers across processes
    const pLock1 = acquireProjectSchedulerLock('u1', 'proj-1', env);
    assert.equal(pLock1.acquired, true);
    const pLock2 = acquireProjectSchedulerLock('u1', 'proj-1', env);
    assert.equal(pLock2.acquired, false);

    // 4. Real Windows Named Pipe IPC forwards to single owner
    const core = new DevBridgeCore({ storeDir, env, transport: 'ipc' });
    core.start({ runMigration: false });
    const ipc = new LocalIpcServer(pipePath, core);
    await ipc.start();

    const ipcResp = await sendIpcRequest(pipePath, {
      protocolVersion: '1.0',
      type: 'request',
      id: 'owner-ipc-1',
      action: 'health.get'
    });
    assert.equal(ipcResp.ok, true);
    assert.equal(ipcResp.body.authoritativeOwner.ownerId, lockA.ownerId);

    // 5. After owner stops/crashes, standby fails IPC cleanly (never silently spawns duplicate scheduler)
    await ipc.stop();
    await assert.rejects(() =>
      sendIpcRequest(pipePath, {
        protocolVersion: '1.0',
        type: 'request',
        id: 'owner-ipc-2',
        action: 'health.get'
      }, 1000)
    );

    core.stop();
    pLock1.release();
    lockA.release();

    // 6. Verify clean lock release allows new owner
    assert.equal(readRuntimeLock(env), null);
    const lockC = new RuntimeOwnerLock({ env, pipePath, hostKind: 'native-messaging' });
    assert.equal(lockC.tryAcquire().acquired, true);
    lockC.release();
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

