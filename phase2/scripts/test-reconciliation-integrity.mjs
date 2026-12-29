import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

async function loadPGlite() {
  const candidates = [
    process.env.DEVBRIDGE_PGLITE_MODULE,
    path.join(os.tmpdir(), 'devbridge-pg-disposable', 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')
  ].filter(Boolean);
  for (const modPath of candidates) {
    if (fs.existsSync(modPath)) return (await import(pathToFileURL(modPath).href)).PGlite;
  }
  return (await import('@electric-sql/pglite')).PGlite;
}

test('Payload-bound reconciliation idempotency, rollback safety, duplicate rejection & migration lifecycle', async () => {
  const PGlite = await loadPGlite();
  const pg = new PGlite();
  try {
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
        id uuid PRIMARY KEY, owner_id uuid NOT NULL, name text NOT NULL, description text NOT NULL DEFAULT '',
        brief_spec jsonb NOT NULL DEFAULT '{}'::jsonb, brief_hash text, brief_revision integer NOT NULL DEFAULT 1,
        project_types jsonb NOT NULL DEFAULT '[]'::jsonb, preferred_languages text NOT NULL DEFAULT '',
        additional_instructions text NOT NULL DEFAULT '', target_duration_minutes integer NOT NULL DEFAULT 120,
        requirements jsonb NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE TABLE public.tasks (
        id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
        owner_id uuid NOT NULL, title text NOT NULL, brief_revision integer NOT NULL DEFAULT 1,
        requirement_ids jsonb NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE TABLE public.task_recovery_grants (
        id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
        task_id uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
        brief_revision integer NOT NULL, status text NOT NULL DEFAULT 'AUTHORIZED'
      );
      GRANT USAGE ON SCHEMA public, auth TO authenticated;
      GRANT EXECUTE ON FUNCTION auth.uid() TO authenticated;
      GRANT SELECT ON public.projects, public.tasks, public.task_recovery_grants TO authenticated;
    `);

    const m20 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'migrations', '20261221100000_phase5_atomic_brief_reconciliation.sql'), 'utf8');
    const m21 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'migrations', '20261221110000_phase5_reconciliation_payload_binding.sql'), 'utf8');
    const m22 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'migrations', '20261221120000_phase5_rollback_content_guard.sql'), 'utf8');
    const m23 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'migrations', '20261221130000_phase5_rollback_project_spec_guard.sql'), 'utf8');
    const m24 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'migrations', '20261221140000_phase5_rollback_replay_state_guard.sql'), 'utf8');
    const d24 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'rollback', '20261221140000_phase5_rollback_replay_state_guard.down.sql'), 'utf8');
    const d23 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'rollback', '20261221130000_phase5_rollback_project_spec_guard.down.sql'), 'utf8');
    const d22 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'rollback', '20261221120000_phase5_rollback_content_guard.down.sql'), 'utf8');
    const d21 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'rollback', '20261221110000_phase5_reconciliation_payload_binding.down.sql'), 'utf8');
    const d20 = fs.readFileSync(path.join(REPO_ROOT, 'supabase', 'rollback', '20261221100000_phase5_atomic_brief_reconciliation.down.sql'), 'utf8');
    await pg.exec(m20);
    await pg.exec(m21);
    await pg.exec(m22);
    await pg.exec(m23);
    await pg.exec(m24);

    const uA = '11111111-1111-4111-8111-111111111111';
    const uB = '99999999-9999-4999-8999-999999999999';
    const pId = '22222222-2222-4222-8222-222222222222';
    const tId = '33333333-3333-4333-8333-333333333333';
    const hash1 = '1'.repeat(64);
    const hash2 = '2'.repeat(64);
    const spec2 = { hash: hash2, name: 'Demo', languages: 'JavaScript', projectTypes: ['Website'] };

    await pg.query(`INSERT INTO public.projects (id, owner_id, name, brief_spec, brief_hash, brief_revision) VALUES ($1,$2,'Demo',$3::jsonb,$4,1)`, [pId, uA, JSON.stringify({ hash: hash1 }), hash1]);
    await pg.query(`INSERT INTO public.tasks (id, project_id, owner_id, title, brief_revision, requirement_ids) VALUES ($1,$2,$3,'T1',1,'["REQ-old"]'::jsonb)`, [tId, pId, uA]);

    const apply = async (uid, key, rev, spec, hash, updates) => {
      await pg.exec(`SET request.jwt.claim.sub = '${uid}'; SET ROLE authenticated;`);
      try {
        const r = await pg.query(
          'SELECT public.apply_brief_reconciliation_tx($1::uuid,$2::int,$3::text,$4::jsonb,$5::text,$6::jsonb) AS res',
          [pId, rev, key, JSON.stringify(spec), hash, JSON.stringify(updates)]
        );
        return { ok: true, data: r.rows[0].res };
      } catch (e) {
        return { ok: false, message: String(e.message || e) };
      } finally {
        await pg.exec('RESET ROLE;');
      }
    };

    // 1. Duplicate task mapping rejected
    const dup = await apply(uA, 'k-dup', 1, spec2, hash2, [{ taskId: tId, newRequirementIds: ['REQ-a'] }, { taskId: tId, newRequirementIds: ['REQ-b'] }]);
    assert.equal(dup.ok, false);
    assert.match(dup.message, /DUPLICATE_TASK_MAPPING/);

    // 2. Initial apply succeeds
    const r1 = await apply(uA, 'k-main', 1, spec2, hash2, [{ taskId: tId, newRequirementIds: ['REQ-a', 'REQ-b'] }]);
    assert.equal(r1.ok, true);
    assert.equal(r1.data.briefRevision, 2);
    assert.equal(r1.data.idempotentReplay, false);

    // 3. Same key + IDENTICAL payload (with reversed requirement ordering!) => safe idempotentReplay
    const replayOk = await apply(uA, 'k-main', 1, spec2, hash2, [{ taskId: tId, newRequirementIds: ['REQ-b', 'REQ-a'] }]);
    assert.equal(replayOk.ok, true);
    assert.equal(replayOk.data.idempotentReplay, true);
    assert.equal(replayOk.data.briefRevision, 2);

    // 4. Same key + DIFFERENT task mappings => IDEMPOTENCY_PAYLOAD_MISMATCH
    const mismatchTask = await apply(uA, 'k-main', 1, spec2, hash2, [{ taskId: tId, newRequirementIds: ['REQ-EVIL'] }]);
    assert.equal(mismatchTask.ok, false);
    assert.match(mismatchTask.message, /IDEMPOTENCY_PAYLOAD_MISMATCH/);

    // 5. Same key + DIFFERENT canonical brief => IDEMPOTENCY_PAYLOAD_MISMATCH
    const mismatchBrief = await apply(uA, 'k-main', 1, { ...spec2, languages: 'Python' }, hash2, [{ taskId: tId, newRequirementIds: ['REQ-a', 'REQ-b'] }]);
    assert.equal(mismatchBrief.ok, false);
    assert.match(mismatchBrief.message, /IDEMPOTENCY_PAYLOAD_MISMATCH/);

    // 6. Cross-account replay rejected without leaking details
    const cross = await apply(uB, 'k-main', 1, spec2, hash2, [{ taskId: tId, newRequirementIds: ['REQ-a', 'REQ-b'] }]);
    assert.equal(cross.ok, false);
    assert.match(cross.message, /ACCOUNT_MISMATCH/);

    // 7. Rollback rejected when task has intervening revision modification
    await pg.query('UPDATE public.tasks SET brief_revision = 99 WHERE id = $1', [tId]);
    await pg.exec(`SET request.jwt.claim.sub = '${uA}'; SET ROLE authenticated;`);
    await assert.rejects(
      () => pg.query('SELECT public.rollback_brief_reconciliation_tx($1::uuid, $2::uuid)', [pId, r1.data.snapshotId]),
      /INTERVENING_TASK_MODIFICATION/
    );
    await pg.exec('RESET ROLE;');

    // Restore task rev=2, then rollback succeeds
    await pg.query('UPDATE public.tasks SET brief_revision = 2 WHERE id = $1', [tId]);
    await pg.exec(`SET request.jwt.claim.sub = '${uA}'; SET ROLE authenticated;`);
    const rbOk = await pg.query('SELECT public.rollback_brief_reconciliation_tx($1::uuid, $2::uuid) AS res', [pId, r1.data.snapshotId]);
    // Immediate unchanged rollback replay succeeds!
    const rbReplayImmediate = await pg.query('SELECT public.rollback_brief_reconciliation_tx($1::uuid, $2::uuid) AS res', [pId, r1.data.snapshotId]);
    await pg.exec('RESET ROLE;');
    assert.equal(rbOk.rows[0].res.rolledBack, true);
    assert.equal(rbReplayImmediate.rows[0].res.idempotentReplay, true);
    assert.equal(rbReplayImmediate.rows[0].res.briefRevision, 1);

    // 8. Replaying ROLLED_BACK key rejected
    const replayRolled = await apply(uA, 'k-main', 1, spec2, hash2, [{ taskId: tId, newRequirementIds: ['REQ-a', 'REQ-b'] }]);
    assert.equal(replayRolled.ok, false);
    assert.match(replayRolled.message, /IDEMPOTENCY_KEY_ROLLED_BACK/);

    // 9. Fresh key after rollback succeeds
    const r2 = await apply(uA, 'k-fresh', 1, spec2, hash2, [{ taskId: tId, newRequirementIds: ['REQ-a', 'REQ-b'] }]);
    assert.equal(r2.ok, true);
    assert.equal(r2.data.briefRevision, 2);

    // 9a. Replaying old rollback snapshot r1 after fresh approval r2 MUST fail with STALE_ROLLBACK_REPLAY
    await pg.exec(`SET request.jwt.claim.sub = '${uA}'; SET ROLE authenticated;`);
    await assert.rejects(
      () => pg.query('SELECT public.rollback_brief_reconciliation_tx($1::uuid, $2::uuid)', [pId, r1.data.snapshotId]),
      /STALE_ROLLBACK_REPLAY/
    );
    await pg.exec('RESET ROLE;');
    assert.equal((await pg.query('SELECT brief_revision FROM public.projects WHERE id = $1', [pId])).rows[0].brief_revision, 2);

    // 9b. Same-revision task requirement edit MUST block rollback (never silently overwrite!)
    await pg.query('UPDATE public.tasks SET requirement_ids = $1::jsonb WHERE id = $2', [JSON.stringify(['REQ-changed']), tId]);
    await pg.exec(`SET request.jwt.claim.sub = '${uA}'; SET ROLE authenticated;`);
    await assert.rejects(
      () => pg.query('SELECT public.rollback_brief_reconciliation_tx($1::uuid, $2::uuid)', [pId, r2.data.snapshotId]),
      /INTERVENING_TASK_MODIFICATION/
    );
    await pg.exec('RESET ROLE;');
    assert.deepEqual((await pg.query('SELECT requirement_ids FROM public.tasks WHERE id = $1', [tId])).rows[0].requirement_ids, ['REQ-changed']);

    // 9c. Intervening edit to projects.brief_spec JSONB (same hash & revision!) MUST block rollback
    await pg.query('UPDATE public.tasks SET requirement_ids = $1::jsonb WHERE id = $2', [JSON.stringify(['REQ-a', 'REQ-b']), tId]);
    await pg.query("UPDATE public.projects SET brief_spec = jsonb_set(brief_spec, '{rawFeatures}', to_jsonb('User edit'::text)) WHERE id = $1", [pId]);
    await pg.exec(`SET request.jwt.claim.sub = '${uA}'; SET ROLE authenticated;`);
    await assert.rejects(
      () => pg.query('SELECT public.rollback_brief_reconciliation_tx($1::uuid, $2::uuid)', [pId, r2.data.snapshotId]),
      /INTERVENING_PROJECT_MODIFICATION/
    );
    await pg.exec('RESET ROLE;');
    assert.equal((await pg.query("SELECT brief_spec->>'rawFeatures' AS rf FROM public.projects WHERE id = $1", [pId])).rows[0].rf, 'User edit');

    // 10. Clean rollback migrations down (24 -> 23 -> 22 -> 21 -> 20)
    await pg.exec(d24);
    await pg.exec(d23);
    await pg.exec(d22);
    await pg.exec(d21);
    await pg.exec(d20);
    assert.equal((await pg.query("SELECT to_regclass('public.brief_reconciliation_snapshots') AS t")).rows[0].t, null);
  } finally {
    await pg.close();
  }
});

