import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PHASE2_DIR = path.join(REPO_ROOT, 'phase2');
const EXT_DIR = path.join(REPO_ROOT, 'extension');
const INSTALLER_DIR = path.join(REPO_ROOT, 'installer');
const DIST_DIR = path.join(INSTALLER_DIR, 'dist');
const PAYLOAD_DIR = path.join(DIST_DIR, 'payload');
const PAYLOAD_ZIP = path.join(DIST_DIR, 'DevBridgePayload.zip');
const CSC_PATH = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';

const require = createRequire(path.join(PHASE2_DIR, 'package.json'));
const esbuild = require('esbuild');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function main() {
  if (!fs.existsSync(CSC_PATH)) {
    throw new Error(`Windows .NET C# compiler not found at ${CSC_PATH}`);
  }

  console.log('1) Cleaning installer/dist and phase2/dist...');
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.rmSync(path.join(PHASE2_DIR, 'dist'), { recursive: true, force: true });
  fs.mkdirSync(path.join(PAYLOAD_DIR, 'backend'), { recursive: true });
  fs.mkdirSync(path.join(PAYLOAD_DIR, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(PAYLOAD_DIR, 'manifests'), { recursive: true });

  console.log('2) Clean TypeScript build (phase2)...');
  const tscBin = path.join(PHASE2_DIR, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tscBin], {
    cwd: PHASE2_DIR,
    stdio: 'inherit'
  });

  console.log('3) Bundling unified backend (native-host.mjs, chatgpt-server.mjs, antigravity-server.mjs)...');
  const commonEsbuild = {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'warning',
    banner: {
      js: 'import { createRequire as __dbCreateRequire } from "node:module"; const require = __dbCreateRequire(import.meta.url);'
    }
  };
  await esbuild.build({
    ...commonEsbuild,
    entryPoints: [path.join(PHASE2_DIR, 'dist', 'src', 'transports', 'native-messaging', 'host.js')],
    outfile: path.join(PAYLOAD_DIR, 'backend', 'native-host.mjs')
  });
  await esbuild.build({
    ...commonEsbuild,
    entryPoints: [path.join(PHASE2_DIR, 'dist', 'src', 'mcp', 'chatgpt-server.js')],
    outfile: path.join(PAYLOAD_DIR, 'backend', 'chatgpt-server.mjs')
  });
  await esbuild.build({
    ...commonEsbuild,
    entryPoints: [path.join(PHASE2_DIR, 'dist', 'src', 'mcp', 'antigravity-server.js')],
    outfile: path.join(PAYLOAD_DIR, 'backend', 'antigravity-server.mjs')
  });
  await esbuild.build({
    ...commonEsbuild,
    entryPoints: [path.join(PHASE2_DIR, 'dist', 'src', 'worker', 'worker-cli.js')],
    outfile: path.join(PAYLOAD_DIR, 'backend', 'worker-cli.mjs')
  });

  console.log('4) Bundling Node.js runtime + extension + manifest template + /devbridge-run skill...');
  fs.copyFileSync(process.execPath, path.join(PAYLOAD_DIR, 'runtime', 'node.exe'));
  copyDir(EXT_DIR, path.join(PAYLOAD_DIR, 'extension'));
  fs.copyFileSync(
    path.join(INSTALLER_DIR, 'manifests', 'com.devbridge.ai.host.template.json'),
    path.join(PAYLOAD_DIR, 'manifests', 'com.devbridge.ai.host.template.json')
  );
  const runSkillSrc = path.join(REPO_ROOT, '.agents', 'skills', 'devbridge-run');
  if (!fs.existsSync(path.join(runSkillSrc, 'SKILL.md'))) throw new Error('Missing /devbridge-run skill');
  copyDir(runSkillSrc, path.join(PAYLOAD_DIR, 'skills', 'devbridge-run'));

  console.log('5) Compiling devbridge-native-host.exe and devbridge-sandbox.exe...');
  const hostStubOut = path.join(PAYLOAD_DIR, 'devbridge-native-host.exe');
  execFileSync(
    CSC_PATH,
    [
      '/nologo',
      '/target:exe',
      '/optimize+',
      `/out:${hostStubOut}`,
      path.join(__dirname, 'DevBridgeNativeHostStub.cs')
    ],
    { stdio: 'inherit' }
  );
  const sandboxOut = path.join(PAYLOAD_DIR, 'devbridge-sandbox.exe');
  execFileSync(
    CSC_PATH,
    [
      '/nologo',
      '/target:exe',
      '/optimize+',
      '/r:System.Web.Extensions.dll',
      `/out:${sandboxOut}`,
      path.join(__dirname, 'DevBridgeSandbox.cs')
    ],
    { stdio: 'inherit' }
  );
  const workerBrokerOut = path.join(PAYLOAD_DIR, 'devbridge-worker-broker.exe');
  execFileSync(
    CSC_PATH,
    [
      '/nologo',
      '/target:exe',
      '/optimize+',
      '/r:System.Web.Extensions.dll',
      `/out:${workerBrokerOut}`,
      path.join(__dirname, 'DevBridgeWorkerBroker.cs')
    ],
    { stdio: 'inherit' }
  );

  // Never package the fixture-only identity override.
  execFileSync(CSC_PATH, [
    '/nologo', '/target:exe', '/define:DEVBRIDGE_TEST_BROKER',
    '/r:System.Web.Extensions.dll',
    '/out:' + path.join(DIST_DIR, 'worker-test-only.exe'),
    path.join(__dirname, 'DevBridgeWorkerBroker.cs')
  ], {stdio:'inherit'});

  console.log('6) Creating embedded payload archive...');
  const psZipScript = [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${PAYLOAD_DIR.replace(/'/g, "''")}', '${PAYLOAD_ZIP.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`
  ].join(' ');
  execFileSync('powershell.exe', ['-NoProfile', '-Command', psZipScript], { stdio: 'inherit' });

  console.log('7) Compiling SELF-CONTAINED graphical DevBridge-AI-Setup.exe...');
  const setupExeOut = path.join(DIST_DIR, 'DevBridge-AI-Setup.exe');
  execFileSync(
    CSC_PATH,
    [
      '/nologo',
      '/target:winexe',
      '/optimize+',
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      `/resource:${PAYLOAD_ZIP},DevBridgePayload.zip`,
      `/out:${setupExeOut}`,
      path.join(__dirname, 'DevBridgeSetup.cs')
    ],
    { stdio: 'inherit' }
  );

  const setupSizeMb = (fs.statSync(setupExeOut).size / (1024 * 1024)).toFixed(2);
  console.log(`Built SELF-CONTAINED DevBridge-AI-Setup.exe (${setupSizeMb} MB, unsigned)!`);
  console.log(`  Installer (no external payload needed): ${setupExeOut}`);
  console.log(`  Host stub: ${hostStubOut}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
