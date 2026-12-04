import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { PHASE2_ROOT, bundlePluginServer, createPluginZipArchive } from './lib/bundle-plugin.mjs';

const AGY_PLUGIN_DIR = path.join(PHASE2_ROOT, 'plugins', 'antigravity');
const GPT_PLUGIN_DIR = path.join(PHASE2_ROOT, 'plugins', 'chatgpt-recovery');

const AGY_ZIP = path.join(PHASE2_ROOT, 'packages', 'devbridge-antigravity-test-0.2.2.zip');
const GPT_PKG_ZIP = path.join(PHASE2_ROOT, 'packages', 'devbridge-chatgpt-recovery-test-0.2.2.zip');
const GPT_DOWNLOADS_ZIP = path.join(
  os.homedir(),
  'Downloads',
  'devbridge-chatgpt-recovery-test-0.2.2.zip'
);

await bundlePluginServer({
  label: 'Antigravity v0.2.2',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'antigravity-server.js'),
  bundleOutPath: path.join(AGY_PLUGIN_DIR, 'server', 'devbridge-antigravity.mjs'),
  cleanServerPaths: [
    path.join(AGY_PLUGIN_DIR, 'server', 'dist'),
    path.join(AGY_PLUGIN_DIR, 'server', 'node_modules'),
    path.join(AGY_PLUGIN_DIR, 'server', 'package-lock.json')
  ]
});

await bundlePluginServer({
  label: 'ChatGPT Recovery v0.2.2',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(GPT_PLUGIN_DIR, 'server', 'devbridge-chatgpt.mjs'),
  cleanServerPaths: [
    path.join(GPT_PLUGIN_DIR, 'node_modules'),
    path.join(GPT_PLUGIN_DIR, 'package-lock.json'),
    path.join(GPT_PLUGIN_DIR, 'server', 'dist')
  ]
});

const agyArchive = createPluginZipArchive(AGY_PLUGIN_DIR, AGY_ZIP);
const gptArchive = createPluginZipArchive(GPT_PLUGIN_DIR, GPT_PKG_ZIP);
fs.copyFileSync(gptArchive.zipOutPath, GPT_DOWNLOADS_ZIP);

function assertForwardSlashZip(zipPath) {
  const psList = `
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $z = [System.IO.Compression.ZipFile]::OpenRead('${zipPath}')
    try {
      $z.Entries | ForEach-Object { $_.FullName }
    } finally {
      $z.Dispose()
    }
  `;
  const entries = execFileSync('powershell.exe', ['-NoProfile', '-Command', psList], {
    encoding: 'utf8'
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  for (const name of entries) {
    assert.equal(name.includes('\\'), false, `Backslash in ZIP entry: ${name}`);
  }
  return entries.length;
}

const agyEntryCount = assertForwardSlashZip(agyArchive.zipOutPath);
const gptEntryCount = assertForwardSlashZip(GPT_DOWNLOADS_ZIP);

async function verifyZipMcp({
  zipPath,
  role,
  entryRelPath,
  expectedTools
}) {
  const tempExtract = fs.mkdtempSync(path.join(os.tmpdir(), `devbridge-v022-${role}-`));
  const tempPluginRoot = path.join(tempExtract, 'plugin');
  const tempStore = path.join(tempExtract, 'store');

  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath}', '${tempPluginRoot}')`
      ],
      { stdio: 'inherit' }
    );

    const manifest = JSON.parse(fs.readFileSync(path.join(tempPluginRoot, 'plugin.json'), 'utf8'));
    assert.equal(manifest.version, '0.2.2');

    const modes = {};
    for (const mode of ['auto', 'legacy']) {
      const client = new Client(
        { name: `v022-zip-verify-${role}-${mode}`, version: '0.2.2' },
        { versionNegotiation: { mode } }
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [path.join(tempPluginRoot, entryRelPath)],
        cwd: tempPluginRoot,
        env: { ...process.env, DEVBRIDGE_STORE_DIR: tempStore },
        stderr: 'pipe'
      });
      await client.connect(transport);

      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, expectedTools);

      const pingRes = await client.callTool({
        name: 'devbridge_ping',
        arguments: { note: `V022_${role.toUpperCase()}_${mode.toUpperCase()}` }
      });
      assert.notEqual(pingRes.isError, true);
      const pingPayload = JSON.parse(pingRes.content.find((c) => c.type === 'text').text);
      assert.equal(pingPayload.version, '0.2.2');
      assert.equal(pingPayload.role, role);

      const queueRes = await client.callTool({
        name: 'get_queue_summary',
        arguments: {}
      });
      assert.notEqual(queueRes.isError, true);
      const queuePayload = JSON.parse(queueRes.content.find((c) => c.type === 'text').text);
      assert.equal(queuePayload.ok, true);

      modes[mode] = {
        era: client.getProtocolEra(),
        negotiatedVersion: client.getNegotiatedProtocolVersion(),
        toolCount: toolNames.length
      };
      await client.close();
    }

    return { manifest_name: manifest.name, manifest_version: manifest.version, modes };
  } finally {
    fs.rmSync(tempExtract, { recursive: true, force: true });
  }
}

const agyVerify = await verifyZipMcp({
  zipPath: agyArchive.zipOutPath,
  role: 'antigravity',
  entryRelPath: path.join('server', 'devbridge-antigravity.mjs'),
  expectedTools: [
    'claim_task',
    'devbridge_ping',
    'get_project',
    'get_queue_summary',
    'get_review',
    'get_task',
    'renew_lease',
    'submit_report',
    'update_status'
  ].sort()
});

const gptVerify = await verifyZipMcp({
  zipPath: GPT_DOWNLOADS_ZIP,
  role: 'chatgpt',
  entryRelPath: path.join('server', 'launcher.mjs'),
  expectedTools: [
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
});

console.log(
  'V022_PACKAGE_VERIFICATION:',
  JSON.stringify({
    antigravity: {
      zip: agyArchive.zipOutPath,
      bytes: agyArchive.zipBytes,
      entries: agyEntryCount,
      ...agyVerify
    },
    chatgpt_recovery: {
      zip_packages: gptArchive.zipOutPath,
      zip_downloads: GPT_DOWNLOADS_ZIP,
      bytes: gptArchive.zipBytes,
      entries: gptEntryCount,
      ...gptVerify
    }
  })
);

