export type LogLevel = 'info' | 'warn' | 'error';

export interface JsonLogger {
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
}

const SENSITIVE_KEY_PATTERN = /token|secret|authorization|credential|^(?:raw_?)?body$/i;

function scrubString(input: string, secrets: readonly string[]): string {
  let out = input;
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function sanitizeValue(value: unknown, secrets: readonly string[], depth: number): unknown {
  if (depth > 8) {
    return '[TRUNCATED]';
  }
  if (typeof value === 'string') {
    return scrubString(value, secrets);
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'undefined'
  ) {
    return value;
  }
  if (value instanceof Error) {
    return scrubString(value.message, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, secrets, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeValue(v, secrets, depth + 1);
      }
    }
    return out;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol') {
    return value.toString();
  }
  return '[UNSERIALIZABLE]';
}

/** Creates a single-line JSON logger writing to `stderr` while redacting credentials. */
export function createStderrLogger(options?: {
  readonly clock?: () => number;
  readonly getSecrets?: () => readonly string[];
  readonly sink?: (line: string) => void;
}): JsonLogger {
  const clock = options?.clock ?? (() => Date.now());
  const getSecrets = options?.getSecrets ?? (() => []);
  const sink = options?.sink ?? ((line: string) => {
    process.stderr.write(`${line}\n`);
  });

  const emit = (level: LogLevel, event: string, fields?: Readonly<Record<string, unknown>>): void => {
    const secrets = getSecrets();
    const record: Record<string, unknown> = {
      ts: clock(),
      level,
      event,
      pid: process.pid,
    };
    if (fields !== undefined) {
      for (const [k, v] of Object.entries(fields)) {
        if (k === 'ts' || k === 'level' || k === 'event' || k === 'pid') {
          continue;
        }
        record[k] = SENSITIVE_KEY_PATTERN.test(k)
          ? '[REDACTED]'
          : sanitizeValue(v, secrets, 0);
      }
    }
    sink(JSON.stringify(record));
  };

  return {
    info(event, fields) {
      emit('info', event, fields);
    },
    warn(event, fields) {
      emit('warn', event, fields);
    },
    error(event, fields) {
      emit('error', event, fields);
    },
  };
}
