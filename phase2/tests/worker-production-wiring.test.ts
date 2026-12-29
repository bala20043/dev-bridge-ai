import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RealWindowsOsExecutor } from '../src/worker/windows-os-executor.js';
import { sendWorkerPipeRequest } from '../src/worker/worker-client.js';
import { evaluateDedicatedWorkerCapability } from '../src/core/provider-capabilities.js';
import { createRealEngineAdapters } from '../src/bridge/real-engine-adapters.js';
import { DevBridgeDomainError } from '../src/communication/schemas.js';

function brokerPath(): string {
  return path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'devbridge-worker-broker.exe');
}

function sandboxPath(): string {
  return path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'devbridge-sandbox.exe');
}

test('RealWindowsOsExecutor defaults to dry-run and validates inputs strictly without plaintext passwords', async () => {
  const dryExec = new RealWindowsOsExecutor();
  assert.equal(dryExec.isDryRun, true);
  const r = await dryExec.execute('create_account', { accountName: 'DevBridgeWorker' });
  assert.equal(r.ok, true);
  const parsedAcct = JSON.parse(r.stdout) as { sid: string; createdNew: boolean; existingAccount: boolean };
  assert.ok(parsedAcct.sid.startsWith('S-1-5-21-'));
  assert.equal(parsedAcct.createdNew, true);
  assert.equal(parsedAcct.existingAccount, false);

  const seenCalls: Array<{ file: string; args: readonly string[] }> = [];
  const fakeLiveExec = new RealWindowsOsExecutor({
    allowRealMutations: true,
    commandRunner: async (file, args) => {
      seenCalls.push({ file, args });
      return { ok: true, stdout: 'S-1-5-21-1-2-3-1099', stderr: '', exitCode: 0 };
    }
  });
  await fakeLiveExec.execute('create_account', { accountName: 'DevBridgeWorker' });
  if (process.platform === 'win32') {
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].file, 'powershell.exe');
    assert.ok(seenCalls[0].args.join(' ').includes('-AsSecureString'));
    await assert.rejects(() => fakeLiveExec.execute('create_account', { accountName: 'bad;whoami' }));
    await assert.rejects(() => fakeLiveExec.execute('remove_firewall_rule', { ruleName: 'bad;rule' }));
  }
});

test('evaluateDedicatedWorkerCapability stays fail-closed even when broker and sandbox exist', () => {
  const cap = evaluateDedicatedWorkerCapability({
    chatgptConnected: true,
    antigravityConnected: true,
    mcpConnected: true,
    workerAuthVerified: true,
    personalFilesProtected: true,
    credentialProtectionVerified: true,
    brokerPathOverride: brokerPath(),
    sandboxLauncherPathOverride: sandboxPath()
  });
  assert.equal(cap.credentialProtectionVerified, false);
  assert.equal(cap.automaticExecutionReady, false);
  assert.equal(cap.legacyRecoveryEnabled, false);
});

test('real-engine-adapters blocks dedicatedWorkerPipePath when credential protection is unverified', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-wpipe-store-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-wpipe-ws-'));
  try {
    const adapter = createRealEngineAdapters({
      storeDir,
      restrictedAutomatic: true,
      requirePreventiveIsolation: true,
      dedicatedWorkerPipePath: '\\\\.\\pipe\\devbridge-worker-offline-test',
      dedicatedWorkerBrokerPath: brokerPath(),
      sandboxLauncherPathOverride: sandboxPath(),
      workspaceGuard: { allowedRoots: [ws] }
    });
    await assert.rejects(
      async () => { await adapter.assertAutomaticExecutionAllowed?.('antigravity'); },
      (err: unknown) => err instanceof DevBridgeDomainError && err.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'
    );
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('compiled devbridge-worker-broker.exe enforces worker identity, generates proposal via double, rejects shell payload, and times out cleanly', {skip:process.platform === 'win32' ? false : 'Requires Windows native binaries and pipes'}, async () => {
  const exe = brokerPath();
  assert.ok(fs.existsSync(exe),'Build the native broker before Windows tests');

  // 1. Without --allow-test-double, running as main user must reject generate_proposal with INVALID_WORKER_IDENTITY
  const idPipe = `devbridge-wbid-${randomUUID().slice(0, 8)}`;
  const idProc = spawn(exe, ['serve', '--pipe', idPipe], { windowsHide: true, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 350));
  const idResp = await sendWorkerPipeRequest({
    pipePath: `\\\\.\\pipe\\${idPipe}`,
    op: 'generate_proposal',
    taskId: 't-id-1',
    payload: { prompt: 'hello' }
  });
  assert.equal(idResp.ok, false);
  assert.equal(idResp.code, 'INVALID_WORKER_IDENTITY');
  await new Promise((r) => idProc.once('close', r));

  // 2. With --allow-test-double + fake .cmd provider double: generate valid JSON proposal, reject shell, enforce timeout
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-wgen-'));
  try {
    const fakeProvider = path.join(tmp, 'fake-provider.cmd');
    fs.writeFileSync(
      fakeProvider,
      `@echo off\r\n"${process.execPath}" -e "const fs=require('fs');const s=fs.readFileSync(0,'utf8');if(s.includes('HANG')){setTimeout(()=>{},15000)}else{console.log(JSON.stringify({implementationSummary:'Double OK',proposedFiles:[{path:'src/a.js',operation:'write',content:'export const a=1;'}]}))}"\r\n`,
      'utf8'
    );

    const genPipe = `devbridge-wbgen-${randomUUID().slice(0, 8)}`;
    const genProc = spawn(
      path.resolve(path.dirname(exe),'..','worker-test-only.exe'),
      ['serve', '--pipe', genPipe, '--provider-exe', fakeProvider, '--allow-test-double', '--max-requests', '3'],
      { windowsHide: true, stdio: 'ignore', env: { ...process.env, DEVBRIDGE_BROKER_TEST_MODE: '1' } }
    );
    try {
      await new Promise((r) => setTimeout(r, 350));

      // 2a. Valid proposal generation
      const okGen = await sendWorkerPipeRequest({
        pipePath: `\\\\.\\pipe\\${genPipe}`,
        op: 'generate_proposal',
        taskId: 't-gen-1',
        payload: { prompt: 'Build a.js', timeoutMs: 10000 }
      });
      assert.equal(okGen.ok, true);
      assert.equal(okGen.credentialSelfIsolationVerified, false);
      assert.equal((okGen.data as Record<string, unknown>)?.implementationSummary, 'Double OK');

      // 2b. Arbitrary shell payload rejected
      const badShell = await sendWorkerPipeRequest({
        pipePath: `\\\\.\\pipe\\${genPipe}`,
        op: 'generate_proposal',
        taskId: 't-gen-2',
        payload: { prompt: 'hi', command: 'whoami' }
      });
      assert.equal(badShell.ok, false);
      assert.equal(badShell.code, 'ARBITRARY_SHELL_REJECTED');

      // 2c. Timeout triggers Job Object termination
      const timedOut = await sendWorkerPipeRequest({
        pipePath: `\\\\.\\pipe\\${genPipe}`,
        op: 'generate_proposal',
        taskId: 't-gen-3',
        payload: { prompt: 'HANG', timeoutMs: 600 },
        timeoutMs: 8000
      });
      assert.equal(timedOut.ok, false);
      assert.equal(timedOut.code, 'WORKER_TIMEOUT');
    } finally {
      genProc.kill();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

