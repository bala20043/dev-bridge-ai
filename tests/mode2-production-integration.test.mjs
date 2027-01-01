import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  evaluateBackendHybridReadiness,
  probeAntigravityCapabilities,
  runHybridWorkflow
} from '../../DevBridge-Custom-Codex/backend/hybrid-workflow.mjs';
import { session } from '../../DevBridge-Custom-Codex/backend/session.mjs';

const CONSOLIDATION_ROOT = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation';
const LAUNCHER = path.join(CONSOLIDATION_ROOT, 'installer', 'dist', 'payload', 'devbridge-sandbox.exe');
const EXT_ROOT = 'C:\\Users\\balam\\Downloads\\devbridge ai\\extension';
const loadCompiled = (name) => import(pathToFileURL(path.join(CONSOLIDATION_ROOT, 'phase2', 'dist', 'src', name + '.js')).href);
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

const fakeVerifiedProbe = () => ({
  installed: true,
  version: '1.6.7',
  authenticated: true,
  authMethod: 'Google OAuth',
  interactiveAvailable: true,
  sandboxSupported: true,
  acpSupported: true,
  advertisedToolCount: 0,
  hasEffectivePermissionsField: true,
  restrictedExecutionSupported: true,
  preventiveIsolationVerified: true,
  credentialSeparationVerified: true,
  automaticExecutionSupported: true,
  blockingCode: null,
  blockingReason: null
});

const fakeBlocked167Probe = () => ({
  installed: true,
  version: '1.6.7',
  authenticated: true,
  authMethod: 'Google OAuth',
  interactiveAvailable: true,
  sandboxSupported: true,
  acpSupported: true,
  advertisedToolCount: 60,
  hasEffectivePermissionsField: false,
  restrictedExecutionSupported: false,
  preventiveIsolationVerified: false,
  credentialSeparationVerified: false,
  automaticExecutionSupported: false,
  blockingCode: 'AGY_TOOLS_ADVERTISED',
  blockingReason: 'Antigravity CLI 1.6.7 advertised 60 tools without effective_permissions attestation.'
});

test('1. readiness state machine blocks missing, unauth, 60-tool 1.6.7, and unverified credential isolation', async () => {
  const missing = await probeAntigravityCapabilities({ executable: path.join(os.tmpdir(), 'definitely-missing-agy.exe') });
  assert.equal(missing.installed, false);
  assert.equal(missing.blockingCode, 'AGY_NOT_INSTALLED');
  assert.equal(evaluateBackendHybridReadiness({ antigravityProbe: missing }).state, 'UNAVAILABLE');

  const unauth = evaluateBackendHybridReadiness({
    antigravityProbe: { installed: true, version: '1.6.7', authenticated: false, blockingCode: 'AGY_OAUTH_UNVERIFIED' }
  });
  assert.equal(unauth.state, 'AUTHENTICATION_REQUIRED');
  assert.equal(unauth.ready, false);

  const blocked167 = evaluateBackendHybridReadiness({ antigravityProbe: fakeBlocked167Probe() });
  assert.equal(blocked167.state, 'ASSISTED_ONLY');
  assert.equal(blocked167.ready, false);
  assert.equal(blocked167.assistedReady, true);
  assert.equal(blocked167.automationLevel, 3);
  assert.equal(blocked167.blockingCode, 'AGY_TOOLS_ADVERTISED');

  const zeroToolsNoCredSep = evaluateBackendHybridReadiness({
    antigravityProbe: {
      ...fakeBlocked167Probe(),
      advertisedToolCount: 0,
      restrictedExecutionSupported: true,
      credentialSeparationVerified: false,
      blockingCode: 'CREDENTIAL_ISOLATION_UNVERIFIED'
    }
  });
  assert.equal(zeroToolsNoCredSep.ready, false);
  assert.equal(zeroToolsNoCredSep.blockingCode, 'CREDENTIAL_ISOLATION_UNVERIFIED');
});

test('2. native session.mjs handles hybrid_probe and blocks hybrid_check when 1.6.7 is unverified (0 provider calls)', async () => {
  const messages = [];
  let connectCalls = 0;
  let runHybridCalls = 0;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m2-sess-'));
  try {
    const s1 = session({
      folder,
      send: (m) => messages.push(m),
      connect: async () => { connectCalls += 1; return { probe: async () => {} }; },
      runHybrid: async () => { runHybridCalls += 1; return { outputDir: folder }; },
      probeAntigravity: async () => fakeBlocked167Probe()
    });
    await s1.handle({ action: 'hybrid_probe', inspectInit: true });
    assert.equal(messages[0].type, 'hybrid_status');
    assert.equal(messages[0].ready, false);
    assert.equal(messages[0].state, 'ASSISTED_ONLY');
    assert.equal(messages[0].antigravity.version, '1.6.7');

    const msgs2 = [];
    const s2 = session({
      folder,
      send: (m) => msgs2.push(m),
      connect: async () => { connectCalls += 1; return { probe: async () => {} }; },
      runHybrid: async () => { runHybridCalls += 1; return { outputDir: folder }; },
      probeAntigravity: async () => fakeBlocked167Probe()
    });
    await s2.handle({
      action: 'hybrid_check',
      name: 'Mode2 Blocked Test',
      kind: 'node',
      description: 'Should stay blocked before connecting Codex.',
      repair: true,
      codexBudget: 3,
      antigravityBudget: 6
    });
    assert.equal(msgs2.some((m) => m.type === 'hybrid_stop' && m.code === 'AGY_TOOLS_ADVERTISED'), true);
    assert.equal(connectCalls, 0);
    assert.equal(runHybridCalls, 0);

    // Simulated fully-verified fixture probe reaches hybrid_ready -> hybrid_start -> runHybrid -> hybrid_done
    const msgs3 = [];
    const s3 = session({
      folder,
      send: (m) => msgs3.push(m),
      connect: async () => { connectCalls += 1; return { probe: async () => {} }; },
      runHybrid: async () => { runHybridCalls += 1; return { outputDir: path.join(folder, 'out') }; },
      probeAntigravity: async () => fakeVerifiedProbe()
    });
    await s3.handle({
      action: 'hybrid_check',
      name: 'Mode2 Ready Fixture',
      kind: 'node',
      description: 'Simulated verified readiness path test.',
      repair: true,
      codexBudget: 3,
      antigravityBudget: 6
    });
    const ready = msgs3.find((m) => m.type === 'hybrid_ready');
    assert.ok(ready && ready.nonce);
    await s3.handle({ action: 'hybrid_start', nonce: ready.nonce, approved: true });
    assert.equal(runHybridCalls, 1);
    assert.equal(msgs3.some((m) => m.type === 'hybrid_done'), true);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('3. full offline synthetic project: Mode2 Student Grade Calculator with defect -> correction -> real AppContainer -> delivery', async () => {
  const delivery = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m2-calc-'));
  const realRuntime = await loadCompiled('runtime/restricted-actions');

  const buggyCalcJs = `
function calculateGrades(marks) {
  if (!Array.isArray(marks) || marks.length !== 5) throw new Error('Expected 5 marks');
  for (const m of marks) {
    if (typeof m !== 'number' || !Number.isFinite(m) || m < 0 || m > 100) throw new Error('Invalid mark');
  }
  const total = marks.reduce((a, b) => a + b, 0);
  const percentage = total / 5;
  const grade = percentage >= 90 ? 'A' : percentage >= 75 ? 'B' : percentage >= 50 ? 'C' : 'F';
  return { total, percentage, grade, status: percentage >= 40 ? 'PASS' : 'FAIL' };
}
module.exports = { calculateGrades };
`;
  const fixedCalcJs = buggyCalcJs.replace(
    "const grade = percentage >= 90 ? 'A' : percentage >= 75 ? 'B' : percentage >= 50 ? 'C' : 'F';",
    "const grade = percentage >= 90 ? 'A' : percentage >= 75 ? 'B' : percentage >= 60 ? 'C' : percentage >= 40 ? 'D' : 'F';"
  );
  const testJs = `
const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateGrades } = require('../src/app.js');

test('calculates total, percentage, grade D and PASS for 45 avg', () => {
  const res = calculateGrades([45, 45, 45, 45, 45]);
  assert.equal(res.total, 225);
  assert.equal(res.percentage, 45);
  assert.equal(res.grade, 'D');
  assert.equal(res.status, 'PASS');
});

test('calculates grade A and PASS for 95 avg', () => {
  const res = calculateGrades([95, 95, 95, 95, 95]);
  assert.equal(res.grade, 'A');
  assert.equal(res.status, 'PASS');
});

test('rejects invalid marks out of range', () => {
  assert.throws(() => calculateGrades([101, 50, 50, 50, 50]));
  assert.throws(() => calculateGrades([-1, 50, 50, 50, 50]));
});
`;

  let appAttempts = 0;
  let reviewCalls = 0;
  const mockedRuntime = {
    ...realRuntime,
    restrictedPlan: async (_call, brief) => ({
      title: 'Mode2 Student Grade Calculator',
      summary: 'Implement calculateGrades for 5 subjects with strict validation and tests.',
      planKey: 'plan-' + brief.hash,
      briefSpec: brief,
      tasks: [
        {
          taskKey: 'calc_core',
          title: 'Implement calculateGrades module',
          instructions: 'Write src/app.js validating 5 marks between 0 and 100.',
          acceptanceCriteria: ['Rejects out-of-range marks', 'Assigns grade D for 40-59%', 'Displays PASS/FAIL'],
          requirementIds: ['REQ-1'],
          verificationMethod: 'node:test inside Windows AppContainer',
          targetFiles: ['src/app.js'],
          dependsOn: [],
          priority: 'HIGH',
          requiresReview: true,
          parallelSafe: false
        },
        {
          taskKey: 'calc_tests',
          title: 'Add unit tests',
          instructions: 'Write test/app.test.cjs covering thresholds and invalid inputs.',
          acceptanceCriteria: ['Tests grade D, A, and invalid inputs'],
          requirementIds: ['REQ-1'],
          verificationMethod: 'node:test inside Windows AppContainer',
          targetFiles: ['test/app.test.cjs'],
          dependsOn: ['calc_core'],
          priority: 'HIGH',
          requiresReview: true,
          parallelSafe: false
        }
      ]
    }),
    restrictedReview: async (_call, task, report, ws, opts) => {
      reviewCalls += 1;
      const payload = realRuntime.prepareReviewPayload(task, report, ws, opts);
      assert.equal(payload.verifiedExecution.authoritative, true);
      assert.equal(payload.verifiedExecution.enforcementLevel, 'OS_SANDBOX_ENFORCED');
      return {
        reviewDecision: 'ACCEPTED',
        reviewSummary: 'Offline mocked Codex review accepted corrected Grade Calculator after OS_SANDBOX_ENFORCED verification.',
        requestedCorrections: [],
        reviewKey: 'review-m2-mock'
      };
    }
  };

  try {
    const out = await runHybridWorkflow(
      { load: loadCompiled, launcher: LAUNCHER, executable: process.execPath },
      () => {},
      delivery,
      {
        name: 'Mode2 Student Grade Calculator',
        kind: 'node',
        description: 'Accept 5 subject marks (0-100), calculate total, percentage, grade (A>=90, B>=75, C>=60, D>=40, F<40), pass/fail, and reject invalid inputs.',
        repair: true,
        codexBudget: 3,
        antigravityBudget: 6
      },
      async () => {},
      {
        adapters: { runtime: mockedRuntime },
        probeAntigravityFn: async () => fakeVerifiedProbe(),
        antigravityGenerateFn: async ({ fileSpec, taskCategory }) => {
          if (fileSpec.path === 'src/app.js') {
            appAttempts += 1;
            const content = taskCategory === 'code_debugging' ? fixedCalcJs : buggyCalcJs;
            return { content: JSON.stringify({ schemaVersion: 1, path: 'src/app.js', content }), finishReason: 'stop' };
          }
          return { content: JSON.stringify({ schemaVersion: 1, path: 'test/app.test.cjs', content: testJs }), finishReason: 'stop' };
        }
      }
    );

    assert.equal(out.receipt.executionMode, 'hybrid');
    assert.equal(out.receipt.review, 'ACCEPTED');
    assert.equal(out.receipt.enforcement, 'OS_SANDBOX_ENFORCED');
    assert.equal(out.receipt.hostedCreditsSpent, 0);
    assert.equal(out.receipt.codexRequestsUsed, 2); // 1 plan + 1 review
    assert.equal(out.receipt.antigravityTasksUsed, 3); // 1 buggy src/app.js + 1 test + 1 correction
    assert.equal(out.receipt.correctionCount, 1);
    assert.equal(appAttempts, 2);
    assert.equal(reviewCalls, 1);
    assert.ok(fs.existsSync(out.deliveryJsonPath));
    for (const [f, h] of Object.entries(out.receipt.hashes)) {
      assert.equal(sha(fs.readFileSync(path.join(out.outputDir, f))), h);
    }
  } finally {
    fs.rmSync(delivery, { recursive: true, force: true });
  }
});

test('4. create-project.js and connections.js wire real Mode 2 native actions with zero inline styles', () => {
  const cpSrc = fs.readFileSync(path.join(EXT_ROOT, 'pages', 'create-project.js'), 'utf8');
  const connSrc = fs.readFileSync(path.join(EXT_ROOT, 'pages', 'connections.js'), 'utf8');
  assert.ok(cpSrc.includes('hyb.checkAssistedReadinessLive('), 'create-project.js must run fresh native checkAssistedReadinessLive');
  assert.ok(cpSrc.includes('hyb.startHybridProject('), 'create-project.js must call hyb.startHybridProject');
  assert.ok(cpSrc.includes('SHARED_STORE_MISMATCH'), 'create-project.js must show distinct Mode 2 error title');
  assert.ok(connSrc.includes('hyb.probeHybridReadiness('), 'connections.js must call hyb.probeHybridReadiness');
  assert.ok(connSrc.includes('Shared Store: Matched'));
  assert.ok(connSrc.includes('Proposal Workspace: Matched'));
  assert.ok(connSrc.includes('Sandbox Executable: Verified'));
  assert.ok(connSrc.includes('MCP Server: Connected'));
  assert.ok(connSrc.includes('Assisted Development: Ready'));
  assert.equal(/\bstyle=|\sonclick=/i.test(cpSrc), false);
  assert.equal(/\bstyle=|\sonclick=/i.test(connSrc), false);
});

test('5. assisted readiness accepts genuine matched shared store and rejects mismatched or outdated responses', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m2-assisted-'));
  try {
    const msgs = [];
    let connectCalled = 0;
    const s = session({
      folder,
      send: (m) => msgs.push(m),
      connect: async () => { connectCalled += 1; return { probe: async () => {} }; },
      runHybrid: async () => ({ outputDir: folder }),
      probeAntigravity: async () => fakeBlocked167Probe()
    });
    await s.handle({
      action: 'hybrid_check',
      subMode: 'assisted',
      name: 'GradeFlow Assisted Check',
      kind: 'web',
      description: 'Verify assisted hybrid skips unattended CLI block when shared store matches.',
      repair: true,
      codexBudget: 3,
      antigravityBudget: 6
    });
    const ready = msgs.find((m) => m.type === 'hybrid_ready');
    assert.ok(ready, `Expected hybrid_ready for assisted subMode, got: ${JSON.stringify(msgs)}`);
    assert.equal(ready.mode, 'assisted_hybrid');
    assert.equal(ready.sharedStore.sharedStoreMatched, true);
    assert.equal(connectCalled, 1);

    // Load actual extension HybridExecutionService into minimal window shim
    const vm = await import('node:vm');
    const win = {};
    vm.runInNewContext(fs.readFileSync(path.join(EXT_ROOT, 'js', 'services', 'hybrid-execution-service.js'), 'utf8'), {
      window: win,
      console,
      setTimeout,
      clearTimeout
    });
    const hyb = win.DevBridge.HybridExecutionService;

    const okRes = hyb.evaluateAssistedReadiness({
      ok: true,
      source: 'native_host',
      antigravity: fakeBlocked167Probe(),
      sharedStore: ready.sharedStore
    });
    assert.equal(okRes.ready, true);
    assert.equal(okRes.automationLevel, 3);
    assert.equal(okRes.sharedStoreMatched, true);

    const badStore = hyb.evaluateAssistedReadiness({
      ok: true,
      source: 'native_host',
      antigravity: fakeBlocked167Probe(),
      sharedStore: { ...ready.sharedStore, sharedStoreMatched: false }
    });
    assert.equal(badStore.ready, false);
    assert.equal(badStore.blockingCode, 'SHARED_STORE_MISMATCH');

    const badOutdated = hyb.evaluateAssistedReadiness({
      ok: true,
      source: 'native_host',
      antigravity: fakeBlocked167Probe()
    });
    assert.equal(badOutdated.ready, false);
    assert.equal(badOutdated.blockingCode, 'OUTDATED_RUNTIME');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('6. complete assisted hybrid_start -> runHybridWorkflow reaches WAITING_FOR_ANTIGRAVITY without calling unattended agy.exe', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-m2a-e2e-'));
  const delivery = path.join(tmpRoot, 'delivery');
  const storeDir = path.join(tmpRoot, 'store');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(delivery, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const realRuntime = await loadCompiled('runtime/restricted-actions');
  const { readCommStoreSnapshot } = await loadCompiled('storage/shared-store');
  let cliProbeCalls = 0;
  let planCalls = 0;

  try {
    const msgs = [];
    const s = session({
      folder: delivery,
      send: (m) => msgs.push(m),
      connect: async () => ({ load: loadCompiled, launcher: LAUNCHER, executable: process.execPath, probe: async () => {} }),
      probeAntigravity: async () => {
        cliProbeCalls += 1;
        return fakeBlocked167Probe();
      },
      runHybrid: async (build, progress, folder, input, checkpoint) =>
        runHybridWorkflow(build, progress, folder, input, checkpoint, {
          storeDirOverride: storeDir,
          workspaceDirOverride: workspaceDir,
          sharedStoreOverride: {
            sharedStoreMatched: true,
            workspaceMatched: true,
            sandboxMatched: true,
            blockingReasons: []
          },
          probeAntigravityFn: async () => {
            cliProbeCalls += 1;
            throw new Error('Unattended agy.exe MUST NOT be invoked in assisted mode');
          },
          adapters: {
            runtime: {
              ...realRuntime,
              restrictedPlan: async (_call, brief) => {
                planCalls += 1;
                return {
                  title: 'GradeFlow Assisted Plan',
                  summary: 'Offline mocked Codex plan for GradeFlow.',
                  planKey: 'plan-' + brief.hash,
                  briefSpec: brief,
                  tasks: [
                    {
                      taskKey: 'gradeflow_ui',
                      title: 'Build GradeFlow files',
                      instructions: 'Create index.html, style.css, app.js, test/app.test.cjs.',
                      acceptanceCriteria: ['Calculates 5 subject marks correctly'],
                      requirementIds: ['REQ-1'],
                      verificationMethod: 'AppContainer + Edge CDP',
                      targetFiles: ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'],
                      dependsOn: [],
                      priority: 'HIGH',
                      requiresReview: true,
                      parallelSafe: false
                    }
                  ]
                };
              }
            }
          }
        })
    });

    await s.handle({
      action: 'hybrid_check',
      subMode: 'assisted',
      name: 'Student Grade Calculator',
      kind: 'web',
      description: 'Offline assisted routing test.',
      repair: true,
      codexBudget: 3,
      antigravityBudget: 6
    });
    const ready = msgs.find((m) => m.type === 'hybrid_ready');
    assert.ok(ready && ready.mode === 'assisted_hybrid');

    // Reject unauthorized submode change during hybrid_start
    await s.handle({ action: 'hybrid_start', subMode: 'automatic', nonce: ready.nonce, approved: true });
    assert.ok(msgs.some((m) => m.type === 'hybrid_stop' && m.code === 'SUBMODE_CHANGE_REJECTED'));

    // Fresh assisted session completes hybrid_check -> hybrid_start -> WAITING_FOR_ANTIGRAVITY
    const msgs2 = [];
    const s2 = session({
      folder: delivery,
      send: (m) => msgs2.push(m),
      connect: async () => ({ load: loadCompiled, launcher: LAUNCHER, executable: process.execPath, probe: async () => {} }),
      probeAntigravity: async () => {
        cliProbeCalls += 1;
        return fakeBlocked167Probe();
      },
      runHybrid: async (build, progress, folder, input, checkpoint) =>
        runHybridWorkflow(build, progress, folder, input, checkpoint, {
          storeDirOverride: storeDir,
          workspaceDirOverride: workspaceDir,
          sharedStoreOverride: {
            sharedStoreMatched: true,
            workspaceMatched: true,
            sandboxMatched: true,
            blockingReasons: []
          },
          probeAntigravityFn: async () => {
            cliProbeCalls += 1;
            throw new Error('Unattended agy.exe MUST NOT be invoked in assisted mode');
          },
          adapters: {
            runtime: {
              ...realRuntime,
              restrictedPlan: async (_call, brief) => {
                planCalls += 1;
                return {
                  title: 'GradeFlow Assisted Plan',
                  summary: 'Offline mocked Codex plan for GradeFlow.',
                  planKey: 'plan-' + brief.hash,
                  briefSpec: brief,
                  tasks: [
                    {
                      taskKey: 'gradeflow_ui',
                      title: 'Build GradeFlow files',
                      instructions: 'Create index.html, style.css, app.js, test/app.test.cjs.',
                      acceptanceCriteria: ['Calculates 5 subject marks correctly'],
                      requirementIds: ['REQ-1'],
                      verificationMethod: 'AppContainer + Edge CDP',
                      targetFiles: ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'],
                      dependsOn: [],
                      priority: 'HIGH',
                      requiresReview: true,
                      parallelSafe: false
                    }
                  ]
                };
              }
            }
          }
        })
    });
    await s2.handle({
      action: 'hybrid_check',
      subMode: 'assisted',
      name: 'Student Grade Calculator',
      kind: 'web',
      description: 'Offline assisted routing test.',
      repair: true,
      codexBudget: 3,
      antigravityBudget: 6
    });
    const ready2 = msgs2.find((m) => m.type === 'hybrid_ready');
    await s2.handle({ action: 'hybrid_start', subMode: 'assisted', nonce: ready2.nonce, approved: true });
    const done = msgs2.find((m) => m.type === 'hybrid_done');
    assert.ok(done, `Expected hybrid_done with WAITING_FOR_ANTIGRAVITY, got: ${JSON.stringify(msgs2)}`);
    assert.equal(done.result.status, 'WAITING_FOR_ANTIGRAVITY');
    assert.equal(done.result.subMode, 'assisted');
    assert.equal(done.result.command, '/devbridge-run');
    assert.equal(done.result.codexRequestsUsed, 1);
    assert.equal(done.result.antigravityTasksUsed, 0);
    assert.equal(cliProbeCalls, 0);
    assert.equal(planCalls, 1);

    // Verify real MCP task exists in the shared store
    const snap = readCommStoreSnapshot('chatgpt', { DEVBRIDGE_STORE_DIR: storeDir }).snapshot;
    const createdTask = snap.tasks.find((t) => t.task_id === done.result.taskId);
    assert.ok(createdTask);
    assert.equal(createdTask.status, 'READY');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
