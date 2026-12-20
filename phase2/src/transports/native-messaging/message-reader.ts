import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  MAX_NATIVE_MESSAGE_BYTES,
  MAX_REASSEMBLED_BYTES,
  nativeRequestSchema,
  type NativeRequest
} from './protocol.js';

export interface MessageReaderCallbacks {
  onMessage: (message: NativeRequest) => void | Promise<void>;
  onProtocolError: (code: string, message: string, id?: string) => void;
  onClose?: () => void;
}

interface PendingTransfer {
  chunks: Map<number, string>;
  total: number;
  expectedSha256?: string;
  totalBytes: number;
  createdAtMs: number;
}

const CHUNK_TRANSFER_TTL_MS = 60_000;

/**
 * Stateful binary 4-byte LE length-prefixed Native Messaging frame reader.
 * Handles partial reads, multiple coalesced frames in one chunk, oversized frames,
 * malformed JSON, and integrity-checked chunk reassembly.
 */
export class NativeMessageReader {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly transfers = new Map<string, PendingTransfer>();
  private readonly callbacks: MessageReaderCallbacks;
  private readonly maxFrameBytes: number;
  private attachedStream: Readable | null = null;

  public constructor(
    callbacks: MessageReaderCallbacks,
    options: { maxFrameBytes?: number } = {}
  ) {
    this.callbacks = callbacks;
    this.maxFrameBytes = Math.min(
      options.maxFrameBytes ?? MAX_NATIVE_MESSAGE_BYTES,
      MAX_NATIVE_MESSAGE_BYTES
    );
  }

  public attach(stream: Readable): void {
    this.attachedStream = stream;
    stream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.push(buf);
    });
    stream.on('end', () => {
      this.callbacks.onClose?.();
    });
    stream.on('error', (err) => {
      this.callbacks.onProtocolError('STREAM_READ_ERROR', err.message);
    });
  }

  public detach(): void {
    this.attachedStream?.removeAllListeners('data');
    this.attachedStream = null;
    this.buffer = Buffer.alloc(0);
    this.transfers.clear();
  }

  public push(chunk: Buffer): void {
    this.pruneExpiredTransfers();
    if (this.buffer.length === 0) {
      this.buffer = chunk;
    } else {
      this.buffer = Buffer.concat([this.buffer, chunk]);
    }

    while (this.buffer.length >= 4) {
      const frameLen = this.buffer.readUInt32LE(0);
      if (frameLen === 0) {
        this.buffer = this.buffer.subarray(4);
        this.callbacks.onProtocolError('INVALID_FRAME_LENGTH', 'Frame length must be greater than zero.');
        continue;
      }
      if (frameLen > this.maxFrameBytes) {
        // Drop invalid oversized stream buffer to avoid memory exhaustion
        this.buffer = Buffer.alloc(0);
        this.callbacks.onProtocolError(
          'MESSAGE_TOO_LARGE',
          `Native Messaging frame length ${frameLen} exceeds limit of ${this.maxFrameBytes} bytes.`
        );
        return;
      }
      if (this.buffer.length < 4 + frameLen) {
        // Wait for remaining bytes of this frame
        return;
      }

      const bodyBuf = this.buffer.subarray(4, 4 + frameLen);
      this.buffer = this.buffer.subarray(4 + frameLen);
      this.handleRawFrame(bodyBuf);
    }
  }

  private handleRawFrame(bodyBuf: Buffer): void {
    let raw: unknown;
    try {
      raw = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      this.callbacks.onProtocolError('MALFORMED_JSON', 'Native Messaging frame contains invalid JSON.');
      return;
    }

    const parsed = nativeRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const rawId =
        raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).id === 'string'
          ? String((raw as Record<string, unknown>).id)
          : undefined;
      this.callbacks.onProtocolError(
        'INVALID_REQUEST_SCHEMA',
        parsed.error.issues[0]?.message ?? 'Invalid Native Messaging request envelope.',
        rawId
      );
      return;
    }

    const req = parsed.data;
    if (req.type === 'chunk') {
      this.handleChunk(req);
      return;
    }

    void this.callbacks.onMessage(req);
  }

  private handleChunk(req: NativeRequest): void {
    if (
      !req.transferId ||
      req.chunkIndex === undefined ||
      req.chunkTotal === undefined ||
      typeof req.chunkData !== 'string'
    ) {
      this.callbacks.onProtocolError(
        'INVALID_CHUNK_ENVELOPE',
        'Chunk message requires transferId, chunkIndex, chunkTotal, and chunkData.',
        req.id
      );
      return;
    }
    if (req.chunkIndex >= req.chunkTotal) {
      this.callbacks.onProtocolError(
        'INVALID_CHUNK_INDEX',
        `chunkIndex ${req.chunkIndex} out of bounds for chunkTotal ${req.chunkTotal}.`,
        req.id
      );
      return;
    }

    let pending = this.transfers.get(req.transferId);
    if (!pending) {
      pending = {
        chunks: new Map(),
        total: req.chunkTotal,
        expectedSha256: req.sha256,
        totalBytes: 0,
        createdAtMs: Date.now()
      };
      this.transfers.set(req.transferId, pending);
    } else if (pending.total !== req.chunkTotal) {
      this.transfers.delete(req.transferId);
      this.callbacks.onProtocolError(
        'CHUNK_TOTAL_MISMATCH',
        'Chunk total changed during transfer.',
        req.id
      );
      return;
    }

    if (req.sha256 && !pending.expectedSha256) {
      pending.expectedSha256 = req.sha256;
    }
    if (!pending.chunks.has(req.chunkIndex)) {
      pending.totalBytes += Buffer.byteLength(req.chunkData, 'utf8');
      if (pending.totalBytes > MAX_REASSEMBLED_BYTES) {
        this.transfers.delete(req.transferId);
        this.callbacks.onProtocolError(
          'CHUNKED_PAYLOAD_TOO_LARGE',
          `Chunked transfer exceeded maximum size of ${MAX_REASSEMBLED_BYTES} bytes.`,
          req.id
        );
        return;
      }
      pending.chunks.set(req.chunkIndex, req.chunkData);
    }

    if (pending.chunks.size < pending.total) {
      return;
    }

    this.transfers.delete(req.transferId);
    const ordered: string[] = [];
    for (let i = 0; i < pending.total; i += 1) {
      const part = pending.chunks.get(i);
      if (part === undefined) {
        this.callbacks.onProtocolError(
          'MISSING_CHUNK',
          `Missing chunk index ${i} in transfer ${req.transferId}.`,
          req.id
        );
        return;
      }
      ordered.push(part);
    }

    const joined = ordered.join('');
    if (pending.expectedSha256) {
      const digest = crypto.createHash('sha256').update(joined, 'utf8').digest('hex');
      if (digest !== pending.expectedSha256) {
        this.callbacks.onProtocolError(
          'CHUNK_INTEGRITY_FAILED',
          'Reassembled chunk payload failed SHA-256 verification.',
          req.id
        );
        return;
      }
    }

    this.handleRawFrame(Buffer.from(joined, 'utf8'));
  }

  private pruneExpiredTransfers(): void {
    const now = Date.now();
    for (const [tid, pending] of this.transfers.entries()) {
      if (now - pending.createdAtMs > CHUNK_TRANSFER_TTL_MS) {
        this.transfers.delete(tid);
      }
    }
  }
}

