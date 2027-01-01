/**
 * Phase 4B — Automatic Architecture Planner.
 *
 * Analyzes natural-language project requirements and preferred technologies
 * to produce a validated, versioned architecture contract without requiring
 * users to manually select project types, strategies, or sizes.
 *
 * - Never silently substitutes an unsupported explicitly requested framework
 *   (e.g., Python/FastAPI, React, Next.js, Flutter, MongoDB, PostgreSQL).
 * - Prefers lightweight built-in capabilities (HTML/CSS/JS, Node.js http, node:sqlite,
 *   crypto.scryptSync, node:test).
 */

const UNSUPPORTED_TECH_PATTERNS = [
  { key: 'python', label: 'Python', re: /\b(?:python|fastapi|django|flask)\b/i },
  { key: 'react', label: 'React / Next.js', re: /\b(?:react|next\.?js|remix)\b/i },
  { key: 'typescript', label: 'TypeScript', re: /\b(?:typescript|nestjs)\b/i },
  { key: 'flutter', label: 'Flutter / Dart', re: /\b(?:flutter|dart)\b/i },
  { key: 'mongodb', label: 'MongoDB', re: /\b(?:mongodb|mongoose)\b/i },
  { key: 'postgres', label: 'PostgreSQL', re: /\b(?:postgres|postgresql|prisma)\b/i },
  { key: 'express', label: 'Express.js (npm)', re: /\bexpress(?:\.js)?\b/i }
];

const PAYMENT_RE = /\b(?:stripe|razorpay|paypal|live payment|real payment|payment gateway|credit card processing)\b/i;
const AUTH_RE = /\b(?:login|log in|logout|sign in|signup|sign up|authentication|auth|password|user accounts?|admin account|teacher login|student login|role-based|rbac|permissions?)\b/i;
const MULTI_USER_RE = /\b(?:multi-?user|students? and teachers?|admin dashboard|customers? and admin|shared records|teacher login|student registration|e-?commerce|orders?|cart)\b/i;
const DB_RE = /\b(?:database|sqlite|sql|saved records|persistent records|student records|inventory records|orders?|customers?|crud|registration)\b/i;
const BACKEND_RE = /\b(?:backend|rest api|api endpoints?|server|login|authentication|database|sqlite|multi-?user|admin dashboard|e-?commerce|student management|inventory management|saved records)\b/i;
const OFFLINE_SIMPLE_RE = /\b(?:offline|no backend|no server|basic calculator|simple calculator|local browser|static website)\b/i;
const NODE_MODULE_RE = /\b(?:commonjs|node\.?js module|cli utility|npm module|library module)\b/i;

export const PHASE4_RUNTIME_CAPABILITIES = Object.freeze({
  architectureVersion: '4.0.0',
  supportedFrontends: Object.freeze(['html5-css3-vanilla-js']),
  supportedBackends: Object.freeze(['node-http-builtin']),
  supportedDatabases: Object.freeze(['node:sqlite']),
  supportedAuth: Object.freeze(['scrypt-opaque-session-rbac']),
  supportedTesting: Object.freeze(['node:test', 'edge-cdp', 'appcontainer-static-and-node']),
  backendLoopbackIsolationStatus: 'FULLSTACK_ISOLATION_UNVERIFIED',
  externalIntegrationsSupported: false
});

export function detectUnsupportedTechnologies(text) {
  const s = String(text || '');
  const hits = [];
  for (const item of UNSUPPORTED_TECH_PATTERNS) {
    if (item.re.test(s)) hits.push({ key: item.key, label: item.label });
  }
  return hits;
}

/**
 * Deterministically plans an application architecture from natural-language requirements.
 * Zero AI calls; returns structured contract suitable for Codex planning enrichment
 * and deterministic capability validation.
 */
export function planAutomaticArchitecture({
  projectId = 'pending',
  projectName = 'Application',
  description = '',
  requiredFeatures = '',
  preferredTechnologies = '',
  executionMode = 'codex',
  subMode = null,
  approvedBudgets = {}
} = {}) {
  const combined = `${projectName}\n${description}\n${requiredFeatures}`;
  const prefText = String(preferredTechnologies || '').trim();
  const explicitUnsupported = detectUnsupportedTechnologies(`${prefText}\n${combined}`);

  // If the user explicitly asks for an unsupported stack in preferredTechnologies or description, fail honestly.
  if (explicitUnsupported.length > 0 && (prefText.length > 0 || /\b(?:fastapi|django|flask|flutter|react|next\.?js|mongodb|postgresql)\b/i.test(combined))) {
    const names = explicitUnsupported.map((u) => u.label).join(', ');
    return {
      ok: false,
      code: 'UNSUPPORTED_TECHNOLOGY',
      unsupportedTechnologies: explicitUnsupported,
      reason: `Requested technology (${names}) is not yet verified in Phase 4 offline/sandbox execution. No alternative technology was substituted silently.`,
      supportedAlternatives: {
        frontend: 'HTML5, CSS3, Vanilla JavaScript',
        backend: 'Node.js built-in HTTP server',
        database: 'SQLite (built-in node:sqlite)',
        auth: 'scrypt password hashing + opaque server-managed sessions + RBAC'
      }
    };
  }

  const wantsPayment = PAYMENT_RE.test(combined);
  const authRequired = AUTH_RE.test(combined);
  const multiUser = MULTI_USER_RE.test(combined);
  const offlineOnly = /\boffline\b/i.test(combined) && !multiUser && !authRequired;
  const nodeModuleOnly = NODE_MODULE_RE.test(combined) && !/\b(?:website|dashboard|html|browser|page|ui)\b/i.test(combined);

  const backendRequired = !offlineOnly && !nodeModuleOnly && (BACKEND_RE.test(combined) || authRequired || multiUser);
  const databaseRequired = backendRequired && (DB_RE.test(combined) || authRequired || multiUser);
  const frontendRequired = !nodeModuleOnly;
  const authorizationRequired = authRequired && (/\b(?:admin|teacher|student|customer|role|permission)\b/i.test(combined));

  let classification = 'static-website';
  let internalKind = 'web';
  let internalStrategy = 'classic';
  if (backendRequired && databaseRequired && frontendRequired) {
    classification = 'unified-fullstack-application';
    internalKind = 'web';
    internalStrategy = 'dynamic';
  } else if (backendRequired) {
    classification = 'backend-api-application';
    internalKind = 'node';
    internalStrategy = 'dynamic';
  } else if (nodeModuleOnly) {
    classification = 'nodejs-application';
    internalKind = 'node';
    internalStrategy = 'dynamic';
  } else if (/\b(?:multi-?page|students?|attendance|results|dashboard|settings)\b/i.test(combined) && !OFFLINE_SIMPLE_RE.test(combined)) {
    classification = 'multi-page-browser-application';
    internalKind = 'web';
    internalStrategy = 'dynamic';
  } else if (/\b(?:tracker|history|budget|expense|grade|localstorage|persist)\b/i.test(combined)) {
    classification = 'interactive-browser-application';
    internalKind = 'web';
    internalStrategy = 'classic';
  }

  const explicitRoleTokens = [];
  if (authRequired) {
    if (/\b(?:admin|administrator)\b/i.test(combined)) explicitRoleTokens.push('admin');
    if (/\b(?:teacher)\s+(?:login|account|role|auth|authentication|access|permission)|administrator\s+and\s+teacher\b/i.test(combined)) explicitRoleTokens.push('teacher');
    if (/\b(?:student)\s+(?:login|account|role|portal\s+login|self-?service\s+login|auth|authentication)\b/i.test(combined)) explicitRoleTokens.push('student');
    if (/\b(?:customer)\s+(?:login|account|role|auth|authentication)\b/i.test(combined)) explicitRoleTokens.push('customer');
    if (explicitRoleTokens.length === 0) explicitRoleTokens.push('admin', 'user');
  }
  const roles = explicitRoleTokens;

  const pendingExternalConfigs = wantsPayment
    ? ['LIVE_PAYMENT_GATEWAY_CREDENTIALS (not implemented in Phase 4 offline release)']
    : [];

  // Derive relevant development stages (skip unneeded stages for simple apps)
  const stages = [
    'requirement_analysis',
    'architecture_planning',
    ...(databaseRequired ? ['database_design'] : []),
    ...(backendRequired ? ['backend_development'] : []),
    ...(authRequired ? ['authentication'] : []),
    ...(frontendRequired ? ['frontend_development'] : []),
    ...(backendRequired && frontendRequired ? ['api_integration'] : []),
    'static_validation',
    ...(databaseRequired ? ['database_testing'] : []),
    ...(backendRequired ? ['api_testing'] : []),
    ...(frontendRequired ? ['browser_verification'] : []),
    'automatic_correction',
    'evidence_verification',
    'independent_review',
    'final_delivery'
  ];

  // Realistic request estimate without mutating approved budgets
  const estFiles = classification === 'unified-fullstack-application'
    ? 14
    : classification === 'multi-page-browser-application'
      ? 8
      : classification === 'nodejs-application'
        ? 6
        : 4;
  const estMinRequests = executionMode === 'gateway' ? estFiles : Math.max(3, Math.ceil(estFiles / 3));
  const availBudget = executionMode === 'gateway'
    ? Number(approvedBudgets.gatewayBudget ?? 10)
    : executionMode === 'hybrid'
      ? Number(approvedBudgets.antigravityBudget ?? 6)
      : Number(approvedBudgets.codexBudget ?? 4);
  const budgetSufficient = availBudget >= estMinRequests;

  return {
    ok: true,
    code: budgetSufficient ? 'ARCHITECTURE_PLANNED' : 'ADDITIONAL_BUDGET_APPROVAL_REQUIRED',
    architecture: {
      architectureVersion: PHASE4_RUNTIME_CAPABILITIES.architectureVersion,
      projectId,
      projectName,
      architectureMode: 'automatic',
      architectureClassification: classification,
      executionMode,
      ...(subMode ? { subMode } : {}),
      internalKind,
      internalStrategy,
      frontendRequired,
      backendRequired,
      databaseRequired,
      authenticationRequired: authRequired,
      authorizationRequired,
      roles,
      selectedTechnologies: {
        frontend: frontendRequired ? ['HTML5', 'CSS3', 'Vanilla JavaScript'] : [],
        backend: backendRequired ? ['Node.js (built-in http)'] : [],
        database: databaseRequired ? ['SQLite (node:sqlite DatabaseSync)'] : [],
        authentication: authRequired ? ['crypto.scryptSync', 'Opaque server-managed sessions', 'RBAC'] : [],
        testing: [
          'node:test',
          ...(databaseRequired ? ['sqlite-integration'] : []),
          ...(backendRequired ? ['loopback-api-integration'] : []),
          ...(frontendRequired ? ['edge-cdp-browser'] : [])
        ]
      },
      frontendEntry: frontendRequired ? (classification === 'unified-fullstack-application' ? 'frontend/index.html' : 'index.html') : null,
      backendEntry: backendRequired ? 'backend/server.js' : null,
      databaseEngine: databaseRequired ? 'node:sqlite' : null,
      databaseLocationPolicy: databaseRequired ? 'separate-writable-data-dir-never-in-source-hashes' : 'none',
      runtimeRequirements: {
        nodeMinVersion: '22.5.0',
        loopbackOnly: true,
        backendIsolationStatus: backendRequired ? 'FULLSTACK_ISOLATION_UNVERIFIED' : 'NOT_REQUIRED'
      },
      stages,
      estimatedFiles: estFiles,
      estimatedMinRequests: estMinRequests,
      availableBudget: availBudget,
      budgetSufficient,
      pendingExternalConfigurations: pendingExternalConfigs,
      capabilityLimitations: [
        ...(backendRequired ? ['Live untrusted backend execution remains fail-closed (FULLSTACK_ISOLATION_UNVERIFIED) until AppContainer loopback isolation is independently attested.'] : []),
        ...(pendingExternalConfigs.length > 0 ? pendingExternalConfigs : [])
      ]
    }
  };
}
