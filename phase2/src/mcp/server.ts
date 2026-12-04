import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { DevBridgeRole, SERVICE_NAME, SERVICE_VERSION } from '../common/config.js';
import { createStderrLogger, type StderrLogger } from '../common/logger.js';
import {
  gateReadChallenge,
  gateReadChallengeInputSchema,
  gateReadResponse,
  gateReadResponseInputSchema,
  gateWriteChallenge,
  gateWriteChallengeInputSchema,
  gateWriteResponse,
  gateWriteResponseInputSchema
} from '../diagnostics/gate-service.js';
import { buildPingPayload, pingInputSchema, pingOutputSchema } from './ping-tool.js';

function jsonToolResult<T extends Record<string, unknown>>(payload: T) {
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
          ? 'DevBridge Phase 2 MCP server running in "chatgpt" role (Step 2.5 compatibility gate). Exposes devbridge_ping, gate_write_challenge, and gate_read_response.'
          : 'DevBridge Phase 2 MCP server running in "antigravity" role (Step 2.5 compatibility gate). Exposes devbridge_ping, gate_read_challenge, and gate_write_response.'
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
      return jsonToolResult(payload);
    }
  );

  if (role === 'chatgpt') {
    server.registerTool(
      'gate_write_challenge',
      {
        title: 'Write Shared-Store Gate Challenge',
        description:
          'Generate a random non-sensitive challenge and write it atomically to the shared local DevBridge store.',
        inputSchema: gateWriteChallengeInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) => {
        const result = gateWriteChallenge(role, args);
        logger.info('tool_gate_write_challenge_executed', {
          role,
          ok: result.ok,
          stage: result.stage
        });
        return jsonToolResult(result);
      }
    );

    server.registerTool(
      'gate_read_response',
      {
        title: 'Read Shared-Store Gate Response',
        description:
          'Read the Antigravity challenge response record from the shared local DevBridge store.',
        inputSchema: gateReadResponseInputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async () => {
        const result = gateReadResponse(role);
        logger.info('tool_gate_read_response_executed', {
          role,
          ok: result.ok,
          stage: result.stage
        });
        return jsonToolResult(result);
      }
    );
  }

  if (role === 'antigravity') {
    server.registerTool(
      'gate_read_challenge',
      {
        title: 'Read Shared-Store Gate Challenge',
        description:
          'Read the active ChatGPT compatibility gate challenge from the shared local DevBridge store.',
        inputSchema: gateReadChallengeInputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async () => {
        const result = gateReadChallenge(role);
        logger.info('tool_gate_read_challenge_executed', {
          role,
          ok: result.ok,
          stage: result.stage
        });
        return jsonToolResult(result);
      }
    );

    server.registerTool(
      'gate_write_response',
      {
        title: 'Write Shared-Store Gate Response',
        description:
          'Verify the active ChatGPT gate challenge and atomically write a random Antigravity response challenge.',
        inputSchema: gateWriteResponseInputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) => {
        const result = gateWriteResponse(role, args);
        logger.info('tool_gate_write_response_executed', {
          role,
          ok: result.ok,
          stage: result.stage
        });
        return jsonToolResult(result);
      }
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

