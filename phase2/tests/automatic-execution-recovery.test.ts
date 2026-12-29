import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRealEngineAdapters } from '../src/bridge/real-engine-adapters.js';
import { parseProjectBrief } from '../src/verification/index.js';
import { DevBridgeDomainError } from '../src/communication/schemas.js';

function mkTemp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeAgy(scriptPath: string): void {
  fs.writeFileSync(
    scriptPath,
    `
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === '--status') {
  console.log('Signed in as synthetic-user (Google OAuth)');
  process.exit(0);
}
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? String(args[pIdx + 1] ?? '') : '';
const dirIdx = args.indexOf('--add-dir');
const ws = dirIdx >= 0 ? String(args[dirIdx + 1] ?? process.cwd()) : process.cwd();

if (prompt.includes('TRIGGER_CANCEL')) {
  setTimeout(() => process.exit(0), 15000);
} else {

if (prompt.includes('TRIGGER_TAMPER') && process.env.DEVBRIDGE_TEST_PROTECTED_FILE) {
  fs.writeFileSync(process.env.DEVBRIDGE_TEST_PROTECTED_FILE, 'TAMPERED', 'utf8');
}

const srcDir = path.join(ws, 'src');
const testDir = path.join(ws, 'test');
fs.mkdirSync(srcDir, { recursive: true });
fs.mkdirSync(testDir, { recursive: true });

if (prompt.includes('TRIGGER_FAIL_FIRST') && !prompt.includes('CORRECTION_APPLIED')) {
  fs.writeFileSync(path.join(srcDir, 'calc.js'), 'export function add(a, b) { return a - b; }\\n', 'utf8');
  fs.writeFileSync(
    path.join(testDir, 'calc.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../src/calc.js'; test('adds', () => assert.equal(add(2, 3), 5));\\n",
    'utf8'
  );
  console.log(JSON.stringify({
    status: 'SUCCESS',
    response: JSON.stringify({
      summary: 'Initial draft (intentional bug for correction loop test).',
      modifiedFiles: ['src/calc.js', 'test/calc.test.mjs'],
      commandsExecuted: ['node --test test/calc.test.mjs'],
      testResults: '0 passed, 1 failed',
      passedTests: 0,
      failedTests: 1
    }),
    usage: { input_tokens: 100, cached_tokens: 0, output_tokens: 50 }
  }));
  process.exit(0);
}

fs.writeFileSync(path.join(srcDir, 'calc.js'), 'export function add(a, b) { return a + b; }\\n', 'utf8');
fs.writeFileSync(
  path.join(testDir, 'calc.test.mjs'),
  "import test from 'node:test'; import assert from 'node:assert/strict'; import { add } from '../src/calc.js'; test('adds', () => assert.equal(add(2, 3), 5));\\n",
  'utf8'
);
console.log(JSON.stringify({
  status: 'SUCCESS',
  response: JSON.stringify({
    summary: 'Implemented add(a, b) and passing Node test.',
    modifiedFiles: ['src/calc.js', 'test/calc.test.mjs'],
    commandsExecuted: ['node --test test/calc.test.mjs'],
    testResults: '1 passed, 0 failed',
    passedTests: 1,
    failedTests: 0
  }),
  usage: { input_tokens: 120, cached_tokens: 10, output_tokens: 60 }
}));
}`,
    'utf8'
  );
}

function writeFakeCodex(scriptPath: string): void {
  fs.writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let cwd = process.cwd();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    return send({ id: m.id, result: { serverInfo: { name: 'codex-double' } } });
  }
  if (m.method === 'account/read') {
    return send({ id: m.id, result: { account: { type: 'chatgpt' } } });
  }
  if (m.method === 'config/read') {
    return send({
      id: m.id,
      result: {
        config: {
          mcp_servers: {
            devbridge_chatgpt: { command: 'devbridge-disabled', enabled: false },
            node_repl: { command: 'devbridge-disabled', enabled: false }
          }
        }
      }
    });
  }
  if (m.method === 'mcpServerStatus/list') {
    return send({
      id: m.id,
      result: {
        data: [
          { name: 'devbridge_chatgpt', enabled: false, authStatus: 'unsupported', tools: {}, resources: [], resourceTemplates: [] },
          { name: 'node_repl', enabled: false, authStatus: 'unsupported', tools: {}, resources: [], resourceTemplates: [] }
        ]
      }
    });
  }
  if (m.method === 'thread/start') {
    cwd = m.params.cwd;
    return send({
      id: m.id,
      result: {
        cwd,
        approvalPolicy: 'never',
        modelProvider: 'openai',
        sandbox: { type: 'readOnly', networkAccess: false },
        thread: { id: 'thr-rec-1', ephemeral: true, environments: [] }
      }
    });
  }
  if (m.method === 'turn/start') {
    send({ id: m.id, result: { turn: { id: 'turn-rec-1' } } });
    const answer = {
      reviewDecision: 'ACCEPTED',
      reviewSummary: 'Verified add(a, b) with passing test evidence.',
      requestedCorrections: []
    };
    send({ method: 'item/completed', params: { threadId: 'thr-rec-1', turnId: 'turn-rec-1', item: { type: 'agentMessage', text: JSON.stringify(answer) } } });
    send({ method: 'turn/completed', params: { threadId: 'thr-rec-1', turn: { id: 'turn-rec-1', status: 'completed' } } });
  }
});
`,
    'utf8'
  );
}

test('default (no explicit legacy opt-in) stays fail-closed with SECURE_PROVIDER_EXECUTION_UNAVAILABLE', async () => {
  const storeDir = mkTemp('devbridge-rec-store-');
  const ws = mkTemp('devbridge-rec-ws-');
  try {
    const adapter = createRealEngineAdapters({
      storeDir,
      restrictedAutomatic: true,
      requirePreventiveIsolation: true,
      workspaceGuard: { allowedRoots: [ws] }
    });
    await assert.rejects(
      async () => { await adapter.assertAutomaticExecutionAllowed?.('antigravity'); },
      (err: unknown) => err instanceof DevBridgeDomainError && err.code === 'SECURE_PROVIDER_EXECUTION_UNAVAILABLE'
    );
  } finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('explicit opt-in recovery executes create, test-fail, edit/correction, tamper abort, cancel, and restricted review', async () => {
  const base = mkTemp('devbridge-rec-e2e-');
  const storeDir = path.join(base, 'store');
  const ws = path.join(base, 'ws');
  const protectedDir = path.join(base, 'protected');
  const protectedFile = path.join(protectedDir, 'secret.txt');
  const fakeAgy = path.join(base, 'fake-agy.mjs');
  const codexBinDir = path.join(base, 'node_modules', '@openai', 'codex', 'bin');
  const codexJs = path.join(codexBinDir, 'codex.js');
  const codexCmd = path.join(base, 'codex.cmd');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(protectedDir, { recursive: true });
  fs.mkdirSync(codexBinDir, { recursive: true });
  fs.writeFileSync(protectedFile, 'ORIGINAL_SAFE', 'utf8');
  writeFakeAgy(fakeAgy);
  writeFakeCodex(codexJs);
  fs.writeFileSync(path.join(base, 'node_modules', '@openai', 'codex', 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  fs.writeFileSync(codexCmd, String.raw`@echo off` + '\r\n' + String.raw`SET dp0=%~dp0` + '\r\n' + String.raw`node "%dp0%\node_modules\@openai\codex\bin\codex.js" %*` + '\r\n', 'utf8');

  const brief = parseProjectBrief({
    projectId: 'proj-rec-1',
    name: 'Recovery Calc',
    description: 'Create add(a, b) with tests',
    featuresList: ['Implement add(a, b) function and Node unit test'],
    revision: 1
  });
  const reqId = brief.requirements[0].id;

  const adapter = createRealEngineAdapters({
    storeDir,
    restrictedAutomatic: true,
    allowExplicitLegacyAntigravityRecovery: true,
    requirePreventiveIsolation: true,
    antigravityExecutable: process.execPath,
    antigravityArgsPrefix: [fakeAgy],
    codexExecutable: codexCmd,
    protectedRoots: [protectedDir],
    workspaceGuard: { allowedRoots: [ws] }
  });

  const makeTask = (extra: Record<string, unknown> = {}) => ({
    id: 'task-rec-1',
    task_key: 'task-rec-1',
    title: 'Implement calc add',
    instructions: 'Create src/calc.js exporting add(a, b) and test/calc.test.mjs.',
    acceptance_criteria: ['add(2, 3) returns 5'],
    requirement_ids: [reqId],
    target_files: ['src/calc.js', 'test/calc.test.mjs'],
    brief_revision: 1,
    attempt_number: 1,
    ...extra
  });

  const prevProtectedEnv = process.env.DEVBRIDGE_TEST_PROTECTED_FILE;
  try {
    // 1. Verify Antigravity OAuth recovery preflight passes without API keys
    await adapter.assertAutomaticExecutionAllowed?.('antigravity');

    // 2. First attempt fails test in isolated copy -> original workspace NOT polluted
    const failRun = await adapter.runWorker({
      userId: 'user-rec-1',
      projectId: 'proj-rec-1',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 1,
      task: makeTask({ instructions: 'TRIGGER_FAIL_FIRST' })
    });
    assert.ok(failRun.failedTests >= 1, 'Expected failing test on attempt 1');
    assert.equal(fs.existsSync(path.join(ws, 'src', 'calc.js')), false, 'Failed attempt must not sync into original workspace');

    // 3. Correction attempt succeeds -> file created/edited, AppContainer tests pass, synced into workspace
    const passRun = await adapter.runWorker({
      userId: 'user-rec-1',
      projectId: 'proj-rec-1',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 2,
      task: makeTask({
        attempt_number: 2,
        instructions: 'CORRECTION_APPLIED: fix add(a, b) to return a + b',
        requested_corrections: ['Fix subtraction bug in add(a, b)']
      })
    });
    assert.equal(passRun.failedTests, 0);
    assert.ok(passRun.passedTests >= 1);
    assert.ok(fs.readFileSync(path.join(ws, 'src', 'calc.js'), 'utf8').includes('a + b'));
    assert.equal(passRun.evidence?.policyEvidence, undefined, 'Legacy recovery must NOT forge OS_SANDBOX_ENFORCED evidence for agy.exe');

    // 4. Restricted Codex review still works alongside legacy Antigravity recovery
    const reviewRes = await adapter.runReviewer({
      userId: 'user-rec-1',
      projectId: 'proj-rec-1',
      workspacePath: ws,
      task: makeTask({ attempt_number: 2 }),
      report: {
        id: 'rep-rec-2',
        implementation_summary: passRun.implementationSummary,
        passed_tests: passRun.passedTests,
        failed_tests: passRun.failedTests,
        evidence: passRun.evidence
      }
    });
    assert.equal(reviewRes.reviewDecision, 'ACCEPTED');

    // 5. Protected-path tamper aborts sync (fresh task ID since task-rec-1 is WAITING_FOR_REVIEW)
    process.env.DEVBRIDGE_TEST_PROTECTED_FILE = protectedFile;
    await assert.rejects(
      () =>
        adapter.runWorker({
          userId: 'user-rec-1',
          projectId: 'proj-rec-1',
          workspacePath: ws,
          workspaceApproved: true,
          briefSpec: brief,
          attemptNumber: 1,
          task: makeTask({ id: 'task-tamper-1', task_key: 'task-tamper-1', attempt_number: 1, instructions: 'TRIGGER_TAMPER' })
        }),
      (err: unknown) => err instanceof DevBridgeDomainError && err.code === 'WORKSPACE_CONTAINMENT_VIOLATED'
    );
    delete process.env.DEVBRIDGE_TEST_PROTECTED_FILE;
    fs.writeFileSync(protectedFile, 'ORIGINAL_SAFE', 'utf8');

    // 6. Cancellation terminates spawned worker promptly
    let capturedKill: (() => void) | null = null;
    const cancelPromise = adapter.runWorker({
      userId: 'user-rec-1',
      projectId: 'proj-rec-1',
      workspacePath: ws,
      workspaceApproved: true,
      briefSpec: brief,
      attemptNumber: 1,
      task: makeTask({ id: 'task-cancel-1', task_key: 'task-cancel-1', attempt_number: 1, instructions: 'TRIGGER_CANCEL' }),
      onProcessSpawned: (proc) => {
        capturedKill = () => proc.kill('SIGKILL');
        setTimeout(() => capturedKill?.(), 400);
        return () => {};
      }
    });
    await assert.rejects(() => cancelPromise);
    assert.ok(capturedKill !== null, 'Expected child process handle to be registered for cancellation');
  } finally {
    if (prevProtectedEnv === undefined) delete process.env.DEVBRIDGE_TEST_PROTECTED_FILE;
    else process.env.DEVBRIDGE_TEST_PROTECTED_FILE = prevProtectedEnv;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('duplicate credit debit prevention preserves idempotency key on retry', async () => {
  const charges = new Map<string, number>();
  let balance = 2000;
  const debitCredits = async (input: { idempotencyKey: string; amount: number }) => {
    if (!charges.has(input.idempotencyKey)) {
      charges.set(input.idempotencyKey, input.amount);
      balance -= input.amount;
    }
    return { ok: true, balance };
  };
  const r1 = await debitCredits({ idempotencyKey: 'dev:proj-1:task-1:a1', amount: 1500 });
  const r2 = await debitCredits({ idempotencyKey: 'dev:proj-1:task-1:a1', amount: 1500 });
  assert.equal(r1.balance, 500);
  assert.equal(r2.balance, 500);
  assert.equal(charges.size, 1);
});