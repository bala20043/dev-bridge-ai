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

const { LocalBridgeServer } = await import('../dist/src/bridge/local-bridge.js');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-conn-live-'));
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(storeDir, { recursive: true });

const backendFetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('/auth/v1/user')) {
    return new Response(JSON.stringify({ id: 'user-conn-a', email: 'a@example.com' }), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/register_active_session')) {
    return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/release_active_session')) {
    return new Response(JSON.stringify(true), { status: 200 });
  }
  return new Response('{}', { status: 200 });
};

const bridge = new LocalBridgeServer({
  port: 0,
  fetchFn: backendFetch,
  env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
});
const addr = await bridge.start();

// Second bridge simulating paired bridge when Codex is NOT authenticated
const unauthBridge = new LocalBridgeServer({
  port: 0,
  fetchFn: backendFetch,
  env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
  verifyProviderOverride: async (provider) => ({
    ok: false,
    provider,
    connected: false,
    status: 'Auth Required',
    version: 'codex-cli 0.173.0 · MCP v0.2.2',
    error: 'Codex CLI is not authenticated. Run: codex login',
    checks: { bridgeHealthy: true, codexInstalled: true, codexAuthenticated: false, mcpInstalled: true }
  })
});
const unauthAddr = await unauthBridge.start();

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
    if (String(url).startsWith('http://127.0.0.1:')) {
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
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
  }
  await extSandbox.DevBridge.State.init();
  extSandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.user = { id: 'user-conn-a', email: 'a@example.com', role: 'owner' };
  });
  extSandbox.DevBridge.AuthService.ensureValidSession = async () => ({
    ok: true,
    accessToken: 'jwt-conn-a',
    userId: 'user-conn-a',
    email: 'a@example.com'
  });

  // 1. Real host verification for ChatGPT (codex.exe + login status + devbridge_chatgpt MCP)
  extSandbox.DevBridge.Config.LOCAL_BRIDGE_URL = addr.url;
  const chatRes = await extSandbox.DevBridge.ConnectionService.testConnection('chatgpt');
  assert.equal(chatRes.ok, true, `ChatGPT verify failed: ${JSON.stringify(chatRes)}`);
  assert.equal(chatRes.checks.codexInstalled, true);
  assert.equal(chatRes.checks.codexAuthenticated, true);
  assert.equal(chatRes.checks.mcpInstalled, true);
  assert.equal(extSandbox.DevBridge.State.get().connections.chatgpt.status, 'Connected');

  // 2. Real host verification for Antigravity (MCP v0.2.2 stdio ping + Antigravity IDE dir)
  const agRes = await extSandbox.DevBridge.ConnectionService.testConnection('antigravity');
  assert.equal(agRes.ok, true, `Antigravity verify failed: ${JSON.stringify(agRes)}`);
  assert.equal(agRes.checks.mcpInstalled, true);
  assert.equal(agRes.checks.mcpReachable, true);
  assert.equal(agRes.checks.ideDetected, true);
  assert.equal(extSandbox.DevBridge.State.get().connections.antigravity.status, 'Connected');

  // 3. Disconnect & Reconnect
  await extSandbox.DevBridge.ConnectionService.disconnect('chatgpt');
  assert.equal(extSandbox.DevBridge.State.get().connections.chatgpt.status, 'Disconnected');
  const reconnRes = await extSandbox.DevBridge.ConnectionService.reconnect('chatgpt');
  assert.equal(reconnRes.ok, true);
  assert.equal(extSandbox.DevBridge.State.get().connections.chatgpt.status, 'Connected');

  // 4. Bridge pairing alone NEVER reports Connected if provider check fails
  extSandbox.DevBridge.Config.LOCAL_BRIDGE_URL = unauthAddr.url;
  const unauthRes = await extSandbox.DevBridge.ConnectionService.reconnect('chatgpt');
  assert.equal(unauthRes.ok, false);
  assert.equal(unauthRes.pairedLocalBridge, true);
  assert.equal(unauthRes.connected, false);
  assert.equal(extSandbox.DevBridge.State.get().connections.chatgpt.status, 'Auth Required');

  console.log(
    JSON.stringify({
      connectionsLiveTests: 'PASS',
      chatgptVerified: chatRes.version,
      antigravityVerified: agRes.version,
      pairingAloneBlocked: true
    })
  );
} finally {
  await bridge.stop();
  await unauthBridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

