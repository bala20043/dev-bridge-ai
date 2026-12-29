import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const { RecoveryManager } = await import('../dist/src/core/recovery-manager.js');
const { parseProjectBrief } = await import('../dist/src/verification/brief-parser.js');

function makeFixture() {
  const userId = '11111111-1111-4111-8111-111111111111';
  const projId = '22222222-2222-4222-8222-222222222222';
  const taskId = '33333333-3333-4333-8333-333333333333';
  const legacyBrief = {
    version: 2,
    name: 'Demo',
    description: '',
    rawFeatures: 'MODULE 7 — Backend and Database\n- Implement GET /api/health returning JSON.',
    projectTypes: ['Website'],
    languages: 'JavaScript',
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
  const project = {
    id: projId, owner_id: userId, name: 'Demo', description: '',
    brief_spec: structuredClone(legacyBrief), brief_hash: legacyBrief.hash, brief_revision: 1,
    project_types: ['Website'], preferred_languages: 'JavaScript', target_duration_minutes: 120,
    requirements: legacyBrief.requirements.map((r) => r.sourceText)
  };
  const task = {
    id: taskId, project_id: projId, owner_id: userId, title: 'Foundation',
    brief_revision: 1, requirement_ids: ['REQ-fcd1b5d3', 'REQ-2a1aef28']
  };
  return { userId, projId, taskId, legacyBrief, project, task };
}

function runWithConfirmReadback(confirmHandler) {
  const f = makeFixture();
  let rpcCalled = false;
  const fetchFn = async (url, init = {}) => {
    const k = new URL(url).pathname.split('/').pop();
    if (k === 'apply_brief_reconciliation_tx') {
      rpcCalled = true;
      const b = JSON.parse(String(init.body));
      return Response.json({
        ok: true,
        snapshotId: 'snap-1',
        idempotentReplay: false,
        previousBriefRevision: 1,
        briefRevision: 2,
        briefHash: b.p_new_brief_hash,
        status: 'APPLIED'
      });
    }
    if (k === 'projects') {
      if (!rpcCalled) return Response.json([f.project]);
      return confirmHandler('projects', f);
    }
    if (k === 'tasks') {
      if (!rpcCalled) return Response.json([f.task]);
      return confirmHandler('tasks', f);
    }
    return Response.json([]);
  };
  const m = new RecoveryManager({
    supabaseUrl: 'https://fixture.invalid',
    publishableKey: 'test',
    fetchFn,
    stateManager: {},
    workspaceManager: {},
    eventManager: {}
  });
  return { m, f };
}

test('1. HTTP 503 during authoritative readback returns RECONCILIATION_CONFIRMATION_PENDING (never fake success)', async () => {
  const { m, f } = runWithConfirmReadback(() => new Response('Service Unavailable', { status: 503 }));
  const res = await m.applyBriefReconciliation(f.userId, 'Bearer t', {
    projectId: f.projId, approvedByUser: true, expectedBriefRevision: 1, idempotencyKey: 'k-503'
  });
  assert.equal(res.ok, false);
  assert.equal(res.body.code, 'RECONCILIATION_CONFIRMATION_PENDING');
  assert.equal(res.body.confirmationPending, true);
  assert.equal(res.body.originalIdempotencyKey, 'k-503');
  assert.match(res.body.message, /Changes may have been saved, but DevBridge could not confirm/);
});

test('2. Empty, invalid JSON, non-array, empty array, multiple rows, and missing revision fail closed', async () => {
  const badResponses = [
    () => new Response('', { status: 200 }),
    () => new Response('{not-json', { status: 200 }),
    () => Response.json({ id: 'x' }),
    () => Response.json([]),
    (tbl, f) => Response.json([f.project, f.project]),
    (tbl, f) => Response.json([{ id: f.projId, owner_id: f.userId, brief_hash: f.legacyBrief.hash }])
  ];
  for (const fn of badResponses) {
    const { m, f } = runWithConfirmReadback(fn);
    const res = await m.applyBriefReconciliation(f.userId, 'Bearer t', {
      projectId: f.projId, approvedByUser: true, expectedBriefRevision: 1
    });
    assert.equal(res.ok, false);
    assert.equal(res.body.code, 'RECONCILIATION_CONFIRMATION_PENDING');
  }
});

test('3. Valid-looking 64-hex WRONG brief_hash fails AUTHORITATIVE_HASH_MISMATCH', async () => {
  const wrongHash = 'a'.repeat(64);
  const { m, f } = runWithConfirmReadback((tbl, fx) => {
    if (tbl === 'projects') {
      return Response.json([{ id: fx.projId, owner_id: fx.userId, brief_revision: 2, brief_hash: wrongHash, brief_spec: { hash: wrongHash } }]);
    }
    return Response.json([{ id: fx.taskId, owner_id: fx.userId, project_id: fx.projId, brief_revision: 2, requirement_ids: ['REQ-fcd8a34b'] }]);
  });
  const res = await m.applyBriefReconciliation(f.userId, 'Bearer t', {
    projectId: f.projId, approvedByUser: true, expectedBriefRevision: 1
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'AUTHORITATIVE_HASH_MISMATCH');
});

test('4. Project revision updated while task revision remains stale fails AUTHORITATIVE_REVISION_MISMATCH', async () => {
  const { m, f } = runWithConfirmReadback((tbl, fx) => {
    const newSpec = parseProjectBrief({
      projectId: fx.projId,
      name: fx.project.name,
      description: fx.project.description,
      rawFeatures: fx.legacyBrief.rawFeatures,
      projectTypes: fx.project.project_types,
      languages: fx.project.preferred_languages,
      instructions: '',
      targetDurationMinutes: fx.project.target_duration_minutes,
      revision: 2
    });
    if (tbl === 'projects') {
      return Response.json([{ id: fx.projId, owner_id: fx.userId, brief_revision: 2, brief_hash: newSpec.hash, brief_spec: newSpec }]);
    }
    return Response.json([{ id: fx.taskId, owner_id: fx.userId, project_id: fx.projId, brief_revision: 1, requirement_ids: ['REQ-fcd8a34b'] }]);
  });
  const res = await m.applyBriefReconciliation(f.userId, 'Bearer t', {
    projectId: f.projId, approvedByUser: true, expectedBriefRevision: 1
  });
  assert.equal(res.ok, false);
  assert.equal(res.body.code, 'AUTHORITATIVE_REVISION_MISMATCH');
});

test('5. Extension UI shows pending-confirmation warning (never success toast) on RECONCILIATION_CONFIRMATION_PENDING', async () => {
  const toasts = [];
  const buttons = [];
  const win = {
    DevBridge: {
      State: { get: () => ({ auth: { status: 'signed_in', accessToken: 'tok' } }) },
      BackendService: {
        briefReconcileApply: async () => ({
          ok: false,
          status: 503,
          body: {
            ok: false,
            code: 'RECONCILIATION_CONFIRMATION_PENDING',
            confirmationPending: true,
            message: 'Changes may have been saved, but DevBridge could not confirm the database result. Check status before retrying.'
          }
        })
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, 'extension', 'js', 'services', 'task-service.js'), 'utf8'), { window: win, console });
  const svc = win.DevBridge.TaskService;
  svc.preflightTaskRecovery = async () => ({
    ok: true, taskId: 't', projectId: 'p', briefRevision: 1, nextAuthorizedAttempt: 3, scopeDigest: 'x'.repeat(64),
    briefReconciliation: { safeToApply: true, briefHash: 'f'.repeat(64), mappings: [] }
  });
  const el = (tag, props, children) => { if (tag === 'button') buttons.push([children, props]); return { ...props, children }; };
  await svc.openRecoveryModal('t', { openModal() {}, closeModal() {}, toast: (m, tone) => toasts.push({ m, tone }), el });
  await buttons.find(([label]) => label === 'Approve Changes')[1].onClick();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].tone, 'warning');
  assert.match(toasts[0].m, /Changes may have been saved, but DevBridge could not confirm/);
});

test('6. Missing brief_spec, altered content with copied hash, wrong task owner, duplicate IDs, emptyRequirements, staleSpecRevision, and badRPC all fail closed', async () => {
  for (const mode of ['missingSpec', 'differentContent', 'wrongTaskOwner', 'duplicateIds', 'emptyRequirements', 'staleSpecRevision', 'badRPC']) {
    let lastInput;
    const { m, f } = runWithConfirmReadback((tbl, fx) => {
      const b = lastInput;
      const spec = structuredClone(b.p_new_brief_spec);
      spec.revision = 2;
      if (mode === 'differentContent') spec.rawFeatures = 'tampered content with copied hash';
      if (mode === 'emptyRequirements') { spec.requirements = []; spec.mandatoryIds = []; }
      if (mode === 'staleSpecRevision') spec.revision = 1;
      if (tbl === 'projects') {
        return Response.json([{
          ...fx.project,
          brief_revision: 2,
          brief_hash: b.p_new_brief_hash,
          brief_spec: mode === 'missingSpec' ? null : spec
        }]);
      }
      const ids = b.p_task_updates[0].newRequirementIds;
      return Response.json([{
        ...fx.task,
        owner_id: mode === 'wrongTaskOwner' ? fx.projId : fx.userId,
        brief_revision: 2,
        requirement_ids: mode === 'duplicateIds' ? ids.concat(ids) : ids
      }]);
    });
    const origFetch = m.fetchFn;
    m.fetchFn = async (url, init) => {
      if (new URL(url).pathname.split('/').pop() === 'apply_brief_reconciliation_tx') {
        lastInput = JSON.parse(String(init.body));
        if (mode === 'badRPC') {
          return Response.json({
            ok: false,
            projectId: f.projId,
            snapshotId: '44444444-4444-4444-8444-444444444444',
            briefRevision: 2,
            briefHash: lastInput.p_new_brief_hash,
            status: 'APPLIED'
          });
        }
      }
      return origFetch(url, init);
    };
    const res = await m.applyBriefReconciliation(f.userId, 'Bearer t', {
      projectId: f.projId, approvedByUser: true, expectedBriefRevision: 1, idempotencyKey: `k-${mode}`
    });
    assert.equal(res.ok, false, `Mode ${mode} MUST be rejected`);
  }
});

