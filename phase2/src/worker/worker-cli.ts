import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWorkerProvisionPlan } from './worker-provisioner.js';
import { probeWorkerBroker } from './worker-client.js';

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

async function main(): Promise<void> {
  const action = (process.argv[2] ?? '').trim().toLowerCase();
  const installDir = getArg('--install-dir') ?? process.cwd();
  const journalPath = getArg('--journal') ?? path.join(installDir, 'worker-rollback.json');
  const workspaceRoot = getArg('--workspace-root') ?? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'DevBridgeWorker', 'ws');
  const brokerPath = path.join(installDir, 'devbridge-worker-broker.exe');


  if (action === 'check') {
    const probe = probeWorkerBroker({ brokerPathOverride: fs.existsSync(brokerPath) ? brokerPath : null });
    console.log(JSON.stringify({ ok: probe.ok, action: 'check', scope:'broker-only', automaticExecutionReady:false, probe }));
    process.exit(probe.ok ? 0 : 1);
  }

  if (action === 'plan') {
    const plan = buildWorkerProvisionPlan({
      mainUserProfile: os.homedir(),
      workerWorkspaceRoot: workspaceRoot,
      devBridgeInstallDir: installDir,
      rollbackJournalPath: journalPath
    });
    console.log(JSON.stringify({ ok: true, action: 'plan', plan }));
    return;
  }

  // A per-user bundle is not a trusted elevated provisioning helper.
  // Never let a dry run overwrite a real rollback journal.
  if (action === 'login' || action === 'repair') {
    const code = action === 'login' ? 'WORKER_INTERACTIVE_LOGIN_REQUIRED' : 'WORKER_REPAIR_UNAVAILABLE';
    console.log(JSON.stringify({ok:false, action, code, changed:false}));
    process.exitCode = 1;
    return;
  }
  if (['setup','restore','remove'].includes(action)) {
    console.log(JSON.stringify({ok:false, action, code:'TRUSTED_PROVISIONER_REQUIRED', changed:false}));
    process.exitCode = 1;
    return;
  }

  console.log(JSON.stringify({ ok: false, error: 'Unsupported action. Use plan, setup, check, repair, login, restore, or remove.' }));
  process.exit(2);
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});

