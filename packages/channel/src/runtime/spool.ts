import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SheepdogRpcError, type SheepdogClient } from '@sheepdog/client';
import {
  buildFullSkeleton,
  makeRecordCommandId,
  makeRedactCommandId,
  makeReviseCommandId,
  makeSignalId,
  prepareUpsertBody,
  type SignalSkeletonBase,
  type SourceRecord,
} from '@sheepdog/intake';
import type {
  ChannelInboundEvent,
  ChannelPlatform,
  ChannelSignalAttachment,
} from '../index.js';

export const DEFAULT_MAX_SPOOL_ENTRIES = 10_000;

export interface SpooledEventRow {
  readonly spoolId: number;
  readonly dedupKey: string;
  readonly platform: ChannelPlatform;
  readonly eventType: ChannelInboundEvent['type'];
  readonly payloadJson: string;
  readonly createdAt: number;
  readonly ingestedAt: number | null;
}

export class SpoolOverflowError extends Error {
  constructor(limit: number) {
    super(`Channel inbound spool reached capacity (${String(limit)} pending entries)`);
    this.name = 'SpoolOverflowError';
  }
}

export class SpoolLockBusyError extends Error {
  constructor(lockPath: string, ownerPid: number | null) {
    super(
      `Channel spool is already locked at '${lockPath}'${ownerPid !== null ? ` by live PID ${String(ownerPid)}` : ''}`,
    );
    this.name = 'SpoolLockBusyError';
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (
      err !== null &&
      typeof err === 'object' &&
      'code' in err &&
      err.code === 'EPERM'
    );
  }
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

function acquireSpoolLock(dataDir: string): () => void {
  const lockPath = join(dataDir, '.channel-spool.lock');
  const myPid = process.pid;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: myPid, startedAt: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          // Verify lockfile still belongs to our PID before unlinking (prevents deleting another process's lock)
          const raw: unknown = JSON.parse(readFileSync(lockPath, 'utf8'));
          if (
            raw !== null &&
            typeof raw === 'object' &&
            Object.hasOwn(raw, 'pid') &&
            Reflect.get(raw, 'pid') === myPid
          ) {
            unlinkSync(lockPath);
          }
        } catch {
          // ignore cleanup failure
        }
      };
    } catch (err) {
      const code =
        err !== null && typeof err === 'object' && 'code' in err ? err.code : undefined;
      if (code !== 'EEXIST') {
        throw err;
      }
      let ownerPid: number | null = null;
      try {
        const raw: unknown = JSON.parse(readFileSync(lockPath, 'utf8'));
        if (raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'pid')) {
          const p: unknown = Reflect.get(raw, 'pid');
          if (typeof p === 'number') {
            ownerPid = p;
          }
        }
      } catch {
        ownerPid = null;
      }
      if (ownerPid !== null && isPidAlive(ownerPid)) {
        throw new SpoolLockBusyError(lockPath, ownerPid);
      }
      // Stale lock from crashed worker -> remove and retry once
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore race
      }
    }
  }
  throw new SpoolLockBusyError(lockPath, null);
}

function deriveDedupKey(ev: ChannelInboundEvent): string {
  switch (ev.type) {
    case 'message_upsert':
      return `upsert:${ev.channelId}:${ev.sourceId}`;
    case 'message_revise':
      return `revise:${ev.channelId}:${ev.sourceId}:${String(ev.revisedAt)}`;
    case 'message_redact':
      return `redact:${ev.channelId}:${ev.sourceId}`;
    case 'reaction_added':
      return `reaction:${ev.channelId}:${ev.targetMessageId}:${ev.senderRef}:${ev.reaction}:${String(ev.reactedAt)}`;
    case 'action_callback':
      return `action:${ev.platform}:${ev.callbackId}`;
    case 'audience_changed':
      return `audience:${ev.platform}:${ev.channelId}:${String(ev.observedAt)}`;
  }
}

function scopedSourceIdForChannel(channelId: string, sourceId: string): string {
  return `${channelId}:${sourceId}`;
}

function readStrCol(r: object, k: string): string {
  const v: unknown = Reflect.get(r, k);
  if (typeof v !== 'string') throw new Error(`Expected string for '${k}'`);
  return v;
}

function readNumCol(r: object, k: string): number {
  const v: unknown = Reflect.get(r, k);
  if (typeof v !== 'number') throw new Error(`Expected number for '${k}'`);
  return v;
}

function readNullableNumCol(r: object, k: string): number | null {
  const v: unknown = Reflect.get(r, k);
  if (v === null || v === undefined) return null;
  if (typeof v !== 'number') throw new Error(`Expected number|null for '${k}'`);
  return v;
}

function parsePlatform(raw: string): ChannelPlatform {
  if (raw === 'web' || raw === 'slack' || raw === 'telegram' || raw === 'lark') {
    return raw;
  }
  throw new Error(`Invalid spooled platform '${raw}'`);
}

function parseEventType(raw: string): ChannelInboundEvent['type'] {
  if (
    raw === 'message_upsert' ||
    raw === 'message_revise' ||
    raw === 'message_redact' ||
    raw === 'reaction_added' ||
    raw === 'action_callback' ||
    raw === 'audience_changed'
  ) {
    return raw;
  }
  throw new Error(`Invalid spooled event type '${raw}'`);
}

function parseSpoolRow(raw: unknown): SpooledEventRow {
  if (raw === null || typeof raw !== 'object') {
    throw new Error('Unexpected non-object row in channel_spool');
  }
  return {
    spoolId: readNumCol(raw, 'spool_id'),
    dedupKey: readStrCol(raw, 'dedup_key'),
    platform: parsePlatform(readStrCol(raw, 'platform')),
    eventType: parseEventType(readStrCol(raw, 'event_type')),
    payloadJson: readStrCol(raw, 'payload_json'),
    createdAt: readNumCol(raw, 'created_at'),
    ingestedAt: readNullableNumCol(raw, 'ingested_at'),
  };
}

export interface ChannelInboundSpoolOptions {
  readonly dataDir: string;
  readonly maxPendingEntries?: number;
  readonly acquireLock?: boolean;
}

/**
 * Durable SQLite inbound spool (`<dataDir>/channel-spool.db`, mode 0600, WAL + `synchronous = FULL`).
 * Guarantees Spool-Before-ACK (Spec 006 Source E / M15): push/poll plugins commit inbound events
 * here BEFORE returning Slack `envelope_id` ACK, Lark 3s ACK, or advancing Telegram `offset`.
 */
export class ChannelInboundSpool {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly maxPendingEntries: number;
  private readonly releaseLock: (() => void) | null;
  private closed = false;

  constructor(options: ChannelInboundSpoolOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new Error('dataDir is required and has no default');
    }
    const resolved = resolve(options.dataDir);
    ensureDir0700(resolved);
    this.releaseLock = options.acquireLock === false ? null : acquireSpoolLock(resolved);
    this.maxPendingEntries = options.maxPendingEntries ?? DEFAULT_MAX_SPOOL_ENTRIES;
    this.dbPath = join(resolved, 'channel-spool.db');
    try {
      this.db = new DatabaseSync(this.dbPath);
      if (existsSync(this.dbPath)) {
        chmodSync(this.dbPath, 0o600);
      }
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS inbound_spool (
          spool_id INTEGER PRIMARY KEY AUTOINCREMENT,
          dedup_key TEXT NOT NULL UNIQUE,
          platform TEXT NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          ingested_at INTEGER,
          dead_lettered_at INTEGER,
          dead_letter_reason TEXT,
          attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS channel_cursors (
          cursor_key TEXT PRIMARY KEY,
          cursor_value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      // Backfill columns cleanly if opening an older spool database
      const cols = this.db.prepare(`PRAGMA table_info(inbound_spool)`).all();
      const colNames = new Set<string>();
      for (const r of cols) {
        if (r !== null && typeof r === 'object') {
          const nameVal: unknown = Reflect.get(r, 'name');
          if (typeof nameVal === 'string') {
            colNames.add(nameVal);
          }
        }
      }
      if (!colNames.has('dead_lettered_at')) {
        this.db.exec(`ALTER TABLE inbound_spool ADD COLUMN dead_lettered_at INTEGER`);
      }
      if (!colNames.has('dead_letter_reason')) {
        this.db.exec(`ALTER TABLE inbound_spool ADD COLUMN dead_letter_reason TEXT`);
      }
      if (!colNames.has('attempts')) {
        this.db.exec(`ALTER TABLE inbound_spool ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`);
      }
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_inbound_spool_pending ON inbound_spool(ingested_at, dead_lettered_at, spool_id)`,
      );
      chmodSync(this.dbPath, 0o600);
    } catch (err) {
      this.releaseLock?.();
      throw err;
    }
  }

  countPending(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM inbound_spool WHERE ingested_at IS NULL AND dead_lettered_at IS NULL`,
      )
      .get();
    if (row !== undefined && typeof row === 'object' && row !== null && Object.hasOwn(row, 'cnt')) {
      const n: unknown = Reflect.get(row, 'cnt');
      if (typeof n === 'number') return n;
    }
    return 0;
  }

  countDeadLettered(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM inbound_spool WHERE dead_lettered_at IS NOT NULL`)
      .get();
    if (row !== undefined && typeof row === 'object' && row !== null && Object.hasOwn(row, 'cnt')) {
      const n: unknown = Reflect.get(row, 'cnt');
      if (typeof n === 'number') return n;
    }
    return 0;
  }

  /**
   * Durably appends an inbound event (committed + synced under `synchronous = FULL`) BEFORE ACK.
   * Returns `{ inserted: false }` idempotently if `dedupKey` already exists.
   */
  appendInbound(event: ChannelInboundEvent, now: number = Date.now()): {
    readonly inserted: boolean;
    readonly dedupKey: string;
  } {
    const dedupKey = deriveDedupKey(event);
    const existing = this.db
      .prepare(`SELECT spool_id FROM inbound_spool WHERE dedup_key = ?`)
      .get(dedupKey);
    if (existing !== undefined) {
      return { inserted: false, dedupKey };
    }
    if (this.countPending() >= this.maxPendingEntries) {
      throw new SpoolOverflowError(this.maxPendingEntries);
    }
    // Strip non-serializable callback closure before JSON storage
    const serializable =
      event.type === 'action_callback'
        ? {
            type: event.type,
            platform: event.platform,
            callbackId: event.callbackId,
            tokenId: event.tokenId,
            senderSource: event.senderSource,
            senderRef: event.senderRef,
            externalChannelId: event.externalChannelId,
            externalMessageId: event.externalMessageId,
            clickedAt: event.clickedAt,
          }
        : event;
    this.db
      .prepare(`
        INSERT INTO inbound_spool (dedup_key, platform, event_type, payload_json, created_at, ingested_at)
        VALUES (?, ?, ?, ?, ?, NULL)
      `)
      .run(dedupKey, event.platform, event.type, JSON.stringify(serializable), now);
    return { inserted: true, dedupKey };
  }

  pollPending(limit = 50): readonly SpooledEventRow[] {
    return this.db
      .prepare(`
        SELECT * FROM inbound_spool
        WHERE ingested_at IS NULL AND dead_lettered_at IS NULL
        ORDER BY spool_id ASC
        LIMIT ?
      `)
      .all(limit)
      .map(parseSpoolRow);
  }

  markIngested(spoolId: number, now: number = Date.now()): void {
    this.db
      .prepare(`UPDATE inbound_spool SET ingested_at = ? WHERE spool_id = ?`)
      .run(now, spoolId);
  }

  markDeadLetter(spoolId: number, reason: string, now: number = Date.now()): void {
    this.db
      .prepare(
        `UPDATE inbound_spool SET dead_lettered_at = ?, dead_letter_reason = ? WHERE spool_id = ?`,
      )
      .run(now, reason.slice(0, 1000), spoolId);
  }

  incrementAttempts(spoolId: number): number {
    this.db
      .prepare(`UPDATE inbound_spool SET attempts = attempts + 1 WHERE spool_id = ?`)
      .run(spoolId);
    const row = this.db
      .prepare(`SELECT attempts FROM inbound_spool WHERE spool_id = ?`)
      .get(spoolId);
    if (row !== undefined && typeof row === 'object' && row !== null && Object.hasOwn(row, 'attempts')) {
      const n: unknown = Reflect.get(row, 'attempts');
      if (typeof n === 'number') return n;
    }
    return 1;
  }

  getCursor(key: string): string | null {
    const row = this.db
      .prepare(`SELECT cursor_value FROM channel_cursors WHERE cursor_key = ?`)
      .get(key);
    if (row !== undefined && typeof row === 'object' && row !== null && Object.hasOwn(row, 'cursor_value')) {
      const v: unknown = Reflect.get(row, 'cursor_value');
      return typeof v === 'string' ? v : null;
    }
    return null;
  }

  setCursor(key: string, value: string, now: number = Date.now()): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO channel_cursors (cursor_key, cursor_value, updated_at)
        VALUES (?, ?, ?)
      `)
      .run(key, value, now);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } finally {
      this.releaseLock?.();
    }
  }
}

function parseAttachmentsArray(raw: unknown): readonly ChannelSignalAttachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChannelSignalAttachment[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const id: unknown = Reflect.get(item, 'id');
    const mimeType: unknown = Reflect.get(item, 'mimeType');
    const bytes: unknown = Reflect.get(item, 'bytes');
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      typeof mimeType !== 'string' ||
      mimeType.length === 0 ||
      typeof bytes !== 'number' ||
      !Number.isFinite(bytes) ||
      bytes < 0
    ) {
      continue;
    }
    const localPath: unknown = Reflect.get(item, 'localPath');
    const name: unknown = Reflect.get(item, 'name');
    out.push({
      id,
      mimeType,
      bytes,
      ...(typeof localPath === 'string' ? { localPath } : {}),
      ...(typeof name === 'string' ? { name } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function parseInboundFromJson(json: string): ChannelInboundEvent | null {
  try {
    const raw: unknown = JSON.parse(json);
    if (raw === null || typeof raw !== 'object' || !Object.hasOwn(raw, 'type')) return null;
    const t: unknown = Reflect.get(raw, 'type');
    const platformRaw: unknown = Reflect.get(raw, 'platform');
    if (
      platformRaw !== 'web' &&
      platformRaw !== 'slack' &&
      platformRaw !== 'telegram' &&
      platformRaw !== 'lark'
    ) {
      return null;
    }
    if (t === 'message_upsert') {
      const sourceId: unknown = Reflect.get(raw, 'sourceId');
      const channelId: unknown = Reflect.get(raw, 'channelId');
      const channelKind: unknown = Reflect.get(raw, 'channelKind');
      const dmPeerRaw: unknown = Reflect.get(raw, 'dmPeer');
      const senderRef: unknown = Reflect.get(raw, 'senderRef');
      const senderKind: unknown = Reflect.get(raw, 'senderKind');
      const isSelfBot: unknown = Reflect.get(raw, 'isSelfBot');
      const sentAt: unknown = Reflect.get(raw, 'sentAt');
      const body: unknown = Reflect.get(raw, 'body');
      const contentTypeRaw: unknown = Reflect.get(raw, 'contentType');
      const mentionsRaw: unknown = Reflect.get(raw, 'mentions');
      const attachments = parseAttachmentsArray(Reflect.get(raw, 'attachments'));
      const threadExternalId: unknown = Reflect.get(raw, 'threadExternalId');
      const rootExternalId: unknown = Reflect.get(raw, 'rootExternalId');
      const replyToExternalId: unknown = Reflect.get(raw, 'replyToExternalId');
      if (
        typeof sourceId !== 'string' ||
        typeof channelId !== 'string' ||
        (channelKind !== 'dm' &&
          channelKind !== 'group' &&
          channelKind !== 'topic_group' &&
          channelKind !== 'internal' &&
          channelKind !== 'other') ||
        typeof senderRef !== 'string' ||
        (senderKind !== 'human' &&
          senderKind !== 'bot' &&
          senderKind !== 'service' &&
          senderKind !== 'unknown') ||
        typeof isSelfBot !== 'boolean' ||
        typeof sentAt !== 'number' ||
        typeof body !== 'string'
      ) {
        return null;
      }
      const dmPeer =
        dmPeerRaw === 'self_bot' || dmPeerRaw === 'other' ? dmPeerRaw : undefined;
      const contentType =
        contentTypeRaw === 'text' ||
        contentTypeRaw === 'rich' ||
        contentTypeRaw === 'card' ||
        contentTypeRaw === 'file' ||
        contentTypeRaw === 'media' ||
        contentTypeRaw === 'reaction' ||
        contentTypeRaw === 'click' ||
        contentTypeRaw === 'other'
          ? contentTypeRaw
          : undefined;
      const mentions = Array.isArray(mentionsRaw)
        ? mentionsRaw.filter((m): m is string => typeof m === 'string' && m.length > 0)
        : undefined;
      return {
        type: 'message_upsert',
        platform: platformRaw,
        sourceId,
        channelId,
        channelKind,
        ...(dmPeer !== undefined ? { dmPeer } : {}),
        senderRef,
        senderKind,
        isSelfBot,
        sentAt,
        body,
        ...(contentType !== undefined ? { contentType } : {}),
        ...(mentions !== undefined && mentions.length > 0 ? { mentions } : {}),
        ...(attachments !== undefined ? { attachments } : {}),
        ...(typeof threadExternalId === 'string' ? { threadExternalId } : {}),
        ...(typeof rootExternalId === 'string' ? { rootExternalId } : {}),
        ...(typeof replyToExternalId === 'string' ? { replyToExternalId } : {}),
      };
    }
    if (t === 'reaction_added') {
      const sourceId: unknown = Reflect.get(raw, 'sourceId');
      const channelId: unknown = Reflect.get(raw, 'channelId');
      const channelKind: unknown = Reflect.get(raw, 'channelKind');
      const dmPeerRaw: unknown = Reflect.get(raw, 'dmPeer');
      const senderRef: unknown = Reflect.get(raw, 'senderRef');
      const reaction: unknown = Reflect.get(raw, 'reaction');
      const targetMessageId: unknown = Reflect.get(raw, 'targetMessageId');
      const reactedAt: unknown = Reflect.get(raw, 'reactedAt');
      if (
        typeof sourceId !== 'string' ||
        typeof channelId !== 'string' ||
        (channelKind !== 'dm' &&
          channelKind !== 'group' &&
          channelKind !== 'topic_group' &&
          channelKind !== 'internal' &&
          channelKind !== 'other') ||
        typeof senderRef !== 'string' ||
        typeof reaction !== 'string' ||
        typeof targetMessageId !== 'string' ||
        typeof reactedAt !== 'number'
      ) {
        return null;
      }
      const dmPeer =
        dmPeerRaw === 'self_bot' || dmPeerRaw === 'other' ? dmPeerRaw : undefined;
      return {
        type: 'reaction_added',
        platform: platformRaw,
        sourceId,
        channelId,
        channelKind,
        ...(dmPeer !== undefined ? { dmPeer } : {}),
        senderRef,
        reaction,
        targetMessageId,
        reactedAt,
      };
    }
    if (t === 'message_revise') {
      const sourceId: unknown = Reflect.get(raw, 'sourceId');
      const channelId: unknown = Reflect.get(raw, 'channelId');
      const channelKind: unknown = Reflect.get(raw, 'channelKind');
      const senderRef: unknown = Reflect.get(raw, 'senderRef');
      const isSelfBot: unknown = Reflect.get(raw, 'isSelfBot');
      const revisedAt: unknown = Reflect.get(raw, 'revisedAt');
      const body: unknown = Reflect.get(raw, 'body');
      if (
        typeof sourceId !== 'string' ||
        typeof channelId !== 'string' ||
        (channelKind !== 'dm' &&
          channelKind !== 'group' &&
          channelKind !== 'topic_group' &&
          channelKind !== 'internal' &&
          channelKind !== 'other') ||
        typeof senderRef !== 'string' ||
        typeof isSelfBot !== 'boolean' ||
        typeof revisedAt !== 'number' ||
        typeof body !== 'string'
      ) {
        return null;
      }
      return {
        type: 'message_revise',
        platform: platformRaw,
        sourceId,
        channelId,
        channelKind,
        senderRef,
        isSelfBot,
        revisedAt,
        body,
      };
    }
    if (t === 'message_redact') {
      const sourceId: unknown = Reflect.get(raw, 'sourceId');
      const channelId: unknown = Reflect.get(raw, 'channelId');
      const redactedAt: unknown = Reflect.get(raw, 'redactedAt');
      const reason: unknown = Reflect.get(raw, 'reason');
      if (
        typeof sourceId !== 'string' ||
        typeof channelId !== 'string' ||
        typeof redactedAt !== 'number' ||
        (reason !== 'source_deleted' &&
          reason !== 'owner_request' &&
          reason !== 'policy_scrub')
      ) {
        return null;
      }
      return {
        type: 'message_redact',
        platform: platformRaw,
        sourceId,
        channelId,
        redactedAt,
        reason,
      };
    }
    if (t === 'action_callback') {
      const callbackId: unknown = Reflect.get(raw, 'callbackId');
      const tokenId: unknown = Reflect.get(raw, 'tokenId');
      const senderSource: unknown = Reflect.get(raw, 'senderSource');
      const senderRef: unknown = Reflect.get(raw, 'senderRef');
      const externalChannelId: unknown = Reflect.get(raw, 'externalChannelId');
      const externalMessageId: unknown = Reflect.get(raw, 'externalMessageId');
      const clickedAt: unknown = Reflect.get(raw, 'clickedAt');
      if (
        typeof callbackId !== 'string' ||
        typeof tokenId !== 'string' ||
        (senderSource !== 'web' &&
          senderSource !== 'slack' &&
          senderSource !== 'telegram' &&
          senderSource !== 'lark') ||
        typeof senderRef !== 'string' ||
        typeof externalChannelId !== 'string' ||
        typeof externalMessageId !== 'string' ||
        typeof clickedAt !== 'number'
      ) {
        return null;
      }
      return {
        type: 'action_callback',
        platform: platformRaw,
        callbackId,
        tokenId,
        senderSource,
        senderRef,
        externalChannelId,
        externalMessageId,
        clickedAt,
      };
    }
    if (t === 'audience_changed') {
      const channelId: unknown = Reflect.get(raw, 'channelId');
      const observedAt: unknown = Reflect.get(raw, 'observedAt');
      if (typeof channelId !== 'string' || typeof observedAt !== 'number') {
        return null;
      }
      return {
        type: 'audience_changed',
        platform: platformRaw,
        channelId,
        observedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function mapSenderKind(raw: 'human' | 'bot' | 'service' | 'unknown'): 'human' | 'app' {
  return raw === 'human' ? 'human' : 'app';
}

function buildSkeletonBaseFromUpsert(
  ev: Extract<ChannelInboundEvent, { type: 'message_upsert' }>,
): SignalSkeletonBase {
  return {
    source: ev.platform,
    sourceId: scopedSourceIdForChannel(ev.channelId, ev.sourceId),
    channel: {
      id: ev.channelId,
      kind: ev.channelKind,
      ...(ev.dmPeer !== undefined ? { dmPeer: ev.dmPeer } : {}),
      ...(ev.threadExternalId !== undefined ? { thread: ev.threadExternalId } : {}),
    },
    sender: {
      ref: ev.senderRef,
      kind: mapSenderKind(ev.senderKind),
    },
    sentAt: ev.sentAt,
    refs: {
      mentions: ev.mentions !== undefined ? [...ev.mentions] : [],
      ...(ev.rootExternalId !== undefined ? { root: ev.rootExternalId } : {}),
      ...(ev.replyToExternalId !== undefined ? { replyTo: ev.replyToExternalId } : {}),
    },
    contentType: ev.contentType ?? 'text',
    ...(ev.attachments !== undefined && ev.attachments.length > 0
      ? { attachments: ev.attachments }
      : {}),
  };
}

/** Converts a spooled channel message event into an `@sheepdog/intake` `SourceRecord`. */
export function toIntakeSourceRecord(ev: ChannelInboundEvent): SourceRecord | null {
  if (ev.type === 'message_upsert') {
    if (ev.isSelfBot) return null;
    return {
      kind: 'upsert',
      sourceId: scopedSourceIdForChannel(ev.channelId, ev.sourceId),
      body: ev.body,
      skeleton: buildSkeletonBaseFromUpsert(ev),
    };
  }
  if (ev.type === 'message_redact') {
    return {
      kind: 'gone',
      sourceId: scopedSourceIdForChannel(ev.channelId, ev.sourceId),
    };
  }
  return null;
}

function isNotFoundRpcError(err: unknown): boolean {
  if (err instanceof SheepdogRpcError && err.code === 'not_found') {
    return true;
  }
  if (
    err !== null &&
    typeof err === 'object' &&
    Object.hasOwn(err, 'code') &&
    Reflect.get(err, 'code') === 'not_found'
  ) {
    return true;
  }
  return false;
}

/**
 * Drains pending spooled events into `sd2d` (`signal.record`, `signal.revise`, `signal.redact`,
 * `action.execute`, and audience refreshes).
 *
 * P1-2 Durability Invariant:
 * - ONLY marks `ingested` when the daemon confirms `outcome === 'accepted'` (or definitive `not_found`
 *   when nothing exists to revise/redact).
 * - Leaves `{ unknown: true }` or transient transport errors (e.g. `ECONNRESET`) pending for
 *   deterministic idempotent retry!
 * - Quarantines `outcome === 'rejected'` poison rows into `dead_letter` (NEVER silently drops!).
 * - Throws if an `action_callback` or `audience_changed` event arrives without a registered handler.
 */
export async function drainSpoolBatch(options: {
  readonly spool: ChannelInboundSpool;
  readonly client: SheepdogClient;
  readonly onActionCallback?: (
    ev: Extract<ChannelInboundEvent, { type: 'action_callback' }>,
  ) => Promise<void>;
  readonly onAudienceChanged?: (channelId: string) => Promise<void>;
  readonly onDeadLetter?: (spoolId: number, reason: string) => void;
  readonly maxHandlerAttempts?: number;
  readonly limit?: number;
  readonly now?: () => number;
}): Promise<number> {
  const rows = options.spool.pollPending(options.limit ?? 50);
  const clock = options.now ?? (() => Date.now());
  const maxHandlerAttempts = options.maxHandlerAttempts ?? 5;
  // Ordering guard: if an upsert returns { unknown: true }, skip any later revise/redact for the same signalId in this batch!
  const uncertainSignals = new Set<string>();
  let processed = 0;

  for (const row of rows) {
    const ev = parseInboundFromJson(row.payloadJson);
    if (ev === null) {
      const reason = 'corrupt_spooled_event_json';
      options.spool.markDeadLetter(row.spoolId, reason, clock());
      options.onDeadLetter?.(row.spoolId, reason);
      continue;
    }

    if (ev.type === 'message_upsert') {
      if (ev.isSelfBot) {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      const signalId = makeSignalId(
        ev.platform,
        scopedSourceIdForChannel(ev.channelId, ev.sourceId),
      );
      const base = buildSkeletonBaseFromUpsert(ev);
      const prepared = prepareUpsertBody(signalId, base, ev.body);
      const fullSkeleton = buildFullSkeleton(
        signalId,
        base,
        prepared.bodyHash,
        prepared.bodyBytes,
      );
      const cmdId = makeRecordCommandId(signalId);
      const res = await options.client.signalIngest(
        {
          id: cmdId,
          type: 'signal.record',
          actor: 'system',
          payload: {
            skeleton: fullSkeleton,
          },
        },
        prepared.body,
      );
      if ('unknown' in res && res.unknown) {
        // Uncertain outcome: leave pending AND prevent same-batch revise/redact from racing ahead!
        uncertainSignals.add(signalId);
        continue;
      }
      if ('outcome' in res && res.outcome === 'accepted') {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      if ('outcome' in res && res.outcome === 'rejected') {
        const reason = `${res.rejection.code}: ${res.rejection.message}`;
        options.spool.markDeadLetter(row.spoolId, reason, clock());
        options.onDeadLetter?.(row.spoolId, reason);
        continue;
      }
      continue;
    }

    if (ev.type === 'message_revise') {
      if (ev.isSelfBot) {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      const signalId = makeSignalId(
        ev.platform,
        scopedSourceIdForChannel(ev.channelId, ev.sourceId),
      );
      if (uncertainSignals.has(signalId)) {
        continue;
      }
      let currentRev = 1;
      let currentHash = '';
      let exists = false;
      try {
        const got = await options.client.signalGet(signalId);
        currentRev = got.signal.rev;
        currentHash = got.signal.bodyHash;
        exists = true;
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          exists = false;
        } else {
          // Transient transport error (e.g. ECONNRESET): MUST NOT treat as absent! Leave pending!
          throw err;
        }
      }
      if (!exists) {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      const fallbackBase: SignalSkeletonBase = {
        source: ev.platform,
        sourceId: ev.sourceId,
        channel: { id: ev.channelId, kind: ev.channelKind },
        sender: { ref: ev.senderRef, kind: 'human' },
        sentAt: ev.revisedAt,
        refs: { mentions: [] },
        contentType: 'text',
      };
      const prepared = prepareUpsertBody(signalId, fallbackBase, ev.body);
      if (prepared.bodyHash === currentHash) {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      const cmdId = makeReviseCommandId(signalId, currentRev, prepared.bodyHash);
      const res = await options.client.signalIngest(
        {
          id: cmdId,
          type: 'signal.revise',
          actor: 'system',
          expectedRev: currentRev,
          payload: {
            signalId,
            bodyHash: prepared.bodyHash,
            bodyBytes: prepared.bodyBytes,
          },
        },
        prepared.body,
      );
      if ('unknown' in res && res.unknown) {
        continue;
      }
      if ('outcome' in res && res.outcome === 'accepted') {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      if ('outcome' in res && res.outcome === 'rejected') {
        const reason = `${res.rejection.code}: ${res.rejection.message}`;
        options.spool.markDeadLetter(row.spoolId, reason, clock());
        options.onDeadLetter?.(row.spoolId, reason);
        continue;
      }
      continue;
    }

    if (ev.type === 'message_redact') {
      const signalId = makeSignalId(
        ev.platform,
        scopedSourceIdForChannel(ev.channelId, ev.sourceId),
      );
      if (uncertainSignals.has(signalId)) {
        continue;
      }
      let currentRev: number | null = null;
      let alreadyDone = false;
      try {
        const got = await options.client.signalGet(signalId);
        if (got.signal.redacted) {
          alreadyDone = true;
        } else {
          currentRev = got.signal.rev;
        }
      } catch (err) {
        if (isNotFoundRpcError(err)) {
          alreadyDone = true;
        } else {
          // Transient error: NEVER drop a redact! Leave pending for retry.
          throw err;
        }
      }
      if (alreadyDone || currentRev === null) {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      const cmdId = makeRedactCommandId(signalId);
      const res = await options.client.submit({
        id: cmdId,
        type: 'signal.redact',
        actor: 'system',
        expectedRev: currentRev,
        payload: {
          signalId,
          reason: ev.reason,
        },
      });
      if ('outcome' in res && res.outcome === 'accepted') {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      if ('outcome' in res && res.outcome === 'rejected') {
        const reason = `${res.rejection.code}: ${res.rejection.message}`;
        options.spool.markDeadLetter(row.spoolId, reason, clock());
        options.onDeadLetter?.(row.spoolId, reason);
        continue;
      }
      // queued or unknown: keep pending until confirmed accepted
      continue;
    }

    if (ev.type === 'reaction_added') {
      // I-007-10: Reactions ALWAYS record as `contentType: 'reaction'` signal only — NEVER invoke action.execute!
      const signalId = makeSignalId(
        ev.platform,
        scopedSourceIdForChannel(ev.channelId, `react:${ev.sourceId}`),
      );
      const base: SignalSkeletonBase = {
        source: ev.platform,
        sourceId: scopedSourceIdForChannel(ev.channelId, `react:${ev.sourceId}`),
        channel: {
          id: ev.channelId,
          kind: ev.channelKind,
          ...(ev.dmPeer !== undefined ? { dmPeer: ev.dmPeer } : {}),
        },
        sender: {
          ref: ev.senderRef,
          kind: 'human',
        },
        sentAt: ev.reactedAt,
        refs: {
          mentions: [],
          replyTo: ev.targetMessageId,
        },
        contentType: 'reaction',
      };
      const reactBody = `[reaction :${ev.reaction}:]`;
      const prepared = prepareUpsertBody(signalId, base, reactBody);
      const fullSkeleton = buildFullSkeleton(
        signalId,
        base,
        prepared.bodyHash,
        prepared.bodyBytes,
      );
      const res = await options.client.signalIngest(
        {
          id: makeRecordCommandId(signalId),
          type: 'signal.record',
          actor: 'system',
          payload: { skeleton: fullSkeleton },
        },
        prepared.body,
      );
      if ('unknown' in res && res.unknown) {
        continue;
      }
      if ('outcome' in res && res.outcome === 'accepted') {
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
        continue;
      }
      if ('outcome' in res && res.outcome === 'rejected') {
        const reason = `${res.rejection.code}: ${res.rejection.message}`;
        options.spool.markDeadLetter(row.spoolId, reason, clock());
        options.onDeadLetter?.(row.spoolId, reason);
        continue;
      }
      continue;
    }

    if (ev.type === 'action_callback') {
      if (options.onActionCallback === undefined) {
        throw new Error(
          `Cannot drain action_callback '${ev.callbackId}': onActionCallback handler is required`,
        );
      }
      try {
        await options.onActionCallback(ev);
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
      } catch (err) {
        const tries = options.spool.incrementAttempts(row.spoolId);
        if (tries >= maxHandlerAttempts) {
          const reason = `action_callback_failed(${String(tries)}): ${err instanceof Error ? err.message : String(err)}`;
          options.spool.markDeadLetter(row.spoolId, reason, clock());
          options.onDeadLetter?.(row.spoolId, reason);
        } else {
          throw err;
        }
      }
      continue;
    }

    if (ev.type === 'audience_changed') {
      if (options.onAudienceChanged === undefined) {
        throw new Error(
          `Cannot drain audience_changed '${ev.channelId}': onAudienceChanged handler is required`,
        );
      }
      try {
        await options.onAudienceChanged(ev.channelId);
        options.spool.markIngested(row.spoolId, clock());
        processed += 1;
      } catch (err) {
        const tries = options.spool.incrementAttempts(row.spoolId);
        if (tries >= maxHandlerAttempts) {
          const reason = `audience_changed_failed(${String(tries)}): ${err instanceof Error ? err.message : String(err)}`;
          options.spool.markDeadLetter(row.spoolId, reason, clock());
          options.onDeadLetter?.(row.spoolId, reason);
        } else {
          throw err;
        }
      }
    }
  }

  return processed;
}
