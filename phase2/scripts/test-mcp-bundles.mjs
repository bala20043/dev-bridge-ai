import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { PHASE2_ROOT, bundlePluginServer } from './lib/bundle-plugin.mjs';

const BUNDLES = [
  {
    role: 'antigravity',
    distEntry: path.join('dist', 'src', 'mcp', 'antigravity-server.js'),
    bundleOut: path.join(PHASE2_ROOT, 'plugins', 'antigravity', 'server', 'devbridge-antigravity.mjs'),
    entry: path.join(PHASE2_ROOT, 'plugins', 'antigravity', 'server', 'launcher.mjs')
  },
  {
    role: 'chatgpt',
    distEntry: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
    bundleOut: path.join(PHASE2_ROOT, 'plugins', 'chatgpt', 'server', 'devbridge-chatgpt.mjs'),
    entry: path.join(PHASE2_ROOT, 'plugins', 'chatgpt', 'server', 'launcher.mjs')
  },
  {
    role: 'antigravity-dist',
    expectedRole: 'antigravity',
    entry: path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'antigravity-server.js')
  },
  {
    role: 'chatgpt-dist',
    expectedRole: 'chatgpt',
    entry: path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'chatgpt-server.js')
  }
];

// Clean-checkout safety: ensure standalone plugin MCP bundles are built before stdio verification
for (const item of BUNDLES) {
  if (item.distEntry && item.bundleOut) {
    await bundlePluginServer({
      label: item.role,
      entryRelativeJs: item.distEntry,
      bundleOutPath: item.bundleOut
    });
  }
}

async function verifyEntry(item, protocolVersion) {
  assert.equal(fs.existsSync(item.entry), true, `Missing MCP bundle entrypoint: ${item.entry}`);
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), `devbridge-mcp-bundle-${item.role}-`));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [item.entry],
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir },
    stderr: 'pipe'
  });
  const client = new Client(
    { name: `bundle-test-${protocolVersion}`, version: '0.2.2' },
    { capabilities: {} }
  );

  try {
    await client.connect(transport, { protocolVersion });
    const toolsRes = await client.listTools();
    const names = toolsRes.tools.map((t) => t.name);
    assert.ok(names.includes('devbridge_ping'), `${item.role} missing devbridge_ping`);
    const ping = await client.callTool({
      name: 'devbridge_ping',
      arguments: { note: `offline-${protocolVersion}` }
    });
    assert.equal(Boolean(ping.isError), false, `${item.role} devbridge_ping failed`);
    const text = ping.content?.map((c) => c.text ?? '').join('') || '{}';
    const parsed = JSON.parse(text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.role, item.expectedRole ?? item.role);
    return { role: item.role, protocolVersion, tools: names.length, version: parsed.version };
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
}

const results = [];
for (const item of BUNDLES) {
  results.push(await verifyEntry(item, '2026-07-28'));
  results.push(await verifyEntry(item, '2025-11-25'));
}

console.log(JSON.stringify({ mcpBundlesOfflineTest: 'PASS', verifiedCount: results.length, results }));
