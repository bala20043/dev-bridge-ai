import * as z from 'zod';
import { DevBridgeRole, SERVICE_NAME, SERVICE_VERSION } from '../common/config.js';

export const pingInputSchema = z
  .object({
    note: z
      .string()
      .trim()
      .max(200, 'Note must be 200 characters or fewer.')
      .optional()
      .describe('Optional short diagnostic note for connectivity verification')
  })
  .strict();

export const pingOutputSchema = z.object({
  ok: z.literal(true),
  service: z.string(),
  version: z.string(),
  role: z.enum(['chatgpt', 'antigravity']),
  timestamp: z.string(),
  session_id: z.string(),
  echo_note: z.string().optional()
});

export type PingInput = z.infer<typeof pingInputSchema>;
export type PingPayload = z.infer<typeof pingOutputSchema>;

export function buildPingPayload(
  role: DevBridgeRole,
  sessionId: string,
  input: PingInput = {}
): PingPayload {
  const payload: PingPayload = {
    ok: true,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    role,
    timestamp: new Date().toISOString(),
    session_id: sessionId
  };

  if (input.note && input.note.length > 0) {
    payload.echo_note = input.note;
  }

  return payload;
}

