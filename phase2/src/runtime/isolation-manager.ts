import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createTrustedPolicyEvidence,
  registerNativeSandboxProbe,
  type ExecutionPolicyEvidence,
  type TrustedEnforcementLevel
} from './execution-policy.js';

export interface NativeSandboxProbeResult {
  ok: boolean;
  osSandboxAvailable: boolean;
  launcherPath: string | null;
  mechanism: string;
  platform: string;
  appContainerProbeOk: boolean;
  jobObjectProbeOk: boolean;
  reason: string;
}

export interface SandboxExecutionOptions {
  executable: string;
  args: string[];
  cwd: string;
  writableDirs: string[];
  readonlyDirs?: string[];
  allowNetwork?: boolean;
  timeoutMs?: number;
  maxActiveProcesses?: number;
  env?: Record<string, string>;
  launcherPathOverride?: string | null;
  abortSignal?: AbortSignal;
  /** Optional metadata to attach trusted backend-generated ExecutionPolicyEvidence. */
  evidenceContext?: {
    executionId?: string;
    projectId: string;
    taskId: string;
    attemptNumber: number;
    briefRevision: number;
    briefHash: string;
    authorizedWorkspaceId: string;
    protectedRootIds?: string[];
  };
}

export interface SandboxExecutionResult {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  profileName: string | null;
  appContainerSid: string | null;
  enforcementLevel: TrustedEnforcementLevel;
  mechanism: string;
  jobObjectEnforced: boolean;
  processTreeKilledOnClose: boolean;
  networkAllowed: boolean;
  startedAt: string;
  endedAt: string;
  cleanupOk: boolean;
  error: string | null;
  evidence: ExecutionPolicyEvidence | null;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let cachedProbe: { at: number; result: NativeSandboxProbeResult } | null = null;
const PROBE_CACHE_TTL_MS = 30_000;

export function resetNativeSandboxProbeCache(): void {
  cachedProbe = null;
}

export function resolveSandboxLauncherPath(explicitOverride?: string | null): string | null {
  if (explicitOverride !== undefined) {
    return explicitOverride && fs.existsSync(explicitOverride) ? explicitOverride : null;
  }
  const envPath = process.env.DEVBRIDGE_SANDBOX_EXE?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  // Check both installed layout (<installDir>/devbridge-sandbox.exe) and dev repo layout.
  const candidates = [
    path.resolve(__dirname, '..', 'devbridge-sandbox.exe'),
    path.resolve(__dirname, '..', '..', 'devbridge-sandbox.exe'),
    path.resolve(__dirname, '..', '..', '..', 'devbridge-sandbox.exe'),
    path.resolve(__dirname, '..', '..', '..', 'installer', 'dist', 'payload', 'devbridge-sandbox.exe'),
    path.resolve(__dirname, '..', '..', '..', '..', 'installer', 'dist', 'payload', 'devbridge-sandbox.exe'),
    path.resolve(process.cwd(), 'installer', 'dist', 'payload', 'devbridge-sandbox.exe'),
    path.resolve(process.cwd(), '..', 'installer', 'dist', 'payload', 'devbridge-sandbox.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function probeNativeWindowsSandbox(options: {
  bypassCache?: boolean;
  launcherPathOverride?: string | null;
} = {}): NativeSandboxProbeResult {
  if (process.platform !== 'win32') {
    return {
      ok: false,
      osSandboxAvailable: false,
      launcherPath: null,
      mechanism: 'unsupported-non-windows',
      platform: process.platform,
      appContainerProbeOk: false,
      jobObjectProbeOk: false,
      reason: 'Independent SHA-256 post-execution integrity auditing is available; preventive OS sandbox is not configured.'
    };
  }

  if (
    !options.bypassCache &&
    options.launcherPathOverride === undefined &&
    cachedProbe &&
    Date.now() - cachedProbe.at < PROBE_CACHE_TTL_MS
  ) {
    return cachedProbe.result;
  }

  const launcherPath = resolveSandboxLauncherPath(options.launcherPathOverride);
  if (!launcherPath) {
    const res: NativeSandboxProbeResult = {
      ok: false,
      osSandboxAvailable: false,
      launcherPath: null,
      mechanism: 'windows-appcontainer-missing-launcher',
      platform: 'win32',
      appContainerProbeOk: false,
      jobObjectProbeOk: false,
      reason: 'Windows 11 AppContainer launcher (devbridge-sandbox.exe) is not installed; falling back to POST_EXEC_INTEGRITY_AUDIT until repaired (AppContainer or separate OS user sandbox required).'
    };
    if (options.launcherPathOverride === undefined) {
      cachedProbe = { at: Date.now(), result: res };
    }
    return res;
  }

  try {
    const raw = execFileSync(launcherPath, ['probe'], {
      timeout: 10_000,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const avail = parsed.ok === true && parsed.appContainerProbeOk === true && parsed.jobObjectProbeOk === true;
    const res: NativeSandboxProbeResult = {
      ok: avail,
      osSandboxAvailable: avail,
      launcherPath,
      mechanism: String(parsed.mechanism ?? 'windows-appcontainer-jobobject'),
      platform: 'win32',
      appContainerProbeOk: parsed.appContainerProbeOk === true,
      jobObjectProbeOk: parsed.jobObjectProbeOk === true,
      reason: avail
        ? 'Windows AppContainer + Job Object preventive workspace isolation verified on this host (OS_SANDBOX_ENFORCED).'
        : `Windows AppContainer probe failed: ${String(parsed.error ?? 'unknown error')} (AppContainer or separate OS user sandbox required).`
    };
    if (options.launcherPathOverride === undefined) {
      cachedProbe = { at: Date.now(), result: res };
    }
    return res;
  } catch (err) {
    const res: NativeSandboxProbeResult = {
      ok: false,
      osSandboxAvailable: false,
      launcherPath,
      mechanism: 'windows-appcontainer-probe-error',
      platform: 'win32',
      appContainerProbeOk: false,
      jobObjectProbeOk: false,
      reason: `Windows AppContainer probe failed: ${err instanceof Error ? err.message : String(err)}`
    };
    if (options.launcherPathOverride === undefined) {
      cachedProbe = { at: Date.now(), result: res };
    }
    return res;
  }
}

/**
 * Copies a runtime executable (e.g. node.exe from Program Files) into a user-owned
 * temp folder when needed so non-elevated AppContainer ACL grants always succeed.
 */
function ensureUserOwnedRuntimeDir(executable: string, tempRoot: string): {
  sandboxExecutable: string;
  readonlyDir: string;
} {
  const exeDir = path.dirname(path.resolve(executable));
  const isProgramFiles = /\\Program Files( \(x86\))?\\/i.test(exeDir);
  if (!isProgramFiles) {
    return { sandboxExecutable: path.resolve(executable), readonlyDir: exeDir };
  }
  const rtDir = path.join(tempRoot, 'rt');
  fs.mkdirSync(rtDir, { recursive: true });
  const dstExe = path.join(rtDir, path.basename(executable));
  fs.copyFileSync(executable, dstExe);
  return { sandboxExecutable: dstExe, readonlyDir: rtDir };
}

/**
 * Executes a process inside a genuine OS-enforced Windows AppContainer + Job Object.
 * Returns fail-closed result (`ok: false, enforcementLevel: 'UNSUPPORTED'`) when
 * the native launcher is unavailable or initialization fails. Never falls back silently
 * to unrestricted execution.
 */
export function runInWindowsSandbox(opts: SandboxExecutionOptions): SandboxExecutionResult {
  const startedAt = new Date().toISOString();
  const launcherPath = resolveSandboxLauncherPath(opts.launcherPathOverride);
  if (!launcherPath) {
    return {
      ok: false,
      exitCode: 1,
      timedOut: false,
      stdout: '',
      stderr: '',
      profileName: null,
      appContainerSid: null,
      enforcementLevel: 'UNSUPPORTED',
      mechanism: 'windows-appcontainer-missing-launcher',
      jobObjectEnforced: false,
      processTreeKilledOnClose: false,
      networkAllowed: Boolean(opts.allowNetwork),
      startedAt,
      endedAt: new Date().toISOString(),
      cleanupOk: true,
      error: 'Native Windows sandbox launcher (devbridge-sandbox.exe) not found.',
      evidence: null
    };
  }

  const executionId = opts.evidenceContext?.executionId ?? `sbx-${randomUUID()}`;
  const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-meta-'));
  const cfgPath = path.join(metaDir, 'cfg.json');
  try {
    const rt = ensureUserOwnedRuntimeDir(opts.executable, metaDir);
    const readonlyDirs = Array.from(new Set([rt.readonlyDir, ...(opts.readonlyDirs ?? [])]));
    const cfg = {
      profileName: `DevBridge.Sbx.${randomUUID().replace(/-/g, '')}`,
      executable: rt.sandboxExecutable,
      args: opts.args,
      cwd: path.resolve(opts.cwd),
      writableDirs: opts.writableDirs.map((d) => path.resolve(d)),
      readonlyDirs: readonlyDirs.map((d) => path.resolve(d)),
      allowNetwork: Boolean(opts.allowNetwork),
      timeoutMs: opts.timeoutMs ?? 60_000,
      maxActiveProcesses: opts.maxActiveProcesses ?? 32,
      env: opts.env ?? {}
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

    let raw = '';
    try {
      raw = execFileSync(launcherPath, ['exec', '--config', cfgPath], {
        timeout: (opts.timeoutMs ?? 60_000) + 15_000,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim();
    } catch (err) {
      const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
      raw = e.stdout ? String(e.stdout).trim() : '';
      if (!raw) {
        return {
          ok: false,
          exitCode: 1,
          timedOut: false,
          stdout: '',
          stderr: e.stderr ? String(e.stderr) : '',
          profileName: cfg.profileName,
          appContainerSid: null,
          enforcementLevel: 'UNSUPPORTED',
          mechanism: 'windows-appcontainer-jobobject',
          jobObjectEnforced: false,
          processTreeKilledOnClose: false,
          networkAllowed: Boolean(opts.allowNetwork),
          startedAt,
          endedAt: new Date().toISOString(),
          cleanupOk: true,
          error: e.message ?? 'Sandbox launcher execution failed.',
          evidence: null
        };
      }
    }

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const ok = parsed.ok === true && parsed.enforcementLevel === 'OS_SANDBOX_ENFORCED';
    const endedAt = String(parsed.endedAt ?? new Date().toISOString());
    const enforcementLevel: TrustedEnforcementLevel = ok ? 'OS_SANDBOX_ENFORCED' : 'UNSUPPORTED';

    const evidence = opts.evidenceContext
      ? createTrustedPolicyEvidence({
          enforcementMechanism: String(parsed.mechanism ?? 'windows-appcontainer-jobobject'),
          enforcementLevel,
          executionId,
          projectId: opts.evidenceContext.projectId,
          taskId: opts.evidenceContext.taskId,
          attemptNumber: opts.evidenceContext.attemptNumber,
          briefRevision: opts.evidenceContext.briefRevision,
          briefHash: opts.evidenceContext.briefHash,
          authorizedWorkspaceId: opts.evidenceContext.authorizedWorkspaceId,
          protectedRootIds: opts.evidenceContext.protectedRootIds ?? ['devbridge-backend', 'devbridge-extension', 'runtime-stores'],
          isolationInitResult: ok ? 'ok' : 'failed',
          processTreeEnforcementResult: parsed.jobObjectEnforced === true ? 'ok' : 'failed',
          startedAt: String(parsed.startedAt ?? startedAt),
          endedAt,
          postExecAudit: null,
          violationCount: ok ? 0 : 1,
          violationDetails: ok ? [] : [String(parsed.error ?? 'Sandbox init failed')],
          cleanupConfirmed: parsed.cleanupOk === true
        })
      : null;

    return {
      ok,
      exitCode: Number(parsed.exitCode ?? 1),
      timedOut: parsed.timedOut === true,
      stdout: String(parsed.stdout ?? ''),
      stderr: String(parsed.stderr ?? ''),
      profileName: parsed.profileName ? String(parsed.profileName) : null,
      appContainerSid: parsed.appContainerSid ? String(parsed.appContainerSid) : null,
      enforcementLevel,
      mechanism: String(parsed.mechanism ?? 'windows-appcontainer-jobobject'),
      jobObjectEnforced: parsed.jobObjectEnforced === true,
      processTreeKilledOnClose: parsed.processTreeKilledOnClose === true,
      networkAllowed: parsed.networkAllowed === true,
      startedAt: String(parsed.startedAt ?? startedAt),
      endedAt,
      cleanupOk: parsed.cleanupOk === true,
      error: parsed.error ? String(parsed.error) : null,
      evidence
    };
  } finally {
    try {
      fs.rmSync(metaDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

/**
 * Non-blocking async variant of runInWindowsSandbox() using child_process.spawn().
 * Never blocks the Node.js event loop, supports AbortSignal cancellation (killing
 * the launcher and Job Object), and mints process-local trusted ExecutionPolicyEvidence.
 */
export async function runInWindowsSandboxAsync(opts: SandboxExecutionOptions): Promise<SandboxExecutionResult> {
  const startedAt = new Date().toISOString();
  const launcherPath = resolveSandboxLauncherPath(opts.launcherPathOverride);
  if (!launcherPath) {
    return {
      ok: false,
      exitCode: 1,
      timedOut: false,
      stdout: '',
      stderr: '',
      profileName: null,
      appContainerSid: null,
      enforcementLevel: 'UNSUPPORTED',
      mechanism: 'windows-appcontainer-missing-launcher',
      jobObjectEnforced: false,
      processTreeKilledOnClose: false,
      networkAllowed: Boolean(opts.allowNetwork),
      startedAt,
      endedAt: new Date().toISOString(),
      cleanupOk: true,
      error: 'Native Windows sandbox launcher (devbridge-sandbox.exe) not found.',
      evidence: null
    };
  }

  const executionId = opts.evidenceContext?.executionId ?? `sbx-${randomUUID()}`;
  const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-sbx-meta-'));
  const cfgPath = path.join(metaDir, 'cfg.json');
  try {
    const rt = ensureUserOwnedRuntimeDir(opts.executable, metaDir);
    const readonlyDirs = Array.from(new Set([rt.readonlyDir, ...(opts.readonlyDirs ?? [])]));
    const cfg = {
      profileName: `DevBridge.Sbx.${randomUUID().replace(/-/g, '')}`,
      executable: rt.sandboxExecutable,
      args: opts.args,
      cwd: path.resolve(opts.cwd),
      writableDirs: opts.writableDirs.map((d) => path.resolve(d)),
      readonlyDirs: readonlyDirs.map((d) => path.resolve(d)),
      allowNetwork: Boolean(opts.allowNetwork),
      timeoutMs: opts.timeoutMs ?? 60_000,
      maxActiveProcesses: opts.maxActiveProcesses ?? 32,
      env: opts.env ?? {}
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

    const raw = await new Promise<{ stdout: string; stderr: string; aborted: boolean }>((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let aborted = false;

      const child = spawn(launcherPath, ['exec', '--config', cfgPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        try {
          if (child.pid && process.platform === 'win32') {
            execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
      };

      const killTimer = setTimeout(() => {
        onAbort();
      }, (opts.timeoutMs ?? 60_000) + 15_000);
      killTimer.unref?.();

      if (opts.abortSignal) {
        if (opts.abortSignal.aborted) onAbort();
        else opts.abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        opts.abortSignal?.removeEventListener('abort', onAbort);
        stderr += `\n${err.message}`;
        resolve({ stdout: stdout.trim(), stderr, aborted });
      });
      child.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        opts.abortSignal?.removeEventListener('abort', onAbort);
        resolve({ stdout: stdout.trim(), stderr, aborted });
      });
    });

    if (!raw.stdout) {
      return {
        ok: false,
        exitCode: raw.aborted ? 124 : 1,
        timedOut: raw.aborted,
        stdout: '',
        stderr: raw.stderr,
        profileName: cfg.profileName,
        appContainerSid: null,
        enforcementLevel: 'UNSUPPORTED',
        mechanism: 'windows-appcontainer-jobobject',
        jobObjectEnforced: false,
        processTreeKilledOnClose: false,
        networkAllowed: Boolean(opts.allowNetwork),
        startedAt,
        endedAt: new Date().toISOString(),
        cleanupOk: true,
        error: raw.aborted ? 'Sandboxed execution aborted or timed out.' : 'Sandbox launcher produced no output.',
        evidence: null
      };
    }

    const parsed = JSON.parse(raw.stdout) as Record<string, unknown>;
    const ok = parsed.ok === true && parsed.enforcementLevel === 'OS_SANDBOX_ENFORCED';
    const endedAt = String(parsed.endedAt ?? new Date().toISOString());
    const enforcementLevel: TrustedEnforcementLevel = ok ? 'OS_SANDBOX_ENFORCED' : 'UNSUPPORTED';

    const evidence = opts.evidenceContext
      ? createTrustedPolicyEvidence({
          enforcementMechanism: String(parsed.mechanism ?? 'windows-appcontainer-jobobject'),
          enforcementLevel,
          executionId,
          projectId: opts.evidenceContext.projectId,
          taskId: opts.evidenceContext.taskId,
          attemptNumber: opts.evidenceContext.attemptNumber,
          briefRevision: opts.evidenceContext.briefRevision,
          briefHash: opts.evidenceContext.briefHash,
          authorizedWorkspaceId: opts.evidenceContext.authorizedWorkspaceId,
          protectedRootIds: opts.evidenceContext.protectedRootIds ?? ['devbridge-backend', 'devbridge-extension', 'runtime-stores'],
          isolationInitResult: ok ? 'ok' : 'failed',
          processTreeEnforcementResult: parsed.jobObjectEnforced === true ? 'ok' : 'failed',
          startedAt: String(parsed.startedAt ?? startedAt),
          endedAt,
          postExecAudit: null,
          violationCount: ok ? 0 : 1,
          violationDetails: ok ? [] : [String(parsed.error ?? 'Sandbox init failed')],
          cleanupConfirmed: parsed.cleanupOk === true
        })
      : null;

    return {
      ok,
      exitCode: Number(parsed.exitCode ?? 1),
      timedOut: parsed.timedOut === true,
      stdout: String(parsed.stdout ?? ''),
      stderr: String(parsed.stderr ?? ''),
      profileName: parsed.profileName ? String(parsed.profileName) : null,
      appContainerSid: parsed.appContainerSid ? String(parsed.appContainerSid) : null,
      enforcementLevel,
      mechanism: String(parsed.mechanism ?? 'windows-appcontainer-jobobject'),
      jobObjectEnforced: parsed.jobObjectEnforced === true,
      processTreeKilledOnClose: parsed.processTreeKilledOnClose === true,
      networkAllowed: parsed.networkAllowed === true,
      startedAt: String(parsed.startedAt ?? startedAt),
      endedAt,
      cleanupOk: parsed.cleanupOk === true,
      error: parsed.error ? String(parsed.error) : null,
      evidence
    };
  } finally {
    try {
      fs.rmSync(metaDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}

// Register real native AppContainer probe with execution-policy.ts (no circular import).
registerNativeSandboxProbe((opts) => probeNativeWindowsSandbox(opts));
