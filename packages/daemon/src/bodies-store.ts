import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '@sheepdog/store';
import {
  ensureDir0700,
  ensureFile0600IfExists,
  readRequiredIntCol,
  readRequiredStrCol,
  type SQLRow,
} from './bodies-sql-helpers.js';

export interface StoredSignalBody {
  readonly signalId: string;
  readonly rev: number;
  readonly body: string;
  readonly storedAt: number;
  readonly sentAt: number;
}

export interface SignalBodyRowMeta {
  readonly signalId: string;
  readonly rev: number;
  readonly sentAt: number;
}

export type BodiesBusyRetryCallback = (attempt: number, errorMessage: string) => void;

export class BodiesStoreAbortError extends Error {
  readonly code = 'BODIES_ABORTED';

  constructor(message = 'BodiesStore operation aborted') {
    super(message);
    this.name = 'BodiesStoreAbortError';
  }
}

export interface OpenBodiesStoreOptions {
  readonly startupBusyTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onBusyRetry?: BodiesBusyRetryCallback;
}

export interface BodiesStore {
  readonly dbPath: string;
  existsOnDisk(): boolean;
  ensureInitialized(options?: OpenBodiesStoreOptions): Promise<void>;
  insertBody(
    entry: StoredSignalBody,
    onBusyRetry?: BodiesBusyRetryCallback,
    signal?: AbortSignal,
  ): Promise<void>;
  getBody(signalId: string, rev: number): StoredSignalBody | undefined;
  deleteRevision(
    signalId: string,
    rev: number,
    onBusyRetry?: BodiesBusyRetryCallback,
    signal?: AbortSignal,
  ): Promise<void>;
  deleteSignal(
    signalId: string,
    onBusyRetry?: BodiesBusyRetryCallback,
    signal?: AbortSignal,
  ): Promise<number>;
  deleteExpiredBefore(
    beforeMs: number,
    onBusyRetry?: BodiesBusyRetryCallback,
    signal?: AbortSignal,
  ): Promise<number>;
  listAllMeta(): SignalBodyRowMeta[];
  close(): void;
}

export interface ReadOnlyBodiesRow {
  readonly signalId: string;
  readonly rev: number;
  readonly sentAt: number;
  readonly bodyHash: string;
}

export interface ReadOnlyBodiesReader {
  forEachRow(cb: (row: ReadOnlyBodiesRow) => void): void;
  close(): void;
}

const BODIES_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS bodies (
    signal_id TEXT NOT NULL,
    rev INTEGER NOT NULL,
    body TEXT NOT NULL,
    stored_at INTEGER NOT NULL,
    sent_at INTEGER NOT NULL,
    PRIMARY KEY (signal_id, rev)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_bodies_sent_at ON bodies (sent_at);
`;

function ensureBodiesDbFiles0600(dbPath: string): void {
  ensureFile0600IfExists(dbPath);
  ensureFile0600IfExists(`${dbPath}-journal`);
}

function isSqliteBusyError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  const errcode = 'errcode' in err ? err.errcode : undefined;
  if (errcode === 5 || errcode === 6 || errcode === 261) {
    return true;
  }
  const code = 'code' in err ? err.code : undefined;
  const msg = err instanceof Error ? err.message : '';
  if (code === 'SQLITE_BUSY') {
    return true;
  }
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(new BodiesStoreAbortError());
  }
  return new Promise((resolveSleep, rejectSleep) => {
    let settled = false;
    const finish = (aborted: boolean): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (aborted) {
          rejectSleep(new BodiesStoreAbortError());
        } else {
          resolveSleep();
        }
      }
    };
    const onAbort = (): void => {
      finish(true);
    };
    const timer = setTimeout(() => finish(false), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function withExclusiveWriteTxn<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN EXCLUSIVE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors when BEGIN EXCLUSIVE itself failed with SQLITE_BUSY
    }
    throw err;
  }
}

function withReadTxn<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN DEFERRED');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

interface PreparedBodiesDb {
  readonly db: DatabaseSync;
  readonly insertStmt: ReturnType<DatabaseSync['prepare']>;
  readonly getStmt: ReturnType<DatabaseSync['prepare']>;
  readonly deleteRevStmt: ReturnType<DatabaseSync['prepare']>;
  readonly deleteSignalStmt: ReturnType<DatabaseSync['prepare']>;
  readonly deleteExpiredStmt: ReturnType<DatabaseSync['prepare']>;
  readonly selectMetaPageStmt: ReturnType<DatabaseSync['prepare']>;
}

function openWritableBodiesDb(
  dataDir: string,
  dbPath: string,
  initialBusyTimeoutMs = 50,
): PreparedBodiesDb {
  ensureDir0700(dataDir);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${String(initialBusyTimeoutMs)};`);
    const modeRow = db.prepare('PRAGMA journal_mode = DELETE').get();
    const mode =
      modeRow !== undefined && Object.hasOwn(modeRow, 'journal_mode')
        ? modeRow.journal_mode
        : undefined;
    if (mode !== 'delete') {
      throw new Error(`Failed to set DELETE journal mode for bodies.db (got '${String(mode)}')`);
    }
    db.exec('PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 50;');
    withExclusiveWriteTxn(db, () => {
      db.exec(BODIES_SCHEMA_DDL);
    });
    ensureBodiesDbFiles0600(dbPath);

    return {
      db,
      insertStmt: db.prepare(
        `INSERT OR REPLACE INTO bodies (signal_id, rev, body, stored_at, sent_at)
         VALUES (?, ?, ?, ?, ?)`,
      ),
      getStmt: db.prepare(
        `SELECT signal_id, rev, body, stored_at, sent_at
         FROM bodies WHERE signal_id = ? AND rev = ?`,
      ),
      deleteRevStmt: db.prepare('DELETE FROM bodies WHERE signal_id = ? AND rev = ?'),
      deleteSignalStmt: db.prepare('DELETE FROM bodies WHERE signal_id = ?'),
      deleteExpiredStmt: db.prepare('DELETE FROM bodies WHERE sent_at < ?'),
      selectMetaPageStmt: db.prepare(
        `SELECT rowid, signal_id, rev, sent_at
         FROM bodies WHERE rowid > ? ORDER BY rowid ASC LIMIT 1000`,
      ),
    };
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Opens a lazily initialized handle to `<dataDir>/bodies.db`.
 * Uses rollback journal mode (`journal_mode = DELETE`) with `secure_delete = ON` and
 * `synchronous = FULL`, and retries on `SQLITE_BUSY` until deletes commit or abort.
 */
export function openBodiesStore(dataDir: string, lazy = false): BodiesStore {
  const resolvedDir = resolve(dataDir);
  const dbPath = join(resolvedDir, 'bodies.db');
  let handle: PreparedBodiesDb | null =
    !lazy && existsSync(dbPath) ? openWritableBodiesDb(resolvedDir, dbPath, 500) : null;
  let closed = false;

  const ensureHandleAsync = async (options?: OpenBodiesStoreOptions): Promise<PreparedBodiesDb> => {
    if (closed) {
      throw new Error('BodiesStore has already been closed');
    }
    if (handle !== null) {
      return handle;
    }
    const timeoutMs = options?.startupBusyTimeoutMs ?? 10_000;
    const signal = options?.signal;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let attempt = 0;
    while (true) {
      if (signal?.aborted === true) {
        throw new BodiesStoreAbortError();
      }
      if (closed) {
        throw new Error('BodiesStore has already been closed');
      }
      if (handle !== null) {
        return handle;
      }
      try {
        handle = openWritableBodiesDb(resolvedDir, dbPath, 50);
        return handle;
      } catch (err) {
        if (isSqliteBusyError(err) && !closed && Date.now() < deadline) {
          attempt += 1;
          options?.onBusyRetry?.(attempt, err instanceof Error ? err.message : String(err));
          const remaining = Math.max(1, deadline - Date.now());
          await sleepAbortable(Math.min(remaining, Math.min(80, 15 + attempt * 5)), signal);
          continue;
        }
        throw err;
      }
    }
  };

  const runExclusiveWithBusyRetry = async <T>(
    maxAttempts: number | null,
    onBusyRetry: BodiesBusyRetryCallback | undefined,
    signal: AbortSignal | undefined,
    fn: (h: PreparedBodiesDb) => T,
  ): Promise<T> => {
    const isAborted = (): boolean => signal?.aborted === true;
    let attempt = 0;
    while (true) {
      if (isAborted()) {
        throw new BodiesStoreAbortError();
      }
      if (closed || handle === null) {
        throw new Error('BodiesStore has already been closed');
      }
      const h = handle;
      try {
        const result = withExclusiveWriteTxn(h.db, () => fn(h));
        ensureBodiesDbFiles0600(dbPath);
        return result;
      } catch (err) {
        if (
          isSqliteBusyError(err) &&
          !closed &&
          !isAborted() &&
          (maxAttempts === null || attempt < maxAttempts)
        ) {
          attempt += 1;
          onBusyRetry?.(attempt, err instanceof Error ? err.message : String(err));
          await sleepAbortable(Math.min(80, 15 + attempt * 5), signal);
          continue;
        }
        if (isAborted()) {
          throw new BodiesStoreAbortError();
        }
        throw err;
      }
    }
  };

  return {
    dbPath,

    existsOnDisk(): boolean {
      return handle !== null || existsSync(dbPath);
    },

    async ensureInitialized(options?: OpenBodiesStoreOptions): Promise<void> {
      if (existsSync(dbPath) || handle !== null) {
        await ensureHandleAsync(options);
      }
    },

    async insertBody(
      entry: StoredSignalBody,
      onBusyRetry?: BodiesBusyRetryCallback,
      signal?: AbortSignal,
    ): Promise<void> {
      await ensureHandleAsync({
        ...(onBusyRetry !== undefined ? { onBusyRetry } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      await runExclusiveWithBusyRetry(200, onBusyRetry, signal, (h) => {
        h.insertStmt.run(entry.signalId, entry.rev, entry.body, entry.storedAt, entry.sentAt);
      });
    },

    getBody(signalId: string, rev: number): StoredSignalBody | undefined {
      if (closed || handle === null) {
        return undefined;
      }
      const h = handle;
      return withReadTxn(h.db, () => {
        const row = h.getStmt.get(signalId, rev);
        if (row === undefined) {
          return undefined;
        }
        return {
          signalId: readRequiredStrCol(row, 'signal_id', 'bodies'),
          rev: readRequiredIntCol(row, 'rev', 'bodies'),
          body: readRequiredStrCol(row, 'body', 'bodies'),
          storedAt: readRequiredIntCol(row, 'stored_at', 'bodies'),
          sentAt: readRequiredIntCol(row, 'sent_at', 'bodies'),
        };
      });
    },

    async deleteRevision(
      signalId: string,
      rev: number,
      onBusyRetry?: BodiesBusyRetryCallback,
      signal?: AbortSignal,
    ): Promise<void> {
      if (closed || handle === null) {
        return;
      }
      await runExclusiveWithBusyRetry(null, onBusyRetry, signal, (h) => {
        h.deleteRevStmt.run(signalId, rev);
      });
    },

    async deleteSignal(
      signalId: string,
      onBusyRetry?: BodiesBusyRetryCallback,
      signal?: AbortSignal,
    ): Promise<number> {
      if (closed || handle === null) {
        return 0;
      }
      return runExclusiveWithBusyRetry(null, onBusyRetry, signal, (h) => {
        const res = h.deleteSignalStmt.run(signalId);
        return Number(res.changes);
      });
    },

    async deleteExpiredBefore(
      beforeMs: number,
      onBusyRetry?: BodiesBusyRetryCallback,
      signal?: AbortSignal,
    ): Promise<number> {
      if (closed || handle === null) {
        return 0;
      }
      return runExclusiveWithBusyRetry(null, onBusyRetry, signal, (h) => {
        const res = h.deleteExpiredStmt.run(beforeMs);
        return Number(res.changes);
      });
    },

    listAllMeta(): SignalBodyRowMeta[] {
      if (closed || handle === null) {
        return [];
      }
      const h = handle;
      const out: SignalBodyRowMeta[] = [];
      let cursor = 0;
      while (true) {
        const rows = withReadTxn(h.db, () => h.selectMetaPageStmt.all(cursor));
        if (rows.length === 0) {
          break;
        }
        for (const row of rows) {
          cursor = readRequiredIntCol(row, 'rowid', 'bodies');
          out.push({
            signalId: readRequiredStrCol(row, 'signal_id', 'bodies'),
            rev: readRequiredIntCol(row, 'rev', 'bodies'),
            sentAt: readRequiredIntCol(row, 'sent_at', 'bodies'),
          });
        }
      }
      return out;
    },

    close(): void {
      if (!closed) {
        closed = true;
        if (handle !== null) {
          handle.db.close();
          handle = null;
        }
      }
    },
  };
}

/**
 * Opens `<dataDir>/bodies.db` strictly read-only (`?mode=ro`, `PRAGMA query_only = ON`)
 * for `sd2d verify`, reading strictly via short per-page transactions so writers are never starved.
 */
export function openBodiesReadOnly(dataDir: string): ReadOnlyBodiesReader | null {
  const dbPath = join(resolve(dataDir), 'bodies.db');
  if (!existsSync(dbPath)) {
    return null;
  }
  const uri = `${pathToFileURL(dbPath).href}?mode=ro`;
  const db = new DatabaseSync(uri, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;');
    withReadTxn(db, () => {
      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bodies'")
        .get();
      if (tableRow === undefined) {
        throw new Error("bodies.db is missing required table 'bodies'");
      }
      const colRows = db.prepare('PRAGMA table_info(bodies)').all();
      const colNames = new Set(
        colRows.map((row: SQLRow) => readRequiredStrCol(row, 'name', 'PRAGMA table_info')),
      );
      for (const req of ['signal_id', 'rev', 'body', 'stored_at', 'sent_at']) {
        if (!colNames.has(req)) {
          throw new Error(`bodies.db is missing required column '${req}'`);
        }
      }
    });
  } catch (err) {
    db.close();
    throw err;
  }

  return {
    forEachRow(cb: (row: ReadOnlyBodiesRow) => void): void {
      const stmt = db.prepare(
        `SELECT rowid, signal_id, rev, sent_at, body
         FROM bodies WHERE rowid > ? ORDER BY rowid ASC LIMIT 500`,
      );
      let cursor = 0;
      while (true) {
        const rows = withReadTxn(db, () => stmt.all(cursor));
        if (rows.length === 0) {
          break;
        }
        for (const row of rows) {
          cursor = readRequiredIntCol(row, 'rowid', 'bodies');
          const signalId = readRequiredStrCol(row, 'signal_id', 'bodies');
          const rev = readRequiredIntCol(row, 'rev', 'bodies');
          const sentAt = readRequiredIntCol(row, 'sent_at', 'bodies');
          const body = readRequiredStrCol(row, 'body', 'bodies');
          cb({
            signalId,
            rev,
            sentAt,
            bodyHash: sha256Hex(Buffer.from(body, 'utf8')),
          });
        }
      }
    },

    close(): void {
      db.close();
    },
  };
}
