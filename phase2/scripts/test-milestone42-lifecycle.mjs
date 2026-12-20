import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

execFileSync('npm', ['run', 'build'], { cwd: path.join(ROOT, 'phase2'), shell: true, stdio: 'pipe' });

const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m42-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const validWorkspace = path.join(allowedRoot, 'proj-life');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(validWorkspace, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

const dbProject = {
  id: 'proj-m42-1',
  project_key: 'PRJ-M42-1',
  owner_id: 'user-a-uuid',
  name: 'Lifecycle App',
  description: 'Test lifecycle',
  requirements: ['Budget'],
  approved_workspace_ref: validWorkspace,
  status: 'ACTIVE',
  version: 1,
  target_duration_minutes: 1,
  elapsed_seconds: 0,
  last_started_at: null,
  budget_exceeded_at: null,
  local_workspace_verified: true, // Even if somehow flagged, bridge must still require local disk auth!
  created_at: '2026-12-04T12:00:00Z',
  updated_at: '2026-12-04T12:00:00Z'
};
const dbEvents = [];

const backendFetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

  if (u.includes('/auth/v1/user')) {
    const auth = String((init.headers && init.headers.Authorization) || '');
    if (auth === 'Bearer jwt-user-a') {
      return new Response(JSON.stringify({ id: 'user-a-uuid', email: 'a@example.com' }), { status: 200 });
    }
    if (auth === 'Bearer jwt-user-b') {
      return new Response(JSON.stringify({ id: 'user-b-uuid', email: 'b@example.com' }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'invalid_jwt' }), { status: 401 });
  }
  if (u.includes('/rest/v1/rpc/register_active_session')) {
    return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/release_active_session')) {
    return new Response(JSON.stringify(true), { status: 200 });
  }
  if (method === 'GET' && u.includes('/rest/v1/projects')) {
    if (u.includes('owner_id=eq.user-a-uuid')) {
      return new Response(JSON.stringify([dbProject]), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
    if (!u.includes('owner_id=eq.user-a-uuid')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    const prevStatus = dbProject.status;
    const prevStarted = dbProject.last_started_at;
    let delta = 0;
    if (prevStatus === 'RUNNING' && prevStarted) {
      delta = Math.max(0, Math.floor((Date.now() - Date.parse(prevStarted)) / 1000));
    }
    Object.assign(dbProject, body);
    if (delta > 0) {
      dbProject.elapsed_seconds = Math.max(dbProject.elapsed_seconds || 0, Number(body.elapsed_seconds || 0)) + delta;
    }
    dbProject.version += 1;
    if (dbProject.status === 'RUNNING') {
      dbProject.last_started_at = new Date().toISOString();
    } else {
      dbProject.last_started_at = null;
    }
    return new Response(JSON.stringify([dbProject]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/communication_events')) {
    dbEvents.push({ id: `ev-${dbEvents.length + 1}`, ...body, created_at: new Date().toISOString() });
    return new Response(JSON.stringify([dbEvents[dbEvents.length - 1]]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/communication_events')) {
    return new Response(JSON.stringify(dbEvents), { status: 200 });
  }
  if (u.includes('/rest/v1/tasks') || u.includes('/rest/v1/reports')) {
    return new Response(JSON.stringify([]), { status: 200 });
  }
  return new Response(JSON.stringify([]), { status: 200 });
};

const bridge = new CoreTestFixture({
  port: 0,
  fetchFn: backendFetch,
  workspaceGuard: { allowedRoots: [allowedRoot] },
  env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
  verifyProviderOverride: async (provider) => ({
    ok: true,
    provider,
    connected: true,
    status: 'Connected',
    error: '',
    accountLabel: `offline-${provider}`
  })
});
const addr = await bridge.start();

try {
  function createStorageMock() {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k)
    };
  }

  const extFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(addr.url)) {
      return globalThis.fetch(url, {
        ...init,
        headers: { ...(init.headers || {}), Origin: EXT_ORIGIN }
      });
    }
    return backendFetch(url, init);
  };

  const extSandbox = {
    window: null,
    fetch: extFetch,
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
    setTimeout,
    clearTimeout,
    localStorage: createStorageMock()
  };
  extSandbox.window = extSandbox;
  vm.createContext(extSandbox);
  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/validation.js',
    'extension/js/state.js',
    'extension/js/services/native-messaging-service.js',
    'extension/js/services/backend-service.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js',
    'extension/js/services/project-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
  }
  await extSandbox.DevBridge.State.init();
  extSandbox.DevBridge.NativeMessagingService.setTransportForTests((env) =>
    bridge.sendNative({ ...env, auth: { ...(env.auth || {}), origin: EXT_ORIGIN } })
  );
  extSandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.user = { id: 'user-a-uuid', email: 'a@example.com', role: 'owner' };
  });
  extSandbox.DevBridge.AuthService.ensureValidSession = async () => ({
    ok: true,
    accessToken: 'jwt-user-a',
    userId: 'user-a-uuid',
    email: 'a@example.com'
  });

  // Pair bridge
  const connRes = await extSandbox.DevBridge.ConnectionService.testConnection('antigravity');
  assert.equal(connRes.ok, true);
  await extSandbox.DevBridge.ProjectService.syncFromSupabase();

  // 1. Attempting to start BEFORE authorizing local workspace folder MUST fail (even with local_workspace_verified=true)
  const unauthStart = await extSandbox.DevBridge.ProjectService.startProject('proj-m42-1');
  assert.equal(unauthStart.ok, false);
  assert.equal(unauthStart.code, 'WORKSPACE_NOT_AUTHORIZED');

  // 2. Explicitly authorize local workspace folder, then Start -> RUNNING
  const wsAuth = await extSandbox.DevBridge.ConnectionService.authorizeWorkspace(
    'proj-m42-1',
    validWorkspace,
    true
  );
  assert.equal(wsAuth.ok, true);

  const startRes = await extSandbox.DevBridge.ProjectService.startProject('proj-m42-1');
  assert.equal(startRes.ok, true);
  assert.equal(extSandbox.DevBridge.State.get().projects[0].status, 'In Progress');

  // 3. Pause -> PAUSED
  const pauseRes = await extSandbox.DevBridge.ProjectService.pauseProject('proj-m42-1');
  assert.equal(pauseRes.ok, true);
  assert.equal(extSandbox.DevBridge.State.get().projects[0].status, 'Paused');

  // 4. Simulate restart-safe timer exceeding 1-minute budget -> Resume triggers automatic budget pause
  dbProject.status = 'RUNNING';
  dbProject.last_started_at = new Date(Date.now() - 90_000).toISOString();

  const resumeRes = await extSandbox.DevBridge.ProjectService.resumeProject('proj-m42-1');
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.budgetExceeded, true);
  assert.equal(extSandbox.DevBridge.State.get().projects[0].status, 'Paused');
  assert.ok(extSandbox.DevBridge.State.get().projects[0].elapsedMinutes >= 1);

  // 5. Verify persistent NDJSON logs via /v1/project/logs & User B account isolation
  const chal = await (await globalThis.fetch(`${addr.url}/v1/pairing/challenge`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer jwt-user-a' } })).json();
  const pairing = await (await globalThis.fetch(`${addr.url}/v1/pairing/verify`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer jwt-user-a', 'Content-Type': 'application/json' }, body: JSON.stringify({ challengeId: chal.challengeId, nonce: chal.nonce }) })).json();
  const logsRes = await globalThis.fetch(`${addr.url}/v1/project/logs?projectId=proj-m42-1`, {
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'X-DevBridge-Pairing': pairing.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    }
  });
  const logsData = await logsRes.json();
  assert.equal(logsData.ok, true);
  assert.ok(logsData.logs.some((l) => l.eventType === 'BUDGET_AUTO_PAUSE'));

  const userBLogsRes = await globalThis.fetch(`${addr.url}/v1/project/logs?projectId=proj-m42-1`, {
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-b',
      'X-DevBridge-Pairing': pairing.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    }
  });
  assert.equal(userBLogsRes.status, 403);

  console.log(
    JSON.stringify({
      milestone42LifecycleTests: 'PASS',
      unforgeableWorkspaceAuthVerified: true,
      startPauseResumeVerified: true,
      budgetAutoPauseVerified: true,
      persistentNdjsonLogsVerified: true
    })
  );
} finally {
  await bridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

