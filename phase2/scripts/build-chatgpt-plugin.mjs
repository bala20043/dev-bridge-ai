import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { PHASE2_ROOT, bundlePluginServer } from './lib/bundle-plugin.mjs';

const PLUGIN_ROOT = path.join(PHASE2_ROOT, 'plugins', 'chatgpt');
const SERVER_DIR = path.join(PLUGIN_ROOT, 'server');
const PACKAGES_DIR = path.join(PHASE2_ROOT, 'packages');

await bundlePluginServer({
  label: 'ChatGPT',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(SERVER_DIR, 'devbridge-chatgpt.mjs'),
  cleanServerPaths: [
    path.join(PLUGIN_ROOT, 'node_modules'),
    path.join(PLUGIN_ROOT, 'package-lock.json'),
    path.join(SERVER_DIR, 'dist')
  ]
});

const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
fs.mkdirSync(PACKAGES_DIR, { recursive: true });
const zipOut = path.join(PACKAGES_DIR, `${manifest.name}-${manifest.version}.zip`);
execFileSync(
  'powershell.exe',
  [
    '-NoProfile',
    '-Command',
    `Compress-Archive -Path '${PLUGIN_ROOT}\\*' -DestinationPath '${zipOut}' -Force`
  ],
  { stdio: 'inherit' }
);
const zipBytes = fs.statSync(zipOut).size;
console.log(`Packaged ChatGPT plugin archive (${(zipBytes / 1024).toFixed(2)} KB): ${zipOut}`);

