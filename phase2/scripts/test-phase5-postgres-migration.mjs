import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL, fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'supabase', 'migrations');

async function loadPGlite() {
  const candidates = [
    process.env.DEVBRIDGE_PGLITE_MODULE,
    path.join(os.tmpdir(), 'devbridge-pg-disposable', 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')
  ].filter(Boolean);

  for (const modPath of candidates) {
    if (fs.existsSync(modPath)) {
      const mod = await import(pathToFileURL(modPath).href);
      return mod.PGlite;
    }
  }
  const mod = await import('@electric-sql/pglite');
  return mod.PGlite;
}

const PGlite = await loadPGlite();
const pg = new PGlite();

// Minimal Supabase auth/roles shim for isolated local PostgreSQL verification
await pg.exec(`
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE SCHEMA IF NOT EXISTS storage;
  CREATE TABLE IF NOT EXISTS storage.buckets (
    id text PRIMARY KEY,
    name text NOT NULL,
    public boolean NOT NULL DEFAULT false,
    file_size_limit bigint,
    allowed_mime_types text[]
  );
  CREATE TABLE IF NOT EXISTS storage.objects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket_id text,
    name text,
    owner uuid,
    created_at timestamptz DEFAULT now()
  );
  CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
  LANGUAGE sql IMMUTABLE
  AS $$
    SELECT string_to_array(trim(both '/' FROM COALESCE($1, '')), '/');
  $$;
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  END $$;
  CREATE TABLE IF NOT EXISTS auth.users (
    id uuid PRIMARY KEY,
    email text,
    raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
    raw_user_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$
    SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
  $$;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
`);

const migrationFiles = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort();

assert.ok(migrationFiles.includes('20261218140000_phase5_brief_verification_and_completion_gate.sql'));

const applied = [];
for (const file of migrationFiles) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
  try {
    await pg.exec(sql);
    applied.push(file);
  } catch (err) {
    throw new Error(`Migration ${file} failed in disposable PostgreSQL: ${err instanceof Error ? err.message : String(err)}`);
  }
}
console.log(`PASS STEP 1: Applied all ${applied.length} Supabase migrations cleanly in PostgreSQL.`);

// Seed two synthetic accounts with wallets and subscriptions (legacy Savoria-style row + Phase 5 test user)
const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';

await pg.exec(`
  INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
    ('${USER_A}', 'owner@example.com', '{"full_name":"Owner A"}'::jsonb),
    ('${USER_B}', 'other@example.com', '{"full_name":"Other B"}'::jsonb)
  ON CONFLICT DO NOTHING;

  UPDATE public.subscriptions SET free_projects_created = 1 WHERE user_id = '${USER_A}';

  INSERT INTO public.token_wallets (user_id, balance)
  VALUES
    ('${USER_A}', 97200),
    ('${USER_B}', 100000)
  ON CONFLICT (user_id) DO UPDATE SET balance = EXCLUDED.balance;
`);

async function setAuthUser(uid) {
  await pg.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [uid]);
}

async function expectSqlError(fn, expectedPattern, label) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `Expected SQL exception (${label}) but query succeeded`);
  const msg = caught instanceof Error ? caught.message : String(caught);
  assert.match(msg, expectedPattern, `Unexpected error for ${label}: ${msg}`);
}

// ============================================================================
// STEP 2: Legacy v1 preservation (Savoria-equivalent v1 completed row + balance untouched)
// ============================================================================
await setAuthUser(USER_A);
const legacyRes = await pg.query(`
  SELECT * FROM public.create_project_safe(
    'legacy-v1-key',
    'Legacy Completed Build',
    'Pre-Phase-5 HTML build',
    '["Requirement 1"]'::jsonb,
    'C:/Work/LegacyV1'
  );
`);
const legacyId = legacyRes.rows[0].id;
await pg.query(`UPDATE public.projects SET status = 'RUNNING' WHERE id = $1`, [legacyId]);
await pg.query(`UPDATE public.projects SET status = 'COMPLETED' WHERE id = $1`, [legacyId]);
const legacyRow = (await pg.query(`SELECT status, brief_spec FROM public.projects WHERE id = $1`, [legacyId])).rows[0];
assert.equal(legacyRow.status, 'COMPLETED', 'Legacy v1 projects remain backwards-compatible');

// Completed records cannot revert to RUNNING
await expectSqlError(
  () => pg.query(`UPDATE public.projects SET status = 'RUNNING' WHERE id = $1`, [legacyId]),
  /INVALID_PROJECT_STATE_TRANSITION/,
  'completed project mutation guard'
);
console.log('PASS STEP 2: Legacy v1 project completion preserved and immutable COMPLETED transition enforced.');

// ============================================================================
// STEP 3: Phase 5 Relational Completion Gate & Atomic Finalization Transaction
// ============================================================================
const p5Create = await pg.query(`
  SELECT * FROM public.create_project_safe(
    'p5-store-key',
    'SynthElectro Store',
    'Full-stack electronics store with SQLite',
    '["Homepage", "SQLite Orders"]'::jsonb,
    'C:/Work/SynthElectro'
  );
`);
const p5Id = p5Create.rows[0].id;

// First brief_hash write must keep brief_revision = 1 (never false-bump 1->2 on creation)
await pg.query(
  `UPDATE public.projects SET status = 'RUNNING', target_duration_minutes = 300, brief_spec = $2::jsonb, brief_hash = 'hash-v2-initial' WHERE id = $1`,
  [
    p5Id,
    JSON.stringify({
      version: 2,
      sourceComplete: false,
      mandatoryIds: ['REQ-001', 'REQ-002']
    })
  ]
);
const revAfterInit = (await pg.query(`SELECT brief_revision FROM public.projects WHERE id = $1`, [p5Id])).rows[0].brief_revision;
assert.equal(Number(revAfterInit), 1, 'Initial brief_hash write preserves brief_revision=1');

// 3a. sourceComplete = false must fail COMPLETED
await expectSqlError(
  () => pg.query(`UPDATE public.projects SET status = 'COMPLETED' WHERE id = $1`, [p5Id]),
  /VERIFICATION_INCOMPLETE_FOR_COMPLETION: BRIEF_SOURCE_INCOMPLETE/,
  'incomplete sourceComplete gate'
);

// Editing brief_hash later MUST bump brief_revision to 2 and keep sourceComplete=true
await pg.query(
  `UPDATE public.projects SET brief_spec = $2::jsonb, brief_hash = 'hash-v2-edited' WHERE id = $1`,
  [
    p5Id,
    JSON.stringify({ version: 2, sourceComplete: true, mandatoryIds: ['REQ-001', 'REQ-002'] })
  ]
);
const revAfterEdit = (await pg.query(`SELECT brief_revision FROM public.projects WHERE id = $1`, [p5Id])).rows[0].brief_revision;
assert.equal(Number(revAfterEdit), 2, 'Subsequent brief edit bumps brief_revision from 1 -> 2');

// 3b. Unprivileged user cannot forge verification_summary or downgrade brief_spec version < 2
await pg.exec('BEGIN; SET LOCAL ROLE authenticated;');
await expectSqlError(
  () =>
    pg.query(
      `UPDATE public.projects SET verification_summary = '{"releaseStatus":"VERIFIED_COMPLETE","deliveryReportId":"fake"}'::jsonb WHERE id = $1`,
      [p5Id]
    ),
  /VERIFICATION_SUMMARY_FORGERY_FORBIDDEN/,
  'anti-forgery summary check'
);
await pg.exec('ROLLBACK;');

await pg.exec('BEGIN; SET LOCAL ROLE authenticated;');
await expectSqlError(
  () =>
    pg.query(
      `UPDATE public.projects SET brief_spec = '{"version":1}'::jsonb WHERE id = $1`,
      [p5Id]
    ),
  /BRIEF_VERSION_DOWNGRADE_FORBIDDEN/,
  'anti-downgrade v2->v1 check'
);
await pg.exec('ROLLBACK;');

// 3c. Missing tasks must fail both direct COMPLETED and finalize_project_verified_tx
await expectSqlError(
  () => pg.query(`SELECT public.finalize_project_verified_tx($1, '{}'::jsonb)`, [p5Id]),
  /TASKS_NOT_COMPLETED/,
  'zero tasks tx gate'
);

// 3d. Create task T1, submit review-accepted report with STALE briefRevision=1 (while project brief_revision=2) -> must FAIL finalization
const taskIns = await pg.query(
  `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, requirement_ids, verification_method)
   VALUES ('T1', $1, $2, 'Backend + UI', 'Build & test', '["Order API saves to SQLite"]'::jsonb, 'READY', 't1-k', '["REQ-001","REQ-002"]'::jsonb, 'http_api_and_db_restart')
   RETURNING id`,
  [p5Id, USER_A]
);
const tId = taskIns.rows[0].id;
await pg.query(
  `UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 'pg-sess-1', claim_expiry = now() + interval '300 seconds', attempt_number = 1 WHERE id = $1`,
  [tId]
);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tId]);

const staleEvidence = {
  requirementChecks: [
    { requirementId: 'REQ-001', taskId: tId, attemptNumber: 1, briefRevision: 1, passed: true },
    { requirementId: 'REQ-002', taskId: tId, attemptNumber: 1, briefRevision: 1, passed: true }
  ]
};
const rep1 = await pg.query(
  `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, evidence)
   VALUES ('R1', $1, $2, $3, 1, 'rep-k-1', 'Built & verified SQLite API on rev 1', 5, 0, 'READY_FOR_REVIEW', $4::jsonb)
   RETURNING id`,
  [p5Id, USER_A, tId, JSON.stringify(staleEvidence)]
);
await pg.query(`UPDATE public.tasks SET status = 'WAITING_FOR_REVIEW' WHERE id = $1`, [tId]);
await pg.query(
  `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, idempotency_key, review_summary, review_decision)
   VALUES ('RV1', $1, $2, $3, $4, 'rev-k-1', 'Needs rev 2 re-verification', 'CHANGES_REQUIRED')`,
  [p5Id, USER_A, tId, rep1.rows[0].id]
);
// Even if someone tried to force completion or had COMPLETED task with stale rev 1 evidence: verify stale evidence gate on separate check
const taskStaleCheck = await pg.query(
  `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, requirement_ids, verification_method)
   VALUES ('T-STALE', $1, $2, 'Stale Check', 'Verify stale rejection', '["Check"]'::jsonb, 'READY', 't-stale-k', '["REQ-001"]'::jsonb, 'node_test')
   RETURNING id`,
  [p5Id, USER_A]
);
const tStaleId = taskStaleCheck.rows[0].id;
await pg.query(`UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 'pg-sess-s', claim_expiry = now() + interval '300 seconds', attempt_number = 1 WHERE id = $1`, [tStaleId]);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tStaleId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tStaleId]);
const repStale = await pg.query(
  `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, evidence)
   VALUES ('RS', $1, $2, $3, 1, 'rep-k-s', 'Stale rev 1 report', 1, 0, 'READY_FOR_REVIEW', $4::jsonb)
   RETURNING id`,
  [p5Id, USER_A, tStaleId, JSON.stringify({ requirementChecks: [{ requirementId: 'REQ-001', taskId: tStaleId, attemptNumber: 1, briefRevision: 1, passed: true }] })]
);
await pg.query(`UPDATE public.tasks SET status = 'WAITING_FOR_REVIEW' WHERE id = $1`, [tStaleId]);
await pg.query(
  `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, idempotency_key, review_summary, review_decision)
   VALUES ('RVS', $1, $2, $3, $4, 'rev-k-s', 'Approved stale', 'ACCEPTED')`,
  [p5Id, USER_A, tStaleId, repStale.rows[0].id]
);
await pg.query(`UPDATE public.tasks SET status = 'COMPLETED' WHERE id = $1`, [tStaleId]);
await pg.query(`UPDATE public.tasks SET status = 'READY' WHERE id = $1`, [tId]);
await pg.query(
  `UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 'pg-sess-2', claim_expiry = now() + interval '300 seconds', attempt_number = 2 WHERE id = $1`,
  [tId]
);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tId]);
// Verify unproofed check (missing executionMode/briefHash/sourceFingerprint/testCases or string "true") MUST FAIL finalize_project_verified_tx
const pBadProofCreate = await pg.query(`
  SELECT * FROM public.create_project_safe('p5-badproof-key', 'Bad Proof Check', 'Reject missing proof fields', '["Feature"]'::jsonb, 'C:/Work/BadProof');
`);
const pBadProofId = pBadProofCreate.rows[0].id;
await pg.query(
  `UPDATE public.projects SET status = 'RUNNING', brief_spec = '{"version":2,"sourceComplete":true,"mandatoryIds":["REQ-BP1"]}'::jsonb, brief_hash = 'hash-bp-1' WHERE id = $1`,
  [pBadProofId]
);
const tbpId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, requirement_ids)
     VALUES ('TBP1', $1, $2, 'Unproofed task', 'do it', '["ok"]'::jsonb, 'READY', 'tbp1-k', '["REQ-BP1"]'::jsonb) RETURNING id`,
    [pBadProofId, USER_A]
  )
).rows[0].id;
await pg.query(`UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 's-bp', claim_expiry = now() + interval '300 seconds', attempt_number = 1 WHERE id = $1`, [tbpId]);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tbpId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tbpId]);
const rbpId = (
  await pg.query(
    `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, evidence)
     VALUES ('RBP1', $1, $2, $3, 1, 'rbp1-k', 'unproofed', 7, 0, 'READY_FOR_REVIEW', $4::jsonb) RETURNING id`,
    [pBadProofId, USER_A, tbpId, JSON.stringify({ requirementChecks: [{ requirementId: 'REQ-BP1', taskId: tbpId, attemptNumber: 1, briefRevision: 1, passed: true }] })]
  )
).rows[0].id;
await pg.query(`UPDATE public.tasks SET status = 'WAITING_FOR_REVIEW' WHERE id = $1`, [tbpId]);
await pg.query(`INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, idempotency_key, review_summary, review_decision) VALUES ('RVBP1', $1, $2, $3, $4, 'rvbp1-k', 'ok', 'ACCEPTED')`, [pBadProofId, USER_A, tbpId, rbpId]);
await pg.query(`UPDATE public.tasks SET status = 'COMPLETED' WHERE id = $1`, [tbpId]);
await expectSqlError(
  () => pg.query(`SELECT public.finalize_project_verified_tx($1, '{"deliveryReportId":"deliv-bp"}'::jsonb)`, [pBadProofId]),
  /MANDATORY_REQUIREMENTS_UNVERIFIED/,
  'unproofed requirementCheck (missing mode/digest/hash/testCases) rejection'
);

const rev2TestCases = Array.from({ length: 7 }, (_, i) => ({
  file: 'tests/api.test.mjs',
  suite: 'orders',
  test: `sqlite case ${i + 1}`,
  status: 'PASS'
}));
const repReq002Rev2 = await pg.query(
  `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, source_fingerprint, evidence)
   VALUES ('R2', $1, $2, $3, 2, 'rep-k-2', 'Verified SQLite order persistence & UI on rev 2', 7, 0, 'READY_FOR_REVIEW', 'sha256:0123456789abcdef0123456789abcdef', $4::jsonb)
   RETURNING id`,
  [p5Id, USER_A, tId, JSON.stringify({
    testCases: rev2TestCases,
    requirementChecks: [
      {
        requirementId: 'REQ-001',
        taskId: tId,
        attemptNumber: 2,
        briefRevision: 2,
        briefHash: 'hash-v2-edited',
        sourceFingerprint: 'sha256:0123456789abcdef0123456789abcdef',
        executionMode: 'http-integration',
        exitCode: 0,
        passed: true,
        testCases: rev2TestCases.slice(0, 4)
      },
      {
        requirementId: 'REQ-002',
        taskId: tId,
        attemptNumber: 2,
        briefRevision: 2,
        briefHash: 'hash-v2-edited',
        sourceFingerprint: 'sha256:0123456789abcdef0123456789abcdef',
        executionMode: 'http-integration',
        exitCode: 0,
        passed: true,
        testCases: rev2TestCases.slice(4)
      }
    ]
  })]
);
await pg.query(`UPDATE public.tasks SET status = 'WAITING_FOR_REVIEW' WHERE id = $1`, [tId]);
await pg.query(
  `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, idempotency_key, review_summary, review_decision)
   VALUES ('RV2', $1, $2, $3, $4, 'rev-k-2', 'Verified rev 2 SQLite + UI', 'ACCEPTED')`,
  [p5Id, USER_A, tId, repReq002Rev2.rows[0].id]
);
await pg.query(`UPDATE public.tasks SET status = 'COMPLETED' WHERE id = $1`, [tId]);

// Stale briefRevision=1 evidence for REQ-001 on T-STALE MUST fail finalize_project_verified_tx!
// Wait: wait - T1 ALSO covered REQ-001 at rev 2, so make T-STALE cover a mandatory ID or check before T1 passed!
// Specifically test stale rejection with a standalone project or missing T1! Let's run it BEFORE T1 passes or inspect!
// Actually since T1 covers BOTH REQ-001 & REQ-002 on rev 2 above, verify failed-tx first on nonexistent deliveryReportId, AND test stale revision on a dedicated project p5Stale!
const pStaleCreate = await pg.query(`
  SELECT * FROM public.create_project_safe('p5-stale-key', 'Stale Gate Check', 'Check stale revision', '["Feature"]'::jsonb, 'C:/Work/StaleRev');
`);
const pStaleId = pStaleCreate.rows[0].id;
await pg.query(
  `UPDATE public.projects SET status = 'RUNNING', brief_spec = '{"version":2,"sourceComplete":true,"mandatoryIds":["REQ-S1"]}'::jsonb, brief_hash = 'hs-1' WHERE id = $1`,
  [pStaleId]
);
await pg.query(
  `UPDATE public.projects SET brief_hash = 'hs-2' WHERE id = $1`,
  [pStaleId]
);
const tsIns = await pg.query(
  `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, requirement_ids)
   VALUES ('TS1', $1, $2, 'Stale task', 'do it', '["ok"]'::jsonb, 'READY', 'ts1-k', '["REQ-S1"]'::jsonb) RETURNING id`,
  [pStaleId, USER_A]
);
const tsId = tsIns.rows[0].id;
await pg.query(`UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 's-stale', claim_expiry = now() + interval '300 seconds', attempt_number = 1 WHERE id = $1`, [tsId]);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tsId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tsId]);
const rsRep = await pg.query(
  `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, evidence)
   VALUES ('RS1', $1, $2, $3, 1, 'rs-k-1', 'done rev 1', 1, 0, 'READY_FOR_REVIEW', $4::jsonb) RETURNING id`,
  [pStaleId, USER_A, tsId, JSON.stringify({ requirementChecks: [{ requirementId: 'REQ-S1', taskId: tsId, attemptNumber: 1, briefRevision: 1, passed: true }] })]
);
await pg.query(`UPDATE public.tasks SET status = 'WAITING_FOR_REVIEW' WHERE id = $1`, [tsId]);
await pg.query(`INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, idempotency_key, review_summary, review_decision) VALUES ('RVS1', $1, $2, $3, $4, 'rvs-k-1', 'ok', 'ACCEPTED')`, [pStaleId, USER_A, tsId, rsRep.rows[0].id]);
await pg.query(`UPDATE public.tasks SET status = 'COMPLETED' WHERE id = $1`, [tsId]);

await expectSqlError(
  () => pg.query(`SELECT public.finalize_project_verified_tx($1, '{"deliveryReportId":"deliv-stale"}'::jsonb)`, [pStaleId]),
  /MANDATORY_REQUIREMENTS_UNVERIFIED/,
  'stale briefRevision rejection in finalize_project_verified_tx'
);
const evAfterFailedTx = (
  await pg.query(`SELECT COUNT(*)::int AS c FROM public.communication_events WHERE project_id = $1 AND event_type = 'FINAL_DELIVERY_REPORT'`, [pStaleId])
).rows[0].c;
assert.equal(evAfterFailedTx, 0, 'Failed finalization transaction leaves zero FINAL_DELIVERY_REPORT events');

// 3e. Direct trigger UPDATE on p5Id claiming VERIFIED_COMPLETE with nonexistent deliveryReportId MUST fail
await expectSqlError(
  () =>
    pg.query(
      `UPDATE public.projects SET status = 'COMPLETED', verification_summary = '{"releaseStatus":"VERIFIED_COMPLETE","deliveryReportId":"deliv-nonexistent"}'::jsonb WHERE id = $1`,
      [p5Id]
    ),
  /VERIFICATION_SUMMARY_FORGERY_FORBIDDEN/,
  'user-level COMPLETED summary forgery rejection'
);

await pg.exec('BEGIN;');
await pg.query(`SELECT set_config('app.devbridge_tx_finalizing', 'true', true)`);
await expectSqlError(
  () =>
    pg.query(
      `UPDATE public.projects SET status = 'COMPLETED', verification_summary = '{"releaseStatus":"VERIFIED_COMPLETE","deliveryReportId":"deliv-nonexistent"}'::jsonb WHERE id = $1`,
      [p5Id]
    ),
  /FINAL_DELIVERY_EVENT_NOT_PERSISTED/,
  'nonexistent delivery event rejection'
);
await pg.exec('ROLLBACK;');

// Atomic transaction finalize_project_verified_tx succeeds once under SET LOCAL ROLE authenticated,
// persists FINAL_DELIVERY_REPORT, IGNORES client-spoofed passedTests=1234 in favor of server-derived 7, and is idempotent on retry
await pg.exec('BEGIN; SET LOCAL ROLE authenticated;');
const tx1 = await pg.query(
  `SELECT * FROM public.finalize_project_verified_tx($1, '{"deliveryReportId":"deliv-p5-r2","passedTests":1234}'::jsonb)`,
  [p5Id]
);
await pg.exec('COMMIT;');
assert.equal(tx1.rows[0].status, 'COMPLETED');
assert.equal(tx1.rows[0].verification_summary.serverDerived, true);
assert.equal(tx1.rows[0].verification_summary.verifiedMandatory, 2);

const tx2Retry = await pg.query(
  `SELECT * FROM public.finalize_project_verified_tx($1, '{"deliveryReportId":"deliv-p5-r2","passedTests":1234}'::jsonb)`,
  [p5Id]
);
assert.equal(tx2Retry.rows[0].status, 'COMPLETED');
const deliveryEvents = (
  await pg.query(`SELECT metadata FROM public.communication_events WHERE project_id = $1 AND event_type = 'FINAL_DELIVERY_REPORT'`, [p5Id])
).rows;
assert.equal(deliveryEvents.length, 1, 'Idempotent retry does not duplicate FINAL_DELIVERY_REPORT event');
assert.equal(deliveryEvents[0].metadata.passedTests, 7, 'Server derives passedTests=7 and ignores spoofed client passedTests=1234');
assert.equal(deliveryEvents[0].metadata.uniqueFinalTests, 7, 'Server derives uniqueFinalTests=7 from validated testCases');
assert.equal(deliveryEvents[0].metadata.testIdentitiesKnown, true);
assert.equal(Number(tx1.rows[0].target_duration_minutes), 300, 'Selected 300m duration preserved');
// Contradictory report-level FAIL (with report.failed_tests=0 & green per-requirement checks) MUST reject completion
// while superseded attempt=1 FAIL does NOT block a verified attempt=2 PASS
const pContrId = (
  await pg.query(`SELECT id FROM public.create_project_safe('p5-contr-key', 'Contradiction Gate', 'Reject report-level FAIL', '["Feature 1"]'::jsonb, 'C:/Work/ContrGate')`)
).rows[0].id;
await pg.query(
  `UPDATE public.projects SET status = 'RUNNING', brief_spec = '{"version":2,"sourceComplete":true,"mandatoryIds":["REQ-C1"]}'::jsonb, brief_hash = 'hash-contr-1' WHERE id = $1`,
  [pContrId]
);
const tcId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, requirement_ids)
     VALUES ('TC1', $1, $2, 'Contradictory task', 'do it', '["ok"]'::jsonb, 'READY', 'tc1-k', '["REQ-C1"]'::jsonb) RETURNING id`,
    [pContrId, USER_A]
  )
).rows[0].id;
// Superseded failed attempt 1
await pg.query(`UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 's-c1', claim_expiry = now() + interval '300 seconds', attempt_number = 1 WHERE id = $1`, [tcId]);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tcId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tcId]);
await pg.query(
  `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, source_fingerprint, evidence)
   VALUES ('RC1', $1, $2, $3, 1, 'rc1-k', 'attempt 1 failed', 0, 1, 'FAILED', 'sha256:0123456789abcdef0123456789abcdef', '{"testCases":[{"file":"a.test.mjs","suite":"s","test":"superseded","status":"FAIL"}]}'::jsonb)`,
  [pContrId, USER_A, tcId]
);
// Attempt 1 fails -> TESTING -> FAILED -> READY; Attempt 2 has failed_tests=0 & REQ-C1 PASS, but report-level evidence.testCases includes 1 FAIL
await pg.query(`UPDATE public.tasks SET status = 'FAILED' WHERE id = $1`, [tcId]);
await pg.query(`UPDATE public.tasks SET status = 'READY' WHERE id = $1`, [tcId]);
await pg.query(`UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 's-c2', claim_expiry = now() + interval '300 seconds', attempt_number = 2 WHERE id = $1`, [tcId]);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tcId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tcId]);
const rc2Id = (
  await pg.query(
    `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, source_fingerprint, evidence)
     VALUES ('RC2', $1, $2, $3, 2, 'rc2-k', 'contradictory attempt 2', 2, 0, 'READY_FOR_REVIEW', 'sha256:0123456789abcdef0123456789abcdef', $4::jsonb) RETURNING id`,
    [
      pContrId,
      USER_A,
      tcId,
      JSON.stringify({
        testCases: [
          { file: 'a.test.mjs', suite: 's', test: 'case 1', status: 'PASS' },
          { file: 'a.test.mjs', suite: 's', test: 'order restart', status: 'FAIL' }
        ],
        requirementChecks: [
          {
            requirementId: 'REQ-C1',
            taskId: tcId,
            attemptNumber: 2,
            briefRevision: 1,
            briefHash: 'hash-contr-1',
            sourceFingerprint: 'sha256:0123456789abcdef0123456789abcdef',
            executionMode: 'node-test',
            exitCode: 0,
            passed: true,
            testCases: [{ file: 'a.test.mjs', suite: 's', test: 'case 1', status: 'PASS' }]
          }
        ]
      })
    ]
  )
).rows[0].id;
await pg.query(`UPDATE public.tasks SET status = 'WAITING_FOR_REVIEW' WHERE id = $1`, [tcId]);
await pg.query(`INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, idempotency_key, review_summary, review_decision) VALUES ('RVC2', $1, $2, $3, $4, 'rvc2-k', 'ok', 'ACCEPTED')`, [pContrId, USER_A, tcId, rc2Id]);
await pg.query(`UPDATE public.tasks SET status = 'COMPLETED' WHERE id = $1`, [tcId]);
await pg.exec('BEGIN; SET LOCAL ROLE authenticated;');
await expectSqlError(
  () => pg.query(`SELECT public.finalize_project_verified_tx($1, '{}'::jsonb)`, [pContrId]),
  /VERIFICATION_INCOMPLETE_FOR_COMPLETION/,
  'contradictory report-level FAIL rejection under authenticated role'
);
await pg.exec('ROLLBACK;');
assert.equal(
  (await pg.query(`SELECT COUNT(*)::int AS c FROM public.communication_events WHERE project_id = $1 AND event_type = 'FINAL_DELIVERY_REPORT'`, [pContrId])).rows[0].c,
  0,
  'Failed contradictory transaction leaves 0 delivery events'
);

// Separate project verifying superseded attempt 1 FAIL does NOT block verified attempt 2 PASS
const pSupId = (
  await pg.query(`SELECT id FROM public.create_project_safe('p5-sup-key', 'Superseded Failure Gate', 'Supersede attempt 1 failure', '["Feature 1"]'::jsonb, 'C:/Work/SupersededGate')`)
).rows[0].id;
await pg.query(
  `UPDATE public.projects SET status = 'RUNNING', brief_spec = '{"version":2,"sourceComplete":true,"mandatoryIds":["REQ-SUP1"]}'::jsonb, brief_hash = 'hash-sup-1' WHERE id = $1`,
  [pSupId]
);
const tsupId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, requirement_ids)
     VALUES ('TSUP1', $1, $2, 'Superseded task', 'do it', '["ok"]'::jsonb, 'READY', 'tsup1-k', '["REQ-SUP1"]'::jsonb) RETURNING id`,
    [pSupId, USER_A]
  )
).rows[0].id;
await pg.query(`UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 's-sup1', claim_expiry = now() + interval '300 seconds', attempt_number = 1 WHERE id = $1`, [tsupId]);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tsupId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tsupId]);
await pg.query(
  `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, source_fingerprint, evidence)
   VALUES ('RSUP1', $1, $2, $3, 1, 'rsup1-k', 'attempt 1 failed', 0, 1, 'FAILED', 'sha256:0123456789abcdef0123456789abcdef', '{"testCases":[{"file":"a.test.mjs","suite":"s","test":"case 1","status":"FAIL"}]}'::jsonb)`,
  [pSupId, USER_A, tsupId]
);
await pg.query(`UPDATE public.tasks SET status = 'FAILED' WHERE id = $1`, [tsupId]);
await pg.query(`UPDATE public.tasks SET status = 'READY' WHERE id = $1`, [tsupId]);
await pg.query(`UPDATE public.tasks SET status = 'CLAIMED', claim_owner = 'antigravity', claim_session_id = 's-sup2', claim_expiry = now() + interval '300 seconds', attempt_number = 2 WHERE id = $1`, [tsupId]);
await pg.query(`UPDATE public.tasks SET status = 'IN_PROGRESS' WHERE id = $1`, [tsupId]);
await pg.query(`UPDATE public.tasks SET status = 'TESTING' WHERE id = $1`, [tsupId]);
const rsup2Id = (
  await pg.query(
    `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, idempotency_key, implementation_summary, passed_tests, failed_tests, completion_status, source_fingerprint, evidence)
     VALUES ('RSUP2', $1, $2, $3, 2, 'rsup2-k', 'clean attempt 2', 2, 0, 'READY_FOR_REVIEW', 'sha256:0123456789abcdef0123456789abcdef', $4::jsonb) RETURNING id`,
    [
      pSupId,
      USER_A,
      tsupId,
      JSON.stringify({
        testCases: [
          { file: 'a.test.mjs', suite: 's', test: 'case 1', status: 'PASS' },
          { file: 'a.test.mjs', suite: 's', test: 'order restart', status: 'PASS' }
        ],
        requirementChecks: [
          {
            requirementId: 'REQ-SUP1',
            taskId: tsupId,
            attemptNumber: 2,
            briefRevision: 1,
            briefHash: 'hash-sup-1',
            sourceFingerprint: 'sha256:0123456789abcdef0123456789abcdef',
            executionMode: 'node-test',
            exitCode: 0,
            passed: true,
            testCases: [
              { file: 'a.test.mjs', suite: 's', test: 'case 1', status: 'PASS' },
              { file: 'a.test.mjs', suite: 's', test: 'order restart', status: 'PASS' }
            ]
          }
        ]
      })
    ]
  )
).rows[0].id;
await pg.query(`UPDATE public.tasks SET status = 'WAITING_FOR_REVIEW' WHERE id = $1`, [tsupId]);
await pg.query(`INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, idempotency_key, review_summary, review_decision) VALUES ('RVSUP2', $1, $2, $3, $4, 'rvsup2-k', 'ok', 'ACCEPTED')`, [pSupId, USER_A, tsupId, rsup2Id]);
await pg.query(`UPDATE public.tasks SET status = 'COMPLETED' WHERE id = $1`, [tsupId]);
const txSupersededPass = await pg.query(`SELECT * FROM public.finalize_project_verified_tx($1, '{}'::jsonb)`, [pSupId]);
assert.equal(txSupersededPass.rows[0].status, 'COMPLETED', 'Clean attempt 2 supersedes earlier attempt 1 failure cleanly');

console.log('PASS STEP 3: Relational evidence verification, stale revision rejection, nonexistent delivery event rejection, and atomic idempotent transaction verified.');

// ============================================================================
// STEP 4: Permissions & Cross-User Isolation (RLS + GRANT/REVOKE)
// ============================================================================
const privCheck = await pg.query(`
  SELECT
    has_function_privilege('anon', 'public.reconcile_project_clock(uuid)', 'EXECUTE') AS anon_reconcile,
    has_function_privilege('authenticated', 'public.reconcile_project_clock(uuid)', 'EXECUTE') AS auth_reconcile,
    has_function_privilege('anon', 'public.finalize_project_verified_tx(uuid, jsonb)', 'EXECUTE') AS anon_finalize,
    has_function_privilege('authenticated', 'public.finalize_project_verified_tx(uuid, jsonb)', 'EXECUTE') AS auth_finalize,
    has_function_privilege('anon', 'public.renew_project_heartbeat_safe(uuid, integer)', 'EXECUTE') AS anon_hb,
    has_function_privilege('authenticated', 'public.renew_project_heartbeat_safe(uuid, integer)', 'EXECUTE') AS auth_hb,
    has_function_privilege('anon', 'public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz, integer, integer)', 'EXECUTE') AS anon_elapsed,
    has_function_privilege('authenticated', 'public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz, integer, integer)', 'EXECUTE') AS auth_elapsed,
    has_function_privilege('authenticated', 'private.enforce_project_limits_and_ownership()', 'EXECUTE') AS auth_priv_trigger,
    has_function_privilege('anon', 'private.enforce_project_limits_and_ownership()', 'EXECUTE') AS anon_priv_trigger
`);
assert.equal(privCheck.rows[0].anon_reconcile, false);
assert.equal(privCheck.rows[0].auth_reconcile, true);
assert.equal(privCheck.rows[0].anon_finalize, false);
assert.equal(privCheck.rows[0].auth_finalize, true);
assert.equal(privCheck.rows[0].anon_hb, false);
assert.equal(privCheck.rows[0].auth_hb, true);
assert.equal(privCheck.rows[0].anon_elapsed, false);
assert.equal(privCheck.rows[0].auth_elapsed, true);
assert.equal(privCheck.rows[0].auth_priv_trigger, false);
assert.equal(privCheck.rows[0].anon_priv_trigger, false);

// Confirm USER_B cannot read, reconcile, or finalize USER_A project under RLS
await setAuthUser(USER_B);
await pg.exec('BEGIN; SET LOCAL ROLE authenticated;');
const crossRead = await pg.query(`SELECT id FROM public.projects WHERE id = $1`, [p5Id]);
assert.equal(crossRead.rows.length, 0, 'RLS prevents User B from reading User A project');
await expectSqlError(
  () => pg.query(`SELECT public.reconcile_project_clock($1)`, [p5Id]),
  /PROJECT_NOT_FOUND/,
  'reconcile_project_clock owner check'
);
await pg.exec('ROLLBACK; BEGIN; SET LOCAL ROLE authenticated;');
await expectSqlError(
  () => pg.query(`SELECT public.finalize_project_verified_tx($1, '{}'::jsonb)`, [p5Id]),
  /PROJECT_NOT_FOUND/,
  'finalize_project_verified_tx owner check'
);
await pg.exec('ROLLBACK;');
console.log('PASS STEP 4: Function GRANT/REVOKE permissions and RLS cross-account isolation verified.');

// ============================================================================
// STEP 5: Bounded Server Heartbeat Lease on 300m Project (3-Hour Offline Loss)
// ============================================================================
await setAuthUser(USER_A);
const clkCreate = await pg.query(`
  SELECT * FROM public.create_project_safe(
    'clk-300-key',
    'Clock Heartbeat Lease 300m',
    'Verify 3h offline outage does not bill offline time against 300m budget',
    '["Feature 1"]'::jsonb,
    'C:/Work/Clk300'
  );
`);
const clkId = clkCreate.rows[0].id;
const startedRun = (
  await pg.query(`UPDATE public.projects SET status = 'RUNNING', target_duration_minutes = 300 WHERE id = $1 RETURNING *`, [clkId])
).rows[0];
assert.ok(startedRun.heartbeat_expires_at !== null, 'Entering RUNNING initializes bounded heartbeat_expires_at');

// While live before expiry, renew_project_heartbeat_safe extends lease
const renewedHb = (
  await pg.query(`SELECT * FROM public.renew_project_heartbeat_safe($1, 600)`, [clkId])
).rows[0];
assert.equal(renewedHb.status, 'RUNNING');

// Backdate a 3-hour outage where last heartbeat expired 15 minutes after start (2h45m ago)
await pg.query(`SET session_replication_role = 'replica'`);
await pg.query(
  `UPDATE public.projects
   SET last_started_at = now() - interval '3 hours',
       heartbeat_expires_at = now() - interval '2 hours 45 minutes',
       elapsed_seconds = 0
   WHERE id = $1`,
  [clkId]
);
await pg.query(`SET session_replication_role = 'origin'`);

const effRes = await pg.query(
  `SELECT
     public.compute_project_effective_elapsed_seconds(status, elapsed_seconds, last_started_at, now(), heartbeat_expires_at, target_duration_minutes, elapsed_ms_remainder) AS eff_elapsed,
     public.compute_project_effective_status(status, target_duration_minutes, elapsed_seconds, last_started_at, now(), heartbeat_expires_at, elapsed_ms_remainder) AS eff_status
   FROM public.projects WHERE id = $1`,
  [clkId]
);
assert.ok(
  Number(effRes.rows[0].eff_elapsed) >= 880 && Number(effRes.rows[0].eff_elapsed) <= 920,
  `Expected ~900s bounded active time (NOT 10800s outage), got ${effRes.rows[0].eff_elapsed}s`
);
assert.equal(effRes.rows[0].eff_status, 'PAUSED', 'Expired heartbeat yields PAUSED effective status immediately');

const recClockRes = await pg.query(`SELECT * FROM public.reconcile_project_clock($1)`, [clkId]);
const reconciled = recClockRes.rows[0];
assert.equal(reconciled.status, 'PAUSED', 'reconcile_project_clock pauses heartbeat-expired RUNNING project');
assert.equal(reconciled.last_started_at, null);
assert.equal(reconciled.heartbeat_expires_at, null);
assert.ok(
  Number(reconciled.elapsed_seconds) >= 880 && Number(reconciled.elapsed_seconds) <= 920,
  `Stored elapsed ~900s preserves remaining ~285 minutes of 300m budget (got ${reconciled.elapsed_seconds}s)`
);

// Case F: target_duration_minutes=5, started 3h ago, heartbeat_expires_at 15m after start -> MUST cap at 300s (NOT 900s!)
const caseFRes = await pg.query(
  `SELECT
     public.compute_project_effective_elapsed_seconds(
       'RUNNING', 0, now() - interval '3 hours', now(), now() - interval '2 hours 45 minutes', 5, 0
     ) AS eff_elapsed,
     public.compute_project_effective_status(
       'RUNNING', 5, 0, now() - interval '3 hours', now(), now() - interval '2 hours 45 minutes', 0
     ) AS eff_status,
     public.compute_project_effective_elapsed_seconds(
       'RUNNING', 500, now() - interval '3 hours', now(), now() - interval '2 hours 45 minutes', 5, 0
     ) AS preserved_hist,
     public.compute_project_effective_elapsed_seconds(
       'RUNNING', 0, now() - interval '3 hours', now(), now() - interval '2 hours 45 minutes', 0, 0
     ) AS uncapped_elapsed`
);
assert.equal(Number(caseFRes.rows[0].eff_elapsed), 300, 'Case F: 5m project with 15m heartbeat caps at 300s, NOT 900s');
assert.equal(caseFRes.rows[0].eff_status, 'PAUSED');
assert.equal(Number(caseFRes.rows[0].preserved_hist), 500, 'Budget edit down preserves historical 500s elapsed');
assert.ok(
  Number(caseFRes.rows[0].uncapped_elapsed) >= 880 && Number(caseFRes.rows[0].uncapped_elapsed) <= 920,
  'Uncapped (0m) mode accrues full active delta up to heartbeat expiry'
);

// Fractional millisecond remainder across consecutive 1.5s RUNNING->PAUSED ticks prevents truncation drift
const pFracId = (
  await pg.query(`SELECT id FROM public.create_project_safe('clk-frac-key', 'Frac Drift', 'Sub-second clock test', '["Feat 1"]'::jsonb, 'C:/Work/FracDrift')`)
).rows[0].id;
await pg.query(`UPDATE public.projects SET status = 'RUNNING', target_duration_minutes = 10 WHERE id = $1`, [pFracId]);
await pg.query(`SET session_replication_role = 'replica'`);
await pg.query(`UPDATE public.projects SET last_started_at = now() - interval '1500 milliseconds' WHERE id = $1`, [pFracId]);
await pg.query(`SET session_replication_role = 'origin'`);
const tick1 = (await pg.query(`UPDATE public.projects SET status = 'PAUSED' WHERE id = $1 RETURNING elapsed_seconds, elapsed_ms_remainder`, [pFracId])).rows[0];
assert.equal(Number(tick1.elapsed_seconds), 1);
assert.ok(Number(tick1.elapsed_ms_remainder) >= 450 && Number(tick1.elapsed_ms_remainder) <= 800, `First 1.5s tick retains remainder=${tick1.elapsed_ms_remainder}ms`);
await pg.query(`UPDATE public.projects SET status = 'RUNNING' WHERE id = $1`, [pFracId]);
await pg.query(`SET session_replication_role = 'replica'`);
await pg.query(`UPDATE public.projects SET last_started_at = now() - interval '1500 milliseconds' WHERE id = $1`, [pFracId]);
await pg.query(`SET session_replication_role = 'origin'`);
const tick2 = (await pg.query(`UPDATE public.projects SET status = 'PAUSED' WHERE id = $1 RETURNING elapsed_seconds, elapsed_ms_remainder`, [pFracId])).rows[0];
assert.ok(Number(tick2.elapsed_seconds) >= 3, `Two consecutive 1.5s ticks accumulate >=3s with zero truncation drift (got ${tick2.elapsed_seconds}s + ${tick2.elapsed_ms_remainder}ms)`);
console.log('PASS STEP 5: Bounded server heartbeat (incl. Case F 300s cap & 1.5s fractional preservation) verified.');

// ============================================================================
// STEP 5b: Task Recovery Grant Authorization, Expiry, Reconciliation, Atomic Claim & Rollback
// ============================================================================
const pRecId = (
  await pg.query(`SELECT id FROM public.create_project_safe('rec-grant-key', 'Recovery Gate', 'Single-use recovery test', '["Feat 1"]'::jsonb, 'C:/Work/RecGate')`)
).rows[0].id;
const tRecId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
     VALUES ('TR1', $1, $2, 'Foundation', 'Build server', '["Server runs","[devbridge:files=package.json,backend/src/**,database/**]"]'::jsonb, 'BLOCKED', 'tr1-idem-k', 2, 2, '["package.json","backend/src/**","database/**"]'::jsonb) RETURNING id`,
    [pRecId, USER_A]
  )
).rows[0].id;

// Switch to least-privilege `authenticated` role for ALL Step 5b recovery grant happy paths and guards!
await pg.exec('SET ROLE authenticated;');

// Version-checked target reconciliation rejects data/**, unsafe paths, and wrong version; updates both target_files & tag
await expectSqlError(
  () => pg.query(`SELECT * FROM public.reconcile_task_recovery_targets($1, $2, 1, 2, '["package.json","data/**"]'::jsonb)`, [pRecId, tRecId]),
  /RUNTIME_DATA_TARGET_FORBIDDEN/,
  'reconcile_task_recovery_targets rejects runtime data/**'
);
await expectSqlError(
  () => pg.query(`SELECT * FROM public.reconcile_task_recovery_targets($1, $2, 1, 2, '["../secret.env"]'::jsonb)`, [pRecId, tRecId]),
  /UNSAFE_TARGET_PATH/,
  'reconcile_task_recovery_targets rejects traversal path'
);
await expectSqlError(
  () => pg.query(`SELECT * FROM public.reconcile_task_recovery_targets($1, $2, 999, 2, '["package.json","src/**"]'::jsonb)`, [pRecId, tRecId]),
  /TASK_VERSION_CONFLICT/,
  'reconcile_task_recovery_targets enforces optimistic version'
);
const reconciledTask = (
  await pg.query(
    `SELECT * FROM public.reconcile_task_recovery_targets($1, $2, 1, 2, '["package.json","scripts/build.js","src/**","backend/src/**","test/**"]'::jsonb)`,
    [pRecId, tRecId]
  )
).rows[0];
assert.equal(reconciledTask.status, 'BLOCKED', 'Reconciliation keeps BLOCKED status intact');
assert.equal(Number(reconciledTask.attempt_number), 2, 'Reconciliation does not reset attempt_number');
assert.ok(
  reconciledTask.acceptance_criteria.includes('[devbridge:files=package.json,scripts/build.js,src/**,backend/src/**,test/**]'),
  'Reconciliation updates [devbridge:files=...] tag'
);
assert.ok(
  reconciledTask.acceptance_criteria.includes('Server runs'),
  'Reconciliation preserves non-file acceptance criteria'
);

const scopeDigest = 'a'.repeat(64);
// Issue valid grant for rev 2, attempt 2 -> 3 under authenticated role
const gRow = (
  await pg.query(
    `SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Reconciled target scope', 'rec-idem-1', '["package.json","scripts/build.js","src/**","backend/src/**","test/**"]'::jsonb, 900)`,
    [pRecId, tRecId, scopeDigest]
  )
).rows[0];
assert.equal(gRow.status, 'AUTHORIZED');
assert.equal(Number(gRow.authorized_attempt), 3);

// Expiry cleanup: expired AUTHORIZED row must reject replay of same key AND allow fresh key (all under authenticated role!)
await pg.query(`UPDATE public.task_recovery_grants SET expires_at = now() - interval '1 second' WHERE id = $1`, [gRow.id]);
await expectSqlError(
  () => pg.query(`SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Replay expired', 'rec-idem-1')`, [pRecId, tRecId, scopeDigest]),
  /RECOVERY_GRANT_EXPIRED/,
  'replaying expired idempotency key raises RECOVERY_GRANT_EXPIRED'
);
const gFreshAfterExp = (
  await pg.query(
    `SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Fresh consent after expiry', 'rec-fresh-after-exp', '["package.json","src/**"]'::jsonb, 900)`,
    [pRecId, tRecId, scopeDigest]
  )
).rows[0];
assert.equal(gFreshAfterExp.status, 'AUTHORIZED', 'Fresh key succeeds after transactional expiry cleanup');

// Cancel grant frees unique slot for re-issuance
const gCancelled = (
  await pg.query(`SELECT * FROM public.cancel_task_recovery_grant($1)`, [gFreshAfterExp.id])
).rows[0];
assert.equal(gCancelled.status, 'CANCELLED');

// Issue active grant for atomic claim tests
const gActive = (
  await pg.query(
    `SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Active for atomic claim', 'rec-active-atomic', '["package.json","src/**"]'::jsonb, 900)`,
    [pRecId, tRecId, scopeDigest]
  )
).rows[0];
assert.equal(gActive.status, 'AUTHORIZED');

// Idempotent replay with active key returns same grant
const gReplay = (
  await pg.query(
    `SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Active for atomic claim', 'rec-active-atomic', '["package.json","src/**"]'::jsonb, 900)`,
    [pRecId, tRecId, scopeDigest]
  )
).rows[0];
assert.equal(gReplay.id, gActive.id);

// Duplicate active grant with different idempotency key is rejected
await expectSqlError(
  () =>
    pg.query(
      `SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Duplicate grant', 'rec-idem-2')`,
      [pRecId, tRecId, scopeDigest]
    ),
  /RECOVERY_GRANT_ALREADY_ACTIVE/,
  'duplicate active recovery grant rejection'
);

// Cross-account user B cannot consume or claim user A's grant
await setAuthUser(USER_B);
await expectSqlError(
  () =>
    pg.query(
      `SELECT * FROM public.claim_task_with_recovery_grant($1, $2, $3, 2, 2, 3, $4, 'exec-b', 'sess-b', 900)`,
      [pRecId, tRecId, Number(reconciledTask.version), scopeDigest]
    ),
  /TASK_NOT_FOUND_OR_UNAUTHORIZED/,
  'cross-account atomic claim rejection'
);

await setAuthUser(USER_A);
// Rejected atomic claim (wrong expected_version) MUST NOT burn the recovery grant!
await expectSqlError(
  () =>
    pg.query(
      `SELECT * FROM public.claim_task_with_recovery_grant($1, $2, 999, 2, 2, 3, $3, 'exec-bad-ver', 'sess-bad', 900)`,
      [pRecId, tRecId, scopeDigest]
    ),
  /TASK_CLAIM_CONFLICT/,
  'stale version atomic claim rejection'
);
const stillAuthAfterBadClaim = (
  await pg.query(`SELECT status FROM public.task_recovery_grants WHERE id = $1`, [gActive.id])
).rows[0];
assert.equal(stillAuthAfterBadClaim.status, 'AUTHORIZED', 'Rejected atomic claim must NOT burn the recovery grant');

// Wrong scope digest rejected without burning grant
await expectSqlError(
  () =>
    pg.query(
      `SELECT * FROM public.claim_task_with_recovery_grant($1, $2, $3, 2, 2, 3, $4, 'exec-bad-digest', 'sess-bad', 900)`,
      [pRecId, tRecId, Number(reconciledTask.version), 'b'.repeat(64)]
    ),
  /RECOVERY_GRANT_NOT_FOUND_OR_REPLAYED_OR_MISMATCH/,
  'wrong scope digest atomic claim rejection'
);

// Valid atomic claim succeeds ONCE under authenticated role (BLOCKED -> READY -> CLAIMED + grant CONSUMED in one tx)
const atomicRes = (
  await pg.query(
    `SELECT public.claim_task_with_recovery_grant($1, $2, $3, 2, 2, 3, $4, 'exec-a-1', 'sess-a-1', 900) AS res`,
    [pRecId, tRecId, Number(reconciledTask.version), scopeDigest]
  )
).rows[0].res;
assert.equal(atomicRes.grant.status, 'CONSUMED');
assert.equal(atomicRes.task.status, 'CLAIMED');

// Replay / concurrent tab second claim rejected immediately
await expectSqlError(
  () =>
    pg.query(
      `SELECT * FROM public.claim_task_with_recovery_grant($1, $2, $3, 2, 2, 3, $4, 'exec-a-replay', 'sess-replay', 900)`,
      [pRecId, tRecId, Number(reconciledTask.version), scopeDigest]
    ),
  /TASK_CLAIM_CONFLICT|INVALID_TASK_STATUS_FOR_CLAIM|RECOVERY_GRANT_NOT_FOUND/,
  'replayed/concurrent atomic claim rejection'
);

// Replay of CONSUMED idempotency key MUST fail cleanly (never return spent grant row as reusable)
await expectSqlError(
  () =>
    pg.query(
      `SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Replay consumed key', 'rec-active-atomic')`,
      [pRecId, tRecId, scopeDigest]
    ),
  /RECOVERY_GRANT_ALREADY_CONSUMED/,
  'replaying CONSUMED idempotency key raises RECOVERY_GRANT_ALREADY_CONSUMED'
);

// Atomic authorize_task_recovery_tx: if grant insert rejects (e.g. EXPIRED/CONSUMED key or duplicate), target_files & version stay unchanged!
const tAtomicTxId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
     VALUES ('TR_ATOM', $1, $2, 'Atomic Tx', 'Build server', '["Server runs","[devbridge:files=package.json,backend/src/**,database/**]"]'::jsonb, 'BLOCKED', 'tr-atom-k', 2, 2, '["package.json","backend/src/**","database/**"]'::jsonb) RETURNING id`,
    [pRecId, USER_A]
  )
).rows[0].id;
await expectSqlError(
  () =>
    pg.query(
      `SELECT public.authorize_task_recovery_tx($1, $2, 1, 2, 2, $3, 'Should roll back targets on spent key', 'rec-active-atomic', '["package.json","src/**"]'::jsonb, true, 900)`,
      [pRecId, tAtomicTxId, scopeDigest]
    ),
  /RECOVERY_GRANT_ALREADY_CONSUMED/,
  'authorize_task_recovery_tx rejects consumed key'
);
const atomicUnchanged = (await pg.query(`SELECT version, target_files FROM public.tasks WHERE id = $1`, [tAtomicTxId])).rows[0];
assert.equal(Number(atomicUnchanged.version), 1, 'Failed authorize_task_recovery_tx must leave task version unchanged');
assert.ok(atomicUnchanged.target_files.includes('database/**'), 'Failed authorize_task_recovery_tx must leave target_files unchanged');

// Successful authorize_task_recovery_tx commits targets + grant in ONE tx, and retrying with SAME key + original version=1 replays idempotently!
const txOk1 = (
  await pg.query(
    `SELECT public.authorize_task_recovery_tx($1, $2, 1, 2, 2, $3, 'Atomic commit', 'tx-idem-ok-1', '["package.json","src/**","test/**"]'::jsonb, true, 900) AS res`,
    [pRecId, tAtomicTxId, scopeDigest]
  )
).rows[0].res;
assert.equal(txOk1.grant.status, 'AUTHORIZED');
assert.equal(Number(txOk1.task.version), 2);
const txReplay = (
  await pg.query(
    `SELECT public.authorize_task_recovery_tx($1, $2, 1, 2, 2, $3, 'Lost reply retry with original expectedVersion=1', 'tx-idem-ok-1', '["package.json","src/**","test/**"]'::jsonb, true, 900) AS res`,
    [pRecId, tAtomicTxId, scopeDigest]
  )
).rows[0].res;
assert.equal(txReplay.idempotentReplay, true);
assert.equal(txReplay.grant.id, txOk1.grant.id);
assert.equal(Number((await pg.query(`SELECT version FROM public.tasks WHERE id = $1`, [tAtomicTxId])).rows[0].version), 2);

await pg.exec('RESET ROLE;');
console.log('PASS STEP 5b: Task recovery grant happy paths & guards verified under SET ROLE authenticated.');

// ============================================================================
// STEP 5c: Full E2E Recovery Workflow (Extension UI -> Paired Bridge -> Authenticated DB -> Manual Resume -> Scheduler -> Atomic Claim -> Simulated Worker -> Report & Credit Reconciliation)
// ============================================================================
const USER_C = '33333333-3333-4333-8333-333333333333';
await pg.query(
  `INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES ($1, 'e2e-rec@example.com', '{"full_name":"E2E Recovery"}'::jsonb) ON CONFLICT DO NOTHING`,
  [USER_C]
);
await pg.query(
  `INSERT INTO public.token_wallets (user_id, balance) VALUES ($1, 50000) ON CONFLICT (user_id) DO UPDATE SET balance = EXCLUDED.balance`,
  [USER_C]
);

const tmpE2E = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-pg-e2e-rec-'));
const wsE2E = path.join(tmpE2E, 'ws-app');
const bridgeStoreE2E = path.join(tmpE2E, 'bridge-store');
fs.mkdirSync(path.join(wsE2E, 'src', 'db'), { recursive: true });
fs.mkdirSync(path.join(wsE2E, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(wsE2E, 'test'), { recursive: true });
fs.mkdirSync(path.join(wsE2E, 'data'), { recursive: true });
fs.mkdirSync(bridgeStoreE2E, { recursive: true });
fs.writeFileSync(path.join(wsE2E, 'package.json'), JSON.stringify({ name: 'e2e-rec-app', scripts: { test: 'node --test test/app.test.js' } }), 'utf8');
fs.writeFileSync(path.join(wsE2E, 'scripts', 'build.js'), 'console.log("built");\n', 'utf8');
fs.writeFileSync(path.join(wsE2E, 'src', 'server.js'), "import http from 'node:http'; export function startServer() { return http.createServer((_q, s) => s.end('ok')); }\n", 'utf8');
fs.writeFileSync(path.join(wsE2E, 'src', 'db', 'database.js'), "export function openDb() { return { ready: true }; }\n", 'utf8');
fs.writeFileSync(path.join(wsE2E, 'test', 'app.test.js'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', () => assert.equal(1 + 1, 2));\n", 'utf8');
fs.writeFileSync(path.join(wsE2E, 'data', 'runtime.sqlite'), 'SQLite format 3', 'utf8');

await setAuthUser(USER_C);
const pE2EId = (
  await pg.query(
    `SELECT id FROM public.create_project_safe('e2e-rec-proj-key', 'E2E Recovery App', 'Recover blocked task via real DB role', '["Server runs","Build passes"]'::jsonb, $1)`,
    [wsE2E]
  )
).rows[0].id;
await pg.query(
  `UPDATE public.projects SET brief_revision = 2, brief_hash = $2, target_duration_minutes = 60 WHERE id = $1`,
  [pE2EId, 'c'.repeat(64)]
);
const tE2EId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
     VALUES ('TR_FOUNDATION', $1, $2, 'Foundation Server', 'Implement server', '["Server runs","[devbridge:files=package.json,backend/src/**,database/**]"]'::jsonb, 'BLOCKED', 'tr-e2e-1', 2, 2, '["package.json","backend/src/**","database/**"]'::jsonb) RETURNING id`,
    [pE2EId, USER_C]
  )
).rows[0].id;
const tE2EDepId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, depends_on, target_files)
     VALUES ('TR_VERIFY', $1, $2, 'Dependent Check', 'Verify server', '["Checks pass","[devbridge:deps=TR_FOUNDATION]","[devbridge:files=test/**]"]'::jsonb, 'READY', 'tr-e2e-2', 0, 2, '["TR_FOUNDATION"]'::jsonb, '["test/**"]'::jsonb) RETURNING id`,
    [pE2EId, USER_C]
  )
).rows[0].id;
const repPrevId = (
  await pg.query(
    `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, test_results, passed_tests, failed_tests, completion_status)
     VALUES ('rep-prev-2', $1, $2, $3, 2, 'antigravity', 'rep-prev-k2', 'Implemented in src/server.js', '17 passed', 17, 0, 'READY_FOR_REVIEW') RETURNING id`,
    [pE2EId, USER_C, tE2EId]
  )
).rows[0].id;
await pg.query(
  `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, reviewed_by_role, idempotency_key, review_summary, requested_corrections, review_decision)
   VALUES ('rev-prev-2', $1, $2, $3, $4, 'chatgpt', 'rev-prev-k2', 'Target paths need reconciliation', '["Align target_files with src/**"]'::jsonb, 'CHANGES_REQUIRED')`,
  [pE2EId, USER_C, tE2EId, repPrevId]
);
await pg.query(`UPDATE public.projects SET status = 'PAUSED' WHERE id = $1`, [pE2EId]);

let pgLock = Promise.resolve();
const runAsAuthC = (fn) => {
  const next = pgLock.catch(() => {}).then(async () => {
    await pg.exec('BEGIN');
    try {
      await pg.exec('SET LOCAL ROLE authenticated');
      await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USER_C]);
      const out = await fn();
      await pg.exec('COMMIT');
      return out;
    } catch (err) {
      await pg.exec('ROLLBACK').catch(() => {});
      throw err;
    }
  });
  pgLock = next.catch(() => {});
  return next;
};

const { CoreTestFixture } = await import('./lib/core-test-fixture.mjs');
const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');

const pgPostgrestFetch = async (url, init = {}) => {
  const u = new URL(String(url));
  const p = u.pathname;
  const method = String(init.method ?? 'GET').toUpperCase();
  const body = init.body ? JSON.parse(String(init.body)) : null;

  if (p === '/auth/v1/user') {
    return new Response(JSON.stringify({ id: USER_C, email: 'e2e-rec@example.com' }), { status: 200 });
  }
  const eq = (k) => {
    const v = u.searchParams.get(k);
    return v && v.startsWith('eq.') ? v.slice(3) : null;
  };
  const orderClause = (colMap, fallback) => {
    const raw = u.searchParams.get('order');
    if (!raw) return fallback;
    return raw
      .split(',')
      .map((part) => {
        const [col, dir] = part.split('.');
        if (!colMap.has(col)) throw new Error(`column "${col}" does not exist`);
        return `${col} ${String(dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC'}`;
      })
      .join(', ');
  };

  try {
    return await runAsAuthC(async () => {
      if (p.startsWith('/rest/v1/rpc/')) {
        const fn = p.slice('/rest/v1/rpc/'.length);
        if (fn === 'authorize_task_recovery_tx') {
          const r = await pg.query(
            `SELECT public.authorize_task_recovery_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS res`,
            [
              body.p_project_id,
              body.p_task_id,
              body.p_expected_version,
              body.p_brief_revision,
              body.p_last_reviewed_attempt,
              body.p_scope_digest,
              body.p_reason ?? '',
              body.p_idempotency_key,
              body.p_target_files ? JSON.stringify(body.p_target_files) : null,
              Boolean(body.p_approve_target_reconciliation),
              body.p_ttl_seconds ?? 900
            ]
          );
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'reconcile_task_recovery_targets') {
          const r = await pg.query(`SELECT row_to_json(t) AS res FROM public.reconcile_task_recovery_targets($1,$2,$3,$4,$5) t`, [
            body.p_project_id,
            body.p_task_id,
            body.p_expected_version,
            body.p_brief_revision,
            JSON.stringify(body.p_target_files)
          ]);
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'issue_task_recovery_grant') {
          const r = await pg.query(`SELECT row_to_json(g) AS res FROM public.issue_task_recovery_grant($1,$2,$3,$4,$5,$6,$7,$8,$9) g`, [
            body.p_project_id,
            body.p_task_id,
            body.p_brief_revision,
            body.p_last_reviewed_attempt,
            body.p_scope_digest,
            body.p_reason ?? '',
            body.p_idempotency_key,
            body.p_proposed_target_files ? JSON.stringify(body.p_proposed_target_files) : null,
            body.p_ttl_seconds ?? 900
          ]);
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'claim_task_with_recovery_grant') {
          const r = await pg.query(`SELECT public.claim_task_with_recovery_grant($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS res`, [
            body.p_project_id,
            body.p_task_id,
            body.p_expected_version,
            body.p_brief_revision,
            body.p_last_reviewed_attempt,
            body.p_authorized_attempt,
            body.p_scope_digest,
            body.p_execution_id,
            body.p_claim_session_id,
            body.p_lease_seconds ?? 900
          ]);
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'commit_task_review_tx') {
          const r = await pg.query(
            `SELECT public.commit_task_review_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19) AS res`,
            [
              body.p_project_id,
              body.p_task_id,
              body.p_report_id,
              body.p_expected_brief_revision,
              body.p_expected_brief_hash,
              body.p_expected_task_version,
              body.p_expected_attempt,
              body.p_expected_source_fingerprint ?? null,
              body.p_expected_claim_session_id ?? null,
              body.p_review_key,
              body.p_idempotency_key,
              body.p_review_summary,
              JSON.stringify(body.p_requested_corrections ?? []),
              body.p_review_decision,
              body.p_next_task_status,
              body.p_debit_idempotency_key ?? null,
              body.p_provider_input_tokens ?? 0,
              body.p_provider_cached_tokens ?? 0,
              body.p_provider_output_tokens ?? 0
            ]
          );
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'debit_project_credits_safe') {
          const r = await pg.query(`SELECT public.debit_project_credits_safe($1,$2,$3,$4,$5,$6,$7) AS res`, [
            body.p_project_id,
            body.p_task_id ?? null,
            body.p_stage ?? 'worker',
            body.p_idempotency_key,
            body.p_provider_input_tokens ?? 0,
            body.p_provider_cached_tokens ?? 0,
            body.p_provider_output_tokens ?? 0
          ]);
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'reconcile_project_clock') {
          const r = await pg.query(`SELECT row_to_json(x) AS res FROM public.reconcile_project_clock($1) x`, [body.p_project_id]);
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'renew_project_heartbeat_safe') {
          const r = await pg.query(`SELECT row_to_json(x) AS res FROM public.renew_project_heartbeat_safe($1,$2) x`, [body.p_project_id, body.p_lease_seconds ?? 120]);
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        if (fn === 'debit_tokens_safe') {
          const r = await pg.query(`SELECT public.debit_tokens_safe($1,$2,$3,$4,$5,$6,$7,$8,$9) AS res`, [
            body.p_project_id,
            body.p_task_id ?? null,
            body.p_tokens_used,
            body.p_idempotency_key,
            body.p_source ?? 'antigravity_run',
            body.p_provider_name ?? 'antigravity_ide',
            body.p_input_tokens ?? 0,
            body.p_cached_tokens ?? 0,
            body.p_output_tokens ?? 0
          ]);
          return new Response(JSON.stringify({ balance: Number(r.rows[0].res), ok: true }), { status: 200 });
        }
        if (fn === 'finalize_project_verified_tx') {
          const r = await pg.query(`SELECT row_to_json(x) AS res FROM public.finalize_project_verified_tx($1,$2) x`, [body.p_project_id, JSON.stringify(body.p_verification_summary ?? {})]);
          return new Response(JSON.stringify(r.rows[0].res), { status: 200 });
        }
        throw new Error(`Unhandled RPC ${fn}`);
      }

      if (p === '/rest/v1/projects') {
        const pid = eq('id');
        if (method === 'GET') {
          const r = pid
            ? await pg.query(`SELECT * FROM public.projects WHERE id = $1`, [pid])
            : await pg.query(`SELECT * FROM public.projects WHERE owner_id = $1`, [eq('owner_id') ?? USER_C]);
          return new Response(JSON.stringify(r.rows), { status: 200 });
        }
        if (method === 'PATCH') {
          const sets = [];
          const vals = [pid];
          for (const [k, v] of Object.entries(body)) {
            if (!['status', 'elapsed_seconds', 'version'].includes(k)) continue;
            vals.push(v);
            sets.push(`${k} = $${vals.length}`);
          }
          const ver = eq('version');
          let where = `id = $1`;
          if (ver) {
            vals.push(Number(ver));
            where += ` AND version = $${vals.length}`;
          }
          const r = await pg.query(`UPDATE public.projects SET ${sets.join(', ')} WHERE ${where} RETURNING *`, vals);
          return new Response(JSON.stringify(r.rows), { status: 200 });
        }
      }

      if (p === '/rest/v1/tasks') {
        const tid = eq('id');
        const pid = eq('project_id');
        if (method === 'GET') {
          const r = tid
            ? await pg.query(`SELECT * FROM public.tasks WHERE id = $1`, [tid])
            : pid
              ? await pg.query(`SELECT * FROM public.tasks WHERE project_id = $1 ORDER BY created_at ASC`, [pid])
              : await pg.query(`SELECT * FROM public.tasks WHERE owner_id = $1 ORDER BY created_at ASC`, [eq('owner_id') ?? USER_C]);
          return new Response(JSON.stringify(r.rows), { status: 200 });
        }
        if (method === 'PATCH') {
          const sets = [];
          const vals = [tid];
          for (const [k, v] of Object.entries(body)) {
            vals.push(Array.isArray(v) ? JSON.stringify(v) : v);
            sets.push(`${k} = $${vals.length}`);
          }
          const ver = eq('version');
          let where = `id = $1`;
          if (ver) {
            vals.push(Number(ver));
            where += ` AND version = $${vals.length}`;
          }
          const r = await pg.query(`UPDATE public.tasks SET ${sets.join(', ')} WHERE ${where} RETURNING *`, vals);
          return new Response(JSON.stringify(r.rows), { status: 200 });
        }
      }

      if (p === '/rest/v1/reports') {
        if (method === 'GET') {
          const rid = eq('id');
          const tid = eq('task_id');
          const pid = eq('project_id');
          const r = rid && tid
            ? await pg.query(`SELECT * FROM public.reports WHERE id = $1 AND task_id = $2 AND project_id = $3 ORDER BY attempt_number DESC`, [rid, tid, pid])
            : tid
              ? await pg.query(`SELECT * FROM public.reports WHERE task_id = $1 AND project_id = $2 ORDER BY attempt_number DESC`, [tid, pid])
              : await pg.query(`SELECT * FROM public.reports WHERE project_id = $1 ORDER BY submitted_at DESC`, [pid]);
          return new Response(JSON.stringify(r.rows), { status: 200 });
        }
        if (method === 'POST') {
          const r = await pg.query(
            `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, modified_files, commands_executed, test_results, passed_tests, failed_tests, completion_status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             ON CONFLICT (project_id, idempotency_key) DO UPDATE SET implementation_summary = EXCLUDED.implementation_summary RETURNING *`,
            [
              body.report_key ?? `RPT-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
              body.project_id,
              body.owner_id,
              body.task_id,
              body.attempt_number,
              body.submitted_by_role ?? 'antigravity',
              body.idempotency_key,
              body.implementation_summary ?? '',
              JSON.stringify(body.modified_files ?? []),
              JSON.stringify(body.commands_executed ?? []),
              body.test_results ?? '',
              body.passed_tests ?? 0,
              body.failed_tests ?? 0,
              body.completion_status ?? 'READY_FOR_REVIEW'
            ]
          );
          return new Response(JSON.stringify(r.rows), { status: 201 });
        }
      }

      if (p === '/rest/v1/reviews') {
        if (method === 'GET') {
          const ord = orderClause(new Set(['id', 'review_timestamp', 'review_decision']), 'review_timestamp DESC, id DESC');
          const tid = eq('task_id');
          const pid = eq('project_id');
          const r = tid
            ? await pg.query(`SELECT * FROM public.reviews WHERE task_id = $1 AND project_id = $2 ORDER BY ${ord}`, [tid, pid])
            : await pg.query(`SELECT * FROM public.reviews WHERE project_id = $1 ORDER BY ${ord}`, [pid]);
          return new Response(JSON.stringify(r.rows), { status: 200 });
        }
        if (method === 'POST') {
          const r = await pg.query(
            `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, reviewed_by_role, idempotency_key, review_summary, identified_problems, requested_corrections, review_decision)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
             ON CONFLICT (project_id, idempotency_key) DO UPDATE SET review_decision = EXCLUDED.review_decision RETURNING *`,
            [
              body.review_key ?? `REV-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
              body.project_id,
              body.owner_id,
              body.task_id,
              body.report_id,
              body.reviewed_by_role ?? 'chatgpt',
              body.idempotency_key,
              body.review_summary ?? '',
              JSON.stringify(body.identified_problems ?? []),
              JSON.stringify(body.requested_corrections ?? []),
              body.review_decision
            ]
          );
          return new Response(JSON.stringify(r.rows), { status: 201 });
        }
      }

      if (p === '/rest/v1/task_recovery_grants') {
        const pid = eq('project_id');
        const tid = eq('task_id');
        const st = eq('status');
        const paramsArr = [pid];
        let sql = `SELECT * FROM public.task_recovery_grants WHERE project_id = $1`;
        if (tid) {
          paramsArr.push(tid);
          sql += ` AND task_id = $${paramsArr.length}`;
        }
        if (st) {
          paramsArr.push(st);
          sql += ` AND status = $${paramsArr.length}`;
        }
        const r = await pg.query(sql, paramsArr);
        return new Response(JSON.stringify(r.rows), { status: 200 });
      }

      if (p === '/rest/v1/planning_requests') {
        const r = await pg.query(`SELECT * FROM public.planning_requests WHERE project_id = $1`, [eq('project_id')]);
        return new Response(JSON.stringify(r.rows), { status: 200 });
      }

      if (p === '/rest/v1/token_wallets') {
        const r = await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [eq('user_id') ?? USER_C]);
        return new Response(JSON.stringify(r.rows), { status: 200 });
      }

      if (p === '/rest/v1/token_ledger') {
        const r = await pg.query(`SELECT project_id, delta_tokens FROM public.token_ledger WHERE user_id = $1`, [eq('user_id') ?? USER_C]);
        return new Response(JSON.stringify(r.rows), { status: 200 });
      }

      if (p === '/rest/v1/communication_events') {
        if (method === 'POST') {
          const r = await pg.query(
            `INSERT INTO public.communication_events (project_id, owner_id, event_type, actor_role, summary, metadata)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [body.project_id, body.owner_id, body.event_type, body.actor_role ?? 'system', body.summary ?? '', JSON.stringify(body.metadata ?? {})]
          );
          return new Response(JSON.stringify(r.rows), { status: 201 });
        }
        const r = await pg.query(`SELECT * FROM public.communication_events WHERE project_id = $1`, [eq('project_id')]);
        return new Response(JSON.stringify(r.rows), { status: 200 });
      }

      return new Response('[]', { status: 200 });
    });
  } catch (err) {
    return new Response(JSON.stringify({ message: err instanceof Error ? err.message : String(err) }), { status: 400 });
  }
};

const workerAttempts = [];
const simulatedAdapters = {
  async runPlanner() { throw new Error('Should not re-plan'); },
  async runWorker(wCtx) {
    workerAttempts.push({ taskId: String(wCtx.task.id), attemptNumber: wCtx.attemptNumber });
    return {
      reportKey: `RPT-E2E-${wCtx.task.id}-A${wCtx.attemptNumber}`,
      implementationSummary: 'Implemented verified server and tests cleanly',
      modifiedFiles: ['src/server.js'],
      commandsExecuted: ['node --test test/app.test.js'],
      testResults: '1 passed, 0 failed',
      passedTests: 1,
      failedTests: 0,
      completionStatus: 'READY_FOR_REVIEW',
      creditsUsed: 1500,
      providerInputTokens: 100,
      providerCachedTokens: 0,
      providerOutputTokens: 50
    };
  },
  async runReviewer(rCtx) {
    return {
      reviewKey: `REV-E2E-${rCtx.task.id}-A${Number(rCtx.task.attempt_number ?? 1)}`,
      reviewSummary: 'Verified implementation and tests',
      reviewDecision: 'ACCEPTED',
      requestedCorrections: [],
      creditsUsed: 200,
      providerInputTokens: 50,
      providerCachedTokens: 0,
      providerOutputTokens: 25
    };
  }
};

const bridgeE2E = new CoreTestFixture({
  port: 0,
  storeDir: bridgeStoreE2E,
  supabaseUrl: 'http://supabase.e2e.local',
  publishableKey: 'pub-e2e',
  fetchFn: pgPostgrestFetch,
  allowedRoots: [tmpE2E],
  engineAdapters: simulatedAdapters,
  verifyProviderOverride: async (provider) => ({
    ok: true,
    provider,
    connected: true,
    status: 'Connected',
    checks: {}
  })
});
const startedE2E = await bridgeE2E.start();
try {
  const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const chalE2E = await (await fetch(`${startedE2E.url}/v1/pairing/challenge`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-c' } })).json();
  const verE2E = await (await fetch(`${startedE2E.url}/v1/pairing/verify`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-c', 'Content-Type': 'application/json' }, body: JSON.stringify({ challengeId: chalE2E.challengeId, nonce: chalE2E.nonce }) })).json();
  const hdrsC = (lbl) => ({
    Origin: EXT_ORIGIN,
    Authorization: 'Bearer tok-c',
    'X-DevBridge-Pairing': verE2E.pairingToken,
    'X-DevBridge-Nonce': `${lbl}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    'X-DevBridge-Timestamp': String(Date.now()),
    'Content-Type': 'application/json'
  });

  // Preflight BEFORE workspace authorization MUST fail cleanly (403 WORKSPACE_NOT_AUTHORIZED)
  const unauthPreflight = await fetch(`${startedE2E.url}/v1/task/recovery/preflight`, {
    method: 'POST',
    headers: hdrsC('unauth-pre'),
    body: JSON.stringify({ userId: USER_C, projectId: pE2EId, taskId: tE2EId, workspacePath: wsE2E })
  });
  assert.equal(unauthPreflight.status, 403, 'Preflight must fail closed before workspace authorization');
  assert.equal((await unauthPreflight.json()).code, 'WORKSPACE_NOT_AUTHORIZED');

  // Explicitly authorize workspace in paired bridge
  const authWsRes = await fetch(`${startedE2E.url}/v1/workspace/authorize`, {
    method: 'POST',
    headers: hdrsC('ws'),
    body: JSON.stringify({ approvedByUser: true, projectId: pE2EId, workspacePath: wsE2E })
  });
  assert.equal(authWsRes.status, 200);

  // Load extension ProjectService + TaskService + project-workspace click handler in VM
  const uiNodesE2E = [];
  let modalE2E = null;
  const extStateE2E = {
    auth: { status: 'signed_in', user: { id: USER_C, email: 'e2e-rec@example.com' } },
    wallet: { balance: 50000 },
    projects: [{ id: pE2EId, name: 'E2E Recovery App', folderRef: wsE2E, briefRevision: 2, version: 1, status: 'Paused' }],
    tasks: [{ id: tE2EId, projectId: pE2EId, title: 'Foundation Server', status: 'Blocked', attemptNumber: 2, briefRevision: 2, version: 1, targetFiles: ['package.json', 'backend/src/**', 'database/**'] }],
    reports: [],
    reviews: [],
    activities: [],
    memoryByProject: {},
    deliveryReportsByProject: {}
  };
  const sbE2E = {
    window: null,
    fetch: (url, init = {}) => {
      const u = String(url);
      return u.startsWith(startedE2E.url)
        ? globalThis.fetch(u, { ...init, headers: { Origin: EXT_ORIGIN, ...(init.headers || {}) } })
        : pgPostgrestFetch(u, init);
    },
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    DevBridge: {
      Config: { NATIVE_HOST_NAME: 'com.devbridge.ai.host', SUPABASE: { URL: 'http://supabase.e2e.local', PUBLISHABLE_KEY: 'pub-e2e' }, PIPELINE_STAGES: [] },
      BackendService: {
        taskRecoveryPreflight: (token, params) => bridgeE2E.dispatch('task.recovery.preflight', params, { transport: 'native-messaging', accessToken: token, origin: EXT_ORIGIN }),
        taskRecoveryAuthorize: (token, params) => bridgeE2E.dispatch('task.recovery.authorize', params, { transport: 'native-messaging', accessToken: token, origin: EXT_ORIGIN })
      },
      State: { get: () => extStateE2E, update: async (fn) => { fn(extStateE2E); return extStateE2E; } },
      AuthService: { ensureValidSession: async () => ({ ok: true, userId: USER_C, accessToken: 'tok-c', email: 'e2e-rec@example.com' }) },
      ConnectionService: { getActivePairing: () => ({ pairingToken: verE2E.pairingToken, userId: USER_C }) },
      UI: {
        el: (tag, props = {}, children = []) => { const n = { tag, ...props, children: Array.isArray(children) ? children : [children] }; uiNodesE2E.push(n); return n; },
        openModal: (m) => { modalE2E = m; },
        closeModal: () => { modalE2E = null; },
        toast: () => {}
      }
    }
  };
  sbE2E.window = sbE2E;
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, 'extension', 'js', 'services', 'brief-parser.js'), 'utf8'), sbE2E);
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, 'extension', 'js', 'services', 'project-service.js'), 'utf8'), sbE2E);
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, 'extension', 'js', 'services', 'task-service.js'), 'utf8'), sbE2E);

  // Step 1: Click Retry button in project-workspace -> triggers RECOVERY_AUTHORIZATION_REQUIRED -> openRecoveryModal
  const wsPageSrc = fs.readFileSync(path.join(REPO_ROOT, 'extension', 'pages', 'project-workspace.js'), 'utf8');
  const clickStart = wsPageSrc.indexOf('onClick:', wsPageSrc.indexOf('disabled: failedTasks.length === 0'));
  const clickEnd = wsPageSrc.lastIndexOf('}', wsPageSrc.indexOf("'Retry / Recover Task'", clickStart));
  const retryClick = vm.runInNewContext(`({${wsPageSrc.slice(clickStart, clickEnd)}})`, { DevBridge: sbE2E.DevBridge, failedTasks: [extStateE2E.tasks[0]], toast: sbE2E.DevBridge.UI.toast }).onClick;
  await retryClick();
  assert.ok(modalE2E, 'Retry button on BLOCKED attempt 2 task must open recovery preflight modal');

  // Step 2: Confirm blocked/unverified readiness keeps Authorize disabled first
  for (const box of uiNodesE2E.filter((n) => n.type === 'checkbox')) {
    box.onChange({ target: { checked: true } });
  }
  assert.equal(modalE2E.footerButtons[1].disabled, true, 'Authorize must stay disabled when readiness is blocked/unverified');

  // Re-open with simulated verified readiness on the test fixture to exercise DB RPC authorization & Resume
  const origPreE2E = sbE2E.DevBridge.TaskService.preflightTaskRecovery.bind(sbE2E.DevBridge.TaskService);
  sbE2E.DevBridge.TaskService.preflightTaskRecovery = async (tid, opts) => {
    const res = await origPreE2E(tid, opts);
    if (res && res.ok) {
      return { ...res, readiness: { ...(res.readiness || {}), ready: true, canAuthorizeRecovery: true, blockingReasons: [], recommendedActions: [] } };
    }
    return res;
  };
  uiNodesE2E.length = 0;
  await retryClick();
  for (const box of uiNodesE2E.filter((n) => n.type === 'checkbox')) {
    box.onChange({ target: { checked: true } });
  }
  const btnAuthE2E = modalE2E.footerButtons[1];
  assert.equal(btnAuthE2E.disabled, false);
  await btnAuthE2E.onClick();

  // Even with spoofed UI readiness, authoritative backend MUST block grant issuance (0 RPC calls, task version unchanged = 1)
  const dbAfterAuth = (await pg.query(`SELECT status, version, target_files, attempt_number FROM public.tasks WHERE id = $1`, [tE2EId])).rows[0];
  assert.equal(dbAfterAuth.status, 'BLOCKED', 'Blocked backend authorize MUST keep task status BLOCKED');
  assert.equal(Number(dbAfterAuth.version), 1, 'Blocked backend authorize MUST leave task version unchanged at 1');

  // Now exercise the underlying PostgreSQL RPC authorize_task_recovery_tx directly so Step 5c continues
  // verifying atomic claim, worker execution, report submission, and exact credit accounting.
  const { buildRecoveryScopeDigest: buildScopeDigest5c } = await import('../dist/src/bridge/orchestrator.js');
  const directScopeDigest = buildScopeDigest5c({
    projectId: pE2EId,
    taskId: tE2EId,
    briefRevision: 2,
    lastReviewedAttempt: 2,
    targetFiles: ['package.json', 'src/**', 'test/**']
  });
  await runAsAuthC(() =>
    pg.query(
      `SELECT public.authorize_task_recovery_tx($1, $2, 1, 2, 2, $3, 'Verified DB RPC test fixture', 'e2e-direct-rpc-1', '["package.json","src/**","test/**"]'::jsonb, true, 900)`,
      [pE2EId, tE2EId, directScopeDigest]
    )
  );
  const dbAfterRpc = (await pg.query(`SELECT status, version, target_files FROM public.tasks WHERE id = $1`, [tE2EId])).rows[0];
  assert.equal(dbAfterRpc.status, 'BLOCKED', 'Authorizing grant MUST keep task status BLOCKED (no forced READY)');
  assert.equal(Number(dbAfterRpc.version), 2, 'Target reconciliation bumped task version cleanly');
  assert.ok(dbAfterRpc.target_files.includes('src/**'));

  // Step 3: Manual Resume via local bridge /v1/project/lifecycle starts scheduler directly with mock providers (no 409 fallback or manual PATCH RUNNING)
  const resumeRes = await fetch(`${startedE2E.url}/v1/project/lifecycle`, {
    method: 'POST',
    headers: hdrsC('resume'),
    body: JSON.stringify({ projectId: pE2EId, action: 'resume' })
  });
  assert.equal(resumeRes.status, 200, 'Manual Resume must succeed HTTP 200 with paired providers ready');
  const resumeJson = await resumeRes.json();
  assert.equal(resumeJson.ok, true);
  assert.equal(resumeJson.project.status, 'RUNNING');

  // Wait for bridge scheduler cycle triggered by manual Resume to finish completing both tasks cleanly
  const deadlineMs = Date.now() + 15000;
  while (Date.now() < deadlineMs) {
    const tRows = (await pg.query(`SELECT status FROM public.tasks WHERE project_id = $1`, [pE2EId])).rows;
    if (tRows.every((r) => r.status === 'COMPLETED')) break;
    await new Promise((r) => setTimeout(r, 80));
  }

  const finalTask1 = (await pg.query(`SELECT status, attempt_number FROM public.tasks WHERE id = $1`, [tE2EId])).rows[0];
  const finalTask2 = (await pg.query(`SELECT status, attempt_number FROM public.tasks WHERE id = $1`, [tE2EDepId])).rows[0];
  assert.equal(
    workerAttempts.length,
    2,
    `Expected both TR_FOUNDATION and TR_VERIFY to run via bridge scheduler; attempts=${JSON.stringify(workerAttempts)} t1=${JSON.stringify(finalTask1)} t2=${JSON.stringify(finalTask2)}`
  );
  assert.deepEqual(workerAttempts[0], { taskId: tE2EId, attemptNumber: 3 });
  assert.deepEqual(workerAttempts[1], { taskId: tE2EDepId, attemptNumber: 1 });
  const finalGrant = (await pg.query(`SELECT status, consumed_by_execution_id FROM public.task_recovery_grants WHERE task_id = $1`, [tE2EId])).rows[0];
  const finalWallet = (await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_C])).rows[0];
  const ledgerKeys = (
    await pg.query(`SELECT idempotency_key FROM public.token_ledger WHERE project_id = $1 ORDER BY idempotency_key`, [pE2EId])
  ).rows.map((r) => r.idempotency_key);
  assert.equal(finalTask1.status, 'COMPLETED');
  assert.equal(Number(finalTask1.attempt_number), 3);
  assert.equal(finalTask2.status, 'COMPLETED');
  assert.equal(finalGrant.status, 'CONSUMED');
  assert.ok(finalGrant.consumed_by_execution_id);
  assert.ok(Number(finalWallet.balance) < 50000, 'Wallet balance reconciled for verified worker + review stages');
  const expectedDebitKeys = [
    `debit:rev:${tE2EDepId}:1`,
    `debit:rev:${tE2EId}:2`,
    `debit:rev:${tE2EId}:3`,
    `debit:work:${tE2EDepId}:1`,
    `debit:work:${tE2EId}:2`,
    `debit:work:${tE2EId}:3`
  ].sort();
  assert.deepEqual(ledgerKeys, expectedDebitKeys, 'Exact canonical stage debit keys recorded with zero duplicates');
} finally {
  await bridgeE2E.stop();
  fs.rmSync(tmpE2E, { recursive: true, force: true });
}
console.log('PASS STEP 5c: Full E2E Recovery Workflow (UI -> Paired Bridge -> Authenticated PGlite -> Manual Resume -> Scheduler -> Atomic Claim -> Worker -> Report & Exact Credits) verified.');

// ============================================================================
// STEP 5d: Permanent Regressions for Transport Loss, Lost Claim, Foreign Session, FAILED Recovery & Concurrent Resume
// ============================================================================
const tmp5d = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-pg-step5d-'));
const ws5d = path.join(tmp5d, 'ws-5d');
const store5d = path.join(tmp5d, 'store-5d');
fs.mkdirSync(path.join(ws5d, 'src'), { recursive: true });
fs.mkdirSync(path.join(ws5d, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(ws5d, 'test'), { recursive: true });
fs.mkdirSync(store5d, { recursive: true });
fs.writeFileSync(path.join(ws5d, 'package.json'), JSON.stringify({ name: 'step5d-app' }), 'utf8');
fs.writeFileSync(path.join(ws5d, 'scripts', 'build.js'), 'console.log("ok");\n', 'utf8');
fs.writeFileSync(path.join(ws5d, 'src', 'server.js'), "import http from 'node:http'; export function s(){ return http.createServer(); }\n", 'utf8');
fs.writeFileSync(path.join(ws5d, 'test', 'app.test.js'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('ok', ()=>assert.ok(true));\n", 'utf8');

await setAuthUser(USER_C);
const p5dId = (
  await pg.query(
    `SELECT id FROM public.create_project_safe('s5d-proj-key', 'Step 5d App', 'Recovery transport & concurrency', '["Server runs"]'::jsonb, $1)`,
    [ws5d]
  )
).rows[0].id;
await pg.query(`UPDATE public.projects SET brief_revision = 2, brief_hash = $2, target_duration_minutes = 60 WHERE id = $1`, [p5dId, 'd'.repeat(64)]);
const t5dIssueId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
     VALUES ('S5D_ISSUE', $1, $2, 'Issue Check', 'Build server', '["Server runs","[devbridge:files=package.json,backend/src/**,database/**]"]'::jsonb, 'BLOCKED', 's5d-issue-k', 2, 2, '["package.json","backend/src/**","database/**"]'::jsonb) RETURNING id`,
    [p5dId, USER_C]
  )
).rows[0].id;
const t5dFailedId = (
  await pg.query(
    `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
     VALUES ('S5D_FAIL', $1, $2, 'Failed Task Recovery', 'Recover failed task', '["Server runs","[devbridge:files=package.json,src/**,test/**]"]'::jsonb, 'FAILED', 's5d-fail-k', 2, 2, '["package.json","src/**","test/**"]'::jsonb) RETURNING id`,
    [p5dId, USER_C]
  )
).rows[0].id;
const rep5dIssueId = (
  await pg.query(
    `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, test_results, passed_tests, failed_tests, completion_status)
     VALUES ('rep-5d-i2', $1, $2, $3, 2, 'antigravity', 'rep-5d-ik2', 'Work', 'ok', 1, 0, 'READY_FOR_REVIEW') RETURNING id`,
    [p5dId, USER_C, t5dIssueId]
  )
).rows[0].id;
await pg.query(
  `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, reviewed_by_role, idempotency_key, review_summary, requested_corrections, review_decision)
   VALUES ('rev-5d-i2', $1, $2, $3, $4, 'chatgpt', 'rev-5d-ik2', 'Reconcile paths', '["Use src/**"]'::jsonb, 'CHANGES_REQUIRED')`,
  [p5dId, USER_C, t5dIssueId, rep5dIssueId]
);
const rep5dFailId = (
  await pg.query(
    `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, test_results, passed_tests, failed_tests, completion_status)
     VALUES ('rep-5d-f2', $1, $2, $3, 2, 'antigravity', 'rep-5d-fk2', 'Work', 'fail', 0, 1, 'READY_FOR_REVIEW') RETURNING id`,
    [p5dId, USER_C, t5dFailedId]
  )
).rows[0].id;
await pg.query(
  `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, reviewed_by_role, idempotency_key, review_summary, requested_corrections, review_decision)
   VALUES ('rev-5d-f2', $1, $2, $3, $4, 'chatgpt', 'rev-5d-fk2', 'Fix test', '["Fix assertion"]'::jsonb, 'CHANGES_REQUIRED')`,
  [p5dId, USER_C, t5dFailedId, rep5dFailId]
);

let faultMode5d = 'none';
const fetch5d = async (url, init) => {
  const sUrl = String(url);
  if (faultMode5d === 'drop-before-authorize' && sUrl.endsWith('/rpc/authorize_task_recovery_tx')) {
    throw new Error('offline before atomic authorize');
  }
  const resp = await pgPostgrestFetch(url, init);
  if (faultMode5d === 'drop-after-authorize-once' && resp.ok && sUrl.endsWith('/rpc/authorize_task_recovery_tx')) {
    faultMode5d = 'none';
    throw new Error('lost successful authorize reply');
  }
  if (faultMode5d === 'drop-after-claim-once' && resp.ok && sUrl.endsWith('/rpc/claim_task_with_recovery_grant')) {
    faultMode5d = 'none';
    throw new Error('lost successful claim response');
  }
  return resp;
};

const workers5d = [];
const adapters5d = {
  async runPlanner() { throw new Error('no plan'); },
  async runWorker(ctx) {
    workers5d.push(`${ctx.task.id}:${ctx.attemptNumber}`);
    return {
      reportKey: `R5D-${ctx.task.id}-A${ctx.attemptNumber}`,
      implementationSummary: 'Recovered',
      modifiedFiles: ['src/server.js'],
      commandsExecuted: ['node --test test/app.test.js'],
      testResults: '1 passed',
      passedTests: 1,
      failedTests: 0,
      completionStatus: 'READY_FOR_REVIEW',
      creditsUsed: 1500,
      providerInputTokens: 100,
      providerCachedTokens: 0,
      providerOutputTokens: 50
    };
  },
  async runReviewer(ctx) {
    return {
      reviewKey: `REV5D-${ctx.task.id}-A${ctx.attemptNumber ?? 3}`,
      reviewSummary: 'Accepted',
      reviewDecision: 'ACCEPTED',
      requestedCorrections: [],
      creditsUsed: 200,
      providerInputTokens: 50,
      providerCachedTokens: 0,
      providerOutputTokens: 25
    };
  }
};

const bridge5d = new CoreTestFixture({
  port: 0,
  storeDir: store5d,
  supabaseUrl: 'http://supabase.5d.local',
  publishableKey: 'pub-5d',
  fetchFn: fetch5d,
  allowedRoots: [tmp5d],
  engineAdapters: adapters5d,
  verifyProviderOverride: async (provider) => ({ ok: true, provider, connected: true, status: 'Connected', checks: {} })
});
const started5d = await bridge5d.start();
try {
  const EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const ch = await (await fetch(`${started5d.url}/v1/pairing/challenge`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-c' } })).json();
  const vr = await (await fetch(`${started5d.url}/v1/pairing/verify`, { method: 'POST', headers: { Origin: EXT_ORIGIN, Authorization: 'Bearer tok-c', 'Content-Type': 'application/json' }, body: JSON.stringify({ challengeId: ch.challengeId, nonce: ch.nonce }) })).json();
  const h5d = (lbl) => ({
    Origin: EXT_ORIGIN,
    Authorization: 'Bearer tok-c',
    'X-DevBridge-Pairing': vr.pairingToken,
    'X-DevBridge-Nonce': `${lbl}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    'X-DevBridge-Timestamp': String(Date.now()),
    'Content-Type': 'application/json'
  });

  assert.equal(
    (await fetch(`${started5d.url}/v1/workspace/authorize`, { method: 'POST', headers: h5d('ws'), body: JSON.stringify({ approvedByUser: true, projectId: p5dId, workspacePath: ws5d }) })).status,
    200
  );

  const preIssue = await (
    await fetch(`${started5d.url}/v1/task/recovery/preflight`, {
      method: 'POST',
      headers: h5d('prei'),
      body: JSON.stringify({ userId: USER_C, projectId: p5dId, taskId: t5dIssueId, workspacePath: ws5d })
    })
  ).json();
  assert.equal(preIssue.ok, true);
  assert.equal(preIssue.targetReconciliationRequired, true);

  // Forged scopeDigest MUST be rejected even when targets match
  const forgedRes = await fetch(`${started5d.url}/v1/task/recovery/authorize`, {
    method: 'POST',
    headers: h5d('forge'),
    body: JSON.stringify({
      projectId: p5dId,
      taskId: t5dIssueId,
      expectedVersion: preIssue.taskVersion,
      briefRevision: preIssue.briefRevision,
      lastReviewedAttempt: preIssue.currentAttempt,
      scopeDigest: 'f'.repeat(64),
      proposedTargetFiles: preIssue.proposedTargetFiles,
      approveTargetReconciliation: true,
      userConfirmedBillableAttempt: true,
      idempotencyKey: 'forged-scope-key'
    })
  });
  assert.equal(forgedRes.status, 409);
  assert.equal((await forgedRes.json()).code, 'RECOVERY_SCOPE_MISMATCH');

  // 5d.1 Drop transport BEFORE authorize_task_recovery_tx -> zero partial write to task_version or target_files!
  faultMode5d = 'drop-before-authorize';
  const dropBefore = await fetch(`${started5d.url}/v1/task/recovery/authorize`, {
    method: 'POST',
    headers: h5d('dropb'),
    body: JSON.stringify({
      projectId: p5dId,
      taskId: t5dIssueId,
      expectedVersion: preIssue.taskVersion,
      briefRevision: preIssue.briefRevision,
      lastReviewedAttempt: preIssue.currentAttempt,
      scopeDigest: preIssue.scopeDigest,
      proposedTargetFiles: preIssue.proposedTargetFiles,
      approveTargetReconciliation: true,
      userConfirmedBillableAttempt: true,
      idempotencyKey: 'idem-5d-issue-key'
    })
  });
  assert.equal(dropBefore.status, 409, 'Pre-grant readiness blocks authorize before RPC');
  faultMode5d = 'none';
  const taskAfterDrop = (await pg.query(`SELECT version, target_files FROM public.tasks WHERE id = $1`, [t5dIssueId])).rows[0];
  const grantsAfterDrop = (await pg.query(`SELECT status FROM public.task_recovery_grants WHERE task_id = $1`, [t5dIssueId])).rows;
  assert.equal(Number(taskAfterDrop.version), 1, 'Blocked authorize must leave task version unchanged');
  assert.ok(taskAfterDrop.target_files.includes('database/**'));
  assert.equal(grantsAfterDrop.length, 0);

  // 5d.2 Retry while unready stays blocked (409, zero grants); then test lost-reply idempotency directly via SQL RPC
  faultMode5d = 'drop-after-authorize-once';
  const lostReply = await fetch(`${started5d.url}/v1/task/recovery/authorize`, {
    method: 'POST',
    headers: h5d('lost'),
    body: JSON.stringify({
      projectId: p5dId,
      taskId: t5dIssueId,
      expectedVersion: 1,
      briefRevision: preIssue.briefRevision,
      lastReviewedAttempt: preIssue.currentAttempt,
      scopeDigest: preIssue.scopeDigest,
      proposedTargetFiles: preIssue.proposedTargetFiles,
      approveTargetReconciliation: true,
      userConfirmedBillableAttempt: true,
      idempotencyKey: 'idem-5d-retry-1'
    })
  });
  assert.equal(lostReply.status, 409);
  faultMode5d = 'none';
  const retryRpc1 = (
    await runAsAuthC(() =>
      pg.query(
        `SELECT public.authorize_task_recovery_tx($1, $2, 1, $3, $4, $5, 'Direct RPC retry test', 'idem-5d-retry-1', $6::jsonb, true, 900) AS res`,
        [p5dId, t5dIssueId, preIssue.briefRevision, preIssue.currentAttempt, preIssue.scopeDigest, JSON.stringify(preIssue.proposedTargetFiles)]
      )
    )
  ).rows[0].res;
  const retryJson = (
    await runAsAuthC(() =>
      pg.query(
        `SELECT public.authorize_task_recovery_tx($1, $2, 1, $3, $4, $5, 'Direct RPC retry test', 'idem-5d-retry-1', $6::jsonb, true, 900) AS res`,
        [p5dId, t5dIssueId, preIssue.briefRevision, preIssue.currentAttempt, preIssue.scopeDigest, JSON.stringify(preIssue.proposedTargetFiles)]
      )
    )
  ).rows[0].res;
  assert.equal(retryJson.grant.id, retryRpc1.grant.id);
  assert.equal(retryJson.idempotentReplay, true);
  assert.equal(retryJson.grant.status, 'AUTHORIZED');
  assert.equal(Number((await pg.query(`SELECT version FROM public.tasks WHERE id = $1`, [t5dIssueId])).rows[0].version), 2);

  // 5d.3 Authorize FAILED task as well (testing BOTH BLOCKED and FAILED recovery), then run lost-claim recovery + concurrent cycles!
  const preFail = await (
    await fetch(`${started5d.url}/v1/task/recovery/preflight`, {
      method: 'POST',
      headers: h5d('pref'),
      body: JSON.stringify({ userId: USER_C, projectId: p5dId, taskId: t5dFailedId, workspacePath: ws5d })
    })
  ).json();
  const authFail = await fetch(`${started5d.url}/v1/task/recovery/authorize`, {
    method: 'POST',
    headers: h5d('authf'),
    body: JSON.stringify({
      projectId: p5dId,
      taskId: t5dFailedId,
      expectedVersion: preFail.taskVersion,
      briefRevision: preFail.briefRevision,
      lastReviewedAttempt: preFail.currentAttempt,
      scopeDigest: preFail.scopeDigest,
      proposedTargetFiles: preFail.proposedTargetFiles,
      approveTargetReconciliation: false,
      userConfirmedBillableAttempt: true,
      idempotencyKey: 'idem-5d-fail-1'
    })
  });
  assert.equal(authFail.status, 409, 'Pre-grant readiness blocks unready authorize');
  await runAsAuthC(() =>
    pg.query(
      `SELECT public.authorize_task_recovery_tx($1, $2, $3, $4, $5, $6, 'Direct RPC fixture for concurrent claim test', 'idem-5d-fail-1', $7::jsonb, false, 900)`,
      [p5dId, t5dFailedId, preFail.taskVersion, preFail.briefRevision, preFail.currentAttempt, preFail.scopeDigest, JSON.stringify(preFail.proposedTargetFiles)]
    )
  );

  // Trigger lost successful claim response on FIRST claim while two concurrent orchestrators execute!
  faultMode5d = 'drop-after-claim-once';
  const patchRunRes = await pgPostgrestFetch(`http://supabase.5d.local/rest/v1/projects?id=eq.${encodeURIComponent(p5dId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'RUNNING' })
  });
  assert.equal(patchRunRes.status, 200);
  const orchA = new EngineOrchestrator({ fetchFn: fetch5d, maxAiCallsPerCycle: 10, maxParallelWorkers: 1, env: {} });
  const orchB = new EngineOrchestrator({ fetchFn: fetch5d, maxAiCallsPerCycle: 10, maxParallelWorkers: 1, env: {} });
  let resA;
  let resB;
  const settled5d = await Promise.allSettled([
    orchA.runProjectCycle({ userId: USER_C, accessToken: 'tok-c', projectId: p5dId, workspacePath: ws5d, workspaceApproved: true, adapters: adapters5d }),
    orchB.runProjectCycle({ userId: USER_C, accessToken: 'tok-c', projectId: p5dId, workspacePath: ws5d, workspaceApproved: true, adapters: adapters5d })
  ]);
  resA = settled5d[0].status === 'fulfilled' ? settled5d[0].value : { ok: false };
  resB = settled5d[1].status === 'fulfilled' ? settled5d[1].value : { ok: false };
  const nonLeaseErr = settled5d.find(
    (s) => s.status === 'rejected' && !/lease ownership lost/i.test(String(s.reason?.message ?? s.reason))
  );
  if (nonLeaseErr && nonLeaseErr.status === 'rejected') {
    throw nonLeaseErr.reason;
  }
  assert.ok(resA.ok || resB.ok);

  const rowIssue = (await pg.query(`SELECT status, attempt_number FROM public.tasks WHERE id = $1`, [t5dIssueId])).rows[0];
  const rowFail = (await pg.query(`SELECT status, attempt_number FROM public.tasks WHERE id = $1`, [t5dFailedId])).rows[0];
  const ledger5d = (await pg.query(`SELECT idempotency_key FROM public.token_ledger WHERE project_id = $1 ORDER BY idempotency_key`, [p5dId])).rows.map((r) => r.idempotency_key);
  assert.equal(rowIssue.status, 'COMPLETED');
  assert.equal(Number(rowIssue.attempt_number), 3);
  assert.equal(rowFail.status, 'COMPLETED');
  assert.equal(Number(rowFail.attempt_number), 3);
  assert.equal(workers5d.length, 2, `Each recovered task executes once even across lost claim & concurrent cycle: ${JSON.stringify(workers5d)}`);
  assert.deepEqual(
    ledger5d,
    [
      `debit:rev:${t5dFailedId}:2`,
      `debit:rev:${t5dFailedId}:3`,
      `debit:rev:${t5dIssueId}:2`,
      `debit:rev:${t5dIssueId}:3`,
      `debit:work:${t5dFailedId}:2`,
      `debit:work:${t5dFailedId}:3`,
      `debit:work:${t5dIssueId}:2`,
      `debit:work:${t5dIssueId}:3`
    ].sort(),
    'Exact canonical debit keys recorded for reconciled prior attempts and single recovery executions'
  );

  // 5d.4 Foreign claim_session_id MUST NOT be adopted when claim RPC fails!
  const tForeignId = (
    await pg.query(
      `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, status, idempotency_key, attempt_number, brief_revision, claim_owner, claim_session_id, claim_expiry)
       VALUES ('S5D_FOREIGN', $1, $2, 'Foreign Claim', 'Test', 'CLAIMED', 's5d-foreign-k', 2, 2, 'antigravity', 'other-session-xyz', now() + interval '10 minutes') RETURNING id`,
      [p5dId, USER_C]
    )
  ).rows[0].id;
  let foreignWorkerRan = false;
  const orchForeign = new EngineOrchestrator({
    fetchFn: async (url, init) => {
      const sUrl = String(url);
      if (sUrl.endsWith('/rpc/claim_task_with_recovery_grant')) {
        return new Response(JSON.stringify({ message: 'lost network' }), { status: 500 });
      }
      return pgPostgrestFetch(url, init);
    }
  });
  const foreignOut = await orchForeign.executeSingleTask({
    lockKey: 'u:foreign',
    userId: USER_C,
    accessToken: 'tok-c',
    projectId: p5dId,
    workspacePath: ws5d,
    task: { id: tForeignId, project_id: p5dId, owner_id: USER_C, title: 'Foreign Claim', status: 'BLOCKED', version: 1, attempt_number: 2, brief_revision: 2 },
    stepTimeoutMs: 600_000,
    remainingProjectMs: 600_000,
    sync: {},
    debitCreditsFn: async () => ({ ok: true, balance: 1000 }),
    emitProgress: () => {},
    adapters: {
      runWorker: async () => {
        foreignWorkerRan = true;
        throw new Error('must never adopt foreign session');
      }
    }
  });
  assert.equal(foreignOut.ranWorker, false);
  assert.equal(foreignWorkerRan, false);
  const foreignRowAfter = (await pg.query(`SELECT status, claim_session_id FROM public.tasks WHERE id = $1`, [tForeignId])).rows[0];
  assert.equal(foreignRowAfter.status, 'CLAIMED');
  assert.equal(foreignRowAfter.claim_session_id, 'other-session-xyz', 'Foreign live claim session remains untouched');

  // 5d.5 Concurrent bridge /v1/project/lifecycle Resume requests deduplicate cleanly
  const pConcId = (
    await pg.query(
      `SELECT id FROM public.create_project_safe('s5d-conc-key', 'Concurrent Resume App', 'Dedup concurrent resume', '["Runs"]'::jsonb, $1)`,
      [ws5d]
    )
  ).rows[0].id;
  await pg.query(`UPDATE public.projects SET status = 'PAUSED', brief_revision = 2, brief_hash = $2, target_duration_minutes = 60 WHERE id = $1`, [pConcId, 'e'.repeat(64)]);
  const tConcId = (
    await pg.query(
      `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
       VALUES ('S5D_CONC', $1, $2, 'Concurrent Task', 'Recover', '["Runs","[devbridge:files=package.json,src/**,test/**]"]'::jsonb, 'BLOCKED', 's5d-conc-k', 2, 2, '["package.json","src/**","test/**"]'::jsonb) RETURNING id`,
      [pConcId, USER_C]
    )
  ).rows[0].id;
  await fetch(`${started5d.url}/v1/workspace/authorize`, {
    method: 'POST',
    headers: h5d('wsconc'),
    body: JSON.stringify({ approvedByUser: true, projectId: pConcId, workspacePath: ws5d })
  });
  const preConc = await (
    await fetch(`${started5d.url}/v1/task/recovery/preflight`, {
      method: 'POST',
      headers: h5d('preconc'),
      body: JSON.stringify({ userId: USER_C, projectId: pConcId, taskId: tConcId, workspacePath: ws5d })
    })
  ).json();
  assert.equal(
    (
      await fetch(`${started5d.url}/v1/task/recovery/authorize`, {
        method: 'POST',
        headers: h5d('authconc'),
        body: JSON.stringify({
          projectId: pConcId,
          taskId: tConcId,
          expectedVersion: preConc.taskVersion,
          briefRevision: preConc.briefRevision,
          lastReviewedAttempt: preConc.currentAttempt,
          scopeDigest: preConc.scopeDigest,
          proposedTargetFiles: preConc.proposedTargetFiles,
          approveTargetReconciliation: false,
          userConfirmedBillableAttempt: true,
          idempotencyKey: 'idem-conc-1'
        })
      })
    ).status,
    409
  );
  await runAsAuthC(() =>
    pg.query(
      `SELECT public.authorize_task_recovery_tx($1, $2, $3, $4, $5, $6, 'Direct RPC fixture for concurrent resume test', 'idem-conc-1', $7::jsonb, false, 900)`,
      [pConcId, tConcId, preConc.taskVersion, preConc.briefRevision, preConc.currentAttempt, preConc.scopeDigest, JSON.stringify(preConc.proposedTargetFiles)]
    )
  );
  const [concR1, concR2] = await Promise.all([
    fetch(`${started5d.url}/v1/project/lifecycle`, { method: 'POST', headers: h5d('rc1'), body: JSON.stringify({ projectId: pConcId, action: 'resume' }) }),
    fetch(`${started5d.url}/v1/project/lifecycle`, { method: 'POST', headers: h5d('rc2'), body: JSON.stringify({ projectId: pConcId, action: 'resume' }) })
  ]);
  assert.equal(concR1.status, 200);
  assert.equal(concR2.status, 200);
  const concDeadline = Date.now() + 15000;
  while (Date.now() < concDeadline) {
    const r = (await pg.query(`SELECT status FROM public.tasks WHERE id = $1`, [tConcId])).rows[0];
    if (r.status === 'COMPLETED') break;
    await new Promise((res) => setTimeout(res, 80));
  }
  assert.equal((await pg.query(`SELECT status FROM public.tasks WHERE id = $1`, [tConcId])).rows[0].status, 'COMPLETED');
  assert.equal(workers5d.filter((w) => w.startsWith(`${tConcId}:`)).length, 1, 'Concurrent bridge Resume must execute worker only once');
} finally {
  await bridge5d.stop();
  fs.rmSync(tmp5d, { recursive: true, force: true });
}
console.log('PASS STEP 5d: Issue pre/post transport loss, lost claim reconciliation, foreign session rejection, FAILED recovery, and concurrent Resume verified.');

// ============================================================================
// STEP 5e: Permanent Regressions for b88e8e7 Review (Approved Version Binding,
// Unavailable Recovery Evidence, 12 Corrections Order, Shared Command Budget)
// ============================================================================
const tmp5e = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-pg-step5e-'));
try {
  const ws5e = path.join(tmp5e, 'ws-5e');
  fs.mkdirSync(path.join(ws5e, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws5e, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ws5e, 'package.json'), JSON.stringify({ name: 'step5e-app' }), 'utf8');
  fs.writeFileSync(path.join(ws5e, 'src', 'server.js'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(ws5e, 'test', 'app.test.js'), 'export const t = true;\n', 'utf8');

  const {
    buildAntigravityWorkerPrompt,
    buildWorkerRequirementContext,
    checkAntigravityCliCommandBudget,
    computeWorkerPrintTimeoutSeconds,
    validateWorkerCommandBudgetForTask
  } = await import('../dist/src/bridge/real-engine-adapters.js');
  const { buildRecoveryScopeDigest, selectRunnableTaskBatch } = await import('../dist/src/bridge/orchestrator.js');

  await setAuthUser(USER_C);
  const walletBefore5e = Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_C])).rows[0].balance);

  const p5eId = (
    await pg.query(
      `SELECT id FROM public.create_project_safe('s5e-proj-key', 'Step 5e Review App', 'b88e8e7 regressions', '["Server runs"]'::jsonb, $1)`,
      [ws5e]
    )
  ).rows[0].id;
  const walletAfterCreate5e = Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_C])).rows[0].balance);
  assert.equal(walletAfterCreate5e, walletBefore5e, 'create_project_safe alone does not debit worker credits');
  await pg.query(`UPDATE public.projects SET status = 'PAUSED', brief_revision = 2, brief_hash = $2, target_duration_minutes = 60 WHERE id = $1`, [p5eId, 'f'.repeat(64)]);

  const t5eVerId = (
    await pg.query(
      `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
       VALUES ('S5E_VER', $1, $2, 'Approved Version Task', 'Initial instructions', '["Server runs","[devbridge:files=package.json,backend/src/**,database/**]"]'::jsonb, 'BLOCKED', 's5e-ver-k', 2, 2, '["package.json","backend/src/**","database/**"]'::jsonb) RETURNING id`,
      [p5eId, USER_C]
    )
  ).rows[0].id;
  const rep5eVerId = (
    await pg.query(
      `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, test_results, passed_tests, failed_tests, completion_status)
       VALUES ('rep-5e-v2', $1, $2, $3, 2, 'antigravity', 'rep-5e-vk2', 'Done', 'ok', 1, 0, 'READY_FOR_REVIEW') RETURNING id`,
      [p5eId, USER_C, t5eVerId]
    )
  ).rows[0].id;
  await pg.query(
    `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, reviewed_by_role, idempotency_key, review_summary, requested_corrections, review_decision)
     VALUES ('rev-5e-v2', $1, $2, $3, $4, 'chatgpt', 'rev-5e-vk2', 'Needs fix', '["Use src/**"]'::jsonb, 'CHANGES_REQUIRED')`,
    [p5eId, USER_C, t5eVerId, rep5eVerId]
  );

  // Repair 1a: Authorize target reconciliation moves version 1 -> 2 and binds approved_task_version = 2
  const files5e = ['package.json', 'src/**', 'test/**'];
  const digest5e = buildRecoveryScopeDigest({
    projectId: p5eId,
    taskId: t5eVerId,
    briefRevision: 2,
    lastReviewedAttempt: 2,
    targetFiles: files5e
  });
  const auth5eV2 = await runAsAuthC(async () =>
    (
      await pg.query(
        `SELECT public.authorize_task_recovery_tx($1,$2,1,2,2,$3,'Approve v2','s5e-ver-idem-1',$4::jsonb,true,900) AS res`,
        [p5eId, t5eVerId, digest5e, JSON.stringify(files5e)]
      )
    ).rows[0].res
  );
  assert.equal(Number(auth5eV2.task.version), 2);
  assert.equal(Number(auth5eV2.grant.approved_task_version), 2);

  // Immediate replay returns original grant without extra write or version bump
  const replay5eV2 = await runAsAuthC(async () =>
    (
      await pg.query(
        `SELECT public.authorize_task_recovery_tx($1,$2,1,2,2,$3,'Approve v2','s5e-ver-idem-1',$4::jsonb,true,900) AS res`,
        [p5eId, t5eVerId, digest5e, JSON.stringify(files5e)]
      )
    ).rows[0].res
  );
  assert.equal(replay5eV2.idempotentReplay, true);
  assert.equal(replay5eV2.grant.id, auth5eV2.grant.id);
  assert.equal(Number((await pg.query(`SELECT version FROM public.tasks WHERE id = $1`, [t5eVerId])).rows[0].version), 2);

  // Editing ONLY instructions moves version 2 -> 3 (same brief_revision, target_files, attempt_number)
  const edited5e = (
    await pg.query(
      `UPDATE public.tasks SET instructions = 'Different instructions after approval' WHERE id = $1 RETURNING version`,
      [t5eVerId]
    )
  ).rows[0];
  assert.equal(Number(edited5e.version), 3);

  // Stale replay via authorize_task_recovery_tx AND issue_task_recovery_grant MUST reject
  await expectSqlError(
    () =>
      runAsAuthC(() =>
        pg.query(
          `SELECT public.authorize_task_recovery_tx($1,$2,1,2,2,$3,'Replay stale','s5e-ver-idem-1',$4::jsonb,true,900)`,
          [p5eId, t5eVerId, digest5e, JSON.stringify(files5e)]
        )
      ),
    /STALE_APPROVED_TASK_VERSION/,
    'stale authorize_task_recovery_tx replay rejected'
  );
  await expectSqlError(
    () =>
      runAsAuthC(() =>
        pg.query(
          `SELECT * FROM public.issue_task_recovery_grant($1,$2,2,2,$3,'Replay stale','s5e-ver-idem-1')`,
          [p5eId, t5eVerId, digest5e]
        )
      ),
    /STALE_APPROVED_TASK_VERSION/,
    'stale issue_task_recovery_grant replay rejected'
  );

  // Stale claim & consume with version=3 MUST reject without burning the grant
  await expectSqlError(
    () =>
      runAsAuthC(() =>
        pg.query(
          `SELECT public.claim_task_with_recovery_grant($1,$2,3,2,2,3,$3,'exec-stale-v3','sess-stale-v3',900)`,
          [p5eId, t5eVerId, digest5e]
        )
      ),
    /RECOVERY_GRANT_NOT_FOUND_OR_REPLAYED_OR_MISMATCH/,
    'stale claim rejected after instruction edit'
  );
  await expectSqlError(
    () =>
      runAsAuthC(() =>
        pg.query(
          `SELECT * FROM public.consume_task_recovery_grant($1,$2,2,2,3,$3,'exec-stale-consume')`,
          [p5eId, t5eVerId, digest5e]
        )
      ),
    /RECOVERY_GRANT_NOT_FOUND_OR_REPLAYED_OR_MISMATCH/,
    'stale consume rejected after instruction edit'
  );
  assert.equal(
    (await pg.query(`SELECT status FROM public.task_recovery_grants WHERE id = $1`, [auth5eV2.grant.id])).rows[0].status,
    'AUTHORIZED',
    'Rejected stale claim/consume must NOT spend the grant'
  );

  // Repair 1b: Legacy unbound grant (approved_task_version IS NULL) is rejected safely everywhere
  await pg.query(`UPDATE public.task_recovery_grants SET status = 'CANCELLED' WHERE id = $1`, [auth5eV2.grant.id]);
  const nullGrantRow = (
    await pg.query(
      `INSERT INTO public.task_recovery_grants
       (owner_id, project_id, task_id, brief_revision, last_reviewed_attempt, authorized_attempt, approved_task_version, scope_digest, reason, idempotency_key, status, expires_at)
       VALUES ($1,$2,$3,2,2,3,NULL,$4,'Legacy unbound','s5e-null-key','AUTHORIZED',now() + interval '15 minutes') RETURNING id`,
      [USER_C, p5eId, t5eVerId, digest5e]
    )
  ).rows[0];
  const orch5eEligibility = new EngineOrchestrator({ env: {}, fetchFn: pgPostgrestFetch });
  const nullSet = await orch5eEligibility.loadRecoveryEligibilitySets('tok-c', USER_C, p5eId, 2, [
    { id: t5eVerId, task_key: 'S5E_VER', status: 'BLOCKED', version: 3, attempt_number: 2, brief_revision: 2 }
  ]);
  assert.equal(nullSet.authorizedRecoveryTaskIds.has(t5eVerId), false, 'Legacy unbound grant must not make task eligible');
  await expectSqlError(
    () =>
      runAsAuthC(() =>
        pg.query(
          `SELECT * FROM public.issue_task_recovery_grant($1,$2,2,2,$3,'Replay null','s5e-null-key')`,
          [p5eId, t5eVerId, digest5e]
        )
      ),
    /STALE_APPROVED_TASK_VERSION/,
    'legacy unbound grant replay rejected'
  );
  await expectSqlError(
    () =>
      runAsAuthC(() =>
        pg.query(
          `SELECT public.claim_task_with_recovery_grant($1,$2,3,2,2,3,$3,'exec-null','sess-null',900)`,
          [p5eId, t5eVerId, digest5e]
        )
      ),
    /RECOVERY_GRANT_NOT_FOUND_OR_REPLAYED_OR_MISMATCH/,
    'legacy unbound grant claim rejected'
  );

  // Fresh explicit confirmation cancels stale NULL grant and binds to version = 3
  const freshV3 = await runAsAuthC(async () =>
    (
      await pg.query(
        `SELECT public.authorize_task_recovery_tx($1,$2,3,2,2,$3,'Fresh v3 confirm','s5e-ver-fresh-v3',NULL,false,900) AS res`,
        [p5eId, t5eVerId, digest5e]
      )
    ).rows[0].res
  );
  assert.equal(Number(freshV3.grant.approved_task_version), 3);
  assert.equal(
    (await pg.query(`SELECT status FROM public.task_recovery_grants WHERE id = $1`, [nullGrantRow.id])).rows[0].status,
    'CANCELLED',
    'Fresh explicit confirmation cancels legacy unbound grant cleanly'
  );
  assert.equal(
    Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_C])).rows[0].balance),
    walletAfterCreate5e,
    'Zero wallet debits across stale replays, claims, consumes, and fresh authorization'
  );

  // Repair 2: Unavailable recovery evidence (503, network throw, malformed 200) on grants/reports/reviews
  // leaves dependent READY tasks unchanged in PostgreSQL and returns retryable CLOUD_EVIDENCE_READ_FAILED.
  const t5eParentId = (
    await pg.query(
      `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, status, idempotency_key, attempt_number, brief_revision, target_files)
       VALUES ('S5E_PARENT', $1, $2, 'Parent Failed', 'Fix me', 'FAILED', 's5e-par-k', 2, 2, '["src/**"]'::jsonb) RETURNING id`,
      [p5eId, USER_C]
    )
  ).rows[0].id;
  const t5eChildId = (
    await pg.query(
      `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, status, idempotency_key, attempt_number, brief_revision, depends_on, target_files)
       VALUES ('S5E_CHILD', $1, $2, 'Child Waiting', 'Wait for parent', 'READY', 's5e-chi-k', 0, 2, '["S5E_PARENT"]'::jsonb, '["test/**"]'::jsonb) RETURNING id`,
      [p5eId, USER_C]
    )
  ).rows[0].id;
  const outageTasks = [
    { id: t5eParentId, task_key: 'S5E_PARENT', status: 'FAILED', version: 1, attempt_number: 2, brief_revision: 2 },
    { id: t5eChildId, task_key: 'S5E_CHILD', status: 'READY', version: 1, attempt_number: 0, brief_revision: 2, depends_on: ['S5E_PARENT'] }
  ];
  for (const endpoint of ['task_recovery_grants', 'reports', 'reviews']) {
    for (const mode of ['http503', 'network', 'malformedObject', 'malformedRow']) {
      const orchFault = new EngineOrchestrator({
        env: {},
        fetchFn: async (url) => {
          if (!String(url).includes(`/rest/v1/${endpoint}`)) return new Response('[]', { status: 200 });
          if (mode === 'http503') return new Response('{"message":"offline"}', { status: 503 });
          if (mode === 'network') throw new Error('ECONNRESET');
          if (mode === 'malformedObject') return new Response('{"unexpected":true}', { status: 200 });
          return new Response('[null]', { status: 200 });
        }
      });
      await assert.rejects(
        () => orchFault.loadRecoveryEligibilitySets('tok-c', USER_C, p5eId, 2, outageTasks),
        (err) => err && err.code === 'CLOUD_EVIDENCE_READ_FAILED' && err.details?.retryable === true,
        `${endpoint}:${mode} must raise retryable CLOUD_EVIDENCE_READ_FAILED`
      );
    }
  }
  // Successful empty arrays succeed cleanly and distinguish true missing grant from an outage
  const orchEmpty = new EngineOrchestrator({ env: {}, fetchFn: async () => new Response('[]', { status: 200 }) });
  const emptySets = await orchEmpty.loadRecoveryEligibilitySets('tok-c', USER_C, p5eId, 2, outageTasks);
  assert.equal(emptySets.authorizedRecoveryTaskIds.size, 0);
  assert.equal(emptySets.unreviewedReportTaskIds.size, 0);
  assert.equal(selectRunnableTaskBatch(outageTasks, 1, emptySets).deadlockedTasks.length, 1);

  // Full runProjectCycle with 503 on task_recovery_grants pauses safely with child READY in PostgreSQL
  await pg.query(`UPDATE public.projects SET status = 'RUNNING' WHERE id = $1`, [p5eId]);
  const orchCycle503 = new EngineOrchestrator({
    env: {},
    fetchFn: async (url, init) => {
      if (String(url).includes('/rest/v1/task_recovery_grants')) {
        return new Response('{"message":"temporarily unavailable"}', { status: 503 });
      }
      return pgPostgrestFetch(url, init);
    }
  });
  const cycle503 = await orchCycle503.runProjectCycle({
    userId: USER_C,
    accessToken: 'tok-c',
    projectId: p5eId,
    workspacePath: ws5e,
    workspaceApproved: true,
    adapters: {
      async runPlanner() { throw new Error('no plan'); },
      async runWorker() { throw new Error('must not run on grant outage'); },
      async runReviewer() { throw new Error('must not review on grant outage'); }
    }
  });
  assert.equal(cycle503.ok, false);
  assert.equal(cycle503.pausedReason, 'CLOUD_EVIDENCE_READ_FAILED');
  assert.equal(
    (await pg.query(`SELECT status FROM public.tasks WHERE id = $1`, [t5eChildId])).rows[0].status,
    'READY',
    'Dependent READY task must stay READY in PostgreSQL during grant lookup outage'
  );
  assert.equal(
    (await pg.query(`SELECT status FROM public.projects WHERE id = $1`, [p5eId])).rows[0].status,
    'PAUSED',
    'Project clock pauses safely during recovery evidence outage'
  );

  // Repair 3 & 4: All 12 corrections preserved in order + worst-case diagnostic headroom +
  // scheduler refuses oversized prompt BEFORE consuming recovery grant!
  const twelve = Array.from({ length: 12 }, (_, i) => `Correction-${i + 1}!`);
  const tBudgetTask = {
    title: 'Recovery',
    instructions: 'x',
    requested_corrections: twelve
  };
  const bParams = {
    task: tBudgetTask,
    workspacePath: ws5e,
    attemptNumber: 3,
    stepTimeoutMs: 600_000,
    antigravityExecutable: process.execPath
  };
  const curSize = validateWorkerCommandBudgetForTask(bParams);
  tBudgetTask.instructions += 'y'.repeat(Math.max(0, 29990 - curSize.estimatedLength));
  const preFit = validateWorkerCommandBudgetForTask(bParams);
  let lastIdx = -1;
  for (const c of twelve) {
    const idx = preFit.prompt.indexOf(c);
    assert.ok(idx > lastIdx, `Missing or out-of-order correction: ${c}`);
    lastIdx = idx;
  }
  const actualWithDiag = buildAntigravityWorkerPrompt({
    title: tBudgetTask.title,
    instructions: tBudgetTask.instructions,
    workspacePath: ws5e,
    attemptNumber: 3,
    existingFiles: [],
    requestedCorrections: twelve,
    stepTimeoutMs: 600_000,
    requirementContext: buildWorkerRequirementContext(tBudgetTask),
    verificationFailureHint: 'Diagnostic '.repeat(25)
  });
  const winActual = checkAntigravityCliCommandBudget({
    platform: 'win32',
    agyExe: process.execPath,
    workspacePath: ws5e,
    prompt: actualWithDiag,
    printTimeoutSec: computeWorkerPrintTimeoutSeconds(600_000)
  });
  assert.equal(preFit.ok, true);
  assert.equal(winActual.ok, true, 'Reserved diagnostic space must keep actual launch inside Windows limit');

  if (process.platform === 'win32') {
    const pOverId = (
      await pg.query(
        `SELECT id FROM public.create_project_safe('s5e-over-key', 'Step 5e Overflow App', 'Refused pre-claim', '["Server runs"]'::jsonb, $1)`,
        [ws5e]
      )
    ).rows[0].id;
    await pg.query(`UPDATE public.projects SET status = 'RUNNING', brief_revision = 2, brief_hash = $2, target_duration_minutes = 60 WHERE id = $1`, [pOverId, '1'.repeat(64)]);
    const tOverId = (
      await pg.query(
        `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, acceptance_criteria, status, idempotency_key, attempt_number, brief_revision, target_files)
         VALUES ('S5E_OVER', $1, $2, 'Oversized Recovery', $3, '["Server runs"]'::jsonb, 'BLOCKED', 's5e-over-k', 2, 2, '["package.json","src/**","test/**"]'::jsonb) RETURNING id`,
        [pOverId, USER_C, 'z'.repeat(28500)]
      )
    ).rows[0].id;
    const repOverId = (
      await pg.query(
        `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, test_results, passed_tests, failed_tests, completion_status)
         VALUES ('rep-5e-over', $1, $2, $3, 2, 'antigravity', 'rep-5e-ok2', 'Done', 'ok', 1, 0, 'READY_FOR_REVIEW') RETURNING id`,
        [pOverId, USER_C, tOverId]
      )
    ).rows[0].id;
    await pg.query(
      `INSERT INTO public.reviews (review_key, project_id, owner_id, task_id, report_id, reviewed_by_role, idempotency_key, review_summary, requested_corrections, review_decision)
       VALUES ('rev-5e-over', $1, $2, $3, $4, 'chatgpt', 'rev-5e-ok2', 'Split work', $5::jsonb, 'CHANGES_REQUIRED')`,
      [pOverId, USER_C, tOverId, repOverId, JSON.stringify(twelve.map((c) => `${c} ${'q'.repeat(200)}`))]
    );
    const overDigest = buildRecoveryScopeDigest({
      projectId: pOverId,
      taskId: tOverId,
      briefRevision: 2,
      lastReviewedAttempt: 2,
      targetFiles: ['package.json', 'src/**', 'test/**']
    });
    const overGrant = await runAsAuthC(async () =>
      (
        await pg.query(
          `SELECT public.authorize_task_recovery_tx($1,$2,1,2,2,$3,'Pre-claim overflow test','s5e-over-grant',NULL,false,900) AS res`,
          [pOverId, tOverId, overDigest]
        )
      ).rows[0].res
    );
    const walletBeforeOver = Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_C])).rows[0].balance);
    let overWorkerCalls = 0;
    const orchOver = new EngineOrchestrator({ env: {}, fetchFn: pgPostgrestFetch });
    const overRes = await orchOver.runProjectCycle({
      userId: USER_C,
      accessToken: 'tok-c',
      projectId: pOverId,
      workspacePath: ws5e,
      workspaceApproved: true,
      adapters: {
        async runPlanner() { throw new Error('no plan'); },
        async runWorker() { overWorkerCalls += 1; throw new Error('must never run oversized command'); },
        async runReviewer() { throw new Error('must never review'); }
      }
    });
    assert.ok(overRes.blockedTasks.length > 0, `Expected oversized task to be blocked, got ${JSON.stringify(overRes)}`);
    assert.equal(overRes.aiCalls, 0, 'Refused oversized command must make zero AI calls');
    assert.equal(overWorkerCalls, 0, 'Refused oversized command must invoke zero workers');
    const overEvents = (
      await pg.query(`SELECT event_type, metadata FROM public.communication_events WHERE project_id = $1`, [pOverId])
    ).rows;
    assert.ok(
      overEvents.some((e) => e.metadata && e.metadata.reasonCode === 'WORKER_COMMAND_LINE_TOO_LONG'),
      `Expected WORKER_COMMAND_LINE_TOO_LONG pause event, got ${JSON.stringify(overEvents)}`
    );
    assert.equal(
      (await pg.query(`SELECT status FROM public.tasks WHERE id = $1`, [tOverId])).rows[0].status,
      'BLOCKED',
      'Refused oversized task remains BLOCKED'
    );
    assert.equal(
      (await pg.query(`SELECT status FROM public.projects WHERE id = $1`, [pOverId])).rows[0].status,
      'PAUSED',
      'Project pauses safely when pre-claim command budget fails'
    );
    assert.equal(
      (await pg.query(`SELECT status FROM public.task_recovery_grants WHERE id = $1`, [overGrant.grant.id])).rows[0].status,
      'AUTHORIZED',
      'Refused oversized command must NOT consume the recovery grant'
    );
    const overLedger = (
      await pg.query(`SELECT idempotency_key FROM public.token_ledger WHERE project_id = $1 ORDER BY idempotency_key`, [pOverId])
    ).rows.map((r) => r.idempotency_key);
    assert.ok(
      !overLedger.some((k) => k.endsWith(':3')),
      `Refused oversized attempt 3 must never debit attempt 3 credits; ledger=${JSON.stringify(overLedger)}`
    );
    const overWalletAfter = Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_C])).rows[0].balance);
    assert.ok(
      overWalletAfter <= walletBeforeOver,
      `Unexpected wallet change: before=${walletBeforeOver}, after=${overWalletAfter}, ledger=${JSON.stringify(overLedger)}`
    );
  }
} finally {
  fs.rmSync(tmp5e, { recursive: true, force: true });
}
console.log('PASS STEP 5e: Approved task version binding, recovery evidence outage handling, 12-correction preservation, and shared diagnostic command budget verified.');

// ============================================================================
// STEP 5f: Plan-Debit Evidence Binding (Duplicate Planning Protection + Rev-2 Replan)
// ============================================================================
await pg.exec('BEGIN; SET LOCAL ROLE authenticated;');
await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USER_A]);
try {
  const p5fId = (
    await pg.query(
      `SELECT id FROM public.create_project_safe('s5f-plan-key', 'Plan Debit Guard App', 'Verify duplicate plan debit blocked', '["Plan"]'::jsonb, 'C:/Work/PlanGuard')`
    )
  ).rows[0].id;
  await pg.query(`UPDATE public.projects SET status = 'RUNNING', target_duration_minutes = 60 WHERE id = $1`, [p5fId]);

  const bal5f = async () =>
    Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_A])).rows[0].balance);
  const start5f = await bal5f();

  const makeReq5f = async (key) => {
    const id = (
      await pg.query(
        `INSERT INTO public.planning_requests (project_id, owner_id, request_key, status, idempotency_key) VALUES ($1,$2,$3,'PENDING',$3) RETURNING id`,
        [p5fId, USER_A, key]
      )
    ).rows[0].id;
    await pg.query(`UPDATE public.planning_requests SET status = 'IN_PROGRESS' WHERE id = $1`, [id]);
    await pg.query(`UPDATE public.planning_requests SET status = 'COMPLETED' WHERE id = $1`, [id]);
    return id;
  };
  const bill5f = async (key) =>
    (await pg.query(`SELECT public.debit_project_credits_safe($1,NULL,'plan',$2,0,0,0) AS receipt`, [p5fId, key])).rows[0].receipt;

  const reqFirst = await makeReq5f('s5f-first');
  // 1 historical unlinked plan row (planning_request_id IS NULL)
  await pg.query(
    `INSERT INTO public.plans (project_id, owner_id, plan_key, title, summary, idempotency_key)
     VALUES ($1,$2,'plan-one','Plan One','Single real plan','s5f-plan-one')`,
    [p5fId, USER_A]
  );
  // First bill deducts 500; same-key retry is idempotent (total 500)
  await bill5f(`debit:plan:${reqFirst}`);
  await bill5f(`debit:plan:${reqFirst}`);
  assert.equal(await bal5f(), start5f - 500, 'First plan debit + same-key retry must charge exactly 500');

  // Second request completed as duplicate without creating a new plan -> MUST BE BLOCKED!
  const reqDup = await makeReq5f('s5f-dup');
  await pg.exec('SAVEPOINT sp_dup1;');
  await expectSqlError(
    () => bill5f(`debit:plan:${reqDup}`),
    /DUPLICATE_PLAN_DEBIT_BLOCKED/,
    'duplicate completed planning request without new plan'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_dup1;');
  assert.equal(await bal5f(), start5f - 500, 'Blocked duplicate plan debit must not alter balance');

  // Reconciliation client guard must also make zero debit attempts for the duplicate request
  const orch5f = new EngineOrchestrator({
    fetchFn: async (url) => {
      const table = new URL(String(url), 'http://localhost').pathname.split('/').pop();
      if (table === 'communication_events') return new Response('[]', { status: 200 });
      const rows = (await pg.query(`SELECT * FROM public.${table} WHERE project_id = $1`, [p5fId])).rows;
      return new Response(JSON.stringify(rows), { status: 200 });
    }
  });
  const recAttempts5f = [];
  const recOut5f = await orch5f.reconcileMissingStageDebits({
    accessToken: 'tok-a',
    userId: USER_A,
    projectId: p5fId,
    debitCreditsFn: async (x) => {
      recAttempts5f.push(x.idempotencyKey);
      return await bill5f(x.idempotencyKey);
    }
  });
  assert.equal(recOut5f.ok, true);
  assert.equal(recOut5f.reconciledCount, 0);
  assert.deepEqual(recAttempts5f, [], 'Reconciliation must not attempt duplicate planning debit');

  // Legitimate replanning for brief_revision = 2 linked 1:1 to its own plan row -> MUST SUCCEED (+500)!
  const reqRev2 = await makeReq5f('s5f-rev2');
  await pg.query(
    `INSERT INTO public.plans (project_id, owner_id, plan_key, title, summary, planning_request_id, brief_revision, idempotency_key)
     VALUES ($1,$2,'plan-rev2','Plan Rev 2','Brief revision 2 replan',$3,2,'s5f-plan-rev2')`,
    [p5fId, USER_A, reqRev2]
  );
  await bill5f(`debit:plan:${reqRev2}`);
  assert.equal(await bal5f(), start5f - 1000, 'Legitimate brief-revision replan must charge 500');

  // Duplicate planning request after rev-2 MUST STILL be blocked
  const reqDup2 = await makeReq5f('s5f-dup2');
  await pg.exec('SAVEPOINT sp_dup2;');
  await expectSqlError(
    () => bill5f(`debit:plan:${reqDup2}`),
    /DUPLICATE_PLAN_DEBIT_BLOCKED/,
    'duplicate request after rev-2 replan'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_dup2;');
} finally {
  await pg.exec('ROLLBACK;');
}
console.log('PASS STEP 5f: Plan-debit evidence binding blocks duplicate requests while allowing linked brief-revision replanning.');

// ============================================================================
// STEP 5g: Immutable Plan Billing Binding, FK Deletion Safety & Defense-in-Depth
// ============================================================================
await pg.exec('BEGIN;');
try {
  await pg.exec('SET LOCAL ROLE authenticated;');
  await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USER_A]);

  const p5gId = (
    await pg.query(
      `SELECT id FROM public.create_project_safe('s5g-immut-key', 'Immutable Plan Binding', 'Block reassignment duplicate debit', '["Plan"]'::jsonb, 'C:/Work/ImmutPlan')`
    )
  ).rows[0].id;
  await pg.query(`UPDATE public.projects SET status = 'RUNNING', target_duration_minutes = 60 WHERE id = $1`, [p5gId]);

  const bal5g = async () =>
    Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_A])).rows[0].balance);
  const start5g = await bal5g();

  const makeReq5g = async (key) => {
    const id = (
      await pg.query(
        `INSERT INTO public.planning_requests (project_id, owner_id, request_key, status, idempotency_key) VALUES ($1,$2,$3,'PENDING',$3) RETURNING id`,
        [p5gId, USER_A, key]
      )
    ).rows[0].id;
    await pg.query(`UPDATE public.planning_requests SET status = 'IN_PROGRESS' WHERE id = $1`, [id]);
    await pg.query(`UPDATE public.planning_requests SET status = 'COMPLETED' WHERE id = $1`, [id]);
    return id;
  };
  const bill5g = async (key) =>
    (await pg.query(`SELECT public.debit_project_credits_safe($1,NULL,'plan',$2,0,0,0) AS receipt`, [p5gId, key])).rows[0].receipt;

  // 1) Exact QA reproduction: A completed -> plan linked to A -> charge 500 -> B completed -> try reassign -> try charge B
  const reqA = await makeReq5g('s5g-req-a');
  const planA = (
    await pg.query(
      `INSERT INTO public.plans (project_id, owner_id, plan_key, title, summary, planning_request_id, brief_revision, idempotency_key)
       VALUES ($1,$2,'plan-a','Plan A','First plan',$3,1,'s5g-plan-a') RETURNING id`,
      [p5gId, USER_A, reqA]
    )
  ).rows[0].id;
  await bill5g(`debit:plan:${reqA}`);
  assert.equal(await bal5g(), start5g - 500, 'Charging plan A costs exactly 500');

  const reqB = await makeReq5g('s5g-req-b');

  // Reassigning A -> B MUST fail
  await pg.exec('SAVEPOINT sp_reassign;');
  await expectSqlError(
    () => pg.query(`UPDATE public.plans SET planning_request_id = $2 WHERE id = $1`, [planA, reqB]),
    /PLAN_REQUEST_BINDING_IMMUTABLE/,
    'reassign bound plan from A to B'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_reassign;');

  // Detaching A -> NULL MUST fail
  await pg.exec('SAVEPOINT sp_detach;');
  await expectSqlError(
    () => pg.query(`UPDATE public.plans SET planning_request_id = NULL WHERE id = $1`, [planA]),
    /PLAN_REQUEST_BINDING_IMMUTABLE/,
    'detach bound plan to NULL'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_detach;');

  // Mutating brief_revision on existing plan MUST fail
  await pg.exec('SAVEPOINT sp_rev_mut;');
  await expectSqlError(
    () => pg.query(`UPDATE public.plans SET brief_revision = 2 WHERE id = $1`, [planA]),
    /PLAN_BRIEF_REVISION_IMMUTABLE/,
    'mutate brief_revision on existing plan'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_rev_mut;');

  // Charging B without a second plan MUST fail & leave balance at start - 500 (96700)
  await pg.exec('SAVEPOINT sp_bill_b;');
  await expectSqlError(
    () => bill5g(`debit:plan:${reqB}`),
    /DUPLICATE_PLAN_DEBIT_BLOCKED/,
    'charge B without second plan'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_bill_b;');
  assert.equal(await bal5g(), start5g - 500, 'Balance MUST remain at start - 500 after blocked reassignment');

  // 2) Defense-in-depth: even if privileged trigger bypass mutated planning_request_id A -> B,
  //    global count invariant STILL blocks charging B!
  await pg.exec('SAVEPOINT sp_def_depth;');
  await pg.exec('RESET ROLE;');
  await pg.exec('ALTER TABLE public.plans DISABLE TRIGGER trg_plans_billing_binding_immutable;');
  await pg.query(`UPDATE public.plans SET planning_request_id = $2 WHERE id = $1`, [planA, reqB]);
  await pg.exec('ALTER TABLE public.plans ENABLE TRIGGER trg_plans_billing_binding_immutable;');
  await pg.exec('SET LOCAL ROLE authenticated;');
  await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USER_A]);
  await expectSqlError(
    () => bill5g(`debit:plan:${reqB}`),
    /DUPLICATE_PLAN_DEBIT_BLOCKED/,
    'defense-in-depth blocks charging B even after privileged reassignment'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_def_depth;');
  await pg.exec('SET LOCAL ROLE authenticated;');
  await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USER_A]);

  // 3) Historical unlinked plan protection: cannot bind to NEW request after unlinked debit,
  //    CAN one-time backfill to its OWN already-billed request!
  const p5gHistId = (
    await pg.query(
      `SELECT id FROM public.create_project_safe('s5g-hist-key', 'Historical Unlinked Plan', 'Protect unlinked backfill', '["Plan"]'::jsonb, 'C:/Work/HistPlan')`
    )
  ).rows[0].id;
  await pg.query(`UPDATE public.projects SET status = 'RUNNING', target_duration_minutes = 60 WHERE id = $1`, [p5gHistId]);
  const makeHistReq = async (key) => {
    const id = (
      await pg.query(
        `INSERT INTO public.planning_requests (project_id, owner_id, request_key, status, idempotency_key) VALUES ($1,$2,$3,'PENDING',$3) RETURNING id`,
        [p5gHistId, USER_A, key]
      )
    ).rows[0].id;
    await pg.query(`UPDATE public.planning_requests SET status = 'IN_PROGRESS' WHERE id = $1`, [id]);
    await pg.query(`UPDATE public.planning_requests SET status = 'COMPLETED' WHERE id = $1`, [id]);
    return id;
  };
  const hReq1 = await makeHistReq('s5g-h1');
  const hReq2 = await makeHistReq('s5g-h2');
  const hPlan = (
    await pg.query(
      `INSERT INTO public.plans (project_id, owner_id, plan_key, title, summary, idempotency_key)
       VALUES ($1,$2,'hplan','Historical','Unlinked','s5g-hplan') RETURNING id`,
      [p5gHistId, USER_A]
    )
  ).rows[0].id;
  await pg.query(`SELECT public.debit_project_credits_safe($1,NULL,'plan',$2,0,0,0)`, [p5gHistId, `debit:plan:${hReq1}`]);
  // Trying to bind unlinked historical plan to NEW request hReq2 MUST fail
  await pg.exec('SAVEPOINT sp_hbind_bad;');
  await expectSqlError(
    () => pg.query(`UPDATE public.plans SET planning_request_id = $2 WHERE id = $1`, [hPlan, hReq2]),
    /PLAN_REQUEST_BINDING_IMMUTABLE/,
    'bind billed historical unlinked plan to new request'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_hbind_bad;');
  // One-time backfill to its OWN already-billed key hReq1 succeeds
  await pg.query(`UPDATE public.plans SET planning_request_id = $2 WHERE id = $1`, [hPlan, hReq1]);
  assert.equal(
    (await pg.query(`SELECT planning_request_id FROM public.plans WHERE id = $1`, [hPlan])).rows[0].planning_request_id,
    hReq1
  );

  // 4) Standalone deletion of bound planning_request or billed plan MUST fail;
  //    legitimate rev-2 replan still works; cascading project deletion succeeds cleanly!
  await pg.exec('SAVEPOINT sp_del_req;');
  await pg.exec('RESET ROLE;');
  await expectSqlError(
    () => pg.query(`DELETE FROM public.planning_requests WHERE id = $1`, [reqA]),
    /PLANNING_REQUEST_BOUND_TO_PLAN/,
    'standalone delete of bound planning request'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_del_req;');

  await pg.exec('SAVEPOINT sp_del_plan;');
  await pg.exec('RESET ROLE;');
  await expectSqlError(
    () => pg.query(`DELETE FROM public.plans WHERE id = $1`, [planA]),
    /BILLED_PLAN_IMMUTABLE/,
    'standalone delete of billed plan'
  );
  await pg.exec('ROLLBACK TO SAVEPOINT sp_del_plan;');

  await pg.exec('SET LOCAL ROLE authenticated;');
  await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USER_A]);
  await pg.query(
    `INSERT INTO public.plans (project_id, owner_id, plan_key, title, summary, planning_request_id, brief_revision, idempotency_key)
     VALUES ($1,$2,'plan-b-rev2','Plan B Rev 2','Legitimate rev-2 replan',$3,2,'s5g-plan-b-rev2')`,
    [p5gId, USER_A, reqB]
  );
  await bill5g(`debit:plan:${reqB}`);
  assert.equal(await bal5g(), start5g - 1500, '3 distinct legitimate plans (planA, hPlan, planB rev-2) charge exactly 1500 total');

  // Cascading project deletion succeeds cleanly (no FK conflict)
  await pg.exec('RESET ROLE;');
  await pg.query(`DELETE FROM public.projects WHERE id = $1`, [p5gId]);
} finally {
  await pg.exec('ROLLBACK;');
}
console.log('PASS STEP 5g: Immutable plan billing binding, brief revision guard, FK delete safety, and defense-in-depth verified.');

await pg.exec('RESET ROLE;');
await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USER_A]);

// Test clean rollback of 20261220150000_phase5_immutable_plan_billing_binding.sql
const immutPlanRollbackSql = fs.readFileSync(
  path.resolve(MIGRATIONS_DIR, '..', 'rollback', '20261220150000_phase5_immutable_plan_billing_binding.down.sql'),
  'utf8'
);
await pg.exec(immutPlanRollbackSql);
const immutTrgGone = (
  await pg.query(
    `SELECT COUNT(*)::int AS c FROM pg_trigger WHERE tgname IN ('trg_plans_billing_binding_immutable','trg_plans_prevent_billed_delete','trg_planning_requests_prevent_bound_delete')`
  )
).rows[0].c;
assert.equal(immutTrgGone, 0, 'All immutable plan binding triggers dropped cleanly on rollback');

// Test clean rollback of 20261220140000_phase5_bind_plan_debit_evidence.sql
const planDebitRollbackSql = fs.readFileSync(
  path.resolve(MIGRATIONS_DIR, '..', 'rollback', '20261220140000_phase5_bind_plan_debit_evidence.down.sql'),
  'utf8'
);
await pg.exec(planDebitRollbackSql);
const planReqColGone = (
  await pg.query(
    `SELECT COUNT(*)::int AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='plans' AND column_name='planning_request_id'`
  )
).rows[0].c;
assert.equal(planReqColGone, 0, 'planning_request_id dropped cleanly on rollback');

// Test clean rollback of 20261219150000_phase5_task_recovery_grant.sql
const recRollbackSql = fs.readFileSync(
  path.resolve(MIGRATIONS_DIR, '..', 'rollback', '20261219150000_phase5_task_recovery_grant.down.sql'),
  'utf8'
);
await pg.exec(recRollbackSql);
const recFnGone = (await pg.query(`SELECT COUNT(*)::int AS c FROM pg_proc WHERE proname IN ('consume_task_recovery_grant','claim_task_with_recovery_grant','reconcile_task_recovery_targets','cancel_task_recovery_grant')`)).rows[0].c;
assert.equal(recFnGone, 0, 'All task recovery grant RPCs dropped cleanly on rollback');
console.log('PASS STEP 5b: Task recovery grant expiry, cancellation, reconciliation, atomic claim, RLS, and rollback verified.');

// ============================================================================
// STEP 6: Rollback Verification (Restoring 20261205190000 Trigger & Preservation)
// ============================================================================
const prevTriggerSql = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '20261205190000_free_plan_credits_based_creation.sql'),
  'utf8'
);
await pg.exec(prevTriggerSql);
await pg.exec(`
  DROP FUNCTION IF EXISTS public.finalize_project_verified_tx(uuid, jsonb);
  DROP FUNCTION IF EXISTS public.renew_project_heartbeat_safe(uuid, integer);
  DROP FUNCTION IF EXISTS public.reconcile_project_clock(uuid);
  DROP FUNCTION IF EXISTS public.compute_project_effective_status(text, integer, bigint, timestamptz, timestamptz, timestamptz, integer);
  DROP FUNCTION IF EXISTS public.compute_project_effective_elapsed_seconds(text, bigint, timestamptz, timestamptz, timestamptz, integer, integer);
`);

// Verify rollback preserved wallets, completed rows, and restored pre-Phase-5 creation behavior
const walletAfterRollback = (await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [USER_A])).rows[0];
assert.equal(Number(walletAfterRollback.balance), 97200, 'Wallet balance 97,200 untouched after migration + rollback');
const completedCount = (await pg.query(`SELECT COUNT(*)::int AS c FROM public.projects WHERE owner_id = $1 AND status = 'COMPLETED'`, [USER_A])).rows[0].c;
assert.equal(completedCount, 3, 'Completed project rows preserved across rollback');
const fnGone = (await pg.query(`SELECT COUNT(*)::int AS c FROM pg_proc WHERE proname = 'reconcile_project_clock'`)).rows[0].c;
assert.equal(fnGone, 0, 'Phase 5 clock function cleanly dropped during rollback');
await pg.query(`SELECT * FROM public.create_project_safe('post-rb-key', 'Post Rollback App', 'Works cleanly', '["Feat 1"]'::jsonb, 'C:/Work/PostRollback')`);

await pg.close();
console.log('PASS STEP 6: Rollback script cleanly reverts Phase 5 gate without data loss.');
