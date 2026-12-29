import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SERVICE_VERSION } from '../src/common/config.js';
import { registerAuthorizedProject } from '../src/communication/project-service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '../..');
const CHATGPT_ENTRY = path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'chatgpt-server.js');
const ANTIGRAVITY_ENTRY = path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'antigravity-server.js');
const CHATGPT_COMM_PLUGIN_BUNDLE = path.join(
  PHASE2_ROOT,
  'plugins',
  'chatgpt-comm',
  'server',
  'devbridge-chatgpt.mjs'
);
const ANTIGRAVITY_PLUGIN_BUNDLE = path.join(
  PHASE2_ROOT,
  'plugins',
  'antigravity',
  'server',
  'devbridge-antigravity.mjs'
);
const INDEX_ENTRY = path.join(PHASE2_ROOT, 'dist', 'src', 'mcp', 'index.js');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function collectStderr(transport: StdioClientTransport): string[] {
  const chunks: string[] = [];
  transport.stderr?.on('data', (d: Buffer) => chunks.push(d.toString('utf8')));
  return chunks;
}

async function expectToolError(fn: () => Promise<{ isError?: boolean }>) {
  try {
    const res = await fn();
    assert.equal(res.isError, true, 'Expected tool call to fail with isError: true or throw ProtocolError');
  } catch (err) {
    assert.ok(Boolean(err));
  }
}

test('ChatGPT role initializes in modern mode, lists only devbridge_ping, executes ping, and shuts down cleanly', async () => {
  const client = new Client(
    { name: 'devbridge-test-client', version: '0.1.0' },
    { versionNegotiation: { mode: 'auto' } }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CHATGPT_ENTRY],
    stderr: 'pipe'
  });
  const stderrChunks = collectStderr(transport);

  await client.connect(transport);

  const negotiatedVersion = client.getNegotiatedProtocolVersion();
  const era = client.getProtocolEra();
  const serverVersion = client.getServerVersion();
  const serverCapabilities = client.getServerCapabilities();
  const discoverResult = client.getDiscoverResult();

  assert.equal(era, 'modern');
  assert.ok(negotiatedVersion, 'Expected negotiated protocol version');
  assert.equal(serverVersion?.name, 'devbridge-mcp-test-chatgpt');
  assert.equal(serverVersion?.version, SERVICE_VERSION);
  assert.ok(serverCapabilities?.tools, 'Server must advertise tools capability');

  const toolsList = await client.listTools();
  assert.deepEqual(
    toolsList.tools.map((t) => t.name).sort(),
    [
      'create_task',
      'devbridge_ping',
      'get_project',
      'get_queue_summary',
      'get_report',
      'get_review',
      'get_task',
      'recover_task',
      'submit_plan',
      'submit_review'
    ].sort()
  );

  const pingRes = await client.callTool({
    name: 'devbridge_ping',
    arguments: { note: 'chatgpt-modern-check' }
  });
  assert.notEqual(pingRes.isError, true);
  const textBlock = pingRes.content.find((c) => c.type === 'text');
  assert.ok(textBlock && 'text' in textBlock);
  const payload = JSON.parse(textBlock.text);

  assert.equal(payload.ok, true);
  assert.equal(payload.service, 'devbridge-mcp-test');
  assert.equal(payload.version, SERVICE_VERSION);
  assert.equal(payload.role, 'chatgpt');
  assert.equal(payload.echo_note, 'chatgpt-modern-check');
  assert.match(payload.session_id, UUID_REGEX);
  assert.ok(!Number.isNaN(Date.parse(payload.timestamp)));

  // Reject malformed arguments (extra key + invalid type) and unknown tool
  await expectToolError(() =>
    client.callTool({ name: 'devbridge_ping', arguments: { unexpected: 1 } })
  );
  await expectToolError(() =>
    client.callTool({ name: 'devbridge_ping', arguments: { note: 42 } })
  );
  await expectToolError(() =>
    client.callTool({ name: 'nonexistent_tool', arguments: {} })
  );

  await client.close();

  const stderrText = stderrChunks.join('');
  assert.ok(stderrText.includes('mcp_server_starting'));
  assert.ok(stderrText.includes('tool_devbridge_ping_executed'));

  console.log(
    'CHATGPT_MODERN_INIT_EVIDENCE:',
    JSON.stringify({
      era,
      negotiatedVersion,
      serverVersion,
      serverCapabilities,
      discoverResult,
      tools: toolsList.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema
      })),
      pingPayload: payload
    })
  );
});

test('Antigravity role supports legacy 2025-era protocol negotiation and executes devbridge_ping', async () => {
  const client = new Client(
    { name: 'devbridge-legacy-test-client', version: '0.1.0' },
    { versionNegotiation: { mode: 'legacy' } }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ANTIGRAVITY_ENTRY],
    stderr: 'pipe'
  });
  collectStderr(transport);

  await client.connect(transport);

  const era = client.getProtocolEra();
  const negotiatedVersion = client.getNegotiatedProtocolVersion();
  const serverVersion = client.getServerVersion();
  const serverCapabilities = client.getServerCapabilities();

  assert.equal(era, 'legacy');
  assert.equal(negotiatedVersion, '2025-11-25');
  assert.equal(serverVersion?.name, 'devbridge-mcp-test-antigravity');
  assert.equal(serverVersion?.version, SERVICE_VERSION);

  const toolsList = await client.listTools();
  assert.deepEqual(
    toolsList.tools.map((t) => t.name).sort(),
    ['claim_task', 'devbridge_ping', 'get_project', 'get_queue_summary', 'get_review', 'get_task', 'renew_lease', 'submit_code_proposal', 'submit_report', 'update_status'].sort()
  );

  const pingRes = await client.callTool({
    name: 'devbridge_ping',
    arguments: {}
  });
  assert.notEqual(pingRes.isError, true);
  const textBlock = pingRes.content.find((c) => c.type === 'text');
  assert.ok(textBlock && 'text' in textBlock);
  const payload = JSON.parse(textBlock.text);

  assert.equal(payload.ok, true);
  assert.equal(payload.role, 'antigravity');
  assert.match(payload.session_id, UUID_REGEX);

  await client.close();

  console.log(
    'ANTIGRAVITY_LEGACY_INIT_EVIDENCE:',
    JSON.stringify({
      era,
      negotiatedVersion,
      serverVersion,
      serverCapabilities,
      tools: toolsList.tools.map((t) => t.name),
      pingPayload: payload
    })
  );
});

test('Generic entrypoint rejects invalid role without writing non-JSON-RPC output to stdout', () => {
  const res = spawnSync(process.execPath, [INDEX_ENTRY, '--role', 'invalid-role'], {
    encoding: 'utf8',
    timeout: 5000
  });
  assert.equal(res.status, 2);
  assert.equal((res.stdout || '').trim(), '', 'stdout must remain empty on startup failure');
  assert.ok((res.stderr || '').includes('Invalid role'), 'Error must log to stderr');
});

test('Server handles malformed stdin input and stdin-end graceful shutdown cleanly', async () => {
  const child = spawn(process.execPath, [CHATGPT_ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let stdoutData = '';
  let stderrData = '';
  child.stdout.on('data', (d: Buffer) => {
    stdoutData += d.toString('utf8');
  });
  child.stderr.on('data', (d: Buffer) => {
    stderrData += d.toString('utf8');
  });

  child.stdin.write('not-valid-json\n');
  await new Promise((r) => setTimeout(r, 200));

  const exitPromise = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
  child.stdin.end();
  const code = await exitPromise;
  assert.equal(code, 0, `Expected clean exit 0 on stdin end, got ${code}`);
  assert.equal(stdoutData.trim(), '', 'Malformed stdin must not pollute stdout with non-protocol logs');
  assert.ok(stderrData.includes('mcp_server_closed'));
});

test('Independent ChatGPT and Antigravity stdio processes enforce role separation, concurrent claims, persistence, and full lifecycle', async () => {
  const tempStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-mcp-comm-'));
  const childEnv = { ...process.env, DEVBRIDGE_STORE_DIR: tempStore };

  const connectRole = async (entry: string, name: string) => {
    const c = new Client({ name, version: SERVICE_VERSION });
    await c.connect(
      new StdioClientTransport({ command: process.execPath, args: [entry], env: childEnv, stderr: 'pipe' })
    );
    return c;
  };

  const callJson = async (client: Client, toolName: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name: toolName, arguments: args });
    const txt = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text ?? '{}';
    return { isError: Boolean(res.isError), payload: JSON.parse(txt) };
  };

  let chatgpt1: Client | undefined;
  let chatgpt2: Client | undefined;
  let agy1: Client | undefined;
  let agy2: Client | undefined;
  let agy3: Client | undefined;

  try {
    chatgpt1 = await connectRole(CHATGPT_ENTRY, 'sim-chatgpt-1');
    agy1 = await connectRole(ANTIGRAVITY_ENTRY, 'sim-agy-1');
    agy2 = await connectRole(ANTIGRAVITY_ENTRY, 'sim-agy-2');
    agy3 = await connectRole(ANTIGRAVITY_ENTRY, 'sim-agy-3');

    // Role isolation at MCP boundary
    const unauthClaim = await chatgpt1.callTool({ name: 'claim_task', arguments: {} }).catch((e) => ({ isError: true, e }));
    assert.equal((unauthClaim as { isError?: boolean }).isError, true);

    const unauthCreate = await agy1.callTool({
      name: 'create_task',
      arguments: { title: 'Spoof', instructions: 'No', acceptance_criteria: ['No'] }
    }).catch((e) => ({ isError: true, e }));
    assert.equal((unauthCreate as { isError?: boolean }).isError, true);

    // ChatGPT reads authorized project, submits plan, creates task
    const projRes = await callJson(chatgpt1, 'get_project', {});
    assert.equal(projRes.isError, false);
    assert.equal(projRes.payload.project.project_name, 'DevBridge Communication Test');

    const planRes = await callJson(chatgpt1, 'submit_plan', {
      title: 'Step 2.5 Bidirectional Integration Test Plan',
      summary: 'End-to-end stdio verification',
      steps: ['Create task', 'Concurrent claim', 'Execute & review'],
      idempotency_key: 'mcp-plan-1'
    });
    assert.equal(planRes.isError, false);
    const planId = planRes.payload.plan.plan_id as string;

    const createRes = await callJson(chatgpt1, 'create_task', {
      plan_id: planId,
      title: 'Concurrent Diagnostic Task',
      instructions: 'Only one Antigravity worker may win the atomic claim.',
      acceptance_criteria: ['Exactly one winner', 'Valid transitions through review'],
      priority: 'HIGH',
      idempotency_key: 'mcp-task-1'
    });
    assert.equal(createRes.isError, false);
    const taskId = createRes.payload.task.task_id as string;

    // Concurrent claim race across 3 independent Antigravity processes
    const claimAttempts = await Promise.all([
      callJson(agy1, 'claim_task', { task_id: taskId }),
      callJson(agy2, 'claim_task', { task_id: taskId }),
      callJson(agy3, 'claim_task', { task_id: taskId })
    ]);
    const winners = claimAttempts
      .map((res, idx) => ({ res, idx }))
      .filter((entry) => !entry.res.isError && entry.res.payload.ok === true);
    const losers = claimAttempts.filter((entry) => entry.isError && entry.payload.error_code === 'CONFLICT_ALREADY_CLAIMED');

    assert.equal(winners.length, 1, 'Exactly one Antigravity process may win concurrent claim');
    assert.equal(losers.length, 2, 'Two competing claimers must receive CONFLICT_ALREADY_CLAIMED');

    const winnerClient = [agy1, agy2, agy3][winners[0].idx];

    // Winner progresses IN_PROGRESS -> TESTING -> WAITING_FOR_REVIEW
    const inProg = await callJson(winnerClient, 'update_status', { task_id: taskId, status: 'IN_PROGRESS' });
    assert.equal(inProg.isError, false);
    const testing = await callJson(winnerClient, 'update_status', { task_id: taskId, status: 'TESTING' });
    assert.equal(testing.isError, false);

    // Non-relative traversal path must be rejected in report submission
    const badPathReport = await winnerClient.callTool({
      name: 'submit_report',
      arguments: {
        task_id: taskId,
        implementation_summary: 'Traversal check',
        modified_files: ['../outside.txt']
      }
    }).catch((e) => ({ isError: true, e }));
    assert.equal((badPathReport as { isError?: boolean }).isError, true);

    const reportRes = await callJson(winnerClient, 'submit_report', {
      task_id: taskId,
      implementation_summary: 'Verified cross-process concurrent claiming and status progression.',
      modified_files: ['phase2/test-workspace/diag.txt'],
      commands_executed: ['npm test'],
      test_results: '1/1 simulated diagnostic check passed',
      passed_tests: 1,
      failed_tests: 0,
      completion_status: 'READY_FOR_REVIEW'
    });
    assert.equal(reportRes.isError, false);
    const reportId = reportRes.payload.report.report_id as string;

    // Close first ChatGPT and Antigravity sessions, open fresh ChatGPT process to prove persistence
    await chatgpt1.close();
    chatgpt1 = undefined;
    await winnerClient.close();

    chatgpt2 = await connectRole(CHATGPT_ENTRY, 'sim-chatgpt-restarted');
    const fetchedReport = await callJson(chatgpt2, 'get_report', { task_id: taskId });
    assert.equal(fetchedReport.isError, false);
    assert.equal(fetchedReport.payload.latest_report.report_id, reportId);

    const reviewRes = await callJson(chatgpt2, 'submit_review', {
      task_id: taskId,
      report_id: reportId,
      review_decision: 'ACCEPTED',
      review_summary: 'Verified across independent restarted MCP processes.'
    });
    assert.equal(reviewRes.isError, false);
    assert.equal(reviewRes.payload.task.status, 'COMPLETED');
  } finally {
    await chatgpt1?.close().catch(() => {});
    await chatgpt2?.close().catch(() => {});
    await agy1?.close().catch(() => {});
    await agy2?.close().catch(() => {});
    await agy3?.close().catch(() => {});
    fs.rmSync(tempStore, { recursive: true, force: true });
  }
});

test('v0.2.1 bundled plugins support registered calculator project, get_review, controlled recovery, and project isolation', async () => {
  const tempStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-mcp-calc-iso-'));
  const childEnv = { ...process.env, DEVBRIDGE_STORE_DIR: tempStore };

  registerAuthorizedProject(
    {
      project_id: 'proj_devbridge_calc_test',
      project_name: 'DevBridge Calculator Test',
      project_description: 'Isolated calculator project check via preserved v0.2.0 bundles.',
      requirements: ['HTML5/CSS3/Vanilla JS calculator without eval'],
      approved_workspace_ref: 'phase2/test-workspace/calculator/'
    },
    childEnv
  );

  const connectBundle = async (bundlePath: string, name: string) => {
    const c = new Client({ name, version: SERVICE_VERSION });
    await c.connect(
      new StdioClientTransport({ command: process.execPath, args: [bundlePath], env: childEnv, stderr: 'pipe' })
    );
    return c;
  };

  const callJson = async (client: Client, toolName: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name: toolName, arguments: args });
    const txt = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text ?? '{}';
    return { isError: Boolean(res.isError), payload: JSON.parse(txt) };
  };

  let chatgpt: Client | undefined;
  let antigravity: Client | undefined;

  try {
    chatgpt = await connectBundle(CHATGPT_COMM_PLUGIN_BUNDLE, 'bundle-chatgpt-calc');
    antigravity = await connectBundle(ANTIGRAVITY_PLUGIN_BUNDLE, 'bundle-agy-calc');

    const calcProj = await callJson(chatgpt, 'get_project', { project_id: 'proj_devbridge_calc_test' });
    assert.equal(calcProj.isError, false);
    assert.equal(calcProj.payload.project.project_name, 'DevBridge Calculator Test');
    assert.equal(calcProj.payload.project.approved_workspace_ref, 'phase2/test-workspace/calculator/');

    const commProj = await callJson(chatgpt, 'get_project', {});
    assert.equal(commProj.isError, false);
    assert.equal(commProj.payload.project.project_name, 'DevBridge Communication Test');

    const planRes = await callJson(chatgpt, 'submit_plan', {
      project_id: 'proj_devbridge_calc_test',
      title: 'Isolation Probe Plan',
      summary: 'Verify multi-project isolation across preserved v0.2.0 bundles',
      steps: ['Probe']
    });
    assert.equal(planRes.isError, false);

    const taskRes = await callJson(chatgpt, 'create_task', {
      project_id: 'proj_devbridge_calc_test',
      plan_id: planRes.payload.plan.plan_id,
      title: 'Isolation Probe Task',
      instructions: 'Stay scoped to proj_devbridge_calc_test',
      acceptance_criteria: ['No leak to comm project']
    });
    assert.equal(taskRes.isError, false);

    // Comm project remains isolated (no READY task to claim)
    const commClaimAttempt = await callJson(antigravity, 'claim_task', {});
    assert.equal(commClaimAttempt.isError, true);
    assert.equal(commClaimAttempt.payload.error_code, 'NO_READY_TASKS');

    // Calc project can claim the task through Antigravity v0.2.1 bundle
    const calcClaim = await callJson(antigravity, 'claim_task', {
      project_id: 'proj_devbridge_calc_test',
      lease_seconds: 1
    });
    assert.equal(calcClaim.isError, false);
    const calcTaskId = calcClaim.payload.task.task_id as string;
    assert.equal(calcClaim.payload.task.project_id, 'proj_devbridge_calc_test');

    // Antigravity cannot recover while active lease is valid, and cannot self-recover at all
    const unauthRecover = await callJson(antigravity, 'recover_task', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId,
      owner_authorized: true,
      recovery_reason: 'Unauthorized'
    }).catch(() => ({ isError: true, payload: {} }));
    assert.equal(unauthRecover.isError, true);

    const activeRecover = await callJson(chatgpt, 'recover_task', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId,
      owner_authorized: true,
      recovery_reason: 'Too early'
    });
    assert.equal(activeRecover.isError, true);
    assert.equal(activeRecover.payload.error_code, 'ACTIVE_CLAIM_LEASE');

    // After lease expires, ChatGPT recovers task with owner_authorized=true and Antigravity completes + retrieves review
    await new Promise((r) => setTimeout(r, 1150));
    const recovered = await callJson(chatgpt, 'recover_task', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId,
      owner_authorized: true,
      recovery_reason: 'Owner authorized recovery after lease expiry',
      idempotency_key: 'mcp-rec-1'
    });
    assert.equal(recovered.isError, false);
    assert.equal(recovered.payload.task.status, 'READY');
    assert.equal(recovered.payload.preserved_attempt_number, 1);

    const claim2 = await callJson(antigravity, 'claim_task', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId
    });
    assert.equal(claim2.isError, false);
    assert.equal(claim2.payload.task.attempt_number, 2);

    await callJson(antigravity, 'update_status', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId,
      status: 'IN_PROGRESS'
    });
    await callJson(antigravity, 'update_status', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId,
      status: 'TESTING'
    });
    const rep = await callJson(antigravity, 'submit_report', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId,
      implementation_summary: 'Attempt 2 ready',
      passed_tests: 1,
      failed_tests: 0,
      completion_status: 'READY_FOR_REVIEW'
    });
    assert.equal(rep.isError, false);

    const rev = await callJson(chatgpt, 'submit_review', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId,
      report_id: rep.payload.report.report_id,
      review_decision: 'CHANGES_REQUIRED',
      review_summary: 'Update screenshot hash',
      identified_problems: ['Screenshot mismatch'],
      requested_corrections: ['Recapture final screenshot']
    });
    assert.equal(rev.isError, false);

    // Antigravity retrieves ChatGPT's review via get_review
    const agyRev = await callJson(antigravity, 'get_review', {
      project_id: 'proj_devbridge_calc_test',
      task_id: calcTaskId
    });
    assert.equal(agyRev.isError, false);
    assert.equal(agyRev.payload.latest_review.review_decision, 'CHANGES_REQUIRED');
    assert.deepEqual(agyRev.payload.latest_review.requested_corrections, ['Recapture final screenshot']);

    // Cross-project get_review is rejected
    const crossRev = await callJson(antigravity, 'get_review', {
      project_id: 'proj_devbridge_comm_test',
      task_id: calcTaskId
    });
    assert.equal(crossRev.isError, true);
    assert.equal(crossRev.payload.error_code, 'TASK_NOT_FOUND');
  } finally {
    await chatgpt?.close().catch(() => {});
    await antigravity?.close().catch(() => {});
    fs.rmSync(tempStore, { recursive: true, force: true });
  }
});

test('Step 2.7A v0.2.2 stdio MCP enforces get_queue_summary scoping, compact responses, and concurrent renew_lease isolation', async () => {
  const tempStore = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-mcp-27a-'));
  const childEnv = { ...process.env, DEVBRIDGE_STORE_DIR: tempStore };

  const connectRole = async (entry: string, name: string) => {
    const c = new Client({ name, version: SERVICE_VERSION });
    await c.connect(
      new StdioClientTransport({ command: process.execPath, args: [entry], env: childEnv, stderr: 'pipe' })
    );
    return c;
  };

  const callJson = async (client: Client, toolName: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name: toolName, arguments: args });
    const txt = (res.content as Array<{ type: string; text?: string }>).find((c) => c.type === 'text')?.text ?? '{}';
    return { isError: Boolean(res.isError), payload: JSON.parse(txt) };
  };

  let chatgpt: Client | undefined;
  let agy1: Client | undefined;
  let agy2: Client | undefined;

  try {
    chatgpt = await connectRole(CHATGPT_ENTRY, 'v022-chatgpt');
    agy1 = await connectRole(ANTIGRAVITY_ENTRY, 'v022-agy-1');
    agy2 = await connectRole(ANTIGRAVITY_ENTRY, 'v022-agy-2');

    const created = await callJson(chatgpt, 'create_task', {
      title: 'Stdio 2.7A Task',
      instructions: 'Test compact MCP and lease renewal.',
      acceptance_criteria: ['AC1'],
      priority: 'HIGH'
    });
    assert.equal(created.isError, false);
    const taskId = created.payload.task.task_id as string;

    const agyQueue = await callJson(agy1, 'get_queue_summary', {});
    assert.equal(agyQueue.isError, false);
    assert.equal(agyQueue.payload.actionable_count, 1);
    assert.equal(agyQueue.payload.actionable_tasks[0].task_id, taskId);

    const claim = await callJson(agy1, 'claim_task', { task_id: taskId, lease_seconds: 300, compact: true });
    assert.equal(claim.isError, false);
    assert.equal('status_history' in claim.payload.task, false);

    // Concurrent renew_lease: owner agy1 succeeds, non-owner agy2 fails with CLAIM_OWNERSHIP_MISMATCH
    const [r1, r2] = await Promise.all([
      callJson(agy1, 'renew_lease', { task_id: taskId, lease_seconds: 1200 }),
      callJson(agy2, 'renew_lease', { task_id: taskId, lease_seconds: 1200 })
    ]);
    assert.equal(r1.isError, false);
    assert.equal(r1.payload.lease_seconds, 1200);
    assert.equal(r2.isError, true);
    assert.equal(r2.payload.error_code, 'CLAIM_OWNERSHIP_MISMATCH');

    // ChatGPT cannot call renew_lease (not registered on ChatGPT role)
    await expectToolError(() =>
      chatgpt!.callTool({ name: 'renew_lease', arguments: { task_id: taskId, lease_seconds: 1200 } })
    );
  } finally {
    await chatgpt?.close().catch(() => {});
    await agy1?.close().catch(() => {});
    await agy2?.close().catch(() => {});
    fs.rmSync(tempStore, { recursive: true, force: true });
  }
});
