import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PHASE2_ROOT = path.resolve(__dirname, '../..');

function runNpm(args, cwd) {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCli)) {
    execFileSync(process.execPath, [npmCli, ...args], { cwd, stdio: 'inherit' });
    return;
  }
  execFileSync('npm', args, { cwd, stdio: 'inherit' });
}

export function buildTypeScriptOnce() {
  runNpm(['run', 'build'], PHASE2_ROOT);
}

/**
 * Bundles a role-specific standalone ESM MCP server runtime for portable plugin packaging.
 * Compiles Phase 2 TypeScript sources unless skipBuild is true (used when callers compile once up front).
 */
export async function bundlePluginServer({
  label,
  entryRelativeJs,
  bundleOutPath,
  cleanServerPaths = [],
  skipBuild = false
}) {
  if (!skipBuild) {
    buildTypeScriptOnce();
  }

  for (const target of cleanServerPaths) {
    fs.rmSync(target, { recursive: true, force: true });
  }

  fs.mkdirSync(path.dirname(bundleOutPath), { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(PHASE2_ROOT, entryRelativeJs)],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile: bundleOutPath,
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
    }
  });

  const bytes = fs.statSync(bundleOutPath).size;
  console.log(`Built single-file ${label} plugin runtime (${(bytes / 1024).toFixed(2)} KB): ${bundleOutPath}`);
  return { bundleOutPath, bytes };
}

/**
 * Packages a plugin folder into a ZIP archive with standard forward-slash entry paths.
 */
export function createPluginZipArchive(pluginRootDir, zipOutPath) {
  fs.mkdirSync(path.dirname(zipOutPath), { recursive: true });
  const psScript = `
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $src = (Resolve-Path '${pluginRootDir}').Path
    $dst = '${zipOutPath}'
    if (Test-Path $dst) { Remove-Item $dst -Force }
    $zip = [System.IO.Compression.ZipFile]::Open($dst, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
      Get-ChildItem -Recurse -File $src | ForEach-Object {
        $rel = $_.FullName.Substring($src.Length).TrimStart('\\', '/').Replace('\\', '/')
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
      }
    } finally {
      $zip.Dispose()
    }
  `;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', psScript], { stdio: 'inherit' });
  const zipBytes = fs.statSync(zipOutPath).size;
  console.log(`Packaged ChatGPT plugin archive (${(zipBytes / 1024).toFixed(2)} KB): ${zipOutPath}`);
  return { zipOutPath, zipBytes };
}

