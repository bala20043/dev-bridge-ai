import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const {
  isReportEligibleForTaskReview,
  resolveAuthoritativeBriefIdentity
} = await import('../dist/src/core/execution-readiness.js');
const { EngineOrchestrator } = await import('../dist/src/bridge/orchestrator.js');
const {
  PROPOSAL_SCHEMA_VERSION,
  validateAndPromoteProposal,
  validateStructuredProposal
} = await import('../dist/src/runtime/proposal-pipeline.js');
const { computeWorkspaceSourceFingerprint } = await import('../dist/src/verification/evidence-verifier.js');

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_A_UPPER = 'A'.repeat(64);

function makeReport(overrides = {}) {
  return {
    id: 'rep-1',
    task_id: 't-1',
    project_id: 'p-1',
    owner_id: 'u-1',
    attempt_number: 2,
    completion_status: 'READY_FOR_REVIEW',
    evidence: {
      requirementChecks: [
        {
          requirementId: 'REQ-1',
          taskId: 't-1',
          attemptNumber: 2,
          briefRevision: 2,
          briefHash: HASH_A,
          status: 'PASS'
        }
      ]
    },
    ...overrides
  };
}

function makeReviewHarness(project, report, taskOverrides = {}) {
  let reviewerCalls = 0;
  let reviewWrites = 0;
  let debitCalls = 0;

  const orch = new EngineOrchestrator({
    supabaseUrl: 'https://mock.supabase.test',
    publishableKey: 'sb_publishable_test_key',
    fetchFn: async (url, init) => {
      const u = new URL(String(url));
      const method = String(init?.method || 'GET').toUpperCase();
      if (u.pathname.endsWith('/reports')) return Response.json(Array.isArray(report) ? report : [report]);
      if (u.pathname.endsWith('/reviews')) {
        if (method === 'POST' || method === 'PATCH') reviewWrites++;
        return Response.json([]);
      }
      if (u.pathname.endsWith('/tasks') && method === 'PATCH') {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        return Response.json([{ id: 't-1', version: 2, status: body.status || 'COMPLETED' }]);
      }
      return Response.json([]);
    }
  });

  return {
    run: () =>
      orch.reviewSingleTask({
        userId: 'u-1',
        accessToken: 'tok-test',
        projectId: 'p-1',
        project,
        workspacePath: os.tmpdir(),
        task: {
          id: 't-1',
          project_id: 'p-1',
          owner_id: 'u-1',
          title: 'Task 1',
          attempt_number: 2,
          brief_revision: 2,
          requirement_ids: ['REQ-1'],
          ...taskOverrides
        },
        stepTimeoutMs: 5000,
        remainingProjectMs: 60000,
        adapters: {
          runReviewer: async () => {
            reviewerCalls++;
            return { reviewKey: 'rk-1', reviewDecision: 'ACCEPTED', reviewSummary: 'ok', creditsUsed: 300 };
          }
        },
        debitCreditsFn: async () => {
          debitCalls++;
          return { ok: true, balance: 4700 };
        },
        emitProgress: () => {}
      }),
    getCounts: () => ({ reviewerCalls, reviewWrites, debitCalls })
  };
}

test('BRIEF 1: resolveAuthoritativeBriefIdentity handles matching, top-only, nested-only, uppercase, conflict, malformed, missing, and revision mismatch', () => {
  // Matching top-level and nested
  const both = resolveAuthoritativeBriefIdentity({
    project: { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A, brief_spec: { revision: 2, hash: HASH_A } },
    task: { brief_revision: 2 },
    expectedProjectId: 'p-1',
    expectedOwnerId: 'u-1'
  });
  assert.equal(both.ok, true);
  assert.equal(both.source, 'both_matched');
  assert.equal(both.briefHash, HASH_A);

  // Uppercase normalized
  const upper = resolveAuthoritativeBriefIdentity({
    project: { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A_UPPER, brief_spec: { revision: 2, hash: HASH_A } }
  });
  assert.equal(upper.ok, true);
  assert.equal(upper.briefHash, HASH_A);
  assert.equal(upper.normalizedFromUppercase, true);

  // Valid top-level-only compatibility
  const topOnly = resolveAuthoritativeBriefIdentity({
    project: { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A, brief_spec: { revision: 2 } }
  });
  assert.equal(topOnly.ok, true);
  assert.equal(topOnly.source, 'top_level_only');
  assert.equal(topOnly.briefHash, HASH_A);

  // Valid nested-only historical compatibility
  const nestedOnly = resolveAuthoritativeBriefIdentity({
    project: { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_spec: { revision: 2, hash: HASH_A } }
  });
  assert.equal(nestedOnly.ok, true);
  assert.equal(nestedOnly.source, 'nested_spec_only');
  assert.equal(nestedOnly.briefHash, HASH_A);

  // Conflicting top-level and nested hashes -> BRIEF_HASH_CONFLICT
  const conflict = resolveAuthoritativeBriefIdentity({
    project: { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A, brief_spec: { revision: 2, hash: HASH_B } }
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'BRIEF_HASH_CONFLICT');

  // Malformed hash -> INVALID_BRIEF_HASH
  for (const badHash of ['not-hex', '', '   ', 123, [HASH_A], 'a'.repeat(63)]) {
    const res = resolveAuthoritativeBriefIdentity({
      project: { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: badHash }
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_BRIEF_HASH');
  }

  // Missing both hashes -> MISSING_AUTHORITATIVE_BRIEF_HASH
  const missing = resolveAuthoritativeBriefIdentity({
    project: { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_spec: { revision: 2 } },
    requireHash: true
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'MISSING_AUTHORITATIVE_BRIEF_HASH');

  // Wrong owner / wrong project / stale revision
  assert.equal(
    resolveAuthoritativeBriefIdentity({
      project: { id: 'p-1', owner_id: 'other', brief_revision: 2, brief_hash: HASH_A },
      expectedOwnerId: 'u-1'
    }).code,
    'INVALID_BRIEF_IDENTITY'
  );
  assert.equal(
    resolveAuthoritativeBriefIdentity({
      project: { id: 'other', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A },
      expectedProjectId: 'p-1'
    }).code,
    'INVALID_BRIEF_IDENTITY'
  );
  assert.equal(
    resolveAuthoritativeBriefIdentity({
      project: { id: 'p-1', owner_id: 'u-1', brief_revision: 3, brief_hash: HASH_A },
      task: { brief_revision: 2 }
    }).code,
    'STALE_BRIEF_REVISION'
  );
});

test('BRIEF 2: Case A (top-level hash only + wrong report hash) and Case B (conflicting stored hashes) block reviewer, write, and debit', async () => {
  // CASE A: project.brief_hash = A, project.brief_spec.hash = missing, report evidence = B
  const caseA = makeReviewHarness(
    { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A, brief_spec: { revision: 2 } },
    makeReport({
      evidence: {
        requirementChecks: [
          { requirementId: 'REQ-1', taskId: 't-1', attemptNumber: 2, briefRevision: 2, briefHash: HASH_B, status: 'PASS' }
        ]
      }
    })
  );
  const outA = await caseA.run();
  assert.equal(outA.blocked, true);
  assert.deepEqual(caseA.getCounts(), { reviewerCalls: 0, reviewWrites: 0, debitCalls: 0 });

  // CASE B: project.brief_hash = A, project.brief_spec.hash = B, report evidence = B
  const caseB = makeReviewHarness(
    { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A, brief_spec: { revision: 2, hash: HASH_B } },
    makeReport({
      evidence: {
        requirementChecks: [
          { requirementId: 'REQ-1', taskId: 't-1', attemptNumber: 2, briefRevision: 2, briefHash: HASH_B, status: 'PASS' }
        ]
      }
    })
  );
  const outB = await caseB.run();
  assert.equal(outB.blocked, true);
  assert.deepEqual(caseB.getCounts(), { reviewerCalls: 0, reviewWrites: 0, debitCalls: 0 });

  // POSITIVE CONTROL: matching brief_hash & brief_spec.hash & valid bound report -> charged exactly once
  const caseOk = makeReviewHarness(
    { id: 'p-1', owner_id: 'u-1', brief_revision: 2, brief_hash: HASH_A, brief_spec: { revision: 2, hash: HASH_A } },
    makeReport()
  );
  const outOk = await caseOk.run();
  assert.equal(outOk.blocked, false);
  assert.deepEqual(caseOk.getCounts(), { reviewerCalls: 1, reviewWrites: 1, debitCalls: 1 });
});

test('PROPOSAL 1: validateStructuredProposal rejects unsafe paths, traversal, ADS, reserved names, unauthorized targets, commands, binaries, wrong bindings, and duplicates', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-prop-'));
  try {
    fs.writeFileSync(path.join(ws, 'index.js'), 'export const a = 1;\n', 'utf8');
    const fp = computeWorkspaceSourceFingerprint(ws, ['index.js']);
    const baseCtx = {
      projectId: 'p-1',
      taskId: 't-1',
      executionId: 'exec-1',
      briefRevision: 2,
      briefHash: HASH_A,
      sourceFingerprint: fp,
      approvedTargets: ['index.js'],
      workspaceDir: ws
    };
    const valid = {
      schemaVersion: PROPOSAL_SCHEMA_VERSION,
      projectId: 'p-1',
      taskId: 't-1',
      executionId: 'exec-1',
      briefRevision: 2,
      briefHash: HASH_A,
      sourceFingerprint: fp,
      proposedFiles: [{ path: 'index.js', operation: 'write', content: 'export const a = 2;\n' }],
      requestedActions: ['run_tests'],
      implementationSummary: 'Update constant a to 2.'
    };
    assert.equal(validateStructuredProposal(valid, baseCtx).ok, true);

    const rejects = [
      { ...valid, schemaVersion: '9.9' },
      { ...valid, projectId: 'other' },
      { ...valid, taskId: 'other' },
      { ...valid, briefHash: HASH_B },
      { ...valid, sourceFingerprint: 'stale-fp' },
      { ...valid, requestedActions: ['rm -rf /'] },
      { ...valid, proposedFiles: [{ path: '../escape.js', operation: 'write', content: 'x' }] },
      { ...valid, proposedFiles: [{ path: 'C:\\Windows\\System32\\x.js', operation: 'write', content: 'x' }] },
      { ...valid, proposedFiles: [{ path: 'index.js:stream', operation: 'write', content: 'x' }] },
      { ...valid, proposedFiles: [{ path: 'CON.js', operation: 'write', content: 'x' }] },
      { ...valid, proposedFiles: [{ path: 'other.js', operation: 'write', content: 'x' }] },
      { ...valid, proposedFiles: [{ path: 'index.js', operation: 'delete' }] },
      { ...valid, proposedFiles: [{ path: 'index.js', operation: 'write', encoding: 'base64', content: 'AA==' }] },
      {
        ...valid,
        proposedFiles: [
          { path: 'index.js', operation: 'write', content: '1' },
          { path: 'index.js', operation: 'write', content: '2' }
        ]
      }
    ];
    for (const bad of rejects) {
      assert.equal(validateStructuredProposal(bad, baseCtx).ok, false, `Should reject ${JSON.stringify(bad)}`);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('PROPOSAL 2: validateAndPromoteProposal isolates validation, aborts on concurrent edit, rolls back failed promotion, and promotes valid changes', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-promote-'));
  try {
    fs.writeFileSync(path.join(ws, 'a.js'), 'orig-a', 'utf8');
    fs.writeFileSync(path.join(ws, 'b.js'), 'orig-b', 'utf8');
    const fp = computeWorkspaceSourceFingerprint(ws, ['a.js', 'b.js']);
    const ctx = {
      projectId: 'p-1',
      taskId: 't-1',
      executionId: 'exec-1',
      briefRevision: 2,
      briefHash: HASH_A,
      sourceFingerprint: fp,
      approvedTargets: ['a.js', 'b.js'],
      workspaceDir: ws
    };
    const prop = {
      schemaVersion: PROPOSAL_SCHEMA_VERSION,
      projectId: 'p-1',
      taskId: 't-1',
      executionId: 'exec-1',
      briefRevision: 2,
      briefHash: HASH_A,
      sourceFingerprint: fp,
      proposedFiles: [
        { path: 'a.js', operation: 'write', content: 'new-a' },
        { path: 'b.js', operation: 'write', content: 'new-b' }
      ],
      implementationSummary: 'Update a and b.'
    };

    // Failed isolated validation leaves original unchanged
    const failVal = await validateAndPromoteProposal({
      proposal: prop,
      validationContext: ctx,
      computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['a.js', 'b.js']),
      validateIsolatedWorkspace: async () => ({ ok: false, reason: 'tests failed' })
    });
    assert.equal(failVal.ok, false);
    assert.equal(failVal.code, 'ISOLATED_VALIDATION_FAILED');
    assert.equal(fs.readFileSync(path.join(ws, 'a.js'), 'utf8'), 'orig-a');

    // Simulated mid-promotion failure rolls back cleanly
    const failPromo = await validateAndPromoteProposal({
      proposal: prop,
      validationContext: ctx,
      computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['a.js', 'b.js']),
      validateIsolatedWorkspace: async () => ({ ok: true }),
      injectPromotionFailureAfter: 1
    });
    assert.equal(failPromo.ok, false);
    assert.equal(failPromo.code, 'PROMOTION_FAILED_ROLLED_BACK');
    assert.equal(failPromo.rolledBack, true);
    assert.equal(fs.readFileSync(path.join(ws, 'a.js'), 'utf8'), 'orig-a');
    assert.equal(fs.readFileSync(path.join(ws, 'b.js'), 'utf8'), 'orig-b');

    // Concurrent user edit aborts promotion
    const concurrent = await validateAndPromoteProposal({
      proposal: prop,
      validationContext: ctx,
      computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['a.js', 'b.js']),
      validateIsolatedWorkspace: async () => {
        fs.writeFileSync(path.join(ws, 'a.js'), 'user-edit', 'utf8');
        return { ok: true };
      }
    });
    assert.equal(concurrent.ok, false);
    assert.equal(concurrent.code, 'CONCURRENT_WORKSPACE_EDIT');
    assert.equal(fs.readFileSync(path.join(ws, 'a.js'), 'utf8'), 'user-edit');

    // Restore and verify successful controlled promotion
    fs.writeFileSync(path.join(ws, 'a.js'), 'orig-a', 'utf8');
    const okPromo = await validateAndPromoteProposal({
      proposal: prop,
      validationContext: ctx,
      computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['a.js', 'b.js']),
      validateIsolatedWorkspace: async (isoDir) => {
        assert.equal(fs.readFileSync(path.join(isoDir, 'a.js'), 'utf8'), 'new-a');
        assert.equal(fs.readFileSync(path.join(ws, 'a.js'), 'utf8'), 'orig-a');
        return { ok: true };
      }
    });
    assert.equal(okPromo.ok, true);
    assert.deepEqual(okPromo.promotedFiles, ['a.js', 'b.js']);
    assert.equal(fs.readFileSync(path.join(ws, 'a.js'), 'utf8'), 'new-a');
    assert.equal(fs.readFileSync(path.join(ws, 'b.js'), 'utf8'), 'new-b');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

