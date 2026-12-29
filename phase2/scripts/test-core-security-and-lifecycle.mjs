import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { DevBridgeCore } = await import('../dist/src/core/devbridge-core.js');
const { validateAndAuthorizeWorkspacePath } = await import('../dist/src/bridge/workspace-guard.js');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-core-sec-'));
  const allowedRoot = path.join(root, 'workspaces');
  const validWs = path.join(allowedRoot, 'proj-alpha');
  const outsideDir = path.join(root, 'outside');
  const storeDir = path.join(root, 'store');
  fs.mkdirSync(validWs, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  let symlinkPath = null;
  try {
    const link = path.join(allowedRoot, 'link-outside');
    fs.symlinkSync(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    symlinkPath = link;
  } catch {
    symlinkPath = null;
  }
  return { root, allowedRoot, validWs, outsideDir, storeDir, symlinkPath };
}

test('Security: DevBridgeCore rejects service_role and sb_secret keys', () => {
  assert.throws(
    () => new DevBridgeCore({ publishableKey: 'sb_secret_forbidden' }),
    { code: 'FORBIDDEN_KEY_TYPE' }
  );
  assert.throws(
    () => new DevBridgeCore({ publishableKey: 'eyJ_service_role_key' }),
    { code: 'FORBIDDEN_KEY_TYPE' }
  );
});

test('Security: Workspace guard blocks traversal, outside-root paths, and symlinks/junctions', () => {
  const env = makeTempEnv();
  try {
    const guard = { allowedRoots: [env.allowedRoot] };
    assert.ok(validateAndAuthorizeWorkspacePath(env.validWs, guard));
    assert.throws(() => validateAndAuthorizeWorkspacePath(env.outsideDir, guard));
    assert.throws(() => validateAndAuthorizeWorkspacePath(path.join(env.allowedRoot, '..', 'outside'), guard));
    if (env.symlinkPath) {
      assert.throws(() => validateAndAuthorizeWorkspacePath(env.symlinkPath, guard));
    }
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('Isolation: Account A and Account B workspaces & manual disconnect prefs are strictly isolated', async () => {
  const env = makeTempEnv();
  const wsB = path.join(env.allowedRoot, 'proj-beta');
  fs.mkdirSync(wsB, { recursive: true });
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) {
      const auth = String(init.headers?.Authorization || '');
      if (auth === 'Bearer jwt-a') return new Response(JSON.stringify({ id: 'uid-a', email: 'a@x.com' }), { status: 200 });
      if (auth === 'Bearer jwt-b') return new Response(JSON.stringify({ id: 'uid-b', email: 'b@x.com' }), { status: 200 });
      return new Response(JSON.stringify({ message: 'bad' }), { status: 401 });
    }
    if (u.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const core = new DevBridgeCore({
    storeDir: env.storeDir,
    allowedRoots: [env.allowedRoot],
    fetchFn,
    allowedOrigins: [EXT_ORIGIN],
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
    const authA = { transport: 'native-messaging', accessToken: 'jwt-a', origin: EXT_ORIGIN };
    const authB = { transport: 'native-messaging', accessToken: 'jwt-b', origin: EXT_ORIGIN };

    await core.dispatch('workspace.authorize', { projectId: 'p1', workspacePath: env.validWs, approvedByUser: true }, authA);
    const stB = await core.dispatch('status.get', {}, authB);
    assert.equal(stB.body.authorizedWorkspacesCount, 0);

    // User A manually disconnects chatgpt; User B remains connected!
    await core.dispatch('connections.disconnect', { provider: 'chatgpt' }, authA);
    const verA = await core.dispatch('connections.verify', { provider: 'chatgpt' }, authA);
    const verB = await core.dispatch('connections.verify', { provider: 'chatgpt' }, authB);
    assert.equal(verA.body.manuallyDisconnected, true);
    assert.equal(verA.body.connected, false);
    assert.equal(verB.body.connected, true);

    // Pairing session belonging to A cannot be used by B
    const chal = await core.dispatch('pairing.challenge', {}, authA);
    const pv = await core.dispatch('pairing.verify', { challengeId: chal.body.challengeId, nonce: chal.body.nonce }, authA);
    const crossAcct = await core.dispatch('status.get', {}, {
      ...authB,
      pairingToken: pv.body.pairingToken,
      nonce: 'n-cross',
      timestamp: Date.now()
    });
    assert.equal(crossAcct.ok, false);
    assert.equal(crossAcct.body.code, 'ACCOUNT_MISMATCH');
  } finally {
    core.stop();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

test('Disconnect Safety: returns 503 stopConfirmed=false when cloud pause cannot be confirmed', async () => {
  const env = makeTempEnv();
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'uid-a', email: 'a@x.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && (init.method || 'GET').toUpperCase() === 'GET') {
      return new Response(JSON.stringify([{ id: 'p-run', owner_id: 'uid-a', status: 'RUNNING' }]), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && (init.method || '').toUpperCase() === 'PATCH') {
      return new Response(JSON.stringify({ message: 'cloud outage' }), { status: 503 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  const core = new DevBridgeCore({
    storeDir: env.storeDir,
    fetchFn,
    allowedOrigins: [EXT_ORIGIN],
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
    const res = await core.dispatch(
      'connections.disconnect',
      { provider: 'antigravity' },
      { transport: 'native-messaging', accessToken: 'jwt-a', origin: EXT_ORIGIN }
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'DISCONNECT_STOP_UNCONFIRMED');
    assert.equal(res.body.stopConfirmed, false);
    assert.equal(res.body.cloudPausePending, true);
    assert.equal(res.body.manuallyDisconnected, true);
  } finally {
    core.stop();
    fs.rmSync(env.root, { recursive: true, force: true });
  }
});

