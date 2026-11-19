import { randomInt, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const WriterInfoSchema = z
  .object({
    pid: z.number().int().positive(),
    startedAt: z.number().int().nonnegative(),
  })
  .strict();

export interface WriterLockHandle {
  readonly lockPath: string;
  readonly infoPath: string;
  readonly pid: number;
  readonly startedAt: number;
  release(): void;
}

export interface AcquireWriterLockOptions {
  readonly maxWaitMs?: number;
  readonly probeSocketAlive?: () => Promise<boolean>;
}

/** Raised when another daemon process already holds the exclusive writer lock on `dataDir`. */
export class WriterLockBusyError extends Error {
  readonly holderPid: number | null;
  readonly holderStartedAt: number | null;

  constructor(dataDir: string, holderPid: number | null, holderStartedAt: number | null) {
    const holderDesc =
      holderPid !== null
        ? `: held by pid=${String(holderPid)}${holderStartedAt !== null ? `, startedAt=${String(holderStartedAt)}` : ''}`
        : '';
    super(`Writer lock busy on '${dataDir}'${holderDesc}`);
    this.name = 'WriterLockBusyError';
    this.holderPid = holderPid;
    this.holderStartedAt = holderStartedAt;
  }
}

/** Checks whether an OS process with `pid` currently exists. */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err !== null && typeof err === 'object' && 'code' in err && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stats = statSync(dirPath);
  if (!stats.isDirectory()) {
    throw new Error(`Path '${dirPath}' exists and is not a directory`);
  }
  if ((stats.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

function chmod0600IfExists(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore transient file disappearance
  }
}

function readLiveHolderInfo(infoPath: string): { pid: number | null; startedAt: number | null } {
  if (!existsSync(infoPath)) {
    return { pid: null, startedAt: null };
  }
  try {
    const raw: unknown = JSON.parse(readFileSync(infoPath, 'utf8'));
    const parsed = WriterInfoSchema.safeParse(raw);
    if (!parsed.success) {
      return { pid: null, startedAt: null };
    }
    if (parsed.data.pid === process.pid || !isProcessAlive(parsed.data.pid)) {
      return { pid: null, startedAt: null };
    }
    return { pid: parsed.data.pid, startedAt: parsed.data.startedAt };
  } catch {
    return { pid: null, startedAt: null };
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

function tryAcquireOnce(
  resolvedDir: string,
  lockPath: string,
  infoPath: string,
  now: number,
): WriterLockHandle | null {
  const db = new DatabaseSync(lockPath);
  let acquired = false;
  try {
    chmod0600IfExists(lockPath);
    db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE;');
    try {
      db.exec('BEGIN EXCLUSIVE;');
    } catch {
      return null;
    }

    db.exec(
      `CREATE TABLE IF NOT EXISTS holder (
         id INTEGER PRIMARY KEY CHECK (id = 1),
         pid INTEGER NOT NULL,
         started_at INTEGER NOT NULL
       ) STRICT;`,
    );
    db.prepare('INSERT OR REPLACE INTO holder (id, pid, started_at) VALUES (1, ?, ?)').run(
      process.pid,
      now,
    );
    db.exec('COMMIT;');
    chmod0600IfExists(lockPath);
    chmod0600IfExists(`${lockPath}-journal`);
    acquired = true;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback errors
    }
    throw err;
  } finally {
    if (!acquired) {
      try {
        db.close();
      } catch {
        // ignore close errors
      }
    }
  }

  const tmpInfoPath = join(resolvedDir, `writer.info.tmp.${String(process.pid)}.${randomUUID()}`);
  try {
    writeFileSync(
      tmpInfoPath,
      `${JSON.stringify({ pid: process.pid, startedAt: now })}\n`,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' },
    );
    chmodSync(tmpInfoPath, 0o600);
    renameSync(tmpInfoPath, infoPath);
    chmodSync(infoPath, 0o600);
    for (const entry of readdirSync(resolvedDir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        (entry.name.startsWith('writer.info.tmp.') || entry.name.startsWith('.writer.info.'))
      ) {
        rmSync(join(resolvedDir, entry.name), { force: true });
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpInfoPath);
    } catch {
      // ignore cleanup errors
    }
    try {
      db.close();
    } catch {
      // ignore close errors
    }
    throw err;
  }

  let released = false;
  return {
    lockPath,
    infoPath,
    pid: process.pid,
    startedAt: now,
    release(): void {
      if (released) {
        return;
      }
      released = true;
      try {
        rmSync(infoPath, { force: true });
      } finally {
        db.close();
      }
    },
  };
}

/**
 * Acquires an OS-backed exclusive writer lock on `<dataDir>/writer.lock` via SQLite
 * `PRAGMA locking_mode = EXCLUSIVE` (`fcntl(F_SETLK, F_WRLCK)`). The kernel automatically
 * releases the lock fd when the holding process dies, including on `SIGKILL`.
 * Retries with random jitter on contention so simultaneous startups produce exactly one winner.
 */
export async function acquireWriterLock(
  dataDir: string,
  now: number,
  options?: AcquireWriterLockOptions,
): Promise<WriterLockHandle> {
  const resolvedDir = resolve(dataDir);
  ensureDir0700(resolvedDir);
  const lockPath = join(resolvedDir, 'writer.lock');
  const infoPath = join(resolvedDir, 'writer.info');
  const maxWaitMs = Math.max(0, options?.maxWaitMs ?? 2500);
  const startMs = performance.now();

  let attempt = 0;
  while (true) {
    const handle = tryAcquireOnce(resolvedDir, lockPath, infoPath, now);
    if (handle !== null) {
      return handle;
    }

    const live = readLiveHolderInfo(infoPath);
    if (attempt >= 1 && live.pid !== null) {
      if (options?.probeSocketAlive === undefined) {
        throw new WriterLockBusyError(resolvedDir, live.pid, live.startedAt);
      }
      const sockAlive = await options.probeSocketAlive();
      if (sockAlive) {
        throw new WriterLockBusyError(resolvedDir, live.pid, live.startedAt);
      }
    }

    const elapsedMs = performance.now() - startMs;
    const remainingMs = maxWaitMs - elapsedMs;
    if (remainingMs <= 0) {
      const finalLive = readLiveHolderInfo(infoPath);
      throw new WriterLockBusyError(resolvedDir, finalLive.pid, finalLive.startedAt);
    }

    const backoffMs = Math.min(randomInt(15, 65), Math.max(1, Math.floor(remainingMs)));
    attempt += 1;
    await sleepMs(backoffMs);
  }
}
