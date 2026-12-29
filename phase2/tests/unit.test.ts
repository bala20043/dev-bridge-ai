import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseServerCliArgs, SERVICE_NAME, SERVICE_VERSION } from '../src/common/config.js';
import { createStderrLogger } from '../src/common/logger.js';
import {
  gateReadChallenge,
  gateReadResponse,
  gateWriteChallenge,
  gateWriteResponse
} from '../src/diagnostics/gate-service.js';
import { buildPingPayload, pingInputSchema, pingOutputSchema } from '../src/mcp/ping-tool.js';
import { resolveSafeStorePath, sanitizeDiagnosticMessage } from '../src/storage/shared-store-path.js';

test('parseServerCliArgs validates roles and rejects invalid arguments or roles', () => {
  assert.deepEqual(parseServerCliArgs(['--role', 'chatgpt'], {}), { role: 'chatgpt' });
  assert.deepEqual(parseServerCliArgs(['--role=ANTIGRAVITY'], {}), { role: 'antigravity' });
  assert.deepEqual(parseServerCliArgs([], { DEVBRIDGE_ROLE: 'chatgpt' }), { role: 'chatgpt' });

  assert.throws(() => parseServerCliArgs([], {}), /Missing role configuration/);
  assert.throws(() => parseServerCliArgs(['--role'], {}), /Missing value/);
  assert.throws(() => parseServerCliArgs(['--role', 'admin'], {}), /Invalid role/);
  assert.throws(() => parseServerCliArgs(['--unknown'], {}), /Unexpected CLI argument/);
});

test('pingInputSchema rejects unknown keys, oversized notes, and malformed types', () => {
  assert.deepEqual(pingInputSchema.parse({}), {});
  assert.deepEqual(pingInputSchema.parse({ note: '  hello  ' }), { note: 'hello' });

  assert.throws(() => pingInputSchema.parse({ extraField: true }));
  assert.throws(() => pingInputSchema.parse({ note: 123 }));
  assert.throws(() => pingInputSchema.parse({ note: 'a'.repeat(201) }));
});

test('buildPingPayload returns schema-valid runtime data for both roles', () => {
  for (const role of ['chatgpt', 'antigravity'] as const) {
    const payload = buildPingPayload(role, '11111111-1111-4111-8111-111111111111', {
      note: 'step-2.2'
    });
    const parsed = pingOutputSchema.parse(payload);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.service, SERVICE_NAME);
    assert.equal(parsed.version, SERVICE_VERSION);
    assert.equal(parsed.role, role);
    assert.equal(parsed.echo_note, 'step-2.2');
    assert.ok(!Number.isNaN(Date.parse(parsed.timestamp)));
  }
});

test('createStderrLogger writes sanitized JSON lines to stderr writer only', () => {
  const lines: string[] = [];
  const logger = createStderrLogger('unit-test', (line) => lines.push(line));
  logger.info('check', { apiKey: 'should-redact', safe: 'ok' });

  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.level, 'info');
  assert.equal(parsed.component, 'unit-test');
  assert.equal(parsed.data.apiKey, '[REDACTED]');
  assert.equal(parsed.data.safe, 'ok');
});

test('shared-store path helper rejects traversal and redacts home paths', () => {
  const root = path.join(os.tmpdir(), 'devbridge-unit-root');
  const safe = resolveSafeStorePath(root, 'gate', 'gate-challenge.json');
  assert.ok(safe.startsWith(path.resolve(root)));
  assert.throws(() => resolveSafeStorePath(root, '..', 'outside.json'));
  assert.throws(() => resolveSafeStorePath(root, 'bad/seg'));

  const redacted = sanitizeDiagnosticMessage(`EACCES opening ${os.homedir()}\\secret.txt`);
  assert.doesNotMatch(redacted, new RegExp(os.homedir().replace(/\\/g, '\\\\')));
});

test('compatibility gate service enforces roles, detects corruption, and verifies roundtrip', () => {
  const tempStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-gate-unit-'));
  const env = { DEVBRIDGE_STORE_DIR: tempStore };
  try {
    assert.throws(() => gateWriteChallenge('antigravity', {}, env), /Unauthorized role/);
    assert.throws(() => gateReadChallenge('chatgpt', env), /Unauthorized role/);
    assert.throws(() => gateWriteResponse('chatgpt', {}, env), /Unauthorized role/);
    assert.throws(() => gateReadResponse('antigravity', env), /Unauthorized role/);

    const missing = gateReadChallenge('antigravity', env);
    assert.equal(missing.ok, false);
    assert.equal(missing.error_code, 'NO_ACTIVE_CHALLENGE');

    const written = gateWriteChallenge('chatgpt', { label: 'unit-gate' }, env);
    assert.equal(written.ok, true);
    if (!written.ok) assert.fail('Expected gateWriteChallenge to succeed');
    assert.equal(written.role, 'chatgpt');
    assert.ok(typeof written.challenge_id === 'string');

    const retrieved = gateReadChallenge('antigravity', env);
    assert.equal(retrieved.ok, true);
    if (!retrieved.ok) assert.fail('Expected gateReadChallenge to succeed');
    assert.equal(retrieved.challenge_id, written.challenge_id);
    assert.equal(retrieved.challenge_nonce, written.challenge_nonce);

    const mismatch = gateWriteResponse(
      'antigravity',
      { expected_challenge_id: '00000000-0000-4000-8000-000000000000' },
      env
    );
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error_code, 'CHALLENGE_ID_MISMATCH');

    const responded = gateWriteResponse(
      'antigravity',
      { expected_challenge_id: written.challenge_id },
      env
    );
    assert.equal(responded.ok, true);

    const verified = gateReadResponse('chatgpt', env);
    assert.equal(verified.ok, true);
    if (!verified.ok) assert.fail('Expected gateReadResponse to succeed');
    assert.equal(verified.gate_verified, true);
    assert.equal(verified.response?.ack_challenge_id, written.challenge_id);

    // Corrupted JSON detection
    const gateFile = path.join(tempStore, 'gate', 'gate-challenge.json');
    fs.writeFileSync(gateFile, '{corrupt', 'utf8');
    const corruptRead = gateReadChallenge('antigravity', env);
    assert.equal(corruptRead.ok, false);
    assert.equal(corruptRead.error_code, 'CORRUPTED_STATE');
  } finally {
    fs.rmSync(tempStore, { recursive: true, force: true });
  }
});

