import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { SERVICE_VERSION } from '../common/config.js';
import { tryResolveAntigravityExecutable } from '../bridge/real-engine-adapters.js';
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

const __coreDirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_DIST_ROOT = path.resolve(__coreDirname, '..');
const PHASE2_PROJECT_ROOT = path.resolve(__coreDirname, '..', '..', '..');

export interface ExecutionReadinessResult {
  ok: boolean;
  missingProviders: ProviderName[];
  manuallyDisconnectedProviders: ProviderName[];
  authExpiredProviders: ProviderName[];
  message: string;
  technicalDetails: string;
  checks: {
    chatgpt: ProviderVerificationResult;
    antigravity: ProviderVerificationResult;
  };
}

export class ConnectionManager {
  private readonly stateManager: StateManager;
  private readonly eventManager: EventManager;
  private readonly env: Record<string, string | undefined>;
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
    verifyProviderOverride?: (
      provider: ProviderName,
      userId: string
    ) => Promise<ProviderVerificationResult>;
  }) {
    this.stateManager = options.stateManager;
    this.eventManager = options.eventManager;
    this.env = options.env;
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
    const techParts: string[] = [];

    const classifyProvider = (key: ProviderName, res: ProviderVerificationResult) => {
      if (res.ok && res.connected && !res.manuallyDisconnected) return;
      missingProviders.push(key);
      if (res.manuallyDisconnected) {
        manuallyDisconnectedProviders.push(key);
      }
      const statusLower = String(res.status ?? '').toLowerCase();
      const errLower = String(res.error ?? '').toLowerCase();
      if (
        !res.manuallyDisconnected &&
        (statusLower.includes('auth') ||
          errLower.includes('logged in') ||
          errLower.includes('authenticated') ||
          errLower.includes('expired') ||
          errLower.includes('codex login'))
      ) {
        authExpiredProviders.push(key);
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

    if (cgAuth && agAuth) {
      message =
        'ChatGPT and Google Antigravity authentication has expired. Please sign in again and reconnect to continue.';
    } else if (cgAuth && agDown) {
      message =
        'ChatGPT authentication has expired and Google Antigravity is disconnected. Please sign in again and reconnect to continue.';
    } else if (agAuth && cgDown) {
      message =
        'Google Antigravity authentication has expired and ChatGPT is disconnected. Please sign in again and reconnect to continue.';
    } else if (cgAuth) {
      message = 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.';
    } else if (agAuth) {
      message = 'Google Antigravity authentication has expired. Please sign in again and reconnect to continue.';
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
    const isAuthIssue =
      !res.connected &&
      (statusLower.includes('auth') ||
        errLower.includes('logged in') ||
        errLower.includes('authenticated') ||
        errLower.includes('expired') ||
        errLower.includes('codex login'));

    const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
    const rawDetail = res.technicalDetails || res.error || '';
    const friendlyError =
      res.ok && res.connected
        ? ''
        : isAuthIssue
          ? provider === 'chatgpt'
            ? 'ChatGPT authentication has expired. Please sign in to Codex and reconnect to continue.'
            : 'Google Antigravity authentication has expired. Please sign in again and reconnect to continue.'
          : `${label} is disconnected. Please reconnect to continue your project.`;

    const formatted: ProviderVerificationResult = {
      ...res,
      manuallyDisconnected: false,
      error: friendlyError,
      technicalDetails: rawDetail,
      checks: {
        ...(res.checks ?? {}),
        manualConnectionEnabled: true
      }
    };
    if (formatted.ok && formatted.connected && !this.verifyProviderOverride) {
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
        manuallyDisconnected: false,
        status: formatted.status
      }
    });
    return formatted;
  }

  private async pingMcpRoleServer(
    serverEntry: string
  ): Promise<{ reachable: boolean; version: string; error: string }> {
    const transport = new StdioClientTransport({
      command: process.execPath,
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
          return spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', exe, ...args], {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true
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

      const codexConfigPath = path.join(os.homedir(), '.codex', 'config.toml');
      const configHasMcp =
        fs.existsSync(codexConfigPath) &&
        /\[mcp_servers\.devbridge_chatgpt\]/.test(fs.readFileSync(codexConfigPath, 'utf8'));
      const chatgptBundlePath = path.join(
        PHASE2_PROJECT_ROOT,
        'plugins',
        'chatgpt',
        'server',
        'devbridge-chatgpt.mjs'
      );
      const legacyChatgptBundlePath = path.join(
        PHASE2_PROJECT_ROOT,
        'plugins',
        'chatgpt-automation',
        'server',
        'devbridge-chatgpt.mjs'
      );
      const chatgptDistEntry = path.join(PHASE2_DIST_ROOT, 'mcp', 'chatgpt-server.js');
      const hasServerBundle =
        fs.existsSync(chatgptBundlePath) ||
        fs.existsSync(legacyChatgptBundlePath) ||
        fs.existsSync(chatgptDistEntry);
      const mcpInstalled = configHasMcp && hasServerBundle;
      let mcpReachable = false;
      let pingError = '';
      if (mcpInstalled && fs.existsSync(chatgptDistEntry)) {
        const ping = await this.pingMcpRoleServer(chatgptDistEntry);
        mcpReachable = ping.reachable;
        pingError = ping.error;
      } else {
        mcpReachable = mcpInstalled;
      }

      const connected = codexInstalled && codexAuthenticated && mcpInstalled && mcpReachable;
      const error = !codexInstalled
        ? 'Codex CLI (codex.exe) was not found. Install OpenAI Codex or set CODEX_CLI_PATH.'
        : !codexAuthenticated
          ? `Codex CLI is not authenticated (${authDetail}). Run: codex login`
          : !mcpInstalled
            ? 'devbridge_chatgpt MCP v0.2.2 is missing from ~/.codex/config.toml or plugin build.'
            : !mcpReachable
              ? `ChatGPT MCP v${SERVICE_VERSION} ping failed: ${pingError || 'no response'}`
              : '';

      return {
        ok: connected,
        provider: 'chatgpt',
        connected,
        status: connected
          ? 'Connected'
          : !codexAuthenticated && codexInstalled
            ? 'Auth Required'
            : 'Disconnected',
        version: `${codexVersion} · MCP v${SERVICE_VERSION}`,
        error,
        checks: {
          backendHealthy: true,
          codexInstalled,
          codexSource,
          codexAuthenticated,
          authReason,
          mcpInstalled,
          mcpReachable
        }
      };
    }

    // Antigravity verification: distinguish IDE/CLI installation, MCP availability, and auth state
    const agServerEntry = path.join(PHASE2_DIST_ROOT, 'mcp', 'antigravity-server.js');
    const mcpInstalled = fs.existsSync(agServerEntry);
    let mcpReachable = false;
    let mcpVersion = SERVICE_VERSION;
    let pingError = '';

    if (mcpInstalled) {
      const ping = await this.pingMcpRoleServer(agServerEntry);
      mcpReachable = ping.reachable;
      mcpVersion = ping.version;
      pingError = ping.error;
    }

    const geminiRoot = path.join(os.homedir(), '.gemini');
    const agHomeDir = path.join(geminiRoot, 'antigravity');
    const agyLookup = tryResolveAntigravityExecutable();
    const cliInstalled = Boolean(agyLookup.found && agyLookup.path && fs.existsSync(agyLookup.path));
    const ideDetected = fs.existsSync(agHomeDir);
    const hasNonEmptyFile = (filePath: string) => {
      try {
        return fs.existsSync(filePath) && fs.statSync(filePath).size > 2;
      } catch {
        return false;
      }
    };
    const authArtifactDetected =
      hasNonEmptyFile(path.join(geminiRoot, 'oauth_creds.json')) ||
      hasNonEmptyFile(path.join(agHomeDir, 'auth.json'));
    const authStatus: 'verified' | 'unverified' | 'missing' =
      !ideDetected && !cliInstalled ? 'missing' : authArtifactDetected ? 'unverified' : 'missing';
    const authorizedWorkspaces = Object.keys(this.stateManager.readUserWorkspaces(userId)).length;
    const connected = mcpInstalled && mcpReachable && ideDetected && cliInstalled;
    const error = !mcpInstalled
      ? 'Antigravity MCP server build missing (phase2/dist/src/mcp/antigravity-server.js). Run: npm run build'
      : !mcpReachable
        ? `Antigravity MCP v${mcpVersion} ping failed: ${pingError || 'no response'}`
        : !cliInstalled
          ? 'Antigravity CLI (agy) was not found in ~/.gemini/bin or DEVBRIDGE_AGY_PATH.'
          : !ideDetected
            ? 'Google Antigravity IDE directory (~/.gemini/antigravity) was not detected on this device.'
            : '';

    return {
      ok: connected,
      provider: 'antigravity',
      connected,
      status: connected ? 'Connected' : mcpReachable ? 'IDE Not Detected' : 'Disconnected',
      version: `Antigravity MCP v${mcpVersion}`,
      error,
      checks: {
        backendHealthy: true,
        mcpInstalled,
        mcpAvailable: mcpInstalled && mcpReachable,
        mcpReachable,
        cliInstalled,
        ideDetected,
        authStatus,
        authVerified: false,
        authorizedWorkspaces: String(authorizedWorkspaces)
      }
    };
  }
}

