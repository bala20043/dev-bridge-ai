import { preflightRestrictedProvider } from './provider-capabilities.js';
import { computeRemainingProjectMs } from '../bridge/elapsed-time.js';
import { EngineOrchestrator } from '../bridge/orchestrator.js';
import type { WorkspaceGuardOptions } from '../bridge/workspace-guard.js';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  DEFAULT_SUPABASE_PUBLISHABLE_KEY,
  DEFAULT_SUPABASE_URL
} from '../storage/supabase-store-sync.js';
import { parseProjectBrief } from '../verification/brief-parser.js';
import { ApprovalManager } from './approval-manager.js';
import { ConnectionManager } from './connection-manager.js';
import { CreditManager } from './credit-manager.js';
import { EventManager, type CoreEventListener } from './event-manager.js';
import { ExecutionManager } from './execution-manager.js';
import {
  evaluateExecutionReadiness,
  findEligibleUnreviewedReport,
  isTaskLeaseActive,
  readAuthoritativeWalletBalance,
  resolveAuthoritativeBriefIdentity,
  resolveRequiredProviderForMode,
  type ReadinessExecutionMode
} from './execution-readiness.js';
import { ProcessManager } from './process-manager.js';
import { evaluateRecoveryBriefEligibility, RecoveryManager } from './recovery-manager.js';
import { RuntimeManager } from './runtime-manager.js';
import { Scheduler } from './scheduler.js';
import { SessionManager } from './session-manager.js';
import { StateManager } from './state-manager.js';
import {
  ALLOWED_CORE_ACTIONS,
  type AuthContext,
  type CoreAction,
  type CoreResponse,
  type DevBridgeCoreOptions,
  type ManagedWorkerProcess,
  type ProviderName
} from './types.js';
import { VerificationManager } from './verification-manager.js';
import { WorkspaceManager } from './workspace-manager.js';

const ALLOWED_ACTION_SET = new Set<string>(ALLOWED_CORE_ACTIONS);

/**
 * Unified, transport-independent DevBridge AI application core.
 * Powers Edge Native Messaging, secure local IPC, and MCP adapters
 * without any localhost HTTP server or port 43117 dependency.
 */
export class DevBridgeCore {
  public readonly stateManager: StateManager;
  public readonly eventManager: EventManager;
  public readonly sessionManager: SessionManager;
  public readonly workspaceManager: WorkspaceManager;
  public readonly connectionManager: ConnectionManager;
  public readonly processManager: ProcessManager;
  public readonly scheduler: Scheduler;
  public readonly executionManager: ExecutionManager;
  public readonly approvalManager: ApprovalManager;
  public readonly verificationManager: VerificationManager;
  public readonly recoveryManager: RecoveryManager;
  public readonly creditManager: CreditManager;
  public readonly runtimeManager: RuntimeManager;
  private readonly logger: StderrLogger;
  private readonly orchestrator: EngineOrchestrator;
  private readonly supabaseUrl: string;
  private readonly publishableKey: string;
  private readonly fetchFn: typeof fetch;

  public constructor(options: DevBridgeCoreOptions = {}) {
    const supabaseUrl = (options.supabaseUrl ?? DEFAULT_SUPABASE_URL).replace(/\/+$/, '');
    const publishableKey = options.publishableKey ?? DEFAULT_SUPABASE_PUBLISHABLE_KEY;
    const fetchFn = options.fetchFn ?? globalThis.fetch;
    this.supabaseUrl = supabaseUrl;
    this.publishableKey = publishableKey;
    this.fetchFn = fetchFn;
    const workspaceGuard: WorkspaceGuardOptions =
      options.workspaceGuard ?? (options.allowedRoots ? { allowedRoots: options.allowedRoots } : {});
    const baseEnv = options.storeDir
      ? { ...(options.env ?? process.env), DEVBRIDGE_STORE_DIR: options.storeDir }
      : (options.env ?? process.env);
    const transport = options.transport ?? 'native-messaging';

    this.logger = options.logger ?? createStderrLogger('devbridge-core');
    this.stateManager = new StateManager(baseEnv);
    this.eventManager = new EventManager(this.stateManager);
    this.creditManager = new CreditManager();
    this.sessionManager = new SessionManager({
      supabaseUrl,
      publishableKey,
      fetchFn,
      allowedOrigins: options.allowedOrigins
    });
    this.workspaceManager = new WorkspaceManager(
      workspaceGuard,
      this.stateManager,
      this.eventManager,
      options.browseFolderOverride
    );
    this.connectionManager = new ConnectionManager({
      stateManager: this.stateManager,
      eventManager: this.eventManager,
      env: baseEnv,
      verifyProviderOverride: options.verifyProviderOverride,
      antigravityAuthTimeoutMs: options.antigravityAuthTimeoutMs
    });
    this.processManager = new ProcessManager(this.stateManager, this.logger);
    this.scheduler = new Scheduler(baseEnv);
    this.orchestrator = new EngineOrchestrator({
      supabaseUrl,
      publishableKey,
      fetchFn,
      maxParallelWorkers: options.maxParallelWorkers,
      cliMaxTurnTimeoutMs: options.cliMaxTurnTimeoutMs,
      env: baseEnv
    });
    this.executionManager = new ExecutionManager({
      supabaseUrl,
      publishableKey,
      fetchFn,
      orchestrator: this.orchestrator,
      engineAdapters: options.engineAdapters,
      autoOrchestrateDelayMs: options.autoOrchestrateDelayMs ?? 250,
      scheduler: this.scheduler,
      processManager: this.processManager,
      workspaceManager: this.workspaceManager,
      connectionManager: this.connectionManager,
      eventManager: this.eventManager,
      logger: this.logger
    });
    this.approvalManager = new ApprovalManager({ supabaseUrl, publishableKey, fetchFn });
    this.verificationManager = new VerificationManager({
      supabaseUrl,
      publishableKey,
      fetchFn,
      stateManager: this.stateManager
    });
    this.recoveryManager = new RecoveryManager({
      supabaseUrl,
      publishableKey,
      fetchFn,
      stateManager: this.stateManager,
      workspaceManager: this.workspaceManager,
      eventManager: this.eventManager,
      connectionManager: this.connectionManager
    });
    this.runtimeManager = new RuntimeManager({
      env: baseEnv,
      transport,
      executionManager: this.executionManager,
      processManager: this.processManager,
      scheduler: this.scheduler,
      sessionManager: this.sessionManager,
      logger: this.logger
    });
  }

  public start(options: { requireOwnerLock?: boolean; runMigration?: boolean } = {}) {
    return this.runtimeManager.start(options);
  }

  public stop(): void {
    this.runtimeManager.stop();
  }

  public subscribe(listener: CoreEventListener): () => void {
    return this.eventManager.subscribe(listener);
  }

  public registerActiveProcess(
    userId: string,
    projectId: string,
    proc: ManagedWorkerProcess
  ): () => void {
    return this.processManager.registerActiveProcess(userId, projectId, proc);
  }

  public terminateProjectProcesses(userId: string, projectId: string): number {
    return this.processManager.terminateProjectProcesses(userId, projectId);
  }

  public async checkExecutionReadiness(userId: string, options: { maxLiveCacheMs?: number } = {}) {
    return this.connectionManager.checkExecutionReadiness(userId, options);
  }

  public async verifyProviderRespectingPreference(
    provider: ProviderName,
    userId: string,
    options: { explicitConnect?: boolean; maxLiveCacheMs?: number } = {}
  ) {
    return this.connectionManager.verifyProviderRespectingPreference(provider, userId, options);
  }

  public async dispatch(
    action: string,
    params: Record<string, unknown> = {},
    auth: AuthContext = { transport: 'in-process' }
  ): Promise<CoreResponse> {
    if (!ALLOWED_ACTION_SET.has(action)) {
      return {
        ok: false,
        status: 404,
        body: {
          ok: false,
          code: 'ACTION_NOT_ALLOWED',
          message: `Unsupported or disallowed action "${action}".`
        }
      };
    }
    const typedAction = action as CoreAction;

    try {
      // Origin guard when an origin is presented (Native Messaging always supplies/pins extension origin)
      if (auth.origin !== undefined && !this.sessionManager.isAllowedOrigin(auth.origin)) {
        return {
          ok: false,
          status: 403,
          body: {
            ok: false,
            code: 'ORIGIN_FORBIDDEN',
            message: 'Origin is not an authorized extension.'
          }
        };
      }

      // 1. Health check (unauthenticated liveness + runtime owner metadata)
      if (typedAction === 'health.get') {
        return {
          ok: true,
          status: 200,
          body: {
            ...this.runtimeManager.getHealth(),
            credits: this.creditManager.getCreditPolicySummary()
          }
        };
      }

      // Everything else requires a verified Supabase JWT
      const verified = await this.sessionManager.verifySupabaseJwt(auth);
      const bearer = this.sessionManager.toBearerHeader(auth);

      // 2. Pairing challenge / verify (kept for protocol parity & optional session tokens)
      if (typedAction === 'pairing.challenge') {
        const origin = auth.origin ?? 'native-messaging://com.devbridge.ai.host';
        const challenge = this.sessionManager.createChallenge(verified.userId, origin);
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            challengeId: challenge.challengeId,
            nonce: challenge.nonce,
            expiresAt: challenge.expiresAt
          }
        };
      }

      if (typedAction === 'pairing.verify') {
        const origin = auth.origin ?? 'native-messaging://com.devbridge.ai.host';
        const session = this.sessionManager.verifyChallenge({
          challengeId: String(params.challengeId ?? ''),
          nonce: String(params.nonce ?? ''),
          userId: verified.userId,
          origin
        });
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            pairingId: session.pairingId,
            pairingToken: session.pairingToken,
            expiresAt: session.expiresAt
          }
        };
      }

      // Replay protection / optional pairing token verification
      const pairingSession = this.sessionManager.verifyPairingSession(auth, verified);

      if (typedAction === 'pairing.revoke') {
        if (pairingSession) {
          this.sessionManager.revokeSession(pairingSession.pairingToken);
        } else if (typeof params.pairingToken === 'string' && params.pairingToken) {
          this.sessionManager.revokeSession(params.pairingToken);
        }
        return { ok: true, status: 200, body: { ok: true, revoked: true } };
      }

      // 3. Status
      if (typedAction === 'status.get') {
        const workspaces = this.stateManager.readUserWorkspaces(verified.userId);
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            userId: verified.userId,
            pairingId: pairingSession?.pairingId ?? null,
            authorizedWorkspacesCount: Object.keys(workspaces).length,
            runtime: this.runtimeManager.getHealth()
          }
        };
      }

      // 4. Provider connections
      if (typedAction === 'connections.status') {
        const preferences = this.connectionManager.getPreferences(verified.userId);
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            backend: 'Connected',
            transport: auth.transport,
            preferences
          }
        };
      }

      if (typedAction === 'connections.disconnect') {
        const provider = String(params.provider ?? '').trim().toLowerCase();
        if (provider !== 'chatgpt' && provider !== 'antigravity') {
          throw new DevBridgeDomainError('INVALID_PROVIDER', 'provider must be chatgpt or antigravity.');
        }
        const preferences = this.connectionManager.setManualDisconnect(
          verified.userId,
          provider,
          true
        );
        const pauseOutcome = await this.executionManager.pauseUserRunningProjectsOnDisconnect(
          verified.userId,
          provider,
          bearer
        );
        const label = provider === 'chatgpt' ? 'ChatGPT' : 'Google Antigravity';
        return {
          ok: pauseOutcome.stopConfirmed,
          status: pauseOutcome.stopConfirmed ? 200 : 503,
          body: {
            ok: pauseOutcome.stopConfirmed,
            code: pauseOutcome.stopConfirmed ? undefined : 'DISCONNECT_STOP_UNCONFIRMED',
            provider,
            connected: false,
            manuallyDisconnected: true,
            stopConfirmed: pauseOutcome.stopConfirmed,
            cloudPausePending: pauseOutcome.cloudPausePending,
            status: 'Disconnected',
            message: pauseOutcome.stopConfirmed
              ? `${label} is disconnected. Please reconnect to continue your project.`
              : `${label} was marked disconnected locally, but stopping running project execution in the cloud could not be confirmed yet. DevBridge will reconcile automatically.`,
            preferences,
            pausedProjects: pauseOutcome.pausedProjects,
            failedProjects: pauseOutcome.failedProjects
          }
        };
      }

      if (typedAction === 'connections.connect') {
        const provider = String(params.provider ?? '').trim().toLowerCase();
        if (provider !== 'chatgpt' && provider !== 'antigravity') {
          throw new DevBridgeDomainError('INVALID_PROVIDER', 'provider must be chatgpt or antigravity.');
        }
        const verification = await this.connectionManager.verifyProviderRespectingPreference(
          provider,
          verified.userId,
          { explicitConnect: true }
        );
        return { ok: true, status: 200, body: verification as unknown as Record<string, unknown> };
      }

      if (typedAction === 'connections.verify') {
        const provider = String(params.provider ?? '').trim().toLowerCase();
        const explicitConnect = params.explicitConnect === true;
        if (provider !== 'chatgpt' && provider !== 'antigravity') {
          throw new DevBridgeDomainError('INVALID_PROVIDER', 'provider must be chatgpt or antigravity.');
        }
        const verification = await this.connectionManager.verifyProviderRespectingPreference(
          provider,
          verified.userId,
          { explicitConnect }
        );
        return { ok: true, status: 200, body: verification as unknown as Record<string, unknown> };
      }

      // 5. Workspace
      if (typedAction === 'workspace.validate') {
        return this.workspaceManager.validateWorkspace({
          workspacePath: String(params.workspacePath ?? ''),
          createIfMissing: params.createIfMissing === true,
          approvedByUser: params.approvedByUser === true
        });
      }

      if (typedAction === 'workspace.browse') {
        return this.workspaceManager.browseWorkspace({
          approvedByUser: params.approvedByUser === true
        });
      }

      if (typedAction === 'workspace.authorize') {
        return this.workspaceManager.authorizeWorkspace(verified.userId, {
          projectId: String(params.projectId ?? ''),
          workspacePath: String(params.workspacePath ?? ''),
          approvedByUser: params.approvedByUser === true
        });
      }

      // 6. Project lifecycle & execution
      if (typedAction === 'project.lifecycle') {
        return await this.executionManager.handleLifecycle(verified.userId, bearer, params);
      }

      if (typedAction === 'project.orchestrate') {
        return await this.executionManager.handleOrchestrate(verified.userId, bearer, params);
      }

      if (typedAction === 'project.cancel') {
        return await this.executionManager.handleCancel(verified.userId, bearer, params);
      }

      if (typedAction === 'project.logs') {
        const projectId = String(params.projectId ?? '').trim();
        if (!projectId) {
          throw new DevBridgeDomainError('PROJECT_ID_REQUIRED', 'projectId is required.');
        }
        const logs = this.eventManager.readProjectLogs(verified.userId, projectId);
        return { ok: true, status: 200, body: { ok: true, projectId, logs } };
      }

      if (typedAction === 'project.progress') {
        return this.executionManager.getProgress(
          verified.userId,
          String(params.projectId ?? '')
        );
      }

      if (typedAction === 'project.legacy_audit') {
        return await this.verificationManager.auditLegacyProject(
          verified.userId,
          bearer,
          String(params.projectId ?? '')
        );
      }

      // 7. Approvals & recovery
      if (typedAction === 'approval.consume') {
        return await this.approvalManager.consumeApproval(bearer, params);
      }

      if (typedAction === 'recovery.run') {
        return await this.recoveryManager.runRecovery(verified.userId, bearer, params);
      }

      if (typedAction === 'task.recovery.preflight') {
        return await this.recoveryManager.preflightTaskRecovery(verified.userId, bearer, params);
      }

      if (typedAction === 'task.recovery.authorize') {
        return await this.recoveryManager.authorizeTaskRecovery(verified.userId, bearer, params);
      }

      if (typedAction === 'task.recovery.cancel') {
        return await this.recoveryManager.cancelTaskRecovery(bearer, params);
      }

      if (typedAction === 'brief.reconcile.preview') {
        return await this.recoveryManager.previewBriefReconciliation(verified.userId, bearer, params);
      }

      if (typedAction === 'brief.reconcile.apply') {
        return await this.recoveryManager.applyBriefReconciliation(verified.userId, bearer, params);
      }

      if (typedAction === 'brief.reconcile.rollback') {
        return await this.recoveryManager.rollbackBriefReconciliation(verified.userId, bearer, params);
      }

      if (typedAction === 'readiness.check') {
        const rawMode = String(params.executionMode ?? 'development').trim() as ReadinessExecutionMode;
        const validModes = new Set<ReadinessExecutionMode>([
          'planning',
          'development',
          'review',
          'verification_only',
          'billable_recovery',
          'resume',
          'correction',
          'post_restart'
        ]);
        const executionMode: ReadinessExecutionMode = validModes.has(rawMode) ? rawMode : 'development';
        const providerRaw = params.provider ? String(params.provider).trim() : undefined;
        const requiredProvider = resolveRequiredProviderForMode(executionMode);
        const incompatibleProvider =
          providerRaw !== undefined && providerRaw !== requiredProvider;
        const requiresLive = executionMode !== 'verification_only';
        const targetProvider: ProviderName =
          requiredProvider === 'chatgpt' || requiredProvider === 'antigravity'
            ? requiredProvider
            : 'antigravity';

        const projectId = typeof params.projectId === 'string' ? params.projectId.trim() : '';
        const taskId = typeof params.taskId === 'string' ? params.taskId.trim() : '';
        const headers = { apikey: this.publishableKey, Authorization: bearer };

        // 1. Authoritative project lookup (NEVER assume missing project is valid)
        let projectFound: boolean | undefined = undefined;
        let ownershipValid = false;
        let project: Record<string, unknown> | null = null;
        let projectStatus: string | undefined;
        let remainingProjectMs: number | null | undefined;
        let briefSpec: ReturnType<typeof parseProjectBrief> | null = null;
        let briefValid = false;
        let requirementsResolved = false;

        if (!projectId) {
          projectFound = false;
          ownershipValid = false;
        } else {
          const projRes = await this.fetchFn(
            `${this.supabaseUrl}/rest/v1/projects?id=eq.${encodeURIComponent(projectId)}&select=*`,
            { headers }
          ).catch(() => null);
          const projRows = projRes && projRes.ok ? await projRes.json().catch(() => null) : null;
          if (!projRes || !projRes.ok || !Array.isArray(projRows) || projRows.length !== 1) {
            projectFound = false;
            ownershipValid = false;
          } else {
            project = projRows[0] as Record<string, unknown>;
            const rowProjectId = String(project.id ?? '');
            const rowOwnerId = String(project.owner_id ?? '');
            projectFound = rowProjectId === projectId;
            ownershipValid = projectFound && rowOwnerId === verified.userId;
            projectStatus = typeof project.status === 'string' ? project.status : undefined;
            remainingProjectMs = computeRemainingProjectMs(project, Date.now());
            const briefRev = Math.max(1, Number(project.brief_revision ?? 1));
            briefSpec =
              project.brief_spec && typeof project.brief_spec === 'object'
                ? (project.brief_spec as ReturnType<typeof parseProjectBrief>)
                : null;
            if (ownershipValid) {
              const briefElig = evaluateRecoveryBriefEligibility({
                projectId,
                project,
                briefRevision: briefRev
              });
              briefValid = briefElig.eligible;
              requirementsResolved = briefElig.eligible;
            }
          }
        }

        // 2. Authoritative task, reports, reviews & active lease lookup (when taskId provided)
        let task: Record<string, unknown> | null = null;
        let taskFound: boolean | undefined = undefined;
        let taskStatus: string | undefined;
        let attemptNumber: number | undefined;
        let hasActiveCompetingLease = false;
        let hasUnreviewedSavedReport = false;
        let evidenceReadOk: boolean | undefined = undefined;
        if (project && ownershipValid && taskId) {
          const [taskRes, repRes, revRes] = await Promise.all([
            this.fetchFn(
              `${this.supabaseUrl}/rest/v1/tasks?id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&select=*`,
              { headers }
            ).catch(() => null),
            this.fetchFn(
              `${this.supabaseUrl}/rest/v1/reports?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=attempt_number.desc`,
              { headers }
            ).catch(() => null),
            this.fetchFn(
              `${this.supabaseUrl}/rest/v1/reviews?task_id=eq.${encodeURIComponent(taskId)}&project_id=eq.${encodeURIComponent(projectId)}&order=review_timestamp.desc,id.desc`,
              { headers }
            ).catch(() => null)
          ]);
          const taskRows = taskRes && taskRes.ok ? await taskRes.json().catch(() => null) : null;
          const repRows = repRes && repRes.ok ? await repRes.json().catch(() => null) : null;
          const revRows = revRes && revRes.ok ? await revRes.json().catch(() => null) : null;
          evidenceReadOk =
            Boolean(repRes && repRes.ok && Array.isArray(repRows)) &&
            Boolean(revRes && revRes.ok && Array.isArray(revRows));
          if (Array.isArray(taskRows) && taskRows.length === 1) {
            task = taskRows[0] as Record<string, unknown>;
            taskFound = true;
            taskStatus = typeof task.status === 'string' ? task.status : undefined;
            attemptNumber = Math.max(0, Number(task.attempt_number ?? 0));
            hasActiveCompetingLease = isTaskLeaseActive(task, Date.now());
            if (evidenceReadOk && Array.isArray(repRows) && Array.isArray(revRows)) {
              const reviewedIds = new Set(
                (revRows as Array<Record<string, unknown>>).map((rv) => String(rv.report_id ?? '')).filter(Boolean)
              );
              const briefIdentity = resolveAuthoritativeBriefIdentity({
                project,
                task,
                expectedProjectId: projectId,
                expectedOwnerId: verified.userId,
                requireHash: false
              });
              if (!briefIdentity.ok) {
                briefValid = false;
                requirementsResolved = false;
                hasUnreviewedSavedReport = false;
              } else {
                const requiredRequirementIds = Array.isArray(task.requirement_ids)
                  ? task.requirement_ids.map((id) => String(id ?? '').trim()).filter(Boolean)
                  : [];
                hasUnreviewedSavedReport = Boolean(
                  findEligibleUnreviewedReport(repRows, {
                    taskId,
                    projectId,
                    ownerId: verified.userId,
                    currentAttempt: attemptNumber,
                    currentBriefRevision: briefIdentity.briefRevision,
                    currentBriefHash: briefIdentity.briefHash || undefined,
                    requiredRequirementIds,
                    reviewedReportIds: reviewedIds
                  })
                );
              }
            }
          } else {
            taskFound = false;
            requirementsResolved = false;
          }
        }

        // 3. Authoritative wallet balance lookup (NEVER treat missing/failed wallet as sufficient)
        const walletRead =
          executionMode === 'verification_only'
            ? { creditBalanceReadOk: true, availableCredits: 0 }
            : await readAuthoritativeWalletBalance(this.fetchFn, this.supabaseUrl, headers, verified.userId);
        const creditBalanceReadOk = walletRead.creditBalanceReadOk;
        const availableCredits = walletRead.availableCredits;

        // 4. Authoritative local workspace authorization & project approved_workspace_ref binding check
        const requestedWsPath = typeof params.workspacePath === 'string' ? params.workspacePath.trim() : '';
        const wsBinding =
          project && ownershipValid
            ? this.workspaceManager.verifyAuthorizedRecoveryWorkspace(
                verified.userId,
                projectId,
                project,
                requestedWsPath || undefined
              )
            : null;
        const workspaceAuthorized = Boolean(wsBinding && wsBinding.ok);
        const workspaceBindingMismatch = Boolean(
          wsBinding &&
            !wsBinding.ok &&
            String((wsBinding.response?.body as { code?: unknown } | undefined)?.code ?? '') === 'WORKSPACE_BINDING_MISMATCH'
        );
        const authorizedWsPath = wsBinding && wsBinding.ok ? wsBinding.canonicalPath : '';

        // 5. Provider verification (zero live AI generation)
        const providerCheck = requiresLive && !incompatibleProvider
          ? await this.connectionManager.verifyProviderRespectingPreference(targetProvider, verified.userId, { explicitConnect: false })
          : null;
        const prefs = this.stateManager.readUserConnectionPrefs(verified.userId);

        if (workspaceAuthorized && projectFound && ownershipValid && !incompatibleProvider)
          await preflightRestrictedProvider(providerCheck);
        const snap = evaluateExecutionReadiness({
          userId: verified.userId,
          sessionValid: true,
          isAuthoritative: true,
          projectId: projectId || undefined,
          projectRequired: true,
          projectFound,
          ownershipValid,
          projectStatus,
          remainingProjectMs,
          taskId: taskId || undefined,
          taskFound,
          taskStatus,
          attemptNumber,
          hasActiveCompetingLease,
          hasUnreviewedSavedReport,
          evidenceReadOk,
          executionMode,
          provider: requiresLive ? targetProvider : 'none',
          providerCheck,
          incompatibleProvider,
          manuallyDisconnected: requiresLive ? prefs[targetProvider].manuallyDisconnected : false,
          workspacePath: authorizedWsPath || requestedWsPath || undefined,
          workspaceAuthorized,
          workspaceBindingMismatch,
          briefSpec,
          briefValid: projectFound && ownershipValid ? briefValid : false,
          requirementsResolved: projectFound && ownershipValid ? requirementsResolved : false,
          task,
          creditBalanceReadOk,
          availableCredits,
          verificationOnlyCandidate: Boolean(task && taskFound && workspaceAuthorized &&
            (executionMode === 'verification_only' || executionMode === 'billable_recovery')),
          requirePreventiveSandbox: executionMode !== 'planning' && executionMode !== 'review'
        });
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            noCharge: true,
            zeroWorkers: true,
            readiness: snap
          }
        };
      }

      if (typedAction === 'recovery.verify_existing') {
        return await this.recoveryManager.verifyExistingWork(verified.userId, bearer, params);
      }

      return {
        ok: false,
        status: 404,
        body: { ok: false, code: 'ACTION_NOT_ALLOWED', message: 'Action not found.' }
      };
    } catch (err) {
      if (err instanceof DevBridgeDomainError) {
        const status =
          err.code === 'UNAUTHORIZED' ||
          err.code === 'INVALID_JWT' ||
          err.code === 'PAIRING_INVALID_OR_REVOKED' ||
          err.code === 'REPLAY_DETECTED' ||
          err.code === 'STALE_TIMESTAMP' ||
          err.code === 'PAIRING_HEADERS_REQUIRED' ||
          err.code === 'CHALLENGE_NOT_FOUND' ||
          err.code === 'CHALLENGE_ALREADY_USED' ||
          err.code === 'CHALLENGE_EXPIRED'
            ? 401
            : err.code === 'ACCOUNT_MISMATCH' ||
                err.code === 'ORIGIN_MISMATCH' ||
                err.code === 'CHALLENGE_MISMATCH' ||
                err.code === 'SYMLINK_OR_JUNCTION_FORBIDDEN' ||
                err.code === 'SENSITIVE_PATH_FORBIDDEN' ||
                err.code === 'OUTSIDE_ALLOWED_ROOT' ||
                err.code === 'WORKSPACE_NOT_AUTHORIZED'
              ? 403
              : err.code === 'PROVIDER_NOT_READY'
                ? 424
                : 400;
        return {
          ok: false,
          status,
          body: {
            ok: false,
            code: err.code,
            message: err.message,
            ...(err.details ? err.details : {})
          }
        };
      }
      this.logger.error('devbridge_core_internal_error', {
        action,
        message: err instanceof Error ? err.message : String(err)
      });
      return {
        ok: false,
        status: 500,
        body: {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Unexpected backend error.'
        }
      };
    }
  }
}

