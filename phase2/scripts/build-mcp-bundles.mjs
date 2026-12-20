import path from 'node:path';
import { PHASE2_ROOT, buildTypeScriptOnce, bundlePluginServer } from './lib/bundle-plugin.mjs';

const TARGETS = [
  {
    label: 'Antigravity',
    entryRelativeJs: path.join('dist', 'src', 'mcp', 'antigravity-server.js'),
    bundleOutPath: path.join(PHASE2_ROOT, 'plugins', 'antigravity', 'server', 'devbridge-antigravity.mjs')
  },
  {
    label: 'ChatGPT',
    entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
    bundleOutPath: path.join(PHASE2_ROOT, 'plugins', 'chatgpt', 'server', 'devbridge-chatgpt.mjs')
  },
  {
    label: 'ChatGPT Comm',
    entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
    bundleOutPath: path.join(PHASE2_ROOT, 'plugins', 'chatgpt-comm', 'server', 'devbridge-chatgpt.mjs')
  },
  {
    label: 'ChatGPT Automation',
    entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
    bundleOutPath: path.join(PHASE2_ROOT, 'plugins', 'chatgpt-automation', 'server', 'devbridge-chatgpt.mjs')
  },
  {
    label: 'ChatGPT Recovery',
    entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
    bundleOutPath: path.join(PHASE2_ROOT, 'plugins', 'chatgpt-recovery', 'server', 'devbridge-chatgpt.mjs')
  }
];

buildTypeScriptOnce();

for (const target of TARGETS) {
  await bundlePluginServer({ ...target, skipBuild: true });
}
