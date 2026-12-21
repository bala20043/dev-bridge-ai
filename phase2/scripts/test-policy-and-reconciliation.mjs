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

test('3. Transactional brief reconciliation: UI Approve click -> BackendService -> RecoveryManager -> PGlite RPC + idempotency + rollback', async () => {
  const { pathToFileURL } = await import('node:url');
  const candidates = [
    process.env.DEVBRIDGE_PGLITE_MODULE,
    path.join(os.tmpdir(), 'devbridge-pg-disposable', 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')
  ].filter(Boolean);
  let PGlite;
  for (const modPath of candidates) {
    if (fs.existsSync(modPath)) {
      PGlite = (await import(pathToFileURL(modPath).href)).PGlite;
      break;
    }
  }
  if (!PGlite) {
    PGlite = (await import('@electric-sql/pglite')).PGlite;
  }
  const vm = await import('node:vm');
  const pg = new PGlite();
  try {
    // Load minimal compatible schema + all relevant migrations into disposable PGlite
    const { fileURLToPath } = await import('node:url');
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const migrationSql = fs.readFileSync(
      path.join(repoRoot, 'supabase', 'migrations', '20261221100000_phase5_atomic_brief_reconciliation.sql'),
      'utf8'
    );
    const rollbackSql = fs.readFileSync(
      path.join(repoRoot, 'supabase', 'rollback', '20261221100000_phase5_atomic_brief_reconciliation.down.sql'),
      'utf8'
    );

    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      END $$;
      CREATE TABLE public.projects (
        id uuid PRIMARY KEY,
        owner_id uuid NOT NULL,
        name text NOT NULL,
        description text NOT NULL DEFAULT '',
        brief_spec jsonb NOT NULL DEFAULT '{}'::jsonb,
        brief_hash text,
        brief_revision integer NOT NULL DEFAULT 1,
        project_types jsonb NOT NULL DEFAULT '[]'::jsonb,
        preferred_languages text NOT NULL DEFAULT '',
        additional_instructions text NOT NULL DEFAULT '',
        target_duration_minutes integer NOT NULL DEFAULT 120,
        requirements jsonb NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE TABLE public.tasks (
        id uuid PRIMARY KEY,
        project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
        owner_id uuid NOT NULL,
        title text NOT NULL,
        brief_revision integer NOT NULL DEFAULT 1,
        requirement_ids jsonb NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE TABLE public.task_recovery_grants (
        id uuid PRIMARY KEY,
        project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
        task_id uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
        brief_revision integer NOT NULL,
        status text NOT NULL DEFAULT 'AUTHORIZED'
      );
      GRANT USAGE ON SCHEMA public TO authenticated;
      GRANT USAGE ON SCHEMA auth TO authenticated;
      GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
      GRANT SELECT ON public.projects, public.tasks, public.task_recovery_grants TO authenticated;
    `);
    await pg.exec(migrationSql);

    const userId = '11111111-1111-4111-8111-111111111111';
    const projId = '22222222-2222-4222-8222-222222222222';
    const taskId = '33333333-3333-4333-8333-333333333333';
    const grantId = '44444444-4444-4444-8444-444444444444';

    const legacyBrief = {
      version: 2,
      name: 'Demo',
      description: '',
      rawFeatures: 'MODULE 7 — Backend and Database\n- Implement GET /api/health returning JSON.',
      projectTypes: [],
      languages: '',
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

    await pg.query(
      `INSERT INTO public.projects (id, owner_id, name, description, brief_spec, brief_hash, brief_revision, project_types, preferred_languages, target_duration_minutes, requirements)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,1,$7::jsonb,$8,$9,$10::jsonb)`,
      [projId, userId, 'Demo', '', JSON.stringify(legacyBrief), legacyBrief.hash, JSON.stringify([]), '', 120, JSON.stringify(legacyBrief.requirements.map((r) => r.sourceText))]
    );
    await pg.query(
      `INSERT INTO public.tasks (id, project_id, owner_id, title, brief_revision, requirement_ids) VALUES ($1,$2,$3,$4,1,$5::jsonb)`,
      [taskId, projId, userId, 'Foundation', JSON.stringify(['REQ-fcd1b5d3', 'REQ-2a1aef28'])]
    );
    await pg.query(
      `INSERT INTO public.task_recovery_grants (id, project_id, task_id, brief_revision, status) VALUES ($1,$2,$3,1,'AUTHORIZED')`,
      [grantId, projId, taskId]
    );

    // Bridge fetchFn directly into authenticated PGlite transactions
    const fetchFn = async (url, init = {}) => {
      const k = new URL(url).pathname.split('/').pop();
      await pg.exec(`SET request.jwt.claim.sub = '${userId}'; SET ROLE authenticated;`);
      try {
        if (k === 'projects') {
          const r = await pg.query('SELECT * FROM public.projects WHERE id = $1', [projId]);
          return Response.json(r.rows);
        }
        if (k === 'tasks') {
          const r = await pg.query('SELECT * FROM public.tasks WHERE project_id = $1', [projId]);
          return Response.json(r.rows);
        }
        if (k === 'brief_reconciliation_snapshots') {
          const idParam = new URL(url).searchParams.get('id')?.replace(/^eq\./, '');
          const r = idParam
            ? await pg.query('SELECT * FROM public.brief_reconciliation_snapshots WHERE id = $1 AND project_id = $2', [idParam, projId])
            : await pg.query('SELECT * FROM public.brief_reconciliation_snapshots WHERE project_id = $1', [projId]);
          return Response.json(r.rows);
        }
        if (k === 'apply_brief_reconciliation_tx') {
          const b = JSON.parse(String(init.body));
          try {
            const r = await pg.query(
              'SELECT public.apply_brief_reconciliation_tx($1::uuid, $2::int, $3::text, $4::jsonb, $5::text, $6::jsonb) AS res',
              [b.p_project_id, b.p_expected_brief_revision, b.p_idempotency_key, JSON.stringify(b.p_new_brief_spec), b.p_new_brief_hash, JSON.stringify(b.p_task_updates)]
            );
            return Response.json(r.rows[0].res);
          } catch (err) {
            return Response.json({ message: String(err.message || err) }, { status: 409 });
          }
        }
        if (k === 'rollback_brief_reconciliation_tx') {
          const b = JSON.parse(String(init.body));
          try {
            const r = await pg.query(
              'SELECT public.rollback_brief_reconciliation_tx($1::uuid, $2::uuid) AS res',
              [b.p_project_id, b.p_snapshot_id]
            );
            return Response.json(r.rows[0].res);
          } catch (err) {
            return Response.json({ message: String(err.message || err) }, { status: 409 });
          }
        }
        return Response.json([]);
      } finally {
        await pg.exec('RESET ROLE;');
      }
    };

    const m = new RecoveryManager({
      supabaseUrl: 'https://fixture.invalid',
      publishableKey: 'test',
      fetchFn,
      stateManager: { readUserWorkspaces: () => ({}) },
      workspaceManager: {},
      eventManager: {}
    });

    // 1. Read-only preview
    const pre = await m.previewBriefReconciliation(userId, 'Bearer t', { projectId: projId });
    assert.equal(pre.status, 200);
    assert.equal(pre.body.eligibleToApprove, true);
    assert.deepEqual(pre.body.affectedTasks[0].proposedRequirementIds, ['REQ-fcd8a34b']);

    // 2. Real extension UI "Approve Changes" button calls BackendService -> RecoveryManager -> PGlite RPC
    const calls = [];
    const buttons = [];
    const toasts = [];
    let lastApplyBody = null;
    const win = {
      DevBridge: {
        State: { get: () => ({ auth: { status: 'signed_in', accessToken: 'tok' } }) },
        BackendService: {
          briefReconcilePreview: async (tok, params) => {
            calls.push('briefReconcilePreview');
            return await m.previewBriefReconciliation(userId, `Bearer ${tok}`, params);
          },
          briefReconcileApply: async (tok, params) => {
            calls.push('briefReconcileApply');
            const out = await m.applyBriefReconciliation(userId, `Bearer ${tok}`, params);
            lastApplyBody = out.body;
            return out;
          }
        }
      }
    };
    vm.runInNewContext(
      fs.readFileSync(path.join(repoRoot, 'extension', 'js', 'services', 'task-service.js'), 'utf8'),
      { window: win, console }
    );
    const svc = win.DevBridge.TaskService;
    svc.preflightTaskRecovery = async () => ({
      ok: true,
      taskId,
      projectId: projId,
      briefRevision: 1,
      nextAuthorizedAttempt: 3,
      scopeDigest: 'x'.repeat(64),
      briefReconciliation: pre.body.reconciliation
    });
    const el = (tag, props, children) => {
      if (tag === 'button') buttons.push([children, props]);
      return { ...props, children };
    };
    await svc.openRecoveryModal(taskId, { openModal() {}, closeModal() {}, toast: (msg) => toasts.push(msg), el });
    const approveBtn = buttons.find(([label]) => label === 'Approve Changes')[1];
    assert.equal(approveBtn.disabled, false);
    await approveBtn.onClick();

    assert.ok(calls.includes('briefReconcileApply'), 'UI Approve Changes MUST call BackendService.briefReconcileApply');
    assert.equal(lastApplyBody.ok, true);
    assert.equal(lastApplyBody.briefRevision, 2);
    assert.equal(lastApplyBody.requiresManualResume, true);
    assert.deepEqual(lastApplyBody.invalidatedGrantIds, [grantId], 'Stale rev-1 grant must be cancelled atomically');

    // Verify stored DB hash matches brief_spec.hash and original fields are preserved!
    const pAfter = (await pg.query('SELECT * FROM public.projects WHERE id = $1', [projId])).rows[0];
    const tAfter = (await pg.query('SELECT * FROM public.tasks WHERE id = $1', [taskId])).rows[0];
    assert.equal(pAfter.brief_revision, 2);
    assert.equal(pAfter.brief_hash, pAfter.brief_spec.hash, 'Stored project hash MUST equal brief_spec.hash');
    assert.equal(pAfter.brief_spec.languages, '');
    assert.deepEqual(pAfter.brief_spec.projectTypes, []);
    assert.equal(tAfter.brief_revision, 2);
    assert.deepEqual(tAfter.requirement_ids, ['REQ-fcd8a34b']);

    // 3. Idempotent replay (lost response recovery)
    const replay = await m.applyBriefReconciliation(userId, 'Bearer t', {
      projectId: projId,
      approvedByUser: true,
      expectedBriefRevision: 1,
      idempotencyKey: `reconcile:${projId}:r1:${pre.body.reconciliation.briefHash.slice(0, 12)}`
    });
    assert.equal(replay.status, 409, 'After commit, stale expectedBriefRevision=1 is rejected');

    // 4. Authoritative DB rollback using snapshotId ONLY (no client snapshot object!)
    const rb = await m.rollbackBriefReconciliation(userId, 'Bearer t', {
      projectId: projId,
      snapshotId: lastApplyBody.snapshotId
    });
    assert.equal(rb.status, 200);
    assert.equal(rb.body.rolledBack, true);
    const pRestored = (await pg.query('SELECT * FROM public.projects WHERE id = $1', [projId])).rows[0];
    const tRestored = (await pg.query('SELECT * FROM public.tasks WHERE id = $1', [taskId])).rows[0];
    assert.equal(pRestored.brief_revision, 1);
    assert.equal(pRestored.brief_hash, legacyBrief.hash);
    assert.deepEqual(tRestored.requirement_ids, ['REQ-fcd1b5d3', 'REQ-2a1aef28']);

    // 4b. Replaying the PREVIOUS rolled-back idempotency key MUST FAIL 409 (never fake rev 2!)
    const snapRow = (await pg.query('SELECT idempotency_key, status FROM public.brief_reconciliation_snapshots WHERE id = $1', [lastApplyBody.snapshotId])).rows[0];
    assert.equal(snapRow.status, 'ROLLED_BACK');
    const replayRolledBack = await m.applyBriefReconciliation(userId, 'Bearer t', {
      projectId: projId,
      approvedByUser: true,
      expectedBriefRevision: 1,
      idempotencyKey: snapRow.idempotency_key
    });
    assert.equal(replayRolledBack.status, 409);
    assert.equal(replayRolledBack.body.code, 'IDEMPOTENCY_KEY_ROLLED_BACK');
    assert.equal((await pg.query('SELECT brief_revision FROM public.projects WHERE id = $1', [projId])).rows[0].brief_revision, 1);

    // 4c. Fresh explicit approval (new modal open -> new nonce key) SUCCEEDS and advances DB back to rev 2!
    const reButtons = [];
    await svc.openRecoveryModal(taskId, { openModal() {}, closeModal() {}, toast: (msg) => toasts.push(msg), el: (tag, props, children) => { if (tag === 'button') reButtons.push([children, props]); return { ...props, children }; } });
    const reApproveBtn = reButtons.find(([label]) => label === 'Approve Changes')[1];
    await reApproveBtn.onClick();
    assert.equal(lastApplyBody.ok, true);
    assert.equal(lastApplyBody.briefRevision, 2);
    const pReapplied = (await pg.query('SELECT * FROM public.projects WHERE id = $1', [projId])).rows[0];
    const tReapplied = (await pg.query('SELECT * FROM public.tasks WHERE id = $1', [taskId])).rows[0];
    assert.equal(pReapplied.brief_revision, 2, 'Authoritative DB MUST be at revision 2 after fresh reapproval');
    assert.equal(pReapplied.brief_hash, pReapplied.brief_spec.hash);
    assert.deepEqual(tReapplied.requirement_ids, ['REQ-fcd8a34b']);

    // 5. Verify rollback SQL drops migration cleanly
    await pg.exec(rollbackSql);
    const left = await pg.query("SELECT to_regclass('public.brief_reconciliation_snapshots') AS tbl");
    assert.equal(left.rows[0].tbl, null);
  } finally {
    await pg.close();
  }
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

