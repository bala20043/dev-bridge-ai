import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ProvisionActionKind,
  ProvisionCommandResult,
  WorkerOsExecutor
} from './worker-provisioner.js';

function runExecFile(
  file: string,
  args: readonly string[],
  timeoutMs = 15_000
): Promise<ProvisionCommandResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as { code?: unknown }).code === 'number'
            ? (err as { code: number }).code
            : 1;
          resolve({
            ok: false,
            stdout: String(stdout ?? ''),
            stderr: String(stderr || err.message),
            exitCode: code
          });
          return;
        }
        resolve({
          ok: true,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: 0
        });
      }
    );
  });
}

function assertSafeAccountName(name: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_-]{2,20}$/.test(name)) {
    throw new Error(`Invalid Windows account name: "${name}".`);
  }
  return name;
}

function assertSafeRuleName(name: string): string {
  if (!/^[A-Za-z0-9_.-]{3,96}$/.test(name)) {
    throw new Error(`Invalid firewall rule name: "${name}".`);
  }
  return name;
}

function assertSafeSid(sid: string): string {
  if (!/^S-1-5-[0-9-]+$/.test(sid)) {
    throw new Error(`Invalid Windows SID: "${sid}".`);
  }
  return sid;
}

function assertSafeAbsolutePath(p: string): string {
  const resolved = path.resolve(p);
  if (!path.isAbsolute(resolved) || /[\0\r\n"']/.test(resolved)) {
    throw new Error(`Unsafe filesystem path: "${p}".`);
  }
  return resolved;
}

export interface RealWindowsOsExecutorOptions {
  allowRealMutations?: boolean;
  commandRunner?: (
    file: string,
    args: readonly string[]
  ) => Promise<ProvisionCommandResult>;
}

/**
 * Production WorkerOsExecutor for Windows 11 Home.
 * - Uses execFile with strict argv arrays (never shell concatenation).
 * - Never accepts, passes, logs, or stores plaintext passwords.
 * - Never adopts or deletes an existing Windows account without matching SID.
 * - Defaults strictly to dry-run unless allowRealMutations === true on win32.
 */
export class RealWindowsOsExecutor implements WorkerOsExecutor {
  public readonly isDryRun: boolean;
  private readonly runner: (
    file: string,
    args: readonly string[]
  ) => Promise<ProvisionCommandResult>;

  public constructor(opts: RealWindowsOsExecutorOptions = {}) {
    this.isDryRun = !(opts.allowRealMutations === true && process.platform === 'win32');
    this.runner = opts.commandRunner ?? runExecFile;
  }

  public async execute(
    kind: ProvisionActionKind,
    params: Record<string, string>
  ): Promise<ProvisionCommandResult> {
    if (this.isDryRun) {
      if (kind === 'check_account') {
        return { ok: true, stdout: JSON.stringify({ sid: null, createdNew: false, existingAccount: false }), stderr: '', exitCode: 0 };
      }
      if (kind === 'create_account') {
        return { ok: true, stdout: JSON.stringify({ sid: 'S-1-5-21-0-0-0-1001', createdNew: true, existingAccount: false }), stderr: '', exitCode: 0 };
      }
      if (kind === 'backup_acl') {
        return { ok: true, stdout: 'D:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)', stderr: '', exitCode: 0 };
      }
      return { ok: true, stdout: `dry-run:${kind}`, stderr: '', exitCode: 0 };
    }

    const ps = 'powershell.exe';
    switch (kind) {
      case 'check_account': {
        const acct = assertSafeAccountName(params.accountName ?? 'DevBridgeWorker');
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `$u = Get-LocalUser -ErrorAction Stop | Where-Object { $_.Name -eq '${acct}' }; if ($u) { @{ sid = $u.SID.Value; createdNew = $false; existingAccount = $true } | ConvertTo-Json -Compress } else { @{ sid = $null; createdNew = $false; existingAccount = $false } | ConvertTo-Json -Compress }`
        ]);
      }
      case 'create_account': {
        const acct = assertSafeAccountName(params.accountName ?? 'DevBridgeWorker');
        // Fail closed on collision; prompt securely via -AsSecureString (no plaintext).
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `$existing = Get-LocalUser -ErrorAction Stop | Where-Object { $_.Name -eq '${acct}' }; if ($existing) { @{ sid = $existing.SID.Value; createdNew = $false; existingAccount = $true } | ConvertTo-Json -Compress; exit 0 }; $pw = Read-Host 'Enter password for ${acct}' -AsSecureString; $u = New-LocalUser -Name '${acct}' -Password $pw -AccountNeverExpires -PasswordNeverExpires; @{ sid = $u.SID.Value; createdNew = $true; existingAccount = $false } | ConvertTo-Json -Compress`
        ]);
      }
      case 'create_workspace': {
        const root = assertSafeAbsolutePath(params.workspaceRoot ?? '');
        fs.mkdirSync(root, { recursive: true });
        return { ok: true, stdout: root, stderr: '', exitCode: 0 };
      }
      case 'backup_acl': {
        const target = assertSafeAbsolutePath(params.path ?? '');
        if (!fs.existsSync(target)) {
          return { ok: true, stdout: '', stderr: '', exitCode: 0 };
        }
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `Write-Output (Get-Acl -LiteralPath '${target}').Sddl`
        ]);
      }
      case 'apply_deny_ace': {
        const target = assertSafeAbsolutePath(params.path ?? '');
        const sid = assertSafeSid(String(params.workerSid ?? '').trim());
        if (!fs.existsSync(target)) {
          return { ok: true, stdout: 'skipped-missing', stderr: '', exitCode: 0 };
        }
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `$acl = Get-Acl -LiteralPath '${target}'; $s = New-Object System.Security.Principal.SecurityIdentifier('${sid}'); $r = New-Object System.Security.AccessControl.FileSystemAccessRule($s, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Deny'); $acl.AddAccessRule($r); Set-Acl -LiteralPath '${target}' -AclObject $acl`
        ]);
      }
      case 'create_firewall_rule': {
        const ruleName = assertSafeRuleName(params.ruleName ?? '');
        const sid = assertSafeSid(String(params.workerSid ?? '').trim());
        const sddl = `D:(A;;CC;;;${sid})`;
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `New-NetFirewallRule -DisplayName '${ruleName}' -Direction Outbound -Action Block -RemoteAddress '127.0.0.0/8','10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','::1/128' -LocalUser '${sddl}' | Out-Null`
        ]);
      }
      case 'remove_firewall_rule': {
        const ruleName = assertSafeRuleName(params.ruleName ?? '');
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`
        ]);
      }
      case 'restore_acl': {
        const target = assertSafeAbsolutePath(params.path ?? '');
        const sddl = String(params.previousSddl ?? '').trim();
        if (!sddl || !fs.existsSync(target)) {
          return { ok: true, stdout: 'skipped-empty', stderr: '', exitCode: 0 };
        }
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `$acl = Get-Acl -LiteralPath '${target}'; $acl.SetSecurityDescriptorSddlForm('${sddl.replace(/'/g, "''")}'); Set-Acl -LiteralPath '${target}' -AclObject $acl`
        ]);
      }
      case 'remove_account': {
        const acct = assertSafeAccountName(params.accountName ?? '');
        const expectedSid = assertSafeSid(String(params.expectedSid ?? '').trim());
        // Require BOTH name and exact SID match before removing any account.
        return await this.runner(ps, [
          '-NoProfile',
          '-Command',
          `$u = Get-LocalUser -ErrorAction Stop | Where-Object { $_.Name -eq '${acct}' }; if (-not $u) { exit 0 }; if ($u.SID.Value -ne '${expectedSid}') { Write-Error 'SID_MISMATCH'; exit 5 }; Remove-LocalUser -SID $u.SID -ErrorAction Stop`
        ]);
      }
      default:
        return { ok: false, stdout: '', stderr: `Unsupported action: ${String(kind)}`, exitCode: 2 };
    }
  }
}
