import fs from 'node:fs';
import path from 'node:path';
import { PHASE2_ROOT, bundlePluginServer, createPluginZipArchive } from './lib/bundle-plugin.mjs';

const PLUGIN_ROOT = path.join(PHASE2_ROOT, 'plugins', 'chatgpt-gate');
const SERVER_DIR = path.join(PLUGIN_ROOT, 'server');
const PACKAGES_DIR = path.join(PHASE2_ROOT, 'packages');

await bundlePluginServer({
  label: 'ChatGPT Gate Test',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(SERVER_DIR, 'devbridge-chatgpt.mjs'),
  cleanServerPaths: [
    path.join(PLUGIN_ROOT, 'node_modules'),
    path.join(PLUGIN_ROOT, 'package-lock.json'),
    path.join(SERVER_DIR, 'dist')
  ]
});

const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
const zipOut = path.join(PACKAGES_DIR, `${manifest.name}-${manifest.version}.zip`);
createPluginZipArchive(PLUGIN_ROOT, zipOut);

