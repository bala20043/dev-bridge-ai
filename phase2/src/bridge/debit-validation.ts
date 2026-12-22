/**
 * Exact signed credit/debit ledger validation.
 * Never treats positive credits, refunds, or Math.abs() matches as proof of a debit.
 */

const CANONICAL_INT_STR_RE = /^-?(?:0|[1-9][0-9]*)$/;
const REFUND_OR_ADJUSTMENT_HINT_RE = /\b(?:refund|reversal|reverse|credit|grant|bonus|topup|top_up|admin|adjust|adjustment|compensation|promo)\b/i;

export type DebitStage = 'planning' | 'development' | 'review';

export interface ExpectedLedgerDebit {
  userId: string;
  projectId: string;
  taskId: string | null;
  idempotencyKey: string;
  expectedSource: 'codex_exec' | 'antigravity_run';
  /** Exact negative signed integer (e.g., -300 for review, -1500 for development, -500 for planning). */
  expectedSignedDelta: number;
  stage?: DebitStage;
}

export interface LedgerValidationResult {
  ok: boolean;
  code?: string;
  reason?: string;
  ledgerId?: string;
  deltaTokens?: number;
}

/**
 * Strictly parses a canonical signed integer from either a JS safe integer number
 * or a PostgreSQL bigint decimal string representation (e.g. "-300").
 * Rejects booleans, objects, arrays, null, undefined, NaN, Infinity, floats,
 * leading "+", leading zeros, whitespace padding, hex/scientific notation, etc.
 */
export function parseStrictCanonicalSignedInt(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    if (!CANONICAL_INT_STR_RE.test(value)) return null;
    if (value === '-0') return null;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed)) return null;
    // Ensure round-trip canonical identity (guards against precision loss near 2^53)
    if (String(parsed) !== value) return null;
    return parsed;
  }
  return null;
}

/**
 * Validates that returned token_ledger rows prove ONE exact signed debit matching
 * every binding field independently (never trusting REST query filters alone).
 */
export function validateLedgerDebitEntry(
  rows: unknown,
  expected: ExpectedLedgerDebit
): LedgerValidationResult {
  if (!Array.isArray(rows)) {
    return { ok: false, code: 'LEDGER_MALFORMED_RESULT', reason: 'Ledger query result must be an array.' };
  }
  if (rows.length === 0) {
    return { ok: false, code: 'LEDGER_ENTRY_MISSING', reason: 'No matching ledger debit entry found.' };
  }
  if (rows.length > 1) {
    return {
      ok: false,
      code: 'LEDGER_DUPLICATE_ENTRIES',
      reason: `Expected exactly 1 ledger entry, found ${rows.length}.`
    };
  }

  const rawRow = rows[0];
  if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
    return { ok: false, code: 'LEDGER_MALFORMED_ROW', reason: 'Ledger entry must be an object.' };
  }
  const row = rawRow as Record<string, unknown>;

  if (!Number.isSafeInteger(expected.expectedSignedDelta) || expected.expectedSignedDelta >= 0) {
    return {
      ok: false,
      code: 'LEDGER_INVALID_EXPECTED_DEBIT',
      reason: `Expected debit must be a strictly negative safe integer, got ${String(expected.expectedSignedDelta)}.`
    };
  }

  const ledgerId = typeof row.id === 'string' ? row.id.trim() : '';
  if (!ledgerId) {
    return { ok: false, code: 'LEDGER_ID_MISSING', reason: 'Ledger row is missing a non-empty string id.' };
  }

  const rowUserId = typeof row.user_id === 'string' ? row.user_id.trim() : '';
  if (!rowUserId || rowUserId !== expected.userId) {
    return { ok: false, code: 'LEDGER_OWNER_MISMATCH', reason: 'Ledger user_id does not match authenticated owner.' };
  }

  const rowProjectId = typeof row.project_id === 'string' ? row.project_id.trim() : '';
  if (!rowProjectId || rowProjectId !== expected.projectId) {
    return { ok: false, code: 'LEDGER_PROJECT_MISMATCH', reason: 'Ledger project_id does not match expected project.' };
  }

  if (expected.taskId === null) {
    if (row.task_id !== null && row.task_id !== undefined) {
      return { ok: false, code: 'LEDGER_TASK_MISMATCH', reason: 'Planning debit must not be bound to a task_id.' };
    }
  } else {
    const rowTaskId = typeof row.task_id === 'string' ? row.task_id.trim() : '';
    if (!rowTaskId || rowTaskId !== expected.taskId) {
      return { ok: false, code: 'LEDGER_TASK_MISMATCH', reason: 'Ledger task_id does not match expected task.' };
    }
  }

  const expectedKey = expected.idempotencyKey.trim().toLowerCase();
  const rowKey = typeof row.idempotency_key === 'string' ? row.idempotency_key.trim().toLowerCase() : '';
  if (!rowKey || rowKey !== expectedKey) {
    return { ok: false, code: 'LEDGER_KEY_MISMATCH', reason: 'Ledger idempotency_key does not match canonical debit key.' };
  }

  const rowSource = typeof row.source === 'string' ? row.source.trim() : '';
  if (!rowSource || rowSource !== expected.expectedSource) {
    return {
      ok: false,
      code: 'LEDGER_SOURCE_MISMATCH',
      reason: `Ledger source "${rowSource || '(missing)'}" does not match expected "${expected.expectedSource}".`
    };
  }

  // Reject any row whose explicit purpose/entry_type/reason indicates refund/credit/adjustment
  for (const purposeField of ['entry_type', 'purpose', 'reason', 'transaction_type']) {
    const v = row[purposeField];
    if (typeof v === 'string' && v.trim() && REFUND_OR_ADJUSTMENT_HINT_RE.test(v)) {
      return {
        ok: false,
        code: 'LEDGER_PURPOSE_MISMATCH',
        reason: `Ledger ${purposeField} ("${v}") indicates a credit, refund, or adjustment rather than a stage debit.`
      };
    }
  }

  const signedDelta = parseStrictCanonicalSignedInt(row.delta_tokens);
  if (signedDelta === null) {
    return {
      ok: false,
      code: 'LEDGER_INVALID_AMOUNT',
      reason: 'Ledger delta_tokens is missing or not a canonical signed integer.'
    };
  }
  if (signedDelta >= 0) {
    return {
      ok: false,
      code: 'LEDGER_NON_DEBIT_AMOUNT',
      reason: `Ledger delta_tokens (${signedDelta}) is not a negative debit.`
    };
  }
  if (signedDelta !== expected.expectedSignedDelta) {
    return {
      ok: false,
      code: 'LEDGER_AMOUNT_MISMATCH',
      reason: `Ledger delta_tokens (${signedDelta}) does not equal exact expected debit (${expected.expectedSignedDelta}).`
    };
  }

  return {
    ok: true,
    ledgerId,
    deltaTokens: signedDelta
  };
}

export type StageDebitStatus =
  | 'VALID_EXISTING_DEBIT'
  | 'MISSING_DEBIT'
  | 'INVALID_EXISTING_DEBIT'
  | 'AMBIGUOUS_DEBIT'
  | 'UNRESOLVED_TRANSACTION';

export interface StageDebitClassification {
  status: StageDebitStatus;
  code?: string;
  reason?: string;
  ledgerId?: string;
  deltaTokens?: number;
}

/**
 * Classifies persisted ledger rows for a specific canonical stage idempotency key
 * into one of the five authoritative states.
 * Never classifies an invalid or ambiguous entry as MISSING_DEBIT (prevents double charging).
 */
export function classifyStageLedgerEntry(
  allLedgerRows: ReadonlyArray<unknown>,
  expected: ExpectedLedgerDebit,
  options?: { isUnresolvedTransaction?: boolean }
): StageDebitClassification {
  if (options?.isUnresolvedTransaction) {
    return {
      status: 'UNRESOLVED_TRANSACTION',
      code: 'UNRESOLVED_TRANSACTION',
      reason: `Unresolved pending transaction exists for ${expected.idempotencyKey}; cannot independently reconcile debit.`
    };
  }

  const targetKey = expected.idempotencyKey.trim().toLowerCase();
  const matchingRows = allLedgerRows.filter((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const k = (raw as Record<string, unknown>).idempotency_key;
    return typeof k === 'string' && k.trim().toLowerCase() === targetKey;
  });

  if (matchingRows.length === 0) {
    return {
      status: 'MISSING_DEBIT',
      code: 'LEDGER_ENTRY_MISSING',
      reason: `No ledger row found for ${expected.idempotencyKey}.`
    };
  }

  if (matchingRows.length > 1) {
    return {
      status: 'AMBIGUOUS_DEBIT',
      code: 'LEDGER_DUPLICATE_ENTRIES',
      reason: `Multiple (${matchingRows.length}) ledger rows found for ${expected.idempotencyKey}.`
    };
  }

  const validation = validateLedgerDebitEntry(matchingRows, expected);
  if (!validation.ok) {
    return {
      status: 'INVALID_EXISTING_DEBIT',
      code: validation.code ?? 'LEDGER_INVALID_EXISTING_DEBIT',
      reason: validation.reason ?? `Existing ledger entry for ${expected.idempotencyKey} is invalid.`
    };
  }

  return {
    status: 'VALID_EXISTING_DEBIT',
    ledgerId: validation.ledgerId,
    deltaTokens: validation.deltaTokens
  };
}

