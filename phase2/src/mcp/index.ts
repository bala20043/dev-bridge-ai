#!/usr/bin/env node
import { parseServerCliArgs } from '../common/config.js';
import { createStderrLogger } from '../common/logger.js';
import { startDevBridgeStdioServer } from './server.js';

const logger = createStderrLogger('devbridge-mcp-cli');

try {
  const { role } = parseServerCliArgs(process.argv.slice(2), process.env);
  startDevBridgeStdioServer(role);
} catch (err) {
  logger.error('startup_validation_failed', {
    message: err instanceof Error ? err.message : String(err)
  });
  process.exit(2);
}

