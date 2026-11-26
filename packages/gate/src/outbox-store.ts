import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SignalChannelKind } from '@sheepdog/kernel';
import type {
  OutboxCounts,
  OutboxFailErrorKind,
  OutboxKind,
  OutboxOrigin,
  OutboxStatus,
} from '@sheepdog/client/protocol';

export const OUTBOX_SCHEMA_VERSION = 2;
const DEFAULT_MAX_ATTEMPTS = 5;

export interface OutboxRow {
  readonly outboxId: string;
  readonly origin: OutboxOrigin;
  readonly intentId: string;
  readonly commandId: string;
  readonly partyId: string;
  readonly deliveryId: string | null;
  readonly itemId: string | null;
  readonly kind: OutboxKind;
  readonly channelId: string | null;
  readonly payloadJson: string;
  readonly idempotencyKey: string;
  readonly idempotencyWindowMs: number;
  readonly audienceSnapshotJson: string | null;
  readonly status: OutboxStatus;
  readonly attempt: number;
  readonly fencingEpoch: number | null;
  readonly firstAttemptAt: number | null;
  readonly nextRetryAt: number | null;
  readonly externalChannelId: string | null;
  readonly externalMessageId: string | null;
  readonly externalThreadId: string | null;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly sentAt: number | null;
  readonly expiresAt: number | null;
}

export interface StageOutboxInput {
  readonly outboxId: string;
  readonly origin?: OutboxOrigin;
  readonly intentId: string;
  readonly commandId: string;
  readonly partyId: string;
  readonly deliveryId?: string;
  readonly itemId?: string;
  readonly kind: OutboxKind;
  readonly channelId?: string | null;
  readonly payloadJson: string;
  readonly idempotencyKey?: string;
  readonly idempotencyWindowMs?: number;
  readonly audienceSnapshotJson?: string | null;
  readonly initialStatus?: 'staged' | 'pending';
  readonly createdAt: number;
  readonly expiresAt?: number | null;
}

export type PendingAskStatus =
  | 'open'
  | 'approved_ticket'
  | 'executing'
  | 'approved_completed'
  | 'approved_but_blocked'
  | 'denied'
  | 'expired';

export interface PendingAskRow {
  readonly askRef: string;
  readonly askKind: 'tool_call' | 'say_submit';
  readonly generation: number;
  readonly callKey: string;
  readonly partyId: string;
  readonly sessionId: string | null;
  readonly deliveryId: string | null;
  readonly itemId: string | null;
  readonly itemIdProvenance: string | null;
  readonly contentHash: string;
  readonly allowedTagsJson: string;
  readonly frozenPayloadJson: string;
  readonly audienceSnapshotJson: string | null;
  readonly targetChannelId: string | null;
  readonly previewText: string;
  readonly fullText: string;
  readonly truncatedForExternal: boolean;
  readonly status: PendingAskStatus;
  readonly approvedAt: number | null;
  readonly resolvedBy: string | null;
  readonly resolutionSummary: string | null;
  readonly newOutboxId: string | null;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreatePendingAskInput {
  readonly askRef: string;
  readonly askKind: 'tool_call' | 'say_submit';
  readonly generation: number;
  readonly callKey: string;
  readonly partyId: string;
  readonly sessionId?: string | null;
  readonly deliveryId?: string | null;
  readonly itemId?: string | null;
  readonly itemIdProvenance?: string | null;
  readonly contentHash: string;
  readonly allowedTagsJson: string;
  readonly frozenPayloadJson: string;
  readonly audienceSnapshotJson?: string | null;
  readonly targetChannelId?: string | null;
  readonly previewText: string;
  readonly fullText: string;
  readonly truncatedForExternal: boolean;
  readonly expiresAt: number;
  readonly createdAt: number;
}

export interface ActionTokenRow {
  readonly tokenId: string;
  readonly askRef: string;
  readonly outboxId: string;
  readonly actionKind: 'approve' | 'deny' | 'stop';
  readonly label: string;
  readonly expectedChannelId: string;
  readonly expiresAt: number;
  readonly createdAt: number;
}

export interface AudienceCacheRow {
  readonly channelId: string;
  readonly channelKind: SignalChannelKind;
  readonly hasExternalOrg: boolean;
  readonly memberCount: number;
  readonly observedAt: number;
  readonly ttlMs: number;
}

export type ClaimAudienceCheckResult =
  | { readonly kind: 'ok' }
  | { readonly kind: 'needs_refresh'; readonly channelId: string }
  | { readonly kind: 'drifted'; readonly reason: string };

export interface OutboxStore {
  readonly dbPath: string;
  readonly migratedFromLegacy: boolean;
  getSchemaVersion(): number;
  nextCounter(name: string): number;
  getCurrentEpoch(): number;
  openEpoch(
    workerId: string,
    now: number,
  ): {
    readonly epoch: number;
    readonly recoveredPending: number;
    readonly transitionedAmbiguous: number;
  };
  stageOutbox(input: StageOutboxInput): void;
  promoteOutbox(outboxId: string, now?: number): void;
  deleteOutbox(outboxId: string): void;
  getOutbox(outboxId: string): OutboxRow | undefined;
  getOutboxByCommandId(commandId: string): OutboxRow | undefined;
  listStagedOutbox(origin?: OutboxOrigin): readonly OutboxRow[];
  listPendingOutbox(limit?: number): readonly OutboxRow[];
  listOutbox(statuses?: readonly OutboxStatus[], limit?: number): readonly OutboxRow[];
  countByStatus(): OutboxCounts;
  claimOutboxBatch(opts: {
    readonly epoch: number;
    readonly now: number;
    readonly limit?: number;
    readonly channelPrefixes?: readonly string[];
    readonly checkAudience?: (row: OutboxRow) => ClaimAudienceCheckResult;
  }): {
    readonly claimed: readonly OutboxRow[];
    readonly needsAudienceRefresh: readonly string[];
    readonly driftedRows: readonly { readonly row: OutboxRow; readonly reason: string }[];
  };
  ackOutbox(input: {
    readonly outboxId: string;
    readonly epoch: number;
    readonly externalChannelId: string;
    readonly externalMessageId: string;
    readonly externalThreadId?: string;
    readonly now: number;
  }): { readonly ok: true; readonly staleEpochAccepted: boolean } | { readonly ok: false; readonly reason: string };
  failOutbox(input: {
    readonly outboxId: string;
    readonly epoch: number;
    readonly errorKind: OutboxFailErrorKind;
    readonly errorMessage: string;
    readonly retryAfterMs?: number;
    readonly maxAttempts?: number;
    readonly now: number;
  }):
    | { readonly ok: true; readonly status: OutboxStatus; readonly nextRetryAt: number | null }
    | { readonly ok: false; readonly reason: string };
  markShadowSuppressed(input: {
    readonly outboxId: string;
    readonly epoch: number;
    readonly renderedPreview: string;
    readonly now: number;
  }): { readonly ok: true } | { readonly ok: false; readonly reason: string };
  resolveAmbiguous(input: {
    readonly outboxId: string;
    readonly resolution: 'confirm_sent' | 'abandon' | 'force_resend' | 'release_quarantine';
    readonly externalChannelId?: string;
    readonly externalMessageId?: string;
    readonly note?: string;
    readonly now: number;
  }): { readonly ok: true; readonly status: OutboxStatus } | { readonly ok: false; readonly reason: string };
  createPendingAsk(input: CreatePendingAskInput): void;
  getPendingAsk(askRef: string): PendingAskRow | undefined;
  getLatestPendingAskByCallKey(callKey: string): PendingAskRow | undefined;
  findOpenApprovedTicket(partyId: string, itemId: string, contentHash: string, now: number): PendingAskRow | undefined;
  listPendingAsks(limit?: number): readonly PendingAskRow[];
  listExecutingPendingAsks(): readonly PendingAskRow[];
  casPendingAskStatus(input: {
    readonly askRef: string;
    readonly fromStatus: PendingAskStatus;
    readonly toStatus: PendingAskStatus;
    readonly resolvedBy?: string | null;
    readonly approvedAt?: number | null;
    readonly resolutionSummary?: string | null;
    readonly newOutboxId?: string | null;
    readonly requireUnexpiredAt?: number;
    readonly now: number;
  }): boolean;
  updatePendingAskState(input: {
    readonly askRef: string;
    readonly status: PendingAskStatus;
    readonly resolutionSummary?: string | null;
    readonly newOutboxId?: string | null;
    readonly now: number;
  }): void;
  createActionToken(input: {
    readonly askRef: string;
    readonly outboxId: string;
    readonly actionKind: 'approve' | 'deny' | 'stop';
    readonly label: string;
    readonly expectedChannelId: string;
    readonly expiresAt: number;
    readonly createdAt: number;
  }): ActionTokenRow;
  getActionToken(tokenId: string): ActionTokenRow | undefined;
  listActionTokensForAsk(askRef: string): readonly ActionTokenRow[];
  listActionTokensForOutbox(outboxId: string): readonly ActionTokenRow[];
  upsertAudienceCache(entry: AudienceCacheRow): void;
  getAudienceCache(channelId: string): AudienceCacheRow | undefined;
  scrubExpiredPayloads(now: number, retentionMs: number): number;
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

function readStr(r: object, k: string): string {
  if (!Object.hasOwn(r, k)) throw new Error(`Missing column '${k}'`);
  const v: unknown = Reflect.get(r, k);
  if (typeof v !== 'string') throw new Error(`Expected string for '${k}'`);
  return v;
}

function readNullableStr(r: object, k: string): string | null {
  if (!Object.hasOwn(r, k)) return null;
  const v: unknown = Reflect.get(r, k);
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new Error(`Expected string|null for '${k}'`);
  return v;
}

function readNum(r: object, k: string): number {
  if (!Object.hasOwn(r, k)) throw new Error(`Missing column '${k}'`);
  const v: unknown = Reflect.get(r, k);
  if (typeof v !== 'number') throw new Error(`Expected number for '${k}'`);
  return v;
}

function readNullableNum(r: object, k: string): number | null {
  if (!Object.hasOwn(r, k)) return null;
  const v: unknown = Reflect.get(r, k);
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number') throw new Error(`Expected number|null for '${k}'`);
  return v;
}

function parseOutboxOrigin(raw: string): OutboxOrigin {
  if (raw === 'judged' || raw === 'system_notice') return raw;
  throw new Error(`Invalid outbox origin '${raw}'`);
}

function parseOutboxKind(raw: string): OutboxKind {
  if (
    raw === 'ask' ||
    raw === 'report' ||
    raw === 'reply' ||
    raw === 'approval_card' ||
    raw === 'notice'
  ) {
    return raw;
  }
  throw new Error(`Invalid outbox kind '${raw}'`);
}

function parseOutboxStatus(raw: string): OutboxStatus {
  if (
    raw === 'staged' ||
    raw === 'pending' ||
    raw === 'sending' ||
    raw === 'sent' ||
    raw === 'shadow_suppressed' ||
    raw === 'ambiguous' ||
    raw === 'failed_permanent' ||
    raw === 'quarantined_legacy' ||
    raw === 'audience_drifted'
  ) {
    return raw;
  }
  throw new Error(`Invalid outbox status '${raw}'`);
}

function parsePendingAskStatus(raw: string): PendingAskStatus {
  if (
    raw === 'open' ||
    raw === 'approved_ticket' ||
    raw === 'executing' ||
    raw === 'approved_completed' ||
    raw === 'approved_but_blocked' ||
    raw === 'denied' ||
    raw === 'expired'
  ) {
    return raw;
  }
  throw new Error(`Invalid pending_asks status '${raw}'`);
}

function parseChannelKind(raw: string): SignalChannelKind {
  if (
    raw === 'dm' ||
    raw === 'group' ||
    raw === 'topic_group' ||
    raw === 'internal' ||
    raw === 'other'
  ) {
    return raw;
  }
  throw new Error(`Invalid channelKind '${raw}'`);
}

function parseOutboxRow(raw: unknown): OutboxRow {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Unexpected non-object SQLite row in outbox');
  }
  return {
    outboxId: readStr(raw, 'outbox_id'),
    origin: parseOutboxOrigin(readStr(raw, 'origin')),
    intentId: readStr(raw, 'intent_id'),
    commandId: readStr(raw, 'command_id'),
    partyId: readStr(raw, 'party_id'),
    deliveryId: readNullableStr(raw, 'delivery_id'),
    itemId: readNullableStr(raw, 'item_id'),
    kind: parseOutboxKind(readStr(raw, 'kind')),
    channelId: readNullableStr(raw, 'channel_id'),
    payloadJson: readStr(raw, 'payload_json'),
    idempotencyKey: readStr(raw, 'idempotency_key'),
    idempotencyWindowMs: readNum(raw, 'idempotency_window_ms'),
    audienceSnapshotJson: readNullableStr(raw, 'audience_snapshot_json'),
    status: parseOutboxStatus(readStr(raw, 'status')),
    attempt: readNum(raw, 'attempt'),
    fencingEpoch: readNullableNum(raw, 'fencing_epoch'),
    firstAttemptAt: readNullableNum(raw, 'first_attempt_at'),
    nextRetryAt: readNullableNum(raw, 'next_retry_at'),
    externalChannelId: readNullableStr(raw, 'external_channel_id'),
    externalMessageId: readNullableStr(raw, 'external_message_id'),
    externalThreadId: readNullableStr(raw, 'external_thread_id'),
    lastError: readNullableStr(raw, 'last_error'),
    createdAt: readNum(raw, 'created_at'),
    updatedAt: readNum(raw, 'updated_at'),
    sentAt: readNullableNum(raw, 'sent_at'),
    expiresAt: readNullableNum(raw, 'expires_at'),
  };
}

function parsePendingAskRow(raw: unknown): PendingAskRow {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Unexpected non-object SQLite row in pending_asks');
  }
  const askKindRaw = readStr(raw, 'ask_kind');
  if (askKindRaw !== 'tool_call' && askKindRaw !== 'say_submit') {
    throw new Error(`Invalid ask_kind '${askKindRaw}'`);
  }
  return {
    askRef: readStr(raw, 'ask_ref'),
    askKind: askKindRaw,
    generation: readNum(raw, 'generation'),
    callKey: readStr(raw, 'call_key'),
    partyId: readStr(raw, 'party_id'),
    sessionId: readNullableStr(raw, 'session_id'),
    deliveryId: readNullableStr(raw, 'delivery_id'),
    itemId: readNullableStr(raw, 'item_id'),
    itemIdProvenance: readNullableStr(raw, 'item_id_provenance'),
    contentHash: readStr(raw, 'content_hash'),
    allowedTagsJson: readStr(raw, 'allowed_tags_json'),
    frozenPayloadJson: readStr(raw, 'frozen_payload_json'),
    audienceSnapshotJson: readNullableStr(raw, 'audience_snapshot_json'),
    targetChannelId: readNullableStr(raw, 'target_channel_id'),
    previewText: readStr(raw, 'preview_text'),
    fullText: readStr(raw, 'full_text'),
    truncatedForExternal: readNum(raw, 'truncated_for_external') === 1,
    status: parsePendingAskStatus(readStr(raw, 'status')),
    approvedAt: readNullableNum(raw, 'approved_at'),
    resolvedBy: readNullableStr(raw, 'resolved_by'),
    resolutionSummary: readNullableStr(raw, 'resolution_summary'),
    newOutboxId: readNullableStr(raw, 'new_outbox_id'),
    expiresAt: readNum(raw, 'expires_at'),
    createdAt: readNum(raw, 'created_at'),
    updatedAt: readNum(raw, 'updated_at'),
  };
}

function parseActionTokenRow(raw: unknown): ActionTokenRow {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Unexpected non-object SQLite row in action_tokens');
  }
  const kindRaw = readStr(raw, 'action_kind');
  if (kindRaw !== 'approve' && kindRaw !== 'deny' && kindRaw !== 'stop') {
    throw new Error(`Invalid action_kind '${kindRaw}'`);
  }
  return {
    tokenId: readStr(raw, 'token_id'),
    askRef: readStr(raw, 'ask_ref'),
    outboxId: readStr(raw, 'outbox_id'),
    actionKind: kindRaw,
    label: readStr(raw, 'label'),
    expectedChannelId: readStr(raw, 'expected_channel_id'),
    expiresAt: readNum(raw, 'expires_at'),
    createdAt: readNum(raw, 'created_at'),
  };
}

function parseAudienceCacheRow(raw: unknown): AudienceCacheRow {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Unexpected non-object SQLite row in audience_cache');
  }
  return {
    channelId: readStr(raw, 'channel_id'),
    channelKind: parseChannelKind(readStr(raw, 'channel_kind')),
    hasExternalOrg: readNum(raw, 'has_external_org') === 1,
    memberCount: readNum(raw, 'member_count'),
    observedAt: readNum(raw, 'observed_at'),
    ttlMs: readNum(raw, 'ttl_ms'),
  };
}

const CREATE_V2_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS outbox (
    outbox_id TEXT PRIMARY KEY,
    origin TEXT NOT NULL CHECK(origin IN ('judged', 'system_notice')),
    intent_id TEXT NOT NULL,
    command_id TEXT NOT NULL UNIQUE,
    party_id TEXT NOT NULL,
    delivery_id TEXT,
    item_id TEXT,
    kind TEXT NOT NULL CHECK(kind IN ('ask', 'report', 'reply', 'approval_card', 'notice')),
    channel_id TEXT,
    payload_json TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    idempotency_window_ms INTEGER NOT NULL DEFAULT 0,
    audience_snapshot_json TEXT,
    status TEXT NOT NULL CHECK(status IN (
      'staged',
      'pending',
      'sending',
      'sent',
      'shadow_suppressed',
      'ambiguous',
      'failed_permanent',
      'quarantined_legacy',
      'audience_drifted'
    )),
    attempt INTEGER NOT NULL DEFAULT 0,
    fencing_epoch INTEGER,
    first_attempt_at INTEGER,
    next_retry_at INTEGER,
    external_channel_id TEXT,
    external_message_id TEXT,
    external_thread_id TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    sent_at INTEGER,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON outbox(status, created_at, outbox_id);
  CREATE INDEX IF NOT EXISTS idx_outbox_channel_status ON outbox(channel_id, status, created_at, outbox_id);

  CREATE TABLE IF NOT EXISTS pending_asks (
    ask_ref TEXT PRIMARY KEY,
    ask_kind TEXT NOT NULL CHECK(ask_kind IN ('tool_call', 'say_submit')),
    generation INTEGER NOT NULL,
    call_key TEXT NOT NULL,
    party_id TEXT NOT NULL,
    session_id TEXT,
    delivery_id TEXT,
    item_id TEXT,
    item_id_provenance TEXT,
    content_hash TEXT NOT NULL,
    allowed_tags_json TEXT NOT NULL,
    frozen_payload_json TEXT NOT NULL,
    audience_snapshot_json TEXT,
    target_channel_id TEXT,
    preview_text TEXT NOT NULL,
    full_text TEXT NOT NULL,
    truncated_for_external INTEGER NOT NULL CHECK(truncated_for_external IN (0, 1)),
    status TEXT NOT NULL CHECK(status IN (
      'open',
      'approved_ticket',
      'executing',
      'approved_completed',
      'approved_but_blocked',
      'denied',
      'expired'
    )),
    approved_at INTEGER,
    resolved_by TEXT,
    resolution_summary TEXT,
    new_outbox_id TEXT,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending_asks_call_key ON pending_asks(call_key, generation DESC);
  CREATE INDEX IF NOT EXISTS idx_pending_asks_ticket ON pending_asks(party_id, item_id, content_hash, status);

  CREATE TABLE IF NOT EXISTS action_tokens (
    token_id TEXT PRIMARY KEY,
    ask_ref TEXT NOT NULL,
    outbox_id TEXT NOT NULL,
    action_kind TEXT NOT NULL CHECK(action_kind IN ('approve', 'deny', 'stop')),
    label TEXT NOT NULL,
    expected_channel_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_action_tokens_ask ON action_tokens(ask_ref);
  CREATE INDEX IF NOT EXISTS idx_action_tokens_outbox ON action_tokens(outbox_id);

  CREATE TABLE IF NOT EXISTS audience_cache (
    channel_id TEXT PRIMARY KEY,
    channel_kind TEXT NOT NULL CHECK(channel_kind IN ('dm', 'group', 'topic_group', 'internal', 'other')),
    has_external_org INTEGER NOT NULL CHECK(has_external_org IN (0, 1)),
    member_count INTEGER NOT NULL,
    observed_at INTEGER NOT NULL,
    ttl_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS receipt_notes (
    delivery_id TEXT NOT NULL,
    note_hash TEXT NOT NULL,
    note_text TEXT NOT NULL,
    stored_at INTEGER NOT NULL,
    PRIMARY KEY (delivery_id, note_hash)
  );
`;

function escapeSqlLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get();
  if (row !== undefined && typeof row === 'object' && row !== null && Object.hasOwn(row, 'user_version')) {
    const v: unknown = Reflect.get(row, 'user_version');
    if (typeof v === 'number') {
      return v;
    }
  }
  return 0;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName);
  return row !== undefined;
}

function runTxn<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}

/**
 * Sidecar SQLite store (`<dataDir>/outbox.db`, mode 0600, WAL, `user_version = 2`).
 * Performs a WAL-safe `VACUUM INTO` backup before one-way migration from Spec 005 (`user_version = 0`)
 * and quarantines pre-Spec-006 `pending` rows into `quarantined_legacy` so they never auto-send.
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
  `);

  const currentVersion = readUserVersion(db);
  let migratedFromLegacy = false;

  if (currentVersion > OUTBOX_SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `Unsupported future outbox.db schema version ${String(currentVersion)} (supported <= ${String(OUTBOX_SCHEMA_VERSION)})`,
    );
  }

  if (currentVersion < OUTBOX_SCHEMA_VERSION) {
    const hadLegacyOutbox = tableExists(db, 'outbox');
    if (hadLegacyOutbox) {
      migratedFromLegacy = true;
      const bakPath = join(resolved, 'outbox.db.v1.bak');
      if (existsSync(bakPath)) {
        unlinkSync(bakPath);
      }
      // WAL-safe snapshot backup capturing all committed WAL frames (Spec 006 §3.4)
      db.exec(`VACUUM INTO ${escapeSqlLiteral(bakPath)}`);
      if (existsSync(bakPath)) {
        chmodSync(bakPath, 0o600);
      }
    }

    runTxn(db, () => {
      if (hadLegacyOutbox) {
        db.exec(`ALTER TABLE outbox RENAME TO _outbox_legacy_v1`);
        db.exec(`DROP INDEX IF EXISTS idx_outbox_status_created`);
      }
      db.exec(CREATE_V2_TABLES_SQL);
      if (hadLegacyOutbox) {
        db.exec(`
          INSERT INTO outbox (
            outbox_id, origin, intent_id, command_id, party_id, delivery_id, item_id,
            kind, channel_id, payload_json, idempotency_key, idempotency_window_ms,
            audience_snapshot_json, status, attempt, fencing_epoch, first_attempt_at,
            next_retry_at, external_channel_id, external_message_id, external_thread_id,
            last_error, created_at, updated_at, sent_at, expires_at
          )
          SELECT
            outbox_id,
            'judged',
            intent_id,
            command_id,
            party_id,
            delivery_id,
            item_id,
            kind,
            NULL,
            payload_json,
            outbox_id,
            0,
            NULL,
            CASE WHEN status = 'pending' THEN 'quarantined_legacy' ELSE 'staged' END,
            0,
            NULL,
            NULL,
            NULL,
            NULL,
            NULL,
            NULL,
            CASE WHEN status = 'pending' THEN 'quarantined_from_spec005_migration' ELSE NULL END,
            created_at,
            created_at,
            NULL,
            NULL
          FROM _outbox_legacy_v1
        `);
        db.exec(`DROP TABLE _outbox_legacy_v1`);
      }
      db.exec(`PRAGMA user_version = ${String(OUTBOX_SCHEMA_VERSION)}`);
    });
  } else {
    db.exec(CREATE_V2_TABLES_SQL);
  }

  chmodSync(dbPath, 0o600);

  const stmtGetMeta = db.prepare(`SELECT value FROM meta WHERE key = ?`);
  const stmtSetMeta = db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`);

  const stmtInsertOutbox = db.prepare(`
    INSERT INTO outbox (
      outbox_id, origin, intent_id, command_id, party_id, delivery_id, item_id,
      kind, channel_id, payload_json, idempotency_key, idempotency_window_ms,
      audience_snapshot_json, status, attempt, fencing_epoch, first_attempt_at,
      next_retry_at, external_channel_id, external_message_id, external_thread_id,
      last_error, created_at, updated_at, sent_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, NULL, ?)
  `);
  const stmtPromote = db.prepare(
    `UPDATE outbox SET status = 'pending', updated_at = ? WHERE outbox_id = ? AND status = 'staged'`,
  );
  const stmtDelete = db.prepare(`DELETE FROM outbox WHERE outbox_id = ?`);
  const stmtGetOutbox = db.prepare(`SELECT * FROM outbox WHERE outbox_id = ?`);
  const stmtGetByCmd = db.prepare(`SELECT * FROM outbox WHERE command_id = ?`);
  const stmtListStagedAll = db.prepare(
    `SELECT * FROM outbox WHERE status = 'staged' ORDER BY created_at ASC, outbox_id ASC`,
  );
  const stmtListStagedByOrigin = db.prepare(
    `SELECT * FROM outbox WHERE status = 'staged' AND origin = ? ORDER BY created_at ASC, outbox_id ASC`,
  );
  const stmtListPending = db.prepare(
    `SELECT * FROM outbox WHERE status = 'pending' ORDER BY created_at ASC, outbox_id ASC LIMIT ?`,
  );
  const stmtListAllOutbox = db.prepare(
    `SELECT * FROM outbox ORDER BY created_at DESC, outbox_id DESC LIMIT ?`,
  );
  const stmtListSendingOldEpoch = db.prepare(
    `SELECT * FROM outbox WHERE status = 'sending' AND (fencing_epoch IS NULL OR fencing_epoch < ?)`,
  );
  const stmtListChannelPendingOrSending = db.prepare(
    `SELECT * FROM outbox WHERE status IN ('pending', 'sending') ORDER BY created_at ASC, outbox_id ASC`,
  );

  const stmtPutNote = db.prepare(`
    INSERT OR REPLACE INTO receipt_notes (delivery_id, note_hash, note_text, stored_at)
    VALUES (?, ?, ?, ?)
  `);
  const stmtGetNote = db.prepare(
    `SELECT note_text FROM receipt_notes WHERE delivery_id = ? AND note_hash = ?`,
  );

  const readMetaInt = (key: string, fallback = 0): number => {
    const row = stmtGetMeta.get(key);
    if (row === undefined || typeof row !== 'object' || row === null || !Object.hasOwn(row, 'value')) {
      return fallback;
    }
    const raw: unknown = Reflect.get(row, 'value');
    if (typeof raw !== 'string') return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isSafeInteger(n) ? n : fallback;
  };

  return {
    dbPath,
    migratedFromLegacy,

    getSchemaVersion(): number {
      return readUserVersion(db);
    },

    nextCounter(name: string): number {
      const key = `counter:${name}`;
      return runTxn(db, () => {
        const next = readMetaInt(key, 0) + 1;
        stmtSetMeta.run(key, String(next));
        return next;
      });
    },

    getCurrentEpoch(): number {
      return readMetaInt('fencing_epoch', 0);
    },

    openEpoch(workerId: string, now: number) {
      return runTxn(db, () => {
        const nextEpoch = readMetaInt('fencing_epoch', 0) + 1;
        stmtSetMeta.run('fencing_epoch', String(nextEpoch));
        stmtSetMeta.run('fencing_worker', workerId);
        stmtSetMeta.run('fencing_opened_at', String(now));

        const orphaned = stmtListSendingOldEpoch.all(nextEpoch).map(parseOutboxRow);
        let recoveredPending = 0;
        let transitionedAmbiguous = 0;

        const stmtRecover = db.prepare(`
          UPDATE outbox
          SET status = 'pending', fencing_epoch = NULL, next_retry_at = ?, updated_at = ?
          WHERE outbox_id = ?
        `);
        const stmtAmbiguous = db.prepare(`
          UPDATE outbox
          SET status = 'ambiguous', last_error = ?, updated_at = ?
          WHERE outbox_id = ?
        `);

        for (const row of orphaned) {
          const withinIdemWindow =
            row.idempotencyWindowMs > 0 &&
            (row.idempotencyWindowMs >= Number.MAX_SAFE_INTEGER ||
              (row.firstAttemptAt !== null && now - row.firstAttemptAt < row.idempotencyWindowMs));
          if (withinIdemWindow) {
            stmtRecover.run(now, now, row.outboxId);
            recoveredPending += 1;
          } else {
            stmtAmbiguous.run('epoch_changed_without_valid_idempotency_window', now, row.outboxId);
            transitionedAmbiguous += 1;
          }
        }

        return { epoch: nextEpoch, recoveredPending, transitionedAmbiguous };
      });
    },

    stageOutbox(input: StageOutboxInput): void {
      const existing = stmtGetByCmd.get(input.commandId);
      if (existing !== undefined) {
        const parsed = parseOutboxRow(existing);
        if (parsed.outboxId === input.outboxId) {
          return;
        }
        throw new Error(
          `Outbox command_id conflict: '${input.commandId}' already belongs to '${parsed.outboxId}', not '${input.outboxId}'`,
        );
      }
      stmtInsertOutbox.run(
        input.outboxId,
        input.origin ?? 'judged',
        input.intentId,
        input.commandId,
        input.partyId,
        input.deliveryId ?? null,
        input.itemId ?? null,
        input.kind,
        input.channelId ?? null,
        input.payloadJson,
        input.idempotencyKey ?? input.outboxId,
        input.idempotencyWindowMs ?? 0,
        input.audienceSnapshotJson ?? null,
        input.initialStatus ?? 'staged',
        input.createdAt,
        input.createdAt,
        input.expiresAt ?? null,
      );
    },

    promoteOutbox(outboxId: string, now?: number): void {
      stmtPromote.run(now ?? Date.now(), outboxId);
    },

    deleteOutbox(outboxId: string): void {
      stmtDelete.run(outboxId);
    },

    getOutbox(outboxId: string): OutboxRow | undefined {
      const row = stmtGetOutbox.get(outboxId);
      return row === undefined ? undefined : parseOutboxRow(row);
    },

    getOutboxByCommandId(commandId: string): OutboxRow | undefined {
      const row = stmtGetByCmd.get(commandId);
      return row === undefined ? undefined : parseOutboxRow(row);
    },

    listStagedOutbox(origin?: OutboxOrigin): readonly OutboxRow[] {
      const rows =
        origin === undefined ? stmtListStagedAll.all() : stmtListStagedByOrigin.all(origin);
      return rows.map(parseOutboxRow);
    },

    listPendingOutbox(limit = 100): readonly OutboxRow[] {
      return stmtListPending.all(limit).map(parseOutboxRow);
    },

    listOutbox(statuses?: readonly OutboxStatus[], limit = 100): readonly OutboxRow[] {
      if (statuses === undefined || statuses.length === 0) {
        return stmtListAllOutbox.all(limit).map(parseOutboxRow);
      }
      const placeholders = statuses.map(() => '?').join(', ');
      const stmt = db.prepare(
        `SELECT * FROM outbox WHERE status IN (${placeholders}) ORDER BY created_at DESC, outbox_id DESC LIMIT ?`,
      );
      return stmt.all(...statuses, limit).map(parseOutboxRow);
    },

    countByStatus(): OutboxCounts {
      const counts = {
        staged: 0,
        pending: 0,
        sending: 0,
        sent: 0,
        shadow_suppressed: 0,
        ambiguous: 0,
        failed_permanent: 0,
        quarantined_legacy: 0,
        audience_drifted: 0,
      };
      const rows = db.prepare(`SELECT status, COUNT(*) AS cnt FROM outbox GROUP BY status`).all();
      for (const raw of rows) {
        if (raw === null || typeof raw !== 'object') continue;
        const st = parseOutboxStatus(readStr(raw, 'status'));
        const cnt = readNum(raw, 'cnt');
        counts[st] = cnt;
      }
      return counts;
    },

    claimOutboxBatch(opts) {
      const limit = opts.limit ?? 20;
      return runTxn(db, () => {
        const currentEpoch = readMetaInt('fencing_epoch', 0);
        if (currentEpoch === 0 || opts.epoch !== currentEpoch) {
          throw new Error(
            `Stale or invalid fencing epoch ${String(opts.epoch)} (current=${String(currentEpoch)})`,
          );
        }

        const activeRows = stmtListChannelPendingOrSending.all().map(parseOutboxRow);
        // Per-channel FIFO: only `sending` and earlier `pending` rows block a channel.
        // `ambiguous` rows deliberately do NOT block subsequent messages (Spec 006 P1-5).
        const blockedChannels = new Set<string>();
        const claimed: OutboxRow[] = [];
        const needsRefreshSet = new Set<string>();
        const driftedRows: Array<{ readonly row: OutboxRow; readonly reason: string }> = [];

        const stmtClaim = db.prepare(`
          UPDATE outbox
          SET status = 'sending',
              fencing_epoch = ?,
              attempt = attempt + 1,
              first_attempt_at = COALESCE(first_attempt_at, ?),
              updated_at = ?
          WHERE outbox_id = ? AND status = 'pending'
        `);
        const stmtDrift = db.prepare(`
          UPDATE outbox
          SET status = 'audience_drifted', last_error = ?, updated_at = ?
          WHERE outbox_id = ? AND status = 'pending'
        `);

        for (const row of activeRows) {
          const chKey = row.channelId ?? 'web:control';
          if (row.status === 'sending') {
            blockedChannels.add(chKey);
            continue;
          }
          if (blockedChannels.has(chKey)) {
            continue;
          }
          if (opts.channelPrefixes !== undefined && opts.channelPrefixes.length > 0) {
            const matched = opts.channelPrefixes.some((pfx) => chKey.startsWith(pfx));
            if (!matched) {
              continue;
            }
          }
          if (row.nextRetryAt !== null && row.nextRetryAt > opts.now) {
            // Earlier pending retryable row holds FIFO order for this channel
            blockedChannels.add(chKey);
            continue;
          }

          if (opts.checkAudience !== undefined) {
            const audCheck = opts.checkAudience(row);
            if (audCheck.kind === 'needs_refresh') {
              needsRefreshSet.add(audCheck.channelId);
              blockedChannels.add(chKey);
              continue;
            }
            if (audCheck.kind === 'drifted') {
              stmtDrift.run(audCheck.reason, opts.now, row.outboxId);
              driftedRows.push({ row, reason: audCheck.reason });
              continue;
            }
          }

          if (claimed.length >= limit) {
            blockedChannels.add(chKey);
            continue;
          }

          const res = stmtClaim.run(opts.epoch, opts.now, opts.now, row.outboxId);
          if (Number(res.changes) === 1) {
            blockedChannels.add(chKey);
            const updated = stmtGetOutbox.get(row.outboxId);
            if (updated !== undefined) {
              claimed.push(parseOutboxRow(updated));
            }
          }
        }

        return {
          claimed,
          needsAudienceRefresh: Array.from(needsRefreshSet),
          driftedRows,
        };
      });
    },

    ackOutbox(input) {
      return runTxn(db, () => {
        const raw = stmtGetOutbox.get(input.outboxId);
        if (raw === undefined) {
          return { ok: false, reason: 'not_found' };
        }
        const row = parseOutboxRow(raw);
        if (row.status === 'sent') {
          return { ok: true, staleEpochAccepted: false };
        }
        const currentEpoch = readMetaInt('fencing_epoch', 0);
        const isCurrentEpoch =
          row.status === 'sending' &&
          row.fencingEpoch === input.epoch &&
          input.epoch === currentEpoch;
        // Stale-epoch ack is accepted as factual delivery evidence (ambiguous -> sent, Spec 006 P1-5)
        const isStaleEvidence =
          (row.status === 'ambiguous' || row.status === 'sending') &&
          input.epoch < currentEpoch;

        if (!isCurrentEpoch && !isStaleEvidence) {
          return {
            ok: false,
            reason: `invalid_ack_state:${row.status}:epoch_${String(input.epoch)}_vs_${String(currentEpoch)}`,
          };
        }

        db.prepare(`
          UPDATE outbox
          SET status = 'sent',
              external_channel_id = ?,
              external_message_id = ?,
              external_thread_id = ?,
              last_error = NULL,
              sent_at = ?,
              updated_at = ?
          WHERE outbox_id = ?
        `).run(
          input.externalChannelId,
          input.externalMessageId,
          input.externalThreadId ?? null,
          input.now,
          input.now,
          input.outboxId,
        );

        return { ok: true, staleEpochAccepted: isStaleEvidence };
      });
    },

    failOutbox(input) {
      return runTxn(db, () => {
        const currentEpoch = readMetaInt('fencing_epoch', 0);
        const raw = stmtGetOutbox.get(input.outboxId);
        if (raw === undefined) {
          return { ok: false, reason: 'not_found' };
        }
        const row = parseOutboxRow(raw);
        if (
          row.status !== 'sending' ||
          row.fencingEpoch !== input.epoch ||
          input.epoch !== currentEpoch
        ) {
          return {
            ok: false,
            reason: `stale_or_invalid_fail:${row.status}:epoch_${String(input.epoch)}_vs_${String(currentEpoch)}`,
          };
        }

        const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
        let nextStatus: OutboxStatus;
        let nextRetryAt: number | null = null;
        let nextAttempt = row.attempt;

        switch (input.errorKind) {
          case 'rate_limited': {
            // 429 deferral must NOT burn attempt budget (Spec 006 §3.4)
            nextStatus = 'pending';
            nextAttempt = Math.max(0, row.attempt - 1);
            nextRetryAt = input.now + (input.retryAfterMs ?? 5_000);
            break;
          }
          case 'auth_paused': {
            nextStatus = 'pending';
            nextAttempt = Math.max(0, row.attempt - 1);
            nextRetryAt = input.now + (input.retryAfterMs ?? 30_000);
            break;
          }
          case 'retryable_pre_send': {
            if (row.attempt >= maxAttempts) {
              nextStatus = 'failed_permanent';
            } else {
              nextStatus = 'pending';
              const backoffMs = Math.min(60_000, 500 * Math.pow(2, Math.max(0, row.attempt - 1)));
              nextRetryAt = input.now + (input.retryAfterMs ?? backoffMs);
            }
            break;
          }
          case 'permanent': {
            nextStatus = 'failed_permanent';
            break;
          }
          case 'ambiguous': {
            nextStatus = 'ambiguous';
            break;
          }
        }

        db.prepare(`
          UPDATE outbox
          SET status = ?,
              attempt = ?,
              fencing_epoch = CASE WHEN ? = 'pending' THEN NULL ELSE fencing_epoch END,
              next_retry_at = ?,
              last_error = ?,
              updated_at = ?
          WHERE outbox_id = ?
        `).run(
          nextStatus,
          nextAttempt,
          nextStatus,
          nextRetryAt,
          input.errorMessage.slice(0, 1000),
          input.now,
          input.outboxId,
        );

        return { ok: true, status: nextStatus, nextRetryAt };
      });
    },

    markShadowSuppressed(input) {
      return runTxn(db, () => {
        const currentEpoch = readMetaInt('fencing_epoch', 0);
        const raw = stmtGetOutbox.get(input.outboxId);
        if (raw === undefined) {
          return { ok: false, reason: 'not_found' };
        }
        const row = parseOutboxRow(raw);
        if (
          row.status !== 'sending' ||
          row.fencingEpoch !== input.epoch ||
          input.epoch !== currentEpoch
        ) {
          return { ok: false, reason: 'stale_or_invalid_shadow_state' };
        }
        db.prepare(`
          UPDATE outbox
          SET status = 'shadow_suppressed',
              last_error = ?,
              updated_at = ?
          WHERE outbox_id = ?
        `).run(input.renderedPreview.slice(0, 2000), input.now, input.outboxId);
        return { ok: true };
      });
    },

    resolveAmbiguous(input) {
      return runTxn(db, () => {
        const raw = stmtGetOutbox.get(input.outboxId);
        if (raw === undefined) {
          return { ok: false, reason: 'not_found' };
        }
        const row = parseOutboxRow(raw);
        if (input.resolution === 'release_quarantine') {
          if (row.status !== 'quarantined_legacy') {
            return { ok: false, reason: `cannot_release_status_${row.status}` };
          }
          db.prepare(`
            UPDATE outbox
            SET status = 'pending', last_error = NULL, updated_at = ?
            WHERE outbox_id = ?
          `).run(input.now, input.outboxId);
          return { ok: true, status: 'pending' };
        }

        if (row.status !== 'ambiguous' && row.status !== 'quarantined_legacy') {
          return { ok: false, reason: `cannot_resolve_status_${row.status}` };
        }

        if (input.resolution === 'confirm_sent') {
          db.prepare(`
            UPDATE outbox
            SET status = 'sent',
                external_channel_id = COALESCE(?, external_channel_id),
                external_message_id = COALESCE(?, external_message_id),
                last_error = ?,
                sent_at = ?,
                updated_at = ?
            WHERE outbox_id = ?
          `).run(
            input.externalChannelId ?? null,
            input.externalMessageId ?? null,
            input.note ?? 'confirmed_sent_by_owner',
            input.now,
            input.now,
            input.outboxId,
          );
          return { ok: true, status: 'sent' };
        }

        if (input.resolution === 'abandon') {
          db.prepare(`
            UPDATE outbox
            SET status = 'failed_permanent',
                last_error = ?,
                updated_at = ?
            WHERE outbox_id = ?
          `).run(input.note ?? 'abandoned_by_owner', input.now, input.outboxId);
          return { ok: true, status: 'failed_permanent' };
        }

        const newIdemKey = `${row.outboxId}:retry:${String(input.now)}`;
        db.prepare(`
          UPDATE outbox
          SET status = 'pending',
              idempotency_key = ?,
              fencing_epoch = NULL,
              first_attempt_at = NULL,
              next_retry_at = ?,
              last_error = ?,
              updated_at = ?
          WHERE outbox_id = ?
        `).run(newIdemKey, input.now, input.note ?? 'force_resend_by_owner', input.now, input.outboxId);
        return { ok: true, status: 'pending' };
      });
    },

    createPendingAsk(input: CreatePendingAskInput): void {
      db.prepare(`
        INSERT INTO pending_asks (
          ask_ref, ask_kind, generation, call_key, party_id, session_id, delivery_id,
          item_id, item_id_provenance, content_hash, allowed_tags_json, frozen_payload_json,
          audience_snapshot_json, target_channel_id, preview_text, full_text,
          truncated_for_external, status, approved_at, resolved_by, resolution_summary,
          new_outbox_id, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, NULL, NULL, ?, ?, ?)
      `).run(
        input.askRef,
        input.askKind,
        input.generation,
        input.callKey,
        input.partyId,
        input.sessionId ?? null,
        input.deliveryId ?? null,
        input.itemId ?? null,
        input.itemIdProvenance ?? null,
        input.contentHash,
        input.allowedTagsJson,
        input.frozenPayloadJson,
        input.audienceSnapshotJson ?? null,
        input.targetChannelId ?? null,
        input.previewText,
        input.fullText,
        input.truncatedForExternal ? 1 : 0,
        input.expiresAt,
        input.createdAt,
        input.createdAt,
      );
    },

    getPendingAsk(askRef: string): PendingAskRow | undefined {
      const row = db.prepare(`SELECT * FROM pending_asks WHERE ask_ref = ?`).get(askRef);
      return row === undefined ? undefined : parsePendingAskRow(row);
    },

    getLatestPendingAskByCallKey(callKey: string): PendingAskRow | undefined {
      const row = db
        .prepare(`SELECT * FROM pending_asks WHERE call_key = ? ORDER BY generation DESC LIMIT 1`)
        .get(callKey);
      return row === undefined ? undefined : parsePendingAskRow(row);
    },

    findOpenApprovedTicket(
      partyId: string,
      itemId: string,
      contentHash: string,
      now: number,
    ): PendingAskRow | undefined {
      const row = db
        .prepare(`
          SELECT * FROM pending_asks
          WHERE party_id = ?
            AND item_id = ?
            AND content_hash = ?
            AND status = 'approved_ticket'
            AND expires_at > ?
          ORDER BY created_at DESC
          LIMIT 1
        `)
        .get(partyId, itemId, contentHash, now);
      return row === undefined ? undefined : parsePendingAskRow(row);
    },

    listPendingAsks(limit = 100): readonly PendingAskRow[] {
      return db
        .prepare(`SELECT * FROM pending_asks ORDER BY created_at DESC LIMIT ?`)
        .all(limit)
        .map(parsePendingAskRow);
    },

    listExecutingPendingAsks(): readonly PendingAskRow[] {
      return db
        .prepare(`SELECT * FROM pending_asks WHERE status = 'executing' ORDER BY created_at ASC`)
        .all()
        .map(parsePendingAskRow);
    },

    casPendingAskStatus(input): boolean {
      const res =
        input.requireUnexpiredAt !== undefined
          ? db
              .prepare(`
                UPDATE pending_asks
                SET status = ?,
                    resolved_by = COALESCE(?, resolved_by),
                    approved_at = COALESCE(?, approved_at),
                    resolution_summary = COALESCE(?, resolution_summary),
                    new_outbox_id = COALESCE(?, new_outbox_id),
                    updated_at = ?
                WHERE ask_ref = ? AND status = ? AND expires_at > ?
              `)
              .run(
                input.toStatus,
                input.resolvedBy ?? null,
                input.approvedAt ?? null,
                input.resolutionSummary ?? null,
                input.newOutboxId ?? null,
                input.now,
                input.askRef,
                input.fromStatus,
                input.requireUnexpiredAt,
              )
          : db
              .prepare(`
                UPDATE pending_asks
                SET status = ?,
                    resolved_by = COALESCE(?, resolved_by),
                    approved_at = COALESCE(?, approved_at),
                    resolution_summary = COALESCE(?, resolution_summary),
                    new_outbox_id = COALESCE(?, new_outbox_id),
                    updated_at = ?
                WHERE ask_ref = ? AND status = ?
              `)
              .run(
                input.toStatus,
                input.resolvedBy ?? null,
                input.approvedAt ?? null,
                input.resolutionSummary ?? null,
                input.newOutboxId ?? null,
                input.now,
                input.askRef,
                input.fromStatus,
              );
      return Number(res.changes) === 1;
    },

    updatePendingAskState(input): void {
      db.prepare(`
        UPDATE pending_asks
        SET status = ?,
            resolution_summary = COALESCE(?, resolution_summary),
            new_outbox_id = COALESCE(?, new_outbox_id),
            updated_at = ?
        WHERE ask_ref = ?
      `).run(
        input.status,
        input.resolutionSummary ?? null,
        input.newOutboxId ?? null,
        input.now,
        input.askRef,
      );
    },

    createActionToken(input): ActionTokenRow {
      const tokenId = `act_${randomBytes(16).toString('hex')}`;
      db.prepare(`
        INSERT INTO action_tokens (
          token_id, ask_ref, outbox_id, action_kind, label, expected_channel_id, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        tokenId,
        input.askRef,
        input.outboxId,
        input.actionKind,
        input.label,
        input.expectedChannelId,
        input.expiresAt,
        input.createdAt,
      );
      return {
        tokenId,
        askRef: input.askRef,
        outboxId: input.outboxId,
        actionKind: input.actionKind,
        label: input.label,
        expectedChannelId: input.expectedChannelId,
        expiresAt: input.expiresAt,
        createdAt: input.createdAt,
      };
    },

    getActionToken(tokenId: string): ActionTokenRow | undefined {
      const row = db.prepare(`SELECT * FROM action_tokens WHERE token_id = ?`).get(tokenId);
      return row === undefined ? undefined : parseActionTokenRow(row);
    },

    listActionTokensForAsk(askRef: string): readonly ActionTokenRow[] {
      return db
        .prepare(`SELECT * FROM action_tokens WHERE ask_ref = ? ORDER BY created_at ASC, token_id ASC`)
        .all(askRef)
        .map(parseActionTokenRow);
    },

    listActionTokensForOutbox(outboxId: string): readonly ActionTokenRow[] {
      return db
        .prepare(`SELECT * FROM action_tokens WHERE outbox_id = ? ORDER BY created_at ASC, token_id ASC`)
        .all(outboxId)
        .map(parseActionTokenRow);
    },

    upsertAudienceCache(entry: AudienceCacheRow): void {
      db.prepare(`
        INSERT OR REPLACE INTO audience_cache (
          channel_id, channel_kind, has_external_org, member_count, observed_at, ttl_ms
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        entry.channelId,
        entry.channelKind,
        entry.hasExternalOrg ? 1 : 0,
        entry.memberCount,
        entry.observedAt,
        entry.ttlMs,
      );
    },

    getAudienceCache(channelId: string): AudienceCacheRow | undefined {
      const row = db
        .prepare(`SELECT * FROM audience_cache WHERE channel_id = ?`)
        .get(channelId);
      return row === undefined ? undefined : parseAudienceCacheRow(row);
    },

    scrubExpiredPayloads(now: number, retentionMs: number): number {
      const cutoff = now - retentionMs;
      return runTxn(db, () => {
        const res1 = db
          .prepare(`
            UPDATE outbox
            SET payload_json = '{"redacted":true,"reason":"expired"}'
            WHERE status IN ('sent', 'failed_permanent', 'shadow_suppressed', 'audience_drifted')
              AND updated_at < ?
              AND payload_json != '{"redacted":true,"reason":"expired"}'
          `)
          .run(cutoff);
        const res2 = db
          .prepare(`
            UPDATE pending_asks
            SET frozen_payload_json = '{"redacted":true,"reason":"expired"}',
                full_text = '[expired]',
                preview_text = '[expired]'
            WHERE status IN ('approved_completed', 'approved_but_blocked', 'denied', 'expired')
              AND updated_at < ?
              AND full_text != '[expired]'
          `)
          .run(cutoff);
        return Number(res1.changes) + Number(res2.changes);
      });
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
