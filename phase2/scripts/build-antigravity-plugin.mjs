import path from 'node:path';
import { PHASE2_ROOT, bundlePluginServer } from './lib/bundle-plugin.mjs';

const SERVER_DIR = path.join(PHASE2_ROOT, 'plugins', 'antigravity', 'server');

await bundlePluginServer({
  label: 'Antigravity',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'antigravity-server.js'),
  bundleOutPath: path.join(SERVER_DIR, 'devbridge-antigravity.mjs'),
  cleanServerPaths: [
    path.join(SERVER_DIR, 'dist'),
    path.join(SERVER_DIR, 'node_modules'),
    path.join(SERVER_DIR, 'package-lock.json')
  ]
});
