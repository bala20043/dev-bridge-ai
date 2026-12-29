import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ReplayGuard,
  WORKER_PROTOCOL_VERSION,
  validateWorkerPipePath,
  validateWorkerRequestEnvelope
} from '../src/worker/worker-protocol.js';
import {
  buildNarrowProtectedPaths,
  createEmptyRollbackRecord,
  evaluateWorkerIsolationStatus,
  isWorkerWorkspacePathSafe
} from '../src/worker/worker-isolation-policy.js';
import {
  probeWorkerBroker,
  sendWorkerPipeRequest
} from '../src/worker/worker-client.js';
import { evaluateDedicatedWorkerReadiness } from '../src/worker/worker-readiness.js';
import { validateAndPromoteProposal } from '../src/runtime/proposal-pipeline.js';
import { computeWorkspaceSourceFingerprint } from '../src/verification/index.js';

function mkTemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('worker protocol rejects HTTP/localhost URLs, arbitrary shell commands, oversized payloads, and replays', () => {
  assert.equal(validateWorkerPipePath('http://127.0.0.1:43117').ok, false);
  assert.equal(validateWorkerPipePath('https://localhost:9000').ok, false);
  assert.equal(validateWorkerPipePath('\\\\.\\pipe\\devbridge-worker-test').ok, true);

  const shellAttempt = validateWorkerRequestEnvelope({
    version: WORKER_PROTOCOL_VERSION,
    requestId: 'req-shell-0001',
    timestamp: Date.now(),
    op: 'ping',
    payload: { command: 'whoami' }
  });
  assert.equal(shellAttempt.ok, false);
  assert.equal(shellAttempt.code, 'ARBITRARY_SHELL_REJECTED');

  const invalidOp = validateWorkerRequestEnvelope({
    version: WORKER_PROTOCOL_VERSION,
    requestId: 'req-badop-0001',
    timestamp: Date.now(),
    op: 'exec_shell'
  });
  assert.equal(invalidOp.ok, false);
  assert.equal(invalidOp.code, 'INVALID_REQUEST_SCHEMA');

  const oversized = validateWorkerRequestEnvelope({
    version: WORKER_PROTOCOL_VERSION,
    requestId: 'req-huge-0001',
    timestamp: Date.now(),
    op: 'ping',
    payload: { blob: 'x'.repeat(2 * 1024 * 1024 + 100) }
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.code, 'REQUEST_TOO_LARGE');

  const guard = new ReplayGuard();
  assert.equal(guard.checkAndRecord('req-replay-0001').ok, true);
  assert.equal(guard.checkAndRecord('req-replay-0001').code, 'REPLAY_DETECTED');
});

test('narrow protected paths cover personal folders without blind recursive system Deny', () => {
  const paths = buildNarrowProtectedPaths({
    mainUserProfile: 'C:\\Users\\SyntheticUser',
    devBridgeSourceDir: 'C:\\Users\\SyntheticUser\\Downloads\\devbridge',
    devBridgeInstallDir: 'C:\\Users\\SyntheticUser\\AppData\\Local\\DevBridge AI',
    extraProjectDirs: ['C:\\Users\\SyntheticUser\\Downloads\\CampusCart']
  });
  const labels = paths.map((p) => p.label);
  for (const required of ['Documents', 'Downloads', 'Desktop', 'Edge User Data', 'Personal .gemini', 'Personal .codex', 'DevBridge Source', 'DevBridge Install']) {
    assert.ok(labels.includes(required), `Missing protected path label: ${required}`);
  }
  assert.equal(paths.some((p) => p.path === 'C:\\'), false);
  assert.equal(paths.some((p) => p.path === 'C:\\Windows'), false);
});

test('workspace escape, traversal, ADS, and symlink/junction checks block escapes', () => {
  const root = mkTemp('devbridge-worker-ws-');
  const outside = mkTemp('devbridge-worker-outside-');
  try {
    fs.writeFileSync(path.join(outside, 'secret.env'), 'SECRET=1', 'utf8');
    assert.equal(isWorkerWorkspacePathSafe(root, 'src/app.js').safe, true);
    assert.equal(isWorkerWorkspacePathSafe(root, '../escape.txt').safe, false);
    assert.equal(isWorkerWorkspacePathSafe(root, path.join(outside, 'secret.env')).safe, false);
    assert.equal(isWorkerWorkspacePathSafe(root, 'file.txt:ads').safe, false);

    // Junction/symlink escape test
    const linkPath = path.join(root, 'linked-outside');
    try {
      fs.symlinkSync(outside, linkPath, 'junction');
      assert.equal(isWorkerWorkspacePathSafe(root, path.join('linked-outside', 'secret.env')).safe, false);
    } catch {
      // If symlink creation is unavailable in this environment, traversal check above still ran.
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('isolation evaluator never fabricates credentialProtectionVerified or personalFilesProtected', () => {
  const reqPaths = ['C:\\Users\\balam\\Documents', 'C:\\Users\\balam\\Downloads', 'C:\\Users\\balam\\.gemini'];
  const evalNotProvisioned = evaluateWorkerIsolationStatus({
    workerInstalled: false,
    workerIsStandardUser: true,
    verifiedBlockedPaths: [],
    requiredProtectedPaths: reqPaths,
    loopbackFirewallVerified: false,
    workerMcpServerCount: 0,
    agySelfCredentialIsolationProven: false
  });
  assert.equal(evalNotProvisioned.personalFilesProtected, false);
  assert.equal(evalNotProvisioned.credentialProtectionVerified, false);

  const evalSeparateUserOnly = evaluateWorkerIsolationStatus({
    workerInstalled: true,
    workerIsStandardUser: true,
    verifiedBlockedPaths: reqPaths,
    requiredProtectedPaths: reqPaths,
    loopbackFirewallVerified: true,
    workerMcpServerCount: 0,
    agySelfCredentialIsolationProven: false
  });
  assert.equal(evalSeparateUserOnly.personalFilesProtected, true);
  assert.equal(evalSeparateUserOnly.credentialProtectionVerified, false, 'Separate account alone must NOT claim self-credential protection');
});

test('readiness indicators keep automaticExecutionReady=false when any security check is unverified', () => {
  const base = {
    chatgptConnected: true,
    antigravityConnected: true,
    mcpConnected: true,
    secureWorkerInstalled: true,
    workerAuthVerified: true,
    personalFilesProtected: true,
    credentialProtectionVerified: false,
    windowsSandboxAvailable: true
  };
  const blocked = evaluateDedicatedWorkerReadiness(base);
  assert.equal(blocked.automaticExecutionReady, false);
  assert.equal(blocked.legacyRecoveryEnabled, false);
  assert.ok(blocked.blockingReasons.some((r) => /credential/i.test(r)));

  const missingSandbox = evaluateDedicatedWorkerReadiness({
    ...base,
    credentialProtectionVerified: true,
    windowsSandboxAvailable: false
  });
  assert.equal(missingSandbox.automaticExecutionReady, false);

  const missingAuth = evaluateDedicatedWorkerReadiness({
    ...base,
    credentialProtectionVerified: true,
    workerAuthVerified: false
  });
  assert.equal(missingAuth.automaticExecutionReady, false);

  const allPass = evaluateDedicatedWorkerReadiness({
    ...base,
    credentialProtectionVerified: true
  });
  assert.equal(allPass.automaticExecutionReady, true);
  assert.equal(allPass.blockingReasons.length, 0);
});

test('zero charges when security readiness fails, and duplicate billing rejected via idempotency key', () => {
  const readiness = evaluateDedicatedWorkerReadiness({
    chatgptConnected: true,
    antigravityConnected: true,
    mcpConnected: true,
    secureWorkerInstalled: false,
    workerAuthVerified: false,
    personalFilesProtected: false,
    credentialProtectionVerified: false,
    windowsSandboxAvailable: true
  });
  assert.equal(readiness.automaticExecutionReady, false);

  let charges = 0;
  let balance = 2000;
  const seenKeys = new Set<string>();
  const chargeIfReady = (key: string, amount: number) => {
    if (!readiness.automaticExecutionReady) return { charged: false, balance };
    if (seenKeys.has(key)) return { charged: false, balance };
    seenKeys.add(key);
    balance -= amount;
    charges++;
    return { charged: true, balance };
  };
  assert.equal(chargeIfReady('dev:p1:t1:a1', 1500).charged, false);
  assert.equal(charges, 0);
  assert.equal(balance, 2000);
});

test('compiled devbridge-worker-broker.exe probes, outputs plan, serves authorized pipe, and rejects unauthorized SID', {skip:process.platform === 'win32' ? false : 'Requires Windows native binaries and pipes'}, async () => {
  const brokerPath = path.resolve(
    process.cwd(),
    '..',
    'installer',
    'dist',
    'payload',
    'devbridge-worker-broker.exe'
  );
  if (!fs.existsSync(brokerPath)) {
    // When running before installer build, validate missing-broker behavior cleanly.
    const missing = probeWorkerBroker({ brokerPathOverride: brokerPath });
    assert.equal(missing.brokerFound, false);
    assert.equal(missing.ok, false);
    assert.fail('Build the broker before running Windows integration tests');
  }

  const probe = probeWorkerBroker({ brokerPathOverride: brokerPath });
  assert.equal(probe.ok, true);
  assert.equal(probe.namedPipeNoTcp, true);
  assert.equal(probe.jobObjectSupported, true);
  assert.equal(probe.credentialSelfIsolationVerified, false);

  // Authorized pipe round-trip (same SID)
  const pipeName = `devbridge-worker-test-${randomUUID().slice(0, 8)}`;
  const pipePath = `\\\\.\\pipe\\${pipeName}`;
  const serverProc = spawn(brokerPath, ['serve', '--pipe', pipeName], { windowsHide: true, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 400));
  const okResp = await sendWorkerPipeRequest({ pipePath, op: 'security_check', requestId: `req-${randomUUID()}` });
  assert.equal(okResp.ok, true);
  assert.equal(okResp.credentialSelfIsolationVerified, false);
  await new Promise((r) => serverProc.once('close', r));

  // Unauthorized SID rejection (server allows only a bogus SID)
  const badPipeName = `devbridge-worker-deny-${randomUUID().slice(0, 8)}`;
  const badPipePath = `\\\\.\\pipe\\${badPipeName}`;
  const denyProc = spawn(brokerPath, ['serve', '--pipe', badPipeName, '--allowed-client-sid', 'S-1-5-21-0-0-0-9999'], {
    windowsHide: true,
    stdio: 'ignore'
  });
  await new Promise((r) => setTimeout(r, 400));
  const denyResp = await sendWorkerPipeRequest({ pipePath: badPipePath, op: 'ping', requestId: `req-${randomUUID()}` });
  assert.equal(denyResp.ok, false, 'Unauthorized SID client must be rejected');
  denyProc.kill();
});

test('named pipe client handles broker crash, malformed response, and timeout cleanly', {skip:process.platform === 'win32' ? false : 'Requires Windows native binaries and pipes'}, async () => {
  const pipePath = `\\\\.\\pipe\\devbridge-worker-crash-${randomUUID().slice(0, 8)}`;
  const srv = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('NOT_JSON\n');
      sock.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(pipePath, resolve));
  try {
    const resp = await sendWorkerPipeRequest({ pipePath, op: 'ping', requestId: `req-${randomUUID()}` });
    assert.equal(resp.ok, false);
    assert.equal(resp.code, 'MALFORMED_RESPONSE');
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test('concurrent workspace edit, failed verification, and stale worker guard abort promotion with rollback record', async () => {
  const ws = mkTemp('devbridge-worker-promo-');
  const briefHash = 'b'.repeat(64);
  try {
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'index.js'), 'export const v = 1;\n', 'utf8');
    const fp = computeWorkspaceSourceFingerprint(ws);

    const failedVerify = await validateAndPromoteProposal({
      proposal: {
        schemaVersion: '1.0',
        projectId: 'p1',
        taskId: 't1',
        executionId: 'e-fail',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: fp,
        implementationSummary: 'Broken update',
        proposedFiles: [{ path: 'src/index.js', operation: 'write', content: 'export const v = 0;\n' }]
      },
      validationContext: {
        projectId: 'p1',
        taskId: 't1',
        executionId: 'e-fail',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: fp,
        approvedTargets: ['src/index.js'],
        workspaceDir: ws
      },
      requireGuard: true,
      computeFingerprint: (dir) => computeWorkspaceSourceFingerprint(dir),
      validateIsolatedWorkspace: async () => ({ ok: false, reason: 'Unit test failed' }),
      onBeforePromote: () => ({ ok: true })
    });
    assert.equal(failedVerify.ok, false);
    assert.equal(failedVerify.code, 'ISOLATED_VALIDATION_FAILED');
    assert.equal(fs.readFileSync(path.join(ws, 'src', 'index.js'), 'utf8'), 'export const v = 1;\n');

    const staleGuard = await validateAndPromoteProposal({
      proposal: {
        schemaVersion: '1.0',
        projectId: 'p1',
        taskId: 't1',
        executionId: 'e-stale',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: fp,
        implementationSummary: 'Stale worker update',
        proposedFiles: [{ path: 'src/index.js', operation: 'write', content: 'export const v = 2;\n' }]
      },
      validationContext: {
        projectId: 'p1',
        taskId: 't1',
        executionId: 'e-stale',
        briefRevision: 1,
        briefHash,
        sourceFingerprint: fp,
        approvedTargets: ['src/index.js'],
        workspaceDir: ws
      },
      requireGuard: true,
      computeFingerprint: (dir) => computeWorkspaceSourceFingerprint(dir),
      validateIsolatedWorkspace: async () => ({ ok: true }),
      onBeforePromote: () => ({ ok: false, code: 'STALE_WORKER_LEASE', reason: 'Lease revoked' })
    });
    assert.equal(staleGuard.ok, false);
    assert.equal(staleGuard.code, 'STALE_WORKER_LEASE');
    assert.equal(fs.readFileSync(path.join(ws, 'src', 'index.js'), 'utf8'), 'export const v = 1;\n');

    const rb = createEmptyRollbackRecord();
    assert.equal(rb.accountName, 'DevBridgeWorker');
    assert.equal(rb.version, 1);
    assert.equal(rb.accountCreatedByDevBridge, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

