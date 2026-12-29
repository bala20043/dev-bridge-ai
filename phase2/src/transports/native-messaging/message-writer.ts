import crypto from 'node:crypto';
import type { Writable } from 'node:stream';
import { NATIVE_PROTOCOL_VERSION } from '../../runtime/runtime-health.js';
import {
  CHUNK_PAYLOAD_BYTES,
  encodeNativeFrame,
  MAX_NATIVE_MESSAGE_BYTES,
  MAX_QUEUE_DEPTH,
  type NativeResponse
} from './protocol.js';

/**
 * Stdout-exclusive binary length-prefixed Native Messaging writer.
 * Supports automatic chunking for responses exceeding Edge's 1 MB limit,
 * bounded write queuing, and stream backpressure.
 */
export class NativeMessageWriter {
  private readonly stream: Writable;
  private readonly queue: Buffer[] = [];
  private readonly maxQueueDepth: number;
  private readonly chunkSize: number;
  private flushing = false;
  private closed = false;

  public constructor(
    stream: Writable,
    options: { maxQueueDepth?: number; chunkSize?: number } = {}
  ) {
    this.stream = stream;
    this.maxQueueDepth = options.maxQueueDepth ?? MAX_QUEUE_DEPTH;
    this.chunkSize = Math.min(options.chunkSize ?? CHUNK_PAYLOAD_BYTES, CHUNK_PAYLOAD_BYTES);
  }

  public send(response: NativeResponse): boolean {
    if (this.closed) return false;
    const rawJson = JSON.stringify(response);
    const rawBytes = Buffer.byteLength(rawJson, 'utf8');

    if (rawBytes <= MAX_NATIVE_MESSAGE_BYTES) {
      return this.enqueueFrame(encodeNativeFrame(response));
    }

    // Automatically chunk oversized responses with SHA-256 integrity
    const transferId = `tx_${crypto.randomUUID()}`;
    const sha256 = crypto.createHash('sha256').update(rawJson, 'utf8').digest('hex');
    const chunks: string[] = [];
    for (let i = 0; i < rawJson.length; i += this.chunkSize) {
      chunks.push(rawJson.slice(i, i + this.chunkSize));
    }
    const total = chunks.length;
    for (let i = 0; i < total; i += 1) {
      const chunkEnvelope: NativeResponse = {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        type: 'chunk',
        id: response.id,
        transferId,
        chunkIndex: i,
        chunkTotal: total,
        chunkData: chunks[i],
        sha256
      };
      if (!this.enqueueFrame(encodeNativeFrame(chunkEnvelope))) {
        return false;
      }
    }
    return true;
  }

  public close(): void {
    this.closed = true;
    this.queue.length = 0;
  }

  private enqueueFrame(frame: Buffer): boolean {
    if (this.queue.length >= this.maxQueueDepth) {
      return false;
    }
    this.queue.push(frame);
    if (!this.flushing) {
      void this.flush();
    }
    return true;
  }

  private flush(): void {
    if (this.flushing || this.closed) return;
    this.flushing = true;

    const drainNext = () => {
      while (this.queue.length > 0 && !this.closed) {
        const next = this.queue.shift()!;
        const ok = this.stream.write(next);
        if (!ok) {
          this.stream.once('drain', drainNext);
          return;
        }
      }
      this.flushing = false;
    };

    drainNext();
  }
}

