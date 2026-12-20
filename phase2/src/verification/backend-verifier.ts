import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, relative } from 'node:path';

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
  startupTimeoutMs?: number;
}

export interface BackendVerificationResult {
  passed: boolean;
  executionMode: 'http-integration';
  command: string;
  checks: BackendCheckItem[];
  failedChecks: string[];
  diagnostics: string[];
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

/**
 * Runs an independent HTTP + process-restart + concurrency + RBAC verification against an isolated backend process.
 */
export async function verifyRealBackendService(
  cfg: BackendVerificationConfig
): Promise<BackendVerificationResult> {
  const checks: BackendCheckItem[] = [];
  const diagnostics: string[] = [];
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
    const createdOrderId = orderRes1.json?.order?.id ?? orderRes1.json?.id ?? '';
    const serverTotal = Number(orderRes1.json?.order?.total ?? orderRes1.json?.total ?? 0);
    const expectedMinTotal = Number(targetBefore?.price ?? 1) * buyQty;
    const dupOrderId = orderRes2.json?.order?.id ?? orderRes2.json?.id ?? '';
    const duplicateProtected =
      orderRes1.ok &&
      Boolean(createdOrderId) &&
      (orderRes2.status === 409 || dupOrderId === createdOrderId);

    checks.push({
      checkId: 'order_server_total_and_idempotency',
      passed:
        orderRes1.ok &&
        orderRes1.status !== 404 &&
        serverTotal >= expectedMinTotal &&
        duplicateProtected,
      statusCode: orderRes1.status,
      detail: `Order POST status=${orderRes1.status}, serverTotal=${serverTotal}, expected>=${expectedMinTotal}, idempotencySafe=${duplicateProtected}.`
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
        Number.isFinite(stockAfter) &&
        stockBefore > 0 &&
        stockAfter === expectedStockAfter,
      statusCode: orderReadBack.status,
      detail: `After restart: orderReadBack=${orderReadBack.status}, stock ${stockBefore} -> ${stockAfter} (expected ${expectedStockAfter}).`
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
}

/**
 * Independent, layout-agnostic backend foundation verifier.
 * Runs in an isolated loopback port + temp DB path (never mutating runtime SQLite DBs)
 * and verifies Express startup, JSON /api/health, JSON 404 errors, and restart persistence.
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
  const tempDbEnv: Record<string, string> = options.tempDbPath
    ? {
        DB_PATH: options.tempDbPath,
        SQLITE_PATH: options.tempDbPath,
        DATABASE_PATH: options.tempDbPath,
        DATABASE_URL: `sqlite:${options.tempDbPath}`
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
         const app = typeof maybeApp?.then === 'function' ? await maybeApp : maybeApp;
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

    // 3. Process restart verification (confirm clean shutdown & restart serving JSON health!)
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

    // 4. Temp SQLite file existence/non-empty check when tempDbPath supplied
    if (options.tempDbPath) {
      const dbPersisted = existsSync(options.tempDbPath) && statSync(options.tempDbPath).size > 0;
      checks.push({
        checkId: 'sqlite_db_persisted_restart',
        passed: dbPersisted,
        detail: dbPersisted
          ? `Isolated SQLite DB initialized and persisted across restart (${statSync(options.tempDbPath).size} bytes).`
          : `Isolated SQLite DB file was not created at ${options.tempDbPath}.`
      });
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
  }

  const failedChecks = checks.filter((c) => !c.passed).map((c) => `${c.checkId}: ${c.detail}`);
  return {
    passed: failedChecks.length === 0,
    executionMode: 'http-integration',
    command: `${cfg.serverCommand} ${entry.file}`,
    checks,
    failedChecks,
    diagnostics
  };
}

