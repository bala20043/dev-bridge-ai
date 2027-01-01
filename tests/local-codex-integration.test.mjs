/**
 * Offline verification suite for Local Codex (com.devbridge.custom_v1)
 * integration inside the original DevBridge AI Edge extension.
 *
 * ZERO live Codex generation requests. ZERO real DevBridge credits spent.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadLocalCodexService() {
  const storageMap = new Map();
  const listeners = new Map();
  let mockPort = null;
  const ctx = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    JSON,
    RegExp,
    Error,
    Promise,
    Set,
    Map,
    setTimeout,
    clearTimeout,
    crypto: { randomUUID: () => '11111111-2222-3333-4444-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0') },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, v)
    },
    chrome: {
      storage: {
        local: {
          get: async (k) => (storageMap.has(k) ? { [k]: JSON.parse(storageMap.get(k)) } : {}),
          set: async (obj) => {
            for (const [k, v] of Object.entries(obj)) storageMap.set(k, JSON.stringify(v));
          }
        }
      },
      runtime: { lastError: null, connectNative: () => mockPort }
    }
  };
  ctx.window = ctx;
  ctx.DevBridge = {};
  const src = fs.readFileSync(path.join(ROOT, 'extension', 'js', 'services', 'local-codex-service.js'), 'utf8');
  vm.runInNewContext(src, ctx, { filename: 'local-codex-service.js' });

  function makeMockPort(handler) {
    const msgListeners = [];
    const discListeners = [];
    const sent = [];
    const port = {
      sent,
      onMessage: { addListener: (fn) => msgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => discListeners.push(fn) },
      emit: (m) => { for (const fn of msgListeners) fn(m); },
      disconnect: () => { for (const fn of discListeners) fn(); },
      postMessage: (m) => {
        sent.push(m);
        if (handler) handler(m, port);
      }
    };
    mockPort = port;
    return port;
  }

  return { svc: ctx.window.DevBridge.LocalCodexService, storageMap, makeMockPort, ctx };
}

test('Extension scripts parse cleanly and workspace.html loads local-codex-service.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'extension', 'workspace.html'), 'utf8');
  assert.ok(html.includes('js/services/local-codex-service.js'));
  for (const rel of [
    'extension/js/services/local-codex-service.js',
    'extension/pages/create-project.js',
    'extension/pages/connections.js',
    'extension/pages/projects.js',
    'extension/pages/project-workspace.js'
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    new vm.Script(code, { filename: rel });
  }
});

test('Automatic Codex lifecycle: create -> check -> ready -> start -> pause/resume -> done + zero billing + local history', async () => {
  const { svc, makeMockPort, storageMap } = loadLocalCodexService();
  let port;
  svc.setTransportForTests((host) => {
    assert.equal(host, 'com.devbridge.custom_v1');
    port = makeMockPort((m, p) => {
      if (m.action === 'check') {
        assert.equal(m.kind, 'node');
        p.emit({
          type: 'ready',
          nonce: 'n-123',
          requestBudget: 4,
          architecture: {
            architectureClassification: 'nodejs-application',
            backendRequired: true,
            frontendRequired: false,
            databaseRequired: false,
            authenticationRequired: false,
            authorizationRequired: false
          },
          message: 'Ready under C:\\Users\\balam\\DevBridge-Projects'
        });
      }
    });
    return port;
  });

  const startRes = await svc.startProject({
    name: 'Calc Module',
    kind: 'node',
    description: 'Create a simple calculator module with add and subtract functions.',
    repair: true,
    requestBudget: 4
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.project.billingMode, 'LOCAL_ZERO_CREDITS');
  assert.equal(startRes.project.executionMode, 'local_codex');

  // Duplicate execution prevention
  const dup = await svc.startProject({
    name: 'Second Build',
    kind: 'node',
    description: 'Should be rejected while first build is running.',
    repair: false
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'BUILD_IN_PROGRESS');

  // Pause & resume
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(svc.pause().ok, true);
  assert.equal(svc.getRunState().runState, 'paused');
  assert.equal(svc.resume().ok, true);
  assert.equal(svc.getRunState().runState, 'running');

  // Progress & completion
  port.emit({ type: 'progress', message: 'Codex 1/4 - planning' });
  port.emit({ type: 'progress', message: 'Plan • Create src/app.js' });
  port.emit({ type: 'progress', message: 'Codex 2/4 - coding' });
  port.emit({ type: 'progress', message: 'Sandbox passed • 3 tests' });
  port.emit({ type: 'progress', message: 'Codex 3/4 - review' });
  port.emit({ type: 'progress', message: 'Review: ACCEPTED Task: COMPLETED Project: COMPLETED' });
  port.emit({ type: 'done', message: 'C:\\Users\\balam\\DevBridge-Projects\\Project-Calc-Module-1' });
  await new Promise((r) => setTimeout(r, 20));

  const list = await svc.listProjects();
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'COMPLETED');
  assert.equal(list[0].requestsUsed, 3);
  assert.equal(list[0].testsPassed, 3);
  assert.ok(list[0].deliveryReport);
  assert.ok(storageMap.has(svc.STORAGE_KEY));
  assert.ok(port.sent.some((m) => m.action === 'pause'));
  assert.ok(port.sent.some((m) => m.action === 'resume'));
  assert.ok(port.sent.some((m) => m.action === 'start' && m.approved === true && m.nonce === 'n-123'));
});

test('CHANGES_REQUIRED captures resumeHash automatically and continues without manual RESUME-REVIEW copy', async () => {
  const { svc, makeMockPort } = loadLocalCodexService();
  const fakeHash = 'a'.repeat(64);
  let lastCheckDesc = '';
  let port;
  svc.setTransportForTests(() => {
    port = makeMockPort((m, p) => {
      if (m.action === 'check') {
        lastCheckDesc = m.description;
        p.emit({ type: 'ready', nonce: 'n-rec', message: 'Ready' });
      }
    });
    return port;
  });

  const s1 = await svc.startProject({
    name: 'Web App',
    kind: 'web',
    description: 'Create a simple responsive greeting browser app.',
    repair: true,
    requestBudget: 4
  });
  await new Promise((r) => setTimeout(r, 15));
  port.emit({ type: 'progress', message: 'Codex 3/4 - review' });
  port.emit({ type: 'progress', message: 'Review: CHANGES_REQUIRED Task: READY Project: ACTIVE' });
  port.emit({ type: 'progress', message: 'Reviewer summary: Handle empty input cleanly.' });
  port.emit({ type: 'progress', message: 'Requested change: Trim whitespace before greeting.' });
  port.emit({ type: 'progress', message: 'RESUME-REVIEW ' + fakeHash });
  port.emit({ type: 'stop', message: 'REVIEW_SAVED' });
  await new Promise((r) => setTimeout(r, 20));

  const saved = await svc.getProject(s1.project.id);
  assert.equal(saved.status, 'CHANGES_REQUIRED');
  assert.equal(saved.resumeHash, fakeHash);

  // One-click continuation automatically injects RESUME-REVIEW <hash>
  const cRes = await svc.continueReviewRecovery(saved.id);
  assert.equal(cRes.ok, true);
  assert.equal(lastCheckDesc, 'RESUME-REVIEW ' + fakeHash);
  svc.stop();
  port.emit({ type: 'stop', message: 'STOPPED' });
  await new Promise((r) => setTimeout(r, 15));
});

test('Request budget enforcement stops build cleanly when exceeded', async () => {
  const { svc, makeMockPort } = loadLocalCodexService();
  let port;
  svc.setTransportForTests(() => {
    port = makeMockPort((m, p) => {
      if (m.action === 'check') p.emit({ type: 'ready', nonce: 'n-bud', message: 'Ready' });
    });
    return port;
  });
  const s = await svc.startProject({
    name: 'Budget Test',
    kind: 'node',
    description: 'Verify budget cap stops further requests cleanly.',
    repair: false,
    requestBudget: 2
  });
  await new Promise((r) => setTimeout(r, 15));
  port.emit({ type: 'progress', message: 'Codex 3/3 - review' });
  await new Promise((r) => setTimeout(r, 20));

  const p = await svc.getProject(s.project.id);
  assert.equal(p.status, 'PAUSED');
  assert.equal(p.lastError, 'REQUEST_BUDGET_EXHAUSTED');
  assert.ok(port.sent.some((m) => m.action === 'stop'));
});

test('Connection probe reports honest failure and never requires Antigravity', async () => {
  const { svc, makeMockPort } = loadLocalCodexService();
  svc.setTransportForTests(() =>
    makeMockPort((m, p) => {
      if (m.action === 'check') p.emit({ type: 'stop', message: 'CODEX_NOT_SIGNED_IN' });
    })
  );
  const res = await svc.probeConnections();
  assert.equal(res.ok, false);
  assert.equal(res.hostConnected, true);
  assert.equal(res.codexReady, false);
  assert.equal(res.sandboxReady, false);
  assert.equal(res.antigravityRequired, false);
});
