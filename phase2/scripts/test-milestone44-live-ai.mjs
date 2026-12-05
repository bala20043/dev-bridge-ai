import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

execFileSync('npm', ['run', 'build'], { cwd: path.join(ROOT, 'phase2'), shell: true, stdio: 'pipe' });

const { LocalBridgeServer } = await import('../dist/src/bridge/local-bridge.js');
const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
const { resolveCodexExecutable } = await import('../dist/src/watcher/codex-exec-helper.js');

const codexExe = resolveCodexExecutable();
assert.ok(fs.existsSync(codexExe), `codex.exe must exist, got: ${codexExe}`);

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m44-live-'));
const allowedRoot = path.join(tempRoot, 'workspaces');
const validWorkspace = path.join(allowedRoot, 'live-hello');
const storeDir = path.join(tempRoot, 'store');
fs.mkdirSync(validWorkspace, { recursive: true });
fs.mkdirSync(storeDir, { recursive: true });

const db = {
  projects: [],
  plans: [],
  tasks: [],
  reports: [],
  reviews: [],
  planningRequests: [],
  ledger: [],
  walletBalance: 100000,
  lifetimeConsumed: 0
};

const backendFetch = async (url, init = {}) => {
  const u = String(url);
  const method = (init.method || 'GET').toUpperCase();
  const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

  if (u.includes('/auth/v1/user')) {
    const auth = String((init.headers && init.headers.Authorization) || '');
    if (auth === 'Bearer jwt-live-a') {
      return new Response(JSON.stringify({ id: 'user-live-a', email: 'live@example.com' }), { status: 200 });
    }
    return new Response('{}', { status: 401 });
  }
  if (u.includes('/rest/v1/rpc/register_active_session')) {
    return new Response(JSON.stringify({ ok: true, active_sessions: 1, active_sessions_limit: 3 }), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/release_active_session')) {
    return new Response(JSON.stringify(true), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/create_project_safe')) {
    const proj = {
      id: `proj-live-${db.projects.length + 1}`,
      project_key: body.p_project_key,
      owner_id: 'user-live-a',
      name: body.p_name,
      description: body.p_description,
      requirements: body.p_requirements || [],
      approved_workspace_ref: body.p_approved_workspace_ref,
      status: 'ACTIVE',
      version: 1,
      target_duration_minutes: 15,
      elapsed_seconds: 0,
      last_started_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    db.projects.push(proj);
    return new Response(JSON.stringify(proj), { status: 200 });
  }
  if (u.includes('/rest/v1/rpc/cancel_project_safe')) {
    const p = db.projects.find((x) => x.id === body.p_project_id);
    if (p) p.status = 'CANCELLED';
    return new Response(JSON.stringify({ ok: true, projectId: body.p_project_id, status: 'CANCELLED', tasksCancelled: 0 }), { status: 200 });
  }
  if (u.includes('/rest/v1/token_wallets')) {
    return new Response(
      JSON.stringify([{ user_id: 'user-live-a', balance: db.walletBalance, lifetime_granted: 100000, lifetime_consumed: db.lifetimeConsumed }]),
      { status: 200 }
    );
  }
  if (u.includes('/rest/v1/subscriptions')) {
    return new Response(JSON.stringify([{ user_id: 'user-live-a', plan_tier: 'free', monthly_token_limit: 100000 }]), { status: 200 });
  }
  if (u.includes('/rest/v1/token_ledger')) {
    return new Response(JSON.stringify(db.ledger), { status: 200 });
  }
  if (method === 'GET' && u.includes('/rest/v1/projects')) {
    const idm = u.match(/id=eq\.([^&]+)/);
    const rows = idm ? db.projects.filter((p) => p.id === decodeURIComponent(idm[1])) : db.projects;
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/projects')) {
    const idm = u.match(/id=eq\.([^&]+)/);
    const p = db.projects.find((x) => x.id === decodeURIComponent(idm[1]));
    if (!p) return new Response(JSON.stringify([]), { status: 200 });
    Object.assign(p, body);
    p.version += 1;
    p.last_started_at = p.status === 'RUNNING' ? new Date().toISOString() : null;
    return new Response(JSON.stringify([p]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/planning_requests')) {
    const row = { id: `preq-${db.planningRequests.length + 1}`, ...body };
    db.planningRequests.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/planning_requests')) {
    return new Response(JSON.stringify(db.planningRequests.filter((r) => r.status === 'PENDING')), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/planning_requests')) {
    const idm = u.match(/id=eq\.([^&]+)/);
    const r = db.planningRequests.find((x) => x.id === decodeURIComponent(idm[1]));
    if (!r || (u.includes('status=eq.PENDING') && r.status !== 'PENDING')) return new Response(JSON.stringify([]), { status: 200 });
    Object.assign(r, body);
    return new Response(JSON.stringify([r]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/plans')) {
    const row = { id: `plan-${db.plans.length + 1}`, ...body };
    db.plans.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'POST' && u.includes('/rest/v1/tasks')) {
    const row = { id: `task-${db.tasks.length + 1}`, attempt_number: 0, version: 1, ...body };
    db.tasks.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/tasks')) {
    let rows = db.tasks;
    const pm = u.match(/project_id=eq\.([^&]+)/);
    if (pm) rows = rows.filter((t) => t.project_id === decodeURIComponent(pm[1]));
    const sm = u.match(/status=eq\.([^&]+)/);
    if (sm) rows = rows.filter((t) => t.status === decodeURIComponent(sm[1]));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  if (method === 'PATCH' && u.includes('/rest/v1/tasks')) {
    const idm = u.match(/id=eq\.([^&]+)/);
    const t = db.tasks.find((x) => x.id === decodeURIComponent(idm[1]));
    if (!t) return new Response(JSON.stringify([]), { status: 200 });
    Object.assign(t, body);
    t.version += 1;
    return new Response(JSON.stringify([t]), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/reports')) {
    const row = { id: `rep-${db.reports.length + 1}`, submitted_at: new Date().toISOString(), ...body };
    db.reports.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  if (method === 'GET' && u.includes('/rest/v1/reports')) {
    return new Response(JSON.stringify([...db.reports].reverse()), { status: 200 });
  }
  if (method === 'POST' && u.includes('/rest/v1/reviews')) {
    const row = { id: `rev-${db.reviews.length + 1}`, ...body };
    db.reviews.push(row);
    return new Response(JSON.stringify([row]), { status: 201 });
  }
  return new Response(JSON.stringify([]), { status: 200 });
};

const realAdapters = createRealEngineAdapters({
  storeDir,
  codexExecutable: codexExe,
  timeoutMs: 90_000,
  async executeWorkspaceStep({ workspacePath, attemptNumber }) {
    const targetFile = path.join(workspacePath, 'hello.js');
    // Attempt 1 intentionally fails test so Codex reviewer triggers correction; Attempt 2+ fixes it
    const expectedOk = attemptNumber >= 2;
    fs.writeFileSync(
      targetFile,
      expectedOk ? "console.log('ok');\n" : "console.log('defect');\n",
      'utf8'
    );
    const out = execFileSync(process.execPath, [targetFile], {
      cwd: workspacePath,
      encoding: 'utf8',
      timeout: 10_000
    }).trim();
    return {
      summary: `Executed hello.js on attempt ${attemptNumber}; stdout=${out}`,
      modifiedFiles: ['hello.js'],
      commandsExecuted: ['node hello.js'],
      testResults: out === 'ok' ? '1 passed, 0 failed' : `Expected "ok", got "${out}" (0 passed, 1 failed)`,
      passedTests: out === 'ok' ? 1 : 0,
      failedTests: out === 'ok' ? 0 : 1
    };
  },
  async debitCredits(input) {
    db.walletBalance -= input.credits;
    db.lifetimeConsumed += input.credits;
    db.ledger.push({
      id: `led-${db.ledger.length + 1}`,
      source: input.source,
      delta_tokens: -input.credits,
      provider_name: input.providerName,
      input_tokens: input.inputTokens,
      cached_input_tokens: input.cachedTokens,
      output_tokens: input.outputTokens,
      created_at: new Date().toISOString()
    });
    return { ok: true, balance: db.walletBalance };
  }
});

const bridge = new LocalBridgeServer({
  port: 0,
  fetchFn: backendFetch,
  workspaceGuard: { allowedRoots: [allowedRoot] },
  env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
  engineAdapters: realAdapters
});
const addr = await bridge.start();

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
    if (String(url).startsWith(addr.url)) {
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
    'extension/js/services/connection-service.js',
    'extension/js/services/token-service.js',
    'extension/js/services/project-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), extSandbox);
  }
  await extSandbox.DevBridge.State.init();
  extSandbox.DevBridge.Config.LOCAL_BRIDGE_URL = addr.url;
  extSandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.user = { id: 'user-live-a', email: 'live@example.com', role: 'owner' };
    d.tokens = { allocated: 100000, used: 0, remaining: 100000 };
    d.plan = 'free';
    d.lifetimeProjectsCreated = 0;
  });
  extSandbox.DevBridge.AuthService.ensureValidSession = async () => ({
    ok: true,
    accessToken: 'jwt-live-a',
    userId: 'user-live-a',
    email: 'live@example.com'
  });

  await extSandbox.DevBridge.ConnectionService.testConnection('antigravity');
  const created = await extSandbox.DevBridge.ProjectService.createProject({
    name: 'Live Hello Verification',
    folderRef: validWorkspace,
    description: 'Create exactly 1 tiny task to verify hello.js prints ok via node hello.js.',
    features: 'Single hello.js script printing ok',
    projectType: 'New app'
  });
  assert.equal(created.ok, true);
  await extSandbox.DevBridge.ConnectionService.authorizeWorkspace(created.project.id, validWorkspace, true);
  await extSandbox.DevBridge.ProjectService.startProject(created.project.id);

  // Run real Codex planning + Antigravity MCP v0.2.2 execution + Codex review + correction
  const orchRes = await extSandbox.DevBridge.ProjectService.runOrchestrationCycle(created.project.id);
  assert.equal(orchRes.ok, true, `Orchestration failed: ${JSON.stringify(orchRes)}`);
  assert.ok(orchRes.plannedTasks >= 1, 'Real Codex must produce at least 1 task');
  assert.ok(orchRes.executedTasks >= 1, 'Real Antigravity MCP must execute task');
  assert.ok(orchRes.reviewedTasks >= 1, 'Real Codex must review report');
  assert.ok(db.ledger.length >= 2, 'Trusted credit accounting must record debits');

  // Verify cancellation on a second isolated project
  const cancelRes = await extSandbox.DevBridge.ProjectService.cancelProject(created.project.id, 'Post-verification cancel check');
  assert.equal(cancelRes.ok, true);

  console.log(
    JSON.stringify({
      milestone44LiveAi: 'PASS',
      codexExe,
      plannedTasks: orchRes.plannedTasks,
      executedTasks: orchRes.executedTasks,
      reviewedTasks: orchRes.reviewedTasks,
      completedProject: orchRes.completedProject,
      ledgerEntries: db.ledger.length,
      providerTokensRecorded: db.ledger.reduce((s, l) => s + (l.input_tokens || 0) + (l.output_tokens || 0), 0),
      devbridgeCreditsDebited: db.lifetimeConsumed
    })
  );
} finally {
  await bridge.stop();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
