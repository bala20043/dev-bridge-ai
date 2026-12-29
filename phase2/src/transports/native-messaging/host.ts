#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { createRealEngineAdapters } from '../../bridge/real-engine-adapters.js';
import {
  HostReviewCoordinator,
  type HostReviewCoordinatorOptions
} from '../../billing/host-review-coordinator.js';
import { createStderrLogger } from '../../common/logger.js';
import { DevBridgeCore } from '../../core/devbridge-core.js';
import { isRuntimeLockActive, readRuntimeLock } from '../../runtime/runtime-lock.js';
import { NativeActionRouter } from './action-router.js';
import { LocalIpcServer, sendIpcRequest } from './ipc-server.js';
import { NativeMessageReader } from './message-reader.js';
import { NativeMessageWriter } from './message-writer.js';
import { makeErrorResponse, type NativeRequest } from './protocol.js';

/**
 * Microsoft Edge Native Messaging host entrypoint (`com.devbridge.ai.host`).
 *
 * CRITICAL INVARIANT:
 * - stdout is STRICTLY reserved for 4-byte LE length-prefixed JSON frames.
 * - All diagnostic logging goes to stderr only.
 * - No TCP/HTTP server or localhost port is ever opened.
 * - Enforces single authoritative runtime ownership across processes via
 *   RuntimeOwnerLock + OS-native named pipe / Unix socket IPC.
 */
export async function startNativeMessagingHost(options: {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  argv?: string[];
  env?: Record<string, string | undefined>;
  productionReview?: Omit<HostReviewCoordinatorOptions, 'env' | 'storeDir' | 'isAuthoritativeOwner' | 'logger'>;
} = {}): Promise<{ stop: () => Promise<void>; reviewCoordinator: HostReviewCoordinator | null }> {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const stdin = (options.stdin ?? process.stdin) as NodeJS.ReadStream;
  const stdout = (options.stdout ?? process.stdout) as NodeJS.WriteStream;

  // Edge passes the calling extension origin as argv[0] when launching native hosts
  const pinnedOrigin = argv.find((a) => /^(chrome-extension|extension):\/\/[a-p]{32}\/?$/i.test(a))?.replace(/\/+$/, '');
  const storeDir =
    env.DEVBRIDGE_STORE_DIR?.trim() || path.join(os.homedir(), '.devbridge-ai', 'shared-store');

  const logger = createStderrLogger('devbridge-native-host');
  const engineAdapters = createRealEngineAdapters({
    storeDir,
    restrictedAutomatic: true,
    async readWorkerConnections(userId) {
      const { checks } = await core.connectionManager.checkExecutionReadiness(userId, {maxLiveCacheMs:0});
      const { chatgpt, antigravity } = checks;
      // Host logins and MCP connectivity are distinct from worker-side security evidence.
      return {
        chatgptConnected: chatgpt.connected && chatgpt.authVerified === true,
        antigravityConnected: antigravity.connected && antigravity.authVerified === true,
        mcpConnected: chatgpt.mcpReachable === true && antigravity.mcpReachable === true,
        // Leave unknown worker capabilities unset until independently verified.
      };
    },
    requirePreventiveIsolation: true,
    ...(env.DEVBRIDGE_WORKER_PIPE ? { dedicatedWorkerPipePath: env.DEVBRIDGE_WORKER_PIPE.trim() } : {})
  });
  const core = new DevBridgeCore({
    storeDir,
    env,
    logger,
    engineAdapters,
    transport: 'native-messaging',
    allowedOrigins: pinnedOrigin ? [pinnedOrigin] : undefined
  });

  const startInfo = core.start({ runMigration: true });
  let ipcServer: LocalIpcServer | null = null;
  let forwardToPipe: ((req: NativeRequest) => Promise<import('./protocol.js').NativeResponse>) | undefined;

  if (startInfo.acquiredOwnerLock) {
    ipcServer = new LocalIpcServer(core.runtimeManager.ownerLock.pipePath, core);
    try {
      await ipcServer.start();
      logger.info('authoritative_ipc_started', { pipePath: core.runtimeManager.ownerLock.pipePath });
    } catch (err) {
      logger.warn('authoritative_ipc_bind_failed', {
        message: err instanceof Error ? err.message : String(err)
      });
      ipcServer = null;
    }
  } else {
    const existing = readRuntimeLock(env);
    if (isRuntimeLockActive(existing) && existing?.pipePath) {
      const targetPipe = existing.pipePath;
      logger.info('forwarding_to_authoritative_runtime', {
        ownerPid: existing.pid,
        pipePath: targetPipe
      });
      forwardToPipe = async (req: NativeRequest) => {
        try {
          return await sendIpcRequest(targetPipe, req, req.timeoutMs ?? 120_000);
        } catch (err) {
          // Owner may have just exited; fail clearly so extension retries and claims ownership
          return makeErrorResponse(
            req.id,
            'RUNTIME_OWNER_UNAVAILABLE',
            err instanceof Error ? err.message : 'Authoritative runtime disconnected.',
            503
          );
        }
      };
    }
  }

  const writer = new NativeMessageWriter(stdout);
  const router = new NativeActionRouter({ core, pinnedOrigin, forwardToPipe });
  router.setEventSink((ev) => {
    writer.send(ev);
  });

  // Authoritative runtime owner binds ProductionReviewBridge to AutoReviewDispatcher.
  // Secondary processes never spawn duplicate production review schedulers.
  let reviewCoordinator: HostReviewCoordinator | null = null;
  if (options.productionReview) {
    reviewCoordinator = new HostReviewCoordinator({
      ...options.productionReview,
      env,
      storeDir,
      isAuthoritativeOwner: startInfo.acquiredOwnerLock,
      logger
    });
    if (startInfo.acquiredOwnerLock) {
      reviewCoordinator.start();
    }
  }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    reviewCoordinator?.stop();
    reader.detach();
    router.dispose();
    writer.close();
    if (ipcServer) {
      await ipcServer.stop();
      ipcServer = null;
    }
    core.stop();
  };

  const reader = new NativeMessageReader({
    onMessage: async (msg) => {
      const response = await router.handle(msg);
      writer.send(response);
    },
    onProtocolError: (code, message, id) => {
      logger.warn('native_protocol_error', { code, message });
      writer.send(makeErrorResponse(id ?? 'protocol-error', code, message, 400));
    },
    onClose: () => {
      void stop().then(() => {
        if (!options.stdin) process.exit(0);
      });
    }
  });

  reader.attach(stdin);
  logger.info('native_messaging_host_ready', {
    pinnedOrigin: pinnedOrigin ?? null,
    ownerLockHeld: startInfo.acquiredOwnerLock
  });

  return { stop, reviewCoordinator };
}

// Auto-start when invoked directly (not imported by tests)
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('host.js') ||
    process.argv[1].endsWith('native-host.mjs') ||
    process.argv[1].endsWith('native-host.js'));

if (isDirectRun) {
  const logger = createStderrLogger('devbridge-native-host');
  let hostStop: (() => Promise<void>) | null = null;
  const shutdown = (signal: string) => {
    logger.info('native_host_shutting_down', { signal });
    if (hostStop) {
      void hostStop().finally(() => process.exit(0));
    } else {
      process.exit(0);
    }
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  startNativeMessagingHost()
    .then((h) => {
      hostStop = h.stop;
    })
    .catch((err) => {
      logger.error('native_host_fatal', {
        message: err instanceof Error ? err.message : String(err)
      });
      process.exit(1);
    });
}

