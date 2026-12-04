import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

// 1. JS syntax check across all extension/ and admin/ .js files
function collectJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJs(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const jsFiles = [
  ...collectJs(path.join(ROOT, 'extension')),
  ...collectJs(path.join(ROOT, 'admin'))
];
for (const file of jsFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
}

function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

// 2. Test extension PaymentService + TokenService against mocked Supabase REST/RPC
const fetchLog = [];
let mockFailReview = false;
const mockFetch = async (url, opts = {}) => {
  const u = String(url);
  const method = (opts.method || 'GET').toUpperCase();
  const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;
  fetchLog.push({ url: u, method, body });

  if (u.includes('/storage/v1/object/upi-proofs/')) {
    if (opts.headers && opts.headers['x-fail-upload'] === '1') {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403 });
    }
    return new Response(JSON.stringify({ Key: u.split('/upi-proofs/')[1] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  if (u.includes('/rest/v1/rpc/submit_upi_payment')) {
    return new Response(
      JSON.stringify({
        id: 'pay-33-1',
        utr_reference: body.p_utr_reference,
        amount_inr: body.p_amount_inr,
        tokens_requested: 1000000,
        payment_date: body.p_payment_date,
        proof_storage_path: body.p_proof_storage_path,
        status: 'pending',
        created_at: '2026-12-04T12:00:00Z'
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (u.includes('/rest/v1/upi_payments?user_id=eq.')) {
    return new Response(
      JSON.stringify([
        {
          id: 'pay-33-1',
          utr_reference: 'UTR99887766',
          amount_inr: 199,
          tokens_requested: 1000000,
          payment_date: '2026-12-04',
          status: 'approved',
          admin_note: 'Verified',
          created_at: '2026-12-04T12:00:00Z'
        }
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (u.includes('/rest/v1/token_wallets')) {
    return new Response(
      JSON.stringify([{ user_id: 'user-33', balance: 1097500, lifetime_granted: 1100000, lifetime_consumed: 2500 }]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (u.includes('/rest/v1/subscriptions')) {
    return new Response(
      JSON.stringify([{ user_id: 'user-33', plan_tier: 'premium', project_limit: 10, active_sessions_limit: 3, monthly_token_limit: 1000000, period_end: '2027-01-04T00:00:00Z' }]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (u.includes('/rest/v1/token_ledger')) {
    return new Response(
      JSON.stringify([
        {
          id: 'led-1',
          user_id: 'user-33',
          delta_tokens: -2500,
          balance_after: 1097500,
          source: 'codex_exec',
          provider_name: 'codex_subscription',
          input_tokens: 12000,
          cached_input_tokens: 3000,
          output_tokens: 1500,
          created_at: '2026-12-04T12:05:00Z'
        }
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (u.includes('/rest/v1/profiles')) {
    return new Response(
      JSON.stringify([{ id: 'user-33', email: 'owner@example.com', full_name: 'Owner User', role: 'owner', status: 'active' }]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (u.includes('/rest/v1/upi_payments?select=')) {
    return new Response(
      JSON.stringify([
        { id: 'pay-33-1', user_id: 'user-33', utr_reference: 'UTR99887766', amount_inr: 199, tokens_requested: 1000000, status: 'pending', created_at: '2026-12-04T12:00:00Z' }
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  if (u.includes('/rest/v1/projects') || u.includes('/rest/v1/tasks')) {
    return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (u.includes('/rest/v1/rpc/review_upi_payment')) {
    if (mockFailReview) {
      return new Response(JSON.stringify({ message: 'SELF_APPROVAL_FORBIDDEN' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(
      JSON.stringify({ id: body.p_payment_id, status: body.p_decision, admin_note: body.p_admin_note }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const extSandbox = {
  window: null,
  fetch: mockFetch,
  crypto: crypto.webcrypto,
  TextEncoder,
  URL,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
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
  'extension/js/services/payment-service.js',
  'extension/js/services/token-service.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
}
await extSandbox.DevBridge.State.init();

const extState = extSandbox.DevBridge.State;
extState.update((draft) => {
  draft.auth.status = 'signed_in';
  draft.auth.user = { id: 'user-33', email: 'owner@example.com', name: 'Owner User', role: 'owner' };
});
extSandbox.DevBridge.AuthService.ensureValidSession = async () => ({
  ok: true,
  accessToken: 'tok-owner',
  userId: 'user-33',
  user: { id: 'user-33', email: 'owner@example.com', role: 'owner' }
});

const PaymentService = extSandbox.DevBridge.PaymentService;
const TokenService = extSandbox.DevBridge.TokenService;

const paySubmit = await PaymentService.submitPaymentProof(
  {
    utr: 'UTR99887766',
    amount: 199,
    paymentDate: '2026-12-04'
  },
  {
    name: 'receipt.png',
    type: 'image/png',
    arrayBuffer: async () => new ArrayBuffer(8)
  }
);
assert.equal(paySubmit.ok, true);
assert.equal(paySubmit.payment.status, 'pending');
assert.equal(paySubmit.payment.utr_reference || paySubmit.payment.utr, 'UTR99887766');
const uploadCall = fetchLog.find((c) => c.url.includes('/storage/v1/object/upi-proofs/user-33/'));
assert.ok(uploadCall, 'Expected proof upload to user-scoped upi-proofs storage path');
const rpcCall = fetchLog.find((c) => c.url.includes('/rest/v1/rpc/submit_upi_payment'));
assert.match(rpcCall.body.p_proof_storage_path, /^user-33\/\d+_receipt\.png$/);

// Preview helper must remain a no-op while signed in
PaymentService.previewStatus('approved');
assert.notEqual(extState.get().payment.status, 'approved');

const payRefresh = await PaymentService.refreshPaymentStatus();
assert.equal(payRefresh.ok, true);
assert.equal(extState.get().payment.status, 'approved');

const walletSync = await TokenService.syncWalletAndLedger();
assert.equal(walletSync.ok, true);
const summary = TokenService.getSummary();
assert.equal(summary.remaining, 1097500);
assert.equal(summary.used, 2500);
assert.equal(summary.allocated, 1000000);
assert.equal(summary.providerTokens.input, 12000);
assert.equal(summary.providerTokens.cached, 3000);
assert.equal(summary.providerTokens.output, 1500);

// 3. Test Admin DataService.loadFromSupabase & decidePayment
const adminSandbox = {
  window: null,
  fetch: mockFetch,
  crypto: crypto.webcrypto,
  TextEncoder,
  URL,
  setTimeout,
  clearTimeout,
  localStorage: createStorageMock(),
  sessionStorage: createStorageMock()
};
adminSandbox.window = adminSandbox;
vm.createContext(adminSandbox);
for (const rel of [
  'admin/js/admin-auth-service.js',
  'admin/js/admin-data-service.js'
]) {
  vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), adminSandbox);
}

adminSandbox.DevBridgeAdmin.AuthService.verifyActiveAdminSession = async () => ({
  ok: true,
  session: {
    accessToken: 'tok-admin',
    user: { id: 'admin-33', email: 'admin@example.com', role: 'admin' }
  }
});

const loaded = await adminSandbox.DevBridgeAdmin.DataService.loadFromSupabase({
  accessToken: 'tok-admin',
  user: { id: 'admin-33', email: 'admin@example.com', role: 'admin' }
});
assert.equal(loaded.ok, true);

const approveRes = await adminSandbox.DevBridgeAdmin.DataService.decidePayment('pay-33-1', 'approved', 'Verified UTR');
assert.equal(approveRes.ok, true);

mockFailReview = true;
const selfApproveRes = await adminSandbox.DevBridgeAdmin.DataService.decidePayment('pay-33-1', 'approved', 'Self');
assert.equal(selfApproveRes.ok, false);
assert.match(selfApproveRes.message, /SELF_APPROVAL_FORBIDDEN/);

console.log(
  JSON.stringify({
    milestone33ServicesTests: 'PASS',
    jsSyntaxFilesChecked: jsFiles.length,
    rpcCallsVerified: ['submit_upi_payment', 'review_upi_payment'],
    walletSeparationVerified: true
  })
);
