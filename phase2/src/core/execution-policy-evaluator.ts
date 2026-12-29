import type { ProviderName } from './types.js';

export type ExecutionUiStatus =
  | 'Signed In'
  | 'MCP Connected'
  | 'Interactive Coding Available'
  | 'Secure Automatic Coding Available'
  | 'Automatic Coding Blocked'
  | 'Verification Only Available';

export interface ExecutionCapabilities11 {
  /** 1. Provider application/CLI is installed on this host. */
  applicationInstalled: boolean;
  /** 2. Existing user account login (Google OAuth / ChatGPT) is verified. */
  accountAuthenticated: boolean;
  /** 3. DevBridge MCP server is configured and reachable. */
  mcpConnected: boolean;
  /** 4. A fresh restricted provider session handshake succeeded. */
  providerSessionAvailable: boolean;
  /** 5. Effective tool restrictions are verified before project input is sent. */
  effectiveToolRestrictionsVerified: boolean;
  /** 6. Credential isolation from model-controlled tools is independently verified. */
  credentialProtectionVerified: boolean;
  /** 7. Approved workspace + Windows AppContainer isolation are verified. */
  workspaceIsolationVerified: boolean;
  /** 8. Proposal-only structured JSON generation is authorized. */
  proposalGenerationAvailable: boolean;
  /** 9. Unattended secure automatic execution is authorized. */
  secureAutomaticExecutionAvailable: boolean;
  /** 10. Interactive coding with user approval is available. */
  interactiveExecutionAvailable: boolean;
  /** 11. Free verification-only execution inside AppContainer is available. */
  verificationOnlyAvailable: boolean;
}

export interface ExecutionPolicyEvaluationInput {
  provider: ProviderName | 'none';
  requiresLiveProvider: boolean;
  isDevelopmentMode: boolean;
  installed: boolean;
  authenticated: boolean;
  mcpConfigured: boolean;
  mcpReachable: boolean;
  manuallyDisconnected: boolean;
  sessionHandshakeVerified: boolean;
  /** True only when a trusted runtime pre-execution check proved tools cannot execute. */
  effectiveToolRestrictionsProven: boolean;
  /** True only when a trusted runtime check proved host/worker credentials cannot be read. */
  credentialIsolationProven: boolean;
  /** True when the session inherits global privileged presets (e.g. Turbo / broad Allow). */
  inheritsGlobalPrivilegedPreset?: boolean;
  /** True when an advertised non-empty tool catalog lacks equivalent pre-execution enforcement proof. */
  hasUnenforcedAdvertisedTools?: boolean;
  /** Optional count of advertised tools (diagnostic only — never an allow exception). */
  advertisedToolCount?: number;
  sandboxAvailable: boolean;
  workspaceAuthorized: boolean;
  workspaceBindingMismatch: boolean;
  verificationOnlyCandidate: boolean;
  allCoreGuardsReady: boolean;
}

export interface ExecutionPolicyEvaluationResult {
  capabilities: ExecutionCapabilities11;
  uiStatuses: ExecutionUiStatus[];
  primaryBlockingCode: string | null;
  primaryBlockingReason: string | null;
  correctiveAction: string | null;
}

/**
 * Single authoritative, fail-closed 11-capability execution-policy evaluator.
 *
 * Rules enforced:
 * - Never infers tool restrictions, credential isolation, or automatic readiness from
 *   login success, MCP reachability, or a single handshake flag.
 * - Never grants an exception for a specific advertised tool count (e.g. 60 tools).
 * - Never allows inherited global privileged presets (e.g. Turbo) to satisfy
 *   credential isolation or unattended automatic execution.
 * - Keeps interactive coding and free verification-only execution cleanly separated
 *   from blocked unattended automatic coding.
 */
export function evaluateExecutionPolicy11(
  input: ExecutionPolicyEvaluationInput
): ExecutionPolicyEvaluationResult {
  const applicationInstalled = input.requiresLiveProvider ? input.installed === true : true;
  const accountAuthenticated = input.requiresLiveProvider
    ? applicationInstalled && input.authenticated === true
    : true;
  const mcpConnected = input.requiresLiveProvider
    ? input.mcpConfigured === true && input.mcpReachable === true
    : true;

  const workspaceIsolationVerified = Boolean(
    input.sandboxAvailable === true &&
      input.workspaceAuthorized === true &&
      input.workspaceBindingMismatch !== true
  );

  const providerSessionAvailable = Boolean(
    input.requiresLiveProvider &&
      input.provider !== 'none' &&
      !input.manuallyDisconnected &&
      applicationInstalled &&
      accountAuthenticated &&
      input.sessionHandshakeVerified === true
  );

  // An advertised tool list without independent pre-execution enforcement proof
  // always fails closed regardless of count.
  const effectiveToolRestrictionsVerified = Boolean(
    providerSessionAvailable &&
      input.effectiveToolRestrictionsProven === true &&
      input.hasUnenforcedAdvertisedTools !== true
  );

  // Credential protection requires verified tool restrictions AND no inherited
  // global privileged preset (e.g. Turbo / broad SQL Allow rules) AND explicit
  // credential-isolation proof.
  const credentialProtectionVerified = Boolean(
    effectiveToolRestrictionsVerified &&
      input.inheritsGlobalPrivilegedPreset !== true &&
      input.credentialIsolationProven === true
  );

  const proposalGenerationAvailable = Boolean(
    providerSessionAvailable &&
      effectiveToolRestrictionsVerified &&
      credentialProtectionVerified
  );

  const secureAutomaticExecutionAvailable = Boolean(
    input.isDevelopmentMode &&
      input.allCoreGuardsReady === true &&
      proposalGenerationAvailable &&
      workspaceIsolationVerified
  );

  const interactiveExecutionAvailable = Boolean(
    input.provider !== 'none' &&
      applicationInstalled &&
      accountAuthenticated &&
      mcpConnected &&
      !input.manuallyDisconnected &&
      input.workspaceAuthorized === true &&
      input.workspaceBindingMismatch !== true &&
      input.sandboxAvailable === true
  );

  const verificationOnlyAvailable = Boolean(
    input.verificationOnlyCandidate === true && workspaceIsolationVerified
  );

  const capabilities: ExecutionCapabilities11 = {
    applicationInstalled,
    accountAuthenticated,
    mcpConnected,
    providerSessionAvailable,
    effectiveToolRestrictionsVerified,
    credentialProtectionVerified,
    workspaceIsolationVerified,
    proposalGenerationAvailable,
    secureAutomaticExecutionAvailable,
    interactiveExecutionAvailable,
    verificationOnlyAvailable
  };

  let primaryBlockingCode: string | null = null;
  let primaryBlockingReason: string | null = null;
  let correctiveAction: string | null = null;

  if (input.requiresLiveProvider && input.provider !== 'none') {
    if (!applicationInstalled) {
      primaryBlockingCode = 'PROVIDER_NOT_INSTALLED';
      primaryBlockingReason = `${input.provider === 'chatgpt' ? 'Codex CLI' : 'Antigravity CLI'} is not installed.`;
      correctiveAction = `Install ${input.provider === 'chatgpt' ? 'Codex CLI' : 'Google Antigravity CLI'} and re-run Check Readiness.`;
    } else if (!accountAuthenticated) {
      primaryBlockingCode = 'PROVIDER_AUTH_UNVERIFIED';
      primaryBlockingReason = `${input.provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} login is not verified.`;
      correctiveAction = `Sign in to ${input.provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} and re-run Check Readiness.`;
    } else if (input.manuallyDisconnected) {
      primaryBlockingCode = 'PROVIDER_MANUALLY_DISCONNECTED';
      primaryBlockingReason = `${input.provider === 'chatgpt' ? 'ChatGPT / Codex' : 'Google Antigravity'} is manually disconnected.`;
      correctiveAction = 'Reconnect the provider in Connections.';
    } else if (!mcpConnected) {
      primaryBlockingCode = 'MCP_UNAVAILABLE';
      primaryBlockingReason = `${input.provider === 'chatgpt' ? 'ChatGPT' : 'Antigravity'} MCP integration is not reachable.`;
      correctiveAction = 'Use Repair Setup to restore the DevBridge MCP connection.';
    } else if (!workspaceIsolationVerified) {
      primaryBlockingCode = input.sandboxAvailable ? 'WORKSPACE_UNAUTHORIZED' : 'SANDBOX_UNAVAILABLE';
      primaryBlockingReason = input.sandboxAvailable
        ? 'The approved project workspace could not be verified.'
        : 'Windows AppContainer sandbox (devbridge-sandbox.exe) is unavailable.';
      correctiveAction = input.sandboxAvailable
        ? 'Authorize a valid local project folder.'
        : 'Use Repair Setup to restore the Windows AppContainer launcher.';
    } else if (input.hasUnenforcedAdvertisedTools) {
      primaryBlockingCode = 'AGY_TOOLS_ADVERTISED';
      const countText =
        typeof input.advertisedToolCount === 'number' && input.advertisedToolCount > 0
          ? ` (${input.advertisedToolCount} advertised tools)`
          : '';
      primaryBlockingReason = `Provider advertised tools${countText} without pre-execution enforcement proof. Automatic coding remains blocked.`;
      correctiveAction = 'Use interactive MCP approval or free existing-work verification until the provider enforces tool-free/isolated headless sessions.';
    } else if (!effectiveToolRestrictionsVerified) {
      primaryBlockingCode = 'TOOL_RESTRICTIONS_UNVERIFIED';
      primaryBlockingReason = 'Effective tool restrictions could not be verified before transmitting project context.';
      correctiveAction = 'Use interactive MCP approval or run Check Readiness after updating the provider CLI.';
    } else if (input.inheritsGlobalPrivilegedPreset) {
      primaryBlockingCode = 'INHERITED_PRIVILEGED_PRESET';
      primaryBlockingReason = 'Automatic session would inherit privileged global permissions (such as Turbo).';
      correctiveAction = 'Disable inherited global permissions for unattended execution or use interactive approval.';
    } else if (!credentialProtectionVerified) {
      primaryBlockingCode = 'CREDENTIAL_ISOLATION_UNVERIFIED';
      primaryBlockingReason = 'Independent credential isolation from model-controlled tools is not verified.';
      correctiveAction = 'Keep interactive approval enabled until the provider verifies credential isolation.';
    }
  } else if (!workspaceIsolationVerified) {
    primaryBlockingCode = input.sandboxAvailable ? 'WORKSPACE_UNAUTHORIZED' : 'SANDBOX_UNAVAILABLE';
    primaryBlockingReason = input.sandboxAvailable
      ? 'The approved project workspace could not be verified.'
      : 'Windows AppContainer sandbox (devbridge-sandbox.exe) is unavailable.';
    correctiveAction = input.sandboxAvailable
      ? 'Authorize a valid local project folder.'
      : 'Use Repair Setup to restore the Windows AppContainer launcher.';
  }

  const uiStatuses: ExecutionUiStatus[] = [];
  if (input.requiresLiveProvider && accountAuthenticated) uiStatuses.push('Signed In');
  if (input.requiresLiveProvider && mcpConnected) uiStatuses.push('MCP Connected');
  if (interactiveExecutionAvailable) uiStatuses.push('Interactive Coding Available');
  if (secureAutomaticExecutionAvailable) {
    uiStatuses.push('Secure Automatic Coding Available');
  } else if (input.isDevelopmentMode) {
    uiStatuses.push('Automatic Coding Blocked');
  }
  if (verificationOnlyAvailable) uiStatuses.push('Verification Only Available');

  return {
    capabilities,
    uiStatuses,
    primaryBlockingCode,
    primaryBlockingReason,
    correctiveAction
  };
}

