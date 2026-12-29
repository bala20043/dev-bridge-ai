import type { DevBridgeCore } from '../../core/devbridge-core.js';
import { ALLOWED_CORE_ACTIONS, type AuthContext } from '../../core/types.js';
import {
  NATIVE_HOST_NAME,
  NATIVE_PROTOCOL_VERSION,
  negotiateProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS
} from '../../runtime/runtime-health.js';
import {
  makeErrorResponse,
  type NativeRequest,
  type NativeResponse
} from './protocol.js';

const ALLOWLIST = new Set<string>(ALLOWED_CORE_ACTIONS);

export interface ActionRouterOptions {
  core: DevBridgeCore;
  pinnedOrigin?: string;
  defaultTimeoutMs?: number;
  forwardToPipe?: (req: NativeRequest) => Promise<NativeResponse>;
}

/**
 * Strict allowlist router mapping typed Native Messaging requests into DevBridgeCore.
 * Enforces protocol version negotiation, duplicate request prevention, timeouts,
 * cancellation, and event subscriptions. Never exposes arbitrary shell execution.
 */
export class NativeActionRouter {
  private readonly core: DevBridgeCore;
  private readonly pinnedOrigin?: string;
  private readonly defaultTimeoutMs: number;
  private readonly forwardToPipe?: (req: NativeRequest) => Promise<NativeResponse>;

  private readonly inFlight = new Map<string, { cancelled: boolean }>();
  private readonly recentIds = new Map<string, number>();
  private readonly subscriptions = new Map<string, () => void>();
  private eventSink: ((response: NativeResponse) => void) | null = null;

  public constructor(options: ActionRouterOptions) {
    this.core = options.core;
    this.pinnedOrigin = options.pinnedOrigin;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
    this.forwardToPipe = options.forwardToPipe;
  }

  public setEventSink(sink: ((response: NativeResponse) => void) | null): void {
    this.eventSink = sink;
  }

  public dispose(): void {
    for (const unsub of this.subscriptions.values()) {
      unsub();
    }
    this.subscriptions.clear();
    this.inFlight.clear();
    this.recentIds.clear();
    this.eventSink = null;
  }

  public async handle(req: NativeRequest): Promise<NativeResponse> {
    const versionCheck = negotiateProtocolVersion(req.protocolVersion);
    if (!versionCheck.ok) {
      return makeErrorResponse(
        req.id,
        'UNSUPPORTED_PROTOCOL_VERSION',
        versionCheck.error ?? 'Unsupported protocol version.',
        400
      );
    }

    if (req.type === 'hello') {
      const origin = this.pinnedOrigin ?? req.auth?.origin;
      if (origin && !this.core.sessionManager.isAllowedOrigin(origin)) {
        return makeErrorResponse(
          req.id,
          'ORIGIN_FORBIDDEN',
          'Origin is not an authorized extension.',
          403
        );
      }
      return {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        type: 'hello_ack',
        id: req.id,
        ok: true,
        status: 200,
        body: {
          ok: true,
          hostName: NATIVE_HOST_NAME,
          protocolVersion: NATIVE_PROTOCOL_VERSION,
          supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
          allowedActions: ALLOWED_CORE_ACTIONS,
          health: this.core.runtimeManager.getHealth()
        }
      };
    }

    if (req.type === 'cancel') {
      const targetId = req.targetId ?? req.id;
      const entry = this.inFlight.get(targetId);
      if (entry) {
        entry.cancelled = true;
      }
      return {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        type: 'response',
        id: req.id,
        ok: true,
        status: 200,
        body: { ok: true, cancelled: Boolean(entry), targetId }
      };
    }

    if (req.type === 'subscribe') {
      if (!this.subscriptions.has(req.id)) {
        const unsub = this.core.subscribe((ev) => {
          this.eventSink?.({
            protocolVersion: NATIVE_PROTOCOL_VERSION,
            type: 'event',
            id: req.id,
            event: ev as unknown as Record<string, unknown>
          });
        });
        this.subscriptions.set(req.id, unsub);
      }
      return {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        type: 'response',
        id: req.id,
        ok: true,
        status: 200,
        body: { ok: true, subscribed: true }
      };
    }

    if (req.type === 'unsubscribe') {
      const subId = req.targetId ?? req.id;
      const unsub = this.subscriptions.get(subId);
      if (unsub) {
        unsub();
        this.subscriptions.delete(subId);
      }
      return {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        type: 'response',
        id: req.id,
        ok: true,
        status: 200,
        body: { ok: true, unsubscribed: Boolean(unsub) }
      };
    }

    // Duplicate request ID prevention
    const now = Date.now();
    for (const [k, exp] of this.recentIds.entries()) {
      if (exp <= now) this.recentIds.delete(k);
    }
    if (this.inFlight.has(req.id) || this.recentIds.has(req.id)) {
      return makeErrorResponse(
        req.id,
        'DUPLICATE_REQUEST_ID',
        `Request ID "${req.id}" is already in flight or was recently processed.`,
        409
      );
    }

    const action = req.action ?? '';
    if (!ALLOWLIST.has(action)) {
      return makeErrorResponse(
        req.id,
        'ACTION_NOT_ALLOWED',
        `Action "${action}" is not permitted over Native Messaging.`,
        403
      );
    }

    const flight = { cancelled: false };
    this.inFlight.set(req.id, flight);

    const effectiveTimeoutMs = Math.min(req.timeoutMs ?? this.defaultTimeoutMs, 600_000);
    let timer: NodeJS.Timeout | null = null;

    try {
      const execPromise = this.forwardToPipe
        ? this.forwardToPipe(req)
        : this.executeLocally(req, action);

      const timeoutPromise = new Promise<NativeResponse>((_, reject) => {
        timer = setTimeout(() => {
          flight.cancelled = true;
          reject(new Error(`REQUEST_TIMEOUT:${effectiveTimeoutMs}`));
        }, effectiveTimeoutMs);
        timer.unref?.();
      });

      const response = await Promise.race([execPromise, timeoutPromise]);
      if (flight.cancelled) {
        return makeErrorResponse(req.id, 'REQUEST_CANCELLED', 'Request was cancelled.', 499);
      }
      return response;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('REQUEST_TIMEOUT:')) {
        return makeErrorResponse(
          req.id,
          'REQUEST_TIMEOUT',
          `Request timed out after ${effectiveTimeoutMs}ms.`,
          504
        );
      }
      return makeErrorResponse(req.id, 'INTERNAL_ERROR', msg, 500);
    } finally {
      if (timer) clearTimeout(timer);
      this.inFlight.delete(req.id);
      if (this.recentIds.size > 5_000) this.recentIds.clear();
      this.recentIds.set(req.id, Date.now() + 60_000);
    }
  }

  private async executeLocally(req: NativeRequest, action: string): Promise<NativeResponse> {
    const auth: AuthContext = {
      transport: 'native-messaging',
      accessToken: req.auth?.accessToken,
      authorization: req.auth?.authorization,
      origin: this.pinnedOrigin ?? req.auth?.origin,
      pairingToken: req.auth?.pairingToken,
      nonce: req.auth?.nonce,
      timestamp: req.auth?.timestamp
    };
    const coreRes = await this.core.dispatch(action, req.params ?? {}, auth);
    return {
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      type: 'response',
      id: req.id,
      ok: coreRes.ok,
      status: coreRes.status,
      body: coreRes.body
    };
  }
}

