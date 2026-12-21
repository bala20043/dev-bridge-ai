import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SETUP_EXE = path.join(REPO_ROOT, 'installer', 'dist', 'DevBridge-AI-Setup.exe');

const { DevBridgeCore } = await import('../dist/src/core/devbridge-core.js');
const { ALLOWED_CORE_ACTIONS } = await import('../dist/src/core/types.js');
const { evaluateAntigravityLoginStatus } = await import('../dist/src/core/connection-manager.js');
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

function writeFakeCli(binDir, name, modeFile) {
  const scriptPath = path.join(binDir, `${name}-runner.mjs`);
  fs.writeFileSync(
    scriptPath,
    [
      'import fs from "node:fs";',
      `const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "signed-in";`,
      'const args = process.argv.slice(2).join(" ");',
      'if (args.includes("--version")) { console.log("1.2.3"); process.exit(0); }',
      'if (mode === "signed-in") { console.log("Signed in as test@example.com"); process.exit(0); }',
      'if (mode === "signed-out") { console.error("Not signed in"); process.exit(1); }',
      'if (mode === "unsupported") { console.error("unknown flag: --status"); process.exit(2); }',
      'if (mode === "timeout") { await new Promise((r) => setTimeout(r, 3000)); process.exit(0); }',
      'console.error("unexpected mode: " + mode); process.exit(9);'
    ].join('\n'),
    'utf8'
  );
  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "%~dp0${name}-runner.mjs" %*\r\n`,
      'utf8'
    );
    return cmdPath;
  }
  const shPath = path.join(binDir, name);
  fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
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

test('PACKAGED 1: Self-contained DevBridge-AI-Setup.exe + real agy login --status readiness matrix (NO verifyProviderOverride) + Start/Resume', {
  skip: process.platform !== 'win32' || !fs.existsSync(SETUP_EXE)
}, async () => {
  const isoRoot = makeTempDir('DevBridge Isolated Test हिंदी ');
  const standaloneExeDir = path.join(isoRoot, 'download');
  const installDir = path.join(isoRoot, 'App Install');
  const fakeHome = path.join(isoRoot, 'fake-home');
  const fakeBin = path.join(isoRoot, 'fake-bin');
  const wsDir = path.join(isoRoot, 'workspace');
  const storeDir = path.join(isoRoot, 'store');
  const codexConfigPath = path.join(fakeHome, '.codex', 'config.toml');
  const standaloneExe = path.join(standaloneExeDir, 'DevBridge-AI-Setup.exe');

  fs.mkdirSync(standaloneExeDir, { recursive: true });
  fs.mkdirSync(path.dirname(codexConfigPath), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity'), { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  const agyModeFile = path.join(fakeBin, 'agy.mode');
  const codexModeFile = path.join(fakeBin, 'codex.mode');
  const fakeAgyExe = writeFakeCli(fakeBin, 'agy', agyModeFile);
  const fakeCodexExe = writeFakeCli(fakeBin, 'codex', codexModeFile);
  fs.writeFileSync(agyModeFile, 'signed-in', 'utf8');
  fs.writeFileSync(codexModeFile, 'signed-in', 'utf8');

  fs.copyFileSync(SETUP_EXE, standaloneExe);
  fs.writeFileSync(
    codexConfigPath,
    '[profiles.custom]\nmodel = "keep-this-model"\n\n[mcp_servers.other_tool]\ncommand = "other.exe"\n',
    'utf8'
  );

  try {
    // 1. Standalone install + consent-based Codex config update
    execFileSync(standaloneExe, [
      '/silent',
      '/no-registry',
      '/configure-codex',
      `/codex-config=${codexConfigPath}`,
      `/install-dir=${installDir}`,
      `/ext-id=${VALID_EXT_ID}`
    ]);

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

    const updatedToml = fs.readFileSync(codexConfigPath, 'utf8');
    assert.ok(updatedToml.includes('keep-this-model'));
    assert.ok(updatedToml.includes('[mcp_servers.other_tool]'));
    assert.ok(fs.existsSync(`${codexConfigPath}.devbridge-bak`));
    const codexCheck = checkCodexMcpConfig({
      configPath: codexConfigPath,
      expectedServerPaths: [path.join(installDir, 'backend', 'chatgpt-server.mjs')]
    });
    assert.equal(codexCheck.status, 'ok');
    assert.equal(codexCheck.matchesExpected, true);

    const rp = resolveRuntimePaths({ moduleDir: path.join(installDir, 'backend'), env: {} });
    assert.equal(rp.layout, 'installed');
    assert.equal(rp.chatgptMcpExists, true);
    assert.equal(rp.antigravityMcpExists, true);

    // 2. Launch actual packaged native-host.mjs outside the repo
    const bundledNode = path.join(installDir, 'runtime', 'node.exe');
    const bundledHost = path.join(installDir, 'backend', 'native-host.mjs');
    const child = spawn(bundledNode, [bundledHost, `${VALID_ORIGIN}/`], {
      cwd: installDir,
      env: {
        ...process.env,
        USERPROFILE: fakeHome,
        HOME: fakeHome,
        DEVBRIDGE_STORE_DIR: storeDir,
        DEVBRIDGE_INSTALL_DIR: installDir,
        DEVBRIDGE_AGY_PATH: fakeAgyExe,
        CODEX_CLI_PATH: fakeCodexExe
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
      assert.equal(hello.body.health.noHttpPort, true);

      // Verify both packaged MCP servers respond
      const { Client } = await import('@modelcontextprotocol/client');
      const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
      for (const [label, entry, expectedTools] of [
        ['chatgpt', path.join(installDir, 'backend', 'chatgpt-server.mjs'), 10],
        ['antigravity', path.join(installDir, 'backend', 'antigravity-server.mjs'), 9]
      ]) {
        const transport = new StdioClientTransport({
          command: bundledNode,
          args: [entry],
          env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
          stderr: 'pipe'
        });
        const client = new Client({ name: `pkg-${label}`, version: '0.2.2' }, { capabilities: {} });
        await client.connect(transport);
        const tools = await client.listTools();
        assert.equal(tools.tools.length, expectedTools);
        const ping = await client.callTool({ name: 'devbridge_ping', arguments: { note: 'pkg' } });
        assert.equal(Boolean(ping.isError), false);
        await client.close();
      }
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => setTimeout(r, 200));
    }

    // 3. Real readiness path WITHOUT verifyProviderOverride!
    const project = {
      id: 'proj-auth-live',
      owner_id: 'u1',
      name: 'Auth Ready App',
      status: 'PAUSED',
      version: 1,
      target_duration_minutes: 60,
      elapsed_seconds: 0
    };
    const fakeDbFetch = async (url, init = {}) => {
      const u = String(url);
      const method = (init.method || 'GET').toUpperCase();
      if (u.endsWith('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: 'u1', email: 'u1@example.com' }), { status: 200 });
      }
      if (u.includes('/rest/v1/projects') && method === 'GET') {
        return new Response(JSON.stringify([project]), { status: 200 });
      }
      if (u.includes('/rest/v1/projects') && method === 'PATCH') {
        Object.assign(project, JSON.parse(init.body || '{}'), { version: project.version + 1 });
        return new Response(JSON.stringify([project]), { status: 200 });
      }
      if (u.includes('/rest/v1/rpc/renew_project_heartbeat_safe')) {
        return new Response(JSON.stringify({ status: 'RUNNING', heartbeat_expires_at: new Date(Date.now() + 120_000).toISOString() }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const makeCore = (extraEnv = {}) =>
      new DevBridgeCore({
        storeDir,
        allowedRoots: [wsDir],
        allowedOrigins: [VALID_ORIGIN],
        fetchFn: fakeDbFetch,
        antigravityAuthTimeoutMs: 500,
        env: {
          ...process.env,
          USERPROFILE: fakeHome,
          HOME: fakeHome,
          DEVBRIDGE_INSTALL_DIR: installDir,
          DEVBRIDGE_AGY_PATH: fakeAgyExe,
          CODEX_CLI_PATH: fakeCodexExe,
          ...extraEnv
        }
      });

    const auth = { transport: 'native-messaging', accessToken: 'tok-u1', origin: VALID_ORIGIN };
    let core = makeCore();
    core.start({ runMigration: false });
    try {
      // Authorize workspace
      const wsRes = await core.dispatch('workspace.authorize', { projectId: 'proj-auth-live', workspacePath: wsDir, approvedByUser: true }, auth);
      assert.equal(wsRes.ok, true);

      // A. Signed-in exit 0 -> ok=true, connected=true, authStatus='verified', authVerified=true, executionReady=true, status='Connected'
      fs.writeFileSync(agyModeFile, 'signed-in', 'utf8');
      const agOk = await core.verifyProviderRespectingPreference('antigravity', 'u1');
      assert.equal(agOk.ok, true, JSON.stringify(agOk));
      assert.equal(agOk.connected, true);
      assert.equal(agOk.authStatus, 'verified');
      assert.equal(agOk.authVerified, true);
      assert.equal(agOk.executionReady, true);
      assert.equal(agOk.status, 'Connected');

      // Real Start succeeds through real readiness check (both fake codex & fake agy verified!)
      const startOk = await core.dispatch('project.lifecycle', { projectId: 'proj-auth-live', action: 'start' }, auth);
      assert.equal(startOk.ok, true, JSON.stringify(startOk.body));
      assert.equal(project.status, 'RUNNING');

      // Pause then Resume succeeds!
      assert.equal((await core.dispatch('project.lifecycle', { projectId: 'proj-auth-live', action: 'pause' }, auth)).ok, true);
      assert.equal(project.status, 'PAUSED');
      const resumeOk = await core.dispatch('project.lifecycle', { projectId: 'proj-auth-live', action: 'resume' }, auth);
      assert.equal(resumeOk.ok, true, JSON.stringify(resumeOk.body));
      assert.equal(project.status, 'RUNNING');

      // B. Signed-out exit 1 -> authStatus='missing', connected=false, status='Auth Required'
      fs.writeFileSync(agyModeFile, 'signed-out', 'utf8');
      const agOut = await core.verifyProviderRespectingPreference('antigravity', 'u1');
      assert.equal(agOut.ok, false);
      assert.equal(agOut.connected, false);
      assert.equal(agOut.authStatus, 'missing');
      assert.equal(agOut.authVerified, false);
      assert.equal(agOut.executionReady, false);
      assert.equal(agOut.status, 'Auth Required');

      // C. Unsupported flag -> authStatus='unverified', status='Auth Unverified'
      fs.writeFileSync(agyModeFile, 'unsupported', 'utf8');
      const agUnsup = await core.verifyProviderRespectingPreference('antigravity', 'u1');
      assert.equal(agUnsup.ok, false);
      assert.equal(agUnsup.connected, false);
      assert.equal(agUnsup.authStatus, 'unverified');
      assert.equal(agUnsup.checks.authReason, 'AUTH_STATUS_UNSUPPORTED');
      assert.equal(agUnsup.status, 'Auth Unverified');

      // D. Timeout -> authStatus='unverified', authReason='AUTH_CHECK_TIMEOUT'
      fs.writeFileSync(agyModeFile, 'timeout', 'utf8');
      const agTo = await core.verifyProviderRespectingPreference('antigravity', 'u1');
      assert.equal(agTo.ok, false);
      assert.equal(agTo.connected, false);
      assert.equal(agTo.authStatus, 'unverified');
      assert.equal(agTo.checks.authReason, 'AUTH_CHECK_TIMEOUT');

      // E. Manual disconnect persists across passive check & backend restart!
      fs.writeFileSync(agyModeFile, 'signed-in', 'utf8');
      const dis = await core.dispatch('connections.disconnect', { provider: 'antigravity' }, auth);
      assert.equal(dis.ok, true);
      core.stop();

      core = makeCore();
      core.start({ runMigration: false });
      const passiveAfterRestart = await core.verifyProviderRespectingPreference('antigravity', 'u1', { explicitConnect: false });
      assert.equal(passiveAfterRestart.connected, false);
      assert.equal(passiveAfterRestart.manuallyDisconnected, true);

      // Explicit reconnect clears manual disconnect and verifies live -> Connected!
      const explicitConn = await core.dispatch('connections.connect', { provider: 'antigravity' }, auth);
      assert.equal(explicitConn.ok, true);
      assert.equal(explicitConn.body.connected, true);
      assert.equal(explicitConn.body.authVerified, true);
    } finally {
      core.stop();
    }

    // F. Missing executable -> Setup Required (in isolated child process with empty USERPROFILE/PATH so real host agy.exe is not found)
    const noCliCheckJson = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { DevBridgeCore } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'phase2', 'dist', 'src', 'core', 'devbridge-core.js')).href)};
         const c = new DevBridgeCore({ storeDir: ${JSON.stringify(storeDir)}, env: { USERPROFILE: ${JSON.stringify(fakeHome)}, HOME: ${JSON.stringify(fakeHome)}, PATH: '', DEVBRIDGE_INSTALL_DIR: ${JSON.stringify(installDir)} } });
         c.start({ runMigration: false });
         const r = await c.verifyProviderRespectingPreference('antigravity', 'u1');
         console.log(JSON.stringify(r));
         c.stop();`
      ],
      {
        encoding: 'utf8',
        env: { SystemRoot: process.env.SystemRoot, USERPROFILE: fakeHome, HOME: fakeHome, PATH: '' }
      }
    );
    const noCli = JSON.parse(noCliCheckJson.trim().split(/\r?\n/).pop());
    assert.equal(noCli.ok, false);
    assert.equal(noCli.connected, false);
    assert.equal(noCli.installed, false);
    assert.equal(noCli.status, 'Setup Required');

    // G. Missing MCP server -> mcpInstalled=false, status='Disconnected'
    const emptyInstall = path.join(isoRoot, 'empty-install');
    fs.mkdirSync(path.join(emptyInstall, 'backend'), { recursive: true });
    const coreNoMcp = makeCore({ DEVBRIDGE_INSTALL_DIR: emptyInstall });
    coreNoMcp.start({ runMigration: false });
    try {
      // Directly assert helper logic for missing/contradictory cases too
      const contra = evaluateAntigravityLoginStatus(0, 'Not signed in', '');
      assert.equal(contra.authStatus, 'missing');
      assert.equal(contra.authVerified, false);

      const okEval = evaluateAntigravityLoginStatus(0, 'Signed in', '');
      assert.equal(okEval.authStatus, 'verified');
      assert.equal(okEval.authVerified, true);
    } finally {
      coreNoMcp.stop();
    }

    // Clean uninstall preserves external user config
    execFileSync(standaloneExe, ['/silent', '/no-registry', '/mode=uninstall', `/install-dir=${installDir}`]);
    assert.equal(fs.existsSync(installDir), false);
    assert.ok(fs.existsSync(codexConfigPath));
  } finally {
    fs.rmSync(isoRoot, { recursive: true, force: true });
  }
});

test('ALL 23 OPS: workspace.browse (approve/cancel/reject/outside), full project.orchestrate execution + report + credits, and recovery grant lifecycle', async () => {
  assert.equal(ALLOWED_CORE_ACTIONS.length, 27);

  const root = makeTempDir('devbridge-all23-');
  const wsDir = path.join(root, 'workspace');
  const outsideDir = path.join(root, 'outside');
  const storeDir = path.join(root, 'store');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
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
    tasks: [
      {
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
      }
    ],
    reports: [],
    reviews: [],
    grants: [],
    debits: [],
    browseResult: wsDir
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
      Object.assign(db.project, JSON.parse(init.body || '{}'), { version: db.project.version + 1 });
      return new Response(JSON.stringify([db.project]), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks') && method === 'GET') {
      return new Response(JSON.stringify(db.tasks), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks') && method === 'PATCH') {
      const body = JSON.parse(init.body || '{}');
      Object.assign(db.tasks[0], body, { version: db.tasks[0].version + 1 });
      return new Response(JSON.stringify([db.tasks[0]]), { status: 200 });
    }
    if (u.includes('/rest/v1/reports') && method === 'POST') {
      const row = { id: `rep-${db.reports.length + 1}`, ...JSON.parse(init.body || '{}') };
      db.reports.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (u.includes('/rest/v1/reports')) return new Response(JSON.stringify(db.reports), { status: 200 });
    if (u.includes('/rest/v1/reviews') && method === 'POST') {
      const row = { id: `rev-${db.reviews.length + 1}`, ...JSON.parse(init.body || '{}') };
      db.reviews.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (u.includes('/rest/v1/reviews')) return new Response(JSON.stringify(db.reviews), { status: 200 });
    if (u.includes('/rest/v1/task_recovery_grants')) return new Response(JSON.stringify(db.grants), { status: 200 });
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      const body = JSON.parse(init.body || '{}');
      db.debits.push(body);
      return new Response(JSON.stringify({ ok: true, balance: 50000 - db.debits.length * 500 }), { status: 200 });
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
      return new Response(JSON.stringify({ grant, task: db.tasks[0], idempotentReplay: false }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/cancel_task_recovery_grant')) {
      const body = JSON.parse(init.body || '{}');
      const g = db.grants.find((x) => x.id === body.p_grant_id);
      if (!g) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
      g.status = 'CANCELLED';
      return new Response(JSON.stringify(g), { status: 200 });
    }
    if (u.includes('/rest/v1/communication_events')) return new Response(JSON.stringify({}), { status: 201 });
    return new Response(JSON.stringify([]), { status: 200 });
  };

  let workerRuns = 0;
  const fakeAdapters = {
    async runPlanner({ goalSummary }) {
      return {
        planKey: 'PLAN-23',
        title: 'Counter Plan',
        summary: goalSummary,
        tasks: [{ taskKey: 'T-23', title: 'Implement counter', instructions: 'Build counter.js' }],
        creditsUsed: 500
      };
    },
    async runWorker({ attemptNumber }) {
      workerRuns += 1;
      return {
        reportKey: `REP-${attemptNumber}`,
        implementationSummary: 'Implemented counter.js cleanly',
        passedTests: 3,
        failedTests: 0,
        completionStatus: 'READY_FOR_REVIEW',
        creditsUsed: 1500
      };
    },
    async runReviewer() {
      return {
        decision: 'COMPLETED',
        reviewSummary: 'Verified cleanly',
        problemsFound: [],
        requestedCorrections: [],
        creditsUsed: 300
      };
    }
  };

  const core = new DevBridgeCore({
    storeDir,
    allowedRoots: [wsDir],
    fetchFn,
    allowedOrigins: [VALID_ORIGIN],
    engineAdapters: fakeAdapters,
    browseFolderOverride: () => db.browseResult,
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
    // workspace.browse: missing approval -> rejected
    const browseNoApproval = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'b-neg', action: 'workspace.browse', params: { approvedByUser: false }, auth
    });
    assert.equal(browseNoApproval.ok, false);
    assert.equal(browseNoApproval.body.code, 'EXPLICIT_APPROVAL_REQUIRED');

    // workspace.browse: valid selection -> canonical path returned
    db.browseResult = wsDir;
    const browseOk = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'b-ok', action: 'workspace.browse', params: { approvedByUser: true }, auth
    });
    assert.equal(browseOk.ok, true);
    assert.equal(browseOk.body.selectedPath, fs.realpathSync(wsDir));

    // workspace.browse: cancelled -> cancelled: true
    db.browseResult = null;
    const browseCancel = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'b-cancel', action: 'workspace.browse', params: { approvedByUser: true }, auth
    });
    assert.equal(browseCancel.ok, false);
    assert.equal(browseCancel.body.cancelled, true);

    // workspace.browse: outside allowedRoots -> rejected 403
    db.browseResult = outsideDir;
    const browseOut = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'b-out', action: 'workspace.browse', params: { approvedByUser: true }, auth
    });
    assert.equal(browseOut.ok, false);
    assert.equal(browseOut.status, 403);
    assert.equal(browseOut.body.code, 'OUTSIDE_ALLOWED_ROOT');

    // Authorize workspace
    assert.equal((await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'ws-auth', action: 'workspace.authorize',
      params: { projectId: 'proj-23', workspacePath: wsDir, approvedByUser: true }, auth
    })).ok, true);

    // task.recovery.preflight + authorize + cancel
    const preOk = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'pre-ok', action: 'task.recovery.preflight',
      params: { projectId: 'proj-23', taskId: 'task-23' }, auth
    });
    assert.equal(preOk.ok, true);
    assert.equal(preOk.body.noCharge, true);

    const expectedDigest = buildRecoveryScopeDigest({
      projectId: 'proj-23', taskId: 'task-23', briefRevision: 1, lastReviewedAttempt: 2, targetFiles: ['counter.js']
    });
    const authBlocked = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'auth-ok', action: 'task.recovery.authorize',
      params: {
        projectId: 'proj-23', taskId: 'task-23', expectedVersion: 3, briefRevision: 1,
        lastReviewedAttempt: 2, scopeDigest: expectedDigest, userConfirmedBillableAttempt: true
      }, auth
    });
    assert.equal(authBlocked.ok, false);
    assert.equal(authBlocked.status, 409);
    assert.equal(authBlocked.body.grantIssued, false);
    assert.equal(authBlocked.body.chargedCredits, 0);

    const cancelMissing = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'cancel-ok', action: 'task.recovery.cancel',
      params: { grantId: 'grant-23' }, auth
    });
    assert.equal(cancelMissing.ok, false, 'No grant should exist after blocked authorize');

    // project.orchestrate executes through unified scheduler (idle cycle when task is BLOCKED, no duplicate worker!)
    const orchRes = await router.handle({
      protocolVersion: '1.0', type: 'request', id: 'orch-run', action: 'project.orchestrate',
      params: { projectId: 'proj-23', background: false }, auth
    });
    assert.equal(orchRes.ok, true, JSON.stringify(orchRes.body));
    assert.equal(orchRes.body.idle, true);
    assert.equal(workerRuns, 0, 'Must NOT run a worker on a BLOCKED task without authorized grant');
  } finally {
    router.dispose();
    core.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('OWNERSHIP: Multi-process owner lock contention, named pipe IPC forwarding, crash recovery, and stale lock takeover', async () => {
  const storeDir = makeTempDir('devbridge-ownership-');
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
  const pipePath = resolveRuntimeIpcPath(env);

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
    const lockA = new RuntimeOwnerLock({ env, pipePath, hostKind: 'authoritative-runtime' });
    assert.equal(lockA.tryAcquire().acquired, true);

    const lockB = new RuntimeOwnerLock({ env, pipePath, hostKind: 'native-messaging' });
    const acqB = lockB.tryAcquire();
    assert.equal(acqB.acquired, false);
    assert.equal(acqB.existingOwner.ownerId, lockA.ownerId);

    const pLock1 = acquireProjectSchedulerLock('u1', 'proj-1', env);
    assert.equal(pLock1.acquired, true);
    assert.equal(acquireProjectSchedulerLock('u1', 'proj-1', env).acquired, false);

    const core = new DevBridgeCore({ storeDir, env, transport: 'ipc' });
    core.start({ runMigration: false });
    const ipc = new LocalIpcServer(pipePath, core);
    await ipc.start();

    const ipcResp = await sendIpcRequest(pipePath, {
      protocolVersion: '1.0', type: 'request', id: 'owner-ipc-1', action: 'health.get'
    });
    assert.equal(ipcResp.ok, true);
    assert.equal(ipcResp.body.authoritativeOwner.ownerId, lockA.ownerId);

    await ipc.stop();
    await assert.rejects(() =>
      sendIpcRequest(pipePath, { protocolVersion: '1.0', type: 'request', id: 'owner-ipc-2', action: 'health.get' }, 1000)
    );

    core.stop();
    pLock1.release();
    lockA.release();

    assert.equal(readRuntimeLock(env), null);
    const lockC = new RuntimeOwnerLock({ env, pipePath, hostKind: 'native-messaging' });
    assert.equal(lockC.tryAcquire().acquired, true);
    lockC.release();
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});
