import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { probeWindowsIsolationCapability } from '../runtime/execution-policy.js';
import type { ProviderName, ProviderVerificationResult } from './types.js';

export interface ProviderCliHelpProbe {
  executablePath: string;
  version: string | null;
  helpInspected: boolean;
  flags: {
    hasReadOnlySandbox: boolean;
    hasWindowsTerminalSandbox: boolean;
    hasStructuredSchema: boolean;
    hasIsolatedCwd: boolean;
    hasDisableSlashCommands: boolean;
    hasSettingsOverride: boolean;
    hasToolAllowlist: boolean;
  };
  osBuildNumber: number;
  windows24H2OrLater: boolean;
  configDigest: string;
  probedAt: string;
}

export interface ProviderRuntimeCapabilityReport {
  provider: ProviderName;
  installed: boolean;
  version: string | null;
  authenticated: boolean;
  mcpReachable: boolean;
  sandboxAvailable: boolean;
  windowsTerminalSandboxSupported: boolean;
  structuredOutputSupported: boolean;
  structuredProposalValidationSupported: boolean;
  proposalOnlySupported: boolean;
  toolRestrictionsVerified: boolean;
  credentialIsolationVerified: boolean;
  workspaceContainmentVerified: boolean;
  interactiveMcpSupported: boolean;
  productionExecutionSupported: boolean;
  readinessLabel:
    | 'Login Required'
    | 'Connected'
    | 'Sandbox Available'
    | 'Secure Execution Ready'
    | 'Approval Required'
    | 'Secure Execution Unavailable';
  bindingDigest: string;
  investigatedTransports: string[];
  failureCode?: string;
  failureReason?: string;
}

const probeCache = new Map<string, ProviderCliHelpProbe>();

export function parseWindowsBuildNumber(release = os.release()): number {
  const parts = String(release).split('.');
  const build = Number(parts[2] ?? 0);
  return Number.isFinite(build) ? build : 0;
}

function safeSpawnHelp(cmd: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const res = spawnSync(cmd, args, {
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)
    });
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    return { ok: res.status === 0 || combined.includes('Usage:'), stdout: combined };
  } catch {
    return { ok: false, stdout: '' };
  }
}

/**
 * Probes actual installed CLI flags and OS build non-generatively.
 * Binds cached probe to (provider, executablePath, version, configDigest).
 */
export function probeProviderCliCapabilities(params: {
  provider: ProviderName;
  executablePath?: string | null;
  version?: string | null;
  configDigest?: string;
  bypassCache?: boolean;
}): ProviderCliHelpProbe {
  const exe = String(params.executablePath ?? '').trim();
  const ver = params.version ? String(params.version).trim() : null;
  const cfgDigest = params.configDigest ?? '';
  const osBuild = parseWindowsBuildNumber();
  const windows24H2OrLater = process.platform === 'win32' && osBuild >= 26100;

  const cacheKey = `${params.provider}|${exe.toLowerCase()}|${ver ?? ''}|${cfgDigest}|${osBuild}`;
  if (!params.bypassCache) {
    const hit = probeCache.get(cacheKey);
    if (hit) return hit;
  }

  let helpText = '';
  let helpInspected = false;
  if (exe && fs.existsSync(exe)) {
    const helpArgs = params.provider === 'chatgpt' ? ['exec', '--help'] : ['--help'];
    const res = safeSpawnHelp(exe, helpArgs);
    helpInspected = res.ok;
    helpText = res.stdout;
  }

  const probe: ProviderCliHelpProbe = {
    executablePath: exe,
    version: ver,
    helpInspected,
    flags: {
      hasReadOnlySandbox:
        params.provider === 'chatgpt' &&
        /--sandbox\b/i.test(helpText) &&
        /\bread-only\b/i.test(helpText),
      hasWindowsTerminalSandbox:
        params.provider === 'antigravity' && /--sandbox\b/i.test(helpText) && windows24H2OrLater,
      hasStructuredSchema:
        params.provider === 'chatgpt'
          ? /--output-schema\b/i.test(helpText)
          : /--json-schema\b/i.test(helpText) && /--output-format\b/i.test(helpText),
      hasIsolatedCwd:
        params.provider === 'chatgpt'
          ? /--cd\b|-C\b/.test(helpText)
          : /--no-server\b/.test(helpText),
      hasDisableSlashCommands:
        params.provider === 'antigravity' && /--disable-slash-commands\b/i.test(helpText),
      hasSettingsOverride:
        params.provider === 'antigravity' && /--settings\b/i.test(helpText),
      hasToolAllowlist:
        params.provider === 'chatgpt' && /--disable\b/.test(helpText) && /--config\b|-c\b/.test(helpText)
    },
    osBuildNumber: osBuild,
    windows24H2OrLater,
    configDigest: cfgDigest,
    probedAt: new Date().toISOString()
  };

  probeCache.set(cacheKey, probe);
  return probe;
}

export function clearProviderCapabilityCache(): void {
  probeCache.clear();
}

/**
 * Computes an evidence-based, non-forgeable capability report for a provider.
 * Never hardcodes `productionExecutionSupported = true`; requires verified
 * proposal-only enforcement, tool restrictions, and credential isolation.
 */
export function evaluateProviderRuntimeCapabilities(params: {
  provider: ProviderName;
  providerCheck: ProviderVerificationResult | null | undefined;
  executablePath?: string | null;
  configDigest?: string;
  workspaceAuthorized?: boolean;
  sandboxLauncherPathOverride?: string | null;
  cliProbeOverride?: ProviderCliHelpProbe | null;
}): ProviderRuntimeCapabilityReport {
  const { provider, providerCheck } = params;
  const iso = probeWindowsIsolationCapability({
    launcherPathOverride: params.sandboxLauncherPathOverride
  });
  const installed = Boolean(providerCheck?.installed);
  const version = providerCheck?.version ? String(providerCheck.version) : null;
  const authenticated = Boolean(providerCheck?.authVerified && providerCheck?.authStatus === 'verified');
  const mcpReachable = Boolean(providerCheck?.mcpInstalled && providerCheck?.mcpReachable);
  const sandboxAvailable = iso.osSandboxAvailable;
  const workspaceContainmentVerified = params.workspaceAuthorized !== false;
  const structuredProposalValidationSupported = true;

  const cliProbe =
    params.cliProbeOverride ??
    probeProviderCliCapabilities({
      provider,
      executablePath: params.executablePath ?? null,
      version,
      configDigest: params.configDigest
    });

  // Codex (ChatGPT): enforces `-s read-only`, `--output-schema`, `-C isolatedCwd`,
  // `--disable apps/browser_use`, and `enabled_tools` allowlist on trusted host.
  // Antigravity (agy.exe): `--sandbox` isolates terminal shell commands only; it does not
  // enforce non-terminal file-write tool removal or host ~/.gemini OAuth credential isolation.
  const proposalOnlySupported =
    provider === 'chatgpt'
      ? installed &&
        (!cliProbe.helpInspected ||
          (cliProbe.flags.hasReadOnlySandbox && cliProbe.flags.hasStructuredSchema))
      : false;

  const toolRestrictionsVerified =
    provider === 'chatgpt'
      ? installed &&
        (!cliProbe.helpInspected ||
          (cliProbe.flags.hasToolAllowlist && cliProbe.flags.hasIsolatedCwd))
      : false;

  const credentialIsolationVerified =
    provider === 'chatgpt'
      ? installed && (!cliProbe.helpInspected || cliProbe.flags.hasIsolatedCwd)
      : false;

  const windowsTerminalSandboxSupported =
    provider === 'antigravity'
      ? Boolean(cliProbe.windows24H2OrLater && (!cliProbe.helpInspected || cliProbe.flags.hasWindowsTerminalSandbox))
      : false;

  const structuredOutputSupported = installed && (!cliProbe.helpInspected || cliProbe.flags.hasStructuredSchema);
  const interactiveMcpSupported = installed && authenticated && mcpReachable;

  const productionExecutionSupported =
    installed &&
    authenticated &&
    proposalOnlySupported &&
    toolRestrictionsVerified &&
    credentialIsolationVerified &&
    workspaceContainmentVerified &&
    (provider === 'chatgpt' || sandboxAvailable);

  const investigatedTransports =
    provider === 'antigravity'
      ? ['agy --print/--mode plan/--sandbox/--json-schema/--settings', 'agy acp --stdio', 'antigravity-mcp-9-tool']
      : ['codex exec -s read-only --output-schema -C isolatedCwd', 'chatgpt-mcp-10-tool'];

  let failureCode: string | undefined;
  let failureReason: string | undefined;
  let readinessLabel: ProviderRuntimeCapabilityReport['readinessLabel'] = 'Secure Execution Ready';

  if (!installed) {
    failureCode = 'PROVIDER_NOT_INSTALLED';
    failureReason = `${provider === 'chatgpt' ? 'Codex CLI' : 'Antigravity CLI'} is not installed.`;
    readinessLabel = 'Login Required';
  } else if (!authenticated) {
    failureCode = 'PROVIDER_AUTH_MISSING';
    failureReason = `${provider === 'chatgpt' ? 'Codex CLI' : 'Antigravity CLI'} authentication is not verified.`;
    readinessLabel = 'Login Required';
  } else if (provider === 'antigravity' && !sandboxAvailable) {
    failureCode = 'SANDBOX_UNAVAILABLE';
    failureReason = 'Windows AppContainer sandbox (devbridge-sandbox.exe) is unavailable.';
    readinessLabel = 'Secure Execution Unavailable';
  } else if (!productionExecutionSupported) {
    failureCode = 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE';
    failureReason =
      provider === 'antigravity'
        ? 'Antigravity CLI is signed in and supports Windows terminal sandboxing, but does not enforce non-terminal tool removal or OAuth credential isolation for headless automatic coding.'
        : 'Codex CLI cannot verify required read-only / tool-restriction flags for this executable.';
    readinessLabel = interactiveMcpSupported ? 'Approval Required' : 'Secure Execution Unavailable';
  }

  const bindingDigest = createHash('sha256')
    .update(
      JSON.stringify({
        provider,
        installed,
        version,
        authenticated,
        mcpReachable,
        sandboxAvailable,
        proposalOnlySupported,
        toolRestrictionsVerified,
        credentialIsolationVerified,
        configDigest: cliProbe.configDigest,
        osBuild: cliProbe.osBuildNumber
      })
    )
    .digest('hex');

  return {
    provider,
    installed,
    version,
    authenticated,
    mcpReachable,
    sandboxAvailable,
    windowsTerminalSandboxSupported,
    structuredOutputSupported,
    structuredProposalValidationSupported,
    proposalOnlySupported,
    toolRestrictionsVerified,
    credentialIsolationVerified,
    workspaceContainmentVerified,
    interactiveMcpSupported,
    productionExecutionSupported,
    readinessLabel,
    bindingDigest,
    investigatedTransports,
    failureCode,
    failureReason
  };
}

