/**
 * Phase 4I.3.6A.2 — Automatic Application Contract & Verification Compiler Suite.
 *
 * ZERO manual verificationSpec, dbProbe, apiChecks, authChecks, or rbacChecks injected!
 * Pure repository-relative imports (`../../native-host/backend/...`).
 * ZERO live Codex / Antigravity / Alpha X Gateway calls. ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildApiVerificationPlan,
  buildAuthenticationVerificationPlan,
  buildAuthorizationVerificationPlan,
  buildDatabaseVerificationPlan,
  compileVerificationContractFromPlan,
  validateApplicationContract
} from '../../native-host/backend/fullstack-application-contract.mjs';
import { runBackendVerification } from '../../native-host/backend/fullstack-backend-verifier.mjs';
import {
  buildBackendVerificationSpec,
  buildTrustedBackendExecutionContext,
  validateBackendVerificationSpec
} from '../../native-host/backend/fullstack-verification-spec.mjs';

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

test('P01–P06: validateApplicationContract rejects missing/empty/invalid contracts & SQL-injection identifiers', () => {
  const fullArch = { backendRequired: true, databaseRequired: true, authenticationRequired: true, authorizationRequired: true };
  assert.equal(validateApplicationContract(null, fullArch).code, 'APPLICATION_CONTRACT_MISSING');
  assert.equal(validateApplicationContract({ schemaVersion: 1 }, fullArch).code, 'API_VERIFICATION_PLAN_EMPTY');
  assert.equal(validateApplicationContract({ schemaVersion: 1, api: { routes: [{ method: 'GET', path: '/api/x' }] } }, fullArch).code, 'DATABASE_CONTRACT_MISSING');
  assert.equal(validateApplicationContract({
    schemaVersion: 1,
    api: { routes: [{ method: 'GET', path: '/api/x' }] },
    database: { entities: [{ table: 'users; DROP TABLE users;--', primaryKey: 'id', fields: [] }] }
  }, fullArch).code, 'APPLICATION_CONTRACT_INVALID');
  assert.equal(validateApplicationContract({
    schemaVersion: 1,
    api: { routes: [{ method: 'GET', path: '/api/x' }] },
    database: { entities: [{ table: 'students', primaryKey: 'reg_no', fields: [{ name: 'reg_no', type: 'identifier' }] }] }
  }, fullArch).code, 'AUTH_CONTRACT_MISSING');
  assert.equal(validateApplicationContract({
    schemaVersion: 1,
    api: { routes: [{ method: 'GET', path: '/api/x' }] },
    database: { entities: [{ table: 'students', primaryKey: 'reg_no', fields: [{ name: 'reg_no', type: 'identifier' }] }] },
    authentication: { loginRoute: '/api/auth/login', logoutRoute: '/api/auth/logout' }
  }, fullArch).code, 'RBAC_CONTRACT_MISSING');
});

test('P08 Fixture A (CampusFlow): ZERO manual verificationSpec — automatically compiled & ALL 6 layers PASS in AppContainer', { skip: !HAS_SANDBOX && 'Sandbox executable unavailable' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-4i36a2-cf-'));
  try {
    const filesMap = {
      'database/schema.sql': `
        CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL, role TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS students (reg_no TEXT PRIMARY KEY, name TEXT NOT NULL, department TEXT NOT NULL);
      `,
      'backend/student-service.cjs': `
        function normalizeRegNo(v) { return String(v || '').trim().toUpperCase(); }
        module.exports = { normalizeRegNo };
      `,
      'backend/worker.cjs': `
        const crypto = require('node:crypto');
        const fs = require('node:fs');
        const path = require('node:path');
        const { DatabaseSync } = require('node:sqlite');
        const { normalizeRegNo } = require('./student-service.cjs');
        const [,, dataDir, reqFile] = process.argv;
        const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
        const db = new DatabaseSync(path.join(dataDir, 'app.sqlite'));
        db.exec(fs.readFileSync(path.join(process.cwd(), 'database/schema.sql'), 'utf8'));
        const hashPw = (pw) => crypto.createHash('sha256').update('s:' + pw).digest('hex');
        db.prepare('INSERT OR IGNORE INTO users (username, password_hash, role) VALUES (?, ?, ?)').run('admin', hashPw('Adm!123'), 'admin');
        db.prepare('INSERT OR IGNORE INTO users (username, password_hash, role) VALUES (?, ?, ?)').run('teacher', hashPw('Tch!123'), 'teacher');
        const send = (status, body) => console.log('BROKER_RESPONSE=' + JSON.stringify({ status, body }));
        function handle() {
          const h = String(req.headers?.authorization || '');
          const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
          const sess = tok ? db.prepare('SELECT username, role FROM sessions WHERE token=?').get(tok) : null;
          if (req.method === 'POST' && req.path === '/api/auth/login') {
            const u = db.prepare('SELECT * FROM users WHERE username=?').get(req.body?.username || '');
            if (!u || u.password_hash !== hashPw(req.body?.password || '')) return send(401, { error: 'INVALID_CREDENTIALS' });
            const t = crypto.randomBytes(16).toString('hex');
            db.prepare('INSERT INTO sessions (token, username, role) VALUES (?, ?, ?)').run(t, u.username, u.role);
            return send(200, { token: t, role: u.role });
          }
          if (req.method === 'POST' && req.path === '/api/auth/logout') {
            if (!sess) return send(401, { error: 'UNAUTHORIZED' });
            db.prepare('DELETE FROM sessions WHERE token=?').run(tok);
            return send(200, { ok: true });
          }
          if (!sess) return send(401, { error: 'UNAUTHORIZED' });
          if (req.method === 'GET' && req.path === '/api/students') return send(200, { items: db.prepare('SELECT * FROM students').all() });
          if (req.method === 'POST' && req.path === '/api/students') {
            if (sess.role !== 'admin') return send(403, { error: 'FORBIDDEN' });
            const reg = normalizeRegNo(req.body?.reg_no);
            if (!reg || !req.body?.name) return send(400, { error: 'INVALID_INPUT' });
            try {
              db.prepare('INSERT INTO students (reg_no, name, department) VALUES (?, ?, ?)').run(reg, req.body.name, req.body.department || 'CS');
              return send(201, { reg_no: reg });
            } catch {
              return send(409, { error: 'DUPLICATE_REG_NO' });
            }
          }
          return send(404, { error: 'NOT_FOUND' });
        }
        try { handle(); } finally { try { db.close(); } catch {} }
      `,
      'test/student.test.cjs': `
        const assert = require('node:assert/strict');
        const test = require('node:test');
        const { normalizeRegNo } = require('../backend/student-service.cjs');
        test('normalizeRegNo trims and uppercases', () => assert.equal(normalizeRegNo(' cf-001 '), 'CF-001'));
      `
    };
    writeFiles(dir, filesMap);
    const architecture = {
      backendRequired: true, databaseRequired: true, authenticationRequired: true, authorizationRequired: true
    };
    // Normal structured planning contract — NO manual dbProbe / apiChecks / authChecks / rbacChecks!
    const applicationContract = {
      schemaVersion: 1,
      database: {
        entities: [{
          table: 'students',
          primaryKey: 'reg_no',
          fields: [
            { name: 'reg_no', type: 'identifier', sampleValue: 'CF-001' },
            { name: 'name', type: 'text', sampleValue: 'Riya Test' },
            { name: 'department', type: 'text', sampleValue: 'CS' }
          ]
        }]
      },
      api: {
        routes: [
          { method: 'POST', path: '/api/students', authRole: 'admin', protected: true, sampleBody: { reg_no: 'CF-002', name: 'Arun Test', department: 'CS' }, duplicateExpectStatus: 409, invalidBody: {} },
          { method: 'GET', path: '/api/students', authRole: 'admin', protected: true, expectStatus: 200 }
        ]
      },
      authentication: {
        loginRoute: '/api/auth/login',
        logoutRoute: '/api/auth/logout',
        protectedRoute: '/api/students',
        testCredentials: {
          admin: { username: 'admin', password: 'Adm!123' },
          teacher: { username: 'teacher', password: 'Tch!123' }
        }
      },
      authorization: {
        roles: ['admin', 'teacher'],
        permissions: [
          { role: 'guest', method: 'GET', path: '/api/students', expectStatus: 401 },
          { role: 'teacher', method: 'GET', path: '/api/students', expectStatus: 200 },
          { role: 'teacher', method: 'POST', path: '/api/students', sampleBody: { reg_no: 'CF-999', name: 'Blocked' }, expectStatus: 403 }
        ]
      }
    };
    const manifest = { files: Object.keys(filesMap).map((r) => ({ relativePath: r })) };
    const trustedContext = buildTrustedBackendExecutionContext({
      projectId: 'cf-auto-4i36a2',
      candidateId: 'cand-cf-r1',
      candidateRevision: 1,
      approvedArchitecture: architecture,
      approvedApplicationContract: applicationContract,
      approvedManifest: manifest,
      candidateDir: dir,
      filesMap
    });
    const built = buildBackendVerificationSpec({
      projectId: 'cf-auto-4i36a2',
      candidateId: 'cand-cf-r1',
      candidateRevision: 1,
      architecture,
      manifest,
      applicationContract,
      applicationFingerprint: trustedContext.applicationFingerprint,
      trustedTestSuiteFingerprint: trustedContext.trustedTestSuiteFingerprint
    });
    assert.equal(built.ok, true);
    assert.equal(validateBackendVerificationSpec(built.spec).ok, true);
    const res = await runBackendVerification({
      projectId: 'cf-auto-4i36a2',
      candidateId: 'cand-cf-r1',
      candidateRevision: 1,
      candidateDir: dir,
      manifest,
      filesMap,
      architecture,
      attestation: { enforcementLevel: 'ISOLATION_VERIFIED' },
      verificationSpec: built.spec,
      trustedContext,
      sandboxExe: SANDBOX_EXE
    });
    assert.equal(res.layers.backendUnit.status, 'PASS');
    assert.equal(res.layers.database.status, 'PASS');
    assert.equal(res.layers.restartPersistence.status, 'PASS');
    assert.equal(res.layers.apiIntegration.status, 'PASS');
    assert.equal(res.layers.authentication.status, 'PASS');
    assert.equal(res.layers.authorization.status, 'PASS');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P08 Fixture C (Calculation API): automatic contract produces PASS without DB/auth/RBAC', () => {
  const architecture = { backendRequired: true, databaseRequired: false, authenticationRequired: false, authorizationRequired: false };
  const contract = {
    schemaVersion: 1,
    api: {
      routes: [
        { method: 'POST', path: '/api/sum', sampleBody: { values: [1, 2.5, -0.5] }, expectStatus: 200, invalidBody: { values: [] } }
      ]
    }
  };
  const compiled = compileVerificationContractFromPlan(contract, architecture);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.contract.dbProbe, null);
  assert.equal(compiled.contract.authChecks, null);
  assert.equal(compiled.contract.apiChecks.length, 2);
  assert.deepEqual(compiled.contract.rbacChecks, []);
});
