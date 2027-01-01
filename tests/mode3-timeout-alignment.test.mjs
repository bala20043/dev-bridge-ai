import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODE3_TIMEOUT_PROFILES,
  getAttemptTimeoutMs,
  resolveTaskType
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/mode3-health.mjs';
import {
  generateViaGateway,
  probeGateway
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/gateway-client.mjs';

test('all Mode 3 timeout profiles obey strict layer ordering', () => {
  for (const [name, p] of Object.entries(MODE3_TIMEOUT_PROFILES)) {
    assert.ok(p.attemptSeconds < p.gatewayDeadlineSeconds, `${name}: attempt < gateway`);
    assert.ok(p.gatewayDeadlineSeconds < p.nativeHttpSeconds, `${name}: gateway < native`);
    assert.ok(p.nativeHttpSeconds < p.dashboardDeadlineSeconds, `${name}: native < dashboard`);
  }
  assert.equal(resolveTaskType('index.html'), 'html');
  assert.equal(resolveTaskType('style.css'), 'css');
  assert.equal(resolveTaskType('app.js'), 'javascript');
  assert.equal(resolveTaskType('test/app.test.cjs'), 'tests');
  assert.equal(resolveTaskType('app.js', 'code_debugging'), 'debugging');
  assert.equal(resolveTaskType('app.js', 'review_correction'), 'review_correction');
  assert.equal(getAttemptTimeoutMs({ filePath: 'app.js' }), 220000);
  assert.equal(getAttemptTimeoutMs({ filePath: 'index.html' }), 125000);
});

test('generateViaGateway sends client_profile and task_type cleanly', async () => {
  let bodySent = null;
  const res = await generateViaGateway({
    model: 'groq/openai/gpt-oss-120b',
    task: 'code_generation',
    clientProfile: 'devbridge_mode3',
    taskType: 'javascript',
    approvedProviders: ['groq', 'gemini'],
    messages: [{ role: 'user', content: 'x' }],
    keyLoader: () => ({ ok: true, key: 'k' }),
    fetchImpl: async (_url, init) => {
      bodySent = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
      };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(bodySent.client_profile, 'devbridge_mode3');
  assert.equal(bodySent.task_type, 'javascript');
  assert.equal(bodySent.allow_fallback, false);
});

test('probeGateway reports RESTART_REQUIRED honestly when /v1/timeout-profiles is missing on an older running gateway', async () => {
  const res = await probeGateway({
    keyLoader: () => ({ ok: true, key: 'k' }),
    fetchImpl: async (url) => {
      if (url.endsWith('/health')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({
            status: 'ok',
            gateway: 'Alpha X AI Gateway',
            free_only: true,
            allow_paid_models: false,
            phase: 15,
            active_providers: ['groq'],
            verified_available_models: 1
          })
        };
      }
      if (url.endsWith('/v1/models')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ data: [{ id: 'groq/openai/gpt-oss-120b' }] })
        };
      }
      if (url.endsWith('/v1/quota/providers')) {
        return { ok: true, status: 200, headers: { get: () => null }, text: async () => '{}' };
      }
      // Simulate older running gateway returning 404 for /v1/timeout-profiles
      return { ok: false, status: 404, headers: { get: () => null }, text: async () => '{}' };
    }
  });
  assert.equal(res.ready, true);
  assert.equal(res.timeoutProfile.status, 'RESTART_REQUIRED');
  assert.equal(res.timeoutProfile.supported, false);
});
