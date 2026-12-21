import { reviewFixture } from './atomic-review-fixture.mjs';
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

const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
let activeBridgeForVm = null;

function makeNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    className: '',
    dataset: {},
    children: [],
    attrs: {},
    listeners: {},
    value: '',
    checked: false,
    disabled: false,
    textContent: '',
    classList: {
      set: new Set(),
      add: (c) => node.classList.set.add(c),
      remove: (c) => node.classList.set.delete(c),
      contains: (c) => node.classList.set.has(c)
    },
    setAttribute(k, v) {
      if (k === 'disabled') this.disabled = true;
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k];
    },
    addEventListener(ev, fn) {
      (this.listeners[ev] ||= []).push(fn);
    },
    appendChild(c) {
      if (c) this.children.push(c);
      return c;
    },
    removeChild(c) {
      this.children = this.children.filter((x) => x !== c);
    },
    focus() {},
    get firstChild() {
      return this.children[0] || null;
    }
  };
  return node;
}

function findAll(root, pred) {
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (pred(n)) out.push(n);
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  walk(root);
  return out;
}

function extractText(root) {
  const parts = [];
  const walk = (n) => {
    if (!n) return;
    if (typeof n === 'string') {
      parts.push(n);
      return;
    }
    if (n.nodeType === 3) {
      if (n.textContent) parts.push(n.textContent);
      return;
    }
    if (n.textContent && (!n.children || n.children.length === 0)) parts.push(n.textContent);
    if (Array.isArray(n.children)) n.children.forEach(walk);
  };
  walk(root);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function createPersistentStorageMap() {
  const map = new Map();
  return {
    map,
    api: {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k)
    }
  };
}

function createExtensionVm({ bridgeUrl, storageMap, dbFetch, initialHash = '#connections' }) {
  const appRoot = makeNode('div');
  const popupDom = {
    'popup-plan-badge': makeNode('span'),
    'popup-auth-status': makeNode('span'),
    'popup-bridge-status': makeNode('span'),
    'popup-chatgpt-status': makeNode('span'),
    'popup-antigravity-status': makeNode('span'),
    'popup-project-title': makeNode('h1'),
    'popup-project-subtitle': makeNode('p'),
    'popup-project-badge': makeNode('span'),
    'popup-progress-label': makeNode('strong'),
    'popup-progress-fill': makeNode('div'),
    'popup-progress-bar-wrap': makeNode('div'),
    'popup-tokens-remaining': makeNode('div'),
    'popup-tokens-note': makeNode('span'),
    'btn-open-workspace': makeNode('button'),
    'btn-create-project': makeNode('button'),
    'btn-upgrade-premium': makeNode('button')
  };

  let domLoadedHandlers = [];
  const doc = {
    documentElement: makeNode('html'),
    body: makeNode('body'),
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: (id) => (id === 'app-root' ? appRoot : popupDom[id] || null),
    querySelector: () => null,
    addEventListener: (ev, fn) => {
      if (ev === 'DOMContentLoaded') domLoadedHandlers.push(fn);
    }
  };

  const sandbox = {
    window: null,
    document: doc,
    location: { hash: initialHash },
    scrollTo: () => {},
    addEventListener: () => {},
    matchMedia: () => ({ matches: false }),
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    localStorage: storageMap.api,
    fetch: async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith(bridgeUrl)) {
        return globalThis.fetch(url, {
          ...init,
          headers: { ...(init.headers || {}), Origin: EXT_ORIGIN }
        });
      }
      return dbFetch(url, init);
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/validation.js',
    'extension/js/state.js',
    'extension/js/ui.js',
    'extension/components/sidebar.js',
    'extension/components/header.js',
    'extension/js/services/native-messaging-service.js',
    'extension/js/services/backend-service.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js',
    'extension/js/services/token-service.js',
    'extension/js/services/project-service.js',
    'extension/pages/login.js',
    'extension/pages/home.js',
    'extension/pages/connections.js',
    'extension/pages/create-project.js',
    'extension/pages/project-workspace.js',
    'extension/pages/usage-upgrade.js',
    'extension/pages/projects.js',
    'extension/js/router.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox);
  }
  sandbox.DevBridge.NativeMessagingService.setTransportForTests((env) =>
    activeBridgeForVm ? activeBridgeForVm.sendNative({ ...env, auth: { ...(env.auth || {}), origin: EXT_ORIGIN } }) : { ok: false, status: 503, body: { ok: false, code: 'HOST_DISCONNECTED', message: 'Backend disconnected' } }
  );
  return { sandbox, appRoot, popupDom, doc, fireDomLoaded: async () => { for (const h of domLoadedHandlers) await h(); } };
}

function createPopupVm({ bridgeUrl, storageMap, dbFetch }) {
  const popupDom = {
    'popup-plan-badge': makeNode('span'),
    'popup-auth-status': makeNode('span'),
    'popup-bridge-status': makeNode('span'),
    'popup-chatgpt-status': makeNode('span'),
    'popup-antigravity-status': makeNode('span'),
    'popup-project-title': makeNode('h1'),
    'popup-project-subtitle': makeNode('p'),
    'popup-project-badge': makeNode('span'),
    'popup-progress-label': makeNode('strong'),
    'popup-progress-fill': makeNode('div'),
    'popup-progress-bar-wrap': makeNode('div'),
    'popup-tokens-remaining': makeNode('div'),
    'popup-tokens-note': makeNode('span'),
    'btn-open-workspace': makeNode('button'),
    'btn-create-project': makeNode('button'),
    'btn-upgrade-premium': makeNode('button')
  };
  let domHandlers = [];
  const sandbox = {
    window: null,
    document: {
      createElement: (t) => makeNode(t),
      createElementNS: (_ns, t) => makeNode(t),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
      getElementById: (id) => popupDom[id] || null,
      addEventListener: (ev, fn) => {
        if (ev === 'DOMContentLoaded') domHandlers.push(fn);
      }
    },
    open: () => {},
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
    setTimeout,
    clearTimeout,
    localStorage: storageMap.api,
    fetch: async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith(bridgeUrl)) {
        return globalThis.fetch(url, {
          ...init,
          headers: { ...(init.headers || {}), Origin: EXT_ORIGIN }
        });
      }
      return dbFetch(url, init);
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/state.js',
    'extension/js/ui.js',
    'extension/js/services/native-messaging-service.js',
    'extension/js/services/backend-service.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js',
    'extension/js/popup.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), sandbox);
  }
  sandbox.DevBridge.NativeMessagingService.setTransportForTests((env) =>
    activeBridgeForVm ? activeBridgeForVm.sendNative({ ...env, auth: { ...(env.auth || {}), origin: EXT_ORIGIN } }) : { ok: false, status: 503, body: { ok: false, code: 'HOST_DISCONNECTED', message: 'Backend disconnected' } }
  );
  return {
    sandbox,
    popupDom,
    openPopup: async () => {
      for (const h of domHandlers) await h();
      await new Promise((r) => setTimeout(r, 120));
    }
  };
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-conn-life-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const wsDir = path.join(allowedRoot, 'proj-life');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(wsDir, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

let bridgeRefForAdapters = null;
try {
  // Mutable live hardware state & backend DB simulator
  let chatgptLiveOk = true;
  let chatgptAuthExpired = false;
  let antigravityLiveOk = true;
  let plannerCalls = 0;
  let workerCalls = 0;
  let reviewerCalls = 0;
  let workerHoldResolve = null;

  const db = {
    walletBalance: 97200,
    debitKeys: new Set(),
    debits: [],
    projects: [
      {
        id: 'prj-life-1',
        project_key: 'PRJ-LIFE-1',
        owner_id: 'user-conn-life',
        name: 'Lifecycle Guard App',
        description: 'Verify manual disconnect, pause on disconnect, and safe resume.',
        requirements: ['Auth', 'Tasks'],
        approved_workspace_ref: wsDir,
        status: 'ACTIVE',
        version: 1,
        target_duration_minutes: 60,
        elapsed_seconds: 0,
        last_started_at: null,
        local_workspace_verified: true,
        created_at: '2026-12-06T00:00:00Z',
        updated_at: '2026-12-06T00:00:00Z'
      }
    ],
    planningRequests: [
      {
        id: 'preq-life-1',
        project_id: 'prj-life-1',
        owner_id: 'user-conn-life',
        goal_summary: 'Build two independent tasks cleanly.',
        status: 'PENDING',
        created_at: '2026-12-06T00:00:01Z',
        updated_at: '2026-12-06T00:00:01Z'
      }
    ],
    plans: [],
    tasks: [],
    reports: [],
    reviews: [],
    events: []
  };

  const backendFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const reviewResponse = await reviewFixture(db, u, method, body, backendFetch);
    if (reviewResponse) return reviewResponse;

    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'user-conn-life', email: 'builder@example.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/register_active_session')) {
      return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/release_active_session')) {
      return new Response(JSON.stringify(true), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/create_project_safe')) {
      throw new Error('create_project_safe must NOT be called during blocked starts!');
    }
    if (u.includes('/rest/v1/token_wallets')) {
      return new Response(JSON.stringify([{ user_id: 'user-conn-life', balance: db.walletBalance, lifetime_consumed: 100000 - db.walletBalance }]), { status: 200 });
    }
    if (u.includes('/rest/v1/token_ledger')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.includes('/rest/v1/approval_requests')) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/debit_project_credits_safe')) {
      if (db.debitKeys.has(body.p_idempotency_key)) {
        return new Response(JSON.stringify({ ok: true, debited: 0, balance: db.walletBalance }), { status: 200 });
      }
      db.debitKeys.add(body.p_idempotency_key);
      db.walletBalance -= ({plan:500,work:1500,review:300})[body.p_stage];
      db.debits.push(body);
      return new Response(JSON.stringify({ ok: true, debited: ({plan:500,work:1500,review:300})[body.p_stage], balance: db.walletBalance }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && method === 'GET') {
      let rows = db.projects;
      if (u.includes('status=eq.RUNNING')) {
        rows = rows.filter((p) => p.status === 'RUNNING');
      }
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && method === 'PATCH') {
      const p = db.projects[0];
      if (u.includes('status=eq.RUNNING') && p.status !== 'RUNNING') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (body && body.status) p.status = body.status;
      if (body && typeof body.elapsed_seconds === 'number') p.elapsed_seconds = body.elapsed_seconds;
      p.last_started_at = p.status === 'RUNNING' ? new Date().toISOString() : null;
      p.version += 1;
      return new Response(JSON.stringify([p]), { status: 200 });
    }
    if (u.includes('/rest/v1/planning_requests') && method === 'GET') {
      return new Response(JSON.stringify(db.planningRequests), { status: 200 });
    }
    if (u.includes('/rest/v1/planning_requests') && method === 'PATCH') {
      const r = db.planningRequests[0];
      if (u.includes('status=eq.PENDING') && r.status !== 'PENDING') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      Object.assign(r, body);
      return new Response(JSON.stringify([r]), { status: 200 });
    }
    if (u.includes('/rest/v1/plans') && method === 'GET') {
      return new Response(JSON.stringify(db.plans), { status: 200 });
    }
    if (u.includes('/rest/v1/plans') && method === 'POST') {
      const row = { id: `plan-${db.plans.length + 1}`, ...body };
      db.plans.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (u.includes('/rest/v1/tasks') && method === 'GET') {
      let rows = db.tasks;
      const idM = u.match(/(?:^|[?&])id=eq\.([^&]+)/);
      if (idM) rows = rows.filter((t) => t.id === decodeURIComponent(idM[1]));
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks') && method === 'POST') {
      if (!db.tasks.some((t) => t.task_key === body.task_key)) {
        db.tasks.push({ id: `task-${body.task_key}`, attempt_number: 0, version: 1, ...body });
      }
      return new Response(JSON.stringify([db.tasks[db.tasks.length - 1]]), { status: 201 });
    }
    if (u.includes('/rest/v1/tasks') && method === 'PATCH') {
      const idM = u.match(/(?:^|[?&])id=eq\.([^&]+)/);
      const t = db.tasks.find((x) => x.id === decodeURIComponent(idM[1]));
      if (!t) return new Response(JSON.stringify([]), { status: 200 });
      if (body.status === 'CLAIMED' && t.status !== 'READY') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      Object.assign(t, body);
      t.version += 1;
      return new Response(JSON.stringify([t]), { status: 200 });
    }
    if (u.includes('/rest/v1/reports') && method === 'GET') {
      const tM = u.match(/task_id=eq\.([^&]+)/);
      let rows = db.reports;
      if (tM) rows = rows.filter((r) => r.task_id === decodeURIComponent(tM[1]));
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (u.includes('/rest/v1/reports') && method === 'POST') {
      const row = { id: `rep-${db.reports.length + 1}`, submitted_at: new Date().toISOString(), ...body };
      db.reports.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (u.includes('/rest/v1/reviews') && method === 'GET') {
      const tM = u.match(/task_id=eq\.([^&]+)/);
      let rows = db.reviews;
      if (tM) rows = rows.filter((r) => r.task_id === decodeURIComponent(tM[1]));
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (u.includes('/rest/v1/reviews') && method === 'POST') {
      const row = { id: `rev-${db.reviews.length + 1}`, created_at: new Date().toISOString(), ...body };
      db.reviews.push(row);
      return new Response(JSON.stringify([row]), { status: 201 });
    }
    if (u.includes('/rest/v1/communication_events') && method === 'POST') {
      db.events.unshift({ id: `ev-${db.events.length + 1}`, created_at: new Date().toISOString(), ...body });
      return new Response(JSON.stringify([db.events[0]]), { status: 201 });
    }
    if (u.includes('/rest/v1/communication_events') && method === 'GET') {
      return new Response(JSON.stringify(db.events), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const adapters = {
    async runPlanner() {
      plannerCalls += 1;
      return {
        planKey: 'PLAN-LIFE-1',
        title: 'Lifecycle Plan',
        summary: 'Single task followed by review.',
        creditsUsed: 500,
        tasks: [
          {
            taskKey: 'TSK-1',
            title: 'Implement core module',
            instructions: 'Write artifact file and test it.',
            parallelSafe: false
          }
        ]
      };
    },
    async runWorker(ctx) {
      workerCalls += 1;
      // Hold on attempt 1 ONLY when workerHoldResolve is set so we can simulate mid-execution manual disconnect!
      if (workerHoldResolve) {
        const resolver = workerHoldResolve;
        workerHoldResolve = null;
        await new Promise((resolve) => {
          resolver(resolve);
        });
        throw new Error('Simulated killed worker process on manual disconnect');
      }
      const targetFile = path.join(ctx.workspacePath, 'app.js');
      fs.writeFileSync(targetFile, 'export const ok = true;\n', 'utf8');
      return {
        reportKey: `REP-${ctx.task.id}-${ctx.attemptNumber}`,
        implementationSummary: 'Implemented app.js with passing tests.',
        modifiedFiles: ['app.js'],
        commandsExecuted: ['node --test'],
        testResults: '3 passed, 0 failed',
        passedTests: 3,
        failedTests: 0,
        completionStatus: 'READY_FOR_REVIEW',
        creditsUsed: 1500
      };
    },
    async runReviewer() {
      reviewerCalls += 1;
      return {
        reviewKey: `REV-${reviewerCalls}`,
        reviewSummary: 'Verified app.js and tests.',
        reviewDecision: 'ACCEPTED',
        creditsUsed: 300
      };
    },
    async debitCredits(input) {
      if (db.debitKeys.has(input.idempotencyKey)) {
        return { ok: true, balance: db.walletBalance };
      }
      db.debitKeys.add(input.idempotencyKey);
      db.walletBalance -= input.credits;
      db.debits.push(input);
      return { ok: true, balance: db.walletBalance };
    }
  };

  const makeBridge = () =>
    new CoreTestFixture({
      fetchFn: backendFetch,
      workspaceGuard: { allowedRoots: [allowedRoot] },
      env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
      engineAdapters: adapters,
      autoOrchestrateDelayMs: 5000, // let explicit orchestrate calls control deterministic timing cleanly
      verifyProviderOverride: async (provider) => {
        if (provider === 'chatgpt') {
          return {
            ok: chatgptLiveOk && !chatgptAuthExpired,
            provider: 'chatgpt',
            connected: chatgptLiveOk && !chatgptAuthExpired,
            status: chatgptAuthExpired ? 'Auth Required' : chatgptLiveOk ? 'Connected' : 'Disconnected',
            version: 'Codex CLI 0.42.0 · MCP 0.2.2',
            error: chatgptAuthExpired ? 'Codex CLI not logged in (codex login required)' : chatgptLiveOk ? '' : 'Codex unreachable',
            technicalDetails: chatgptAuthExpired ? 'codex login status exited 1' : '',
            checks: { bridgeHealthy: true, codexAuthenticated: !chatgptAuthExpired }
          };
        }
        return {
          ok: antigravityLiveOk,
          provider: 'antigravity',
          connected: antigravityLiveOk,
          status: antigravityLiveOk ? 'Connected' : 'Disconnected',
          version: 'Antigravity MCP v0.2.2',
          error: antigravityLiveOk ? '' : 'Antigravity IDE offline',
          checks: { bridgeHealthy: true, mcpReachable: antigravityLiveOk }
        };
      }
    });

  let bridge = makeBridge(0);
  let addr = await bridge.start();
  bridgeRefForAdapters = bridge;
  activeBridgeForVm = bridge;
  const storageMap = createPersistentStorageMap();

  async function bootSignedInExtension(initialHash = '#connections') {
    const vmEnv = createExtensionVm({ bridgeUrl: addr.url, storageMap, dbFetch: backendFetch, initialHash });
    await vmEnv.sandbox.DevBridge.State.init();
    await vmEnv.sandbox.DevBridge.State.update((d) => {
      d.auth.status = 'signed_in';
      d.auth.user = { id: 'user-conn-life', email: 'builder@example.com', role: 'owner' };
      d.auth.userId = 'user-conn-life';
      d.auth.email = 'builder@example.com';
      d.auth.accessToken = 'jwt-life';
      d.auth.refreshToken = 'rt-life';
      d.auth.expiresAt = Date.now() + 3600_000;
      d.plan = 'free';
      d.tokens = { allocated: 100000, used: 100000 - db.walletBalance, remaining: db.walletBalance };
    });
    vmEnv.sandbox.DevBridge.AuthService.ensureValidSession = async () => ({
      ok: true,
      accessToken: 'jwt-life',
      userId: 'user-conn-life',
      email: 'builder@example.com'
    });
    await vmEnv.sandbox.DevBridge.ProjectService.syncFromSupabase();
    if (typeof vmEnv.sandbox.DevBridge.ConnectionService.hydrateManualPreferences === 'function') {
      await vmEnv.sandbox.DevBridge.ConnectionService.hydrateManualPreferences();
    }
    return vmEnv;
  }

  // =========================================================================
  // 1. Manual connect -> manual disconnect ChatGPT -> persists across refresh, passive check, & bridge restart!
  // =========================================================================
  {
    const ext = await bootSignedInExtension('#connections');
    await ext.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    await ext.sandbox.DevBridge.ConnectionService.reconnect('antigravity');
    assert.equal(ext.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Connected');
    assert.equal(ext.sandbox.DevBridge.State.get().connections.antigravity.status, 'Connected');

    // Explicit disconnect ChatGPT
    await ext.sandbox.DevBridge.ConnectionService.disconnect('chatgpt');
    assert.equal(ext.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Disconnected');
    assert.equal(ext.sandbox.DevBridge.State.get().connections.chatgpt.manuallyDisconnected, true);

    // Passive testConnection, verifyAllConnectionsReady, Check Again MUST NOT auto-reconnect!
    const passiveCg = await ext.sandbox.DevBridge.ConnectionService.testConnection('chatgpt');
    assert.equal(passiveCg.ok, false);
    assert.equal(passiveCg.manuallyDisconnected, true);
    assert.equal(passiveCg.message, 'ChatGPT is disconnected. Please reconnect to continue.');
    assert.equal(ext.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Disconnected');

    const readyCheck = await ext.sandbox.DevBridge.ConnectionService.verifyAllConnectionsReady();
    assert.equal(readyCheck.ok, false);
    assert.equal(readyCheck.message, 'ChatGPT is disconnected. Please reconnect to continue.');

    // Simulate full browser refresh (brand new VM, same storage) AND bridge restart!
    await bridge.stop();
    bridge = makeBridge(0); // restart on same storeDir!
    bridgeRefForAdapters = bridge;
    addr = await bridge.start();
    const extAfterRestart = await bootSignedInExtension('#connections');
    const postRestartReady = await extAfterRestart.sandbox.DevBridge.ConnectionService.refreshAllConnections();
    assert.equal(postRestartReady.ok, false);
    assert.equal(postRestartReady.message, 'ChatGPT is disconnected. Please reconnect to continue.');
    assert.equal(extAfterRestart.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Disconnected');
    assert.equal(extAfterRestart.sandbox.DevBridge.State.get().connections.antigravity.status, 'Connected');

    // Also test popup synchronization!
    const pop = createPopupVm({ bridgeUrl: addr.url, storageMap, dbFetch: backendFetch });
    await pop.openPopup();
    assert.equal(pop.popupDom['popup-chatgpt-status'].textContent, 'Disconnected');
    assert.equal(pop.popupDom['popup-antigravity-status'].textContent, 'Connected');

    // Even if localStorage were wiped (fresh extension storage), bridge disk store keeps ChatGPT disconnected!
    const freshStorage = createPersistentStorageMap();
    const extCleanStorage = createExtensionVm({ bridgeUrl: addr.url, storageMap: freshStorage, dbFetch: backendFetch });
    await extCleanStorage.sandbox.DevBridge.State.init();
    await extCleanStorage.sandbox.DevBridge.State.update((d) => {
      d.auth.status = 'signed_in';
      d.auth.user = { id: 'user-conn-life', email: 'builder@example.com', role: 'owner' };
    });
    extCleanStorage.sandbox.DevBridge.AuthService.ensureValidSession = async () => ({
      ok: true, accessToken: 'jwt-life', userId: 'user-conn-life', email: 'builder@example.com'
    });
    const passiveFromBridgeDisk = await extCleanStorage.sandbox.DevBridge.ConnectionService.testConnection('chatgpt');
    assert.equal(passiveFromBridgeDisk.ok, false);
    assert.equal(passiveFromBridgeDisk.manuallyDisconnected, true);
    assert.equal(extCleanStorage.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Disconnected');

    // Explicit reconnect restores ChatGPT!
    const reconn = await extAfterRestart.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    assert.equal(reconn.ok, true);
    assert.equal(extAfterRestart.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Connected');
  }

  // =========================================================================
  // 2. Disconnect Antigravity independently & BOTH together -> exact user-friendly messages + Start Building gate + form/duration preserved
  // =========================================================================
  {
    const ext = await bootSignedInExtension('#create-project');
    await ext.sandbox.DevBridge.ConnectionService.disconnect('antigravity');
    let ready = await ext.sandbox.DevBridge.ConnectionService.verifyAllConnectionsReady();
    assert.equal(ready.ok, false);
    assert.equal(ready.message, 'Google Antigravity is disconnected. Please reconnect to continue.');

    // Disconnect ChatGPT too -> Both disconnected!
    await ext.sandbox.DevBridge.ConnectionService.disconnect('chatgpt');
    ready = await ext.sandbox.DevBridge.ConnectionService.verifyAllConnectionsReady();
    assert.equal(ready.ok, false);
    assert.equal(ready.message, 'Both AI applications are disconnected. Please reconnect them to continue.');

    // Start Building while disconnected preserves form & 65 min custom duration, renders Manage Connections + Check Again + Technical Details, 0 workers / 0 debits!
    ext.sandbox.DevBridge.Router.init();
    const inputs = findAll(ext.appRoot, (n) => n.tagName === 'INPUT');
    for (const inp of inputs) {
      if (inp.attrs.id === 'prj-name' && inp.listeners.input) inp.listeners.input[0]({ target: { value: 'Preserved Draft App' } });
      if (inp.attrs.id === 'prj-folder' && inp.listeners.input) inp.listeners.input[0]({ target: { value: wsDir } });
    }
    const cbs = inputs.filter((n) => n.attrs.type === 'checkbox' && n.listeners.change);
    cbs[1].listeners.change[0]({ target: { checked: true } });
    const sel = findAll(ext.appRoot, (n) => n.tagName === 'SELECT' && n.attrs.id === 'prj-duration')[0];
    sel.listeners.change[0]({ target: { value: 'Custom duration' } });
    const cust = findAll(ext.appRoot, (n) => n.tagName === 'INPUT' && n.attrs.id === 'prj-custom-duration')[0];
    cust.listeners.input[0]({ target: { value: '65' } });
    for (const ta of findAll(ext.appRoot, (n) => n.tagName === 'TEXTAREA')) {
      if (ta.attrs.id === 'prj-desc') ta.listeners.input[0]({ target: { value: 'Detailed objective that must stay intact.' } });
      if (ta.attrs.id === 'prj-features') ta.listeners.input[0]({ target: { value: 'Feature A, Feature B' } });
    }
    await findAll(ext.appRoot, (n) => n.tagName === 'FORM')[0].listeners.submit[0]({ preventDefault() {} });
    const startBtn = findAll(ext.appRoot, (n) => n.attrs && n.attrs.id === 'btn-confirm-start-building')[0];
    await startBtn.listeners.click[0]();

    const step2Txt = extractText(ext.appRoot);
    assert.ok(step2Txt.includes('Both AI applications are disconnected. Please reconnect them to continue.'));
    assert.ok(step2Txt.includes('Manage Connections'));
    assert.ok(step2Txt.includes('Check Again'));
    assert.ok(step2Txt.includes('Technical Details'));
    assert.ok(step2Txt.includes('65 minutes (Custom target)'));

    // Clicking Check Again still refuses to auto-reconnect!
    const checkAgainBtn = findAll(ext.appRoot, (n) => n.attrs && n.attrs.id === 'btn-check-connections-again')[0];
    await checkAgainBtn.listeners.click[0]();
    assert.equal(ext.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Disconnected');
    assert.equal(ext.sandbox.DevBridge.State.get().connections.antigravity.status, 'Disconnected');
    assert.equal(plannerCalls, 0);
    assert.equal(db.debits.length, 0);
  }

  // =========================================================================
  // 3. Project Workspace consistency, Disabled Start/Resume when disconnected, Auth Expired, & Bridge Offline
  // =========================================================================
  {
    const ext = await bootSignedInExtension('#project-workspace');
    ext.sandbox.DevBridge.Router.init();

    let wsText = extractText(ext.appRoot);
    assert.ok(wsText.includes('Execution Paused — Connection Required') || wsText.includes('Connection Required Before Starting'));
    assert.ok(wsText.includes('Both AI applications are disconnected. Please reconnect them to continue.'));

    const resumeBtn = findAll(ext.appRoot, (n) => n.attrs && n.attrs.id === 'btn-ws-resume')[0];
    const startBtn = findAll(ext.appRoot, (n) => n.attrs && n.attrs.id === 'btn-ws-start')[0];
    assert.equal(resumeBtn.disabled, true, 'Resume must be disabled while connections are disconnected');
    assert.equal(startBtn.disabled, true, 'Start must be disabled while connections are disconnected');

    // Reconnect both -> Auth Expired on ChatGPT displays Authentication Required + friendly error!
    chatgptAuthExpired = true;
    await ext.sandbox.DevBridge.ConnectionService.reconnect('antigravity');
    const authFail = await ext.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    assert.equal(authFail.ok, false);
    assert.equal(authFail.message, 'Please sign in to ChatGPT again.');
    const cgDisp = ext.sandbox.DevBridge.ConnectionService.getDisplayState(ext.sandbox.DevBridge.State.get(), 'chatgpt');
    assert.equal(cgDisp.displayStatus, 'Authentication Required');

    ext.sandbox.DevBridge.Router.navigate('home');
    assert.ok(extractText(ext.appRoot).includes('Authentication Required'));

    // Fix auth & connect both
    chatgptAuthExpired = false;
    await ext.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    ext.sandbox.DevBridge.Router.navigate('project-workspace');
    assert.equal(findAll(ext.appRoot, (n) => n.attrs && n.attrs.id === 'btn-ws-start')[0].disabled, false);

    // Bridge Offline friendly error check
    await bridge.stop();
    activeBridgeForVm = null;
    const offRes = await ext.sandbox.DevBridge.ConnectionService.refreshAllConnections();
    assert.equal(offRes.ok, false);
    assert.equal(offRes.message, 'DevBridge is reconnecting automatically.');

    bridge = makeBridge(0);
    bridgeRefForAdapters = bridge;
    activeBridgeForVm = bridge;
    addr = await bridge.start();
    await ext.sandbox.DevBridge.ConnectionService.refreshAllConnections();
  }

  // =========================================================================
  // 4. Mid-execution disconnection across Planning, Coding/Testing, and Review -> Safe Pause, Reconcile, & Clean Resume
  // =========================================================================
  {
    const ext = await bootSignedInExtension('#project-workspace');
    await ext.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    await ext.sandbox.DevBridge.ConnectionService.reconnect('antigravity');
    const authWs = await ext.sandbox.DevBridge.ConnectionService.authorizeWorkspace('prj-life-1', wsDir, true);
    assert.equal(authWs.ok, true);

    // 4a) Mid-planning auth loss: expire Codex auth BEFORE planning starts -> pauses cleanly, 0 planner calls, planning remains PENDING
    chatgptAuthExpired = true;
    const startBlocked = await ext.sandbox.DevBridge.ProjectService.startProject('prj-life-1');
    assert.equal(startBlocked.ok, false);
    assert.equal(plannerCalls, 0);
    assert.equal(db.projects[0].status, 'ACTIVE');

    // Recover auth & reconnect, then Start!
    chatgptAuthExpired = false;
    await ext.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    const startOk = await ext.sandbox.DevBridge.ProjectService.startProject('prj-life-1');
    assert.equal(startOk.ok, true);

    // Hold worker in mid-flight on attempt 1 while we manually disconnect Antigravity!
    let releaseWorkerHold;
    workerHoldResolve = (res) => { releaseWorkerHold = res; };

    const cyclePromise = ext.sandbox.DevBridge.ProjectService.runOrchestrationCycle('prj-life-1');
    // Wait until planner runs + worker enters runWorker
    for (let i = 0; i < 40 && !releaseWorkerHold; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!releaseWorkerHold) {
      const earlyRes = await Promise.race([cyclePromise, Promise.resolve('STILL_PENDING')]);
      throw new Error(`Worker never reached hold: earlyRes=${JSON.stringify(earlyRes)} tasks=${JSON.stringify(db.tasks)} events=${JSON.stringify(db.events)}`);
    }
    assert.equal(plannerCalls, 1, 'Planner must have executed once');
    assert.equal(workerCalls, 1, 'Worker must be in-flight');

    // User manually clicks Disconnect on Antigravity DURING development!
    const midDis = await ext.sandbox.DevBridge.ConnectionService.disconnect('antigravity');
    assert.equal(midDis.ok, true);
    assert.equal(db.projects[0].status, 'PAUSED', 'Project must immediately pause and stop clock');
    releaseWorkerHold(); // Unwind killed worker
    const cycle1 = await cyclePromise;
    assert.equal(cycle1.ok, false);
    assert.equal(db.tasks[0].status, 'READY', 'Interrupted task must revert cleanly to READY without marking FAILED');

    // Reconnect Antigravity, disconnect ChatGPT BEFORE review can finish, then complete worker!
    await ext.sandbox.DevBridge.ConnectionService.reconnect('antigravity');
    await ext.sandbox.DevBridge.ConnectionService.disconnect('chatgpt');
    // Resume attempt while ChatGPT still disconnected -> blocked cleanly!
    const resumeBlocked = await ext.sandbox.DevBridge.ProjectService.resumeProject('prj-life-1');
    assert.equal(resumeBlocked.ok, false);
    assert.equal(workerCalls, 1, 'No worker call while disconnected');

    // Connect ChatGPT so worker runs & drops report, then expire ChatGPT before review by setting override inside runWorker!
    await ext.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    // Temporarily run worker cleanly, then disconnect ChatGPT when reviewer checks!
    let disconnectDuringReview = true;
    const origRunWorker = adapters.runWorker;
    adapters.runWorker = async (ctx) => {
      const out = await origRunWorker(ctx);
      if (disconnectDuringReview) {
        disconnectDuringReview = false;
        // Simulate external Codex logout right after coding/testing before ChatGPT review starts!
        chatgptAuthExpired = true;
      }
      return out;
    };

    await ext.sandbox.DevBridge.ProjectService.resumeProject('prj-life-1');
    const cycle2 = await ext.sandbox.DevBridge.ProjectService.runOrchestrationCycle('prj-life-1');
    assert.equal(cycle2.ok, false);
    assert.equal(db.projects[0].status, 'PAUSED', 'Must pause cleanly when ChatGPT auth expires before review');
    assert.equal(db.tasks[0].status, 'WAITING_FOR_REVIEW', 'Task must preserve WAITING_FOR_REVIEW checkpoint');
    assert.equal(db.reports.length, 1, 'Completed worker report must be preserved');
    assert.ok(fs.existsSync(path.join(wsDir, 'app.js')), 'Generated workspace file must be preserved');
    assert.equal(reviewerCalls, 0, 'Reviewer must not run while ChatGPT disconnected/expired');

    // Re-authenticate & explicit reconnect ChatGPT -> Resume finishes review cleanly with ZERO duplicate worker runs or debits!
    chatgptAuthExpired = false;
    await ext.sandbox.DevBridge.ConnectionService.reconnect('chatgpt');
    const resumeFinal = await ext.sandbox.DevBridge.ProjectService.resumeProject('prj-life-1');
    assert.equal(resumeFinal.ok, true);
    const cycle3 = await ext.sandbox.DevBridge.ProjectService.runOrchestrationCycle('prj-life-1');
    assert.equal(cycle3.ok, true);
    assert.equal(cycle3.completedProject, true);
    assert.equal(db.projects[0].status, 'COMPLETED');
    assert.equal(plannerCalls, 1, 'Planner must never re-run on resume');
    assert.equal(workerCalls, 2, 'Worker completed on attempt 1 after interrupt, zero duplicate reruns on final resume');
    assert.equal(reviewerCalls, 1, 'Reviewer ran once on preserved report');
    // Debit count: 1 plan (500) + 1 worker (1500) + 1 review (300) = 3 debits (2300 total)
    assert.equal(db.debits.length, 3);
    assert.equal(db.walletBalance, 97200 - 2300);
  }

  console.log(
    JSON.stringify({
      connectionLifecycleAndManualDisconnectTests: 'PASS',
      manualDisconnectPersistedAcrossRefreshAndBridgeRestart: true,
      noSilentAutoReconnectVerified: true,
      friendlyErrorsAndTechnicalDetailsVerified: true,
      popupWorkspaceHomeConnectionsSynced: true,
      midExecutionPauseAndSafeResumeVerified: true
    })
  );
} finally {
  await bridgeRefForAdapters?.stop().catch(() => {});
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
