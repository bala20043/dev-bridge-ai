export const SERVICE_NAME = 'devbridge-mcp-test';
export const SERVICE_VERSION = '0.2.0';

export const SUPPORTED_ROLES = ['chatgpt', 'antigravity'] as const;
export type DevBridgeRole = (typeof SUPPORTED_ROLES)[number];

export function isValidRole(value: unknown): value is DevBridgeRole {
  return typeof value === 'string' && (SUPPORTED_ROLES as readonly string[]).includes(value);
}

export function parseServerCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env
): { role: DevBridgeRole } {
  let rawRole: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--role' || arg === '-r') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --role flag. Expected "chatgpt" or "antigravity".');
      }
      rawRole = next;
      i += 1;
    } else if (arg.startsWith('--role=')) {
      rawRole = arg.slice('--role='.length);
    } else {
      throw new Error(`Unexpected CLI argument "${arg}". Supported usage: --role chatgpt|antigravity`);
    }
  }

  if (rawRole === undefined) {
    rawRole = env.DEVBRIDGE_ROLE;
  }

  if (!rawRole) {
    throw new Error('Missing role configuration. Specify --role chatgpt or --role antigravity.');
  }

  const normalized = rawRole.trim().toLowerCase();
  if (!isValidRole(normalized)) {
    throw new Error(
      `Invalid role "${rawRole}". Allowed roles are: ${SUPPORTED_ROLES.join(', ')}.`
    );
  }

  return { role: normalized };
}

