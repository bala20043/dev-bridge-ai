import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  ProviderHealthTracker,
  allocateOutputTokens,
  buildFileManifest,
  diagnoseFailure,
  getAttemptTimeoutMs,
  identifyAffectedFiles,
  loadCheckpoint,
  normalizeFailureFingerprint,
  parseNodeTestOutput,
  parseSingleFileProposal,
  recommendBudgets,
  saveCheckpoint,
  validateCrossFileConsistency
} from 'file:///C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/mode3-health.mjs';

test('budget recommendation, adaptive token allocation, and adaptive timeouts', () => {
  assert.equal(recommendBudgets(2).gatewayMax, 6);
  assert.equal(recommendBudgets(4).gatewayMax, 10);
  assert.equal(recommendBudgets(6).gatewayMax, 15);

  const htmlTok = allocateOutputTokens({ filePath: 'index.html' });
  const jsTok = allocateOutputTokens({ filePath: 'app.js' });
  const jsRetryTok = allocateOutputTokens({ filePath: 'app.js', isRetry: true });
  assert.ok(jsTok > htmlTok);
  assert.ok(jsRetryTok > jsTok);
  assert.equal(allocateOutputTokens({ filePath: 'app.js', approvedMaxTokens: 2048 }), 2048);

  assert.ok(getAttemptTimeoutMs({ filePath: 'app.js' }) > getAttemptTimeoutMs({ filePath: 'index.html' }));
  assert.ok(getAttemptTimeoutMs({ filePath: 'app.js', taskCategory: 'code_debugging', isRetry: true }) > getAttemptTimeoutMs({ filePath: 'app.js', taskCategory: 'code_debugging' }));
});

test('buildFileManifest orders web dependencies deterministically', () => {
  const m = buildFileManifest('web', ['test/app.test.cjs', 'app.js', 'style.css', 'index.html']);
  assert.deepEqual(m.map((x) => x.path), ['index.html', 'style.css', 'app.js', 'test/app.test.cjs']);
  assert.deepEqual(m[0].dependencies, []);
  assert.deepEqual(m[3].dependencies, ['app.js']);
});

test('parseSingleFileProposal enforces exact single file, truncation, incomplete JSON, and secret checks', () => {
  const good = parseSingleFileProposal(
    '```json\n{"schemaVersion":1,"path":"index.html","content":"<!doctype html><html></html>"}\n```',
    'index.html',
    'stop'
  );
  assert.equal(good.ok, true);
  assert.equal(good.file.path, 'index.html');

  assert.equal(parseSingleFileProposal('{"schemaVersion":1}', 'index.html', 'length').code, 'TRUNCATED_RESPONSE');
  assert.equal(parseSingleFileProposal('{"schemaVersion":1,"path":"index.html"', 'index.html').code, 'INCOMPLETE_JSON');
  assert.equal(
    parseSingleFileProposal(
      JSON.stringify({ schemaVersion: 1, path: 'style.css', content: 'body{}' }),
      'index.html'
    ).code,
    'UNEXPECTED_FILE_PATH'
  );
  assert.equal(
    parseSingleFileProposal(
      JSON.stringify({ schemaVersion: 1, files: [{ path: 'a.js', content: '1' }, { path: 'b.js', content: '2' }] }),
      'a.js'
    ).code,
    'UNEXPECTED_FILE_PATH'
  );
  assert.equal(
    parseSingleFileProposal(
      JSON.stringify({ schemaVersion: 1, path: 'app.js', content: 'const k="sk-1234567890abcdef";' }),
      'app.js'
    ).code,
    'POSSIBLE_SECRET'
  );
});

test('validateCrossFileConsistency catches missing assets, external CDNs, and missing exports/tests', () => {
  const valid = validateCrossFileConsistency(
    {
      'index.html': '<html><link rel="stylesheet" href="style.css"><script src="app.js"></script></html>',
      'style.css': 'body { margin: 0; }',
      'app.js': 'function add(a,b){return a+b;} if (typeof module!=="undefined") module.exports={add};',
      'test/app.test.cjs': 'const test = require("node:test"); test("ok", () => {});'
    },
    'web'
  );
  assert.equal(valid.ok, true);

  const bad = validateCrossFileConsistency(
    {
      'index.html': '<html><link rel="stylesheet" href="https://cdn.example.com/a.css"></html>',
      'style.css': '',
      'app.js': 'console.log(1);',
      'test/app.test.cjs': 'assert(true);'
    },
    'web'
  );
  assert.equal(bad.ok, false);
  assert.ok(bad.issues.length >= 4);
});

test('ProviderHealthTracker cools down repeatedly timing-out models and providers', () => {
  let now = 1000;
  const h = new ProviderHealthTracker({ now: () => now, modelTimeoutCooldownMs: 120000, providerTimeoutCooldownMs: 180000 });
  const cands = [
    { id: 'cloudflare/@cf/openai/gpt-oss-120b', provider: 'cloudflare', score: 100 },
    { id: 'cloudflare/@cf/qwen/qwen3.8-27b', provider: 'cloudflare', score: 95 },
    { id: 'groq/openai/gpt-oss-120b', provider: 'groq', score: 90 }
  ];

  // 1st timeout on Cloudflare penalizes it behind Groq
  h.recordFailure('cloudflare/@cf/openai/gpt-oss-120b', 'PROVIDER_TIMEOUT');
  assert.equal(h.selectRanked(cands)[0].id, 'groq/openai/gpt-oss-120b');

  // 2nd timeout across Cloudflare puts entire Cloudflare provider in cooldown
  h.recordFailure('cloudflare/@cf/qwen/qwen3.8-27b', 'PROVIDER_TIMEOUT');
  const active = h.selectRanked(cands);
  assert.deepEqual(active.map((x) => x.id), ['groq/openai/gpt-oss-120b']);

  // After cooldown expiry, Cloudflare becomes eligible again
  now += 200000;
  assert.equal(h.selectRanked(cands).length, 3);

  // HTTP 429 respects Retry-After
  h.recordFailure('groq/openai/gpt-oss-120b', 'HTTP_429', 90);
  assert.equal(h.isEligible('groq/openai/gpt-oss-120b'), false);
  now += 91000;
  assert.equal(h.isEligible('groq/openai/gpt-oss-120b'), true);
});

test('persistent checkpoints verify SHA-256 hashes and reject tampering or corruption', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cp-test-'));
  try {
    saveCheckpoint(
      dir,
      'prj-m3-test',
      {
        projectId: 'prj-m3-test',
        executionMode: 'gateway',
        completedFiles: { 'index.html': { hash: 'ignored' } },
        pendingFiles: ['style.css', 'app.js', 'test/app.test.cjs']
      },
      { 'index.html': '<h1>BudgetFlow</h1>' }
    );
    const loaded = loadCheckpoint(dir, 'prj-m3-test');
    assert.equal(loaded.ok, true);
    assert.equal(loaded.files['index.html'], '<h1>BudgetFlow</h1>');

    // Tamper with saved file -> rejected!
    fs.writeFileSync(path.join(dir, '.mode3-checkpoints', 'prj-m3-test', 'files', 'index.html'), '<h1>TAMPERED</h1>');
    assert.equal(loadCheckpoint(dir, 'prj-m3-test').code, 'CHECKPOINT_HASH_MISMATCH');

    // Corrupt checkpoint.json -> rejected!
    fs.writeFileSync(path.join(dir, '.mode3-checkpoints', 'prj-m3-test', 'checkpoint.json'), '{bad json');
    assert.equal(loadCheckpoint(dir, 'prj-m3-test').code, 'CHECKPOINT_CORRUPTED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('identifyAffectedFiles targets only relevant files', () => {
  const targets = ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'];
  assert.deepEqual(identifyAffectedFiles('Overflow layout bug in responsive CSS', targets, 'web'), ['style.css']);
  assert.deepEqual(identifyAffectedFiles('app.js: calculateBudget returned NaN', targets, 'web'), ['app.js']);
  assert.deepEqual(identifyAffectedFiles('Missing <link> in index.html', targets, 'web'), ['index.html']);
});

test('dashboard GatewayExecutionService maps taskCategory separately from actualModel (fixes code_debugging bug)', async () => {
  const code = fs.readFileSync('C:/Users/balam/Downloads/devbridge ai/extension/js/services/gateway-execution-service.js', 'utf8');
  const store = {};
  const sandbox = {
    console, setTimeout, clearTimeout, Date, JSON, Promise, Object, Array, String, Number, Boolean, Error, URL, Set, Math,
    chrome: { storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } }, runtime: { lastError: null } },
    localStorage: { getItem: (k) => (store[k] ? JSON.stringify(store[k]) : null), setItem: (k, v) => { store[k] = JSON.parse(v); } },
    fetch: () => { throw new Error('CSP'); },
    DevBridge: {}
  };
  sandbox.globalThis = sandbox; sandbox.window = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(code, sandbox);
  const svc = sandbox.DevBridge.GatewayExecutionService;
  let onMsg = null;
  svc.setNativeTransportForTests(() => ({
    onMessage: { addListener: (fn) => { onMsg = fn; } },
    onDisconnect: { addListener: () => {} },
    postMessage: (msg) => {
      if (msg.action === 'gateway_check') setTimeout(() => onMsg({ type: 'gateway_ready', nonce: 'n-1' }), 5);
      if (msg.action === 'gateway_start') {
        setTimeout(() => onMsg({ type: 'progress', message: 'Gateway 3/10 • code_debugging • groq/openai/gpt-oss-120b • app.js' }), 10);
        setTimeout(() => onMsg({ type: 'progress', message: 'File completed • index.html • groq/openai/gpt-oss-120b • 12.3s' }), 15);
      }
    },
    disconnect: () => {}
  }));
  await svc.startProject({ name: 'Budget', kind: 'web', description: 'Personal budget tracker test.', approved: true });
  await new Promise((r) => setTimeout(r, 60));
  const p = (await svc.listProjects())[0];
  assert.equal(p.taskCategory, 'code_debugging');
  assert.equal(p.actualModel, 'groq/openai/gpt-oss-120b');
  assert.equal(p.actualProvider, 'groq');
  assert.equal(p.fileStatuses['index.html'].status, 'Completed');
  assert.equal(p.fileStatuses['app.js'].status, 'Generating');
  svc.resetForTests();
});

test('offline simulation: HTTP 504 -> cooldown -> file-by-file recovery after app.js TRUNCATED_RESPONSE preserves completed files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sim-'));
  try {
    const health = new ProviderHealthTracker();
    const candidates = [
      { id: 'cloudflare/@cf/openai/gpt-oss-120b', provider: 'cloudflare', score: 100 },
      { id: 'groq/openai/gpt-oss-120b', provider: 'groq', score: 95 },
      { id: 'gemini/gemini-3.5-flash', provider: 'gemini', score: 90 }
    ];
    const files = {};
    const completed = {};

    // Attempt 1: Cloudflare HTTP 504 -> penalized
    health.recordFailure('cloudflare/@cf/openai/gpt-oss-120b', 'PROVIDER_TIMEOUT');
    assert.equal(health.selectRanked(candidates)[0].provider, 'groq');

    // index.html succeeds on Groq -> checkpointed
    files['index.html'] = '<html><link rel="stylesheet" href="style.css"><script src="app.js"></script></html>';
    completed['index.html'] = { provider: 'groq', model: 'groq/openai/gpt-oss-120b' };
    saveCheckpoint(dir, 'sim-pbt', { projectId: 'sim-pbt', executionMode: 'gateway', completedFiles: completed }, files);

    // style.css succeeds on Gemini -> checkpointed
    files['style.css'] = 'body { font-family: system-ui; }';
    completed['style.css'] = { provider: 'gemini', model: 'gemini/gemini-3.5-flash' };
    saveCheckpoint(dir, 'sim-pbt', { projectId: 'sim-pbt', executionMode: 'gateway', completedFiles: completed }, files);

    // app.js TRUNCATED_RESPONSE -> checkpoint still preserves index.html & style.css!
    const trunc = parseSingleFileProposal('{"schemaVersion":1,"path":"app.js","content":"function a', 'app.js', 'length');
    assert.equal(trunc.code, 'TRUNCATED_RESPONSE');
    const recovered = loadCheckpoint(dir, 'sim-pbt');
    assert.equal(recovered.ok, true);
    assert.deepEqual(Object.keys(recovered.files), ['index.html', 'style.css']);

    // Retry app.js with higher token budget succeeds without regenerating index.html or style.css
    const retryTokens = allocateOutputTokens({ filePath: 'app.js', isRetry: true });
    assert.ok(retryTokens >= 6000);
    files['app.js'] = 'function add(a,b){return a+b;} if (typeof module!=="undefined") module.exports={add};';
    files['test/app.test.cjs'] = 'const test = require("node:test"); test("ok", () => {});';
    assert.equal(validateCrossFileConsistency(files, 'web').ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseNodeTestOutput, normalizeFailureFingerprint, and diagnoseFailure classify failures accurately', () => {
  const passStats = parseNodeTestOutput('tests 3\npass 3\nfail 0\nskipped 0');
  assert.equal(passStats.status, 'TESTS_PASSED');
  assert.equal(passStats.passed, 3);

  const failStats = parseNodeTestOutput('tests 3\npass 2\nfail 1\nskipped 0');
  assert.equal(failStats.status, 'TEST_ASSERTION_FAILED');
  assert.equal(failStats.passed, 2);
  assert.equal(failStats.failed, 1);

  assert.equal(parseNodeTestOutput('').status, 'TESTS_NOT_STARTED');
  assert.equal(parseNodeTestOutput('no tests here').status, 'NO_TESTS_FOUND');

  // Same error in two different temp dirs produces the SAME fingerprint
  const fp1 = normalizeFailureFingerprint('at C:\\Temp\\devbridge-sbx-111\\ws\\test\\app.test.cjs:55:10 12.3ms');
  const fp2 = normalizeFailureFingerprint('at C:\\Temp\\devbridge-sbx-222\\ws\\test\\app.test.cjs:55:10 99.8ms');
  assert.equal(fp1, fp2);

  // Exact Personal Budget Tracker -0 failure -> diagnosed as test assertion bug
  const dZero = diagnoseFailure('tests 3\npass 2\nfail 1\n+ 0\n- -0\nat test\\app.test.cjs:55:10', ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'], 'web');
  assert.equal(dZero.affectedComponent, 'test');
  assert.deepEqual(dZero.affectedFiles, ['test/app.test.cjs']);

  // Browser DOM error inside app.js -> diagnosed as app.js (NOT test file!)
  const dDom = diagnoseFailure('ReferenceError: document is not defined\nat require(../app.js)\nat test/app.test.cjs:3', ['index.html', 'style.css', 'app.js', 'test/app.test.cjs'], 'web');
  assert.equal(dDom.affectedComponent, 'application');
  assert.deepEqual(dDom.affectedFiles, ['app.js']);

  // Sandbox infrastructure error -> zero AI correction requests!
  const dInf = diagnoseFailure('AppContainer error: failed to launch', ['app.js', 'test/app.test.cjs'], 'web');
  assert.equal(dInf.affectedComponent, 'infrastructure');
  assert.equal(dInf.needsAiCorrection, false);
});

test('gateway-workflow.mjs never reports REVIEW_NOT_ACCEPTED when reviewDecision is null', () => {
  const src = fs.readFileSync('C:/Users/balam/Downloads/DevBridge-Custom-Codex/backend/gateway-workflow.mjs', 'utf8');
  assert.ok(src.includes("reviewDecision === null ? 'TESTING_FAILED' : 'REVIEW_NOT_ACCEPTED'"));
  assert.ok(src.includes('CORRECTION_LIMIT_REACHED'));
  assert.ok(src.includes('REPEATED_FAILURE'));
});
