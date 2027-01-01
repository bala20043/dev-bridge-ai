/**
 * Phase 4I.3.6A.6 — Reusable Offline Audit Runner.
 * Usage: node scripts/verify-phase4i36a6.mjs --offline
 *
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX_EXE = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\installer\\dist\\payload\\devbridge-sandbox.exe';
const BACKEND_TEST_DIR = path.join(ROOT, 'tests', 'backend');

function runBackendSuites() {
  const files = fs.readdirSync(BACKEND_TEST_DIR)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join(BACKEND_TEST_DIR, f));
  const res = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 180000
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
    durationMs: Number((out.match(/ℹ duration_ms ([\d.]+)/) || [])[1] || 0),
    output: out
  };
}

const t0 = Date.now();
const memBeforeMb = Math.round(os.freemem() / (1024 * 1024));
const backend = runBackendSuites();
const memAfterMb = Math.round(os.freemem() / (1024 * 1024));

const summary = {
  phase: '4I.3.6A.6',
  offline: true,
  sandboxAvailable: fs.existsSync(SANDBOX_EXE),
  nodeVersion: process.version,
  platform: process.platform,
  totalDurationMs: Date.now() - t0,
  memory: { beforeFreeMb: memBeforeMb, afterFreeMb: memAfterMb, totalMb: Math.round(os.totalmem() / (1024 * 1024)) },
  backendSuites: {
    suites: backend.suites,
    tests: backend.tests,
    pass: backend.pass,
    fail: backend.fail,
    skipped: backend.skipped,
    exitCode: backend.exitCode,
    durationMs: backend.durationMs
  },
  liveAiRequests: 0,
  gatewayRequests: 0,
  devbridgeCreditsSpent: 0
};

console.log(JSON.stringify(summary, null, 2));
if (backend.exitCode !== 0 || backend.fail > 0) {
  process.stderr.write(backend.output.slice(-4000));
  process.exit(1);
}
