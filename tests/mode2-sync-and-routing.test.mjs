import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  getVerifiedBackendProject,
  listVerifiedBackendProjects,
  verifyDeliveryReceipt
} from '../../DevBridge-Custom-Codex/backend/project-sync.mjs';
import { session } from '../../DevBridge-Custom-Codex/backend/session.mjs';

const DELIVERY_ROOT = 'C:\\Users\\balam\\DevBridge-Projects';
const EXT_ROOT = 'C:\\Users\\balam\\Downloads\\devbridge ai\\extension';
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

test('1. real read-only backend sync reconciles BudgetFlow COMPLETED and discovers GradeFlow project identity', () => {
  const bf = getVerifiedBackendProject(DELIVERY_ROOT, 'prj-m3-c576bf85-053e-4f7e-959a-18dc0764cc99', { modeFilter: 'gateway' });
  assert.equal(bf.ok, true);
  assert.equal(bf.project.status, 'COMPLETED');
  assert.equal(bf.project.deliveryVerified, true);
  assert.equal(bf.project.reviewDecision, 'ACCEPTED');
  assert.equal(bf.project.codexRequestsUsed, 5);
  assert.equal(bf.project.gatewayAttemptsUsed, 9);
  assert.equal(bf.project.testsPassed, 13);
  assert.equal(bf.project.hostedCreditsSpent, 0);

  const hyb = listVerifiedBackendProjects(DELIVERY_ROOT, { modeFilter: 'hybrid' });
  assert.equal(hyb.ok, true);
  const gf = hyb.items.find((p) => p.projectId === 'prj-m2a-81c5a097-63c3-4212-9e5f-e8750efd0b68');
  assert.ok(gf, 'Existing GradeFlow checkpoint must be discovered');
  assert.equal(gf.subMode, 'assisted');
  assert.equal(gf.kind, 'web');
  assert.equal(gf.command, '/devbridge-run');
  assert.equal(gf.taskId, 'task_03d5deed-8dec-4513-931f-96bbee45cbbf');
  assert.ok(['WAITING_FOR_ANTIGRAVITY', 'WAITING_FOR_REVIEW', 'CHANGES_REQUIRED', 'COMPLETED'].includes(gf.status));
  assert.ok(gf.codexRequestsUsed >= 1);
  assert.equal(gf.tasks.length, 1);
});

test('2. tampered or missing Delivery.json cannot produce a false COMPLETED status', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-tamper-'));
  try {
    const outDir = path.join(tmp, 'Project-Mode3-Fake-123');
    const cpDir = path.join(tmp, '.mode3-checkpoints', 'prj-fake-123');
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(cpDir, { recursive: true });

    fs.writeFileSync(path.join(outDir, 'app.js'), 'module.exports = { ok: true };\n');
    const goodHash = sha(fs.readFileSync(path.join(outDir, 'app.js')));
    fs.writeFileSync(
      path.join(outDir, 'Delivery.json'),
      JSON.stringify({ projectId: 'prj-fake-123', review: 'ACCEPTED', hashes: { 'app.js': goodHash } })
    );
    fs.writeFileSync(
      path.join(cpDir, 'checkpoint.json'),
      JSON.stringify({ projectId: 'prj-fake-123', executionMode: 'gateway', name: 'Tamper Test', status: 'COMPLETED', outputDir: outDir })
    );

    assert.equal(verifyDeliveryReceipt(tmp, outDir, 'prj-fake-123').verified, true);
    assert.equal(listVerifiedBackendProjects(tmp, { modeFilter: 'gateway' }).items[0].status, 'COMPLETED');

    // Tamper delivered file byte
    fs.writeFileSync(path.join(outDir, 'app.js'), 'module.exports = { ok: false };\n');
    const after = listVerifiedBackendProjects(tmp, { modeFilter: 'gateway' }).items[0];
    assert.equal(after.deliveryVerified, false);
    assert.equal(after.status, 'DELIVERY_VERIFICATION_FAILED');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. duplicate project names stay independent by projectId and unrelated FAILED records remain FAILED', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-dup-'));
  try {
    const outOk = path.join(tmp, 'Project-Mode3-Ok');
    const cpOk = path.join(tmp, '.mode3-checkpoints', 'prj-ok-1');
    const cpFail = path.join(tmp, '.mode3-checkpoints', 'prj-fail-2');
    fs.mkdirSync(outOk, { recursive: true });
    fs.mkdirSync(cpOk, { recursive: true });
    fs.mkdirSync(cpFail, { recursive: true });

    fs.writeFileSync(path.join(outOk, 'index.html'), '<h1>OK</h1>');
    fs.writeFileSync(
      path.join(outOk, 'Delivery.json'),
      JSON.stringify({ projectId: 'prj-ok-1', review: 'ACCEPTED', hashes: { 'index.html': sha(fs.readFileSync(path.join(outOk, 'index.html'))) } })
    );
    fs.writeFileSync(path.join(cpOk, 'checkpoint.json'), JSON.stringify({ projectId: 'prj-ok-1', executionMode: 'gateway', name: 'Personal Budget Tracker', status: 'COMPLETED', outputDir: outOk }));
    fs.writeFileSync(path.join(cpFail, 'checkpoint.json'), JSON.stringify({ projectId: 'prj-fail-2', executionMode: 'gateway', name: 'Personal Budget Tracker', status: 'FAILED', lastFailureCode: 'HTTP_504' }));

    const list = listVerifiedBackendProjects(tmp, { modeFilter: 'gateway' }).items;
    assert.equal(list.length, 2);
    assert.equal(list.find((p) => p.projectId === 'prj-ok-1').status, 'COMPLETED');
    assert.equal(list.find((p) => p.projectId === 'prj-fail-2').status, 'FAILED');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. session.mjs read-only sync actions perform ZERO AI calls and return sanitized metadata', async () => {
  const msgs = [];
  let connectCalls = 0;
  let probeCalls = 0;
  const s = session({
    folder: DELIVERY_ROOT,
    send: (m) => msgs.push(m),
    connect: async () => { connectCalls += 1; throw new Error('connect must not be called on read-only sync'); },
    probeAntigravity: async () => { probeCalls += 1; throw new Error('probe must not be called on read-only sync'); }
  });
  await s.handle({ action: 'project_status_sync' });
  assert.equal(connectCalls, 0);
  assert.equal(probeCalls, 0);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].type, 'project_status_synced');
  assert.equal(msgs[0].ok, true);
  assert.ok(msgs[0].hybrid.some((p) => p.projectId === 'prj-m2a-81c5a097-63c3-4212-9e5f-e8750efd0b68'));
  assert.ok(msgs[0].gateway.some((p) => p.projectId === 'prj-m3-c576bf85-053e-4f7e-959a-18dc0764cc99' && p.status === 'COMPLETED'));
});

test('5. HybridExecutionService persists devbridge_hybrid_projects_v1 and selection independently', async () => {
  const store = {};
  const win = {};
  const chrome = {
    storage: {
      local: {
        get: (keys, cb) => cb(Object.fromEntries(keys.map((k) => [k, store[k]]))),
        set: (obj, cb) => { Object.assign(store, obj); cb && cb(); }
      }
    }
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(EXT_ROOT, 'js', 'services', 'hybrid-execution-service.js'), 'utf8'),
    { window: win, chrome, console, setTimeout, clearTimeout }
  );
  const hyb = win.DevBridge.HybridExecutionService;
  await hyb.upsertProject({
    projectId: 'prj-m2a-test-1',
    name: 'Student Grade Calculator',
    subMode: 'assisted',
    kind: 'web',
    status: 'WAITING_FOR_ANTIGRAVITY',
    taskId: 'task_123'
  });
  hyb.selectProject('prj-m2a-test-1');
  assert.equal(hyb.getSelectedProjectId(), 'prj-m2a-test-1');
  assert.equal(store[hyb.SELECTED_KEY], 'prj-m2a-test-1');
  const listed = await hyb.listProjects();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].projectId, 'prj-m2a-test-1');
  assert.equal(await hyb.restoreSelectedProjectId(), 'prj-m2a-test-1');
});

test('6. My Projects, Project Workspace, and Create Project wire Mode 2 section, routing, and zero inline styles', () => {
  const projectsSrc = fs.readFileSync(path.join(EXT_ROOT, 'pages', 'projects.js'), 'utf8');
  const wsSrc = fs.readFileSync(path.join(EXT_ROOT, 'pages', 'project-workspace.js'), 'utf8');
  const cpSrc = fs.readFileSync(path.join(EXT_ROOT, 'pages', 'create-project.js'), 'utf8');
  assert.ok(projectsSrc.includes('hybrid-history-section'));
  assert.ok(projectsSrc.includes('btn-sync-backend-history'));
  assert.ok(projectsSrc.includes('Mode 2 — Assisted Hybrid Projects'));
  assert.ok(wsSrc.includes('hybrid-workspace'));
  assert.ok(wsSrc.includes('WAITING_FOR_ANTIGRAVITY'));
  assert.ok(wsSrc.includes('btn-ws-copy-devbridge-run'));
  assert.ok(!cpSrc.includes('prj-hybrid-kind'), 'Manual prj-hybrid-kind selector was intentionally removed in Phase 4H');
  assert.ok(cpSrc.includes('hyb.selectProject('));
  for (const src of [projectsSrc, wsSrc, cpSrc]) {
    assert.equal(/\bstyle=|\sonclick=/i.test(src), false);
  }
});
