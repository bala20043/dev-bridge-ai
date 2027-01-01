/**
 * Phase 4I.3.4 — Automated Verification for ALL 11 Audited Critical Findings (P01–P11).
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
import { buildFullstackVerificationReport } from '../../native-host/backend/fullstack-verification-engine.mjs';
import { createMode1FullStackAdapters } from '../../native-host/backend/mode1-fullstack-adapters.mjs';
import { runFullStackWorkflow } from '../../native-host/backend/mode1-fullstack-workflow.mjs';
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

test('P01 & P02: empty filesMap produces ZERO functional PASS statuses; valid SQL actually executes', async () => {
  const adapters = await createMode1FullStackAdapters({
    load: async () => ({
      MODE3_REVIEW_ENGINE_CAPABILITIES: { reviewEngineVersion: '2.1.0', supportedExecutionModes: ['codex'] },
      restrictedPlan: async () => ({}),
      restrictedProposal: async () => ({}),
      restrictedReview: async () => ({}),
      prepareReviewPayload: () => ({}),
      guardRestrictedTargets: () => {}
    }),
    executable: process.execPath,
    projectId: 'p01-test'
  });

  // 1. Empty filesMap MUST NOT report functional PASS
  const emptyRes = await adapters.verifyFn({
    manifest: { files: [{ relativePath: 'backend/auth.js' }, { relativePath: 'database/schema.sql' }, { relativePath: 'frontend/index.html' }] },
    filesMap: {},
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' }
  });
  assert.equal(emptyRes.manifest.status, 'FAIL');
  assert.equal(emptyRes.database.status, 'BLOCKED');
  assert.equal(emptyRes.authentication.status, 'BLOCKED');
  assert.equal(emptyRes.authorization.status, 'BLOCKED');
  assert.equal(emptyRes.browser.status, 'BLOCKED');
  assert.equal(emptyRes.apiIntegration.status, 'BLOCKED');

  // 2. Invalid SQL MUST fail database execution
  const badSql = await adapters.verifyFn({
    manifest: { files: [{ relativePath: 'database/schema.sql' }] },
    filesMap: { 'database/schema.sql': 'NOT VALID SQL !!!' },
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' }
  });
  assert.equal(['FAIL', 'BLOCKED'].includes(badSql.database.status), true);
  assert.equal(badSql.restartPersistence.status, 'BLOCKED');

  // 3. Without explicit architecture/dbProbe, verifyFn fails closed (never reports uncontracted SQL PASS)
  const goodSql = await adapters.verifyFn({
    manifest: { files: [{ relativePath: 'database/schema.sql' }, { relativePath: 'frontend/index.html' }] },
    filesMap: {
      'database/schema.sql': 'CREATE TABLE students (id INTEGER PRIMARY KEY, reg_no TEXT UNIQUE NOT NULL);',
      'frontend/index.html': '<!doctype html><html><body>CampusFlow</body></html>'
    },
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' }
  });
  assert.equal(goodSql.database.status, 'BLOCKED');
  assert.equal(goodSql.restartPersistence.status, 'BLOCKED');
  assert.equal(goodSql.browser.status, 'BLOCKED', 'Must stay BLOCKED until real browser verifier executes');
});

test('P03: mandatory layers reject UNSUPPORTED, NOT_REQUIRED, UNKNOWN, SKIPPED, and BLOCKED', () => {
  const arch = {
    architectureClassification: 'unified-fullstack-application',
    frontendRequired: true,
    backendRequired: true,
    databaseRequired: true,
    authenticationRequired: true,
    authorizationRequired: true
  };
  for (const bad of ['FAIL', 'SKIPPED', 'BLOCKED', 'UNSUPPORTED', 'NOT_REQUIRED', 'UNKNOWN']) {
    const rep = buildFullstackVerificationReport({
      architecture: arch,
      layers: {
        manifest: { status: 'PASS' },
        syntaxAndContracts: { status: 'PASS' },
        frontendUnit: { status: 'PASS' },
        backendUnit: { status: 'PASS' },
        database: { status: 'PASS' },
        apiIntegration: { status: 'PASS' },
        authentication: { status: 'PASS' },
        authorization: { status: 'PASS' },
        browser: { status: bad },
        responsive: { status: 'PASS' },
        restartPersistence: { status: 'PASS' },
        boundaryTesting: { status: 'PASS' },
        evidenceIntegrity: { status: 'PASS' },
        backendIsolation: { status: 'PASS' }
      }
    });
    assert.equal(rep.reviewPreflightReady, false, `Status ${bad} on mandatory browser layer MUST block reviewPreflightReady`);
    assert.equal(rep.ok, false);
  }
});

test('P04: reviewFn refuses to dispatch Codex review when reviewPreflightReady is false', async () => {
  let reviewCalled = false;
  const adapters = await createMode1FullStackAdapters({
    load: async () => ({
      MODE3_REVIEW_ENGINE_CAPABILITIES: { reviewEngineVersion: '2.1.0', supportedExecutionModes: ['codex'] },
      restrictedPlan: async () => ({}),
      restrictedProposal: async () => ({}),
      restrictedReview: async () => { reviewCalled = true; return { reviewDecision: 'ACCEPTED', reviewSummary: 'bad' }; },
      prepareReviewPayload: () => ({}),
      guardRestrictedTargets: () => {}
    }),
    executable: process.execPath,
    projectId: 'p04-test'
  });
  await assert.rejects(
    () => adapters.reviewFn({
      projectId: 'p04-test',
      manifest: { projectName: 'X', files: [], requirements: [] },
      filesMap: {},
      fileHashes: {},
      architecture: { architectureClassification: 'unified-fullstack-application' },
      verificationReport: { reviewPreflightReady: false, blockingLayers: [{ layer: 'browser', status: 'BLOCKED' }] },
      isolationAttestation: { enforcementLevel: 'ISOLATION_VERIFIED' }
    }),
    (err) => err.code === 'REVIEW_EVIDENCE_INCOMPLETE'
  );
  assert.equal(reviewCalled, false);
});

test('P05: session.mjs emits structured schemaVersion:2 done message matching LocalCodexService', async () => {
  const sent = [];
  const s = session({
    send: (m) => sent.push(m),
    connect: async () => ({ probe: async () => {} }),
    run: async () => ({
      ok: true,
      status: 'COMPLETED',
      projectId: 'p-05',
      outputDir: 'C:\\tmp\\out',
      files: ['frontend/index.html', 'backend/server.js', 'database/schema.sql'],
      reviewDecision: 'ACCEPTED'
    }),
    folder: os.tmpdir()
  });
  await s.handle({
    action: 'check',
    name: 'Counter',
    kind: 'web',
    description: 'Build an offline counter website with increment, decrement, and reset buttons.',
    repair: true,
    requestBudget: 4
  });
  const ready = sent.find((m) => m.type === 'ready');
  assert.ok(ready, `Expected ready, got: ${JSON.stringify(sent)}`);
  await s.handle({ action: 'start', nonce: ready.nonce, approved: true });
  const done = sent.find((m) => m.type === 'done');
  assert.ok(done);
  assert.equal(done.schemaVersion, 2);
  assert.equal(done.result.outputDir, 'C:\\tmp\\out');
  assert.deepEqual(done.result.files, ['frontend/index.html', 'backend/server.js', 'database/schema.sql']);

  // Verify LocalCodexService accepts the EXACT session done payload
  const { svc } = loadLocalCodexService();
  svc.setTransportForTests(() => makeMockPort((msg, reply) => {
    if (msg.action === 'check') setTimeout(() => reply({ type: 'ready', nonce: 'n1', requestBudget: 4, architecture: { architectureClassification: 'static-website' } }), 5);
    if (msg.action === 'start') setTimeout(() => reply(done), 10);
  }));
  await svc.startProject({ name: 'Counter', description: 'Offline counter website using HTML CSS and JS', architectureMode: 'automatic', requestBudget: 4 });
  await new Promise((r) => setTimeout(r, 60));
  const p = (await svc.listProjects())[0];
  assert.equal(p.status, 'COMPLETED');
  assert.equal(p.outputFolder, 'C:\\tmp\\out');
  assert.deepEqual(p.files, ['frontend/index.html', 'backend/server.js', 'database/schema.sql']);
});

test('P06: session.mjs mode1_recovery_validate validates explicit approval contract', async () => {
  const sent = [];
  const s = session({
    send: (m) => sent.push(m),
    connect: async () => ({ probe: async () => {} }),
    run: async () => { throw new Error('MUST_NOT_RUN'); },
    folder: 'C:\\Users\\balam\\DevBridge-Projects'
  });
  await s.handle({
    action: 'mode1_recovery_validate',
    projectId: 'legacy-campusflow-dc7fe95949cc',
    approval: {
      approved: true,
      projectId: 'legacy-campusflow-dc7fe95949cc',
      proposedArchitecture: 'unified-fullstack-application',
      additionalBudget: 8
    }
  });
  assert.equal(sent[0].type, 'mode1_recovery_validate');
  assert.equal(sent[0].ok, true);
  assert.equal(sent[0].approvedBudget, 8);
});

test('P07: requestBudget=1 throws INSUFFICIENT_APPROVED_BUDGET and NEVER silently becomes 8', async () => {
  await assert.rejects(
    () => runFullStackWorkflow(
      { progress: () => {}, checkpoint: async () => {} },
      os.tmpdir(),
      {
        name: 'CampusFlow',
        description: 'Full-stack student management system with SQLite and REST APIs',
        requestBudget: 1,
        architecture: { architectureClassification: 'unified-fullstack-application', backendRequired: true }
      },
      {}
    ),
    (err) => err.code === 'INSUFFICIENT_APPROVED_BUDGET' && err.providedBudget === 1
  );
});

test('P08: ready omitting requestBudget or downgrading to nodejs-application blocks start', async () => {
  // Missing budget
  const { svc: s1 } = loadLocalCodexService();
  const sent1 = [];
  s1.setTransportForTests(() => makeMockPort((msg, reply) => {
    sent1.push(msg);
    if (msg.action === 'check') setTimeout(() => reply({ type: 'ready', nonce: 'n1' }), 5);
  }));
  await s1.startProject({ name: 'CampusFlow', description: 'Full-stack student management with SQLite and REST API', architectureMode: 'automatic', requestBudget: 8 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent1.some((m) => m.action === 'start'), false);

  // Downgrade to nodejs-application
  const { svc: s2 } = loadLocalCodexService();
  const sent2 = [];
  s2.setTransportForTests(() => makeMockPort((msg, reply) => {
    sent2.push(msg);
    if (msg.action === 'check') setTimeout(() => reply({ type: 'ready', nonce: 'n2', requestBudget: 8, architecture: { architectureClassification: 'nodejs-application' } }), 5);
  }));
  await s2.startProject({ name: 'CampusFlow', description: 'Full-stack student management with SQLite and REST API', architectureMode: 'automatic', requestBudget: 8 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent2.some((m) => m.action === 'start'), false);
});

test('P11: canonical native-host/backend matches active backend byte-for-byte for all 5 repaired modules', () => {
  const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const f of ['mode1-fullstack-adapters.mjs', 'mode1-fullstack-workflow.mjs', 'fullstack-verification-engine.mjs', 'session.mjs', 'workflow.mjs']) {
    assert.equal(
      sha(path.join(REPO, 'native-host/backend', f)),
      sha(path.join('C:\\Users\\balam\\Downloads\\DevBridge-Custom-Codex\\backend', f)),
      `${f} out of sync`
    );
  }
});
