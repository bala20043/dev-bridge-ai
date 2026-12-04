import fs from 'node:fs';
import path from 'node:path';
import { PHASE2_ROOT, bundlePluginServer, createPluginZipArchive } from './lib/bundle-plugin.mjs';

const PACKAGES_DIR = path.join(PHASE2_ROOT, 'packages');

const targets = [
  { label: 'ChatGPT', dir: path.join(PHASE2_ROOT, 'plugins', 'chatgpt') },
  { label: 'ChatGPT Comm Unique', dir: path.join(PHASE2_ROOT, 'plugins', 'chatgpt-comm') }
];

for (const target of targets) {
  const serverDir = path.join(target.dir, 'server');
  await bundlePluginServer({
    label: target.label,
    entryRelativeJs: path.join('dist', 'src', 'mcp', 'chatgpt-server.js'),
    bundleOutPath: path.join(serverDir, 'devbridge-chatgpt.mjs'),
    cleanServerPaths: [
      path.join(target.dir, 'node_modules'),
      path.join(target.dir, 'package-lock.json'),
      path.join(serverDir, 'dist')
    ]
  });

  const manifest = JSON.parse(fs.readFileSync(path.join(target.dir, 'plugin.json'), 'utf8'));
  const zipOut = path.join(PACKAGES_DIR, `${manifest.name}-${manifest.version}.zip`);
  createPluginZipArchive(target.dir, zipOut);
}
