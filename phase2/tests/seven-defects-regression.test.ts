import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRealEngineAdapters } from '../src/bridge/real-engine-adapters.js';
import { parseProjectBrief } from '../src/verification/index.js';
import {
  restoreWorkerFromRollbackJournal,
  runWorkerSetup,
  writeAtomicJsonFile,
  type WorkerOsExecutor
} from '../src/worker/worker-provisioner.js';
import { DedicatedWorkerPipelineAdapter } from '../src/worker/worker-adapter.js';
import { sendWorkerPipeRequest } from '../src/worker/worker-client.js';
import { DevBridgeDomainError } from '../src/communication/schemas.js';

const brokerExe = () =>
  path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'devbridge-worker-broker.exe');
const sandboxExe = () =>
  path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'devbridge-sandbox.exe');

test('FIX 1: production runWorker invokes dedicatedWorker.requestProposal and cancelTask', {skip:process.platform === 'win32' ? false : 'Requires Windows native binaries and pipes'}, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-fix1-'));
  const storeDir = path.join(base, 'store');
  const ws = path.join(base, 'ws');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  const brief = parseProjectBrief({
    projectId: 'proj-fix1',
    name: 'Fix1 Calc',
    description: 'Create sum module',
    featuresList: ['Create src/sum.js and test/sum.test.mjs'],
    revision: 1
  });
  const reqId = brief.requirements[0].id;

  let proposalCalls = 0;
  let cancelCalls = 0;
  const spyAdapter = new DedicatedWorkerPipelineAdapter({
    pipePath: '\\\\.\\pipe\\devbridge-fix1-spy',
    brokerPathOverride: brokerExe(),
    sandboxLauncherPathOverride: sandboxExe()
  });
  spyAdapter.getReadiness = () => ({
    chatgptConnected: true,
    antigravityConnected: true,
    mcpConnected: true,
    secureWorkerInstalled: true,
    workerAuthVerified: true,
    personalFilesProtected: true,
    credentialProtectionVerified: true,
    windowsSandboxAvailable: true,
    automaticExecutionReady: true,
    legacyRecoveryEnabled: false,
    blockingReasons: []
  });
  spyAdapter.requestProposal = async () => {
    proposalCalls += 1;
    return {
      ok: true,
      requestId: 'req-spy-1',
      data: {
        implementationSummary: 'Implemented sum(a, b)',
        proposedFiles: [
          { path: 'src/sum.js', operation: 'write', content: 'export const sum = (a, b) => a + b;\n' },
          {
            path: 'test/sum.test.mjs',
            operation: 'write',
            content: "import test from 'node:test'; import assert from 'node:assert/strict'; import { sum } from '../src/sum.js'; test('sum', () => assert.equal(sum(2,3),5));\n"
          }
        ]
      }
    };
  };
  spyAdapter.cancelTask = async () => {
    cancelCalls += 1;
    return { ok: true, code: 'CANCELLED' };
  };

  try {
    const adapter = createRealEngineAdapters({
      storeDir,
      restrictedAutomatic: true,
      requirePreventiveIsolation: true,
      dedicatedWorkerAdapter: spyAdapter,
      sandboxLauncherPathOverride: sandboxExe(),
      workspaceGuard: { allowedRoots: [ws] },
      onBeforeProposalPromote: () => ({ ok: true })
    });
    const run = (cancel: boolean) => adapter.runWorker({
      userId: 'u-fix1',
      projectId: 'proj-fix1',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 1,
      task: {
        id: 'task-fix1',
        task_key: 'task-fix1',
        title: 'Create sum module',
        instructions: 'Create src/sum.js and test/sum.test.mjs',
        acceptance_criteria: ['sum(2, 3) === 5'],
        requirement_ids: [reqId],
        target_files: ['src/sum.js', 'test/sum.test.mjs'],
        brief_revision: 1,
        attempt_number: 1
      },
      onProcessSpawned: (proc) => {
        if (cancel) proc.kill('SIGTERM');
        return () => {};
      }
    });
    await assert.rejects(run(true), {code:'JOB_CANCELLED'});
    assert.equal(proposalCalls,0);
    assert.equal(fs.existsSync(path.join(ws,'src','sum.js')),false);
    const out = await run(false);
    assert.equal(proposalCalls, 1, 'Production runWorker must call dedicatedWorker.requestProposal()');
    assert.equal(cancelCalls, 1, 'Production kill hook must call dedicatedWorker.cancelTask()');
    assert.ok(out.passedTests >= 1);
    assert.equal(out.failedTests, 0);
    assert.ok(fs.existsSync(path.join(ws, 'src', 'sum.js')));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FIX 2: readiness never uses hardcoded true values when runtime evidence is missing', () => {
  const adapter = new DedicatedWorkerPipelineAdapter({
    pipePath: '\\\\.\\pipe\\devbridge-fix2-none',
    brokerPathOverride: brokerExe(),
    sandboxLauncherPathOverride: sandboxExe()
  });
  const r = adapter.getReadiness();
  assert.equal(r.chatgptConnected, false);
  assert.equal(r.antigravityConnected, false);
  assert.equal(r.mcpConnected, false);
  assert.equal(r.workerAuthVerified, false);
  assert.equal(r.personalFilesProtected, false);
  assert.equal(r.credentialProtectionVerified, false);
  assert.equal(r.automaticExecutionReady, false);
});

test('FIX 4: existing account collision, SID mismatch, corrupted journal, and failed rollback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-fix4-'));
  const journalPath = path.join(tmp, 'rollback.json');
  try {
    // 4a. Existing account must NEVER be adopted or removed
    const collisionExec: WorkerOsExecutor = {
      isDryRun: true,
      async execute(kind) {
        if (kind === 'check_account') {
          return {
            ok: true,
            stdout: JSON.stringify({ sid: 'S-1-5-21-5-5-5-500', createdNew: false, existingAccount: true }),
            stderr: '',
            exitCode: 0
          };
        }
        throw new Error(`Must not mutate when account collides: ${kind}`);
      }
    };
    const collision = await runWorkerSetup(
      { mainUserProfile: 'C:\\Users\\X', workerWorkspaceRoot: path.join(tmp, 'ws'), rollbackJournalPath: journalPath },
      collisionExec
    );
    assert.equal(collision.ok, false);
    assert.equal(collision.code, 'ACCOUNT_NAME_COLLISION');
    assert.equal(collision.rollbackRecord.accountCreatedByDevBridge, false);

    // 4b. Corrupted journal rejected
    fs.writeFileSync(journalPath, '{not valid json', 'utf8');
    const badRb = await restoreWorkerFromRollbackJournal(journalPath, collisionExec);
    assert.equal(badRb.ok, false);
    assert.equal(badRb.code, 'CORRUPTED_ROLLBACK_JOURNAL');

    // 4c. SID mismatch prevents account deletion and returns ok:false
    writeAtomicJsonFile(journalPath, {
      version: 1,
      createdAt: new Date().toISOString(),
      accountName: 'DevBridgeWorker',
      workerSid: 'S-1-5-21-1-1-1-1001',
      accountCreatedByDevBridge: true,
      modifiedPaths: [],
      firewallRulesCreated: ['DevBridge-Rule'],
      notes: []
    });
    let removedAccount = false;
    const mismatchExec: WorkerOsExecutor = {
      isDryRun: true,
      async execute(kind) {
        if (kind === 'remove_firewall_rule') return { ok: false, stdout: '', stderr: 'Access denied', exitCode: 5 };
        if (kind === 'check_account') {
          return {
            ok: true,
            stdout: JSON.stringify({ sid: 'S-1-5-21-9-9-9-9999', createdNew: false, existingAccount: true }),
            stderr: '',
            exitCode: 0
          };
        }
        if (kind === 'remove_account') removedAccount = true;
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      }
    };
    const mismatchRb = await restoreWorkerFromRollbackJournal(journalPath, mismatchExec, { removeAccount: true });
    assert.equal(mismatchRb.ok, false);
    assert.equal(mismatchRb.code, 'ROLLBACK_INCOMPLETE');
    assert.equal(removedAccount, false, 'Account with mismatched SID must NEVER be removed');
    assert.ok(mismatchRb.failedSteps.some((s) => s.includes('SID_MISMATCH')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIX 5 & FIX 6: concurrent broker cancellation, cross-project isolation, stderr flood safety, and test-mode gating', {skip:process.platform === 'win32' ? false : 'Requires Windows native binaries and pipes'}, async () => {
  const exe = brokerExe();
  assert.ok(fs.existsSync(exe),'Build the native broker before Windows tests');

  // 6a. Without DEVBRIDGE_BROKER_TEST_MODE=1, --allow-test-double must be ignored
  const gatePipe = `devbridge-gate-${randomUUID().slice(0, 8)}`;
  const gateProc = spawn(exe, ['serve', '--pipe', gatePipe, '--allow-test-double'], {
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, DEVBRIDGE_BROKER_TEST_MODE: '0' }
  });
  try {
    await new Promise((r) => setTimeout(r, 350));
    const denied = await sendWorkerPipeRequest({
      pipePath: `\\\\.\\pipe\\${gatePipe}`,
      op: 'generate_proposal',
      projectId: 'p1',
      taskId: 't1',
      payload: { prompt: 'x' }
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'INVALID_WORKER_IDENTITY');
  } finally {
    gateProc.kill();
  }

  // 5 & 6b. Concurrent cancel kills slow generation before timeout; cross-project cancel does not kill it; stderr flood does not deadlock
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-fix5-'));
  try {
    const slowCmd = path.join(tmp, 'slow.cmd');
    fs.writeFileSync(
      slowCmd,
      `@echo off\r\n"${process.execPath}" -e "const s=require('fs').readFileSync(0,'utf8');if(s.includes('FLOOD')){process.stderr.write('E'.repeat(600000));console.log(JSON.stringify({implementationSummary:'Flood OK',proposedFiles:[]}));}else{setTimeout(()=>{console.log(JSON.stringify({implementationSummary:'TooLate',proposedFiles:[]}))},12000)}"\r\n`,
      'utf8'
    );

    const pipeName = `devbridge-conc-${randomUUID().slice(0, 8)}`;
    const proc = spawn(
      path.resolve(path.dirname(exe),'..','worker-test-only.exe'),
      ['serve', '--pipe', pipeName, '--provider-exe', slowCmd, '--allow-test-double', '--max-requests', '4'],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, DEVBRIDGE_BROKER_TEST_MODE: '1' } }
    );
    try {
      await new Promise((r) => setTimeout(r, 350));
      const pipePath = `\\\\.\\pipe\\${pipeName}`;

      // Start slow job for proj-A:task-1
      const tStart = Date.now();
      const slowPromise = sendWorkerPipeRequest({
        pipePath,
        op: 'generate_proposal',
        projectId: 'proj-A',
        taskId: 'task-1',
        payload: { prompt: 'SLOW', attemptNumber: 1, timeoutMs: 15000 },
        timeoutMs: 15000
      });

      await new Promise((r) => setTimeout(r, 400));

      // Cross-project cancel (proj-B) must NOT cancel proj-A
      const wrongCancel = await sendWorkerPipeRequest({
        pipePath,
        op: 'cancel',
        projectId: 'proj-B',
        taskId: 'task-1',
        payload: { attemptNumber: 1 }
      });
      assert.equal(wrongCancel.code, 'NO_ACTIVE_TASK');

      // Authorized cancel for proj-A:task-1 terminates Job Object immediately
      const rightCancel = await sendWorkerPipeRequest({
        pipePath,
        op: 'cancel',
        projectId: 'proj-A',
        taskId: 'task-1',
        payload: { attemptNumber: 1 }
      });
      assert.equal(rightCancel.code, 'CANCELLED');

      const slowRes = await slowPromise;
      const elapsed = Date.now() - tStart;
      assert.equal(slowRes.ok, false);
      assert.equal(slowRes.code, 'JOB_CANCELLED');
      assert.ok(elapsed < 5000, `Expected cancellation well before 15s timeout, took ${elapsed}ms`);

      // Excessive stderr (>512KB) must not deadlock
      const floodRes = await sendWorkerPipeRequest({
        pipePath,
        op: 'generate_proposal',
        projectId: 'proj-A',
        taskId: 'task-flood',
        payload: { prompt: 'FLOOD', attemptNumber: 1, timeoutMs: 8000 },
        timeoutMs: 10000
      });
      assert.equal(floodRes.ok, true);
      assert.equal((floodRes.data as Record<string, unknown>)?.implementationSummary, 'Flood OK');
    } finally {
      proc.kill();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FIX 3: bundled worker-cli.mjs executes plan and check cleanly without mutating OS', {skip:process.platform === 'win32' ? false : 'Requires Windows installer payload'}, () => {
  const cli = path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'backend', 'worker-cli.mjs');
  assert.ok(fs.existsSync(cli),'Build worker CLI before Windows tests');
  const planOut = JSON.parse(execFileSync(process.execPath, [cli, 'plan'], { encoding: 'utf8' }));
  assert.equal(planOut.ok, true);
  assert.equal(planOut.action, 'plan');
  assert.equal(planOut.plan.accountName, 'DevBridgeWorker');
  const check = JSON.parse(execFileSync(process.execPath,[cli,'check','--install-dir',path.resolve(path.dirname(cli),'..')],{encoding:'utf8'}));
  assert.equal(check.scope,'broker-only');
  assert.equal(check.automaticExecutionReady,false);
});

