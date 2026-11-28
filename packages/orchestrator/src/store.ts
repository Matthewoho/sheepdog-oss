import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface OwnerEchoRow {
  readonly echoId: string;
  readonly signalId: string;
  readonly itemId: string | null;
  readonly targetParty: string;
  readonly channelId: string;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
  readonly alertedAt: number | null;
}

export interface QuietDeferredNoticeRow {
  readonly noticeKey: string;
  readonly obligationId: string;
  readonly releaseAt: number;
  readonly payloadJson: string;
  readonly createdAt: number;
}

export interface LambRunRow {
  readonly lambId: string;
  readonly parentPartyId: string;
  readonly parentSessionId: string | null;
  readonly itemId: string | null;
  readonly taskFilePath: string;
  readonly status: 'prepared' | 'running' | 'completed' | 'cancelled' | 'interrupted' | 'failed';
  readonly pgid: number | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly summary: string | null;
}

function readStr(row: object, key: string): string {
  const v: unknown = Reflect.get(row, key);
  return typeof v === 'string' ? v : '';
}

function readNullStr(row: object, key: string): string | null {
  const v: unknown = Reflect.get(row, key);
  return typeof v === 'string' ? v : null;
}

function readNum(row: object, key: string): number {
  const v: unknown = Reflect.get(row, key);
  return typeof v === 'number' ? v : 0;
}

function readNullNum(row: object, key: string): number | null {
  const v: unknown = Reflect.get(row, key);
  return typeof v === 'number' ? v : null;
}

function parseLambStatus(raw: string): LambRunRow['status'] {
  if (
    raw === 'prepared' ||
    raw === 'running' ||
    raw === 'completed' ||
    raw === 'cancelled' ||
    raw === 'interrupted' ||
    raw === 'failed'
  ) {
    return raw;
  }
  return 'failed';
}

function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const st = statSync(dirPath);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(dirPath, 0o700);
  }
}

export interface OrchestratorStoreOptions {
  readonly readOnly?: boolean;
}

/**
 * Single-writer SQLite store (`<dataDir>/orchestrator.db`, mode 0600, WAL + synchronous = FULL)
 * owned exclusively by `sd2-orchestrator` and shared with `@sheepdog/loops` (I-007-7).
 * Callers outside `sd2-orchestrator` (such as CLI read commands) MUST pass `{ readOnly: true }`.
 */
export class OrchestratorStore {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly readOnly: boolean;
  private closed = false;

  constructor(dataDir: string, options: OrchestratorStoreOptions = {}) {
    const resolved = resolve(dataDir);
    this.readOnly = options.readOnly === true;
    this.dbPath = join(resolved, 'orchestrator.db');
    if (this.readOnly) {
      const uri = `file://${encodeURI(this.dbPath)}?mode=ro`;
      this.db = new DatabaseSync(uri, { readOnly: true });
      this.db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
      return;
    }
    ensureDir0700(resolved);
    this.db = new DatabaseSync(this.dbPath);
    if (existsSync(this.dbPath)) {
      chmodSync(this.dbPath, 0o600);
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS event_cursor (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        last_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS applied_controls (
        signal_id TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL,
        outcome TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS owner_echoes (
        echo_id TEXT PRIMARY KEY,
        signal_id TEXT NOT NULL,
        item_id TEXT,
        target_party TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER,
        alerted_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS quiet_deferred_notices (
        notice_key TEXT PRIMARY KEY,
        obligation_id TEXT NOT NULL,
        release_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS lamb_runs (
        lamb_id TEXT PRIMARY KEY,
        parent_party_id TEXT NOT NULL,
        parent_session_id TEXT,
        item_id TEXT,
        task_file_path TEXT NOT NULL,
        status TEXT NOT NULL,
        pgid INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        summary TEXT
      );

      CREATE TABLE IF NOT EXISTS daily_session_quota (
        day_key TEXT PRIMARY KEY,
        created_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS sent_nudges (
        nudge_key TEXT PRIMARY KEY,
        sent_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS orchestrator_meta (
        meta_key TEXT PRIMARY KEY,
        meta_value TEXT NOT NULL
      );
    `);
    chmodSync(this.dbPath, 0o600);
  }

  getEventCursor(): number {
    const row = this.db.prepare(`SELECT last_seq FROM event_cursor WHERE id = 1`).get();
    if (row !== undefined && row !== null && typeof row === 'object') {
      return readNum(row, 'last_seq');
    }
    return 0;
  }

  setEventCursor(seq: number, now: number): void {
    this.db
      .prepare(
        `INSERT INTO event_cursor (id, last_seq, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_seq = excluded.last_seq, updated_at = excluded.updated_at`,
      )
      .run(seq, now);
  }

  hasAppliedControl(signalId: string): boolean {
    const row = this.db
      .prepare(`SELECT signal_id FROM applied_controls WHERE signal_id = ?`)
      .get(signalId);
    return row !== undefined;
  }

  markControlApplied(signalId: string, outcome: string, now: number): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO applied_controls (signal_id, applied_at, outcome) VALUES (?, ?, ?)`,
      )
      .run(signalId, now, outcome.slice(0, 500));
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare(`SELECT meta_value FROM orchestrator_meta WHERE meta_key = ?`)
      .get(key);
    if (row !== undefined && row !== null && typeof row === 'object') {
      return readStr(row, 'meta_value');
    }
    return null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO orchestrator_meta (meta_key, meta_value) VALUES (?, ?)
         ON CONFLICT(meta_key) DO UPDATE SET meta_value = excluded.meta_value`,
      )
      .run(key, value);
  }

  hasSentNudge(nudgeKey: string): boolean {
    const row = this.db.prepare(`SELECT nudge_key FROM sent_nudges WHERE nudge_key = ?`).get(nudgeKey);
    return row !== undefined;
  }

  markNudgeSent(nudgeKey: string, now: number): void {
    this.db
      .prepare(`INSERT OR IGNORE INTO sent_nudges (nudge_key, sent_at) VALUES (?, ?)`)
      .run(nudgeKey, now);
  }

  recordOwnerEcho(input: {
    readonly echoId: string;
    readonly signalId: string;
    readonly itemId: string | null;
    readonly targetParty: string;
    readonly channelId: string;
    readonly createdAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO owner_echoes (echo_id, signal_id, item_id, target_party, channel_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.echoId,
        input.signalId,
        input.itemId,
        input.targetParty,
        input.channelId,
        input.createdAt,
      );
  }

  resolveOwnerEchoesForItem(itemId: string, now: number): void {
    this.db
      .prepare(`UPDATE owner_echoes SET resolved_at = ? WHERE item_id = ? AND resolved_at IS NULL`)
      .run(now, itemId);
  }

  markOwnerEchoAlerted(echoId: string, now: number): void {
    this.db
      .prepare(`UPDATE owner_echoes SET alerted_at = ? WHERE echo_id = ?`)
      .run(now, echoId);
  }

  listOverdueOwnerEchoes(cutoffCreatedAt: number): readonly OwnerEchoRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM owner_echoes
         WHERE resolved_at IS NULL AND alerted_at IS NULL AND created_at <= ?
         ORDER BY created_at ASC`,
      )
      .all(cutoffCreatedAt);
    const out: OwnerEchoRow[] = [];
    for (const r of rows) {
      if (r !== null && typeof r === 'object') {
        out.push({
          echoId: readStr(r, 'echo_id'),
          signalId: readStr(r, 'signal_id'),
          itemId: readNullStr(r, 'item_id'),
          targetParty: readStr(r, 'target_party'),
          channelId: readStr(r, 'channel_id'),
          createdAt: readNum(r, 'created_at'),
          resolvedAt: readNullNum(r, 'resolved_at'),
          alertedAt: readNullNum(r, 'alerted_at'),
        });
      }
    }
    return out;
  }

  enqueueQuietNotice(row: QuietDeferredNoticeRow): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO quiet_deferred_notices (notice_key, obligation_id, release_at, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(row.noticeKey, row.obligationId, row.releaseAt, row.payloadJson, row.createdAt);
  }

  listDueQuietNotices(now: number): readonly QuietDeferredNoticeRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM quiet_deferred_notices WHERE release_at <= ? ORDER BY created_at ASC`)
      .all(now);
    const out: QuietDeferredNoticeRow[] = [];
    for (const r of rows) {
      if (r !== null && typeof r === 'object') {
        out.push({
          noticeKey: readStr(r, 'notice_key'),
          obligationId: readStr(r, 'obligation_id'),
          releaseAt: readNum(r, 'release_at'),
          payloadJson: readStr(r, 'payload_json'),
          createdAt: readNum(r, 'created_at'),
        });
      }
    }
    return out;
  }

  deleteQuietNotice(noticeKey: string): void {
    this.db.prepare(`DELETE FROM quiet_deferred_notices WHERE notice_key = ?`).run(noticeKey);
  }

  countDeferredQuietNotices(): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS cnt FROM quiet_deferred_notices`).get();
    if (row !== undefined && row !== null && typeof row === 'object') {
      return readNum(row, 'cnt');
    }
    return 0;
  }

  upsertLambRun(row: LambRunRow): void {
    this.db
      .prepare(
        `INSERT INTO lamb_runs (
           lamb_id, parent_party_id, parent_session_id, item_id, task_file_path, status, pgid, started_at, finished_at, summary
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(lamb_id) DO UPDATE SET
           status = excluded.status,
           pgid = excluded.pgid,
           finished_at = excluded.finished_at,
           summary = excluded.summary`,
      )
      .run(
        row.lambId,
        row.parentPartyId,
        row.parentSessionId,
        row.itemId,
        row.taskFilePath,
        row.status,
        row.pgid,
        row.startedAt,
        row.finishedAt,
        row.summary,
      );
  }

  getLambRun(lambId: string): LambRunRow | undefined {
    const row = this.db.prepare(`SELECT * FROM lamb_runs WHERE lamb_id = ?`).get(lambId);
    if (row === undefined || row === null || typeof row !== 'object') return undefined;
    return this.mapLambRow(row);
  }

  listLambRuns(status?: LambRunRow['status']): readonly LambRunRow[] {
    const rows =
      status !== undefined
        ? this.db
            .prepare(`SELECT * FROM lamb_runs WHERE status = ? ORDER BY started_at DESC`)
            .all(status)
        : this.db.prepare(`SELECT * FROM lamb_runs ORDER BY started_at DESC LIMIT 100`).all();
    const out: LambRunRow[] = [];
    for (const r of rows) {
      if (r !== null && typeof r === 'object') {
        out.push(this.mapLambRow(r));
      }
    }
    return out;
  }

  private mapLambRow(r: object): LambRunRow {
    return {
      lambId: readStr(r, 'lamb_id'),
      parentPartyId: readStr(r, 'parent_party_id'),
      parentSessionId: readNullStr(r, 'parent_session_id'),
      itemId: readNullStr(r, 'item_id'),
      taskFilePath: readStr(r, 'task_file_path'),
      status: parseLambStatus(readStr(r, 'status')),
      pgid: readNullNum(r, 'pgid'),
      startedAt: readNum(r, 'started_at'),
      finishedAt: readNullNum(r, 'finished_at'),
      summary: readNullStr(r, 'summary'),
    };
  }

  getDailySessionCount(dayKey: string): number {
    const row = this.db
      .prepare(`SELECT created_count FROM daily_session_quota WHERE day_key = ?`)
      .get(dayKey);
    if (row !== undefined && row !== null && typeof row === 'object') {
      return readNum(row, 'created_count');
    }
    return 0;
  }

  incrementDailySessionCount(dayKey: string): number {
    this.db
      .prepare(
        `INSERT INTO daily_session_quota (day_key, created_count) VALUES (?, 1)
         ON CONFLICT(day_key) DO UPDATE SET created_count = created_count + 1`,
      )
      .run(dayKey);
    return this.getDailySessionCount(dayKey);
  }

  pruneRetention(cutoffMs: number): { readonly controlsDeleted: number; readonly nudgesDeleted: number } {
    const c = this.db.prepare(`DELETE FROM applied_controls WHERE applied_at < ?`).run(cutoffMs);
    const n = this.db.prepare(`DELETE FROM sent_nudges WHERE sent_at < ?`).run(cutoffMs);
    return {
      controlsDeleted: Number(c.changes),
      nudgesDeleted: Number(n.changes),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
