import type { CoreEvent } from './types.js';
import type { StateManager } from './state-manager.js';

export type CoreEventListener = (event: CoreEvent) => void;

const REDACT_KEYS = /access_?token|refresh_?token|password|secret|api_?key|authorization|bearer|service_?role/i;

function redactValue(value: unknown, depth: number = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/sb_secret_[A-Za-z0-9_-]+/g, '[REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]');
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACT_KEYS.test(k) ? '[REDACTED]' : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export class EventManager {
  private readonly listeners = new Set<CoreEventListener>();
  private readonly stateManager: StateManager;

  public constructor(stateManager: StateManager) {
    this.stateManager = stateManager;
  }

  public subscribe(listener: CoreEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public emit(event: Omit<CoreEvent, 'timestamp'>): void {
    const full: CoreEvent = {
      ...event,
      timestamp: new Date().toISOString(),
      payload: redactValue(event.payload) as Record<string, unknown>
    };
    for (const listener of this.listeners) {
      try {
        listener(full);
      } catch {
        // Never allow listener errors to disrupt execution
      }
    }
  }

  public appendProjectLog(
    userId: string,
    projectId: string,
    entry: { eventType: string; summary: string; metadata?: Record<string, unknown> }
  ): void {
    this.stateManager.appendProjectLog(userId, projectId, {
      eventType: entry.eventType,
      summary: String(redactValue(entry.summary)),
      metadata: (redactValue(entry.metadata ?? {}) as Record<string, unknown>) ?? {}
    });
  }

  public readProjectLogs(userId: string, projectId: string): Record<string, unknown>[] {
    return this.stateManager.readProjectLogs(userId, projectId);
  }
}

