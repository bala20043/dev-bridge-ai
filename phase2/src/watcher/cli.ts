#!/usr/bin/env node
import { createStderrLogger } from '../common/logger.js';
import { DevBridgeStoreWatcher } from './store-watcher.js';

const logger = createStderrLogger('devbridge-watcher-cli');
const watcher = new DevBridgeStoreWatcher({
  logger,
  onNotification: (notification) => {
    process.stdout.write(`${JSON.stringify(notification)}\n`);
  }
});

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('watcher_cli_shutting_down', { signal });
  await watcher.stop();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

watcher.start().catch((err) => {
  logger.error('watcher_cli_fatal', {
    message: err instanceof Error ? err.message : String(err)
  });
  process.exit(1);
});

