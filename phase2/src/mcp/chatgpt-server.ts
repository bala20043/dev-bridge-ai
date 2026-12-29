#!/usr/bin/env node
import { createStderrLogger } from '../common/logger.js';
import { startChatGptMcpAdapter } from '../transports/mcp/chatgpt-adapter.js';

const logger = createStderrLogger('devbridge-mcp-chatgpt');
const extraArgs = process.argv.slice(2);
if (extraArgs.length > 0) {
  logger.error('unexpected_arguments', { args: extraArgs });
  process.exit(2);
}

startChatGptMcpAdapter();

