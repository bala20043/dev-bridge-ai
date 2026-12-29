import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { DevBridgeRole, SERVICE_NAME, SERVICE_VERSION } from '../common/config.js';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { submitPlan, submitPlanInputSchema } from '../communication/plan-service.js';
import { getProject, getProjectInputSchema } from '../communication/project-service.js';
import {
  claimedProposalContext,
  submitCodeProposal,
  submitCodeProposalInputSchema
} from '../communication/proposal-service.js';
import {
  getReport,
  getReportInputSchema,
  submitReport,
  submitReportInputSchema
} from '../communication/report-service.js';
import {
  getReview,
  getReviewInputSchema,
  submitReview,
  submitReviewInputSchema
} from '../communication/review-service.js';
import { DevBridgeDomainError } from '../communication/schemas.js';
import {
  claimTask,
  claimTaskInputSchema,
  createTask,
  createTaskInputSchema,
  getQueueSummary,
  getQueueSummaryInputSchema,
  getTask,
  getTaskInputSchema,
  recoverTask,
  recoverTaskInputSchema,
  renewLease,
  renewLeaseInputSchema,
  updateStatusInputSchema,
  updateTaskStatus
} from '../communication/task-service.js';
import { sanitizeDiagnosticMessage } from '../storage/shared-store-path.js';
import { buildPingPayload, pingInputSchema, pingOutputSchema } from './ping-tool.js';

function jsonToolSuccess<T extends Record<string, unknown>>(payload: T) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload)
      }
    ],
    structuredContent: payload
  };
}

function executeToolSafely<T extends Record<string, unknown>>(
  role: DevBridgeRole,
  toolName: string,
  logger: StderrLogger,
  fn: () => T
) {
  try {
    const result = fn();
    logger.info(`tool_${toolName}_executed`, { role, ok: true });
    return jsonToolSuccess(result);
  } catch (err) {
    return formatToolError(role, toolName, logger, err);
  }
}

async function executeToolSafelyAsync<T extends Record<string, unknown>>(
  role: DevBridgeRole,
  toolName: string,
  logger: StderrLogger,
  fn: () => Promise<T>
) {
  try {
    const result = await fn();
    logger.info(`tool_${toolName}_executed`, { role, ok: true });
    return jsonToolSuccess(result);
  } catch (err) {
    return formatToolError(role, toolName, logger, err);
  }
}

function formatToolError(
  role: DevBridgeRole,
  toolName: string,
  logger: StderrLogger,
  err: unknown
) {
  const isDomainErr = err instanceof DevBridgeDomainError;
  const errorCode = isDomainErr
    ? err.code
    : (err as NodeJS.ErrnoException)?.code || 'INTERNAL_ERROR';
  const message = sanitizeDiagnosticMessage(
    err instanceof Error ? err.message : String(err)
  );
  logger.warn(`tool_${toolName}_failed`, {
    role,
    error_code: errorCode,
    message
  });
  const errorPayload = {
    ok: false,
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    role,
    error_code: errorCode,
    error_message: message
  };
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(errorPayload)
      }
    ],
    structuredContent: errorPayload
  };
}

export function createDevBridgeMcpServer(
  role: DevBridgeRole,
  sessionId: string,
  logger: StderrLogger
): McpServer {
  const server = new McpServer(
    {
      name: `${SERVICE_NAME}-${role}`,
      version: SERVICE_VERSION
    },
    {
      capabilities: {
        tools: {}
      },
      instructions:
        role === 'chatgpt'
          ? 'DevBridge Phase 2 MCP server running in "chatgpt" role (Step 2.7A v0.2.2). Tools: devbridge_ping, get_project, get_queue_summary, submit_plan, create_task, get_task, get_report, get_review, submit_review, recover_task.'
          : 'DevBridge Phase 2 MCP server running in "antigravity" role (Step 2.7A v0.2.2). Tools: devbridge_ping, get_project, get_queue_summary, claim_task, renew_lease, get_task, get_review, update_status, submit_code_proposal, submit_report.'
    }
  );

  server.registerTool(
    'devbridge_ping',
    {
      title: 'DevBridge Ping',
      description: 'Read-only health and identity check verifying MCP tool discovery and execution.',
      inputSchema: pingInputSchema,
      outputSchema: pingOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      executeToolSafely(role, 'devbridge_ping', logger, () =>
        buildPingPayload(role, sessionId, args)
      )
  );

  server.registerTool(
    'get_project',
    {
      title: 'Get Authorized Project',
      description:
        'Retrieve authorized project requirements, workspace reference, and current plan/task/report summary counts.',
      inputSchema: getProjectInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      executeToolSafely(role, 'get_project', logger, () => getProject(role, args))
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get Task',
      description:
        'Retrieve a specific development task with status history or list tasks for the authorized project.',
      inputSchema: getTaskInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      executeToolSafely(role, 'get_task', logger, () => {
        const result = getTask(role,args);
        if (role !== 'antigravity' || result.mode !== 'single' || args.compact) return result;
        const meta = claimedProposalContext(sessionId,result.task.project_id,result.task.task_id);
        return meta ? { ...result, proposal_context: meta } : result;
      })
  );

  server.registerTool(
    'get_queue_summary',
    {
      title: 'Get Role-Scoped Queue Summary',
      description:
        'Retrieve a compact, role-scoped summary of actionable tasks (READY/active for Antigravity; WAITING_FOR_REVIEW/BLOCKED for ChatGPT) without full instructions or history.',
      inputSchema: getQueueSummaryInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      executeToolSafely(role, 'get_queue_summary', logger, () =>
        getQueueSummary(role, sessionId, args)
      )
  );

  server.registerTool(
    'get_review',
    {
      title: 'Get Review Feedback',
      description:
        'Retrieve ChatGPT review decisions, summaries, identified problems, and requested corrections for an authorized project task.',
      inputSchema: getReviewInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) =>
      executeToolSafely(role, 'get_review', logger, () => getReview(role, args))
  );

  if (role === 'chatgpt') {
    server.registerTool(
      'submit_plan',
      {
        title: 'Submit Development Plan',
        description:
          'Submit a versioned development plan for an authorized project (ChatGPT role only).',
        inputSchema: submitPlanInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'submit_plan', logger, () => submitPlan(role, args))
    );

    server.registerTool(
      'create_task',
      {
        title: 'Create Development Task',
        description:
          'Create a structured development task queued for Antigravity in the authorized project (ChatGPT role only).',
        inputSchema: createTaskInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'create_task', logger, () => createTask(role, args))
    );

    server.registerTool(
      'get_report',
      {
        title: 'Get Implementation Report',
        description:
          'Retrieve Antigravity implementation reports by report_id or task_id while preserving report history (ChatGPT role only).',
        inputSchema: getReportInputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'get_report', logger, () => getReport(role, args))
    );

    server.registerTool(
      'submit_review',
      {
        title: 'Submit Review Decision',
        description:
          'Accept (COMPLETED), request changes (READY), or reject (FAILED) a task waiting for review without overwriting reports (ChatGPT role only).',
        inputSchema: submitReviewInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'submit_review', logger, () => submitReview(role, args))
    );

    server.registerTool(
      'recover_task',
      {
        title: 'Recover Blocked Task',
        description:
          'Owner-authorized recovery moving an expired BLOCKED task back to READY without bypassing active claims or overwriting prior attempts (ChatGPT role only).',
        inputSchema: recoverTaskInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'recover_task', logger, () => recoverTask(role, args))
    );
  }

  if (role === 'antigravity') {
    server.registerTool(
      'claim_task',
      {
        title: 'Claim Pending Task',
        description:
          'Atomically claim a specific READY task or the next highest-priority READY task with bounded lease expiry (Antigravity role only).',
        inputSchema: claimTaskInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'claim_task', logger, () =>
          claimTask(role, sessionId, args)
        )
    );

    server.registerTool(
      'renew_lease',
      {
        title: 'Renew Active Claim Lease',
        description:
          'Extend the active claim lease for a task owned by this Antigravity session without altering task status or history (Antigravity role only).',
        inputSchema: renewLeaseInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'renew_lease', logger, () =>
          renewLease(role, sessionId, args)
        )
    );

    server.registerTool(
      'update_status',
      {
        title: 'Update Task Status',
        description:
          'Transition a claimed task strictly through valid execution states (IN_PROGRESS -> TESTING, or BLOCKED/FAILED) before submitting a report.',
        inputSchema: updateStatusInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'update_status', logger, () =>
          updateTaskStatus(role, sessionId, args)
        )
    );

    server.registerTool(
      'submit_code_proposal',
      {
        title: 'Submit Code Proposal',
        description:
          'Submit a structured, task-bound code proposal validated and tested independently inside Windows AppContainer before transactional promotion (Antigravity role only).',
        inputSchema: submitCodeProposalInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafelyAsync(role, 'submit_code_proposal', logger, () =>
          submitCodeProposal(role, sessionId, args)
        )
    );

    server.registerTool(
      'submit_report',
      {
        title: 'Submit Implementation Report',
        description:
          'Submit a single diagnostic/implementation report for a task in TESTING (or BLOCKED/FAILED) state and move it to WAITING_FOR_REVIEW.',
        inputSchema: submitReportInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) =>
        executeToolSafely(role, 'submit_report', logger, () =>
          submitReport(role, sessionId, args)
        )
    );
  }

  return server;
}

export function startDevBridgeStdioServer(role: DevBridgeRole): StdioServerHandle {
  const processSessionId = randomUUID();
  const logger = createStderrLogger(`${SERVICE_NAME}:${role}`);

  logger.info('mcp_server_starting', {
    role,
    version: SERVICE_VERSION,
    session_id: processSessionId,
    transport: 'stdio',
    legacy_compat: 'serve'
  });

  const handle = serveStdio(
    () => {
      logger.info('mcp_server_instance_created', { role, session_id: processSessionId });
      return createDevBridgeMcpServer(role, processSessionId, logger);
    },
    {
      legacy: 'serve',
      onerror: (err: Error) => {
        logger.error('mcp_transport_error', { message: err.message });
      }
    }
  );

  let closing = false;
  const shutdown = async (reason: string) => {
    if (closing) return;
    closing = true;
    logger.info('mcp_server_shutting_down', { reason, role, session_id: processSessionId });
    try {
      await handle.close();
      logger.info('mcp_server_closed', { reason, role, session_id: processSessionId });
    } catch (err) {
      logger.error('mcp_server_close_error', {
        message: err instanceof Error ? err.message : String(err)
      });
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT').finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM').finally(() => process.exit(0));
  });
  process.stdin.once('end', () => {
    void shutdown('stdin_end');
  });

  return handle;
}
