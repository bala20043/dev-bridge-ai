/**
 * Offline verification suite for Mode 2 — Hybrid Automatic Development
 * (Codex plans & reviews, Antigravity codes & corrects, DevBridge verifies).
 *
 * ZERO live Codex calls. ZERO live Antigravity calls. ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadHybridService() {
  const ctx = {
    console, Date, Math, Number, String, Boolean, Array, Object, JSON, RegExp, Error, Promise, Set, Map
  };
  ctx.window = ctx;
  ctx.DevBridge = {};
  const src = fs.readFileSync(path.join(ROOT, 'extension', 'js', 'services', 'hybrid-execution-service.js'), 'utf8');
  vm.runInNewContext(src, ctx, { filename: 'hybrid-execution-service.js' });
  return ctx.window.DevBridge.HybridExecutionService;
}

const VERIFIED_TEST_READINESS = {
  codexInstalled: true,
  codexAuthenticated: true,
  windowsSandboxAvailable: true,
  nativeHostConnected: true,
  antigravityProbe: {
    installed: true,
    version: '1.6.6',
    authenticated: true,
    authMethod: 'Google OAuth',
    interactiveAvailable: true,
    sandboxSupported: true,
    restrictedExecutionSupported: true,
    automaticExecutionSupported: true,
    preventiveIsolationVerified: true,
    advertisedToolCount: 0
  }
};

test('Baseline agy.exe 1.6.6 blocks unattended Hybrid without spending Codex planning request', async () => {
  const hyb = loadHybridService();
  let codexCalled = 0;
  let agyCalled = 0;
  const res = await hyb.runHybridWorkflow(
    { name: 'Demo', kind: 'node', repair: true },
    {
      readiness: {},
      codex: { generatePlan: async () => { codexCalled++; return {}; }, reviewImplementation: async () => ({ decision: 'ACCEPTED' }) },
      antigravity: { generateProposal: async () => { agyCalled++; return {}; }, generateCorrection: async () => { agyCalled++; return {}; } },
      sandbox: { verifyProposal: async () => ({ ok: true }) }
    }
  );
  assert.equal(res.ok, false);
  assert.equal(res.status, 'BLOCKED');
  assert.equal(res.code, 'AGY_TOOLS_ADVERTISED');
  assert.equal(codexCalled, 0, 'Must never spend Codex planning request when Antigravity is blocked');
  assert.equal(agyCalled, 0);
  assert.equal(res.hostedCreditsSpent, 0);
});

test('Hybrid routes plan/review -> Codex, coding/correction -> Antigravity, sandbox -> DevBridge', async () => {
  const hyb = loadHybridService();
  const trace = [];
  let attempt = 0;
  const res = await hyb.runHybridWorkflow(
    { name: 'Adder', kind: 'node', repair: true, autoReviewCorrection: true, codexBudget: 3, antigravityBudget: 4 },
    {
      readiness: VERIFIED_TEST_READINESS,
      onProgress: (p) => trace.push(`${p.stage}:${p.provider}`),
      codex: {
        generatePlan: async () => ({ title: 'Add Plan', steps: ['Write add'] }),
        reviewImplementation: async () => {
          const d = trace.filter((t) => t === 'review:codex').length === 1 ? 'CHANGES_REQUIRED' : 'ACCEPTED';
          return { decision: d, summary: d === 'ACCEPTED' ? 'Looks good.' : 'Add JSDoc.', corrections: d === 'ACCEPTED' ? [] : ['Add JSDoc'] };
        }
      },
      antigravity: {
        generateProposal: async () => {
          attempt++;
          return { proposedFiles: [{ path: 'src/app.js', operation: 'write', content: 'module.exports={add:(a,b)=>a-b};' }, { path: 'test/app.test.cjs', operation: 'write', content: 'test' }] };
        },
        generateCorrection: async () => {
          attempt++;
          return { proposedFiles: [{ path: 'src/app.js', operation: 'write', content: 'module.exports={add:(a,b)=>a+b};' }, { path: 'test/app.test.cjs', operation: 'write', content: 'test' }] };
        }
      },
      sandbox: {
        verifyProposal: async () =>
          attempt === 1
            ? { ok: false, feedback: 'Expected 5, got -1' }
            : { ok: true, testsPassed: 2, fileHashes: { 'src/app.js': 'h1', 'test/app.test.cjs': 'h2' } }
      }
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 'COMPLETED');
  assert.equal(res.reviewDecision, 'ACCEPTED');
  assert.equal(res.requestedCorrections.length, 0, 'Stale review corrections must be cleared on ACCEPTED');
  assert.equal(res.reviewHistory.length, 2, 'Prior CHANGES_REQUIRED preserved in reviewHistory');
  assert.equal(res.codexRequestsUsed, 3); // 1 plan + 2 reviews
  assert.equal(res.antigravityRequestsUsed, 3); // 1 coding + 1 test correction + 1 review correction
  assert.equal(res.hostedCreditsSpent, 0);
  assert.equal(trace[0], 'planning:codex');
  assert.equal(trace[1], 'coding:antigravity');
  assert.equal(trace[2], 'testing:devbridge');
  assert.equal(trace[3], 'correction:antigravity');
  assert.equal(res.deliveryReport.executionMode, 'hybrid');
  assert.equal(res.deliveryReport.fileHashes['src/app.js'], 'h1');
  assert.equal(res.deliveryReport.fileHashes['test/app.test.cjs'], 'h2');
});

test('Hybrid rejects unsafe proposal paths and enforces saved plan reuse + stop cancellation', async () => {
  const hyb = loadHybridService();
  let planCalls = 0;
  const bad = await hyb.runHybridWorkflow(
    { name: 'Unsafe', kind: 'node', repair: true, savedPlan: { title: 'Saved' } },
    {
      readiness: VERIFIED_TEST_READINESS,
      codex: { generatePlan: async () => { planCalls++; return {}; }, reviewImplementation: async () => ({ decision: 'ACCEPTED' }) },
      antigravity: {
        generateProposal: async () => ({ proposedFiles: [{ path: '../secret.txt', operation: 'write', content: 'oops' }] }),
        generateCorrection: async () => ({})
      },
      sandbox: { verifyProposal: async () => ({ ok: true }) }
    }
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'UNSAFE_PATH');
  assert.equal(planCalls, 0, 'Saved plan must be reused without regenerating planning');

  const stopped = await hyb.runHybridWorkflow(
    { name: 'StopTest', kind: 'node' },
    {
      readiness: VERIFIED_TEST_READINESS,
      isCancelled: () => true,
      codex: { generatePlan: async () => ({}), reviewImplementation: async () => ({ decision: 'ACCEPTED' }) },
      antigravity: { generateProposal: async () => ({}), generateCorrection: async () => ({}) },
      sandbox: { verifyProposal: async () => ({ ok: true }) }
    }
  );
  assert.equal(stopped.ok, false);
  assert.equal(stopped.status, 'STOPPED');
  assert.equal(stopped.codexRequestsUsed, 0);
});

test('Zero inline styles introduced and workspace.html loads hybrid-execution-service.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'extension', 'workspace.html'), 'utf8');
  assert.ok(html.includes('js/services/hybrid-execution-service.js'));
  for (const rel of [
    'extension/js/services/hybrid-execution-service.js',
    'extension/pages/create-project.js',
    'extension/pages/connections.js',
    'extension/pages/project-workspace.js'
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    new vm.Script(code, { filename: rel });
    assert.ok(!/\bstyle\s*:/.test(code), `Inline style found in ${rel}`);
  }
});
