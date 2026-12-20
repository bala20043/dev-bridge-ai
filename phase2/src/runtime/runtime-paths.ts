import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type RuntimeLayoutMode = 'installed' | 'development';

export interface RuntimePaths {
  layout: RuntimeLayoutMode;
  baseDir: string;
  installDir: string | null;
  nodeExecutable: string;
  nativeHostEntry: string | null;
  chatgptMcpEntry: string;
  chatgptMcpExists: boolean;
  antigravityMcpEntry: string;
  antigravityMcpExists: boolean;
  pluginChatgptBundles: string[];
}

export interface CodexMcpConfigCheck {
  configPath: string;
  configExists: boolean;
  sectionFound: boolean;
  configuredArgs: string[];
  configuredServerPath: string | null;
  configuredServerExists: boolean;
  matchesExpected: boolean;
  status: 'ok' | 'missing_config' | 'missing_section' | 'missing_target' | 'mismatch';
}

function getModuleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Finds the root `dist/src` directory in development layouts regardless of whether
 * this code was compiled into `dist/src/runtime/` or bundled into `backend/`.
 */
function findDevDistSrcRoot(startDir: string): string | null {
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth += 1) {
    const cgCandidate = path.join(cur, 'mcp', 'chatgpt-server.js');
    const agCandidate = path.join(cur, 'mcp', 'antigravity-server.js');
    if (fs.existsSync(cgCandidate) || fs.existsSync(agCandidate)) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Single authoritative runtime path resolver for BOTH:
 *   1. Installed packaged layout: `<installDir>/backend/{native-host,chatgpt-server,antigravity-server}.mjs`
 *      with bundled `<installDir>/runtime/node.exe`.
 *   2. Development layout: `phase2/dist/src/mcp/{chatgpt-server,antigravity-server}.js`.
 *
 * Works cleanly outside the repository without source dirs, dist/, node_modules/, or global Node.
 */
export function resolveRuntimePaths(options: {
  moduleDir?: string;
  env?: Record<string, string | undefined>;
} = {}): RuntimePaths {
  const env = options.env ?? process.env;
  const moduleDir = path.resolve(options.moduleDir ?? getModuleDir());

  // 1. Check explicit override or packaged sibling layout first
  const candidateBackendDirs: string[] = [];
  if (env.DEVBRIDGE_INSTALL_DIR?.trim()) {
    candidateBackendDirs.push(path.join(path.resolve(env.DEVBRIDGE_INSTALL_DIR.trim()), 'backend'));
  }
  candidateBackendDirs.push(moduleDir);
  if (path.basename(moduleDir).toLowerCase() !== 'backend') {
    candidateBackendDirs.push(path.join(moduleDir, 'backend'));
  }

  for (const backendDir of candidateBackendDirs) {
    const cgMjs = path.join(backendDir, 'chatgpt-server.mjs');
    const agMjs = path.join(backendDir, 'antigravity-server.mjs');
    const hostMjs = path.join(backendDir, 'native-host.mjs');
    const cgExists = fs.existsSync(cgMjs);
    const agExists = fs.existsSync(agMjs);
    if (cgExists || agExists) {
      const installDir =
        path.basename(backendDir).toLowerCase() === 'backend'
          ? path.dirname(backendDir)
          : backendDir;
      const bundledNode = path.join(
        installDir,
        'runtime',
        process.platform === 'win32' ? 'node.exe' : 'node'
      );
      const nodeExecutable = fs.existsSync(bundledNode) ? bundledNode : process.execPath;
      return {
        layout: 'installed',
        baseDir: backendDir,
        installDir,
        nodeExecutable,
        nativeHostEntry: fs.existsSync(hostMjs) ? hostMjs : null,
        chatgptMcpEntry: cgMjs,
        chatgptMcpExists: cgExists,
        antigravityMcpEntry: agMjs,
        antigravityMcpExists: agExists,
        pluginChatgptBundles: cgExists ? [cgMjs] : []
      };
    }
  }

  // 2. Development layout (compiled TypeScript under phase2/dist/src/)
  const devDistSrc = findDevDistSrcRoot(moduleDir) ?? path.resolve(moduleDir, '..');
  const phase2Root = path.resolve(devDistSrc, '..', '..');
  const cgJs = path.join(devDistSrc, 'mcp', 'chatgpt-server.js');
  const agJs = path.join(devDistSrc, 'mcp', 'antigravity-server.js');
  const hostJs = path.join(devDistSrc, 'transports', 'native-messaging', 'host.js');
  const pluginBundles = [
    path.join(phase2Root, 'plugins', 'chatgpt', 'server', 'devbridge-chatgpt.mjs'),
    path.join(phase2Root, 'plugins', 'chatgpt-automation', 'server', 'devbridge-chatgpt.mjs')
  ];

  return {
    layout: 'development',
    baseDir: devDistSrc,
    installDir: null,
    nodeExecutable: process.execPath,
    nativeHostEntry: fs.existsSync(hostJs) ? hostJs : null,
    chatgptMcpEntry: cgJs,
    chatgptMcpExists: fs.existsSync(cgJs),
    antigravityMcpEntry: agJs,
    antigravityMcpExists: fs.existsSync(agJs),
    pluginChatgptBundles: pluginBundles
  };
}

/**
 * Inspects `~/.codex/config.toml` (or an overridden path) and checks whether
 * `[mcp_servers.devbridge_chatgpt]` exists and points to the expected server path.
 */
export function checkCodexMcpConfig(options: {
  configPath?: string;
  expectedServerPaths?: string[];
  env?: Record<string, string | undefined>;
} = {}): CodexMcpConfigCheck {
  const env = options.env ?? process.env;
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const configPath = options.configPath ?? path.join(home, '.codex', 'config.toml');
  if (!fs.existsSync(configPath)) {
    return {
      configPath,
      configExists: false,
      sectionFound: false,
      configuredArgs: [],
      configuredServerPath: null,
      configuredServerExists: false,
      matchesExpected: false,
      status: 'missing_config'
    };
  }

  const text = fs.readFileSync(configPath, 'utf8');
  const sectionMatch = /\[mcp_servers\.devbridge_chatgpt\]([\s\S]*?)(?=\r?\n\[|$)/.exec(text);
  if (!sectionMatch) {
    return {
      configPath,
      configExists: true,
      sectionFound: false,
      configuredArgs: [],
      configuredServerPath: null,
      configuredServerExists: false,
      matchesExpected: false,
      status: 'missing_section'
    };
  }

  const body = sectionMatch[1];
  const argsMatch = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(body);
  const configuredArgs: string[] = [];
  if (argsMatch) {
    const strRe = /"((?:\\.|[^"\\])*)"|'([^']*)'/g;
    let m: RegExpExecArray | null;
    while ((m = strRe.exec(argsMatch[1])) !== null) {
      const val =
        m[1] !== undefined
          ? m[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"')
          : m[2];
      configuredArgs.push(val);
    }
  }

  const serverArg =
    configuredArgs.find((a) => /\.(m?js|cjs)$/i.test(a)) ?? configuredArgs[0] ?? null;
  const configuredServerExists = Boolean(serverArg && fs.existsSync(serverArg));
  const expected = (options.expectedServerPaths ?? []).filter(Boolean).map(normalizePathForCompare);
  const matchesExpected =
    !serverArg || expected.length === 0
      ? false
      : expected.includes(normalizePathForCompare(serverArg));

  let status: CodexMcpConfigCheck['status'] = 'ok';
  if (!configuredServerExists) status = 'missing_target';
  else if (expected.length > 0 && !matchesExpected) status = 'mismatch';

  return {
    configPath,
    configExists: true,
    sectionFound: true,
    configuredArgs,
    configuredServerPath: serverArg,
    configuredServerExists,
    matchesExpected,
    status
  };
}

