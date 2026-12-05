#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { createStderrLogger } from '../common/logger.js';
import { LocalBridgeServer } from './local-bridge.js';
import { createRealEngineAdapters } from './real-engine-adapters.js';

const logger = createStderrLogger('devbridge-local-bridge-cli');
const port = process.env.DEVBRIDGE_BRIDGE_PORT ? Number(process.env.DEVBRIDGE_BRIDGE_PORT) : undefined;
const storeDir =
  process.env.DEVBRIDGE_STORE_DIR?.trim() || path.join(os.homedir(), '.devbridge-ai', 'shared-store');

const engineAdapters = createRealEngineAdapters({ storeDir });
const server = new LocalBridgeServer({ port, logger, engineAdapters });

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('local_bridge_cli_shutting_down', { signal });
  await server.stop();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

server.start().catch((err) => {
  logger.error('local_bridge_cli_fatal', {
    message: err instanceof Error ? err.message : String(err)
  });
  process.exit(1);
});
