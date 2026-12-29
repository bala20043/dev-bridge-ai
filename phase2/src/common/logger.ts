const SENSITIVE_KEY_PATTERN = /(password|secret|token|apikey|api_key|authorization|cookie)/i;

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[Truncated]';
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      clean[key] = '[REDACTED]';
    } else {
      clean[key] = sanitizeValue(val, depth + 1);
    }
  }
  return clean;
}

export interface StderrLogger {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, data?: Record<string, unknown>): void;
}

export function createStderrLogger(
  component: string,
  writeFn: (line: string) => void = (line) => process.stderr.write(line)
): StderrLogger {
  const emit = (level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>) => {
    const entry = {
      timestamp: new Date().toISOString(),
      level,
      component,
      event,
      ...(data ? { data: sanitizeValue(data) } : {})
    };
    writeFn(`${JSON.stringify(entry)}\n`);
  };

  return {
    info: (event, data) => emit('info', event, data),
    warn: (event, data) => emit('warn', event, data),
    error: (event, data) => emit('error', event, data)
  };
}

