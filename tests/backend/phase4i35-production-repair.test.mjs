/**
 * Phase 4I.3.5 — Production Workflow Repair Regression Suite.
 * ZERO live Codex / Antigravity / Alpha X Gateway calls. ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { fileURLToPath } from 'node:url';
import { session } from '../../native-host/backend/session.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LC_SVC_PATH = path.join(REPO, 'extension/js/services/local-codex-service.js');

function loadLocalCodexService() {
  const store = {};
  const sandbox = {
    window: null, console, Date, Math, JSON, Object, Array, Number, String, Boolean, Set, Map, Promise, Error,
    setTimeout, clearTimeout,
    crypto: { randomUUID: () => crypto.randomUUID() },
    chrome: {
      runtime: { lastError: null },
      storage: {
        local: {
          get: (k, cb) => {
            const keys = Array.isArray(k) ? k : [k];
            const out = {};
            for (const key of keys) out[key] = store[key];
            if (cb) cb(out);
            return Promise.resolve(out);
          },
          set: (obj, cb) => { Object.assign(store, obj); if (cb) cb(); return Promise.resolve(); }
        }
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.DevBridge = { Storage: { get: async (k) => store[k], set: async (k, v) => { store[k] = v; } } };
  vm.runInNewContext(fs.readFileSync(LC_SVC_PATH, 'utf8'), sandbox, { filename: LC_SVC_PATH });
  return { svc: sandbox.DevBridge.LocalCodexService, store };
}

function makeMockPort(onPost) {
  const msgListeners = [];
  const discListeners = [];
  return {
    onMessage: { addListener: (fn) => msgListeners.push(fn) },
    onDisconnect: { addListener: (fn) => discListeners.push(fn) },
    postMessage: (m) => onPost(m, (reply) => msgListeners.forEach((fn) => fn(reply)), () => discListeners.forEach((fn) => fn())),
    disconnect: () => {}
  };
}

test('Problem 5: workflow.mjs separates pre-review budget check from post-review integrity check', () => {
  const src = fs.readFileSync(path.join(REPO, 'native-host/backend/workflow.mjs'), 'utf8');
  assert.match(src, /const verify=\(\{checkBudget=true\}=\{\}\)=>/);
  assert.match(src, /verify\(\{checkBudget:true\}\);/);
  assert.match(src, /verify\(\{checkBudget:false\}\);/);
  assert.match(src, /checkBudget\?Math\.max\(0,limit-turns\):1/);
});

test('Problem 6: missing architecture or full-stack -> static-website downgrade blocks start', async () => {
  // Missing architecture
  const { svc: s1 } = loadLocalCodexService();
  const sent1 = [];
  s1.setTransportForTests(() => makeMockPort((msg, reply) => {
    sent1.push(msg);
    if (msg.action === 'check') setTimeout(() => reply({ type: 'ready', nonce: 'n1', requestBudget: 8 }), 5);
  }));
  await s1.startProject({ name: 'CampusFlow', description: 'Full-stack student management with SQLite and REST API', architectureMode: 'automatic', requestBudget: 8 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent1.some((m) => m.action === 'start'), false);
  assert.equal((await s1.listProjects())[0].lastError, 'ARCHITECTURE_CONTRACT_MISSING');

  // Downgrade full-stack -> static-website
  const { svc: s2 } = loadLocalCodexService();
  const sent2 = [];
  s2.setTransportForTests(() => makeMockPort((msg, reply) => {
    sent2.push(msg);
    if (msg.action === 'check') setTimeout(() => reply({ type: 'ready', nonce: 'n2', requestBudget: 8, architecture: { architectureClassification: 'static-website' } }), 5);
  }));
  await s2.startProject({ name: 'CampusFlow', description: 'Full-stack student management with SQLite and REST API', architectureMode: 'automatic', requestBudget: 8 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent2.some((m) => m.action === 'start'), false);
  assert.equal((await s2.listProjects())[0].lastError, 'ARCHITECTURE_DOWNGRADE_BLOCKED');
});

test('Problem 7: incomplete schemaVersion:2 done response ({ outputDir: "demo" }) is rejected', async () => {
  const { svc } = loadLocalCodexService();
  svc.setTransportForTests(() => makeMockPort((msg, reply) => {
    if (msg.action === 'check') setTimeout(() => reply({ type: 'ready', nonce: 'n1', requestBudget: 4, architecture: { architectureClassification: 'static-website' } }), 5);
    if (msg.action === 'start') setTimeout(() => reply({ type: 'done', schemaVersion: 2, result: { outputDir: 'demo' } }), 10);
  }));
  await svc.startProject({ name: 'Counter', description: 'Offline counter website using HTML CSS and JS', architectureMode: 'automatic', requestBudget: 4 });
  await new Promise((r) => setTimeout(r, 60));
  const p = (await svc.listProjects())[0];
  assert.equal(p.status, 'FAILED');
  assert.equal(p.lastError, 'INCOMPLETE_DELIVERY_RESPONSE');
});

test('Problem 4: session.mjs supports read-only mode1_recovery_status and mode1_recovery_cancel (0 requests)', async () => {
  const sent = [];
  const s1 = session({
    send: (m) => sent.push(m),
    connect: async () => ({ probe: async () => {} }),
    run: async () => { throw new Error('MUST_NOT_RUN'); },
    folder: 'C:\\Users\\balam\\DevBridge-Projects'
  });
  await s1.handle({ action: 'mode1_recovery_status', projectId: 'legacy-campusflow-dc7fe95949cc' });
  assert.equal(sent[0].type, 'mode1_recovery_status');
  assert.equal(sent[0].ok, true);
  assert.equal(sent[0].status, 'RECOVERY_READY_AWAITING_APPROVAL');
  assert.equal(sent[0].newRequestsAuthorized, 0);

  const sent2 = [];
  const s2 = session({
    send: (m) => sent2.push(m),
    connect: async () => ({ probe: async () => {} }),
    run: async () => { throw new Error('MUST_NOT_RUN'); },
    folder: os.tmpdir()
  });
  await s2.handle({ action: 'mode1_recovery_cancel', projectId: 'legacy-campusflow-dc7fe95949cc' });
  assert.equal(sent2[0].type, 'mode1_recovery_cancel');
  assert.equal(sent2[0].status, 'RECOVERY_CANCELLED');
  assert.equal(sent2[0].requestsConsumed, 0);
});
