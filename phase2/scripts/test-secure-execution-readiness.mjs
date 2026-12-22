import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { DevBridgeCore } = await import('../dist/src/core/devbridge-core.js');
const {
  ExecutionReadinessCache,
  computeReadinessBindingDigest,
  estimateStageCredits,
  evaluateExecutionReadiness,
  isReadinessSnapshotFresh
} = await import('../dist/src/core/execution-readiness.js');
const { parseProjectBrief } = await import('../dist/src/verification/brief-parser.js');
const { resolveSandboxLauncherPath } = await import('../dist/src/runtime/isolation-manager.js');
const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
const { mutateCommStore, readCommStoreSnapshot } = await import('../dist/src/storage/shared-store.js');

const IS_WIN = process.platform === 'win32';
const LAUNCHER_EXISTS = Boolean(resolveSandboxLauncherPath());

const verifiedAgy = {
  ok: true,
  provider: 'antigravity',
  connected: true,
  installed: true,
  mcpInstalled: true,
  mcpReachable: true,
  authStatus: 'verified',
  authVerified: true,
  executionReady: true,
  status: 'Connected',
  version: '0.2.2',
  error: '',
  checks: {}
};

test('1. Authentication checks: missing CLI, signed out, unverified, missing MCP, manual disconnect, and host-login vs isolated execution', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-readiness-'));
  try {
    const boundaryBrief = parseProjectBrief({
      projectId: 'p1',
      name: 'Demo',
      description: 'Demo',
      rawFeatures: '- Do not modify DevBridge AI itself.\n- Implement GET /api/health returning JSON.',
      revision: 1,
      targetDurationMinutes: 120
    });
    const boundaryTask = { id: 't1', requirement_ids: boundaryBrief.mandatoryIds };

    // Missing CLI
    const missingCli = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', taskId: 't1', executionMode: 'development',
      workspacePath: ws, providerCheck: { ...verifiedAgy, installed: false, authStatus: 'missing', authVerified: false },
      availableCredits: 5000, briefSpec: boundaryBrief, task: boundaryTask
    });
    assert.equal(missingCli.ready, false);
    assert.equal(missingCli.chargedCredits, 0);
    assert.equal(missingCli.canStartExecution, false);
    assert.ok(missingCli.blockingReasons.some((r) => r.code === 'PROVIDER_NOT_INSTALLED'));

    // Signed out
    const signedOut = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', taskId: 't1', executionMode: 'development',
      workspacePath: ws, providerCheck: { ...verifiedAgy, authStatus: 'missing', authVerified: false },
      availableCredits: 5000, briefSpec: boundaryBrief, task: boundaryTask
    });
    assert.equal(signedOut.ready, false);
    assert.ok(signedOut.blockingReasons.some((r) => r.code === 'PROVIDER_AUTH_MISSING'));

    // Unverified auth
    const unverified = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', taskId: 't1', executionMode: 'development',
      workspacePath: ws, providerCheck: { ...verifiedAgy, authStatus: 'unverified', authVerified: false },
      availableCredits: 5000, briefSpec: boundaryBrief, task: boundaryTask
    });
    assert.equal(unverified.ready, false);
    assert.ok(unverified.blockingReasons.some((r) => r.code === 'PROVIDER_AUTH_UNVERIFIED'));

    // Missing MCP
    const noMcp = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', taskId: 't1', executionMode: 'development',
      workspacePath: ws, providerCheck: { ...verifiedAgy, mcpInstalled: false, mcpReachable: false },
      availableCredits: 5000, briefSpec: boundaryBrief, task: boundaryTask
    });
    assert.equal(noMcp.ready, false);
    assert.ok(noMcp.blockingReasons.some((r) => r.code === 'MCP_UNAVAILABLE'));

    // Manual disconnect respected even when CLI & auth report ok
    const disc = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', taskId: 't1', executionMode: 'development',
      workspacePath: ws, providerCheck: verifiedAgy, manuallyDisconnected: true,
      availableCredits: 5000, briefSpec: boundaryBrief, task: boundaryTask
    });
    assert.equal(disc.ready, false);
    assert.ok(disc.blockingReasons.some((r) => r.code === 'PROVIDER_MANUALLY_DISCONNECTED'));

    // Host login succeeds, connected=true, BUT isolated coding execution is unsupported for external CLI
    const hostLoginOnly = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', taskId: 't1', executionMode: 'development',
      workspacePath: ws, providerCheck: verifiedAgy,
      requirePreventiveSandbox: true, providerSupportsIsolatedExecution: false,
      availableCredits: 5000, briefSpec: boundaryBrief, task: boundaryTask
    });
    assert.equal(hostLoginOnly.authenticated, true);
    assert.equal(hostLoginOnly.providerExecutionSupported, false);
    assert.equal(hostLoginOnly.networkPolicyCompatible, false);
    assert.equal(hostLoginOnly.canConsumeRecoveryGrant, false);
    assert.equal(hostLoginOnly.canStartExecution, false);
    assert.equal(hostLoginOnly.chargedCredits, 0);
    assert.ok(hostLoginOnly.blockingReasons.some((r) => r.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('2. Credit protection, lifecycle guards, wallet failures, and verification-only zero-charge readiness', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-readiness-cred-'));
  try {
    assert.equal(estimateStageCredits('planning'), 500);
    assert.equal(estimateStageCredits('development'), 1500);
    assert.equal(estimateStageCredits('review'), 300);
    assert.equal(estimateStageCredits('verification_only'), 0);

    // Wallet read failure blocks billable execution
    const walletErr = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', executionMode: 'development',
      workspacePath: ws, providerCheck: verifiedAgy,
      creditBalanceReadOk: false, availableCredits: null
    });
    assert.equal(walletErr.ready, false);
    assert.equal(walletErr.chargedCredits, 0);
    assert.ok(walletErr.blockingReasons.some((r) => r.code === 'WALLET_READ_FAILED'));

    // Insufficient credits
    const lowCredits = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', executionMode: 'development',
      workspacePath: ws, providerCheck: verifiedAgy,
      creditBalanceReadOk: true, availableCredits: 400
    });
    assert.equal(lowCredits.ready, false);
    assert.equal(lowCredits.creditBalanceSufficient, false);
    assert.ok(lowCredits.blockingReasons.some((r) => r.code === 'INSUFFICIENT_CREDITS'));

    // Unreviewed saved report processed first
    const unrev = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', executionMode: 'development',
      workspacePath: ws, providerCheck: verifiedAgy,
      hasUnreviewedSavedReport: true, availableCredits: 5000
    });
    assert.equal(unrev.ready, false);
    assert.equal(unrev.canAuthorizeRecovery, false);
    assert.ok(unrev.blockingReasons.some((r) => r.code === 'UNREVIEWED_REPORT_PENDING'));

    // Completed project cannot restart
    const completed = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', executionMode: 'resume',
      projectStatus: 'VERIFIED_COMPLETE', workspacePath: ws, providerCheck: verifiedAgy,
      availableCredits: 5000
    });
    assert.equal(completed.ready, false);
    assert.ok(completed.blockingReasons.some((r) => r.code === 'PROJECT_VERIFIED_COMPLETE'));

    // Verification-only recovery requires ZERO live provider auth and ZERO credits
    if (IS_WIN && LAUNCHER_EXISTS) {
      const verOnly = evaluateExecutionReadiness({
        userId: 'u1', projectId: 'p1', executionMode: 'verification_only',
        workspacePath: ws, providerCheck: null,
        verificationOnlyCandidate: true, availableCredits: 0
      });
      assert.equal(verOnly.requiresLiveProvider, false);
      assert.equal(verOnly.estimatedDevBridgeCredits, 0);
      assert.equal(verOnly.chargedCredits, 0);
      assert.equal(verOnly.ready, true, JSON.stringify(verOnly.blockingReasons));
      assert.equal(verOnly.eligibleForVerificationOnly, true);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('3. Scoped readiness cache invalidates on expiry, brief change, workspace change, and provider change', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-readiness-cache-'));
  try {
    const cache = new ExecutionReadinessCache();
    const snap = evaluateExecutionReadiness({
      userId: 'u1', projectId: 'p1', taskId: 't1', executionMode: 'verification_only',
      workspacePath: ws, ttlMs: 5000
    });
    cache.set(snap);

    assert.ok(cache.get(snap.bindingDigest));
    assert.equal(isReadinessSnapshotFresh(snap, snap.bindingDigest, Date.parse(snap.expiresAt) + 1), false);

    const changedWs = computeReadinessBindingDigest({
      userId: 'u1', projectId: 'p1', taskId: 't1', workspacePath: path.join(ws, 'other'),
      provider: 'none', executionMode: 'verification_only', sandboxAvailable: snap.sandboxAvailable
    });
    assert.equal(cache.get(changedWs), null);

    const changedBrief = computeReadinessBindingDigest({
      userId: 'u1', projectId: 'p1', taskId: 't1', briefRevision: 2, workspacePath: ws,
      provider: 'none', executionMode: 'verification_only', sandboxAvailable: snap.sandboxAvailable
    });
    assert.equal(cache.get(changedBrief), null);

    cache.invalidateAll();
    assert.equal(cache.get(snap.bindingDigest), null);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('4. Verification-only recovery inside Windows AppContainer mints trusted OS_SANDBOX_ENFORCED evidence with ZERO AI worker calls', { skip: !IS_WIN || !LAUNCHER_EXISTS }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-veronly-ac-'));
  const storeDir = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'ok.js'), 'export const answer = 42;\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'src', 'ok.test.js'),
    'import assert from "node:assert/strict"; import test from "node:test"; import { answer } from "./ok.js"; test("answer is 42", () => assert.equal(answer, 42));\n',
    'utf8'
  );

  try {
    const projectId = 'proj-vo';
    const taskId = 'task-vo';
    const briefSpec = parseProjectBrief({
      projectId,
      name: 'VerOnly AC',
      description: 'Demo',
      rawFeatures: '- Answer helper returns 42.\n- Do not modify DevBridge AI itself.',
      revision: 1,
      targetDurationMinutes: 120
    });
    const boundaryReq = briefSpec.requirements.find((r) => /do not modify devbridge/i.test(r.sourceText));
    assert.ok(boundaryReq);

    const env = { ...process.env, DEVBRIDGE_STORE_DIR: storeDir };
    await mutateCommStore('antigravity', env, (snapshot) => {
      snapshot.projects.push({
        project_id: projectId,
        name: 'VerOnly AC',
        workspace_path: ws,
        brief_revision: 1,
        brief_hash: briefSpec.hash,
        brief_spec: briefSpec,
        status: 'IN_PROGRESS',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
      snapshot.tasks.push({
        task_id: taskId,
        task_key: 'T-VO',
        project_id: projectId,
        title: 'Answer helper',
        instructions: 'Ensure answer is 42',
        acceptance_criteria: ['answer === 42'],
        target_files: ['src/ok.js', 'src/ok.test.js'],
        requirement_ids: briefSpec.mandatoryIds,
        status: 'READY',
        brief_revision: 1,
        attempt_count: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      });
    });

    // Deliberately point antigravityExecutable to a nonexistent path: if the worker were invoked, it would fail!
    const adapters = createRealEngineAdapters({
      storeDir,
      antigravityExecutable: path.join(root, 'nonexistent-agy.exe'),
      workspaceGuard: { allowedRoots: [ws] },
      requirePreventiveIsolation: true,
      enableVerificationOnlyRecovery: true
    });

    const res = await adapters.runWorker({
      projectId,
      workspacePath: ws,
      workspaceApproved: true,
      task: {
        id: taskId,
        task_key: 'T-VO',
        title: 'Answer helper',
        instructions: 'Ensure answer is 42',
        target_files: ['src/ok.js', 'src/ok.test.js'],
        requirement_ids: briefSpec.mandatoryIds,
        brief_revision: 1
      },
      briefSpec,
      attemptNumber: 2,
      remainingProjectMs: 60_000
    });

    assert.equal(res.creditsUsed, 0, 'Verification-only recovery MUST consume 0 development credits');
    const { snapshot: postSnap } = await readCommStoreSnapshot('antigravity', env);
    const savedRep = postSnap.reports.find((r) => r.project_id === projectId && (r.report_id === res.reportId || r.task_id === taskId || r.task_id === 'T-VO'));
    assert.ok(savedRep);
    assert.equal(savedRep.evidence?.policyEvidence?.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.equal(savedRep.evidence?.policyEvidence?.enforcementMechanism, 'windows-appcontainer-jobobject-verification-only');
    assert.equal(savedRep.evidence?.policyEvidence?.cleanupConfirmed, true);
    assert.ok(Date.parse(savedRep.evidence?.policyEvidence?.endedAt) >= Date.parse(savedRep.evidence?.policyEvidence?.startedAt));
    const boundaryCheck = (savedRep.evidence?.requirementChecks ?? []).find((c) => c.requirementId === boundaryReq.id);
    assert.equal(boundaryCheck?.passed, true, `Boundary requirement must verify via AppContainer verification-only evidence: ${boundaryCheck?.diagnostics}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('5. End-to-end DevBridgeCore readiness.check enforces authoritative project, owner, workspace, wallet, and lifecycle checks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-core-readiness-'));
  const storeDir = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  const otherWs = path.join(root, 'other-ws');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(otherWs, { recursive: true });

  const userId = 'user-auth-1';
  const projId = 'proj-auth-1';
  const briefSpec = parseProjectBrief({
    projectId: projId,
    name: 'Auth Ready Test',
    description: 'Authoritative test',
    rawFeatures: '- Provide GET /api/health.',
    revision: 1,
    targetDurationMinutes: 60
  });

  let walletMode = 'ok';
  let projectOwner = userId;
  let projectStatus = 'PAUSED';
  let projectExists = true;

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('/auth/v1/user')) {
      return new Response(JSON.stringify({ id: userId, email: 'tester@example.com' }), { status: 200 });
    }
    if (u.includes('/rest/v1/projects?')) {
      if (!projectExists || u.includes('nonexistent')) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(
        JSON.stringify([
          {
            id: projId,
            owner_id: projectOwner,
            name: 'Auth Ready Test',
            status: projectStatus,
            brief_revision: 1,
            brief_spec: briefSpec,
            raw_features: '- Provide GET /api/health.',
            target_duration_minutes: 60,
            elapsed_seconds: 0
          }
        ]),
        { status: 200 }
      );
    }
    if (u.includes('/rest/v1/token_wallets?')) {
      if (walletMode === 'fail') {
        return new Response(JSON.stringify({ message: 'DB unavailable' }), { status: 503 });
      }
      if (walletMode === 'null') {
        return new Response(JSON.stringify([{ balance: null }]), { status: 200 });
      }
      if (walletMode === 'low') {
        return new Response(JSON.stringify([{ balance: 100 }]), { status: 200 });
      }
      return new Response(JSON.stringify([{ balance: 5000 }]), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  };

  const core = new DevBridgeCore({
    storeDir,
    supabaseUrl: 'https://mock.supabase.test',
    publishableKey: 'sb_publishable_test_key',
    fetchFn: mockFetch,
    allowedRoots: [root],
    verifyProviderOverride: async (provider) => ({
      provider,
      installed: true,
      mcpInstalled: true,
      mcpReachable: true,
      authStatus: 'verified',
      authVerified: true,
      executionReady: true,
      connected: true,
      ok: true,
      status: 'Connected'
    })
  });

  try {
    core.start({ requireOwnerLock: false });
    const auth = { transport: 'native-messaging', accessToken: 'tok-test' };

    // 5a. Nonexistent project -> blocked, NEVER ready or grant-eligible
    const rMissing = await core.dispatch('readiness.check', { projectId: 'nonexistent', executionMode: 'development' }, auth);
    assert.equal(rMissing.body.readiness.ready, false);
    assert.equal(rMissing.body.readiness.workspaceAuthorized, false);
    assert.equal(rMissing.body.readiness.canConsumeRecoveryGrant, false);
    assert.ok(rMissing.body.readiness.blockingReasons.some((b) => b.code === 'PROJECT_NOT_FOUND'));

    // 5b. Wrong owner -> ACCOUNT_MISMATCH
    projectOwner = 'different-user';
    const rOwner = await core.dispatch('readiness.check', { projectId: projId, executionMode: 'development' }, auth);
    assert.equal(rOwner.body.readiness.ready, false);
    assert.ok(rOwner.body.readiness.blockingReasons.some((b) => b.code === 'ACCOUNT_MISMATCH'));
    projectOwner = userId;

    // 5c. Unauthorized workspace (not saved in stateManager for this project)
    const rUnauthWs = await core.dispatch(
      'readiness.check',
      { projectId: projId, workspacePath: otherWs, executionMode: 'development' },
      auth
    );
    assert.equal(rUnauthWs.body.readiness.workspaceAuthorized, false);
    assert.equal(rUnauthWs.body.readiness.ready, false);

    // Authorize ws legitimately in stateManager
    core.stateManager.writeUserWorkspace(userId, projId, ws);

    // 5d. Wallet read failure -> WALLET_READ_FAILED
    walletMode = 'fail';
    const rWalletFail = await core.dispatch('readiness.check', { projectId: projId, executionMode: 'development' }, auth);
    assert.equal(rWalletFail.body.readiness.creditBalanceAvailable, false);
    assert.equal(rWalletFail.body.readiness.creditBalanceSufficient, false);
    assert.ok(rWalletFail.body.readiness.blockingReasons.some((b) => b.code === 'WALLET_READ_FAILED'));

    // 5e. Unknown/null wallet balance -> blocks billable readiness
    walletMode = 'null';
    const rWalletNull = await core.dispatch('readiness.check', { projectId: projId, executionMode: 'development' }, auth);
    assert.equal(rWalletNull.body.readiness.creditBalanceSufficient, false);
    assert.equal(rWalletNull.body.readiness.ready, false);

    // 5f. Insufficient credits -> INSUFFICIENT_CREDITS
    walletMode = 'low';
    const rWalletLow = await core.dispatch('readiness.check', { projectId: projId, executionMode: 'development' }, auth);
    assert.equal(rWalletLow.body.readiness.creditBalanceSufficient, false);
    assert.ok(rWalletLow.body.readiness.blockingReasons.some((b) => b.code === 'INSUFFICIENT_CREDITS'));

    // 5g. Completed project -> PROJECT_COMPLETED
    walletMode = 'ok';
    projectStatus = 'COMPLETED';
    const rDone = await core.dispatch('readiness.check', { projectId: projId, executionMode: 'development' }, auth);
    assert.equal(rDone.body.readiness.ready, false);
    assert.ok(rDone.body.readiness.blockingReasons.some((b) => b.code === 'PROJECT_COMPLETED'));

    // 5h. Planning readiness must NEVER authorize consuming a development recovery grant
    projectStatus = 'PAUSED';
    const rPlan = await core.dispatch('readiness.check', { projectId: projId, executionMode: 'planning', provider: 'chatgpt' }, auth);
    assert.equal(rPlan.body.readiness.ready, false);
    assert.equal(rPlan.body.readiness.canStartExecution, false);
    assert.deepEqual(rPlan.body.readiness.blockingReasons.map(b => b.code), ['SECURE_PROVIDER_EXECUTION_UNAVAILABLE']);
    assert.equal(rPlan.body.readiness.canConsumeRecoveryGrant, false);
    assert.equal(rPlan.body.readiness.canAuthorizeRecovery, false);

    // 5i. Valid project + workspace + wallet + host-signed-in CLI in development mode still blocks isolated coding honestly
    const rDev = await core.dispatch('readiness.check', { projectId: projId, executionMode: 'development', provider: 'antigravity' }, auth);
    assert.equal(rDev.body.readiness.ready, false);
    assert.equal(rDev.body.readiness.isAuthoritative, true);
    assert.equal(rDev.body.readiness.workspaceAuthorized, true);
    assert.equal(rDev.body.readiness.creditBalanceSufficient, true);
    assert.equal(rDev.body.readiness.providerExecutionSupported, false);
    assert.equal(rDev.body.readiness.canConsumeRecoveryGrant, false);
    assert.ok(rDev.body.readiness.blockingReasons.some((b) => b.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'));
  } finally {
    core.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('6. Backend authorizeTaskRecovery independently blocks ALL unready scenarios with ZERO authorize_task_recovery_tx RPC calls', async () => {
  const { RecoveryManager } = await import('../dist/src/core/recovery-manager.js');
  const { buildRecoveryScopeDigest } = await import('../dist/src/bridge/orchestrator.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-auth-guard-'));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'server.js'), 'export const ok = true;\n', 'utf8');

  const userId = 'u-guard';
  const projId = 'p-guard';
  const taskId = 't-guard';
  const briefSpec = parseProjectBrief({
    projectId: projId,
    name: 'Auth Guard Test',
    description: 'Guard test',
    rawFeatures: '- Provide GET /api/health.',
    revision: 1,
    targetDurationMinutes: 60
  });
  const scopeDigest = buildRecoveryScopeDigest({
    projectId: projId,
    taskId,
    briefRevision: 1,
    lastReviewedAttempt: 2,
    targetFiles: ['server.js']
  });

  async function runDirectAuthorize(opts = {}) {
    let txCalls = 0;
    const project = {
      id: projId,
      owner_id: opts.ownerId ?? userId,
      name: 'Auth Guard Test',
      status: opts.projectStatus ?? 'PAUSED',
      approved_workspace_ref: ws,
      brief_revision: 1,
      brief_spec: briefSpec,
      raw_features: briefSpec.rawFeatures,
      target_duration_minutes: opts.durationMinutes ?? 60,
      elapsed_seconds: opts.elapsedSeconds ?? 0
    };
    const task = {
      id: taskId,
      project_id: projId,
      owner_id: userId,
      status: opts.taskStatus ?? 'BLOCKED',
      title: 'Foundation',
      instructions: briefSpec.rawFeatures,
      version: 5,
      attempt_number: 2,
      brief_revision: 1,
      target_files: ['server.js'],
      requirement_ids: briefSpec.mandatoryIds,
      ...(opts.claimExpiry ? { claim_expiry: opts.claimExpiry, claim_session_id: 'other-sess' } : {})
    };
    const rm = new RecoveryManager({
      supabaseUrl: 'https://fixture.invalid',
      publishableKey: 'pub-test',
      fetchFn: async (url) => {
        const name = new URL(String(url)).pathname.split('/').pop();
        if (name === 'authorize_task_recovery_tx') {
          txCalls += 1;
          return Response.json({ grant: { id: 'g-1', status: 'AUTHORIZED' }, task });
        }
        if (name === 'token_wallets') {
          if (opts.walletMode === 'fail') return Response.json({ message: 'db down' }, { status: 503 });
          if (opts.walletMode === 'null') return Response.json([{ balance: null }]);
          return Response.json([{ balance: opts.walletBalance ?? 0 }]);
        }
        const table = {
          projects: [project],
          tasks: [task],
          reports: opts.unreviewedReport ? [{ id: 'rep-unrev', attempt_number: 2, completion_status: 'READY_FOR_REVIEW' }] : [],
          reviews: opts.unreviewedReport ? [] : [{ id: 'rev-1', report_id: 'rep-1', review_decision: 'CHANGES_REQUIRED' }],
          task_recovery_grants: []
        };
        return Response.json(table[name] ?? []);
      },
      stateManager: { readUserWorkspaces: () => ({ [projId]: { workspacePath: ws } }) },
      workspaceManager: { verifyAuthorizedRecoveryWorkspace: () => ({ ok: true, canonicalPath: ws }) },
      eventManager: {},
      connectionManager: opts.omitConnectionManager
        ? undefined
        : {
            getPreferences: () => ({
              antigravity: { manuallyDisconnected: Boolean(opts.manuallyDisconnected) },
              chatgpt: { manuallyDisconnected: false }
            }),
            verifyProviderRespectingPreference: async (provider) => ({
              provider,
              installed: opts.installed !== false,
              mcpInstalled: opts.mcpAvailable !== false,
              mcpReachable: opts.mcpAvailable !== false,
              authStatus: opts.authStatus ?? 'verified',
              authVerified: (opts.authStatus ?? 'verified') === 'verified',
              executionReady: opts.mcpAvailable !== false && (opts.authStatus ?? 'verified') === 'verified',
              connected: !opts.manuallyDisconnected,
              manuallyDisconnected: Boolean(opts.manuallyDisconnected),
              ok: !opts.manuallyDisconnected && opts.mcpAvailable !== false && (opts.authStatus ?? 'verified') === 'verified',
              status: opts.manuallyDisconnected ? 'Disconnected' : 'Connected'
            })
          }
    });

    const auth = await rm.authorizeTaskRecovery(userId, 'Bearer test-token', {
      projectId: projId,
      taskId,
      briefRevision: 1,
      expectedVersion: 5,
      lastReviewedAttempt: 2,
      scopeDigest,
      userConfirmedBillableAttempt: true,
      proposedTargetFiles: ['server.js'],
      // Spoofed caller flags MUST be ignored!
      workspaceAuthorized: true,
      authVerified: true,
      sufficientCredits: true,
      providerSupportsIsolatedExecution: true
    });
    return { auth, txCalls };
  }

  try {
    // Zero wallet balance (exact independent QA reproduction!)
    const zeroBal = await runDirectAuthorize({ walletBalance: 0 });
    assert.equal(zeroBal.auth.status, 409);
    assert.equal(zeroBal.txCalls, 0);
    assert.equal(zeroBal.auth.body.grantIssued, false);
    assert.equal(zeroBal.auth.body.chargedCredits, 0);

    // Wallet read failure
    const failWallet = await runDirectAuthorize({ walletMode: 'fail' });
    assert.equal(failWallet.auth.status, 409);
    assert.ok(failWallet.auth.body.blockingReasons.some((r) => r.code === 'WALLET_READ_FAILED'));
    assert.equal(failWallet.txCalls, 0);

    // Null/unknown wallet balance
    const nullWallet = await runDirectAuthorize({ walletMode: 'null' });
    assert.equal(nullWallet.auth.status, 409);
    assert.ok(nullWallet.auth.body.blockingReasons.some((r) => r.code === 'WALLET_BALANCE_UNKNOWN'));
    assert.equal(nullWallet.txCalls, 0);

    // Missing connectionManager / provider check
    const noProv = await runDirectAuthorize({ omitConnectionManager: true, walletBalance: 5000 });
    assert.equal(noProv.auth.status, 409);
    assert.equal(noProv.txCalls, 0);

    // Manually disconnected provider
    const disc = await runDirectAuthorize({ manuallyDisconnected: true, walletBalance: 5000 });
    assert.equal(disc.auth.status, 409);
    assert.equal(disc.txCalls, 0);

    // Missing provider auth
    const noAuth = await runDirectAuthorize({ authStatus: 'missing', walletBalance: 5000 });
    assert.equal(noAuth.auth.status, 409);
    assert.equal(noAuth.txCalls, 0);

    // MCP unavailable
    const noMcp = await runDirectAuthorize({ mcpAvailable: false, walletBalance: 5000 });
    assert.equal(noMcp.auth.status, 409);
    assert.equal(noMcp.txCalls, 0);

    // Completed project
    const done = await runDirectAuthorize({ projectStatus: 'COMPLETED', walletBalance: 5000 });
    assert.equal(done.auth.status, 409);
    assert.equal(done.txCalls, 0);

    // Exhausted duration
    const expired = await runDirectAuthorize({ durationMinutes: 10, elapsedSeconds: 600, walletBalance: 5000 });
    assert.equal(expired.auth.status, 409);
    assert.equal(expired.txCalls, 0);

    // Active competing claim via claim_expiry / claim_session_id
    const leased = await runDirectAuthorize({
      taskStatus: 'IN_PROGRESS',
      claimExpiry: new Date(Date.now() + 60_000).toISOString(),
      walletBalance: 5000
    });
    assert.equal(leased.auth.status, 409);
    assert.equal(leased.auth.body.code, 'TASK_ACTIVE_LEASE_CONFLICT');
    assert.equal(leased.txCalls, 0);

    // Unreviewed saved report
    const unrev = await runDirectAuthorize({ unreviewedReport: true, walletBalance: 5000 });
    assert.equal(unrev.auth.status, 409);
    assert.equal(unrev.txCalls, 0);

    // Host-authenticated + funded + valid workspace still blocks when isolated coding is unsupported
    const isoBlocked = await runDirectAuthorize({ walletBalance: 5000 });
    assert.equal(isoBlocked.auth.status, 409);
    assert.equal(isoBlocked.txCalls, 0);
    assert.ok(
      isoBlocked.auth.body.blockingReasons.some((r) => r.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE')
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('7. QA regressions: provider-none, review-control, outage, wrong-folder, strict wallet integers (1499/1500, 299/300), and zero-credit recovery.verify_existing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-qa7-'));
  const storeDir = path.join(root, 'store');
  const ws = path.join(root, 'approved');
  const otherWs = path.join(root, 'other');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(otherWs, { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'qa7-fixture', type: 'module' }), 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'ok.js'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'src', 'ok.test.js'),
    'import assert from "node:assert/strict"; import test from "node:test"; import { v } from "./ok.js"; test("v is 1", () => assert.equal(v, 1));\n',
    'utf8'
  );

  const userId = 'u-qa7';
  const projId = 'p-qa7';
  const taskId = 't-qa7';
  const raw = '- Provide GET /api/health.';
  const briefSpec = parseProjectBrief({ projectId: projId, name: 'QA7', rawFeatures: raw, revision: 1, targetDurationMinutes: 60 });

  let mode = 'control';
  let walletBal = 5000;
  let approvedRef = ws;
  let hasReport = false;
  let evidenceOutage = false;
  let providerCalls = 0;

  const mockFetch = async (url, init) => {
    if ((init?.method || 'GET') !== 'GET') throw new Error(`Unexpected mutation: ${init?.method} ${url}`);
    const k = new URL(String(url)).pathname.split('/').pop();
    if (k === 'user') return Response.json({ id: userId, email: 'qa7@example.com' });
    if (evidenceOutage && (k === 'reports' || k === 'reviews')) return new Response('offline', { status: 503 });
    const rows = {
      projects: [{
        id: projId, owner_id: userId, name: 'QA7', status: 'RUNNING',
        brief_spec: briefSpec, brief_revision: 1, raw_features: raw,
        target_duration_minutes: 60, elapsed_seconds: 0, approved_workspace_ref: approvedRef
      }],
      tasks: [{
        id: taskId, project_id: projId, owner_id: userId,
        status: mode === 'verify-existing' ? 'BLOCKED' : 'READY_FOR_REVIEW',
        attempt_number: 2, brief_revision: 1, requirement_ids: briefSpec.mandatoryIds,
        target_files: ['src/ok.js', 'src/ok.test.js']
      }],
      reports: hasReport
        ? [{ id: 'rep-1', task_id: taskId, owner_id: userId, project_id: projId, attempt_number: 2, brief_revision: 1, completion_status: 'READY_FOR_REVIEW' }]
        : [],
      reviews: mode === 'verify-existing'
        ? [{ id: 'rev-1', report_id: 'rep-0', task_id: taskId, project_id: projId, review_decision: 'CHANGES_REQUIRED' }]
        : [],
      token_wallets: [{ balance: walletBal }]
    };
    return Response.json(rows[k] ?? []);
  };

  const core = new DevBridgeCore({
    storeDir,
    supabaseUrl: 'https://mock.supabase.test',
    publishableKey: 'sb_publishable_test_key',
    fetchFn: mockFetch,
    allowedRoots: [root],
    verifyProviderOverride: async (provider) => {
      providerCalls += 1;
      return {
        provider, installed: true, mcpInstalled: true, mcpReachable: true,
        authStatus: 'verified', authVerified: true, executionReady: true,
        connected: true, ok: true, status: 'Connected'
      };
    }
  });

  try {
    core.start({ requireOwnerLock: false });
    core.stateManager.writeUserWorkspace(userId, projId, ws);
    const auth = { transport: 'native-messaging', accessToken: 'tok-qa7' };

    // Eligible report clears the evidence gate but cannot prove CLI isolation; without report -> NO_REPORT_PENDING_REVIEW
    hasReport = true;
    const revOk = await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'review' }, auth);
    assert.equal(revOk.body.readiness.ready, false);
    assert.equal(revOk.body.readiness.canStartExecution, false);
    assert.deepEqual(revOk.body.readiness.blockingReasons.map(b => b.code), ['SECURE_PROVIDER_EXECUTION_UNAVAILABLE']);
    assert.equal(revOk.body.readiness.canConsumeRecoveryGrant, false);

    hasReport = false;
    const revEmpty = await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'review' }, auth);
    assert.equal(revEmpty.body.readiness.ready, false);
    assert.ok(revEmpty.body.readiness.blockingReasons.some((b) => b.code === 'NO_REPORT_PENDING_REVIEW'));

    // Reports/reviews 503 -> CLOUD_EVIDENCE_READ_FAILED
    evidenceOutage = true;
    const revOut = await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'review' }, auth);
    assert.equal(revOut.body.readiness.ready, false);
    assert.ok(revOut.body.readiness.blockingReasons.some((b) => b.code === 'CLOUD_EVIDENCE_READ_FAILED'));
    evidenceOutage = false;

    // Planning with provider: 'none' -> INCOMPATIBLE_PROVIDER
    const provNone = await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'planning', provider: 'none' }, auth);
    assert.equal(provNone.body.readiness.ready, false);
    assert.ok(provNone.body.readiness.blockingReasons.some((b) => b.code === 'INCOMPATIBLE_PROVIDER'));

    // Wrong approved_workspace_ref -> WORKSPACE_BINDING_MISMATCH
    approvedRef = otherWs;
    const wrongWs = await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'planning' }, auth);
    assert.equal(wrongWs.body.readiness.ready, false);
    assert.ok(wrongWs.body.readiness.blockingReasons.some((b) => b.code === 'WORKSPACE_BINDING_MISMATCH'));
    approvedRef = ws;

    // Strict wallet integer parsing: [5000], '5000.5', ' 5000 ', -1, {}, true rejected as WALLET_READ_FAILED;
    // null and '' rejected as WALLET_BALANCE_UNKNOWN (never coerced to 0 or valid balance).
    for (const badBal of [[5000], '5000.5', ' 5000 ', -1, {}, true]) {
      walletBal = badBal;
      const rBad = await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'planning' }, auth);
      assert.equal(rBad.body.readiness.ready, false, `Bad balance ${JSON.stringify(badBal)} must fail`);
      assert.ok(rBad.body.readiness.blockingReasons.some((b) => b.code === 'WALLET_READ_FAILED'));
    }
    for (const nullBal of [null, '']) {
      walletBal = nullBal;
      const rNull = await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'planning' }, auth);
      assert.equal(rNull.body.readiness.ready, false, `Null/empty balance ${JSON.stringify(nullBal)} must fail`);
      assert.ok(rNull.body.readiness.blockingReasons.some((b) => b.code === 'WALLET_BALANCE_UNKNOWN'));
    }

    // Exact thresholds: review 299 vs 300; planning 499 vs 500; development 1499 vs 1500
    hasReport = true;
    walletBal = 299;
    assert.equal((await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'review' }, auth)).body.readiness.creditBalanceSufficient, false);
    walletBal = 300;
    assert.equal((await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'review' }, auth)).body.readiness.creditBalanceSufficient, true);
    walletBal = 499;
    assert.equal((await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'planning' }, auth)).body.readiness.creditBalanceSufficient, false);
    walletBal = 500;
    assert.equal((await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'planning' }, auth)).body.readiness.creditBalanceSufficient, true);
    walletBal = 1499;
    assert.equal((await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'development' }, auth)).body.readiness.creditBalanceSufficient, false);
    walletBal = 1500;
    assert.equal((await core.dispatch('readiness.check', { projectId: projId, taskId, executionMode: 'development' }, auth)).body.readiness.creditBalanceSufficient, true);

    // Zero-credit Verify Existing Work diagnostic (Windows AppContainer) preserves CHANGES_REQUIRED, 0 AI calls, 0 credits
    if (IS_WIN && LAUNCHER_EXISTS) {
      mode = 'verify-existing';
      hasReport = false;
      walletBal = 0;
      const callsBefore = providerCalls;
      const verRes = await core.dispatch('recovery.verify_existing', { projectId: projId, taskId }, auth);
      assert.equal(verRes.status, 200, JSON.stringify(verRes.body));
      assert.equal(verRes.body.chargedCredits, 0);
      assert.equal(verRes.body.aiWorkersStarted, 0);
      assert.equal(verRes.body.grantIssued, false);
      assert.equal(verRes.body.grantConsumed, false);
      assert.equal(verRes.body.originalWorkspaceModified, false);
      assert.equal(verRes.body.autoAccepted, false);
      assert.equal(verRes.body.priorReviewDecision, 'CHANGES_REQUIRED');
      assert.equal(verRes.body.requiresIndependentReviewBeforeAcceptance, true);
      assert.equal(verRes.body.deterministicTests?.verified, true);
      assert.equal(typeof verRes.body.sourceFingerprint, 'string');
      assert.ok(verRes.body.sourceFingerprint.length >= 16);
      assert.equal(verRes.body.sourceFingerprintBefore, verRes.body.sourceFingerprintAfter);
      assert.ok(Array.isArray(verRes.body.assignedRequirementIds));
      assert.ok(verRes.body.assignedRequirementsCount >= 1);
      assert.equal(typeof verRes.body.requireSqliteProbe, 'boolean');
      assert.equal(providerCalls, callsBefore, 'Verify Existing Work must not invoke AI providers');
    }
  } finally {
    core.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('8. Strict mode-provider enforcement and exact report attempt/brief-revision/hash checks', async () => {
  const {
    findEligibleUnreviewedReport,
    isReportEligibleForTaskReview,
    resolveRequiredProviderForMode
  } = await import('../dist/src/core/execution-readiness.js');

  assert.equal(resolveRequiredProviderForMode('planning'), 'chatgpt');
  assert.equal(resolveRequiredProviderForMode('review'), 'chatgpt');
  assert.equal(resolveRequiredProviderForMode('development'), 'antigravity');
  assert.equal(resolveRequiredProviderForMode('correction'), 'antigravity');
  assert.equal(resolveRequiredProviderForMode('billable_recovery'), 'antigravity');
  assert.equal(resolveRequiredProviderForMode('verification_only'), 'none');

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-strict-prov-'));
  try {
    // Mismatched provider on every mode is rejected with INCOMPATIBLE_PROVIDER
    for (const [mode, wrongProv] of [
      ['planning', 'antigravity'],
      ['review', 'antigravity'],
      ['development', 'chatgpt'],
      ['verification_only', 'chatgpt']
    ]) {
      const snap = evaluateExecutionReadiness({
        userId: 'u1',
        projectId: 'p1',
        taskId: 't1',
        executionMode: mode,
        provider: wrongProv,
        workspacePath: ws,
        providerCheck: { ...verifiedAgy, provider: wrongProv },
        availableCredits: 5000
      });
      assert.equal(snap.ready, false, `${mode} with ${wrongProv} must be rejected`);
      assert.ok(
        snap.blockingReasons.some((b) => b.code === 'INCOMPATIBLE_PROVIDER'),
        `${mode} with ${wrongProv} must emit INCOMPATIBLE_PROVIDER`
      );
    }

    // Exact report attempt, briefRevision, briefHash, owner, project, and malformed rejection
    const ctx = {
      taskId: 't1',
      projectId: 'p1',
      ownerId: 'u1',
      currentAttempt: 2,
      currentBriefRevision: 2,
      currentBriefHash: 'abc123',
      reviewedReportIds: new Set(['rep-reviewed'])
    };
    const validReport = {
      id: 'rep-ok',
      task_id: 't1',
      project_id: 'p1',
      owner_id: 'u1',
      attempt_number: 2,
      completion_status: 'READY_FOR_REVIEW',
      evidence: {
        requirementChecks: [
          { requirementId: 'REQ-1', taskId: 't1', attemptNumber: 2, briefRevision: 2, briefHash: 'abc123', status: 'PASS' }
        ]
      }
    };
    assert.equal(isReportEligibleForTaskReview(validReport, ctx), true);
    assert.equal(findEligibleUnreviewedReport([validReport], ctx)?.id, 'rep-ok');
    // Reject malformed, already reviewed, wrong attempt (past/future), wrong briefRevision, wrong briefHash
    assert.equal(isReportEligibleForTaskReview({}, ctx), false);
    assert.equal(isReportEligibleForTaskReview({ ...validReport, id: 'rep-reviewed' }, ctx), false);
    assert.equal(isReportEligibleForTaskReview({ ...validReport, attempt_number: 1 }, ctx), false);
    assert.equal(isReportEligibleForTaskReview({ ...validReport, attempt_number: 3 }, ctx), false);
    assert.equal(
      isReportEligibleForTaskReview(
        { ...validReport, evidence: { requirementChecks: [{ ...validReport.evidence.requirementChecks[0], briefRevision: 1 }] } },
        ctx
      ),
      false
    );
    assert.equal(
      isReportEligibleForTaskReview(
        { ...validReport, evidence: { requirementChecks: [{ ...validReport.evidence.requirementChecks[0], briefHash: 'stale' }] } },
        ctx
      ),
      false
    );
    assert.equal(isReportEligibleForTaskReview({ ...validReport, owner_id: 'other' }, ctx), false);
    assert.equal(isReportEligibleForTaskReview({ ...validReport, project_id: 'other' }, ctx), false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('9. Paid review strictly blocks missing/empty/unbound/mismatched evidence with 0 reviewer calls, 0 writes, and 0 debits', async () => {
  const { isReportEligibleForTaskReview } = await import('../dist/src/core/execution-readiness.js');
  const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');

  const validHash = 'h'.repeat(64);
  const reqCtx = {
    taskId: 't-rev',
    projectId: 'p-rev',
    ownerId: 'u-rev',
    currentAttempt: 2,
    currentBriefRevision: 2,
    currentBriefHash: validHash,
    requiredRequirementIds: ['REQ-1'],
    requireBoundEvidence: true,
    reviewedReportIds: new Set()
  };

  const validCheck = {
    requirementId: 'REQ-1',
    taskId: 't-rev',
    attemptNumber: 2,
    briefRevision: 2,
    briefHash: validHash,
    status: 'PASS'
  };
  const validRep = {
    id: 'rep-valid',
    task_id: 't-rev',
    project_id: 'p-rev',
    owner_id: 'u-rev',
    attempt_number: 2,
    completion_status: 'READY_FOR_REVIEW',
    evidence: { requirementChecks: [validCheck] }
  };

  assert.equal(isReportEligibleForTaskReview(validRep, reqCtx), true);
  // Missing evidence, empty checks, missing mandatory binding fields, uncovered req, mismatched hash
  assert.equal(isReportEligibleForTaskReview({ ...validRep, evidence: undefined }, reqCtx), false);
  assert.equal(isReportEligibleForTaskReview({ ...validRep, evidence: {} }, reqCtx), false);
  assert.equal(isReportEligibleForTaskReview({ ...validRep, evidence: { requirementChecks: [] } }, reqCtx), false);
  assert.equal(
    isReportEligibleForTaskReview({ ...validRep, evidence: { requirementChecks: [{ ...validCheck, requirementId: '' }] } }, reqCtx),
    false
  );
  assert.equal(
    isReportEligibleForTaskReview({ ...validRep, evidence: { requirementChecks: [{ ...validCheck, taskId: undefined }] } }, reqCtx),
    false
  );
  assert.equal(
    isReportEligibleForTaskReview({ ...validRep, evidence: { requirementChecks: [{ ...validCheck, attemptNumber: undefined }] } }, reqCtx),
    false
  );
  assert.equal(
    isReportEligibleForTaskReview({ ...validRep, evidence: { requirementChecks: [{ ...validCheck, briefRevision: undefined }] } }, reqCtx),
    false
  );
  assert.equal(
    isReportEligibleForTaskReview({ ...validRep, evidence: { requirementChecks: [{ ...validCheck, briefHash: undefined }] } }, reqCtx),
    false
  );
  assert.equal(
    isReportEligibleForTaskReview({ ...validRep, evidence: { requirementChecks: [{ ...validCheck, requirementId: 'REQ-OTHER' }] } }, reqCtx),
    false
  );

  // Verify EngineOrchestrator.reviewSingleTask produces 0 reviewer calls, 0 review writes, 0 debits
  const badCases = [
    { name: 'missing evidence', report: { ...validRep, evidence: undefined } },
    { name: 'empty requirementChecks', report: { ...validRep, evidence: { requirementChecks: [] } } },
    { name: 'missing briefHash', report: { ...validRep, evidence: { requirementChecks: [{ ...validCheck, briefHash: undefined }] } } },
    { name: 'mismatched briefHash', report: { ...validRep, evidence: { requirementChecks: [{ ...validCheck, briefHash: 'wrong' }] } } }
  ];

  for (const tc of badCases) {
    let reviewerCalls = 0;
    let reviewWrites = 0;
    let debitCalls = 0;

    const orch = new EngineOrchestrator({
      supabaseUrl: 'https://mock.supabase.test',
      publishableKey: 'sb_publishable_test_key',
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        const method = String(init?.method || 'GET').toUpperCase();
        if (u.pathname.endsWith('/reports')) return Response.json([tc.report]);
        if (u.pathname.endsWith('/reviews')) {
          if (method === 'POST' || method === 'PATCH') reviewWrites++;
          return Response.json([]);
        }
        return Response.json([]);
      }
    });

    const out = await orch.reviewSingleTask({
      userId: 'u-rev',
      accessToken: 'tok-test',
      projectId: 'p-rev',
      project: { id: 'p-rev', owner_id: 'u-rev', brief_revision: 2, brief_spec: { hash: validHash } },
      workspacePath: os.tmpdir(),
      task: { id: 't-rev', project_id: 'p-rev', owner_id: 'u-rev', title: 'T', attempt_number: 2, brief_revision: 2, requirement_ids: ['REQ-1'] },
      stepTimeoutMs: 5000,
      remainingProjectMs: 60000,
      adapters: {
        runReviewer: async () => {
          reviewerCalls++;
          return { reviewKey: 'rk', reviewDecision: 'ACCEPTED', reviewSummary: 'ok', creditsUsed: 300 };
        }
      },
      debitCreditsFn: async () => {
        debitCalls++;
        return { ok: true, balance: 4700 };
      },
      emitProgress: () => {}
    });

    assert.equal(out.blocked, true, `${tc.name} must block review`);
    assert.equal(reviewerCalls, 0, `${tc.name}: reviewerCalls must be 0`);
    assert.equal(reviewWrites, 0, `${tc.name}: reviewWrites must be 0`);
    assert.equal(debitCalls, 0, `${tc.name}: debitCalls must be 0`);
  }

  // Also test stale brief revision between project (rev 3) and task (rev 2)
  {
    let reviewerCalls = 0;
    let reviewWrites = 0;
    let debitCalls = 0;
    const orch = new EngineOrchestrator({
      supabaseUrl: 'https://mock.supabase.test',
      publishableKey: 'sb_publishable_test_key',
      fetchFn: async (url, init) => {
        const u = new URL(String(url));
        const method = String(init?.method || 'GET').toUpperCase();
        if (u.pathname.endsWith('/reports')) return Response.json([validRep]);
        if (u.pathname.endsWith('/reviews')) {
          if (method === 'POST' || method === 'PATCH') reviewWrites++;
          return Response.json([]);
        }
        return Response.json([]);
      }
    });
    const out = await orch.reviewSingleTask({
      userId: 'u-rev',
      accessToken: 'tok-test',
      projectId: 'p-rev',
      project: { id: 'p-rev', owner_id: 'u-rev', brief_revision: 3, brief_spec: { hash: validHash } },
      workspacePath: os.tmpdir(),
      task: { id: 't-rev', project_id: 'p-rev', owner_id: 'u-rev', title: 'T', attempt_number: 2, brief_revision: 2, requirement_ids: ['REQ-1'] },
      stepTimeoutMs: 5000,
      remainingProjectMs: 60000,
      adapters: {
        runReviewer: async () => {
          reviewerCalls++;
          return { reviewKey: 'rk', reviewDecision: 'ACCEPTED', reviewSummary: 'ok', creditsUsed: 300 };
        }
      },
      debitCreditsFn: async () => {
        debitCalls++;
        return { ok: true, balance: 4700 };
      },
      emitProgress: () => {}
    });
    assert.equal(out.blocked, true, 'project/task brief_revision mismatch must block review');
    assert.equal(reviewerCalls, 0);
    assert.equal(reviewWrites, 0);
    assert.equal(debitCalls, 0);
  }
});

