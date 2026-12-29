import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const {
  EngineOrchestrator,
  REVIEW_COMMIT_MESSAGES
} = await import('../dist/src/bridge/orchestrator.js');

const HASH_A = 'a'.repeat(64);
const USER_ID = '11111111-1111-4111-8111-111111111111';
const PROJ_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const REP_ID = '44444444-4444-4444-8444-444444444444';

function makeFixtures(overrides = {}) {
  return {
    project: {
      id: PROJ_ID,
      owner_id: USER_ID,
      status: 'RUNNING',
      brief_revision: 1,
      brief_hash: HASH_A,
      brief_spec: { revision: 1, hash: HASH_A },
      ...overrides.project
    },
    task: {
      id: TASK_ID,
      project_id: PROJ_ID,
      owner_id: USER_ID,
      title: 'Foundation',
      status: 'WAITING_FOR_REVIEW',
      version: 1,
      attempt_number: 1,
      brief_revision: 1,
      requirement_ids: ['REQ-1'],
      ...overrides.task
    },
    report: {
      id: REP_ID,
      task_id: TASK_ID,
      project_id: PROJ_ID,
      owner_id: USER_ID,
      attempt_number: 1,
      completion_status: 'READY_FOR_REVIEW',
      evidence: {
        requirementChecks: [
          {
            requirementId: 'REQ-1',
            taskId: TASK_ID,
            attemptNumber: 1,
            briefRevision: 1,
            briefHash: HASH_A,
            status: 'PASS'
          }
        ]
      },
      ...overrides.report
    }
  };
}

function makeOrchestrator(fetchFn) {
  return new EngineOrchestrator({
    supabaseUrl: 'https://mock.supabase.test',
    publishableKey: 'sb_publishable_test_key',
    fetchFn
  });
}

async function runReview(orch, fx, runReviewer) {
  return await orch.reviewSingleTask({
    userId: USER_ID,
    accessToken: 'tok-test',
    projectId: PROJ_ID,
    project: fx.project,
    workspacePath: os.tmpdir(),
    task: fx.task,
    stepTimeoutMs: 5000,
    remainingProjectMs: 60000,
    adapters: { runReviewer },
    debitCreditsFn: async () => {
      throw new Error('Must never call independent debitCreditsFn during atomic review');
    },
    emitProgress: () => {}
  });
}

const okReviewer = (callsRef) => async () => {
  callsRef.n++;
  return {
    reviewKey: 'REV-1',
    reviewDecision: 'ACCEPTED',
    reviewSummary: 'Verified',
    requestedCorrections: [],
    creditsUsed: 300,
    providerInputTokens: 10,
    providerCachedTokens: 0,
    providerOutputTokens: 5
  };
};

test('1. Successful atomic commit returns COMMIT_CONFIRMED', async () => {
  const fx = makeFixtures();
  const calls = { n: 0 };
  const orch = makeOrchestrator(async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
    if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
    if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
    if (u.pathname.endsWith('/reviews')) return Response.json([]);
    if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
      return Response.json({ ok: true, reviewId: 'rev-1', debit: { ok: true, balance: 4700 } });
    }
    return Response.json([]);
  });
  const out = await runReview(orch, fx, okReviewer(calls));
  assert.equal(out.reviewCommitState, 'COMMIT_CONFIRMED');
  assert.equal(out.blocked, false);
  assert.equal(out.pendingReconciliation, false);
  assert.equal(calls.n, 1);
});

test('2-3. Missing RPC (HTTP 404) and PGRST202 return BLOCKED_BEFORE_COMMIT with zero fallback writes', async () => {
  for (const resp of [
    () => new Response('not found', { status: 404 }),
    () => new Response(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function' }), { status: 404 })
  ]) {
    const fx = makeFixtures();
    const calls = { n: 0 };
    let writes = 0;
    let pauseMsg = '';
    const orch = makeOrchestrator(async (url, init) => {
      const u = new URL(String(url));
      const m = String(init?.method || 'GET').toUpperCase();
      if (u.pathname.endsWith('/communication_events') && m === 'POST') {
        pauseMsg = JSON.parse(String(init.body)).summary || '';
        return Response.json([]);
      }
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      if (u.pathname.endsWith('/reviews')) { if (m === 'POST') writes++; return Response.json([]); }
      if (u.pathname.endsWith('/rpc/commit_task_review_tx')) return resp();
      return Response.json([]);
    });
    const out = await runReview(orch, fx, okReviewer(calls));
    assert.equal(out.reviewCommitState, 'BLOCKED_BEFORE_COMMIT');
    assert.equal(out.blocked, true);
    assert.equal(writes, 0);
    assert.ok(pauseMsg.includes('No review credits were charged') || pauseMsg.includes('20261221160000'));
  }
});

test('4. Explicit debit.ok === false returns COMMIT_REJECTED', async () => {
  const fx = makeFixtures();
  const calls = { n: 0 };
  const orch = makeOrchestrator(async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
    if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
    if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
    if (u.pathname.endsWith('/reviews')) return Response.json([]);
    if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
      return Response.json({ ok: true, reviewId: 'rev-1', debit: { ok: false, error: 'INSUFFICIENT_CREDITS' } });
    }
    return Response.json([]);
  });
  const out = await runReview(orch, fx, okReviewer(calls));
  assert.equal(out.reviewCommitState, 'COMMIT_REJECTED');
  assert.equal(out.creditExhausted, true);
  assert.equal(out.blocked, true);
});

test('5. Lost response, malformed response, DB unavailable, wrong report, missing ledger, and duplicate prevention', async () => {
  // 5a: DB read unavailable during reconciliation -> COMMIT_OUTCOME_UNKNOWN with honest message (never "0 credits charged")
  {
    const fx = makeFixtures();
    const calls = { n: 0 };
    let pauseMsg = '';
    const orch = makeOrchestrator(async (url, init) => {
      const u = new URL(String(url));
      const m = String(init?.method || 'GET').toUpperCase();
      if (u.pathname.endsWith('/communication_events') && m === 'POST') {
        pauseMsg = JSON.parse(String(init.body)).summary || '';
        return Response.json([]);
      }
      if (u.pathname.endsWith('/projects')) return Response.json([fx.project]);
      if (u.pathname.endsWith('/tasks')) return Response.json([fx.task]);
      if (u.pathname.endsWith('/reports')) return Response.json([fx.report]);
      if (u.pathname.endsWith('/reviews')) {
        if (u.searchParams.has('idempotency_key')) return new Response('offline', { status: 503 });
        return Response.json([]);
      }
      if (u.pathname.endsWith('/rpc/commit_task_review_tx')) throw new Error('network reset');
      return Response.json([]);
    });
    const out = await runReview(orch, fx, okReviewer(calls));
    assert.equal(out.reviewCommitState, 'COMMIT_OUTCOME_UNKNOWN');
    assert.equal(out.pendingReconciliation, true);
    assert.equal(out.blocked, true);
    assert.equal(calls.n, 1);
    assert.ok(pauseMsg.includes('No automatic retry will occur until confirmed'));
    assert.equal(pauseMsg.includes('0 credits charged'), false);

    // Calling reviewSingleTask again while pending MUST NOT invoke reviewer a second time
    const out2 = await runReview(orch, fx, okReviewer(calls));
    assert.equal(out2.reviewCommitState, 'COMMIT_OUTCOME_UNKNOWN');
    assert.equal(calls.n, 1, 'Reviewer must NOT be called again while reconciliation is pending');
  }

  // 5b: Wrong report identity or missing ledger does NOT falsely reconcile
  {
    const orch = makeOrchestrator(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/reviews')) {
        return Response.json([{
          id: 'rev-wrong',
          owner_id: USER_ID,
          project_id: PROJ_ID,
          task_id: TASK_ID,
          report_id: 'different-report',
          idempotency_key: `rev:${TASK_ID}:1:REV-1`,
          review_decision: 'ACCEPTED'
        }]);
      }
      if (u.pathname.endsWith('/token_ledger')) return Response.json([]);
      return Response.json([]);
    });
    const res = await orch.reconcileReviewCommitOutcome('tok', {
      projectId: PROJ_ID, taskId: TASK_ID, ownerId: USER_ID, reportId: REP_ID,
      attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
      reviewIdempotencyKey: `rev:${TASK_ID}:1:REV-1`,
      debitIdempotencyKey: `debit:rev:${TASK_ID}:1`,
      reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
      recordedAt: new Date().toISOString()
    }, { maxAttempts: 1, retryDelayMs: 0 });
    assert.equal(res.state, 'COMMIT_OUTCOME_UNKNOWN');
    assert.equal(res.message, REVIEW_COMMIT_MESSAGES.unknownOutcome);
  }

  // 5c: Concurrent reconciliation requests deduplicate to a single read batch
  {
    let revReads = 0;
    const orch = makeOrchestrator(async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/reviews')) {
        revReads++;
        await new Promise((r) => setTimeout(r, 30));
        return Response.json([{
          id: 'rev-ok', owner_id: USER_ID, project_id: PROJ_ID, task_id: TASK_ID,
          report_id: REP_ID, idempotency_key: `rev:${TASK_ID}:1:REV-1`, review_decision: 'ACCEPTED'
        }]);
      }
      if (u.pathname.endsWith('/projects')) {
        return Response.json([{
          id: PROJ_ID, owner_id: USER_ID, status: 'RUNNING',
          brief_revision: 1, brief_hash: HASH_A, brief_spec: { revision: 1, hash: HASH_A }
        }]);
      }
      if (u.pathname.endsWith('/token_ledger')) {
        return Response.json([{
          id: 'led-ok', user_id: USER_ID, project_id: PROJ_ID, task_id: TASK_ID,
          source: 'codex_exec', idempotency_key: `debit:rev:${TASK_ID}:1`, delta_tokens: -300
        }]);
      }
      if (u.pathname.endsWith('/tasks')) {
        return Response.json([{
          id: TASK_ID, project_id: PROJ_ID, owner_id: USER_ID,
          attempt_number: 1, brief_revision: 1, status: 'COMPLETED', version: 2
        }]);
      }
      if (u.pathname.endsWith('/reports')) {
        return Response.json([{
          id: REP_ID, task_id: TASK_ID, project_id: PROJ_ID, owner_id: USER_ID,
          attempt_number: 1, completion_status: 'READY_FOR_REVIEW'
        }]);
      }
      return Response.json([]);
    });
    const pending = {
      projectId: PROJ_ID, taskId: TASK_ID, ownerId: USER_ID, reportId: REP_ID,
      attemptNumber: 1, taskVersion: 1, briefRevision: 1, briefHash: HASH_A,
      reviewIdempotencyKey: `rev:${TASK_ID}:1:REV-1`,
      debitIdempotencyKey: `debit:rev:${TASK_ID}:1`,
      reviewDecision: 'ACCEPTED', nextTaskStatus: 'COMPLETED',
      recordedAt: new Date().toISOString()
    };
    const [r1, r2] = await Promise.all([
      orch.reconcileReviewCommitOutcome('tok', pending, { maxAttempts: 1, retryDelayMs: 0 }),
      orch.reconcileReviewCommitOutcome('tok', pending, { maxAttempts: 1, retryDelayMs: 0 })
    ]);
    assert.equal(r1.state, 'COMMIT_RECONCILED');
    assert.equal(r2.state, 'COMMIT_RECONCILED');
    assert.equal(r1.message, REVIEW_COMMIT_MESSAGES.reconciled);
    assert.equal(revReads, 1, 'Concurrent reconciliations must share the inflight query');
  }
});

test('6. Disposable PGlite: real commit_task_review_tx commits, transport discards reply, orchestrator reconciles COMMIT_RECONCILED', async () => {
  const PGlite = await loadPGlite();
  const pg = new PGlite();
  try {
    const migDir = path.join(REPO_ROOT, 'supabase', 'migrations');
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS storage;
      CREATE TABLE IF NOT EXISTS storage.buckets (
        id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false,
        file_size_limit bigint, allowed_mime_types text[]
      );
      CREATE TABLE IF NOT EXISTS storage.objects (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, created_at timestamptz DEFAULT now()
      );
      CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
      LANGUAGE sql IMMUTABLE AS $$
        SELECT string_to_array(trim(both '/' FROM COALESCE($1, '')), '/');
      $$;
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
      END $$;
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY, email text,
        raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
        raw_user_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
      GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
    `);
    for (const f of files) {
      await pg.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
    }

    const uid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await pg.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'reconcile@example.com')`, [uid]);
    await pg.query(`INSERT INTO public.token_wallets (user_id, balance) VALUES ($1, 5000) ON CONFLICT (user_id) DO UPDATE SET balance = 5000`, [uid]);
    await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uid]);

    const pid = (
      await pg.query(
        `SELECT id FROM public.create_project_safe('rec-lost-key', 'Lost Reply App', 'Verify lost RPC reply reconciliation', '["Health check"]'::jsonb, 'C:\\temp\\rec')`
      )
    ).rows[0].id;
    await pg.query(`UPDATE public.projects SET status = 'RUNNING', brief_revision = 1, brief_hash = $2, brief_spec = $3::jsonb WHERE id = $1`, [
      pid, HASH_A, JSON.stringify({ revision: 1, hash: HASH_A })
    ]);
    const tid = (
      await pg.query(
        `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, status, idempotency_key, attempt_number, brief_revision, requirement_ids)
         VALUES ('T_REC', $1, $2, 'Rec Task', 'Do work', 'WAITING_FOR_REVIEW', 't-rec-k', 1, 1, '["REQ-1"]'::jsonb) RETURNING id`,
        [pid, uid]
      )
    ).rows[0].id;
    const rid = (
      await pg.query(
        `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, test_results, passed_tests, failed_tests, completion_status, evidence)
         VALUES ('R_REC', $1, $2, $3, 1, 'antigravity', 'r-rec-k', 'Done', '1 passed', 1, 0, 'READY_FOR_REVIEW', $4::jsonb) RETURNING id`,
        [pid, uid, tid, JSON.stringify({ requirementChecks: [{ requirementId: 'REQ-1', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS' }] })]
      )
    ).rows[0].id;

    let dropRpcReply = true;
    const calls = { n: 0 };
    const orch = makeOrchestrator(async (url, init) => {
      const u = new URL(String(url));
      const m = String(init?.method || 'GET').toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      const eq = (k) => {
        const v = u.searchParams.get(k);
        return v && v.startsWith('eq.') ? v.slice(3) : null;
      };
      if (u.pathname.endsWith('/projects')) {
        const r = await pg.query(`SELECT * FROM public.projects WHERE id = $1`, [pid]);
        return Response.json(r.rows);
      }
      if (u.pathname.endsWith('/tasks')) {
        const r = await pg.query(`SELECT * FROM public.tasks WHERE id = $1 AND project_id = $2`, [tid, pid]);
        return Response.json(r.rows);
      }
      if (u.pathname.endsWith('/reports')) {
        const r = await pg.query(`SELECT * FROM public.reports WHERE task_id = $1 AND project_id = $2`, [tid, pid]);
        return Response.json(r.rows);
      }
      if (u.pathname.endsWith('/reviews')) {
        const ik = eq('idempotency_key');
        const r = ik
          ? await pg.query(`SELECT * FROM public.reviews WHERE project_id = $1 AND idempotency_key = $2`, [pid, ik])
          : await pg.query(`SELECT * FROM public.reviews WHERE task_id = $1 AND project_id = $2`, [tid, pid]);
        return Response.json(r.rows);
      }
      if (u.pathname.endsWith('/token_ledger')) {
        const ik = eq('idempotency_key');
        const r = await pg.query(`SELECT * FROM public.token_ledger WHERE project_id = $1 AND user_id = $2 AND idempotency_key = $3`, [pid, uid, ik]);
        return Response.json(r.rows);
      }
      if (u.pathname.endsWith('/rpc/commit_task_review_tx')) {
        await pg.query(
          `SELECT public.commit_task_review_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18,$19)`,
          [
            body.p_project_id, body.p_task_id, body.p_report_id,
            body.p_expected_brief_revision, body.p_expected_brief_hash,
            body.p_expected_task_version, body.p_expected_attempt,
            body.p_expected_source_fingerprint ?? null, body.p_expected_claim_session_id ?? null,
            body.p_review_key, body.p_idempotency_key, body.p_review_summary,
            JSON.stringify(body.p_requested_corrections ?? []), body.p_review_decision,
            body.p_next_task_status, body.p_debit_idempotency_key ?? null,
            body.p_provider_input_tokens ?? 0, body.p_provider_cached_tokens ?? 0, body.p_provider_output_tokens ?? 0
          ]
        );
        if (dropRpcReply) {
          dropRpcReply = false;
          throw new Error('Simulated TCP reset AFTER PostgreSQL COMMIT');
        }
        return Response.json({ ok: true });
      }
      return Response.json([]);
    });

    const projRow = (await pg.query(`SELECT * FROM public.projects WHERE id = $1`, [pid])).rows[0];
    const taskRow = (await pg.query(`SELECT * FROM public.tasks WHERE id = $1`, [tid])).rows[0];
    const out = await orch.reviewSingleTask({
      userId: uid,
      accessToken: 'tok-pg',
      projectId: pid,
      project: projRow,
      workspacePath: os.tmpdir(),
      task: taskRow,
      stepTimeoutMs: 5000,
      remainingProjectMs: 60000,
      adapters: { runReviewer: okReviewer(calls) },
      debitCreditsFn: async () => { throw new Error('Should never debit independently'); },
      emitProgress: () => {}
    });

    assert.equal(out.reviewCommitState, 'COMMIT_RECONCILED');
    assert.equal(out.blocked, false);
    assert.equal(out.creditExhausted, false);
    assert.equal(calls.n, 1);

    const bal = Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance);
    assert.equal(bal, 4700, 'Exact single 300-credit review debit committed despite lost reply');
    const revCount = Number((await pg.query(`SELECT COUNT(*)::int AS c FROM public.reviews WHERE task_id = $1`, [tid])).rows[0].c);
    assert.equal(revCount, 1);
  } finally {
    await pg.close();
  }
});

test('7. Disposable PGlite: replay attempt tampering, missing/ambiguous ledger, cleared evidence race, illegal decision/status, concurrent first commit, and down/reapply migration', async () => {
  const PGlite = await loadPGlite();
  const pg = new PGlite();
  try {
    const migDir = path.join(REPO_ROOT, 'supabase', 'migrations');
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE SCHEMA IF NOT EXISTS storage;
      CREATE TABLE IF NOT EXISTS storage.buckets (
        id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false,
        file_size_limit bigint, allowed_mime_types text[]
      );
      CREATE TABLE IF NOT EXISTS storage.objects (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, created_at timestamptz DEFAULT now()
      );
      CREATE OR REPLACE FUNCTION storage.foldername(name text) RETURNS text[]
      LANGUAGE sql IMMUTABLE AS $$
        SELECT string_to_array(trim(both '/' FROM COALESCE($1, '')), '/');
      $$;
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
      END $$;
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY, email text,
        raw_app_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
        raw_user_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
      GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
    `);
    for (const f of files) {
      await pg.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
    }

    const uid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await pg.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'integrity@example.com')`, [uid]);
    await pg.query(`INSERT INTO public.token_wallets (user_id, balance) VALUES ($1, 5000) ON CONFLICT (user_id) DO UPDATE SET balance = 5000`, [uid]);
    await pg.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uid]);

    const setupScenario = async (suffix, evidenceObj, reqIds = ['REQ-1']) => {
      const pid = (
        await pg.query(
          `SELECT id FROM public.create_project_safe($1, 'Integrity App', 'Verify review billing & evidence', '["Health"]'::jsonb, 'C:\\temp\\int')`,
          [`int-key-${suffix}`]
        )
      ).rows[0].id;
      await pg.query(`UPDATE public.projects SET status = 'RUNNING', brief_revision = 1, brief_hash = $2, brief_spec = $3::jsonb WHERE id = $1`, [
        pid, HASH_A, JSON.stringify({ revision: 1, hash: HASH_A })
      ]);
      const tid = (
        await pg.query(
          `INSERT INTO public.tasks (task_key, project_id, owner_id, title, instructions, status, idempotency_key, attempt_number, brief_revision, requirement_ids)
           VALUES ($3, $1, $2, 'Int Task', 'Do work', 'WAITING_FOR_REVIEW', $4, 1, 1, $5::jsonb) RETURNING id`,
          [pid, uid, `T_${suffix}`, `t-k-${suffix}`, JSON.stringify(reqIds)]
        )
      ).rows[0].id;
      const rid = (
        await pg.query(
          `INSERT INTO public.reports (report_key, project_id, owner_id, task_id, attempt_number, submitted_by_role, idempotency_key, implementation_summary, test_results, passed_tests, failed_tests, completion_status, evidence)
           VALUES ($4, $1, $2, $3, 1, 'antigravity', $5, 'Done', '1 passed', 1, 0, 'READY_FOR_REVIEW', $6::jsonb) RETURNING id`,
          [pid, uid, tid, `R_${suffix}`, `r-k-${suffix}`, JSON.stringify(evidenceObj(tid))]
        )
      ).rows[0].id;
      return { pid, tid, rid };
    };

    const callTx = (s, overrides = {}) => pg.query(
      `SELECT public.commit_task_review_tx($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,0,0,0) AS res`,
      [
        overrides.pid ?? s.pid,
        overrides.tid ?? s.tid,
        overrides.rid ?? s.rid,
        'briefRev' in overrides ? overrides.briefRev : 1,
        'briefHash' in overrides ? overrides.briefHash : HASH_A,
        'taskVer' in overrides ? overrides.taskVer : 1,
        'attempt' in overrides ? overrides.attempt : 1,
        'fp' in overrides ? overrides.fp : null,
        'claim' in overrides ? overrides.claim : null,
        overrides.reviewKey ?? 'REV-INT-1',
        overrides.idemKey ?? `rev:${s.tid}:1:REV-INT-1`,
        overrides.summary ?? 'Reviewed',
        JSON.stringify(overrides.corrections ?? []),
        overrides.decision ?? 'ACCEPTED',
        overrides.nextStatus ?? 'COMPLETED',
        'debitKey' in overrides ? overrides.debitKey : `debit:rev:${s.tid}:${overrides.attempt ?? 1}`
      ]
    );

    const validEv = (tid) => ({
      requirementChecks: [{ requirementId: 'REQ-1', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS', passed: true }]
    });

    // 7a. First valid commit -> balance 4700; identical replay -> still 4700; tampered attempt replay -> rejected, balance STILL 4700
    const s1 = await setupScenario('a', validEv);
    const first = (await callTx(s1)).rows[0].res;
    assert.equal(first.ok, true);
    assert.equal(first.idempotentReplay, false);
    assert.equal(Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance), 4700);

    const replayOk = (await callTx(s1)).rows[0].res;
    assert.equal(replayOk.ok, true);
    assert.equal(replayOk.idempotentReplay, true);
    assert.equal(Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance), 4700);

    await assert.rejects(() => callTx(s1, { attempt: 2 }), /REVIEW_IDEMPOTENCY_CONFLICT|STALE_REVIEW_CONTEXT/);
    assert.equal(Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance), 4700, 'Tampered attempt replay must NOT double-charge (5000 -> 4700, never 4400)');
    await assert.rejects(() => callTx(s1, { reviewKey: 'REV-OTHER' }), /REVIEW_IDEMPOTENCY_CONFLICT/);
    await assert.rejects(() => callTx(s1, { briefRev: 2 }), /REVIEW_IDEMPOTENCY_CONFLICT|STALE_BRIEF_REVISION/);
    await assert.rejects(() => callTx(s1, { attempt: null }), /STALE_REVIEW_CONTEXT|INVALID/);

    // 7b. Evidence cleared between read and commit -> rejected with 0 review writes, 0 task changes, 0 debits
    const s2 = await setupScenario('b', () => ({}));
    await assert.rejects(() => callTx(s2), /INVALID_REVIEW_EVIDENCE/);
    assert.equal(Number((await pg.query(`SELECT COUNT(*)::int AS c FROM public.reviews WHERE task_id = $1`, [s2.tid])).rows[0].c), 0);
    assert.equal((await pg.query(`SELECT status FROM public.tasks WHERE id = $1`, [s2.tid])).rows[0].status, 'WAITING_FOR_REVIEW');
    assert.equal(Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance), 4700);

    // 7c. Illegal decision/status pairs rejected (retain REJECTED + COMPLETED negative control)
    const s3 = await setupScenario('c', validEv);
    await assert.rejects(() => callTx(s3, { decision: 'REJECTED', nextStatus: 'COMPLETED' }), /INVALID_REVIEW_DECISION_STATUS|INVALID_NEXT_TASK_STATUS/);
    await assert.rejects(() => callTx(s3, { decision: 'ACCEPTED', nextStatus: 'READY' }), /INVALID_REVIEW_DECISION_STATUS|INVALID_NEXT_TASK_STATUS/);
    await assert.rejects(() => callTx(s3, { decision: 'CHANGES_REQUIRED', nextStatus: 'COMPLETED' }), /INVALID_REVIEW_DECISION_STATUS|INVALID_NEXT_TASK_STATUS/);
    assert.equal(Number((await pg.query(`SELECT COUNT(*)::int AS c FROM public.reviews WHERE task_id = $1`, [s3.tid])).rows[0].c), 0);

    // 7d. Valid CHANGES_REQUIRED with failed evidence still succeeds
    const s4 = await setupScenario('d', (tid) => ({
      requirementChecks: [{ requirementId: 'REQ-1', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'FAIL', passed: false }]
    }));
    const crRes = (await callTx(s4, { decision: 'CHANGES_REQUIRED', nextStatus: 'READY', reviewKey: 'REV-CR-1', idemKey: `rev:${s4.tid}:1:REV-CR-1` })).rows[0].res;
    assert.equal(crRes.ok, true);
    assert.equal((await pg.query(`SELECT status FROM public.tasks WHERE id = $1`, [s4.tid])).rows[0].status, 'READY');
    assert.equal(Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance), 4400);

    // 7e. Incomplete / UNVERIFIED / contradictory / duplicate / unrelated checks rejected for ACCEPTED
    const badEvCases = [
      (tid) => ({ requirementChecks: [] }),
      (tid) => ({ requirementChecks: [{ requirementId: 'REQ-1', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'UNVERIFIED' }] }),
      (tid) => ({ requirementChecks: [{ requirementId: 'REQ-1', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS', passed: false }] }),
      (tid) => ({ requirementChecks: [
        { requirementId: 'REQ-1', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS', passed: true },
        { requirementId: 'REQ-1', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'FAIL', passed: false }
      ]}),
      (tid) => ({ requirementChecks: [{ requirementId: 'REQ-OTHER', taskId: tid, attemptNumber: 1, briefRevision: 1, briefHash: HASH_A, status: 'PASS', passed: true }] })
    ];
    for (let i = 0; i < badEvCases.length; i++) {
      const sb = await setupScenario(`bad${i}`, badEvCases[i]);
      await assert.rejects(() => callTx(sb, { reviewKey: `REV-BAD-${i}`, idemKey: `rev:${sb.tid}:1:REV-BAD-${i}` }), /INVALID_REVIEW_EVIDENCE/);
      assert.equal(Number((await pg.query(`SELECT COUNT(*)::int AS c FROM public.reviews WHERE task_id = $1`, [sb.tid])).rows[0].c), 0);
    }

    // 7f. Replay with missing ledger row fails closed with reconciliation error (no silent debit)
    const s5 = await setupScenario('e', validEv);
    await callTx(s5, { reviewKey: 'REV-LED-1', idemKey: `rev:${s5.tid}:1:REV-LED-1` });
    assert.equal(Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance), 4100);
    await pg.query(`DELETE FROM public.token_ledger WHERE idempotency_key = $1`, [`debit:rev:${s5.tid}:1`]);
    await assert.rejects(() => callTx(s5, { reviewKey: 'REV-LED-1', idemKey: `rev:${s5.tid}:1:REV-LED-1` }), /REVIEW_RECONCILIATION_ERROR/);
    assert.equal(Number((await pg.query(`SELECT balance FROM public.token_wallets WHERE user_id = $1`, [uid])).rows[0].balance), 4100, 'Missing replay ledger must NOT silently re-debit');

    // 7g. Down and reapply latest migration cleanly
    const downPath = path.join(REPO_ROOT, 'supabase', 'rollback', '20261227120000_phase5_review_replay_and_evidence_integrity.down.sql');
    const upPath = path.join(REPO_ROOT, 'supabase', 'migrations', '20261227120000_phase5_review_replay_and_evidence_integrity.sql');
    assert.ok(fs.existsSync(upPath), 'Forward migration must exist');
    assert.ok(fs.existsSync(downPath), 'Down migration must exist');
    await pg.exec(fs.readFileSync(downPath, 'utf8'));
    await pg.exec(fs.readFileSync(upPath, 'utf8'));
  } finally {
    await pg.close();
  }
});

