import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import {
  buildNarrowProtectedPaths,
  createEmptyRollbackRecord,
  type WorkerRollbackRecord
} from './worker-isolation-policy.js';

export type ProvisionActionKind =
  | 'check_account'
  | 'create_account'
  | 'create_workspace'
  | 'backup_acl'
  | 'apply_deny_ace'
  | 'create_firewall_rule'
  | 'remove_firewall_rule'
  | 'restore_acl'
  | 'remove_account';

export interface ProvisionCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface WorkerOsExecutor {
  execute(kind: ProvisionActionKind, params: Record<string, string>): Promise<ProvisionCommandResult>;
  isDryRun: boolean;
}

export interface ProvisionPlanOptions {
  accountName?: string;
  mainUserProfile: string;
  workerWorkspaceRoot: string;
  devBridgeSourceDir?: string;
  devBridgeInstallDir?: string;
  extraProjectDirs?: readonly string[];
  rollbackJournalPath: string;
}

export interface ProvisionResult {
  ok: boolean;
  code?: string;
  dryRun: boolean;
  stepsCompleted: string[];
  rollbackRecord: WorkerRollbackRecord;
  rollbackOk?: boolean;
  failedRollbackSteps?: string[];
  error?: string;
}

const rollbackEntrySchema = z.strictObject({
  path: z.string().min(1),
  previousSddl: z.string(),
  action: z.enum(['added_deny_ace', 'created_workspace'])
});

export const workerRollbackRecordSchema = z.strictObject({
  version: z.literal(1),
  createdAt: z.string().min(1),
  accountName: z.literal('DevBridgeWorker'),
  workerSid: z.string().regex(/^S-1-5-[0-9-]+$/).nullable(),
  accountCreatedByDevBridge: z.boolean(),
  modifiedPaths: z.array(rollbackEntrySchema),
  firewallRulesCreated: z.array(z.string().min(1)),
  notes: z.array(z.string())
});

export function writeAtomicJsonFile(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function loadValidatedRollbackJournal(journalPath: string): {
  ok: boolean;
  code?: string;
  error?: string;
  record?: WorkerRollbackRecord;
} {
  if (!fs.existsSync(journalPath)) {
    return { ok: false, code: 'JOURNAL_NOT_FOUND', error: 'Rollback journal not found.' };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    const parsed = workerRollbackRecordSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        code: 'CORRUPTED_ROLLBACK_JOURNAL',
        error: `Rollback journal schema invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
      };
    }
    return { ok: true, record: parsed.data };
  } catch (err) {
    return {
      ok: false,
      code: 'CORRUPTED_ROLLBACK_JOURNAL',
      error: `Failed to parse rollback journal: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

export function buildWorkerProvisionPlan(options: ProvisionPlanOptions): {
  accountName: string;
  workspaceRoot: string;
  protectedPaths: string[];
  firewallRuleName: string;
  rollbackJournalPath: string;
} {
  const accountName = options.accountName ?? 'DevBridgeWorker';
  const protectedPaths = buildNarrowProtectedPaths({
    mainUserProfile: options.mainUserProfile,
    devBridgeSourceDir: options.devBridgeSourceDir,
    devBridgeInstallDir: options.devBridgeInstallDir,
    extraProjectDirs: options.extraProjectDirs
  }).map((p) => p.path);
  return {
    accountName,
    workspaceRoot: path.resolve(options.workerWorkspaceRoot),
    protectedPaths,
    firewallRuleName: `DevBridge-${accountName}-BlockLocal`,
    rollbackJournalPath: path.resolve(options.rollbackJournalPath)
  };
}

/**
 * Safely parses structured create_account output.
 * Never adopts an existing account or assumes ownership without createdNew===true.
 */
function parseAccountResult(rawStdout: string): {
  sid: string | null;
  createdNew: boolean;
  existingAccount: boolean;
} {
  const trimmed = rawStdout.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      return {
        sid: typeof obj.sid === 'string' && /^S-1-5-[0-9-]+$/.test(obj.sid) ? obj.sid : null,
        createdNew: obj.createdNew === true,
        existingAccount: obj.existingAccount === true
      };
    } catch {
      return { sid: null, createdNew: false, existingAccount: false };
    }
  }
  return { sid: null, createdNew: false, existingAccount: false };
}

function lookup(raw: string) {
  try {
    const result = JSON.parse(raw);
    if (result.createdNew !== false) return null;
    if (result.existingAccount === false && result.sid === null) return { existingAccount:false, sid:null };
    if (result.existingAccount === true && typeof result.sid === 'string' && /^S-1-5-(?:[0-9]+-)*[0-9]+$/.test(result.sid))
      return { existingAccount:true, sid:result.sid as string };
  } catch { /* Unknown is never proof of absence. */ }
  return null;
}

export async function runWorkerSetup(
  options: ProvisionPlanOptions,
  executor: WorkerOsExecutor
): Promise<ProvisionResult> {
  const plan = buildWorkerProvisionPlan(options);
  const record = createEmptyRollbackRecord(plan.accountName);
  const stepsCompleted: string[] = [];

  const persistJournal = () => {
    writeAtomicJsonFile(plan.rollbackJournalPath, record);
  };

  // Refuse to adopt or overwrite an existing account with the same name.
  const preCheck = await executor.execute('check_account', { accountName: plan.accountName });
  const existing = preCheck.ok ? lookup(preCheck.stdout) : null;
  if (!existing || fs.existsSync(plan.rollbackJournalPath) && !existing.existingAccount) {
    return {ok:false, code: !existing ? 'ACCOUNT_LOOKUP_FAILED' : 'JOURNAL_ALREADY_EXISTS',
      dryRun:executor.isDryRun, stepsCompleted, rollbackRecord:record, error:'Cannot confirm a clean setup state.'};
  }
  {
    if (existing.existingAccount) {
      return {
        ok: false,
        code: 'ACCOUNT_NAME_COLLISION',
        dryRun: executor.isDryRun,
        stepsCompleted,
        rollbackRecord: record,
        error: `Existing Windows account "${plan.accountName}" already exists. DevBridge will never adopt or modify an unrelated existing account.`
      };
    }
  }

  // Persist initial rollback journal atomically BEFORE any mutation attempt.
  persistJournal();

  try {
    const acct = await executor.execute('create_account', { accountName: plan.accountName });
    if (!acct.ok) {
      return {
        ok: false,
        code: 'ACCOUNT_CREATE_FAILED',
        dryRun: executor.isDryRun,
        stepsCompleted,
        rollbackRecord: record,
        error: acct.stderr || 'Account creation failed.'
      };
    }
    const parsedAcct = parseAccountResult(acct.stdout);
    if (parsedAcct.existingAccount || !parsedAcct.createdNew || !parsedAcct.sid) {
      return {
        ok: false,
        code: parsedAcct.existingAccount ? 'ACCOUNT_NAME_COLLISION' : 'INVALID_ACCOUNT_RESULT',
        dryRun: executor.isDryRun,
        stepsCompleted,
        rollbackRecord: record,
        error: parsedAcct.existingAccount
          ? `Account "${plan.accountName}" already existed and was NOT created by DevBridge; aborting without recording ownership.`
          : 'create_account did not confirm createdNew=true and a valid Windows SID.'
      };
    }

    record.workerSid = parsedAcct.sid;
    record.accountCreatedByDevBridge = true;
    stepsCompleted.push('create_account');
    persistJournal();

    const ws = await executor.execute('create_workspace', { workspaceRoot: plan.workspaceRoot });
    if (!ws.ok) {
      throw new Error(ws.stderr || 'Failed to create worker workspace root.');
    }
    record.modifiedPaths.push({ path: plan.workspaceRoot, previousSddl: '', action: 'created_workspace' });
    stepsCompleted.push('create_workspace');
    persistJournal();

    for (const targetPath of plan.protectedPaths) {
      const backup = await executor.execute('backup_acl', { path: targetPath });
      if (!backup.ok) {
        throw new Error(`Failed to back up ACL for ${targetPath}: ${backup.stderr}`);
      }
      record.modifiedPaths.push({
        path: targetPath,
        previousSddl: backup.stdout.trim(),
        action: 'added_deny_ace'
      });
      persistJournal();

      const deny = await executor.execute('apply_deny_ace', {
        path: targetPath,
        accountName: plan.accountName,
        workerSid: record.workerSid
      });
      if (!deny.ok) {
        throw new Error(`Failed to apply narrow Deny ACE for ${targetPath}: ${deny.stderr}`);
      }
      stepsCompleted.push(`apply_deny_ace:${path.basename(targetPath)}`);
    }

    const fw = await executor.execute('create_firewall_rule', {
      ruleName: plan.firewallRuleName,
      workerSid: record.workerSid
    });
    if (!fw.ok) {
      throw new Error(fw.stderr || 'Failed to create loopback/LAN firewall rule.');
    }
    record.firewallRulesCreated.push(plan.firewallRuleName);
    stepsCompleted.push('create_firewall_rule');
    persistJournal();

    return { ok: true, dryRun: executor.isDryRun, stepsCompleted, rollbackRecord: record };
  } catch (err) {
    const rb = await restoreWorkerFromRollbackJournal(plan.rollbackJournalPath, executor, {
      removeAccount: true
    });
    return {
      ok: false,
      code: rb.ok ? 'SETUP_FAILED_ROLLED_BACK' : 'ROLLBACK_INCOMPLETE',
      dryRun: executor.isDryRun,
      stepsCompleted,
      rollbackRecord: record,
      rollbackOk: rb.ok,
      failedRollbackSteps: rb.failedSteps,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function restoreWorkerFromRollbackJournal(
  journalPath: string,
  executor: WorkerOsExecutor,
  options: { removeAccount?: boolean } = {}
): Promise<{ ok: boolean; code?: string; restoredSteps: string[]; failedSteps: string[]; error?: string }> {
  const loaded = loadValidatedRollbackJournal(journalPath);
  if (!loaded.ok || !loaded.record) {
    return {
      ok: false,
      code: loaded.code ?? 'CORRUPTED_ROLLBACK_JOURNAL',
      restoredSteps: [],
      failedSteps: ['load_journal'],
      error: loaded.error
    };
  }
  const record = loaded.record;
  const restoredSteps: string[] = [];
  const failedSteps: string[] = [];

  for (const ruleName of [...record.firewallRulesCreated].reverse()) {
    const res = await executor.execute('remove_firewall_rule', { ruleName });
    if (res.ok) restoredSteps.push(`remove_firewall_rule:${ruleName}`);
    else failedSteps.push(`remove_firewall_rule:${ruleName}: ${res.stderr || 'failed'}`);
  }

  for (const entry of [...record.modifiedPaths].reverse()) {
    if (entry.action === 'added_deny_ace' && entry.previousSddl) {
      const res = await executor.execute('restore_acl', {
        path: entry.path,
        previousSddl: entry.previousSddl
      });
      if (res.ok) restoredSteps.push(`restore_acl:${path.basename(entry.path)}`);
      else failedSteps.push(`restore_acl:${path.basename(entry.path)}: ${res.stderr || 'failed'}`);
    }
  }

  if (options.removeAccount && record.accountCreatedByDevBridge) {
    if (!record.workerSid) {
      failedSteps.push('remove_account: missing authoritative workerSid in journal');
    } else {
      // Verify current account SID matches the recorded owned SID BEFORE removal.
      const check = await executor.execute('check_account', { accountName: record.accountName });
      const info = check.ok ? lookup(check.stdout) : null;
      if (!info) {
        failedSteps.push('remove_account:ACCOUNT_LOOKUP_FAILED');
      } else if (!info.existingAccount) {
        restoredSteps.push(`remove_account:already_absent:${record.accountName}`);
      } else if (info.sid !== record.workerSid) {
        failedSteps.push(`remove_account:SID_MISMATCH expected=${record.workerSid} actual=${info.sid ?? 'unknown'}`);
      } else {
        const res = await executor.execute('remove_account', {
          accountName: record.accountName,
          expectedSid: record.workerSid
        });
        if (res.ok) restoredSteps.push(`remove_account:${record.accountName}`);
        else failedSteps.push(`remove_account:${record.accountName}: ${res.stderr || 'failed'}`);
      }
    }
  }

  return {
    ok: failedSteps.length === 0,
    code: failedSteps.length === 0 ? undefined : 'ROLLBACK_INCOMPLETE',
    restoredSteps,
    failedSteps,
    error: failedSteps.length === 0 ? undefined : `Rollback incomplete: ${failedSteps.join('; ')}`
  };
}
