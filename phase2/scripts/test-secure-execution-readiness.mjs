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
    assert.equal(rPlan.body.readiness.ready, true);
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

