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
  assert.equal(report.failureCode, 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE');
  assert.equal(report.readinessLabel, 'Approval Required');
});

test('CAP-2: ChatGPT/Codex read-only + tool-restricted + isolated-cwd capabilities are verified when flags present, and fail closed when absent', () => {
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
  assert.equal(okReport.proposalOnlySupported, true);
  assert.equal(okReport.toolRestrictionsVerified, true);
  assert.equal(okReport.credentialIsolationVerified, true);
  assert.equal(okReport.productionExecutionSupported, true);
  assert.equal(okReport.readinessLabel, 'Secure Execution Ready');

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

