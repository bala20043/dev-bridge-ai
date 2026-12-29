import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_WORKER_RESPONSE_BYTES,
  WORKER_PROTOCOL_VERSION,
  validateWorkerPipePath,
  validateWorkerRequestEnvelope,
  workerResponseSchema,
  type WorkerRequest,
  type WorkerResponse
} from './worker-protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface WorkerBrokerProbeResult {
  ok: boolean;
  brokerFound: boolean;
  brokerPath: string | null;
  workerAccountExists: boolean;
  runningAsWorker: boolean;
  isAdministrator: boolean;
  jobObjectSupported: boolean;
  namedPipeNoTcp: boolean;
  credentialSelfIsolationVerified: boolean;
  reason: string;
}

export function resolveWorkerBrokerPath(explicitOverride?: string | null): string | null {
  if (explicitOverride !== undefined) {
    return explicitOverride && fs.existsSync(explicitOverride) ? explicitOverride : null;
  }
  const envPath = process.env.DEVBRIDGE_WORKER_BROKER_EXE?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates = [
    path.resolve(__dirname, '..', 'devbridge-worker-broker.exe'),
    path.resolve(__dirname, '..', '..', 'devbridge-worker-broker.exe'),
    path.resolve(__dirname, '..', '..', '..', 'devbridge-worker-broker.exe'),
    path.resolve(__dirname, '..', '..', '..', 'installer', 'dist', 'payload', 'devbridge-worker-broker.exe'),
    path.resolve(__dirname, '..', '..', '..', '..', 'installer', 'dist', 'payload', 'devbridge-worker-broker.exe')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function probeWorkerBroker(options: { brokerPathOverride?: string | null } = {}): WorkerBrokerProbeResult {
  const brokerPath = resolveWorkerBrokerPath(options.brokerPathOverride);
  if (!brokerPath) {
    return {
      ok: false,
      brokerFound: false,
      brokerPath: null,
      workerAccountExists: false,
      runningAsWorker: false,
      isAdministrator: false,
      jobObjectSupported: false,
      namedPipeNoTcp: true,
      credentialSelfIsolationVerified: false,
      reason: 'devbridge-worker-broker.exe is not installed.'
    };
  }
  try {
    const raw = execFileSync(brokerPath, ['probe'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ok: parsed.ok === true,
      brokerFound: true,
      brokerPath,
      workerAccountExists: false,
      runningAsWorker: parsed.runningAsWorker === true,
      isAdministrator: parsed.isAdministrator === true,
      jobObjectSupported: parsed.jobObjectSupported === true,
      namedPipeNoTcp: parsed.namedPipeNoTcp !== false,
      credentialSelfIsolationVerified: false,
      reason: String(parsed.note ?? 'Broker probed.')
    };
  } catch (err) {
    return {
      ok: false,
      brokerFound: true,
      brokerPath,
      workerAccountExists: false,
      runningAsWorker: false,
      isAdministrator: false,
      jobObjectSupported: false,
      namedPipeNoTcp: true,
      credentialSelfIsolationVerified: false,
      reason: `Broker probe failed: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

export async function sendWorkerPipeRequest(params: {
  pipePath: string;
  op: WorkerRequest['op'];
  taskId?: string;
  projectId?: string;
  payload?: Record<string, unknown>;
  requestId?: string;
  timeoutMs?: number;
}): Promise<WorkerResponse> {
  const pipeCheck = validateWorkerPipePath(params.pipePath);
  if (!pipeCheck.ok) {
    return { ok: false, code: 'INVALID_PIPE_PATH', message: pipeCheck.reason };
  }
  const req: WorkerRequest = {
    version: WORKER_PROTOCOL_VERSION,
    requestId: params.requestId ?? `req-${randomUUID()}`,
    taskId: params.taskId,
    projectId: params.projectId,
    timestamp: Date.now(),
    op: params.op,
    payload: params.payload
  };
  const valid = validateWorkerRequestEnvelope(req);
  if (!valid.ok) {
    return { ok: false, requestId: req.requestId, code: valid.code, message: valid.reason };
  }

  return await new Promise<WorkerResponse>((resolve) => {
    let settled = false;
    let buf = '';
    const finish = (resp: WorkerResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(resp);
    };
    const socket = net.createConnection(params.pipePath);
    const timer = setTimeout(() => {
      finish({ ok: false, requestId: req.requestId, code: 'WORKER_TIMEOUT', message: 'Worker named pipe timed out.' });
    }, Math.max(250, params.timeoutMs ?? 10_000));
    socket.on('error', (err) => {
      finish({ ok: false, requestId: req.requestId, code: 'WORKER_PIPE_ERROR', message: err.message });
    });
    socket.on('connect', () => {
      socket.write(JSON.stringify(req) + '\n');
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buf += chunk;
      if (Buffer.byteLength(buf, 'utf8') > MAX_WORKER_RESPONSE_BYTES) {
        return finish({ ok: false, requestId: req.requestId, code: 'RESPONSE_TOO_LARGE', message: 'Worker response exceeded size limit.' });
      }
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      try {
        const parsed = workerResponseSchema.safeParse(JSON.parse(line));
        if (!parsed.success) {
          return finish({ ok: false, requestId: req.requestId, code: 'MALFORMED_RESPONSE', message: 'Worker response failed schema validation.' });
        }
        if ((parsed.data.ok || parsed.data.requestId !== undefined) && parsed.data.requestId !== req.requestId) {
          return finish({ok:false,code:'WORKER_RESPONSE_MISMATCH',requestId:req.requestId});
        }
        finish(parsed.data);
      } catch {
        finish({ ok: false, requestId: req.requestId, code: 'MALFORMED_RESPONSE', message: 'Invalid JSON from worker broker.' });
      }
    });
  });
}

