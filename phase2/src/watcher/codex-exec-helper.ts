import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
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
  mcpServerName: string;
  enabledTools: readonly string[];
  isolatedCwd: string;
  prompt: string;
  storeDirOverride?: string;
  timeoutMs: number;
  logger: StderrLogger;
}

export function resolveCodexExecutable(): string {
  const fromEnv = process.env.CODEX_CLI_PATH?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) {
    return fromEnv;
  }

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
    if (out && fs.existsSync(out)) {
      return out;
    }
  } catch {
    // Fall back to PATH
  }

  return 'codex';
}

function toTomlBasicString(val: string): string {
  return `"${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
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

  return new Promise((resolve, reject) => {
    const child = spawn(opts.codexExe, args, {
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

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Codex exec timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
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

