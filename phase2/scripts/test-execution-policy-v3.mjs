import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateExecutionPolicy11 } from '../dist/src/core/execution-policy-evaluator.js';
import { evaluateExecutionReadiness } from '../dist/src/core/execution-readiness.js';
import { checkAntigravityInit, AntigravitySessionError } from '../dist/src/runtime/antigravity-session-policy.js';
import { validateTrustedPolicyEvidence } from '../dist/src/runtime/execution-policy.js';
import { validateStructuredProposal, validateAndPromoteProposal } from '../dist/src/runtime/proposal-pipeline.js';
import { runInWindowsSandbox } from '../dist/src/runtime/isolation-manager.js';
import { computeWorkspaceSourceFingerprint } from '../dist/src/verification/index.js';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('POLICY-1: Login and MCP never imply tool restriction, credential protection, or automatic coding', () => {
  const res = evaluateExecutionPolicy11({
    provider: 'antigravity',
    requiresLiveProvider: true,
    isDevelopmentMode: true,
    installed: true,
    authenticated: true,
    mcpConfigured: true,
    mcpReachable: true,
    manuallyDisconnected: false,
    sessionHandshakeVerified: false,
    effectiveToolRestrictionsProven: false,
    credentialIsolationProven: false,
    inheritsGlobalPrivilegedPreset: false,
    hasUnenforcedAdvertisedTools: true,
    advertisedToolCount: 60,
    sandboxAvailable: true,
    workspaceAuthorized: true,
    workspaceBindingMismatch: false,
    verificationOnlyCandidate: true,
    allCoreGuardsReady: true
  });

  assert.equal(res.capabilities.applicationInstalled, true);
  assert.equal(res.capabilities.accountAuthenticated, true);
  assert.equal(res.capabilities.mcpConnected, true);
  assert.equal(res.capabilities.interactiveExecutionAvailable, true);
  assert.equal(res.capabilities.verificationOnlyAvailable, true);
  assert.equal(res.capabilities.providerSessionAvailable, false);
  assert.equal(res.capabilities.effectiveToolRestrictionsVerified, false);
  assert.equal(res.capabilities.credentialProtectionVerified, false);
  assert.equal(res.capabilities.proposalGenerationAvailable, false);
  assert.equal(res.capabilities.secureAutomaticExecutionAvailable, false);
  assert.equal(res.primaryBlockingCode, 'AGY_TOOLS_ADVERTISED');
  assert.ok(res.uiStatuses.includes('Signed In'));
  assert.ok(res.uiStatuses.includes('MCP Connected'));
  assert.ok(res.uiStatuses.includes('Interactive Coding Available'));
  assert.ok(res.uiStatuses.includes('Automatic Coding Blocked'));
  assert.ok(res.uiStatuses.includes('Verification Only Available'));
  assert.ok(!res.uiStatuses.includes('Secure Automatic Coding Available'));
});

test('POLICY-2: Inherited global privileged preset (Turbo) blocks credential isolation and automatic coding', () => {
  const res = evaluateExecutionPolicy11({
    provider: 'antigravity',
    requiresLiveProvider: true,
    isDevelopmentMode: true,
    installed: true,
    authenticated: true,
    mcpConfigured: true,
    mcpReachable: true,
    manuallyDisconnected: false,
    sessionHandshakeVerified: true,
    effectiveToolRestrictionsProven: true,
    credentialIsolationProven: true,
    inheritsGlobalPrivilegedPreset: true,
    hasUnenforcedAdvertisedTools: false,
    sandboxAvailable: true,
    workspaceAuthorized: true,
    workspaceBindingMismatch: false,
    verificationOnlyCandidate: false,
    allCoreGuardsReady: true
  });

  assert.equal(res.capabilities.effectiveToolRestrictionsVerified, true);
  assert.equal(res.capabilities.credentialProtectionVerified, false);
  assert.equal(res.capabilities.proposalGenerationAvailable, false);
  assert.equal(res.capabilities.secureAutomaticExecutionAvailable, false);
  assert.equal(res.primaryBlockingCode, 'INHERITED_PRIVILEGED_PRESET');
});

test('POLICY-3: checkAntigravityInit rejects 60 advertised tools with zero exceptions', () => {
  const cwd = tmp('devbridge-v3-agy-');
  try {
    assert.throws(
      () =>
        checkAntigravityInit(
          {
            event: 'init',
            conversation_id: 'conv-1',
            init: {
              agent: 'devbridge-a',
              cwd,
              permission_mode: 'request-review',
              tools: Array.from({ length: 60 }, (_, i) => `tool_${i}`)
            }
          },
          'devbridge-a',
          (v) => v === cwd
        ),
      (err) => err instanceof AntigravitySessionError && err.message.includes('60 tools')
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('POLICY-4: Forged OS_SANDBOX_ENFORCED evidence and spoofed readiness flags fail closed', () => {
  const forged = {
    policyVersion: '1.0',
    enforcementMechanism: 'fake',
    enforcementLevel: 'OS_SANDBOX_ENFORCED',
    executionId: 'e1',
    projectId: 'p1',
    taskId: 't1',
    attemptNumber: 1,
    briefRevision: 1,
    briefHash: 'a'.repeat(64),
    authorizedWorkspaceId: 'w1',
    protectedRootIds: [],
    isolationInitResult: 'ok',
    processTreeEnforcementResult: 'ok',
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    postExecAudit: null,
    violationCount: 0,
    violationDetails: [],
    cleanupConfirmed: true,
    evidenceProducerIdentity: 'devbridge-backend-policy-engine/1.0'
  };
  const checked = validateTrustedPolicyEvidence(forged, {
    projectId: 'p1',
    taskId: 't1',
    attemptNumber: 1,
    briefRevision: 1,
    briefHash: 'a'.repeat(64),
    authorizedWorkspaceId: 'w1',
    requirePreventiveSandbox: true
  });
  assert.equal(checked.valid, false);
  assert.match(checked.reason, /UNTRUSTED_POLICY_EVIDENCE/);

  const ws = tmp('devbridge-v3-ws-');
  try {
    const snap = evaluateExecutionReadiness({
      executionMode: 'development',
      provider: 'antigravity',
      providerCheck: {
        ok: true,
        connected: true,
        installed: true,
        version: '1.6.5',
        authVerified: true,
        authStatus: 'verified',
        mcpInstalled: true,
        mcpReachable: true,
        executionReady: true
      },
      workspacePath: ws,
      workspaceAuthorized: true,
      workspaceWritable: true,
      creditBalanceReadOk: true,
      availableCredits: 5000,
      providerSupportsIsolatedExecution: true,
      verificationOnlyCandidate: true
    });
    assert.equal(snap.ready, false);
    assert.equal(snap.chargedCredits, 0);
    assert.equal(snap.canAuthorizeRecovery, false);
    assert.equal(snap.canConsumeRecoveryGrant, false);
    assert.equal(snap.capabilities?.secureAutomaticExecutionAvailable, false);
    assert.equal(snap.capabilities?.interactiveExecutionAvailable, process.platform === 'win32');
    assert.ok(snap.uiStatuses?.includes('Automatic Coding Blocked'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('POLICY-5: Proposal validator rejects traversal, ADS, deletions, and unauthorized targets', () => {
  const ws = tmp('devbridge-v3-prop-');
  try {
    const base = {
      schemaVersion: '1.0',
      projectId: 'p1',
      taskId: 't1',
      executionId: 'exec-1',
      briefRevision: 1,
      briefHash: 'b'.repeat(64),
      sourceFingerprint: computeWorkspaceSourceFingerprint(ws),
      implementationSummary: 'bad proposal'
    };
    const badCases = [
      [{ path: '../escape.js', operation: 'write', content: 'x' }],
      [{ path: 'src/ok.js:ads', operation: 'write', content: 'x' }],
      [{ path: 'src/ok.js', operation: 'delete', content: '' }],
      [{ path: 'other/file.js', operation: 'write', content: 'x' }]
    ];
    for (const proposedFiles of badCases) {
      const r = validateStructuredProposal(
        { ...base, proposedFiles },
        {
          projectId: 'p1',
          taskId: 't1',
          executionId: 'exec-1',
          briefRevision: 1,
          briefHash: 'b'.repeat(64),
          sourceFingerprint: base.sourceFingerprint,
          workspaceDir: ws,
          approvedTargets: ['src/**', 'test/**']
        }
      );
      assert.equal(r.ok, false);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('E2E-OFFLINE: Plan -> bad add.js rejected in AppContainer -> corrected add.js promoted -> review -> no duplicate charge', { skip: process.platform !== 'win32' }, async () => {
  const ws = tmp('devbridge-v3-e2e-');
  try {
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'test'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ type: 'module' }));
    const briefHash = 'c'.repeat(64);
    const baselineFp = computeWorkspaceSourceFingerprint(ws);

    // Track simulated stage billing with idempotency keys
    const ledger = new Map();
    const charge = (key, amount) => {
      if (ledger.has(key)) return false;
      ledger.set(key, amount);
      return true;
    };

    // 1. Planning (500)
    assert.equal(charge('plan:p1:r1', 500), true);
    assert.equal(charge('plan:p1:r1', 500), false); // duplicate prevented

    const runTestsInAppContainer = async (stagedRoot) => {
      const res = runInWindowsSandbox({
        executable: process.execPath,
        args: ['--preserve-symlinks', '--preserve-symlinks-main', '--test', '--test-isolation=none', 'test/add.test.mjs'],
        cwd: stagedRoot,
        writableDirs: [stagedRoot],
        timeoutMs: 15000,
        allowNetwork: false
      });
      return {
        ok: res.exitCode === 0 && !res.timedOut,
        reason: `exit=${res.exitCode} timedOut=${res.timedOut} ${res.stderr || res.stdout || res.error || ''}`
      };
    };

    const testContent = [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { add } from '../src/add.js';",
      "test('add(2, 3) === 5', () => assert.equal(add(2, 3), 5));"
    ].join('\n');

    // 2. Deliberately buggy proposal fails inside real Windows AppContainer without touching ws
    const buggyPromo = await validateAndPromoteProposal({
      proposal: {
        schemaVersion: '1.0',
        projectId: 'p1',
        taskId: 't-add',
        executionId: 'exec-buggy',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: baselineFp,
        implementationSummary: 'Intentionally buggy add()',
        proposedFiles: [
          { path: 'src/add.js', operation: 'write', content: 'export const add = (a, b) => a - b;\n' },
          { path: 'test/add.test.mjs', operation: 'write', content: testContent }
        ]
      },
      validationContext: {
        projectId: 'p1',
        taskId: 't-add',
        executionId: 'exec-buggy',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: baselineFp,
        workspaceDir: ws,
        approvedTargets: ['src/**', 'test/**']
      },
      computeFingerprint: computeWorkspaceSourceFingerprint,
      validateIsolatedWorkspace: runTestsInAppContainer,
      onBeforePromote: () => ({ ok: true }),
      requireGuard: true
    });
    assert.equal(buggyPromo.ok, false);
    assert.equal(buggyPromo.code, 'ISOLATED_VALIDATION_FAILED');
    assert.equal(fs.existsSync(path.join(ws, 'src', 'add.js')), false);

    // 3. Corrected proposal passes inside real Windows AppContainer and promotes exact bytes
    assert.equal(charge('dev:t-add:a1', 1500), true);
    assert.equal(charge('dev:t-add:a1', 1500), false);
    const fixedPromo = await validateAndPromoteProposal({
      proposal: {
        schemaVersion: '1.0',
        projectId: 'p1',
        taskId: 't-add',
        executionId: 'exec-fixed',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: baselineFp,
        implementationSummary: 'Fixed add(a, b) => a + b',
        proposedFiles: [
          { path: 'src/add.js', operation: 'write', content: 'export const add = (a, b) => a + b;\n' },
          { path: 'test/add.test.mjs', operation: 'write', content: testContent }
        ]
      },
      validationContext: {
        projectId: 'p1',
        taskId: 't-add',
        executionId: 'exec-fixed',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: baselineFp,
        workspaceDir: ws,
        approvedTargets: ['src/**', 'test/**']
      },
      computeFingerprint: computeWorkspaceSourceFingerprint,
      validateIsolatedWorkspace: runTestsInAppContainer,
      onBeforePromote: () => ({ ok: true }),
      requireGuard: true
    });
    assert.equal(fixedPromo.ok, true, `${fixedPromo.code}: ${fixedPromo.reason}`);
    assert.equal(fs.existsSync(path.join(ws, 'src', 'add.js')), true);
    assert.match(fs.readFileSync(path.join(ws, 'src', 'add.js'), 'utf8'), /a \+ b/);

    // 4. Review (300) + duplicate prevention
    assert.equal(charge('review:t-add:a1', 300), true);
    assert.equal(charge('review:t-add:a1', 300), false);
    assert.equal([...ledger.values()].reduce((s, n) => s + n, 0), 2300);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

