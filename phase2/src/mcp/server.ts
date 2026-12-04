import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { DevBridgeRole, SERVICE_NAME, SERVICE_VERSION } from '../common/config.js';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import { buildPingPayload, pingInputSchema, pingOutputSchema } from './ping-tool.js';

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
      instructions: `DevBridge Phase 2 minimal MCP test server running in "${role}" role. Only read-only tool devbridge_ping is active in Step 2.2.`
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
    async (args) => {
      const payload = buildPingPayload(role, sessionId, args);
      logger.info('tool_devbridge_ping_executed', {
        role,
        session_id: sessionId,
        has_note: Boolean(payload.echo_note)
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(payload)
          }
        ],
        structuredContent: payload
      };
    }
  );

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

