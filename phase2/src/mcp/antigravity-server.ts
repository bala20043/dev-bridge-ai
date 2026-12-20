#!/usr/bin/env node
import { createStderrLogger } from '../common/logger.js';
import { startAntigravityMcpAdapter } from '../transports/mcp/antigravity-adapter.js';

const logger = createStderrLogger('devbridge-mcp-antigravity');
const extraArgs = process.argv.slice(2);
if (extraArgs.length > 0) {
  logger.error('unexpected_arguments', { args: extraArgs });
  process.exit(2);
}

startAntigravityMcpAdapter();

