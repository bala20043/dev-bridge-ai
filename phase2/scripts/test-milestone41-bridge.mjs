import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

execFileSync('npm', ['run', 'build'], { cwd: path.join(ROOT, 'phase2'), shell: true, stdio: 'pipe' });

const { LocalBridgeServer } = await import('../dist/src/bridge/local-bridge.js');
const { validateAndAuthorizeWorkspacePath } = await import('../dist/src/bridge/workspace-guard.js');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m41-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const validWorkspace = path.join(allowedRoot, 'proj-alpha');
const outsideDir = path.join(tempRoot, 'outside');
const symlinkPath = path.join(allowedRoot, 'link-outside');
const storeDir = path.join(tempRoot, 'store');

fs.mkdirSync(validWorkspace, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

let symlinkCreated = false;
try {
  fs.symlinkSync(outsideDir, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkCreated = true;
} catch {
  symlinkCreated = false;
}

// 1. Key check
assert.throws(
  () => new LocalBridgeServer({ publishableKey: 'sb_secret_bad' }),
  { code: 'FORBIDDEN_KEY_TYPE' }
);

// 2. Start real loopback bridge on 127.0.0.1:0
const jwtAuthFetch = async (url, init = {}) => {
  const u = String(url);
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
  if (u.includes('/rest/v1/projects')) {
    return new Response('[]', { status: 200 });
  }
  return new Response('{}', { status: 404 });
};

const bridge = new LocalBridgeServer({
  port: 0,
  fetchFn: jwtAuthFetch,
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
assert.equal(addr.host, '127.0.0.1');

try {
  // 3. Malicious Host header (DNS rebinding protection via raw http.request)
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        path: '/v1/health',
        method: 'GET',
        headers: { Host: 'evil.example.com:80', Origin: EXT_ORIGIN }
      },
      (res) => resolve(res.statusCode)
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(badHostStatus, 403);

  // 4. Malicious Origin / missing Origin
  const badOriginRes = await fetch(`${addr.url}/v1/health`, {
    headers: { Origin: 'https://evil.example.com' }
  });
  assert.equal(badOriginRes.status, 403);

  const noOriginRes = await fetch(`${addr.url}/v1/health`);
  assert.equal(noOriginRes.status, 403);

  // 5. Invalid JWT rejected
  const badJwtRes = await fetch(`${addr.url}/v1/pairing/challenge`, {
    method: 'POST',
    headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer forged-jwt' }
  });
  assert.equal(badJwtRes.status, 401);

  // 6. Single-use pairing challenge & replay protection
  const chalRes = await fetch(`${addr.url}/v1/pairing/challenge`, {
    method: 'POST',
    headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer jwt-user-a' }
  });
  const chal = await chalRes.json();
  assert.equal(chal.ok, true);

  const verifyRes = await fetch(`${addr.url}/v1/pairing/verify`, {
    method: 'POST',
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ challengeId: chal.challengeId, nonce: chal.nonce })
  });
  const paired = await verifyRes.json();
  assert.equal(paired.ok, true);
  assert.ok(paired.pairingToken);

  // Replaying same single-use challenge must fail
  const replayChalRes = await fetch(`${addr.url}/v1/pairing/verify`, {
    method: 'POST',
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ challengeId: chal.challengeId, nonce: chal.nonce })
  });
  assert.equal(replayChalRes.status, 401);

  // Paired status succeeds once, fails on nonce replay, fails on stale timestamp
  const nonce1 = crypto.randomUUID();
  const ts1 = String(Date.now());
  const okStatus = await fetch(`${addr.url}/v1/status`, {
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'X-DevBridge-Pairing': paired.pairingToken,
      'X-DevBridge-Nonce': nonce1,
      'X-DevBridge-Timestamp': ts1
    }
  });
  assert.equal(okStatus.status, 200);

  const replayNonceRes = await fetch(`${addr.url}/v1/status`, {
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'X-DevBridge-Pairing': paired.pairingToken,
      'X-DevBridge-Nonce': nonce1,
      'X-DevBridge-Timestamp': ts1
    }
  });
  assert.equal(replayNonceRes.status, 401);
  assert.equal((await replayNonceRes.json()).code, 'REPLAY_DETECTED');

  const staleRes = await fetch(`${addr.url}/v1/status`, {
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'X-DevBridge-Pairing': paired.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now() - 120_000)
    }
  });
  assert.equal(staleRes.status, 401);
  assert.equal((await staleRes.json()).code, 'STALE_TIMESTAMP');

  // 7. Account switching / cross-user pairing token rejection
  const crossUserRes = await fetch(`${addr.url}/v1/status`, {
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-b',
      'X-DevBridge-Pairing': paired.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    }
  });
  assert.equal(crossUserRes.status, 403);
  assert.equal((await crossUserRes.json()).code, 'ACCOUNT_MISMATCH');

  // 8. Workspace guard checks: explicit approval, outside root, symlink/junction, sensitive path
  assert.throws(() => validateAndAuthorizeWorkspacePath('relative/path'), { code: 'RELATIVE_PATH_FORBIDDEN' });
  const sensitivePath = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc';
  assert.throws(() => validateAndAuthorizeWorkspacePath(sensitivePath), { code: 'SENSITIVE_PATH_FORBIDDEN' });
  assert.throws(
    () => validateAndAuthorizeWorkspacePath(outsideDir, { allowedRoots: [allowedRoot] }),
    { code: 'OUTSIDE_ALLOWED_ROOT' }
  );
  if (symlinkCreated) {
    assert.throws(
      () => validateAndAuthorizeWorkspacePath(symlinkPath, { allowedRoots: [allowedRoot] }),
      { code: 'SYMLINK_OR_JUNCTION_FORBIDDEN' }
    );
  }

  const noApprovalRes = await fetch(`${addr.url}/v1/workspace/authorize`, {
    method: 'POST',
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'Content-Type': 'application/json',
      'X-DevBridge-Pairing': paired.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    },
    body: JSON.stringify({ projectId: 'proj-1', workspacePath: validWorkspace, approvedByUser: false })
  });
  assert.equal(noApprovalRes.status, 400);

  // 9. Live extension ConnectionService pairing, workspace authorization, and revocation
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
    if (u.includes('/rest/v1/rpc/register_active_session')) {
      return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/release_active_session')) {
      return new Response(JSON.stringify(true), { status: 200 });
    }
    // Forward local bridge requests with real extension Origin header
    return globalThis.fetch(url, {
      ...init,
      headers: { ...(init.headers || {}), Origin: EXT_ORIGIN }
    });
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
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
  }
  await extSandbox.DevBridge.State.init();
  extSandbox.DevBridge.Config.LOCAL_BRIDGE_URL = addr.url;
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

  const connRes = await extSandbox.DevBridge.ConnectionService.testConnection('antigravity');
  assert.equal(connRes.ok, true);
  assert.equal(connRes.pairedLocalBridge, true);
  assert.equal(
    extSandbox.DevBridge.State.get().connections.antigravity.status,
    'Connected'
  );

  const authWsRes = await extSandbox.DevBridge.ConnectionService.authorizeWorkspace(
    'proj-1',
    validWorkspace,
    true
  );
  assert.equal(authWsRes.ok, true);
  assert.equal(authWsRes.authorizedPath, fs.realpathSync(validWorkspace));

  const savedToken = extSandbox.DevBridge.ConnectionService.getActivePairing().pairingToken;
  await extSandbox.DevBridge.ConnectionService.disconnect('antigravity');
  assert.equal(extSandbox.DevBridge.ConnectionService.getActivePairing(), null);

  // Revoked token cannot be reused
  const afterRevokeRes = await fetch(`${addr.url}/v1/status`, {
    headers: {
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-user-a',
      'X-DevBridge-Pairing': savedToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now())
    }
  });
  assert.equal(afterRevokeRes.status, 401);
  assert.equal((await afterRevokeRes.json()).code, 'PAIRING_INVALID_OR_REVOKED');

  console.log(
    JSON.stringify({
      milestone41BridgeTests: 'PASS',
      loopbackHostOriginVerified: true,
      singleUseChallengeReplayBlocked: true,
      accountSwitchIsolated: true,
      symlinkChecked: symlinkCreated,
      revocationVerified: true
    })
  );
} finally {
  await bridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

