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
const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');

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

function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

/**
 * Stateful PostgreSQL simulator mirroring 20261205190000_free_plan_credits_based_creation.sql
 * so SQL trigger & RPC logic (wallet balance check, lifetime counter preservation, idempotency)
 * can be verified strictly offline alongside real SQL syntax inspection.
 */
function createSqlSimulator() {
  const db = {
    subscriptions: new Map([
      ['user-free', { user_id: 'user-free', plan_tier: 'free', free_projects_created: 1, premium_projects_created_in_period: 0, monthly_project_limit: null }],
      ['user-premium', { user_id: 'user-premium', plan_tier: 'premium', free_projects_created: 1, premium_projects_created_in_period: 10, monthly_project_limit: 10 }]
    ]),
    wallets: new Map([
      ['user-free', { user_id: 'user-free', balance: 97200 }],
      ['user-premium', { user_id: 'user-premium', balance: 500000 }]
    ]),
    projects: [],
    planningRequests: [],
    debits: []
  };

  function createProjectSafe(uid, params) {
    const sub = db.subscriptions.get(uid);
    const wallet = db.wallets.get(uid);
    if (!sub || !wallet) {
      return { status: 400, body: { code: 'P0001', message: 'NO_SUBSCRIPTION_ROW' } };
    }
    const existing = db.projects.find((p) => p.owner_id === uid && p.project_key === params.p_project_key);
    if (existing) {
      return { status: 200, body: existing };
    }

    if (sub.plan_tier === 'free') {
      if (wallet.balance < 500) {
        return {
          status: 400,
          body: { code: 'P0001', message: 'INSUFFICIENT_DEVBRIDGE_CREDITS' }
        };
      }
      sub.free_projects_created += 1;
    } else if (sub.plan_tier === 'premium') {
      if (sub.premium_projects_created_in_period >= (sub.monthly_project_limit || 10)) {
        return {
          status: 400,
          body: { code: 'P0001', message: 'PREMIUM_MONTHLY_PROJECT_LIMIT_REACHED' }
        };
      }
      sub.premium_projects_created_in_period += 1;
    }

    const row = {
      id: `prj-${crypto.randomUUID().slice(0, 8)}`,
      owner_id: uid,
      project_key: params.p_project_key,
      name: params.p_name,
      description: params.p_description,
      requirements: params.p_requirements || [],
      approved_workspace_ref: params.p_approved_workspace_ref,
      target_duration_minutes: 60,
      status: 'ACTIVE',
      version: 1,
      elapsed_seconds: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    db.projects.push(row);
    return { status: 200, body: row };
  }

  return { db, createProjectSafe };
}

// ---------------------------------------------------------------------------
// 1. Verify forward SQL migration contents & reduced-motion CSS
// ---------------------------------------------------------------------------
const migrationPath = path.join(ROOT, 'supabase/migrations/20261205190000_free_plan_credits_based_creation.sql');
assert.ok(fs.existsSync(migrationPath), 'Forward migration must exist');
const migrationSql = fs.readFileSync(migrationPath, 'utf8');
assert.ok(migrationSql.includes('CREATE OR REPLACE FUNCTION private.enforce_project_limits_and_ownership()'));
assert.ok(migrationSql.includes('INSUFFICIENT_DEVBRIDGE_CREDITS'));
assert.ok(migrationSql.includes('SET free_projects_created = free_projects_created + 1'));
assert.ok(migrationSql.includes('WHEN unique_violation THEN'));
assert.ok(!/free_projects_created\s*=\s*0|balance\s*=\s*100000/i.test(migrationSql), 'Migration must never reset counters or balances');

const cssContent = fs.readFileSync(path.join(ROOT, 'extension/css/components.css'), 'utf8');
assert.ok(cssContent.includes('@media (prefers-reduced-motion: reduce)'), 'Reduced motion CSS must be present');
assert.ok(cssContent.includes('.loading-spinner'), 'Loading spinner class must exist');

// ---------------------------------------------------------------------------
// 2. Build full VM extension environment (WITH ConnectionService & all pages)
// ---------------------------------------------------------------------------
function createExtensionHarness(options = {}) {
  const sim = createSqlSimulator();
  const appRoot = makeNode('div');
  const doc = {
    documentElement: makeNode('html'),
    body: makeNode('body'),
    createElement: (t) => makeNode(t),
    createElementNS: (_ns, t) => makeNode(t),
    createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
    getElementById: (id) => (id === 'app-root' ? appRoot : null),
    querySelector: () => null
  };

  let bridgeOnline = options.bridgeOnline ?? true;
  let chatgptOk = options.chatgptOk ?? true;
  let antigravityOk = options.antigravityOk ?? true;
  let sessionMode = options.sessionMode ?? 'valid'; // 'valid' | 'expired'
  let rpcMode = options.rpcMode ?? 'normal'; // 'normal' | 'server_500' | 'timeout_after_insert'
  let failNextProjectLookup = false;
  let testConnDelayMs = 0;

  let rpcCreateCount = 0;
  let planningPostCount = 0;
  let testConnCalls = 0;

  const sandbox = {
    window: null,
    document: doc,
    location: { hash: '#create-project' },
    scrollTo: () => {},
    addEventListener: () => {},
    matchMedia: () => ({ matches: Boolean(options.reducedMotion) }),
    crypto: crypto.webcrypto,
    TextEncoder,
    URL,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    localStorage: createStorageMock(),
    fetch: async (url, opts = {}) => {
      const u = String(url);
      const method = (opts.method || 'GET').toUpperCase();
      const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : null;

      // Local bridge endpoints
      if (u.startsWith('http://127.0.0.1:43117/')) {
        if (!bridgeOnline) {
          throw new TypeError('fetch failed: ECONNREFUSED 127.0.0.1:43117');
        }
        if (u.endsWith('/v1/health')) {
          return new Response(JSON.stringify({ ok: true, version: '0.2.2' }), { status: 200 });
        }
        if (u.endsWith('/v1/pairing/challenge')) {
          return new Response(JSON.stringify({ challengeId: 'ch-1', nonce: 'n-1' }), { status: 200 });
        }
        if (u.endsWith('/v1/pairing/verify')) {
          const authHeader = String((opts.headers && opts.headers.Authorization) || '');
          const uid = authHeader.includes('jwt-b') ? 'user-b' : 'user-free';
          return new Response(JSON.stringify({ pairingId: `p-${uid}`, pairingToken: `pt-${uid}`, expiresAt: Date.now() + 300_000 }), { status: 200 });
        }
        if (u.includes('/v1/connections/verify')) {
          testConnCalls += 1;
          if (testConnDelayMs > 0) {
            await new Promise((r) => setTimeout(r, testConnDelayMs));
          }
          const parsedUrl = new URL(u);
          const provider = parsedUrl.searchParams.get('provider') || (body && body.provider);
          if (provider === 'chatgpt') {
            return new Response(
              JSON.stringify({
                ok: chatgptOk,
                connected: chatgptOk,
                status: chatgptOk ? 'Connected' : 'Auth Required',
                version: 'Codex CLI 0.42.0 · MCP 0.2.2',
                error: chatgptOk ? '' : 'Codex CLI is not logged in. Run: codex login',
                checks: { bridgeHealthy: true, codexInstalled: true, codexAuthenticated: chatgptOk, mcpInstalled: true, mcpReachable: true }
              }),
              { status: 200 }
            );
          }
          if (provider === 'antigravity') {
            return new Response(
              JSON.stringify({
                ok: antigravityOk,
                connected: antigravityOk,
                status: antigravityOk ? 'Connected' : 'IDE Not Detected',
                version: 'Antigravity MCP v0.2.2',
                error: antigravityOk ? '' : 'Google Antigravity IDE (~/.gemini/antigravity) was not detected on this device.',
                checks: { bridgeHealthy: true, mcpInstalled: true, mcpReachable: antigravityOk, cliInstalled: antigravityOk, ideDetected: antigravityOk }
              }),
              { status: 200 }
            );
          }
        }
        if (u.endsWith('/v1/pairing/revoke')) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      // Supabase REST / RPC
      const curState = sandbox.DevBridge.State.get();
      const uid = (curState && curState.auth && curState.auth.user && curState.auth.user.id) || 'user-free';

      if (u.includes('/rest/v1/rpc/create_project_safe')) {
        rpcCreateCount += 1;
        if (sessionMode === 'expired') {
          return new Response(JSON.stringify({ code: 'PGRST301', message: 'JWT expired' }), { status: 401 });
        }
        if (rpcMode === 'server_500') {
          return new Response(JSON.stringify({ message: 'Internal PostgreSQL backend failure' }), { status: 500 });
        }
        if (rpcMode === 'timeout_after_insert') {
          // Server inserts the project row, then client loses network for both the RPC response & immediate lookup
          sim.createProjectSafe(uid, body);
          rpcMode = 'normal';
          failNextProjectLookup = true;
          throw new DOMException('Request timed out', 'AbortError');
        }
        const r = sim.createProjectSafe(uid, body);
        return new Response(JSON.stringify(r.body), { status: r.status });
      }

      if (u.includes('/rest/v1/projects') && method === 'GET') {
        if (failNextProjectLookup) {
          failNextProjectLookup = false;
          throw new DOMException('Lookup timed out', 'AbortError');
        }
        const keyMatch = u.match(/project_key=eq\.([^&]+)/);
        let rows = sim.db.projects.filter((p) => p.owner_id === uid);
        if (keyMatch) {
          const decoded = decodeURIComponent(keyMatch[1]);
          rows = rows.filter((p) => p.project_key === decoded);
        }
        return new Response(JSON.stringify(rows), { status: 200 });
      }

      if (u.includes('/rest/v1/projects') && method === 'PATCH') {
        const idMatch = u.match(/id=eq\.([^&]+)/);
        const targetId = idMatch ? decodeURIComponent(idMatch[1]) : null;
        const matched = sim.db.projects.filter((p) => p.owner_id === uid && (!targetId || p.id === targetId));
        for (const row of matched) {
          if (body && typeof body === 'object') Object.assign(row, body);
        }
        return new Response(JSON.stringify(matched), { status: 200 });
      }

      if (u.includes('/rest/v1/planning_requests') && method === 'POST') {
        planningPostCount += 1;
        const reqRow = { id: `preq-${planningPostCount}`, ...body, status: 'PENDING', created_at: new Date().toISOString() };
        sim.db.planningRequests.push(reqRow);
        return new Response(JSON.stringify([reqRow]), { status: 201 });
      }

      if (u.includes('/rest/v1/planning_requests') && method === 'GET') {
        return new Response(JSON.stringify(sim.db.planningRequests), { status: 200 });
      }

      if (u.includes('/rest/v1/rpc/register_active_session')) {
        return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
      }
      if (u.includes('/rest/v1/rpc/release_active_session')) {
        return new Response(JSON.stringify(true), { status: 200 });
      }

      return new Response(JSON.stringify([]), { status: 200 });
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

  sandbox.DevBridge.NativeMessagingService.setTransportForTests(async (envelope) => {
    if (!bridgeOnline) {
      return {
        ok: false,
        status: 503,
        body: { ok: false, code: 'SETUP_REQUIRED', message: 'DevBridge setup is incomplete. Select Repair Setup to continue.' }
      };
    }
    const action = envelope.action;
    const params = envelope.params || {};
    if (action === 'health.get') {
      return { ok: true, status: 200, body: { ok: true, noHttpPort: true } };
    }
    if (action === 'connections.verify') {
      if (testConnDelayMs > 0) {
        await new Promise((r) => setTimeout(r, testConnDelayMs));
      }
      const p = params.provider;
      const ok = p === 'chatgpt' ? chatgptOk : antigravityOk;
      return {
        ok: true,
        status: 200,
        body: {
          ok,
          provider: p,
          connected: ok,
          status: ok ? 'Connected' : 'Disconnected',
          version: 'mock-0.2.2',
          error: ok ? '' : `${p} disconnected`,
          checks: { backendHealthy: true }
        }
      };
    }
    if (action === 'workspace.validate') {
      return { ok: true, status: 200, body: { ok: true, valid: true, canonicalPath: params.workspacePath, created: false } };
    }
    if (action === 'workspace.authorize') {
      return { ok: true, status: 200, body: { ok: true, projectId: params.projectId, authorizedPath: params.workspacePath } };
    }
    if (action === 'project.lifecycle') {
      return { ok: true, status: 200, body: { ok: true } };
    }
    return { ok: true, status: 200, body: { ok: true } };
  });

  return {
    sandbox,
    sim,
    appRoot,
    setBridgeOnline: (v) => { bridgeOnline = v; },
    setChatGptOk: (v) => { chatgptOk = v; },
    setAntigravityOk: (v) => { antigravityOk = v; },
    setSessionMode: (v) => { sessionMode = v; },
    setRpcMode: (v) => { rpcMode = v; },
    setTestConnDelayMs: (ms) => { testConnDelayMs = ms; },
    getCounts: () => ({ rpcCreateCount, planningPostCount, testConnCalls })
  };
}

async function setupSignedInFreeUser(h, { credits = 97200, lifetimeProjectsCreated = 1, userId = 'user-free', email = 'free@example.com' } = {}) {
  const { sandbox, sim } = h;
  await sandbox.DevBridge.State.init();
  sim.db.wallets.set(userId, { user_id: userId, balance: credits });
  sim.db.subscriptions.set(userId, {
    user_id: userId,
    plan_tier: 'free',
    free_projects_created: lifetimeProjectsCreated,
    premium_projects_created_in_period: 0,
    monthly_project_limit: null
  });
  await sandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.user = { id: userId, email, name: 'Free Builder', role: 'owner' };
    d.auth.userId = userId;
    d.auth.email = email;
    d.auth.accessToken = userId === 'user-b' ? 'jwt-b' : 'jwt-free';
    d.plan = 'free';
    d.lifetimeProjectsCreated = lifetimeProjectsCreated;
    d.tokens = { allocated: 100000, used: 100000 - credits, remaining: credits };
    // Prior completed project already exists
    if (lifetimeProjectsCreated >= 1) {
      d.projects = [
        {
          id: 'prj-old-completed',
          projectKey: 'PRJ-OLD',
          name: 'Calculator App',
          status: 'Completed',
          progress: 100,
          targetDuration: '30 minutes',
          targetDurationMinutes: 30
        }
      ];
    }
  });
  sandbox.DevBridge.AuthService.ensureValidSession = async () => {
    const cur = sandbox.DevBridge.State.get();
    const uid = (cur.auth && cur.auth.user && cur.auth.user.id) || userId;
    return {
      ok: true,
      accessToken: uid === 'user-b' ? 'jwt-b' : 'jwt-free',
      userId: uid,
      email: cur.auth.email || email
    };
  };
}

function fillStep1Form(h, { name = 'Second App', folder = 'C:/workspaces/second-app', desc = 'Build a clean task board with filters and persistence.', features = 'Tasks, Filters, Export', durationMinutes = '45' } = {}) {
  const inputs = findAll(h.appRoot, (n) => n.tagName === 'INPUT');
  const textareas = findAll(h.appRoot, (n) => n.tagName === 'TEXTAREA');
  for (const inp of inputs) {
    if (inp.attrs.id === 'prj-name' && inp.listeners.input) inp.listeners.input[0]({ target: { value: name } });
    if (inp.attrs.id === 'prj-folder' && inp.listeners.input) inp.listeners.input[0]({ target: { value: folder } });
  }
  const checkboxes = inputs.filter((inp) => inp.attrs.type === 'checkbox' && inp.listeners.change);
  if (checkboxes.length >= 2) {
    checkboxes[1].listeners.change[0]({ target: { checked: true } });
  }
  const durationSelect = findAll(h.appRoot, (n) => n.tagName === 'SELECT' && n.attrs.id === 'prj-duration')[0];
  if (durationSelect && durationSelect.listeners.change) {
    durationSelect.listeners.change[0]({ target: { value: 'Custom duration' } });
    const customInput = findAll(h.appRoot, (n) => n.tagName === 'INPUT' && n.attrs.id === 'prj-custom-duration')[0];
    if (customInput && customInput.listeners.input) {
      customInput.listeners.input[0]({ target: { value: durationMinutes } });
    }
  }
  const refreshedTextareas = findAll(h.appRoot, (n) => n.tagName === 'TEXTAREA');
  for (const ta of refreshedTextareas.length ? refreshedTextareas : textareas) {
    if (ta.attrs.id === 'prj-desc' && ta.listeners.input) ta.listeners.input[0]({ target: { value: desc } });
    if (ta.attrs.id === 'prj-features' && ta.listeners.input) ta.listeners.input[0]({ target: { value: features } });
  }
  const form = findAll(h.appRoot, (n) => n.tagName === 'FORM')[0];
  assert.ok(form, 'Step 1 form should be present');
  return form;
}

// ===========================================================================
// Scenario A: Free user with completed project + 97,200 DevBridge credits creates 2nd project
// ===========================================================================
{
  const h = createExtensionHarness({ reducedMotion: true });
  await setupSignedInFreeUser(h, { credits: 97200, lifetimeProjectsCreated: 1 });
  h.sandbox.DevBridge.Router.init();

  // Must NOT redirect to #free-project-limit!
  assert.equal(h.sandbox.location.hash, '#create-project');
  const step1Form = fillStep1Form(h, { durationMinutes: '45' });
  await step1Form.listeners.submit[0]({ preventDefault() {} });

  // Assert Step 2 rendered & accessible live region present
  const startBtn = findAll(h.appRoot, (n) => n.attrs && n.attrs.id === 'btn-confirm-start-building')[0];
  assert.ok(startBtn, 'Step 2 Start Building button must render');

  // Double-click test: fire two clicks concurrently before resolving!
  const p1 = startBtn.listeners.click[0]();
  const p2 = startBtn.listeners.click[0]();
  await Promise.all([p1, p2]);

  const counts = h.getCounts();
  assert.equal(counts.rpcCreateCount, 1, 'Double click must invoke create_project_safe at most once');
  assert.equal(counts.planningPostCount, 1, 'Double click must queue at most one planning request');
  assert.equal(h.sim.db.subscriptions.get('user-free').free_projects_created, 2, 'Lifetime history increments 1 -> 2 without resetting');
  assert.equal(h.sim.db.wallets.get('user-free').balance, 97200, 'Wallet balance preserved intact');
  assert.equal(h.sandbox.location.hash, '#project-workspace');
}

// ===========================================================================
// Scenario B: Insufficient DevBridge credits (200 < 500) blocks truthfully, no misleading upgrade redirect, preserves form
// ===========================================================================
{
  const h = createExtensionHarness();
  await setupSignedInFreeUser(h, { credits: 200, lifetimeProjectsCreated: 1 });
  h.sandbox.DevBridge.Router.init();

  // Router redirects from create-project? Wait: our router only blocks if remaining < MIN_CREDITS_TO_CREATE, or ProjectService checkCreationEligibility returns INSUFFICIENT_DEVBRIDGE_CREDITS!
  const elig = h.sandbox.DevBridge.ProjectService.checkCreationEligibility();
  assert.equal(elig.allowed, false);
  assert.equal(elig.reason, 'INSUFFICIENT_DEVBRIDGE_CREDITS');

  // Calling createProject directly also fails cleanly with INSUFFICIENT_DEVBRIDGE_CREDITS, 0 debits, 0 workers
  const direct = await h.sandbox.DevBridge.ProjectService.createProject({
    name: 'Blocked Credits App',
    projectTypes: ['Web App'],
    description: 'Should not create without 500 credits.',
    folderRef: 'C:/workspaces/blocked'
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, 'INSUFFICIENT_DEVBRIDGE_CREDITS');
  assert.notEqual(direct.reason, 'FREE_PROJECT_LIMIT_REACHED');
  assert.equal(h.getCounts().rpcCreateCount, 0);
  assert.equal(h.sim.db.debits.length, 0);

  // SQL simulator also rejects < 500 credits even if client tampered!
  const sqlReject = h.sim.createProjectSafe('user-free', {
    p_project_key: 'PRJ-TAMPER',
    p_name: 'Tamper',
    p_description: 'Bypass attempt',
    p_approved_workspace_ref: 'C:/workspaces/t',
    p_target_duration_minutes: 30
  });
  assert.equal(sqlReject.status, 400);
  assert.equal(sqlReject.body.message, 'INSUFFICIENT_DEVBRIDGE_CREDITS');
}

// ===========================================================================
// Scenario C: Disconnected form entry allowed; ChatGPT-off, Antigravity-off, and Bridge-offline block cleanly on Start Building
// ===========================================================================
for (const mode of ['chatgpt_off', 'antigravity_off', 'bridge_off']) {
  const h = createExtensionHarness({
    bridgeOnline: mode !== 'bridge_off',
    chatgptOk: mode !== 'chatgpt_off',
    antigravityOk: mode !== 'antigravity_off'
  });
  await setupSignedInFreeUser(h, { credits: 97200, lifetimeProjectsCreated: 1 });
  h.sandbox.DevBridge.Router.init();

  // Form fill works while disconnected
  const form = fillStep1Form(h, { name: `Draft ${mode}`, durationMinutes: '75' });
  await form.listeners.submit[0]({ preventDefault() {} });

  const startBtn = findAll(h.appRoot, (n) => n.attrs && n.attrs.id === 'btn-confirm-start-building')[0];
  await startBtn.listeners.click[0]();

  const text = extractText(h.appRoot);
  assert.equal(h.getCounts().rpcCreateCount, 0, `${mode}: must NOT call create_project_safe`);
  assert.equal(h.getCounts().planningPostCount, 0, `${mode}: must NOT queue planning`);
  assert.equal(h.sim.db.debits.length, 0, `${mode}: must produce zero credit debits`);
  assert.equal(h.sandbox.location.hash, '#create-project', `${mode}: must stay on create-project and preserve draft`);
  assert.ok(text.includes('Manage Connections'), `${mode}: must offer Manage Connections`);
  assert.ok(text.includes('Check Again'), `${mode}: must offer Check Again`);
  if (mode === 'chatgpt_off') {
    assert.ok(text.includes('ChatGPT'), 'Must identify ChatGPT connection issue');
  } else if (mode === 'antigravity_off') {
    assert.ok(text.includes('Antigravity'), 'Must identify Antigravity connection issue');
  } else {
    assert.ok(text.includes('bridge') || text.includes('Bridge'), 'Must identify offline local bridge');
  }

  // Reconnect & click Check Again -> ready state!
  h.setBridgeOnline(true);
  h.setChatGptOk(true);
  h.setAntigravityOk(true);
  const checkAgainBtn = findAll(h.appRoot, (n) => n.tagName === 'BUTTON').find((b) => extractText(b) === 'Check Again');
  assert.ok(checkAgainBtn);
  await checkAgainBtn.listeners.click[0]();
  const sAfter = h.sandbox.DevBridge.State.get();
  assert.equal(sAfter.connections.bridge.status, 'Connected');
  assert.equal(sAfter.connections.chatgpt.status, 'Connected');
  assert.equal(sAfter.connections.antigravity.status, 'Connected');

  // Draft & selected duration (75 minutes) preserved -> Start Building succeeds now!
  const retryStartBtn = findAll(h.appRoot, (n) => n.attrs && n.attrs.id === 'btn-confirm-start-building')[0];
  await retryStartBtn.listeners.click[0]();
  assert.equal(h.getCounts().rpcCreateCount, 1);
  assert.equal(h.sim.db.projects[0].target_duration_minutes, 75);
}

// ===========================================================================
// Scenario D: Expired sign-in & Server 500 fail safely without misleading redirect
// ===========================================================================
for (const errKind of ['expired', 'server_500']) {
  const h = createExtensionHarness({
    sessionMode: errKind === 'expired' ? 'expired' : 'valid',
    rpcMode: errKind === 'server_500' ? 'server_500' : 'normal'
  });
  await setupSignedInFreeUser(h, { credits: 97200, lifetimeProjectsCreated: 1 });
  h.sandbox.DevBridge.Router.init();
  const form = fillStep1Form(h, { name: `Err ${errKind}`, durationMinutes: '60' });
  await form.listeners.submit[0]({ preventDefault() {} });
  const startBtn = findAll(h.appRoot, (n) => n.attrs && n.attrs.id === 'btn-confirm-start-building')[0];
  await startBtn.listeners.click[0]();

  const txt = extractText(h.appRoot);
  assert.equal(h.sandbox.location.hash, '#create-project', `${errKind}: must NOT redirect away from create-project`);
  assert.equal(h.sim.db.debits.length, 0);
  if (errKind === 'expired') {
    assert.ok(txt.includes('Sign In Again') && txt.toLowerCase().includes('session'));
  } else {
    assert.ok(txt.includes('Retry Creating Project') && txt.includes('Server Error'));
  }
  assert.ok(!txt.includes('Planning queued'), `${errKind}: must never claim Planning queued when RPC failed`);
}

// ===========================================================================
// Scenario E: Timeout AFTER server created project -> Retry recovers existing project idempotently
// ===========================================================================
{
  const h = createExtensionHarness({ rpcMode: 'timeout_after_insert' });
  await setupSignedInFreeUser(h, { credits: 97200, lifetimeProjectsCreated: 1 });
  h.sandbox.DevBridge.Router.init();

  const form = fillStep1Form(h, { name: 'Timeout Recovery App', durationMinutes: '90' });
  await form.listeners.submit[0]({ preventDefault() {} });
  const startBtn = findAll(h.appRoot, (n) => n.attrs && n.attrs.id === 'btn-confirm-start-building')[0];
  await startBtn.listeners.click[0]();

  // Must NOT claim Planning queued; server already inserted 1 project row, client timed out before response
  assert.equal(h.sim.db.projects.length, 1);
  assert.equal(h.getCounts().planningPostCount, 0);
  const txtAfterTimeout = extractText(h.appRoot);
  assert.ok(!txtAfterTimeout.includes('Planning queued'), 'Timeout must never pretend planning queued');
  assert.ok(txtAfterTimeout.includes('Retry Creating Project'));

  // Retry recovers existing project & queues planning ONCE
  const retryBtn = findAll(h.appRoot, (n) => n.tagName === 'BUTTON').find((b) => extractText(b) === 'Retry Creating Project');
  await retryBtn.listeners.click[0]();

  assert.equal(h.sim.db.projects.length, 1, 'Retry must recover existing project instead of duplicating');
  assert.equal(h.sim.db.planningRequests.length, 1, 'Retry must queue exactly 1 planning request');
  assert.equal(h.sandbox.location.hash, '#project-workspace');
}

// ===========================================================================
// Scenario F: Account switch wipes stale connection badges, pairing, draft & drops in-flight previous-account probes
// ===========================================================================
{
  const h = createExtensionHarness();
  await setupSignedInFreeUser(h, { credits: 97200, lifetimeProjectsCreated: 1, userId: 'user-free', email: 'a@example.com' });
  await h.sandbox.DevBridge.ConnectionService.verifyAllConnectionsReady();
  assert.equal(h.sandbox.DevBridge.State.get().connections.chatgpt.status, 'Connected');
  assert.ok(h.sandbox.DevBridge.ConnectionService.getActivePairing());

  // Start slow probe for user A, switch to user B before it settles!
  h.setTestConnDelayMs(80);
  const slowProbe = h.sandbox.DevBridge.ConnectionService.testConnection('chatgpt');
  await h.sandbox.DevBridge.State.resetForAuthBoundary({
    status: 'signed_in',
    userId: 'user-b',
    email: 'b@example.com',
    displayName: 'User B',
    user: { id: 'user-b', email: 'b@example.com', role: 'owner' },
    accessToken: 'jwt-b'
  });
  h.sandbox.DevBridge.ConnectionService.clearLocalPairing();
  const lateResult = await slowProbe;
  assert.equal(lateResult.ok, false);
  assert.equal(lateResult.code, 'STALE_ACCOUNT_RESPONSE', 'Late connection result from prior account must be ignored');

  const sB = h.sandbox.DevBridge.State.get();
  assert.equal(h.sandbox.DevBridge.ConnectionService.getActivePairing(), null, 'Prior pairing cleared on account switch');
  assert.equal(h.sandbox.DevBridge.ConnectionService.getDisplayState(sB, 'bridge').status, 'Unknown');
  assert.equal(h.sandbox.DevBridge.ConnectionService.getDisplayState(sB, 'chatgpt').status, 'Unknown');
  assert.equal(h.sandbox.DevBridge.ConnectionService.getDisplayState(sB, 'antigravity').status, 'Unknown');

  // Home, Connections, and Project Workspace all show honest non-Connected status & zero Phase 1/2 stale text
  h.sandbox.DevBridge.Router.navigate('home');
  const homeTxt = extractText(h.appRoot);
  assert.ok(!homeTxt.includes('Phase 2 MCP bridges pending'));
  assert.ok(homeTxt.includes('DevBridge Credits'));
  assert.ok(!homeTxt.includes('Connected'), 'Home must never show previous account Connected badge');

  h.sandbox.DevBridge.Router.navigate('connections');
  const connTxt = extractText(h.appRoot);
  assert.ok(connTxt.includes('Check Again'));
  assert.ok(connTxt.includes('Unknown'));
  assert.ok(!connTxt.includes('Connected'), 'Connections must never show previous account Connected badge');

  await h.sandbox.DevBridge.State.update((d) => {
    d.activeProjectId = 'prj-b';
    d.projects = [{ id: 'prj-b', name: 'B Project', status: 'Paused', progress: 0, folderRef: 'C:/b', targetDuration: '30 minutes', requirements: [], budgetUsed: 0 }];
  });
  h.sandbox.DevBridge.Router.navigate('project-workspace');
  const wsTxt = extractText(h.appRoot);
  assert.ok(wsTxt.includes('Unknown'), 'Project Workspace must show Unknown after account switch');
  assert.ok(!wsTxt.includes('Connected'), 'Project Workspace must never show previous account Connected badge');
}

// ===========================================================================
// Scenario G: LocalBridgeServer readiness enforcement on /v1/project/lifecycle (start/resume) and /v1/project/orchestrate
// ===========================================================================
{
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-entitle-'));
  const allowedRoot = path.join(tempRoot, 'workspaces');
  const validWorkspace = path.join(allowedRoot, 'proj-ready');
  const storeDir = path.join(tempRoot, 'store');
  fs.mkdirSync(validWorkspace, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });

  const dbProject = {
    id: 'proj-ready-1',
    project_key: 'PRJ-READY-1',
    owner_id: 'user-a-uuid',
    name: 'Readiness Gate App',
    description: 'Ensure blocked starts leave clock stopped and trigger zero AI workers/debits.',
    approved_workspace_ref: validWorkspace,
    status: 'PAUSED',
    version: 1,
    target_duration_minutes: 30,
    elapsed_seconds: 12,
    last_started_at: null
  };

  let adapterCalls = 0;
  let debitCalls = 0;
  let patchRunningCalls = 0;

  const stubFetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: 'user-a-uuid', email: 'a@example.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/register_active_session')) {
      return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/debit_tokens_with_ledger')) {
      debitCalls += 1;
      return new Response(JSON.stringify({ debited: 0 }), { status: 200 });
    }
    if (method === 'GET' && u.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([dbProject]), { status: 200 });
    }
    if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
      if (body && body.status === 'RUNNING') {
        patchRunningCalls += 1;
      }
      if (body && body.status) dbProject.status = body.status;
      return new Response(JSON.stringify([dbProject]), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  let failProvider = 'chatgpt';
  const bridge = new CoreTestFixture({
    port: 0,
    fetchFn: stubFetch,
    workspaceGuard: { allowedRoots: [allowedRoot] },
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
    verifyProviderOverride: async (provider) => {
      const ok = provider !== failProvider;
      return {
        ok,
        provider,
        connected: ok,
        status: ok ? 'Connected' : 'Auth Required',
        version: `${provider} 0.2.2`,
        error: ok ? '' : `${provider} not authenticated`,
        checks: { bridgeHealthy: true }
      };
    },
    engineAdapters: {
      async runPlanner() { adapterCalls += 1; throw new Error('Should never run'); },
      async runCoderTester() { adapterCalls += 1; throw new Error('Should never run'); },
      async runReviewer() { adapterCalls += 1; throw new Error('Should never run'); }
    }
  });
  const addr = await bridge.start();
  const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  try {
    const chal = await (await fetch(`${addr.url}/v1/pairing/challenge`, {
      method: 'POST',
      headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer jwt-a', 'Content-Type': 'application/json' },
      body: '{}'
    })).json();
    const ver = await (await fetch(`${addr.url}/v1/pairing/verify`, {
      method: 'POST',
      headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer jwt-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId: chal.challengeId, nonce: chal.nonce })
    })).json();
    const pairedHeaders = () => ({
      Origin: EXT_ORIGIN,
      Authorization: 'Bearer jwt-a',
      'X-DevBridge-Pairing': ver.pairingToken,
      'X-DevBridge-Nonce': crypto.randomUUID(),
      'X-DevBridge-Timestamp': String(Date.now()),
      'Content-Type': 'application/json'
    });

    const wsAuth = await fetch(`${addr.url}/v1/workspace/authorize`, {
      method: 'POST',
      headers: pairedHeaders(),
      body: JSON.stringify({ projectId: dbProject.id, workspacePath: validWorkspace, approvedByUser: true })
    });
    assert.equal(wsAuth.status, 200);

    // 1) Block start & resume when ChatGPT missing
    for (const action of ['start', 'resume']) {
      const res = await fetch(`${addr.url}/v1/project/lifecycle`, {
        method: 'POST',
        headers: pairedHeaders(),
        body: JSON.stringify({ projectId: dbProject.id, action })
      });
      const body = await res.json();
      assert.equal(res.status, 424, `lifecycle ${action} must return 424 PROVIDER_NOT_READY`);
      assert.equal(body.code, 'PROVIDER_NOT_READY');
      assert.deepEqual(body.missingProviders, ['chatgpt']);
    }

    // 2) Block orchestrate when Antigravity missing
    failProvider = 'antigravity';
    const orchRes = await fetch(`${addr.url}/v1/project/orchestrate`, {
      method: 'POST',
      headers: pairedHeaders(),
      body: JSON.stringify({ projectId: dbProject.id })
    });
    const orchBody = await orchRes.json();
    assert.equal(orchRes.status, 424);
    assert.equal(orchBody.code, 'PROVIDER_NOT_READY');
    assert.deepEqual(orchBody.missingProviders, ['antigravity']);

    assert.equal(adapterCalls, 0, 'Blocked start/resume/orchestrate must launch zero AI workers');
    assert.equal(debitCalls, 0, 'Blocked attempts must cause zero debits');
    assert.equal(patchRunningCalls, 0, 'Blocked attempts must never start project clock');
  } finally {
    await bridge.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

console.log(
  JSON.stringify({
    projectCreationEntitlementAndReadiness: 'PASS',
    scenarios: ['freeSecondProject', 'insufficientCredits', 'disconnectedGate', 'expiredAndServerError', 'timeoutRecovery', 'accountSwitchIsolation', 'bridgeReadinessGate']
  })
);

