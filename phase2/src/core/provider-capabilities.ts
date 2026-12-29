import { AntigravitySessionError } from '../runtime/antigravity-session-policy.js';
import { restrictedSession, restrictedSessionEnv } from '../runtime/restricted-session.js';
import { probeWorkerBroker } from '../worker/worker-client.js';
import { evaluateDedicatedWorkerReadiness, type WorkerReadinessIndicators } from '../worker/worker-readiness.js';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { buildCodexSpawnSpec } from '../watcher/codex-exec-helper.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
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

// Local metadata only. A symbol survives object spread but is never accepted
// from JSON or serialized in Native Messaging connection details.
export const localCliPath = Symbol('DevBridge local CLI path');

const probeCache = new Map<string, ProviderCliHelpProbe>();

export function parseWindowsBuildNumber(release = os.release()): number {
  const parts = String(release).split('.');
  const build = Number(parts[2] ?? 0);
  return Number.isFinite(build) ? build : 0;
}

function safeSpawnHelp(cmd: string, args: string[], provider: ProviderName): { ok: boolean; stdout: string } {
  try {
    const spec = provider === 'chatgpt' ? buildCodexSpawnSpec(cmd, args) : null;
    const res = spawnSync(spec?.command ?? cmd, spec?.args ?? args, {
      windowsVerbatimArguments: spec?.windowsVerbatimArguments,
      env: restrictedSessionEnv(),
      cwd: os.tmpdir(),
      encoding: 'utf8',
      timeout: 8_000,
      windowsHide: true,
      shell: false
    });
    const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    return { ok: !res.error && res.status === 0 && !res.signal && combined.trim().length > 0, stdout: combined };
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
  // Invalidate stale help after a CLI is replaced, removed or made inaccessible.
  let identity = '';
  try {
    const stat = fs.statSync(exe, { bigint: true });
    if (stat.isFile()) identity = [fs.realpathSync(exe), stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('|');
  } catch { /* An unavailable executable has no capabilities. */ }

  const cacheKey = JSON.stringify([params.provider, identity, ver, cfgDigest, osBuild]);
  if (!params.bypassCache) {
    const hit = probeCache.get(cacheKey);
    if (identity && hit && Date.now() - Date.parse(hit.probedAt) < 15_000) return structuredClone(hit);
  }

  let helpText = '';
  let helpInspected = false;
  if (identity) {
    const helpArgs = params.provider === 'chatgpt' ? ['exec', '--help'] : ['--help'];
    const res = safeSpawnHelp(exe, helpArgs, params.provider);
    helpInspected = res.ok;
    helpText = res.ok ? res.stdout : '';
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
        params.provider === 'chatgpt' && /\benabled_tools\b/.test(helpText)
    },
    osBuildNumber: osBuild,
    windows24H2OrLater,
    configDigest: cfgDigest,
    probedAt: new Date().toISOString()
  };

  if (probe.helpInspected) {
    if (probeCache.size >= 32) probeCache.clear();
    probeCache.set(cacheKey, structuredClone(probe));
  } else {
    probeCache.delete(cacheKey);
  }
  return probe;
}

export function clearProviderCapabilityCache(): void {
  probeCache.clear();
  // Invalidate pending checks too. Their results belong to the old connection.
  sessions = new WeakMap();
}

// A successful handshake is scoped to this in-memory connection result.
// Neither serialized caller fields nor CLI help flags are proof of a session.
interface SessionCheck {
  provider: ProviderName;
  identity: string;
  version: string;
  expires: number;
  verified: boolean;
  failureReason?: string;
}
let sessions = new WeakMap<ProviderVerificationResult, SessionCheck>();
type LocalCheck = ProviderVerificationResult & { [localCliPath]?: string };
function identity(exe:string) {
  const st = fs.statSync(exe,{bigint:true});
  return [fs.realpathSync(exe),st.dev,st.ino,st.ctimeNs,st.mtimeNs,st.size].join('|');
}

function connected(check: LocalCheck) {
  return check.ok === true && check.connected === true && check.installed === true &&
    check.authVerified === true && check.authStatus === 'verified' && !check.manuallyDisconnected &&
    check.mcpInstalled === true && check.mcpReachable === true && check.executionReady === true;
}

export async function preflightRestrictedProvider(check:LocalCheck | null | undefined) {
  if (!check) return;
  sessions.delete(check);
  const exe = check[localCliPath];
  if (!exe || !connected(check) || !probeWindowsIsolationCapability().osSandboxAvailable) return;
  let before: string;
  try { before = identity(exe); } catch { return; }
  const current: SessionCheck = {
    provider: check.provider, version: check.version, identity: before, expires: 0, verified: false
  };
  sessions.set(check, current);
  try {
    current.verified = await restrictedSession(current.provider,exe) === true;
  } catch (error) {
    // Only retain sanitized policy decisions, never raw child process errors.
    if (error instanceof AntigravitySessionError) current.failureReason = error.message;
  }
  // A stale concurrent success cannot replace a newer rejection or a cache clear.
  if (sessions.get(check) !== current) return;
  if (check[localCliPath] !== exe || check.provider !== current.provider ||
      !connected(check) || check.version !== current.version) {
    sessions.delete(check);
    return;
  }
  try {
    if (before !== identity(exe)) { sessions.delete(check); return; }
    current.expires = Date.now() + 15000;
  } catch { sessions.delete(check); }
}

function sessionCheck(provider:ProviderName,check:LocalCheck | null | undefined,exe?:string|null) {
  if (!check || !exe || exe !== check[localCliPath] || !connected(check) || provider !== check.provider) return;
  const stamp = sessions.get(check);
  if (!stamp || stamp.provider !== provider || stamp.version !== check.version || stamp.expires <= Date.now()) return;
  try { if (stamp.identity === identity(exe)) return stamp; } catch { /* executable changed */ }
}

export function evaluateDedicatedWorkerCapability(params: {
  chatgptConnected: boolean;
  antigravityConnected: boolean;
  mcpConnected: boolean;
  workerAuthVerified?: boolean;
  personalFilesProtected?: boolean;
  credentialProtectionVerified?: boolean;
  brokerPathOverride?: string | null;
  sandboxLauncherPathOverride?: string | null;
}): WorkerReadinessIndicators {
  const broker = probeWorkerBroker({ brokerPathOverride: params.brokerPathOverride });
  const iso = probeWindowsIsolationCapability({ launcherPathOverride: params.sandboxLauncherPathOverride });
  return evaluateDedicatedWorkerReadiness({
    chatgptConnected: params.chatgptConnected,
    antigravityConnected: params.antigravityConnected,
    mcpConnected: params.mcpConnected,
    secureWorkerInstalled: broker.ok && broker.brokerFound && broker.jobObjectSupported,
    workerAuthVerified: params.workerAuthVerified === true,
    personalFilesProtected: params.personalFilesProtected === true,
    // Broker always reports credentialSelfIsolationVerified honestly; never forge it.
    credentialProtectionVerified:
      params.credentialProtectionVerified === true && broker.credentialSelfIsolationVerified === true,
    windowsSandboxAvailable: iso.osSandboxAvailable
  });
}

// The old unrestricted CLI paths never inherit the restricted session's trust.
export function assertSecureCliExecution(provider: ProviderName): void {
  throw new DevBridgeDomainError('SECURE_PROVIDER_EXECUTION_UNAVAILABLE',
    'Direct '+provider+' CLI execution is disabled. A restricted provider session is required.');
}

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
  const installed = providerCheck?.provider === provider && providerCheck.installed === true;
  const version = providerCheck?.version ? String(providerCheck.version) : null;
  const authenticated = installed && providerCheck?.authVerified === true && providerCheck.authStatus === 'verified';
  const mcpReachable = providerCheck?.mcpInstalled === true && providerCheck.mcpReachable === true;
  const sandboxAvailable = iso.osSandboxAvailable;
  const localCheck = providerCheck as LocalCheck | null | undefined;
  const exe = params.executablePath ?? localCheck?.[localCliPath];
  const session = sessionCheck(provider,localCheck,exe);
  const restricted = session?.verified === true;
  const proposalOnlySupported = restricted;
  const toolRestrictionsVerified = restricted;
  const credentialIsolationVerified = restricted;
  const workspaceContainmentVerified = restricted && sandboxAvailable && params.workspaceAuthorized === true;
  const structuredProposalValidationSupported = true;

  const cliProbe =
    params.cliProbeOverride ??
    probeProviderCliCapabilities({
      provider,
      executablePath: installed && !providerCheck?.manuallyDisconnected
        ? params.executablePath ?? localCheck?.[localCliPath] ?? null : null,
      version,
      configDigest: params.configDigest
    });

  const inspected = installed && cliProbe.helpInspected === true && Boolean(cliProbe.flags);
  const windowsTerminalSandboxSupported = inspected && provider === 'antigravity' &&
    cliProbe.windows24H2OrLater && cliProbe.flags.hasWindowsTerminalSandbox;
  const structuredOutputSupported = restricted || (inspected && cliProbe.flags.hasStructuredSchema);
  const interactiveMcpSupported = installed && authenticated && mcpReachable &&
    providerCheck?.connected === true && !providerCheck.manuallyDisconnected;

  const productionExecutionSupported =
    interactiveMcpSupported && providerCheck?.executionReady === true &&
    structuredOutputSupported &&
    params.workspaceAuthorized === true &&
    proposalOnlySupported &&
    toolRestrictionsVerified &&
    credentialIsolationVerified &&
    workspaceContainmentVerified &&
    sandboxAvailable;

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
    failureReason = session?.failureReason ??
      'A restricted provider session and Windows AppContainer are required. Run Check Readiness for this task.';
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
        executablePath: cliProbe.executablePath,
        inspected,
        flags: cliProbe.flags,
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

