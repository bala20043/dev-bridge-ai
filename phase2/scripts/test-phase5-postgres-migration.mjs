import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
// Issue valid grant for rev 2, attempt 2 -> 3
const gRow = (
  await pg.query(
    `SELECT * FROM public.issue_task_recovery_grant($1, $2, 2, 2, $3, 'Reconciled target scope', 'rec-idem-1', '["package.json","scripts/build.js","src/**","backend/src/**","test/**"]'::jsonb, 900)`,
    [pRecId, tRecId, scopeDigest]
  )
).rows[0];
assert.equal(gRow.status, 'AUTHORIZED');
assert.equal(Number(gRow.authorized_attempt), 3);

// Expiry cleanup: expired AUTHORIZED row must reject replay of same key AND allow fresh key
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

// Valid atomic claim succeeds ONCE (BLOCKED -> READY -> CLAIMED + grant CONSUMED in one tx)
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
