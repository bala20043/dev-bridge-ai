import { createStderrLogger } from '../../common/logger.js';
import { startDevBridgeStdioServer } from '../../mcp/server.js';
import { isRuntimeLockActive, readRuntimeLock } from '../../runtime/runtime-lock.js';
import { runVersionedStoreMigration } from '../../runtime/runtime-recovery.js';

/**
 * Unified ChatGPT / Codex MCP stdio adapter (`role = 'chatgpt'`).
 * Preserves the exact 10-tool contract:
 *   devbridge_ping, get_project, get_queue_summary, submit_plan, create_task,
 *   get_task, get_report, get_review, submit_review, recover_task.
 *
 * IMPORTANT: Never starts an independent project scheduler or HTTP server.
 * Coordinates with the shared store using atomic OS-level O_EXCL locking
 * and observes the authoritative runtime lock status.
 */
export function startChatGptMcpAdapter(env: Record<string, string | undefined> = process.env): void {
  const logger = createStderrLogger('devbridge-mcp-chatgpt');
  try {
    runVersionedStoreMigration(env);
  } catch (err) {
    logger.warn('store_migration_check_warning', {
      message: err instanceof Error ? err.message : String(err)
    });
  }
  const owner = readRuntimeLock(env);
  logger.info('chatgpt_mcp_adapter_starting', {
    role: 'chatgpt',
    authoritativeRuntimeActive: isRuntimeLockActive(owner),
    ownerPid: owner?.pid ?? null,
    schedulerOwnedByAdapter: false
  });
  startDevBridgeStdioServer('chatgpt');
}

