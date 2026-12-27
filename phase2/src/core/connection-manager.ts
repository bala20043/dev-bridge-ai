import { oauthSettings } from '../runtime/restricted-session.js';
import { localCliPath } from './provider-capabilities.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SERVICE_VERSION } from '../common/config.js';
import { tryResolveAntigravityExecutable } from '../bridge/real-engine-adapters.js';
import { checkCodexMcpConfig, resolveRuntimePaths } from '../runtime/runtime-paths.js';
import {
  evaluateCodexLoginStatus,
  tryResolveCodexExecutable
} from '../watcher/codex-exec-helper.js';
import type { EventManager } from './event-manager.js';
import type { StateManager } from './state-manager.js';
import type {
  ProviderName,
  ProviderVerificationResult,
  UserConnectionPreferences
} from './types.js';

export interface ExecutionReadinessResult {
  ok: boolean;
  missingProviders: ProviderName[];
  manuallyDisconnectedProviders: ProviderName[];
  authExpiredProviders: ProviderName[];
  authUnverifiedProviders: ProviderName[];
  message: string;
  technicalDetails: string;
  checks: {
    chatgpt: ProviderVerificationResult;
    antigravity: ProviderVerificationResult;
  };
}

export interface AntigravityAuthEvaluation {
  authStatus: 'verified' | 'unverified' | 'missing';
  authVerified: boolean;
  reason: string;
  detail: string;
}

const UNSUPPORTED_FLAG_RE =
  /unknown (?:flag|option|command)|unrecognized (?:flag|option|argument)|invalid (?:flag|option)|flag provided but not defined|no such command/i;
const SIGNED_OUT_TEXT_RE =
  /\b(?:not signed in|not logged in|signed out|logged out|unauthenticated|authentication required|please sign in)\b/i;

/**
 * Evaluates non-interactive `agy login --status` exit code and output.
 * Per official Google Antigravity CLI reference (`agy login --help`):
 *   - Exit code 0: signed in (verified) unless output explicitly contradicts it.
 *   - Exit code 1: signed out (missing) unless output reports an unsupported flag.
 *   - Timeout, spawn failure, unsupported flag, or other exit codes: unverified.
 */
export function evaluateAntigravityLoginStatus(
  exitCode: number | null,
  stdout: string | null | undefined,
  stderr: string | null | undefined,
  error?: { code?: string; message?: string } | null
): AntigravityAuthEvaluation {
  if (error?.code === 'ETIMEDOUT') {
    return {
      authStatus: 'unverified',
      authVerified: false,
      reason: 'AUTH_CHECK_TIMEOUT',
      detail: 'Antigravity authentication check timed out before completing.'
    };
  }
  if (error) {
    return {
      authStatus: 'unverified',
      authVerified: false,
      reason: 'AUTH_CHECK_FAILED',
      detail: `Antigravity authentication check failed: ${error.message || error.code || 'unknown error'}`
    };
  }
  const combined = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim();
  if (UNSUPPORTED_FLAG_RE.test(combined)) {
    return {
      authStatus: 'unverified',
      authVerified: false,
      reason: 'AUTH_STATUS_UNSUPPORTED',
      detail: 'Installed Antigravity CLI does not support "agy login --status". Upgrade Google Antigravity CLI to enable automatic sign-in verification.'
    };
  }
  if (exitCode === 0) {
    if (SIGNED_OUT_TEXT_RE.test(combined)) {
      return {
        authStatus: 'missing',
        authVerified: false,
        reason: 'CONTRADICTORY_SIGNED_OUT_TEXT',
        detail: 'Antigravity CLI reported signed-out status despite exit code 0.'
      };
    }
    return {
      authStatus: 'verified',
      authVerified: true,
      reason: 'AUTHENTICATED',
      detail: combined || 'Signed in (verified via agy login --status).'
    };
  }
  if (exitCode === 1) {
    return {
      authStatus: 'missing',
      authVerified: false,
      reason: 'NOT_SIGNED_IN',
      detail: combined || 'Not signed in to Google Antigravity.'
    };
  }
  return {
    authStatus: 'unverified',
    authVerified: false,
    reason: 'INCONCLUSIVE_EXIT_CODE',
    detail: combined || `Antigravity authentication check exited with code ${String(exitCode)}.`
  };
}

export class ConnectionManager {
  private readonly stateManager: StateManager;
  private readonly eventManager: EventManager;
  private readonly env: Record<string, string | undefined>;
  private readonly antigravityAuthTimeoutMs: number;
  private readonly verifyProviderOverride?: (
    provider: ProviderName,
    userId: string
  ) => Promise<ProviderVerificationResult>;
  private readonly liveProviderCache = new Map<
    string,
    { checkedAtMs: number; result: ProviderVerificationResult }
  >();

  public constructor(options: {
    stateManager: StateManager;
    eventManager: EventManager;
    env: Record<string, string | undefined>;
    antigravityAuthTimeoutMs?: number;
    verifyProviderOverride?: (
      provider: ProviderName,
      userId: string
    ) => Promise<ProviderVerificationResult>;
  }) {
    this.stateManager = options.stateManager;
    this.eventManager = options.eventManager;
    this.env = options.env;
    this.antigravityAuthTimeoutMs = Math.max(200, options.antigravityAuthTimeoutMs ?? 8000);
    this.verifyProviderOverride = options.verifyProviderOverride;
  }

  public getPreferences(userId: string): UserConnectionPreferences {
    return this.stateManager.readUserConnectionPrefs(userId);
  }

  public hasManualDisconnect(userId: string): boolean {
    return this.stateManager.hasManualDisconnect(userId);
  }

  public setManualDisconnect(
    userId: string,
    provider: ProviderName,
    manuallyDisconnected: boolean
  ): UserConnectionPreferences {
    const prefs = this.stateManager.setProviderManualDisconnect(
      userId,
      provider,
      manuallyDisconnected
    );
    this.liveProviderCache.delete(`${userId}:${provider}`);
    this.eventManager.emit({
      type: 'connection.changed',
      userId,
      payload: { provider, manuallyDisconnected, status: manuallyDisconnected ? 'Disconnected' : 'Checking' }
    });
    return prefs;
  }

  public async checkExecutionReadiness(
    userId: string,
    options: { maxLiveCacheMs?: number } = {}
  ): Promise<ExecutionReadinessResult> {
    const [chatgpt, antigravity] = await Promise.all([
      this.verifyProviderRespectingPreference('chatgpt', userId, {
        explicitConnect: false,
        maxLiveCacheMs: options.maxLiveCacheMs
      }),
      this.verifyProviderRespectingPreference('antigravity', userId, {
        explicitConnect: false,
        maxLiveCacheMs: options.maxLiveCacheMs
      })
    ]);
    const missingProviders: ProviderName[] = [];
    const manuallyDisconnectedProviders: ProviderName[] = [];
    const authExpiredProviders: ProviderName[] = [];
    const authUnverifiedProviders: ProviderName[] = [];
    const techParts: string[] = [];

    const classifyProvider = (key: ProviderName, res: ProviderVerificationResult) => {
      if (res.ok && res.connected && res.executionReady !== false && !res.manuallyDisconnected) {
        return;
      }
      missingProviders.push(key);
      if (res.manuallyDisconnected) {
        manuallyDisconnectedProviders.push(key);
      }
      const statusLower = String(res.status ?? '').toLowerCase();
      const errLower = String(res.error ?? '').toLowerCase();
      const effectiveAuth =
        res.authStatus ??
        (typeof res.checks?.authStatus === 'string'
          ? (res.checks.authStatus as 'verified' | 'unverified' | 'missing')
          : undefined);

      if (!res.manuallyDisconnected) {
        if (effectiveAuth === 'unverified' || statusLower.includes('unverified')) {
          authUnverifiedProviders.push(key);
        } else if (
          effectiveAuth === 'missing' ||
          statusLower.includes('auth') ||
          errLower.includes('logged in') ||
          errLower.includes('authenticated') ||
          errLower.includes('expired') ||
          errLower.includes('sign in') ||
          errLower.includes('codex login')
        ) {
          authExpiredProviders.push(key);
        }
      }
      const rawTech = res.technicalDetails || res.error || res.status || 'Disconnected';
      techParts.push(`${key === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'}: ${rawTech}`);
    };

    classifyProvider('chatgpt', chatgpt);
    classifyProvider('antigravity', antigravity);

    let message = 'Both ChatGPT and Google Antigravity are connected and ready.';
    const cgDown = missingProviders.includes('chatgpt');
    const agDown = missingProviders.includes('antigravity');
    const cgAuth = authExpiredProviders.includes('chatgpt');
    const agAuth = authExpiredProviders.includes('antigravity');
    const agUnverified = authUnverifiedProviders.includes('antigravity');
    const cgUnverified = authUnverifiedProviders.includes('chatgpt');

    if (cgAuth && agAuth) {
      message =
        'ChatGPT and Google Antigravity authentication is missing or expired. Please sign in to both apps and reconnect to continue.';
    } else if (cgAuth && agDown) {
      message =
        'ChatGPT authentication is missing or expired and Google Antigravity is not ready. Please sign in and reconnect to continue.';
    } else if (agAuth && cgDown) {
      message =
        'Google Antigravity authentication is missing and ChatGPT is not ready. Please sign in and reconnect to continue.';
    } else if (cgAuth) {
      message = 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.';
    } else if (agAuth) {
      message = 'Please sign in to Google Antigravity and reconnect to continue.';
    } else if (cgUnverified || agUnverified) {
      message =
        'One or more AI providers are installed, but authentication could not be verified offline. Open the AI app to confirm sign-in, then select Check Again.';
    } else if (cgDown && agDown) {
      message = 'Both AI applications are disconnected. Please reconnect them to continue.';
    } else if (cgDown) {
      message = 'ChatGPT is disconnected. Please reconnect to continue your project.';
    } else if (agDown) {
      message = 'Google Antigravity is disconnected. Please reconnect to continue your project.';
    }

    return {
      ok: missingProviders.length === 0,
      missingProviders,
      manuallyDisconnectedProviders,
      authExpiredProviders,
      authUnverifiedProviders,
      message,
      technicalDetails: techParts.join(' | '),
      checks: { chatgpt, antigravity }
    };
  }

  public async verifyProviderRespectingPreference(
    provider: ProviderName,
    userId: string,
    options: { explicitConnect?: boolean; maxLiveCacheMs?: number } = {}
  ): Promise<ProviderVerificationResult> {
    if (options.explicitConnect === true) {
      this.setManualDisconnect(userId, provider, false);
    }
    const prefs = this.stateManager.readUserConnectionPrefs(userId);
    if (prefs[provider].manuallyDisconnected && options.explicitConnect !== true) {
      const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
      return {
        ok: false,
        provider,
        connected: false,
        manuallyDisconnected: true,
        executionReady: false,
        status: 'Disconnected',
        version: 'Paused by user',
        error: `${label} is disconnected. Please reconnect to continue your project.`,
        technicalDetails: `User manually disconnected ${label} at ${prefs[provider].updatedAt}. Passive checks will not auto-reconnect it.`,
        checks: {
          backendHealthy: true,
          manualConnectionEnabled: false
        }
      };
    }

    const cacheKey = `${userId}:${provider}`;
    if (
      options.explicitConnect !== true &&
      !this.verifyProviderOverride &&
      typeof options.maxLiveCacheMs === 'number' &&
      options.maxLiveCacheMs > 0
    ) {
      const cached = this.liveProviderCache.get(cacheKey);
      if (
        cached &&
        cached.result.ok &&
        cached.result.connected &&
        cached.result.executionReady !== false &&
        Date.now() - cached.checkedAtMs <= options.maxLiveCacheMs
      ) {
        return cached.result;
      }
    }

    const res = this.verifyProviderOverride
      ? await this.verifyProviderOverride(provider, userId)
      : await this.verifyProviderLive(provider, userId);

    const statusLower = String(res.status ?? '').toLowerCase();
    const errLower = String(res.error ?? '').toLowerCase();
    const effectiveAuth =
      res.authStatus ??
      (typeof res.checks?.authStatus === 'string'
        ? (res.checks.authStatus as 'verified' | 'unverified' | 'missing')
        : undefined);
    const isUnverified = effectiveAuth === 'unverified' || statusLower.includes('unverified');
    const isAuthIssue =
      !res.connected &&
      !isUnverified &&
      (effectiveAuth === 'missing' ||
        statusLower.includes('auth') ||
        errLower.includes('logged in') ||
        errLower.includes('authenticated') ||
        errLower.includes('expired') ||
        errLower.includes('sign in') ||
        errLower.includes('codex login'));

    const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
    const rawDetail = res.technicalDetails || res.error || '';
    const friendlyError =
      res.ok && res.connected && res.executionReady !== false
        ? ''
        : isUnverified
          ? `${label} is installed, but authentication could not be verified offline. Open ${label} to confirm you are signed in, then select Check Again.`
          : isAuthIssue
            ? provider === 'chatgpt'
              ? 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.'
              : 'Please sign in to Google Antigravity and reconnect to continue.'
            : `${label} is disconnected. Please reconnect to continue your project.`;

    const formatted: ProviderVerificationResult = {
      ...res,
      manuallyDisconnected: false,
      executionReady:
        res.executionReady !== undefined
          ? res.executionReady
          : Boolean(res.ok && res.connected),
      error: friendlyError,
      technicalDetails: rawDetail,
      checks: {
        ...(res.checks ?? {}),
        manualConnectionEnabled: true
      }
    };
    if (
      formatted.ok &&
      formatted.connected &&
      formatted.executionReady !== false &&
      !this.verifyProviderOverride
    ) {
      this.liveProviderCache.set(cacheKey, { checkedAtMs: Date.now(), result: formatted });
    } else {
      this.liveProviderCache.delete(cacheKey);
    }
    this.eventManager.emit({
      type: 'connection.changed',
      userId,
      payload: {
        provider,
        connected: formatted.connected,
        executionReady: formatted.executionReady,
        authStatus: formatted.authStatus ?? null,
        manuallyDisconnected: false,
        status: formatted.status
      }
    });
    return formatted;
  }

  private async pingMcpRoleServer(
    nodeExecutable: string,
    serverEntry: string
  ): Promise<{ reachable: boolean; version: string; error: string }> {
    const transport = new StdioClientTransport({
      command: nodeExecutable,
      args: [serverEntry],
      env: { ...this.env } as Record<string, string>,
      stderr: 'pipe'
    });
    const client = new Client(
      { name: 'devbridge-core-verify', version: SERVICE_VERSION },
      { capabilities: {} }
    );
    try {
      await client.connect(transport);
      const pingRes = (await client.callTool({
        name: 'devbridge_ping',
        arguments: { note: 'core-verify' }
      })) as { isError?: boolean; structuredContent?: { server_version?: string } };
      return {
        reachable: !pingRes.isError,
        version: pingRes.structuredContent?.server_version ?? SERVICE_VERSION,
        error: ''
      };
    } catch (err) {
      return {
        reachable: false,
        version: SERVICE_VERSION,
        error: err instanceof Error ? err.message : String(err)
      };
    } finally {
      await client.close().catch(() => {});
    }
  }

  private async verifyProviderLive(
    provider: ProviderName,
    userId: string
  ): Promise<ProviderVerificationResult> {
    const runtimePaths = resolveRuntimePaths({ env: this.env });
    const homeDir = this.env.USERPROFILE || this.env.HOME || os.homedir();

    if (provider === 'chatgpt') {
      let codexExe = '';
      let codexInstalled = false;
      let codexSource = 'missing';
      let codexVersion = 'Not found';
      let codexAuthenticated = false;
      let authDetail = 'Not logged in';
      let authReason = 'UNAUTHENTICATED_TEXT';

      try {
        const lookup = tryResolveCodexExecutable({ env: this.env });
        codexExe = lookup.path ?? '';
        codexSource = lookup.source;
        codexInstalled = Boolean(lookup.found && codexExe && fs.existsSync(codexExe));
      } catch {
        codexInstalled = false;
      }

      const spawnCli = (exe: string, args: string[]) => {
        if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(exe)) {
          const quotedCmd = [`"${exe}"`, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' ');
          return spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `"${quotedCmd}"`], {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true,
            windowsVerbatimArguments: true
          });
        }
        return spawnSync(exe, args, {
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true
        });
      };

      if (codexInstalled) {
        const verRes = spawnCli(codexExe, ['--version']);
        codexVersion =
          verRes.status === 0 && (verRes.stdout ?? '').trim()
            ? String(verRes.stdout).trim()
            : 'Installed (version check failed)';

        const loginRes = spawnCli(codexExe, ['login', 'status']);
        const loginEval = evaluateCodexLoginStatus(loginRes.status, loginRes.stdout, loginRes.stderr);
        codexAuthenticated = loginEval.authenticated;
        authDetail = loginEval.detail;
        authReason = loginEval.reason;
      }

      // Authoritative MCP server discovery supporting BOTH installed and dev layouts
      const expectedChatgptPaths =
        runtimePaths.layout === 'installed'
          ? [runtimePaths.chatgptMcpEntry]
          : [runtimePaths.chatgptMcpEntry, ...runtimePaths.pluginChatgptBundles];
      const codexConfigCheck = checkCodexMcpConfig({
        env: this.env,
        expectedServerPaths: expectedChatgptPaths
      });
      const mcpBundlePresent =
        runtimePaths.chatgptMcpExists ||
        runtimePaths.pluginChatgptBundles.some((p) => fs.existsSync(p));
      const mcpInstalled = mcpBundlePresent && codexConfigCheck.status === 'ok';

      let mcpReachable = false;
      let mcpVersion = SERVICE_VERSION;
      let pingError = '';
      if (runtimePaths.chatgptMcpExists) {
        const ping = await this.pingMcpRoleServer(
          runtimePaths.nodeExecutable,
          runtimePaths.chatgptMcpEntry
        );
        mcpReachable = ping.reachable;
        mcpVersion = ping.version;
        pingError = ping.error;
      } else {
        pingError = `ChatGPT MCP server entry not found at ${runtimePaths.chatgptMcpEntry}`;
      }

      const authStatus: 'verified' | 'unverified' | 'missing' = codexAuthenticated
        ? 'verified'
        : 'missing';
      const executionReady =
        codexInstalled && codexAuthenticated && mcpInstalled && mcpReachable;
      const connected = executionReady;

      const status = connected
        ? 'Connected'
        : !codexInstalled
          ? 'Setup Required'
          : !codexAuthenticated
            ? 'Auth Required'
            : !mcpInstalled
              ? 'Setup Required'
              : 'Disconnected';

      const error = !codexInstalled
        ? 'Codex CLI was not found. Install OpenAI Codex or set CODEX_CLI_PATH.'
        : !codexAuthenticated
          ? `Codex CLI is not authenticated (${authDetail}). Run: codex login`
          : codexConfigCheck.status === 'missing_config' || codexConfigCheck.status === 'missing_section'
            ? 'devbridge_chatgpt MCP server is missing from ~/.codex/config.toml. Run Repair Setup to configure it.'
            : codexConfigCheck.status === 'missing_target'
              ? `Codex MCP config points to a missing server (${codexConfigCheck.configuredServerPath}). Run Repair Setup.`
              : codexConfigCheck.status === 'mismatch'
                ? `Codex MCP config points to a different server (${codexConfigCheck.configuredServerPath}) instead of ${runtimePaths.chatgptMcpEntry}. Run Repair Setup.`
                : !mcpBundlePresent
                  ? `ChatGPT MCP server bundle missing (${runtimePaths.chatgptMcpEntry}).`
                  : !mcpReachable
                    ? `ChatGPT MCP v${mcpVersion} ping failed: ${pingError || 'no response'}`
                    : '';

      return {
        ok: connected,
        provider: 'chatgpt',
        connected,
        ...{ [localCliPath]: codexExe },
        installed: codexInstalled,
        mcpInstalled,
        mcpReachable,
        authStatus,
        authVerified: codexAuthenticated,
        executionReady,
        status,
        version: `${codexVersion} · MCP v${mcpVersion}`,
        error,
        technicalDetails: error,
        checks: {
          backendHealthy: true,
          runtimeLayout: runtimePaths.layout,
          codexInstalled,
          codexSource,
          codexAuthenticated,
          authStatus,
          authVerified: codexAuthenticated,
          authReason,
          mcpInstalled,
          mcpReachable,
          codexMcpConfigStatus: codexConfigCheck.status,
          executionReady
        }
      };
    }

    // Antigravity verification: strictly separate installation, MCP reachability, auth status, and execution readiness!
    const mcpInstalled = runtimePaths.antigravityMcpExists;
    let mcpReachable = false;
    let mcpVersion = SERVICE_VERSION;
    let pingError = '';

    if (mcpInstalled) {
      const ping = await this.pingMcpRoleServer(
        runtimePaths.nodeExecutable,
        runtimePaths.antigravityMcpEntry
      );
      mcpReachable = ping.reachable;
      mcpVersion = ping.version;
      pingError = ping.error;
    } else {
      pingError = `Antigravity MCP server entry not found at ${runtimePaths.antigravityMcpEntry}`;
    }

    const geminiRoot = path.join(homeDir, '.gemini');
    const agHomeDir = path.join(geminiRoot, 'antigravity');
    const agyLookup = tryResolveAntigravityExecutable(this.env.DEVBRIDGE_AGY_PATH);
    const agyExe = agyLookup.path ?? '';
    const cliInstalled = Boolean(agyLookup.found && agyExe && fs.existsSync(agyExe));
    const ideDetected = fs.existsSync(agHomeDir);
    const installed = cliInstalled && ideDetected;

    let authEval: AntigravityAuthEvaluation;
    if (!cliInstalled) {
      authEval = {
        authStatus: 'missing',
        authVerified: false,
        reason: 'CLI_MISSING',
        detail: 'Antigravity CLI (agy) was not found in ~/.gemini/bin or DEVBRIDGE_AGY_PATH.'
      };
    } else {
      const envForCli = { ...process.env, ...this.env } as NodeJS.ProcessEnv;
      for (const key of Object.keys(envForCli)) {
        if (/^(GEMINI_API_KEY|GOOGLE_API_KEY)$/i.test(key)) delete envForCli[key];
      }
      const statusRes =
        process.platform === 'win32' && /\.(cmd|bat)$/i.test(agyExe)
          ? spawnSync(
              process.env.COMSPEC || 'cmd.exe',
              ['/d', '/s', '/c', `""${agyExe}" login --status"`],
              {
                encoding: 'utf8',
                timeout: this.antigravityAuthTimeoutMs,
                windowsHide: true,
                windowsVerbatimArguments: true,
                env: envForCli
              }
            )
          : spawnSync(agyExe, ['login', '--status', '--settings', oauthSettings], {
              encoding: 'utf8',
              timeout: this.antigravityAuthTimeoutMs,
              windowsHide: true,
              env: envForCli
            });
      authEval = evaluateAntigravityLoginStatus(
        statusRes.status,
        statusRes.stdout,
        statusRes.stderr,
        statusRes.error as { code?: string; message?: string } | undefined
      );
    }

    const authStatus = authEval.authStatus;
    const authVerified = authEval.authVerified;
    const executionReady =
      installed && mcpInstalled && mcpReachable && authStatus === 'verified' && authVerified;
    const connected = executionReady;
    const authorizedWorkspaces = Object.keys(this.stateManager.readUserWorkspaces(userId)).length;

    const status = connected
      ? 'Connected'
      : !mcpInstalled || !mcpReachable
        ? 'Disconnected'
        : !installed
          ? 'Setup Required'
          : authStatus === 'missing'
            ? 'Auth Required'
            : 'Auth Unverified';

    const error = connected
      ? ''
      : !mcpInstalled
        ? `Antigravity MCP server missing at ${runtimePaths.antigravityMcpEntry}.`
        : !mcpReachable
          ? `Antigravity MCP v${mcpVersion} ping failed: ${pingError || 'no response'}`
          : !cliInstalled
            ? 'Antigravity CLI (agy) was not found in ~/.gemini/bin or DEVBRIDGE_AGY_PATH.'
            : !ideDetected
              ? 'Google Antigravity IDE directory (~/.gemini/antigravity) was not detected on this device.'
              : authStatus === 'missing'
                ? 'Please sign in to Google Antigravity and reconnect to continue.'
                : authEval.detail;

    return {
      ok: connected,
      provider: 'antigravity',
      connected,
      installed,
      mcpInstalled,
      mcpReachable,
      authStatus,
      authVerified,
      executionReady,
      status,
      ...{ [localCliPath]: agyExe },
      version: `Antigravity MCP v${mcpVersion}`,
      error,
      technicalDetails: connected ? '' : authEval.detail || error,
      checks: {
        backendHealthy: true,
        runtimeLayout: runtimePaths.layout,
        mcpInstalled,
        mcpAvailable: mcpInstalled && mcpReachable,
        mcpReachable,
        cliInstalled,
        ideDetected,
        installed,
        authStatus,
        authVerified,
        authReason: authEval.reason,
        executionReady,
        authorizedWorkspaces: String(authorizedWorkspaces)
      }
    };
  }
}
