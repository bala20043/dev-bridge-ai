export interface WorkerReadinessIndicators {
  chatgptConnected: boolean;
  antigravityConnected: boolean;
  mcpConnected: boolean;
  secureWorkerInstalled: boolean;
  workerAuthVerified: boolean;
  personalFilesProtected: boolean;
  credentialProtectionVerified: boolean;
  windowsSandboxAvailable: boolean;
  automaticExecutionReady: boolean;
  legacyRecoveryEnabled: false;
  blockingReasons: string[];
}

/**
 * Computes the 9 independent extension readiness indicators honestly.
 * Automatic execution is enabled ONLY when every single security check passes.
 * Legacy opt-in recovery is never mislabeled as secure automatic execution.
 */
export function evaluateDedicatedWorkerReadiness(input: {
  chatgptConnected: boolean;
  antigravityConnected: boolean;
  mcpConnected: boolean;
  secureWorkerInstalled: boolean;
  workerAuthVerified: boolean;
  personalFilesProtected: boolean;
  credentialProtectionVerified: boolean;
  windowsSandboxAvailable: boolean;
}): WorkerReadinessIndicators {
  const blockingReasons: string[] = [];
  if (!input.chatgptConnected) blockingReasons.push('ChatGPT / Codex is not connected.');
  if (!input.antigravityConnected) blockingReasons.push('Google Antigravity is not connected.');
  if (!input.mcpConnected) blockingReasons.push('Unified MCP connection is not verified.');
  if (!input.secureWorkerInstalled) blockingReasons.push('Dedicated DevBridgeWorker account is not set up.');
  if (!input.workerAuthVerified) blockingReasons.push('Worker Google OAuth sign-in is not verified.');
  if (!input.personalFilesProtected) blockingReasons.push('Main user personal file protection is not verified.');
  if (!input.credentialProtectionVerified) {
    blockingReasons.push('Worker self-credential isolation is not independently verified.');
  }
  if (!input.windowsSandboxAvailable) blockingReasons.push('Windows AppContainer sandbox is unavailable.');

  const automaticExecutionReady = blockingReasons.length === 0;
  return {
    ...input,
    automaticExecutionReady,
    legacyRecoveryEnabled: false,
    blockingReasons
  };
}

