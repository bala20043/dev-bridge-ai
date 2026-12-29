import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildWorkerProvisionPlan,
  restoreWorkerFromRollbackJournal,
  runWorkerSetup,
  type ProvisionActionKind,
  type WorkerOsExecutor
} from '../src/worker/worker-provisioner.js';
import { DedicatedWorkerPipelineAdapter } from '../src/worker/worker-adapter.js';
import { DevBridgeDomainError } from '../src/communication/schemas.js';

function makeDryExecutor(failAtKind?: ProvisionActionKind): {
  executor: WorkerOsExecutor;
  calls: Array<{ kind: ProvisionActionKind; params: Record<string, string> }>;
} {
  const calls: Array<{ kind: ProvisionActionKind; params: Record<string, string> }> = [];
  const executor: WorkerOsExecutor = {
    isDryRun: true,
    async execute(kind, params) {
      calls.push({ kind, params });
      if (failAtKind && kind === failAtKind) {
        return { ok: false, stdout: '', stderr: `Simulated failure at ${kind}`, exitCode: 1 };
      }
      if (kind === 'check_account') {
        return { ok: true, stdout: JSON.stringify({ sid: null, createdNew: false, existingAccount: false }), stderr: '', exitCode: 0 };
      }
      if (kind === 'create_account') {
        return { ok: true, stdout: JSON.stringify({ sid: 'S-1-5-21-999-888-777-1050', createdNew: true, existingAccount: false }), stderr: '', exitCode: 0 };
      }
      if (kind === 'backup_acl') {
        return { ok: true, stdout: 'D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)', stderr: '', exitCode: 0 };
      }
      return { ok: true, stdout: 'ok', stderr: '', exitCode: 0 };
    }
  };
  return { executor, calls };
}

test('offline setup builds narrow plan, writes rollback journal before mutations, and restores cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-prov-'));
  const journalPath = path.join(tmp, 'rollback.json');
  try {
    const plan = buildWorkerProvisionPlan({
      mainUserProfile: 'C:\\Users\\SyntheticUser',
      workerWorkspaceRoot: path.join(tmp, 'worker-ws'),
      devBridgeSourceDir: 'C:\\Users\\SyntheticUser\\Downloads\\devbridge',
      devBridgeInstallDir: 'C:\\Users\\SyntheticUser\\AppData\\Local\\DevBridge AI',
      rollbackJournalPath: journalPath
    });
    assert.equal(plan.accountName, 'DevBridgeWorker');
    assert.ok(plan.protectedPaths.length >= 6);

    const { executor, calls } = makeDryExecutor();
    const res = await runWorkerSetup(
      {
        mainUserProfile: 'C:\\Users\\SyntheticUser',
        workerWorkspaceRoot: path.join(tmp, 'worker-ws'),
        devBridgeSourceDir: 'C:\\Users\\SyntheticUser\\Downloads\\devbridge',
        devBridgeInstallDir: 'C:\\Users\\SyntheticUser\\AppData\\Local\\DevBridge AI',
        rollbackJournalPath: journalPath
      },
      executor
    );
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(res.rollbackRecord.accountCreatedByDevBridge, true);
    assert.equal(res.rollbackRecord.firewallRulesCreated.length, 1);
    assert.ok(calls.some((c) => c.kind === 'backup_acl'));
    assert.ok(calls.some((c) => c.kind === 'apply_deny_ace'));

    // Restore from rollback journal (including removing synthetic account verified by exact SID)
    const { executor: rbExec, calls: rbCalls } = makeDryExecutor();
    const origExec = rbExec.execute.bind(rbExec);
    rbExec.execute = async (kind, params) => {
      if (kind === 'check_account') {
        rbCalls.push({ kind, params });
        return { ok: true, stdout: JSON.stringify({ sid: 'S-1-5-21-999-888-777-1050', createdNew: false, existingAccount: true }), stderr: '', exitCode: 0 };
      }
      return origExec(kind, params);
    };
    const rb = await restoreWorkerFromRollbackJournal(journalPath, rbExec, { removeAccount: true });
    assert.equal(rb.ok, true);
    assert.ok(rbCalls.some((c) => c.kind === 'remove_firewall_rule'));
    assert.ok(rbCalls.some((c) => c.kind === 'restore_acl'));
    assert.ok(rbCalls.some((c) => c.kind === 'remove_account'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('partial setup failure triggers automatic rollback from saved journal', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-prov-fail-'));
  const journalPath = path.join(tmp, 'rollback.json');
  try {
    const { executor, calls } = makeDryExecutor('create_firewall_rule');
    const res = await runWorkerSetup(
      {
        mainUserProfile: 'C:\\Users\\SyntheticUser',
        workerWorkspaceRoot: path.join(tmp, 'worker-ws'),
        rollbackJournalPath: journalPath
      },
      executor
    );
    assert.equal(res.ok, false);
    assert.ok(res.error?.includes('create_firewall_rule'));
    assert.ok(calls.some((c) => c.kind === 'restore_acl'), 'Expected automatic ACL rollback after partial failure');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DedicatedWorkerPipelineAdapter stays fail-closed when credentialProtectionVerified is false', async () => {
  const adapter = new DedicatedWorkerPipelineAdapter({
    pipePath: '\\\\.\\pipe\\devbridge-worker-not-ready',
    brokerPathOverride: path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'devbridge-worker-broker.exe'),
    sandboxLauncherPathOverride: path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'devbridge-sandbox.exe'),
    getEvidence: () => ({
      chatgptConnected: true,
      antigravityConnected: true,
      mcpConnected: true,
      workerAuthVerified: true,
      personalFilesProtected: true,
      credentialProtectionVerified: true
    })
  });
  const readiness = adapter.getReadiness();
  assert.equal(readiness.credentialProtectionVerified, false);
  assert.equal(readiness.automaticExecutionReady, false);
  assert.equal(readiness.legacyRecoveryEnabled, false);

  await assert.rejects(
    () => adapter.requestProposal({ projectId: 'p1', taskId: 't1', payload: {} }),
    (err: unknown) => err instanceof DevBridgeDomainError && err.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'
  );
});

