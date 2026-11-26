import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  CorruptEventError,
  FormatVersionMismatchError,
  MissingDataDirError,
  StoreError,
  UnsupportedEventVersionError,
} from './errors.js';
import {
  ensureDir0700,
  ensureFile0600IfExists,
  readCol,
  readNullableIntCol,
  readNullableStrCol,
  readRequiredIntCol,
  readRequiredStrCol,
  sha256Hex,
  type SQLRow,
} from './sql-helpers.js';
import {
  STORE_FORMAT_VERSION,
  SUPPORTED_EVENT_VERSION,
  StoredEventEnvelopeSchema,
  StoredRejectionSchema,
  type AppendCommandInput,
  type EventStore,
  type OpenStoreOptions,
  type SnapshotRecord,
  type StoreConnectionPragmas,
  type StoreHead,
  type StoreMeta,
  type StoreStructuralVerification,
  type StoreVerificationSnapshot,
  type StoredCommandRecord,
  type StoredEventEnvelope,
  type StoredEventRecord,
  type WriteSnapshotInput,
} from './types.js';

const REQUIRED_TABLES = ['meta', 'commands', 'events', 'snapshot'] as const;
const APPEND_ONLY_TRIGGERS: ReadonlyArray<{
  readonly name: string;
  readonly ddl: string;
}> = [
  {
    name: 'events_no_update',
    ddl: `  CREATE TRIGGER events_no_update
    BEFORE UPDATE ON events
    BEGIN
      SELECT RAISE(ABORT, 'events table is append-only: UPDATE is forbidden');
    END;`,
  },
  {
    name: 'events_no_delete',
    ddl: `  CREATE TRIGGER events_no_delete
    BEFORE DELETE ON events
    BEGIN
      SELECT RAISE(ABORT, 'events table is append-only: DELETE is forbidden');
    END;`,
  },
  {
    name: 'commands_no_update',
    ddl: `  CREATE TRIGGER commands_no_update
    BEFORE UPDATE ON commands
    BEGIN
      SELECT RAISE(ABORT, 'commands table is append-only: UPDATE is forbidden');
    END;`,
  },
  {
    name: 'commands_no_delete',
    ddl: `  CREATE TRIGGER commands_no_delete
    BEFORE DELETE ON commands
    BEGIN
      SELECT RAISE(ABORT, 'commands table is append-only: DELETE is forbidden');
    END;`,
  },
];

const SCHEMA_DDL = `
  CREATE TABLE meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    format_version INTEGER NOT NULL,
    ledger_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE commands (
    id TEXT PRIMARY KEY,
    body_hash TEXT NOT NULL,
    body TEXT NOT NULL,
    principal TEXT NOT NULL,
    at INTEGER NOT NULL,
    queued_at INTEGER,
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected')),
    rejection TEXT,
    first_seq INTEGER,
    last_seq INTEGER
  ) STRICT;

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY,
    command_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    type TEXT NOT NULL,
    v INTEGER NOT NULL,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    body TEXT NOT NULL,
    UNIQUE (command_id, idx)
  ) STRICT;

  CREATE TABLE snapshot (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    seq INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    state_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX idx_events_command_id ON events (command_id, idx);
  CREATE INDEX idx_commands_at ON commands (at);

${APPEND_ONLY_TRIGGERS.map((trigger) => trigger.ddl).join('\n\n')}
`;

function ensureDbFiles0600(dbPath: string): void {
  ensureFile0600IfExists(dbPath);
  ensureFile0600IfExists(`${dbPath}-wal`);
  ensureFile0600IfExists(`${dbPath}-shm`);
}

function parseEventRow(row: SQLRow): StoredEventRecord {
  const seq = readRequiredIntCol(row, 'seq', 'events');
  const commandId = readRequiredStrCol(row, 'command_id', 'events');
  const idx = readRequiredIntCol(row, 'idx', 'events');
  const type = readRequiredStrCol(row, 'type', 'events');
  const v = readRequiredIntCol(row, 'v', 'events');
  const at = readRequiredIntCol(row, 'at', 'events');
  const actor = readRequiredStrCol(row, 'actor', 'events');
  const body = readRequiredStrCol(row, 'body', 'events');

  if (v !== SUPPORTED_EVENT_VERSION) {
    throw new UnsupportedEventVersionError(seq, v);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CorruptEventError(seq, `Invalid JSON: ${msg}`);
  }

  const parsed = StoredEventEnvelopeSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new CorruptEventError(
      seq,
      parsed.error.issues[0]?.message ?? 'Event failed envelope validation',
    );
  }

  if (parsed.data.v !== SUPPORTED_EVENT_VERSION) {
    throw new UnsupportedEventVersionError(seq, parsed.data.v);
  }

  if (
    parsed.data.type !== type ||
    parsed.data.at !== at ||
    parsed.data.causedBy !== commandId ||
    parsed.data.actor !== actor
  ) {
    throw new CorruptEventError(seq, 'Event row metadata columns do not match JSON body');
  }

  return {
    seq,
    commandId,
    idx,
    type,
    v,
    at,
    actor,
    body,
    event: parsed.data,
  };
}

function parseMetaRow(row: SQLRow | undefined): StoreMeta | null {
  if (row === undefined) {
    return null;
  }
  const formatVersion = readRequiredIntCol(row, 'format_version', 'meta');
  const ledgerId = readRequiredStrCol(row, 'ledger_id', 'meta');
  const createdAt = readRequiredIntCol(row, 'created_at', 'meta');
  return { formatVersion, ledgerId, createdAt };
}

function parseCommandRow(
  row: SQLRow,
  events: readonly StoredEventRecord[],
): StoredCommandRecord {
  const id = readRequiredStrCol(row, 'id', 'commands');
  const bodyHash = readRequiredStrCol(row, 'body_hash', 'commands');
  const body = readRequiredStrCol(row, 'body', 'commands');
  const principal = readRequiredStrCol(row, 'principal', 'commands');
  const at = readRequiredIntCol(row, 'at', 'commands');
  const queuedAt = readNullableIntCol(row, 'queued_at', 'commands');
  const outcomeRaw = readRequiredStrCol(row, 'outcome', 'commands');
  const rejectionRaw = readNullableStrCol(row, 'rejection', 'commands');
  const firstSeq = readNullableIntCol(row, 'first_seq', 'commands');
  const lastSeq = readNullableIntCol(row, 'last_seq', 'commands');

  if (outcomeRaw !== 'accepted' && outcomeRaw !== 'rejected') {
    throw new StoreError('corrupt_record', `Invalid command outcome '${outcomeRaw}' for '${id}'`);
  }

  let rejection: StoredCommandRecord['rejection'] = null;
  if (rejectionRaw !== null) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rejectionRaw);
    } catch {
      throw new StoreError('corrupt_record', `Invalid rejection JSON for command '${id}'`);
    }
    const parsedRej = StoredRejectionSchema.safeParse(parsedJson);
    if (!parsedRej.success) {
      throw new StoreError('corrupt_record', `Malformed rejection schema for command '${id}'`);
    }
    rejection = parsedRej.data;
  }

  return {
    id,
    bodyHash,
    body,
    principal,
    at,
    queuedAt,
    outcome: outcomeRaw,
    rejection,
    firstSeq,
    lastSeq,
    events,
  };
}

function readTableNames(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();
  const names = new Set<string>();
  for (const row of rows) {
    names.add(readRequiredStrCol(row, 'name', 'sqlite_master'));
  }
  return names;
}

function normalizeTriggerSql(sql: string): string {
  return sql.trim().replace(/;+\s*$/, '').replace(/\s+/g, ' ');
}

function findInvalidAppendOnlyTriggers(
  db: DatabaseSync,
): Array<{ readonly name: string; readonly reason: 'missing' | 'invalid' }> {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
    .all();
  const found = new Map<string, string>();
  for (const row of rows) {
    const name = readRequiredStrCol(row, 'name', 'sqlite_master');
    const sql = readNullableStrCol(row, 'sql', 'sqlite_master') ?? '';
    found.set(name, normalizeTriggerSql(sql));
  }
  const problems: Array<{ readonly name: string; readonly reason: 'missing' | 'invalid' }> = [];
  for (const spec of APPEND_ONLY_TRIGGERS) {
    const entrySql = found.get(spec.name);
    if (entrySql === undefined) {
      problems.push({ name: spec.name, reason: 'missing' });
    } else if (entrySql !== normalizeTriggerSql(spec.ddl)) {
      problems.push({ name: spec.name, reason: 'invalid' });
    }
  }
  return problems;
}

function readStoreHeadFromDb(db: DatabaseSync): StoreHead {
  const lastEventRow = db
    .prepare('SELECT seq, at FROM events ORDER BY seq DESC LIMIT 1')
    .get();
  const lastSeq =
    lastEventRow !== undefined ? readRequiredIntCol(lastEventRow, 'seq', 'events') : 0;
  const lastEventAt =
    lastEventRow !== undefined ? readRequiredIntCol(lastEventRow, 'at', 'events') : 0;

  const cmdCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM commands').get();
  const commandCount =
    cmdCountRow !== undefined ? readRequiredIntCol(cmdCountRow, 'cnt', 'commands') : 0;

  const lastCmdAtRow = db
    .prepare('SELECT at FROM commands ORDER BY at DESC LIMIT 1')
    .get();
  const lastCmdAt =
    lastCmdAtRow !== undefined ? readRequiredIntCol(lastCmdAtRow, 'at', 'commands') : 0;

  return {
    lastSeq,
    lastAt: Math.max(lastEventAt, lastCmdAt),
    commandCount,
  };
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
      // ignore rollback errors on aborted/closed transactions
    }
    throw err;
  }
}

function withWriteTxn<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback errors on aborted/closed transactions
    }
    throw err;
  }
}

/** Opens (or initializes) an append-only SQLite event store in `options.dataDir`. */
export function openStore(options: OpenStoreOptions): EventStore {
  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new MissingDataDirError();
  }

  const dataDir = resolve(options.dataDir);
  const dbPath = join(dataDir, 'log.db');
  const readOnly = options.readOnly === true;
  const now = options.now ?? (() => Date.now());
  const hooks = options.hooks;

  let db: DatabaseSync;
  if (readOnly) {
    if (!existsSync(dbPath)) {
      throw new StoreError('not_found', `Ledger database does not exist at '${dbPath}'`);
    }
    const hasWalCompanion = existsSync(`${dbPath}-wal`) || existsSync(`${dbPath}-shm`);
    const readOnlyTarget = hasWalCompanion
      ? dbPath
      : `${pathToFileURL(dbPath).href}?immutable=1`;
    db = new DatabaseSync(readOnlyTarget, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 0;');
    } catch (err) {
      db.close();
      throw err;
    }
  } else {
    ensureDir0700(dataDir);
    db = new DatabaseSync(dbPath);
    try {
      const modeRow = db.prepare('PRAGMA journal_mode = WAL').get();
      const mode = modeRow !== undefined ? readCol(modeRow, 'journal_mode') : undefined;
      if (mode !== 'wal') {
        throw new StoreError(
          'sqlite_error',
          `Failed to enable SQLite WAL mode (got '${String(mode)}')`,
        );
      }
      db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 0;');
      ensureDbFiles0600(dbPath);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  let closed = false;
  const assertOpen = (): void => {
    if (closed) {
      throw new StoreError('sqlite_error', 'EventStore has already been closed');
    }
  };

  let meta: StoreMeta;
  let head: StoreHead;
  try {
    const tables = readTableNames(db);
    if (tables.size === 0) {
      if (readOnly) {
        throw new FormatVersionMismatchError(null, STORE_FORMAT_VERSION, 'empty database');
      }
      const createdAt = now();
      const ledgerId = randomUUID();
      withWriteTxn(db, () => {
        db.exec(SCHEMA_DDL);
        db.prepare(
          'INSERT INTO meta (id, format_version, ledger_id, created_at) VALUES (1, ?, ?, ?)',
        ).run(STORE_FORMAT_VERSION, ledgerId, createdAt);
      });
      ensureDbFiles0600(dbPath);
      meta = {
        formatVersion: STORE_FORMAT_VERSION,
        ledgerId,
        createdAt,
      };
      head = { lastSeq: 0, lastAt: 0, commandCount: 0 };
    } else {
      if (!tables.has('meta')) {
        throw new FormatVersionMismatchError(null, STORE_FORMAT_VERSION, 'missing meta table');
      }
      const metaRow = db
        .prepare('SELECT format_version, ledger_id, created_at FROM meta WHERE id = 1')
        .get();
      const parsedMeta = parseMetaRow(metaRow);
      if (parsedMeta === null) {
        throw new FormatVersionMismatchError(null, STORE_FORMAT_VERSION, 'missing meta row');
      }
      if (parsedMeta.formatVersion !== STORE_FORMAT_VERSION) {
        throw new FormatVersionMismatchError(parsedMeta.formatVersion, STORE_FORMAT_VERSION);
      }
      for (const reqTable of REQUIRED_TABLES) {
        if (!tables.has(reqTable)) {
          throw new StoreError(
            'corrupt_record',
            `Ledger database is missing required table '${reqTable}'`,
          );
        }
      }
      const triggerProblems = findInvalidAppendOnlyTriggers(db);
      const firstTriggerProblem = triggerProblems[0];
      if (firstTriggerProblem !== undefined) {
        const verb = firstTriggerProblem.reason === 'missing' ? 'missing' : 'invalid';
        throw new StoreError(
          'corrupt_record',
          `Ledger database has ${verb} append-only trigger '${firstTriggerProblem.name}'`,
        );
      }
      meta = parsedMeta;
      head = withReadTxn(db, () => readStoreHeadFromDb(db));
    }
  } catch (err) {
    db.close();
    throw err;
  }

  const insertCmdStmt = readOnly
    ? null
    : db.prepare(
        `INSERT INTO commands (
           id, body_hash, body, principal, at, queued_at, outcome, rejection, first_seq, last_seq
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
  const insertEvtStmt = readOnly
    ? null
    : db.prepare(
        `INSERT INTO events (
           seq, command_id, idx, type, v, at, actor, body
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
  const selectCmdStmt = db.prepare(
    `SELECT id, body_hash, body, principal, at, queued_at, outcome, rejection, first_seq, last_seq
     FROM commands WHERE id = ?`,
  );
  const selectCmdEventsStmt = db.prepare(
    `SELECT seq, command_id, idx, type, v, at, actor, body
     FROM events WHERE command_id = ? ORDER BY idx ASC`,
  );
  const selectEventsAfterStmt = db.prepare(
    `SELECT seq, command_id, idx, type, v, at, actor, body
     FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
  );
  const selectMaxSeqStmt = db.prepare('SELECT seq FROM events ORDER BY seq DESC LIMIT 1');
  const selectSnapshotStmt = db.prepare(
    'SELECT seq, fingerprint, state_json, created_at FROM snapshot WHERE id = 1',
  );
  const upsertSnapshotStmt = readOnly
    ? null
    : db.prepare(
        `INSERT OR REPLACE INTO snapshot (id, seq, fingerprint, state_json, created_at)
         VALUES (1, ?, ?, ?, ?)`,
      );
  const deleteSnapshotStmt = readOnly ? null : db.prepare('DELETE FROM snapshot WHERE id = 1');

  const verifyPreconditions = (input: AppendCommandInput): string => {
    if (typeof input.id !== 'string' || input.id.trim().length === 0) {
      throw new StoreError('invariant_violation', 'Command id must be a non-empty string');
    }
    if (typeof input.principal !== 'string' || input.principal.trim().length === 0) {
      throw new StoreError('invariant_violation', 'Principal must be a non-empty string');
    }
    if (!Number.isSafeInteger(input.at) || input.at < 0) {
      throw new StoreError('invariant_violation', 'Command timestamp must be a non-negative integer');
    }
    if (input.queuedAt !== undefined && (!Number.isSafeInteger(input.queuedAt) || input.queuedAt < 0)) {
      throw new StoreError('invariant_violation', 'queuedAt must be a non-negative integer');
    }
    if (sha256Hex(input.bodyBytes) !== input.bodyHash) {
      throw new StoreError(
        'invariant_violation',
        `Command '${input.id}' bodyHash does not match bodyBytes SHA-256`,
      );
    }
    if (input.at < head.lastAt) {
      throw new StoreError(
        'invariant_violation',
        `Command timestamp ${String(input.at)} is earlier than ledger lastAt ${String(head.lastAt)}`,
      );
    }

    return Buffer.from(input.bodyBytes).toString('utf8');
  };

  const validateAcceptedEvents = (
    commandId: string,
    events: ReadonlyArray<StoredEventEnvelope>,
    baseSeq: number,
    minAt: number,
  ): Array<{ readonly seq: number; readonly idx: number; readonly event: StoredEventEnvelope; readonly json: string }> => {
    let prevAt = minAt;
    const prepared: Array<{
      readonly seq: number;
      readonly idx: number;
      readonly event: StoredEventEnvelope;
      readonly json: string;
    }> = [];

    for (let idx = 0; idx < events.length; idx += 1) {
      const ev = events[idx];
      if (ev === undefined) {
        continue;
      }
      const seq = baseSeq + 1 + idx;
      if (ev.v !== SUPPORTED_EVENT_VERSION) {
        throw new UnsupportedEventVersionError(seq, ev.v);
      }
      if (ev.causedBy !== commandId) {
        throw new StoreError(
          'invariant_violation',
          `Event at seq ${String(seq)} causedBy '${ev.causedBy}' does not match command '${commandId}'`,
        );
      }
      if (ev.at < prevAt) {
        throw new StoreError(
          'invariant_violation',
          `Event at seq ${String(seq)} timestamp ${String(ev.at)} decreases from ${String(prevAt)}`,
        );
      }
      prevAt = ev.at;
      const parsedEnv = StoredEventEnvelopeSchema.safeParse(ev);
      if (!parsedEnv.success) {
        throw new StoreError(
          'invariant_violation',
          `Event at seq ${String(seq)} failed envelope check: ${parsedEnv.error.issues[0]?.message ?? 'invalid'}`,
        );
      }
      prepared.push({
        seq,
        idx,
        event: parsedEnv.data,
        json: JSON.stringify(parsedEnv.data),
      });
    }

    return prepared;
  };

  return {
    dataDir,
    dbPath,
    readOnly,

    getMeta(): StoreMeta {
      assertOpen();
      return meta;
    },

    getHead(): StoreHead {
      assertOpen();
      return head;
    },

    appendCommand(input: AppendCommandInput): StoredCommandRecord {
      assertOpen();
      if (readOnly || insertCmdStmt === null || insertEvtStmt === null) {
        throw new StoreError('read_only', 'Cannot append commands on a read-only store');
      }

      const bodyText = verifyPreconditions(input);
      const queuedAt = input.queuedAt ?? null;

      if (input.outcome === 'accepted') {
        const preparedEvents = validateAcceptedEvents(
          input.id,
          input.events,
          head.lastSeq,
          head.lastAt,
        );
        const firstSeq = preparedEvents.length > 0 ? head.lastSeq + 1 : null;
        const lastSeq =
          preparedEvents.length > 0 ? head.lastSeq + preparedEvents.length : null;

        withWriteTxn(db, () => {
          insertCmdStmt.run(
            input.id,
            input.bodyHash,
            bodyText,
            input.principal,
            input.at,
            queuedAt,
            'accepted',
            null,
            firstSeq,
            lastSeq,
          );

          if (preparedEvents.length === 1) {
            hooks?.onEventsHalfWritten?.();
          }

          const splitPoint = Math.floor(preparedEvents.length / 2) - 1;
          for (let i = 0; i < preparedEvents.length; i += 1) {
            const item = preparedEvents[i];
            if (item === undefined) {
              continue;
            }
            insertEvtStmt.run(
              item.seq,
              input.id,
              item.idx,
              item.event.type,
              item.event.v,
              item.event.at,
              item.event.actor,
              item.json,
            );
            if (preparedEvents.length >= 2 && i === splitPoint) {
              hooks?.onEventsHalfWritten?.();
            }
          }

          hooks?.onBeforeCommit?.();
        });

        ensureDbFiles0600(dbPath);
        const lastEv = preparedEvents[preparedEvents.length - 1];
        const nextLastAt = Math.max(head.lastAt, input.at, lastEv?.event.at ?? 0);
        head = {
          lastSeq: lastSeq ?? head.lastSeq,
          lastAt: nextLastAt,
          commandCount: head.commandCount + 1,
        };

        const storedEvents: StoredEventRecord[] = preparedEvents.map((item) => ({
          seq: item.seq,
          commandId: input.id,
          idx: item.idx,
          type: item.event.type,
          v: item.event.v,
          at: item.event.at,
          actor: item.event.actor,
          body: item.json,
          event: item.event,
        }));

        return {
          id: input.id,
          bodyHash: input.bodyHash,
          body: bodyText,
          principal: input.principal,
          at: input.at,
          queuedAt,
          outcome: 'accepted',
          rejection: null,
          firstSeq,
          lastSeq,
          events: storedEvents,
        };
      }

      const rejectionJson = JSON.stringify(input.rejection);
      withWriteTxn(db, () => {
        insertCmdStmt.run(
          input.id,
          input.bodyHash,
          bodyText,
          input.principal,
          input.at,
          queuedAt,
          'rejected',
          rejectionJson,
          null,
          null,
        );
        hooks?.onBeforeCommit?.();
      });

      ensureDbFiles0600(dbPath);
      head = {
        lastSeq: head.lastSeq,
        lastAt: Math.max(head.lastAt, input.at),
        commandCount: head.commandCount + 1,
      };

      return {
        id: input.id,
        bodyHash: input.bodyHash,
        body: bodyText,
        principal: input.principal,
        at: input.at,
        queuedAt,
        outcome: 'rejected',
        rejection: input.rejection,
        firstSeq: null,
        lastSeq: null,
        events: [],
      };
    },

    appendCommandBatch(inputs: readonly AppendCommandInput[]): readonly StoredCommandRecord[] {
      assertOpen();
      if (readOnly || insertCmdStmt === null || insertEvtStmt === null) {
        throw new StoreError('read_only', 'Cannot append commands on a read-only store');
      }
      if (inputs.length === 0) {
        return [];
      }

      let runningSeq = head.lastSeq;
      let runningLastAt = head.lastAt;
      const seenIds = new Set<string>();

      interface PreparedBatchEntry {
        readonly input: AppendCommandInput;
        readonly bodyText: string;
        readonly queuedAt: number | null;
        readonly firstSeq: number | null;
        readonly lastSeq: number | null;
        readonly rejectionJson: string | null;
        readonly preparedEvents: ReadonlyArray<{
          readonly seq: number;
          readonly idx: number;
          readonly event: StoredEventEnvelope;
          readonly json: string;
        }>;
      }

      const preparedBatch: PreparedBatchEntry[] = [];
      for (const input of inputs) {
        if (seenIds.has(input.id)) {
          throw new StoreError(
            'invariant_violation',
            `Duplicate command id '${input.id}' inside appendCommandBatch`,
          );
        }
        seenIds.add(input.id);

        const bodyText = verifyPreconditions(input);
        const queuedAt = input.queuedAt ?? null;

        if (input.outcome === 'accepted') {
          const preparedEvents = validateAcceptedEvents(
            input.id,
            input.events,
            runningSeq,
            runningLastAt,
          );
          const firstSeq = preparedEvents.length > 0 ? runningSeq + 1 : null;
          const lastSeq =
            preparedEvents.length > 0 ? runningSeq + preparedEvents.length : null;
          if (lastSeq !== null) {
            runningSeq = lastSeq;
          }
          const lastEv = preparedEvents[preparedEvents.length - 1];
          runningLastAt = Math.max(runningLastAt, input.at, lastEv?.event.at ?? 0);
          preparedBatch.push({
            input,
            bodyText,
            queuedAt,
            firstSeq,
            lastSeq,
            rejectionJson: null,
            preparedEvents,
          });
        } else {
          runningLastAt = Math.max(runningLastAt, input.at);
          preparedBatch.push({
            input,
            bodyText,
            queuedAt,
            firstSeq: null,
            lastSeq: null,
            rejectionJson: JSON.stringify(input.rejection),
            preparedEvents: [],
          });
        }
      }

      withWriteTxn(db, () => {
        for (const entry of preparedBatch) {
          insertCmdStmt.run(
            entry.input.id,
            entry.input.bodyHash,
            entry.bodyText,
            entry.input.principal,
            entry.input.at,
            entry.queuedAt,
            entry.input.outcome,
            entry.rejectionJson,
            entry.firstSeq,
            entry.lastSeq,
          );
          for (const ev of entry.preparedEvents) {
            insertEvtStmt.run(
              ev.seq,
              entry.input.id,
              ev.idx,
              ev.event.type,
              ev.event.v,
              ev.event.at,
              ev.event.actor,
              ev.json,
            );
          }
        }
        hooks?.onBeforeCommit?.();
      });

      ensureDbFiles0600(dbPath);
      head = {
        lastSeq: runningSeq,
        lastAt: runningLastAt,
        commandCount: head.commandCount + preparedBatch.length,
      };

      return preparedBatch.map((entry): StoredCommandRecord => {
        if (entry.input.outcome === 'accepted') {
          const storedEvents: StoredEventRecord[] = entry.preparedEvents.map((item) => ({
            seq: item.seq,
            commandId: entry.input.id,
            idx: item.idx,
            type: item.event.type,
            v: item.event.v,
            at: item.event.at,
            actor: item.event.actor,
            body: item.json,
            event: item.event,
          }));
          return {
            id: entry.input.id,
            bodyHash: entry.input.bodyHash,
            body: entry.bodyText,
            principal: entry.input.principal,
            at: entry.input.at,
            queuedAt: entry.queuedAt,
            outcome: 'accepted',
            rejection: null,
            firstSeq: entry.firstSeq,
            lastSeq: entry.lastSeq,
            events: storedEvents,
          };
        }
        return {
          id: entry.input.id,
          bodyHash: entry.input.bodyHash,
          body: entry.bodyText,
          principal: entry.input.principal,
          at: entry.input.at,
          queuedAt: entry.queuedAt,
          outcome: 'rejected',
          rejection: entry.input.rejection,
          firstSeq: null,
          lastSeq: null,
          events: [],
        };
      });
    },

    getCommand(commandId: string): StoredCommandRecord | undefined {
      assertOpen();
      return withReadTxn(db, () => {
        const cmdRow = selectCmdStmt.get(commandId);
        if (cmdRow === undefined) {
          return undefined;
        }
        const eventRows = selectCmdEventsStmt.all(commandId);
        const events = eventRows.map((row) => parseEventRow(row));
        return parseCommandRow(cmdRow, events);
      });
    },

    readEventsAfter(
      afterSeq: number,
      limit: number,
    ): { readonly events: readonly StoredEventRecord[]; readonly lastSeq: number } {
      assertOpen();
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
        throw new StoreError('invariant_violation', 'afterSeq must be a non-negative integer');
      }
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new StoreError('invariant_violation', 'limit must be a positive integer');
      }

      return withReadTxn(db, () => {
        const rows = selectEventsAfterStmt.all(afterSeq, limit);
        const events = rows.map((row) => parseEventRow(row));
        const maxRow = selectMaxSeqStmt.get();
        const lastSeq =
          maxRow !== undefined ? readRequiredIntCol(maxRow, 'seq', 'events') : 0;
        return { events, lastSeq };
      });
    },

    readSnapshot(): SnapshotRecord | undefined {
      assertOpen();
      const row = selectSnapshotStmt.get();
      if (row === undefined) {
        return undefined;
      }
      return {
        seq: readRequiredIntCol(row, 'seq', 'snapshot'),
        fingerprint: readRequiredStrCol(row, 'fingerprint', 'snapshot'),
        stateJson: readRequiredStrCol(row, 'state_json', 'snapshot'),
        createdAt: readRequiredIntCol(row, 'created_at', 'snapshot'),
      };
    },

    writeSnapshot(input: WriteSnapshotInput): void {
      assertOpen();
      if (readOnly || upsertSnapshotStmt === null) {
        throw new StoreError('read_only', 'Cannot write snapshot on a read-only store');
      }
      if (!Number.isSafeInteger(input.seq) || input.seq < 0) {
        throw new StoreError('invariant_violation', 'Snapshot seq must be a non-negative integer');
      }
      withWriteTxn(db, () => {
        upsertSnapshotStmt.run(
          input.seq,
          input.fingerprint,
          input.stateJson,
          input.createdAt,
        );
        hooks?.onSnapshotHalfWritten?.();
      });
      ensureDbFiles0600(dbPath);
    },

    deleteSnapshot(): void {
      assertOpen();
      if (readOnly || deleteSnapshotStmt === null) {
        throw new StoreError('read_only', 'Cannot delete snapshot on a read-only store');
      }
      withWriteTxn(db, () => {
        deleteSnapshotStmt.run();
      });
    },

    verifyStructural(
      onEventBatch?: (events: readonly StoredEventRecord[]) => void,
    ): StoreStructuralVerification {
      assertOpen();
      return withReadTxn(db, () => {
        const errors: string[] = [];

        const tables = readTableNames(db);
        for (const reqTable of REQUIRED_TABLES) {
          if (!tables.has(reqTable)) {
            errors.push(`Missing required table '${reqTable}'`);
          }
        }

        for (const problem of findInvalidAppendOnlyTriggers(db)) {
          const label = problem.reason === 'missing' ? 'Missing' : 'Invalid';
          errors.push(`${label} append-only trigger '${problem.name}'`);
        }

        let currentMeta: StoreMeta | null = null;
        if (tables.has('meta')) {
          try {
            const metaRow = db
              .prepare('SELECT format_version, ledger_id, created_at FROM meta WHERE id = 1')
              .get();
            currentMeta = parseMetaRow(metaRow);
            if (currentMeta === null) {
              errors.push('Missing meta row (id=1)');
            } else if (currentMeta.formatVersion !== STORE_FORMAT_VERSION) {
              errors.push(
                `Unsupported meta.format_version=${String(currentMeta.formatVersion)}, expected ${String(STORE_FORMAT_VERSION)}`,
              );
            }
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }

        const eventsByCommand = new Map<
          string,
          { count: number; minSeq: number; maxSeq: number; nextIdx: number }
        >();
        let expectedSeq = 1;
        let prevEventAt = 0;
        let observedLastSeq = 0;

        if (tables.has('events')) {
          const batchStmt = db.prepare(
            `SELECT seq, command_id, idx, type, v, at, actor, body
             FROM events WHERE seq > ? ORDER BY seq ASC LIMIT 5000`,
          );
          let cursor = 0;
          let eventScanAborted = false;
          while (!eventScanAborted) {
            const rows = batchStmt.all(cursor);
            if (rows.length === 0) {
              break;
            }
            const parsedBatch: StoredEventRecord[] = [];
            for (const row of rows) {
              const rawSeq = readCol(row, 'seq');
              const seqNum = typeof rawSeq === 'number' ? rawSeq : -1;
              if (seqNum !== expectedSeq) {
                errors.push(
                  `Event seq gap or start mismatch: expected seq ${String(expectedSeq)}, got ${String(rawSeq)}`,
                );
                eventScanAborted = true;
                break;
              }
              try {
                const parsed = parseEventRow(row);
                if (parsed.at < prevEventAt) {
                  errors.push(
                    `Event timestamp decreased at seq ${String(parsed.seq)}: ${String(parsed.at)} < ${String(prevEventAt)}`,
                  );
                }
                prevEventAt = parsed.at;

                const stats = eventsByCommand.get(parsed.commandId);
                if (stats === undefined) {
                  if (parsed.idx !== 0) {
                    errors.push(
                      `Event idx at seq ${String(parsed.seq)} for command '${parsed.commandId}' starts at ${String(parsed.idx)}, expected 0`,
                    );
                  }
                  eventsByCommand.set(parsed.commandId, {
                    count: 1,
                    minSeq: parsed.seq,
                    maxSeq: parsed.seq,
                    nextIdx: 1,
                  });
                } else {
                  if (parsed.idx !== stats.nextIdx) {
                    errors.push(
                      `Event idx mismatch at seq ${String(parsed.seq)} for command '${parsed.commandId}': expected ${String(stats.nextIdx)}, got ${String(parsed.idx)}`,
                    );
                  }
                  stats.count += 1;
                  stats.maxSeq = parsed.seq;
                  stats.nextIdx += 1;
                }

                parsedBatch.push(parsed);
                observedLastSeq = parsed.seq;
                cursor = parsed.seq;
                expectedSeq += 1;
              } catch (err) {
                errors.push(err instanceof Error ? err.message : String(err));
                eventScanAborted = true;
                break;
              }
            }
            if (parsedBatch.length > 0 && onEventBatch !== undefined && errors.length === 0) {
              onEventBatch(parsedBatch);
            }
          }
        }

        let commandCount = 0;
        let referencedEventCount = 0;
        if (tables.has('commands')) {
          const cmdBatchStmt = db.prepare(
            `SELECT rowid, id, body_hash, body, principal, at, queued_at, outcome, rejection, first_seq, last_seq
             FROM commands WHERE rowid > ? ORDER BY rowid ASC LIMIT 5000`,
          );
          let cmdCursor = 0;
          while (true) {
            const cmdRows = cmdBatchStmt.all(cmdCursor);
            if (cmdRows.length === 0) {
              break;
            }
            for (const row of cmdRows) {
              cmdCursor = readRequiredIntCol(row, 'rowid', 'commands');
              commandCount += 1;
              let cmd: StoredCommandRecord;
              try {
                cmd = parseCommandRow(row, []);
              } catch (err) {
                errors.push(err instanceof Error ? err.message : String(err));
                continue;
              }

              const actualHash = sha256Hex(Buffer.from(cmd.body, 'utf8'));
              if (actualHash !== cmd.bodyHash) {
                errors.push(`Command '${cmd.id}' body_hash mismatch`);
              }

              const evStats = eventsByCommand.get(cmd.id);
              const evCount = evStats?.count ?? 0;
              referencedEventCount += evCount;

              if (cmd.outcome === 'rejected') {
                if (cmd.rejection === null) {
                  errors.push(`Rejected command '${cmd.id}' is missing rejection JSON`);
                }
                if (cmd.firstSeq !== null || cmd.lastSeq !== null || evCount > 0) {
                  errors.push(`Rejected command '${cmd.id}' must not have events or seq bounds`);
                }
              } else {
                if (cmd.rejection !== null) {
                  errors.push(`Accepted command '${cmd.id}' must not carry rejection JSON`);
                }
                if (cmd.firstSeq === null && cmd.lastSeq === null) {
                  if (evCount !== 0) {
                    errors.push(
                      `Command '${cmd.id}' has null seq bounds but ${String(evCount)} events`,
                    );
                  }
                } else if (cmd.firstSeq === null || cmd.lastSeq === null) {
                  errors.push(`Command '${cmd.id}' has half-null seq bounds`);
                } else {
                  const expectedCount = cmd.lastSeq - cmd.firstSeq + 1;
                  if (
                    evStats === undefined ||
                    evCount !== expectedCount ||
                    evStats.minSeq !== cmd.firstSeq ||
                    evStats.maxSeq !== cmd.lastSeq
                  ) {
                    errors.push(
                      `Command '${cmd.id}' seq bounds [${String(cmd.firstSeq)}, ${String(cmd.lastSeq)}] do not match stored events`,
                    );
                  }
                }
              }
            }
          }

          if (referencedEventCount !== observedLastSeq && errors.length === 0) {
            errors.push(
              `Orphan events detected: ${String(observedLastSeq)} events stored, ${String(referencedEventCount)} referenced by commands`,
            );
          }
        }

        let snapshotInfo: StoreVerificationSnapshot = { present: false };
        if (tables.has('snapshot')) {
          const snapRow = selectSnapshotStmt.get();
          if (snapRow !== undefined) {
            snapshotInfo = {
              present: true,
              seq: readRequiredIntCol(snapRow, 'seq', 'snapshot'),
              fingerprint: readRequiredStrCol(snapRow, 'fingerprint', 'snapshot'),
              stateJson: readRequiredStrCol(snapRow, 'state_json', 'snapshot'),
              createdAt: readRequiredIntCol(snapRow, 'created_at', 'snapshot'),
            };
          }
        }

        return {
          ok: errors.length === 0,
          errors,
          lastSeq: observedLastSeq,
          commandCount,
          meta: currentMeta,
          snapshot: snapshotInfo,
        };
      });
    },

    getPragmas(): StoreConnectionPragmas {
      assertOpen();
      const jmRow = db.prepare('PRAGMA journal_mode').get();
      const syncRow = db.prepare('PRAGMA synchronous').get();
      const fkRow = db.prepare('PRAGMA foreign_keys').get();
      const btRow = db.prepare('PRAGMA busy_timeout').get();
      return {
        journalMode: jmRow !== undefined ? readRequiredStrCol(jmRow, 'journal_mode', 'PRAGMA') : '',
        synchronous: syncRow !== undefined ? readRequiredIntCol(syncRow, 'synchronous', 'PRAGMA') : -1,
        foreignKeys: fkRow !== undefined ? readRequiredIntCol(fkRow, 'foreign_keys', 'PRAGMA') : -1,
        busyTimeout: btRow !== undefined ? readRequiredIntCol(btRow, 'timeout', 'PRAGMA') : -1,
      };
    },

    close(): void {
      if (!closed) {
        closed = true;
        db.close();
      }
    },
  };
}
