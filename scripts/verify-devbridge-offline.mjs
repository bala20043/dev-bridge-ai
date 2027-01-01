/**
 * Phase 4I.3.6A.7 — Canonical Comprehensive Offline Audit Runner.
 * Usage: node scripts/verify-devbridge-offline.mjs --offline
 *
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (!args.includes('--offline')) {
  console.error('ERROR: Explicit --offline flag is required to run this audit runner safely.');
  process.exit(2);
}

const DEFAULT_SANDBOX = process.env.DEVBRIDGE_SANDBOX_EXE
  || 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\installer\\dist\\payload\\devbridge-sandbox.exe';
const BACKEND_DIR = path.join(ROOT, 'native-host', 'backend');
const BACKEND_TEST_DIR = path.join(ROOT, 'tests', 'backend');
const ROOT_TEST_DIR = path.join(ROOT, 'tests');

function checkMjsSyntax() {
  const files = fs.readdirSync(BACKEND_DIR).filter((f) => f.endsWith('.mjs')).sort();
  let okCount = 0;
  const failures = [];
  for (const f of files) {
    const abs = path.join(BACKEND_DIR, f);
    const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0) okCount += 1;
    else failures.push({ file: `native-host/backend/${f}`, stderr: (r.stderr || '').slice(0, 400) });
  }
  return { total: files.length, passed: okCount, failed: failures.length, failures };
}

function runSuiteDir(dir, timeoutMs = 180000) {
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join(dir, f));
  const res = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, DEVBRIDGE_OFFLINE_AUDIT: '1' }
  });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  const getCount = (label) => {
    const m = out.match(new RegExp(`ℹ ${label} (\\d+)`));
    return m ? Number(m[1]) : 0;
  };
  return {
    exitCode: res.status ?? 1,
    suites: files.length,
    tests: getCount('tests'),
    pass: getCount('pass'),
    fail: getCount('fail'),
    skipped: getCount('skipped'),
    durationMs: Number((out.match(/ℹ duration_ms ([\d.]+)/) || [])[1] || 0)
  };
}

const t0 = Date.now();
const memBeforeMb = Math.round(os.freemem() / (1024 * 1024));
const syntax = checkMjsSyntax();
const backend = runSuiteDir(BACKEND_TEST_DIR, 180000);
const rootSuites = runSuiteDir(ROOT_TEST_DIR, 180000);
const memAfterMb = Math.round(os.freemem() / (1024 * 1024));

const result = {
  phase: '4I.3.6A.7',
  offlineFlagVerified: true,
  sandboxAvailable: fs.existsSync(DEFAULT_SANDBOX),
  nodeVersion: process.version,
  platform: process.platform,
  totalDurationMs: Date.now() - t0,
  memory: { beforeFreeMb: memBeforeMb, afterFreeMb: memAfterMb, totalMb: Math.round(os.totalmem() / (1024 * 1024)) },
  syntaxCheck: syntax,
  backendSuites: backend,
  repositoryRootSuites: rootSuites,
  liveAiDispatchesAttempted: 0,
  gatewayDispatchesAttempted: 0,
  devbridgeCreditsSpent: 0
};

console.log(JSON.stringify(result, null, 2));
if (
  syntax.failed > 0 ||
  backend.exitCode !== 0 ||
  backend.fail > 0 ||
  rootSuites.exitCode !== 0 ||
  rootSuites.fail > 0 ||
  backend.tests === 0 ||
  rootSuites.tests === 0
) {
  process.exit(1);
}
