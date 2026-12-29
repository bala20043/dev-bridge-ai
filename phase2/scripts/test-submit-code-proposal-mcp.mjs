/**
 * Permanent regression suite for the 10th Antigravity MCP tool (`submit_code_proposal`)
 * over the real MCP stdio server + real Windows AppContainer verification.
 * Uses disposable temp store/workspaces only — zero production DB, zero live AI, zero credits.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PHASE2 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(PHASE2, '..');
const SANDBOX_EXE = path.join(ROOT, 'installer', 'dist', 'payload', 'devbridge-sandbox.exe');
const DIST = path.join(PHASE2, 'dist', 'src');

const { submitCodeProposal, computeWorkspaceFingerprint } =
  await import(pathToFileURL(path.join(DIST, 'communication', 'proposal-service.js')).href);
const { mutateCommStore } = await import(pathToFileURL(path.join(DIST, 'storage', 'shared-store.js')).href);
const { claimTask, updateTaskStatus } = await import(pathToFileURL(path.join(DIST, 'communication', 'task-service.js')).href);
const { submitReport } = await import(pathToFileURL(path.join(DIST, 'communication', 'report-service.js')).href);
const { submitReview } = await import(pathToFileURL(path.join(DIST, 'communication', 'review-service.js')).href);

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeFixture() {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-mcp-prop-store-'));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-mcp-prop-ws-'));
  const env = {
    DEVBRIDGE_STORE_DIR: storeDir,
    DEVBRIDGE_PROPOSAL_WORKSPACE: wsDir,
    DEVBRIDGE_SANDBOX_LAUNCHER: SANDBOX_EXE
  };
  const briefHash = sha256('brief-v1-add');
  const projectId = 'proj_mcp_proposal_test';
  mutateCommStore('chatgpt', env, (snap, markDirty) => {
    const now = new Date().toISOString();
    snap.projects.push({
      project_id: projectId,
      project_name: 'MCP Proposal Test',
      project_description: 'Verify submit_code_proposal end-to-end.',
      requirements: ['REQ-1: add(2,3) === 5'],
      approved_workspace_ref: wsDir,
      project_status: 'ACTIVE',
      brief_revision: 1,
      brief_hash: briefHash,
      created_at: now,
      updated_at: now
    });
    snap.tasks.push(
      {
        task_id: 'task_add_1',
        project_id: projectId,
        plan_id: null,
        title: 'Implement add.js',
        instructions: 'Create src/add.js and tests/add.test.cjs',
        acceptance_criteria: ['add(2,3) === 5'],
        requirement_ids: ['REQ-1'],
        target_files: ['src/add.js', 'tests/add.test.cjs'],
        depends_on: [],
        brief_revision: 1,
        assigned_role: 'antigravity',
        created_by_role: 'chatgpt',
        status: 'READY',
        priority: 'HIGH',
        requires_review: true,
        created_at: now,
        updated_at: now,
        attempt_number: 0,
        claim_owner: null,
        claim_session_id: null,
        claim_expiry: null,
        idempotency_key: 'idem-task-1',
        related_report_id: null,
        latest_review_id: null,
        status_history: []
      },
      {
        task_id: 'task_doc_2',
        project_id: projectId,
        plan_id: null,
        title: 'Document add.js',
        instructions: 'Create docs/add.md',
        acceptance_criteria: ['docs/add.md exists'],
        target_files: ['docs/add.md'],
        depends_on: ['task_add_1'],
        brief_revision: 1,
        assigned_role: 'antigravity',
        created_by_role: 'chatgpt',
        status: 'READY',
        priority: 'MEDIUM',
        requires_review: true,
        created_at: now,
        updated_at: now,
        attempt_number: 0,
        claim_owner: null,
        claim_session_id: null,
        claim_expiry: null,
        idempotency_key: 'idem-task-2',
        related_report_id: null,
        latest_review_id: null,
        status_history: []
      }
    );
    markDirty('projects', 'tasks');
  });
  return {
    storeDir,
    wsDir,
    env,
    projectId,
    briefHash,
    cleanup() {
      try { fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
      try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    }
  };
}

test('MCP stdio exposes 10 Antigravity tools (incl. submit_code_proposal) and 10 ChatGPT tools', async () => {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-mcp-count-'));
  const agyClient = new Client({ name: 'test-agy', version: '1.0.0' });
  const cgClient = new Client({ name: 'test-cg', version: '1.0.0' });
  const agyTransport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PHASE2, 'plugins', 'antigravity', 'server', 'devbridge-antigravity.mjs')],
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
  });
  const cgTransport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PHASE2, 'plugins', 'chatgpt', 'server', 'devbridge-chatgpt.mjs')],
    env: { ...process.env, DEVBRIDGE_STORE_DIR: storeDir }
  });
  try {
    await agyClient.connect(agyTransport);
    await cgClient.connect(cgTransport);
    const agyTools = (await agyClient.listTools()).tools.map((t) => t.name).sort();
    const cgTools = (await cgClient.listTools()).tools.map((t) => t.name).sort();
    assert.equal(agyTools.length, 10, `Expected 10 Antigravity tools, got: ${agyTools.join(', ')}`);
    assert.ok(agyTools.includes('submit_code_proposal'));
    assert.equal(cgTools.length, 10, `Expected 10 ChatGPT tools, got: ${cgTools.join(', ')}`);
    assert.ok(!cgTools.includes('submit_code_proposal'));
  } finally {
    await agyClient.close().catch(() => {});
    await cgClient.close().catch(() => {});
    try { fs.rmSync(storeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('submit_code_proposal enforces auth, lease, brief, path, delete, replay, edit, AppContainer rejection & promotion', async () => {
  const fx = makeFixture();
  const sessionId = 'sess-agy-1';
  const testCode =
    "const assert = require('node:assert/strict');\nconst { add } = require('../src/add.js');\nassert.equal(add(2, 3), 5, 'Expected add(2,3) === 5');\nconsole.log('MCP_ADD_OK');\n";

  try {
    // 1. Role check
    await assert.rejects(
      () =>
        submitCodeProposal('chatgpt', sessionId, {
          project_id: fx.projectId,
          task_id: 'task_add_1',
          proposal_id: 'prop-role',
          brief_revision: 1,
          brief_hash: fx.briefHash,
          source_fingerprint: computeWorkspaceFingerprint(fx.wsDir),
          implementation_summary: 'wrong role',
          proposed_files: [{ path: 'src/add.js', operation: 'write', content: 'x' }]
        }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE }),
      /UNAUTHORIZED_ROLE|Only the Antigravity role/i
    );

    // Claim task_add_1 as sessionId
    claimTask('antigravity', sessionId, { project_id: fx.projectId, task_id: 'task_add_1' }, fx.env);

    // 2. Wrong session / lease mismatch
    await assert.rejects(
      () =>
        submitCodeProposal('antigravity', 'other-session', {
          project_id: fx.projectId,
          task_id: 'task_add_1',
          proposal_id: 'prop-lease',
          brief_revision: 1,
          brief_hash: fx.briefHash,
          source_fingerprint: computeWorkspaceFingerprint(fx.wsDir),
          implementation_summary: 'wrong session',
          proposed_files: [{ path: 'src/add.js', operation: 'write', content: 'x' }]
        }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE }),
      /another Antigravity session/i
    );

    // 3. Stale brief revision
    await assert.rejects(
      () =>
        submitCodeProposal('antigravity', sessionId, {
          project_id: fx.projectId,
          task_id: 'task_add_1',
          proposal_id: 'prop-stale',
          brief_revision: 2,
          brief_hash: fx.briefHash,
          source_fingerprint: computeWorkspaceFingerprint(fx.wsDir),
          implementation_summary: 'stale brief',
          proposed_files: [{ path: 'src/add.js', operation: 'write', content: 'x' }]
        }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE }),
      /brief_revision/i
    );

    // 4. Unauthorized target / protected file / delete
    await assert.rejects(
      () =>
        submitCodeProposal('antigravity', sessionId, {
          project_id: fx.projectId,
          task_id: 'task_add_1',
          proposal_id: 'prop-prot',
          brief_revision: 1,
          brief_hash: fx.briefHash,
          source_fingerprint: computeWorkspaceFingerprint(fx.wsDir),
          implementation_summary: 'touch .env',
          proposed_files: [{ path: '.env', operation: 'write', content: 'BAD=1' }]
        }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE }),
      /target_files|protected/i
    );
    await assert.rejects(
      () =>
        submitCodeProposal('antigravity', sessionId, {
          project_id: fx.projectId,
          task_id: 'task_add_1',
          proposal_id: 'prop-del',
          brief_revision: 1,
          brief_hash: fx.briefHash,
          source_fingerprint: computeWorkspaceFingerprint(fx.wsDir),
          implementation_summary: 'delete file',
          proposed_files: [{ path: 'src/add.js', operation: 'delete' }]
        }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE }),
      /delete/i
    );

    // 5. Incorrect subtraction code -> AppContainer failure, workspace untouched
    const fp0 = computeWorkspaceFingerprint(fx.wsDir);
    const badRes = await submitCodeProposal('antigravity', sessionId, {
      project_id: fx.projectId,
      task_id: 'task_add_1',
      proposal_id: 'prop-bad-1',
      brief_revision: 1,
      brief_hash: fx.briefHash,
      source_fingerprint: fp0,
      implementation_summary: 'Intentional subtraction defect',
      proposed_files: [
        { path: 'src/add.js', operation: 'write', content: 'module.exports = { add: (a, b) => a - b };\n' },
        { path: 'tests/add.test.cjs', operation: 'write', content: testCode }
      ]
    }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error_code, 'ISOLATED_VALIDATION_FAILED');
    assert.equal(badRes.enforcement_level, 'OS_SANDBOX_ENFORCED');
    assert.ok(String(badRes.feedback).includes('Expected add(2,3) === 5'));
    assert.equal(fs.existsSync(path.join(fx.wsDir, 'src', 'add.js')), false);

    // 6. Corrected addition code -> AppContainer PASS + promotion
    const goodPayload = {
      project_id: fx.projectId,
      task_id: 'task_add_1',
      proposal_id: 'prop-good-1',
      brief_revision: 1,
      brief_hash: fx.briefHash,
      source_fingerprint: fp0,
      implementation_summary: 'Corrected addition implementation',
      proposed_files: [
        { path: 'src/add.js', operation: 'write', content: 'module.exports = { add: (a, b) => a + b };\n' },
        { path: 'tests/add.test.cjs', operation: 'write', content: testCode }
      ]
    };
    const goodRes = await submitCodeProposal('antigravity', sessionId, goodPayload, fx.env, {
      workspaceDirOverride: fx.wsDir,
      sandboxLauncherPathOverride: SANDBOX_EXE
    });
    assert.equal(goodRes.ok, true, String(goodRes.feedback));
    assert.equal(goodRes.enforcement_level, 'OS_SANDBOX_ENFORCED');
    assert.equal(goodRes.idempotent_replay, false);
    assert.deepEqual(goodRes.promoted_files, ['src/add.js', 'tests/add.test.cjs']);

    // 7. Identical duplicate replay -> cached idempotent response
    const replayRes = await submitCodeProposal('antigravity', sessionId, goodPayload, fx.env, {
      workspaceDirOverride: fx.wsDir,
      sandboxLauncherPathOverride: SANDBOX_EXE
    });
    assert.equal(replayRes.ok, true);
    assert.equal(replayRes.idempotent_replay, true);

    // 8. Conflicting duplicate proposal_id -> rejected
    await assert.rejects(
      () =>
        submitCodeProposal('antigravity', sessionId, {
          ...goodPayload,
          implementation_summary: 'Conflicting content same id'
        }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE }),
      /different content/i
    );

    // 9. Concurrent user edit detection (wrong expected_original_hash)
    const fp1 = computeWorkspaceFingerprint(fx.wsDir);
    await assert.rejects(
      () =>
        submitCodeProposal('antigravity', sessionId, {
          project_id: fx.projectId,
          task_id: 'task_add_1',
          proposal_id: 'prop-concurrent',
          brief_revision: 1,
          brief_hash: fx.briefHash,
          source_fingerprint: fp1,
          implementation_summary: 'Edit with stale hash',
          proposed_files: [
            {
              path: 'src/add.js',
              operation: 'write',
              expected_original_hash: '0'.repeat(64),
              content: 'module.exports = { add: (a, b) => a + b + 1 };\n'
            }
          ]
        }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE }),
      /changed on disk/i
    );

    // 10. Edit existing file with matching hash -> promoted cleanly
    const curHash = sha256(fs.readFileSync(path.join(fx.wsDir, 'src', 'add.js'), 'utf8'));
    const editRes = await submitCodeProposal('antigravity', sessionId, {
      project_id: fx.projectId,
      task_id: 'task_add_1',
      proposal_id: 'prop-edit-1',
      brief_revision: 1,
      brief_hash: fx.briefHash,
      source_fingerprint: fp1,
      implementation_summary: 'Add finite-number check',
      proposed_files: [
        {
          path: 'src/add.js',
          operation: 'write',
          expected_original_hash: curHash,
          content: 'module.exports = { add: (a, b) => { if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError("non-finite"); return a + b; } };\n'
        },
        { path: 'tests/add.test.cjs', operation: 'write', content: testCode }
      ]
    }, fx.env, { workspaceDirOverride: fx.wsDir, sandboxLauncherPathOverride: SANDBOX_EXE });
    assert.equal(editRes.ok, true, String(editRes.feedback));

    // 11. Transition IN_PROGRESS -> TESTING -> submit_report (without evidence) -> review REJECTED by evidence gate
    updateTaskStatus('antigravity', sessionId, { project_id: fx.projectId, task_id: 'task_add_1', status: 'IN_PROGRESS' }, fx.env);
    updateTaskStatus('antigravity', sessionId, { project_id: fx.projectId, task_id: 'task_add_1', status: 'TESTING' }, fx.env);
    const rep = submitReport('antigravity', sessionId, {
      project_id: fx.projectId,
      task_id: 'task_add_1',
      implementation_summary: 'Implemented and verified add.js via submit_code_proposal.',
      modified_files: ['src/add.js', 'tests/add.test.cjs'],
      passed_tests: 1,
      failed_tests: 0,
      test_results: 'MCP_ADD_OK'
    }, fx.env);
    assert.throws(
      () =>
        submitReview('chatgpt', {
          project_id: fx.projectId,
          task_id: 'task_add_1',
          report_id: rep.report.report_id,
          review_decision: 'ACCEPTED',
          review_summary: 'Should fail without authoritative evidence.'
        }, fx.env),
      /evidence is missing/i
    );
  } finally {
    fx.cleanup();
  }
});
