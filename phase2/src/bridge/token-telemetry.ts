export type TokenTelemetryProvider = 'antigravity' | 'codex' | 'generic';

export type TokenTelemetryStatus = 'ok' | 'missing' | 'inconsistent';

export interface RawProviderUsage {
  input_tokens?: unknown;
  prompt_tokens?: unknown;
  prompt_token_count?: unknown;
  total_input_tokens?: unknown;
  total_tokens?: unknown;
  cached_input_tokens?: unknown;
  cached_tokens?: unknown;
  cache_read_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cached_content_token_count?: unknown;
  cache_creation_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_write_tokens?: unknown;
  cache_write_input_tokens?: unknown;
  output_tokens?: unknown;
  completion_tokens?: unknown;
  candidates_token_count?: unknown;
  reasoning_output_tokens?: unknown;
}

export interface NormalizedTokenTelemetry {
  provider: TokenTelemetryProvider;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  status: TokenTelemetryStatus;
  reason?: string;
  totalContextTokens: number;
}

function parseStrictNonNegativeInt(val: unknown): {
  present: boolean;
  valid: boolean;
  value: number | null;
} {
  if (val === undefined || val === null) {
    return { present: false, valid: true, value: null };
  }
  if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val < 0) {
    return { present: true, valid: false, value: null };
  }
  return { present: true, valid: true, value: val };
}

function pickFirstInt(
  usage: Record<string, unknown>,
  keys: readonly string[]
): { present: boolean; valid: boolean; value: number | null; matchedKey?: string } {
  for (const k of keys) {
    if (k in usage && usage[k] !== undefined && usage[k] !== null) {
      const parsed = parseStrictNonNegativeInt(usage[k]);
      return { ...parsed, matchedKey: k };
    }
  }
  return { present: false, valid: true, value: null };
}

function makeMissing(provider: TokenTelemetryProvider, reason: string): NormalizedTokenTelemetry {
  return {
    provider,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    status: 'missing',
    reason,
    totalContextTokens: 0
  };
}

function makeInconsistent(
  provider: TokenTelemetryProvider,
  reason: string
): NormalizedTokenTelemetry {
  return {
    provider,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    status: 'inconsistent',
    reason,
    totalContextTokens: 0
  };
}

/**
 * Normalizes provider-reported token telemetry into DevBridge canonical semantics
 * expected by `public.debit_project_credits_safe`:
 * - `inputTokens` >= 0 (total input tokens, inclusive of cached input tokens)
 * - `cachedTokens` >= 0 and `cachedTokens <= inputTokens`
 * - `outputTokens` >= 0
 *
 * Provider semantics:
 * - Antigravity (`agy --output-format json`): emits Anthropic-style split counters
 *   (`input_tokens` = uncached input, `cache_read_tokens` = cached reads, plus optional
 *   `cache_creation_tokens`), or optional `total_input_tokens` / `total_tokens`.
 * - Codex (`codex exec --json`): emits `turn.completed.usage` where `input_tokens`
 *   already includes `cached_input_tokens`.
 *
 * Missing or inconsistent telemetry is flagged explicitly (`'missing'` / `'inconsistent'`)
 * and reported as zero rather than fabricating token counts.
 */
export function normalizeProviderTokenTelemetry(
  rawUsage: RawProviderUsage | Record<string, unknown> | null | undefined,
  provider: TokenTelemetryProvider
): NormalizedTokenTelemetry {
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return makeMissing(provider, 'usage_absent');
  }

  const u = rawUsage as Record<string, unknown>;
  const inPick = pickFirstInt(u, ['input_tokens', 'prompt_tokens', 'prompt_token_count']);
  const cachedPick = pickFirstInt(u, [
    'cache_read_tokens',
    'cache_read_input_tokens',
    'cached_input_tokens',
    'cached_tokens',
    'cached_content_token_count'
  ]);
  const cacheCreatePick = pickFirstInt(u, [
    'cache_creation_tokens',
    'cache_creation_input_tokens',
    'cache_write_tokens',
    'cache_write_input_tokens'
  ]);
  const outPick = pickFirstInt(u, ['output_tokens', 'candidates_token_count', 'completion_tokens']);
  const totalInPick = pickFirstInt(u, ['total_input_tokens']);
  const totalAllPick = pickFirstInt(u, ['total_tokens']);

  if (
    !inPick.valid ||
    !cachedPick.valid ||
    !cacheCreatePick.valid ||
    !outPick.valid ||
    !totalInPick.valid ||
    !totalAllPick.valid
  ) {
    return makeInconsistent(provider, 'invalid_or_negative_token_field');
  }

  if (
    !inPick.present &&
    !cachedPick.present &&
    !cacheCreatePick.present &&
    !outPick.present &&
    !totalInPick.present &&
    !totalAllPick.present
  ) {
    return makeMissing(provider, 'usage_fields_absent');
  }

  const outTokens = outPick.value ?? 0;
  const cachedTokens = cachedPick.value ?? 0;
  const cacheCreateTokens = cacheCreatePick.value ?? 0;
  const rawIn = inPick.value ?? 0;

  let totalInputTokens: number;

  if (totalInPick.present && totalInPick.value !== null) {
    totalInputTokens = totalInPick.value;
    if (cachedTokens > totalInputTokens) {
      return makeInconsistent(provider, 'cached_exceeds_total_input_tokens');
    }
  } else if (totalAllPick.present && totalAllPick.value !== null) {
    if (totalAllPick.value < outTokens) {
      return makeInconsistent(provider, 'total_tokens_less_than_output');
    }
    totalInputTokens = totalAllPick.value - outTokens;
    if (cachedTokens > totalInputTokens) {
      return makeInconsistent(provider, 'cached_exceeds_derived_total_input');
    }
  } else if (provider === 'codex') {
    const usesSplitCacheRead =
      cachedPick.matchedKey === 'cache_read_tokens' ||
      cachedPick.matchedKey === 'cache_read_input_tokens';
    if (usesSplitCacheRead) {
      totalInputTokens = rawIn + cacheCreateTokens + cachedTokens;
    } else {
      // Codex native `input_tokens` already includes `cached_input_tokens`.
      totalInputTokens = rawIn;
      if (cachedTokens > totalInputTokens) {
        return makeInconsistent(provider, 'codex_cached_exceeds_input');
      }
    }
  } else {
    // Antigravity (`agy`) & generic Anthropic/Claude-style cache fields:
    // `cache_read_tokens` and `cache_creation_tokens` are additive to uncached `input_tokens`.
    const usesSplitCacheFields =
      cachedPick.matchedKey === 'cache_read_tokens' ||
      cachedPick.matchedKey === 'cache_read_input_tokens' ||
      cacheCreatePick.present;
    if (usesSplitCacheFields) {
      totalInputTokens = rawIn + cacheCreateTokens + cachedTokens;
    } else {
      totalInputTokens = rawIn;
      if (cachedTokens > totalInputTokens) {
        return makeInconsistent(provider, 'cached_exceeds_input_tokens');
      }
    }
  }

  return {
    provider,
    inputTokens: totalInputTokens,
    cachedTokens,
    outputTokens: outTokens,
    status: 'ok',
    totalContextTokens: totalInputTokens + outTokens
  };
}

/**
 * Final guard before calling `debit_project_credits_safe` RPC so SQL invariants
 * (`v_in >= 0`, `v_cached >= 0`, `v_out >= 0`, `v_cached <= v_in`) are never violated
 * even by custom adapters or recovered historical reports.
 */
export function normalizeTelemetryForDebitRpc(input: {
  inputTokens?: unknown;
  cachedTokens?: unknown;
  outputTokens?: unknown;
}): {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  status: TokenTelemetryStatus;
  reason?: string;
} {
  const inParsed = parseStrictNonNegativeInt(input.inputTokens ?? 0);
  const cachedParsed = parseStrictNonNegativeInt(input.cachedTokens ?? 0);
  const outParsed = parseStrictNonNegativeInt(input.outputTokens ?? 0);

  if (!inParsed.valid || !cachedParsed.valid || !outParsed.valid) {
    return {
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      status: 'inconsistent',
      reason: 'negative_or_non_integer_debit_telemetry'
    };
  }

  const inputTokens = inParsed.value ?? 0;
  const cachedTokens = cachedParsed.value ?? 0;
  const outputTokens = outParsed.value ?? 0;

  if (cachedTokens > inputTokens) {
    return {
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      status: 'inconsistent',
      reason: `cached_tokens (${cachedTokens}) > input_tokens (${inputTokens})`
    };
  }

  if (
    input.inputTokens === undefined &&
    input.cachedTokens === undefined &&
    input.outputTokens === undefined
  ) {
    return {
      inputTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      status: 'missing',
      reason: 'telemetry_not_provided'
    };
  }

  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    status: 'ok'
  };
}

