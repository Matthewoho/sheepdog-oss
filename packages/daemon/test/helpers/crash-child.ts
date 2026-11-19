import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startDaemon, type PersistenceHooks } from '../../dist/index.js';

interface CrashChildConfig {
  readonly dataDir: string;
  readonly hookName?:
    | 'onEventsHalfWritten'
    | 'onBeforeCommit'
    | 'onAfterCommitBeforeReply'
    | 'onAfterCommitBeforeQueueUnlink'
    | 'onSnapshotHalfWritten'
    | 'onAfterBodyWriteBeforeCommit'
    | 'onAfterEventCommitBeforeBodyDelete';
  readonly throwOnPostCommitEvolve?: boolean;
  readonly holdLockOnlyMs?: number;
  readonly skipCount?: number;
  readonly tickIntervalMs?: number;
  readonly queuePollIntervalMs?: number;
  readonly snapshotEveryEvents?: number;
  readonly bodyRetentionMs?: number;
  readonly bodyRetentionIntervalMs?: number;
  readonly clockSequence?: readonly number[];
  readonly maxConsecutiveStorageFailures?: number;
}

const rawArg = process.argv[2];
if (rawArg === undefined) {
  process.stderr.write(`${JSON.stringify({ event: 'crash_child_error', error: 'missing config arg' })}\n`);
  process.exit(2);
}

const config = JSON.parse(rawArg) as CrashChildConfig;

let remainingSkips = config.skipCount ?? 0;
const maybeKill = (): void => {
  if (remainingSkips > 0) {
    remainingSkips -= 1;
    return;
  }
  process.kill(process.pid, 'SIGKILL');
};

const hooks: PersistenceHooks = {
  ...(config.hookName === 'onEventsHalfWritten' ? { onEventsHalfWritten: maybeKill } : {}),
  ...(config.hookName === 'onBeforeCommit' ? { onBeforeCommit: maybeKill } : {}),
  ...(config.hookName === 'onAfterCommitBeforeReply' ? { onAfterCommitBeforeReply: maybeKill } : {}),
  ...(config.hookName === 'onAfterCommitBeforeQueueUnlink'
    ? { onAfterCommitBeforeQueueUnlink: maybeKill }
    : {}),
  ...(config.hookName === 'onSnapshotHalfWritten' ? { onSnapshotHalfWritten: maybeKill } : {}),
  ...(config.hookName === 'onAfterBodyWriteBeforeCommit'
    ? { onAfterBodyWriteBeforeCommit: maybeKill }
    : {}),
  ...(config.hookName === 'onAfterEventCommitBeforeBodyDelete'
    ? { onAfterEventCommitBeforeBodyDelete: maybeKill }
    : {}),
  ...(config.throwOnPostCommitEvolve === true
    ? {
        onBeforePostCommitEvolve(seq: number) {
          throw new Error(`simulated post-commit evolve failure at seq ${String(seq)}`);
        },
      }
    : {}),
};

let clockIdx = 0;
const clock =
  config.clockSequence !== undefined && config.clockSequence.length > 0
    ? (): number => {
        const seq = config.clockSequence ?? [];
        const val = seq[Math.min(clockIdx, seq.length - 1)] ?? Date.now();
        clockIdx += 1;
        return val;
      }
    : undefined;

async function main(): Promise<void> {
  if (config.holdLockOnlyMs !== undefined) {
    const lockPath = join(config.dataDir, 'writer.lock');
    const db = new DatabaseSync(lockPath);
    if (existsSync(lockPath)) {
      chmodSync(lockPath, 0o600);
    }
    db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    db.exec(
      `CREATE TABLE IF NOT EXISTS holder (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         pid INTEGER NOT NULL,
         started_at INTEGER NOT NULL
       ) STRICT;`,
    );
    db.prepare('INSERT OR REPLACE INTO holder (id, pid, started_at) VALUES (1, ?, ?)').run(
      process.pid,
      Date.now(),
    );
    db.exec('COMMIT;');
    process.stderr.write(`${JSON.stringify({ event: 'lock_held', pid: process.pid })}\n`);
    await new Promise<void>((resolveHold) => {
      setTimeout(() => {
        resolveHold();
      }, config.holdLockOnlyMs);
    });
    db.close();
    process.kill(process.pid, 'SIGKILL');
    return;
  }

  const daemon = await startDaemon({
    dataDir: config.dataDir,
    ...(clock !== undefined ? { clock } : {}),
    ...(config.tickIntervalMs !== undefined ? { tickIntervalMs: config.tickIntervalMs } : {}),
    ...(config.queuePollIntervalMs !== undefined
      ? { queuePollIntervalMs: config.queuePollIntervalMs }
      : {}),
    ...(config.snapshotEveryEvents !== undefined
      ? { snapshotEveryEvents: config.snapshotEveryEvents }
      : {}),
    ...(config.bodyRetentionMs !== undefined ? { bodyRetentionMs: config.bodyRetentionMs } : {}),
    ...(config.bodyRetentionIntervalMs !== undefined
      ? { bodyRetentionIntervalMs: config.bodyRetentionIntervalMs }
      : {}),
    ...(config.maxConsecutiveStorageFailures !== undefined
      ? { maxConsecutiveStorageFailures: config.maxConsecutiveStorageFailures }
      : {}),
    hooks,
  });

  await new Promise<void>((resolveExit) => {
    const onSig = (): void => {
      process.removeListener('SIGINT', onSig);
      process.removeListener('SIGTERM', onSig);
      void daemon.stop().then(() => resolveExit());
    };
    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
  });
}

void main().catch((err: unknown) => {
  process.stderr.write(
    `${JSON.stringify({
      event: 'crash_child_fatal',
      error: err instanceof Error ? err.message : String(err),
    })}\n`,
  );
  process.exit(1);
});
