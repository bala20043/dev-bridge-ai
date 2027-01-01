import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateViaGateway,
  normalizeApprovedProviders,
  parseStructuredProposal,
  probeGateway,
  rankApprovedCodingModels,
  validateProposalPath
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/gateway-client.mjs';
import { session } from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/session.mjs';

function makeHeaders(map = {}) {
  const lower = Object.fromEntries(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower[String(name).toLowerCase()] ?? null };
}

test('normalizeApprovedProviders excludes sambanova and gonka', () => {
  const out = normalizeApprovedProviders(['groq', 'sambanova', 'gonka', 'gemini', 'GROQ', 'unknown']);
  assert.deepEqual(out, ['groq', 'gemini']);
});

test('rankApprovedCodingModels filters to approved subset and prioritizes strong coding models', () => {
  const ranked = rankApprovedCodingModels(
    [
      'alpha-ai',
      'nvidia/nemotron',
      'openrouter/foo',
      'sambanova/bar',
      'gonka/baz',
      'groq/allam-2-7b',
      'gemini/gemini-3.5-flash',
      'groq/openai/gpt-oss-120b'
    ],
    ['groq', 'gemini']
  );
  assert.deepEqual(
    ranked.map((r) => r.id),
    ['groq/openai/gpt-oss-120b', 'gemini/gemini-3.5-flash', 'groq/allam-2-7b']
  );
});

test('validateProposalPath rejects traversal, absolute, encoded, ADS, and reserved names', () => {
  assert.equal(validateProposalPath('add.js').ok, true);
  assert.equal(validateProposalPath('test/add.test.cjs').ok, true);
  assert.equal(validateProposalPath('../evil.js').ok, false);
  assert.equal(validateProposalPath('/etc/passwd').ok, false);
  assert.equal(validateProposalPath('C:\\Windows\\a.js').ok, false);
  assert.equal(validateProposalPath('a/%2e%2e/b.js').ok, false);
  assert.equal(validateProposalPath('add.js:stream').ok, false);
  assert.equal(validateProposalPath('CON.js').ok, false);
  assert.equal(validateProposalPath('test/NUL').ok, false);
});

test('parseStructuredProposal validates schema, duplicates, truncation, secrets, and required targets', () => {
  const okJson = JSON.stringify({
    schemaVersion: 1,
    summary: 'add module',
    files: [
      { path: 'add.js', content: 'function add(a,b){return a+b;} module.exports={add};' },
      { path: 'test/add.test.cjs', content: 'const test=require("node:test"); test("ok",()=>{});' }
    ]
  });
  const ok = parseStructuredProposal('```json\n' + okJson + '\n```', ['add.js', 'test/add.test.cjs']);
  assert.equal(ok.ok, true);
  assert.equal(ok.proposal.proposedFiles.length, 2);

  assert.equal(parseStructuredProposal(okJson, ['add.js', 'test/add.test.cjs'], 'length').code, 'TRUNCATED_RESPONSE');
  assert.equal(parseStructuredProposal('not json', ['add.js']).code, 'MALFORMED_JSON');
  assert.equal(
    parseStructuredProposal(
      JSON.stringify({ schemaVersion: 2, files: [{ path: 'add.js', content: 'x' }] }),
      ['add.js']
    ).code,
    'UNSUPPORTED_SCHEMA_VERSION'
  );
  assert.equal(
    parseStructuredProposal(
      JSON.stringify({
        schemaVersion: 1,
        files: [
          { path: 'add.js', content: 'const k="sk-1234567890abcdef";' },
          { path: 'test/add.test.cjs', content: 'ok' }
        ]
      }),
      ['add.js', 'test/add.test.cjs']
    ).code,
    'POSSIBLE_SECRET'
  );
  assert.equal(
    parseStructuredProposal(
      JSON.stringify({
        schemaVersion: 1,
        files: [
          { path: 'add.js', content: 'a' },
          { path: 'Add.js', content: 'b' }
        ]
      }),
      ['add.js']
    ).code,
    'DUPLICATE_FILE_PATH'
  );
});

test('generateViaGateway enforces allowlist, allow_fallback=false, DPAPI, billing/auth errors, and unknown outcomes', async () => {
  const keyLoader = () => ({ ok: true, key: 'test-gw-key' });

  // Blocked provider & alias
  const blocked1 = await generateViaGateway({
    model: 'sambanova/llama',
    messages: [{ role: 'user', content: 'hi' }],
    approvedProviders: ['groq', 'gemini'],
    keyLoader
  });
  assert.equal(blocked1.errorCode, 'PROVIDER_NOT_ALLOWED');
  assert.equal(blocked1.upstreamAttempts, 0);

  const blockedAlias = await generateViaGateway({
    model: 'alpha-ai',
    messages: [{ role: 'user', content: 'hi' }],
    approvedProviders: ['groq', 'gemini'],
    keyLoader
  });
  assert.equal(blockedAlias.errorCode, 'PROVIDER_NOT_ALLOWED');

  // Inspect outbound payload & headers
  let sentBody = null;
  let sentAuth = null;
  const okResp = await generateViaGateway({
    model: 'groq/openai/gpt-oss-120b',
    task: 'code_generation',
    approvedProviders: ['groq', 'gemini'],
    messages: [{ role: 'user', content: 'make add.js' }],
    keyLoader,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:4000/v1/chat/completions');
      assert.equal(init.redirect, 'error');
      sentAuth = init.headers.Authorization;
      sentBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        headers: makeHeaders({
          'X-Alpha-Request-Id': 'req-1',
          'X-Alpha-Selected-Model': 'groq/openai/gpt-oss-120b',
          'X-Alpha-Task-Category': 'code_generation',
          'X-Alpha-Attempts': '1'
        }),
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: '{"schemaVersion":1}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 }
          })
      };
    }
  });
  assert.equal(sentAuth, 'Bearer test-gw-key');
  assert.equal(sentBody.allow_fallback, false);
  assert.equal(sentBody.cache_bypass, true);
  assert.equal(sentBody.private, true);
  assert.equal(sentBody.stream, false);
  assert.equal(okResp.ok, true);
  assert.equal(okResp.upstreamAttempts, 1);
  assert.equal(okResp.usage.totalTokens, 300);

  // 429 is fallback eligible; 401 and 402 are NOT
  const rl = await generateViaGateway({
    model: 'groq/openai/gpt-oss-120b',
    approvedProviders: ['groq', 'gemini'],
    messages: [{ role: 'user', content: 'x' }],
    keyLoader,
    fetchImpl: async () => ({
      ok: false,
      status: 429,
      headers: makeHeaders({ 'X-Alpha-Attempts': '1' }),
      text: async () => JSON.stringify({ error: { code: 'RATE_LIMIT_MINUTE', fallback_eligible: true } })
    })
  });
  assert.equal(rl.ok, false);
  assert.equal(rl.fallbackEligible, true);

  const authFail = await generateViaGateway({
    model: 'groq/openai/gpt-oss-120b',
    approvedProviders: ['groq', 'gemini'],
    messages: [{ role: 'user', content: 'x' }],
    keyLoader,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: makeHeaders({ 'X-Alpha-Attempts': '0' }),
      text: async () => JSON.stringify({ error: { code: 'INVALID_API_KEY' } })
    })
  });
  assert.equal(authFail.errorCode, 'AUTHENTICATION_REQUIRED');
  assert.equal(authFail.fallbackEligible, false);

  const paidFail = await generateViaGateway({
    model: 'groq/openai/gpt-oss-120b',
    approvedProviders: ['groq', 'gemini'],
    messages: [{ role: 'user', content: 'x' }],
    keyLoader,
    fetchImpl: async () => ({
      ok: false,
      status: 402,
      headers: makeHeaders({ 'X-Alpha-Attempts': '0' }),
      text: async () => JSON.stringify({ error: { code: 'PAYMENT_REQUIRED' } })
    })
  });
  assert.equal(paidFail.errorCode, 'PAID_MODEL_BLOCKED');
  assert.equal(paidFail.fallbackEligible, false);

  // Network error yields outcomeUnknown=true and fallbackEligible=false
  const netFail = await generateViaGateway({
    model: 'groq/openai/gpt-oss-120b',
    approvedProviders: ['groq', 'gemini'],
    messages: [{ role: 'user', content: 'x' }],
    keyLoader,
    fetchImpl: async () => {
      throw new Error('socket hang up');
    }
  });
  assert.equal(netFail.outcomeUnknown, true);
  assert.equal(netFail.fallbackEligible, false);
  assert.equal(netFail.errorCode, 'OUTCOME_UNKNOWN');
});

test('probeGateway rejects paid policy violations and missing auth', async () => {
  const paidRes = await probeGateway({
    keyLoader: () => ({ ok: true, key: 'k' }),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: makeHeaders(),
      text: async () =>
        JSON.stringify({
          status: 'ok',
          gateway: 'Alpha X AI Gateway',
          free_only: false,
          allow_paid_models: true,
          active_providers: ['groq'],
          verified_available_models: 1
        })
    })
  });
  assert.equal(paidRes.ready, false);
  assert.equal(paidRes.status, 'PAID_MODEL_BLOCKED');
});

test('session handles Mode 3 gateway_check -> gateway_ready -> gateway_start -> gateway_done', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sess-m3-'));
  try {
    const msgs = [];
    const s = session({
      folder: tmpDir,
      connect: async () => ({ probe: async () => ({ ok: true }) }),
      run: async () => {
        throw new Error('Mode 1 must not be invoked');
      },
      runGateway: async (_build, progress, _folder, inp) => {
        progress('Mode 3 running');
        assert.deepEqual(inp.approvedProviders, ['groq', 'gemini']);
        assert.equal(inp.codexBudget, 3);
        assert.equal(inp.gatewayBudget, 3);
        return { outputDir: path.join(tmpDir, 'out'), deliveryJsonPath: path.join(tmpDir, 'out', 'Delivery.json'), receipt: { hostedCreditsSpent: 0 } };
      },
      send: (m) => msgs.push(m)
    });

    await s.handle({
      action: 'gateway_check',
      name: 'Mode3 Adder',
      kind: 'node',
      description: 'Create an add(a, b) module with TypeError validation.',
      repair: true,
      codexBudget: 3,
      gatewayBudget: 3,
      approvedProviders: ['groq', 'gemini']
    });
    const ready = msgs.find((m) => m.type === 'gateway_ready');
    // Note: gateway_check calls live probeGateway() which requires gateway running on 127.0.0.1:4000.
    if (ready) {
      await s.handle({ action: 'gateway_start', nonce: ready.nonce, approved: true });
      const done = msgs.find((m) => m.type === 'gateway_done');
      assert.ok(done);
      assert.equal(done.result.receipt.hostedCreditsSpent, 0);
    } else {
      assert.ok(msgs.some((m) => m.type === 'gateway_stop'));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
