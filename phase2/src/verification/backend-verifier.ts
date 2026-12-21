import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runInWindowsSandboxAsync } from '../runtime/isolation-manager.js';

export interface BackendCheckItem {
  checkId: string;
  passed: boolean;
  detail: string;
  statusCode?: number;
  contentType?: string;
}

export interface BackendVerificationConfig {
  workspaceDir: string;
  serverCommand: string;
  serverArgs: string[];
  env?: Record<string, string>;
  healthPath?: string;
  productsPath?: string;
  cartPath?: string;
  ordersPath?: string;
  adminStatsPath?: string;
  productIdForStockTest?: string | number;
  lastUnitProductId?: string | number;
  initialExpectedStock?: number;
  purchaseQuantity?: number;
  requireDemoPaymentSafety?: boolean;
  /** When true, refuse unrestricted spawn() if a loopback-capable AppContainer relay is unavailable. */
  requirePreventiveSandbox?: boolean;
  /** When enabled, runs e-commerce HTTP + restart verification inside Windows AppContainer. */
  sandbox?: { enabled: boolean; launcherPathOverride?: string | null; readonlyDirs?: string[] };
  startupTimeoutMs?: number;
}

export interface ProbedRouteResult {
  method: string;
  path: string;
  statusCode: number;
  contentType: string;
  passed: boolean;
  detail: string;
  bodyJson?: unknown;
}

export interface SqliteForeignKeyDef {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface SqliteUniqueColumnSet {
  table: string;
  columns: string[];
  origin: string;
}

export interface SqliteSchemaSummary {
  tables: string[];
  foreignKeyTables: string[];
  uniqueConstraintTables: string[];
  foreignKeys: SqliteForeignKeyDef[];
  uniqueColumnSets: SqliteUniqueColumnSet[];
  integrityOk: boolean;
  persistedAcrossRestart: boolean;
}

export interface BackendVerificationResult {
  passed: boolean;
  executionMode: 'http-integration';
  command: string;
  checks: BackendCheckItem[];
  failedChecks: string[];
  diagnostics: string[];
  routeResults?: ProbedRouteResult[];
  sqliteSchema?: SqliteSchemaSummary | null;
}

async function allocateFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not allocate free ephemeral port.')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function fetchJsonSafe(
  url: string,
  init: RequestInit = {}
): Promise<{ ok: boolean; status: number; contentType: string; text: string; json: any }> {
  const res = await fetch(url, init);
  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();
  let json: any = null;
  if (contentType.toLowerCase().includes('application/json')) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { ok: res.ok, status: res.status, contentType, text, json };
}

async function startIsolatedServer(
  cfg: BackendVerificationConfig,
  port: number
): Promise<{ proc: ChildProcessWithoutNullStreams; logs: string[] }> {
  if (cfg.requirePreventiveSandbox) {
    throw new Error(
      'UNSUPPORTED_MANDATORY_CHECK: Isolated backend HTTP server cannot run inside a zero-capability Windows AppContainer without loopback exemption; refusing to fall back to unrestricted spawn().'
    );
  }
  const logs: string[] = [];
  const proc = spawn(cfg.serverCommand, cfg.serverArgs, {
    cwd: cfg.workspaceDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DEVBRIDGE_DISABLE_LOCAL_FALLBACK: '1',
      DEVBRIDGE_STRICT_API: '1',
      ...(cfg.env ?? {})
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  proc.stdout.on('data', (chunk) => logs.push(String(chunk)));
  proc.stderr.on('data', (chunk) => logs.push(String(chunk)));

  const baseUrl = `http://127.0.0.1:${port}`;
  const healthUrl = `${baseUrl}${cfg.healthPath || cfg.productsPath || '/api/products'}`;
  const deadline = Date.now() + (cfg.startupTimeoutMs ?? 12_000);

  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Isolated server exited prematurely with code ${proc.exitCode}: ${logs.join('').slice(-600)}`);
    }
    try {
      const probe = await fetch(healthUrl);
      if (probe.status < 500) {
        return { proc, logs };
      }
    } catch {
      // Wait for socket bind
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  proc.kill('SIGTERM');
  throw new Error(`Isolated server failed to become ready within timeout at ${healthUrl}`);
}

async function stopIsolatedServer(proc: ChildProcessWithoutNullStreams): Promise<void> {
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Recursively scans client & server workspace source files for prohibited real payment card collection
 * or fake live-charge claims.
 */
export function scanDemoPaymentSafety(
  workspaceDir: string,
  options: { requireDemoLabel?: boolean } = {}
): { passed: boolean; findings: string[] } {
  const findings: string[] = [];
  if (!existsSync(workspaceDir)) {
    return { passed: false, findings: ['Workspace directory does not exist for payment safety scan.'] };
  }

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:html|htm|js|mjs|cjs|ts|tsx|jsx)$/i.test(entry.name)) {
        const stat = statSync(full);
        if (stat.size > 512_000) continue;
        const content = readFileSync(full, 'utf8');
        const rel = relative(workspaceDir, full).replace(/\\/g, '/');
        if (/\b(?:card[-_ ]?number|cc-number|cvv|cvc|creditCardNumber|enter real card|payment[-_ ]?credential)\b/i.test(content)) {
          findings.push(`${rel}: requests or names real card/CVC/payment credentials.`);
        }
        if (/\b(?:stripe\.charges\.create|real charge processed|real email receipt dispatched)\b/i.test(content)) {
          findings.push(`${rel}: claims live external payment charge or real email dispatch.`);
        }
        if (
          options.requireDemoLabel &&
          (/\bcheckout\b/i.test(rel) || /\b(?:pay now|place order|payment form|simulated checkout)\b/i.test(content)) &&
          !/\b(?:demo|simulated|simulation|local test|no real charge)\b/i.test(content)
        ) {
          findings.push(`${rel}: simulated checkout UI lacks clear demo/simulated mode labeling.`);
        }
      }
    }
  };

  walk(workspaceDir);
  return {
    passed: findings.length === 0,
    findings
  };
}

export interface OrderIntegrityResult {
  ok: boolean;
  itemsOk: boolean;
  totalOk: boolean;
  subtotalCents: number;
  expectedTotalCents: number;
  actualTotalCents: number | null;
  reason: string;
}

function toCentsStrict(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

function validateOrderIntegrity(
  orderObj: Record<string, unknown> | null | undefined,
  expectedProductId: string,
  expectedQty: number,
  expectedUnitPrice: number
): OrderIntegrityResult {
  const unitCents = toCentsStrict(expectedUnitPrice);
  const expectedSubtotalCents = unitCents !== null && unitCents >= 0 ? unitCents * expectedQty : -1;
  if (!orderObj || typeof orderObj !== 'object') {
    return { ok: false, itemsOk: false, totalOk: false, subtotalCents: expectedSubtotalCents, expectedTotalCents: expectedSubtotalCents, actualTotalCents: null, reason: 'Order object missing.' };
  }

  // 1. Validate complete purchased-item collection (reject missing, empty, extra, duplicate-mismatch, bad qty).
  const rawItems = orderObj.items;
  let itemsOk = false;
  let itemReason = '';
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    itemReason = 'Order items evidence missing or empty.';
  } else {
    const agg = new Map<string, number>();
    let badLine = '';
    for (const line of rawItems) {
      if (!line || typeof line !== 'object') {
        badLine = 'Non-object item entry.';
        break;
      }
      const rec = line as Record<string, unknown>;
      const pid = String(rec.productId ?? rec.product_id ?? rec.sku ?? rec.id ?? '').trim();
      const qty = Number(rec.quantity ?? rec.qty ?? NaN);
      if (!pid || !Number.isInteger(qty) || qty <= 0) {
        badLine = `Invalid item line (productId="${pid}", qty=${String(rec.quantity ?? rec.qty)}).`;
        break;
      }
      agg.set(pid, (agg.get(pid) ?? 0) + qty);
    }
    if (badLine) {
      itemReason = badLine;
    } else if (agg.size !== 1 || !agg.has(expectedProductId)) {
      itemReason = `Unexpected/missing product(s) in order items: found [${Array.from(agg.keys()).join(', ')}], expected ["${expectedProductId}"].`;
    } else if (agg.get(expectedProductId) !== expectedQty) {
      itemReason = `Order quantity mismatch for "${expectedProductId}": found ${agg.get(expectedProductId)}, expected ${expectedQty}.`;
    } else {
      itemsOk = true;
    }
  }

  // 2. Validate exact server-calculated monetary total in integer cents.
  const actualTotalCents = toCentsStrict(orderObj.total);
  const readAdj = (keys: string[]): { ok: boolean; cents: number } => {
    for (const k of keys) {
      if (k in orderObj && orderObj[k] !== undefined && orderObj[k] !== null) {
        const c = toCentsStrict(orderObj[k]);
        if (c === null || c < 0) return { ok: false, cents: 0 };
        return { ok: true, cents: c };
      }
    }
    return { ok: true, cents: 0 };
  };
  const tax = readAdj(['tax', 'taxAmount', 'tax_amount']);
  const shipping = readAdj(['shipping', 'shippingAmount', 'shipping_amount']);
  const fee = readAdj(['fee', 'fees', 'serviceFee', 'service_fee']);
  const discount = readAdj(['discount', 'discountAmount', 'discount_amount']);
  const subtotalProvided = 'subtotal' in orderObj && orderObj.subtotal !== undefined && orderObj.subtotal !== null
    ? toCentsStrict(orderObj.subtotal)
    : null;

  const expectedTotalCents =
    expectedSubtotalCents >= 0
      ? expectedSubtotalCents + tax.cents + shipping.cents + fee.cents - discount.cents
      : -1;

  let totalOk = false;
  let totalReason = '';
  if (expectedSubtotalCents < 0) {
    totalReason = 'Invalid expected unit price.';
  } else if (!tax.ok || !shipping.ok || !fee.ok || !discount.ok) {
    totalReason = 'Invalid negative or non-numeric monetary adjustment field.';
  } else if (subtotalProvided !== null && subtotalProvided !== expectedSubtotalCents) {
    totalReason = `Order subtotal mismatch: got ${subtotalProvided}c, expected ${expectedSubtotalCents}c.`;
  } else if (expectedTotalCents < 0 || actualTotalCents === null || actualTotalCents !== expectedTotalCents) {
    totalReason = `Order total mismatch: got ${actualTotalCents === null ? 'missing' : `${actualTotalCents}c`}, expected ${expectedTotalCents}c (subtotal=${expectedSubtotalCents}c, tax=${tax.cents}c, shipping=${shipping.cents}c, fee=${fee.cents}c, discount=${discount.cents}c).`;
  } else {
    totalOk = true;
  }

  const reasons = [itemsOk ? '' : itemReason, totalOk ? '' : totalReason].filter(Boolean);
  return {
    ok: itemsOk && totalOk,
    itemsOk,
    totalOk,
    subtotalCents: expectedSubtotalCents,
    expectedTotalCents,
    actualTotalCents,
    reason: reasons.join(' ')
  };
}

/**
 * Runs an independent HTTP + process-restart + concurrency + RBAC verification against an isolated backend process.
 */
export async function verifyRealBackendService(
  cfg: BackendVerificationConfig
): Promise<BackendVerificationResult> {
  const checks: BackendCheckItem[] = [];
  const diagnostics: string[] = [];

  // Protected Windows AppContainer path for e-commerce backend verification.
  // Never falls back to unrestricted host spawn().
  if (cfg.sandbox?.enabled || cfg.requirePreventiveSandbox) {
    if (!cfg.sandbox?.enabled) {
      return {
        passed: false,
        executionMode: 'http-integration',
        command: `sandboxed ${cfg.serverCommand} ${cfg.serverArgs.join(' ')}`,
        checks: [
          {
            checkId: 'sandbox_backend_isolation',
            passed: false,
            detail: 'UNSUPPORTED_MANDATORY_CHECK: Preventive Windows AppContainer sandbox is required for e-commerce backend verification.'
          }
        ],
        failedChecks: ['sandbox_backend_isolation: UNSUPPORTED_MANDATORY_CHECK'],
        diagnostics: ['Preventive Windows AppContainer sandbox unavailable; refusing unrestricted e-commerce server spawn.']
      };
    }

    const driverDir = join(os.tmpdir(), `devbridge-sbx-ecom-${crypto.randomUUID()}`);
    mkdirSync(driverDir, { recursive: true });
    const driverScriptPath = join(driverDir, 'ecom-driver.mjs');
const ORDER_INTEGRITY_HELPERS_JS = `
function toCentsStrict(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}
function validateOrderIntegrity(orderObj, expectedProductId, expectedQty, expectedUnitPrice) {
  const unitCents = toCentsStrict(expectedUnitPrice);
  const expectedSubtotalCents = unitCents !== null && unitCents >= 0 ? unitCents * expectedQty : -1;
  if (!orderObj || typeof orderObj !== 'object') {
    return { ok: false, itemsOk: false, totalOk: false, subtotalCents: expectedSubtotalCents, expectedTotalCents: expectedSubtotalCents, actualTotalCents: null, reason: 'Order object missing.' };
  }
  const rawItems = orderObj.items;
  let itemsOk = false;
  let itemReason = '';
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    itemReason = 'Order items evidence missing or empty.';
  } else {
    const agg = new Map();
    let badLine = '';
    for (const line of rawItems) {
      if (!line || typeof line !== 'object') { badLine = 'Non-object item entry.'; break; }
      const pid = String(line.productId ?? line.product_id ?? line.sku ?? line.id ?? '').trim();
      const qty = Number(line.quantity ?? line.qty ?? NaN);
      if (!pid || !Number.isInteger(qty) || qty <= 0) {
        badLine = 'Invalid item line (productId="' + pid + '", qty=' + String(line.quantity ?? line.qty) + ').';
        break;
      }
      agg.set(pid, (agg.get(pid) ?? 0) + qty);
    }
    if (badLine) {
      itemReason = badLine;
    } else if (agg.size !== 1 || !agg.has(expectedProductId)) {
      itemReason = 'Unexpected/missing product(s) in order items: found [' + Array.from(agg.keys()).join(', ') + '], expected ["' + expectedProductId + '"].';
    } else if (agg.get(expectedProductId) !== expectedQty) {
      itemReason = 'Order quantity mismatch for "' + expectedProductId + '": found ' + agg.get(expectedProductId) + ', expected ' + expectedQty + '.';
    } else {
      itemsOk = true;
    }
  }
  const actualTotalCents = toCentsStrict(orderObj.total);
  const readAdj = (keys) => {
    for (const k of keys) {
      if (k in orderObj && orderObj[k] !== undefined && orderObj[k] !== null) {
        const c = toCentsStrict(orderObj[k]);
        if (c === null || c < 0) return { ok: false, cents: 0 };
        return { ok: true, cents: c };
      }
    }
    return { ok: true, cents: 0 };
  };
  const tax = readAdj(['tax', 'taxAmount', 'tax_amount']);
  const shipping = readAdj(['shipping', 'shippingAmount', 'shipping_amount']);
  const fee = readAdj(['fee', 'fees', 'serviceFee', 'service_fee']);
  const discount = readAdj(['discount', 'discountAmount', 'discount_amount']);
  const subtotalProvided = ('subtotal' in orderObj && orderObj.subtotal !== undefined && orderObj.subtotal !== null)
    ? toCentsStrict(orderObj.subtotal)
    : null;
  const expectedTotalCents = expectedSubtotalCents >= 0
    ? expectedSubtotalCents + tax.cents + shipping.cents + fee.cents - discount.cents
    : -1;
  let totalOk = false;
  let totalReason = '';
  if (expectedSubtotalCents < 0) {
    totalReason = 'Invalid expected unit price.';
  } else if (!tax.ok || !shipping.ok || !fee.ok || !discount.ok) {
    totalReason = 'Invalid negative or non-numeric monetary adjustment field.';
  } else if (subtotalProvided !== null && subtotalProvided !== expectedSubtotalCents) {
    totalReason = 'Order subtotal mismatch: got ' + subtotalProvided + 'c, expected ' + expectedSubtotalCents + 'c.';
  } else if (expectedTotalCents < 0 || actualTotalCents === null || actualTotalCents !== expectedTotalCents) {
    totalReason = 'Order total mismatch: got ' + (actualTotalCents === null ? 'missing' : actualTotalCents + 'c') + ', expected ' + expectedTotalCents + 'c (subtotal=' + expectedSubtotalCents + 'c, tax=' + tax.cents + 'c, shipping=' + shipping.cents + 'c, fee=' + fee.cents + 'c, discount=' + discount.cents + 'c).';
  } else {
    totalOk = true;
  }
  return {
    ok: itemsOk && totalOk,
    itemsOk,
    totalOk,
    subtotalCents: expectedSubtotalCents,
    expectedTotalCents,
    actualTotalCents,
    reason: [itemsOk ? '' : itemReason, totalOk ? '' : totalReason].filter(Boolean).join(' ')
  };
}
`;

    const driverSource = `
import { pathToFileURL } from 'node:url';
import path from 'node:path';
` + ORDER_INTEGRITY_HELPERS_JS + `

const cfg = JSON.parse(process.env.DEVBRIDGE_ECOM_CFG || '{}');
const phase = Number(cfg.phase || 1);
const checks = [];
const failedChecks = [];
const diagnostics = [];
const push = (checkId, passed, detail, statusCode, contentType) => {
  checks.push({ checkId, passed: Boolean(passed), detail, ...(statusCode !== undefined ? { statusCode } : {}), ...(contentType ? { contentType } : {}) });
  if (!passed) failedChecks.push(checkId + ': ' + detail);
};

async function fetchJsonSafe(url, opts = {}) {
  const res = await fetch(url, opts);
  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();
  let json = null;
  if (contentType.toLowerCase().includes('application/json')) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { ok: res.ok, status: res.status, contentType, text, json };
}

async function startOne() {
  process.env.DEVBRIDGE_DISABLE_LOCAL_FALLBACK = '1';
  process.env.DEVBRIDGE_STRICT_API = '1';
  const entryAbs = path.resolve(cfg.workspaceDir, cfg.serverArgs[0]);
  const mod = await import(pathToFileURL(entryAbs).href);
  const maybeApp = typeof mod.createApp === 'function'
    ? mod.createApp()
    : (mod.default && typeof mod.default === 'function' && mod.default.length === 0 ? mod.default() : (mod.app || mod.default || mod));
  const rawApp = typeof maybeApp?.then === 'function' ? await maybeApp : maybeApp;
  const app = rawApp && typeof rawApp.listen !== 'function' && rawApp.app && typeof rawApp.app.listen === 'function' ? rawApp.app : rawApp;
  if (!app || typeof app.listen !== 'function') {
    throw new Error('E-commerce module does not export an HTTP app with .listen().');
  }
  return await new Promise((resolve, reject) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    srv.on('error', reject);
  });
}

let srv = null;
let phaseState = {};
try {
  const productsPath = cfg.productsPath || '/api/products';
  const cartPath = cfg.cartPath || '/api/cart';
  const ordersPath = cfg.ordersPath || '/api/orders';
  const targetProductId = String(cfg.productIdForStockTest || 'p1');
  const buyQty = Math.max(1, Number(cfg.purchaseQuantity || 2));
  const headers = { 'x-session-id': 'verify-buyer-1', 'content-type': 'application/json' };

  srv = await startOne();
  const base = 'http://127.0.0.1:' + srv.address().port;

  if (phase === 1) {
    push('server_startup', true, 'Started e-commerce server process #1 (pid=' + process.pid + ') inside Windows AppContainer.');

    const prodRes = await fetchJsonSafe(base + productsPath);
    const isJsonProd = prodRes.ok && prodRes.contentType.toLowerCase().includes('application/json') && prodRes.json !== null && !/<!doctype html|<html/i.test(prodRes.text);
    const itemsList = Array.isArray(prodRes.json) ? prodRes.json : (Array.isArray(prodRes.json?.products) ? prodRes.json.products : []);
    const targetBefore = itemsList.find((item) => String(item.id) === targetProductId);
    const stockBefore = Number(targetBefore?.stock ?? cfg.initialExpectedStock ?? 0);
    push('api_products_json', isJsonProd && itemsList.length > 0, isJsonProd ? ('GET ' + productsPath + ' returned JSON (' + itemsList.length + ' products; stock=' + stockBefore + ').') : ('GET ' + productsPath + ' failed JSON check.'), prodRes.status, prodRes.contentType);

    const cartGet = await fetchJsonSafe(base + cartPath, { headers });
    push('api_cart_json', cartGet.ok && cartGet.contentType.toLowerCase().includes('application/json') && cartGet.json !== null, cartGet.ok ? ('GET ' + cartPath + ' returned JSON cart state.') : ('GET ' + cartPath + ' status=' + cartGet.status), cartGet.status, cartGet.contentType);

    const addRes = await fetchJsonSafe(base + cartPath + '/items', { method: 'POST', headers, body: JSON.stringify({ productId: targetProductId, quantity: buyQty, price: 0.01, unitPrice: 0.01 }) });
    push('cart_add_item', addRes.ok && addRes.json !== null, addRes.ok ? ('Added ' + buyQty + 'x ' + targetProductId + ' to cart.') : ('Add cart item status=' + addRes.status), addRes.status, addRes.contentType);

    const failOrderRes = await fetchJsonSafe(base + ordersPath, { method: 'POST', headers: { ...headers, 'idempotency-key': 'order-fail-test-1' }, body: JSON.stringify({ paymentMode: 'demo_simulated', simulateFailure: true, clientTotal: 0.01 }) });
    const cartAfterFail = await fetchJsonSafe(base + cartPath, { headers });
    const cartItemsAfterFail = Array.isArray(cartAfterFail.json?.items) ? cartAfterFail.json.items : [];
    push('failed_order_preserves_cart', !failOrderRes.ok && cartAfterFail.ok && cartItemsAfterFail.length > 0, 'Intentional order failure status=' + failOrderRes.status + ', remainingCart=' + cartItemsAfterFail.length);

    const idempKey = 'order-valid-idemp-1';
    const orderRes1 = await fetchJsonSafe(base + ordersPath, { method: 'POST', headers: { ...headers, 'idempotency-key': idempKey }, body: JSON.stringify({ paymentMode: 'demo_simulated', clientTotal: 0.01 }) });
    const orderRes2 = await fetchJsonSafe(base + ordersPath, { method: 'POST', headers: { ...headers, 'idempotency-key': idempKey }, body: JSON.stringify({ paymentMode: 'demo_simulated', clientTotal: 0.01 }) });
    const orderObj1 = orderRes1.json?.order ?? orderRes1.json ?? {};
    const createdOrderId = String(orderObj1?.id ?? '');
    const targetUnitPrice = Number(targetBefore?.price ?? NaN);
    const serverTotal = Number(orderObj1?.total ?? 0);
    const dupOrderId = String(orderRes2.json?.order?.id ?? orderRes2.json?.id ?? '');
    const duplicateProtected = orderRes1.ok && Boolean(createdOrderId) && (orderRes2.status === 409 || dupOrderId === createdOrderId);
    const createIntegrity = validateOrderIntegrity(orderObj1, targetProductId, buyQty, targetUnitPrice);
    push(
      'order_server_total_and_idempotency',
      orderRes1.ok && orderRes1.status !== 404 && createIntegrity.ok && duplicateProtected,
      'Order status=' + orderRes1.status + ', total=' + serverTotal + ', itemsOk=' + createIntegrity.itemsOk + ', totalOk=' + createIntegrity.totalOk + ', idempSafe=' + duplicateProtected + (createIntegrity.reason ? ' (' + createIntegrity.reason + ')' : ''),
      orderRes1.status
    );

    phaseState = {
      pid: process.pid,
      createdOrderId,
      serverTotalCents: createIntegrity.actualTotalCents,
      targetUnitPrice,
      stockBefore,
      buyQty,
      targetProductId
    };
  } else {
    // Phase 2 runs in a genuinely fresh OS process & AppContainer with zero cached JS module state.
    const prev = cfg.phase1 || {};
    const createdOrderId = String(prev.createdOrderId || '');
    const stockBefore = Number(prev.stockBefore ?? 0);
    const expectedStockAfter = stockBefore - buyQty;
    const prevTotalCents = Number(prev.serverTotalCents ?? NaN);
    const targetUnitPrice = Number(prev.targetUnitPrice ?? NaN);

    const orderReadBack = createdOrderId
      ? await fetchJsonSafe(base + ordersPath + '/' + encodeURIComponent(createdOrderId), { headers })
      : { ok: false, status: 404, json: null };
    const orderObj2 = orderReadBack.json?.order ?? orderReadBack.json ?? null;
    const idMatches = Boolean(orderObj2 && String(orderObj2.id ?? '') === createdOrderId);
    const readIntegrity = validateOrderIntegrity(orderObj2, targetProductId, buyQty, targetUnitPrice);
    const totalMatchesPhase1 = Boolean(Number.isFinite(prevTotalCents) && readIntegrity.actualTotalCents !== null && readIntegrity.actualTotalCents === prevTotalCents);
    const totalMatches = Boolean(readIntegrity.totalOk && totalMatchesPhase1);
    const itemsMatch = readIntegrity.itemsOk;

    const prodAfter = await fetchJsonSafe(base + productsPath);
    const afterList = Array.isArray(prodAfter.json) ? prodAfter.json : (Array.isArray(prodAfter.json?.products) ? prodAfter.json.products : []);
    const targetAfter = afterList.find((item) => String(item.id) === targetProductId);
    const stockAfter = Number(targetAfter?.stock ?? -1);
    const stockPersisted = Number.isFinite(stockAfter) && stockBefore > 0 && stockAfter === expectedStockAfter;
    const orderPersisted = Boolean(orderReadBack.ok && idMatches && totalMatches && itemsMatch);

    push(
      'restart_persistence_and_stock_decrement',
      orderPersisted && stockPersisted,
      'After fresh process restart (pid=' + process.pid + '): order=' + orderReadBack.status + ', idMatch=' + idMatches + ', totalMatch=' + totalMatches + ', itemsMatch=' + itemsMatch + ', stock ' + stockBefore + '->' + stockAfter + ' (expected ' + expectedStockAfter + ')' + (readIntegrity.reason ? ' (' + readIntegrity.reason + ')' : '') + '.',
      orderReadBack.status
    );
    phaseState = { pid: process.pid };
  }
} catch (err) {
  diagnostics.push(String(err && err.message || err));
  push('sandbox_ecommerce_execution', false, String(err && err.message || err));
} finally {
  if (srv) try { await new Promise((r) => srv.close(() => r())); } catch {}
}

console.log('__DB_ECOM_RESULT__' + JSON.stringify({ checks, failedChecks, diagnostics, phaseState }));
`;
    writeFileSync(driverScriptPath, driverSource, 'utf8');
    try {
      const commonBase = {
        workspaceDir: cfg.workspaceDir,
        serverArgs: cfg.serverArgs,
        productsPath: cfg.productsPath,
        cartPath: cfg.cartPath,
        ordersPath: cfg.ordersPath,
        productIdForStockTest: cfg.productIdForStockTest,
        initialExpectedStock: cfg.initialExpectedStock,
        purchaseQuantity: cfg.purchaseQuantity
      };
      const readonlyDirs = Array.from(new Set([driverDir, ...(cfg.sandbox.readonlyDirs ?? [])]));
      const timeoutMs = Math.max(15_000, cfg.startupTimeoutMs ?? 12_000);

      // Process #1: start, create order, decrement stock, exit completely (Job Object closes).
      const sb1 = await runInWindowsSandboxAsync({
        executable: process.execPath,
        args: ['--preserve-symlinks', '--preserve-symlinks-main', driverScriptPath],
        cwd: cfg.workspaceDir,
        writableDirs: [cfg.workspaceDir],
        readonlyDirs,
        allowNetwork: false,
        timeoutMs,
        launcherPathOverride: cfg.sandbox.launcherPathOverride,
        env: { DEVBRIDGE_ECOM_CFG: JSON.stringify({ ...commonBase, phase: 1 }) }
      });
      const idx1 = sb1.stdout.lastIndexOf('__DB_ECOM_RESULT__');
      if (!sb1.ok || idx1 < 0) {
        return {
          passed: false,
          executionMode: 'http-integration',
          command: `sandboxed node ${cfg.serverArgs[0]} (AppContainer 2-process)`,
          checks: [{ checkId: 'sandbox_ecommerce_execution', passed: false, detail: `AppContainer e-commerce process #1 failed: ${sb1.error ?? sb1.stderr.slice(0, 300)}` }],
          failedChecks: [`sandbox_ecommerce_execution: ${sb1.error ?? 'missing result marker'}`],
          diagnostics: [sb1.stderr.slice(0, 500)]
        };
      }
      const p1 = JSON.parse(sb1.stdout.slice(idx1 + '__DB_ECOM_RESULT__'.length).trim()) as {
        checks: BackendCheckItem[];
        failedChecks: string[];
        diagnostics: string[];
        phaseState: { pid?: number; createdOrderId?: string; serverTotal?: number; expectedMinTotal?: number; stockBefore?: number; buyQty?: number; targetProductId?: string; expectedItems?: unknown[] | null };
      };

      const allChecks: BackendCheckItem[] = [...p1.checks];
      const allFailed: string[] = [...p1.failedChecks];
      const allDiags: string[] = [...p1.diagnostics];

      // Process #2: genuinely fresh OS process & AppContainer profile after process #1 terminated.
      const sb2 = await runInWindowsSandboxAsync({
        executable: process.execPath,
        args: ['--preserve-symlinks', '--preserve-symlinks-main', driverScriptPath],
        cwd: cfg.workspaceDir,
        writableDirs: [cfg.workspaceDir],
        readonlyDirs,
        allowNetwork: false,
        timeoutMs,
        launcherPathOverride: cfg.sandbox.launcherPathOverride,
        env: { DEVBRIDGE_ECOM_CFG: JSON.stringify({ ...commonBase, phase: 2, phase1: p1.phaseState }) }
      });
      const idx2 = sb2.stdout.lastIndexOf('__DB_ECOM_RESULT__');
      if (!sb2.ok || idx2 < 0) {
        allChecks.push({ checkId: 'restart_persistence_and_stock_decrement', passed: false, detail: `AppContainer e-commerce process #2 failed: ${sb2.error ?? sb2.stderr.slice(0, 300)}` });
        allFailed.push(`restart_persistence_and_stock_decrement: ${sb2.error ?? 'missing result marker'}`);
        allDiags.push(sb2.stderr.slice(0, 500));
      } else {
        const p2 = JSON.parse(sb2.stdout.slice(idx2 + '__DB_ECOM_RESULT__'.length).trim()) as {
          checks: BackendCheckItem[];
          failedChecks: string[];
          diagnostics: string[];
          phaseState: { pid?: number };
        };
        allChecks.push(...p2.checks);
        allFailed.push(...p2.failedChecks);
        allDiags.push(...p2.diagnostics);
        const sid1 = sb1.appContainerSid ?? '';
        const sid2 = sb2.appContainerSid ?? '';
        const pid1 = Number(p1.phaseState?.pid ?? 0);
        const pid2 = Number(p2.phaseState?.pid ?? 0);
        const distinct = Boolean(sid1 && sid2 && sid1 !== sid2 && pid1 > 0 && pid2 > 0 && pid1 !== pid2);
        allChecks.push({
          checkId: 'independent_restart_process_identity',
          passed: distinct,
          detail: distinct
            ? `Verified two independent AppContainer OS processes (p1 pid=${pid1} sid=${sid1}, p2 pid=${pid2} sid=${sid2}).`
            : `Process identity isolation failed (p1 pid=${pid1} sid=${sid1}, p2 pid=${pid2} sid=${sid2}).`
        });
        if (!distinct) allFailed.push('independent_restart_process_identity: Server lifecycle did not execute in two distinct OS processes.');
      }

      if (cfg.requireDemoPaymentSafety !== false) {
        const safety = scanDemoPaymentSafety(cfg.workspaceDir, { requireDemoLabel: true });
        allChecks.push({
          checkId: 'demo_payment_safety',
          passed: safety.passed,
          detail: safety.passed ? 'Demo payment safety scan passed.' : `Demo payment safety violations: ${safety.findings.join('; ')}`
        });
        if (!safety.passed) allFailed.push(`demo_payment_safety: ${safety.findings.join('; ')}`);
      }
      return {
        passed: allFailed.length === 0 && allChecks.length > 0,
        executionMode: 'http-integration',
        command: `sandboxed node ${cfg.serverArgs[0]} (AppContainer 2-process)`,
        checks: allChecks,
        failedChecks: allFailed,
        diagnostics: allDiags
      };
    } finally {
      try { rmSync(driverDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  let port = await allocateFreePort();
  let baseUrl = `http://127.0.0.1:${port}`;
  let session = await startIsolatedServer(cfg, port);

  const productsPath = cfg.productsPath ?? '/api/products';
  const cartPath = cfg.cartPath ?? '/api/cart';
  const ordersPath = cfg.ordersPath ?? '/api/orders';
  const adminStatsPath = cfg.adminStatsPath ?? '/api/admin/summary';
  const targetProductId = String(cfg.productIdForStockTest ?? 'p1');
  const buyQty = Math.max(1, Number(cfg.purchaseQuantity ?? 2));
  const cartSessionHeader = { 'x-session-id': 'verify-buyer-1', 'content-type': 'application/json' };

  try {
    // 1. Products endpoint returns JSON, never HTML SPA fallback
    const prodRes = await fetchJsonSafe(`${baseUrl}${productsPath}`);
    const isJsonProd =
      prodRes.ok &&
      prodRes.contentType.toLowerCase().includes('application/json') &&
      prodRes.json !== null &&
      !/<!doctype html|<html/i.test(prodRes.text);
    const itemsList: any[] = Array.isArray(prodRes.json)
      ? prodRes.json
      : Array.isArray(prodRes.json?.products)
        ? prodRes.json.products
        : [];
    const targetBefore = itemsList.find((item) => String(item.id) === targetProductId);
    const stockBefore = Number(targetBefore?.stock ?? cfg.initialExpectedStock ?? 0);

    checks.push({
      checkId: 'api_products_json',
      passed: isJsonProd && itemsList.length > 0,
      statusCode: prodRes.status,
      contentType: prodRes.contentType,
      detail: isJsonProd
        ? `GET ${productsPath} returned JSON (${itemsList.length} products; stock=${stockBefore}).`
        : `GET ${productsPath} failed JSON check (status=${prodRes.status}, contentType=${prodRes.contentType}).`
    });

    // 2. Cart GET returns JSON, never HTML
    const cartGet = await fetchJsonSafe(`${baseUrl}${cartPath}`, { headers: cartSessionHeader });
    checks.push({
      checkId: 'api_cart_json',
      passed: cartGet.ok && cartGet.contentType.toLowerCase().includes('application/json') && cartGet.json !== null,
      statusCode: cartGet.status,
      contentType: cartGet.contentType,
      detail: cartGet.ok
        ? `GET ${cartPath} returned JSON cart state.`
        : `GET ${cartPath} returned status ${cartGet.status} (${cartGet.contentType}).`
    });

    // 3. Add item to cart with client-tampered price (server must recalculate authoritative total)
    const addRes = await fetchJsonSafe(`${baseUrl}${cartPath}/items`, {
      method: 'POST',
      headers: cartSessionHeader,
      body: JSON.stringify({ productId: targetProductId, quantity: buyQty, price: 0.01, unitPrice: 0.01 })
    });
    checks.push({
      checkId: 'cart_add_item',
      passed: addRes.ok && addRes.json !== null,
      statusCode: addRes.status,
      contentType: addRes.contentType,
      detail: addRes.ok
        ? `Added ${buyQty}x ${targetProductId} to persistent server cart.`
        : `Failed adding cart item (status=${addRes.status}).`
    });

    // 4. Intentional failing order (e.g. simulateFailure: true) leaves cart intact and never succeeds
    const failOrderRes = await fetchJsonSafe(`${baseUrl}${ordersPath}`, {
      method: 'POST',
      headers: { ...cartSessionHeader, 'idempotency-key': 'order-fail-test-1' },
      body: JSON.stringify({ paymentMode: 'demo_simulated', simulateFailure: true, clientTotal: 0.01 })
    });
    const cartAfterFailure = await fetchJsonSafe(`${baseUrl}${cartPath}`, { headers: cartSessionHeader });
    const cartItemsAfterFail = Array.isArray(cartAfterFailure.json?.items) ? cartAfterFailure.json.items : [];
    checks.push({
      checkId: 'failed_order_preserves_cart',
      passed: !failOrderRes.ok && cartAfterFailure.ok && cartItemsAfterFail.length > 0,
      statusCode: failOrderRes.status,
      detail:
        !failOrderRes.ok && cartItemsAfterFail.length > 0
          ? `Intentional order failure returned ${failOrderRes.status} and preserved ${cartItemsAfterFail.length} cart item(s).`
          : `Failed order check violated (status=${failOrderRes.status}, remainingCartItems=${cartItemsAfterFail.length}).`
    });

    // 5. Valid simulated order + duplicate idempotency protection + server-calculated total
    const idempKey = 'order-valid-idemp-1';
    const orderRes1 = await fetchJsonSafe(`${baseUrl}${ordersPath}`, {
      method: 'POST',
      headers: { ...cartSessionHeader, 'idempotency-key': idempKey },
      body: JSON.stringify({ paymentMode: 'demo_simulated', clientTotal: 0.01 })
    });
    const orderRes2 = await fetchJsonSafe(`${baseUrl}${ordersPath}`, {
      method: 'POST',
      headers: { ...cartSessionHeader, 'idempotency-key': idempKey },
      body: JSON.stringify({ paymentMode: 'demo_simulated', clientTotal: 0.01 })
    });
    const orderObj1 = (orderRes1.json?.order ?? orderRes1.json ?? {}) as Record<string, unknown>;
    const createdOrderId = String(orderObj1.id ?? '');
    const serverTotal = Number(orderObj1.total ?? 0);
    const targetUnitPrice = Number(targetBefore?.price ?? NaN);
    const dupOrderId = String(orderRes2.json?.order?.id ?? orderRes2.json?.id ?? '');
    const duplicateProtected =
      orderRes1.ok &&
      Boolean(createdOrderId) &&
      (orderRes2.status === 409 || dupOrderId === createdOrderId);
    const createIntegrity = validateOrderIntegrity(orderObj1, targetProductId, buyQty, targetUnitPrice);

    checks.push({
      checkId: 'order_server_total_and_idempotency',
      passed:
        orderRes1.ok &&
        orderRes1.status !== 404 &&
        createIntegrity.ok &&
        duplicateProtected,
      statusCode: orderRes1.status,
      detail: `Order POST status=${orderRes1.status}, serverTotal=${serverTotal}, itemsOk=${createIntegrity.itemsOk}, totalOk=${createIntegrity.totalOk}, idempotencySafe=${duplicateProtected}${createIntegrity.reason ? ` (${createIntegrity.reason})` : ''}.`
    });

    // 6. Restart isolated server process and read back order + decremented SQLite/DB stock
    await stopIsolatedServer(session.proc);
    port = await allocateFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    session = await startIsolatedServer(cfg, port);

    const orderReadBack = createdOrderId
      ? await fetchJsonSafe(`${baseUrl}${ordersPath}/${encodeURIComponent(String(createdOrderId))}`, {
          headers: cartSessionHeader
        })
      : { ok: false, status: 404, contentType: '', text: '', json: null };
    const orderObj2 = (orderReadBack.json?.order ?? orderReadBack.json ?? null) as Record<string, unknown> | null;
    const idMatches = Boolean(orderObj2 && String(orderObj2.id ?? '') === createdOrderId);
    const readIntegrity = validateOrderIntegrity(orderObj2, targetProductId, buyQty, targetUnitPrice);
    const totalMatchesPhase1 =
      createIntegrity.actualTotalCents !== null &&
      readIntegrity.actualTotalCents !== null &&
      readIntegrity.actualTotalCents === createIntegrity.actualTotalCents;
    const prodAfterRestart = await fetchJsonSafe(`${baseUrl}${productsPath}`);
    const afterList: any[] = Array.isArray(prodAfterRestart.json)
      ? prodAfterRestart.json
      : Array.isArray(prodAfterRestart.json?.products)
        ? prodAfterRestart.json.products
        : [];
    const targetAfter = afterList.find((item) => String(item.id) === targetProductId);
    const stockAfter = Number(targetAfter?.stock ?? -1);
    const expectedStockAfter = stockBefore - buyQty;

    checks.push({
      checkId: 'restart_persistence_and_stock_decrement',
      passed:
        orderReadBack.ok &&
        idMatches &&
        readIntegrity.ok &&
        totalMatchesPhase1 &&
        Number.isFinite(stockAfter) &&
        stockBefore > 0 &&
        stockAfter === expectedStockAfter,
      statusCode: orderReadBack.status,
      detail: `After restart: orderReadBack=${orderReadBack.status}, idMatch=${idMatches}, itemsOk=${readIntegrity.itemsOk}, totalOk=${readIntegrity.totalOk && totalMatchesPhase1}, stock ${stockBefore} -> ${stockAfter} (expected ${expectedStockAfter})${readIntegrity.reason ? ` (${readIntegrity.reason})` : ''}.`
    });

    // 7. Concurrent last-unit race check
    if (cfg.lastUnitProductId) {
      const lastId = String(cfg.lastUnitProductId);
      const hA = { 'x-session-id': 'race-buyer-a', 'content-type': 'application/json' };
      const hB = { 'x-session-id': 'race-buyer-b', 'content-type': 'application/json' };
      await fetchJsonSafe(`${baseUrl}${cartPath}/items`, {
        method: 'POST',
        headers: hA,
        body: JSON.stringify({ productId: lastId, quantity: 1 })
      });
      await fetchJsonSafe(`${baseUrl}${cartPath}/items`, {
        method: 'POST',
        headers: hB,
        body: JSON.stringify({ productId: lastId, quantity: 1 })
      });
      const [raceA, raceB] = await Promise.all([
        fetchJsonSafe(`${baseUrl}${ordersPath}`, {
          method: 'POST',
          headers: { ...hA, 'idempotency-key': 'race-order-a' },
          body: JSON.stringify({ paymentMode: 'demo_simulated' })
        }),
        fetchJsonSafe(`${baseUrl}${ordersPath}`, {
          method: 'POST',
          headers: { ...hB, 'idempotency-key': 'race-order-b' },
          body: JSON.stringify({ paymentMode: 'demo_simulated' })
        })
      ]);
      const successes = [raceA, raceB].filter((r) => r.ok).length;
      const conflicts = [raceA, raceB].filter((r) => !r.ok && (r.status === 409 || r.status === 400)).length;
      const raceProds = await fetchJsonSafe(`${baseUrl}${productsPath}`);
      const raceList: any[] = Array.isArray(raceProds.json)
        ? raceProds.json
        : Array.isArray(raceProds.json?.products)
          ? raceProds.json.products
          : [];
      const lastAfter = raceList.find((item) => String(item.id) === lastId);
      const finalLastStock = Number(lastAfter?.stock ?? -1);
      checks.push({
        checkId: 'concurrent_last_unit_atomic',
        passed: successes === 1 && conflicts === 1 && finalLastStock === 0,
        detail: `Concurrent last-unit race: successes=${successes}, rejections=${conflicts}, finalStock=${finalLastStock}.`
      });
    }

    // 8. Synthetic Role Boundary (RBAC)
    const guestAdmin = await fetchJsonSafe(`${baseUrl}${adminStatsPath}`, {
      headers: { 'x-role': 'customer' }
    });
    const allowedAdmin = await fetchJsonSafe(`${baseUrl}${adminStatsPath}`, {
      headers: { 'x-role': 'admin' }
    });
    checks.push({
      checkId: 'role_boundary_rbac',
      passed: (guestAdmin.status === 401 || guestAdmin.status === 403) && allowedAdmin.ok,
      detail: `Customer role status=${guestAdmin.status}, Admin role status=${allowedAdmin.status}.`
    });

    // 9. Demo payment safety scan
    if (cfg.requireDemoPaymentSafety !== false) {
      const paySafety = scanDemoPaymentSafety(cfg.workspaceDir);
      checks.push({
        checkId: 'demo_payment_safety_scan',
        passed: paySafety.passed,
        detail: paySafety.passed
          ? 'No real card credential fields or fake live charge claims detected.'
          : paySafety.findings.join('; ')
      });
    }
  } finally {
    await stopIsolatedServer(session.proc);
  }

  const failedChecks = checks.filter((c) => !c.passed).map((c) => `${c.checkId}: ${c.detail}`);
  return {
    passed: failedChecks.length === 0,
    executionMode: 'http-integration',
    command: `${cfg.serverCommand} ${cfg.serverArgs.join(' ')}`.trim(),
    checks,
    failedChecks,
    diagnostics
  };
}

export interface DiscoveredBackendEntrypoint {
  file: string;
  absolutePath: string;
  kind: 'server-entry' | 'app-factory' | 'package-script';
  reason: string;
}

const COMMON_BACKEND_ENTRYPOINTS = [
  'server/src/server.js',
  'server/src/index.js',
  'server/src/app.js',
  'server/src/server.mjs',
  'server/src/index.mjs',
  'server/src/app.mjs',
  'backend/src/server.js',
  'backend/src/index.js',
  'backend/src/app.js',
  'backend/src/server.mjs',
  'backend/src/index.mjs',
  'backend/src/app.mjs',
  'src/server.js',
  'src/index.js',
  'src/app.js',
  'server.js',
  'server.mjs',
  'app.js',
  'index.js'
];

/**
 * Discovers runnable backend entrypoints across common layouts (server/src, backend/src, src, root)
 * without requiring e-commerce-specific routes or filenames.
 */
export function discoverBackendEntrypoint(workspaceDir: string): DiscoveredBackendEntrypoint | null {
  if (!existsSync(workspaceDir)) return null;

  for (const rel of COMMON_BACKEND_ENTRYPOINTS) {
    const abs = join(workspaceDir, rel);
    if (!existsSync(abs)) continue;
    try {
      const content = readFileSync(abs, 'utf8');
      if (/\b(?:export\s+(?:async\s+)?function\s+createApp|exports\.createApp|module\.exports\s*=\s*(?:async\s*)?function)\b/.test(content) && !/\.listen\s*\(/.test(content)) {
        return { file: rel, absolutePath: abs, kind: 'app-factory', reason: `Matched app/factory module in ${rel}` };
      }
      if (/\.(?:listen|createServer)\s*\(/.test(content)) {
        return { file: rel, absolutePath: abs, kind: 'server-entry', reason: `Matched runnable HTTP server in ${rel}` };
      }
      if (/\b(?:createApp|express\s*\(|module\.exports|export\s+default)\b/.test(content)) {
        return { file: rel, absolutePath: abs, kind: 'app-factory', reason: `Matched app/factory module in ${rel}` };
      }
    } catch {
      // skip unreadable
    }
  }

  // Fallback: inspect package.json scripts.start or main
  const pkgPath = join(workspaceDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        main?: string;
        scripts?: Record<string, string>;
      };
      const startScript = pkg.scripts?.start;
      if (startScript && /node\s+([^\s]+\.(?:m?js|cjs))/i.test(startScript)) {
        const m = /node\s+([^\s]+\.(?:m?js|cjs))/i.exec(startScript);
        const rel = m?.[1];
        if (rel && existsSync(join(workspaceDir, rel))) {
          return {
            file: rel,
            absolutePath: join(workspaceDir, rel),
            kind: 'package-script',
            reason: `Matched package.json start script (${rel})`
          };
        }
      }
      if (pkg.main && existsSync(join(workspaceDir, pkg.main))) {
        return {
          file: pkg.main,
          absolutePath: join(workspaceDir, pkg.main),
          kind: 'app-factory',
          reason: `Matched package.json main (${pkg.main})`
        };
      }
    } catch {
      // ignore invalid package.json
    }
  }

  return null;
}

export interface FoundationVerificationOptions {
  workspaceDir: string;
  entrypoint?: DiscoveredBackendEntrypoint;
  healthPath?: string;
  tempDbPath?: string;
  startupTimeoutMs?: number;
  env?: Record<string, string>;
  /** When true, strictly verifies real SQLite integrity, schema, and sentinel persistence across restart. */
  requireSqliteProbe?: boolean;
  /** Optional assigned requirements used to extract explicit routes and schema tables to probe. */
  assignedRequirements?: ReadonlyArray<{ id: string; text: string }>;
  /** Optional explicit HTTP routes to probe beyond healthPath. */
  extraRoutes?: ReadonlyArray<{ method: string; path: string; expectJson?: boolean }>;
  /** When enabled, runs both startup and restart HTTP + SQLite probes inside Windows AppContainer. */
  sandbox?: { enabled: boolean; launcherPathOverride?: string | null; readonlyDirs?: string[] };
  /** When true, refuse unrestricted spawn() when preventive sandbox is unavailable. */
  requirePreventiveSandbox?: boolean;
}

export interface ExtractedRouteExpectation {
  method: string;
  path: string;
  expectJson: boolean;
  expectedArrayKey?: string;
}

export function extractHttpRoutesFromRequirement(text: string): ExtractedRouteExpectation[] {
  const routes: ExtractedRouteExpectation[] = [];
  const seen = new Set<string>();
  const expectJson = /\bjson\b/i.test(text);
  const arrayKeyMatch = /\b(?:containing|with|returning)\s+(?:an?|the)\s+([A-Za-z_][A-Za-z0-9_]*)\s+array\b/i.exec(text);
  const expectedArrayKey = arrayKeyMatch ? arrayKeyMatch[1] : undefined;
  const re = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9_./:-]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const method = match[1].toUpperCase();
    const rawPath = match[2].replace(/[.,;:)>\]]+$/g, '');
    if (!rawPath || rawPath === '/') continue;
    const key = `${method} ${rawPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ method, path: rawPath, expectJson, ...(expectedArrayKey ? { expectedArrayKey } : {}) });
  }
  return routes;
}

export interface ExpectedForeignKeyRelation {
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface ExpectedUniqueConstraint {
  table?: string;
  columns: string[];
}

export interface ExtractedSchemaExpectations {
  tables: string[];
  requiresForeignKeys: boolean;
  requiresUnique: boolean;
  requiresPersistence: boolean;
  expectedForeignKeys: ExpectedForeignKeyRelation[];
  expectedUniqueColumns: ExpectedUniqueConstraint[];
}

const UNIQUE_STOP_WORDS = new Set([
  'address', 'addresses', 'value', 'values', 'field', 'fields', 'column', 'columns',
  'constraint', 'constraints', 'index', 'indexes', 'key', 'keys', 'per', 'across', 'in',
  'on', 'of', 'for', 'the', 'a', 'an', 'and', 'or', 'table', 'tables', 'records', 'rows',
  'entries', 'items', 'must', 'be', 'with', 'returning', 'json'
]);

export function extractExpectedForeignKeys(text: string): ExpectedForeignKeyRelation[] {
  const results: ExpectedForeignKeyRelation[] = [];
  const seen = new Set<string>();
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*(?:->|→|\bto\b)\s*([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const rel: ExpectedForeignKeyRelation = {
      fromTable: m[1].toLowerCase(),
      fromColumn: m[2].toLowerCase(),
      toTable: m[3].toLowerCase(),
      toColumn: m[4].toLowerCase()
    };
    const key = `${rel.fromTable}.${rel.fromColumn}->${rel.toTable}.${rel.toColumn}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push(rel);
    }
  }
  return results;
}

export function extractExpectedUniqueColumns(text: string, tables: readonly string[]): ExpectedUniqueConstraint[] {
  const results: ExpectedUniqueConstraint[] = [];
  const defaultTable = tables.length === 1 ? tables[0].toLowerCase() : undefined;

  // Pattern 1: "unique (col_a, col_b)"
  const parenRe = /\bunique\s*\(([^)]+)\)/gi;
  let m: RegExpExecArray | null;
  while ((m = parenRe.exec(text)) !== null) {
    const cols = m[1]
      .split(/[\s,]+/)
      .map((s) => s.toLowerCase().replace(/[^a-z0-9_]/g, ''))
      .filter((s) => s.length >= 1 && !UNIQUE_STOP_WORDS.has(s));
    if (cols.length > 0) {
      results.push({ ...(defaultTable ? { table: defaultTable } : {}), columns: cols });
    }
  }

  // Pattern 2: "unique email addresses" / "unique user_id and role"
  if (results.length === 0) {
    const phraseRe = /\bunique\s+(?:combination\s+of\s+)?([A-Za-z_][A-Za-z0-9_]*(?:\s*(?:,|and)\s*[A-Za-z_][A-Za-z0-9_]*)*)/gi;
    while ((m = phraseRe.exec(text)) !== null) {
      const cols = m[1]
        .split(/\s*(?:,|and)\s*/i)
        .map((s) => s.trim().split(/\s+/)[0] ?? '')
        .map((s) => s.toLowerCase().replace(/[^a-z0-9_]/g, ''))
        .filter((s) => s.length >= 1 && !UNIQUE_STOP_WORDS.has(s));
      if (cols.length > 0) {
        results.push({ ...(defaultTable ? { table: defaultTable } : {}), columns: cols });
      }
    }
  }

  return results;
}

const SCHEMA_STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'with', 'without', 'in', 'on', 'of', 'to', 'by', 'from',
  'table', 'tables', 'schema', 'schemas', 'sqlite', 'database', 'db', 'sql', 'foreign', 'key',
  'keys', 'fk', 'fks', 'unique', 'uniqueness', 'constraint', 'constraints', 'index', 'indexes',
  'indices', 'relationship', 'relationships', 'relation', 'relations', 'returning', 'json',
  'persists', 'persist', 'persistence', 'restart', 'restarts', 'across', 'enabled', 'enable',
  'using', 'that', 'which', 'all', 'each', 'required', 'real', 'data', 'records', 'rows'
]);

export function extractRequestedSchemaExpectations(text: string): ExtractedSchemaExpectations {
  const tables = new Set<string>();
  const lower = String(text ?? '');

  // Pattern 1: "tables for sessions and users" / "table for users, sessions with foreign keys"
  const forRegex = /\btables?\s+for\s+([A-Za-z0-9_,\s-]+?)(?:\s+(?:with|using|that|which|having|and\s+foreign|and\s+unique|in\b|on\b|returning)\b|[.;]|$)/gi;
  let m: RegExpExecArray | null;
  while ((m = forRegex.exec(lower)) !== null) {
    for (const token of m[1].split(/[\s,]+/)) {
      const cleaned = token.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (cleaned.length >= 2 && !SCHEMA_STOP_WORDS.has(cleaned)) {
        tables.add(cleaned);
      }
    }
  }

  // Pattern 2: "CREATE TABLE users" / "tables: users, sessions"
  const createOrColonRegex = /\b(?:create\s+table(?:\s+if\s+not\s+exists)?|tables\s*:)\s+([A-Za-z0-9_,\s`-]+)/gi;
  while ((m = createOrColonRegex.exec(lower)) !== null) {
    const chunk = m[1].split(/\s+(?:with|using|that|having|returning)\b|[.;(]/i)[0];
    for (const token of chunk.split(/[\s,]+/)) {
      const cleaned = token.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (cleaned.length >= 2 && !SCHEMA_STOP_WORDS.has(cleaned)) {
        tables.add(cleaned);
      }
    }
  }

  const tableList = Array.from(tables);
  return {
    tables: tableList,
    requiresForeignKeys: /\bforeign[\s_-]?keys?\b|\bFK\b/i.test(lower),
    requiresUnique: /\bunique(?:ness)?\b/i.test(lower),
    requiresPersistence: /\b(?:persist|persists|persisted|persistence|survive|restart)\b/i.test(lower),
    expectedForeignKeys: extractExpectedForeignKeys(text),
    expectedUniqueColumns: extractExpectedUniqueColumns(text, tableList)
  };
}

interface SqliteIntegrityResult {
  ok: boolean;
  reason: string;
  tables: string[];
  foreignKeyTables: string[];
  uniqueConstraintTables: string[];
  foreignKeys: SqliteForeignKeyDef[];
  uniqueColumnSets: SqliteUniqueColumnSet[];
  sentinelMatch?: boolean;
}

const SQLITE_MAGIC_HEADER = 'SQLite format 3\0';

function hasSqliteMagicHeader(filePath: string): boolean {
  try {
    if (!existsSync(filePath) || statSync(filePath).size < 100) return false;
    const raw = readFileSync(filePath);
    return raw.subarray(0, SQLITE_MAGIC_HEADER.length).toString('utf8') === SQLITE_MAGIC_HEADER;
  } catch {
    return false;
  }
}

function inspectSqliteDatabase(
  dbPath: string,
  options: { writeSentinel?: { id: string; value: string }; expectSentinel?: { id: string; value: string }; cleanupSentinel?: boolean } = {}
): SqliteIntegrityResult {
  const emptySchema = { tables: [] as string[], foreignKeyTables: [] as string[], uniqueConstraintTables: [] as string[], foreignKeys: [] as SqliteForeignKeyDef[], uniqueColumnSets: [] as SqliteUniqueColumnSet[] };
  if (!existsSync(dbPath)) {
    return { ok: false, reason: `SQLite DB file does not exist at ${dbPath}.`, ...emptySchema };
  }
  if (!hasSqliteMagicHeader(dbPath)) {
    return {
      ok: false,
      reason: 'Database file is not a valid SQLite format 3 database (plain text or truncated/corrupt file rejected).',
      ...emptySchema
    };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    const integrityRow = db.prepare('PRAGMA integrity_check;').get() as Record<string, unknown> | undefined;
    const integrityVal = integrityRow ? String(Object.values(integrityRow)[0] ?? '') : '';
    if (integrityVal.toLowerCase() !== 'ok') {
      return {
        ok: false,
        reason: `SQLite PRAGMA integrity_check failed: ${integrityVal || 'no result'}.`,
        ...emptySchema
      };
    }

    const tableRows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '_devbridge_restart_probe' ORDER BY name;"
      )
      .all() as Array<{ name: string }>;
    const tables = tableRows.map((r) => String(r.name));

    const foreignKeyTables: string[] = [];
    const uniqueConstraintTables: string[] = [];
    const foreignKeys: SqliteForeignKeyDef[] = [];
    const uniqueColumnSets: SqliteUniqueColumnSet[] = [];
    for (const tbl of tables) {
      const safeTbl = tbl.replace(/"/g, '""');
      const fks = db.prepare(`PRAGMA foreign_key_list("${safeTbl}");`).all() as Array<Record<string, unknown>>;
      if (fks.length > 0) {
        foreignKeyTables.push(tbl);
        for (const fk of fks) {
          foreignKeys.push({
            fromTable: tbl.toLowerCase(),
            fromColumn: String(fk.from ?? '').toLowerCase(),
            toTable: String(fk.table ?? '').toLowerCase(),
            toColumn: String(fk.to ?? '').toLowerCase()
          });
        }
      }

      const indexes = db.prepare(`PRAGMA index_list("${safeTbl}");`).all() as Array<{ name?: string; unique?: number; origin?: string }>;
      let tableHasUnique = false;
      for (const idx of indexes) {
        if (Number(idx.unique) !== 1 || !idx.name) continue;
        const safeIdx = String(idx.name).replace(/"/g, '""');
        const infoRows = db.prepare(`PRAGMA index_info("${safeIdx}");`).all() as Array<{ name?: string }>;
        const idxCols = infoRows.map((r) => String(r.name ?? '').toLowerCase()).filter(Boolean);
        if (idxCols.length > 0) {
          tableHasUnique = true;
          uniqueColumnSets.push({
            table: tbl.toLowerCase(),
            columns: idxCols,
            origin: String(idx.origin ?? 'u')
          });
        }
      }
      const cols = db.prepare(`PRAGMA table_info("${safeTbl}");`).all() as Array<{ name?: string; pk?: number }>;
      const pkCols = cols
        .filter((c) => Number(c.pk) > 0 && c.name)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map((c) => String(c.name).toLowerCase());
      if (pkCols.length > 0) {
        tableHasUnique = true;
        uniqueColumnSets.push({ table: tbl.toLowerCase(), columns: pkCols, origin: 'pk' });
      }
      if (tableHasUnique) uniqueConstraintTables.push(tbl);
    }

    if (options.writeSentinel) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS _devbridge_restart_probe (id TEXT PRIMARY KEY, probe_value TEXT NOT NULL, created_at TEXT NOT NULL);'
      );
      db.prepare(
        'INSERT OR REPLACE INTO _devbridge_restart_probe (id, probe_value, created_at) VALUES (?, ?, ?);'
      ).run(options.writeSentinel.id, options.writeSentinel.value, new Date().toISOString());
    }

    let sentinelMatch: boolean | undefined;
    if (options.expectSentinel) {
      const probeExists = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_devbridge_restart_probe';")
        .get();
      if (!probeExists) {
        return {
          ok: false,
          reason: 'Database lost restart probe table (recreated or wiped on server restart).',
          tables,
          foreignKeyTables,
          uniqueConstraintTables,
          foreignKeys,
          uniqueColumnSets,
          sentinelMatch: false
        };
      }
      const row = db
        .prepare('SELECT probe_value FROM _devbridge_restart_probe WHERE id = ?;')
        .get(options.expectSentinel.id) as { probe_value?: string } | undefined;
      sentinelMatch = Boolean(row && row.probe_value === options.expectSentinel.value);
      if (!sentinelMatch) {
        return {
          ok: false,
          reason: 'Controlled restart probe record was lost or mutated across server restart.',
          tables,
          foreignKeyTables,
          uniqueConstraintTables,
          foreignKeys,
          uniqueColumnSets,
          sentinelMatch: false
        };
      }
      if (options.cleanupSentinel) {
        db.exec('DROP TABLE IF EXISTS _devbridge_restart_probe;');
      }
    }

    return { ok: true, reason: 'SQLite integrity verified.', tables, foreignKeyTables, uniqueConstraintTables, foreignKeys, uniqueColumnSets, sentinelMatch };
  } catch (err) {
    return {
      ok: false,
      reason: `SQLite verification error: ${err instanceof Error ? err.message : String(err)}`,
      ...emptySchema
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Independent, layout-agnostic backend foundation verifier.
 * Runs in an isolated loopback port + temp DB path (never mutating runtime SQLite DBs)
 * and verifies Express startup, JSON /api/health, JSON 404 errors, real SQLite integrity,
 * schema tables, and sentinel record persistence across an actual process restart.
 */
export async function verifyBackendFoundation(
  options: FoundationVerificationOptions
): Promise<BackendVerificationResult> {
  const checks: BackendCheckItem[] = [];
  const diagnostics: string[] = [];
  const entry = options.entrypoint ?? discoverBackendEntrypoint(options.workspaceDir);
  if (!entry) {
    return {
      passed: false,
      executionMode: 'http-integration',
      command: 'discoverBackendEntrypoint',
      checks: [
        {
          checkId: 'server_entrypoint_found',
          passed: false,
          detail: 'No runnable backend entrypoint found under server/src, backend/src, src, or package.json.'
        }
      ],
      failedChecks: ['server_entrypoint_found: No runnable backend entrypoint found.'],
      diagnostics: ['No runnable backend entrypoint discovered.']
    };
  }

  const healthPath = options.healthPath ?? '/api/health';
  const port = await allocateFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const ownsTempDir = !options.tempDbPath && Boolean(options.requireSqliteProbe);
  const ownedDir = ownsTempDir
    ? join(os.tmpdir(), `devbridge-foundation-db-${crypto.randomUUID()}`)
    : null;
  if (ownedDir) mkdirSync(ownedDir, { recursive: true });
  const tempDbPath = options.tempDbPath ?? (ownedDir ? join(ownedDir, 'isolated.sqlite') : undefined);
  if (tempDbPath) mkdirSync(dirname(tempDbPath), { recursive: true });

  const tempDbEnv: Record<string, string> = tempDbPath
    ? {
        DB_PATH: tempDbPath,
        SQLITE_PATH: tempDbPath,
        DATABASE_PATH: tempDbPath,
        DATABASE_URL: `sqlite:${tempDbPath}`
      }
    : {};

  // Support both direct server entrypoints and Express app factory exports cleanly
  const isFactory = entry.kind === 'app-factory';
  const serverArgs = isFactory
    ? [
        '--input-type=module',
        '-e',
        `import { pathToFileURL } from 'node:url';
         const mod = await import(pathToFileURL(${JSON.stringify(entry.absolutePath)}).href);
         const maybeApp = typeof mod.createApp === 'function' ? mod.createApp() : (mod.default && typeof mod.default === 'function' && mod.default.length === 0 ? mod.default() : (mod.app || mod.default || mod));
         const rawApp = typeof maybeApp?.then === 'function' ? await maybeApp : maybeApp;
  const app = rawApp && typeof rawApp.listen !== 'function' && rawApp.app && typeof rawApp.app.listen === 'function' ? rawApp.app : rawApp;
         const port = Number(process.env.PORT || 0);
         if (app && typeof app.listen === 'function') {
           app.listen(port, '127.0.0.1', () => console.log('READY:' + port));
         } else {
           throw new Error('Exported module does not provide an HTTP app with .listen()');
         }`
      ]
    : [entry.absolutePath];

  const cfg: BackendVerificationConfig = {
    workspaceDir: options.workspaceDir,
    serverCommand: process.execPath,
    serverArgs,
    healthPath,
    startupTimeoutMs: options.startupTimeoutMs ?? 12_000,
    env: { ...tempDbEnv, ...(options.env ?? {}) }
  };

  let session1: { proc: ChildProcessWithoutNullStreams; logs: string[] } | null = null;
  let session2: { proc: ChildProcessWithoutNullStreams; logs: string[] } | null = null;
  const routeResults: ProbedRouteResult[] = [];
  let sqliteSchema: SqliteSchemaSummary | null = null;

  const routesToProbe: ExtractedRouteExpectation[] = [];
  const seenProbeRoutes = new Set<string>();
  const addProbeRoute = (method: string, routePath: string, expectJson: boolean, expectedArrayKey?: string) => {
    const m = method.toUpperCase();
    const p = routePath.trim();
    if (!p || p === healthPath) return;
    const key = `${m} ${p}`;
    if (seenProbeRoutes.has(key)) return;
    seenProbeRoutes.add(key);
    routesToProbe.push({ method: m, path: p, expectJson, ...(expectedArrayKey ? { expectedArrayKey } : {}) });
  };
  for (const r of options.extraRoutes ?? []) {
    addProbeRoute(r.method, r.path, r.expectJson !== false);
  }
  for (const req of options.assignedRequirements ?? []) {
    for (const extracted of extractHttpRoutesFromRequirement(req.text)) {
      addProbeRoute(extracted.method, extracted.path, extracted.expectJson, extracted.expectedArrayKey);
    }
  }

  // Protected Windows AppContainer path: run startup, HTTP route probes, SQLite integrity,
  // sentinel write, restart, and persistence verification ENTIRELY inside the zero-capability
  // AppContainer (never falling back to unrestricted host spawn()).
  if (options.sandbox?.enabled || options.requirePreventiveSandbox) {
    if (!options.sandbox?.enabled) {
      return {
        passed: false,
        executionMode: 'http-integration',
        command: `sandboxed node ${entry.file}`,
        checks: [
          {
            checkId: 'sandbox_backend_isolation',
            passed: false,
            detail: 'UNSUPPORTED_MANDATORY_CHECK: Preventive Windows AppContainer sandbox is required for backend HTTP verification.'
          }
        ],
        failedChecks: ['sandbox_backend_isolation: UNSUPPORTED_MANDATORY_CHECK'],
        diagnostics: ['Preventive Windows AppContainer sandbox unavailable; refusing unrestricted backend server spawn.'],
        routeResults: [],
        sqliteSchema: null
      };
    }

    const driverDir = join(os.tmpdir(), `devbridge-sbx-bv-${crypto.randomUUID()}`);
    mkdirSync(driverDir, { recursive: true });
    const dbDir = ownedDir ?? (tempDbPath ? dirname(tempDbPath) : driverDir);
    const effectiveDbPath = tempDbPath ?? join(dbDir, 'isolated.sqlite');
    const driverScriptPath = join(driverDir, 'bv-driver.mjs');
    const sentinelId = `sbx-probe-${crypto.randomUUID()}`;
    const sentinelVal = `persisted-${crypto.randomUUID()}`;

    const driverSource = `
import http from 'node:http';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const cfg = JSON.parse(process.env.DEVBRIDGE_BV_CFG || '{}');
const checks = [];
const failedChecks = [];
const routeResults = [];
const diagnostics = [];
let sqliteSchema = null;

function pushCheck(checkId, passed, detail, statusCode, contentType) {
  checks.push({ checkId, passed: Boolean(passed), detail, ...(statusCode !== undefined ? { statusCode } : {}), ...(contentType ? { contentType } : {}) });
  if (!passed) failedChecks.push(checkId + ': ' + detail);
}

async function startOne(dbPath) {
  process.env.DB_PATH = dbPath;
  process.env.SQLITE_PATH = dbPath;
  process.env.DATABASE_PATH = dbPath;
  process.env.DATABASE_URL = 'sqlite:' + dbPath;
  const mod = await import(pathToFileURL(cfg.entryAbs).href + '?v=' + Date.now() + '-' + Math.random());
  const maybeApp = typeof mod.createApp === 'function'
    ? mod.createApp()
    : (mod.default && typeof mod.default === 'function' && mod.default.length === 0 ? mod.default() : (mod.app || mod.default || mod));
  const rawApp = typeof maybeApp?.then === 'function' ? await maybeApp : maybeApp;
  const app = rawApp && typeof rawApp.listen !== 'function' && rawApp.app && typeof rawApp.app.listen === 'function' ? rawApp.app : rawApp;
  if (!app || typeof app.listen !== 'function') {
    throw new Error('Exported module does not provide an HTTP app with .listen()');
  }
  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    srv.on('error', reject);
  });
  return server;
}

async function fetchSafe(url, method = 'GET') {
  const res = await fetch(url, { method });
  const contentType = res.headers.get('content-type') || '';
  const text = await res.text();
  let json = null;
  if (contentType.toLowerCase().includes('application/json')) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  return { ok: res.ok, status: res.status, contentType, text, json };
}

function inspectDb(dbPath, opts = {}) {
  if (!fs.existsSync(dbPath) || fs.statSync(dbPath).size < 100) {
    return { ok: false, reason: 'SQLite file missing or too small.' };
  }
  const hdr = fs.readFileSync(dbPath).subarray(0, 16).toString('utf8');
  if (hdr !== 'SQLite format 3\\0') {
    return { ok: false, reason: 'Invalid SQLite magic header.' };
  }
  const db = new DatabaseSync(dbPath);
  try {
    const integ = db.prepare('PRAGMA integrity_check').get();
    if (!integ || String(integ.integrity_check || '').toLowerCase() !== 'ok') {
      return { ok: false, reason: 'PRAGMA integrity_check failed.' };
    }
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_devbridge_restart_probe' ORDER BY name").all().map((r) => String(r.name));
    const foreignKeys = [];
    const uniqueColumnSets = [];
    const foreignKeyTables = [];
    const uniqueConstraintTables = [];
    for (const tbl of tables) {
      const fks = db.prepare('PRAGMA foreign_key_list("' + tbl.replace(/"/g, '""') + '")').all();
      if (fks.length > 0) {
        foreignKeyTables.push(tbl);
        for (const fk of fks) foreignKeys.push({ fromTable: tbl.toLowerCase(), fromColumn: String(fk.from ?? '').toLowerCase(), toTable: String(fk.table ?? '').toLowerCase(), toColumn: String(fk.to ?? '').toLowerCase() });
      }
      const idxs = db.prepare('PRAGMA index_list("' + tbl.replace(/"/g, '""') + '")').all();
      let hasUnique = false;
      for (const idx of idxs) {
        if (Number(idx.unique) === 1) {
          hasUnique = true;
          const cols = db.prepare('PRAGMA index_info("' + String(idx.name).replace(/"/g, '""') + '")').all().map((c) => String(c.name)).sort();
          uniqueColumnSets.push({ table: tbl.toLowerCase(), columns: cols, origin: String(idx.origin ?? 'u') });
        }
      }
      if (hasUnique) uniqueConstraintTables.push(tbl);
    }
    if (opts.writeSentinel) {
      db.exec('CREATE TABLE IF NOT EXISTS _devbridge_restart_probe (id TEXT PRIMARY KEY, value TEXT NOT NULL);');
      db.prepare('INSERT OR REPLACE INTO _devbridge_restart_probe (id, value) VALUES (?, ?)').run(opts.writeSentinel.id, opts.writeSentinel.value);
    }
    let sentinelMatch = undefined;
    if (opts.expectSentinel) {
      const row = db.prepare('SELECT value FROM _devbridge_restart_probe WHERE id = ?').get(opts.expectSentinel.id);
      sentinelMatch = Boolean(row && row.value === opts.expectSentinel.value);
      db.exec('DROP TABLE IF EXISTS _devbridge_restart_probe;');
      if (!sentinelMatch) {
        return { ok: false, reason: 'Restart sentinel record lost or mutated.', tables, foreignKeyTables, uniqueConstraintTables, foreignKeys, uniqueColumnSets, sentinelMatch: false };
      }
    }
    return { ok: true, tables, foreignKeyTables, uniqueConstraintTables, foreignKeys, uniqueColumnSets, sentinelMatch };
  } finally {
    db.close();
  }
}

let srv1 = null;
const phase = Number(cfg.phase || 1);
let phaseState = { pid: process.pid };
try {
  if (phase === 1) {
    // 1. Initial startup in OS process #1 inside Windows AppContainer #1
    srv1 = await startOne(cfg.dbPath);
    const port1 = srv1.address().port;
    const base1 = 'http://127.0.0.1:' + port1;
    pushCheck('server_startup', true, 'Started ' + cfg.entryFile + ' (pid=' + process.pid + ') inside Windows AppContainer on loopback port ' + port1 + '.');

    // 2. Health JSON check
    const h1 = await fetchSafe(base1 + cfg.healthPath, 'GET');
    const h1Ok = h1.ok && h1.contentType.toLowerCase().includes('application/json') && h1.json !== null && !/<!doctype html|<html/i.test(h1.text);
    const h1Keys = h1.json && typeof h1.json === 'object' && !Array.isArray(h1.json) ? Object.keys(h1.json) : [];
    routeResults.push({ method: 'GET', path: cfg.healthPath, statusCode: h1.status, contentType: h1.contentType, passed: h1Ok, jsonKeys: h1Keys });
    pushCheck('api_health_json', h1Ok, h1Ok ? 'GET ' + cfg.healthPath + ' returned HTTP ' + h1.status + ' JSON inside AppContainer.' : 'GET ' + cfg.healthPath + ' did not return valid JSON (status=' + h1.status + ').', h1.status, h1.contentType);

    // 3. Extra route probes (full parity with ordinary verifier incl. expectedArrayKey)
    for (const rt of (cfg.routes || [])) {
      if (rt.method !== 'GET' && rt.method !== 'HEAD') {
        const detail = 'UNVERIFIED: Automatic probe does not safely execute mutating method ' + rt.method + ' ' + rt.path + ' without explicit fixture payload.';
        routeResults.push({ method: rt.method, path: rt.path, statusCode: 0, contentType: '', passed: false, detail });
        pushCheck('route:' + rt.method + ':' + rt.path, false, detail, 0, '');
        continue;
      }
      const r = await fetchSafe(base1 + rt.path, rt.method);
      const jsonOk = !rt.expectJson || (r.contentType.toLowerCase().includes('application/json') && r.json !== null && !/<!doctype html|<html/i.test(r.text));
      const arrayShapeOk = !rt.expectedArrayKey || Boolean(
        r.json && typeof r.json === 'object' && !Array.isArray(r.json) && Array.isArray(r.json[rt.expectedArrayKey])
      );
      const routeOk = r.ok && jsonOk && arrayShapeOk;
      const detail = routeOk
        ? 'GET ' + rt.path + ' returned HTTP ' + r.status + (rt.expectJson ? ' JSON' : '') + (rt.expectedArrayKey ? ' with "' + rt.expectedArrayKey + '" array' : '') + '.'
        : !arrayShapeOk
          ? 'GET ' + rt.path + ' returned HTTP ' + r.status + ' JSON, but missing required array property "' + rt.expectedArrayKey + '".'
          : 'GET ' + rt.path + ' failed (status=' + r.status + ', contentType=' + (r.contentType || 'none') + ').';
      const jsonKeys = r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? Object.keys(r.json) : [];
      routeResults.push({ method: rt.method, path: rt.path, statusCode: r.status, contentType: r.contentType, passed: routeOk, detail, bodyJson: r.json, jsonKeys });
      pushCheck('route:' + rt.method + ':' + rt.path, routeOk, detail, r.status, r.contentType);
    }

    // 4. Stop server 1 cleanly before writing restart sentinel
    await new Promise((res) => srv1.close(() => res()));
    srv1 = null;

    // 5. SQLite integrity + write sentinel
    if (cfg.requireSqliteProbe) {
      const pre = inspectDb(cfg.dbPath, { writeSentinel: { id: cfg.sentinelId, value: cfg.sentinelVal } });
      if (!pre.ok) {
        pushCheck('sqlite_integrity_and_schema', false, pre.reason || 'SQLite pre-restart probe failed.');
      } else {
        pushCheck('sqlite_integrity_and_schema', true, 'Real SQLite DB verified (' + pre.tables.length + ' table(s)) inside AppContainer.');
        phaseState.preOk = true;
        phaseState.preTables = pre.tables || [];
        phaseState.preForeignKeyTables = pre.foreignKeyTables || [];
        phaseState.preUniqueConstraintTables = pre.uniqueConstraintTables || [];
        phaseState.preForeignKeys = pre.foreignKeys || [];
        phaseState.preUniqueColumnSets = pre.uniqueColumnSets || [];
      }
    }
  } else {
    // Phase 2: genuinely fresh OS process & AppContainer against same disposable SQLite DB.
    srv1 = await startOne(cfg.dbPath);
    const port2 = srv1.address().port;
    const h2 = await fetchSafe('http://127.0.0.1:' + port2 + cfg.healthPath, 'GET');
    const h2Ok = h2.ok && h2.contentType.toLowerCase().includes('application/json') && h2.json !== null;
    await new Promise((res) => srv1.close(() => res()));
    srv1 = null;

    const post = inspectDb(cfg.dbPath, { expectSentinel: { id: cfg.sentinelId, value: cfg.sentinelVal } });
    const persisted = Boolean(h2Ok && post.ok && post.sentinelMatch === true);
    pushCheck('sqlite_db_persisted_restart', persisted, persisted ? 'Real SQLite DB & sentinel record persisted across fresh AppContainer OS process restart (pid=' + process.pid + ').' : ('Restart persistence failed: ' + (post.reason || 'health check failed after restart.')));
    if (post.ok || post.tables) {
      sqliteSchema = {
        integrityOk: Boolean(post.ok),
        persistedAcrossRestart: persisted,
        sentinelMatch: post.sentinelMatch === true,
        tables: post.tables || [],
        foreignKeyTables: post.foreignKeyTables || [],
        uniqueConstraintTables: post.uniqueConstraintTables || [],
        foreignKeys: post.foreignKeys || [],
        uniqueColumnSets: post.uniqueColumnSets || []
      };
    }
  }
} catch (err) {
  diagnostics.push(String(err && err.message || err));
  pushCheck('sandbox_backend_execution', false, String(err && err.message || err));
} finally {
  if (srv1) try { await new Promise((res) => srv1.close(() => res())); } catch {}
}

console.log('__DB_BV_RESULT__' + JSON.stringify({ checks, failedChecks, routeResults, diagnostics, sqliteSchema, phaseState }));
`;
    writeFileSync(driverScriptPath, driverSource, 'utf8');

    try {
      const writableDirs = Array.from(new Set([options.workspaceDir, dbDir]));
      const readonlyDirs = Array.from(new Set([driverDir, ...(options.sandbox.readonlyDirs ?? [])]));
      const baseCfg = {
        entryAbs: entry.absolutePath,
        entryFile: entry.file,
        dbPath: effectiveDbPath,
        healthPath,
        routes: routesToProbe,
        requireSqliteProbe: Boolean(options.requireSqliteProbe),
        sentinelId,
        sentinelVal
      };
      const timeoutMs = Math.max(15_000, options.startupTimeoutMs ?? 12_000);

      // Process #1: start, probe health/routes, verify SQLite & write sentinel, exit completely.
      const sb1 = await runInWindowsSandboxAsync({
        executable: process.execPath,
        args: ['--preserve-symlinks', '--preserve-symlinks-main', driverScriptPath],
        cwd: options.workspaceDir,
        writableDirs,
        readonlyDirs,
        allowNetwork: false,
        timeoutMs,
        launcherPathOverride: options.sandbox.launcherPathOverride,
        env: { DEVBRIDGE_BV_CFG: JSON.stringify({ ...baseCfg, phase: 1 }) }
      });

      const idx1 = sb1.stdout.lastIndexOf('__DB_BV_RESULT__');
      if (!sb1.ok || idx1 < 0) {
        return {
          passed: false,
          executionMode: 'http-integration',
          command: `sandboxed node ${entry.file} (AppContainer 2-process)`,
          checks: [
            {
              checkId: 'sandbox_backend_execution',
              passed: false,
              detail: `AppContainer backend verification process #1 failed: ${sb1.error ?? (sb1.stderr.slice(0, 300) || 'no result marker')}`
            }
          ],
          failedChecks: [`sandbox_backend_execution: ${sb1.error ?? 'missing result marker'}`],
          diagnostics: [sb1.stderr.slice(0, 500)],
          routeResults: [],
          sqliteSchema: null
        };
      }

      const p1 = JSON.parse(sb1.stdout.slice(idx1 + '__DB_BV_RESULT__'.length).trim()) as {
        checks: BackendCheckItem[];
        failedChecks: string[];
        routeResults: ProbedRouteResult[];
        diagnostics: string[];
        sqliteSchema: SqliteSchemaSummary | null;
        phaseState?: { pid?: number; preOk?: boolean };
      };

      const allChecks: BackendCheckItem[] = [...p1.checks];
      const allFailed: string[] = [...p1.failedChecks];
      const allRoutes: ProbedRouteResult[] = [...p1.routeResults];
      const allDiags: string[] = [...p1.diagnostics];
      let finalSchema: SqliteSchemaSummary | null = p1.sqliteSchema;

      // Process #2: fresh OS process & AppContainer profile for genuine restart persistence proof.
      if (options.requireSqliteProbe && p1.phaseState?.preOk) {
        const sb2 = await runInWindowsSandboxAsync({
          executable: process.execPath,
          args: ['--preserve-symlinks', '--preserve-symlinks-main', driverScriptPath],
          cwd: options.workspaceDir,
          writableDirs,
          readonlyDirs,
          allowNetwork: false,
          timeoutMs,
          launcherPathOverride: options.sandbox.launcherPathOverride,
          env: { DEVBRIDGE_BV_CFG: JSON.stringify({ ...baseCfg, phase: 2 }) }
        });
        const idx2 = sb2.stdout.lastIndexOf('__DB_BV_RESULT__');
        if (!sb2.ok || idx2 < 0) {
          allChecks.push({
            checkId: 'sqlite_db_persisted_restart',
            passed: false,
            detail: `AppContainer backend restart process #2 failed: ${sb2.error ?? (sb2.stderr.slice(0, 300) || 'no result marker')}`
          });
          allFailed.push(`sqlite_db_persisted_restart: ${sb2.error ?? 'missing result marker'}`);
          allDiags.push(sb2.stderr.slice(0, 500));
        } else {
          const p2 = JSON.parse(sb2.stdout.slice(idx2 + '__DB_BV_RESULT__'.length).trim()) as {
            checks: BackendCheckItem[];
            failedChecks: string[];
            diagnostics: string[];
            sqliteSchema: SqliteSchemaSummary | null;
            phaseState?: { pid?: number };
          };
          allChecks.push(...p2.checks);
          allFailed.push(...p2.failedChecks);
          allDiags.push(...p2.diagnostics);
          finalSchema = p2.sqliteSchema;

          const sid1 = sb1.appContainerSid ?? '';
          const sid2 = sb2.appContainerSid ?? '';
          const pid1 = Number(p1.phaseState?.pid ?? 0);
          const pid2 = Number(p2.phaseState?.pid ?? 0);
          const distinct = Boolean(sid1 && sid2 && sid1 !== sid2 && pid1 > 0 && pid2 > 0 && pid1 !== pid2);
          allChecks.push({
            checkId: 'independent_restart_process_identity',
            passed: distinct,
            detail: distinct
              ? `Verified two independent AppContainer OS processes (p1 pid=${pid1} sid=${sid1}, p2 pid=${pid2} sid=${sid2}).`
              : `Process identity isolation failed (p1 pid=${pid1} sid=${sid1}, p2 pid=${pid2} sid=${sid2}).`
          });
          if (!distinct) allFailed.push('independent_restart_process_identity: Foundation server lifecycle did not execute in two distinct OS processes.');
        }
      }

      return {
        passed: allFailed.length === 0 && allChecks.length > 0,
        executionMode: 'http-integration',
        command: `sandboxed node ${entry.file} (AppContainer 2-process)`,
        checks: allChecks,
        failedChecks: allFailed,
        diagnostics: allDiags,
        routeResults: allRoutes,
        sqliteSchema: finalSchema
      };
    } finally {
      try { rmSync(driverDir, { recursive: true, force: true }); } catch { /* ignore */ }
      if (ownedDir) {
        try { rmSync(ownedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  try {
    session1 = await startIsolatedServer(cfg, port);
    checks.push({
      checkId: 'server_startup',
      passed: true,
      detail: `Started ${entry.file} on isolated loopback port ${port}.`
    });

    // 1. GET /api/health returns JSON (never HTML SPA fallback)
    const healthRes = await fetchJsonSafe(`${baseUrl}${healthPath}`);
    const healthIsJson =
      healthRes.ok &&
      healthRes.contentType.toLowerCase().includes('application/json') &&
      healthRes.json !== null &&
      !/<!doctype html|<html/i.test(healthRes.text);
    checks.push({
      checkId: 'api_health_json',
      passed: healthIsJson,
      statusCode: healthRes.status,
      contentType: healthRes.contentType,
      detail: healthIsJson
        ? `GET ${healthPath} returned HTTP ${healthRes.status} JSON.`
        : `GET ${healthPath} failed JSON check (status=${healthRes.status}, contentType=${healthRes.contentType}).`
    });
    routeResults.push({
      method: 'GET',
      path: healthPath,
      statusCode: healthRes.status,
      contentType: healthRes.contentType,
      passed: healthIsJson,
      detail: healthIsJson
        ? `GET ${healthPath} returned HTTP ${healthRes.status} JSON.`
        : `GET ${healthPath} failed JSON check (status=${healthRes.status}, contentType=${healthRes.contentType}).`
    });

    // 1b. Probe explicitly assigned HTTP routes (e.g. GET /api/orders)
    for (const probe of routesToProbe) {
      if (probe.method !== 'GET') {
        routeResults.push({
          method: probe.method,
          path: probe.path,
          statusCode: 0,
          contentType: '',
          passed: false,
          detail: `UNVERIFIED: Automatic probe does not safely execute mutating method ${probe.method} ${probe.path} without explicit fixture payload.`
        });
        continue;
      }
      const res = await fetchJsonSafe(`${baseUrl}${probe.path}`);
      const jsonOk = !probe.expectJson || (res.contentType.toLowerCase().includes('application/json') && res.json !== null && !/<!doctype html|<html/i.test(res.text));
      const arrayShapeOk =
        !probe.expectedArrayKey ||
        Boolean(
          res.json &&
            typeof res.json === 'object' &&
            !Array.isArray(res.json) &&
            Array.isArray((res.json as Record<string, unknown>)[probe.expectedArrayKey])
        );
      const routeOk = res.ok && jsonOk && arrayShapeOk;
      const detail = routeOk
        ? `GET ${probe.path} returned HTTP ${res.status}${probe.expectJson ? ' JSON' : ''}${probe.expectedArrayKey ? ` with "${probe.expectedArrayKey}" array` : ''}.`
        : !arrayShapeOk
          ? `GET ${probe.path} returned HTTP ${res.status} JSON, but missing required array property "${probe.expectedArrayKey}".`
          : `GET ${probe.path} failed (status=${res.status}, contentType=${res.contentType || 'none'}).`;
      routeResults.push({
        method: probe.method,
        path: probe.path,
        statusCode: res.status,
        contentType: res.contentType,
        passed: routeOk,
        detail,
        bodyJson: res.json
      });
      checks.push({
        checkId: `route:${probe.method}:${probe.path}`,
        passed: routeOk,
        statusCode: res.status,
        contentType: res.contentType,
        detail
      });
    }

    // 2. Consistent JSON 404 error response on unknown /api route
    const errRes = await fetchJsonSafe(`${baseUrl}/api/__devbridge_nonexistent_route__`);
    const errIsJson =
      errRes.status >= 400 &&
      errRes.status < 500 &&
      errRes.contentType.toLowerCase().includes('application/json') &&
      !/<!doctype html|<html/i.test(errRes.text);
    checks.push({
      checkId: 'json_error_responses',
      passed: errIsJson,
      statusCode: errRes.status,
      contentType: errRes.contentType,
      detail: errIsJson
        ? `Unknown API route returned JSON HTTP ${errRes.status}.`
        : `Unknown API route did not return JSON 4xx (status=${errRes.status}, contentType=${errRes.contentType}).`
    });

    // 3. Real SQLite integrity + schema + sentinel write BEFORE restart
    const sentinel = {
      id: `probe-${crypto.randomUUID()}`,
      value: `devbridge-persist-${crypto.randomUUID()}`
    };
    let preDb: SqliteIntegrityResult | null = null;
    if (tempDbPath) {
      preDb = inspectSqliteDatabase(tempDbPath, { writeSentinel: sentinel });
      const schemaOk = preDb.ok && preDb.tables.length > 0;
      checks.push({
        checkId: 'sqlite_integrity_and_schema',
        passed: schemaOk,
        detail: !preDb.ok
          ? preDb.reason
          : preDb.tables.length > 0
            ? `SQLite PRAGMA integrity_check passed with ${preDb.tables.length} table(s): ${preDb.tables.join(', ')}.`
            : 'SQLite database is valid but contains zero application tables (empty schema rejected).'
      });
    }

    // 4. Process restart verification (confirm clean shutdown & restart serving JSON health!)
    await stopIsolatedServer(session1.proc);
    session1 = null;

    const port2 = await allocateFreePort();
    session2 = await startIsolatedServer(cfg, port2);
    const restartHealth = await fetchJsonSafe(`http://127.0.0.1:${port2}${healthPath}`);
    const restartOk =
      restartHealth.ok &&
      restartHealth.contentType.toLowerCase().includes('application/json') &&
      restartHealth.json !== null;
    checks.push({
      checkId: 'process_restart_health',
      passed: restartOk,
      statusCode: restartHealth.status,
      contentType: restartHealth.contentType,
      detail: restartOk
        ? `Restarted ${entry.file} on port ${port2} and verified healthy JSON response.`
        : `Server failed health check after restart (status=${restartHealth.status}).`
    });

    // 5. Real SQLite persistence readback AFTER process restart (rejects plain text, corrupt, empty, wiped DBs!)
    if (tempDbPath) {
      if (!preDb || !preDb.ok) {
        sqliteSchema = {
          tables: [],
          foreignKeyTables: [],
          uniqueConstraintTables: [],
          foreignKeys: [],
          uniqueColumnSets: [],
          integrityOk: false,
          persistedAcrossRestart: false
        };
        checks.push({
          checkId: 'sqlite_db_persisted_restart',
          passed: false,
          detail: preDb?.reason || 'Pre-restart SQLite integrity verification failed.'
        });
      } else {
        const postDb = inspectSqliteDatabase(tempDbPath, {
          expectSentinel: sentinel,
          cleanupSentinel: true
        });
        const persistedOk = postDb.ok && postDb.tables.length > 0 && postDb.sentinelMatch === true;
        sqliteSchema = {
          tables: postDb.tables,
          foreignKeyTables: postDb.foreignKeyTables,
          uniqueConstraintTables: postDb.uniqueConstraintTables,
          foreignKeys: postDb.foreignKeys,
          uniqueColumnSets: postDb.uniqueColumnSets,
          integrityOk: postDb.ok,
          persistedAcrossRestart: persistedOk
        };
        checks.push({
          checkId: 'sqlite_db_persisted_restart',
          passed: persistedOk,
          detail: persistedOk
            ? `Real SQLite DB verified post-restart (integrity=ok, tables=${postDb.tables.length}, fkTables=${postDb.foreignKeyTables.length}, sentinel row preserved).`
            : postDb.reason || 'SQLite database lost tables or sentinel row across restart.'
        });
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    diagnostics.push(msg);
    checks.push({
      checkId: 'server_startup',
      passed: false,
      detail: msg
    });
  } finally {
    if (session1) await stopIsolatedServer(session1.proc);
    if (session2) await stopIsolatedServer(session2.proc);
    if (ownedDir) {
      try {
        rmSync(ownedDir, { recursive: true, force: true });
      } catch {
        // best-effort temp cleanup
      }
    }
  }

  const failedChecks = checks.filter((c) => !c.passed).map((c) => `${c.checkId}: ${c.detail}`);
  return {
    passed: failedChecks.length === 0,
    executionMode: 'http-integration',
    command: `${cfg.serverCommand} ${entry.file}`,
    checks,
    failedChecks,
    diagnostics,
    routeResults,
    sqliteSchema
  };
}

