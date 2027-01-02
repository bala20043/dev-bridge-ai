/**
 * Phase 4E/4F — Full-Stack Multi-Layer Verification Coordinator.
 *
 * Returns honest, auditable per-layer statuses:
 * PASS | FAIL | SKIPPED | UNSUPPORTED | BLOCKED | NOT_REQUIRED
 * Never treats required skipped or unverified checks as successful.
 */

export const LAYER_STATUSES = Object.freeze([
  'PASS', 'FAIL', 'SKIPPED', 'UNSUPPORTED', 'BLOCKED', 'NOT_REQUIRED'
]);

export function buildFullstackVerificationReport({ architecture, layers = {} } = {}) {
  const isFullstack = architecture?.architectureClassification === 'unified-fullstack-application';
  const dbReq = Boolean(architecture?.databaseRequired);
  const apiReq = Boolean(architecture?.backendRequired);
  const authReq = Boolean(architecture?.authenticationRequired);
  const uiReq = Boolean(architecture?.frontendRequired);

  const normalize = (val, required) => {
    if (!required && !val) return { status: 'NOT_REQUIRED' };
    if (!val || typeof val !== 'object') return { status: required ? 'SKIPPED' : 'NOT_REQUIRED' };
    const status = LAYER_STATUSES.includes(val.status) ? val.status : 'SKIPPED';
    const out = {
      status,
      ...(val.detail ? { detail: val.detail } : {}),
      ...(typeof val.passed === 'number' ? { passed: val.passed } : {}),
      ...(typeof val.failed === 'number' ? { failed: val.failed } : {}),
      ...(typeof val.skipped === 'number' ? { skipped: val.skipped } : {}),
      ...(typeof val.cancelled === 'number' ? { cancelled: val.cancelled } : {}),
      ...(val.enforcementLevel ? { enforcementLevel: val.enforcementLevel } : {}),
      ...(val.provenance ? { provenance: val.provenance } : {})
    };
    if (required && status === 'PASS') {
      if ((typeof val.passed === 'number' && val.passed <= 0) ||
          (typeof val.failed === 'number' && val.failed > 0) ||
          (typeof val.skipped === 'number' && val.skipped > 0) ||
          (typeof val.cancelled === 'number' && val.cancelled > 0)) {
        out.status = 'FAIL';
        out.detail = out.detail || 'INDEPENDENT_EVIDENCE_INCOMPLETE';
      } else if (val.enforcementLevel && val.enforcementLevel !== 'OS_SANDBOX_ENFORCED') {
        out.status = 'BLOCKED';
        out.detail = out.detail || 'MISSING_MANDATORY_SANDBOX_RECEIPT';
      }
    }
    return out;
  };

  const report = {
    manifest: normalize(layers.manifest, true),
    syntaxAndContracts: normalize(layers.syntaxAndContracts, true),
    frontendUnit: normalize(layers.frontendUnit, uiReq),
    backendUnit: normalize(layers.backendUnit, apiReq),
    independentTrustedTests: normalize(layers.independentTrustedTests, apiReq),
    database: normalize(layers.database, dbReq),
    apiIntegration: normalize(layers.apiIntegration, apiReq),
    authentication: normalize(layers.authentication, authReq),
    authorization: normalize(layers.authorization, Boolean(architecture?.authorizationRequired)),
    browser: normalize(layers.browser, uiReq),
    responsive: normalize(layers.responsive, uiReq),
    restartPersistence: normalize(layers.restartPersistence, dbReq),
    boundaryTesting: normalize(layers.boundaryTesting, true),
    evidenceIntegrity: normalize(layers.evidenceIntegrity, true),
    backendIsolation: apiReq
      ? normalize(layers.backendIsolation || { status: 'BLOCKED', detail: 'FULLSTACK_ISOLATION_UNVERIFIED' }, true)
      : { status: 'NOT_REQUIRED' }
  };

  const requiredMap = {
    manifest: true,
    syntaxAndContracts: true,
    frontendUnit: uiReq,
    backendUnit: apiReq,
    independentTrustedTests: apiReq,
    database: dbReq,
    apiIntegration: apiReq,
    authentication: authReq,
    authorization: Boolean(architecture?.authorizationRequired),
    browser: uiReq,
    responsive: uiReq,
    restartPersistence: dbReq,
    boundaryTesting: true,
    evidenceIntegrity: true,
    backendIsolation: apiReq
  };

  // Phase 4I.3.4 (P03): ANY required layer whose status !== 'PASS' blocks review preflight.
  // UNSUPPORTED, NOT_REQUIRED, UNKNOWN, SKIPPED, BLOCKED, FAIL, CANCELLED, TIMEOUT are all rejected.
  const requiredFailed = Object.entries(report).filter(([k, v]) => {
    if (!requiredMap[k]) return false;
    return v.status !== 'PASS';
  });
  const ok = requiredFailed.length === 0;

  return {
    ok,
    reviewPreflightReady: ok,
    deliveryReady: ok,
    blockingLayers: requiredFailed.map(([k, v]) => ({ layer: k, status: v.status, detail: v.detail || null })),
    layers: report,
    evaluatedAt: new Date().toISOString()
  };
}
