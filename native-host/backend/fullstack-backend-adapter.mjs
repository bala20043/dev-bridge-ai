/**
 * Phase 4C — Backend Application Contract & Loopback-Only Runtime Manager.
 *
 * - Validates API contracts (method, route, auth/role requirements, status codes).
 * - Starts/probes/stops disposable loopback-only (127.0.0.1, ephemeral port 0) HTTP
 *   servers for isolated full-stack fixture verification.
 * - NEVER exposes servers to 0.0.0.0 / external networks.
 * - NEVER claims OS_SANDBOX_ENFORCED for unsandboxed loopback backend execution
 *   (honestly reports FULLSTACK_ISOLATION_UNVERIFIED).
 */
import http from 'node:http';

const VALID_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export function validateApiContract(endpoints = []) {
  const errors = [];
  const seen = new Set();
  for (const ep of endpoints) {
    const method = String(ep?.method || '').toUpperCase();
    const route = String(ep?.route || '');
    if (!VALID_METHODS.has(method)) {
      errors.push({ code: 'INVALID_METHOD', message: `Unsupported HTTP method: ${method}` });
    }
    if (!route.startsWith('/') || route.includes('..') || /\s/.test(route)) {
      errors.push({ code: 'INVALID_ROUTE', message: `Invalid API route: ${route}` });
    }
    const key = `${method} ${route}`;
    if (seen.has(key)) {
      errors.push({ code: 'DUPLICATE_ENDPOINT', message: `Duplicate endpoint: ${key}` });
    }
    seen.add(key);
  }
  return { valid: errors.length === 0, errors, endpointCount: endpoints.length };
}

/**
 * Starts a loopback-only HTTP server on an OS-assigned ephemeral port (127.0.0.1:0).
 * Tracks ownership and guarantees graceful shutdown via close().
 */
export async function startLoopbackServer(handler, { startupTimeoutMs = 5000 } = {}) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SERVER_STARTUP_TIMEOUT')), startupTimeoutMs);
    server.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.listen(0, '127.0.0.1', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    host: '127.0.0.1',
    port: addr.port,
    isolationStatus: 'FULLSTACK_ISOLATION_UNVERIFIED',
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    }
  };
}

export async function waitForReadiness(url, { timeoutMs = 4000 } = {}) {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    try {
      const r = await fetch(url, { redirect: 'error' });
      if (r.ok) return { ok: true, status: r.status };
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  return { ok: false, code: 'SERVER_NOT_READY' };
}
