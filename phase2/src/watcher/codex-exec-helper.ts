import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { type StderrLogger } from '../common/logger.js';

export interface CodexTokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
}

export interface CodexMcpCallRecord {
  server: string;
  tool: string;
  status: string;
}

export interface CodexExecResult {
  exit_code: number;
  duration_ms: number;
  usage: CodexTokenUsage | null;
  agent_message: string | null;
  mcp_calls: CodexMcpCallRecord[];
}

export interface CodexExecOptions {
  codexExe: string;
  codexArgsPrefix?: readonly string[];
  mcpServerName: string;
  enabledTools: readonly string[];
  isolatedCwd: string;
  prompt: string;
  storeDirOverride?: string;
  timeoutMs: number | null;
  logger: StderrLogger;
}

export interface CodexLoginStatusResult {
  authenticated: boolean;
  detail: string;
  reason: 'AUTHENTICATED' | 'NON_ZERO_EXIT' | 'UNAUTHENTICATED_TEXT' | 'AMBIGUOUS_STATUS';
}

export function evaluateCodexLoginStatus(
  exitCode: number | null | undefined,
  stdout: string | null | undefined,
  stderr: string | null | undefined
): CodexLoginStatusResult {
  const detail = `${stdout ?? ''} ${stderr ?? ''}`.replace(/\s+/g, ' ').trim();
  if (exitCode !== 0) {
    return {
      authenticated: false,
      detail: detail || `Exit code ${String(exitCode)}`,
      reason: 'NON_ZERO_EXIT'
    };
  }
  const negativePattern =
    /\b(not\s+logged\s+in|not\s+signed\s+in|logged\s+out|signed\s+out|unauthenticated|sign[\s-]*in\s+required|login\s+required|no\s+active\s+session|invalid\s+(?:token|credentials)|token\s+expired|expired\s+session|failed\s+to\s+authenticate)\b/i;
  if (negativePattern.test(detail)) {
    return {
      authenticated: false,
      detail: detail || 'Not logged in',
      reason: 'UNAUTHENTICATED_TEXT'
    };
  }
  const positivePattern = /\b(logged\s+in|authenticated\s+as|signed\s+in\s+as)\b/i;
  if (positivePattern.test(detail)) {
    return {
      authenticated: true,
      detail,
      reason: 'AUTHENTICATED'
    };
  }
  return {
    authenticated: false,
    detail: detail || 'Unrecognized login status output',
    reason: 'AMBIGUOUS_STATUS'
  };
}

export interface CodexExecutableLookupResult {
  found: boolean;
  path: string | null;
  source: 'env' | 'npm' | 'path' | 'programs' | 'appx' | 'where' | 'missing';
}

export function tryResolveCodexExecutable(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  skipAppx?: boolean;
  existsFn?: (p: string) => boolean;
}): CodexExecutableLookupResult {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const exists = options?.existsFn ?? fs.existsSync;

  const fromEnv = env.CODEX_CLI_PATH?.trim();
  if (fromEnv && exists(fromEnv)) {
    return { found: true, path: fromEnv, source: 'env' };
  }

  const winExts = ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'];
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const rawPath = env[pathKey] ?? '';
  const pathSep = platform === 'win32' ? ';' : ':';
  const pathJoin = platform === 'win32' ? path.win32.join : path.posix.join;

  if (platform === 'win32') {
    const appData = env.APPDATA?.trim();
    if (appData) {
      for (const name of ['codex.cmd', 'codex.exe', 'codex.bat', 'codex']) {
        const candidate = pathJoin(appData, 'npm', name);
        if (exists(candidate)) {
          return { found: true, path: candidate, source: 'npm' };
        }
      }
    }
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      for (const candidate of [
        pathJoin(localAppData, 'Programs', 'codex', 'codex.exe'),
        pathJoin(localAppData, 'Programs', 'OpenAI Codex', 'codex.exe'),
        pathJoin(localAppData, 'npm', 'codex.cmd')
      ]) {
        if (exists(candidate)) {
          return { found: true, path: candidate, source: 'programs' };
        }
      }
    }
  }

  const dirs = rawPath.split(pathSep).map((d) => d.trim()).filter(Boolean);
  for (const dir of dirs) {
    const names = platform === 'win32' ? winExts : ['codex'];
    for (const name of names) {
      const candidate = pathJoin(dir, name);
      if (exists(candidate)) {
        return { found: true, path: candidate, source: 'path' };
      }
    }
  }

  if (platform === 'win32' && !options?.skipAppx) {
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "$p = (Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1).InstallLocation; if ($p) { Join-Path $p 'app\\resources\\codex.exe' }"
        ],
        { encoding: 'utf8', timeout: 10_000 }
      ).trim();
      if (out && exists(out)) {
        return { found: true, path: out, source: 'appx' };
      }
    } catch {
      // Fall through to missing
    }
  }

  if (!options?.skipAppx) {
    try {
      const lookupCmd = platform === 'win32' ? 'where.exe' : 'which';
      const out = execFileSync(lookupCmd, ['codex'], { encoding: 'utf8', timeout: 5_000 })
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of out) {
        if (exists(line)) {
          return { found: true, path: line, source: 'where' };
        }
      }
    } catch {
      // Ignore missing command
    }
  }

  return { found: false, path: null, source: 'missing' };
}

export function resolveCodexExecutable(): string {
  const res = tryResolveCodexExecutable();
  return res.found && res.path ? res.path : 'codex';
}

function toTomlBasicString(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Bounded persistent deduplication store so handled keys survive process restarts.
 */
export class PersistentDedupStore {
  private readonly keys = new Set<string>();
  private readonly filePath?: string;
  private readonly maxEntries: number;

  public constructor(filePath?: string, maxEntries = 1000) {
    this.filePath = filePath;
    this.maxEntries = Math.max(50, maxEntries);
    if (this.filePath && fs.existsSync(this.filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as { keys?: unknown };
        if (Array.isArray(parsed.keys)) {
          for (const item of parsed.keys) {
            if (typeof item === 'string') {
              this.keys.add(item);
            }
          }
        }
      } catch {
        // Ignore corrupted dedup file; start clean rather than crashing
      }
    }
  }

  public has(key: string): boolean {
    return this.keys.has(key);
  }

  public add(key: string): void {
    this.keys.add(key);
    while (this.keys.size > this.maxEntries) {
      const oldest = this.keys.values().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
    this.persist();
  }

  public size(): number {
    return this.keys.size;
  }

  private persist(): void {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ keys: Array.from(this.keys) }), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }
}

/**
 * Removes a directory on Windows with bounded retries on EPERM/EBUSY file-handle locks.
 */
export async function safeRemoveDirWithRetries(
  dirPath: string,
  maxRetries = 8,
  delayMs = 150
): Promise<boolean> {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY') && attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return false;
    }
  }
  return false;
}

/**
 * Executes a non-interactive read-only codex exec turn with restricted MCP tools,
 * isolated working directory, and preserved execpolicy rules (no --ignore-rules).
 */
export function runCodexMcpExec(opts: CodexExecOptions): Promise<CodexExecResult> {
  const startMs = Date.now();
  const toolsToml = `[${opts.enabledTools.map(toTomlBasicString).join(',')}]`;

  const args = [
    'exec',
    '-s',
    'read-only',
    '--ephemeral',
    '--skip-git-repo-check',
    '--json',
    '-C',
    opts.isolatedCwd,
    '--disable',
    'apps',
    '--disable',
    'browser_use',
    '-c',
    `mcp_servers.${opts.mcpServerName}.enabled_tools=${toolsToml}`
  ];

  if (opts.storeDirOverride) {
    args.push(
      '-c',
      `mcp_servers.${opts.mcpServerName}.env.DEVBRIDGE_STORE_DIR=${toTomlBasicString(opts.storeDirOverride)}`
    );
  }

  args.push(opts.prompt);

  const spawnArgs = [...(opts.codexArgsPrefix ?? []), ...args];

  return new Promise((resolve, reject) => {
    const child = spawn(opts.codexExe, spawnArgs, {
      cwd: opts.isolatedCwd,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
    });

    const timer =
      opts.timeoutMs !== null && opts.timeoutMs > 0
        ? setTimeout(() => {
            child.kill();
            reject(new Error(`Codex exec timed out after ${opts.timeoutMs}ms`));
          }, opts.timeoutMs)
        : null;

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      let usage: CodexTokenUsage | null = null;
      let agentMessage: string | null = null;
      const mcpCalls: CodexMcpCallRecord[] = [];

      for (const line of stdoutBuf.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const ev = JSON.parse(trimmed) as {
            type?: string;
            usage?: CodexTokenUsage;
            item?: {
              type?: string;
              server?: string;
              tool?: string;
              status?: string;
              text?: string;
            };
          };
          if (ev.type === 'turn.completed' && ev.usage) {
            usage = ev.usage;
          } else if (ev.type === 'item.completed' && ev.item) {
            if (ev.item.type === 'mcp_tool_call' && ev.item.tool) {
              mcpCalls.push({
                server: ev.item.server ?? opts.mcpServerName,
                tool: ev.item.tool,
                status: ev.item.status ?? 'completed'
              });
            } else if (ev.item.type === 'agent_message' && ev.item.text) {
              agentMessage = ev.item.text;
            }
          }
        } catch {
          // Ignore non-JSON diagnostic lines
        }
      }

      if (code !== 0) {
        opts.logger.warn('codex_exec_nonzero_exit', {
          code,
          stderr: stderrBuf.slice(0, 300)
        });
      }

      resolve({
        exit_code: code ?? 1,
        duration_ms: Date.now() - startMs,
        usage,
        agent_message: agentMessage,
        mcp_calls: mcpCalls
      });
    });
  });
}

