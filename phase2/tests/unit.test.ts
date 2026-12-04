import test from 'node:test';
import assert from 'node:assert/strict';
import { parseServerCliArgs, SERVICE_NAME, SERVICE_VERSION } from '../src/common/config.js';
import { createStderrLogger } from '../src/common/logger.js';
import { buildPingPayload, pingInputSchema, pingOutputSchema } from '../src/mcp/ping-tool.js';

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

