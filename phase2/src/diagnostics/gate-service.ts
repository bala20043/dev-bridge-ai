import { randomBytes, randomUUID } from 'node:crypto';
import * as z from 'zod';
import { DevBridgeRole, SERVICE_NAME, SERVICE_VERSION } from '../common/config.js';
import { readJsonSafe, writeJsonAtomic } from '../storage/atomic-write.js';
import {
  resolveSafeStorePath,
  resolveSharedStoreLocation,
  sanitizeDiagnosticMessage
} from '../storage/shared-store-path.js';

export const gateChallengeSchema = z
  .object({
    schema_version: z.literal(1),
    challenge_id: z.string().uuid(),
    challenge_nonce: z.string().regex(/^[0-9a-f]{32}$/),
    writer_role: z.literal('chatgpt'),
    writer_platform: z.string().min(1).max(32),
    written_at: z.string(),
    label: z.string().max(64).optional(),
    response: z
      .object({
        response_id: z.string().uuid(),
        response_nonce: z.string().regex(/^[0-9a-f]{32}$/),
        ack_challenge_id: z.string().uuid(),
        ack_challenge_nonce: z.string().regex(/^[0-9a-f]{32}$/),
        responder_role: z.literal('antigravity'),
        responder_platform: z.string().min(1).max(32),
        responded_at: z.string()
      })
      .strict()
      .optional()
  })
  .strict();

export type GateChallengeRecord = z.infer<typeof gateChallengeSchema>;

export const gateWriteChallengeInputSchema = z
  .object({
    label: z
      .string()
      .trim()
      .max(64, 'Label must be 64 characters or fewer.')
      .optional()
      .describe('Optional non-sensitive diagnostic label')
  })
  .strict();

export const gateReadChallengeInputSchema = z.object({}).strict();

export const gateWriteResponseInputSchema = z
  .object({
    expected_challenge_id: z
      .string()
      .trim()
      .uuid()
      .optional()
      .describe('Optional challenge UUID verification guard')
  })
  .strict();

export const gateReadResponseInputSchema = z.object({}).strict();

function getGateContext(env: Record<string, string | undefined> = process.env) {
  const { storeRoot, storeScope } = resolveSharedStoreLocation(env);
  const gateFile = resolveSafeStorePath(storeRoot, 'gate', 'gate-challenge.json');
  return {
    gateFile,
    storeScope,
    executionPlatform: process.platform,
    isWindows: process.platform === 'win32'
  };
}

function formatWriteFailure(
  stage: string,
  role: DevBridgeRole,
  storeScope: string,
  err: unknown
) {
  const nodeErr = err as NodeJS.ErrnoException;
  return {
    ok: false as const,
    stage,
    role,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    store_scope: storeScope,
    execution_platform: process.platform,
    is_windows: process.platform === 'win32',
    error_code: nodeErr.code || 'WRITE_FAILED',
    error_message: sanitizeDiagnosticMessage(
      err instanceof Error ? err.message : String(err)
    )
  };
}

export function gateWriteChallenge(
  callerRole: DevBridgeRole,
  input: z.infer<typeof gateWriteChallengeInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new Error('Unauthorized role: only chatgpt may invoke gate_write_challenge.');
  }

  const ctx = getGateContext(env);
  const record: GateChallengeRecord = {
    schema_version: 1,
    challenge_id: randomUUID(),
    challenge_nonce: randomBytes(16).toString('hex'),
    writer_role: 'chatgpt',
    writer_platform: ctx.executionPlatform,
    written_at: new Date().toISOString(),
    ...(input.label ? { label: input.label } : {})
  };

  try {
    writeJsonAtomic(ctx.gateFile, record);
    const verified = readJsonSafe(ctx.gateFile, gateChallengeSchema);
    if (verified.status !== 'found' || verified.data.challenge_id !== record.challenge_id) {
      return {
        ok: false as const,
        stage: 'write_challenge_verify',
        role: callerRole,
        store_scope: ctx.storeScope,
        execution_platform: ctx.executionPlatform,
        is_windows: ctx.isWindows,
        error_code: 'READBACK_MISMATCH'
      };
    }

    return {
      ok: true as const,
      stage: 'challenge_written',
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      role: callerRole,
      store_scope: ctx.storeScope,
      gate_file: 'gate-challenge.json',
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      challenge_id: record.challenge_id,
      challenge_nonce: record.challenge_nonce,
      written_at: record.written_at,
      ...(record.label ? { label: record.label } : {})
    };
  } catch (err) {
    return formatWriteFailure('write_challenge', callerRole, ctx.storeScope, err);
  }
}

export function gateReadChallenge(
  callerRole: DevBridgeRole,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'antigravity') {
    throw new Error('Unauthorized role: only antigravity may invoke gate_read_challenge.');
  }

  const ctx = getGateContext(env);
  const readRes = readJsonSafe(ctx.gateFile, gateChallengeSchema);

  if (readRes.status === 'missing') {
    return {
      ok: false as const,
      stage: 'read_challenge',
      role: callerRole,
      store_scope: ctx.storeScope,
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      error_code: 'NO_ACTIVE_CHALLENGE'
    };
  }

  if (readRes.status !== 'found') {
    return {
      ok: false as const,
      stage: 'read_challenge',
      role: callerRole,
      store_scope: ctx.storeScope,
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      error_code: readRes.status === 'access_error' ? readRes.code : 'CORRUPTED_STATE',
      error_message: sanitizeDiagnosticMessage(
        readRes.status === 'access_error' ? readRes.message : readRes.reason
      )
    };
  }

  return {
    ok: true as const,
    stage: 'challenge_retrieved',
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    role: callerRole,
    store_scope: ctx.storeScope,
    gate_file: 'gate-challenge.json',
    execution_platform: ctx.executionPlatform,
    is_windows: ctx.isWindows,
    same_platform_as_writer: readRes.data.writer_platform === ctx.executionPlatform,
    challenge_id: readRes.data.challenge_id,
    challenge_nonce: readRes.data.challenge_nonce,
    writer_role: readRes.data.writer_role,
    writer_platform: readRes.data.writer_platform,
    written_at: readRes.data.written_at,
    ...(readRes.data.label ? { label: readRes.data.label } : {})
  };
}

export function gateWriteResponse(
  callerRole: DevBridgeRole,
  input: z.infer<typeof gateWriteResponseInputSchema> = {},
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'antigravity') {
    throw new Error('Unauthorized role: only antigravity may invoke gate_write_response.');
  }

  const ctx = getGateContext(env);
  const readRes = readJsonSafe(ctx.gateFile, gateChallengeSchema);
  if (readRes.status !== 'found') {
    return {
      ok: false as const,
      stage: 'write_response_precheck',
      role: callerRole,
      store_scope: ctx.storeScope,
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      error_code:
        readRes.status === 'missing'
          ? 'NO_ACTIVE_CHALLENGE'
          : readRes.status === 'access_error'
            ? readRes.code
            : 'CORRUPTED_STATE'
    };
  }

  if (
    input.expected_challenge_id &&
    input.expected_challenge_id !== readRes.data.challenge_id
  ) {
    return {
      ok: false as const,
      stage: 'write_response_precheck',
      role: callerRole,
      store_scope: ctx.storeScope,
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      error_code: 'CHALLENGE_ID_MISMATCH'
    };
  }

  const responseRecord = {
    response_id: randomUUID(),
    response_nonce: randomBytes(16).toString('hex'),
    ack_challenge_id: readRes.data.challenge_id,
    ack_challenge_nonce: readRes.data.challenge_nonce,
    responder_role: 'antigravity' as const,
    responder_platform: ctx.executionPlatform,
    responded_at: new Date().toISOString()
  };

  const updated: GateChallengeRecord = {
    ...readRes.data,
    response: responseRecord
  };

  try {
    writeJsonAtomic(ctx.gateFile, updated);
    return {
      ok: true as const,
      stage: 'response_written',
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      role: callerRole,
      store_scope: ctx.storeScope,
      gate_file: 'gate-challenge.json',
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      ...responseRecord
    };
  } catch (err) {
    return formatWriteFailure('write_response', callerRole, ctx.storeScope, err);
  }
}

export function gateReadResponse(
  callerRole: DevBridgeRole,
  env: Record<string, string | undefined> = process.env
) {
  if (callerRole !== 'chatgpt') {
    throw new Error('Unauthorized role: only chatgpt may invoke gate_read_response.');
  }

  const ctx = getGateContext(env);
  const readRes = readJsonSafe(ctx.gateFile, gateChallengeSchema);

  if (readRes.status === 'missing') {
    return {
      ok: false as const,
      stage: 'read_response',
      role: callerRole,
      store_scope: ctx.storeScope,
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      error_code: 'NO_ACTIVE_CHALLENGE'
    };
  }

  if (readRes.status !== 'found') {
    return {
      ok: false as const,
      stage: 'read_response',
      role: callerRole,
      store_scope: ctx.storeScope,
      execution_platform: ctx.executionPlatform,
      is_windows: ctx.isWindows,
      error_code: readRes.status === 'access_error' ? readRes.code : 'CORRUPTED_STATE',
      error_message: sanitizeDiagnosticMessage(
        readRes.status === 'access_error' ? readRes.message : readRes.reason
      )
    };
  }

  const resp = readRes.data.response;
  const gateVerified = Boolean(
    resp &&
      resp.ack_challenge_id === readRes.data.challenge_id &&
      resp.ack_challenge_nonce === readRes.data.challenge_nonce &&
      resp.responder_role === 'antigravity'
  );

  return {
    ok: true as const,
    stage: resp ? 'response_retrieved' : 'waiting_for_antigravity_response',
    gate_verified: gateVerified,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    role: callerRole,
    store_scope: ctx.storeScope,
    gate_file: 'gate-challenge.json',
    execution_platform: ctx.executionPlatform,
    is_windows: ctx.isWindows,
    same_platform_roundtrip:
      Boolean(resp) &&
      readRes.data.writer_platform === ctx.executionPlatform &&
      resp!.responder_platform === ctx.executionPlatform,
    challenge_id: readRes.data.challenge_id,
    challenge_nonce: readRes.data.challenge_nonce,
    written_at: readRes.data.written_at,
    response: resp ?? null
  };
}
