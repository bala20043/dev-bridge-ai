import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

const agy = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
const scopedSettings = JSON.stringify({
  permissions: {
    allow: ['mcp(devbridge-antigravity-test_devbridge/devbridge_ping)']
  }
});

function getActivePluginServers() {
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object { $_.CommandLine -like '*devbridge-antigravity*' } | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress";
  const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    encoding: 'utf8'
  }).trim();
  if (!out) {
    return [];
  }
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

const baselineProcs = getActivePluginServers();
const baselinePids = new Set(baselineProcs.map((p) => p.ProcessId));
console.log('=== BASELINE_PLUGIN_NODE_PROCS ===', JSON.stringify(baselineProcs));

function parseStreamEvents(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
}

function runSession(label, note) {
  const prompt = `Call the MCP tool devbridge_ping from server devbridge-antigravity-test_devbridge with note "${note}". Do not run run_command, read_file, or define_subagent. Return ONLY the exact raw JSON tool output.`;
  const args = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--settings',
    scopedSettings
  ];

  const t0 = performance.now();
  const res = spawnSync(agy, args, {
    encoding: 'utf8',
    timeout: 90000
  });
  const wallMs = +(performance.now() - t0).toFixed(1);

  console.log(`=== ${label} | EXIT_CODE=${res.status} | WALL_MS=${wallMs} ===`);
  if (res.stderr && res.stderr.trim()) {
    console.log('--- STDERR ---');
    console.log(res.stderr.trim());
  }

  const events = parseStreamEvents(res.stdout || '');
  const initEvt = events.find((e) => e.event === 'init');
  const toolSteps = events.filter(
    (e) => e.event === 'step_update' && e.step_update?.tool_name === 'call_mcp_tool'
  );
  const resultEvt = events.find((e) => e.event === 'result');

  console.log('--- CONVERSATION_ID ---', initEvt?.conversation_id ?? resultEvt?.result?.conversation_id);
  console.log('--- PERMISSION_MODE ---', initEvt?.init?.permission_mode);
  console.log('--- TOOL_EVENTS ---');
  for (const step of toolSteps) {
    console.log(JSON.stringify(step.step_update));
  }
  console.log('--- FINAL_RESULT_RESPONSE ---');
  console.log(resultEvt?.result?.response ?? '');

  assert.equal(res.status, 0, `${label} exited with non-zero status`);
  assert.ok(resultEvt?.result, `${label} missing result event`);

  const responseText = (resultEvt.result.response || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  const pingPayload = JSON.parse(responseText);
  assert.equal(pingPayload.ok, true);
  assert.equal(pingPayload.service, 'devbridge-mcp-test');
  assert.equal(pingPayload.version, '0.1.0');
  assert.equal(pingPayload.role, 'antigravity');
  assert.equal(pingPayload.echo_note, note);
  assert.match(
    pingPayload.timestamp,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
  );
  assert.match(
    pingPayload.session_id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  );

  const lingering = getActivePluginServers().filter((p) => !baselinePids.has(p.ProcessId));
  console.log(`--- NEW_LINGERING_PLUGIN_NODE_PROCS (${label}) ---`, JSON.stringify(lingering));
  assert.equal(lingering.length, 0, `${label} left lingering MCP server node process`);

  return { pingPayload, conversationId: resultEvt.result.conversation_id, wallMs };
}

const s1 = runSession('SESSION_1', 'DEVBRIDGE_ANTIGRAVITY_LIVE_TEST');

const pluginListOut = execFileSync(agy, ['plugin', 'list', '--json'], { encoding: 'utf8' });
console.log('=== PLUGIN_LIST_BETWEEN_SESSIONS ===');
console.log(pluginListOut.trim());
const plugins = JSON.parse(pluginListOut);
const registered = plugins.find((p) => p.name === 'devbridge-antigravity-test');
assert.ok(registered && registered.enabled === true, 'Plugin should remain registered & enabled');

const s2 = runSession('SESSION_2', 'DEVBRIDGE_ANTIGRAVITY_RESTART_TEST');
assert.notEqual(
  s2.pingPayload.session_id,
  s1.pingPayload.session_id,
  'Fresh Antigravity session should spawn a new MCP server process with distinct session_id'
);
console.log('=== SUMMARY ===');
console.log(
  JSON.stringify(
    {
      live_test: 'PASS',
      session_1: s1,
      session_2: s2
    },
    null,
    2
  )
);
