import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const { parseProjectBrief } = await import('../dist/src/verification/brief-parser.js');
const {
  discoverBackendEntrypoint,
  verifyBackendFoundation
} = await import('../dist/src/verification/backend-verifier.js');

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

  // Genuine requirements & constraints preserved with section metadata
  const healthReq = tsParsed.requirements.find((r) => r.sourceText.includes('/api/health'));
  assert.ok(healthReq);
  assert.equal(healthReq.section, 'MODULE 7 — Backend and Database');
  assert.ok(tsParsed.requirements.some((r) => r.sourceText.includes('₹49')));
  assert.ok(tsParsed.constraints.some((c) => /Do not collect real payment credentials/i.test(c)));
  assert.ok(tsParsed.constraints.some((c) => /Do not modify DevBridge AI itself/i.test(c)));
});

test('4-6. General backend discovery & isolated HTTP + restart persistence on server/src/app.js layout', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-foundation-'));
  const tempDb = path.join(ws, 'temp-verify.sqlite');
  try {
    fs.mkdirSync(path.join(ws, 'server', 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'server', 'src', 'app.js'),
      [
        'import fs from "node:fs";',
        'import http from "node:http";',
        'export function createApp() {',
        '  const dbPath = process.env.DB_PATH;',
        '  if (dbPath && !fs.existsSync(dbPath)) { fs.writeFileSync(dbPath, "SQLite-init-ok"); }',
        '  return http.createServer((req, res) => {',
        '    if (req.url === "/api/health") {',
        '      res.writeHead(200, { "Content-Type": "application/json" });',
        '      res.end(JSON.stringify({ ok: true, db: Boolean(dbPath && fs.existsSync(dbPath)) }));',
        '      return;',
        '    }',
        '    res.writeHead(404, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ error: "Not found" }));',
        '  });',
        '}'
      ].join('\n'),
      'utf8'
    );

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
    assert.ok(result.checks.some((c) => c.checkId === 'process_restart_health' && c.passed));
    assert.ok(result.checks.some((c) => c.checkId === 'sqlite_db_persisted_restart' && c.passed));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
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

