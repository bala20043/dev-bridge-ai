import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildRestrictedReviewPayload,
  loadAuthoritativeProposalEvidence
} from '../dist/src/runtime/restricted-actions.js';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function makeFixture() {
  const root = tmp('devbridge-rev-ev-');
  const store = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  const addSrc = 'export const add = (a, b) => a + b;\n';
  fs.writeFileSync(path.join(ws, 'src', 'add.js'), addSrc, 'utf8');
  const addHash = sha256(addSrc);
  fs.writeFileSync(
    path.join(store, 'proposal-receipts.json'),
    JSON.stringify({
      prop_1: {
        proposal_id: 'prop_1',
        project_id: 'proj_1',
        task_id: 'task_1',
        attempt_number: 3,
        response: {
          ok: true,
          enforcement_level: 'OS_SANDBOX_ENFORCED',
          promoted_files: ['src/add.js'],
          promoted_hashes: { 'src/add.js': addHash },
          verification_output: 'pass 1 | fail 0 | api_key="sk-secret1234567890"'
        }
      }
    }),
    'utf8'
  );
  const task = {
    project_id: 'proj_1',
    task_id: 'task_1',
    attempt_number: 3,
    brief_revision: 1,
    brief_hash: '0'.repeat(64),
    title: 'Add function',
    instructions: 'Export add(a, b).',
    acceptance_criteria: ['add(2, 3) === 5'],
    target_files: ['src/add.js']
  };
  const report = {
    project_id: 'proj_1',
    task_id: 'task_1',
    attempt_number: 3,
    source_fingerprint: 'a'.repeat(64),
    implementation_summary: 'Implemented add.',
    passed_tests: 1,
    failed_tests: 0,
    test_results: 'tests 1 | pass 1 | fail 0',
    evidence: {
      proposal_id: 'prop_1',
      enforcement_level: 'OS_SANDBOX_ENFORCED',
      promoted_hashes: { 'src/add.js': addHash }
    }
  };
  return { root, store, ws, task, report, addHash };
}

test('REV-EV-1: Authoritative receipt evidence reaches reviewer payload with secrets redacted', () => {
  const f = makeFixture();
  try {
    const payload = buildRestrictedReviewPayload(f.task, f.report, f.ws, { storeDir: f.store });
    assert.equal(payload.taskId, 'task_1');
    assert.equal(payload.attemptNumber, 3);
    assert.equal(payload.briefRevision, 1);
    assert.equal(payload.sourceFingerprint, 'a'.repeat(64));
    assert.equal(payload.testResults, 'tests 1 | pass 1 | fail 0');
    assert.equal(payload.verifiedExecution.authoritative, true);
    assert.equal(payload.verifiedExecution.proposalId, 'prop_1');
    assert.equal(payload.verifiedExecution.enforcementLevel, 'OS_SANDBOX_ENFORCED');
    assert.deepEqual(payload.verifiedExecution.promotedHashes, { 'src/add.js': f.addHash });
    assert.match(payload.verifiedExecution.verificationOutput, /\[REDACTED\]/);
    assert.doesNotMatch(payload.verifiedExecution.verificationOutput, /sk-secret1234567890/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('REV-EV-2: Fabricated/missing receipt evidence is marked non-authoritative', () => {
  const f = makeFixture();
  try {
    const fakeReport = { ...f.report, evidence: { proposal_id: 'prop_forged' } };
    const ev = loadAuthoritativeProposalEvidence({
      storeDir: f.store,
      projectId: 'proj_1',
      taskId: 'task_1',
      attemptNumber: 3,
      proposalId: 'prop_forged',
      workspace: f.ws
    });
    assert.equal(ev.authoritative, false);
    const payload = buildRestrictedReviewPayload(f.task, fakeReport, f.ws, { storeDir: f.store });
    assert.equal(payload.verifiedExecution.authoritative, false);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('REV-EV-3: Stale attempt cannot reuse verification evidence', () => {
  const f = makeFixture();
  try {
    const ev = loadAuthoritativeProposalEvidence({
      storeDir: f.store,
      projectId: 'proj_1',
      taskId: 'task_1',
      attemptNumber: 4,
      proposalId: 'prop_1',
      workspace: f.ws
    });
    assert.equal(ev.authoritative, false);
    assert.match(ev.reason, /does not match/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('REV-EV-4: Modified file on disk invalidates previous receipt evidence', () => {
  const f = makeFixture();
  try {
    fs.writeFileSync(path.join(f.ws, 'src', 'add.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
    const ev = loadAuthoritativeProposalEvidence({
      storeDir: f.store,
      projectId: 'proj_1',
      taskId: 'task_1',
      attemptNumber: 3,
      proposalId: 'prop_1',
      workspace: f.ws
    });
    assert.equal(ev.authoritative, false);
    assert.match(ev.reason, /modified on disk/);
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
