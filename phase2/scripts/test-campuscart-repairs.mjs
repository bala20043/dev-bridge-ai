import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const { parseProjectBrief, reconcileBriefVersions } = await import(
  '../dist/src/verification/brief-parser.js'
);
const {
  discoverBackendEntrypoint,
  verifyBackendFoundation
} = await import('../dist/src/verification/backend-verifier.js');
const { createRealEngineAdapters } = await import('../dist/src/bridge/real-engine-adapters.js');
const { RecoveryManager } = await import('../dist/src/core/recovery-manager.js');
const { evaluateProjectVerification } = await import('../dist/src/verification/evidence-verifier.js');

function loadExtensionBriefParser() {
  const sandbox = { window: null, TextEncoder };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(REPO_ROOT, 'extension', 'js', 'services', 'brief-parser.js'), 'utf8'),
    sandbox
  );
  return sandbox.DevBridge.BriefParser;
}

const CAMPUSCART_STYLE_BRIEF = [
  'MODULE 1 — Authentication and User Management',
  '- Users can register with email and password.',
  '- Users can sign in and maintain a session.',
  'MODULE 7 — Backend and Database',
  '- Express server exposes GET /api/health returning JSON.',
  '- SQLite database enables foreign keys and persists across restart.',
  'DEVELOPMENT INSTRUCTIONS',
  '- Use parameterized queries everywhere.',
  'DESIGN REQUIREMENTS',
  '- Responsive layout for mobile and desktop.',
  'BUSINESS RULES',
  '- Do not collect real payment credentials.',
  '- Do not modify DevBridge AI itself.',
  'DEMONSTRATION DATA',
  '- Seed 12 campus products starting at ₹49.',
  'PLANNING AND VERIFICATION',
  '- Run automated tests after every task.'
].join('\n');

function writeRealFoundationServer(ws, opts = {}) {
  fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'server', 'db'), { recursive: true });
  const healthRoute = opts.omitHealth
    ? ''
    : `if (req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, db: true }));
      return;
    }`;
  const dbInit = opts.dbMode === 'plaintext'
    ? `if (dbPath && !fs.existsSync(dbPath)) { fs.writeFileSync(dbPath, "hello"); }`
    : opts.dbMode === 'corrupt'
      ? `if (dbPath && !fs.existsSync(dbPath)) {
          const buf = Buffer.alloc(4096, 0x7f);
          buf.write("SQLite format 3\\0", 0, "utf8");
          fs.writeFileSync(dbPath, buf);
        }`
      : opts.dbMode === 'wipe-on-restart'
        ? `if (dbPath) {
            if (fs.existsSync(dbPath)) fs.rmSync(dbPath, { force: true });
            const db = new DatabaseSync(dbPath);
            db.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
            db.close();
          }`
        : `if (dbPath) {
            const db = new DatabaseSync(dbPath);
            db.exec("PRAGMA foreign_keys = ON;");
            db.exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL);");
            db.close();
          }`;

  fs.writeFileSync(
    path.join(ws, 'server', 'src', 'app.js'),
    [
      'import fs from "node:fs";',
      'import http from "node:http";',
      'import { DatabaseSync } from "node:sqlite";',
      'export function createApp() {',
      '  const dbPath = process.env.DB_PATH;',
      `  ${dbInit}`,
      '  return http.createServer((req, res) => {',
      `    ${healthRoute}`,
      '    res.writeHead(404, { "Content-Type": "application/json" });',
      '    res.end(JSON.stringify({ error: "Not found" }));',
      '  });',
      '}'
    ].join('\n'),
    'utf8'
  );
}

test('1-3. Structural headings filtered as section metadata with 100% TS/JS SHA-256 parity', () => {
  const tsParsed = parseProjectBrief({
    projectId: 'campuscart-test',
    name: 'CampusCart',
    description: 'Smart College Store',
    rawFeatures: CAMPUSCART_STYLE_BRIEF,
    featuresList: [],
    instructions: '',
    targetDurationMinutes: 120,
    revision: 1
  });

  const extParser = loadExtensionBriefParser();
  const jsParsed = extParser.parseProjectBriefSync({
    projectId: 'campuscart-test',
    name: 'CampusCart',
    description: 'Smart College Store',
    rawFeatures: CAMPUSCART_STYLE_BRIEF,
    featuresList: [],
    instructions: '',
    targetDurationMinutes: 120,
    revision: 1
  });

  assert.equal(tsParsed.hash, jsParsed.hash, 'Extension JS and backend TS brief SHA-256 hashes must match exactly');
  assert.equal(tsParsed.requirements.length, jsParsed.requirements.length);

  const texts = tsParsed.requirements.map((r) => r.sourceText);
  for (const heading of [
    'MODULE 1 — Authentication and User Management',
    'MODULE 7 — Backend and Database',
    'DEVELOPMENT INSTRUCTIONS',
    'DESIGN REQUIREMENTS',
    'BUSINESS RULES',
    'DEMONSTRATION DATA',
    'PLANNING AND VERIFICATION'
  ]) {
    assert.ok(!texts.includes(heading), `Structural heading must NOT become a requirement: ${heading}`);
  }

  const healthReq = tsParsed.requirements.find((r) => r.sourceText.includes('/api/health'));
  assert.ok(healthReq);
  assert.equal(healthReq.section, 'MODULE 7 — Backend and Database');
  assert.ok(tsParsed.requirements.some((r) => r.sourceText.includes('₹49')));
  assert.ok(tsParsed.constraints.some((c) => /Do not collect real payment credentials/i.test(c)));
  assert.ok(tsParsed.constraints.some((c) => /Do not modify DevBridge AI itself/i.test(c)));
});

test('4. Real SQLite database passes verifyBackendFoundation with schema & restart sentinel proof', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-sqlite-ok-'));
  const tempDb = path.join(ws, 'isolated.sqlite');
  try {
    writeRealFoundationServer(ws, { dbMode: 'real' });
    const discovered = discoverBackendEntrypoint(ws);
    assert.ok(discovered);
    assert.equal(discovered.file, 'server/src/app.js');
    assert.equal(discovered.kind, 'app-factory');

    const result = await verifyBackendFoundation({
      workspaceDir: ws,
      entrypoint: discovered,
      healthPath: '/api/health',
      tempDbPath: tempDb
    });
    assert.equal(result.passed, true, JSON.stringify(result.failedChecks));
    assert.ok(result.checks.some((c) => c.checkId === 'server_startup' && c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'api_health_json' && c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'json_error_responses' && c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_integrity_and_schema' && c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'process_restart_health' && c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_db_persisted_restart' && c.passed));

    // Confirm temporary sentinel probe table was cleaned up
    const db = new DatabaseSync(tempDb);
    const leftOver = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='_devbridge_restart_probe';").get();
    db.close();
    assert.equal(leftOver, undefined, 'Sentinel probe table should be cleaned up after verification');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('5. Plain text "hello" database file fails real SQLite persistence verification', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-sqlite-txt-'));
  const tempDb = path.join(ws, 'fake.sqlite');
  try {
    writeRealFoundationServer(ws, { dbMode: 'plaintext' });
    const result = await verifyBackendFoundation({
      workspaceDir: ws,
      healthPath: '/api/health',
      tempDbPath: tempDb
    });
    assert.equal(result.passed, false);
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_integrity_and_schema' && !c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_db_persisted_restart' && !c.passed));
    assert.ok(result.failedChecks.some((m) => /not a valid SQLite/i.test(m)));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('6. Corrupt SQLite database fails PRAGMA integrity_check', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-sqlite-corrupt-'));
  const tempDb = path.join(ws, 'corrupt.sqlite');
  try {
    writeRealFoundationServer(ws, { dbMode: 'corrupt' });
    const result = await verifyBackendFoundation({
      workspaceDir: ws,
      healthPath: '/api/health',
      tempDbPath: tempDb
    });
    assert.equal(result.passed, false);
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_integrity_and_schema' && !c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_db_persisted_restart' && !c.passed));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('7. Database wiped/recreated on server restart fails sentinel persistence readback', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-sqlite-wipe-'));
  const tempDb = path.join(ws, 'wiped.sqlite');
  try {
    writeRealFoundationServer(ws, { dbMode: 'wipe-on-restart' });
    const result = await verifyBackendFoundation({
      workspaceDir: ws,
      healthPath: '/api/health',
      tempDbPath: tempDb
    });
    assert.equal(result.passed, false);
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_integrity_and_schema' && c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_db_persisted_restart' && !c.passed));
    assert.ok(result.failedChecks.some((m) => /lost restart probe|recreated or wiped/i.test(m)));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('8. Missing /api/health endpoint fails foundation verification', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-no-health-'));
  const tempDb = path.join(ws, 'isolated.sqlite');
  try {
    writeRealFoundationServer(ws, { dbMode: 'real', omitHealth: true });
    const result = await verifyBackendFoundation({
      workspaceDir: ws,
      healthPath: '/api/health',
      tempDbPath: tempDb
    });
    assert.equal(result.passed, false);
    assert.ok(result.checks.some((c) => c.checkId === 'api_health_json' && !c.passed));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('9. Production runWorker path executes foundation verifier without commerce routes & audits constraints', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-prod-worker-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-store-'));
  try {
    writeRealFoundationServer(ws, { dbMode: 'real' });
    const brief = parseProjectBrief({
      projectId: 'cc-prod-test',
      name: 'CampusCart Foundation',
      description: 'Backend foundation without commerce APIs',
      rawFeatures: [
        'MODULE 7 — Backend and Database',
        '- Implement GET /api/health returning JSON.',
        'BUSINESS RULES',
        '- Do not modify DevBridge AI itself.',
        '- Do not deploy publicly.'
      ].join('\n'),
      featuresList: [],
      instructions: '',
      targetDurationMinutes: 60,
      revision: 1
    });

    const healthReq = brief.requirements.find((r) => r.sourceText.includes('/api/health'));
    const boundaryReq = brief.requirements.find((r) => r.sourceText.includes('DevBridge AI'));
    const deployReq = brief.requirements.find((r) => r.sourceText.includes('deploy publicly'));
    assert.ok(healthReq && boundaryReq && deployReq);

    const adapters = createRealEngineAdapters({
      storeDir,
      workspaceGuard: { allowedRoots: [ws] },
      executeWorkspaceStep: async () => ({
        summary: 'Implemented Express health & SQLite foundation.',
        passedTests: 1,
        failedTests: 0,
        testResults: 'foundation ok',
        modifiedFiles: ['server/src/app.js'],
        commandsExecuted: []
      })
    });

    const isWin = process.platform === 'win32';
    const taskReqIds = isWin
      ? [healthReq.id, boundaryReq.id, deployReq.id]
      : [healthReq.id, deployReq.id];
    if (!isWin) {
      await assert.rejects(
        () =>
          adapters.runWorker({
            userId: 'user-cc-test',
            projectId: 'cc-prod-test',
            workspacePath: ws,
            workspaceApproved: true,
            briefSpec: brief,
            task: {
              id: 'task-foundation-1',
              task_key: 'T-FOUND-1',
              title: 'Backend foundation setup',
              brief_hash: brief.hash,
              brief_revision: 1,
              target_files: ['server/src/app.js'],
              requirement_ids: [healthReq.id, boundaryReq.id, deployReq.id],
              verification_method: 'http_api_and_db_restart'
            },
            attemptNumber: 1
          }),
        { code: 'UNSUPPORTED_MANDATORY_CHECK' }
      );
    }

    const res = await adapters.runWorker({
      userId: 'user-cc-test',
      projectId: 'cc-prod-test',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      task: {
        id: 'task-foundation-1',
        task_key: 'T-FOUND-1',
        title: 'Backend foundation setup',
        brief_hash: brief.hash,
        brief_revision: 1,
        target_files: ['server/src/app.js'],
        requirement_ids: taskReqIds,
        verification_method: 'http_api_and_db_restart'
      },
      attemptNumber: 1
    });

    assert.equal(res.evidence.executionMode, 'http-integration', 'Foundation task must run real http-integration verifier');
    const checks = res.evidence.requirementChecks;
    const healthCheck = checks.find((c) => c.requirementId === healthReq.id);
    const boundaryCheck = checks.find((c) => c.requirementId === boundaryReq.id);
    const deployCheck = checks.find((c) => c.requirementId === deployReq.id);

    assert.equal(healthCheck?.passed, true, `Health foundation check should pass: ${healthCheck?.diagnostics}`);
    if (isWin) {
      assert.equal(boundaryCheck?.passed, false, 'Self-reported modifiedFiles without independent audit must remain UNVERIFIED');
      assert.match(boundaryCheck?.diagnostics ?? '', /UNVERIFIED:/);
    }
    assert.equal(deployCheck?.passed, false, 'External deployment policy must remain UNVERIFIED without external audit proof');
    assert.match(deployCheck?.diagnostics ?? '', /UNVERIFIED:/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('9b. Per-requirement schema/FK, route probing, and positive/negative workspace containment controls', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-per-req-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-per-req-store-'));
  try {
    fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'server', 'src', 'app.js'),
      [
        'import http from "node:http";',
        'import { DatabaseSync } from "node:sqlite";',
        'export function createApp() {',
        '  const dbPath = process.env.DB_PATH;',
        '  if (dbPath) {',
        '    const db = new DatabaseSync(dbPath);',
        '    db.exec("PRAGMA foreign_keys = ON;");',
        '    db.exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL);");',
        '    db.exec("CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id));");',
        '    db.close();',
        '  }',
        '  return http.createServer((req, res) => {',
        '    if (req.url === "/api/health") {',
        '      res.writeHead(200, { "Content-Type": "application/json" });',
        '      res.end(JSON.stringify({ ok: true }));',
        '      return;',
        '    }',
        '    res.writeHead(404, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ error: "Not found" }));',
        '  });',
        '}'
      ].join('\n'),
      'utf8'
    );

    const brief = parseProjectBrief({
      projectId: 'cc-per-req',
      name: 'Generic App',
      description: 'Per-requirement verification test',
      rawFeatures: [
        'MODULE 7 — Backend and Database',
        '- Implement GET /api/health returning JSON.',
        '- Create SQLite tables for sessions and users with foreign keys.',
        '- Implement GET /api/orders returning JSON.',
        'BUSINESS RULES',
        '- Do not modify DevBridge AI itself.'
      ].join('\n'),
      featuresList: [],
      instructions: '',
      targetDurationMinutes: 60,
      revision: 1
    });

    const healthReq = brief.requirements.find((r) => r.sourceText.includes('/api/health'));
    const schemaReq = brief.requirements.find((r) => r.sourceText.includes('sessions and users'));
    const ordersReq = brief.requirements.find((r) => r.sourceText.includes('/api/orders'));
    const boundaryReq = brief.requirements.find((r) => r.sourceText.includes('DevBridge AI'));
    assert.ok(healthReq && schemaReq && ordersReq && boundaryReq);

    const adapters = createRealEngineAdapters({
      storeDir,
      workspaceGuard: { allowedRoots: [ws] },
      executeWorkspaceStep: async () => ({
        summary: 'Implemented users+sessions FK schema and /api/health.',
        passedTests: 1,
        failedTests: 0,
        testResults: 'ok',
        modifiedFiles: ['server/src/app.js'],
        workspaceContainmentAudit: { verified: true, source: 'sandbox-fs-monitor' },
        commandsExecuted: []
      })
    });

    const isWin9b = process.platform === 'win32';
    const taskReqIds9b = isWin9b
      ? brief.mandatoryIds
      : brief.mandatoryIds.filter((id) => id !== boundaryReq.id);
    if (!isWin9b) {
      await assert.rejects(
        () =>
          adapters.runWorker({
            userId: 'user-cc-per-req',
            projectId: 'cc-per-req',
            workspacePath: ws,
            workspaceApproved: true,
            briefSpec: brief,
            task: {
              id: 'task-per-req-1',
              task_key: 'T-PR-1',
              title: 'Backend foundation',
              brief_hash: brief.hash,
              brief_revision: 1,
              target_files: ['server/src/app.js'],
              requirement_ids: brief.mandatoryIds,
              verification_method: 'http_api_and_db_restart'
            },
            attemptNumber: 1
          }),
        { code: 'UNSUPPORTED_MANDATORY_CHECK' }
      );
    }

    const res = await adapters.runWorker({
      userId: 'user-cc-per-req',
      projectId: 'cc-per-req',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      task: {
        id: 'task-per-req-1',
        task_key: 'T-PR-1',
        title: 'Backend foundation',
        brief_hash: brief.hash,
        brief_revision: 1,
        target_files: ['server/src/app.js'],
        requirement_ids: taskReqIds9b,
        verification_method: 'http_api_and_db_restart'
      },
      attemptNumber: 1
    });

    const checks = res.evidence.requirementChecks;
    assert.equal(checks.find((c) => c.requirementId === healthReq.id)?.passed, true, 'Health check must pass');
    assert.equal(checks.find((c) => c.requirementId === schemaReq.id)?.passed, true, 'Real sessions+users+FK schema must pass');
    assert.equal(checks.find((c) => c.requirementId === ordersReq.id)?.passed, false, 'Missing GET /api/orders route returning 404 must fail');
    if (isWin9b) {
      assert.equal(checks.find((c) => c.requirementId === boundaryReq.id)?.passed, false, 'Worker self-attested containment audit must be ignored and stay UNVERIFIED');
      assert.match(checks.find((c) => c.requirementId === boundaryReq.id)?.diagnostics ?? '', /UNVERIFIED:/);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('9c. Exact FK relations, exact unique column sets (incl. composite), and JSON array response shapes', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-exact-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-exact-store-'));
  try {
    fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'server', 'src', 'app.js'),
      [
        'import http from "node:http";',
        'import { DatabaseSync } from "node:sqlite";',
        'export function createApp() {',
        '  const dbPath = process.env.DB_PATH;',
        '  if (dbPath) {',
        '    const db = new DatabaseSync(dbPath);',
        '    db.exec("PRAGMA foreign_keys = ON;");',
        '    db.exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);");',
        '    db.exec("CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, FOREIGN KEY(user_id) REFERENCES users(id));");',
        '    db.exec("CREATE TABLE IF NOT EXISTS memberships (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, role TEXT NOT NULL, UNIQUE(user_id, role));");',
        '    db.close();',
        '  }',
        '  return http.createServer((req, res) => {',
        '    if (req.url === "/api/health") {',
        '      res.writeHead(200, { "Content-Type": "application/json" });',
        '      res.end(JSON.stringify({ ok: true }));',
        '      return;',
        '    }',
        '    if (req.url === "/api/orders") {',
        '      res.writeHead(200, { "Content-Type": "application/json" });',
        '      res.end(JSON.stringify({ orders: [] }));',
        '      return;',
        '    }',
        '    res.writeHead(404, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ error: "Not found" }));',
        '  });',
        '}'
      ].join('\n'),
      'utf8'
    );

    const brief = parseProjectBrief({
      projectId: 'cc-exact',
      name: 'Exact Verifier Test',
      description: 'Validates exact FK, unique columns, composite index, and orders array shape',
      rawFeatures: [
        'MODULE 7 — Backend and Database',
        '- Implement GET /api/health returning JSON.',
        '- Create SQLite tables for sessions and users with foreign keys from sessions.user_id to users.id.',
        '- Create SQLite tables for users with unique email addresses.',
        '- Create SQLite table for memberships with unique (user_id, role).',
        '- Create SQLite table for memberships with unique user_id.',
        '- Implement GET /api/orders returning JSON containing an orders array.'
      ].join('\n'),
      featuresList: [],
      instructions: '',
      targetDurationMinutes: 60,
      revision: 1
    });

    const adapters = createRealEngineAdapters({
      storeDir,
      workspaceGuard: { allowedRoots: [ws] },
      executeWorkspaceStep: async () => ({
        summary: 'Created exact schema and orders array route.',
        passedTests: 1,
        failedTests: 0,
        testResults: 'ok',
        modifiedFiles: ['server/src/app.js'],
        commandsExecuted: []
      })
    });

    const res = await adapters.runWorker({
      userId: 'u-exact',
      projectId: 'cc-exact',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      task: {
        id: 't-exact',
        task_key: 'T-EXACT',
        title: 'Exact schema & routes',
        brief_hash: brief.hash,
        brief_revision: 1,
        target_files: ['server/src/app.js'],
        requirement_ids: brief.mandatoryIds,
        verification_method: 'http_api_and_db_restart'
      },
      attemptNumber: 1
    });

    const byText = (sub) => {
      const r = brief.requirements.find((x) => x.sourceText.includes(sub));
      assert.ok(r, `missing req ${sub}`);
      return res.evidence.requirementChecks.find((c) => c.requirementId === r.id);
    };

    assert.equal(byText('/api/health')?.passed, true);
    assert.equal(byText('sessions.user_id to users.id')?.passed, true);
    assert.equal(byText('unique email')?.passed, true);
    assert.equal(byText('unique (user_id, role)')?.passed, true, 'Exact composite unique index must pass');
    assert.equal(byText('unique user_id')?.passed, false, 'Composite (user_id, role) must NOT satisfy single-column unique user_id');
    assert.equal(byText('orders array')?.passed, true, '{ orders: [] } must satisfy orders array shape');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('10b. RecoveryManager blocks grant issuance on unresolved/drifted brief reconciliation with zero RPC calls', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-rec-gate-'));
  try {
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const add = (a, b) => a + b;\n', 'utf8');
    const text = 'Calculate addition of two numbers.';
    const brief = parseProjectBrief({ name: 'Demo', description: '', rawFeatures: text, revision: 1, targetDurationMinutes: 120 });
    let project = { id: 'p', owner_id: 'u', name: 'Demo', status: 'PAUSED', approved_workspace_ref: ws, brief_spec: brief, brief_revision: 1, requirements: [text] };
    const task = { id: 't', project_id: 'p', owner_id: 'u', status: 'BLOCKED', title: 'Calc', instructions: text, version: 5, attempt_number: 2, brief_revision: 1, target_files: ['index.js'], requirement_ids: brief.mandatoryIds };
    let txCalls = 0;
    const fetchFn = async (url, init) => {
      const k = new URL(url).pathname.split('/').pop();
      if (k === 'authorize_task_recovery_tx') {
        txCalls++;
        const b = JSON.parse(init.body);
        return Response.json({ grant: { id: 'g', status: 'AUTHORIZED', authorized_attempt: 3, scope_digest: b.p_scope_digest }, task });
      }
      const rows = { projects: [project], tasks: [task], reports: [], reviews: [{ id: 'r', report_id: 'rep', review_decision: 'CHANGES_REQUIRED' }], task_recovery_grants: [] };
      return Response.json(rows[k]);
    };
    const m = new RecoveryManager({
      supabaseUrl: 'https://fixture.invalid',
      publishableKey: 'test',
      fetchFn,
      stateManager: { readUserWorkspaces: () => ({ p: { workspacePath: ws } }) },
      workspaceManager: { verifyAuthorizedRecoveryWorkspace: () => ({ ok: true, canonicalPath: ws }) },
      eventManager: {}
    });

    // Consistent preflight succeeds; then drift occurs before authorize -> MUST block with 0 txCalls
    const pre = await m.preflightTaskRecovery('u', 'Bearer test', { projectId: 'p', taskId: 't' });
    assert.equal(pre.status, 200);
    assert.equal(txCalls, 0);

    project = { ...project, requirements: ['Display current time.'] };
    const blocked = await m.authorizeTaskRecovery('u', 'Bearer test', {
      projectId: 'p',
      taskId: 't',
      briefRevision: 1,
      expectedVersion: 5,
      lastReviewedAttempt: 2,
      scopeDigest: pre.body.scopeDigest,
      userConfirmedBillableAttempt: true,
      proposedTargetFiles: task.target_files
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, 'BRIEF_RECONCILIATION_UNRESOLVED');
    assert.equal(txCalls, 0, 'Must NOT call authorize_task_recovery_tx when brief drifted or is unresolved');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('10c. Legacy brief without raw_features detects ID drift & unsupported mandatory checks block billing pre-grant', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-rec-readiness-'));
  try {
    fs.writeFileSync(path.join(ws, 'server.js'), 'import http from "node:http"; http.createServer((req, res) => { res.end("{}"); }).listen(0);\n', 'utf8');

    // A. Legacy saved brief with NO top-level raw_features (only brief_spec.rawFeatures)
    const legacyBrief = {
      version: 2,
      name: 'Demo',
      description: '',
      rawFeatures: 'MODULE 7 — Backend and Database\n- Implement GET /api/health returning JSON.',
      instructions: '',
      targetDurationMinutes: 120,
      revision: 1,
      hash: 'f45213361114ff52d9887f2688f3477bac12d0cd1db59930a568b9b28792e4ff',
      sourceComplete: true,
      requirements: [
        { id: 'REQ-fcd1b5d3', title: 'MODULE 7 — Backend and Database', sourceText: 'MODULE 7 — Backend and Database', section: 'Features', mandatory: true, optional: false, isConstraint: false, category: 'backend', verificationMethod: 'http_api_and_db_restart' },
        { id: 'REQ-2a1aef28', title: 'Implement GET /api/health returning JSON.', sourceText: 'Implement GET /api/health returning JSON.', section: 'Features', mandatory: true, optional: false, isConstraint: false, category: 'backend', verificationMethod: 'http_api_and_db_restart' }
      ],
      mandatoryIds: ['REQ-fcd1b5d3', 'REQ-2a1aef28'],
      optionalIds: [],
      constraints: []
    };
    const boundaryBrief = parseProjectBrief({
      name: 'Demo',
      description: '',
      rawFeatures: 'Implement GET /api/health returning JSON.\n- Do not deploy publicly.',
      revision: 1,
      targetDurationMinutes: 120
    });
    const controlBrief = parseProjectBrief({
      name: 'Demo',
      description: '',
      rawFeatures: 'Implement GET /api/health returning JSON.',
      revision: 1,
      targetDurationMinutes: 120
    });

    const runScenario = async (brief, taskOverride = {}) => {
      let txCalls = 0;
      const project = {
        id: 'p', owner_id: 'u', name: 'Demo', status: 'PAUSED',
        approved_workspace_ref: ws, brief_spec: brief, brief_revision: 1,
        requirements: brief.requirements.map((r) => r.sourceText)
      };
      const task = {
        id: 't', project_id: 'p', owner_id: 'u', status: 'BLOCKED', title: 'Demo',
        instructions: brief.rawFeatures, version: 5, attempt_number: 2,
        brief_revision: 1, target_files: ['server.js'], requirement_ids: brief.mandatoryIds,
        ...taskOverride
      };
      const m = new RecoveryManager({
        supabaseUrl: 'https://fixture.invalid',
        publishableKey: 'test',
        fetchFn: async (url, init) => {
          const k = new URL(url).pathname.split('/').pop();
          if (k === 'authorize_task_recovery_tx') {
            txCalls++;
            const b = JSON.parse(init.body);
            return Response.json({ grant: { id: 'g', status: 'AUTHORIZED', authorized_attempt: 3, scope_digest: b.p_scope_digest }, task });
          }
          const rows = {
            projects: [project],
            tasks: [task],
            reports: [],
            reviews: [{ id: 'r', report_id: 'rep', review_decision: 'CHANGES_REQUIRED' }],
            task_recovery_grants: [],
            token_wallets: [{ balance: 5000 }]
          };
          return Response.json(rows[k]);
        },
        stateManager: { readUserWorkspaces: () => ({ p: { workspacePath: ws } }) },
        workspaceManager: { verifyAuthorizedRecoveryWorkspace: () => ({ ok: true, canonicalPath: ws }) },
        eventManager: {},
        connectionManager: {
          getPreferences: () => ({ antigravity: { manuallyDisconnected: false }, chatgpt: { manuallyDisconnected: false } }),
          verifyProviderRespectingPreference: async (provider) => ({
            provider, installed: true, mcpInstalled: true, mcpReachable: true,
            authStatus: 'verified', authVerified: true, executionReady: true,
            connected: true, ok: true, status: 'Connected'
          })
        }
      });
      const pre = await m.preflightTaskRecovery('u', 'Bearer test', { projectId: 'p', taskId: 't' });
      const auth = await m.authorizeTaskRecovery('u', 'Bearer test', {
        projectId: 'p', taskId: 't', briefRevision: 1, expectedVersion: 5,
        lastReviewedAttempt: 2, scopeDigest: pre.body.scopeDigest,
        userConfirmedBillableAttempt: true, proposedTargetFiles: ['server.js']
      });
      return { pre, auth, txCalls };
    };

    // Legacy scenario produces remap preview REQ-2a1aef28 -> REQ-fcd8a34b and heading reclassification
    const legacy = await runScenario(legacyBrief);
    assert.equal(legacy.pre.status, 200);
    assert.ok(legacy.pre.body.briefReconciliation?.mappings?.some((r) => r.legacyId === 'REQ-2a1aef28' && r.currentId === 'REQ-fcd8a34b'));
    assert.ok(legacy.pre.body.briefReconciliation?.reclassifiedHeadingLegacyIds?.includes('REQ-fcd1b5d3'));

    // Boundary scenario blocks grant issuance with 0 RPC calls and never recommends paid attempt 3
    const boundary = await runScenario(boundaryBrief);
    assert.equal(boundary.pre.status, 200);
    assert.equal(boundary.pre.body.blockedByUnsupportedChecks, true);
    assert.equal(boundary.pre.body.requiresExplicitGrant, false);
    assert.doesNotMatch(boundary.pre.body.recommendedAction, /Confirm one potentially billable attempt/i);
    assert.equal(boundary.auth.status, 409);
    assert.equal(boundary.auth.body.code, 'UNSUPPORTED_MANDATORY_CHECK');
    assert.equal(boundary.txCalls, 0);

    // Control scenario passes brief/workspace/wallet/auth checks but honestly blocks on SECURE_PROVIDER_EXECUTION_UNAVAILABLE (0 RPC calls)
    const control = await runScenario(controlBrief);
    assert.equal(control.pre.status, 200);
    assert.equal(control.pre.body.blockedByUnsupportedChecks, false);
    assert.equal(control.pre.body.canAuthorizeRecovery, false);
    assert.equal(control.auth.status, 409);
    const controlCodes = (control.auth.body.blockingReasons || []).map((r) => r.code);
    assert.ok(controlCodes.includes('SECURE_PROVIDER_EXECUTION_UNAVAILABLE'), `Expected SECURE_PROVIDER_EXECUTION_UNAVAILABLE in ${JSON.stringify(controlCodes)}`);
    const expectedPrimary = process.platform === 'win32' ? 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE' : 'SANDBOX_UNAVAILABLE';
    assert.equal(control.auth.body.code, expectedPrimary);
    assert.equal(control.txCalls, 0);

    // Drift after consent: supported preflight -> unsupported requirement added before authorize
    let currentProj = {
      id: 'p', owner_id: 'u', name: 'Demo', status: 'PAUSED',
      approved_workspace_ref: ws, brief_spec: controlBrief, brief_revision: 1,
      requirements: controlBrief.requirements.map((r) => r.sourceText)
    };
    let currentTask = {
      id: 't', project_id: 'p', owner_id: 'u', status: 'BLOCKED', title: 'Demo',
      instructions: controlBrief.rawFeatures, version: 5, attempt_number: 2,
      brief_revision: 1, target_files: ['server.js'], requirement_ids: controlBrief.mandatoryIds
    };
    let driftTx = 0;
    const dm = new RecoveryManager({
      supabaseUrl: 'https://fixture.invalid',
      publishableKey: 'test',
      fetchFn: async (url, init) => {
        const k = new URL(url).pathname.split('/').pop();
        if (k === 'authorize_task_recovery_tx') { driftTx++; return Response.json({ grant: { id: 'g' }, task: currentTask }); }
        const rows = { projects: [currentProj], tasks: [currentTask], reports: [], reviews: [{ id: 'r', report_id: 'rep', review_decision: 'CHANGES_REQUIRED' }], task_recovery_grants: [] };
        return Response.json(rows[k]);
      },
      stateManager: { readUserWorkspaces: () => ({ p: { workspacePath: ws } }) },
      workspaceManager: { verifyAuthorizedRecoveryWorkspace: () => ({ ok: true, canonicalPath: ws }) },
      eventManager: {}
    });
    const dPre = await dm.preflightTaskRecovery('u', 'Bearer test', { projectId: 'p', taskId: 't' });
    assert.equal(dPre.body.blockedByUnsupportedChecks, false);
    // Simulate drift before authorize
    currentProj = { ...currentProj, brief_spec: boundaryBrief, requirements: boundaryBrief.requirements.map((r) => r.sourceText) };
    currentTask = { ...currentTask, requirement_ids: boundaryBrief.mandatoryIds };
    const dAuth = await dm.authorizeTaskRecovery('u', 'Bearer test', {
      projectId: 'p', taskId: 't', briefRevision: 1, expectedVersion: 5,
      lastReviewedAttempt: 2, scopeDigest: dPre.body.scopeDigest,
      userConfirmedBillableAttempt: true, proposedTargetFiles: ['server.js']
    });
    assert.equal(dAuth.status, 409);
    assert.equal(dAuth.body.code, 'UNSUPPORTED_MANDATORY_CHECK');
    assert.equal(driftTx, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('10d. Structural headings are never counted as verified in runtime verification or final completion', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-heading-sync-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-heading-sync-store-'));
  try {
    fs.writeFileSync(path.join(ws, 'app.test.js'), 'import test from "node:test"; test("module backend development instructions", () => {});\n', 'utf8');
    const legacyBrief = {
      version: 2,
      name: 'Heading Sync',
      goalSummary: 'Heading Sync',
      description: 'Legacy brief with heading requirements',
      rawFeatures: 'MODULE 7 — Backend and Database\n- Implement GET /api/health returning JSON.',
      projectTypes: [],
      languages: '',
      instructions: '',
      targetDurationMinutes: 60,
      revision: 1,
      hash: 'f45213361114ff52d9887f2688f3477bac12d0cd1db59930a568b9b28792e4ff',
      sourceComplete: true,
      requirements: [
        { id: 'REQ-fcd1b5d3', title: 'MODULE 7 — Backend and Database', sourceText: 'MODULE 7 — Backend and Database', section: 'Features', mandatory: true, optional: false, isConstraint: false, category: 'backend', verificationMethod: 'http_api_and_db_restart' },
        { id: 'REQ-21bb7375', title: 'DEVELOPMENT INSTRUCTIONS', sourceText: 'DEVELOPMENT INSTRUCTIONS', section: 'Features', mandatory: true, optional: false, isConstraint: false, category: 'general', verificationMethod: 'unit_test' }
      ],
      mandatoryIds: ['REQ-fcd1b5d3', 'REQ-21bb7375'],
      optionalIds: [],
      constraints: []
    };

    const adapters = createRealEngineAdapters({
      storeDir,
      workspaceGuard: { allowedRoots: [ws] },
      executeWorkspaceStep: async () => ({
        summary: 'Ran tests.',
        passedTests: 1,
        failedTests: 0,
        testResults: '1 passed',
        modifiedFiles: ['app.test.js'],
        commandsExecuted: []
      })
    });

    const res = await adapters.runWorker({
      userId: 'u-hs',
      projectId: 'p-hs',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: legacyBrief,
      task: {
        id: 't-hs',
        task_key: 'T-HS',
        title: 'Legacy heading check',
        brief_hash: legacyBrief.hash,
        brief_revision: 1,
        target_files: ['app.test.js'],
        requirement_ids: ['REQ-fcd1b5d3', 'REQ-21bb7375'],
        verification_method: 'unit_test'
      },
      attemptNumber: 1
    });

    for (const check of res.evidence.requirementChecks) {
      assert.equal(check.passed, false, `Structural heading ${check.requirementId} must NEVER pass runtime verification`);
      assert.equal(check.verifierIdentity, 'devbridge-brief-reconciler/0.2.2');
      assert.match(check.diagnostics ?? '', /Structural heading was reclassified/i);
    }

    const evalRes = evaluateProjectVerification({
      brief: legacyBrief,
      workspaceDir: ws,
      tasks: [{ id: 't-hs', status: 'COMPLETED', requirement_ids: ['REQ-fcd1b5d3', 'REQ-21bb7375'] }],
      reports: [],
      reviews: [],
      deliveryReportId: 'rep-del'
    });
    assert.equal(evalRes.canMarkCompleted, false);
    assert.equal(evalRes.verifiedMandatory, 0);
    assert.ok(evalRes.requirements.every((r) => r.status === 'UNVERIFIED'));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('10. Brief compatibility reconciliation maps legacy v1 requirement IDs read-only without dropping mandatory items', () => {
  const newBrief = parseProjectBrief({
    projectId: 'cc-compat',
    name: 'CampusCart',
    description: 'Smart College Store',
    rawFeatures: 'MODULE 7 — Backend and Database\n- Implement GET /api/health returning JSON.',
    featuresList: [],
    instructions: '',
    targetDurationMinutes: 60,
    revision: 1
  });

  const legacyReqs = [
    { id: 'REQ-heading-old', section: 'features', sourceText: 'MODULE 7 — Backend and Database', mandatory: true },
    { id: 'REQ-2a1aef28', section: 'features', sourceText: 'Implement GET /api/health returning JSON.', mandatory: true }
  ];

  const preview = reconcileBriefVersions(legacyReqs, newBrief);
  assert.equal(preview.readOnly, true);
  assert.equal(preview.requiresApproval, true);
  assert.equal(preview.safeToApply, true);
  assert.deepEqual(preview.reclassifiedHeadingLegacyIds, ['REQ-heading-old']);
  assert.deepEqual(preview.missingMandatoryLegacyIds, []);

  const mapped = preview.mappings.find((m) => m.legacyId === 'REQ-2a1aef28');
  assert.ok(mapped);
  assert.equal(mapped.status, 'remapped-by-text');
  assert.equal(mapped.currentId, newBrief.requirements[0].id);

  // Confirm genuinely removed mandatory requirement sets safeToApply=false
  const missingPreview = reconcileBriefVersions(
    [...legacyReqs, { id: 'REQ-dropped', section: 'features', sourceText: 'Removed mandatory feature.', mandatory: true }],
    newBrief
  );
  assert.equal(missingPreview.safeToApply, false);
  assert.deepEqual(missingPreview.missingMandatoryLegacyIds, ['REQ-dropped']);

  // Confirm duplicate/ambiguous matches are rejected with safeToApply=false
  const dupBrief = {
    ...newBrief,
    requirements: [
      { ...newBrief.requirements[0], id: 'REQ-dup-1' },
      { ...newBrief.requirements[0], id: 'REQ-dup-2' }
    ]
  };
  const ambPreview = reconcileBriefVersions(
    [{ id: 'REQ-2a1aef28', section: 'features', sourceText: 'Implement GET /api/health returning JSON.', mandatory: true }],
    dupBrief
  );
  assert.equal(ambPreview.safeToApply, false);
  assert.deepEqual(ambPreview.ambiguousLegacyIds, ['REQ-2a1aef28']);
  assert.equal(ambPreview.mappings[0].status, 'ambiguous-match');
  assert.deepEqual(ambPreview.mappings[0].candidateCurrentIds, ['REQ-dup-1', 'REQ-dup-2']);
});

test('11. CHANGES_REQUIRED with 7 passing tests blocks verification-only recovery inside runWorker', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-recovery-'));
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-rec-store-'));
  try {
    fs.writeFileSync(path.join(ws, 'ok.test.js'), 'import test from "node:test"; test("ok", () => {});\n', 'utf8');
    let workerCalled = false;
    const adapters = createRealEngineAdapters({
      storeDir,
      workspaceGuard: { allowedRoots: [ws] },
      enableVerificationOnlyRecovery: true,
      executeWorkspaceStep: async () => {
        workerCalled = true;
        return {
          summary: 'Applied requested backend corrections.',
          passedTests: 7,
          failedTests: 0,
          testResults: '7 passed',
          modifiedFiles: ['server/src/app.js'],
          commandsExecuted: []
        };
      }
    });

    await adapters.runWorker({
      userId: 'user-cc-rec',
      projectId: 'cc-rec',
      workspacePath: ws,
      workspaceApproved: true,
      task: {
        id: 'task-rec-2',
        task_key: 'T-FOUND-2',
        title: 'Backend foundation',
        latest_review_decision: 'CHANGES_REQUIRED',
        requested_corrections: ['Expose GET /api/health returning JSON', 'Add real SQLite persistence test']
      },
      attemptNumber: 2
    });

    assert.equal(workerCalled, true, 'CHANGES_REQUIRED with requested corrections must run corrective worker, NOT verification-only recovery');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(storeDir, { recursive: true, force: true });
  }
});

test('16. Activity & Reports UI separates 7 passing automated tests from failed/unverified requirement checks', () => {
  const report = {
    id: 'rep-cc-2',
    title: 'Foundation Report',
    attemptNumber: 2,
    summary: 'Verification summary',
    passedTests: 7,
    failedTests: 0,
    modifiedFiles: [],
    commandsExecuted: ['node --test tests/foundation.test.js'],
    knownIssues: [],
    nextSteps: [],
    evidence: {
      testCases: Array.from({ length: 7 }, (_, i) => ({ test: `t${i}` })),
      requirementChecks: [
        { requirementId: 'REQ-1', passed: true, verifierIdentity: 'devbridge-runtime-verifier/0.2.2', diagnostics: 'ok' },
        { requirementId: 'REQ-2', passed: false, verifierIdentity: 'devbridge-http-verifier/0.2.2', diagnostics: 'isolated HTTP + restart persistence proof required' },
        { requirementId: 'REQ-3', passed: false, executionMode: 'policy-audit', verifierIdentity: 'devbridge-constraint-auditor/0.2.2', diagnostics: 'UNVERIFIED: Negative environment constraint requires policy audit evidence.' }
      ]
    }
  };

  const renderedTexts = [];
  const collectText = (node) => {
    if (!node) return;
    if (typeof node === 'string') { renderedTexts.push(node); return; }
    if (node.text) renderedTexts.push(String(node.text));
    if (Array.isArray(node.children)) node.children.forEach(collectText);
  };

  const sandbox = {
    window: null,
    DevBridge: {
      Pages: {},
      State: { get: () => ({ auth: { status: 'signed_in' }, syncStatus: 'ok', reports: [report], activities: [] }) },
      Router: { rerender: () => {} },
      UI: {
        el: (tag, props = {}, children = []) => ({ tag, ...props, children: Array.isArray(children) ? children : [children] }),
        banner: (_tone, title, body) => ({ tag: 'banner', text: `${title} | ${body}`, children: [] }),
        staleBanner: () => null,
        statusBadge: (t) => ({ tag: 'badge', text: String(t), children: [] }),
        formatDate: (d) => String(d || 'now'),
        emptyState: () => ({ tag: 'empty', children: [] }),
        downloadTextFile: () => {},
        toast: () => {}
      }
    }
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(REPO_ROOT, 'extension', 'pages', 'activity-reports.js'), 'utf8'),
    sandbox
  );

  const tree = sandbox.DevBridge.Pages.ActivityReports(() => {});
  collectText(tree);
  const full = renderedTexts.join('\n');
  assert.ok(full.includes('Automated Tests: 7 passed · 0 failed'));
  assert.ok(full.includes('Requirement Checks: 1 passed · 1 failed · 1 unverified'));
  assert.ok(full.includes('[REQ-2]'));
  assert.ok(full.includes('[REQ-3]'));
  assert.ok(full.includes('UNVERIFIED: Negative environment constraint'));
});
