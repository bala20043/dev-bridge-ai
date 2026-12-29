import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_CAPS = path.resolve(__dirname, '..', 'dist', 'src', 'core', 'provider-capabilities.js');
const DIST_READY = path.resolve(__dirname, '..', 'dist', 'src', 'core', 'execution-readiness.js');

const {
  clearProviderCapabilityCache,
  evaluateProviderRuntimeCapabilities,
  parseWindowsBuildNumber,
  probeProviderCliCapabilities
} = await import(`file:///${DIST_CAPS.replace(/\\/g, '/')}`);

const {
  evaluateExecutionReadiness,
  evaluateProviderExecutionCapability
} = await import(`file:///${DIST_READY.replace(/\\/g, '/')}`);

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
  version: '1.6.1',
  error: '',
  checks: {}
};

const verifiedCodex = {
  ok: true,
  provider: 'chatgpt',
  connected: true,
  installed: true,
  mcpInstalled: true,
  mcpReachable: true,
  authStatus: 'verified',
  authVerified: true,
  executionReady: true,
  status: 'Connected',
  version: '0.179.0',
  error: '',
  checks: {}
};

test('CAP-1: Real installed agy.exe probe detects terminal sandbox + json-schema while keeping automatic coding blocked', () => {
  clearProviderCapabilityCache();
  const agyPath = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
  if (fs.existsSync(agyPath)) {
    const probe = probeProviderCliCapabilities({
      provider: 'antigravity',
      executablePath: agyPath,
      version: '1.6.1',
      configDigest: 'cfg-1'
    });
    assert.equal(probe.helpInspected, true);
    assert.equal(probe.flags.hasStructuredSchema, true);
    assert.equal(probe.flags.hasDisableSlashCommands, true);
    assert.equal(probe.flags.hasSettingsOverride, true);
    if (parseWindowsBuildNumber() >= 26100) {
      assert.equal(probe.flags.hasWindowsTerminalSandbox, true);
    }
  }

  const report = evaluateProviderRuntimeCapabilities({
    provider: 'antigravity',
    providerCheck: verifiedAgy,
    executablePath: fs.existsSync(agyPath) ? agyPath : null
  });
  assert.equal(report.installed, true);
  assert.equal(report.authenticated, true);
  assert.equal(report.interactiveMcpSupported, true);
  assert.equal(report.proposalOnlySupported, false);
  assert.equal(report.toolRestrictionsVerified, false);
  assert.equal(report.credentialIsolationVerified, false);
  assert.equal(report.productionExecutionSupported, false);
  assert.equal(report.failureCode, report.sandboxAvailable ? 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE' : 'SANDBOX_UNAVAILABLE');
  assert.equal(report.readinessLabel, report.sandboxAvailable ? 'Approval Required' : 'Secure Execution Unavailable');
});

test('CAP-2: Codex help flags identify structured output but cannot prove effective execution restrictions', () => {
  clearProviderCapabilityCache();
  const validProbe = {
    executablePath: 'codex',
    version: '0.179.0',
    helpInspected: true,
    flags: {
      hasReadOnlySandbox: true,
      hasWindowsTerminalSandbox: false,
      hasStructuredSchema: true,
      hasIsolatedCwd: true,
      hasDisableSlashCommands: false,
      hasSettingsOverride: false,
      hasToolAllowlist: true
    },
    osBuildNumber: 26300,
    windows24H2OrLater: true,
    configDigest: 'cfg-a',
    probedAt: new Date().toISOString()
  };

  const okReport = evaluateProviderRuntimeCapabilities({
    provider: 'chatgpt',
    providerCheck: verifiedCodex,
    cliProbeOverride: validProbe
  });
  assert.equal(okReport.structuredOutputSupported, true);
  assert.equal(okReport.interactiveMcpSupported, true);
  assert.equal(okReport.proposalOnlySupported, false);
  assert.equal(okReport.toolRestrictionsVerified, false);
  assert.equal(okReport.credentialIsolationVerified, false);
  assert.equal(okReport.productionExecutionSupported, false);
  assert.equal(okReport.readinessLabel, 'Approval Required');

  // Unsupported CLI missing read-only sandbox must fail closed
  const badProbe = {
    ...validProbe,
    version: '0.1.0-old',
    flags: { ...validProbe.flags, hasReadOnlySandbox: false }
  };
  const badReport = evaluateProviderRuntimeCapabilities({
    provider: 'chatgpt',
    providerCheck: { ...verifiedCodex, version: '0.1.0-old' },
    cliProbeOverride: badProbe
  });
  assert.equal(badReport.proposalOnlySupported, false);
  assert.equal(badReport.productionExecutionSupported, false);
  assert.equal(badReport.failureCode, 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE');
  assert.notEqual(okReport.bindingDigest, badReport.bindingDigest, 'Binding digest must invalidate on version/flag change');
});

test('CAP-3: Missing/expired auth, missing sandbox, and config changes update readinessLabel and block billable execution', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cap-ws-'));
  try {
    // Missing auth -> Login Required
    const noAuth = evaluateExecutionReadiness({
      userId: 'u1',
      projectId: 'p1',
      taskId: 't1',
      executionMode: 'development',
      workspacePath: ws,
      providerCheck: { ...verifiedAgy, authStatus: 'missing', authVerified: false },
      availableCredits: 5000,
      creditBalanceReadOk: true
    });
    assert.equal(noAuth.ready, false);
    assert.equal(noAuth.readinessLabel, 'Login Required');
    assert.equal(noAuth.canStartExecution, false);

    // Sandbox unavailable -> Secure Execution Unavailable
    const noSbx = evaluateProviderExecutionCapability({
      provider: 'antigravity',
      providerCheck: verifiedAgy,
      sandboxLauncherPathOverride: path.join(ws, 'missing-sandbox.exe')
    });
    assert.equal(noSbx.sandboxAvailable, false);
    assert.equal(noSbx.productionExecutionSupported, false);
    assert.equal(noSbx.failureCode, 'SANDBOX_UNAVAILABLE');
    assert.equal(noSbx.readinessLabel, 'Secure Execution Unavailable');

    // Verification-only without provider -> Sandbox Available (0 credits)
    const verOnly = evaluateExecutionReadiness({
      userId: 'u1',
      projectId: 'p1',
      taskId: 't1',
      executionMode: 'verification_only',
      workspacePath: ws,
      verificationOnlyCandidate: true,
      availableCredits: 0,
      creditBalanceReadOk: true
    });
    assert.equal(verOnly.estimatedDevBridgeCredits, 0);
    assert.equal(verOnly.chargedCredits, 0);
    assert.equal(verOnly.readinessLabel, verOnly.sandboxAvailable ? 'Sandbox Available' : 'Secure Execution Unavailable');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});


test('CAP-4: Missing CLI, failed help and stale login metadata never authorize automation', () => {
  for (const executablePath of [null, path.join(os.tmpdir(), 'missing-devbridge-cli-' + process.pid)]) {
    const cap = evaluateProviderExecutionCapability({
      provider: 'chatgpt', providerCheck: verifiedCodex, workspaceAuthorized: true, executablePath
    });
    assert.equal(cap.structuredOutputSupported, false);
    assert.equal(cap.proposalOnlySupported, false);
    assert.equal(cap.toolRestrictionsVerified, false);
    assert.equal(cap.credentialIsolationVerified, false);
    assert.equal(cap.workspaceContainmentVerified, false);
    assert.equal(cap.productionExecutionSupported, false);
    assert.equal(cap.failureCode, 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE');
  }
  const probe = { helpInspected: false, flags: { hasStructuredSchema: true, hasWindowsTerminalSandbox: true },
    windows24H2OrLater: true };
  const agy = evaluateProviderRuntimeCapabilities({
    provider: 'antigravity', providerCheck: verifiedAgy, cliProbeOverride: probe
  });
  assert.equal(agy.windowsTerminalSandboxSupported, false);
  assert.equal(agy.structuredOutputSupported, false);
});

test('CAP-5: Every automatic mode requires enforcement before execution, billing and recovery', () => {
  for (const mode of ['planning','review','development','correction','billable_recovery','resume','post_restart']) {
    const pc = ['planning','review'].includes(mode) ? verifiedCodex : verifiedAgy;
    const snap = evaluateExecutionReadiness({
      executionMode: mode, userId: 'user', projectId: 'project', taskId: 'task',
      providerCheck: pc, provider: pc.provider, workspacePath: os.tmpdir(),
      workspaceAuthorized: true, availableCredits: 9999, creditBalanceReadOk: true,
      providerSupportsIsolatedExecution: true, hasUnreviewedSavedReport: mode === 'review'
    });
    assert.ok(snap.blockingReasons.some(r => r.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'), mode);
    for (const key of ['ready','providerExecutionSupported','automaticDevelopmentAvailable',
        'canStartExecution','canAuthorizeRecovery','canConsumeRecoveryGrant']) {
      assert.equal(snap[key], false, mode + ' ' + key);
    }
    assert.equal(snap.chargedCredits, 0);
    assert.notEqual(snap.readinessLabel, 'Secure Execution Ready');
  }
});

test('CAP-6: Real adapter cycle stops before cloud writes, claims, debits or model generation', async () => {
  const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
  const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cap-'));
  try {
    let calls = 0;
    const adapters = createRealEngineAdapters({ storeDir: root });
    const reject = { code: 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE' };
    await assert.rejects(adapters.runPlanner({}), reject);
    await assert.rejects(adapters.runReviewer({}), reject);
    const unexpected = async () => { calls++; throw new Error('Unexpected side effect'); };
    const engine = new EngineOrchestrator({
      supabaseUrl: 'https://offline.invalid', publishableKey: 'fake', fetchFn: unexpected
    });
    await assert.rejects(engine.runProjectCycle({
      userId: 'u', projectId: 'p', workspacePath: root, workspaceApproved: true, accessToken: 'fake',
      adapters: { ...adapters, runPlanner: unexpected, runReviewer: unexpected, runWorker: unexpected, debitCredits: unexpected }
    }), reject);
    assert.equal(calls, 0);
    assert.equal(engine.isCycleActive('u','p'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CAP-7: Help exiting with an error cannot populate capability flags or reuse a cached success', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-help-'));
  try {
    const exe = path.join(root, 'test cli');
    const args = { provider: 'chatgpt', executablePath: exe, version: '1' };
    const write = status => fs.writeFileSync(exe,
      "#!/bin/sh\necho 'Usage: --sandbox read-only --output-schema --cd --disable --config'\nexit " + status + "\n",
      { mode: 0o700 });
    write(0);
    const good = probeProviderCliCapabilities(args);
    assert.equal(good.helpInspected, true);
    assert.equal(good.flags.hasStructuredSchema, true);
    assert.equal(good.flags.hasToolAllowlist, false);
    write(12);
    const failed = probeProviderCliCapabilities(args);
    assert.equal(failed.helpInspected, false);
    assert.ok(Object.values(failed.flags).every(v => v === false));
    fs.unlinkSync(exe);
    assert.equal(probeProviderCliCapabilities(args).helpInspected, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
