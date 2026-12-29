import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { computeWorkspaceFingerprint, submitCodeProposal } from '../dist/src/communication/proposal-service.js';
import { registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { claimTask, createTask } from '../dist/src/communication/task-service.js';
import { computeWorkspaceSourceFingerprint } from '../dist/src/verification/index.js';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

test('FP-PARITY: proposal-service and verification produce identical workspace fingerprints', () => {
  const ws = tmp('devbridge-fp-parity-');
  try {
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ type: 'module' }));
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'export const a = 1;\n');
    const fp1 = computeWorkspaceFingerprint(ws);
    const fp2 = computeWorkspaceSourceFingerprint(ws);
    assert.equal(fp1, fp2);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('FP-CONCURRENT: submitCodeProposal promotes unchanged workspace and rejects genuine concurrent edits', { skip: process.platform !== 'win32' }, async () => {
  const root = tmp('devbridge-fp-e2e-');
  const store = path.join(root, 'store');
  const ws = path.join(root, 'ws');
  fs.mkdirSync(store, { recursive: true });
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'test'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ type: 'module' }));
  const env = { ...process.env, DEVBRIDGE_STORE_DIR: store, DEVBRIDGE_PROPOSAL_WORKSPACE: ws };
  try {
    registerAuthorizedProject({
      project_id: 'proj_fp_test',
      project_name: 'FP Test',
      project_description: 'Verify canonical fingerprint parity in submitCodeProposal.',
      requirements: ['Export add(a, b)'],
      approved_workspace_ref: 'phase2/test-workspace/proj_fp_test'
    }, env);
    const created = createTask('chatgpt', {
      project_id: 'proj_fp_test',
      title: 'Add function',
      instructions: 'Create src/add.js and test/add.test.cjs.',
      acceptance_criteria: ['add(2, 3) === 5'],
      target_files: ['src/add.js', 'test/add.test.cjs'],
      priority: 'MEDIUM'
    }, env);
    const sessionId = 'sess-fp-1';
    claimTask('antigravity', sessionId, { project_id: 'proj_fp_test', task_id: created.task.task_id }, env);

    const fp = computeWorkspaceSourceFingerprint(ws);

    // 1. Unchanged workspace promotes exact tested bytes via real AppContainer
    const okRes = await submitCodeProposal('antigravity', sessionId, {
      project_id: 'proj_fp_test',
      task_id: created.task.task_id,
      proposal_id: 'prop_fp_ok',
      brief_revision: 1,
      brief_hash: '0'.repeat(64),
      source_fingerprint: fp,
      implementation_summary: 'Valid add implementation',
      proposed_files: [
        { path: 'src/add.js', operation: 'write', content: 'export const add = (a, b) => a + b;\n' },
        { path: 'test/add.test.cjs', operation: 'write', content: "const assert=require('node:assert/strict');const test=require('node:test');test('add',async()=>{const{add}=await import('../src/add.js');assert.strictEqual(add(2,3),5);});\n" }
      ],
      test_file: 'test/add.test.cjs'
    }, env);
    assert.equal(okRes.ok, true, JSON.stringify(okRes));
    assert.equal(okRes.enforcement_level, 'OS_SANDBOX_ENFORCED');
    assert.equal(fs.existsSync(path.join(ws, 'src', 'add.js')), true);

    // 2. Genuine concurrent user edit MUST still block promotion
    fs.writeFileSync(path.join(ws, 'user-edit.txt'), 'concurrent change\n');
    const staleRes = await submitCodeProposal('antigravity', sessionId, {
      project_id: 'proj_fp_test',
      task_id: created.task.task_id,
      proposal_id: 'prop_fp_stale',
      brief_revision: 1,
      brief_hash: '0'.repeat(64),
      source_fingerprint: fp,
      implementation_summary: 'Stale fingerprint proposal',
      proposed_files: [
        { path: 'src/add.js', operation: 'write', content: 'export const add = (a, b) => a + b + 1;\n' }
      ]
    }, env);
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.error_code, 'CONCURRENT_WORKSPACE_EDIT');
    assert.match(fs.readFileSync(path.join(ws, 'src', 'add.js'), 'utf8'), /a \+ b;\n$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
