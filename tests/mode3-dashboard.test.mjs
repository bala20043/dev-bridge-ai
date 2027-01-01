import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadGatewayService() {
  const code = fs.readFileSync('C:/Users/balam/Downloads/devbridge ai/extension/js/services/gateway-execution-service.js', 'utf8');
  const store = {};
  const sandbox = {
    console, setTimeout, clearTimeout, Date, JSON, Promise, Object, Array, String, Number, Boolean, Error, URL, Set, Math,
    chrome: {
      storage: {
        local: {
          get: async (k) => ({ [k]: store[k] }),
          set: async (obj) => { Object.assign(store, obj); }
        }
      },
      runtime: { lastError: null }
    },
    localStorage: {
      getItem: (k) => (store[k] ? JSON.stringify(store[k]) : null),
      setItem: (k, v) => { store[k] = JSON.parse(v); }
    },
    fetch: () => { throw new Error('CSP: browser fetch must never be called'); },
    DevBridge: {}
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.runInNewContext(code, sandbox);
  return { svc: sandbox.DevBridge.GatewayExecutionService, store };
}

test('Mode 3 dashboard startProject enforces approval, drives gateway_check->ready->start->progress->done, and persists history', async () => {
  const { svc } = loadGatewayService();
  const posted = [];
  let onMsg = null;

  svc.setNativeTransportForTests(() => ({
    onMessage: { addListener: (fn) => { onMsg = fn; } },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      posted.push(msg);
      if (msg.action === 'gateway_check') {
        setTimeout(() => onMsg({ type: 'gateway_ready', nonce: 'n-123', message: 'Mode 3 ready.' }), 5);
      } else if (msg.action === 'gateway_start') {
        setTimeout(() => onMsg({ type: 'progress', message: 'Codex 1/3 • planning' }), 10);
        setTimeout(() => onMsg({ type: 'progress', message: 'Plan • Build Personal Budget Tracker' }), 15);
        setTimeout(() => onMsg({ type: 'progress', message: 'Gateway 1/6 • code_generation • groq/openai/gpt-oss-120b' }), 20);
        setTimeout(() => onMsg({ type: 'progress', message: 'Sandbox passed • 25 tests • OS_SANDBOX_ENFORCED' }), 25);
        setTimeout(() => onMsg({ type: 'progress', message: 'Review: ACCEPTED • Task: COMPLETED • Project: COMPLETED' }), 30);
        setTimeout(() => onMsg({
          type: 'gateway_done',
          message: 'C:\\Users\\balam\\DevBridge-Projects\\Project-Mode3-Budget',
          result: {
            outputDir: 'C:\\Users\\balam\\DevBridge-Projects\\Project-Mode3-Budget',
            deliveryJsonPath: 'C:\\Users\\balam\\DevBridge-Projects\\Project-Mode3-Budget\\Delivery.json',
            receipt: {
              lastProvider: 'groq',
              lastModel: 'groq/openai/gpt-oss-120b',
              codexRequestsUsed: 2,
              gatewayUpstreamAttempts: 1,
              fallbackAttempts: 0,
              testsPassed: 25,
              review: 'ACCEPTED',
              tokenUsage: { inputTokens: 1000, outputTokens: 2000, totalTokens: 3000 },
              files: ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'],
              elapsedMs: 42000,
              hostedCreditsSpent: 0
            }
          }
        }), 35);
      }
    },
    disconnect: () => {}
  }));

  // Rejects unapproved start
  const unapproved = await svc.startProject({
    name: 'Personal Budget Tracker',
    kind: 'web',
    description: 'Modern personal budget tracker website.',
    approved: false
  });
  assert.equal(unapproved.ok, false);
  assert.equal(unapproved.code, 'APPROVAL_REQUIRED');

  const events = [];
  const unsub = svc.subscribe((ev) => events.push(ev));
  const started = await svc.startProject({
    name: 'Personal Budget Tracker',
    kind: 'web',
    description: 'Modern responsive personal budget tracker website in INR.',
    features: 'Income, expenses, monthly budget, charts, dark/light mode',
    repair: true,
    codexBudget: 3,
    gatewayBudget: 6,
    approvedProviders: ['groq', 'gemini', 'nvidia', 'cloudflare', 'openrouter', 'zai'],
    approved: true
  });
  assert.equal(started.ok, true);

  // Prevents duplicate simultaneous build
  const dup = await svc.startProject({
    name: 'Duplicate',
    kind: 'web',
    description: 'Should be blocked while active.',
    approved: true
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'BUILD_IN_PROGRESS');

  await new Promise((r) => setTimeout(r, 120));
  unsub();

  assert.equal(posted[0].action, 'gateway_check');
  assert.equal(posted[1].action, 'gateway_start');
  assert.equal(posted[1].nonce, 'n-123');
  assert.equal(posted[1].approved, true);

  const list = await svc.listProjects();
  assert.equal(list.length, 1);
  const p = list[0];
  assert.equal(p.status, 'COMPLETED');
  assert.equal(p.actualProvider, 'groq');
  assert.equal(p.actualModel, 'groq/openai/gpt-oss-120b');
  assert.equal(p.codexRequestsUsed, 2);
  assert.equal(p.gatewayAttemptsUsed, 1);
  assert.equal(p.testsPassed, 25);
  assert.equal(p.reviewDecision, 'ACCEPTED');
  assert.equal(p.hostedCreditsSpent, 0);
  assert.equal(p.deliveryJsonPath, 'C:\\Users\\balam\\DevBridge-Projects\\Project-Mode3-Budget\\Delivery.json');
  assert.ok(events.length >= 4);
  assert.equal(svc.getRunState().runState, 'idle');
});

test('Mode 3 dashboard supports pause, resume, stop, and handles gateway_stop cleanly', async () => {
  const { svc } = loadGatewayService();
  const posted = [];
  let onMsg = null;

  svc.setNativeTransportForTests(() => ({
    onMessage: { addListener: (fn) => { onMsg = fn; } },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      posted.push(msg);
      if (msg.action === 'gateway_check') {
        setTimeout(() => onMsg({ type: 'gateway_ready', nonce: 'n-9', message: 'Ready' }), 5);
      }
    },
    disconnect: () => {}
  }));

  await svc.startProject({
    name: 'Pause Test',
    kind: 'web',
    description: 'Testing pause resume and stop controls cleanly.',
    approved: true
  });
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(svc.pause().ok, true);
  assert.equal(svc.getRunState().runState, 'paused');
  assert.equal(svc.resume().ok, true);
  assert.equal(svc.getRunState().runState, 'running');
  assert.equal(svc.stop().ok, true);
  onMsg({ type: 'gateway_stop', code: 'STOPPED', message: 'STOPPED' });
  await new Promise((r) => setTimeout(r, 25));

  const p = (await svc.listProjects())[0];
  assert.equal(p.status, 'STOPPED');
  assert.deepEqual(
    posted.map((m) => m.action),
    ['gateway_check', 'gateway_start', 'pause', 'resume', 'stop']
  );
});

test('create-project.js contains zero stale Mode 3 placeholder strings and skips hosted folder validation for Mode 3', () => {
  const src = fs.readFileSync('C:/Users/balam/Downloads/devbridge ai/extension/pages/create-project.js', 'utf8');
  assert.equal(src.includes('Trusted native backend dispatch is required'), false);
  assert.equal(src.includes('before live Mode 3 generation'), false);
  assert.equal(src.includes('const isMode3 = data.executionMode === \'gateway\';'), true);
  assert.equal(src.includes('gw.startProject('), true);
  assert.equal(src.includes("if (!isMode3 && !isLocalCodex && s.auth && s.auth.status === 'signed_in')"), true);
});
