/**
 * Phase 4I.3.6A.2 — Generic Automatic Full-Stack Application Contract & Verification Compiler.
 *
 * Deterministically compiles data-only verification plans directly from a structured
 * application contract produced during planning (entities, routes, auth, roles/permissions):
 * - ZERO hardcoded CampusFlow / Inventory / Calculation routes or table names.
 * - ZERO arbitrary SQL or executable assertion code accepted from AI/extension.
 * - Strict identifier validation + parameterized templates.
 */
import crypto from 'node:crypto';

const IDENT_RE = /^[a-z][a-z0-9_]{0,63}$/i;
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');

export function computeApplicationContractFingerprint(contract) {
  return sha(JSON.stringify(contract || {}));
}

/**
 * Validates a proposed structured application contract against approved architecture.
 */
export function validateApplicationContract(contract, architecture = {}) {
  if (!contract || typeof contract !== 'object') {
    return { ok: false, code: 'APPLICATION_CONTRACT_MISSING', reason: 'Structured applicationContract is required.' };
  }
  if (contract.schemaVersion !== 1) {
    return { ok: false, code: 'APPLICATION_CONTRACT_INVALID', reason: 'applicationContract.schemaVersion must be 1.' };
  }
  if (architecture.backendRequired && (!contract.api || !Array.isArray(contract.api.routes) || contract.api.routes.length === 0)) {
    return { ok: false, code: 'API_VERIFICATION_PLAN_EMPTY', reason: 'Backend-required application must declare API routes.' };
  }
  if (architecture.databaseRequired) {
    const entities = contract.database?.entities;
    if (!Array.isArray(entities) || entities.length === 0) {
      return { ok: false, code: 'DATABASE_CONTRACT_MISSING', reason: 'Database-required application must declare at least one entity.' };
    }
    for (const ent of entities) {
      if (!ent?.table || !IDENT_RE.test(ent.table) || !ent?.primaryKey || !IDENT_RE.test(ent.primaryKey)) {
        return { ok: false, code: 'APPLICATION_CONTRACT_INVALID', reason: `Invalid entity table/primaryKey: ${ent?.table || 'unknown'}` };
      }
    }
  }
  if (architecture.authenticationRequired) {
    const auth = contract.authentication;
    if (!auth || typeof auth !== 'object' || !auth.loginRoute || !auth.logoutRoute) {
      return { ok: false, code: 'AUTH_CONTRACT_MISSING', reason: 'Authentication-required application must declare loginRoute and logoutRoute.' };
    }
  }
  if (architecture.authorizationRequired) {
    const authz = contract.authorization;
    if (!authz || !Array.isArray(authz.roles) || authz.roles.length === 0 || !Array.isArray(authz.permissions) || authz.permissions.length === 0) {
      return { ok: false, code: 'RBAC_CONTRACT_MISSING', reason: 'Authorization-required application must declare roles and permissions.' };
    }
  }
  return { ok: true, fingerprint: computeApplicationContractFingerprint(contract) };
}

function sampleValueForField(field, suffix = '001') {
  const name = String(field.name || 'val');
  const type = String(field.type || 'text').toLowerCase();
  if (field.sampleValue !== undefined) return field.sampleValue;
  if (type === 'integer' || type === 'quantity') return 10;
  if (type === 'decimal' || type === 'price' || type === 'number' || type === 'percentage') return 25.5;
  if (type === 'boolean') return 1;
  if (type === 'email') return `verify-${suffix}@example.local`;
  if (type === 'date') return '2027-01-15';
  if (type === 'identifier') return `SYN-${suffix}`;
  return `Synthetic ${name} ${suffix}`;
}

function compileEntityProbe(ent, suffix = '001') {
  if (!ent?.table || !IDENT_RE.test(ent.table) || !ent?.primaryKey || !IDENT_RE.test(ent.primaryKey)) return null;
  const fields = (ent.fields || []).filter((f) => f?.name && IDENT_RE.test(f.name) && f.required !== false);
  if (fields.length === 0) return null;

  const cols = fields.map((f) => f.name);
  const insertArgs = fields.map((f) => sampleValueForField(f, suffix));
  const pkIdx = cols.indexOf(ent.primaryKey);
  const pkVal = pkIdx >= 0 ? insertArgs[pkIdx] : sampleValueForField({ name: ent.primaryKey, type: 'identifier' }, suffix);
  const updateField = fields.find((f) => f.name !== ent.primaryKey && String(f.type || 'text').toLowerCase() === 'text')
    || fields.find((f) => f.name !== ent.primaryKey)
    || fields[0];
  const updatedVal = String(updateField.type || '').toLowerCase() === 'integer' || String(updateField.type || '').toLowerCase() === 'quantity'
    ? 42
    : `Updated ${updateField.name} ${suffix}`;

  return {
    entity: ent.table,
    insertSql: `INSERT INTO ${ent.table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    insertArgs,
    countSql: `SELECT COUNT(*) AS c FROM ${ent.table}`,
    updateSql: `UPDATE ${ent.table} SET ${updateField.name}=? WHERE ${ent.primaryKey}=?`,
    updateArgs: [updatedVal, pkVal],
    selectSql: `SELECT * FROM ${ent.table} WHERE ${ent.primaryKey}=?`,
    selectArgs: [pkVal],
    expectField: updateField.name,
    expectValue: updatedVal,
    deleteSql: `DELETE FROM ${ent.table} WHERE ${ent.primaryKey}=?`,
    deleteArgs: [pkVal]
  };
}

function orderEntitiesByDependency(entities) {
  const byTable = new Map(entities.map((e) => [e.table, e]));
  const visited = new Set();
  const visiting = new Set();
  const ordered = [];
  const visit = (ent) => {
    if (!ent || visited.has(ent.table)) return;
    if (visiting.has(ent.table)) return;
    visiting.add(ent.table);
    for (const dep of ent.dependsOn || []) {
      if (byTable.has(dep)) visit(byTable.get(dep));
    }
    visiting.delete(ent.table);
    visited.add(ent.table);
    ordered.push(ent);
  };
  for (const ent of entities) visit(ent);
  return ordered;
}

/**
 * P03: Deterministically compiles parameterized SQLite CRUD + rollback probes for
 * ALL validated database entities in dependency order. Zero arbitrary SQL strings accepted.
 * Preserves backward-compatible top-level fields for entities[0].
 */
export function buildDatabaseVerificationPlan(contract) {
  const entities = contract?.database?.entities;
  if (!Array.isArray(entities) || entities.length === 0) return null;
  const ordered = orderEntitiesByDependency(entities);
  const compiledEntities = [];
  for (let i = 0; i < ordered.length; i++) {
    const probe = compileEntityProbe(ordered[i], String(i + 1).padStart(3, '0'));
    if (probe) compiledEntities.push(probe);
  }
  if (compiledEntities.length === 0) return null;
  const primary = compiledEntities[0];
  return {
    ...primary,
    entities: compiledEntities
  };
}

const VALID_ASSERTION_OPS = new Set([
  'statusEquals',
  'contentTypeEquals',
  'equals',
  'exists',
  'type',
  'contains',
  'arrayLength',
  'numericEquals',
  'numericWithinTolerance',
  'collectionContains',
  'collectionExcludes',
  'recordExists',
  'recordAbsent',
  'fieldEquals',
  'recordUnchanged',
  'affectedRows'
]);

function sanitizeAssertions(assertions) {
  if (!Array.isArray(assertions) || assertions.length === 0) return { ok: true, assertions: [], invalidOps: [] };
  const valid = [];
  const invalidOps = [];
  for (const a of assertions) {
    if (!a || typeof a !== 'object' || !VALID_ASSERTION_OPS.has(a.op)) {
      invalidOps.push(a?.op ? String(a.op) : 'INVALID_ASSERTION');
      continue;
    }
    valid.push({
      op: a.op,
      ...(a.path ? { path: String(a.path) } : {}),
      ...(a.value !== undefined ? { value: a.value } : {}),
      ...(typeof a.min === 'number' ? { min: a.min } : {}),
      ...(typeof a.max === 'number' ? { max: a.max } : {}),
      ...(typeof a.tolerance === 'number' ? { tolerance: a.tolerance } : {})
    });
  }
  return { ok: invalidOps.length === 0, assertions: valid, invalidOps };
}

/**
 * P04/R04: Deterministically compiles declarative API verification checks (including
 * data-only response/value assertions) from approved routes.
 */
export function buildApiVerificationPlan(contract) {
  const routes = contract?.api?.routes;
  if (!Array.isArray(routes) || routes.length === 0) return [];
  const checks = [];
  for (const r of routes) {
    if (!r || !r.path || !r.method) continue;
    const method = String(r.method).toUpperCase();
    const expectStatus = r.expectStatus || (method === 'POST' ? 201 : 200);
    const san = sanitizeAssertions(r.assertions);
    if (!san.ok) {
      checks.push({
        method,
        path: r.path,
        ...(r.authRole ? { role: r.authRole } : {}),
        expectStatus,
        assertions: san.invalidOps.map((op) => ({ op }))
      });
      continue;
    }
    const assertions = san.assertions;
    if (r.sampleBody !== undefined || r.invalidBody !== undefined) {
      if (r.sampleBody !== undefined) {
        checks.push({
          method,
          path: r.path,
          ...(r.query ? { query: r.query } : {}),
          ...(r.authRole ? { role: r.authRole } : {}),
          body: r.sampleBody,
          expectStatus,
          ...(assertions.length > 0 ? { assertions } : {})
        });
      }
      if (r.duplicateExpectStatus && r.sampleBody !== undefined) {
        checks.push({
          method,
          path: r.path,
          ...(r.authRole ? { role: r.authRole } : {}),
          body: r.sampleBody,
          expectStatus: r.duplicateExpectStatus
        });
      }
      if (r.invalidBody !== undefined) {
        checks.push({
          method,
          path: r.path,
          ...(r.authRole ? { role: r.authRole } : {}),
          body: r.invalidBody,
          expectStatus: r.invalidExpectStatus || 400
        });
      }
    } else if (method === 'GET' || method === 'DELETE') {
      checks.push({
        method,
        path: r.path,
        ...(r.query ? { query: r.query } : {}),
        ...(r.authRole ? { role: r.authRole } : {}),
        expectStatus: r.expectStatus || 200,
        ...(assertions.length > 0 ? { assertions } : {})
      });
    }
  }
  return checks;
}

/**
 * P04: Deterministically compiles authentication verification checks using synthetic test identities.
 */
export function buildAuthenticationVerificationPlan(contract) {
  const auth = contract?.authentication;
  if (!auth || !auth.loginRoute || !auth.logoutRoute) return null;
  const creds = auth.testCredentials || {};
  const logins = {};
  for (const [role, c] of Object.entries(creds)) {
    if (c && c.username && c.password) logins[role] = { username: c.username, password: c.password };
  }
  const roleKeys = Object.keys(logins);
  const firstCreds = roleKeys.length ? logins[roleKeys[0]] : null;
  return {
    loginPath: auth.loginRoute,
    logoutPath: auth.logoutRoute,
    protectedPath: auth.protectedRoute || (contract.api?.routes || []).find((r) => r.protected)?.path || null,
    invalidLogin: firstCreds ? { username: firstCreds.username, password: 'Invalid-Verify-Password-!' } : null,
    logins,
    logoutCreds: firstCreds
  };
}

/**
 * P05: Deterministically compiles the RBAC permission matrix from approved permissions.
 */
export function buildAuthorizationVerificationPlan(contract) {
  const perms = contract?.authorization?.permissions;
  if (!Array.isArray(perms) || perms.length === 0) return [];
  return perms
    .filter((p) => p && p.path && p.method && Number.isInteger(p.expectStatus))
    .map((p) => ({
      role: p.role || 'guest',
      method: String(p.method).toUpperCase(),
      path: p.path,
      ...(p.sampleBody !== undefined ? { body: p.sampleBody } : {}),
      expectStatus: p.expectStatus
    }));
}

export { sanitizeAssertions };

/**
 * Ties all 4 automatic compilers together into the exact contract object
 * consumed by buildBackendVerificationSpec() — ZERO manual test specs required!
 */
export function compileVerificationContractFromPlan(applicationContract, architecture = {}) {
  const valid = validateApplicationContract(applicationContract, architecture);
  if (!valid.ok) return valid;
  return {
    ok: true,
    contractFingerprint: valid.fingerprint,
    contract: {
      dbProbe: architecture.databaseRequired ? buildDatabaseVerificationPlan(applicationContract) : null,
      apiChecks: architecture.backendRequired ? buildApiVerificationPlan(applicationContract) : [],
      authChecks: architecture.authenticationRequired ? buildAuthenticationVerificationPlan(applicationContract) : null,
      rbacChecks: architecture.authorizationRequired ? buildAuthorizationVerificationPlan(applicationContract) : []
    }
  };
}
