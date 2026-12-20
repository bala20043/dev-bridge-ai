import { SERVICE_VERSION } from '../common/config.js';
import { isRuntimeLockActive, readRuntimeLock, resolveRuntimeIpcPath } from './runtime-lock.js';

export const NATIVE_PROTOCOL_VERSION = '1.0';
export const SUPPORTED_PROTOCOL_VERSIONS = ['1.0'] as const;
export const NATIVE_HOST_NAME = 'com.devbridge.ai.host';

export interface RuntimeHealthSnapshot {
  ok: true;
  service: 'devbridge-unified-backend';
  version: string;
  protocolVersion: string;
  hostName: string;
  transport: 'native-messaging' | 'ipc' | 'in-process' | 'mcp-stdio';
  noHttpPort: true;
  pid: number;
  uptimeSeconds: number;
  authoritativeOwner: {
    active: boolean;
    ownerId: string | null;
    pid: number | null;
    hostKind: string | null;
    pipePath: string;
    heartbeatAt: string | null;
  };
}

export function buildRuntimeHealthSnapshot(options: {
  env?: Record<string, string | undefined>;
  transport?: RuntimeHealthSnapshot['transport'];
  startedAtMs?: number;
} = {}): RuntimeHealthSnapshot {
  const env = options.env ?? process.env;
  const lock = readRuntimeLock(env);
  const active = isRuntimeLockActive(lock);
  const startedAtMs = options.startedAtMs ?? Date.now();
  return {
    ok: true,
    service: 'devbridge-unified-backend',
    version: SERVICE_VERSION,
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    hostName: NATIVE_HOST_NAME,
    transport: options.transport ?? 'native-messaging',
    noHttpPort: true,
    pid: process.pid,
    uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
    authoritativeOwner: {
      active,
      ownerId: active && lock ? lock.ownerId : null,
      pid: active && lock ? lock.pid : null,
      hostKind: active && lock ? lock.hostKind : null,
      pipePath: active && lock ? lock.pipePath : resolveRuntimeIpcPath(env),
      heartbeatAt: active && lock ? lock.heartbeatAt : null
    }
  };
}

export function negotiateProtocolVersion(requested?: string): {
  ok: boolean;
  negotiated: string;
  supported: readonly string[];
  error?: string;
} {
  if (!requested) {
    return {
      ok: true,
      negotiated: NATIVE_PROTOCOL_VERSION,
      supported: SUPPORTED_PROTOCOL_VERSIONS
    };
  }
  if ((SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return {
      ok: true,
      negotiated: requested,
      supported: SUPPORTED_PROTOCOL_VERSIONS
    };
  }
  return {
    ok: false,
    negotiated: NATIVE_PROTOCOL_VERSION,
    supported: SUPPORTED_PROTOCOL_VERSIONS,
    error: `Unsupported protocol version "${requested}". Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}.`
  };
}

