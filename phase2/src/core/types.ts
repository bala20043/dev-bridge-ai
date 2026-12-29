import type { StderrLogger } from '../common/logger.js';
import type { EngineAdapters } from '../bridge/orchestrator.js';
import type { WorkspaceGuardOptions } from '../bridge/workspace-guard.js';

export type ProviderName = 'chatgpt' | 'antigravity';
export type TrustedTransport = 'native-messaging' | 'ipc' | 'in-process' | 'mcp-stdio';

export interface VerifiedJwt {
  userId: string;
  email: string;
  cachedUntil: number;
}

export interface PairingChallenge {
  challengeId: string;
  nonce: string;
  userId: string;
  origin: string;
  expiresAt: number;
  consumed: boolean;
}

export interface PairingSession {
  pairingId: string;
  pairingToken: string;
  userId: string;
  origin: string;
  expiresAt: number;
  revoked: boolean;
}

export interface AuthContext {
  accessToken?: string;
  authorization?: string;
  origin?: string;
  pairingToken?: string;
  nonce?: string;
  timestamp?: number;
  transport: TrustedTransport;
  verifiedUser?: VerifiedJwt;
}

export interface UserConnectionPreferences {
  userId: string;
  chatgpt: { manuallyDisconnected: boolean; updatedAt: string };
  antigravity: { manuallyDisconnected: boolean; updatedAt: string };
}

export interface ProviderVerificationResult {
  ok: boolean;
  provider: ProviderName;
  connected: boolean;
  manuallyDisconnected?: boolean;
  installed?: boolean;
  mcpInstalled?: boolean;
  mcpReachable?: boolean;
  authStatus?: 'verified' | 'unverified' | 'missing';
  authVerified?: boolean;
  executionReady?: boolean;
  status: string;
  version: string;
  error: string;
  technicalDetails?: string;
  checks: Record<string, boolean | string>;
}

export interface ManagedWorkerProcess {
  id: string;
  pid?: number;
  kill: (signal?: NodeJS.Signals) => boolean | void;
}

export interface CoreResponse {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

export interface DevBridgeCoreOptions {
  supabaseUrl?: string;
  publishableKey?: string;
  fetchFn?: typeof fetch;
  allowedOrigins?: readonly string[];
  workspaceGuard?: WorkspaceGuardOptions;
  allowedRoots?: readonly string[];
  storeDir?: string;
  env?: Record<string, string | undefined>;
  logger?: StderrLogger;
  engineAdapters?: EngineAdapters;
  autoOrchestrateDelayMs?: number;
  maxParallelWorkers?: number;
  cliMaxTurnTimeoutMs?: number | null;
  transport?: TrustedTransport;
  verifyProviderOverride?: (
    provider: ProviderName,
    userId: string
  ) => Promise<ProviderVerificationResult>;
  browseFolderOverride?: () => string | null;
  antigravityAuthTimeoutMs?: number;
}

/**
 * Complete typed allowlist of all 23 DevBridge backend operations
 * replacing the legacy HTTP LocalBridgeServer routes 1:1.
 * No generic OS shell execution action exists here.
 */
export const ALLOWED_CORE_ACTIONS = [
  // Health & Status (2)
  'health.get',
  'status.get',
  // Pairing & Session (3)
  'pairing.challenge',
  'pairing.verify',
  'pairing.revoke',
  // Provider Connections (4)
  'connections.status',
  'connections.disconnect',
  'connections.connect',
  'connections.verify',
  // Workspace (3)
  'workspace.validate',
  'workspace.browse',
  'workspace.authorize',
  // Project Lifecycle (6)
  'project.lifecycle',
  'project.orchestrate',
  'project.cancel',
  'project.logs',
  'project.progress',
  'project.legacy_audit',
  // Approvals & Recovery (5)
  'approval.consume',
  'recovery.run',
  'task.recovery.preflight',
  'task.recovery.authorize',
  'task.recovery.cancel',
  'brief.reconcile.preview',
  'brief.reconcile.apply',
  'brief.reconcile.rollback',
  // Unified Execution Readiness (1) & Zero-Credit Diagnostic Reassessment (1)
  'readiness.check',
  'recovery.verify_existing'
] as const;

export type CoreAction = (typeof ALLOWED_CORE_ACTIONS)[number];

export interface CoreEvent {
  type:
    | 'connection.changed'
    | 'project.progress'
    | 'project.lifecycle'
    | 'project.paused'
    | 'project.completed'
    | 'project.cancelled'
    | 'runtime.health'
    | 'runtime.reconnecting';
  timestamp: string;
  userId?: string;
  projectId?: string;
  payload: Record<string, unknown>;
}

