import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const { parseProjectBrief } = await import('../dist/src/verification/brief-parser.js');
const {
  captureProtectedPathSnapshot,
  verifyProtectedPathSnapshot
} = await import('../dist/src/runtime/execution-policy.js');
const { RecoveryManager } = await import('../dist/src/core/recovery-manager.js');
const {
  discoverBackendEntrypoint,
  verifyBackendFoundation
} = await import('../dist/src/verification/backend-verifier.js');

test('1. Requirement classification separates functional, technical, acceptance, environmental, security, optional, and excludes headings', () => {
  const brief = parseProjectBrief({
    projectId: 'tax-test',
    name: 'Taxonomy Demo',
    description: 'Full taxonomy test',
    rawFeatures: [
      'MODULE 1 — Core',
      '- Users can browse items and filter by category.',
      '- Create SQLite database migrations for items.',
      '- Acceptance criteria: verify that health endpoint returns HTTP 200 JSON.',
      '- Never collect real payment credentials.',
      '- Do not modify DevBridge AI itself.',
      '- Optional: export report as CSV.'
    ].join('\n'),
    featuresList: [],
    instructions: '',
    targetDurationMinutes: 60,
    revision: 1
  });

  const byText = (sub) => brief.requirements.find((r) => r.sourceText.includes(sub));
  assert.ok(!brief.requirements.some((r) => r.sourceText === 'MODULE 1 — Core'), 'Heading excluded');
  assert.equal(byText('browse items')?.requirementKind, 'functional');
  assert.equal(byText('SQLite database migrations')?.requirementKind, 'technical');
  assert.equal(byText('returns HTTP 200 JSON')?.requirementKind, 'acceptance');
  assert.equal(byText('payment credentials')?.requirementKind, 'security');
  assert.equal(byText('DevBridge AI')?.requirementKind, 'environmental');
  assert.equal(byText('Optional:')?.requirementKind, 'optional');
});

test('2. Independent protected-path SHA-256 integrity monitor detects outside-workspace tampering and reports honest OS limit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-policy-mon-'));
  const ws = path.join(tmp, 'workspace');
  const protectedDir = path.join(tmp, 'devbridge-protected');
  try {
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(protectedDir, { recursive: true });
    fs.writeFileSync(path.join(ws, 'app.js'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(protectedDir, 'secret.conf'), 'original=true\n', 'utf8');

    const baseline = captureProtectedPathSnapshot({
      authorizedWorkspaceRoot: ws,
      protectedRoots: [protectedDir]
    });
    assert.equal(baseline.totalFilesHashed, 1);

    // Clean run
    const cleanAudit = verifyProtectedPathSnapshot(baseline);
    assert.equal(cleanAudit.enforcementLevel, 'post-exec-integrity-audit');
    assert.equal(cleanAudit.enforced, true);
    assert.equal(cleanAudit.violated, false);
    assert.match(cleanAudit.limitation, /tamper detection/i);

    // Simulate unauthorized modification outside authorized workspace
    fs.writeFileSync(path.join(protectedDir, 'secret.conf'), 'tampered=true\n', 'utf8');
    const badAudit = verifyProtectedPathSnapshot(baseline);
    assert.equal(badAudit.violated, true);
    assert.equal(badAudit.enforced, false);
    assert.equal(badAudit.violatedPaths.length, 1);
    assert.match(badAudit.violatedPaths[0], /secret\.conf$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. Brief reconciliation workflow: preview (read-only/free) -> approve (atomic snapshot & rebind) -> rollback', async () => {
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

  let project = {
    id: 'p-rec', owner_id: 'u-rec', name: 'Demo', description: '',
    brief_spec: structuredClone(legacyBrief), brief_revision: 1,
    requirements: legacyBrief.requirements.map((r) => r.sourceText)
  };
  let task = {
    id: 't-rec', project_id: 'p-rec', owner_id: 'u-rec', title: 'Foundation',
    brief_revision: 1, requirement_ids: ['REQ-fcd1b5d3', 'REQ-2a1aef28']
  };
  let writeCount = 0;

  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const tbl = u.pathname.split('/').pop();
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'PATCH') {
      writeCount++;
      const body = JSON.parse(String(init.body));
      if (tbl === 'projects') project = { ...project, ...body };
      if (tbl === 'tasks') task = { ...task, ...body };
      return Response.json({});
    }
    if (tbl === 'projects') return Response.json([project]);
    if (tbl === 'tasks') return Response.json([task]);
    return Response.json([]);
  };

  const m = new RecoveryManager({
    supabaseUrl: 'https://fixture.invalid',
    publishableKey: 'test',
    fetchFn,
    stateManager: { readUserWorkspaces: () => ({}) },
    workspaceManager: {},
    eventManager: {}
  });

  // Preview is strictly read-only and free
  const pre = await m.previewBriefReconciliation('u-rec', 'Bearer t', { projectId: 'p-rec' });
  assert.equal(pre.status, 200);
  assert.equal(pre.body.noCharge, true);
  assert.equal(pre.body.readOnly, true);
  assert.equal(pre.body.eligibleToApprove, true);
  assert.equal(writeCount, 0);
  assert.deepEqual(pre.body.affectedTasks[0].proposedRequirementIds, ['REQ-fcd8a34b']);

  // Reject apply without explicit approval
  const unapproved = await m.applyBriefReconciliation('u-rec', 'Bearer t', { projectId: 'p-rec', approvedByUser: false });
  assert.equal(unapproved.status, 400);
  assert.equal(writeCount, 0);

  // Approve changes: bumps revision, rebinds task, drops heading, saves rollback snapshot
  const applied = await m.applyBriefReconciliation('u-rec', 'Bearer t', { projectId: 'p-rec', approvedByUser: true });
  assert.equal(applied.status, 200);
  assert.equal(applied.body.noCharge, true);
  assert.equal(project.brief_revision, 2);
  assert.deepEqual(task.requirement_ids, ['REQ-fcd8a34b']);
  assert.equal(applied.body.historicalEvidencePreserved, true);
  assert.equal(applied.body.staleEvidenceInvalidatedByRevision, true);

  // Rollback restores original revision, brief_spec, and requirement_ids
  const rolled = await m.rollbackBriefReconciliation('u-rec', 'Bearer t', {
    projectId: 'p-rec',
    snapshot: applied.body.snapshot
  });
  assert.equal(rolled.status, 200);
  assert.equal(rolled.body.rolledBack, true);
  assert.equal(project.brief_revision, 1);
  assert.deepEqual(task.requirement_ids, ['REQ-fcd1b5d3', 'REQ-2a1aef28']);
});

test('4. Isolated copy CampusCart recovery demonstration (read-only on original workspace)', async (t) => {
  const srcWs = 'C:\\Users\\balam\\Downloads\\campuscart';
  if (!fs.existsSync(srcWs)) {
    t.skip('CampusCart workspace not present locally.');
    return;
  }
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-cc-isolated-demo-'));
  const copyWs = path.join(isolatedRoot, 'campuscart-copy');
  const protectedSentinel = path.join(isolatedRoot, 'protected-sentinel');
  try {
    fs.mkdirSync(protectedSentinel, { recursive: true });
    fs.writeFileSync(path.join(protectedSentinel, 'keep.txt'), 'untouched', 'utf8');

    // Copy CampusCart without modifying original (skip large node_modules via junction or copy)
    fs.cpSync(srcWs, copyWs, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}node_modules`)
    });
    const srcNm = path.join(srcWs, 'node_modules');
    if (fs.existsSync(srcNm)) {
      fs.symlinkSync(srcNm, path.join(copyWs, 'node_modules'), 'junction');
    }

    const baseline = captureProtectedPathSnapshot({
      authorizedWorkspaceRoot: copyWs,
      protectedRoots: [protectedSentinel]
    });

    const entry = discoverBackendEntrypoint(copyWs);
    assert.ok(entry, 'Must discover runnable backend entrypoint in CampusCart copy');

    const isolatedDb = path.join(copyWs, 'server', 'db', 'campuscart.sqlite');
    const db = new DatabaseSync(isolatedDb, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check;').get();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;").all().map((r) => r.name);
    db.close();
    assert.equal(String(Object.values(integrity)[0]).toLowerCase(), 'ok');
    assert.ok(tables.includes('users') && tables.includes('sessions') && tables.includes('orders'));

    const res = await verifyBackendFoundation({
      workspaceDir: copyWs,
      entrypoint: entry,
      healthPath: '/api/health',
      tempDbPath: isolatedDb
    });
    assert.ok(res.checks.some((c) => c.checkId === 'server_startup' && c.passed), JSON.stringify(res.checks));
    assert.ok(res.checks.some((c) => c.checkId === 'api_health_json' && c.passed), JSON.stringify(res.checks));
    assert.ok(res.checks.some((c) => c.checkId === 'sqlite_db_persisted_restart' && c.passed), JSON.stringify(res.checks));

    const policyAudit = verifyProtectedPathSnapshot(baseline);
    assert.equal(policyAudit.enforced, true);
    assert.equal(policyAudit.violated, false);
  } finally {
    try {
      const link = path.join(copyWs, 'node_modules');
      if (fs.existsSync(link)) fs.unlinkSync(link);
    } catch {
      // ignore
    }
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
  }
});

