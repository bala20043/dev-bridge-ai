/**
 * Phase 4I.3.6A.17 — Step 1 / R02: Authoritative Review Evidence Tests.
 * Uses real compiled restricted-actions.js prepareReviewPayload() + loadAuthoritativeProposalEvidence().
 * ZERO live AI calls, ZERO Gateway calls, ZERO DevBridge credits.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { writeAuthoritativeProposalReceipt } from '../../native-host/backend/mode1-fullstack-adapters.mjs';

const CONSOLIDATED_DIST = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\phase2\\dist\\src\\runtime\\restricted-actions.js';
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

test('R01-R03/R09/R14: compiled prepareReviewPayload enforces authoritative receipts and rejects tampered files', async () => {
  const { prepareReviewPayload } = await import(pathToFileURL(CONSOLIDATED_DIST).href);
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-r02-store-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'db-r02-ws-'));
  try {
    const fileContent = 'module.exports = (a, b) => a + b;\n';
    fs.mkdirSync(path.join(ws, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'backend/worker.cjs'), fileContent, 'utf8');
    const fileHash = sha(fileContent);

    const task = {
      project_id: 'prj-r02',
      task_id: 'rev-prj-r02',
      attempt_number: 1,
      brief_revision: 1,
      brief_hash: sha('brief'),
      title: 'Calc API',
      instructions: 'Review calc',
      acceptance_criteria: ['10 + 20 = 30'],
      requirement_ids: ['REQ-1'],
      target_files: ['backend/worker.cjs']
    };

    // Non-sandbox receipt MUST be rejected by writeAuthoritativeProposalReceipt
    assert.throws(
      () => writeAuthoritativeProposalReceipt({
        storeDir,
        proposalId: 'prop-bad',
        projectId: 'prj-r02',
        taskId: 'rev-prj-r02',
        attemptNumber: 1,
        enforcementLevel: 'UNVERIFIED',
        promotedFiles: ['backend/worker.cjs'],
        promotedHashes: { 'backend/worker.cjs': fileHash },
        sourceFingerprint: sha('fp')
      }),
      (err) => err.code === 'AUTHORITATIVE_RECEIPT_REQUIRES_SANDBOX'
    );

    // R03: Missing proposal_id MUST be rejected when requireVerifiedExecution: true
    assert.throws(
      () => prepareReviewPayload(task, { project_id: 'prj-r02', task_id: 'rev-prj-r02', attempt_number: 1, implementation_summary: 'ok', passed_tests: 1, failed_tests: 0, evidence: {} }, ws, { storeDir, requireVerifiedExecution: true })
    );

    // Write genuine OS_SANDBOX_ENFORCED receipt
    writeAuthoritativeProposalReceipt({
      storeDir,
      proposalId: 'prop-valid-1',
      projectId: 'prj-r02',
      taskId: 'rev-prj-r02',
      attemptNumber: 1,
      enforcementLevel: 'OS_SANDBOX_ENFORCED',
      promotedFiles: ['backend/worker.cjs'],
      promotedHashes: { 'backend/worker.cjs': fileHash },
      verificationOutput: 'pass 3, fail 0',
      sourceFingerprint: sha('fp')
    });

    // R14: Valid receipt + matching file bytes PASSES real compiled prepareReviewPayload()
    const payload = prepareReviewPayload(
      task,
      {
        project_id: 'prj-r02',
        task_id: 'rev-prj-r02',
        attempt_number: 1,
        implementation_summary: 'Verified calc API',
        passed_tests: 3,
        failed_tests: 0,
        evidence: { proposal_id: 'prop-valid-1' }
      },
      ws,
      { storeDir, requireVerifiedExecution: true }
    );
    assert.equal(payload.verifiedExecution.authoritative, true);
    assert.equal(payload.verifiedExecution.proposalId, 'prop-valid-1');
    assert.equal(payload.verifiedExecution.enforcementLevel, 'OS_SANDBOX_ENFORCED');

    // R09: Mutating reviewed source file on disk AFTER receipt creation MUST be rejected
    fs.writeFileSync(path.join(ws, 'backend/worker.cjs'), 'module.exports = () => 999;\n', 'utf8');
    assert.throws(
      () => prepareReviewPayload(
        task,
        {
          project_id: 'prj-r02',
          task_id: 'rev-prj-r02',
          attempt_number: 1,
          implementation_summary: 'Tampered',
          passed_tests: 3,
          failed_tests: 0,
          evidence: { proposal_id: 'prop-valid-1' }
        },
        ws,
        { storeDir, requireVerifiedExecution: true }
      )
    );
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
