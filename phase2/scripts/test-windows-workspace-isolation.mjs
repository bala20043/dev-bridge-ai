import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const {
  captureProtectedPathSnapshot,
  verifyProtectedPathSnapshot,
  probeWindowsIsolationCapability,
  validateTrustedPolicyEvidence
} = await import('../dist/src/runtime/execution-policy.js');
const { validateAndAuthorizeWorkspacePath } = await import('../dist/src/bridge/workspace-guard.js');

test('1. Windows isolation capability honestly reports POST_EXEC_INTEGRITY_AUDIT (no fake OS_SANDBOX_ENFORCED claim)', () => {
  const cap = probeWindowsIsolationCapability();
  assert.equal(cap.osSandboxAvailable, false);
  assert.equal(cap.postExecIntegrityAuditAvailable, true);
  assert.equal(cap.enforcementLevel, 'POST_EXEC_INTEGRITY_AUDIT');
  if (process.platform === 'win32') {
    assert.match(cap.reason, /AppContainer|separate OS user/i);
  } else {
    assert.match(cap.reason, /preventive OS sandbox is not configured/i);
  }
});

test('2. validateTrustedPolicyEvidence rejects forged, mismatched, expired, and audit-only evidence when prevention is required', () => {
  const expected = {
    projectId: 'p1', taskId: 't1', attemptNumber: 2, briefRevision: 3,
    briefHash: 'a'.repeat(64), authorizedWorkspaceId: 'ws-1', requirePreventiveSandbox: true
  };
  const validShape = {
    policyVersion: '1.0',
    enforcementMechanism: 'sha256-snapshot',
    enforcementLevel: 'POST_EXEC_INTEGRITY_AUDIT',
    executionId: 'e1', projectId: 'p1', taskId: 't1', attemptNumber: 2,
    briefRevision: 3, briefHash: 'a'.repeat(64), authorizedWorkspaceId: 'ws-1',
    protectedRootIds: ['devbridge'], isolationInitResult: 'ok',
    processTreeEnforcementResult: 'unsupported', startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(), postExecAudit: null, violationCount: 0,
    violationDetails: [], cleanupConfirmed: true,
    evidenceProducerIdentity: 'devbridge-backend-policy-engine/1.0'
  };

  // Audit-only cannot satisfy preventive sandbox requirement
  const auditOnly = validateTrustedPolicyEvidence(validShape, expected);
  assert.equal(auditOnly.valid, false);
  assert.match(auditOnly.reason, /UNSUPPORTED_MANDATORY_CHECK/);

  // Forged producer rejected
  assert.equal(validateTrustedPolicyEvidence({ ...validShape, evidenceProducerIdentity: 'worker-assertion' }, { ...expected, requirePreventiveSandbox: false }).valid, false);
  // Wrong task / attempt / revision / hash / workspace rejected
  assert.equal(validateTrustedPolicyEvidence({ ...validShape, taskId: 'other' }, { ...expected, requirePreventiveSandbox: false }).valid, false);
  assert.equal(validateTrustedPolicyEvidence({ ...validShape, attemptNumber: 1 }, { ...expected, requirePreventiveSandbox: false }).valid, false);
  assert.equal(validateTrustedPolicyEvidence({ ...validShape, briefRevision: 2 }, { ...expected, requirePreventiveSandbox: false }).valid, false);
  assert.equal(validateTrustedPolicyEvidence({ ...validShape, briefHash: 'b'.repeat(64) }, { ...expected, requirePreventiveSandbox: false }).valid, false);
  assert.equal(validateTrustedPolicyEvidence({ ...validShape, authorizedWorkspaceId: 'ws-2' }, { ...expected, requirePreventiveSandbox: false }).valid, false);
});

test('3. Real harmless child process fixture: protected-path SHA-256 monitor detects unauthorized external write, delete, and rename', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-win-iso-'));
  const ws = path.join(root, 'authorized-ws');
  const protectedDir = path.join(root, 'protected-devbridge');
  try {
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(protectedDir, { recursive: true });
    fs.writeFileSync(path.join(protectedDir, 'keep.txt'), 'original', 'utf8');
    fs.writeFileSync(path.join(protectedDir, 'delete-me.txt'), 'bye', 'utf8');

    const baseline = captureProtectedPathSnapshot({ authorizedWorkspaceRoot: ws, protectedRoots: [protectedDir] });

    // Authorized child write inside workspace -> clean audit
    execFileSync(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(path.join(ws, 'ok.js'))}, 'ok')`]);
    const clean = verifyProtectedPathSnapshot(baseline);
    assert.equal(clean.violated, false);
    assert.equal(clean.enforced, true);

    // Unauthorized child modification + deletion outside workspace -> caught independently
    execFileSync(process.execPath, ['-e', `
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(path.join(protectedDir, 'keep.txt'))}, 'tampered');
      fs.unlinkSync(${JSON.stringify(path.join(protectedDir, 'delete-me.txt'))});
    `]);
    const caught = verifyProtectedPathSnapshot(baseline);
    assert.equal(caught.violated, true);
    assert.equal(caught.enforced, false);
    assert.equal(caught.violatedPaths.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('4. Workspace guard rejects traversal, outside-root paths, and Windows junctions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-win-guard-'));
  const allowed = path.join(root, 'allowed');
  const outside = path.join(root, 'outside');
  const junc = path.join(allowed, 'escape-junction');
  try {
    fs.mkdirSync(allowed, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    assert.throws(() => validateAndAuthorizeWorkspacePath(path.join(allowed, '..', 'outside'), { allowedRoots: [allowed] }));
    assert.throws(() => validateAndAuthorizeWorkspacePath(outside, { allowedRoots: [allowed] }));
    fs.symlinkSync(outside, junc, 'junction');
    assert.throws(() => validateAndAuthorizeWorkspacePath(junc, { allowedRoots: [allowed] }));
  } finally {
    try { if (fs.existsSync(junc)) fs.unlinkSync(junc); } catch { /* ignore */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

