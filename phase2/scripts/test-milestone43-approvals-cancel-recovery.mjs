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
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m43-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const validWorkspace = path.join(allowedRoot, 'proj-m43');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(validWorkspace, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

const dbProject = {
  id: 'proj-m43-1',
  project_key: 'PRJ-M43-1',
  owner_id: 'user-a-uuid',
  name: 'M43 Project',
  approved_workspace_ref: validWorkspace,
  status: 'RUNNING',
  version: 1,
  target_duration_minutes: 1,
  elapsed_seconds: 0,
  last_started_at: new Date(Date.now() - 90_000).toISOString(), // 90s >= 60s budget
  budget_exceeded_at: null
};
let approvalConsumed = false;
let staleLeasesRecovered = 2;

const backendFetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

  if (u.includes('/auth/v1/user')) {
    const auth = String((init.headers && init.headers.Authorization) || '');
    if (auth === 'Bearer jwt-user-a') {
      return new Response(JSON.stringify({ id: 'user-a-uuid', email: 'a@example.com' }), { status: 200 });
    }
    return new Response('{}', { status: 401 });
  }
  if (u.includes('/rest/v1/rpc/register_active_session')) {
    return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/release_active_session')) {
    return new Response(JSON.stringify(true), { status: 200 });
  }
  if (method === 'GET' && u.includes('/rest/v1/projects')) {
    return new Response(JSON.stringify([dbProject]), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
    Object.assign(dbProject, body);
    dbProject.version += 1;
    if (dbProject.status !== 'RUNNING') dbProject.last_started_at = null;
    return new Response(JSON.stringify([dbProject]), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/cancel_project_safe')) {
    dbProject.status = 'CANCELLED';
    return new Response(
      JSON.stringify({ ok: true, projectId: dbProject.id, status: 'CANCELLED', tasksCancelled: 2, approvalsCancelled: 1 }),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/rpc/consume_action_approval')) {
    if (
      approvalConsumed ||
      body.p_attempt_number !== 1 ||
      body.p_action_digest !== 'sha256:exact'
    ) {
      return new Response(JSON.stringify({ message: 'APPROVAL_NOT_FOUND_OR_REPLAYED_OR_MISMATCH' }), { status: 400 });
    }
    approvalConsumed = true;
    return new Response(
      JSON.stringify({ id: body.p_approval_id, status: 'APPROVED', consumed_at: new Date().toISOString() }),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/rpc/recover_stale_task_leases')) {
    const out = staleLeasesRecovered;
    staleLeasesRecovered = 0;
    return new Response(JSON.stringify(out), { status: 200 });
  }
  if (u.includes('/rest/v1/approval_requests')) {
    return new Response(
      JSON.stringify([
        {
          id: 'ap-1',
          project_id: 'proj-m43-1',
          task_id: 'task-1',
          attempt_number: 1,
          action_type: 'file_delete',
          action_digest: 'sha256:exact',
          operation_label: 'Delete dist',
          status: 'PENDING'
        }
      ]),
      { status: 200 }
    );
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
    if (String(url).startsWith(addr.url)) {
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

  await extSandbox.DevBridge.ConnectionService.testConnection('antigravity');
  await extSandbox.DevBridge.ConnectionService.authorizeWorkspace('proj-m43-1', validWorkspace, true);
  const chalP = await (await extFetch(`${addr.url}/v1/pairing/challenge`, { method: 'POST', headers: { Authorization: 'Bearer jwt-user-a' } })).json();
  const pairing = await (await extFetch(`${addr.url}/v1/pairing/verify`, { method: 'POST', headers: { Authorization: 'Bearer jwt-user-a', 'Content-Type': 'application/json' }, body: JSON.stringify({ challengeId: chalP.challengeId, nonce: chalP.nonce }) })).json();

  // 1. Budget auto-pause MUST kill actual running AI worker process
  let workerKilled = false;
  bridge.registerActiveProcess('user-a-uuid', 'proj-m43-1', {
    id: 'worker-budget-1',
    kill: (sig) => {
      if (sig === 'SIGTERM') workerKilled = true;
      return true;
    }
  });

  const tickRes = await extFetch(`${addr.url}/v1/project/lifecycle`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json',
      'X-DevBridge-Pairing': pairing.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    },
    body: JSON.stringify({ projectId: 'proj-m43-1', action: 'tick' })
  });
  const tickData = await tickRes.json();
  assert.equal(tickData.ok, true);
  assert.equal(tickData.budgetExceeded, true);
  assert.equal(tickData.terminatedProcesses, 1);
  assert.equal(workerKilled, true);

  // 2. Single-use approval consumption + replay block + digest mismatch block
  const badDigest = await extFetch(`${addr.url}/v1/approval/consume`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json',
      'X-DevBridge-Pairing': pairing.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    },
    body: JSON.stringify({
      approvalId: 'ap-1',
      projectId: 'proj-m43-1',
      taskId: 'task-1',
      attemptNumber: 1,
      actionType: 'file_delete',
      actionDigest: 'sha256:wrong',
      executionId: 'exec-1'
    })
  });
  assert.equal(badDigest.status, 403);

  const okConsume = await extFetch(`${addr.url}/v1/approval/consume`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json',
      'X-DevBridge-Pairing': pairing.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    },
    body: JSON.stringify({
      approvalId: 'ap-1',
      projectId: 'proj-m43-1',
      taskId: 'task-1',
      attemptNumber: 1,
      actionType: 'file_delete',
      actionDigest: 'sha256:exact',
      executionId: 'exec-1'
    })
  });
  assert.equal(okConsume.status, 200);

  const replayConsume = await extFetch(`${addr.url}/v1/approval/consume`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json',
      'X-DevBridge-Pairing': pairing.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    },
    body: JSON.stringify({
      approvalId: 'ap-1',
      projectId: 'proj-m43-1',
      taskId: 'task-1',
      attemptNumber: 1,
      actionType: 'file_delete',
      actionDigest: 'sha256:exact',
      executionId: 'exec-2'
    })
  });
  assert.equal(replayConsume.status, 403);

  // 3. Cancellation terminates active worker process + cancels project/tasks/approvals
  let cancelWorkerKilled = false;
  bridge.registerActiveProcess('user-a-uuid', 'proj-m43-1', {
    id: 'worker-cancel-1',
    kill: () => {
      cancelWorkerKilled = true;
      return true;
    }
  });
  const cancelRes = await extSandbox.DevBridge.ProjectService.cancelProject('proj-m43-1', 'User cancelled');
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.terminatedProcesses, 1);
  assert.equal(cancelWorkerKilled, true);

  // 4. Restart recovery recovers stale leases & cleans interrupted worker markers
  bridge.registerActiveProcess('user-a-uuid', 'proj-m43-1', { id: 'leftover-1', kill: () => true });
  const recRes = await extFetch(`${addr.url}/v1/recovery/run`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json',
      'X-DevBridge-Pairing': pairing.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    },
    body: JSON.stringify({ projectId: 'proj-m43-1' })
  });
  const recData = await recRes.json();
  assert.equal(recData.ok, true);
  assert.equal(recData.recoveredLeases, 2);
  assert.equal(recData.interruptedWorkersCleaned, 1);

  console.log(
    JSON.stringify({
      milestone43Tests: 'PASS',
      budgetKillsWorkerVerified: true,
      singleUseApprovalReplayBlocked: true,
      cancelCleansWorkersVerified: true,
      restartRecoveryVerified: true
    })
  );
} finally {
  await bridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

