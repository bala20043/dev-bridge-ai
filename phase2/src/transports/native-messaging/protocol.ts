import { z } from 'zod';
import { NATIVE_PROTOCOL_VERSION } from '../../runtime/runtime-health.js';

/**
 * Microsoft Edge Native Messaging enforces a 1 MB limit on messages
 * sent from the native host to the browser extension.
 */
export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;
/** Safe chunk payload size leaving headroom for JSON envelope framing. */
export const CHUNK_PAYLOAD_BYTES = 512 * 1024;
/** Maximum total reassembled size across chunks to prevent memory exhaustion. */
export const MAX_REASSEMBLED_BYTES = 16 * 1024 * 1024;
/** Maximum queued outbound/inbound frames before applying backpressure. */
export const MAX_QUEUE_DEPTH = 128;

export const nativeRequestSchema = z.object({
  protocolVersion: z.string().default(NATIVE_PROTOCOL_VERSION),
  type: z.enum(['hello', 'request', 'cancel', 'subscribe', 'unsubscribe', 'chunk']),
  id: z.string().min(1).max(128),
  action: z.string().min(1).max(128).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  auth: z
    .object({
      accessToken: z.string().max(8192).optional(),
      authorization: z.string().max(8200).optional(),
      origin: z.string().max(256).optional(),
      pairingToken: z.string().max(256).optional(),
      nonce: z.string().max(256).optional(),
      timestamp: z.number().finite().optional()
    })
    .optional(),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
  targetId: z.string().min(1).max(128).optional(),
  transferId: z.string().min(1).max(128).optional(),
  chunkIndex: z.number().int().min(0).max(2048).optional(),
  chunkTotal: z.number().int().min(1).max(2048).optional(),
  chunkData: z.string().optional(),
  sha256: z.string().length(64).optional()
});

export type NativeRequest = z.infer<typeof nativeRequestSchema>;

export interface NativeResponse {
  protocolVersion: string;
  type: 'hello_ack' | 'response' | 'event' | 'chunk' | 'error';
  id: string;
  ok?: boolean;
  status?: number;
  body?: Record<string, unknown>;
  code?: string;
  message?: string;
  event?: Record<string, unknown>;
  transferId?: string;
  chunkIndex?: number;
  chunkTotal?: number;
  chunkData?: string;
  sha256?: string;
}

export function encodeNativeFrame(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  if (json.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw new Error(
      `Native Messaging frame exceeds ${MAX_NATIVE_MESSAGE_BYTES} bytes (${json.length} bytes).`
    );
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

export function makeErrorResponse(
  id: string,
  code: string,
  message: string,
  status: number = 400
): NativeResponse {
  return {
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    type: 'error',
    id,
    ok: false,
    status,
    code,
    message,
    body: { ok: false, code, message }
  };
}

