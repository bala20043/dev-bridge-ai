import fs from 'node:fs';
import net from 'node:net';
import type { DevBridgeCore } from '../../core/devbridge-core.js';
import { NATIVE_PROTOCOL_VERSION } from '../../runtime/runtime-health.js';
import {
  makeErrorResponse,
  type NativeRequest,
  type NativeResponse
} from './protocol.js';

const MAX_IPC_LINE_BYTES = 16 * 1024 * 1024;

/**
 * OS-native local IPC server (Windows Named Pipe or 0600 Unix domain socket).
 * Allows secondary Native Messaging hosts or adapters to forward operations
 * to the single authoritative DevBridgeCore owner — zero TCP/HTTP ports!
 */
export class LocalIpcServer {
  private readonly pipePath: string;
  private readonly core: DevBridgeCore;
  private server: net.Server | null = null;

  public constructor(pipePath: string, core: DevBridgeCore) {
    this.pipePath = pipePath;
    this.core = core;
  }

  public async start(): Promise<string> {
    if (this.server) return this.pipePath;
    if (process.platform !== 'win32' && fs.existsSync(this.pipePath)) {
      fs.rmSync(this.pipePath, { force: true });
    }
    this.server = net.createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buf += chunk;
        if (buf.length > MAX_IPC_LINE_BYTES) {
          socket.destroy();
          return;
        }
        let nlIdx = buf.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buf.slice(0, nlIdx).trim();
          buf = buf.slice(nlIdx + 1);
          if (line) {
            void this.handleLine(socket, line);
          }
          nlIdx = buf.indexOf('\n');
        }
      });
      socket.on('error', () => {
        // Client disconnected abruptly
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.pipePath, () => {
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.pipePath, 0o600);
          } catch {
            // best effort
          }
        }
        resolve();
      });
    });
    return this.pipePath;
  }

  private async handleLine(socket: net.Socket, line: string): Promise<void> {
    let req: NativeRequest;
    try {
      req = JSON.parse(line) as NativeRequest;
    } catch {
      const err = makeErrorResponse('unknown', 'MALFORMED_JSON', 'Invalid IPC JSON.');
      socket.write(`${JSON.stringify(err)}\n`);
      return;
    }
    try {
      const res = await this.core.dispatch(req.action ?? '', req.params ?? {}, {
        transport: 'ipc',
        accessToken: req.auth?.accessToken,
        authorization: req.auth?.authorization,
        origin: req.auth?.origin,
        pairingToken: req.auth?.pairingToken,
        nonce: req.auth?.nonce,
        timestamp: req.auth?.timestamp
      });
      const out: NativeResponse = {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        type: 'response',
        id: req.id,
        ok: res.ok,
        status: res.status,
        body: res.body
      };
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify(out)}\n`);
      }
    } catch (err) {
      const out = makeErrorResponse(
        req.id ?? 'unknown',
        'INTERNAL_ERROR',
        err instanceof Error ? err.message : String(err),
        500
      );
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify(out)}\n`);
      }
    }
  }

  public async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    if (process.platform !== 'win32' && fs.existsSync(this.pipePath)) {
      fs.rmSync(this.pipePath, { force: true });
    }
  }
}

export function sendIpcRequest(
  pipePath: string,
  req: NativeRequest,
  timeoutMs: number = 30_000
): Promise<NativeResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(pipePath);
    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`REQUEST_TIMEOUT:${timeoutMs}`));
    }, timeoutMs);
    timer.unref?.();

    const finish = (err: Error | null, res?: NativeResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(res!);
    };

    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(req)}\n`);
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const nlIdx = buf.indexOf('\n');
      if (nlIdx !== -1) {
        const line = buf.slice(0, nlIdx).trim();
        try {
          finish(null, JSON.parse(line) as NativeResponse);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
    socket.on('error', (err) => finish(err));
    socket.on('close', () => {
      if (!settled) finish(new Error('IPC connection closed before response.'));
    });
  });
}

