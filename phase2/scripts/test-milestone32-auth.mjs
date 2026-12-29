import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createOfflineFetchGuard } from './lib/offline-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

// 1. Verify MV3 CSP, permissions, and absence of service_role or demo bypasses
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
assert.equal(manifest.permissions.includes('storage'), true);
assert.equal(manifest.permissions.includes('identity'), true);
assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
assert.match(
  manifest.content_security_policy.extension_pages,
  /connect-src 'self' https:\/\/szupymtumvpuujqzdvaa\.supabase\.co/
);

const checkedFiles = [
  'extension/js/config.js',
  'extension/js/services/auth-service.js',
  'extension/pages/login.js',
  'admin/js/admin-auth-service.js',
  'admin/js/admin-login.js',
  'admin/js/admin-app.js',
  'admin/login.html'
];
for (const rel of checkedFiles) {
  const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  assert.equal(/service_role/i.test(txt), false, `Forbidden service_role reference in ${rel}`);
  assert.equal(txt.includes('enterPreviewMode'), false, `Demo bypass enterPreviewMode left in ${rel}`);
  assert.equal(txt.includes('isDesignPreviewEnabled'), false, `Demo bypass isDesignPreviewEnabled left in ${rel}`);
}

// 2. Load extension Config + Storage + DemoData + State + Services into isolated VM
function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const extLocalStorage = createStorageMock();
const IS_LIVE_OPT_IN = process.env.DEVBRIDGE_LIVE_AUTH_TEST === '1';

const authMockUsers = new Map();
const authGuard = createOfflineFetchGuard({
  routeHandler: async (uStr, opts = {}) => {
    const u = new URL(uStr);
    const body = opts.body ? JSON.parse(String(opts.body)) : {};
    const jsonRes = (status, data) =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

    if (u.pathname.endsWith('/auth/v1/settings')) {
      return jsonRes(200, { external: { google: true, email: true }, disable_signup: false });
    }
    if (u.pathname.endsWith('/auth/v1/signup')) {
      return jsonRes(200, { user: { id: 'offline-user-new', email: body.email } });
    }
    if (u.pathname.endsWith('/auth/v1/recover')) {
      return jsonRes(200, {});
    }
    if (u.pathname.endsWith('/auth/v1/user') && String(opts.method || 'GET').toUpperCase() === 'PUT') {
      return jsonRes(200, { id: 'aaaa1111-1111-4111-8111-111111111111' });
    }
    if (u.pathname.endsWith('/auth/v1/token') && u.searchParams.get('grant_type') === 'refresh_token') {
      return jsonRes(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
    }
    if (u.pathname.endsWith('/auth/v1/logout')) {
      return new Response('', { status: 204 });
    }
    if (u.pathname.endsWith('/auth/v1/token') && u.searchParams.get('grant_type') === 'password') {
      if (body.email === 'nonexistent-user@example.com' || body.email === 'nonexistent-admin@example.com') {
        return jsonRes(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
      }
      const isA = body.email === 'usera@example.com';
      return jsonRes(200, {
        access_token: isA ? 'jwt-a' : 'jwt-b',
        refresh_token: isA ? 'ref-a' : 'ref-b',
        expires_in: 3600,
        user: {
          id: isA ? 'aaaa1111-1111-4111-8111-111111111111' : 'bbbb2222-2222-4222-8222-222222222222',
          email: body.email
        }
      });
    }
    if (u.pathname.endsWith('/rest/v1/profiles') || u.pathname.endsWith('/rest/v1/token_wallets')) {
      return jsonRes(200, []);
    }
    return undefined;
  }
});

const extSandbox = {
  window: null,
  fetch: IS_LIVE_OPT_IN ? globalThis.fetch : authGuard.fetch,
  crypto: crypto.webcrypto,
  TextEncoder,
  URL,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  setTimeout,
  clearTimeout,
  localStorage: extLocalStorage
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
  'extension/js/services/payment-service.js',
  'extension/js/services/token-service.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
}
await extSandbox.DevBridge.State.init();

const AuthService = extSandbox.DevBridge.AuthService;
const PaymentService = extSandbox.DevBridge.PaymentService;
const TokenService = extSandbox.DevBridge.TokenService;

// Test Google OAuth PKCE detection against isolated auth fixture (or opt-in live Supabase when DEVBRIDGE_LIVE_AUTH_TEST=1)
const googleRes = await AuthService.initiateGoogleOAuth();
assert.equal(googleRes.ok, false);
assert.equal(googleRes.code, 'CHROME_IDENTITY_UNAVAILABLE');

// Test validation & invalid login against isolated auth fixture (no hosted network calls in offline mode)
const shortPass = await AuthService.signUpWithEmail('test@example.com', '123');
assert.equal(shortPass.ok, false);
assert.equal(shortPass.code, 'VALIDATION_ERROR');

const badReset = await AuthService.sendPasswordReset('not-an-email');
assert.equal(badReset.ok, false);
assert.equal(badReset.code, 'VALIDATION_ERROR');

const shortUpdatePwd = await AuthService.updatePassword('123');
assert.equal(shortUpdatePwd.ok, false);
assert.equal(shortUpdatePwd.code, 'VALIDATION_ERROR');

const badLogin = await AuthService.signInWithEmail('nonexistent-user@example.com', 'WrongPass123!');
assert.equal(badLogin.ok, false);
if (!IS_LIVE_OPT_IN) {
  authGuard.assertZeroLiveCalls();
}

// Test two-account switching, demo-control lockout when signed_in, and logout cache wipe
const offlineGuardFetch = IS_LIVE_OPT_IN ? globalThis.fetch : authGuard.fetch;
extSandbox.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('/auth/v1/token?grant_type=password')) {
    const body = JSON.parse(opts.body);
    const isA = body.email === 'usera@example.com';
    return new Response(
      JSON.stringify({
        access_token: isA ? 'jwt-a' : 'jwt-b',
        refresh_token: isA ? 'ref-a' : 'ref-b',
        expires_in: 3600,
        user: { id: isA ? 'aaaa1111-1111-4111-8111-111111111111' : 'bbbb2222-2222-4222-8222-222222222222', email: body.email }
      }),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/profiles')) {
    const isA = u.includes('aaaa1111');
    return new Response(
      JSON.stringify([{ id: isA ? 'aaaa1111-1111-4111-8111-111111111111' : 'bbbb2222-2222-4222-8222-222222222222', email: isA ? 'usera@example.com' : 'userb@example.com', display_name: isA ? 'User A' : 'User B', role: 'owner' }]),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/subscriptions')) {
    return new Response(
      JSON.stringify([{ plan_tier: 'free', status: 'active', project_limit: 1, monthly_token_limit: 100000, active_sessions_limit: 1, free_projects_created: 0 }]),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/token_wallets')) {
    return new Response(
      JSON.stringify([{ balance: 100000, lifetime_granted: 100000, lifetime_consumed: 0 }]),
      { status: 200 }
    );
  }
  if (u.includes('/auth/v1/user') && opts.method === 'PUT') {
    return new Response(JSON.stringify({ id: 'aaaa1111-1111-4111-8111-111111111111' }), { status: 200 });
  }
  if (u.includes('/auth/v1/logout')) {
    return new Response('', { status: 204 });
  }
  return new Response('{}', { status: 404 });
};

await AuthService.signInWithEmail('usera@example.com', 'Password123!');
await extSandbox.DevBridge.State.update((d) => {
  d.projects.push({ id: 'prj_user_a', name: 'Secret User A Project' });
});
assert.equal(extSandbox.DevBridge.State.get().projects.length, 1);

// Demo controls must be locked out while signed_in
assert.equal((await PaymentService.previewStatus('approved')).code, 'DEMO_DISABLED_WHEN_SIGNED_IN');
assert.equal((await TokenService.previewLowTokens()).code, 'DEMO_DISABLED_WHEN_SIGNED_IN');
assert.equal((await extSandbox.DevBridge.State.loadSampleWorkspace()).code, 'DEMO_DISABLED_WHEN_SIGNED_IN');
assert.equal(extSandbox.DevBridge.State.get().plan, 'free');

// Password update succeeds with active session
assert.equal((await AuthService.updatePassword('NewStrongPass123!')).ok, true);

// Switch directly to User B -> User A's projects must be completely wiped
await AuthService.signInWithEmail('userb@example.com', 'Password123!');
assert.equal(extSandbox.DevBridge.State.get().auth.email, 'userb@example.com');
assert.equal(extSandbox.DevBridge.State.get().projects.length, 0, 'Cross-account leakage: User B must not see User A projects');

// Logout wipes all workspace & auth data
await extSandbox.DevBridge.State.update((d) => {
  d.projects.push({ id: 'prj_user_b', name: 'User B Project' });
});
await AuthService.signOut();
assert.equal(extSandbox.DevBridge.State.get().auth.status, 'signed_out');
assert.equal(extSandbox.DevBridge.State.get().projects.length, 0, 'Logout must wipe cached projects');

// Test session expiry + invalid refresh token fails closed and signs out
extSandbox.fetch = offlineGuardFetch;
await extSandbox.DevBridge.State.update((d) => {
  d.auth = {
    status: 'signed_in',
    userId: '11111111-1111-4111-8111-111111111111',
    accessToken: 'expired.jwt.token',
    refreshToken: 'invalid-refresh-token',
    expiresAt: Date.now() - 10_000
  };
});
const expiredRes = await AuthService.ensureValidSession();
assert.equal(expiredRes.ok, false);
assert.equal(expiredRes.code, 'SESSION_EXPIRED');
assert.equal(extSandbox.DevBridge.State.get().auth.status, 'signed_out');

// 3. Load Admin AuthService into isolated VM and verify fail-closed + non-admin rejection
const adminSessionStore = createStorageMock();
const adminSandbox = {
  window: null,
  fetch: offlineGuardFetch,
  sessionStorage: adminSessionStore,
  setTimeout
};
adminSandbox.window = adminSandbox;
vm.createContext(adminSandbox);
vm.runInContext(
  fs.readFileSync(path.join(ROOT, 'admin', 'js', 'admin-auth-service.js'), 'utf8'),
  adminSandbox
);

const AdminAuth = adminSandbox.DevBridgeAdmin.AuthService;
assert.equal((await AdminAuth.verifyActiveAdminSession()).ok, false);

const adminBadLogin = await AdminAuth.signIn('nonexistent-admin@example.com', 'WrongPass123!');
assert.equal(adminBadLogin.ok, false);

// Verify server-verified admin check rejects authenticated 'owner' role
let logoutCalled = false;
adminSandbox.fetch = async (url, opts) => {
  if (String(url).includes('/auth/v1/token?grant_type=password')) {
    return new Response(
      JSON.stringify({
        access_token: 'owner-jwt',
        refresh_token: 'owner-refresh',
        expires_in: 3600,
        user: { id: '22222222-2222-4222-8222-222222222222', email: 'owner@example.com' }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (String(url).includes('/rest/v1/profiles')) {
    return new Response(
      JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', email: 'owner@example.com', role: 'owner' }]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (String(url).includes('/auth/v1/logout')) {
    logoutCalled = true;
    return new Response('', { status: 204 });
  }
  return new Response('{}', { status: 404 });
};

const ownerIntoAdmin = await AdminAuth.signIn('owner@example.com', 'SomePassword123!');
assert.equal(ownerIntoAdmin.ok, false);
assert.equal(ownerIntoAdmin.code, 'FORBIDDEN_NOT_ADMIN');
assert.equal(logoutCalled, true, 'Non-admin token must be revoked immediately');
assert.equal(adminSessionStore.getItem('devbridge_admin_supabase_session_v1'), null);
if (!IS_LIVE_OPT_IN) {
  authGuard.assertZeroLiveCalls();
}

console.log(
  'MILESTONE_32_AUTH_VERIFIED:',
  JSON.stringify({
    mv3_csp_ok: true,
    publishable_key_only: true,
    google_oauth_blocker: googleRes.code,
    session_expiry_fail_closed: true,
    non_admin_rejected_and_revoked: true
  })
);

