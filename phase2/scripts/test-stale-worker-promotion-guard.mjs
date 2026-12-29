import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';

const { validateAndPromoteProposal } = await import('../dist/src/runtime/proposal-pipeline.js');
const { computeWorkspaceSourceFingerprint } = await import('../dist/src/verification/evidence-verifier.js');

const HASH_A = 'a'.repeat(64);
const USER_ID = '11111111-1111-4111-8111-111111111111';
const PROJ_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-stale-guard-'));
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = { ok: false };\n', 'utf8');
  return dir;
}

function makeProposal(dir, fp) {
  return {
    proposal: {
      schemaVersion: '1.0',
      executionId: 'exec-guard-1',
      projectId: PROJ_ID,
      taskId: TASK_ID,
      briefRevision: 1,
      briefHash: HASH_A,
      sourceFingerprint: fp,
      implementationSummary: 'Update app.js',
      proposedFiles: [
        { path: 'app.js', operation: 'write', content: 'module.exports = { ok: true };\n' }
      ]
    },
    validationContext: {
      workspaceDir: dir,
      projectId: PROJ_ID,
      taskId: TASK_ID,
      executionId: 'exec-guard-1',
      briefRevision: 1,
      briefHash: HASH_A,
      sourceFingerprint: fp,
      approvedTargets: ['app.js']
    }
  };
}

test('1. Missing guard fails closed when requireGuard is true', async () => {
  const dir = makeTempWorkspace();
  try {
    const orig = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    const fp = computeWorkspaceSourceFingerprint(dir, ['app.js']);
    const { proposal, validationContext } = makeProposal(dir, fp);
    const res = await validateAndPromoteProposal({
      proposal,
      validationContext,
      requireGuard: true,
      computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['app.js']),
      validateIsolatedWorkspace: async () => ({ ok: true })
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PROMOTION_GUARD_MISSING');
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), orig);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Throwing guard fails closed and leaves original bytes untouched', async () => {
  const dir = makeTempWorkspace();
  try {
    const orig = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
    const fp = computeWorkspaceSourceFingerprint(dir, ['app.js']);
    const { proposal, validationContext } = makeProposal(dir, fp);
    const res = await validateAndPromoteProposal({
      proposal,
      validationContext,
      requireGuard: true,
      computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['app.js']),
      validateIsolatedWorkspace: async () => ({ ok: true }),
      onBeforePromote: async () => { throw new Error('network unreachable'); }
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'PROMOTION_GUARD_ERROR');
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), orig);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Every stale state mutation during validation blocks promotion without touching original files', async () => {
  const cases = [
    'PROJECT_NOT_RUNNING',
    'LEASE_OWNERSHIP_LOST',
    'LEASE_EXPIRED',
    'STALE_TASK_VERSION',
    'STALE_ATTEMPT',
    'STALE_BRIEF_REVISION',
    'STALE_BRIEF_HASH',
    'EXECUTION_CANCELLED',
    'PROJECT_TIME_EXHAUSTED',
    'WORKSPACE_MISMATCH'
  ];
  for (const code of cases) {
    const dir = makeTempWorkspace();
    try {
      const orig = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
      const fp = computeWorkspaceSourceFingerprint(dir, ['app.js']);
      const { proposal, validationContext } = makeProposal(dir, fp);
      const res = await validateAndPromoteProposal({
        proposal,
        validationContext,
        requireGuard: true,
        computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['app.js']),
        validateIsolatedWorkspace: async () => ({ ok: true }),
        onBeforePromote: async () => ({ ok: false, code, reason: `Simulated ${code}` })
      });
      assert.equal(res.ok, false, `Expected ${code} to block promotion`);
      assert.equal(res.code, code);
      assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), orig);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('4. Valid guard promotes exact verified bytes', async () => {
  const dir = makeTempWorkspace();
  try {
    const fp = computeWorkspaceSourceFingerprint(dir, ['app.js']);
    const { proposal, validationContext } = makeProposal(dir, fp);
    const res = await validateAndPromoteProposal({
      proposal,
      validationContext,
      requireGuard: true,
      computeFingerprint: (d) => computeWorkspaceSourceFingerprint(d, ['app.js']),
      validateIsolatedWorkspace: async () => ({ ok: true }),
      onBeforePromote: async () => ({ ok: true })
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.promotedFiles, ['app.js']);
    const expectedHash = crypto.createHash('sha256').update('module.exports = { ok: true };\n').digest('hex');
    assert.equal(res.promotedHashes['app.js'], expectedHash);
    assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), 'module.exports = { ok: true };\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
