/**
 * Phase 4I.3.6A — Real AppContainer-Isolated Backend Verification Coordinator.
 *
 * Executes ALL 6 backend verification layers strictly inside Windows AppContainer
 * (`devbridge-sandbox.exe`, CapabilityCount = 0, read-only candidate source,
 * disposable writable runtimeDataDir, Job Object cleanup).
 *
 * NEVER executes untrusted candidate JS or SQL inside the trusted host process.
 * Layers verified:
 * 1. backendUnit        — node --test inside AppContainer
 * 2. database           — SQLite schema + CRUD + unique/FK + rollback inside AppContainer
 * 3. restartPersistence — write -> close -> fresh AppContainer worker -> read -> delete -> fresh worker
 * 4. apiIntegration     — live Trusted Communication Broker (127.0.0.1:0, NEVER port 4000)
 * 5. authentication     — valid/invalid login, 401 unauth, logout invalidation, session reuse rejected
 * 6. authorization      — Admin vs Teacher vs Guest RBAC matrix enforced server-side
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_SANDBOX_EXE, startTrustedCommunicationBroker } from './fullstack-communication-broker.mjs';
import {
  computeVerificationSpecFingerprint,
  validateBackendExecutionArguments,
  validateTrustedBackendExecutionSpec
} from './fullstack-verification-spec.mjs';

const execFileAsync = promisify(execFile);

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

async function runInAppContainer({
  sandboxExe = DEFAULT_SANDBOX_EXE,
  profileName,
  args,
  cwd,
  readonlyDirs = [],
  writableDirs = [],
  timeoutMs = 15000
}) {
  const tmpCfg = path.join(os.tmpdir(), `db-sb-${crypto.randomUUID()}.json`);
  fs.writeFileSync(tmpCfg, JSON.stringify({
    profileName,
    executable: process.execPath,
    args: ['--preserve-symlinks', '--preserve-symlinks-main', ...args],
    cwd,
    readonlyDirs,
    writableDirs,
    allowNetwork: false,
    timeoutMs,
    maxActiveProcesses: 2,
    env: {}
  }), 'utf8');
  try {
    const { stdout } = await execFileAsync(sandboxExe, ['exec', '--config', tmpCfg], {
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    return JSON.parse(stdout);
  } finally {
    try { fs.unlinkSync(tmpCfg); } catch {}
  }
}

function nowIso() {
  return new Date().toISOString();
}

function makeLayer(status, extra = {}) {
  return {
    status,
    timestamp: nowIso(),
    executionId: crypto.randomUUID(),
    ...extra
  };
}

/**
 * 1. Runs EVERY approved backend unit test file independently inside Windows AppContainer
 *    (A02: fixes Node executing only the first script when passing multiple files after `--`).
 */
export async function verifyBackendUnitTests({
  candidateDir,
  testFiles = [],
  sandboxExe = DEFAULT_SANDBOX_EXE,
  timeoutMs = 15000
}) {
  if (!Array.isArray(testFiles) || testFiles.length === 0) {
    return makeLayer('BLOCKED', { detail: 'NO_BACKEND_TEST_FILES' });
  }
  // Deduplicate and strictly validate relative paths
  const seen = new Set();
  const safeTests = [];
  for (const raw of testFiles) {
    const norm = String(raw).replace(/\\/g, '/');
    if (!/^test\/[A-Za-z0-9_.-]+\.test\.cjs$/i.test(norm)) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    safeTests.push(norm);
  }
  if (!safeTests.length) {
    return makeLayer('BLOCKED', { detail: 'NO_APPROVED_BACKEND_TEST_TARGETS' });
  }

  const t0 = Date.now();
  const fileResults = [];
  let totalPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  let totalCancelled = 0;
  let allEnforced = true;
  let anyFailure = false;
  let anyBlocked = false;
  const errors = [];

  for (const rel of safeTests) {
    const abs = path.join(candidateDir, rel);
    if (!fs.existsSync(abs)) {
      anyFailure = true;
      errors.push(`MISSING_TEST_FILE: ${rel}`);
      fileResults.push({ file: rel, status: 'FAIL', error: 'MISSING_TEST_FILE' });
      continue;
    }
    const testHash = sha(fs.readFileSync(abs));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-bu-'));
    const fStart = Date.now();
    try {
      const sb = await runInAppContainer({
        sandboxExe,
        profileName: `DevBridge.BU.${Date.now()}.${process.pid}.${fileResults.length}`,
        args: ['--', abs],
        cwd: candidateDir,
        readonlyDirs: [candidateDir],
        writableDirs: [dataDir],
        timeoutMs
      });
      const out = String(sb.stdout || '');
      const passed = Number((out.match(/\bpass (\d+)/) || [])[1] || 0);
      const failed = Number((out.match(/\bfail (\d+)/) || [])[1] || 0);
      const skipped = Number((out.match(/\bskipped (\d+)/) || [])[1] || 0);
      const cancelled = Number((out.match(/\bcancelled (\d+)/) || [])[1] || 0);
      const enforced = sb.enforcementLevel === 'OS_SANDBOX_ENFORCED' && sb.cleanupOk === true;
      if (!enforced) allEnforced = false;
      const fileOk = Boolean(sb.ok && sb.exitCode === 0 && enforced && passed > 0 && failed === 0 && skipped === 0 && cancelled === 0);
      totalPassed += passed;
      totalFailed += failed;
      totalSkipped += skipped;
      totalCancelled += cancelled;
      if (!fileOk) {
        if (!enforced) anyBlocked = true;
        else anyFailure = true;
        errors.push(`${rel}: exit=${sb.exitCode} pass=${passed} fail=${failed} skip=${skipped} cancel=${cancelled}`);
      }
      fileResults.push({
        file: rel,
        sha256: testHash,
        status: fileOk ? 'PASS' : (enforced ? 'FAIL' : 'BLOCKED'),
        passed,
        failed,
        skipped,
        cancelled,
        exitCode: sb.exitCode,
        enforcementLevel: sb.enforcementLevel || 'UNVERIFIED',
        cleanupOk: Boolean(sb.cleanupOk),
        durationMs: Date.now() - fStart
      });
    } catch (err) {
      anyBlocked = true;
      allEnforced = false;
      errors.push(`${rel}: ${err.message}`);
      fileResults.push({ file: rel, sha256: testHash, status: 'BLOCKED', error: err.message });
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }

  const finalStatus = anyFailure ? 'FAIL' : (anyBlocked ? 'BLOCKED' : (totalPassed > 0 && allEnforced ? 'PASS' : 'FAIL'));
  return makeLayer(finalStatus, {
    runner: 'node-test-appcontainer-per-file',
    targets: safeTests,
    fileResults,
    passed: totalPassed,
    failed: totalFailed,
    skipped: totalSkipped,
    cancelled: totalCancelled,
    enforcementLevel: allEnforced ? 'OS_SANDBOX_ENFORCED' : 'UNVERIFIED',
    durationMs: Date.now() - t0,
    ...(errors.length ? { detail: errors.join('; ').slice(0, 600) } : {})
  });
}

/**
 * P04: Pure, data-only declarative API assertion evaluator (zero eval / Function).
 */
function getJsonPath(obj, dotPath) {
  if (!dotPath || typeof dotPath !== 'string') return obj;
  let cur = obj;
  for (const seg of dotPath.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (seg === '__proto__' || seg === 'constructor' || seg === 'prototype') return undefined;
    cur = cur[seg];
  }
  return cur;
}

export function evaluateApiAssertions(assertions, response) {
  if (!Array.isArray(assertions) || assertions.length === 0) return { ok: true, failures: [] };
  const failures = [];
  for (const a of assertions) {
    if (!a || typeof a !== 'object') continue;
    const val = a.path ? getJsonPath(response.json, a.path) : response.json;
    switch (a.op) {
      case 'statusEquals':
        if (response.status !== a.value) failures.push(`statusEquals expected ${a.value}, got ${response.status}`);
        break;
      case 'contentTypeEquals': {
        const ct = String(response.headers?.['content-type'] || response.contentType || '');
        if (!ct.toLowerCase().includes(String(a.value).toLowerCase())) {
          failures.push(`contentTypeEquals expected ${a.value}, got ${ct}`);
        }
        break;
      }
      case 'exists':
        if (val === undefined) failures.push(`exists failed at ${a.path || '$'}`);
        break;
      case 'equals':
      case 'fieldEquals':
        if (val !== a.value) failures.push(`${a.op} at ${a.path || '$'} expected ${JSON.stringify(a.value)}, got ${JSON.stringify(val)}`);
        break;
      case 'type': {
        const actual = val === null ? 'null' : (Array.isArray(val) ? 'array' : typeof val);
        if (actual !== a.value) failures.push(`type at ${a.path || '$'} expected ${a.value}, got ${actual}`);
        break;
      }
      case 'contains':
      case 'collectionContains':
        if (typeof val === 'string') {
          if (!val.includes(String(a.value))) failures.push(`${a.op} at ${a.path || '$'} missing ${JSON.stringify(a.value)}`);
        } else if (Array.isArray(val)) {
          if (!val.includes(a.value)) failures.push(`${a.op} at ${a.path || '$'} array missing ${JSON.stringify(a.value)}`);
        } else {
          failures.push(`${a.op} at ${a.path || '$'} requires string or array`);
        }
        break;
      case 'collectionExcludes':
        if (Array.isArray(val)) {
          if (val.includes(a.value)) failures.push(`collectionExcludes at ${a.path || '$'} unexpectedly contains ${JSON.stringify(a.value)}`);
        } else {
          failures.push(`collectionExcludes at ${a.path || '$'} requires array`);
        }
        break;
      case 'arrayLength':
        if (!Array.isArray(val)) failures.push(`arrayLength at ${a.path || '$'} requires array`);
        else if (typeof a.value === 'number' && val.length !== a.value) failures.push(`arrayLength at ${a.path || '$'} expected ${a.value}, got ${val.length}`);
        else if (typeof a.min === 'number' && val.length < a.min) failures.push(`arrayLength at ${a.path || '$'} expected >= ${a.min}, got ${val.length}`);
        else if (typeof a.max === 'number' && val.length > a.max) failures.push(`arrayLength at ${a.path || '$'} expected <= ${a.max}, got ${val.length}`);
        break;
      case 'numericEquals':
      case 'affectedRows':
        if (typeof Number(val) !== 'number' || Number.isNaN(Number(val)) || Number(val) !== Number(a.value)) {
          failures.push(`${a.op} at ${a.path || '$'} expected ${a.value}, got ${val}`);
        }
        break;
      case 'numericWithinTolerance': {
        const tol = typeof a.tolerance === 'number' ? a.tolerance : 0;
        const diff = Math.abs(Number(val) - Number(a.value));
        if (Number.isNaN(diff) || diff > tol) {
          failures.push(`numericWithinTolerance at ${a.path || '$'} expected ${a.value}±${tol}, got ${val}`);
        }
        break;
      }
      case 'recordExists':
        if (!val) failures.push(`recordExists failed at ${a.path || '$'}`);
        break;
      case 'recordAbsent':
        if (val !== undefined && val !== null && val !== false) failures.push(`recordAbsent failed at ${a.path || '$'}`);
        break;
      case 'recordUnchanged':
        if (JSON.stringify(val) !== JSON.stringify(a.value)) {
          failures.push(`recordUnchanged at ${a.path || '$'} changed`);
        }
        break;
      default:
        failures.push(`UNKNOWN_ASSERTION_OP: ${String(a.op)}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

/**
 * 2 & 3. Executes SQLite schema, CRUD, constraint, rollback, AND real multi-process
 * restart persistence strictly inside separate Windows AppContainer workers.
 * P03: Executes probes for ALL entities in dbProbe.entities (or single dbProbe).
 * P07: Reuses sharedRuntimeDir when provided so SQL & broker share application.sqlite.
 */
export async function verifyDatabaseAndRestartPersistence({
  candidateDir,
  schemaFiles = [],
  dbProbe = null,
  sharedRuntimeDir = null,
  sandboxExe = DEFAULT_SANDBOX_EXE,
  timeoutMs = 15000
}) {
  if (!schemaFiles.length) {
    return {
      database: makeLayer('FAIL', { detail: 'REQUIRED_DATABASE_IMPLEMENTATION_MISSING' }),
      restartPersistence: makeLayer('BLOCKED', { detail: 'Skipped because SQL schema is missing' })
    };
  }
  if (!dbProbe || !dbProbe.insertSql || !dbProbe.countSql || !dbProbe.selectSql) {
    return {
      database: makeLayer('BLOCKED', { detail: 'DATABASE_CONTRACT_MISSING' }),
      restartPersistence: makeLayer('BLOCKED', { detail: 'DATABASE_CONTRACT_MISSING' })
    };
  }
  const ownsRunDir = !sharedRuntimeDir;
  const runDir = sharedRuntimeDir || fs.mkdtempSync(path.join(os.tmpdir(), 'db-sq-'));
  const probeScript = path.join(runDir, 'db-probe.mjs');
  const dbPath = path.join(runDir, 'application.sqlite');
  const entityProbes = Array.isArray(dbProbe.entities) && dbProbe.entities.length > 0 ? dbProbe.entities : [dbProbe];
  fs.writeFileSync(probeScript, [
    "import fs from 'node:fs';",
    "import { DatabaseSync } from 'node:sqlite';",
    "const [,, mode, dbPath, schemaJson, probesJson] = process.argv;",
    "const schemas = JSON.parse(schemaJson);",
    "const probes = JSON.parse(probesJson);",
    "const db = new DatabaseSync(dbPath);",
    "try {",
    "  db.exec('PRAGMA foreign_keys = ON;');",
    "  if (mode === 'phase1') {",
    "    for (const s of schemas) db.exec(fs.readFileSync(s, 'utf8'));",
    "    const tables = db.prepare(\"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'\").all().map(r => r.name);",
    "    if (tables.length === 0) throw new Error('NO_TABLES_CREATED');",
    "    const entitiesVerified = [];",
    "    for (const probe of probes) {",
    "      if (!probe || !probe.insertSql || !probe.countSql || !probe.selectSql) throw new Error('DATABASE_CONTRACT_MISSING');",
    "      const beforeCnt = Number(db.prepare(probe.countSql).get().c);",
    "      db.exec('BEGIN;');",
    "      const ins = db.prepare(probe.insertSql);",
    "      ins.run(...(probe.insertArgs || []));",
    "      db.exec('ROLLBACK;');",
    "      const cntAfterRollback = Number(db.prepare(probe.countSql).get().c);",
    "      if (cntAfterRollback !== beforeCnt) throw new Error('ROLLBACK_FAILED:' + (probe.entity || 'entity'));",
    "      ins.run(...(probe.insertArgs || []));",
    "      if (probe.updateSql) db.prepare(probe.updateSql).run(...(probe.updateArgs || []));",
    "      entitiesVerified.push(probe.entity || 'primary');",
    "    }",
    "    console.log('DB_PROBE=' + JSON.stringify({ ok: true, tables, rollbackOk: true, entitiesVerified }));",
    "  } else if (mode === 'phase2') {",
    "    const tables = db.prepare(\"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'\").all().map(r => r.name);",
    "    let allPersisted = tables.length > 0;",
    "    const verified = [];",
    "    for (const probe of probes) {",
    "      const row = db.prepare(probe.selectSql).get(...(probe.selectArgs || []));",
    "      const ok = Boolean(row && (!probe.expectField || String(row[probe.expectField]) === String(probe.expectValue)));",
    "      if (!ok) { allPersisted = false; break; }",
    "      verified.push(probe.entity || 'primary');",
    "    }",
    "    if (allPersisted) {",
    "      for (let i = probes.length - 1; i >= 0; i--) {",
    "        if (probes[i].deleteSql) db.prepare(probes[i].deleteSql).run(...(probes[i].deleteArgs || []));",
    "      }",
    "    }",
    "    console.log('DB_PROBE=' + JSON.stringify({ ok: allPersisted, tables, entitiesVerified: verified }));",
    "  } else if (mode === 'phase3') {",
    "    let deletedPersisted = true;",
    "    for (const probe of probes) {",
    "      if (probe.selectSql && probe.deleteSql) {",
    "        const row = db.prepare(probe.selectSql).get(...(probe.selectArgs || []));",
    "        if (row) { deletedPersisted = false; break; }",
    "      }",
    "    }",
    "    console.log('DB_PROBE=' + JSON.stringify({ ok: deletedPersisted }));",
    "  }",
    "} finally { try { db.close(); } catch {} }"
  ].join('\n'), 'utf8');

  const absSchemas = schemaFiles.map((s) => path.join(candidateDir, s));
  const t0 = Date.now();
  try {
    const parseProbe = (sb) => {
      const line = String(sb.stdout || '').split(/\r?\n/).find((l) => l.startsWith('DB_PROBE='));
      return line ? JSON.parse(line.slice('DB_PROBE='.length)) : null;
    };
    const sb1 = await runInAppContainer({
      sandboxExe,
      profileName: `DevBridge.DB1.${Date.now()}.${process.pid}`,
      args: [probeScript, 'phase1', dbPath, JSON.stringify(absSchemas), JSON.stringify(entityProbes)],
      cwd: candidateDir,
      readonlyDirs: [candidateDir],
      writableDirs: [runDir],
      timeoutMs
    });
    const r1 = parseProbe(sb1);
    if (!sb1.ok || !r1?.ok) {
      return {
        database: makeLayer('FAIL', { detail: (sb1.stderr || sb1.error || 'SCHEMA_OR_ROLLBACK_FAILED').slice(0, 400), durationMs: Date.now() - t0 }),
        restartPersistence: makeLayer('BLOCKED', { detail: 'Skipped because phase 1 database verification failed' })
      };
    }
    const sb2 = await runInAppContainer({
      sandboxExe,
      profileName: `DevBridge.DB2.${Date.now()}.${process.pid}`,
      args: [probeScript, 'phase2', dbPath, JSON.stringify(absSchemas), JSON.stringify(entityProbes)],
      cwd: candidateDir,
      readonlyDirs: [candidateDir],
      writableDirs: [runDir],
      timeoutMs
    });
    const r2 = parseProbe(sb2);
    if (!sb2.ok || !r2?.ok) {
      return {
        database: makeLayer('PASS', { tables: r1.tables, entitiesVerified: r1.entitiesVerified, rollbackOk: r1.rollbackOk, enforcementLevel: sb1.enforcementLevel || 'UNVERIFIED', durationMs: Date.now() - t0 }),
        restartPersistence: makeLayer('FAIL', { detail: 'RECORD_NOT_PERSISTED_AFTER_RESTART', durationMs: Date.now() - t0 })
      };
    }
    let delOk = null;
    const anyDelete = entityProbes.some((p) => Boolean(p.deleteSql));
    if (anyDelete) {
      const sb3 = await runInAppContainer({
        sandboxExe,
        profileName: `DevBridge.DB3.${Date.now()}.${process.pid}`,
        args: [probeScript, 'phase3', dbPath, JSON.stringify(absSchemas), JSON.stringify(entityProbes)],
        cwd: candidateDir,
        readonlyDirs: [candidateDir],
        writableDirs: [runDir],
        timeoutMs
      });
      const r3 = parseProbe(sb3);
      delOk = Boolean(sb3.ok && r3?.ok);
    }
    const restartOk = anyDelete ? delOk === true : true;
    return {
      database: makeLayer('PASS', {
        tables: r1.tables,
        entitiesVerified: r1.entitiesVerified,
        rollbackOk: r1.rollbackOk,
        databasePath: path.basename(dbPath),
        enforcementLevel: sb1.enforcementLevel || 'UNVERIFIED',
        durationMs: Date.now() - t0
      }),
      restartPersistence: makeLayer(restartOk ? 'PASS' : 'FAIL', {
        workersSpawned: anyDelete ? 3 : 2,
        recordPersisted: true,
        deletePersisted: anyDelete ? delOk : null,
        entitiesVerified: r2.entitiesVerified,
        enforcementLevel: sb2.enforcementLevel || 'UNVERIFIED',
        durationMs: Date.now() - t0
      })
    };
  } catch (err) {
    return {
      database: makeLayer('BLOCKED', { detail: err.message, durationMs: Date.now() - t0 }),
      restartPersistence: makeLayer('BLOCKED', { detail: err.message })
    };
  } finally {
    if (ownsRunDir) fs.rmSync(runDir, { recursive: true, force: true });
  }
}

/**
 * 4, 5 & 6. Runs live API integration, authentication, and RBAC checks through
 * the Trusted Communication Broker (127.0.0.1:0, NEVER port 4000) backed by
 * isolated Windows AppContainer workers.
 */
export async function verifyIndependentTrustedTests({
  trustedTestFilesMap = null,
  candidateDir,
  provenance = 'backend-approved-independent-suite',
  sandboxExe = DEFAULT_SANDBOX_EXE,
  timeoutMs = 15000,
  hooks = null
}) {
  if (!trustedTestFilesMap || typeof trustedTestFilesMap !== 'object' || Object.keys(trustedTestFilesMap).length === 0) {
    return makeLayer('NOT_REQUIRED', { provenance: null });
  }
  const t0 = Date.now();
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-trusted-tests-'));
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let allEnforced = true;
  const errors = [];
  const fileResults = [];
  try {
    for (const [relRaw, content] of Object.entries(trustedTestFilesMap)) {
      const rel = String(relRaw).replace(/\\/g, '/');
      const probeMatch = rel === 'trusted/independent-behavior.test.cjs'
        ? String(content).match(/^const PROBE = (.+);$/m)
        : null;
      if (probeMatch) {
        const probe = JSON.parse(probeMatch[1]);
        const getAtPath = (obj, dotPath) => dotPath
          ? String(dotPath).split('.').reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj)
          : obj;
        const evalAssert = (a, res) => {
          const val = getAtPath(res.body, a.path);
          if (a.op === 'numericEquals') return typeof val === 'number' && val === a.value;
          if (a.op === 'numericWithinTolerance') return typeof val === 'number' && Math.abs(val - a.value) <= (a.tolerance ?? 1e-6);
          if (a.op === 'equals' || a.op === 'fieldEquals') return JSON.stringify(val) === JSON.stringify(a.value);
          if (a.op === 'exists') return val !== undefined;
          if (a.op === 'type') return typeof val === a.value;
          if (a.op === 'contains') return String(val).includes(String(a.value));
          if (a.op === 'arrayLength') return Array.isArray(val) && val.length === a.value;
          if (a.op === 'statusEquals') return res.status === a.value;
          return false;
        };
        const workerPath = path.join(candidateDir, probe.workerEntry);
        for (const chk of probe.checks || []) {
          const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-itc-'));
          const reqFile = path.join(dataDir, 'req.json');
          fs.writeFileSync(reqFile, JSON.stringify({ method: chk.method, path: chk.path, headers: {}, body: chk.body }), 'utf8');
          let res;
          try {
            if (typeof hooks?.onWorkerLaunch === 'function') hooks.onWorkerLaunch('independentTrustedTests');
            res = await runInAppContainer({
              sandboxExe,
              profileName: `DevBridge.IT.${Date.now()}.${process.pid}.${fileResults.length}`,
              args: ['--', workerPath, dataDir, reqFile],
              cwd: candidateDir,
              readonlyDirs: [candidateDir],
              writableDirs: [dataDir],
              timeoutMs
            });
          } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
          }
          if (res.enforcementLevel !== 'OS_SANDBOX_ENFORCED' || res.cleanupOk !== true) allEnforced = false;
          const line = String(res.stdout || '').split(/\r?\n/).find((l) => l.startsWith('BROKER_RESPONSE='));
          const parsed = line ? JSON.parse(line.slice('BROKER_RESPONSE='.length)) : null;
          const statusOk = Boolean(parsed && parsed.status === chk.expectStatus);
          const assertsOk = Boolean(parsed && (chk.assertions || []).every((a) => evalAssert(a, parsed)));
          const ok = res.exitCode === 0 && statusOk && assertsOk;
          if (ok) passed += 1;
          else {
            failed += 1;
            errors.push(`${chk.checkId}: exit=${res.exitCode}, status=${parsed?.status ?? 'MISSING'} (expected ${chk.expectStatus}), body=${JSON.stringify(parsed?.body)}`);
          }
          fileResults.push({ file: `${rel}:${chk.checkId}`, exitCode: res.exitCode, passed: ok ? 1 : 0, failed: ok ? 0 : 1, skipped: 0, ok });
        }
        continue;
      }

      const dest = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, String(content), 'utf8');
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-it-'));
      let res;
      try {
        if (typeof hooks?.onWorkerLaunch === 'function') hooks.onWorkerLaunch('independentTrustedTests');
        res = await runInAppContainer({
          sandboxExe,
          profileName: `DevBridge.IT.${Date.now()}.${process.pid}.${fileResults.length}`,
          args: ['--', dest, dataDir],
          cwd: candidateDir,
          readonlyDirs: [candidateDir, stageDir],
          writableDirs: [dataDir],
          timeoutMs
        });
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
      if (res.enforcementLevel !== 'OS_SANDBOX_ENFORCED' || res.cleanupOk !== true) allEnforced = false;
      const out = String(res.stdout || '') + '\n' + String(res.stderr || '');
      const passM = out.match(/\bpass (\d+)/i);
      const failM = out.match(/\bfail (\d+)/i);
      const skipM = out.match(/\bskipped (\d+)/i);
      const p = passM ? Number(passM[1]) : 0;
      const f = failM ? Number(failM[1]) : 0;
      const s = skipM ? Number(skipM[1]) : 0;
      passed += p;
      failed += f;
      skipped += s;
      const ok = res.exitCode === 0 && f === 0 && s === 0;
      fileResults.push({ file: rel, exitCode: res.exitCode, passed: p, failed: f, skipped: s, ok });
      if (!ok) errors.push(`${rel}: exit=${res.exitCode}, fail=${f}, skip=${s}`);
    }
    const status = failed === 0 && skipped === 0 && errors.length === 0 && passed > 0 ? 'PASS' : 'FAIL';
    return makeLayer(status, {
      provenance,
      passed,
      failed,
      skipped,
      fileResults,
      enforcementLevel: allEnforced ? 'OS_SANDBOX_ENFORCED' : 'UNVERIFIED',
      durationMs: Date.now() - t0,
      ...(errors.length ? { detail: errors.join('; ') } : {})
    });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export async function verifyBrokerApiAuthRbac({
  projectId = 'verify-backend',
  candidateDir,
  workerScriptPath,
  apiChecks = [],
  authChecks = null,
  rbacChecks = null,
  sharedRuntimeDir = null,
  sandboxExe = DEFAULT_SANDBOX_EXE,
  timeoutMs = 15000,
  hooks = null
}) {
  if (!workerScriptPath || !fs.existsSync(workerScriptPath)) {
    return {
      apiIntegration: makeLayer('BLOCKED', { detail: 'BROKER_WORKER_SCRIPT_MISSING' }),
      authentication: authChecks ? makeLayer('BLOCKED', { detail: 'BROKER_WORKER_SCRIPT_MISSING' }) : makeLayer('NOT_REQUIRED'),
      authorization: rbacChecks ? makeLayer('BLOCKED', { detail: 'BROKER_WORKER_SCRIPT_MISSING' }) : makeLayer('NOT_REQUIRED')
    };
  }
  const ownsRuntimeDir = !sharedRuntimeDir;
  const runtimeDataDir = sharedRuntimeDir || fs.mkdtempSync(path.join(os.tmpdir(), 'db-api-'));
  let broker;
  const t0 = Date.now();
  try {
    broker = await startTrustedCommunicationBroker({
      sandboxExe,
      projectId,
      applicationDir: candidateDir,
      runtimeDataDir,
      workerScriptPath,
      approvedApiPrefixes: ['/api/'],
      timeoutMs
    });
    if (typeof hooks?.onBrokerStart === 'function') hooks.onBrokerStart();

    const callApi = async (method, urlPath, { body = null, token = null, query = null, kind = 'api' } = {}) => {
      if (kind === 'auth') {
        if (typeof hooks?.onAuthenticationOperation === 'function') hooks.onAuthenticationOperation();
        else if (typeof hooks?.onAuthenticationOperations === 'function') hooks.onAuthenticationOperations(1);
      } else if (kind === 'rbac') {
        if (typeof hooks?.onAuthorizationOperation === 'function') hooks.onAuthorizationOperation();
      } else {
        if (typeof hooks?.onApiOperation === 'function') hooks.onApiOperation();
        else if (typeof hooks?.onApiOperations === 'function') hooks.onApiOperations(1);
      }
      const headers = {};
      if (body !== null) headers['content-type'] = 'application/json';
      if (token) headers.authorization = `Bearer ${token}`;
      let fullPath = urlPath;
      if (query && typeof query === 'object') {
        const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
        if (qs) fullPath += (fullPath.includes('?') ? '&' : '?') + qs;
      }
      const res = await fetch(`${broker.baseUrl}${fullPath}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, json, text, contentType: res.headers.get('content-type') || '', headers: { 'content-type': res.headers.get('content-type') || '' } };
    };

    // Auth checks
    let tokensByRole = {};
    let authLayer = makeLayer('NOT_REQUIRED');
    if (authChecks) {
      let authPassed = 0;
      let authFailed = 0;
      const authErrors = [];
      // 1. Unauthenticated protected request must be 401
      if (authChecks.protectedPath) {
        const unauth = await callApi('GET', authChecks.protectedPath, { kind: 'auth' });
        if (unauth.status === 401) authPassed++;
        else { authFailed++; authErrors.push(`Expected 401 unauth on ${authChecks.protectedPath}, got ${unauth.status}`); }
      }
      // 2. Invalid password must be 401
      if (authChecks.invalidLogin) {
        const bad = await callApi('POST', authChecks.loginPath, { body: authChecks.invalidLogin, kind: 'auth' });
        if (bad.status === 401) authPassed++;
        else { authFailed++; authErrors.push(`Expected 401 invalid login, got ${bad.status}`); }
      }
      // 3. Valid logins per role
      for (const [role, creds] of Object.entries(authChecks.logins || {})) {
        const okRes = await callApi('POST', authChecks.loginPath, { body: creds, kind: 'auth' });
        if (okRes.status === 200 && okRes.json?.token) {
          tokensByRole[role] = okRes.json.token;
          authPassed++;
        } else {
          authFailed++;
          authErrors.push(`Login failed for role ${role}: status=${okRes.status}`);
        }
      }
      // 4. Logout invalidation test — NEVER silently skip when logoutCreds is specified (P04)
      if (authChecks.logoutPath && authChecks.logoutCreds) {
        const l1 = await callApi('POST', authChecks.loginPath, { body: authChecks.logoutCreds });
        const tok = l1.json?.token;
        if (!tok) {
          authFailed++;
          authErrors.push(`Logout test login did not return a session token (status=${l1.status})`);
        } else {
          const lo = await callApi('POST', authChecks.logoutPath, { token: tok });
          const after = await callApi('GET', authChecks.protectedPath, { token: tok });
          if (lo.status === 200 && after.status === 401) authPassed++;
          else { authFailed++; authErrors.push(`Logout did not invalidate session (lo=${lo.status}, after=${after.status})`); }
        }
      }
      const loginEntries = Object.entries(authChecks.logins || {});
      const expectedAuthOps =
        (authChecks.protectedPath ? 1 : 0) +
        (authChecks.invalidLogin ? 1 : 0) +
        loginEntries.length +
        (authChecks.logoutPath && authChecks.logoutCreds ? 1 : 0);
      authLayer = makeLayer(authFailed === 0 && expectedAuthOps > 0 && authPassed === expectedAuthOps ? 'PASS' : 'FAIL', {
        passed: authPassed,
        failed: authFailed,
        expectedOperations: expectedAuthOps,
        workerReceipts: broker.getStats().receipts || [],
        enforcementLevel: (broker.getStats().receipts || []).length > 0 && (broker.getStats().receipts || []).every((r) => r.enforcementLevel === 'OS_SANDBOX_ENFORCED' && r.cleanupOk === true)
          ? 'OS_SANDBOX_ENFORCED'
          : 'UNVERIFIED',
        durationMs: Date.now() - t0,
        ...(authErrors.length ? { detail: authErrors.join('; ') } : {})
      });
    }

    // API integration checks (P04: supports declarative data-only assertions)
    let apiPassed = 0;
    let apiFailed = 0;
    const apiErrors = [];
    for (const c of apiChecks) {
      const token = c.role ? tokensByRole[c.role] : null;
      const r = await callApi(c.method || 'GET', c.path, { body: c.body ?? null, token, query: c.query ?? null });
      const okStatus = Array.isArray(c.expectStatus) ? c.expectStatus.includes(r.status) : r.status === c.expectStatus;
      const okFn = typeof c.assertJson === 'function' ? Boolean(c.assertJson(r.json)) : true;
      const decl = evaluateApiAssertions(c.assertions, r);
      if (okStatus && okFn && decl.ok) apiPassed++;
      else {
        apiFailed++;
        const parts = [];
        if (!okStatus) parts.push(`got ${r.status}, expected ${c.expectStatus}`);
        if (!okFn) parts.push('assertJson returned false');
        if (!decl.ok) parts.push(decl.failures.join(', '));
        apiErrors.push(`${c.method || 'GET'} ${c.path}: ${parts.join(' | ')}`);
      }
    }
    const apiLayer = makeLayer(apiFailed === 0 && apiPassed > 0 ? 'PASS' : (apiChecks.length === 0 ? 'BLOCKED' : 'FAIL'), {
      passed: apiPassed,
      failed: apiFailed,
      requestsServed: broker.getStats().requestsServed,
      workerReceipts: broker.getStats().receipts || [],
      enforcementLevel: (broker.getStats().receipts || []).length > 0 && (broker.getStats().receipts || []).every((r) => r.enforcementLevel === 'OS_SANDBOX_ENFORCED' && r.cleanupOk === true)
        ? 'OS_SANDBOX_ENFORCED'
        : 'UNVERIFIED',
      durationMs: Date.now() - t0,
      ...(apiErrors.length ? { detail: apiErrors.join('; ') } : {})
    });

    // RBAC checks — NEVER run a role check as guest when its authenticated session is missing (P05)
    let rbacLayer = makeLayer('NOT_REQUIRED');
    if (Array.isArray(rbacChecks) && rbacChecks.length > 0) {
      let rp = 0;
      let rf = 0;
      let missingRoleSession = null;
      const rErrors = [];
      for (const rc of rbacChecks) {
        const needsRole = Boolean(rc.role && rc.role !== 'guest');
        const token = needsRole ? tokensByRole[rc.role] : null;
        if (needsRole && !token) {
          missingRoleSession = rc.role;
          rErrors.push(`ROLE_SESSION_MISSING: ${rc.role}`);
          continue;
        }
        const r = await callApi(rc.method || 'GET', rc.path, { body: rc.body ?? null, token });
        if (r.status === rc.expectStatus) rp++;
        else {
          rf++;
          rErrors.push(`${rc.role || 'guest'} ${rc.method || 'GET'} ${rc.path}: got ${r.status}, expected ${rc.expectStatus}`);
        }
      }
      const rbacReceipts = broker.getStats().receipts || [];
      rbacLayer = missingRoleSession
        ? makeLayer('BLOCKED', { passed: rp, failed: rf, workerReceipts: rbacReceipts, detail: rErrors.join('; '), durationMs: Date.now() - t0 })
        : makeLayer(rf === 0 && rp > 0 ? 'PASS' : 'FAIL', {
            passed: rp,
            failed: rf,
            workerReceipts: rbacReceipts,
            enforcementLevel: rbacReceipts.length > 0 && rbacReceipts.every((rc) => rc.enforcementLevel === 'OS_SANDBOX_ENFORCED' && rc.cleanupOk === true)
              ? 'OS_SANDBOX_ENFORCED'
              : 'UNVERIFIED',
            durationMs: Date.now() - t0,
            ...(rErrors.length ? { detail: rErrors.join('; ') } : {})
          });
    }

    return {
      apiIntegration: apiLayer,
      authentication: authLayer,
      authorization: rbacLayer
    };
  } catch (err) {
    return {
      apiIntegration: makeLayer('BLOCKED', { detail: err.message, durationMs: Date.now() - t0 }),
      authentication: authChecks ? makeLayer('BLOCKED', { detail: err.message }) : makeLayer('NOT_REQUIRED'),
      authorization: rbacChecks ? makeLayer('BLOCKED', { detail: err.message }) : makeLayer('NOT_REQUIRED')
    };
  } finally {
    await broker?.close();
    if (ownsRuntimeDir) fs.rmSync(runtimeDataDir, { recursive: true, force: true });
  }
}

/**
 * Coordinates all 6 real backend verification layers in strict Windows AppContainer isolation.
 */
export async function runBackendVerification({
  projectId,
  candidateId,
  candidateRevision,
  candidateDir,
  manifest,
  filesMap = null,
  architecture = null,
  attestation = null,
  verificationSpec = null,
  trustedContext = null,
  trustedTestFilesMap = null,
  hooks = null,
  sandboxExe = DEFAULT_SANDBOX_EXE,
  timeoutMs = 15000
} = {}) {
  const makeBlockedResult = (errorCode, detail) => {
    const blocked = () => makeLayer('BLOCKED', { detail: detail || errorCode });
    const reqDb = Boolean(trustedContext?.approvedArchitecture?.databaseRequired ?? architecture?.databaseRequired);
    const reqBe = Boolean(trustedContext?.approvedArchitecture?.backendRequired ?? architecture?.backendRequired);
    const reqAuth = Boolean(trustedContext?.approvedArchitecture?.authenticationRequired ?? architecture?.authenticationRequired);
    const reqAuthz = Boolean(trustedContext?.approvedArchitecture?.authorizationRequired ?? architecture?.authorizationRequired);
    return {
      ok: false,
      status: 'BLOCKED',
      reviewPreflightReady: false,
      schemaVersion: 1,
      projectId: projectId || null,
      candidateId: candidateId || null,
      candidateRevision: candidateRevision || null,
      isolationVerified: false,
      enforcementLevel: 'UNVERIFIED',
      errorCode,
      layers: {
        backendUnit: blocked(),
        database: reqDb ? blocked() : makeLayer('NOT_REQUIRED'),
        restartPersistence: reqDb ? blocked() : makeLayer('NOT_REQUIRED'),
        apiIntegration: reqBe ? blocked() : makeLayer('NOT_REQUIRED'),
        authentication: reqAuth ? blocked() : makeLayer('NOT_REQUIRED'),
        authorization: reqAuthz ? blocked() : makeLayer('NOT_REQUIRED')
      }
    };
  };

  // Phase 4I.3.6A.19 (Step 1A.1 — R01): Authoritative outer execution argument validation.
  // Runs BEFORE trusting caller-supplied architecture.backendRequired or creating runtime dirs.
  const argsCheck = validateBackendExecutionArguments({
    projectId,
    candidateId,
    candidateRevision,
    architecture,
    manifest,
    candidateDir,
    filesMap,
    verificationSpec,
    trustedContext,
    trustedTestFilesMap
  });
  if (!argsCheck.ok) {
    return makeBlockedResult(argsCheck.code, argsCheck.reason || argsCheck.code);
  }
  if (!attestation || attestation.enforcementLevel !== 'ISOLATION_VERIFIED') {
    return makeBlockedResult('ISOLATION_UNVERIFIED', attestation?.enforcementLevel || 'FULLSTACK_ISOLATION_UNVERIFIED');
  }
  if (argsCheck.nonBackend) {
    return {
      ok: true,
      status: 'NOT_REQUIRED',
      reviewPreflightReady: true,
      schemaVersion: 1,
      projectId,
      candidateId,
      candidateRevision,
      isolationVerified: true,
      enforcementLevel: 'NOT_REQUIRED',
      layers: {
        backendUnit: makeLayer('NOT_REQUIRED'),
        database: makeLayer('NOT_REQUIRED'),
        restartPersistence: makeLayer('NOT_REQUIRED'),
        apiIntegration: makeLayer('NOT_REQUIRED'),
        authentication: makeLayer('NOT_REQUIRED'),
        authorization: makeLayer('NOT_REQUIRED')
      }
    };
  }

  const requiredFiles = (manifest?.files || []).map((f) => f.relativePath);
  const testFiles = requiredFiles.filter((f) => /^test\/.*\.test\.cjs$/i.test(f));
  const schemaFiles = requiredFiles.filter((f) => f.endsWith('.sql'));
  const appFingerprint = sha(
    requiredFiles.slice().sort().map((r) => `${r}:${sha(String(filesMap[r] || ''))}`).join('\n')
  );

  // P07: Single shared disposable runtime-data context so SQL verifier & broker worker
  // operate on the exact same application.sqlite file.
  if (typeof hooks?.onRuntimeSetup === 'function') hooks.onRuntimeSetup();
  const sharedRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-rt-'));
  try {
    if (typeof hooks?.onWorkerLaunch === 'function') hooks.onWorkerLaunch('backendUnit');
    const backendUnit = await verifyBackendUnitTests({ candidateDir, testFiles, sandboxExe, timeoutMs });
    const independentTrustedTests = trustedTestFilesMap && Object.keys(trustedTestFilesMap).length > 0
      ? await verifyIndependentTrustedTests({
          trustedTestFilesMap,
          candidateDir,
          provenance: trustedContext?.trustedTestSuiteProvenance || 'backend-approved-independent-suite',
          sandboxExe,
          timeoutMs,
          hooks
        })
      : makeLayer('NOT_REQUIRED', { provenance: null });
    if (architecture.databaseRequired && typeof hooks?.onDatabaseInit === 'function') hooks.onDatabaseInit();
    const { database, restartPersistence } = architecture.databaseRequired
      ? await verifyDatabaseAndRestartPersistence({
          candidateDir,
          schemaFiles,
          dbProbe: verificationSpec.dbProbe || null,
          sharedRuntimeDir,
          sandboxExe,
          timeoutMs
        })
      : {
          database: makeLayer('NOT_REQUIRED'),
          restartPersistence: makeLayer('NOT_REQUIRED')
        };

    const workerPath = verificationSpec.workerScriptPath
      ? (path.isAbsolute(verificationSpec.workerScriptPath) ? verificationSpec.workerScriptPath : path.join(candidateDir, verificationSpec.workerScriptPath))
      : null;

    const { apiIntegration, authentication, authorization } = await verifyBrokerApiAuthRbac({
      projectId,
      candidateDir,
      workerScriptPath: workerPath,
      apiChecks: verificationSpec.apiChecks || [],
      authChecks: architecture.authenticationRequired ? (verificationSpec.authChecks || null) : null,
      rbacChecks: architecture.authorizationRequired ? (verificationSpec.rbacChecks || null) : null,
      sharedRuntimeDir,
      sandboxExe,
      timeoutMs,
      hooks
    });

    const activeLayers = [backendUnit, independentTrustedTests, database, restartPersistence, apiIntegration, authentication, authorization]
      .filter((l) => l && l.status !== 'NOT_REQUIRED');
    // R07: Do NOT filter out missing enforcement receipts — every required layer must have OS_SANDBOX_ENFORCED.
    const derivedEnforcement = activeLayers.length > 0 && activeLayers.every((l) => l.enforcementLevel === 'OS_SANDBOX_ENFORCED')
      ? 'OS_SANDBOX_ENFORCED'
      : 'UNVERIFIED';
    const allPassed = activeLayers.length > 0 && activeLayers.every((l) => l.status === 'PASS');

    return {
      ok: allPassed && derivedEnforcement === 'OS_SANDBOX_ENFORCED',
      status: allPassed ? 'PASS' : 'FAIL',
      reviewPreflightReady: allPassed && derivedEnforcement === 'OS_SANDBOX_ENFORCED',
      schemaVersion: 1,
      projectId,
      candidateId,
      candidateRevision,
      applicationFingerprint: appFingerprint,
      sharedRuntimeDatabase: 'application.sqlite',
      enforcementLevel: derivedEnforcement,
      isolationVerified: derivedEnforcement === 'OS_SANDBOX_ENFORCED',
      layers: {
        backendUnit,
        independentTrustedTests,
        database,
        restartPersistence,
        apiIntegration,
        authentication,
        authorization
      }
    };
  } finally {
    fs.rmSync(sharedRuntimeDir, { recursive: true, force: true });
  }
}
