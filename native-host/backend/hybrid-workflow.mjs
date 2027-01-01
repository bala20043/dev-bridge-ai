/**
 * Mode 2 — Genuine Production Hybrid Workflow & Non-Generative Readiness Probe.
 *
 * - Codex plans once and performs final review (using core review engine v2.0.0 schemaVersion 2).
 * - Antigravity generates structured code proposals and targeted corrections ONLY when
 *   preventive isolation, effective permissions, credential separation, and automatic
 *   invocation are independently verified.
 * - Reuses compatible Mode 3 infrastructure (file manifest, cross-file validation,
 *   candidate identity, browser verification, review preflight, correction loop guard)
 *   WITHOUT modifying Mode 1 or Mode 3 behavior and WITHOUT calling Alpha X Gateway.
 * - NEVER silently switches to Codex coding or Assisted mode.
 * - NEVER spends any Codex or Antigravity request when readiness fails.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spec, combine } from './spec.mjs';
import {
  buildFileManifest,
  diagnoseFailure,
  identifyAffectedFiles,
  loadCheckpoint,
  parseSingleFileProposal,
  saveCheckpoint,
  validateCrossFileConsistency
} from './mode3-health.mjs';
import {
  createCandidateRevision,
  verifyCandidateIntegrity
} from './candidate-identity.mjs';
import {
  runAuthoritativeBrowserVerification,
  verifyAuthoritativeBrowserEvidence
} from './browser-evidence.mjs';
import {
  buildUnifiedVerificationReport,
  classifyReviewDecision,
  runReviewPreflight
} from './review-pipeline.mjs';
import {
  BestCandidateTracker,
  CorrectionLoopGuard,
  buildSharedContract,
  buildTargetedCorrectionPrompt,
  classifyFailureDetailed,
  validateGeneratedTestsQuality
} from './correction-engine.mjs';
import {
  buildProjectDesignSpec,
  inspectStaticUiQuality
} from './design-system.mjs';
import { EVIDENCE_KEY_VERSION } from './evidence-key-store.mjs';
import {
  classifyNumericConstraints,
  generateBoundaryTestCases,
  evaluateBoundaryTestResults,
  buildBoundaryReviewSection
} from './hybrid-boundary-testing.mjs';
import {
  DYNAMIC_RESOURCE_LIMITS,
  buildDynamicManifest,
  validateDynamicManifest
} from './dynamic-project-manifest.mjs';
import { buildTaskGraph, calculateBudgetPreflight } from './dynamic-task-graph.mjs';
import { buildTaskContext, buildProjectMemoryIndex } from './dynamic-context-manager.mjs';
import {
  validateSingleFile,
  validatePartialIntegration,
  validateCompleteIntegration,
  identifyCorrectionScope,
  saveDynamicCheckpoint,
  loadDynamicCheckpoint,
  deliverDynamicProject
} from './dynamic-development-coordinator.mjs';

export {
  classifyNumericConstraints,
  generateBoundaryTestCases,
  evaluateBoundaryTestResults,
  buildBoundaryReviewSection,
  DYNAMIC_RESOURCE_LIMITS,
  buildDynamicManifest,
  validateDynamicManifest,
  buildTaskGraph,
  calculateBudgetPreflight,
  buildTaskContext,
  buildProjectMemoryIndex,
  validateSingleFile,
  validatePartialIntegration,
  validateCompleteIntegration,
  identifyCorrectionScope,
  saveDynamicCheckpoint,
  loadDynamicCheckpoint,
  deliverDynamicProject
};

export const DEFAULT_AGY_EXECUTABLE = path.join(os.homedir(), '.gemini', 'bin', 'agy.exe');
export const MODE2_ASSISTED_STORE_DIR = 'C:\\Users\\balam\\DevBridge-Projects\\.mode2-assisted-store';
export const MODE2_ASSISTED_WORKSPACE_DIR = 'C:\\Users\\balam\\DevBridge-Projects\\.mode2-assisted-workspace';
export const MODE2_SANDBOX_EXE = 'C:\\Users\\balam\\Downloads\\devbridge-ai-cli-consolidation\\installer\\dist\\payload\\devbridge-sandbox.exe';
export const MODE2_MCP_CONFIG_PATH = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'devbridge-antigravity-test', 'mcp_config.json');

/**
 * Genuinely inspects the active MCP plugin mcp_config.json and verifies both
 * sides (com.devbridge.custom_v1 backend and Antigravity MCP plugin) point to
 * the exact same canonical Mode 2 assisted store, workspace, and sandbox binary.
 * Never hardcodes sharedStoreMatched=true.
 */
export function checkAssistedSharedStore({
  mcpConfigPath = MODE2_MCP_CONFIG_PATH,
  expectedStoreDir = MODE2_ASSISTED_STORE_DIR,
  expectedWorkspaceDir = MODE2_ASSISTED_WORKSPACE_DIR,
  expectedSandboxExe = MODE2_SANDBOX_EXE
} = {}) {
  const norm = (p) => (p ? path.resolve(String(p)).toLowerCase() : '');
  const result = {
    mcpConfigPath,
    expectedStoreDir,
    expectedWorkspaceDir,
    expectedSandboxExe,
    mcpStoreDir: null,
    mcpWorkspaceDir: null,
    mcpSandboxExe: null,
    storeExists: fs.existsSync(expectedStoreDir),
    workspaceExists: fs.existsSync(expectedWorkspaceDir),
    sandboxExists: fs.existsSync(expectedSandboxExe),
    sharedStoreMatched: false,
    workspaceMatched: false,
    sandboxMatched: false,
    blockingReasons: []
  };

  if (!fs.existsSync(mcpConfigPath)) {
    result.blockingReasons.push('MCP plugin mcp_config.json was not found.');
    return result;
  }
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
  } catch {
    result.blockingReasons.push('MCP plugin mcp_config.json is unreadable or invalid JSON.');
    return result;
  }
  const env = cfg?.mcpServers?.devbridge?.env || {};
  result.mcpStoreDir = env.DEVBRIDGE_STORE_DIR || null;
  result.mcpWorkspaceDir = env.DEVBRIDGE_PROPOSAL_WORKSPACE || null;
  result.mcpSandboxExe = env.DEVBRIDGE_SANDBOX_EXE || null;

  result.workspaceMatched = Boolean(result.mcpWorkspaceDir && norm(result.mcpWorkspaceDir) === norm(expectedWorkspaceDir) && result.workspaceExists);
  result.sandboxMatched = Boolean(result.mcpSandboxExe && norm(result.mcpSandboxExe) === norm(expectedSandboxExe) && result.sandboxExists);
  result.sharedStoreMatched = Boolean(
    result.mcpStoreDir &&
      norm(result.mcpStoreDir) === norm(expectedStoreDir) &&
      result.storeExists &&
      result.workspaceMatched &&
      result.sandboxMatched
  );

  if (!result.mcpStoreDir || norm(result.mcpStoreDir) !== norm(expectedStoreDir)) {
    result.blockingReasons.push('MCP plugin DEVBRIDGE_STORE_DIR does not match the Mode 2 assisted store.');
  }
  if (!result.storeExists) result.blockingReasons.push('Mode 2 assisted store directory does not exist.');
  if (!result.workspaceMatched) result.blockingReasons.push('MCP plugin DEVBRIDGE_PROPOSAL_WORKSPACE does not match or does not exist.');
  if (!result.sandboxMatched) result.blockingReasons.push('MCP plugin DEVBRIDGE_SANDBOX_EXE does not match or does not exist.');
  return result;
}
export const DEFAULT_HYBRID_BUDGETS = Object.freeze({
  codex: 3,
  antigravity: 6
});

const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

/**
 * Strictly non-generative Antigravity CLI probe.
 * - Checks executable presence, version, and Google OAuth login status.
 * - Optionally inspects a single stream-json `init` frame with ZERO prompt sent.
 * - NEVER sets preventiveIsolationVerified=true or credentialSeparationVerified=true
 *   unless the CLI explicitly attests enforced tool restrictions with zero unverified tools.
 */
export async function probeAntigravityCapabilities({
  executable = DEFAULT_AGY_EXECUTABLE,
  inspectInit = false,
  spawnSyncFn = spawnSync,
  spawnFn = spawn,
  timeoutMs = 12000
} = {}) {
  const checkedAt = new Date().toISOString();
  const base = {
    checkedAt,
    executable,
    installed: false,
    version: null,
    authenticated: false,
    authMethod: null,
    interactiveAvailable: false,
    sandboxSupported: false,
    acpSupported: false,
    agentDiscoveredByList: null,
    agentLoaded: null,
    permissionMode: null,
    advertisedToolCount: null,
    hasEffectivePermissionsField: false,
    hasPermissionsField: false,
    restrictedExecutionSupported: false,
    preventiveIsolationVerified: false,
    credentialSeparationVerified: false,
    automaticExecutionSupported: false,
    permissionAttestationStatus: 'CONFIGURATION_PRESENT',
    isolationStatus: 'ISOLATION_UNVERIFIED',
    blockingCode: 'AGY_NOT_INSTALLED',
    blockingReason: 'Antigravity CLI (agy.exe) was not found.'
  };

  if (!executable || !fs.existsSync(executable)) {
    return base;
  }
  base.installed = true;
  base.interactiveAvailable = true;

  try {
    const ver = spawnSyncFn(executable, ['--version'], {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8'
    });
    if (!ver.error && ver.status === 0) {
      const m = String(ver.stdout || '').trim().match(/\d+\.\d+\.\d+/);
      base.version = m ? m[0] : String(ver.stdout || '').trim() || null;
    }
  } catch {}

  try {
    const login = spawnSyncFn(executable, ['login', '--status'], {
      windowsHide: true,
      timeout: 6000,
      encoding: 'utf8'
    });
    const text = `${login.stdout || ''} ${login.stderr || ''}`;
    if (!login.error && login.status === 0 && /signed in as .+\(Google OAuth\)/i.test(text) && !/not signed|signed out/i.test(text)) {
      base.authenticated = true;
      base.authMethod = 'Google OAuth';
    }
  } catch {}

  if (!base.authenticated) {
    base.blockingCode = 'AGY_OAUTH_UNVERIFIED';
    base.blockingReason = 'Antigravity Google OAuth login could not be verified.';
    return base;
  }

  // Non-generative CLI flag inspection via --help
  try {
    const help = spawnSyncFn(executable, ['--help'], {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8'
    });
    const hText = `${help.stdout || ''} ${help.stderr || ''}`;
    base.sandboxSupported = /--sandbox\b/.test(hText);
    base.acpSupported = /\bacp\b/.test(hText);
  } catch {}

  // Default honest status before init frame inspection
  base.blockingCode = 'AGY_TOOLS_ADVERTISED';
  base.blockingReason = `Antigravity CLI ${base.version || 'unknown'} is authenticated, but pre-prompt effective_permissions attestation and OAuth credential separation from model-controlled tools are not verified.`;

  if (!inspectInit) {
    return base;
  }

  // Strictly non-generative init frame check (ZERO user prompt sent)
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-hyb-probe-'));
  const agent = `devbridge-probe-${crypto.randomUUID().slice(0, 8)}`;
  try {
    const dir = path.join(cwd, '.agents', 'agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${agent}.md`), [
      '---',
      `name: ${agent}`,
      'description: Return JSON proposal only.',
      'tools: []',
      'excludeDefaultComponents: true',
      'mainAgent: true',
      'subagent: false',
      'mcpServers: []',
      'plugins: []',
      'hooks: []',
      'skills: []',
      'agents: []',
      'commandExecutionPolicy: "off"',
      '---',
      '',
      '# System Prompt',
      '',
      'JSON only.'
    ].join('\n'));
    const settings = path.join(cwd, 'policy.json');
    fs.writeFileSync(settings, JSON.stringify({
      modelProvider: '',
      permissions: {
        deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)']
      }
    }));
    const schemaPath = path.join(cwd, 'output.json');
    fs.writeFileSync(schemaPath, JSON.stringify({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      additionalProperties: false
    }));

    try {
      const list = spawnSyncFn(executable, ['agents', '--no-server', '--settings', settings], {
        cwd, windowsHide: true, timeout: 8000, encoding: 'utf8'
      });
      base.agentDiscoveredByList = String(list.stdout || '').includes(agent);
    } catch {
      base.agentDiscoveredByList = false;
    }

    const initInfo = await new Promise((resolve) => {
      const child = spawnFn(executable, [
        '--no-server', '--sandbox', '--disable-slash-commands',
        '--agent', agent, '--settings', settings,
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--json-schema', schemaPath
      ], { cwd, stdio: 'pipe', windowsHide: true, shell: false });

      let buf = '';
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { child.stdin.destroy(); child.kill('SIGKILL'); } catch {}
        resolve(res);
      };
      const timer = setTimeout(() => finish({ timeout: true }), timeoutMs);
      child.on('error', () => finish({ error: true }));
      child.stdout.on('data', (d) => {
        buf += d.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const t = line.trim();
          if (!t) continue;
          try {
            const frame = JSON.parse(t);
            if (frame.event === 'init') {
              const init = frame.init || {};
              const tools = Array.isArray(init.tools) ? init.tools : [];
              finish({
                agentLoaded: init.agent ?? null,
                permissionMode: init.permission_mode ?? null,
                toolCount: tools.length,
                hasEffectivePermissionsField: 'effective_permissions' in init,
                hasPermissionsField: 'permissions' in init
              });
            }
          } catch {}
        }
      });
      child.stderr.resume();
    });

    if (initInfo && !initInfo.timeout && !initInfo.error) {
      base.agentLoaded = initInfo.agentLoaded;
      base.permissionMode = initInfo.permissionMode;
      base.advertisedToolCount = initInfo.toolCount;
      base.hasEffectivePermissionsField = Boolean(initInfo.hasEffectivePermissionsField);
      base.hasPermissionsField = Boolean(initInfo.hasPermissionsField);

      if (initInfo.toolCount === 0 && initInfo.permissionMode === 'request-review') {
        base.restrictedExecutionSupported = true;
        base.permissionAttestationStatus = 'POLICY_SUPPORTED';
        // Still requires separate verified OAuth credential separation before enabling unattended execution
        base.blockingCode = 'CREDENTIAL_ISOLATION_UNVERIFIED';
        base.blockingReason = `Antigravity CLI ${base.version} reported 0 tools, but OAuth credential separation from runtime tools still requires independent verification.`;
      } else {
        base.restrictedExecutionSupported = false;
        base.preventiveIsolationVerified = false;
        base.credentialSeparationVerified = false;
        base.automaticExecutionSupported = false;
        base.permissionAttestationStatus = 'CONFIGURATION_PRESENT';
        base.blockingCode = 'AGY_TOOLS_ADVERTISED';
        base.blockingReason = `Antigravity CLI ${base.version} advertised ${initInfo.toolCount} tools without effective_permissions attestation (hasEffectivePermissions=${initInfo.hasEffectivePermissionsField}). Unattended execution remains blocked; Assisted IDE MCP (/devbridge-run) remains available.`;
      }
    }
  } finally {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
  }
  return base;
}

/**
 * Evaluates authoritative backend Mode 2 readiness.
 * Never trusts browser-supplied readiness flags.
 */
export function evaluateBackendHybridReadiness({
  codexReady = true,
  sandboxReady = true,
  nativeHostConnected = true,
  antigravityProbe = null,
  ideInstalled = true,
  mcpConnected = true
} = {}) {
  const agy = antigravityProbe || {
    installed: false,
    version: null,
    authenticated: false,
    restrictedExecutionSupported: false,
    preventiveIsolationVerified: false,
    credentialSeparationVerified: false,
    automaticExecutionSupported: false,
    blockingCode: 'AGY_NOT_PROBED',
    blockingReason: 'Antigravity capability probe has not been run.'
  };

  const automaticEligible = Boolean(
    codexReady &&
      sandboxReady &&
      nativeHostConnected &&
      agy.installed &&
      agy.authenticated &&
      agy.restrictedExecutionSupported &&
      agy.preventiveIsolationVerified &&
      agy.credentialSeparationVerified &&
      agy.automaticExecutionSupported
  );

  const assistedEligible = Boolean(ideInstalled && agy.authenticated && mcpConnected);

  const state = automaticEligible
    ? 'READY'
    : !agy.installed
      ? 'UNAVAILABLE'
      : !agy.authenticated
        ? 'AUTHENTICATION_REQUIRED'
        : assistedEligible
          ? 'ASSISTED_ONLY'
          : 'BLOCKED';

  const blockingReasons = [];
  if (!codexReady) blockingReasons.push('Codex CLI is unavailable or not authenticated.');
  if (!sandboxReady) blockingReasons.push('Windows AppContainer sandbox is unavailable.');
  if (!agy.installed) blockingReasons.push('Antigravity CLI is not installed.');
  if (!agy.authenticated) blockingReasons.push('Antigravity Google OAuth is not verified.');
  if (!automaticEligible && agy.blockingReason) blockingReasons.push(agy.blockingReason);

  return {
    mode: 'hybrid',
    state,
    ready: automaticEligible,
    assistedReady: assistedEligible,
    automationLevel: automaticEligible ? 4 : assistedEligible ? 3 : agy.installed ? 1 : 0,
    automationCode: automaticEligible ? 'AUTOMATIC_PROJECT' : assistedEligible ? 'ASSISTED_PROJECT' : 'BLOCKED',
    codexReady,
    sandboxReady,
    nativeHostConnected,
    ideInstalled,
    mcpConnected,
    antigravity: agy,
    blockingCode: automaticEligible ? null : agy.blockingCode || 'HYBRID_NOT_READY',
    blockingReasons
  };
}

/**
 * Builds the Mode 2 schemaVersion 2 review envelope for core review engine v2.0.0.
 * Explicitly labels executionMode as 'hybrid' (never mislabeled as Mode 3 / gateway).
 */
export function buildMode2ReviewEnvelope({
  candidate,
  baselineFingerprint,
  verificationWorkspaceFingerprint,
  trustedTestSuiteFingerprint,
  sandboxEvidence,
  browserEvidence,
  browserIntegrityVerified,
  nodeTestGroupsExecuted,
  nodeTestGroupsPassed,
  requirementResults,
  boundarySummary = null,
  keyVersion = EVIDENCE_KEY_VERSION
}) {
  const viewportMap = {};
  if (Array.isArray(browserEvidence?.viewports)) {
    for (const vp of browserEvidence.viewports) {
      viewportMap[vp.label || `${vp.width}x${vp.height}`] = { overflowPx: Number(vp.overflowPx ?? 0) };
    }
  }
  const reqList = (Array.isArray(requirementResults) ? requirementResults : []).map((r) => ({
    id: String(r.id || r.requirementId || 'REQ-1'),
    status: r.status || 'UNVERIFIED',
    method: String(r.method || 'sandbox+browser')
  }));
  const integrityOk = Boolean(browserIntegrityVerified);
  return {
    schemaVersion: 2,
    executionMode: 'hybrid',
    subMode: 'assisted',
    originExecutionMode: 'hybrid',
    candidateId: candidate.candidateId,
    candidateRevision: Number(candidate.revision || 1),
    sourceIdentity: {
      ...(baselineFingerprint ? { baselineFingerprint } : {}),
      applicationFingerprint: candidate.sourceFingerprint,
      ...(verificationWorkspaceFingerprint ? { verificationWorkspaceFingerprint } : {}),
      ...(trustedTestSuiteFingerprint ? { trustedTestSuiteFingerprint } : {})
    },
    browserVerification: {
      runner: String(browserEvidence?.runner || 'devbridge-cdp'),
      browser: String(browserEvidence?.browser || 'edge-headless'),
      candidateId: String(browserEvidence?.candidateId || ''),
      sourceFingerprint: String(browserEvidence?.sourceFingerprint || ''),
      passed: Number(browserEvidence?.passed ?? 0),
      failed: Number(browserEvidence?.failed ?? 0),
      skipped: Number(browserEvidence?.skipped ?? 0),
      viewports: viewportMap,
      consoleErrorCount: Array.isArray(browserEvidence?.consoleErrors) ? browserEvidence.consoleErrors.length : 0,
      externalRequestCount: Array.isArray(browserEvidence?.externalRequests) ? browserEvidence.externalRequests.length : 0,
      integrityVerified: integrityOk,
      keyVersion: Number(browserEvidence?.integrity?.keyVersion ?? keyVersion)
    },
    acceptanceCheckSummary: {
      nodeTestGroupsExecuted: Number(nodeTestGroupsExecuted ?? sandboxEvidence?.passedCount ?? 0),
      nodeTestGroupsPassed: Number(nodeTestGroupsPassed ?? sandboxEvidence?.passedCount ?? 0),
      mandatoryRequirementsTotal: reqList.length,
      mandatoryRequirementsVerified: reqList.filter((r) => r.status === 'VERIFIED').length,
      browserChecksPassed: Number(browserEvidence?.passed ?? 0),
      browserChecksFailed: Number(browserEvidence?.failed ?? 0)
    },
    requirementResults: reqList,
    ...(boundarySummary ? { boundaryTesting: buildBoundaryReviewSection(boundarySummary) } : {}),
    evidenceIntegrity: {
      authority: 'devbridge-trusted-backend',
      algorithm: 'hmac-sha256',
      keyVersion: Number(keyVersion),
      verified: integrityOk
    }
  };
}

function defaultIndependentGuard(targets, kind, customIndependent) {
  if (typeof customIndependent === 'string' && customIndependent.trim()) {
    return customIndependent;
  }
  const web = kind === 'web';
  const entry = web ? 'app.js' : targets.find((t) => !t.startsWith('test/')) || 'src/app.js';
  const testFile = targets.find((t) => t.startsWith('test/') && t.endsWith('.cjs')) || 'test/app.test.cjs';
  return [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const read = (f) => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');",
    "test('DB_PROJECT_CONTRACT', () => {",
    web
      ? [
          "  const html = read('index.html');",
          "  assert.match(html, /<script[^>]+src=[\"'](?:\\.\\/)?app\\.js[\"']/i);",
          "  assert.match(html, /<link[^>]+href=[\"'](?:\\.\\/)?style\\.css[\"']/i);",
          "  assert.ok(read('style.css').trim());",
          `  const api = require('../${entry}');`
        ].join('\n')
      : `  const api = require('../${entry}');`,
    "  assert.ok(typeof api === 'function' || (api && Object.keys(api).length > 0), 'Export testable logic');",
    '});',
    `require('./${path.basename(testFile)}');`
  ].join('\n');
}

function makeGoal(input, targets) {
  const web = input.kind === 'web';
  return [
    `Create one small self-contained ${web ? 'static browser app' : 'Node.js CommonJS module'}. Name: ${input.name}`,
    `User requirements: ${input.description}`,
    `Use requirement REQ-1. Plan up to six related steps as one release. The complete set of targets must be exactly ${targets.join(', ')}. Use only these paths and write all of them.`,
    web
      ? 'Link style.css and app.js from index.html. No external resources or network calls. Guard DOM access for Node. Export core logic with conditional CommonJS exports for Node tests.'
      : 'Use module.exports for the public API. No server, filesystem or network access.',
    'Use no packages. Include at least two meaningful node:test cases with node:assert/strict covering the brief and an edge case. No skipped tests. Keep all files together under 120 KiB.'
  ].join('\n');
}

/**
 * Genuine Production Mode 2 Hybrid Workflow.
 * Always revalidates readiness server-side before spending any Codex or Antigravity request.
 */
export async function runHybridWorkflow(
  { load, launcher, executable },
  progress,
  delivery,
  input,
  checkpoint,
  options = {}
) {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const log = (...parts) => progress(parts.join(' '));

  const subMode = input.subMode === 'assisted' ? 'assisted' : 'automatic';

  // 1A. ASSISTED_HYBRID path (Level 3: ASSISTED_PROJECT) — NEVER invokes unattended agy.exe
  if (subMode === 'assisted') {
    const sharedStore = options.sharedStoreOverride || checkAssistedSharedStore();
    if (!sharedStore.sharedStoreMatched) {
      const code = sharedStore.workspaceMatched
        ? (sharedStore.sandboxMatched ? 'SHARED_STORE_MISMATCH' : 'SANDBOX_EXE_MISMATCH')
        : 'PROPOSAL_WORKSPACE_MISMATCH';
      throw Object.assign(
        new Error(sharedStore.blockingReasons.join(' ') || code),
        { code, phase: 'readiness', subMode, sharedStore, codexUsed: 0, antigravityUsed: 0 }
      );
    }

    const targets =
      Array.isArray(input.customTargets) && input.customTargets.length >= 2
        ? input.customTargets.map((t) => String(t).replace(/\\/g, '/'))
        : spec({ name: input.name, description: input.description, kind: input.kind, repair: Boolean(input.repair) }).targets;
    const guard = 'test/independent.test.cjs';
    const goal = makeGoal(input, targets);
    const briefHash = sha(goal);
    const pid = input.resumeProjectId || 'prj-m2a-' + crypto.randomUUID();
    const storeDir = options.storeDirOverride || MODE2_ASSISTED_STORE_DIR;
    const workspaceDir = options.workspaceDirOverride || MODE2_ASSISTED_WORKSPACE_DIR;
    const codexLimit =
      Number.isInteger(input.codexBudget) && input.codexBudget >= 1 && input.codexBudget <= 12
        ? input.codexBudget
        : DEFAULT_HYBRID_BUDGETS.codex;
    const antigravityLimit =
      Number.isInteger(input.antigravityBudget) && input.antigravityBudget >= 1 && input.antigravityBudget <= 12
        ? input.antigravityBudget
        : DEFAULT_HYBRID_BUDGETS.antigravity;

    const { restrictedPlan } = options.adapters?.runtime || (await load('runtime/restricted-actions'));
    const { registerAuthorizedProject } = options.adapters?.project || (await load('communication/project-service'));
    const { submitPlan } = options.adapters?.plan || (await load('communication/plan-service'));
    const { createTask } = options.adapters?.task || (await load('communication/task-service'));
    const { validatePlanAgainstBrief } = options.adapters?.planValidator || (await load('verification/plan-validator'));

    fs.mkdirSync(storeDir, { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, 'test'), { recursive: true });
    const env = {
      DEVBRIDGE_STORE_DIR: storeDir,
      DEVBRIDGE_PROPOSAL_WORKSPACE: workspaceDir,
      DEVBRIDGE_PROPOSAL_PROJECT_ID: pid,
      DEVBRIDGE_SANDBOX_EXE: MODE2_SANDBOX_EXE,
      DEVBRIDGE_AUTO_REVIEW: '0'
    };
    const brief = {
      description: goal,
      hash: briefHash,
      revision: 1,
      sourceComplete: true,
      mandatoryIds: ['REQ-1'],
      optionalIds: [],
      requirements: [{ id: 'REQ-1', sourceText: input.description, mandatory: true, section: 'custom' }]
    };

    registerAuthorizedProject(
      {
        project_id: pid,
        project_name: input.name,
        project_description: goal,
        requirements: [input.description.slice(0, 1900)],
        approved_workspace_ref: 'phase2/test-workspace/mode2-assisted',
        brief_revision: 1,
        brief_hash: brief.hash
      },
      env
    );

    await checkpoint();
    log(`Assisted Hybrid • Planning via Codex (1/${codexLimit})…`);
    const call = { executable, timeoutMs: 150000 };
    const savedPlan = input.savedPlan || (await restrictedPlan(call, brief, workspaceDir));
    const codexUsed = input.savedPlan ? Number(input.codexUsed || 0) : 1;
    assert.ok(validatePlanAgainstBrief(brief, savedPlan.tasks).valid);
    const t = combine(savedPlan, targets, goal);

    const saved = submitPlan(
      'chatgpt',
      {
        project_id: pid,
        title: t.title,
        summary: savedPlan.summary,
        steps: t.steps,
        acceptance_criteria: t.acceptanceCriteria,
        requirement_ids: t.requirementIds
      },
      env
    );
    const task = createTask(
      'chatgpt',
      {
        project_id: pid,
        plan_id: saved.plan.plan_id,
        title: t.title,
        instructions: t.instructions,
        acceptance_criteria: t.acceptanceCriteria,
        requirement_ids: t.requirementIds,
        brief_revision: 1,
        requires_review: true,
        target_files: targets,
        priority: t.priority,
        initial_status: 'READY'
      },
      env
    ).task;

    saveCheckpoint(
      delivery,
      pid,
      {
        projectId: pid,
        executionMode: 'hybrid',
        subMode: 'assisted',
        automationLevel: 3,
        status: 'WAITING_FOR_ANTIGRAVITY',
        command: '/devbridge-run',
        name: input.name,
        kind: input.kind,
        briefHash,
        savedPlan,
        taskId: task.task_id,
        planId: saved.plan.plan_id,
        storeDir,
        workspaceDir,
        targets,
        guard,
        codexUsed,
        codexLimit,
        antigravityUsed: 0,
        antigravityLimit,
        createdAt: startedAt
      },
      {}
    );

    log(`WAITING_FOR_ANTIGRAVITY • Project ${pid} • Task ${task.task_id} • Run /devbridge-run in Antigravity IDE`);
    return {
      status: 'WAITING_FOR_ANTIGRAVITY',
      executionMode: 'hybrid',
      subMode: 'assisted',
      automationLevel: 3,
      command: '/devbridge-run',
      outputDir: delivery,
      projectId: pid,
      planId: saved.plan.plan_id,
      taskId: task.task_id,
      storeDir,
      workspaceDir,
      targets,
      codexRequestsUsed: codexUsed,
      antigravityTasksUsed: 0,
      hostedCreditsSpent: 0,
      elapsedMs: Date.now() - startedMs
    };
  }

  // 1B. AUTOMATIC_HYBRID path — preserves strict AGY_TOOLS_ADVERTISED unattended CLI guard
  const agyProbe = options.probeAntigravityFn
    ? await options.probeAntigravityFn()
    : await probeAntigravityCapabilities({ executable: options.agyExecutable || DEFAULT_AGY_EXECUTABLE, inspectInit: true });
  const readiness = evaluateBackendHybridReadiness({
    codexReady: options.codexReady !== false,
    sandboxReady: options.sandboxReady !== false,
    nativeHostConnected: true,
    antigravityProbe: agyProbe,
    ideInstalled: options.ideInstalled !== false,
    mcpConnected: options.mcpConnected !== false
  });

  if (!readiness.ready) {
    throw Object.assign(
      new Error(readiness.blockingReasons.join(' ') || readiness.blockingCode || 'HYBRID_NOT_READY'),
      {
        code: readiness.blockingCode || 'HYBRID_NOT_READY',
        phase: 'readiness',
        subMode,
        readiness,
        codexUsed: 0,
        antigravityUsed: 0
      }
    );
  }

  // Require an explicit Antigravity structured proposal generator adapter
  const generateProposalFn = options.antigravityGenerateFn;
  if (typeof generateProposalFn !== 'function') {
    throw Object.assign(new Error('ANTIGRAVITY_ADAPTER_UNAVAILABLE'), {
      code: 'ANTIGRAVITY_ADAPTER_UNAVAILABLE',
      phase: 'readiness',
      codexUsed: 0,
      antigravityUsed: 0
    });
  }

  const targets =
    Array.isArray(input.customTargets) && input.customTargets.length >= 2
      ? input.customTargets.map((t) => String(t).replace(/\\/g, '/'))
      : spec({ name: input.name, description: input.description, kind: input.kind, repair: Boolean(input.repair) }).targets;
  const manifest = buildFileManifest(input.kind, targets);
  const guard = 'test/independent.test.cjs';
  const independent = defaultIndependentGuard(targets, input.kind, input.independentTest);
  const goal = makeGoal(input, targets);
  const briefHash = sha(goal);
  const designSpec = buildProjectDesignSpec({ name: input.name, description: input.description, kind: input.kind });
  const loopGuard = new CorrectionLoopGuard({ maxSameError: 2, maxTotalRounds: 4 });
  const bestTracker = new BestCandidateTracker();
  const browserVerifyFn = options.browserVerifyFn || (input.kind === 'web' ? runAuthoritativeBrowserVerification : null);

  const codexLimit =
    Number.isInteger(input.codexBudget) && input.codexBudget >= 1 && input.codexBudget <= 12
      ? input.codexBudget
      : DEFAULT_HYBRID_BUDGETS.codex;
  const antigravityLimit =
    Number.isInteger(input.antigravityBudget) && input.antigravityBudget >= 1 && input.antigravityBudget <= 12
      ? input.antigravityBudget
      : DEFAULT_HYBRID_BUDGETS.antigravity;
  const repairEnabled = input.repair !== false;
  const pid = input.resumeProjectId || 'prj-m2-' + crypto.randomUUID();

  let phase = 'readiness';
  let codexUsed = 0;
  let antigravityUsed = 0;
  let correctionCount = 0;
  let savedPlan = input.savedPlan || null;
  let completedFiles = {};
  let fileContents = {};
  let reviewHistory = [];
  let lastBrowserEvidence = null;
  let lastUnifiedReport = null;
  let lastCandidate = null;
  let candidateRevisionNum = 0;

  if (input.resumeProjectId) {
    const loaded = loadCheckpoint(delivery, input.resumeProjectId);
    if (loaded.ok && loaded.checkpoint.briefHash === briefHash) {
      savedPlan = loaded.checkpoint.savedPlan || savedPlan;
      completedFiles = loaded.checkpoint.completedFiles || {};
      fileContents = loaded.files || {};
      codexUsed = Number(loaded.checkpoint.codexUsed || 0);
      antigravityUsed = Number(loaded.checkpoint.antigravityUsed || 0);
      reviewHistory = Array.isArray(loaded.checkpoint.reviewHistory) ? loaded.checkpoint.reviewHistory : [];
      log(`Resumed Mode 2 checkpoint • ${Object.keys(completedFiles).length}/${manifest.length} files preserved`);
    }
  }

  const persistCp = (extra = {}) =>
    saveCheckpoint(
      delivery,
      pid,
      {
        projectId: pid,
        executionMode: 'hybrid',
        automationLevel: readiness.automationLevel,
        cliVersion: agyProbe.version || null,
        name: input.name,
        kind: input.kind,
        briefHash,
        savedPlan,
        manifest,
        completedFiles,
        pendingFiles: manifest.map((m) => m.path).filter((p) => !completedFiles[p]),
        codexUsed,
        codexLimit,
        antigravityUsed,
        antigravityLimit,
        correctionCount,
        reviewHistory,
        ...extra
      },
      fileContents
    );

  const { restrictedPlan, restrictedReview, prepareReviewPayload, guardRestrictedTargets } =
    options.adapters?.runtime || (await load('runtime/restricted-actions'));
  const { registerAuthorizedProject } = options.adapters?.project || (await load('communication/project-service'));
  const { submitPlan } = options.adapters?.plan || (await load('communication/plan-service'));
  const { createTask, claimTask, updateTaskStatus } = options.adapters?.task || (await load('communication/task-service'));
  const { submitReport } = options.adapters?.report || (await load('communication/report-service'));
  const { submitCodeProposal } = options.adapters?.proposal || (await load('communication/proposal-service'));
  const { submitReview, validateReviewEvidence } = options.adapters?.review || (await load('communication/review-service'));
  const { readCommStoreSnapshot } = options.adapters?.store || (await load('storage/shared-store'));
  const { computeWorkspaceSourceFingerprint: fp } = options.adapters?.verification || (await load('verification/index'));
  const { validatePlanAgainstBrief } = options.adapters?.planValidator || (await load('verification/plan-validator'));

  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'devbridge-mode2-')));
  const ws = path.join(tmp, 'workspace');
  const store = path.join(tmp, 'store');

  try {
    for (const d of [store, path.join(ws, 'src'), path.join(ws, 'test')]) fs.mkdirSync(d, { recursive: true });
    const env = {
      DEVBRIDGE_STORE_DIR: store,
      DEVBRIDGE_PROPOSAL_WORKSPACE: ws,
      DEVBRIDGE_PROPOSAL_PROJECT_ID: pid,
      DEVBRIDGE_AUTO_REVIEW: '0'
    };
    const brief = {
      description: goal,
      hash: briefHash,
      revision: 1,
      sourceComplete: true,
      mandatoryIds: ['REQ-1'],
      optionalIds: [],
      requirements: [{ id: 'REQ-1', sourceText: input.description, mandatory: true, section: 'custom' }]
    };

    fs.writeFileSync(path.join(ws, guard), independent);
    const project = registerAuthorizedProject(
      {
        project_id: pid,
        project_name: input.name,
        project_description: goal,
        requirements: [input.description.slice(0, 1900)],
        approved_workspace_ref: 'phase2/test-workspace/mode2-hybrid',
        brief_revision: 1,
        brief_hash: brief.hash
      },
      env
    );

    const call = { executable, timeoutMs: 150000 };
    const spendCodex = async (stage, fn) => {
      phase = stage;
      await checkpoint();
      if (codexUsed >= codexLimit) throw Object.assign(new Error('CODEX_BUDGET_EXHAUSTED'), { code: 'CODEX_BUDGET_EXHAUSTED' });
      codexUsed += 1;
      persistCp({ status: 'RUNNING', phase });
      log(`Codex ${codexUsed}/${codexLimit} • ${stage}`);
      return await fn();
    };
    const spendAgy = async (fileSpec, taskCategory, feedback = '') => {
      phase = taskCategory === 'code_debugging' ? 'correction' : 'coding';
      await checkpoint();
      if (antigravityUsed >= antigravityLimit) {
        persistCp({ status: 'PAUSED', failedFile: fileSpec.path, lastFailureCode: 'ANTIGRAVITY_BUDGET_EXHAUSTED' });
        throw Object.assign(new Error('ANTIGRAVITY_BUDGET_EXHAUSTED'), { code: 'ANTIGRAVITY_BUDGET_EXHAUSTED' });
      }
      antigravityUsed += 1;
      persistCp({ status: 'RUNNING', phase, currentFile: fileSpec.path });
      log(`Antigravity ${antigravityUsed}/${antigravityLimit} • ${taskCategory} • ${fileSpec.path}`);
      const resp = await generateProposalFn({
        projectId: pid,
        fileSpec,
        taskCategory,
        planSummary: savedPlan.summary,
        feedback,
        existingFiles: fileContents,
        designSpec,
        targets
      });
      const parsed = parseSingleFileProposal(resp.content, fileSpec.path, resp.finishReason || 'stop');
      if (!parsed.ok) throw Object.assign(new Error(parsed.code), { code: parsed.code });
      fileContents[fileSpec.path] = parsed.file.content;
      completedFiles[fileSpec.path] = {
        provider: 'antigravity',
        cliVersion: agyProbe.version || null,
        hash: sha(parsed.file.content),
        completedAt: new Date().toISOString()
      };
      persistCp({ status: 'RUNNING', currentFile: null });
      log(`File completed • ${fileSpec.path}`);
    };

    // 2. Codex Planning
    if (!savedPlan) {
      savedPlan = await spendCodex('planning', () => restrictedPlan(call, brief, ws));
      persistCp({ status: 'RUNNING', phase: 'planning' });
    }
    assert.ok(validatePlanAgainstBrief(brief, savedPlan.tasks).valid);
    const t = combine(savedPlan, targets, goal);
    const saved = submitPlan(
      'chatgpt',
      {
        project_id: pid,
        title: t.title,
        summary: savedPlan.summary,
        steps: t.steps,
        acceptance_criteria: t.acceptanceCriteria,
        requirement_ids: t.requirementIds
      },
      env
    );
    const task = createTask(
      'chatgpt',
      {
        project_id: pid,
        plan_id: saved.plan.plan_id,
        title: t.title,
        instructions: t.instructions,
        acceptance_criteria: t.acceptanceCriteria,
        requirement_ids: t.requirementIds,
        brief_revision: 1,
        requires_review: true,
        target_files: [...targets, guard],
        priority: t.priority,
        initial_status: 'READY'
      },
      env
    ).task;

    const worker = 'antigravity';
    const session = crypto.randomUUID();
    const ref = { project_id: pid, task_id: task.task_id };
    claimTask(worker, session, { ...ref, lease_seconds: 3600 }, env);
    const setStatus = (v) => updateTaskStatus(worker, session, { ...ref, status: v }, env);
    setStatus('IN_PROGRESS');

    // 3. Antigravity file-by-file proposal generation
    for (const fileSpec of manifest) {
      if (completedFiles[fileSpec.path] && fileContents[fileSpec.path]) continue;
      await spendAgy(fileSpec, 'code_generation');
    }

    // 4. Verify -> Correct -> Review loop
    let propId = null;
    let result = null;
    let passed = 0;
    let output = '';
    let reviewDecision = null;
    let finalReview = null;
    let finalSubmit = null;

    for (let round = 0; round < 3; round++) {
      phase = 'validation';
      const xCheck = validateCrossFileConsistency(fileContents, input.kind);
      const testFileTarget = targets.find((f) => f.startsWith('test/') && f.endsWith('.cjs'));
      const appEntryTarget = input.kind === 'web' ? 'app.js' : targets.find((f) => !f.startsWith('test/'));
      const tQuality = testFileTarget ? validateGeneratedTestsQuality(fileContents[testFileTarget], appEntryTarget || 'app.js') : { ok: true, issues: [] };
      const uiQuality = input.kind === 'web' ? inspectStaticUiQuality(fileContents, designSpec) : { ok: true, findings: [] };

      if (!xCheck.ok || !tQuality.ok) {
        if (!repairEnabled || antigravityUsed >= antigravityLimit) {
          throw Object.assign(new Error('CROSS_FILE_VALIDATION_FAILED'), { code: 'CROSS_FILE_VALIDATION_FAILED' });
        }
        const diag = classifyFailureDetailed([...xCheck.issues, ...tQuality.issues].join('\n'), targets, input.kind);
        const affected = !tQuality.ok && testFileTarget ? [testFileTarget] : diag.affectedFiles;
        correctionCount += 1;
        for (const fPath of affected) {
          const specItem = manifest.find((m) => m.path === fPath);
          if (specItem) {
            await spendAgy(
              specItem,
              'code_debugging',
              buildTargetedCorrectionPrompt({
                requirementText: input.description,
                diagnosis: diag,
                fileSpec: specItem,
                currentSource: fileContents[fPath],
                contract: buildSharedContract({ kind: input.kind, targets, fileContents, designSpec }),
                remainingTokens: 3200
              })
            );
          }
        }
        continue;
      }

      const proposedFiles = targets.map((p) => ({ path: p, operation: 'write', content: fileContents[p] }));
      guardRestrictedTargets(ws, proposedFiles);
      await checkpoint();
      phase = 'sandbox';
      propId = 'prop_' + crypto.randomUUID();
      const preFp = fp(ws);
      result = await submitCodeProposal(
        worker,
        session,
        {
          ...ref,
          proposal_id: propId,
          brief_revision: 1,
          brief_hash: brief.hash,
          source_fingerprint: preFp,
          requirement_ids: t.requirementIds,
          implementation_summary: `Mode 2 Hybrid generation (${manifest.length} files)`,
          proposed_files: proposedFiles,
          test_file: guard
        },
        env,
        { sandboxLauncherPathOverride: launcher, timeoutMs: 20000 }
      );

      if (!result.ok) {
        const diag = classifyFailureDetailed(String(result.feedback || 'Sandbox failed.'), targets, input.kind);
        const loopDec = loopGuard.evaluateNext({
          errorFingerprint: diag.fingerprint,
          proposedSourceHash: sha(targets.map((p) => fileContents[p] || '').join('\0')),
          targetedFiles: diag.affectedFiles
        });
        if (!diag.needsAiCorrection || loopDec.shouldStop || !repairEnabled || antigravityUsed >= antigravityLimit || round + 1 >= 3) {
          throw Object.assign(new Error(diag.needsAiCorrection ? (loopDec.stopCode || 'TESTING_FAILED') : diag.category), {
            code: diag.needsAiCorrection ? (loopDec.stopCode || 'TESTING_FAILED') : diag.category
          });
        }
        correctionCount += 1;
        const contract = buildSharedContract({ kind: input.kind, targets, fileContents, designSpec });
        for (const fPath of diag.affectedFiles) {
          const specItem = manifest.find((m) => m.path === fPath);
          if (specItem) {
            await spendAgy(
              specItem,
              'code_debugging',
              buildTargetedCorrectionPrompt({
                requirementText: input.description,
                diagnosis: diag,
                fileSpec: specItem,
                currentSource: fileContents[fPath],
                contract,
                remainingTokens: 3200
              })
            );
          }
        }
        continue;
      }

      assert.equal(result.enforcement_level, 'OS_SANDBOX_ENFORCED');
      output = result.verification_output;
      passed = Number(output.match(/\bpass (\d+)/)?.[1]);
      candidateRevisionNum += 1;
      const promotedFileMap = Object.fromEntries(targets.map((f) => [f, fs.readFileSync(path.join(ws, f))]));
      lastCandidate = createCandidateRevision({
        projectId: pid,
        taskId: task.task_id,
        revision: candidateRevisionNum,
        role: 'tested',
        parentCandidateId: lastCandidate?.candidateId || null,
        parentSourceFingerprint: lastCandidate?.sourceFingerprint || preFp,
        requirementsFingerprint: brief.hash,
        planFingerprint: sha(JSON.stringify(savedPlan)),
        fileContents: promotedFileMap,
        verificationStatus: 'SANDBOX_VERIFIED'
      });

      const sandboxEvidence = {
        verificationType: 'sandbox',
        projectId: pid,
        taskId: task.task_id,
        candidateId: lastCandidate.candidateId,
        sourceFingerprint: lastCandidate.sourceFingerprint,
        proposalId: propId,
        enforcementLevel: result.enforcement_level,
        passed: true,
        passedCount: passed,
        failed: 0,
        skipped: 0,
        output
      };

      if (input.kind === 'web' && typeof browserVerifyFn === 'function') {
        phase = 'browser_verification';
        lastBrowserEvidence = await browserVerifyFn({ workspaceDir: ws, candidate: lastCandidate });
      }

      const integrityNow = verifyCandidateIntegrity(lastCandidate, ws);
      lastUnifiedReport = buildUnifiedVerificationReport({
        candidate: lastCandidate,
        kind: input.kind,
        requiredFiles: targets,
        staticValidation: { ok: true, issues: [] },
        crossFileValidation: xCheck,
        sandboxEvidence,
        browserEvidence: lastBrowserEvidence,
        uiQualityReport: uiQuality,
        testQualityReport: tQuality,
        requirements: brief.requirements,
        integrityCheck: integrityNow
      });

      bestTracker.consider({
        candidate: lastCandidate,
        fileContents,
        mandatoryPassed: lastUnifiedReport.requirementEvidence.filter((r) => r.mandatory && r.status === 'VERIFIED').length,
        mandatoryTotal: lastUnifiedReport.requirementEvidence.filter((r) => r.mandatory).length,
        testsPassed: passed,
        securityOk: true,
        browserOk: lastBrowserEvidence?.status === 'PASSED'
      });

      phase = 'review_preflight';
      const preflight = runReviewPreflight({
        candidate: lastCandidate,
        workspaceDir: ws,
        savedPlan,
        requiredFiles: targets,
        sandboxEvidence,
        browserEvidence: lastBrowserEvidence,
        unifiedReport: lastUnifiedReport,
        requireBrowserEvidence: input.kind === 'web' && Boolean(options.requireBrowserEvidence),
        codexUsed,
        codexLimit
      });
      if (!preflight.ok) {
        persistCp({ status: preflight.status, lastFailureCode: preflight.status });
        throw Object.assign(new Error(preflight.status), { code: preflight.status });
      }

      setStatus('TESTING');
      const fingerprint = fp(ws);
      const report = submitReport(
        worker,
        session,
        {
          ...ref,
          implementation_summary: `Mode 2 Hybrid generation (${manifest.length} files)`,
          modified_files: targets,
          test_results: output,
          passed_tests: passed,
          failed_tests: 0,
          source_fingerprint: fingerprint,
          completion_status: 'READY_FOR_REVIEW',
          evidence: {
            proposal_id: propId,
            enforcement_level: result.enforcement_level,
            briefRevision: 1,
            briefHash: brief.hash,
            requirementChecks: [
              {
                requirementId: 'REQ-1',
                taskId: task.task_id,
                attemptNumber: 1,
                briefRevision: 1,
                briefHash: brief.hash,
                sourceFingerprint: fingerprint,
                passed: true,
                executionMode: 'node-test',
                command: 'node --preserve-symlinks --preserve-symlinks-main -- ' + guard,
                exitCode: 0,
                checkedOutputs: [output],
                timestamp: new Date().toISOString()
              }
            ]
          }
        },
        env
      ).report;

      const current = readCommStoreSnapshot('chatgpt', env).snapshot.tasks.find((x) => x.task_id === task.task_id);
      validateReviewEvidence(project.project, current, report);

      const trustedTestSuiteFingerprint = sha(fs.readFileSync(path.join(ws, guard)));
      const browserIntegrityCheck = lastBrowserEvidence
        ? verifyAuthoritativeBrowserEvidence(lastBrowserEvidence, lastCandidate, options.evidenceSigningKey)
        : { ok: false };
      const mode2Envelope =
        input.kind === 'web' && lastBrowserEvidence
          ? buildMode2ReviewEnvelope({
              candidate: lastCandidate,
              baselineFingerprint: preFp,
              verificationWorkspaceFingerprint: fingerprint,
              trustedTestSuiteFingerprint,
              sandboxEvidence,
              browserEvidence: lastBrowserEvidence,
              browserIntegrityVerified: browserIntegrityCheck.ok,
              nodeTestGroupsExecuted: passed,
              nodeTestGroupsPassed: passed,
              requirementResults: lastUnifiedReport.requirementEvidence.map((r) => ({
                id: r.requirementId,
                status: r.status,
                method: 'sandbox+browser'
              }))
            })
          : undefined;

      const opts = { storeDir: store, requireVerifiedExecution: true, ...(mode2Envelope ? { mode3Envelope: mode2Envelope } : {}) };
      prepareReviewPayload(current, report, ws, opts);
      finalReview = await spendCodex('review', () => restrictedReview(call, current, report, ws, opts));
      const dec = classifyReviewDecision(finalReview.reviewDecision);
      reviewDecision = dec.decision;
      reviewHistory.push({
        decision: reviewDecision,
        summary: finalReview.reviewSummary,
        corrections: finalReview.requestedCorrections || [],
        candidateId: lastCandidate.candidateId,
        sourceFingerprint: lastCandidate.sourceFingerprint,
        at: new Date().toISOString()
      });

      finalSubmit = submitReview(
        'chatgpt',
        {
          ...ref,
          report_id: report.report_id,
          review_decision: reviewDecision,
          review_summary: finalReview.reviewSummary,
          requested_corrections: finalReview.requestedCorrections
        },
        env
      );
      if (reviewDecision === 'ACCEPTED') break;
      if (reviewDecision === 'CHANGES_REQUIRED') {
        persistCp({ status: 'CHANGES_REQUIRED', reviewDecision, reviewSummary: finalReview.reviewSummary });
        throw Object.assign(new Error('REVIEW_SAVED'), { code: 'REVIEW_SAVED' });
      }
      throw Object.assign(new Error('REVIEW_REJECTED'), { code: 'REVIEW_REJECTED' });
    }

    if (reviewDecision !== 'ACCEPTED') {
      throw Object.assign(new Error('REVIEW_NOT_ACCEPTED'), { code: 'REVIEW_NOT_ACCEPTED' });
    }

    // 5. Final atomic delivery under Mode 2 namespace
    await checkpoint();
    phase = 'delivery';
    const slug = input.name.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40);
    const out = fs.mkdtempSync(path.join(delivery, 'building-m2-'));
    try {
      for (const file of [...targets, guard]) {
        const from = path.join(ws, file);
        const dest = path.join(out, file);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(from, dest, fs.constants.COPYFILE_EXCL);
        assert.equal(sha(fs.readFileSync(from)), sha(fs.readFileSync(dest)));
      }
      const receipt = {
        projectId: pid,
        executionMode: 'hybrid',
        automationLevel: readiness.automationLevel,
        provider: 'antigravity',
        cliVersion: agyProbe.version || null,
        name: input.name,
        kind: input.kind,
        brief: input.description,
        codexRequestsUsed: codexUsed,
        antigravityTasksUsed: antigravityUsed,
        correctionCount,
        review: reviewDecision,
        summary: finalReview.reviewSummary,
        reviewHistory,
        testsPassed: passed,
        testsFailed: 0,
        enforcement: result.enforcement_level,
        files: [...targets, guard],
        hashes: Object.fromEntries([...targets, guard].map((f) => [f, sha(fs.readFileSync(path.join(out, f)))])),
        proposal: propId,
        project: finalSubmit.project_status,
        startedAt,
        completedAt: new Date().toISOString(),
        elapsedMs: Date.now() - startedMs,
        hostedCreditsSpent: 0
      };
      fs.writeFileSync(path.join(out, 'Delivery.json'), JSON.stringify(receipt, null, 2));
      const target = path.join(delivery, `Project-Mode2-${slug}-${pid.slice(7)}`);
      fs.renameSync(out, target);
      persistCp({ status: 'COMPLETED', outputDir: target });
      return { outputDir: target, deliveryJsonPath: path.join(target, 'Delivery.json'), receipt };
    } catch (e) {
      fs.rmSync(out, { recursive: true, force: true });
      throw e;
    }
  } catch (error) {
    const code = String(error.code || error.message);
    const cleanCode = /^[A-Z0-9_]{2,90}$/.test(code) ? code : 'CHECK_FAILED';
    persistCp({ status: 'FAILED', lastFailureCode: cleanCode, phase });
    throw Object.assign(
      new Error(`${phase} / ${cleanCode} / codex ${codexUsed} / antigravity ${antigravityUsed}`),
      { code: cleanCode, phase, projectId: pid, codexUsed, antigravityUsed }
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
