import path from 'node:path';
import { PHASE2_ROOT, bundlePluginServer } from './lib/bundle-plugin.mjs';

const PLUGIN_ROOT = path.join(PHASE2_ROOT, 'plugins', 'chatgpt');
const SERVER_DIR = path.join(PLUGIN_ROOT, 'server');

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

