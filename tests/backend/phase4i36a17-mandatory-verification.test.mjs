/**
 * Phase 4I.3.6A.17 — Step 1 / R01: Mandatory Backend Verification Specification Tests.
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runBackendVerification } from '../../native-host/backend/fullstack-backend-verifier.mjs';
import {
  DEFAULT_SANDBOX_EXE
} from '../../native-host/backend/fullstack-communication-broker.mjs';
import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  canonicalSha
} from '../../native-host/backend/fullstack-verification-spec.mjs';

const CALC_ARCH = {
  architectureClassification: 'backend-api-application',
  frontendRequired: false,
  backendRequired: true,
  databaseRequired: false,
  authenticationRequired: false,
  authorizationRequired: false,
  backendEntry: 'backend/worker.cjs'
};

function makeCtx(projectId, candidateId) {
  return buildTrustedBackendExecutionContext({
    projectId,
    candidateId,
    candidateRevision: 1,
    approvedArchitecture: CALC_ARCH,
    approvedManifest: { files: [{ relativePath: 'backend/worker.cjs' }] },
    filesMap: { 'backend/worker.cjs': 'module.exports = () => ({});' }
  });
}

test('V01: missing verificationSpec is rejected before worker execution', async () => {
  const res = await runBackendVerification({
    projectId: 'prj-v01',
    candidateId: 'cand-prj-v01-r1',
    candidateRevision: 1,
    candidateDir: os.tmpdir(),
    manifest: { files: [{ relativePath: 'backend/worker.cjs' }] },
    filesMap: { 'backend/worker.cjs': 'module.exports = () => ({});' },
    architecture: CALC_ARCH,
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
    verificationSpec: null,
    trustedContext: makeCtx('prj-v01', 'cand-prj-v01-r1')
  });
  assert.equal(res.isolationVerified, false);
  assert.equal(res.errorCode, 'VERIFICATION_SPEC_MISSING');
  assert.equal(res.layers.backendUnit.status, 'BLOCKED');
});

test('V02: empty verificationSpec {} is rejected before worker execution', async () => {
  const res = await runBackendVerification({
    projectId: 'prj-v02',
    candidateId: 'cand-prj-v02-r1',
    candidateRevision: 1,
    candidateDir: os.tmpdir(),
    manifest: { files: [{ relativePath: 'backend/worker.cjs' }] },
    filesMap: { 'backend/worker.cjs': 'module.exports = () => ({});' },
    architecture: CALC_ARCH,
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
    verificationSpec: {},
    trustedContext: makeCtx('prj-v02', 'cand-prj-v02-r1')
  });
  assert.equal(res.isolationVerified, false);
  assert.equal(res.errorCode, 'VERIFICATION_SPEC_EMPTY');
});

test('V03: verificationSpec missing verificationSpecFingerprint is rejected before worker execution', async () => {
  const res = await runBackendVerification({
    projectId: 'prj-v03',
    candidateId: 'cand-prj-v03-r1',
    candidateRevision: 1,
    candidateDir: os.tmpdir(),
    manifest: { files: [{ relativePath: 'backend/worker.cjs' }] },
    filesMap: { 'backend/worker.cjs': 'module.exports = () => ({});' },
    architecture: CALC_ARCH,
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
    verificationSpec: {
      schemaVersion: 1,
      workerScriptPath: 'backend/worker.cjs',
      apiChecks: [{ method: 'POST', path: '/api/sum', body: { a: 1, b: 2 }, expectStatus: 200 }]
    },
    trustedContext: makeCtx('prj-v03', 'cand-prj-v03-r1')
  });
  assert.equal(res.isolationVerified, false);
  assert.equal(res.errorCode, 'VERIFICATION_SPEC_FINGERPRINT_MISSING');
});

test('V04: tampered verificationSpecFingerprint is rejected before worker execution', async () => {
  const built = buildBackendVerificationSpec({
    projectId: 'prj-v04',
    candidateId: 'cand-prj-v04-r1',
    candidateRevision: 1,
    architecture: CALC_ARCH,
    manifest: { files: [{ relativePath: 'backend/worker.cjs' }] },
    applicationContract: {
      schemaVersion: 1,
      api: { routes: [{ method: 'POST', path: '/api/sum', sampleBody: { a: 1, b: 2 }, expectStatus: 200 }] }
    }
  });
  assert.equal(built.ok, true);
  const res = await runBackendVerification({
    projectId: 'prj-v04',
    candidateId: 'cand-prj-v04-r1',
    candidateRevision: 1,
    candidateDir: os.tmpdir(),
    manifest: { files: [{ relativePath: 'backend/worker.cjs' }] },
    filesMap: { 'backend/worker.cjs': 'module.exports = () => ({});' },
    architecture: CALC_ARCH,
    attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
    verificationSpec: { ...built.spec, verificationSpecFingerprint: 'deadbeef' },
    trustedContext: makeCtx('prj-v04', 'cand-prj-v04-r1')
  });
  assert.equal(res.isolationVerified, false);
  assert.equal(res.errorCode, 'VERIFICATION_SPEC_FINGERPRINT_MISMATCH');
});

test('V15: valid fingerprinted Calculation API spec executes inside real Windows AppContainer', async () => {
  assert.equal(fs.existsSync(DEFAULT_SANDBOX_EXE), true, 'devbridge-sandbox.exe required');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-v15-calc-'));
  try {
    const workerSrc = [
      "const fs = require('node:fs');",
      "const [,, _dataDir, reqFile] = process.argv;",
      "const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));",
      "const send = (status, body) => console.log('BROKER_RESPONSE=' + JSON.stringify({ status, body }));",
      "if (req.method === 'POST' && req.path === '/api/sum') {",
      "  const a = req.body?.a, b = req.body?.b;",
      "  if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b)) send(400, { error: 'INVALID_INPUT' });",
      "  else send(200, { sum: Number((a + b).toFixed(6)) });",
      "} else { send(404, { error: 'NOT_FOUND' }); }"
    ].join('\n');
    const testSrc = [
      "const assert = require('node:assert/strict');",
      "const test = require('node:test');",
      "test('10 + 20 = 30', () => assert.equal(10 + 20, 30));",
      "test('-5 + 2 = -3', () => assert.equal(-5 + 2, -3));",
      "test('0 + 0 = 0', () => assert.equal(0 + 0, 0));"
    ].join('\n');
    fs.mkdirSync(path.join(dir, 'backend'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'backend/worker.cjs'), workerSrc, 'utf8');
    fs.writeFileSync(path.join(dir, 'test/calc.test.cjs'), testSrc, 'utf8');

    const filesMap = { 'backend/worker.cjs': workerSrc, 'test/calc.test.cjs': testSrc };
    const manifest = { files: [{ relativePath: 'backend/worker.cjs' }, { relativePath: 'test/calc.test.cjs' }] };
    const applicationContract = {
      schemaVersion: 1,
      api: {
        routes: [{
          method: 'POST',
          path: '/api/sum',
          sampleBody: { a: 10, b: 20 },
          invalidBody: { a: 'bad', b: 2 },
          expectStatus: 200,
          invalidExpectStatus: 400,
          assertions: [{ op: 'numericEquals', path: 'sum', value: 30 }]
        }]
      }
    };
    const trustedContext = buildTrustedBackendExecutionContext({
      projectId: 'prj-v15-calc',
      candidateId: 'cand-prj-v15-calc-r1',
      candidateRevision: 1,
      approvedArchitecture: CALC_ARCH,
      approvedApplicationContract: applicationContract,
      approvedManifest: manifest,
      candidateDir: dir,
      filesMap
    });
    const built = buildBackendVerificationSpec({
      projectId: 'prj-v15-calc',
      candidateId: 'cand-prj-v15-calc-r1',
      candidateRevision: 1,
      architecture: CALC_ARCH,
      manifest,
      applicationFingerprint: trustedContext.applicationFingerprint,
      trustedTestSuiteFingerprint: trustedContext.trustedTestSuiteFingerprint,
      applicationContract
    });
    assert.equal(built.ok, true, built.code);

    const res = await runBackendVerification({
      projectId: 'prj-v15-calc',
      candidateId: 'cand-prj-v15-calc-r1',
      candidateRevision: 1,
      candidateDir: dir,
      manifest,
      filesMap,
      architecture: CALC_ARCH,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: built.spec,
      trustedContext,
      sandboxExe: DEFAULT_SANDBOX_EXE
    });
    assert.equal(res.isolationVerified, true);
    assert.equal(res.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.equal(res.layers.backendUnit.status, 'PASS');
    assert.equal(res.layers.apiIntegration.status, 'PASS');
    assert.equal(res.layers.database.status, 'NOT_REQUIRED');
    assert.equal(res.layers.authentication.status, 'NOT_REQUIRED');
    assert.equal(res.layers.authorization.status, 'NOT_REQUIRED');
    assert.equal(res.layers.restartPersistence.status, 'NOT_REQUIRED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
