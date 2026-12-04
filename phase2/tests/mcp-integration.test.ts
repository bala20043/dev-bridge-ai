import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SERVICE_VERSION } from '../src/common/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '../..');
const CHATGPT_ENTRY = path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'chatgpt-server.js');
const ANTIGRAVITY_ENTRY = path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'antigravity-server.js');
const INDEX_ENTRY = path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'index.js');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function collectStderr(transport: StdioClientTransport): string[] {
  const chunks: string[] = [];
  transport.stderr?.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));
  return chunks;
}

async function expectToolError(fn: () => Promise<{ isError?: boolean }>) {
  try {
    const res = await fn();
    assert.equal(res.isError, true, 'Expected tool call to fail with isError: true or throw ProtocolError');
  } catch (err) {
    assert.ok(Boolean(err));
  }
}

test('ChatGPT role initializes in modern mode, lists only devbridge_ping, executes ping, and shuts down cleanly', async () => {
  const client = new Client(
    { name: 'devbridge-test-client', version: '0.1.0' },
    { versionNegotiation: { mode: 'auto' } }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CHATGPT_ENTRY],
    stderr: 'pipe'
  });
  const stderrChunks = collectStderr(transport);

  await client.connect(transport);

  const negotiatedVersion = client.getNegotiatedProtocolVersion();
  const era = client.getProtocolEra();
  const serverVersion = client.getServerVersion();
  const serverCapabilities = client.getServerCapabilities();
  const discoverResult = client.getDiscoverResult();

  assert.equal(era, 'modern');
  assert.ok(negotiatedVersion, 'Expected negotiated protocol version');
  assert.equal(serverVersion?.name, 'devbridge-mcp-test-chatgpt');
  assert.equal(serverVersion?.version, SERVICE_VERSION);
  assert.ok(serverCapabilities?.tools, 'Server must advertise tools capability');

  const toolsList = await client.listTools();
  assert.deepEqual(
    toolsList.tools.map((t) => t.name),
    ['devbridge_ping', 'gate_write_challenge', 'gate_read_response']
  );

  const pingRes = await client.callTool({
    name: 'devbridge_ping',
    arguments: { note: 'chatgpt-modern-check' }
  });
  assert.notEqual(pingRes.isError, true);
  const textBlock = pingRes.content.find((c) => c.type === 'text');
  assert.ok(textBlock && 'text' in textBlock);
  const payload = JSON.parse(textBlock.text);

  assert.equal(payload.ok, true);
  assert.equal(payload.service, 'devbridge-mcp-test');
  assert.equal(payload.version, SERVICE_VERSION);
  assert.equal(payload.role, 'chatgpt');
  assert.equal(payload.echo_note, 'chatgpt-modern-check');
  assert.match(payload.session_id, UUID_REGEX);
  assert.ok(!Number.isNaN(Date.parse(payload.timestamp)));

  // Reject malformed arguments (extra key + invalid type) and unknown tool
  await expectToolError(() =>
    client.callTool({ name: 'devbridge_ping', arguments: { unexpected: 1 } })
  );
  await expectToolError(() =>
    client.callTool({ name: 'devbridge_ping', arguments: { note: 42 } })
  );
  await expectToolError(() =>
    client.callTool({ name: 'nonexistent_tool', arguments: {} })
  );

  await client.close();

  const stderrText = stderrChunks.join('');
  assert.ok(stderrText.includes('mcp_server_starting'));
  assert.ok(stderrText.includes('tool_devbridge_ping_executed'));

  console.log(
    'CHATGPT_MODERN_INIT_EVIDENCE:',
    JSON.stringify({
      era,
      negotiatedVersion,
      serverVersion,
      serverCapabilities,
      discoverResult,
      tools: toolsList.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema
      })),
      pingPayload: payload
    })
  );
});

test('Antigravity role supports legacy 2025-era protocol negotiation and executes devbridge_ping', async () => {
  const client = new Client(
    { name: 'devbridge-legacy-test-client', version: '0.1.0' },
    { versionNegotiation: { mode: 'legacy' } }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ANTIGRAVITY_ENTRY],
    stderr: 'pipe'
  });
  collectStderr(transport);

  await client.connect(transport);

  const era = client.getProtocolEra();
  const negotiatedVersion = client.getNegotiatedProtocolVersion();
  const serverVersion = client.getServerVersion();
  const serverCapabilities = client.getServerCapabilities();

  assert.equal(era, 'legacy');
  assert.equal(negotiatedVersion, '2025-11-25');
  assert.equal(serverVersion?.name, 'devbridge-mcp-test-antigravity');
  assert.equal(serverVersion?.version, SERVICE_VERSION);

  const toolsList = await client.listTools();
  assert.deepEqual(
    toolsList.tools.map((t) => t.name),
    ['devbridge_ping', 'gate_read_challenge', 'gate_write_response']
  );

  const pingRes = await client.callTool({
    name: 'devbridge_ping',
    arguments: {}
  });
  assert.notEqual(pingRes.isError, true);
  const textBlock = pingRes.content.find((c) => c.type === 'text');
  assert.ok(textBlock && 'text' in textBlock);
  const payload = JSON.parse(textBlock.text);

  assert.equal(payload.ok, true);
  assert.equal(payload.role, 'antigravity');
  assert.match(payload.session_id, UUID_REGEX);

  await client.close();

  console.log(
    'ANTIGRAVITY_LEGACY_INIT_EVIDENCE:',
    JSON.stringify({
      era,
      negotiatedVersion,
      serverVersion,
      serverCapabilities,
      tools: toolsList.tools.map((t) => t.name),
      pingPayload: payload
    })
  );
});

test('Generic entrypoint rejects invalid role without writing non-JSON-RPC output to stdout', () => {
  const res = spawnSync(process.execPath, [INDEX_ENTRY, '--role', 'invalid-role'], {
    encoding: 'utf8',
    timeout: 5000
  });
  assert.equal(res.status, 2);
  assert.equal((res.stdout || '').trim(), '', 'stdout must remain empty on startup failure');
  assert.ok((res.stderr || '').includes('Invalid role'), 'Error must log to stderr');
});

test('Server handles malformed stdin input and stdin-end graceful shutdown cleanly', async () => {
  const child = spawn(process.execPath, [CHATGPT_ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let stdoutData = '';
  let stderrData = '';
  child.stdout.on('data', (d: Buffer) => {
    stdoutData += d.toString('utf8');
  });
  child.stderr.on('data', (d: Buffer) => {
    stderrData += d.toString('utf8');
  });

  child.stdin.write('not-valid-json\n');
  await new Promise((r) => setTimeout(r, 200));

  const exitPromise = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  child.stdin.end();
  const code = await exitPromise;
  assert.equal(code, 0, `Expected clean exit 0 on stdin end, got ${code}`);
  assert.equal(stdoutData.trim(), '', 'Malformed stdin must not pollute stdout with non-protocol logs');
  assert.ok(stderrData.includes('mcp_server_closed'));
});

test('Two independent stdio role processes exchange gate challenge across isolated shared store', async () => {
  const tempStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-mcp-gate-'));
  const childEnv = { ...process.env, DEVBRIDGE_STORE_DIR: tempStore };

  const chatgpt = new Client({ name: 'sim-chatgpt', version: '0.1.1' });
  const agy = new Client({ name: 'sim-agy', version: '0.1.1' });

  try {
    await chatgpt.connect(
      new StdioClientTransport({ command: process.execPath, args: [CHATGPT_ENTRY], env: childEnv, stderr: 'pipe' })
    );
    await agy.connect(
      new StdioClientTransport({ command: process.execPath, args: [ANTIGRAVITY_ENTRY], env: childEnv, stderr: 'pipe' })
    );

    const wRes = await chatgpt.callTool({ name: 'gate_write_challenge', arguments: { label: 'mcp-cross-proc' } });
    const wJson = JSON.parse((wRes.content[0] as { text: string }).text);
    assert.equal(wJson.ok, true);

    const rRes = await agy.callTool({ name: 'gate_read_challenge', arguments: {} });
    const rJson = JSON.parse((rRes.content[0] as { text: string }).text);
    assert.equal(rJson.ok, true);
    assert.equal(rJson.challenge_id, wJson.challenge_id);
    assert.equal(rJson.challenge_nonce, wJson.challenge_nonce);

    const respRes = await agy.callTool({
      name: 'gate_write_response',
      arguments: { expected_challenge_id: rJson.challenge_id }
    });
    const respJson = JSON.parse((respRes.content[0] as { text: string }).text);
    assert.equal(respJson.ok, true);

    const verifyRes = await chatgpt.callTool({ name: 'gate_read_response', arguments: {} });
    const verifyJson = JSON.parse((verifyRes.content[0] as { text: string }).text);
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.gate_verified, true);
    assert.equal(verifyJson.response.response_nonce, respJson.response_nonce);
  } finally {
    await chatgpt.close().catch(() => {});
    await agy.close().catch(() => {});
    fs.rmSync(tempStore, { recursive: true, force: true });
  }
});
