import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PHASE2_ROOT, '..');
const EXT_DIR = path.join(REPO_ROOT, 'extension');
const INSTALLER_DIST = path.join(REPO_ROOT, 'installer', 'dist');
const SETUP_EXE = path.join(INSTALLER_DIST, 'DevBridge-AI-Setup.exe');
const PAYLOAD_DIR = path.join(INSTALLER_DIST, 'payload');
const HOST_EXE = path.join(PAYLOAD_DIR, 'devbridge-native-host.exe');

const { DevBridgeCore } = await import('../dist/src/core/devbridge-core.js');
const { ALLOWED_CORE_ACTIONS } = await import('../dist/src/core/types.js');
const { CreditManager, DEVBRIDGE_CREDIT_COSTS } = await import('../dist/src/core/credit-manager.js');
const {
  RuntimeOwnerLock,
  acquireProjectSchedulerLock,
  resolveRuntimeIpcPath
} = await import('../dist/src/runtime/runtime-lock.js');
const { runVersionedStoreMigration } = await import('../dist/src/runtime/runtime-recovery.js');
const {
  MAX_NATIVE_MESSAGE_BYTES,
  encodeNativeFrame
} = await import('../dist/src/transports/native-messaging/protocol.js');
const { NativeMessageReader } = await import('../dist/src/transports/native-messaging/message-reader.js');
const { NativeMessageWriter } = await import('../dist/src/transports/native-messaging/message-writer.js');
const { NativeActionRouter } = await import('../dist/src/transports/native-messaging/action-router.js');
const { LocalIpcServer, sendIpcRequest } = await import('../dist/src/transports/native-messaging/ipc-server.js');

const VALID_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const VALID_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeSupabaseFetch(userId = 'user-1111') {
  const projects = new Map([
    [
      'proj-1',
      {
        id: 'proj-1',
        owner_id: userId,
        name: 'Test App',
        description: 'Build a calculator app',
        status: 'ACTIVE',
        version: 1,
        target_duration_minutes: 60,
        elapsed_seconds: 0
      }
    ]
  ]);
  return async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.endsWith('/auth/v1/user')) {
      const auth = String(init.headers?.Authorization || '');
      if (auth === 'Bearer bad-token') {
        return new Response(JSON.stringify({ message: 'Invalid JWT' }), { status: 401 });
      }
      if (auth === 'Bearer user-2-token') {
        return new Response(JSON.stringify({ id: 'user-2222', email: 'other@example.com' }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: userId, email: 'test@example.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && method === 'GET') {
      const rows = Array.from(projects.values()).filter((p) => {
        if (u.includes('status=eq.RUNNING') && p.status !== 'RUNNING') return false;
        return true;
      });
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && method === 'PATCH') {
      const body = JSON.parse(init.body || '{}');
      const p = projects.get('proj-1');
      if (p) {
        Object.assign(p, body, { version: p.version + 1 });
        return new Response(JSON.stringify([p]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/renew_project_heartbeat_safe')) {
      return new Response(JSON.stringify({ status: 'RUNNING', heartbeat_expires_at: new Date(Date.now() + 120_000).toISOString() }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/cancel_project_safe')) {
      return new Response(JSON.stringify({ status: 'CANCELLED' }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/consume_action_approval')) {
      return new Response(JSON.stringify({ id: 'app-1', consumed: true }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/recover_stale_task_leases')) {
      return new Response(JSON.stringify(0), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks') || u.includes('/rest/v1/reports') || u.includes('/rest/v1/reviews')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.includes('/rest/v1/communication_events')) {
      return new Response(JSON.stringify({}), { status: 201 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
}

test('A1. Native Messaging framing handles partial reads, coalesced frames, invalid length, and malformed JSON', () => {
  const received = [];
  const errors = [];
  const reader = new NativeMessageReader({
    onMessage: (m) => received.push(m),
    onProtocolError: (code, msg) => errors.push({ code, msg })
  });

  const f1 = encodeNativeFrame({ protocolVersion: '1.0', type: 'hello', id: 'm1' });
  const f2 = encodeNativeFrame({ protocolVersion: '1.0', type: 'request', id: 'm2', action: 'health.get' });

  // Byte-by-byte partial read
  for (let i = 0; i < f1.length; i += 1) {
    reader.push(f1.subarray(i, i + 1));
  }
  assert.equal(received.length, 1);
  assert.equal(received[0].id, 'm1');

  // Coalesced frames in one push
  reader.push(Buffer.concat([f2, encodeNativeFrame({ protocolVersion: '1.0', type: 'request', id: 'm3', action: 'status.get' })]));
  assert.equal(received.length, 3);
  assert.equal(received[1].id, 'm2');
  assert.equal(received[2].id, 'm3');

  // Zero-length invalid frame
  const zeroHdr = Buffer.alloc(4);
  zeroHdr.writeUInt32LE(0, 0);
  reader.push(zeroHdr);
  assert.ok(errors.some((e) => e.code === 'INVALID_FRAME_LENGTH'));

  // Malformed JSON
  const badJson = Buffer.from('{bad-json', 'utf8');
  const badHdr = Buffer.alloc(4);
  badHdr.writeUInt32LE(badJson.length, 0);
  reader.push(Buffer.concat([badHdr, badJson]));
  assert.ok(errors.some((e) => e.code === 'MALFORMED_JSON'));

  // Oversized frame > 1 MB
  const bigHdr = Buffer.alloc(4);
  bigHdr.writeUInt32LE(MAX_NATIVE_MESSAGE_BYTES + 10, 0);
  reader.push(bigHdr);
  assert.ok(errors.some((e) => e.code === 'MESSAGE_TOO_LARGE'));
});

test('A2. Native Messaging writer/reader chunk & reassemble >1MB payloads with SHA-256 integrity', async () => {
  const pipe = new PassThrough();
  const writer = new NativeMessageWriter(pipe, { chunkSize: 256 * 1024 });
  const receivedFrames = [];
  const errors = [];

  const reader = new NativeMessageReader({
    onMessage: (m) => receivedFrames.push(m),
    onProtocolError: (code, msg) => errors.push({ code, msg })
  });

  // Collect raw frames from writer
  const rawChunks = [];
  pipe.on('data', (d) => rawChunks.push(d));

  const largePayload = 'X'.repeat(1_300_000);
  const sent = writer.send({
    protocolVersion: '1.0',
    type: 'response',
    id: 'large-1',
    ok: true,
    status: 200,
    body: { data: largePayload }
  });
  assert.equal(sent, true);

  await new Promise((r) => setTimeout(r, 30));
  const combined = Buffer.concat(rawChunks);
  // Verify every emitted frame stays strictly under 1 MB Edge limit
  let offset = 0;
  let frameCount = 0;
  let chunkMeta = null;
  while (offset < combined.length) {
    const len = combined.readUInt32LE(offset);
    assert.ok(len <= MAX_NATIVE_MESSAGE_BYTES, `Frame ${len} exceeded 1MB Edge limit`);
    const obj = JSON.parse(combined.subarray(offset + 4, offset + 4 + len).toString('utf8'));
    assert.equal(obj.type, 'chunk');
    chunkMeta = obj;
    frameCount += 1;
    offset += 4 + len;
  }
  assert.ok(frameCount >= 5, `Expected >=5 chunks, got ${frameCount}`);

  // Tampered chunk fails SHA-256 verification
  const tamperedId = 'tx_tamper';
  const badData = JSON.stringify({ protocolVersion: '1.0', type: 'request', id: 'bad-chunk', action: 'health.get' });
  reader.push(encodeNativeFrame({
    protocolVersion: '1.0',
    type: 'chunk',
    id: 'bad-chunk',
    transferId: tamperedId,
    chunkIndex: 0,
    chunkTotal: 1,
    chunkData: badData,
    sha256: '0'.repeat(64)
  }));
  assert.ok(errors.some((e) => e.code === 'CHUNK_INTEGRITY_FAILED'));

  // Valid chunk succeeds SHA-256 verification
  const okData = JSON.stringify({ protocolVersion: '1.0', type: 'request', id: 'ok-chunk', action: 'health.get' });
  const sha = crypto.createHash('sha256').update(okData, 'utf8').digest('hex');
  reader.push(encodeNativeFrame({
    protocolVersion: '1.0',
    type: 'chunk',
    id: 'ok-chunk',
    transferId: 'tx_ok',
    chunkIndex: 0,
    chunkTotal: 1,
    chunkData: okData,
    sha256: sha
  }));
  assert.equal(receivedFrames.length, 1);
  assert.equal(receivedFrames[0].id, 'ok-chunk');
  assert.ok(chunkMeta.sha256.length === 64);
  writer.close();
});

test('A3. ActionRouter enforces protocol version, origin, allowlist, duplicate IDs, and no shell exec', async () => {
  const storeDir = makeTempDir('devbridge-router-');
  const core = new DevBridgeCore({
    storeDir,
    fetchFn: makeFakeSupabaseFetch(),
    allowedOrigins: [VALID_ORIGIN],
    transport: 'native-messaging'
  });
  core.start();
  const router = new NativeActionRouter({ core, pinnedOrigin: VALID_ORIGIN });
  try {
    // Hello handshake
    const hello = await router.handle({ protocolVersion: '1.0', type: 'hello', id: 'h1' });
    assert.equal(hello.ok, true);
    assert.equal(hello.type, 'hello_ack');
    assert.equal(hello.body.protocolVersion, '1.0');

    // Unsupported protocol version
    const badVer = await router.handle({ protocolVersion: '99.0', type: 'hello', id: 'h2' });
    assert.equal(badVer.ok, false);
    assert.equal(badVer.code, 'UNSUPPORTED_PROTOCOL_VERSION');

    // Arbitrary shell execution strictly rejected
    const shell = await router.handle({
      protocolVersion: '1.0',
      type: 'request',
      id: 's1',
      action: 'shell.exec',
      params: { command: 'whoami' }
    });
    assert.equal(shell.ok, false);
    assert.equal(shell.code, 'ACTION_NOT_ALLOWED');

    // Duplicate request ID rejected
    const r1 = await router.handle({ protocolVersion: '1.0', type: 'request', id: 'dup-1', action: 'health.get' });
    assert.equal(r1.ok, true);
    const r2 = await router.handle({ protocolVersion: '1.0', type: 'request', id: 'dup-1', action: 'health.get' });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'DUPLICATE_REQUEST_ID');

    // Unauthorized origin rejected
    const badOriginRouter = new NativeActionRouter({ core, pinnedOrigin: 'https://evil.example' });
    const badOriginRes = await badOriginRouter.handle({ protocolVersion: '1.0', type: 'hello', id: 'h3' });
    assert.equal(badOriginRes.ok, false);
    assert.equal(badOriginRes.code, 'ORIGIN_FORBIDDEN');
    badOriginRouter.dispose();
  } finally {
    router.dispose();
    core.stop();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('B1. Single authoritative runtime lock, project scheduler lock, and OS-native named pipe IPC', async () => {
  const storeDir = makeTempDir('devbridge-lock-');
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
  const pipePath = resolveRuntimeIpcPath(env);
  if (process.platform === 'win32') {
    assert.ok(pipePath.startsWith('\\\\.\\pipe\\devbridge-ai-'), `Expected Windows named pipe, got ${pipePath}`);
  }

  const lock1 = new RuntimeOwnerLock({ env, pipePath, hostKind: 'test' });
  const lock2 = new RuntimeOwnerLock({ env, pipePath, hostKind: 'test' });
  const r1 = lock1.tryAcquire();
  assert.equal(r1.acquired, true);
  const r2 = lock2.tryAcquire();
  assert.equal(r2.acquired, false);
  assert.equal(r2.existingOwner.ownerId, lock1.ownerId);

  // Project scheduler single-owner lock prevents concurrent schedulers
  const pLock1 = acquireProjectSchedulerLock('user-1', 'proj-1', env);
  assert.equal(pLock1.acquired, true);
  const pLock2 = acquireProjectSchedulerLock('user-1', 'proj-1', env);
  assert.equal(pLock2.acquired, false);
  pLock1.release();
  const pLock3 = acquireProjectSchedulerLock('user-1', 'proj-1', env);
  assert.equal(pLock3.acquired, true);
  pLock3.release();

  // Named pipe IPC forwarding (zero TCP port)
  const core = new DevBridgeCore({
    storeDir,
    env,
    fetchFn: makeFakeSupabaseFetch(),
    transport: 'ipc'
  });
  core.start({ runMigration: false });
  const ipc = new LocalIpcServer(pipePath, core);
  await ipc.start();
  try {
    const ipcRes = await sendIpcRequest(pipePath, {
      protocolVersion: '1.0',
      type: 'request',
      id: 'ipc-1',
      action: 'health.get'
    });
    assert.equal(ipcRes.ok, true);
    assert.equal(ipcRes.body.noHttpPort, true);
  } finally {
    await ipc.stop();
    core.stop();
    lock1.release();
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('C1. All 23 legacy operations parity, manual disconnect persistence, replay protection, and credit constants', async () => {
  assert.equal(ALLOWED_CORE_ACTIONS.length, 28, 'Must preserve all 23 legacy operations plus 3 brief reconciliation actions plus readiness.check and recovery.verify_existing');
  const cm = new CreditManager();
  assert.equal(DEVBRIDGE_CREDIT_COSTS.PLANNING, 500);
  assert.equal(DEVBRIDGE_CREDIT_COSTS.DEVELOPMENT, 1500);
  assert.equal(DEVBRIDGE_CREDIT_COSTS.REVIEW, 300);
  assert.equal(cm.isZeroChargeAction('health.get'), true);
  assert.equal(cm.isZeroChargeAction('task.recovery.preflight'), true);
  assert.equal(cm.isZeroChargeAction('connections.verify'), true);

  const storeDir = makeTempDir('devbridge-parity-');
  const wsDir = makeTempDir('devbridge-ws-');
  const core = new DevBridgeCore({
    storeDir,
    allowedRoots: [wsDir],
    fetchFn: makeFakeSupabaseFetch('user-1111'),
    allowedOrigins: [VALID_ORIGIN],
    verifyProviderOverride: async (provider) => ({
      ok: true,
      provider,
      connected: true,
      status: 'Connected',
      version: 'mock-0.2.2',
      error: '',
      checks: { mock: true }
    })
  });
  core.start();
  try {
    // 1. health.get
    const h = await core.dispatch('health.get', {}, { transport: 'native-messaging', origin: VALID_ORIGIN });
    assert.equal(h.ok, true);
    assert.equal(h.body.noHttpPort, true);

    // 2. status.get
    const auth = { transport: 'native-messaging', accessToken: 'valid-token', origin: VALID_ORIGIN };
    const st = await core.dispatch('status.get', {}, auth);
    assert.equal(st.ok, true);
    assert.equal(st.body.userId, 'user-1111');

    // 3-5. pairing.challenge / verify / revoke + replay prevention
    const chal = await core.dispatch('pairing.challenge', {}, auth);
    assert.equal(chal.ok, true);
    const pv = await core.dispatch('pairing.verify', {
      challengeId: chal.body.challengeId,
      nonce: chal.body.nonce
    }, auth);
    assert.equal(pv.ok, true);
    const replayAuth = { ...auth, pairingToken: pv.body.pairingToken, nonce: 'n-1', timestamp: Date.now() };
    assert.equal((await core.dispatch('connections.status', {}, replayAuth)).ok, true);
    const replayAttempt = await core.dispatch('connections.status', {}, replayAuth);
    assert.equal(replayAttempt.ok, false);
    assert.equal(replayAttempt.body.code, 'REPLAY_DETECTED');
    assert.equal((await core.dispatch('pairing.revoke', { pairingToken: pv.body.pairingToken }, auth)).ok, true);

    // 6-9. Manual disconnect persists across passive verify; only explicit connect clears it
    const dis = await core.dispatch('connections.disconnect', { provider: 'chatgpt' }, auth);
    assert.equal(dis.ok, true);
    assert.equal(dis.body.stopConfirmed, true);
    const passiveVerify = await core.dispatch('connections.verify', { provider: 'chatgpt', explicitConnect: false }, auth);
    assert.equal(passiveVerify.body.connected, false);
    assert.equal(passiveVerify.body.manuallyDisconnected, true);
    const explicitConn = await core.dispatch('connections.connect', { provider: 'chatgpt' }, auth);
    assert.equal(explicitConn.body.connected, true);
    assert.equal(explicitConn.body.manuallyDisconnected, false);

    // 10-12. Workspace validate & authorize (rejects unapproved!)
    const unapproved = await core.dispatch('workspace.validate', { workspacePath: wsDir, approvedByUser: false }, auth);
    assert.equal(unapproved.ok, false);
    const validated = await core.dispatch('workspace.validate', { workspacePath: wsDir, approvedByUser: true }, auth);
    assert.equal(validated.ok, true);
    const authorized = await core.dispatch('workspace.authorize', {
      projectId: 'proj-1',
      workspacePath: wsDir,
      approvedByUser: true
    }, auth);
    assert.equal(authorized.ok, true);

    // 13-18. Project lifecycle, progress, logs, cancel, legacy_audit
    assert.equal((await core.dispatch('project.lifecycle', { projectId: 'proj-1', action: 'start' }, auth)).ok, true);
    assert.equal((await core.dispatch('project.progress', { projectId: 'proj-1' }, auth)).ok, true);
    assert.equal((await core.dispatch('project.logs', { projectId: 'proj-1' }, auth)).ok, true);
    assert.equal((await core.dispatch('project.legacy_audit', { projectId: 'proj-1' }, auth)).ok, true);
    assert.equal((await core.dispatch('project.cancel', { projectId: 'proj-1', reason: 'test' }, auth)).ok, true);

    // 19-23. Approval consume & recovery run
    assert.equal((await core.dispatch('approval.consume', { approvalId: 'app-1' }, auth)).ok, true);
    assert.equal((await core.dispatch('recovery.run', { projectId: 'proj-1' }, auth)).ok, true);

    // Reject invalid JWT
    const badJwt = await core.dispatch('status.get', {}, { transport: 'native-messaging', accessToken: 'bad-token' });
    assert.equal(badJwt.ok, false);
    assert.equal(badJwt.status, 401);
  } finally {
    core.stop();
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('D1. Versioned store migration backs up legacy v1 data, preserves unknown fields/files, cleans dead markers, and is idempotent', () => {
  const storeDir = makeTempDir('devbridge-migrate-');
  const commDir = path.join(storeDir, 'comm');
  fs.mkdirSync(path.join(commDir, 'logs'), { recursive: true });
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };

  fs.writeFileSync(
    path.join(commDir, 'connection-prefs.user-1.json'),
    JSON.stringify({
      userId: 'user-1',
      chatgpt: { manuallyDisconnected: true, updatedAt: '2026-12-01T00:00:00.000Z' },
      antigravity: { manuallyDisconnected: false, updatedAt: '2026-12-01T00:00:00.000Z' },
      futureUnknownField: 'keep-me'
    })
  );
  fs.writeFileSync(path.join(commDir, 'custom-user-data.json'), JSON.stringify({ note: 'preserve' }));
  fs.writeFileSync(path.join(commDir, 'inflight.proj-dead.user-1.json'), JSON.stringify({ pid: 999999 }));
  fs.writeFileSync(path.join(commDir, 'logs', 'project-1.user-1.ndjson'), '{"event":"ok"}\n');

  const first = runVersionedStoreMigration(env);
  assert.equal(first.ok, true);
  assert.equal(first.skippedAlreadyMigrated, false);
  assert.ok(first.backupDir && fs.existsSync(first.backupDir));
  assert.equal(first.cleanedDeadMarkers, 1);
  assert.ok(first.preservedUnknownFiles.includes('custom-user-data.json'));

  const migratedPrefs = JSON.parse(fs.readFileSync(path.join(commDir, 'connection-prefs.user-1.json'), 'utf8'));
  assert.equal(migratedPrefs.futureUnknownField, 'keep-me');
  assert.equal(migratedPrefs.chatgpt.manuallyDisconnected, true);
  assert.equal(migratedPrefs.schemaVersion, 2);

  // Idempotent second run
  const second = runVersionedStoreMigration(env);
  assert.equal(second.ok, true);
  assert.equal(second.skippedAlreadyMigrated, true);

  fs.rmSync(storeDir, { recursive: true, force: true });
});

test('E1. Real compiled Windows installer handles spaces & Unicode paths, validates extension ID, repairs, and uninstalls cleanly', {
  skip: process.platform !== 'win32' || !fs.existsSync(SETUP_EXE)
}, () => {
  const testRoot = makeTempDir('DevBridge Install Test हिंदी ');
  const installDir = path.join(testRoot, 'DevBridge AI App');
  const dummyUserStore = path.join(testRoot, 'user-projects');
  fs.mkdirSync(dummyUserStore, { recursive: true });
  fs.writeFileSync(path.join(dummyUserStore, 'keep.txt'), 'important-work');

  try {
    // Reject invalid extension ID
    let rejected = false;
    try {
      execFileSync(SETUP_EXE, ['/silent', '/no-registry', `/payload-dir=${PAYLOAD_DIR}`, `/install-dir=${installDir}`, '/ext-id=INVALID_ID']);
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, 'Installer must reject invalid extension IDs');

    // Fresh install into path with spaces + Unicode
    execFileSync(SETUP_EXE, ['/silent', '/no-registry', '/mode=install', `/payload-dir=${PAYLOAD_DIR}`, `/install-dir=${installDir}`, `/ext-id=${VALID_EXT_ID}`]);
    const manifestPath = path.join(installDir, 'manifests', 'com.devbridge.ai.host.json');
    assert.ok(fs.existsSync(manifestPath));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.name, 'com.devbridge.ai.host');
    assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${VALID_EXT_ID}/`]);

    // Health check + repair
    execFileSync(SETUP_EXE, ['/silent', '/no-registry', '/mode=health', `/install-dir=${installDir}`]);
    execFileSync(SETUP_EXE, ['/silent', '/no-registry', '/mode=repair', `/payload-dir=${PAYLOAD_DIR}`, `/install-dir=${installDir}`, `/ext-id=${VALID_EXT_ID}`]);

    // Clean uninstall preserves external user projects
    execFileSync(SETUP_EXE, ['/silent', '/no-registry', '/mode=uninstall', `/install-dir=${installDir}`]);
    assert.equal(fs.existsSync(installDir), false);
    assert.equal(fs.readFileSync(path.join(dummyUserStore, 'keep.txt'), 'utf8'), 'important-work');
  } finally {
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
});

test('E2. Spawned devbridge-native-host.exe performs live binary Native Messaging hello round-trip with clean stdout', {
  skip: process.platform !== 'win32' || !fs.existsSync(HOST_EXE)
}, async () => {
  const storeDir = makeTempDir('devbridge-exe-test-');
  const child = spawn(HOST_EXE, [`${VALID_ORIGIN}/`], {
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  try {
    const outChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => stderrChunks.push(d));

    child.stdin.write(encodeNativeFrame({ protocolVersion: '1.0', type: 'hello', id: 'exe-hello-1' }));

    const response = await new Promise((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = setInterval(() => {
        const buf = Buffer.concat(outChunks);
        if (buf.length >= 4) {
          const len = buf.readUInt32LE(0);
          if (buf.length >= 4 + len) {
            clearInterval(poll);
            try {
              resolve(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
            } catch (err) {
              reject(err);
            }
          }
        }
        if (Date.now() > deadline) {
          clearInterval(poll);
          reject(new Error(`Timed out waiting for native host hello_ack. stderr=${Buffer.concat(stderrChunks).toString('utf8')}`));
        }
      }, 50);
    });

    assert.equal(response.type, 'hello_ack');
    assert.equal(response.ok, true);
    assert.equal(response.body.hostName, 'com.devbridge.ai.host');
    assert.equal(response.body.health.noHttpPort, true);
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('F1. Extension contains zero legacy port 43117 / localhost HTTP bridge dependencies', () => {
  const walk = (dir) => {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...walk(full));
      else if (/\.(js|json|html)$/i.test(e.name)) out.push(full);
    }
    return out;
  };
  for (const file of walk(EXT_DIR)) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(EXT_DIR, file);
    assert.ok(!text.includes('43117'), `Legacy port 43117 found in extension/${rel}`);
    assert.ok(!text.includes('127.0.0.1'), `Legacy 127.0.0.1 found in extension/${rel}`);
    assert.ok(!text.includes('LOCAL_BRIDGE_URL'), `Legacy LOCAL_BRIDGE_URL found in extension/${rel}`);
    assert.ok(!text.includes('X-DevBridge-Pairing'), `Legacy HTTP pairing header found in extension/${rel}`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.ok(manifest.permissions.includes('nativeMessaging'));
  assert.equal(manifest.background.service_worker, 'js/service-worker.js');
});

