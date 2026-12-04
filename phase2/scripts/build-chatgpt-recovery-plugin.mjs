import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { PHASE2_ROOT, bundlePluginServer, createPluginZipArchive } from './lib/bundle-plugin.mjs';

const PLUGIN_DIR = path.join(PHASE2_ROOT, 'plugins', 'chatgpt-recovery');
const LOGO_SRC = path.join(PHASE2_ROOT, 'plugins', 'chatgpt-comm', 'assets', 'logo.svg');
const LOGO_DST = path.join(PLUGIN_DIR, 'assets', 'logo.svg');
const DOWNLOADS_ZIP = path.join(os.homedir(), 'Downloads', 'devbridge-chatgpt-recovery-test-0.2.1.zip');

fs.mkdirSync(path.dirname(LOGO_DST), { recursive: true });
fs.copyFileSync(LOGO_SRC, LOGO_DST);

const serverDir = path.join(PLUGIN_DIR, 'server');
await bundlePluginServer({
  label: 'ChatGPT Recovery Unique',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(serverDir, 'devbridge-chatgpt.mjs'),
  cleanServerPaths: [
    path.join(PLUGIN_DIR, 'node_modules'),
    path.join(PLUGIN_DIR, 'package-lock.json'),
    path.join(serverDir, 'dist')
  ]
});

const { zipOutPath, zipBytes } = createPluginZipArchive(PLUGIN_DIR, DOWNLOADS_ZIP);

// Verify ZIP entries (forward slashes, zero backslashes) and extract into clean temp dir
const psList = `
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $z = [System.IO.Compression.ZipFile]::OpenRead('${zipOutPath}')
  try {
    $z.Entries | ForEach-Object { "$($_.FullName)|$($_.Length)" }
  } finally {
    $z.Dispose()
  }
`;
const rawEntries = execFileSync('powershell.exe', ['-NoProfile', '-Command', psList], {
  encoding: 'utf8'
})
  .trim()
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => {
    const [name, size] = line.split('|');
    return { name, size: Number(size) };
  });

for (const entry of rawEntries) {
  assert.equal(entry.name.includes('\\'), false, `Backslash in ZIP entry: ${entry.name}`);
}

const tempExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-recovery-zip-verify-'));
const tempPluginRoot = path.join(tempExtract, 'plugin');
const tempStore = path.join(tempExtract, 'store');

try {
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipOutPath}', '${tempPluginRoot}')`
    ],
    { stdio: 'inherit' }
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(tempPluginRoot, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'devbridge-chatgpt-recovery-test');
  assert.equal(manifest.version, '0.2.1');
  assert.equal(manifest.extensions?.['com.openai']?.interface?.displayName, 'DevBridge AI Recovery');

  const expectedTools = [
    'create_task',
    'devbridge_ping',
    'get_project',
    'get_report',
    'get_review',
    'get_task',
    'recover_task',
    'submit_plan',
    'submit_review'
  ].sort();

  const results = {};
  for (const mode of ['auto', 'legacy']) {
    const client = new Client(
      { name: `recovery-zip-check-${mode}`, version: '0.2.1' },
      { versionNegotiation: { mode } }
    );
    const transport = new StdioClientTransport({
      command: 'node',
      args: [path.join(tempPluginRoot, 'server', 'launcher.mjs')],
      cwd: tempPluginRoot,
      env: { ...process.env, DEVBRIDGE_STORE_DIR: tempStore },
      stderr: 'pipe'
    });
    await client.connect(transport);
    const listed = await client.listTools();
    const toolNames = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, expectedTools);
    assert.ok(toolNames.includes('get_review'));
    assert.ok(toolNames.includes('recover_task'));

    const pingRes = await client.callTool({
      name: 'devbridge_ping',
      arguments: { note: `RECOVERY_ZIP_${mode.toUpperCase()}_021` }
    });
    assert.notEqual(pingRes.isError, true);
    const payload = JSON.parse(pingRes.content.find((c) => c.type === 'text').text);
    assert.equal(payload.version, '0.2.1');
    assert.equal(payload.role, 'chatgpt');

    results[mode] = {
      era: client.getProtocolEra(),
      negotiatedVersion: client.getNegotiatedProtocolVersion(),
      serverVersion: client.getServerVersion(),
      tools: toolNames,
      ping: payload
    };
    await client.close();
  }

  console.log(
    JSON.stringify(
      {
        status: 'PASS',
        zipPath: zipOutPath,
        zipBytes,
        zipEntries: rawEntries,
        manifest: {
          name: manifest.name,
          version: manifest.version,
          displayName: manifest.extensions['com.openai'].interface.displayName
        },
        protocolChecks: results
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tempExtract, { recursive: true, force: true });
}

