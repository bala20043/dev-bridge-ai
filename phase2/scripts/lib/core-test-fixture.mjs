import { DevBridgeCore } from '../../dist/src/core/devbridge-core.js';
import { NativeActionRouter } from '../../dist/src/transports/native-messaging/action-router.js';

const VIRTUAL_HOST = 'devbridge-core.test';
const VIRTUAL_URL = `http://${VIRTUAL_HOST}`;

const ROUTE_TO_ACTION = {
  'GET /v1/health': 'health.get',
  'GET /v1/status': 'status.get',
  'POST /v1/pairing/challenge': 'pairing.challenge',
  'POST /v1/pairing/verify': 'pairing.verify',
  'POST /v1/pairing/revoke': 'pairing.revoke',
  'GET /v1/connections/status': 'connections.status',
  'POST /v1/connections/disconnect': 'connections.disconnect',
  'POST /v1/connections/connect': 'connections.connect',
  'GET /v1/connections/verify': 'connections.verify',
  'POST /v1/workspace/validate': 'workspace.validate',
  'POST /v1/workspace/browse': 'workspace.browse',
  'POST /v1/workspace/authorize': 'workspace.authorize',
  'POST /v1/project/lifecycle': 'project.lifecycle',
  'POST /v1/project/orchestrate': 'project.orchestrate',
  'POST /v1/project/cancel': 'project.cancel',
  'GET /v1/project/logs': 'project.logs',
  'GET /v1/project/progress': 'project.progress',
  'GET /v1/project/legacy-audit': 'project.legacy_audit',
  'POST /v1/approval/consume': 'approval.consume',
  'POST /v1/recovery/run': 'recovery.run',
  'POST /v1/task/recovery/preflight': 'task.recovery.preflight',
  'POST /v1/task/recovery/authorize': 'task.recovery.authorize',
  'POST /v1/task/recovery/cancel': 'task.recovery.cancel'
};

function getHeader(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (typeof headers.get === 'function') {
    const v = headers.get(name) ?? headers.get(target);
    return v === null ? undefined : String(v);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined && v !== null) {
      return String(v);
    }
  }
  return undefined;
}

const activeFixtures = new Map();

function installVirtualFetchHook() {
  if (globalThis.__devbridgeVirtualFetchInstalled) return;
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.__devbridgeVirtualFetchInstalled = true;
  globalThis.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input?.url || '';
    for (const [baseUrl, fixture] of activeFixtures.entries()) {
      if (rawUrl.startsWith(baseUrl)) {
        return fixture.handleVirtualRequest(rawUrl, init);
      }
    }
    return realFetch(input, init);
  };
}

let fixtureCounter = 0;

/**
 * TEST-ONLY in-memory fixture wrapping the real DevBridgeCore + NativeActionRouter.
 * Zero HTTP servers, zero TCP listeners, zero localhost ports.
 * Enables migrating all legacy route-oriented regression tests directly onto DevBridgeCore.
 */
export class CoreTestFixture {
  constructor(options = {}) {
    this.core = new DevBridgeCore({
      ...options,
      transport: options.transport ?? 'native-messaging'
    });
    this.router = new NativeActionRouter({ core: this.core });
    fixtureCounter += 1;
    this.virtualUrl = `${VIRTUAL_URL}/__fx_${fixtureCounter}`;
    this.started = false;
  }

  getAddress() {
    return {
      host: VIRTUAL_HOST,
      port: 0,
      url: this.virtualUrl
    };
  }

  async start() {
    if (this.started) return this.getAddress();
    this.started = true;
    this.core.start({ runMigration: false });
    installVirtualFetchHook();
    activeFixtures.set(this.virtualUrl, this);
    return this.getAddress();
  }

  async stop() {
    if (!this.started) return;
    this.started = false;
    activeFixtures.delete(this.virtualUrl);
    this.router.dispose();
    this.core.stop();
  }

  registerActiveProcess(userId, projectId, proc) {
    return this.core.registerActiveProcess(userId, projectId, proc);
  }

  terminateProjectProcesses(userId, projectId) {
    return this.core.terminateProjectProcesses(userId, projectId);
  }

  checkExecutionReadiness(userId, options) {
    return this.core.checkExecutionReadiness(userId, options);
  }

  verifyProviderRespectingPreference(provider, userId, options) {
    return this.core.verifyProviderRespectingPreference(provider, userId, options);
  }

  dispatch(action, params = {}, auth = { transport: 'native-messaging' }) {
    return this.core.dispatch(action, params, auth);
  }

  async sendNative(envelope) {
    return this.router.handle({
      protocolVersion: '1.0',
      type: envelope.type || 'request',
      id: envelope.id || `nm-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      action: envelope.action,
      params: envelope.params || {},
      auth: envelope.auth || {},
      timeoutMs: envelope.timeoutMs
    });
  }

  async handleVirtualRequest(rawUrl, init = {}) {
    const method = String(init.method || 'GET').toUpperCase();
    const rel = rawUrl.slice(this.virtualUrl.length) || '/';
    const parsedUrl = new URL(rel, VIRTUAL_URL);
    const routeKey = `${method} ${parsedUrl.pathname}`;
    const origin = getHeader(init.headers, 'origin');

    if (method === 'OPTIONS') {
      return new Response('', { status: 204 });
    }

    const action = ROUTE_TO_ACTION[routeKey];
    if (!action) {
      return new Response(JSON.stringify({ ok: false, code: 'NOT_FOUND' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Parse query params + JSON body
    const params = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      params[k] = v === 'true' ? true : v === 'false' ? false : v;
    }
    if (init.body && typeof init.body === 'string' && init.body.trim()) {
      try {
        const bodyObj = JSON.parse(init.body);
        if (bodyObj && typeof bodyObj === 'object' && !Array.isArray(bodyObj)) {
          Object.assign(params, bodyObj);
        }
      } catch {
        return new Response(JSON.stringify({ ok: false, code: 'INVALID_JSON', message: 'Invalid JSON.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    const pairingToken = getHeader(init.headers, 'x-devbridge-pairing');
    const nonce = getHeader(init.headers, 'x-devbridge-nonce');
    const tsRaw = getHeader(init.headers, 'x-devbridge-timestamp');
    const timestamp = tsRaw !== undefined ? Number(tsRaw) : undefined;
    const authorization = getHeader(init.headers, 'authorization');

    // Preserve strict pairing-header requirement when legacy test hits protected route with no pairing header
    const unauthenticatedRoutes = new Set(['health.get']);
    const prePairingRoutes = new Set(['pairing.challenge', 'pairing.verify']);
    if (!unauthenticatedRoutes.has(action) && !prePairingRoutes.has(action) && !pairingToken) {
      // Allow tests without pairing headers only if calling directly via dispatch/sendNative;
      // legacy HTTP-style requests omitting X-DevBridge-Pairing expect 401 PAIRING_HEADERS_REQUIRED.
      if (!init.__allowNativeWithoutPairing) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'PAIRING_HEADERS_REQUIRED',
            message: 'Missing pairing token, nonce, or timestamp headers.'
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    const res = await this.core.dispatch(action, params, {
      transport: 'native-messaging',
      authorization,
      origin,
      pairingToken,
      nonce,
      timestamp
    });

    return new Response(JSON.stringify(res.body), {
      status: res.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  }
}

