import path from 'node:path';
import { PHASE2_ROOT, bundlePluginServer } from './lib/bundle-plugin.mjs';

await bundlePluginServer({
  label: 'Antigravity',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'antigravity-server.js'),
  bundleOutPath: path.join(PHASE2_ROOT, 'plugins', 'antigravity', 'server', 'devbridge-antigravity.mjs')
});

await bundlePluginServer({
  label: 'ChatGPT',
  entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
  bundleOutPath: path.join(PHASE2_ROOT, 'plugins', 'chatgpt', 'server', 'devbridge-chatgpt.mjs')
});

