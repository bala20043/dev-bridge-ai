import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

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

// 2. Load extension Config + AuthService into isolated VM with real fetch + crypto
function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

const extState = {
  auth: { status: 'signed_out' },
  plan: 'free',
  tokens: { remaining: 0 }
};

const extSandbox = {
  window: null,
  fetch: globalThis.fetch,
  crypto: crypto.webcrypto,
  TextEncoder,
  URL,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  setTimeout,
  DevBridge: {
    State: {
      get: () => extState,
      update: async (fn) => {
        fn(extState);
      },
      resetDemoData: async () => {}
    }
  }
};
extSandbox.window = extSandbox;
vm.createContext(extSandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension', 'js', 'config.js'), 'utf8'), extSandbox);
vm.runInContext(
  fs.readFileSync(path.join(ROOT, 'extension', 'js', 'services', 'auth-service.js'), 'utf8'),
  extSandbox
);

const AuthService = extSandbox.DevBridge.AuthService;

// Test Google OAuth PKCE detection against live Supabase /auth/v1/settings (now enabled -> reaches chrome.identity check)
const googleRes = await AuthService.initiateGoogleOAuth();
assert.equal(googleRes.ok, false);
assert.equal(googleRes.code, 'CHROME_IDENTITY_UNAVAILABLE');

// Test validation & invalid login against live Supabase Auth
const shortPass = await AuthService.signUpWithEmail('test@example.com', '123');
assert.equal(shortPass.ok, false);
assert.equal(shortPass.code, 'VALIDATION_ERROR');

const badLogin = await AuthService.signInWithEmail('nonexistent-user@example.com', 'WrongPass123!');
assert.equal(badLogin.ok, false);

// Test session expiry + invalid refresh token fails closed and signs out
extState.auth = {
  status: 'signed_in',
  userId: '11111111-1111-4111-8111-111111111111',
  accessToken: 'expired.jwt.token',
  refreshToken: 'invalid-refresh-token',
  expiresAt: Date.now() - 10_000
};
const expiredRes = await AuthService.ensureValidSession();
assert.equal(expiredRes.ok, false);
assert.equal(expiredRes.code, 'SESSION_EXPIRED');
assert.equal(extState.auth.status, 'signed_out');

// 3. Load Admin AuthService into isolated VM and verify fail-closed + non-admin rejection
const adminSessionStore = createStorageMock();
const adminSandbox = {
  window: null,
  fetch: globalThis.fetch,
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

