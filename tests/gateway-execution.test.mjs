/**
 * Offline verification suite for Mode 3 — Automatic Codex + Alpha X AI Gateway.
 * ZERO live Codex calls. ZERO live gateway generation calls. ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadGatewayService() {
  const ctx = {
    console, Date, Math, Number, String, Boolean, Array, Object, JSON, RegExp, Error, Promise, Set, Map, URL,
    setTimeout, clearTimeout
  };
  ctx.window = ctx;
  ctx.DevBridge = {};
  const src = fs.readFileSync(path.join(ROOT, 'extension', 'js', 'services', 'gateway-execution-service.js'), 'utf8');
  vm.runInNewContext(src, ctx, { filename: 'gateway-execution-service.js' });
  return ctx.window.DevBridge.GatewayExecutionService;
}

const READY = {
  gatewayOnline: true,
  gatewayAuthenticated: true,
  nativeHostConnected: true,
  codexAuthenticated: true,
  windowsSandboxAvailable: true,
  freeOnly: true,
  allowPaidModels: false,
  activeProviders: ['groq', 'gemini'],
  eligibleModels: 12,
  quotaStatus: 'OK'
};

test('Endpoint pinning, provider allowlist (excludes SambaNova), and readiness gates', () => {
  const gw = loadGatewayService();
  assert.equal(gw.validateGatewayEndpoint('http://127.0.0.1:4000').ok, true);
  assert.equal(gw.validateGatewayEndpoint('https://evil.example.com:4000').ok, false);
  assert.equal(gw.validateGatewayEndpoint('http://user:pass@127.0.0.1:4000').ok, false);
  assert.equal(gw.validateGatewayEndpoint('http://127.0.0.1:4000?k=1').ok, false);
  assert.equal(gw.isApprovedProvider('groq'), true);
  assert.equal(gw.isApprovedProvider('sambanova'), false);

  assert.equal(gw.evaluateGatewayReadiness({ ...READY, gatewayOnline: false }).status, 'GATEWAY_OFFLINE');
  assert.equal(gw.evaluateGatewayReadiness({ ...READY, gatewayAuthenticated: false }).status, 'AUTHENTICATION_REQUIRED');
  assert.equal(gw.evaluateGatewayReadiness({ ...READY, allowPaidModels: true }).status, 'PAID_MODEL_BLOCKED');
  assert.equal(gw.evaluateGatewayReadiness({ ...READY, activeProviders: ['sambanova'] }).status, 'NO_ELIGIBLE_MODELS');
  assert.equal(gw.evaluateGatewayReadiness({ ...READY, quotaStatus: 'EXHAUSTED' }).status, 'QUOTA_EXHAUSTED');
  assert.equal(gw.evaluateGatewayReadiness({ ...READY, windowsSandboxAvailable: false }).status, 'SANDBOX_UNAVAILABLE');
  assert.equal(gw.evaluateGatewayReadiness({ ...READY, quotaStatus: 'UNKNOWN' }).status, 'QUOTA_UNKNOWN');
  assert.equal(gw.evaluateGatewayReadiness(READY).status, 'READY');
});

test('Structured proposal parser strips markdown fences and rejects bad/secret/traversal/extra files', () => {
  const gw = loadGatewayService();
  const ok = gw.parseStructuredProposal(
    '```json\n{"implementationSummary":"ok","proposedFiles":[{"path":"src/app.js","operation":"write","content":"module.exports={x:1};"}]}\n```',
    ['src/app.js']
  );
  assert.equal(ok.ok, true);
  assert.equal(gw.parseStructuredProposal('{bad json', ['src/app.js']).code, 'MALFORMED_JSON');
  assert.equal(gw.parseStructuredProposal('{"proposedFiles":[{"path":"../x","operation":"write","content":"1"}]}', ['src/app.js']).code, 'UNSAFE_PATH');
  assert.equal(gw.parseStructuredProposal('{"proposedFiles":[{"path":".env","operation":"write","content":"A=1"}]}', ['.env']).code, 'PROTECTED_FILE');
  assert.equal(gw.parseStructuredProposal('{"proposedFiles":[{"path":"src/app.js","operation":"write","content":"const k = \'sk-1234567890abcdef\';"}]}', ['src/app.js']).code, 'SECRET_DETECTED');
  assert.equal(gw.parseStructuredProposal('{"proposedFiles":[{"path":"extra.js","operation":"write","content":"1"}]}', ['src/app.js']).code, 'UNEXPECTED_FILE');
});

test('Full Mode 3 workflow: offline gate, fallback 429 counting every attempt, correction, review, zero credits', async () => {
  const gw = loadGatewayService();
  let codexCalls = 0;
  const blocked = await gw.runGatewayWorkflow(
    { name: 'OffTest', kind: 'node' },
    { readiness: { ...READY, gatewayOnline: false }, codex: { generatePlan: async () => { codexCalls++; return {}; } } }
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'GATEWAY_OFFLINE');
  assert.equal(codexCalls, 0, 'Must never spend Codex planning request when gateway is offline');

  const trace = [];
  let gwCall = 0;
  let testCall = 0;
  const res = await gw.runGatewayWorkflow(
    { name: 'Calc', kind: 'node', repair: true, autoReviewCorrection: true, approvedProviders: ['groq', 'gemini'], codexBudget: 3, gatewayBudget: 6 },
    {
      readiness: READY,
      onProgress: (p) => trace.push(`${p.stage}:${p.provider}`),
      codex: {
        generatePlan: async () => ({ title: 'Calc', steps: ['Write app'] }),
        reviewImplementation: async () => ({ decision: 'ACCEPTED', summary: 'All good.' })
      },
      gateway: {
        complete: async ({ provider }) => {
          gwCall++;
          if (gwCall === 1) return { ok: false, status: 429, error: 'RATE_LIMITED', provider };
          const code = gwCall === 2 ? 'module.exports={add:(a,b)=>a-b};' : 'module.exports={add:(a,b)=>a+b};';
          return {
            ok: true, status: 200, provider, model: 'alpha-ai',
            usage: { totalTokens: 500 },
            content: JSON.stringify({
              implementationSummary: 'calc',
              proposedFiles: [
                { path: 'src/app.js', operation: 'write', content: code },
                { path: 'test/app.test.cjs', operation: 'write', content: 'test' }
              ]
            })
          };
        }
      },
      sandbox: {
        verifyProposal: async () => {
          testCall++;
          return testCall === 1
            ? { ok: false, feedback: 'Expected 5 got -1' }
            : { ok: true, testsPassed: 2, fileHashes: { 'src/app.js': 'h1' } };
        }
      }
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 'COMPLETED');
  assert.equal(res.gatewayAttemptsUsed, 3, 'Must count 429 fallback + initial + correction');
  assert.equal(res.fallbackAttempts, 1);
  assert.equal(res.codexRequestsUsed, 2); // 1 plan + 1 review
  assert.equal(res.tokenUsage, 1000);
  assert.equal(res.hostedCreditsSpent, 0);
  assert.equal(res.deliveryReport.executionMode, 'gateway');
});

test('Unknown transport outcome, 401 auth failure, paid flag, and unsupported kind fail closed', async () => {
  const gw = loadGatewayService();
  const baseDeps = (complete) => ({
    readiness: READY,
    codex: { generatePlan: async () => ({}), reviewImplementation: async () => ({ decision: 'ACCEPTED' }) },
    gateway: { complete },
    sandbox: { verifyProposal: async () => ({ ok: true }) }
  });

  const unsup = await gw.runGatewayWorkflow({ name: 'X', kind: 'mobile' }, baseDeps(async () => ({})));
  assert.equal(unsup.code, 'UNSUPPORTED_PROJECT_TYPE');

  const paid = await gw.runGatewayWorkflow({ name: 'X', kind: 'node' }, baseDeps(async () => ({ ok: true, paid: true })));
  assert.equal(paid.code, 'PAID_MODEL_BLOCKED');

  const auth = await gw.runGatewayWorkflow({ name: 'X', kind: 'node' }, baseDeps(async () => ({ ok: false, status: 401 })));
  assert.equal(auth.code, 'AUTHENTICATION_REQUIRED');

  let calls = 0;
  const unk = await gw.runGatewayWorkflow({ name: 'X', kind: 'node', approvedProviders: ['groq', 'gemini'] }, baseDeps(async () => { calls++; throw new Error('ECONNRESET'); }));
  assert.equal(unk.code, 'OUTCOME_UNKNOWN');
  assert.equal(calls, 1, 'Must never auto-retry an ambiguous transport failure');
});

test('Zero inline styles and workspace.html loads gateway-execution-service.js', () => {
  const html = fs.readFileSync(path.join(ROOT, 'extension', 'workspace.html'), 'utf8');
  assert.ok(html.includes('js/services/gateway-execution-service.js'));
  for (const rel of [
    'extension/js/services/gateway-execution-service.js',
    'extension/pages/create-project.js',
    'extension/pages/connections.js'
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    new vm.Script(code, { filename: rel });
    assert.ok(!/\bstyle\s*:/.test(code), `Inline style found in ${rel}`);
  }
});
