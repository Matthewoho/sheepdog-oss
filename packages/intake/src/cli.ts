import { parseArgs } from 'node:util';
import { runIntake } from './follow.js';
import { createIntakeLogger } from './logger.js';
import { generateReconciliationReport } from './report.js';
import type { SourceAdapter } from './types.js';

export interface AdapterFactoryOptions {
  readonly slowScanIntervalMs?: number;
}

export type AdapterFactory = (sourcePath: string, options?: AdapterFactoryOptions) => SourceAdapter;

export type SourceAdapterRegistry = Readonly<Record<string, AdapterFactory>>;

function getStringOption(
  values: Readonly<Record<string, string | boolean | ReadonlyArray<string | boolean> | undefined>>,
  name: string,
): string | undefined {
  const val = Object.hasOwn(values, name) ? values[name] : undefined;
  return typeof val === 'string' ? val : undefined;
}

function getBooleanOption(
  values: Readonly<Record<string, string | boolean | ReadonlyArray<string | boolean> | undefined>>,
  name: string,
): boolean {
  const val = Object.hasOwn(values, name) ? values[name] : undefined;
  return val === true;
}

function writeStdout(chunk: string): Promise<void> {
  return new Promise<void>((resolveWrite, rejectWrite) => {
    process.stdout.write(chunk, (err) => {
      if (err !== null && err !== undefined) {
        rejectWrite(err);
        return;
      }
      resolveWrite();
    });
  });
}

function requireNonEmptyOption(
  values: Readonly<Record<string, string | boolean | ReadonlyArray<string | boolean> | undefined>>,
  name: string,
): string {
  const raw = getStringOption(values, name);
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error(`--${name} is required and has no default`);
  }
  return raw;
}

function extractArgvFlagValuesToScrub(argv: readonly string[]): string[] {
  const secrets: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    const eqMatch = /^--(?:token|secret|credential)=(.+)$/i.exec(arg);
    if (eqMatch?.[1] !== undefined) {
      secrets.push(eqMatch[1]);
    } else if (/^--(?:token|secret|credential)$/i.test(arg)) {
      const next = argv[i + 1];
      if (next !== undefined) {
        secrets.push(next);
      }
    }
  }
  return secrets;
}

function parseOptionalPositiveIntFlag(
  raw: string | undefined,
  name: string,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`--${name} must be a positive safe integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`--${name} must be a positive safe integer`);
  }
  return n;
}

/**
 * Shared CLI entrypoint for `sd2-intake` subcommands (`run`, `report`).
 * Reads credential strictly from `env.SD2_TOKEN`; rejects `--token` CLI flags.
 */
export async function runIntakeCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  registry: SourceAdapterRegistry,
): Promise<number> {
  const envToken = Object.hasOwn(env, 'SD2_TOKEN') ? env['SD2_TOKEN'] : undefined;
  const scrubList = [
    ...(typeof envToken === 'string' && envToken.length > 0 ? [envToken] : []),
    ...extractArgvFlagValuesToScrub(argv),
  ];
  const logger = createIntakeLogger({ getSecrets: () => scrubList });
  const sub = argv[0];

  try {
    if (sub !== 'run' && sub !== 'report') {
      throw new Error(
        'Usage: sd2-intake <run|report> --data-dir <dir> --source <name> --path <path> [--once]',
      );
    }

    if (typeof envToken !== 'string' || envToken.trim().length === 0) {
      throw new Error('SD2_TOKEN environment variable is required');
    }

    const parsed = parseArgs({
      args: argv.slice(1),
      options: {
        'data-dir': { type: 'string' },
        source: { type: 'string' },
        path: { type: 'string' },
        ...(sub === 'run'
          ? {
              once: { type: 'boolean' },
              'slow-scan-interval-ms': { type: 'string' },
            }
          : {}),
      },
      strict: true,
      allowPositionals: false,
    });

    const dataDir = requireNonEmptyOption(parsed.values, 'data-dir');
    const sourceName = requireNonEmptyOption(parsed.values, 'source');
    const sourcePath = requireNonEmptyOption(parsed.values, 'path');
    const slowScanIntervalMs =
      sub === 'run'
        ? parseOptionalPositiveIntFlag(
            getStringOption(parsed.values, 'slow-scan-interval-ms'),
            'slow-scan-interval-ms',
          )
        : undefined;

    const factory = Object.hasOwn(registry, sourceName) ? registry[sourceName] : undefined;
    if (factory === undefined) {
      throw new Error(`Unknown source adapter '${sourceName}'`);
    }
    const adapter = factory(
      sourcePath,
      slowScanIntervalMs !== undefined ? { slowScanIntervalMs } : undefined,
    );

    if (sub === 'report') {
      const report = await generateReconciliationReport({
        dataDir,
        token: envToken,
        adapter,
      });
      await writeStdout(`${JSON.stringify(report)}\n`);
      return report.ok ? 0 : 1;
    }

    const once = getBooleanOption(parsed.values, 'once');
    if (once) {
      await runIntake({
        dataDir,
        token: envToken,
        adapter,
        once: true,
      });
      return 0;
    }

    const abortController = new AbortController();
    const onSignal = (): void => {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      abortController.abort();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
      await runIntake({
        dataDir,
        token: envToken,
        adapter,
        once: false,
        signal: abortController.signal,
      });
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
    return 0;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const sanitizedMsg = rawMsg.replace(/(--[a-zA-Z0-9_-]+)=[^\s'"]+/g, '$1=[REDACTED]');
    logger.error('cli_error', {
      command: sub ?? null,
      error: sanitizedMsg,
    });
    return 1;
  }
}
