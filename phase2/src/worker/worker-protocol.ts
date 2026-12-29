import * as z from 'zod';

export const WORKER_PROTOCOL_VERSION = '1.0' as const;
export const WORKER_ACCOUNT_NAME = 'DevBridgeWorker';
export const MAX_WORKER_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_WORKER_RESPONSE_BYTES = 4 * 1024 * 1024;
export const WORKER_ALLOWED_OPS = [
  'ping',
  'auth_status',
  'security_check',
  'generate_proposal',
  'cancel'
] as const;

export const workerRequestSchema = z.strictObject({
  version: z.literal(WORKER_PROTOCOL_VERSION),
  requestId: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  taskId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
  projectId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional(),
  timestamp: z.number().int().positive(),
  op: z.enum(WORKER_ALLOWED_OPS),
  payload: z.record(z.string(), z.unknown()).optional()
});

export type WorkerRequest = z.infer<typeof workerRequestSchema>;

export const workerResponseSchema = z.strictObject({
  ok: z.boolean(),
  requestId: z.string().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
  mechanism: z.string().optional(),
  workerAccountName: z.string().optional(),
  runningAs: z.string().optional(),
  runningAsSid: z.string().optional(),
  runningAsWorker: z.boolean().optional(),
  isAdministrator: z.boolean().optional(),
  jobObjectSupported: z.boolean().optional(),
  namedPipeNoTcp: z.boolean().optional(),
  credentialSelfIsolationVerified: z.boolean().optional(),
  clientSidVerified: z.string().optional(),
  note: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional()
});

export type WorkerResponse = z.infer<typeof workerResponseSchema>;

export function validateWorkerPipePath(pipePath: string): { ok: boolean; reason?: string } {
  if (typeof pipePath !== 'string' || !pipePath.trim()) {
    return { ok: false, reason: 'Named pipe path is empty.' };
  }
  if (/^https?:\/\//i.test(pipePath) || /\b(?:127\.0\.0\.1|localhost):\d+/i.test(pipePath)) {
    return { ok: false, reason: 'HTTP/TCP localhost endpoints are forbidden; use a Windows named pipe.' };
  }
  if (process.platform === 'win32' && !/^\\\\\.\\pipe\\[A-Za-z0-9._-]+$/.test(pipePath)) {
    return { ok: false, reason: 'Invalid Windows named pipe path.' };
  }
  return { ok: true };
}

export function validateWorkerRequestEnvelope(raw: unknown): {
  ok: boolean;
  code?: string;
  reason?: string;
  request?: WorkerRequest;
} {
  let serialized = '';
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ok: false, code: 'MALFORMED_JSON', reason: 'Request could not be serialized.' };
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_WORKER_REQUEST_BYTES) {
    return { ok: false, code: 'REQUEST_TOO_LARGE', reason: `Request exceeds ${MAX_WORKER_REQUEST_BYTES} bytes.` };
  }
  const parsed = workerRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_REQUEST_SCHEMA',
      reason: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')
    };
  }
  // Explicitly reject any attempt to sneak shell command keys into payload.
  const payload = parsed.data.payload;
  if (payload && ('command' in payload || 'shell' in payload || 'cmd' in payload || 'powershell' in payload)) {
    return {
      ok: false,
      code: 'ARBITRARY_SHELL_REJECTED',
      reason: 'Arbitrary shell command fields are forbidden on the worker broker interface.'
    };
  }
  return { ok: true, request: parsed.data };
}

export class ReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  public constructor(options: { maxEntries?: number; ttlMs?: number } = {}) {
    this.maxEntries = options.maxEntries ?? 4096;
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
  }

  public checkAndRecord(requestId: string, nowMs = Date.now()): { ok: boolean; code?: string } {
    for (const [id, exp] of this.seen) {
      if (exp <= nowMs) this.seen.delete(id);
    }
    if (this.seen.has(requestId)) {
      return { ok: false, code: 'REPLAY_DETECTED' };
    }
    if (this.seen.size >= this.maxEntries) {
      const first = this.seen.keys().next().value;
      if (first) this.seen.delete(first);
    }
    this.seen.set(requestId, nowMs + this.ttlMs);
    return { ok: true };
  }
}

