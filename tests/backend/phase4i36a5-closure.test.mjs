/**
 * Phase 4I.3.6A.5 — Final Production Backend Closure Tests (F01-F04, F08).
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  canonicalSha,
  validateBackendVerificationSpec
} from '../../native-host/backend/fullstack-verification-spec.mjs';
import { runBackendVerification } from '../../native-host/backend/fullstack-backend-verifier.mjs';
import {
  computeContentFingerprint,
  runFullStackWorkflow,
  sanitizeContractForPrompt
} from '../../native-host/backend/mode1-fullstack-workflow.mjs';

test('F01: applicationContract propagated sanitized (zero secrets) to generation, correction, and checkpoint', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-f01-'));
  let seenGenContract = null;
  let seenCorrContract = null;
  try {
    const rawContract = {
      schemaVersion: 1,
      database: {
        entities: [{
          table: 'notes',
          primaryKey: 'note_id',
          fields: [
            { name: 'note_id', type: 'identifier', sampleValue: 'N-1' },
            { name: 'title', type: 'text', sampleValue: 'Hello' }
          ]
        }]
      },
      api: {
        routes: [{
          method: 'GET',
          path: '/api/notes',
          protected: true,
          expectStatus: 200,
          assertions: [{ op: 'type', path: 'notes', value: 'array' }]
        }]
      },
      authentication: {
        loginRoute: '/api/auth/login',
        logoutRoute: '/api/auth/logout',
        protectedRoute: '/api/notes',
        testCredentials: { admin: { username: 'admin-local', password: 'SECRET-NEVER-LEAK-TO-AI' } }
      }
    };
    const sanitized = sanitizeContractForPrompt(rawContract);
    assert.equal(sanitized.authentication.testCredentials, undefined);
    assert.equal(JSON.stringify(sanitized).includes('SECRET-NEVER-LEAK-TO-AI'), false);

    const out = await runFullStackWorkflow(
      {},
      deliveryRoot,
      {
        projectId: 'prj-f01',
        name: 'Notes App',
        description: 'Secure notes API',
        requestBudget: 6,
        repair: true,
        architecture: {
          architectureClassification: 'backend-api-application',
          frontendRequired: false,
          backendRequired: true,
          databaseRequired: true,
          authenticationRequired: true,
          authorizationRequired: false,
          backendEntry: 'backend/worker.cjs'
        }
      },
      {
        attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
        planFn: async () => ({
          title: 'Notes Plan',
          summary: 'Notes API',
          files: [
            { relativePath: 'backend/worker.cjs', role: 'source', responsibility: 'api', dependencies: [] },
            { relativePath: 'database/schema.sql', role: 'schema', responsibility: 'db', dependencies: [] },
            { relativePath: 'test/api.test.cjs', role: 'test', responsibility: 'tests', dependencies: [] }
          ],
          tasks: [{ taskKey: 't1', title: 'notes', instructions: 'x', acceptanceCriteria: ['ok'], requirementIds: ['REQ-1'], verificationMethod: 'test', targetFiles: ['backend/worker.cjs', 'database/schema.sql', 'test/api.test.cjs'], dependsOn: [], priority: 'HIGH' }],
          requirements: [{ id: 'REQ-1', text: 'Notes CRUD' }],
          generationGroups: [['backend/worker.cjs', 'database/schema.sql', 'test/api.test.cjs']],
          applicationContract: rawContract
        }),
        generateGroupFn: async ({ applicationContract }) => {
          seenGenContract = applicationContract;
          return {
            'backend/worker.cjs': 'module.exports = () => ({ notes: [] });\n',
            'database/schema.sql': 'CREATE TABLE notes (note_id TEXT PRIMARY KEY, title TEXT);\n'
            // Omit test/api.test.cjs to trigger targeted correction (r1 -> r2)
          };
        },
        correctFn: async ({ applicationContract }) => {
          seenCorrContract = applicationContract;
          return {
            'test/api.test.cjs': 'const assert = require("node:assert/strict"); assert.ok(true);\n'
          };
        },
        verifyFn: async ({ candidateRevision }) => {
          assert.equal(candidateRevision, 2, 'targeted correction must advance candidateRevision to 2');
          return {
            backendUnit: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            independentTrustedTests: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            database: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            restartPersistence: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            apiIntegration: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            authentication: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            boundaryTesting: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 }
          };
        },
        reviewFn: async () => ({ decision: 'ACCEPTED', summary: 'ok' })
      }
    );

    assert.equal(out.ok, true);
    assert.ok(seenGenContract, 'generateGroupFn must receive sanitized applicationContract');
    assert.equal(seenGenContract.authentication.testCredentials, undefined);
    assert.ok(seenCorrContract, 'correctFn must receive sanitized applicationContract');
    assert.equal(seenCorrContract.authentication.testCredentials, undefined);

    const cp = JSON.parse(fs.readFileSync(path.join(deliveryRoot, '.mode3-checkpoints/prj-f01/checkpoint.json'), 'utf8'));
    assert.equal(cp.candidateRevision, 2);
    assert.equal(cp.candidateId, 'cand-prj-f01-r2');
    assert.equal(cp.callCounts.planningAttempts, 1);
    assert.equal(cp.callCounts.generationAttempts, 1);
    assert.equal(cp.callCounts.correctionAttempts, 1);
    assert.equal(JSON.stringify(cp).includes('SECRET-NEVER-LEAK-TO-AI'), false);
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});

test('F02: content-based fingerprint & execution-stage REQUIRED_FINGERPRINT_MISSING enforcement', async () => {
  const fp1 = computeContentFingerprint({ 'a.js': 'const x = 1;', 'b.js': 'const y = 2;' });
  const fp2 = computeContentFingerprint({ 'a.js': 'const x = 999;', 'b.js': 'const y = 2;' });
  assert.notEqual(fp1, fp2, 'fingerprint must change when file contents change');

  const arch = { backendRequired: true, databaseRequired: false, authenticationRequired: false, authorizationRequired: false, backendEntry: 'backend/worker.cjs' };
  const manifest = { projectId: 'p', files: [{ relativePath: 'backend/worker.cjs' }] };
  const built = buildBackendVerificationSpec({
    projectId: 'p',
    candidateId: 'cand-p-r1',
    candidateRevision: 1,
    architecture: arch,
    manifest,
    applicationContract: {
      schemaVersion: 1,
      api: { routes: [{ method: 'GET', path: '/api/ping', expectStatus: 200 }] }
    }
  });
  assert.equal(built.ok, true);

  // Tampering verificationSpecFingerprint fails inside runBackendVerification BEFORE spawning any worker
  const f02Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-f02-'));
  fs.mkdirSync(path.join(f02Dir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(f02Dir, 'backend/worker.cjs'), 'module.exports = () => ({});', 'utf8');
  const tampered = { ...built.spec, verificationSpecFingerprint: 'deadbeef' };
  const trustedContext = buildTrustedBackendExecutionContext({
    projectId: 'p',
    candidateId: 'cand-p-r1',
    candidateRevision: 1,
    approvedArchitecture: arch,
    approvedManifest: manifest,
    candidateDir: f02Dir,
    filesMap: { 'backend/worker.cjs': 'module.exports = () => ({});' }
  });
  let runRes;
  try {
    runRes = await runBackendVerification({
      projectId: 'p',
      candidateId: 'cand-p-r1',
      candidateRevision: 1,
      candidateDir: f02Dir,
      manifest,
      filesMap: { 'backend/worker.cjs': 'module.exports = () => ({});' },
      architecture: arch,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: tampered,
      trustedContext
    });
  } finally {
    fs.rmSync(f02Dir, { recursive: true, force: true });
  }
  assert.equal(runRes.isolationVerified, false);
  assert.equal(runRes.errorCode, 'VERIFICATION_SPEC_FINGERPRINT_MISMATCH');

  // Execution stage requires applicationContractFingerprint
  const noContractFp = { ...built.spec, applicationContractFingerprint: null };
  noContractFp.verificationSpecFingerprint = canonicalSha({ ...noContractFp, verificationSpecFingerprint: undefined });
  const execVal = validateBackendVerificationSpec(noContractFp, { stage: 'execution', projectId: 'p' });
  assert.equal(execVal.ok, false);
  assert.equal(execVal.code, 'REQUIRED_FINGERPRINT_MISSING');
});

test('F08: missing enforcement receipt on database layer blocks review dispatch', async () => {
  const deliveryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'db-f08-'));
  let reviewCalled = false;
  try {
    await assert.rejects(
      () => runFullStackWorkflow(
        {},
        deliveryRoot,
        {
          projectId: 'prj-f08',
          name: 'Receipt Test',
          description: 'DB receipt test',
          requestBudget: 5,
          architecture: {
            architectureClassification: 'backend-api-application',
            frontendRequired: false,
            backendRequired: true,
            databaseRequired: true,
            authenticationRequired: false,
            authorizationRequired: false,
            backendEntry: 'backend/worker.cjs'
          }
        },
        {
          attestFn: async () => ({ enforcementLevel: 'ISOLATION_VERIFIED' }),
          planFn: async () => ({
            title: 'Plan',
            summary: 's',
            files: [
              { relativePath: 'backend/worker.cjs', role: 'source', responsibility: 'w', dependencies: [] },
              { relativePath: 'database/schema.sql', role: 'schema', responsibility: 'd', dependencies: [] }
            ],
            tasks: [{ taskKey: 't1', title: 't', instructions: 'i', acceptanceCriteria: ['ok'], requirementIds: ['REQ-1'], verificationMethod: 'test', targetFiles: ['backend/worker.cjs', 'database/schema.sql'], dependsOn: [], priority: 'HIGH' }],
            requirements: [{ id: 'REQ-1', text: 'DB' }],
            generationGroups: [['backend/worker.cjs', 'database/schema.sql']],
            applicationContract: {
              schemaVersion: 1,
              database: { entities: [{ table: 'items', primaryKey: 'id', fields: [{ name: 'id', type: 'identifier' }] }] },
              api: { routes: [{ method: 'GET', path: '/api/items', expectStatus: 200, assertions: [{ op: 'exists', path: 'items' }] }] }
            }
          }),
          generateGroupFn: async () => ({
            'backend/worker.cjs': 'module.exports = () => ({});\n',
            'database/schema.sql': 'CREATE TABLE items (id TEXT PRIMARY KEY);\n'
          }),
          verifyFn: async () => ({
            backendUnit: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            independentTrustedTests: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            apiIntegration: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED', passed: 1 },
            // Intentionally missing OS_SANDBOX_ENFORCED on database!
            database: { status: 'PASS' },
            restartPersistence: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED' },
            boundaryTesting: { status: 'PASS', enforcementLevel: 'OS_SANDBOX_ENFORCED' }
          }),
          reviewFn: async () => { reviewCalled = true; return { decision: 'ACCEPTED' }; }
        }
      ),
      (err) => err.code === 'REVIEW_EVIDENCE_INCOMPLETE'
    );
    assert.equal(reviewCalled, false);
  } finally {
    fs.rmSync(deliveryRoot, { recursive: true, force: true });
  }
});
