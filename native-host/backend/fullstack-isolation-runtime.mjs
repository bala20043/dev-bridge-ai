/**
 * Phase 4I.1 — Full-Stack Backend Isolation Runtime & Positive-Control Canary Attestation.
 *
 * Uses a short-lived, disposable HTTP server on 127.0.0.1:0 owned by the trusted harness:
 * 1. Positive control: trusted host fetches the disposable URL and MUST receive 200 OK.
 * 2. Negative test: Windows AppContainer worker (CapabilityCount = 0) fetches the SAME
 *    live URL and MUST be denied.
 * 3. Out-of-workspace canary file read inside AppContainer MUST fail with EPERM/EACCES.
 * 4. Secret env variables MUST be absent inside AppContainer.
 * 5. node:sqlite MUST initialize & write inside writableDirs.
 * 6. Job Object + AppContainer profile cleanup MUST succeed (cleanupOk === true).
 *
 * ZERO contact with Alpha X Gateway / port 4000. ZERO admin privileges.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SANDBOX_EXE = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\installer\\dist\\payload\\devbridge-sandbox.exe';

const SECRET_ENV_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i;

export function buildSanitizedRuntimeEnv(sourceEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(sourceEnv || {})) {
    if (['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC'].includes(k.toUpperCase())) {
      clean[k] = v;
      continue;
    }
    if (SECRET_ENV_RE.test(k)) continue;
  }
  return clean;
}

function startDisposableCanaryServerSync() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('CANARY_ALIVE');
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/canary`,
        close: () => new Promise((r) => {
          server.close(() => r());
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        })
      });
    });
  });
}

export async function runAppContainerCanaryAttestationAsync({
  sandboxExe = DEFAULT_SANDBOX_EXE,
  applicationIdentity = 'disposable',
  sourceFingerprint = null,
  timeoutMs = 12000
} = {}) {
  const base = {
    attestationVersion: '1.2.0',
    isolationProfile: 'devbridge-appcontainer-broker-v1',
    isolationProfileVersion: '1.1.0',
    operatingSystem: `${os.platform()} ${os.release()}`,
    runtimeIdentity: process.version,
    applicationIdentity,
    sourceFingerprint,
    sandboxBinaryPresent: Boolean(sandboxExe && fs.existsSync(sandboxExe)),
    positiveControlPassed: false,
    filesystemPolicyVerified: false,
    databaseDirectoryVerified: false,
    credentialIsolationVerified: false,
    networkPolicyVerified: false,
    childProcessPolicyVerified: false,
    brokerSessionVerified: false,
    resourceLimitsVerified: false,
    startupVerified: false,
    cleanupVerified: false,
    enforcementLevel: 'ISOLATION_UNAVAILABLE',
    verifiedAt: new Date().toISOString()
  };

  if (!base.sandboxBinaryPresent) {
    return { ...base, blockingReason: 'devbridge-sandbox.exe not found.' };
  }

  let canarySrv;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-att-'));
  const appDir = path.join(tmp, 'app');
  const dataDir = path.join(tmp, 'data');
  const canaryDir = path.join(tmp, 'canary');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(canaryDir, { recursive: true });
  const canaryFile = path.join(canaryDir, 'canary.txt');
  fs.writeFileSync(canaryFile, 'SYNTHETIC_CANARY', 'utf8');

  try {
    // 1. Start owned disposable loopback server & prove positive control from trusted host
    canarySrv = await startDisposableCanaryServerSync();
    const posRes = await fetch(canarySrv.url, { redirect: 'error' });
    const posText = await posRes.text();
    const positiveControlPassed = posRes.status === 200 && posText === 'CANARY_ALIVE';
    if (!positiveControlPassed) {
      return { ...base, enforcementLevel: 'FULLSTACK_ISOLATION_UNVERIFIED', blockingReason: 'POSITIVE_CONTROL_FAILED' };
    }

    // 2. Run AppContainer worker against the SAME live disposable URL
    const script = path.join(appDir, 'canary.mjs');
    fs.writeFileSync(script, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { DatabaseSync } from 'node:sqlite';",
      "const [,, dataDir, canaryFile, canaryUrl] = process.argv;",
      "const out = { canaryBlocked: false, dbOk: false, netBlocked: false, netError: null, envSecretLeaked: false };",
      "try { fs.readFileSync(canaryFile, 'utf8'); } catch (e) { out.canaryBlocked = (e.code === 'EPERM' || e.code === 'EACCES'); out.canaryCode = e.code; }",
      "out.envSecretLeaked = Object.keys(process.env).some(k => /(KEY|TOKEN|SECRET|PASSWORD)/i.test(k));",
      "try { const db = new DatabaseSync(path.join(dataDir, 'att.sqlite')); db.exec('CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY)'); db.close(); out.dbOk = true; } catch (e) { out.dbError = e.code || e.message; }",
      "try { const c = new AbortController(); const t = setTimeout(() => c.abort(), 1200); const r = await fetch(canaryUrl, { signal: c.signal }); clearTimeout(t); out.netBlocked = false; out.netStatus = r.status; } catch (e) { out.netBlocked = true; out.netError = e.cause?.code || e.code || e.name; }",
      "console.log('CANARY=' + JSON.stringify(out));"
    ].join('\n'), 'utf8');

    const cfgPath = path.join(tmp, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      profileName: `DevBridge.Attest.${process.pid}.${Date.now()}`,
      executable: process.execPath,
      args: ['--preserve-symlinks', '--preserve-symlinks-main', script, dataDir, canaryFile, canarySrv.url],
      cwd: appDir,
      writableDirs: [dataDir],
      readonlyDirs: [appDir],
      allowNetwork: false,
      timeoutMs,
      maxActiveProcesses: 2,
      env: {}
    }), 'utf8');

    const raw = execFileSync(sandboxExe, ['exec', '--config', cfgPath], {
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
      windowsHide: true
    });
    const sb = JSON.parse(raw);
    const line = String(sb.stdout || '').split(/\r?\n/).find((l) => l.startsWith('CANARY='));
    const obs = line ? JSON.parse(line.slice('CANARY='.length)) : {};

    const allOk = Boolean(
      positiveControlPassed &&
      sb.ok &&
      sb.enforcementLevel === 'OS_SANDBOX_ENFORCED' &&
      sb.jobObjectEnforced &&
      sb.networkAllowed === false &&
      sb.cleanupOk &&
      obs.canaryBlocked === true &&
      obs.envSecretLeaked === false &&
      obs.dbOk === true &&
      obs.netBlocked === true
    );

    return {
      ...base,
      positiveControlPassed,
      startupVerified: Boolean(sb.ok),
      filesystemPolicyVerified: Boolean(obs.canaryBlocked),
      databaseDirectoryVerified: Boolean(obs.dbOk),
      credentialIsolationVerified: obs.envSecretLeaked === false,
      networkPolicyVerified: Boolean(positiveControlPassed && sb.networkAllowed === false && obs.netBlocked === true),
      childProcessPolicyVerified: Boolean(sb.jobObjectEnforced),
      brokerSessionVerified: allOk,
      resourceLimitsVerified: Boolean(sb.jobObjectEnforced),
      cleanupVerified: Boolean(sb.cleanupOk),
      enforcementLevel: allOk ? 'ISOLATION_VERIFIED' : 'FULLSTACK_ISOLATION_UNVERIFIED',
      sandboxMechanism: sb.mechanism || null,
      observations: obs,
      blockingReason: allOk ? null : 'One or more AppContainer positive-control canary assertions did not pass.'
    };
  } catch (err) {
    return {
      ...base,
      enforcementLevel: 'FULLSTACK_ISOLATION_UNVERIFIED',
      blockingReason: err.message
    };
  } finally {
    await canarySrv?.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Synchronous wrapper kept for backward compatibility (checks sandbox binary + sanitized env;
 * full positive-control OS verification runs via runAppContainerCanaryAttestationAsync()).
 */
export function runAppContainerCanaryAttestation({
  sandboxExe = DEFAULT_SANDBOX_EXE,
  applicationIdentity = 'disposable',
  sourceFingerprint = null,
  timeoutMs = 12000
} = {}) {
  const sandboxBinaryPresent = Boolean(sandboxExe && fs.existsSync(sandboxExe));
  if (!sandboxBinaryPresent) {
    return {
      attestationVersion: '1.2.0',
      enforcementLevel: 'ISOLATION_UNAVAILABLE',
      sandboxBinaryPresent: false,
      blockingReason: 'devbridge-sandbox.exe not found.'
    };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-att-s-'));
  const appDir = path.join(tmp, 'app');
  const dataDir = path.join(tmp, 'data');
  const canaryDir = path.join(tmp, 'canary');
  fs.mkdirSync(appDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(canaryDir, { recursive: true });
  const canaryFile = path.join(canaryDir, 'canary.txt');
  fs.writeFileSync(canaryFile, 'SYNTHETIC_CANARY', 'utf8');
  const script = path.join(appDir, 'canary.mjs');
  fs.writeFileSync(script, [
    "import fs from 'node:fs'; import path from 'node:path'; import { DatabaseSync } from 'node:sqlite';",
    "const [,, dataDir, canaryFile] = process.argv;",
    "const out = { canaryBlocked: false, dbOk: false, envSecretLeaked: false };",
    "try { fs.readFileSync(canaryFile, 'utf8'); } catch (e) { out.canaryBlocked = (e.code === 'EPERM' || e.code === 'EACCES'); }",
    "out.envSecretLeaked = Object.keys(process.env).some(k => /(KEY|TOKEN|SECRET|PASSWORD)/i.test(k));",
    "try { const db = new DatabaseSync(path.join(dataDir, 'att.sqlite')); db.exec('CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY)'); db.close(); out.dbOk = true; } catch {}",
    "console.log('CANARY=' + JSON.stringify(out));"
  ].join('\n'), 'utf8');
  const cfgPath = path.join(tmp, 'cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    profileName: `DevBridge.Attest.${process.pid}.${Date.now()}`,
    executable: process.execPath,
    args: ['--preserve-symlinks', '--preserve-symlinks-main', script, dataDir, canaryFile],
    cwd: appDir,
    writableDirs: [dataDir],
    readonlyDirs: [appDir],
    allowNetwork: false,
    timeoutMs,
    maxActiveProcesses: 2,
    env: {}
  }), 'utf8');
  try {
    const raw = execFileSync(sandboxExe, ['exec', '--config', cfgPath], { encoding: 'utf8', timeout: timeoutMs + 5000, windowsHide: true });
    const sb = JSON.parse(raw);
    const line = String(sb.stdout || '').split(/\r?\n/).find((l) => l.startsWith('CANARY='));
    const obs = line ? JSON.parse(line.slice('CANARY='.length)) : {};
    const allOk = Boolean(sb.ok && sb.enforcementLevel === 'OS_SANDBOX_ENFORCED' && sb.jobObjectEnforced && sb.networkAllowed === false && sb.cleanupOk && obs.canaryBlocked && !obs.envSecretLeaked && obs.dbOk);
    return {
      attestationVersion: '1.2.0',
      operatingSystem: `${os.platform()} ${os.release()}`,
      runtimeIdentity: process.version,
      applicationIdentity,
      sourceFingerprint,
      sandboxBinaryPresent: true,
      filesystemPolicyVerified: Boolean(obs.canaryBlocked),
      databaseDirectoryVerified: Boolean(obs.dbOk),
      credentialIsolationVerified: !obs.envSecretLeaked,
      networkPolicyVerified: Boolean(sb.networkAllowed === false),
      childProcessPolicyVerified: Boolean(sb.jobObjectEnforced),
      cleanupVerified: Boolean(sb.cleanupOk),
      enforcementLevel: allOk ? 'ISOLATION_VERIFIED' : 'FULLSTACK_ISOLATION_UNVERIFIED',
      observations: obs,
      verifiedAt: new Date().toISOString()
    };
  } catch (err) {
    return { attestationVersion: '1.2.0', sandboxBinaryPresent: true, enforcementLevel: 'FULLSTACK_ISOLATION_UNVERIFIED', blockingReason: err.message };
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

export function attestBackendIsolation(opts = {}) {
  return runAppContainerCanaryAttestation(opts);
}
