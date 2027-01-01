import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadHybrid() {
  const code = fs.readFileSync('C:/Users/balam/Downloads/devbridge ai/extension/js/services/hybrid-execution-service.js', 'utf8');
  const sandbox = { console, Date, JSON, Promise, Object, Array, String, Number, Boolean, Error, Set, Math, DevBridge: {} };
  sandbox.globalThis = sandbox; sandbox.window = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(code, sandbox);
  return sandbox.DevBridge.HybridExecutionService;
}

test('VERIFIED_MCP_TOOLS contains the 10 live Antigravity MCP tools', () => {
  const hyb = loadHybrid();
  assert.equal(hyb.VERIFIED_MCP_TOOLS.length, 10);
  assert.ok(hyb.VERIFIED_MCP_TOOLS.includes('devbridge_ping'));
  assert.ok(hyb.VERIFIED_MCP_TOOLS.includes('submit_code_proposal'));
  assert.ok(hyb.VERIFIED_MCP_TOOLS.includes('claim_task'));
  assert.ok(hyb.VERIFIED_MCP_TOOLS.includes('submit_report'));
  assert.equal(hyb.ASSISTED_COMMAND, '/devbridge-run');
});

test('classifyAutomationLevel classifies Levels 0-4 honestly and never claims Level 4 without verified isolation + invocation', () => {
  const hyb = loadHybrid();

  // Level 0: neither IDE nor CLI available
  assert.equal(
    hyb.classifyAutomationLevel({ ideInstalled: false, antigravityProbe: { installed: false, authenticated: false } }).level,
    0
  );

  // Level 1: IDE installed, MCP not connected
  assert.equal(
    hyb.classifyAutomationLevel({ ideInstalled: true, mcpConnected: false }).level,
    1
  );

  // Level 2: MCP connected, task-by-task only
  assert.equal(
    hyb.classifyAutomationLevel({ ideInstalled: true, mcpConnected: true, oneSessionAssistedSupported: false }).level,
    2
  );
  assert.equal(
    hyb.getMode2DisplayLabel({ ideInstalled: true, mcpConnected: true, oneSessionAssistedSupported: false }),
    'Assisted Hybrid — Manual Task Start'
  );

  // Level 3: current real state (Antigravity IDE 2.10.0 + Google OAuth + 10-tool MCP, unattended agy.exe blocked)
  assert.equal(
    hyb.classifyAutomationLevel({ ideInstalled: true, mcpConnected: true, oneSessionAssistedSupported: true }).level,
    3
  );
  assert.equal(
    hyb.getMode2DisplayLabel({ ideInstalled: true, mcpConnected: true, oneSessionAssistedSupported: true }),
    'Assisted Hybrid — One IDE Session Required'
  );

  // Refuses Level 4 even if agentInvocationVerified=true when preventive isolation is false!
  assert.notEqual(
    hyb.classifyAutomationLevel({ ideInstalled: true, mcpConnected: true, agentInvocationVerified: true }).level,
    4
  );

  // Only grants Level 4 when ALL security + invocation checks are independently verified
  assert.equal(
    hyb.classifyAutomationLevel({
      ideInstalled: true,
      mcpConnected: true,
      agentInvocationVerified: true,
      antigravityProbe: {
        installed: true,
        authenticated: true,
        restrictedExecutionSupported: true,
        preventiveIsolationVerified: true,
        automaticExecutionSupported: true
      }
    }).level,
    4
  );
});

test('create-project.js displays honest Mode 2 Level 3 status with Copy /devbridge-run button and zero inline styles', () => {
  const src = fs.readFileSync('C:/Users/balam/Downloads/devbridge ai/extension/pages/create-project.js', 'utf8');
  assert.ok(src.includes('Assisted Hybrid — One IDE Session Required'));
  assert.ok(src.includes('btn-copy-devbridge-run'));
  assert.equal(/style\s*[:=]/i.test(src), false);
});
