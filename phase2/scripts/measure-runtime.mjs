import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '..');

function getDirBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += getDirBytes(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

function getProcessMemoryBytes(pid) {
  const out = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Get-Process -Id ${pid} | Select-Object WorkingSet64, PrivateMemorySize64 | ConvertTo-Json`
    ],
    { encoding: 'utf8' }
  );
  return JSON.parse(out);
}

async function measureRole(role, entryRelPath) {
  const entry = path.join(PHASE2_ROOT, entryRelPath);
  const client = new Client(
    { name: 'devbridge-bench', version: '0.1.0' },
    { versionNegotiation: { mode: 'auto' } }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    stderr: 'pipe'
  });

  const t0 = performance.now();
  await client.connect(transport);
  const tConnect = performance.now() - t0;

  const t1 = performance.now();
  await client.listTools();
  const ping = await client.callTool({ name: 'devbridge_ping', arguments: {} });
  const tTool = performance.now() - t1;

  const pid = transport.pid;
  const mem = pid ? getProcessMemoryBytes(pid) : null;
  const era = client.getProtocolEra();
  const negotiatedVersion = client.getNegotiatedProtocolVersion();

  await client.close();
  return {
    role,
    era,
    negotiatedVersion,
    connectMs: Number(tConnect.toFixed(2)),
    listAndPingMs: Number(tTool.toFixed(2)),
    serverWorkingSetMB: mem ? Number((mem.WorkingSet64 / (1024 * 1024)).toFixed(2)) : null,
    serverPrivateMB: mem ? Number((mem.PrivateMemorySize64 / (1024 * 1024)).toFixed(2)) : null,
    pingOk: ping.content?.[0]?.type === 'text'
  };
}

const nodeModulesBytes = getDirBytes(path.join(PHASE2_ROOT, 'node_modules'));
const distBytes = getDirBytes(path.join(PHASE2_ROOT, 'dist'));

const chatgptBench = await measureRole('chatgpt', 'dist/src/mcp/chatgpt-server.js');
const antigravityBench = await measureRole('antigravity', 'dist/src/mcp/antigravity-server.js');

console.log(JSON.stringify({
  dependencyNodeModulesBytes: nodeModulesBytes,
  dependencyNodeModulesMB: Number((nodeModulesBytes / (1024 * 1024)).toFixed(2)),
  compiledDistBytes: distBytes,
  compiledDistKB: Number((distBytes / 1024).toFixed(2)),
  measurements: [chatgptBench, antigravityBench]
}, null, 2));
