import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PHASE2_ROOT, '..');
const SOURCE_PLUGIN_DIR = path.join(PHASE2_ROOT, 'plugins', 'chatgpt');
const MARKETPLACE_PATH = path.join(REPO_ROOT, '.agents', 'plugins', 'marketplace.json');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLUGIN_NAME_REGEX = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const MCP_CWD_REGEX = /^(?:\.\/|\$\{PLUGIN_ROOT\}(?:\/|$)|\$\{PLUGIN_DATA\}(?:\/|$))/;

function getDirStats(dir) {
  let bytes = 0;
  let files = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = getDirStats(full);
      bytes += sub.bytes;
      files += sub.files;
    } else {
      bytes += fs.statSync(full).size;
      files += 1;
    }
  }
  return { files, bytes };
}

function getProcessMemory(pid) {
  if (!pid) return null;
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object Id, WorkingSet64, PrivateMemorySize64 | ConvertTo-Json -Compress`
      ],
      { encoding: 'utf8' }
    ).trim();
    return out ? JSON.parse(out) : null;
  }
  try {
    const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssMatch = /^VmRSS:\s+(\d+)\s+kB/m.exec(statusText);
    return { Id: pid, WorkingSet64: rssMatch ? Number(rssMatch[1]) * 1024 : null };
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'ALIVE' } else { 'EXITED' }`
      ],
      { encoding: 'utf8' }
    ).trim();
    return out === 'ALIVE';
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function resolvePluginRootVars(value, pluginRoot) {
  return value.replaceAll('${PLUGIN_ROOT}', pluginRoot.replace(/\\/g, '/'));
}

async function expectToolError(fn) {
  let threw = false;
  let res = null;
  try {
    res = await fn();
  } catch (err) {
    threw = true;
    const msg = err instanceof Error ? err.message : String(err);
    assert.ok(msg.length > 0, 'Tool rejection must have a non-empty error');
    return;
  }
  if (!threw) {
    assert.equal(res && res.isError, true, 'Expected tool call to fail with isError: true or throw ProtocolError');
  }
}

function rmDirWithRetries(targetPath, maxAttempts = 12, delayMs = 80) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = err && typeof err === 'object' ? err.code : '';
      if (attempt === maxAttempts || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(String(code))) {
        throw err;
      }
      const until = Date.now() + delayMs;
      while (Date.now() < until) {
        // bounded synchronous backoff between Windows handle release checks
      }
    }
  }
}

function terminatePidIfAlive(pid) {
  if (!pid || !isPidAlive(pid)) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // process may already have exited
  }
}

// 1. Validate plugin.json against Agent Plugins 1.0.0 schema + OpenAI rules + package/server version match
const manifest = JSON.parse(fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'plugin.json'), 'utf8'));
const pluginPkg = JSON.parse(fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'package.json'), 'utf8'));
const phase2Pkg = JSON.parse(fs.readFileSync(path.join(PHASE2_ROOT, 'package.json'), 'utf8'));
const { SERVICE_VERSION } = await import('../dist/src/common/config.js');
assert.equal(manifest.version, SERVICE_VERSION, `plugin.json version (${manifest.version}) must match MCP SERVICE_VERSION (${SERVICE_VERSION})`);
assert.equal(pluginPkg.version, SERVICE_VERSION, `plugin package.json version (${pluginPkg.version}) must match MCP SERVICE_VERSION (${SERVICE_VERSION})`);
assert.equal(phase2Pkg.version, SERVICE_VERSION, `phase2/package.json version (${phase2Pkg.version}) must match MCP SERVICE_VERSION (${SERVICE_VERSION})`);
assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
assert.equal(manifest.name, 'devbridge-chatgpt-test');
assert.match(manifest.name, PLUGIN_NAME_REGEX);
assert.ok(manifest.name.length <= 64);

const allowedManifestKeys = new Set([
  '$schema',
  'name',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions'
]);
for (const key of Object.keys(manifest)) {
  assert.ok(allowedManifestKeys.has(key), `Unexpected root key in plugin.json: ${key}`);
}

const openaiExt = manifest.extensions?.['com.openai'];
assert.ok(openaiExt && typeof openaiExt === 'object', 'Missing extensions["com.openai"]');
assert.equal(openaiExt.interface?.displayName, 'DevBridge AI — ChatGPT Connection');
assert.ok((openaiExt.interface?.shortDescription || '').length <= 30);

for (const iconField of ['logo', 'composerIcon']) {
  const relPath = openaiExt.interface?.[iconField];
  assert.ok(typeof relPath === 'string' && relPath.startsWith('./'), `${iconField} must start with ./`);
  const resolvedIcon = path.resolve(SOURCE_PLUGIN_DIR, relPath);
  assert.ok(resolvedIcon.startsWith(SOURCE_PLUGIN_DIR), `${iconField} escapes plugin root`);
  assert.ok(fs.existsSync(resolvedIcon), `Missing ${iconField} file: ${resolvedIcon}`);
}

const svgContent = fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'assets', 'logo.svg'), 'utf8');
assert.match(svgContent, /viewBox="0 0 64 64"/);
assert.match(svgContent, /width="64"\s+height="64"/);

// 2. Validate mcp.json against Agent Plugins 1.0.0 MCP schema
const mcpConfig = JSON.parse(fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, 'mcp.json'), 'utf8'));
assert.equal(mcpConfig.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
for (const key of Object.keys(mcpConfig)) {
  assert.ok(['$schema', 'mcpServers'].includes(key), `Unexpected key in mcp.json: ${key}`);
}
const srv = mcpConfig.mcpServers?.devbridge;
assert.ok(srv, 'Missing mcpServers.devbridge');
assert.equal(srv.type, 'stdio');
assert.equal(srv.command, 'node');
assert.deepEqual(srv.args, ['${PLUGIN_ROOT}/server/launcher.mjs']);
assert.match(srv.cwd, MCP_CWD_REGEX);
for (const key of Object.keys(srv)) {
  assert.ok(['type', 'command', 'args', 'env', 'cwd'].includes(key), `Unexpected stdio key: ${key}`);
}

// 3. Validate repo marketplace entry
const marketplace = JSON.parse(fs.readFileSync(MARKETPLACE_PATH, 'utf8'));
assert.equal(marketplace.interface?.displayName, 'DevBridge AI');
assert.equal(marketplace.plugins?.length, 1);
const marketEntry = marketplace.plugins[0];
assert.equal(marketEntry.name, 'devbridge-chatgpt-test');
assert.equal(marketEntry.source?.source, 'local');
assert.equal(marketEntry.source?.path, './phase2/plugins/chatgpt');
assert.equal(path.resolve(REPO_ROOT, marketEntry.source.path), SOURCE_PLUGIN_DIR);

// 4. Security hygiene scan on non-bundle runtime/manifest files
for (const rel of ['plugin.json', 'mcp.json', 'package.json', 'server/launcher.mjs']) {
  const txt = fs.readFileSync(path.join(SOURCE_PLUGIN_DIR, rel), 'utf8');
  assert.doesNotMatch(txt, /balam|Downloads\\devbridge|OPENAI_API_KEY|Bearer\s+/i, `Unexpected personal path or secret in ${rel}`);
}

const packageStats = getDirStats(SOURCE_PLUGIN_DIR);

// 5. Copy isolated plugin to TEMP outside repo to verify zero development workspace dependency
const tempCacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-chatgpt-cache-'));
const tempPluginRoot = path.join(tempCacheRoot, 'devbridge-ai-local', 'devbridge-chatgpt-test', 'local');
const tempStoreRoot = path.join(tempCacheRoot, 'shared-store-isolated');
fs.cpSync(SOURCE_PLUGIN_DIR, tempPluginRoot, { recursive: true });

try {
  const resolvedArgs = srv.args.map((a) => resolvePluginRootVars(a, tempPluginRoot));
  const resolvedCwd = path.resolve(resolvePluginRootVars(srv.cwd, tempPluginRoot));
  assert.ok(fs.existsSync(path.resolve(resolvedArgs[0])), 'Resolved launcher.mjs must exist in isolated temp plugin copy');

  async function runProtocolTest(label, negotiationMode, note) {
    const client = new Client(
      { name: `chatgpt-standalone-${label}`, version: manifest.version },
      { versionNegotiation: { mode: negotiationMode } }
    );
    const transport = new StdioClientTransport({
      command: srv.command,
      args: resolvedArgs,
      cwd: resolvedCwd,
      env: { ...process.env, DEVBRIDGE_STORE_DIR: tempStoreRoot },
      stderr: 'pipe'
    });
    const stderrChunks = [];
    transport.stderr?.on('data', (d) => stderrChunks.push(d.toString('utf8')));
    let spawnedPid = null;
    try {
      const t0 = performance.now();
      await client.connect(transport);
      spawnedPid = transport.pid ?? null;
      const connectMs = +(performance.now() - t0).toFixed(2);

      const era = client.getProtocolEra();
      const negotiatedVersion = client.getNegotiatedProtocolVersion();
      const serverVersion = client.getServerVersion();
      const serverCapabilities = client.getServerCapabilities();

      const t1 = performance.now();
      const toolsList = await client.listTools();
      const listToolsMs = +(performance.now() - t1).toFixed(2);

      assert.deepEqual(
        toolsList.tools.map((t) => t.name).sort(),
        [
          'create_task',
          'devbridge_ping',
          'get_project',
          'get_queue_summary',
          'get_report',
          'get_review',
          'get_task',
          'recover_task',
          'submit_plan',
          'submit_review'
        ].sort()
      );

      const t2 = performance.now();
      const pingRes = await client.callTool({
        name: 'devbridge_ping',
        arguments: { note }
      });
      const callToolMs = +(performance.now() - t2).toFixed(2);

      assert.notEqual(pingRes.isError, true);
      const textBlock = pingRes.content.find((c) => c.type === 'text');
      assert.ok(textBlock && 'text' in textBlock);
      const payload = JSON.parse(textBlock.text);

      assert.equal(payload.ok, true);
      assert.equal(payload.service, 'devbridge-mcp-test');
      assert.equal(payload.version, manifest.version);
      assert.equal(payload.role, 'chatgpt');
      assert.equal(payload.echo_note, note);
      assert.match(payload.session_id, UUID_REGEX);
      assert.ok(!Number.isNaN(Date.parse(payload.timestamp)));

      const projRes = await client.callTool({
        name: 'get_project',
        arguments: {}
      });
      assert.notEqual(projRes.isError, true);
      const projPayload = JSON.parse(projRes.content.find((c) => c.type === 'text').text);
      assert.equal(projPayload.ok, true);
      assert.equal(projPayload.project.project_name, 'DevBridge Communication Test');

      // Negative / malformed inputs
      await expectToolError(() => client.callTool({ name: 'devbridge_ping', arguments: { badKey: true } }));
      await expectToolError(() => client.callTool({ name: 'devbridge_ping', arguments: { note: 999 } }));
      await expectToolError(() =>
        client.callTool({ name: 'devbridge_ping', arguments: { note: 'x'.repeat(201) } })
      );

      const pid = transport.pid ?? spawnedPid;
      const mem = pid ? getProcessMemory(pid) : null;

      await client.close();
      await new Promise((r) => setTimeout(r, 150));
      const lingering = pid ? isPidAlive(pid) : false;
      assert.equal(lingering, false, `${label} server PID ${pid} did not exit cleanly`);

      const stderrText = stderrChunks.join('');
      assert.ok(stderrText.includes('mcp_server_starting'));
      assert.ok(stderrText.includes('tool_devbridge_ping_executed'));
      assert.ok(stderrText.includes('mcp_server_closed'));

      return {
        era,
        negotiatedVersion,
        serverVersion,
        serverCapabilities,
        connectMs,
        listToolsMs,
        callToolMs,
        tools: toolsList.tools.map((t) => t.name),
        pingPayload: payload,
        memoryBytes: mem,
        cleanExit: !lingering
      };
    } finally {
      await client.close().catch(() => {});
      await transport.close?.().catch?.(() => {});
      terminatePidIfAlive(transport.pid ?? spawnedPid);
    }
  }

  const modernResult = await runProtocolTest('modern', 'auto', 'DEVBRIDGE_CHATGPT_STANDALONE_MODERN');
  assert.equal(modernResult.era, 'modern');

  const legacyResult = await runProtocolTest('legacy', 'legacy', 'DEVBRIDGE_CHATGPT_STANDALONE_LEGACY');
  assert.equal(legacyResult.era, 'legacy');
  assert.equal(legacyResult.negotiatedVersion, '2025-11-25');
  assert.notEqual(
    legacyResult.pingPayload.session_id,
    modernResult.pingPayload.session_id,
    'Separate invocations must use distinct session IDs'
  );

  // Malformed raw JSON-RPC stdin resilience & EOF clean exit
  const rawProc = spawn(srv.command, resolvedArgs, {
    cwd: resolvedCwd,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let rawStdout = '';
  let rawStderr = '';
  rawProc.stdout.on('data', (d) => {
    rawStdout += d.toString('utf8');
  });
  rawProc.stderr.on('data', (d) => {
    rawStderr += d.toString('utf8');
  });
  let exitCode = -1;
  try {
    rawProc.stdin.write('{not valid json}\n');
    rawProc.stdin.end();
    exitCode = await new Promise((resolve) => rawProc.once('close', resolve));
    assert.equal(exitCode, 0, `Expected clean exit after stdin EOF, got ${exitCode}`);
    assert.ok(rawStderr.includes('mcp_server_closed'));
  } finally {
    if (rawProc.pid) {
      terminatePidIfAlive(rawProc.pid);
    }
  }

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        sourcePluginDir: SOURCE_PLUGIN_DIR,
        isolatedTempPluginDir: tempPluginRoot,
        marketplacePath: MARKETPLACE_PATH,
        packageStats,
        modernResult,
        legacyResult,
        malformedStdinCheck: {
          exitCode,
          stdoutLength: rawStdout.trim().length,
          stderrClosedLogged: rawStderr.includes('mcp_server_closed')
        }
      },
      null,
      2
    )
  );
} finally {
  rmDirWithRetries(tempCacheRoot);
}

