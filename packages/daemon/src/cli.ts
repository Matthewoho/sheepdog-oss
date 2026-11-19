import { parseArgs } from 'node:util';
import { startDaemon } from './daemon.js';
import { createStderrLogger } from './logger.js';
import { addToken, listPrincipals, revokeTokens } from './tokens.js';
import { verifyDataDir } from './verify.js';

function getStringOption(
  values: Readonly<Record<string, string | boolean | ReadonlyArray<string | boolean> | undefined>>,
  name: string,
): string | undefined {
  const val = Object.hasOwn(values, name) ? values[name] : undefined;
  return typeof val === 'string' ? val : undefined;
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

function requireDataDir(
  values: Readonly<Record<string, string | boolean | ReadonlyArray<string | boolean> | undefined>>,
): string {
  const dataDir = getStringOption(values, 'data-dir');
  if (dataDir === undefined || dataDir.trim().length === 0) {
    throw new Error('--data-dir <dir> is required and has no default');
  }
  return dataDir;
}

function parseOptionalIntFlag(
  raw: string | undefined,
  name: string,
  min: number,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`--${name} must be an integer >= ${String(min)}`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min) {
    throw new Error(`--${name} must be an integer >= ${String(min)}`);
  }
  return num;
}

/** Runs the `sd2d` CLI with explicit argument array and returns process exit code. */
export async function runCli(argv: readonly string[]): Promise<number> {
  const logger = createStderrLogger();
  const cmd = argv[0];
  const sub = argv[1];

  try {
    if (cmd === 'run') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          'data-dir': { type: 'string' },
          'body-retention-ms': { type: 'string' },
          'body-retention-interval-ms': { type: 'string' },
        },
        strict: true,
        allowPositionals: false,
      });
      const dataDir = requireDataDir(parsed.values);
      const bodyRetentionMs = parseOptionalIntFlag(
        getStringOption(parsed.values, 'body-retention-ms'),
        'body-retention-ms',
        0,
      );
      const bodyRetentionIntervalMs = parseOptionalIntFlag(
        getStringOption(parsed.values, 'body-retention-interval-ms'),
        'body-retention-interval-ms',
        1,
      );
      const startupAbort = new AbortController();
      let daemonRef: Awaited<ReturnType<typeof startDaemon>> | null = null;
      let stopExitCode = 0;
      let resolveExitRef: (() => void) | null = null;
      let exiting = false;

      const handleSignal = (): void => {
        if (exiting) {
          return;
        }
        exiting = true;
        process.removeListener('SIGINT', handleSignal);
        process.removeListener('SIGTERM', handleSignal);
        startupAbort.abort();
        if (daemonRef !== null) {
          void daemonRef.stop().then(
            () => resolveExitRef?.(),
            (err: unknown) => {
              logger.error('daemon_stop_error', {
                error: err instanceof Error ? err.message : String(err),
              });
              stopExitCode = 1;
              resolveExitRef?.();
            },
          );
        }
      };
      process.on('SIGINT', handleSignal);
      process.on('SIGTERM', handleSignal);

      try {
        daemonRef = await startDaemon({
          dataDir,
          signal: startupAbort.signal,
          ...(bodyRetentionMs !== undefined ? { bodyRetentionMs } : {}),
          ...(bodyRetentionIntervalMs !== undefined ? { bodyRetentionIntervalMs } : {}),
        });
      } catch (err) {
        process.removeListener('SIGINT', handleSignal);
        process.removeListener('SIGTERM', handleSignal);
        if (exiting) {
          return 0;
        }
        throw err;
      }

      if (exiting) {
        await daemonRef.stop();
        return stopExitCode;
      }

      await new Promise<void>((resolveExit) => {
        resolveExitRef = resolveExit;
      });

      return stopExitCode;
    }

    if (cmd === 'verify') {
      const parsed = parseArgs({
        args: argv.slice(1),
        options: {
          'data-dir': { type: 'string' },
        },
        strict: true,
        allowPositionals: false,
      });
      const dataDir = requireDataDir(parsed.values);
      const report = verifyDataDir(dataDir);
      const output = {
        ok: report.ok,
        seq: report.seq,
        commandCount: report.commandCount,
        snapshot: report.snapshot,
        state: report.state,
        errors: report.errors,
      };
      await writeStdout(`${JSON.stringify(output)}\n`);
      return report.ok ? 0 : 1;
    }

    if (cmd === 'token') {
      if (sub === 'add') {
        const parsed = parseArgs({
          args: argv.slice(2),
          options: {
            'data-dir': { type: 'string' },
            principal: { type: 'string' },
          },
          strict: true,
          allowPositionals: false,
        });
        const dataDir = requireDataDir(parsed.values);
        const principal = getStringOption(parsed.values, 'principal');
        if (principal === undefined || principal.trim().length === 0) {
          throw new Error('--principal <party:...|system:...> is required');
        }
        const created = addToken(dataDir, principal);
        await writeStdout(`${created.token}\n`);
        return 0;
      }

      if (sub === 'list') {
        const parsed = parseArgs({
          args: argv.slice(2),
          options: {
            'data-dir': { type: 'string' },
          },
          strict: true,
          allowPositionals: false,
        });
        const dataDir = requireDataDir(parsed.values);
        const principals = listPrincipals(dataDir);
        if (principals.length > 0) {
          await writeStdout(`${principals.join('\n')}\n`);
        }
        return 0;
      }

      if (sub === 'revoke') {
        const parsed = parseArgs({
          args: argv.slice(2),
          options: {
            'data-dir': { type: 'string' },
            principal: { type: 'string' },
          },
          strict: true,
          allowPositionals: false,
        });
        const dataDir = requireDataDir(parsed.values);
        const principal = getStringOption(parsed.values, 'principal');
        if (principal === undefined || principal.trim().length === 0) {
          throw new Error('--principal <party:...|system:...> is required');
        }
        const count = revokeTokens(dataDir, principal);
        await writeStdout(`${JSON.stringify({ revoked: count })}\n`);
        return count > 0 ? 0 : 1;
      }
    }

    throw new Error(
      'Usage: sd2d <run|verify|token add|token list|token revoke> --data-dir <dir> ...',
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const sanitizedMsg = rawMsg.replace(/(--[a-zA-Z0-9_-]+)=[^\s'"]+/g, '$1=[REDACTED]');
    logger.error('cli_error', {
      command: cmd ?? null,
      error: sanitizedMsg,
    });
    return 1;
  }
}
