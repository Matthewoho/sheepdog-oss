import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface OutboxRow {
  readonly outboxId: string;
  readonly intentId: string;
  readonly commandId: string;
  readonly partyId: string;
  readonly deliveryId: string | null;
  readonly itemId: string | null;
  readonly kind: 'ask' | 'report' | 'reply';
  readonly payloadJson: string;
  readonly status: 'staged' | 'pending';
  readonly createdAt: number;
}

export interface StageOutboxInput {
  readonly outboxId: string;
  readonly intentId: string;
  readonly commandId: string;
  readonly partyId: string;
  readonly deliveryId?: string;
  readonly itemId?: string;
  readonly kind: 'ask' | 'report' | 'reply';
  readonly payloadJson: string;
  readonly createdAt: number;
}

export interface OutboxStore {
  readonly dbPath: string;
  stageOutbox(input: StageOutboxInput): void;
  promoteOutbox(outboxId: string): void;
  deleteOutbox(outboxId: string): void;
  getOutboxByCommandId(commandId: string): OutboxRow | undefined;
  listStagedOutbox(): readonly OutboxRow[];
  listPendingOutbox(limit?: number): readonly OutboxRow[];
  putReceiptNote(deliveryId: string, noteHash: string, noteText: string, storedAt: number): void;
  getReceiptNote(deliveryId: string, noteHash: string): string | undefined;
  close(): void;
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

function parseOutboxRow(raw: unknown): OutboxRow {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Unexpected non-object SQLite row in outbox');
  }
  const r = raw;
  const readStr = (k: string): string => {
    if (!Object.hasOwn(r, k)) throw new Error(`Missing column '${k}'`);
    const v: unknown = Reflect.get(r, k);
    if (typeof v !== 'string') throw new Error(`Expected string for '${k}'`);
    return v;
  };
  const readNullableStr = (k: string): string | null => {
    if (!Object.hasOwn(r, k)) return null;
    const v: unknown = Reflect.get(r, k);
    if (v === null || v === undefined) return null;
    if (typeof v !== 'string') throw new Error(`Expected string|null for '${k}'`);
    return v;
  };
  const readNum = (k: string): number => {
    if (!Object.hasOwn(r, k)) throw new Error(`Missing column '${k}'`);
    const v: unknown = Reflect.get(r, k);
    if (typeof v !== 'number') throw new Error(`Expected number for '${k}'`);
    return v;
  };

  const rawKind = readStr('kind');
  const kind =
    rawKind === 'ask' || rawKind === 'report' || rawKind === 'reply' ? rawKind : null;
  if (kind === null) {
    throw new Error(`Invalid outbox kind '${rawKind}'`);
  }
  const rawStatus = readStr('status');
  const status = rawStatus === 'staged' || rawStatus === 'pending' ? rawStatus : null;
  if (status === null) {
    throw new Error(`Invalid outbox status '${rawStatus}'`);
  }

  return {
    outboxId: readStr('outbox_id'),
    intentId: readStr('intent_id'),
    commandId: readStr('command_id'),
    partyId: readStr('party_id'),
    deliveryId: readNullableStr('delivery_id'),
    itemId: readNullableStr('item_id'),
    kind,
    payloadJson: readStr('payload_json'),
    status,
    createdAt: readNum('created_at'),
  };
}

/**
 * Sidecar SQLite store (`<dataDir>/outbox.db`, mode 0600, WAL) holding:
 * - `outbox`: Spec 005 outbound queue with statuses strictly limited to `staged | pending`
 *   (ledger.db remains the sole source of truth for whether an entry is valid).
 * - `receipt_notes`: Free-text notes for `delivery.report` (kept out of `events.read`).
 */
export function openOutboxStore(dataDir: string): OutboxStore {
  const resolved = resolve(dataDir);
  ensureDir0700(resolved);
  const dbPath = join(resolved, 'outbox.db');
  const db = new DatabaseSync(dbPath);
  if (existsSync(dbPath)) {
    chmodSync(dbPath, 0o600);
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS outbox (
      outbox_id TEXT PRIMARY KEY,
      intent_id TEXT NOT NULL,
      command_id TEXT NOT NULL UNIQUE,
      party_id TEXT NOT NULL,
      delivery_id TEXT,
      item_id TEXT,
      kind TEXT NOT NULL CHECK(kind IN ('ask', 'report', 'reply')),
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('staged', 'pending')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON outbox(status, created_at, outbox_id);
    CREATE TABLE IF NOT EXISTS receipt_notes (
      delivery_id TEXT NOT NULL,
      note_hash TEXT NOT NULL,
      note_text TEXT NOT NULL,
      stored_at INTEGER NOT NULL,
      PRIMARY KEY (delivery_id, note_hash)
    );
  `);

  const stmtStage = db.prepare(`
    INSERT OR IGNORE INTO outbox (
      outbox_id, intent_id, command_id, party_id, delivery_id, item_id, kind, payload_json, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?)
  `);
  const stmtPromote = db.prepare(`UPDATE outbox SET status = 'pending' WHERE outbox_id = ?`);
  const stmtDelete = db.prepare(`DELETE FROM outbox WHERE outbox_id = ?`);
  const stmtGetByCmd = db.prepare(`SELECT * FROM outbox WHERE command_id = ?`);
  const stmtListStaged = db.prepare(
    `SELECT * FROM outbox WHERE status = 'staged' ORDER BY created_at ASC, outbox_id ASC`,
  );
  const stmtListPending = db.prepare(
    `SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at ASC, outbox_id ASC LIMIT ?`,
  );
  const stmtPutNote = db.prepare(`
    INSERT OR REPLACE INTO receipt_notes (delivery_id, note_hash, note_text, stored_at)
    VALUES (?, ?, ?, ?)
  `);
  const stmtGetNote = db.prepare(
    `SELECT note_text FROM receipt_notes WHERE delivery_id = ? AND note_hash = ?`,
  );

  return {
    dbPath,
    stageOutbox(input) {
      stmtStage.run(
        input.outboxId,
        input.intentId,
        input.commandId,
        input.partyId,
        input.deliveryId ?? null,
        input.itemId ?? null,
        input.kind,
        input.payloadJson,
        input.createdAt,
      );
    },
    promoteOutbox(outboxId) {
      stmtPromote.run(outboxId);
    },
    deleteOutbox(outboxId) {
      stmtDelete.run(outboxId);
    },
    getOutboxByCommandId(commandId) {
      const row = stmtGetByCmd.get(commandId);
      return row === undefined ? undefined : parseOutboxRow(row);
    },
    listStagedOutbox() {
      return stmtListStaged.all().map(parseOutboxRow);
    },
    listPendingOutbox(limit = 100) {
      return stmtListPending.all(limit).map(parseOutboxRow);
    },
    putReceiptNote(deliveryId, noteHash, noteText, storedAt) {
      stmtPutNote.run(deliveryId, noteHash, noteText, storedAt);
    },
    getReceiptNote(deliveryId, noteHash) {
      const row = stmtGetNote.get(deliveryId, noteHash);
      if (row !== undefined && typeof row === 'object' && row !== null && Object.hasOwn(row, 'note_text')) {
        const val: unknown = Reflect.get(row, 'note_text');
        return typeof val === 'string' ? val : undefined;
      }
      return undefined;
    },
    close() {
      db.close();
    },
  };
}
