import {
  SheepdogRpcError,
  connectDaemon,
  type SheepdogConnection,
  type SignalGetResult,
} from '@sheepdog/client';
import { EMPTY_BODY_SHA256 } from '@sheepdog/kernel';
import { getDefaultCursorPath, loadCursorFile, saveCursorFile } from './cursor-store.js';
import {
  buildFallbackGoneSkeleton,
  buildFullSkeleton,
  makeRecordCommandId,
  makeRedactCommandId,
  makeReviseCommandId,
  makeSignalId,
  prepareUpsertBody,
} from './ids-and-truncate.js';
import { createIntakeLogger, type IntakeLogger } from './logger.js';
import {
  FatalSourceContractError,
  type Cursor,
  type IntakeHooks,
  type SourceAdapter,
  type SourcePollResult,
  type SourceRecord,
} from './types.js';

export interface RunIntakeOptions {
  readonly dataDir: string;
  readonly token: string;
  readonly adapter: SourceAdapter;
  readonly cursorPath?: string;
  readonly once?: boolean;
  readonly pollIntervalMs?: number;
  readonly daemonRetryBaseMs?: number;
  readonly daemonRetryMaxMs?: number;
  readonly sourceRetryBaseMs?: number;
  readonly sourceRetryMaxMs?: number;
  readonly signal?: AbortSignal;
  readonly hooks?: IntakeHooks;
  readonly logSink?: (line: string) => void;
}

export interface RunIntakeStats {
  readonly batchesProcessed: number;
  readonly recordsRecorded: number;
  readonly recordsRevised: number;
  readonly recordsRedacted: number;
  readonly recordsSkipped: number;
  readonly recordsTruncated: number;
  readonly finalCursor: Cursor | null;
}

function getErrnoCode(err: unknown): string | undefined {
  if (err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function isDaemonUnavailableError(err: unknown): boolean {
  if (err instanceof SheepdogRpcError) {
    return err.code === 'shutting_down';
  }
  const code = getErrnoCode(err);
  if (
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ENOTSOCK'
  ) {
    return true;
  }
  if (err instanceof Error) {
    return (
      err.message.includes('Unix socket connection closed') ||
      err.message.includes('Connection is closed') ||
      err.message.includes('Premature close')
    );
  }
  return false;
}

function isAborted(sig: AbortSignal | undefined): boolean {
  return sig?.aborted === true;
}

function sleepAbortable(ms: number, abortSignal?: AbortSignal): Promise<void> {
  if (ms <= 0 || abortSignal?.aborted === true) {
    return Promise.resolve();
  }
  return new Promise((resolveSleep) => {
    let settled = false;
    const finish = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener('abort', onAbort);
        resolveSleep();
      }
    };
    const onAbort = (): void => {
      finish();
    };
    const timer = setTimeout(finish, ms);
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function querySignalOrNull(
  conn: SheepdogConnection,
  signalId: string,
): Promise<SignalGetResult['signal'] | null> {
  try {
    const res = await conn.signalGet(signalId);
    return res.signal;
  } catch (err) {
    if (err instanceof SheepdogRpcError && err.code === 'not_found') {
      return null;
    }
    throw err;
  }
}

async function processSingleRecord(
  conn: SheepdogConnection,
  adapterName: string,
  record: SourceRecord,
): Promise<{
  readonly recorded: number;
  readonly revised: number;
  readonly redacted: number;
  readonly skipped: number;
  readonly truncated: number;
}> {
  if (record.kind === 'skip') {
    return { recorded: 0, revised: 0, redacted: 0, skipped: 1, truncated: 0 };
  }

  const signalId = makeSignalId(adapterName, record.sourceId);
  const existing = await querySignalOrNull(conn, signalId);

  if (record.kind === 'upsert') {
    const skeletonBase =
      record.skeleton.source === adapterName && record.skeleton.sourceId === record.sourceId
        ? record.skeleton
        : { ...record.skeleton, source: adapterName, sourceId: record.sourceId };
    const prepared = prepareUpsertBody(signalId, skeletonBase, record.body);

    if (existing === null) {
      const fullSkeleton = buildFullSkeleton(
        signalId,
        skeletonBase,
        prepared.bodyHash,
        prepared.bodyBytes,
      );
      const res = await conn.signalIngest(
        {
          id: makeRecordCommandId(signalId),
          type: 'signal.record',
          actor: 'system',
          payload: { skeleton: fullSkeleton },
        },
        prepared.body,
      );
      if (res.outcome === 'rejected') {
        throw new Error(
          `signal.record for '${signalId}' rejected (${res.rejection.code}): ${res.rejection.message}`,
        );
      }
      return {
        recorded: 1,
        revised: 0,
        redacted: 0,
        skipped: 0,
        truncated: prepared.truncated ? 1 : 0,
      };
    }

    if (existing.redacted || existing.bodyHash === prepared.bodyHash) {
      return {
        recorded: 0,
        revised: 0,
        redacted: 0,
        skipped: 0,
        truncated: prepared.truncated ? 1 : 0,
      };
    }

    const reviseRes = await conn.signalIngest(
      {
        id: makeReviseCommandId(signalId, existing.rev, prepared.bodyHash),
        type: 'signal.revise',
        actor: 'system',
        expectedRev: existing.rev,
        payload: {
          signalId,
          bodyHash: prepared.bodyHash,
          bodyBytes: prepared.bodyBytes,
        },
      },
      prepared.body,
    );
    if (reviseRes.outcome === 'rejected') {
      throw new Error(
        `signal.revise for '${signalId}' rejected (${reviseRes.rejection.code}): ${reviseRes.rejection.message}`,
      );
    }
    const verifiedAfterRevise = await querySignalOrNull(conn, signalId);
    if (
      verifiedAfterRevise === null ||
      (!verifiedAfterRevise.redacted && verifiedAfterRevise.bodyHash !== prepared.bodyHash)
    ) {
      throw new Error(
        `signal.revise post-accept verification failed for '${signalId}': expected bodyHash '${prepared.bodyHash}', got '${verifiedAfterRevise?.bodyHash ?? 'missing'}'`,
      );
    }
    return {
      recorded: 0,
      revised: 1,
      redacted: 0,
      skipped: 0,
      truncated: prepared.truncated ? 1 : 0,
    };
  }

  // record.kind === 'gone'
  if (existing === null) {
    const goneBase = record.skeleton ?? buildFallbackGoneSkeleton(adapterName, record.sourceId);
    const fullSkeleton = buildFullSkeleton(signalId, goneBase, EMPTY_BODY_SHA256, 0);
    const recRes = await conn.signalIngest(
      {
        id: makeRecordCommandId(signalId),
        type: 'signal.record',
        actor: 'system',
        payload: { skeleton: fullSkeleton },
      },
      '',
    );
    if (recRes.outcome === 'rejected') {
      throw new Error(
        `signal.record (empty before redact) for '${signalId}' rejected (${recRes.rejection.code}): ${recRes.rejection.message}`,
      );
    }

    const redRes = await conn.submit({
      id: makeRedactCommandId(signalId),
      type: 'signal.redact',
      actor: 'system',
      payload: { signalId, reason: 'recalled_at_source' },
    });
    if (redRes.outcome === 'rejected') {
      throw new Error(
        `signal.redact for '${signalId}' rejected (${redRes.rejection.code}): ${redRes.rejection.message}`,
      );
    }
    return { recorded: 1, revised: 0, redacted: 1, skipped: 0, truncated: 0 };
  }

  if (existing.redacted) {
    return { recorded: 0, revised: 0, redacted: 0, skipped: 0, truncated: 0 };
  }

  const redRes = await conn.submit({
    id: makeRedactCommandId(signalId),
    type: 'signal.redact',
    actor: 'system',
    payload: { signalId, reason: 'recalled_at_source' },
  });
  if (redRes.outcome === 'rejected') {
    throw new Error(
      `signal.redact for '${signalId}' rejected (${redRes.rejection.code}): ${redRes.rejection.message}`,
    );
  }
  return { recorded: 0, revised: 0, redacted: 1, skipped: 0, truncated: 0 };
}

/**
 * Runs the source follow loop against `@sheepdog/daemon`.
 * Never writes signal commands to `<dataDir>/queue/` when daemon is unreachable,
 * never emits `signal.redact` when polling the source fails, and only advances the
 * cursor after every record in a polled batch completes.
 */
export async function runIntake(options: RunIntakeOptions): Promise<RunIntakeStats> {
  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new Error('dataDir is required and has no default');
  }
  if (typeof options.token !== 'string' || options.token.trim().length === 0) {
    throw new Error('token is required');
  }

  const logger: IntakeLogger = createIntakeLogger({
    getSecrets: () => [options.token],
    ...(options.logSink !== undefined ? { sink: options.logSink } : {}),
  });

  const once = options.once === true;
  const pollIntervalMs = options.pollIntervalMs ?? 3000;
  const daemonRetryBaseMs = options.daemonRetryBaseMs ?? 100;
  const daemonRetryMaxMs = options.daemonRetryMaxMs ?? 2000;
  const sourceRetryBaseMs = options.sourceRetryBaseMs ?? 100;
  const sourceRetryMaxMs = options.sourceRetryMaxMs ?? 2000;
  const cursorPath = options.cursorPath ?? getDefaultCursorPath(options.dataDir, options.adapter.name);

  let cursor = loadCursorFile(cursorPath, (reason) => {
    logger.warn('cursor_ignored', { source: options.adapter.name, reason });
  });

  let connection: SheepdogConnection | null = null;
  let daemonBackoffMs = daemonRetryBaseMs;
  let sourceBackoffMs = sourceRetryBaseMs;
  let consecutiveDaemonErrors = 0;
  let consecutiveSourceErrors = 0;
  const shouldLogFailure = (consecutiveCount: number): boolean =>
    consecutiveCount <= 5 || consecutiveCount % 30 === 0;

  let batchesProcessed = 0;
  let recordsRecorded = 0;
  let recordsRevised = 0;
  let recordsRedacted = 0;
  let recordsSkipped = 0;
  let recordsTruncated = 0;

  const closeConnection = async (): Promise<void> => {
    if (connection !== null) {
      const c = connection;
      connection = null;
      await c.close().catch(() => undefined);
    }
  };

  try {
    while (!isAborted(options.signal)) {
      if (connection === null) {
        try {
          const connected = await connectDaemon({
            dataDir: options.dataDir,
            token: options.token,
          });
          connection = connected.connection;
          daemonBackoffMs = daemonRetryBaseMs;
          consecutiveDaemonErrors = 0;
        } catch (err) {
          if (isDaemonUnavailableError(err)) {
            consecutiveDaemonErrors += 1;
            if (shouldLogFailure(consecutiveDaemonErrors)) {
              logger.warn('daemon_unavailable', {
                source: options.adapter.name,
                error: err instanceof Error ? err.message : String(err),
                retryMs: daemonBackoffMs,
                consecutiveFailures: consecutiveDaemonErrors,
              });
            }
            if (once) {
              throw err;
            }
            await sleepAbortable(daemonBackoffMs, options.signal);
            daemonBackoffMs = Math.min(daemonRetryMaxMs, daemonBackoffMs * 2);
            continue;
          }
          throw err;
        }
      }

      let batch: SourcePollResult;
      try {
        batch = await options.adapter.poll(cursor);
        sourceBackoffMs = sourceRetryBaseMs;
        consecutiveSourceErrors = 0;
      } catch (err) {
        if (err instanceof FatalSourceContractError) {
          logger.error('fatal_source_error', {
            source: options.adapter.name,
            error: err.message,
          });
          throw err;
        }
        consecutiveSourceErrors += 1;
        if (shouldLogFailure(consecutiveSourceErrors)) {
          logger.warn('source_poll_failed', {
            source: options.adapter.name,
            error: err instanceof Error ? err.message : String(err),
            retryMs: sourceBackoffMs,
            consecutiveFailures: consecutiveSourceErrors,
          });
        }
        if (once) {
          throw err;
        }
        await sleepAbortable(sourceBackoffMs, options.signal);
        sourceBackoffMs = Math.min(sourceRetryMaxMs, sourceBackoffMs * 2);
        continue;
      }

      try {
        const halfIndex =
          batch.records.length >= 2 ? Math.floor(batch.records.length / 2) - 1 : -1;
        let halfFired = false;

        let batchRecorded = 0;
        let batchRevised = 0;
        let batchRedacted = 0;
        let batchSkipped = 0;
        let batchTruncated = 0;

        for (let i = 0; i < batch.records.length; i += 1) {
          if (isAborted(options.signal)) {
            break;
          }
          const rec = batch.records[i];
          if (rec === undefined) {
            continue;
          }
          const counts = await processSingleRecord(connection, options.adapter.name, rec);
          batchRecorded += counts.recorded;
          batchRevised += counts.revised;
          batchRedacted += counts.redacted;
          batchSkipped += counts.skipped;
          batchTruncated += counts.truncated;

          if (!halfFired && halfIndex >= 0 && i === halfIndex) {
            halfFired = true;
            await options.hooks?.onBatchHalfProcessed?.();
          }
        }

        if (isAborted(options.signal)) {
          break;
        }

        await options.hooks?.onBeforeCursorSave?.();
        if (isAborted(options.signal)) {
          break;
        }
        saveCursorFile(cursorPath, batch.next);
        cursor = batch.next;

        batchesProcessed += 1;
        recordsRecorded += batchRecorded;
        recordsRevised += batchRevised;
        recordsRedacted += batchRedacted;
        recordsSkipped += batchSkipped;
        recordsTruncated += batchTruncated;

        if (once) {
          if (batch.hasMore === false || (batch.hasMore === undefined && batch.records.length === 0)) {
            break;
          }
          continue;
        }

        if (batch.records.length === 0 || batch.hasMore === false) {
          await sleepAbortable(pollIntervalMs, options.signal);
        }
      } catch (err) {
        if (isDaemonUnavailableError(err)) {
          consecutiveDaemonErrors += 1;
          if (shouldLogFailure(consecutiveDaemonErrors)) {
            logger.warn('daemon_disconnected_mid_batch', {
              source: options.adapter.name,
              error: err instanceof Error ? err.message : String(err),
              retryMs: daemonBackoffMs,
              consecutiveFailures: consecutiveDaemonErrors,
            });
          }
          await closeConnection();
          if (once) {
            throw err;
          }
          await sleepAbortable(daemonBackoffMs, options.signal);
          daemonBackoffMs = Math.min(daemonRetryMaxMs, daemonBackoffMs * 2);
          continue;
        }
        throw err;
      }
    }
  } finally {
    await closeConnection();
  }

  return {
    batchesProcessed,
    recordsRecorded,
    recordsRevised,
    recordsRedacted,
    recordsSkipped,
    recordsTruncated,
    finalCursor: cursor,
  };
}
