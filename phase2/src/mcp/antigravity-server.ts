#!/usr/bin/env node
import { createStderrLogger } from '../common/logger.js';
import { startAntigravityMcpAdapter } from '../transports/mcp/antigravity-adapter.js';
import { isolatedTestPair } from '../communication/workspace-binding.js';
import { AutoReviewDispatcher } from '../watcher/auto-review-dispatcher.js';

const logger = createStderrLogger('devbridge-mcp-antigravity');
const extraArgs = process.argv.slice(2);
if (extraArgs.length > 0) {
  logger.error('unexpected_arguments', { args: extraArgs });
  process.exit(2);
}

// Opt-in event-driven ChatGPT review dispatcher (default OFF; never fires without explicit approval).
let autoReviewer: AutoReviewDispatcher | null = null;
const workspaceDir = process.env.DEVBRIDGE_PROPOSAL_WORKSPACE?.trim();
// This stdio server has no authenticated hosted project owner or ledger.
// Keep ordinary MCP tools available if the automatic reviewer cannot start.
startAntigravityMcpAdapter();
if (process.env.DEVBRIDGE_AUTO_REVIEW === '1') {
  if (!workspaceDir || process.env.DEVBRIDGE_AUTO_REVIEW_ALLOW_LOCAL_TEST !== '1' ||
      !isolatedTestPair(process.env,workspaceDir)) {
    logger.warn('auto_review_disabled', {reason:'AUTHORIZATION_OR_BILLING_REQUIRED'});
  } else {
    autoReviewer = new AutoReviewDispatcher({
      env: process.env, workspaceDir, allowUnbilledLocalTest: true, logger
    });
    autoReviewer.start();
    const stopWatcher = () => autoReviewer?.stop();
    process.once('SIGTERM', stopWatcher);
    process.once('SIGINT', stopWatcher);
    process.once('exit', stopWatcher);
  }
}
