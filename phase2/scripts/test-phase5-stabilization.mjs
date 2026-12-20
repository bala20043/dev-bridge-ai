import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PHASE2_ROOT, '..');

const { verifyInRealBrowser, findLocalChromiumExecutable } = await import(
  '../dist/src/verification/browser-verifier.js'
);
const codexHelper = await import('../dist/src/watcher/codex-exec-helper.js');
const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
const { LocalBridgeServer } = await import('../dist/src/bridge/local-bridge.js');
const { parseProjectBrief } = await import('../dist/src/verification/brief-parser.js');

const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

// ===========================================================================
// SECTION 1: Generic browser verification must validate requested behavior
// ===========================================================================
test('SECTION 1: Dark mode button displaying "Help opened" fails; real theme toggle passes; unsupported flow returns UNVERIFIED', async () => {
  const browserPath = findLocalChromiumExecutable();
  assert.ok(browserPath, 'Local Chromium/Edge executable required for real browser verification');

  const server = http.createServer((req, res) => {
    const u = req.url || '/';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (u === '/fake-dark') {
      res.end(`<!doctype html><html><body style="background:#ffffff;color:#111111">
        <button id="dm" onclick="document.getElementById('out').textContent='Help opened'">Dark mode</button>
        <div id="out"></div>
      </body></html>`);
      return;
    }
    if (u === '/real-dark') {
      res.end(`<!doctype html><html><body style="background:#ffffff;color:#111111">
        <button id="dm" aria-pressed="false" onclick="document.documentElement.setAttribute('data-theme','dark');document.body.style.backgroundColor='rgb(17, 24, 39)';document.body.style.color='rgb(249, 250, 251)';this.setAttribute('aria-pressed','true');">Dark mode</button>
      </body></html>`);
      return;
    }
    res.end(`<!doctype html><html><body>
      <button id="exp" onclick="document.getElementById('msg').textContent='Clicked'">Export PDF chart</button>
      <div id="msg"></div>
    </body></html>`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const fakeDark = await verifyInRealBrowser({
      url: `${baseUrl}/fake-dark`,
      interactionFlows: [
        {
          requirementId: 'REQ-DARK-1',
          kind: 'general',
          keywords: ['dark mode', 'theme'],
          requirementText: 'Toggle dark mode theme'
        }
      ],
      timeoutMs: 12_000
    });
    assert.equal(fakeDark.passed, false, 'Dark mode button showing "Help opened" MUST fail');

    const realDark = await verifyInRealBrowser({
      url: `${baseUrl}/real-dark`,
      interactionFlows: [
        {
          requirementId: 'REQ-DARK-2',
          kind: 'general',
          keywords: ['dark mode', 'theme'],
          requirementText: 'Toggle dark mode theme'
        }
      ],
      timeoutMs: 12_000
    });
    assert.equal(realDark.passed, true, `Genuine dark mode toggle should pass: ${realDark.reason}`);

    const unsupported = await verifyInRealBrowser({
      url: `${baseUrl}/unsupported`,
      interactionFlows: [
        {
          requirementId: 'REQ-PDF-1',
          kind: 'general',
          keywords: ['export pdf', 'chart'],
          requirementText: 'Export PDF chart with embedded legend'
        }
      ],
      timeoutMs: 12_000
    });
    assert.equal(unsupported.passed, false, 'Unsupported generic UI flow MUST NOT pass on unrelated text change');
    assert.match(unsupported.reason, /UNVERIFIED/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ===========================================================================
// SECTION 2: Provider authentication & Windows executable discovery
// ===========================================================================
test('SECTION 2: Codex login status rejects "Not logged in" and non-zero exit; Windows discovery includes npm/PATH/CODEX_CLI_PATH', () => {
  assert.equal(typeof codexHelper.evaluateCodexLoginStatus, 'function', 'evaluateCodexLoginStatus helper must exist');
  assert.equal(codexHelper.evaluateCodexLoginStatus(0, 'Not logged in', '').authenticated, false);
  assert.equal(codexHelper.evaluateCodexLoginStatus(0, '', 'Not logged in').authenticated, false);
  assert.equal(codexHelper.evaluateCodexLoginStatus(1, 'Logged in using ChatGPT', '').authenticated, false);
  assert.equal(codexHelper.evaluateCodexLoginStatus(0, 'Logged out. Please run codex login.', '').authenticated, false);
  assert.equal(codexHelper.evaluateCodexLoginStatus(0, 'Token expired — not logged in', '').authenticated, false);
  assert.equal(codexHelper.evaluateCodexLoginStatus(0, 'Logged in using ChatGPT', '').authenticated, true);

  // Verify CODEX_CLI_PATH and npm global directory discovery
  const tmp = makeTempDir('devbridge-codex-disc-');
  const fakeNpmDir = path.join(tmp, 'npm');
  fs.mkdirSync(fakeNpmDir, { recursive: true });
  const fakeCodexCmd = path.join(fakeNpmDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  fs.writeFileSync(fakeCodexCmd, 'echo ok\n', 'utf8');
  const fakeExplicit = path.join(tmp, 'custom-codex.exe');
  fs.writeFileSync(fakeExplicit, 'stub', 'utf8');

  try {
    assert.equal(typeof codexHelper.tryResolveCodexExecutable, 'function', 'tryResolveCodexExecutable must exist');
    const explicitHit = codexHelper.tryResolveCodexExecutable({
      env: { CODEX_CLI_PATH: fakeExplicit, APPDATA: tmp, PATH: '' },
      skipAppx: true
    });
    assert.equal(explicitHit.found, true);
    assert.equal(explicitHit.path, fakeExplicit);

    const npmHit = codexHelper.tryResolveCodexExecutable({
      env: { CODEX_CLI_PATH: '', APPDATA: tmp, PATH: '' },
      skipAppx: true
    });
    assert.equal(npmHit.found, true);
    assert.equal(npmHit.path, fakeCodexCmd);

    const pathHit = codexHelper.tryResolveCodexExecutable({
      env: { CODEX_CLI_PATH: '', APPDATA: path.join(tmp, 'empty'), PATH: fakeNpmDir },
      skipAppx: true
    });
    assert.equal(pathHit.found, true);
    assert.equal(pathHit.path, fakeCodexCmd);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('SECTION 2b: LocalBridgeServer rejects "Not logged in" Codex fake binary and distinguishes Antigravity install vs auth', async () => {
  const tmp = makeTempDir('devbridge-auth-bridge-');
  const fakeCodexJs = path.join(tmp, 'fake-codex.cmd');
  const storeDir = path.join(tmp, 'store');
  fs.mkdirSync(storeDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(
      fakeCodexJs,
      '@echo off\r\nif "%1"=="--version" (echo codex-cli 0.99.0 & exit /b 0)\r\nif "%1"=="login" (echo Not logged in & exit /b 0)\r\nexit /b 1\r\n',
      'utf8'
    );
  } else {
    fs.writeFileSync(
      fakeCodexJs,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.99.0"; exit 0; fi\nif [ "$1" = "login" ]; then echo "Not logged in"; exit 0; fi\nexit 1\n',
      { mode: 0o755 }
    );
  }

  const prevCodex = process.env.CODEX_CLI_PATH;
  process.env.CODEX_CLI_PATH = fakeCodexJs;
  const bridge = new LocalBridgeServer({
    port: 0,
    storeDir,
    env: { ...process.env, CODEX_CLI_PATH: fakeCodexJs },
    fetchFn: async (url) => {
      if (String(url).includes('/auth/v1/user')) {
        return new Response(JSON.stringify({ id: 'u-auth-1', email: 'a@example.com' }), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    }
  });
  try {
    const cg = await bridge.verifyProviderRespectingPreference('chatgpt', 'u-auth-1', { explicitConnect: false });
    assert.equal(cg.connected, false, 'Codex "Not logged in" must NEVER return Connected');
    assert.equal(cg.checks.codexAuthenticated, false);
    assert.equal(cg.status, 'Auth Required');

    // Manual disconnect must still win over explicitConnect=false
    const agInfo = await bridge.verifyProviderRespectingPreference('antigravity', 'u-auth-1', { explicitConnect: false });
    assert.ok('authStatus' in agInfo.checks, 'Antigravity checks must report distinct authStatus');
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = prevCodex;
    await bridge.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// SECTION 3: Disconnect synchronization (503/timeout/lost response + reconcile)
// ===========================================================================
test('SECTION 3: Disconnect never fakes stop confirmation on 503/timeout; persists pending disconnect and reconciles on reconnect', async () => {
  let mode = '503';
  let disconnectCalls = 0;
  let pausedOnBridge = false;
  let supabasePaused = false;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/v1/health')) {
      return new Response(JSON.stringify({ ok: true, version: '0.2.2' }), { status: 200 });
    }
    if (u.includes('/v1/pairing/challenge')) {
      return new Response(JSON.stringify({ ok: true, challengeId: 'c1', nonce: 'n1' }), { status: 200 });
    }
    if (u.includes('/v1/pairing/verify')) {
      return new Response(JSON.stringify({ ok: true, pairingId: 'p1', pairingToken: 'pt1', expiresAt: Date.now() + 300_000 }), { status: 200 });
    }
    if (u.includes('/v1/connections/disconnect')) {
      disconnectCalls += 1;
      if (mode === '503') {
        return new Response(JSON.stringify({ ok: false, message: 'Bridge overloaded' }), { status: 503 });
      }
      if (mode === 'timeout') {
        throw new DOMException('Timed out', 'AbortError');
      }
      pausedOnBridge = true;
      return new Response(
        JSON.stringify({
          ok: true,
          provider: 'chatgpt',
          connected: false,
          manuallyDisconnected: true,
          stopConfirmed: true,
          pausedProjects: ['proj-1']
        }),
        { status: 200 }
      );
    }
    if (u.includes('/v1/pairing/revoke')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects') && String(init.method || 'GET') === 'PATCH') {
      supabasePaused = true;
      return new Response(JSON.stringify([{ id: 'proj-1', status: 'PAUSED' }]), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/register_active_session')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (u.includes('/rest/v1/rpc/release_active_session')) {
      return new Response(JSON.stringify(true), { status: 200 });
    }
    if (u.includes('/v1/connections/verify')) {
      const p = new URL(u).searchParams.get('provider');
      return new Response(
        JSON.stringify({
          ok: true,
          connected: p === 'antigravity',
          status: p === 'antigravity' ? 'Connected' : 'Disconnected',
          manuallyDisconnected: p === 'chatgpt',
          version: '0.2.2',
          checks: { bridgeHealthy: true }
        }),
        { status: 200 }
      );
    }
    return new Response('[]', { status: 200 });
  };

  const sandbox = {
    window: null,
    fetch: mockFetch,
    crypto: globalThis.crypto,
    TextEncoder,
    URL,
    AbortController,
    DOMException,
    setTimeout,
    clearTimeout,
    localStorage: createStorageMock()
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  for (const rel of [
    'extension/js/config.js',
    'extension/js/storage.js',
    'extension/demo/demo-data.js',
    'extension/js/state.js',
    'extension/js/services/auth-service.js',
    'extension/js/services/connection-service.js'
  ]) {
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'), sandbox);
  }
  await sandbox.DevBridge.State.init();
  await sandbox.DevBridge.State.update((d) => {
    d.auth.status = 'signed_in';
    d.auth.userId = 'u-dis-1';
    d.auth.user = { id: 'u-dis-1', email: 'dis@example.com' };
    d.connections.chatgpt.status = 'Connected';
    d.connections.antigravity.status = 'Connected';
    d.projects = [{ id: 'proj-1', dbStatus: 'RUNNING', status: 'In Progress', version: 1 }];
  });
  sandbox.DevBridge.AuthService.ensureValidSession = async () => ({
    ok: true,
    userId: 'u-dis-1',
    accessToken: 'jwt-dis-1'
  });

  // 1) HTTP 503 during disconnect -> MUST NOT report stopConfirmed=true
  const res503 = await sandbox.DevBridge.ConnectionService.disconnect('chatgpt');
  assert.equal(res503.stopConfirmed, false, 'HTTP 503 must NOT report confirmed stop');
  assert.equal(res503.pendingDisconnectSync, true, 'Must persist pending disconnect sync');
  assert.equal(res503.manuallyDisconnected, true);

  // 2) Timeout during disconnect -> still unconfirmed and pending
  mode = 'timeout';
  const resTo = await sandbox.DevBridge.ConnectionService.disconnect('chatgpt');
  assert.equal(resTo.stopConfirmed, false);
  assert.equal(resTo.pendingDisconnectSync, true);

  // 3) Reconnect -> pending disconnect MUST reconcile automatically and confirm pause
  mode = 'ok';
  assert.equal(typeof sandbox.DevBridge.ConnectionService.reconcilePendingDisconnects, 'function');
  const rec = await sandbox.DevBridge.ConnectionService.reconcilePendingDisconnects();
  assert.equal(rec.ok, true);
  assert.equal(pausedOnBridge, true, 'Pending disconnect must be delivered on reconnect');
  assert.equal(rec.remainingPending.length, 0);
  assert.ok(disconnectCalls >= 3);
  assert.ok(supabasePaused || pausedOnBridge);
});

// ===========================================================================
// SECTION 4: Duplicate planning prevention (fresh IN_PROGRESS & failed reads)
// ===========================================================================
test('SECTION 4: Fresh IN_PROGRESS planning request is NOT reclaimed on restart; failed task read fails closed', async () => {
  const tmp = makeTempDir('devbridge-dup-plan-');
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  let plannerCalls = 0;
  let tasksHttpStatus = 200;
  const freshPlanReq = {
    id: 'preq-fresh-1',
    project_id: 'p-dp-1',
    owner_id: 'u-dp',
    goal_summary: 'App',
    status: 'IN_PROGRESS',
    updated_at: new Date().toISOString()
  };

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = String(init.method || 'GET').toUpperCase();
    if (u.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([{ id: 'p-dp-1', owner_id: 'u-dp', status: 'RUNNING', version: 1, target_duration_minutes: 30, elapsed_seconds: 0 }]), { status: 200 });
    }
    if (u.includes('/rest/v1/token_wallets')) {
      return new Response(JSON.stringify([{ balance: 10_000 }]), { status: 200 });
    }
    if (u.includes('/rest/v1/token_ledger')) {
      return new Response('[]', { status: 200 });
    }
    if (u.includes('/rest/v1/reports')) return new Response('[]', { status: 200 });
    if (u.includes('/rest/v1/reviews')) return new Response('[]', { status: 200 });
    if (u.includes('/rest/v1/plans')) return new Response('[]', { status: 200 });
    if (u.includes('/rest/v1/planning_requests')) {
      if (method === 'PATCH') {
        Object.assign(freshPlanReq, JSON.parse(String(init.body || '{}')));
        return new Response(JSON.stringify([freshPlanReq]), { status: 200 });
      }
      return new Response(JSON.stringify([freshPlanReq]), { status: 200 });
    }
    if (u.includes('/rest/v1/tasks')) {
      if (tasksHttpStatus !== 200) {
        return new Response(JSON.stringify({ message: 'Database unavailable' }), { status: tasksHttpStatus });
      }
      return new Response('[]', { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  try {
    const orch = new EngineOrchestrator({ fetchFn: mockFetch, env: { ...process.env, DEVBRIDGE_STORE_DIR: path.join(tmp, 'store') } });
    const adapters = {
      runPlanner: async () => { plannerCalls += 1; throw new Error('Should never run planner'); },
      runWorker: async () => { throw new Error('unused'); },
      runReviewer: async () => { throw new Error('unused'); }
    };

    // Fresh IN_PROGRESS planning request on restart (iter === 0) MUST NOT be reclaimed!
    const r1 = await orch.runProjectCycle({
      userId: 'u-dp',
      accessToken: 'tok',
      projectId: 'p-dp-1',
      workspacePath: ws,
      adapters,
      debitCredits: async () => ({ ok: true, balance: 9500 })
    });
    assert.equal(plannerCalls, 0, 'Fresh IN_PROGRESS planning request must NOT trigger duplicate planner');
    assert.equal(freshPlanReq.status, 'IN_PROGRESS', 'Fresh IN_PROGRESS status must stay intact');
    assert.notEqual(r1.pausedReason, 'PLANNING_ERROR');

    // Failed tasks read (503) MUST fail closed with zero planner calls!
    freshPlanReq.status = 'PENDING';
    tasksHttpStatus = 503;
    const r2 = await orch.runProjectCycle({
      userId: 'u-dp',
      accessToken: 'tok',
      projectId: 'p-dp-1',
      workspacePath: ws,
      adapters,
      debitCredits: async () => ({ ok: true, balance: 9500 })
    });
    assert.equal(plannerCalls, 0, 'Failed task read must NOT trigger planning');
    assert.equal(r2.ok, false);
    assert.equal(r2.pausedReason, 'CLOUD_READ_FAILED');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// SECTION 5: Credit accounting (500/1500/300, no parallel overspend, reconcile plan, fail on ledger error)
// ===========================================================================
test('SECTION 5: Prevents parallel overspend, reconciles missing planning debit (500), and pauses on ledger read failure', async () => {
  const tmp = makeTempDir('devbridge-credits-');
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });

  const debits = [];
  let walletBalance = 2000; // Enough for ONE 1500-credit dev task, NOT two in parallel!
  let ledgerStatus = 200;
  let concurrentWorkers = 0;
  let maxConcurrentWorkers = 0;
  const tasks = [
    { id: 't-c1', task_key: 'T1', project_id: 'p-cr', owner_id: 'u-cr', status: 'READY', version: 1, attempt_number: 0, title: 'Task 1', instructions: 'Build A', target_files: ['a.js'], depends_on: [] },
    { id: 't-c2', task_key: 'T2', project_id: 'p-cr', owner_id: 'u-cr', status: 'READY', version: 1, attempt_number: 0, title: 'Task 2', instructions: 'Build B', target_files: ['b.js'], depends_on: [] }
  ];
  const plans = [{ id: 'pl-1', project_id: 'p-cr', owner_id: 'u-cr', plan_key: 'P1' }];
  const planReqs = [{ id: 'preq-1', project_id: 'p-cr', owner_id: 'u-cr', status: 'COMPLETED' }];
  const ledger = [];

  const mockFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.pathname.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([{ id: 'p-cr', owner_id: 'u-cr', status: 'RUNNING', version: 1, target_duration_minutes: 30, elapsed_seconds: 0 }]), { status: 200 });
    }
    if (u.pathname.includes('/rest/v1/token_wallets')) {
      return new Response(JSON.stringify([{ balance: walletBalance }]), { status: 200 });
    }
    if (u.pathname.includes('/rest/v1/token_ledger')) {
      if (ledgerStatus !== 200) return new Response(JSON.stringify({ message: 'ledger unavailable' }), { status: ledgerStatus });
      return new Response(JSON.stringify(ledger), { status: 200 });
    }
    if (u.pathname.includes('/rest/v1/plans')) return new Response(JSON.stringify(plans), { status: 200 });
    if (u.pathname.includes('/rest/v1/planning_requests')) return new Response(JSON.stringify(planReqs), { status: 200 });
    if (u.pathname.includes('/rest/v1/reports')) return new Response('[]', { status: 200 });
    if (u.pathname.includes('/rest/v1/reviews')) return new Response('[]', { status: 200 });
    if (u.pathname.includes('/rest/v1/tasks')) {
      if (method === 'PATCH') {
        const tid = u.searchParams.get('id')?.replace(/^eq\./, '');
        const t = tasks.find((x) => x.id === tid);
        if (t) { Object.assign(t, body); t.version += 1; return new Response(JSON.stringify([t]), { status: 200 }); }
        return new Response('[]', { status: 200 });
      }
      return new Response(JSON.stringify(tasks), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  try {
    const orch = new EngineOrchestrator({
      fetchFn: mockFetch,
      maxParallelWorkers: 2,
      maxAiCallsPerCycle: 2,
      env: { ...process.env, DEVBRIDGE_STORE_DIR: path.join(tmp, 'store') }
    });

    // 1) Ledger read failure MUST pause new billable execution without launching workers
    ledgerStatus = 503;
    let workerRan = false;
    const ledFailRes = await orch.runProjectCycle({
      userId: 'u-cr',
      accessToken: 'tok',
      projectId: 'p-cr',
      workspacePath: ws,
      adapters: {
        runPlanner: async () => { throw new Error('unused'); },
        runWorker: async () => { workerRan = true; throw new Error('must not run'); },
        runReviewer: async () => { throw new Error('unused'); },
        debitCredits: async (input) => { debits.push(input); return { ok: true, balance: walletBalance }; }
      }
    });
    assert.equal(workerRan, false, 'Must not launch billable worker when ledger read fails');
    assert.equal(ledFailRes.ok, false);
    assert.equal(ledFailRes.pausedReason, 'LEDGER_READ_FAILED');

    // 2) Healthy ledger -> reconciles missing planning debit (500), leaves balance 1500, runs AT MOST 1 parallel 1500-credit worker!
    ledgerStatus = 200;
    await orch.runProjectCycle({
      userId: 'u-cr',
      accessToken: 'tok',
      projectId: 'p-cr',
      workspacePath: ws,
      adapters: {
        runPlanner: async () => { throw new Error('unused'); },
        runWorker: async (ctx) => {
          concurrentWorkers += 1;
          maxConcurrentWorkers = Math.max(maxConcurrentWorkers, concurrentWorkers);
          await new Promise((r) => setTimeout(r, 60));
          concurrentWorkers -= 1;
          return {
            reportKey: `R-${ctx.task.id}`,
            implementationSummary: 'Done',
            modifiedFiles: ['a.js'],
            commandsExecuted: ['node -v'],
            testResults: '1 passed',
            passedTests: 1,
            failedTests: 0,
            completionStatus: 'READY_FOR_REVIEW',
            creditsUsed: 1500
          };
        },
        runReviewer: async () => ({
          reviewKey: 'RV',
          reviewDecision: 'ACCEPTED',
          reviewSummary: 'OK',
          creditsUsed: 300
        }),
        debitCredits: async (input) => {
          if (walletBalance < input.credits) return { ok: false, balance: walletBalance };
          walletBalance -= input.credits;
          debits.push(input);
          ledger.push({ idempotency_key: input.idempotencyKey });
          return { ok: true, balance: walletBalance };
        }
      }
    });

    assert.ok(
      debits.some((d) => d.idempotencyKey === 'debit:plan:preq-1' && d.credits === 500),
      `Expected reconciled planning debit (500 credits), got ${JSON.stringify(debits)}`
    );
    assert.equal(maxConcurrentWorkers, 1, 'Must cap parallel workers to affordable balance (never overspend)');
    assert.ok(walletBalance >= 0, 'Wallet balance must never go negative');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// SECTION 6: Lease ownership loss blocks stale report submission
// ===========================================================================
test('SECTION 6: Stale worker whose lease is stolen throws LEASE_OWNERSHIP_LOST and does NOT submit a report', async () => {
  const tmp = makeTempDir('devbridge-lease-');
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const task = {
    id: 't-lease-1',
    task_key: 'TL1',
    project_id: 'p-ls',
    owner_id: 'u-ls',
    status: 'READY',
    version: 1,
    attempt_number: 0,
    claim_session_id: null,
    title: 'Lease Task',
    instructions: 'Build X',
    target_files: ['x.js'],
    depends_on: []
  };
  let reportPostCount = 0;

  const mockFetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = String(init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (u.pathname.includes('/rest/v1/projects')) {
      return new Response(JSON.stringify([{ id: 'p-ls', owner_id: 'u-ls', status: 'RUNNING', version: 1, target_duration_minutes: 30, elapsed_seconds: 0 }]), { status: 200 });
    }
    if (u.pathname.includes('/rest/v1/token_wallets')) return new Response(JSON.stringify([{ balance: 10_000 }]), { status: 200 });
    if (u.pathname.includes('/rest/v1/token_ledger')) return new Response('[]', { status: 200 });
    if (u.pathname.includes('/rest/v1/plans')) return new Response('[]', { status: 200 });
    if (u.pathname.includes('/rest/v1/planning_requests')) return new Response('[]', { status: 200 });
    if (u.pathname.includes('/rest/v1/reviews')) return new Response('[]', { status: 200 });
    if (u.pathname.includes('/rest/v1/reports')) {
      if (method === 'POST') reportPostCount += 1;
      return new Response('[]', { status: 200 });
    }
    if (u.pathname.includes('/rest/v1/tasks')) {
      if (method === 'PATCH') {
        const expVer = Number(u.searchParams.get('version')?.replace(/^eq\./, ''));
        if (Number.isFinite(expVer) && task.version !== expVer) {
          return new Response('[]', { status: 200 });
        }
        const expSid = u.searchParams.get('claim_session_id')?.replace(/^eq\./, '');
        if (expSid && task.claim_session_id !== expSid) {
          return new Response('[]', { status: 200 });
        }
        Object.assign(task, body);
        task.version += 1;
        return new Response(JSON.stringify([task]), { status: 200 });
      }
      return new Response(JSON.stringify([task]), { status: 200 });
    }
    return new Response('[]', { status: 200 });
  };

  try {
    const orch = new EngineOrchestrator({ fetchFn: mockFetch, env: { ...process.env, DEVBRIDGE_STORE_DIR: path.join(tmp, 'store') } });
    await assert.rejects(
      () =>
        orch.runProjectCycle({
          userId: 'u-ls',
          accessToken: 'tok',
          projectId: 'p-ls',
          workspacePath: ws,
          adapters: {
            runPlanner: async () => { throw new Error('unused'); },
            runWorker: async () => {
              // Simulate another worker taking over lease while this worker ran
              task.claim_session_id = 'other-owner-session';
              task.version += 5;
              return {
                reportKey: 'STALE-REP',
                implementationSummary: 'Stale output',
                modifiedFiles: ['x.js'],
                commandsExecuted: [],
                testResults: '1 passed',
                passedTests: 1,
                failedTests: 0,
                completionStatus: 'READY_FOR_REVIEW',
                creditsUsed: 1500
              };
            },
            runReviewer: async () => { throw new Error('unused'); },
            debitCredits: async () => {
              throw new Error('Stale worker must NOT debit credits after losing lease');
            }
          }
        }),
      (err) => err && err.code === 'LEASE_OWNERSHIP_LOST'
    );
    assert.equal(reportPostCount, 0, 'Stale worker MUST NOT submit a report after losing lease ownership');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// SECTION 7: Completed projects must disable Start and Resume buttons
// ===========================================================================
test('SECTION 7: Project Workspace disables Start and Resume for completed projects', () => {
  const wsCode = fs.readFileSync(path.join(REPO_ROOT, 'extension', 'pages', 'project-workspace.js'), 'utf8');
  const startIdx = wsCode.indexOf("id: 'btn-ws-start'");
  const resumeIdx = wsCode.indexOf("id: 'btn-ws-resume'");
  assert.ok(startIdx > 0 && resumeIdx > 0);
  const startBlock = wsCode.slice(startIdx, startIdx + 260);
  const resumeBlock = wsCode.slice(resumeIdx, resumeIdx + 260);
  assert.match(startBlock, /isCompleted|COMPLETED|Completed/, 'Start button must be disabled for completed projects');
  assert.match(resumeBlock, /isCompleted|COMPLETED|Completed/, 'Resume button must be disabled for completed projects');
});
