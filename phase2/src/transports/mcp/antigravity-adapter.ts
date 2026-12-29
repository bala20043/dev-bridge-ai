import { createStderrLogger } from '../../common/logger.js';
import { startDevBridgeStdioServer } from '../../mcp/server.js';
import { isRuntimeLockActive, readRuntimeLock } from '../../runtime/runtime-lock.js';
import { runVersionedStoreMigration } from '../../runtime/runtime-recovery.js';

/**
 * Unified Google Antigravity MCP stdio adapter (`role = 'antigravity'`).
 * Preserves the exact 9 original tools plus the scoped proposal submission tool (10 total):
 *   devbridge_ping, get_project, get_queue_summary, claim_task, renew_lease,
 *   get_task, get_review, update_status, submit_code_proposal, submit_report.
 *
 * IMPORTANT: Never starts an independent project scheduler or HTTP server.
 * Coordinates with the shared store using atomic OS-level O_EXCL locking
 * and observes the authoritative runtime lock status.
 */
export function startAntigravityMcpAdapter(env: Record<string, string | undefined> = process.env): void {
  const logger = createStderrLogger('devbridge-mcp-antigravity');
  try {
    runVersionedStoreMigration(env);
  } catch (err) {
    logger.warn('store_migration_check_warning', {
      message: err instanceof Error ? err.message : String(err)
    });
  }
  const owner = readRuntimeLock(env);
  logger.info('antigravity_mcp_adapter_starting', {
    role: 'antigravity',
    authoritativeRuntimeActive: isRuntimeLockActive(owner),
    ownerPid: owner?.pid ?? null,
    schedulerOwnedByAdapter: false
  });
  startDevBridgeStdioServer('antigravity');
}

