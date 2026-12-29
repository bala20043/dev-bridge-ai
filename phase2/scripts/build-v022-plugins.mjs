import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { PHASE2_ROOT, buildTypeScriptOnce, bundlePluginServer, createPluginZipArchive } from './lib/bundle-plugin.mjs';

const AGY_PLUGIN_DIR = path.join(PHASE2_ROOT, 'plugins', 'antigravity');
const GPT_BASE_DIR = path.join(PHASE2_ROOT, 'plugins', 'chatgpt');
const GPT_COMM_DIR = path.join(PHASE2_ROOT, 'plugins', 'chatgpt-comm');
const GPT_AUTO_DIR = path.join(PHASE2_ROOT, 'plugins', 'chatgpt-automation');
const GPT_PLUGIN_DIR = path.join(PHASE2_ROOT, 'plugins', 'chatgpt-recovery');

const AGY_ZIP = path.join(PHASE2_ROOT, 'packages', 'devbridge-antigravity-test-0.2.2.zip');
const GPT_BASE_ZIP = path.join(PHASE2_ROOT, 'packages', 'devbridge-chatgpt-test-0.2.2.zip');
const GPT_COMM_ZIP = path.join(PHASE2_ROOT, 'packages', 'devbridge-chatgpt-comm-test-0.2.2.zip');
const GPT_AUTO_ZIP = path.join(PHASE2_ROOT, 'packages', 'devbridge-chatgpt-automation-test-0.2.2.zip');
const GPT_PKG_ZIP = path.join(PHASE2_ROOT, 'packages', 'devbridge-chatgpt-recovery-test-0.2.2.zip');
const COPY_TO_DOWNLOADS = process.argv.includes('--copy-downloads');
const GPT_DOWNLOADS_ZIP = path.join(
  os.homedir(),
  'Downloads',
  'devbridge-chatgpt-recovery-test-0.2.2.zip'
);

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// Compile TypeScript once for all plugin bundles
buildTypeScriptOnce();

await bundlePluginServer({
  label: 'Antigravity v0.2.2',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'antigravity-server.js'),
  bundleOutPath: path.join(AGY_PLUGIN_DIR, 'server', 'devbridge-antigravity.mjs'),
  cleanServerPaths: [
    path.join(AGY_PLUGIN_DIR, 'server', 'dist'),
    path.join(AGY_PLUGIN_DIR, 'server', 'node_modules'),
    path.join(AGY_PLUGIN_DIR, 'server', 'package-lock.json')
  ],
  skipBuild: true
});

await bundlePluginServer({
  label: 'ChatGPT Base v0.2.2',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(GPT_BASE_DIR, 'server', 'devbridge-chatgpt.mjs'),
  skipBuild: true
});

await bundlePluginServer({
  label: 'ChatGPT Comm v0.2.2',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(GPT_COMM_DIR, 'server', 'devbridge-chatgpt.mjs'),
  skipBuild: true
});

await bundlePluginServer({
  label: 'ChatGPT Automation v0.2.2',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(GPT_AUTO_DIR, 'server', 'devbridge-chatgpt.mjs'),
  skipBuild: true
});

await bundlePluginServer({
  label: 'ChatGPT Recovery v0.2.2',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(GPT_PLUGIN_DIR, 'server', 'devbridge-chatgpt.mjs'),
  cleanServerPaths: [
    path.join(GPT_PLUGIN_DIR, 'node_modules'),
    path.join(GPT_PLUGIN_DIR, 'package-lock.json'),
    path.join(GPT_PLUGIN_DIR, 'server', 'dist')
  ],
  skipBuild: true
});

const agyArchive = createPluginZipArchive(AGY_PLUGIN_DIR, AGY_ZIP);
const gptBaseArchive = createPluginZipArchive(GPT_BASE_DIR, GPT_BASE_ZIP);
const gptCommArchive = createPluginZipArchive(GPT_COMM_DIR, GPT_COMM_ZIP);
const gptAutoArchive = createPluginZipArchive(GPT_AUTO_DIR, GPT_AUTO_ZIP);
const gptArchive = createPluginZipArchive(GPT_PLUGIN_DIR, GPT_PKG_ZIP);
if (COPY_TO_DOWNLOADS) {
  fs.copyFileSync(gptArchive.zipOutPath, GPT_DOWNLOADS_ZIP);
}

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
const gptBaseEntryCount = assertForwardSlashZip(gptBaseArchive.zipOutPath);
const gptCommEntryCount = assertForwardSlashZip(gptCommArchive.zipOutPath);
const gptAutoEntryCount = assertForwardSlashZip(gptAutoArchive.zipOutPath);
const gptEntryCount = assertForwardSlashZip(gptArchive.zipOutPath);

async function verifyZipMcp({
  zipPath,
  role,
  entryRelPath,
  expectedBundlePath,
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
    let bundleSha256 = null;
    if (expectedBundlePath) {
      const extractedBundle = path.join(tempPluginRoot, 'server', path.basename(expectedBundlePath));
      assert.ok(fs.existsSync(extractedBundle), `Extracted bundle missing: ${extractedBundle}`);
      const expectedSha = sha256File(expectedBundlePath);
      const actualSha = sha256File(extractedBundle);
      assert.equal(actualSha, expectedSha, `Extracted bundle SHA-256 mismatch for ${zipPath}`);
      bundleSha256 = actualSha;
    }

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

    return { manifest_name: manifest.name, manifest_version: manifest.version, bundleSha256, modes };
  } finally {
    fs.rmSync(tempExtract, { recursive: true, force: true });
  }
}

const GPT_EXPECTED_TOOLS = [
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
].sort();

const agyVerify = await verifyZipMcp({
  zipPath: agyArchive.zipOutPath,
  role: 'antigravity',
  entryRelPath: path.join('server', 'devbridge-antigravity.mjs'),
  expectedBundlePath: path.join(AGY_PLUGIN_DIR, 'server', 'devbridge-antigravity.mjs'),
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

const gptBaseVerify = await verifyZipMcp({
  zipPath: gptBaseArchive.zipOutPath,
  role: 'chatgpt',
  entryRelPath: path.join('server', 'devbridge-chatgpt.mjs'),
  expectedBundlePath: path.join(GPT_BASE_DIR, 'server', 'devbridge-chatgpt.mjs'),
  expectedTools: GPT_EXPECTED_TOOLS
});

const gptCommVerify = await verifyZipMcp({
  zipPath: gptCommArchive.zipOutPath,
  role: 'chatgpt',
  entryRelPath: path.join('server', 'devbridge-chatgpt.mjs'),
  expectedBundlePath: path.join(GPT_COMM_DIR, 'server', 'devbridge-chatgpt.mjs'),
  expectedTools: GPT_EXPECTED_TOOLS
});

const gptAutoVerify = await verifyZipMcp({
  zipPath: gptAutoArchive.zipOutPath,
  role: 'chatgpt',
  entryRelPath: path.join('server', 'devbridge-chatgpt.mjs'),
  expectedBundlePath: path.join(GPT_AUTO_DIR, 'server', 'devbridge-chatgpt.mjs'),
  expectedTools: GPT_EXPECTED_TOOLS
});

const gptVerify = await verifyZipMcp({
  zipPath: gptArchive.zipOutPath,
  role: 'chatgpt',
  entryRelPath: path.join('server', 'launcher.mjs'),
  expectedBundlePath: path.join(GPT_PLUGIN_DIR, 'server', 'devbridge-chatgpt.mjs'),
  expectedTools: GPT_EXPECTED_TOOLS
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
    chatgpt_base: {
      zip: gptBaseArchive.zipOutPath,
      bytes: gptBaseArchive.zipBytes,
      entries: gptBaseEntryCount,
      ...gptBaseVerify
    },
    chatgpt_comm: {
      zip: gptCommArchive.zipOutPath,
      bytes: gptCommArchive.zipBytes,
      entries: gptCommEntryCount,
      ...gptCommVerify
    },
    chatgpt_automation: {
      zip: gptAutoArchive.zipOutPath,
      bytes: gptAutoArchive.zipBytes,
      entries: gptAutoEntryCount,
      ...gptAutoVerify
    },
    chatgpt_recovery: {
      zip_packages: gptArchive.zipOutPath,
      zip_downloads: COPY_TO_DOWNLOADS ? GPT_DOWNLOADS_ZIP : null,
      bytes: gptArchive.zipBytes,
      entries: gptEntryCount,
      ...gptVerify
    }
  })
);

