/**
 * Phase 4I.3.6A.3 — Production Backend Contract Integration & Enforcement Tests.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  buildApiVerificationPlan,
  buildDatabaseVerificationPlan,
  compileVerificationContractFromPlan,
  validateApplicationContract
} from '../../native-host/backend/fullstack-application-contract.mjs';
import {
  evaluateApiAssertions,
  runBackendVerification,
  verifyDatabaseAndRestartPersistence
} from '../../native-host/backend/fullstack-backend-verifier.mjs';
import { validateBackendVerificationSpec } from '../../native-host/backend/fullstack-verification-spec.mjs';
import { runFullStackWorkflow } from '../../native-host/backend/mode1-fullstack-workflow.mjs';

const CONSOLIDATED_DIST = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\phase2\\dist\\src\\runtime\\restricted-actions.js';
const SANDBOX_EXE = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\installer\\dist\\payload\\devbridge-sandbox.exe';

test('P01: compiled restricted-actions.js exists and exports Review Engine 2.1.0', async () => {
  assert.equal(fs.existsSync(CONSOLIDATED_DIST), true, 'compiled restricted-actions.js must exist');
  const mod = await import(pathToFileURL(CONSOLIDATED_DIST).href);
  assert.equal(typeof mod.restrictedPlan, 'function');
  assert.equal(mod.MODE3_REVIEW_ENGINE_CAPABILITIES.reviewEngineVersion, '2.1.0');
  assert.equal(mod.MODE3_REVIEW_ENGINE_CAPABILITIES.reviewEnvelopeVersion, 2);
});

test('P02: runFullStackWorkflow unconditionally rejects backend-required project missing applicationContract', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-p02-'));
  try {
    let reviewCalled = false;
    await assert.rejects(
      () => runFullStackWorkflow(
        {},
        deliveryRoot,
        {
          projectId: 'prj-p02-test',
          name: 'Missing Contract API',
          description: 'Backend API without contract',
          requestBudget: 5,
          architecture: {
            architectureClassification: 'backend-api-application',
            backendRequired: true,
            databaseRequired: true,
            frontendRequired: false
          }
        },
        {
          attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
          planFn: async () => ({
            title: 'Plan without contract',
            summary: 'Missing applicationContract intentionally',
            entryPoints: ['backend/worker.cjs'],
            files: [{ relativePath: 'backend/worker.cjs', role: 'source', responsibility: 'worker', dependencies: [] }],
            tasks: [{ taskKey: 't1', title: 'Worker', instructions: 'x', acceptanceCriteria: ['ok'], requirementIds: ['REQ-1'], verificationMethod: 'test', targetFiles: ['backend/worker.cjs'], dependsOn: [], priority: 'HIGH' }],
            requirements: [{ id: 'REQ-1', text: 'Backend API' }],
            generationGroups: [['backend/worker.cjs']]
          }),
          generateGroupFn: async () => ({ 'backend/worker.cjs': 'module.exports = async () => ({ status: 200, body: {} });\n' }),
          verifyFn: async () => ({}),
          reviewFn: async () => { reviewCalled = true; return { decision: 'ACCEPTED' }; }
        }
      ),
      (err) => err.code === 'APPLICATION_CONTRACT_MISSING'
    );
    assert.equal(reviewCalled, false, 'reviewFn must NEVER be called when contract is missing');
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});

test('P03: buildDatabaseVerificationPlan compiles ALL entities in dependency order', () => {
  const contract = {
    schemaVersion: 1,
    database: {
      entities: [
        {
          table: 'enrollments',
          primaryKey: 'enrollment_id',
          dependsOn: ['students'],
          fields: [
            { name: 'enrollment_id', type: 'identifier', sampleValue: 'ENR-001' },
            { name: 'student_id', type: 'identifier', sampleValue: 'STU-001' },
            { name: 'course', type: 'text', sampleValue: 'Math' }
          ]
        },
        {
          table: 'students',
          primaryKey: 'student_id',
          fields: [
            { name: 'student_id', type: 'identifier', sampleValue: 'STU-001' },
            { name: 'full_name', type: 'text', sampleValue: 'Ada Lovelace' }
          ]
        }
      ]
    },
    api: { routes: [{ method: 'GET', path: '/api/students' }] }
  };
  const plan = buildDatabaseVerificationPlan(contract);
  assert.ok(plan);
  assert.equal(plan.entities.length, 2);
  assert.equal(plan.entities[0].entity, 'students', 'parent entity must precede dependent entity');
  assert.equal(plan.entities[1].entity, 'enrollments');
  assert.equal(plan.entity, 'students', 'top-level fields remain backward-compatible');
});

test('P04: declarative API assertion operators pass valid responses and catch mutations', () => {
  const assertions = [
    { op: 'statusEquals', value: 200 },
    { op: 'exists', path: 'data.total' },
    { op: 'equals', path: 'data.status', value: 'ok' },
    { op: 'type', path: 'data.items', value: 'array' },
    { op: 'contains', path: 'data.items', value: 'alpha' },
    { op: 'arrayLength', path: 'data.items', min: 1, max: 3 },
    { op: 'numericEquals', path: 'data.count', value: 2 },
    { op: 'numericWithinTolerance', path: 'data.average', value: 33.33, tolerance: 0.01 }
  ];
  const good = {
    status: 200,
    json: { data: { status: 'ok', total: 100, count: 2, average: 33.333, items: ['alpha', 'beta'] } }
  };
  const okRes = evaluateApiAssertions(assertions, good);
  assert.equal(okRes.ok, true, JSON.stringify(okRes.failures));

  const mutated = {
    status: 200,
    json: { data: { status: 'bad', total: 100, count: 99, average: 10.0, items: [] } }
  };
  const badRes = evaluateApiAssertions(assertions, mutated);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.failures.length >= 4);

  const apiChecks = buildApiVerificationPlan({
    schemaVersion: 1,
    api: {
      routes: [{
        method: 'POST',
        path: '/api/calc',
        sampleBody: { a: 2, b: 3 },
        expectStatus: 200,
        assertions: [{ op: 'numericEquals', path: 'sum', value: 5 }]
      }]
    }
  });
  assert.equal(apiChecks.length, 1);
  assert.equal(apiChecks[0].assertions[0].op, 'numericEquals');
});

test('P05/P06: runBackendVerification fails closed without OS_SANDBOX_ENFORCED or candidate identity', async () => {
  const noCand = await runBackendVerification({
    projectId: '',
    candidateId: '',
    candidateRevision: 1
  });
  assert.equal(noCand.isolationVerified, false);
  assert.equal(noCand.enforcementLevel, 'UNVERIFIED');

  const noAttest = await runBackendVerification({
    projectId: 'p1',
    candidateId: 'c1',
    candidateRevision: 1,
    architecture: { backendRequired: true, databaseRequired: true, authenticationRequired: true, authorizationRequired: true },
    attestation: { enforcementLevel: 'UNVERIFIED' }
  });
  assert.equal(noAttest.isolationVerified, false);
  assert.equal(noAttest.enforcementLevel, 'UNVERIFIED');
});

test('P07: multi-entity SQLite persistence runs inside shared application.sqlite across 3 AppContainer workers', async () => {
  assert.equal(fs.existsSync(SANDBOX_EXE), true, `Missing required sandbox executable: ${SANDBOX_EXE}`);
  const candDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-p07-cand-'));
  const sharedRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-p07-rt-'));
  try {
    fs.writeFileSync(path.join(candDir, 'schema.sql'), [
      'CREATE TABLE students (student_id TEXT PRIMARY KEY, full_name TEXT NOT NULL);',
      'CREATE TABLE enrollments (enrollment_id TEXT PRIMARY KEY, student_id TEXT NOT NULL REFERENCES students(student_id), course TEXT NOT NULL);'
    ].join('\n'), 'utf8');
    const dbProbe = buildDatabaseVerificationPlan({
      schemaVersion: 1,
      database: {
        entities: [
          {
            table: 'enrollments',
            primaryKey: 'enrollment_id',
            dependsOn: ['students'],
            fields: [
              { name: 'enrollment_id', type: 'identifier', sampleValue: 'ENR-1' },
              { name: 'student_id', type: 'identifier', sampleValue: 'STU-1' },
              { name: 'course', type: 'text', sampleValue: 'CS101' }
            ]
          },
          {
            table: 'students',
            primaryKey: 'student_id',
            fields: [
              { name: 'student_id', type: 'identifier', sampleValue: 'STU-1' },
              { name: 'full_name', type: 'text', sampleValue: 'Grace Hopper' }
            ]
          }
        ]
      }
    });
    const out = await verifyDatabaseAndRestartPersistence({
      candidateDir: candDir,
      schemaFiles: ['schema.sql'],
      dbProbe,
      sharedRuntimeDir,
      sandboxExe: SANDBOX_EXE
    });
    assert.equal(out.database.status, 'PASS', out.database.detail);
    assert.equal(out.database.databasePath, 'application.sqlite');
    assert.deepEqual(out.database.entitiesVerified, ['students', 'enrollments']);
    assert.equal(out.restartPersistence.status, 'PASS', out.restartPersistence.detail);
    assert.equal(out.restartPersistence.workersSpawned, 3);
    assert.equal(out.restartPersistence.deletePersisted, true);
    assert.equal(fs.existsSync(path.join(sharedRuntimeDir, 'application.sqlite')), true);
  } finally {
    fs.rmSync(candDir, { recursive: true, force: true });
    fs.rmSync(sharedRuntimeDir, { recursive: true, force: true });
  }
});

test('Negative matrix: 60 invalid contract, assertion, and spec cases fail closed', () => {
  let rejected = 0;
  // 20 invalid applicationContract cases
  for (let i = 0; i < 20; i++) {
    const bad = i === 0 ? null : i === 1 ? { schemaVersion: 2 } : i % 2 === 0
      ? { schemaVersion: 1, database: { entities: [{ table: `bad table ${i}; DROP`, primaryKey: 'id' }] } }
      : { schemaVersion: 1, api: { routes: [] } };
    const r = validateApplicationContract(bad, { backendRequired: true, databaseRequired: true });
    if (!r.ok) rejected++;
  }
  // 20 invalid assertion cases
  for (let i = 0; i < 20; i++) {
    const r = evaluateApiAssertions(
      [{ op: i % 2 === 0 ? 'evalCode' : 'equals', path: 'x', value: `bad-${i}` }],
      { status: 200, json: { x: 'different' } }
    );
    if (!r.ok) rejected++;
  }
  // 20 invalid verification specs
  for (let i = 0; i < 20; i++) {
    const r = validateBackendVerificationSpec({
      schemaVersion: i === 0 ? 99 : 1,
      projectId: i === 1 ? '' : 'p',
      candidateId: 'c',
      candidateRevision: i === 2 ? 0 : 1,
      backendRequired: true,
      databaseRequired: true,
      authenticationRequired: true,
      authorizationRequired: true,
      workerScriptPath: null,
      schemaFiles: [],
      dbProbe: null,
      authChecks: null,
      rbacChecks: []
    });
    if (!r.ok) rejected++;
  }
  assert.equal(rejected, 60, `Expected all 60 negative cases rejected, got ${rejected}`);

  // Positive control for compileVerificationContractFromPlan
  const compiled = compileVerificationContractFromPlan(
    {
      schemaVersion: 1,
      database: { entities: [{ table: 'items', primaryKey: 'id', fields: [{ name: 'id', type: 'identifier' }, { name: 'name', type: 'text' }] }] },
      api: { routes: [{ method: 'GET', path: '/api/items' }] }
    },
    { backendRequired: true, databaseRequired: true }
  );
  assert.equal(compiled.ok, true);
  assert.equal(compiled.contract.dbProbe.entities.length, 1);
});
