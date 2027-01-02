/**
 * Phase 4I.3.6A.1 — Nine-Defect Repair Verification Suite (A01–A09).
 *
 * Pure repository-relative imports (`../../native-host/backend/...`).
 * ZERO live Codex / Antigravity / Alpha X Gateway calls. ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  runBackendVerification,
  verifyBackendUnitTests,
  verifyDatabaseAndRestartPersistence
} from '../../native-host/backend/fullstack-backend-verifier.mjs';
import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  computeArchitectureFingerprint,
  computeVerificationSpecFingerprint,
  resolveBackendWorker,
  validateBackendVerificationSpec
} from '../../native-host/backend/fullstack-verification-spec.mjs';
import { createMode1FullStackAdapters } from '../../native-host/backend/mode1-fullstack-adapters.mjs';

const SANDBOX_EXE = process.env.DEVBRIDGE_SANDBOX_EXE
  || 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\installer\\dist\\payload\\devbridge-sandbox.exe';
const HAS_SANDBOX = fs.existsSync(SANDBOX_EXE);

function writeFiles(dir, map) {
  for (const [rel, content] of Object.entries(map)) {
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, 'utf8');
  }
}

test('A01 & A03: buildBackendVerificationSpec, validateBackendVerificationSpec & resolveBackendWorker', () => {
  // Missing worker
  assert.equal(resolveBackendWorker({ files: [{ relativePath: 'backend/other.cjs' }] }).code, 'BACKEND_ENTRYPOINT_MISSING');
  // Unsupported .mjs worker
  assert.equal(resolveBackendWorker({ files: [{ relativePath: 'backend/worker.mjs' }] }).code, 'UNSUPPORTED_WORKER_EXTENSION');
  // Ambiguous workers
  assert.equal(resolveBackendWorker({ files: [{ relativePath: 'backend/worker.cjs' }, { relativePath: 'backend/worker.js' }] }).code, 'BACKEND_ENTRYPOINT_AMBIGUOUS');
  // Valid CommonJS worker
  assert.deepEqual(resolveBackendWorker({ files: [{ relativePath: 'backend/worker.cjs' }] }), { ok: true, path: 'backend/worker.cjs' });

  // Build & validate spec
  const built = buildBackendVerificationSpec({
    projectId: 'p-a01',
    candidateId: 'cand-a01-r1',
    candidateRevision: 1,
    architecture: { backendRequired: true, databaseRequired: true, authenticationRequired: true, authorizationRequired: true },
    manifest: { files: [{ relativePath: 'backend/worker.cjs' }, { relativePath: 'database/schema.sql' }, { relativePath: 'test/a.test.cjs' }, { relativePath: 'test/b.test.cjs' }] }
  });
  assert.equal(built.ok, true);
  assert.equal(built.spec.workerScriptPath, 'backend/worker.cjs');
  assert.deepEqual(built.spec.testFiles, ['test/a.test.cjs', 'test/b.test.cjs']);
  assert.equal(validateBackendVerificationSpec(built.spec).code, 'API_VERIFICATION_PLAN_EMPTY');
});

test('A02: multiple backend test files ALL execute independently inside AppContainer (2nd failing test fails layer)', { skip: !HAS_SANDBOX && 'Sandbox executable unavailable' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-a02-'));
  try {
    writeFiles(dir, {
      'test/first.test.cjs': "const assert = require('node:assert/strict'); const test = require('node:test'); test('first passes', () => assert.equal(2+2, 4));",
      'test/second.test.cjs': "const assert = require('node:assert/strict'); const test = require('node:test'); test('second fails', () => assert.equal(2+2, 5));"
    });
    const resFail = await verifyBackendUnitTests({
      candidateDir: dir,
      testFiles: ['test/first.test.cjs', 'test/second.test.cjs', 'test/first.test.cjs'],
      sandboxExe: SANDBOX_EXE
    });
    assert.equal(resFail.status, 'FAIL', 'Second failing test MUST fail backendUnit');
    assert.equal(resFail.fileResults.length, 2, 'Duplicate test target must be deduplicated');
    assert.equal(resFail.fileResults[0].status, 'PASS');
    assert.equal(resFail.fileResults[1].status, 'FAIL');

    // Fix second file -> both MUST pass
    writeFiles(dir, {
      'test/second.test.cjs': "const assert = require('node:assert/strict'); const test = require('node:test'); test('second passes', () => assert.equal(3+3, 6));"
    });
    const resPass = await verifyBackendUnitTests({
      candidateDir: dir,
      testFiles: ['test/first.test.cjs', 'test/second.test.cjs'],
      sandboxExe: SANDBOX_EXE
    });
    assert.equal(resPass.status, 'PASS');
    assert.equal(resPass.passed, 2);
    assert.equal(resPass.failed, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A04: missing dbProbe or missing SQL schema fails closed (never defaults rollbackOk=true)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-a04-'));
  try {
    writeFiles(dir, { 'database/schema.sql': 'CREATE TABLE items (id INTEGER PRIMARY KEY);' });
    const noProbe = await verifyDatabaseAndRestartPersistence({ candidateDir: dir, schemaFiles: ['database/schema.sql'], dbProbe: null });
    assert.equal(noProbe.database.status, 'BLOCKED');
    assert.equal(noProbe.database.detail, 'DATABASE_CONTRACT_MISSING');

    const noSchema = await verifyDatabaseAndRestartPersistence({ candidateDir: dir, schemaFiles: [], dbProbe: { insertSql: 'x', countSql: 'y', selectSql: 'z' } });
    assert.equal(noSchema.database.status, 'FAIL');
    assert.equal(noSchema.database.detail, 'REQUIRED_DATABASE_IMPLEMENTATION_MISSING');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A06 & A07: missing architecture or candidate identity fails closed (NO filename guessing)', async () => {
  const noId = await runBackendVerification({
    manifest: { files: [] },
    architecture: { backendRequired: true },
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' }
  });
  assert.equal(noId.layers.backendUnit.detail, 'CANDIDATE_IDENTITY_MISSING');

  const noArch = await runBackendVerification({
    projectId: 'p-a06',
    candidateId: 'cand-1',
    candidateRevision: 1,
    manifest: { files: [{ relativePath: 'backend/auth.js' }] },
    architecture: null,
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' }
  });
  assert.equal(noArch.layers.authentication.detail, 'ARCHITECTURE_MISSING');

  const adapters = await createMode1FullStackAdapters({
    load: async () => ({
      MODE3_REVIEW_ENGINE_CAPABILITIES: { reviewEngineVersion: '2.1.0', supportedExecutionModes: ['codex'] },
      restrictedPlan: async () => ({}),
      restrictedProposal: async () => ({}),
      restrictedReview: async () => ({}),
      prepareReviewPayload: () => ({}),
      guardRestrictedTargets: () => {}
    }),
    executable: process.execPath,
    projectId: 'p-a06'
  });
  const res = await adapters.verifyFn({
    manifest: { files: [{ relativePath: 'backend/auth.js' }, { relativePath: 'database/schema.sql' }] },
    filesMap: { 'backend/auth.js': 'module.exports = {};', 'database/schema.sql': 'CREATE TABLE t(id INTEGER);' },
    architecture: null,
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' }
  });
  assert.equal(res.authentication.status, 'BLOCKED');
  assert.equal(res.authentication.detail, 'ARCHITECTURE_MISSING');
});

test('A08 & A09: Inventory Backend Fixture (backend/worker.cjs) with real candidate unit test + mutation detection', { skip: !HAS_SANDBOX && 'Sandbox executable unavailable' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-a09-inv-'));
  try {
    const filesMap = {
      'database/schema.sql': `
        CREATE TABLE IF NOT EXISTS products (
          sku TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          price REAL NOT NULL,
          qty INTEGER NOT NULL CHECK(qty >= 0)
        );
      `,
      'backend/stock-service.cjs': `
        function adjustStock(currentQty, delta) {
          const next = currentQty + delta;
          if (!Number.isInteger(next) || next < 0) throw new Error('INSUFFICIENT_STOCK');
          return next;
        }
        module.exports = { adjustStock };
      `,
      'backend/worker.cjs': `
        const fs = require('node:fs');
        const path = require('node:path');
        const { DatabaseSync } = require('node:sqlite');
        const { adjustStock } = require('./stock-service.cjs');
        const [,, dataDir, reqFile] = process.argv;
        const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
        const db = new DatabaseSync(path.join(dataDir, 'inventory.sqlite'));
        db.exec(fs.readFileSync(path.join(process.cwd(), 'database/schema.sql'), 'utf8'));
        const send = (status, body) => console.log('BROKER_RESPONSE=' + JSON.stringify({ status, body }));
        function handle() {
          if (req.method === 'POST' && req.path === '/api/products') {
            const { sku, name, price, qty } = req.body || {};
            if (!sku || !name || typeof price !== 'number' || !Number.isInteger(qty) || qty < 0) return send(400, { error: 'INVALID_PRODUCT' });
            try {
              db.prepare('INSERT INTO products (sku, name, price, qty) VALUES (?, ?, ?, ?)').run(sku, name, price, qty);
              return send(201, { sku, name, qty });
            } catch {
              return send(409, { error: 'DUPLICATE_SKU' });
            }
          }
          if (req.method === 'GET' && req.path === '/api/products') {
            return send(200, { items: db.prepare('SELECT * FROM products ORDER BY sku').all() });
          }
          if (req.method === 'POST' && req.path === '/api/products/adjust') {
            const row = db.prepare('SELECT * FROM products WHERE sku=?').get(req.body?.sku || '');
            if (!row) return send(404, { error: 'NOT_FOUND' });
            try {
              const nextQty = adjustStock(row.qty, Number(req.body?.delta));
              db.prepare('UPDATE products SET qty=? WHERE sku=?').run(nextQty, row.sku);
              return send(200, { sku: row.sku, qty: nextQty });
            } catch {
              return send(400, { error: 'INSUFFICIENT_STOCK' });
            }
          }
          return send(404, { error: 'NOT_FOUND' });
        }
        try { handle(); } finally { try { db.close(); } catch {} }
      `,
      'test/inventory.test.cjs': `
        const assert = require('node:assert/strict');
        const test = require('node:test');
        const { adjustStock } = require('../backend/stock-service.cjs');
        test('adjustStock adds and subtracts accurately', () => {
          assert.equal(adjustStock(10, 5), 15);
          assert.equal(adjustStock(10, -4), 6);
        });
        test('adjustStock rejects negative stock', () => {
          assert.throws(() => adjustStock(3, -5), /INSUFFICIENT_STOCK/);
        });
      `
    };
    writeFiles(dir, filesMap);
    const invArch = {
      backendRequired: true,
      databaseRequired: true,
      authenticationRequired: false,
      authorizationRequired: false
    };
    const invManifest = { files: Object.keys(filesMap).map((r) => ({ relativePath: r })) };
    const invCtx = buildTrustedBackendExecutionContext({
      projectId: 'inv-4i36a1',
      candidateId: 'cand-inv-r1',
      candidateRevision: 1,
      approvedArchitecture: invArch,
      approvedApplicationContract: { schemaVersion: 1, api: { routes: [{ method: 'GET', path: '/api/products' }] }, database: { entities: [{ table: 'products', primaryKey: 'sku' }] } },
      approvedManifest: invManifest,
      candidateDir: dir,
      filesMap
    });
    const invSpec = {
      schemaVersion: 1,
      projectId: 'inv-4i36a1',
      candidateId: 'cand-inv-r1',
      candidateRevision: 1,
      backendRequired: true,
      databaseRequired: true,
      authenticationRequired: false,
      authorizationRequired: false,
      architectureFingerprint: computeArchitectureFingerprint(invArch),
      manifestFingerprint: invCtx.manifestFingerprint,
      applicationContractFingerprint: invCtx.applicationContractFingerprint,
      applicationFingerprint: invCtx.applicationFingerprint,
      trustedTestSuiteFingerprint: invCtx.trustedTestSuiteFingerprint,
      schemaFiles: ['database/schema.sql'],
      workerScriptPath: 'backend/worker.cjs',
      dbProbe: {
        insertSql: 'INSERT INTO products (sku, name, price, qty) VALUES (?, ?, ?, ?)',
        insertArgs: ['INV-001', 'Notebook', 45.5, 10],
        countSql: 'SELECT COUNT(*) AS c FROM products',
        updateSql: 'UPDATE products SET qty=? WHERE sku=?',
        updateArgs: [25, 'INV-001'],
        selectSql: 'SELECT * FROM products WHERE sku=?',
        selectArgs: ['INV-001'],
        expectField: 'qty',
        expectValue: 25,
        deleteSql: 'DELETE FROM products WHERE sku=?',
        deleteArgs: ['INV-001']
      },
      apiChecks: [
        { method: 'POST', path: '/api/products', body: { sku: 'INV-002', name: 'Pen', price: 10, qty: 20 }, expectStatus: 201 },
        { method: 'POST', path: '/api/products', body: { sku: 'INV-002', name: 'Pen Dup', price: 10, qty: 5 }, expectStatus: 409 },
        { method: 'POST', path: '/api/products/adjust', body: { sku: 'INV-002', delta: -5 }, expectStatus: 200, assertJson: (j) => j?.qty === 15 },
        { method: 'POST', path: '/api/products/adjust', body: { sku: 'INV-002', delta: -50 }, expectStatus: 400 },
        { method: 'GET', path: '/api/products', expectStatus: 200, assertJson: (j) => j?.items?.length === 1 && j.items[0].qty === 15 }
      ]
    };
    invSpec.verificationSpecFingerprint = computeVerificationSpecFingerprint(invSpec);
    invCtx.expectedVerificationSpecFingerprint = invSpec.verificationSpecFingerprint;
    const res = await runBackendVerification({
      projectId: 'inv-4i36a1',
      candidateId: 'cand-inv-r1',
      candidateRevision: 1,
      candidateDir: dir,
      manifest: invManifest,
      filesMap,
      architecture: invArch,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      sandboxExe: SANDBOX_EXE,
      verificationSpec: invSpec,
      trustedContext: invCtx
    });
    assert.equal(res.layers.backendUnit.status, 'PASS');
    assert.equal(res.layers.database.status, 'PASS');
    assert.equal(res.layers.restartPersistence.status, 'PASS');
    assert.equal(res.layers.apiIntegration.status, 'PASS');
    assert.equal(res.layers.authentication.status, 'NOT_REQUIRED');
    assert.equal(res.layers.authorization.status, 'NOT_REQUIRED');

    // Mutation detection: break adjustStock() -> backendUnit MUST FAIL
    fs.writeFileSync(path.join(dir, 'backend/stock-service.cjs'), 'module.exports = { adjustStock: (q, d) => q + d + 999 };', 'utf8');
    const mutated = await verifyBackendUnitTests({ candidateDir: dir, testFiles: ['test/inventory.test.cjs'], sandboxExe: SANDBOX_EXE });
    assert.equal(mutated.status, 'FAIL', 'Broken candidate mutation MUST fail real unit tests');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
